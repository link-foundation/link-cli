//! Bucket policies (`docs/case-studies/issue-216/features-spec.md`,
//! section 4.1): the policy document, checked when it is put, the action and
//! resource of every request, and the decision for a request context.

use std::net::IpAddr;

use serde_json::{Map, Value};

use super::http::Request;
use super::{S3Error, S3Result};

/// The largest policy document, in bytes.
pub const MAX_POLICY: usize = 20 * 1024;
const OPERATORS: [&str; 7] = [
    "StringEquals",
    "StringNotEquals",
    "StringLike",
    "StringNotLike",
    "Bool",
    "IpAddress",
    "NotIpAddress",
];
const KEYS: [&str; 4] = [
    "aws:securetransport",
    "aws:sourceip",
    "s3:prefix",
    "aws:username",
];
const ELEMENTS: [&str; 8] = [
    "Sid",
    "Effect",
    "Principal",
    "Action",
    "NotAction",
    "Resource",
    "NotResource",
    "Condition",
];
const ARN: &str = "arn:aws:s3:::";

fn malformed_policy(message: &str) -> S3Error {
    S3Error::new("MalformedPolicy", 400, message)
}

/// The `403 AccessDenied` of a request the policy (or anonymity) refuses.
pub fn access_denied() -> S3Error {
    S3Error::new("AccessDenied", 403, "Access Denied")
}

/// Whether `text` matches `pattern`, where `*` stands for any run of
/// characters and `?` for one.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let text: Vec<char> = text.chars().collect();
    let (mut at, mut from) = (0, 0);
    let mut star: Option<usize> = None;
    let mut resume = 0;
    while at < text.len() {
        if from < pattern.len() && (pattern[from] == '?' || pattern[from] == text[at]) {
            at += 1;
            from += 1;
        } else if from < pattern.len() && pattern[from] == '*' {
            star = Some(from);
            resume = at;
            from += 1;
        } else if let Some(star) = star {
            from = star + 1;
            resume += 1;
            at = resume;
        } else {
            return false;
        }
    }
    while from < pattern.len() && pattern[from] == '*' {
        from += 1;
    }
    from == pattern.len()
}

/// An address as `(bits, width)`; an IPv4-mapped IPv6 address as IPv4.
fn ip_bits(text: &str) -> Option<(u128, u32)> {
    let text = text.split('%').next().unwrap_or(text);
    match text.parse::<IpAddr>().ok()? {
        IpAddr::V4(v4) => Some((u128::from(u32::from(v4)), 32)),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => Some((u128::from(u32::from(v4)), 32)),
            None => Some((u128::from(v6), 128)),
        },
    }
}

/// A CIDR block (`1.2.3.0/24`, `::1/128`, or an address alone).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cidr {
    bits: u128,
    width: u32,
    length: u32,
}

impl Cidr {
    pub fn parse(text: &str) -> Option<Self> {
        let (address, length) = match text.split_once('/') {
            Some((address, digits)) => (address, Some(digits)),
            None => (text, None),
        };
        let (bits, width) = ip_bits(address)?;
        let length = match length {
            None => width,
            Some(digits) if (1..=3).contains(&digits.len()) => {
                digits.parse().ok().filter(|length| *length <= width)?
            }
            Some(_) => return None,
        };
        Some(Self {
            bits,
            width,
            length,
        })
    }

    pub fn contains(&self, ip: &str) -> bool {
        let Some((bits, width)) = ip_bits(ip) else {
            return false;
        };
        let shift = self.width - self.length;
        width == self.width
            && bits.checked_shr(shift).unwrap_or(0) == self.bits.checked_shr(shift).unwrap_or(0)
    }
}

#[derive(Clone, Debug)]
enum Values {
    Texts(Vec<String>),
    Blocks(Vec<Cidr>),
}

#[derive(Clone, Debug)]
struct Test {
    operator: String,
    key: String,
    values: Values,
}

#[derive(Clone, Debug)]
pub struct Statement {
    deny: bool,
    principals: Vec<String>,
    not_action: bool,
    actions: Vec<String>,
    not_resource: bool,
    resources: Vec<String>,
    tests: Vec<Test>,
}

