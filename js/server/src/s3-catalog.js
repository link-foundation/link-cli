// `LinksObjectStore`: buckets, objects and uploads as links of a links
// network, their bytes in a blob store (s3-blob.js). Port of
// rust/src/object_storage/catalog.rs.
//
// Every entity is a named point, every fact a link from it:
//
//   (s3:buckets: s3:buckets s3:buckets)            the root
//   (s3:buckets s3:bucket:photos)                  a bucket of the root
//   (s3:bucket:photos s3:object:photos/cat.jpg)    an object of the bucket
//   (s3:object:photos/cat.jpg s3:d:etag=...&...)   its metadata, a descriptor
//   (s3:d:etag=...&... s3:blob:<sha256>)           a blob of its bytes
//   (s3:bucket:photos s3:upload:photos/<id>)       a multipart upload
//
// A descriptor is a point named by the metadata it holds, so equal metadata
// is one link and a blob is one link however many objects share it. A
// request writes its blobs first (idempotent: they are addressed by content),
// then changes the links inside an undo log, and is committed when the links
// are saved; a failure undoes the links, and blobs no link names are
// collected. Blob stores may answer with promises (erasure coding, blobs kept
// in another object store), so the requests are serialized: each one runs
// whole before the next starts, whatever it awaits.

import { UndoableLinksDecorator } from './undoable-links.js';
import { Descriptor } from './s3-descriptor.js';
import { md5Hex } from './s3-digest.js';
import {
  checkPartList,
  checkPartSize,
  compareText,
  MIN_PART_SIZE,
  multipartEtag,
  newId,
  normalizedMeta,
  nowMillis,
  partNotFound,
  partRanges,
  S3Error,
  trimQuotes,
  validateBucketName,
  validateKey,
  WriteCondition,
} from './s3-store.js';

export const ROOT_NAME = 's3:buckets';
export const BUCKET_PREFIX = 's3:bucket:';
export const OBJECT_PREFIX = 's3:object:';
export const UPLOAD_PREFIX = 's3:upload:';
export const DESCRIPTOR_PREFIX = 's3:d:';
export const BLOB_PREFIX = 's3:blob:';

/** Runs `body`, every error it throws an `S3Error`. */
async function guarded(body) {
  try {
    return await body();
  } catch (error) {
    throw S3Error.from(error);
  }
}

/** An S3 store over any `NamedTypeLinks` and any blob store. */
export class LinksObjectStore {
  #links;
  #blobs;
  #minPartSize = MIN_PART_SIZE;
  /** Blobs whose last link went away in the running request. */
  #released = new Set();
  /** The request running last: the next one starts once it settles. */
  #queue = Promise.resolve();

  constructor(links, blobs) {
    this.#links = new UndoableLinksDecorator(links);
    this.#blobs = blobs;
  }

  /** The smallest part but the last of a multipart upload (5 MiB in S3). */
  withMinPartSize(size) {
    this.#minPartSize = size;
    return this;
  }

  links() {
    return this.#links.inner();
  }

  blobs() {
    return this.#blobs;
  }

