using System.CommandLine;
using System.Globalization;
using Foundation.Data.Doublets.Cli.Ipc;
using Foundation.Data.Doublets.Cli.ObjectStorage;

namespace Foundation.Data.Doublets.Cli;

/// <summary>
/// <c>--s3</c>: <c>--serve</c> speaks the S3 REST API (issue #216), as the Rust <c>clink</c> does.
/// </summary>
/// <remarks>
/// The catalog of buckets, objects and uploads is links in <c>--db</c> (with every links decorator the other options
/// add: transactions, version control...); the bytes are files in a folder (<c>--s3-blobs dir:PATH</c>, the default
/// <c>&lt;db&gt;.objects</c>) or in RAM (<c>memory</c>). <c>--s3-replica URL</c> (repeatable) copies every write to
/// other S3 nodes, in the request (<c>--s3-replication sync[:ACKS]</c>) or after it (<c>async</c>). LFS volumes
/// (<c>--s3-volume</c>, <c>--s3-blobs lfs:IMAGE</c>) are only in the Rust <c>clink</c>.
/// </remarks>
public sealed class CliS3
{
    private readonly Option<bool> _s3 = new("--s3")
    {
        Description = "With --serve: speak the S3 REST API, the catalog as links in --db",
        DefaultValueFactory = _ => false,
    };

    private readonly Option<string[]> _blobs = Valued("--s3-blobs", "dir:PATH|memory|lfs:IMAGE", "Where object bytes live (default: dir:<db>.objects)");
    private readonly Option<string[]> _volume = Valued("--s3-volume", "IMAGE|memory", "Keep catalog and bytes in one LFS volume instead of --db (Rust clink only)");
    private readonly Option<string[]> _volumeSize = Valued("--s3-volume-size", "SIZE", "Size of a new LFS volume, e.g. 512M or 4G (default: 1G)");
    private readonly Option<string[]> _replica = Valued("--s3-replica", "URL", "Copy every write to another S3 node (repeatable)");
    private readonly Option<string[]> _replication = Valued("--s3-replication", "sync|sync:N|async", "Wait for all (or N) replicas in the request, or catch up later");
    private readonly Option<string[]> _accessKey = Valued("--s3-access-key", "KEY", "Signature V4 credentials (env CLINK_S3_ACCESS_KEY/SECRET_KEY)");
    private readonly Option<string[]> _secretKey = Valued("--s3-secret-key", "SECRET", "Signature V4 credentials (env CLINK_S3_ACCESS_KEY/SECRET_KEY)");
    private readonly Option<string[]> _region = Valued("--s3-region", "REGION", "Region (default: us-east-1)");
    private readonly Option<string[]> _domain = Valued("--s3-domain", "DOMAIN", "Domain for <bucket>.<domain> hosts");
    private readonly Option<string[]> _maxBody = Valued("--s3-max-body", "SIZE", "Largest request body (5G)");
    private readonly Option<string[]> _minPartSize = Valued("--s3-min-part-size", "SIZE", "Smallest multipart part (5M)");
    private readonly Option<string[]> _maintainEvery = Valued("--s3-maintain-every", "MS", "Interval of asynchronous replication and cleanup (default: 1000)");

    /// <summary>The <c>--s3-*</c> options that take a value; repeated, the last one counts (but <c>--s3-replica</c>).</summary>
    private static Option<string[]> Valued(string name, string valueName, string description) => new(name)
    {
        Description = description,
        HelpName = valueName,
        Arity = ArgumentArity.OneOrMore,
        AllowMultipleArgumentsPerToken = false,
    };

    private IEnumerable<Option<string[]>> ValuedOptions =>
    [
        _blobs, _volume, _volumeSize, _replica, _replication, _accessKey, _secretKey, _region, _domain, _maxBody,
        _minPartSize, _maintainEvery,
    ];

    public void AddTo(RootCommand command)
    {
        ArgumentNullException.ThrowIfNull(command);
        command.Options.Add(_s3);
        foreach (var option in ValuedOptions)
        {
            command.Options.Add(option);
        }
    }

