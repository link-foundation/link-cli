//! Replication as a decorator: [`ReplicatedObjectStore`] mirrors a primary
//! [`ObjectStore`] to any number of replica stores (local, LFS or remote
//! S3 endpoints such as other `clink` nodes).
//!
//! - [`Synchronization::Sync`]: a write is applied to the replicas, then
//!   to the primary, the commit point; it is answered only when at least
//!   `acks` replicas acknowledged it. When too few do, or the primary
//!   fails, the replicas are repaired back to the primary's state and the
//!   request fails: one transaction across the nodes.
//! - [`Synchronization::Async`]: a write is applied to the primary and
//!   answered; the replicas catch up in [`ObjectStore::maintain`].
//!
//! Either way, replicas that missed a write are queued for repair and a
//! full anti-entropy pass ([`ReplicatedObjectStore::reconcile`]) runs on
//! the first `maintain`, so a replica that was down catches up. Multipart
//! uploads live on the primary until completion; completing one copies the
//! object to the replicas part by part, so their ETags match.

use std::collections::{BTreeSet, HashMap};

use super::{
    BucketInfo, ObjectInfo, ObjectMeta, ObjectStore, PartInfo, S3Error, S3Result, UploadInfo,
    WriteCondition,
};

/// When a write counts as done.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Synchronization {
    /// After this many replicas acknowledged it (in the same request).
    Sync { acks: usize },
    /// After the primary committed it; replicas catch up later.
    Async,
}

/// What a repair brings back in line with the primary.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Scope {
    Bucket(String),
    Object(String, String),
}

pub struct ReplicatedObjectStore<P: ObjectStore> {
    primary: P,
    replicas: Vec<Box<dyn ObjectStore>>,
    mode: Synchronization,
    /// Per replica, the scopes it still has to catch up on.
    pending: Vec<BTreeSet<Scope>>,
    /// The metadata of the uploads created through this decorator.
    uploads: HashMap<String, ObjectMeta>,
    reconciled: bool,
}

fn exists(error: &S3Error) -> bool {
    error.status == 409 && error.code.starts_with("BucketAlready")
}

/// Copies one object (`info` and its bytes) to `target`, cut into the same
/// parts when it was a multipart upload.
pub fn copy_object(
    target: &mut dyn ObjectStore,
    bucket: &str,
    info: &ObjectInfo,
    data: &[u8],
) -> S3Result<ObjectInfo> {
    if let Err(error) = target.create_bucket(bucket) {
        if !exists(&error) {
            return Err(error);
        }
    }
    send_object(target, bucket, info, data)
}

/// [`copy_object`] into a bucket `target` already has: fails with
/// `NoSuchBucket` without one, so a late copy cannot bring back a bucket
/// deleted there.
pub fn send_object(
    target: &mut dyn ObjectStore,
    bucket: &str,
    info: &ObjectInfo,
    data: &[u8],
) -> S3Result<ObjectInfo> {
    if info.parts.len() <= 1 {
        return target.put_object(
            bucket,
            &info.key,
            data,
            info.meta.clone(),
            &WriteCondition::Always,
        );
    }
    let upload = target.create_upload(bucket, &info.key, info.meta.clone())?;
    let mut offset = 0usize;
    let mut parts = Vec::with_capacity(info.parts.len());
    let result = (|| {
        for (index, part) in info.parts.iter().enumerate() {
            let end = (offset + part.size as usize).min(data.len());
            let number = index as u32 + 1;
            let etag =
                target.upload_part(bucket, &info.key, &upload, number, &data[offset..end])?;
            parts.push((number, etag));
            offset = end;
        }
        target.complete_upload(bucket, &info.key, &upload, &parts)
    })();
    if result.is_err() {
        let _ = target.abort_upload(bucket, &info.key, &upload);
    }
    result
}

impl<P: ObjectStore> ReplicatedObjectStore<P> {
    pub fn new(primary: P, replicas: Vec<Box<dyn ObjectStore>>, mode: Synchronization) -> Self {
        let pending = replicas.iter().map(|_| BTreeSet::new()).collect();
        Self {
            primary,
            replicas,
            mode,
            pending,
            uploads: HashMap::new(),
            reconciled: false,
        }
    }

    pub fn primary(&mut self) -> &mut P {
        &mut self.primary
    }

    pub fn replicas(&mut self) -> &mut [Box<dyn ObjectStore>] {
        &mut self.replicas
    }

    pub fn into_primary(self) -> P {
        self.primary
    }

    /// The scopes replicas still have to catch up on.
    pub fn backlog(&self) -> usize {
        self.pending.iter().map(BTreeSet::len).sum()
    }

