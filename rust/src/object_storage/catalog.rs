//! [`LinksObjectStore`]: buckets, objects and uploads as links of a links
//! network, their bytes in a [`BlobStore`].
//!
//! Every entity is a named point, every fact a link from it:
//!
//! ```text
//! (s3:buckets: s3:buckets s3:buckets)            the root
//! (s3:buckets s3:bucket:photos)                  a bucket of the root
//! (s3:bucket:photos s3:object:photos/cat.jpg)    an object of the bucket
//! (s3:object:photos/cat.jpg s3:d:etag=...&...)   its metadata, a descriptor
//! (s3:d:etag=...&... s3:blob:<sha256>)           a blob of its bytes
//! (s3:bucket:photos s3:upload:photos/<id>)       a multipart upload
//! ```
//!
//! A descriptor is a point named by the metadata it holds, so equal
//! metadata is one link and a blob is one link however many objects share
//! it. A request writes its blobs first (idempotent: they are addressed by
//! content), then changes the links inside an undo log, and is committed
//! when the links are saved; a failure undoes the links, and blobs no link
//! names are collected.

use std::collections::BTreeSet;

use crate::named_type_links::NamedTypeLinks;
use crate::undoable_links::UndoableLinksDecorator;

use super::blob::BlobStore;
use super::descriptor::Descriptor;
use super::digest::md5_hex;
use super::{
    multipart_etag, new_id, now_millis, part_ranges, validate_bucket_name, validate_key,
    BucketInfo, ObjectInfo, ObjectMeta, ObjectStore, Part, PartInfo, S3Error, S3Result, UploadInfo,
    WriteCondition, MIN_PART_SIZE,
};

pub const ROOT_NAME: &str = "s3:buckets";
pub const BUCKET_PREFIX: &str = "s3:bucket:";
pub const OBJECT_PREFIX: &str = "s3:object:";
pub const UPLOAD_PREFIX: &str = "s3:upload:";
pub const DESCRIPTOR_PREFIX: &str = "s3:d:";
pub const BLOB_PREFIX: &str = "s3:blob:";

/// An S3 store over any [`NamedTypeLinks`] and any [`BlobStore`].
pub struct LinksObjectStore<L: NamedTypeLinks, B: BlobStore> {
    links: UndoableLinksDecorator<L>,
    blobs: B,
    min_part_size: u64,
    /// Blobs whose last link went away in the running request.
    released: BTreeSet<String>,
}

fn internal(error: anyhow::Error) -> S3Error {
    S3Error::from(error)
}

impl<L: NamedTypeLinks, B: BlobStore> LinksObjectStore<L, B> {
    pub fn new(links: L, blobs: B) -> Self {
        Self {
            links: UndoableLinksDecorator::new(links),
            blobs,
            min_part_size: MIN_PART_SIZE,
            released: BTreeSet::new(),
        }
    }

    /// The smallest part but the last of a multipart upload (5 MiB in S3).
    pub fn with_min_part_size(mut self, size: u64) -> Self {
        self.min_part_size = size;
        self
    }

    pub fn links(&mut self) -> &mut L {
        self.links.inner_mut()
    }

    pub fn blobs(&mut self) -> &mut B {
        &mut self.blobs
    }

    pub fn into_parts(self) -> (L, B) {
        (self.links.into_inner(), self.blobs)
    }

    /// Deletes the blobs no link names: what a crash between writing a blob
    /// and committing its links leaves. Returns how many went.
    pub fn collect_garbage(&mut self) -> S3Result<usize> {
        let mut collected = 0;
        for id in self.blobs.list().map_err(internal)? {
            if self.named(&format!("{BLOB_PREFIX}{id}"))?.is_none() {
                self.blobs.delete(&id).map_err(internal)?;
                collected += 1;
            }
        }
        Ok(collected)
    }

    fn named(&mut self, name: &str) -> S3Result<Option<u32>> {
        self.links.get_by_name(name).map_err(internal)
    }

    fn name_of(&mut self, id: u32) -> S3Result<Option<String>> {
        self.links.get_name(id).map_err(internal)
    }

