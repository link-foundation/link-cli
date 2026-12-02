//! The S3 REST API over an [`ObjectStore`]: routing a [`Request`] to its
//! operation and the operation's result to a [`Response`].
//!
//! Requests reach this module authenticated and with their bodies decoded
//! (see [`server`](super::server)); everything here runs on the thread
//! that owns the store.

use super::descriptor::{percent_decode, percent_encode};
use super::digest::base64;
use super::http::{Request, Response};
use super::time::{iso8601, parse_rfc1123, rfc1123};
use super::xml::{error_body, parse, Writer};
use super::{
    ObjectInfo, ObjectMeta, ObjectStore, S3Error, S3Result, WriteCondition, STORED_HEADERS,
};

/// What the operations need to know about the server.
#[derive(Clone, Debug)]
pub struct ApiSettings {
    /// Answered by `GetBucketLocation` and `HeadBucket`.
    pub region: String,
    /// With a domain, `<bucket>.<domain>` hosts address buckets
    /// (virtual-hosted style); path style always works.
    pub domain: Option<String>,
}

impl Default for ApiSettings {
    fn default() -> Self {
        Self {
            region: "us-east-1".into(),
            domain: None,
        }
    }
}

const OWNER: &str = "clink";
const MAX_KEYS: usize = 1000;
const CHECKSUM_PREFIX: &str = "x-amz-checksum-";
const CHECKSUMS: [&str; 5] = ["crc32", "crc32c", "crc64nvme", "sha1", "sha256"];

/// The bucket a virtual-hosted request (`<bucket>.<domain>`) addresses.
pub fn virtual_host_bucket(request: &Request, settings: &ApiSettings) -> Option<String> {
    let (domain, host) = (settings.domain.as_ref()?, request.header("host")?);
    let host = host.rsplit_once(':').map_or(host, |(name, _)| name);
    host.strip_suffix(&format!(".{domain}")).map(str::to_string)
}

/// The bucket and key a request addresses.
pub fn address(request: &Request, settings: &ApiSettings) -> S3Result<(String, String)> {
    let path = percent_decode(&request.raw_path, false)?;
    let path = path.strip_prefix('/').unwrap_or(&path);
    if let Some(bucket) = virtual_host_bucket(request, settings) {
        return Ok((bucket, path.to_string()));
    }
    Ok(match path.split_once('/') {
        Some((bucket, key)) => (bucket.to_string(), key.to_string()),
        None => (path.to_string(), String::new()),
    })
}

/// The XML error response of `error`.
pub fn error_response(error: &S3Error, resource: &str, request_id: &str) -> Response {
    Response::xml(error.status, error_body(error, resource, request_id))
}

/// Executes one request against the store.
pub fn handle(store: &mut dyn ObjectStore, settings: &ApiSettings, request: &Request) -> Response {
    let resource = request.raw_path.clone();
    match route(store, settings, request) {
        Ok(response) => response,
        Err(error) => error_response(&error, &resource, ""),
    }
}

