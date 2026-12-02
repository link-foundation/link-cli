using System.Globalization;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// The reserved <c>clink-*</c> user metadata and the hidden <c>.clink/</c> keys that the feature, active-active and
/// API layers share (see the features specification, sections 1.2 and 1.3).
/// </summary>
public static class ClinkMeta
{
    /// <summary>The key prefix that the server keeps for itself.</summary>
    public const string ReservedPrefix = ".clink/";

    /// <summary>The user metadata prefix that the server keeps for itself.</summary>
    public const string MetaPrefix = "clink-";

    public const string VersionId = "clink-version-id";
    public const string DeleteMarker = "clink-delete-marker";
    public const string Tagging = "clink-tagging";
    public const string Modified = "clink-modified";
    public const string Origin = "clink-origin";
    public const string Key = "clink-key";

    /// <summary>The header that marks a request from another clink (replica, peer, shard or sidecar client).</summary>
    public const string ReplicatedHeader = "x-clink-replicated";

    public const string ConfigPrefix = ".clink/config/";
    public const string VersionsPrefix = ".clink/versions/";
    public const string TombstonesPrefix = ".clink/tombstones/";

    /// <summary>Whether <paramref name="key"/> is one of the server's hidden keys.</summary>
    public static bool IsReserved(string key) => key.StartsWith(ReservedPrefix, StringComparison.Ordinal);

    /// <summary><c>enc(K)</c>: <c>%</c> becomes <c>%25</c> and <c>/</c> becomes <c>%2F</c>, nothing else.</summary>
    public static string Encode(string key)
    {
        ArgumentNullException.ThrowIfNull(key);
        return key.Replace("%", "%25", StringComparison.Ordinal).Replace("/", "%2F", StringComparison.Ordinal);
    }

    /// <summary>The inverse of <see cref="Encode"/>.</summary>
    public static string Decode(string encoded)
    {
        ArgumentNullException.ThrowIfNull(encoded);
        return encoded.Replace("%2F", "/", StringComparison.Ordinal).Replace("%25", "%", StringComparison.Ordinal);
    }

    /// <summary>The hidden key of a bucket configuration document.</summary>
    public static string ConfigKey(string name) => ConfigPrefix + name;

    /// <summary>The hidden key of version <paramref name="versionId"/> of <paramref name="key"/>.</summary>
    public static string VersionKey(string key, string versionId) => VersionsPrefix + Encode(key) + "/" + versionId;

    /// <summary>The prefix of the hidden version entries of <paramref name="key"/>.</summary>
    public static string VersionPrefix(string key) => VersionsPrefix + Encode(key) + "/";

    /// <summary>The tombstone of <paramref name="key"/> (active-active deletes).</summary>
    public static string TombstoneKey(string key) => TombstonesPrefix + Encode(key);

    /// <summary>The user key and version id of a hidden version key, or null.</summary>
    public static (string Key, string VersionId)? ParseVersionKey(string hidden)
    {
        ArgumentNullException.ThrowIfNull(hidden);
        if (!hidden.StartsWith(VersionsPrefix, StringComparison.Ordinal))
        {
            return null;
        }
        var rest = hidden[VersionsPrefix.Length..];
        var slash = rest.LastIndexOf('/');
        return slash <= 0 || slash == rest.Length - 1 ? null : (Decode(rest[..slash]), rest[(slash + 1)..]);
    }

    /// <summary>The value of the user metadata entry <paramref name="name"/>, or null.</summary>
    public static string? Get(ObjectMeta meta, string name)
    {
        ArgumentNullException.ThrowIfNull(meta);
        foreach (var (entry, value) in meta.User)
        {
            if (entry == name)
            {
                return value;
            }
        }
        return null;
    }

    /// <summary>A number stored in user metadata, or null.</summary>
    public static long? GetNumber(ObjectMeta meta, string name) =>
        Get(meta, name) is { } text && long.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var value)
            ? value
            : null;

    /// <summary>The same metadata with each named entry replaced, or removed where the value is null.</summary>
    public static ObjectMeta With(ObjectMeta meta, params (string Name, string? Value)[] entries)
    {
        ArgumentNullException.ThrowIfNull(meta);
        ArgumentNullException.ThrowIfNull(entries);
        var user = meta.User.Where(pair => !entries.Any(entry => entry.Name == pair.Name)).ToList();
        foreach (var (name, value) in entries)
        {
            if (value is not null)
            {
                user.Add((name, value));
            }
        }
        return new ObjectMeta { ContentType = meta.ContentType, User = user, Headers = meta.Headers }.Normalized();
    }

    /// <summary>The same metadata without any <c>clink-*</c> entry.</summary>
    public static ObjectMeta Strip(ObjectMeta meta)
    {
        ArgumentNullException.ThrowIfNull(meta);
        return meta.User.Any(pair => pair.Name.StartsWith(MetaPrefix, StringComparison.Ordinal))
            ? new ObjectMeta
            {
                ContentType = meta.ContentType,
                User = meta.User.Where(pair => !pair.Name.StartsWith(MetaPrefix, StringComparison.Ordinal)).ToList(),
                Headers = meta.Headers,
            }
            : meta;
    }

    /// <summary>The write time of an entry: <c>clink-modified</c>, or its last-modified time.</summary>
    public static long ModifiedOf(ObjectInfo info)
    {
        ArgumentNullException.ThrowIfNull(info);
        return GetNumber(info.Meta, Modified) ?? info.LastModified;
    }

    /// <summary>Whether an error is the absence of an object.</summary>
    public static bool IsNoSuchKey(S3Error error)
    {
        ArgumentNullException.ThrowIfNull(error);
        return error.Code == "NoSuchKey";
    }
}
