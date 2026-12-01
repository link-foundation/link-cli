// The documents and rules of the S3 features (issue #216, features-spec.md
// sections 2 and 4): tags, CORS, lifecycle and bucket policies, each refusal
// of a document and each decision on a request.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { actualHeaders, parseCors, preflight, wildcardMatch } from '../src/s3-cors.js';
import { Request } from '../src/s3-http.js';
import { applyLifecycle, parseLifecycle, selects } from '../src/s3-lifecycle.js';
import {
  authorize,
  checksOf,
  cidrContains,
  evaluate,
  globMatch,
  MAX_POLICY,
  parseCidr,
  parseIp,
  parsePolicy,
  resourceOf,
} from '../src/s3-policy.js';
import {
  decodeTags,
  encodeTags,
  parseTagHeader,
  parseTagXml,
  tagXml,
  validateTags,
} from '../src/s3-tags.js';
import { parse } from '../src/s3-xml.js';

const xml = (text) => parse(text);
const code = (code) => (error) => error.code === code;

describe('S3 tags', () => {
  it('validates, encodes and decodes tag sets', () => {
    assert.deepEqual(decodeTags(null), []);
    assert.deepEqual(decodeTags(''), []);
    assert.deepEqual(decodeTags('a=1&b=x%20y'), [
      ['a', '1'],
      ['b', 'x y'],
    ]);
    assert.equal(
      encodeTags([
        ['b', '2'],
        ['a', '1 2'],
      ]),
      'a=1+2&b=2',
    );
    assert.deepEqual(parseTagHeader('k=v'), [['k', 'v']]);
    assert.throws(() => validateTags([['k'.repeat(129), 'v']], 10), code('InvalidTag'));
    assert.throws(() => validateTags([['', 'v']], 10), code('InvalidTag'));
    assert.throws(() => validateTags([['k', 'v'.repeat(257)]], 10), code('InvalidTag'));
    assert.throws(
      () =>
        validateTags(
          [
            ['k', '1'],
            ['k', '2'],
          ],
          10,
        ),
      code('InvalidTag'),
    );
    assert.throws(
      () =>
        validateTags(
          [
            ['a', ''],
            ['b', ''],
          ],
          1,
        ),
      code('InvalidTag'),
    );
    const tags = parseTagXml(
      xml(
        '<Tagging><TagSet><Tag><Key>k</Key></Tag><Tag><Key>v</Key><Value>1</Value></Tag></TagSet></Tagging>',
      ),
      10,
    );
    assert.deepEqual(tags, [
      ['k', ''],
      ['v', '1'],
    ]);
    assert.match(tagXml(tags), /<TagSet><Tag><Key>k<\/Key><Value><\/Value><\/Tag>/);
    assert.match(tagXml([]), /<TagSet><\/TagSet>|<TagSet\/>/);
  });
});

const corsRule = (body) =>
  xml(`<CORSConfiguration><CORSRule>${body}</CORSRule></CORSConfiguration>`);