fn route(
    store: &mut dyn ObjectStore,
    settings: &ApiSettings,
    request: &Request,
) -> S3Result<Response> {
    let (bucket, key) = address(request, settings)?;
    let method = request.method.as_str();
    if bucket.is_empty() {
        return match method {
            "GET" => list_buckets(store),
            _ => Err(method_not_allowed()),
        };
    }
    if key.is_empty() {
        return bucket_operation(store, settings, request, &bucket);
    }
    let upload = request.query_value("uploadId");
    match (method, upload) {
        ("PUT", Some(upload)) => upload_part(store, request, &bucket, &key, upload),
        ("PUT", None) if request.has_query("tagging") || request.has_query("acl") => Err(
            S3Error::not_implemented("Object tagging and ACLs are not supported."),
        ),
        ("PUT", None) if request.header("x-amz-copy-source").is_some() => {
            copy_object(store, request, &bucket, &key)
        }
        ("PUT", None) => put_object(store, request, &bucket, &key),
        ("GET", Some(upload)) => list_parts(store, request, &bucket, &key, upload),
        ("GET" | "HEAD", None) if request.has_query("tagging") || request.has_query("acl") => Err(
            S3Error::not_implemented("Object tagging and ACLs are not supported."),
        ),
        ("GET", None) => get_object(store, request, &bucket, &key, false),
        ("HEAD", None) => get_object(store, request, &bucket, &key, true),
        ("DELETE", Some(upload)) => {
            store.abort_upload(&bucket, &key, upload)?;
            Ok(Response::new(204))
        }
        ("DELETE", None) => {
            store.delete_object(&bucket, &key)?;
            Ok(Response::new(204))
        }
        ("POST", None) if request.has_query("uploads") => {
            let id = store.create_upload(&bucket, &key, meta_of(request, false))?;
            let mut xml = Writer::new("InitiateMultipartUploadResult");
            xml.leaf("Bucket", &bucket)
                .leaf("Key", &key)
                .leaf("UploadId", &id);
            Ok(Response::xml(200, xml.finish()))
        }
        ("POST", Some(upload)) => complete_upload(store, request, &bucket, &key, upload),
        _ => Err(method_not_allowed()),
    }
}

fn method_not_allowed() -> S3Error {
    S3Error::new(
        "MethodNotAllowed",
        405,
        "The specified method is not allowed against this resource.",
    )
}

fn bucket_operation(
    store: &mut dyn ObjectStore,
    settings: &ApiSettings,
    request: &Request,
    bucket: &str,
) -> S3Result<Response> {
    const UNSUPPORTED: [&str; 12] = [
        "policy",
        "cors",
        "lifecycle",
        "tagging",
        "website",
        "replication",
        "encryption",
        "notification",
        "logging",
        "object-lock",
        "ownershipControls",
        "publicAccessBlock",
    ];
    if let Some(name) = UNSUPPORTED.iter().find(|name| request.has_query(name)) {
        return Err(S3Error::not_implemented(&format!(
            "The bucket {name} subresource is not supported."
        )));
    }
    match request.method.as_str() {
        "PUT" if request.query.is_empty() => {
            store.create_bucket(bucket)?;
            Ok(Response::new(200).with_header("Location", format!("/{bucket}")))
        }
        "DELETE" => {
            store.delete_bucket(bucket)?;
            Ok(Response::new(204))
        }
        "HEAD" => {
            store.head_bucket(bucket)?;
            Ok(Response::new(200).with_header("x-amz-bucket-region", &settings.region))
        }
        "POST" if request.has_query("delete") => delete_objects(store, request, bucket),
        "GET" if request.has_query("location") => {
            store.head_bucket(bucket)?;
            let region = if settings.region == "us-east-1" {
                ""
            } else {
                &settings.region
            };
            let mut xml = Writer::new("LocationConstraint");
            xml.raw(&super::xml::escape(region));
            Ok(Response::xml(200, xml.finish()))
        }
        "GET" if request.has_query("versioning") => {
            store.head_bucket(bucket)?;
            Ok(Response::xml(
                200,
                Writer::new("VersioningConfiguration").finish(),
            ))
        }
        "GET" if request.has_query("acl") => {
            store.head_bucket(bucket)?;
            let mut xml = Writer::new("AccessControlPolicy");
            xml.start("Owner")
                .leaf("ID", OWNER)
                .leaf("DisplayName", OWNER)
                .end();
            xml.start("AccessControlList").start("Grant");
            xml.raw("<Grantee xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xsi:type=\"CanonicalUser\">");
            xml.leaf("ID", OWNER).leaf("DisplayName", OWNER);
            xml.raw("</Grantee>");
            xml.leaf("Permission", "FULL_CONTROL");
            Ok(Response::xml(200, xml.finish()))
        }
        "GET" if request.has_query("uploads") => list_uploads(store, request, bucket),
        "GET" => list_objects(store, request, bucket),
        _ => Err(method_not_allowed()),
    }
}

