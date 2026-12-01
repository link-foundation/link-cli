//! Bucket CORS (`docs/case-studies/issue-216/features-spec.md`, section
//! 4.2): the `CORSConfiguration` document, preflight (`OPTIONS`) answers and
//! the headers of actual requests.

use super::features::malformed;
use super::xml::{parse, Element};
use super::{S3Error, S3Result};

const METHODS: [&str; 5] = ["GET", "PUT", "POST", "DELETE", "HEAD"];
const MAX_RULES: usize = 100;
const VARY: &str = "Origin, Access-Control-Request-Headers, Access-Control-Request-Method";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rule {
    pub methods: Vec<String>,
    pub origins: Vec<String>,
    /// Lowercased.
    pub headers: Vec<String>,
    pub expose: Vec<String>,
    pub max_age: Option<String>,
}

fn invalid_request(message: &str) -> S3Error {
    S3Error::new("InvalidRequest", 400, message)
}

/// The `403 AccessForbidden` of a preflight no rule allows.
pub fn forbidden() -> S3Error {
    S3Error::new(
        "AccessForbidden",
        403,
        "CORSResponse: This CORS request is not allowed. This is usually because the evaluation \
         of Origin, request method / Access-Control-Request-Method or \
         Access-Control-Request-Headers are not whitelisted by the resource's CORS spec.",
    )
}

/// Whether `text` matches `pattern`, which holds at most one `*`.
pub fn wildcard_match(pattern: &str, text: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == text,
        Some((head, tail)) => {
            text.len() >= head.len() + tail.len() && text.starts_with(head) && text.ends_with(tail)
        }
    }
}

fn texts(rule: &Element, name: &str) -> Vec<String> {
    rule.all(name)
        .map(|child| child.text.trim().to_string())
        .collect()
}

fn one_wildcard(kind: &str, values: Vec<String>) -> S3Result<Vec<String>> {
    if let Some(value) = values.iter().find(|value| value.matches('*').count() > 1) {
        return Err(invalid_request(&format!(
            "{kind} \"{value}\" can not have more than one wildcard."
        )));
    }
    Ok(values)
}

fn parse_rule(rule: &Element) -> S3Result<Rule> {
    if rule.name != "CORSRule" {
        return Err(malformed());
    }
    let methods = texts(rule, "AllowedMethod");
    let origins = one_wildcard("AllowedOrigin", texts(rule, "AllowedOrigin"))?;
    if methods.is_empty() || origins.is_empty() {
        return Err(malformed());
    }
    if let Some(method) = methods
        .iter()
        .find(|method| !METHODS.contains(&method.as_str()))
    {
        return Err(invalid_request(&format!(
            "Found unsupported HTTP method in CORS config. Unsupported method is {method}"
        )));
    }
    let max_age = rule
        .text_of("MaxAgeSeconds")
        .map(|age| age.trim().to_string());
    if max_age
        .as_ref()
        .is_some_and(|age| age.is_empty() || !age.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return Err(malformed());
    }
    Ok(Rule {
        methods,
        origins,
        headers: one_wildcard("AllowedHeader", texts(rule, "AllowedHeader"))?
            .into_iter()
            .map(|header| header.to_ascii_lowercase())
            .collect(),
        expose: texts(rule, "ExposeHeader"),
        max_age,
    })
}

/// The rules of a `CORSConfiguration` document, checked.
pub fn parse_cors(body: &str) -> S3Result<Vec<Rule>> {
    let root = parse(body).map_err(|_| malformed())?;
    if root.name != "CORSConfiguration"
        || root.children.is_empty()
        || root.children.len() > MAX_RULES
    {
        return Err(malformed());
    }
    root.children.iter().map(parse_rule).collect()
}

fn origin_match<'a>(rule: &'a Rule, origin: &str) -> Option<&'a str> {
    rule.origins
        .iter()
        .find(|pattern| wildcard_match(pattern, origin))
        .map(String::as_str)
}

/// The headers a matched rule answers with, but `Access-Control-Allow-Headers`.
fn rule_headers(rule: &Rule, pattern: &str, origin: &str) -> Vec<(String, String)> {
    let any = pattern == "*";
    let mut headers = vec![
        (
            "Access-Control-Allow-Origin".to_string(),
            if any { "*" } else { origin }.to_string(),
        ),
        (
            "Access-Control-Allow-Methods".to_string(),
            rule.methods.join(", "),
        ),
    ];
    if !rule.expose.is_empty() {
        headers.push((
            "Access-Control-Expose-Headers".into(),
            rule.expose.join(", "),
        ));
    }
    if let Some(age) = &rule.max_age {
        headers.push(("Access-Control-Max-Age".into(), age.clone()));
    }
    if !any {
        headers.push(("Access-Control-Allow-Credentials".into(), "true".into()));
    }
    headers.push(("Vary".into(), VARY.into()));
    headers
}

