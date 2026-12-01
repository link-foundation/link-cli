//! S3-compatible object storage over a links network (issue #216).
//!
//! An [`ObjectStore`] is the seam, as [`NamedTypeLinks`](crate::NamedTypeLinks)
//! is for links: every store implements it and every decorator wraps one.
//!
//! - [`LinksObjectStore`] keeps buckets, objects, metadata and multipart
//!   uploads as links of any [`NamedTypeLinks`](crate::NamedTypeLinks) and
//!   their bytes in a content-addressed [`BlobStore`]: a directory
//!   ([`DirectoryBlobStore`]), RAM ([`MemoryBlobStore`]) or one of your own;
//! - `LfsObjectStore` (feature `lfs`) keeps everything in one
//!   [links file system](https://github.com/link-foundation/lfs) volume (an
//!   image file, a partition or RAM), so the bytes and the catalog of one
//!   request commit in one journal transaction; `LfsBlobStore` puts only the
//!   bytes there, under a [`LinksObjectStore`] catalog;
//! - [`S3ClientStore`] is a remote S3 endpoint: another `clink`, MinIO or any
//!   S3-compatible service;
//! - [`ReplicatedObjectStore`] mirrors a primary store to replicas,
//!   synchronously (every write acknowledged by a quorum before it is
//!   answered) or asynchronously (queued and reconciled);
//! - [`S3Server`] serves any of them over the S3 REST API with Signature
//!   Version 4.
//!
//! See `docs/OBJECT-STORAGE.md` for the link layout and the deployment guide.

pub mod api;
pub mod api_features;
pub mod blob;
pub mod catalog;
pub mod client;
pub mod cors;
pub mod descriptor;
pub mod digest;
pub mod erasure;
pub mod features;
pub mod front;
pub mod http;
#[cfg(feature = "lfs")]
pub mod lfs;
pub mod lifecycle;
pub mod multiprimary;
pub mod objblob;
pub mod policy;
pub mod replicated;
pub mod server;
pub mod sigv2;
pub mod sigv4;
pub mod tags;
pub mod time;
#[cfg(not(target_arch = "wasm32"))]
pub mod tls;
pub mod xml;

pub use blob::{BlobStore, DirectoryBlobStore, MemoryBlobStore};
pub use catalog::LinksObjectStore;
pub use client::S3ClientStore;
pub use erasure::ErasureBlobStore;
pub use features::FeatureObjectStore;
#[cfg(feature = "lfs")]
pub use lfs::{LfsBlobStore, LfsObjectStore};
pub use multiprimary::MultiPrimaryObjectStore;
pub use objblob::ObjectStoreBlobStore;
pub use replicated::{ReplicatedObjectStore, Synchronization};
pub use server::{S3Server, S3Settings, S3Shutdown};
pub use sigv4::Credentials;

use std::fmt;

/// An S3 error: the `Code` of the XML error body and its HTTP status.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct S3Error {
    pub code: String,
    pub message: String,
    pub status: u16,
}

impl fmt::Display for S3Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({}): {}", self.code, self.status, self.message)
    }
}

impl std::error::Error for S3Error {}

impl From<anyhow::Error> for S3Error {
    fn from(error: anyhow::Error) -> Self {
        match error.downcast::<S3Error>() {
            Ok(error) => error,
            Err(error) => S3Error::new("InternalError", 500, &format!("{error:#}")),
        }
    }
}

impl From<std::io::Error> for S3Error {
    fn from(error: std::io::Error) -> Self {
        S3Error::new("InternalError", 500, &error.to_string())
    }
}

