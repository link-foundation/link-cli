// S3-compatible object storage over a links network (issue #216): the seam
// every store implements and every decorator wraps. Port of
// rust/src/object_storage/mod.rs.
//
// - `LinksObjectStore` (s3-catalog.js) keeps buckets, objects, metadata and
//   multipart uploads as links and their bytes in a content-addressed blob
//   store: a directory or RAM (s3-blob.js);
// - `S3ClientStore` (s3-client.js) is a remote S3 endpoint;
// - `ReplicatedObjectStore` (s3-replicated.js) mirrors a primary to replicas;
// - `S3Server` (s3-server.js) serves any of them over the S3 REST API.
//
// An object store is any object with the async methods of `ObjectStore`;
// every method is one request and is applied whole or not at all. The Rust
// `LfsObjectStore` and `LfsBlobStore` (feature `lfs`) have no port here.

import { md5Hex, sha256Hex } from './s3-digest.js';

/** An S3 error: the `Code` of the XML error body and its HTTP status. */
export class S3Error extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'S3Error';
    this.code = code;
    this.status = status;
    /** Headers the error response carries besides the XML body (`x-amz-delete-marker`). */
    this.headers = [];
  }

  /** Adds a header to the error response; gives the error back. */
  withHeader(name, value) {
    this.headers.push([name, String(value)]);
    return this;
  }

  /** `Display`: `Code (status): message`. */
  toString() {
    return `${this.code} (${this.status}): ${this.message}`;
  }

  static noSuchBucket() {
    return new S3Error('NoSuchBucket', 404, 'The specified bucket does not exist');
  }

  static noSuchKey() {
    return new S3Error('NoSuchKey', 404, 'The specified key does not exist.');
  }

  static noSuchUpload() {
    return new S3Error('NoSuchUpload', 404, 'The specified multipart upload does not exist.');
  }

  static bucketExists() {
    return new S3Error(
      'BucketAlreadyOwnedByYou',
      409,
      'Your previous request to create the named bucket succeeded and you already own it.',
    );
  }

  static bucketNotEmpty() {
    return new S3Error('BucketNotEmpty', 409, 'The bucket you tried to delete is not empty');
  }

  static invalidBucketName() {
    return new S3Error('InvalidBucketName', 400, 'The specified bucket is not valid.');
  }

  static preconditionFailed() {
    return new S3Error(
      'PreconditionFailed',
      412,
      'At least one of the pre-conditions you specified did not hold',
    );
  }

  static invalidArgument(message) {
    return new S3Error('InvalidArgument', 400, message);
  }

  static invalidPart(message) {
    return new S3Error('InvalidPart', 400, message);
  }

  static notImplemented(message) {
    return new S3Error('NotImplemented', 501, message);
  }

  static noSuchVersion() {
    return new S3Error('NoSuchVersion', 404, 'The specified version does not exist.');
  }

  static slowDown(message) {
    return new S3Error('SlowDown', 503, message);
  }

  static unavailable(message) {
    return new S3Error('ServiceUnavailable', 503, message);
  }

  static internal(message) {
    return new S3Error('InternalError', 500, message);
  }

  /** `From<anyhow::Error>`: an S3 error as it is, anything else an `InternalError`. */
  static from(error) {
    if (error instanceof S3Error) return error;
    return S3Error.internal(chainText(error));
  }

  /** Whether the request itself was wrong, rather than a store failing. */
  isClientError() {
    return this.status >= 400 && this.status < 500;
  }
}

/**
 * `copy_object` of the contract: the store's own when it has one (a
 * metadata-only copy in `LinksObjectStore`, a server-side copy in
 * `S3ClientStore`, a versioned one in `FeatureObjectStore`, which reads
 * `sourceVersionId`), otherwise the source read and put with `meta`.
 */
