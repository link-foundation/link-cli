// Replication: synchronous quorums, asynchronous catch-up, repair and
// fail-over, with local and remote replicas. The cases of
// rust/src/object_storage/tests/replication.rs, and the failures between.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LinkStorage } from '../src/link-storage.js';
import { MemoryBlobStore } from '../src/s3-blob.js';
import { LinksObjectStore } from '../src/s3-catalog.js';
import { S3ClientStore } from '../src/s3-client.js';
import { FeatureObjectStore } from '../src/s3-feature.js';
import {
  ASYNC,
  bucketScope,
  objectScope,
  ReplicatedObjectStore,
  sync,
} from '../src/s3-replicated.js';
import { S3Server, s3Settings } from '../src/s3-server.js';
import { Credentials } from '../src/s3-sigv4.js';
import { objectMeta, S3Error, WriteCondition } from '../src/s3-store.js';
import { conformance, failure, meta } from './helpers/s3-conformance.mjs';

const catalog = () =>
  new LinksObjectStore(LinkStorage.inMemory(), new MemoryBlobStore()).withMinPartSize(3);

const text = (value) => Buffer.from(value, 'utf8');
const always = WriteCondition.always();
const broken = () => S3Error.internal('broken');

/**
 * A store that can be switched off, as a node that went down (`down`), or
 * whose `fail[method]` errors.
 */
function switched(inner) {
  const node = { down: false, fail: {} };
  node.store = new Proxy(inner, {
    get(target, name) {
      const value = target[name];
      if (name === 'minPartSize') return value.bind(target);
      return async (...args) => {
        if (node.down) throw S3Error.unavailable('The node is down.');
        if (node.fail[name] !== undefined) throw node.fail[name]();
        return value.apply(target, args);
      };
    },
  });
  return node;
}

function cluster(count, mode, primaryStore = catalog()) {
  const primary = switched(primaryStore);
  const replicas = Array.from({ length: count }, () => switched(catalog()));
  const store = new ReplicatedObjectStore(
    primary.store,
    replicas.map((replica) => replica.store),
    mode,
  );
  return { store, primary, replicas };
}

async function replicaKeys(cluster, index, bucket) {
  try {
    const objects = await cluster.store.replicas()[index].listObjects(bucket, '');
    return objects.map((info) => info.key);
  } catch {
    return [];
  }
}

const credentials = () => new Credentials('clinkadmin', 'clink-secret-key');

async function node() {
  const server = await S3Server.bind('127.0.0.1:0');
  const done = server.serve(
    new FeatureObjectStore(catalog()),
    s3Settings({ credentials: [credentials()] }),
  );
  const client = () =>
    new S3ClientStore(`http://${server.localAddr()}`, credentials(), 'us-east-1');
  return {
    client,
    stop: () => {
      server.shutdown();
      return done;
    },
  };
}

