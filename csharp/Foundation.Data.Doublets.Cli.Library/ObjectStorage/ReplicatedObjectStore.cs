namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>When a replicated write counts as done.</summary>
public sealed record Synchronization
{
    private Synchronization(int? acks) => Acks = acks;

    /// <summary>After the primary committed it; replicas catch up in <see cref="IObjectStore.Maintain"/>.</summary>
    public static Synchronization Async { get; } = new((int?)null);

    /// <summary>After <paramref name="acks"/> replicas acknowledged it, in the same request.</summary>
    public static Synchronization Sync(int acks) => new(Math.Max(acks, 0));

    /// <summary>The acknowledgements a synchronous write waits for; null when asynchronous.</summary>
    public int? Acks { get; }

    public override string ToString() => Acks is { } acks ? $"sync:{acks}" : "async";
}

/// <summary>What a repair brings back in line with the primary: a bucket, or one object (<see cref="Key"/> set).</summary>
public sealed record ReplicationScope(string Bucket, string? Key = null) : IComparable<ReplicationScope>
{
    /// <summary>Buckets first, then objects, each by name, as the Rust enum orders them.</summary>
    public int CompareTo(ReplicationScope? other)
    {
        if (other is null)
        {
            return 1;
        }
        if ((Key is null) != (other.Key is null))
        {
            return Key is null ? -1 : 1;
        }
        var order = string.CompareOrdinal(Bucket, other.Bucket);
        return order != 0 ? order : string.CompareOrdinal(Key, other.Key);
    }
}

/// <summary>
/// Replication as a decorator: mirrors a primary <see cref="IObjectStore"/> to any number of replica stores (local
/// or remote S3 endpoints such as other <c>clink</c> nodes).
/// </summary>
/// <remarks>
/// <para>
/// Synchronous: a write is applied to the replicas, then to the primary, the commit point; it is answered only when
/// at least <see cref="Synchronization.Acks"/> replicas acknowledged it. When too few do, or the primary fails, the
/// replicas are repaired back to the primary's state and the request fails: one transaction across the nodes.
/// Asynchronous: a write is applied to the primary and answered; the replicas catch up in <see cref="Maintain"/>.
/// </para>
/// <para>
/// Either way, replicas that missed a write are queued for repair and a full anti-entropy pass
/// (<see cref="Reconcile"/>) runs on the first <see cref="Maintain"/>, so a replica that was down catches up.
/// Multipart uploads live on the primary until completion; completing one copies the object to the replicas part by
/// part, so their ETags match.
/// </para>
/// </remarks>
public sealed class ReplicatedObjectStore : IObjectStore
{
    private readonly IObjectStore _primary;
    private readonly IReadOnlyList<IObjectStore> _replicas;
    private readonly Synchronization _mode;

    /// <summary>Per replica, the scopes it still has to catch up on.</summary>
    private readonly SortedSet<ReplicationScope>[] _pending;

    /// <summary>The metadata of the uploads created through this decorator.</summary>
    private readonly Dictionary<string, ObjectMeta> _uploads = new(StringComparer.Ordinal);
    private bool _reconciled;

    public ReplicatedObjectStore(IObjectStore primary, IReadOnlyList<IObjectStore> replicas, Synchronization mode)
    {
        ArgumentNullException.ThrowIfNull(primary);
        ArgumentNullException.ThrowIfNull(replicas);
        ArgumentNullException.ThrowIfNull(mode);
        _primary = primary;
        _replicas = replicas;
        _mode = mode;
        _pending = replicas.Select(_ => new SortedSet<ReplicationScope>()).ToArray();
    }

    public IObjectStore Primary => _primary;

    public IReadOnlyList<IObjectStore> Replicas => _replicas;

    /// <summary>The scopes replicas still have to catch up on.</summary>
    public int Backlog => _pending.Sum(pending => pending.Count);

    private static bool Exists(S3Error error) => error.Status == 409 && error.Code.StartsWith("BucketAlready", StringComparison.Ordinal);

    private static void EnsureBucket(IObjectStore target, string bucket)
    {
        try
        {
            target.CreateBucket(bucket);
        }
        catch (S3Error error) when (Exists(error))
        {
            // Already there.
        }
    }

