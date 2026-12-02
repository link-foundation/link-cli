//! Tests of the active-active replication.

use std::collections::HashSet;
use std::time::Instant;

use tempfile::TempDir;

use super::super::features::config_key;
use super::super::tests::{catalog, Catalog};
use super::*;

/// Another node as a peer sees it: a store behind a lock, taking every
/// request as a replicated one, that can be switched off.
#[derive(Clone)]
struct Remote {
    store: Arc<Mutex<Catalog>>,
    down: Arc<Mutex<bool>>,
}

impl Remote {
    fn new() -> (TempDir, Self) {
        let (dir, store) = catalog();
        let remote = Self {
            store: Arc::new(Mutex::new(store)),
            down: Arc::new(Mutex::new(false)),
        };
        (dir, remote)
    }

    fn with<T>(&self, call: impl FnOnce(&mut Catalog) -> S3Result<T>) -> S3Result<T> {
        if *self.down.lock().unwrap() {
            return Err(S3Error::unavailable("The node is down."));
        }
        call(&mut self.store.lock().unwrap())
    }

    fn set_down(&self, down: bool) {
        *self.down.lock().unwrap() = down;
    }

    fn get(&self, bucket: &str, key: &str) -> Option<ObjectInfo> {
        head_opt(&mut *self.store.lock().unwrap(), bucket, key).unwrap()
    }

    fn buckets(&self) -> Vec<String> {
        let mut store = self.store.lock().unwrap();
        store
            .list_buckets()
            .unwrap()
            .into_iter()
            .map(|info| info.name)
            .collect()
    }
}

impl ObjectStore for Remote {
    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>> {
        self.with(|store| store.list_buckets())
    }
    fn create_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.with(|store| store.create_bucket(bucket))
    }
    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.with(|store| store.delete_bucket(bucket))
    }
    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo> {
        self.with(|store| store.head_bucket(bucket))
    }
    fn put_object(
        &mut self,
        bucket: &str,
        key: &str,
        data: &[u8],
        meta: ObjectMeta,
        condition: &WriteCondition,
    ) -> S3Result<ObjectInfo> {
        self.with(|store| store.put_object(bucket, key, data, meta, condition))
    }
    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo> {
        self.with(|store| store.head_object(bucket, key))
    }
    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)> {
        self.with(|store| store.read_object(bucket, key, range))
    }
    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()> {
        self.with(|store| store.delete_object(bucket, key))
    }
    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>> {
        self.with(|store| store.list_objects(bucket, prefix))
    }
    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String> {
        self.with(|store| store.create_upload(bucket, key, meta))
    }
    fn upload_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
        data: &[u8],
    ) -> S3Result<String> {
        self.with(|store| store.upload_part(bucket, key, upload_id, number, data))
    }
    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>> {
        self.with(|store| store.list_parts(bucket, key, upload_id))
    }
    fn read_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
    ) -> S3Result<Vec<u8>> {
        self.with(|store| store.read_part(bucket, key, upload_id, number))
    }
    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo> {
        self.with(|store| store.complete_upload(bucket, key, upload_id, parts))
    }
    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()> {
        self.with(|store| store.abort_upload(bucket, key, upload_id))
    }
    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>> {
        self.with(|store| store.list_uploads(bucket))
    }
    fn min_part_size(&self) -> u64 {
        3
    }
}

type Node = MultiPrimaryObjectStore<Catalog>;

/// Node `id` over a fresh catalog with `remote` as its only peer.
fn node(id: &str, remote: &Remote, mode: Synchronization) -> (TempDir, Node) {
    let (dir, store) = catalog();
    let peers: Vec<Box<dyn ObjectStore + Send>> = vec![Box::new(remote.clone())];
    (dir, MultiPrimaryObjectStore::new(store, peers, id, mode))
}

fn put(store: &mut dyn ObjectStore, bucket: &str, key: &str, data: &[u8], meta: ObjectMeta) {
    store
        .put_object(bucket, key, data, meta, &WriteCondition::Always)
        .unwrap();
}

/// Metadata stamped `(modified, origin)`, as a replicated write carries.
fn stamped(modified: u64, origin: &str) -> ObjectMeta {
    let mut meta = ObjectMeta::default();
    meta.set(MODIFIED, &modified.to_string());
    meta.set(ORIGIN, origin);
    meta
}

