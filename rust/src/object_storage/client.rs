//! [`S3ClientStore`]: a remote S3 endpoint as an [`ObjectStore`], so another
//! `clink`, MinIO or any S3-compatible service can be a replica (or the
//! primary) of a [`ReplicatedObjectStore`](super::ReplicatedObjectStore).
//!
//! Requests are signed with Signature Version 4 and sent over HTTP or
//! HTTPS (rustls), one connection per request. S3 has no request that returns the bytes of
//! an uploaded part, so [`ObjectStore::read_part`] is not implemented, and
//! the part sizes of remote multipart objects are not known.

use std::io::{BufReader, Read, Write};
use std::net::TcpStream;
#[cfg(not(target_arch = "wasm32"))]
use std::sync::Arc;
use std::time::Duration;

use super::descriptor::percent_encode;
use super::digest::sha256_hex;
use super::http::{read_response, Response};
use super::sigv4::{self, Credentials};
use super::time::{parse_iso8601, parse_rfc1123};
use super::xml::{escape, parse, Element};
use super::{
    now_millis, BucketInfo, ObjectInfo, ObjectMeta, ObjectStore, PartInfo, S3Error, S3Result,
    UploadInfo, WriteCondition, MAX_BODY, STORED_HEADERS,
};

/// A remote S3 endpoint.
#[derive(Clone, Debug)]
pub struct S3ClientStore {
    /// `host:port`.
    authority: String,
    credentials: Option<Credentials>,
    region: String,
    timeout: Duration,
    secure: bool,
    replicated: bool,
    #[cfg(not(target_arch = "wasm32"))]
    tls: Option<Arc<rustls::ClientConfig>>,
}

trait Stream: Read + Write {}
impl<T: Read + Write> Stream for T {}

impl S3ClientStore {
    /// `endpoint` is `http://host:port` or `https://host:port`.
    pub fn new(endpoint: &str, credentials: Option<Credentials>, region: &str) -> S3Result<Self> {
        let (secure, authority) = match endpoint.strip_prefix("https://") {
            Some(authority) => (true, authority),
            None => (
                false,
                endpoint.strip_prefix("http://").ok_or_else(|| {
                    S3Error::invalid_argument(
                        "Only http:// and https:// S3 endpoints are supported.",
                    )
                })?,
            ),
        };
        let authority = authority.trim_end_matches('/');
        if authority.is_empty() || authority.contains('/') {
            return Err(S3Error::invalid_argument(
                "An S3 endpoint is http(s)://host:port, without a path.",
            ));
        }
        Ok(Self {
            authority: authority.to_string(),
            credentials,
            region: region.to_string(),
            timeout: Duration::from_secs(60),
            secure,
            replicated: false,
            #[cfg(not(target_arch = "wasm32"))]
            tls: None,
        })
    }

    /// Trusts the roots of `config` for `https://` endpoints (Mozilla's
    /// roots otherwise).
    #[cfg(not(target_arch = "wasm32"))]
    pub fn with_tls(mut self, config: Arc<rustls::ClientConfig>) -> Self {
        self.tls = Some(config);
        self
    }