/// The headers of a preflight that `rules` allow, for `origin`, `method`
/// (`Access-Control-Request-Method`) and `requested`
/// (`Access-Control-Request-Headers`); `AccessForbidden` otherwise.
pub fn preflight(
    rules: &[Rule],
    origin: &str,
    method: &str,
    requested: Option<&str>,
) -> S3Result<Vec<(String, String)>> {
    let names: Vec<&str> = requested
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .collect();
    for rule in rules {
        let Some(pattern) = origin_match(rule, origin) else {
            continue;
        };
        if !rule.methods.iter().any(|allowed| allowed == method) {
            continue;
        }
        let covered = names.iter().all(|name| {
            let name = name.to_ascii_lowercase();
            rule.headers
                .iter()
                .any(|allowed| wildcard_match(allowed, &name))
        });
        if !covered {
            continue;
        }
        let mut headers = rule_headers(rule, pattern, origin);
        if !names.is_empty() {
            headers.insert(2, ("Access-Control-Allow-Headers".into(), names.join(", ")));
        }
        return Ok(headers);
    }
    Err(forbidden())
}

/// The CORS headers of an actual request from `origin` with `method`: none
/// when no rule matches.
pub fn actual_headers(rules: &[Rule], origin: &str, method: &str) -> Vec<(String, String)> {
    rules
        .iter()
        .find_map(|rule| {
            let pattern = origin_match(rule, origin)?;
            rule.methods
                .iter()
                .any(|allowed| allowed == method)
                .then(|| rule_headers(rule, pattern, origin))
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIG: &str = "<CORSConfiguration><CORSRule><AllowedOrigin>https://*.example.com\
        </AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod>\
        <AllowedHeader>x-amz-*</AllowedHeader><ExposeHeader>ETag</ExposeHeader>\
        <MaxAgeSeconds>60</MaxAgeSeconds></CORSRule><CORSRule><AllowedOrigin>*</AllowedOrigin>\
        <AllowedMethod>GET</AllowedMethod></CORSRule></CORSConfiguration>";

    fn value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
        headers
            .iter()
            .find(|(header, _)| header == name)
            .map(|(_, value)| value.as_str())
    }

    #[test]
    fn answers_preflights_and_actual_requests() {
        let rules = parse_cors(CONFIG).unwrap();
        let origin = "https://app.example.com";
        let headers = preflight(&rules, origin, "PUT", Some("X-Amz-Date, x-amz-meta-a")).unwrap();
        assert_eq!(value(&headers, "Access-Control-Allow-Origin"), Some(origin));
        assert_eq!(
            value(&headers, "Access-Control-Allow-Methods"),
            Some("GET, PUT")
        );
        assert_eq!(
            value(&headers, "Access-Control-Allow-Headers"),
            Some("X-Amz-Date, x-amz-meta-a")
        );
        assert_eq!(value(&headers, "Access-Control-Max-Age"), Some("60"));
        assert_eq!(
            value(&headers, "Access-Control-Allow-Credentials"),
            Some("true")
        );
        assert_eq!(
            preflight(&rules, origin, "PUT", Some("Authorization"))
                .unwrap_err()
                .code,
            "AccessForbidden"
        );
        assert_eq!(
            preflight(&rules, "https://other", "PUT", None)
                .unwrap_err()
                .code,
            "AccessForbidden"
        );
        let any = preflight(&rules, "https://other", "GET", None).unwrap();
        assert_eq!(value(&any, "Access-Control-Allow-Origin"), Some("*"));
        assert_eq!(value(&any, "Access-Control-Allow-Credentials"), None);
        assert_eq!(actual_headers(&rules, origin, "DELETE"), Vec::new());
        assert_eq!(
            value(
                &actual_headers(&rules, origin, "GET"),
                "Access-Control-Expose-Headers"
            ),
            Some("ETag")
        );
    }

    #[test]
    fn rejects_bad_configurations() {
        let bad = |body: &str| parse_cors(body).unwrap_err().code;
        assert_eq!(bad("<CORSConfiguration/>"), "MalformedXML");
        assert_eq!(
            bad("<CORSConfiguration><CORSRule><AllowedOrigin>*</AllowedOrigin></CORSRule></CORSConfiguration>"),
            "MalformedXML"
        );
        assert_eq!(
            bad("<CORSConfiguration><CORSRule><AllowedOrigin>*</AllowedOrigin><AllowedMethod>PATCH</AllowedMethod></CORSRule></CORSConfiguration>"),
            "InvalidRequest"
        );
        assert_eq!(
            bad("<CORSConfiguration><CORSRule><AllowedOrigin>*.*</AllowedOrigin><AllowedMethod>GET</AllowedMethod></CORSRule></CORSConfiguration>"),
            "InvalidRequest"
        );
        assert!(wildcard_match("a*z", "abcz"));
        assert!(!wildcard_match("a*z", "az0"));
    }
}
