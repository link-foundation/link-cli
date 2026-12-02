// LinksObjectStore and the blob stores: the cases of
// rust/src/object_storage/{tests,catalog,blob}.rs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LinkStorage } from '../src/link-storage.js';
import { DirectoryBlobStore, MemoryBlobStore } from '../src/s3-blob.js';
import { BLOB_PREFIX, LinksObjectStore, OBJECT_PREFIX } from '../src/s3-catalog.js';
import { sha256Hex } from '../src/s3-digest.js';
import { MIN_PART_SIZE, objectMeta, S3Error, WriteCondition } from '../src/s3-store.js';
import { conformance, failure, meta } from './helpers/s3-conformance.mjs';
import { scratchDirectory } from './helpers/storage.mjs';

const text = (value) => Buffer.from(value, 'utf8');
const catalog = () =>
  new LinksObjectStore(LinkStorage.inMemory(), new MemoryBlobStore()).withMinPartSize(3);

describe('LinksObjectStore', () => {
  it('conforms and leaves no blob behind', async () => {
    const store = catalog();
    await conformance(store);
    assert.equal(await store.collectGarbage(), 0);
    assert.deepEqual(store.blobs().list(), []);
    assert.equal(store.minPartSize(), 3);
    assert.equal(new LinksObjectStore(LinkStorage.inMemory(), null).minPartSize(), MIN_PART_SIZE);
  });

  it('conforms over a directory of files and persists', async () => {
    const dir = scratchDirectory();
    const database = join(dir, 's3.links');
    const open = () =>
      new LinksObjectStore(
        new LinkStorage(database),
        DirectoryBlobStore.open(join(dir, 'objects')),
      ).withMinPartSize(3);
    const store = open();
    await conformance(store);
    await store.createBucket('kept');
    await store.putObject(
      'kept',
      'a',
      text('persisted'),
      meta('text/plain'),
      WriteCondition.always(),
    );
    store.links().save();
    const reopened = open();
    assert.equal((await reopened.readObject('kept', 'a', null))[1].toString(), 'persisted');
    assert.equal((await reopened.headBucket('kept')).name, 'kept');
    assert.ok((await reopened.listBuckets())[0].created > 0);
  });

  it('shares a blob between equal objects and keeps it while one is left', async () => {
    const store = catalog();
    await store.createBucket('box');
    const data = text('same bytes');
    await store.putObject('box', 'one', data, objectMeta(), WriteCondition.always());
    await store.putObject('box', 'two', data, objectMeta(), WriteCondition.always());
    assert.equal(store.blobs().list().length, 1);
    await store.deleteObject('box', 'one');
    assert.equal(store.blobs().list().length, 1);
    await store.deleteObject('box', 'two');
    assert.deepEqual(store.blobs().list(), []);
    // Writing the same version twice keeps its descriptor.
    await store.putObject('box', 'one', data, objectMeta(), WriteCondition.always());
    const again = await store.putObject('box', 'one', data, objectMeta(), WriteCondition.always());
    assert.equal((await store.headObject('box', 'one')).etag, again.etag);
  });

  it('undoes a failed request and collects the blobs it wrote', async () => {
    const links = LinkStorage.inMemory();
    const store = new LinksObjectStore(links, new MemoryBlobStore());
    await store.createBucket('box');
    const save = links.save.bind(links);
    links.save = () => {
      throw new Error('disk full');
    };
    const error = await failure(
      store.putObject('box', 'k', text('lost'), objectMeta(), WriteCondition.always()),
    );
    assert.ok(error instanceof S3Error);
    assert.equal(error.code, 'InternalError');
    assert.equal(error.message, 'disk full');
    assert.deepEqual(store.blobs().list(), []);
    assert.equal(links.getByName(`${OBJECT_PREFIX}box/k`) ?? null, null);
    // A blob another object names stays.
    links.save = save;
    await store.putObject('box', 'kept', text('lost'), objectMeta(), WriteCondition.always());
    links.save = () => {
      throw new Error('disk full');
    };
    await failure(store.putObject('box', 'k', text('lost'), objectMeta(), WriteCondition.always()));
    assert.equal(store.blobs().list().length, 1);
    links.save = save;
  });

  it('collects blobs no link names', async () => {
    const store = catalog();
    const id = store.blobs().put(text('orphan'));
    await store.createBucket('box');
    await store.putObject('box', 'k', text('kept'), objectMeta(), WriteCondition.always());
    assert.equal(await store.collectGarbage(), 1);
    assert.equal(store.blobs().contains(id), false);
    assert.equal(store.blobs().list().length, 1);
  });

  it('answers the errors of a missing bucket, object, upload or part', async () => {
    const store = catalog();
    assert.equal((await failure(store.deleteBucket('nope'))).code, 'NoSuchBucket');
    assert.equal((await failure(store.listObjects('nope', ''))).code, 'NoSuchBucket');
    assert.equal((await failure(store.deleteObject('nope', 'k'))).code, 'NoSuchBucket');
    assert.equal((await failure(store.listUploads('nope'))).code, 'NoSuchBucket');
    assert.equal(
      (await failure(store.createUpload('nope', 'k', objectMeta()))).code,
      'NoSuchBucket',
    );
    await store.createBucket('box');
    assert.equal(
      (await failure(store.createUpload('box', '', objectMeta()))).code,
      'KeyTooLongError',
    );
    assert.equal(
      (
        await failure(
          store.putObject('box', 'x'.repeat(1025), text(''), objectMeta(), WriteCondition.always()),
        )
      ).code,
      'KeyTooLongError',
    );
    const id = await store.createUpload('box', 'k', objectMeta());
    assert.equal((await failure(store.listParts('box', 'other', id))).code, 'NoSuchUpload');
    for (const number of [0, 10001]) {
      const error = await failure(store.uploadPart('box', 'k', id, number, text('x')));
      assert.equal(error.code, 'InvalidArgument');
    }
    await store.uploadPart('box', 'k', id, 2, text('two'));
    await store.uploadPart('box', 'k', id, 1, text('one'));
    assert.deepEqual(
      (await store.listParts('box', 'k', id)).map((part) => part.number),
      [1, 2],
    );
    assert.equal((await store.readPart('box', 'k', id, 2)).toString(), 'two');
    const missing = await failure(store.readPart('box', 'k', id, 3));
    assert.equal(missing.message, 'The part was not uploaded.');
    assert.equal((await failure(store.completeUpload('box', 'k', id, []))).code, 'MalformedXML');
    assert.equal((await failure(store.readObject('box', 'k', null))).code, 'NoSuchKey');
  });

  it('lists uploads by key, then by when they began', async () => {
    const store = catalog();
    await store.createBucket('box');
    const late = await store.createUpload('box', 'b', objectMeta());
    const early = await store.createUpload('box', 'a', objectMeta());
    const third = await store.createUpload('box', 'a', objectMeta());
    const uploads = await store.listUploads('box');
    assert.deepEqual(
      uploads.map((upload) => upload.key),
      ['a', 'a', 'b'],
    );
    assert.equal(uploads[2].uploadId, late);
    assert.deepEqual(new Set([uploads[0].uploadId, uploads[1].uploadId]), new Set([early, third]));
    assert.ok(uploads[0].initiated <= uploads[1].initiated);
  });

  it('tells of an object without metadata and skips an upload without one', async () => {
    const store = catalog();
    await store.createBucket('box');
    const links = store.links();
    const owner = links.getByName('s3:bucket:box');
    const object = links.getOrCreateNamed(`${OBJECT_PREFIX}box/bare`);
    links.getOrCreate(owner, object);
    const upload = links.getOrCreateNamed('s3:upload:box/bare-upload');
    links.getOrCreate(owner, upload);
    const error = await failure(store.headObject('box', 'bare'));
    assert.equal(error.code, 'InternalError');
    assert.equal(error.message, 'an object has no metadata');
    assert.deepEqual(await store.listUploads('box'), []);
    assert.equal((await failure(store.listParts('box', 'k', 'bare-upload'))).code, 'NoSuchUpload');
    // A bucket without its descriptor was created at 0; a part without an etag has an empty one.
    const bare = links.getOrCreateNamed('s3:bucket:bare');
    links.getOrCreate(links.getByName('s3:buckets'), bare);
    assert.equal((await store.headBucket('bare')).created, 0);
    const id = await store.createUpload('box', 'k', objectMeta());
    const point = links.getOrCreateNamed('s3:d:kind=part&part=7');
    links.getOrCreate(links.getByName(`s3:upload:box/${id}`), point);
    const parts = await store.listParts('box', 'k', id);
    assert.deepEqual(parts, [{ number: 7, etag: '', size: 0, lastModified: 0 }]);
    const empty = await store.completeUpload('box', 'k', id, [[7, '""']]);
    assert.equal(empty.size, 0);
    const keyless = links.getOrCreateNamed('s3:upload:box/keyless');
    links.getOrCreate(owner, keyless);
    links.getOrCreate(keyless, links.getOrCreateNamed('s3:d:kind=upload'));
    assert.deepEqual(
      (await store.listUploads('box')).map((upload) => [upload.key, upload.uploadId]),
      [['', 'keyless']],
    );
    await store.createBucket('second');
    assert.deepEqual(
      (await store.listBuckets()).map((bucket) => bucket.name),
      ['bare', 'box', 'second'],
    );
    assert.deepEqual(await store.listObjects('box', 'z'), []);
    assert.ok(links.getByName(`${BLOB_PREFIX}none`) == null);
  });
});

