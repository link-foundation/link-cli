using Foundation.Data.Doublets.Cli.ObjectStorage;
using static Foundation.Data.Doublets.Cli.Tests.ObjectStoreConformance;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>
/// Active-active nodes (features specification, section 4): stamps, tombstones, the synchronous and the asynchronous
/// forwards, retries, anti-entropy and replicated writes applied by last writer wins.
/// </summary>
public class S3MultiPrimaryTests
{
    /// <summary>
    /// A node: a links catalog, and what its peers write to (the catalog as a replicated request sees it, behind a
    /// switch).
    /// </summary>
    private sealed class Node : IDisposable
    {
        private readonly TemporaryCatalog _catalog = new();

        public Node(string id)
        {
            Id = id;
            var incoming = new MultiPrimaryObjectStore(_catalog.Store, [], Synchronization.Async, id);
            incoming.Replicated(true);
            Incoming = new SwitchStore(incoming);
        }

        public string Id { get; }

        public LinksObjectStore Local => _catalog.Store;

        public SwitchStore Incoming { get; }

        public long Now { get; set; } = 1_000;

        public MultiPrimaryObjectStore Store(Synchronization mode, params Node[] peers) =>
            new(Local, [.. peers.Select(peer => (IObjectStore)peer.Incoming)], mode, Id)
            {
                Background = false,
                Clock = () => Now,
                TombstoneTtl = 100,
                ReconcileEvery = 1_000,
            };

        public void Dispose() => _catalog.Dispose();
    }

    private const string Bucket = "bkt";

    private static ObjectMeta Plain => new() { ContentType = "text/plain" };

    private static ObjectInfo Put(IObjectStore store, string key, string text) =>
        store.PutObject(Bucket, key, Bytes(text), Plain, WriteCondition.Always);

    private static string Text(IObjectStore store, string key) => System.Text.Encoding.UTF8.GetString(store.ReadObject(Bucket, key, null).Data);

    private static void Complete(IObjectStore store) => store.TakeCompletion()?.Invoke();

    private static ObjectMeta Stamp(long modified, string origin) =>
        ClinkMeta.With(Plain, (ClinkMeta.Modified, modified.ToString(System.Globalization.CultureInfo.InvariantCulture)), (ClinkMeta.Origin, origin));

    [Fact]
    public void LocalWritesAreStampedAndStampsOrderByTimeThenOrigin()
    {
        using var a = new Node("node-a");
        var store = a.Store(Synchronization.Async);
        store.CreateBucket(Bucket);
        Put(store, "k", "one");
        Assert.Equal((1_000L, "node-a"), MultiPrimaryObjectStore.StampOf(a.Local.HeadObject(Bucket, "k")));
        Put(store, "k", "two");
        Assert.Equal((1_001L, "node-a"), MultiPrimaryObjectStore.StampOf(a.Local.HeadObject(Bucket, "k")));

        Assert.True(MultiPrimaryObjectStore.Newer((5, "a"), null));
        Assert.True(MultiPrimaryObjectStore.Newer((6, "a"), (5, "z")));
        Assert.True(MultiPrimaryObjectStore.Newer((5, "b"), (5, "a")));
        Assert.False(MultiPrimaryObjectStore.Newer((5, "a"), (5, "a")));
        Assert.False(MultiPrimaryObjectStore.Newer((4, "z"), (5, "a")));
        Assert.Null(MultiPrimaryObjectStore.StampOf(null));
        Assert.Equal(16, MultiPrimaryObjectStore.RandomNodeId().Length);
        Assert.Equal(".clink/tombstones/a%2Fb", MultiPrimaryObjectStore.TombstoneKey("a/b"));
    }

