// The S3 features that keep their state as hidden objects (issue #216,
// features-spec.md section 2): versioning and delete markers, object tags,
// the bucket configurations (versioning, policy, CORS, lifecycle, tags) and
// lifecycle on the maintenance tick, as a decorator over any object store.
//
// Hidden objects live under `.clink/` in the bucket itself, so every backend
// and every replication mode carries them as it carries any object:
//
// - `.clink/config/<name>`: a bucket configuration document;
// - `.clink/versions/<enc(K)>/<version id>`: one version of key `K` (a delete
//   marker is an empty object with `clink-delete-marker: true`);
//
// where `enc` escapes `%` and `/`. The current version of `K` is also `K`
// itself, so reads of the latest version cost what they cost without
// versioning. The reserved user metadata (`x-amz-meta-clink-*`) holds the
// version id, the marker flag, the tags and the modification time.

import { randomBytes } from 'node:crypto';

import { applyLifecycle, parseLifecycle } from './s3-lifecycle.js';
import {
  compareText,
  copyObjectOf,
  nowMillis,
  objectMeta,
  S3Error,
  userValue,
  validateKey,
  withUser,
  WriteCondition,
} from './s3-store.js';
import { decodeTags, encodeTags } from './s3-tags.js';
import { parse } from './s3-xml.js';

/** The key prefix the features keep their state under. */
export const RESERVED_PREFIX = '.clink/';
export const VERSION_ID = 'clink-version-id';
export const DELETE_MARKER = 'clink-delete-marker';
export const TAGGING = 'clink-tagging';
export const MODIFIED = 'clink-modified';
export const ORIGIN = 'clink-origin';
export const KEY = 'clink-key';
/** The bucket configurations kept as hidden objects. */
export const CONFIGS = ['versioning', 'policy', 'cors', 'lifecycle', 'tagging'];

const VERSIONS = `${RESERVED_PREFIX}versions/`;
/** Reserved metadata a client never sets (`clink-tagging` comes from `x-amz-tagging`). */
const INTERNAL = [VERSION_ID, DELETE_MARKER, MODIFIED, ORIGIN, KEY];

/** `K` as one path segment: `%` and `/` escaped. */
export const encodeKey = (key) => key.replaceAll('%', '%25').replaceAll('/', '%2F');
/** The key of an escaped segment. */
export const decodeKey = (text) =>
  text.replace(/%2F|%25/g, (escape) => (escape === '%2F' ? '/' : '%'));

export const configKey = (name) => `${RESERVED_PREFIX}config/${name}`;
const versionsOf = (key) => `${VERSIONS}${encodeKey(key)}/`;
const versionKey = (key, versionId) => `${versionsOf(key)}${versionId}`;

let lastStamp = 0;

/**
 * A new version stamp at `now`: `[time, id]`, the time strictly after the
 * last one this process gave (so two writes in one millisecond stay in
 * order) and the id its 16 hex digits and 16 random ones.
 */
export function newVersion(now) {
  const time = Math.max(now, lastStamp + 1);
  lastStamp = time;
  return [time, `${time.toString(16).padStart(16, '0')}${randomBytes(8).toString('hex')}`];
}

/** The `VersioningConfiguration` document of `status`. */
export const versioningXml = (status) =>
  `<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>${status}</Status></VersioningConfiguration>`;

const methodNotAllowed = (versionId) =>
  new S3Error('MethodNotAllowed', 405, 'The specified method is not allowed against this resource.')
    .withHeader('x-amz-delete-marker', 'true')
    .withHeader('x-amz-version-id', versionId);

/** The refusal of a copy whose source version is a delete marker. */
export const markerSource = () =>
  new S3Error(
    'InvalidRequest',
    400,
    'The source of a copy request may not specifically refer to a delete marker by version id.',
  );

const isMarker = (meta) => userValue(meta, DELETE_MARKER) === 'true';

/** The modification time of a version: in its id, or its `clink-modified`, or its `lastModified`. */
function modifiedOf(versionId, info) {
  if (versionId !== 'null') return parseInt(versionId.slice(0, 16), 16);
  return Number(userValue(info.meta, MODIFIED) ?? info.lastModified);
}

/** One version of `key` as `listVersions` gives it. */
function record(key, versionId, info, atKey) {
  const marker = isMarker(info.meta);
  const modified = modifiedOf(versionId, info);
  return {
    key,
    versionId,
    marker,
    modified,
    lastModified: modified,
    etag: info.etag,
    size: marker ? 0 : info.size,
    tagging: userValue(info.meta, TAGGING),
    meta: info.meta,
    atKey,
    latest: false,
  };
}