    private static void TryAbort(IObjectStore target, string bucket, string key, string upload)
    {
        try
        {
            target.AbortUpload(bucket, key, upload);
        }
        catch (Exception)
        {
            // The upload is left for the target to expire.
        }
    }

    /// <summary>
    /// Copies one object (<paramref name="info"/> and its bytes) to <paramref name="target"/>, cut into the same
    /// parts when it was a multipart upload.
    /// </summary>
    public static ObjectInfo CopyObject(IObjectStore target, string bucket, ObjectInfo info, ReadOnlyMemory<byte> data)
    {
        ArgumentNullException.ThrowIfNull(target);
        EnsureBucket(target, bucket);
        return SendObject(target, bucket, info, data);
    }

    /// <summary>
    /// <see cref="CopyObject"/> into a bucket <paramref name="target"/> already has: fails with <c>NoSuchBucket</c>
    /// without one, so a late copy cannot bring back a bucket deleted there.
    /// </summary>
    public static ObjectInfo SendObject(IObjectStore target, string bucket, ObjectInfo info, ReadOnlyMemory<byte> data)
    {
        ArgumentNullException.ThrowIfNull(target);
        ArgumentNullException.ThrowIfNull(info);
        if (info.Parts.Count <= 1)
        {
            return target.PutObject(bucket, info.Key, data, info.Meta, WriteCondition.Always);
        }
        var upload = target.CreateUpload(bucket, info.Key, info.Meta);
        try
        {
            var offset = 0;
            var parts = new List<(int Number, string Etag)>(info.Parts.Count);
            for (var index = 0; index < info.Parts.Count; index++)
            {
                var end = (int)Math.Min(offset + info.Parts[index].Size, data.Length);
                var number = index + 1;
                parts.Add((number, target.UploadPart(bucket, info.Key, upload, number, data[offset..end])));
                offset = end;
            }
            return target.CompleteUpload(bucket, info.Key, upload, parts);
        }
        catch (Exception)
        {
            TryAbort(target, bucket, info.Key, upload);
            throw;
        }
    }

    /// <summary>Uploads <paramref name="chunks"/> as the parts of a new upload of <paramref name="key"/> and completes it.</summary>
    private static ObjectInfo Replay(IObjectStore store, string bucket, string key, ObjectMeta meta, IReadOnlyList<byte[]> chunks)
    {
        EnsureBucket(store, bucket);
        var upload = store.CreateUpload(bucket, key, meta);
        try
        {
            var parts = new List<(int Number, string Etag)>(chunks.Count);
            for (var index = 0; index < chunks.Count; index++)
            {
                parts.Add((index + 1, store.UploadPart(bucket, key, upload, index + 1, chunks[index])));
            }
            return store.CompleteUpload(bucket, key, upload, parts);
        }
        catch (Exception)
        {
            TryAbort(store, bucket, key, upload);
            throw;
        }
    }

    /// <summary>Brings <paramref name="scope"/> on replica <paramref name="index"/> in line with the primary.</summary>
    public void Repair(int index, ReplicationScope scope)
    {
        ArgumentNullException.ThrowIfNull(scope);
        var replica = _replicas[index];
        if (scope.Key is not { } key)
        {
            RepairBucket(replica, scope.Bucket);
            return;
        }
        ObjectInfo info;
        byte[] data;
        try
        {
            (info, data) = _primary.ReadObject(scope.Bucket, key, null);
        }
        catch (S3Error error) when (error.Code == "NoSuchKey")
        {
            try
            {
                replica.DeleteObject(scope.Bucket, key);
            }
            catch (S3Error missing) when (missing.Code == "NoSuchBucket")
            {
                // Nothing to delete.
            }
            return;
        }
        catch (S3Error error) when (error.Code == "NoSuchBucket")
        {
            RepairBucket(replica, scope.Bucket);
            return;
        }
        try
        {
            var current = replica.HeadObject(scope.Bucket, key);
            if (current.Etag == info.Etag && current.Meta.Equals(info.Meta))
            {
                return;
            }
        }
        catch (Exception)
        {
            // Missing or unreadable: copied below.
        }
        CopyObject(replica, scope.Bucket, info, data);
    }

