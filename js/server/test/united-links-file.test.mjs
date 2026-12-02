// The binary database of the C# CLI (united-links-file.js): reading the file
// it wrote, writing the file it reads, and LinkStorage keeping a binary
// database binary -- the cases of rust/src/united_links_file.rs.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { link } from '../src/link.js';
import { LinkStorage } from '../src/link-storage.js';
import { isUnited, parseUnited, unitedBytes } from '../src/united-links-file.js';
import { capture, scratchDirectory, traceLines } from './helpers/storage.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const image = (rows, allocated, unused) => ({
  links: rows.map(([index, source, target]) => link(index, source, target)),
  allocated,
  unused,
});
const rows = (storage) => storage.all().map((value) => [value.index, value.source, value.target]);

/** A united file of `allocated` items whose header has `free` and `firstFree`. */
function header(allocated, free, firstFree, items = allocated) {
  const bytes = Buffer.alloc((items + 1) * 32);
  bytes.writeUInt32LE(allocated, 0);
  bytes.writeUInt32LE(free, 8);
  bytes.writeUInt32LE(firstFree, 12);
  return bytes;
}

it('tells a binary database from text', () => {
  assert.equal(isUnited(fixture('csharp-united-u32.links')), true);
  assert.equal(isUnited(Buffer.from('(1 1 1)\n')), false);
  assert.equal(isUnited(Buffer.alloc(0)), false);
});

it('reads the links and the free list of a file the C# CLI wrote', () => {
  // `() ((1 1) (2 2) (3 3) (1 2) (2 1))`, `((2 1)) ()`, then `((3 3)) ()`.
  assert.deepEqual(
    parseUnited(fixture('csharp-united-u32.links')),
    image(
      [
        [1, 1, 1],
        [2, 2, 2],
        [4, 1, 2],
      ],
      4,
      [3],
    ),
  );
});

it('round-trips the links and the order of the free list', () => {
  const written = image(
    [
      [1, 1, 1],
      [3, 1, 4294967212],
      [6, 0, 0],
    ],
    6,
    [5, 2, 4],
  );
  const bytes = unitedBytes(written);
  assert.equal(bytes.length, 7 * 32);
  assert.deepEqual(parseUnited(bytes), written);
});

it('frees the holes the stack does not record below it', () => {
  // 0, an address past the end, a stored link and a repeat are not freed.
  const bytes = unitedBytes(image([[4, 4, 4]], 4, [0, 9, 4, 2, 2]));
  assert.deepEqual(parseUnited(bytes), image([[4, 4, 4]], 4, [1, 3, 2]));
  assert.deepEqual(parseUnited(unitedBytes(image([], 0, []))), image([], 0, []));
});

it('rejects a file that is not a united store', () => {
  const rejects = (bytes, message) => assert.throws(() => parseUnited(bytes), { message });
  rejects(Buffer.alloc(16), 'the file is shorter than its header');
  rejects(header(2, 0, 0, 0), 'the header counts 2 links but the file holds 0');
  rejects(header(2, 1, 0), 'the free list is broken at address 0');
  rejects(header(2, 1, 3), 'the free list is broken at address 3');
  const repeated = header(2, 2, 1);
  repeated.writeUInt32LE(1, 32 + 4);
  rejects(repeated, 'the free list is broken at address 1');
  const open = header(2, 1, 1);
  open.writeUInt32LE(2, 32 + 4);
  rejects(open, 'the free list does not close at address 1');
  rejects(header(2, 0, 1), 'the free list does not close at address 1');
});

it('opens a binary database, reuses its freed address and keeps it binary', () => {
  const path = join(scratchDirectory(), 'db.links');
  writeFileSync(path, fixture('csharp-united-u32.links'));
  const stderr = capture();
  const storage = new LinkStorage(path, { trace: true, stderr });
  assert.deepEqual(traceLines(stderr), [`[TRACE] Loaded 3 links from binary ${path}`]);
  assert.equal(storage.create(4, 1), 3);
  storage.save();
  const saved = readFileSync(path);
  assert.equal(isUnited(saved), true);
  assert.deepEqual(rows(new LinkStorage(path)), [
    [1, 1, 1],
    [2, 2, 2],
    [3, 4, 1],
    [4, 1, 2],
  ]);
  assert.deepEqual(
    saved,
    unitedBytes(
      image(
        [
          [1, 1, 1],
          [2, 2, 2],
          [3, 4, 1],
          [4, 1, 2],
        ],
        4,
        [],
      ),
    ),
  );
});

it('keeps a binary database with names as text, which has room for them', () => {
  const path = join(scratchDirectory(), 'db.links');
  writeFileSync(path, fixture('csharp-united-u32.links'));
  const storage = new LinkStorage(path);
  storage.setName(1, 'one');
  storage.save();
  assert.equal(isUnited(readFileSync(path)), false);
  assert.equal(new LinkStorage(path).getName(1), 'one');
});

it('reports a broken binary database', () => {
  const path = join(scratchDirectory(), 'db.links');
  writeFileSync(path, header(2, 1, 3));
  assert.throws(
    () => new LinkStorage(path),
    (error) =>
      error.message === `Invalid binary database: ${path}` &&
      error.cause.message === 'the free list is broken at address 3',
  );
});
