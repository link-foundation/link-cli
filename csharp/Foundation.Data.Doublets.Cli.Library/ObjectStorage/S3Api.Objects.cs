using System.Globalization;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// The object operations: versioned through <see cref="FeatureObjectStore"/> for client requests, plain on the raw
/// store (metadata kept as sent) for replicated ones.
/// </summary>
public static partial class S3Api
{
    private static S3Response ObjectOperation(Call call)
    {
        var request = call.Request;
        var upload = request.QueryValue("uploadId");
        switch (request.Method)
        {
            case "PUT" when upload is not null:
                return UploadPart(call, upload);
            case "PUT" when request.Header("x-amz-copy-source") is not null:
                return CopyObject(call);
            case "PUT":
                return PutObject(call);
            case "GET" when upload is not null:
                Authorize(call, "s3:ListMultipartUploadParts");
                return ListParts(call.Store, request, call.Bucket, call.Key, upload);
            case "GET":
                return GetObject(call, false);
            case "HEAD" when upload is null:
                return GetObject(call, true);
            case "DELETE" when upload is not null:
                Authorize(call, "s3:AbortMultipartUpload");
                call.Store.AbortUpload(call.Bucket, call.Key, upload);
                return new S3Response(204);
            case "DELETE":
                return DeleteObject(call);
            case "POST" when upload is null && request.HasQuery("uploads"):
                return CreateUpload(call);
            case "POST" when upload is not null:
                return CompleteUpload(call, upload);
            default:
                Authorize(call, null);
                throw MethodNotAllowed();
        }
    }

    private static S3Response WithVersion(S3Response response, string? versionId) =>
        versionId is null ? response : response.WithHeader("x-amz-version-id", versionId);

    /// <summary>The metadata with the tags of the <c>x-amz-tagging</c> header, checked; replicated requests keep theirs.</summary>
    private static ObjectMeta WithRequestTags(Call call, ObjectMeta meta)
    {
        if (call.Replicated || call.Request.Header("x-amz-tagging") is not { } header)
        {
            return meta;
        }
        var tags = ObjectTags.ParseHeader(header);
        return ClinkMeta.With(meta, (ClinkMeta.Tagging, tags.Count == 0 ? null : ObjectTags.Encode(tags)));
    }

    private static S3Response PutObject(Call call)
    {
        Authorize(call, "s3:PutObject");
        var request = call.Request;
        var meta = WithRequestTags(call, MetaOf(request, true));
        var condition = WriteConditionOf(request);
        var (info, versionId) = call.Replicated
            ? (call.Store.PutObject(call.Bucket, call.Key, request.Body, meta, condition), null)
            : call.Features.Put(call.Bucket, call.Key, request.Body, meta, condition);
        var response = new S3Response(200).WithHeader("ETag", Quoted(info.Etag));
        foreach (var (name, value) in info.Meta.Headers)
        {
            if (name.StartsWith(ChecksumPrefix, StringComparison.Ordinal))
            {
                response.WithHeader(name, value);
            }
        }
        return WithVersion(response, versionId);
    }

    /// <summary>The object a read addresses: the current one, or <c>?versionId</c>; with the key it is stored at.</summary>
    private static (ObjectInfo Info, string StoredKey) Locate(Call call, string bucket, string key, string? versionId)
    {
        if (call.Replicated)
        {
            return (call.Store.HeadObject(bucket, key), key);
        }
        return versionId is null ? (call.Features.HeadObject(bucket, key), key) : call.Features.Locate(bucket, key, versionId);
    }

    private static S3Response GetObject(Call call, bool head)
    {
        var (request, bucket) = (call.Request, call.Bucket);
        if (request.HasQuery("partNumber"))
        {
            throw S3Error.NotImplemented("GET by part number is not supported.");
        }
        var version = request.QueryValue("versionId");
        Authorize(call, version is null ? "s3:GetObject" : "s3:GetObjectVersion");
        var (info, stored) = Locate(call, bucket, call.Key, version);
        var answered = call.Replicated ? null : call.Features.AnsweredVersion(bucket, info);
        if (CheckReadConditions(request, info, "", false) is { } status)
        {
            return WithVersion(
                new S3Response(status)
                    .WithHeader("ETag", Quoted(info.Etag))
                    .WithHeader("Last-Modified", S3Time.Rfc1123(info.LastModified)),
                answered);
        }
        var range = request.Header("range") is { } header ? ParseRange(header, info.Size) : null;
        var checksums = range is null
            && string.Equals(request.Header("x-amz-checksum-mode"), "enabled", StringComparison.OrdinalIgnoreCase);
        var response = WithVersion(ObjectHeaders(new S3Response(200), info, checksums), answered);
        var tags = ObjectTags.Decode(ClinkMeta.Get(info.Meta, ClinkMeta.Tagging));
        if (!call.Replicated && tags.Count > 0)
        {
            response.WithHeader("x-amz-tagging-count", tags.Count.ToString(CultureInfo.InvariantCulture));
        }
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
        var (_, data) = call.Store.ReadObject(bucket, stored, range);
        return response.WithBody(data);
    }

