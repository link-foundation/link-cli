//! The S3 REST endpoint: one thread accepts connections, one thread per
//! connection parses HTTP, authenticates (Signature Version 4) and decodes
//! bodies, and the thread that called [`S3Server::serve`] owns the store
//! and executes the operations one at a time, as the GraphQL server does.

use std::io::{BufReader, ErrorKind};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;

use super::api::{self, ApiSettings};
use super::digest::sha256_hex;
use super::http::{read_request, verify_checksums, write_response, Request, Response};
use super::sigv2;
use super::sigv4::{
    self, Credentials, STREAMING_PAYLOAD, STREAMING_PAYLOAD_TRAILER, STREAMING_UNSIGNED_TRAILER,
};
use super::{now_millis, ObjectStore, S3Error, S3Result};

/// How the server authenticates and limits requests.
#[derive(Clone, Debug)]
pub struct S3Settings {
    /// The accepted key pairs; none means anonymous access for everyone.
    pub credentials: Vec<Credentials>,
    pub api: ApiSettings,
    /// The largest request body accepted, in bytes.
    pub max_body: usize,
    /// How often [`ObjectStore::maintain`] runs while the server is idle
    /// (asynchronous replication, garbage collection).
    pub maintain_every: Duration,
    /// How long an idle connection is kept open.
    pub idle_timeout: Duration,
}

impl Default for S3Settings {
    fn default() -> Self {
        Self {
            credentials: Vec::new(),
            api: ApiSettings::default(),
            max_body: 5 * 1024 * 1024 * 1024,
            maintain_every: Duration::from_secs(1),
            idle_timeout: Duration::from_secs(120),
        }
    }
}

enum Job {
    Request {
        request: Request,
        reply: Sender<Response>,
    },
    Shutdown,
}

/// Stops a running [`S3Server`] from any thread (a Ctrl+C handler).
#[derive(Clone)]
pub struct S3Shutdown {
    jobs: Sender<Job>,
    stopping: Arc<AtomicBool>,
    address: SocketAddr,
}

impl S3Shutdown {
    pub fn shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let _ = self.jobs.send(Job::Shutdown);
        let _ = TcpStream::connect(self.address);
    }
}

/// A bound S3 endpoint.
pub struct S3Server {
    listener: TcpListener,
    jobs: Sender<Job>,
    inbox: Receiver<Job>,
    stopping: Arc<AtomicBool>,
}