fn list_buckets(store: &mut dyn ObjectStore) -> S3Result<Response> {
    let mut xml = Writer::new("ListAllMyBucketsResult");
    xml.start("Owner")
        .leaf("ID", OWNER)
        .leaf("DisplayName", OWNER)
        .end();
    xml.start("Buckets");
    for bucket in store.list_buckets()? {
        xml.start("Bucket")
            .leaf("Name", &bucket.name)
            .leaf("CreationDate", iso8601(bucket.created))
            .end();
    }
    xml.end();
    Ok(Response::xml(200, xml.finish()))
}

/// The metadata a request gives an object; with `checksums`, the
/// `x-amz-checksum-*` values it carried too.
fn meta_of(request: &Request, checksums: bool) -> ObjectMeta {
    let mut meta = ObjectMeta {
        content_type: request.header("content-type").map(str::to_string),
        ..ObjectMeta::default()
    };
    for (name, value) in &request.headers {
        if let Some(user) = name.strip_prefix("x-amz-meta-") {
            meta.user.push((user.to_string(), value.clone()));
        } else if STORED_HEADERS.contains(&name.as_str())
            || (checksums
                && name
                    .strip_prefix(CHECKSUM_PREFIX)
                    .is_some_and(|algorithm| CHECKSUMS.contains(&algorithm)))
        {
            meta.headers.push((name.clone(), value.clone()));
        }
    }
    meta.normalized()
}

fn write_condition(request: &Request) -> S3Result<WriteCondition> {
    match (request.header("if-none-match"), request.header("if-match")) {
        (Some("*"), None) => Ok(WriteCondition::IfAbsent),
        (None, Some(etag)) => Ok(WriteCondition::IfMatch(etag.to_string())),
        (None, None) => Ok(WriteCondition::Always),
        _ => Err(S3Error::not_implemented(
            "Only If-None-Match: * or If-Match: <etag> are supported on writes.",
        )),
    }
}

fn quoted(etag: &str) -> String {
    format!("\"{etag}\"")
}

/// Adds `x-amz-version-id` for a write to a versioned bucket (spec 2.1).
fn versioned(response: Response, info: &ObjectInfo) -> Response {
    match info.meta.get(super::features::VERSION_ID) {
        Some(vid) => response.with_header("x-amz-version-id", vid),
        None => response,
    }
}

fn put_object(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
) -> S3Result<Response> {
    let info = store.put_object(
        bucket,
        key,
        &request.body,
        meta_of(request, true),
        &write_condition(request)?,
    )?;
    let mut response = versioned(Response::new(200), &info).with_header("ETag", quoted(&info.etag));
    for (name, value) in &info.meta.headers {
        if name.starts_with(CHECKSUM_PREFIX) {
            response = response.with_header(name, value);
        }
    }
    Ok(response)
}

/// A `Range: bytes=...` header resolved against `size`, end exclusive.
fn parse_range(range: &str, size: u64) -> S3Result<Option<(u64, u64)>> {
    let Some(spec) = range.trim().strip_prefix("bytes=") else {
        return Ok(None);
    };
    if spec.contains(',') {
        return Ok(None);
    }
    let unsatisfiable = || {
        S3Error::new(
            "InvalidRange",
            416,
            "The requested range is not satisfiable",
        )
    };
    let (first, last) = spec.split_once('-').ok_or_else(unsatisfiable)?;
    let (first, last) = (first.trim(), last.trim());
    let range = if first.is_empty() {
        let suffix: u64 = last.parse().map_err(|_| unsatisfiable())?;
        if suffix == 0 {
            return Err(unsatisfiable());
        }
        (size.saturating_sub(suffix), size)
    } else {
        let start: u64 = first.parse().map_err(|_| unsatisfiable())?;
        let end = if last.is_empty() {
            size
        } else {
            let last: u64 = last.parse().map_err(|_| unsatisfiable())?;
            if last < start {
                return Ok(None);
            }
            (last + 1).min(size)
        };
        (start, end)
    };
    if range.0 >= size {
        return Err(unsatisfiable());
    }
    Ok(Some(range))
}

