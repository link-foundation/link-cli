using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>An access key and its secret.</summary>
public sealed record S3Credentials(string AccessKey, string SecretKey)
{
    public override string ToString() => $"S3Credentials {{ AccessKey = {AccessKey}, SecretKey = <redacted> }}";
}

/// <summary>
/// What a verified request was signed with, for the signatures of the <c>aws-chunked</c> chunks that follow it.
/// </summary>
public sealed class SigV4Verified
{
    public required string AccessKey { get; init; }

    public required byte[] Key { get; init; }

    public required string Scope { get; init; }

    public required string AmzDate { get; init; }

    public required string Signature { get; init; }

    /// <summary><c>x-amz-content-sha256</c>, or <c>UNSIGNED-PAYLOAD</c> for presigned URLs.</summary>
    public required string PayloadHash { get; init; }

    /// <summary>The signature of the next <c>aws-chunked</c> chunk.</summary>
    public string ChunkSignature(string previous, ReadOnlySpan<byte> chunk)
    {
        var text = $"{SigV4.Algorithm}-PAYLOAD\n{AmzDate}\n{Scope}\n{previous}\n{SigV4.EmptySha256}\n{Digest.Sha256Hex(chunk)}";
        return Digest.Hex(Digest.HmacSha256(Key, Encoding.UTF8.GetBytes(text)));
    }

    /// <summary>The signature of the trailing headers of an <c>aws-chunked</c> body.</summary>
    public string TrailerSignature(string previous, string trailer)
    {
        var text = $"{SigV4.Algorithm}-TRAILER\n{AmzDate}\n{Scope}\n{previous}\n{Digest.Sha256Hex(Encoding.UTF8.GetBytes(trailer))}";
        return Digest.Hex(Digest.HmacSha256(Key, Encoding.UTF8.GetBytes(text)));
    }
}

/// <summary>
/// AWS Signature Version 4 for S3: verifying requests signed in the <c>Authorization</c> header or presigned in the
/// query, the signatures of <c>aws-chunked</c> bodies and their trailers, and signing requests of our own.
/// </summary>
public static class SigV4
{
    public const string Algorithm = "AWS4-HMAC-SHA256";
    public const string UnsignedPayload = "UNSIGNED-PAYLOAD";
    public const string StreamingPayload = "STREAMING-AWS4-HMAC-SHA256-PAYLOAD";
    public const string StreamingPayloadTrailer = "STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER";
    public const string StreamingUnsignedTrailer = "STREAMING-UNSIGNED-PAYLOAD-TRAILER";
    public const string EmptySha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    /// <summary>How far a request's date may be from the server clock.</summary>
    public const long MaxSkewMillis = 15 * 60 * 1000;

    /// <summary>The longest a presigned URL may live: seven days.</summary>
    public const long MaxExpiresSeconds = 7 * 24 * 60 * 60;

    private static byte[] Utf8(string text) => Encoding.UTF8.GetBytes(text);

    /// <summary>The key a request of <paramref name="date"/> (<c>YYYYMMDD</c>) in a region is signed with.</summary>
    public static byte[] SigningKey(string secret, string date, string region, string service)
    {
        var key = Digest.HmacSha256(Utf8($"AWS4{secret}"), Utf8(date));
        key = Digest.HmacSha256(key, Utf8(region));
        key = Digest.HmacSha256(key, Utf8(service));
        return Digest.HmacSha256(key, "aws4_request"u8);
    }

    /// <summary>
    /// The canonical query string: every pair decoded and re-encoded, sorted; <c>X-Amz-Signature</c> left out when
    /// <paramref name="presigned"/>.
    /// </summary>
    public static string CanonicalQuery(string rawQuery, bool presigned)
    {
        ArgumentNullException.ThrowIfNull(rawQuery);
        var pairs = new List<(string Name, string Value)>();
        foreach (var pair in rawQuery.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var equals = pair.IndexOf('=', StringComparison.Ordinal);
            var (rawName, rawValue) = equals < 0 ? (pair, "") : (pair[..equals], pair[(equals + 1)..]);
            var name = Descriptor.PercentDecode(rawName, true);
            if (presigned && name == "X-Amz-Signature")
            {
                continue;
            }
            var value = Descriptor.PercentDecode(rawValue, true);
            pairs.Add((Descriptor.PercentEncode(name, false), Descriptor.PercentEncode(value, false)));
        }
        pairs.Sort((left, right) =>
        {
            var order = string.CompareOrdinal(left.Name, right.Name);
            return order != 0 ? order : string.CompareOrdinal(left.Value, right.Value);
        });
        return string.Join('&', pairs.Select(pair => $"{pair.Name}={pair.Value}"));
    }