    /// Brings `scope` on replica `index` in line with the primary.
    pub fn repair(&mut self, index: usize, scope: &Scope) -> S3Result<()> {
        let replica = &mut self.replicas[index];
        match scope {
            Scope::Bucket(bucket) => match self.primary.head_bucket(bucket) {
                Ok(_) => match replica.create_bucket(bucket) {
                    Err(error) if !exists(&error) => Err(error),
                    _ => Ok(()),
                },
                Err(error) if error.code == "NoSuchBucket" => {
                    let objects = match replica.list_objects(bucket, "") {
                        Err(error) if error.code == "NoSuchBucket" => return Ok(()),
                        result => result?,
                    };
                    for object in objects {
                        replica.delete_object(bucket, &object.key)?;
                    }
                    for upload in replica.list_uploads(bucket)? {
                        replica.abort_upload(bucket, &upload.key, &upload.upload_id)?;
                    }
                    match replica.delete_bucket(bucket) {
                        Err(error) if error.code != "NoSuchBucket" => Err(error),
                        _ => Ok(()),
                    }
                }
                Err(error) => Err(error),
            },
            Scope::Object(bucket, key) => match self.primary.read_object(bucket, key, None) {
                Ok((info, data)) => {
                    if let Ok(current) = replica.head_object(bucket, key) {
                        if current.etag == info.etag && current.meta == info.meta {
                            return Ok(());
                        }
                    }
                    copy_object(replica.as_mut(), bucket, &info, &data).map(|_| ())
                }
                Err(error) if error.code == "NoSuchKey" => match replica.delete_object(bucket, key)
                {
                    Err(error) if error.code != "NoSuchBucket" => Err(error),
                    _ => Ok(()),
                },
                Err(error) if error.code == "NoSuchBucket" => {
                    self.repair(index, &Scope::Bucket(bucket.clone()))
                }
                Err(error) => Err(error),
            },
        }
    }

    /// Repairs every replica that misses `scope`, or queues it.
    fn repair_all(&mut self, scope: &Scope, replicas: impl IntoIterator<Item = usize>) {
        for index in replicas {
            if self.repair(index, scope).is_err() {
                self.pending[index].insert(scope.clone());
            }
        }
    }

    /// Full anti-entropy: every bucket and object of every replica is
    /// compared with the primary (by ETag and metadata) and repaired.
    pub fn reconcile(&mut self) -> S3Result<()> {
        let buckets = self.primary.list_buckets()?;
        let mut first_error = None;
        for index in 0..self.replicas.len() {
            if let Err(error) = self.reconcile_replica(index, &buckets) {
                first_error.get_or_insert(error);
            }
        }
        self.reconciled = true;
        first_error.map_or(Ok(()), Err)
    }

    fn reconcile_replica(&mut self, index: usize, buckets: &[BucketInfo]) -> S3Result<()> {
        let theirs = self.replicas[index].list_buckets()?;
        for bucket in &theirs {
            if !buckets.iter().any(|ours| ours.name == bucket.name) {
                self.repair(index, &Scope::Bucket(bucket.name.clone()))?;
            }
        }
        for bucket in buckets {
            self.repair(index, &Scope::Bucket(bucket.name.clone()))?;
            let ours = self.primary.list_objects(&bucket.name, "")?;
            let theirs = self.replicas[index].list_objects(&bucket.name, "")?;
            let mut keys: BTreeSet<&str> = BTreeSet::new();
            for object in &ours {
                let same = theirs.iter().any(|their| {
                    their.key == object.key
                        && their.etag == object.etag
                        && their.meta == object.meta
                });
                if !same {
                    keys.insert(&object.key);
                }
            }
            for object in &theirs {
                if !ours.iter().any(|our| our.key == object.key) {
                    keys.insert(&object.key);
                }
            }
            for key in keys {
                self.repair(index, &Scope::Object(bucket.name.clone(), key.to_string()))?;
            }
        }
        Ok(())
    }

