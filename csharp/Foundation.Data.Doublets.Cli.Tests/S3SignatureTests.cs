using Foundation.Data.Doublets.Cli.ObjectStorage;
using static Foundation.Data.Doublets.Cli.Tests.ObjectStoreConformance;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>Signature Version 4 and 2 against the AWS documentation's examples (issue #216).</summary>
public class S3SignatureTests
{
    private const string Access = "AKIAIOSFODNN7EXAMPLE";
    private const string Secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

    private static readonly S3Credentials[] Credentials = [new(Access, Secret)];

    private static long Now => S3Time.ParseAmzDate("20130524T000000Z")!.Value;

    private static readonly (string, string)[] NoQuery = [];

    [Fact]
    public void VerifiesTheAwsHeaderExample()
    {
        (string, string)[] headers =
        [
            ("host", "examplebucket.s3.amazonaws.com"),
            ("range", "bytes=0-9"),
            ("x-amz-content-sha256", SigV4.EmptySha256),
            ("x-amz-date", "20130524T000000Z"),
            ("authorization", "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"),
        ];
        var verified = SigV4.Verify(Credentials, "GET", "/test.txt", "", NoQuery, headers, Now);
        Assert.Equal("20130524/us-east-1/s3/aws4_request", verified.Scope);

        var tampered = headers.ToArray();
        tampered[1] = ("range", "bytes=0-10");
        Assert.Equal("SignatureDoesNotMatch", Fails(() => SigV4.Verify(Credentials, "GET", "/test.txt", "", NoQuery, tampered, Now)).Code);
        var late = Now + SigV4.MaxSkewMillis + 1;
        Assert.Equal("RequestTimeTooSkewed", Fails(() => SigV4.Verify(Credentials, "GET", "/test.txt", "", NoQuery, headers, late)).Code);
        S3Credentials[] other = [new("OTHER", Secret)];
        Assert.Equal("InvalidAccessKeyId", Fails(() => SigV4.Verify(other, "GET", "/test.txt", "", NoQuery, headers, Now)).Code);
    }

    [Fact]
    public void VerifiesTheAwsPresignedExample()
    {
        const string rawQuery = "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404";
        var query = S3Http.ParseQuery(rawQuery);
        (string, string)[] headers = [("host", "examplebucket.s3.amazonaws.com")];
        SigV4.Verify(Credentials, "GET", "/test.txt", rawQuery, query, headers, Now);
        var expired = Now + (86_401 * 1000);
        Assert.Equal("Request has expired", Fails(() => SigV4.Verify(Credentials, "GET", "/test.txt", rawQuery, query, headers, expired)).Message);
        Assert.Equal(rawQuery, SigV4.Presign(Credentials[0], "us-east-1", "GET", "examplebucket.s3.amazonaws.com", "/test.txt", 86400, Now));
    }

    [Fact]
    public void VerifiesTheAwsChunkedExample()
    {
        (string, string)[] headers =
        [
            ("host", "s3.amazonaws.com"),
            ("x-amz-date", "20130524T000000Z"),
            ("x-amz-storage-class", "REDUCED_REDUNDANCY"),
            ("x-amz-content-sha256", SigV4.StreamingPayload),
            ("content-encoding", "aws-chunked"),
            ("x-amz-decoded-content-length", "66560"),
            ("content-length", "66824"),
            ("authorization", "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=content-encoding;content-length;host;x-amz-content-sha256;x-amz-date;x-amz-decoded-content-length;x-amz-storage-class,Signature=4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9"),
        ];
        var verified = SigV4.Verify(Credentials, "PUT", "/examplebucket/chunkObject.txt", "", NoQuery, headers, Now);
        var first = verified.ChunkSignature(verified.Signature, Enumerable.Repeat((byte)'a', 65536).ToArray());
        Assert.Equal("ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648", first);
        var second = verified.ChunkSignature(first, Enumerable.Repeat((byte)'a', 1024).ToArray());
        Assert.Equal("0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497", second);
        Assert.Equal("b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9", verified.ChunkSignature(second, []));
    }

    [Fact]
    public void SignsWhatItVerifies()
    {
        List<(string, string)> headers = [("host", "localhost:9000"), ("content-type", "text/plain")];
        SigV4.Sign(Credentials[0], "us-east-1", "PUT", "/bucket/a%20key", "partNumber=1&uploadId=x+y", headers, Digest.Sha256Hex(Bytes("body")), Now);
        (string, string)[] query = [("partNumber", "1"), ("uploadId", "x y")];
        SigV4.Verify(Credentials, "PUT", "/bucket/a%20key", "partNumber=1&uploadId=x+y", query, headers, Now);
    }

    [Fact]
    public void CanonicalQuerySortsAndReencodes() =>
        Assert.Equal("a=~%20x&b=2&prefix=a%20b&uploads=", SigV4.CanonicalQuery("b=2&a=%7E x&uploads&prefix=a+b", false));

    [Fact]
    public void HmacSha1MatchesRfc2202()
    {
        Assert.Equal("effcdf6ae5eb2fa2d27416d5f184df9c259a7c79", Digest.Hex(SigV2.HmacSha1(Bytes("Jefe"), Bytes("what do ya want for nothing?"))));
        Assert.Equal(
            "aa4ae5e15272d00e95705637ce8a3b55ed402112",
            Digest.Hex(SigV2.HmacSha1(Enumerable.Repeat((byte)0xaa, 80).ToArray(), Bytes("Test Using Larger Than Block-Size Key - Hash Key First"))));
    }

