//! [`FeatureObjectStore`]: versioning, object tags, bucket configuration
//! and lifecycle over any [`ObjectStore`], kept as ordinary objects under
//! the reserved prefix `.clink/` of each bucket, so every backend (and every
//! replica or peer) holds them (`docs/case-studies/issue-216/features-spec.md`,
//! section 2).
//!
//! The logic is free functions over the inner store, so the S3 API can apply
//! it to [`ObjectStore::raw`] and replicated requests can skip it.

use std::collections::BTreeMap;
use std::sync::Mutex;

use super::descriptor::percent_decode;
use super::lifecycle;
use super::tags::{tags_of, with_tags, Tags};
use super::xml::{parse, Writer, DECLARATION};
use super::{
    new_id, now_millis, BucketInfo, Completion, ObjectInfo, ObjectMeta, ObjectStore, PartInfo,
    S3Error, S3Result, UploadInfo, WriteCondition,
};

pub const RESERVED: &str = ".clink/";
pub const VERSION_ID: &str = "clink-version-id";
pub const DELETE_MARKER: &str = "clink-delete-marker";
pub const TAGGING: &str = "clink-tagging";
pub const MODIFIED: &str = "clink-modified";
pub const ORIGIN: &str = "clink-origin";
pub const KEY: &str = "clink-key";
pub const NULL: &str = "null";
const VERSIONS: &str = ".clink/versions/";
const OCTET_STREAM: &str = "application/octet-stream";

pub fn is_reserved(key: &str) -> bool {
    key.starts_with(RESERVED)
}

/// `%` to `%25` and `/` to `%2F`, nothing else.
pub fn enc(key: &str) -> String {
    key.replace('%', "%25").replace('/', "%2F")
}

pub fn version_key(key: &str, vid: &str) -> String {
    format!("{VERSIONS}{}/{vid}", enc(key))
}

pub fn tombstone_key(key: &str) -> String {
    format!(".clink/tombstones/{}", enc(key))
}

pub fn config_key(name: &str) -> String {
    format!(".clink/config/{name}")
}

/// The user key and version id of a hidden version entry.
pub fn parse_version_key(hidden: &str) -> Option<(String, String)> {
    let (encoded, vid) = hidden.strip_prefix(VERSIONS)?.split_once('/')?;
    Some((percent_decode(encoded, false).ok()?, vid.to_string()))
}

/// `clink-modified`, or the store's modification time.
pub fn modified_of(info: &ObjectInfo) -> u64 {
    info.meta
        .get(MODIFIED)
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(info.last_modified)
}

/// The active-active stamp `(modified, origin)` of an entry.
pub fn stamp_of(info: &ObjectInfo) -> (u64, String) {
    (
        modified_of(info),
        info.meta.get(ORIGIN).unwrap_or("").to_string(),
    )
}

pub fn is_marker(info: &ObjectInfo) -> bool {
    info.meta.get(DELETE_MARKER) == Some("true")
}

fn vid_time(vid: &str) -> Option<u64> {
    (vid.len() == 32)
        .then(|| u64::from_str_radix(&vid[..16], 16).ok())
        .flatten()
}

/// A new version id written at `modified`.
pub fn new_vid(modified: u64) -> String {
    format!("{modified:016x}{}", &new_id()[..16])
}

