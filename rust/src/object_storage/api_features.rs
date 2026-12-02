//! The S3 operations of [`features`](super::features): bucket
//! configuration sub-resources, ACLs, object tagging, ListObjectVersions and
//! versioned deletes (`docs/case-studies/issue-216/features-spec.md`,
//! sections 2.1 to 2.3). The [`front`](super::front) calls them with the
//! store below the [`FeatureObjectStore`](super::FeatureObjectStore).

use super::cors::parse_cors;
use super::descriptor::percent_encode;
use super::features::{
    self, delete_config, is_reserved, list_versions, malformed, modified_of, parse_versioning,
    read_config, write_config, Deleted, Version, NULL,
};
use super::http::{Request, Response};
use super::lifecycle::parse_lifecycle;
use super::policy::{access_denied, parse_policy, MAX_POLICY};
use super::tags::{parse_tagging, tagging_xml};
use super::time::iso8601;
use super::xml::{parse, Writer, DECLARATION};
use super::{ObjectStore, S3Error, S3Result};

pub const OWNER: &str = "clink";
const MAX_KEYS: usize = 1000;
const XML: &str = "application/xml";

/// The bucket configuration sub-resources kept under `.clink/config/`.
pub const CONFIGS: [&str; 5] = ["versioning", "policy", "cors", "lifecycle", "tagging"];

/// Sub-resources that stay `501 NotImplemented`, besides those the API
/// already refuses.
pub const UNSUPPORTED: [&str; 6] = [
    "accelerate",
    "requestPayment",
    "analytics",
    "metrics",
    "inventory",
    "intelligent-tiering",
];

pub fn method_not_allowed() -> S3Error {
    S3Error::new(
        "MethodNotAllowed",
        405,
        "The specified method is not allowed against this resource.",
    )
}

fn body_text(request: &Request) -> S3Result<&str> {
    std::str::from_utf8(&request.body).map_err(|_| malformed())
}

fn missing(name: &str) -> S3Error {
    let (code, what) = match name {
        "policy" => ("NoSuchBucketPolicy", "The bucket policy does not exist"),
        "cors" => (
            "NoSuchCORSConfiguration",
            "The CORS configuration does not exist",
        ),
        "lifecycle" => (
            "NoSuchLifecycleConfiguration",
            "The lifecycle configuration does not exist",
        ),
        _ => ("NoSuchTagSet", "The TagSet does not exist"),
    };
    S3Error::new(code, 404, what)
}

/// GET, PUT and DELETE of a bucket configuration `name` (one of
/// [`CONFIGS`]).
pub fn bucket_config(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    name: &str,
) -> S3Result<Response> {
    if name == "policy" && request.client.anonymous {
        return Err(access_denied());
    }
    store.head_bucket(bucket)?;
    match request.method.as_str() {
        "GET" => {
            let stored = read_config(store, bucket, name)?;
            if name == "versioning" {
                let body = match stored {
                    Some(data) => format!("{DECLARATION}{}", String::from_utf8_lossy(&data)),
                    None => Writer::new("VersioningConfiguration").finish(),
                };
                return Ok(Response::xml(200, body));
            }
            let data = stored.ok_or_else(|| missing(name))?;
            let content_type = if name == "policy" {
                "application/json"
            } else {
                XML
            };
            Ok(Response::new(200)
                .with_header("Content-Type", content_type)
                .with_body(data))
        }
        "PUT" => {
            let (data, content_type) = match name {
                "versioning" => (parse_versioning(body_text(request)?)?.into_bytes(), XML),
                "policy" => {
                    if request.body.len() > MAX_POLICY {
                        return Err(S3Error::new(
                            "MalformedPolicy",
                            400,
                            "Policies must be no more than 20 KB in size.",
                        ));
                    }
                    parse_policy(&request.body, bucket)?;
                    (request.body.clone(), "application/json")
                }
                "cors" => {
                    parse_cors(body_text(request)?)?;
                    (request.body.clone(), XML)
                }
                "lifecycle" => {
                    parse_lifecycle(body_text(request)?)?;
                    (request.body.clone(), XML)
                }
                _ => {
                    parse_tagging(body_text(request)?, 50)?;
                    (request.body.clone(), XML)
                }
            };
            write_config(store, bucket, name, &data, content_type)?;
            Ok(Response::new(200))
        }
        "DELETE" if name == "versioning" => Err(method_not_allowed()),
        "DELETE" => {
            delete_config(store, bucket, name)?;
            Ok(Response::new(204))
        }
        _ => Err(method_not_allowed()),
    }
}

