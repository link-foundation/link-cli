using System.Globalization;
using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>What the operations need to know about the server.</summary>
public sealed record S3ApiSettings
{
    /// <summary>Answered by <c>GetBucketLocation</c> and <c>HeadBucket</c>.</summary>
    public string Region { get; init; } = "us-east-1";

    /// <summary>
    /// With a domain, <c>&lt;bucket&gt;.&lt;domain&gt;</c> hosts address buckets (virtual-hosted style); path style
    /// always works.
    /// </summary>
    public string? Domain { get; init; }
}

/// <summary>
/// The S3 REST API over an <see cref="IObjectStore"/>: routing a request to its operation and the operation's result
/// to a response. Requests reach it authenticated and with their bodies decoded (see <see cref="S3Server"/>);
/// everything here runs on the thread that owns the store.
/// </summary>
public static partial class S3Api
{
    private const string Owner = "clink";
    private const int MaxKeys = 1000;
    private const string ChecksumPrefix = "x-amz-checksum-";
    private static readonly string[] Checksums = ["crc32", "crc32c", "crc64nvme", "sha1", "sha256"];

    private static readonly string[] UnsupportedBucketResources =
    [
        "website", "replication", "encryption", "notification", "logging", "object-lock", "ownershipControls",
        "publicAccessBlock", "accelerate", "requestPayment", "analytics", "metrics", "inventory", "intelligent-tiering",
    ];

