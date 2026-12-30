using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;
using Foundation.Data.Doublets.Cli.Protocol;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>How the server authenticates and limits requests.</summary>
public sealed record S3Settings
{
    /// <summary>The accepted key pairs; none means anonymous access for everyone.</summary>
    public IReadOnlyList<S3Credentials> Credentials { get; init; } = [];

    public S3ApiSettings Api { get; init; } = new();

    /// <summary>
    /// The largest request body accepted, in bytes (5 GiB as in S3; bodies are buffered in one array, so at most
    /// <see cref="Array.MaxLength"/> is enforced).
    /// </summary>
    public long MaxBody { get; init; } = 5L * 1024 * 1024 * 1024;

    /// <summary>
    /// How often <see cref="IObjectStore.Maintain"/> runs while the server is idle (asynchronous replication,
    /// garbage collection).
    /// </summary>
    public TimeSpan MaintainEvery { get; init; } = TimeSpan.FromSeconds(1);

    /// <summary>How long an idle connection is kept open.</summary>
    public TimeSpan IdleTimeout { get; init; } = TimeSpan.FromSeconds(120);

    /// <summary>With a certificate (and its private key), the server accepts only HTTPS.</summary>
    public X509Certificate2? Tls { get; init; }

    /// <summary>The intermediate certificates sent after <see cref="Tls"/>.</summary>
    public X509Certificate2Collection? TlsChain { get; init; }

    internal Action<string>? TlsTrace { get; init; } =
        TlsTraceFor(Environment.GetEnvironmentVariable("LINK_S3_TLS_TRACE"));

    internal static Action<string>? TlsTraceFor(string? value) => value == "1" ? Console.Error.WriteLine : null;
}

/// <summary>
/// The S3 REST endpoint: one thread accepts connections, one thread per connection parses HTTP, authenticates
/// (Signature Version 4 or 2) and decodes bodies, and the thread that called <see cref="Serve"/> owns the store and
/// executes the operations one at a time, as the GraphQL server does.
/// </summary>
public sealed class S3Server : IDisposable
{
    private readonly TcpListener _listener;
    private readonly BlockingCollection<Job> _jobs = new();
    private readonly ConcurrentDictionary<long, TcpClient> _clients = new();
    private long _ids;
    private long _connections;
    private volatile bool _stopping;

    private S3Server(TcpListener listener) => _listener = listener;

    /// <summary>Listens on <c>host:port</c> (port 0 picks a free one).</summary>
    public static S3Server Bind(string address)
    {
        var (host, port) = LinksServer.ParseEndPoint(address);
        var bound = IPAddress.TryParse(host, out var parsed) ? parsed : Dns.GetHostAddresses(host).First();
        var listener = new TcpListener(new IPEndPoint(bound, port));
        listener.Start();
        return new S3Server(listener);
    }

    public IPEndPoint LocalEndpoint => (IPEndPoint)_listener.LocalEndpoint;

    /// <summary>Stops a running server from any thread (a Ctrl+C handler); <see cref="Serve"/> returns.</summary>
    public void Shutdown()
    {
        _stopping = true;
        try
        {
            _listener.Stop();
            _jobs.CompleteAdding();
        }
        catch (ObjectDisposedException)
        {
            // Already disposed: nothing is served any more.
        }
    }

    public void Dispose()
    {
        Shutdown();
        CloseConnections();
        _listener.Dispose();
        _jobs.Dispose();
    }

