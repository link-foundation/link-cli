// The S3 REST API over an object store: routing a `Request` to its operation
// and the operation's result to a `Response`. Port of
// rust/src/object_storage/api.rs; the listings are in s3-api-list.js.
//
// Requests reach this module authenticated and with their bodies decoded
// (see s3-server.js).

import { parseU32 } from './link.js';
import { parseU64, trimRust } from './graphql-json.js';
import { listObjects, listParts, listUploads, owner, OWNER } from './s3-api-list.js';
import { percentDecode, percentEncode } from './s3-descriptor.js';
import { Response } from './s3-http.js';
import { asciiLower } from './s3-sigv4.js';
import {
  normalizedMeta,
  nowMillis,
  objectMeta,
  S3Error,
  STORED_HEADERS,
  trimQuotes,
  WriteCondition,
} from './s3-store.js';
import { iso8601, parseRfc1123, rfc1123 } from './s3-time.js';
import { errorBody, escape, parse, Writer } from './s3-xml.js';

/**
 * What the operations need to know about the server: the `region`
 * answered by `GetBucketLocation` and `HeadBucket`, and the `domain` whose
 * `<bucket>.<domain>` hosts address buckets (virtual-hosted style; path
 * style always works), or `null`.
 */
export function apiSettings({ region = 'us-east-1', domain = null } = {}) {
  return { region, domain };
}

const CHECKSUM_PREFIX = 'x-amz-checksum-';
const CHECKSUMS = ['crc32', 'crc32c', 'crc64nvme', 'sha1', 'sha256'];

/** The bucket a virtual-hosted request (`<bucket>.<domain>`) addresses, or `null`. */
export function virtualHostBucket(request, settings) {
  const host = request.header('host');
  if (settings.domain === null || host === null) return null;
  const colon = host.lastIndexOf(':');
  const name = colon < 0 ? host : host.slice(0, colon);
  const suffix = `.${settings.domain}`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : null;
}

/** `[bucket, key]` of the request. */
export function address(request, settings) {
  const decoded = percentDecode(request.rawPath, false);
  const path = decoded.startsWith('/') ? decoded.slice(1) : decoded;
  const bucket = virtualHostBucket(request, settings);
  if (bucket !== null) return [bucket, path];
  const slash = path.indexOf('/');
  return slash < 0 ? [path, ''] : [path.slice(0, slash), path.slice(slash + 1)];
}

/** The XML error response of `error`. */
export const errorResponse = (error, resource, requestId) =>
  Response.xml(error.status, errorBody(error, resource, requestId));

/** Executes one request against the store. */
export async function handle(store, settings, request) {
  try {
    return await route(store, settings, request);
  } catch (error) {
    return errorResponse(S3Error.from(error), request.rawPath, '');
  }
}

const unsupportedObjectQuery = (request) => request.hasQuery('tagging') || request.hasQuery('acl');

const notTagging = () => S3Error.notImplemented('Object tagging and ACLs are not supported.');

async function route(store, settings, request) {
  const [bucket, key] = address(request, settings);
  const method = request.method;
  if (bucket === '') {
    if (method === 'GET') return listBuckets(store);
    throw methodNotAllowed();
  }
  if (key === '') return bucketOperation(store, settings, request, bucket);
  const upload = request.queryValue('uploadId');
  if (method === 'PUT') {
    if (upload !== null) return uploadPart(store, request, bucket, key, upload);
    if (unsupportedObjectQuery(request)) throw notTagging();
    if (request.header('x-amz-copy-source') !== null)
      return copyObject(store, request, bucket, key);
    return putObject(store, request, bucket, key);
  }
  if (method === 'GET' && upload !== null) return listParts(store, request, bucket, key, upload);
  if ((method === 'GET' || method === 'HEAD') && upload === null) {
    if (unsupportedObjectQuery(request)) throw notTagging();
    return getObject(store, request, bucket, key, method === 'HEAD');
  }
  if (method === 'DELETE') {
    if (upload !== null) await store.abortUpload(bucket, key, upload);
    else await store.deleteObject(bucket, key);
    return new Response(204);
  }
  if (method === 'POST' && upload === null && request.hasQuery('uploads')) {
    const id = await store.createUpload(bucket, key, metaOf(request, false));
    const xml = new Writer('InitiateMultipartUploadResult');
    xml.leaf('Bucket', bucket).leaf('Key', key).leaf('UploadId', id);
    return Response.xml(200, xml.finish());
  }
  if (method === 'POST' && upload !== null) {
    return completeUpload(store, request, bucket, key, upload);
  }
  throw methodNotAllowed();
}

const methodNotAllowed = () =>
  new S3Error(
    'MethodNotAllowed',
    405,
    'The specified method is not allowed against this resource.',
  );