/** Newest first: by modification time, then by version id. */
const newestFirst = (left, right) =>
  right.modified - left.modified || compareText(right.versionId, left.versionId);

const result = (value) => (Array.isArray(value) ? value[0] : value);

/** `value` (an info or `[info, data]`) as the version `versionId` of `key`. */
function asVersion(value, key, versionId) {
  const info = { ...result(value), key, versionId };
  return Array.isArray(value) ? [info, value[1]] : info;
}

const missing = (error) => error.code === 'NoSuchKey';

export class FeatureObjectStore {
  #inner;
  #every;
  #day;
  #log;
  #now;
  #lastLifecycle = null;

  /**
   * `lifecycleEvery`: the least milliseconds between lifecycle passes;
   * `lifecycleDay`: the milliseconds a lifecycle "day" lasts; `log` takes a
   * line (to stderr) for each lifecycle action.
   */
  constructor(
    inner,
    { lifecycleEvery = 3600000, lifecycleDay = 86400000, log = () => {}, now = nowMillis } = {},
  ) {
    this.#inner = inner;
    this.#every = lifecycleEvery;
    this.#day = lifecycleDay;
    this.#log = log;
    this.#now = now;
  }

  /** The store below the features, as a replicated request writes to it. */
  raw() {
    return this.#inner.forReplicated?.() ?? this.#inner;
  }

  // Bucket configurations.

