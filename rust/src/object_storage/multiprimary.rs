//! Active-active replication (`docs/case-studies/issue-216/features-spec.md`,
//! section 3): [`MultiPrimaryObjectStore`] makes every node a primary.
//!
//! Each write a client makes gets a stamp (`clink-modified`, `clink-origin`)
//! and is forwarded to the peers, which keep it when it is newer than what
//! they hold: last writer wins. A delete leaves a tombstone
//! (`.clink/tombstones/<enc(K)>`) so an older write cannot bring the object
//! back.
//!
//! The network work runs on one worker thread per peer, never on the store
//! thread, so two nodes writing to each other cannot wait on each other:
//! the store enqueues the forwards (in order, per peer) and, in `sync`
//! mode, [`ObjectStore::completion`] waits for the acknowledgements on the
//! connection thread. A forward that fails stays queued and is retried. The
//! anti-entropy pass is split the same way: `maintain` snapshots the local
//! listings, the workers compare them with their peers, and the next
//! `maintain` pushes the entries that are newer here.

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

mod worker;

use worker::{wait, work, Entry, Op, Peer, Shared, Snapshot, State, Stop};

use super::descriptor::percent_decode;
use super::digest::md5_hex;
use super::features::{head_opt, stamp_of, tombstone_key, KEY, MODIFIED, ORIGIN};
use super::replicated::Synchronization;
use super::{
    now_millis, BucketInfo, Completion, ObjectInfo, ObjectMeta, ObjectStore, PartInfo, S3Error,
    S3Result, UploadInfo, WriteCondition,
};

/// The key prefix of the tombstones.
pub const TOMBSTONES: &str = ".clink/tombstones/";
/// How long a `sync` request waits for its acknowledgements.
const SYNC_TIMEOUT: Duration = Duration::from_secs(15);
/// How long a worker waits before it retries a peer that failed.
const RETRY: Duration = Duration::from_secs(1);
/// The bytes a peer's queue may hold; past them the queue is dropped and
/// the next anti-entropy pass catches the peer up.
const MAX_QUEUED: usize = 256 * 1024 * 1024;

/// A stamp: `(modified, origin)`.
pub type Stamp = (u64, String);

/// Whether stamp `ours` is newer than `theirs` (`None`: no entry).
pub fn newer(ours: &Stamp, theirs: Option<&Stamp>) -> bool {
    theirs.is_none_or(|theirs| ours > theirs)
}

fn stamp_of_meta(meta: &ObjectMeta) -> Stamp {
    (
        meta.get(MODIFIED)
            .and_then(|value| value.trim().parse().ok())
            .unwrap_or(0),
        meta.get(ORIGIN).unwrap_or("").to_string(),
    )
}

fn exists(error: &S3Error) -> bool {
    error.status == 409 && error.code.starts_with("BucketAlready")
}

/// The active-active decorator; see the module documentation.
pub struct MultiPrimaryObjectStore<S: ObjectStore> {
    local: S,
    node_id: String,
    mode: Synchronization,
    peers: usize,
    shared: Arc<Shared>,
    replicated: bool,
    /// Per peer, the last op the current request enqueued.
    request: Vec<Option<u64>>,
    /// The stamped metadata of the uploads peers began.
    uploads: HashMap<String, ObjectMeta>,
    ttl: u64,
    every: u64,
    last_reconcile: Option<u64>,
    /// The listing of the last pass, while nothing here changed since:
    /// listing a links catalog is the costly part of a pass.
    listed: Option<Arc<Snapshot>>,
    _stop: Stop,
}