fn strings(value: &Value, element: &str) -> S3Result<Vec<String>> {
    let items: Vec<&Value> = match value {
        Value::Array(items) => items.iter().collect(),
        value => vec![value],
    };
    let texts: Vec<String> = items
        .iter()
        .filter_map(|item| item.as_str().map(str::to_string))
        .collect();
    if texts.is_empty() || texts.len() != items.len() {
        return Err(malformed_policy(&format!(
            "{element} must be a string or an array of strings"
        )));
    }
    Ok(texts)
}

fn principals(principal: &Value) -> S3Result<Vec<String>> {
    if principal.as_str() == Some("*") {
        return Ok(vec!["*".into()]);
    }
    match principal.as_object() {
        Some(map) if map.len() == 1 && map.contains_key("AWS") => strings(&map["AWS"], "Principal"),
        _ => Err(malformed_policy("Invalid principal in policy")),
    }
}

fn condition_values(operator: &str, key: &str, value: &Value) -> S3Result<Values> {
    let items: Vec<Value> = match value {
        Value::Array(items) => items.clone(),
        value => vec![value.clone()],
    };
    let items: Vec<Value> = items
        .into_iter()
        .map(|item| match item {
            Value::Bool(flag) => Value::String(flag.to_string()),
            Value::Number(number) => Value::String(number.to_string()),
            item => item,
        })
        .collect();
    let texts = strings(&Value::Array(items), &format!("Condition {operator} {key}"))?;
    if !operator.ends_with("IpAddress") {
        return Ok(Values::Texts(texts));
    }
    texts
        .iter()
        .map(|text| {
            Cidr::parse(text).ok_or_else(|| {
                malformed_policy(&format!("Invalid IP address or CIDR block: {text}"))
            })
        })
        .collect::<S3Result<Vec<Cidr>>>()
        .map(Values::Blocks)
}

fn conditions(condition: &Value) -> S3Result<Vec<Test>> {
    let map = condition
        .as_object()
        .ok_or_else(|| malformed_policy("Condition must be an object"))?;
    let mut tests = Vec::new();
    for (operator, block) in map {
        if !OPERATORS.contains(&operator.as_str()) {
            return Err(malformed_policy(&format!(
                "Unsupported condition operator: {operator}"
            )));
        }
        let block = block
            .as_object()
            .ok_or_else(|| malformed_policy(&format!("Condition {operator} must be an object")))?;
        for (key, value) in block {
            let name = key.to_ascii_lowercase();
            if !KEYS.contains(&name.as_str()) {
                return Err(malformed_policy(&format!(
                    "Unsupported condition key: {key}"
                )));
            }
            tests.push(Test {
                operator: operator.clone(),
                values: condition_values(operator, key, value)?,
                key: name,
            });
        }
    }
    Ok(tests)
}

fn actions(value: &Value, element: &str) -> S3Result<Vec<String>> {
    strings(value, element)?
        .into_iter()
        .map(|action| {
            let lower = action.to_ascii_lowercase();
            if action != "*" && !lower.starts_with("s3:") {
                return Err(malformed_policy(&format!(
                    "Policy has an invalid action: {action}"
                )));
            }
            Ok(lower)
        })
        .collect()
}

fn resources(value: &Value, element: &str, bucket: &str) -> S3Result<Vec<String>> {
    strings(value, element)?
        .into_iter()
        .map(|resource| {
            let name = resource
                .strip_prefix(ARN)
                .map(|rest| rest.split('/').next().unwrap_or(rest));
            match name {
                Some(name) if glob_match(name, bucket) => Ok(resource),
                _ => Err(malformed_policy(&format!(
                    "Policy has an invalid resource: {resource}"
                ))),
            }
        })
        .collect()
}

/// Exactly one of `name` and `Not<name>`: `(negated, value)`.
fn either<'a>(statement: &'a Map<String, Value>, name: &str) -> S3Result<(bool, &'a Value)> {
    match (statement.get(name), statement.get(&format!("Not{name}"))) {
        (Some(value), None) => Ok((false, value)),
        (None, Some(value)) => Ok((true, value)),
        _ => Err(malformed_policy(&format!(
            "A statement needs exactly one of {name} and Not{name}"
        ))),
    }
}

