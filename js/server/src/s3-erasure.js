// Erasure coding: a blob store that cuts every blob into K data shards and M
// parity shards (Reed-Solomon over GF(2^8)) kept in K+M child stores, so any
// M of them can be lost (`--s3-erasure K+M`). Port of
// rust/src/object_storage/erasure.rs.
//
// The code, the shard frame and the addresses are shared by the Rust, C# and
// JavaScript clink (docs/case-studies/issue-216/features-spec.md, section 5),
// so a shard written by one is read by the others. A child that fails (a
// folder that was removed, a shard server that is down) counts as a missing
// shard: reads decode from the others, writes succeed while a quorum is
// stored, and the scrub rewrites what is missing.

import { isId } from './s3-blob.js';
import { sha256, sha256Hex } from './s3-digest.js';
import { compareText, nowMillis } from './s3-store.js';

const MAGIC = Buffer.from('clec', 'latin1');
const VERSION = 1;
/** The frame header: magic, version, K, M, index, length, SHA-256. */
export const HEADER = 48;

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

/** Multiplication in GF(2^8) with the polynomial `0x11d`. */
export const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/** The multiplicative inverse of a non-zero element. */
export const inv = (a) => EXP[255 - LOG[a]];

/** The parity rows: `C[i][j] = 1 / ((K + i) XOR j)`. */
export function cauchy(k, m) {
  const rows = [];
  for (let i = 0; i < m; i++) {
    const row = [];
    for (let j = 0; j < k; j++) row.push(inv((k + i) ^ j));
    rows.push(row);
  }
  return rows;
}

/** `out ^= coefficient * shard`, byte by byte. */
function addScaled(out, coefficient, shard) {
  if (coefficient === 0) return;
  const log = LOG[coefficient];
  for (let at = 0; at < out.length; at++) {
    const byte = shard[at];
    if (byte !== 0) out[at] ^= EXP[log + LOG[byte]];
  }
}

/** Cuts `data` into K zero-padded data shards and computes M parity shards. */
export function encode(data, k, m) {
  const size = Math.ceil(data.length / k);
  const shards = [];
  for (let j = 0; j < k; j++) {
    const shard = Buffer.alloc(size);
    const start = Math.min(j * size, data.length);
    const end = Math.min((j + 1) * size, data.length);
    Buffer.from(data.buffer, data.byteOffset + start, end - start).copy(shard);
    shards.push(shard);
  }
  for (const row of cauchy(k, m)) {
    const parity = Buffer.alloc(size);
    row.forEach((coefficient, j) => addScaled(parity, coefficient, shards[j]));
    shards.push(parity);
  }
  return shards;
}

/**
 * Inverts a K×K matrix (Gauss-Jordan). The rows are K distinct rows of
 * `[I; C]`, which a Cauchy code (MDS) always makes invertible.
 */
function invert(rows) {
  const k = rows.length;
  const a = rows.map((row, i) => [...row, ...Array.from({ length: k }, (_, j) => +(i === j))]);
  for (let column = 0; column < k; column++) {
    let pivot = column;
    while (a[pivot][column] === 0) pivot += 1;
    [a[column], a[pivot]] = [a[pivot], a[column]];
    const factor = inv(a[column][column]);
    a[column] = a[column].map((value) => mul(factor, value));
    for (let row = 0; row < k; row++) {
      const scale = a[row][column];
      if (row === column || scale === 0) continue;
      a[row] = a[row].map((value, at) => value ^ mul(scale, a[column][at]));
    }
  }
  return a.map((row) => row.slice(k));
}

/** Rebuilds `length` bytes from any K shards (`[index, bytes]`). */
export function decode(available, k, m, length) {
  const chosen = [];
  for (const shard of [...available].sort((left, right) => left[0] - right[0])) {
    if (chosen.length < k && !chosen.some(([index]) => index === shard[0])) chosen.push(shard);
  }
  if (chosen.length < k) throw new Error(`only ${chosen.length} of ${k} shards are readable`);
  const parity = cauchy(k, m);
  const rows = chosen.map(([index]) =>
    index < k ? Array.from({ length: k }, (_, j) => +(j === index)) : parity[index - k],
  );
  const inverse = invert(rows);
  const size = chosen[0][1].length;
  const data = Buffer.alloc(size * k);
  inverse.forEach((row, piece) => {
    const out = data.subarray(piece * size, (piece + 1) * size);
    row.forEach((coefficient, at) => addScaled(out, coefficient, chosen[at][1]));
  });
  return data.subarray(0, length);
}

