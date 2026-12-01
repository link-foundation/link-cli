using System.Globalization;
using System.Net.Sockets;
using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// A remote S3 endpoint as an <see cref="IObjectStore"/>, so another <c>clink</c>, MinIO or any S3-compatible service
/// can be a replica (or the primary) of a <see cref="ReplicatedObjectStore"/>.
/// </summary>
/// <remarks>
/// Requests are signed with Signature Version 4 and sent over plain HTTP, one connection per request. S3 has no
/// request that returns the bytes of an uploaded part, so <see cref="ReadPart"/> is not implemented, and the part
/// sizes of remote multipart objects are not known.
/// </remarks>
public sealed class S3ClientStore : IObjectStore
{
    private const long MaxResponse = 5L * 1024 * 1024 * 1024;

    /// <summary><c>host:port</c>.</summary>
    private readonly string _authority;
    private readonly S3Credentials? _credentials;
    private readonly string _region;

    /// <summary><paramref name="endpoint"/> is <c>http://host:port</c> (TLS is left to a proxy).</summary>
    public S3ClientStore(string endpoint, S3Credentials? credentials, string region)
    {
        ArgumentNullException.ThrowIfNull(endpoint);
        ArgumentNullException.ThrowIfNull(region);
        if (!endpoint.StartsWith("http://", StringComparison.Ordinal))
        {
            throw S3Error.InvalidArgument("Only http:// S3 endpoints are supported.");
        }
        var authority = endpoint["http://".Length..].TrimEnd('/');
        if (authority.Length == 0 || authority.Contains('/', StringComparison.Ordinal))
        {
            throw S3Error.InvalidArgument("An S3 endpoint is http://host:port, without a path.");
        }
        _authority = authority;
        _credentials = credentials;
        _region = region;
    }

    /// <summary>How long a request may wait for the endpoint.</summary>
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(60);

    /// <summary><c>http://host:port</c>.</summary>
    public string Endpoint => $"http://{_authority}";

    private static string PathOf(string bucket, string key) =>
        bucket.Length == 0 ? "/" : key.Length == 0 ? $"/{bucket}" : $"/{bucket}/{Descriptor.PercentEncode(key, true)}";

    private (string Host, int Port) HostAndPort()
    {
        // host:port, or [v6]:port; the port defaults to 80.
        var colon = _authority.LastIndexOf(':');
        var bracket = _authority.LastIndexOf(']');
        if (colon > bracket
            && (_authority[0] != '[' || colon == bracket + 1)
            && int.TryParse(_authority[(colon + 1)..], NumberStyles.None, CultureInfo.InvariantCulture, out var port))
        {
            return (_authority[..colon].Trim('[', ']'), port);
        }
        return (_authority.Trim('[', ']'), 80);
    }

    /// <summary>Sends one request; S3 errors (also those in a 200 body) are thrown.</summary>
    private S3Response Send(
        string method,
        string path,
        IReadOnlyList<(string Name, string Value)> query,
        List<(string Name, string Value)> headers,
        byte[] body)
    {
        var rawQuery = string.Join(
            '&',
            query.Select(pair => $"{Descriptor.PercentEncode(pair.Name, false)}={Descriptor.PercentEncode(pair.Value, false)}"));
        headers.Add(("host", _authority));
        if (_credentials is not null)
        {
            SigV4.Sign(_credentials, _region, method, path, rawQuery, headers, Digest.Sha256Hex(body), ObjectStoreRules.NowMillis());
        }
        var target = rawQuery.Length == 0 ? path : $"{path}?{rawQuery}";
        var text = new StringBuilder($"{method} {target} HTTP/1.1\r\n");
        foreach (var (name, value) in headers)
        {
            text.Append(name).Append(": ").Append(value).Append("\r\n");
        }
        text.Append(CultureInfo.InvariantCulture, $"content-length: {body.Length}\r\nconnection: close\r\n\r\n");
        S3Response response;
        try
        {
            var (host, port) = HostAndPort();
            using var client = new TcpClient();
            var timeout = (int)Math.Min(int.MaxValue, Timeout.TotalMilliseconds);
            if (!client.ConnectAsync(host, port).Wait(timeout))
            {
                throw new IOException("the connection timed out");
            }
            client.NoDelay = true;
            using var stream = client.GetStream();
            stream.ReadTimeout = timeout;
            stream.WriteTimeout = timeout;
            stream.Write(Encoding.UTF8.GetBytes(text.ToString()));
            stream.Write(body);
            stream.Flush();
            response = S3Http.ReadResponse(new HttpReader(stream), method == "HEAD", MaxResponse);
        }
        catch (Exception error) when (error is IOException or SocketException or InvalidDataException or AggregateException)
        {
            var reason = error is AggregateException { InnerException: { } inner } ? inner.Message : error.Message;
            throw S3Error.Unavailable($"{Endpoint} is unreachable: {reason}");
        }
        var failed = response.Status >= 300 && response.Status != 304;
        var embedded = response.Status == 200 && response.Body.AsSpan().StartsWith("<?xml"u8) && IsErrorDocument(response.Body);
        if (failed || embedded)
        {
            throw ErrorOf(response, !path[1..].Contains('/', StringComparison.Ordinal));
        }
        return response;
    }

