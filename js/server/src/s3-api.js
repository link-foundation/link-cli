// The S3 REST API over an object store: routing a `Request` to its operation
// and the operation's result to a `Response`. Port of
// rust/src/object_storage/api.rs; the listings are in s3-api-list.js.
//
// Requests reach this module authenticated and with their bodies decoded
// (see s3-server.js); this module applies the bucket policy and CORS, keeps
// the reserved `.clink/` keys and `clink-*` metadata from clients and lets
// replicated requests (another `clink`) through to the store below the
// features. The sub-resources are in s3-api-config.js.

import { parseU32 } from './link.js';
import { parseU64, trimRust } from './graphql-json.js';
import {
  BUCKET_CONFIGS,
  bucketConfig,
  methodNotAllowed,
  objectAcl,
  objectTagging,
  withVersion,
} from './s3-api-config.js';
import { listObjects, listParts, listUploads, listVersions, owner } from './s3-api-list.js';
import { actualHeaders, parseCors, preflight } from './s3-cors.js';
import { percentDecode, percentEncode } from './s3-descriptor.js';
import { markerSource, RESERVED_PREFIX, TAGGING } from './s3-feature.js';
import { Response } from './s3-http.js';
import { accessDenied, authorize, checksOf, parsePolicy, resourceOf } from './s3-policy.js';
import { asciiLower } from './s3-sigv4.js';
import {
  copyObjectOf,
  normalizedMeta,
  nowMillis,
  objectMeta,
  rawOf,
  S3Error,
  STORED_HEADERS,
  trimQuotes,
  userValue,
  withUser,
  WriteCondition,
} from './s3-store.js';
import { decodeTags, encodeTags, parseTagHeader } from './s3-tags.js';
import { iso8601, parseRfc1123, rfc1123 } from './s3-time.js';
import { errorBody, escape, parse, parseBody, Writer } from './s3-xml.js';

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

/** The XML error response of `error`, with the headers it carries. */
export function errorResponse(error, resource, requestId) {
  return withHeaders(
    Response.xml(error.status, errorBody(error, resource, requestId)),
    error.headers,
  );
}

function withHeaders(response, headers) {
  for (const [name, value] of headers) response.withHeader(name, value);
  return response;
}

/** The header that marks a request from another `clink` (features-spec.md section 3.1). */
export const REPLICATED = 'x-clink-replicated';

/** The context of a request the server did not describe: local and trusted. */
const LOCAL = Object.freeze({
  anonymous: false,
  accessKey: null,
  sourceIp: null,
  secure: false,
  hasCredentials: false,
});

const reserved = () => S3Error.invalidArgument('Keys starting with .clink/ are reserved.');

/**
 * Executes one request against the store, a `FeatureObjectStore`. The
 * request's `context` (s3-server.js) says who sent it: `anonymous`,
 * `accessKey`, `sourceIp` and `secure`.
 */
export async function handle(store, settings, request) {
  let cors = [];
  try {
    const context = request.context ?? LOCAL;
    const replicated = request.header(REPLICATED) === '1';
    if (replicated && context.anonymous) throw accessDenied();
    const [bucket, key] = address(request, settings);
    const data = replicated ? rawOf(store) : store;
    const call = {
      store,
      data,
      settings,
      request,
      bucket,
      key,
      context,
      replicated,
    };
    call.policies = new Map();
    if (request.method === 'OPTIONS') return await preflightOf(call);
    if (!replicated) {
      cors = await corsHeaders(call);
      await authorizeCall(call);
    }
    return withHeaders(await route(call), cors);
  } catch (error) {
    return withHeaders(errorResponse(S3Error.from(error), request.rawPath, ''), cors);
  }
}

async function corsRules(store, bucket) {
  const text = await store.getBucketConfig(bucket, 'cors');
  return text === null ? [] : parseCors(parse(text));
}

/** The CORS headers of an actual request: those of the first rule that matches, or none. */
async function corsHeaders({ store, request, bucket }) {
  const origin = request.header('origin');
  if (origin === null || bucket === '') return [];
  try {
    return actualHeaders(await corsRules(store, bucket), origin, request.method);
  } catch {
    return [];
  }
}

