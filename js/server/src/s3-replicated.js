// Replication as a decorator: `ReplicatedObjectStore` mirrors a primary
// object store to any number of replica stores (local or remote S3
// endpoints such as other `clink` nodes). Port of
// rust/src/object_storage/replicated.rs.
//
// - `sync(acks)`: a write is applied to the replicas, then to the primary,
//   the commit point; it is answered only when at least `acks` replicas
//   acknowledged it. When too few do, or the primary fails, the replicas are
//   repaired back to the primary's state and the request fails: one
//   transaction across the nodes.
// - `ASYNC`: a write is applied to the primary and answered; the replicas
//   catch up in `maintain`.
//
// Either way, replicas that missed a write are queued for repair and a full
// anti-entropy pass (`reconcile`) runs on the first `maintain`, so a replica
// that was down catches up. Multipart uploads live on the primary until
// completion; completing one copies the object to the replicas part by
// part, so their ETags match.

import { isDeepStrictEqual } from 'node:util';

import {
  checkParts,
  compareText,
  copyObjectOf,
  S3Error,
  validateBucketName,
  validateKey,
  WriteCondition,
} from './s3-store.js';

/** When a write counts as done: after `acks` replicas acknowledged it. */
export const sync = (acks) => Object.freeze({ kind: 'sync', acks });
/** When a write counts as done: after the primary committed it. */
export const ASYNC = Object.freeze({ kind: 'async' });

/** What a repair brings back in line with the primary: a bucket, or an object when `key` is given. */
export const bucketScope = (bucket) => ({ bucket, key: null });
export const objectScope = (bucket, key) => ({ bucket, key });

/** A `Scope` as the variant it is and its fields. */
const rank = (scope) => [scope.key === null ? 0 : 1, scope.bucket, scope.key ?? ''];

/** The order of `Scope`: buckets before objects, then by name. */
function compareScopes(left, right) {
  const [ours, theirs] = [rank(left), rank(right)];
  return ours[0] - theirs[0] || compareText(ours[1], theirs[1]) || compareText(ours[2], theirs[2]);
}

/** The scopes one replica still has to catch up on, as a `BTreeSet`. */
class ScopeSet {
  #scopes = new Map();

  get size() {
    return this.#scopes.size;
  }

  add(scope) {
    this.#scopes.set(JSON.stringify([scope.bucket, scope.key]), scope);
  }

  /** Empties the set and gives what it held, in order. */
  take() {
    const scopes = [...this.#scopes.values()].sort(compareScopes);
    this.#scopes.clear();
    return scopes;
  }
}

const noSuchBucket = (error) => error.code === 'NoSuchBucket';

const exists = (error) => error.status === 409 && error.code.startsWith('BucketAlready');

/**
 * The metadata of a listed object: the listing's own, else a `HEAD` (an S3
 * listing has none); `null` when the object is gone.
 */
async function metaOf(store, bucket, info) {
  if (info.meta !== undefined) return info.meta;
  const head = await attempt(store.headObject(bucket, info.key));
  return head.ok ? head.value.meta : null;
}

/** Resolves to what `promise` gives or the S3 error it rejects with, as a Rust `Result`. */
async function attempt(promise) {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error: S3Error.from(error) };
  }
}

async function ensureBucket(target, bucket) {
  const created = await attempt(target.createBucket(bucket));
  if (!created.ok && !exists(created.error)) throw created.error;
}

/** Aborts `upload` after `run` fails, leaving its error as it was. */
async function abortingOnFailure(target, bucket, key, upload, run) {
  try {
    return await run();
  } catch (error) {
    await attempt(target.abortUpload(bucket, key, upload));
    throw error;
  }
}

/**
 * Copies one object (`info` and its bytes) to `target`, cut into the same
 * parts when it was a multipart upload.
 */
export async function copyObject(target, bucket, info, data) {
  await ensureBucket(target, bucket);
  return sendObject(target, bucket, info, data);
}

/**
 * `copyObject` into a bucket `target` already has: fails with
 * `NoSuchBucket` without one, so a late copy cannot bring back a bucket
 * deleted there.
 */
export async function sendObject(target, bucket, info, data) {
  if (info.parts.length <= 1) {
    return target.putObject(bucket, info.key, data, info.meta, WriteCondition.always());
  }
  const upload = await target.createUpload(bucket, info.key, info.meta);
  return abortingOnFailure(target, bucket, info.key, upload, async () => {
    let offset = 0;
    const parts = [];
    for (const [index, part] of info.parts.entries()) {
      const end = Math.min(offset + part.size, data.length);
      const number = index + 1;
      const chunk = data.subarray(offset, end);
      parts.push([number, await target.uploadPart(bucket, info.key, upload, number, chunk)]);
      offset = end;
    }
    return target.completeUpload(bucket, info.key, upload, parts);
  });
}

