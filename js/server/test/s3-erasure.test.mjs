// Erasure coding and blobs as objects: the shared test vector of
// examples/object-storage/erasure/vector.json, lost and damaged shards,
// healing, quorums, failing children, and ObjectStoreBlobStore. The cases of
// rust/src/object_storage/{erasure,objblob}.rs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { LinkStorage } from '../src/link-storage.js';
import { DirectoryBlobStore, MemoryBlobStore } from '../src/s3-blob.js';
import { LinksObjectStore } from '../src/s3-catalog.js';
import { sha256Hex } from '../src/s3-digest.js';
import {
  cauchy,
  decode,
  encode,
  ErasureBlobStore,
  frame,
  HEADER,
  inv,
  mul,
  unframe,
  warn,
} from '../src/s3-erasure.js';
import { ObjectStoreBlobStore } from '../src/s3-object-blob.js';
import { objectMeta, S3Error, WriteCondition } from '../src/s3-store.js';
import { scratchDirectory } from './helpers/storage.mjs';

const vector = JSON.parse(
  readFileSync(new URL('../../../examples/object-storage/erasure/vector.json', import.meta.url)),
);
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const data = Buffer.from(vector.data_hex, 'hex');
const quiet = () => {};

/** A child that is down: every call fails. */
const down = () => ({
  put: () => Promise.reject(new Error('down')),
  putAt: () => Promise.reject(new Error('down')),
  get: () => Promise.reject(new Error('down')),
  contains: () => Promise.reject(new Error('down')),
  delete: () => Promise.reject(new Error('down')),
  list: () => Promise.reject(new Error('down')),
  maintain: () => Promise.reject(new Error('down')),
});

function store(k, m, children = null, log = quiet) {
  const shards = children ?? Array.from({ length: k + m }, () => new MemoryBlobStore());
  return new ErasureBlobStore(k, m, shards, { log });
}