const badRequest = (name) =>
  new S3Error('BadRequest', 400, `Insufficient information. ${name} request header needed.`);

/** `OPTIONS`: a CORS preflight, never authenticated. */
async function preflightOf({ store, request, bucket }) {
  const origin = request.header('origin');
  const method = request.header('access-control-request-method');
  if (origin === null) throw badRequest('Origin');
  if (method === null) throw badRequest('Access-Control-Request-Method');
  if (bucket === '') throw methodNotAllowed();
  const rules = await corsRules(store, bucket);
  const requested = request.header('access-control-request-headers');
  return withHeaders(new Response(200), preflight(rules, origin, method, requested));
}

/** The policy statements of `bucket`, or `null`: none, or no such bucket (the operation says). */
async function statementsOf(call, bucket) {
  if (!call.policies.has(bucket)) {
    let text = null;
    try {
      text = await call.store.getBucketConfig(bucket, 'policy');
    } catch (error) {
      if (!S3Error.from(error).isClientError()) throw error;
    }
    const statements = text === null ? null : parsePolicy(Buffer.from(text, 'utf8'), bucket);
    call.policies.set(bucket, statements);
  }
  return call.policies.get(bucket);
}

/** Checks the bucket policy (features-spec.md section 4.1); `AccessDenied` when it refuses. */
async function authorizeCall(call) {
  const { request, bucket, key, context } = call;
  const create = key === '' && request.method === 'PUT' && request.query.length === 0;
  if (bucket === '' || create || (key === '' && request.hasQuery('policy'))) {
    if (context.anonymous) throw accessDenied();
    return;
  }
  const copy =
    key !== '' && request.method === 'PUT' && request.header('x-amz-copy-source') !== null;
  const source = copy ? copySource(request).slice(0, 2) : null;
  const checks = checksOf(request, bucket, key, source);
  // DeleteObjects checks each key it deletes.
  const each = request.method === 'POST' && request.hasQuery('delete');
  if (checks.length === 0 && context.anonymous && !each) throw accessDenied();
  for (const check of checks) authorize(await statementsOf(call, check.bucket), check, context);
}

async function route(call) {
  const { data, request, bucket, key } = call;
  const method = request.method;
  if (bucket === '') {
    if (method === 'GET') return listBuckets(data);
    throw methodNotAllowed();
  }
  if (key === '') return bucketOperation(call);
  const write = method !== 'GET' && method !== 'HEAD';
  if (write && !call.replicated && key.startsWith(RESERVED_PREFIX)) throw reserved();
  if (request.hasQuery('tagging')) return objectTagging(call);
  if (request.hasQuery('acl')) return objectAcl(call);
  const upload = request.queryValue('uploadId');
  if (method === 'PUT') {
    if (upload !== null) return uploadPart(call, upload);
    if (request.header('x-amz-copy-source') !== null) return copyObject(call);
    return putObject(call);
  }
  if (method === 'GET' && upload !== null) return listParts(data, request, bucket, key, upload);
  if ((method === 'GET' || method === 'HEAD') && upload === null) {
    return getObject(call, method === 'HEAD');
  }
  if (method === 'DELETE') {
    if (upload === null) return deleteObject(call);
    await data.abortUpload(bucket, key, upload);
    return new Response(204);
  }
  if (method === 'POST' && upload === null && request.hasQuery('uploads')) {
    const id = await data.createUpload(bucket, key, clientMeta(call, false));
    const xml = new Writer('InitiateMultipartUploadResult');
    xml.leaf('Bucket', bucket).leaf('Key', key).leaf('UploadId', id);
    return Response.xml(200, xml.finish());
  }
  if (method === 'POST' && upload !== null) return completeUpload(call, upload);
  throw methodNotAllowed();
}

const UNSUPPORTED = [
  'website',
  'replication',
  'encryption',
  'notification',
  'logging',
  'object-lock',
  'ownershipControls',
  'publicAccessBlock',
  'accelerate',
  'requestPayment',
  'analytics',
  'metrics',
  'inventory',
  'intelligent-tiering',
];

