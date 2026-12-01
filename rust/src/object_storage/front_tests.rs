//! Tests of the client-facing features of the API, without a network.

use super::super::features::FeatureObjectStore;
use super::super::http::parse_query;
use super::super::tests::{catalog, Catalog};
use super::*;

type Store = FeatureObjectStore<Catalog>;

fn store() -> (tempfile::TempDir, Store) {
    let (dir, inner) = catalog();
    let mut store = FeatureObjectStore::new(inner);
    store.create_bucket("photos").unwrap();
    (dir, store)
}

fn request(method: &str, target: &str, headers: &[(&str, &str)], body: &[u8]) -> Request {
    let (raw_path, raw_query) = target.split_once('?').unwrap_or((target, ""));
    Request {
        method: method.into(),
        raw_path: raw_path.into(),
        raw_query: raw_query.into(),
        query: parse_query(raw_query).unwrap(),
        headers: headers
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect(),
        body: body.to_vec(),
        keep_alive: true,
        ..Request::default()
    }
}

fn call(store: &mut Store, method: &str, target: &str, headers: &[(&str, &str)]) -> Response {
    send(store, request(method, target, headers, b""))
}

fn put(store: &mut Store, target: &str, headers: &[(&str, &str)], body: &[u8]) -> Response {
    send(store, request("PUT", target, headers, body))
}

fn send(store: &mut Store, request: Request) -> Response {
    handle(store, &ApiSettings::default(), request)
}

fn anonymous(method: &str, target: &str) -> Request {
    let mut request = request(method, target, &[], b"");
    request.client.anonymous = true;
    request
}

fn text(response: &Response) -> String {
    String::from_utf8_lossy(&response.body).into_owned()
}

#[test]
fn replicated_requests_reach_the_store_below_the_features() {
    let (_dir, mut store) = store();
    let headers = [
        (REPLICATED, "1"),
        ("x-amz-meta-clink-modified", "42"),
        ("x-amz-meta-clink-origin", "b"),
    ];
    // A peer may write reserved keys and metadata.
    assert_eq!(
        put(&mut store, "/photos/.clink/config/x", &headers, b"x").status,
        200
    );
    assert_eq!(put(&mut store, "/photos/k", &headers, b"v").status, 200);
    let info = store.head_object("photos", "k").unwrap();
    assert_eq!(info.meta.get(features::MODIFIED), Some("42"));
    assert_eq!(info.meta.get(features::ORIGIN), Some("b"));
    // Not an anonymous one.
    let mut request = request("PUT", "/photos/j", &[(REPLICATED, "1")], b"v");
    request.client.anonymous = true;
    assert_eq!(send(&mut store, request).status, 403);
    assert!(store.head_object("photos", "j").is_err());
}

#[test]
fn reserved_keys_and_metadata_stay_internal() {
    let (_dir, mut store) = store();
    let response = put(&mut store, "/photos/.clink/config/policy", &[], b"{}");
    assert_eq!(response.status, 400);
    assert!(text(&response).contains("reserved"));
    assert_eq!(
        call(&mut store, "DELETE", "/photos/.clink/config/policy", &[]).status,
        400
    );
    let headers = [
        ("x-amz-meta-clink-modified", "1"),
        ("x-amz-meta-clink-version-id", "forged"),
        ("x-amz-meta-note", "kept"),
        ("x-amz-tagging", "color=red&size=big"),
    ];
    assert_eq!(put(&mut store, "/photos/k", &headers, b"v").status, 200);
    let head = call(&mut store, "HEAD", "/photos/k", &[]);
    assert_eq!(head.header("x-amz-meta-note"), Some("kept"));
    assert_eq!(head.header("x-amz-tagging-count"), Some("2"));
    assert_eq!(head.header("x-amz-version-id"), None);
    assert!(head
        .headers
        .iter()
        .all(|(name, _)| !name.to_ascii_lowercase().starts_with("x-amz-meta-clink-")));
    let tagging = text(&call(&mut store, "GET", "/photos/k?tagging", &[]));
    assert!(tagging.contains("<Key>color</Key>") && tagging.contains("<Value>big</Value>"));
    // Listings hide the reserved keys.
    write_config(&mut store, "versioning-test");
    let listing = text(&call(&mut store, "GET", "/photos?list-type=2", &[]));
    assert!(listing.contains("<Key>k</Key>") && !listing.contains(".clink/"));
}

fn write_config(store: &mut Store, name: &str) {
    features::write_config(store.inner(), "photos", name, b"x", "text/plain").unwrap();
}