    private void RepairBucket(IObjectStore replica, string bucket)
    {
        try
        {
            _primary.HeadBucket(bucket);
        }
        catch (S3Error error) when (error.Code == "NoSuchBucket")
        {
            IReadOnlyList<ObjectInfo> objects;
            try
            {
                objects = replica.ListObjects(bucket, "");
            }
            catch (S3Error missing) when (missing.Code == "NoSuchBucket")
            {
                return;
            }
            foreach (var item in objects)
            {
                replica.DeleteObject(bucket, item.Key);
            }
            foreach (var upload in replica.ListUploads(bucket))
            {
                replica.AbortUpload(bucket, upload.Key, upload.UploadId);
            }
            try
            {
                replica.DeleteBucket(bucket);
            }
            catch (S3Error missing) when (missing.Code == "NoSuchBucket")
            {
                // Already gone.
            }
            return;
        }
        EnsureBucket(replica, bucket);
    }

    /// <summary>Repairs every replica that misses <paramref name="scope"/>, or queues it.</summary>
    private void RepairAll(ReplicationScope scope, IEnumerable<int> replicas)
    {
        foreach (var index in replicas)
        {
            try
            {
                Repair(index, scope);
            }
            catch (Exception)
            {
                _pending[index].Add(scope);
            }
        }
    }

    /// <summary>
    /// Full anti-entropy: every bucket and object of every replica is compared with the primary (by ETag and
    /// metadata) and repaired; the first failure is thrown after all replicas were tried.
    /// </summary>
    public void Reconcile()
    {
        var buckets = _primary.ListBuckets();
        Exception? firstError = null;
        for (var index = 0; index < _replicas.Count; index++)
        {
            try
            {
                ReconcileReplica(index, buckets);
            }
            catch (Exception error)
            {
                firstError ??= error;
            }
        }
        _reconciled = true;
        if (firstError is not null)
        {
            throw S3Error.From(firstError);
        }
    }

    private void ReconcileReplica(int index, IReadOnlyList<BucketInfo> buckets)
    {
        foreach (var bucket in _replicas[index].ListBuckets())
        {
            if (!buckets.Any(ours => ours.Name == bucket.Name))
            {
                Repair(index, new ReplicationScope(bucket.Name));
            }
        }
        foreach (var bucket in buckets)
        {
            Repair(index, new ReplicationScope(bucket.Name));
            var ours = _primary.ListObjects(bucket.Name, "");
            var theirs = _replicas[index].ListObjects(bucket.Name, "");
            var keys = new SortedSet<string>(StringComparer.Ordinal);
            foreach (var item in ours)
            {
                if (!theirs.Any(their => their.Key == item.Key && their.Etag == item.Etag && their.Meta.Equals(item.Meta)))
                {
                    keys.Add(item.Key);
                }
            }
            foreach (var item in theirs)
            {
                if (!ours.Any(our => our.Key == item.Key))
                {
                    keys.Add(item.Key);
                }
            }
            foreach (var key in keys)
            {
                Repair(index, new ReplicationScope(bucket.Name, key));
            }
        }
    }

    /// <summary>
    /// Applies a write to the replicas (<paramref name="onReplica"/> says whether one acknowledged it), then to the
    /// primary, as configured; <paramref name="scope"/> is what to repair when it does not go through everywhere.
    /// </summary>
    private T Replicate<T>(ReplicationScope scope, Func<IObjectStore, bool> onReplica, Func<IObjectStore, T> onPrimary)
    {
        if (_mode.Acks is not { } acks)
        {
            var value = onPrimary(_primary);
            foreach (var pending in _pending)
            {
                pending.Add(scope);
            }
            return value;
        }
        var (acknowledged, missed) = (new List<int>(), new List<int>());
        for (var index = 0; index < _replicas.Count; index++)
        {
            (Acknowledges(onReplica, _replicas[index]) ? acknowledged : missed).Add(index);
        }
        var required = Math.Min(acks, _replicas.Count);
        if (acknowledged.Count < required)
        {
            RepairAll(scope, acknowledged);
            Queue(scope, missed);
            throw S3Error.Unavailable(
                $"Only {acknowledged.Count} of the {required} replica acknowledgements required were received.");
        }
        try
        {
            var value = onPrimary(_primary);
            Queue(scope, missed);
            return value;
        }
        catch (Exception)
        {
            RepairAll(scope, acknowledged);
            Queue(scope, missed);
            throw;
        }
    }