async function bucketOperation(call) {
  const { store, data, settings, request, bucket } = call;
  const unsupported = UNSUPPORTED.find((name) => request.hasQuery(name));
  if (unsupported !== undefined) {
    throw S3Error.notImplemented(`The bucket ${unsupported} subresource is not supported.`);
  }
  const config = BUCKET_CONFIGS.find((name) => request.hasQuery(name));
  if (config !== undefined) return bucketConfig(call, config);
  const method = request.method;
  if (method === 'PUT' && request.query.length === 0) {
    await data.createBucket(bucket);
    return new Response(200).withHeader('Location', `/${bucket}`);
  }
  if (method === 'DELETE') {
    await data.deleteBucket(bucket);
    return new Response(204);
  }
  if (method === 'HEAD') {
    await data.headBucket(bucket);
    return new Response(200).withHeader('x-amz-bucket-region', settings.region);
  }
  if (method === 'POST' && request.hasQuery('delete')) return deleteObjects(call);
  if (method !== 'GET') throw methodNotAllowed();
  if (request.hasQuery('location')) {
    await data.headBucket(bucket);
    const region = settings.region === 'us-east-1' ? '' : settings.region;
    return Response.xml(200, new Writer('LocationConstraint').raw(escape(region)).finish());
  }
  const all = call.replicated;
  if (request.hasQuery('versions')) return listVersions(store, request, bucket);
  if (request.hasQuery('uploads')) return listUploads(data, request, bucket, all);
  return listObjects(data, request, bucket, all);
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
 * `x-amz-checksum-*` values it carried too; with `strip`, without the
 * reserved `clink-*` user metadata.
 */
export function metaOf(request, checksums, strip = false) {
  const meta = objectMeta({ contentType: request.header('content-type') });
  for (const [name, value] of request.headers) {
    if (name.startsWith('x-amz-meta-')) {
      const field = name.slice('x-amz-meta-'.length);
      if (!strip || !field.startsWith(CLINK)) meta.user.push([field, value]);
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

const CLINK = 'clink-';

/** `meta` with the tags `tags` in place of those it has. */
const tagged = (meta, tags) =>
  withUser(meta, [TAGGING], tags.length > 0 ? [[TAGGING, encodeTags(tags)]] : []);

/**
 * The metadata of a client's write: `metaOf` without `clink-*` and with the
 * tags of `x-amz-tagging`; a replicated request's as it came.
 */
function clientMeta(call, checksums) {
  const meta = metaOf(call.request, checksums, !call.replicated);
  if (call.replicated) return meta;
  return tagged(meta, parseTagHeader(call.request.header('x-amz-tagging') ?? ''));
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

async function putObject(call) {
  const { data, request, bucket, key } = call;
  const meta = clientMeta(call, true);
  const info = await data.putObject(bucket, key, request.body, meta, writeCondition(request));
  const response = new Response(200).withHeader('ETag', quoted(info.etag));
  for (const [name, value] of info.meta.headers) {
    if (name.startsWith(CHECKSUM_PREFIX)) response.withHeader(name, value);
  }
  return withVersion(response, info.versionId);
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

/** The headers of an object; `strip` leaves out the reserved `clink-*` metadata. */
function objectHeaders(response, info, checksums, strip) {
  response
    .withHeader('ETag', quoted(info.etag))
    .withHeader('Last-Modified', rfc1123(info.lastModified))
    .withHeader('Accept-Ranges', 'bytes')
    .withHeader('Content-Type', info.meta.contentType ?? 'binary/octet-stream');
  for (const [name, value] of info.meta.user) {
    if (!strip || !name.startsWith(CLINK)) response.withHeader(`x-amz-meta-${name}`, value);
  }
  for (const [name, value] of info.meta.headers) {
    if (!name.startsWith(CHECKSUM_PREFIX) || checksums) response.withHeader(name, value);
  }
  if (info.parts.length > 1) response.withHeader('x-amz-mp-parts-count', info.parts.length);
  const tags = decodeTags(userValue(info.meta, TAGGING)).length;
  if (strip && tags > 0) response.withHeader('x-amz-tagging-count', tags);
  return withVersion(response, info.versionId);
}

const RESPONSE_OVERRIDES = [
  ['response-content-type', 'Content-Type'],
  ['response-content-language', 'Content-Language'],
  ['response-expires', 'Expires'],
  ['response-cache-control', 'Cache-Control'],
  ['response-content-disposition', 'Content-Disposition'],
  ['response-content-encoding', 'Content-Encoding'],
];

async function getObject(call, head) {
  const { data, request, bucket, key } = call;
  if (request.hasQuery('partNumber')) {
    throw S3Error.notImplemented('GET by part number is not supported.');
  }
  const version = { versionId: request.queryValue('versionId') };
  const info = await data.headObject(bucket, key, version);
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
  const response = objectHeaders(new Response(200), info, checksums, !call.replicated);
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
  const [, body] = await data.readObject(bucket, key, range, version);
  return response.withBody(body);
}

const VERSION_QUERY = '?versionId=';

/** `[bucket, key, versionId]` of `x-amz-copy-source`; the version is `null` when it names none. */
export function copySource(request) {
  let source = request.header('x-amz-copy-source') ?? '';
  let versionId = null;
  const version = source.indexOf(VERSION_QUERY);
  if (version >= 0) {
    versionId = source.slice(version + VERSION_QUERY.length);
    source = source.slice(0, version);
  }
  source = percentDecode(source, false);
  if (source.startsWith('/')) source = source.slice(1);
  const slash = source.indexOf('/');
  if (slash > 0 && slash < source.length - 1) {
    return [source.slice(0, slash), source.slice(slash + 1), versionId];
  }
  throw S3Error.invalidArgument(
    'Copy Source must mention the source bucket and key: sourcebucket/sourcekey.',
  );
}

const replaces = (request, name) => {
  const directive = request.header(name);
  return directive !== null && asciiLower(directive) === 'replace';
};

async function copyObject(call) {
  const { data, request, bucket, key } = call;
  const [sourceBucket, sourceKey, sourceVersion] = copySource(request);
  const source = await data
    .headObject(sourceBucket, sourceKey, { versionId: sourceVersion })
    .catch((error) => {
      throw error.code === 'MethodNotAllowed' ? markerSource() : error;
    });
  checkReadConditions(request, source, 'x-amz-copy-source-', true);
  const replace = replaces(request, 'x-amz-metadata-directive');
  const retag = replaces(request, 'x-amz-tagging-directive');
  const itself = sourceBucket === bucket && sourceKey === key && sourceVersion === null;
  if (!replace && !retag && itself) {
    throw new S3Error(
      'InvalidRequest',
      400,
      "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata, storage class, website redirect location or encryption attributes.",
    );
  }
  let meta = source.meta;
  if (replace) {
    meta = metaOf(request, false, !call.replicated);
    meta.headers.push(...source.meta.headers.filter(([name]) => name.startsWith(CHECKSUM_PREFIX)));
    meta = normalizedMeta(meta);
  }
  if (!call.replicated) {
    const tags = retag
      ? parseTagHeader(request.header('x-amz-tagging') ?? '')
      : decodeTags(userValue(source.meta, TAGGING));
    meta = tagged(meta, tags);
  }
  const condition = writeCondition(request);
  const info = await copyObjectOf(
    data,
    sourceBucket,
    sourceKey,
    bucket,
    key,
    meta,
    condition,
    sourceVersion,
  );
  const xml = new Writer('CopyObjectResult');
  xml.leaf('LastModified', iso8601(info.lastModified)).leaf('ETag', quoted(info.etag));
  const response = withVersion(Response.xml(200, xml.finish()), info.versionId);
  return copiedFrom(response, info.sourceVersionId);
}

/** `response` with `x-amz-copy-source-version-id` when the source has a version id. */
const copiedFrom = (response, versionId) =>
  versionId === null || versionId === undefined
    ? response
    : response.withHeader('x-amz-copy-source-version-id', versionId);

function partNumber(request) {
  const number = parseU32(request.queryValue('partNumber'));
  if (number === null) {
    throw S3Error.invalidArgument('Part number must be an integer between 1 and 10000, inclusive.');
  }
  return number;
}

async function uploadPart(call, upload) {
  const { data, request, bucket, key } = call;
  const number = partNumber(request);
  if (request.header('x-amz-copy-source') === null) {
    const etag = await data.uploadPart(bucket, key, upload, number, request.body);
    return new Response(200).withHeader('ETag', quoted(etag));
  }
  const [sourceBucket, sourceKey, versionId] = copySource(request);
  const source = await data.headObject(sourceBucket, sourceKey, { versionId });
  checkReadConditions(request, source, 'x-amz-copy-source-', true);
  const rangeHeader = request.header('x-amz-copy-source-range');
  const range = rangeHeader === null ? null : parseRange(rangeHeader, source.size);
  const [, body] = await data.readObject(sourceBucket, sourceKey, range, {
    versionId,
  });
  const etag = await data.uploadPart(bucket, key, upload, number, body);
  const xml = new Writer('CopyPartResult');
  xml.leaf('LastModified', iso8601(nowMillis())).leaf('ETag', quoted(etag));
  return copiedFrom(Response.xml(200, xml.finish()), source.versionId);
}

async function completeUpload(call, upload) {
  const { data, request, bucket, key } = call;
  const root = parseBody(request.body);
  const parts = root.all('Part').map((part) => {
    const text = part.textOf('PartNumber');
    const number = text === null ? null : parseU32(trimRust(text));
    if (number === null) throw new S3Error('MalformedXML', 400, 'A part has no PartNumber.');
    return [number, trimRust(part.textOf('ETag') ?? '')];
  });
  const info = await data.completeUpload(bucket, key, upload, parts);
  const xml = new Writer('CompleteMultipartUploadResult');
  xml
    .leaf('Location', `/${bucket}/${percentEncode(key, true)}`)
    .leaf('Bucket', bucket)
    .leaf('Key', key)
    .leaf('ETag', quoted(info.etag));
  return withVersion(Response.xml(200, xml.finish()), info.versionId);
}

/** `DeleteObject` (and `?versionId`): `204` with the version and marker it made or removed. */
async function deleteObject({ data, request, bucket, key }) {
  const versionId = request.queryValue('versionId');
  const result = (await data.deleteObject(bucket, key, { versionId })) ?? {};
  const response = withVersion(new Response(204), result.versionId);
  return result.deleteMarker ? response.withHeader('x-amz-delete-marker', 'true') : response;
}

/** One key of `DeleteObjects`: checked as `DeleteObject` would be, then deleted. */
async function deleteOne(call, key, versionId) {
  const { data, bucket, context } = call;
  if (!call.replicated) {
    if (key.startsWith(RESERVED_PREFIX)) throw reserved();
    const action = versionId === null ? 's3:DeleteObject' : 's3:DeleteObjectVersion';
    const check = { bucket, action, resource: resourceOf(bucket, key) };
    authorize(await statementsOf(call, bucket), check, context);
  }
  return (await data.deleteObject(bucket, key, { versionId })) ?? {};
}

async function deleteObjects(call) {
  const { data, request, bucket } = call;
  const root = parseBody(request.body);
  const quiet = trimRust(root.textOf('Quiet') ?? '') === 'true';
  const objects = root
    .all('Object')
    .map((object) => [object.textOf('Key'), object.textOf('VersionId')])
    .filter(([key]) => key !== null);
  if (objects.length > 1000) {
    throw new S3Error('MalformedXML', 400, 'At most 1000 keys can be deleted at once.');
  }
  await data.headBucket(bucket);
  const xml = new Writer('DeleteResult');
  for (const [key, versionId] of objects) {
    try {
      const result = await deleteOne(call, key, versionId);
      if (quiet) continue;
      xml.start('Deleted').leaf('Key', key);
      if (versionId !== null) xml.leaf('VersionId', versionId);
      if (result.deleteMarker) {
        xml.leaf('DeleteMarker', true).leaf('DeleteMarkerVersionId', result.versionId);
      }
      xml.end();
    } catch (failure) {
      const error = S3Error.from(failure);
      xml.start('Error').leaf('Key', key);
      if (versionId !== null) xml.leaf('VersionId', versionId);
      xml.leaf('Code', error.code).leaf('Message', error.message).end();
    }
  }
  return Response.xml(200, xml.finish());
}
