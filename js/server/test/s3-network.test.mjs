// The server and the client over TCP: the cases of
// rust/src/object_storage/tests/network.rs, and how both treat what the
// other side gets wrong.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { LinkStorage } from '../src/link-storage.js';
import { apiSettings } from '../src/s3-api.js';
import { MemoryBlobStore } from '../src/s3-blob.js';
import { LinksObjectStore } from '../src/s3-catalog.js';
import { S3ClientStore } from '../src/s3-client.js';
import { FeatureObjectStore } from '../src/s3-feature.js';
import { base64, checksum, sha256Hex } from '../src/s3-digest.js';
import { encodeAwsChunked } from '../src/s3-http.js';
import { S3Server, s3Settings } from '../src/s3-server.js';
import * as sigv2 from '../src/s3-sigv2.js';
import {
  Credentials,
  presign,
  sign,
  STREAMING_UNSIGNED_TRAILER,
  UNSIGNED_PAYLOAD,
} from '../src/s3-sigv4.js';
import { objectMeta, WriteCondition } from '../src/s3-store.js';
import { rfc1123 } from '../src/s3-time.js';
import { conformance, failure } from './helpers/s3-conformance.mjs';
import { scratchDirectory } from './helpers/storage.mjs';
import { tlsCertificate } from './helpers/tls-certificate.mjs';

const credentials = () => new Credentials('clinkadmin', 'clink-secret-key');

const catalog = () =>
  new FeatureObjectStore(
    new LinksObjectStore(LinkStorage.inMemory(), new MemoryBlobStore()).withMinPartSize(3),
  );

/** A served catalog: `address`, `store`, `server` and `stop()`, which waits for the end. */
async function serve(signed, options = {}, address = '127.0.0.1:0') {
  const server = await S3Server.bind(address);
  const store = options.store ?? catalog();
  const settings = s3Settings({ credentials: signed ? [credentials()] : [], ...options });
  const done = server.serve(store, settings);
  return {
    address: server.localAddr(),
    store,
    server,
    stop: () => {
      server.shutdown();
      return done;
    },
  };
}

const client = (running, signed) =>
  new S3ClientStore(`http://${running.address}`, signed ? credentials() : null, 'us-east-1');

/** Sends raw request bytes and resolves to `{status, head, body}` once the server closes. */
function exchange(address, bytes) {
  const colon = address.lastIndexOf(':');
  return new Promise((resolve, reject) => {
    const socket = connect(Number(address.slice(colon + 1)), address.slice(0, colon));
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('close', () => {
      const all = Buffer.concat(chunks);
      const split = all.indexOf('\r\n\r\n');
      const head = all.subarray(0, split).toString('latin1');
      resolve({ status: Number(head.split(' ')[1]), head, body: all.subarray(split + 4) });
    });
    // Written, not ended: Deno drops a half-closed request; `connection: close` ends it.
    socket.write(bytes);
  });
}