    private static bool Acknowledges(Func<IObjectStore, bool> onReplica, IObjectStore replica)
    {
        try
        {
            return onReplica(replica);
        }
        catch (Exception)
        {
            return false;
        }
    }

    private void Queue(ReplicationScope scope, IEnumerable<int> replicas)
    {
        foreach (var index in replicas)
        {
            _pending[index].Add(scope);
        }
    }

    /// <summary>The bytes of the listed parts of a primary upload, null when the primary cannot return them.</summary>
    private List<byte[]>? Chunks(string bucket, string key, string uploadId, IReadOnlyList<(int Number, string Etag)> parts)
    {
        var uploaded = _primary.ListParts(bucket, key, uploadId);
        ObjectStoreRules.CheckParts(parts, uploaded, _primary.MinPartSize);
        var chunks = new List<byte[]>(parts.Count);
        foreach (var (number, _) in parts)
        {
            try
            {
                chunks.Add(_primary.ReadPart(bucket, key, uploadId, number));
            }
            catch (S3Error error) when (error.Status == 501)
            {
                return null;
            }
        }
        return chunks;
    }

    private ObjectInfo? Current(string bucket, string key)
    {
        try
        {
            return _primary.HeadObject(bucket, key);
        }
        catch (S3Error error) when (error.Code == "NoSuchKey")
        {
            return null;
        }
    }

    /// <summary>Reads from the primary, or from the replicas while it fails with a server error.</summary>
    private T Read<T>(Func<IObjectStore, T> read)
    {
        try
        {
            return read(_primary);
        }
        catch (Exception primaryError) when (!S3Error.From(primaryError).IsClientError)
        {
            foreach (var replica in _replicas)
            {
                try
                {
                    return read(replica);
                }
                catch (Exception)
                {
                    // The next replica, then the primary's error.
                }
            }
            throw;
        }
    }

    public IReadOnlyList<BucketInfo> ListBuckets() => Read(store => store.ListBuckets());

    public void CreateBucket(string bucket)
    {
        ObjectStoreRules.ValidateBucketName(bucket);
        bool exists;
        try
        {
            _primary.HeadBucket(bucket);
            exists = true;
        }
        catch (Exception)
        {
            exists = false;
        }
        if (exists)
        {
            throw S3Error.BucketExists();
        }
        Replicate(
            new ReplicationScope(bucket),
            store =>
            {
                EnsureBucket(store, bucket);
                return true;
            },
            primary =>
            {
                primary.CreateBucket(bucket);
                return true;
            });
    }

    public void DeleteBucket(string bucket)
    {
        _primary.HeadBucket(bucket);
        if (_primary.ListObjects(bucket, "").Count > 0 || _primary.ListUploads(bucket).Count > 0)
        {
            throw S3Error.BucketNotEmpty();
        }
        Replicate(
            new ReplicationScope(bucket),
            store =>
            {
                try
                {
                    store.DeleteBucket(bucket);
                }
                catch (S3Error error) when (error.Code == "NoSuchBucket")
                {
                    // Already gone counts as done.
                }
                return true;
            },
            primary =>
            {
                primary.DeleteBucket(bucket);
                return true;
            });
    }

    public BucketInfo HeadBucket(string bucket) => Read(store => store.HeadBucket(bucket));

    public ObjectInfo PutObject(string bucket, string key, ReadOnlyMemory<byte> data, ObjectMeta meta, WriteCondition condition)
    {
        ArgumentNullException.ThrowIfNull(condition);
        _primary.HeadBucket(bucket);
        ObjectStoreRules.ValidateKey(key);
        condition.Check(Current(bucket, key));
        return Replicate(
            new ReplicationScope(bucket, key),
            store =>
            {
                var info = new ObjectInfo { Key = key, Size = data.Length, Etag = "", LastModified = 0, Meta = meta };
                CopyObject(store, bucket, info, data);
                return true;
            },
            primary => primary.PutObject(bucket, key, data, meta, condition));
    }