const UNSUPPORTED = [
  'policy',
  'cors',
  'lifecycle',
  'tagging',
  'website',
  'replication',
  'encryption',
  'notification',
  'logging',
  'object-lock',
  'ownershipControls',
  'publicAccessBlock',
];

async function bucketOperation(store, settings, request, bucket) {
  const unsupported = UNSUPPORTED.find((name) => request.hasQuery(name));
  if (unsupported !== undefined) {
    throw S3Error.notImplemented(`The bucket ${unsupported} subresource is not supported.`);
  }
  const method = request.method;
  if (method === 'PUT' && request.query.length === 0) {
    await store.createBucket(bucket);
    return new Response(200).withHeader('Location', `/${bucket}`);
  }
  if (method === 'DELETE') {
    await store.deleteBucket(bucket);
    return new Response(204);
  }
  if (method === 'HEAD') {
    await store.headBucket(bucket);
    return new Response(200).withHeader('x-amz-bucket-region', settings.region);
  }
  if (method === 'POST' && request.hasQuery('delete')) return deleteObjects(store, request, bucket);
  if (method !== 'GET') throw methodNotAllowed();
  if (request.hasQuery('location')) {
    await store.headBucket(bucket);
    const region = settings.region === 'us-east-1' ? '' : settings.region;
    return Response.xml(200, new Writer('LocationConstraint').raw(escape(region)).finish());
  }
  if (request.hasQuery('versioning')) {
    await store.headBucket(bucket);
    return Response.xml(200, new Writer('VersioningConfiguration').finish());
  }
  if (request.hasQuery('acl')) {
    await store.headBucket(bucket);
    const xml = owner(new Writer('AccessControlPolicy'));
    xml.start('AccessControlList').start('Grant');
    xml.raw(
      '<Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CanonicalUser">',
    );
    xml.leaf('ID', OWNER).leaf('DisplayName', OWNER);
    xml.raw('</Grantee>');
    xml.leaf('Permission', 'FULL_CONTROL');
    return Response.xml(200, xml.finish());
  }
  if (request.hasQuery('uploads')) return listUploads(store, request, bucket);
  return listObjects(store, request, bucket);
}

async function listBuckets(store) {
  const xml = owner(new Writer('ListAllMyBucketsResult'));
  xml.start('Buckets');
  for (const bucket of await store.listBuckets()) {
    xml
      .start('Bucket')
      .leaf('Name', bucket.name)
      .leaf('CreationDate', iso8601(bucket.created))
      .end();
  }
  xml.end();
  return Response.xml(200, xml.finish());
}

/**
 * The metadata a request gives an object; with `checksums`, the
 * `x-amz-checksum-*` values it carried too.
 */
export function metaOf(request, checksums) {
  const meta = objectMeta({ contentType: request.header('content-type') });
  for (const [name, value] of request.headers) {
    if (name.startsWith('x-amz-meta-')) {
      meta.user.push([name.slice('x-amz-meta-'.length), value]);
    } else if (
      STORED_HEADERS.includes(name) ||
      (checksums &&
        name.startsWith(CHECKSUM_PREFIX) &&
        CHECKSUMS.includes(name.slice(CHECKSUM_PREFIX.length)))
    ) {
      meta.headers.push([name, value]);
    }
  }
  return normalizedMeta(meta);
}

function writeCondition(request) {
  const noneMatch = request.header('if-none-match');
  const match = request.header('if-match');
  if (noneMatch === '*' && match === null) return WriteCondition.ifAbsent();
  if (noneMatch === null && match !== null) return WriteCondition.ifMatch(match);
  if (noneMatch === null && match === null) return WriteCondition.always();
  throw S3Error.notImplemented(
    'Only If-None-Match: * or If-Match: <etag> are supported on writes.',
  );
}

const quoted = (etag) => `"${etag}"`;

async function putObject(store, request, bucket, key) {
  const condition = writeCondition(request);
  const info = await store.putObject(bucket, key, request.body, metaOf(request, true), condition);
  const response = new Response(200).withHeader('ETag', quoted(info.etag));
  for (const [name, value] of info.meta.headers) {
    if (name.startsWith(CHECKSUM_PREFIX)) response.withHeader(name, value);
  }
  return response;
}

const unsatisfiable = () =>
  new S3Error('InvalidRange', 416, 'The requested range is not satisfiable');

function rangeNumber(text) {
  const value = parseU64(text);
  if (value === null) throw unsatisfiable();
  return value;
}