describe('S3 CORS rules', () => {
  it('matches one wildcard and refuses broken documents', () => {
    assert.ok(wildcardMatch('a*z', 'abcz'));
    assert.ok(!wildcardMatch('ab*bc', 'abc'));
    assert.ok(wildcardMatch('exact', 'exact'));
    assert.ok(!wildcardMatch('exact', 'other'));
    const malformedDocuments = [
      '<Other/>',
      '<CORSConfiguration/>',
      `<CORSConfiguration>${'<CORSRule><AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod></CORSRule>'.repeat(101)}</CORSConfiguration>`,
      '<CORSConfiguration><Rule/></CORSConfiguration>',
    ];
    for (const text of malformedDocuments)
      assert.throws(() => parseCors(xml(text)), code('MalformedXML'));
    for (const body of [
      '<AllowedOrigin>*</AllowedOrigin>',
      '<AllowedMethod>GET</AllowedMethod>',
      '<AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod><MaxAgeSeconds>soon</MaxAgeSeconds>',
    ]) {
      assert.throws(() => parseCors(corsRule(body)), code('MalformedXML'), body);
    }
    for (const body of [
      '<AllowedOrigin>*</AllowedOrigin><AllowedMethod>PATCH</AllowedMethod>',
      '<AllowedOrigin>*.*</AllowedOrigin><AllowedMethod>GET</AllowedMethod>',
      '<AllowedOrigin>*</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedHeader>a*b*</AllowedHeader>',
    ]) {
      assert.throws(() => parseCors(corsRule(body)), code('InvalidRequest'), body);
    }
  });

  it('answers preflights and actual requests', () => {
    const rules = parseCors(
      corsRule(
        '<AllowedOrigin>http://a</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedHeader>*</AllowedHeader>',
      ),
    );
    assert.deepEqual(preflight(rules, 'http://a', 'GET', ' , x-one '), [
      ['Access-Control-Allow-Origin', 'http://a'],
      ['Access-Control-Allow-Methods', 'GET'],
      ['Access-Control-Allow-Headers', 'x-one'],
      ['Access-Control-Allow-Credentials', 'true'],
      ['Vary', 'Origin, Access-Control-Request-Headers, Access-Control-Request-Method'],
    ]);
    assert.equal(preflight(rules, 'http://a', 'GET', null).length, 4);
    assert.throws(() => preflight(null, 'http://a', 'GET', null), code('AccessForbidden'));
    assert.throws(() => preflight(rules, 'http://b', 'GET', null), code('AccessForbidden'));
    assert.equal(actualHeaders(rules, 'http://a', 'GET').length, 4);
    assert.deepEqual(actualHeaders(rules, 'http://a', 'PUT'), []);
    assert.deepEqual(actualHeaders(rules, 'http://b', 'GET'), []);
  });
});

const lifecycle = (body) => xml(`<LifecycleConfiguration>${body}</LifecycleConfiguration>`);
const rule = (body) => lifecycle(`<Rule>${body}</Rule>`);
const ENABLED = '<Status>Enabled</Status><Filter/>';

