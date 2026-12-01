//! The client-facing part of the S3 API (`docs/case-studies/issue-216/features-spec.md`,
//! sections 1.2, 2 and 4): replicated requests, reserved keys and metadata,
//! the bucket policy, CORS, and the operations of
//! [`api_features`](super::api_features) in front of [`api`](super::api).

use super::api::{self, address, error_response, ApiSettings};
use super::api_features::{self as ops, method_not_allowed, CONFIGS, UNSUPPORTED};
use super::cors::{actual_headers, forbidden, parse_cors, preflight};
use super::descriptor::{percent_decode, percent_encode};
use super::features::{self, is_reserved, list_versions, read_config, Resolved, Versioning, NULL};
use super::http::{Request, Response};
use super::policy::{
    access_denied, authorize, checks_of, parse_policy, resource_of, Check, Context, Statement,
};
use super::tags::{encode_tags, parse_tag_header, tags_of, Tags};
use super::time::rfc1123;
use super::{ObjectStore, S3Error, S3Result};

/// The header that marks a request from another node.
pub const REPLICATED: &str = "x-clink-replicated";
const META: &str = "x-amz-meta-clink-";
const TAGGING_META: &str = "x-amz-meta-clink-tagging";

/// The store below the features, if any.
pub fn inner(store: &mut dyn ObjectStore) -> &mut dyn ObjectStore {
    if store.raw().is_some() {
        store.raw().unwrap()
    } else {
        store
    }
}

fn reserved() -> S3Error {
    S3Error::invalid_argument("Keys starting with .clink/ are reserved.")
}

/// Executes one request: the features, then [`api::handle`].
pub fn handle(store: &mut dyn ObjectStore, settings: &ApiSettings, request: Request) -> Response {
    let resource = request.raw_path.clone();
    if request.header(REPLICATED) == Some("1") {
        if request.client.anonymous {
            return error_response(&access_denied(), &resource, "");
        }
        store.replicated(true);
        let response = api::handle(inner(store), settings, &request);
        store.replicated(false);
        return response;
    }
    let (bucket, key) = match address(&request, settings) {
        Ok(address) => address,
        Err(error) => return error_response(&error, &resource, ""),
    };
    if request.method == "OPTIONS" {
        return match options(inner(store), &request, &bucket) {
            Ok(response) => response,
            Err(error) => error_response(&error, &resource, ""),
        };
    }
    let mut request = request;
    request.headers.retain(|(name, _)| !name.starts_with(META));
    let mut response = match route(store, settings, &mut request, &bucket, &key) {
        Ok(response) => response,
        Err(error) => error_response(&error, &resource, ""),
    };
    finish(store, &request, &bucket, &key, &mut response);
    response
}

/// A CORS preflight.
fn options(store: &mut dyn ObjectStore, request: &Request, bucket: &str) -> S3Result<Response> {
    let (Some(origin), Some(method)) = (
        request.header("origin"),
        request.header("access-control-request-method"),
    ) else {
        return Err(S3Error::new(
            "BadRequest",
            400,
            "Insufficient information. Origin request header needed.",
        ));
    };
    if bucket.is_empty() {
        return Err(forbidden());
    }
    store.head_bucket(bucket)?;
    let Some(config) = read_config(store, bucket, "cors")? else {
        return Err(forbidden());
    };
    let rules = parse_cors(&String::from_utf8_lossy(&config))?;
    let headers = preflight(
        &rules,
        origin,
        method,
        request.header("access-control-request-headers"),
    )?;
    let mut response = Response::new(200);
    response.headers = headers;
    Ok(response)
}

fn context_of(request: &Request) -> Context {
    Context {
        anonymous: request.client.anonymous,
        access_key: request.client.access_key.clone(),
        secure: request.client.secure,
        source_ip: request.client.address.map(|ip| ip.to_string()),
    }
}

fn statements_of(store: &mut dyn ObjectStore, bucket: &str) -> Option<Vec<Statement>> {
    let data = read_config(store, bucket, "policy").ok().flatten()?;
    parse_policy(&data, bucket).ok()
}

/// The bucket, key and version id of `x-amz-copy-source`.
fn copy_source(request: &Request) -> S3Result<Option<(String, String, Option<String>)>> {
    let Some(source) = request.header("x-amz-copy-source") else {
        return Ok(None);
    };
    let (path, version) = match source.split_once("?versionId=") {
        Some((path, vid)) => (path, Some(percent_decode(vid, false)?)),
        None => (source, None),
    };
    let path = percent_decode(path, false)?;
    let path = path.strip_prefix('/').unwrap_or(&path);
    Ok(path
        .split_once('/')
        .map(|(bucket, key)| (bucket.to_string(), key.to_string(), version)))
}

fn is_write(request: &Request) -> bool {
    matches!(request.method.as_str(), "PUT" | "POST" | "DELETE")
}

