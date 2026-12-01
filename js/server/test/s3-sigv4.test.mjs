// Signature Version 4 and 2, `aws-chunked` bodies and checksums: the AWS
// documentation examples and the tests of rust/src/object_storage/{sigv4,
// sigv2,http}.rs.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { base64, crc32, hmacSha1, hex, sha256Hex } from '../src/s3-digest.js';
import {
  decodeAwsChunked,
  encodeAwsChunked,
  header,
  parseQuery,
  Request,
  Response,
  verifyChecksums,
} from '../src/s3-http.js';
import * as v2 from '../src/s3-sigv2.js';
import {
  canonicalQuery,
  canonicalRequest,
  constantTimeEq,
  Credentials,
  EMPTY_SHA256,
  isSigned,
  MAX_SKEW_MILLIS,
  presign,
  sign,
  STREAMING_PAYLOAD,
  verify,
} from '../src/s3-sigv4.js';
import { parseAmzDate, parseRfc1123 } from '../src/s3-time.js';

const ACCESS = 'AKIAIOSFODNN7EXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const credentials = [new Credentials(ACCESS, SECRET)];
const NOW = parseAmzDate('20130524T000000Z');
const CREDENTIAL = `${ACCESS}/20130524/us-east-1/s3/aws4_request`;

const caught = (run) => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
};

const GET_HEADERS = [
  ['host', 'examplebucket.s3.amazonaws.com'],
  ['range', 'bytes=0-9'],
  ['x-amz-content-sha256', EMPTY_SHA256],
  ['x-amz-date', '20130524T000000Z'],
  [
    'authorization',
    `AWS4-HMAC-SHA256 Credential=${CREDENTIAL},SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41`,
  ],
];

const verifyGet = (headers, now = NOW, keys = credentials) =>
  verify(keys, 'GET', '/test.txt', '', [], headers, now);

test('verifies the AWS header example', () => {
  assert.equal(verifyGet(GET_HEADERS).scope, '20130524/us-east-1/s3/aws4_request');
  assert.equal(isSigned(GET_HEADERS, []), true);
  assert.equal(isSigned([], []), false);
  const tampered = GET_HEADERS.map((pair) => [...pair]);
  tampered[1][1] = 'bytes=0-10';
  assert.equal(caught(() => verifyGet(tampered)).code, 'SignatureDoesNotMatch');
  const late = caught(() => verifyGet(GET_HEADERS, NOW + MAX_SKEW_MILLIS + 1));
  assert.equal(late.code, 'RequestTimeTooSkewed');
  const other = caught(() => verifyGet(GET_HEADERS, NOW, [new Credentials('OTHER', SECRET)]));
  assert.equal(other.code, 'InvalidAccessKeyId');
  assert.equal(String(credentials[0]).includes(SECRET), false);
});

const RAW_PRESIGNED =
  'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404';

const verifyPresigned = (raw, now = NOW) =>
  verify(
    credentials,
    'GET',
    '/test.txt',
    raw,
    parseQuery(raw),
    [['host', 'examplebucket.s3.amazonaws.com']],
    now,
  );

test('verifies the AWS presigned example and presigns it alike', () => {
  assert.equal(verifyPresigned(RAW_PRESIGNED).payloadHash, 'UNSIGNED-PAYLOAD');
  assert.equal(isSigned([], parseQuery(RAW_PRESIGNED)), true);
  const expired = caught(() => verifyPresigned(RAW_PRESIGNED, NOW + 86_401 * 1000));
  assert.equal(expired.message, 'Request has expired');
  const early = caught(() => verifyPresigned(RAW_PRESIGNED, NOW - MAX_SKEW_MILLIS - 1));
  assert.equal(early.message, 'Request is not valid yet');
  const ours = presign(
    credentials[0],
    'us-east-1',
    'GET',
    'examplebucket.s3.amazonaws.com',
    '/test.txt',
    86400,
    NOW,
  );
  assert.equal(ours, RAW_PRESIGNED);
  const hashed = caught(() => verifyPresigned(`${RAW_PRESIGNED}&X-Amz-Content-Sha256=abc`));
  assert.equal(hashed.code, 'SignatureDoesNotMatch');
});

