using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// AWS Signature Version 2, the legacy scheme S3 still accepts and many tools still use:
/// <c>Authorization: AWS &lt;key&gt;:&lt;signature&gt;</c> headers and the <c>AWSAccessKeyId</c>/<c>Signature</c>/
/// <c>Expires</c> presigned URLs. The signature is a base64 HMAC-SHA1 over the method, <c>Content-MD5</c>,
/// <c>Content-Type</c>, the date (or expiry), the <c>x-amz-*</c> headers and the resource with its sub-resources.
/// </summary>
public static class SigV2
{
    /// <summary>The query parameters that belong to the signed resource.</summary>
    private static readonly HashSet<string> SubResources = new(StringComparer.Ordinal)
    {
        "accelerate", "acl", "analytics", "cors", "defaultObjectAcl", "delete", "inventory", "legal-hold",
        "lifecycle", "location", "logging", "metrics", "notification", "object-lock", "partNumber", "policy",
        "replication", "requestPayment", "response-cache-control", "response-content-disposition",
        "response-content-encoding", "response-content-language", "response-content-type", "response-expires",
        "restore", "retention", "select", "select-type", "storageClass", "tagging", "torrent", "uploadId", "uploads",
        "versionId", "versioning", "versions", "website", "encryption", "ownershipControls", "publicAccessBlock",
        "intelligent-tiering",
    };

    /// <summary>HMAC-SHA1 (RFC 2104) of <paramref name="message"/> under <paramref name="key"/>.</summary>
    public static byte[] HmacSha1(ReadOnlySpan<byte> key, ReadOnlySpan<byte> message) => HMACSHA1.HashData(key, message);

    /// <summary>Whether the request is signed with Signature Version 2.</summary>
    public static bool IsSigned(IReadOnlyList<(string Name, string Value)> headers, IReadOnlyList<(string Name, string Value)> query)
    {
        ArgumentNullException.ThrowIfNull(query);
        return (SigV4.HeaderValue(headers, "authorization")?.StartsWith("AWS ", StringComparison.Ordinal) ?? false)
            || (query.Any(pair => pair.Name == "AWSAccessKeyId") && query.Any(pair => pair.Name == "Signature"));
    }

    /// <summary>
    /// <c>/&lt;bucket&gt;&lt;path&gt;?&lt;sub-resources&gt;</c>: <paramref name="resourcePath"/> is the path as sent,
    /// already prefixed with the bucket for virtual-hosted requests.
    /// </summary>
    public static string CanonicalResource(string resourcePath, string rawQuery)
    {
        ArgumentNullException.ThrowIfNull(resourcePath);
        ArgumentNullException.ThrowIfNull(rawQuery);
        var pairs = new List<(string Name, string? Value)>();
        foreach (var pair in rawQuery.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var equals = pair.IndexOf('=', StringComparison.Ordinal);
            var (rawName, rawValue) = equals < 0 ? (pair, null) : (pair[..equals], pair[(equals + 1)..]);
            var name = Descriptor.PercentDecode(rawName, true);
            if (SubResources.Contains(name))
            {
                pairs.Add((name, rawValue is null ? null : Descriptor.PercentDecode(rawValue, true)));
            }
        }
        pairs.Sort((left, right) =>
        {
            var order = string.CompareOrdinal(left.Name, right.Name);
            return order != 0 ? order
                : left.Value is null ? (right.Value is null ? 0 : -1)
                : right.Value is null ? 1
                : string.CompareOrdinal(left.Value, right.Value);
        });
        var resource = new StringBuilder(resourcePath.Length == 0 ? "/" : resourcePath);
        for (var index = 0; index < pairs.Count; index++)
        {
            resource.Append(index == 0 ? '?' : '&').Append(pairs[index].Name);
            if (pairs[index].Value is { } value)
            {
                resource.Append('=').Append(value);
            }
        }
        return resource.ToString();
    }