    private static bool IsErrorDocument(byte[] body)
    {
        try
        {
            return S3Xml.Parse(Encoding.UTF8.GetString(body)).Name == "Error";
        }
        catch (S3Error)
        {
            return false;
        }
    }

    private XmlElement Xml(string method, string path, IReadOnlyList<(string Name, string Value)> query, byte[] body) =>
        S3Xml.Parse(Encoding.UTF8.GetString(Send(method, path, query, [], body).Body));

    /// <summary>The S3 error of a failed response; a <c>HEAD</c> one has no body.</summary>
    private static S3Error ErrorOf(S3Response response, bool bucketLevel)
    {
        var text = Encoding.UTF8.GetString(response.Body);
        try
        {
            if (S3Xml.Parse(text).TextOf("Code") is { } code)
            {
                return new S3Error(code, response.Status, S3Xml.Parse(text).TextOf("Message") ?? "");
            }
        }
        catch (S3Error)
        {
            // Not an S3 error document: judged by the status.
        }
        return response.Status switch
        {
            404 when bucketLevel => S3Error.NoSuchBucket(),
            404 => S3Error.NoSuchKey(),
            412 => S3Error.PreconditionFailed(),
            var status => new S3Error($"Http{status}", status, text),
        };
    }

    private static string Etag(string? text) => (text ?? "").Trim().Trim('"');

    private static List<(string Name, string Value)> MetaHeaders(ObjectMeta meta)
    {
        var headers = new List<(string Name, string Value)>();
        if (meta.ContentType is { } contentType)
        {
            headers.Add(("content-type", contentType));
        }
        headers.AddRange(meta.User.Select(pair => ($"x-amz-meta-{pair.Name}", pair.Value)));
        headers.AddRange(meta.Headers);
        return headers;
    }

    /// <summary>The object a <c>HEAD</c> or <c>GET</c> response describes.</summary>
    private static ObjectInfo InfoOf(string key, S3Response response)
    {
        var user = new List<(string Name, string Value)>();
        var stored = new List<(string Name, string Value)>();
        foreach (var (rawName, value) in response.Headers)
        {
            var name = rawName.ToLowerInvariant();
            if (name.StartsWith("x-amz-meta-", StringComparison.Ordinal))
            {
                user.Add((name["x-amz-meta-".Length..], value));
            }
            else if (ObjectStoreRules.StoredHeaders.Contains(name)
                || (name.StartsWith("x-amz-checksum-", StringComparison.Ordinal) && name != "x-amz-checksum-type"))
            {
                stored.Add((name, value));
            }
        }
        var contentType = response.Header("content-type");
        var meta = new ObjectMeta
        {
            ContentType = contentType == "binary/octet-stream" ? null : contentType,
            User = user,
            Headers = stored,
        };
        long size = response.Body.Length;
        var range = response.Header("content-range");
        var slash = range?.LastIndexOf('/') ?? -1;
        if (slash >= 0 && long.TryParse(range![(slash + 1)..], NumberStyles.None, CultureInfo.InvariantCulture, out var total))
        {
            size = total;
        }
        else if (response.ContentLength is { } length)
        {
            size = length;
        }
        else if (long.TryParse(response.Header("content-length"), NumberStyles.None, CultureInfo.InvariantCulture, out var header))
        {
            size = header;
        }
        return new ObjectInfo
        {
            Key = key,
            Size = size,
            Etag = Etag(response.Header("etag")),
            LastModified = response.Header("last-modified") is { } modified ? S3Time.ParseRfc1123(modified) ?? 0 : 0,
            Meta = meta.Normalized(),
        };
    }