describe('S3 lifecycle rules', () => {
  it('reads every element of a rule', () => {
    const [legacy, filtered, single] = parseLifecycle(
      lifecycle(
        '<Rule><ID>a</ID><Prefix> logs/ </Prefix><Status>Disabled</Status><Expiration><Days>3</Days></Expiration>' +
          '<Transition><Days>1</Days></Transition><Transition><Days>2</Days></Transition></Rule>' +
          '<Rule><Status>Enabled</Status><Filter><And><Prefix>p</Prefix><Tag><Key>k</Key></Tag><Tag><Key>j</Key><Value>v</Value></Tag></And></Filter>' +
          '<NoncurrentVersionExpiration><NoncurrentDays>2</NoncurrentDays></NoncurrentVersionExpiration></Rule>' +
          '<Rule><Status>Enabled</Status><Filter><ObjectSizeLessThan>9</ObjectSizeLessThan></Filter>' +
          '<Expiration><ExpiredObjectDeleteMarker>false</ExpiredObjectDeleteMarker></Expiration></Rule>',
      ),
    );
    assert.deepEqual(legacy, {
      id: 'a',
      enabled: false,
      filter: { prefix: ' logs/ ', tags: [], greater: null, less: null },
      expiration: { days: 3, date: null, marker: false },
      noncurrent: null,
      abort: null,
    });
    assert.deepEqual(filtered.filter, {
      prefix: 'p',
      tags: [
        ['k', ''],
        ['j', 'v'],
      ],
      greater: null,
      less: null,
    });
    assert.deepEqual(filtered.noncurrent, { days: 2, keep: 0 });
    assert.equal(filtered.id, null);
    assert.deepEqual(single.filter, { prefix: '', tags: [], greater: null, less: 9 });
    assert.deepEqual(single.expiration, { days: null, date: null, marker: false });
  });

  it('refuses broken documents', () => {
    const malformedDocuments = [
      xml('<Other/>'),
      lifecycle(''),
      lifecycle('<Other/>'),
      rule('<Status>Enabled</Status><Filter/><Unknown/>'),
      rule(
        '<Status>Enabled</Status><Filter/><Expiration><Days>1</Days></Expiration><Expiration><Days>1</Days></Expiration>',
      ),
      rule('<Status>On</Status><Filter/><Expiration><Days>1</Days></Expiration>'),
      rule('<Status>Enabled</Status><Filter/>'),
      rule('<Status>Enabled</Status><Expiration><Days>1</Days></Expiration>'),
      rule('<Status>Enabled</Status><Prefix/><Filter/><Expiration><Days>1</Days></Expiration>'),
      rule(
        '<Status>Enabled</Status><Filter><Prefix/><Tag><Key>k</Key></Tag></Filter><Expiration><Days>1</Days></Expiration>',
      ),
      rule(
        '<Status>Enabled</Status><Filter><Other/></Filter><Expiration><Days>1</Days></Expiration>',
      ),
      rule(
        '<Status>Enabled</Status><Filter><Tag><Value>v</Value></Tag></Filter><Expiration><Days>1</Days></Expiration>',
      ),
      rule(
        '<Status>Enabled</Status><Filter><Tag><Key>k</Key><Other/></Tag></Filter><Expiration><Days>1</Days></Expiration>',
      ),
      rule(
        '<Status>Enabled</Status><Filter><ObjectSizeGreaterThan>-1</ObjectSizeGreaterThan></Filter><Expiration><Days>1</Days></Expiration>',
      ),
      rule(`${ENABLED}<Expiration/>`),
      rule(`${ENABLED}<Expiration><Days>1</Days><Date>2000-01-01T00:00:00Z</Date></Expiration>`),
      rule(`${ENABLED}<Expiration><Date>someday</Date></Expiration>`),
      rule(
        `${ENABLED}<Expiration><ExpiredObjectDeleteMarker>yes</ExpiredObjectDeleteMarker></Expiration>`,
      ),
      rule(`${ENABLED}<Expiration><Days>one</Days></Expiration>`),
      rule(`${ENABLED}<NoncurrentVersionExpiration/>`),
      rule(`${ENABLED}<AbortIncompleteMultipartUpload/>`),
    ];
    for (const root of malformedDocuments) {
      assert.throws(() => parseLifecycle(root), code('MalformedXML'));
    }
    assert.throws(
      () => parseLifecycle(rule(`${ENABLED}<Expiration><Days>-2</Days></Expiration>`)),
      code('InvalidArgument'),
    );
    assert.throws(
      () =>
        parseLifecycle(
          lifecycle(`<Rule>${ENABLED}<Expiration><Days>1</Days></Expiration></Rule>`.repeat(1001)),
        ),
      code('MalformedXML'),
    );
  });

  it('selects versions by prefix, size and tags', () => {
    const filter = { prefix: 'p', tags: [['k', 'v']], greater: 1, less: 5 };
    const version = (key, size, tags) => ({ key, size, tags });
    assert.ok(selects(filter, version('p1', 3, [['k', 'v']])));
    assert.ok(!selects(filter, version('q1', 3, [['k', 'v']])));
    assert.ok(!selects(filter, version('p1', 1, [['k', 'v']])));
    assert.ok(!selects(filter, version('p1', 5, [['k', 'v']])));
    assert.ok(!selects(filter, version('p1', 3, [['k', 'w']])));
    assert.ok(!selects(filter, version('p1', 3, [['j', 'v']])));
  });

  it('applies only what is due', async () => {
    const deleted = [];
    const store = {
      listVersions: async () => [
        { key: 'a', versionId: '2', marker: false, modified: 90, tagging: null },
        { key: 'a', versionId: '1', marker: false, modified: 50, tagging: null },
        { key: 'm', versionId: '3', marker: true, modified: 90, tagging: null },
        { key: 'm', versionId: '0', marker: false, modified: 10, tagging: null },
      ],
      deleteObject: async (bucket, key, options) => deleted.push([key, options?.versionId]),
      listUploads: async () => [{ key: 'a', uploadId: 'u', initiated: 95 }],
      abortUpload: async () => assert.fail('the upload is not due'),
    };
    const rules = [
      {
        id: null,
        enabled: true,
        filter: { prefix: '', tags: [], greater: null, less: null },
        expiration: { days: 20, date: null, marker: true },
        noncurrent: { days: 5, keep: 0 },
        abort: 10,
      },
      {
        id: 'date',
        enabled: true,
        filter: { prefix: '', tags: [], greater: null, less: null },
        expiration: { days: null, date: 200, marker: false },
        noncurrent: null,
        abort: null,
      },
      {
        id: 'noncurrent',
        enabled: true,
        filter: { prefix: '', tags: [], greater: null, less: null },
        expiration: null,
        noncurrent: { days: 1000, keep: 0 },
        abort: null,
      },
    ];
    await applyLifecycle(store, 'b', rules, { now: 100, day: 1, log: () => {} });
    assert.deepEqual(deleted, [
      ['a', '1'],
      ['m', '0'],
    ]);
  });
});