    [Fact]
    public void SynchronousWritesReachThePeerInTheRequestsCompletion()
    {
        using var a = new Node("node-a");
        using var b = new Node("node-b");
        var store = a.Store(Synchronization.Sync(1), b);
        store.CreateBucket(Bucket);
        Complete(store);
        Assert.Equal([Bucket], b.Local.ListBuckets().Select(bucket => bucket.Name));

        Put(store, "k", "replicated");
        Assert.Throws<S3Error>(() => b.Local.HeadObject(Bucket, "k"));
        Complete(store);
        Assert.Equal("replicated", Text(b.Local, "k"));
        Assert.Equal(MultiPrimaryObjectStore.StampOf(a.Local.HeadObject(Bucket, "k")), MultiPrimaryObjectStore.StampOf(b.Local.HeadObject(Bucket, "k")));

        store.CopyObject(Bucket, "k", Bucket, "copy", Plain);
        Complete(store);
        Assert.Equal("replicated", Text(b.Local, "copy"));

        store.DeleteObject(Bucket, "k");
        Complete(store);
        Assert.Throws<S3Error>(() => b.Local.HeadObject(Bucket, "k"));
        Assert.Contains(".clink/tombstones/k", Keys(b.Local, Bucket));
        Assert.Contains(".clink/tombstones/k", Keys(a.Local, Bucket));

        Put(store, "k", "back");
        Complete(store);
        Assert.Equal("back", Text(b.Local, "k"));
        Assert.DoesNotContain(".clink/tombstones/k", Keys(a.Local, Bucket));
        Assert.DoesNotContain(".clink/tombstones/k", Keys(b.Local, Bucket));
        Assert.Equal(0, store.Backlog);
    }

    [Fact]
    public void ASynchronousWriteThatTooFewPeersTookIsSlowDownAndRetried()
    {
        using var a = new Node("node-a");
        using var b = new Node("node-b");
        var store = a.Store(Synchronization.Sync(1), b);
        store.CreateBucket(Bucket);
        Complete(store);
        b.Incoming.Down = true;
        Put(store, "k", "kept here");
        var error = Assert.Throws<S3Error>(() => Complete(store));
        Assert.Equal(("SlowDown", 503), (error.Code, error.Status));
        Assert.Equal("kept here", Text(a.Local, "k"));
        Assert.Equal(1, store.Backlog);

        store.Maintain();
        Assert.Equal(1, store.Backlog);
        b.Incoming.Down = false;
        store.RetryPending();
        Assert.Equal(0, store.Backlog);
        Assert.Equal("kept here", Text(b.Local, "k"));
    }

    [Fact]
    public void AsynchronousWritesAreQueuedUntilTheMaintenanceTick()
    {
        using var a = new Node("node-a");
        using var b = new Node("node-b");
        var store = a.Store(Synchronization.Async, b);
        store.CreateBucket(Bucket);
        Put(store, "k", "later");
        Assert.Null(store.TakeCompletion());
        Assert.Equal(2, store.Backlog);
        Assert.Empty(b.Local.ListBuckets());
        store.Maintain();
        Assert.Equal(0, store.Backlog);
        Assert.Equal("later", Text(b.Local, "k"));

        store.DeleteObject(Bucket, "k");
        store.Finish(TimeSpan.FromSeconds(1));
        Assert.Throws<S3Error>(() => b.Local.HeadObject(Bucket, "k"));
    }