    private static long Number(XmlElement element, string name) =>
        long.TryParse(element.TextOf(name)?.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var value) ? value : 0;

    private static long Date(XmlElement element, string name) =>
        element.TextOf(name) is { } text ? S3Time.ParseIso8601(text) ?? 0 : 0;

    public IReadOnlyList<BucketInfo> ListBuckets()
    {
        var root = Xml("GET", "/", [], []);
        return (root.Child("Buckets")?.All("Bucket") ?? [])
            .Select(bucket => new BucketInfo(bucket.TextOf("Name") ?? "", Date(bucket, "CreationDate")))
            .ToList();
    }

    public void CreateBucket(string bucket) => Send("PUT", PathOf(bucket, ""), [], [], []);

    public void DeleteBucket(string bucket) => Send("DELETE", PathOf(bucket, ""), [], [], []);

    public BucketInfo HeadBucket(string bucket)
    {
        Send("HEAD", PathOf(bucket, ""), [], [], []);
        var created = ListBuckets().FirstOrDefault(info => info.Name == bucket)?.Created ?? 0;
        return new BucketInfo(bucket, created);
    }

    public ObjectInfo PutObject(string bucket, string key, ReadOnlyMemory<byte> data, ObjectMeta meta, WriteCondition condition)
    {
        ArgumentNullException.ThrowIfNull(meta);
        ArgumentNullException.ThrowIfNull(condition);
        var headers = MetaHeaders(meta);
        if (condition.IsIfAbsent)
        {
            headers.Add(("if-none-match", "*"));
        }
        else if (condition.IfMatchEtag is { } tag)
        {
            headers.Add(("if-match", $"\"{Etag(tag)}\""));
        }
        var response = Send("PUT", PathOf(bucket, key), [], headers, data.ToArray());
        return new ObjectInfo
        {
            Key = key,
            Size = data.Length,
            Etag = Etag(response.Header("etag")),
            LastModified = ObjectStoreRules.NowMillis(),
            Meta = meta,
        };
    }

    public ObjectInfo HeadObject(string bucket, string key) =>
        InfoOf(key, Send("HEAD", PathOf(bucket, key), [], [("x-amz-checksum-mode", "ENABLED")], []));

    public (ObjectInfo Info, byte[] Data) ReadObject(string bucket, string key, (long Start, long End)? range)
    {
        var headers = new List<(string Name, string Value)>();
        switch (range)
        {
            case ({ } start, { } end) when end > start:
                headers.Add(("range", $"bytes={start}-{end - 1}"));
                break;
            case not null:
                return (HeadObject(bucket, key), []);
            default:
                headers.Add(("x-amz-checksum-mode", "ENABLED"));
                break;
        }
        var response = Send("GET", PathOf(bucket, key), [], headers, []);
        return (InfoOf(key, response), response.Body);
    }

    public void DeleteObject(string bucket, string key) => Send("DELETE", PathOf(bucket, key), [], [], []);

    public IReadOnlyList<ObjectInfo> ListObjects(string bucket, string prefix)
    {
        var objects = new List<ObjectInfo>();
        string? token = null;
        while (true)
        {
            var query = new List<(string Name, string Value)> { ("list-type", "2"), ("prefix", prefix) };
            if (token is not null)
            {
                query.Add(("continuation-token", token));
            }
            var root = Xml("GET", PathOf(bucket, ""), query, []);
            objects.AddRange(root.All("Contents").Select(item => new ObjectInfo
            {
                Key = item.TextOf("Key") ?? "",
                Size = Number(item, "Size"),
                Etag = Etag(item.TextOf("ETag")),
                LastModified = Date(item, "LastModified"),
            }));
            if (root.TextOf("NextContinuationToken") is { } next && root.TextOf("IsTruncated") == "true")
            {
                token = next;
                continue;
            }
            return objects;
        }
    }

