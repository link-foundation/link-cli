// The small pieces under the S3 server: errors, descriptors, digests, dates
// and the XML reader -- the unit tests of rust/src/object_storage/{mod,
// descriptor,digest,time,xml}.rs that the wire tests do not reach.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { Descriptor, percentDecode } from '../src/s3-descriptor.js';
import { base64, checksum, crc32c, crc64nvme, sha256 } from '../src/s3-digest.js';
import { S3ClientStore } from '../src/s3-client.js';
import { multipartEtag, S3Error, trimQuotes } from '../src/s3-store.js';
import { amzDate, iso8601, parseAmzDate, parseIso8601, parseRfc1123 } from '../src/s3-time.js';
import { Element, parse } from '../src/s3-xml.js';

const CHECK = Buffer.from('123456789');

test('S3 errors print as Rust displays them and wrap other failures', () => {
  assert.equal(
    S3Error.noSuchBucket().toString(),
    'NoSuchBucket (404): The specified bucket does not exist',
  );
  assert.equal(S3Error.from('plain text').message, 'plain text');
  const chained = S3Error.from(new Error('outer', { cause: 'inner' }));
  assert.equal(chained.code, 'InternalError');
  assert.equal(chained.message, 'outer: inner');
});

test('quotes and trailing slashes are trimmed in linear time, as trim_matches does', () => {
  assert.equal(trimQuotes('"abc"'), 'abc');
  assert.equal(trimQuotes('""a"b""'), 'a"b');
  assert.equal(trimQuotes('"'.repeat(100_000)), '');
  assert.equal(trimQuotes('plain'), 'plain');
  const slashes = `http://127.0.0.1:9000${'/'.repeat(100_000)}`;
  assert.ok(new S3ClientStore(slashes, null, 'us-east-1'));
  assert.throws(() => new S3ClientStore(`http://${'/'.repeat(100_000)}`, null, 'r'), /path/i);
});

test('multipart ETags read the part MD5s as Rust parses hex', () => {
  const md5 = createHash('md5');
  assert.equal(multipartEtag(['+a']), `${md5.update(Buffer.from([10])).digest('hex')}-1`);
  assert.throws(() => multipartEtag(['zz']), /A part ETag is not an MD5/);
});

test('descriptors decode, overwrite and fall back', () => {
  assert.equal(percentDecode('%+1', false), '\u0001');
  assert.throws(() => percentDecode('%ff', false), /Not UTF-8/);
  const descriptor = Descriptor.decode('&flag&size=3');
  assert.deepEqual(descriptor.fields(), [
    ['flag', ''],
    ['size', '3'],
  ]);
  descriptor.set('size', 4);
  assert.equal(descriptor.number('size'), 4);
  assert.equal(descriptor.toObject('k').etag, '');
});

test('the checksums are the CRC catalogue check values and the hashes', () => {
  assert.equal(crc32c(CHECK), 0xe3069283);
  assert.equal(crc64nvme(CHECK), 0xae8b14860a799888n);
  const expect = (algorithm, bytes) => assert.equal(checksum(algorithm, CHECK), base64(bytes));
  expect('CRC32C', Buffer.from('e3069283', 'hex'));
  expect('crc64nvme', Buffer.from('ae8b14860a799888', 'hex'));
  expect('SHA1', createHash('sha1').update(CHECK).digest());
  expect('sha256', sha256(CHECK));
});

test('dates in January and February and the dates that do not parse', () => {
  const january = Date.UTC(2024, 0, 31, 1, 2, 3, 4);
  assert.equal(iso8601(january), '2024-01-31T01:02:03.004Z');
  assert.equal(amzDate(Date.UTC(2023, 1, 28)), '20230228T000000Z');
  assert.equal(parseAmzDate('20240131T010203Z'), january - 4);
  for (const bad of [
    '2024013xT010203Z',
    '20240031T010203Z',
    '20241331T010203Z',
    '20240100T010203Z',
    '20240132T010203Z',
    '20240131T240203Z',
    '20240131T016003Z',
    '20240131T010261Z',
    '19691231T235959Z',
  ]) {
    assert.equal(parseAmzDate(bad), null, bad);
  }
  assert.equal(parseIso8601('2024-01-31T01:02:03.+4Z'), january + 36);
  assert.equal(parseIso8601('2024-01-31T01:02:03'), null);
  assert.equal(parseIso8601('2024-01-31T01:02:03.abcZ'), null);
  assert.equal(parseIso8601('2024-13-31T01:02:03Z'), null);
  assert.equal(parseRfc1123('Wed, 31 Jan 2024 01:02:03 GMT'), january - 4);
  for (const bad of [
    'Wed, 31 Jan 2024 01:02:03',
    'Wed, x Jan 2024 01:02:03 GMT',
    'Wed, 31 Jen 2024 01:02:03 GMT',
    'Wed, 31 Jan y 01:02:03 GMT',
    'Wed, 31 Jan 2024 01:z:03 GMT',
    'Wed, 31 Jan 2024 01:02 GMT',
  ]) {
    assert.equal(parseRfc1123(bad), null, bad);
  }
});

test('the XML reader takes entities, CDATA and comments, and refuses the rest', () => {
  const root = parse(
    '<?xml version="1.0"?><!-- a note --><s3:Root xmlns:s3="x"><A>&amp;&#65;&#x42;&#x+43;&#+68;</A>' +
      '<B><![CDATA[<raw>]]></B><Empty/></s3:Root>',
  );
  assert.equal(root.name, 'Root');
  assert.equal(root.textOf('A'), '&ABCD');
  assert.equal(root.textOf('B'), '<raw>');
  assert.equal(root.textOf('Missing'), null);
  assert.equal(root.all('Empty').length, 1);
  assert.equal(new Element().name, '');
  for (const bad of [
    '<A>&bogus;</A>',
    '<A>&amp</A>',
    '<A>&#xD800;</A>',
    '<A>&#x110000;</A>',
    '<A>&#99999999999;</A>',
    '<A>&#xZ;</A>',
    '<A><![CDATA[open</A>',
    '<A><!-- open</A>',
    '<A',
    '</>',
    `${'<A>'.repeat(65)}`,
    '<A/><B/>',
    '<A/>tail',
  ]) {
    assert.throws(() => parse(bad), /not well-formed/, bad);
  }
});
