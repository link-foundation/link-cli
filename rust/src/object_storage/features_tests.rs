//! Tests of versioning, tags, configurations and lifecycle.

use super::super::tests::{catalog, Catalog};
use super::*;

const ENABLED: &str = "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>";
const SUSPENDED: &str =
    "<VersioningConfiguration><Status>Suspended</Status></VersioningConfiguration>";

fn store() -> (tempfile::TempDir, FeatureObjectStore<Catalog>) {
    let (dir, inner) = catalog();
    let mut store = FeatureObjectStore::new(inner);
    store.create_bucket("photos").unwrap();
    (dir, store)
}

fn set_versioning(store: &mut FeatureObjectStore<Catalog>, body: &str) {
    let canonical = parse_versioning(body).unwrap();
    write_config(
        store.inner(),
        "photos",
        "versioning",
        canonical.as_bytes(),
        "application/xml",
    )
    .unwrap();
}

fn put_text(store: &mut dyn ObjectStore, key: &str, text: &str) -> ObjectInfo {
    store
        .put_object(
            "photos",
            key,
            text.as_bytes(),
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap()
}

fn text(store: &mut dyn ObjectStore, key: &str) -> Option<String> {
    head_opt(store, "photos", key).unwrap()?;
    let (_, data) = store.read_object("photos", key, None).unwrap();
    Some(String::from_utf8(data).unwrap())
}

fn versions(store: &mut FeatureObjectStore<Catalog>, key: &str) -> Vec<Version> {
    list_versions(store.inner(), "photos", key, true).unwrap()
}

#[test]
fn keys_and_ids() {
    assert!(is_reserved(".clink/config/cors"));
    assert!(!is_reserved("clink/x"));
    assert_eq!(enc("a/b%c"), "a%2Fb%25c");
    let hidden = version_key("a/b%c", NULL);
    assert_eq!(hidden, ".clink/versions/a%2Fb%25c/null");
    assert_eq!(
        parse_version_key(&hidden),
        Some(("a/b%c".to_string(), NULL.to_string()))
    );
    assert_eq!(tombstone_key("a/b"), ".clink/tombstones/a%2Fb");
    let vid = new_vid(0x1234);
    assert!(valid_vid(&vid) && vid.starts_with("0000000000001234"));
    assert_eq!(vid_time(&vid), Some(0x1234));
    assert!(valid_vid(NULL));
    assert!(!valid_vid("nope"));
    assert!(parse_versioning("<VersioningConfiguration/>").is_err());
    assert!(parse_versioning(
        "<VersioningConfiguration><Status>Enabled</Status><MfaDelete>Enabled</MfaDelete></VersioningConfiguration>"
    )
    .is_err());
}

#[test]
fn versions_are_stamped_in_order() {
    // The stamp is process-wide: stay close to now for the other tests.
    let mut last = 0;
    for _ in 0..10 {
        let next = next_modified(None);
        assert!(next > last);
        last = next;
    }
    // After the entry it replaces, even one stamped ahead of the clock.
    let (_dir, mut store) = store();
    let mut meta = ObjectMeta::default();
    meta.set(MODIFIED, &(last + 3).to_string());
    let info = store
        .inner()
        .put_object("photos", "k", b"v", meta, &WriteCondition::Always)
        .unwrap();
    assert!(next_modified(Some(&info)) > last + 3);
}

#[test]
fn an_unversioned_bucket_keeps_one_copy() {
    let (_dir, mut store) = store();
    assert_eq!(
        versioning(store.inner(), "photos").unwrap(),
        Versioning::Unversioned
    );
    put_text(&mut store, "k", "one");
    put_text(&mut store, "k", "two");
    assert_eq!(text(&mut store, "k").unwrap(), "two");
    let all = versions(&mut store, "k");
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].vid, NULL);
    store.delete_object("photos", "k").unwrap();
    assert!(text(&mut store, "k").is_none());
    assert!(versions(&mut store, "k").is_empty());
}

