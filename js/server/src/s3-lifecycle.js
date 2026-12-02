// Bucket lifecycle rules (issue #216, features-spec.md section 2.4): the
// `LifecycleConfiguration` document, checked when it is put, and the pass
// that applies its enabled rules to a bucket on the maintenance tick.

import { trimRust } from './graphql-json.js';
import { S3Error } from './s3-store.js';
import { decodeTags } from './s3-tags.js';
import { malformed } from './s3-xml.js';

const MAX_RULES = 1000;
const RULE_ELEMENTS = [
  'ID',
  'Status',
  'Prefix',
  'Filter',
  'Expiration',
  'NoncurrentVersionExpiration',
  'AbortIncompleteMultipartUpload',
  'Transition',
  'NoncurrentVersionTransition',
];
const ACTIONS = RULE_ELEMENTS.slice(4);

const textOf = (element, name) => {
  const text = element.textOf(name);
  return text === null ? null : trimRust(text);
};

/** The only children of `element` are among `names`, each at most once (but `repeated`). */
function only(element, names, repeated = []) {
  const seen = new Set();
  for (const child of element.children) {
    if (!names.includes(child.name)) throw malformed();
    if (seen.has(child.name) && !repeated.includes(child.name)) throw malformed();
    seen.add(child.name);
  }
}

/** A whole number of days, positive, of `element`'s child `name`; `null` when it has none. */
function days(element, name, action) {
  const text = textOf(element, name);
  if (text === null) return null;
  if (!/^-?[0-9]+$/.test(text)) throw malformed();
  const value = Number(text);
  if (value <= 0) {
    throw S3Error.invalidArgument(`'${name}' for ${action} action must be a positive integer`);
  }
  return value;
}

function size(element, name) {
  const text = textOf(element, name);
  if (text === null) return null;
  if (!/^[0-9]+$/.test(text)) throw malformed();
  return Number(text);
}

function tagOf(tag) {
  only(tag, ['Key', 'Value']);
  const key = tag.textOf('Key');
  if (key === null) throw malformed();
  return [key, tag.textOf('Value') ?? ''];
}

/** `{ prefix, tags, greater, less }` of a filter element (`Filter` or `And`). */
function conditions(element, names) {
  only(element, names, ['Tag']);
  return {
    prefix: element.textOf('Prefix') ?? '',
    tags: element.all('Tag').map(tagOf),
    greater: size(element, 'ObjectSizeGreaterThan'),
    less: size(element, 'ObjectSizeLessThan'),
  };
}

const SINGLE = ['Prefix', 'Tag', 'ObjectSizeGreaterThan', 'ObjectSizeLessThan'];

function filterOf(rule) {
  const legacy = rule.textOf('Prefix');
  const filter = rule.child('Filter');
  if ((legacy === null) === (filter === null)) throw malformed();
  if (filter === null) return { prefix: legacy, tags: [], greater: null, less: null };
  if (filter.children.length > 1) throw malformed();
  const and = filter.child('And');
  if (and !== null) return conditions(and, SINGLE);
  return conditions(filter, SINGLE);
}

function expirationOf(rule) {
  const element = rule.child('Expiration');
  if (element === null) return null;
  only(element, ['Days', 'Date', 'ExpiredObjectDeleteMarker']);
  if (element.children.length !== 1) throw malformed();
  const date = textOf(element, 'Date');
  const at = date === null ? null : Date.parse(date);
  if (Number.isNaN(at)) throw malformed();
  const marker = textOf(element, 'ExpiredObjectDeleteMarker');
  if (marker !== null && marker !== 'true' && marker !== 'false') throw malformed();
  return { days: days(element, 'Days', 'Expiration'), date: at, marker: marker === 'true' };
}

function noncurrentOf(rule) {
  const element = rule.child('NoncurrentVersionExpiration');
  if (element === null) return null;
  only(element, ['NoncurrentDays', 'NewerNoncurrentVersions']);
  const after = days(element, 'NoncurrentDays', 'NoncurrentVersionExpiration');
  if (after === null) throw malformed();
  const newer = days(element, 'NewerNoncurrentVersions', 'NoncurrentVersionExpiration');
  return { days: after, keep: newer ?? 0 };
}

