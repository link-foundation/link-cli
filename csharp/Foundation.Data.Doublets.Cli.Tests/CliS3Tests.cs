using System.Diagnostics;
using Foundation.Data.Doublets.Cli.ObjectStorage;
using static Foundation.Data.Doublets.Cli.Tests.ObjectStoreConformance;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary><c>clink --serve ADDR --s3</c> end to end: the executable serves S3, keeps what it stored and replicates (issue #216).</summary>
public class CliS3Tests
{
    private const string Access = "clink-test";
    private const string Secret = "clink-test-secret";
    private const string BannerPrefix = "clink S3 server listening on ";

    private sealed class Server : IDisposable
    {
        private readonly Process _process;

        private Server(Process process, string address, string banner)
        {
            _process = process;
            Address = address;
            Banner = banner;
        }

        public string Address { get; }

        public string Banner { get; }

        public string Url => $"{(Banner.EndsWith("tls)", StringComparison.Ordinal) ? "https" : "http")}://{Address}";

        public static async Task<Server> Start(params string[] extra)
        {
            string[] arguments = ["--serve", "127.0.0.1:0", "--s3", "--s3-access-key", Access, "--s3-secret-key", Secret, .. extra];
            var info = Clink.StartInfo(arguments);
            info.RedirectStandardError = false;
            var process = Process.Start(info)!;
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
            var line = await process.StandardOutput.ReadLineAsync(timeout.Token);
            if (line is null || !line.Trim().StartsWith(BannerPrefix, StringComparison.Ordinal))
            {
                process.Kill(entireProcessTree: true);
                process.WaitForExit();
                process.Dispose();
                throw new InvalidOperationException($"Unexpected banner '{line}'.");
            }
            var rest = line.Trim()[BannerPrefix.Length..];
            return new Server(process, rest[..rest.IndexOf(' ', StringComparison.Ordinal)], line.Trim());
        }

        public S3ClientStore Client(System.Security.Cryptography.X509Certificates.X509Certificate2Collection? trusted = null) =>
            new(Url, new S3Credentials(Access, Secret), "us-east-1") { TrustedCertificates = trusted };

        /// <summary>Stops the server the way a supervisor does and checks it exited cleanly.</summary>
        public void Stop()
        {
            if (OperatingSystem.IsWindows())
            {
                _process.Kill(entireProcessTree: true);
                _process.WaitForExit();
                return;
            }
            using (var kill = Process.Start("kill", _process.Id.ToString(System.Globalization.CultureInfo.InvariantCulture)))
            {
                kill.WaitForExit();
            }
            Assert.True(_process.WaitForExit(TimeSpan.FromSeconds(60)), "The server did not stop on SIGTERM.");
            Assert.Equal(0, _process.ExitCode);
        }

        public void Dispose()
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
                _process.WaitForExit();
            }
            _process.Dispose();
        }
    }

    private sealed class TemporaryDirectory : IDisposable
    {
        public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "clink-cli-s3-" + Guid.NewGuid().ToString("N"));

        public TemporaryDirectory() => Directory.CreateDirectory(Path);

        public string File(string name) => System.IO.Path.Combine(Path, name);

        public void Dispose()
        {
            try
            {
                Directory.Delete(Path, recursive: true);
            }
            catch (IOException)
            {
                // Left for the system to clean.
            }
        }
    }

    private static void Put(IObjectStore store, string bucket, string key, string data) =>
        store.PutObject(bucket, key, Bytes(data), new ObjectMeta { ContentType = "text/plain" }, WriteCondition.Always);

    private static byte[] Read(IObjectStore store, string bucket, string key) => store.ReadObject(bucket, key, null).Data;

    [Fact]
    public async Task HelpListsTheS3Options()
    {
        var result = await Clink.RunAsync("--help");
        Clink.AssertSucceeded(result);
        Assert.Matches(@"--s3\s", result.Stdout);
        foreach (var option in new[] { "--s3-blobs", "--s3-volume", "--s3-replica", "--s3-replication", "--s3-access-key", "--s3-max-body" })
        {
            Assert.Contains(option, result.Stdout, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task ALinksCatalogWithAFolderOfFilesSurvivesRestarts()
    {
        using var directory = new TemporaryDirectory();
        var database = directory.File("s3.links");
        string[] arguments = ["--db", database, "--s3-min-part-size", "1"];
        using (var server = await Server.Start(arguments))
        {
            Assert.Contains("links + files", server.Banner, StringComparison.Ordinal);
            var client = server.Client();
            client.CreateBucket("kept");
            Put(client, "kept", "notes/a.txt", "stored as links and bytes");
            var id = client.CreateUpload("kept", "big", new ObjectMeta());
            var first = client.UploadPart("kept", "big", id, 1, Bytes("ab"));
            var second = client.UploadPart("kept", "big", id, 2, Bytes("cd"));
            client.CompleteUpload("kept", "big", id, [(1, first), (2, second)]);
            server.Stop();
        }
        using (var server = await Server.Start(arguments))
        {
            var client = server.Client();
            Assert.Equal(Bytes("stored as links and bytes"), Read(client, "kept", "notes/a.txt"));
            Assert.Equal(Bytes("abcd"), Read(client, "kept", "big"));
            Assert.Equal(["big", "notes/a.txt"], Keys(client, "kept"));
            server.Stop();
        }
        Assert.True(Directory.Exists(database + ".objects"));
    }

    [Fact]
    public async Task RamBlobsServeAndWrongKeysAreRefused()
    {
        using var directory = new TemporaryDirectory();
        using var server = await Server.Start("--db", directory.File("s3.links"), "--s3-blobs", "memory");
        Assert.Contains("links + RAM", server.Banner, StringComparison.Ordinal);
        var client = server.Client();
        client.CreateBucket("ram");
        Put(client, "ram", "k", "volatile");
        Assert.Equal(Bytes("volatile"), Read(client, "ram", "k"));

        var stranger = new S3ClientStore(server.Url, new S3Credentials(Access, "wrong-secret"), "us-east-1");
        var error = Fails(stranger.ListBuckets);
        Assert.Equal((403, "SignatureDoesNotMatch"), (error.Status, error.Code));
        var anonymous = new S3ClientStore(server.Url, null, "us-east-1");
        Assert.Equal(403, Fails(anonymous.ListBuckets).Status);
        server.Stop();
    }

    [Fact]
    public async Task APrimaryReplicatesEveryWriteToItsReplicas()
    {
        using var directory = new TemporaryDirectory();
        using var replica = await Server.Start("--db", directory.File("replica.links"));
        using var primary = await Server.Start(
            "--db", directory.File("primary.links"), "--s3-replica", replica.Url, "--s3-replication", "sync");
        Assert.Contains("1 replica(s)", primary.Banner, StringComparison.Ordinal);
        var client = primary.Client();
        client.CreateBucket("mirrored");
        Put(client, "mirrored", "doc", "written once, stored twice");
        Assert.Equal(Bytes("written once, stored twice"), Read(replica.Client(), "mirrored", "doc"));
        client.DeleteObject("mirrored", "doc");
        Assert.Empty(replica.Client().ListObjects("mirrored", ""));
        primary.Stop();
        replica.Stop();
    }

    [Fact]
    public async Task APeerTakesEveryWriteOfAnActiveActiveNode()
    {
        using var directory = new TemporaryDirectory();
        // b is a primary too (its own peer is away), so it applies a's tombstones.
        using var b = await Server.Start(
            "--db", directory.File("b.links"), "--s3-node-id", "b", "--s3-peer", "http://127.0.0.1:1", "--s3-replication", "async");
        Assert.EndsWith("(links + files, 1 peer(s))", b.Banner, StringComparison.Ordinal);
        using var a = await Server.Start(
            "--db", directory.File("a.links"), "--s3-node-id", "a", "--s3-peer", b.Url, "--s3-replication", "sync:1",
            "--s3-reconcile-every", "500");
        Assert.EndsWith("(links + files, 1 peer(s))", a.Banner, StringComparison.Ordinal);
        var client = a.Client();
        client.CreateBucket("shared");
        Put(client, "shared", "doc", "written on a");
        Assert.Equal(Bytes("written on a"), Read(b.Client(), "shared", "doc"));
        client.DeleteObject("shared", "doc");
        Assert.DoesNotContain("doc", Keys(b.Client(), "shared"));
        a.Stop();
        b.Stop();
    }

    [Fact]
    public async Task ServesHttpsWithThePemFilesItIsGiven()
    {
        using var directory = new TemporaryDirectory();
        var (certificate, key) = TestCertificates.Write(directory.Path);
        using var server = await Server.Start(
            "--db", directory.File("tls.links"), "--s3-tls-cert", certificate, "--s3-tls-key", key, "--s3-tls-ca", certificate);
        Assert.EndsWith("(links + files, tls)", server.Banner, StringComparison.Ordinal);
        Assert.StartsWith("https://", server.Url, StringComparison.Ordinal);
        var client = server.Client(TlsFiles.LoadAuthorities(certificate));
        client.CreateBucket("secure");
        Put(client, "secure", "k", "over TLS");
        Assert.Equal(Bytes("over TLS"), Read(client, "secure", "k"));
        Assert.ThrowsAny<Exception>(() => server.Client().ListBuckets());
        server.Stop();
    }

    [Fact]
    public async Task ErasureCodesTheBytesAcrossItsShards()
    {
        using var directory = new TemporaryDirectory();
        var shard = directory.File("shard");
        using var server = await Server.Start(
            "--db", directory.File("e.links"), "--s3-erasure", "2+1", "--s3-shard", "memory", "--s3-shard", $"dir:{shard}",
            "--s3-shard", "ram", "--s3-scrub-every", "100");
        Assert.EndsWith("(links + erasure 2+1)", server.Banner, StringComparison.Ordinal);
        var client = server.Client();
        client.CreateBucket("coded");
        Put(client, "coded", "k", "split into two data shards and one parity shard");
        Assert.Equal(Bytes("split into two data shards and one parity shard"), Read(client, "coded", "k"));
        Assert.NotEmpty(Directory.GetFiles(shard, "*", SearchOption.AllDirectories));
        server.Stop();
    }

    [Theory]
    [InlineData("dir:/srv/blobs", "dir", "/srv/blobs")]
    [InlineData("dir:C:\\blobs", "dir", "C:\\blobs")]
    [InlineData("lfs:disk.img", "lfs", "disk.img")]
    [InlineData("ram", "memory", "")]
    [InlineData("plain", "dir", "plain")]
    [InlineData("C:\\Temp\\plain", "dir", "C:\\Temp\\plain")]
    [InlineData("d:/blobs", "dir", "d:/blobs")]
    [InlineData("tape:/dev/st0", "tape", "/dev/st0")]
    public void ReadsBlobKindsAndBarePathsWithDriveLetters(string blobs, string kind, string place)
    {
        Assert.Equal((kind, place), CliS3.BlobsKind(blobs));
    }

    [Theory]
    [InlineData("--s3 needs --serve", new[] { "--s3" })]
    // System.CommandLine takes an unknown --s3-colour for the query argument and refuses the extra 'red'.
    [InlineData("Unrecognized command or argument 'red'", new[] { "--serve", "127.0.0.1:0", "--s3-colour", "red" })]
    [InlineData("go together", new[] { "--serve", "127.0.0.1:0", "--s3-access-key", "only" })]
    [InlineData("Invalid --s3-blobs", new[] { "--serve", "127.0.0.1:0", "--s3-blobs", "tape:/dev/st0" })]
    [InlineData("Invalid --s3-replication", new[] { "--serve", "127.0.0.1:0", "--s3-replication", "sometimes" })]
    [InlineData("drop --s3-blobs", new[] { "--serve", "127.0.0.1:0", "--s3-volume", "memory", "--s3-blobs", "memory" })]
    [InlineData("--s3-volume-size", new[] { "--serve", "127.0.0.1:0", "--s3-volume-size", "12Q", "--s3-volume", "memory" })]
    [InlineData("TCP only", new[] { "--serve", "unix:/tmp/x.sock", "--s3" })]
    [InlineData("CLINK_LFS_CLINK", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-volume", "memory" })]
    [InlineData("CLINK_LFS_CLINK", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-blobs", "lfs:/tmp/blobs.lfs" })]
    [InlineData("CLINK_LFS_CLINK", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-erasure", "1+0", "--s3-shard", "lfs:/tmp/shard.lfs" })]
    [InlineData("--s3-shard needs --s3-erasure K+M.", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-shard", "memory" })]
    [InlineData("drop --s3-erasure", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-volume", "memory", "--s3-erasure", "1+0", "--s3-shard", "memory" })]
    [InlineData("drop --s3-blobs", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-blobs", "memory", "--s3-erasure", "1+0", "--s3-shard", "memory" })]
    [InlineData("Invalid --s3-erasure value '4'", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-erasure", "4" })]
    [InlineData("--s3-erasure 2+1 needs 3 --s3-shard, not 1.", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-erasure", "2+1", "--s3-shard", "memory" })]
    [InlineData("Invalid --s3-shard value 'tape:/dev/st0'", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-erasure", "1+0", "--s3-shard", "tape:/dev/st0" })]
    [InlineData("--s3-tls-cert and --s3-tls-key go together.", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-tls-cert", "cert.pem" })]
    [InlineData("--s3-node-id needs a non-empty id.", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-node-id", "" })]
    [InlineData("Invalid --s3-reconcile-every value 'soon' (milliseconds).", new[] { "--serve", "127.0.0.1:0", "--s3", "--s3-reconcile-every", "soon" })]
    public async Task RejectsInconsistentS3Options(string message, string[] extra)
    {
        using var directory = new TemporaryDirectory();
        var result = await Clink.RunAsync(["--db", directory.File("s3.links"), .. extra]);
        Assert.True(result.ExitCode != 0, $"{string.Join(' ', extra)} should fail");
        Assert.Contains(message, result.Stderr, StringComparison.Ordinal);
    }
}
