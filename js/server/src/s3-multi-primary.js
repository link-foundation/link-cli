// Active-active replication (issue #216, features-spec.md section 3):
// `MultiPrimaryObjectStore` makes every node a primary. Each write a client
// makes gets a stamp (`clink-modified`, `clink-origin`) and is forwarded to
// the peers, which keep it when it is newer than what they hold: last writer
// wins. A delete leaves a tombstone (`.clink/tombstones/<enc(K)>`) so an
// older write cannot bring the object back. Forwards that fail are queued
// and retried on the maintenance tick, and an anti-entropy pass compares
// the nodes every `reconcileEvery` milliseconds, so the nodes converge.

import { decodeKey, encodeKey, KEY, MODIFIED, ORIGIN, RESERVED_PREFIX } from './s3-feature.js';
import { sendObject } from './s3-replicated.js';
import {
  compareText,
  copyObjectOf,
  nowMillis,
  objectMeta,
  S3Error,
  userValue,
  withUser,
  WriteCondition,
} from './s3-store.js';

/** The key prefix of the tombstones. */
export const TOMBSTONES = `${RESERVED_PREFIX}tombstones/`;
export const tombstoneKey = (key) => `${TOMBSTONES}${encodeKey(key)}`;

/** The stamp of an entry (`null` for none): `[modified, origin]`. */
export const stampOf = (info) =>
  info === null
    ? null
    : [
        Number(userValue(info.meta, MODIFIED) ?? info.lastModified),
        userValue(info.meta, ORIGIN) ?? '',
      ];

/** Whether stamp `ours` is newer than `theirs` (`null`: no entry). */
export const newer = (ours, theirs) =>
  theirs === null ||
  ours[0] > theirs[0] ||
  (ours[0] === theirs[0] && compareText(ours[1], theirs[1]) > 0);

const missing = (error) => error.code === 'NoSuchKey';
const always = () => WriteCondition.always();

async function attempt(promise) {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error: S3Error.from(error) };
  }
}