test('refuses malformed presigned queries', () => {
  const replace = (from, to) => RAW_PRESIGNED.replace(from, to);
  const message = (raw) => caught(() => verifyPresigned(raw)).message;
  assert.equal(
    message(replace('&X-Amz-Expires=86400', '')),
    'Query-string authentication requires X-Amz-Expires.',
  );
  assert.equal(
    message(replace('AWS4-HMAC-SHA256', 'AWS4-HMAC-SHA1')),
    'X-Amz-Algorithm only supports "AWS4-HMAC-SHA256".',
  );
  assert.equal(message(replace('86400', 'soon')), 'X-Amz-Expires should be a number.');
  assert.equal(
    message(replace('86400', '604801')),
    'X-Amz-Expires must be less than a week (in seconds) that is 604800.',
  );
  assert.equal(message(replace('%2Faws4_request', '%2Fother')), 'The credential is malformed.');
  assert.equal(message(replace('%2Fus-east-1', '')), 'The credential is malformed.');
  assert.equal(
    message(replace('Date=20130524T', 'Date=2013-05-24')),
    'The request date is malformed.',
  );
  assert.equal(
    message(replace('Date=20130524T', 'Date=20130525T')),
    'The credential date does not match the request date.',
  );
  assert.equal(
    message(replace('SignedHeaders=host', 'SignedHeaders=range')),
    'The host header must be signed.',
  );
});

test('refuses malformed authorization headers', () => {
  const withAuthorization = (value, extra = [['x-amz-date', '20130524T000000Z']]) =>
    caught(() => verifyGet([['host', 'h'], ...extra, ['authorization', value]]));
  assert.equal(withAuthorization('AWS key:sig').message, 'Unsupported authorization type.');
  assert.equal(
    withAuthorization('AWS4-HMAC-SHA256 Credential=x, Other=y, Bare').message,
    'The authorization header is malformed.',
  );
  const good = `AWS4-HMAC-SHA256 Credential=${CREDENTIAL}, SignedHeaders=host, Signature=00`;
  assert.equal(withAuthorization(good, []).message, 'The request has no date.');
  assert.equal(
    withAuthorization(good, [['date', 'yesterday']]).message,
    'The request date is malformed.',
  );
  const dated = withAuthorization(good, [['date', 'Fri, 24 May 2013 00:00:00 GMT']]);
  assert.equal(dated.message, 'Missing required header for this request: x-amz-content-sha256');
  const hashed = withAuthorization(good.replace('host', 'host;range'), [
    ['x-amz-date', '20130524T000000Z'],
    ['x-amz-content-sha256', EMPTY_SHA256],
  ]);
  assert.equal(hashed.message, 'The header range is signed but missing.');
});

