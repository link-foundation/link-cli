// Guard an inverse using the actual row and name images left by the forward query.
const EMPTY = Object.freeze({ row: null, name: null });

export function capture(tx) {
  const snapshot = new Map();
  for (const { index, source, target } of tx.allLinks()) {
    snapshot.set(index, { row: [source, target], name: null });
  }
  for (const [index, name] of tx.storage.captureNames()) {
    snapshot.set(index, { row: snapshot.get(index)?.row ?? null, name });
  }
  return snapshot;
}

function samePair(left, right) {
  return (
    left === right ||
    (left !== null && right !== null && left[0] === right[0] && left[1] === right[1])
  );
}

function same(left, right) {
  return samePair(left.row, right.row) && left.name === right.name;
}

export function changes(before, after) {
  const indexes = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a - b);
  return indexes.flatMap((index) => {
    const left = before.get(index) ?? EMPTY;
    const right = after.get(index) ?? EMPTY;
    return same(left, right) ? [] : [{ index, before: left, after: right }];
  });
}

export function losesIdentity({ before, after }) {
  return before.row !== null && after.row === null;
}

function protectReferences(before, after) {
  const removed = new Set();
  for (const [index, image] of before) {
    if (image.row !== null && (after.get(index)?.row ?? null) === null) removed.add(index);
  }
  for (const [index, { row }] of after) {
    if (row !== null && (removed.has(row[0]) || removed.has(row[1]))) {
      throw new Error(`Rollback would remove a link still referenced by link ${index}.`);
    }
  }
}

export function reverse(tx, storage, processor, applied) {
  const current = capture(tx);
  for (const change of applied.changes) {
    if (!same(current.get(change.index) ?? EMPTY, change.after)) {
      throw new Error(`Rollback conflict at link ${change.index}.`);
    }
  }
  if (applied.down !== null) {
    processor.processQuery(storage, applied.down);
    const after = capture(tx);
    const touched = new Set(applied.changes.map(({ index }) => index));
    for (const change of changes(current, after)) {
      if (!same(change.before, EMPTY) && !touched.has(change.index)) {
        throw new Error(`Explicit rollback would change unrelated link ${change.index}.`);
      }
    }
    protectReferences(current, after);
    return;
  }
  const desired = new Map(current);
  for (const { index, before } of applied.changes) {
    if (same(before, EMPTY)) desired.delete(index);
    else desired.set(index, before);
  }
  protectReferences(current, desired);
  for (const { index, before, after } of applied.changes) {
    if (!samePair(before.row, after.row) && after.row !== null) storage.update(index, 0, 0);
    if (before.name !== after.name && after.name !== null) storage.removeName(index);
  }
  for (const { index, before, after } of applied.changes) {
    if (before.row === null && after.row !== null) storage.delete(index);
  }
  for (const { index, before, after } of applied.changes) {
    if (before.row !== null && !samePair(before.row, after.row))
      storage.update(index, ...before.row);
    if (before.name !== null && before.name !== after.name) storage.setName(index, before.name);
  }
  if (changes(desired, capture(tx)).length !== 0) {
    throw new Error('Rollback conflicts with existing links or names.');
  }
}