    /// <summary>The value of a header, its duplicates joined by commas.</summary>
    public static string? HeaderValue(IEnumerable<(string Name, string Value)> headers, string name)
    {
        ArgumentNullException.ThrowIfNull(headers);
        var values = headers
            .Where(header => header.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
            .Select(header => header.Value)
            .ToList();
        return values.Count > 0 ? string.Join(',', values) : null;
    }

    private static string TrimValue(string value) =>
        string.Join(' ', value.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));

    /// <summary>The canonical request whose hash is signed.</summary>
    public static string CanonicalRequest(
        string method,
        string rawPath,
        string canonicalQuery,
        IReadOnlyList<(string Name, string Value)> headers,
        IReadOnlyList<string> signedHeaders,
        string payloadHash)
    {
        ArgumentNullException.ThrowIfNull(signedHeaders);
        var path = Descriptor.PercentEncode(Descriptor.PercentDecode(rawPath, false), true);
        if (path.Length == 0)
        {
            path = "/";
        }
        var canonicalHeaders = new StringBuilder();
        foreach (var name in signedHeaders)
        {
            var value = HeaderValue(headers, name)
                ?? throw new S3Error("AccessDenied", 403, $"The header {name} is signed but missing.");
            canonicalHeaders.Append(name).Append(':').Append(TrimValue(value)).Append('\n');
        }
        return $"{method}\n{path}\n{canonicalQuery}\n{canonicalHeaders}\n{string.Join(';', signedHeaders)}\n{payloadHash}";
    }

    /// <summary><c>AWS4-HMAC-SHA256\n&lt;date&gt;\n&lt;scope&gt;\n&lt;hash of the canonical request&gt;</c>.</summary>
    public static string StringToSign(string amzDate, string scope, string canonicalRequest) =>
        $"{Algorithm}\n{amzDate}\n{scope}\n{Digest.Sha256Hex(Utf8(canonicalRequest))}";

    private static S3Error Malformed(string message) => new("AuthorizationHeaderMalformed", 400, message);

    private static S3Error Mismatch() => new(
        "SignatureDoesNotMatch",
        403,
        "The request signature we calculated does not match the signature you provided. Check your key and signing method.");

    private sealed record Claim(
        string AccessKey,
        string Date,
        string Region,
        string Service,
        IReadOnlyList<string> SignedHeaders,
        string Signature,
        string AmzDate);

    private static (string AccessKey, string Date, string Region, string Service) ParseCredential(string credential)
    {
        var parts = new List<string>();
        var rest = credential;
        for (var piece = 0; piece < 4; piece++)
        {
            var slash = rest.LastIndexOf('/');
            if (slash < 0)
            {
                throw Malformed("The credential is malformed.");
            }
            parts.Add(rest[(slash + 1)..]);
            rest = rest[..slash];
        }
        if (parts[0] != "aws4_request")
        {
            throw Malformed("The credential is malformed.");
        }
        return (rest, parts[3], parts[2], parts[1]);
    }

    private static Claim HeaderClaim(string value, IReadOnlyList<(string Name, string Value)> headers)
    {
        if (!value.StartsWith(Algorithm, StringComparison.Ordinal))
        {
            throw Malformed("Unsupported authorization type.");
        }
        string? credential = null, signed = null, signature = null;
        foreach (var field in value[Algorithm.Length..].Split(','))
        {
            var trimmed = field.Trim();
            var equals = trimmed.IndexOf('=', StringComparison.Ordinal);
            var (name, text) = equals < 0 ? ("", "") : (trimmed[..equals], trimmed[(equals + 1)..]);
            switch (name)
            {
                case "Credential": credential = text; break;
                case "SignedHeaders": signed = text; break;
                case "Signature": signature = text; break;
                default: break;
            }
        }
        if (credential is null || signed is null || signature is null)
        {
            throw Malformed("The authorization header is malformed.");
        }
        var (accessKey, date, region, service) = ParseCredential(credential);
        var amzDate = HeaderValue(headers, "x-amz-date") ?? HeaderValue(headers, "date")
            ?? throw new S3Error("AccessDenied", 403, "The request has no date.");
        if (S3Time.ParseAmzDate(amzDate) is null)
        {
            amzDate = S3Time.ParseRfc1123(amzDate) is { } millis
                ? S3Time.AmzDate(millis)
                : throw new S3Error("AccessDenied", 403, "The request date is malformed.");
        }
        return new Claim(accessKey, date, region, service, signed.Split(';'), signature, amzDate);
    }

