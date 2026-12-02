namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// Blobs as the objects of one bucket of any object store (features specification, section 6): an LFS volume
/// behind the sidecar (<c>--s3-blobs lfs:IMAGE</c>), another S3 endpoint (an <c>s3:</c> erasure shard) or RAM. The
/// object <c>&lt;id&gt;</c> holds the blob <c>&lt;id&gt;</c>. The bucket is created on first use, and again when it
/// disappears (a shard server restarted empty).
/// </summary>
public sealed class ObjectStoreBlobStore : IBlobStore, IDisposable
{
    private bool _ready;

    public ObjectStoreBlobStore(IObjectStore store, string bucket)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(bucket);
        (Store, Bucket) = (store, bucket);
    }

    public IObjectStore Store { get; }

    public string Bucket { get; }

    /// <summary>Run once when this blob store is disposed (stopping an LFS sidecar).</summary>
    public Action? OnDispose { get; set; }

    private static bool Is(S3Error error, string code) => error.Code == code;

    private void CreateBucket()
    {
        try
        {
            Store.CreateBucket(Bucket);
        }
        catch (S3Error error) when (Is(error, "BucketAlreadyOwnedByYou") || Is(error, "BucketAlreadyExists"))
        {
            // Already there.
        }
        _ready = true;
    }

    private void PutObject(string id, ReadOnlySpan<byte> data) =>
        Store.PutObject(Bucket, id, data.ToArray(), new ObjectMeta { ContentType = "application/octet-stream" }, WriteCondition.Always);

    public string Put(ReadOnlySpan<byte> data)
    {
        var id = Digest.Sha256Hex(data);
        PutAt(id, data);
        return id;
    }

    public void PutAt(string id, ReadOnlySpan<byte> data)
    {
        BlobIds.Check(id);
        if (!_ready)
        {
            CreateBucket();
        }
        try
        {
            PutObject(id, data);
        }
        catch (S3Error error) when (Is(error, "NoSuchBucket"))
        {
            CreateBucket();
            PutObject(id, data);
        }
    }

    public byte[] Get(string id, (long Start, long End)? range)
    {
        if (range is var (start, end))
        {
            end = Math.Min(end, Store.HeadObject(Bucket, id).Size);
            if (start >= end)
            {
                return [];
            }
            range = (start, end);
        }
        return Store.ReadObject(Bucket, id, range).Data;
    }

    public bool Contains(string id)
    {
        try
        {
            Store.HeadObject(Bucket, id);
            return true;
        }
        catch (S3Error error) when (Is(error, "NoSuchKey") || Is(error, "NoSuchBucket"))
        {
            return false;
        }
    }

    public void Delete(string id)
    {
        try
        {
            Store.DeleteObject(Bucket, id);
        }
        catch (S3Error error) when (Is(error, "NoSuchBucket"))
        {
            // No bucket, no blob.
        }
    }

    public IReadOnlyList<string> List()
    {
        try
        {
            return [.. Store.ListObjects(Bucket, "").Select(info => info.Key)];
        }
        catch (S3Error error) when (Is(error, "NoSuchBucket"))
        {
            return [];
        }
    }

    public void Maintain() => Store.Maintain();

    public void Dispose()
    {
        var close = OnDispose;
        OnDispose = null;
        close?.Invoke();
    }
}
