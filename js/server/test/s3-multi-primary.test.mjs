// Active-active replication without a network (issue #216, features-spec.md
// section 3): two `MultiPrimaryObjectStore` nodes over links catalogs, each
// the other's peer through its `forReplicated()` view. Last writer wins,
// tombstones, forwards that fail and the anti-entropy pass.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LinkStorage } from '../src/link-storage.js';
import { MemoryBlobStore } from '../src/s3-blob.js';
import { LinksObjectStore } from '../src/s3-catalog.js';
import { MODIFIED, ORIGIN } from '../src/s3-feature.js';
import {
  MultiPrimaryObjectStore,
  newer,
  stampOf,
  TOMBSTONES,
  tombstoneKey,
} from '../src/s3-multi-primary.js';
import { ASYNC, sync } from '../src/s3-replicated.js';
import {
  copyObjectOf,
  objectMeta,
  rawOf,
  S3Error,
  userValue,
  WriteCondition,
} from '../src/s3-store.js';

const always = WriteCondition.always();
const text = (value) => Buffer.from(value, 'utf8');
const TTL = 1000;
const EVERY = 100;

const catalog = () =>
  new LinksObjectStore(LinkStorage.inMemory(), new MemoryBlobStore()).withMinPartSize(3);

/** An object that forwards every method to `target` until a test sets its own. */
const delegate = (target) =>
  new Proxy(
    {},
    {
      get: (own, name) => {
        if (name in own) return own[name];
        const value = target[name];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    },
  );

/** Metadata stamped as node `origin` wrote it at `modified`. */
const stamped = (modified, origin, contentType = null) =>
  objectMeta({
    contentType,
    user: [
      [MODIFIED, String(modified)],
      [ORIGIN, origin],
    ],
  });

/**
 * Nodes `a` and `b`, each the other's peer: `locals[i]` the catalogs (as
 * delegates a test can override), `down` the nodes that do not answer,
 * `faults[i]` methods that replace those of the view of node `i`.
 */
function cluster(mode = sync(1)) {
  const clock = { now: 1000 };
  const logs = [];
  const down = new Set();
  const faults = [{}, {}];
  const locals = [delegate(catalog()), delegate(catalog())];
  const nodes = [];
  const peerOf = (index) =>
    new Proxy(
      {},
      {
        get: (_, name) =>
          faults[index][name] ??
          ((...args) =>
            down.has(index)
              ? Promise.reject(S3Error.unavailable(`node ${index + 1} is down`))
              : nodes[index].forReplicated()[name](...args)),
      },
    );
  for (const [index, id] of ['a', 'b'].entries()) {
    nodes.push(
      new MultiPrimaryObjectStore(locals[index], [peerOf(1 - index)], mode, {
        nodeId: id,
        tombstoneTtl: TTL,
        reconcileEvery: EVERY,
        log: (line) => logs.push(`${id}: ${line}`),
        now: () => clock.now,
      }),
    );
  }
  return { nodes, locals, clock, logs, down, faults };
}

const body = async (store, bucket, key) =>
  (await store.readObject(bucket, key))[1].toString('utf8');

const code = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error.code;
  }
  return null;
};

const keys = async (store, bucket, prefix = '') =>
  (await store.listObjects(bucket, prefix)).map(({ key }) => key);

