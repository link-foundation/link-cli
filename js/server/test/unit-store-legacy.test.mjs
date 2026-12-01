// Trees deeper than a size-balanced tree of their size can be (see
// helpers/unit-store-legacy.mjs): an edit that finds such a path rebuilds
// the tree before it changes it, as `platform-trees` 0.3.6 does, and leaves
// it as it is when the edit changes nothing. The bytes are checked against
// Rust by the golden scenario u64-legacy and by the differential tests.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { AddressType } from '../src/unit-store-memory.js';
import { UnitStore } from '../src/unit-store.js';
import { LEGACY_SCENARIOS, legacyDatabase, shapeOf, TREES } from './helpers/unit-store-legacy.mjs';
import { scratchDirectory } from './helpers/storage.mjs';
import { trace } from './helpers/unit-store-trace.mjs';

/** The fewest nodes a size-balanced tree of `height` levels has. */
function minimumNodes(height) {
  const bounds = [0, 1];
  while (bounds.length <= height) bounds.push(bounds.at(-1) + bounds.at(-2) + 1);
  return bounds[height];
}

/** Checks the sizes of the tree below `node`, returning its size and height. */
function measure(memory, fields, node) {
  if (node === 0) return { size: 0, height: 0 };
  const left = measure(memory, fields, memory.get(node, fields.left));
  const right = measure(memory, fields, memory.get(node, fields.right));
  const size = left.size + right.size + 1;
  assert.equal(memory.get(node, fields.size), size, `the size of ${node}`);
  return { size, height: Math.max(left.height, right.height) + 1 };
}

/** The in-order nodes of the tree below `node`. */
const inOrder = (shape) =>
  shape === null ? [] : [...inOrder(shape[1]), shape[0], ...inOrder(shape[2])];

/** The output and the trees of a `scenario` database after `script`. */
function replayed({ count, shape }, script, u32) {
  const database = join(scratchDirectory(), 'db.links');
  writeFileSync(database, legacyDatabase(count, shape, { u32 }));
  const lines = trace(database, script, { u32 });
  const store = UnitStore.open(database, { addressType: u32 ? AddressType.U32 : AddressType.U64 });
  try {
    return { lines, trees: TREES.map((fields) => shapeOf(store.memory, fields)) };
  } finally {
    store.close();
  }
}

describe('trees an older writer left too deep', () => {
  for (const u32 of [false, true]) {
    for (const scenario of LEGACY_SCENARIOS) {
      it(`are rebuilt by the edits that need it: ${scenario.name}${u32 ? ' (u32)' : ''}`, () => {
        const database = join(scratchDirectory(), 'db.links');
        writeFileSync(database, legacyDatabase(scenario.count, scenario.shape, { u32 }));
        const lines = trace(database, scenario.script, { u32 });
        assert.match(lines.at(-1), /^count \d+$/);
        const addressType = u32 ? AddressType.U32 : AddressType.U64;
        const store = UnitStore.open(database, { addressType });
        try {
          for (const fields of TREES) {
            const shape = shapeOf(store.memory, fields);
            const nodes = inOrder(shape);
            const keys = nodes.map((node) => store.linkAt(node));
            const sorted = keys.toSorted((first, second) =>
              fields === TREES[0]
                ? first.source - second.source || first.target - second.target
                : first.target - second.target || first.source - second.source,
            );
            assert.deepEqual(keys, sorted);
            const { size, height } = measure(
              store.memory,
              fields,
              store.memory.get(0, fields.root),
            );
            assert.equal(size, nodes.length);
            assert.ok(size >= minimumNodes(height), `${size} nodes in ${height} levels`);
          }
        } finally {
          store.close();
        }
      });
    }
  }

  it('stay as they are when an edit past the overlong path changes nothing', () => {
    const [vines] = LEGACY_SCENARIOS;
    const unchanged = replayed(vines, 'create 5 5\ndelete 6\n', false);
    assert.deepEqual(unchanged.lines, ['7', '6 6 6', 'count 6']);
    assert.deepEqual(unchanged.trees, [vines.shape, vines.shape]);
    const rebuilt = replayed(vines, 'delete 4\n', false);
    assert.deepEqual(rebuilt.trees, [
      [3, [2, [1, null, null], null], [5, null, null]],
      [3, [2, [1, null, null], null], [5, null, null]],
    ]);
  });
});