#[test]
fn versioning_keeps_every_write_and_marks_deletes() {
    let (_dir, mut store) = store();
    put_text(&mut store, "k", "before");
    set_versioning(&mut store, ENABLED);
    assert_eq!(
        versioning(store.inner(), "photos").unwrap(),
        Versioning::Enabled
    );
    let first = put_text(&mut store, "k", "one");
    let second = put_text(&mut store, "k", "two");
    let first_vid = first.meta.get(VERSION_ID).unwrap().to_string();
    let second_vid = second.meta.get(VERSION_ID).unwrap().to_string();
    assert_ne!(first_vid, second_vid);
    let all = versions(&mut store, "k");
    let vids: Vec<&str> = all.iter().map(|version| version.vid.as_str()).collect();
    assert_eq!(vids, [second_vid.as_str(), first_vid.as_str(), NULL]);
    assert!(all[0].latest && !all[1].latest);
    // The listing of the store hides the versions.
    let keys: Vec<String> = store
        .list_objects("photos", "")
        .unwrap()
        .into_iter()
        .map(|info| info.key)
        .collect();
    assert_eq!(keys, ["k"]);
    // Old versions stay readable.
    let Resolved::Entry(hidden) = resolve(store.inner(), "photos", "k", &first_vid).unwrap() else {
        panic!("a version is an entry");
    };
    assert_eq!(text(store.inner(), &hidden).unwrap(), "one");
    assert_eq!(
        resolve(store.inner(), "photos", "k", NULL).unwrap(),
        Resolved::Entry(version_key("k", NULL))
    );
    assert_eq!(
        resolve(store.inner(), "photos", "k", &new_vid(1))
            .unwrap_err()
            .code,
        "NoSuchVersion"
    );

    // A delete puts a marker; deleting the marker brings the key back.
    let deleted = delete(store.inner(), "photos", "k", None).unwrap();
    assert!(deleted.marker);
    assert!(text(&mut store, "k").is_none());
    let marker = deleted.version_id.unwrap();
    assert!(matches!(
        resolve(store.inner(), "photos", "k", &marker).unwrap(),
        Resolved::Marker(_)
    ));
    assert!(
        delete(store.inner(), "photos", "k", Some(&marker))
            .unwrap()
            .marker
    );
    assert_eq!(text(&mut store, "k").unwrap(), "two");
    // Deleting the current version makes the previous one current.
    delete(store.inner(), "photos", "k", Some(&second_vid)).unwrap();
    assert_eq!(text(&mut store, "k").unwrap(), "one");
    assert_eq!(
        delete(store.inner(), "photos", "k", Some("bad"))
            .unwrap_err()
            .code,
        "InvalidArgument"
    );
    // A bucket with versions is not empty.
    assert_eq!(
        store.delete_bucket("photos").unwrap_err().code,
        "BucketNotEmpty"
    );
}

#[test]
fn suspended_versioning_overwrites_the_null_version() {
    let (_dir, mut store) = store();
    set_versioning(&mut store, ENABLED);
    let kept = put_text(&mut store, "k", "kept");
    set_versioning(&mut store, SUSPENDED);
    put_text(&mut store, "k", "one");
    put_text(&mut store, "k", "two");
    let all = versions(&mut store, "k");
    let vids: Vec<&str> = all.iter().map(|version| version.vid.as_str()).collect();
    assert_eq!(vids, [NULL, kept.meta.get(VERSION_ID).unwrap()]);
    assert_eq!(text(&mut store, "k").unwrap(), "two");
}

#[test]
fn copies_and_uploads_are_versioned() {
    let (_dir, mut store) = store();
    set_versioning(&mut store, ENABLED);
    put_text(&mut store, "source", "data");
    let copied = store
        .copy_object("photos", "source", "photos", "copy", ObjectMeta::default())
        .unwrap();
    assert!(copied.meta.get(VERSION_ID).is_some());
    assert_eq!(text(&mut store, "copy").unwrap(), "data");
    let upload = store
        .create_upload("photos", "big", ObjectMeta::default())
        .unwrap();
    let etag = store
        .upload_part("photos", "big", &upload, 1, b"part")
        .unwrap();
    let done = store
        .complete_upload("photos", "big", &upload, &[(1, etag)])
        .unwrap();
    let vid = done.meta.get(VERSION_ID).unwrap();
    assert_eq!(versions(&mut store, "big")[0].vid, vid);
}

