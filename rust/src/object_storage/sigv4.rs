//! AWS Signature Version 4 for S3: verifying requests signed in the
//! `Authorization` header or presigned in the query, the signatures of
//! `aws-chunked` bodies and their trailers, and signing requests of our
//! own (the S3 client).
//!
//! Reference: <https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-authenticating-requests.html>.

use super::descriptor::{percent_decode, percent_encode};
use super::digest::{hex, hmac_sha256, sha256_hex};
use super::time::{amz_date, parse_amz_date};
use super::{S3Error, S3Result};

pub const ALGORITHM: &str = "AWS4-HMAC-SHA256";
pub const UNSIGNED_PAYLOAD: &str = "UNSIGNED-PAYLOAD";
pub const STREAMING_PAYLOAD: &str = "STREAMING-AWS4-HMAC-SHA256-PAYLOAD";
pub const STREAMING_PAYLOAD_TRAILER: &str = "STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER";
pub const STREAMING_UNSIGNED_TRAILER: &str = "STREAMING-UNSIGNED-PAYLOAD-TRAILER";
pub const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
/// How far a request's date may be from the server clock.
pub const MAX_SKEW_MILLIS: u64 = 15 * 60 * 1000;
/// The longest a presigned URL may live: seven days.
pub const MAX_EXPIRES_SECONDS: u64 = 7 * 24 * 60 * 60;

/// An access key and its secret.
#[derive(Clone, PartialEq, Eq)]
pub struct Credentials {
    pub access_key: String,
    pub secret_key: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("access_key", &self.access_key)
            .field("secret_key", &"<redacted>")
            .finish()
    }
}

impl Credentials {
    pub fn new(access_key: impl Into<String>, secret_key: impl Into<String>) -> Self {
        Self {
            access_key: access_key.into(),
            secret_key: secret_key.into(),
        }
    }
}

/// The key a request of `date` (`YYYYMMDD`) in `region` is signed with.
pub fn signing_key(secret: &str, date: &str, region: &str, service: &str) -> [u8; 32] {
    let key = hmac_sha256(format!("AWS4{secret}").as_bytes(), date.as_bytes());
    let key = hmac_sha256(&key, region.as_bytes());
    let key = hmac_sha256(&key, service.as_bytes());
    hmac_sha256(&key, b"aws4_request")
}

/// The canonical query string: every pair decoded and re-encoded, sorted;
/// `X-Amz-Signature` left out when `presigned`.
pub fn canonical_query(raw_query: &str, presigned: bool) -> S3Result<String> {
    let mut pairs = Vec::new();
    for pair in raw_query.split('&').filter(|pair| !pair.is_empty()) {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        let name = percent_decode(name, true)?;
        if presigned && name == "X-Amz-Signature" {
            continue;
        }
        let value = percent_decode(value, true)?;
        pairs.push((percent_encode(&name, false), percent_encode(&value, false)));
    }
    pairs.sort();
    Ok(pairs
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("&"))
}