describe('S3 multi-primary stamps', () => {
  it('orders stamps by time, then by node id', () => {
    const info = (meta, lastModified = 7) => ({ meta, lastModified });
    assert.equal(stampOf(null), null);
    assert.deepEqual(stampOf(info(objectMeta())), [7, '']);
    assert.deepEqual(stampOf(info(stamped(9, 'b'))), [9, 'b']);
    assert.equal(newer([1, 'a'], null), true);
    assert.equal(newer([2, 'a'], [1, 'b']), true);
    assert.equal(newer([1, 'b'], [1, 'a']), true);
    assert.equal(newer([1, 'a'], [1, 'a']), false);
    assert.equal(newer([1, 'a'], [1, 'b']), false);
    assert.equal(newer([1, 'z'], [2, 'a']), false);
    assert.equal(tombstoneKey('k'), `${TOMBSTONES}k`);
  });

  it('copies with the store contract, or reads and puts without it', async () => {
    const store = catalog();
    await store.createBucket('bkt');
    await store.putObject('bkt', 'src', text('bytes'), objectMeta(), always);
    const plain = {
      readObject: (...args) => store.readObject(...args),
      putObject: (...args) => store.putObject(...args),
    };
    const copied = await copyObjectOf(plain, 'bkt', 'src', 'bkt', 'dst', objectMeta());
    assert.equal(copied.size, 5);
    assert.equal(await body(store, 'bkt', 'dst'), 'bytes');
    assert.equal(rawOf(plain), plain);
    assert.equal(rawOf({ raw: () => store }), store);
  });
});