impl S3Error {
    pub fn new(code: &str, status: u16, message: &str) -> Self {
        Self {
            code: code.to_string(),
            message: message.to_string(),
            status,
        }
    }
    pub fn no_such_bucket() -> Self {
        Self::new("NoSuchBucket", 404, "The specified bucket does not exist")
    }
    pub fn no_such_key() -> Self {
        Self::new("NoSuchKey", 404, "The specified key does not exist.")
    }
    pub fn no_such_upload() -> Self {
        Self::new(
            "NoSuchUpload",
            404,
            "The specified multipart upload does not exist.",
        )
    }
    pub fn bucket_exists() -> Self {
        Self::new(
            "BucketAlreadyOwnedByYou",
            409,
            "Your previous request to create the named bucket succeeded and you already own it.",
        )
    }
    pub fn bucket_not_empty() -> Self {
        Self::new(
            "BucketNotEmpty",
            409,
            "The bucket you tried to delete is not empty",
        )
    }
    pub fn invalid_bucket_name() -> Self {
        Self::new(
            "InvalidBucketName",
            400,
            "The specified bucket is not valid.",
        )
    }
    pub fn precondition_failed() -> Self {
        Self::new(
            "PreconditionFailed",
            412,
            "At least one of the pre-conditions you specified did not hold",
        )
    }
    pub fn invalid_argument(message: &str) -> Self {
        Self::new("InvalidArgument", 400, message)
    }
    pub fn invalid_part(message: &str) -> Self {
        Self::new("InvalidPart", 400, message)
    }
    pub fn not_implemented(message: &str) -> Self {
        Self::new("NotImplemented", 501, message)
    }
    pub fn unavailable(message: &str) -> Self {
        Self::new("ServiceUnavailable", 503, message)
    }
    pub fn internal(message: &str) -> Self {
        Self::new("InternalError", 500, message)
    }
    /// Whether the request itself was wrong, rather than a store failing.
    pub fn is_client_error(&self) -> bool {
        (400..500).contains(&self.status)
    }
}

pub type S3Result<T> = std::result::Result<T, S3Error>;

/// Headers kept with an object and answered with it.
pub const STORED_HEADERS: [&str; 6] = [
    "cache-control",
    "content-disposition",
    "content-encoding",
    "content-language",
    "expires",
    "website-redirect-location",
];

/// What a client said about an object besides its bytes.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ObjectMeta {
    pub content_type: Option<String>,
    /// `x-amz-meta-*`, names lowercased and without the prefix, sorted.
    pub user: Vec<(String, String)>,
    /// The [`STORED_HEADERS`] the client gave, sorted.
    pub headers: Vec<(String, String)>,
}

impl ObjectMeta {
    pub fn normalized(mut self) -> Self {
        self.user.sort();
        self.headers.sort();
        self
    }

    /// The user metadata entry `name` (`x-amz-meta-<name>`).
    pub fn get(&self, name: &str) -> Option<&str> {
        self.user
            .iter()
            .find(|(entry, _)| entry == name)
            .map(|(_, value)| value.as_str())
    }

    /// Sets the user metadata entry `name`, keeping the entries sorted.
    pub fn set(&mut self, name: &str, value: &str) {
        self.remove(name);
        self.user.push((name.to_string(), value.to_string()));
        self.user.sort();
    }

    pub fn remove(&mut self, name: &str) {
        self.user.retain(|(entry, _)| entry != name);
    }
}

