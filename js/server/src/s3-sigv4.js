// AWS Signature Version 4 for S3: verifying requests signed in the
// `Authorization` header or presigned in the query, the signatures of
// `aws-chunked` bodies and their trailers, and signing requests of our own
// (the S3 client). Port of rust/src/object_storage/sigv4.rs.
//
// Reference: https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-authenticating-requests.html

import { timingSafeEqual } from 'node:crypto';

import { parseU64, trimRust } from './graphql-json.js';
import { percentDecode, percentEncode } from './s3-descriptor.js';
import { hex, hmacSha256, sha256Hex } from './s3-digest.js';
import { comparePairs, compareText, S3Error } from './s3-store.js';
import { amzDate, parseAmzDate, parseRfc1123 } from './s3-time.js';

export const ALGORITHM = 'AWS4-HMAC-SHA256';
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';
export const STREAMING_PAYLOAD = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD';
export const STREAMING_PAYLOAD_TRAILER = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER';
export const STREAMING_UNSIGNED_TRAILER = 'STREAMING-UNSIGNED-PAYLOAD-TRAILER';
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
/** How far a request's date may be from the server clock. */
export const MAX_SKEW_MILLIS = 15 * 60 * 1000;
/** The longest a presigned URL may live: seven days. */
export const MAX_EXPIRES_SECONDS = 7 * 24 * 60 * 60;

/** `str::to_ascii_lowercase`. */
export const asciiLower = (text) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** An access key and its secret. */
export class Credentials {
  constructor(accessKey, secretKey) {
    this.accessKey = accessKey;
    this.secretKey = secretKey;
  }

  /** `Debug`, the secret redacted. */
  toString() {
    return `Credentials { access_key: ${JSON.stringify(this.accessKey)}, secret_key: "<redacted>" }`;
  }
}

/** The key a request of `date` (`YYYYMMDD`) in `region` is signed with. */
export function signingKey(secret, date, region, service) {
  let key = hmacSha256(Buffer.from(`AWS4${secret}`, 'utf8'), date);
  key = hmacSha256(key, region);
  key = hmacSha256(key, service);
  return hmacSha256(key, 'aws4_request');
}

/** `[name, value]` of a `name=value` query pair (`value` empty without `=`). */
export function splitPair(pair) {
  const equals = pair.indexOf('=');
  return equals < 0 ? [pair, null] : [pair.slice(0, equals), pair.slice(equals + 1)];
}

/**
 * The canonical query string: every pair decoded and re-encoded, sorted;
 * `X-Amz-Signature` left out when `presigned`.
 */
export function canonicalQuery(rawQuery, presigned) {
  const pairs = [];
  for (const pair of rawQuery.split('&')) {
    if (pair === '') continue;
    const [rawName, rawValue] = splitPair(pair);
    const name = percentDecode(rawName, true);
    if (presigned && name === 'X-Amz-Signature') continue;
    const value = percentDecode(rawValue ?? '', true);
    pairs.push([percentEncode(name, false), percentEncode(value, false)]);
  }
  return pairs
    .sort(comparePairs)
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
}

/** The value of a header, its duplicates joined by commas; `null` when absent. */
export function headerValue(headers, name) {
  const wanted = asciiLower(name);
  const values = headers
    .filter(([header]) => asciiLower(header) === wanted)
    .map(([, value]) => value);
  return values.length === 0 ? null : values.join(',');
}

const trimValue = (value) =>
  value
    .split(/\p{White_Space}+/u)
    .filter((word) => word !== '')
    .join(' ');

/** The canonical request whose hash is signed. */
export function canonicalRequest(method, rawPath, query, headers, signedHeaders, payloadHash) {
  const path = percentEncode(percentDecode(rawPath, false), true) || '/';
  let canonicalHeaders = '';
  for (const name of signedHeaders) {
    const value = headerValue(headers, name);
    if (value === null) {
      throw new S3Error('AccessDenied', 403, `The header ${name} is signed but missing.`);
    }
    canonicalHeaders += `${name}:${trimValue(value)}\n`;
  }
  return `${method}\n${path}\n${query}\n${canonicalHeaders}\n${signedHeaders.join(';')}\n${payloadHash}`;
}

/** `AWS4-HMAC-SHA256\n<date>\n<scope>\n<hash of the canonical request>`. */
export const stringToSign = (date, scope, canonical) =>
  `${ALGORITHM}\n${date}\n${scope}\n${sha256Hex(Buffer.from(canonical, 'utf8'))}`;

/**
 * What a verified request was signed with, for the signatures of the chunks
 * that follow it.
 */
export class Verified {
  constructor({ accessKey, key, scope, amzDate: date, signature, payloadHash }) {
    this.accessKey = accessKey;
    this.key = key;
    this.scope = scope;
    this.amzDate = date;
    this.signature = signature;
    /** `x-amz-content-sha256`, or `UNSIGNED-PAYLOAD` for presigned URLs. */
    this.payloadHash = payloadHash;
  }

