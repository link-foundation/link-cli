using System.Runtime.CompilerServices;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// Routing with the features of the specification: replicated requests, reserved keys and metadata, the bucket
/// policy, bucket configurations and ACLs.
/// </summary>
public static partial class S3Api
{
    /// <summary>
    /// One request on its way through the API: <c>Store</c> runs the plain operations (the raw store for a
    /// replicated request), <c>Features</c> the versioning, tag and configuration logic over the same data.
    /// </summary>
    private sealed record Call(
        IObjectStore Store,
        FeatureObjectStore Features,
        S3ApiSettings Settings,
        S3Request Request,
        string Bucket,
        string Key,
        bool Replicated);

    private const string ReservedMessage = "Keys starting with .clink/ are reserved.";

    private static readonly ConditionalWeakTable<IObjectStore, Dictionary<(string Bucket, string Name), (string Etag, object? Value)>> ConfigCache = [];

    private static S3Error MethodNotAllowed() =>
        new("MethodNotAllowed", 405, "The specified method is not allowed against this resource.");

    private static S3Error AccessDenied() => new("AccessDenied", 403, "Access Denied");

    private static S3Error Reserved() => S3Error.InvalidArgument(ReservedMessage);

    /// <summary>Whether a request carries <c>x-clink-replicated: 1</c>.</summary>
    private static bool MarkedReplicated(S3Request request) =>
        request.Header(ClinkMeta.ReplicatedHeader)?.Trim() == "1";

    private static bool IsClinkMetaHeader(string name) =>
        name.StartsWith("x-amz-meta-" + ClinkMeta.MetaPrefix, StringComparison.OrdinalIgnoreCase);

