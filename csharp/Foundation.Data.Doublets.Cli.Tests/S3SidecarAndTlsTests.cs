using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Foundation.Data.Doublets.Cli.ObjectStorage;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>A self-signed certificate for 127.0.0.1 and localhost, written as PEM files.</summary>
internal static class TestCertificates
{
    /// <summary>Writes <c>tls.pem</c> and <c>tls.key</c> (PKCS#8) into <paramref name="directory"/>.</summary>
    public static (string Certificate, string Key) Write(string directory)
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest("CN=127.0.0.1", key, HashAlgorithmName.SHA256);
        var names = new SubjectAlternativeNameBuilder();
        names.AddIpAddress(IPAddress.Loopback);
        names.AddDnsName("localhost");
        request.CertificateExtensions.Add(names.Build());
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
        using var certificate = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(30));
        var (certificatePath, keyPath) = (Path.Combine(directory, "tls.pem"), Path.Combine(directory, "tls.key"));
        File.WriteAllText(certificatePath, certificate.ExportCertificatePem() + "\n");
        File.WriteAllText(keyPath, key.ExportPkcs8PrivateKeyPem() + "\n");
        return (certificatePath, keyPath);
    }
}

/// <summary>The LFS sidecar's options and banner (features specification, section 6) and the TLS PEM files (section 7).</summary>
public class S3SidecarAndTlsTests
{
    [Fact]
    public void TheSidecarClinkComesFromTheOptionThenTheEnvironment()
    {
        Assert.Equal("/opt/clink", LfsSidecar.ClinkPath("/opt/clink", "--s3-volume memory", _ => "/env/clink"));
        Assert.Equal("/env/clink", LfsSidecar.ClinkPath(null, "--s3-volume memory", _ => "/env/clink"));
        var error = Assert.Throws<ArgumentException>(() => LfsSidecar.ClinkPath(null, "--s3-volume memory", _ => null));
        Assert.StartsWith("--s3-volume memory needs the Rust clink", error.Message, StringComparison.Ordinal);
        Assert.Contains("--s3-lfs-clink", error.Message, StringComparison.Ordinal);
        Assert.Contains(LfsSidecar.Variable, error.Message, StringComparison.Ordinal);
        Assert.Throws<ArgumentException>(() => LfsSidecar.ClinkPath("", "--s3-blobs lfs:x", _ => ""));
    }

    [Theory]
    [InlineData("clink S3 server listening on 127.0.0.1:40123 (LFS volume in RAM)", "127.0.0.1:40123")]
    [InlineData("clink S3 server listening on [::1]:9000 (links + files, tls)", "[::1]:9000")]
    [InlineData("clink S3 server listening on 127.0.0.1:8333", "127.0.0.1:8333")]
    [InlineData("clink S3 server listening on ", null)]
    [InlineData("warning: --s3 without --s3-access-key", null)]
    [InlineData(null, null)]
    public void ReadsTheAddressOfTheSidecarsBanner(string? line, string? address)
    {
        Assert.Equal(address, LfsSidecar.BannerAddress(line));
    }

    [Fact]
    public void StartsTheSidecarOnALoopbackPortWithItsOwnKeys()
    {
        var keys = new S3Credentials("lfs-key", "lfs-secret");
        Assert.Equal(
            ["--serve", "127.0.0.1:0", "--s3", "--s3-volume", "disk.img", "--s3-access-key", "lfs-key", "--s3-secret-key", "lfs-secret"],
            LfsSidecar.Arguments("disk.img", null, null, keys));
        Assert.Equal(
            [
                "--serve", "127.0.0.1:0", "--s3", "--s3-volume", "memory", "--s3-volume-size", "1048576",
                "--s3-min-part-size", "3", "--s3-access-key", "lfs-key", "--s3-secret-key", "lfs-secret",
            ],
            LfsSidecar.Arguments("memory", 1_048_576, 3, keys));

        var first = LfsSidecar.RandomCredentials();
        Assert.Matches("^lfs-[0-9a-f]{16}$", first.AccessKey);
        Assert.Matches("^[0-9a-f]{48}$", first.SecretKey);
        Assert.NotEqual(first, LfsSidecar.RandomCredentials());
    }

    [Fact]
    public void TlsDiagnosticsRequireExplicitOptIn()
    {
        Assert.Null(S3Settings.TlsTraceFor(null));
        Assert.Null(S3Settings.TlsTraceFor("0"));
        Assert.Null(S3Settings.TlsTraceFor("true"));
        Assert.Equal((Action<string>)Console.Error.WriteLine, S3Settings.TlsTraceFor("1"));
    }

    [Fact]
    public async Task TlsHandshakeTraceReportsThePhaseWithoutPeerData()
    {
        using var catalog = new TemporaryCatalog();
        var (certificatePath, keyPath) = TestCertificates.Write(catalog.Directory);
        using var certificate = TlsFiles.LoadServer(certificatePath, keyPath).Certificate;
        using var server = S3Server.Bind("127.0.0.1:0");
        var trace = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var settings = new S3Settings { Tls = certificate, TlsTrace = message => trace.TrySetResult(message) };
        var serving = Task.Run(() => server.Serve(catalog.Store, settings));
        try
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            using var peer = new TcpClient(AddressFamily.InterNetwork);
            await peer.ConnectAsync(server.LocalEndpoint, deadline.Token);
            peer.GetStream().Write("GET /private HTTP/1.1\r\n\r\n"u8);
            var message = await trace.Task.WaitAsync(deadline.Token);
            Assert.Matches(@"^S3 TLS connection 1 \(handshake\): \w+, \w+ 0x[0-9A-F]{8}$", message);
        }
        finally
        {
            server.Shutdown();
            await serving.WaitAsync(TimeSpan.FromSeconds(10));
        }
    }

    [Fact]
    public void TlsWithoutAPrivateKeyFailsBeforeWaitingForAPeer()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest("CN=localhost", key, HashAlgorithmName.SHA256);
        using var certificate = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));
        using var publicOnly = X509Certificate2.CreateFromPem(certificate.ExportCertificatePem());
        using var catalog = new TemporaryCatalog();
        using var server = S3Server.Bind("127.0.0.1:0");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var stop = deadline.Token.Register(server.Shutdown);
        Assert.Throws<NotSupportedException>(() => server.Serve(catalog.Store, new S3Settings { Tls = publicOnly }));
    }

    [Fact]
    public void LoadsTheServerCertificateItsKeyAndTheTrustedAuthorities()
    {
        var directory = Directory.CreateTempSubdirectory("clink-tls-");
        try
        {
            var (certificatePath, keyPath) = TestCertificates.Write(directory.FullName);
            var (certificate, chain) = TlsFiles.LoadServer(certificatePath, keyPath);
            using (certificate)
            {
                Assert.True(certificate.HasPrivateKey);
                Assert.Equal("CN=127.0.0.1", certificate.Subject);
                Assert.Empty(chain);
            }
            var authorities = TlsFiles.LoadAuthorities(certificatePath);
            Assert.Single(authorities);
            authorities[0].Dispose();

            var empty = Path.Combine(directory.FullName, "empty.pem");
            File.WriteAllText(empty, "");
            Assert.Contains("holds no PEM certificate", Assert.Throws<IOException>(() => TlsFiles.LoadAuthorities(empty)).Message, StringComparison.Ordinal);
            var error = Assert.Throws<IOException>(() => TlsFiles.LoadServer(certificatePath, empty));
            Assert.StartsWith($"--s3-tls-cert {certificatePath} and --s3-tls-key {empty}", error.Message, StringComparison.Ordinal);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }
}
