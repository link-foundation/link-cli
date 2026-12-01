using System.CommandLine;
using Foundation.Data.Doublets.Cli.ObjectStorage;

namespace Foundation.Data.Doublets.Cli;

/// <summary>Builds the served stack (the bytes, the catalog, the decorators) and serves it.</summary>
public sealed partial class CliS3
{
    /// <summary>
    /// <c>--s3-volume IMAGE</c> (<c>memory</c> for a volume in RAM): the whole store in an LFS image, served by the
    /// Rust <c>clink</c> as a sidecar (<c>--s3-lfs-clink</c> or <c>CLINK_LFS_CLINK</c>) under the decorators.
    /// </summary>
    public int RunVolume(ParseResult parsed, IReadOnlyList<string> serve, bool graphql, bool hasQuery) => Report(() =>
    {
        ArgumentNullException.ThrowIfNull(parsed);
        var options = Parse(parsed);
        var address = Address(serve, graphql, false, hasQuery);
        var image = options.Volume!;
        using var sidecars = new Sidecars(options);
        var sidecar = sidecars.Start($"--s3-volume {image}", image, options.MinPartSize);
        var mode = image is "memory" or "ram" ? "LFS volume in RAM" : "LFS volume";
        Serve(options, address, sidecar.Client(), mode, null);
    });