test('verifies the AWS aws-chunked example', () => {
  const headers = [
    ['host', 's3.amazonaws.com'],
    ['x-amz-date', '20130524T000000Z'],
    ['x-amz-storage-class', 'REDUCED_REDUNDANCY'],
    ['x-amz-content-sha256', STREAMING_PAYLOAD],
    ['content-encoding', 'aws-chunked'],
    ['x-amz-decoded-content-length', '66560'],
    ['content-length', '66824'],
    [
      'authorization',
      `AWS4-HMAC-SHA256 Credential=${CREDENTIAL},SignedHeaders=content-encoding;content-length;host;x-amz-content-sha256;x-amz-date;x-amz-decoded-content-length;x-amz-storage-class,Signature=4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9`,
    ],
  ];
  const verified = verify(
    credentials,
    'PUT',
    '/examplebucket/chunkObject.txt',
    '',
    [],
    headers,
    NOW,
  );
  const first = verified.chunkSignature(verified.signature, Buffer.alloc(65536, 'a'));
  assert.equal(first, 'ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648');
  const second = verified.chunkSignature(first, Buffer.alloc(1024, 'a'));
  assert.equal(second, '0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497');
  const last = verified.chunkSignature(second, Buffer.alloc(0));
  assert.equal(last, 'b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9');

  const body = (pieces, trailer) => {
    let previous = verified.signature;
    const parts = [];
    for (const piece of [...pieces, Buffer.alloc(0)]) {
      previous = verified.chunkSignature(previous, piece);
      parts.push(
        Buffer.from(`${piece.length.toString(16)};chunk-signature=${previous}\r\n`),
        piece,
      );
      if (piece.length > 0) parts.push(Buffer.from('\r\n'));
    }
    const text = trailer.map(([name, value]) => `${name}:${value}\n`).join('');
    const signature = verified.trailerSignature(previous, text);
    const lines = trailer.map(([name, value]) => `${name}:${value}\r\n`).join('');
    parts.push(Buffer.from(`${lines}x-amz-trailer-signature:${signature}\r\n\r\n`));
    return Buffer.concat(parts);
  };
  const trailer = [['x-amz-checksum-crc32', 'AAAAAA==']];
  const signed = body([Buffer.from('hello'), Buffer.from(' world')], trailer);
  assert.deepEqual(decodeAwsChunked(signed, verified), [Buffer.from('hello world'), trailer]);
  const message = (bytes) => caught(() => decodeAwsChunked(bytes, verified)).message;
  assert.equal(message(Buffer.from('0\r\n\r\n')), 'A chunk has no signature.');
  assert.equal(
    message(Buffer.from('0;chunk-signature=00\r\n\r\n')),
    'The chunk signature does not match.',
  );
  const forged = Buffer.from(signed.toString().replace('crc32:AAAAAA', 'crc32:BBBBBB'));
  assert.equal(message(forged), 'The trailer signature does not match.');
  const unsigned = decodeAwsChunked(forged);
  assert.deepEqual(unsigned[1], [['x-amz-checksum-crc32', 'BBBBBB==']]);
});

test('signs what it verifies', () => {
  const headers = [
    ['host', 'localhost:9000'],
    ['content-type', 'text/plain'],
    ['x-amz-date', 'stale'],
  ];
  const raw = 'partNumber=1&uploadId=x+y';
  sign(credentials[0], 'us-east-1', 'PUT', '/bucket/a%20key', raw, headers, sha256Hex('body'), NOW);
  assert.equal(headers.filter(([name]) => name === 'x-amz-date').length, 1);
  verify(credentials, 'PUT', '/bucket/a%20key', raw, parseQuery(raw), headers, NOW);
});

test('canonical queries sort and re-encode', () => {
  assert.equal(
    canonicalQuery('b=2&a=%7E x&uploads&prefix=a+b', false),
    'a=~%20x&b=2&prefix=a%20b&uploads=',
  );
  assert.equal(canonicalQuery('X-Amz-Signature=1&&a=1', true), 'a=1');
  assert.equal(canonicalRequest('GET', '', '', [], [], 'x'), 'GET\n/\n\n\n\nx');
  assert.equal(constantTimeEq('ab', 'abc'), false);
});