/** The stored shard: the 48-byte header, then the bytes. */
export function frame(shard, k, m, index, length) {
  const header = Buffer.alloc(16);
  MAGIC.copy(header);
  header.set([VERSION, k, m, index], 4);
  header.writeBigUInt64BE(BigInt(length), 8);
  return Buffer.concat([header, sha256(shard), shard]);
}

/**
 * `[shard, length]` of a frame whose header matches and whose checksum
 * holds; `null` otherwise.
 */
export function unframe(framed, k, m, index) {
  if (
    framed.length < HEADER ||
    !framed.subarray(0, 4).equals(MAGIC) ||
    !framed.subarray(4, 8).equals(Buffer.from([VERSION, k, m, index]))
  ) {
    return null;
  }
  const length = framed.readBigUInt64BE(8);
  const shard = framed.subarray(HEADER);
  const expected = (length + BigInt(k) - 1n) / BigInt(k);
  if (BigInt(shard.length) !== expected || !sha256(shard).equals(framed.subarray(16, HEADER))) {
    return null;
  }
  return [Buffer.from(shard), Number(length)];
}

const message = (error) => error.message;

/** Writes a warning line to standard error. */
export const warn = (text) => process.stderr.write(`warning: ${text}\n`);

/** A blob store spread over K+M child stores. */
export class ErasureBlobStore {
  #k;
  #m;
  #children;
  #scrubEvery = 3600000;
  #scrubbed = nowMillis();
  #log;

  /** K data and M parity shards in `children` (exactly K+M of them). */
  constructor(k, m, children, { log = warn } = {}) {
    if (!(k >= 1 && m >= 0 && k + m <= 255)) {
      throw new Error('--s3-erasure K+M needs 1 <= K and K+M <= 255.');
    }
    if (children.length !== k + m) {
      throw new Error(`--s3-erasure ${k}+${m} needs ${k + m} --s3-shard, not ${children.length}.`);
    }
    this.#k = k;
    this.#m = m;
    this.#children = children;
    this.#log = log;
  }

  /** How often, in milliseconds, `maintain` reads every blob and heals it. */
  withScrubEvery(millis) {
    this.#scrubEvery = millis;
    return this;
  }

  children() {
    return this.#children;
  }

