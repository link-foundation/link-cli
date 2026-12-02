using System.Globalization;
using System.Security.Cryptography;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>One version of a key: a data version or a delete marker.</summary>
public sealed record ObjectVersion
{
    /// <summary>The user key.</summary>
    public required string Key { get; init; }

    /// <summary>32 hex characters, or <c>null</c>.</summary>
    public required string VersionId { get; init; }

    /// <summary>Whether this version is a delete marker.</summary>
    public bool Marker { get; init; }

    /// <summary>The write time that orders the versions.</summary>
    public required long Modified { get; init; }

    /// <summary>The stored entry: the hidden version entry, or the key itself for a null version.</summary>
    public required ObjectInfo Info { get; init; }

    /// <summary>The key the entry is stored under.</summary>
    public required string StoredKey { get; init; }

    /// <summary>Whether this is the newest version of its key.</summary>
    public bool IsLatest { get; init; }

    /// <summary>Newest first: by modified time, then by version id.</summary>
    public static int NewestFirst(ObjectVersion a, ObjectVersion b)
    {
        ArgumentNullException.ThrowIfNull(a);
        ArgumentNullException.ThrowIfNull(b);
        var byTime = b.Modified.CompareTo(a.Modified);
        return byTime != 0 ? byTime : string.CompareOrdinal(b.VersionId, a.VersionId);
    }
}

public sealed partial class FeatureObjectStore
{
    /// <summary>The null version id.</summary>
    public const string NullVersion = "null";

    /// <summary>Whether <paramref name="versionId"/> is <c>null</c> or 32 lowercase hex characters.</summary>
    public static bool IsVersionId(string versionId) =>
        versionId == NullVersion
        || (versionId.Length == 32 && versionId.All(c => char.IsAsciiDigit(c) || c is >= 'a' and <= 'f'));

    private static S3Error NoSuchVersion() => new("NoSuchVersion", 404, "The specified version does not exist.");

    private static void CheckVersionId(string versionId)
    {
        if (!IsVersionId(versionId))
        {
            throw S3Error.InvalidArgument("Invalid version id specified");
        }
    }

    /// <summary>The write time encoded in a version id, or null for <c>null</c>.</summary>
    public static long? MillisOf(string versionId) =>
        versionId.Length == 32
        && long.TryParse(versionId.AsSpan(0, 16), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var millis)
            ? millis
            : null;