describe('S3 replication', () => {
  it('conforms in both modes', async () => {
    for (const mode of [sync(2), ASYNC]) {
      const { store } = cluster(2, mode);
      await conformance(store);
      assert.equal(store.backlog(), 0);
    }
  });

  it('brings synchronous writes to every replica in the request', async () => {
    const c = cluster(2, sync(2));
    const { store } = c;
    await store.createBucket('sync');
    await store.putObject('sync', 'a', text('one'), meta('text/plain'), always);
    const id = await store.createUpload('sync', 'multi', objectMeta());
    const one = await store.uploadPart('sync', 'multi', id, 1, text('abc'));
    const two = await store.uploadPart('sync', 'multi', id, 2, text('de'));
    const done = await store.completeUpload('sync', 'multi', id, [
      [1, one],
      [2, two],
    ]);
    for (const index of [0, 1]) {
      assert.deepEqual(await replicaKeys(c, index, 'sync'), ['a', 'multi']);
      const replica = store.replicas()[index];
      assert.equal((await replica.headObject('sync', 'multi')).etag, done.etag);
      assert.equal((await replica.readObject('sync', 'a', null))[1].toString(), 'one');
    }
    await store.deleteObject('sync', 'a');
    assert.deepEqual(await replicaKeys(c, 1, 'sync'), ['multi']);
  });

  it('undoes a write without its quorum everywhere', async () => {
    const c = cluster(2, sync(2));
    await c.store.createBucket('quorum');
    c.replicas[1].down = true;
    const error = await failure(
      c.store.putObject('quorum', 'lost', text('x'), objectMeta(), always),
    );
    assert.equal(error.status, 503);
    assert.equal(error.message, 'Only 1 of the 2 replica acknowledgements required were received.');
    assert.equal((await failure(c.store.primary().headObject('quorum', 'lost'))).code, 'NoSuchKey');
    assert.deepEqual(await replicaKeys(c, 0, 'quorum'), []);
    c.replicas[1].down = false;
    await c.store.maintain();
    assert.equal(c.store.backlog(), 0);
    assert.deepEqual(await replicaKeys(c, 1, 'quorum'), []);
  });

  it('lets a replica that was down catch up', async () => {
    const c = cluster(2, sync(1));
    await c.store.createBucket('late');
    c.replicas[1].down = true;
    await c.store.putObject('late', 'a', text('1'), objectMeta(), always);
    await c.store.putObject('late', 'b', text('2'), objectMeta(), always);
    assert.equal(c.store.backlog(), 2);
    assert.equal((await failure(c.store.maintain())).status, 503);
    assert.equal(c.store.backlog(), 2);
    c.replicas[1].down = false;
    await c.store.maintain();
    assert.equal(c.store.backlog(), 0);
    assert.deepEqual(await replicaKeys(c, 1, 'late'), ['a', 'b']);
  });

  it('catches asynchronous writes up in maintenance and fails reads over', async () => {
    const c = cluster(1, ASYNC);
    const { store } = c;
    await store.createBucket('async');
    await store.putObject('async', 'a', text('later'), objectMeta(), always);
    await failure(store.replicas()[0].headBucket('async'));
    assert.equal(store.backlog(), 2);
    await store.maintain();
    assert.deepEqual(await replicaKeys(c, 0, 'async'), ['a']);

    const stray = () =>
      store.replicas()[0].putObject('async', 'stray', text('?'), objectMeta(), always);
    await stray();
    await store.reconcile();
    assert.deepEqual(await replicaKeys(c, 0, 'async'), ['a']);
    await stray();
    await store.repair(0, objectScope('async', 'stray'));
    assert.deepEqual(await replicaKeys(c, 0, 'async'), ['a']);

    await store.replicas()[0].createBucket('extra');
    await store.reconcile();
    assert.deepEqual(
      await store
        .replicas()[0]
        .listBuckets()
        .then((list) => list.length),
      1,
    );

    c.primary.down = true;
    assert.equal((await store.readObject('async', 'a', null))[1].toString(), 'later');
    assert.equal((await store.listObjects('async', '')).length, 1);
    assert.equal((await store.headObject('async', 'a')).size, 5);
    assert.equal((await store.headBucket('async')).name, 'async');
    assert.equal((await store.listBuckets()).length, 1);
    c.replicas[0].down = true;
    assert.equal((await failure(store.listBuckets())).message, 'The node is down.');
    c.primary.down = false;
    assert.equal((await failure(store.headObject('async', 'none'))).code, 'NoSuchKey');
  });

  it('takes remote nodes as replicas and as the primary', async () => {
    const remote = await node();
    try {
      const store = new ReplicatedObjectStore(catalog(), [remote.client()], sync(1));
      await store.createBucket('remote');
      await store.putObject('remote', 'k', text('over the wire'), meta('text/plain'), always);
      const id = await store.createUpload('remote', 'm', objectMeta());
      const part = await store.uploadPart('remote', 'm', id, 1, text('single'));
      await store.completeUpload('remote', 'm', id, [[1, part]]);
      const client = remote.client();
      assert.equal((await client.readObject('remote', 'k', null))[1].toString(), 'over the wire');
      assert.equal((await client.readObject('remote', 'm', null))[1].toString(), 'single');
      assert.deepEqual((await client.headObject('remote', 'k')).meta, meta('text/plain'));

      // A remote primary cannot return part bytes: it commits, the replicas are repaired.
      const local = switched(catalog());
      const mirrored = new ReplicatedObjectStore(remote.client(), [local.store], sync(1));
      const upload = await mirrored.createUpload('remote', 'n', objectMeta());
      const first = await mirrored.uploadPart('remote', 'n', upload, 1, text('abc'));
      await mirrored.completeUpload('remote', 'n', upload, [[1, first]]);
      assert.equal((await local.store.readObject('remote', 'n', null))[1].toString(), 'abc');
      const again = await mirrored.createUpload('remote', 'o', objectMeta());
      const second = await mirrored.uploadPart('remote', 'o', again, 1, text('abc'));
      local.down = true;
      await mirrored.completeUpload('remote', 'o', again, [[1, second]]);
      assert.equal(mirrored.backlog(), 1);
      assert.equal(mirrored.minPartSize(), 5 * 1024 * 1024);
    } finally {
      await remote.stop();
    }
  });
});

