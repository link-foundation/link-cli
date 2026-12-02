//! Object storage on a [links file system](https://github.com/link-foundation/lfs)
//! volume: the metadata and the bytes of objects on one image (a file, a raw
//! partition or RAM), whose directory tree is itself a links network.
//!
//! [`LfsObjectStore`] keeps a whole bucket store on a volume:
//!
//! ```text
//! /<bucket>/.bucket                  descriptor: created=...
//! /<bucket>/<sha256(key)>            the bytes of the object, one extent
//! /<bucket>/<sha256(key)>.meta       descriptor: key, etag, size, metadata
//! /<bucket>/.uploads/<id>/upload     descriptor of a multipart upload
//! /<bucket>/.uploads/<id>/<n>        part n, and <n>.meta its descriptor
//! ```
//!
//! Every request is one commit of the volume, one atomic transaction of the
//! file system and its links: a crash keeps the previous request whole.
//! New bytes go to a fresh file renamed over the old one, so committed
//! extents are never overwritten in place. A failed request reopens the
//! volume from its device, which drops what the request had changed.
//!
//! [`LfsBlobStore`] puts only the bytes on a volume (`/blobs/<sha256>`), for
//! a [`LinksObjectStore`](super::LinksObjectStore) whose catalog is a links
//! database file.

use std::collections::BTreeMap;

use anyhow::{anyhow, Result};
use links_fs::config::FormatOptions;
use links_fs::device::BlockDevice;
use links_fs::error::Error as LfsError;
use links_fs::fs::{Creator, Fs, SetAttr, ROOT_INO};

use super::blob::BlobStore;
use super::descriptor::Descriptor;
use super::digest::{md5_hex, sha256_hex};
use super::{
    multipart_etag, new_id, now_millis, validate_bucket_name, validate_key, BucketInfo, ObjectInfo,
    ObjectMeta, ObjectStore, Part, PartInfo, S3Error, S3Result, UploadInfo, WriteCondition,
    MIN_PART_SIZE,
};

pub use links_fs::device::{FileDevice, MemDevice};

const BUCKET_FILE: &str = ".bucket";
const UPLOADS_DIR: &str = ".uploads";
const UPLOAD_FILE: &str = "upload";
const META_SUFFIX: &str = ".meta";
const TEMP_SUFFIX: &str = ".tmp";
const BLOBS_DIR: &str = "blobs";
const FILE_MODE: u16 = 0o644;
const DIR_MODE: u16 = 0o755;
/// Reads and writes move at most this many bytes per call.
const CHUNK: usize = 8 << 20;

/// The per-mount settings: no automatic commits (a request is one commit)
/// and no access times (a read stays a read).
fn mount_overrides() -> Vec<(String, String)> {
    vec![
        ("commit-every".to_string(), "0".to_string()),
        ("atime".to_string(), "off".to_string()),
    ]
}

fn lfs_error(error: LfsError) -> S3Error {
    match error {
        LfsError::NoSpace => S3Error::new(
            "InsufficientStorage",
            507,
            "The volume has no contiguous space left for the object.",
        ),
        LfsError::NameTooLong => S3Error::new("KeyTooLongError", 400, "Your key is too long"),
        LfsError::ReadOnly => S3Error::unavailable("The volume is read-only."),
        other => S3Error::internal(&format!("links file system: {other}")),
    }
}

/// Formats `device` as an empty volume labelled `label`.
pub fn format_volume<D: BlockDevice>(device: D, label: &str) -> S3Result<D> {
    let fs = Fs::format(device, &FormatOptions::default(), label).map_err(lfs_error)?;
    fs.close().map_err(lfs_error)
}

/// A mounted volume that can roll back to its last commit.
struct Volume<D: BlockDevice> {
    fs: Option<Fs<D>>,
}

impl<D: BlockDevice> Volume<D> {
    fn open(device: D) -> S3Result<Self> {
        let fs = Fs::open(device, true, &mount_overrides()).map_err(lfs_error)?;
        Ok(Self { fs: Some(fs) })
    }

