// Content-addressed blob stores: the bytes of objects, named by their
// SHA-256, so equal content is stored once and a write is idempotent. Port of
// rust/src/object_storage/blob.rs.
//
// A blob store has `put(data)` (its address), `get(id, range)` (the bytes
// `[start, end)` or all of them), `contains(id)`, `delete(id)` (an absent
// blob too) and `list()` (every address, sorted). The calls are synchronous.

import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import { debugStr } from './graphql-json.js';
import { sha256Hex } from './s3-digest.js';
import { compareText, newId } from './s3-store.js';

function slice(data, range) {
  if (range == null) return Buffer.from(data);
  const end = Math.min(range[1], data.length);
  const start = Math.min(range[0], end);
  return Buffer.from(data.subarray(start, end));
}

/** Blobs in RAM: for tests, caches and nodes whose disk is a RAM disk. */
export class MemoryBlobStore {
  #blobs = new Map();

  put(data) {
    const id = sha256Hex(data);
    if (!this.#blobs.has(id)) this.#blobs.set(id, Buffer.from(data));
    return id;
  }

  get(id, range = null) {
    const data = this.#blobs.get(id);
    if (data === undefined) throw new Error(`blob ${id} is missing`);
    return slice(data, range);
  }

  contains(id) {
    return this.#blobs.has(id);
  }

  delete(id) {
    this.#blobs.delete(id);
  }

  list() {
    return [...this.#blobs.keys()].sort(compareText);
  }
}

const isId = (id) => /^[0-9a-fA-F]{64}$/.test(id);

function validId(id) {
  if (!isId(id)) throw new Error(`${debugStr(id)} is not a blob address`);
}

/**
 * Blobs as files of a directory, `<dir>/<first two hex digits>/<sha256>`,
 * each written to a temporary file, synced and renamed into place, so a
 * crash leaves a whole blob or none.
 */
export class DirectoryBlobStore {
  #root;
  #sync = true;

  constructor(root) {
    this.#root = root;
  }

  /** Opens (creating) the directory `root`. */
  static open(root) {
    try {
      mkdirSync(join(root, 'tmp'), { recursive: true });
    } catch (error) {
      throw new Error(`cannot create ${root}`, { cause: error });
    }
    return new DirectoryBlobStore(root);
  }

  /**
   * Whether every blob is synced to the device before it counts as written
   * (on by default; off for RAM disks and throwaway stores).
   */
  withSync(sync) {
    this.#sync = sync;
    return this;
  }

  root() {
    return this.#root;
  }

  #path(id) {
    return join(this.#root, id.slice(0, 2), id);
  }

  put(data) {
    const id = sha256Hex(data);
    const path = this.#path(id);
    if (existsSync(path)) return id;
    const temporary = join(this.#root, 'tmp', `${id}.${newId()}`);
    const file = openSync(temporary, 'w');
    try {
      writeSync(file, data);
      if (this.#sync) fsyncSync(file);
    } finally {
      closeSync(file);
    }
    mkdirSync(join(this.#root, id.slice(0, 2)), { recursive: true });
    renameSync(temporary, path);
    return id;
  }

  get(id, range = null) {
    validId(id);
    let file;
    try {
      file = openSync(this.#path(id), 'r');
    } catch (error) {
      throw new Error(`blob ${id} is missing`, { cause: error });
    }
    try {
      if (range == null) return readFileSync(file);
      const length = fstatSync(file).size;
      const end = Math.min(range[1], length);
      const start = Math.min(range[0], end);
      const data = Buffer.alloc(end - start);
      return data.subarray(0, readSync(file, data, 0, data.length, start));
    } finally {
      closeSync(file);
    }
  }

  contains(id) {
    return isId(id) && existsSync(this.#path(id));
  }

  delete(id) {
    validId(id);
    rmSync(this.#path(id), { force: true });
  }

  list() {
    const ids = [];
    for (const shard of readdirSync(this.#root, { withFileTypes: true })) {
      if (shard.name === 'tmp' || !shard.isDirectory()) continue;
      for (const name of readdirSync(join(this.#root, shard.name))) {
        if (isId(name)) ids.push(name);
      }
    }
    return ids.sort(compareText);
  }
}