/// Applies `If-Match`, `If-None-Match`, `If-Modified-Since` and
/// `If-Unmodified-Since` (RFC 9110 order) under the given header names.
fn check_read_conditions(
    request: &Request,
    info: &ObjectInfo,
    prefix: &str,
    copy: bool,
) -> S3Result<Option<u16>> {
    let header = |name: &str| request.header(&format!("{prefix}{name}"));
    let matches = |list: &str| {
        list.split(',')
            .any(|etag| etag.trim() == "*" || etag.trim().trim_matches('"') == info.etag)
    };
    let seconds = info.last_modified / 1000;
    let failed = S3Error::precondition_failed;
    if let Some(list) = header("if-match") {
        if !matches(list) {
            return Err(failed());
        }
    } else if let Some(since) = header("if-unmodified-since").and_then(parse_rfc1123) {
        if seconds > since / 1000 {
            return Err(failed());
        }
    }
    if let Some(list) = header("if-none-match") {
        if matches(list) {
            return if copy { Err(failed()) } else { Ok(Some(304)) };
        }
    } else if let Some(since) = header("if-modified-since").and_then(parse_rfc1123) {
        if seconds <= since / 1000 {
            return if copy { Err(failed()) } else { Ok(Some(304)) };
        }
    }
    Ok(None)
}

fn object_headers(mut response: Response, info: &ObjectInfo, checksums: bool) -> Response {
    let content_type = info
        .meta
        .content_type
        .clone()
        .unwrap_or_else(|| "binary/octet-stream".into());
    response = response
        .with_header("ETag", quoted(&info.etag))
        .with_header("Last-Modified", rfc1123(info.last_modified))
        .with_header("Accept-Ranges", "bytes")
        .with_header("Content-Type", content_type);
    for (name, value) in &info.meta.user {
        response = response.with_header(&format!("x-amz-meta-{name}"), value);
    }
    for (name, value) in &info.meta.headers {
        if !name.starts_with(CHECKSUM_PREFIX) || checksums {
            response = response.with_header(name, value);
        }
    }
    if info.parts.len() > 1 {
        response = response.with_header("x-amz-mp-parts-count", info.parts.len().to_string());
    }
    response
}

fn get_object(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
    head: bool,
) -> S3Result<Response> {
    if request.has_query("partNumber") {
        return Err(S3Error::not_implemented(
            "GET by part number is not supported.",
        ));
    }
    let info = store.head_object(bucket, key)?;
    if let Some(status) = check_read_conditions(request, &info, "", false)? {
        return Ok(Response::new(status)
            .with_header("ETag", quoted(&info.etag))
            .with_header("Last-Modified", rfc1123(info.last_modified)));
    }
    let range = match request.header("range") {
        Some(range) => parse_range(range, info.size)?,
        None => None,
    };
    let checksums = range.is_none()
        && request
            .header("x-amz-checksum-mode")
            .is_some_and(|mode| mode.eq_ignore_ascii_case("enabled"));
    let mut response = object_headers(Response::new(200), &info, checksums);
    if let Some((start, end)) = range {
        response.status = 206;
        response = response.with_header(
            "Content-Range",
            format!("bytes {start}-{}/{}", end - 1, info.size),
        );
    }
    for (query, header) in [
        ("response-content-type", "Content-Type"),
        ("response-content-language", "Content-Language"),
        ("response-expires", "Expires"),
        ("response-cache-control", "Cache-Control"),
        ("response-content-disposition", "Content-Disposition"),
        ("response-content-encoding", "Content-Encoding"),
    ] {
        if let Some(value) = request.query_value(query) {
            response
                .headers
                .retain(|(name, _)| !name.eq_ignore_ascii_case(header));
            response = response.with_header(header, value);
        }
    }
    let (start, end) = range.unwrap_or((0, info.size));
    if head {
        response.content_length = Some(end - start);
        return Ok(response);
    }
    let (_, data) = store.read_object(bucket, key, range)?;
    Ok(response.with_body(data))
}