    fn fs(&mut self) -> S3Result<&mut Fs<D>> {
        self.fs
            .as_mut()
            .ok_or_else(|| S3Error::unavailable("The volume could not be reopened."))
    }

    /// Runs `change` and commits, or drops everything it did.
    fn transaction<T>(&mut self, change: impl FnOnce(&mut Fs<D>) -> S3Result<T>) -> S3Result<T> {
        let fs = self.fs()?;
        let result = change(fs).and_then(|value| fs.commit().map_err(lfs_error).map(|_| value));
        if result.is_err() {
            self.rollback()?;
        }
        result
    }

    fn rollback(&mut self) -> S3Result<()> {
        if let Some(fs) = self.fs.take() {
            let device = fs.into_device();
            self.fs = Some(Fs::open(device, true, &mount_overrides()).map_err(lfs_error)?);
        }
        Ok(())
    }

    fn close(mut self) -> S3Result<D> {
        let fs = self
            .fs
            .take()
            .ok_or_else(|| S3Error::unavailable("The volume could not be reopened."))?;
        fs.close().map_err(lfs_error)
    }
}

fn lookup<D: BlockDevice>(fs: &Fs<D>, parent: u64, name: &str) -> S3Result<Option<u64>> {
    match fs.lookup(parent, name) {
        Ok(attr) => Ok(Some(attr.ino)),
        Err(LfsError::NotFound) => Ok(None),
        Err(error) => Err(lfs_error(error)),
    }
}

fn ensure_dir<D: BlockDevice>(fs: &mut Fs<D>, parent: u64, name: &str) -> S3Result<u64> {
    if let Some(ino) = lookup(fs, parent, name)? {
        return Ok(ino);
    }
    Ok(fs
        .mkdir(parent, name, DIR_MODE, Creator::default())
        .map_err(lfs_error)?
        .ino)
}

fn read_all<D: BlockDevice>(fs: &mut Fs<D>, ino: u64, start: u64, end: u64) -> S3Result<Vec<u8>> {
    let mut out = Vec::with_capacity((end - start) as usize);
    let mut at = start;
    while at < end {
        let chunk = fs
            .read(ino, at, ((end - at) as usize).min(CHUNK))
            .map_err(lfs_error)?;
        if chunk.is_empty() {
            break;
        }
        at += chunk.len() as u64;
        out.extend(chunk);
    }
    Ok(out)
}

fn read_file<D: BlockDevice>(fs: &mut Fs<D>, parent: u64, name: &str) -> S3Result<Vec<u8>> {
    let ino = lookup(fs, parent, name)?.ok_or_else(|| S3Error::internal("A file is missing."))?;
    let size = fs.getattr(ino).map_err(lfs_error)?.size;
    read_all(fs, ino, 0, size)
}

fn read_descriptor<D: BlockDevice>(
    fs: &mut Fs<D>,
    parent: u64,
    name: &str,
) -> S3Result<Descriptor> {
    let bytes = read_file(fs, parent, name)?;
    Descriptor::decode(&String::from_utf8_lossy(&bytes))
}

/// Writes the chunks as the new file `name`: into a fresh file renamed
/// over the old one, so the committed bytes stay intact until the commit.
fn write_file<D: BlockDevice>(
    fs: &mut Fs<D>,
    parent: u64,
    name: &str,
    chunks: &mut dyn FnMut(&mut Fs<D>, u64) -> S3Result<()>,
) -> S3Result<()> {
    let temp = format!("{name}{TEMP_SUFFIX}");
    if lookup(fs, parent, &temp)?.is_some() {
        fs.unlink(parent, &temp).map_err(lfs_error)?;
    }
    let ino = fs
        .create(parent, &temp, FILE_MODE, Creator::default())
        .map_err(lfs_error)?
        .ino;
    chunks(fs, ino)?;
    fs.rename(parent, &temp, parent, name, false)
        .map_err(lfs_error)
}