  /** The signature of the next `aws-chunked` chunk. */
  chunkSignature(previous, chunk) {
    const text = `${ALGORITHM}-PAYLOAD\n${this.amzDate}\n${this.scope}\n${previous}\n${EMPTY_SHA256}\n${sha256Hex(chunk)}`;
    return hex(hmacSha256(this.key, text));
  }

  /** The signature of the trailing headers of an `aws-chunked` body. */
  trailerSignature(previous, trailer) {
    const text = `${ALGORITHM}-TRAILER\n${this.amzDate}\n${this.scope}\n${previous}\n${sha256Hex(Buffer.from(trailer, 'utf8'))}`;
    return hex(hmacSha256(this.key, text));
  }
}

const malformed = (message) => new S3Error('AuthorizationHeaderMalformed', 400, message);

/** The `SignatureDoesNotMatch` error of both signature versions. */
export const mismatch = () =>
  new S3Error(
    'SignatureDoesNotMatch',
    403,
    'The request signature we calculated does not match the signature you provided. Check your key and signing method.',
  );

/** `[accessKey, date, region, service]` of `<key>/<date>/<region>/<service>/aws4_request`. */
function parseCredential(credential) {
  const parts = credential.split('/');
  if (parts.length < 5 || parts[parts.length - 1] !== 'aws4_request') {
    throw malformed('The credential is malformed.');
  }
  const [date, region, service] = parts.slice(-4, -1);
  return [parts.slice(0, -4).join('/'), date, region, service];
}

/** `str::split_once('=')`, `['', '']` without one. */
function field(text) {
  const equals = text.indexOf('=');
  return equals < 0 ? ['', ''] : [text.slice(0, equals), text.slice(equals + 1)];
}

function headerClaim(value, headers) {
  if (!value.startsWith(ALGORITHM)) throw malformed('Unsupported authorization type.');
  const found = {};
  for (const part of value.slice(ALGORITHM.length).split(',')) {
    const [name, text] = field(trimRust(part));
    if (['Credential', 'SignedHeaders', 'Signature'].includes(name)) found[name] = text;
  }
  const { Credential: credential, SignedHeaders: signed, Signature: signature } = found;
  if (credential === undefined || signed === undefined || signature === undefined) {
    throw malformed('The authorization header is malformed.');
  }
  const [accessKey, date, region, service] = parseCredential(credential);
  let sent = headerValue(headers, 'x-amz-date') ?? headerValue(headers, 'date');
  if (sent === null) throw new S3Error('AccessDenied', 403, 'The request has no date.');
  if (parseAmzDate(sent) === null) {
    const millis = parseRfc1123(sent);
    if (millis === null) throw new S3Error('AccessDenied', 403, 'The request date is malformed.');
    sent = amzDate(millis);
  }
  return {
    accessKey,
    date,
    region,
    service,
    signedHeaders: signed.split(';'),
    signature,
    amzDate: sent,
  };
}

const queryError = (message) => new S3Error('AuthorizationQueryParametersError', 400, message);

function queryClaim(query) {
  const get = (name) => {
    const found = query.find(([key]) => key === name);
    if (found === undefined) throw queryError(`Query-string authentication requires ${name}.`);
    return found[1];
  };
  if (get('X-Amz-Algorithm') !== ALGORITHM) {
    throw queryError('X-Amz-Algorithm only supports "AWS4-HMAC-SHA256".');
  }
  const [accessKey, date, region, service] = parseCredential(get('X-Amz-Credential'));
  const expires = parseU64(get('X-Amz-Expires'));
  if (expires === null) throw queryError('X-Amz-Expires should be a number.');
  if (expires > BigInt(MAX_EXPIRES_SECONDS)) {
    throw queryError('X-Amz-Expires must be less than a week (in seconds) that is 604800.');
  }
  const claim = {
    accessKey,
    date,
    region,
    service,
    signedHeaders: get('X-Amz-SignedHeaders').split(';'),
    signature: get('X-Amz-Signature'),
    amzDate: get('X-Amz-Date'),
  };
  return [claim, Number(expires)];
}

/** Whether the request carries a signature at all. */
export const isSigned = (headers, query) =>
  headerValue(headers, 'authorization') !== null ||
  query.some(([name]) => name === 'X-Amz-Signature');

/** The credentials of `accessKey`, or `InvalidAccessKeyId`. */
export function secretOf(credentials, accessKey) {
  const found = credentials.find((known) => known.accessKey === accessKey);
  if (found === undefined) {
    throw new S3Error(
      'InvalidAccessKeyId',
      403,
      'The AWS Access Key Id you provided does not exist in our records.',
    );
  }
  return found;
}