impl<S: ObjectStore> MultiPrimaryObjectStore<S> {
    /// `local` replicated to `peers` (stores that reach the other nodes as
    /// replicated requests); one worker thread per peer.
    pub fn new(
        local: S,
        peers: Vec<Box<dyn ObjectStore + Send>>,
        node_id: &str,
        mode: Synchronization,
    ) -> Self {
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                peers: peers.iter().map(|_| Peer::default()).collect(),
                stopping: false,
            }),
            wake: Condvar::new(),
        });
        let count = peers.len();
        for (index, peer) in peers.into_iter().enumerate() {
            let shared = Arc::clone(&shared);
            std::thread::spawn(move || work(&shared, index, peer));
        }
        Self {
            local,
            node_id: node_id.to_string(),
            mode,
            peers: count,
            replicated: false,
            request: vec![None; count],
            uploads: HashMap::new(),
            ttl: 604_800_000,
            every: 60_000,
            last_reconcile: None,
            listed: None,
            _stop: Stop(Arc::clone(&shared)),
            shared,
        }
    }

    /// Tombstones older than `ttl` ms are removed; the anti-entropy pass
    /// runs every `every` ms.
    pub fn with_timing(mut self, ttl: u64, every: u64) -> Self {
        self.ttl = ttl;
        self.every = every;
        self
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub fn local(&mut self) -> &mut S {
        self.listed = None;
        &mut self.local
    }

    /// The local store; the workers stop.
    pub fn into_local(self) -> S {
        self.local
    }

    /// The forwards still queued for the peers.
    pub fn backlog(&self) -> usize {
        self.shared
            .lock()
            .peers
            .iter()
            .map(|peer| peer.queue.len())
            .sum()
    }

    // Stamps.

    /// `meta` stamped for a write of `key`, and whether `key` has a tombstone.
    fn stamped(
        &mut self,
        bucket: &str,
        key: &str,
        mut meta: ObjectMeta,
    ) -> S3Result<(ObjectMeta, bool)> {
        let after =
            |info: &Option<ObjectInfo>| info.as_ref().map_or(0, |info| stamp_of(info).0 + 1);
        let current = head_opt(&mut self.local, bucket, key)?;
        let grave = if key.starts_with(TOMBSTONES) {
            None
        } else {
            head_opt(&mut self.local, bucket, &tombstone_key(key))?
        };
        let given = meta
            .get(MODIFIED)
            .and_then(|value| value.trim().parse().ok())
            .unwrap_or_else(now_millis);
        let time = given.max(after(&current)).max(after(&grave));
        meta.set(MODIFIED, &time.to_string());
        meta.set(ORIGIN, &self.node_id);
        Ok((meta, grave.is_some()))
    }

    fn clear_tombstone(&mut self, bucket: &str, key: &str, grave: bool) -> S3Result<()> {
        if grave {
            self.local.delete_object(bucket, &tombstone_key(key))?;
        }
        Ok(())
    }

    // Forwarding.

    /// Queues `op` for every peer (`only`: one), as part of the current
    /// request when `request` is set.
    fn enqueue(&mut self, op: Op, only: Option<usize>, request: bool) {
        let mut state = self.shared.lock();
        for (index, peer) in state.peers.iter_mut().enumerate() {
            if only.is_some_and(|only| only != index) {
                continue;
            }
            peer.seq += 1;
            if peer.queued + op.size() > MAX_QUEUED && !peer.queue.is_empty() {
                peer.queue.clear();
                peer.queued = 0;
                peer.resync = true;
            }
            peer.queued += op.size();
            peer.queue.push_back((peer.seq, op.clone()));
            if request {
                self.request[index] = Some(peer.seq);
            }
        }
        self.shared.wake.notify_all();
    }

    /// Forwards the local entry at `key` (an object or a tombstone).
    fn forward_entry(
        &mut self,
        bucket: &str,
        key: &str,
        only: Option<usize>,
        request: bool,
    ) -> S3Result<()> {
        let (info, data) = match self.local.read_object(bucket, key, None) {
            Ok(read) => read,
            Err(error) if error.code == "NoSuchKey" => return Ok(()),
            Err(error) => return Err(error),
        };
        self.forward_put(bucket, info, data, only, request);
        Ok(())
    }

    fn forward_put(
        &mut self,
        bucket: &str,
        info: ObjectInfo,
        data: Vec<u8>,
        only: Option<usize>,
        request: bool,
    ) {
        let op = Op::Put {
            bucket: bucket.to_string(),
            info: Arc::new(info),
            data: Arc::new(data),
        };
        self.enqueue(op, only, request);
    }

    // Replicated writes.

    /// Applies a replicated write of `key` with stamped `meta` when it is
    /// newer than the local entry and tombstone; `None` when it lost.
    fn apply(
        &mut self,
        bucket: &str,
        key: &str,
        meta: &ObjectMeta,
        write: impl FnOnce(&mut S) -> S3Result<ObjectInfo>,
    ) -> S3Result<Option<ObjectInfo>> {
        let incoming = stamp_of_meta(meta);
        let tombstone = key.starts_with(TOMBSTONES);
        let target = if tombstone {
            percent_decode(&key[TOMBSTONES.len()..], false)?
        } else {
            key.to_string()
        };
        let current = head_opt(&mut self.local, bucket, &target)?;
        let grave_key = if tombstone {
            key.to_string()
        } else {
            tombstone_key(key)
        };
        let grave = head_opt(&mut self.local, bucket, &grave_key)?;
        if !newer(&incoming, current.as_ref().map(stamp_of).as_ref())
            || !newer(&incoming, grave.as_ref().map(stamp_of).as_ref())
        {
            return Ok(None);
        }
        let info = write(&mut self.local)?;
        if tombstone && current.is_some() {
            self.local.delete_object(bucket, &target)?;
        }
        if !tombstone && grave.is_some() {
            self.local.delete_object(bucket, &grave_key)?;
        }
        Ok(Some(info))
    }

    /// The answer to a replicated write that lost to the local state.
    fn ignored(key: &str, data: &[u8], meta: ObjectMeta) -> ObjectInfo {
        ObjectInfo {
            key: key.to_string(),
            size: data.len() as u64,
            etag: md5_hex(data),
            last_modified: stamp_of_meta(&meta).0,
            meta,
            parts: Vec::new(),
        }
    }

    fn apply_put(
        &mut self,
        bucket: &str,
        key: &str,
        data: &[u8],
        meta: ObjectMeta,
    ) -> S3Result<ObjectInfo> {
        let stored = meta.clone();
        let info = self.apply(bucket, key, &meta, |local| {
            local.put_object(bucket, key, data, stored, &WriteCondition::Always)
        })?;
        Ok(info.unwrap_or_else(|| Self::ignored(key, data, meta)))
    }

    fn remove_tombstones(&mut self, bucket: &str) -> S3Result<()> {
        let listed = match self.local.list_objects(bucket, TOMBSTONES) {
            Ok(listed) => listed,
            Err(error) if error.code == "NoSuchBucket" => return Ok(()),
            Err(error) => return Err(error),
        };
        for tombstone in listed {
            self.local.delete_object(bucket, &tombstone.key)?;
        }
        Ok(())
    }

    /// Aborts the uploads peers began in `bucket`: a deleted bucket takes
    /// the copies in flight to it with it (their senders drop them).
    fn abort_peer_uploads(&mut self, bucket: &str) -> S3Result<()> {
        for upload in self.local.list_uploads(bucket)? {
            if self.uploads.remove(&upload.upload_id).is_some() {
                self.local
                    .abort_upload(bucket, &upload.key, &upload.upload_id)?;
            }
        }
        Ok(())
    }

    // Maintenance.

    /// Pushes the keys the workers found newer here, and notes overflows.
    fn push_wanted(&mut self) {
        let mut wanted = Vec::new();
        let mut create = Vec::new();
        {
            let mut state = self.shared.lock();
            for (index, peer) in state.peers.iter_mut().enumerate() {
                for bucket in peer.create.drain(..) {
                    create.push((index, bucket));
                }
                for scope in peer.wanted.drain(..) {
                    wanted.push((index, scope));
                }
                if std::mem::take(&mut peer.resync) {
                    peer.ended = 0;
                }
            }
        }
        for (index, bucket) in create {
            // Still here? A delete may have reached this node since it listed.
            if self.local.head_bucket(&bucket).is_ok() {
                self.enqueue(Op::CreateBucket(bucket), Some(index), false);
            }
        }
        for (index, (bucket, key)) in wanted {
            let _ = self.forward_entry(&bucket, &key, Some(index), false);
        }
    }

    /// The local listing the workers compare with their peers.
    fn snapshot(&mut self) -> S3Result<Snapshot> {
        let mut snapshot = Vec::new();
        for bucket in self.local.list_buckets()? {
            let mut entries = Vec::new();
            for object in self.local.list_objects(&bucket.name, "")? {
                let stamp = if object.meta.get(MODIFIED).is_some() {
                    stamp_of(&object)
                } else {
                    head_opt(&mut self.local, &bucket.name, &object.key)?
                        .map_or_else(|| stamp_of(&object), |info| stamp_of(&info))
                };
                entries.push(Entry {
                    key: object.key,
                    etag: object.etag,
                    stamp,
                });
            }
            snapshot.push((bucket.name, entries));
        }
        Ok(snapshot)
    }

    /// The local listing: the last one while nothing here changed since.
    fn listing(&mut self) -> S3Result<Arc<Snapshot>> {
        if let Some(snapshot) = &self.listed {
            return Ok(Arc::clone(snapshot));
        }
        let snapshot = Arc::new(self.snapshot()?);
        self.listed = Some(Arc::clone(&snapshot));
        Ok(snapshot)
    }

    /// Removes the tombstones older than the ttl, found in the listing the
    /// passes share.
    fn expire_tombstones(&mut self, now: u64) -> S3Result<()> {
        let snapshot = self.listing()?;
        for (bucket, entries) in snapshot.iter() {
            for entry in entries
                .iter()
                .filter(|entry| entry.key.starts_with(TOMBSTONES))
            {
                if now.saturating_sub(entry.stamp.0) >= self.ttl {
                    self.listed = None;
                    self.local.delete_object(bucket, &entry.key)?;
                }
            }
        }
        Ok(())
    }

    /// Starts an anti-entropy pass now (the workers run it).
    pub fn reconcile(&mut self) -> S3Result<()> {
        self.reconcile_peers(|_| true)
    }

    /// Starts a pass for the peers that are `due`.
    fn reconcile_peers(&mut self, due: impl Fn(&Peer) -> bool) -> S3Result<()> {
        if !self.shared.lock().peers.iter().any(&due) {
            return Ok(());
        }
        let snapshot = self.listing()?;
        let mut state = self.shared.lock();
        for peer in state.peers.iter_mut().filter(|peer| due(peer)) {
            peer.snapshot = Some(Arc::clone(&snapshot));
        }
        self.shared.wake.notify_all();
        Ok(())
    }
}