    /// <summary>The bucket a virtual-hosted request (<c>&lt;bucket&gt;.&lt;domain&gt;</c>) addresses.</summary>
    public static string? VirtualHostBucket(S3Request request, S3ApiSettings settings)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(settings);
        if (settings.Domain is not { } domain || request.Header("host") is not { } host)
        {
            return null;
        }
        var colon = host.LastIndexOf(':');
        if (colon >= 0)
        {
            host = host[..colon];
        }
        var suffix = "." + domain;
        return host.EndsWith(suffix, StringComparison.Ordinal) ? host[..^suffix.Length] : null;
    }

    /// <summary>The bucket and key a request addresses.</summary>
    public static (string Bucket, string Key) Address(S3Request request, S3ApiSettings settings)
    {
        ArgumentNullException.ThrowIfNull(request);
        var path = Descriptor.PercentDecode(request.RawPath, false);
        if (path.StartsWith('/'))
        {
            path = path[1..];
        }
        if (VirtualHostBucket(request, settings) is { } bucket)
        {
            return (bucket, path);
        }
        var slash = path.IndexOf('/', StringComparison.Ordinal);
        return slash < 0 ? (path, "") : (path[..slash], path[(slash + 1)..]);
    }

    /// <summary>The XML error response of <paramref name="error"/>.</summary>
    public static S3Response ErrorResponse(S3Error error, string resource, string requestId)
    {
        ArgumentNullException.ThrowIfNull(error);
        var response = S3Response.Xml(error.Status, S3Xml.ErrorBody(error, resource, requestId));
        response.Headers.AddRange(error.Headers);
        return response;
    }

    /// <summary>Executes one request against the store.</summary>
    public static S3Response Handle(IObjectStore store, S3ApiSettings settings, S3Request request)
    {
        ArgumentNullException.ThrowIfNull(request);
        try
        {
            return Serve(store, settings, request);
        }
        catch (Exception error)
        {
            return ErrorResponse(S3Error.From(error), request.RawPath, "");
        }
    }

    private static S3Response ListBuckets(IObjectStore store)
    {
        var xml = new XmlWriter("ListAllMyBucketsResult");
        xml.Start("Owner").Leaf("ID", Owner).Leaf("DisplayName", Owner).End();
        xml.Start("Buckets");
        foreach (var bucket in store.ListBuckets())
        {
            xml.Start("Bucket").Leaf("Name", bucket.Name).Leaf("CreationDate", S3Time.Iso8601(bucket.Created)).End();
        }
        xml.End();
        return S3Response.Xml(200, xml.Finish());
    }

    /// <summary>
    /// The metadata a request gives an object; with <paramref name="checksums"/>, the <c>x-amz-checksum-*</c>
    /// values it carried too.
    /// </summary>
    private static ObjectMeta MetaOf(S3Request request, bool checksums)
    {
        var user = new List<(string, string)>();
        var headers = new List<(string, string)>();
        foreach (var (name, value) in request.Headers)
        {
            if (name.StartsWith("x-amz-meta-", StringComparison.Ordinal))
            {
                user.Add((name["x-amz-meta-".Length..], value));
            }
            else if (ObjectStoreRules.StoredHeaders.Contains(name)
                || (checksums && name.StartsWith(ChecksumPrefix, StringComparison.Ordinal)
                    && Checksums.Contains(name[ChecksumPrefix.Length..])))
            {
                headers.Add((name, value));
            }
        }
        return new ObjectMeta { ContentType = request.Header("content-type"), User = user, Headers = headers }.Normalized();
    }

    private static WriteCondition WriteConditionOf(S3Request request) =>
        (request.Header("if-none-match"), request.Header("if-match")) switch
        {
            ("*", null) => WriteCondition.IfAbsent,
            (null, { } etag) => WriteCondition.IfMatch(etag),
            (null, null) => WriteCondition.Always,
            _ => throw S3Error.NotImplemented("Only If-None-Match: * or If-Match: <etag> are supported on writes."),
        };

    private static string Quoted(string etag) => $"\"{etag}\"";

    private static S3Error Unsatisfiable() => new("InvalidRange", 416, "The requested range is not satisfiable");

    private static bool TryNumber(string text, out long value) =>
        long.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out value);

    /// <summary>A <c>Range: bytes=...</c> header resolved against <paramref name="size"/>, end exclusive.</summary>
    public static (long Start, long End)? ParseRange(string range, long size)
    {
        ArgumentNullException.ThrowIfNull(range);
        var trimmed = range.Trim();
        if (!trimmed.StartsWith("bytes=", StringComparison.Ordinal))
        {
            return null;
        }
        var spec = trimmed["bytes=".Length..];
        if (spec.Contains(',', StringComparison.Ordinal))
        {
            return null;
        }
        var dash = spec.IndexOf('-', StringComparison.Ordinal);
        if (dash < 0)
        {
            throw Unsatisfiable();
        }
        var (first, last) = (spec[..dash].Trim(), spec[(dash + 1)..].Trim());
        long start, end;
        if (first.Length == 0)
        {
            if (!TryNumber(last, out var suffix) || suffix == 0)
            {
                throw Unsatisfiable();
            }
            (start, end) = (Math.Max(0, size - suffix), size);
        }
        else
        {
            if (!TryNumber(first, out start))
            {
                throw Unsatisfiable();
            }
            if (last.Length == 0)
            {
                end = size;
            }
            else
            {
                if (!TryNumber(last, out var lastByte))
                {
                    throw Unsatisfiable();
                }
                if (lastByte < start)
                {
                    return null;
                }
                end = Math.Min(lastByte == long.MaxValue ? lastByte : lastByte + 1, size);
            }
        }
        if (start >= size)
        {
            throw Unsatisfiable();
        }
        return (start, end);
    }

    /// <summary>
    /// Applies <c>If-Match</c>, <c>If-None-Match</c>, <c>If-Modified-Since</c> and <c>If-Unmodified-Since</c>
    /// (RFC 9110 order) under the given header names.
    /// </summary>
    private static int? CheckReadConditions(S3Request request, ObjectInfo info, string prefix, bool copy)
    {
        string? Header(string name) => request.Header(prefix + name);
        bool Matches(string list) => list.Split(',')
            .Any(etag => etag.Trim() == "*" || etag.Trim().Trim('"') == info.Etag);
        var seconds = info.LastModified / 1000;
        if (Header("if-match") is { } match)
        {
            if (!Matches(match))
            {
                throw S3Error.PreconditionFailed();
            }
        }
        else if (Header("if-unmodified-since") is { } unmodified && S3Time.ParseRfc1123(unmodified) is { } before
            && seconds > before / 1000)
        {
            throw S3Error.PreconditionFailed();
        }
        var notModified = false;
        if (Header("if-none-match") is { } noneMatch)
        {
            notModified = Matches(noneMatch);
        }
        else if (Header("if-modified-since") is { } modified && S3Time.ParseRfc1123(modified) is { } since)
        {
            notModified = seconds <= since / 1000;
        }
        return notModified ? (copy ? throw S3Error.PreconditionFailed() : 304) : null;
    }

    private static S3Response ObjectHeaders(S3Response response, ObjectInfo info, bool checksums)
    {
        response
            .WithHeader("ETag", Quoted(info.Etag))
            .WithHeader("Last-Modified", S3Time.Rfc1123(info.LastModified))
            .WithHeader("Accept-Ranges", "bytes")
            .WithHeader("Content-Type", info.Meta.ContentType ?? "binary/octet-stream");
        foreach (var (name, value) in info.Meta.User)
        {
            response.WithHeader($"x-amz-meta-{name}", value);
        }
        foreach (var (name, value) in info.Meta.Headers)
        {
            if (!name.StartsWith(ChecksumPrefix, StringComparison.Ordinal) || checksums)
            {
                response.WithHeader(name, value);
            }
        }
        if (info.Parts.Count > 1)
        {
            response.WithHeader("x-amz-mp-parts-count", info.Parts.Count.ToString(CultureInfo.InvariantCulture));
        }
        return response;
    }

    private static readonly (string Query, string Header)[] ResponseOverrides =
    [
        ("response-content-type", "Content-Type"),
        ("response-content-language", "Content-Language"),
        ("response-expires", "Expires"),
        ("response-cache-control", "Cache-Control"),
        ("response-content-disposition", "Content-Disposition"),
        ("response-content-encoding", "Content-Encoding"),
    ];

    private static int PartNumber(S3Request request) =>
        request.QueryValue("partNumber") is { } number
        && int.TryParse(number, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed)
            ? parsed
            : throw S3Error.InvalidArgument("Part number must be an integer between 1 and 10000, inclusive.");

    private static string BodyText(S3Request request)
    {
        try
        {
            return new UTF8Encoding(false, true).GetString(request.Body);
        }
        catch (DecoderFallbackException)
        {
            throw new S3Error("MalformedXML", 400, "The XML you provided was not well-formed.");
        }
    }
}
