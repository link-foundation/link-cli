// `S3ClientStore`: a remote S3 endpoint as an object store, so another
// `clink`, MinIO or any S3-compatible service can be a replica (or the
// primary) of a `ReplicatedObjectStore`. Port of
// rust/src/object_storage/client.rs.
//
// Requests are signed with Signature Version 4 and sent over HTTP or HTTPS
// (trusting the platform's roots and any `ca` given), one connection per
// request. The stores a server makes for its replicas, peers, shards and
// LFS sidecar mark their requests `x-clink-replicated: 1`, so that another
// clink applies them below its features (versioning, tags, configs). S3 has no request that returns the bytes of
// an uploaded part, so `readPart` is not implemented, and the part sizes of
// remote multipart objects are not known.

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import { urlToHttpOptions } from 'node:url';

import { parseU64, trimRust } from './graphql-json.js';
import { percentEncode } from './s3-descriptor.js';
import { sha256Hex } from './s3-digest.js';
import { Response } from './s3-http.js';
import { asciiLower, sign } from './s3-sigv4.js';
import {
  MIN_PART_SIZE,
  normalizedMeta,
  nowMillis,
  objectMeta,
  S3Error,
  STORED_HEADERS,
} from './s3-store.js';
import { parseIso8601, parseRfc1123 } from './s3-time.js';
import { escape, parse } from './s3-xml.js';

const noPath = () =>
  S3Error.invalidArgument('An S3 endpoint is http(s)://host:port, without a path.');

/** A text as Node.js writes a header: one byte per character, here those of its UTF-8. */
const wire = (text) => Buffer.from(text, 'utf8').toString('latin1');
/** A header Node.js read: its bytes, given as Latin-1, decoded as UTF-8. */
const unwire = (text) => Buffer.from(text, 'latin1').toString('utf8');

const etag = (text) => trimRust(text).replace(/^"+|"+$/g, '');

/** Sends `head` and `body` to `target` and resolves to the response. */
function exchange(target, timeout, head, body) {
  return new Promise((resolve, reject) => {
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const outgoing = send({ ...target, agent: false, setHost: false, ...head });
    outgoing.setTimeout(timeout, () => outgoing.destroy(new Error('the request timed out')));
    outgoing.on('error', reject);
    outgoing.on('response', (incoming) => {
      const response = new Response(incoming.statusCode);
      for (let at = 0; at < incoming.rawHeaders.length; at += 2) {
        response.headers.push([
          asciiLower(incoming.rawHeaders[at]),
          unwire(incoming.rawHeaders[at + 1]),
        ]);
      }
      const chunks = [];
      incoming.on('data', (chunk) => chunks.push(chunk));
      incoming.on('error', reject);
      incoming.on('end', () => resolve(response.withBody(Buffer.concat(chunks))));
    });
    outgoing.end(body);
  });
}

/** Whether a `200` body is an S3 error document, as `CopyObject` and `CompleteMultipartUpload` send. */
function isErrorDocument(body) {
  if (!body.subarray(0, 5).equals(Buffer.from('<?xml'))) return false;
  try {
    return parse(body.toString('utf8')).name === 'Error';
  } catch {
    return false;
  }
}

/** The S3 error of a failed response; a `HEAD` one has no body. */
function errorOf(response, bucketLevel) {
  const text = response.body.toString('utf8');
  let code = null;
  let message = '';
  try {
    const root = parse(text);
    code = root.textOf('Code');
    message = root.textOf('Message') ?? '';
  } catch {
    // Not XML: the status tells what failed.
  }
  if (code !== null) return new S3Error(code, response.status, message);
  if (response.status === 404) return bucketLevel ? S3Error.noSuchBucket() : S3Error.noSuchKey();
  if (response.status === 412) return S3Error.preconditionFailed();
  return new S3Error(`Http${response.status}`, response.status, text);
}