fn read(store: &mut dyn ObjectStore, bucket: &str, key: &str) -> Option<Vec<u8>> {
    match store.read_object(bucket, key, None) {
        Ok((_, data)) => Some(data),
        Err(error) if error.code == "NoSuchKey" => None,
        Err(error) => panic!("{error}"),
    }
}

/// Waits until the workers sent their queues and ran their passes.
fn settle(store: &Node) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let idle = {
            let state = store.shared.lock();
            state
                .peers
                .iter()
                .all(|peer| peer.queue.is_empty() && peer.snapshot.is_none() && !peer.comparing)
        };
        if idle {
            return;
        }
        assert!(Instant::now() < deadline, "the workers did not settle");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// One anti-entropy pass: list, compare, push.
fn pass(store: &mut Node) {
    store.reconcile().unwrap();
    settle(store);
    store.push_wanted();
    settle(store);
}

#[test]
fn newer_compares_time_then_origin() {
    assert!(newer(&(5, "a".into()), None));
    assert!(newer(&(6, "a".into()), Some(&(5, "z".into()))));
    assert!(newer(&(5, "b".into()), Some(&(5, "a".into()))));
    assert!(!newer(&(5, "a".into()), Some(&(5, "a".into()))));
    assert!(!newer(&(4, "z".into()), Some(&(5, "a".into()))));
}

#[test]
fn writes_are_stamped_and_forwarded() {
    let (_peer_dir, remote) = Remote::new();
    let (_dir, mut store) = node("a", &remote, Synchronization::Async);
    assert_eq!(store.node_id(), "a");
    store.create_bucket("photos").unwrap();
    put(
        &mut store,
        "photos",
        "cat.txt",
        b"meow",
        ObjectMeta::default(),
    );
    let info = store.head_object("photos", "cat.txt").unwrap();
    assert_eq!(info.meta.get(ORIGIN), Some("a"));
    let modified: u64 = info.meta.get(MODIFIED).unwrap().parse().unwrap();
    assert!(modified > 0);
    settle(&store);
    assert_eq!(store.backlog(), 0);
    let theirs = remote.get("photos", "cat.txt").unwrap();
    assert_eq!(theirs.etag, info.etag);
    assert_eq!(stamp_of(&theirs), stamp_of(&info));

    // A rewrite is stamped after the last one, even within a millisecond.
    put(&mut store, "photos", "cat.txt", b"purr", stamped(1, "z"));
    let again = store.head_object("photos", "cat.txt").unwrap();
    assert!(stamp_of(&again).0 > modified);
    assert_eq!(again.meta.get(ORIGIN), Some("a"));

    // A delete leaves a tombstone, forwarded as any write.
    store.delete_object("photos", "cat.txt").unwrap();
    assert!(read(&mut store, "photos", "cat.txt").is_none());
    let grave = tombstone_key("cat.txt");
    let tombstone = store.head_object("photos", &grave).unwrap();
    assert!(stamp_of(&tombstone).0 > stamp_of(&again).0);
    settle(&store);
    assert!(remote.get("photos", &grave).is_some());
    // Deleting an absent key succeeds and leaves nothing.
    store.delete_object("photos", "absent").unwrap();
    assert!(store
        .head_object("photos", &tombstone_key("absent"))
        .is_err());
    // A new write takes the place of the tombstone.
    put(
        &mut store,
        "photos",
        "cat.txt",
        b"back",
        ObjectMeta::default(),
    );
    assert!(store.head_object("photos", &grave).is_err());
}

#[test]
fn replicated_writes_keep_the_newest_stamp() {
    let (_peer_dir, remote) = Remote::new();
    let (_dir, mut store) = node("a", &remote, Synchronization::Async);
    store.replicated(true);
    store.create_bucket("photos").unwrap();
    put(&mut store, "photos", "k", b"one", stamped(100, "b"));
    // An older or equal write loses, and answers as if it was taken.
    put(&mut store, "photos", "k", b"old", stamped(50, "c"));
    put(&mut store, "photos", "k", b"same", stamped(100, "b"));
    assert_eq!(read(&mut store, "photos", "k").unwrap(), b"one");
    // At the same time, the greater origin wins.
    put(&mut store, "photos", "k", b"two", stamped(100, "c"));
    assert_eq!(read(&mut store, "photos", "k").unwrap(), b"two");
    // A newer tombstone deletes the key, and an older write cannot bring it back.
    let grave = tombstone_key("k");
    let mut meta = stamped(200, "b");
    meta.set(KEY, "k");
    put(&mut store, "photos", &grave, b"", meta);
    assert!(read(&mut store, "photos", "k").is_none());
    put(&mut store, "photos", "k", b"late", stamped(150, "c"));
    assert!(read(&mut store, "photos", "k").is_none());
    // A write after the tombstone wins and clears it.
    put(&mut store, "photos", "k", b"three", stamped(300, "c"));
    assert_eq!(read(&mut store, "photos", "k").unwrap(), b"three");
    assert!(store.head_object("photos", &grave).is_err());
    // Replicated writes are not forwarded again.
    store.replicated(false);
    settle(&store);
    assert!(remote.buckets().is_empty());
}