/// The bucket and key of `x-amz-copy-source`.
fn copy_source(request: &Request) -> S3Result<(String, String)> {
    let source = request.header("x-amz-copy-source").unwrap_or("");
    let source = source
        .split_once("?versionId=")
        .map_or(source, |(path, _)| path);
    let source = percent_decode(source, false)?;
    let source = source.strip_prefix('/').unwrap_or(&source);
    match source.split_once('/') {
        Some((bucket, key)) if !bucket.is_empty() && !key.is_empty() => {
            Ok((bucket.to_string(), key.to_string()))
        }
        _ => Err(S3Error::invalid_argument(
            "Copy Source must mention the source bucket and key: sourcebucket/sourcekey.",
        )),
    }
}

fn copy_object(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
) -> S3Result<Response> {
    let (source_bucket, source_key) = copy_source(request)?;
    let source = store.head_object(&source_bucket, &source_key)?;
    check_read_conditions(request, &source, "x-amz-copy-source-", true)?;
    let replace = request
        .header("x-amz-metadata-directive")
        .is_some_and(|directive| directive.eq_ignore_ascii_case("REPLACE"));
    if !replace && source_bucket == bucket && source_key == key {
        return Err(S3Error::new(
            "InvalidRequest",
            400,
            "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata, storage class, website redirect location or encryption attributes.",
        ));
    }
    let meta = if replace {
        let mut meta = meta_of(request, false);
        meta.headers.extend(
            source
                .meta
                .headers
                .iter()
                .filter(|(name, _)| name.starts_with(CHECKSUM_PREFIX))
                .cloned(),
        );
        meta.normalized()
    } else {
        source.meta.clone()
    };
    let (_, data) = store.read_object(&source_bucket, &source_key, None)?;
    let info = store.put_object(bucket, key, &data, meta, &write_condition(request)?)?;
    let mut xml = Writer::new("CopyObjectResult");
    xml.leaf("LastModified", iso8601(info.last_modified))
        .leaf("ETag", quoted(&info.etag));
    Ok(versioned(Response::xml(200, xml.finish()), &info))
}

fn part_number(request: &Request) -> S3Result<u32> {
    request
        .query_value("partNumber")
        .and_then(|number| number.parse().ok())
        .ok_or_else(|| {
            S3Error::invalid_argument(
                "Part number must be an integer between 1 and 10000, inclusive.",
            )
        })
}

fn upload_part(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
    upload: &str,
) -> S3Result<Response> {
    let number = part_number(request)?;
    if request.header("x-amz-copy-source").is_none() {
        let etag = store.upload_part(bucket, key, upload, number, &request.body)?;
        return Ok(Response::new(200).with_header("ETag", quoted(&etag)));
    }
    let (source_bucket, source_key) = copy_source(request)?;
    let source = store.head_object(&source_bucket, &source_key)?;
    check_read_conditions(request, &source, "x-amz-copy-source-", true)?;
    let range = match request.header("x-amz-copy-source-range") {
        Some(range) => parse_range(range, source.size)?,
        None => None,
    };
    let (_, data) = store.read_object(&source_bucket, &source_key, range)?;
    let etag = store.upload_part(bucket, key, upload, number, &data)?;
    let mut xml = Writer::new("CopyPartResult");
    xml.leaf("LastModified", iso8601(super::now_millis()))
        .leaf("ETag", quoted(&etag));
    Ok(Response::xml(200, xml.finish()))
}

fn body_text(request: &Request) -> S3Result<&str> {
    std::str::from_utf8(&request.body).map_err(|_| {
        S3Error::new(
            "MalformedXML",
            400,
            "The XML you provided was not well-formed.",
        )
    })
}

fn complete_upload(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
    upload: &str,
) -> S3Result<Response> {
    let root = parse(body_text(request)?)?;
    let mut parts = Vec::new();
    for part in root.all("Part") {
        let number = part
            .text_of("PartNumber")
            .and_then(|number| number.trim().parse().ok())
            .ok_or_else(|| S3Error::new("MalformedXML", 400, "A part has no PartNumber."))?;
        let etag = part.text_of("ETag").unwrap_or("").trim().to_string();
        parts.push((number, etag));
    }
    let info = store.complete_upload(bucket, key, upload, &parts)?;
    let mut xml = Writer::new("CompleteMultipartUploadResult");
    xml.leaf(
        "Location",
        format!("/{bucket}/{}", percent_encode(key, true)),
    )
    .leaf("Bucket", bucket)
    .leaf("Key", key)
    .leaf("ETag", quoted(&info.etag));
    Ok(versioned(Response::xml(200, xml.finish()), &info))
}

