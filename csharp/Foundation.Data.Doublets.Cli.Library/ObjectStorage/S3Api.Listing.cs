using System.Globalization;
using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>One page of a listing: keys and common prefixes after a marker.</summary>
public sealed class ListingPage
{
    /// <summary>The objects of the page.</summary>
    public List<ObjectInfo> Contents { get; } = [];

    /// <summary>The common prefixes the delimiter rolled keys up into.</summary>
    public List<string> Prefixes { get; } = [];

    /// <summary>Whether more keys follow.</summary>
    public bool Truncated { get; set; }

    /// <summary>The last key or prefix of the page, where the next page starts.</summary>
    public string? Last { get; set; }
}

public static partial class S3Api
{
    private static string Bool(bool value) => value ? "true" : "false";

    private static int MaxKeysOf(S3Request request, string name)
    {
        if (request.QueryValue(name) is not { } value)
        {
            return MaxKeys;
        }
        return int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed)
            ? Math.Min(parsed, MaxKeys)
            : throw S3Error.InvalidArgument($"Provided {name} not an integer or within integer range");
    }

    /// <summary>
    /// The keys after <paramref name="marker"/>, keys sharing a <paramref name="delimiter"/> after
    /// <paramref name="prefix"/> rolled up into one common prefix, at most <paramref name="max"/> entries.
    /// </summary>
    public static ListingPage Page(IEnumerable<ObjectInfo> objects, string prefix, string delimiter, string marker, int max)
    {
        ArgumentNullException.ThrowIfNull(objects);
        ArgumentNullException.ThrowIfNull(prefix);
        ArgumentNullException.ThrowIfNull(delimiter);
        ArgumentNullException.ThrowIfNull(marker);
        var page = new ListingPage();
        var rolledUp = delimiter.Length > 0 && marker.EndsWith(delimiter, StringComparison.Ordinal);
        foreach (var item in objects)
        {
            if (string.CompareOrdinal(item.Key, marker) <= 0
                || (rolledUp && item.Key.StartsWith(marker, StringComparison.Ordinal)))
            {
                continue;
            }
            string? common = null;
            if (delimiter.Length > 0 && item.Key.Length >= prefix.Length)
            {
                var at = item.Key.IndexOf(delimiter, prefix.Length, StringComparison.Ordinal);
                if (at >= 0)
                {
                    common = item.Key[..(at + delimiter.Length)];
                }
            }
            if (common is not null && page.Prefixes.Count > 0 && page.Prefixes[^1] == common)
            {
                continue;
            }
            if (page.Contents.Count + page.Prefixes.Count >= max)
            {
                page.Truncated = true;
                break;
            }
            if (common is not null)
            {
                page.Last = common;
                page.Prefixes.Add(common);
            }
            else
            {
                page.Last = item.Key;
                page.Contents.Add(item);
            }
        }
        return page;
    }

    private static void OwnerElement(XmlWriter xml, string name) =>
        xml.Start(name).Leaf("ID", Owner).Leaf("DisplayName", Owner).End();

    /// <summary>Whether a listing leaves out the reserved <c>.clink/</c> keys: unless its prefix starts with them.</summary>
    private static bool Hidden(bool hide, string prefix, string key) =>
        hide && ClinkMeta.IsReserved(key) && !ClinkMeta.IsReserved(prefix);

    private static S3Response ListObjects(IObjectStore store, S3Request request, string bucket, bool hide)
    {
        var v2 = request.QueryValue("list-type") == "2";
        var prefix = request.QueryValue("prefix") ?? "";
        var delimiter = request.QueryValue("delimiter") ?? "";
        var url = request.QueryValue("encoding-type") == "url";
        string Encode(string text) => url ? Descriptor.PercentEncode(text, true) : text;
        var max = MaxKeysOf(request, "max-keys");
        var token = request.QueryValue("continuation-token");
        string marker;
        if (v2)
        {
            if (token is not null)
            {
                var decoded = Digest.Base64Decode(token)
                    ?? throw S3Error.InvalidArgument("The continuation token provided is incorrect");
                try
                {
                    marker = new UTF8Encoding(false, true).GetString(decoded);
                }
                catch (DecoderFallbackException)
                {
                    throw S3Error.InvalidArgument("The continuation token provided is incorrect");
                }
            }
            else
            {
                marker = request.QueryValue("start-after") ?? "";
            }
        }
        else
        {
            marker = request.QueryValue("marker") ?? "";
        }
        var objects = store.ListObjects(bucket, prefix).Where(item => !Hidden(hide, prefix, item.Key));
        var page = Page(objects, prefix, delimiter, marker, max);
        var xml = new XmlWriter("ListBucketResult");
        xml.Leaf("Name", bucket)
            .Leaf("Prefix", Encode(prefix))
            .Leaf("MaxKeys", max)
            .Leaf("IsTruncated", Bool(page.Truncated));
        if (delimiter.Length > 0)
        {
            xml.Leaf("Delimiter", Encode(delimiter));
        }
        if (url)
        {
            xml.Leaf("EncodingType", "url");
        }
        if (v2)
        {
            xml.Leaf("KeyCount", page.Contents.Count + page.Prefixes.Count);
            if (token is not null)
            {
                xml.Leaf("ContinuationToken", token);
            }
            if (request.QueryValue("start-after") is { } after)
            {
                xml.Leaf("StartAfter", Encode(after));
            }
            if (page.Truncated && page.Last is { } last)
            {
                xml.Leaf("NextContinuationToken", Digest.Base64(Encoding.UTF8.GetBytes(last)));
            }
        }
        else
        {
            xml.Leaf("Marker", Encode(marker));
            if (page.Truncated && page.Last is { } last)
            {
                xml.Leaf("NextMarker", Encode(last));
            }
        }
        var owner = !v2 || request.QueryValue("fetch-owner") == "true";
        foreach (var item in page.Contents)
        {
            xml.Start("Contents")
                .Leaf("Key", Encode(item.Key))
                .Leaf("LastModified", S3Time.Iso8601(item.LastModified))
                .Leaf("ETag", Quoted(item.Etag))
                .Leaf("Size", item.Size)
                .Leaf("StorageClass", "STANDARD");
            if (owner)
            {
                OwnerElement(xml, "Owner");
            }
            xml.End();
        }
        foreach (var common in page.Prefixes)
        {
            xml.Start("CommonPrefixes").Leaf("Prefix", Encode(common)).End();
        }
        return S3Response.Xml(200, xml.Finish());
    }

    private static S3Response ListUploads(IObjectStore store, S3Request request, string bucket, bool hide)
    {
        var prefix = request.QueryValue("prefix") ?? "";
        var max = MaxKeysOf(request, "max-uploads");
        var keyMarker = request.QueryValue("key-marker") ?? "";
        var idMarker = request.QueryValue("upload-id-marker") ?? "";
        var uploads = store.ListUploads(bucket)
            .Where(upload => upload.Key.StartsWith(prefix, StringComparison.Ordinal) && !Hidden(hide, prefix, upload.Key))
            .Where(upload =>
            {
                var order = string.CompareOrdinal(upload.Key, keyMarker);
                return keyMarker.Length == 0 || order > 0 || (order == 0 && string.CompareOrdinal(upload.UploadId, idMarker) > 0);
            })
            .ToList();
        var truncated = uploads.Count > max;
        var xml = new XmlWriter("ListMultipartUploadsResult");
        xml.Leaf("Bucket", bucket)
            .Leaf("KeyMarker", keyMarker)
            .Leaf("UploadIdMarker", idMarker)
            .Leaf("Prefix", prefix)
            .Leaf("MaxUploads", max)
            .Leaf("IsTruncated", Bool(truncated));
        if (truncated)
        {
            var last = uploads[Math.Max(max - 1, 0)];
            xml.Leaf("NextKeyMarker", last.Key).Leaf("NextUploadIdMarker", last.UploadId);
        }
        foreach (var upload in uploads.Take(max))
        {
            xml.Start("Upload")
                .Leaf("Key", upload.Key)
                .Leaf("UploadId", upload.UploadId)
                .Leaf("Initiated", S3Time.Iso8601(upload.Initiated))
                .Leaf("StorageClass", "STANDARD");
            OwnerElement(xml, "Initiator");
            OwnerElement(xml, "Owner");
            xml.End();
        }
        return S3Response.Xml(200, xml.Finish());
    }

    private static S3Response ListParts(IObjectStore store, S3Request request, string bucket, string key, string upload)
    {
        var max = MaxKeysOf(request, "max-parts");
        var marker = request.QueryValue("part-number-marker") is { } text
            && int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed)
                ? parsed
                : 0;
        var parts = store.ListParts(bucket, key, upload).Where(part => part.Number > marker).ToList();
        var truncated = parts.Count > max;
        var xml = new XmlWriter("ListPartsResult");
        xml.Leaf("Bucket", bucket)
            .Leaf("Key", key)
            .Leaf("UploadId", upload)
            .Leaf("PartNumberMarker", marker)
            .Leaf("MaxParts", max)
            .Leaf("IsTruncated", Bool(truncated))
            .Leaf("StorageClass", "STANDARD");
        if (truncated)
        {
            xml.Leaf("NextPartNumberMarker", parts[Math.Max(max - 1, 0)].Number);
        }
        OwnerElement(xml, "Initiator");
        OwnerElement(xml, "Owner");
        foreach (var part in parts.Take(max))
        {
            xml.Start("Part")
                .Leaf("PartNumber", part.Number)
                .Leaf("LastModified", S3Time.Iso8601(part.LastModified))
                .Leaf("ETag", Quoted(part.Etag))
                .Leaf("Size", part.Size)
                .End();
        }
        return S3Response.Xml(200, xml.Finish());
    }
}
