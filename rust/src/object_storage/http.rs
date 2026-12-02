//! HTTP/1.1 as S3 needs it, for the server and the client: requests and
//! responses with `Content-Length` or chunked bodies, `Expect:
//! 100-continue`, keep-alive, and the `aws-chunked` content encoding the
//! AWS SDKs stream uploads in.

use std::io::{self, BufRead, Read, Write};

use super::descriptor::percent_decode;
use super::digest::checksum;
use super::sigv4::{constant_time_eq, Verified};
use super::{S3Error, S3Result};

/// The largest head (request line and headers) accepted.
pub const MAX_HEAD: usize = 64 * 1024;

/// A parsed request.
#[derive(Clone, Debug, Default)]
pub struct Request {
    pub method: String,
    /// The path as sent, still percent-encoded.
    pub raw_path: String,
    /// The query as sent, still percent-encoded.
    pub raw_query: String,
    /// The decoded query pairs.
    pub query: Vec<(String, String)>,
    /// Headers with lowercase names, in order.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// Whether the connection stays open after the response.
    pub keep_alive: bool,
    /// Who sent the request; the server fills it in.
    pub client: Client,
}

/// What the server knows about the sender of a request.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Client {
    /// The peer address (`aws:SourceIp`).
    pub address: Option<std::net::IpAddr>,
    /// Whether the request came over TLS (`aws:SecureTransport`).
    pub secure: bool,
    /// The access key of a signed request.
    pub access_key: Option<String>,
    /// An unsigned request to a server with credentials. The default (not
    /// anonymous, no key) is the owner of a server without credentials.
    pub anonymous: bool,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }

    pub fn query_value(&self, name: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(field, _)| field == name)
            .map(|(_, value)| value.as_str())
    }

    pub fn has_query(&self, name: &str) -> bool {
        self.query.iter().any(|(field, _)| field == name)
    }
}

pub fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(field, _)| field.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

/// Decodes `a=1&b&c=%20` into pairs.
pub fn parse_query(raw_query: &str) -> S3Result<Vec<(String, String)>> {
    raw_query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            Ok((percent_decode(name, true)?, percent_decode(value, true)?))
        })
        .collect()
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_string())
}

fn read_line(reader: &mut impl BufRead, budget: &mut usize) -> io::Result<Option<String>> {
    let mut line = Vec::new();
    let read = reader
        .take(*budget as u64 + 1)
        .read_until(b'\n', &mut line)?;
    if read == 0 {
        return Ok(None);
    }
    if read > *budget {
        return Err(invalid("the request head is too large"));
    }
    *budget -= read;
    while matches!(line.last(), Some(b'\n' | b'\r')) {
        line.pop();
    }
    String::from_utf8(line)
        .map(Some)
        .map_err(|_| invalid("the request head is not UTF-8"))
}

fn read_headers(
    reader: &mut impl BufRead,
    budget: &mut usize,
) -> io::Result<Vec<(String, String)>> {
    let mut headers = Vec::new();
    loop {
        let line = read_line(reader, budget)?.ok_or_else(|| invalid("the head ended early"))?;
        if line.is_empty() {
            return Ok(headers);
        }
        let (name, value) = line
            .split_once(':')
            .ok_or_else(|| invalid("a header has no colon"))?;
        headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
    }
}

/// Reads a `Transfer-Encoding: chunked` body.
fn read_chunked(reader: &mut impl BufRead, max_body: usize) -> io::Result<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        let mut budget = MAX_HEAD;
        let line = read_line(reader, &mut budget)?.ok_or_else(|| invalid("a chunk ended early"))?;
        let size = usize::from_str_radix(line.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| invalid("a chunk size is not hexadecimal"))?;
        if size == 0 {
            read_headers(reader, &mut budget)?;
            return Ok(body);
        }
        if body.len() + size > max_body {
            return Err(invalid("the body is too large"));
        }
        let start = body.len();
        body.resize(start + size, 0);
        reader.read_exact(&mut body[start..])?;
        let mut end = [0; 2];
        reader.read_exact(&mut end)?;
    }
}