fn write_bytes<D: BlockDevice>(
    fs: &mut Fs<D>,
    parent: u64,
    name: &str,
    data: &[u8],
) -> S3Result<()> {
    write_file(fs, parent, name, &mut |fs, ino| {
        if !data.is_empty() {
            fs.setattr(
                ino,
                SetAttr {
                    size: Some(data.len() as u64),
                    ..SetAttr::default()
                },
            )
            .map_err(lfs_error)?;
        }
        let mut at = 0;
        while at < data.len() {
            let end = (at + CHUNK).min(data.len());
            fs.write(ino, at as u64, &data[at..end])
                .map_err(lfs_error)?;
            at = end;
        }
        Ok(())
    })
}

fn remove_tree<D: BlockDevice>(fs: &mut Fs<D>, parent: u64, name: &str) -> S3Result<()> {
    let Some(ino) = lookup(fs, parent, name)? else {
        return Ok(());
    };
    if fs.getattr(ino).map_err(lfs_error)?.kind == links_fs::fs::FileKind::Dir {
        for entry in fs.readdir(ino).map_err(lfs_error)? {
            if entry.name != "." && entry.name != ".." {
                remove_tree(fs, ino, &entry.name)?;
            }
        }
        fs.rmdir(parent, name).map_err(lfs_error)
    } else {
        fs.unlink(parent, name).map_err(lfs_error)
    }
}

fn object_name(key: &str) -> String {
    sha256_hex(key.as_bytes())
}

#[derive(Clone)]
struct UploadState {
    key: String,
    initiated: u64,
    meta: ObjectMeta,
    parts: BTreeMap<u32, PartInfo>,
}

#[derive(Default)]
struct BucketState {
    created: u64,
    objects: BTreeMap<String, ObjectInfo>,
    uploads: BTreeMap<String, UploadState>,
}

/// A bucket store kept whole on a links file system volume.
///
/// The catalog is cached in memory (it is loaded when the volume is opened),
/// so lists and heads never touch the device; bytes are read on demand.
pub struct LfsObjectStore<D: BlockDevice> {
    volume: Volume<D>,
    buckets: BTreeMap<String, BucketState>,
    min_part_size: u64,
}

impl LfsObjectStore<MemDevice> {
    /// A fresh volume of `bytes` in RAM: for tests and RAM-only nodes.
    pub fn in_memory(bytes: u64) -> S3Result<Self> {
        let device = format_volume(MemDevice::new(bytes), "clink-s3")?;
        Self::open(device)
    }
}

impl LfsObjectStore<FileDevice> {
    /// Opens the volume image at `path`, creating and formatting one of
    /// `bytes` when there is none.
    pub fn open_image(path: impl AsRef<std::path::Path>, bytes: u64) -> S3Result<Self> {
        let path = path.as_ref();
        let device = if path.exists() {
            FileDevice::open(path, true).map_err(lfs_error)?
        } else {
            let device = FileDevice::create(path, bytes).map_err(lfs_error)?;
            format_volume(device, "clink-s3")?
        };
        Self::open(device)
    }
}

impl<D: BlockDevice> LfsObjectStore<D> {
    /// Mounts a formatted volume (replaying its journal) and loads the
    /// catalog.
    pub fn open(device: D) -> S3Result<Self> {
        let mut store = Self {
            volume: Volume::open(device)?,
            buckets: BTreeMap::new(),
            min_part_size: MIN_PART_SIZE,
        };
        store.load()?;
        Ok(store)
    }

    /// The smallest part but the last of a multipart upload (5 MiB in S3).
    pub fn with_min_part_size(mut self, size: u64) -> Self {
        self.min_part_size = size;
        self
    }

    /// The mounted volume: its links can be queried and changed next to the
    /// objects, and are committed with the next request.
    pub fn fs_mut(&mut self) -> S3Result<&mut Fs<D>> {
        self.volume.fs()
    }

