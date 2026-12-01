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
        "policy", "cors", "lifecycle", "tagging", "website", "replication", "encryption", "notification", "logging",
        "object-lock", "ownershipControls", "publicAccessBlock",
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
        return S3Response.Xml(error.Status, S3Xml.ErrorBody(error, resource, requestId));
    }

    /// <summary>Executes one request against the store.</summary>
    public static S3Response Handle(IObjectStore store, S3ApiSettings settings, S3Request request)
    {
        ArgumentNullException.ThrowIfNull(request);
        try
        {
            return Route(store, settings, request);
        }
        catch (Exception error)
        {
            return ErrorResponse(S3Error.From(error), request.RawPath, "");
        }
    }

    private static S3Error NotImplementedTagging() =>
        S3Error.NotImplemented("Object tagging and ACLs are not supported.");

    private static S3Response Route(IObjectStore store, S3ApiSettings settings, S3Request request)
    {
        var (bucket, key) = Address(request, settings);
        var method = request.Method;
        if (bucket.Length == 0)
        {
            return method == "GET" ? ListBuckets(store) : throw MethodNotAllowed();
        }
        if (key.Length == 0)
        {
            return BucketOperation(store, settings, request, bucket);
        }
        var upload = request.QueryValue("uploadId");
        var subresource = request.HasQuery("tagging") || request.HasQuery("acl");
        switch (method)
        {
            case "PUT" when upload is not null:
                return UploadPart(store, request, bucket, key, upload);
            case "PUT" when subresource:
                throw NotImplementedTagging();
            case "PUT" when request.Header("x-amz-copy-source") is not null:
                return CopyObject(store, request, bucket, key);
            case "PUT":
                return PutObject(store, request, bucket, key);
            case "GET" when upload is not null:
                return ListParts(store, request, bucket, key, upload);
            case "GET" or "HEAD" when subresource && upload is null:
                throw NotImplementedTagging();
            case "GET":
                return GetObject(store, request, bucket, key, false);
            case "HEAD" when upload is null:
                return GetObject(store, request, bucket, key, true);
            case "DELETE" when upload is not null:
                store.AbortUpload(bucket, key, upload);
                return new S3Response(204);
            case "DELETE":
                store.DeleteObject(bucket, key);
                return new S3Response(204);
            case "POST" when upload is null && request.HasQuery("uploads"):
                var id = store.CreateUpload(bucket, key, MetaOf(request, false));
                return S3Response.Xml(
                    200,
                    new XmlWriter("InitiateMultipartUploadResult")
                        .Leaf("Bucket", bucket)
                        .Leaf("Key", key)
                        .Leaf("UploadId", id)
                        .Finish());
            case "POST" when upload is not null:
                return CompleteUpload(store, request, bucket, key, upload);
            default:
                throw MethodNotAllowed();
        }
    }

    private static S3Error MethodNotAllowed() =>
        new("MethodNotAllowed", 405, "The specified method is not allowed against this resource.");

    private static S3Response BucketOperation(IObjectStore store, S3ApiSettings settings, S3Request request, string bucket)
    {
        if (UnsupportedBucketResources.FirstOrDefault(request.HasQuery) is { } name)
        {
            throw S3Error.NotImplemented($"The bucket {name} subresource is not supported.");
        }
        switch (request.Method)
        {
            case "PUT" when request.Query.Count == 0:
                store.CreateBucket(bucket);
                return new S3Response(200).WithHeader("Location", $"/{bucket}");
            case "DELETE":
                store.DeleteBucket(bucket);
                return new S3Response(204);
            case "HEAD":
                store.HeadBucket(bucket);
                return new S3Response(200).WithHeader("x-amz-bucket-region", settings.Region);
            case "POST" when request.HasQuery("delete"):
                return DeleteObjects(store, request, bucket);
            case "GET" when request.HasQuery("location"):
                store.HeadBucket(bucket);
                var region = settings.Region == "us-east-1" ? "" : settings.Region;
                return S3Response.Xml(200, new XmlWriter("LocationConstraint").Raw(S3Xml.Escape(region)).Finish());
            case "GET" when request.HasQuery("versioning"):
                store.HeadBucket(bucket);
                return S3Response.Xml(200, new XmlWriter("VersioningConfiguration").Finish());
            case "GET" when request.HasQuery("acl"):
                store.HeadBucket(bucket);
                var xml = new XmlWriter("AccessControlPolicy");
                xml.Start("Owner").Leaf("ID", Owner).Leaf("DisplayName", Owner).End();
                xml.Start("AccessControlList").Start("Grant");
                xml.Raw("<Grantee xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xsi:type=\"CanonicalUser\">");
                xml.Leaf("ID", Owner).Leaf("DisplayName", Owner);
                xml.Raw("</Grantee>");
                xml.Leaf("Permission", "FULL_CONTROL");
                return S3Response.Xml(200, xml.Finish());
            case "GET" when request.HasQuery("uploads"):
                return ListUploads(store, request, bucket);
            case "GET":
                return ListObjects(store, request, bucket);
            default:
                throw MethodNotAllowed();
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

    private static S3Response PutObject(IObjectStore store, S3Request request, string bucket, string key)
    {
        var info = store.PutObject(bucket, key, request.Body, MetaOf(request, true), WriteConditionOf(request));
        var response = new S3Response(200).WithHeader("ETag", Quoted(info.Etag));
        foreach (var (name, value) in info.Meta.Headers)
        {
            if (name.StartsWith(ChecksumPrefix, StringComparison.Ordinal))
            {
                response.WithHeader(name, value);
            }
        }
        return response;
    }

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

    private static S3Response GetObject(IObjectStore store, S3Request request, string bucket, string key, bool head)
    {
        if (request.HasQuery("partNumber"))
        {
            throw S3Error.NotImplemented("GET by part number is not supported.");
        }
        var info = store.HeadObject(bucket, key);
        if (CheckReadConditions(request, info, "", false) is { } status)
        {
            return new S3Response(status)
                .WithHeader("ETag", Quoted(info.Etag))
                .WithHeader("Last-Modified", S3Time.Rfc1123(info.LastModified));
        }
        var range = request.Header("range") is { } header ? ParseRange(header, info.Size) : null;
        var checksums = range is null
            && string.Equals(request.Header("x-amz-checksum-mode"), "enabled", StringComparison.OrdinalIgnoreCase);
        var response = ObjectHeaders(new S3Response(200), info, checksums);
        if (range is var (from, to))
        {
            response.Status = 206;
            response.WithHeader("Content-Range", string.Create(CultureInfo.InvariantCulture, $"bytes {from}-{to - 1}/{info.Size}"));
        }
        foreach (var (query, name) in ResponseOverrides)
        {
            if (request.QueryValue(query) is { } value)
            {
                response.Headers.RemoveAll(pair => pair.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
                response.WithHeader(name, value);
            }
        }
        var (start, end) = range ?? (0, info.Size);
        if (head)
        {
            response.ContentLength = end - start;
            return response;
        }
        var (_, data) = store.ReadObject(bucket, key, range);
        return response.WithBody(data);
    }

    /// <summary>The bucket and key of <c>x-amz-copy-source</c>.</summary>
    private static (string Bucket, string Key) CopySource(S3Request request)
    {
        var source = request.Header("x-amz-copy-source") ?? "";
        var version = source.IndexOf("?versionId=", StringComparison.Ordinal);
        if (version >= 0)
        {
            source = source[..version];
        }
        source = Descriptor.PercentDecode(source, false);
        if (source.StartsWith('/'))
        {
            source = source[1..];
        }
        var slash = source.IndexOf('/', StringComparison.Ordinal);
        if (slash > 0 && slash < source.Length - 1)
        {
            return (source[..slash], source[(slash + 1)..]);
        }
        throw S3Error.InvalidArgument("Copy Source must mention the source bucket and key: sourcebucket/sourcekey.");
    }

    private static S3Response CopyObject(IObjectStore store, S3Request request, string bucket, string key)
    {
        var (sourceBucket, sourceKey) = CopySource(request);
        var source = store.HeadObject(sourceBucket, sourceKey);
        CheckReadConditions(request, source, "x-amz-copy-source-", true);
        var replace = string.Equals(request.Header("x-amz-metadata-directive"), "REPLACE", StringComparison.OrdinalIgnoreCase);
        if (!replace && sourceBucket == bucket && sourceKey == key)
        {
            throw new S3Error(
                "InvalidRequest",
                400,
                "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata, storage class, website redirect location or encryption attributes.");
        }
        ObjectMeta meta;
        if (replace)
        {
            var requested = MetaOf(request, false);
            meta = new ObjectMeta
            {
                ContentType = requested.ContentType,
                User = requested.User,
                Headers = [.. requested.Headers, .. source.Meta.Headers.Where(pair => pair.Name.StartsWith(ChecksumPrefix, StringComparison.Ordinal))],
            }.Normalized();
        }
        else
        {
            meta = source.Meta;
        }
        var (_, data) = store.ReadObject(sourceBucket, sourceKey, null);
        var info = store.PutObject(bucket, key, data, meta, WriteConditionOf(request));
        return S3Response.Xml(
            200,
            new XmlWriter("CopyObjectResult")
                .Leaf("LastModified", S3Time.Iso8601(info.LastModified))
                .Leaf("ETag", Quoted(info.Etag))
                .Finish());
    }

    private static int PartNumber(S3Request request) =>
        request.QueryValue("partNumber") is { } number
        && int.TryParse(number, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed)
            ? parsed
            : throw S3Error.InvalidArgument("Part number must be an integer between 1 and 10000, inclusive.");

    private static S3Response UploadPart(IObjectStore store, S3Request request, string bucket, string key, string upload)
    {
        var number = PartNumber(request);
        if (request.Header("x-amz-copy-source") is null)
        {
            var etag = store.UploadPart(bucket, key, upload, number, request.Body);
            return new S3Response(200).WithHeader("ETag", Quoted(etag));
        }
        var (sourceBucket, sourceKey) = CopySource(request);
        var source = store.HeadObject(sourceBucket, sourceKey);
        CheckReadConditions(request, source, "x-amz-copy-source-", true);
        var range = request.Header("x-amz-copy-source-range") is { } header ? ParseRange(header, source.Size) : null;
        var (_, data) = store.ReadObject(sourceBucket, sourceKey, range);
        var copied = store.UploadPart(bucket, key, upload, number, data);
        return S3Response.Xml(
            200,
            new XmlWriter("CopyPartResult")
                .Leaf("LastModified", S3Time.Iso8601(ObjectStoreRules.NowMillis()))
                .Leaf("ETag", Quoted(copied))
                .Finish());
    }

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

    private static S3Response CompleteUpload(IObjectStore store, S3Request request, string bucket, string key, string upload)
    {
        var root = S3Xml.Parse(BodyText(request));
        var parts = new List<(int, string)>();
        foreach (var part in root.All("Part"))
        {
            if (part.TextOf("PartNumber") is not { } text
                || !int.TryParse(text.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var number))
            {
                throw new S3Error("MalformedXML", 400, "A part has no PartNumber.");
            }
            parts.Add((number, (part.TextOf("ETag") ?? "").Trim()));
        }
        var info = store.CompleteUpload(bucket, key, upload, parts);
        return S3Response.Xml(
            200,
            new XmlWriter("CompleteMultipartUploadResult")
                .Leaf("Location", $"/{bucket}/{Descriptor.PercentEncode(key, true)}")
                .Leaf("Bucket", bucket)
                .Leaf("Key", key)
                .Leaf("ETag", Quoted(info.Etag))
                .Finish());
    }

    private static S3Response DeleteObjects(IObjectStore store, S3Request request, string bucket)
    {
        var root = S3Xml.Parse(BodyText(request));
        var quiet = root.TextOf("Quiet")?.Trim() == "true";
        var keys = root.All("Object").Select(item => item.TextOf("Key")).OfType<string>().ToList();
        if (keys.Count > 1000)
        {
            throw new S3Error("MalformedXML", 400, "At most 1000 keys can be deleted at once.");
        }
        store.HeadBucket(bucket);
        var xml = new XmlWriter("DeleteResult");
        foreach (var key in keys)
        {
            try
            {
                store.DeleteObject(bucket, key);
                if (!quiet)
                {
                    xml.Start("Deleted").Leaf("Key", key).End();
                }
            }
            catch (Exception exception)
            {
                var error = S3Error.From(exception);
                xml.Start("Error").Leaf("Key", key).Leaf("Code", error.Code).Leaf("Message", error.Message).End();
            }
        }
        return S3Response.Xml(200, xml.Finish());
    }
}
