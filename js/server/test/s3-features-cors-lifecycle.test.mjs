// The S3 CORS and lifecycle features over the REST API without a network
// (issue #216, features-spec.md sections 2 and 4).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LinkStorage } from '../src/link-storage.js';
import { MemoryBlobStore } from '../src/s3-blob.js';
import { LinksObjectStore } from '../src/s3-catalog.js';
import { configKey, FeatureObjectStore } from '../src/s3-feature.js';
import { objectMeta, WriteCondition } from '../src/s3-store.js';
import {
  ANONYMOUS,
  call,
  codeOf,
  DAY,
  features,
  versioning,
  versionsOf,
} from './helpers/s3-feature-harness.mjs';

const CORS = `<CORSConfiguration>
  <CORSRule>
    <AllowedOrigin>https://*.example.com</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedHeader>x-amz-*</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <MaxAgeSeconds>600</MaxAgeSeconds>
  </CORSRule>
  <CORSRule>
    <AllowedOrigin>*</AllowedOrigin>
    <AllowedMethod>HEAD</AllowedMethod>
  </CORSRule>
</CORSConfiguration>`;

describe('S3 CORS', () => {
  it('answers preflights and adds headers to requests a rule allows', async () => {
    const { store: s, inner } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt/k', { body: 'x' });
    const origin = ['origin', 'https://app.example.com'];
    const preflight = (headers) => call(s, 'OPTIONS', '/bkt/k', { headers, context: ANONYMOUS });
    assert.equal(
      codeOf(await preflight([origin, ['access-control-request-method', 'GET']])),
      'AccessForbidden',
    );
    assert.equal((await call(s, 'PUT', '/bkt?cors', { body: CORS })).status, 200);
    assert.match((await call(s, 'GET', '/bkt?cors')).text, /<MaxAgeSeconds>600/);

    const noOrigin = await preflight([['access-control-request-method', 'GET']]);
    assert.equal(codeOf(noOrigin), 'BadRequest');
    assert.match(noOrigin.text, /Insufficient information. Origin request header needed./);
    const noMethod = await preflight([origin]);
    assert.match(noMethod.text, /Access-Control-Request-Method request header needed./);
    const root = await call(s, 'OPTIONS', '/', {
      headers: [origin, ['access-control-request-method', 'GET']],
    });
    assert.equal(root.status, 405);

    const allowed = await preflight([
      origin,
      ['access-control-request-method', 'PUT'],
      ['access-control-request-headers', 'X-Amz-Date, x-amz-meta-a'],
    ]);
    assert.equal(allowed.status, 200);
    assert.deepEqual(allowed.headers, [
      ['Access-Control-Allow-Origin', 'https://app.example.com'],
      ['Access-Control-Allow-Methods', 'GET, PUT'],
      ['Access-Control-Allow-Headers', 'X-Amz-Date, x-amz-meta-a'],
      ['Access-Control-Expose-Headers', 'ETag'],
      ['Access-Control-Max-Age', '600'],
      ['Access-Control-Allow-Credentials', 'true'],
      ['Vary', 'Origin, Access-Control-Request-Headers, Access-Control-Request-Method'],
    ]);
    const anyone = await preflight([
      ['origin', 'http://other'],
      ['access-control-request-method', 'HEAD'],
    ]);
    assert.equal(anyone.header('access-control-allow-origin'), '*');
    assert.equal(anyone.header('access-control-allow-credentials'), null);
    const header = await preflight([
      origin,
      ['access-control-request-method', 'GET'],
      ['access-control-request-headers', 'authorization'],
    ]);
    assert.equal(codeOf(header), 'AccessForbidden');
    assert.equal(
      codeOf(await preflight([origin, ['access-control-request-method', 'DELETE']])),
      'AccessForbidden',
    );

    const actual = await call(s, 'GET', '/bkt/k', { headers: [origin] });
    assert.equal(actual.text, 'x');
    assert.equal(actual.header('access-control-allow-origin'), 'https://app.example.com');
    const failed = await call(s, 'GET', '/bkt/none', { headers: [origin] });
    assert.equal(failed.header('access-control-allow-origin'), 'https://app.example.com');
    assert.equal(
      (await call(s, 'DELETE', '/bkt/k', { headers: [origin] })).header(
        'access-control-allow-origin',
      ),
      null,
    );
    assert.equal((await call(s, 'GET', '/none/k', { headers: [origin] })).header('vary'), null);
    assert.equal((await call(s, 'GET', '/', { headers: [origin] })).header('vary'), null);
    await inner.putObject(
      'bkt',
      configKey('cors'),
      Buffer.from('<CORSConfiguration/>'),
      objectMeta(),
      WriteCondition.always(),
    );
    assert.equal((await call(s, 'GET', '/bkt/k', { headers: [origin] })).header('vary'), null);
    assert.equal((await call(s, 'DELETE', '/bkt?cors')).status, 204);
    assert.equal(
      codeOf(await call(s, 'PUT', '/bkt?cors', { body: '<CORSConfiguration/>' })),
      'MalformedXML',
    );
  });
});

