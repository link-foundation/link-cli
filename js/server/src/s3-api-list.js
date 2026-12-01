// The listings of the S3 REST API: `ListObjects` (V1 and V2), paged and
// rolled up by delimiter, `ListMultipartUploads` and `ListParts`. Port of the
// listing half of rust/src/object_storage/api.rs.

import { parseU32 } from './link.js';
import { parseU64 } from './graphql-json.js';
import { percentEncode } from './s3-descriptor.js';
import { base64, base64Decode } from './s3-digest.js';
import { Response } from './s3-http.js';
import { comparePairs, compareText, S3Error } from './s3-store.js';
import { iso8601 } from './s3-time.js';
import { Writer } from './s3-xml.js';

/** The owner every listing names. */
export const OWNER = 'clink';
const MAX_KEYS = 1000;

const quoted = (etag) => `"${etag}"`;

/** Appends the `<Owner>` (or `name`) element of every listing. */
export const owner = (xml, name = 'Owner') =>
  xml.start(name).leaf('ID', OWNER).leaf('DisplayName', OWNER).end();

function maxKeys(request, name) {
  const value = request.queryValue(name);
  if (value === null) return MAX_KEYS;
  const parsed = parseU64(value);
  if (parsed === null) {
    throw S3Error.invalidArgument(`Provided ${name} not an integer or within integer range`);
  }
  return parsed < BigInt(MAX_KEYS) ? Number(parsed) : MAX_KEYS;
}

/**
 * One page of a listing: the objects and common prefixes after `marker`,
 * whether it was cut short and the last key or prefix on it.
 */
export function page(objects, prefix, delimiter, marker, max) {
  const result = { contents: [], prefixes: [], truncated: false, last: null };
  const rolledUp = delimiter !== '' && marker.endsWith(delimiter);
  for (const object of objects) {
    if (compareText(object.key, marker) <= 0 || (rolledUp && object.key.startsWith(marker))) {
      continue;
    }
    const at = delimiter === '' ? -1 : object.key.indexOf(delimiter, prefix.length);
    const common = at < 0 ? null : object.key.slice(0, at + delimiter.length);
    if (common !== null && result.prefixes.at(-1) === common) continue;
    if (result.contents.length + result.prefixes.length >= max) {
      result.truncated = true;
      break;
    }
    if (common !== null) {
      result.last = common;
      result.prefixes.push(common);
    } else {
      result.last = object.key;
      result.contents.push(object);
    }
  }
  return result;
}

const strict = new TextDecoder('utf-8', { fatal: true });

function continuationMarker(token) {
  const bytes = base64Decode(token);
  try {
    if (bytes === null) throw new Error('not base64');
    return strict.decode(bytes);
  } catch {
    throw S3Error.invalidArgument('The continuation token provided is incorrect');
  }
}