/// Reads the next request of a connection, `None` when it is closed.
/// Answers `Expect: 100-continue` on `writer` before reading the body.
pub fn read_request(
    reader: &mut impl BufRead,
    writer: &mut impl Write,
    max_body: usize,
) -> io::Result<Option<Request>> {
    let mut budget = MAX_HEAD;
    let line = loop {
        match read_line(reader, &mut budget)? {
            None => return Ok(None),
            Some(line) if line.is_empty() => continue,
            Some(line) => break line,
        }
    };
    let mut words = line.split_whitespace();
    let (Some(method), Some(target), Some(version)) = (words.next(), words.next(), words.next())
    else {
        return Err(invalid("a malformed request line"));
    };
    let headers = read_headers(reader, &mut budget)?;
    let (raw_path, raw_query) = target.split_once('?').unwrap_or((target, ""));
    let connection = header(&headers, "connection")
        .unwrap_or("")
        .to_ascii_lowercase();
    let keep_alive = if version == "HTTP/1.0" {
        connection.contains("keep-alive")
    } else {
        !connection.contains("close")
    };
    let expects =
        header(&headers, "expect").is_some_and(|value| value.eq_ignore_ascii_case("100-continue"));
    let chunked = header(&headers, "transfer-encoding")
        .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    let length = match header(&headers, "content-length") {
        Some(value) => value
            .parse::<usize>()
            .map_err(|_| invalid("a malformed Content-Length"))?,
        None => 0,
    };
    if length > max_body {
        return Err(invalid("the body is too large"));
    }
    if expects && (chunked || length > 0) {
        writer.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
        writer.flush()?;
    }
    let body = if chunked {
        read_chunked(reader, max_body)?
    } else {
        let mut body = vec![0; length];
        reader.read_exact(&mut body)?;
        body
    };
    Ok(Some(Request {
        method: method.to_string(),
        raw_path: raw_path.to_string(),
        raw_query: raw_query.to_string(),
        query: parse_query(raw_query).map_err(|error| invalid(&error.message))?,
        headers,
        body,
        keep_alive,
        client: Client::default(),
    }))
}

/// A response.
#[derive(Clone, Debug, Default)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// For `HEAD`: the length announced without a body.
    pub content_length: Option<u64>,
}

impl Response {
    pub fn new(status: u16) -> Self {
        Self {
            status,
            ..Self::default()
        }
    }

    pub fn with_header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_string(), value.into()));
        self
    }

    pub fn with_body(mut self, body: impl Into<Vec<u8>>) -> Self {
        self.body = body.into();
        self
    }

    pub fn xml(status: u16, body: String) -> Self {
        Self::new(status)
            .with_header("Content-Type", "application/xml")
            .with_body(body)
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }
}

pub fn reason(status: u16) -> &'static str {
    match status {
        100 => "Continue",
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        304 => "Not Modified",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        411 => "Length Required",
        412 => "Precondition Failed",
        413 => "Payload Too Large",
        416 => "Range Not Satisfiable",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Unknown",
    }
}

/// Writes a response; a `HEAD` response announces its length, sends no body.
pub fn write_response(
    writer: &mut impl Write,
    response: &Response,
    head: bool,
    keep_alive: bool,
) -> io::Result<()> {
    let mut text = format!(
        "HTTP/1.1 {} {}\r\n",
        response.status,
        reason(response.status)
    );
    for (name, value) in &response.headers {
        text.push_str(&format!("{name}: {value}\r\n"));
    }
    let length = response
        .content_length
        .unwrap_or(response.body.len() as u64);
    if response.status != 204 && response.status != 304 {
        text.push_str(&format!("Content-Length: {length}\r\n"));
    }
    text.push_str(if keep_alive {
        "Connection: keep-alive\r\n\r\n"
    } else {
        "Connection: close\r\n\r\n"
    });
    writer.write_all(text.as_bytes())?;
    if !head {
        writer.write_all(&response.body)?;
    }
    writer.flush()
}

/// Reads a response; `head` when it answers a `HEAD` request.
pub fn read_response(
    reader: &mut impl BufRead,
    head: bool,
    max_body: usize,
) -> io::Result<Response> {
    loop {
        let mut budget = MAX_HEAD;
        let line =
            read_line(reader, &mut budget)?.ok_or_else(|| invalid("the connection closed"))?;
        let status: u16 = line
            .split_whitespace()
            .nth(1)
            .and_then(|status| status.parse().ok())
            .ok_or_else(|| invalid("a malformed status line"))?;
        let headers = read_headers(reader, &mut budget)?;
        if status == 100 {
            continue;
        }
        let chunked = header(&headers, "transfer-encoding")
            .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
        let length = header(&headers, "content-length").and_then(|value| value.parse::<u64>().ok());
        let body = if head || status == 204 || status == 304 {
            Vec::new()
        } else if chunked {
            read_chunked(reader, max_body)?
        } else if let Some(length) = length {
            if length as usize > max_body {
                return Err(invalid("the body is too large"));
            }
            let mut body = vec![0; length as usize];
            reader.read_exact(&mut body)?;
            body
        } else {
            let mut body = Vec::new();
            reader.take(max_body as u64 + 1).read_to_end(&mut body)?;
            body
        };
        return Ok(Response {
            status,
            headers,
            body,
            content_length: length,
        });
    }
}