  async #config(bucket, name) {
    try {
      const [, data] = await this.#inner.readObject(bucket, configKey(name), null);
      return data.toString('utf8');
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  /** The document of configuration `name` of `bucket`, or `null` when it has none. */
  async getBucketConfig(bucket, name) {
    await this.#inner.headBucket(bucket);
    return this.#config(bucket, name);
  }

  async putBucketConfig(bucket, name, text) {
    await this.#inner.headBucket(bucket);
    const contentType = name === 'policy' ? 'application/json' : 'application/xml';
    const meta = objectMeta({ contentType });
    const data = Buffer.from(text, 'utf8');
    await this.#inner.putObject(bucket, configKey(name), data, meta, WriteCondition.always());
  }

  async deleteBucketConfig(bucket, name) {
    await this.#inner.headBucket(bucket);
    await this.#inner.deleteObject(bucket, configKey(name));
  }

  /** `Unversioned`, `Enabled` or `Suspended`. */
  async versioning(bucket) {
    const text = await this.#config(bucket, 'versioning');
    if (text === null) return 'Unversioned';
    return text.includes('<Status>Enabled</Status>') ? 'Enabled' : 'Suspended';
  }

  // Versions.

  async #head(bucket, key) {
    try {
      return await this.#inner.headObject(bucket, key);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  /** The metadata of a listed object: the listing's own, or a `HEAD`. */
  async #listed(bucket, info) {
    if (info.meta !== undefined) return info;
    return { ...info, ...(await this.#inner.headObject(bucket, info.key)), key: info.key };
  }

  /** The versions of `key`, newest first. */
  async #versions(bucket, key) {
    const prefix = versionsOf(key);
    const records = [];
    for (const info of await this.#inner.listObjects(bucket, prefix)) {
      const versionId = info.key.slice(prefix.length);
      records.push(record(key, versionId, await this.#listed(bucket, info), false));
    }
    this.#current(records, key, await this.#head(bucket, key));
    return this.#ordered(records);
  }

  /** Adds `current` (`K` itself) to `records` unless it is one of them already. */
  #current(records, key, current) {
    if (current === null) return;
    const versionId = userValue(current.meta, VERSION_ID) ?? 'null';
    if (!records.some((version) => version.versionId === versionId)) {
      records.push(record(key, versionId, current, true));
    }
  }

  #ordered(records) {
    records.sort(newestFirst);
    if (records.length > 0) records[0].latest = true;
    return records;
  }

  /**
   * Every version of the keys under `prefix`, by key and newest first. Under
   * `.clink/` the hidden objects are listed as they are.
   */
  async listVersions(bucket, prefix) {
    const inner = this.#inner;
    const groups = new Map();
    const group = (key) => {
      if (!groups.has(key)) groups.set(key, []);
      return groups.get(key);
    };
    const hidden = prefix.startsWith(RESERVED_PREFIX);
    if (!hidden) {
      for (const info of await inner.listObjects(bucket, VERSIONS)) {
        const rest = info.key.slice(VERSIONS.length);
        const slash = rest.indexOf('/');
        const key = decodeKey(rest.slice(0, slash));
        if (!key.startsWith(prefix)) continue;
        const listed = await this.#listed(bucket, info);
        group(key).push(record(key, rest.slice(slash + 1), listed, false));
      }
    }
    for (const info of await inner.listObjects(bucket, prefix)) {
      if (!hidden && info.key.startsWith(RESERVED_PREFIX)) continue;
      this.#current(group(info.key), info.key, await this.#listed(bucket, info));
    }
    const keys = [...groups.keys()].sort(compareText);
    return keys.flatMap((key) => this.#ordered(groups.get(key)));
  }

  /** Keeps the null version of `key` (its current object, `current`) before a write replaces it. */
  async #keepNull(bucket, key, current) {
    if (current === null || userValue(current.meta, VERSION_ID) !== null) return;
    const modified = userValue(current.meta, MODIFIED) ?? String(current.lastModified);
    const meta = withUser(
      current.meta,
      [KEY, VERSION_ID, MODIFIED],
      [
        [KEY, key],
        [VERSION_ID, 'null'],
        [MODIFIED, modified],
      ],
    );
    await copyObjectOf(this.#inner, bucket, key, bucket, versionKey(key, 'null'), meta);
  }

  /**
   * Writes a new version of `key` with `meta`: `write(target, meta)` stores
   * its bytes at `target`. Unversioned, that is `key` itself; otherwise the
   * version is stored hidden and copied to `key`.
   */
  async #write(bucket, key, meta, condition, write) {
    validateKey(key);
    const clean = withUser(meta, INTERNAL);
    const state = await this.versioning(bucket);
    if (state === 'Unversioned') {
      return { ...(await write(key, clean, condition)), versionId: null };
    }
    const current = await this.#head(bucket, key);
    condition.check(current);
    if (state === 'Enabled') await this.#keepNull(bucket, key, current);
    return this.#stamp(bucket, key, clean, state, write);
  }

  /** Stores a new version of `key` hidden with `write` and makes it `key`. */
  async #stamp(bucket, key, meta, state, write) {
    const [time, id] = newVersion(this.#now());
    const versionId = state === 'Enabled' ? id : 'null';
    const stored = withUser(
      meta,
      [],
      [
        [VERSION_ID, versionId],
        [MODIFIED, String(time)],
        [KEY, key],
      ],
    );
    const hidden = versionKey(key, versionId);
    await write(hidden, stored, WriteCondition.always());
    const info = await copyObjectOf(this.#inner, bucket, hidden, bucket, key, stored);
    return { ...info, versionId };
  }

  /**
   * Reads the version `versionId` (`null`: the latest) of `key` with
   * `load(bucket, key)`, a `HEAD` or a `GET` of the inner store.
   */
  async #fetch(bucket, key, versionId, load) {
    if (versionId === null) return this.#latest(bucket, key, load);
    if (versionId === 'null') {
      const current = await this.#head(bucket, key);
      if (current !== null && userValue(current.meta, VERSION_ID) === null) {
        return asVersion(await load(bucket, key), key, 'null');
      }
    }
    let value;
    try {
      value = await load(bucket, versionKey(key, versionId));
    } catch (error) {
      if (!missing(error)) throw error;
      const current = await this.#head(bucket, key);
      if (current === null || userValue(current.meta, VERSION_ID) !== versionId) {
        throw S3Error.noSuchVersion();
      }
      value = await load(bucket, key);
    }
    if (isMarker(result(value).meta)) throw methodNotAllowed(versionId);
    return asVersion(value, key, versionId);
  }

  async #latest(bucket, key, load) {
    let value;
    try {
      value = await load(bucket, key);
    } catch (error) {
      if (!missing(error)) throw error;
      const [latest] = await this.#versions(bucket, key);
      if (latest?.marker) {
        throw error
          .withHeader('x-amz-delete-marker', 'true')
          .withHeader('x-amz-version-id', latest.versionId);
      }
      throw error;
    }
    let versionId = userValue(result(value).meta, VERSION_ID);
    if (versionId === null && (await this.versioning(bucket)) !== 'Unversioned') {
      versionId = 'null';
    }
    return asVersion(value, key, versionId);
  }

  // Objects.

  listBuckets() {
    return this.#inner.listBuckets();
  }

  createBucket(bucket) {
    return this.#inner.createBucket(bucket);
  }

  /**
   * Deletes an empty bucket: one whose only objects are its hidden
   * configurations (deleted with it).
   */
  async deleteBucket(bucket) {
    const objects = await this.#inner.listObjects(bucket, '');
    const empty = objects.every(
      ({ key }) => key.startsWith(RESERVED_PREFIX) && !key.startsWith(VERSIONS),
    );
    if (!empty || (await this.#inner.listUploads(bucket)).length > 0) {
      throw S3Error.bucketNotEmpty();
    }
    for (const { key } of objects) await this.#inner.deleteObject(bucket, key);
    return this.#inner.deleteBucket(bucket);
  }

  headBucket(bucket) {
    return this.#inner.headBucket(bucket);
  }

  /** Puts an object; the info has the `versionId` it got (`null` unversioned). */
  putObject(bucket, key, data, meta, condition = WriteCondition.always()) {
    return this.#write(bucket, key, meta, condition, (target, stored, check) =>
      this.#inner.putObject(bucket, target, data, stored, check),
    );
  }

  /**
   * Copies version `sourceVersionId` (`null`: the latest) of
   * `sourceBucket/sourceKey` to `bucket/key` with `meta`; the info has the
   * `versionId` of the copy and the `sourceVersionId` it was made from.
   */
  async copyObject(
    sourceBucket,
    sourceKey,
    bucket,
    key,
    meta,
    condition = WriteCondition.always(),
    sourceVersionId = null,
  ) {
    let physical = sourceKey;
    let source;
    try {
      source = await this.#fetch(sourceBucket, sourceKey, sourceVersionId, (from, at) => {
        physical = at;
        return this.#inner.headObject(from, at);
      });
    } catch (error) {
      if (error.code === 'MethodNotAllowed') throw markerSource();
      throw error;
    }
    const info = await this.#write(bucket, key, meta, condition, (target, stored, check) =>
      copyObjectOf(this.#inner, sourceBucket, physical, bucket, target, stored, check),
    );
    return { ...info, sourceVersionId: source.versionId };
  }

  headObject(bucket, key, { versionId = null } = {}) {
    return this.#fetch(bucket, key, versionId, (from, at) => this.#inner.headObject(from, at));
  }

  readObject(bucket, key, range = null, { versionId = null } = {}) {
    return this.#fetch(bucket, key, versionId, (from, at) =>
      this.#inner.readObject(from, at, range),
    );
  }

  /**
   * Deletes `key`: without `versionId`, in a versioned bucket, by adding a
   * delete marker; with it, that version for good. Gives
   * `{ versionId, deleteMarker }`.
   */
  async deleteObject(bucket, key, { versionId = null } = {}) {
    if (versionId !== null) return this.#deleteVersion(bucket, key, versionId);
    const state = await this.versioning(bucket);
    if (state === 'Unversioned') {
      await this.#inner.deleteObject(bucket, key);
      return { versionId: null, deleteMarker: false };
    }
    validateKey(key);
    const current = await this.#head(bucket, key);
    if (state === 'Enabled') await this.#keepNull(bucket, key, current);
    const [time, id] = newVersion(this.#now());
    const markerId = state === 'Enabled' ? id : 'null';
    const meta = objectMeta({
      contentType: 'application/octet-stream',
      user: [
        [DELETE_MARKER, 'true'],
        [KEY, key],
        [MODIFIED, String(time)],
        [VERSION_ID, markerId],
      ],
    });
    const hidden = versionKey(key, markerId);
    await this.#inner.putObject(bucket, hidden, Buffer.alloc(0), meta, WriteCondition.always());
    if (current !== null) await this.#inner.deleteObject(bucket, key);
    return { versionId: markerId, deleteMarker: true };
  }

  async #deleteVersion(bucket, key, versionId) {
    const versions = await this.#versions(bucket, key);
    const at = versions.findIndex((version) => version.versionId === versionId);
    if (at < 0) {
      await this.#inner.headBucket(bucket);
      return { versionId, deleteMarker: false };
    }
    const target = versions[at];
    await this.#inner.deleteObject(bucket, target.atKey ? key : versionKey(key, versionId));
    if (at === 0) {
      // The latest version went: the next one becomes `key`, or nothing does.
      const next = versions[1];
      if (next === undefined || next.marker) {
        if (!target.atKey) await this.#inner.deleteObject(bucket, key);
      } else if (!next.atKey) {
        await copyObjectOf(
          this.#inner,
          bucket,
          versionKey(key, next.versionId),
          bucket,
          key,
          next.meta,
        );
      }
    }
    return { versionId, deleteMarker: target.marker };
  }

  listObjects(bucket, prefix) {
    return this.#inner.listObjects(bucket, prefix);
  }

  // Tags.

  /** `[tags, versionId]` of version `versionId` (`null`: the latest) of `key`. */
  async getTagging(bucket, key, { versionId = null } = {}) {
    const info = await this.headObject(bucket, key, { versionId });
    return [decodeTags(userValue(info.meta, TAGGING)), info.versionId];
  }

  /** Replaces the tags of a version of `key`; gives its version id. */
  async putTagging(bucket, key, tags, { versionId = null } = {}) {
    const info = await this.headObject(bucket, key, { versionId });
    const tagged = (meta, lastModified) => {
      const extra = tags.length > 0 ? [[TAGGING, encodeTags(tags)]] : [];
      if (userValue(meta, MODIFIED) === null) extra.push([MODIFIED, String(lastModified)]);
      return withUser(meta, [TAGGING], extra);
    };
    const stored = userValue(info.meta, VERSION_ID);
    if (stored !== null) {
      const hidden = versionKey(key, stored);
      const found = await this.#head(bucket, hidden);
      if (found !== null) {
        const meta = tagged(found.meta, found.lastModified);
        await copyObjectOf(this.#inner, bucket, hidden, bucket, hidden, meta);
      }
    }
    const current = await this.#head(bucket, key);
    if (current !== null && userValue(current.meta, VERSION_ID) === stored) {
      const meta = tagged(current.meta, current.lastModified);
      await copyObjectOf(this.#inner, bucket, key, bucket, key, meta);
    }
    return info.versionId;
  }

  deleteTagging(bucket, key, options = {}) {
    return this.putTagging(bucket, key, [], options);
  }

  // Multipart uploads.

  createUpload(bucket, key, meta) {
    return this.#inner.createUpload(bucket, key, withUser(meta, INTERNAL));
  }

  uploadPart(bucket, key, uploadId, number, data) {
    return this.#inner.uploadPart(bucket, key, uploadId, number, data);
  }

  listParts(bucket, key, uploadId) {
    return this.#inner.listParts(bucket, key, uploadId);
  }

  readPart(bucket, key, uploadId, number) {
    return this.#inner.readPart(bucket, key, uploadId, number);
  }

  /** Completes an upload; in a versioned bucket the object becomes a new version. */
  async completeUpload(bucket, key, uploadId, parts) {
    const state = await this.versioning(bucket);
    if (state === 'Unversioned') {
      const info = await this.#inner.completeUpload(bucket, key, uploadId, parts);
      return { ...info, versionId: null };
    }
    if (state === 'Enabled') await this.#keepNull(bucket, key, await this.#head(bucket, key));
    const done = await this.#inner.completeUpload(bucket, key, uploadId, parts);
    return this.#stamp(bucket, key, done.meta, state, (target, stored) =>
      copyObjectOf(this.#inner, bucket, key, bucket, target, stored),
    );
  }

  abortUpload(bucket, key, uploadId) {
    return this.#inner.abortUpload(bucket, key, uploadId);
  }

  listUploads(bucket) {
    return this.#inner.listUploads(bucket);
  }

  minPartSize() {
    return this.#inner.minPartSize();
  }

  /**
   * Maintains the store below, then applies the lifecycle rules of every
   * bucket, at most once every `lifecycleEvery` milliseconds.
   */
  async maintain() {
    await this.#inner.maintain();
    const now = this.#now();
    if (this.#lastLifecycle !== null && now - this.#lastLifecycle < this.#every) return;
    this.#lastLifecycle = now;
    for (const { name } of await this.#inner.listBuckets()) {
      try {
        const text = await this.#config(name, 'lifecycle');
        if (text === null) continue;
        const rules = parseLifecycle(parse(text));
        await applyLifecycle(this, name, rules, { now, day: this.#day, log: this.#log });
      } catch (error) {
        this.#log(`lifecycle: s3://${name}: ${S3Error.from(error)}`);
      }
    }
  }
}