  #quorum() {
    return this.#k === this.#m ? this.#k + 1 : this.#k;
  }

  /** Reads shard `index`: `[bytes, length]`, `null` when it is missing, damaged or unreachable. */
  async #readShard(id, index) {
    try {
      const framed = await this.#children[index].get(`${id}.${index}`, null);
      return unframe(Buffer.from(framed), this.#k, this.#m, index);
    } catch {
      return null;
    }
  }

  /** The whole blob, rewriting the shards found lost or damaged; `heal` checks every shard. */
  async #read(id, heal) {
    if (!isId(id) || id.includes('.')) throw new Error(`"${id}" is not a blob address`);
    const k = this.#k;
    const total = k + this.#m;
    const good = [];
    const bad = [];
    let length = null;
    const take = (index, shard) => {
      if (shard !== null && (length === null || length === shard[1])) {
        length = shard[1];
        good.push([index, shard[0]]);
      } else {
        bad.push(index);
      }
    };
    for (let index = 0; index < k; index++) take(index, await this.#readShard(id, index));
    let next = k;
    for (; good.length < k && next < total; next++) take(next, await this.#readShard(id, next));
    if (good.length < k) throw new Error(`only ${good.length} of ${k} shards are readable`);
    const data = decode(good, k, this.#m, length);
    if (sha256Hex(data) !== id.toLowerCase())
      throw new Error(`blob ${id} does not match its address`);
    if (heal) {
      for (let index = next; index < total; index++) {
        if ((await this.#readShard(id, index)) === null) bad.push(index);
      }
    }
    if (bad.length > 0) {
      const shards = encode(data, k, this.#m);
      for (const index of bad) {
        try {
          await this.#children[index].putAt(
            `${id}.${index}`,
            frame(shards[index], k, this.#m, index, length),
          );
          this.#log(`erasure: rewrote shard ${index} of blob ${id}`);
        } catch (error) {
          this.#log(`erasure: cannot heal shard ${index} of blob ${id}: ${message(error)}`);
        }
      }
    }
    return data;
  }

  async put(data) {
    const id = sha256Hex(data);
    const shards = encode(data, this.#k, this.#m);
    const written = [];
    let failure = null;
    for (const [index, shard] of shards.entries()) {
      try {
        await this.#children[index].putAt(
          `${id}.${index}`,
          frame(shard, this.#k, this.#m, index, data.length),
        );
        written.push(index);
      } catch (error) {
        failure = error;
      }
    }
    if (written.length < this.#quorum()) {
      for (const index of written) {
        try {
          await this.#children[index].delete(`${id}.${index}`);
        } catch {
          // Best effort: the shard is garbage either way.
        }
      }
      throw new Error(
        `only ${written.length} of ${shards.length} shards were stored (at least ${this.#quorum()} are needed): ${message(failure)}`,
      );
    }
    if (failure !== null) {
      this.#log(`erasure: blob ${id} is missing a shard until the scrub: ${message(failure)}`);
    }
    return id;
  }

  /** Stores `data` under `id` exactly, which must be its address. */
  async putAt(id, data) {
    const stored = await this.put(data);
    if (stored !== id.toLowerCase()) throw new Error(`blob ${id} does not match its address`);
  }

  async get(id, range = null) {
    const data = await this.#read(id, false);
    if (range == null) return data;
    const end = Math.min(range[1], data.length);
    return data.subarray(Math.min(range[0], end), end);
  }

  async contains(id) {
    if (!isId(id) || id.includes('.')) return false;
    let found = 0;
    for (const [index, child] of this.#children.entries()) {
      try {
        if (await child.contains(`${id}.${index}`)) found += 1;
      } catch {
        // An unreachable child holds nothing that can be read now.
      }
      if (found >= this.#k) return true;
    }
    return false;
  }

  /** Deletes every shard it can reach; an unreachable child keeps garbage the next collection removes. */
  async delete(id) {
    if (!isId(id) || id.includes('.')) throw new Error(`"${id}" is not a blob address`);
    for (const [index, child] of this.#children.entries()) {
      try {
        await child.delete(`${id}.${index}`);
      } catch (error) {
        this.#log(`erasure: cannot delete shard ${index} of blob ${id}: ${message(error)}`);
      }
    }
  }

  /** The distinct blob addresses of the shards of every reachable child. */
  async list() {
    const ids = new Set();
    let listed = 0;
    let failure = null;
    for (const child of this.#children) {
      try {
        for (const name of await child.list()) {
          const dot = name.indexOf('.');
          if (dot === 64 && isId(name)) ids.add(name.slice(0, dot).toLowerCase());
        }
        listed += 1;
      } catch (error) {
        failure = error;
      }
    }
    if (listed === 0 && failure !== null) throw failure;
    return [...ids].sort(compareText);
  }

  async maintain() {
    for (const child of this.#children) {
      try {
        await child.maintain();
      } catch (error) {
        this.#log(`erasure: a shard store failed its maintenance: ${message(error)}`);
      }
    }
    const now = nowMillis();
    if (now - this.#scrubbed < this.#scrubEvery) return;
    this.#scrubbed = now;
    await this.scrub();
  }

  /** Reads every blob and rewrites its lost or damaged shards now. */
  async scrub() {
    for (const id of await this.list()) {
      try {
        await this.#read(id, true);
      } catch (error) {
        this.#log(`erasure: scrub cannot read blob ${id}: ${message(error)}`);
      }
    }
  }
}
