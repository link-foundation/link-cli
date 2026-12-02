//! Object and bucket tags (`docs/case-studies/issue-216/features-spec.md`,
//! section 2.2): kept in the `clink-tagging` meta entry as a sorted
//! urlencoded string.

use super::descriptor::percent_decode;
use super::features::{malformed, TAGGING};
use super::xml::{parse, Writer};
use super::{ObjectMeta, S3Error, S3Result};

pub type Tags = Vec<(String, String)>;

pub fn invalid_tag(message: &str) -> S3Error {
    S3Error::new("InvalidTag", 400, message)
}

pub fn validate_tags(tags: &Tags, max: usize) -> S3Result<()> {
    if tags.len() > max {
        return Err(invalid_tag(&format!(
            "Object tags cannot be greater than {max}"
        )));
    }
    for (at, (key, value)) in tags.iter().enumerate() {
        if key.is_empty() || key.chars().count() > 128 {
            return Err(invalid_tag("The TagKey you have provided is invalid"));
        }
        if value.chars().count() > 256 {
            return Err(invalid_tag("The TagValue you have provided is invalid"));
        }
        if tags[..at].iter().any(|(other, _)| other == key) {
            return Err(invalid_tag(
                "Cannot provide multiple Tags with the same key",
            ));
        }
    }
    Ok(())
}

/// The `x-amz-tagging` header form, `k=v&k2=v2`.
pub fn parse_tag_header(text: &str) -> S3Result<Tags> {
    let mut tags = Tags::new();
    for pair in text.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let decode = |text| percent_decode(text, true).map_err(|_| invalid_tag("Bad tag."));
        tags.push((decode(key)?, decode(value)?));
    }
    validate_tags(&tags, 10)?;
    Ok(tags)
}

/// A `Tagging/TagSet/Tag{Key,Value}` body.
pub fn parse_tagging(body: &str, max: usize) -> S3Result<Tags> {
    let root = parse(body).map_err(|_| malformed())?;
    let set = root
        .child("TagSet")
        .filter(|_| root.name == "Tagging")
        .ok_or_else(malformed)?;
    let mut tags = Tags::new();
    for tag in set.all("Tag") {
        let key = tag.text_of("Key").ok_or_else(malformed)?;
        tags.push((
            key.to_string(),
            tag.text_of("Value").unwrap_or("").to_string(),
        ));
    }
    validate_tags(&tags, max)?;
    Ok(tags)
}

/// The stored form: sorted by key, `application/x-www-form-urlencoded` as
/// `URLSearchParams` writes it (letters, digits and `*-._` stay, a space is
/// `+`), so every implementation stores the same text.
pub fn encode_tags(tags: &Tags) -> String {
    let mut tags = tags.clone();
    tags.sort_by(|a, b| a.0.cmp(&b.0));
    tags.iter()
        .map(|(key, value)| format!("{}={}", form_encode(key), form_encode(value)))
        .collect::<Vec<_>>()
        .join("&")
}

pub fn form_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b' ' => out.push('+'),
            b'*' | b'-' | b'.' | b'_' => out.push(byte as char),
            _ if byte.is_ascii_alphanumeric() => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

pub fn tags_of(meta: &ObjectMeta) -> Tags {
    meta.get(TAGGING)
        .map(|text| {
            text.split('&')
                .filter(|pair| !pair.is_empty())
                .filter_map(|pair| {
                    let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
                    Some((
                        percent_decode(key, true).ok()?,
                        percent_decode(value, true).ok()?,
                    ))
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn with_tags(mut meta: ObjectMeta, tags: &Tags) -> ObjectMeta {
    if tags.is_empty() {
        meta.remove(TAGGING);
    } else {
        meta.set(TAGGING, &encode_tags(tags));
    }
    meta
}

pub fn tagging_xml(tags: &Tags) -> String {
    let mut xml = Writer::new("Tagging");
    xml.start("TagSet");
    for (key, value) in tags {
        xml.start("Tag").leaf("Key", key).leaf("Value", value).end();
    }
    xml.finish()
}
