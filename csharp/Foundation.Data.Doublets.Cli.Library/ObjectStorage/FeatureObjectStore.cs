using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>The versioning state of a bucket.</summary>
public enum VersioningState
{
    Unversioned,
    Enabled,
    Suspended,
}

/// <summary>
/// Versioning, object tags, bucket configuration and lifecycle over any store (features specification, section
/// 2). Everything is kept in ordinary objects: hidden <c>.clink/</c> keys and reserved <c>clink-*</c> metadata, so
/// every backend and every replica keeps it. Keys under <c>.clink/</c> pass straight through.
/// </summary>
public sealed partial class FeatureObjectStore : IObjectStore
{
    /// <summary>The canonical stored versioning document of <paramref name="status"/>.</summary>
    public static string VersioningDocument(string status) =>
        $"<VersioningConfiguration xmlns=\"{S3Xml.Namespace}\"><Status>{status}</Status></VersioningConfiguration>";

    /// <summary>The bucket configuration documents, by sub-resource.</summary>
    public static IReadOnlyList<string> ConfigNames { get; } = ["versioning", "policy", "cors", "lifecycle", "tagging"];

    private long _lastVersionMillis;

    public FeatureObjectStore(IObjectStore inner)
    {
        ArgumentNullException.ThrowIfNull(inner);
        Inner = inner;
    }

    /// <summary>The store below.</summary>
    public IObjectStore Inner { get; }

    /// <summary>The least time between two lifecycle runs, in milliseconds.</summary>
    public long LifecycleEvery { get; init; } = 3_600_000;

    /// <summary>The length of a lifecycle "day", in milliseconds.</summary>
    public long LifecycleDay { get; init; } = 86_400_000;

    /// <summary>The clock, in milliseconds since the epoch.</summary>
    public Func<long> Clock { get; init; } = ObjectStoreRules.NowMillis;

    public long MinPartSize => Inner.MinPartSize;

    public IObjectStore? Raw() => Inner;

    public void Replicated(bool on) => Inner.Replicated(on);

    public Action? TakeCompletion() => Inner.TakeCompletion();

    public IReadOnlyList<BucketInfo> ListBuckets() => Inner.ListBuckets();

    public void CreateBucket(string bucket) => Inner.CreateBucket(bucket);

    public BucketInfo HeadBucket(string bucket) => Inner.HeadBucket(bucket);

    /// <summary>
    /// Fails with <c>BucketNotEmpty</c> while user objects, versions or uploads remain; otherwise deletes the
    /// remaining hidden entries (configuration, tombstones), then the bucket.
    /// </summary>
    public void DeleteBucket(string bucket)
    {
        var objects = Inner.ListObjects(bucket, "");
        if (objects.Any(item => !ClinkMeta.IsReserved(item.Key) || item.Key.StartsWith(ClinkMeta.VersionsPrefix, StringComparison.Ordinal))
            || Inner.ListUploads(bucket).Count > 0)
        {
            throw S3Error.BucketNotEmpty();
        }
        foreach (var item in objects)
        {
            Inner.DeleteObject(bucket, item.Key);
        }
        Inner.DeleteBucket(bucket);
    }

    public ObjectInfo PutObject(string bucket, string key, ReadOnlyMemory<byte> data, ObjectMeta meta, WriteCondition condition) =>
        Put(bucket, key, data, meta, condition).Info;

