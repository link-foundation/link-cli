using System.Net.Sockets;
using System.Text;
using Foundation.Data.Doublets.Cli.ObjectStorage;
using static Foundation.Data.Doublets.Cli.Tests.ObjectStoreConformance;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>An S3 server over a fresh links catalog, served on its own thread until disposed.</summary>
public sealed class RunningS3 : IDisposable
{
    public static readonly S3Credentials Credentials = new("clinkadmin", "clink-secret-key");

    private readonly S3Server _server;
    private readonly TemporaryCatalog _catalog;
    private readonly Thread _thread;
    private Exception? _failure;

    public RunningS3(bool signed)
    {
        _catalog = new TemporaryCatalog();
        _server = S3Server.Bind("127.0.0.1:0");
        Address = _server.LocalEndpoint.ToString();
        var settings = new S3Settings { Credentials = signed ? [Credentials] : [] };
        _thread = new Thread(() =>
        {
            try
            {
                _server.Serve(_catalog.Store, settings);
            }
            catch (Exception error)
            {
                _failure = error;
            }
        })
        { IsBackground = true, Name = "test S3 server" };
        _thread.Start();
    }

    public string Address { get; }

    public S3ClientStore Client(bool signed) => new($"http://{Address}", signed ? Credentials : null, "us-east-1");

    public void Dispose()
    {
        _server.Shutdown();
        _thread.Join();
        _server.Dispose();
        _catalog.Dispose();
        Assert.Null(_failure);
    }
}

/// <summary>The server and the client over TCP: signed, presigned and aws-chunked requests (issue #216).</summary>
public class S3NetworkTests
{
    private static S3Response Exchange(string address, byte[] bytes)
    {
        var split = address.LastIndexOf(':');
        using var client = new TcpClient(address[..split], int.Parse(address[(split + 1)..], System.Globalization.CultureInfo.InvariantCulture));
        using var stream = client.GetStream();
        stream.Write(bytes);
        return S3Http.ReadResponse(new HttpReader(stream), head: false, 1 << 20);
    }

    private static byte[] SignedBytes(string address, string method, string path, (string, string)[] extra, string hash, byte[] body)
    {
        List<(string, string)> headers = [("host", address), .. extra];
        SigV4.Sign(RunningS3.Credentials, "us-east-1", method, path, "", headers, hash, ObjectStoreRules.NowMillis());
        var head = new StringBuilder($"{method} {path} HTTP/1.1\r\n");
        foreach (var (name, value) in headers)
        {
            head.Append($"{name}: {value}\r\n");
        }
        head.Append($"content-length: {body.Length}\r\nconnection: close\r\n\r\n");
        return [.. Encoding.UTF8.GetBytes(head.ToString()), .. body];
    }

    [Fact]
    public void TheServerConformsThroughTheClient()
    {
        using var running = new RunningS3(signed: true);
        // The catalog behind the server takes parts of 3 bytes, as the local runs.
        Run(running.Client(signed: true));
    }

    [Fact]
    public void TheServerRefusesUnsignedAndForgedRequests()
    {
        using var running = new RunningS3(signed: true);
        var anonymous = Exchange(running.Address, Bytes("GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n"));
        Assert.Equal(403, anonymous.Status);
        var forged = new S3ClientStore($"http://{running.Address}", new S3Credentials("clinkadmin", "wrong"), "us-east-1");
        Assert.Equal("SignatureDoesNotMatch", Fails(forged.ListBuckets).Code);
        using var open = new RunningS3(signed: false);
        Assert.Empty(open.Client(signed: false).ListBuckets());
    }

    [Fact]
    public void TheServerTakesAwsChunkedUploadsWithTrailingChecksums()
    {
        using var running = new RunningS3(signed: true);
        running.Client(signed: true).CreateBucket("stream");
        var data = Bytes(string.Concat(Enumerable.Repeat("streamed through aws-chunked encoding", 50)));
        var crc = Digest.Checksum("CRC32", data)!;
        S3Response Send(string trailer)
        {
            var body = S3Http.EncodeAwsChunked(data, 512, ("x-amz-checksum-crc32", trailer));
            (string, string)[] headers =
            [
                ("content-encoding", "aws-chunked"),
                ("x-amz-decoded-content-length", data.Length.ToString(System.Globalization.CultureInfo.InvariantCulture)),
                ("x-amz-trailer", "x-amz-checksum-crc32"),
            ];
            return Exchange(running.Address, SignedBytes(running.Address, "PUT", "/stream/object", headers, SigV4.StreamingUnsignedTrailer, body));
        }
        Assert.Equal(400, Send(Digest.Base64(new byte[4])).Status);
        Assert.Equal(200, Send(crc).Status);
        Assert.Equal(data, running.Client(signed: true).ReadObject("stream", "object", null).Data);

        var tampered = SignedBytes(running.Address, "PUT", "/stream/x", [], Digest.Sha256Hex(Bytes("tampered")), Bytes("original"));
        Assert.Equal(400, Exchange(running.Address, tampered).Status);
        var unsigned = SignedBytes(running.Address, "PUT", "/stream/y", [], SigV4.UnsignedPayload, Bytes("unsigned body"));
        Assert.Equal(200, Exchange(running.Address, unsigned).Status);
    }

    [Fact]
    public void PresignedUrlsReadWithoutHeaders()
    {
        using var running = new RunningS3(signed: true);
        var store = running.Client(signed: true);
        store.CreateBucket("share");
        store.PutObject("share", "file.txt", Bytes("shared"), new ObjectMeta(), WriteCondition.Always);
        var query = SigV4.Presign(RunningS3.Credentials, "us-east-1", "GET", running.Address, "/share/file.txt", 60, ObjectStoreRules.NowMillis());
        var get = $"GET /share/file.txt?{query} HTTP/1.1\r\nhost: {running.Address}\r\nconnection: close\r\n\r\n";
        var response = Exchange(running.Address, Bytes(get));
        Assert.Equal(200, response.Status);
        Assert.Equal(Bytes("shared"), response.Body);
        var tampered = get.Replace("/share/file.txt?", "/share/other.txt?", StringComparison.Ordinal);
        Assert.Equal(403, Exchange(running.Address, Bytes(tampered)).Status);
    }

    [Fact]
    public void TheServerRefusesBodiesOverItsLimit()
    {
        using var catalog = new TemporaryCatalog();
        using var server = S3Server.Bind("127.0.0.1:0");
        var address = server.LocalEndpoint.ToString();
        var thread = new Thread(() => server.Serve(catalog.Store, new S3Settings { MaxBody = 8 })) { IsBackground = true };
        thread.Start();
        try
        {
            Assert.Equal(200, Exchange(address, Bytes("PUT /small HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")).Status);
            var big = Exchange(address, Bytes("PUT /small/k HTTP/1.1\r\nhost: x\r\ncontent-length: 9\r\nconnection: close\r\n\r\n123456789"));
            Assert.Equal(400, big.Status);
            Assert.Contains("EntityTooLarge", Encoding.UTF8.GetString(big.Body), StringComparison.Ordinal);
        }
        finally
        {
            server.Shutdown();
            thread.Join();
        }
        Assert.Empty(catalog.Store.ListObjects("small", ""));
    }
}
