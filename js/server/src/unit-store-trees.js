// The two size-balanced trees and the free list of a doublets unit store:
// `LinksSourcesRecursionlessSizeBalancedTree`,
// `LinksTargetsRecursionlessSizeBalancedTree` and `UnusedLinks` of `doublets`
// 0.21 (src/mem/unit/generic/), over `IterativeSizeBalancedTree`,
// `RecursiveSizeBalancedTree` and `AbsoluteCircularLinkedList` of
// `platform-trees` 0.3.6, which keeps the trees balanced with Chen's
// Maintain (src/trees/balance.rs and iterative_size_balanced_tree.rs).
//
// Every link with a non-null source is a node of the sources tree, ordered
// by `(source, target)`, and every link with a non-null target a node of the
// targets tree, ordered by `(target, source)`; the left, right and size of a
// node are three fields of its own `LinkPart`. The roots are header fields.
// A freed address is an element of a circular list whose previous and next
// pointers are the `source` and `target` of its item.
//
// Rust names a child slot by its parent and side (`Position`) and returns
// subtree roots from its rotations; so does this port. The steps are the
// upstream ones, in the same order, so the same operations leave the same
// bytes.
import { Field, Header } from './unit-store-memory.js';

/** The fields one of the two trees uses. */
const SOURCES = Object.freeze({
  root: Header.RootAsSource,
  base: Field.Source,
  other: Field.Target,
  left: Field.LeftAsSource,
  right: Field.RightAsSource,
  size: Field.SizeAsSource,
});

const TARGETS = Object.freeze({
  root: Header.RootAsTarget,
  base: Field.Target,
  other: Field.Source,
  left: Field.LeftAsTarget,
  right: Field.RightAsTarget,
  size: Field.SizeAsTarget,
});

/** The two sides of a node, `Side` of `balance.rs`; `1 - side` is the opposite one. */
const LEFT = 0;
const RIGHT = 1;

/** The failures of an edit attempt, `EditError` of `balance.rs`; a result is never negative. */
const UNCHANGED = -1;
const OVERLONG = -2;

/**
 * `MIN_NODES[h]`, the fewest nodes a size-balanced tree of height `h` has:
 * `Fibonacci(h + 2) - 1`, while it stays an exact JavaScript number.
 */
const MIN_NODES = [0, 1];
while (MIN_NODES.at(-1) <= Number.MAX_SAFE_INTEGER) {
  MIN_NODES.push(MIN_NODES.at(-1) + MIN_NODES.at(-2) + 1);
}

/**
 * `balance::maximum_balanced_height`: the most levels a size-balanced tree
 * of `size` nodes can have.
 */
const maximumBalancedHeight = (size) => {
  let height = 0;
  while (MIN_NODES[height + 1] <= size) height += 1;
  return height;
};

/** `(firstBase, firstOther) < (secondBase, secondOther)`. */
const isLeft = (firstBase, firstOther, secondBase, secondOther) =>
  firstBase < secondBase || (firstBase === secondBase && firstOther < secondOther);

/** `(firstBase, firstOther) > (secondBase, secondOther)`. */
const isRight = (firstBase, firstOther, secondBase, secondOther) =>
  firstBase > secondBase || (firstBase === secondBase && firstOther > secondOther);

/**
 * A recursionless size-balanced tree of links. `link(index)` turns an
 * address into the link a read handler receives.
 */
export class LinksTree {
  constructor(memory, fields, link) {
    this.memory = memory;
    this.fields = fields;
    this.link = link;
  }

  /** The sources tree of `memory`. */
  static sources(memory, link) {
    return new LinksTree(memory, SOURCES, link);
  }

  /** The targets tree of `memory`. */
  static targets(memory, link) {
    return new LinksTree(memory, TARGETS, link);
  }

  rootNode() {
    return this.memory.get(0, this.fields.root);
  }

  left(node) {
    return this.memory.get(node, this.fields.left);
  }

  right(node) {
    return this.memory.get(node, this.fields.right);
  }

  size(node) {
    return this.memory.get(node, this.fields.size);
  }

  setLeft(node, value) {
    this.memory.set(node, this.fields.left, value);
  }

  setRight(node, value) {
    this.memory.set(node, this.fields.right, value);
  }

  setSize(node, value) {
    this.memory.set(node, this.fields.size, value);
  }

  sizeOrZero(node) {
    return node === 0 ? 0 : this.size(node);
  }

  leftSize(node) {
    return this.sizeOrZero(this.left(node));
  }

  rightSize(node) {
    return this.sizeOrZero(this.right(node));
  }

  incSize(node) {
    this.setSize(node, this.size(node) + 1);
  }

  decSize(node) {
    this.setSize(node, this.size(node) - 1);
  }