    /// Commits and unmounts, returning the device.
    pub fn close(self) -> S3Result<D> {
        self.volume.close()
    }

    /// Unmounts without committing, as a crash would.
    pub fn crash(mut self) -> Option<D> {
        self.volume.fs.take().map(Fs::into_device)
    }

    fn load(&mut self) -> S3Result<()> {
        let fs = self.volume.fs()?;
        let mut buckets = BTreeMap::new();
        for entry in fs.readdir(ROOT_INO).map_err(lfs_error)? {
            if validate_bucket_name(&entry.name).is_err() {
                continue;
            }
            if lookup(fs, entry.ino, BUCKET_FILE)?.is_none() {
                continue;
            }
            let mut state = BucketState {
                created: read_descriptor(fs, entry.ino, BUCKET_FILE)?.number("created"),
                ..BucketState::default()
            };
            for file in fs.readdir(entry.ino).map_err(lfs_error)? {
                if file.name.starts_with('.') || !file.name.ends_with(META_SUFFIX) {
                    continue;
                }
                let descriptor = read_descriptor(fs, entry.ino, &file.name)?;
                let key = descriptor.get("key").unwrap_or("").to_string();
                state
                    .objects
                    .insert(key.clone(), descriptor.to_object(&key));
            }
            if let Some(uploads) = lookup(fs, entry.ino, UPLOADS_DIR)? {
                for upload in fs.readdir(uploads).map_err(lfs_error)? {
                    if lookup(fs, upload.ino, UPLOAD_FILE)?.is_none() {
                        continue;
                    }
                    let descriptor = read_descriptor(fs, upload.ino, UPLOAD_FILE)?;
                    let mut parts = BTreeMap::new();
                    for part in fs.readdir(upload.ino).map_err(lfs_error)? {
                        let Some(number) = part
                            .name
                            .strip_suffix(META_SUFFIX)
                            .and_then(|number| number.parse::<u32>().ok())
                        else {
                            continue;
                        };
                        let part = read_descriptor(fs, upload.ino, &part.name)?;
                        parts.insert(
                            number,
                            PartInfo {
                                number,
                                etag: part.get("etag").unwrap_or("").to_string(),
                                size: part.number("size"),
                                last_modified: part.number("modified"),
                            },
                        );
                    }
                    state.uploads.insert(
                        upload.name.clone(),
                        UploadState {
                            key: descriptor.get("key").unwrap_or("").to_string(),
                            initiated: descriptor.number("initiated"),
                            meta: descriptor.meta(),
                            parts,
                        },
                    );
                }
            }
            buckets.insert(entry.name.clone(), state);
        }
        self.buckets = buckets;
        Ok(())
    }

    fn bucket(&self, bucket: &str) -> S3Result<&BucketState> {
        self.buckets.get(bucket).ok_or_else(S3Error::no_such_bucket)
    }

    fn upload(&self, bucket: &str, key: &str, upload_id: &str) -> S3Result<&UploadState> {
        self.bucket(bucket)?
            .uploads
            .get(upload_id)
            .filter(|upload| upload.key == key)
            .ok_or_else(S3Error::no_such_upload)
    }

    /// Writes an object version: its bytes come from `fill`, which gets the
    /// file to write into.
    fn store_version(
        &mut self,
        bucket: &str,
        info: &ObjectInfo,
        fill: &mut dyn FnMut(&mut Fs<D>, u64) -> S3Result<()>,
        finish: &mut dyn FnMut(&mut Fs<D>, u64) -> S3Result<()>,
    ) -> S3Result<()> {
        let name = object_name(&info.key);
        let descriptor = Descriptor::of_object(info).with("key", &info.key).encode();
        self.volume.transaction(|fs| {
            let dir = lookup(fs, ROOT_INO, bucket)?.ok_or_else(S3Error::no_such_bucket)?;
            write_file(fs, dir, &name, &mut |fs, ino| fill(fs, ino))?;
            write_bytes(
                fs,
                dir,
                &format!("{name}{META_SUFFIX}"),
                descriptor.as_bytes(),
            )?;
            finish(fs, dir)
        })?;
        self.buckets
            .get_mut(bucket)
            .ok_or_else(S3Error::no_such_bucket)?
            .objects
            .insert(info.key.clone(), info.clone());
        Ok(())
    }
}