    /// <summary>Serves until <see cref="Shutdown"/>; operations run on this thread.</summary>
    public void Serve(IObjectStore store, S3Settings settings)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(settings);
        // Prepare the chain once, before the accept loop. A bad credential
        // must fail startup instead of resetting each new peer's connection.
        var context = settings.Tls is { } certificate
            ? SslStreamCertificateContext.Create(certificate, settings.TlsChain, offline: true)
            : null;
        new Thread(() => Accept(settings, context)) { IsBackground = true, Name = "clink S3 accept" }.Start();
        try
        {
            RunJobs(store, settings);
        }
        finally
        {
            CloseConnections();
        }
    }

    private void RunJobs(IObjectStore store, S3Settings settings)
    {
        var every = settings.MaintainEvery <= TimeSpan.Zero ? TimeSpan.FromMilliseconds(1) : settings.MaintainEvery;
        while (true)
        {
            Job? job;
            try
            {
                if (!_jobs.TryTake(out job, every))
                {
                    if (_jobs.IsCompleted)
                    {
                        break;
                    }
                    Maintain(store);
                    continue;
                }
            }
            catch (InvalidOperationException)
            {
                break;
            }
            var response = S3Api.Handle(store, settings.Api, job.Request);
            Action? completion = null;
            try
            {
                completion = store.TakeCompletion();
            }
            catch (S3Error error)
            {
                response = S3Api.ErrorResponse(error, job.Request.RawPath, "");
            }
            job.Reply.TrySetResult((response, completion));
        }
        Maintain(store);
    }

    private static void Maintain(IObjectStore store)
    {
        try
        {
            store.Maintain();
        }
        catch (Exception)
        {
            // Retried on the next tick; what fails stays queued.
        }
    }

    private void CloseConnections()
    {
        foreach (var client in _clients.Values)
        {
            client.Dispose();
        }
        _clients.Clear();
    }

    private void Accept(S3Settings settings, SslStreamCertificateContext? context)
    {
        while (!_stopping)
        {
            TcpClient client;
            try
            {
                client = _listener.AcceptTcpClient();
            }
            catch (Exception error) when (error is SocketException or ObjectDisposedException or InvalidOperationException)
            {
                // Stopping can surface as any of several errors, depending on where it finds this call.
                continue;
            }
            if (_stopping)
            {
                client.Dispose();
                return;
            }
            var connection = Interlocked.Increment(ref _connections);
            _clients[connection] = client;
            new Thread(() => Connection(client, connection, settings, context)) { IsBackground = true }.Start();
        }
    }

    private void Connection(TcpClient client, long connection, S3Settings settings, SslStreamCertificateContext? context)
    {
        var phase = "open";
        try
        {
            using (client)
            {
                // Small responses go out at once rather than waiting for delayed ACKs.
                client.NoDelay = true;
                var network = client.GetStream();
                network.ReadTimeout = (int)Math.Min(int.MaxValue, settings.IdleTimeout.TotalMilliseconds);
                var remote = (client.Client.RemoteEndPoint as IPEndPoint)?.Address;
                if (context is null)
                {
                    Converse(network, settings, remote, false);
                    return;
                }
                using var secure = new SslStream(network, false);
                phase = "handshake";
                var options = new SslServerAuthenticationOptions
                {
                    ServerCertificateContext = context,
                    ClientCertificateRequired = false,
                };
                using (var handshake = new CancellationTokenSource(TimeSpan.FromSeconds(30)))
                {
                    secure.AuthenticateAsServerAsync(options, handshake.Token).GetAwaiter().GetResult();
                }
                phase = "HTTP";
                Converse(secure, settings, remote, true);
            }
        }
        catch (Exception error) when (error is IOException or SocketException or ObjectDisposedException or OperationCanceledException or InvalidOperationException or System.Security.Authentication.AuthenticationException)
        {
            // Do not include request data, certificate paths or keys.
            if (context is not null && settings.TlsTrace is { } trace)
            {
                var cause = error.GetBaseException();
                trace($"S3 TLS connection {connection} ({phase}): {error.GetType().Name}, {cause.GetType().Name} 0x{cause.HResult:X8}");
            }
        }
        finally
        {
            _clients.TryRemove(connection, out _);
        }
    }

    private void Converse(Stream stream, S3Settings settings, IPAddress? remote, bool secure)
    {
        var reader = new HttpReader(stream);
        while (true)
        {
            var id = Interlocked.Increment(ref _ids).ToString("X16", CultureInfo.InvariantCulture);
            S3Request? request;
            try
            {
                request = S3Http.ReadRequest(reader, stream, settings.MaxBody);
            }
            catch (InvalidDataException error)
            {
                var failure = error.Message.Contains("too large", StringComparison.Ordinal)
                    ? new S3Error("EntityTooLarge", 400, "Your proposed upload exceeds the maximum allowed object size.")
                    : S3Error.InvalidArgument(error.Message);
                S3Http.WriteResponse(stream, S3Api.ErrorResponse(failure, "/", id), false, false);
                return;
            }
            if (request is null)
            {
                return;
            }
            request.RemoteAddress = remote;
            request.Secure = secure;
            var head = request.Method == "HEAD";
            var keepAlive = request.KeepAlive;
            if (Execute(request, settings, id) is not { } response)
            {
                return;
            }
            response.WithHeader("x-amz-request-id", id).WithHeader("Server", "clink");
            S3Http.WriteResponse(stream, response, head, keepAlive);
            if (!keepAlive)
            {
                return;
            }
        }
    }

    /// <summary>The response to a request, null when the server stopped before answering it.</summary>
    private S3Response? Execute(S3Request request, S3Settings settings, string id)
    {
        var resource = request.RawPath;
        S3Request prepared;
        try
        {
            prepared = Prepare(request, settings, ObjectStoreRules.NowMillis());
        }
        catch (Exception error) when (error is S3Error or InvalidDataException or FormatException)
        {
            return S3Api.ErrorResponse(S3Error.From(error), resource, id);
        }
        var job = new Job(prepared);
        if (!_jobs.TryAdd(job))
        {
            return null;
        }
        var (response, completion) = job.Reply.Task.GetAwaiter().GetResult();
        if (completion is null)
        {
            return response;
        }
        try
        {
            // Forwarding to peers runs here, off the store thread, so two nodes forwarding to each other never wait
            // on each other's store thread.
            completion();
            return response;
        }
        catch (S3Error error)
        {
            return S3Api.ErrorResponse(error, resource, id);
        }
    }

    /// <summary>
    /// Authenticates a request and turns its body into the object bytes: <c>aws-chunked</c> bodies are decoded
    /// (their chunk signatures checked) and their trailers become headers; payload hashes and checksums are checked.
    /// </summary>
    public static S3Request Prepare(S3Request request, S3Settings settings, long now)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(settings);
        SigV4Verified? verified = null;
        request.Authenticated = true;
        if (settings.Credentials.Count == 0)
        {
            // Anonymous access for everyone.
        }
        else if (SigV2.IsSigned(request.Headers, request.Query))
        {
            var bucket = S3Api.VirtualHostBucket(request, settings.Api);
            var resource = bucket is null ? request.RawPath : $"/{bucket}{request.RawPath}";
            request.AccessKey = SigV2.Verify(
                settings.Credentials, request.Method, resource, request.RawQuery, request.Query, request.Headers, now);
        }
        else if (SigV4.IsSigned(request.Headers, request.Query))
        {
            verified = SigV4.Verify(
                settings.Credentials,
                request.Method,
                request.RawPath,
                request.RawQuery,
                request.Query,
                request.Headers,
                now);
            request.AccessKey = verified.AccessKey;
        }
        else
        {
            // Anonymous: the API lets it through only where the bucket policy allows it.
            request.Authenticated = false;
        }
        var payload = request.Header("x-amz-content-sha256") ?? "";
        var chunked = payload is SigV4.StreamingPayload or SigV4.StreamingPayloadTrailer or SigV4.StreamingUnsignedTrailer
            || (request.Header("content-encoding")?.Contains("aws-chunked", StringComparison.Ordinal) ?? false);
        if (chunked)
        {
            var signed = payload != SigV4.StreamingUnsignedTrailer;
            var (data, trailers) = S3Http.DecodeAwsChunked(request.Body, signed ? verified : null);
            if (request.Header("x-amz-decoded-content-length") is { } length
                && (!long.TryParse(length.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var decoded)
                    || decoded != data.Length))
            {
                throw new S3Error(
                    "IncompleteBody",
                    400,
                    "You did not provide the number of bytes specified by the Content-Length HTTP header.");
            }
            request.Body = data;
            request.Headers.AddRange(trailers);
            request.Headers.RemoveAll(pair => pair.Name is "x-amz-trailer" or "x-amz-decoded-content-length");
            for (var index = 0; index < request.Headers.Count; index++)
            {
                var (name, value) = request.Headers[index];
                if (name == "content-encoding")
                {
                    var codings = value.Split(',')
                        .Select(coding => coding.Trim())
                        .Where(coding => !coding.Equals("aws-chunked", StringComparison.OrdinalIgnoreCase));
                    request.Headers[index] = (name, string.Join(",", codings));
                }
            }
            request.Headers.RemoveAll(pair => pair.Name == "content-encoding" && pair.Value.Length == 0);
        }
        else if (payload.Length == 64 && payload.All(char.IsAsciiHexDigit)
            && !payload.Equals(Digest.Sha256Hex(request.Body), StringComparison.OrdinalIgnoreCase))
        {
            throw new S3Error(
                "XAmzContentSHA256Mismatch",
                400,
                "The provided 'x-amz-content-sha256' header does not match what was computed.");
        }
        var completes = request.Method == "POST" && request.HasQuery("uploadId");
        if (request.Header("x-amz-copy-source") is not null || completes)
        {
            request.Headers.RemoveAll(pair => pair.Name.StartsWith("x-amz-checksum-", StringComparison.Ordinal));
        }
        S3Http.VerifyChecksums(request.Body, request.Headers);
        return request;
    }

    private sealed class Job(S3Request request)
    {
        public S3Request Request { get; } = request;

        public TaskCompletionSource<(S3Response Response, Action? Completion)> Reply { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
}