describe('S3 multi-primary replication', () => {
  it('forwards writes and keeps the last writer', async () => {
    const { nodes, locals, clock, logs } = cluster();
    const [a, b] = nodes;
    assert.equal(a.nodeId(), 'a');
    await locals[1].createBucket('bkt');
    // The peer already has the bucket: that is an acknowledgement.
    await a.createBucket('bkt');
    const names = async (node) => (await node.listBuckets()).map(({ name }) => name);
    assert.deepEqual(await names(a), await names(b));
    await a.headBucket('bkt');
    const put = await a.putObject('bkt', 'k', text('one'), objectMeta());
    assert.equal(put.size, 3);
    const head = await b.headObject('bkt', 'k');
    assert.equal(userValue(head.meta, MODIFIED), '1000');
    assert.equal(userValue(head.meta, ORIGIN), 'a');
    // At the same time on b: one past the stamp b holds.
    await b.putObject('bkt', 'k', text('two'), objectMeta());
    assert.equal(userValue((await a.headObject('bkt', 'k')).meta, MODIFIED), '1001');
    assert.equal(await body(a, 'bkt', 'k'), 'two');
    // A stamp in the metadata (a write of a peer) is kept when it is ahead.
    await a.putObject('bkt', 'k', text('three'), stamped(5000, 'z'));
    assert.equal(userValue((await b.headObject('bkt', 'k')).meta, MODIFIED), '5000');
    assert.equal(userValue((await b.headObject('bkt', 'k')).meta, ORIGIN), 'a');
    assert.equal(a.backlog() + b.backlog(), 0);
    assert.deepEqual(logs, []);
    clock.now = 2000;
    await a.readObject('bkt', 'k', [0, 1]);
    assert.deepEqual(await keys(a, 'bkt'), ['k']);
  });

  it('applies the newer of the replicated writes only', async () => {
    const { nodes, locals } = cluster();
    const view = nodes[1].forReplicated();
    assert.equal(nodes[1].forReplicated(), view);
    await view.createBucket('bkt');
    await view.putObject('bkt', 'k', text('first'), stamped(10, 'b'), always);
    const stale = await view.putObject('bkt', 'k', text('old'), stamped(5, 'a'), always);
    assert.deepEqual(stale, {
      key: 'k',
      size: 0,
      etag: '',
      lastModified: 5,
      meta: stamped(5, 'a'),
      parts: [],
    });
    const tied = await view.putObject('bkt', 'k', text('tie'), stamped(10, 'a'), always);
    assert.equal(tied.etag, '');
    await view.putObject('bkt', 'k', text('wins'), stamped(10, 'c'), always);
    assert.equal(await body(view, 'bkt', 'k'), 'wins');
    // Unstamped writes (a replica's) go straight to the store.
    await view.putObject('bkt', 'plain', text('p'), objectMeta(), always);
    await view.copyObject('bkt', 'plain', 'bkt', 'plain2', objectMeta());
    await view.copyObject('bkt', 'plain', 'bkt', 'copied', stamped(20, 'a'));
    const lost = await view.copyObject('bkt', 'plain', 'bkt', 'copied', stamped(1, 'a'));
    assert.equal(lost.etag, '');
    assert.equal(await body(view, 'bkt', 'copied'), 'p');
    // A tombstone of a key the node does not have, then a write older than it.
    await view.putObject('bkt', tombstoneKey('ghost'), text(''), stamped(30, 'a'), always);
    const buried = await view.putObject('bkt', 'ghost', text('g'), stamped(29, 'a'), always);
    assert.equal(buried.etag, '');
    // A newer write takes the place of the tombstone.
    await view.putObject('bkt', 'ghost', text('g'), stamped(31, 'a'), always);
    assert.deepEqual(await keys(locals[1], 'bkt', TOMBSTONES), []);
    // A tombstone takes the place of the object.
    await view.putObject('bkt', tombstoneKey('ghost'), text(''), stamped(32, 'a'), always);
    assert.equal(await code(view.headObject('bkt', 'ghost')), 'NoSuchKey');
    await view.deleteObject('bkt', 'plain2');
    assert.deepEqual(await view.listBuckets().then((list) => list.length), 1);
    await view.headBucket('bkt');
    await view.maintain();
    assert.equal(view.minPartSize(), 3);
    assert.deepEqual(await view.listUploads('bkt'), []);
  });

  it('replays uploads by last writer wins', async () => {
    const { nodes } = cluster();
    const view = nodes[1].forReplicated();
    await view.createBucket('bkt');
    const upload = async (key, meta) => {
      const id = await view.createUpload('bkt', key, meta);
      const one = await view.uploadPart('bkt', key, id, 1, text('abc'));
      const two = await view.uploadPart('bkt', key, id, 2, text('de'));
      assert.equal((await view.listParts('bkt', key, id)).length, 2);
      assert.equal((await view.readPart('bkt', key, id, 2)).toString(), 'de');
      return view.completeUpload('bkt', key, id, [
        [1, one],
        [2, two],
      ]);
    };
    const plain = await upload('plain', objectMeta());
    assert.equal(plain.size, 5);
    assert.equal(userValue((await view.headObject('bkt', 'plain')).meta, ORIGIN), null);
    assert.equal((await upload('k', stamped(10, 'a'))).size, 5);
    const lost = await upload('k', stamped(9, 'a'));
    assert.equal(lost.etag, '');
    assert.deepEqual(await view.listUploads('bkt'), []);
    const id = await view.createUpload('bkt', 'gone', stamped(1, 'a'));
    await view.abortUpload('bkt', 'gone', id);
    assert.deepEqual(await view.listUploads('bkt'), []);
  });

  it('copies and completes uploads on one node and sends the result whole', async () => {
    const { nodes, locals } = cluster();
    const [a, b] = nodes;
    await a.createBucket('bkt');
    await a.putObject('bkt', 'src', text('source'), objectMeta());
    const copy = await a.copyObject('bkt', 'src', 'bkt', 'dst', objectMeta({ contentType: 'x/y' }));
    assert.equal(userValue(copy.meta, ORIGIN), 'a');
    assert.equal(await body(b, 'bkt', 'dst'), 'source');
    assert.equal((await b.headObject('bkt', 'dst')).meta.contentType, 'x/y');
    const id = await a.createUpload('bkt', 'multi', objectMeta());
    const one = await a.uploadPart('bkt', 'multi', id, 1, text('abc'));
    const two = await a.uploadPart('bkt', 'multi', id, 2, text('de'));
    assert.equal((await a.listParts('bkt', 'multi', id)).length, 2);
    assert.equal((await a.readPart('bkt', 'multi', id, 1)).toString(), 'abc');
    assert.equal((await a.listUploads('bkt')).length, 1);
    assert.equal(a.minPartSize(), 3);
    const done = await a.completeUpload('bkt', 'multi', id, [
      [1, one],
      [2, two],
    ]);
    assert.equal(userValue(done.meta, ORIGIN), 'a');
    const theirs = await b.headObject('bkt', 'multi');
    assert.equal(theirs.etag, done.etag);
    assert.equal(theirs.parts.length, 2);
    const aborted = await a.createUpload('bkt', 'aborted', objectMeta());
    await a.abortUpload('bkt', 'aborted', aborted);
    // Over a deleted object: the tombstone goes, on both nodes.
    await a.deleteObject('bkt', 'dst');
    assert.deepEqual(await keys(locals[1], 'bkt', TOMBSTONES), [tombstoneKey('dst')]);
    await a.copyObject('bkt', 'src', 'bkt', 'dst', objectMeta());
    assert.deepEqual(await keys(locals[0], 'bkt', TOMBSTONES), []);
    assert.deepEqual(await keys(locals[1], 'bkt', TOMBSTONES), []);
    await a.deleteObject('bkt', 'multi');
    const again = await a.createUpload('bkt', 'multi', objectMeta());
    const part = await a.uploadPart('bkt', 'multi', again, 1, text('abc'));
    await a.completeUpload('bkt', 'multi', again, [[1, part]]);
    assert.deepEqual(await keys(locals[0], 'bkt', TOMBSTONES), []);
    assert.equal(await body(b, 'bkt', 'multi'), 'abc');
  });

  it('deletes with tombstones that keep older writes out', async () => {
    const { nodes, locals, clock } = cluster();
    const [a, b] = nodes;
    await a.createBucket('bkt');
    await a.putObject('bkt', 'k', text('v'), objectMeta());
    clock.now = 1500;
    assert.equal(await a.deleteObject('bkt', 'k'), undefined);
    assert.equal(await code(b.headObject('bkt', 'k')), 'NoSuchKey');
    const grave = await locals[1].headObject('bkt', tombstoneKey('k'));
    assert.equal(userValue(grave.meta, MODIFIED), '1500');
    // A write from before the delete stays out.
    const view = b.forReplicated();
    await view.putObject('bkt', 'k', text('old'), stamped(1200, 'z'), always);
    assert.equal(await code(b.headObject('bkt', 'k')), 'NoSuchKey');
    // A key that is not there: nothing to do, but the bucket must be.
    assert.equal(await a.deleteObject('bkt', 'none'), undefined);
    assert.equal(await code(a.deleteObject('nobkt', 'none')), 'NoSuchBucket');
    // A write after the delete is stamped after the tombstone, which goes.
    clock.now = 1000;
    await a.putObject('bkt', 'k', text('back'), objectMeta());
    assert.equal(userValue((await b.headObject('bkt', 'k')).meta, MODIFIED), '1501');
    assert.deepEqual(await keys(locals[1], 'bkt', TOMBSTONES), []);
    // A tombstone deleted by name goes here only.
    await a.deleteObject('bkt', 'k');
    await a.deleteObject('bkt', tombstoneKey('k'));
    assert.deepEqual(await keys(locals[0], 'bkt', TOMBSTONES), []);
    assert.deepEqual(await keys(locals[1], 'bkt', TOMBSTONES), [tombstoneKey('k')]);
    // Deleting the bucket clears the tombstones first, on both nodes.
    await a.deleteBucket('bkt');
    assert.equal(await code(b.headBucket('bkt')), 'NoSuchBucket');
    // A peer without the bucket acknowledges its delete.
    await locals[0].createBucket('solo');
    await a.deleteBucket('solo');
    assert.equal(await code(a.deleteBucket('solo')), 'NoSuchBucket');
    await b.forReplicated().createBucket('vwb');
    await b.forReplicated().putObject('vwb', tombstoneKey('t'), text(''), stamped(1, 'a'), always);
    await b.forReplicated().deleteBucket('vwb');
    assert.equal(await code(b.headBucket('vwb')), 'NoSuchBucket');
  });
});