    private static S3Response Serve(IObjectStore store, S3ApiSettings settings, S3Request request)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(settings);
        var (bucket, key) = Address(request, settings);
        var features = store as FeatureObjectStore ?? new FeatureObjectStore(store);
        if (MarkedReplicated(request))
        {
            if (!request.Authenticated)
            {
                throw AccessDenied();
            }
            var target = store.Raw() ?? store;
            target.Replicated(true);
            try
            {
                var raw = features.Inner == target ? features : new FeatureObjectStore(target);
                return Route(new Call(target, raw, settings, request, bucket, key, true));
            }
            finally
            {
                target.Replicated(false);
            }
        }
        if (request.Method == "OPTIONS")
        {
            return Preflight(features, request, bucket);
        }
        request.Headers.RemoveAll(pair => IsClinkMetaHeader(pair.Name));
        var cors = ActualCors(features, request, bucket);
        S3Response response;
        try
        {
            response = Route(new Call(features, features, settings, request, bucket, key, false));
        }
        catch (Exception exception)
        {
            response = ErrorResponse(S3Error.From(exception), request.RawPath, "");
        }
        response.Headers.RemoveAll(pair => IsClinkMetaHeader(pair.Name));
        if (cors is not null)
        {
            response.Headers.AddRange(cors);
        }
        return response;
    }

    /// <summary>
    /// A bucket configuration, parsed and cached by the ETag of its hidden entry; null when there is none, the
    /// bucket is missing or the stored document no longer parses.
    /// </summary>
    private static T? Config<T>(FeatureObjectStore features, string bucket, string name, Func<string, T> parse)
        where T : class
    {
        var store = features.Inner;
        var cache = ConfigCache.GetOrCreateValue(store);
        ObjectInfo info;
        try
        {
            info = store.HeadObject(bucket, ClinkMeta.ConfigKey(name));
        }
        catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error) || error.Code is "NoSuchBucket" or "InvalidBucketName")
        {
            lock (cache)
            {
                cache.Remove((bucket, name));
            }
            return null;
        }
        lock (cache)
        {
            if (cache.TryGetValue((bucket, name), out var cached) && cached.Etag == info.Etag)
            {
                return cached.Value as T;
            }
        }
        T? value;
        try
        {
            var (_, data) = store.ReadObject(bucket, ClinkMeta.ConfigKey(name), null);
            value = parse(System.Text.Encoding.UTF8.GetString(data));
        }
        catch (S3Error error) when (ClinkMeta.IsNoSuchKey(error) || error.Status == 400)
        {
            value = null;
        }
        lock (cache)
        {
            cache[(bucket, name)] = (info.Etag, value);
        }
        return value;
    }

    /// <summary>
    /// Checks the bucket policy for <paramref name="action"/> on the bucket or on <paramref name="key"/>; a null
    /// action is one no policy can grant. Replicated requests skip the policy.
    /// </summary>
    private static void Authorize(Call call, string? action, string? bucket = null, string? key = null)
    {
        if (call.Replicated)
        {
            return;
        }
        var request = call.Request;
        bucket ??= call.Bucket;
        key ??= call.Key;
        var policy = action is null ? null : Config(call.Features, bucket, "policy", text => BucketPolicy.Parse(text, bucket));
        var verdict = PolicyVerdict.None;
        if (policy is not null && action is not null)
        {
            verdict = policy.Evaluate(new PolicyRequest
            {
                Action = action,
                Resource = key.Length == 0 ? $"arn:aws:s3:::{bucket}" : $"arn:aws:s3:::{bucket}/{key}",
                AccessKey = request.Authenticated ? request.AccessKey : null,
                Secure = request.Secure,
                SourceIp = request.RemoteAddress,
                Prefix = key.Length == 0 ? request.QueryValue("prefix") : null,
            });
        }
        if (verdict == PolicyVerdict.Deny || (!request.Authenticated && verdict != PolicyVerdict.Allow))
        {
            throw AccessDenied();
        }
    }

    private static S3Response Route(Call call)
    {
        var request = call.Request;
        if (call.Bucket.Length == 0)
        {
            if (request.Method != "GET")
            {
                throw MethodNotAllowed();
            }
            if (!request.Authenticated)
            {
                throw AccessDenied();
            }
            return ListBuckets(call.Store);
        }
        if (call.Key.Length == 0)
        {
            return BucketOperation(call);
        }
        if (!call.Replicated && request.Method is "PUT" or "POST" or "DELETE" && ClinkMeta.IsReserved(call.Key))
        {
            throw Reserved();
        }
        if (request.HasQuery("tagging"))
        {
            return ObjectTagging(call);
        }
        if (request.HasQuery("acl"))
        {
            return Acl(call, "s3:GetObjectAcl", "s3:PutObjectAcl", () => call.Features.HeadObject(call.Bucket, call.Key));
        }
        return ObjectOperation(call);
    }

    private static S3Response BucketOperation(Call call)
    {
        var (request, store, bucket) = (call.Request, call.Store, call.Bucket);
        if (UnsupportedBucketResources.FirstOrDefault(request.HasQuery) is { } name)
        {
            Authorize(call, null);
            throw S3Error.NotImplemented($"The bucket {name} subresource is not supported.");
        }
        if (request.HasQuery("policy"))
        {
            return PolicyOperation(call);
        }
        if (request.HasQuery("versioning"))
        {
            return VersioningOperation(call);
        }
        if (request.HasQuery("cors"))
        {
            return ConfigOperation(
                call,
                "cors",
                ("s3:GetBucketCORS", "s3:PutBucketCORS"),
                text => CorsConfiguration.Parse(text),
                new S3Error("NoSuchCORSConfiguration", 404, "The CORS configuration does not exist"));
        }
        if (request.HasQuery("lifecycle"))
        {
            return ConfigOperation(
                call,
                "lifecycle",
                ("s3:GetLifecycleConfiguration", "s3:PutLifecycleConfiguration"),
                text => LifecycleConfiguration.Parse(text),
                new S3Error("NoSuchLifecycleConfiguration", 404, "The lifecycle configuration does not exist"));
        }
        if (request.HasQuery("tagging"))
        {
            return ConfigOperation(
                call,
                "tagging",
                ("s3:GetBucketTagging", "s3:PutBucketTagging"),
                text => ObjectTags.ParseXml(text, ObjectTags.MaxBucketTags),
                new S3Error("NoSuchTagSet", 404, "The TagSet does not exist"));
        }
        if (request.HasQuery("acl"))
        {
            return Acl(call, "s3:GetBucketAcl", "s3:PutBucketAcl", () => store.HeadBucket(bucket));
        }
        switch (request.Method)
        {
            case "PUT" when request.Query.Count == 0:
                if (!request.Authenticated)
                {
                    throw AccessDenied();
                }
                Authorize(call, "s3:CreateBucket");
                store.CreateBucket(bucket);
                return new S3Response(200).WithHeader("Location", $"/{bucket}");
            case "DELETE" when request.Query.Count == 0:
                Authorize(call, "s3:DeleteBucket");
                call.Features.DeleteBucket(bucket);
                return new S3Response(204);
            case "HEAD":
                Authorize(call, "s3:ListBucket");
                store.HeadBucket(bucket);
                return new S3Response(200).WithHeader("x-amz-bucket-region", call.Settings.Region);
            case "POST" when request.HasQuery("delete"):
                return DeleteObjects(call);
            case "GET" when request.HasQuery("location"):
                Authorize(call, "s3:GetBucketLocation");
                store.HeadBucket(bucket);
                var region = call.Settings.Region == "us-east-1" ? "" : call.Settings.Region;
                return S3Response.Xml(200, new XmlWriter("LocationConstraint").Raw(S3Xml.Escape(region)).Finish());
            case "GET" when request.HasQuery("uploads"):
                Authorize(call, "s3:ListBucketMultipartUploads");
                return ListUploads(store, request, bucket, !call.Replicated);
            case "GET" when request.HasQuery("versions"):
                Authorize(call, "s3:ListBucketVersions");
                return ListObjectVersions(call);
            case "GET":
                Authorize(call, "s3:ListBucket");
                return ListObjects(store, request, bucket, !call.Replicated);
            default:
                Authorize(call, null);
                throw MethodNotAllowed();
        }
    }

    /// <summary>Get/Put/DeleteBucketPolicy: authenticated requests only, never denied by the policy itself.</summary>
    private static S3Response PolicyOperation(Call call)
    {
        var (request, features, bucket) = (call.Request, call.Features, call.Bucket);
        if (!request.Authenticated)
        {
            throw AccessDenied();
        }
        switch (request.Method)
        {
            case "GET":
                var document = features.GetConfig(bucket, "policy")
                    ?? throw new S3Error("NoSuchBucketPolicy", 404, "The bucket policy does not exist");
                return new S3Response(200).WithHeader("Content-Type", "application/json").WithBody(document);
            case "PUT":
                if (request.Body.Length > BucketPolicy.MaxSize)
                {
                    throw BucketPolicy.Malformed("Policy exceeds the maximum allowed document size.");
                }
                var text = BodyText(request);
                BucketPolicy.Parse(text, bucket);
                features.PutConfig(bucket, "policy", text, "application/json");
                return new S3Response(200);
            case "DELETE":
                features.DeleteConfig(bucket, "policy");
                return new S3Response(204);
            default:
                throw MethodNotAllowed();
        }
    }

    private static S3Response VersioningOperation(Call call)
    {
        var (request, features, bucket) = (call.Request, call.Features, call.Bucket);
        switch (request.Method)
        {
            case "GET":
                Authorize(call, "s3:GetBucketVersioning");
                return S3Response.Xml(200, features.GetVersioning(bucket));
            case "PUT":
                Authorize(call, "s3:PutBucketVersioning");
                features.PutVersioning(bucket, BodyText(request));
                return new S3Response(200);
            default:
                Authorize(call, null);
                throw MethodNotAllowed();
        }
    }

    /// <summary>A bucket configuration sub-resource: the document is checked by <paramref name="check"/> and kept as sent.</summary>
    private static S3Response ConfigOperation(
        Call call,
        string name,
        (string Get, string Put) actions,
        Func<string, object> check,
        S3Error missing)
    {
        var (request, features, bucket) = (call.Request, call.Features, call.Bucket);
        switch (request.Method)
        {
            case "GET":
                Authorize(call, actions.Get);
                return S3Response.Xml(200, features.GetConfig(bucket, name) ?? throw missing);
            case "PUT":
                Authorize(call, actions.Put);
                var text = BodyText(request);
                check(text);
                features.PutConfig(bucket, name, text, "application/xml");
                return new S3Response(200);
            case "DELETE":
                Authorize(call, actions.Put);
                features.DeleteConfig(bucket, name);
                return new S3Response(204);
            default:
                Authorize(call, null);
                throw MethodNotAllowed();
        }
    }

    /// <summary>Get/PutBucketAcl and Get/PutObjectAcl: the owner always has <c>FULL_CONTROL</c>, nothing else is granted.</summary>
    private static S3Response Acl(Call call, string getAction, string putAction, Action exists)
    {
        var request = call.Request;
        switch (request.Method)
        {
            case "GET":
                Authorize(call, getAction);
                exists();
                var xml = new XmlWriter("AccessControlPolicy");
                xml.Start("Owner").Leaf("ID", Owner).Leaf("DisplayName", Owner).End();
                xml.Start("AccessControlList").Start("Grant");
                xml.Raw("<Grantee xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xsi:type=\"CanonicalUser\">");
                xml.Leaf("ID", Owner).Leaf("DisplayName", Owner);
                xml.Raw("</Grantee>");
                xml.Leaf("Permission", "FULL_CONTROL");
                return S3Response.Xml(200, xml.Finish());
            case "PUT":
                Authorize(call, putAction);
                exists();
                var canned = request.Header("x-amz-acl")?.Trim();
                var grants = request.Headers.Any(pair => pair.Name.StartsWith("x-amz-grant-", StringComparison.Ordinal));
                if (grants || request.Body.Length > 0 || canned is not (null or "private" or "bucket-owner-full-control"))
                {
                    throw new S3Error("AccessControlListNotSupported", 400, "The bucket does not allow ACLs");
                }
                return new S3Response(200);
            default:
                Authorize(call, null);
                throw MethodNotAllowed();
        }
    }

    /// <summary>Get/Put/DeleteObjectTagging on the current object or on <c>?versionId</c>.</summary>
    private static S3Response ObjectTagging(Call call)
    {
        var (request, features, bucket, key) = (call.Request, call.Features, call.Bucket, call.Key);
        var version = request.QueryValue("versionId");
        string Action(string verb) => version is null ? $"s3:{verb}ObjectTagging" : $"s3:{verb}ObjectVersionTagging";
        S3Response Answer(S3Response response, string? versionId) =>
            versionId is null ? response : response.WithHeader("x-amz-version-id", versionId);
        switch (request.Method)
        {
            case "GET":
                Authorize(call, Action("Get"));
                var (tags, answered) = features.GetTags(bucket, key, version);
                return Answer(S3Response.Xml(200, ObjectTags.Xml(tags)), answered);
            case "PUT":
                Authorize(call, Action("Put"));
                var parsed = ObjectTags.ParseXml(BodyText(request), ObjectTags.MaxObjectTags);
                return Answer(new S3Response(200), features.SetTags(bucket, key, version, parsed));
            case "DELETE":
                Authorize(call, Action("Delete"));
                return Answer(new S3Response(204), features.SetTags(bucket, key, version, null));
            default:
                Authorize(call, null);
                throw MethodNotAllowed();
        }
    }
}
