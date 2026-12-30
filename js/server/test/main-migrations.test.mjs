import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  appendFileSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main, openNamedStorage } from '../src/main.js';
import { TransactionsDecorator } from '../src/transactions.js';
import { FileTransitionLog } from '../src/transactions-log.js';
import { migrationState, stageMigrationState } from '../src/transactions-migration-state.js';
import { makeTransitionsLogFilename } from '../src/transactions-journal-file.js';
import { COMMIT_MARKER_PREFIX, hex32, RowUndoPolicy } from '../src/transactions-types.js';
import { StoreLock } from '../src/store-lock.js';

const rename = { id: '01-rename', up: '(((task: key value)) ((job: key value)))' };
const backfill = { id: '02-backfill', up: '(() ((backfill: value key)))' };
const remove = {
  id: '03-remove',
  up: '(((job: key value)) ())',
  down: '(() ((job: key value)))',
};
const badQuery = { id: 'bad-query', up: '(((' };
const payload = JSON.stringify({ version: 1, known: [], applied: [] });

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'clink-migrations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.links');
  const manifest = `${db}.migrations.json`;
  const log = makeTransitionsLogFilename(db);
  const input = fileURLToPath(
    new URL('../../../examples/migrations/bootstrap.lino', import.meta.url),
  );

  async function run(...args) {
    let out = '';
    let err = '';
    const result = await main(['--db', db, '--lock', 'pid', ...args], {
      stdout: { write: (text) => (out += text) },
      stderr: { write: (text) => (err += text) },
      cwd: dir,
      env: {},
    });
    return { result, out, err };
  }

  return {
    db,
    dir,
    manifest,
    log,
    run,
    async ok(...args) {
      const { result, err, out } = await run(...args);
      assert.equal(result, 0, err);
      return out;
    },
    async fails(pattern, ...args) {
      const { result, err } = await run(...args);
      assert.equal(result, 1, `Expected failure: ${args.join(' ')}`);
      assert.match(err, pattern);
    },
    seed: () => run('--in', input, '--transactions'),
    manifestOf: (...definitions) => writeFileSync(manifest, JSON.stringify(definitions)),
  };
}
const statuses = (lines) =>
  lines
    .trim()
    .split('\n')
    .map((line) => line.split('\t').slice(0, 2));
const row = (name) => new RegExp(`\\(${name}:`);

test('both bootstrap spellings resolve the same two points and task', async (t) => {
  const example = sandbox(t);
  const plain = sandbox(t);
  const input = join(plain.dir, 'plain.lino');
  writeFileSync(input, 'key: key key\nvalue: value value\ntask: key value\n');
  const { result, err } = await example.seed();
  assert.equal(result, 0, err);
  await plain.ok('--in', input, '--transactions');
  const links = await example.ok('--after');
  assert.equal(links.trim(), '(key: key key)\n(value: value value)\n(task: key value)');
  assert.equal(await plain.ok('--after'), links);
});

test('manual and automatic opens preserve later writes and work with an older manifest', async (t) => {
  const box = sandbox(t);
  assert.equal((await box.seed()).result, 0);
  box.manifestOf(rename, backfill);
  assert.deepEqual(statuses(await box.ok('--migrate', 'list')), [
    ['pending', rename.id],
    ['pending', backfill.id],
  ]);
  assert.deepEqual(statuses(await box.ok('--migrate', 'plan')), [
    ['up', rename.id],
    ['up', backfill.id],
  ]);
  await box.fails(/Migration required/, '--after');
  await box.ok('--migrate', 'up', '--migration-target', rename.id);
  const output = await box.ok('--migration-mode', 'auto-up', '--after');
  assert.match(output, row('job'));
  assert.match(output, row('backfill'));
  assert.equal(await box.ok('--migrate', 'up', '--migration-target', 'latest'), '');
  assert.deepEqual(statuses(await box.ok('--migrate', 'list')), [
    ['applied', rename.id],
    ['applied', backfill.id],
  ]);
  await box.ok('(() ((later: job job)))');
  assert.deepEqual(statuses(await box.ok('--migrate', 'plan', '--migration-target', 'base')), [
    ['down', backfill.id],
    ['down', rename.id],
  ]);
  box.manifestOf(rename);
  const down = await box.ok('--migration-mode', 'auto-down', '--after');
  assert.match(down, row('job'));
  assert.match(down, row('later'));
  assert.doesNotMatch(down, row('backfill'));
  await box.fails(
    /missing forward migrations/,
    '--migrate',
    'plan',
    '--migration-target',
    backfill.id,
  );
  await box.fails(
    /missing forward migrations/,
    '--migrate',
    'up',
    '--migration-target',
    backfill.id,
  );
  await box.ok('--migrate', 'down');
  const base = await box.ok('--migration-target', 'base', '--after');
  assert.match(base, row('task'));
  assert.match(base, /\(later: task task\)/);
  await box.ok('--migrate', 'down');
  box.manifestOf({ ...rename, up: rename.up + ' ' });
  await box.fails(/immutable/, '--migrate', 'list');
});