fn acl_xml() -> String {
    let mut xml = Writer::new("AccessControlPolicy");
    xml.start("Owner")
        .leaf("ID", OWNER)
        .leaf("DisplayName", OWNER)
        .end();
    xml.start("AccessControlList").start("Grant");
    xml.raw(
        "<Grantee xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" \
         xsi:type=\"CanonicalUser\">",
    );
    xml.leaf("ID", OWNER).leaf("DisplayName", OWNER);
    xml.raw("</Grantee>");
    xml.leaf("Permission", "FULL_CONTROL");
    xml.finish()
}

/// GET and PUT `?acl` of a bucket (`key` empty) or object: the owner holds
/// `FULL_CONTROL` and nothing else can be granted (Object Ownership
/// `BucketOwnerEnforced`).
pub fn acl(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
) -> S3Result<Response> {
    if key.is_empty() {
        store.head_bucket(bucket)?;
    } else if let Some(vid) = request.query_value("versionId") {
        features::resolve(store, bucket, key, vid)?;
    } else {
        store.head_object(bucket, key)?;
    }
    match request.method.as_str() {
        "GET" => Ok(Response::xml(200, acl_xml())),
        "PUT" => {
            let canned = request.header("x-amz-acl");
            let allowed = matches!(canned, None | Some("private" | "bucket-owner-full-control"));
            if !allowed || !request.body.is_empty() {
                return Err(S3Error::new(
                    "AccessControlListNotSupported",
                    400,
                    "The bucket does not allow ACLs",
                ));
            }
            Ok(Response::new(200))
        }
        _ => Err(method_not_allowed()),
    }
}

fn with_version(response: Response, vid: Option<String>) -> Response {
    match vid {
        Some(vid) => response.with_header("x-amz-version-id", vid),
        None => response,
    }
}

/// GetObjectTagging, PutObjectTagging and DeleteObjectTagging.
pub fn object_tagging(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
) -> S3Result<Response> {
    let version = request.query_value("versionId");
    match request.method.as_str() {
        "GET" => {
            let (tags, vid) = features::get_tags(store, bucket, key, version)?;
            Ok(with_version(Response::xml(200, tagging_xml(&tags)), vid))
        }
        "PUT" => {
            let tags = parse_tagging(body_text(request)?, 10)?;
            let vid = features::set_tags(store, bucket, key, version, &tags)?;
            Ok(with_version(Response::new(200), vid))
        }
        "DELETE" => {
            let vid = features::set_tags(store, bucket, key, version, &Vec::new())?;
            Ok(with_version(Response::new(204), vid))
        }
        _ => Err(method_not_allowed()),
    }
}

fn deleted_headers(response: Response, deleted: &Deleted) -> Response {
    let mut response = with_version(response, deleted.version_id.clone());
    if deleted.marker {
        response = response.with_header("x-amz-delete-marker", "true");
    }
    response
}

/// DeleteObject, with or without `versionId`.
pub fn delete_object(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
) -> S3Result<Response> {
    let deleted = features::delete(store, bucket, key, request.query_value("versionId"))?;
    Ok(deleted_headers(Response::new(204), &deleted))
}

/// DeleteObjects with `VersionId`s; `allowed` checks the policy and the
/// reserved prefix of one key.
pub fn delete_objects(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    allowed: &dyn Fn(&str, Option<&str>) -> S3Result<()>,
) -> S3Result<Response> {
    let root = parse(body_text(request)?)?;
    let quiet = root
        .text_of("Quiet")
        .is_some_and(|quiet| quiet.trim() == "true");
    let objects: Vec<(String, Option<String>)> = root
        .all("Object")
        .filter_map(|object| {
            let key = object.text_of("Key")?.to_string();
            let version = object
                .text_of("VersionId")
                .map(|vid| vid.trim().to_string());
            Some((key, version))
        })
        .collect();
    if objects.len() > MAX_KEYS {
        return Err(S3Error::new(
            "MalformedXML",
            400,
            "At most 1000 keys can be deleted at once.",
        ));
    }
    store.head_bucket(bucket)?;
    let mut xml = Writer::new("DeleteResult");
    for (key, version) in objects {
        let result = allowed(&key, version.as_deref())
            .and_then(|()| features::delete(store, bucket, &key, version.as_deref()));
        match result {
            Ok(_) if quiet => {}
            Ok(deleted) => {
                xml.start("Deleted").leaf("Key", &key);
                if let Some(vid) = &version {
                    xml.leaf("VersionId", vid);
                }
                if deleted.marker {
                    xml.leaf("DeleteMarker", "true");
                    if let Some(vid) = &deleted.version_id {
                        xml.leaf("DeleteMarkerVersionId", vid);
                    }
                }
                xml.end();
            }
            Err(error) => {
                xml.start("Error").leaf("Key", &key);
                if let Some(vid) = &version {
                    xml.leaf("VersionId", vid);
                }
                xml.leaf("Code", &error.code)
                    .leaf("Message", &error.message)
                    .end();
            }
        }
    }
    Ok(Response::xml(200, xml.finish()))
}