    /// <summary>
    /// Serves the catalog in <paramref name="links"/> (with its decorators), the bytes where <c>--s3-blobs</c> or
    /// <c>--s3-erasure</c> say, until Ctrl+C or SIGTERM, or until <paramref name="started"/>'s server is stopped.
    /// <paramref name="save"/> makes the links durable after each request and once more at the end.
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
        var address = Address(serve, graphql, forward, hasQuery);
        using var sidecars = new Sidecars(options);
        var (store, mode) = Blobs(options, db, sidecars);
        var catalog = new LinksObjectStore(links, store, save)
        {
            MinPartSize = options.MinPartSize ?? ObjectStoreRules.MinPartSize,
        };
        Serve(options, address, catalog, mode, started);
        save?.Invoke();
    });

    /// <summary>
    /// Reads <c>--s3-blobs</c> and <c>--s3-shard</c>: <c>KIND:PLACE</c>, <c>memory</c> (or <c>ram</c>), or a bare
    /// folder path, which may start with a Windows drive letter (<c>C:\data</c>).
    /// </summary>
    public static (string Kind, string Place) BlobsKind(string blobs)
    {
        ArgumentNullException.ThrowIfNull(blobs);
        var colon = blobs.IndexOf(':', StringComparison.Ordinal);
        if (colon == 1 && char.IsAsciiLetter(blobs[0]))
        {
            return ("dir", blobs);
        }
        return colon >= 0
            ? (blobs[..colon], blobs[(colon + 1)..])
            : blobs is "memory" or "ram" ? ("memory", "") : ("dir", blobs);
    }

    /// <summary>Where the bytes go, and the mode the banner names.</summary>
    private static (IBlobStore Store, string Mode) Blobs(Options options, string db, Sidecars sidecars)
    {
        if (options.Erasure is var (k, m))
        {
            var children = options.Shards.Select(spec => Shard(spec, options, sidecars)).ToList();
            return (new ErasureBlobStore(k, m, children) { ScrubEvery = options.ScrubEvery }, $"links + erasure {k}+{m}");
        }
        var blobs = options.Blobs ?? $"dir:{db}.objects";
        return BlobsKind(blobs) switch
        {
            ("memory" or "ram", _) => (new MemoryBlobStore(), "links + RAM"),
            ("dir", var place) => (DirectoryBlobStore.Open(place), "links + files"),
            ("lfs", var image) => (sidecars.Blobs($"--s3-blobs {blobs}", image), "links + LFS volume"),
            _ => throw new CliS3Exception($"Invalid --s3-blobs value '{blobs}'. Use 'dir:PATH', 'memory' or 'lfs:IMAGE'."),
        };
    }

    /// <summary>The blob store of the <c>--s3-shard</c> <paramref name="spec"/>.</summary>
    private static IBlobStore Shard(string spec, Options options, Sidecars sidecars)
    {
        var (kind, place) = BlobsKind(spec);
        switch (kind)
        {
            case "dir":
                return DirectoryBlobStore.Open(place);
            case "memory" or "ram":
                return new MemoryBlobStore();
            case "lfs":
                return sidecars.Blobs($"--s3-shard {spec}", place);
        }
        var slash = place.LastIndexOf('/');
        if (kind == "s3" && slash > 0 && slash < place.Length - 1)
        {
            return new ObjectStoreBlobStore(Client(options, "--s3-shard", place[..slash]), place[(slash + 1)..]);
        }
        throw new CliS3Exception(
            $"Invalid --s3-shard value '{spec}'. Use 'dir:PATH', 'memory', 'lfs:IMAGE' or 's3:URL/BUCKET'.");
    }

    /// <summary>
    /// A client of the S3 endpoint <paramref name="url"/> of <paramref name="option"/>, as every client a server makes:
    /// signed with the server's keys, sending <c>x-clink-replicated</c> and trusting <c>--s3-tls-ca</c>.
    /// </summary>
    private static S3ClientStore Client(Options options, string option, string url)
    {
        try
        {
            return new S3ClientStore(url, options.Credentials, options.Settings.Api.Region)
            {
                Replicated = true,
                TrustedCertificates = options.Authorities,
            };
        }
        catch (S3Error error)
        {
            throw new CliS3Exception($"{option} {url}: {error.Message}");
        }
    }

    private static string Counted(int count, string what) => count == 0 ? "" : $", {count} {what}(s)";

    /// <summary>
    /// Serves <paramref name="backend"/> under the decorators the options ask for: the features, then
    /// <c>--s3-peer</c>, then <c>--s3-replica</c>.
    /// </summary>
    private static void Serve(Options options, string address, IObjectStore backend, string mode, Action<S3Server>? started)
    {
        var replicas = options.Replicas.Select(url => (IObjectStore)Client(options, "--s3-replica", url)).ToList();
        var peers = options.Peers.Select(url => (IObjectStore)Client(options, "--s3-peer", url)).ToList();
        using var server = S3Server.Bind(address);
        using var stopSignals = new StopSignals(server.Shutdown);
        var settings = options.Settings;
        if (settings.Credentials.Count == 0)
        {
            Console.Error.WriteLine("warning: --s3 without --s3-access-key: every request is anonymous and allowed.");
        }
        var store = backend;
        var replicated = replicas.Count == 0 ? null : new ReplicatedObjectStore(store, replicas, options.Replication);
        store = replicated ?? store;
        var multiPrimary = peers.Count == 0
            ? null
            : new MultiPrimaryObjectStore(store, peers, options.Replication, options.NodeId)
            {
                TombstoneTtl = options.TombstoneTtl,
                ReconcileEvery = options.ReconcileEvery,
            };
        store = multiPrimary ?? store;
        var top = new FeatureObjectStore(store) { LifecycleEvery = options.LifecycleEvery, LifecycleDay = options.LifecycleDay };
        var tls = settings.Tls is null ? "" : ", tls";
        Console.WriteLine(
            $"clink S3 server listening on {server.LocalEndpoint} ({mode}{Counted(replicas.Count, "replica")}{Counted(peers.Count, "peer")}{tls})");
        Console.Out.Flush();
        started?.Invoke(server);
        server.Serve(top, settings);
        try
        {
            // A last catch-up for asynchronous replicas and peers; what fails stays missing until the anti-entropy
            // pass of the next start.
            multiPrimary?.Finish(TimeSpan.FromSeconds(5));
            replicated?.Maintain();
        }
        catch (Exception error) when (error is S3Error or IOException or InvalidOperationException)
        {
            Console.Error.WriteLine($"clink s3: the last catch-up failed: {error.Message}");
        }
    }

    /// <summary>The LFS sidecars a server starts, stopped together with it.</summary>
    private sealed class Sidecars(Options options) : IDisposable
    {
        private readonly List<LfsSidecar> _running = [];

        /// <summary>Starts a sidecar serving <paramref name="image"/> for <paramref name="what"/> (an option and its value).</summary>
        public LfsSidecar Start(string what, string image, long? minPartSize = null)
        {
            var clink = LfsSidecar.ClinkPath(options.LfsClink, what);
            var sidecar = LfsSidecar.Start(clink, image, options.VolumeSize, minPartSize);
            _running.Add(sidecar);
            return sidecar;
        }

        /// <summary>A blob store in the bucket <c>blobs</c> of the LFS image <paramref name="image"/>.</summary>
        public ObjectStoreBlobStore Blobs(string what, string image) => new(Start(what, image).Client(), "blobs");

        public void Dispose()
        {
            foreach (var sidecar in _running)
            {
                sidecar.Dispose();
            }
            _running.Clear();
        }
    }
}