/** Uploads `chunks` as the parts of a new upload of `key` and completes it. */
async function replay(store, bucket, key, meta, chunks) {
  await ensureBucket(store, bucket);
  const upload = await store.createUpload(bucket, key, meta);
  return abortingOnFailure(store, bucket, key, upload, async () => {
    const parts = [];
    for (const [index, chunk] of chunks.entries()) {
      parts.push([index + 1, await store.uploadPart(bucket, key, upload, index + 1, chunk)]);
    }
    return store.completeUpload(bucket, key, upload, parts);
  });
}

/** Whether `promise` settles without an error, or with one `accepted` takes as done. */
async function acknowledged(promise, accepted = () => false) {
  const result = await attempt(promise);
  return result.ok || accepted(result.error);
}

export class ReplicatedObjectStore {
  #primary;
  #replicas;
  #mode;
  /** Per replica, the scopes it still has to catch up on. */
  #pending;
  /** The metadata of the uploads created through this decorator. */
  #uploads = new Map();
  #reconciled = false;
  #log;

  /** `log` takes a line (to stderr) for each replica that misses a write. */
  constructor(primary, replicas, mode, { log = () => {} } = {}) {
    this.#primary = primary;
    this.#replicas = replicas;
    this.#mode = mode;
    this.#log = log;
    this.#pending = replicas.map(() => new ScopeSet());
  }

  primary() {
    return this.#primary;
  }

  replicas() {
    return this.#replicas;
  }

  /** The scopes replicas still have to catch up on. */
  backlog() {
    return this.#pending.reduce((sum, pending) => sum + pending.size, 0);
  }

  /** Brings `scope` on replica `index` in line with the primary. */
  async repair(index, scope) {
    const replica = this.#replicas[index];
    const { bucket, key } = scope;
    if (key === null) {
      const head = await attempt(this.#primary.headBucket(bucket));
      if (head.ok) return ensureBucket(replica, bucket);
      if (head.error.code !== 'NoSuchBucket') throw head.error;
      const listed = await attempt(replica.listObjects(bucket, ''));
      if (!listed.ok && listed.error.code === 'NoSuchBucket') return undefined;
      if (!listed.ok) throw listed.error;
      for (const object of listed.value) await replica.deleteObject(bucket, object.key);
      for (const upload of await replica.listUploads(bucket)) {
        await replica.abortUpload(bucket, upload.key, upload.uploadId);
      }
      const deleted = await attempt(replica.deleteBucket(bucket));
      if (!deleted.ok && deleted.error.code !== 'NoSuchBucket') throw deleted.error;
      return undefined;
    }
    const read = await attempt(this.#primary.readObject(bucket, key, null));
    if (read.ok) {
      const [info, data] = read.value;
      const current = await attempt(replica.headObject(bucket, key));
      const same =
        current.ok &&
        current.value.etag === info.etag &&
        isDeepStrictEqual(current.value.meta, info.meta);
      if (!same) await copyObject(replica, bucket, info, data);
      return undefined;
    }
    if (read.error.code === 'NoSuchKey') {
      const deleted = await attempt(replica.deleteObject(bucket, key));
      if (!deleted.ok && deleted.error.code !== 'NoSuchBucket') throw deleted.error;
      return undefined;
    }
    if (read.error.code === 'NoSuchBucket') return this.repair(index, bucketScope(bucket));
    throw read.error;
  }

  /** Repairs every replica (of `indexes`) that misses `scope`, or queues it. */
  async #repairAll(scope, indexes) {
    for (const index of indexes) {
      if (!(await acknowledged(this.repair(index, scope)))) this.#pending[index].add(scope);
    }
  }

  #queue(scope, indexes = this.#replicas.keys()) {
    for (const index of indexes) this.#pending[index].add(scope);
  }