fn delete_objects(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
) -> S3Result<Response> {
    let root = parse(body_text(request)?)?;
    let quiet = root
        .text_of("Quiet")
        .is_some_and(|quiet| quiet.trim() == "true");
    let keys: Vec<String> = root
        .all("Object")
        .filter_map(|object| object.text_of("Key").map(str::to_string))
        .collect();
    if keys.len() > 1000 {
        return Err(S3Error::new(
            "MalformedXML",
            400,
            "At most 1000 keys can be deleted at once.",
        ));
    }
    store.head_bucket(bucket)?;
    let mut xml = Writer::new("DeleteResult");
    for key in keys {
        match store.delete_object(bucket, &key) {
            Ok(()) if quiet => {}
            Ok(()) => {
                xml.start("Deleted").leaf("Key", &key).end();
            }
            Err(error) => {
                xml.start("Error")
                    .leaf("Key", &key)
                    .leaf("Code", &error.code)
                    .leaf("Message", &error.message)
                    .end();
            }
        }
    }
    Ok(Response::xml(200, xml.finish()))
}

fn max_keys(request: &Request, name: &str) -> S3Result<usize> {
    match request.query_value(name) {
        None => Ok(MAX_KEYS),
        Some(value) => value
            .parse::<usize>()
            .map(|value| value.min(MAX_KEYS))
            .map_err(|_| {
                S3Error::invalid_argument(&format!(
                    "Provided {name} not an integer or within integer range"
                ))
            }),
    }
}

/// One page of a listing: keys and common prefixes after `marker`.
struct Page {
    contents: Vec<ObjectInfo>,
    prefixes: Vec<String>,
    truncated: bool,
    last: Option<String>,
}

fn page(objects: Vec<ObjectInfo>, prefix: &str, delimiter: &str, marker: &str, max: usize) -> Page {
    let mut page = Page {
        contents: Vec::new(),
        prefixes: Vec::new(),
        truncated: false,
        last: None,
    };
    let rolled_up = !delimiter.is_empty() && marker.ends_with(delimiter);
    for object in objects {
        if object.key.as_str() <= marker || (rolled_up && object.key.starts_with(marker)) {
            continue;
        }
        let common = (!delimiter.is_empty())
            .then(|| object.key[prefix.len()..].find(delimiter))
            .flatten()
            .map(|at| object.key[..prefix.len() + at + delimiter.len()].to_string());
        if let Some(common) = &common {
            if page.prefixes.last() == Some(common) {
                continue;
            }
        }
        if page.contents.len() + page.prefixes.len() >= max {
            page.truncated = true;
            break;
        }
        match common {
            Some(common) => {
                page.last = Some(common.clone());
                page.prefixes.push(common);
            }
            None => {
                page.last = Some(object.key.clone());
                page.contents.push(object);
            }
        }
    }
    page
}