/** A raw request of `headers` (`[name, value]`) with `connection: close`. */
function rawRequest(method, target, headers, body = Buffer.alloc(0)) {
  let head = `${method} ${target} HTTP/1.1\r\n`;
  for (const [name, value] of headers) head += `${name}: ${value}\r\n`;
  head += `content-length: ${body.length}\r\nconnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), body]);
}

function signedBytes(address, method, path, extra, hash, body) {
  const headers = [['host', address], ...extra];
  sign(credentials(), 'us-east-1', method, path, '', headers, hash, Date.now());
  return rawRequest(method, path, headers, body);
}

/** A stand-in endpoint: `respond(request, body)` gives `[status, headers, body]`. */
async function fake(respond) {
  const seen = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      seen.push(`${request.method} ${request.url}`);
      const answer = respond(request, Buffer.concat(chunks));
      if (answer === null) return;
      const [status, headers, body = ''] = answer;
      response.writeHead(status, headers);
      response.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const store = new S3ClientStore(`http://127.0.0.1:${server.address().port}/`, null, 'us-east-1');
  return {
    store,
    seen,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

const xml = (body) => [200, { 'content-type': 'application/xml' }, body];

describe('S3 over the network', () => {
  it('conforms through the client', async () => {
    const running = await serve(true);
    try {
      await conformance(client(running, true));
    } finally {
      await running.stop();
    }
  });

  it('refuses unsigned and forged requests', async () => {
    const running = await serve(true);
    const open = await serve(false);
    try {
      const anonymous = await exchange(running.address, rawRequest('GET', '/', [['host', 'x']]));
      assert.equal(anonymous.status, 403);
      assert.match(anonymous.head, /x-amz-request-id: 0{15}1/);
      assert.match(anonymous.head, /Server: clink/);
      const forged = new S3ClientStore(
        `http://${running.address}`,
        new Credentials('clinkadmin', 'wrong'),
        'us-east-1',
      );
      assert.equal((await failure(forged.listBuckets())).code, 'SignatureDoesNotMatch');
      assert.deepEqual(await client(open, false).listBuckets(), []);
    } finally {
      await running.stop();
      await open.stop();
    }
  });

  it('takes aws-chunked uploads with trailing checksums', async () => {
    const running = await serve(true);
    try {
      await client(running, true).createBucket('stream');
      const data = Buffer.from('streamed through aws-chunked encoding'.repeat(50));
      const crc = checksum('crc32', data);
      const send = (trailer) => {
        const body = encodeAwsChunked(data, 512, ['x-amz-checksum-crc32', trailer]);
        const headers = [
          ['content-encoding', 'aws-chunked'],
          ['x-amz-decoded-content-length', String(data.length)],
          ['x-amz-trailer', 'x-amz-checksum-crc32'],
        ];
        const bytes = signedBytes(
          running.address,
          'PUT',
          '/stream/object',
          headers,
          STREAMING_UNSIGNED_TRAILER,
          body,
        );
        return exchange(running.address, bytes);
      };
      assert.equal((await send(base64(Buffer.alloc(4)))).status, 400);
      assert.equal((await send(crc)).status, 200);
      const [info, read] = await client(running, true).readObject('stream', 'object', null);
      assert.deepEqual(read, data);
      assert.equal(info.meta.contentType, null);
      assert.deepEqual(info.meta.headers, [['x-amz-checksum-crc32', crc]]);

      const tampered = signedBytes(
        running.address,
        'PUT',
        '/stream/x',
        [],
        sha256Hex(Buffer.from('tampered')),
        Buffer.from('original'),
      );
      assert.equal((await exchange(running.address, tampered)).status, 400);
      const unsigned = signedBytes(
        running.address,
        'PUT',
        '/stream/y',
        [],
        UNSIGNED_PAYLOAD,
        Buffer.from('unsigned body'),
      );
      assert.equal((await exchange(running.address, unsigned)).status, 200);
    } finally {
      await running.stop();
    }
  });

  it('reads presigned URLs without headers', async () => {
    const running = await serve(true);
    try {
      const store = client(running, true);
      await store.createBucket('share');
      const data = Buffer.from('shared');
      await store.putObject('share', 'file.txt', data, objectMeta(), WriteCondition.always());
      const query = presign(
        credentials(),
        'us-east-1',
        'GET',
        running.address,
        '/share/file.txt',
        60,
        Date.now(),
      );
      const get = (path) =>
        exchange(
          running.address,
          rawRequest('GET', `${path}?${query}`, [['host', running.address]]),
        );
      const response = await get('/share/file.txt');
      assert.equal(response.status, 200);
      assert.equal(response.body.toString(), 'shared');
      assert.equal((await get('/share/other.txt')).status, 403);
    } finally {
      await running.stop();
    }
  });

  it('accepts Signature Version 2, path-style and virtual-hosted', async () => {
    const running = await serve(true, { api: apiSettings({ domain: 's3.test' }) });
    try {
      await client(running, true).createBucket('old');
      const date = rfc1123(Date.now());
      const v2 = (host, path, resource) => {
        const text = sigv2.stringToSign('GET', [['date', date]], date, resource);
        const signature = sigv2.signature('clink-secret-key', text);
        const headers = [
          ['host', host],
          ['date', date],
          ['authorization', `AWS clinkadmin:${signature}`],
        ];
        return exchange(running.address, rawRequest('GET', path, headers));
      };
      assert.equal((await v2(running.address, '/old', '/old')).status, 200);
      assert.equal((await v2('old.s3.test', '/', '/old/')).status, 200);
      assert.equal((await v2('old.s3.test', '/', '/other/')).status, 403);
    } finally {
      await running.stop();
    }
  });

  it('decodes aws-chunked bodies of an open server and strips what they leave', async () => {
    const running = await serve(false);
    try {
      const store = client(running, false);
      await store.createBucket('box');
      const data = Buffer.from('hello');
      const put = (key, headers) =>
        exchange(
          running.address,
          rawRequest('PUT', `/box/${key}`, [['host', 'h'], ...headers], encodeAwsChunked(data, 2)),
        );
      const gzip = await put('gz', [['content-encoding', 'aws-chunked, gzip']]);
      assert.equal(gzip.status, 200);
      const plain = await put('plain', [['content-encoding', 'AWS-CHUNKED,aws-chunked']]);
      assert.equal(plain.status, 200);
      const short = await put('short', [
        ['content-encoding', 'aws-chunked'],
        ['x-amz-decoded-content-length', '6'],
      ]);
      assert.equal(short.status, 400);
      assert.match(short.body.toString(), /IncompleteBody/);
      assert.deepEqual((await store.headObject('box', 'gz')).meta.headers, [
        ['content-encoding', 'gzip'],
      ]);
      assert.deepEqual((await store.headObject('box', 'plain')).meta.headers, []);

      const copy = await exchange(
        running.address,
        rawRequest('PUT', '/box/copy', [
          ['host', 'h'],
          ['x-amz-copy-source', '/box/plain'],
          ['x-amz-checksum-crc32', 'AAAAAA=='],
        ]),
      );
      assert.equal(copy.status, 200);
      const id = await store.createUpload('box', 'multi', objectMeta());
      const tag = await store.uploadPart('box', 'multi', id, 1, Buffer.from('abc'));
      const body = Buffer.from(
        `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"${tag}"</ETag></Part></CompleteMultipartUpload>`,
      );
      const complete = await exchange(
        running.address,
        rawRequest(
          'POST',
          `/box/multi?uploadId=${id}`,
          [
            ['host', 'h'],
            ['x-amz-checksum-crc32', 'AAAAAA=='],
          ],
          body,
        ),
      );
      assert.equal(complete.status, 200);
      const bad = await exchange(
        running.address,
        rawRequest(
          'PUT',
          '/box/bad',
          [
            ['host', 'h'],
            ['x-amz-checksum-crc32', 'AAAAAA=='],
          ],
          data,
        ),
      );
      assert.equal(bad.status, 400);
      assert.match(bad.body.toString(), /<Resource>\/box\/bad<\/Resource>/);
    } finally {
      await running.stop();
    }
  });

  it('answers deletes, unchanged objects and HEAD with their lengths', async () => {
    const running = await serve(false);
    try {
      const store = client(running, false);
      await store.createBucket('box');
      const info = await store.putObject(
        'box',
        'a',
        Buffer.from('12345'),
        objectMeta(),
        WriteCondition.always(),
      );
      const head = await exchange(running.address, rawRequest('HEAD', '/box/a', [['host', 'h']]));
      assert.match(head.head, /Content-Length: 5/);
      const unchanged = await exchange(
        running.address,
        rawRequest('GET', '/box/a', [
          ['host', 'h'],
          ['if-none-match', `"${info.etag}"`],
        ]),
      );
      assert.equal(unchanged.status, 304);
      assert.doesNotMatch(unchanged.head, /Content-Length/);
      const gone = await exchange(running.address, rawRequest('DELETE', '/box/a', [['host', 'h']]));
      assert.equal(gone.status, 204);
      assert.doesNotMatch(gone.head, /Content-Length/);
    } finally {
      await running.stop();
    }
  });

  it('refuses heads that are not UTF-8 and bodies that are too large', async () => {
    const running = await serve(false, { maxBody: 4 });
    try {
      const header = Buffer.from('GET / HTTP/1.1\r\nhost: h\r\nx-name: \xe9\r\n\r\n', 'latin1');
      const notUtf8 = await exchange(running.address, header);
      assert.equal(notUtf8.status, 400);
      assert.match(notUtf8.head, /Connection: close/);
      assert.match(notUtf8.body.toString(), /not UTF-8/);

      const declared = rawRequest('PUT', '/box/a', [['host', 'h']], Buffer.from('12345'));
      const large = await exchange(running.address, declared);
      assert.equal(large.status, 400);
      assert.match(large.body.toString(), /EntityTooLarge/);
      const chunked = Buffer.from(
        'PUT /box/a HTTP/1.1\r\nhost: h\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n',
      );
      const streamed = await exchange(running.address, chunked);
      assert.equal(streamed.status, 400);
      assert.match(streamed.body.toString(), /EntityTooLarge/);
    } finally {
      await running.stop();
    }
  });

  it('answers Expect: 100-continue and survives a client that leaves mid-body', async () => {
    const running = await serve(false);
    try {
      const continued = await exchange(
        running.address,
        rawRequest('PUT', '/box', [
          ['host', 'h'],
          ['expect', '100-continue'],
        ]),
      );
      assert.match(continued.head, /^HTTP\/1.1 100 Continue/);
      assert.match(continued.body.toString(), /^HTTP\/1.1 200 OK/);

      const colon = running.address.lastIndexOf(':');
      await new Promise((resolve) => {
        const socket = connect(Number(running.address.slice(colon + 1)), '127.0.0.1');
        socket.on('close', resolve);
        socket.write('PUT /box/x HTTP/1.1\r\nhost: h\r\ncontent-length: 10\r\n\r\nabc', () =>
          setTimeout(() => socket.destroy(), 50),
        );
      });
      assert.deepEqual(await client(running, false).listObjects('box', ''), []);
    } finally {
      await running.stop();
    }
  });

  it('maintains the idle store and once more when it stops', async () => {
    let maintained = 0;
    const store = catalog();
    store.maintain = async () => {
      maintained += 1;
    };
    const running = await serve(false, { store, maintainEvery: 20 });
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.ok(maintained >= 1);
    const colon = running.address.lastIndexOf(':');
    const idle = connect(Number(running.address.slice(colon + 1)), '127.0.0.1');
    await new Promise((resolve) => idle.on('connect', resolve));
    // A kept-alive client after one request: Bun's node:http only hands the
    // server a socket once a request arrives on it.
    idle.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await new Promise((resolve) => idle.once('data', resolve));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const closed = new Promise((resolve) => idle.on('close', resolve));
    const before = maintained;
    running.server.shutdown();
    await closed;
    await running.stop();
    assert.equal(maintained, before + 1);
  });

  it('binds as TcpListener does', async () => {
    const six = await serve(false, {}, '[::1]:0');
    assert.match(six.address, /^\[::1\]:[0-9]+$/);
    await six.stop();
    const none = await failure(
      S3Server.bind('nowhere:1', { lookup: (_, __, done) => done(null, []) }),
    );
    assert.equal(none.message, 'could not resolve to any addresses');
    const taken = await serve(false);
    assert.equal((await failure(S3Server.bind(taken.address))).code, 'EADDRINUSE');
    await taken.stop();
  });

  it('copies server-side with write conditions, over HTTPS too', async () => {
    const { cert, key } = tlsCertificate(scratchDirectory());
    const tls = { cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') };
    const plain = await serve(false);
    assert.equal(plain.server.secure, false);
    await plain.stop();
    const server = await S3Server.bind('127.0.0.1:0', { tls });
    assert.equal(server.secure, true);
    const done = server.serve(catalog(), s3Settings({ credentials: [credentials()] }));
    const endpoint = `https://${server.localAddr()}`;
    const remote = new S3ClientStore(endpoint, credentials(), 'us-east-1', { ca: tls.cert });
    await remote.createBucket('bkt');
    await remote.putObject(
      'bkt',
      'src',
      Buffer.from('hello'),
      objectMeta(),
      WriteCondition.always(),
    );
    const meta = objectMeta({ contentType: 'text/plain', user: [['note', 'copied']] });
    const copy = await remote.copyObject('bkt', 'src', 'bkt', 'a b', meta, WriteCondition.always());
    assert.equal(copy.size, 5);
    assert.equal(copy.meta.contentType, 'text/plain');
    assert.deepEqual(copy.meta.user, [['note', 'copied']]);
    const absent = remote.copyObject('bkt', 'src', 'bkt', 'a b', meta, WriteCondition.ifAbsent());
    assert.equal((await failure(absent)).code, 'PreconditionFailed');
    const stale = WriteCondition.ifMatch('0'.repeat(32));
    assert.equal(
      (await failure(remote.copyObject('bkt', 'src', 'bkt', 'a b', meta, stale))).code,
      'PreconditionFailed',
    );
    const matching = WriteCondition.ifMatch(copy.etag);
    const again = await remote.copyObject('bkt', 'src', 'bkt', 'a b', objectMeta(), matching);
    assert.equal(again.etag, copy.etag);
    const [, data] = await remote.readObject('bkt', 'a b');
    assert.equal(data.toString(), 'hello');
    server.shutdown();
    await done;
  });
});

describe('S3 client', () => {
  it('takes only http and https endpoints without a path', () => {
    const refused = (endpoint) => {
      try {
        new S3ClientStore(endpoint, null, 'us-east-1');
      } catch (error) {
        return error.message;
      }
      return null;
    };
    assert.equal(refused('ftp://h:1'), 'Only http:// and https:// S3 endpoints are supported.');
    assert.equal(refused('https://h:1'), null);
    const path = 'An S3 endpoint is http(s)://host:port, without a path.';
    for (const endpoint of ['http://', 'http:///', 'http://h:1/x', 'http://[bad']) {
      assert.equal(refused(endpoint), path, endpoint);
    }
    const store = new S3ClientStore('http://[::1]:9000//', null, 'us-east-1');
    assert.equal(store.endpoint(), 'http://[::1]:9000');
    assert.equal(store.minPartSize(), 5 * 1024 * 1024);
  });

  it('reports endpoints that are unreachable or too slow', async () => {
    const closed = await serve(false);
    const port = closed.address;
    await closed.stop();
    const unreachable = await failure(
      new S3ClientStore(`http://${port}`, null, 'us-east-1').listBuckets(),
    );
    assert.equal(unreachable.code, 'ServiceUnavailable');
    assert.match(unreachable.message, /is unreachable: /);
    const silent = await fake(() => null);
    try {
      const slow = await failure(silent.store.withTimeout(30).listBuckets());
      assert.match(slow.message, /the request timed out/);
    } finally {
      await silent.close();
    }
  });

  it('turns failed responses into S3 errors', async () => {
    const answers = [
      [404, {}, ''],
      [404, {}, ''],
      [412, {}, ''],
      [500, {}, 'broken'],
      [403, {}, '<Error><Code>Nope</Code></Error>'],
      xml('<?xml version="1.0"?><Error><Code>Late</Code><Message>m</Message></Error>'),
      xml('<?xml not really'),
    ];
    const endpoint = await fake(() => answers.shift());
    const { store } = endpoint;
    try {
      assert.equal((await failure(store.deleteBucket('b'))).code, 'NoSuchBucket');
      assert.equal((await failure(store.deleteObject('b', 'k'))).code, 'NoSuchKey');
      assert.equal((await failure(store.deleteObject('b', 'k'))).code, 'PreconditionFailed');
      const http = await failure(store.deleteBucket('b'));
      assert.deepEqual([http.code, http.status, http.message], ['Http500', 500, 'broken']);
      const nope = await failure(store.deleteBucket('b'));
      assert.deepEqual([nope.code, nope.status, nope.message], ['Nope', 403, '']);
      const late = await failure(store.deleteBucket('b'));
      assert.deepEqual([late.code, late.status, late.message], ['Late', 200, 'm']);
      await store.deleteBucket('b');
    } finally {
      await endpoint.close();
    }
  });

  it('reads what a bare endpoint leaves out', async () => {
    const answers = [
      xml('<ListAllMyBucketsResult/>'),
      [200, {}, ''],
      xml('<ListAllMyBucketsResult><Buckets><Bucket/></Buckets></ListAllMyBucketsResult>'),
      [200, {}, ''],
      [200, { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' }, 'abc'],
      [206, { 'content-range': 'bytes 1-2/9', 'content-length': '2' }, 'bc'],
      xml(
        '<R><Contents/><IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken></R>',
      ),
      xml('<R><IsTruncated>true</IsTruncated></R>'),
      xml('<R/>'),
      xml('<R/>'),
      [200, {}, ''],
      xml(
        '<R><Part/><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker></R>',
      ),
      xml('<R><IsTruncated>true</IsTruncated></R>'),
      xml(
        '<R><Upload/><IsTruncated>true</IsTruncated><NextKeyMarker>k</NextKeyMarker><NextUploadIdMarker>u</NextUploadIdMarker></R>',
      ),
      xml('<R><IsTruncated>true</IsTruncated></R>'),
      xml('<R/>'),
    ];
    const endpoint = await fake(() => answers.shift());
    const { store, seen } = endpoint;
    try {
      assert.deepEqual(await store.listBuckets(), []);
      assert.deepEqual(await store.headBucket('b'), { name: 'b', created: 0 });
      const put = await store.putObject('b', 'k', Buffer.from('x'), objectMeta(), {
        kind: 'ifMatch',
        etag: '"e"',
      });
      assert.equal(put.etag, '');
      const [plain, data] = await store.readObject('b', 'k', null);
      assert.deepEqual([plain.size, plain.etag, plain.lastModified], [3, '', 0]);
      assert.equal(plain.meta.contentType, 'text/plain');
      assert.equal(data.toString(), 'abc');
      const [ranged] = await store.readObject('b', 'k', [1, 3]);
      assert.equal(ranged.size, 9);
      assert.deepEqual(await store.listObjects('b', 'p'), [
        { key: '', size: 0, etag: '', lastModified: 0, parts: [] },
      ]);
      assert.deepEqual(await store.listObjects('b', ''), []);
      assert.equal(store.minPartSize() > 0, true);
      assert.equal((await failure(store.createUpload('b', 'k', objectMeta()))).status, 500);
      assert.equal(await store.uploadPart('b', 'k', 'u', 1, Buffer.from('x')), '');
      assert.deepEqual(await store.listParts('b', 'k', 'u'), [
        { number: 0, etag: '', size: 0, lastModified: 0 },
      ]);
      assert.deepEqual(await store.listUploads('b'), [{ key: '', uploadId: '', initiated: 0 }]);
      assert.equal((await failure(store.readPart('b', 'k', 'u', 1))).code, 'NotImplemented');
      assert.deepEqual(seen, [
        'GET /',
        'HEAD /b',
        'GET /',
        'PUT /b/k',
        'GET /b/k',
        'GET /b/k',
        'GET /b?list-type=2&prefix=p',
        'GET /b?list-type=2&prefix=p&continuation-token=t',
        'GET /b?list-type=2&prefix=',
        'POST /b/k?uploads=',
        'PUT /b/k?partNumber=1&uploadId=u',
        'GET /b/k?part-number-marker=0&uploadId=u',
        'GET /b/k?part-number-marker=1&uploadId=u',
        'GET /b?key-marker=&upload-id-marker=&uploads=',
        'GET /b?key-marker=k&upload-id-marker=u&uploads=',
        'GET /b?key-marker=&upload-id-marker=&uploads=',
      ]);
    } finally {
      await endpoint.close();
    }
  });

  it('reads empty ranges with a HEAD', async () => {
    const running = await serve(false);
    try {
      const store = client(running, false);
      await store.createBucket('bbb');
      const type = objectMeta({ contentType: 'binary/octet-stream' });
      await store.putObject('bbb', 'k', Buffer.from('abc'), type, WriteCondition.always());
      const [info, data] = await store.readObject('bbb', 'k', [2, 2]);
      assert.deepEqual([info.size, info.meta.contentType, data.length], [3, null, 0]);
    } finally {
      await running.stop();
    }
  });
});
