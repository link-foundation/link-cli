namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>ListObjectVersions (features specification, section 2.1).</summary>
public static partial class S3Api
{
    private static S3Response ListObjectVersions(Call call)
    {
        var request = call.Request;
        var prefix = request.QueryValue("prefix") ?? "";
        var delimiter = request.QueryValue("delimiter") ?? "";
        var keyMarker = request.QueryValue("key-marker") ?? "";
        var versionMarker = request.QueryValue("version-id-marker") ?? "";
        var url = request.QueryValue("encoding-type") == "url";
        string Encode(string text) => url ? Descriptor.PercentEncode(text, true) : text;
        var max = MaxKeysOf(request, "max-keys");
        var versions = call.Features.ListVersions(call.Bucket, prefix);
        var entries = new List<(ObjectVersion? Version, string? Common)>();
        var truncated = false;
        var rolledUp = delimiter.Length > 0 && keyMarker.EndsWith(delimiter, StringComparison.Ordinal);
        var passedMarker = versionMarker.Length == 0;
        foreach (var version in versions)
        {
            var order = string.CompareOrdinal(version.Key, keyMarker);
            if (keyMarker.Length > 0 && (order < 0 || (rolledUp && version.Key.StartsWith(keyMarker, StringComparison.Ordinal))))
            {
                continue;
            }
            if (keyMarker.Length > 0 && order == 0)
            {
                if (!passedMarker)
                {
                    passedMarker = version.VersionId == versionMarker;
                    continue;
                }
                if (versionMarker.Length == 0)
                {
                    continue;
                }
            }
            string? common = null;
            if (delimiter.Length > 0)
            {
                var at = version.Key.IndexOf(delimiter, prefix.Length, StringComparison.Ordinal);
                if (at >= 0)
                {
                    common = version.Key[..(at + delimiter.Length)];
                }
            }
            if (common is not null && entries.Count > 0 && entries[^1].Common == common)
            {
                continue;
            }
            if (entries.Count >= max)
            {
                truncated = true;
                break;
            }
            entries.Add(common is null ? (version, null) : (null, common));
        }
        var xml = new XmlWriter("ListVersionsResult");
        xml.Leaf("Name", call.Bucket)
            .Leaf("Prefix", Encode(prefix))
            .Leaf("KeyMarker", Encode(keyMarker))
            .Leaf("VersionIdMarker", versionMarker)
            .Leaf("MaxKeys", max);
        if (delimiter.Length > 0)
        {
            xml.Leaf("Delimiter", Encode(delimiter));
        }
        xml.Leaf("IsTruncated", Bool(truncated));
        if (truncated && entries.Count > 0)
        {
            var (last, lastCommon) = entries[^1];
            xml.Leaf("NextKeyMarker", Encode(last?.Key ?? lastCommon!));
            if (last is not null)
            {
                xml.Leaf("NextVersionIdMarker", last.VersionId);
            }
        }
        foreach (var (version, _) in entries)
        {
            if (version is null)
            {
                continue;
            }
            xml.Start(version.Marker ? "DeleteMarker" : "Version")
                .Leaf("Key", Encode(version.Key))
                .Leaf("VersionId", version.VersionId)
                .Leaf("IsLatest", Bool(version.IsLatest))
                .Leaf("LastModified", S3Time.Iso8601(version.Modified));
            if (!version.Marker)
            {
                xml.Leaf("ETag", Quoted(version.Info.Etag))
                    .Leaf("Size", version.Info.Size)
                    .Leaf("StorageClass", "STANDARD");
            }
            OwnerElement(xml, "Owner");
            xml.End();
        }
        foreach (var (_, common) in entries)
        {
            if (common is not null)
            {
                xml.Start("CommonPrefixes").Leaf("Prefix", Encode(common)).End();
            }
        }
        if (url)
        {
            xml.Leaf("EncodingType", "url");
        }
        return S3Response.Xml(200, xml.Finish());
    }
}