test('lossy and failed migrations abort the whole requested range', async (t) => {
  const box = sandbox(t);
  assert.equal((await box.seed()).result, 0);
  box.manifestOf(rename, { ...remove, down: null });
  await box.fails(/explicit down query/, '--migrate', 'up');
  assert.match(await box.ok('--migration-target', 'base', '--after'), row('task'));
  assert.equal(statuses(await box.ok('--migrate', 'list'))[0][0], 'pending');
  box.manifestOf(rename, badQuery);
  await box.fails(/Applying migration 'bad-query'/, '--migrate', 'up');
  assert.match(await box.ok('--migration-target', 'base', '--after'), row('task'));
  box.manifestOf(rename, remove);
  await box.ok('--migrate', 'up');
  box.manifestOf(rename);
  assert.match(await box.ok('--migration-mode', 'auto-down', '--after'), row('job'));
});

test('down checks row images and references, and aborts conflicting explicit down queries', async (t) => {
  const box = sandbox(t);
  assert.equal((await box.seed()).result, 0);
  box.manifestOf(rename, backfill);
  await box.ok('--migrate', 'up');
  await box.ok('(() ((later: backfill backfill)))');
  await box.fails(/still referenced/, '--migrate', 'down');
  assert.match(await box.ok('--after'), row('later'));
  await box.ok('(((later: backfill backfill)) ())');
  await box.ok('--migrate', 'down');
  await box.ok('--migration-target', rename.id, '(((job: key value)) ((changed: key value)))');
  await box.fails(/Rollback conflict at link/, '--migrate', 'down');

  const another = sandbox(t);
  assert.equal((await another.seed()).result, 0);
  another.manifestOf({ ...rename, down: '(((key: key key)) ((changed: key key)))' });
  await another.ok('--migrate', 'up');
  await another.fails(/unrelated link/, '--migrate', 'down');
  assert.match(await another.ok('--after'), row('job'));
});

test('generated rollback reverses endpoint updates and fences collisions with a later name', async (t) => {
  const box = sandbox(t);
  assert.equal((await box.seed()).result, 0);
  box.manifestOf({ ...rename, up: '(((task: key value)) ((job: value key)))' });
  await box.ok('--migrate', 'up');
  const updated = await box.ok('--after');
  assert.match(updated, /\(job: value key\)/);
  await box.ok('(() ((task: job job)))');
  await box.fails(/existing links or names/, '--migrate', 'down');
  assert.match(await box.ok('--after'), /\(task: job job\)/);
  await box.ok('(((task: job job)) ())');
  await box.ok('--migrate', 'down');
  assert.match(await box.ok('--migration-target', 'base', '--after'), /\(task: key value\)/);
});

test('migration images include names without a materialized row', async (t) => {
  const box = sandbox(t);
  assert.equal((await box.seed()).result, 0);
  const storage = openNamedStorage(box.db, {});
  storage.setName(1000, 'external');
  storage.save();
  box.manifestOf(rename);
  await box.ok('--migrate', 'up');
  await box.ok('--migrate', 'down');
  const reopened = openNamedStorage(box.db, {});
  assert.equal(reopened.getName(1000), 'external');
});

test('bounded retention compacts rows without removing migration state', async (t) => {
  const box = sandbox(t);
  assert.equal((await box.seed()).result, 0);
  box.manifestOf(rename, backfill);
  await box.ok('--migrate', 'up');
  appendFileSync(box.log, '__transactions:sequence:20\n'.repeat(300));
  await box.ok('--retention', 'sized:1', '(() ((later: job job)))');
  assert.match(readFileSync(box.log, 'utf8'), /__transactions:migrations:checkpoint:/);
  await box.ok('--retention', 'sized:1', '--migrate', 'down', '--migration-target', 'base');
  assert.match(await box.ok('--migration-target', 'base', '--after'), /\(later: task task\)/);
});