fn bad_digest(message: &str) -> S3Error {
    S3Error::new("BadDigest", 400, message)
}

fn incomplete() -> S3Error {
    S3Error::new(
        "IncompleteBody",
        400,
        "You did not provide the number of bytes specified by the Content-Length HTTP header.",
    )
}

fn take_line<'a>(body: &'a [u8], at: &mut usize) -> S3Result<&'a str> {
    let rest = body.get(*at..).ok_or_else(incomplete)?;
    let end = rest
        .windows(2)
        .position(|window| window == b"\r\n")
        .ok_or_else(incomplete)?;
    *at += end + 2;
    std::str::from_utf8(&rest[..end]).map_err(|_| incomplete())
}

/// Header names and values, names in lower case.
pub type Headers = Vec<(String, String)>;

/// Decodes an `aws-chunked` body. With `verified`, every chunk signature
/// (and the trailer signature) is checked against the seed signature of
/// the request; the trailing headers are returned.
pub fn decode_aws_chunked(
    body: &[u8],
    verified: Option<&Verified>,
) -> S3Result<(Vec<u8>, Headers)> {
    let mut data = Vec::with_capacity(body.len());
    let mut at = 0;
    let mut previous = verified.map(|verified| verified.signature.clone());
    loop {
        let line = take_line(body, &mut at)?;
        let mut fields = line.split(';');
        let size = usize::from_str_radix(fields.next().unwrap_or("").trim(), 16)
            .map_err(|_| incomplete())?;
        let signature = fields.find_map(|field| field.trim().strip_prefix("chunk-signature="));
        let chunk = body.get(at..at + size).ok_or_else(incomplete)?;
        if let (Some(verified), Some(previous)) = (verified, previous.as_mut()) {
            let signature = signature.ok_or_else(|| {
                S3Error::new("SignatureDoesNotMatch", 403, "A chunk has no signature.")
            })?;
            let expected = verified.chunk_signature(previous, chunk);
            if !constant_time_eq(expected.as_bytes(), signature.as_bytes()) {
                return Err(S3Error::new(
                    "SignatureDoesNotMatch",
                    403,
                    "The chunk signature does not match.",
                ));
            }
            *previous = expected;
        }
        data.extend_from_slice(chunk);
        at += size;
        if size == 0 {
            break;
        }
        if body.get(at..at + 2) != Some(b"\r\n") {
            return Err(incomplete());
        }
        at += 2;
    }
    let mut trailers = Vec::new();
    let mut trailer_signature = None;
    while at < body.len() {
        let line = take_line(body, &mut at)?;
        if line.is_empty() {
            continue;
        }
        let (name, value) = line.split_once(':').ok_or_else(incomplete)?;
        let name = name.trim().to_ascii_lowercase();
        if name == "x-amz-trailer-signature" {
            trailer_signature = Some(value.trim().to_string());
        } else {
            trailers.push((name, value.trim().to_string()));
        }
    }
    if let (Some(verified), Some(previous), Some(signature)) =
        (verified, previous.as_ref(), trailer_signature.as_ref())
    {
        let text: String = trailers
            .iter()
            .map(|(name, value)| format!("{name}:{value}\n"))
            .collect();
        let expected = verified.trailer_signature(previous, &text);
        if !constant_time_eq(expected.as_bytes(), signature.as_bytes()) {
            return Err(S3Error::new(
                "SignatureDoesNotMatch",
                403,
                "The trailer signature does not match.",
            ));
        }
    }
    Ok((data, trailers))
}