    private static S3Error QueryError(string message) => new("AuthorizationQueryParametersError", 400, message);

    private static (Claim Claim, long Expires) QueryClaim(IReadOnlyList<(string Name, string Value)> query)
    {
        string Get(string name) =>
            query.FirstOrDefault(pair => pair.Name == name) is { Name: not null } found
                ? found.Value
                : throw QueryError($"Query-string authentication requires {name}.");
        if (Get("X-Amz-Algorithm") != Algorithm)
        {
            throw QueryError("X-Amz-Algorithm only supports \"AWS4-HMAC-SHA256\".");
        }
        var (accessKey, date, region, service) = ParseCredential(Get("X-Amz-Credential"));
        if (!long.TryParse(Get("X-Amz-Expires"), NumberStyles.None, CultureInfo.InvariantCulture, out var expires))
        {
            throw QueryError("X-Amz-Expires should be a number.");
        }
        if (expires > MaxExpiresSeconds)
        {
            throw QueryError("X-Amz-Expires must be less than a week (in seconds) that is 604800.");
        }
        var claim = new Claim(
            accessKey,
            date,
            region,
            service,
            Get("X-Amz-SignedHeaders").Split(';'),
            Get("X-Amz-Signature"),
            Get("X-Amz-Date"));
        return (claim, expires);
    }

    /// <summary>Whether the request carries a Signature Version 4 signature at all.</summary>
    public static bool IsSigned(IReadOnlyList<(string Name, string Value)> headers, IReadOnlyList<(string Name, string Value)> query) =>
        HeaderValue(headers, "authorization") is not null || query.Any(pair => pair.Name == "X-Amz-Signature");

    /// <summary>Verifies a request against the known credentials; <paramref name="query"/> holds the decoded pairs.</summary>
    public static SigV4Verified Verify(
        IReadOnlyList<S3Credentials> credentials,
        string method,
        string rawPath,
        string rawQuery,
        IReadOnlyList<(string Name, string Value)> query,
        IReadOnlyList<(string Name, string Value)> headers,
        long nowMillis)
    {
        ArgumentNullException.ThrowIfNull(credentials);
        var authorization = HeaderValue(headers, "authorization");
        var presigned = authorization is null;
        Claim claim;
        long? expires = null;
        if (presigned)
        {
            (claim, var seconds) = QueryClaim(query);
            expires = seconds;
        }
        else
        {
            claim = HeaderClaim(authorization!, headers);
        }
        var secret = credentials.FirstOrDefault(known => known.AccessKey == claim.AccessKey)
            ?? throw new S3Error(
                "InvalidAccessKeyId",
                403,
                "The AWS Access Key Id you provided does not exist in our records.");
        var signedAt = S3Time.ParseAmzDate(claim.AmzDate)
            ?? throw new S3Error("AccessDenied", 403, "The request date is malformed.");
        if (!claim.AmzDate.StartsWith(claim.Date, StringComparison.Ordinal))
        {
            throw Malformed("The credential date does not match the request date.");
        }
        if (expires is { } lifetime)
        {
            if (nowMillis + MaxSkewMillis < signedAt)
            {
                throw new S3Error("AccessDenied", 403, "Request is not valid yet");
            }
            if (nowMillis > signedAt + (lifetime * 1000))
            {
                throw new S3Error("AccessDenied", 403, "Request has expired");
            }
        }
        else if (Math.Abs(nowMillis - signedAt) > MaxSkewMillis)
        {
            throw new S3Error(
                "RequestTimeTooSkewed",
                403,
                "The difference between the request time and the server's time is too large.");
        }
        if (!claim.SignedHeaders.Contains("host"))
        {
            throw Malformed("The host header must be signed.");
        }
        var payloadHash = presigned
            ? query.FirstOrDefault(pair => pair.Name == "X-Amz-Content-Sha256") is { Name: not null } found
                ? found.Value
                : UnsignedPayload
            : HeaderValue(headers, "x-amz-content-sha256")
                ?? throw new S3Error(
                    "InvalidRequest",
                    400,
                    "Missing required header for this request: x-amz-content-sha256");
        var canonical = CanonicalRequest(
            method,
            rawPath,
            CanonicalQuery(rawQuery, presigned),
            headers,
            claim.SignedHeaders,
            payloadHash);
        var scope = $"{claim.Date}/{claim.Region}/{claim.Service}/aws4_request";
        var key = SigningKey(secret.SecretKey, claim.Date, claim.Region, claim.Service);
        var expected = Digest.Hex(Digest.HmacSha256(key, Utf8(StringToSign(claim.AmzDate, scope, canonical))));
        if (!ConstantTimeEquals(expected, claim.Signature))
        {
            throw Mismatch();
        }
        return new SigV4Verified
        {
            AccessKey = claim.AccessKey,
            Key = key,
            Scope = scope,
            AmzDate = claim.AmzDate,
            Signature = claim.Signature,
            PayloadHash = payloadHash,
        };
    }

