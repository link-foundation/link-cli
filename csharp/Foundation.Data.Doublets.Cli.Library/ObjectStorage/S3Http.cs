using System.Globalization;
using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>A parsed HTTP request.</summary>
public sealed class S3Request
{
    public string Method { get; set; } = "";

    /// <summary>The path as sent, still percent-encoded.</summary>
    public string RawPath { get; set; } = "";

    /// <summary>The query as sent, still percent-encoded.</summary>
    public string RawQuery { get; set; } = "";

    /// <summary>The decoded query pairs.</summary>
    public List<(string Name, string Value)> Query { get; set; } = [];

    /// <summary>Headers with lowercase names, in order.</summary>
    public List<(string Name, string Value)> Headers { get; set; } = [];

    public byte[] Body { get; set; } = [];

    /// <summary>Whether the connection stays open after the response.</summary>
    public bool KeepAlive { get; set; }

    /// <summary>The access key of a signed request, or null.</summary>
    public string? AccessKey { get; set; }

    /// <summary>
    /// Whether the request is signed, or the server has no credentials; false for an anonymous request to a server
    /// with credentials.
    /// </summary>
    public bool Authenticated { get; set; } = true;

    /// <summary>Whether the request came over TLS.</summary>
    public bool Secure { get; set; }

    /// <summary>The address of the client, when known.</summary>
    public System.Net.IPAddress? RemoteAddress { get; set; }

    public string? Header(string name) => S3Http.Header(Headers, name);

    public string? QueryValue(string name) =>
        Query.FirstOrDefault(pair => pair.Name == name) is { Name: not null } found ? found.Value : null;

    public bool HasQuery(string name) => Query.Any(pair => pair.Name == name);
}

/// <summary>An HTTP response.</summary>
public sealed class S3Response
{
    public S3Response(int status) => Status = status;

    public int Status { get; set; }

    public List<(string Name, string Value)> Headers { get; } = [];

    public byte[] Body { get; set; } = [];

    /// <summary>For <c>HEAD</c>: the length announced without a body.</summary>
    public long? ContentLength { get; set; }

    public S3Response WithHeader(string name, string value)
    {
        Headers.Add((name, value));
        return this;
    }

    public S3Response WithBody(byte[] body)
    {
        Body = body;
        return this;
    }

    public S3Response WithBody(string body) => WithBody(Encoding.UTF8.GetBytes(body));

    public static S3Response Xml(int status, string body) =>
        new S3Response(status).WithHeader("Content-Type", "application/xml").WithBody(body);

    public string? Header(string name) => S3Http.Header(Headers, name);
}

/// <summary>A buffered reader of an HTTP connection: lines and exact byte counts.</summary>
public sealed class HttpReader
{
    private readonly Stream _stream;
    private readonly byte[] _buffer = new byte[64 * 1024];
    private int _start;
    private int _end;

    public HttpReader(Stream stream)
    {
        ArgumentNullException.ThrowIfNull(stream);
        _stream = stream;
    }

    private bool Fill()
    {
        if (_start < _end)
        {
            return true;
        }
        _start = 0;
        _end = _stream.Read(_buffer, 0, _buffer.Length);
        return _end > 0;
    }

    /// <summary>
    /// Reads up to and including <c>\n</c>, at most <paramref name="budget"/> bytes; null at the end of the stream.
    /// </summary>
    internal byte[]? ReadLine(ref int budget)
    {
        var line = new List<byte>();
        while (true)
        {
            if (!Fill())
            {
                break;
            }
            var newline = Array.IndexOf(_buffer, (byte)'\n', _start, _end - _start);
            var take = (newline < 0 ? _end : newline + 1) - _start;
            if (line.Count + take > budget)
            {
                throw new InvalidDataException("the request head is too large");
            }
            line.AddRange(new ArraySegment<byte>(_buffer, _start, take));
            _start += take;
            if (newline >= 0)
            {
                break;
            }
        }
        if (line.Count == 0)
        {
            return null;
        }
        budget -= line.Count;
        while (line.Count > 0 && line[^1] is (byte)'\n' or (byte)'\r')
        {
            line.RemoveAt(line.Count - 1);
        }
        return [.. line];
    }