fn list_objects(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
) -> S3Result<Response> {
    let v2 = request.query_value("list-type") == Some("2");
    let prefix = request.query_value("prefix").unwrap_or("");
    let delimiter = request.query_value("delimiter").unwrap_or("");
    let url = request.query_value("encoding-type") == Some("url");
    let encode = |text: &str| {
        if url {
            percent_encode(text, true)
        } else {
            text.to_string()
        }
    };
    let max = max_keys(request, "max-keys")?;
    let token = request.query_value("continuation-token");
    let marker = if v2 {
        match token {
            Some(token) => {
                String::from_utf8(super::digest::base64_decode(token).ok_or_else(|| {
                    S3Error::invalid_argument("The continuation token provided is incorrect")
                })?)
                .map_err(|_| {
                    S3Error::invalid_argument("The continuation token provided is incorrect")
                })?
            }
            None => request.query_value("start-after").unwrap_or("").to_string(),
        }
    } else {
        request.query_value("marker").unwrap_or("").to_string()
    };
    let objects = store.list_objects(bucket, prefix)?;
    let page = page(objects, prefix, delimiter, &marker, max);
    let mut xml = Writer::new("ListBucketResult");
    xml.leaf("Name", bucket)
        .leaf("Prefix", encode(prefix))
        .leaf("MaxKeys", max.to_string())
        .leaf("IsTruncated", page.truncated.to_string());
    if !delimiter.is_empty() {
        xml.leaf("Delimiter", encode(delimiter));
    }
    if url {
        xml.leaf("EncodingType", "url");
    }
    if v2 {
        xml.leaf(
            "KeyCount",
            (page.contents.len() + page.prefixes.len()).to_string(),
        );
        if let Some(token) = token {
            xml.leaf("ContinuationToken", token);
        }
        if let Some(after) = request.query_value("start-after") {
            xml.leaf("StartAfter", encode(after));
        }
        if let (true, Some(last)) = (page.truncated, &page.last) {
            xml.leaf("NextContinuationToken", base64(last.as_bytes()));
        }
    } else {
        xml.leaf("Marker", encode(&marker));
        if let (true, Some(last)) = (page.truncated, &page.last) {
            xml.leaf("NextMarker", encode(last));
        }
    }
    for object in &page.contents {
        xml.start("Contents")
            .leaf("Key", encode(&object.key))
            .leaf("LastModified", iso8601(object.last_modified))
            .leaf("ETag", quoted(&object.etag))
            .leaf("Size", object.size.to_string())
            .leaf("StorageClass", "STANDARD");
        if !v2 || request.query_value("fetch-owner") == Some("true") {
            xml.start("Owner")
                .leaf("ID", OWNER)
                .leaf("DisplayName", OWNER)
                .end();
        }
        xml.end();
    }
    for prefix in &page.prefixes {
        xml.start("CommonPrefixes")
            .leaf("Prefix", encode(prefix))
            .end();
    }
    Ok(Response::xml(200, xml.finish()))
}

fn list_uploads(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
) -> S3Result<Response> {
    let prefix = request.query_value("prefix").unwrap_or("");
    let max = max_keys(request, "max-uploads")?;
    let key_marker = request.query_value("key-marker").unwrap_or("");
    let id_marker = request.query_value("upload-id-marker").unwrap_or("");
    let uploads: Vec<_> = store
        .list_uploads(bucket)?
        .into_iter()
        .filter(|upload| upload.key.starts_with(prefix))
        .filter(|upload| {
            (upload.key.as_str(), upload.upload_id.as_str()) > (key_marker, id_marker)
                || key_marker.is_empty()
        })
        .collect();
    let truncated = uploads.len() > max;
    let mut xml = Writer::new("ListMultipartUploadsResult");
    xml.leaf("Bucket", bucket)
        .leaf("KeyMarker", key_marker)
        .leaf("UploadIdMarker", id_marker)
        .leaf("Prefix", prefix)
        .leaf("MaxUploads", max.to_string())
        .leaf("IsTruncated", truncated.to_string());
    if let (true, Some(last)) = (truncated, uploads.get(max.saturating_sub(1))) {
        xml.leaf("NextKeyMarker", &last.key)
            .leaf("NextUploadIdMarker", &last.upload_id);
    }
    for upload in uploads.iter().take(max) {
        xml.start("Upload")
            .leaf("Key", &upload.key)
            .leaf("UploadId", &upload.upload_id)
            .leaf("Initiated", iso8601(upload.initiated))
            .leaf("StorageClass", "STANDARD");
        xml.start("Initiator")
            .leaf("ID", OWNER)
            .leaf("DisplayName", OWNER)
            .end();
        xml.start("Owner")
            .leaf("ID", OWNER)
            .leaf("DisplayName", OWNER)
            .end();
        xml.end();
    }
    Ok(Response::xml(200, xml.finish()))
}