  /** Queues `scope` for the replicas (`missed`) a synchronous write did not reach, logging each. */
  #missed(scope, missed) {
    const target = scope.key === null ? scope.bucket : `${scope.bucket}/${scope.key}`;
    for (const index of missed) {
      this.#log(
        `replication: replica ${index + 1} missed a write to s3://${target}; it will be repaired`,
      );
    }
    this.#queue(scope, missed);
  }

  /**
   * Full anti-entropy: every bucket and object of every replica is compared
   * with the primary (by ETag and metadata) and repaired.
   */
  async reconcile() {
    const buckets = await this.#primary.listBuckets();
    let firstError = null;
    for (const index of this.#replicas.keys()) {
      const result = await attempt(this.#reconcileReplica(index, buckets));
      if (!result.ok) firstError ??= result.error;
    }
    this.#reconciled = true;
    if (firstError !== null) throw firstError;
  }

  async #reconcileReplica(index, buckets) {
    const replica = this.#replicas[index];
    for (const bucket of await replica.listBuckets()) {
      if (!buckets.some((ours) => ours.name === bucket.name)) {
        await this.repair(index, bucketScope(bucket.name));
      }
    }
    for (const { name } of buckets) {
      await this.repair(index, bucketScope(name));
      const ours = await this.#primary.listObjects(name, '');
      const theirs = await replica.listObjects(name, '');
      const keys = new Set();
      for (const object of ours) {
        const their = theirs.find((entry) => entry.key === object.key);
        const same =
          their !== undefined &&
          their.etag === object.etag &&
          isDeepStrictEqual(
            await metaOf(replica, name, their),
            await metaOf(this.#primary, name, object),
          );
        if (!same) keys.add(object.key);
      }
      for (const object of theirs) {
        if (!ours.some((our) => our.key === object.key)) keys.add(object.key);
      }
      for (const key of [...keys].sort(compareText)) {
        await this.repair(index, objectScope(name, key));
      }
    }
  }

  /**
   * Applies a write to the replicas (`onReplica` resolves to whether one
   * acknowledged it), then to the primary, as configured; `scope` is what to
   * repair when it does not go through everywhere.
   */
  async #replicate(scope, onReplica, onPrimary) {
    if (this.#mode.kind !== 'sync') {
      const value = await onPrimary(this.#primary);
      this.#queue(scope);
      return value;
    }
    const acked = [];
    const missed = [];
    for (const [index, replica] of this.#replicas.entries()) {
      if (await onReplica(replica)) acked.push(index);
      else missed.push(index);
    }
    const required = Math.min(this.#mode.acks, this.#replicas.length);
    if (acked.length < required) {
      await this.#repairAll(scope, acked);
      this.#missed(scope, missed);
      throw S3Error.unavailable(
        `Only ${acked.length} of the ${required} replica acknowledgements required were received.`,
      );
    }
    const result = await attempt(onPrimary(this.#primary));
    if (!result.ok) await this.#repairAll(scope, acked);
    this.#missed(scope, missed);
    if (!result.ok) throw result.error;
    return result.value;
  }

  /** The bytes of the listed parts of a primary upload, `null` when the primary cannot return them. */
  async #chunks(bucket, key, uploadId, parts) {
    const uploaded = await this.#primary.listParts(bucket, key, uploadId);
    checkParts(parts, uploaded, this.#primary.minPartSize());
    const chunks = [];
    for (const [number] of parts) {
      const read = await attempt(this.#primary.readPart(bucket, key, uploadId, number));
      if (!read.ok && read.error.status === 501) return null;
      if (!read.ok) throw read.error;
      chunks.push(read.value);
    }
    return chunks;
  }

  async #current(bucket, key) {
    const head = await attempt(this.#primary.headObject(bucket, key));
    if (head.ok) return head.value;
    if (head.error.code === 'NoSuchKey') return null;
    throw head.error;
  }

  /** Reads from the primary, or from the replicas while it fails. */
  async #read(read) {
    const result = await attempt(read(this.#primary));
    if (result.ok) return result.value;
    if (result.error.isClientError()) throw result.error;
    for (const replica of this.#replicas) {
      const fallback = await attempt(read(replica));
      if (fallback.ok) return fallback.value;
    }
    throw result.error;
  }

  listBuckets() {
    return this.#read((store) => store.listBuckets());
  }

  async createBucket(bucket) {
    validateBucketName(bucket);
    if ((await attempt(this.#primary.headBucket(bucket))).ok) throw S3Error.bucketExists();
    return this.#replicate(
      bucketScope(bucket),
      (store) => acknowledged(store.createBucket(bucket), exists),
      (primary) => primary.createBucket(bucket),
    );
  }

  async deleteBucket(bucket) {
    await this.#primary.headBucket(bucket);
    if (
      (await this.#primary.listObjects(bucket, '')).length > 0 ||
      (await this.#primary.listUploads(bucket)).length > 0
    ) {
      throw S3Error.bucketNotEmpty();
    }
    return this.#replicate(
      bucketScope(bucket),
      (store) => acknowledged(store.deleteBucket(bucket), noSuchBucket),
      (primary) => primary.deleteBucket(bucket),
    );
  }

  headBucket(bucket) {
    return this.#read((store) => store.headBucket(bucket));
  }

  async putObject(bucket, key, data, meta, condition) {
    await this.#primary.headBucket(bucket);
    validateKey(key);
    condition.check(await this.#current(bucket, key));
    const info = { key, size: data.length, etag: '', lastModified: 0, meta, parts: [] };
    return this.#replicate(
      objectScope(bucket, key),
      (store) => acknowledged(copyObject(store, bucket, info, data)),
      (primary) => primary.putObject(bucket, key, data, meta, condition),
    );
  }

  /** A server-side copy on every store; `condition` applies to the destination. */
  async copyObject(
    sourceBucket,
    sourceKey,
    bucket,
    key,
    meta,
    condition = WriteCondition.always(),
  ) {
    await this.#primary.headBucket(bucket);
    validateKey(key);
    condition.check(await this.#current(bucket, key));
    return this.#replicate(
      objectScope(bucket, key),
      (store) => acknowledged(copyObjectOf(store, sourceBucket, sourceKey, bucket, key, meta)),
      (primary) => copyObjectOf(primary, sourceBucket, sourceKey, bucket, key, meta, condition),
    );
  }

  headObject(bucket, key) {
    return this.#read((store) => store.headObject(bucket, key));
  }

  readObject(bucket, key, range = null) {
    return this.#read((store) => store.readObject(bucket, key, range));
  }

  async deleteObject(bucket, key) {
    await this.#primary.headBucket(bucket);
    return this.#replicate(
      objectScope(bucket, key),
      (store) => acknowledged(store.deleteObject(bucket, key), noSuchBucket),
      (primary) => primary.deleteObject(bucket, key),
    );
  }

  listObjects(bucket, prefix) {
    return this.#read((store) => store.listObjects(bucket, prefix));
  }

  async createUpload(bucket, key, meta) {
    const id = await this.#primary.createUpload(bucket, key, meta);
    this.#uploads.set(id, meta);
    return id;
  }

  uploadPart(bucket, key, uploadId, number, data) {
    return this.#primary.uploadPart(bucket, key, uploadId, number, data);
  }

  listParts(bucket, key, uploadId) {
    return this.#primary.listParts(bucket, key, uploadId);
  }

  readPart(bucket, key, uploadId, number) {
    return this.#primary.readPart(bucket, key, uploadId, number);
  }

  async completeUpload(bucket, key, uploadId, parts) {
    const scope = objectScope(bucket, key);
    const meta = this.#uploads.get(uploadId);
    const synchronous = this.#mode.kind === 'sync' && meta !== undefined;
    const chunks = synchronous ? await this.#chunks(bucket, key, uploadId, parts) : null;
    if (chunks === null) {
      // Asynchronous, an upload begun before a restart or a primary that
      // cannot return part bytes: the primary commits and the replicas are
      // repaired from it (or queued).
      const info = await this.#primary.completeUpload(bucket, key, uploadId, parts);
      this.#uploads.delete(uploadId);
      if (this.#mode.kind === 'sync') await this.#repairAll(scope, this.#replicas.keys());
      else this.#queue(scope);
      return info;
    }
    const info = await this.#replicate(
      scope,
      (store) => acknowledged(replay(store, bucket, key, meta, chunks)),
      (primary) => primary.completeUpload(bucket, key, uploadId, parts),
    );
    this.#uploads.delete(uploadId);
    return info;
  }

  async abortUpload(bucket, key, uploadId) {
    await this.#primary.abortUpload(bucket, key, uploadId);
    this.#uploads.delete(uploadId);
  }

  listUploads(bucket) {
    return this.#primary.listUploads(bucket);
  }

  minPartSize() {
    return this.#primary.minPartSize();
  }

  async maintain() {
    await this.#primary.maintain();
    if (!this.#reconciled) await this.reconcile();
    for (const [index, replica] of this.#replicas.entries()) {
      let failed = false;
      for (const scope of this.#pending[index].take()) {
        if (failed || !(await acknowledged(this.repair(index, scope)))) {
          if (!failed)
            this.#log(`replication: replica ${index + 1} is still unreachable; retrying later`);
          failed = true;
          this.#pending[index].add(scope);
        }
      }
      await attempt(replica.maintain());
    }
  }
}
