// The REST API without a network: the cases of
// rust/src/object_storage/tests/api.rs and the unit tests of api.rs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LinkStorage } from '../src/link-storage.js';
import { address, apiSettings, copySource, handle, metaOf, parseRange } from '../src/s3-api.js';
import { page } from '../src/s3-api-list.js';
import { MemoryBlobStore } from '../src/s3-blob.js';
import { LinksObjectStore } from '../src/s3-catalog.js';
import { FeatureObjectStore } from '../src/s3-feature.js';
import { base64, checksum, md5Hex } from '../src/s3-digest.js';
import { Request } from '../src/s3-http.js';

const catalog = () =>
  new FeatureObjectStore(
    new LinksObjectStore(LinkStorage.inMemory(), new MemoryBlobStore()).withMinPartSize(3),
  );

function request(method, target, headers = [], body = '') {
  const question = target.indexOf('?');
  return new Request({
    method,
    rawPath: question < 0 ? target : target.slice(0, question),
    rawQuery: question < 0 ? '' : target.slice(question + 1),
    headers,
    body: Buffer.from(body),
  });
}

/** `[status, text, response]` of a request to `store`. */
async function call(store, method, target, headers = [], body = '', settings = apiSettings()) {
  const response = await handle(store, settings, request(method, target, headers, body));
  return Object.assign(response, { text: response.body.toString('utf8') });
}

const between = (text, open) => text.split(`<${open}>`)[1].split('<')[0];

const crcOf = (text) => checksum('crc32', Buffer.from(text));