    /// <summary>
    /// The string a Signature Version 2 request signs; <paramref name="date"/> is the <c>Date</c> header (empty when
    /// <c>x-amz-date</c> is sent) or the expiry of a presigned URL.
    /// </summary>
    public static string StringToSign(string method, IReadOnlyList<(string Name, string Value)> headers, string date, string resource)
    {
        ArgumentNullException.ThrowIfNull(headers);
        string Value(string name) => SigV4.HeaderValue(headers, name)?.Trim() ?? "";
        var amz = new List<(string Name, string Value)>();
        foreach (var (rawName, value) in headers)
        {
            var name = rawName.ToLowerInvariant();
            if (!name.StartsWith("x-amz-", StringComparison.Ordinal))
            {
                continue;
            }
            var at = amz.FindIndex(known => known.Name == name);
            if (at >= 0)
            {
                amz[at] = (name, $"{amz[at].Value},{value.Trim()}");
            }
            else
            {
                amz.Add((name, value.Trim()));
            }
        }
        amz.Sort((left, right) =>
        {
            var order = string.CompareOrdinal(left.Name, right.Name);
            return order != 0 ? order : string.CompareOrdinal(left.Value, right.Value);
        });
        var text = new StringBuilder();
        text.Append(method).Append('\n').Append(Value("content-md5")).Append('\n').Append(Value("content-type")).Append('\n')
            .Append(date).Append('\n');
        foreach (var (name, value) in amz)
        {
            text.Append(name).Append(':').Append(value).Append('\n');
        }
        text.Append(resource);
        return text.ToString();
    }

    /// <summary>The base64 signature of <paramref name="stringToSign"/> under <paramref name="secret"/>.</summary>
    public static string Signature(string secret, string stringToSign) =>
        Digest.Base64(HmacSha1(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(stringToSign)));

    /// <summary>Verifies a Signature Version 2 request and returns its access key.</summary>
    public static string Verify(
        IReadOnlyList<S3Credentials> credentials,
        string method,
        string resourcePath,
        string rawQuery,
        IReadOnlyList<(string Name, string Value)> query,
        IReadOnlyList<(string Name, string Value)> headers,
        long nowMillis)
    {
        ArgumentNullException.ThrowIfNull(credentials);
        ArgumentNullException.ThrowIfNull(query);
        string? Get(string name) => query.FirstOrDefault(pair => pair.Name == name) is { Name: not null } found ? found.Value : null;
        string accessKey, claimed, date;
        if (SigV4.HeaderValue(headers, "authorization") is { } authorization)
        {
            var rest = authorization.StartsWith("AWS ", StringComparison.Ordinal) ? authorization[4..].Trim() : null;
            var colon = rest?.LastIndexOf(':') ?? -1;
            if (rest is null || colon < 0)
            {
                throw new S3Error("AuthorizationHeaderMalformed", 400, "The authorization header is malformed.");
            }
            (accessKey, claimed) = (rest[..colon], rest[(colon + 1)..]);
            long? signedAt;
            if (SigV4.HeaderValue(headers, "x-amz-date") is { } amz)
            {
                signedAt = S3Time.ParseRfc1123(amz.Trim()) ?? S3Time.ParseAmzDate(amz.Trim());
                date = "";
            }
            else
            {
                date = (SigV4.HeaderValue(headers, "date") ?? "").Trim();
                signedAt = S3Time.ParseRfc1123(date);
            }
            if (signedAt is not { } at)
            {
                throw new S3Error("AccessDenied", 403, "The request has no date.");
            }
            if (Math.Abs(nowMillis - at) > SigV4.MaxSkewMillis)
            {
                throw new S3Error(
                    "RequestTimeTooSkewed",
                    403,
                    "The difference between the request time and the server's time is too large.");
            }
        }
        else
        {
            static S3Error Missing() => new(
                "AuthorizationQueryParametersError",
                400,
                "Query-string authentication requires AWSAccessKeyId, Signature and Expires.");
            var expires = Get("Expires") ?? throw Missing();
            if (!long.TryParse(expires, NumberStyles.None, CultureInfo.InvariantCulture, out var seconds))
            {
                throw Missing();
            }
            if (nowMillis / 1000 > seconds)
            {
                throw new S3Error("AccessDenied", 403, "Request has expired");
            }
            accessKey = Get("AWSAccessKeyId") ?? throw Missing();
            claimed = Get("Signature") ?? throw Missing();
            date = expires;
        }
        var secret = credentials.FirstOrDefault(known => known.AccessKey == accessKey)
            ?? throw new S3Error(
                "InvalidAccessKeyId",
                403,
                "The AWS Access Key Id you provided does not exist in our records.");
        var resource = CanonicalResource(resourcePath, rawQuery);
        var expected = Signature(secret.SecretKey, StringToSign(method, headers, date, resource));
        if (!SigV4.ConstantTimeEquals(expected, claimed))
        {
            throw new S3Error(
                "SignatureDoesNotMatch",
                403,
                "The request signature we calculated does not match the signature you provided. Check your key and signing method.");
        }
        return accessKey;
    }
}
