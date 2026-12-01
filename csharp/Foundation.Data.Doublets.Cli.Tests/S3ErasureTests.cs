using System.Text.Json;
using Foundation.Data.Doublets.Cli.ObjectStorage;
using static Foundation.Data.Doublets.Cli.Tests.ObjectStoreConformance;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>A blob store that can be switched off, as a shard store that went down.</summary>
public sealed class BrokenBlobStore(IBlobStore inner) : IBlobStore
{
    public IBlobStore Inner { get; } = inner;

    public bool Down { get; set; }

    private IBlobStore Gate() => Down ? throw new IOException("The shard store is down.") : Inner;

    public string Put(ReadOnlySpan<byte> data) => Gate().Put(data);

    public byte[] Get(string id, (long Start, long End)? range) => Gate().Get(id, range);

    public bool Contains(string id) => Gate().Contains(id);

    public void Delete(string id) => Gate().Delete(id);

    public IReadOnlyList<string> List() => Gate().List();

    public void PutAt(string id, ReadOnlySpan<byte> data) => Gate().PutAt(id, data);

    public void Maintain() => Gate().Maintain();
}

/// <summary>
/// Erasure coding (features specification, section 5): the shared vector of
/// <c>examples/object-storage/erasure/vector.json</c>, lost, damaged and unreachable shards, and the scrub.
/// </summary>
public class S3ErasureTests
{
    private sealed record Vector(int K, int M, byte[] Data, string Sha256, byte[][] Cauchy, byte[][] Shards, byte[] Frame0, byte[] Frame4);

    private static Vector Load()
    {
        using var document = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Protocol", "erasure-vector.json")));
        var root = document.RootElement;
        static byte[] Hex(JsonElement element) => Convert.FromHexString(element.GetString()!);
        return new Vector(
            root.GetProperty("k").GetInt32(),
            root.GetProperty("m").GetInt32(),
            Hex(root.GetProperty("data_hex")),
            root.GetProperty("sha256").GetString()!,
            [.. root.GetProperty("cauchy").EnumerateArray().Select(row => row.EnumerateArray().Select(cell => (byte)cell.GetInt32()).ToArray())],
            [.. root.GetProperty("shards_hex").EnumerateArray().Select(Hex)],
            Hex(root.GetProperty("frame0_hex")),
            Hex(root.GetProperty("frame4_hex")));
    }

    private static (ErasureBlobStore Store, List<BrokenBlobStore> Children) Erasure(int k, int m, long scrubEvery = 3_600_000, Func<long>? clock = null)
    {
        var children = Enumerable.Range(0, k + m).Select(_ => new BrokenBlobStore(new MemoryBlobStore())).ToList();
        var store = new ErasureBlobStore(k, m, children) { ScrubEvery = scrubEvery, Clock = clock ?? (() => 0) };
        return (store, children);
    }

    [Fact]
    public void TheSharedVectorEncodesAndFramesTheSame()
    {
        var vector = Load();
        Assert.Equal(vector.Sha256, Digest.Sha256Hex(vector.Data));
        Assert.Equal(vector.Cauchy, ReedSolomon.Cauchy(vector.K, vector.M));
        Assert.Equal(vector.Shards, ReedSolomon.Encode(vector.Data, vector.K, vector.M));
        Assert.Equal(vector.Frame0, ReedSolomon.Frame(vector.Shards[0], vector.K, vector.M, 0, vector.Data.Length));
        Assert.Equal(vector.Frame4, ReedSolomon.Frame(vector.Shards[4], vector.K, vector.M, 4, vector.Data.Length));
        var (shard, length) = ReedSolomon.Unframe(vector.Frame4, vector.K, vector.M, 4)!.Value;
        Assert.Equal(vector.Shards[4], shard);
        Assert.Equal(vector.Data.Length, length);
        Assert.Null(ReedSolomon.Unframe(vector.Frame4, vector.K, vector.M, 3));
    }

    [Fact]
    public void EveryWayOfLosingTwoShardsDecodes()
    {
        var vector = Load();
        var n = vector.K + vector.M;
        for (var a = 0; a < n; a++)
        {
            for (var b = a + 1; b < n; b++)
            {
                var available = Enumerable.Range(0, n).Where(index => index != a && index != b).Select(index => (index, vector.Shards[index]));
                Assert.Equal(vector.Data, ReedSolomon.Decode(available, vector.K, vector.M, vector.Data.Length));
            }
        }
    }

    [Fact]
    public void ABlobSurvivesTheLossOfMShardsAndTheScrubRewritesThem()
    {
        long now = 0;
        var (store, children) = Erasure(3, 2, 1000, () => now);
        var data = Bytes("erasure coded across five shard stores");
        var id = store.Put(data);
        Assert.Equal(Digest.Sha256Hex(data), id);
        Assert.All(children, child => Assert.True(child.Contains($"{id}.{children.IndexOf(child)}")));
        children[0].Delete($"{id}.0");
        children[3].PutAt($"{id}.3", Bytes("damaged"));
        Assert.Equal(data, store.Get(id, null));
        Assert.Equal(Bytes("coded"), store.Get(id, (8, 13)));
        Assert.True(store.Contains(id));
        Assert.Equal([id], store.List());

        children[1].Delete($"{id}.1");
        children[2].Delete($"{id}.2");
        store.Maintain();
        Assert.False(children[1].Contains($"{id}.1"));
        now = 1000;
        store.Maintain();
        for (var index = 0; index < 5; index++)
        {
            Assert.NotNull(ReedSolomon.Unframe(children[index].Get($"{id}.{index}", null), 3, 2, index));
        }

        store.Delete(id);
        Assert.False(store.Contains(id));
        Assert.Empty(store.List());
    }

