using System.Text;
using Foundation.Data.Doublets.Cli.ObjectStorage;
using static Foundation.Data.Doublets.Cli.Tests.ObjectStoreConformance;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>
/// The bucket features through the REST API (features specification, section 2): versioning, tagging, bucket
/// policies, CORS and lifecycle rules, kept as hidden keys of the catalog.
/// </summary>
public class S3FeatureTests
{
    private static S3Response Call(IObjectStore store, string method, string target, string body = "", bool anonymous = false, params (string, string)[] headers)
    {
        var split = target.IndexOf('?', StringComparison.Ordinal);
        var (rawPath, rawQuery) = split < 0 ? (target, "") : (target[..split], target[(split + 1)..]);
        var request = new S3Request
        {
            Method = method,
            RawPath = rawPath,
            RawQuery = rawQuery,
            Query = S3Http.ParseQuery(rawQuery),
            Headers = [("host", "localhost"), .. headers],
            Body = Bytes(body),
            KeepAlive = true,
            Authenticated = !anonymous,
        };
        return S3Api.Handle(store, new S3ApiSettings(), request);
    }

    private static string Text(S3Response response) => Encoding.UTF8.GetString(response.Body);

    private static List<string> Visible(IObjectStore store, string bucket) =>
        [.. Keys(store, bucket).Where(key => !key.StartsWith(".clink/", StringComparison.Ordinal))];

    private static FeatureObjectStore Features(TemporaryCatalog catalog) => new(catalog.Store) { LifecycleEvery = long.MaxValue };

    [Fact]
    public void VersioningKeepsEveryVersionAndDeleteMarkers()
    {
        using var catalog = new TemporaryCatalog();
        var s = Features(catalog);
        Call(s, "PUT", "/docs");
        Assert.Contains("<VersioningConfiguration", Text(Call(s, "GET", "/docs?versioning")));
        Assert.Equal(200, Call(s, "PUT", "/docs?versioning", "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>").Status);
        Assert.Contains("<Status>Enabled</Status>", Text(Call(s, "GET", "/docs?versioning")));

        var first = Call(s, "PUT", "/docs/k", "one").Header("x-amz-version-id")!;
        var second = Call(s, "PUT", "/docs/k", "two").Header("x-amz-version-id")!;
        Assert.True(FeatureObjectStore.IsVersionId(first));
        Assert.NotEqual(first, second);
        Assert.Equal("two", Text(Call(s, "GET", "/docs/k")));
        Assert.Equal("one", Text(Call(s, "GET", $"/docs/k?versionId={first}")));

        var deleted = Call(s, "DELETE", "/docs/k");
        Assert.Equal("true", deleted.Header("x-amz-delete-marker"));
        Assert.Equal(404, Call(s, "GET", "/docs/k").Status);
        var versions = Text(Call(s, "GET", "/docs?versions"));
        Assert.Equal(2, versions.Split("<Version>").Length - 1);
        Assert.Contains("<DeleteMarker>", versions);
        Assert.DoesNotContain(".clink", versions);
        Assert.DoesNotContain(".clink", Text(Call(s, "GET", "/docs?list-type=2")));

        Assert.Equal(204, Call(s, "DELETE", $"/docs/k?versionId={deleted.Header("x-amz-version-id")}").Status);
        Assert.Equal("two", Text(Call(s, "GET", "/docs/k")));
        Call(s, "DELETE", $"/docs/k?versionId={second}");
        Assert.Equal("one", Text(Call(s, "GET", "/docs/k")));
        Assert.Equal("NoSuchVersion", Fails(() => s.Locate("docs", "k", second)).Code);
        Assert.Equal(409, Call(s, "DELETE", "/docs").Status);
        Call(s, "DELETE", $"/docs/k?versionId={first}");
        Assert.Equal(204, Call(s, "DELETE", "/docs").Status);
    }

    [Fact]
    public void ObjectsAndBucketsCarryTags()
    {
        using var catalog = new TemporaryCatalog();
        var s = Features(catalog);
        Call(s, "PUT", "/tags");
        var put = Call(s, "PUT", "/tags/k", "tagged", headers: ("x-amz-tagging", "team=links&tier=hot"));
        Assert.Equal(200, put.Status);
        Assert.Equal("2", Call(s, "GET", "/tags/k").Header("x-amz-tagging-count"));
        var tags = Text(Call(s, "GET", "/tags/k?tagging"));
        Assert.Contains("<Key>team</Key><Value>links</Value>", tags);
        Assert.Equal(200, Call(s, "PUT", "/tags/k?tagging", "<Tagging><TagSet><Tag><Key>a</Key><Value>b</Value></Tag></TagSet></Tagging>").Status);
        Assert.Contains("<Key>a</Key><Value>b</Value>", Text(Call(s, "GET", "/tags/k?tagging")));
        Assert.Equal(204, Call(s, "DELETE", "/tags/k?tagging").Status);
        Assert.DoesNotContain("<Tag>", Text(Call(s, "GET", "/tags/k?tagging")));
        var eleven = string.Join('&', Enumerable.Range(0, 11).Select(index => $"t{index}=v"));
        Assert.Equal(400, Call(s, "PUT", "/tags/j", "x", headers: ("x-amz-tagging", eleven)).Status);

        Assert.Equal(404, Call(s, "GET", "/tags?tagging").Status);
        Call(s, "PUT", "/tags?tagging", "<Tagging><TagSet><Tag><Key>owner</Key><Value>ops</Value></Tag></TagSet></Tagging>");
        Assert.Contains("<Key>owner</Key>", Text(Call(s, "GET", "/tags?tagging")));
    }