    /// <summary>The bucket, key and version of <c>x-amz-copy-source</c>.</summary>
    private static (string Bucket, string Key, string? VersionId) CopySource(S3Request request)
    {
        var source = request.Header("x-amz-copy-source") ?? "";
        string? versionId = null;
        var version = source.IndexOf("?versionId=", StringComparison.Ordinal);
        if (version >= 0)
        {
            versionId = Descriptor.PercentDecode(source[(version + "?versionId=".Length)..], false);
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
            return (source[..slash], source[(slash + 1)..], versionId);
        }
        throw S3Error.InvalidArgument("Copy Source must mention the source bucket and key: sourcebucket/sourcekey.");
    }

    /// <summary>The source of a copy, authorized (<c>s3:GetObject</c> or <c>s3:GetObjectVersion</c> on it) and located.</summary>
    private static (string Bucket, string Key, string? VersionId, ObjectInfo Info, string StoredKey) CopySourceOf(Call call)
    {
        var (bucket, key, versionId) = CopySource(call.Request);
        Authorize(call, versionId is null ? "s3:GetObject" : "s3:GetObjectVersion", bucket, key);
        var (info, stored) = Locate(call, bucket, key, versionId);
        CheckReadConditions(call.Request, info, "x-amz-copy-source-", true);
        return (bucket, key, versionId, info, stored);
    }

