// The binary database file of the C# CLI (rust/src/united_links_file.rs), so
// a `--db` it wrote opens here and stays readable to it after a save.
//
// `Foundation.Data.Doublets.Cli` keeps its links in a `UnitedMemoryLinks<uint>`
// file, the layout `doublets::unit::Store<u32>` maps: item 0 is the header and
// item `i` the link at address `i`, eight little-endian `u32` words each. The
// freed addresses form a circular list threaded through the freed items
// (source is the previous item, target the next) from the header's first free
// item, the one handed out next. The C# store truncates the file to its
// allocated items when it closes, and so does `unitedBytes`.
import { link } from './link.js';
import { UnitStore } from './unit-store.js';
import { AddressType, Field, Header, HeapUnitMemory } from './unit-store-memory.js';

/** Bytes in one item, the header or a link: eight `u32` words. */
const ITEM = 32;

/**
 * Whether `bytes` are a united (binary) file rather than text rows: the
 * header has words that are zero in every store below 2^24 links, and a text
 * database never contains a NUL byte.
 */
export const isUnited = (bytes) => bytes.subarray(0, ITEM * 2).includes(0);

/**
 * The links, allocator end and freed-address stack (most recently freed
 * last) of the united file `bytes`; throws when it is not one.
 */
export function parseUnited(bytes) {
  const word = (item, field) => bytes.readUInt32LE(item * ITEM + field * 4);
  if (bytes.length < ITEM) throw new Error('the file is shorter than its header');
  const allocated = word(0, Header.Allocated);
  const stored = Math.floor(bytes.length / ITEM) - 1;
  if (stored < allocated) {
    throw new Error(`the header counts ${allocated} links but the file holds ${stored}`);
  }
  const free = word(0, Header.Free);
  const firstFree = word(0, Header.FirstFree);
  const freed = new Set();
  let current = firstFree;
  for (let step = 0; step < free; step++) {
    if (current === 0 || current > allocated || freed.has(current)) {
      throw new Error(`the free list is broken at address ${current}`);
    }
    freed.add(current);
    current = word(current, Field.Target);
  }
  if ((free !== 0 && current !== firstFree) || (free === 0 && firstFree !== 0)) {
    throw new Error(`the free list does not close at address ${firstFree}`);
  }
  const links = [];
  for (let index = 1; index <= allocated; index++) {
    if (!freed.has(index)) {
      links.push(link(index, word(index, Field.Source), word(index, Field.Target)));
    }
  }
  return { links, allocated, unused: [...freed].reverse() };
}

/**
 * The united file of `image` as the upstream store builds it: every address
 * up to `allocated` created, the links set, then the addresses no link
 * occupies freed -- those the stack does not record lowest first, then the
 * stack from its bottom, so the address it would pop heads the free list.
 */
export function unitedBytes({ links, allocated, unused }) {
  const memory = new HeapUnitMemory(AddressType.U32);
  const store = new UnitStore(memory);
  const occupied = new Set();
  for (let address = 0; address < allocated; address++) store.create();
  for (const value of links) {
    occupied.add(value.index);
    if (value.source !== 0 || value.target !== 0) {
      store.update(value.index, value.source, value.target);
    }
  }
  const recorded = unused.filter(
    (address) =>
      address > 0 && address <= allocated && !occupied.has(address) && occupied.add(address),
  );
  for (let address = 1; address <= allocated; address++) {
    if (!occupied.has(address)) store.delete(address);
  }
  for (const address of recorded) store.delete(address);
  const bytes = Buffer.alloc((allocated + 1) * ITEM);
  for (let item = 0; item <= allocated; item++) {
    for (let field = 0; field < 8; field++) {
      bytes.writeUInt32LE(memory.get(item, field), item * ITEM + field * 4);
    }
  }
  return bytes;
}