#[test]
fn sync_writes_wait_for_acknowledgements() {
    let (_peer_dir, remote) = Remote::new();
    let (_dir, mut store) = node("a", &remote, Synchronization::Sync { acks: 1 });
    store.create_bucket("photos").unwrap();
    (store.completion().expect("a write waits"))().unwrap();
    put(&mut store, "photos", "k", b"v", ObjectMeta::default());
    (store.completion().expect("a write waits"))().unwrap();
    assert!(remote.get("photos", "k").is_some());
    // A read enqueues nothing, so there is nothing to wait for.
    store.head_object("photos", "k").unwrap();
    assert!(store.completion().is_none());
}

#[test]
fn a_peer_that_was_down_gets_the_queued_writes() {
    let (_peer_dir, remote) = Remote::new();
    let (_dir, mut store) = node("a", &remote, Synchronization::Async);
    remote.set_down(true);
    store.create_bucket("photos").unwrap();
    put(&mut store, "photos", "k", b"v", ObjectMeta::default());
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(store.backlog(), 2);
    remote.set_down(false);
    settle(&store);
    assert_eq!(store.backlog(), 0);
    assert!(remote.get("photos", "k").is_some());
}

#[test]
fn reconcile_creates_a_bucket_the_peer_lacked_twice() {
    let (_peer_dir, remote) = Remote::new();
    let (_dir, mut store) = node("a", &remote, Synchronization::Async);
    // Written below the replication, as a write the peer missed.
    store.local().create_bucket("photos").unwrap();
    put(store.local(), "photos", "k", b"v", stamped(10, "a"));
    // The first miss may be a delete on its way here: nothing is created.
    pass(&mut store);
    assert!(remote.buckets().is_empty());
    pass(&mut store);
    assert_eq!(remote.buckets(), ["photos"]);
    assert_eq!(remote.get("photos", "k").unwrap().etag, md5_hex(b"v"));

    // A bucket deleted here before the push is not created there.
    store.local().create_bucket("gone").unwrap();
    pass(&mut store);
    store.reconcile().unwrap();
    settle(&store);
    store.local().delete_bucket("gone").unwrap();
    store.push_wanted();
    settle(&store);
    assert_eq!(remote.buckets(), ["photos"]);
}

#[test]
fn reconcile_pushes_newer_entries_only() {
    let (_peer_dir, remote) = Remote::new();
    let (_dir, mut store) = node("a", &remote, Synchronization::Async);
    for target in [store.local() as &mut dyn ObjectStore, &mut remote.clone()] {
        target.create_bucket("photos").unwrap();
    }
    put(store.local(), "photos", "ours", b"new", stamped(20, "a"));
    put(
        &mut remote.clone(),
        "photos",
        "ours",
        b"old",
        stamped(10, "b"),
    );
    put(store.local(), "photos", "theirs", b"old", stamped(10, "a"));
    put(
        &mut remote.clone(),
        "photos",
        "theirs",
        b"new",
        stamped(20, "b"),
    );
    put(store.local(), "photos", "missing", b"x", stamped(10, "a"));
    pass(&mut store);
    let etag = |key: &str| remote.get("photos", key).map(|info| info.etag);
    assert_eq!(etag("ours"), Some(md5_hex(b"new")));
    assert_eq!(etag("theirs"), Some(md5_hex(b"new")));
    assert_eq!(etag("missing"), Some(md5_hex(b"x")));
    // The configurations under `.clink/` go too.
    put(
        store.local(),
        "photos",
        &config_key("versioning"),
        b"Enabled",
        stamped(30, "a"),
    );
    pass(&mut store);
    assert!(remote.get("photos", &config_key("versioning")).is_some());
}

