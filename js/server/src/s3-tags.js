// Object and bucket tags (issue #216, features-spec.md section 2.2): the
// `x-amz-tagging` header, the `Tagging` XML and the `clink-tagging`
// metadata entry, an `application/x-www-form-urlencoded` string sorted by key.

import { compareText, S3Error } from './s3-store.js';
import { malformed, Writer } from './s3-xml.js';

/** The most tags an object has. */
export const MAX_OBJECT_TAGS = 10;
/** The most tags a bucket has. */
export const MAX_BUCKET_TAGS = 50;

const invalid = (message) => new S3Error('InvalidTag', 400, message);

/** Checks the S3 limits: the count, the key and value lengths, distinct keys. */
export function validateTags(tags, max) {
  if (tags.length > max) throw invalid(`Object tags cannot be greater than ${max}`);
  const seen = new Set();
  for (const [key, value] of tags) {
    if (key.length === 0 || key.length > 128) {
      throw invalid('The TagKey you have provided is invalid');
    }
    if (value.length > 256) throw invalid('The TagValue you have provided is invalid');
    if (seen.has(key)) throw invalid('Cannot provide multiple Tags with the same key');
    seen.add(key);
  }
  return tags;
}

/** The tags of a form-encoded string (`clink-tagging` or `x-amz-tagging`); none for `null`. */
export function decodeTags(text) {
  if (text === null || text === '') return [];
  return [...new URLSearchParams(text)];
}

/** The `clink-tagging` value of `tags`: sorted by key, form-encoded. */
export function encodeTags(tags) {
  const sorted = [...tags].sort((left, right) => compareText(left[0], right[0]));
  return new URLSearchParams(sorted).toString();
}

/** The tags of an `x-amz-tagging` header, validated. */
export const parseTagHeader = (text) => validateTags(decodeTags(text), MAX_OBJECT_TAGS);

/** The tags of a `Tagging/TagSet/Tag{Key,Value}` document, validated against `max`. */
export function parseTagXml(root, max) {
  const set = root.child('TagSet');
  if (root.name !== 'Tagging' || set === null) throw malformed();
  const tags = set.children.map((tag) => {
    const key = tag.textOf('Key');
    if (tag.name !== 'Tag' || key === null) throw malformed();
    return [key, tag.textOf('Value') ?? ''];
  });
  return validateTags(tags, max);
}

/** The `Tagging` document of `tags`. */
export function tagXml(tags) {
  const xml = new Writer('Tagging').start('TagSet');
  for (const [key, value] of tags) xml.start('Tag').leaf('Key', key).leaf('Value', value).end();
  return xml.finish();
}