    internal string? ReadTextLine(ref int budget)
    {
        var line = ReadLine(ref budget);
        if (line is null)
        {
            return null;
        }
        try
        {
            return new UTF8Encoding(false, true).GetString(line);
        }
        catch (DecoderFallbackException)
        {
            throw new InvalidDataException("the request head is not UTF-8");
        }
    }

    public void ReadExactly(Span<byte> target)
    {
        while (target.Length > 0)
        {
            if (!Fill())
            {
                throw new EndOfStreamException("the connection closed early");
            }
            var take = Math.Min(target.Length, _end - _start);
            _buffer.AsSpan(_start, take).CopyTo(target);
            _start += take;
            target = target[take..];
        }
    }

    /// <summary>Reads to the end of the stream, at most <paramref name="limit"/> bytes plus one.</summary>
    public byte[] ReadToEnd(long limit)
    {
        using var output = new MemoryStream();
        while (output.Length <= limit && Fill())
        {
            var take = (int)Math.Min(_end - _start, limit + 1 - output.Length);
            output.Write(_buffer, _start, take);
            _start += take;
        }
        return output.ToArray();
    }
}

/// <summary>
/// HTTP/1.1 as S3 needs it, for the server and the client: requests and responses with <c>Content-Length</c> or
/// chunked bodies, <c>Expect: 100-continue</c>, keep-alive, and the <c>aws-chunked</c> content encoding the AWS SDKs
/// stream uploads in.
/// </summary>
public static class S3Http
{
    /// <summary>The largest head (request line and headers) accepted.</summary>
    public const int MaxHead = 64 * 1024;

    public static string? Header(IEnumerable<(string Name, string Value)> headers, string name)
    {
        ArgumentNullException.ThrowIfNull(headers);
        foreach (var (field, value) in headers)
        {
            if (field.Equals(name, StringComparison.OrdinalIgnoreCase))
            {
                return value;
            }
        }
        return null;
    }

    /// <summary>Decodes <c>a=1&amp;b&amp;c=%20</c> into pairs.</summary>
    public static List<(string Name, string Value)> ParseQuery(string rawQuery)
    {
        ArgumentNullException.ThrowIfNull(rawQuery);
        var pairs = new List<(string, string)>();
        foreach (var pair in rawQuery.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var equals = pair.IndexOf('=', StringComparison.Ordinal);
            var (name, value) = equals < 0 ? (pair, "") : (pair[..equals], pair[(equals + 1)..]);
            pairs.Add((Descriptor.PercentDecode(name, true), Descriptor.PercentDecode(value, true)));
        }
        return pairs;
    }

    private static List<(string Name, string Value)> ReadHeaders(HttpReader reader, ref int budget)
    {
        var headers = new List<(string, string)>();
        while (true)
        {
            var line = reader.ReadTextLine(ref budget) ?? throw new InvalidDataException("the head ended early");
            if (line.Length == 0)
            {
                return headers;
            }
            var colon = line.IndexOf(':', StringComparison.Ordinal);
            if (colon < 0)
            {
                throw new InvalidDataException("a header has no colon");
            }
            headers.Add((line[..colon].Trim().ToLowerInvariant(), line[(colon + 1)..].Trim()));
        }
    }

    /// <summary>Reads a <c>Transfer-Encoding: chunked</c> body.</summary>
    private static byte[] ReadChunked(HttpReader reader, long maxBody)
    {
        using var body = new MemoryStream();
        Span<byte> end = stackalloc byte[2];
        while (true)
        {
            var budget = MaxHead;
            var line = reader.ReadTextLine(ref budget) ?? throw new InvalidDataException("a chunk ended early");
            if (!long.TryParse(line.Split(';')[0].Trim(), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var size)
                || size < 0)
            {
                throw new InvalidDataException("a chunk size is not hexadecimal");
            }
            if (size == 0)
            {
                ReadHeaders(reader, ref budget);
                return body.ToArray();
            }
            if (body.Length + size > maxBody)
            {
                throw new InvalidDataException("the body is too large");
            }
            var chunk = new byte[size];
            reader.ReadExactly(chunk);
            body.Write(chunk);
            reader.ReadExactly(end);
        }
    }

