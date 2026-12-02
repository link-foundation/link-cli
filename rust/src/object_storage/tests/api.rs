//! The REST API, without a network.

use super::super::api::{self, ApiSettings};
use super::super::digest::{base64, crc32, md5_hex};
use super::super::http::{parse_query, Request, Response};
use super::*;

fn request(method: &str, target: &str, headers: &[(&str, &str)], body: &[u8]) -> Request {
    let (raw_path, raw_query) = target.split_once('?').unwrap_or((target, ""));
    Request {
        method: method.into(),
        raw_path: raw_path.into(),
        raw_query: raw_query.into(),
        query: parse_query(raw_query).unwrap(),
        headers: headers
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect(),
        body: body.to_vec(),
        keep_alive: true,
        ..Request::default()
    }
}

fn call(
    store: &mut dyn ObjectStore,
    method: &str,
    target: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> Response {
    api::handle(
        store,
        &ApiSettings::default(),
        &request(method, target, headers, body),
    )
}

fn text(response: &Response) -> String {
    String::from_utf8_lossy(&response.body).into_owned()
}

#[test]
fn the_api_serves_buckets_listings_and_errors() {
    let (_dir, mut store) = catalog();
    let s = &mut store;
    assert_eq!(call(s, "PUT", "/docs", &[], b"").status, 200);
    assert_eq!(
        call(s, "HEAD", "/docs", &[], b"").header("x-amz-bucket-region"),
        Some("us-east-1")
    );
    assert!(text(&call(s, "GET", "/docs?location", &[], b"")).contains("LocationConstraint"));
    assert!(text(&call(s, "GET", "/", &[], b"")).contains("<Name>docs</Name>"));
    for key in ["a/1", "a/2", "b/1", "c"] {
        assert_eq!(
            call(s, "PUT", &format!("/docs/{key}"), &[], key.as_bytes()).status,
            200
        );
    }
    let listing = text(&call(
        s,
        "GET",
        "/docs?list-type=2&delimiter=/&max-keys=2",
        &[],
        b"",
    ));
    assert!(listing.contains("<Prefix>a/</Prefix>") && listing.contains("<Prefix>b/</Prefix>"));
    assert!(listing.contains("<IsTruncated>true</IsTruncated>"));
    let token = listing
        .split("<NextContinuationToken>")
        .nth(1)
        .unwrap()
        .split('<')
        .next()
        .unwrap();
    let rest = text(&call(
        s,
        "GET",
        &format!("/docs?list-type=2&delimiter=/&continuation-token={token}"),
        &[],
        b"",
    ));
    assert!(rest.contains("<Key>c</Key>") && rest.contains("<IsTruncated>false</IsTruncated>"));
    let v1 = text(&call(s, "GET", "/docs?prefix=a/&marker=a/1", &[], b""));
    assert!(v1.contains("<Key>a/2</Key>") && !v1.contains("<Key>a/1</Key>"));
    let delete = "<Delete><Object><Key>a/1</Key></Object><Object><Key>a/2</Key></Object></Delete>";
    let deleted = text(&call(s, "POST", "/docs?delete", &[], delete.as_bytes()));
    assert_eq!(deleted.matches("<Deleted>").count(), 2);
    let missing = call(s, "GET", "/nothing/here", &[], b"");
    assert_eq!(missing.status, 404);
    assert!(text(&missing).contains("<Code>NoSuchBucket</Code>"));
    assert_eq!(call(s, "GET", "/docs?policy", &[], b"").status, 501);
    assert_eq!(call(s, "DELETE", "/docs", &[], b"").status, 409);
    assert_eq!(call(s, "PATCH", "/docs/c", &[], b"").status, 405);
}

#[test]
fn the_api_reads_ranges_and_conditions() {
    let (_dir, mut store) = catalog();
    let s = &mut store;
    call(s, "PUT", "/bin", &[], b"");
    let put = call(
        s,
        "PUT",
        "/bin/file",
        &[("content-type", "text/plain"), ("x-amz-meta-tag", "v")],
        b"0123456789",
    );
    let etag = put.header("etag").unwrap().to_string();
    let get = call(s, "GET", "/bin/file", &[], b"");
    assert_eq!((get.status, get.body.as_slice()), (200, &b"0123456789"[..]));
    assert_eq!(get.header("x-amz-meta-tag"), Some("v"));
    assert_eq!(get.header("content-type"), Some("text/plain"));
    let range = call(s, "GET", "/bin/file", &[("range", "bytes=2-4")], b"");
    assert_eq!((range.status, range.body.as_slice()), (206, &b"234"[..]));
    assert_eq!(range.header("content-range"), Some("bytes 2-4/10"));
    assert_eq!(
        call(s, "GET", "/bin/file", &[("range", "bytes=-3")], b"").body,
        b"789"
    );
    assert_eq!(
        call(s, "GET", "/bin/file", &[("range", "bytes=20-")], b"").status,
        416
    );
    assert_eq!(
        call(s, "GET", "/bin/file", &[("if-none-match", &etag)], b"").status,
        304
    );
    assert_eq!(
        call(s, "GET", "/bin/file", &[("if-match", "\"nope\"")], b"").status,
        412
    );
    let overridden = call(
        s,
        "GET",
        "/bin/file?response-content-type=application/json",
        &[],
        b"",
    );
    assert_eq!(overridden.header("content-type"), Some("application/json"));
    assert_eq!(
        call(s, "PUT", "/bin/file", &[("if-none-match", "*")], b"x").status,
        412
    );

    let copied = call(
        s,
        "PUT",
        "/bin/copy",
        &[("x-amz-copy-source", "/bin/file")],
        b"",
    );
    assert!(text(&copied).contains("CopyObjectResult"));
    let copy = call(s, "GET", "/bin/copy", &[], b"");
    assert_eq!(
        (copy.body.as_slice(), copy.header("x-amz-meta-tag")),
        (&b"0123456789"[..], Some("v"))
    );
    let replaced = [
        ("x-amz-copy-source", "/bin/file"),
        ("x-amz-metadata-directive", "REPLACE"),
    ];
    call(s, "PUT", "/bin/copy", &replaced, b"");
    assert_eq!(
        call(s, "HEAD", "/bin/copy", &[], b"").header("x-amz-meta-tag"),
        None
    );
    assert_eq!(
        call(
            s,
            "PUT",
            "/bin/file",
            &[("x-amz-copy-source", "/bin/file")],
            b""
        )
        .status,
        400
    );
    assert_eq!(call(s, "DELETE", "/bin/copy", &[], b"").status, 204);
}

#[test]
fn the_api_runs_multipart_uploads_and_checksums() {
    let (_dir, mut store) = catalog();
    let s = &mut store;
    call(s, "PUT", "/big", &[], b"");
    let started = text(&call(
        s,
        "POST",
        "/big/movie?uploads",
        &[("content-type", "video/mp4")],
        b"",
    ));
    let id = started
        .split("<UploadId>")
        .nth(1)
        .unwrap()
        .split('<')
        .next()
        .unwrap()
        .to_string();
    let one = call(
        s,
        "PUT",
        &format!("/big/movie?partNumber=1&uploadId={id}"),
        &[],
        b"abc",
    );
    call(s, "PUT", "/big/source", &[], b"xxdexx");
    let two = call(
        s,
        "PUT",
        &format!("/big/movie?partNumber=2&uploadId={id}"),
        &[
            ("x-amz-copy-source", "/big/source"),
            ("x-amz-copy-source-range", "bytes=2-3"),
        ],
        b"",
    );
    assert!(text(&two).contains("CopyPartResult"));
    let two_etag = format!("\"{}\"", md5_hex(b"de"));
    assert!(text(&call(
        s,
        "GET",
        &format!("/big/movie?uploadId={id}"),
        &[],
        b""
    ))
    .contains("<PartNumber>2</PartNumber>"));
    assert!(text(&call(s, "GET", "/big?uploads", &[], b"")).contains(&id));
    let complete = format!(
        "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>{}</ETag></Part><Part><PartNumber>2</PartNumber><ETag>{two_etag}</ETag></Part></CompleteMultipartUpload>",
        one.header("etag").unwrap()
    );
    let done = call(
        s,
        "POST",
        &format!("/big/movie?uploadId={id}"),
        &[],
        complete.as_bytes(),
    );
    assert!(
        text(&done).contains("-2&quot;") || text(&done).contains("-2\""),
        "{}",
        text(&done)
    );
    let movie = call(s, "GET", "/big/movie", &[], b"");
    assert_eq!(
        (movie.body.as_slice(), movie.header("x-amz-mp-parts-count")),
        (&b"abcde"[..], Some("2"))
    );
    assert_eq!(movie.header("content-type"), Some("video/mp4"));

    let crc = base64(&crc32(b"data").to_be_bytes());
    let checked = call(
        s,
        "PUT",
        "/big/crc",
        &[("x-amz-checksum-crc32", &crc)],
        b"data",
    );
    assert_eq!(checked.status, 200);
    let head = call(
        s,
        "HEAD",
        "/big/crc",
        &[("x-amz-checksum-mode", "ENABLED")],
        b"",
    );
    assert_eq!(head.header("x-amz-checksum-crc32"), Some(crc.as_str()));
    assert_eq!(
        call(s, "HEAD", "/big/crc", &[], b"").header("x-amz-checksum-crc32"),
        None
    );
}
