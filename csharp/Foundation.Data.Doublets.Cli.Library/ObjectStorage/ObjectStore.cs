using System.Globalization;
using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>What a client said about an object besides its bytes.</summary>
public sealed class ObjectMeta : IEquatable<ObjectMeta>
{
    /// <summary>The <c>Content-Type</c>, when the client gave one.</summary>
    public string? ContentType { get; init; }

    /// <summary><c>x-amz-meta-*</c>, names lowercased and without the prefix, sorted.</summary>
    public IReadOnlyList<(string Name, string Value)> User { get; init; } = [];

    /// <summary>The <see cref="ObjectStoreRules.StoredHeaders"/> the client gave, sorted.</summary>
    public IReadOnlyList<(string Name, string Value)> Headers { get; init; } = [];

    /// <summary>The same metadata with the user metadata and headers sorted.</summary>
    public ObjectMeta Normalized() => new()
    {
        ContentType = ContentType,
        User = Sorted(User),
        Headers = Sorted(Headers),
    };

    private static List<(string Name, string Value)> Sorted(IEnumerable<(string Name, string Value)> pairs)
    {
        var list = pairs.ToList();
        list.Sort((a, b) =>
        {
            var byName = string.CompareOrdinal(a.Name, b.Name);
            return byName != 0 ? byName : string.CompareOrdinal(a.Value, b.Value);
        });
        return list;
    }

    public bool Equals(ObjectMeta? other) =>
        other is not null
        && ContentType == other.ContentType
        && User.SequenceEqual(other.User)
        && Headers.SequenceEqual(other.Headers);

    public override bool Equals(object? obj) => Equals(obj as ObjectMeta);

    public override int GetHashCode() => HashCode.Combine(ContentType, User.Count, Headers.Count);

    public override string ToString()
    {
        var text = new StringBuilder("ObjectMeta { ContentType = ").Append(ContentType ?? "null");
        text.Append(", User = [").AppendJoin(", ", User.Select(pair => $"{pair.Name}={pair.Value}"));
        text.Append("], Headers = [").AppendJoin(", ", Headers.Select(pair => $"{pair.Name}={pair.Value}"));
        return text.Append("] }").ToString();
    }
}

/// <summary>A run of an object's bytes: one blob of <c>Size</c> bytes.</summary>
public sealed record ObjectPart(string Blob, long Size);

/// <summary>An object: its key, size, ETag, time and metadata, and how its bytes are cut.</summary>
public sealed record ObjectInfo
{
    public required string Key { get; init; }

    public required long Size { get; init; }

    /// <summary>Without quotes: an MD5 in hex, or <c>&lt;md5&gt;-&lt;parts&gt;</c> for a multipart one.</summary>
    public required string Etag { get; init; }

    /// <summary>Milliseconds since the Unix epoch.</summary>
    public required long LastModified { get; init; }

    public ObjectMeta Meta { get; init; } = new();

    /// <summary>
    /// One entry for a simple upload, one per part of a multipart one; a remote store may not know (empty).
    /// </summary>
    public IReadOnlyList<ObjectPart> Parts { get; init; } = [];
}

public sealed record BucketInfo(string Name, long Created);

public sealed record PartInfo(int Number, string Etag, long Size, long LastModified);

public sealed record UploadInfo(string Key, string UploadId, long Initiated);

/// <summary>A conditional write: always, <c>If-None-Match: *</c> or <c>If-Match: &lt;etag&gt;</c>.</summary>
public sealed record WriteCondition
{
    private WriteCondition(string? ifMatch, bool ifAbsent)
    {
        IfMatchEtag = ifMatch;
        IsIfAbsent = ifAbsent;
    }

    public static WriteCondition Always { get; } = new(null, false);

    public static WriteCondition IfAbsent { get; } = new(null, true);

    public static WriteCondition IfMatch(string etag) => new(etag, false);

    /// <summary>The ETag of <c>If-Match</c>, or null.</summary>
    public string? IfMatchEtag { get; }

    /// <summary>Whether this is <c>If-None-Match: *</c>.</summary>
    public bool IsIfAbsent { get; }

    /// <summary>Checks the condition against the current version of the object.</summary>
    public void Check(ObjectInfo? current)
    {
        bool holds;
        if (IsIfAbsent)
        {
            holds = current is null;
        }
        else if (IfMatchEtag is { } etag)
        {
            if (current is null)
            {
                throw S3Error.NoSuchKey();
            }
            holds = etag == "*" || etag.Trim('"') == current.Etag;
        }
        else
        {
            holds = true;
        }
        if (!holds)
        {
            throw S3Error.PreconditionFailed();
        }
    }
}