    [Fact]
    public void ReplicatedWritesApplyOnlyWhenNewer()
    {
        using var b = new Node("node-b");
        var incoming = b.Incoming;
        incoming.CreateBucket(Bucket);
        incoming.PutObject(Bucket, "k", Bytes("five"), Stamp(5, "node-a"), WriteCondition.Always);
        Assert.Equal("five", Text(b.Local, "k"));
        incoming.PutObject(Bucket, "k", Bytes("four"), Stamp(4, "node-z"), WriteCondition.Always);
        Assert.Equal("five", Text(b.Local, "k"));
        incoming.PutObject(Bucket, "k", Bytes("five, later origin"), Stamp(5, "node-c"), WriteCondition.Always);
        Assert.Equal("five, later origin", Text(b.Local, "k"));

        var grave = MultiPrimaryObjectStore.TombstoneKey("k");
        incoming.PutObject(Bucket, grave, ReadOnlyMemory<byte>.Empty, ClinkMeta.With(Stamp(3, "node-a"), (ClinkMeta.Key, "k")), WriteCondition.Always);
        Assert.Equal("five, later origin", Text(b.Local, "k"));
        Assert.DoesNotContain(grave, Keys(b.Local, Bucket));
        incoming.PutObject(Bucket, grave, ReadOnlyMemory<byte>.Empty, ClinkMeta.With(Stamp(9, "node-a"), (ClinkMeta.Key, "k")), WriteCondition.Always);
        Assert.Throws<S3Error>(() => b.Local.HeadObject(Bucket, "k"));
        Assert.Contains(grave, Keys(b.Local, Bucket));
        incoming.PutObject(Bucket, "k", Bytes("older than the delete"), Stamp(8, "node-a"), WriteCondition.Always);
        Assert.Throws<S3Error>(() => b.Local.HeadObject(Bucket, "k"));
        incoming.PutObject(Bucket, "k", Bytes("newer than the delete"), Stamp(10, "node-a"), WriteCondition.Always);
        Assert.Equal("newer than the delete", Text(b.Local, "k"));
        Assert.DoesNotContain(grave, Keys(b.Local, Bucket));

        incoming.PutObject(Bucket, "plain", Bytes("unstamped"), Plain, WriteCondition.Always);
        Assert.Equal("unstamped", Text(b.Local, "plain"));
    }

    [Fact]
    public void AntiEntropyCatchesAPeerUpOnStartAndExpiresTombstones()
    {
        using var a = new Node("node-a");
        using var b = new Node("node-b");
        b.Incoming.Down = true;
        var first = a.Store(Synchronization.Async, b);
        first.CreateBucket(Bucket);
        Put(first, "k", "missed");
        Put(first, "gone", "deleted");
        first.DeleteObject(Bucket, "gone");
        first.Maintain();
        Assert.Empty(b.Local.ListBuckets());

        b.Incoming.Down = false;
        var restarted = a.Store(Synchronization.Async, b);
        Assert.Equal(0, restarted.Backlog);
        restarted.Maintain();
        // A bucket the peer lacks may have just been deleted there: one pass waits for the delete.
        Assert.Empty(b.Local.ListBuckets());
        restarted.Reconcile();
        Assert.Equal("missed", Text(b.Local, "k"));
        Assert.Contains(MultiPrimaryObjectStore.TombstoneKey("gone"), Keys(b.Local, Bucket));

        b.Incoming.PutObject(Bucket, "k", Bytes("newer on b"), Stamp(50_000, "node-b"), WriteCondition.Always);
        a.Now = 5_000;
        restarted.Maintain();
        Assert.Equal("newer on b", Text(b.Local, "k"));
        Assert.DoesNotContain(MultiPrimaryObjectStore.TombstoneKey("gone"), Keys(a.Local, Bucket));
    }

    [Fact]
    public void ALateWriteIntoABucketThePeerDeletedIsDropped()
    {
        using var a = new Node("node-a");
        using var b = new Node("node-b");
        var store = a.Store(Synchronization.Sync(1), b);
        store.CreateBucket(Bucket);
        Complete(store);
        Put(store, "k", "v");
        Complete(store);
        // The peer deletes the key and the bucket before a write from here reaches it.
        b.Local.DeleteObject(Bucket, "k");
        b.Local.DeleteBucket(Bucket);
        Put(store, "k", "late");
        Complete(store);
        Assert.Equal(0, store.Backlog);
        Assert.Empty(b.Local.ListBuckets());

        // A queued push is dropped too.
        using var c = new Node("node-c");
        using var d = new Node("node-d");
        var slow = c.Store(Synchronization.Async, d);
        slow.CreateBucket(Bucket);
        slow.Maintain();
        Put(slow, "k", "v");
        d.Local.DeleteBucket(Bucket);
        slow.Maintain();
        Assert.Equal(0, slow.Backlog);
        Assert.Empty(d.Local.ListBuckets());
    }

