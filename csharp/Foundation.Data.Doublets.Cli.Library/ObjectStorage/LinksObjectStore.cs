using Platform.Data;
using Platform.Data.Doublets;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// Buckets, objects and uploads as links of a links network, their bytes in an <see cref="IBlobStore"/>.
/// </summary>
/// <remarks>
/// Every entity is a named point, every fact a link from it:
/// <code>
/// (s3:buckets: s3:buckets s3:buckets)            the root
/// (s3:buckets s3:bucket:photos)                  a bucket of the root
/// (s3:bucket:photos s3:object:photos/cat.jpg)    an object of the bucket
/// (s3:object:photos/cat.jpg s3:d:etag=...&amp;...)   its metadata, a descriptor
/// (s3:d:etag=...&amp;... s3:blob:&lt;sha256&gt;)           a blob of its bytes
/// (s3:bucket:photos s3:upload:photos/&lt;id&gt;)       a multipart upload
/// </code>
/// A descriptor is a point named by the metadata it holds, so equal metadata is one link and a blob is one link
/// however many objects share it. A request writes its blobs first (idempotent: they are addressed by content), then
/// changes the links inside an undo log, and is committed when the links are saved; a failure undoes the links, and
/// blobs no link names are collected.
/// </remarks>
public sealed class LinksObjectStore : IObjectStore
{
    public const string RootName = "s3:buckets";
    public const string BucketPrefix = "s3:bucket:";
    public const string ObjectPrefix = "s3:object:";
    public const string UploadPrefix = "s3:upload:";
    public const string DescriptorPrefix = "s3:d:";
    public const string BlobPrefix = "s3:blob:";

    private readonly UndoableLinksDecorator<uint> _links;
    private readonly Action? _save;

    /// <summary>Blobs whose last link went away in the running request.</summary>
    private readonly SortedSet<string> _released = new(StringComparer.Ordinal);

    /// <param name="links">The links network the catalog lives in.</param>
    /// <param name="blobs">Where the bytes live.</param>
    /// <param name="save">Makes the links of a request durable (called before it commits), if anything needs to.</param>
    public LinksObjectStore(INamedTypesLinks<uint> links, IBlobStore blobs, Action? save = null)
    {
        ArgumentNullException.ThrowIfNull(links);
        ArgumentNullException.ThrowIfNull(blobs);
        Links = links;
        _links = new UndoableLinksDecorator<uint>(links);
        Blobs = blobs;
        _save = save;
    }

    public INamedTypesLinks<uint> Links { get; }

    public IBlobStore Blobs { get; }

    /// <summary>The smallest part but the last of a multipart upload (5 MiB in S3).</summary>
    public long MinPartSize { get; init; } = ObjectStoreRules.MinPartSize;

    /// <summary>
    /// Deletes the blobs no link names: what a crash between writing a blob and committing its links leaves.
    /// Returns how many went.
    /// </summary>
    public int CollectGarbage()
    {
        var collected = 0;
        foreach (var id in Blobs.List())
        {
            if (Named(BlobPrefix + id) is null)
            {
                Blobs.Delete(id);
                collected++;
            }
        }
        return collected;
    }

    private uint? Named(string name)
    {
        var id = _links.GetByName(name);
        return id != 0 && _links.Exists(id) ? id : null;
    }

    private string? NameOf(uint id) => _links.GetName(id);

    private uint Point(string name)
    {
        if (Named(name) is { } known)
        {
            return known;
        }
        var id = _links.Create();
        _links.Update(id, id, id);
        _links.SetName(id, name);
        return id;
    }

    private void Connect(uint source, uint target)
    {
        if (_links.SearchOrDefault(source, target) == 0)
        {
            var id = _links.Create();
            _links.Update(id, source, target);
        }
    }

    private void Disconnect(uint source, uint target)
    {
        var edge = _links.SearchOrDefault(source, target);
        if (edge != 0 && (edge != source || source != target))
        {
            _links.Delete(edge);
        }
    }

    private List<(uint Index, uint Source, uint Target)> Query(uint source, uint target)
    {
        var constants = _links.Constants;
        var found = new List<(uint, uint, uint)>();
        _links.Each(new Link<uint>(constants.Any, source, target), link =>
        {
            found.Add((link![constants.IndexPart], link[constants.SourcePart], link[constants.TargetPart]));
            return constants.Continue;
        });
        return found;
    }

    /// <summary>The ends of the links from <paramref name="source"/>, but the point itself.</summary>
    private IEnumerable<uint> Targets(uint source) =>
        Query(source, _links.Constants.Any).Where(link => link.Index != source).Select(link => link.Target);

    private bool Used(uint target) =>
        Query(_links.Constants.Any, target).Any(link => link.Index != target);