/** A `Range: bytes=...` header resolved against `size`: `[start, end)` or `null`. */
export function parseRange(range, size) {
  const trimmed = trimRust(range);
  if (!trimmed.startsWith('bytes=')) return null;
  const spec = trimmed.slice('bytes='.length);
  if (spec.includes(',')) return null;
  const dash = spec.indexOf('-');
  if (dash < 0) throw unsatisfiable();
  const first = trimRust(spec.slice(0, dash));
  const last = trimRust(spec.slice(dash + 1));
  const total = BigInt(size);
  let start;
  let end;
  if (first === '') {
    const suffix = rangeNumber(last);
    if (suffix === 0n) throw unsatisfiable();
    start = suffix > total ? 0n : total - suffix;
    end = total;
  } else {
    start = rangeNumber(first);
    end = total;
    if (last !== '') {
      const through = rangeNumber(last);
      if (through < start) return null;
      end = through + 1n < total ? through + 1n : total;
    }
  }
  if (start >= total) throw unsatisfiable();
  return [Number(start), Number(end)];
}

/**
 * Applies `If-Match`, `If-None-Match`, `If-Modified-Since` and
 * `If-Unmodified-Since` (RFC 9110 order) under the given header names:
 * `304` when a read should answer Not Modified, otherwise `null`.
 */
function checkReadConditions(request, info, prefix, copy) {
  const header = (name) => request.header(`${prefix}${name}`);
  const since = (name) => {
    const value = header(name);
    return value === null ? null : parseRfc1123(value);
  };
  const matches = (list) =>
    list
      .split(',')
      .some((etag) => trimRust(etag) === '*' || trimQuotes(trimRust(etag)) === info.etag);
  const seconds = Math.floor(info.lastModified / 1000);
  const ifMatch = header('if-match');
  const unmodified = since('if-unmodified-since');
  if (ifMatch !== null) {
    if (!matches(ifMatch)) throw S3Error.preconditionFailed();
  } else if (unmodified !== null && seconds > Math.floor(unmodified / 1000)) {
    throw S3Error.preconditionFailed();
  }
  const ifNoneMatch = header('if-none-match');
  const modified = since('if-modified-since');
  const notModified =
    ifNoneMatch !== null
      ? matches(ifNoneMatch)
      : modified !== null && seconds <= Math.floor(modified / 1000);
  if (!notModified) return null;
  if (copy) throw S3Error.preconditionFailed();
  return 304;
}

function objectHeaders(response, info, checksums) {
  response
    .withHeader('ETag', quoted(info.etag))
    .withHeader('Last-Modified', rfc1123(info.lastModified))
    .withHeader('Accept-Ranges', 'bytes')
    .withHeader('Content-Type', info.meta.contentType ?? 'binary/octet-stream');
  for (const [name, value] of info.meta.user) response.withHeader(`x-amz-meta-${name}`, value);
  for (const [name, value] of info.meta.headers) {
    if (!name.startsWith(CHECKSUM_PREFIX) || checksums) response.withHeader(name, value);
  }
  if (info.parts.length > 1) response.withHeader('x-amz-mp-parts-count', info.parts.length);
  return response;
}

const RESPONSE_OVERRIDES = [
  ['response-content-type', 'Content-Type'],
  ['response-content-language', 'Content-Language'],
  ['response-expires', 'Expires'],
  ['response-cache-control', 'Cache-Control'],
  ['response-content-disposition', 'Content-Disposition'],
  ['response-content-encoding', 'Content-Encoding'],
];

async function getObject(store, request, bucket, key, head) {
  if (request.hasQuery('partNumber')) {
    throw S3Error.notImplemented('GET by part number is not supported.');
  }
  const info = await store.headObject(bucket, key);
  const status = checkReadConditions(request, info, '', false);
  if (status !== null) {
    return new Response(status)
      .withHeader('ETag', quoted(info.etag))
      .withHeader('Last-Modified', rfc1123(info.lastModified));
  }
  const rangeHeader = request.header('range');
  const range = rangeHeader === null ? null : parseRange(rangeHeader, info.size);
  const mode = request.header('x-amz-checksum-mode');
  const checksums = range === null && mode !== null && asciiLower(mode) === 'enabled';
  const response = objectHeaders(new Response(200), info, checksums);
  if (range !== null) {
    response.status = 206;
    response.withHeader('Content-Range', `bytes ${range[0]}-${range[1] - 1}/${info.size}`);
  }
  for (const [query, name] of RESPONSE_OVERRIDES) {
    const value = request.queryValue(query);
    if (value === null) continue;
    const lower = asciiLower(name);
    response.headers = response.headers.filter(([field]) => asciiLower(field) !== lower);
    response.withHeader(name, value);
  }
  const [start, end] = range ?? [0, info.size];
  if (head) {
    response.contentLength = end - start;
    return response;
  }
  const [, data] = await store.readObject(bucket, key, range);
  return response.withBody(data);
}

