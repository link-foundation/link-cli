namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>The store operations: stamped local writes, and the replicated writes other nodes forward.</summary>
public sealed partial class MultiPrimaryObjectStore
{
    /// <summary>
    /// Marks the operations that follow as a replicated request (another node): stamped writes are applied by last
    /// writer wins and nothing is forwarded again.
    /// </summary>
    public void Replicated(bool on)
    {
        _replicated = on;
        _local.Replicated(on);
    }

    public IObjectStore? Raw() => null;

    public long MinPartSize => _local.MinPartSize;

    private T Locked<T>(Func<T> work)
    {
        lock (_gate)
        {
            return work();
        }
    }

    private void Locked(Action work)
    {
        lock (_gate)
        {
            work();
        }
    }

    private static bool Stamped(ObjectMeta meta) => ClinkMeta.Get(meta, ClinkMeta.Origin) is not null;

    // Replicated writes.

    /// <summary>
    /// Applies a replicated write of <paramref name="key"/> with stamped <paramref name="meta"/> when it is newer than
    /// the local entry and tombstone: <paramref name="write"/> stores it. What it gives, or null when the local state is
    /// newer.
    /// </summary>
    private ObjectInfo? Apply(string bucket, string key, ObjectMeta meta, Func<ObjectInfo> write)
    {
        var incoming = StampOf(meta);
        var tombstone = IsTombstone(key);
        var target = tombstone ? ClinkMeta.Decode(key[Tombstones.Length..]) : key;
        var current = HeadOrNull(_local, bucket, target);
        var grave = HeadOrNull(_local, bucket, tombstone ? key : TombstoneKey(key));
        if (!Newer(incoming, StampOf(current)) || !Newer(incoming, StampOf(grave)))
        {
            return null;
        }
        var info = write();
        if (tombstone && current is not null)
        {
            _local.DeleteObject(bucket, target);
        }
        if (!tombstone && grave is not null)
        {
            _local.DeleteObject(bucket, TombstoneKey(key));
        }
        return info;
    }

    /// <summary>The answer to a replicated write that lost to the local state.</summary>
    private static ObjectInfo Ignored(string key, ObjectMeta meta) =>
        new() { Key = key, Size = 0, Etag = "", LastModified = StampOf(meta).Modified, Meta = meta };

    private ObjectInfo ApplyPut(string bucket, string key, ReadOnlyMemory<byte> data, ObjectMeta meta) =>
        Apply(bucket, key, meta, () => _local.PutObject(bucket, key, data, meta, WriteCondition.Always)) ?? Ignored(key, meta);

    private void RemoveTombstones(string bucket)
    {
        IReadOnlyList<ObjectInfo> tombstones;
        try
        {
            tombstones = _local.ListObjects(bucket, Tombstones);
        }
        catch (S3Error)
        {
            return;
        }
        foreach (var tombstone in tombstones)
        {
            _local.DeleteObject(bucket, tombstone.Key);
        }
    }

    // The store.

    public IReadOnlyList<BucketInfo> ListBuckets() => Locked(_local.ListBuckets);

    public void CreateBucket(string bucket)
    {
        Locked(() => _local.CreateBucket(bucket));
        if (!_replicated)
        {
            ForwardWrite(bucket, null, peer => Created(peer, bucket));
        }
    }

    public void DeleteBucket(string bucket)
    {
        Locked(() =>
        {
            _local.HeadBucket(bucket);
            RemoveTombstones(bucket);
            AbortPeerUploads(bucket);
            _local.DeleteBucket(bucket);
        });
        if (!_replicated)
        {
            ForwardWrite(bucket, null, peer => Deleted(peer, bucket));
        }
    }

    public BucketInfo HeadBucket(string bucket) => Locked(() => _local.HeadBucket(bucket));

    public ObjectInfo PutObject(string bucket, string key, ReadOnlyMemory<byte> data, ObjectMeta meta, WriteCondition condition)
    {
        ArgumentNullException.ThrowIfNull(meta);
        if (_replicated)
        {
            return Locked(() => Stamped(meta)
                ? ApplyPut(bucket, key, data, meta)
                : _local.PutObject(bucket, key, data, meta, condition));
        }
        if (IsTombstone(key))
        {
            return Locked(() => _local.PutObject(bucket, key, data, meta, condition));
        }
        var (info, stamped) = Locked(() =>
        {
            var (stamped, tombstone) = Stamped(bucket, key, meta);
            var info = _local.PutObject(bucket, key, data, stamped, condition);
            Cleared(bucket, key, tombstone);
            return (info, stamped);
        });
        var bytes = data.ToArray();
        ForwardWrite(bucket, key, peer => SendEntry(peer, bucket, info with { Key = key, Meta = stamped, Parts = [] }, bytes));
        return info;
    }

    /// <summary>
    /// Stamps and writes <paramref name="key"/> locally with <paramref name="write"/>, then forwards the whole entry.
    /// <paramref name="meta"/> runs first under the same lock and gives the metadata to stamp, so whatever it does (a
    /// completed upload) is stamped before maintenance can see it.
    /// </summary>
    private ObjectInfo WriteAndForward(string bucket, string key, Func<ObjectMeta> meta, Func<ObjectMeta, ObjectInfo> write)
    {
        var (info, entry) = Locked(() =>
        {
            var (stamped, tombstone) = Stamped(bucket, key, meta());
            var info = write(stamped);
            Cleared(bucket, key, tombstone);
            return (info, _peers.Count > 0 && _mode.Acks is not null ? _local.ReadObject(bucket, key, null) : default);
        });
        ForwardWrite(bucket, key, peer => SendEntry(peer, bucket, entry.Info with { Key = key }, entry.Data));
        return info;
    }