    /// <summary>The named targets of <paramref name="source"/> whose names start with <paramref name="prefix"/>.</summary>
    private List<(uint Point, string Suffix)> NamedTargets(uint source, string prefix)
    {
        var found = new List<(uint, string)>();
        foreach (var target in Targets(source))
        {
            if (NameOf(target) is { } name && name.StartsWith(prefix, StringComparison.Ordinal))
            {
                found.Add((target, name[prefix.Length..]));
            }
        }
        return found;
    }

    private List<(uint Point, Descriptor Descriptor)> Descriptors(uint entity) =>
        NamedTargets(entity, DescriptorPrefix).Select(pair => (pair.Point, Descriptor.Decode(pair.Suffix))).ToList();

    private Descriptor? DescriptorOf(uint entity, string kind) =>
        Descriptors(entity).Select(pair => pair.Descriptor).FirstOrDefault(descriptor => descriptor.Get("kind") == kind);

    private void Attach(uint entity, Descriptor descriptor)
    {
        var point = Point(DescriptorPrefix + descriptor.Encode());
        Connect(entity, point);
        foreach (var part in descriptor.Parts())
        {
            var blob = Point(BlobPrefix + part.Blob);
            Connect(point, blob);
            _released.Remove(part.Blob);
        }
    }

    private void DeletePoint(uint point)
    {
        _links.RemoveName(point);
        _links.Delete(point);
    }

    private void Detach(uint entity, uint point)
    {
        Disconnect(entity, point);
        if (Used(point))
        {
            return;
        }
        foreach (var (blob, id) in NamedTargets(point, BlobPrefix))
        {
            Disconnect(point, blob);
            if (!Used(blob))
            {
                DeletePoint(blob);
                _released.Add(id);
            }
        }
        DeletePoint(point);
    }

    /// <summary>Deletes an entity point with its descriptors and its link from <paramref name="owner"/>.</summary>
    private void RemoveEntity(uint owner, uint entity)
    {
        foreach (var (point, _) in Descriptors(entity))
        {
            Detach(entity, point);
        }
        Disconnect(owner, entity);
        DeletePoint(entity);
    }

    /// <summary>
    /// Runs <paramref name="body"/> as one request: links undone on failure, saved on success, and the blobs it left
    /// unnamed deleted after the commit.
    /// </summary>
    private void Transaction(IReadOnlyList<string> written, Action body)
    {
        _released.Clear();
        _links.Begin();
        try
        {
            body();
            _save?.Invoke();
        }
        catch
        {
            _links.Rollback();
            _released.Clear();
            foreach (var id in written)
            {
                if (Named(BlobPrefix + id) is null)
                {
                    Blobs.Delete(id);
                }
            }
            throw;
        }
        _links.Commit();
        var released = _released.ToList();
        _released.Clear();
        foreach (var id in released)
        {
            Blobs.Delete(id);
        }
    }

    private uint Root() => Point(RootName);

    private uint Bucket(string bucket) => Named(BucketPrefix + bucket) ?? throw S3Error.NoSuchBucket();

    private uint? Object(string bucket, string key) => Named($"{ObjectPrefix}{bucket}/{key}");

    private ObjectInfo ObjectInfoOf(uint point, string key) =>
        DescriptorOf(point, "object")?.ToObject(key) ?? throw S3Error.Internal("an object has no metadata");

    private ObjectInfo? Current(string bucket, string key)
    {
        Bucket(bucket);
        return Object(bucket, key) is { } point ? ObjectInfoOf(point, key) : null;
    }

    /// <summary>Makes <paramref name="info"/> the version of bucket/key, inside a transaction.</summary>
    private void StoreVersion(string bucket, ObjectInfo info)
    {
        var owner = Bucket(bucket);
        var point = Point($"{ObjectPrefix}{bucket}/{info.Key}");
        Connect(owner, point);
        var previous = Descriptors(point);
        var descriptor = Descriptor.OfObject(info);
        Attach(point, descriptor);
        var current = DescriptorPrefix + descriptor.Encode();
        foreach (var (old, _) in previous)
        {
            if (NameOf(old) != current)
            {
                Detach(point, old);
            }
        }
    }

    private (uint Point, Descriptor Descriptor) Upload(string bucket, string key, string uploadId)
    {
        Bucket(bucket);
        if (Named($"{UploadPrefix}{bucket}/{uploadId}") is not { } upload)
        {
            throw S3Error.NoSuchUpload();
        }
        return DescriptorOf(upload, "upload") is { } descriptor && descriptor.Get("key") == key
            ? (upload, descriptor)
            : throw S3Error.NoSuchUpload();
    }

    private List<(uint Point, Descriptor Descriptor)> PartsOf(uint upload) =>
        Descriptors(upload)
            .Where(pair => pair.Descriptor.Get("kind") == "part")
            .OrderBy(pair => pair.Descriptor.Number("part"))
            .ToList();

