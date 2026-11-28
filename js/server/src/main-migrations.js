import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { makeTransitionsLogFilename } from './transactions-journal-file.js';
import { FileTransitionLog } from './transactions-log.js';
import { migrationState, stageMigrationState } from './transactions-migration-state.js';
import { CommitMode, RowUndoPolicy } from './transactions-types.js';
import { QueryProcessor } from './query-processor.js';
import { capture, changes, losesIdentity, reverse } from './migration-rollback.js';

const actions = new Set(['list', 'plan', 'up', 'down']);
const modes = new Map([
  ['manual', 'manual'],
  ['auto-up', 'up'],
  ['auto-down', 'down'],
]);
const defaultManifest = (cli) => `${cli.db}.migrations.json`;
const manifestPath = (cli) => cli.migrations ?? defaultManifest(cli);
const marker = (cli) => `${cli.db}.migrations.active`;

export function migrationsRequested(cli) {
  return [cli.migrate, cli.migrations, cli.migrationMode, cli.migrationTarget].some(
    (value) => value != null,
  );
}

export function migrationsEnabled(cli) {
  return migrationsRequested(cli) || existsSync(marker(cli)) || existsSync(manifestPath(cli));
}

const validQuery = (query) =>
  typeof query === 'string' && query.trim() !== '' && !query.includes('\0') && query.isWellFormed();

function readManifest(path) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    readFileSync(path),
  );
  const definitions = JSON.parse(text);
  if (!Array.isArray(definitions)) throw new Error('Invalid migration manifest.');
  const ids = new Set();
  const manifest = definitions.map((definition) => {
    if (
      definition === null ||
      typeof definition !== 'object' ||
      Object.keys(definition).some((key) => !['id', 'up', 'down', 'checksum'].includes(key))
    ) {
      throw new Error('Invalid migration definition.');
    }
    const { id, up, down, checksum } = definition;
    if (
      typeof id !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) ||
      id === 'base' ||
      id === 'latest' ||
      ids.has(id)
    ) {
      throw new Error(`Invalid or duplicate migration ID '${id}'.`);
    }
    ids.add(id);
    if (!validQuery(up) || (down != null && !validQuery(down))) {
      throw new Error(`Empty or invalid query in migration '${id}'.`);
    }
    const calculated = createHash('sha256')
      .update(up)
      .update('\0')
      .update(down ?? '')
      .digest('hex');
    if (checksum != null && checksum !== calculated) {
      throw new Error(`Checksum mismatch for migration '${id}'.`);
    }
    return { id, checksum: calculated };
  });
  return { definitions, manifest };
}

export function loadMigrations(cli) {
  if (!migrationsEnabled(cli)) return null;
  if (cli.transactionsFile != null)
    throw new Error('Migrations require the default transitions journal.');
  if ([cli.checkout, cli.branch, cli.branchFrom].some((value) => value != null)) {
    throw new Error('Checkout and branch switching are unavailable on a store with migrations.');
  }
  const terminal = cli.migrate != null;
  if (terminal && cli.migrationMode != null) {
    throw new Error('Use either --migrate or --migration-mode.');
  }
  if (existsSync(marker(cli)) && !existsSync(makeTransitionsLogFilename(cli.db))) {
    throw new Error('The managed store is missing its transitions journal.');
  }
  if (terminal && !actions.has(cli.migrate))
    throw new Error('Use --migrate list, plan, up, or down.');
  const action = terminal ? cli.migrate : modes.get(cli.migrationMode ?? 'manual');
  if (action === undefined) throw new Error('Use --migration-mode manual, auto-up, or auto-down.');
  if (action === 'list' && cli.migrationTarget != null) {
    throw new Error('--migration-target is unavailable with --migrate list.');
  }
  const path = manifestPath(cli);
  try {
    return { ...readManifest(path), action, terminal, target: cli.migrationTarget };
  } catch (cause) {
    throw new Error(`Cannot load migration manifest '${path}'`, { cause });
  }
}