    [Fact]
    public void ABucketPolicyLetsAnonymousReadersIn()
    {
        using var catalog = new TemporaryCatalog();
        var s = Features(catalog);
        Call(s, "PUT", "/pub");
        Call(s, "PUT", "/pub/open.txt", "for everyone");
        Assert.Equal(403, Call(s, "GET", "/pub/open.txt", anonymous: true).Status);
        Assert.Equal(404, Call(s, "GET", "/pub?policy").Status);
        Assert.Equal(400, Call(s, "PUT", "/pub?policy", "{ not json").Status);
        const string Policy = """
            {"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"arn:aws:s3:::pub/*"}]}
            """;
        Assert.Equal(200, Call(s, "PUT", "/pub?policy", Policy).Status);
        Assert.Contains("s3:GetObject", Text(Call(s, "GET", "/pub?policy")));
        Assert.Equal("for everyone", Text(Call(s, "GET", "/pub/open.txt", anonymous: true)));
        Assert.Equal(403, Call(s, "PUT", "/pub/open.txt", "defaced", anonymous: true).Status);
        Assert.Equal(403, Call(s, "GET", "/pub?list-type=2", anonymous: true).Status);
        Assert.Equal(204, Call(s, "DELETE", "/pub?policy").Status);
        Assert.Equal(403, Call(s, "GET", "/pub/open.txt", anonymous: true).Status);
    }

    [Fact]
    public void CorsAnswersPreflightsForTheOriginsItAllows()
    {
        using var catalog = new TemporaryCatalog();
        var s = Features(catalog);
        Call(s, "PUT", "/web");
        const string Cors = "<CORSConfiguration><CORSRule><AllowedOrigin>https://app.example</AllowedOrigin>"
            + "<AllowedMethod>GET</AllowedMethod><AllowedHeader>*</AllowedHeader><MaxAgeSeconds>60</MaxAgeSeconds></CORSRule></CORSConfiguration>";
        Assert.Equal(200, Call(s, "PUT", "/web?cors", Cors).Status);
        Assert.Contains("<AllowedOrigin>https://app.example</AllowedOrigin>", Text(Call(s, "GET", "/web?cors")));
        var preflight = Call(s, "OPTIONS", "/web/page", anonymous: true, headers: [("origin", "https://app.example"), ("access-control-request-method", "GET")]);
        Assert.Equal(200, preflight.Status);
        Assert.Equal("https://app.example", preflight.Header("access-control-allow-origin"));
        var refused = Call(s, "OPTIONS", "/web/page", anonymous: true, headers: [("origin", "https://evil.example"), ("access-control-request-method", "GET")]);
        Assert.Equal(403, refused.Status);
        Assert.Equal(204, Call(s, "DELETE", "/web?cors").Status);
        Assert.Equal(404, Call(s, "GET", "/web?cors").Status);
    }

    [Fact]
    public void LifecycleRulesExpireMatchingObjects()
    {
        using var catalog = new TemporaryCatalog();
        var s = Features(catalog);
        Call(s, "PUT", "/life");
        Call(s, "PUT", "/life/tmp/old", "expires");
        Call(s, "PUT", "/life/keep/old", "stays");
        const string Lifecycle = "<LifecycleConfiguration><Rule><ID>tmp</ID><Status>Enabled</Status><Filter><Prefix>tmp/</Prefix></Filter>"
            + "<Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>";
        Assert.Equal(200, Call(s, "PUT", "/life?lifecycle", Lifecycle).Status);
        Assert.Contains("<ID>tmp</ID>", Text(Call(s, "GET", "/life?lifecycle")));
        Assert.Equal(400, Call(s, "PUT", "/life?lifecycle", "<LifecycleConfiguration><Rule><Status>Sometimes</Status></Rule></LifecycleConfiguration>").Status);

        s.RunLifecycle(ObjectStoreRules.NowMillis());
        Assert.Equal(["keep/old", "tmp/old"], Visible(s, "life"));
        s.RunLifecycle(ObjectStoreRules.NowMillis() + (3 * 86_400_000L));
        Assert.Equal(["keep/old"], Visible(s, "life"));
        Assert.Equal(204, Call(s, "DELETE", "/life?lifecycle").Status);
    }

    [Fact]
    public void AFeatureStorePassesTheConformanceSuite()
    {
        using var catalog = new TemporaryCatalog();
        Run(Features(catalog));
    }
}
