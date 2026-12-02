//! Tests of the LFS stores: remounts, crashes, multipart and a full volume.

use super::*;

fn meta() -> ObjectMeta {
    ObjectMeta {
        content_type: Some("text/plain".into()),
        user: vec![("color".into(), "blue".into())],
        headers: Vec::new(),
    }
}

#[test]
fn objects_survive_a_remount_and_a_crash_keeps_the_last_commit() {
    let mut store = LfsObjectStore::in_memory(8 << 20).unwrap();
    store.create_bucket("photos").unwrap();
    let info = store
        .put_object(
            "photos",
            "cats/a.txt",
            b"hello",
            meta(),
            &WriteCondition::Always,
        )
        .unwrap();
    assert_eq!(info.etag, md5_hex(b"hello"));
    store
        .put_object(
            "photos",
            "cats/a.txt",
            b"hello, world",
            meta(),
            &WriteCondition::Always,
        )
        .unwrap();
    let (_, data) = store
        .read_object("photos", "cats/a.txt", Some((7, 12)))
        .unwrap();
    assert_eq!(data, b"world");
    let device = store.close().unwrap();

    let mut store = LfsObjectStore::open(device).unwrap();
    let (info, data) = store.read_object("photos", "cats/a.txt", None).unwrap();
    assert_eq!(data, b"hello, world");
    assert_eq!(info.meta, meta());
    assert_eq!(store.list_objects("photos", "cats/").unwrap().len(), 1);
    assert_eq!(store.list_buckets().unwrap()[0].name, "photos");

    // Uncommitted links changes vanish with a crash; requests are whole.
    let fs = store.fs_mut().unwrap();
    fs.create_point().unwrap();
    let device = store.crash().unwrap();
    let mut store = LfsObjectStore::open(device).unwrap();
    assert_eq!(store.head_object("photos", "cats/a.txt").unwrap().size, 12);
}

#[test]
fn multipart_uploads_join_parts_into_one_file() {
    let mut store = LfsObjectStore::in_memory(8 << 20)
        .unwrap()
        .with_min_part_size(3);
    store.create_bucket("data").unwrap();
    let id = store.create_upload("data", "big", meta()).unwrap();
    let first = store.upload_part("data", "big", &id, 1, b"abc").unwrap();
    let second = store.upload_part("data", "big", &id, 2, b"de").unwrap();
    assert_eq!(store.read_part("data", "big", &id, 2).unwrap(), b"de");
    assert_eq!(store.list_uploads("data").unwrap().len(), 1);
    assert!(store.upload_part("data", "big", &id, 0, b"x").is_err());
    assert!(store.delete_bucket("data").is_err());
    let device = store.close().unwrap();
    let mut store = LfsObjectStore::open(device).unwrap().with_min_part_size(3);
    assert_eq!(store.list_parts("data", "big", &id).unwrap().len(), 2);
    let info = store
        .complete_upload("data", "big", &id, &[(1, first), (2, second)])
        .unwrap();
    assert!(info.etag.ends_with("-2"));
    assert_eq!(store.read_object("data", "big", None).unwrap().1, b"abcde");
    assert!(store.list_uploads("data").unwrap().is_empty());
    let other = store.create_upload("data", "gone", meta()).unwrap();
    store.abort_upload("data", "gone", &other).unwrap();
    assert!(store.list_parts("data", "gone", &other).is_err());
    store.delete_object("data", "big").unwrap();
    store.delete_bucket("data").unwrap();
    assert!(store.list_buckets().unwrap().is_empty());
}

#[test]
fn a_full_volume_fails_the_request_and_keeps_the_store() {
    let mut store = LfsObjectStore::in_memory(1 << 20).unwrap();
    store.create_bucket("tiny").unwrap();
    let error = store
        .put_object(
            "tiny",
            "huge",
            &vec![7; 4 << 20],
            meta(),
            &WriteCondition::Always,
        )
        .unwrap_err();
    assert_eq!(error.status, 507);
    assert!(store.head_object("tiny", "huge").is_err());
    store
        .put_object("tiny", "small", b"ok", meta(), &WriteCondition::IfAbsent)
        .unwrap();
    assert_eq!(store.read_object("tiny", "small", None).unwrap().1, b"ok");
}

#[test]
fn blob_store_on_a_volume_is_content_addressed() {
    let mut blobs = LfsBlobStore::in_memory(4 << 20).unwrap();
    let id = blobs.put(b"bytes").unwrap();
    assert_eq!(blobs.put(b"bytes").unwrap(), id);
    assert!(blobs.contains(&id).unwrap());
    assert_eq!(blobs.get(&id, Some((1, 3))).unwrap(), b"yt");
    assert_eq!(blobs.list().unwrap(), vec![id.clone()]);
    let device = blobs.close().unwrap();
    let mut blobs = LfsBlobStore::open(device).unwrap();
    blobs.delete(&id).unwrap();
    blobs.delete(&id).unwrap();
    assert!(!blobs.contains(&id).unwrap());
    assert!(blobs.get("zz", None).is_err());
}