/** `ListObjects` and `ListObjectsV2` (`list-type=2`). */
export async function listObjects(store, request, bucket) {
  const v2 = request.queryValue('list-type') === '2';
  const prefix = request.queryValue('prefix') ?? '';
  const delimiter = request.queryValue('delimiter') ?? '';
  const url = request.queryValue('encoding-type') === 'url';
  const encode = (text) => (url ? percentEncode(text, true) : text);
  const max = maxKeys(request, 'max-keys');
  const token = request.queryValue('continuation-token');
  const after = request.queryValue('start-after');
  let marker;
  if (!v2) marker = request.queryValue('marker') ?? '';
  else if (token !== null) marker = continuationMarker(token);
  else marker = after ?? '';
  const objects = await store.listObjects(bucket, prefix);
  const listed = page(objects, prefix, delimiter, marker, max);
  const xml = new Writer('ListBucketResult');
  xml
    .leaf('Name', bucket)
    .leaf('Prefix', encode(prefix))
    .leaf('MaxKeys', max)
    .leaf('IsTruncated', listed.truncated);
  if (delimiter !== '') xml.leaf('Delimiter', encode(delimiter));
  if (url) xml.leaf('EncodingType', 'url');
  const next = listed.truncated ? listed.last : null;
  if (v2) {
    xml.leaf('KeyCount', listed.contents.length + listed.prefixes.length);
    if (token !== null) xml.leaf('ContinuationToken', token);
    if (after !== null) xml.leaf('StartAfter', encode(after));
    if (next !== null) xml.leaf('NextContinuationToken', base64(Buffer.from(next, 'utf8')));
  } else {
    xml.leaf('Marker', encode(marker));
    if (next !== null) xml.leaf('NextMarker', encode(next));
  }
  const owners = !v2 || request.queryValue('fetch-owner') === 'true';
  for (const object of listed.contents) {
    xml
      .start('Contents')
      .leaf('Key', encode(object.key))
      .leaf('LastModified', iso8601(object.lastModified))
      .leaf('ETag', quoted(object.etag))
      .leaf('Size', object.size)
      .leaf('StorageClass', 'STANDARD');
    if (owners) owner(xml);
    xml.end();
  }
  for (const common of listed.prefixes) {
    xml.start('CommonPrefixes').leaf('Prefix', encode(common)).end();
  }
  return Response.xml(200, xml.finish());
}

/** `ListMultipartUploads`. */
export async function listUploads(store, request, bucket) {
  const prefix = request.queryValue('prefix') ?? '';
  const max = maxKeys(request, 'max-uploads');
  const keyMarker = request.queryValue('key-marker') ?? '';
  const idMarker = request.queryValue('upload-id-marker') ?? '';
  const uploads = (await store.listUploads(bucket)).filter(
    (upload) =>
      upload.key.startsWith(prefix) &&
      (keyMarker === '' || comparePairs([upload.key, upload.uploadId], [keyMarker, idMarker]) > 0),
  );
  const truncated = uploads.length > max;
  const xml = new Writer('ListMultipartUploadsResult');
  xml
    .leaf('Bucket', bucket)
    .leaf('KeyMarker', keyMarker)
    .leaf('UploadIdMarker', idMarker)
    .leaf('Prefix', prefix)
    .leaf('MaxUploads', max)
    .leaf('IsTruncated', truncated);
  const last = uploads[Math.max(max - 1, 0)];
  if (truncated) xml.leaf('NextKeyMarker', last.key).leaf('NextUploadIdMarker', last.uploadId);
  for (const upload of uploads.slice(0, max)) {
    xml
      .start('Upload')
      .leaf('Key', upload.key)
      .leaf('UploadId', upload.uploadId)
      .leaf('Initiated', iso8601(upload.initiated))
      .leaf('StorageClass', 'STANDARD');
    owner(xml, 'Initiator');
    owner(xml);
    xml.end();
  }
  return Response.xml(200, xml.finish());
}

/** `ListParts`. */
export async function listParts(store, request, bucket, key, upload) {
  const max = maxKeys(request, 'max-parts');
  const marker = parseU32(request.queryValue('part-number-marker') ?? '') ?? 0;
  const parts = (await store.listParts(bucket, key, upload)).filter((part) => part.number > marker);
  const truncated = parts.length > max;
  const xml = new Writer('ListPartsResult');
  xml
    .leaf('Bucket', bucket)
    .leaf('Key', key)
    .leaf('UploadId', upload)
    .leaf('PartNumberMarker', marker)
    .leaf('MaxParts', max)
    .leaf('IsTruncated', truncated)
    .leaf('StorageClass', 'STANDARD');
  if (truncated) xml.leaf('NextPartNumberMarker', parts[Math.max(max - 1, 0)].number);
  owner(xml, 'Initiator');
  owner(xml);
  for (const part of parts.slice(0, max)) {
    xml
      .start('Part')
      .leaf('PartNumber', part.number)
      .leaf('LastModified', iso8601(part.lastModified))
      .leaf('ETag', quoted(part.etag))
      .leaf('Size', part.size)
      .end();
  }
  return Response.xml(200, xml.finish());
}
