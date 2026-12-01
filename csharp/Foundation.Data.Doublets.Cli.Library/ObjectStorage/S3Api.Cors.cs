namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>CORS preflight and the CORS headers of actual requests (features specification, section 4.2).</summary>
public static partial class S3Api
{
    private static CorsConfiguration? CorsOf(FeatureObjectStore features, string bucket) =>
        Config(features, bucket, "cors", CorsConfiguration.Parse);

    /// <summary>An <c>OPTIONS</c> preflight, never authenticated.</summary>
    private static S3Response Preflight(FeatureObjectStore features, S3Request request, string bucket)
    {
        var origin = request.Header("origin");
        var method = request.Header("access-control-request-method");
        if (bucket.Length == 0 || origin is null || method is null)
        {
            throw new S3Error("BadRequest", 400, "Insufficient information. Origin request header needed.");
        }
        features.Inner.HeadBucket(bucket);
        var requested = request.Header("access-control-request-headers") is { } list
            ? list.Split(',').Select(name => name.Trim()).Where(name => name.Length > 0).ToList()
            : null;
        if (CorsOf(features, bucket)?.Find(origin, method.Trim(), requested) is not var (rule, pattern))
        {
            throw new S3Error("AccessForbidden", 403, CorsConfiguration.ForbiddenMessage);
        }
        var response = new S3Response(200);
        response.Headers.AddRange(CorsConfiguration.Headers(rule, pattern, origin, requested));
        return response;
    }

    /// <summary>The CORS headers of a request with an <c>Origin</c> on a bucket with a matching rule, or null.</summary>
    private static List<(string Name, string Value)>? ActualCors(FeatureObjectStore features, S3Request request, string bucket)
    {
        if (bucket.Length == 0 || request.Header("origin") is not { } origin)
        {
            return null;
        }
        try
        {
            return CorsOf(features, bucket)?.Find(origin, request.Method, null) is var (rule, pattern)
                ? CorsConfiguration.Headers(rule, pattern, origin, null)
                : null;
        }
        catch (S3Error)
        {
            return null;
        }
    }
}