describe('erasure coding', () => {
  it('matches the shared test vector', () => {
    const { k, m } = vector;
    assert.equal(data.length, 120);
    assert.equal(sha256Hex(data), vector.sha256);
    assert.deepEqual(cauchy(k, m), vector.cauchy);
    const shards = encode(data, k, m);
    assert.deepEqual(shards.map(hex), vector.shards_hex);
    assert.equal(hex(frame(shards[0], k, m, 0, data.length)), vector.frame0_hex);
    assert.equal(hex(frame(shards[4], k, m, 4, data.length)), vector.frame4_hex);
    for (let a = 0; a < k + m; a++) {
      for (let b = a + 1; b < k + m; b++) {
        const left = shards
          .map((shard, index) => [index, shard])
          .filter(([i]) => i !== a && i !== b);
        assert.deepEqual(decode(left.reverse(), k, m, data.length), data, `lost ${a} and ${b}`);
      }
    }
    assert.throws(
      () =>
        decode(
          [
            [0, shards[0]],
            [0, shards[0]],
          ],
          k,
          m,
          120,
        ),
      {
        message: 'only 1 of 3 shards are readable',
      },
    );
  });

  it('multiplies and inverts in GF(2^8)', () => {
    assert.equal(mul(0, 7), 0);
    assert.equal(mul(7, 0), 0);
    for (let a = 1; a < 256; a++) assert.equal(mul(a, inv(a)), 1);
  });

  it('frames shards and rejects damaged frames', () => {
    const shard = Buffer.from('abc');
    const framed = frame(shard, 2, 1, 1, 5);
    assert.equal(framed.length, HEADER + 3);
    assert.deepEqual(unframe(framed, 2, 1, 1), [shard, 5]);
    assert.equal(unframe(framed.subarray(0, 10), 2, 1, 1), null);
    assert.equal(unframe(framed, 2, 1, 0), null);
    const magic = Buffer.from(framed);
    magic[0] = 0;
    assert.equal(unframe(magic, 2, 1, 1), null);
    const flipped = Buffer.from(framed);
    flipped[HEADER] ^= 1;
    assert.equal(unframe(flipped, 2, 1, 1), null);
    assert.equal(unframe(frame(shard, 2, 1, 1, 9), 2, 1, 1), null);
  });

  it('round-trips empty and tiny blobs with ranges', async () => {
    const erasure = store(2, 1);
    for (const value of [Buffer.alloc(0), Buffer.from('x'), data]) {
      const id = await erasure.put(value);
      assert.equal(id, sha256Hex(value));
      assert.deepEqual(await erasure.get(id), value);
      assert.equal(await erasure.contains(id), true);
    }
    const id = sha256Hex(data);
    assert.deepEqual(await erasure.get(id, [2, 5]), data.subarray(2, 5));
    assert.deepEqual(await erasure.get(id, [500, 900]), Buffer.alloc(0));
    await erasure.putAt(id, data);
    await assert.rejects(erasure.putAt('0'.repeat(64), data), /does not match its address/);
    assert.equal(await erasure.contains('nope'), false);
    assert.equal(await erasure.contains(`${id}.1`), false);
    assert.equal(await erasure.contains('0'.repeat(64)), false);
    await assert.rejects(erasure.get('nope'), /is not a blob address/);
    await assert.rejects(erasure.delete(`${id}.0`), /is not a blob address/);
    assert.deepEqual((await erasure.list()).length, 3);
    await erasure.delete(id);
    assert.equal(await erasure.contains(id), false);
    assert.equal(erasure.children().length, 3);
  });

  it('checks its shape', () => {
    assert.throws(() => store(0, 1), /needs 1 <= K and K\+M <= 255/);
    assert.throws(() => store(200, 56), /needs 1 <= K and K\+M <= 255/);
    assert.throws(() => store(1, -1), /needs 1 <= K/);
    assert.throws(() => new ErasureBlobStore(2, 1, [new MemoryBlobStore()]), {
      message: '--s3-erasure 2+1 needs 3 --s3-shard, not 1.',
    });
  });

  it('survives lost and damaged shards and heals them', async () => {
    const lines = [];
    const children = [0, 1, 2, 3, 4].map(() => new MemoryBlobStore());
    const erasure = store(3, 2, children, (line) => lines.push(line));
    const id = await erasure.put(data);
    children[0].delete(`${id}.0`);
    const damaged = children[1].get(`${id}.1`);
    damaged[HEADER] ^= 0xff;
    children[1].putAt(`${id}.1`, damaged);
    assert.deepEqual(await erasure.get(id), data);
    assert.deepEqual(lines, [
      `erasure: rewrote shard 0 of blob ${id}`,
      `erasure: rewrote shard 1 of blob ${id}`,
    ]);
    assert.deepEqual(children[1].get(`${id}.1`), frame(encode(data, 3, 2)[1], 3, 2, 1, 120));
    // Shards of another length do not mix in.
    children[2].putAt(`${id}.2`, frame(Buffer.alloc(40), 3, 2, 2, 119));
    assert.deepEqual(await erasure.get(id), data);
    // A blob whose shards decode to other bytes is refused.
    const other = Buffer.from(data);
    other[0] = 9;
    encode(other, 3, 2).forEach((shard, index) =>
      children[index].putAt(`${id}.${index}`, frame(shard, 3, 2, index, 120)),
    );
    await assert.rejects(erasure.get(id), { message: `blob ${id} does not match its address` });
  });

  it('scrubs parity, reports what it cannot heal, and fails past M losses', async () => {
    const lines = [];
    const children = [0, 1, 2, 3].map(() => new MemoryBlobStore());
    const erasure = store(2, 2, children, (line) => lines.push(line)).withScrubEvery(0);
    const id = await erasure.put(data);
    children[3].delete(`${id}.3`);
    assert.deepEqual(await erasure.get(id), data);
    assert.equal(children[3].contains(`${id}.3`), false, 'a plain read does not look at parity');
    await erasure.maintain();
    assert.equal(children[3].contains(`${id}.3`), true);
    assert.deepEqual(lines, [`erasure: rewrote shard 3 of blob ${id}`]);
    lines.length = 0;
    // A healing write that fails is reported.
    children[0].delete(`${id}.0`);
    children[0].putAt = () => {
      throw new Error('read-only');
    };
    await erasure.scrub();
    assert.deepEqual(lines, [`erasure: cannot heal shard 0 of blob ${id}: read-only`]);
    lines.length = 0;
    for (const index of [1, 2]) children[index].delete(`${id}.${index}`);
    await assert.rejects(erasure.get(id), { message: 'only 1 of 2 shards are readable' });
    await erasure.scrub();
    assert.deepEqual(lines, [
      `erasure: scrub cannot read blob ${id}: only 1 of 2 shards are readable`,
    ]);
    // The scrub waits for its period.
    const lazy = store(1, 0);
    await lazy.maintain();
  });

  it('treats a failing child as a missing shard', async () => {
    const lines = [];
    const children = [new MemoryBlobStore(), down(), new MemoryBlobStore()];
    const erasure = store(2, 1, children, (line) => lines.push(line)).withScrubEvery(0);
    const id = await erasure.put(data);
    assert.match(lines[0], new RegExp(`blob ${id} is missing a shard until the scrub: down`));
    assert.deepEqual(await erasure.get(id), data);
    assert.equal(await erasure.contains(id), true);
    assert.deepEqual(await erasure.list(), [id]);
    lines.length = 0;
    await erasure.maintain();
    assert.ok(lines.includes('erasure: a shard store failed its maintenance: down'));
    await erasure.delete(id);
    assert.ok(lines.includes(`erasure: cannot delete shard 1 of blob ${id}: down`));
    const dead = store(1, 1, [down(), down()]);
    await assert.rejects(dead.list(), /down/);
    assert.equal(await dead.contains(id), false);
  });

  it('needs a write quorum and undoes a failed write', async () => {
    const kept = new MemoryBlobStore();
    const erasure = store(2, 2, [kept, new MemoryBlobStore(), down(), down()]);
    await assert.rejects(erasure.put(data), {
      message: 'only 2 of 4 shards were stored (at least 3 are needed): down',
    });
    assert.deepEqual(kept.list(), []);
    const undeletable = new MemoryBlobStore();
    undeletable.delete = () => {
      throw new Error('stuck');
    };
    await assert.rejects(store(2, 1, [undeletable, down(), down()]).put(data), /only 1 of 3/);
    await assert.rejects(store(1, 0, [down()]).put(data), /only 0 of 1 shards were stored/);
  });

  it('heals a dir: shard whose folder was removed', async () => {
    const dir = scratchDirectory();
    const children = [0, 1, 2].map((index) =>
      DirectoryBlobStore.open(join(dir, `shard${index}`)).withSync(false),
    );
    const erasure = store(2, 1, children).withScrubEvery(0);
    const id = await erasure.put(data);
    rmSync(join(dir, 'shard1'), { recursive: true, force: true });
    assert.deepEqual(await erasure.list(), [id]);
    assert.deepEqual(await erasure.get(id), data);
    assert.equal(children[1].contains(`${id}.1`), true);
    rmSync(join(dir, 'shard2'), { recursive: true, force: true });
    await erasure.maintain();
    assert.equal(children[2].contains(`${id}.2`), true);
    const other = await erasure.put(Buffer.from('second'));
    assert.equal(children[2].contains(`${other}.2`), true);
  });

  it('serves a links catalog', async () => {
    const children = [0, 1, 2].map(() => new MemoryBlobStore());
    const catalog = new LinksObjectStore(LinkStorage.inMemory(), store(2, 1, children));
    await catalog.createBucket('bkt');
    await catalog.putObject('bkt', 'k', data, objectMeta(), WriteCondition.always());
    children[0].delete(children[0].list()[0]);
    const [, read] = await catalog.readObject('bkt', 'k', [1, 4]);
    assert.deepEqual(read, data.subarray(1, 4));
    await catalog.deleteObject('bkt', 'k');
    assert.equal(await catalog.collectGarbage(), 0);
    assert.deepEqual(children[1].list(), []);
  });

  it('warns on standard error', (t) => {
    const write = t.mock.method(process.stderr, 'write', () => true);
    warn('erasure: a test');
    assert.deepEqual(write.mock.calls[0].arguments, ['warning: erasure: a test\n']);
  });
});