    /// <summary>A new version id, later than <paramref name="floor"/> and than every id this store made.</summary>
    private (string Id, long Millis) NewVersionId(long floor)
    {
        var millis = Math.Max(Math.Max(Clock(), _lastVersionMillis + 1), floor);
        _lastVersionMillis = millis;
        var id = millis.ToString("x16", CultureInfo.InvariantCulture) + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8));
        return (id, millis);
    }

    private static ObjectMeta VersionMeta(ObjectMeta meta, string key, string versionId, long modified) =>
        ClinkMeta.With(
            Local(meta),
            (ClinkMeta.VersionId, versionId),
            (ClinkMeta.Modified, modified.ToString(CultureInfo.InvariantCulture)),
            (ClinkMeta.Key, key),
            (ClinkMeta.DeleteMarker, null));

    /// <summary>
    /// Before a write in an <c>Enabled</c> bucket, keeps a current object without a version id (written before
    /// versioning) as the hidden null version.
    /// </summary>
    private void PreserveNull(string bucket, string key, ObjectInfo? current)
    {
        if (current is not null && ClinkMeta.Get(current.Meta, ClinkMeta.VersionId) is null)
        {
            var meta = VersionMeta(current.Meta, key, NullVersion, ClinkMeta.ModifiedOf(current));
            Inner.CopyObject(bucket, key, bucket, ClinkMeta.VersionKey(key, NullVersion), meta);
        }
    }

    /// <summary>The id and time of a new version after <paramref name="current"/>: fresh when enabled, null when suspended.</summary>
    private (string Id, long Millis) NextVersion(VersioningState state, ObjectInfo? current)
    {
        var floor = current is null ? 0 : ClinkMeta.ModifiedOf(current) + 1;
        if (state == VersioningState.Enabled)
        {
            return NewVersionId(floor);
        }
        var millis = Math.Max(Clock(), floor);
        return (NullVersion, millis);
    }

    /// <summary>A versioned write: the hidden entry by <paramref name="write"/>, then a copy of it at the key.</summary>
    private (ObjectInfo Info, string? VersionId) Versioned(
        string bucket,
        string key,
        ObjectMeta meta,
        WriteCondition condition,
        Action<string, ObjectMeta> write)
    {
        var state = Versioning(bucket);
        var current = Find(bucket, key);
        condition.Check(current);
        if (state == VersioningState.Enabled)
        {
            PreserveNull(bucket, key, current);
        }
        var (vid, millis) = NextVersion(state, current);
        var versionMeta = VersionMeta(meta, key, vid, millis);
        var hidden = ClinkMeta.VersionKey(key, vid);
        write(hidden, versionMeta);
        return (Inner.CopyObject(bucket, hidden, bucket, key, versionMeta), vid);
    }

    /// <summary>PutObject; in a versioned bucket it also answers the new version id.</summary>
    public (ObjectInfo Info, string? VersionId) Put(
        string bucket,
        string key,
        ReadOnlyMemory<byte> data,
        ObjectMeta meta,
        WriteCondition condition)
    {
        ArgumentNullException.ThrowIfNull(meta);
        ArgumentNullException.ThrowIfNull(condition);
        if (ClinkMeta.IsReserved(key) || Versioning(bucket) == VersioningState.Unversioned)
        {
            return (Inner.PutObject(bucket, key, data, meta, condition), null);
        }
        return Versioned(bucket, key, meta, condition, (hidden, versionMeta) =>
            Inner.PutObject(bucket, hidden, data, versionMeta, WriteCondition.Always));
    }

    /// <summary>CopyObject from the current source or from version <paramref name="sourceVersion"/>.</summary>
    public (ObjectInfo Info, string? VersionId) Copy(
        string sourceBucket,
        string sourceKey,
        string? sourceVersion,
        string bucket,
        string key,
        ObjectMeta meta,
        WriteCondition condition)
    {
        ArgumentNullException.ThrowIfNull(meta);
        ArgumentNullException.ThrowIfNull(condition);
        var stored = sourceVersion is null ? sourceKey : Locate(sourceBucket, sourceKey, sourceVersion).StoredKey;
        if (ClinkMeta.IsReserved(key) || Versioning(bucket) == VersioningState.Unversioned)
        {
            if (condition != WriteCondition.Always)
            {
                condition.Check(Find(bucket, key));
            }
            return (Inner.CopyObject(sourceBucket, stored, bucket, key, meta), null);
        }
        return Versioned(bucket, key, meta, condition, (hidden, versionMeta) =>
            Inner.CopyObject(sourceBucket, stored, bucket, hidden, versionMeta));
    }

    /// <summary>CompleteMultipartUpload; in a versioned bucket it completes into the key, then versions it.</summary>
    public (ObjectInfo Info, string? VersionId) Complete(
        string bucket,
        string key,
        string uploadId,
        IReadOnlyList<(int Number, string Etag)> parts)
    {
        var state = ClinkMeta.IsReserved(key) ? VersioningState.Unversioned : Versioning(bucket);
        if (state == VersioningState.Unversioned)
        {
            return (Inner.CompleteUpload(bucket, key, uploadId, parts), null);
        }
        var current = Find(bucket, key);
        if (state == VersioningState.Enabled)
        {
            Inner.ListParts(bucket, key, uploadId);
            PreserveNull(bucket, key, current);
        }
        var completed = Inner.CompleteUpload(bucket, key, uploadId, parts);
        var (vid, millis) = NextVersion(state, current);
        var versionMeta = VersionMeta(completed.Meta, key, vid, millis);
        var hidden = ClinkMeta.VersionKey(key, vid);
        Inner.CopyObject(bucket, key, bucket, hidden, versionMeta);
        return (Inner.CopyObject(bucket, hidden, bucket, key, versionMeta), vid);
    }

    /// <summary>
    /// DeleteObject. Without a version id, a versioned bucket gets a delete marker; with one, that version is
    /// removed for good and the key is recomputed. Answers the version id and whether it is a marker.
    /// </summary>
    public (string? VersionId, bool Marker) Delete(string bucket, string key, string? versionId)
    {
        if (ClinkMeta.IsReserved(key))
        {
            Inner.DeleteObject(bucket, key);
            return (null, false);
        }
        if (versionId is not null)
        {
            return DeleteVersion(bucket, key, versionId);
        }
        var state = Versioning(bucket);
        if (state == VersioningState.Unversioned)
        {
            Inner.DeleteObject(bucket, key);
            return (null, false);
        }
        var current = Find(bucket, key);
        if (state == VersioningState.Enabled)
        {
            PreserveNull(bucket, key, current);
        }
        var (vid, millis) = NextVersion(state, current);
        var marker = ClinkMeta.With(
            VersionMeta(new ObjectMeta { ContentType = "application/octet-stream" }, key, vid, millis),
            (ClinkMeta.DeleteMarker, "true"));
        Inner.PutObject(bucket, ClinkMeta.VersionKey(key, vid), ReadOnlyMemory<byte>.Empty, marker, WriteCondition.Always);
        if (current is not null)
        {
            Inner.DeleteObject(bucket, key);
        }
        return (vid, true);
    }

    private (string? VersionId, bool Marker) DeleteVersion(string bucket, string key, string versionId)
    {
        CheckVersionId(versionId);
        Inner.HeadBucket(bucket);
        var current = Find(bucket, key);
        var currentId = current is null ? null : ClinkMeta.Get(current.Meta, ClinkMeta.VersionId);
        var hidden = ClinkMeta.VersionKey(key, versionId);
        if (Find(bucket, hidden) is { } entry)
        {
            var marker = ClinkMeta.Get(entry.Meta, ClinkMeta.DeleteMarker) == "true";
            Inner.DeleteObject(bucket, hidden);
            if (current is null || currentId == versionId)
            {
                Recompute(bucket, key, current is not null);
            }
            return (versionId, marker);
        }
        if (versionId == NullVersion && current is not null && currentId is null)
        {
            Inner.DeleteObject(bucket, key);
            Recompute(bucket, key, false);
        }
        return (versionId, false);
    }

    /// <summary>
    /// Makes the key a copy of its newest version when that is a data version, and absent otherwise. With
    /// <paramref name="stale"/>, the key still holds a copy of a version that is gone.
    /// </summary>
    private void Recompute(string bucket, string key, bool stale)
    {
        var newest = VersionsOf(bucket, key).FirstOrDefault(version => !stale || version.StoredKey != key);
        if (newest is { Marker: false } && newest.StoredKey != key)
        {
            // A listing through an S3 client (the LFS sidecar, a peer) carries no metadata: read it before the copy.
            var meta = newest.Info.Meta.User.Count == 0 ? Inner.HeadObject(bucket, newest.StoredKey).Meta : newest.Info.Meta;
            Inner.CopyObject(bucket, newest.StoredKey, bucket, key, Local(meta));
        }
        else if ((newest is null || newest.Marker) && stale)
        {
            Inner.DeleteObject(bucket, key);
        }
    }

    /// <summary>
    /// The stored entry of version <paramref name="versionId"/>: the hidden entry, or the key when the version is
    /// <c>null</c> and the key has no version id. A missing version is <c>NoSuchVersion</c>; a marker is
    /// <c>405 MethodNotAllowed</c>.
    /// </summary>
    public (ObjectInfo Info, string StoredKey) Locate(string bucket, string key, string versionId)
    {
        ArgumentNullException.ThrowIfNull(versionId);
        CheckVersionId(versionId);
        var hidden = ClinkMeta.VersionKey(key, versionId);
        if (Find(bucket, hidden) is { } entry)
        {
            if (ClinkMeta.Get(entry.Meta, ClinkMeta.DeleteMarker) == "true")
            {
                throw new S3Error("MethodNotAllowed", 405, "The specified method is not allowed against this resource.")
                    .WithHeader("x-amz-delete-marker", "true")
                    .WithHeader("x-amz-version-id", versionId)
                    .WithHeader("Last-Modified", S3Time.Rfc1123(ClinkMeta.ModifiedOf(entry)));
            }
            return (entry, hidden);
        }
        if (versionId == NullVersion && Find(bucket, key) is { } current && ClinkMeta.Get(current.Meta, ClinkMeta.VersionId) is null)
        {
            return (current, key);
        }
        Inner.HeadBucket(bucket);
        throw NoSuchVersion();
    }

    /// <summary>The versions of one key, newest first.</summary>
    public List<ObjectVersion> VersionsOf(string bucket, string key)
    {
        var hidden = Inner.ListObjects(bucket, ClinkMeta.VersionPrefix(key));
        var current = Find(bucket, key);
        return Assemble(bucket, key, hidden, current);
    }

    private ObjectVersion Entry(string bucket, string key, string versionId, ObjectInfo info, string stored)
    {
        if (info.Meta.User.Count == 0 && (info.Size == 0 || versionId == NullVersion))
        {
            info = Inner.HeadObject(bucket, stored);
        }
        return new ObjectVersion
        {
            Key = key,
            VersionId = versionId,
            Marker = ClinkMeta.Get(info.Meta, ClinkMeta.DeleteMarker) == "true",
            Modified = MillisOf(versionId) ?? ClinkMeta.ModifiedOf(info),
            Info = info,
            StoredKey = stored,
        };
    }

    private List<ObjectVersion> Assemble(string bucket, string key, IEnumerable<ObjectInfo> hidden, ObjectInfo? current)
    {
        var versions = new List<ObjectVersion>();
        foreach (var item in hidden)
        {
            if (ClinkMeta.ParseVersionKey(item.Key) is var (owner, vid) && owner == key)
            {
                versions.Add(Entry(bucket, key, vid, item, item.Key));
            }
        }
        if (current is not null)
        {
            var currentId = ClinkMeta.Get(current.Meta, ClinkMeta.VersionId);
            if (currentId is null && versions.Count > 0 && current.Meta.User.Count == 0)
            {
                current = Inner.HeadObject(bucket, key);
                currentId = ClinkMeta.Get(current.Meta, ClinkMeta.VersionId);
            }
            if (currentId is null || versions.All(version => version.VersionId != currentId))
            {
                versions.Add(Entry(bucket, key, currentId ?? NullVersion, current, key));
            }
        }
        versions.Sort(ObjectVersion.NewestFirst);
        return versions.Select((version, at) => version with { IsLatest = at == 0 }).ToList();
    }

    /// <summary>
    /// Every version of the keys that start with <paramref name="prefix"/>: by key ascending, then newest first.
    /// In an unversioned bucket each object is its own null version.
    /// </summary>
    public List<ObjectVersion> ListVersions(string bucket, string prefix)
    {
        ArgumentNullException.ThrowIfNull(prefix);
        var currents = Inner.ListObjects(bucket, prefix)
            .Where(item => !ClinkMeta.IsReserved(item.Key) || ClinkMeta.IsReserved(prefix))
            .ToDictionary(item => item.Key, StringComparer.Ordinal);
        var hidden = new Dictionary<string, List<ObjectInfo>>(StringComparer.Ordinal);
        foreach (var item in Inner.ListObjects(bucket, ClinkMeta.VersionsPrefix + ClinkMeta.Encode(prefix)))
        {
            if (ClinkMeta.ParseVersionKey(item.Key) is var (key, _) && key.StartsWith(prefix, StringComparison.Ordinal))
            {
                if (!hidden.TryGetValue(key, out var list))
                {
                    hidden[key] = list = [];
                }
                list.Add(item);
            }
        }
        var output = new List<ObjectVersion>();
        foreach (var key in currents.Keys.Union(hidden.Keys).Order(StringComparer.Ordinal))
        {
            output.AddRange(Assemble(
                bucket,
                key,
                hidden.TryGetValue(key, out var list) ? list : [],
                currents.TryGetValue(key, out var current) ? current : null));
        }
        return output;
    }
}