    [Fact]
    public void AWriteWhoseBucketThePeerStillHasToGetIsKept()
    {
        using var a = new Node("node-a");
        using var b = new Node("node-b");
        var store = a.Store(Synchronization.Sync(1), b);
        b.Incoming.Down = true;
        store.CreateBucket(Bucket);
        Assert.Equal("SlowDown", Assert.Throws<S3Error>(() => Complete(store)).Code);
        b.Incoming.Down = false;
        Put(store, "k", "v");
        Assert.Equal("SlowDown", Assert.Throws<S3Error>(() => Complete(store)).Code);
        Assert.Equal(2, store.Backlog);
        store.RetryPending();
        Assert.Equal(0, store.Backlog);
        Assert.Equal("v", Text(b.Local, "k"));
    }

    [Fact]
    public void DeletingABucketAbortsTheUploadsPeersBeganWhichAreNotListed()
    {
        using var a = new Node("node-a");
        var store = a.Store(Synchronization.Async);
        foreach (var bucket in new[] { "one", "two" })
        {
            store.CreateBucket(bucket);
            store.Replicated(true);
            var id = store.CreateUpload(bucket, "big", Stamp(10, "node-b"));
            store.UploadPart(bucket, "big", id, 1, Bytes("part"));
            Assert.Empty(store.ListUploads(bucket));
            store.Replicated(false);
            Assert.Empty(store.ListUploads(bucket));
            Assert.Single(a.Local.ListUploads(bucket));
        }

        // A client's delete, then a peer's.
        store.DeleteBucket("one");
        store.Replicated(true);
        store.DeleteBucket("two");
        store.Replicated(false);
        Assert.Empty(a.Local.ListBuckets());

        // A peer's upload it aborts itself is forgotten.
        store.CreateBucket("three");
        store.Replicated(true);
        var aborted = store.CreateUpload("three", "big", Stamp(10, "node-b"));
        store.AbortUpload("three", "big", aborted);
        store.Replicated(false);
        Assert.Empty(a.Local.ListUploads("three"));

        // A client's upload keeps the bucket.
        var own = store.CreateUpload("three", "big", Plain);
        Assert.Equal([own], store.ListUploads("three").Select(upload => upload.UploadId));
        Assert.Equal("BucketNotEmpty", Assert.Throws<S3Error>(() => store.DeleteBucket("three")).Code);
    }

    [Fact(Timeout = 60_000)]
    public async Task ACompletedUploadIsNeverSeenUnstamped()
    {
        // Another thread (the anti-entropy pass) reading the object between the completion and its stamp would send it
        // unstamped to the peers, which apply it raw, ahead of a later delete here.
        using var a = new Node("node-a");
        var store = a.Store(Synchronization.Async);
        store.CreateBucket(Bucket);
        var current = "";
        var done = false;
        var unstamped = new List<string>();
        var probe = Task.Run(() =>
        {
            while (!Volatile.Read(ref done))
            {
                var key = Volatile.Read(ref current);
                ObjectInfo info;
                try
                {
                    info = store.HeadObject(Bucket, key);
                }
                catch (S3Error)
                {
                    continue;
                }
                if (ClinkMeta.Get(info.Meta, ClinkMeta.Origin) is null)
                {
                    unstamped.Add(key);
                }
            }
        });
        var watch = System.Diagnostics.Stopwatch.StartNew();
        for (var i = 0; i < 2_000 && watch.ElapsedMilliseconds < 5_000 && unstamped.Count == 0; i++)
        {
            var key = $"big-{i}";
            var id = store.CreateUpload(Bucket, key, Plain);
            var etag = store.UploadPart(Bucket, key, id, 1, Bytes("part"));
            Volatile.Write(ref current, key);
            store.CompleteUpload(Bucket, key, id, [(1, etag)]);
        }
        Volatile.Write(ref done, true);
        await probe;
        Assert.Empty(unstamped);
    }
}