async function headOf(store, bucket, key) {
  try {
    return await store.headObject(bucket, key);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

/** A peer acknowledges a bucket write it had already applied. */
const accepted = (code) => (promise) =>
  attempt(promise).then((result) => {
    if (!result.ok && result.error.code !== code) throw result.error;
  });
const created = accepted('BucketAlreadyOwnedByYou');
const deleted = accepted('NoSuchBucket');

export class MultiPrimaryObjectStore {
  #local;
  #peers;
  #mode;
  #nodeId;
  #ttl;
  #every;
  #log;
  #now;
  /** Per peer, what it still has to catch up on: `JSON([bucket, key])` → `[bucket, key]`. */
  #pending;
  #lastReconcile = null;
  #view = null;
  /** The stamped metadata of the uploads peers began (`uploadId` → meta). */
  #uploads = new Map();
  /** Per peer: the buckets it lacked in the previous anti-entropy pass. */
  #lacked;

  constructor(
    local,
    peers,
    mode,
    { nodeId, tombstoneTtl = 604800000, reconcileEvery = 60000, log = () => {}, now = nowMillis },
  ) {
    this.#local = local;
    this.#peers = peers;
    this.#mode = mode;
    this.#nodeId = nodeId;
    this.#ttl = tombstoneTtl;
    this.#every = reconcileEvery;
    this.#log = log;
    this.#now = now;
    this.#pending = peers.map(() => new Map());
    this.#lacked = peers.map(() => new Set());
  }

  nodeId() {
    return this.#nodeId;
  }

  /** The writes peers still have to catch up on. */
  backlog() {
    return this.#pending.reduce((sum, pending) => sum + pending.size, 0);
  }

  // Stamps.

  /** `meta` stamped for a write of `key`, and the tombstone of `key` (or `null`). */
  async #stamped(bucket, key, meta) {
    const current = stampOf(await headOf(this.#local, bucket, key));
    const tombstone = await headOf(this.#local, bucket, tombstoneKey(key));
    const after = (stamp) => (stamp === null ? 0 : stamp[0] + 1);
    const given = Number(userValue(meta, MODIFIED) ?? this.#now());
    const time = Math.max(given, after(current), after(stampOf(tombstone)));
    const stamp = [
      [MODIFIED, String(time)],
      [ORIGIN, this.#nodeId],
    ];
    return [withUser(meta, [MODIFIED, ORIGIN], stamp), tombstone];
  }

  async #cleared(bucket, key, tombstone) {
    if (tombstone !== null) await this.#local.deleteObject(bucket, tombstoneKey(key));
  }

  // Forwarding.

  #queue(index, bucket, key) {
    this.#pending[index].set(JSON.stringify([bucket, key]), [bucket, key]);
  }

  /**
   * Forwards a write of `bucket/key` (`key` `null`: the bucket) with
   * `send(peer)`: now in `sync` mode, on the next tick otherwise.
   */
  async #forward(bucket, key, send) {
    if (this.#mode.kind !== 'sync') {
      for (const index of this.#peers.keys()) this.#queue(index, bucket, key);
      return;
    }
    let acked = 0;
    for (const [index, peer] of this.#peers.entries()) {
      const result = await attempt(send(peer));
      // A bucket the peer deleted takes the entry with it (see #pushEntry).
      if (result.ok || this.#dropped(result.error, index, bucket, key)) {
        acked += 1;
        continue;
      }
      this.#log(
        `replication: peer ${index + 1} missed a write to s3://${bucket}/${key ?? ''}: ${result.error}`,
      );
      this.#queue(index, bucket, key);
    }
    const required = Math.min(this.#mode.acks, this.#peers.length);
    if (acked < required) {
      throw S3Error.slowDown(
        `Only ${acked} of ${required} peers acknowledged the write; it will be retried.`,
      );
    }
  }

  /**
   * Whether a forward of `bucket/key` that failed with `error` on peer
   * `index` is done: the peer deleted the bucket, and the entry with it,
   * while the bucket itself is not waiting to be sent there.
   */
  #dropped(error, index, bucket, key) {
    return (
      error.code === 'NoSuchBucket' &&
      key !== null &&
      !this.#pending[index].has(JSON.stringify([bucket, null]))
    );
  }

  /**
   * Sends the local entry at `key` (an object or a tombstone) to `peer`;
   * `false` without one. Only a forwarded `createBucket` (or anti-entropy)
   * creates a bucket there: a bucket the peer deleted takes the entry with
   * it, and the delete reaches this node, or anti-entropy creates the bucket
   * there again.
   */
  async #pushEntry(peer, bucket, key) {
    let read;
    try {
      read = await this.#local.readObject(bucket, key, null);
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
    const [info, data] = read;
    const sent = await attempt(sendObject(peer, bucket, { ...info, key }, data));
    if (!sent.ok && sent.error.code !== 'NoSuchBucket') throw sent.error;
    return true;
  }

  /**
   * Aborts the uploads peers began in `bucket`: a deleted bucket takes the
   * copies in flight to it with it (their senders drop them).
   */
  async #abortPeerUploads(bucket) {
    for (const upload of await this.#local.listUploads(bucket)) {
      if (this.#uploads.delete(upload.uploadId)) {
        await this.#local.abortUpload(bucket, upload.key, upload.uploadId);
      }
    }
  }

  /** The uploads of clients: those peers began are replication in flight. */
  async #clientUploads(bucket) {
    const uploads = await this.#local.listUploads(bucket);
    return uploads.filter((upload) => !this.#uploads.has(upload.uploadId));
  }

  /** Sends the local state of `bucket/key` (`key` `null`: the bucket) to `peer`. */
  async #push(peer, bucket, key) {
    if (key === null) {
      const head = await attempt(this.#local.headBucket(bucket));
      if (head.ok) return created(peer.createBucket(bucket));
      if (head.error.code !== 'NoSuchBucket') throw head.error;
      return deleted(peer.deleteBucket(bucket));
    }
    if (!(await this.#pushEntry(peer, bucket, key))) {
      await this.#pushEntry(peer, bucket, tombstoneKey(key));
    }
    return undefined;
  }

  // Replicated writes.

  /**
   * Applies a replicated write of `key` with stamped `meta` when it is newer
   * than the local entry and tombstone: `write()` stores it. Gives what
   * `write` gives, or `null` when the local state is newer.
   */
  async #apply(bucket, key, meta, write) {
    const incoming = stampOf({ meta, lastModified: 0 });
    const tombstone = key.startsWith(TOMBSTONES);
    const target = tombstone ? decodeKey(key.slice(TOMBSTONES.length)) : key;
    const current = await headOf(this.#local, bucket, target);
    const grave = await headOf(this.#local, bucket, tombstone ? key : tombstoneKey(key));
    if (!newer(incoming, stampOf(current)) || !newer(incoming, stampOf(grave))) return null;
    const info = await write();
    if (tombstone && current !== null) await this.#local.deleteObject(bucket, target);
    if (!tombstone && grave !== null) await this.#local.deleteObject(bucket, tombstoneKey(key));
    return info;
  }

  /** The answer to a replicated write that lost to the local state. */
  #ignored(key, meta) {
    return { key, size: 0, etag: '', lastModified: stampOf({ meta })[0], meta, parts: [] };
  }

  async #applyPut(bucket, key, data, meta) {
    const info = await this.#apply(bucket, key, meta, () =>
      this.#local.putObject(bucket, key, data, meta, always()),
    );
    return info ?? this.#ignored(key, meta);
  }

  async #removeTombstones(bucket) {
    const listed = await attempt(this.#local.listObjects(bucket, TOMBSTONES));
    for (const { key } of listed.ok ? listed.value : []) {
      await this.#local.deleteObject(bucket, key);
    }
  }

  /**
   * The store as a replicated request (another node) sees it: stamped
   * writes are applied by last writer wins, nothing is forwarded again.
   */
  forReplicated() {
    this.#view ??= this.#replicatedView();
    return this.#view;
  }

  #replicatedView() {
    const local = this.#local;
    const stamped = (meta) => userValue(meta, ORIGIN) !== null;
    return {
      listBuckets: () => local.listBuckets(),
      createBucket: (bucket) => local.createBucket(bucket),
      deleteBucket: async (bucket) => {
        await this.#removeTombstones(bucket);
        await this.#abortPeerUploads(bucket);
        return local.deleteBucket(bucket);
      },
      headBucket: (bucket) => local.headBucket(bucket),
      putObject: (bucket, key, data, meta, condition) =>
        stamped(meta)
          ? this.#applyPut(bucket, key, data, meta)
          : local.putObject(bucket, key, data, meta, condition),
      copyObject: async (sourceBucket, sourceKey, bucket, key, meta, condition = always()) => {
        if (!stamped(meta)) {
          return copyObjectOf(local, sourceBucket, sourceKey, bucket, key, meta, condition);
        }
        const [, data] = await local.readObject(sourceBucket, sourceKey, null);
        return this.#applyPut(bucket, key, data, meta);
      },
      headObject: (bucket, key) => local.headObject(bucket, key),
      readObject: (bucket, key, range = null) => local.readObject(bucket, key, range),
      deleteObject: (bucket, key) => local.deleteObject(bucket, key),
      listObjects: (bucket, prefix) => local.listObjects(bucket, prefix),
      createUpload: async (bucket, key, meta) => {
        const id = await local.createUpload(bucket, key, meta);
        if (stamped(meta)) this.#uploads.set(id, meta);
        return id;
      },
      uploadPart: (bucket, key, uploadId, number, data) =>
        local.uploadPart(bucket, key, uploadId, number, data),
      listParts: (bucket, key, uploadId) => local.listParts(bucket, key, uploadId),
      readPart: (bucket, key, uploadId, number) => local.readPart(bucket, key, uploadId, number),
      completeUpload: async (bucket, key, uploadId, parts) => {
        const meta = this.#uploads.get(uploadId);
        this.#uploads.delete(uploadId);
        if (meta === undefined) return local.completeUpload(bucket, key, uploadId, parts);
        const info = await this.#apply(bucket, key, meta, () =>
          local.completeUpload(bucket, key, uploadId, parts),
        );
        if (info !== null) return info;
        await local.abortUpload(bucket, key, uploadId);
        return this.#ignored(key, meta);
      },
      abortUpload: (bucket, key, uploadId) => this.abortUpload(bucket, key, uploadId),
      listUploads: (bucket) => this.listUploads(bucket),
      minPartSize: () => local.minPartSize(),
      maintain: async () => {},
    };
  }

  // The store.

  listBuckets() {
    return this.#local.listBuckets();
  }

  async createBucket(bucket) {
    await this.#local.createBucket(bucket);
    await this.#forward(bucket, null, (peer) => created(peer.createBucket(bucket)));
  }

  async deleteBucket(bucket) {
    await this.#local.headBucket(bucket);
    await this.#removeTombstones(bucket);
    await this.#abortPeerUploads(bucket);
    await this.#local.deleteBucket(bucket);
    await this.#forward(bucket, null, (peer) => deleted(peer.deleteBucket(bucket)));
  }

  headBucket(bucket) {
    return this.#local.headBucket(bucket);
  }

  async putObject(bucket, key, data, meta, condition = always()) {
    const [stamped, tombstone] = await this.#stamped(bucket, key, meta);
    const info = await this.#local.putObject(bucket, key, data, stamped, condition);
    await this.#cleared(bucket, key, tombstone);
    await this.#forward(bucket, key, (peer) =>
      peer.putObject(bucket, key, data, stamped, always()),
    );
    return info;
  }

  async copyObject(sourceBucket, sourceKey, bucket, key, meta, condition = always()) {
    const [stamped, tombstone] = await this.#stamped(bucket, key, meta);
    const local = this.#local;
    const info = await copyObjectOf(
      local,
      sourceBucket,
      sourceKey,
      bucket,
      key,
      stamped,
      condition,
    );
    await this.#cleared(bucket, key, tombstone);
    await this.#forward(bucket, key, (peer) => this.#push(peer, bucket, key));
    return info;
  }

  headObject(bucket, key) {
    return this.#local.headObject(bucket, key);
  }

  readObject(bucket, key, range = null) {
    return this.#local.readObject(bucket, key, range);
  }

  /**
   * Deletes `key`: a tombstone takes its place and goes to the peers. A
   * tombstone itself is deleted here only.
   */
  async deleteObject(bucket, key) {
    if (key.startsWith(TOMBSTONES)) return this.#local.deleteObject(bucket, key);
    const current = await headOf(this.#local, bucket, key);
    if (current === null) {
      await this.#local.headBucket(bucket);
      return undefined;
    }
    const grave = tombstoneKey(key);
    const [stamped] = await this.#stamped(bucket, key, objectMeta());
    const meta = objectMeta({
      contentType: 'application/octet-stream',
      user: [[KEY, key], ...stamped.user],
    });
    const empty = Buffer.alloc(0);
    await this.#local.putObject(bucket, grave, empty, meta, always());
    await this.#local.deleteObject(bucket, key);
    await this.#forward(bucket, key, (peer) =>
      peer.putObject(bucket, grave, empty, meta, always()),
    );
    return undefined;
  }

  listObjects(bucket, prefix) {
    return this.#local.listObjects(bucket, prefix);
  }

  createUpload(bucket, key, meta) {
    return this.#local.createUpload(bucket, key, meta);
  }

  uploadPart(bucket, key, uploadId, number, data) {
    return this.#local.uploadPart(bucket, key, uploadId, number, data);
  }

  listParts(bucket, key, uploadId) {
    return this.#local.listParts(bucket, key, uploadId);
  }

  readPart(bucket, key, uploadId, number) {
    return this.#local.readPart(bucket, key, uploadId, number);
  }

  /** Completes an upload here, stamps the object and sends it whole to the peers. */
  async completeUpload(bucket, key, uploadId, parts) {
    const done = await this.#local.completeUpload(bucket, key, uploadId, parts);
    const [stamped, tombstone] = await this.#stamped(bucket, key, done.meta);
    const info = await copyObjectOf(this.#local, bucket, key, bucket, key, stamped);
    await this.#cleared(bucket, key, tombstone);
    await this.#forward(bucket, key, (peer) => this.#push(peer, bucket, key));
    return info;
  }

  abortUpload(bucket, key, uploadId) {
    this.#uploads.delete(uploadId);
    return this.#local.abortUpload(bucket, key, uploadId);
  }

  listUploads(bucket) {
    return this.#clientUploads(bucket);
  }

  minPartSize() {
    return this.#local.minPartSize();
  }

  // Maintenance.

  /** Retries the queued forwards, then reconciles and expires tombstones when it is time. */
  async maintain() {
    await this.#local.maintain();
    for (const [index, peer] of this.#peers.entries()) {
      for (const [id, [bucket, key]] of this.#pending[index]) {
        const result = await attempt(this.#push(peer, bucket, key));
        if (!result.ok) {
          this.#log(`replication: peer ${index + 1} is still unreachable: ${result.error}`);
          break;
        }
        this.#pending[index].delete(id);
      }
    }
    const now = this.#now();
    if (this.#lastReconcile !== null && now - this.#lastReconcile < this.#every) return;
    this.#lastReconcile = now;
    await this.reconcile();
    await this.#expireTombstones(now);
  }

  /** Anti-entropy: pushes every local entry that is newer than a peer's. */
  async reconcile() {
    for (const [index, peer] of this.#peers.entries()) {
      const result = await attempt(this.#reconcilePeer(peer, index));
      if (!result.ok) {
        this.#log(`replication: reconciling with peer ${index + 1} failed: ${result.error}`);
      }
    }
  }

  async #reconcilePeer(peer, index) {
    const theirs = new Set((await peer.listBuckets()).map(({ name }) => name));
    const lacked = this.#lacked[index];
    const lacking = new Set();
    for (const { name } of await this.#local.listBuckets()) {
      if (!theirs.has(name)) {
        lacking.add(name);
        // A peer that lacks a bucket for the first time may have just deleted it, and the
        // delete reaches this node within a pass, so only a second miss creates it there.
        if (!lacked.has(name)) continue;
      }
      // A bucket deleted on either side since the listings waits for the next pass.
      const result = await attempt(this.#reconcileBucket(peer, theirs, name));
      if (!result.ok && result.error.code !== 'NoSuchBucket') throw result.error;
    }
    this.#lacked[index] = lacking;
  }

  async #reconcileBucket(peer, theirs, name) {
    if (!theirs.has(name)) {
      // Still here? A delete may have reached this node since it listed.
      await this.#local.headBucket(name);
      await created(peer.createBucket(name));
    }
    const listed = new Map((await peer.listObjects(name, '')).map((info) => [info.key, info]));
    for (const object of await this.#local.listObjects(name, '')) {
      const their = listed.get(object.key);
      if (their !== undefined && their.etag === object.etag) continue;
      // An entry deleted since the listing waits for the next pass.
      const result = await attempt(this.#reconcileEntry(peer, name, object, their));
      if (!result.ok && !missing(result.error)) throw result.error;
    }
  }

  async #reconcileEntry(peer, name, object, their) {
    const ours =
      object.meta === undefined ? await this.#local.headObject(name, object.key) : object;
    const stamp = their === undefined ? null : stampOf(await headOf(peer, name, object.key));
    if (newer(stampOf(ours), stamp)) await this.#pushEntry(peer, name, object.key);
  }

  async #expireTombstones(now) {
    for (const { name } of await this.#local.listBuckets()) {
      for (const tombstone of await this.#local.listObjects(name, TOMBSTONES)) {
        const info = await headOf(this.#local, name, tombstone.key);
        if (info !== null && now - stampOf(info)[0] >= this.#ttl) {
          await this.#local.deleteObject(name, tombstone.key);
        }
      }
    }
  }
}