function metaHeaders(meta) {
  const headers = [];
  if (meta.contentType !== null) headers.push(['content-type', meta.contentType]);
  for (const [name, value] of meta.user) headers.push([`x-amz-meta-${name}`, value]);
  headers.push(...meta.headers);
  return headers;
}

/** A whole number of an element, `0` when it has none. */
function number(element, name) {
  return Number(parseU64(trimRust(element.textOf(name) ?? '')) ?? 0n);
}

function date(element, name) {
  const text = element.textOf(name);
  return (text === null ? null : parseIso8601(text)) ?? 0;
}

/** The object a `HEAD` or `GET` response describes. */
function infoOf(key, response) {
  const type = response.header('content-type');
  const meta = objectMeta({ contentType: type === 'binary/octet-stream' ? null : type });
  for (const [name, value] of response.headers) {
    if (name.startsWith('x-amz-meta-')) {
      meta.user.push([name.slice('x-amz-meta-'.length), value]);
    } else if (
      STORED_HEADERS.includes(name) ||
      (name.startsWith('x-amz-checksum-') && name !== 'x-amz-checksum-type')
    ) {
      meta.headers.push([name, value]);
    }
  }
  const range = response.header('content-range');
  const total = range === null ? null : parseU64(range.slice(range.lastIndexOf('/') + 1));
  const length = parseU64(response.header('content-length') ?? '');
  const modified = response.header('last-modified');
  return {
    key,
    size: Number(total ?? length ?? BigInt(response.body.length)),
    etag: etag(response.header('etag') ?? ''),
    lastModified: (modified === null ? null : parseRfc1123(modified)) ?? 0,
    meta: normalizedMeta(meta),
    parts: [],
  };
}

/** A remote S3 endpoint. */
export class S3ClientStore {
  #scheme;
  #authority;
  #target;
  #credentials;
  #region;
  #replicated;
  #timeout = 60 * 1000;

  /**
   * `endpoint` is `http://host:port` or `https://host:port`; `credentials`
   * a `Credentials` of s3-sigv4.js, or `null` for anonymous requests. `ca`
   * (PEM text) adds trusted certificates to the platform's for `https://`;
   * `replicated` marks every request `x-clink-replicated: 1`.
   */
  constructor(endpoint, credentials, region, { ca = null, replicated = false } = {}) {
    const scheme = ['http://', 'https://'].find((prefix) => endpoint.startsWith(prefix));
    if (scheme === undefined) {
      throw S3Error.invalidArgument('Only http:// and https:// S3 endpoints are supported.');
    }
    // Trailing slashes are dropped by a scan, which stays linear on any input.
    let end = endpoint.length;
    while (end > scheme.length && endpoint[end - 1] === '/') end -= 1;
    const authority = endpoint.slice(scheme.length, end);
    if (authority === '' || authority.includes('/')) throw noPath();
    try {
      const { hostname, port, protocol } = urlToHttpOptions(new URL(`${scheme}${authority}`));
      this.#target = { hostname, port, protocol };
    } catch {
      throw noPath();
    }
    if (ca !== null) this.#target.ca = [...rootCertificates, ca];
    this.#scheme = scheme;
    this.#authority = authority;
    this.#credentials = credentials;
    this.#region = region;
    this.#replicated = replicated;
  }

  /** How long a request may wait for the endpoint, in milliseconds. */
  withTimeout(timeout) {
    this.#timeout = timeout;
    return this;
  }

  endpoint() {
    return `${this.#scheme}${this.#authority}`;
  }

