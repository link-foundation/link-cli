use super::*;

fn info(key: &str) -> ObjectInfo {
    ObjectInfo {
        key: key.into(),
        size: 1,
        etag: "e".into(),
        last_modified: 0,
        meta: ObjectMeta::default(),
        parts: Vec::new(),
    }
}

#[test]
fn ranges_follow_rfc_9110() {
    assert_eq!(parse_range("bytes=0-9", 100).unwrap(), Some((0, 10)));
    assert_eq!(parse_range("bytes=90-", 100).unwrap(), Some((90, 100)));
    assert_eq!(parse_range("bytes=-10", 100).unwrap(), Some((90, 100)));
    assert_eq!(parse_range("bytes=50-500", 100).unwrap(), Some((50, 100)));
    assert_eq!(parse_range("bytes=0-1,4-5", 100).unwrap(), None);
    assert_eq!(parse_range("bytes=100-", 100).unwrap_err().status, 416);
}

#[test]
fn pages_roll_up_common_prefixes() {
    let objects: Vec<_> = ["a/1", "a/2", "b", "c/1", "d"]
        .iter()
        .map(|key| info(key))
        .collect();
    let first = page(objects.clone(), "", "/", "", 2);
    assert_eq!(first.prefixes, ["a/"]);
    assert_eq!(first.contents.len(), 1);
    assert!(first.truncated);
    assert_eq!(first.last.as_deref(), Some("b"));
    let second = page(objects.clone(), "", "/", "a/", 10);
    assert_eq!(
        second
            .contents
            .iter()
            .map(|o| o.key.as_str())
            .collect::<Vec<_>>(),
        ["b", "d"]
    );
    assert_eq!(second.prefixes, ["c/"]);
    assert!(!second.truncated);
}

#[test]
fn addresses_path_and_virtual_host_style() {
    let settings = ApiSettings {
        domain: Some("s3.local".into()),
        ..ApiSettings::default()
    };
    let mut request = Request {
        raw_path: "/photos/a%20b/c".into(),
        ..Request::default()
    };
    assert_eq!(
        address(&request, &settings).unwrap(),
        ("photos".into(), "a b/c".into())
    );
    request
        .headers
        .push(("host".into(), "photos.s3.local:9000".into()));
    request.raw_path = "/a%20b".into();
    assert_eq!(
        address(&request, &settings).unwrap(),
        ("photos".into(), "a b".into())
    );
}