describe('S3 multi-primary failures', () => {
  it('queues what a peer missed and retries it in maintenance', async () => {
    const { nodes, clock, logs, down } = cluster(sync(1));
    const [a, b] = nodes;
    down.add(1);
    assert.equal(await code(a.createBucket('bkt')), 'SlowDown');
    await assert.rejects(
      a.putObject('bkt', 'k', text('v'), objectMeta()),
      /^SlowDown \(503\): Only 0 of 1 peers acknowledged the write; it will be retried\.$/,
    );
    assert.equal(await body(a, 'bkt', 'k'), 'v');
    assert.equal(a.backlog(), 2);
    assert.deepEqual(logs, [
      'a: replication: peer 1 missed a write to s3://bkt/: ServiceUnavailable (503): node 2 is down',
      'a: replication: peer 1 missed a write to s3://bkt/k: ServiceUnavailable (503): node 2 is down',
    ]);
    logs.length = 0;
    await a.maintain();
    assert.equal(a.backlog(), 2);
    assert.deepEqual(logs, [
      'a: replication: peer 1 is still unreachable: ServiceUnavailable (503): node 2 is down',
      'a: replication: reconciling with peer 1 failed: ServiceUnavailable (503): node 2 is down',
    ]);
    down.delete(1);
    clock.now += EVERY;
    await a.maintain();
    assert.equal(a.backlog(), 0);
    assert.equal(await body(b, 'bkt', 'k'), 'v');
  });

  it('asks only as many acknowledgements as the mode wants', async () => {
    const none = cluster(sync(0));
    none.down.add(1);
    await none.nodes[0].createBucket('bkt');
    assert.equal(none.nodes[0].backlog(), 1);
    // Without a log the misses go unreported.
    const lost = [{ createBucket: () => Promise.reject(S3Error.internal('down')) }];
    const quiet = new MultiPrimaryObjectStore(catalog(), lost, sync(0), { nodeId: 'q' });
    await quiet.createBucket('bkt');
    assert.equal(quiet.backlog(), 1);
    const all = cluster(sync(5));
    await all.nodes[0].createBucket('bkt');
    await all.nodes[1].headBucket('bkt');
  });

  it('forwards asynchronously in maintenance', async () => {
    const { nodes, locals } = cluster(ASYNC);
    const [a, b] = nodes;
    await a.createBucket('bkt');
    await a.putObject('bkt', 'k', text('v'), objectMeta());
    await a.putObject('bkt', 'gone', text('v'), objectMeta());
    await a.deleteObject('bkt', 'gone');
    await a.createBucket('tmp');
    await a.deleteBucket('tmp');
    assert.equal(a.backlog(), 4);
    assert.equal(await code(b.headBucket('bkt')), 'NoSuchBucket');
    await a.maintain();
    assert.equal(a.backlog(), 0);
    assert.equal(await body(b, 'bkt', 'k'), 'v');
    assert.deepEqual(await keys(locals[1], 'bkt', TOMBSTONES), [tombstoneKey('gone')]);
    assert.equal(await code(b.headBucket('tmp')), 'NoSuchBucket');
  });

  it('reports a queued write it cannot read back', async () => {
    const { nodes, locals, logs } = cluster(ASYNC);
    const [a] = nodes;
    await a.createBucket('bkt');
    await a.putObject('bkt', 'k', text('v'), objectMeta());
    locals[0].readObject = () => Promise.reject(S3Error.internal('disk'));
    await a.maintain();
    assert.equal(a.backlog(), 1);
    assert.deepEqual(logs.slice(0, 1), [
      'a: replication: peer 1 is still unreachable: InternalError (500): disk',
    ]);
    delete locals[0].readObject;
    await a.createBucket('two');
    locals[0].headBucket = () => Promise.reject(S3Error.internal('bucket disk'));
    logs.length = 0;
    await a.maintain();
    assert.equal(a.backlog(), 1);
    assert.deepEqual(logs, [
      'a: replication: peer 1 is still unreachable: InternalError (500): bucket disk',
    ]);
  });
});