    fn point(&mut self, name: &str) -> S3Result<u32> {
        self.links.get_or_create_named(name).map_err(internal)
    }

    fn connect(&mut self, source: u32, target: u32) -> S3Result<u32> {
        self.links
            .try_get_or_create(source, target)
            .map_err(internal)
    }

    fn disconnect(&mut self, source: u32, target: u32) -> S3Result<()> {
        if let Some(edge) = self.links.search(source, target) {
            if edge != source || source != target {
                self.links.delete(edge).map_err(internal)?;
            }
        }
        Ok(())
    }

    /// The ends of the links from `source`, but the point itself.
    fn targets(&mut self, source: u32) -> Vec<u32> {
        self.links
            .query_links(None, Some(source), None)
            .into_iter()
            .filter(|link| link.index != source)
            .map(|link| link.target)
            .collect()
    }

    fn used(&mut self, target: u32) -> bool {
        self.links
            .query_links(None, None, Some(target))
            .iter()
            .any(|link| link.index != target)
    }

    /// The named targets of `source` whose names start with `prefix`.
    fn named_targets(&mut self, source: u32, prefix: &str) -> S3Result<Vec<(u32, String)>> {
        let mut found = Vec::new();
        for target in self.targets(source) {
            if let Some(name) = self.name_of(target)? {
                if let Some(rest) = name.strip_prefix(prefix) {
                    found.push((target, rest.to_string()));
                }
            }
        }
        Ok(found)
    }

    fn descriptors(&mut self, entity: u32) -> S3Result<Vec<(u32, Descriptor)>> {
        self.named_targets(entity, DESCRIPTOR_PREFIX)?
            .into_iter()
            .map(|(point, text)| Ok((point, Descriptor::decode(&text)?)))
            .collect()
    }

    fn descriptor(&mut self, entity: u32, kind: &str) -> S3Result<Option<(u32, Descriptor)>> {
        Ok(self
            .descriptors(entity)?
            .into_iter()
            .find(|(_, descriptor)| descriptor.get("kind") == Some(kind)))
    }

    fn attach(&mut self, entity: u32, descriptor: &Descriptor) -> S3Result<()> {
        let point = self.point(&format!("{DESCRIPTOR_PREFIX}{}", descriptor.encode()))?;
        self.connect(entity, point)?;
        for part in descriptor.parts() {
            let blob = self.point(&format!("{BLOB_PREFIX}{}", part.blob))?;
            self.connect(point, blob)?;
            self.released.remove(&part.blob);
        }
        Ok(())
    }

    fn delete_point(&mut self, point: u32) -> S3Result<()> {
        self.links.remove_name(point).map_err(internal)?;
        self.links.delete(point).map_err(internal)?;
        Ok(())
    }

    fn detach(&mut self, entity: u32, point: u32) -> S3Result<()> {
        self.disconnect(entity, point)?;
        if self.used(point) {
            return Ok(());
        }
        for (blob, id) in self.named_targets(point, BLOB_PREFIX)? {
            self.disconnect(point, blob)?;
            if !self.used(blob) {
                self.delete_point(blob)?;
                self.released.insert(id);
            }
        }
        self.delete_point(point)
    }

    /// Deletes an entity point with its descriptors and its link from `owner`.
    fn remove_entity(&mut self, owner: u32, entity: u32) -> S3Result<()> {
        for (point, _) in self.descriptors(entity)? {
            self.detach(entity, point)?;
        }
        self.disconnect(owner, entity)?;
        self.delete_point(entity)
    }

    /// Runs `body` as one request: links undone on failure, saved on
    /// success, and the blobs it left unnamed deleted after the commit.
    fn transaction<T>(
        &mut self,
        written: &[String],
        body: impl FnOnce(&mut Self) -> S3Result<T>,
    ) -> S3Result<T> {
        self.released.clear();
        self.links.begin();
        let result = body(self).and_then(|value| {
            self.links.save().map_err(internal)?;
            Ok(value)
        });
        match result {
            Ok(value) => {
                self.links.commit();
                for id in std::mem::take(&mut self.released) {
                    self.blobs.delete(&id).map_err(internal)?;
                }
                Ok(value)
            }
            Err(error) => {
                self.links.rollback().map_err(internal)?;
                self.released.clear();
                for id in written {
                    if self.named(&format!("{BLOB_PREFIX}{id}"))?.is_none() {
                        self.blobs.delete(id).map_err(internal)?;
                    }
                }
                Err(error)
            }
        }
    }

