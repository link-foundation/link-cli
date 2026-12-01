using System.CommandLine;
using System.Globalization;
using Foundation.Data.Doublets.Cli.Ipc;
using Foundation.Data.Doublets.Cli.ObjectStorage;

namespace Foundation.Data.Doublets.Cli;

/// <summary>
/// <c>--s3</c>: <c>--serve</c> speaks the S3 REST API (issue #216), as the Rust <c>clink</c> does.
/// </summary>
/// <remarks>
/// The served store is a stack of decorators (features specification): <see cref="FeatureObjectStore"/> (versioning,
/// tags, bucket configurations, the lifecycle), <see cref="MultiPrimaryObjectStore"/> with <c>--s3-peer URL</c>
/// (active-active), <see cref="ReplicatedObjectStore"/> with <c>--s3-replica URL</c> (in the request with
/// <c>--s3-replication sync[:ACKS]</c>, or after it with <c>async</c>), then the catalog of buckets, objects and uploads
/// as links in <c>--db</c> (with every links decorator the other options add). The bytes are files in a folder
/// (<c>--s3-blobs dir:PATH</c>, the default <c>&lt;db&gt;.objects</c>), in RAM (<c>memory</c>), in an LFS image
/// (<c>lfs:IMAGE</c>) or Reed-Solomon coded over the <c>--s3-shard</c> stores of <c>--s3-erasure K+M</c>. Until
/// links-fs has C# bindings, LFS images (<c>--s3-volume</c>, <c>lfs:</c> blobs and shards) are served by the Rust
/// <c>clink</c> as a sidecar (<see cref="LfsSidecar"/>). <c>--s3-tls-cert</c> and <c>--s3-tls-key</c> serve HTTPS.
/// </remarks>
public sealed partial class CliS3
{
    private readonly Option<bool> _s3 = new("--s3")
    {
        Description = "With --serve: speak the S3 REST API, the catalog as links in --db",
        DefaultValueFactory = _ => false,
    };

    private readonly Option<string[]> _blobs = Valued("--s3-blobs", "dir:PATH|memory|lfs:IMAGE", "Where object bytes live (default: dir:<db>.objects)");
    private readonly Option<string[]> _volume = Valued("--s3-volume", "IMAGE|memory", "Keep catalog and bytes in one LFS volume instead of --db (via the Rust clink)");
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
    private readonly Option<string[]> _lifecycleEvery = Valued("--s3-lifecycle-every", "MS", "Interval of the lifecycle rules (default: 3600000)");
    private readonly Option<string[]> _lifecycleDay = Valued("--s3-lifecycle-day", "MS", "Length of a lifecycle day (default: 86400000)");
    private readonly Option<string[]> _peer = Valued("--s3-peer", "URL", "Another primary of an active-active cluster (repeatable)");
    private readonly Option<string[]> _nodeId = Valued("--s3-node-id", "ID", "This node's id in write stamps (default: random)");
    private readonly Option<string[]> _tombstoneTtl = Valued("--s3-tombstone-ttl", "MS", "How long a delete's tombstone is kept (default: 604800000)");
    private readonly Option<string[]> _reconcileEvery = Valued("--s3-reconcile-every", "MS", "Interval of the anti-entropy pass with the peers (default: 60000)");
    private readonly Option<string[]> _erasure = Valued("--s3-erasure", "K+M", "Reed-Solomon code the bytes into K data and M parity --s3-shard stores");
    private readonly Option<string[]> _shard = Valued("--s3-shard", "dir:PATH|memory|lfs:IMAGE|s3:URL/BUCKET", "A shard store of --s3-erasure (repeatable)");
    private readonly Option<string[]> _scrubEvery = Valued("--s3-scrub-every", "MS", "Interval of the erasure scrub that heals shards (default: 3600000)");
    private readonly Option<string[]> _lfsClink = Valued("--s3-lfs-clink", "PATH", "The Rust clink that serves LFS images as a sidecar (env CLINK_LFS_CLINK)");
    private readonly Option<string[]> _tlsCert = Valued("--s3-tls-cert", "FILE", "Serve HTTPS with this PEM certificate chain (with --s3-tls-key)");
    private readonly Option<string[]> _tlsKey = Valued("--s3-tls-key", "FILE", "The PEM private key of --s3-tls-cert");
    private readonly Option<string[]> _tlsCa = Valued("--s3-tls-ca", "FILE", "Trust these PEM CA certificates for https:// replicas, peers and shards");

