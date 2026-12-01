//! AWS Signature Version 2, the legacy scheme S3 still accepts and many
//! tools still use: `Authorization: AWS <key>:<signature>` headers and the
//! `AWSAccessKeyId`/`Signature`/`Expires` presigned URLs that boto3
//! generates by default. The signature is a base64 HMAC-SHA1 over the
//! method, `Content-MD5`, `Content-Type`, the date (or expiry), the
//! `x-amz-*` headers and the resource with its sub-resources.
//!
//! Reference: <https://docs.aws.amazon.com/AmazonS3/latest/userguide/RESTAuthentication.html>.

use super::descriptor::percent_decode;
use super::digest::base64;
use super::sigv4::{constant_time_eq, header_value, Credentials, MAX_SKEW_MILLIS};
use super::time::{parse_amz_date, parse_rfc1123};
use super::{S3Error, S3Result};
use crate::graphql::crypto::sha1;

/// The query parameters that belong to the signed resource.
const SUB_RESOURCES: [&str; 41] = [
    "accelerate",
    "acl",
    "analytics",
    "cors",
    "defaultObjectAcl",
    "delete",
    "inventory",
    "legal-hold",
    "lifecycle",
    "location",
    "logging",
    "metrics",
    "notification",
    "object-lock",
    "partNumber",
    "policy",
    "replication",
    "requestPayment",
    "response-cache-control",
    "response-content-disposition",
    "response-content-encoding",
    "response-content-language",
    "response-content-type",
    "response-expires",
    "restore",
    "retention",
    "select",
    "select-type",
    "storageClass",
    "tagging",
    "torrent",
    "uploadId",
    "uploads",
    "versionId",
    "versioning",
    "versions",
    "website",
    "encryption",
    "ownershipControls",
    "publicAccessBlock",
    "intelligent-tiering",
];

/// HMAC-SHA1 (RFC 2104) of `message` under `key`.
pub fn hmac_sha1(key: &[u8], message: &[u8]) -> [u8; 20] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..20].copy_from_slice(&sha1(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = block.map(|byte| byte ^ 0x36).to_vec();
    inner.extend_from_slice(message);
    let mut outer = block.map(|byte| byte ^ 0x5c).to_vec();
    outer.extend_from_slice(&sha1(&inner));
    sha1(&outer)
}

/// Whether the request is signed with Signature Version 2.
pub fn is_signed(headers: &[(String, String)], query: &[(String, String)]) -> bool {
    header_value(headers, "authorization").is_some_and(|value| value.starts_with("AWS "))
        || (query.iter().any(|(name, _)| name == "AWSAccessKeyId")
            && query.iter().any(|(name, _)| name == "Signature"))
}

/// `/<bucket><path>?<sub-resources>`: `resource_path` is the path as sent,
/// already prefixed with the bucket for virtual-hosted requests.
pub fn canonical_resource(resource_path: &str, raw_query: &str) -> S3Result<String> {
    let mut pairs = Vec::new();
    for pair in raw_query.split('&').filter(|pair| !pair.is_empty()) {
        let (name, value) = match pair.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (pair, None),
        };
        let name = percent_decode(name, true)?;
        if SUB_RESOURCES.contains(&name.as_str()) {
            let value = value.map(|value| percent_decode(value, true)).transpose()?;
            pairs.push((name, value));
        }
    }
    pairs.sort();
    let mut resource = if resource_path.is_empty() {
        "/".to_string()
    } else {
        resource_path.to_string()
    };
    for (index, (name, value)) in pairs.iter().enumerate() {
        resource.push(if index == 0 { '?' } else { '&' });
        resource.push_str(name);
        if let Some(value) = value {
            resource.push('=');
            resource.push_str(value);
        }
    }
    Ok(resource)
}

/// The string a Signature Version 2 request signs; `date` is the `Date`
/// header (empty when `x-amz-date` is sent) or the expiry of a presigned URL.
pub fn string_to_sign(
    method: &str,
    headers: &[(String, String)],
    date: &str,
    resource: &str,
) -> String {
    let value = |name: &str| {
        header_value(headers, name)
            .map(|value| value.trim().to_string())
            .unwrap_or_default()
    };
    let mut amz: Vec<(String, String)> = Vec::new();
    for (name, value) in headers {
        let name = name.to_ascii_lowercase();
        if !name.starts_with("x-amz-") {
            continue;
        }
        match amz.iter_mut().find(|(known, _)| *known == name) {
            Some((_, joined)) => {
                joined.push(',');
                joined.push_str(value.trim());
            }
            None => amz.push((name, value.trim().to_string())),
        }
    }
    amz.sort();
    let mut text = format!(
        "{method}\n{}\n{}\n{date}\n",
        value("content-md5"),
        value("content-type")
    );
    for (name, value) in amz {
        text.push_str(&format!("{name}:{value}\n"));
    }
    text.push_str(resource);
    text
}