/// Encodes `data` as an unsigned `aws-chunked` body with a checksum trailer.
pub fn encode_aws_chunked(data: &[u8], chunk: usize, trailer: Option<(&str, &str)>) -> Vec<u8> {
    let mut body = Vec::with_capacity(data.len() + 64);
    for piece in data.chunks(chunk.max(1)) {
        body.extend_from_slice(format!("{:x}\r\n", piece.len()).as_bytes());
        body.extend_from_slice(piece);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(b"0\r\n");
    if let Some((name, value)) = trailer {
        body.extend_from_slice(format!("{name}:{value}\r\n").as_bytes());
    }
    body.extend_from_slice(b"\r\n");
    body
}

/// Checks `Content-MD5` and every `x-amz-checksum-*` header or trailer
/// against the bytes received.
pub fn verify_checksums(data: &[u8], headers: &[(String, String)]) -> S3Result<()> {
    if let Some(expected) = header(headers, "content-md5") {
        let actual = super::digest::base64(&super::digest::md5(data));
        if expected.trim() != actual {
            return Err(bad_digest(
                "The Content-MD5 you specified did not match what we received.",
            ));
        }
    }
    for (name, value) in headers {
        if let Some(algorithm) = name.strip_prefix("x-amz-checksum-") {
            if matches!(algorithm, "type" | "algorithm" | "mode") {
                continue;
            }
            match checksum(algorithm, data) {
                Some(actual) if actual == value.trim() => {}
                Some(_) => {
                    return Err(bad_digest(&format!(
                        "The {} you specified did not match the calculated checksum.",
                        algorithm.to_ascii_uppercase()
                    )))
                }
                None => {
                    return Err(S3Error::invalid_argument(&format!(
                        "The checksum algorithm {algorithm} is not supported."
                    )))
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::object_storage::digest::{base64, crc32};

    #[test]
    fn reads_requests_with_continue_and_chunked_bodies() {
        let text = "PUT /b/k?uploads&x=a%20b HTTP/1.1\r\nHost: h\r\nExpect: 100-continue\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2;ext=1\r\nde\r\n0\r\n\r\nGET / HTTP/1.1\r\nConnection: close\r\n\r\n";
        let mut reader = io::BufReader::new(text.as_bytes());
        let mut written = Vec::new();
        let request = read_request(&mut reader, &mut written, 1024)
            .unwrap()
            .unwrap();
        assert_eq!(written, b"HTTP/1.1 100 Continue\r\n\r\n");
        assert_eq!(request.method, "PUT");
        assert_eq!(request.raw_path, "/b/k");
        assert_eq!(request.query_value("x"), Some("a b"));
        assert!(request.has_query("uploads"));
        assert_eq!(request.body, b"abcde");
        assert!(request.keep_alive);
        let next = read_request(&mut reader, &mut written, 1024)
            .unwrap()
            .unwrap();
        assert!(!next.keep_alive);
        assert!(read_request(&mut reader, &mut written, 1024)
            .unwrap()
            .is_none());
    }

    #[test]
    fn refuses_bodies_over_the_limit() {
        let text = "PUT / HTTP/1.1\r\nContent-Length: 10\r\n\r\n0123456789";
        let mut reader = io::BufReader::new(text.as_bytes());
        assert!(read_request(&mut reader, &mut Vec::new(), 5).is_err());
    }

    #[test]
    fn writes_and_reads_responses() {
        let response = Response::new(200)
            .with_header("ETag", "\"x\"")
            .with_body("hello");
        let mut wire = Vec::new();
        write_response(&mut wire, &response, false, true).unwrap();
        let read = read_response(&mut io::BufReader::new(wire.as_slice()), false, 100).unwrap();
        assert_eq!(read.status, 200);
        assert_eq!(read.body, b"hello");
        assert_eq!(read.header("etag"), Some("\"x\""));

        let mut wire = Vec::new();
        let head = Response {
            content_length: Some(42),
            ..Response::new(200)
        };
        write_response(&mut wire, &head, true, false).unwrap();
        let read = read_response(&mut io::BufReader::new(wire.as_slice()), true, 100).unwrap();
        assert_eq!(read.content_length, Some(42));
        assert!(read.body.is_empty());
    }

    #[test]
    fn decodes_unsigned_aws_chunked_bodies_with_trailers() {
        let data = b"hello, world";
        let sum = base64(&crc32(data).to_be_bytes());
        let body = encode_aws_chunked(data, 5, Some(("x-amz-checksum-crc32", &sum)));
        let (decoded, trailers) = decode_aws_chunked(&body, None).unwrap();
        assert_eq!(decoded, data);
        verify_checksums(&decoded, &trailers).unwrap();
        let wrong = vec![("x-amz-checksum-crc32".to_string(), "AAAAAA==".to_string())];
        assert_eq!(
            verify_checksums(&decoded, &wrong).unwrap_err().code,
            "BadDigest"
        );
        assert_eq!(
            decode_aws_chunked(b"5\r\nabc", None).unwrap_err().code,
            "IncompleteBody"
        );
    }

    #[test]
    fn verifies_content_md5() {
        let headers = vec![(
            "content-md5".to_string(),
            "XUFAKrxLKna5cZ2REBfFkg==".to_string(),
        )];
        verify_checksums(b"hello", &headers).unwrap();
        assert_eq!(
            verify_checksums(b"hellp", &headers).unwrap_err().code,
            "BadDigest"
        );
    }
}
