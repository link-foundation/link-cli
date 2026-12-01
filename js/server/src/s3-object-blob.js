// Blobs as the objects of one bucket of any object store: the LFS sidecar
// (`--s3-blobs lfs:IMAGE`), another S3 endpoint (an `s3:` erasure shard) or
// RAM. The object `<id>` holds the blob `<id>`. Port of
// rust/src/object_storage/objblob.rs.

import { isId } from './s3-blob.js';
import { sha256Hex } from './s3-digest.js';
import { objectMeta, WriteCondition } from './s3-store.js';

const is = (error, code) => error?.code === code;

/**
 * A blob store over a bucket of an object store, creating the bucket on
 * first use and again when it disappears (a shard server restarted empty).
 */
export class ObjectStoreBlobStore {
  #store;
  #bucket;
  #ready = false;

  constructor(store, bucket) {
    this.#store = store;
    this.#bucket = bucket;
  }

  store() {
    return this.#store;
  }

  bucket() {
    return this.#bucket;
  }

  async #createBucket() {
    try {
      await this.#store.createBucket(this.#bucket);
    } catch (error) {
      if (!is(error, 'BucketAlreadyOwnedByYou') && !is(error, 'BucketAlreadyExists')) throw error;
    }
    this.#ready = true;
  }

  #putObject(id, data) {
    const meta = objectMeta({ contentType: 'application/octet-stream' });
    return this.#store.putObject(this.#bucket, id, data, meta, WriteCondition.always());
  }

  async put(data) {
    const id = sha256Hex(data);
    await this.putAt(id, data);
    return id;
  }

  async putAt(id, data) {
    if (!isId(id)) throw new Error(`"${id}" is not a blob address`);
    if (!this.#ready) await this.#createBucket();
    try {
      await this.#putObject(id, data);
    } catch (error) {
      if (!is(error, 'NoSuchBucket')) throw error;
      await this.#createBucket();
      await this.#putObject(id, data);
    }
  }

  async get(id, range = null) {
    let wanted = null;
    if (range != null) {
      const { size } = await this.#store.headObject(this.#bucket, id);
      const end = Math.min(range[1], size);
      if (range[0] >= end) return Buffer.alloc(0);
      wanted = [range[0], end];
    }
    const [, data] = await this.#store.readObject(this.#bucket, id, wanted);
    return data;
  }

  async contains(id) {
    try {
      await this.#store.headObject(this.#bucket, id);
      return true;
    } catch (error) {
      if (is(error, 'NoSuchKey') || is(error, 'NoSuchBucket')) return false;
      throw error;
    }
  }

  async delete(id) {
    try {
      await this.#store.deleteObject(this.#bucket, id);
    } catch (error) {
      if (!is(error, 'NoSuchBucket')) throw error;
    }
  }

  async list() {
    try {
      return (await this.#store.listObjects(this.#bucket, '')).map((object) => object.key);
    } catch (error) {
      if (is(error, 'NoSuchBucket')) return [];
      throw error;
    }
  }

  async maintain() {
    await this.#store.maintain();
  }
}