  fixSize(node) {
    this.setSize(node, this.leftSize(node) + this.rightSize(node) + 1);
  }

  basePart(node) {
    return this.memory.get(node, this.fields.base);
  }

  otherPart(node) {
    return this.memory.get(node, this.fields.other);
  }

  /** `first_is_to_the_left_of_second` on two nodes. */
  firstIsLeft(first, second) {
    const { memory, fields } = this;
    return isLeft(
      memory.get(first, fields.base),
      memory.get(first, fields.other),
      memory.get(second, fields.base),
      memory.get(second, fields.other),
    );
  }

  /** `first_is_to_the_right_of_second` on two nodes. */
  firstIsRight(first, second) {
    const { memory, fields } = this;
    return isRight(
      memory.get(first, fields.base),
      memory.get(first, fields.other),
      memory.get(second, fields.base),
      memory.get(second, fields.other),
    );
  }

  clearNode(node) {
    this.setLeft(node, 0);
    this.setRight(node, 0);
    this.setSize(node, 0);
  }

  /** The `side` child of `node`. */
  child(side, node) {
    return side === LEFT ? this.left(node) : this.right(node);
  }

  /** Makes `child` the `side` child of `node`. */
  setChild(side, node, child) {
    if (side === LEFT) this.setLeft(node, child);
    else this.setRight(node, child);
  }

  /** `left_rotate_core`: rotates `root` left and returns the new subtree root. */
  leftRotate(root) {
    const right = this.right(root);
    this.setRight(root, this.left(right));
    this.setLeft(right, root);
    this.setSize(right, this.size(root));
    this.fixSize(root);
    return right;
  }

  /** `right_rotate_core`: rotates `root` right and returns the new subtree root. */
  rightRotate(root) {
    const left = this.left(root);
    this.setLeft(root, this.right(left));
    this.setRight(left, root);
    this.setSize(left, this.size(root));
    this.fixSize(root);
    return left;
  }

  /** `Side::promote`: lifts the `side` child of `root` above it. */
  promote(side, root) {
    return side === LEFT ? this.rightRotate(root) : this.leftRotate(root);
  }

  /** `Position::get`: the node at `position`, `null` standing for the subtree root. */
  at(position, root) {
    return position === null ? root : this.child(position.side, position.parent);
  }

  /** `Position::set`: puts `value` at `position` and returns the subtree root. */
  setAt(position, root, value) {
    if (position === null) return value;
    this.setChild(position.side, position.parent, value);
    return root;
  }

  /** `balance::direction`: the side of `current` that `node` belongs to, `null` for an equal key. */
  direction(node, current) {
    if (node === current) return null;
    if (this.firstIsLeft(node, current)) return LEFT;
    if (this.firstIsRight(node, current)) return RIGHT;
    return null;
  }

  /**
   * `balance::rotate_if_needed`, the rotation part of Chen's Maintain: the new
   * root of `root` once its `heavy` side is repaired, or `null` when it needs
   * no rotation. `grown` is the side of the child whose subtree grew, if known.
   */
  rotateIfNeeded(root, heavy, grown) {
    const child = this.child(heavy, root);
    if (child === 0) return null;
    const otherSize = this.sizeOrZero(this.child(1 - heavy, root));
    if (
      (grown === null || grown === heavy) &&
      this.sizeOrZero(this.child(heavy, child)) > otherSize
    ) {
      return this.promote(heavy, root);
    }
    const inner = 1 - heavy;
    if (
      (grown === null || grown === inner) &&
      this.sizeOrZero(this.child(inner, child)) > otherSize
    ) {
      this.setChild(heavy, root, this.promote(inner, child));
      return this.promote(heavy, root);
    }
    return null;
  }

  /**
   * The iterative `maintain`: repairs `root` from its `heavy` side, then every
   * subtree a rotation changed, depth first as the recursive Maintain does.
   * Returns the new root and whether anything rotated.
   */
  maintain(root, heavy, grown, repairs) {
    const rotated = this.rotateIfNeeded(root, heavy, grown);
    if (rotated === null) return [root, false];
    let top = rotated;
    let position = null;
    root = rotated;
    for (;;) {
      repairs.push(
        { position, heavy: LEFT },
        { position, heavy: RIGHT },
        { position: { parent: top, side: RIGHT }, heavy: RIGHT },
        { position: { parent: top, side: LEFT }, heavy: LEFT },
      );
      for (;;) {
        const repair = repairs.pop();
        if (repair === undefined) return [root, true];
        const repaired = this.rotateIfNeeded(this.at(repair.position, root), repair.heavy, null);
        if (repaired !== null) {
          position = repair.position;
          root = this.setAt(position, root, repaired);
          top = repaired;
          break;
        }
      }
    }
  }