/// The value of a header, its duplicates joined by commas.
pub fn header_value(headers: &[(String, String)], name: &str) -> Option<String> {
    let values: Vec<&str> = headers
        .iter()
        .filter(|(header, _)| header.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
        .collect();
    (!values.is_empty()).then(|| values.join(","))
}

fn trim_value(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The canonical request whose hash is signed.
pub fn canonical_request(
    method: &str,
    raw_path: &str,
    canonical_query: &str,
    headers: &[(String, String)],
    signed_headers: &[String],
    payload_hash: &str,
) -> S3Result<String> {
    let path = percent_encode(&percent_decode(raw_path, false)?, true);
    let path = if path.is_empty() {
        "/".to_string()
    } else {
        path
    };
    let mut canonical_headers = String::new();
    for name in signed_headers {
        let value = header_value(headers, name).ok_or_else(|| {
            S3Error::new(
                "AccessDenied",
                403,
                &format!("The header {name} is signed but missing."),
            )
        })?;
        canonical_headers.push_str(&format!("{name}:{}\n", trim_value(&value)));
    }
    Ok(format!(
        "{method}\n{path}\n{canonical_query}\n{canonical_headers}\n{}\n{payload_hash}",
        signed_headers.join(";")
    ))
}

/// `AWS4-HMAC-SHA256\n<date>\n<scope>\n<hash of the canonical request>`.
pub fn string_to_sign(amz_date: &str, scope: &str, canonical_request: &str) -> String {
    format!(
        "{ALGORITHM}\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    )
}

/// What a verified request was signed with, for the signatures of the
/// chunks that follow it.
#[derive(Clone, Debug)]
pub struct Verified {
    pub access_key: String,
    pub key: [u8; 32],
    pub scope: String,
    pub amz_date: String,
    pub signature: String,
    /// `x-amz-content-sha256`, or `UNSIGNED-PAYLOAD` for presigned URLs.
    pub payload_hash: String,
}

impl Verified {
    /// The signature of the next `aws-chunked` chunk.
    pub fn chunk_signature(&self, previous: &str, chunk: &[u8]) -> String {
        let text = format!(
            "{ALGORITHM}-PAYLOAD\n{}\n{}\n{previous}\n{EMPTY_SHA256}\n{}",
            self.amz_date,
            self.scope,
            sha256_hex(chunk)
        );
        hex(&hmac_sha256(&self.key, text.as_bytes()))
    }

    /// The signature of the trailing headers of an `aws-chunked` body.
    pub fn trailer_signature(&self, previous: &str, trailer: &str) -> String {
        let text = format!(
            "{ALGORITHM}-TRAILER\n{}\n{}\n{previous}\n{}",
            self.amz_date,
            self.scope,
            sha256_hex(trailer.as_bytes())
        );
        hex(&hmac_sha256(&self.key, text.as_bytes()))
    }
}

fn malformed(message: &str) -> S3Error {
    S3Error::new("AuthorizationHeaderMalformed", 400, message)
}

fn mismatch() -> S3Error {
    S3Error::new(
        "SignatureDoesNotMatch",
        403,
        "The request signature we calculated does not match the signature you provided. Check your key and signing method.",
    )
}

struct Claim {
    access_key: String,
    date: String,
    region: String,
    service: String,
    signed_headers: Vec<String>,
    signature: String,
    amz_date: String,
}

fn parse_credential(credential: &str) -> S3Result<(String, String, String, String)> {
    let parts: Vec<&str> = credential.rsplitn(5, '/').collect();
    match parts.as_slice() {
        [terminal, service, region, date, access_key] if *terminal == "aws4_request" => Ok((
            access_key.to_string(),
            date.to_string(),
            region.to_string(),
            service.to_string(),
        )),
        _ => Err(malformed("The credential is malformed.")),
    }
}

fn header_claim(value: &str, headers: &[(String, String)]) -> S3Result<Claim> {
    let rest = value
        .strip_prefix(ALGORITHM)
        .ok_or_else(|| malformed("Unsupported authorization type."))?;
    let mut credential = None;
    let mut signed = None;
    let mut signature = None;
    for field in rest.split(',') {
        let (name, value) = field.trim().split_once('=').unwrap_or(("", ""));
        match name {
            "Credential" => credential = Some(value),
            "SignedHeaders" => signed = Some(value),
            "Signature" => signature = Some(value),
            _ => {}
        }
    }
    let (Some(credential), Some(signed), Some(signature)) = (credential, signed, signature) else {
        return Err(malformed("The authorization header is malformed."));
    };
    let (access_key, date, region, service) = parse_credential(credential)?;
    let amz_date = header_value(headers, "x-amz-date")
        .or_else(|| header_value(headers, "date"))
        .ok_or_else(|| S3Error::new("AccessDenied", 403, "The request has no date."))?;
    let amz_date = if parse_amz_date(&amz_date).is_some() {
        amz_date
    } else {
        super::time::parse_rfc1123(&amz_date)
            .map(super::time::amz_date)
            .ok_or_else(|| S3Error::new("AccessDenied", 403, "The request date is malformed."))?
    };
    Ok(Claim {
        access_key,
        date,
        region,
        service,
        signed_headers: signed.split(';').map(str::to_string).collect(),
        signature: signature.to_string(),
        amz_date,
    })
}

fn query_claim(query: &[(String, String)]) -> S3Result<(Claim, u64)> {
    let get = |name: &str| {
        query
            .iter()
            .find(|(field, _)| field == name)
            .map(|(_, value)| value.as_str())
            .ok_or_else(|| {
                S3Error::new(
                    "AuthorizationQueryParametersError",
                    400,
                    &format!("Query-string authentication requires {name}."),
                )
            })
    };
    if get("X-Amz-Algorithm")? != ALGORITHM {
        return Err(S3Error::new(
            "AuthorizationQueryParametersError",
            400,
            "X-Amz-Algorithm only supports \"AWS4-HMAC-SHA256\".",
        ));
    }
    let (access_key, date, region, service) = parse_credential(get("X-Amz-Credential")?)?;
    let expires: u64 = get("X-Amz-Expires")?.parse().map_err(|_| {
        S3Error::new(
            "AuthorizationQueryParametersError",
            400,
            "X-Amz-Expires should be a number.",
        )
    })?;
    if expires > MAX_EXPIRES_SECONDS {
        return Err(S3Error::new(
            "AuthorizationQueryParametersError",
            400,
            "X-Amz-Expires must be less than a week (in seconds) that is 604800.",
        ));
    }
    Ok((
        Claim {
            access_key,
            date,
            region,
            service,
            signed_headers: get("X-Amz-SignedHeaders")?
                .split(';')
                .map(str::to_string)
                .collect(),
            signature: get("X-Amz-Signature")?.to_string(),
            amz_date: get("X-Amz-Date")?.to_string(),
        },
        expires,
    ))
}

/// Whether the request carries a signature at all.
pub fn is_signed(headers: &[(String, String)], query: &[(String, String)]) -> bool {
    header_value(headers, "authorization").is_some()
        || query.iter().any(|(name, _)| name == "X-Amz-Signature")
}

/// Verifies a request against the known credentials; `query` holds the
/// decoded pairs of `raw_query`.
pub fn verify(
    credentials: &[Credentials],
    method: &str,
    raw_path: &str,
    raw_query: &str,
    query: &[(String, String)],
    headers: &[(String, String)],
    now_millis: u64,
) -> S3Result<Verified> {
    let presigned = header_value(headers, "authorization").is_none();
    let (claim, expires) = if presigned {
        let (claim, expires) = query_claim(query)?;
        (claim, Some(expires))
    } else {
        let value = header_value(headers, "authorization").unwrap_or_default();
        (header_claim(&value, headers)?, None)
    };
    let Some(secret) = credentials
        .iter()
        .find(|credentials| credentials.access_key == claim.access_key)
    else {
        return Err(S3Error::new(
            "InvalidAccessKeyId",
            403,
            "The AWS Access Key Id you provided does not exist in our records.",
        ));
    };
    let signed_at = parse_amz_date(&claim.amz_date)
        .ok_or_else(|| S3Error::new("AccessDenied", 403, "The request date is malformed."))?;
    if !claim.amz_date.starts_with(&claim.date) {
        return Err(malformed(
            "The credential date does not match the request date.",
        ));
    }
    match expires {
        Some(expires) => {
            if now_millis + MAX_SKEW_MILLIS < signed_at {
                return Err(S3Error::new(
                    "AccessDenied",
                    403,
                    "Request is not valid yet",
                ));
            }
            if now_millis > signed_at + expires * 1000 {
                return Err(S3Error::new("AccessDenied", 403, "Request has expired"));
            }
        }
        None => {
            if now_millis.abs_diff(signed_at) > MAX_SKEW_MILLIS {
                return Err(S3Error::new(
                    "RequestTimeTooSkewed",
                    403,
                    "The difference between the request time and the server's time is too large.",
                ));
            }
        }
    }
    if !claim.signed_headers.iter().any(|name| name == "host") {
        return Err(malformed("The host header must be signed."));
    }
    let payload_hash = if presigned {
        query
            .iter()
            .find(|(name, _)| name == "X-Amz-Content-Sha256")
            .map(|(_, value)| value.clone())
            .unwrap_or_else(|| UNSIGNED_PAYLOAD.to_string())
    } else {
        header_value(headers, "x-amz-content-sha256").ok_or_else(|| {
            S3Error::new(
                "InvalidRequest",
                400,
                "Missing required header for this request: x-amz-content-sha256",
            )
        })?
    };
    let canonical = canonical_request(
        method,
        raw_path,
        &canonical_query(raw_query, presigned)?,
        headers,
        &claim.signed_headers,
        &payload_hash,
    )?;
    let scope = format!(
        "{}/{}/{}/aws4_request",
        claim.date, claim.region, claim.service
    );
    let key = signing_key(
        &secret.secret_key,
        &claim.date,
        &claim.region,
        &claim.service,
    );
    let expected = hex(&hmac_sha256(
        &key,
        string_to_sign(&claim.amz_date, &scope, &canonical).as_bytes(),
    ));
    if !constant_time_eq(expected.as_bytes(), claim.signature.as_bytes()) {
        return Err(mismatch());
    }
    Ok(Verified {
        access_key: claim.access_key,
        key,
        scope,
        amz_date: claim.amz_date,
        signature: claim.signature,
        payload_hash,
    })
}

/// Compares without an early exit, so timing does not leak the signature.
pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0
}

/// Signs a request: adds `x-amz-date`, `x-amz-content-sha256` and
/// `authorization` to `headers`, which must hold `host`.
#[allow(clippy::too_many_arguments)]
pub fn sign(
    credentials: &Credentials,
    region: &str,
    method: &str,
    raw_path: &str,
    raw_query: &str,
    headers: &mut Vec<(String, String)>,
    payload_hash: &str,
    now_millis: u64,
) -> S3Result<()> {
    let date_time = amz_date(now_millis);
    headers.retain(|(name, _)| {
        !matches!(
            name.as_str(),
            "x-amz-date" | "x-amz-content-sha256" | "authorization"
        )
    });
    headers.push(("x-amz-date".into(), date_time.clone()));
    headers.push(("x-amz-content-sha256".into(), payload_hash.into()));
    let mut signed: Vec<String> = headers
        .iter()
        .map(|(name, _)| name.to_lowercase())
        .collect();
    signed.sort();
    signed.dedup();
    let canonical = canonical_request(
        method,
        raw_path,
        &canonical_query(raw_query, false)?,
        headers,
        &signed,
        payload_hash,
    )?;
    let date = &date_time[..8];
    let scope = format!("{date}/{region}/s3/aws4_request");
    let key = signing_key(&credentials.secret_key, date, region, "s3");
    let signature = hex(&hmac_sha256(
        &key,
        string_to_sign(&date_time, &scope, &canonical).as_bytes(),
    ));
    headers.push((
        "authorization".into(),
        format!(
            "{ALGORITHM} Credential={}/{scope}, SignedHeaders={}, Signature={signature}",
            credentials.access_key,
            signed.join(";")
        ),
    ));
    Ok(())
}

/// The query string of a presigned URL for `method raw_path` on `host`.
pub fn presign(
    credentials: &Credentials,
    region: &str,
    method: &str,
    host: &str,
    raw_path: &str,
    expires_seconds: u64,
    now_millis: u64,
) -> S3Result<String> {
    let date_time = amz_date(now_millis);
    let date = &date_time[..8];
    let scope = format!("{date}/{region}/s3/aws4_request");
    let query = format!(
        "X-Amz-Algorithm={ALGORITHM}&X-Amz-Credential={}&X-Amz-Date={date_time}&X-Amz-Expires={expires_seconds}&X-Amz-SignedHeaders=host",
        percent_encode(&format!("{}/{scope}", credentials.access_key), false)
    );
    let headers = vec![("host".to_string(), host.to_string())];
    let canonical = canonical_request(
        method,
        raw_path,
        &canonical_query(&query, false)?,
        &headers,
        &["host".to_string()],
        UNSIGNED_PAYLOAD,
    )?;
    let key = signing_key(&credentials.secret_key, date, region, "s3");
    let signature = hex(&hmac_sha256(
        &key,
        string_to_sign(&date_time, &scope, &canonical).as_bytes(),
    ));
    Ok(format!("{query}&X-Amz-Signature={signature}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::object_storage::time::parse_amz_date;

    const ACCESS: &str = "AKIAIOSFODNN7EXAMPLE";
    const SECRET: &str = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect()
    }

    fn credentials() -> Vec<Credentials> {
        vec![Credentials::new(ACCESS, SECRET)]
    }

    fn now() -> u64 {
        parse_amz_date("20130524T000000Z").unwrap()
    }

    /// The `GET Object` example of the AWS documentation.
    #[test]
    fn verifies_the_aws_header_example() {
        let headers = headers(&[
            ("host", "examplebucket.s3.amazonaws.com"),
            ("range", "bytes=0-9"),
            ("x-amz-content-sha256", EMPTY_SHA256),
            ("x-amz-date", "20130524T000000Z"),
            ("authorization", "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"),
        ]);
        let verified =
            verify(&credentials(), "GET", "/test.txt", "", &[], &headers, now()).unwrap();
        assert_eq!(verified.scope, "20130524/us-east-1/s3/aws4_request");

        let mut tampered = headers.clone();
        tampered[1].1 = "bytes=0-10".into();
        let error = verify(
            &credentials(),
            "GET",
            "/test.txt",
            "",
            &[],
            &tampered,
            now(),
        )
        .unwrap_err();
        assert_eq!(error.code, "SignatureDoesNotMatch");

        let late = now() + MAX_SKEW_MILLIS + 1;
        let error =
            verify(&credentials(), "GET", "/test.txt", "", &[], &headers, late).unwrap_err();
        assert_eq!(error.code, "RequestTimeTooSkewed");

        let other = vec![Credentials::new("OTHER", SECRET)];
        let error = verify(&other, "GET", "/test.txt", "", &[], &headers, now()).unwrap_err();
        assert_eq!(error.code, "InvalidAccessKeyId");
    }

    /// The presigned URL example of the AWS documentation.
    #[test]
    fn verifies_the_aws_presigned_example() {
        let raw_query = "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404";
        let query: Vec<(String, String)> = raw_query
            .split('&')
            .map(|pair| {
                let (name, value) = pair.split_once('=').unwrap();
                (name.to_string(), percent_decode(value, true).unwrap())
            })
            .collect();
        let headers = headers(&[("host", "examplebucket.s3.amazonaws.com")]);
        verify(
            &credentials(),
            "GET",
            "/test.txt",
            raw_query,
            &query,
            &headers,
            now(),
        )
        .unwrap();
        let expired = now() + 86_401 * 1000;
        let error = verify(
            &credentials(),
            "GET",
            "/test.txt",
            raw_query,
            &query,
            &headers,
            expired,
        )
        .unwrap_err();
        assert_eq!(error.message, "Request has expired");

        let ours = presign(
            &credentials()[0],
            "us-east-1",
            "GET",
            "examplebucket.s3.amazonaws.com",
            "/test.txt",
            86400,
            now(),
        )
        .unwrap();
        assert_eq!(ours, raw_query);
    }

    /// The `aws-chunked` upload example of the AWS documentation.
    #[test]
    fn verifies_the_aws_chunked_example() {
        let headers = headers(&[
            ("host", "s3.amazonaws.com"),
            ("x-amz-date", "20130524T000000Z"),
            ("x-amz-storage-class", "REDUCED_REDUNDANCY"),
            ("x-amz-content-sha256", STREAMING_PAYLOAD),
            ("content-encoding", "aws-chunked"),
            ("x-amz-decoded-content-length", "66560"),
            ("content-length", "66824"),
            ("authorization", "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=content-encoding;content-length;host;x-amz-content-sha256;x-amz-date;x-amz-decoded-content-length;x-amz-storage-class,Signature=4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9"),
        ]);
        let verified = verify(
            &credentials(),
            "PUT",
            "/examplebucket/chunkObject.txt",
            "",
            &[],
            &headers,
            now(),
        )
        .unwrap();
        let first = verified.chunk_signature(&verified.signature, &[b'a'; 65536]);
        assert_eq!(
            first,
            "ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648"
        );
        let second = verified.chunk_signature(&first, &[b'a'; 1024]);
        assert_eq!(
            second,
            "0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497"
        );
        let last = verified.chunk_signature(&second, b"");
        assert_eq!(
            last,
            "b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9"
        );
    }

    #[test]
    fn signs_what_it_verifies() {
        let mut headers = headers(&[("host", "localhost:9000"), ("content-type", "text/plain")]);
        sign(
            &credentials()[0],
            "us-east-1",
            "PUT",
            "/bucket/a%20key",
            "partNumber=1&uploadId=x+y",
            &mut headers,
            &sha256_hex(b"body"),
            now(),
        )
        .unwrap();
        let query = vec![
            ("partNumber".to_string(), "1".to_string()),
            ("uploadId".to_string(), "x y".to_string()),
        ];
        verify(
            &credentials(),
            "PUT",
            "/bucket/a%20key",
            "partNumber=1&uploadId=x+y",
            &query,
            &headers,
            now(),
        )
        .unwrap();
    }

    #[test]
    fn canonical_query_sorts_and_reencodes() {
        assert_eq!(
            canonical_query("b=2&a=%7E x&uploads&prefix=a+b", false).unwrap(),
            "a=~%20x&b=2&prefix=a%20b&uploads="
        );
    }
}
