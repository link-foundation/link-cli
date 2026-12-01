using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// The PEM files of TLS (features specification, section 7): <c>--s3-tls-cert</c> (a chain, the server's own
/// certificate first), <c>--s3-tls-key</c> (PKCS#8, PKCS#1 or SEC1) and <c>--s3-tls-ca</c> (trusted CAs).
/// </summary>
public static class TlsFiles
{
    /// <summary>The server certificate with its private key, and the rest of the chain.</summary>
    public static (X509Certificate2 Certificate, X509Certificate2Collection Chain) LoadServer(string certificatePath, string keyPath)
    {
        ArgumentNullException.ThrowIfNull(certificatePath);
        ArgumentNullException.ThrowIfNull(keyPath);
        X509Certificate2 certificate;
        var chain = new X509Certificate2Collection();
        try
        {
            certificate = X509Certificate2.CreateFromPemFile(certificatePath, keyPath);
            chain.ImportFromPemFile(certificatePath);
        }
        catch (CryptographicException error)
        {
            throw new IOException($"--s3-tls-cert {certificatePath} and --s3-tls-key {keyPath}: {error.Message}", error);
        }
        if (OperatingSystem.IsWindows())
        {
            // SChannel does not take the ephemeral keys of PEM files.
            using var ephemeral = certificate;
            certificate = X509CertificateLoader.LoadPkcs12(ephemeral.Export(X509ContentType.Pkcs12), null);
        }
        var rest = new X509Certificate2Collection();
        for (var index = 1; index < chain.Count; index++)
        {
            rest.Add(chain[index]);
        }
        chain[0].Dispose();
        return (certificate, rest);
    }

    /// <summary>The CA certificates of a PEM file, trusted on top of the platform's roots.</summary>
    public static X509Certificate2Collection LoadAuthorities(string path)
    {
        ArgumentNullException.ThrowIfNull(path);
        var authorities = new X509Certificate2Collection();
        try
        {
            authorities.ImportFromPemFile(path);
        }
        catch (CryptographicException error)
        {
            throw new IOException($"--s3-tls-ca {path}: {error.Message}", error);
        }
        if (authorities.Count == 0)
        {
            throw new IOException($"--s3-tls-ca {path} holds no PEM certificate.");
        }
        return authorities;
    }
}