    fn root(&mut self) -> S3Result<u32> {
        self.point(ROOT_NAME)
    }

    fn bucket(&mut self, bucket: &str) -> S3Result<u32> {
        self.named(&format!("{BUCKET_PREFIX}{bucket}"))?
            .ok_or_else(S3Error::no_such_bucket)
    }

    fn object(&mut self, bucket: &str, key: &str) -> S3Result<Option<u32>> {
        self.named(&format!("{OBJECT_PREFIX}{bucket}/{key}"))
    }

    fn object_info(&mut self, object: u32, key: &str) -> S3Result<ObjectInfo> {
        match self.descriptor(object, "object")? {
            Some((_, descriptor)) => Ok(descriptor.to_object(key)),
            None => Err(S3Error::internal("an object has no metadata")),
        }
    }

    fn current(&mut self, bucket: &str, key: &str) -> S3Result<Option<ObjectInfo>> {
        self.bucket(bucket)?;
        match self.object(bucket, key)? {
            Some(object) => Ok(Some(self.object_info(object, key)?)),
            None => Ok(None),
        }
    }

    /// Makes `info` the version of `bucket/key`, inside a transaction.
    fn store_version(&mut self, bucket: &str, info: &ObjectInfo) -> S3Result<()> {
        let owner = self.bucket(bucket)?;
        let object = self.point(&format!("{OBJECT_PREFIX}{bucket}/{}", info.key))?;
        self.connect(owner, object)?;
        let previous = self.descriptors(object)?;
        self.attach(object, &Descriptor::of_object(info))?;
        let current = format!(
            "{DESCRIPTOR_PREFIX}{}",
            Descriptor::of_object(info).encode()
        );
        for (point, _) in previous {
            if self.name_of(point)?.as_deref() != Some(current.as_str()) {
                self.detach(object, point)?;
            }
        }
        Ok(())
    }

    fn upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<(u32, Descriptor)> {
        self.bucket(bucket)?;
        let Some(upload) = self.named(&format!("{UPLOAD_PREFIX}{bucket}/{upload_id}"))? else {
            return Err(S3Error::no_such_upload());
        };
        match self.descriptor(upload, "upload")? {
            Some((_, descriptor)) if descriptor.get("key") == Some(key) => Ok((upload, descriptor)),
            _ => Err(S3Error::no_such_upload()),
        }
    }

    fn parts_of(&mut self, upload: u32) -> S3Result<Vec<(u32, Descriptor)>> {
        let mut parts: Vec<(u32, Descriptor)> = self
            .descriptors(upload)?
            .into_iter()
            .filter(|(_, descriptor)| descriptor.get("kind") == Some("part"))
            .collect();
        parts.sort_by_key(|(_, descriptor)| descriptor.number("part"));
        Ok(parts)
    }

    fn read_parts(&mut self, parts: &[Part], range: Option<(u64, u64)>) -> S3Result<Vec<u8>> {
        let total: u64 = parts.iter().map(|part| part.size).sum();
        let (start, end) = range.unwrap_or((0, total));
        let mut data = Vec::with_capacity((end - start) as usize);
        for (index, from, to) in part_ranges(parts, start, end) {
            let whole = from == 0 && to == parts[index].size;
            let range = if whole { None } else { Some((from, to)) };
            data.extend(
                self.blobs
                    .get(&parts[index].blob, range)
                    .map_err(internal)?,
            );
        }
        Ok(data)
    }
}

impl<L: NamedTypeLinks, B: BlobStore> ObjectStore for LinksObjectStore<L, B> {
    fn min_part_size(&self) -> u64 {
        self.min_part_size
    }

    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>> {
        let Some(root) = self.named(ROOT_NAME)? else {
            return Ok(Vec::new());
        };
        let mut buckets = Vec::new();
        for (point, name) in self.named_targets(root, BUCKET_PREFIX)? {
            let created = self
                .descriptor(point, "bucket")?
                .map(|(_, descriptor)| descriptor.number("created"))
                .unwrap_or(0);
            buckets.push(BucketInfo { name, created });
        }
        buckets.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(buckets)
    }