    /// Marks every request as coming from another node
    /// (`x-clink-replicated: 1`).
    pub fn with_replicated(mut self, replicated: bool) -> Self {
        self.replicated = replicated;
        self
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn host(&self) -> &str {
        let authority = self.authority.as_str();
        if let Some(rest) = authority.strip_prefix('[') {
            return rest.split_once(']').map_or(rest, |(host, _)| host);
        }
        authority
            .rsplit_once(':')
            .map_or(authority, |(host, _)| host)
    }

    fn connect(&self) -> std::io::Result<Box<dyn Stream>> {
        let address = if self.authority.contains(':') {
            self.authority.clone()
        } else if self.secure {
            format!("{}:443", self.authority)
        } else {
            format!("{}:80", self.authority)
        };
        let stream = TcpStream::connect(address)?;
        stream.set_nodelay(true)?;
        stream.set_read_timeout(Some(self.timeout))?;
        stream.set_write_timeout(Some(self.timeout))?;
        if !self.secure {
            return Ok(Box::new(stream));
        }
        self.secure_stream(stream)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn secure_stream(&self, stream: TcpStream) -> std::io::Result<Box<dyn Stream>> {
        use std::io::{Error, ErrorKind};
        let config = self
            .tls
            .clone()
            .unwrap_or_else(super::tls::default_client_config);
        let name = rustls_pki_types::ServerName::try_from(self.host().to_string())
            .map_err(|error| Error::new(ErrorKind::InvalidInput, error))?;
        let connection = rustls::ClientConnection::new(config, name).map_err(Error::other)?;
        Ok(Box::new(rustls::StreamOwned::new(connection, stream)))
    }

    #[cfg(target_arch = "wasm32")]
    fn secure_stream(&self, _: TcpStream) -> std::io::Result<Box<dyn Stream>> {
        Err(std::io::Error::other("https is not supported on wasm32"))
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn endpoint(&self) -> String {
        let scheme = if self.secure { "https" } else { "http" };
        format!("{scheme}://{}", self.authority)
    }

    fn path(bucket: &str, key: &str) -> String {
        match (bucket.is_empty(), key.is_empty()) {
            (true, _) => "/".into(),
            (false, true) => format!("/{bucket}"),
            (false, false) => format!("/{bucket}/{}", percent_encode(key, true)),
        }
    }

    /// Sends one request; S3 errors (also those in a 200 body) are errors.
    fn send(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        mut headers: Vec<(String, String)>,
        body: &[u8],
    ) -> S3Result<Response> {
        let raw_query = query
            .iter()
            .map(|(name, value)| {
                format!(
                    "{}={}",
                    percent_encode(name, false),
                    percent_encode(value, false)
                )
            })
            .collect::<Vec<_>>()
            .join("&");
        headers.push(("host".into(), self.authority.clone()));
        if self.replicated {
            headers.push((super::front::REPLICATED.into(), "1".into()));
        }
        if let Some(credentials) = &self.credentials {
            sigv4::sign(
                credentials,
                &self.region,
                method,
                path,
                &raw_query,
                &mut headers,
                &sha256_hex(body),
                now_millis(),
            )?;
        }
        let target = if raw_query.is_empty() {
            path.to_string()
        } else {
            format!("{path}?{raw_query}")
        };
        let mut text = format!("{method} {target} HTTP/1.1\r\n");
        for (name, value) in &headers {
            text.push_str(&format!("{name}: {value}\r\n"));
        }
        text.push_str(&format!(
            "content-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        ));
        let unavailable = |error: std::io::Error| {
            S3Error::unavailable(&format!("{} is unreachable: {error}", self.endpoint()))
        };
        let mut stream = self.connect().map_err(unavailable)?;
        let mut request = text.into_bytes();
        request.extend_from_slice(body);
        stream.write_all(&request).map_err(unavailable)?;
        stream.flush().map_err(unavailable)?;
        let mut reader = BufReader::new(stream);
        let response =
            read_response(&mut reader, method == "HEAD", MAX_BODY).map_err(unavailable)?;
        let failed = response.status >= 300 && response.status != 304;
        let embedded = response.status == 200 && response.body.starts_with(b"<?xml") && {
            let text = String::from_utf8_lossy(&response.body);
            parse(&text).is_ok_and(|root| root.name == "Error")
        };
        if failed || embedded {
            return Err(error_of(&response, !path[1..].contains('/')));
        }
        Ok(response)
    }

    fn xml(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        body: &[u8],
    ) -> S3Result<Element> {
        let response = self.send(method, path, query, Vec::new(), body)?;
        parse(&String::from_utf8_lossy(&response.body))
    }
}

/// The S3 error of a failed response; a `HEAD` one has no body.
fn error_of(response: &Response, bucket_level: bool) -> S3Error {
    let text = String::from_utf8_lossy(&response.body);
    if let Ok(root) = parse(&text) {
        if let Some(code) = root.text_of("Code") {
            return S3Error::new(code, response.status, root.text_of("Message").unwrap_or(""));
        }
    }
    match response.status {
        404 if bucket_level => S3Error::no_such_bucket(),
        404 => S3Error::no_such_key(),
        412 => S3Error::precondition_failed(),
        status => S3Error::new(&format!("Http{status}"), status, &text),
    }
}

fn etag(text: &str) -> String {
    text.trim().trim_matches('"').to_string()
}

fn meta_headers(meta: &ObjectMeta) -> Vec<(String, String)> {
    let mut headers = Vec::new();
    if let Some(content_type) = &meta.content_type {
        headers.push(("content-type".into(), content_type.clone()));
    }
    for (name, value) in &meta.user {
        headers.push((format!("x-amz-meta-{name}"), value.clone()));
    }
    headers.extend(meta.headers.iter().cloned());
    headers
}

/// The object a `HEAD` or `GET` response describes.
fn info_of(key: &str, response: &Response) -> ObjectInfo {
    let mut meta = ObjectMeta {
        content_type: response
            .header("content-type")
            .filter(|value| *value != "binary/octet-stream")
            .map(str::to_string),
        ..ObjectMeta::default()
    };
    for (name, value) in &response.headers {
        let name = name.to_ascii_lowercase();
        if let Some(user) = name.strip_prefix("x-amz-meta-") {
            meta.user.push((user.to_string(), value.clone()));
        } else if STORED_HEADERS.contains(&name.as_str())
            || (name.starts_with("x-amz-checksum-") && name != "x-amz-checksum-type")
        {
            meta.headers.push((name, value.clone()));
        }
    }
    let size = response
        .header("content-range")
        .and_then(|range| range.rsplit_once('/'))
        .and_then(|(_, total)| total.parse().ok())
        .or(response.content_length)
        .or_else(|| {
            response
                .header("content-length")
                .and_then(|length| length.parse().ok())
        })
        .unwrap_or(response.body.len() as u64);
    ObjectInfo {
        key: key.to_string(),
        size,
        etag: etag(response.header("etag").unwrap_or("")),
        last_modified: response
            .header("last-modified")
            .and_then(parse_rfc1123)
            .unwrap_or(0),
        meta: meta.normalized(),
        parts: Vec::new(),
    }
}

fn number<T: std::str::FromStr + Default>(element: &Element, name: &str) -> T {
    element
        .text_of(name)
        .and_then(|text| text.trim().parse().ok())
        .unwrap_or_default()
}

fn date(element: &Element, name: &str) -> u64 {
    element.text_of(name).and_then(parse_iso8601).unwrap_or(0)
}

impl ObjectStore for S3ClientStore {
    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>> {
        let root = self.xml("GET", "/", &[], b"")?;
        let buckets = root
            .child("Buckets")
            .map(|buckets| buckets.all("Bucket").collect::<Vec<_>>());
        Ok(buckets
            .unwrap_or_default()
            .into_iter()
            .map(|bucket| BucketInfo {
                name: bucket.text_of("Name").unwrap_or("").to_string(),
                created: date(bucket, "CreationDate"),
            })
            .collect())
    }

    fn create_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.send("PUT", &Self::path(bucket, ""), &[], Vec::new(), b"")
            .map(|_| ())
    }

    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.send("DELETE", &Self::path(bucket, ""), &[], Vec::new(), b"")
            .map(|_| ())
    }

    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo> {
        self.send("HEAD", &Self::path(bucket, ""), &[], Vec::new(), b"")?;
        let created = self
            .list_buckets()?
            .into_iter()
            .find(|info| info.name == bucket)
            .map_or(0, |info| info.created);
        Ok(BucketInfo {
            name: bucket.to_string(),
            created,
        })
    }

    fn put_object(
        &mut self,
        bucket: &str,
        key: &str,
        data: &[u8],
        meta: ObjectMeta,
        condition: &WriteCondition,
    ) -> S3Result<ObjectInfo> {
        let mut headers = meta_headers(&meta);
        match condition {
            WriteCondition::Always => {}
            WriteCondition::IfAbsent => headers.push(("if-none-match".into(), "*".into())),
            WriteCondition::IfMatch(tag) => {
                headers.push(("if-match".into(), format!("\"{}\"", etag(tag))))
            }
        }
        let response = self.send("PUT", &Self::path(bucket, key), &[], headers, data)?;
        Ok(ObjectInfo {
            key: key.to_string(),
            size: data.len() as u64,
            etag: etag(response.header("etag").unwrap_or("")),
            last_modified: now_millis(),
            meta,
            parts: Vec::new(),
        })
    }

    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo> {
        let headers = vec![("x-amz-checksum-mode".into(), "ENABLED".into())];
        let response = self.send("HEAD", &Self::path(bucket, key), &[], headers, b"")?;
        Ok(info_of(key, &response))
    }

    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)> {
        let mut headers = Vec::new();
        match range {
            Some((start, end)) if end > start => {
                headers.push(("range".into(), format!("bytes={start}-{}", end - 1)));
            }
            Some(_) => return Ok((self.head_object(bucket, key)?, Vec::new())),
            None => headers.push(("x-amz-checksum-mode".into(), "ENABLED".into())),
        }
        let mut response = self.send("GET", &Self::path(bucket, key), &[], headers, b"")?;
        let info = info_of(key, &response);
        Ok((info, std::mem::take(&mut response.body)))
    }

    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()> {
        self.send("DELETE", &Self::path(bucket, key), &[], Vec::new(), b"")
            .map(|_| ())
    }

    /// A server-side CopyObject that replaces the metadata.
    fn copy_object(
        &mut self,
        src_bucket: &str,
        src_key: &str,
        dst_bucket: &str,
        dst_key: &str,
        meta: ObjectMeta,
    ) -> S3Result<ObjectInfo> {
        let mut headers = meta_headers(&meta);
        headers.push((
            "x-amz-copy-source".into(),
            format!("/{src_bucket}/{}", percent_encode(src_key, true)),
        ));
        headers.push(("x-amz-metadata-directive".into(), "REPLACE".into()));
        self.send("PUT", &Self::path(dst_bucket, dst_key), &[], headers, b"")?;
        self.head_object(dst_bucket, dst_key)
    }

    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>> {
        let mut objects = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let mut query = vec![("list-type", "2"), ("prefix", prefix)];
            if let Some(token) = &token {
                query.push(("continuation-token", token.as_str()));
            }
            let root = self.xml("GET", &Self::path(bucket, ""), &query, b"")?;
            for object in root.all("Contents") {
                objects.push(ObjectInfo {
                    key: object.text_of("Key").unwrap_or("").to_string(),
                    size: number(object, "Size"),
                    etag: etag(object.text_of("ETag").unwrap_or("")),
                    last_modified: date(object, "LastModified"),
                    meta: ObjectMeta::default(),
                    parts: Vec::new(),
                });
            }
            match root.text_of("NextContinuationToken") {
                Some(next) if root.text_of("IsTruncated") == Some("true") => {
                    token = Some(next.to_string());
                }
                _ => return Ok(objects),
            }
        }
    }

    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String> {
        let response = self.send(
            "POST",
            &Self::path(bucket, key),
            &[("uploads", "")],
            meta_headers(&meta),
            b"",
        )?;
        let root = parse(&String::from_utf8_lossy(&response.body))?;
        root.text_of("UploadId")
            .map(str::to_string)
            .ok_or_else(|| S3Error::internal("The endpoint returned no UploadId."))
    }

    fn upload_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
        data: &[u8],
    ) -> S3Result<String> {
        let number = number.to_string();
        let query = [("partNumber", number.as_str()), ("uploadId", upload_id)];
        let response = self.send("PUT", &Self::path(bucket, key), &query, Vec::new(), data)?;
        Ok(etag(response.header("etag").unwrap_or("")))
    }

    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>> {
        let mut parts = Vec::new();
        let mut marker = String::from("0");
        loop {
            let query = [
                ("part-number-marker", marker.as_str()),
                ("uploadId", upload_id),
            ];
            let root = self.xml("GET", &Self::path(bucket, key), &query, b"")?;
            for part in root.all("Part") {
                parts.push(PartInfo {
                    number: number(part, "PartNumber"),
                    etag: etag(part.text_of("ETag").unwrap_or("")),
                    size: number(part, "Size"),
                    last_modified: date(part, "LastModified"),
                });
            }
            match root.text_of("NextPartNumberMarker") {
                Some(next) if root.text_of("IsTruncated") == Some("true") => {
                    marker = next.to_string()
                }
                _ => return Ok(parts),
            }
        }
    }

