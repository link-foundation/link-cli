using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// The LFS sidecar (features specification, section 6): until links-fs has C# bindings, the C# <c>clink</c> serves
/// an LFS image (<c>--s3-volume IMAGE</c>, <c>--s3-blobs lfs:IMAGE</c> and <c>lfs:</c> erasure shards) through the
/// Rust <c>clink</c>, started as a child process on a loopback port with random keys and stopped with the server.
/// </summary>
public sealed class LfsSidecar : IDisposable
{
    /// <summary>The environment variable that names the Rust <c>clink</c> of the sidecar.</summary>
    public const string Variable = "CLINK_LFS_CLINK";

    private const int Interrupt = 2;

    private readonly Process _process;
    private readonly Task _drained;
    private int _stopped;

    private LfsSidecar(Process process, Task drained, string endpoint, S3Credentials credentials)
    {
        (_process, _drained, Endpoint, Credentials) = (process, drained, endpoint, credentials);
    }

    /// <summary><c>http://127.0.0.1:PORT</c>.</summary>
    public string Endpoint { get; }

    /// <summary>The random keys the sidecar was started with.</summary>
    public S3Credentials Credentials { get; }

    /// <summary>How long <see cref="Start"/> waits for the banner, and <see cref="Dispose"/> for the exit.</summary>
    public static TimeSpan Patience { get; } = TimeSpan.FromSeconds(60);

    // A prefix scan rather than a [GeneratedRegex]: CodeQL extracts C# without running source generators, so a
    // generated regex is a partial method with no body there (CS8795) and fails the analysis.
    private const string BannerPrefix = "clink S3 server listening on ";

    [DllImport("libc", EntryPoint = "kill", SetLastError = true, ExactSpelling = true)]
    private static extern int KillNative(int pid, int signal);

    /// <summary>
    /// The Rust <c>clink</c> to run: <paramref name="option"/> (<c>--s3-lfs-clink</c>), else
    /// <c>CLINK_LFS_CLINK</c>; without either <paramref name="what"/> fails with a message that names both.
    /// </summary>
    public static string ClinkPath(string? option, string what, Func<string, string?>? environment = null)
    {
        environment ??= Environment.GetEnvironmentVariable;
        var path = option ?? environment(Variable) ?? "";
        if (path.Length > 0)
        {
            return path;
        }
        throw new ArgumentException(
            $"{what} needs the Rust clink as a sidecar until links-fs has C# bindings: "
            + $"give its path with --s3-lfs-clink PATH or {Variable}.");
    }

    /// <summary>The address in a banner line, or null when the line is not the banner.</summary>
    public static string? BannerAddress(string? line)
    {
        if (line is null || !line.StartsWith(BannerPrefix, StringComparison.Ordinal))
        {
            return null;
        }
        var end = BannerPrefix.Length;
        while (end < line.Length && !char.IsWhiteSpace(line[end]))
        {
            end++;
        }
        return end > BannerPrefix.Length ? line[BannerPrefix.Length..end] : null;
    }

    /// <summary>
    /// The arguments of a sidecar serving <paramref name="image"/>; a new image is <paramref name="size"/> bytes.
    /// </summary>
    public static IReadOnlyList<string> Arguments(string image, ulong? size, long? minPartSize, S3Credentials credentials)
    {
        ArgumentNullException.ThrowIfNull(image);
        ArgumentNullException.ThrowIfNull(credentials);
        var arguments = new List<string> { "--serve", "127.0.0.1:0", "--s3", "--s3-volume", image };
        if (size is { } bytes)
        {
            arguments.AddRange(["--s3-volume-size", bytes.ToString(CultureInfo.InvariantCulture)]);
        }
        if (minPartSize is { } parts)
        {
            arguments.AddRange(["--s3-min-part-size", parts.ToString(CultureInfo.InvariantCulture)]);
        }
        arguments.AddRange(["--s3-access-key", credentials.AccessKey, "--s3-secret-key", credentials.SecretKey]);
        return arguments;
    }

    /// <summary>Random sidecar keys: <c>lfs-&lt;16 hex&gt;</c> and 48 hex digits.</summary>
    public static S3Credentials RandomCredentials() =>
        new(
            $"lfs-{Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8))}",
            Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24)));

    /// <summary>
    /// Starts <paramref name="clink"/> serving <paramref name="image"/> and returns once its banner is out. What the
    /// sidecar writes to standard error goes to ours.
    /// </summary>
    public static LfsSidecar Start(string clink, string image, ulong? size = null, long? minPartSize = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(clink);
        var credentials = RandomCredentials();
        var start = new ProcessStartInfo(clink)
        {
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        foreach (var argument in Arguments(image, size, minPartSize, credentials))
        {
            start.ArgumentList.Add(argument);
        }
        Process process;
        try
        {
            process = Process.Start(start) ?? throw new IOException($"The LFS sidecar {clink} could not start.");
        }
        catch (System.ComponentModel.Win32Exception error)
        {
            throw new IOException($"The LFS sidecar {clink} could not start: {error.Message}", error);
        }
        process.StandardInput.Close();
        process.ErrorDataReceived += (_, line) =>
        {
            if (line.Data is { } text)
            {
                DiagnosticOutput.WriteErrorLine(text);
            }
        };
        process.BeginErrorReadLine();
        var first = Task.Run(process.StandardOutput.ReadLine);
        if (!first.Wait(Patience))
        {
            Stop(process);
            throw new IOException($"The LFS sidecar {clink} did not print its banner in {Patience.TotalSeconds} s.");
        }
        var line = first.Result;
        if (line is null)
        {
            process.WaitForExit();
            var code = process.ExitCode;
            process.Dispose();
            throw new IOException($"The LFS sidecar {clink} exited ({code}) before it listened.");
        }
        if (BannerAddress(line) is not { } address)
        {
            Stop(process);
            process.Dispose();
            throw new IOException($"The LFS sidecar {clink} printed '{line}' instead of its banner.");
        }
        var drained = Task.Run(process.StandardOutput.ReadToEnd);
        return new LfsSidecar(process, drained, $"http://{address}", credentials);
    }

    /// <summary>
    /// A client of the sidecar, in its default region <c>us-east-1</c>; it sends <c>x-clink-replicated</c>, as every
    /// client a server makes.
    /// </summary>
    public S3ClientStore Client() => new(Endpoint, Credentials, "us-east-1") { Replicated = true };

    /// <summary>Interrupts <paramref name="process"/> as Ctrl+C would (it saves its image), else kills it; waits for it.</summary>
    private static void Stop(Process process)
    {
        try
        {
            if (process.HasExited)
            {
                return;
            }
            if (!OperatingSystem.IsWindows() && KillNative(process.Id, Interrupt) == 0 && process.WaitForExit(Patience))
            {
                return;
            }
            process.Kill(entireProcessTree: true);
            process.WaitForExit();
        }
        catch (InvalidOperationException)
        {
            // Already gone.
        }
    }

    /// <summary>Stops the sidecar as Ctrl+C would and waits for it.</summary>
    public void Dispose()
    {
        if (Interlocked.Exchange(ref _stopped, 1) != 0)
        {
            return;
        }
        Stop(_process);
        _drained.Wait(Patience);
        _process.Dispose();
    }
}