fn route(
    store: &mut dyn ObjectStore,
    settings: &ApiSettings,
    request: &mut Request,
    bucket: &str,
    key: &str,
) -> S3Result<Response> {
    let anonymous = request.client.anonymous;
    if bucket.is_empty() {
        if anonymous {
            return Err(access_denied());
        }
        return Ok(api::handle(store, settings, request));
    }
    if is_reserved(key) && is_write(request) {
        return Err(reserved());
    }
    let source = if key.is_empty() || request.method != "PUT" {
        None
    } else {
        copy_source(request)?
    };
    let context = context_of(request);
    let bulk_delete = key.is_empty() && request.method == "POST" && request.has_query("delete");
    let checks = checks_of(
        request,
        bucket,
        key,
        source.as_ref().map(|(b, k, _)| (b.as_str(), k.as_str())),
    );
    if anonymous && checks.is_empty() && !bulk_delete {
        return Err(access_denied());
    }
    if anonymous && key.is_empty() && request.method == "PUT" && request.query.is_empty() {
        return Err(access_denied());
    }
    let statements = if request.has_query("policy") && key.is_empty() {
        None
    } else {
        statements_of(inner(store), bucket)
    };
    for check in &checks {
        authorize(statements.as_deref(), check, &context)?;
    }
    if key.is_empty() {
        return bucket_route(store, settings, request, bucket, statements, &context);
    }
    let raw = inner(store);
    if request.query_value("uploadId").is_none() {
        if request.has_query("tagging") {
            return ops::object_tagging(raw, request, bucket, key);
        }
        if request.has_query("acl") {
            return ops::acl(raw, request, bucket, key);
        }
        if request.method == "DELETE" {
            return ops::delete_object(raw, request, bucket, key);
        }
    }
    match request.method.as_str() {
        "GET" | "HEAD" if request.query_value("versionId").is_some() => {
            let vid = request.query_value("versionId").unwrap_or("").to_string();
            match features::resolve(raw, bucket, key, &vid)? {
                Resolved::Marker(modified) => {
                    return Ok(error_response(&method_not_allowed(), &request.raw_path, "")
                        .with_header("x-amz-delete-marker", "true")
                        .with_header("x-amz-version-id", vid)
                        .with_header("Last-Modified", rfc1123(modified)));
                }
                Resolved::Entry(physical) => {
                    request.raw_path = physical_path(request, settings, bucket, &physical);
                }
            }
            Ok(api::handle(raw, settings, request))
        }
        "PUT" if source.is_some() && request.query_value("uploadId").is_none() => copy(
            store,
            settings,
            request,
            bucket,
            key,
            source.unwrap_or_default(),
        ),
        "PUT" if request.query_value("uploadId").is_none() => {
            inject_tags(request)?;
            Ok(api::handle(store, settings, request))
        }
        "POST" if request.has_query("uploads") => {
            inject_tags(request)?;
            Ok(api::handle(store, settings, request))
        }
        _ => Ok(api::handle(store, settings, request)),
    }
}

fn physical_path(request: &Request, settings: &ApiSettings, bucket: &str, key: &str) -> String {
    if api::virtual_host_bucket(request, settings).is_some() {
        format!("/{}", percent_encode(key, true))
    } else {
        format!("/{bucket}/{}", percent_encode(key, true))
    }
}

fn header_tags(request: &Request) -> S3Result<Tags> {
    request
        .header("x-amz-tagging")
        .map_or(Ok(Vec::new()), parse_tag_header)
}

fn set_tag_meta(request: &mut Request, tags: &Tags) {
    request.headers.retain(|(name, _)| name != TAGGING_META);
    if !tags.is_empty() {
        request
            .headers
            .push((TAGGING_META.to_string(), encode_tags(tags)));
    }
}

fn inject_tags(request: &mut Request) -> S3Result<()> {
    let tags = header_tags(request)?;
    set_tag_meta(request, &tags);
    Ok(())
}

fn replace(request: &Request, header: &str) -> bool {
    request
        .header(header)
        .is_some_and(|value| value.eq_ignore_ascii_case("REPLACE"))
}

/// CopyObject: a version of the source, and the tagging directive.
fn copy(
    store: &mut dyn ObjectStore,
    settings: &ApiSettings,
    request: &mut Request,
    bucket: &str,
    key: &str,
    (source_bucket, source_key, version): (String, String, Option<String>),
) -> S3Result<Response> {
    let raw = inner(store);
    let mut physical = source_key.clone();
    if let Some(vid) = &version {
        match features::resolve(raw, &source_bucket, &source_key, vid)? {
            Resolved::Marker(_) => {
                return Err(S3Error::new(
                    "InvalidRequest",
                    400,
                    "The source of a copy request may not specifically refer to a delete marker \
                     by version id.",
                ))
            }
            Resolved::Entry(entry) => physical = entry,
        }
        let path = format!("/{source_bucket}/{}", percent_encode(&physical, true));
        request
            .headers
            .retain(|(name, _)| name != "x-amz-copy-source");
        request
            .headers
            .push(("x-amz-copy-source".to_string(), path));
    }
    let replace_meta = replace(request, "x-amz-metadata-directive");
    let replace_tags = replace(request, "x-amz-tagging-directive");
    let tags = if replace_tags {
        header_tags(request)?
    } else if replace_meta {
        tags_of(&raw.head_object(&source_bucket, &physical)?.meta)
    } else {
        Vec::new()
    };
    if replace_meta {
        set_tag_meta(request, &tags);
    }
    let mut response = api::handle(store, settings, request);
    if response.status == 200 && replace_tags && !replace_meta {
        features::set_tags(inner(store), bucket, key, None, &tags)?;
    }
    if let Some(vid) = version {
        response = response.with_header("x-amz-copy-source-version-id", vid);
    }
    Ok(response)
}

