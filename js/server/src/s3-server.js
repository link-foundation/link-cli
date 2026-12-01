// The S3 REST endpoint. Port of rust/src/object_storage/server.rs.
//
// node:http parses HTTP (keep alive, chunked transfer, `Expect:
// 100-continue`); each request is authenticated (Signature Version 4 or 2)
// and its body decoded as it arrives, and the operations run one at a time,
// in the order their requests were ready, as the serving thread of the Rust
// server runs them. While no request comes for `maintainEvery`
// milliseconds the store is maintained (asynchronous replication), and once
// more when the server stops. A replicated request (another `clink`,
// `x-clink-replicated: 1`) runs at once, out of that order, so that two
// nodes waiting on each other's answers do not wait forever. With a
// certificate the endpoint speaks HTTPS only.

import { lookup as dnsLookup } from 'node:dns';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';

import { parseU64, trimRust } from './graphql-json.js';
import { listen, socketAddresses } from './graphql-server.js';
import { IoError } from './protocol-errors.js';
import { apiSettings, errorResponse, handle, REPLICATED, virtualHostBucket } from './s3-api.js';
import { sha256Hex } from './s3-digest.js';
import { decodeAwsChunked, parseQuery, Request, verifyChecksums } from './s3-http.js';
import * as sigv2 from './s3-sigv2.js';
import * as sigv4 from './s3-sigv4.js';
import { nowMillis, S3Error } from './s3-store.js';

/** The largest request head, as the Rust server reads it. */
const MAX_HEAD = 64 * 1024;

/**
 * How the server authenticates and limits requests: the accepted
 * `credentials` (none: anonymous access for everyone), the `api` settings,
 * the largest body in bytes, how often the idle store is maintained and
 * how long an idle connection stays open (milliseconds).
 */
export function s3Settings({
  credentials = [],
  api = apiSettings(),
  maxBody = 5 * 1024 * 1024 * 1024,
  maintainEvery = 1000,
  idleTimeout = 120 * 1000,
} = {}) {
  return { credentials, api, maxBody, maintainEvery, idleTimeout };
}

/** What a socket or the listener reports once nobody waits for it. */
const ignore = () => {};

const strict = new TextDecoder('utf-8', { fatal: true });

/** A field of the request head: Node.js gives its bytes as Latin-1; Rust reads them as UTF-8. */
function utf8(text) {
  try {
    return strict.decode(Buffer.from(text, 'latin1'));
  } catch {
    throw S3Error.invalidArgument('the request head is not UTF-8');
  }
}

/** A text as Node.js writes a header: one byte per character, here those of its UTF-8. */
const wire = (text) => Buffer.from(text, 'utf8').toString('latin1');

const tooLarge = () =>
  new S3Error(
    'EntityTooLarge',
    400,
    'Your proposed upload exceeds the maximum allowed object size.',
  );

/** The request of a head: names lowercased and values trimmed, as `read_headers` gives them. */
function readHead(incoming) {
  const target = utf8(incoming.url);
  const question = target.indexOf('?');
  const rawPath = question < 0 ? target : target.slice(0, question);
  const rawQuery = question < 0 ? '' : target.slice(question + 1);
  const headers = [];
  for (let at = 0; at < incoming.rawHeaders.length; at += 2) {
    const name = sigv4.asciiLower(trimRust(utf8(incoming.rawHeaders[at])));
    headers.push([name, trimRust(utf8(incoming.rawHeaders[at + 1]))]);
  }
  return new Request({
    method: incoming.method,
    rawPath,
    rawQuery,
    query: parseQuery(rawQuery),
    headers,
  });
}

/** The body, refused once it passes `max` bytes; the connection is left to answer that. */
function readBody(incoming, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const take = (chunk) => {
      size += chunk.length;
      if (size <= max) {
        chunks.push(chunk);
        return;
      }
      incoming.off('data', take);
      incoming.pause();
      reject(tooLarge());
    };
    incoming.on('data', take);
    incoming.on('end', () => resolve(Buffer.concat(chunks)));
    incoming.on('error', ignore);
    incoming.on('close', () => reject(new IoError('UnexpectedEof', 'the connection closed')));
  });
}