    private byte[] ReadParts(IReadOnlyList<ObjectPart> parts, (long Start, long End)? range)
    {
        var total = parts.Sum(part => part.Size);
        var (start, end) = range ?? (0, total);
        using var data = new MemoryStream((int)Math.Max(0, end - start));
        foreach (var (index, from, to) in ObjectStoreRules.PartRanges(parts, start, end))
        {
            var whole = from == 0 && to == parts[index].Size;
            data.Write(Blobs.Get(parts[index].Blob, whole ? null : (from, to)));
        }
        return data.ToArray();
    }

    public IReadOnlyList<BucketInfo> ListBuckets()
    {
        if (Named(RootName) is not { } root)
        {
            return [];
        }
        return NamedTargets(root, BucketPrefix)
            .Select(pair => new BucketInfo(pair.Suffix, DescriptorOf(pair.Point, "bucket")?.Number("created") ?? 0))
            .OrderBy(bucket => bucket.Name, StringComparer.Ordinal)
            .ToList();
    }

    public void CreateBucket(string bucket)
    {
        ObjectStoreRules.ValidateBucketName(bucket);
        if (Named(BucketPrefix + bucket) is not null)
        {
            throw S3Error.BucketExists();
        }
        Transaction([], () =>
        {
            var root = Root();
            var point = Point(BucketPrefix + bucket);
            Connect(root, point);
            Attach(point, new Descriptor().With("kind", "bucket").With("created", ObjectStoreRules.NowMillis()));
        });
    }

    public void DeleteBucket(string bucket)
    {
        var point = Bucket(bucket);
        if (NamedTargets(point, ObjectPrefix).Count > 0 || NamedTargets(point, UploadPrefix).Count > 0)
        {
            throw S3Error.BucketNotEmpty();
        }
        Transaction([], () => RemoveEntity(Root(), point));
    }

    public BucketInfo HeadBucket(string bucket)
    {
        var point = Bucket(bucket);
        return new BucketInfo(bucket, DescriptorOf(point, "bucket")?.Number("created") ?? 0);
    }

    public ObjectInfo PutObject(string bucket, string key, ReadOnlyMemory<byte> data, ObjectMeta meta, WriteCondition condition)
    {
        ArgumentNullException.ThrowIfNull(meta);
        ArgumentNullException.ThrowIfNull(condition);
        ObjectStoreRules.ValidateKey(key);
        condition.Check(Current(bucket, key));
        var blob = Blobs.Put(data.Span);
        var info = new ObjectInfo
        {
            Key = key,
            Size = data.Length,
            Etag = Digest.Md5Hex(data.Span),
            LastModified = ObjectStoreRules.NowMillis(),
            Meta = meta.Normalized(),
            Parts = [new ObjectPart(blob, data.Length)],
        };
        Transaction([blob], () => StoreVersion(bucket, info));
        return info;
    }

    public ObjectInfo HeadObject(string bucket, string key) => Current(bucket, key) ?? throw S3Error.NoSuchKey();

    /// <summary>Copies by reference: the new version names the source's blobs and keeps its ETag.</summary>
    public ObjectInfo CopyObject(string sourceBucket, string sourceKey, string bucket, string key, ObjectMeta meta)
    {
        ArgumentNullException.ThrowIfNull(meta);
        ObjectStoreRules.ValidateKey(key);
        var source = HeadObject(sourceBucket, sourceKey);
        Bucket(bucket);
        var info = source with { Key = key, LastModified = ObjectStoreRules.NowMillis(), Meta = meta.Normalized() };
        Transaction([], () => StoreVersion(bucket, info));
        return info;
    }

    /// <summary>Background work of the blob store (an erasure scrub).</summary>
    public void Maintain() => Blobs.Maintain();

    public (ObjectInfo Info, byte[] Data) ReadObject(string bucket, string key, (long Start, long End)? range)
    {
        var info = HeadObject(bucket, key);
        return (info, ReadParts(info.Parts, range));
    }

    public void DeleteObject(string bucket, string key)
    {
        var owner = Bucket(bucket);
        if (Object(bucket, key) is { } point)
        {
            Transaction([], () => RemoveEntity(owner, point));
        }
    }

    public IReadOnlyList<ObjectInfo> ListObjects(string bucket, string prefix)
    {
        ArgumentNullException.ThrowIfNull(prefix);
        var owner = Bucket(bucket);
        return NamedTargets(owner, $"{ObjectPrefix}{bucket}/{prefix}")
            .Select(pair => ObjectInfoOf(pair.Point, prefix + pair.Suffix))
            .OrderBy(info => info.Key, StringComparer.Ordinal)
            .ToList();
    }