function abortOf(rule) {
  const element = rule.child('AbortIncompleteMultipartUpload');
  if (element === null) return null;
  only(element, ['DaysAfterInitiation']);
  const after = days(element, 'DaysAfterInitiation', 'AbortIncompleteMultipartUpload');
  if (after === null) throw malformed();
  return after;
}

function ruleOf(rule) {
  if (rule.name !== 'Rule') throw malformed();
  only(rule, RULE_ELEMENTS, ['Transition', 'NoncurrentVersionTransition']);
  const status = textOf(rule, 'Status');
  if (status !== 'Enabled' && status !== 'Disabled') throw malformed();
  if (!rule.children.some((child) => ACTIONS.includes(child.name))) throw malformed();
  return {
    id: rule.textOf('ID'),
    enabled: status === 'Enabled',
    filter: filterOf(rule),
    expiration: expirationOf(rule),
    noncurrent: noncurrentOf(rule),
    abort: abortOf(rule),
  };
}

/** The rules of a `LifecycleConfiguration` document, checked. */
export function parseLifecycle(root) {
  if (root.name !== 'LifecycleConfiguration') throw malformed();
  if (root.children.length === 0 || root.children.length > MAX_RULES) throw malformed();
  return root.children.map(ruleOf);
}

/** Whether a version (`{ key, size, tags }`) is one `filter` selects. */
export function selects(filter, version) {
  return (
    version.key.startsWith(filter.prefix) &&
    (filter.greater === null || version.size > filter.greater) &&
    (filter.less === null || version.size < filter.less) &&
    filter.tags.every(([key, value]) =>
      version.tags.some(([name, text]) => name === key && text === value),
    )
  );
}

/** The versions of `listing` (newest first per key, keys in order) grouped by key. */
function byKey(listing) {
  const groups = new Map();
  for (const version of listing) {
    if (!groups.has(version.key)) groups.set(version.key, []);
    groups.get(version.key).push(version);
  }
  return [...groups.values()];
}

const withTags = (version) => ({ ...version, tags: decodeTags(version.tagging) });

/**
 * Applies the enabled `rules` to `bucket` through `store` (a
 * `FeatureObjectStore`) at `now`, `day` milliseconds a day; `log` takes
 * one line per action.
 */
export async function applyLifecycle(store, bucket, rules, { now, day, log }) {
  for (const rule of rules.filter((candidate) => candidate.enabled)) {
    const name = rule.id ?? '';
    const { filter, expiration, noncurrent, abort } = rule;
    const old = (time, count) => now - time >= count * day;
    if (expiration !== null || noncurrent !== null) {
      const groups = byKey(await store.listVersions(bucket, filter.prefix));
      for (const versions of groups) {
        const [latest] = versions;
        const key = latest.key;
        if (expiration !== null && !latest.marker && selects(filter, withTags(latest))) {
          const due =
            (expiration.days !== null && old(latest.modified, expiration.days)) ||
            (expiration.date !== null && now >= expiration.date);
          if (due) {
            await store.deleteObject(bucket, key);
            log(`lifecycle: rule '${name}' expired s3://${bucket}/${key}`);
            continue;
          }
        }
        if (expiration?.marker && latest.marker && versions.length === 1) {
          await store.deleteObject(bucket, key, { versionId: latest.versionId });
          log(
            `lifecycle: rule '${name}' removed the expired delete marker of s3://${bucket}/${key}`,
          );
          continue;
        }
        if (noncurrent === null) continue;
        for (let at = 1 + noncurrent.keep; at < versions.length; at++) {
          const version = versions[at];
          if (!old(versions[at - 1].modified, noncurrent.days)) continue;
          if (!selects(filter, withTags(version))) continue;
          await store.deleteObject(bucket, key, { versionId: version.versionId });
          log(
            `lifecycle: rule '${name}' deleted noncurrent version ${version.versionId} of s3://${bucket}/${key}`,
          );
        }
      }
    }
    if (abort === null) continue;
    for (const upload of await store.listUploads(bucket)) {
      if (!upload.key.startsWith(filter.prefix) || !old(upload.initiated, abort)) continue;
      await store.abortUpload(bucket, upload.key, upload.uploadId);
      log(
        `lifecycle: rule '${name}' aborted upload ${upload.uploadId} of s3://${bucket}/${upload.key}`,
      );
    }
  }
}