    fn create_bucket(&mut self, bucket: &str) -> S3Result<()> {
        validate_bucket_name(bucket)?;
        if self.named(&format!("{BUCKET_PREFIX}{bucket}"))?.is_some() {
            return Err(S3Error::bucket_exists());
        }
        self.transaction(&[], |store| {
            let root = store.root()?;
            let point = store.point(&format!("{BUCKET_PREFIX}{bucket}"))?;
            store.connect(root, point)?;
            let descriptor = Descriptor::new()
                .with("kind", "bucket")
                .with("created", now_millis());
            store.attach(point, &descriptor)
        })
    }

    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()> {
        let point = self.bucket(bucket)?;
        if !self.named_targets(point, OBJECT_PREFIX)?.is_empty()
            || !self.named_targets(point, UPLOAD_PREFIX)?.is_empty()
        {
            return Err(S3Error::bucket_not_empty());
        }
        self.transaction(&[], |store| {
            let root = store.root()?;
            store.remove_entity(root, point)
        })
    }

    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo> {
        let point = self.bucket(bucket)?;
        let created = self
            .descriptor(point, "bucket")?
            .map(|(_, descriptor)| descriptor.number("created"))
            .unwrap_or(0);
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
        validate_key(key)?;
        let current = self.current(bucket, key)?;
        condition.check(current.as_ref())?;
        let blob = self.blobs.put(data).map_err(internal)?;
        let info = ObjectInfo {
            key: key.to_string(),
            size: data.len() as u64,
            etag: md5_hex(data),
            last_modified: now_millis(),
            meta: meta.normalized(),
            parts: vec![Part {
                blob: blob.clone(),
                size: data.len() as u64,
            }],
        };
        self.transaction(&[blob], |store| store.store_version(bucket, &info))?;
        Ok(info)
    }

    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo> {
        self.current(bucket, key)?.ok_or_else(S3Error::no_such_key)
    }

    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)> {
        let info = self.head_object(bucket, key)?;
        let data = self.read_parts(&info.parts, range)?;
        Ok((info, data))
    }

    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()> {
        let owner = self.bucket(bucket)?;
        let Some(object) = self.object(bucket, key)? else {
            return Ok(());
        };
        self.transaction(&[], |store| store.remove_entity(owner, object))
    }

    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>> {
        let owner = self.bucket(bucket)?;
        let scope = format!("{OBJECT_PREFIX}{bucket}/{prefix}");
        let mut objects = Vec::new();
        for (point, rest) in self.named_targets(owner, &scope)? {
            let key = format!("{prefix}{rest}");
            objects.push(self.object_info(point, &key)?);
        }
        objects.sort_by(|a, b| a.key.cmp(&b.key));
        Ok(objects)
    }

    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String> {
        validate_key(key)?;
        let owner = self.bucket(bucket)?;
        let id = new_id();
        let descriptor = Descriptor::new()
            .with("kind", "upload")
            .with("key", key)
            .with("initiated", now_millis())
            .with_meta(&meta.normalized());
        self.transaction(&[], |store| {
            let upload = store.point(&format!("{UPLOAD_PREFIX}{bucket}/{id}"))?;
            store.connect(owner, upload)?;
            store.attach(upload, &descriptor)
        })?;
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
        let (upload, _) = self.upload(bucket, key, upload_id)?;
        let blob = self.blobs.put(data).map_err(internal)?;
        let etag = md5_hex(data);
        let descriptor = Descriptor::new()
            .with("kind", "part")
            .with("part", number)
            .with("etag", &etag)
            .with("size", data.len())
            .with("modified", now_millis())
            .with_parts(&[Part {
                blob: blob.clone(),
                size: data.len() as u64,
            }]);
        self.transaction(&[blob], |store| {
            for (point, part) in store.parts_of(upload)? {
                if part.number("part") == u64::from(number) {
                    store.detach(upload, point)?;
                }
            }
            store.attach(upload, &descriptor)
        })?;
        Ok(etag)
    }

    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>> {
        let (upload, _) = self.upload(bucket, key, upload_id)?;
        Ok(self
            .parts_of(upload)?
            .into_iter()
            .map(|(_, part)| PartInfo {
                number: part.number("part") as u32,
                etag: part.get("etag").unwrap_or("").to_string(),
                size: part.number("size"),
                last_modified: part.number("modified"),
            })
            .collect())
    }

    fn read_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
    ) -> S3Result<Vec<u8>> {
        let (upload, _) = self.upload(bucket, key, upload_id)?;
        let parts = self.parts_of(upload)?;
        let Some((_, part)) = parts
            .into_iter()
            .find(|(_, part)| part.number("part") == u64::from(number))
        else {
            return Err(S3Error::invalid_part("The part was not uploaded."));
        };
        self.read_parts(&part.parts(), None)
    }

    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo> {
        let (upload, descriptor) = self.upload(bucket, key, upload_id)?;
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
        let uploaded = self.parts_of(upload)?;
        let mut layout = Vec::new();
        let mut etags = Vec::new();
        for (at, (number, etag)) in parts.iter().enumerate() {
            let Some((_, part)) = uploaded
                .iter()
                .find(|(_, part)| part.number("part") == u64::from(*number))
            else {
                return Err(S3Error::invalid_part(
                    "One or more of the specified parts could not be found.",
                ));
            };
            let stored = part.get("etag").unwrap_or("");
            if etag.trim_matches('"') != stored {
                return Err(S3Error::invalid_part(
                    "One or more of the specified parts could not be found.",
                ));
            }
            if at + 1 < parts.len() && part.number("size") < self.min_part_size {
                return Err(S3Error::new(
                    "EntityTooSmall",
                    400,
                    "Your proposed upload is smaller than the minimum allowed object size.",
                ));
            }
            etags.push(stored.to_string());
            layout.extend(part.parts());
        }
        let info = ObjectInfo {
            key: key.to_string(),
            size: layout.iter().map(|part| part.size).sum(),
            etag: multipart_etag(&etags)?,
            last_modified: now_millis(),
            meta: descriptor.meta(),
            parts: layout,
        };
        let owner = self.bucket(bucket)?;
        self.transaction(&[], |store| {
            store.store_version(bucket, &info)?;
            store.remove_entity(owner, upload)
        })?;
        Ok(info)
    }

    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()> {
        let (upload, _) = self.upload(bucket, key, upload_id)?;
        let owner = self.bucket(bucket)?;
        self.transaction(&[], |store| store.remove_entity(owner, upload))
    }

    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>> {
        let owner = self.bucket(bucket)?;
        let mut uploads = Vec::new();
        for (point, rest) in self.named_targets(owner, &format!("{UPLOAD_PREFIX}{bucket}/"))? {
            if let Some((_, descriptor)) = self.descriptor(point, "upload")? {
                uploads.push(UploadInfo {
                    key: descriptor.get("key").unwrap_or("").to_string(),
                    upload_id: rest,
                    initiated: descriptor.number("initiated"),
                });
            }
        }
        uploads.sort_by(|a, b| (&a.key, a.initiated).cmp(&(&b.key, b.initiated)));
        Ok(uploads)
    }
    /// Shares the source's blobs and ETag: no bytes are copied.
    fn copy_object(
        &mut self,
        src_bucket: &str,
        src_key: &str,
        dst_bucket: &str,
        dst_key: &str,
        meta: ObjectMeta,
    ) -> S3Result<ObjectInfo> {
        validate_key(dst_key)?;
        let source = self.head_object(src_bucket, src_key)?;
        self.bucket(dst_bucket)?;
        let info = ObjectInfo {
            key: dst_key.to_string(),
            last_modified: now_millis(),
            meta: meta.normalized(),
            ..source
        };
        self.transaction(&[], |store| store.store_version(dst_bucket, &info))?;
        Ok(info)
    }

    fn maintain(&mut self) -> S3Result<()> {
        self.blobs.maintain().map_err(internal)
    }
}