    /// <summary>Compares without an early exit, so timing does not leak the signature.</summary>
    public static bool ConstantTimeEquals(string left, string right) =>
        CryptographicOperations.FixedTimeEquals(Utf8(left ?? ""), Utf8(right ?? ""));

    /// <summary>
    /// Signs a request: adds <c>x-amz-date</c>, <c>x-amz-content-sha256</c> and <c>authorization</c> to
    /// <paramref name="headers"/>, which must hold <c>host</c>.
    /// </summary>
    public static void Sign(
        S3Credentials credentials,
        string region,
        string method,
        string rawPath,
        string rawQuery,
        List<(string Name, string Value)> headers,
        string payloadHash,
        long nowMillis)
    {
        ArgumentNullException.ThrowIfNull(credentials);
        ArgumentNullException.ThrowIfNull(headers);
        var dateTime = S3Time.AmzDate(nowMillis);
        headers.RemoveAll(header => header.Name is "x-amz-date" or "x-amz-content-sha256" or "authorization");
        headers.Add(("x-amz-date", dateTime));
        headers.Add(("x-amz-content-sha256", payloadHash));
        var signed = headers
            .Select(header => header.Name.ToLowerInvariant())
            .Distinct()
            .Order(StringComparer.Ordinal)
            .ToList();
        var canonical = CanonicalRequest(method, rawPath, CanonicalQuery(rawQuery, false), headers, signed, payloadHash);
        var date = dateTime[..8];
        var scope = $"{date}/{region}/s3/aws4_request";
        var key = SigningKey(credentials.SecretKey, date, region, "s3");
        var signature = Digest.Hex(Digest.HmacSha256(key, Utf8(StringToSign(dateTime, scope, canonical))));
        headers.Add((
            "authorization",
            $"{Algorithm} Credential={credentials.AccessKey}/{scope}, SignedHeaders={string.Join(';', signed)}, Signature={signature}"));
    }

    /// <summary>The query string of a presigned URL for <paramref name="method"/> <paramref name="rawPath"/>.</summary>
    public static string Presign(
        S3Credentials credentials,
        string region,
        string method,
        string host,
        string rawPath,
        long expiresSeconds,
        long nowMillis)
    {
        ArgumentNullException.ThrowIfNull(credentials);
        var dateTime = S3Time.AmzDate(nowMillis);
        var date = dateTime[..8];
        var scope = $"{date}/{region}/s3/aws4_request";
        var query = string.Create(
            CultureInfo.InvariantCulture,
            $"X-Amz-Algorithm={Algorithm}&X-Amz-Credential={Descriptor.PercentEncode($"{credentials.AccessKey}/{scope}", false)}"
            + $"&X-Amz-Date={dateTime}&X-Amz-Expires={expiresSeconds}&X-Amz-SignedHeaders=host");
        var canonical = CanonicalRequest(
            method,
            rawPath,
            CanonicalQuery(query, false),
            [("host", host)],
            ["host"],
            UnsignedPayload);
        var key = SigningKey(credentials.SecretKey, date, region, "s3");
        var signature = Digest.Hex(Digest.HmacSha256(key, Utf8(StringToSign(dateTime, scope, canonical))));
        return $"{query}&X-Amz-Signature={signature}";
    }
}