    /// <summary>True when <c>--s3</c> (or any <c>--s3-*</c> option) was given.</summary>
    public bool Requested(ParseResult parsed)
    {
        ArgumentNullException.ThrowIfNull(parsed);
        return parsed.GetValue(_s3) || ValuedOptions.Any(option => parsed.GetResult(option) is not null);
    }

    /// <summary>True when the whole store would live in an LFS volume, without <c>--db</c>.</summary>
    public bool UsesVolume(ParseResult parsed) => Requested(parsed) && Last(parsed, _volume) is not null;

    private static string? Last(ParseResult parsed, Option<string[]> option) =>
        parsed.GetValue(option) is { Length: > 0 } values ? values[^1] : null;

    /// <summary><c>1073741824</c>, <c>512M</c>, <c>1G</c>, <c>2T</c> (an <c>iB</c> or <c>B</c> suffix is allowed).</summary>
    public static ulong ParseSize(string option, string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        text = text.Trim();
        var at = 0;
        while (at < text.Length && char.IsAsciiDigit(text[at]))
        {
            at++;
        }
        var (digits, unit) = (text[..at], text[at..].Trim().ToUpperInvariant());
        while (unit.EndsWith("IB", StringComparison.Ordinal))
        {
            unit = unit[..^2];
        }
        unit = unit.TrimEnd('B');
        var shift = unit switch
        {
            "" => 0,
            "K" => 10,
            "M" => 20,
            "G" => 30,
            "T" => 40,
            _ => throw new CliS3Exception($"Invalid --{option} value '{text}'. Use bytes or a K, M, G or T suffix."),
        };
        if (!ulong.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out var number))
        {
            throw new CliS3Exception($"Invalid --{option} value '{text}'.");
        }
        try
        {
            return checked(number * (1UL << shift));
        }
        catch (OverflowException)
        {
            throw new CliS3Exception($"--{option} value '{text}' is too large.");
        }
    }

    /// <summary><c>sync</c> (every replica), <c>sync:N</c> (N replicas) or <c>async</c>.</summary>
    public static Synchronization ParseReplication(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        text = text.Trim().ToLowerInvariant();
        var colon = text.IndexOf(':', StringComparison.Ordinal);
        if (colon < 0 && text == "async")
        {
            return Synchronization.Async;
        }
        if (colon < 0 && text == "sync")
        {
            return Synchronization.Sync(int.MaxValue);
        }
        if (colon >= 0 && text[..colon] == "sync")
        {
            var acks = text[(colon + 1)..];
            return int.TryParse(acks, NumberStyles.None, CultureInfo.InvariantCulture, out var count)
                ? Synchronization.Sync(count)
                : throw new CliS3Exception($"Invalid --s3-replication acknowledgements '{acks}'.");
        }
        throw new CliS3Exception($"Invalid --s3-replication value '{text}'. Use 'sync', 'sync:N' or 'async'.");
    }

    /// <summary>The <c>--s3*</c> options, checked.</summary>
    private sealed record Options(
        string? Volume,
        string? Blobs,
        IReadOnlyList<string> Replicas,
        Synchronization Replication,
        S3Credentials? Credentials,
        S3Settings Settings,
        long? MinPartSize);

    private Options Parse(ParseResult parsed)
    {
        var access = Last(parsed, _accessKey) ?? Environment.GetEnvironmentVariable("CLINK_S3_ACCESS_KEY");
        var secret = Last(parsed, _secretKey) ?? Environment.GetEnvironmentVariable("CLINK_S3_SECRET_KEY");
        S3Credentials? credentials = (access, secret) switch
        {
            ({ Length: > 0 } accessKey, { } secretKey) => new S3Credentials(accessKey, secretKey),
            (null, null) => null,
            _ => throw new CliS3Exception("--s3-access-key and --s3-secret-key go together."),
        };
        var settings = new S3Settings
        {
            Credentials = credentials is null ? [] : [credentials],
            Api = new S3ApiSettings
            {
                Region = Last(parsed, _region) ?? "us-east-1",
                Domain = Last(parsed, _domain),
            },
        };
        if (Last(parsed, _maxBody) is { } maxBody)
        {
            settings = settings with { MaxBody = (long)Math.Min(ParseSize("s3-max-body", maxBody), long.MaxValue) };
        }
        if (Last(parsed, _maintainEvery) is { } every)
        {
            var millisText = every.Trim();
            while (millisText.EndsWith("ms", StringComparison.Ordinal))
            {
                millisText = millisText[..^2];
            }
            if (!ulong.TryParse(millisText, NumberStyles.None, CultureInfo.InvariantCulture, out var millis))
            {
                throw new CliS3Exception($"Invalid --s3-maintain-every value '{every}' (milliseconds).");
            }
            settings = settings with { MaintainEvery = TimeSpan.FromMilliseconds(Math.Clamp(millis, 1UL, (ulong)int.MaxValue)) };
        }
        if (Last(parsed, _volumeSize) is { } volumeSize)
        {
            // Checked as in the Rust clink, though only its LFS volumes use it.
            ParseSize("s3-volume-size", volumeSize);
        }
        var options = new Options(
            Last(parsed, _volume),
            Last(parsed, _blobs),
            parsed.GetValue(_replica) ?? [],
            Last(parsed, _replication) is { } replication ? ParseReplication(replication) : Synchronization.Sync(int.MaxValue),
            credentials,
            settings,
            Last(parsed, _minPartSize) is { } minPartSize
                ? (long)Math.Min(ParseSize("s3-min-part-size", minPartSize), long.MaxValue)
                : null);
        if (options.Volume is not null && options.Blobs is not null)
        {
            throw new CliS3Exception("--s3-volume keeps the bytes in the volume; drop --s3-blobs.");
        }
        return options;
    }

    /// <summary>The address <c>--serve</c> gives, which must be TCP.</summary>
    private static string Address(IReadOnlyList<string> serve, bool graphql, bool forward, bool hasQuery)
    {
        if (serve.Count == 0)
        {
            throw new CliS3Exception("--s3 needs --serve <ADDR> to listen on.");
        }
        if (serve.Count > 1 || graphql || forward)
        {
            throw new CliS3Exception("--s3 serves HTTP on one TCP address; give --serve once, without --graphql or --forward.");
        }
        if (hasQuery)
        {
            throw new CliS3Exception("--serve does not take a query.");
        }
        Endpoint endpoint;
        try
        {
            endpoint = Endpoint.Parse(serve[0]);
        }
        catch (IOException error)
        {
            throw new CliS3Exception(error.Message);
        }
        if (endpoint.Kind != "tcp")
        {
            throw new CliS3Exception($"--s3 serves HTTP over TCP only, not over `{endpoint.Kind}:`.");
        }
        return endpoint.Address;
    }

    /// <summary>
    /// <c>--s3-volume</c>: the C# <c>clink</c> has no LFS volumes, so after checking the options this explains that.
    /// </summary>
    public int RunVolume(ParseResult parsed) => Report(() =>
    {
        Parse(parsed);
        throw new CliS3Exception(
            "--s3-volume needs the Rust clink (built with the `lfs` feature); this clink keeps the catalog in --db "
            + "and the bytes in --s3-blobs dir:PATH or memory.");
    });

    /// <summary>
    /// Serves the catalog in <paramref name="links"/> (with its decorators), the bytes where <c>--s3-blobs</c> says,
    /// until Ctrl+C or SIGTERM, or until <paramref name="started"/>'s server is stopped. <paramref name="save"/> makes
    /// the links durable after each request and once more at the end.
    /// </summary>
    public int Run(
        ParseResult parsed,
        string db,
        IReadOnlyList<string> serve,
        bool graphql,
        bool forward,
        bool hasQuery,
        INamedTypesLinks<uint> links,
        Action? save,
        Action<S3Server>? started = null) => Report(() =>
    {
        ArgumentNullException.ThrowIfNull(parsed);
        var options = Parse(parsed);
        var blobs = options.Blobs ?? $"dir:{db}.objects";
        var (kind, place) = BlobsKind(blobs);
        if (kind is not ("memory" or "ram" or "dir" or "lfs"))
        {
            throw new CliS3Exception($"Invalid --s3-blobs value '{blobs}'. Use 'dir:PATH', 'memory' or 'lfs:IMAGE'.");
        }
        if (kind == "lfs")
        {
            throw new CliS3Exception(
                "--s3-blobs lfs:IMAGE needs the Rust clink (built with the `lfs` feature); use dir:PATH or memory here.");
        }
        var address = Address(serve, graphql, forward, hasQuery);
        IBlobStore store = kind == "dir" ? DirectoryBlobStore.Open(place) : new MemoryBlobStore();
        var mode = kind == "dir" ? "links + files" : "links + RAM";
        var catalog = new LinksObjectStore(links, store, save)
        {
            MinPartSize = options.MinPartSize ?? ObjectStoreRules.MinPartSize,
        };
        Serve(options, address, catalog, mode, started);
        save?.Invoke();
    });

    /// <summary>
    /// Reads <c>--s3-blobs</c>: <c>KIND:PLACE</c>, <c>memory</c> (or <c>ram</c>), or a bare
    /// folder path, which may start with a Windows drive letter (<c>C:\data</c>).
    /// </summary>
    public static (string Kind, string Place) BlobsKind(string blobs)
    {
        var colon = blobs.IndexOf(':', StringComparison.Ordinal);
        if (colon == 1 && char.IsAsciiLetter(blobs[0]))
        {
            return ("dir", blobs);
        }
        return colon >= 0
            ? (blobs[..colon], blobs[(colon + 1)..])
            : blobs is "memory" or "ram" ? ("memory", "") : ("dir", blobs);
    }

    private static void Serve(Options options, string address, IObjectStore primary, string mode, Action<S3Server>? started)
    {
        using var server = S3Server.Bind(address);
        using var stopSignals = new StopSignals(server.Shutdown);
        var settings = options.Settings;
        if (settings.Credentials.Count == 0)
        {
            Console.Error.WriteLine("warning: --s3 without --s3-access-key: every request is anonymous and allowed.");
        }
        var replicas = new List<IObjectStore>();
        foreach (var url in options.Replicas)
        {
            try
            {
                replicas.Add(new S3ClientStore(url, options.Credentials, settings.Api.Region));
            }
            catch (S3Error error)
            {
                throw new CliS3Exception($"--s3-replica {url}: {error.Message}");
            }
        }
        var suffix = replicas.Count == 0 ? "" : $", {replicas.Count} replica(s)";
        Console.WriteLine($"clink S3 server listening on {server.LocalEndpoint} ({mode}{suffix})");
        Console.Out.Flush();
        started?.Invoke(server);
        if (replicas.Count == 0)
        {
            server.Serve(primary, settings);
            return;
        }
        var replicated = new ReplicatedObjectStore(primary, replicas, options.Replication);
        server.Serve(replicated, settings);
        try
        {
            // A last catch-up for asynchronous replicas; what fails stays missing until the reconciliation of the
            // next start.
            replicated.Maintain();
        }
        catch (Exception)
        {
            // Reported by the next start's reconciliation.
        }
    }

    private static int Report(Action run)
    {
        try
        {
            run();
            return 0;
        }
        catch (Exception error) when (error is CliS3Exception or S3Error or IOException or System.Net.Sockets.SocketException
            or UnauthorizedAccessException)
        {
            Console.Error.WriteLine($"Error: {error.Message}");
            return 1;
        }
    }
}

/// <summary>A wrong <c>--s3*</c> option or a server that cannot start; the CLI prints it and exits with 1.</summary>
public sealed class CliS3Exception : Exception
{
    public CliS3Exception()
    {
    }

    public CliS3Exception(string message)
        : base(message)
    {
    }

    public CliS3Exception(string message, Exception inner)
        : base(message, inner)
    {
    }
}