    /// <summary>
    /// The <c>--s3-*</c> options that take a value; repeated, the last one counts (but <c>--s3-replica</c>,
    /// <c>--s3-peer</c> and <c>--s3-shard</c>).
    /// </summary>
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
        _minPartSize, _maintainEvery, _lifecycleEvery, _lifecycleDay, _peer, _nodeId, _tombstoneTtl, _reconcileEvery,
        _erasure, _shard, _scrubEvery, _lfsClink, _tlsCert, _tlsKey, _tlsCa,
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
        long? MinPartSize)
    {
        /// <summary>The size of a new LFS image, null for the sidecar's default.</summary>
        public ulong? VolumeSize { get; init; }

        public long LifecycleEvery { get; init; } = 3_600_000;

        public long LifecycleDay { get; init; } = 86_400_000;

        public IReadOnlyList<string> Peers { get; init; } = [];

        public string NodeId { get; init; } = "";

        public long TombstoneTtl { get; init; } = 604_800_000;

        public long ReconcileEvery { get; init; } = 60_000;

        public (int K, int M)? Erasure { get; init; }

        public IReadOnlyList<string> Shards { get; init; } = [];

        public long ScrubEvery { get; init; } = 3_600_000;

        public string? LfsClink { get; init; }

        /// <summary>The CA certificates of <c>--s3-tls-ca</c>.</summary>
        public System.Security.Cryptography.X509Certificates.X509Certificate2Collection? Authorities { get; init; }
    }

    /// <summary><c>--name MS</c> (milliseconds, an <c>ms</c> suffix allowed), <paramref name="fallback"/> when not given.</summary>
    private static long Millis(ParseResult parsed, Option<string[]> option, long fallback)
    {
        if (Last(parsed, option) is not { } text)
        {
            return fallback;
        }
        var digits = text.Trim();
        while (digits.EndsWith("ms", StringComparison.Ordinal))
        {
            digits = digits[..^2];
        }
        if (!ulong.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out var millis))
        {
            throw new CliS3Exception($"Invalid {option.Name} value '{text}' (milliseconds).");
        }
        return (long)Math.Min(millis, long.MaxValue);
    }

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
        if (Last(parsed, _maintainEvery) is not null)
        {
            var millis = Millis(parsed, _maintainEvery, 1000);
            settings = settings with { MaintainEvery = TimeSpan.FromMilliseconds(Math.Clamp(millis, 1L, int.MaxValue)) };
        }
        var nodeId = Last(parsed, _nodeId) ?? MultiPrimaryObjectStore.RandomNodeId();
        if (nodeId.Length == 0)
        {
            throw new CliS3Exception("--s3-node-id needs a non-empty id.");
        }
        var shards = parsed.GetValue(_shard) ?? [];
        (int K, int M)? erasure = null;
        if (Last(parsed, _erasure) is { } erasureText)
        {
            var (k, m) = ErasureBlobStore.ParseSpec(erasureText);
            ErasureBlobStore.Check(k, m, shards.Length);
            erasure = (k, m);
        }
        var options = new Options(
            Last(parsed, _volume),
            Last(parsed, _blobs),
            parsed.GetValue(_replica) ?? [],
            Last(parsed, _replication) is { } replication ? ParseReplication(replication) : Synchronization.Sync(int.MaxValue),
            credentials,
            Tls(parsed, settings),
            Last(parsed, _minPartSize) is { } minPartSize
                ? (long)Math.Min(ParseSize("s3-min-part-size", minPartSize), long.MaxValue)
                : null)
        {
            VolumeSize = Last(parsed, _volumeSize) is { } volumeSize ? ParseSize("s3-volume-size", volumeSize) : null,
            LifecycleEvery = Millis(parsed, _lifecycleEvery, 3_600_000),
            LifecycleDay = Millis(parsed, _lifecycleDay, 86_400_000),
            Peers = parsed.GetValue(_peer) ?? [],
            NodeId = nodeId,
            TombstoneTtl = Millis(parsed, _tombstoneTtl, 604_800_000),
            ReconcileEvery = Millis(parsed, _reconcileEvery, 60_000),
            Erasure = erasure,
            Shards = shards,
            ScrubEvery = Millis(parsed, _scrubEvery, 3_600_000),
            LfsClink = Last(parsed, _lfsClink),
            Authorities = Last(parsed, _tlsCa) is { } ca ? TlsFiles.LoadAuthorities(ca) : null,
        };
        if (options.Volume is not null && options.Blobs is not null)
        {
            throw new CliS3Exception("--s3-volume keeps the bytes in the volume; drop --s3-blobs.");
        }
        if (erasure is null && shards.Length > 0)
        {
            throw new CliS3Exception("--s3-shard needs --s3-erasure K+M.");
        }
        if (erasure is not null && options.Volume is not null)
        {
            throw new CliS3Exception("--s3-volume keeps the bytes in the volume; drop --s3-erasure.");
        }
        if (erasure is not null && options.Blobs is not null)
        {
            throw new CliS3Exception("--s3-erasure keeps the bytes in its --s3-shard stores; drop --s3-blobs.");
        }
        return options;
    }

    /// <summary><paramref name="settings"/> with the certificate of <c>--s3-tls-cert</c> and <c>--s3-tls-key</c>, if given.</summary>
    private S3Settings Tls(ParseResult parsed, S3Settings settings)
    {
        var (certificate, key) = (Last(parsed, _tlsCert), Last(parsed, _tlsKey));
        if ((certificate is null) != (key is null))
        {
            throw new CliS3Exception("--s3-tls-cert and --s3-tls-key go together.");
        }
        if (certificate is null || key is null)
        {
            return settings;
        }
        var (tls, chain) = TlsFiles.LoadServer(certificate, key);
        return settings with { Tls = tls, TlsChain = chain };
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

    private static int Report(Action run)
    {
        try
        {
            run();
            return 0;
        }
        catch (Exception error) when (error is CliS3Exception or S3Error or IOException or System.Net.Sockets.SocketException
            or UnauthorizedAccessException or ArgumentException)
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