#[test]
fn tags_follow_the_version() {
    let (_dir, mut store) = store();
    set_versioning(&mut store, ENABLED);
    let first = put_text(&mut store, "k", "one");
    let first_vid = first.meta.get(VERSION_ID).unwrap().to_string();
    put_text(&mut store, "k", "two");
    let tags: Tags = vec![("color".into(), "red".into())];
    set_tags(store.inner(), "photos", "k", Some(&first_vid), &tags).unwrap();
    assert_eq!(
        get_tags(store.inner(), "photos", "k", Some(&first_vid)).unwrap(),
        (tags.clone(), Some(first_vid))
    );
    // The current version keeps its own (no) tags.
    assert!(get_tags(store.inner(), "photos", "k", None)
        .unwrap()
        .0
        .is_empty());
    set_tags(store.inner(), "photos", "k", None, &tags).unwrap();
    assert_eq!(
        get_tags(store.inner(), "photos", "k", None).unwrap().0,
        tags
    );
    assert_eq!(text(&mut store, "k").unwrap(), "two");
}

#[test]
fn configurations_are_hidden_objects() {
    let (_dir, mut store) = store();
    assert!(read_config(store.inner(), "photos", "cors")
        .unwrap()
        .is_none());
    write_config(store.inner(), "photos", "cors", b"<x/>", "application/xml").unwrap();
    assert_eq!(
        read_config(store.inner(), "photos", "cors").unwrap(),
        Some(b"<x/>".to_vec())
    );
    assert!(store.list_objects("photos", "").unwrap().is_empty());
    assert_eq!(store.list_objects("photos", RESERVED).unwrap().len(), 1);
    delete_config(store.inner(), "photos", "cors").unwrap();
    delete_config(store.inner(), "photos", "cors").unwrap();
    assert!(read_config(store.inner(), "photos", "cors")
        .unwrap()
        .is_none());
    // Configurations go with their bucket.
    write_config(store.inner(), "photos", "cors", b"<x/>", "application/xml").unwrap();
    store.delete_bucket("photos").unwrap();
    assert!(store.head_bucket("photos").is_err());
}

#[test]
fn reserved_metadata_is_not_taken_from_requests() {
    let (_dir, mut store) = store();
    let mut meta = ObjectMeta::default();
    meta.set(VERSION_ID, "forged");
    meta.set(DELETE_MARKER, "true");
    meta.set("note", "kept");
    let info = store
        .put_object("photos", "k", b"v", meta, &WriteCondition::Always)
        .unwrap();
    assert_eq!(info.meta.get(VERSION_ID), None);
    assert_eq!(info.meta.get(DELETE_MARKER), None);
    assert_eq!(info.meta.get("note"), Some("kept"));
}

#[test]
fn lifecycle_expires_versions_and_uploads() {
    let (_dir, store) = store();
    let mut store = store.with_lifecycle(0, 1);
    set_versioning(&mut store, ENABLED);
    put_text(&mut store, "logs/a", "one");
    put_text(&mut store, "logs/a", "two");
    put_text(&mut store, "keep/b", "kept");
    store
        .create_upload("photos", "logs/upload", ObjectMeta::default())
        .unwrap();
    let rules = "<LifecycleConfiguration><Rule><ID>logs</ID><Status>Enabled</Status>\
        <Filter><Prefix>logs/</Prefix></Filter><Expiration><Days>1</Days></Expiration>\
        <NoncurrentVersionExpiration><NoncurrentDays>1</NoncurrentDays></NoncurrentVersionExpiration>\
        <AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload>\
        </Rule></LifecycleConfiguration>";
    write_config(
        store.inner(),
        "photos",
        "lifecycle",
        rules.as_bytes(),
        "application/xml",
    )
    .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    // Days of 1 ms: everything under logs/ is old enough.
    store.maintain().unwrap();
    assert!(text(&mut store, "logs/a").is_none());
    assert_eq!(text(&mut store, "keep/b").unwrap(), "kept");
    assert!(store.list_uploads("photos").unwrap().is_empty());
    let left = versions(&mut store, "logs/a");
    assert!(left[0].marker);
    assert_eq!(left.len(), 3);
    // The next run expires the versions the marker made noncurrent.
    std::thread::sleep(std::time::Duration::from_millis(20));
    store.maintain().unwrap();
    let left = versions(&mut store, "logs/a");
    assert_eq!(left.len(), 1);
    assert!(left[0].marker);
}
