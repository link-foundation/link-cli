using Foundation.Data.Doublets.Cli.ObjectStorage;
using static Foundation.Data.Doublets.Cli.Tests.ObjectStoreConformance;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>A store that can be switched off, as a node that went down.</summary>
public sealed class SwitchStore(IObjectStore inner) : IObjectStore
{
    public IObjectStore Inner { get; } = inner;

    public bool Down { get; set; }

    private IObjectStore Gate() => Down ? throw S3Error.Unavailable("The node is down.") : Inner;

    public IReadOnlyList<BucketInfo> ListBuckets() => Gate().ListBuckets();

    public void CreateBucket(string bucket) => Gate().CreateBucket(bucket);

    public void DeleteBucket(string bucket) => Gate().DeleteBucket(bucket);

    public BucketInfo HeadBucket(string bucket) => Gate().HeadBucket(bucket);

    public ObjectInfo PutObject(string bucket, string key, ReadOnlyMemory<byte> data, ObjectMeta meta, WriteCondition condition) =>
        Gate().PutObject(bucket, key, data, meta, condition);

    public ObjectInfo HeadObject(string bucket, string key) => Gate().HeadObject(bucket, key);

    public (ObjectInfo Info, byte[] Data) ReadObject(string bucket, string key, (long Start, long End)? range) =>
        Gate().ReadObject(bucket, key, range);

    public void DeleteObject(string bucket, string key) => Gate().DeleteObject(bucket, key);

    public IReadOnlyList<ObjectInfo> ListObjects(string bucket, string prefix) => Gate().ListObjects(bucket, prefix);

    public string CreateUpload(string bucket, string key, ObjectMeta meta) => Gate().CreateUpload(bucket, key, meta);

    public string UploadPart(string bucket, string key, string uploadId, int number, ReadOnlyMemory<byte> data) =>
        Gate().UploadPart(bucket, key, uploadId, number, data);

    public IReadOnlyList<PartInfo> ListParts(string bucket, string key, string uploadId) => Gate().ListParts(bucket, key, uploadId);

    public byte[] ReadPart(string bucket, string key, string uploadId, int number) => Gate().ReadPart(bucket, key, uploadId, number);

    public ObjectInfo CompleteUpload(string bucket, string key, string uploadId, IReadOnlyList<(int Number, string Etag)> parts) =>
        Gate().CompleteUpload(bucket, key, uploadId, parts);

    public void AbortUpload(string bucket, string key, string uploadId) => Gate().AbortUpload(bucket, key, uploadId);

    public IReadOnlyList<UploadInfo> ListUploads(string bucket) => Gate().ListUploads(bucket);

    public long MinPartSize => Inner.MinPartSize;
}

/// <summary>A primary and replicas, each a links catalog behind a switch.</summary>
public sealed class Cluster : IDisposable
{
    private readonly List<TemporaryCatalog> _catalogs = [];

    public Cluster(int replicas, Synchronization mode)
    {
        Primary = Node();
        Replicas = [.. Enumerable.Range(0, replicas).Select(_ => Node())];
        Store = new ReplicatedObjectStore(Primary, Replicas, mode);
    }

    public SwitchStore Primary { get; }

    public List<SwitchStore> Replicas { get; }

    public ReplicatedObjectStore Store { get; }

    private SwitchStore Node()
    {
        var catalog = new TemporaryCatalog();
        _catalogs.Add(catalog);
        return new SwitchStore(catalog.Store);
    }

    public List<string> ReplicaKeys(int index, string bucket)
    {
        try
        {
            return Keys(Store.Replicas[index], bucket);
        }
        catch (S3Error)
        {
            return [];
        }
    }

    public void Dispose()
    {
        foreach (var catalog in _catalogs)
        {
            catalog.Dispose();
        }
    }
}

/// <summary>Synchronous quorums, asynchronous catch-up, repair and fail-over, local and remote (issue #216).</summary>
public class S3ReplicationTests
{
    [Fact]
    public void ReplicationConformsInBothModes()
    {
        foreach (var mode in new[] { Synchronization.Sync(2), Synchronization.Async })
        {
            using var cluster = new Cluster(2, mode);
            Run(cluster.Store);
            Assert.Equal(0, cluster.Store.Backlog);
        }
    }