/// <summary>
/// A bucket store: what the S3 API does, without the HTTP. Every method is one request and is applied whole or
/// not at all. Methods throw <see cref="S3Error"/>.
/// </summary>
public interface IObjectStore
{
    IReadOnlyList<BucketInfo> ListBuckets();

    void CreateBucket(string bucket);

    /// <summary>Fails with <c>BucketNotEmpty</c> while objects or uploads remain.</summary>
    void DeleteBucket(string bucket);

    BucketInfo HeadBucket(string bucket);

    ObjectInfo PutObject(string bucket, string key, ReadOnlyMemory<byte> data, ObjectMeta meta, WriteCondition condition);

    ObjectInfo HeadObject(string bucket, string key);

    /// <summary>The bytes <paramref name="range"/> (start..end, end exclusive) or all of them.</summary>
    (ObjectInfo Info, byte[] Data) ReadObject(string bucket, string key, (long Start, long End)? range);

    /// <summary>Deleting a key that is not there succeeds, as in S3.</summary>
    void DeleteObject(string bucket, string key);

    /// <summary>The objects whose keys start with <paramref name="prefix"/>, ordered by key.</summary>
    IReadOnlyList<ObjectInfo> ListObjects(string bucket, string prefix);

    string CreateUpload(string bucket, string key, ObjectMeta meta);

    /// <summary>Stores part <paramref name="number"/> (1..=10000), replacing an earlier one; its ETag.</summary>
    string UploadPart(string bucket, string key, string uploadId, int number, ReadOnlyMemory<byte> data);

    IReadOnlyList<PartInfo> ListParts(string bucket, string key, string uploadId);

    /// <summary>The bytes of an uploaded part, so a decorator can copy an upload.</summary>
    byte[] ReadPart(string bucket, string key, string uploadId, int number);

    /// <summary>Joins the listed parts, in ascending order, into the object.</summary>
    ObjectInfo CompleteUpload(string bucket, string key, string uploadId, IReadOnlyList<(int Number, string Etag)> parts);

    void AbortUpload(string bucket, string key, string uploadId);

    IReadOnlyList<UploadInfo> ListUploads(string bucket);

    /// <summary>Background work: replication catch-up, garbage collection.</summary>
    void Maintain()
    {
    }

    /// <summary>
    /// Copies an object under new metadata (write condition <see cref="WriteCondition.Always"/>); the default reads
    /// the source and puts its bytes.
    /// </summary>
    ObjectInfo CopyObject(string sourceBucket, string sourceKey, string bucket, string key, ObjectMeta meta)
    {
        var (_, data) = ReadObject(sourceBucket, sourceKey, null);
        return PutObject(bucket, key, data, meta, WriteCondition.Always);
    }

    /// <summary>The store below a decorator that adds behavior a replicated request must skip, or null.</summary>
    IObjectStore? Raw() => null;

    /// <summary>
    /// Marks the operations that follow as coming from a replicated request (another node), until called with
    /// false; decorators that forward writes do not forward those again.
    /// </summary>
    void Replicated(bool on)
    {
    }

    /// <summary>
    /// Work the last operation left to finish outside the store thread (forwarding a write to peers), or null.
    /// The server runs it before answering; an <see cref="S3Error"/> it throws becomes the answer.
    /// </summary>
    Action? TakeCompletion() => null;

    /// <summary>The smallest size of a multipart part other than the last one.</summary>
    long MinPartSize => ObjectStoreRules.MinPartSize;
}

/// <summary>The rules every object store shares: names, keys, parts and ETags.</summary>
public static class ObjectStoreRules
{
    /// <summary>The smallest part of a multipart upload but the last one, as in S3.</summary>
    public const long MinPartSize = 5L * 1024 * 1024;

    /// <summary>Headers kept with an object and answered with it.</summary>
    public static IReadOnlyList<string> StoredHeaders { get; } =
    [
        "cache-control",
        "content-disposition",
        "content-encoding",
        "content-language",
        "expires",
        "website-redirect-location",
    ];

    private static long _counter;