fn list_parts(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
    upload: &str,
) -> S3Result<Response> {
    let max = max_keys(request, "max-parts")?;
    let marker: u32 = request
        .query_value("part-number-marker")
        .and_then(|marker| marker.parse().ok())
        .unwrap_or(0);
    let parts: Vec<_> = store
        .list_parts(bucket, key, upload)?
        .into_iter()
        .filter(|part| part.number > marker)
        .collect();
    let truncated = parts.len() > max;
    let mut xml = Writer::new("ListPartsResult");
    xml.leaf("Bucket", bucket)
        .leaf("Key", key)
        .leaf("UploadId", upload)
        .leaf("PartNumberMarker", marker.to_string())
        .leaf("MaxParts", max.to_string())
        .leaf("IsTruncated", truncated.to_string())
        .leaf("StorageClass", "STANDARD");
    if let (true, Some(last)) = (truncated, parts.get(max.saturating_sub(1))) {
        xml.leaf("NextPartNumberMarker", last.number.to_string());
    }
    xml.start("Initiator")
        .leaf("ID", OWNER)
        .leaf("DisplayName", OWNER)
        .end();
    xml.start("Owner")
        .leaf("ID", OWNER)
        .leaf("DisplayName", OWNER)
        .end();
    for part in parts.iter().take(max) {
        xml.start("Part")
            .leaf("PartNumber", part.number.to_string())
            .leaf("LastModified", iso8601(part.last_modified))
            .leaf("ETag", quoted(&part.etag))
            .leaf("Size", part.size.to_string())
            .end();
    }
    Ok(Response::xml(200, xml.finish()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(key: &str) -> ObjectInfo {
        ObjectInfo {
            key: key.into(),
            size: 1,
            etag: "e".into(),
            last_modified: 0,
            meta: ObjectMeta::default(),
            parts: Vec::new(),
        }
    }

    #[test]
    fn ranges_follow_rfc_9110() {
        assert_eq!(parse_range("bytes=0-9", 100).unwrap(), Some((0, 10)));
        assert_eq!(parse_range("bytes=90-", 100).unwrap(), Some((90, 100)));
        assert_eq!(parse_range("bytes=-10", 100).unwrap(), Some((90, 100)));
        assert_eq!(parse_range("bytes=50-500", 100).unwrap(), Some((50, 100)));
        assert_eq!(parse_range("bytes=0-1,4-5", 100).unwrap(), None);
        assert_eq!(parse_range("bytes=100-", 100).unwrap_err().status, 416);
    }

    #[test]
    fn pages_roll_up_common_prefixes() {
        let objects: Vec<_> = ["a/1", "a/2", "b", "c/1", "d"]
            .iter()
            .map(|key| info(key))
            .collect();
        let first = page(objects.clone(), "", "/", "", 2);
        assert_eq!(first.prefixes, ["a/"]);
        assert_eq!(first.contents.len(), 1);
        assert!(first.truncated);
        assert_eq!(first.last.as_deref(), Some("b"));
        let second = page(objects.clone(), "", "/", "a/", 10);
        assert_eq!(
            second
                .contents
                .iter()
                .map(|o| o.key.as_str())
                .collect::<Vec<_>>(),
            ["b", "d"]
        );
        assert_eq!(second.prefixes, ["c/"]);
        assert!(!second.truncated);
    }

    #[test]
    fn addresses_path_and_virtual_host_style() {
        let settings = ApiSettings {
            domain: Some("s3.local".into()),
            ..ApiSettings::default()
        };
        let mut request = Request {
            raw_path: "/photos/a%20b/c".into(),
            ..Request::default()
        };
        assert_eq!(
            address(&request, &settings).unwrap(),
            ("photos".into(), "a b/c".into())
        );
        request
            .headers
            .push(("host".into(), "photos.s3.local:9000".into()));
        request.raw_path = "/a%20b".into();
        assert_eq!(
            address(&request, &settings).unwrap(),
            ("photos".into(), "a b".into())
        );
    }
}
