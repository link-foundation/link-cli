//! The little XML S3 speaks: escaping for responses and a small element
//! tree parser for request bodies (`CompleteMultipartUpload`, `Delete`) and
//! for the responses [`S3ClientStore`](super::S3ClientStore) reads.

use super::{S3Error, S3Result};

/// Escapes text for an XML element or attribute.
pub fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            '\r' => escaped.push_str("&#13;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

/// `<name>escaped text</name>`.
pub fn element(name: &str, text: &str) -> String {
    format!("<{name}>{}</{name}>", escape(text))
}

/// An XML document builder for responses.
pub struct Writer {
    text: String,
    open: Vec<String>,
}

pub const DECLARATION: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n";
pub const NAMESPACE: &str = "http://s3.amazonaws.com/doc/2006-03-01/";

impl Writer {
    /// A document whose root element carries the S3 namespace.
    pub fn new(root: &str) -> Self {
        let mut writer = Self {
            text: String::from(DECLARATION),
            open: Vec::new(),
        };
        writer
            .text
            .push_str(&format!("<{root} xmlns=\"{NAMESPACE}\">"));
        writer.open.push(root.to_string());
        writer
    }

    pub fn start(&mut self, name: &str) -> &mut Self {
        self.text.push_str(&format!("<{name}>"));
        self.open.push(name.to_string());
        self
    }

    pub fn end(&mut self) -> &mut Self {
        if let Some(name) = self.open.pop() {
            self.text.push_str(&format!("</{name}>"));
        }
        self
    }

    pub fn leaf(&mut self, name: &str, text: impl AsRef<str>) -> &mut Self {
        self.text.push_str(&element(name, text.as_ref()));
        self
    }

    /// Appends already-escaped markup.
    pub fn raw(&mut self, markup: &str) -> &mut Self {
        self.text.push_str(markup);
        self
    }

    pub fn finish(mut self) -> String {
        while !self.open.is_empty() {
            self.end();
        }
        self.text
    }
}

/// A parsed element: its local name (no namespace prefix), its children
/// and its text.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Element {
    pub name: String,
    pub children: Vec<Element>,
    pub text: String,
}

impl Element {
    pub fn child(&self, name: &str) -> Option<&Element> {
        self.children.iter().find(|child| child.name == name)
    }

    pub fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Element> + 'a {
        self.children.iter().filter(move |child| child.name == name)
    }

    /// The text of the first child named `name`.
    pub fn text_of(&self, name: &str) -> Option<&str> {
        self.child(name).map(|child| child.text.as_str())
    }
}

fn malformed() -> S3Error {
    S3Error::new(
        "MalformedXML",
        400,
        "The XML you provided was not well-formed or did not validate against our published schema.",
    )
}

fn unescape(text: &str) -> S3Result<String> {
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        result.push_str(&rest[..at]);
        let end = rest[at..].find(';').ok_or_else(malformed)? + at;
        let entity = &rest[at + 1..end];
        let character = match entity {
            "amp" => '&',
            "lt" => '<',
            "gt" => '>',
            "quot" => '"',
            "apos" => '\'',
            _ => {
                let code = if let Some(hex) = entity.strip_prefix("#x") {
                    u32::from_str_radix(hex, 16).ok()
                } else if let Some(decimal) = entity.strip_prefix('#') {
                    decimal.parse().ok()
                } else {
                    None
                };
                code.and_then(char::from_u32).ok_or_else(malformed)?
            }
        };
        result.push(character);
        rest = &rest[end + 1..];
    }
    result.push_str(rest);
    Ok(result)
}

fn local_name(tag: &str) -> &str {
    let name = tag.split_whitespace().next().unwrap_or("");
    name.rsplit(':').next().unwrap_or(name)
}