fn reserve<D: BlockDevice>(fs: &mut Fs<D>, ino: u64, size: u64) -> S3Result<()> {
    if size > 0 {
        fs.setattr(
            ino,
            SetAttr {
                size: Some(size),
                ..SetAttr::default()
            },
        )
        .map_err(lfs_error)?;
    }
    Ok(())
}

fn write_at<D: BlockDevice>(fs: &mut Fs<D>, ino: u64, offset: u64, data: &[u8]) -> S3Result<()> {
    let mut at = 0;
    while at < data.len() {
        let end = (at + CHUNK).min(data.len());
        fs.write(ino, offset + at as u64, &data[at..end])
            .map_err(lfs_error)?;
        at = end;
    }
    Ok(())
}

impl<D: BlockDevice> ObjectStore for LfsObjectStore<D> {
    fn min_part_size(&self) -> u64 {
        self.min_part_size
    }

    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>> {
        Ok(self
            .buckets
            .iter()
            .map(|(name, state)| BucketInfo {
                name: name.clone(),
                created: state.created,
            })
            .collect())
    }

    fn create_bucket(&mut self, bucket: &str) -> S3Result<()> {
        validate_bucket_name(bucket)?;
        if self.buckets.contains_key(bucket) {
            return Err(S3Error::bucket_exists());
        }
        let created = now_millis();
        let descriptor = Descriptor::new()
            .with("kind", "bucket")
            .with("created", created)
            .encode();
        self.volume.transaction(|fs| {
            let dir = ensure_dir(fs, ROOT_INO, bucket)?;
            write_bytes(fs, dir, BUCKET_FILE, descriptor.as_bytes())
        })?;
        self.buckets.insert(
            bucket.to_string(),
            BucketState {
                created,
                ..BucketState::default()
            },
        );
        Ok(())
    }

    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()> {
        let state = self.bucket(bucket)?;
        if !state.objects.is_empty() || !state.uploads.is_empty() {
            return Err(S3Error::bucket_not_empty());
        }
        self.volume
            .transaction(|fs| remove_tree(fs, ROOT_INO, bucket))?;
        self.buckets.remove(bucket);
        Ok(())
    }

    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo> {
        Ok(BucketInfo {
            name: bucket.to_string(),
            created: self.bucket(bucket)?.created,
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
        validate_key(key)?;
        condition.check(self.bucket(bucket)?.objects.get(key))?;
        let info = ObjectInfo {
            key: key.to_string(),
            size: data.len() as u64,
            etag: md5_hex(data),
            last_modified: now_millis(),
            meta: meta.normalized(),
            parts: vec![Part {
                blob: sha256_hex(data),
                size: data.len() as u64,
            }],
        };
        self.store_version(
            bucket,
            &info,
            &mut |fs, ino| {
                reserve(fs, ino, data.len() as u64)?;
                write_at(fs, ino, 0, data)
            },
            &mut |_, _| Ok(()),
        )?;
        Ok(info)
    }

    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo> {
        self.bucket(bucket)?
            .objects
            .get(key)
            .cloned()
            .ok_or_else(S3Error::no_such_key)
    }

    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)> {
        let info = self.head_object(bucket, key)?;
        let (start, end) = range.unwrap_or((0, info.size));
        let (start, end) = (start.min(info.size), end.min(info.size));
        let fs = self.volume.fs()?;
        let dir = lookup(fs, ROOT_INO, bucket)?.ok_or_else(S3Error::no_such_bucket)?;
        let ino = lookup(fs, dir, &object_name(key))?
            .ok_or_else(|| S3Error::internal("The bytes of the object are missing."))?;
        let data = if start < end {
            read_all(fs, ino, start, end)?
        } else {
            Vec::new()
        };
        Ok((info, data))
    }

    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()> {
        if !self.bucket(bucket)?.objects.contains_key(key) {
            return Ok(());
        }
        let name = object_name(key);
        self.volume.transaction(|fs| {
            let dir = lookup(fs, ROOT_INO, bucket)?.ok_or_else(S3Error::no_such_bucket)?;
            remove_tree(fs, dir, &name)?;
            remove_tree(fs, dir, &format!("{name}{META_SUFFIX}"))
        })?;
        if let Some(state) = self.buckets.get_mut(bucket) {
            state.objects.remove(key);
        }
        Ok(())
    }

    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>> {
        Ok(self
            .bucket(bucket)?
            .objects
            .range(prefix.to_string()..)
            .take_while(|(key, _)| key.starts_with(prefix))
            .map(|(_, info)| info.clone())
            .collect())
    }

    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String> {
        validate_key(key)?;
        self.bucket(bucket)?;
        let id = new_id();
        let meta = meta.normalized();
        let initiated = now_millis();
        let descriptor = Descriptor::new()
            .with("kind", "upload")
            .with("key", key)
            .with("initiated", initiated)
            .with_meta(&meta)
            .encode();
        self.volume.transaction(|fs| {
            let dir = lookup(fs, ROOT_INO, bucket)?.ok_or_else(S3Error::no_such_bucket)?;
            let uploads = ensure_dir(fs, dir, UPLOADS_DIR)?;
            let upload = ensure_dir(fs, uploads, &id)?;
            write_bytes(fs, upload, UPLOAD_FILE, descriptor.as_bytes())
        })?;
        if let Some(state) = self.buckets.get_mut(bucket) {
            state.uploads.insert(
                id.clone(),
                UploadState {
                    key: key.to_string(),
                    initiated,
                    meta,
                    parts: BTreeMap::new(),
                },
            );
        }
        Ok(id)
    }

    fn upload_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
        data: &[u8],
    ) -> S3Result<String> {
        if !(1..=10_000).contains(&number) {
            return Err(S3Error::invalid_argument(
                "Part number must be an integer between 1 and 10000, inclusive.",
            ));
        }
        self.upload(bucket, key, upload_id)?;
        let part = PartInfo {
            number,
            etag: md5_hex(data),
            size: data.len() as u64,
            last_modified: now_millis(),
        };
        let descriptor = Descriptor::new()
            .with("kind", "part")
            .with("part", number)
            .with("etag", &part.etag)
            .with("size", part.size)
            .with("modified", part.last_modified)
            .encode();
        self.volume.transaction(|fs| {
            let dir = lookup(fs, ROOT_INO, bucket)?.ok_or_else(S3Error::no_such_bucket)?;
            let uploads = ensure_dir(fs, dir, UPLOADS_DIR)?;
            let upload = lookup(fs, uploads, upload_id)?.ok_or_else(S3Error::no_such_upload)?;
            write_bytes(fs, upload, &number.to_string(), data)?;
            write_bytes(
                fs,
                upload,
                &format!("{number}{META_SUFFIX}"),
                descriptor.as_bytes(),
            )
        })?;
        let etag = part.etag.clone();
        if let Some(upload) = self
            .buckets
            .get_mut(bucket)
            .and_then(|state| state.uploads.get_mut(upload_id))
        {
            upload.parts.insert(number, part);
        }
        Ok(etag)
    }

    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>> {
        Ok(self
            .upload(bucket, key, upload_id)?
            .parts
            .values()
            .cloned()
            .collect())
    }

