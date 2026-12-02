namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>The maintenance tick: retries, anti-entropy and tombstone expiry.</summary>
public sealed partial class MultiPrimaryObjectStore
{
    /// <summary>
    /// The local store's maintenance; queues the forwards no request took; expires tombstones when a reconcile is due;
    /// then retries the queued forwards and reconciles (first on start, then every <see cref="ReconcileEvery"/> ms),
    /// on a background worker when <see cref="Background"/>.
    /// </summary>
    public void Maintain()
    {
        Locked(_local.Maintain);
        QueueUntaken();
        var now = Clock();
        var due = _reconciled is not { } last || now - last >= ReconcileEvery;
        if (!Background)
        {
            if (due)
            {
                _reconciled = now;
                Locked(() => ExpireTombstones(now));
            }
            Work(due);
            return;
        }
        if (Interlocked.CompareExchange(ref _working, 1, 0) != 0)
        {
            return;
        }
        if (due)
        {
            _reconciled = now;
            Locked(() => ExpireTombstones(now));
        }
        Task.Run(() =>
        {
            try
            {
                Work(due);
            }
            catch (Exception error)
            {
                Log($"maintenance failed: {error.Message}");
            }
            finally
            {
                Volatile.Write(ref _working, 0);
            }
        });
    }

    /// <summary>
    /// The last catch-up when the server stops: waits up to <paramref name="patience"/> for the background worker,
    /// then retries the queued forwards once more.
    /// </summary>
    public void Finish(TimeSpan patience)
    {
        QueueUntaken();
        SpinWait.SpinUntil(() => Volatile.Read(ref _working) == 0, patience);
        if (Interlocked.CompareExchange(ref _working, 1, 0) != 0)
        {
            return;
        }
        try
        {
            Work(false);
        }
        finally
        {
            Volatile.Write(ref _working, 0);
        }
    }

    /// <summary>Queues the forwards no request took.</summary>
    private void QueueUntaken()
    {
        foreach (var forward in _untaken)
        {
            for (var index = 0; index < _peers.Count; index++)
            {
                Queue(index, forward.Bucket, forward.Key);
            }
        }
        _untaken.Clear();
    }

    private void Work(bool reconcile)
    {
        if (_peers.Count == 0)
        {
            return;
        }
        RetryPending();
        if (reconcile)
        {
            Reconcile();
        }
    }

    /// <summary>Sends every queued write to its peer, in order, stopping at a peer's first failure.</summary>
    public void RetryPending()
    {
        for (var index = 0; index < _peers.Count; index++)
        {
            while (true)
            {
                ReplicationScope scope;
                lock (_pending)
                {
                    if (_pending[index].Count == 0)
                    {
                        break;
                    }
                    scope = _pending[index].Min!;
                    _pending[index].Remove(scope);
                }
                try
                {
                    Push(_peers[index], scope);
                }
                catch (Exception error) when (error is S3Error or IOException or InvalidOperationException)
                {
                    Queue(index, scope.Bucket, scope.Key);
                    Log($"peer {index + 1} is still unreachable: {error.Message}");
                    break;
                }
            }
        }
    }

    /// <summary>Anti-entropy: creates the buckets a peer lacked in this pass and the previous one, and pushes every local entry that is newer than the peer's.</summary>
    public void Reconcile()
    {
        for (var index = 0; index < _peers.Count; index++)
        {
            try
            {
                ReconcilePeer(index);
            }
            catch (Exception error) when (error is S3Error or IOException or InvalidOperationException)
            {
                Log($"reconciling with peer {index + 1} failed: {error.Message}");
            }
        }
    }

    private void ReconcilePeer(int index)
    {
        var peer = _peers[index];
        var theirs = peer.ListBuckets().Select(bucket => bucket.Name).ToHashSet(StringComparer.Ordinal);
        var lacking = new HashSet<string>(StringComparer.Ordinal);
        foreach (var bucket in Locked(_local.ListBuckets))
        {
            var name = bucket.Name;
            Dictionary<string, ObjectInfo> listed;
            IReadOnlyList<ObjectInfo> objects;
            try
            {
                if (!theirs.Contains(name))
                {
                    lacking.Add(name);
                    // A peer that lacks a bucket for the first time may have just deleted it, and the
                    // delete reaches this node within a pass, so only a second miss creates it there.
                    if (!_lacked[index].Contains(name))
                    {
                        continue;
                    }
                    // Still here? A delete may have reached this node since it listed.
                    Locked(() => _local.HeadBucket(name));
                    Created(peer, name);
                }
                listed = peer.ListObjects(name, "").ToDictionary(info => info.Key, StringComparer.Ordinal);
                objects = Locked(() => _local.ListObjects(name, ""));
            }
            catch (S3Error error) when (error.Code == "NoSuchBucket")
            {
                // A bucket deleted on either side since the listings waits for the next pass.
                continue;
            }
            foreach (var entry in objects)
            {
                var their = listed.GetValueOrDefault(entry.Key);
                if (their is not null && their.Etag == entry.Etag)
                {
                    continue;
                }
                var ours = entry.Meta.User.Count > 0 ? entry : Locked(() => HeadOrNull(_local, name, entry.Key));
                if (StampOf(ours) is not { } stamp)
                {
                    continue;
                }
                var theirStamp = their is null ? null : StampOf(HeadOrNull(peer, name, entry.Key));
                if (Newer(stamp, theirStamp))
                {
                    PushEntry(peer, name, entry.Key);
                }
            }
        }
        _lacked[index] = lacking;
    }

    /// <summary>Deletes, here only, the tombstones older than <see cref="TombstoneTtl"/>.</summary>
    private void ExpireTombstones(long now)
    {
        foreach (var bucket in _local.ListBuckets())
        {
            try
            {
                foreach (var tombstone in _local.ListObjects(bucket.Name, Tombstones))
                {
                    var info = tombstone.Meta.User.Count > 0 ? tombstone : HeadOrNull(_local, bucket.Name, tombstone.Key);
                    if (StampOf(info) is { } stamp && now - stamp.Modified >= TombstoneTtl)
                    {
                        _local.DeleteObject(bucket.Name, tombstone.Key);
                    }
                }
            }
            catch (S3Error error)
            {
                Log($"expiring the tombstones of bucket {bucket.Name} failed: {error.Message}");
            }
        }
    }
}