    public ObjectInfo HeadObject(string bucket, string key) => Read(store => store.HeadObject(bucket, key));

    public (ObjectInfo Info, byte[] Data) ReadObject(string bucket, string key, (long Start, long End)? range) =>
        Read(store => store.ReadObject(bucket, key, range));

    public void DeleteObject(string bucket, string key)
    {
        _primary.HeadBucket(bucket);
        Replicate(
            new ReplicationScope(bucket, key),
            store =>
            {
                try
                {
                    store.DeleteObject(bucket, key);
                }
                catch (S3Error error) when (error.Code == "NoSuchBucket")
                {
                    // No bucket, no object.
                }
                return true;
            },
            primary =>
            {
                primary.DeleteObject(bucket, key);
                return true;
            });
    }

    public IReadOnlyList<ObjectInfo> ListObjects(string bucket, string prefix) => Read(store => store.ListObjects(bucket, prefix));

    public string CreateUpload(string bucket, string key, ObjectMeta meta)
    {
        var id = _primary.CreateUpload(bucket, key, meta);
        _uploads[id] = meta;
        return id;
    }

    public string UploadPart(string bucket, string key, string uploadId, int number, ReadOnlyMemory<byte> data) =>
        _primary.UploadPart(bucket, key, uploadId, number, data);

    public IReadOnlyList<PartInfo> ListParts(string bucket, string key, string uploadId) => _primary.ListParts(bucket, key, uploadId);

    public byte[] ReadPart(string bucket, string key, string uploadId, int number) =>
        _primary.ReadPart(bucket, key, uploadId, number);

    public ObjectInfo CompleteUpload(string bucket, string key, string uploadId, IReadOnlyList<(int Number, string Etag)> parts)
    {
        ArgumentNullException.ThrowIfNull(parts);
        var scope = new ReplicationScope(bucket, key);
        ObjectMeta? meta = null;
        var chunks = _mode.Acks is not null && _uploads.TryGetValue(uploadId, out meta)
            ? Chunks(bucket, key, uploadId, parts)
            : null;
        if (chunks is null || meta is null)
        {
            // Asynchronous, an upload begun before a restart or a primary that cannot return part bytes: the
            // primary commits and the replicas are repaired from it (or queued).
            var info = _primary.CompleteUpload(bucket, key, uploadId, parts);
            _uploads.Remove(uploadId);
            if (_mode.Acks is null)
            {
                Queue(scope, Enumerable.Range(0, _replicas.Count));
            }
            else
            {
                RepairAll(scope, Enumerable.Range(0, _replicas.Count));
            }
            return info;
        }
        var result = Replicate(
            scope,
            store =>
            {
                Replay(store, bucket, key, meta, chunks);
                return true;
            },
            primary => primary.CompleteUpload(bucket, key, uploadId, parts));
        _uploads.Remove(uploadId);
        return result;
    }

    public void AbortUpload(string bucket, string key, string uploadId)
    {
        _primary.AbortUpload(bucket, key, uploadId);
        _uploads.Remove(uploadId);
    }

    public IReadOnlyList<UploadInfo> ListUploads(string bucket) => _primary.ListUploads(bucket);

    public long MinPartSize => _primary.MinPartSize;

    public void Maintain()
    {
        _primary.Maintain();
        if (!_reconciled)
        {
            Reconcile();
        }
        for (var index = 0; index < _replicas.Count; index++)
        {
            var scopes = _pending[index].ToList();
            _pending[index].Clear();
            var failed = false;
            foreach (var scope in scopes)
            {
                if (failed)
                {
                    _pending[index].Add(scope);
                    continue;
                }
                try
                {
                    Repair(index, scope);
                }
                catch (Exception)
                {
                    failed = true;
                    _pending[index].Add(scope);
                }
            }
            try
            {
                _replicas[index].Maintain();
            }
            catch (Exception)
            {
                // Retried on the next maintenance.
            }
        }
    }
}