    fn read_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
    ) -> S3Result<Vec<u8>> {
        if !self
            .upload(bucket, key, upload_id)?
            .parts
            .contains_key(&number)
        {
            return Err(S3Error::invalid_part("The part was not uploaded."));
        }
        let fs = self.volume.fs()?;
        let dir = lookup(fs, ROOT_INO, bucket)?.ok_or_else(S3Error::no_such_bucket)?;
        let uploads = lookup(fs, dir, UPLOADS_DIR)?.ok_or_else(S3Error::no_such_upload)?;
        let upload = lookup(fs, uploads, upload_id)?.ok_or_else(S3Error::no_such_upload)?;
        read_file(fs, upload, &number.to_string())
    }

    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo> {
        let upload = self.upload(bucket, key, upload_id)?.clone();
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
        let mut layout = Vec::new();
        let mut etags = Vec::new();
        for (at, (number, etag)) in parts.iter().enumerate() {
            let part = upload
                .parts
                .get(number)
                .filter(|part| etag.trim_matches('"') == part.etag)
                .ok_or_else(|| {
                    S3Error::invalid_part("One or more of the specified parts could not be found.")
                })?;
            if at + 1 < parts.len() && part.size < self.min_part_size {
                return Err(S3Error::new(
                    "EntityTooSmall",
                    400,
                    "Your proposed upload is smaller than the minimum allowed object size.",
                ));
            }
            etags.push(part.etag.clone());
            layout.push(Part {
                blob: part.etag.clone(),
                size: part.size,
            });
        }
        let info = ObjectInfo {
            key: key.to_string(),
            size: layout.iter().map(|part| part.size).sum(),
            etag: multipart_etag(&etags)?,
            last_modified: now_millis(),
            meta: upload.meta.clone(),
            parts: layout,
        };
        let numbers: Vec<u32> = parts.iter().map(|(number, _)| *number).collect();
        let total = info.size;
        self.store_version(
            bucket,
            &info,
            &mut |fs, ino| {
                reserve(fs, ino, total)?;
                let dir = lookup(fs, ROOT_INO, bucket)?.ok_or_else(S3Error::no_such_bucket)?;
                let uploads = lookup(fs, dir, UPLOADS_DIR)?.ok_or_else(S3Error::no_such_upload)?;
                let upload = lookup(fs, uploads, upload_id)?.ok_or_else(S3Error::no_such_upload)?;
                let mut offset = 0;
                for number in &numbers {
                    let part = lookup(fs, upload, &number.to_string())?
                        .ok_or_else(|| S3Error::invalid_part("A part file is missing."))?;
                    let size = fs.getattr(part).map_err(lfs_error)?.size;
                    let mut at = 0;
                    while at < size {
                        let chunk = read_all(fs, part, at, (at + CHUNK as u64).min(size))?;
                        write_at(fs, ino, offset + at, &chunk)?;
                        at += chunk.len().max(1) as u64;
                    }
                    offset += size;
                }
                Ok(())
            },
            &mut |fs, dir| {
                let uploads = lookup(fs, dir, UPLOADS_DIR)?.ok_or_else(S3Error::no_such_upload)?;
                remove_tree(fs, uploads, upload_id)
            },
        )?;
        if let Some(state) = self.buckets.get_mut(bucket) {
            state.uploads.remove(upload_id);
        }
        Ok(info)
    }

    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()> {
        self.upload(bucket, key, upload_id)?;
        self.volume.transaction(|fs| {
            let dir = lookup(fs, ROOT_INO, bucket)?.ok_or_else(S3Error::no_such_bucket)?;
            let uploads = lookup(fs, dir, UPLOADS_DIR)?.ok_or_else(S3Error::no_such_upload)?;
            remove_tree(fs, uploads, upload_id)
        })?;
        if let Some(state) = self.buckets.get_mut(bucket) {
            state.uploads.remove(upload_id);
        }
        Ok(())
    }

    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>> {
        let mut uploads: Vec<UploadInfo> = self
            .bucket(bucket)?
            .uploads
            .iter()
            .map(|(id, upload)| UploadInfo {
                key: upload.key.clone(),
                upload_id: id.clone(),
                initiated: upload.initiated,
            })
            .collect();
        uploads.sort_by(|a, b| (&a.key, a.initiated).cmp(&(&b.key, b.initiated)));
        Ok(uploads)
    }
}