/// A run of an object's bytes: one blob of `size` bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Part {
    pub blob: String,
    pub size: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObjectInfo {
    pub key: String,
    pub size: u64,
    /// Without quotes: an MD5 in hex, or `<md5>-<parts>` for a multipart one.
    pub etag: String,
    /// Milliseconds since the Unix epoch.
    pub last_modified: u64,
    pub meta: ObjectMeta,
    /// How the bytes are cut: one entry for a simple upload, one per part
    /// of a multipart one; a remote store may not know (empty).
    pub parts: Vec<Part>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BucketInfo {
    pub name: String,
    pub created: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PartInfo {
    pub number: u32,
    pub etag: String,
    pub size: u64,
    pub last_modified: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadInfo {
    pub key: String,
    pub upload_id: String,
    pub initiated: u64,
}

/// A conditional write: `If-None-Match: *` or `If-Match: <etag>`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum WriteCondition {
    #[default]
    Always,
    IfAbsent,
    IfMatch(String),
}

impl WriteCondition {
    /// Checks the condition against the current version of the object.
    pub fn check(&self, current: Option<&ObjectInfo>) -> S3Result<()> {
        let holds = match (self, current) {
            (WriteCondition::Always, _) => true,
            (WriteCondition::IfAbsent, current) => current.is_none(),
            (WriteCondition::IfMatch(etag), Some(current)) => {
                etag == "*" || etag.trim_matches('"') == current.etag
            }
            (WriteCondition::IfMatch(_), None) => {
                return Err(S3Error::no_such_key());
            }
        };
        if holds {
            Ok(())
        } else {
            Err(S3Error::precondition_failed())
        }
    }
}

/// The smallest part of a multipart upload but the last one, as in S3.
pub const MIN_PART_SIZE: u64 = 5 * 1024 * 1024;

/// The largest body of one request, 5 GiB as S3's largest single PUT; on a
/// 32-bit target (the WebAssembly build) it is capped at the address space.
pub const MAX_BODY: usize = {
    let five_gib: u64 = 5 * 1024 * 1024 * 1024;
    if five_gib > usize::MAX as u64 {
        usize::MAX
    } else {
        five_gib as usize
    }
};

/// A bucket store: what the S3 API does, without the HTTP.
///
/// Every method is one request and is applied whole or not at all.
pub trait ObjectStore {
    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>>;
    fn create_bucket(&mut self, bucket: &str) -> S3Result<()>;
    /// Fails with `BucketNotEmpty` while objects or uploads remain.
    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()>;
    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo>;
    fn put_object(
        &mut self,
        bucket: &str,
        key: &str,
        data: &[u8],
        meta: ObjectMeta,
        condition: &WriteCondition,
    ) -> S3Result<ObjectInfo>;
    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo>;
    /// The bytes `range` (`start..end`, end exclusive) or all of them.
    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)>;
    /// Deleting a key that is not there succeeds, as in S3.
    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()>;
    /// The objects whose keys start with `prefix`, ordered by key.
    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>>;
    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String>;
    /// Stores part `number` (1..=10000), replacing an earlier one; its ETag.
    fn upload_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
        data: &[u8],
    ) -> S3Result<String>;
    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>>;
    /// The bytes of an uploaded part, so a decorator can copy an upload.
    fn read_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
    ) -> S3Result<Vec<u8>>;
    /// Joins the listed parts, in ascending order, into the object.
    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo>;
    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()>;
    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>>;
    /// Background work: replication catch-up, garbage collection.
    fn maintain(&mut self) -> S3Result<()> {
        Ok(())
    }
    /// The smallest size of a multipart part other than the last one.
    fn min_part_size(&self) -> u64 {
        MIN_PART_SIZE
    }
    /// Copies an object, replacing its metadata. The default reads the
    /// source and writes it again; stores that can share the bytes override it.
    fn copy_object(
        &mut self,
        src_bucket: &str,
        src_key: &str,
        dst_bucket: &str,
        dst_key: &str,
        meta: ObjectMeta,
    ) -> S3Result<ObjectInfo> {
        let (_, data) = self.read_object(src_bucket, src_key, None)?;
        self.put_object(dst_bucket, dst_key, &data, meta, &WriteCondition::Always)
    }
    /// The store below a decorator that adds client-facing behavior
    /// (versioning, tags), so replicated requests can skip it.
    fn raw(&mut self) -> Option<&mut dyn ObjectStore> {
        None
    }
    /// Marks the operations that follow as coming from another node (a
    /// replicated request), until called with `false`.
    fn replicated(&mut self, _on: bool) {}
    /// Work the last request left to finish outside the store thread
    /// (waiting for peer acknowledgements); the server runs it before
    /// answering.
    fn completion(&mut self) -> Option<Completion> {
        None
    }
}

/// See [`ObjectStore::completion`].
pub type Completion = Box<dyn FnOnce() -> S3Result<()> + Send>;

impl<S: ObjectStore + ?Sized> ObjectStore for Box<S> {
    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>> {
        (**self).list_buckets()
    }
    fn create_bucket(&mut self, bucket: &str) -> S3Result<()> {
        (**self).create_bucket(bucket)
    }
    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()> {
        (**self).delete_bucket(bucket)
    }
    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo> {
        (**self).head_bucket(bucket)
    }
    fn put_object(
        &mut self,
        bucket: &str,
        key: &str,
        data: &[u8],
        meta: ObjectMeta,
        condition: &WriteCondition,
    ) -> S3Result<ObjectInfo> {
        (**self).put_object(bucket, key, data, meta, condition)
    }
    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo> {
        (**self).head_object(bucket, key)
    }
    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)> {
        (**self).read_object(bucket, key, range)
    }
    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()> {
        (**self).delete_object(bucket, key)
    }
    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>> {
        (**self).list_objects(bucket, prefix)
    }
    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String> {
        (**self).create_upload(bucket, key, meta)
    }
    fn upload_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
        data: &[u8],
    ) -> S3Result<String> {
        (**self).upload_part(bucket, key, upload_id, number, data)
    }
    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>> {
        (**self).list_parts(bucket, key, upload_id)
    }
    fn read_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
    ) -> S3Result<Vec<u8>> {
        (**self).read_part(bucket, key, upload_id, number)
    }
    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo> {
        (**self).complete_upload(bucket, key, upload_id, parts)
    }
    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()> {
        (**self).abort_upload(bucket, key, upload_id)
    }
    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>> {
        (**self).list_uploads(bucket)
    }
    fn maintain(&mut self) -> S3Result<()> {
        (**self).maintain()
    }
    fn min_part_size(&self) -> u64 {
        (**self).min_part_size()
    }
    fn copy_object(
        &mut self,
        src_bucket: &str,
        src_key: &str,
        dst_bucket: &str,
        dst_key: &str,
        meta: ObjectMeta,
    ) -> S3Result<ObjectInfo> {
        (**self).copy_object(src_bucket, src_key, dst_bucket, dst_key, meta)
    }
    fn raw(&mut self) -> Option<&mut dyn ObjectStore> {
        (**self).raw()
    }
    fn replicated(&mut self, on: bool) {
        (**self).replicated(on)
    }
    fn completion(&mut self) -> Option<Completion> {
        (**self).completion()
    }
}