/** `[bucket, key]` of `x-amz-copy-source`. */
export function copySource(request) {
  let source = request.header('x-amz-copy-source') ?? '';
  const version = source.indexOf('?versionId=');
  if (version >= 0) source = source.slice(0, version);
  source = percentDecode(source, false);
  if (source.startsWith('/')) source = source.slice(1);
  const slash = source.indexOf('/');
  if (slash > 0 && slash < source.length - 1) {
    return [source.slice(0, slash), source.slice(slash + 1)];
  }
  throw S3Error.invalidArgument(
    'Copy Source must mention the source bucket and key: sourcebucket/sourcekey.',
  );
}

async function copyObject(store, request, bucket, key) {
  const [sourceBucket, sourceKey] = copySource(request);
  const source = await store.headObject(sourceBucket, sourceKey);
  checkReadConditions(request, source, 'x-amz-copy-source-', true);
  const directive = request.header('x-amz-metadata-directive');
  const replace = directive !== null && asciiLower(directive) === 'replace';
  if (!replace && sourceBucket === bucket && sourceKey === key) {
    throw new S3Error(
      'InvalidRequest',
      400,
      "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata, storage class, website redirect location or encryption attributes.",
    );
  }
  let meta = source.meta;
  if (replace) {
    meta = metaOf(request, false);
    meta.headers.push(...source.meta.headers.filter(([name]) => name.startsWith(CHECKSUM_PREFIX)));
    meta = normalizedMeta(meta);
  }
  const [, data] = await store.readObject(sourceBucket, sourceKey, null);
  const info = await store.putObject(bucket, key, data, meta, writeCondition(request));
  const xml = new Writer('CopyObjectResult');
  xml.leaf('LastModified', iso8601(info.lastModified)).leaf('ETag', quoted(info.etag));
  return Response.xml(200, xml.finish());
}

function partNumber(request) {
  const number = parseU32(request.queryValue('partNumber'));
  if (number === null) {
    throw S3Error.invalidArgument('Part number must be an integer between 1 and 10000, inclusive.');
  }
  return number;
}

async function uploadPart(store, request, bucket, key, upload) {
  const number = partNumber(request);
  if (request.header('x-amz-copy-source') === null) {
    const etag = await store.uploadPart(bucket, key, upload, number, request.body);
    return new Response(200).withHeader('ETag', quoted(etag));
  }
  const [sourceBucket, sourceKey] = copySource(request);
  const source = await store.headObject(sourceBucket, sourceKey);
  checkReadConditions(request, source, 'x-amz-copy-source-', true);
  const rangeHeader = request.header('x-amz-copy-source-range');
  const range = rangeHeader === null ? null : parseRange(rangeHeader, source.size);
  const [, data] = await store.readObject(sourceBucket, sourceKey, range);
  const etag = await store.uploadPart(bucket, key, upload, number, data);
  const xml = new Writer('CopyPartResult');
  xml.leaf('LastModified', iso8601(nowMillis())).leaf('ETag', quoted(etag));
  return Response.xml(200, xml.finish());
}

const strict = new TextDecoder('utf-8', { fatal: true });

function bodyXml(request) {
  let text;
  try {
    text = strict.decode(request.body);
  } catch {
    throw new S3Error('MalformedXML', 400, 'The XML you provided was not well-formed.');
  }
  return parse(text);
}

async function completeUpload(store, request, bucket, key, upload) {
  const root = bodyXml(request);
  const parts = root.all('Part').map((part) => {
    const text = part.textOf('PartNumber');
    const number = text === null ? null : parseU32(trimRust(text));
    if (number === null) throw new S3Error('MalformedXML', 400, 'A part has no PartNumber.');
    return [number, trimRust(part.textOf('ETag') ?? '')];
  });
  const info = await store.completeUpload(bucket, key, upload, parts);
  const xml = new Writer('CompleteMultipartUploadResult');
  xml
    .leaf('Location', `/${bucket}/${percentEncode(key, true)}`)
    .leaf('Bucket', bucket)
    .leaf('Key', key)
    .leaf('ETag', quoted(info.etag));
  return Response.xml(200, xml.finish());
}

async function deleteObjects(store, request, bucket) {
  const root = bodyXml(request);
  const quiet = trimRust(root.textOf('Quiet') ?? '') === 'true';
  const keys = root
    .all('Object')
    .map((object) => object.textOf('Key'))
    .filter((key) => key !== null);
  if (keys.length > 1000) {
    throw new S3Error('MalformedXML', 400, 'At most 1000 keys can be deleted at once.');
  }
  await store.headBucket(bucket);
  const xml = new Writer('DeleteResult');
  for (const key of keys) {
    try {
      await store.deleteObject(bucket, key);
      if (!quiet) xml.start('Deleted').leaf('Key', key).end();
    } catch (failure) {
      const error = S3Error.from(failure);
      xml
        .start('Error')
        .leaf('Key', key)
        .leaf('Code', error.code)
        .leaf('Message', error.message)
        .end();
    }
  }
  return Response.xml(200, xml.finish());
}