/// The bytes of objects on a links file system volume: `/blobs/<sha256>`,
/// each put one commit.
pub struct LfsBlobStore<D: BlockDevice> {
    volume: Volume<D>,
}

impl LfsBlobStore<MemDevice> {
    /// A fresh volume of `bytes` in RAM.
    pub fn in_memory(bytes: u64) -> Result<Self> {
        let device = format_volume(MemDevice::new(bytes), "clink-blobs")?;
        Self::open(device)
    }
}

impl LfsBlobStore<FileDevice> {
    /// Opens the image at `path`, creating and formatting one of `bytes`
    /// when there is none.
    pub fn open_image(path: impl AsRef<std::path::Path>, bytes: u64) -> Result<Self> {
        let path = path.as_ref();
        let device = if path.exists() {
            FileDevice::open(path, true).map_err(lfs_error)?
        } else {
            let device = FileDevice::create(path, bytes).map_err(lfs_error)?;
            format_volume(device, "clink-blobs")?
        };
        Self::open(device)
    }
}

impl<D: BlockDevice> LfsBlobStore<D> {
    pub fn open(device: D) -> Result<Self> {
        Ok(Self {
            volume: Volume::open(device)?,
        })
    }

    /// Commits and unmounts, returning the device.
    pub fn close(self) -> Result<D> {
        Ok(self.volume.close()?)
    }