    /// Applies a write to the replicas (`on_replica` says whether one
    /// acknowledged it), then to the primary, as configured; `scope` is what
    /// to repair when it does not go through everywhere.
    fn replicate<T>(
        &mut self,
        scope: Scope,
        mut on_replica: impl FnMut(&mut dyn ObjectStore) -> bool,
        on_primary: impl FnOnce(&mut P) -> S3Result<T>,
    ) -> S3Result<T> {
        let Synchronization::Sync { acks } = self.mode else {
            let result = on_primary(&mut self.primary);
            if result.is_ok() {
                for pending in &mut self.pending {
                    pending.insert(scope.clone());
                }
            }
            return result;
        };
        let (mut acknowledged, mut missed) = (Vec::new(), Vec::new());
        for (index, replica) in self.replicas.iter_mut().enumerate() {
            if on_replica(replica.as_mut()) {
                acknowledged.push(index);
            } else {
                missed.push(index);
            }
        }
        let required = acks.min(self.replicas.len());
        if acknowledged.len() < required {
            self.repair_all(&scope, acknowledged.iter().copied());
            for index in missed {
                self.pending[index].insert(scope.clone());
            }
            return Err(S3Error::unavailable(&format!(
                "Only {} of the {required} replica acknowledgements required were received.",
                acknowledged.len()
            )));
        }
        match on_primary(&mut self.primary) {
            Ok(value) => {
                for index in missed {
                    self.pending[index].insert(scope.clone());
                }
                Ok(value)
            }
            Err(error) => {
                self.repair_all(&scope, acknowledged);
                for index in missed {
                    self.pending[index].insert(scope.clone());
                }
                Err(error)
            }
        }
    }

    /// The bytes of the listed parts of a primary upload, `None` when the
    /// primary cannot return them.
    fn chunks(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<Option<Vec<Vec<u8>>>> {
        let uploaded = self.primary.list_parts(bucket, key, upload_id)?;
        super::check_parts(parts, &uploaded, self.primary.min_part_size())?;
        let mut chunks = Vec::with_capacity(parts.len());
        for (number, _) in parts {
            match self.primary.read_part(bucket, key, upload_id, *number) {
                Ok(chunk) => chunks.push(chunk),
                Err(error) if error.status == 501 => return Ok(None),
                Err(error) => return Err(error),
            }
        }
        Ok(Some(chunks))
    }

    fn current(&mut self, bucket: &str, key: &str) -> S3Result<Option<ObjectInfo>> {
        match self.primary.head_object(bucket, key) {
            Ok(info) => Ok(Some(info)),
            Err(error) if error.code == "NoSuchKey" => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Reads from the primary, or from the replicas while it fails.
    fn read<T>(
        &mut self,
        mut read: impl FnMut(&mut dyn ObjectStore) -> S3Result<T>,
    ) -> S3Result<T> {
        match read(&mut self.primary) {
            Err(error) if !error.is_client_error() => {
                for replica in &mut self.replicas {
                    if let Ok(value) = read(replica.as_mut()) {
                        return Ok(value);
                    }
                }
                Err(error)
            }
            result => result,
        }
    }
}

impl<P: ObjectStore> ObjectStore for ReplicatedObjectStore<P> {
    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>> {
        self.read(|store| store.list_buckets())
    }

    fn create_bucket(&mut self, bucket: &str) -> S3Result<()> {
        super::validate_bucket_name(bucket)?;
        if self.primary.head_bucket(bucket).is_ok() {
            return Err(S3Error::bucket_exists());
        }
        self.replicate(
            Scope::Bucket(bucket.to_string()),
            |store| match store.create_bucket(bucket) {
                Ok(()) => true,
                Err(error) => exists(&error),
            },
            |primary| primary.create_bucket(bucket),
        )
    }

    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.primary.head_bucket(bucket)?;
        if !self.primary.list_objects(bucket, "")?.is_empty()
            || !self.primary.list_uploads(bucket)?.is_empty()
        {
            return Err(S3Error::bucket_not_empty());
        }
        self.replicate(
            Scope::Bucket(bucket.to_string()),
            |store| match store.delete_bucket(bucket) {
                Ok(()) => true,
                Err(error) => error.code == "NoSuchBucket",
            },
            |primary| primary.delete_bucket(bucket),
        )
    }

    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo> {
        self.read(|store| store.head_bucket(bucket))
    }

    fn put_object(
        &mut self,
        bucket: &str,
        key: &str,
        data: &[u8],
        meta: ObjectMeta,
        condition: &WriteCondition,
    ) -> S3Result<ObjectInfo> {
        self.primary.head_bucket(bucket)?;
        super::validate_key(key)?;
        condition.check(self.current(bucket, key)?.as_ref())?;
        self.replicate(
            Scope::Object(bucket.to_string(), key.to_string()),
            |store| {
                let info = ObjectInfo {
                    key: key.to_string(),
                    size: data.len() as u64,
                    etag: String::new(),
                    last_modified: 0,
                    meta: meta.clone(),
                    parts: Vec::new(),
                };
                copy_object(store, bucket, &info, data).is_ok()
            },
            |primary| primary.put_object(bucket, key, data, meta.clone(), condition),
        )
    }

    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo> {
        self.read(|store| store.head_object(bucket, key))
    }

    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)> {
        self.read(|store| store.read_object(bucket, key, range))
    }

    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()> {
        self.primary.head_bucket(bucket)?;
        self.replicate(
            Scope::Object(bucket.to_string(), key.to_string()),
            |store| match store.delete_object(bucket, key) {
                Ok(()) => true,
                Err(error) => error.code == "NoSuchBucket",
            },
            |primary| primary.delete_object(bucket, key),
        )
    }

    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>> {
        self.read(|store| store.list_objects(bucket, prefix))
    }

    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String> {
        let id = self.primary.create_upload(bucket, key, meta.clone())?;
        self.uploads.insert(id.clone(), meta);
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
        self.primary
            .upload_part(bucket, key, upload_id, number, data)
    }

    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>> {
        self.primary.list_parts(bucket, key, upload_id)
    }

    fn read_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
    ) -> S3Result<Vec<u8>> {
        self.primary.read_part(bucket, key, upload_id, number)
    }

    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo> {
        let scope = Scope::Object(bucket.to_string(), key.to_string());
        let meta = self.uploads.get(upload_id).cloned();
        let chunks = match (self.mode, meta) {
            (Synchronization::Sync { .. }, Some(meta)) => self
                .chunks(bucket, key, upload_id, parts)?
                .map(|chunks| (meta, chunks)),
            _ => None,
        };
        let Some((meta, chunks)) = chunks else {
            // Asynchronous, an upload begun before a restart or a primary
            // that cannot return part bytes: the primary commits and the
            // replicas are repaired from it (or queued).
            let info = self
                .primary
                .complete_upload(bucket, key, upload_id, parts)?;
            self.uploads.remove(upload_id);
            if self.mode == Synchronization::Async {
                for pending in &mut self.pending {
                    pending.insert(scope.clone());
                }
            } else {
                self.repair_all(&scope, 0..self.replicas.len());
            }
            return Ok(info);
        };
        let result = self.replicate(
            scope,
            |store| replay(store, bucket, key, &meta, &chunks).is_ok(),
            |primary| primary.complete_upload(bucket, key, upload_id, parts),
        );
        if result.is_ok() {
            self.uploads.remove(upload_id);
        }
        result
    }

    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()> {
        self.primary.abort_upload(bucket, key, upload_id)?;
        self.uploads.remove(upload_id);
        Ok(())
    }

    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>> {
        self.primary.list_uploads(bucket)
    }