    /// <summary>
    /// The current object; in a versioned bucket whose latest version is a delete marker, the <c>NoSuchKey</c>
    /// carries <c>x-amz-delete-marker</c> and <c>x-amz-version-id</c>.
    /// </summary>
    public ObjectInfo HeadObject(string bucket, string key)
    {
        try
        {
            return Inner.HeadObject(bucket, key);
        }
        catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error) && !ClinkMeta.IsReserved(key))
        {
            if (VersionsOf(bucket, key) is [{ Marker: true } latest, ..])
            {
                error.WithHeader("x-amz-delete-marker", "true").WithHeader("x-amz-version-id", latest.VersionId);
            }
            throw;
        }
    }

    public (ObjectInfo Info, byte[] Data) ReadObject(string bucket, string key, (long Start, long End)? range) =>
        Inner.ReadObject(bucket, key, range);

    public void DeleteObject(string bucket, string key) => Delete(bucket, key, null);

    public IReadOnlyList<ObjectInfo> ListObjects(string bucket, string prefix) => Inner.ListObjects(bucket, prefix);

    public string CreateUpload(string bucket, string key, ObjectMeta meta) => Inner.CreateUpload(bucket, key, meta);

    public string UploadPart(string bucket, string key, string uploadId, int number, ReadOnlyMemory<byte> data) =>
        Inner.UploadPart(bucket, key, uploadId, number, data);

    public IReadOnlyList<PartInfo> ListParts(string bucket, string key, string uploadId) => Inner.ListParts(bucket, key, uploadId);

    public byte[] ReadPart(string bucket, string key, string uploadId, int number) => Inner.ReadPart(bucket, key, uploadId, number);

    public ObjectInfo CompleteUpload(string bucket, string key, string uploadId, IReadOnlyList<(int Number, string Etag)> parts) =>
        Complete(bucket, key, uploadId, parts).Info;

    public void AbortUpload(string bucket, string key, string uploadId) => Inner.AbortUpload(bucket, key, uploadId);

    public IReadOnlyList<UploadInfo> ListUploads(string bucket) => Inner.ListUploads(bucket);

    public ObjectInfo CopyObject(string sourceBucket, string sourceKey, string bucket, string key, ObjectMeta meta) =>
        Copy(sourceBucket, sourceKey, null, bucket, key, meta, WriteCondition.Always).Info;

    /// <summary>
    /// The lifecycle rules when they are due, then the inner store's maintenance (which forwards what the rules
    /// changed to the peers).
    /// </summary>
    public void Maintain()
    {
        RunLifecycleWhenDue();
        Inner.Maintain();
    }

    /// <summary>The object at <paramref name="key"/>, or null.</summary>
    private ObjectInfo? Find(string bucket, string key)
    {
        try
        {
            return Inner.HeadObject(bucket, key);
        }
        catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error))
        {
            return null;
        }
    }

    /// <summary>A bucket configuration document, or null when there is none.</summary>
    public string? GetConfig(string bucket, string name)
    {
        ArgumentNullException.ThrowIfNull(name);
        Inner.HeadBucket(bucket);
        try
        {
            var (_, data) = Inner.ReadObject(bucket, ClinkMeta.ConfigKey(name), null);
            return Encoding.UTF8.GetString(data);
        }
        catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error))
        {
            return null;
        }
    }

    /// <summary>Stores a bucket configuration document as given.</summary>
    public void PutConfig(string bucket, string name, string document, string contentType)
    {
        ArgumentNullException.ThrowIfNull(name);
        ArgumentNullException.ThrowIfNull(document);
        Inner.HeadBucket(bucket);
        Inner.PutObject(
            bucket,
            ClinkMeta.ConfigKey(name),
            Encoding.UTF8.GetBytes(document),
            new ObjectMeta { ContentType = contentType },
            WriteCondition.Always);
    }

    /// <summary>Removes a bucket configuration document; removing one that is not there succeeds.</summary>
    public void DeleteConfig(string bucket, string name)
    {
        ArgumentNullException.ThrowIfNull(name);
        Inner.HeadBucket(bucket);
        if (Find(bucket, ClinkMeta.ConfigKey(name)) is not null)
        {
            Inner.DeleteObject(bucket, ClinkMeta.ConfigKey(name));
        }
    }

    /// <summary>The versioning state of <paramref name="bucket"/>.</summary>
    public VersioningState Versioning(string bucket)
    {
        string? document;
        try
        {
            var (_, data) = Inner.ReadObject(bucket, ClinkMeta.ConfigKey("versioning"), null);
            document = Encoding.UTF8.GetString(data);
        }
        catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error))
        {
            return VersioningState.Unversioned;
        }
        try
        {
            return S3Xml.Parse(document).TextOf("Status")?.Trim() switch
            {
                "Enabled" => VersioningState.Enabled,
                "Suspended" => VersioningState.Suspended,
                _ => VersioningState.Unversioned,
            };
        }
        catch (S3Error)
        {
            return VersioningState.Unversioned;
        }
    }

    /// <summary>
    /// PutBucketVersioning: checks the document and stores its canonical form. A missing or invalid
    /// <c>Status</c> is <c>MalformedXML</c>; MFA delete is refused.
    /// </summary>
    public void PutVersioning(string bucket, string body)
    {
        var root = S3Xml.Parse(body);
        if (root.Name != "VersioningConfiguration")
        {
            throw S3Xml.Malformed();
        }
        if (root.TextOf("MfaDelete")?.Trim() == "Enabled")
        {
            throw S3Error.InvalidArgument("MFA delete is not supported.");
        }
        var status = root.TextOf("Status")?.Trim();
        if (status is not ("Enabled" or "Suspended"))
        {
            throw S3Xml.Malformed();
        }
        PutConfig(bucket, "versioning", VersioningDocument(status), "application/xml");
    }

    /// <summary>The stored versioning document, or the empty one.</summary>
    public string GetVersioning(string bucket) =>
        GetConfig(bucket, "versioning") ?? new XmlWriter("VersioningConfiguration").Finish();

    /// <summary>
    /// The tags of the current object or of version <paramref name="versionId"/>, and the version id to answer
    /// with (null in an unversioned bucket).
    /// </summary>
    public (List<(string Key, string Value)> Tags, string? VersionId) GetTags(string bucket, string key, string? versionId)
    {
        var (info, _) = versionId is null ? (HeadObject(bucket, key), key) : Locate(bucket, key, versionId);
        return (ObjectTags.Decode(ClinkMeta.Get(info.Meta, ClinkMeta.Tagging)), AnsweredVersion(bucket, info));
    }

    /// <summary>
    /// Replaces (or with null removes) the tags of the current object or of a version: the meta is rewritten with
    /// a copy to the same key, on the hidden entry and, when it is the current version, on the key itself.
    /// </summary>
    public string? SetTags(string bucket, string key, string? versionId, IReadOnlyList<(string Key, string Value)>? tags)
    {
        var (info, stored) = versionId is null ? (HeadObject(bucket, key), key) : Locate(bucket, key, versionId);
        var encoded = tags is { Count: > 0 } ? ObjectTags.Encode(tags) : null;
        var meta = ClinkMeta.With(Local(info.Meta), (ClinkMeta.Tagging, encoded));
        Inner.CopyObject(bucket, stored, bucket, stored, meta);
        if (ClinkMeta.Get(info.Meta, ClinkMeta.VersionId) is { } vid)
        {
            var other = stored == key ? ClinkMeta.VersionKey(key, vid) : key;
            if (Find(bucket, other) is { } twin && ClinkMeta.Get(twin.Meta, ClinkMeta.VersionId) == vid)
            {
                Inner.CopyObject(bucket, other, bucket, other, meta);
            }
        }
        return AnsweredVersion(bucket, info);
    }

    /// <summary>The <c>x-amz-version-id</c> to answer for an object: its version, or null when unversioned.</summary>
    public string? AnsweredVersion(string bucket, ObjectInfo info)
    {
        ArgumentNullException.ThrowIfNull(info);
        if (ClinkMeta.Get(info.Meta, ClinkMeta.VersionId) is { } vid)
        {
            return vid;
        }
        return Versioning(bucket) == VersioningState.Unversioned ? null : "null";
    }

    /// <summary>Metadata read from a stored entry, made fit to write again as a local write.</summary>
    private static ObjectMeta Local(ObjectMeta meta) => ClinkMeta.With(meta, (ClinkMeta.Origin, null));
}
