//! Tests across the object storage: one conformance run for every store,
//! the REST API without a network, the server and client over TCP (signed,
//! presigned and `aws-chunked` requests) and replication.

use tempfile::TempDir;

use super::digest::md5_hex;
use super::*;
use crate::link_storage::LinkStorage;

mod api;
mod network;
mod replication;
#[cfg(not(target_arch = "wasm32"))]
mod tls;

pub(super) type Catalog = LinksObjectStore<LinkStorage, MemoryBlobStore>;

/// A catalog over a links database in a temporary directory.
pub(super) fn catalog() -> (TempDir, Catalog) {
    let dir = tempfile::tempdir().unwrap();
    let links = LinkStorage::new(dir.path().join("s3.links").to_str().unwrap(), false).unwrap();
    let store = LinksObjectStore::new(links, MemoryBlobStore::new()).with_min_part_size(3);
    (dir, store)
}

pub(super) fn meta(content_type: &str) -> ObjectMeta {
    ObjectMeta {
        content_type: Some(content_type.into()),
        user: vec![("owner".into(), "deep".into())],
        headers: vec![("cache-control".into(), "no-cache".into())],
    }
}

/// What every [`ObjectStore`] must do, whatever it is built of.
pub(super) fn conformance(store: &mut dyn ObjectStore) {
    assert!(store.list_buckets().unwrap().is_empty());
    assert_eq!(store.create_bucket("Bad_Name").unwrap_err().status, 400);
    store.create_bucket("photos").unwrap();
    assert_eq!(store.create_bucket("photos").unwrap_err().status, 409);
    assert_eq!(store.head_bucket("photos").unwrap().name, "photos");
    assert_eq!(
        store.head_bucket("absent").unwrap_err().code,
        "NoSuchBucket"
    );

    let info = store
        .put_object(
            "photos",
            "cats/tom.txt",
            b"meow",
            meta("text/plain"),
            &WriteCondition::IfAbsent,
        )
        .unwrap();
    assert_eq!(info.etag, md5_hex(b"meow"));
    let again = store.put_object(
        "photos",
        "cats/tom.txt",
        b"x",
        ObjectMeta::default(),
        &WriteCondition::IfAbsent,
    );
    assert_eq!(again.unwrap_err().status, 412);
    let wrong = WriteCondition::IfMatch("\"0000\"".into());
    assert_eq!(
        store
            .put_object(
                "photos",
                "cats/tom.txt",
                b"x",
                ObjectMeta::default(),
                &wrong
            )
            .unwrap_err()
            .status,
        412
    );
    let missing = WriteCondition::IfMatch(info.etag.clone());
    assert_eq!(
        store
            .put_object("photos", "dogs/rex", b"x", ObjectMeta::default(), &missing)
            .unwrap_err()
            .code,
        "NoSuchKey"
    );
    store
        .put_object(
            "photos",
            "cats/tom.txt",
            b"meow meow",
            meta("text/plain"),
            &WriteCondition::IfMatch(info.etag),
        )
        .unwrap();
    store
        .put_object(
            "photos",
            "dogs/rex",
            b"woof",
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap();
    store
        .put_object(
            "photos",
            "empty",
            b"",
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap();

    let (head, data) = store.read_object("photos", "cats/tom.txt", None).unwrap();
    assert_eq!(data, b"meow meow");
    assert_eq!(head.meta, meta("text/plain"));
    assert_eq!(
        store
            .read_object("photos", "cats/tom.txt", Some((5, 9)))
            .unwrap()
            .1,
        b"meow"
    );
    assert_eq!(store.read_object("photos", "empty", None).unwrap().1, b"");
    assert_eq!(
        store.head_object("photos", "nope").unwrap_err().code,
        "NoSuchKey"
    );
    let keys = |store: &mut dyn ObjectStore, prefix: &str| -> Vec<String> {
        store
            .list_objects("photos", prefix)
            .unwrap()
            .into_iter()
            .map(|info| info.key)
            .collect()
    };
    assert_eq!(keys(store, ""), ["cats/tom.txt", "dogs/rex", "empty"]);
    assert_eq!(keys(store, "cats/"), ["cats/tom.txt"]);

    let id = store
        .create_upload("photos", "video", meta("video/mp4"))
        .unwrap();
    let first = store
        .upload_part("photos", "video", &id, 1, b"abc")
        .unwrap();
    store.upload_part("photos", "video", &id, 2, b"zz").unwrap();
    let second = store.upload_part("photos", "video", &id, 2, b"de").unwrap();
    assert_eq!(store.list_parts("photos", "video", &id).unwrap().len(), 2);
    assert_eq!(store.list_uploads("photos").unwrap()[0].upload_id, id);
    assert_eq!(
        store
            .upload_part("photos", "video", "nope", 1, b"x")
            .unwrap_err()
            .code,
        "NoSuchUpload"
    );
    let order = store.complete_upload(
        "photos",
        "video",
        &id,
        &[(2, second.clone()), (1, first.clone())],
    );
    assert_eq!(order.unwrap_err().code, "InvalidPartOrder");
    let bad = store.complete_upload("photos", "video", &id, &[(1, "beef".into())]);
    assert_eq!(bad.unwrap_err().code, "InvalidPart");
    let small = store.complete_upload(
        "photos",
        "video",
        &id,
        &[(1, first.clone()), (3, "x".into())],
    );
    assert_eq!(small.unwrap_err().code, "InvalidPart");
    let short = store.complete_upload(
        "photos",
        "video",
        &id,
        &[(2, second.clone()), (3, "x".into())],
    );
    assert_eq!(short.unwrap_err().code, "EntityTooSmall");
    let done = store
        .complete_upload(
            "photos",
            "video",
            &id,
            &[(1, first.clone()), (2, second.clone())],
        )
        .unwrap();
    assert_eq!(done.etag, multipart_etag(&[first, second]).unwrap());
    assert_eq!(done.size, 5);
    assert_eq!(
        store
            .read_object("photos", "video", Some((2, 4)))
            .unwrap()
            .1,
        b"cd"
    );
    let (video, _) = store.read_object("photos", "video", None).unwrap();
    assert_eq!(video.meta.content_type.as_deref(), Some("video/mp4"));
    assert!(store.list_uploads("photos").unwrap().is_empty());

    let tiny = store
        .create_upload("photos", "tiny", ObjectMeta::default())
        .unwrap();
    let a = store.upload_part("photos", "tiny", &tiny, 1, b"a").unwrap();
    let b = store.upload_part("photos", "tiny", &tiny, 2, b"b").unwrap();
    assert_eq!(
        store
            .complete_upload("photos", "tiny", &tiny, &[(1, a), (2, b)])
            .unwrap_err()
            .code,
        "EntityTooSmall"
    );
    assert_eq!(
        store.delete_bucket("photos").unwrap_err().code,
        "BucketNotEmpty"
    );
    store.abort_upload("photos", "tiny", &tiny).unwrap();
    assert_eq!(
        store
            .abort_upload("photos", "tiny", &tiny)
            .unwrap_err()
            .code,
        "NoSuchUpload"
    );

    for key in keys(store, "") {
        store.delete_object("photos", &key).unwrap();
    }
    store.delete_object("photos", "never-was").unwrap();
    store.delete_bucket("photos").unwrap();
    assert!(store.list_buckets().unwrap().is_empty());
    store.maintain().unwrap();
}

#[test]
fn the_links_catalog_conforms() {
    let (_dir, mut store) = catalog();
    conformance(&mut store);
    assert_eq!(store.collect_garbage().unwrap(), 0);
    assert!(store.blobs().list().unwrap().is_empty());
}

#[test]
fn the_links_catalog_with_a_directory_of_files_conforms_and_persists() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("s3.links");
    let open = || {
        let links = LinkStorage::new(database.to_str().unwrap(), false).unwrap();
        let blobs = DirectoryBlobStore::open(dir.path().join("objects")).unwrap();
        LinksObjectStore::new(links, blobs).with_min_part_size(3)
    };
    let mut store = open();
    conformance(&mut store);
    store.create_bucket("kept").unwrap();
    store
        .put_object(
            "kept",
            "a",
            b"persisted",
            meta("text/plain"),
            &WriteCondition::Always,
        )
        .unwrap();
    store.links().save().unwrap();
    drop(store);
    let mut store = open();
    assert_eq!(
        store.read_object("kept", "a", None).unwrap().1,
        b"persisted"
    );
}

#[cfg(feature = "lfs")]
#[test]
fn the_lfs_volume_conforms() {
    let mut store = LfsObjectStore::in_memory(16 << 20)
        .unwrap()
        .with_min_part_size(3);
    conformance(&mut store);
}

#[cfg(feature = "lfs")]
#[test]
fn the_links_catalog_over_lfs_blobs_conforms() {
    let (_dir, links) = {
        let dir = tempfile::tempdir().unwrap();
        let links = LinkStorage::new(dir.path().join("s3.links").to_str().unwrap(), false).unwrap();
        (dir, links)
    };
    let blobs = LfsBlobStore::in_memory(16 << 20).unwrap();
    let mut store = LinksObjectStore::new(links, blobs).with_min_part_size(3);
    conformance(&mut store);
}