/** Writes a response; a `HEAD` response announces its length (node:http sends no body). */
function send(outgoing, response, close) {
  const headers = [];
  for (const [name, value] of response.headers) headers.push(wire(name), wire(value));
  if (response.status !== 204 && response.status !== 304) {
    headers.push('Content-Length', String(response.contentLength ?? response.body.length));
  }
  if (close) headers.push('Connection', 'close');
  outgoing.writeHead(response.status, headers);
  outgoing.end(response.body);
}

/** A bound S3 endpoint. */
export class S3Server {
  #server;
  #sockets = new Set();
  #store = null;
  #settings = null;
  #start;
  #ready;
  #finish;
  #done;
  #ids = 0;
  #queue = Promise.resolve();
  #timer = null;
  #stopping = false;
  #secure;

  constructor(server, secure = false) {
    this.#server = server;
    this.#secure = secure;
    this.#ready = new Promise((resolve) => {
      this.#start = resolve;
    });
    this.#done = new Promise((resolve) => {
      this.#finish = resolve;
    });
    server.on('error', ignore);
    server.on('connection', (socket) => {
      this.#sockets.add(socket);
      // Small responses go out at once rather than waiting for delayed ACKs.
      socket.setNoDelay(true);
      socket.on('error', ignore);
      socket.on('close', () => this.#sockets.delete(socket));
    });
    server.on('request', (incoming, outgoing) => this.#request(incoming, outgoing, false));
    server.on('checkContinue', (incoming, outgoing) => this.#request(incoming, outgoing, true));
  }

  /**
   * `TcpListener::bind`: listens on the first address `address` resolves to
   * that takes it; the failure of the last one otherwise. `lookup` is
   * `dns.lookup`'s shape; `tls` (`{ cert, key }`, PEM) makes it HTTPS.
   */
  static async bind(address, { lookup = dnsLookup, tls = null } = {}) {
    let failure = new IoError('InvalidInput', 'could not resolve to any addresses');
    for (const [host, port] of await socketAddresses(address, lookup)) {
      const options = { maxHeaderSize: MAX_HEAD, requestTimeout: 0 };
      const server =
        tls === null ? createServer(options) : createSecureServer({ ...options, ...tls });
      try {
        await listen(server, host, port);
        return new S3Server(server, tls !== null);
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }

  /** Whether the endpoint speaks HTTPS. */
  get secure() {
    return this.#secure;
  }

  /** The address listened on, as Rust's `SocketAddr` prints it. */
  localAddr() {
    const { address, port } = this.#server.address();
    return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
  }

  /** Serves `store` until `shutdown`; the promise settles once the store is maintained. */
  serve(store, settings = s3Settings()) {
    this.#store = store;
    this.#settings = settings;
    this.#server.keepAliveTimeout = settings.idleTimeout;
    this.#server.timeout = settings.idleTimeout;
    this.#arm();
    this.#start();
    return this.#done;
  }

  /** Stops serving: no more connections, those open are closed, the store maintained. */
  shutdown() {
    if (this.#stopping) return;
    this.#stopping = true;
    clearTimeout(this.#timer);
    this.#server.close();
    for (const socket of this.#sockets) socket.destroy();
    this.#run(() => this.#store.maintain());
    this.#queue.then(this.#finish);
  }

  /** Runs `job` after those before it; the store is maintained once none comes for a while. */
  #run(job) {
    clearTimeout(this.#timer);
    const result = this.#queue.then(job);
    this.#queue = result.catch(ignore).then(() => this.#arm());
    return result;
  }

  #arm() {
    if (this.#stopping) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(
      () => this.#run(() => this.#store.maintain()),
      this.#settings.maintainEvery,
    );
  }

  async #request(incoming, outgoing, expects) {
    await this.#ready;
    this.#ids += 1;
    const id = this.#ids.toString(16).toUpperCase().padStart(16, '0');
    const settings = this.#settings;
    let request;
    try {
      request = readHead(incoming);
      if (Number(incoming.headers['content-length'] ?? 0) > settings.maxBody) throw tooLarge();
      if (expects) outgoing.writeContinue();
      request.body = await readBody(incoming, settings.maxBody);
    } catch (error) {
      send(outgoing, errorResponse(S3Error.from(error), '/', id), true);
      return;
    }
    let response;
    try {
      // A closed socket has no address: `prepare` takes `undefined` as `null`.
      const peer = {
        sourceIp: incoming.socket.remoteAddress,
        secure: this.#secure,
      };
      const prepared = prepare(request, settings, nowMillis(), peer);
      const job = () => handle(this.#store, settings.api, prepared);
      response = await (prepared.header(REPLICATED) === '1' ? job() : this.#run(job));
    } catch (error) {
      response = errorResponse(S3Error.from(error), request.rawPath, id);
    }
    response.withHeader('x-amz-request-id', id).withHeader('Server', 'clink');
    send(outgoing, response, false);
  }
}

const STREAMING = [
  sigv4.STREAMING_PAYLOAD,
  sigv4.STREAMING_PAYLOAD_TRAILER,
  sigv4.STREAMING_UNSIGNED_TRAILER,
];

/**
 * Checks the signature of a request: `[accessKey, verified]`, the
 * `Verified` of Signature Version 4 (else `null`); `[null, null]` for an
 * unsigned (anonymous) request, which the bucket policy decides on, and
 * for every request when the server has no credentials.
 */
function authenticate(request, settings, now) {
  const { method, rawPath, rawQuery, query, headers } = request;
  if (settings.credentials.length === 0 || method === 'OPTIONS') return [null, null];
  if (sigv2.isSigned(headers, query)) {
    const bucket = virtualHostBucket(request, settings.api);
    const resource = bucket === null ? rawPath : `/${bucket}${rawPath}`;
    const accessKey = sigv2.verify(
      settings.credentials,
      method,
      resource,
      rawQuery,
      query,
      headers,
      now,
    );
    return [accessKey, null];
  }
  if (sigv4.isSigned(headers, query)) {
    const verified = sigv4.verify(
      settings.credentials,
      method,
      rawPath,
      rawQuery,
      query,
      headers,
      now,
    );
    return [verified.accessKey, verified];
  }
  return [null, null];
}

const withoutAwsChunked = (encoding) =>
  encoding
    .split(',')
    .map((coding) => trimRust(coding))
    .filter((coding) => sigv4.asciiLower(coding) !== 'aws-chunked')
    .join(',');

/**
 * Authenticates a request and turns its body into the object bytes:
 * `aws-chunked` bodies are decoded (their chunk signatures checked) and
 * their trailers become headers; payload hashes and checksums are checked.
 * The request gets its `context`: who sent it (`accessKey`, `anonymous`),
 * from where (`sourceIp`) and whether over TLS (`secure`).
 */
export function prepare(request, settings, now, { sourceIp = null, secure = false } = {}) {
  const [accessKey, verified] = authenticate(request, settings, now);
  const hasCredentials = settings.credentials.length > 0;
  request.context = {
    anonymous: hasCredentials && accessKey === null,
    accessKey,
    sourceIp,
    secure,
    hasCredentials,
  };
  const payload = request.header('x-amz-content-sha256') ?? '';
  const chunked =
    STREAMING.includes(payload) ||
    (request.header('content-encoding') ?? '').includes('aws-chunked');
  if (chunked) {
    const signed = payload !== sigv4.STREAMING_UNSIGNED_TRAILER;
    const [data, trailers] = decodeAwsChunked(request.body, signed ? verified : null);
    const length = request.header('x-amz-decoded-content-length');
    if (length !== null && parseU64(trimRust(length)) !== BigInt(data.length)) {
      throw new S3Error(
        'IncompleteBody',
        400,
        'You did not provide the number of bytes specified by the Content-Length HTTP header.',
      );
    }
    request.body = data;
    request.headers = [...request.headers, ...trailers]
      .filter(([name]) => name !== 'x-amz-trailer' && name !== 'x-amz-decoded-content-length')
      .map(([name, value]) => [
        name,
        name === 'content-encoding' ? withoutAwsChunked(value) : value,
      ])
      .filter(([name, value]) => name !== 'content-encoding' || value !== '');
  } else if (
    /^[0-9a-fA-F]{64}$/.test(payload) &&
    sigv4.asciiLower(payload) !== sha256Hex(request.body)
  ) {
    throw new S3Error(
      'XAmzContentSHA256Mismatch',
      400,
      "The provided 'x-amz-content-sha256' header does not match what was computed.",
    );
  }
  const completes = request.method === 'POST' && request.hasQuery('uploadId');
  if (request.header('x-amz-copy-source') !== null || completes) {
    request.headers = request.headers.filter(([name]) => !name.startsWith('x-amz-checksum-'));
  }
  verifyChecksums(request.body, request.headers);
  return request;
}