  /** `IterativeSizeBalancedTree::attach` on the root header field. */
  attach(node) {
    if (this.rootNode() === 0) {
      this.setSize(node, 1);
      this.memory.set(0, this.fields.root, node);
      return;
    }
    this.edit(node, true, (root, limit) => this.attachBelow(root, node, limit));
  }

  /** `IterativeSizeBalancedTree::detach` on the root header field. */
  detach(node) {
    this.edit(node, false, (root, limit) => this.detachBelow(root, node, limit));
  }

  /**
   * `balance::edit`: runs `attempt` on the tree, rebuilding it first when the
   * edit finds a path longer than a size-balanced tree can have (a tree an
   * older release left unbalanced) and the edit would change it.
   */
  edit(node, inserting, attempt) {
    const { memory, fields } = this;
    let current = memory.get(0, fields.root);
    for (;;) {
      const result = attempt(current, maximumBalancedHeight(this.sizeOrZero(current)));
      if (result >= 0) {
        memory.set(0, fields.root, result);
        return;
      }
      if (result === UNCHANGED) return;
      let equal = current;
      while (equal !== 0) {
        const side = this.direction(node, equal);
        if (side === null) break;
        equal = this.child(side, equal);
      }
      if (inserting ? equal !== 0 : equal !== node) return;
      current = this.rebuild(current);
      memory.set(0, fields.root, current);
    }
  }

  /** The iterative `attach` below `root`: the new root, `UNCHANGED` or `OVERLONG`. */
  attachBelow(root, node, limit) {
    const path = [];
    while (root !== 0) {
      if (path.length === limit) return OVERLONG;
      const side = this.direction(node, root);
      if (side === null) return UNCHANGED;
      path.push({ node: root, side });
      root = this.child(side, root);
    }
    this.setSize(node, 1);
    // `attach` sets an empty tree itself, so the path holds the new parent.
    const parent = path.pop();
    // The new leaf has no children, so its parent cannot need a rotation.
    this.setChild(parent.side, parent.node, node);
    this.incSize(parent.node);
    root = parent.node;
    let grown = parent.side;
    const repairs = [];
    for (let step = path.pop(); step !== undefined; step = path.pop()) {
      this.setChild(step.side, step.node, root);
      this.incSize(step.node);
      const [updated, rotated] = this.maintain(step.node, step.side, grown, repairs);
      root = updated;
      // A rotation may have changed both grandchildren at the next level.
      grown = rotated ? null : step.side;
    }
    return root;
  }

  /** The iterative `detach` below `root`: the new root, `UNCHANGED` or `OVERLONG`. */
  detachBelow(root, node, limit) {
    const path = [];
    for (;;) {
      if (root === 0) return UNCHANGED;
      if (path.length === limit) return OVERLONG;
      const side = this.direction(node, root);
      if (side === null) break;
      path.push({ node: root, side });
      root = this.child(side, root);
    }
    if (root !== node) return UNCHANGED;
    const left = this.left(node);
    const right = this.right(node);
    const repairs = [];
    let updated;
    if (left === 0) updated = right;
    else if (right === 0) updated = left;
    else {
      const ancestors = path.length;
      const from = this.size(left) > this.size(right) ? LEFT : RIGHT;
      const toward = 1 - from;
      let replacement = this.child(from, node);
      for (;;) {
        if (path.length + 1 === limit) return OVERLONG;
        const next = this.child(toward, replacement);
        if (next === 0) break;
        path.push({ node: replacement, side: toward });
        replacement = next;
      }
      const child = this.repairRemoval(this.child(from, replacement), path, ancestors, repairs);
      this.setChild(from, replacement, child);
      this.setChild(toward, replacement, this.child(toward, node));
      this.setSize(replacement, this.size(node) - 1);
      [updated] = this.maintain(replacement, toward, null, repairs);
    }
    this.clearNode(node);
    return this.repairRemoval(updated, path, 0, repairs);
  }

  /** `repair_removal`: walks `path` back up to `remaining` steps, shrinking and repairing. */
  repairRemoval(root, path, remaining, repairs) {
    while (path.length > remaining) {
      const step = path.pop();
      this.setChild(step.side, step.node, root);
      this.decSize(step.node);
      [root] = this.maintain(step.node, 1 - step.side, null, repairs);
    }
    return root;
  }