test('opening recovers data and staged history using the same transaction decision', async (t) => {
  for (const decision of ['aborted', 'committed']) {
    const box = sandbox(t);
    assert.equal((await box.seed()).result, 0);
    box.manifestOf();
    const log = FileTransitionLog.open(box.log);
    const tx = new TransactionsDecorator(openNamedStorage(box.db, {}), log);
    tx.rowUndo = RowUndoPolicy.WriteAheadImage;
    assert.throws(() => stageMigrationState(tx, payload), /open transaction/);
    const owner = tx.beginTransaction().id;
    tx.setName(3, 'job');
    assert.throws(() => stageMigrationState(tx, 'bad\nline'), /Invalid migration state/);
    tx.appendJournalEntry('__transactions:migrations:malformed');
    tx.appendJournalEntry('__transactions:migrations:invalid:{}');
    stageMigrationState(tx, payload);
    assert.equal(migrationState(tx), null);
    if (decision === 'committed') log.appendLogEntry(COMMIT_MARKER_PREFIX + hex32(owner));
    else tx.storage.flush();
    log.close();
    assert.match(await box.ok('--after'), decision === 'committed' ? row('job') : row('task'));
  }
});

test('validates manifests, targets, local locking and journal ownership', async (t) => {
  const box = sandbox(t);
  const { fails, manifestOf, ok } = box;
  await fails(/Cannot load migration manifest/, '--migrate', 'up');
  await fails(/local stores/, '--connect', 'local', '--migrate', 'up');
  await fails(/local stores/, '--serve', 'local', '--forward', 'local', '--migrate', 'up');
  await fails(/require a store lock/, '--no-lock', '--migrate', 'up');
  await fails(/default transitions journal/, '--migrate', 'up', '--transactions-file', 'other');
  for (const option of ['--branch', '--branch-from', '--checkout']) {
    await fails(/branch switching/, '--migrate', 'up', option, '1');
  }
  await fails(
    /either --migrate or --migration-mode/,
    '--migrate',
    'up',
    '--migration-mode',
    'manual',
  );
  await fails(/Use --migrate list/, '--migrate', 'wrong');
  await fails(/Use --migration-mode manual/, '--migration-mode', 'wrong');
  await fails(/unavailable with --migrate list/, '--migrate', 'list', '--migration-target', 'base');

  for (const source of [
    {},
    [null],
    [{ ...rename, extra: true }],
    [4],
    [{ up: rename.up }],
    [{ ...rename, id: '_bad' }],
    [{ ...rename, id: 'base' }],
    [{ ...rename, id: 'latest' }],
    [rename, rename],
    [{ ...rename, up: 7 }],
    [{ ...rename, up: ' ' }],
    [{ ...rename, up: 'a\0' }],
    [{ ...rename, up: '\ud800' }],
    [{ ...rename, down: false }],
    [{ ...rename, checksum: 'wrong' }],
  ]) {
    writeFileSync(box.manifest, JSON.stringify(source));
    await fails(/Cannot load migration manifest/, '--migrate', 'list');
  }
  const external = join(box.dir, 'external.json');
  writeFileSync(external, Buffer.from([0x5b, 0xff, 0x5d]));
  await fails(/Cannot load migration manifest/, '--migrations', external, '--migrate', 'up');
  writeFileSync(external, '[]');
  await ok('--migrations', external, '--migrate', 'up');
  manifestOf(rename, backfill);
  await fails(/Unknown migration target/, '--migrate', 'plan', '--migration-target', 'unknown');
  await fails(/opposite direction/, '--migration-mode', 'auto-down');
  await ok('--migrate', 'up', '--migration-target', 'base');
  const state = FileTransitionLog.open(box.log);
  state.appendLogEntry(
    '__transactions:migrations:checkpoint:{"version":2,"known":[],"applied":[]}',
  );
  state.close();
  await fails(/Invalid migration history/, '--migrate', 'list');
  writeFileSync(`${box.db}.migrations.active`, '');
  unlinkSync(box.log);
  await fails(/missing its transitions journal/, '--migrate', 'list');
});

test('uses the version-control owner and rechecks migration activation after locking', async (t) => {
  const box = sandbox(t);
  assert.equal((await box.seed()).result, 0);
  await box.ok('--vc', '--tag', 'before');
  const acquire = StoreLock.acquire;
  let calls = 0;
  StoreLock.acquire = async (...args) => {
    const held = await acquire(...args);
    if (++calls === 1) box.manifestOf(rename);
    return held;
  };
  try {
    await box.fails(/Migration required/, '--after');
  } finally {
    StoreLock.acquire = acquire;
  }
  assert.equal(calls, 2);
  await box.ok('--migrate', 'up');
  assert.match(await box.ok('--list-tags'), /before/);
  await box.ok('--migrate', 'down');
});