test('verifies Signature Version 2 headers', () => {
  const now = parseRfc1123('Tue, 27 Mar 2007 19:36:42 +0000');
  const path = '/awsexamplebucket1/photos/puppy.jpg';
  const request = [
    ['host', 'awsexamplebucket1.us-west-1.s3.amazonaws.com'],
    ['date', 'Tue, 27 Mar 2007 19:36:42 +0000'],
    ['authorization', 'AWS AKIAIOSFODNN7EXAMPLE:qgk2+6Sv9/oM7G3qLEjTH1a1l1g='],
  ];
  const check = (method, headers, at = now, keys = credentials) =>
    v2.verify(keys, method, path, '', [], headers, at);
  assert.equal(check('GET', request), ACCESS);
  assert.equal(v2.isSigned(request, []), true);
  assert.equal(v2.isSigned([], []), false);
  assert.equal(caught(() => check('PUT', request)).code, 'SignatureDoesNotMatch');
  const late = caught(() => check('GET', request, now + MAX_SKEW_MILLIS + 1));
  assert.equal(late.code, 'RequestTimeTooSkewed');
  const stranger = caught(() => check('GET', request, now, [new Credentials('other', SECRET)]));
  assert.equal(stranger.code, 'InvalidAccessKeyId');

  const authorized = (value, extra) =>
    caught(() => check('GET', [...extra, ['authorization', value]]));
  assert.equal(authorized('AWS4-HMAC-SHA256 x', []).code, 'AuthorizationHeaderMalformed');
  assert.equal(authorized('AWS nocolon', []).code, 'AuthorizationHeaderMalformed');
  assert.equal(authorized('AWS a:b', []).message, 'The request has no date.');
  const rfc = authorized('AWS a:b', [['x-amz-date', 'Tue, 27 Mar 2007 19:36:42 +0000']]);
  assert.equal(rfc.code, 'InvalidAccessKeyId');
  const amz = authorized('AWS a:b', [['x-amz-date', '20070327T193642Z']]);
  assert.equal(amz.code, 'InvalidAccessKeyId');
});

test('verifies Signature Version 2 presigned URLs until they expire', () => {
  const raw =
    'AWSAccessKeyId=AKIAIOSFODNN7EXAMPLE&Expires=1141889120&Signature=mi%2Bpm7K7iCx46UlaDc8X8pxyzFc%3D';
  const query = parseQuery(raw);
  assert.equal(v2.isSigned([], query), true);
  assert.equal(v2.isSigned([], query.slice(0, 2)), false);
  const at = (now, pairs = query) =>
    v2.verify(credentials, 'GET', '/awsexamplebucket1/photos/puppy.jpg', raw, pairs, [], now);
  assert.equal(at(1_141_889_000_000), ACCESS);
  assert.equal(caught(() => at(1_141_889_121_000)).message, 'Request has expired');
  const without = (name) =>
    caught(() =>
      at(
        0,
        query.filter(([field]) => field !== name),
      ),
    );
  assert.equal(without('Expires').status, 400);
  assert.equal(without('AWSAccessKeyId').status, 400);
  const bad = caught(() => at(0, [...query.slice(0, 1), ['Expires', 'soon'], ...query.slice(2)]));
  assert.equal(bad.code, 'AuthorizationQueryParametersError');
});

test('signs sub-resources and x-amz headers', () => {
  assert.equal(
    v2.canonicalResource('/bucket/key', 'uploadId=a%2Bb&partNumber=2&max-keys=3&uploads'),
    '/bucket/key?partNumber=2&uploadId=a+b&uploads',
  );
  assert.equal(v2.canonicalResource('', 'acl'), '/?acl');
  assert.equal(v2.canonicalResource('/', 'acl=b&acl&&acl=a&acl'), '/?acl&acl&acl=a&acl=b');
  assert.equal(v2.canonicalResource('/', 'acl=a&acl&acl=b&acl'), '/?acl&acl&acl=a&acl=b');
  const request = [
    ['Content-Type', 'text/plain'],
    ['X-Amz-Meta-B', 'two'],
    ['x-amz-meta-a', ' one '],
    ['x-amz-meta-b', 'three'],
    ['x-amz-date', 'Tue, 27 Mar 2007 19:36:42 +0000'],
  ];
  assert.equal(
    v2.stringToSign('PUT', request, '', '/b/k'),
    'PUT\n\ntext/plain\n\nx-amz-date:Tue, 27 Mar 2007 19:36:42 +0000\nx-amz-meta-a:one\nx-amz-meta-b:two,three\n/b/k',
  );
  assert.equal(
    hex(hmacSha1(Buffer.from('Jefe'), 'what do ya want for nothing?')),
    'effcdf6ae5eb2fa2d27416d5f184df9c259a7c79',
  );
  assert.equal(
    hex(hmacSha1(Buffer.alloc(80, 0xaa), 'Test Using Larger Than Block-Size Key - Hash Key First')),
    'aa4ae5e15272d00e95705637ce8a3b55ed402112',
  );
});