    /// <summary>
    /// Checks the parts a <c>CompleteMultipartUpload</c> lists against the uploaded ones, as S3 does: ascending
    /// numbers, known ETags, large enough parts.
    /// </summary>
    public static void CheckParts(
        IReadOnlyList<(int Number, string Etag)> parts,
        IReadOnlyList<PartInfo> uploaded,
        long minPartSize)
    {
        ArgumentNullException.ThrowIfNull(parts);
        ArgumentNullException.ThrowIfNull(uploaded);
        if (parts.Count == 0)
        {
            throw new S3Error("MalformedXML", 400, "You must specify at least one part.");
        }
        for (var at = 1; at < parts.Count; at++)
        {
            if (parts[at - 1].Number >= parts[at].Number)
            {
                throw new S3Error("InvalidPartOrder", 400, "The list of parts was not in ascending order.");
            }
        }
        for (var at = 0; at < parts.Count; at++)
        {
            var (number, etag) = parts[at];
            var trimmed = etag.Trim('"');
            var part = uploaded.FirstOrDefault(part => part.Number == number && part.Etag == trimmed)
                ?? throw S3Error.InvalidPart("One or more of the specified parts could not be found.");
            if (at + 1 < parts.Count && part.Size < minPartSize)
            {
                throw new S3Error(
                    "EntityTooSmall",
                    400,
                    "Your proposed upload is smaller than the minimum allowed object size.");
            }
        }
    }

    /// <summary>
    /// Checks a bucket name against the S3 rules: 3 to 63 lowercase letters, digits, dots and hyphens, starting and
    /// ending with a letter or digit.
    /// </summary>
    public static void ValidateBucketName(string name)
    {
        ArgumentNullException.ThrowIfNull(name);
        static bool Edge(char c) => c is (>= 'a' and <= 'z') or (>= '0' and <= '9');
        var valid = name.Length is >= 3 and <= 63
            && name.All(c => Edge(c) || c == '.' || c == '-')
            && Edge(name[0])
            && Edge(name[^1])
            && !name.Contains("..", StringComparison.Ordinal);
        if (!valid)
        {
            throw S3Error.InvalidBucketName();
        }
    }

    /// <summary>Checks an object key: 1 to 1024 bytes of UTF-8.</summary>
    public static void ValidateKey(string key)
    {
        ArgumentNullException.ThrowIfNull(key);
        if (key.Length == 0 || Encoding.UTF8.GetByteCount(key) > 1024)
        {
            throw new S3Error("KeyTooLongError", 400, "Your key is too long");
        }
    }

    /// <summary>The ETag of a multipart object: the MD5 of the parts' MD5s, a dash and the number of parts.</summary>
    public static string MultipartEtag(IReadOnlyList<string> partEtags)
    {
        ArgumentNullException.ThrowIfNull(partEtags);
        var joined = new List<byte>(partEtags.Count * 16);
        foreach (var etag in partEtags)
        {
            for (var at = 0; at + 1 < etag.Length; at += 2)
            {
                if (!byte.TryParse(etag.AsSpan(at, 2), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var value))
                {
                    throw S3Error.InvalidPart("A part ETag is not an MD5.");
                }
                joined.Add(value);
            }
        }
        return $"{Digest.Md5Hex(joined.ToArray())}-{partEtags.Count}";
    }

    /// <summary>A fresh random-looking identifier (multipart upload ids).</summary>
    public static string NewId()
    {
        var seed = string.Create(
            CultureInfo.InvariantCulture,
            $"{DateTime.UtcNow.Ticks}:{Environment.ProcessId}:{Interlocked.Increment(ref _counter)}:{Guid.NewGuid()}");
        return Digest.Sha256Hex(Encoding.UTF8.GetBytes(seed))[..32];
    }

    /// <summary>Milliseconds since the Unix epoch, now.</summary>
    public static long NowMillis() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    /// <summary>
    /// Cuts <paramref name="parts"/> to the bytes start..end of their concatenation: the part indexes and, per part,
    /// the range inside it.
    /// </summary>
    public static List<(int Index, long From, long To)> PartRanges(IReadOnlyList<ObjectPart> parts, long start, long end)
    {
        ArgumentNullException.ThrowIfNull(parts);
        var output = new List<(int, long, long)>();
        long offset = 0;
        for (var index = 0; index < parts.Count; index++)
        {
            var (from, to) = (offset, offset + parts[index].Size);
            offset = to;
            if (to <= start || from >= end)
            {
                continue;
            }
            output.Add((index, Math.Max(start, from) - from, Math.Min(end, to) - from));
        }
        return output;
    }
}