    [Fact]
    public void SynchronousWritesReachEveryReplicaInTheRequest()
    {
        using var cluster = new Cluster(2, Synchronization.Sync(2));
        var store = cluster.Store;
        store.CreateBucket("sync");
        store.PutObject("sync", "a", Bytes("one"), Meta("text/plain"), WriteCondition.Always);
        var id = store.CreateUpload("sync", "multi", new ObjectMeta());
        var one = store.UploadPart("sync", "multi", id, 1, Bytes("abc"));
        var two = store.UploadPart("sync", "multi", id, 2, Bytes("de"));
        var done = store.CompleteUpload("sync", "multi", id, [(1, one), (2, two)]);
        for (var index = 0; index < 2; index++)
        {
            Assert.Equal(["a", "multi"], cluster.ReplicaKeys(index, "sync"));
            var replica = store.Replicas[index];
            Assert.Equal(done.Etag, replica.HeadObject("sync", "multi").Etag);
            Assert.Equal(Bytes("one"), replica.ReadObject("sync", "a", null).Data);
        }
        store.DeleteObject("sync", "a");
        Assert.Equal(["multi"], cluster.ReplicaKeys(1, "sync"));
    }

    [Fact]
    public void AWriteWithoutItsQuorumIsUndoneEverywhere()
    {
        using var cluster = new Cluster(2, Synchronization.Sync(2));
        cluster.Store.CreateBucket("quorum");
        cluster.Replicas[1].Down = true;
        var error = Fails(() => cluster.Store.PutObject("quorum", "lost", Bytes("x"), new ObjectMeta(), WriteCondition.Always));
        Assert.Equal(503, error.Status);
        Assert.Equal("NoSuchKey", Fails(() => cluster.Primary.Inner.HeadObject("quorum", "lost")).Code);
        Assert.Empty(cluster.ReplicaKeys(0, "quorum"));
        cluster.Replicas[1].Down = false;
        cluster.Store.Maintain();
        Assert.Equal(0, cluster.Store.Backlog);
        Assert.Empty(cluster.ReplicaKeys(1, "quorum"));
    }

    [Fact]
    public void AReplicaThatWasDownCatchesUp()
    {
        using var cluster = new Cluster(2, Synchronization.Sync(1));
        cluster.Store.CreateBucket("late");
        cluster.Replicas[1].Down = true;
        cluster.Store.PutObject("late", "a", Bytes("1"), new ObjectMeta(), WriteCondition.Always);
        Assert.Equal(1, cluster.Store.Backlog);
        try
        {
            cluster.Store.Maintain();
            Assert.Equal(1, cluster.Store.Backlog);
        }
        catch (S3Error)
        {
            // Maintenance may report the replica that is still down.
        }
        cluster.Replicas[1].Down = false;
        cluster.Store.Maintain();
        Assert.Equal(0, cluster.Store.Backlog);
        Assert.Equal(["a"], cluster.ReplicaKeys(1, "late"));
    }

    [Fact]
    public void AsynchronousWritesCatchUpInMaintenanceAndReadsFailOver()
    {
        using var cluster = new Cluster(1, Synchronization.Async);
        var store = cluster.Store;
        store.CreateBucket("async");
        store.PutObject("async", "a", Bytes("later"), new ObjectMeta(), WriteCondition.Always);
        Fails(() => store.Replicas[0].HeadBucket("async"));
        Assert.Equal(2, store.Backlog);
        store.Maintain();
        Assert.Equal(["a"], cluster.ReplicaKeys(0, "async"));

        store.Replicas[0].PutObject("async", "stray", Bytes("?"), new ObjectMeta(), WriteCondition.Always);
        store.Reconcile();
        Assert.Equal(["a"], cluster.ReplicaKeys(0, "async"));
        store.Replicas[0].PutObject("async", "stray", Bytes("?"), new ObjectMeta(), WriteCondition.Always);
        store.Repair(0, new ReplicationScope("async", "stray"));
        Assert.Equal(["a"], cluster.ReplicaKeys(0, "async"));

        cluster.Primary.Down = true;
        Assert.Equal(Bytes("later"), store.ReadObject("async", "a", null).Data);
        Assert.Single(store.ListObjects("async", ""));
    }

    [Fact]
    public void ReplicasCanBeRemoteNodes()
    {
        using var node = new RunningS3(signed: true);
        using var primary = new TemporaryCatalog();
        var store = new ReplicatedObjectStore(primary.Store, [node.Client(signed: true)], Synchronization.Sync(1));
        store.CreateBucket("remote");
        store.PutObject("remote", "k", Bytes("over the wire"), Meta("text/plain"), WriteCondition.Always);
        var id = store.CreateUpload("remote", "m", new ObjectMeta());
        var part = store.UploadPart("remote", "m", id, 1, Bytes("single"));
        store.CompleteUpload("remote", "m", id, [(1, part)]);
        var remote = node.Client(signed: true);
        Assert.Equal(Bytes("over the wire"), remote.ReadObject("remote", "k", null).Data);
        Assert.Equal(Bytes("single"), remote.ReadObject("remote", "m", null).Data);
        Assert.Equal(Meta("text/plain"), remote.HeadObject("remote", "k").Meta);
    }
}