test('requests and responses carry headers and queries', () => {
  const request = new Request({ rawQuery: 'uploads&x=a%20b&&y=c+d' });
  assert.equal(request.queryValue('x'), 'a b');
  assert.equal(request.queryValue('y'), 'c d');
  assert.equal(request.queryValue('z'), null);
  assert.equal(request.hasQuery('uploads'), true);
  assert.equal(request.header('host'), null);
  assert.equal(new Request().rawPath, '/');
  const headed = new Request({ headers: [['host', 'h']], body: Buffer.from('x') });
  assert.equal(headed.header('HOST'), 'h');
  const response = Response.xml(200, '<a/>').withHeader('ETag', '"x"');
  assert.equal(response.header('etag'), '"x"');
  assert.equal(response.header('content-type'), 'application/xml');
  assert.equal(response.body.toString(), '<a/>');
  assert.equal(new Response(204).withBody(Buffer.from('y')).body.toString(), 'y');
  assert.equal(new Response(204).contentLength, null);
  assert.equal(header([['A', '1']], 'a'), '1');
  assert.equal(caught(() => parseQuery('a=%zz')).code, 'InvalidArgument');
});

test('decodes unsigned aws-chunked bodies with trailers', () => {
  const data = Buffer.from('hello, world');
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(data));
  const body = encodeAwsChunked(data, 5, ['x-amz-checksum-crc32', base64(sum)]);
  const [decoded, trailers] = decodeAwsChunked(body);
  assert.deepEqual(decoded, data);
  verifyChecksums(decoded, trailers);
  const wrong = [['x-amz-checksum-crc32', 'AAAAAA==']];
  assert.equal(
    caught(() => verifyChecksums(decoded, wrong)).message.startsWith('The CRC32 '),
    true,
  );
  assert.deepEqual(decodeAwsChunked(encodeAwsChunked(Buffer.from('ab'), 0)), [
    Buffer.from('ab'),
    [],
  ]);
  const incomplete = (text) => caught(() => decodeAwsChunked(Buffer.from(text, 'latin1'))).code;
  assert.equal(incomplete('5\r\nabc'), 'IncompleteBody');
  assert.equal(incomplete('5'), 'IncompleteBody');
  assert.equal(incomplete('\xff\r\n'), 'IncompleteBody');
  assert.equal(incomplete('zz\r\n'), 'IncompleteBody');
  assert.equal(incomplete('2\r\nabX'), 'IncompleteBody');
  assert.equal(incomplete('0\r\nnot a header\r\n'), 'IncompleteBody');
  assert.deepEqual(decodeAwsChunked(Buffer.from('+1\r\na\r\n0\r\n\r\nA : b\r\n')), [
    Buffer.from('a'),
    [['a', 'b']],
  ]);
});

test('verifies Content-MD5 and checksum headers', () => {
  const headers = [['content-md5', 'XUFAKrxLKna5cZ2REBfFkg==']];
  verifyChecksums(Buffer.from('hello'), headers);
  assert.equal(caught(() => verifyChecksums(Buffer.from('hellp'), headers)).code, 'BadDigest');
  verifyChecksums(Buffer.from('x'), [
    ['host', 'h'],
    ['x-amz-checksum-type', 'FULL_OBJECT'],
    ['x-amz-checksum-algorithm', 'CRC32'],
    ['x-amz-checksum-mode', 'ENABLED'],
  ]);
  const unknown = caught(() => verifyChecksums(Buffer.from('x'), [['x-amz-checksum-md4', 'x']]));
  assert.equal(unknown.message, 'The checksum algorithm md4 is not supported.');
});