    fn min_part_size(&self) -> u64 {
        self.primary.min_part_size()
    }

    /// Copies on the primary (sharing its bytes), then repairs the replicas
    /// from it, or queues them.
    fn copy_object(
        &mut self,
        src_bucket: &str,
        src_key: &str,
        dst_bucket: &str,
        dst_key: &str,
        meta: ObjectMeta,
    ) -> S3Result<ObjectInfo> {
        let info = self
            .primary
            .copy_object(src_bucket, src_key, dst_bucket, dst_key, meta)?;
        let scope = Scope::Object(dst_bucket.to_string(), dst_key.to_string());
        if self.mode == Synchronization::Async {
            for pending in &mut self.pending {
                pending.insert(scope.clone());
            }
        } else {
            self.repair_all(&scope, 0..self.replicas.len());
        }
        Ok(info)
    }

    fn maintain(&mut self) -> S3Result<()> {
        self.primary.maintain()?;
        if !self.reconciled {
            self.reconcile()?;
        }
        for index in 0..self.replicas.len() {
            let scopes: Vec<Scope> = std::mem::take(&mut self.pending[index])
                .into_iter()
                .collect();
            let mut failed = false;
            for scope in scopes {
                if failed || self.repair(index, &scope).is_err() {
                    failed = true;
                    self.pending[index].insert(scope);
                }
            }
            let _ = self.replicas[index].maintain();
        }
        Ok(())
    }
}

/// Uploads `chunks` as the parts of a new upload of `key` and completes it.
fn replay(
    store: &mut dyn ObjectStore,
    bucket: &str,
    key: &str,
    meta: &ObjectMeta,
    chunks: &[Vec<u8>],
) -> S3Result<ObjectInfo> {
    if let Err(error) = store.create_bucket(bucket) {
        if !exists(&error) {
            return Err(error);
        }
    }
    let upload = store.create_upload(bucket, key, meta.clone())?;
    let mut parts = Vec::with_capacity(chunks.len());
    for (index, chunk) in chunks.iter().enumerate() {
        let number = index as u32 + 1;
        match store.upload_part(bucket, key, &upload, number, chunk) {
            Ok(etag) => parts.push((number, etag)),
            Err(error) => {
                let _ = store.abort_upload(bucket, key, &upload);
                return Err(error);
            }
        }
    }
    store
        .complete_upload(bucket, key, &upload, &parts)
        .inspect_err(|_| {
            let _ = store.abort_upload(bucket, key, &upload);
        })
}