describe('S3 multi-primary anti-entropy', () => {
  it('pushes what a peer lacks or holds older', async () => {
    const { nodes, locals, clock } = cluster(ASYNC);
    const [a, b] = nodes;
    // Written below the replication: only the anti-entropy brings them over.
    await locals[0].createBucket('bkt');
    await locals[0].putObject('bkt', 'k', text('ours'), stamped(50, 'a'), always);
    await locals[0].putObject('bkt', 'same', text('s'), stamped(50, 'a'), always);
    await locals[0].putObject('bkt', 'theirs', text('old'), stamped(10, 'a'), always);
    // A bucket a peer lacks may have just been deleted there: one pass waits for the delete.
    await a.reconcile();
    assert.equal(await code(b.headBucket('bkt')), 'NoSuchBucket');
    await a.reconcile();
    assert.equal(await body(b, 'bkt', 'k'), 'ours');
    await locals[1].putObject('bkt', 'theirs', text('new'), stamped(60, 'b'), always);
    await locals[0].putObject('bkt', 'k', text('newer'), stamped(70, 'a'), always);
    // An S3 listing has no metadata: the node asks with a HEAD.
    const listed = locals[0].listObjects.bind(locals[0]);
    locals[0].listObjects = async (bucket, prefix) =>
      (await listed(bucket, prefix)).map(({ meta: _, ...info }) => info);
    clock.now = 5000;
    await a.maintain();
    assert.equal(await body(b, 'bkt', 'k'), 'newer');
    assert.equal(await body(b, 'bkt', 'theirs'), 'new');
    // Within the interval nothing is compared.
    await locals[0].putObject('bkt', 'late', text('l'), stamped(80, 'a'), always);
    clock.now = 5000 + EVERY - 1;
    await a.maintain();
    assert.equal(await code(b.headObject('bkt', 'late')), 'NoSuchKey');
    clock.now = 5000 + EVERY;
    await a.maintain();
    assert.equal(await body(b, 'bkt', 'late'), 'l');
  });

  it('skips what went away since the listings and logs what failed', async () => {
    const { nodes, locals, faults, logs } = cluster(ASYNC);
    const [a] = nodes;
    await locals[0].createBucket('bkt');
    await locals[0].putObject('bkt', 'k', text('v'), objectMeta(), always);
    const real = locals[0].listBuckets.bind(locals[0]);
    locals[0].listBuckets = async () => [...(await real()), { name: 'vanished' }];
    const listed = locals[0].listObjects.bind(locals[0]);
    locals[0].listObjects = async (bucket, prefix) => [
      ...(await listed(bucket, prefix)),
      { key: 'deleted', etag: 'x' },
    ];
    await a.reconcile();
    await a.reconcile();
    assert.deepEqual(logs, []);
    faults[1].headObject = () => Promise.reject(S3Error.internal('peer disk'));
    locals[0].listObjects = listed;
    await locals[0].putObject('bkt', 'k', text('changed'), objectMeta(), always);
    await a.reconcile();
    assert.deepEqual(logs, [
      'a: replication: reconciling with peer 1 failed: InternalError (500): peer disk',
    ]);
    logs.length = 0;
    locals[0].headBucket = () => Promise.reject(S3Error.internal('local disk'));
    locals[0].listBuckets = async () => [{ name: 'other' }];
    await a.reconcile();
    assert.deepEqual(logs, []);
    await a.reconcile();
    assert.deepEqual(logs, [
      'a: replication: reconciling with peer 1 failed: InternalError (500): local disk',
    ]);
  });

  it('expires tombstones after their time to live', async () => {
    const { nodes, locals, clock } = cluster();
    const [a] = nodes;
    await a.createBucket('bkt');
    await a.putObject('bkt', 'k', text('v'), objectMeta());
    await a.deleteObject('bkt', 'k');
    const listed = locals[0].listObjects.bind(locals[0]);
    locals[0].listObjects = async (bucket, prefix) => [
      ...(await listed(bucket, prefix)),
      { key: tombstoneKey('raced'), etag: 'x' },
    ];
    clock.now = 1000 + TTL - 1;
    await a.maintain();
    assert.deepEqual(await keys({ listObjects: listed }, 'bkt', TOMBSTONES), [tombstoneKey('k')]);
    clock.now = 1000 + TTL + EVERY;
    await a.maintain();
    assert.deepEqual(await keys({ listObjects: listed }, 'bkt', TOMBSTONES), []);
  });
});