    [Fact]
    public void UnreachableShardStoresCountAsMissingShards()
    {
        var (store, children) = Erasure(2, 1);
        children[1].Down = true;
        var data = Bytes("written with one shard store down");
        var id = store.Put(data);
        Assert.Equal(data, store.Get(id, null));
        Assert.True(store.Contains(id));
        Assert.Equal([id], store.List());
        store.Maintain();
        store.Delete(id);

        children[1].Down = false;
        var kept = store.Put(Bytes("kept"));
        children[0].Down = true;
        Assert.Equal(Bytes("kept"), store.Get(kept, null));
        children[2].Down = true;
        Assert.ThrowsAny<Exception>(() => store.Get(kept, null));
        Assert.False(store.Contains(kept));

        var error = Assert.Throws<IOException>(() => store.Put(Bytes("too few")));
        Assert.Contains("only 1 of 3 shards were stored", error.Message, StringComparison.Ordinal);
        children[0].Down = false;
        children[2].Down = false;
        Assert.DoesNotContain(Digest.Sha256Hex(Bytes("too few")), store.List());
    }

    [Theory]
    [InlineData("4+2", 4, 2)]
    [InlineData("1+0", 1, 0)]
    [InlineData("10+4", 10, 4)]
    public void ReadsErasureSpecs(string text, int k, int m)
    {
        Assert.Equal((k, m), ErasureBlobStore.ParseSpec(text));
    }

    [Theory]
    [InlineData("4")]
    [InlineData("4+")]
    [InlineData("+2")]
    [InlineData("a+b")]
    [InlineData("-1+2")]
    public void RefusesMalformedErasureSpecs(string text)
    {
        var error = Assert.Throws<ArgumentException>(() => ErasureBlobStore.ParseSpec(text));
        Assert.Contains($"Invalid --s3-erasure value '{text}'", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void ChecksTheShardCount()
    {
        ErasureBlobStore.Check(2, 1, 3);
        Assert.Contains("needs 1 <= K and K+M <= 255", Assert.Throws<ArgumentException>(() => ErasureBlobStore.Check(0, 1, 1)).Message, StringComparison.Ordinal);
        Assert.Contains("needs 1 <= K and K+M <= 255", Assert.Throws<ArgumentException>(() => ErasureBlobStore.Check(200, 56, 256)).Message, StringComparison.Ordinal);
        Assert.Contains("--s3-erasure 2+1 needs 3 --s3-shard, not 2", Assert.Throws<ArgumentException>(() => ErasureBlobStore.Check(2, 1, 2)).Message, StringComparison.Ordinal);
    }

    [Fact]
    public void AnErasureCatalogPassesTheConformanceSuite()
    {
        var (store, _) = Erasure(2, 1);
        using var catalog = new TemporaryCatalog(store);
        Run(catalog.Store);
    }
}

/// <summary>Blobs as the objects of one bucket of another object store (the sidecar, an <c>s3:</c> shard).</summary>
public class ObjectStoreBlobStoreTests
{
    [Fact]
    public void StoresBlobsAsObjectsAndRecreatesItsBucket()
    {
        using var backend = new TemporaryCatalog();
        using var blobs = new ObjectStoreBlobStore(backend.Store, "blobs");
        var closed = 0;
        blobs.OnDispose = () => closed++;
        Assert.Empty(blobs.List());
        var id = blobs.Put(Bytes("a blob in a bucket"));
        Assert.Equal([id], Keys(backend.Store, "blobs"));
        Assert.True(blobs.Contains(id));
        Assert.Equal(Bytes("blob"), blobs.Get(id, (2, 6)));
        Assert.Equal(Bytes("bucket"), blobs.Get(id, (12, 100)));
        Assert.Empty(blobs.Get(id, (50, 60)));
        blobs.PutAt(id + ".1", Bytes("shard"));
        Assert.Equal([id, id + ".1"], blobs.List().Order(StringComparer.Ordinal));

        blobs.Delete(id);
        blobs.Delete(id + ".1");
        Assert.False(blobs.Contains(id));
        backend.Store.DeleteBucket("blobs");
        Assert.False(blobs.Contains(id));
        Assert.Empty(blobs.List());
        blobs.Delete(id);
        var again = blobs.Put(Bytes("after the bucket was lost"));
        Assert.Equal(Bytes("after the bucket was lost"), blobs.Get(again, null));

        blobs.Dispose();
        blobs.Dispose();
        Assert.Equal(1, closed);
    }

    [Fact]
    public void ABlobBucketCatalogPassesTheConformanceSuite()
    {
        using var backend = new TemporaryCatalog();
        using var blobs = new ObjectStoreBlobStore(backend.Store, "blobs");
        using var catalog = new TemporaryCatalog(blobs);
        Run(catalog.Store);
    }
}