function readState(tx, manifest) {
  const serialized = migrationState(tx);
  const state =
    serialized === null ? { version: 1, known: [], applied: [] } : JSON.parse(serialized);
  if (
    state.version !== 1 ||
    !Array.isArray(state.known) ||
    !Array.isArray(state.applied) ||
    state.applied.length > state.known.length
  ) {
    throw new Error('Invalid migration history.');
  }
  for (const [index, previous] of state.known.slice(0, manifest.length).entries()) {
    const supplied = manifest[index];
    if (previous.id !== supplied.id || previous.checksum !== supplied.checksum) {
      throw new Error(
        `Migration manifest diverges at '${previous.id}'. IDs, order and checksums are immutable.`,
      );
    }
  }
  return state;
}

function targetOf(migrations, known, current) {
  const { action, target, terminal, manifest } = migrations;
  if (target === 'base') return 0;
  if (target === 'latest') return manifest.length;
  if (target == null)
    return action === 'down' && terminal ? Math.max(0, current - 1) : manifest.length;
  const index = known.findIndex((entry) => entry.id === target);
  if (index < 0) throw new Error(`Unknown migration target '${target}'.`);
  return index + 1;
}

function requireForwardDefinitions(migrations, target) {
  if (target > migrations.definitions.length) {
    throw new Error('The manifest is missing forward migrations for the target.');
  }
}

function applyRange(cli, migrations, state, target, tx, storage) {
  FileTransitionLog.open(marker(cli)).close();
  tx.rowUndo = RowUndoPolicy.WriteAheadImage;
  const mode = tx.commitMode();
  tx.setCommitMode(CommitMode.Sync);
  try {
    storage.beginTransaction();
    try {
      const processor = new QueryProcessor(cli.trace);
      for (let index = state.applied.length; index < target; index++) {
        const { id, up, down = null } = migrations.definitions[index];
        const before = capture(tx);
        try {
          processor.processQuery(storage, up);
        } catch (cause) {
          throw new Error(`Applying migration '${id}'`, { cause });
        }
        const delta = changes(before, capture(tx));
        if (down === null && delta.some(losesIdentity)) {
          throw new Error(
            `Migration '${id}' removes existing links and requires an explicit down query.`,
          );
        }
        state.applied.push({ down, changes: delta });
      }
      for (let index = state.applied.length - 1; index >= target; index--) {
        try {
          reverse(tx, storage, processor, state.applied[index]);
        } catch (cause) {
          throw new Error(`Reversing migration '${state.known[index].id}'`, { cause });
        }
        state.applied.pop();
      }
      stageMigrationState(tx, JSON.stringify(state));
    } catch (error) {
      storage.rollback();
      throw error;
    }
    storage.commit();
  } finally {
    tx.setCommitMode(mode);
  }
}

export function runMigrations(cli, migrations, tx, storage, out) {
  const { action, terminal, manifest } = migrations;
  const state = readState(tx, manifest);
  const current = state.applied.length;
  const known = [...state.known, ...manifest.slice(state.known.length)];
  if (action === 'list') {
    for (const [index, entry] of known.entries()) {
      out.write(`${index < current ? 'applied' : 'pending'}\t${entry.id}\t${entry.checksum}\n`);
    }
    return true;
  }
  const target = targetOf(migrations, known, current);
  if (action === 'plan') {
    if (current < target) requireForwardDefinitions(migrations, target);
    const steps =
      current < target ? known.slice(current, target) : known.slice(target, current).reverse();
    for (const { id, checksum } of steps) {
      out.write(`${current < target ? 'up' : 'down'}\t${id}\t${checksum}\n`);
    }
    return true;
  }
  if (current === target) return terminal;
  if (action === 'manual') {
    throw new Error(
      'Migration required. Run --migrate plan, then --migrate up or down to the configured target.',
    );
  }
  if (target > current !== (action === 'up')) {
    throw new Error('The migration target is in the opposite direction.');
  }
  if (target > current) requireForwardDefinitions(migrations, target);
  state.known = known.slice(0, Math.max(state.known.length, target));
  applyRange(cli, migrations, state, target, tx, storage);
  return terminal;
}