    fn read_part(&mut self, _: &str, _: &str, _: &str, _: u32) -> S3Result<Vec<u8>> {
        Err(S3Error::not_implemented(
            "S3 has no request that returns the bytes of an uploaded part.",
        ))
    }

    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo> {
        let mut body = String::from("<CompleteMultipartUpload>");
        for (number, tag) in parts {
            body.push_str(&format!(
                "<Part><PartNumber>{number}</PartNumber><ETag>\"{}\"</ETag></Part>",
                escape(&etag(tag))
            ));
        }
        body.push_str("</CompleteMultipartUpload>");
        self.xml(
            "POST",
            &Self::path(bucket, key),
            &[("uploadId", upload_id)],
            body.as_bytes(),
        )?;
        self.head_object(bucket, key)
    }

    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()> {
        self.send(
            "DELETE",
            &Self::path(bucket, key),
            &[("uploadId", upload_id)],
            Vec::new(),
            b"",
        )
        .map(|_| ())
    }

    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>> {
        let mut uploads = Vec::new();
        let (mut key_marker, mut id_marker) = (String::new(), String::new());
        loop {
            let query = [
                ("key-marker", key_marker.as_str()),
                ("upload-id-marker", id_marker.as_str()),
                ("uploads", ""),
            ];
            let root = self.xml("GET", &Self::path(bucket, ""), &query, b"")?;
            for upload in root.all("Upload") {
                uploads.push(UploadInfo {
                    key: upload.text_of("Key").unwrap_or("").to_string(),
                    upload_id: upload.text_of("UploadId").unwrap_or("").to_string(),
                    initiated: date(upload, "Initiated"),
                });
            }
            if root.text_of("IsTruncated") != Some("true") {
                return Ok(uploads);
            }
            key_marker = root.text_of("NextKeyMarker").unwrap_or("").to_string();
            id_marker = root.text_of("NextUploadIdMarker").unwrap_or("").to_string();
        }
    }
}