fn statement_of(statement: &Value, bucket: &str) -> S3Result<Statement> {
    let statement = statement
        .as_object()
        .ok_or_else(|| malformed_policy("A statement must be an object"))?;
    if let Some(unknown) = statement
        .keys()
        .find(|name| !ELEMENTS.contains(&name.as_str()))
    {
        return Err(malformed_policy(&format!(
            "Unsupported policy element: {unknown}"
        )));
    }
    let deny = match statement.get("Effect").and_then(Value::as_str) {
        Some("Allow") => false,
        Some("Deny") => true,
        other => {
            return Err(malformed_policy(&format!(
                "Invalid effect: {}",
                other.unwrap_or("undefined")
            )))
        }
    };
    let principal = statement
        .get("Principal")
        .ok_or_else(|| malformed_policy("Missing Principal"))?;
    let (not_action, action) = either(statement, "Action")?;
    let (not_resource, resource) = either(statement, "Resource")?;
    let action_element = if not_action { "NotAction" } else { "Action" };
    let resource_element = if not_resource {
        "NotResource"
    } else {
        "Resource"
    };
    Ok(Statement {
        deny,
        principals: principals(principal)?,
        not_action,
        actions: actions(action, action_element)?,
        not_resource,
        resources: resources(resource, resource_element, bucket)?,
        tests: match statement.get("Condition") {
            Some(condition) => conditions(condition)?,
            None => Vec::new(),
        },
    })
}

/// The statements of a policy document for `bucket`; `MalformedPolicy`
/// when it is wrong.
pub fn parse_policy(bytes: &[u8], bucket: &str) -> S3Result<Vec<Statement>> {
    if bytes.len() > MAX_POLICY {
        return Err(malformed_policy(
            "Policy exceeds the maximum allowed document size.",
        ));
    }
    let document: Value = std::str::from_utf8(bytes)
        .ok()
        .and_then(|text| serde_json::from_str(text).ok())
        .ok_or_else(|| {
            malformed_policy("Policies must be valid JSON and the first byte must be '{'")
        })?;
    let document = document
        .as_object()
        .ok_or_else(|| malformed_policy("A policy must be a JSON object"))?;
    if let Some(unknown) = document
        .keys()
        .find(|name| !["Version", "Id", "Statement"].contains(&name.as_str()))
    {
        return Err(malformed_policy(&format!(
            "Unsupported policy element: {unknown}"
        )));
    }
    let list = match document.get("Statement") {
        None => return Err(malformed_policy("Missing Statement")),
        Some(Value::Array(list)) => list.iter().collect::<Vec<_>>(),
        Some(single) => vec![single],
    };
    list.into_iter()
        .map(|statement| statement_of(statement, bucket))
        .collect()
}

/// Who asks, and how.
#[derive(Clone, Debug, Default)]
pub struct Context {
    pub anonymous: bool,
    pub access_key: Option<String>,
    pub secure: bool,
    pub source_ip: Option<String>,
}

/// One permission a request needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Check {
    pub action: String,
    pub resource: String,
    pub prefix: Option<String>,
}

fn principal_matches(names: &[String], context: &Context) -> bool {
    names.iter().any(|name| {
        if name == "*" {
            return true;
        }
        match (&context.access_key, context.anonymous) {
            (Some(key), false) => name.rsplit(['/', ':']).next() == Some(key.as_str()),
            _ => false,
        }
    })
}

fn context_value(key: &str, context: &Context, check: &Check) -> Option<String> {
    match key {
        "aws:securetransport" => Some(context.secure.to_string()),
        "aws:sourceip" => context.source_ip.clone(),
        "s3:prefix" => check.prefix.clone(),
        _ if context.anonymous => None,
        _ => context.access_key.clone(),
    }
}

fn test_holds(test: &Test, value: Option<String>) -> bool {
    let negated = test.operator.contains("Not");
    let Some(value) = value else {
        return negated;
    };
    let found = match &test.values {
        Values::Blocks(blocks) => blocks.iter().any(|block| block.contains(&value)),
        Values::Texts(texts) if test.operator == "Bool" => {
            texts.iter().any(|text| text.eq_ignore_ascii_case(&value))
        }
        Values::Texts(texts) if test.operator.ends_with("Like") => {
            texts.iter().any(|pattern| glob_match(pattern, &value))
        }
        Values::Texts(texts) => texts.contains(&value),
    };
    found != negated
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Deny,
    Allow,
    Neither,
}