const policy = (statement) => Buffer.from(JSON.stringify({ Statement: statement }));
const statement = (extra) => ({
  Effect: 'Allow',
  Principal: '*',
  Action: 's3:GetObject',
  Resource: 'arn:aws:s3:::b/*',
  ...extra,
});

describe('S3 bucket policies', () => {
  it('matches globs, addresses and blocks', () => {
    assert.ok(globMatch('a*c?e', 'abbbcde'));
    assert.ok(globMatch('*', ''));
    assert.ok(globMatch('a**', 'a'));
    assert.ok(!globMatch('a*x', 'abc'));
    assert.ok(!globMatch('abc', 'ab'));
    assert.ok(!globMatch('ab', 'abc'));
    assert.deepEqual(parseIp('1.2.3.4'), { bits: 0x01020304n, width: 32 });
    assert.deepEqual(parseIp('::ffff:1.2.3.4'), { bits: 0x01020304n, width: 32 });
    assert.deepEqual(parseIp('::ffff:102:304'), { bits: 0x01020304n, width: 32 });
    assert.deepEqual(parseIp('fe80::1%eth0'), { bits: (0xfe80n << 112n) | 1n, width: 128 });
    assert.deepEqual(parseIp('::'), { bits: 0n, width: 128 });
    assert.deepEqual(parseIp('1:2:3:4:5:6:7:8'), {
      bits: 0x00010002000300040005000600070008n,
      width: 128,
    });
    assert.equal(parseIp('300.1.1.1'), null);
    assert.equal(parseIp('nope'), null);
    assert.deepEqual(parseCidr('10.0.0.0/8'), { bits: 0x0a000000n, width: 32, length: 8 });
    assert.deepEqual(parseCidr('::1'), { bits: 1n, width: 128, length: 128 });
    assert.equal(parseCidr('10.0.0.0/33'), null);
    assert.equal(parseCidr('10.0.0.0/x'), null);
    assert.equal(parseCidr('10.0.0.0/'), null);
    assert.equal(parseCidr('ten/8'), null);
    const block = parseCidr('10.0.0.0/8');
    assert.ok(cidrContains(block, '10.9.8.7'));
    assert.ok(cidrContains(block, '::ffff:10.1.1.1'));
    assert.ok(!cidrContains(block, '11.0.0.1'));
    assert.ok(!cidrContains(block, '::1'));
    assert.ok(!cidrContains(block, 'nope'));
  });

  it('refuses broken documents', () => {
    const refused = [
      Buffer.alloc(MAX_POLICY + 1, 32),
      Buffer.from('{'),
      Buffer.from([0xff]),
      Buffer.from('[]'),
      Buffer.from('null'),
      Buffer.from('{"Statement":[],"Other":1}'),
      Buffer.from('{"Version":"2012-10-17"}'),
      policy(['text']),
      policy([statement({ Other: 1 })]),
      policy([statement({ Effect: 'Maybe' })]),
      policy([{ Effect: 'Allow', Action: 's3:*', Resource: 'arn:aws:s3:::b' }]),
      policy([statement({ NotAction: 's3:PutObject' })]),
      policy([{ Effect: 'Allow', Principal: '*', Action: 's3:*' }]),
      policy([statement({ Principal: 'someone' })]),
      policy([statement({ Principal: { AWS: 'x', Service: 'y' } })]),
      policy([statement({ Principal: { AWS: [] } })]),
      policy([statement({ Principal: ['*'] })]),
      policy([statement({ Action: [1] })]),
      policy([statement({ Action: 'iam:PassRole' })]),
      policy([statement({ Resource: 'b/*' })]),
      policy([statement({ Resource: 'arn:aws:s3:::other/*' })]),
      policy([statement({ Resource: 'arn:aws:s3:::other' })]),
      policy([statement({ Condition: [] })]),
      policy([statement({ Condition: { NumericEquals: {} } })]),
      policy([statement({ Condition: { StringEquals: 'x' } })]),
      policy([statement({ Condition: { StringEquals: { 'aws:Referer': 'x' } } })]),
      policy([statement({ Condition: { StringEquals: { 'aws:username': [null] } } })]),
      policy([statement({ Condition: { IpAddress: { 'aws:SourceIp': 'ten' } } })]),
    ];
    for (const bytes of refused) {
      assert.throws(() => parsePolicy(bytes, 'b'), code('MalformedPolicy'), bytes.toString());
    }
    const [single] = parsePolicy(
      Buffer.from(
        JSON.stringify({
          Version: '2012-10-17',
          Id: 'x',
          Statement: statement({
            Sid: 's',
            Action: '*',
            NotResource: ['arn:aws:s3:::b*'],
            Resource: undefined,
            Condition: {
              Bool: { 'aws:SecureTransport': true },
              NotIpAddress: { 'aws:SourceIp': ['10.0.0.0/8', '::1'] },
              StringNotEquals: { 'aws:username': 'blocked' },
              StringNotLike: { 's3:prefix': ['secret*'] },
              StringEquals: { 'aws:username': 7 },
            },
          }),
        }),
      ),
      'b',
    );
    assert.equal(single.notResource, true);
    assert.deepEqual(single.actions, ['*']);
    assert.equal(single.conditions.length, 5);
  });

  it('decides a request by its statements', () => {
    const context = (extra = {}) => ({
      anonymous: false,
      accessKey: 'alice',
      sourceIp: '10.1.2.3',
      secure: true,
      ...extra,
    });
    const check = { action: 's3:GetObject', resource: 'arn:aws:s3:::b/k', prefix: null };
    const statements = parsePolicy(
      policy([
        statement({ Principal: { AWS: ['arn:aws:iam::1:user/alice', 'bob'] } }),
        statement({
          Effect: 'Deny',
          Principal: '*',
          Condition: { NotIpAddress: { 'aws:SourceIp': '10.0.0.0/8' } },
        }),
        statement({
          Effect: 'Deny',
          Action: 's3:ListBucket',
          Resource: 'arn:aws:s3:::b',
          Condition: { StringNotLike: { 's3:prefix': 'public/*' } },
        }),
        statement({
          Effect: 'Deny',
          Condition: { StringEquals: { 'aws:username': 'carol' } },
        }),
      ]),
      'b',
    );
    assert.equal(evaluate(statements, check, context()), 'allow');
    assert.equal(evaluate(statements, check, context({ accessKey: 'bob' })), 'allow');
    assert.equal(evaluate(statements, check, context({ accessKey: 'dave' })), null);
    assert.equal(evaluate(statements, check, context({ anonymous: true, accessKey: null })), null);
    assert.equal(evaluate(statements, check, context({ accessKey: null })), null);
    assert.equal(evaluate(statements, check, context({ sourceIp: '192.168.0.1' })), 'deny');
    assert.equal(evaluate(statements, check, context({ accessKey: 'carol' })), 'deny');
    const list = { action: 's3:ListBucket', resource: 'arn:aws:s3:::b' };
    assert.equal(evaluate(statements, { ...list, prefix: 'public/a' }, context()), null);
    assert.equal(evaluate(statements, { ...list, prefix: 'private/' }, context()), 'deny');
    assert.equal(evaluate(statements, { ...list, prefix: null }, context()), 'deny');
    assert.equal(evaluate(statements, { ...check, action: 's3:PutObject' }, context()), null);
    assert.doesNotThrow(() => authorize(null, check, context()));
    assert.throws(() => authorize(null, check, context({ anonymous: true })), code('AccessDenied'));
    assert.throws(
      () => authorize(statements, check, context({ accessKey: 'carol' })),
      code('AccessDenied'),
    );
    const open = parsePolicy(policy([statement()]), 'b');
    assert.doesNotThrow(() =>
      authorize(open, check, context({ anonymous: true, accessKey: null })),
    );
  });

  it('names the action and resource of every request', () => {
    const actionOf = (method, query, key = 'k', source = null) => {
      const request = new Request({
        method,
        rawPath: '/b',
        rawQuery: query,
        headers: [],
        body: Buffer.alloc(0),
      });
      return checksOf(request, 'b', key, source).map(({ action }) => action);
    };
    const bucket = (method, query) => actionOf(method, query, '')[0] ?? null;
    assert.equal(bucket('GET', 'versioning'), 's3:GetBucketVersioning');
    assert.equal(bucket('PUT', 'cors'), 's3:PutBucketCORS');
    assert.equal(bucket('DELETE', 'lifecycle'), 's3:PutLifecycleConfiguration');
    assert.equal(bucket('GET', 'acl'), 's3:GetBucketAcl');
    assert.equal(bucket('PUT', ''), 's3:CreateBucket');
    assert.equal(bucket('DELETE', ''), 's3:DeleteBucket');
    assert.equal(bucket('HEAD', ''), 's3:ListBucket');
    assert.equal(bucket('POST', 'delete'), null);
    assert.equal(bucket('PUT', 'unknown'), null);
    assert.equal(bucket('GET', 'versions'), 's3:ListBucketVersions');
    assert.equal(bucket('GET', 'uploads'), 's3:ListBucketMultipartUploads');
    assert.equal(bucket('GET', 'location'), 's3:GetBucketLocation');
    assert.equal(bucket('GET', 'list-type=2'), 's3:ListBucket');
    const request = new Request({
      method: 'GET',
      rawPath: '/b',
      rawQuery: 'prefix=p',
      headers: [],
      body: Buffer.alloc(0),
    });
    assert.deepEqual(checksOf(request, 'b', ''), [
      { bucket: 'b', action: 's3:ListBucket', resource: 'arn:aws:s3:::b', prefix: 'p' },
    ]);
    assert.deepEqual(actionOf('GET', 'uploadId=u'), ['s3:ListMultipartUploadParts']);
    assert.deepEqual(actionOf('DELETE', 'uploadId=u'), ['s3:AbortMultipartUpload']);
    assert.deepEqual(actionOf('PUT', 'uploadId=u'), ['s3:PutObject']);
    assert.deepEqual(actionOf('GET', 'tagging'), ['s3:GetObjectTagging']);
    assert.deepEqual(actionOf('PUT', 'tagging&versionId=v'), ['s3:PutObjectVersionTagging']);
    assert.deepEqual(actionOf('DELETE', 'tagging'), ['s3:DeleteObjectTagging']);
    assert.deepEqual(actionOf('POST', 'tagging'), ['s3:GetObjectTagging']);
    assert.deepEqual(actionOf('PUT', 'acl'), ['s3:PutObjectAcl']);
    assert.deepEqual(actionOf('PUT', 'acl&versionId=v'), ['s3:PutObjectVersionAcl']);
    assert.deepEqual(actionOf('GET', 'acl'), ['s3:GetObjectAcl']);
    assert.deepEqual(actionOf('GET', 'acl&versionId=v'), ['s3:GetObjectVersionAcl']);
    assert.deepEqual(actionOf('HEAD', ''), ['s3:GetObject']);
    assert.deepEqual(actionOf('GET', 'versionId=v'), ['s3:GetObjectVersion']);
    assert.deepEqual(actionOf('DELETE', ''), ['s3:DeleteObject']);
    assert.deepEqual(actionOf('DELETE', 'versionId=v'), ['s3:DeleteObjectVersion']);
    assert.deepEqual(actionOf('PUT', '', 'k', ['src', 'from']), ['s3:PutObject', 's3:GetObject']);
    assert.equal(resourceOf('b'), 'arn:aws:s3:::b');
    assert.equal(resourceOf('b', 'k/1'), 'arn:aws:s3:::b/k/1');
  });
});