describe('MemoryBlobStore', () => {
  it('stores, reads, lists and deletes', () => {
    const blobs = new MemoryBlobStore();
    const id = blobs.put(text('hello world'));
    assert.equal(id, sha256Hex(text('hello world')));
    assert.equal(blobs.put(text('hello world')), id);
    assert.equal(blobs.get(id).toString(), 'hello world');
    assert.equal(blobs.get(id, [6, 11]).toString(), 'world');
    assert.equal(blobs.get(id, [6, 99]).toString(), 'world');
    assert.equal(blobs.get(id, [20, 99]).toString(), '');
    assert.deepEqual(blobs.list(), [id]);
    assert.equal(blobs.contains(id), true);
    blobs.delete(id);
    blobs.delete(id);
    assert.equal(blobs.contains(id), false);
    assert.throws(() => blobs.get(id), { message: `blob ${id} is missing` });
  });
});

describe('DirectoryBlobStore', () => {
  it('stores, reads, lists and deletes files', () => {
    const root = join(scratchDirectory(), 'objects');
    const blobs = DirectoryBlobStore.open(root).withSync(false);
    assert.equal(blobs.root(), root);
    const id = blobs.put(text('hello world'));
    assert.equal(blobs.put(text('hello world')), id);
    assert.equal(blobs.get(id).toString(), 'hello world');
    assert.equal(blobs.get(id, [6, 11]).toString(), 'world');
    assert.equal(blobs.get(id, [6, 99]).toString(), 'world');
    assert.equal(blobs.get(id, [99, 120]).toString(), '');
    const other = DirectoryBlobStore.open(root).put(text('synced'));
    assert.deepEqual(blobs.list(), [id, other].sort());
    writeFileSync(join(root, 'stray'), 'x');
    mkdirSync(join(root, 'ab'), { recursive: true });
    writeFileSync(join(root, 'ab', 'not-a-blob'), 'x');
    assert.deepEqual(blobs.list(), [id, other].sort());
    assert.deepEqual(readdirSync(join(root, 'tmp')), []);
    blobs.delete(id);
    blobs.delete(id);
    assert.equal(blobs.contains(id), false);
    assert.equal(blobs.contains('zz'), false);
    assert.throws(() => blobs.get(id), { message: `blob ${id} is missing` });
    assert.throws(() => blobs.get('../etc'), { message: '"../etc" is not a blob address' });
    assert.throws(() => blobs.delete('../etc'), { message: '"../etc" is not a blob address' });
  });

  it('cannot open a directory under a file', () => {
    const file = join(scratchDirectory(), 'file');
    writeFileSync(file, 'x');
    assert.throws(() => DirectoryBlobStore.open(join(file, 'objects')), {
      message: `cannot create ${join(file, 'objects')}`,
    });
  });

  it('reads what a shortened file holds', () => {
    const root = join(scratchDirectory(), 'objects');
    const blobs = DirectoryBlobStore.open(root);
    const id = blobs.put(text('hello world'));
    writeFileSync(join(root, id.slice(0, 2), id), 'hel');
    assert.equal(blobs.get(id, [0, 11]).toString(), 'hel');
  });
});
