//! Descriptors: the metadata of an object, a part or an upload as one
//! string, the name of a link, so equal metadata is one link.
//!
//! A descriptor is `field=value` pairs joined by `&`, sorted, each side
//! percent-encoded as in URIs: `etag=9a0364b9...&size=11&type=text%2Fplain`.

use super::{ObjectInfo, ObjectMeta, Part, S3Error, S3Result};

/// Percent-encodes everything but the unreserved characters of RFC 3986,
/// and `/` too when `keep_slash`: the encoding of Signature Version 4.
pub fn percent_encode(text: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'~')
            || (keep_slash && byte == b'/')
        {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Decodes `%XX` escapes, and `+` as a space when `plus_is_space`.
pub fn percent_decode(text: &str, plus_is_space: bool) -> S3Result<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'%' => {
                let hex = text
                    .get(at + 1..at + 3)
                    .and_then(|hex| u8::from_str_radix(hex, 16).ok())
                    .ok_or_else(|| S3Error::invalid_argument("Bad percent-encoding."))?;
                out.push(hex);
                at += 3;
            }
            b'+' if plus_is_space => {
                out.push(b' ');
                at += 1;
            }
            byte => {
                out.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8(out).map_err(|_| S3Error::invalid_argument("Not UTF-8."))
}

/// An ordered set of fields.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Descriptor {
    fields: Vec<(String, String)>,
}

impl Descriptor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with(mut self, field: &str, value: impl ToString) -> Self {
        self.set(field, value);
        self
    }

    pub fn set(&mut self, field: &str, value: impl ToString) {
        let value = value.to_string();
        match self
            .fields
            .binary_search_by(|(name, _)| name.as_str().cmp(field))
        {
            Ok(at) => self.fields[at].1 = value,
            Err(at) => self.fields.insert(at, (field.to_string(), value)),
        }
    }

    pub fn get(&self, field: &str) -> Option<&str> {
        self.fields
            .binary_search_by(|(name, _)| name.as_str().cmp(field))
            .ok()
            .map(|at| self.fields[at].1.as_str())
    }

    pub fn number(&self, field: &str) -> u64 {
        self.get(field)
            .and_then(|value| value.parse().ok())
            .unwrap_or(0)
    }

    pub fn fields(&self) -> &[(String, String)] {
        &self.fields
    }

    pub fn encode(&self) -> String {
        self.fields
            .iter()
            .map(|(name, value)| {
                format!(
                    "{}={}",
                    percent_encode(name, false),
                    percent_encode(value, false)
                )
            })
            .collect::<Vec<_>>()
            .join("&")
    }

    pub fn decode(text: &str) -> S3Result<Self> {
        let mut descriptor = Self::new();
        for pair in text.split('&').filter(|pair| !pair.is_empty()) {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            descriptor.set(&percent_decode(name, false)?, percent_decode(value, false)?);
        }
        Ok(descriptor)
    }

    /// Adds the metadata of `meta` as `type`, `meta.<name>` and
    /// `header.<name>` fields.
    pub fn with_meta(mut self, meta: &ObjectMeta) -> Self {
        if let Some(content_type) = &meta.content_type {
            self.set("type", content_type);
        }
        for (name, value) in &meta.user {
            self.set(&format!("meta.{name}"), value);
        }
        for (name, value) in &meta.headers {
            self.set(&format!("header.{name}"), value);
        }
        self
    }

    pub fn meta(&self) -> ObjectMeta {
        let mut meta = ObjectMeta {
            content_type: self.get("type").map(str::to_string),
            ..ObjectMeta::default()
        };
        for (name, value) in &self.fields {
            if let Some(name) = name.strip_prefix("meta.") {
                meta.user.push((name.to_string(), value.clone()));
            } else if let Some(name) = name.strip_prefix("header.") {
                meta.headers.push((name.to_string(), value.clone()));
            }
        }
        meta
    }

    pub fn with_parts(mut self, parts: &[Part]) -> Self {
        let text = parts
            .iter()
            .map(|part| format!("{}:{}", part.blob, part.size))
            .collect::<Vec<_>>()
            .join(",");
        self.set("parts", text);
        self
    }

    pub fn parts(&self) -> Vec<Part> {
        self.get("parts")
            .unwrap_or("")
            .split(',')
            .filter_map(|part| {
                let (blob, size) = part.split_once(':')?;
                Some(Part {
                    blob: blob.to_string(),
                    size: size.parse().ok()?,
                })
            })
            .collect()
    }

    /// The descriptor of an object version.
    pub fn of_object(info: &ObjectInfo) -> Self {
        Self::new()
            .with("kind", "object")
            .with("size", info.size)
            .with("etag", &info.etag)
            .with("modified", info.last_modified)
            .with_meta(&info.meta)
            .with_parts(&info.parts)
    }

    pub fn to_object(&self, key: &str) -> ObjectInfo {
        ObjectInfo {
            key: key.to_string(),
            size: self.number("size"),
            etag: self.get("etag").unwrap_or("").to_string(),
            last_modified: self.number("modified"),
            meta: self.meta(),
            parts: self.parts(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descriptors_round_trip_and_sort() {
        let meta = ObjectMeta {
            content_type: Some("text/plain; charset=utf-8".into()),
            user: vec![("a&b".into(), "x=y z".into())],
            headers: vec![("cache-control".into(), "no-cache".into())],
        };
        let info = ObjectInfo {
            key: "k".into(),
            size: 3,
            etag: "abc".into(),
            last_modified: 7,
            meta: meta.clone(),
            parts: vec![Part {
                blob: "ff".into(),
                size: 3,
            }],
        };
        let text = Descriptor::of_object(&info).encode();
        assert!(text.starts_with("etag=abc&header.cache-control=no-cache&kind=object"));
        let back = Descriptor::decode(&text).unwrap();
        assert_eq!(back.to_object("k"), info);
        assert_eq!(back.number("missing"), 0);
        assert!(Descriptor::decode("a=%zz").is_err());
        assert_eq!(Descriptor::decode("flag").unwrap().get("flag"), Some(""));
    }

    #[test]
    fn percent_coding_follows_sigv4() {
        assert_eq!(percent_encode("a b/c~", true), "a%20b/c~");
        assert_eq!(percent_encode("a b/c", false), "a%20b%2Fc");
        assert_eq!(percent_decode("a+b%2F", true).unwrap(), "a b/");
        assert_eq!(percent_decode("a+b", false).unwrap(), "a+b");
        assert!(percent_decode("%ff", false).is_err());
        assert!(percent_decode("%2", false).is_err());
    }
}