fn bucket_route(
    store: &mut dyn ObjectStore,
    settings: &ApiSettings,
    request: &Request,
    bucket: &str,
    statements: Option<Vec<Statement>>,
    context: &Context,
) -> S3Result<Response> {
    let raw = inner(store);
    if let Some(name) = CONFIGS.iter().find(|name| request.has_query(name)) {
        return ops::bucket_config(raw, request, bucket, name);
    }
    if request.has_query("acl") {
        return ops::acl(raw, request, bucket, "");
    }
    if let Some(name) = UNSUPPORTED.iter().find(|name| request.has_query(name)) {
        return Err(S3Error::not_implemented(&format!(
            "The bucket {name} subresource is not supported."
        )));
    }
    match request.method.as_str() {
        "GET" if request.has_query("versions") => ops::list_object_versions(raw, request, bucket),
        "POST" if request.has_query("delete") => {
            let allowed = |key: &str, version: Option<&str>| -> S3Result<()> {
                if is_reserved(key) {
                    return Err(reserved());
                }
                let action = if version.is_some() {
                    "s3:DeleteObjectVersion"
                } else {
                    "s3:DeleteObject"
                };
                let check = Check {
                    action: action.into(),
                    resource: resource_of(bucket, Some(key)),
                    prefix: None,
                };
                authorize(statements.as_deref(), &check, context)
            };
            ops::delete_objects(raw, request, bucket, &allowed)
        }
        _ => Ok(api::handle(store, settings, request)),
    }
}

/// Moves the reserved metadata of a response to its S3 headers.
fn scrub(response: &mut Response) {
    let mut found = Vec::new();
    response.headers.retain(|(name, value)| {
        let lower = name.to_ascii_lowercase();
        let Some(entry) = lower.strip_prefix(META) else {
            return true;
        };
        match entry {
            "version-id" => found.push(("x-amz-version-id", value.clone())),
            "tagging" => {
                let count = value.split('&').filter(|pair| !pair.is_empty()).count();
                if count > 0 {
                    found.push(("x-amz-tagging-count", count.to_string()));
                }
            }
            _ => {}
        }
        false
    });
    for (name, value) in found {
        if response.header(name).is_none() {
            response.headers.push((name.to_string(), value));
        }
    }
}

/// Whether a successful response of a versioned bucket names its version.
fn names_version(request: &Request) -> bool {
    let method = request.method.as_str();
    if request.query_value("uploadId").is_some() {
        return method == "POST";
    }
    !(method == "POST" && request.has_query("uploads"))
        && !(method == "DELETE" && !request.has_query("versionId"))
}

fn finish(
    store: &mut dyn ObjectStore,
    request: &Request,
    bucket: &str,
    key: &str,
    response: &mut Response,
) {
    scrub(response);
    let raw = inner(store);
    if !key.is_empty() && !bucket.is_empty() {
        let state = features::versioning(raw, bucket).unwrap_or(Versioning::Unversioned);
        if state != Versioning::Unversioned {
            if (200..300).contains(&response.status)
                && response.header("x-amz-version-id").is_none()
                && names_version(request)
            {
                response
                    .headers
                    .push(("x-amz-version-id".into(), NULL.into()));
            }
            let read = matches!(request.method.as_str(), "GET" | "HEAD");
            if response.status == 404
                && read
                && request.query_value("versionId").is_none()
                && !is_reserved(key)
            {
                if let Some(newest) = list_versions(raw, bucket, key, true)
                    .ok()
                    .and_then(|versions| versions.into_iter().find(|v| v.key == key))
                {
                    if newest.marker {
                        response
                            .headers
                            .push(("x-amz-delete-marker".into(), "true".into()));
                        response
                            .headers
                            .push(("x-amz-version-id".into(), newest.vid));
                    }
                }
            }
        }
    }
    if let (Some(origin), false) = (request.header("origin"), bucket.is_empty()) {
        let rules = read_config(raw, bucket, "cors")
            .ok()
            .flatten()
            .and_then(|config| parse_cors(&String::from_utf8_lossy(&config)).ok());
        if let Some(rules) = rules {
            response
                .headers
                .extend(actual_headers(&rules, origin, &request.method));
        }
    }
}

#[cfg(test)]
#[path = "front_tests.rs"]
mod tests;