#[test]
fn compare_skips_buckets_deleted_on_the_way() {
    let (_peer_dir, remote) = Remote::new();
    let entry = |key: &str| Entry {
        key: key.into(),
        etag: md5_hex(b"v"),
        stamp: (10, "a".into()),
    };
    let snapshot: Snapshot = vec![
        ("absent".into(), vec![entry("k")]),
        (
            "photos".into(),
            vec![entry("k"), entry(".clink/versions/k")],
        ),
    ];
    let mut peer = remote.clone();
    peer.create_bucket("photos").unwrap();
    put(&mut peer, "photos", "k", b"v", stamped(10, "a"));
    let first = worker::compare(&mut peer, &snapshot, &HashSet::new()).unwrap();
    assert!(first.create.is_empty());
    assert_eq!(first.lacking, HashSet::from(["absent".to_string()]));
    assert_eq!(
        first.wanted,
        [("photos".into(), ".clink/versions/k".to_string())]
    );
    let second = worker::compare(&mut peer, &snapshot, &first.lacking).unwrap();
    assert_eq!(second.create, ["absent"]);
    assert!(second.wanted.contains(&("absent".into(), "k".into())));
    // A peer that is down fails the pass, which keeps the last misses.
    remote.set_down(true);
    assert_eq!(
        worker::compare(&mut peer, &snapshot, &first.lacking)
            .unwrap_err()
            .status,
        503
    );
}

#[test]
fn tombstones_expire_and_go_with_their_bucket() {
    let (_peer_dir, remote) = Remote::new();
    let (_dir, store) = node("a", &remote, Synchronization::Async);
    let mut store = store.with_timing(0, 60_000);
    store.create_bucket("photos").unwrap();
    put(&mut store, "photos", "k", b"v", ObjectMeta::default());
    store.delete_object("photos", "k").unwrap();
    let grave = tombstone_key("k");
    assert!(store.head_object("photos", &grave).is_ok());
    store.maintain().unwrap();
    assert!(store.head_object("photos", &grave).is_err());
    // A bucket holding only tombstones can be deleted.
    put(&mut store, "photos", "j", b"v", ObjectMeta::default());
    store.delete_object("photos", "j").unwrap();
    store.delete_bucket("photos").unwrap();
    assert!(store.head_bucket("photos").is_err());
}

#[test]
fn a_late_push_does_not_bring_back_a_bucket_deleted_on_the_peer() {
    let (_peer_dir, remote) = Remote::new();
    let (_dir, mut store) = node("a", &remote, Synchronization::Async);
    store.create_bucket("photos").unwrap();
    put(&mut store, "photos", "k", b"v", ObjectMeta::default());
    settle(&store);
    // The peer deletes the key and the bucket before a push from a stale
    // listing reaches it.
    remote
        .with(|peer| {
            peer.delete_object("photos", "k")?;
            peer.delete_bucket("photos")
        })
        .unwrap();
    store.forward_entry("photos", "k", None, false).unwrap();
    settle(&store);
    assert!(remote.buckets().is_empty());
}

#[test]
fn deleting_a_bucket_aborts_the_uploads_peers_began() {
    let (_peer_dir, remote) = Remote::new();
    let (_dir, mut store) = node("a", &remote, Synchronization::Async);
    store.replicated(true);
    store.create_bucket("photos").unwrap();
    // A peer's push of a multipart object, in flight.
    let id = store
        .create_upload("photos", "big", stamped(10, "b"))
        .unwrap();
    store.upload_part("photos", "big", &id, 1, b"part").unwrap();
    // Replication in flight is not a client's upload, and does not keep
    // the bucket.
    assert!(store.list_uploads("photos").unwrap().is_empty());
    assert_eq!(store.local().list_uploads("photos").unwrap().len(), 1);
    store.delete_bucket("photos").unwrap();
    assert!(store.head_bucket("photos").is_err());
    // Its next part is refused, so its sender drops it.
    assert!(store.upload_part("photos", "big", &id, 2, b"part").is_err());

    // A client's upload keeps the bucket.
    store.replicated(false);
    store.create_bucket("docs").unwrap();
    let id = store
        .create_upload("docs", "big", ObjectMeta::default())
        .unwrap();
    assert_eq!(store.list_uploads("docs").unwrap()[0].upload_id, id);
    let error = store.delete_bucket("docs").unwrap_err();
    assert_eq!(error.code, "BucketNotEmpty");
}