describe('S3 API', () => {
  it('parses ranges as RFC 9110 does', () => {
    assert.deepEqual(parseRange('bytes=0-9', 100), [0, 10]);
    assert.deepEqual(parseRange('bytes=90-', 100), [90, 100]);
    assert.deepEqual(parseRange('bytes=-10', 100), [90, 100]);
    assert.deepEqual(parseRange('bytes=-500', 100), [0, 100]);
    assert.deepEqual(parseRange('bytes=50-500', 100), [50, 100]);
    assert.equal(parseRange('bytes=0-1,4-5', 100), null);
    assert.equal(parseRange('bytes=9-1', 100), null);
    assert.equal(parseRange('items=0-1', 100), null);
    for (const bad of ['bytes=100-', 'bytes=-0', 'bytes=5', 'bytes=x-1', 'bytes=1-y']) {
      assert.equal(trap(() => parseRange(bad, 100)).status, 416, bad);
    }
  });

  it('pages listings and rolls them up by delimiter', () => {
    const objects = ['a/1', 'a/2', 'b', 'c/1', 'd'].map((key) => ({ key }));
    const first = page(objects, '', '/', '', 2);
    assert.deepEqual(first.prefixes, ['a/']);
    assert.deepEqual(
      first.contents.map((object) => object.key),
      ['b'],
    );
    assert.equal(first.truncated, true);
    assert.equal(first.last, 'b');
    const rest = page(objects, '', '/', 'a/', 10);
    assert.deepEqual(
      rest.contents.map((object) => object.key),
      ['b', 'd'],
    );
    assert.deepEqual(rest.prefixes, ['c/']);
    assert.equal(rest.truncated, false);
    assert.equal(page(objects, '', '', 'c/1', 10).contents.length, 1);
  });

  it('addresses buckets by path and by virtual host', () => {
    const settings = apiSettings({ domain: 's3.local' });
    assert.deepEqual(address(request('GET', '/photos/a%20b/c'), settings), ['photos', 'a b/c']);
    const hosted = request('GET', '/a%20b', [['host', 'photos.s3.local:9000']]);
    assert.deepEqual(address(hosted, settings), ['photos', 'a b']);
    const plain = request('GET', '/a', [['host', 'photos.s3.local']]);
    assert.deepEqual(address(plain, settings), ['photos', 'a']);
    assert.deepEqual(address(request('GET', '/x', [['host', 'other']]), settings), ['x', '']);
    assert.deepEqual(address(request('GET', 'x'), apiSettings()), ['x', '']);
    assert.deepEqual(address(request('GET', '/x/'), apiSettings()), ['x', '']);
  });

  it('reads copy sources and metadata', () => {
    const source = (value) => request('PUT', '/b/k', [['x-amz-copy-source', value]]);
    assert.deepEqual(copySource(source('/bin/a%20b?versionId=1')), ['bin', 'a b', '1']);
    assert.deepEqual(copySource(source('bin/a/b')), ['bin', 'a/b', null]);
    for (const bad of ['bin', '/bin/', '//k']) {
      assert.equal(trap(() => copySource(source(bad))).code, 'InvalidArgument', bad);
    }
    assert.equal(trap(() => copySource(request('PUT', '/b/k'))).code, 'InvalidArgument');
    const meta = metaOf(
      request('PUT', '/b/k', [
        ['x-amz-meta-a', '1'],
        ['cache-control', 'no-cache'],
        ['x-amz-checksum-crc32', 'AAAAAA=='],
        ['x-amz-checksum-type', 'FULL_OBJECT'],
        ['x-other', 'x'],
      ]),
      true,
    );
    assert.deepEqual(meta.user, [['a', '1']]);
    assert.deepEqual(meta.headers, [
      ['cache-control', 'no-cache'],
      ['x-amz-checksum-crc32', 'AAAAAA=='],
    ]);
    assert.equal(meta.contentType, null);
  });

  it('serves buckets, listings and errors', async () => {
    const s = catalog();
    assert.equal((await call(s, 'PUT', '/docs')).status, 200);
    assert.equal((await call(s, 'HEAD', '/docs')).header('x-amz-bucket-region'), 'us-east-1');
    assert.match((await call(s, 'GET', '/docs?location')).text, /<LocationConstraint[^>]*><\//);
    const west = apiSettings({ region: 'eu-west-1' });
    assert.match((await call(s, 'GET', '/docs?location', [], '', west)).text, />eu-west-1</);
    assert.match((await call(s, 'GET', '/docs?versioning')).text, /VersioningConfiguration/);
    assert.match((await call(s, 'GET', '/docs?acl')).text, /FULL_CONTROL/);
    assert.match((await call(s, 'GET', '/')).text, /<Name>docs<\/Name>/);
    for (const key of ['a/1', 'a/2', 'b/1', 'c']) {
      assert.equal((await call(s, 'PUT', `/docs/${key}`, [], key)).status, 200);
    }
    const listing = (await call(s, 'GET', '/docs?list-type=2&delimiter=/&max-keys=2')).text;
    assert.match(listing, /<Prefix>a\/<\/Prefix>/);
    assert.match(listing, /<Prefix>b\/<\/Prefix>/);
    assert.match(listing, /<IsTruncated>true<\/IsTruncated>/);
    assert.match(listing, /<KeyCount>2<\/KeyCount>/);
    const token = between(listing, 'NextContinuationToken');
    const rest = (await call(s, 'GET', `/docs?list-type=2&delimiter=/&continuation-token=${token}`))
      .text;
    assert.match(rest, /<Key>c<\/Key>/);
    assert.match(rest, /<IsTruncated>false<\/IsTruncated>/);
    assert.match(rest, /<ContinuationToken>/);
    assert.doesNotMatch(rest, /<Owner>/);
    const after = (
      await call(s, 'GET', '/docs?list-type=2&start-after=b/1&fetch-owner=true&encoding-type=url')
    ).text;
    assert.match(after, /<StartAfter>b\/1<\/StartAfter>/);
    assert.match(after, /<EncodingType>url<\/EncodingType>/);
    assert.match(after, /<Owner>/);
    const v1 = (await call(s, 'GET', '/docs?prefix=a/&marker=a/1')).text;
    assert.match(v1, /<Key>a\/2<\/Key>/);
    assert.doesNotMatch(v1, /<Key>a\/1<\/Key>/);
    const paged = (await call(s, 'GET', '/docs?max-keys=1&delimiter=/&encoding-type=url')).text;
    assert.match(paged, /<NextMarker>a\/<\/NextMarker>/);
    assert.match(paged, /<Delimiter>\/<\/Delimiter>/);
    assert.match((await call(s, 'GET', '/docs?max-keys=5000')).text, /<MaxKeys>1000</);
    const badMax = await call(s, 'GET', '/docs?max-keys=many');
    assert.match(badMax.text, /Provided max-keys not an integer/);
    for (const token of ['!!!', base64(Buffer.from([0xff]))]) {
      const bad = await call(s, 'GET', `/docs?list-type=2&continuation-token=${token}`);
      assert.match(bad.text, /continuation token provided is incorrect/);
    }
    const remove =
      '<Delete><Object><Key>a/1</Key></Object><Object><Key>a/2</Key></Object></Delete>';
    const deleted = (await call(s, 'POST', '/docs?delete', [], remove)).text;
    assert.equal(deleted.split('<Deleted>').length - 1, 2);
    const quiet = '<Delete><Quiet>true</Quiet><Object><Key>c</Key></Object><Object/></Delete>';
    assert.doesNotMatch((await call(s, 'POST', '/docs?delete', [], quiet)).text, /<Deleted>/);
    const many = `<Delete>${'<Object><Key>k</Key></Object>'.repeat(1001)}</Delete>`;
    assert.equal((await call(s, 'POST', '/docs?delete', [], many)).status, 400);
    assert.equal((await call(s, 'POST', '/docs?delete', [], Buffer.from([0xff]))).status, 400);
    const missing = await call(s, 'GET', '/nothing/here');
    assert.equal(missing.status, 404);
    assert.match(missing.text, /<Code>NoSuchBucket<\/Code>/);
    assert.equal((await call(s, 'GET', '/docs?website')).status, 501);
    assert.equal((await call(s, 'GET', '/docs?policy')).status, 404);
    assert.equal((await call(s, 'DELETE', '/docs')).status, 409);
    assert.equal((await call(s, 'PATCH', '/docs/c')).status, 405);
    assert.equal((await call(s, 'PATCH', '/docs')).status, 405);
    assert.equal((await call(s, 'PUT', '/')).status, 405);
    assert.equal((await call(s, 'GET', '/docs/c?tagging')).status, 404);
    assert.equal((await call(s, 'GET', '/docs/c?acl')).status, 404);
    assert.equal((await call(s, 'PUT', '/fresh')).status, 200);
    assert.equal((await call(s, 'DELETE', '/fresh')).status, 204);
  });

  it('reports what a store fails with', async () => {
    const s = catalog();
    await call(s, 'PUT', '/docs');
    await call(s, 'PUT', '/docs/kept', [], 'x');
    const failing = new Proxy(s, {
      get(target, name) {
        if (name === 'deleteObject') return () => Promise.reject(new Error('disk on fire'));
        const value = target[name];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const body = '<Delete><Object><Key>kept</Key></Object></Delete>';
    const result = (await call(failing, 'POST', '/docs?delete', [], body)).text;
    assert.match(result, /<Error><Key>kept<\/Key><Code>InternalError<\/Code>/);
    const broken = await call(failing, 'DELETE', '/docs/kept');
    assert.equal(broken.status, 500);
  });

  it('reads ranges and conditions', async () => {
    const s = catalog();
    await call(s, 'PUT', '/bin');
    const put = await call(
      s,
      'PUT',
      '/bin/file',
      [
        ['content-type', 'text/plain'],
        ['x-amz-meta-tag', 'v'],
      ],
      '0123456789',
    );
    const etag = put.header('etag');
    const get = await call(s, 'GET', '/bin/file');
    assert.equal(get.status, 200);
    assert.equal(get.text, '0123456789');
    assert.equal(get.header('x-amz-meta-tag'), 'v');
    assert.equal(get.header('content-type'), 'text/plain');
    const range = await call(s, 'GET', '/bin/file', [['range', 'bytes=2-4']]);
    assert.equal(range.status, 206);
    assert.equal(range.text, '234');
    assert.equal(range.header('content-range'), 'bytes 2-4/10');
    assert.equal((await call(s, 'GET', '/bin/file', [['range', 'bytes=-3']])).text, '789');
    assert.equal((await call(s, 'GET', '/bin/file', [['range', 'bytes=20-']])).status, 416);
    assert.equal((await call(s, 'GET', '/bin/file', [['if-none-match', etag]])).status, 304);
    assert.equal((await call(s, 'GET', '/bin/file', [['if-none-match', '"x"']])).status, 200);
    assert.equal((await call(s, 'GET', '/bin/file', [['if-match', '"nope"']])).status, 412);
    assert.equal((await call(s, 'GET', '/bin/file', [['if-match', `"x", ${etag}`]])).status, 200);
    assert.equal((await call(s, 'GET', '/bin/file', [['if-match', '*']])).status, 200);
    const past = 'Sat, 01 Jan 2000 00:00:00 GMT';
    const future = 'Fri, 01 Jan 2100 00:00:00 GMT';
    assert.equal((await call(s, 'GET', '/bin/file', [['if-unmodified-since', past]])).status, 412);
    const fresh = [['if-unmodified-since', future]];
    assert.equal((await call(s, 'GET', '/bin/file', fresh)).status, 200);
    assert.equal((await call(s, 'GET', '/bin/file', [['if-modified-since', future]])).status, 304);
    assert.equal((await call(s, 'GET', '/bin/file', [['if-modified-since', past]])).status, 200);
    const garbled = [['if-modified-since', 'yesterday']];
    assert.equal((await call(s, 'GET', '/bin/file', garbled)).status, 200);
    const overridden = await call(
      s,
      'GET',
      '/bin/file?response-content-type=application/json&response-expires=never',
    );
    assert.equal(overridden.header('content-type'), 'application/json');
    assert.equal(overridden.header('expires'), 'never');
    const head = await call(s, 'HEAD', '/bin/file', [['range', 'bytes=1-2']]);
    assert.equal(head.contentLength, 2);
    assert.equal(head.body.length, 0);
    assert.equal((await call(s, 'GET', '/bin/file?partNumber=1')).status, 501);
    assert.equal((await call(s, 'PUT', '/bin/file', [['if-none-match', '*']], 'x')).status, 412);
    assert.equal((await call(s, 'PUT', '/bin/file', [['if-match', etag]], 'y')).status, 200);
    const both = [
      ['if-match', etag],
      ['if-none-match', '*'],
    ];
    assert.equal((await call(s, 'PUT', '/bin/file', both, 'z')).status, 501);
    assert.equal((await call(s, 'PUT', '/bin/file', [['if-none-match', 'x']], 'z')).status, 501);
    await call(s, 'PUT', '/bin/file', [['x-amz-meta-tag', 'v']], '0123456789');

    const copied = await call(s, 'PUT', '/bin/copy', [['x-amz-copy-source', '/bin/file']]);
    assert.match(copied.text, /CopyObjectResult/);
    const copy = await call(s, 'GET', '/bin/copy');
    assert.equal(copy.text, '0123456789');
    assert.equal(copy.header('x-amz-meta-tag'), 'v');
    const replaced = [
      ['x-amz-copy-source', '/bin/file'],
      ['x-amz-metadata-directive', 'REPLACE'],
    ];
    await call(s, 'PUT', '/bin/copy', replaced);
    assert.equal((await call(s, 'HEAD', '/bin/copy')).header('x-amz-meta-tag'), null);
    const copyNone = [
      ['x-amz-copy-source', '/bin/file'],
      ['x-amz-copy-source-if-none-match', '*'],
    ];
    assert.equal((await call(s, 'PUT', '/bin/other', copyNone)).status, 412);
    const self = [['x-amz-copy-source', '/bin/file']];
    assert.equal((await call(s, 'PUT', '/bin/file', self)).status, 400);
    const kept = [
      ['x-amz-copy-source', '/bin/file'],
      ['x-amz-metadata-directive', 'COPY'],
    ];
    assert.equal((await call(s, 'PUT', '/bin/file', kept)).status, 400);
    assert.equal((await call(s, 'DELETE', '/bin/copy')).status, 204);
  });

  it('runs multipart uploads and checksums', async () => {
    const s = catalog();
    await call(s, 'PUT', '/big');
    const started = await call(s, 'POST', '/big/movie?uploads', [['content-type', 'video/mp4']]);
    const id = between(started.text, 'UploadId');
    const one = await call(s, 'PUT', `/big/movie?partNumber=1&uploadId=${id}`, [], 'abc');
    await call(s, 'PUT', '/big/source', [], 'xxdexx');
    const two = await call(s, 'PUT', `/big/movie?partNumber=2&uploadId=${id}`, [
      ['x-amz-copy-source', '/big/source'],
      ['x-amz-copy-source-range', 'bytes=2-3'],
    ]);
    assert.match(two.text, /CopyPartResult/);
    const whole = await call(s, 'PUT', `/big/movie?partNumber=3&uploadId=${id}`, [
      ['x-amz-copy-source', '/big/source'],
    ]);
    assert.equal(whole.status, 200);
    const badNumber = await call(s, 'PUT', `/big/movie?partNumber=x&uploadId=${id}`, [], 'abc');
    assert.match(badNumber.text, /Part number must be an integer/);
    const parts = (await call(s, 'GET', `/big/movie?uploadId=${id}`)).text;
    assert.match(parts, /<PartNumber>2<\/PartNumber>/);
    const paged = (
      await call(s, 'GET', `/big/movie?uploadId=${id}&max-parts=1&part-number-marker=1`)
    ).text;
    assert.match(paged, /<NextPartNumberMarker>2</);
    assert.match((await call(s, 'GET', '/big?uploads')).text, new RegExp(id));
    await call(s, 'POST', '/big/second?uploads');
    await call(s, 'POST', '/big/third?uploads');
    const uploads = (
      await call(s, 'GET', '/big?uploads&max-uploads=1&key-marker=movie&upload-id-marker=zz')
    ).text;
    assert.match(uploads, /<NextKeyMarker>second</);
    assert.match(uploads, /<IsTruncated>true</);
    assert.match((await call(s, 'GET', '/big?uploads&prefix=t')).text, /<Key>third</);
    const twoEtag = `"${md5Hex(Buffer.from('de'))}"`;
    const complete =
      '<CompleteMultipartUpload>' +
      `<Part><PartNumber>1</PartNumber><ETag>${one.header('etag')}</ETag></Part>` +
      `<Part><PartNumber>2</PartNumber><ETag>${twoEtag}</ETag></Part>` +
      '</CompleteMultipartUpload>';
    const noNumber =
      '<CompleteMultipartUpload><Part><ETag>x</ETag></Part></CompleteMultipartUpload>';
    const unnumbered = await call(s, 'POST', `/big/movie?uploadId=${id}`, [], noNumber);
    assert.match(unnumbered.text, /A part has no PartNumber/);
    const badPart =
      '<CompleteMultipartUpload><Part><PartNumber>x</PartNumber></Part></CompleteMultipartUpload>';
    assert.equal((await call(s, 'POST', `/big/movie?uploadId=${id}`, [], badPart)).status, 400);
    const noEtag =
      '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber></Part></CompleteMultipartUpload>';
    assert.equal((await call(s, 'POST', `/big/movie?uploadId=${id}`, [], noEtag)).status, 400);
    const done = await call(s, 'POST', `/big/movie?uploadId=${id}`, [], complete);
    assert.match(done.text, /-2&quot;|-2"/);
    const movie = await call(s, 'GET', '/big/movie');
    assert.equal(movie.text, 'abcde');
    assert.equal(movie.header('x-amz-mp-parts-count'), '2');
    assert.equal(movie.header('content-type'), 'video/mp4');
    const second = between(uploads, 'UploadId');
    assert.equal((await call(s, 'DELETE', `/big/second?uploadId=${second}`)).status, 204);
    assert.equal((await call(s, 'PATCH', '/big/second?uploadId=x')).status, 405);

    const crc = crcOf('data');
    const checked = await call(s, 'PUT', '/big/crc', [['x-amz-checksum-crc32', crc]], 'data');
    assert.equal(checked.status, 200);
    assert.equal(checked.header('x-amz-checksum-crc32'), crc);
    const mode = [['x-amz-checksum-mode', 'ENABLED']];
    assert.equal((await call(s, 'HEAD', '/big/crc', mode)).header('x-amz-checksum-crc32'), crc);
    assert.equal((await call(s, 'HEAD', '/big/crc')).header('x-amz-checksum-crc32'), null);
    const replaced = [
      ['x-amz-copy-source', '/big/crc'],
      ['x-amz-metadata-directive', 'replace'],
    ];
    await call(s, 'PUT', '/big/crc', replaced);
    assert.equal((await call(s, 'HEAD', '/big/crc', mode)).header('x-amz-checksum-crc32'), crc);
  });
});

/** The error `run` throws. */
function trap(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}