#[test]
fn versioning_over_the_api() {
    let (_dir, mut store) = store();
    let body = b"<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>";
    assert_eq!(put(&mut store, "/photos?versioning", &[], body).status, 200);
    assert!(text(&call(&mut store, "GET", "/photos?versioning", &[])).contains("Enabled"));
    let first = put(&mut store, "/photos/k", &[], b"one");
    let vid = first.header("x-amz-version-id").unwrap().to_string();
    put(&mut store, "/photos/k", &[], b"two");
    let old = call(
        &mut store,
        "GET",
        &format!("/photos/k?versionId={vid}"),
        &[],
    );
    assert_eq!(old.body, b"one");
    assert_eq!(old.header("x-amz-version-id"), Some(vid.as_str()));
    let deleted = call(&mut store, "DELETE", "/photos/k", &[]);
    assert_eq!(deleted.status, 204);
    assert_eq!(deleted.header("x-amz-delete-marker"), Some("true"));
    let gone = call(&mut store, "GET", "/photos/k", &[]);
    assert_eq!(gone.status, 404);
    assert_eq!(gone.header("x-amz-delete-marker"), Some("true"));
    let versions = text(&call(&mut store, "GET", "/photos?versions", &[]));
    assert_eq!(versions.matches("<Version>").count(), 2);
    assert_eq!(versions.matches("<DeleteMarker>").count(), 1);
    assert_eq!(
        call(&mut store, "DELETE", "/photos", &[]).status,
        409,
        "versions keep the bucket"
    );
}

#[test]
fn anonymous_requests_follow_the_bucket_policy() {
    let (_dir, mut store) = store();
    put(&mut store, "/photos/public/cat", &[], b"meow");
    put(&mut store, "/photos/private/dog", &[], b"woof");
    assert_eq!(send(&mut store, anonymous("GET", "/")).status, 403);
    assert_eq!(
        send(&mut store, anonymous("GET", "/photos/public/cat")).status,
        403
    );
    let policy = br#"{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":"*",
        "Action":"s3:GetObject","Resource":"arn:aws:s3:::photos/public/*"}]}"#;
    assert_eq!(put(&mut store, "/photos?policy", &[], policy).status, 200);
    assert!(text(&call(&mut store, "GET", "/photos?policy", &[])).contains("public/*"));
    let read = send(&mut store, anonymous("GET", "/photos/public/cat"));
    assert_eq!((read.status, read.body.as_slice()), (200, &b"meow"[..]));
    assert_eq!(
        send(&mut store, anonymous("GET", "/photos/private/dog")).status,
        403
    );
    assert_eq!(
        send(&mut store, anonymous("PUT", "/photos/public/x")).status,
        403
    );
    assert_eq!(send(&mut store, anonymous("GET", "/")).status, 403);
    // A malformed policy is refused, and a Deny binds the owner too.
    assert_eq!(put(&mut store, "/photos?policy", &[], b"{").status, 400);
    let deny = br#"{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Principal":"*",
        "Action":"s3:DeleteObject","Resource":"arn:aws:s3:::photos/*"}]}"#;
    assert_eq!(put(&mut store, "/photos?policy", &[], deny).status, 200);
    assert_eq!(
        call(&mut store, "DELETE", "/photos/public/cat", &[]).status,
        403
    );
    assert_eq!(
        call(&mut store, "DELETE", "/photos?policy", &[]).status,
        204
    );
    assert_eq!(
        call(&mut store, "DELETE", "/photos/public/cat", &[]).status,
        204
    );
}

#[test]
fn cors_preflights_and_responses() {
    let (_dir, mut store) = store();
    let preflight = [
        ("origin", "https://app.example.com"),
        ("access-control-request-method", "PUT"),
    ];
    assert_eq!(
        call(&mut store, "OPTIONS", "/photos/k", &preflight).status,
        403
    );
    assert_eq!(call(&mut store, "OPTIONS", "/photos/k", &[]).status, 400);
    let cors = b"<CORSConfiguration><CORSRule><AllowedOrigin>https://*.example.com</AllowedOrigin>\
        <AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod>\
        <ExposeHeader>ETag</ExposeHeader></CORSRule></CORSConfiguration>";
    assert_eq!(put(&mut store, "/photos?cors", &[], cors).status, 200);
    let allowed = call(&mut store, "OPTIONS", "/photos/k", &preflight);
    assert_eq!(allowed.status, 200);
    assert_eq!(
        allowed.header("access-control-allow-origin"),
        Some("https://app.example.com")
    );
    let other = [
        ("origin", "https://evil.test"),
        ("access-control-request-method", "PUT"),
    ];
    assert_eq!(call(&mut store, "OPTIONS", "/photos/k", &other).status, 403);
    let origin = [("origin", "https://app.example.com")];
    let actual = put(&mut store, "/photos/k", &origin, b"v");
    assert_eq!(actual.status, 200);
    assert!(actual.header("access-control-allow-origin").is_some());
    assert!(call(
        &mut store,
        "GET",
        "/photos/k",
        &[("origin", "https://evil.test")]
    )
    .header("access-control-allow-origin")
    .is_none());
    assert_eq!(call(&mut store, "DELETE", "/photos?cors", &[]).status, 204);
    assert_eq!(
        call(&mut store, "OPTIONS", "/photos/k", &preflight).status,
        403
    );
}