  /**
   * Deletes the blobs no link names: what a crash between writing a blob and
   * committing its links leaves. Returns how many went.
   */
  collectGarbage() {
    return this.#exclusive(async () => {
      let collected = 0;
      for (const id of await this.#blobs.list()) {
        if (this.#named(`${BLOB_PREFIX}${id}`) == null) {
          await this.#blobs.delete(id);
          collected += 1;
        }
      }
      return collected;
    });
  }

  /** Runs `body` once the requests before it settled, its errors `S3Error`s. */
  #exclusive(body) {
    const result = this.#queue.then(() => guarded(body));
    this.#queue = result.catch(() => {});
    return result;
  }

  #named(name) {
    return this.#links.getByName(name) ?? null;
  }

  #nameOf(id) {
    return this.#links.getName(id);
  }

  #point(name) {
    return this.#links.getOrCreateNamed(name);
  }

  #connect(source, target) {
    return this.#links.tryGetOrCreate(source, target);
  }

  /**
   * Deletes the link `(source target)`, if any. A point is never asked for
   * (`source` and `target` always differ), so no point is deleted here.
   */
  #disconnect(source, target) {
    const edge = this.#links.search(source, target);
    if (edge != null) this.#links.delete(edge);
  }

  /** The ends of the links from `source`, but the point itself. */
  #targets(source) {
    return this.#links
      .queryLinks(null, source, null)
      .filter((value) => value.index !== source)
      .map((value) => value.target);
  }

  #used(target) {
    return this.#links.queryLinks(null, null, target).some((value) => value.index !== target);
  }

  /** The named targets of `source` whose names start with `prefix`: `[point, rest]`. */
  #namedTargets(source, prefix) {
    const found = [];
    for (const target of this.#targets(source)) {
      const name = this.#nameOf(target);
      if (name != null && name.startsWith(prefix)) found.push([target, name.slice(prefix.length)]);
    }
    return found;
  }

  #descriptors(entity) {
    return this.#namedTargets(entity, DESCRIPTOR_PREFIX).map(([point, text]) => [
      point,
      Descriptor.decode(text),
    ]);
  }

  #descriptor(entity, kind) {
    return (
      this.#descriptors(entity).find(([, descriptor]) => descriptor.get('kind') === kind) ?? null
    );
  }

  #attach(entity, descriptor) {
    const point = this.#point(`${DESCRIPTOR_PREFIX}${descriptor.encode()}`);
    this.#connect(entity, point);
    for (const part of descriptor.parts()) {
      const blob = this.#point(`${BLOB_PREFIX}${part.blob}`);
      this.#connect(point, blob);
      this.#released.delete(part.blob);
    }
  }

  #deletePoint(point) {
    this.#links.removeName(point);
    this.#links.delete(point);
  }

  #detach(entity, point) {
    this.#disconnect(entity, point);
    if (this.#used(point)) return;
    for (const [blob, id] of this.#namedTargets(point, BLOB_PREFIX)) {
      this.#disconnect(point, blob);
      if (!this.#used(blob)) {
        this.#deletePoint(blob);
        this.#released.add(id);
      }
    }
    this.#deletePoint(point);
  }

  /** Deletes an entity point with its descriptors and its link from `owner`. */
  #removeEntity(owner, entity) {
    for (const [point] of this.#descriptors(entity)) this.#detach(entity, point);
    this.#disconnect(owner, entity);
    this.#deletePoint(entity);
  }

  /**
   * Runs `body` as one request: links undone on failure, saved on success,
   * and the blobs it left unnamed deleted after the commit.
   */
  async #transaction(written, body) {
    this.#released.clear();
    this.#links.begin();
    let value;
    try {
      value = body();
      this.#links.save();
    } catch (error) {
      this.#links.rollback();
      this.#released.clear();
      for (const id of written) {
        if (this.#named(`${BLOB_PREFIX}${id}`) == null) await this.#blobs.delete(id);
      }
      throw error;
    }
    this.#links.commit();
    const released = [...this.#released].sort(compareText);
    this.#released.clear();
    for (const id of released) await this.#blobs.delete(id);
    return value;
  }

  #root() {
    return this.#point(ROOT_NAME);
  }

  #bucket(bucket) {
    const point = this.#named(`${BUCKET_PREFIX}${bucket}`);
    if (point == null) throw S3Error.noSuchBucket();
    return point;
  }

  #object(bucket, key) {
    return this.#named(`${OBJECT_PREFIX}${bucket}/${key}`);
  }

  #objectInfo(object, key) {
    const found = this.#descriptor(object, 'object');
    if (found === null) throw S3Error.internal('an object has no metadata');
    return found[1].toObject(key);
  }

  #current(bucket, key) {
    this.#bucket(bucket);
    const object = this.#object(bucket, key);
    return object == null ? null : this.#objectInfo(object, key);
  }

  /** Makes `info` the version of `bucket/key`, inside a transaction. */
  #storeVersion(bucket, info) {
    const owner = this.#bucket(bucket);
    const object = this.#point(`${OBJECT_PREFIX}${bucket}/${info.key}`);
    this.#connect(owner, object);
    const previous = this.#descriptors(object);
    const descriptor = Descriptor.ofObject(info);
    this.#attach(object, descriptor);
    const current = `${DESCRIPTOR_PREFIX}${descriptor.encode()}`;
    for (const [point] of previous) {
      if (this.#nameOf(point) !== current) this.#detach(object, point);
    }
  }

  #upload(bucket, key, uploadId) {
    this.#bucket(bucket);
    const upload = this.#named(`${UPLOAD_PREFIX}${bucket}/${uploadId}`);
    if (upload == null) throw S3Error.noSuchUpload();
    const found = this.#descriptor(upload, 'upload');
    if (found === null || found[1].get('key') !== key) throw S3Error.noSuchUpload();
    return [upload, found[1]];
  }

  #partsOf(upload) {
    return this.#descriptors(upload)
      .filter(([, descriptor]) => descriptor.get('kind') === 'part')
      .sort(([, left], [, right]) => left.number('part') - right.number('part'));
  }

  async #readParts(parts, range) {
    const total = parts.reduce((sum, part) => sum + part.size, 0);
    const [start, end] = range ?? [0, total];
    const chunks = [];
    for (const [index, from, to] of partRanges(parts, start, end)) {
      const whole = from === 0 && to === parts[index].size;
      chunks.push(await this.#blobs.get(parts[index].blob, whole ? null : [from, to]));
    }
    return Buffer.concat(chunks);
  }

  #created(point) {
    return this.#descriptor(point, 'bucket')?.[1].number('created') ?? 0;
  }

  minPartSize() {
    return this.#minPartSize;
  }

  /** Maintains the blob store (the scrub of erasure-coded blobs). */
  maintain() {
    return this.#exclusive(() => this.#blobs.maintain());
  }

  async listBuckets() {
    return this.#exclusive(async () => {
      const root = this.#named(ROOT_NAME);
      if (root == null) return [];
      return this.#namedTargets(root, BUCKET_PREFIX)
        .map(([point, name]) => ({ name, created: this.#created(point) }))
        .sort((left, right) => compareText(left.name, right.name));
    });
  }

  async createBucket(bucket) {
    return this.#exclusive(async () => {
      validateBucketName(bucket);
      if (this.#named(`${BUCKET_PREFIX}${bucket}`) != null) throw S3Error.bucketExists();
      await this.#transaction([], () => {
        const root = this.#root();
        const point = this.#point(`${BUCKET_PREFIX}${bucket}`);
        this.#connect(root, point);
        this.#attach(point, new Descriptor().with('kind', 'bucket').with('created', nowMillis()));
      });
    });
  }

  async deleteBucket(bucket) {
    return this.#exclusive(async () => {
      const point = this.#bucket(bucket);
      if (
        this.#namedTargets(point, OBJECT_PREFIX).length > 0 ||
        this.#namedTargets(point, UPLOAD_PREFIX).length > 0
      ) {
        throw S3Error.bucketNotEmpty();
      }
      await this.#transaction([], () => this.#removeEntity(this.#root(), point));
    });
  }

  async headBucket(bucket) {
    return this.#exclusive(() => ({ name: bucket, created: this.#created(this.#bucket(bucket)) }));
  }

  async putObject(bucket, key, data, meta, condition) {
    return this.#exclusive(async () => {
      validateKey(key);
      condition.check(this.#current(bucket, key));
      const blob = await this.#blobs.put(data);
      const info = {
        key,
        size: data.length,
        etag: md5Hex(data),
        lastModified: nowMillis(),
        meta: normalizedMeta(meta),
        parts: [{ blob, size: data.length }],
      };
      await this.#transaction([blob], () => this.#storeVersion(bucket, info));
      return info;
    });
  }

  #existing(bucket, key) {
    const info = this.#current(bucket, key);
    if (info === null) throw S3Error.noSuchKey();
    return info;
  }

  async headObject(bucket, key) {
    return this.#exclusive(() => this.#existing(bucket, key));
  }

  async readObject(bucket, key, range = null) {
    return this.#exclusive(async () => {
      const info = this.#existing(bucket, key);
      return [info, await this.#readParts(info.parts, range)];
    });
  }

  /**
   * Copies `sourceBucket/sourceKey` to `bucket/key` with the metadata `meta`
   * without touching the bytes: the copy names the blobs of the source and
   * keeps its ETag. `condition` applies to the destination.
   */
  async copyObject(
    sourceBucket,
    sourceKey,
    bucket,
    key,
    meta,
    condition = WriteCondition.always(),
  ) {
    return this.#exclusive(async () => {
      validateKey(key);
      const source = this.#existing(sourceBucket, sourceKey);
      condition.check(this.#current(bucket, key));
      const info = {
        key,
        size: source.size,
        etag: source.etag,
        lastModified: nowMillis(),
        meta: normalizedMeta(meta),
        parts: source.parts,
      };
      await this.#transaction([], () => this.#storeVersion(bucket, info));
      return info;
    });
  }

  async deleteObject(bucket, key) {
    return this.#exclusive(async () => {
      const owner = this.#bucket(bucket);
      const object = this.#object(bucket, key);
      if (object == null) return;
      await this.#transaction([], () => this.#removeEntity(owner, object));
    });
  }

  async listObjects(bucket, prefix) {
    return this.#exclusive(async () => {
      const owner = this.#bucket(bucket);
      return this.#namedTargets(owner, `${OBJECT_PREFIX}${bucket}/${prefix}`)
        .map(([point, rest]) => this.#objectInfo(point, `${prefix}${rest}`))
        .sort((left, right) => compareText(left.key, right.key));
    });
  }

  async createUpload(bucket, key, meta) {
    return this.#exclusive(async () => {
      validateKey(key);
      const owner = this.#bucket(bucket);
      const id = newId();
      const descriptor = new Descriptor()
        .with('kind', 'upload')
        .with('key', key)
        .with('initiated', nowMillis())
        .withMeta(normalizedMeta(meta));
      await this.#transaction([], () => {
        const upload = this.#point(`${UPLOAD_PREFIX}${bucket}/${id}`);
        this.#connect(owner, upload);
        this.#attach(upload, descriptor);
      });
      return id;
    });
  }

  async uploadPart(bucket, key, uploadId, number, data) {
    return this.#exclusive(async () => {
      if (!(number >= 1 && number <= 10000)) {
        throw S3Error.invalidArgument(
          'Part number must be an integer between 1 and 10000, inclusive.',
        );
      }
      const [upload] = this.#upload(bucket, key, uploadId);
      const blob = await this.#blobs.put(data);
      const etag = md5Hex(data);
      const descriptor = new Descriptor()
        .with('kind', 'part')
        .with('part', number)
        .with('etag', etag)
        .with('size', data.length)
        .with('modified', nowMillis())
        .withParts([{ blob, size: data.length }]);
      await this.#transaction([blob], () => {
        for (const [point, part] of this.#partsOf(upload)) {
          if (part.number('part') === number) this.#detach(upload, point);
        }
        this.#attach(upload, descriptor);
      });
      return etag;
    });
  }

  async listParts(bucket, key, uploadId) {
    return this.#exclusive(async () => {
      const [upload] = this.#upload(bucket, key, uploadId);
      return this.#partsOf(upload).map(([, part]) => ({
        number: part.number('part'),
        etag: part.get('etag') ?? '',
        size: part.number('size'),
        lastModified: part.number('modified'),
      }));
    });
  }

  async readPart(bucket, key, uploadId, number) {
    return this.#exclusive(async () => {
      const [upload] = this.#upload(bucket, key, uploadId);
      const found = this.#partsOf(upload).find(([, part]) => part.number('part') === number);
      if (found === undefined) throw S3Error.invalidPart('The part was not uploaded.');
      return await this.#readParts(found[1].parts(), null);
    });
  }

  async completeUpload(bucket, key, uploadId, parts) {
    return this.#exclusive(async () => {
      const [upload, descriptor] = this.#upload(bucket, key, uploadId);
      checkPartList(parts);
      const uploaded = this.#partsOf(upload);
      const layout = [];
      const etags = [];
      parts.forEach(([number, etag], at) => {
        const found = uploaded.find(([, part]) => part.number('part') === number);
        if (found === undefined) throw partNotFound();
        const part = found[1];
        const stored = part.get('etag') ?? '';
        if (trimQuotes(etag) !== stored) throw partNotFound();
        checkPartSize(at, parts.length, part.number('size'), this.#minPartSize);
        etags.push(stored);
        layout.push(...part.parts());
      });
      const info = {
        key,
        size: layout.reduce((sum, part) => sum + part.size, 0),
        etag: multipartEtag(etags),
        lastModified: nowMillis(),
        meta: descriptor.meta(),
        parts: layout,
      };
      const owner = this.#bucket(bucket);
      await this.#transaction([], () => {
        this.#storeVersion(bucket, info);
        this.#removeEntity(owner, upload);
      });
      return info;
    });
  }

  async abortUpload(bucket, key, uploadId) {
    return this.#exclusive(async () => {
      const [upload] = this.#upload(bucket, key, uploadId);
      const owner = this.#bucket(bucket);
      await this.#transaction([], () => this.#removeEntity(owner, upload));
    });
  }

  async listUploads(bucket) {
    return this.#exclusive(async () => {
      const owner = this.#bucket(bucket);
      const uploads = [];
      for (const [point, rest] of this.#namedTargets(owner, `${UPLOAD_PREFIX}${bucket}/`)) {
        const found = this.#descriptor(point, 'upload');
        if (found === null) continue;
        uploads.push({
          key: found[1].get('key') ?? '',
          uploadId: rest,
          initiated: found[1].number('initiated'),
        });
      }
      return uploads.sort(
        (left, right) => compareText(left.key, right.key) || left.initiated - right.initiated,
      );
    });
  }
}