export async function copyObjectOf(
  store,
  sourceBucket,
  sourceKey,
  bucket,
  key,
  meta,
  condition = WriteCondition.always(),
  sourceVersionId = null,
) {
  if (typeof store.copyObject === 'function') {
    return store.copyObject(sourceBucket, sourceKey, bucket, key, meta, condition, sourceVersionId);
  }
  const [, data] = await store.readObject(sourceBucket, sourceKey, null);
  return store.putObject(bucket, key, data, meta, condition);
}

/** `raw()` of the contract: the store below the features, or the store itself. */
export const rawOf = (store) => (typeof store.raw === 'function' ? store.raw() : store);

/** The value of user metadata `name`, or `null`. */
export function userValue(meta, name) {
  const found = meta.user.find(([field]) => field === name);
  return found === undefined ? null : found[1];
}

/** The metadata with user entries `names` removed and `extra` added, normalized. */
export function withUser(meta, names, extra = []) {
  const user = meta.user.filter(([name]) => !names.includes(name));
  return normalizedMeta({ ...meta, user: [...user, ...extra] });
}

/** `{error:#}`: the message and its causes, joined by `: `. */
function chainText(error) {
  const parts = [];
  for (let at = error; at != null; at = at.cause) {
    parts.push(at instanceof Error ? at.message : String(at));
  }
  return parts.join(': ');
}

/** Headers kept with an object and answered with it. */
export const STORED_HEADERS = Object.freeze([
  'cache-control',
  'content-disposition',
  'content-encoding',
  'content-language',
  'expires',
  'website-redirect-location',
]);

/** Rust's ordering of `str`: by UTF-8 bytes. */
export function compareText(left, right) {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

/** Rust's ordering of `(String, String)`. */
export function comparePairs(left, right) {
  return compareText(left[0], right[0]) || compareText(left[1], right[1]);
}

/**
 * What a client said about an object besides its bytes: `contentType` (or
 * `null`), `user` (`x-amz-meta-*` pairs, names lowercased and without the
 * prefix) and `headers` (the `STORED_HEADERS` the client gave).
 */
export function objectMeta({ contentType = null, user = [], headers = [] } = {}) {
  return { contentType, user, headers };
}

/** The metadata with `user` and `headers` sorted. */
export function normalizedMeta(meta) {
  return {
    contentType: meta.contentType,
    user: [...meta.user].sort(comparePairs),
    headers: [...meta.headers].sort(comparePairs),
  };
}

/** The text without the quotes around it (an ETag as a client sends it). */
export const trimQuotes = (text) => {
  // A scan rather than a regular expression, so it stays linear on any input.
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '"') start += 1;
  while (end > start && text[end - 1] === '"') end -= 1;
  return text.slice(start, end);
};

/** A conditional write: always, `If-None-Match: *` or `If-Match: <etag>`. */
export class WriteCondition {
  constructor(kind, etag = null) {
    this.kind = kind;
    this.etag = etag;
  }

  static always() {
    return new WriteCondition('always');
  }

  static ifAbsent() {
    return new WriteCondition('ifAbsent');
  }

  static ifMatch(etag) {
    return new WriteCondition('ifMatch', etag);
  }

  /** Checks the condition against the current version of the object (or `null`). */
  check(current) {
    let holds;
    if (this.kind === 'always') holds = true;
    else if (this.kind === 'ifAbsent') holds = current == null;
    else if (current == null) throw S3Error.noSuchKey();
    else holds = this.etag === '*' || trimQuotes(this.etag) === current.etag;
    if (!holds) throw S3Error.preconditionFailed();
  }
}

/** The smallest part of a multipart upload but the last one, as in S3. */
export const MIN_PART_SIZE = 5 * 1024 * 1024;

const tooSmall = () =>
  new S3Error(
    'EntityTooSmall',
    400,
    'Your proposed upload is smaller than the minimum allowed object size.',
  );

