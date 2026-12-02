//! Replication: synchronous quorums, asynchronous catch-up, repair and
//! fail-over, with local and remote replicas.

use std::cell::Cell;
use std::rc::Rc;

use super::super::replicated::Scope;
use super::network::{client, serve};
use super::*;

/// A store that can be switched off, as a node that went down.
struct Switch<S: ObjectStore> {
    inner: S,
    down: Rc<Cell<bool>>,
}

impl<S: ObjectStore> Switch<S> {
    fn gate(&self) -> S3Result<()> {
        if self.down.get() {
            Err(S3Error::unavailable("The node is down."))
        } else {
            Ok(())
        }
    }
}

impl<S: ObjectStore> ObjectStore for Switch<S> {
    fn list_buckets(&mut self) -> S3Result<Vec<BucketInfo>> {
        self.gate()?;
        self.inner.list_buckets()
    }
    fn create_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.gate()?;
        self.inner.create_bucket(bucket)
    }
    fn delete_bucket(&mut self, bucket: &str) -> S3Result<()> {
        self.gate()?;
        self.inner.delete_bucket(bucket)
    }
    fn head_bucket(&mut self, bucket: &str) -> S3Result<BucketInfo> {
        self.gate()?;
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
        self.gate()?;
        self.inner.put_object(bucket, key, data, meta, condition)
    }
    fn head_object(&mut self, bucket: &str, key: &str) -> S3Result<ObjectInfo> {
        self.gate()?;
        self.inner.head_object(bucket, key)
    }
    fn read_object(
        &mut self,
        bucket: &str,
        key: &str,
        range: Option<(u64, u64)>,
    ) -> S3Result<(ObjectInfo, Vec<u8>)> {
        self.gate()?;
        self.inner.read_object(bucket, key, range)
    }
    fn delete_object(&mut self, bucket: &str, key: &str) -> S3Result<()> {
        self.gate()?;
        self.inner.delete_object(bucket, key)
    }
    fn list_objects(&mut self, bucket: &str, prefix: &str) -> S3Result<Vec<ObjectInfo>> {
        self.gate()?;
        self.inner.list_objects(bucket, prefix)
    }
    fn create_upload(&mut self, bucket: &str, key: &str, meta: ObjectMeta) -> S3Result<String> {
        self.gate()?;
        self.inner.create_upload(bucket, key, meta)
    }
    fn upload_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
        data: &[u8],
    ) -> S3Result<String> {
        self.gate()?;
        self.inner.upload_part(bucket, key, upload_id, number, data)
    }
    fn list_parts(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<Vec<PartInfo>> {
        self.gate()?;
        self.inner.list_parts(bucket, key, upload_id)
    }
    fn read_part(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        number: u32,
    ) -> S3Result<Vec<u8>> {
        self.gate()?;
        self.inner.read_part(bucket, key, upload_id, number)
    }
    fn complete_upload(
        &mut self,
        bucket: &str,
        key: &str,
        upload_id: &str,
        parts: &[(u32, String)],
    ) -> S3Result<ObjectInfo> {
        self.gate()?;
        self.inner.complete_upload(bucket, key, upload_id, parts)
    }
    fn abort_upload(&mut self, bucket: &str, key: &str, upload_id: &str) -> S3Result<()> {
        self.gate()?;
        self.inner.abort_upload(bucket, key, upload_id)
    }
    fn list_uploads(&mut self, bucket: &str) -> S3Result<Vec<UploadInfo>> {
        self.gate()?;
        self.inner.list_uploads(bucket)
    }
    fn min_part_size(&self) -> u64 {
        self.inner.min_part_size()
    }
}

struct Cluster {
    _dirs: Vec<TempDir>,
    store: ReplicatedObjectStore<Switch<Catalog>>,
    primary_down: Rc<Cell<bool>>,
    replica_down: Vec<Rc<Cell<bool>>>,
}

fn cluster(replicas: usize, mode: Synchronization) -> Cluster {
    let mut dirs = Vec::new();
    let switch = |dirs: &mut Vec<TempDir>| {
        let (dir, store) = catalog();
        dirs.push(dir);
        let down = Rc::new(Cell::new(false));
        (
            Switch {
                inner: store,
                down: down.clone(),
            },
            down,
        )
    };
    let (primary, primary_down) = switch(&mut dirs);
    let mut stores: Vec<Box<dyn ObjectStore>> = Vec::new();
    let mut replica_down = Vec::new();
    for _ in 0..replicas {
        let (replica, down) = switch(&mut dirs);
        stores.push(Box::new(replica));
        replica_down.push(down);
    }
    Cluster {
        _dirs: dirs,
        store: ReplicatedObjectStore::new(primary, stores, mode),
        primary_down,
        replica_down,
    }
}

fn replica_keys(cluster: &mut Cluster, index: usize, bucket: &str) -> Vec<String> {
    match cluster.store.replicas()[index].list_objects(bucket, "") {
        Ok(objects) => objects.into_iter().map(|info| info.key).collect(),
        Err(_) => Vec::new(),
    }
}

#[test]
fn replication_conforms_in_both_modes() {
    for mode in [Synchronization::Sync { acks: 2 }, Synchronization::Async] {
        let mut cluster = cluster(2, mode);
        conformance(&mut cluster.store);
        assert_eq!(cluster.store.backlog(), 0);
    }
}

