// What every object store must do, whatever it is built of: the conformance
// run of rust/src/object_storage/tests.rs.
import assert from 'node:assert/strict';
import { md5Hex } from '../../src/s3-digest.js';
import { multipartEtag, objectMeta, WriteCondition } from '../../src/s3-store.js';

/** The metadata of the conformance objects. */
export const meta = (contentType) =>
  objectMeta({
    contentType,
    user: [['owner', 'deep']],
    headers: [['cache-control', 'no-cache']],
  });

/** Resolves to the error `promise` rejects with. */
export async function failure(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}

const text = (value) => Buffer.from(value, 'utf8');

export async function conformance(store) {
  assert.deepEqual(await store.listBuckets(), []);
  assert.equal((await failure(store.createBucket('Bad_Name'))).status, 400);
  await store.createBucket('photos');
  assert.equal((await failure(store.createBucket('photos'))).status, 409);
  assert.equal((await store.headBucket('photos')).name, 'photos');
  assert.equal((await failure(store.headBucket('absent'))).code, 'NoSuchBucket');

  const put = (key, data, metadata, condition) =>
    store.putObject('photos', key, text(data), metadata, condition);
  const info = await put('cats/tom.txt', 'meow', meta('text/plain'), WriteCondition.ifAbsent());
  assert.equal(info.etag, md5Hex(text('meow')));
  const again = put('cats/tom.txt', 'x', objectMeta(), WriteCondition.ifAbsent());
  assert.equal((await failure(again)).status, 412);
  const wrong = put('cats/tom.txt', 'x', objectMeta(), WriteCondition.ifMatch('"0000"'));
  assert.equal((await failure(wrong)).status, 412);
  const missing = put('dogs/rex', 'x', objectMeta(), WriteCondition.ifMatch(info.etag));
  assert.equal((await failure(missing)).code, 'NoSuchKey');
  await put('cats/tom.txt', 'meow meow', meta('text/plain'), WriteCondition.ifMatch(info.etag));
  await put('dogs/rex', 'woof', objectMeta(), WriteCondition.always());
  await put('empty', '', objectMeta(), WriteCondition.always());

  const [head, data] = await store.readObject('photos', 'cats/tom.txt', null);
  assert.equal(data.toString(), 'meow meow');
  assert.deepEqual(head.meta, meta('text/plain'));
  assert.equal((await store.readObject('photos', 'cats/tom.txt', [5, 9]))[1].toString(), 'meow');
  assert.equal((await store.readObject('photos', 'empty', null))[1].length, 0);
  assert.equal((await failure(store.headObject('photos', 'nope'))).code, 'NoSuchKey');
  const keys = async (prefix) =>
    (await store.listObjects('photos', prefix)).map((object) => object.key);
  assert.deepEqual(await keys(''), ['cats/tom.txt', 'dogs/rex', 'empty']);
  assert.deepEqual(await keys('cats/'), ['cats/tom.txt']);

  const id = await store.createUpload('photos', 'video', meta('video/mp4'));
  const part = (key, upload, number, bytes) =>
    store.uploadPart('photos', key, upload, number, text(bytes));
  const first = await part('video', id, 1, 'abc');
  await part('video', id, 2, 'zz');
  const second = await part('video', id, 2, 'de');
  assert.equal((await store.listParts('photos', 'video', id)).length, 2);
  assert.equal((await store.listUploads('photos'))[0].uploadId, id);
  assert.equal((await failure(part('video', 'nope', 1, 'x'))).code, 'NoSuchUpload');
  const complete = (key, upload, parts) => store.completeUpload('photos', key, upload, parts);
  const order = complete('video', id, [
    [2, second],
    [1, first],
  ]);
  assert.equal((await failure(order)).code, 'InvalidPartOrder');
  assert.equal((await failure(complete('video', id, [[1, 'beef']]))).code, 'InvalidPart');
  const small = complete('video', id, [
    [1, first],
    [3, 'x'],
  ]);
  assert.equal((await failure(small)).code, 'InvalidPart');
  const short = complete('video', id, [
    [2, second],
    [3, 'x'],
  ]);
  assert.equal((await failure(short)).code, 'EntityTooSmall');
  const done = await complete('video', id, [
    [1, first],
    [2, second],
  ]);
  assert.equal(done.etag, multipartEtag([first, second]));
  assert.equal(done.size, 5);
  assert.equal((await store.readObject('photos', 'video', [2, 4]))[1].toString(), 'cd');
  const [video] = await store.readObject('photos', 'video', null);
  assert.equal(video.meta.contentType, 'video/mp4');
  assert.deepEqual(await store.listUploads('photos'), []);

  const tiny = await store.createUpload('photos', 'tiny', objectMeta());
  const a = await part('tiny', tiny, 1, 'a');
  const b = await part('tiny', tiny, 2, 'b');
  const tooSmall = complete('tiny', tiny, [
    [1, a],
    [2, b],
  ]);
  assert.equal((await failure(tooSmall)).code, 'EntityTooSmall');
  assert.equal((await failure(store.deleteBucket('photos'))).code, 'BucketNotEmpty');
  await store.abortUpload('photos', 'tiny', tiny);
  assert.equal((await failure(store.abortUpload('photos', 'tiny', tiny))).code, 'NoSuchUpload');

  for (const key of await keys('')) await store.deleteObject('photos', key);
  await store.deleteObject('photos', 'never-was');
  await store.deleteBucket('photos');
  assert.deepEqual(await store.listBuckets(), []);
  await store.maintain();
}