const rule = (body) => `<Rule>${body}</Rule>`;
const lifecycle = (...rules) =>
  `<LifecycleConfiguration>${rules.join('')}</LifecycleConfiguration>`;

describe('S3 lifecycle', () => {
  it('expires objects, markers, noncurrent versions and uploads on the maintenance tick', async () => {
    const { store: s, clock, logs } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Enabled') });
    const config = lifecycle(
      rule(
        '<ID>logs</ID><Filter><Prefix>logs/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>2</Days></Expiration>',
      ),
      rule(
        '<ID>dated</ID><Filter><And><Prefix>dated/</Prefix><ObjectSizeGreaterThan>1</ObjectSizeGreaterThan><ObjectSizeLessThan>100</ObjectSizeLessThan></And></Filter><Status>Enabled</Status><Expiration><Date>2000-01-01T00:00:00Z</Date></Expiration>',
      ),
      rule(
        '<ID>old</ID><Filter><And><Prefix>v/</Prefix><Tag><Key>keep</Key><Value>no</Value></Tag></And></Filter><Status>Enabled</Status><NoncurrentVersionExpiration><NoncurrentDays>1</NoncurrentDays><NewerNoncurrentVersions>1</NewerNoncurrentVersions></NoncurrentVersionExpiration>',
      ),
      rule(
        '<Filter><Prefix>m/</Prefix></Filter><Status>Enabled</Status><Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration>',
      ),
      rule(
        '<ID>uploads</ID><Prefix>up/</Prefix><Status>Enabled</Status><AbortIncompleteMultipartUpload><DaysAfterInitiation>1</DaysAfterInitiation></AbortIncompleteMultipartUpload>',
      ),
      rule('<ID>off</ID><Filter/><Status>Disabled</Status><Expiration><Days>1</Days></Expiration>'),
    );
    assert.equal((await call(s, 'PUT', '/bkt?lifecycle', { body: config })).status, 200);
    assert.match((await call(s, 'GET', '/bkt?lifecycle')).text, /<ID>logs</);
    await call(s, 'PUT', '/bkt/logs/a', { body: 'log' });
    await call(s, 'PUT', '/bkt/dated/a', { body: 'dated' });
    await call(s, 'PUT', '/bkt/dated/tiny', { body: 'x' });
    await call(s, 'PUT', '/bkt/dated/big', { body: 'x'.repeat(200) });
    for (const [body, keep] of [
      ['1', 'yes'],
      ['2', 'no'],
      ['3', 'no'],
      ['4', 'no'],
    ]) {
      await call(s, 'PUT', '/bkt/v/k', { body, headers: [['x-amz-tagging', `keep=${keep}`]] });
    }
    await call(s, 'PUT', '/bkt/v/k', { body: '5', headers: [['x-amz-tagging', 'keep=yes']] });
    await call(s, 'PUT', '/bkt/m/k', { body: 'gone' });
    await call(s, 'DELETE', '/bkt/m/k');
    await call(s, 'DELETE', '/bkt/m/k');
    await call(s, 'DELETE', '/bkt/m/lone');
    await call(s, 'POST', '/bkt/up/k?uploads');
    await call(s, 'POST', '/bkt/other/k?uploads');
    await call(s, 'PUT', '/plain');

    await s.maintain();
    assert.equal((await call(s, 'GET', '/bkt/logs/a')).text, 'log');
    assert.equal(codeOf(await call(s, 'GET', '/bkt/dated/a')), 'NoSuchKey');
    assert.equal((await call(s, 'GET', '/bkt/dated/tiny')).text, 'x');
    assert.equal((await call(s, 'GET', '/bkt/dated/big')).status, 200);
    clock.offset += 3 * DAY;
    await s.maintain();
    assert.equal(
      (await call(s, 'GET', '/bkt/logs/a')).status,
      200,
      'not yet: too soon after the last pass',
    );
    clock.offset += 10 * DAY;
    await s.maintain();
    assert.equal(codeOf(await call(s, 'GET', '/bkt/logs/a')), 'NoSuchKey');
    const versions = versionsOf((await call(s, 'GET', '/bkt?versions&prefix=v/')).text);
    assert.equal(versions.length, 3, JSON.stringify(versions));
    const markers = versionsOf((await call(s, 'GET', '/bkt?versions&prefix=m/')).text);
    assert.deepEqual(
      markers.map(([kind, key]) => [kind, key]),
      [
        ['DeleteMarker', 'm/k'],
        ['DeleteMarker', 'm/k'],
        ['Version', 'm/k'],
      ],
    );
    assert.match((await call(s, 'GET', '/bkt?uploads')).text, /<Key>other\/k<\/Key>/);
    assert.doesNotMatch((await call(s, 'GET', '/bkt?uploads')).text, /<Key>up\/k<\/Key>/);
    assert.ok(
      logs.some((line) => line.startsWith("lifecycle: rule 'logs' expired s3://bkt/logs/a")),
    );
    assert.ok(
      logs.some((line) =>
        line.includes("rule '' removed the expired delete marker of s3://bkt/m/lone"),
      ),
    );
    assert.ok(logs.some((line) => line.includes("rule 'old' deleted noncurrent version")));
    assert.ok(logs.some((line) => line.includes("rule 'uploads' aborted upload")));
  });

  it('logs nothing by default and completes unversioned uploads', async () => {
    const s = new FeatureObjectStore(
      new LinksObjectStore(LinkStorage.inMemory(), new MemoryBlobStore()).withMinPartSize(3),
    );
    await call(s, 'PUT', '/bkt');
    const started = await call(s, 'POST', '/bkt/up?uploads');
    const id = /<UploadId>([^<]*)</.exec(started.text)[1];
    const etag = (
      await call(s, 'PUT', `/bkt/up?partNumber=1&uploadId=${id}`, { body: 'abcd' })
    ).header('etag');
    const body = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag}</ETag></Part></CompleteMultipartUpload>`;
    const done = await call(s, 'POST', `/bkt/up?uploadId=${id}`, { body });
    assert.equal(done.header('x-amz-version-id'), null);
    const expire = lifecycle(
      rule(
        '<Filter/><Status>Enabled</Status><Expiration><Date>2000-01-01T00:00:00Z</Date></Expiration>',
      ),
    );
    await call(s, 'PUT', '/bkt?lifecycle', { body: expire });
    await s.maintain();
    assert.equal(codeOf(await call(s, 'GET', '/bkt/up')), 'NoSuchKey');
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Enabled') });
    await call(s, 'PUT', '/bkt/k', { body: 'x' });
    const marker = (await call(s, 'DELETE', '/bkt/k')).header('x-amz-version-id');
    await assert.rejects(
      s.copyObject('bkt', 'k', 'bkt', 'c', objectMeta(), undefined, marker),
      /delete marker/,
    );
    await assert.rejects(s.copyObject('bkt', 'none', 'bkt', 'c', objectMeta()), /does not exist/);
  });

  it('checks lifecycle documents and logs the ones it cannot apply', async () => {
    const { store: s, inner, clock, logs } = features();
    await call(s, 'PUT', '/bkt');
    const bad = lifecycle(
      rule('<Status>Enabled</Status><Filter/><Expiration><Days>0</Days></Expiration>'),
    );
    const refused = await call(s, 'PUT', '/bkt?lifecycle', { body: bad });
    assert.equal(codeOf(refused), 'InvalidArgument');
    assert.match(refused.text, /&apos;Days&apos; for Expiration action must be a positive integer/);
    await inner.putObject(
      'bkt',
      configKey('lifecycle'),
      Buffer.from('<Broken/>'),
      objectMeta(),
      WriteCondition.always(),
    );
    clock.offset += 100 * DAY;
    await s.maintain();
    assert.deepEqual(logs, [
      'lifecycle: s3://bkt: MalformedXML (400): The XML you provided was not well-formed or did not validate against our published schema.',
    ]);
  });
});