  /**
   * `balance::rebuild`: the Day–Stout–Warren rebuild of the subtree `root`
   * into a complete tree, returning its new root. Rust returns a tree of
   * fewer than two nodes untouched; the steps below leave such a tree as it
   * is anyway, so that check is not repeated.
   */
  rebuild(root) {
    const count = this.sizeOrZero(root);
    // First rotate away every left link to form a vine.
    let position = null;
    let node = root;
    while (node !== 0) {
      if (this.left(node) === 0) {
        position = { parent: node, side: RIGHT };
        node = this.right(node);
      } else {
        node = this.promote(LEFT, node);
        root = this.setAt(position, root, node);
      }
    }
    // Fold the excess nodes into the bottom level, then halve the spine on
    // each pass. The perfect portion has 2^k - 1 nodes.
    let perfect = 1;
    while (perfect * 2 <= count + 1) perfect *= 2;
    perfect -= 1;
    let rotations = count - perfect;
    for (;;) {
      position = null;
      node = root;
      for (let rotation = 0; rotation < rotations; rotation++) {
        const promoted = this.promote(RIGHT, node);
        root = this.setAt(position, root, promoted);
        position = { parent: promoted, side: RIGHT };
        node = this.right(promoted);
      }
      perfect = Math.floor(perfect / 2);
      if (perfect === 0) return root;
      rotations = perfect;
    }
  }

  /** `LinksTree::count_usages`: how many nodes have `link` as their base part. */
  countUsages(link) {
    let root = this.rootNode();
    const total = this.sizeOrZero(root);
    let rightIgnore = 0;
    while (root !== 0) {
      if (this.basePart(root) <= link) root = this.right(root);
      else {
        rightIgnore += this.rightSize(root) + 1;
        root = this.left(root);
      }
    }
    root = this.rootNode();
    let leftIgnore = 0;
    while (root !== 0) {
      if (this.basePart(root) >= link) root = this.left(root);
      else {
        leftIgnore += this.leftSize(root) + 1;
        root = this.right(root);
      }
    }
    return total - rightIgnore - leftIgnore;
  }

  /** `LinksTree::search` (on the sources tree): the node `(source, target)`, or 0. */
  search(source, target) {
    let root = this.rootNode();
    while (root !== 0) {
      const rootBase = this.basePart(root);
      const rootOther = this.otherPart(root);
      if (isLeft(source, target, rootBase, rootOther)) root = this.left(root);
      else if (isRight(source, target, rootBase, rootOther)) root = this.right(root);
      else return root;
    }
    return 0;
  }

  /**
   * `LinksTree::each_usages`: every node with `base` as its base part, in
   * pre-order. `handler` returns `false` to break; so does this.
   */
  eachUsages(base, handler) {
    return this.eachUsagesCore(base, this.rootNode(), handler);
  }

  eachUsagesCore(base, node, handler) {
    if (node === 0) return true;
    const part = this.basePart(node);
    if (part > base) return this.eachUsagesCore(base, this.left(node), handler);
    if (part < base) return this.eachUsagesCore(base, this.right(node), handler);
    return (
      handler(this.link(node)) !== false &&
      this.eachUsagesCore(base, this.left(node), handler) &&
      this.eachUsagesCore(base, this.right(node), handler)
    );
  }
}

/** `UnusedLinks`: the circular list of freed addresses, rooted in the header. */
export class UnusedLinks {
  constructor(memory) {
    this.memory = memory;
  }

  first() {
    return this.memory.get(0, Header.FirstFree);
  }

  previous(element) {
    return this.memory.get(element, Field.Source);
  }

  next(element) {
    return this.memory.get(element, Field.Target);
  }

  setFirst(element) {
    this.memory.set(0, Header.FirstFree, element);
  }

  setLast(element) {
    this.memory.set(0, Header.LastFree, element);
  }

  setPrevious(element, previous) {
    this.memory.set(element, Field.Source, previous);
  }

  setNext(element, next) {
    this.memory.set(element, Field.Target, next);
  }

  addSize(delta) {
    this.memory.set(0, Header.Free, this.memory.get(0, Header.Free) + delta);
  }

  /**
   * `AbsoluteCircularLinkedList::attach_as_first`, with its `attach_before`
   * of the first element inlined: that element is the first one, so the new
   * one always becomes the first.
   */
  attachAsFirst(element) {
    const first = this.first();
    if (first === 0) {
      this.setFirst(element);
      this.setLast(element);
      this.setPrevious(element, element);
      this.setNext(element, element);
    } else {
      const last = this.previous(first);
      this.setPrevious(element, last);
      this.setNext(element, first);
      this.setFirst(element);
      this.setNext(last, element);
      this.setPrevious(first, element);
    }
    this.addSize(1);
  }

  /** `AbsoluteCircularLinkedList::detach`. */
  detach(element) {
    const previous = this.previous(element);
    const next = this.next(element);
    if (next === element) {
      this.setFirst(0);
      this.setLast(0);
    } else {
      this.setNext(previous, next);
      this.setPrevious(next, previous);
      if (element === this.first()) this.setFirst(next);
      if (element === this.memory.get(0, Header.LastFree)) this.setLast(previous);
    }
    this.setPrevious(element, 0);
    this.setNext(element, 0);
    this.addSize(-1);
  }
}
