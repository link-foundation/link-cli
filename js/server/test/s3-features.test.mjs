// The S3 features over the REST API without a network (issue #216,
// features-spec.md sections 2 and 4): versioning and delete markers, tags,
// the bucket configurations and ACLs and bucket policies.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { configKey, FeatureObjectStore } from '../src/s3-feature.js';
import { objectMeta, S3Error, WriteCondition } from '../src/s3-store.js';
import {
  ANONYMOUS,
  call,
  codeOf,
  delegate,
  features,
  tagging,
  user,
  versioning,
  versionsOf,
} from './helpers/s3-feature-harness.mjs';

describe('S3 versioning', () => {
  it('keeps versions, the null version and delete markers', async () => {
    const { store: s, inner } = features();
    await call(s, 'PUT', '/bkt');
    const empty = await call(s, 'GET', '/bkt?versioning');
    assert.equal(empty.status, 200);
    assert.doesNotMatch(empty.text, /Status/);
    assert.equal(
      (await call(s, 'PUT', '/bkt/k', { body: 'zero' })).header('x-amz-version-id'),
      null,
    );

    const mfa = await call(s, 'PUT', '/bkt?versioning', {
      body: versioning('Enabled', '<MfaDelete>Enabled</MfaDelete>'),
    });
    assert.equal(codeOf(mfa), 'InvalidArgument');
    assert.equal(
      codeOf(await call(s, 'PUT', '/bkt?versioning', { body: versioning('On') })),
      'MalformedXML',
    );
    assert.equal(
      codeOf(await call(s, 'PUT', '/bkt?versioning', { body: '<Other/>' })),
      'MalformedXML',
    );
    assert.equal(
      codeOf(await call(s, 'PUT', '/bkt?versioning', { body: '<Versioning' })),
      'MalformedXML',
    );
    const statusless = '<VersioningConfiguration/>';
    assert.equal(
      codeOf(await call(s, 'PUT', '/bkt?versioning', { body: statusless })),
      'MalformedXML',
    );
    const enabled = versioning('Enabled', '<MfaDelete>Disabled</MfaDelete>');
    assert.equal((await call(s, 'PUT', '/bkt?versioning', { body: enabled })).status, 200);
    assert.match((await call(s, 'GET', '/bkt?versioning')).text, /<Status>Enabled<\/Status>/);
    assert.equal((await call(s, 'DELETE', '/bkt?versioning')).status, 405);

    // The object from before versioning is the null version.
    const before = await call(s, 'GET', '/bkt/k');
    assert.equal(before.header('x-amz-version-id'), 'null');
    assert.equal((await call(s, 'GET', '/bkt/k?versionId=null')).text, 'zero');

    const one = (await call(s, 'PUT', '/bkt/k', { body: 'one' })).header('x-amz-version-id');
    const two = (await call(s, 'PUT', '/bkt/k', { body: 'two' })).header('x-amz-version-id');
    assert.match(one, /^[0-9a-f]{32}$/);
    assert.ok(two > one);
    const latest = await call(s, 'GET', '/bkt/k');
    assert.equal(latest.text, 'two');
    assert.equal(latest.header('x-amz-version-id'), two);
    assert.equal((await call(s, 'GET', `/bkt/k?versionId=${one}`)).text, 'one');
    assert.equal((await call(s, 'GET', '/bkt/k?versionId=null')).text, 'zero');
    assert.equal(
      (await call(s, 'HEAD', `/bkt/k?versionId=${one}`)).header('x-amz-version-id'),
      one,
    );
    assert.equal(codeOf(await call(s, 'GET', '/bkt/k?versionId=0123')), 'NoSuchVersion');
    assert.deepEqual(versionsOf((await call(s, 'GET', '/bkt?versions')).text), [
      ['Version', 'k', two, true],
      ['Version', 'k', one, false],
      ['Version', 'k', 'null', false],
    ]);

    // A delete without a version id adds a marker.
    const removed = await call(s, 'DELETE', '/bkt/k');
    assert.equal(removed.status, 204);
    assert.equal(removed.header('x-amz-delete-marker'), 'true');
    const marker = removed.header('x-amz-version-id');
    const gone = await call(s, 'GET', '/bkt/k');
    assert.equal(gone.status, 404);
    assert.equal(gone.header('x-amz-delete-marker'), 'true');
    assert.equal(gone.header('x-amz-version-id'), marker);
    const markerGet = await call(s, 'GET', `/bkt/k?versionId=${marker}`);
    assert.equal(markerGet.status, 405);
    assert.equal(markerGet.header('x-amz-delete-marker'), 'true');
    const fromMarker = await call(s, 'PUT', '/bkt/c', {
      headers: [['x-amz-copy-source', `/bkt/k?versionId=${marker}`]],
    });
    assert.equal(codeOf(fromMarker), 'InvalidRequest');
    assert.equal(
      codeOf(await call(s, 'PUT', '/bkt/c', { headers: [['x-amz-copy-source', '/bkt/none']] })),
      'NoSuchKey',
    );
    const copied = await call(s, 'PUT', '/bkt/c', {
      headers: [['x-amz-copy-source', `/bkt/k?versionId=${one}`]],
    });
    assert.equal(copied.status, 200);
    assert.equal(copied.header('x-amz-copy-source-version-id'), one);
    assert.match(copied.header('x-amz-version-id'), /^[0-9a-f]{32}$/);
    assert.equal((await call(s, 'GET', '/bkt/c')).text, 'one');
    assert.equal(
      versionsOf((await call(s, 'GET', '/bkt?versions&prefix=k')).text)[0][0],
      'DeleteMarker',
    );

    // Deleting versions by id: the next one becomes the object.
    const unmarked = await call(s, 'DELETE', `/bkt/k?versionId=${marker}`);
    assert.equal(unmarked.header('x-amz-delete-marker'), 'true');
    assert.equal((await call(s, 'GET', '/bkt/k')).text, 'two');
    assert.equal(
      (await call(s, 'DELETE', `/bkt/k?versionId=${two}`)).header('x-amz-delete-marker'),
      null,
    );
    assert.equal((await call(s, 'GET', '/bkt/k')).text, 'one');
    assert.equal((await call(s, 'DELETE', '/bkt/k?versionId=nothing')).status, 204);
    assert.equal(codeOf(await call(s, 'DELETE', '/none/k?versionId=nothing')), 'NoSuchBucket');
    await call(s, 'DELETE', `/bkt/k?versionId=${one}`);
    assert.equal((await call(s, 'GET', '/bkt/k')).text, 'zero');
    await call(s, 'DELETE', '/bkt/k?versionId=null');
    const none = await call(s, 'GET', '/bkt/k');
    assert.equal(codeOf(none), 'NoSuchKey');
    assert.equal(none.header('x-amz-delete-marker'), null);
    assert.deepEqual(versionsOf((await call(s, 'GET', '/bkt?versions&prefix=k')).text), []);

    // A version kept only at the key itself is still found by id.
    const kept = (await call(s, 'PUT', '/bkt/only', { body: 'kept' })).header('x-amz-version-id');
    await inner.deleteObject('bkt', `.clink/versions/only/${kept}`);
    assert.equal((await call(s, 'GET', `/bkt/only?versionId=${kept}`)).text, 'kept');
    assert.equal(codeOf(await call(s, 'GET', '/bkt/only?versionId=null')), 'NoSuchVersion');
    assert.equal(codeOf(await call(s, 'GET', '/bkt/missing?versionId=null')), 'NoSuchVersion');
  });

  it('removes the object when a delete marker becomes the latest', async () => {
    const { store: s, inner } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Enabled') });
    await call(s, 'PUT', '/bkt/k', { body: 'one' });
    await call(s, 'DELETE', '/bkt/k');
    const two = (await call(s, 'PUT', '/bkt/k', { body: 'two' })).header('x-amz-version-id');
    await call(s, 'DELETE', `/bkt/k?versionId=${two}`);
    assert.equal(codeOf(await call(s, 'GET', '/bkt/k')), 'NoSuchKey');

    // The latest version at the key alone, the next kept hidden.
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Suspended') });
    await call(s, 'PUT', '/bkt/p', { body: 'plain' });
    const meta = objectMeta({ user: [['clink-version-id', 'f'.repeat(32)]] });
    await inner.putObject(
      'bkt',
      `.clink/versions/p/${'f'.repeat(32)}`,
      Buffer.from('future'),
      meta,
      WriteCondition.always(),
    );
    await inner.putObject(
      'bkt',
      'u',
      Buffer.from('unversioned'),
      objectMeta(),
      WriteCondition.always(),
    );
    await inner.putObject(
      'bkt',
      `.clink/versions/u/${'e'.repeat(32)}`,
      Buffer.from('later'),
      objectMeta(),
      WriteCondition.always(),
    );
    assert.equal((await call(s, 'DELETE', `/bkt/u?versionId=${'e'.repeat(32)}`)).status, 204);
    assert.equal((await call(s, 'GET', '/bkt/u')).text, 'unversioned');
    assert.equal((await call(s, 'DELETE', `/bkt/p?versionId=${'f'.repeat(32)}`)).status, 204);
    assert.equal((await call(s, 'GET', '/bkt/p')).text, 'plain');
  });

  it('writes null versions while suspended and versions uploads', async () => {
    const { store: s } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt/old', { body: 'old' });
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Suspended') });
    assert.match((await call(s, 'GET', '/bkt?versioning')).text, /Suspended/);
    const put = await call(s, 'PUT', '/bkt/s', { body: 'suspended' });
    assert.equal(put.header('x-amz-version-id'), 'null');
    const removed = await call(s, 'DELETE', '/bkt/s');
    assert.equal(removed.header('x-amz-version-id'), 'null');
    assert.equal(removed.header('x-amz-delete-marker'), 'true');
    assert.equal((await call(s, 'DELETE', '/bkt/never')).header('x-amz-delete-marker'), 'true');
    const conditional = await call(s, 'PUT', '/bkt/old', {
      body: 'x',
      headers: [['if-none-match', '*']],
    });
    assert.equal(conditional.status, 412);

    for (const status of ['Suspended', 'Enabled']) {
      await call(s, 'PUT', '/bkt?versioning', { body: versioning(status) });
      const started = await call(s, 'POST', '/bkt/big?uploads');
      const id = /<UploadId>([^<]*)</.exec(started.text)[1];
      const etag = (
        await call(s, 'PUT', `/bkt/big?partNumber=1&uploadId=${id}`, { body: 'abcd' })
      ).header('etag');
      const body = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${etag}</ETag></Part></CompleteMultipartUpload>`;
      const done = await call(s, 'POST', `/bkt/big?uploadId=${id}`, { body });
      assert.equal(done.status, 200);
      const versionId = done.header('x-amz-version-id');
      assert.equal(
        status === 'Enabled' ? versionId.length : versionId,
        status === 'Enabled' ? 32 : 'null',
      );
      assert.equal((await call(s, 'GET', '/bkt/big')).text, 'abcd');
    }
    const parts = await call(s, 'POST', '/bkt/part?uploads', {
      headers: [['x-amz-meta-clink-key', 'x']],
    });
    const id = /<UploadId>([^<]*)</.exec(parts.text)[1];
    await call(s, 'PUT', `/bkt/part?partNumber=1&uploadId=${id}`, { body: 'abcd' });
    assert.match((await call(s, 'GET', `/bkt/part?uploadId=${id}`)).text, /<PartNumber>1</);
    assert.equal(
      (
        await call(s, 'PUT', `/bkt/part?partNumber=2&uploadId=${id}`, {
          headers: [['x-amz-copy-source', '/bkt/big']],
        })
      ).status,
      200,
    );
    assert.equal((await s.readPart('bkt', 'part', id, 1)).toString(), 'abcd');
    assert.equal(s.minPartSize(), 3);
  });

  it('lists versions by page, by prefix and as the hidden objects are', async () => {
    const { store: s } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Enabled') });
    for (const key of ['a/1', 'a/2', 'b', 'c d']) {
      await call(s, 'PUT', `/bkt/${key}`, { body: 'one' });
      await call(s, 'PUT', `/bkt/${key}`, { body: 'two' });
    }
    const all = versionsOf((await call(s, 'GET', '/bkt?versions')).text);
    assert.equal(all.length, 8);
    const first = await call(s, 'GET', '/bkt?versions&max-keys=3');
    assert.match(first.text, /<IsTruncated>true</);
    const [, , markerId] = versionsOf(first.text)[2];
    assert.match(
      first.text,
      new RegExp(`<NextKeyMarker>a/2</NextKeyMarker><NextVersionIdMarker>${markerId}<`),
    );
    const rest = await call(s, 'GET', `/bkt?versions&key-marker=a/2&version-id-marker=${markerId}`);
    assert.deepEqual(versionsOf(rest.text), all.slice(3));
    const after = await call(s, 'GET', '/bkt?versions&key-marker=a/3');
    assert.deepEqual(versionsOf(after.text), all.slice(4));
    assert.deepEqual(versionsOf((await call(s, 'GET', '/bkt?versions&key-marker=z')).text), []);
    const rolled = await call(s, 'GET', '/bkt?versions&delimiter=/&max-keys=1');
    assert.match(rolled.text, /<CommonPrefixes><Prefix>a\/<\/Prefix><\/CommonPrefixes>/);
    assert.match(
      rolled.text,
      /<NextKeyMarker>a\/<\/NextKeyMarker><IsTruncated>|<IsTruncated>true<\/IsTruncated><NextKeyMarker>a\/</,
    );
    assert.doesNotMatch(rolled.text, /NextVersionIdMarker/);
    const next = await call(s, 'GET', '/bkt?versions&delimiter=/&key-marker=a/');
    assert.deepEqual(
      versionsOf(next.text).map(([, key]) => key),
      ['b', 'b', 'c d', 'c d'],
    );
    const encoded = await call(s, 'GET', '/bkt?versions&encoding-type=url&prefix=c');
    assert.match(encoded.text, /<Key>c%20d<\/Key>/);
    assert.match(encoded.text, /<EncodingType>url</);
    const hidden = await call(s, 'GET', '/bkt?versions&prefix=.clink/');
    assert.match(hidden.text, /\.clink\/versions\/a%2F1\//);
    assert.match(hidden.text, /\.clink\/config\/versioning/);
  });

  it('lists escaped keys, tied stamps and listings without metadata', async () => {
    const { store: s, inner } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Enabled') });
    await call(s, 'PUT', '/bkt/p%25c', { body: 'percent' });
    const stamp = '0'.repeat(15) + '1';
    for (const tail of ['a', 'b']) {
      const meta = objectMeta({ user: [['clink-version-id', stamp + tail.repeat(16)]] });
      await inner.putObject(
        'bkt',
        `.clink/versions/tie/${stamp}${tail.repeat(16)}`,
        Buffer.from(tail),
        meta,
        WriteCondition.always(),
      );
    }
    const bare = delegate(inner);
    bare.listObjects = async (bucket, prefix) =>
      (await inner.listObjects(bucket, prefix)).map(({ meta: _meta, ...info }) => info);
    const listed = await new FeatureObjectStore(bare).listVersions('bkt', '');
    assert.deepEqual(
      listed.map(({ key, versionId }) => [key, versionId.slice(16)]),
      [
        ['p%c', listed[0].versionId.slice(16)],
        ['tie', 'b'.repeat(16)],
        ['tie', 'a'.repeat(16)],
      ],
    );
    assert.equal(listed[0].size, 7);
    assert.deepEqual(
      versionsOf((await call(s, 'GET', '/bkt?versions&prefix=p')).text).map(([, key]) => key),
      ['p%c'],
    );
  });

  it('deletes buckets that hold only their configurations', async () => {
    const { store: s } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt?tagging', { body: tagging(['team', 'x']) });
    assert.equal((await call(s, 'DELETE', '/bkt')).status, 204);
    assert.equal((await call(s, 'HEAD', '/bkt')).status, 404);
    await call(s, 'PUT', '/bkt');
    assert.equal((await call(s, 'GET', '/bkt?tagging')).status, 404);
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Enabled') });
    await call(s, 'PUT', '/bkt/k', { body: 'one' });
    await call(s, 'DELETE', '/bkt/k');
    assert.equal(codeOf(await call(s, 'DELETE', '/bkt')), 'BucketNotEmpty');
    await call(s, 'PUT', '/upl');
    await call(s, 'POST', '/upl/k?uploads');
    assert.equal(codeOf(await call(s, 'DELETE', '/upl')), 'BucketNotEmpty');
  });

  it('deletes many keys with markers, and as a replicated request', async () => {
    const { store: s, inner } = features();
    const admin = user('admin');
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Enabled') });
    await call(s, 'PUT', '/bkt/k', { body: 'one' });
    const many = '<Delete><Object><Key>k</Key></Object></Delete>';
    const marked = await call(s, 'POST', '/bkt?delete', { body: many, context: admin });
    assert.match(
      marked.text,
      /<Deleted><Key>k<\/Key><DeleteMarker>true<\/DeleteMarker><DeleteMarkerVersionId>[0-9a-f]{32}<\/DeleteMarkerVersionId><\/Deleted>/,
    );
    // A replicated request reaches the store below the features as it is.
    const replicated = [['x-clink-replicated', '1']];
    await call(s, 'PUT', '/bkt/.clink/x', { body: 'hidden', headers: replicated, context: admin });
    const plain = await call(s, 'POST', '/bkt?delete', {
      body: many,
      headers: replicated,
      context: admin,
    });
    assert.match(plain.text, /<Deleted><Key>k<\/Key><\/Deleted>/);
    // A listing shows the reserved keys only under their own prefix.
    assert.doesNotMatch((await call(s, 'GET', '/bkt?list-type=2')).text, /\.clink\/x/);
    assert.match(
      (await call(s, 'GET', '/bkt?list-type=2&prefix=.clink%2Fx')).text,
      /<Key>\.clink\/x<\/Key>/,
    );
    assert.equal((await inner.headObject('bkt', '.clink/x')).size, 6);
  });

  it('refuses reserved metadata and passes failures of the store on', async () => {
    const { store: s, inner } = features();
    await call(s, 'PUT', '/bkt');
    const put = await call(s, 'PUT', '/bkt/k', {
      body: 'x',
      headers: [
        ['x-amz-meta-clink-version-id', 'forged'],
        ['x-amz-meta-note', 'kept'],
      ],
    });
    assert.equal(put.status, 200);
    const got = await call(s, 'GET', '/bkt/k');
    assert.equal(got.header('x-amz-meta-clink-version-id'), null);
    assert.equal(got.header('x-amz-meta-note'), 'kept');
    assert.equal(codeOf(await call(s, 'PUT', '/bkt/.clink/x', { body: 'x' })), 'InvalidArgument');
    assert.equal(s.raw(), inner);
    const view = { headObject: () => 'view' };
    assert.equal(new FeatureObjectStore({ forReplicated: () => view }).raw(), view);

    const broken = delegate(inner);
    const fail = () => Promise.reject(new S3Error('InternalError', 500, 'disk'));
    broken.readObject = fail;
    broken.headObject = fail;
    broken.headBucket = () => Promise.resolve();
    const failing = new FeatureObjectStore(broken);
    await assert.rejects(failing.versioning('b'), /disk/);
    await assert.rejects(failing.headObject('bkt', 'k'), /disk/);
    broken.readObject = (bucket, key) =>
      key.startsWith('.clink/') ? Promise.reject(S3Error.noSuchKey()) : fail();
    await assert.rejects(failing.headObject('bkt', 'k', { versionId: 'v' }), /disk/);
    broken.readObject = (bucket, key) =>
      key === configKey('versioning')
        ? Promise.resolve([{}, Buffer.from('<Status>Enabled</Status>')])
        : fail();
    await assert.rejects(failing.putObject('bkt', 'k', Buffer.from('x'), objectMeta()), /disk/);
    broken.readObject = (bucket, key) =>
      key.startsWith('.clink/') ? Promise.reject(S3Error.noSuchKey()) : fail();
    broken.headObject = (bucket, key) =>
      key === 'k' ? Promise.reject(S3Error.noSuchKey()) : fail();
    await assert.rejects(failing.headObject('bkt', 'k', { versionId: 'v' }), /disk/);
  });
});

describe('S3 tags and ACLs', () => {
  it('keeps object tags from headers and from ?tagging', async () => {
    const { store: s } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt/t', { body: 'x', headers: [['x-amz-tagging', 'b=2&a=1']] });
    assert.equal((await call(s, 'HEAD', '/bkt/t')).header('x-amz-tagging-count'), '2');
    const got = await call(s, 'GET', '/bkt/t?tagging');
    assert.match(got.text, /<Tag><Key>a<\/Key><Value>1<\/Value><\/Tag><Tag><Key>b<\/Key>/);
    assert.equal(got.header('x-amz-version-id'), null);
    assert.equal(
      (await call(s, 'PUT', '/bkt/t?tagging', { body: tagging(['only', 'one']) })).status,
      200,
    );
    assert.match((await call(s, 'GET', '/bkt/t?tagging')).text, /<Key>only<\/Key>/);
    assert.equal((await call(s, 'DELETE', '/bkt/t?tagging')).status, 204);
    assert.match((await call(s, 'GET', '/bkt/t?tagging')).text, /<TagSet\/>|<TagSet><\/TagSet>/);
    assert.equal((await call(s, 'POST', '/bkt/t?tagging')).status, 405);
    assert.equal(codeOf(await call(s, 'GET', '/bkt/none?tagging')), 'NoSuchKey');

    const many = Array.from({ length: 11 }, (_, at) => `k${at}=v`).join('&');
    for (const header of [many, 'a=1&a=2', '=v', `k=${'v'.repeat(257)}`]) {
      const refused = await call(s, 'PUT', '/bkt/x', {
        body: 'x',
        headers: [['x-amz-tagging', header]],
      });
      assert.equal(codeOf(refused), 'InvalidTag', header);
    }
    for (const body of [
      '<Tagging/>',
      '<Other><TagSet/></Other>',
      '<Tagging><TagSet><Tag><Value>v</Value></Tag></TagSet></Tagging>',
      '<Tagging><TagSet><Other><Key>k</Key></Other></TagSet></Tagging>',
    ]) {
      assert.equal(codeOf(await call(s, 'PUT', '/bkt/t?tagging', { body })), 'MalformedXML', body);
    }
    const copied = await call(s, 'PUT', '/bkt/copy', {
      headers: [
        ['x-amz-copy-source', '/bkt/t'],
        ['x-amz-tagging-directive', 'REPLACE'],
        ['x-amz-tagging', 'new=1'],
      ],
    });
    assert.equal(copied.status, 200);
    assert.match((await call(s, 'GET', '/bkt/copy?tagging')).text, /<Key>new<\/Key>/);
  });

  it('tags each version on its own', async () => {
    const { store: s } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt?versioning', { body: versioning('Enabled') });
    const one = (
      await call(s, 'PUT', '/bkt/k', { body: 'one', headers: [['x-amz-tagging', 'v=1']] })
    ).header('x-amz-version-id');
    const two = (await call(s, 'PUT', '/bkt/k', { body: 'two' })).header('x-amz-version-id');
    const old = await call(s, 'PUT', `/bkt/k?tagging&versionId=${one}`, {
      body: tagging(['v', 'one']),
    });
    assert.equal(old.header('x-amz-version-id'), one);
    assert.match((await call(s, 'GET', `/bkt/k?tagging&versionId=${one}`)).text, /<Value>one</);
    assert.doesNotMatch((await call(s, 'GET', '/bkt/k?tagging')).text, /<Tag>/);
    await call(s, 'PUT', '/bkt/k?tagging', { body: tagging(['v', 'two']) });
    const current = await call(s, 'GET', '/bkt/k?tagging');
    assert.equal(current.header('x-amz-version-id'), two);
    assert.match(current.text, /<Value>two</);
    assert.match((await call(s, 'GET', `/bkt/k?tagging&versionId=${two}`)).text, /<Value>two</);
    const removed = await call(s, 'DELETE', `/bkt/k?tagging&versionId=${one}`);
    assert.equal(removed.header('x-amz-version-id'), one);
  });

  it('answers canned ACLs of buckets and objects', async () => {
    const { store: s } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt/k', { body: 'x' });
    for (const target of ['/bkt?acl', '/bkt/k?acl']) {
      const got = await call(s, 'GET', target);
      assert.match(got.text, /<Permission>FULL_CONTROL<\/Permission>/);
      assert.match(got.text, /xsi:type="CanonicalUser"/);
      assert.equal((await call(s, 'PUT', target)).status, 200);
      assert.equal(
        (await call(s, 'PUT', target, { headers: [['x-amz-acl', 'private']] })).status,
        200,
      );
      for (const refused of [
        { headers: [['x-amz-acl', 'public-read']] },
        { headers: [['x-amz-grant-read', 'id=x']] },
        { body: '<AccessControlPolicy/>' },
      ]) {
        assert.equal(
          codeOf(await call(s, 'PUT', target, refused)),
          'AccessControlListNotSupported',
        );
      }
      assert.equal((await call(s, 'DELETE', target)).status, 405);
    }
    assert.equal(codeOf(await call(s, 'GET', '/bkt/none?acl')), 'NoSuchKey');
    assert.equal(codeOf(await call(s, 'GET', '/none?acl')), 'NoSuchBucket');
  });

  it('keeps bucket configurations and tells which one is missing', async () => {
    const { store: s } = features();
    await call(s, 'PUT', '/bkt');
    const missing = {
      policy: 'NoSuchBucketPolicy',
      cors: 'NoSuchCORSConfiguration',
      lifecycle: 'NoSuchLifecycleConfiguration',
      tagging: 'NoSuchTagSet',
    };
    for (const [name, code] of Object.entries(missing)) {
      const got = await call(s, 'GET', `/bkt?${name}`);
      assert.equal(got.status, 404);
      assert.equal(codeOf(got), code);
      assert.equal((await call(s, 'DELETE', `/bkt?${name}`)).status, 204);
    }
    assert.equal(codeOf(await call(s, 'GET', '/none?cors')), 'NoSuchBucket');
    assert.equal(
      codeOf(await call(s, 'PUT', '/none?tagging', { body: tagging(['a', 'b']) })),
      'NoSuchBucket',
    );
    assert.equal(codeOf(await call(s, 'DELETE', '/none?tagging')), 'NoSuchBucket');
    assert.equal(
      (await call(s, 'PUT', '/bkt?tagging', { body: tagging(['team', 'x']) })).status,
      200,
    );
    assert.match((await call(s, 'GET', '/bkt?tagging')).text, /<Key>team</);
    const tooMany = tagging(...Array.from({ length: 51 }, (_, at) => [`k${at}`, 'v']));
    assert.equal(codeOf(await call(s, 'PUT', '/bkt?tagging', { body: tooMany })), 'InvalidTag');
    const policy = JSON.stringify({
      Statement: [
        { Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::bkt/*' },
      ],
    });
    assert.equal((await call(s, 'PUT', '/bkt?policy', { body: policy })).status, 200);
    const got = await call(s, 'GET', '/bkt?policy');
    assert.equal(got.header('content-type'), 'application/json');
    assert.equal(got.text, policy);
    assert.equal(codeOf(await call(s, 'PUT', '/bkt?policy', { body: '[]' })), 'MalformedPolicy');
    assert.equal((await call(s, 'POST', '/bkt?cors')).status, 405);
    assert.equal(codeOf(await call(s, 'GET', '/bkt?website')), 'NotImplemented');
  });
});

const POLICY = JSON.stringify({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: '*',
      Action: 's3:GetObject',
      Resource: 'arn:aws:s3:::pub/public/*',
    },
    {
      Effect: 'Allow',
      Principal: '*',
      Action: ['s3:ListBucket'],
      Resource: 'arn:aws:s3:::pub',
      Condition: { StringLike: { 's3:prefix': 'public/*' } },
    },
    {
      Effect: 'Allow',
      Principal: '*',
      Action: 's3:DeleteObject*',
      Resource: 'arn:aws:s3:::pub/public/*',
    },
    {
      Effect: 'Deny',
      Principal: { AWS: 'arn:aws:iam::123456789012:user/blocked' },
      Action: 's3:*',
      Resource: ['arn:aws:s3:::pub', 'arn:aws:s3:::pub/*'],
    },
    {
      Effect: 'Deny',
      Principal: '*',
      NotAction: 's3:GetObject',
      Resource: 'arn:aws:s3:::pub/locked/*',
      Condition: { Bool: { 'aws:SecureTransport': false } },
    },
  ],
});

describe('S3 bucket policies', () => {
  it('allows anonymous reads it names and denies what it denies', async () => {
    const { store: s } = features();
    await call(s, 'PUT', '/pub');
    await call(s, 'PUT', '/pub?policy', { body: POLICY });
    await call(s, 'PUT', '/pub/public/a', { body: 'open' });
    await call(s, 'PUT', '/pub/private', { body: 'closed' });
    const anonymous = (method, target, options = {}) =>
      call(s, method, target, { ...options, context: ANONYMOUS });
    assert.equal((await anonymous('GET', '/pub/public/a')).text, 'open');
    assert.equal(codeOf(await anonymous('GET', '/pub/private')), 'AccessDenied');
    assert.equal((await anonymous('GET', '/pub?prefix=public/')).status, 200);
    assert.equal(codeOf(await anonymous('GET', '/pub')), 'AccessDenied');
    assert.equal(codeOf(await anonymous('GET', '/')), 'AccessDenied');
    assert.equal(codeOf(await anonymous('PUT', '/other')), 'AccessDenied');
    assert.equal(codeOf(await anonymous('GET', '/pub?policy')), 'AccessDenied');
    assert.equal(codeOf(await anonymous('POST', '/pub')), 'AccessDenied');
    assert.equal(codeOf(await anonymous('GET', '/none/k')), 'AccessDenied');
    const replicated = await anonymous('GET', '/pub/public/a', {
      headers: [['x-clink-replicated', '1']],
    });
    assert.equal(codeOf(replicated), 'AccessDenied');

    const blocked = user('blocked');
    assert.equal(
      codeOf(await call(s, 'GET', '/pub/public/a', { context: blocked })),
      'AccessDenied',
    );
    assert.equal((await call(s, 'GET', '/pub/private', { context: user('admin') })).text, 'closed');
    const insecure = await call(s, 'PUT', '/pub/locked/x', { body: 'x', context: user('admin') });
    assert.equal(codeOf(insecure), 'AccessDenied');
    const secure = await call(s, 'PUT', '/pub/locked/x', {
      body: 'x',
      context: user('admin', true),
    });
    assert.equal(secure.status, 200);
    const copy = await call(s, 'PUT', '/pub/copy', {
      headers: [['x-amz-copy-source', '/pub/private']],
      context: blocked,
    });
    assert.equal(codeOf(copy), 'AccessDenied');

    const body =
      '<Delete><Object><Key>public/a</Key><VersionId>null</VersionId></Object><Object><Key>private</Key></Object><Object><Key>.clink/x</Key><VersionId>v</VersionId></Object><Object><VersionId>v</VersionId></Object></Delete>';
    const denied = await anonymous('POST', '/pub?delete', { body });
    assert.match(
      denied.text,
      /<Deleted><Key>public\/a<\/Key><VersionId>null<\/VersionId><\/Deleted>/,
    );
    assert.match(denied.text, /<Error><Key>private<\/Key><Code>AccessDenied</);
    assert.match(
      denied.text,
      /<Error><Key>\.clink\/x<\/Key><VersionId>v<\/VersionId><Code>InvalidArgument</,
    );
    assert.equal(codeOf(await anonymous('GET', '/pub/public/a')), 'NoSuchKey');
  });

  it('refuses anonymous requests where the bucket has no policy or a broken one', async () => {
    const { store: s, inner } = features();
    await call(s, 'PUT', '/bkt');
    await call(s, 'PUT', '/bkt/k', { body: 'x' });
    assert.equal(codeOf(await call(s, 'GET', '/bkt/k', { context: ANONYMOUS })), 'AccessDenied');
    await inner.putObject(
      'bkt',
      configKey('policy'),
      Buffer.from('{'),
      objectMeta(),
      WriteCondition.always(),
    );
    assert.equal(
      codeOf(await call(s, 'GET', '/bkt/k', { context: user('admin') })),
      'MalformedPolicy',
    );
    const broken = delegate(s);
    broken.getBucketConfig = () => Promise.reject(new S3Error('InternalError', 500, 'disk'));
    const failed = await call(broken, 'GET', '/bkt/k', { context: user('admin') });
    assert.equal(failed.status, 500);
  });
});