impl<S: ObjectStore> ObjectStore for MultiPrimaryObjectStore<S> {
    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>> {
        self.local.list_buckets()
    }

    fn create_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.listed = None;
        self.local.create_bucket(bucket)?;
        if !self.replicated {
            self.enqueue(Op::CreateBucket(bucket.to_string()), None, true);
        }
        Ok(())
    }

    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.listed = None;
        self.local.head_bucket(bucket)?;
        self.remove_tombstones(bucket)?;
        self.abort_peer_uploads(bucket)?;
        self.local.delete_bucket(bucket)?;
        if !self.replicated {
            self.enqueue(Op::DeleteBucket(bucket.to_string()), None, true);
        }
        Ok(())
    }

    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo> {
        self.local.head_bucket(bucket)
    }

    fn put_object(
        &mut self,
        bucket: &str,
        key: &str,
        data: &[u8],
        meta: ObjectMeta,
        condition: &WriteCondition,
    ) -> S3Result<ObjectInfo> {
        self.listed = None;
        if self.replicated {
            if meta.get(ORIGIN).is_some() {
                return self.apply_put(bucket, key, data, meta);
            }
            return self.local.put_object(bucket, key, data, meta, condition);
        }
        let (meta, grave) = self.stamped(bucket, key, meta)?;
        let info = self.local.put_object(bucket, key, data, meta, condition)?;
        self.clear_tombstone(bucket, key, grave)?;
        self.forward_put(bucket, info.clone(), data.to_vec(), None, true);
        Ok(info)
    }

    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo> {
        self.local.head_object(bucket, key)
    }

    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)> {
        self.local.read_object(bucket, key, range)
    }

    /// Deletes `key`: a tombstone takes its place and goes to the peers. A
    /// tombstone itself is deleted here only.
    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()> {
        self.listed = None;
        if self.replicated || key.starts_with(TOMBSTONES) {
            return self.local.delete_object(bucket, key);
        }
        if head_opt(&mut self.local, bucket, key)?.is_none() {
            self.local.head_bucket(bucket)?;
            return Ok(());
        }
        let grave = tombstone_key(key);
        let (stamped, _) = self.stamped(bucket, key, ObjectMeta::default())?;
        let mut meta = ObjectMeta {
            content_type: Some("application/octet-stream".into()),
            ..stamped
        };
        meta.set(KEY, key);
        let info = self
            .local
            .put_object(bucket, &grave, b"", meta, &WriteCondition::Always)?;
        self.local.delete_object(bucket, key)?;
        self.forward_put(bucket, info, Vec::new(), None, true);
        Ok(())
    }

    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>> {
        self.local.list_objects(bucket, prefix)
    }

    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String> {
        let stamped = (self.replicated && meta.get(ORIGIN).is_some()).then(|| meta.clone());
        let id = self.local.create_upload(bucket, key, meta)?;
        if let Some(meta) = stamped {
            self.uploads.insert(id.clone(), meta);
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
        self.local.upload_part(bucket, key, upload_id, number, data)
    }

    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>> {
        self.local.list_parts(bucket, key, upload_id)
    }

    fn read_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
    ) -> S3Result<Vec<u8>> {
        self.local.read_part(bucket, key, upload_id, number)
    }

    /// Completes an upload here, stamps the object and sends it whole.
    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo> {
        self.listed = None;
        if self.replicated {
            let Some(meta) = self.uploads.remove(upload_id) else {
                return self.local.complete_upload(bucket, key, upload_id, parts);
            };
            let applied = self.apply(bucket, key, &meta, |local| {
                local.complete_upload(bucket, key, upload_id, parts)
            })?;
            if let Some(info) = applied {
                return Ok(info);
            }
            self.local.abort_upload(bucket, key, upload_id)?;
            return Ok(Self::ignored(key, b"", meta));
        }
        let done = self.local.complete_upload(bucket, key, upload_id, parts)?;
        let (meta, grave) = self.stamped(bucket, key, done.meta)?;
        let info = self.local.copy_object(bucket, key, bucket, key, meta)?;
        self.clear_tombstone(bucket, key, grave)?;
        self.forward_entry(bucket, key, None, true)?;
        Ok(info)
    }

    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()> {
        self.uploads.remove(upload_id);
        self.local.abort_upload(bucket, key, upload_id)
    }

    /// The uploads of clients: those peers began are replication in flight.
    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>> {
        let mut uploads = self.local.list_uploads(bucket)?;
        uploads.retain(|upload| !self.uploads.contains_key(&upload.upload_id));
        Ok(uploads)
    }

    fn min_part_size(&self) -> u64 {
        self.local.min_part_size()
    }

    fn copy_object(
        &mut self,
        src_bucket: &str,
        src_key: &str,
        dst_bucket: &str,
        dst_key: &str,
        meta: ObjectMeta,
    ) -> S3Result<ObjectInfo> {
        self.listed = None;
        if self.replicated {
            if meta.get(ORIGIN).is_none() {
                return self
                    .local
                    .copy_object(src_bucket, src_key, dst_bucket, dst_key, meta);
            }
            let (_, data) = self.local.read_object(src_bucket, src_key, None)?;
            return self.apply_put(dst_bucket, dst_key, &data, meta);
        }
        let (meta, grave) = self.stamped(dst_bucket, dst_key, meta)?;
        let info = self
            .local
            .copy_object(src_bucket, src_key, dst_bucket, dst_key, meta)?;
        self.clear_tombstone(dst_bucket, dst_key, grave)?;
        self.forward_entry(dst_bucket, dst_key, None, true)?;
        Ok(info)
    }

    /// Pushes what the last pass found newer here, then expires tombstones
    /// and starts a pass when it is time.
    fn maintain(&mut self) -> S3Result<()> {
        let result = self.local.maintain();
        self.push_wanted();
        let now = now_millis();
        if self
            .last_reconcile
            .is_none_or(|last| now.saturating_sub(last) >= self.every)
        {
            self.last_reconcile = Some(now);
            if let Err(error) = self.expire_tombstones(now) {
                eprintln!("replication: expiring tombstones failed: {error}");
            }
        }
        let every = self.every;
        let due = |peer: &Peer| {
            !peer.comparing && peer.snapshot.is_none() && now.saturating_sub(peer.ended) >= every
        };
        if let Err(error) = self.reconcile_peers(due) {
            eprintln!("replication: listing for reconciliation failed: {error}");
        }
        result
    }

    fn replicated(&mut self, on: bool) {
        self.replicated = on;
    }

    /// In `sync` mode, waits until enough peers acknowledged the forwards of
    /// the last request.
    fn completion(&mut self) -> Option<Completion> {
        let targets = std::mem::replace(&mut self.request, vec![None; self.peers]);
        let Synchronization::Sync { acks } = self.mode else {
            return None;
        };
        if targets.iter().all(Option::is_none) {
            return None;
        }
        let required = acks.min(self.peers);
        let shared = Arc::clone(&self.shared);
        Some(Box::new(move || wait(&shared, &targets, required)))
    }
}

#[cfg(test)]
#[path = "multiprimary_tests.rs"]
mod tests;
