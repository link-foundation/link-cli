using System.Text;
using Foundation.Data.Doublets.Cli.ObjectStorage;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>A links catalog of objects in a temporary directory (issue #216).</summary>
public sealed class TemporaryCatalog : IDisposable
{
    private readonly NamedTypesDecorator<uint> _links;

    public TemporaryCatalog(IBlobStore? blobs = null)
    {
        Directory = Path.Combine(Path.GetTempPath(), "clink-s3-" + Guid.NewGuid().ToString("N"));
        System.IO.Directory.CreateDirectory(Directory);
        _links = new NamedTypesDecorator<uint>(Path.Combine(Directory, "s3.links"));
        Store = new LinksObjectStore(_links, blobs ?? new MemoryBlobStore()) { MinPartSize = 3 };
    }

    public string Directory { get; }

    /// <summary>A catalog whose parts may be as small as 3 bytes, so multipart rules are cheap to test.</summary>
    public LinksObjectStore Store { get; }

    public void Dispose()
    {
        _links.Dispose();
        try
        {
            System.IO.Directory.Delete(Directory, recursive: true);
        }
        catch (IOException)
        {
            // A file still mapped on some platforms; the temporary directory is cleaned later.
        }
    }
}

/// <summary>What every <see cref="IObjectStore"/> must do, whatever it is built of.</summary>
public static class ObjectStoreConformance
{
    public static byte[] Bytes(string text) => Encoding.UTF8.GetBytes(text);

    public static ObjectMeta Meta(string contentType) => new()
    {
        ContentType = contentType,
        User = [("owner", "deep")],
        Headers = [("cache-control", "no-cache")],
    };

    public static S3Error Fails(Action action) => Assert.Throws<S3Error>(action);

    public static S3Error Fails<T>(Func<T> action) => Assert.Throws<S3Error>(() => action());

    public static List<string> Keys(IObjectStore store, string bucket, string prefix = "") =>
        [.. store.ListObjects(bucket, prefix).Select(info => info.Key)];

    public static void Run(IObjectStore store)
    {
        Assert.Empty(store.ListBuckets());
        Assert.Equal(400, Fails(() => store.CreateBucket("Bad_Name")).Status);
        store.CreateBucket("photos");
        Assert.Equal(409, Fails(() => store.CreateBucket("photos")).Status);
        Assert.Equal("photos", store.HeadBucket("photos").Name);
        Assert.Equal("NoSuchBucket", Fails(() => store.HeadBucket("absent")).Code);

        var info = store.PutObject("photos", "cats/tom.txt", Bytes("meow"), Meta("text/plain"), WriteCondition.IfAbsent);
        Assert.Equal(Digest.Md5Hex(Bytes("meow")), info.Etag);
        Assert.Equal(412, Fails(() => store.PutObject("photos", "cats/tom.txt", Bytes("x"), new ObjectMeta(), WriteCondition.IfAbsent)).Status);
        Assert.Equal(412, Fails(() => store.PutObject("photos", "cats/tom.txt", Bytes("x"), new ObjectMeta(), WriteCondition.IfMatch("\"0000\""))).Status);
        Assert.Equal("NoSuchKey", Fails(() => store.PutObject("photos", "dogs/rex", Bytes("x"), new ObjectMeta(), WriteCondition.IfMatch(info.Etag))).Code);
        store.PutObject("photos", "cats/tom.txt", Bytes("meow meow"), Meta("text/plain"), WriteCondition.IfMatch(info.Etag));
        store.PutObject("photos", "dogs/rex", Bytes("woof"), new ObjectMeta(), WriteCondition.Always);
        store.PutObject("photos", "empty", Array.Empty<byte>(), new ObjectMeta(), WriteCondition.Always);

        var (head, data) = store.ReadObject("photos", "cats/tom.txt", null);
        Assert.Equal(Bytes("meow meow"), data);
        Assert.Equal(Meta("text/plain"), head.Meta);
        Assert.Equal(Bytes("meow"), store.ReadObject("photos", "cats/tom.txt", (5, 9)).Data);
        Assert.Empty(store.ReadObject("photos", "empty", null).Data);
        Assert.Equal("NoSuchKey", Fails(() => store.HeadObject("photos", "nope")).Code);
        Assert.Equal(["cats/tom.txt", "dogs/rex", "empty"], Keys(store, "photos"));
        Assert.Equal(["cats/tom.txt"], Keys(store, "photos", "cats/"));

        var id = store.CreateUpload("photos", "video", Meta("video/mp4"));
        var first = store.UploadPart("photos", "video", id, 1, Bytes("abc"));
        store.UploadPart("photos", "video", id, 2, Bytes("zz"));
        var second = store.UploadPart("photos", "video", id, 2, Bytes("de"));
        Assert.Equal(2, store.ListParts("photos", "video", id).Count);
        Assert.Equal(id, store.ListUploads("photos")[0].UploadId);
        Assert.Equal("NoSuchUpload", Fails(() => store.UploadPart("photos", "video", "nope", 1, Bytes("x"))).Code);
        Assert.Equal("InvalidPartOrder", Fails(() => store.CompleteUpload("photos", "video", id, [(2, second), (1, first)])).Code);
        Assert.Equal("InvalidPart", Fails(() => store.CompleteUpload("photos", "video", id, [(1, "beef")])).Code);
        Assert.Equal("InvalidPart", Fails(() => store.CompleteUpload("photos", "video", id, [(1, first), (3, "x")])).Code);
        Assert.Equal("EntityTooSmall", Fails(() => store.CompleteUpload("photos", "video", id, [(2, second), (3, "x")])).Code);
        var done = store.CompleteUpload("photos", "video", id, [(1, first), (2, second)]);
        Assert.Equal(ObjectStoreRules.MultipartEtag([first, second]), done.Etag);
        Assert.Equal(5, done.Size);
        Assert.Equal(Bytes("cd"), store.ReadObject("photos", "video", (2, 4)).Data);
        Assert.Equal("video/mp4", store.ReadObject("photos", "video", null).Info.Meta.ContentType);
        Assert.Empty(store.ListUploads("photos"));

        var tiny = store.CreateUpload("photos", "tiny", new ObjectMeta());
        var a = store.UploadPart("photos", "tiny", tiny, 1, Bytes("a"));
        var b = store.UploadPart("photos", "tiny", tiny, 2, Bytes("b"));
        Assert.Equal("EntityTooSmall", Fails(() => store.CompleteUpload("photos", "tiny", tiny, [(1, a), (2, b)])).Code);
        Assert.Equal("BucketNotEmpty", Fails(() => store.DeleteBucket("photos")).Code);
        store.AbortUpload("photos", "tiny", tiny);
        Assert.Equal("NoSuchUpload", Fails(() => store.AbortUpload("photos", "tiny", tiny)).Code);

        foreach (var key in Keys(store, "photos"))
        {
            store.DeleteObject("photos", key);
        }
        store.DeleteObject("photos", "never-was");
        store.DeleteBucket("photos");
        Assert.Empty(store.ListBuckets());
        store.Maintain();
    }
}

public class ObjectStorageConformanceTests
{
    [Fact]
    public void TheLinksCatalogConforms()
    {
        using var catalog = new TemporaryCatalog();
        ObjectStoreConformance.Run(catalog.Store);
        Assert.Equal(0, catalog.Store.CollectGarbage());
        Assert.Empty(catalog.Store.Blobs.List());
    }

    [Fact]
    public void TheLinksCatalogWithADirectoryOfFilesConformsAndPersists()
    {
        var directory = Path.Combine(Path.GetTempPath(), "clink-s3-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        try
        {
            var database = Path.Combine(directory, "s3.links");
            var objects = Path.Combine(directory, "objects");
            using (var links = new NamedTypesDecorator<uint>(database))
            {
                var store = new LinksObjectStore(links, DirectoryBlobStore.Open(objects), links.Flush) { MinPartSize = 3 };
                ObjectStoreConformance.Run(store);
                Assert.Empty(Directory.GetFiles(objects, "*", SearchOption.AllDirectories));
                store.CreateBucket("kept");
                store.PutObject("kept", "a", ObjectStoreConformance.Bytes("persisted"), ObjectStoreConformance.Meta("text/plain"), WriteCondition.Always);
            }
            using (var links = new NamedTypesDecorator<uint>(database))
            {
                var store = new LinksObjectStore(links, DirectoryBlobStore.Open(objects));
                var (info, data) = store.ReadObject("kept", "a", null);
                Assert.Equal(ObjectStoreConformance.Bytes("persisted"), data);
                Assert.Equal(ObjectStoreConformance.Meta("text/plain"), info.Meta);
                Assert.Single(store.Blobs.List());
            }
        }
        finally
        {
            Directory.Delete(directory, recursive: true);
        }
    }

    [Fact]
    public void TheCatalogIsLinksNamedAfterBucketsObjectsAndBlobs()
    {
        using var catalog = new TemporaryCatalog();
        var store = catalog.Store;
        store.CreateBucket("named");
        store.PutObject("named", "k", ObjectStoreConformance.Bytes("v"), new ObjectMeta(), WriteCondition.Always);
        var names = store.Links.CaptureNames().Values.ToList();
        Assert.Contains(LinksObjectStore.RootName, names);
        Assert.Contains(names, name => name.StartsWith(LinksObjectStore.BucketPrefix + "named", StringComparison.Ordinal));
        Assert.Contains(names, name => name.StartsWith(LinksObjectStore.ObjectPrefix, StringComparison.Ordinal));
        Assert.Contains(names, name => name.StartsWith(LinksObjectStore.BlobPrefix, StringComparison.Ordinal));
    }

    [Fact]
    public void BlobStoresAddressBytesByTheirSha256()
    {
        var memory = new MemoryBlobStore();
        var id = memory.Put(ObjectStoreConformance.Bytes("0123456789"));
        Assert.Equal(Digest.Sha256Hex(ObjectStoreConformance.Bytes("0123456789")), id);
        Assert.Equal(id, memory.Put(ObjectStoreConformance.Bytes("0123456789")));
        Assert.Equal(ObjectStoreConformance.Bytes("234"), memory.Get(id, (2, 5)));
        Assert.True(memory.Contains(id));
        memory.Delete(id);
        Assert.False(memory.Contains(id));

        var root = Path.Combine(Path.GetTempPath(), "clink-blobs-" + Guid.NewGuid().ToString("N"));
        try
        {
            var files = DirectoryBlobStore.Open(root, sync: false);
            var stored = files.Put(ObjectStoreConformance.Bytes("on disk"));
            Assert.Equal(id.Length, stored.Length);
            Assert.Equal(ObjectStoreConformance.Bytes("disk"), files.Get(stored, (3, 7)));
            Assert.Equal([stored], files.List());
            Assert.False(files.Contains("../../etc/passwd"));
            files.Delete(stored);
            Assert.Empty(files.List());
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }
}
