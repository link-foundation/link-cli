using System.Globalization;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// Active-active replication (<c>--s3-peer</c>, features specification, section 3): every node is a primary. A write
/// a client makes gets a stamp (<c>clink-modified</c>, <c>clink-origin</c>) and goes to the peers, which keep it when
/// it is newer than what they hold: the last writer wins. A delete leaves a tombstone
/// (<c>.clink/tombstones/&lt;enc(K)&gt;</c>) so an older write cannot bring the object back. Failed forwards are
/// queued and retried on the maintenance tick, and an anti-entropy pass compares the nodes every
/// <see cref="ReconcileEvery"/> milliseconds, so the nodes converge.
/// </summary>
/// <remarks>
/// The server calls the store from one thread. In <c>sync</c> mode a write's forwards wait for
/// <see cref="TakeCompletion"/>, which the server runs off that thread, so two nodes forwarding to each other never
/// wait on each other. Retries and anti-entropy run on a background worker; the local store is guarded by a lock.
/// </remarks>
public sealed partial class MultiPrimaryObjectStore : IObjectStore
{
    private readonly IObjectStore _local;
    private readonly IReadOnlyList<IObjectStore> _peers;
    private readonly Synchronization _mode;
    private readonly object _gate = new();

    /// <summary>Per peer, what it still has to catch up on: (bucket, key), the key null for the bucket itself.</summary>
    private readonly List<SortedSet<ReplicationScope>> _pending;

    /// <summary>The forwards of the writes since the last <see cref="TakeCompletion"/> (sync mode).</summary>
    private readonly List<Forward> _untaken = [];

    /// <summary>The stamped metadata of the uploads peers began, by upload id.</summary>
    private readonly Dictionary<string, ObjectMeta> _uploads = new(StringComparer.Ordinal);

    /// <summary>Per peer, the local buckets it lacked in the previous anti-entropy pass.</summary>
    private readonly List<HashSet<string>> _lacked;

    private bool _replicated;
    private long? _reconciled;
    private int _working;

    private sealed record Forward(string Bucket, string? Key, Action<IObjectStore> Send);

    public MultiPrimaryObjectStore(IObjectStore local, IReadOnlyList<IObjectStore> peers, Synchronization mode, string nodeId)
    {
        ArgumentNullException.ThrowIfNull(local);
        ArgumentNullException.ThrowIfNull(peers);
        ArgumentNullException.ThrowIfNull(mode);
        ArgumentException.ThrowIfNullOrEmpty(nodeId);
        (_local, _peers, _mode, NodeId) = (local, peers, mode, nodeId);
        _pending = [.. peers.Select(_ => new SortedSet<ReplicationScope>())];
        _lacked = [.. peers.Select(_ => new HashSet<string>(StringComparer.Ordinal))];
    }

    /// <summary>The key prefix of the tombstones.</summary>
    public const string Tombstones = ClinkMeta.TombstonesPrefix;

    public string NodeId { get; }

    public IObjectStore Local => _local;

    public IReadOnlyList<IObjectStore> Peers => _peers;

    /// <summary>How long a tombstone is kept, in milliseconds.</summary>
    public long TombstoneTtl { get; init; } = 604_800_000;

    /// <summary>How often, in milliseconds, the anti-entropy pass runs.</summary>
    public long ReconcileEvery { get; init; } = 60_000;

    /// <summary>Whether retries and anti-entropy run on a background worker (the server) or inside <see cref="Maintain"/> (tests).</summary>
    public bool Background { get; init; } = true;

    public Func<long> Clock { get; init; } = ObjectStoreRules.NowMillis;

    /// <summary>A random node id, for when <c>--s3-node-id</c> is not given.</summary>
    public static string RandomNodeId() => ObjectStoreRules.NewId()[..16];

    /// <summary>The writes peers still have to catch up on.</summary>
    public int Backlog
    {
        get
        {
            lock (_pending)
            {
                return _pending.Sum(pending => pending.Count);
            }
        }
    }

    private static void Log(string message) => DiagnosticOutput.WriteErrorLine($"clink s3: replication: {message}");

    // Stamps.

