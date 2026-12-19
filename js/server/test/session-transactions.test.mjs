// The same request boundaries as Rust session_transactions_tests and C# ServerTransactionTests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PersistentTransformationDecorator } from '../src/persistent-transformations.js';
import { errorMessage, queryDocument } from '../src/protocol-lino.js';
import { LinksSessions } from '../src/protocol-sessions.js';
import {
  entriesWith,
  faulty,
  memoryLog,
  namedMemory,
  openTx,
  openVc,
} from './helpers/transactions.mjs';
import { World } from './permissions-world.mjs';

const query = queryDocument('(() ((data: data data) (sync: sync sync)))');
const commit = '__transactions:commit:';

test('a compound request flushes one decision before reply, reads leave no decision', () => {
  const log = memoryLog();
  let flushed = 0;
  log.flushLog = () => {
    flushed = log.entries.length;
  };
  const tx = openTx({ store: namedMemory(), log });
  const sessions = new LinksSessions(tx);
  const id = sessions.open();
  assert.equal(errorMessage(sessions.execute(id, query)), null);
  const rows = tx.journal();
  assert.equal(rows.length, 6);
  assert.equal(new Set(rows.map((row) => row.transactionId)).size, 1);
  assert.deepEqual(
    log.entries.slice(0, flushed).filter((line) => line.startsWith(commit)),
    [commit + rows[0].transactionId.toString(16).padStart(32, '0')],
  );
  const before = [...log.entries];
  assert.match(sessions.request(id, ''), /data/);
  assert.match(sessions.request(id, '(get-name: x)'), /error:/);
  assert.deepEqual(log.entries, before);
  tx.beginTransaction();
  assert.match(sessions.request(id, ''), /Nested transactions/);
  tx.rollback();
});

test('rejecting the sixth write restores rows and names and allows retry', () => {
  const log = faulty(memoryLog()).fail('appendLogEntry', { after: 5 });
  const tx = openTx({ store: namedMemory(), log });
  const sessions = new LinksSessions(tx);
  const id = sessions.open();
  const changes = [];
  assert.match(errorMessage(sessions.executeObserved(id, query, changes)), /injected/);
  assert.deepEqual(changes, []);
  assert.deepEqual(tx.allLinks(), []);
  for (const name of ['data', 'sync']) assert.equal(tx.getByName(name), null);
  assert.deepEqual(entriesWith(log, commit), []);
  assert.equal(errorMessage(sessions.executeObserved(id, query, changes)), null);
  assert.equal(changes.length, 2);
});

test('an uncertain commit suppresses notifications and finishes the same decision', () => {
  const log = faulty(memoryLog()).fail('appendLogEntry', { after: 6 });
  const tx = openTx({ store: namedMemory(), log });
  const sessions = new LinksSessions(tx);
  const changes = ['earlier'];
  assert.match(errorMessage(sessions.executeObserved(sessions.open(), query, changes)), /injected/);
  assert.deepEqual(changes, ['earlier']);
  assert.equal(entriesWith(log, commit).length, 1);
  assert.equal(tx.hasOpenTransaction(), false);
});

test('a versioned server owns one decision even if the diagnostic sink fails', () => {
  const log = memoryLog();
  const stderr = {
    write() {
      throw new Error('closed');
    },
  };
  const vc = openVc({ log, trace: true, stderr });
  const sessions = new LinksSessions(PersistentTransformationDecorator.embedded(vc, false));
  assert.equal(errorMessage(sessions.execute(sessions.open(), query)), null);
  assert.equal(entriesWith(log, commit).length, 1);
  assert.equal(vc.listBranches()[0].head, 6n);
});

test('a refused update restores the session ownership without a second transaction', () => {
  const w = new World();
  const log = memoryLog();
  const tx = openTx({ store: w.links, log });
  const sessions = LinksSessions.withPermissions(tx, w.policy);
  const alice = sessions.open(w.v.alice);
  assert.doesNotMatch(sessions.request(alice, '(create: (0 0))'), /error:/);
  const [link] = sessions.created(alice);
  const before = tx.getLink(link);
  assert.match(sessions.request(alice, `(update: (${link} ${w.t.Secret} ${link}))`), /Forbidden/);
  assert.deepEqual(sessions.created(alice), new Set([link]));
  assert.deepEqual(tx.getLink(link), before);
  assert.equal(entriesWith(log, commit).length, 1);
});

test('a thrown request rolls back and retains ownership even on exceptional exits', () => {
  for (const permitted of [true, false]) {
    const w = new World();
    const tx = openTx({ store: w.links });
    const sessions = permitted
      ? LinksSessions.withPermissions(tx, w.policy)
      : new LinksSessions(tx);
    const id = sessions.open(w.v.alice);
    const bad = new Proxy(
      {},
      {
        get() {
          throw new Error('injected panic');
        },
      },
    );
    const document = new Proxy([], {
      get(target, property) {
        if (property === 'length' && tx.hasOpenTransaction()) throw bad;
        return target[property];
      },
    });
    assert.throws(() => sessions.execute(id, document));
    assert.equal(tx.hasOpenTransaction(), false);
    assert.deepEqual(sessions.created(id), new Set());
  }
});

test('rollback failure preserves the original refusal in the reply', () => {
  const tx = faulty(openTx({ store: namedMemory() })).fail('rollback');
  const sessions = new LinksSessions(tx);
  const original = tx.beginRequest;
  tx.beginRequest = () => original(tx);
  assert.match(sessions.request(sessions.open(), '(get-name: x)'), /error:.*injected rollback/);
});