fn quoted(etag: &str) -> String {
    format!("\"{etag}\"")
}

/// The versions under a reserved prefix: every entry once, as `null`.
fn reserved_versions(
    store: &mut dyn ObjectStore,
    bucket: &str,
    prefix: &str,
) -> S3Result<Vec<Version>> {
    Ok(store
        .list_objects(bucket, prefix)?
        .into_iter()
        .map(|info| Version {
            key: info.key.clone(),
            vid: NULL.into(),
            modified: modified_of(&info),
            marker: false,
            info,
            latest: true,
        })
        .collect())
}

enum Entry {
    Version(Version),
    Prefix(String),
}

/// ListObjectVersions (`GET ?versions`).
pub fn list_object_versions(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
) -> S3Result<Response> {
    let prefix = request.query_value("prefix").unwrap_or("");
    let delimiter = request.query_value("delimiter").unwrap_or("");
    let key_marker = request.query_value("key-marker").unwrap_or("");
    let vid_marker = request.query_value("version-id-marker").unwrap_or("");
    let url = request.query_value("encoding-type") == Some("url");
    let encode = |text: &str| {
        if url {
            percent_encode(text, true)
        } else {
            text.to_string()
        }
    };
    let max = match request.query_value("max-keys") {
        None => MAX_KEYS,
        Some(value) => value
            .parse::<usize>()
            .map_err(|_| {
                S3Error::invalid_argument(
                    "Provided max-keys not an integer or within integer range",
                )
            })?
            .min(MAX_KEYS),
    };
    store.head_bucket(bucket)?;
    let versions = if is_reserved(prefix) {
        reserved_versions(store, bucket, prefix)?
    } else {
        list_versions(store, bucket, prefix, false)?
    };
    let mut passed = key_marker.is_empty();
    let mut entries: Vec<Entry> = Vec::new();
    let mut truncated = false;
    for version in versions {
        if !passed {
            if version.key.as_str() < key_marker
                || (version.key == key_marker && vid_marker.is_empty())
            {
                continue;
            }
            if version.key == key_marker {
                if version.vid == vid_marker {
                    passed = true;
                }
                continue;
            }
            passed = true;
        }
        let common = (!delimiter.is_empty())
            .then(|| version.key[prefix.len()..].find(delimiter))
            .flatten()
            .map(|at| version.key[..prefix.len() + at + delimiter.len()].to_string());
        if let Some(common) = &common {
            if key_marker.starts_with(common.as_str()) && key_marker.ends_with(delimiter) {
                continue;
            }
            if matches!(entries.last(), Some(Entry::Prefix(last)) if last == common) {
                continue;
            }
        }
        if entries.len() >= max {
            truncated = true;
            break;
        }
        entries.push(match common {
            Some(common) => Entry::Prefix(common),
            None => Entry::Version(version),
        });
    }
    let mut xml = Writer::new("ListVersionsResult");
    xml.leaf("Name", bucket)
        .leaf("Prefix", encode(prefix))
        .leaf("KeyMarker", encode(key_marker))
        .leaf("VersionIdMarker", vid_marker)
        .leaf("MaxKeys", max.to_string());
    if !delimiter.is_empty() {
        xml.leaf("Delimiter", encode(delimiter));
    }
    xml.leaf("IsTruncated", truncated.to_string());
    if truncated {
        match entries.last() {
            Some(Entry::Version(last)) => {
                xml.leaf("NextKeyMarker", encode(&last.key))
                    .leaf("NextVersionIdMarker", &last.vid);
            }
            Some(Entry::Prefix(last)) => {
                xml.leaf("NextKeyMarker", encode(last));
            }
            None => {}
        }
    }
    if url {
        xml.leaf("EncodingType", "url");
    }
    for entry in &entries {
        let Entry::Version(version) = entry else {
            continue;
        };
        xml.start(if version.marker {
            "DeleteMarker"
        } else {
            "Version"
        });
        xml.leaf("Key", encode(&version.key))
            .leaf("VersionId", &version.vid)
            .leaf("IsLatest", version.latest.to_string())
            .leaf("LastModified", iso8601(modified_of(&version.info)));
        if !version.marker {
            xml.leaf("ETag", quoted(&version.info.etag))
                .leaf("Size", version.info.size.to_string())
                .leaf("StorageClass", "STANDARD");
        }
        xml.start("Owner")
            .leaf("ID", OWNER)
            .leaf("DisplayName", OWNER)
            .end();
        xml.end();
    }
    for entry in &entries {
        if let Entry::Prefix(prefix) = entry {
            xml.start("CommonPrefixes")
                .leaf("Prefix", encode(prefix))
                .end();
        }
    }
    Ok(Response::xml(200, xml.finish()))
}