    [Fact]
    public void VerifiesTheAwsSigV2HeaderExample()
    {
        var now = S3Time.ParseRfc1123("Tue, 27 Mar 2007 19:36:42 +0000")!.Value;
        (string, string)[] request =
        [
            ("host", "awsexamplebucket1.us-west-1.s3.amazonaws.com"),
            ("date", "Tue, 27 Mar 2007 19:36:42 +0000"),
            ("authorization", "AWS AKIAIOSFODNN7EXAMPLE:qgk2+6Sv9/oM7G3qLEjTH1a1l1g="),
        ];
        const string path = "/awsexamplebucket1/photos/puppy.jpg";
        Assert.Equal(Access, SigV2.Verify(Credentials, "GET", path, "", NoQuery, request, now));
        Assert.True(SigV2.IsSigned(request, NoQuery));
        Assert.Equal("SignatureDoesNotMatch", Fails(() => SigV2.Verify(Credentials, "PUT", path, "", NoQuery, request, now)).Code);
        Assert.Equal("RequestTimeTooSkewed", Fails(() => SigV2.Verify(Credentials, "GET", path, "", NoQuery, request, now + SigV4.MaxSkewMillis + 1)).Code);
        S3Credentials[] stranger = [new("other", Secret)];
        Assert.Equal("InvalidAccessKeyId", Fails(() => SigV2.Verify(stranger, "GET", "/a", "", NoQuery, request, now)).Code);
    }

    [Fact]
    public void VerifiesSigV2PresignedUrlsUntilTheyExpire()
    {
        const string rawQuery = "AWSAccessKeyId=AKIAIOSFODNN7EXAMPLE&Expires=1141889120&Signature=mi%2Bpm7K7iCx46UlaDc8X8pxyzFc%3D";
        (string, string)[] query = [("AWSAccessKeyId", Access), ("Expires", "1141889120"), ("Signature", "mi+pm7K7iCx46UlaDc8X8pxyzFc=")];
        Assert.True(SigV2.IsSigned(NoQuery, query));
        const long now = 1_141_889_000_000;
        const string path = "/awsexamplebucket1/photos/puppy.jpg";
        Assert.Equal(Access, SigV2.Verify(Credentials, "GET", path, rawQuery, query, NoQuery, now));
        Assert.Equal("Request has expired", Fails(() => SigV2.Verify(Credentials, "GET", path, rawQuery, query, NoQuery, 1_141_889_121_000)).Message);
        var shortQuery = query.Where(pair => pair.Item1 != "Expires").ToArray();
        Assert.Equal(400, Fails(() => SigV2.Verify(Credentials, "GET", "/a", "", shortQuery, NoQuery, now)).Status);
    }

    [Fact]
    public void SigV2SignsSubResourcesAndAmzHeaders()
    {
        Assert.Equal(
            "/bucket/key?partNumber=2&uploadId=a+b&uploads",
            SigV2.CanonicalResource("/bucket/key", "uploadId=a%2Bb&partNumber=2&max-keys=3&uploads"));
        Assert.Equal("/?acl", SigV2.CanonicalResource("", "acl"));
        (string, string)[] request =
        [
            ("Content-Type", "text/plain"),
            ("X-Amz-Meta-B", "two"),
            ("x-amz-meta-a", " one "),
            ("x-amz-meta-b", "three"),
            ("x-amz-date", "Tue, 27 Mar 2007 19:36:42 +0000"),
        ];
        Assert.Equal(
            "PUT\n\ntext/plain\n\nx-amz-date:Tue, 27 Mar 2007 19:36:42 +0000\nx-amz-meta-a:one\nx-amz-meta-b:two,three\n/b/k",
            SigV2.StringToSign("PUT", request, "", "/b/k"));
    }

    [Theory]
    [InlineData("1024", 1024UL)]
    [InlineData("512M", 512UL << 20)]
    [InlineData("1g", 1UL << 30)]
    [InlineData("2TiB", 2UL << 40)]
    [InlineData(" 4 KB ", 4096UL)]
    public void CliSizesAcceptBinaryUnits(string text, ulong expected) =>
        Assert.Equal(expected, CliS3.ParseSize("s3-max-body", text));

    [Theory]
    [InlineData("12Q")]
    [InlineData("M")]
    [InlineData("99999999999T")]
    public void CliSizesRejectNonsense(string text)
    {
        var error = Assert.Throws<CliS3Exception>(() => CliS3.ParseSize("s3-max-body", text));
        Assert.Contains("--s3-max-body", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void CliReplicationModesParse()
    {
        Assert.Equal(Synchronization.Async, CliS3.ParseReplication("async"));
        Assert.Equal(Synchronization.Sync(int.MaxValue), CliS3.ParseReplication("SYNC"));
        Assert.Equal(Synchronization.Sync(2), CliS3.ParseReplication("sync:2"));
        Assert.Throws<CliS3Exception>(() => CliS3.ParseReplication("sync:many"));
        Assert.Throws<CliS3Exception>(() => CliS3.ParseReplication("later"));
    }

    [Fact]
    public void ServerRefusesAnonymousRequestsWhenCredentialsAreSet()
    {
        // An unsigned request goes on as anonymous, which only a bucket policy can allow (features specification, section 3).
        var settings = new S3Settings { Credentials = Credentials };
        var request = new S3Request { Method = "GET", RawPath = "/", Headers = [("host", "localhost")] };
        Assert.False(S3Server.Prepare(request, settings, Now).Authenticated);
        using var catalog = new TemporaryCatalog();
        Assert.Equal(403, S3Api.Handle(catalog.Store, settings.Api, request).Status);
        var signedOff = new S3Request { Method = "GET", RawPath = "/", Headers = [("host", "localhost")] };
        Assert.True(S3Server.Prepare(signedOff, new S3Settings(), Now).Authenticated);
    }
}
