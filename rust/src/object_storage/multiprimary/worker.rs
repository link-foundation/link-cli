//! The peer workers of [`super::MultiPrimaryObjectStore`]: the forwards
//! they send in order, the anti-entropy passes they run and the waits of
//! `sync` requests.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use super::super::features::{head_opt, stamp_of};
use super::super::replicated;
use super::super::{now_millis, ObjectInfo, ObjectStore, S3Error, S3Result};
use super::{exists, newer, Stamp, RETRY, SYNC_TIMEOUT};

/// A forward to a peer.
#[derive(Clone)]
pub(super) enum Op {
    Put {
        bucket: String,
        info: Arc<ObjectInfo>,
        data: Arc<Vec<u8>>,
    },
    CreateBucket(String),
    DeleteBucket(String),
}

impl Op {
    pub(super) fn size(&self) -> usize {
        match self {
            Op::Put { data, .. } => data.len() + 512,
            _ => 64,
        }
    }

    pub(super) fn send(&self, peer: &mut dyn ObjectStore) -> S3Result<()> {
        match self {
            // Only `CreateBucket` (queued first) creates buckets on a peer.
            Op::Put { bucket, info, data } => {
                replicated::send_object(peer, bucket, info, data).map(|_| ())
            }
            Op::CreateBucket(bucket) => match peer.create_bucket(bucket) {
                Err(error) if !exists(&error) => Err(error),
                _ => Ok(()),
            },
            Op::DeleteBucket(bucket) => match peer.delete_bucket(bucket) {
                Err(error) if error.code != "NoSuchBucket" => Err(error),
                _ => Ok(()),
            },
        }
    }
}

/// One entry of the local listing an anti-entropy pass compares.
pub(super) struct Entry {
    pub(super) key: String,
    pub(super) etag: String,
    pub(super) stamp: Stamp,
}

/// The local buckets and their entries, `.clink/` included.
pub(super) type Snapshot = Vec<(String, Vec<Entry>)>;

#[derive(Default)]
pub(super) struct Peer {
    pub(super) queue: VecDeque<(u64, Op)>,
    pub(super) queued: usize,
    /// The sequence number of the last op enqueued, and of the last one the
    /// peer acknowledged.
    pub(super) seq: u64,
    pub(super) acked: u64,
    /// An anti-entropy pass to run, and the keys it found newer here.
    pub(super) snapshot: Option<Arc<Snapshot>>,
    pub(super) wanted: Vec<(String, String)>,
    /// The buckets the peer lacked in two passes in a row: created there
    /// when they still exist here.
    pub(super) create: Vec<String>,
    /// A pass is running, and when the last one ended (ms): the next starts
    /// an interval after, so a pass slower than the interval does not chain
    /// into the next one.
    pub(super) comparing: bool,
    pub(super) ended: u64,
    /// The queue overflowed: reconcile soon.
    pub(super) resync: bool,
    pub(super) failing: bool,
}

pub(super) struct State {
    pub(super) peers: Vec<Peer>,
    pub(super) stopping: bool,
}

pub(super) struct Shared {
    pub(super) state: Mutex<State>,
    pub(super) wake: Condvar,
}