  static #path(bucket, key) {
    return key === '' ? `/${bucket}` : `/${bucket}/${percentEncode(key, true)}`;
  }

  /** Sends one request; S3 errors (also those in a 200 body) are errors. */
  async #send(method, path, query, headers, body) {
    const rawQuery = query
      .map(([name, value]) => `${percentEncode(name, false)}=${percentEncode(value, false)}`)
      .join('&');
    headers.push(['host', this.#authority]);
    if (this.#replicated) headers.push(['x-clink-replicated', '1']);
    if (this.#credentials !== null) {
      sign(
        this.#credentials,
        this.#region,
        method,
        path,
        rawQuery,
        headers,
        sha256Hex(body),
        nowMillis(),
      );
    }
    const raw = [];
    for (const [name, value] of headers) raw.push(wire(name), wire(value));
    raw.push('content-length', String(body.length), 'connection', 'close');
    const head = { method, path: rawQuery === '' ? path : `${path}?${rawQuery}`, headers: raw };
    let response;
    try {
      response = await exchange(this.#target, this.#timeout, head, body);
    } catch (error) {
      throw S3Error.unavailable(`${this.endpoint()} is unreachable: ${error.message}`);
    }
    const failed = response.status >= 300 && response.status !== 304;
    if (failed || (response.status === 200 && isErrorDocument(response.body))) {
      throw errorOf(response, !path.slice(1).includes('/'));
    }
    return response;
  }

  async #xml(method, path, query, body = Buffer.alloc(0)) {
    const response = await this.#send(method, path, query, [], body);
    return parse(response.body.toString('utf8'));
  }

  async #call(method, bucket, key, query = [], headers = []) {
    return this.#send(method, S3ClientStore.#path(bucket, key), query, headers, Buffer.alloc(0));
  }

  async listBuckets() {
    const root = await this.#xml('GET', '/', []);
    const buckets = root.child('Buckets')?.all('Bucket') ?? [];
    return buckets.map((bucket) => ({
      name: bucket.textOf('Name') ?? '',
      created: date(bucket, 'CreationDate'),
    }));
  }

  async createBucket(bucket) {
    await this.#call('PUT', bucket, '');
  }

  async deleteBucket(bucket) {
    await this.#call('DELETE', bucket, '');
  }

  async headBucket(bucket) {
    await this.#call('HEAD', bucket, '');
    const found = (await this.listBuckets()).find((info) => info.name === bucket);
    return { name: bucket, created: found?.created ?? 0 };
  }

  async putObject(bucket, key, data, meta, condition) {
    const headers = metaHeaders(meta);
    if (condition.kind === 'ifAbsent') headers.push(['if-none-match', '*']);
    if (condition.kind === 'ifMatch') headers.push(['if-match', `"${etag(condition.etag)}"`]);
    const path = S3ClientStore.#path(bucket, key);
    const response = await this.#send('PUT', path, [], headers, data);
    return {
      key,
      size: data.length,
      etag: etag(response.header('etag') ?? ''),
      lastModified: nowMillis(),
      meta,
      parts: [],
    };
  }

  async headObject(bucket, key) {
    const response = await this.#call(
      'HEAD',
      bucket,
      key,
      [],
      [['x-amz-checksum-mode', 'ENABLED']],
    );
    return infoOf(key, response);
  }

  async readObject(bucket, key, range = null) {
    let header = ['x-amz-checksum-mode', 'ENABLED'];
    if (range !== null) {
      const [start, end] = range;
      if (end <= start) return [await this.headObject(bucket, key), Buffer.alloc(0)];
      header = ['range', `bytes=${start}-${end - 1}`];
    }
    const response = await this.#call('GET', bucket, key, [], [header]);
    return [infoOf(key, response), response.body];
  }

  async deleteObject(bucket, key) {
    await this.#call('DELETE', bucket, key);
  }

  /** A server-side `CopyObject` that gives the copy `meta` (`x-amz-metadata-directive: REPLACE`). */
  async copyObject(sourceBucket, sourceKey, bucket, key, meta, condition) {
    const headers = metaHeaders(meta);
    const source = `/${sourceBucket}/${percentEncode(sourceKey, true)}`;
    headers.push(['x-amz-copy-source', source], ['x-amz-metadata-directive', 'REPLACE']);
    if (condition.kind === 'ifAbsent') headers.push(['if-none-match', '*']);
    if (condition.kind === 'ifMatch') headers.push(['if-match', `"${etag(condition.etag)}"`]);
    const path = S3ClientStore.#path(bucket, key);
    await this.#send('PUT', path, [], headers, Buffer.alloc(0));
    return this.headObject(bucket, key);
  }

  async listObjects(bucket, prefix) {
    const objects = [];
    let token = null;
    for (;;) {
      const query = [
        ['list-type', '2'],
        ['prefix', prefix],
      ];
      if (token !== null) query.push(['continuation-token', token]);
      const root = await this.#xml('GET', S3ClientStore.#path(bucket, ''), query);
      for (const object of root.all('Contents')) {
        objects.push({
          key: object.textOf('Key') ?? '',
          size: number(object, 'Size'),
          etag: etag(object.textOf('ETag') ?? ''),
          lastModified: date(object, 'LastModified'),
          parts: [],
        });
      }
      token = root.textOf('NextContinuationToken');
      if (token === null || root.textOf('IsTruncated') !== 'true') return objects;
    }
  }

  async createUpload(bucket, key, meta) {
    const response = await this.#call('POST', bucket, key, [['uploads', '']], metaHeaders(meta));
    const id = parse(response.body.toString('utf8')).textOf('UploadId');
    if (id === null) throw S3Error.internal('The endpoint returned no UploadId.');
    return id;
  }

  async uploadPart(bucket, key, uploadId, number, data) {
    const query = [
      ['partNumber', String(number)],
      ['uploadId', uploadId],
    ];
    const response = await this.#send('PUT', S3ClientStore.#path(bucket, key), query, [], data);
    return etag(response.header('etag') ?? '');
  }

  async listParts(bucket, key, uploadId) {
    const parts = [];
    let marker = '0';
    for (;;) {
      const query = [
        ['part-number-marker', marker],
        ['uploadId', uploadId],
      ];
      const root = await this.#xml('GET', S3ClientStore.#path(bucket, key), query);
      for (const part of root.all('Part')) {
        parts.push({
          number: number(part, 'PartNumber'),
          etag: etag(part.textOf('ETag') ?? ''),
          size: number(part, 'Size'),
          lastModified: date(part, 'LastModified'),
        });
      }
      marker = root.textOf('NextPartNumberMarker');
      if (marker === null || root.textOf('IsTruncated') !== 'true') return parts;
    }
  }

  async readPart() {
    throw S3Error.notImplemented('S3 has no request that returns the bytes of an uploaded part.');
  }

  async completeUpload(bucket, key, uploadId, parts) {
    let body = '<CompleteMultipartUpload>';
    for (const [number, tag] of parts) {
      body += `<Part><PartNumber>${number}</PartNumber><ETag>"${escape(etag(tag))}"</ETag></Part>`;
    }
    body += '</CompleteMultipartUpload>';
    const path = S3ClientStore.#path(bucket, key);
    await this.#xml('POST', path, [['uploadId', uploadId]], Buffer.from(body, 'utf8'));
    return this.headObject(bucket, key);
  }

  async abortUpload(bucket, key, uploadId) {
    await this.#call('DELETE', bucket, key, [['uploadId', uploadId]]);
  }

  async listUploads(bucket) {
    const uploads = [];
    let keyMarker = '';
    let idMarker = '';
    for (;;) {
      const query = [
        ['key-marker', keyMarker],
        ['upload-id-marker', idMarker],
        ['uploads', ''],
      ];
      const root = await this.#xml('GET', S3ClientStore.#path(bucket, ''), query);
      for (const upload of root.all('Upload')) {
        uploads.push({
          key: upload.textOf('Key') ?? '',
          uploadId: upload.textOf('UploadId') ?? '',
          initiated: date(upload, 'Initiated'),
        });
      }
      if (root.textOf('IsTruncated') !== 'true') return uploads;
      keyMarker = root.textOf('NextKeyMarker') ?? '';
      idMarker = root.textOf('NextUploadIdMarker') ?? '';
    }
  }

  async maintain() {}

  minPartSize() {
    return MIN_PART_SIZE;
  }
}