    public string CreateUpload(string bucket, string key, ObjectMeta meta)
    {
        ArgumentNullException.ThrowIfNull(meta);
        var response = Send("POST", PathOf(bucket, key), [("uploads", "")], MetaHeaders(meta), []);
        return S3Xml.Parse(Encoding.UTF8.GetString(response.Body)).TextOf("UploadId")
            ?? throw S3Error.Internal("The endpoint returned no UploadId.");
    }

    public string UploadPart(string bucket, string key, string uploadId, int number, ReadOnlyMemory<byte> data)
    {
        var query = new List<(string Name, string Value)>
        {
            ("partNumber", number.ToString(CultureInfo.InvariantCulture)),
            ("uploadId", uploadId),
        };
        return Etag(Send("PUT", PathOf(bucket, key), query, [], data.ToArray()).Header("etag"));
    }

    public IReadOnlyList<PartInfo> ListParts(string bucket, string key, string uploadId)
    {
        var parts = new List<PartInfo>();
        var marker = "0";
        while (true)
        {
            var root = Xml("GET", PathOf(bucket, key), [("part-number-marker", marker), ("uploadId", uploadId)], []);
            parts.AddRange(root.All("Part").Select(part => new PartInfo(
                (int)Math.Clamp(Number(part, "PartNumber"), 0, int.MaxValue),
                Etag(part.TextOf("ETag")),
                Number(part, "Size"),
                Date(part, "LastModified"))));
            if (root.TextOf("NextPartNumberMarker") is { } next && root.TextOf("IsTruncated") == "true")
            {
                marker = next;
                continue;
            }
            return parts;
        }
    }

    public byte[] ReadPart(string bucket, string key, string uploadId, int number) =>
        throw S3Error.NotImplemented("S3 has no request that returns the bytes of an uploaded part.");

    public ObjectInfo CompleteUpload(string bucket, string key, string uploadId, IReadOnlyList<(int Number, string Etag)> parts)
    {
        ArgumentNullException.ThrowIfNull(parts);
        var body = new StringBuilder("<CompleteMultipartUpload>");
        foreach (var (number, tag) in parts)
        {
            body.Append(CultureInfo.InvariantCulture, $"<Part><PartNumber>{number}</PartNumber><ETag>\"{S3Xml.Escape(Etag(tag))}\"</ETag></Part>");
        }
        body.Append("</CompleteMultipartUpload>");
        Xml("POST", PathOf(bucket, key), [("uploadId", uploadId)], Encoding.UTF8.GetBytes(body.ToString()));
        return HeadObject(bucket, key);
    }

    public void AbortUpload(string bucket, string key, string uploadId) =>
        Send("DELETE", PathOf(bucket, key), [("uploadId", uploadId)], [], []);

    public IReadOnlyList<UploadInfo> ListUploads(string bucket)
    {
        var uploads = new List<UploadInfo>();
        var (keyMarker, idMarker) = ("", "");
        while (true)
        {
            var query = new List<(string Name, string Value)>
            {
                ("key-marker", keyMarker),
                ("upload-id-marker", idMarker),
                ("uploads", ""),
            };
            var root = Xml("GET", PathOf(bucket, ""), query, []);
            uploads.AddRange(root.All("Upload").Select(upload =>
                new UploadInfo(upload.TextOf("Key") ?? "", upload.TextOf("UploadId") ?? "", Date(upload, "Initiated"))));
            if (root.TextOf("IsTruncated") != "true")
            {
                return uploads;
            }
            keyMarker = root.TextOf("NextKeyMarker") ?? "";
            idMarker = root.TextOf("NextUploadIdMarker") ?? "";
        }
    }
}