impl Shared {
    pub(super) fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Stops the workers when the store goes.
pub(super) struct Stop(pub(super) Arc<Shared>);

impl Drop for Stop {
    fn drop(&mut self) {
        self.0.lock().stopping = true;
        self.0.wake.notify_all();
    }
}

/// Whether a failed forward is worth retrying (rather than dropped).
pub(super) fn retryable(error: &S3Error) -> bool {
    !error.is_client_error() || matches!(error.status, 403 | 408 | 429)
}

/// A peer's worker: sends the queued ops in order, then runs the
/// anti-entropy passes.
pub(super) fn work(shared: &Shared, index: usize, mut peer: Box<dyn ObjectStore + Send>) {
    // The buckets the peer lacked in the previous pass.
    let mut lacked = HashSet::new();
    let mut state = shared.lock();
    loop {
        if state.stopping {
            return;
        }
        if let Some((seq, op)) = state.peers[index].queue.front().cloned() {
            drop(state);
            let result = op.send(peer.as_mut());
            state = shared.lock();
            match result {
                Err(error) if retryable(&error) => {
                    if !std::mem::replace(&mut state.peers[index].failing, true) {
                        eprintln!("replication: peer {} missed a write: {error}", index + 1);
                    }
                    state = shared
                        .wake
                        .wait_timeout(state, RETRY)
                        .map_or_else(|poisoned| poisoned.into_inner().0, |(state, _)| state);
                    continue;
                }
                result => {
                    if let Err(error) = result {
                        eprintln!("replication: peer {} refused a write: {error}", index + 1);
                    }
                    let entry = &mut state.peers[index];
                    if entry.queue.front().is_some_and(|(front, _)| *front == seq) {
                        entry.queue.pop_front();
                        entry.queued = entry.queued.saturating_sub(op.size());
                    }
                    entry.acked = entry.acked.max(seq);
                    if std::mem::replace(&mut entry.failing, false) {
                        eprintln!("replication: peer {} is back", index + 1);
                    }
                    shared.wake.notify_all();
                }
            }
            continue;
        }
        if let Some(snapshot) = state.peers[index].snapshot.take() {
            state.peers[index].comparing = true;
            drop(state);
            let result = compare(peer.as_mut(), &snapshot, &lacked);
            state = shared.lock();
            state.peers[index].comparing = false;
            state.peers[index].ended = now_millis();
            match result {
                Ok(compared) => {
                    let entry = &mut state.peers[index];
                    entry.wanted.extend(compared.wanted);
                    entry.create.extend(compared.create);
                    lacked = compared.lacking;
                }
                Err(error) => {
                    eprintln!(
                        "replication: reconciling with peer {} failed: {error}",
                        index + 1
                    );
                }
            }
            continue;
        }
        state = shared
            .wake
            .wait(state)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
}

/// What an anti-entropy pass found on a peer.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Compared {
    /// The keys newer here.
    pub(super) wanted: Vec<(String, String)>,
    /// The buckets to create there (it lacked them in the previous pass too).
    pub(super) create: Vec<String>,
    /// The buckets it lacks.
    pub(super) lacking: HashSet<String>,
}

/// Compares `snapshot` with `peer`. A peer that lacks a bucket for the
/// first time may have just deleted it, and the delete reaches this node
/// within a pass, so only a second miss (`lacked`) creates it there.
pub(super) fn compare(
    peer: &mut dyn ObjectStore,
    snapshot: &Snapshot,
    lacked: &HashSet<String>,
) -> S3Result<Compared> {
    let theirs: HashSet<String> = peer
        .list_buckets()?
        .into_iter()
        .map(|info| info.name)
        .collect();
    let mut compared = Compared::default();
    let wanted = &mut compared.wanted;
    for (bucket, entries) in snapshot {
        if !theirs.contains(bucket) {
            compared.lacking.insert(bucket.clone());
            if lacked.contains(bucket) {
                compared.create.push(bucket.clone());
                wanted.extend(
                    entries
                        .iter()
                        .map(|entry| (bucket.clone(), entry.key.clone())),
                );
            }
            continue;
        }
        // A bucket deleted on either side since the listings waits for the next pass.
        match compare_bucket(peer, bucket, entries) {
            Ok(keys) => wanted.extend(keys.into_iter().map(|key| (bucket.clone(), key))),
            Err(error) if error.code == "NoSuchBucket" => {}
            Err(error) => return Err(error),
        }
    }
    Ok(compared)
}

/// The keys of `bucket` newer here than on `peer`.
pub(super) fn compare_bucket(
    peer: &mut dyn ObjectStore,
    bucket: &str,
    entries: &[Entry],
) -> S3Result<Vec<String>> {
    let listed: HashMap<String, String> = peer
        .list_objects(bucket, "")?
        .into_iter()
        .map(|info| (info.key, info.etag))
        .collect();
    let mut wanted = Vec::new();
    for entry in entries {
        let push = match listed.get(&entry.key) {
            None => true,
            Some(etag) if *etag == entry.etag => false,
            Some(_) => {
                let their = head_opt(peer, bucket, &entry.key)?;
                newer(&entry.stamp, their.as_ref().map(stamp_of).as_ref())
            }
        };
        if push {
            wanted.push(entry.key.clone());
        }
    }
    Ok(wanted)
}

pub(super) fn wait(shared: &Shared, targets: &[Option<u64>], required: usize) -> S3Result<()> {
    let deadline = web_time::Instant::now() + SYNC_TIMEOUT;
    let mut state = shared.lock();
    loop {
        let acked = targets
            .iter()
            .zip(&state.peers)
            .filter(|(target, peer)| target.is_none_or(|target| peer.acked >= target))
            .count();
        if acked >= required {
            return Ok(());
        }
        let now = web_time::Instant::now();
        if now >= deadline || state.stopping {
            return Err(S3Error::new(
                "SlowDown",
                503,
                &format!(
                    "Only {acked} of {required} peers acknowledged the write; it will be retried."
                ),
            ));
        }
        state = shared
            .wake
            .wait_timeout(state, deadline - now)
            .map_or_else(|poisoned| poisoned.into_inner().0, |(state, _)| state);
    }
}