pub fn valid_vid(vid: &str) -> bool {
    vid == NULL || (vid.len() == 32 && vid.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

pub fn head_opt(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
) -> S3Result<Option<ObjectInfo>> {
    match store.head_object(bucket, key) {
        Ok(info) => Ok(Some(info)),
        Err(error) if error.code == "NoSuchKey" => Ok(None),
        Err(error) => Err(error),
    }
}

/// Removes the entries a version gets from the store, keeping the tags.
pub fn clean(mut meta: ObjectMeta) -> ObjectMeta {
    for name in [VERSION_ID, DELETE_MARKER, MODIFIED, ORIGIN, KEY] {
        meta.remove(name);
    }
    meta
}

pub fn malformed() -> S3Error {
    S3Error::new(
        "MalformedXML",
        400,
        "The XML you provided was not well-formed or did not validate against our published schema.",
    )
}

pub fn no_such_version() -> S3Error {
    S3Error::new(
        "NoSuchVersion",
        404,
        "The specified version does not exist.",
    )
}

// Bucket configuration documents.

pub fn read_config(
    store: &mut dyn ObjectStore,
    bucket: &str,
    name: &str,
) -> S3Result<Option<Vec<u8>>> {
    match store.read_object(bucket, &config_key(name), None) {
        Ok((_, data)) => Ok(Some(data)),
        Err(error) if error.code == "NoSuchKey" => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn write_config(
    store: &mut dyn ObjectStore,
    bucket: &str,
    name: &str,
    data: &[u8],
    content_type: &str,
) -> S3Result<()> {
    let meta = ObjectMeta {
        content_type: Some(content_type.to_string()),
        ..ObjectMeta::default()
    };
    store
        .put_object(
            bucket,
            &config_key(name),
            data,
            meta,
            &WriteCondition::Always,
        )
        .map(|_| ())
}

pub fn delete_config(store: &mut dyn ObjectStore, bucket: &str, name: &str) -> S3Result<()> {
    store.head_bucket(bucket)?;
    if head_opt(store, bucket, &config_key(name))?.is_some() {
        store.delete_object(bucket, &config_key(name))?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Versioning {
    Unversioned,
    Enabled,
    Suspended,
}

pub fn versioning(store: &mut dyn ObjectStore, bucket: &str) -> S3Result<Versioning> {
    let Some(data) = read_config(store, bucket, "versioning")? else {
        return Ok(Versioning::Unversioned);
    };
    let text = String::from_utf8_lossy(&data);
    Ok(
        match parse(&text)
            .ok()
            .and_then(|root| root.text_of("Status").map(str::to_string))
        {
            Some(status) if status == "Enabled" => Versioning::Enabled,
            Some(status) if status == "Suspended" => Versioning::Suspended,
            _ => Versioning::Unversioned,
        },
    )
}

/// The canonical `VersioningConfiguration` of a PutBucketVersioning body.
pub fn parse_versioning(body: &str) -> S3Result<String> {
    let root = parse(body).map_err(|_| malformed())?;
    if root.name != "VersioningConfiguration" {
        return Err(malformed());
    }
    if root.text_of("MfaDelete").map(str::trim) == Some("Enabled") {
        return Err(S3Error::invalid_argument("MFA delete is not supported."));
    }
    let status = match root.text_of("Status").map(str::trim) {
        Some(status @ ("Enabled" | "Suspended")) => status,
        _ => return Err(malformed()),
    };
    let mut xml = Writer::new("VersioningConfiguration");
    xml.leaf("Status", status);
    Ok(xml.finish().trim_start_matches(DECLARATION).to_string())
}

// Versions.

#[derive(Clone, Debug)]
pub struct Version {
    /// The user key.
    pub key: String,
    pub vid: String,
    pub modified: u64,
    pub marker: bool,
    /// The entry holding it (`info.key` is the hidden key, or the user key).
    pub info: ObjectInfo,
    pub latest: bool,
}

fn version_of(key: &str, vid: &str, info: ObjectInfo) -> Version {
    let modified = match vid_time(vid) {
        Some(time) if vid != NULL => time,
        _ => modified_of(&info),
    };
    Version {
        key: key.to_string(),
        vid: vid.to_string(),
        modified,
        marker: is_marker(&info),
        info,
        latest: false,
    }
}

/// The versions of the keys under `prefix` (of the key `prefix` alone when
/// `exact`), by key, newest first. With `current`, the user keys are
/// included as versions when they are not among the hidden entries.
pub fn list_versions(
    store: &mut dyn ObjectStore,
    bucket: &str,
    prefix: &str,
    exact: bool,
) -> S3Result<Vec<Version>> {
    let mut hidden = format!("{VERSIONS}{}", enc(prefix));
    if exact {
        hidden.push('/');
    }
    let mut by_key: BTreeMap<String, Vec<Version>> = BTreeMap::new();
    for entry in store.list_objects(bucket, &hidden)? {
        let Some((key, vid)) = parse_version_key(&entry.key) else {
            continue;
        };
        if !key.starts_with(prefix) || (exact && key != prefix) {
            continue;
        }
        let info = if entry.size == 0 || vid == NULL || entry.meta.get(VERSION_ID).is_none() {
            match head_opt(store, bucket, &entry.key)? {
                Some(info) => info,
                None => continue,
            }
        } else {
            entry
        };
        by_key
            .entry(key.clone())
            .or_default()
            .push(version_of(&key, &vid, info));
    }
    let currents: Vec<ObjectInfo> = if exact {
        head_opt(store, bucket, prefix)?.into_iter().collect()
    } else {
        store
            .list_objects(bucket, prefix)?
            .into_iter()
            .filter(|info| !is_reserved(&info.key))
            .collect()
    };
    for mut current in currents {
        let versions = by_key.entry(current.key.clone()).or_default();
        if !versions.is_empty() && current.meta.get(VERSION_ID).is_none() && !exact {
            current = match head_opt(store, bucket, &current.key)? {
                Some(info) => info,
                None => continue,
            };
        }
        let vid = current.meta.get(VERSION_ID).unwrap_or(NULL).to_string();
        if !versions.iter().any(|version| version.vid == vid) {
            let key = current.key.clone();
            versions.push(version_of(&key, &vid, current));
        }
    }
    let mut all = Vec::new();
    for (_, mut versions) in by_key {
        versions.sort_by(|a, b| (b.modified, &b.vid).cmp(&(a.modified, &a.vid)));
        if let Some(first) = versions.first_mut() {
            first.latest = true;
        }
        all.extend(versions);
    }
    Ok(all)
}

/// The time of a new version: after `now`, after the last one this process
/// gave (two writes in one millisecond stay in order) and after the entry it
/// replaces.
fn next_modified(current: Option<&ObjectInfo>) -> u64 {
    static LAST: Mutex<u64> = Mutex::new(0);
    let floor = current.map_or(0, |info| modified_of(info) + 1);
    let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *last = now_millis().max(*last + 1).max(floor);
    *last
}

/// Copies a null version kept only at the key to its hidden entry.
fn preserve_null(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    current: Option<&ObjectInfo>,
) -> S3Result<()> {
    let Some(current) = current.filter(|info| info.meta.get(VERSION_ID).is_none()) else {
        return Ok(());
    };
    let mut meta = clean(current.meta.clone());
    meta.set(VERSION_ID, NULL);
    meta.set(MODIFIED, &modified_of(current).to_string());
    meta.set(KEY, key);
    store
        .copy_object(bucket, key, bucket, &version_key(key, NULL), meta)
        .map(|_| ())
}

/// The version id and meta of a new version of `key`.
fn begin_version(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    state: Versioning,
    current: Option<&ObjectInfo>,
    meta: ObjectMeta,
) -> S3Result<(String, ObjectMeta)> {
    if state == Versioning::Enabled {
        preserve_null(store, bucket, key, current)?;
    }
    Ok(version_meta(key, state, current, meta))
}

fn version_meta(
    key: &str,
    state: Versioning,
    current: Option<&ObjectInfo>,
    meta: ObjectMeta,
) -> (String, ObjectMeta) {
    let modified = next_modified(current);
    let vid = match state {
        Versioning::Enabled => new_vid(modified),
        _ => NULL.to_string(),
    };
    let mut meta = clean(meta);
    meta.set(VERSION_ID, &vid);
    meta.set(MODIFIED, &modified.to_string());
    meta.set(KEY, key);
    (vid, meta)
}

/// PutObject (spec 2.1): a versioned bucket keeps every write as a hidden
/// entry and a copy of the latest at the key.
pub fn put(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    data: &[u8],
    meta: ObjectMeta,
    condition: &WriteCondition,
) -> S3Result<ObjectInfo> {
    let meta = clean(meta);
    let state = versioning(store, bucket)?;
    if is_reserved(key) || state == Versioning::Unversioned {
        return store.put_object(bucket, key, data, meta, condition);
    }
    let current = head_opt(store, bucket, key)?;
    condition.check(current.as_ref())?;
    let (vid, meta) = begin_version(store, bucket, key, state, current.as_ref(), meta)?;
    let hidden = version_key(key, &vid);
    store.put_object(bucket, &hidden, data, meta.clone(), &WriteCondition::Always)?;
    store.copy_object(bucket, &hidden, bucket, key, meta)
}

/// CopyObject through the store (the API reads and puts instead).
pub fn copy(
    store: &mut dyn ObjectStore,
    source: (&str, &str),
    bucket: &str,
    key: &str,
    meta: ObjectMeta,
) -> S3Result<ObjectInfo> {
    let meta = clean(meta);
    let state = versioning(store, bucket)?;
    if is_reserved(key) || state == Versioning::Unversioned {
        return store.copy_object(source.0, source.1, bucket, key, meta);
    }
    let current = head_opt(store, bucket, key)?;
    let (vid, meta) = begin_version(store, bucket, key, state, current.as_ref(), meta)?;
    let hidden = version_key(key, &vid);
    store.copy_object(source.0, source.1, bucket, &hidden, meta.clone())?;
    store.copy_object(bucket, &hidden, bucket, key, meta)
}

/// CompleteMultipartUpload: completes into the key, then versions it.
pub fn complete(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    upload: &str,
    parts: &[(u32, String)],
) -> S3Result<ObjectInfo> {
    let state = versioning(store, bucket)?;
    if is_reserved(key) || state == Versioning::Unversioned {
        return store.complete_upload(bucket, key, upload, parts);
    }
    let current = head_opt(store, bucket, key)?;
    if state == Versioning::Enabled {
        preserve_null(store, bucket, key, current.as_ref())?;
    }
    let info = store.complete_upload(bucket, key, upload, parts)?;
    let (vid, meta) = version_meta(key, state, current.as_ref(), info.meta);
    let hidden = version_key(key, &vid);
    store.copy_object(bucket, key, bucket, &hidden, meta.clone())?;
    store.copy_object(bucket, &hidden, bucket, key, meta)
}

/// What a DeleteObject did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Deleted {
    pub version_id: Option<String>,
    pub marker: bool,
}

/// DeleteObject, with or without a version id (spec 2.1).
pub fn delete(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    version: Option<&str>,
) -> S3Result<Deleted> {
    if is_reserved(key) {
        store.delete_object(bucket, key)?;
        return Ok(Deleted::default());
    }
    if let Some(vid) = version {
        return delete_version(store, bucket, key, vid);
    }
    let state = versioning(store, bucket)?;
    if state == Versioning::Unversioned {
        store.delete_object(bucket, key)?;
        return Ok(Deleted::default());
    }
    let current = head_opt(store, bucket, key)?;
    let (vid, mut meta) = begin_version(
        store,
        bucket,
        key,
        state,
        current.as_ref(),
        ObjectMeta::default(),
    )?;
    meta.content_type = Some(OCTET_STREAM.into());
    meta.set(DELETE_MARKER, "true");
    store.put_object(
        bucket,
        &version_key(key, &vid),
        b"",
        meta,
        &WriteCondition::Always,
    )?;
    if current.is_some() {
        store.delete_object(bucket, key)?;
    }
    Ok(Deleted {
        version_id: Some(vid),
        marker: true,
    })
}

fn delete_version(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    vid: &str,
) -> S3Result<Deleted> {
    if !valid_vid(vid) {
        return Err(S3Error::invalid_argument("Invalid version id specified"));
    }
    store.head_bucket(bucket)?;
    let current = head_opt(store, bucket, key)?;
    let current_vid = current
        .as_ref()
        .map(|info| info.meta.get(VERSION_ID).unwrap_or(NULL).to_string());
    let hidden = version_key(key, vid);
    let entry = head_opt(store, bucket, &hidden)?;
    let marker = entry.as_ref().is_some_and(is_marker);
    if entry.is_some() {
        store.delete_object(bucket, &hidden)?;
    } else if vid == NULL && current_vid.as_deref() == Some(NULL) {
        store.delete_object(bucket, key)?;
    }
    if current_vid.is_none() || current_vid.as_deref() == Some(vid) {
        restore_latest(store, bucket, key)?;
    }
    Ok(Deleted {
        version_id: Some(vid.to_string()),
        marker,
    })
}

/// Makes the key hold the newest remaining hidden version, or nothing.
fn restore_latest(store: &mut dyn ObjectStore, bucket: &str, key: &str) -> S3Result<()> {
    let mut hidden: Vec<Version> = list_versions(store, bucket, key, true)?
        .into_iter()
        .filter(|version| version.info.key != key)
        .collect();
    hidden.sort_by(|a, b| (b.modified, &b.vid).cmp(&(a.modified, &a.vid)));
    match hidden.first() {
        Some(newest) if !newest.marker => {
            let meta = newest.info.meta.clone();
            store
                .copy_object(bucket, &newest.info.key, bucket, key, meta)
                .map(|_| ())
        }
        _ => {
            if head_opt(store, bucket, key)?.is_some() {
                store.delete_object(bucket, key)?;
            }
            Ok(())
        }
    }
}

/// Where a version of a key is kept.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Resolved {
    /// The key holding it: the hidden entry or the user key.
    Entry(String),
    /// A delete marker, with its modification time.
    Marker(u64),
}

pub fn resolve(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    vid: &str,
) -> S3Result<Resolved> {
    if !valid_vid(vid) {
        return Err(S3Error::invalid_argument("Invalid version id specified"));
    }
    let hidden = version_key(key, vid);
    if let Some(info) = head_opt(store, bucket, &hidden)? {
        return Ok(if is_marker(&info) {
            Resolved::Marker(modified_of(&info))
        } else {
            Resolved::Entry(hidden)
        });
    }
    if vid == NULL {
        if let Some(info) = head_opt(store, bucket, key)? {
            if info.meta.get(VERSION_ID).is_none() {
                return Ok(Resolved::Entry(key.to_string()));
            }
        }
    }
    Err(no_such_version())
}

/// The entry of a version, or of the current object.
fn entry_of(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    version: Option<&str>,
) -> S3Result<ObjectInfo> {
    let physical = match version {
        None => key.to_string(),
        Some(vid) => match resolve(store, bucket, key, vid)? {
            Resolved::Entry(physical) => physical,
            Resolved::Marker(_) => {
                return Err(S3Error::new(
                    "MethodNotAllowed",
                    405,
                    "The specified method is not allowed against this resource.",
                ))
            }
        },
    };
    store.head_object(bucket, &physical)
}

/// The tags of a version and its version id.
pub fn get_tags(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    version: Option<&str>,
) -> S3Result<(Tags, Option<String>)> {
    let info = entry_of(store, bucket, key, version)?;
    let vid = info.meta.get(VERSION_ID).map(str::to_string);
    Ok((tags_of(&info.meta), vid))
}

/// Rewrites the tags of a version: its hidden entry and, when it is the
/// current version, the key.
pub fn set_tags(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    version: Option<&str>,
    tags: &Tags,
) -> S3Result<Option<String>> {
    let info = entry_of(store, bucket, key, version)?;
    let vid = info.meta.get(VERSION_ID).map(str::to_string);
    let meta = with_tags(info.meta.clone(), tags);
    store.copy_object(bucket, &info.key, bucket, &info.key, meta)?;
    if let Some(vid) = &vid {
        let other = if info.key == key {
            version_key(key, vid)
        } else {
            key.to_string()
        };
        if let Some(entry) = head_opt(store, bucket, &other)? {
            if entry.meta.get(VERSION_ID) == Some(vid.as_str()) {
                let meta = with_tags(entry.meta, tags);
                store.copy_object(bucket, &other, bucket, &other, meta)?;
            }
        }
    }
    Ok(vid)
}

/// DeleteBucket: refused while user objects or versions remain; the other
/// `.clink/` entries (configuration, tombstones) go with the bucket.
pub fn delete_bucket(store: &mut dyn ObjectStore, bucket: &str) -> S3Result<()> {
    let entries = store.list_objects(bucket, "")?;
    if entries
        .iter()
        .any(|entry| !is_reserved(&entry.key) || entry.key.starts_with(VERSIONS))
    {
        return Err(S3Error::bucket_not_empty());
    }
    for entry in entries {
        store.delete_object(bucket, &entry.key)?;
    }
    store.delete_bucket(bucket)
}

/// The features over an inner store; see the module documentation.
pub struct FeatureObjectStore<S: ObjectStore> {
    inner: S,
    lifecycle_every: u64,
    day: u64,
    last_lifecycle: u64,
}

impl<S: ObjectStore> FeatureObjectStore<S> {
    pub fn new(inner: S) -> Self {
        Self {
            inner,
            lifecycle_every: 3_600_000,
            day: 86_400_000,
            last_lifecycle: 0,
        }
    }

    /// Runs the lifecycle rules at most once per `every` ms, with days of
    /// `day` ms.
    pub fn with_lifecycle(mut self, every: u64, day: u64) -> Self {
        self.lifecycle_every = every;
        self.day = day.max(1);
        self
    }

    pub fn inner(&mut self) -> &mut S {
        &mut self.inner
    }

    pub fn into_inner(self) -> S {
        self.inner
    }
}

impl<S: ObjectStore> ObjectStore for FeatureObjectStore<S> {
    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>> {
        self.inner.list_buckets()
    }
    fn create_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.inner.create_bucket(bucket)
    }
    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()> {
        delete_bucket(&mut self.inner, bucket)
    }
    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo> {
        self.inner.head_bucket(bucket)
    }
    fn put_object(
        &mut self,
        bucket: &str,
        key: &str,
        data: &[u8],
        meta: ObjectMeta,
        condition: &WriteCondition,
    ) -> S3Result<ObjectInfo> {
        put(&mut self.inner, bucket, key, data, meta, condition)
    }
    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo> {
        self.inner.head_object(bucket, key)
    }
    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)> {
        self.inner.read_object(bucket, key, range)
    }
    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()> {
        delete(&mut self.inner, bucket, key, None).map(|_| ())
    }
    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>> {
        let objects = self.inner.list_objects(bucket, prefix)?;
        if is_reserved(prefix) {
            return Ok(objects);
        }
        Ok(objects
            .into_iter()
            .filter(|object| !is_reserved(&object.key))
            .collect())
    }
    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String> {
        self.inner.create_upload(bucket, key, clean(meta))
    }
    fn upload_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
        data: &[u8],
    ) -> S3Result<String> {
        self.inner.upload_part(bucket, key, upload_id, number, data)
    }
    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>> {
        self.inner.list_parts(bucket, key, upload_id)
    }
    fn read_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
    ) -> S3Result<Vec<u8>> {
        self.inner.read_part(bucket, key, upload_id, number)
    }
    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo> {
        complete(&mut self.inner, bucket, key, upload_id, parts)
    }
    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()> {
        self.inner.abort_upload(bucket, key, upload_id)
    }
    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>> {
        Ok(self
            .inner
            .list_uploads(bucket)?
            .into_iter()
            .filter(|upload| !is_reserved(&upload.key))
            .collect())
    }
    fn maintain(&mut self) -> S3Result<()> {
        let now = now_millis();
        if now.saturating_sub(self.last_lifecycle) >= self.lifecycle_every {
            self.last_lifecycle = now;
            let _ = lifecycle::run(&mut self.inner, now, self.day);
        }
        self.inner.maintain()
    }
    fn min_part_size(&self) -> u64 {
        self.inner.min_part_size()
    }
    fn copy_object(
        &mut self,
        src_bucket: &str,
        src_key: &str,
        dst_bucket: &str,
        dst_key: &str,
        meta: ObjectMeta,
    ) -> S3Result<ObjectInfo> {
        copy(
            &mut self.inner,
            (src_bucket, src_key),
            dst_bucket,
            dst_key,
            meta,
        )
    }
    fn raw(&mut self) -> Option<&mut dyn ObjectStore> {
        Some(&mut self.inner)
    }
    fn replicated(&mut self, on: bool) {
        self.inner.replicated(on)
    }
    fn completion(&mut self) -> Option<Completion> {
        self.inner.completion()
    }
}

#[cfg(test)]
#[path = "features_tests.rs"]
mod tests;