    /// <summary>The largest body this runtime holds in one array.</summary>
    public static long ClampBody(long maxBody) => Math.Min(maxBody, Array.MaxLength);

    /// <summary>
    /// Reads the next request of a connection, null when it is closed. Answers <c>Expect: 100-continue</c> on
    /// <paramref name="writer"/> before reading the body.
    /// </summary>
    public static S3Request? ReadRequest(HttpReader reader, Stream writer, long maxBody)
    {
        ArgumentNullException.ThrowIfNull(reader);
        ArgumentNullException.ThrowIfNull(writer);
        maxBody = ClampBody(maxBody);
        var budget = MaxHead;
        string line;
        while (true)
        {
            var read = reader.ReadTextLine(ref budget);
            if (read is null)
            {
                return null;
            }
            if (read.Length > 0)
            {
                line = read;
                break;
            }
        }
        var words = line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (words.Length < 3)
        {
            throw new InvalidDataException("a malformed request line");
        }
        var (method, target, version) = (words[0], words[1], words[2]);
        var headers = ReadHeaders(reader, ref budget);
        var question = target.IndexOf('?', StringComparison.Ordinal);
        var (rawPath, rawQuery) = question < 0 ? (target, "") : (target[..question], target[(question + 1)..]);
        var connection = (Header(headers, "connection") ?? "").ToLowerInvariant();
        var keepAlive = version == "HTTP/1.0"
            ? connection.Contains("keep-alive", StringComparison.Ordinal)
            : !connection.Contains("close", StringComparison.Ordinal);
        var expects = string.Equals(Header(headers, "expect"), "100-continue", StringComparison.OrdinalIgnoreCase);
        var chunked = (Header(headers, "transfer-encoding") ?? "").Contains("chunked", StringComparison.OrdinalIgnoreCase);
        long length = 0;
        if (Header(headers, "content-length") is { } value
            && !long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out length))
        {
            throw new InvalidDataException("a malformed Content-Length");
        }
        if (length > maxBody)
        {
            throw new InvalidDataException("the body is too large");
        }
        if (expects && (chunked || length > 0))
        {
            writer.Write("HTTP/1.1 100 Continue\r\n\r\n"u8);
            writer.Flush();
        }
        byte[] body;
        if (chunked)
        {
            body = ReadChunked(reader, maxBody);
        }
        else
        {
            body = new byte[length];
            reader.ReadExactly(body);
        }
        List<(string, string)> query;
        try
        {
            query = ParseQuery(rawQuery);
        }
        catch (S3Error error)
        {
            throw new InvalidDataException(error.Message);
        }
        return new S3Request
        {
            Method = method,
            RawPath = rawPath,
            RawQuery = rawQuery,
            Query = query,
            Headers = headers,
            Body = body,
            KeepAlive = keepAlive,
        };
    }

    public static string Reason(int status) => status switch
    {
        100 => "Continue",
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        304 => "Not Modified",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        411 => "Length Required",
        412 => "Precondition Failed",
        413 => "Payload Too Large",
        416 => "Range Not Satisfiable",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Unknown",
    };

    /// <summary>Writes a response; a <c>HEAD</c> response announces its length, sends no body.</summary>
    public static void WriteResponse(Stream writer, S3Response response, bool head, bool keepAlive)
    {
        ArgumentNullException.ThrowIfNull(writer);
        ArgumentNullException.ThrowIfNull(response);
        var text = new StringBuilder();
        text.Append(CultureInfo.InvariantCulture, $"HTTP/1.1 {response.Status} {Reason(response.Status)}\r\n");
        foreach (var (name, value) in response.Headers)
        {
            text.Append(name).Append(": ").Append(value).Append("\r\n");
        }
        var length = response.ContentLength ?? response.Body.Length;
        if (response.Status is not 204 and not 304)
        {
            text.Append(CultureInfo.InvariantCulture, $"Content-Length: {length}\r\n");
        }
        text.Append(keepAlive ? "Connection: keep-alive\r\n\r\n" : "Connection: close\r\n\r\n");
        WriteMessage(writer, text, head ? [] : response.Body);
    }

    // On Windows SslStream can encrypt even an empty write. A peer closing
    // after Content-Length: 0 can reset the socket with that record unread.
    internal static void WriteMessage(Stream writer, StringBuilder headers, byte[] body)
    {
        writer.Write(Encoding.UTF8.GetBytes(headers.ToString()));
        if (body.Length != 0)
        {
            writer.Write(body);
        }
        writer.Flush();
    }

    /// <summary>Reads a response; <paramref name="head"/> when it answers a <c>HEAD</c> request.</summary>
    public static S3Response ReadResponse(HttpReader reader, bool head, long maxBody)
    {
        ArgumentNullException.ThrowIfNull(reader);
        maxBody = ClampBody(maxBody);
        while (true)
        {
            var budget = MaxHead;
            var line = reader.ReadTextLine(ref budget) ?? throw new InvalidDataException("the connection closed");
            var words = line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            if (words.Length < 2 || !int.TryParse(words[1], NumberStyles.None, CultureInfo.InvariantCulture, out var status))
            {
                throw new InvalidDataException("a malformed status line");
            }
            var headers = ReadHeaders(reader, ref budget);
            if (status == 100)
            {
                continue;
            }
            var chunked = (Header(headers, "transfer-encoding") ?? "").Contains("chunked", StringComparison.OrdinalIgnoreCase);
            long? length = long.TryParse(Header(headers, "content-length"), NumberStyles.None, CultureInfo.InvariantCulture, out var parsed)
                ? parsed
                : null;
            byte[] body;
            if (head || status is 204 or 304)
            {
                body = [];
            }
            else if (chunked)
            {
                body = ReadChunked(reader, maxBody);
            }
            else if (length is { } known)
            {
                if (known > maxBody)
                {
                    throw new InvalidDataException("the body is too large");
                }
                body = new byte[known];
                reader.ReadExactly(body);
            }
            else
            {
                body = reader.ReadToEnd(maxBody);
            }
            var response = new S3Response(status) { Body = body, ContentLength = length };
            response.Headers.AddRange(headers);
            return response;
        }
    }

    private static S3Error BadDigest(string message) => new("BadDigest", 400, message);

    private static S3Error Incomplete() => new(
        "IncompleteBody",
        400,
        "You did not provide the number of bytes specified by the Content-Length HTTP header.");

    private static string TakeLine(byte[] body, ref int at)
    {
        if (at > body.Length)
        {
            throw Incomplete();
        }
        var end = body.AsSpan(at).IndexOf("\r\n"u8);
        if (end < 0)
        {
            throw Incomplete();
        }
        string line;
        try
        {
            line = new UTF8Encoding(false, true).GetString(body, at, end);
        }
        catch (DecoderFallbackException)
        {
            throw Incomplete();
        }
        at += end + 2;
        return line;
    }

    /// <summary>
    /// Decodes an <c>aws-chunked</c> body. With <paramref name="verified"/>, every chunk signature (and the trailer
    /// signature) is checked against the seed signature of the request; the trailing headers are returned.
    /// </summary>
    public static (byte[] Data, List<(string Name, string Value)> Trailers) DecodeAwsChunked(byte[] body, SigV4Verified? verified)
    {
        ArgumentNullException.ThrowIfNull(body);
        using var data = new MemoryStream(body.Length);
        var at = 0;
        var previous = verified?.Signature;
        while (true)
        {
            var line = TakeLine(body, ref at);
            var fields = line.Split(';');
            if (!int.TryParse(fields[0].Trim(), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var size)
                || size < 0)
            {
                throw Incomplete();
            }
            var signature = fields.Skip(1)
                .Select(field => field.Trim())
                .FirstOrDefault(field => field.StartsWith("chunk-signature=", StringComparison.Ordinal))?["chunk-signature=".Length..];
            if ((long)at + size > body.Length)
            {
                throw Incomplete();
            }
            var chunk = body.AsSpan(at, size);
            if (verified is not null && previous is not null)
            {
                if (signature is null)
                {
                    throw new S3Error("SignatureDoesNotMatch", 403, "A chunk has no signature.");
                }
                var expected = verified.ChunkSignature(previous, chunk);
                if (!SigV4.ConstantTimeEquals(expected, signature))
                {
                    throw new S3Error("SignatureDoesNotMatch", 403, "The chunk signature does not match.");
                }
                previous = expected;
            }
            data.Write(chunk);
            at += size;
            if (size == 0)
            {
                break;
            }
            if (at + 2 > body.Length || body[at] != (byte)'\r' || body[at + 1] != (byte)'\n')
            {
                throw Incomplete();
            }
            at += 2;
        }
        var trailers = new List<(string, string)>();
        string? trailerSignature = null;
        while (at < body.Length)
        {
            var line = TakeLine(body, ref at);
            if (line.Length == 0)
            {
                continue;
            }
            var colon = line.IndexOf(':', StringComparison.Ordinal);
            if (colon < 0)
            {
                throw Incomplete();
            }
            var name = line[..colon].Trim().ToLowerInvariant();
            var value = line[(colon + 1)..].Trim();
            if (name == "x-amz-trailer-signature")
            {
                trailerSignature = value;
            }
            else
            {
                trailers.Add((name, value));
            }
        }
        if (verified is not null && previous is not null && trailerSignature is not null)
        {
            var text = string.Concat(trailers.Select(pair => $"{pair.Item1}:{pair.Item2}\n"));
            var expected = verified.TrailerSignature(previous, text);
            if (!SigV4.ConstantTimeEquals(expected, trailerSignature))
            {
                throw new S3Error("SignatureDoesNotMatch", 403, "The trailer signature does not match.");
            }
        }
        return (data.ToArray(), trailers);
    }

    /// <summary>Encodes <paramref name="data"/> as an unsigned <c>aws-chunked</c> body with a checksum trailer.</summary>
    public static byte[] EncodeAwsChunked(ReadOnlySpan<byte> data, int chunk, (string Name, string Value)? trailer)
    {
        using var body = new MemoryStream(data.Length + 64);
        chunk = Math.Max(chunk, 1);
        for (var at = 0; at < data.Length; at += chunk)
        {
            var piece = data.Slice(at, Math.Min(chunk, data.Length - at));
            body.Write(Encoding.ASCII.GetBytes(piece.Length.ToString("x", CultureInfo.InvariantCulture) + "\r\n"));
            body.Write(piece);
            body.Write("\r\n"u8);
        }
        body.Write("0\r\n"u8);
        if (trailer is var (name, value))
        {
            body.Write(Encoding.UTF8.GetBytes($"{name}:{value}\r\n"));
        }
        body.Write("\r\n"u8);
        return body.ToArray();
    }

    /// <summary>Checks <c>Content-MD5</c> and every <c>x-amz-checksum-*</c> header or trailer against the bytes received.</summary>
    public static void VerifyChecksums(ReadOnlySpan<byte> data, IReadOnlyList<(string Name, string Value)> headers)
    {
        ArgumentNullException.ThrowIfNull(headers);
        if (Header(headers, "content-md5") is { } expectedMd5 && expectedMd5.Trim() != Digest.Base64(Digest.Md5(data)))
        {
            throw BadDigest("The Content-MD5 you specified did not match what we received.");
        }
        foreach (var (name, value) in headers)
        {
            if (!name.StartsWith("x-amz-checksum-", StringComparison.Ordinal))
            {
                continue;
            }
            var algorithm = name["x-amz-checksum-".Length..];
            if (algorithm is "type" or "algorithm" or "mode")
            {
                continue;
            }
            var actual = Digest.Checksum(algorithm, data)
                ?? throw S3Error.InvalidArgument($"The checksum algorithm {algorithm} is not supported.");
            if (actual != value.Trim())
            {
                throw BadDigest($"The {algorithm.ToUpperInvariant()} you specified did not match the calculated checksum.");
            }
        }
    }
}