/// The base64 signature of `string_to_sign` under `secret`.
pub fn signature(secret: &str, string_to_sign: &str) -> String {
    base64(&hmac_sha1(secret.as_bytes(), string_to_sign.as_bytes()))
}

fn mismatch() -> S3Error {
    S3Error::new(
        "SignatureDoesNotMatch",
        403,
        "The request signature we calculated does not match the signature you provided. Check your key and signing method.",
    )
}

/// Verifies a Signature Version 2 request and returns its access key.
pub fn verify(
    credentials: &[Credentials],
    method: &str,
    resource_path: &str,
    raw_query: &str,
    query: &[(String, String)],
    headers: &[(String, String)],
    now_millis: u64,
) -> S3Result<String> {
    let get = |name: &str| {
        query
            .iter()
            .find(|(field, _)| field == name)
            .map(|(_, value)| value.clone())
    };
    let authorization = header_value(headers, "authorization");
    let (access_key, claimed, date) = match authorization {
        Some(value) => {
            let (access_key, claimed) = value
                .strip_prefix("AWS ")
                .and_then(|rest| rest.trim().rsplit_once(':'))
                .ok_or_else(|| {
                    S3Error::new(
                        "AuthorizationHeaderMalformed",
                        400,
                        "The authorization header is malformed.",
                    )
                })?;
            let (signed_at, date) = match header_value(headers, "x-amz-date") {
                Some(amz) => (
                    parse_rfc1123(amz.trim()).or_else(|| parse_amz_date(amz.trim())),
                    String::new(),
                ),
                None => {
                    let date = header_value(headers, "date").unwrap_or_default();
                    (parse_rfc1123(date.trim()), date.trim().to_string())
                }
            };
            let signed_at = signed_at
                .ok_or_else(|| S3Error::new("AccessDenied", 403, "The request has no date."))?;
            if now_millis.abs_diff(signed_at) > MAX_SKEW_MILLIS {
                return Err(S3Error::new(
                    "RequestTimeTooSkewed",
                    403,
                    "The difference between the request time and the server's time is too large.",
                ));
            }
            (access_key.to_string(), claimed.to_string(), date)
        }
        None => {
            let missing = || {
                S3Error::new(
                    "AuthorizationQueryParametersError",
                    400,
                    "Query-string authentication requires AWSAccessKeyId, Signature and Expires.",
                )
            };
            let expires = get("Expires").ok_or_else(missing)?;
            let seconds: u64 = expires.parse().map_err(|_| missing())?;
            if now_millis / 1000 > seconds {
                return Err(S3Error::new("AccessDenied", 403, "Request has expired"));
            }
            (
                get("AWSAccessKeyId").ok_or_else(missing)?,
                get("Signature").ok_or_else(missing)?,
                expires,
            )
        }
    };
    let Some(secret) = credentials
        .iter()
        .find(|credentials| credentials.access_key == access_key)
    else {
        return Err(S3Error::new(
            "InvalidAccessKeyId",
            403,
            "The AWS Access Key Id you provided does not exist in our records.",
        ));
    };
    let resource = canonical_resource(resource_path, raw_query)?;
    let expected = signature(
        &secret.secret_key,
        &string_to_sign(method, headers, &date, &resource),
    );
    if !constant_time_eq(expected.as_bytes(), claimed.as_bytes()) {
        return Err(mismatch());
    }
    Ok(access_key)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCESS: &str = "AKIAIOSFODNN7EXAMPLE";
    const SECRET: &str = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn hmac_sha1_matches_rfc_2202() {
        assert_eq!(
            crate::object_storage::digest::hex(&hmac_sha1(
                b"Jefe",
                b"what do ya want for nothing?"
            )),
            "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79"
        );
        assert_eq!(
            crate::object_storage::digest::hex(&hmac_sha1(
                &[0xaa; 80],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "aa4ae5e15272d00e95705637ce8a3b55ed402112"
        );
    }

    /// The `GET Object` example of the AWS Signature Version 2 documentation.
    #[test]
    fn verifies_the_aws_header_example() {
        let now = parse_rfc1123("Tue, 27 Mar 2007 19:36:42 +0000").unwrap();
        let request = headers(&[
            ("host", "awsexamplebucket1.us-west-1.s3.amazonaws.com"),
            ("date", "Tue, 27 Mar 2007 19:36:42 +0000"),
            (
                "authorization",
                "AWS AKIAIOSFODNN7EXAMPLE:qgk2+6Sv9/oM7G3qLEjTH1a1l1g=",
            ),
        ]);
        let credentials = [Credentials::new(ACCESS, SECRET)];
        let key = verify(
            &credentials,
            "GET",
            "/awsexamplebucket1/photos/puppy.jpg",
            "",
            &[],
            &request,
            now,
        )
        .unwrap();
        assert_eq!(key, ACCESS);
        assert!(is_signed(&request, &[]));
        let error = verify(
            &credentials,
            "PUT",
            "/awsexamplebucket1/photos/puppy.jpg",
            "",
            &[],
            &request,
            now,
        )
        .unwrap_err();
        assert_eq!(error.code, "SignatureDoesNotMatch");
        let late = verify(
            &credentials,
            "GET",
            "/awsexamplebucket1/photos/puppy.jpg",
            "",
            &[],
            &request,
            now + MAX_SKEW_MILLIS + 1,
        );
        assert_eq!(late.unwrap_err().code, "RequestTimeTooSkewed");
        let stranger = [Credentials::new("other", SECRET)];
        let unknown = verify(&stranger, "GET", "/a", "", &[], &request, now);
        assert_eq!(unknown.unwrap_err().code, "InvalidAccessKeyId");
    }

    /// The query string authentication example of the documentation.
    #[test]
    fn verifies_presigned_urls_until_they_expire() {
        let credentials = [Credentials::new(ACCESS, SECRET)];
        let raw_query =
            "AWSAccessKeyId=AKIAIOSFODNN7EXAMPLE&Expires=1141889120&Signature=mi%2Bpm7K7iCx46UlaDc8X8pxyzFc%3D";
        let query = vec![
            ("AWSAccessKeyId".to_string(), ACCESS.to_string()),
            ("Expires".to_string(), "1141889120".to_string()),
            (
                "Signature".to_string(),
                "mi+pm7K7iCx46UlaDc8X8pxyzFc=".to_string(),
            ),
        ];
        assert!(is_signed(&[], &query));
        let now = 1_141_889_000_000;
        let verify_at = |now| {
            verify(
                &credentials,
                "GET",
                "/awsexamplebucket1/photos/puppy.jpg",
                raw_query,
                &query,
                &[],
                now,
            )
        };
        assert_eq!(verify_at(now).unwrap(), ACCESS);
        assert_eq!(
            verify_at(1_141_889_121_000).unwrap_err().message,
            "Request has expired"
        );
        let mut short = query.clone();
        short.retain(|(name, _)| name != "Expires");
        let missing = verify(&credentials, "GET", "/a", "", &short, &[], now);
        assert_eq!(missing.unwrap_err().status, 400);
    }

    #[test]
    fn signs_sub_resources_and_amz_headers() {
        assert_eq!(
            canonical_resource(
                "/bucket/key",
                "uploadId=a%2Bb&partNumber=2&max-keys=3&uploads"
            )
            .unwrap(),
            "/bucket/key?partNumber=2&uploadId=a+b&uploads"
        );
        assert_eq!(canonical_resource("", "acl").unwrap(), "/?acl");
        let request = headers(&[
            ("Content-Type", "text/plain"),
            ("X-Amz-Meta-B", "two"),
            ("x-amz-meta-a", " one "),
            ("x-amz-meta-b", "three"),
            ("x-amz-date", "Tue, 27 Mar 2007 19:36:42 +0000"),
        ]);
        assert_eq!(
            string_to_sign("PUT", &request, "", "/b/k"),
            "PUT\n\ntext/plain\n\nx-amz-date:Tue, 27 Mar 2007 19:36:42 +0000\nx-amz-meta-a:one\nx-amz-meta-b:two,three\n/b/k"
        );
    }
}
