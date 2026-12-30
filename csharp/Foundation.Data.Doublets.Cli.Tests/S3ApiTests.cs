using System.Text;
using Foundation.Data.Doublets.Cli.ObjectStorage;
using static Foundation.Data.Doublets.Cli.Tests.ObjectStoreConformance;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>The S3 REST API without a network (issue #216).</summary>
public class S3ApiTests
{
    private static S3Request Request(string method, string target, (string, string)[] headers, byte[] body)
    {
        var split = target.IndexOf('?', StringComparison.Ordinal);
        var (rawPath, rawQuery) = split < 0 ? (target, "") : (target[..split], target[(split + 1)..]);
        return new S3Request
        {
            Method = method,
            RawPath = rawPath,
            RawQuery = rawQuery,
            Query = S3Http.ParseQuery(rawQuery),
            Headers = [.. headers],
            Body = body,
            KeepAlive = true,
        };
    }

    private static S3Response Call(IObjectStore store, string method, string target, params (string, string)[] headers) =>
        S3Api.Handle(store, new S3ApiSettings(), Request(method, target, headers, []));

    private static S3Response Call(IObjectStore store, string method, string target, byte[] body, params (string, string)[] headers) =>
        S3Api.Handle(store, new S3ApiSettings(), Request(method, target, headers, body));

    private static string Text(S3Response response) => Encoding.UTF8.GetString(response.Body);

    private static string Between(string text, string open) =>
        text.Split(open)[1].Split('<')[0];

    [Fact]
    public void TheApiServesBucketsListingsAndErrors()
    {
        using var catalog = new TemporaryCatalog();
        var s = catalog.Store;
        Assert.Equal(200, Call(s, "PUT", "/docs").Status);
        Assert.Equal("us-east-1", Call(s, "HEAD", "/docs").Header("x-amz-bucket-region"));
        Assert.Contains("LocationConstraint", Text(Call(s, "GET", "/docs?location")));
        Assert.Contains("<Name>docs</Name>", Text(Call(s, "GET", "/")));
        foreach (var key in new[] { "a/1", "a/2", "b/1", "c" })
        {
            Assert.Equal(200, Call(s, "PUT", $"/docs/{key}", Bytes(key)).Status);
        }
        var listing = Text(Call(s, "GET", "/docs?list-type=2&delimiter=/&max-keys=2"));
        Assert.Contains("<Prefix>a/</Prefix>", listing);
        Assert.Contains("<Prefix>b/</Prefix>", listing);
        Assert.Contains("<IsTruncated>true</IsTruncated>", listing);
        var token = Between(listing, "<NextContinuationToken>");
        var rest = Text(Call(s, "GET", $"/docs?list-type=2&delimiter=/&continuation-token={token}"));
        Assert.Contains("<Key>c</Key>", rest);
        Assert.Contains("<IsTruncated>false</IsTruncated>", rest);
        var v1 = Text(Call(s, "GET", "/docs?prefix=a/&marker=a/1"));
        Assert.Contains("<Key>a/2</Key>", v1);
        Assert.DoesNotContain("<Key>a/1</Key>", v1);
        var delete = "<Delete><Object><Key>a/1</Key></Object><Object><Key>a/2</Key></Object></Delete>";
        var deleted = Text(Call(s, "POST", "/docs?delete", Bytes(delete)));
        Assert.Equal(2, deleted.Split("<Deleted>").Length - 1);
        var missing = Call(s, "GET", "/nothing/here");
        Assert.Equal(404, missing.Status);
        Assert.Contains("<Code>NoSuchBucket</Code>", Text(missing));
        var noPolicy = Call(s, "GET", "/docs?policy");
        Assert.Equal(404, noPolicy.Status);
        Assert.Contains("<Code>NoSuchBucketPolicy</Code>", Text(noPolicy));
        Assert.Equal(501, Call(s, "GET", "/docs?website").Status);
        Assert.Equal(409, Call(s, "DELETE", "/docs").Status);
        Assert.Equal(405, Call(s, "PATCH", "/docs/c").Status);
    }

    [Fact]
    public void TheApiReadsRangesAndConditions()
    {
        using var catalog = new TemporaryCatalog();
        var s = catalog.Store;
        Call(s, "PUT", "/bin");
        var put = Call(s, "PUT", "/bin/file", Bytes("0123456789"), ("content-type", "text/plain"), ("x-amz-meta-tag", "v"));
        var etag = put.Header("etag")!;
        var get = Call(s, "GET", "/bin/file");
        Assert.Equal(200, get.Status);
        Assert.Equal(Bytes("0123456789"), get.Body);
        Assert.Equal("v", get.Header("x-amz-meta-tag"));
        Assert.Equal("text/plain", get.Header("content-type"));
        var range = Call(s, "GET", "/bin/file", ("range", "bytes=2-4"));
        Assert.Equal(206, range.Status);
        Assert.Equal(Bytes("234"), range.Body);
        Assert.Equal("bytes 2-4/10", range.Header("content-range"));
        Assert.Equal(Bytes("789"), Call(s, "GET", "/bin/file", ("range", "bytes=-3")).Body);
        Assert.Equal(416, Call(s, "GET", "/bin/file", ("range", "bytes=20-")).Status);
        Assert.Equal(304, Call(s, "GET", "/bin/file", ("if-none-match", etag)).Status);
        Assert.Equal(412, Call(s, "GET", "/bin/file", ("if-match", "\"nope\"")).Status);
        var overridden = Call(s, "GET", "/bin/file?response-content-type=application/json");
        Assert.Equal("application/json", overridden.Header("content-type"));
        Assert.Equal(412, Call(s, "PUT", "/bin/file", Bytes("x"), ("if-none-match", "*")).Status);

        Assert.Contains("CopyObjectResult", Text(Call(s, "PUT", "/bin/copy", ("x-amz-copy-source", "/bin/file"))));
        var copy = Call(s, "GET", "/bin/copy");
        Assert.Equal(Bytes("0123456789"), copy.Body);
        Assert.Equal("v", copy.Header("x-amz-meta-tag"));
        Call(s, "PUT", "/bin/copy", ("x-amz-copy-source", "/bin/file"), ("x-amz-metadata-directive", "REPLACE"));
        Assert.Null(Call(s, "HEAD", "/bin/copy").Header("x-amz-meta-tag"));
        Assert.Equal(400, Call(s, "PUT", "/bin/file", ("x-amz-copy-source", "/bin/file")).Status);
        Assert.Equal(204, Call(s, "DELETE", "/bin/copy").Status);
    }

    [Fact]
    public void TheApiRunsMultipartUploadsAndChecksums()
    {
        using var catalog = new TemporaryCatalog();
        var s = catalog.Store;
        Call(s, "PUT", "/big");
        var id = Between(Text(Call(s, "POST", "/big/movie?uploads", ("content-type", "video/mp4"))), "<UploadId>");
        var one = Call(s, "PUT", $"/big/movie?partNumber=1&uploadId={id}", Bytes("abc"));
        Call(s, "PUT", "/big/source", Bytes("xxdexx"));
        var two = Call(s, "PUT", $"/big/movie?partNumber=2&uploadId={id}", ("x-amz-copy-source", "/big/source"), ("x-amz-copy-source-range", "bytes=2-3"));
        Assert.Contains("CopyPartResult", Text(two));
        var twoEtag = $"\"{Digest.Md5Hex(Bytes("de"))}\"";
        Assert.Contains("<PartNumber>2</PartNumber>", Text(Call(s, "GET", $"/big/movie?uploadId={id}")));
        Assert.Contains(id, Text(Call(s, "GET", "/big?uploads")));
        var complete = "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>" + one.Header("etag")
            + "</ETag></Part><Part><PartNumber>2</PartNumber><ETag>" + twoEtag + "</ETag></Part></CompleteMultipartUpload>";
        var done = Text(Call(s, "POST", $"/big/movie?uploadId={id}", Bytes(complete)));
        Assert.True(done.Contains("-2&quot;", StringComparison.Ordinal) || done.Contains("-2\"", StringComparison.Ordinal), done);
        var movie = Call(s, "GET", "/big/movie");
        Assert.Equal(Bytes("abcde"), movie.Body);
        Assert.Equal("2", movie.Header("x-amz-mp-parts-count"));
        Assert.Equal("video/mp4", movie.Header("content-type"));

        var crc = Digest.Checksum("CRC32", Bytes("data"))!;
        Assert.Equal(200, Call(s, "PUT", "/big/crc", Bytes("data"), ("x-amz-checksum-crc32", crc)).Status);
        // The server checks body checksums before the API sees the request, as in Rust.
        Assert.Equal(400, Fails(() => S3Http.VerifyChecksums(Bytes("date"), [("x-amz-checksum-crc32", crc)])).Status);
        Assert.Equal(crc, Call(s, "HEAD", "/big/crc", ("x-amz-checksum-mode", "ENABLED")).Header("x-amz-checksum-crc32"));
        Assert.Null(Call(s, "HEAD", "/big/crc").Header("x-amz-checksum-crc32"));
    }

    [Fact]
    public void RangesFollowRfc9110()
    {
        Assert.Equal((0L, 10L), S3Api.ParseRange("bytes=0-9", 100));
        Assert.Equal((90L, 100L), S3Api.ParseRange("bytes=90-", 100));
        Assert.Equal((90L, 100L), S3Api.ParseRange("bytes=-10", 100));
        Assert.Equal((50L, 100L), S3Api.ParseRange("bytes=50-500", 100));
        Assert.Null(S3Api.ParseRange("bytes=0-1,4-5", 100));
        Assert.Equal(416, Fails(() => S3Api.ParseRange("bytes=100-", 100)).Status);
    }

    [Fact]
    public void PagesRollUpCommonPrefixes()
    {
        var objects = new[] { "a/1", "a/2", "b", "c/1", "d" }
            .Select(key => new ObjectInfo { Key = key, Size = 1, Etag = "e", LastModified = 0 })
            .ToList();
        var first = S3Api.Page(objects, "", "/", "", 2);
        Assert.Equal(["a/"], first.Prefixes);
        Assert.Single(first.Contents);
        Assert.True(first.Truncated);
        Assert.Equal("b", first.Last);
        var second = S3Api.Page(objects, "", "/", "a/", 10);
        Assert.Equal(["b", "d"], second.Contents.Select(info => info.Key));
        Assert.Equal(["c/"], second.Prefixes);
        Assert.False(second.Truncated);
    }

    [Fact]
    public void AddressesPathAndVirtualHostStyle()
    {
        var settings = new S3ApiSettings { Domain = "s3.local" };
        var request = new S3Request { RawPath = "/photos/a%20b/c" };
        Assert.Equal(("photos", "a b/c"), S3Api.Address(request, settings));
        request.Headers.Add(("host", "photos.s3.local:9000"));
        request.RawPath = "/a%20b";
        Assert.Equal(("photos", "a b"), S3Api.Address(request, settings));
    }

    [Fact]
    public void DescriptorsRoundTripAndSort()
    {
        var info = new ObjectInfo
        {
            Key = "k",
            Size = 3,
            Etag = "abc",
            LastModified = 7,
            Meta = new ObjectMeta
            {
                ContentType = "text/plain; charset=utf-8",
                User = [("a&b", "x=y z")],
                Headers = [("cache-control", "no-cache")],
            },
            Parts = [new ObjectPart("ff", 3)],
        };
        var text = Descriptor.OfObject(info).Encode();
        Assert.StartsWith("etag=abc&header.cache-control=no-cache&kind=object", text, StringComparison.Ordinal);
        var decoded = Descriptor.Decode(text);
        var back = decoded.ToObject("k");
        Assert.Equal((info.Key, info.Size, info.Etag, info.LastModified), (back.Key, back.Size, back.Etag, back.LastModified));
        Assert.Equal(info.Meta, back.Meta);
        Assert.Equal(info.Parts, back.Parts);
        Assert.Equal(0, decoded.Number("missing"));
        Fails(() => Descriptor.Decode("a=%zz"));
        Assert.Equal("", Descriptor.Decode("flag").Get("flag"));
    }

    [Fact]
    public void PercentCodingFollowsSigV4()
    {
        Assert.Equal("a%20b/c~", Descriptor.PercentEncode("a b/c~", true));
        Assert.Equal("a%20b%2Fc", Descriptor.PercentEncode("a b/c", false));
        Assert.Equal("a b/", Descriptor.PercentDecode("a+b%2F", true));
        Assert.Equal("a+b", Descriptor.PercentDecode("a+b", false));
        Fails(() => Descriptor.PercentDecode("%ff", false));
        Fails(() => Descriptor.PercentDecode("%2", false));
    }

    [Fact]
    public void XmlParsesWhatItWrites()
    {
        var writer = new XmlWriter("CompleteMultipartUpload");
        writer.Start("Part").Leaf("PartNumber", "1").Leaf("ETag", "\"a&b<c>\"").End();
        var root = S3Xml.Parse(writer.Finish());
        Assert.Equal("CompleteMultipartUpload", root.Name);
        var part = root.Child("Part")!;
        Assert.Equal("1", part.TextOf("PartNumber"));
        Assert.Equal("\"a&b<c>\"", part.TextOf("ETag"));

        var delete = S3Xml.Parse(
            "<?xml version=\"1.0\"?><!-- c --><s3:Delete xmlns:s3=\"x\"><Quiet>true</Quiet>"
            + "<Object><Key><![CDATA[a<b]]></Key></Object><Object><Key>&#x41;&#66;</Key></Object><Empty/></s3:Delete>");
        Assert.Equal("Delete", delete.Name);
        Assert.Equal(["a<b", "AB"], delete.All("Object").Select(o => o.TextOf("Key")));
        Assert.NotNull(delete.Child("Empty"));
        foreach (var document in new[] { "<a>", "<a></b>", "<a/><b/>", "", "<a>&bogus;</a>", "text" })
        {
            Assert.Equal("MalformedXML", Fails(() => S3Xml.Parse(document)).Code);
        }
    }

    [Fact]
    public void DigestsMatchTheirReferenceVectors()
    {
        Assert.Equal("d41d8cd98f00b204e9800998ecf8427e", Digest.Md5Hex([]));
        Assert.Equal("900150983cd24fb0d6963f7d28e17f72", Digest.Md5Hex(Bytes("abc")));
        Assert.Equal(
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
            Digest.Hex(Digest.HmacSha256(Enumerable.Repeat((byte)0x0b, 20).ToArray(), Bytes("Hi There"))));
        Assert.Equal(0xCBF43926u, Digest.Crc32(Bytes("123456789")));
        Assert.Equal(0xE3069283u, Digest.Crc32C(Bytes("123456789")));
        Assert.Equal(0xAE8B14860A799888ul, Digest.Crc64Nvme(Bytes("123456789")));
        foreach (var text in new[] { "", "f", "fo", "foo", "foob", "fooba", "foobar" })
        {
            Assert.Equal(Bytes(text), Digest.Base64Decode(Digest.Base64(Bytes(text))));
        }
        Assert.Null(Digest.Base64Decode("!"));
        Assert.Equal("y/Q5Jg==", Digest.Checksum("CRC32", Bytes("123456789")));
        Assert.Null(Digest.Checksum("md4", []));
    }

    [Fact]
    public void TimesFormatAndParse()
    {
        const long millis = 1_255_369_830_123;
        Assert.Equal("2009-10-12T17:50:30.123Z", S3Time.Iso8601(millis));
        Assert.Equal("Mon, 12 Oct 2009 17:50:30 GMT", S3Time.Rfc1123(millis));
        Assert.Equal("20091012T175030Z", S3Time.AmzDate(millis));
        Assert.Equal(millis - 123, S3Time.ParseAmzDate("20091012T175030Z"));
        Assert.Equal(millis - 123, S3Time.ParseRfc1123("Mon, 12 Oct 2009 17:50:30 GMT"));
        Assert.Equal(951_782_400_000, S3Time.ParseAmzDate("20000229T000000Z"));
        Assert.Null(S3Time.ParseAmzDate("2009101xT175030Z"));
        Assert.Null(S3Time.ParseAmzDate("20091312T175030Z"));
        Assert.Null(S3Time.ParseRfc1123("Mon, 12 Foo 2009 17:50:30 GMT"));
        Assert.Null(S3Time.ParseRfc1123("nonsense"));
        Assert.Equal(millis, S3Time.ParseIso8601("2009-10-12T17:50:30.123Z"));
        Assert.Null(S3Time.ParseIso8601("2009-10-12"));
    }

    [Fact]
    public void ReadsRequestsWithContinueAndChunkedBodies()
    {
        var text = "PUT /b/k?uploads&x=a%20b HTTP/1.1\r\nHost: h\r\nExpect: 100-continue\r\nTransfer-Encoding: chunked\r\n\r\n"
            + "3\r\nabc\r\n2;ext=1\r\nde\r\n0\r\n\r\nGET / HTTP/1.1\r\nConnection: close\r\n\r\n";
        var reader = new HttpReader(new MemoryStream(Bytes(text)));
        using var written = new MemoryStream();
        var request = S3Http.ReadRequest(reader, written, 1024)!;
        Assert.Equal("HTTP/1.1 100 Continue\r\n\r\n", Encoding.ASCII.GetString(written.ToArray()));
        Assert.Equal("PUT", request.Method);
        Assert.Equal("/b/k", request.RawPath);
        Assert.Equal("a b", request.QueryValue("x"));
        Assert.True(request.HasQuery("uploads"));
        Assert.Equal(Bytes("abcde"), request.Body);
        Assert.True(request.KeepAlive);
        Assert.False(S3Http.ReadRequest(reader, written, 1024)!.KeepAlive);
        Assert.Null(S3Http.ReadRequest(reader, written, 1024));

        var big = new HttpReader(new MemoryStream(Bytes("PUT / HTTP/1.1\r\nContent-Length: 10\r\n\r\n0123456789")));
        Assert.ThrowsAny<Exception>(() => S3Http.ReadRequest(big, Stream.Null, 5));
    }

    private sealed class RecordingStream : MemoryStream
    {
        public List<int> Writes { get; } = [];

        public override void Write(ReadOnlySpan<byte> buffer)
        {
            Writes.Add(buffer.Length);
            base.Write(buffer);
        }
    }

    [Fact]
    public void EmptyResponseEndsWithTheHeadersWithoutAnEmptyTlsRecord()
    {
        using var wire = new RecordingStream();
        S3Http.WriteResponse(wire, new S3Response(200), head: false, keepAlive: false);
        Assert.Equal(wire.Length, Assert.Single(wire.Writes));
        Assert.Contains("Content-Length: 0\r\n", Encoding.ASCII.GetString(wire.ToArray()), StringComparison.Ordinal);
    }

    [Fact]
    public void WritesAndReadsResponses()
    {
        using var wire = new MemoryStream();
        S3Http.WriteResponse(wire, new S3Response(200).WithHeader("ETag", "\"x\"").WithBody("hello"), head: false, keepAlive: true);
        var read = S3Http.ReadResponse(new HttpReader(new MemoryStream(wire.ToArray())), head: false, 100);
        Assert.Equal(200, read.Status);
        Assert.Equal(Bytes("hello"), read.Body);
        Assert.Equal("\"x\"", read.Header("etag"));

        using var headWire = new MemoryStream();
        S3Http.WriteResponse(headWire, new S3Response(200) { ContentLength = 42 }, head: true, keepAlive: false);
        var head = S3Http.ReadResponse(new HttpReader(new MemoryStream(headWire.ToArray())), head: true, 100);
        Assert.Equal(42, head.ContentLength);
        Assert.Empty(head.Body);
    }

    [Fact]
    public void DecodesUnsignedAwsChunkedBodiesWithTrailers()
    {
        var data = Bytes("hello, world");
        var sum = Digest.Checksum("CRC32", data)!;
        var body = S3Http.EncodeAwsChunked(data, 5, ("x-amz-checksum-crc32", sum));
        var (decoded, trailers) = S3Http.DecodeAwsChunked(body, null);
        Assert.Equal(data, decoded);
        S3Http.VerifyChecksums(decoded, trailers);
        Assert.Equal("BadDigest", Fails(() => S3Http.VerifyChecksums(decoded, [("x-amz-checksum-crc32", "AAAAAA==")])).Code);
        Assert.Equal("IncompleteBody", Fails(() => S3Http.DecodeAwsChunked(Bytes("5\r\nabc"), null)).Code);
    }

    [Fact]
    public void VerifiesContentMd5()
    {
        (string, string)[] headers = [("content-md5", "XUFAKrxLKna5cZ2REBfFkg==")];
        S3Http.VerifyChecksums(Bytes("hello"), headers);
        Assert.Equal("BadDigest", Fails(() => S3Http.VerifyChecksums(Bytes("hellp"), headers)).Code);
    }
}