    fn blob(&mut self, id: &str) -> Result<Option<u64>> {
        valid_id(id)?;
        let fs = self.volume.fs()?;
        let Some(dir) = lookup(fs, ROOT_INO, BLOBS_DIR)? else {
            return Ok(None);
        };
        Ok(lookup(fs, dir, id)?)
    }
}

fn valid_id(id: &str) -> Result<()> {
    if id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(anyhow!("not a blob address: {id}"))
    }
}

impl<D: BlockDevice> BlobStore for LfsBlobStore<D> {
    fn put(&mut self, data: &[u8]) -> Result<String> {
        let id = sha256_hex(data);
        if self.blob(&id)?.is_some() {
            return Ok(id);
        }
        self.volume.transaction(|fs| {
            let dir = ensure_dir(fs, ROOT_INO, BLOBS_DIR)?;
            write_bytes(fs, dir, &id, data)
        })?;
        Ok(id)
    }

    fn get(&mut self, id: &str, range: Option<(u64, u64)>) -> Result<Vec<u8>> {
        let ino = self
            .blob(id)?
            .ok_or_else(|| anyhow!("blob {id} is missing"))?;
        let fs = self.volume.fs()?;
        let size = fs.getattr(ino).map_err(lfs_error)?.size;
        let (start, end) = range.unwrap_or((0, size));
        let (start, end) = (start.min(size), end.min(size));
        if start >= end {
            return Ok(Vec::new());
        }
        Ok(read_all(fs, ino, start, end)?)
    }

    fn contains(&mut self, id: &str) -> Result<bool> {
        Ok(self.blob(id)?.is_some())
    }

    fn delete(&mut self, id: &str) -> Result<()> {
        if self.blob(id)?.is_none() {
            return Ok(());
        }
        self.volume.transaction(|fs| {
            let dir = ensure_dir(fs, ROOT_INO, BLOBS_DIR)?;
            remove_tree(fs, dir, id)
        })?;
        Ok(())
    }

    fn list(&mut self) -> Result<Vec<String>> {
        let fs = self.volume.fs()?;
        let Some(dir) = lookup(fs, ROOT_INO, BLOBS_DIR)? else {
            return Ok(Vec::new());
        };
        let mut ids: Vec<String> = fs
            .readdir(dir)
            .map_err(lfs_error)?
            .into_iter()
            .map(|entry| entry.name)
            .filter(|name| valid_id(name).is_ok())
            .collect();
        ids.sort();
        Ok(ids)
    }
}

#[cfg(test)]
mod tests;