/// What the statements say about `check` for a request `context`.
pub fn evaluate(statements: &[Statement], check: &Check, context: &Context) -> Decision {
    let action = check.action.to_ascii_lowercase();
    let mut allowed = false;
    for statement in statements {
        let acts = statement
            .actions
            .iter()
            .any(|pattern| glob_match(pattern, &action));
        let names = statement
            .resources
            .iter()
            .any(|pattern| glob_match(pattern, &check.resource));
        if !principal_matches(&statement.principals, context)
            || acts == statement.not_action
            || names == statement.not_resource
            || !statement
                .tests
                .iter()
                .all(|test| test_holds(test, context_value(&test.key, context, check)))
        {
            continue;
        }
        if statement.deny {
            return Decision::Deny;
        }
        allowed = true;
    }
    if allowed {
        Decision::Allow
    } else {
        Decision::Neither
    }
}

/// Decides one check: an explicit `Deny` refuses; otherwise an
/// authenticated request is allowed, an anonymous one only when an `Allow`
/// matches.
pub fn authorize(
    statements: Option<&[Statement]>,
    check: &Check,
    context: &Context,
) -> S3Result<()> {
    let decision = statements.map_or(Decision::Neither, |statements| {
        evaluate(statements, check, context)
    });
    if decision == Decision::Deny || (context.anonymous && decision != Decision::Allow) {
        return Err(access_denied());
    }
    Ok(())
}

const BUCKET_CONFIGS: [(&str, &str, &str); 5] = [
    (
        "versioning",
        "s3:GetBucketVersioning",
        "s3:PutBucketVersioning",
    ),
    ("cors", "s3:GetBucketCORS", "s3:PutBucketCORS"),
    (
        "lifecycle",
        "s3:GetLifecycleConfiguration",
        "s3:PutLifecycleConfiguration",
    ),
    ("tagging", "s3:GetBucketTagging", "s3:PutBucketTagging"),
    ("acl", "s3:GetBucketAcl", "s3:PutBucketAcl"),
];

fn bucket_action(request: &Request) -> Option<&'static str> {
    let method = request.method.as_str();
    if let Some((_, get, put)) = BUCKET_CONFIGS
        .iter()
        .find(|(name, _, _)| request.has_query(name))
    {
        return Some(if method == "GET" { get } else { put });
    }
    let plain = request.query.is_empty();
    match method {
        "PUT" if plain => Some("s3:CreateBucket"),
        "DELETE" if plain => Some("s3:DeleteBucket"),
        "HEAD" => Some("s3:ListBucket"),
        "GET" if request.has_query("versions") => Some("s3:ListBucketVersions"),
        "GET" if request.has_query("uploads") => Some("s3:ListBucketMultipartUploads"),
        "GET" if request.has_query("location") => Some("s3:GetBucketLocation"),
        "GET" => Some("s3:ListBucket"),
        _ => None,
    }
}

fn object_action(request: &Request) -> String {
    let method = request.method.as_str();
    let version = request.has_query("versionId");
    let pick = |plain: &str, versioned: &str| if version { versioned } else { plain }.to_string();
    if request.has_query("uploadId") {
        return match method {
            "GET" => "s3:ListMultipartUploadParts",
            "DELETE" => "s3:AbortMultipartUpload",
            _ => "s3:PutObject",
        }
        .into();
    }
    if request.has_query("tagging") {
        let verb = match method {
            "PUT" => "Put",
            "DELETE" => "Delete",
            _ => "Get",
        };
        return pick(
            &format!("s3:{verb}ObjectTagging"),
            &format!("s3:{verb}ObjectVersionTagging"),
        );
    }
    if request.has_query("acl") {
        return match method {
            "PUT" => pick("s3:PutObjectAcl", "s3:PutObjectVersionAcl"),
            _ => pick("s3:GetObjectAcl", "s3:GetObjectVersionAcl"),
        };
    }
    match method {
        "GET" | "HEAD" => pick("s3:GetObject", "s3:GetObjectVersion"),
        "DELETE" => pick("s3:DeleteObject", "s3:DeleteObjectVersion"),
        _ => "s3:PutObject".into(),
    }
}

/// The resource of `bucket`, or of an object in it.
pub fn resource_of(bucket: &str, key: Option<&str>) -> String {
    match key {
        None => format!("{ARN}{bucket}"),
        Some(key) => format!("{ARN}{bucket}/{key}"),
    }
}

