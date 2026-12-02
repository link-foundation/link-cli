// The HTTP pieces of the S3 server and client: requests and responses as
// plain values, query strings, `aws-chunked` bodies and the checksums a
// client sends with a body. Port of rust/src/object_storage/http.rs; the
// HTTP/1.1 framing itself (`Expect: 100-continue`, chunked transfer, keep
// alive) is node:http's.

import { percentDecode } from './s3-descriptor.js';
import { base64, checksum, md5 } from './s3-digest.js';
import { asciiLower, constantTimeEq } from './s3-sigv4.js';
import { S3Error } from './s3-store.js';
import { trimRust } from './graphql-json.js';

/** The value of the first header `name` (ASCII case-insensitive), or `null`. */
export function header(headers, name) {
  const wanted = asciiLower(name);
  const found = headers.find(([field]) => asciiLower(field) === wanted);
  return found === undefined ? null : found[1];
}

/** Decodes `a=1&b&c=%20` into pairs. */
export function parseQuery(rawQuery) {
  const pairs = [];
  for (const pair of rawQuery.split('&')) {
    if (pair === '') continue;
    const equals = pair.indexOf('=');
    const [name, value] = equals < 0 ? [pair, ''] : [pair.slice(0, equals), pair.slice(equals + 1)];
    pairs.push([percentDecode(name, true), percentDecode(value, true)]);
  }
  return pairs;
}

/** A request: its method, raw path and query, headers (names lowercased, in order) and body. */
export class Request {
  constructor({
    method = 'GET',
    rawPath = '/',
    rawQuery = '',
    query = parseQuery(rawQuery),
    headers = [],
    body = Buffer.alloc(0),
  } = {}) {
    this.method = method;
    this.rawPath = rawPath;
    this.rawQuery = rawQuery;
    this.query = query;
    this.headers = headers;
    this.body = body;
  }

  header(name) {
    return header(this.headers, name);
  }

  queryValue(name) {
    const found = this.query.find(([field]) => field === name);
    return found === undefined ? null : found[1];
  }

  hasQuery(name) {
    return this.query.some(([field]) => field === name);
  }
}

/** A response: a status, headers, a body and, for `HEAD`, the length it stands for. */
export class Response {
  constructor(status) {
    this.status = status;
    this.headers = [];
    this.body = Buffer.alloc(0);
    /** The `Content-Length` to send instead of the body's (answers to `HEAD`). */
    this.contentLength = null;
  }

  withHeader(name, value) {
    this.headers.push([name, String(value)]);
    return this;
  }

  withBody(body) {
    this.body = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    return this;
  }

  static xml(status, body) {
    return new Response(status).withHeader('Content-Type', 'application/xml').withBody(body);
  }

  header(name) {
    return header(this.headers, name);
  }
}

const badDigest = (message) => new S3Error('BadDigest', 400, message);

const incomplete = () =>
  new S3Error(
    'IncompleteBody',
    400,
    'You did not provide the number of bytes specified by the Content-Length HTTP header.',
  );

const strict = new TextDecoder('utf-8', { fatal: true });
const CRLF = Buffer.from('\r\n');

/** The line at `cursor.at` up to its CRLF, moving past it. */
function takeLine(body, cursor) {
  const end = body.indexOf(CRLF, cursor.at);
  if (end < 0) throw incomplete();
  const line = body.subarray(cursor.at, end);
  cursor.at = end + 2;
  try {
    return strict.decode(line);
  } catch {
    throw incomplete();
  }
}

/** `usize::from_str_radix(text, 16)`. */
function parseSize(text) {
  if (!/^\+?[0-9a-fA-F]+$/.test(text)) throw incomplete();
  return parseInt(text, 16);
}

const signatureError = (message) => new S3Error('SignatureDoesNotMatch', 403, message);

/**
 * Decodes an `aws-chunked` body into `[data, trailers]`, checking the chunk
 * and trailer signatures against `verified` (a `Verified` of s3-sigv4.js)
 * when the body is signed.
 */
export function decodeAwsChunked(body, verified = null) {
  const pieces = [];
  const cursor = { at: 0 };
  let previous = verified === null ? null : verified.signature;
  for (;;) {
    const fields = takeLine(body, cursor).split(';');
    const size = parseSize(trimRust(fields[0]));
    const signature = fields
      .slice(1)
      .map((field) => trimRust(field))
      .find((field) => field.startsWith('chunk-signature='));
    if (cursor.at + size > body.length) throw incomplete();
    const chunk = body.subarray(cursor.at, cursor.at + size);
    if (previous !== null) {
      if (signature === undefined) throw signatureError('A chunk has no signature.');
      const expected = verified.chunkSignature(previous, chunk);
      if (!constantTimeEq(expected, signature.slice('chunk-signature='.length))) {
        throw signatureError('The chunk signature does not match.');
      }
      previous = expected;
    }
    pieces.push(chunk);
    cursor.at += size;
    if (size === 0) break;
    if (!body.subarray(cursor.at, cursor.at + 2).equals(CRLF)) throw incomplete();
    cursor.at += 2;
  }
  const trailers = [];
  let trailerSignature = null;
  while (cursor.at < body.length) {
    const line = takeLine(body, cursor);
    if (line === '') continue;
    const colon = line.indexOf(':');
    if (colon < 0) throw incomplete();
    const name = asciiLower(trimRust(line.slice(0, colon)));
    const value = trimRust(line.slice(colon + 1));
    if (name === 'x-amz-trailer-signature') trailerSignature = value;
    else trailers.push([name, value]);
  }
  if (previous !== null && trailerSignature !== null) {
    const text = trailers.map(([name, value]) => `${name}:${value}\n`).join('');
    const expected = verified.trailerSignature(previous, text);
    if (!constantTimeEq(expected, trailerSignature)) {
      throw signatureError('The trailer signature does not match.');
    }
  }
  return [Buffer.concat(pieces), trailers];
}

/** Encodes `data` as an unsigned `aws-chunked` body of `chunk`-byte chunks. */
export function encodeAwsChunked(data, chunk, trailer = null) {
  const step = Math.max(chunk, 1);
  const pieces = [];
  for (let at = 0; at < data.length; at += step) {
    const piece = data.subarray(at, at + step);
    pieces.push(Buffer.from(`${piece.length.toString(16)}\r\n`), piece, CRLF);
  }
  pieces.push(Buffer.from('0\r\n'));
  if (trailer !== null) pieces.push(Buffer.from(`${trailer[0]}:${trailer[1]}\r\n`));
  pieces.push(CRLF);
  return Buffer.concat(pieces);
}

/**
 * Checks `Content-MD5` and every `x-amz-checksum-<algorithm>` among
 * `headers` (request headers or trailers) against `data`.
 */
export function verifyChecksums(data, headers) {
  const expected = header(headers, 'content-md5');
  if (expected !== null && trimRust(expected) !== base64(md5(data))) {
    throw badDigest('The Content-MD5 you specified did not match what we received.');
  }
  for (const [name, value] of headers) {
    if (!name.startsWith('x-amz-checksum-')) continue;
    const algorithm = name.slice('x-amz-checksum-'.length);
    if (['type', 'algorithm', 'mode'].includes(algorithm)) continue;
    const actual = checksum(algorithm, data);
    if (actual === null) {
      throw S3Error.invalidArgument(`The checksum algorithm ${algorithm} is not supported.`);
    }
    if (actual !== trimRust(value)) {
      throw badDigest(
        `The ${algorithm.replace(/[a-z]/g, (letter) => letter.toUpperCase())} you specified did not match the calculated checksum.`,
      );
    }
  }
}