/** The `RequestTimeTooSkewed` check of both signature versions. */
export function checkSkew(now, signedAt) {
  if (Math.abs(now - signedAt) > MAX_SKEW_MILLIS) {
    throw new S3Error(
      'RequestTimeTooSkewed',
      403,
      "The difference between the request time and the server's time is too large.",
    );
  }
}

function checkTime(claim, expires, now) {
  const signedAt = parseAmzDate(claim.amzDate);
  if (signedAt === null) throw new S3Error('AccessDenied', 403, 'The request date is malformed.');
  if (!claim.amzDate.startsWith(claim.date)) {
    throw malformed('The credential date does not match the request date.');
  }
  if (expires === null) {
    checkSkew(now, signedAt);
  } else if (now + MAX_SKEW_MILLIS < signedAt) {
    throw new S3Error('AccessDenied', 403, 'Request is not valid yet');
  } else if (now > signedAt + expires * 1000) {
    throw new S3Error('AccessDenied', 403, 'Request has expired');
  }
}

/**
 * Verifies a request against the known credentials; `query` holds the
 * decoded pairs of `rawQuery`.
 */
export function verify(credentials, method, rawPath, rawQuery, query, headers, now) {
  const authorization = headerValue(headers, 'authorization');
  const presigned = authorization === null;
  const [claim, expires] = presigned
    ? queryClaim(query)
    : [headerClaim(authorization, headers), null];
  const secret = secretOf(credentials, claim.accessKey);
  checkTime(claim, expires, now);
  if (!claim.signedHeaders.includes('host')) throw malformed('The host header must be signed.');
  let payloadHash;
  if (presigned) {
    payloadHash = query.find(([name]) => name === 'X-Amz-Content-Sha256')?.[1] ?? UNSIGNED_PAYLOAD;
  } else {
    payloadHash = headerValue(headers, 'x-amz-content-sha256');
    if (payloadHash === null) {
      throw new S3Error(
        'InvalidRequest',
        400,
        'Missing required header for this request: x-amz-content-sha256',
      );
    }
  }
  const canonical = canonicalRequest(
    method,
    rawPath,
    canonicalQuery(rawQuery, presigned),
    headers,
    claim.signedHeaders,
    payloadHash,
  );
  const scope = `${claim.date}/${claim.region}/${claim.service}/aws4_request`;
  const key = signingKey(secret.secretKey, claim.date, claim.region, claim.service);
  const expected = hex(hmacSha256(key, stringToSign(claim.amzDate, scope, canonical)));
  if (!constantTimeEq(expected, claim.signature)) throw mismatch();
  return new Verified({
    accessKey: claim.accessKey,
    key,
    scope,
    amzDate: claim.amzDate,
    signature: claim.signature,
    payloadHash,
  });
}

/** Compares without an early exit, so timing does not leak the signature. */
export function constantTimeEq(left, right) {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Signs a request: adds `x-amz-date`, `x-amz-content-sha256` and
 * `authorization` to `headers` (an array of pairs, changed in place), which
 * must hold `host`.
 */
export function sign(credentials, region, method, rawPath, rawQuery, headers, payloadHash, now) {
  const dateTime = amzDate(now);
  const kept = headers.filter(
    ([name]) => !['x-amz-date', 'x-amz-content-sha256', 'authorization'].includes(name),
  );
  headers.splice(0, headers.length, ...kept);
  headers.push(['x-amz-date', dateTime], ['x-amz-content-sha256', payloadHash]);
  const signed = [...new Set(headers.map(([name]) => name.toLowerCase()))].sort(compareText);
  const canonical = canonicalRequest(
    method,
    rawPath,
    canonicalQuery(rawQuery, false),
    headers,
    signed,
    payloadHash,
  );
  const date = dateTime.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const key = signingKey(credentials.secretKey, date, region, 's3');
  const signature = hex(hmacSha256(key, stringToSign(dateTime, scope, canonical)));
  headers.push([
    'authorization',
    `${ALGORITHM} Credential=${credentials.accessKey}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`,
  ]);
}

/** The query string of a presigned URL for `method rawPath` on `host`. */
export function presign(credentials, region, method, host, rawPath, expiresSeconds, now) {
  const dateTime = amzDate(now);
  const date = dateTime.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const credential = percentEncode(`${credentials.accessKey}/${scope}`, false);
  const query =
    `X-Amz-Algorithm=${ALGORITHM}&X-Amz-Credential=${credential}&X-Amz-Date=${dateTime}` +
    `&X-Amz-Expires=${expiresSeconds}&X-Amz-SignedHeaders=host`;
  const canonical = canonicalRequest(
    method,
    rawPath,
    canonicalQuery(query, false),
    [['host', host]],
    ['host'],
    UNSIGNED_PAYLOAD,
  );
  const key = signingKey(credentials.secretKey, date, region, 's3');
  const signature = hex(hmacSha256(key, stringToSign(dateTime, scope, canonical)));
  return `${query}&X-Amz-Signature=${signature}`;
}
