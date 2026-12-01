//! The server and the client over TCP: signed, presigned and `aws-chunked`
//! requests.

use std::io::{BufReader, Write};
use std::net::TcpStream;
use std::thread::JoinHandle;

use super::super::digest::{base64, crc32, sha256_hex};
use super::super::http::{self, encode_aws_chunked, Response};
use super::super::sigv4::{self, Credentials, STREAMING_UNSIGNED_TRAILER, UNSIGNED_PAYLOAD};
use super::*;

pub(super) struct Running {
    address: String,
    stop: S3Shutdown,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.stop.shutdown();
        if let Some(thread) = self.thread.take() {
            thread.join().unwrap();
        }
    }
}

pub(super) fn credentials() -> Credentials {
    Credentials {
        access_key: "clinkadmin".into(),
        secret_key: "clink-secret-key".into(),
    }
}

/// A server over a fresh links catalog, signed with [`credentials`].
pub(super) fn serve(signed: bool) -> Running {
    let server = S3Server::bind("127.0.0.1:0").unwrap();
    let address = server.local_addr().unwrap().to_string();
    let stop = server.shutdown_handle().unwrap();
    let settings = S3Settings {
        credentials: if signed {
            vec![credentials()]
        } else {
            Vec::new()
        },
        ..S3Settings::default()
    };
    let thread = std::thread::spawn(move || {
        let (_dir, mut store) = catalog();
        server.serve(&mut store, settings).unwrap();
    });
    Running {
        address,
        stop,
        thread: Some(thread),
    }
}

pub(super) fn client(running: &Running, signed: bool) -> S3ClientStore {
    let credentials = signed.then(credentials);
    S3ClientStore::new(
        &format!("http://{}", running.address),
        credentials,
        "us-east-1",
    )
    .unwrap()
}

/// Sends raw request bytes and reads the response.
fn exchange(address: &str, bytes: &[u8], head: bool) -> Response {
    let mut stream = TcpStream::connect(address).unwrap();
    stream.write_all(bytes).unwrap();
    http::read_response(&mut BufReader::new(stream), head, 1 << 20).unwrap()
}

fn signed_bytes(
    address: &str,
    method: &str,
    path: &str,
    extra: &[(&str, &str)],
    hash: &str,
    body: &[u8],
) -> Vec<u8> {
    let mut headers: Vec<(String, String)> = vec![("host".into(), address.into())];
    headers.extend(
        extra
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string())),
    );
    sigv4::sign(
        &credentials(),
        "us-east-1",
        method,
        path,
        "",
        &mut headers,
        hash,
        now_millis(),
    )
    .unwrap();
    let mut out = format!("{method} {path} HTTP/1.1\r\n").into_bytes();
    for (name, value) in &headers {
        out.extend(format!("{name}: {value}\r\n").as_bytes());
    }
    out.extend(
        format!(
            "content-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        )
        .as_bytes(),
    );
    out.extend(body);
    out
}

#[test]
fn the_server_conforms_through_the_client() {
    let running = serve(true);
    // The catalog behind `serve` takes parts of 3 bytes, as the local runs.
    conformance(&mut client(&running, true));
}

#[test]
fn the_server_refuses_unsigned_and_forged_requests() {
    let running = serve(true);
    let anonymous = exchange(
        &running.address,
        b"GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n",
        false,
    );
    assert_eq!(anonymous.status, 403);
    let mut forged = S3ClientStore::new(
        &format!("http://{}", running.address),
        Some(Credentials {
            access_key: "clinkadmin".into(),
            secret_key: "wrong".into(),
        }),
        "us-east-1",
    )
    .unwrap();
    assert_eq!(
        forged.list_buckets().unwrap_err().code,
        "SignatureDoesNotMatch"
    );
    let open = serve(false);
    assert!(client(&open, false).list_buckets().unwrap().is_empty());
}

#[test]
fn the_server_takes_aws_chunked_uploads_with_trailing_checksums() {
    let running = serve(true);
    client(&running, true).create_bucket("stream").unwrap();
    let data = b"streamed through aws-chunked encoding".repeat(50);
    let crc = base64(&crc32(&data).to_be_bytes());
    let send = |trailer: &str| {
        let body = encode_aws_chunked(&data, 512, Some(("x-amz-checksum-crc32", trailer)));
        let length = data.len().to_string();
        let headers = [
            ("content-encoding", "aws-chunked"),
            ("x-amz-decoded-content-length", length.as_str()),
            ("x-amz-trailer", "x-amz-checksum-crc32"),
        ];
        let bytes = signed_bytes(
            &running.address,
            "PUT",
            "/stream/object",
            &headers,
            STREAMING_UNSIGNED_TRAILER,
            &body,
        );
        exchange(&running.address, &bytes, false)
    };
    assert_eq!(send(&base64(&[0; 4])).status, 400);
    assert_eq!(send(&crc).status, 200);
    let (_, read) = client(&running, true)
        .read_object("stream", "object", None)
        .unwrap();
    assert_eq!(read, data);

    let hash = sha256_hex(b"tampered");
    let bytes = signed_bytes(
        &running.address,
        "PUT",
        "/stream/x",
        &[],
        &hash,
        b"original",
    );
    assert_eq!(exchange(&running.address, &bytes, false).status, 400);
    let bytes = signed_bytes(
        &running.address,
        "PUT",
        "/stream/y",
        &[],
        UNSIGNED_PAYLOAD,
        b"unsigned body",
    );
    assert_eq!(exchange(&running.address, &bytes, false).status, 200);
}

#[test]
fn presigned_urls_read_without_headers() {
    let running = serve(true);
    let mut store = client(&running, true);
    store.create_bucket("share").unwrap();
    store
        .put_object(
            "share",
            "file.txt",
            b"shared",
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap();
    let query = sigv4::presign(
        &credentials(),
        "us-east-1",
        "GET",
        &running.address,
        "/share/file.txt",
        60,
        now_millis(),
    )
    .unwrap();
    let get = format!(
        "GET /share/file.txt?{query} HTTP/1.1\r\nhost: {}\r\nconnection: close\r\n\r\n",
        running.address
    );
    let response = exchange(&running.address, get.as_bytes(), false);
    assert_eq!(
        (response.status, response.body.as_slice()),
        (200, &b"shared"[..])
    );
    let tampered = get.replace("/share/file.txt?", "/share/other.txt?");
    assert_eq!(
        exchange(&running.address, tampered.as_bytes(), false).status,
        403
    );
}