    /// <summary>The stamp of an entry: (modified, origin); null for none.</summary>
    public static (long Modified, string Origin)? StampOf(ObjectInfo? info) =>
        info is null ? null : (ClinkMeta.ModifiedOf(info), ClinkMeta.Get(info.Meta, ClinkMeta.Origin) ?? "");

    private static (long Modified, string Origin) StampOf(ObjectMeta meta) =>
        (ClinkMeta.GetNumber(meta, ClinkMeta.Modified) ?? 0, ClinkMeta.Get(meta, ClinkMeta.Origin) ?? "");

    /// <summary>Whether stamp <paramref name="ours"/> is newer than <paramref name="theirs"/> (null: no entry).</summary>
    public static bool Newer((long Modified, string Origin) ours, (long Modified, string Origin)? theirs) =>
        theirs is not var (modified, origin)
        || ours.Modified > modified
        || (ours.Modified == modified && string.CompareOrdinal(ours.Origin, origin) > 0);

    public static string TombstoneKey(string key) => ClinkMeta.TombstoneKey(key);

    private static bool IsTombstone(string key) => key.StartsWith(Tombstones, StringComparison.Ordinal);

    private static ObjectInfo? HeadOrNull(IObjectStore store, string bucket, string key)
    {
        try
        {
            return store.HeadObject(bucket, key);
        }
        catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error))
        {
            return null;
        }
    }

    /// <summary><paramref name="meta"/> stamped for a write of <paramref name="key"/>, and the key's tombstone (or null).</summary>
    private (ObjectMeta Meta, ObjectInfo? Tombstone) Stamped(string bucket, string key, ObjectMeta meta)
    {
        var current = StampOf(HeadOrNull(_local, bucket, key));
        var tombstone = HeadOrNull(_local, bucket, TombstoneKey(key));
        static long After((long Modified, string Origin)? stamp) => stamp is { } known ? known.Modified + 1 : 0;
        var time = Math.Max(ClinkMeta.GetNumber(meta, ClinkMeta.Modified) ?? Clock(), Math.Max(After(current), After(StampOf(tombstone))));
        var stamped = ClinkMeta.With(
            meta,
            (ClinkMeta.Modified, time.ToString(CultureInfo.InvariantCulture)),
            (ClinkMeta.Origin, NodeId));
        return (stamped, tombstone);
    }

    private void Cleared(string bucket, string key, ObjectInfo? tombstone)
    {
        if (tombstone is not null)
        {
            _local.DeleteObject(bucket, TombstoneKey(key));
        }
    }

    // Forwarding.

    private void Queue(int index, string bucket, string? key)
    {
        lock (_pending)
        {
            _pending[index].Add(new ReplicationScope(bucket, key));
        }
    }

    /// <summary>
    /// Forwards a write of <paramref name="bucket"/>/<paramref name="key"/> (the key null: the bucket) with
    /// <paramref name="send"/>: in the request's completion in sync mode, on the next tick otherwise.
    /// </summary>
    private void ForwardWrite(string bucket, string? key, Action<IObjectStore> send)
    {
        if (_peers.Count == 0)
        {
            return;
        }
        if (_mode.Acks is null)
        {
            for (var index = 0; index < _peers.Count; index++)
            {
                Queue(index, bucket, key);
            }
            return;
        }
        _untaken.Add(new Forward(bucket, key, send));
    }

    /// <summary>The forwards of the last writes, to run off the store thread; null when there are none.</summary>
    public Action? TakeCompletion()
    {
        var inner = _local.TakeCompletion();
        if (_untaken.Count == 0)
        {
            return inner;
        }
        var forwards = _untaken.ToList();
        _untaken.Clear();
        return () =>
        {
            inner?.Invoke();
            Send(forwards);
        };
    }

    /// <summary>Sends <paramref name="forwards"/> to every peer; fails with <c>SlowDown</c> when too few acknowledge one.</summary>
    private void Send(IReadOnlyList<Forward> forwards)
    {
        var required = Math.Min(_mode.Acks ?? 0, _peers.Count);
        var fewest = _peers.Count;
        foreach (var forward in forwards)
        {
            var acked = 0;
            for (var index = 0; index < _peers.Count; index++)
            {
                try
                {
                    forward.Send(_peers[index]);
                    acked++;
                }
                catch (S3Error error) when (error.Code == "NoSuchBucket" && forward.Key is not null && !BucketPending(index, forward.Bucket))
                {
                    // The peer deleted the bucket, and the entry with it (see PushEntry).
                    acked++;
                }
                catch (Exception error) when (error is S3Error or IOException or InvalidOperationException)
                {
                    Log($"peer {index + 1} missed a write to s3://{forward.Bucket}/{forward.Key}: {error.Message}");
                    Queue(index, forward.Bucket, forward.Key);
                }
            }
            fewest = Math.Min(fewest, acked);
        }
        if (fewest < required)
        {
            throw new S3Error("SlowDown", 503, $"Only {fewest} of {required} peers acknowledged the write; it will be retried.");
        }
    }

    /// <summary>A peer's create of a bucket it already has succeeds.</summary>
    private static void Created(IObjectStore peer, string bucket)
    {
        try
        {
            peer.CreateBucket(bucket);
        }
        catch (S3Error error) when (error.Code is "BucketAlreadyOwnedByYou" or "BucketAlreadyExists")
        {
            // Already there.
        }
    }

    /// <summary>A peer's delete of a bucket it does not have succeeds.</summary>
    private static void Deleted(IObjectStore peer, string bucket)
    {
        try
        {
            peer.DeleteBucket(bucket);
        }
        catch (S3Error error) when (error.Code == "NoSuchBucket")
        {
            // Already gone.
        }
    }

    /// <summary>The local entry at <paramref name="key"/> and its bytes, or null.</summary>
    private (ObjectInfo Info, byte[] Data)? ReadLocal(string bucket, string key)
    {
        lock (_gate)
        {
            try
            {
                return _local.ReadObject(bucket, key, null);
            }
            catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error) || error.Code == "NoSuchBucket")
            {
                return null;
            }
        }
    }

    /// <summary>
    /// Sends an entry (an object or a tombstone) to <paramref name="peer"/>, cut as it was uploaded, into a bucket the
    /// peer has. A multipart entry the peer ignored (its state is newer) is gone when the copy reads it back: that is
    /// an acknowledgement too.
    /// </summary>
    private static void SendEntry(IObjectStore peer, string bucket, ObjectInfo info, byte[] data)
    {
        try
        {
            // Only CreateBucket (sent first) creates buckets on a peer.
            ReplicatedObjectStore.SendObject(peer, bucket, info, data);
        }
        catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error) && info.Parts.Count > 1)
        {
            // Ignored by last writer wins.
        }
    }

    /// <summary>
    /// Sends the local entry at <paramref name="key"/> to <paramref name="peer"/>; false without one. A bucket the
    /// peer deleted takes the entry with it: the delete reaches this node, or anti-entropy creates the bucket there
    /// again.
    /// </summary>
    private bool PushEntry(IObjectStore peer, string bucket, string key)
    {
        if (ReadLocal(bucket, key) is not var (info, data))
        {
            return false;
        }
        try
        {
            SendEntry(peer, bucket, info with { Key = key }, data);
        }
        catch (S3Error error) when (error.Code == "NoSuchBucket")
        {
            // Dropped.
        }
        return true;
    }

    /// <summary>Whether <paramref name="bucket"/> itself waits to be sent to peer <paramref name="index"/>.</summary>
    private bool BucketPending(int index, string bucket)
    {
        lock (_pending)
        {
            return _pending[index].Contains(new ReplicationScope(bucket));
        }
    }

    /// <summary>Sends the local state of <paramref name="scope"/> (a bucket, or a key) to <paramref name="peer"/>.</summary>
    private void Push(IObjectStore peer, ReplicationScope scope)
    {
        if (scope.Key is not { } key)
        {
            bool exists;
            lock (_gate)
            {
                try
                {
                    _local.HeadBucket(scope.Bucket);
                    exists = true;
                }
                catch (S3Error error) when (error.Code == "NoSuchBucket")
                {
                    exists = false;
                }
            }
            if (exists)
            {
                Created(peer, scope.Bucket);
            }
            else
            {
                Deleted(peer, scope.Bucket);
            }
            return;
        }
        if (!PushEntry(peer, scope.Bucket, key) && !IsTombstone(key))
        {
            PushEntry(peer, scope.Bucket, TombstoneKey(key));
        }
    }
}