/// Checks the parts a `CompleteMultipartUpload` lists against the uploaded
/// ones, as S3 does: ascending numbers, known ETags, large enough parts.
pub(crate) fn check_parts(
    parts: &[(u32, String)],
    uploaded: &[PartInfo],
    min_part_size: u64,
) -> S3Result<()> {
    if parts.is_empty() {
        return Err(S3Error::new(
            "MalformedXML",
            400,
            "You must specify at least one part.",
        ));
    }
    if parts.windows(2).any(|pair| pair[0].0 >= pair[1].0) {
        return Err(S3Error::new(
            "InvalidPartOrder",
            400,
            "The list of parts was not in ascending order.",
        ));
    }
    for (at, (number, etag)) in parts.iter().enumerate() {
        let part = uploaded
            .iter()
            .find(|part| part.number == *number && part.etag == etag.trim_matches('"'))
            .ok_or_else(|| {
                S3Error::invalid_part("One or more of the specified parts could not be found.")
            })?;
        if at + 1 < parts.len() && part.size < min_part_size {
            return Err(S3Error::new(
                "EntityTooSmall",
                400,
                "Your proposed upload is smaller than the minimum allowed object size.",
            ));
        }
    }
    Ok(())
}

/// Checks a bucket name against the S3 rules: 3 to 63 lowercase letters,
/// digits, dots and hyphens, starting and ending with a letter or digit.
pub fn validate_bucket_name(name: &str) -> S3Result<()> {
    let bytes = name.as_bytes();
    let edge = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    let valid = (3..=63).contains(&bytes.len())
        && bytes
            .iter()
            .all(|byte| edge(byte) || *byte == b'.' || *byte == b'-')
        && bytes.first().is_some_and(edge)
        && bytes.last().is_some_and(edge)
        && !name.contains("..");
    if valid {
        Ok(())
    } else {
        Err(S3Error::invalid_bucket_name())
    }
}

/// Checks an object key: 1 to 1024 bytes of UTF-8.
pub fn validate_key(key: &str) -> S3Result<()> {
    if key.is_empty() || key.len() > 1024 {
        return Err(S3Error::new("KeyTooLongError", 400, "Your key is too long"));
    }
    Ok(())
}

/// The ETag of a multipart object: the MD5 of the parts' MD5s, a dash and
/// the number of parts.
pub fn multipart_etag(part_etags: &[String]) -> S3Result<String> {
    let mut joined = Vec::with_capacity(part_etags.len() * 16);
    for etag in part_etags {
        let bytes = (0..etag.len() / 2)
            .map(|at| u8::from_str_radix(&etag[at * 2..at * 2 + 2], 16))
            .collect::<Result<Vec<u8>, _>>()
            .map_err(|_| S3Error::invalid_part("A part ETag is not an MD5."))?;
        joined.extend(bytes);
    }
    Ok(format!("{}-{}", digest::md5_hex(&joined), part_etags.len()))
}

/// A fresh random-looking identifier (multipart upload ids).
pub fn new_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let seed = format!(
        "{nanos}:{}:{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst)
    );
    digest::sha256_hex(seed.as_bytes())[..32].to_string()
}

/// Milliseconds since the Unix epoch, now.
pub fn now_millis() -> u64 {
    web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Cuts `parts` to the bytes `start..end` of their concatenation: the part
/// indexes and, per part, the range inside it.
pub fn part_ranges(parts: &[Part], start: u64, end: u64) -> Vec<(usize, u64, u64)> {
    let mut out = Vec::new();
    let mut offset = 0;
    for (index, part) in parts.iter().enumerate() {
        let (from, to) = (offset, offset + part.size);
        offset = to;
        if to <= start || from >= end {
            continue;
        }
        out.push((index, start.max(from) - from, end.min(to) - from));
    }
    out
}

#[cfg(test)]
mod tests;