describe('ObjectStoreBlobStore', () => {
  const catalog = () => new LinksObjectStore(LinkStorage.inMemory(), new MemoryBlobStore());

  it('keeps blobs as objects of a bucket it creates', async () => {
    const objects = catalog();
    const blobs = new ObjectStoreBlobStore(objects, 'blobs');
    assert.equal(blobs.store(), objects);
    assert.equal(blobs.bucket(), 'blobs');
    assert.deepEqual(await blobs.list(), []);
    assert.equal(await blobs.contains('0'.repeat(64)), false);
    await blobs.delete('0'.repeat(64));
    const id = await blobs.put(data);
    assert.equal(id, sha256Hex(data));
    assert.equal(
      (await objects.headObject('blobs', id)).meta.contentType,
      'application/octet-stream',
    );
    assert.deepEqual(await blobs.get(id), data);
    assert.deepEqual(await blobs.get(id, [3, 6]), data.subarray(3, 6));
    assert.deepEqual(await blobs.get(id, [100, 500]), data.subarray(100));
    assert.deepEqual(await blobs.get(id, [200, 500]), Buffer.alloc(0));
    assert.equal(await blobs.contains(id), true);
    assert.deepEqual(await blobs.list(), [id]);
    await blobs.putAt(`${id}.1`, data);
    await assert.rejects(blobs.putAt('bad', data), /is not a blob address/);
    await blobs.delete(id);
    assert.deepEqual(await blobs.list(), [`${id}.1`]);
    await blobs.maintain();
    // A bucket that exists already, and one that disappeared.
    await new ObjectStoreBlobStore(objects, 'blobs').put(Buffer.from('again'));
    await blobs.delete(`${id}.1`);
    await blobs.delete(sha256Hex(Buffer.from('again')));
    await objects.deleteBucket('blobs');
    await blobs.put(data);
    assert.deepEqual(await blobs.list(), [id]);
  });

  it('passes on the other failures', async () => {
    const fail = () => Promise.reject(S3Error.internal('broken'));
    const broken = {
      createBucket: fail,
      putObject: fail,
      headObject: fail,
      deleteObject: fail,
      listObjects: fail,
    };
    const blobs = new ObjectStoreBlobStore(broken, 'blobs');
    await assert.rejects(blobs.put(data), /broken/);
    await assert.rejects(blobs.contains('0'.repeat(64)), /broken/);
    await assert.rejects(blobs.delete('0'.repeat(64)), /broken/);
    await assert.rejects(blobs.list(), /broken/);
    const once = new ObjectStoreBlobStore(
      { createBucket: async () => {}, putObject: fail },
      'blobs',
    );
    await assert.rejects(once.put(data), /broken/);
  });
});
