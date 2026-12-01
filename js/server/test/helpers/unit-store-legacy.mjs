// Database files with trees deeper than a size-balanced tree of their size
// can be, as a writer that did not balance them could have left: an edit of
// `platform-trees` 0.3.6 that finds such an overlong path rebuilds the tree
// (Day–Stout–Warren) when the edit would change it, and leaves it as it is
// otherwise. The scenarios replay those cases through rust/examples/unit_store_trace.rs
// and test/helpers/unit-store-trace.mjs.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { UnitStore } from '../../src/unit-store.js';
import { AddressType, Field, Header } from '../../src/unit-store-memory.js';

/** The fields of the sources and of the targets tree. */
export const TREES = Object.freeze([
  {
    root: Header.RootAsSource,
    left: Field.LeftAsSource,
    right: Field.RightAsSource,
    size: Field.SizeAsSource,
  },
  {
    root: Header.RootAsTarget,
    left: Field.LeftAsTarget,
    right: Field.RightAsTarget,
    size: Field.SizeAsTarget,
  },
]);

/** A tree shape: `[node, left, right]`, an empty subtree being `null`. */
export const rightVine = (nodes) => nodes.reduceRight((right, node) => [node, null, right], null);
export const leftVine = (nodes) => nodes.reduce((left, node) => [node, left, null], null);

/** Writes `shape` into the `fields` of `memory`, returning its node count. */
function writeShape(memory, fields, shape) {
  if (shape === null) return 0;
  const [node, left, right] = shape;
  const size = 1 + writeShape(memory, fields, left) + writeShape(memory, fields, right);
  memory.set(node, fields.left, left === null ? 0 : left[0]);
  memory.set(node, fields.right, right === null ? 0 : right[0]);
  memory.set(node, fields.size, size);
  return size;
}

/** The shape of the tree of `fields` in `memory`. */
export function shapeOf(memory, fields, node = memory.get(0, fields.root)) {
  if (node === 0) return null;
  return [
    node,
    shapeOf(memory, fields, memory.get(node, fields.left)),
    shapeOf(memory, fields, memory.get(node, fields.right)),
  ];
}

/**
 * The bytes, without their trailing zero items, of a database of the links
 * `k: k k` for `k` from 1 to `count`, both trees in `shape`. Nodes are links
 * with keys in the order of their addresses, so any shape is a search tree
 * whose in-order walk lists them in that order. A link outside `shape` looks
 * held (its size is 1) but is in neither tree.
 */
export function legacyDatabase(count, shape, { u32 = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'unit-store-legacy-'));
  try {
    const path = join(directory, 'db.links');
    const store = UnitStore.open(path, { addressType: u32 ? AddressType.U32 : AddressType.U64 });
    for (let link = 1; link <= count; link++) store.createLink(link, link);
    for (const fields of TREES) {
      for (let link = 1; link <= count; link++) {
        store.memory.set(link, fields.left, 0);
        store.memory.set(link, fields.right, 0);
        store.memory.set(link, fields.size, 1);
      }
      writeShape(store.memory, fields, shape);
      store.memory.set(0, fields.root, shape[0]);
    }
    store.close();
    // Without its trailing zero items: a store zeroes a partial last item.
    const bytes = readFileSync(path);
    const item = store.memory.itemSize;
    let end = bytes.length;
    while (bytes[end - 1] === 0) end--;
    return bytes.subarray(0, Math.ceil(end / item) * item);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Five links in trees of height 5 (at most 3 for 5 nodes) and scripts that
 * find the overlong paths: a duplicate pair and a link the trees do not hold
 * past them (the trees stay as they are; a duplicate is not even a live
 * link then, as its source tree size is 0), then removals and insertions
 * that rebuild them, the replacement walk of a removal included.
 */
export const LEGACY_SCENARIOS = Object.freeze([
  {
    name: 'right vines',
    count: 6,
    shape: rightVine([1, 2, 3, 4, 5]),
    script: [
      'create 5 5     # a duplicate: the trees do not change',
      'delete 6       # held by neither tree: they do not change',
      'delete 4       # rebuilds both trees first',
      'create 9 9',
      '',
    ].join('\n'),
  },
  {
    name: 'left vines',
    count: 5,
    shape: leftVine([1, 2, 3, 4, 5]),
    script: ['create 1 0     # rebuilds the sources tree', 'create 0 1', 'delete 3', ''].join('\n'),
  },
  {
    name: 'a deep replacement',
    count: 5,
    shape: [2, [1, null, null], [5, [4, [3, null, null], null], null]],
    script: ['delete 2       # the walk to its replacement is overlong', 'create 9 9', ''].join(
      '\n',
    ),
  },
]);