    public ObjectInfo CopyObject(string sourceBucket, string sourceKey, string bucket, string key, ObjectMeta meta)
    {
        ArgumentNullException.ThrowIfNull(meta);
        if (_replicated)
        {
            return Locked(() =>
            {
                if (!Stamped(meta))
                {
                    return _local.CopyObject(sourceBucket, sourceKey, bucket, key, meta);
                }
                var (_, data) = _local.ReadObject(sourceBucket, sourceKey, null);
                return ApplyPut(bucket, key, data, meta);
            });
        }
        if (IsTombstone(key))
        {
            return Locked(() => _local.CopyObject(sourceBucket, sourceKey, bucket, key, meta));
        }
        return WriteAndForward(bucket, key, () => meta, stamped => _local.CopyObject(sourceBucket, sourceKey, bucket, key, stamped));
    }

    public ObjectInfo HeadObject(string bucket, string key) => Locked(() => _local.HeadObject(bucket, key));

    public (ObjectInfo Info, byte[] Data) ReadObject(string bucket, string key, (long Start, long End)? range) =>
        Locked(() => _local.ReadObject(bucket, key, range));

    /// <summary>Deletes <paramref name="key"/>: a tombstone takes its place and goes to the peers. A tombstone itself is deleted here only.</summary>
    public void DeleteObject(string bucket, string key)
    {
        if (_replicated || IsTombstone(key))
        {
            Locked(() => _local.DeleteObject(bucket, key));
            return;
        }
        var grave = TombstoneKey(key);
        var meta = Locked(() =>
        {
            if (HeadOrNull(_local, bucket, key) is null)
            {
                _local.HeadBucket(bucket);
                return null;
            }
            var (stamped, _) = Stamped(bucket, key, new ObjectMeta());
            var meta = ClinkMeta.With(
                new ObjectMeta { ContentType = "application/octet-stream", User = stamped.User },
                (ClinkMeta.Key, key));
            _local.PutObject(bucket, grave, ReadOnlyMemory<byte>.Empty, meta, WriteCondition.Always);
            _local.DeleteObject(bucket, key);
            return meta;
        });
        if (meta is not null)
        {
            var info = new ObjectInfo { Key = grave, Size = 0, Etag = "", LastModified = 0, Meta = meta };
            ForwardWrite(bucket, key, peer => SendEntry(peer, bucket, info, []));
        }
    }

    public IReadOnlyList<ObjectInfo> ListObjects(string bucket, string prefix) => Locked(() => _local.ListObjects(bucket, prefix));

    public string CreateUpload(string bucket, string key, ObjectMeta meta)
    {
        ArgumentNullException.ThrowIfNull(meta);
        var stamped = _replicated && Stamped(meta);
        return Locked(() =>
        {
            var id = _local.CreateUpload(bucket, key, meta);
            if (stamped)
            {
                _uploads[id] = meta;
            }
            return id;
        });
    }

    public string UploadPart(string bucket, string key, string uploadId, int number, ReadOnlyMemory<byte> data) =>
        Locked(() => _local.UploadPart(bucket, key, uploadId, number, data));

    public IReadOnlyList<PartInfo> ListParts(string bucket, string key, string uploadId) =>
        Locked(() => _local.ListParts(bucket, key, uploadId));

    public byte[] ReadPart(string bucket, string key, string uploadId, int number) =>
        Locked(() => _local.ReadPart(bucket, key, uploadId, number));

    /// <summary>Completes an upload here, stamps the object and sends it whole to the peers.</summary>
    public ObjectInfo CompleteUpload(string bucket, string key, string uploadId, IReadOnlyList<(int Number, string Etag)> parts)
    {
        if (Locked(() => _uploads.Remove(uploadId, out var meta) ? meta : null) is { } stamped)
        {
            return Locked(() =>
            {
                var info = Apply(bucket, key, stamped, () => _local.CompleteUpload(bucket, key, uploadId, parts));
                if (info is not null)
                {
                    return info;
                }
                _local.AbortUpload(bucket, key, uploadId);
                return Ignored(key, stamped);
            });
        }
        if (_replicated || IsTombstone(key))
        {
            return Locked(() => _local.CompleteUpload(bucket, key, uploadId, parts));
        }
        // Completing and stamping under one lock: the background anti-entropy pass never sees the object unstamped,
        // which it would send on to peers that apply it raw, ahead of a later delete here.
        return WriteAndForward(
            bucket,
            key,
            () => _local.CompleteUpload(bucket, key, uploadId, parts).Meta,
            meta => _local.CopyObject(bucket, key, bucket, key, meta));
    }

    public void AbortUpload(string bucket, string key, string uploadId)
    {
        Locked(() =>
        {
            _uploads.Remove(uploadId);
            _local.AbortUpload(bucket, key, uploadId);
        });
    }

    /// <summary>The uploads of clients: those peers began are replication in flight.</summary>
    public IReadOnlyList<UploadInfo> ListUploads(string bucket) =>
        Locked(() => _local.ListUploads(bucket).Where(upload => !_uploads.ContainsKey(upload.UploadId)).ToList());

    /// <summary>
    /// Aborts the uploads peers began in <paramref name="bucket"/>: a deleted bucket takes the copies in flight to it
    /// with it (their senders drop them). Runs under the lock.
    /// </summary>
    private void AbortPeerUploads(string bucket)
    {
        foreach (var upload in _local.ListUploads(bucket))
        {
            if (_uploads.Remove(upload.UploadId))
            {
                _local.AbortUpload(bucket, upload.Key, upload.UploadId);
            }
        }
    }
}