/** The checks of the listed parts that come before looking at the uploaded ones. */
export function checkPartList(parts) {
  if (parts.length === 0) {
    throw new S3Error('MalformedXML', 400, 'You must specify at least one part.');
  }
  for (let at = 1; at < parts.length; at++) {
    if (parts[at - 1][0] >= parts[at][0]) {
      throw new S3Error('InvalidPartOrder', 400, 'The list of parts was not in ascending order.');
    }
  }
}

/** The error of a listed part that was not uploaded. */
export const partNotFound = () =>
  S3Error.invalidPart('One or more of the specified parts could not be found.');

/** `EntityTooSmall` when a part but the last is under `minPartSize`. */
export function checkPartSize(at, count, size, minPartSize) {
  if (at + 1 < count && size < minPartSize) throw tooSmall();
}

/**
 * Checks the parts a `CompleteMultipartUpload` lists (`[number, etag]`)
 * against the uploaded ones, as S3 does: ascending numbers, known ETags,
 * large enough parts.
 */
export function checkParts(parts, uploaded, minPartSize) {
  checkPartList(parts);
  parts.forEach(([number, etag], at) => {
    const part = uploaded.find(
      (candidate) => candidate.number === number && candidate.etag === trimQuotes(etag),
    );
    if (part === undefined) throw partNotFound();
    checkPartSize(at, parts.length, part.size, minPartSize);
  });
}

/**
 * Checks a bucket name against the S3 rules: 3 to 63 lowercase letters,
 * digits, dots and hyphens, starting and ending with a letter or digit.
 */
export function validateBucketName(name) {
  const valid = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name) && !name.includes('..');
  if (!valid) throw S3Error.invalidBucketName();
}

/** Checks an object key: 1 to 1024 bytes of UTF-8. */
export function validateKey(key) {
  if (key === '' || Buffer.byteLength(key, 'utf8') > 1024) {
    throw new S3Error('KeyTooLongError', 400, 'Your key is too long');
  }
}

/** `u8::from_str_radix(pair, 16)`: a sign may lead, as Rust allows. */
function hexByte(pair) {
  const digits = pair.startsWith('+') ? pair.slice(1) : pair;
  return /^[0-9a-fA-F]+$/.test(digits) ? parseInt(digits, 16) : null;
}

/**
 * The ETag of a multipart object: the MD5 of the parts' MD5s, a dash and the
 * number of parts.
 */
export function multipartEtag(partEtags) {
  const joined = [];
  for (const etag of partEtags) {
    // Rust slices bytes; a slice off a character boundary fails as a bad digit does.
    const bytes = Buffer.from(etag, 'utf8');
    for (let at = 0; at + 1 < bytes.length; at += 2) {
      const value = hexByte(bytes.subarray(at, at + 2).toString('latin1'));
      if (value === null) throw S3Error.invalidPart('A part ETag is not an MD5.');
      joined.push(value);
    }
  }
  return `${md5Hex(Buffer.from(joined))}-${partEtags.length}`;
}

let counter = 0;

/** A fresh random-looking identifier (multipart upload ids). */
export function newId() {
  const nanos = BigInt(Date.now()) * 1000000n + (process.hrtime.bigint() % 1000000n);
  const seed = `${nanos}:${process.pid}:${counter++}`;
  return sha256Hex(Buffer.from(seed, 'utf8')).slice(0, 32);
}

/** Milliseconds since the Unix epoch, now. */
export const nowMillis = () => Date.now();

/**
 * Cuts `parts` (`{blob, size}`) to the bytes `start..end` of their
 * concatenation: `[index, from, to]`, the part and the range inside it.
 */
export function partRanges(parts, start, end) {
  const out = [];
  let offset = 0;
  parts.forEach((part, index) => {
    const from = offset;
    const to = offset + part.size;
    offset = to;
    if (to <= start || from >= end) return;
    out.push([index, Math.max(start, from) - from, Math.min(end, to) - from]);
  });
  return out;
}