impl S3Server {
    pub fn bind(address: &str) -> Result<Self> {
        let (jobs, inbox) = channel();
        Ok(Self {
            listener: TcpListener::bind(address)?,
            jobs,
            inbox,
            stopping: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn local_addr(&self) -> Result<SocketAddr> {
        Ok(self.listener.local_addr()?)
    }

    pub fn shutdown_handle(&self) -> Result<S3Shutdown> {
        Ok(S3Shutdown {
            jobs: self.jobs.clone(),
            stopping: Arc::clone(&self.stopping),
            address: self.local_addr()?,
        })
    }

    /// Serves until [`S3Shutdown::shutdown`]; operations run on this thread.
    pub fn serve(self, store: &mut dyn ObjectStore, settings: S3Settings) -> Result<()> {
        let Self {
            listener,
            jobs,
            inbox,
            stopping,
        } = self;
        let settings = Arc::new(settings);
        let shared = Arc::clone(&settings);
        let accepting = Arc::clone(&stopping);
        std::thread::spawn(move || {
            let ids = Arc::new(AtomicU64::new(0));
            for stream in listener.incoming().flatten() {
                if accepting.load(Ordering::SeqCst) {
                    return;
                }
                let (jobs, settings, ids) = (jobs.clone(), Arc::clone(&shared), Arc::clone(&ids));
                std::thread::spawn(move || {
                    let _ = connection(stream, &jobs, &settings, &ids);
                });
            }
        });
        run_jobs(store, &settings, &inbox);
        Ok(())
    }
}

fn run_jobs(store: &mut dyn ObjectStore, settings: &S3Settings, inbox: &Receiver<Job>) {
    loop {
        match inbox.recv_timeout(settings.maintain_every) {
            Ok(Job::Request { request, reply }) => {
                let _ = reply.send(api::handle(store, &settings.api, &request));
            }
            Ok(Job::Shutdown) | Err(RecvTimeoutError::Disconnected) => {
                let _ = store.maintain();
                return;
            }
            Err(RecvTimeoutError::Timeout) => {
                let _ = store.maintain();
            }
        }
    }
}

fn connection(
    stream: TcpStream,
    jobs: &Sender<Job>,
    settings: &S3Settings,
    ids: &AtomicU64,
) -> std::io::Result<()> {
    stream.set_read_timeout(Some(settings.idle_timeout))?;
    // Small responses go out at once rather than waiting for delayed ACKs.
    stream.set_nodelay(true)?;
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    loop {
        let id = format!("{:016X}", ids.fetch_add(1, Ordering::Relaxed) + 1);
        let request = match read_request(&mut reader, &mut writer, settings.max_body) {
            Ok(Some(request)) => request,
            Ok(None) => return Ok(()),
            Err(error) if matches!(error.kind(), ErrorKind::InvalidData) => {
                let failure = if error.to_string().contains("too large") {
                    S3Error::new(
                        "EntityTooLarge",
                        400,
                        "Your proposed upload exceeds the maximum allowed object size.",
                    )
                } else {
                    S3Error::invalid_argument(&error.to_string())
                };
                let response = api::error_response(&failure, "/", &id);
                return write_response(&mut writer, &response, false, false);
            }
            Err(error) => return Err(error),
        };
        let head = request.method == "HEAD";
        let keep_alive = request.keep_alive;
        let resource = request.raw_path.clone();
        let response = match prepare(request, settings, now_millis()) {
            Ok(request) => {
                let (reply, answer) = channel();
                if jobs.send(Job::Request { request, reply }).is_err() {
                    return Ok(());
                }
                match answer.recv() {
                    Ok(response) => response,
                    Err(_) => return Ok(()),
                }
            }
            Err(error) => api::error_response(&error, &resource, &id),
        };
        let response = response
            .with_header("x-amz-request-id", &id)
            .with_header("Server", "clink");
        write_response(&mut writer, &response, head, keep_alive)?;
        if !keep_alive {
            return Ok(());
        }
    }
}

/// Authenticates a request and turns its body into the object bytes:
/// `aws-chunked` bodies are decoded (their chunk signatures checked) and
/// their trailers become headers; payload hashes and checksums are checked.
pub fn prepare(mut request: Request, settings: &S3Settings, now: u64) -> S3Result<Request> {
    let verified = if settings.credentials.is_empty() {
        None
    } else if sigv2::is_signed(&request.headers, &request.query) {
        let bucket = api::virtual_host_bucket(&request, &settings.api);
        let resource = match bucket {
            Some(bucket) => format!("/{bucket}{}", request.raw_path),
            None => request.raw_path.clone(),
        };
        sigv2::verify(
            &settings.credentials,
            &request.method,
            &resource,
            &request.raw_query,
            &request.query,
            &request.headers,
            now,
        )?;
        None
    } else if sigv4::is_signed(&request.headers, &request.query) {
        Some(sigv4::verify(
            &settings.credentials,
            &request.method,
            &request.raw_path,
            &request.raw_query,
            &request.query,
            &request.headers,
            now,
        )?)
    } else {
        return Err(S3Error::new("AccessDenied", 403, "Access Denied."));
    };
    let payload = request
        .header("x-amz-content-sha256")
        .unwrap_or("")
        .to_string();
    let chunked = matches!(
        payload.as_str(),
        STREAMING_PAYLOAD | STREAMING_PAYLOAD_TRAILER | STREAMING_UNSIGNED_TRAILER
    ) || request
        .header("content-encoding")
        .is_some_and(|encoding| encoding.contains("aws-chunked"));
    if chunked {
        let signed = payload != STREAMING_UNSIGNED_TRAILER;
        let (data, trailers) =
            super::http::decode_aws_chunked(&request.body, verified.as_ref().filter(|_| signed))?;
        if let Some(length) = request.header("x-amz-decoded-content-length") {
            if length.trim().parse::<usize>().ok() != Some(data.len()) {
                return Err(S3Error::new(
                    "IncompleteBody",
                    400,
                    "You did not provide the number of bytes specified by the Content-Length HTTP header.",
                ));
            }
        }
        request.body = data;
        request.headers.extend(trailers);
        request
            .headers
            .retain(|(name, _)| name != "x-amz-trailer" && name != "x-amz-decoded-content-length");
        for (name, value) in &mut request.headers {
            if name == "content-encoding" {
                *value = value
                    .split(',')
                    .map(str::trim)
                    .filter(|coding| !coding.eq_ignore_ascii_case("aws-chunked"))
                    .collect::<Vec<_>>()
                    .join(",");
            }
        }
        request
            .headers
            .retain(|(name, value)| name != "content-encoding" || !value.is_empty());
    } else if payload.len() == 64
        && payload.bytes().all(|byte| byte.is_ascii_hexdigit())
        && !payload.eq_ignore_ascii_case(&sha256_hex(&request.body))
    {
        return Err(S3Error::new(
            "XAmzContentSHA256Mismatch",
            400,
            "The provided 'x-amz-content-sha256' header does not match what was computed.",
        ));
    }
    let completes = request.method == "POST" && request.has_query("uploadId");
    if request.header("x-amz-copy-source").is_some() || completes {
        request
            .headers
            .retain(|(name, _)| !name.starts_with("x-amz-checksum-"));
    }
    verify_checksums(&request.body, &request.headers)?;
    Ok(request)
}