describe('S3 multi-primary bucket deletes', () => {
  it('drops a late write into a bucket the peer deleted', async () => {
    const { nodes, locals, logs } = cluster(sync(1));
    const [a, b] = nodes;
    await a.createBucket('bkt');
    await a.putObject('bkt', 'k', text('v'), objectMeta());
    // The peer deletes the key and the bucket before a write from here reaches it.
    await locals[1].deleteObject('bkt', 'k');
    await locals[1].deleteBucket('bkt');
    await a.putObject('bkt', 'k', text('late'), objectMeta());
    assert.equal(a.backlog(), 0);
    assert.equal(await code(b.headBucket('bkt')), 'NoSuchBucket');
    // A queued push is dropped too, and anti-entropy waits for a second miss.
    const slow = cluster(ASYNC);
    await slow.nodes[0].createBucket('bkt');
    await slow.nodes[0].maintain();
    await slow.nodes[0].putObject('bkt', 'k', text('v'), objectMeta());
    await slow.locals[1].deleteBucket('bkt');
    await slow.nodes[0].maintain();
    assert.equal(slow.nodes[0].backlog(), 0);
    assert.equal(await code(slow.nodes[1].headBucket('bkt')), 'NoSuchBucket');
    assert.deepEqual([...logs, ...slow.logs], []);
  });

  it('keeps a write whose bucket the peer still has to get', async () => {
    const { nodes, down } = cluster(sync(1));
    const [a, b] = nodes;
    down.add(1);
    assert.equal(await code(a.createBucket('bkt')), 'SlowDown');
    down.delete(1);
    assert.equal(await code(a.putObject('bkt', 'k', text('v'), objectMeta())), 'SlowDown');
    assert.equal(a.backlog(), 2);
    await a.maintain();
    assert.equal(a.backlog(), 0);
    assert.equal(await body(b, 'bkt', 'k'), 'v');
  });

  it('keeps a queued write a peer failed for another reason', async () => {
    const { nodes, faults } = cluster(ASYNC);
    const [a, b] = nodes;
    await a.createBucket('bkt');
    await a.maintain();
    await a.putObject('bkt', 'k', text('v'), objectMeta());
    faults[1].putObject = () => Promise.reject(S3Error.internal('peer disk'));
    await a.maintain();
    assert.equal(a.backlog(), 1);
    delete faults[1].putObject;
    await a.maintain();
    assert.equal(a.backlog(), 0);
    assert.equal(await body(b, 'bkt', 'k'), 'v');
  });

  it('aborts the uploads peers began, which are not listed', async () => {
    const { nodes, locals } = cluster(ASYNC);
    const [a] = nodes;
    const view = a.forReplicated();
    for (const bucket of ['one', 'two']) {
      await a.createBucket(bucket);
      const id = await view.createUpload(bucket, 'big', stamped(10, 'b'));
      await view.uploadPart(bucket, 'big', id, 1, text('part'));
      assert.deepEqual(await view.listUploads(bucket), []);
      assert.equal((await locals[0].listUploads(bucket)).length, 1);
    }
    // A client's delete, then a peer's.
    await a.deleteBucket('one');
    await view.deleteBucket('two');
    assert.equal(await code(a.headBucket('one')), 'NoSuchBucket');
    assert.equal(await code(a.headBucket('two')), 'NoSuchBucket');
    // A peer's upload it aborts itself is forgotten.
    await a.createBucket('three');
    const id = await view.createUpload('three', 'big', stamped(10, 'b'));
    await view.abortUpload('three', 'big', id);
    assert.deepEqual(await locals[0].listUploads('three'), []);
    // A client's upload keeps the bucket.
    const own = await a.createUpload('three', 'big', objectMeta());
    assert.deepEqual(
      (await a.listUploads('three')).map(({ uploadId }) => uploadId),
      [own],
    );
    assert.equal(await code(a.deleteBucket('three')), 'BucketNotEmpty');
  });
});
