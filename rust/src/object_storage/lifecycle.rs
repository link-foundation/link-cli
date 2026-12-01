//! Bucket lifecycle rules (`docs/case-studies/issue-216/features-spec.md`,
//! section 2.4): the `LifecycleConfiguration` document, checked when it is
//! put, and the pass that applies its enabled rules on the maintenance tick.

use super::features::{self, malformed, read_config, Version};
use super::tags::{tags_of, Tags};
use super::time::parse_iso8601;
use super::xml::{parse, Element};
use super::{ObjectStore, S3Error, S3Result};

const MAX_RULES: usize = 1000;
const RULE_ELEMENTS: [&str; 9] = [
    "ID",
    "Status",
    "Prefix",
    "Filter",
    "Expiration",
    "NoncurrentVersionExpiration",
    "AbortIncompleteMultipartUpload",
    "Transition",
    "NoncurrentVersionTransition",
];
const FILTER_ELEMENTS: [&str; 4] = [
    "Prefix",
    "Tag",
    "ObjectSizeGreaterThan",
    "ObjectSizeLessThan",
];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Filter {
    pub prefix: String,
    pub tags: Tags,
    pub greater: Option<u64>,
    pub less: Option<u64>,
}

impl Filter {
    /// Whether it selects a version of `key` of `size` bytes with `tags`.
    pub fn selects(&self, key: &str, size: u64, tags: &Tags) -> bool {
        key.starts_with(&self.prefix)
            && self.greater.is_none_or(|greater| size > greater)
            && self.less.is_none_or(|less| size < less)
            && self.tags.iter().all(|tag| tags.contains(tag))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Expiration {
    pub days: Option<u64>,
    pub date: Option<u64>,
    pub marker: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rule {
    pub id: String,
    pub enabled: bool,
    pub filter: Filter,
    pub expiration: Option<Expiration>,
    /// `NoncurrentDays` and `NewerNoncurrentVersions`.
    pub noncurrent: Option<(u64, usize)>,
    pub abort: Option<u64>,
}

fn text(element: &Element, name: &str) -> Option<String> {
    element.text_of(name).map(|text| text.trim().to_string())
}

/// The children of `element` are among `names`, each at most once but
/// those in `repeated`.
fn only(element: &Element, names: &[&str], repeated: &[&str]) -> S3Result<()> {
    let mut seen: Vec<&str> = Vec::new();
    for child in &element.children {
        let name = child.name.as_str();
        if !names.contains(&name) || (seen.contains(&name) && !repeated.contains(&name)) {
            return Err(malformed());
        }
        seen.push(name);
    }
    Ok(())
}

/// A positive whole number of days, `None` when absent.
fn days(element: &Element, name: &str, action: &str) -> S3Result<Option<u64>> {
    let Some(text) = text(element, name) else {
        return Ok(None);
    };
    let value: i64 = text.parse().map_err(|_| malformed())?;
    if value <= 0 {
        return Err(S3Error::invalid_argument(&format!(
            "'{name}' for {action} action must be a positive integer"
        )));
    }
    Ok(Some(value as u64))
}

fn size(element: &Element, name: &str) -> S3Result<Option<u64>> {
    text(element, name)
        .map(|text| text.parse().map_err(|_| malformed()))
        .transpose()
}

fn conditions(element: &Element) -> S3Result<Filter> {
    only(element, &FILTER_ELEMENTS, &["Tag"])?;
    let mut tags = Tags::new();
    for tag in element.all("Tag") {
        only(tag, &["Key", "Value"], &[])?;
        let key = tag.text_of("Key").ok_or_else(malformed)?;
        tags.push((
            key.to_string(),
            tag.text_of("Value").unwrap_or("").to_string(),
        ));
    }
    Ok(Filter {
        prefix: element.text_of("Prefix").unwrap_or("").to_string(),
        tags,
        greater: size(element, "ObjectSizeGreaterThan")?,
        less: size(element, "ObjectSizeLessThan")?,
    })
}

fn filter_of(rule: &Element) -> S3Result<Filter> {
    match (rule.text_of("Prefix"), rule.child("Filter")) {
        (Some(prefix), None) => Ok(Filter {
            prefix: prefix.to_string(),
            ..Filter::default()
        }),
        (None, Some(filter)) => {
            if filter.children.len() > 1 {
                return Err(malformed());
            }
            match filter.child("And") {
                Some(and) => conditions(and),
                None => conditions(filter),
            }
        }
        _ => Err(malformed()),
    }
}

fn parse_date(text: &str) -> Option<u64> {
    parse_iso8601(text).or_else(|| parse_iso8601(&format!("{text}T00:00:00Z")))
}

fn expiration_of(rule: &Element) -> S3Result<Option<Expiration>> {
    let Some(element) = rule.child("Expiration") else {
        return Ok(None);
    };
    only(element, &["Days", "Date", "ExpiredObjectDeleteMarker"], &[])?;
    if element.children.len() != 1 {
        return Err(malformed());
    }
    let date = match text(element, "Date") {
        Some(date) => Some(parse_date(&date).ok_or_else(malformed)?),
        None => None,
    };
    let marker = match text(element, "ExpiredObjectDeleteMarker").as_deref() {
        None | Some("false") => false,
        Some("true") => true,
        Some(_) => return Err(malformed()),
    };
    Ok(Some(Expiration {
        days: days(element, "Days", "Expiration")?,
        date,
        marker,
    }))
}

fn noncurrent_of(rule: &Element) -> S3Result<Option<(u64, usize)>> {
    let Some(element) = rule.child("NoncurrentVersionExpiration") else {
        return Ok(None);
    };
    const ACTION: &str = "NoncurrentVersionExpiration";
    only(element, &["NoncurrentDays", "NewerNoncurrentVersions"], &[])?;
    let after = days(element, "NoncurrentDays", ACTION)?.ok_or_else(malformed)?;
    let keep = days(element, "NewerNoncurrentVersions", ACTION)?.unwrap_or(0);
    Ok(Some((after, keep as usize)))
}

fn abort_of(rule: &Element) -> S3Result<Option<u64>> {
    let Some(element) = rule.child("AbortIncompleteMultipartUpload") else {
        return Ok(None);
    };
    only(element, &["DaysAfterInitiation"], &[])?;
    let after = days(
        element,
        "DaysAfterInitiation",
        "AbortIncompleteMultipartUpload",
    )?;
    after.ok_or_else(malformed).map(Some)
}

fn rule_of(rule: &Element) -> S3Result<Rule> {
    if rule.name != "Rule" {
        return Err(malformed());
    }
    only(
        rule,
        &RULE_ELEMENTS,
        &["Transition", "NoncurrentVersionTransition"],
    )?;
    let enabled = match text(rule, "Status").as_deref() {
        Some("Enabled") => true,
        Some("Disabled") => false,
        _ => return Err(malformed()),
    };
    if !rule
        .children
        .iter()
        .any(|child| RULE_ELEMENTS[4..].contains(&child.name.as_str()))
    {
        return Err(malformed());
    }
    Ok(Rule {
        id: rule.text_of("ID").unwrap_or("").to_string(),
        enabled,
        filter: filter_of(rule)?,
        expiration: expiration_of(rule)?,
        noncurrent: noncurrent_of(rule)?,
        abort: abort_of(rule)?,
    })
}

/// The rules of a `LifecycleConfiguration` document, checked.
pub fn parse_lifecycle(body: &str) -> S3Result<Vec<Rule>> {
    let root = parse(body).map_err(|_| malformed())?;
    if root.name != "LifecycleConfiguration"
        || root.children.is_empty()
        || root.children.len() > MAX_RULES
    {
        return Err(malformed());
    }
    root.children.iter().map(rule_of).collect()
}

/// Applies the lifecycle rules of every bucket of `store` (the store below
/// the features) at `now`, with days of `day` ms.
pub fn run(store: &mut dyn ObjectStore, now: u64, day: u64) -> S3Result<()> {
    for bucket in store.list_buckets()? {
        let Some(document) = read_config(store, &bucket.name, "lifecycle")? else {
            continue;
        };
        let Ok(rules) = parse_lifecycle(&String::from_utf8_lossy(&document)) else {
            continue;
        };
        if let Err(error) = apply(store, &bucket.name, &rules, now, day) {
            eprintln!("lifecycle: s3://{}: {error}", bucket.name);
        }
    }
    Ok(())
}

fn tags(version: &Version) -> Tags {
    tags_of(&version.info.meta)
}

/// Applies the enabled `rules` to `bucket`.
pub fn apply(
    store: &mut dyn ObjectStore,
    bucket: &str,
    rules: &[Rule],
    now: u64,
    day: u64,
) -> S3Result<()> {
    let old = |time: u64, count: u64| now.saturating_sub(time) >= count.saturating_mul(day);
    for rule in rules.iter().filter(|rule| rule.enabled) {
        let filter = &rule.filter;
        if rule.expiration.is_some() || rule.noncurrent.is_some() {
            let listing = features::list_versions(store, bucket, &filter.prefix, false)?;
            let mut groups: Vec<Vec<Version>> = Vec::new();
            for version in listing {
                match groups.last_mut() {
                    Some(group) if group[0].key == version.key => group.push(version),
                    _ => groups.push(vec![version]),
                }
            }
            for versions in groups {
                let latest = &versions[0];
                let key = latest.key.clone();
                if let Some(expiration) = &rule.expiration {
                    let selected =
                        !latest.marker && filter.selects(&key, latest.info.size, &tags(latest));
                    let due = expiration
                        .days
                        .is_some_and(|days| old(latest.modified, days))
                        || expiration.date.is_some_and(|date| now >= date);
                    if selected && due {
                        features::delete(store, bucket, &key, None)?;
                        continue;
                    }
                    if expiration.marker && latest.marker && versions.len() == 1 {
                        features::delete(store, bucket, &key, Some(&latest.vid))?;
                        continue;
                    }
                }
                let Some((after, keep)) = rule.noncurrent else {
                    continue;
                };
                for at in (1 + keep)..versions.len() {
                    let version = &versions[at];
                    if !old(versions[at - 1].modified, after)
                        || !filter.selects(&key, version.info.size, &tags(version))
                    {
                        continue;
                    }
                    features::delete(store, bucket, &key, Some(&version.vid))?;
                }
            }
        }
        let Some(after) = rule.abort else {
            continue;
        };
        for upload in store.list_uploads(bucket)? {
            if upload.key.starts_with(&filter.prefix) && old(upload.initiated, after) {
                store.abort_upload(bucket, &upload.key, &upload.upload_id)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_checks_rules() {
        let rules = parse_lifecycle(
            "<LifecycleConfiguration><Rule><ID>a</ID><Status>Enabled</Status>\
             <Filter><And><Prefix>logs/</Prefix><Tag><Key>k</Key><Value>v</Value></Tag>\
             </And></Filter><Expiration><Days>3</Days></Expiration>\
             <NoncurrentVersionExpiration><NoncurrentDays>1</NoncurrentDays>\
             <NewerNoncurrentVersions>2</NewerNoncurrentVersions></NoncurrentVersionExpiration>\
             <AbortIncompleteMultipartUpload><DaysAfterInitiation>7</DaysAfterInitiation>\
             </AbortIncompleteMultipartUpload></Rule></LifecycleConfiguration>",
        )
        .unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].filter.prefix, "logs/");
        assert_eq!(rules[0].filter.tags, [("k".into(), "v".into())]);
        assert_eq!(rules[0].expiration.as_ref().unwrap().days, Some(3));
        assert_eq!(rules[0].noncurrent, Some((1, 2)));
        assert_eq!(rules[0].abort, Some(7));
        let legacy = parse_lifecycle(
            "<LifecycleConfiguration><Rule><Prefix></Prefix><Status>Disabled</Status>\
             <Expiration><Date>2030-01-01T00:00:00Z</Date></Expiration></Rule>\
             </LifecycleConfiguration>",
        )
        .unwrap();
        assert!(!legacy[0].enabled);
        let bad = |body: &str| parse_lifecycle(body).unwrap_err().code;
        assert_eq!(bad("<LifecycleConfiguration/>"), "MalformedXML");
        assert_eq!(
            bad("<LifecycleConfiguration><Rule><Status>Enabled</Status><Prefix/></Rule></LifecycleConfiguration>"),
            "MalformedXML"
        );
        assert_eq!(
            bad("<LifecycleConfiguration><Rule><Status>On</Status><Prefix/><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>"),
            "MalformedXML"
        );
        assert_eq!(
            bad("<LifecycleConfiguration><Rule><Status>Enabled</Status><Prefix/><Expiration><Days>0</Days></Expiration></Rule></LifecycleConfiguration>"),
            "InvalidArgument"
        );
        assert_eq!(
            bad("<LifecycleConfiguration><Rule><Status>Enabled</Status><Bogus/><Prefix/><Expiration><Days>1</Days></Expiration></Rule></LifecycleConfiguration>"),
            "MalformedXML"
        );
    }

    #[test]
    fn filters_select_by_prefix_size_and_tags() {
        let filter = Filter {
            prefix: "a/".into(),
            tags: vec![("k".into(), "v".into())],
            greater: Some(1),
            less: Some(10),
        };
        let tags: Tags = vec![("k".into(), "v".into()), ("x".into(), "y".into())];
        assert!(filter.selects("a/b", 5, &tags));
        assert!(!filter.selects("b/b", 5, &tags));
        assert!(!filter.selects("a/b", 1, &tags));
        assert!(!filter.selects("a/b", 10, &tags));
        assert!(!filter.selects("a/b", 5, &Tags::new()));
    }
}