    public string CreateUpload(string bucket, string key, ObjectMeta meta)
    {
        ArgumentNullException.ThrowIfNull(meta);
        ObjectStoreRules.ValidateKey(key);
        var owner = Bucket(bucket);
        var id = ObjectStoreRules.NewId();
        var descriptor = new Descriptor()
            .With("kind", "upload")
            .With("key", key)
            .With("initiated", ObjectStoreRules.NowMillis())
            .WithMeta(meta.Normalized());
        Transaction([], () =>
        {
            var upload = Point($"{UploadPrefix}{bucket}/{id}");
            Connect(owner, upload);
            Attach(upload, descriptor);
        });
        return id;
    }

    public string UploadPart(string bucket, string key, string uploadId, int number, ReadOnlyMemory<byte> data)
    {
        if (number is < 1 or > 10_000)
        {
            throw S3Error.InvalidArgument("Part number must be an integer between 1 and 10000, inclusive.");
        }
        var (upload, _) = Upload(bucket, key, uploadId);
        var blob = Blobs.Put(data.Span);
        var etag = Digest.Md5Hex(data.Span);
        var descriptor = new Descriptor()
            .With("kind", "part")
            .With("part", number)
            .With("etag", etag)
            .With("size", data.Length)
            .With("modified", ObjectStoreRules.NowMillis())
            .WithParts([new ObjectPart(blob, data.Length)]);
        Transaction([blob], () =>
        {
            foreach (var (point, part) in PartsOf(upload))
            {
                if (part.Number("part") == number)
                {
                    Detach(upload, point);
                }
            }
            Attach(upload, descriptor);
        });
        return etag;
    }

    public IReadOnlyList<PartInfo> ListParts(string bucket, string key, string uploadId)
    {
        var (upload, _) = Upload(bucket, key, uploadId);
        return PartsOf(upload)
            .Select(pair => new PartInfo(
                (int)pair.Descriptor.Number("part"),
                pair.Descriptor.Get("etag") ?? "",
                pair.Descriptor.Number("size"),
                pair.Descriptor.Number("modified")))
            .ToList();
    }

    public byte[] ReadPart(string bucket, string key, string uploadId, int number)
    {
        var (upload, _) = Upload(bucket, key, uploadId);
        var part = PartsOf(upload).Select(pair => pair.Descriptor).FirstOrDefault(part => part.Number("part") == number)
            ?? throw S3Error.InvalidPart("The part was not uploaded.");
        return ReadParts(part.Parts(), null);
    }

    public ObjectInfo CompleteUpload(string bucket, string key, string uploadId, IReadOnlyList<(int Number, string Etag)> parts)
    {
        ArgumentNullException.ThrowIfNull(parts);
        var (upload, descriptor) = Upload(bucket, key, uploadId);
        var uploaded = PartsOf(upload)
            .Select(pair => new PartInfo(
                (int)pair.Descriptor.Number("part"),
                pair.Descriptor.Get("etag") ?? "",
                pair.Descriptor.Number("size"),
                0))
            .ToList();
        ObjectStoreRules.CheckParts(parts, uploaded, MinPartSize);
        var layout = new List<ObjectPart>();
        var etags = new List<string>();
        foreach (var (number, _) in parts)
        {
            var part = PartsOf(upload).Select(pair => pair.Descriptor).First(part => part.Number("part") == number);
            etags.Add(part.Get("etag") ?? "");
            layout.AddRange(part.Parts());
        }
        var info = new ObjectInfo
        {
            Key = key,
            Size = layout.Sum(part => part.Size),
            Etag = ObjectStoreRules.MultipartEtag(etags),
            LastModified = ObjectStoreRules.NowMillis(),
            Meta = descriptor.Meta(),
            Parts = layout,
        };
        var owner = Bucket(bucket);
        Transaction([], () =>
        {
            StoreVersion(bucket, info);
            RemoveEntity(owner, upload);
        });
        return info;
    }

    public void AbortUpload(string bucket, string key, string uploadId)
    {
        var (upload, _) = Upload(bucket, key, uploadId);
        var owner = Bucket(bucket);
        Transaction([], () => RemoveEntity(owner, upload));
    }

    public IReadOnlyList<UploadInfo> ListUploads(string bucket)
    {
        var owner = Bucket(bucket);
        var uploads = new List<UploadInfo>();
        foreach (var (point, rest) in NamedTargets(owner, $"{UploadPrefix}{bucket}/"))
        {
            if (DescriptorOf(point, "upload") is { } descriptor)
            {
                uploads.Add(new UploadInfo(descriptor.Get("key") ?? "", rest, descriptor.Number("initiated")));
            }
        }
        return uploads
            .OrderBy(upload => upload.Key, StringComparer.Ordinal)
            .ThenBy(upload => upload.Initiated)
            .ToList();
    }
}