/// The checks of a request on `bucket` (and `key`, empty for the bucket);
/// `source` is the `(bucket, key)` a copy reads.
pub fn checks_of(
    request: &Request,
    bucket: &str,
    key: &str,
    source: Option<(&str, &str)>,
) -> Vec<Check> {
    if key.is_empty() {
        return bucket_action(request)
            .map(|action| Check {
                action: action.into(),
                resource: resource_of(bucket, None),
                prefix: request.query_value("prefix").map(str::to_string),
            })
            .into_iter()
            .collect();
    }
    let mut checks = vec![Check {
        action: object_action(request),
        resource: resource_of(bucket, Some(key)),
        prefix: None,
    }];
    if let Some((from, name)) = source {
        checks.push(Check {
            action: "s3:GetObject".into(),
            resource: resource_of(from, Some(name)),
            prefix: None,
        });
    }
    checks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs_and_cidrs_match() {
        assert!(glob_match("s3:get*", "s3:getobject"));
        assert!(glob_match("a?c*", "abcdef"));
        assert!(!glob_match("a?c", "abcd"));
        assert!(glob_match("*", ""));
        let block = Cidr::parse("10.1.0.0/16").unwrap();
        assert!(block.contains("10.1.2.3"));
        assert!(block.contains("::ffff:10.1.9.9"));
        assert!(!block.contains("10.2.0.1"));
        assert!(Cidr::parse("::1/128").unwrap().contains("::1"));
        assert!(Cidr::parse("0.0.0.0/0").unwrap().contains("8.8.8.8"));
        assert!(Cidr::parse("1.2.3.4/33").is_none());
        assert!(Cidr::parse("nonsense").is_none());
    }

    #[test]
    fn parses_policies_and_rejects_unsupported_ones() {
        let bad = |text: &str| parse_policy(text.as_bytes(), "b").unwrap_err().message;
        assert!(bad("[]").contains("JSON object"));
        assert!(
            bad("{\"Statement\":[{\"Effect\":\"Allow\",\"NotPrincipal\":\"*\"}]}")
                .contains("NotPrincipal")
        );
        assert!(bad(
            "{\"Statement\":{\"Effect\":\"Allow\",\"Principal\":\"*\",\"Action\":\"s3:*\",\
             \"Resource\":\"arn:aws:s3:::b/*\",\"Condition\":{\"DateEquals\":{}}}}"
        )
        .contains("DateEquals"));
        assert!(bad(
            "{\"Statement\":{\"Effect\":\"Allow\",\"Principal\":\"*\",\"Action\":\"s3:*\",\
             \"Resource\":\"arn:aws:s3:::other/*\"}}"
        )
        .contains("invalid resource"));
        assert!(parse_policy(&vec![b' '; MAX_POLICY + 1], "b").is_err());
    }

    #[test]
    fn decides_like_aws() {
        let policy = parse_policy(
            br#"{"Version":"2012-10-17","Statement":[
              {"Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"arn:aws:s3:::b/public/*"},
              {"Effect":"Deny","Principal":{"AWS":["arn:aws:iam::1:user/bob"]},"Action":"s3:*","Resource":["arn:aws:s3:::b","arn:aws:s3:::b/*"]},
              {"Effect":"Deny","Principal":"*","Action":"s3:PutObject","Resource":"arn:aws:s3:::b/*",
               "Condition":{"Bool":{"aws:SecureTransport":false}}}]}"#,
            "b",
        )
        .unwrap();
        let check = |action: &str, key: &str| Check {
            action: action.into(),
            resource: resource_of("b", Some(key)),
            prefix: None,
        };
        let anonymous = Context {
            anonymous: true,
            ..Context::default()
        };
        let alice = Context {
            access_key: Some("alice".into()),
            secure: true,
            ..Context::default()
        };
        let bob = Context {
            access_key: Some("bob".into()),
            secure: true,
            ..Context::default()
        };
        let statements = Some(policy.as_slice());
        assert!(authorize(statements, &check("s3:GetObject", "public/a"), &anonymous).is_ok());
        assert!(authorize(statements, &check("s3:GetObject", "private/a"), &anonymous).is_err());
        assert!(authorize(statements, &check("s3:GetObject", "private/a"), &alice).is_ok());
        assert!(authorize(statements, &check("s3:GetObject", "public/a"), &bob).is_err());
        let plain = Context {
            secure: false,
            ..alice.clone()
        };
        assert!(authorize(statements, &check("s3:PutObject", "x"), &plain).is_err());
        assert!(authorize(statements, &check("s3:PutObject", "x"), &alice).is_ok());
        assert!(authorize(None, &check("s3:GetObject", "x"), &anonymous).is_err());
        assert!(authorize(None, &check("s3:GetObject", "x"), &alice).is_ok());
    }
}