/// Parses a document into its root element. Declarations, comments and
/// processing instructions are skipped; attributes are ignored, as S3
/// bodies carry their data in elements.
pub fn parse(document: &str) -> S3Result<Element> {
    let mut stack: Vec<Element> = vec![Element::default()];
    let mut rest = document;
    while let Some(at) = rest.find('<') {
        let text = &rest[..at];
        if let Some(top) = stack.last_mut() {
            top.text.push_str(&unescape(text)?);
        }
        rest = &rest[at..];
        if let Some(body) = rest.strip_prefix("<![CDATA[") {
            let end = body.find("]]>").ok_or_else(malformed)?;
            if let Some(top) = stack.last_mut() {
                top.text.push_str(&body[..end]);
            }
            rest = &body[end + 3..];
            continue;
        }
        if rest.starts_with("<!--") {
            let end = rest.find("-->").ok_or_else(malformed)?;
            rest = &rest[end + 3..];
            continue;
        }
        let end = rest.find('>').ok_or_else(malformed)?;
        let tag = &rest[1..end];
        rest = &rest[end + 1..];
        if tag.starts_with('?') || tag.starts_with('!') {
            continue;
        }
        if let Some(name) = tag.strip_prefix('/') {
            let element = stack.pop().ok_or_else(malformed)?;
            if element.name != local_name(name) || stack.is_empty() {
                return Err(malformed());
            }
            stack
                .last_mut()
                .ok_or_else(malformed)?
                .children
                .push(element);
        } else if let Some(tag) = tag.strip_suffix('/') {
            let element = Element {
                name: local_name(tag).to_string(),
                ..Element::default()
            };
            stack
                .last_mut()
                .ok_or_else(malformed)?
                .children
                .push(element);
        } else {
            stack.push(Element {
                name: local_name(tag).to_string(),
                ..Element::default()
            });
        }
        if stack.len() > 64 {
            return Err(malformed());
        }
    }
    if stack.len() != 1 || !rest.trim().is_empty() {
        return Err(malformed());
    }
    let mut document = stack.pop().ok_or_else(malformed)?;
    if document.children.len() != 1 {
        return Err(malformed());
    }
    Ok(document.children.remove(0))
}

/// The XML body of an error response.
pub fn error_body(error: &S3Error, resource: &str, request_id: &str) -> String {
    format!(
        "{DECLARATION}<Error><Code>{}</Code><Message>{}</Message><Resource>{}</Resource><RequestId>{}</RequestId></Error>",
        escape(&error.code),
        escape(&error.message),
        escape(resource),
        escape(request_id)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_what_it_writes() {
        let mut writer = Writer::new("CompleteMultipartUpload");
        writer
            .start("Part")
            .leaf("PartNumber", "1")
            .leaf("ETag", "\"a&b<c>\"")
            .end();
        let root = parse(&writer.finish()).unwrap();
        assert_eq!(root.name, "CompleteMultipartUpload");
        let part = root.child("Part").unwrap();
        assert_eq!(part.text_of("PartNumber"), Some("1"));
        assert_eq!(part.text_of("ETag"), Some("\"a&b<c>\""));
    }

    #[test]
    fn handles_prefixes_comments_cdata_and_empty_elements() {
        let root = parse(
            "<?xml version=\"1.0\"?><!-- c --><s3:Delete xmlns:s3=\"x\"><Quiet>true</Quiet>\
             <Object><Key><![CDATA[a<b]]></Key></Object><Object><Key>&#x41;&#66;</Key></Object><Empty/></s3:Delete>",
        )
        .unwrap();
        assert_eq!(root.name, "Delete");
        let keys: Vec<_> = root
            .all("Object")
            .map(|object| object.text_of("Key").unwrap().to_string())
            .collect();
        assert_eq!(keys, ["a<b", "AB"]);
        assert!(root.child("Empty").is_some());
    }

    #[test]
    fn rejects_malformed_documents() {
        for document in ["<a>", "<a></b>", "<a/><b/>", "", "<a>&bogus;</a>", "text"] {
            assert_eq!(
                parse(document).unwrap_err().code,
                "MalformedXML",
                "{document}"
            );
        }
    }
}