describe('S3 replication failures', () => {
  it('repairs buckets as the primary has them', async () => {
    const c = cluster(1, sync(1));
    const [replica] = c.store.replicas();
    await replica.createBucket('gone');
    await replica.putObject('gone', 'k', text('x'), objectMeta(), always);
    await replica.createUpload('gone', 'u', objectMeta());
    await c.store.repair(0, bucketScope('gone'));
    assert.deepEqual(await replica.listBuckets(), []);
    await c.store.repair(0, bucketScope('gone'));

    await replica.createBucket('gone');
    c.replicas[0].fail.deleteBucket = S3Error.noSuchBucket;
    await c.store.repair(0, bucketScope('gone'));
    c.replicas[0].fail.deleteBucket = broken;
    assert.equal((await failure(c.store.repair(0, bucketScope('gone')))).code, 'InternalError');
    c.replicas[0].fail.listObjects = broken;
    assert.equal((await failure(c.store.repair(0, bucketScope('gone')))).code, 'InternalError');
    c.replicas[0].fail = {};

    await c.store.primary().createBucket('kept');
    await c.store.repair(0, bucketScope('kept'));
    await c.store.repair(0, bucketScope('kept'));
    c.replicas[0].fail.createBucket = broken;
    assert.equal((await failure(c.store.repair(0, bucketScope('kept')))).code, 'InternalError');
    c.replicas[0].fail = {};
    c.primary.down = true;
    assert.equal((await failure(c.store.repair(0, bucketScope('kept')))).status, 503);
    assert.equal((await failure(c.store.repair(0, objectScope('kept', 'k')))).status, 503);
  });

  it('repairs objects as the primary has them', async () => {
    const c = cluster(1, sync(1));
    const primary = c.store.primary();
    const [replica] = c.store.replicas();
    await primary.createBucket('objs');
    await primary.putObject('objs', 'k', text('same'), meta('text/plain'), always);
    await replica.createBucket('objs');
    await replica.putObject('objs', 'k', text('same'), objectMeta(), always);
    await c.store.repair(0, objectScope('objs', 'k'));
    assert.deepEqual((await replica.headObject('objs', 'k')).meta, meta('text/plain'));
    await c.store.repair(0, objectScope('objs', 'k'));

    const id = await primary.createUpload('objs', 'multi', objectMeta());
    const one = await primary.uploadPart('objs', 'multi', id, 1, text('abc'));
    const two = await primary.uploadPart('objs', 'multi', id, 2, text('de'));
    const done = await primary.completeUpload('objs', 'multi', id, [
      [1, one],
      [2, two],
    ]);
    c.replicas[0].fail.uploadPart = broken;
    await failure(c.store.repair(0, objectScope('objs', 'multi')));
    assert.deepEqual(await replica.listUploads('objs'), []);
    c.replicas[0].fail = {};
    await c.store.repair(0, objectScope('objs', 'multi'));
    assert.equal((await replica.headObject('objs', 'multi')).etag, done.etag);

    await replica.putObject('objs', 'extra', text('x'), objectMeta(), always);
    c.replicas[0].fail.deleteObject = broken;
    assert.equal(
      (await failure(c.store.repair(0, objectScope('objs', 'extra')))).code,
      'InternalError',
    );
    c.replicas[0].fail.deleteObject = S3Error.noSuchBucket;
    await c.store.repair(0, objectScope('objs', 'extra'));
    c.replicas[0].fail = {};
    await replica.createBucket('only');
    await replica.putObject('only', 'x', text('x'), objectMeta(), always);
    await c.store.repair(0, objectScope('only', 'x'));
    assert.deepEqual(await replica.listBuckets().then((list) => list.length), 1);
  });

  it('copies on every store and reconciles listings without metadata', async () => {
    const [primary, inner] = [catalog(), catalog()];
    let headless = false;
    // An S3 listing has no metadata: the reconcile asks with a HEAD.
    const replica = new Proxy(inner, {
      get(target, name) {
        if (name === 'listObjects') {
          return async (...args) =>
            (await target.listObjects(...args)).map(({ meta: _, ...info }) => info);
        }
        if (name === 'headObject' && headless) return async () => Promise.reject(broken());
        return target[name].bind(target);
      },
    });
    const store = new ReplicatedObjectStore(primary, [replica], sync(1));
    await store.createBucket('cpy');
    await store.putObject('cpy', 'src', text('hello'), meta('text/plain'), always);
    const copy = await store.copyObject('cpy', 'src', 'cpy', 'dst', meta('text/html'), always);
    assert.equal((await inner.headObject('cpy', 'dst')).etag, copy.etag);
    assert.deepEqual((await inner.headObject('cpy', 'dst')).meta, meta('text/html'));
    const absent = store.copyObject(
      'cpy',
      'src',
      'cpy',
      'dst',
      objectMeta(),
      WriteCondition.ifAbsent(),
    );
    assert.equal((await failure(absent)).code, 'PreconditionFailed');
    const missing = store.copyObject('cpy', 'src', 'none', 'dst', objectMeta(), always);
    assert.equal((await failure(missing)).code, 'NoSuchBucket');
    await store.reconcile();
    await inner.putObject('cpy', 'dst', text('hello'), meta('text/css'), always);
    await store.reconcile();
    assert.deepEqual((await inner.headObject('cpy', 'dst')).meta, meta('text/html'));
    headless = true;
    await store.reconcile();
    headless = false;
    assert.deepEqual((await inner.headObject('cpy', 'dst')).meta, meta('text/html'));
  });

  it('queues what fails and reports the first failure of a reconcile', async () => {
    const c = cluster(2, ASYNC);
    await c.store.createBucket('two');
    for (const replica of c.replicas) replica.down = true;
    assert.equal((await failure(c.store.reconcile())).status, 503);
    await c.store.putObject('two', 'a', text('a'), objectMeta(), always);
    await c.store.putObject('two', 'b', text('b'), objectMeta(), always);
    await c.store.putObject('two', 'a', text('a2'), objectMeta(), always);
    assert.equal(c.store.backlog(), 6);
    await c.store.maintain();
    assert.equal(c.store.backlog(), 6);
    for (const replica of c.replicas) replica.down = false;
    await c.store.maintain();
    assert.equal(c.store.backlog(), 0);
    assert.equal((await c.store.replicas()[1].readObject('two', 'a', null))[1].toString(), 'a2');

    const fresh = cluster(1, ASYNC);
    fresh.primary.down = true;
    assert.equal((await failure(fresh.store.maintain())).status, 503);
    fresh.primary.fail.listBuckets = broken;
    fresh.primary.down = false;
    assert.equal((await failure(fresh.store.maintain())).code, 'InternalError');
  });

  it('refuses writes the primary refuses and repairs the replicas that took them', async () => {
    const c = cluster(1, sync(1));
    await c.store.createBucket('www');
    assert.equal((await failure(c.store.createBucket('www'))).code, 'BucketAlreadyOwnedByYou');
    await c.store.primary().deleteBucket('www');
    await c.store.createBucket('www');
    c.primary.fail.putObject = broken;
    await failure(c.store.putObject('www', 'k', text('x'), objectMeta(), always));
    assert.deepEqual(await replicaKeys(c, 0, 'www'), []);
    c.primary.fail.headObject = broken;
    await failure(c.store.putObject('www', 'k', text('x'), objectMeta(), always));
    c.primary.fail = {};
    await failure(
      c.store.putObject('www', 'k', text('x'), objectMeta(), WriteCondition.ifMatch('e')),
    );

    await c.store.putObject('www', 'k', text('x'), objectMeta(), always);
    await c.store.replicas()[0].deleteObject('www', 'k');
    await c.store.replicas()[0].deleteBucket('www');
    await c.store.deleteObject('www', 'k');
    await c.store.replicas()[0].createBucket('www');
    const id = await c.store.createUpload('www', 'u', objectMeta());
    assert.equal((await failure(c.store.deleteBucket('www'))).code, 'BucketNotEmpty');
    await c.store.abortUpload('www', 'u', id);
    await c.store.replicas()[0].deleteBucket('www');
    await c.store.deleteBucket('www');
    assert.equal(c.store.backlog(), 0);
  });

  it('completes uploads as the mode and the primary allow', async () => {
    const c = cluster(1, sync(1));
    const { store } = c;
    await store.createBucket('ups');
    const started = await store.primary().createUpload('ups', 'before', objectMeta());
    const part = await store.uploadPart('ups', 'before', started, 1, text('abc'));
    assert.equal((await store.listParts('ups', 'before', started)).length, 1);
    assert.equal((await store.readPart('ups', 'before', started, 1)).toString(), 'abc');
    assert.equal((await store.listUploads('ups')).length, 1);
    c.replicas[0].down = true;
    await store.completeUpload('ups', 'before', started, [[1, part]]);
    assert.equal(store.backlog(), 1);
    c.replicas[0].down = false;

    const id = await store.createUpload('ups', 'k', objectMeta());
    const tag = await store.uploadPart('ups', 'k', id, 1, text('abc'));
    assert.equal(
      (await failure(store.completeUpload('ups', 'k', id, [[1, 'x']]))).code,
      'InvalidPart',
    );
    c.primary.fail.readPart = broken;
    await failure(store.completeUpload('ups', 'k', id, [[1, tag]]));
    c.primary.fail = {};
    c.replicas[0].fail.uploadPart = broken;
    await failure(store.completeUpload('ups', 'k', id, [[1, tag]]));
    assert.deepEqual(await store.replicas()[0].listUploads('ups'), []);
    c.replicas[0].fail = {};
    await store.completeUpload('ups', 'k', id, [[1, tag]]);

    const a = cluster(1, ASYNC);
    await a.store.createBucket('ups');
    const upload = await a.store.createUpload('ups', 'k', objectMeta());
    const only = await a.store.uploadPart('ups', 'k', upload, 1, text('abc'));
    await a.store.completeUpload('ups', 'k', upload, [[1, only]]);
    assert.equal(a.store.backlog(), 2);
  });
});
