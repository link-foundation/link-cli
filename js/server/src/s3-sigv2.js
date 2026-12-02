// AWS Signature Version 2 for S3, which older clients still send:
// `Authorization: AWS <key>:<signature>` and presigned URLs with
// `AWSAccessKeyId`, `Expires` and `Signature`. Port of
// rust/src/object_storage/sigv2.rs.
//
// Reference: https://docs.aws.amazon.com/AmazonS3/latest/userguide/RESTAuthentication.html

import { parseU64, trimRust } from './graphql-json.js';
import { percentDecode } from './s3-descriptor.js';
import { base64, hmacSha1 } from './s3-digest.js';
import {
  asciiLower,
  checkSkew,
  constantTimeEq,
  headerValue,
  mismatch,
  secretOf,
} from './s3-sigv4.js';
import { compareText, S3Error } from './s3-store.js';
import { parseAmzDate, parseRfc1123 } from './s3-time.js';

/** The query parameters that are part of the signed resource. */
export const SUB_RESOURCES = Object.freeze([
  'accelerate',
  'acl',
  'analytics',
  'cors',
  'defaultObjectAcl',
  'delete',
  'inventory',
  'legal-hold',
  'lifecycle',
  'location',
  'logging',
  'metrics',
  'notification',
  'object-lock',
  'partNumber',
  'policy',
  'replication',
  'requestPayment',
  'response-cache-control',
  'response-content-disposition',
  'response-content-encoding',
  'response-content-language',
  'response-content-type',
  'response-expires',
  'restore',
  'retention',
  'select',
  'select-type',
  'storageClass',
  'tagging',
  'torrent',
  'uploadId',
  'uploads',
  'versionId',
  'versioning',
  'versions',
  'website',
  'encryption',
  'ownershipControls',
  'publicAccessBlock',
  'intelligent-tiering',
]);

/** Whether the request is signed with Signature Version 2. */
export const isSigned = (headers, query) =>
  (headerValue(headers, 'authorization') ?? '').startsWith('AWS ') ||
  (query.some(([name]) => name === 'AWSAccessKeyId') &&
    query.some(([name]) => name === 'Signature'));

/** Rust's ordering of `(String, Option<String>)`: `None` first. */
function compareResource([leftName, leftValue], [rightName, rightValue]) {
  const byName = compareText(leftName, rightName);
  if (byName !== 0 || leftValue === rightValue) return byName;
  if (leftValue === null) return -1;
  if (rightValue === null) return 1;
  return compareText(leftValue, rightValue);
}

/** The path and the sub-resources of the query, as they are signed. */
export function canonicalResource(resourcePath, rawQuery) {
  const pairs = [];
  for (const pair of rawQuery.split('&')) {
    if (pair === '') continue;
    const equals = pair.indexOf('=');
    const name = percentDecode(equals < 0 ? pair : pair.slice(0, equals), true);
    if (!SUB_RESOURCES.includes(name)) continue;
    pairs.push([name, equals < 0 ? null : percentDecode(pair.slice(equals + 1), true)]);
  }
  pairs.sort(compareResource);
  let resource = resourcePath === '' ? '/' : resourcePath;
  pairs.forEach(([name, value], index) => {
    resource += `${index === 0 ? '?' : '&'}${name}${value === null ? '' : `=${value}`}`;
  });
  return resource;
}

/** The text a Signature Version 2 request signs. */
export function stringToSign(method, headers, date, resource) {
  const value = (name) => trimRust(headerValue(headers, name) ?? '');
  const amz = [];
  for (const [rawName, rawValue] of headers) {
    const name = asciiLower(rawName);
    if (!name.startsWith('x-amz-')) continue;
    const known = amz.find(([field]) => field === name);
    if (known === undefined) amz.push([name, trimRust(rawValue)]);
    else known[1] += `,${trimRust(rawValue)}`;
  }
  amz.sort(([left], [right]) => compareText(left, right));
  let text = `${method}\n${value('content-md5')}\n${value('content-type')}\n${date}\n`;
  for (const [name, field] of amz) text += `${name}:${field}\n`;
  return text + resource;
}

/** `base64(HMAC-SHA1(secret, stringToSign))`. */
export const signature = (secret, text) =>
  base64(hmacSha1(Buffer.from(secret, 'utf8'), Buffer.from(text, 'utf8')));

const missing = () =>
  new S3Error(
    'AuthorizationQueryParametersError',
    400,
    'Query-string authentication requires AWSAccessKeyId, Signature and Expires.',
  );

function headerClaim(authorization, headers, now) {
  const rest = authorization.startsWith('AWS ') ? trimRust(authorization.slice(4)) : null;
  const colon = rest === null ? -1 : rest.lastIndexOf(':');
  if (colon < 0) {
    throw new S3Error(
      'AuthorizationHeaderMalformed',
      400,
      'The authorization header is malformed.',
    );
  }
  const amz = headerValue(headers, 'x-amz-date');
  let signedAt;
  let date;
  if (amz !== null) {
    signedAt = parseRfc1123(trimRust(amz)) ?? parseAmzDate(trimRust(amz));
    date = '';
  } else {
    date = trimRust(headerValue(headers, 'date') ?? '');
    signedAt = parseRfc1123(date);
  }
  if (signedAt === null) throw new S3Error('AccessDenied', 403, 'The request has no date.');
  checkSkew(now, signedAt);
  return [rest.slice(0, colon), rest.slice(colon + 1), date];
}

function queryClaim(query, now) {
  const get = (name) => {
    const found = query.find(([field]) => field === name);
    if (found === undefined) throw missing();
    return found[1];
  };
  const expires = get('Expires');
  const seconds = parseU64(expires);
  if (seconds === null) throw missing();
  if (BigInt(Math.floor(now / 1000)) > seconds) {
    throw new S3Error('AccessDenied', 403, 'Request has expired');
  }
  return [get('AWSAccessKeyId'), get('Signature'), expires];
}

/**
 * Verifies a Signature Version 2 request against the known credentials;
 * resolves to the access key it was signed with.
 */
export function verify(credentials, method, resourcePath, rawQuery, query, headers, now) {
  const authorization = headerValue(headers, 'authorization');
  const [accessKey, claimed, date] =
    authorization === null ? queryClaim(query, now) : headerClaim(authorization, headers, now);
  const secret = secretOf(credentials, accessKey);
  const resource = canonicalResource(resourcePath, rawQuery);
  const expected = signature(secret.secretKey, stringToSign(method, headers, date, resource));
  if (!constantTimeEq(expected, claimed)) throw mismatch();
  return accessKey;
}