    private static S3Response CopyObject(Call call)
    {
        var (request, bucket, key) = (call.Request, call.Bucket, call.Key);
        Authorize(call, "s3:PutObject");
        var (sourceBucket, sourceKey, sourceVersion, source, _) = CopySourceOf(call);
        var replace = string.Equals(request.Header("x-amz-metadata-directive"), "REPLACE", StringComparison.OrdinalIgnoreCase);
        var replaceTags = string.Equals(request.Header("x-amz-tagging-directive"), "REPLACE", StringComparison.OrdinalIgnoreCase);
        if (!replace && !replaceTags && sourceVersion is null && sourceBucket == bucket && sourceKey == key)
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
            meta = call.Replicated ? source.Meta : ClinkMeta.Strip(source.Meta);
        }
        if (call.Replicated)
        {
            var copied = call.Store.CopyObject(sourceBucket, sourceKey, bucket, key, meta);
            return CopyResult(copied, null, null);
        }
        meta = replaceTags
            ? WithRequestTags(call, ClinkMeta.With(meta, (ClinkMeta.Tagging, null)))
            : ClinkMeta.With(meta, (ClinkMeta.Tagging, ClinkMeta.Get(source.Meta, ClinkMeta.Tagging)));
        var features = call.Features;
        var (info, versionId) = features.Copy(sourceBucket, sourceKey, sourceVersion, bucket, key, meta, WriteConditionOf(request));
        return CopyResult(info, versionId, sourceVersion ?? features.AnsweredVersion(sourceBucket, source));
    }

    private static S3Response CopyResult(ObjectInfo info, string? versionId, string? sourceVersion)
    {
        var response = S3Response.Xml(
            200,
            new XmlWriter("CopyObjectResult")
                .Leaf("LastModified", S3Time.Iso8601(info.LastModified))
                .Leaf("ETag", Quoted(info.Etag))
                .Finish());
        if (sourceVersion is not null)
        {
            response.WithHeader("x-amz-copy-source-version-id", sourceVersion);
        }
        return WithVersion(response, versionId);
    }

    private static S3Response UploadPart(Call call, string upload)
    {
        var (request, store, bucket, key) = (call.Request, call.Store, call.Bucket, call.Key);
        Authorize(call, "s3:PutObject");
        var number = PartNumber(request);
        if (request.Header("x-amz-copy-source") is null)
        {
            var etag = store.UploadPart(bucket, key, upload, number, request.Body);
            return new S3Response(200).WithHeader("ETag", Quoted(etag));
        }
        var (sourceBucket, _, sourceVersion, source, stored) = CopySourceOf(call);
        var range = request.Header("x-amz-copy-source-range") is { } header ? ParseRange(header, source.Size) : null;
        var (_, data) = store.ReadObject(sourceBucket, stored, range);
        var copied = store.UploadPart(bucket, key, upload, number, data);
        var response = S3Response.Xml(
            200,
            new XmlWriter("CopyPartResult")
                .Leaf("LastModified", S3Time.Iso8601(ObjectStoreRules.NowMillis()))
                .Leaf("ETag", Quoted(copied))
                .Finish());
        var answered = sourceVersion ?? (call.Replicated ? null : call.Features.AnsweredVersion(sourceBucket, source));
        return answered is null ? response : response.WithHeader("x-amz-copy-source-version-id", answered);
    }

    private static S3Response CreateUpload(Call call)
    {
        Authorize(call, "s3:PutObject");
        var meta = WithRequestTags(call, MetaOf(call.Request, false));
        var id = call.Store.CreateUpload(call.Bucket, call.Key, meta);
        return S3Response.Xml(
            200,
            new XmlWriter("InitiateMultipartUploadResult")
                .Leaf("Bucket", call.Bucket)
                .Leaf("Key", call.Key)
                .Leaf("UploadId", id)
                .Finish());
    }

    private static S3Response CompleteUpload(Call call, string upload)
    {
        var (request, bucket, key) = (call.Request, call.Bucket, call.Key);
        Authorize(call, "s3:PutObject");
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
        var (info, versionId) = call.Replicated
            ? (call.Store.CompleteUpload(bucket, key, upload, parts), null)
            : call.Features.Complete(bucket, key, upload, parts);
        var response = S3Response.Xml(
            200,
            new XmlWriter("CompleteMultipartUploadResult")
                .Leaf("Location", $"/{bucket}/{Descriptor.PercentEncode(key, true)}")
                .Leaf("Bucket", bucket)
                .Leaf("Key", key)
                .Leaf("ETag", Quoted(info.Etag))
                .Finish());
        return WithVersion(response, versionId);
    }

    /// <summary>Deletes one key or version; answers its version id and whether it was (or made) a delete marker.</summary>
    private static (string? VersionId, bool Marker) Delete(Call call, string key, string? versionId)
    {
        if (!call.Replicated && ClinkMeta.IsReserved(key))
        {
            throw Reserved();
        }
        Authorize(call, versionId is null ? "s3:DeleteObject" : "s3:DeleteObjectVersion", call.Bucket, key);
        if (call.Replicated)
        {
            call.Store.DeleteObject(call.Bucket, key);
            return (null, false);
        }
        return call.Features.Delete(call.Bucket, key, versionId);
    }

    private static S3Response DeleteObject(Call call)
    {
        var (versionId, marker) = Delete(call, call.Key, call.Request.QueryValue("versionId"));
        var response = WithVersion(new S3Response(204), versionId);
        return marker ? response.WithHeader("x-amz-delete-marker", "true") : response;
    }

    private static S3Response DeleteObjects(Call call)
    {
        var root = S3Xml.Parse(BodyText(call.Request));
        var quiet = root.TextOf("Quiet")?.Trim() == "true";
        var objects = root.All("Object")
            .Where(item => item.TextOf("Key") is not null)
            .Select(item => (Key: item.TextOf("Key")!, VersionId: item.TextOf("VersionId")?.Trim()))
            .ToList();
        if (objects.Count > 1000)
        {
            throw new S3Error("MalformedXML", 400, "At most 1000 keys can be deleted at once.");
        }
        call.Store.HeadBucket(call.Bucket);
        var xml = new XmlWriter("DeleteResult");
        foreach (var (key, versionId) in objects)
        {
            try
            {
                var (deleted, marker) = Delete(call, key, versionId is { Length: > 0 } ? versionId : null);
                if (quiet)
                {
                    continue;
                }
                xml.Start("Deleted").Leaf("Key", key);
                if (versionId is { Length: > 0 })
                {
                    xml.Leaf("VersionId", versionId);
                }
                if (marker)
                {
                    xml.Leaf("DeleteMarker", "true");
                    if (deleted is not null)
                    {
                        xml.Leaf("DeleteMarkerVersionId", deleted);
                    }
                }
                xml.End();
            }
            catch (Exception exception)
            {
                var error = S3Error.From(exception);
                xml.Start("Error").Leaf("Key", key);
                if (versionId is { Length: > 0 })
                {
                    xml.Leaf("VersionId", versionId);
                }
                xml.Leaf("Code", error.Code).Leaf("Message", error.Message).End();
            }
        }
        return S3Response.Xml(200, xml.Finish());
    }
}