#[test]
fn synchronous_writes_reach_every_replica_in_the_request() {
    let mut cluster = cluster(2, Synchronization::Sync { acks: 2 });
    let store = &mut cluster.store;
    store.create_bucket("sync").unwrap();
    store
        .put_object(
            "sync",
            "a",
            b"one",
            meta("text/plain"),
            &WriteCondition::Always,
        )
        .unwrap();
    let id = store
        .create_upload("sync", "multi", ObjectMeta::default())
        .unwrap();
    let one = store.upload_part("sync", "multi", &id, 1, b"abc").unwrap();
    let two = store.upload_part("sync", "multi", &id, 2, b"de").unwrap();
    let done = store
        .complete_upload("sync", "multi", &id, &[(1, one), (2, two)])
        .unwrap();
    for index in 0..2 {
        assert_eq!(replica_keys(&mut cluster, index, "sync"), ["a", "multi"]);
        let replica = &mut cluster.store.replicas()[index];
        assert_eq!(
            replica.head_object("sync", "multi").unwrap().etag,
            done.etag
        );
        assert_eq!(replica.read_object("sync", "a", None).unwrap().1, b"one");
    }
    cluster.store.delete_object("sync", "a").unwrap();
    assert_eq!(replica_keys(&mut cluster, 1, "sync"), ["multi"]);
}

#[test]
fn a_write_without_its_quorum_is_undone_everywhere() {
    let mut cluster = cluster(2, Synchronization::Sync { acks: 2 });
    cluster.store.create_bucket("quorum").unwrap();
    cluster.replica_down[1].set(true);
    let error = cluster
        .store
        .put_object(
            "quorum",
            "lost",
            b"x",
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap_err();
    assert_eq!(error.status, 503);
    assert_eq!(
        cluster
            .store
            .primary()
            .inner
            .head_object("quorum", "lost")
            .unwrap_err()
            .code,
        "NoSuchKey"
    );
    assert!(replica_keys(&mut cluster, 0, "quorum").is_empty());
    cluster.replica_down[1].set(false);
    cluster.store.maintain().unwrap();
    assert_eq!(cluster.store.backlog(), 0);
    assert!(replica_keys(&mut cluster, 1, "quorum").is_empty());
}

#[test]
fn a_replica_that_was_down_catches_up() {
    let mut cluster = cluster(2, Synchronization::Sync { acks: 1 });
    cluster.store.create_bucket("late").unwrap();
    cluster.replica_down[1].set(true);
    cluster
        .store
        .put_object(
            "late",
            "a",
            b"1",
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap();
    assert_eq!(cluster.store.backlog(), 1);
    assert!(cluster.store.maintain().is_err() || cluster.store.backlog() == 1);
    cluster.replica_down[1].set(false);
    cluster.store.maintain().unwrap();
    assert_eq!(cluster.store.backlog(), 0);
    assert_eq!(replica_keys(&mut cluster, 1, "late"), ["a"]);
}

#[test]
fn asynchronous_writes_catch_up_in_maintenance_and_reads_fail_over() {
    let mut cluster = cluster(1, Synchronization::Async);
    cluster.store.create_bucket("async").unwrap();
    cluster
        .store
        .put_object(
            "async",
            "a",
            b"later",
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap();
    assert!(cluster.store.replicas()[0].head_bucket("async").is_err());
    assert_eq!(cluster.store.backlog(), 2);
    cluster.store.maintain().unwrap();
    assert_eq!(replica_keys(&mut cluster, 0, "async"), ["a"]);

    cluster.store.replicas()[0]
        .put_object(
            "async",
            "stray",
            b"?",
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap();
    cluster.store.reconcile().unwrap();
    assert_eq!(replica_keys(&mut cluster, 0, "async"), ["a"]);
    cluster.store.replicas()[0]
        .put_object(
            "async",
            "stray",
            b"?",
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap();
    cluster
        .store
        .repair(0, &Scope::Object("async".into(), "stray".into()))
        .unwrap();
    assert_eq!(replica_keys(&mut cluster, 0, "async"), ["a"]);

    cluster.primary_down.set(true);
    assert_eq!(
        cluster.store.read_object("async", "a", None).unwrap().1,
        b"later"
    );
    assert_eq!(cluster.store.list_objects("async", "").unwrap().len(), 1);
}

#[test]
fn replicas_can_be_remote_nodes() {
    let node = serve(true);
    let (_dir, primary) = catalog();
    let replica: Box<dyn ObjectStore> = Box::new(client(&node, true));
    let mut store =
        ReplicatedObjectStore::new(primary, vec![replica], Synchronization::Sync { acks: 1 });
    store.create_bucket("remote").unwrap();
    store
        .put_object(
            "remote",
            "k",
            b"over the wire",
            meta("text/plain"),
            &WriteCondition::Always,
        )
        .unwrap();
    let id = store
        .create_upload("remote", "m", ObjectMeta::default())
        .unwrap();
    let part = store.upload_part("remote", "m", &id, 1, b"single").unwrap();
    store
        .complete_upload("remote", "m", &id, &[(1, part)])
        .unwrap();
    let mut remote = client(&node, true);
    assert_eq!(
        remote.read_object("remote", "k", None).unwrap().1,
        b"over the wire"
    );
    assert_eq!(
        remote.read_object("remote", "m", None).unwrap().1,
        b"single"
    );
    assert_eq!(
        remote.head_object("remote", "k").unwrap().meta,
        meta("text/plain")
    );
}
