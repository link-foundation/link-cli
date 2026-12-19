import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EngineClient,
  WasmEngine,
  createWasmClient,
  UnsupportedError,
  LinksError,
} from '../src/index.js';
import { WasmTransport, transferHandle, canTransferHandle } from '../src/wasm.js';

test('transaction controls run after queued requests and failures do not break the queue', async () => {
  const events = [];
  const session = {
    request(text) {
      events.push(text);
      return '(count: 0)';
    },
    commit() {
      events.push('commit');
      throw new Error('conflict');
    },
    rollback() {
      events.push('rollback');
    },
    free() {
      events.push('free');
    },
  };
  const client = new EngineClient(session);
  client.require('atomicTransactions', 'rollback');
  assert.throws(() => client.require('durableFlush'), UnsupportedError);
  const request = client.count();
  const commit = client.commit();
  await request;
  await assert.rejects(commit, LinksError);
  await client.rollback();
  await client.close();
  assert.deepEqual(events, ['(count: ())', 'commit', 'rollback', 'free']);
  await assert.rejects(client.commit(), /closed/);
});

test('savepoint controls keep queue order, forward tokens and report failures', async () => {
  const events = [];
  const session = {
    request(text) {
      events.push(text);
      return '(count: 0)';
    },
    commit() {},
    rollback() {},
    savepoint() {
      events.push('savepoint');
      return 7n;
    },
    rollbackTo(token) {
      events.push(`rollbackTo ${token}`);
    },
    releaseSavepoint(token) {
      events.push(`release ${token}`);
      throw new Error('unknown savepoint');
    },
    free() {},
  };
  const client = new EngineClient(session);
  const request = client.count();
  const token = await client.savepoint();
  await request;
  assert.equal(token, 7n);
  await client.rollbackTo(token);
  await assert.rejects(client.releaseSavepoint(token), (error) => {
    assert.ok(error instanceof LinksError);
    assert.equal(error.outcome, 'failed');
    return /unknown savepoint/.test(error.message);
  });
  await client.close();
  assert.deepEqual(events, ['(count: ())', 'savepoint', 'rollbackTo 7', 'release 7']);
  await assert.rejects(client.savepoint(), /closed/);
});

test('sessions built before savepoints refuse the controls instead of ignoring them', async () => {
  const client = new EngineClient({ request: () => '', commit() {}, rollback() {}, free() {} });
  await assert.rejects(client.savepoint(), UnsupportedError);
  await client.close();
});

test('ordinary wasm stores cannot be sent transaction controls', async () => {
  assert.throws(() => new EngineClient({ request: () => '' }), TypeError);
  const client = createWasmClient({ request: () => '', free() {} });
  await assert.rejects(client.transport.control('commit'), UnsupportedError);
  await client.close();
});

test('engine wrapper preserves decimal addresses and passes explicit policies', () => {
  let freed = 0;
  const backups = [];
  class Native {
    constructor(options, journal) {
      assert.equal(options, '{"isolation":"snapshot"}');
      assert.equal(journal, '["record"]');
    }
    journal() {
      return '["record"]';
    }
    exportCheckpoint(revision) {
      return revision === undefined ? '["checkpoint"]' : `["checkpoint ${revision}"]`;
    }
    backup(destination, revision) {
      backups.push([destination, revision]);
      return 4n;
    }
    backupIncremental(destination) {
      backups.push([destination]);
      return 5n;
    }
    snapshot(revision) {
      assert.equal(revision, 10n);
      return '{"revision":"10","rows":[{"index":"4294967295","source":"0","target":"1","name":null}]}';
    }
    begin() {
      return { request: () => '', commit: () => 1n, rollback() {}, free() {} };
    }
    free() {
      freed++;
    }
  }
  const engine = new WasmEngine({ StagedEngine: Native }, { isolation: 'snapshot' }, ['record']);
  assert.equal(engine.snapshot('10').rows[0].index, 4294967295n);
  assert.deepEqual(engine.journal(), ['record']);
  assert.deepEqual(engine.exportCheckpoint(), ['checkpoint']);
  assert.deepEqual(engine.exportCheckpoint('3'), ['checkpoint 3']);
  const destination = {};
  assert.equal(engine.backup(destination), 4n);
  assert.equal(engine.backup(destination, { revision: 3 }), 4n);
  assert.deepEqual(backups, [
    [destination, undefined],
    [destination, 3n],
  ]);
  assert.equal(engine.backupIncremental(destination), 5n);
  assert.deepEqual(backups[2], [destination]);
  assert.ok(engine.begin() instanceof EngineClient);
  engine.close();
  engine.close();
  assert.equal(freed, 1);
  assert.throws(() => engine.begin(), /closed/);
  assert.throws(() => engine.exportCheckpoint(), /closed/);
  assert.throws(() => engine.backup(destination), /closed/);
  assert.throws(() => engine.backupIncremental(destination), /closed/);
  assert.throws(() => new WasmEngine({}), /StagedEngine/);
});

test('restoring a backup passes its logs and revision to the binding', () => {
  const calls = [];
  class Native {
    static restoreBackup(...call) {
      calls.push(call);
      return 3n;
    }
  }
  const binding = { StagedEngine: Native };
  const [source, destination] = [{}, {}];
  assert.equal(WasmEngine.restoreBackup(binding, source, destination), 3n);
  assert.equal(WasmEngine.restoreBackup(binding, source, destination, { revision: 2 }), 3n);
  assert.deepEqual(calls, [
    [source, destination, undefined],
    [source, destination, 2n],
  ]);
  assert.throws(() => WasmEngine.restoreBackup({}, source, destination), /restoreBackup/);
  assert.throws(
    () => WasmEngine.restoreBackup({ StagedEngine: class {} }, source, destination),
    /restoreBackup/,
  );
});

test('custom logs pass through to the binding with explicit capabilities', async () => {
  const log = { supportsDurableFlush: true };
  class Native {
    static withLog(options, adapter) {
      assert.equal(options, '{"requireDurableFlush":true}');
      assert.equal(adapter, log);
      return new Native();
    }
    begin() {
      return { request: () => '', commit: () => 1n, rollback() {}, free() {} };
    }
    free() {}
  }
  const engine = new WasmEngine({ StagedEngine: Native }, { requireDurableFlush: true }, log);
  const session = engine.begin();
  session.require('durableFlush', 'persistent', 'crashConsistency');
  await session.rollback();
  await session.close();
  engine[Symbol.dispose]();
  assert.throws(() => engine.snapshot(), /closed/);
  assert.throws(() => engine.journal(), /closed/);
});

test('a failing capability getter cannot leak an allocated native engine', () => {
  let allocated = 0;
  class Native {
    static withLog() {
      allocated++;
      return {};
    }
    forkWithLog() {
      allocated++;
      return {};
    }
    resumeWithLog() {
      allocated++;
      return {};
    }
    free() {}
  }
  const log = {
    get supportsDurableFlush() {
      throw new Error('capability unavailable');
    },
  };
  assert.throws(() => new WasmEngine({ StagedEngine: Native }, {}, log), /capability unavailable/);
  const parent = new WasmEngine({ StagedEngine: Native });
  assert.throws(() => parent.fork({}, log), /capability unavailable/);
  assert.throws(() => parent.resumeBranch(log, 'base'), /capability unavailable/);
  parent.close();
  assert.equal(allocated, 0);
});

test('branches pass policies and capabilities, retain ownership and classify uncertain merges', async () => {
  const events = [];
  let failure;
  const log = { supportsDurableFlush: true };
  const session = () => ({
    request: () => '',
    commit: () => 1n,
    rollback() {},
    free() {
      events.push('session freed');
    },
  });
  const branch = () => ({
    engine() {
      return {
        begin: session,
        free() {
          events.push('engine freed');
        },
      };
    },
    mergeBaseRecord() {
      return 'base';
    },
    merge() {
      if (failure) throw failure;
      return 2n;
    },
    free() {
      events.push('branch freed');
    },
  });
  class Native {
    fork(options, journal) {
      assert.equal(options, '{"history":1}');
      assert.equal(journal, '[]');
      return branch();
    }
    forkWithLog(options, adapter) {
      assert.equal(options, '{}');
      assert.equal(adapter, log);
      return branch();
    }
    resume(options, journal, base) {
      assert.equal(options, '{}');
      assert.equal(journal, '["saved"]');
      assert.equal(base, 'base');
      return branch();
    }
    resumeWithLog(options, adapter, base) {
      assert.equal(options, '{"requireDurableFlush":true}');
      assert.equal(adapter, log);
      assert.equal(base, 'base');
      return branch();
    }
    free() {
      events.push('parent freed');
    }
  }
  const parent = new WasmEngine({ StagedEngine: Native });
  const fork = parent.fork({ history: 1 });
  assert.equal(fork.mergeBaseRecord(), 'base');
  assert.equal(fork.merge(), 2n);
  failure = new Error('conflict: overlapping edits');
  assert.throws(
    () => fork.merge(),
    (error) => error instanceof LinksError && error.outcome === 'failed' && error.cause === failure,
  );
  failure = new Error('indeterminate commit: flush failed');
  assert.throws(
    () => fork.merge(),
    (error) => error instanceof LinksError && error.outcome === 'unknown',
  );
  failure = undefined;
  const privateSession = fork.engine.begin();
  assert.throws(() => privateSession.require('persistent'), UnsupportedError);
  fork.close();
  fork.close();
  await privateSession.rollback();
  await privateSession.close();
  assert.throws(() => fork.merge(), /closed/);
  assert.throws(() => fork.mergeBaseRecord(), /closed/);
  const durableFork = parent.fork({}, log);
  const durableSession = durableFork.engine.begin();
  durableSession.require('persistent', 'durableFlush');
  await durableSession.close();
  durableFork[Symbol.dispose]();
  parent.resumeBranch(['saved'], 'base').close();
  parent.resumeBranch(log, 'base', { requireDurableFlush: true }).close();
  parent.close();
  assert.throws(() => parent.fork(), /closed/);
  assert.throws(() => parent.resumeBranch([], 'base'), /closed/);
  assert.equal(events.filter((event) => event === 'engine freed').length, 4);
  assert.equal(events.filter((event) => event === 'branch freed').length, 4);
  assert.equal(events.filter((event) => event === 'session freed').length, 2);
  assert.equal(events.at(-1), 'parent freed');
});

test('snapshot without a revision requests the current native state', () => {
  class Native {
    snapshot(revision) {
      assert.equal(revision, undefined);
      return '{"revision":"0","rows":[]}';
    }
    free() {}
  }
  const engine = new WasmEngine({ StagedEngine: Native });
  assert.deepEqual(engine.snapshot(), { revision: 0n, rows: [] });
  engine.close();
});

function groupBinding(events, { failAllocate = false, failAdd = false, failCommit = false } = {}) {
  return {
    StagedEngine: class {
      begin() {
        return {
          request(text) {
            events.push(text);
            return '(count: 0)';
          },
          commit() {
            events.push('individual commit');
            return 1n;
          },
          rollback() {
            events.push('rollback');
          },
          free() {
            events.push('session free');
          },
        };
      }
      group() {
        if (failAllocate) throw new Error('allocation failed');
        let members = [];
        return {
          add(session) {
            events.push('add');
            members.push(session);
            if (failAdd) throw new Error('add failed');
          },
          commit() {
            events.push('group commit');
            if (failCommit) throw new Error('group failed');
            return JSON.stringify(
              members.map((_, i) =>
                i === 0
                  ? { status: 'committed', revision: '9007199254740993' }
                  : i === 1
                    ? { status: 'aborted', error: 'conflict' }
                    : { status: 'indeterminate', error: 'reopen' },
              ),
            );
          },
          free() {
            events.push('group free');
            for (const member of members) member.free();
            members = [];
          },
        };
      }
      free() {
        events.push('engine free');
      }
    },
  };
}

test('group commit drains prior queues, reserves members and owns native handles through engine close', async () => {
  const events = [];
  const engine = new WasmEngine(groupBinding(events));
  const a = engine.begin(),
    b = engine.begin(),
    c = engine.begin();
  // Both successful and failed queued requests settle before transfer.
  const pending = a.count();
  const invalid = b.requestText('count', { signal: AbortSignal.abort() });
  const result = engine.commitGroup([a, b, c]);
  await assert.rejects(engine.commitGroup([a]), /open sessions/);
  await assert.rejects(a.count(), (error) => error.outcome === 'not-sent');
  await assert.rejects(a.commit(), (error) => error.outcome === 'not-sent');
  const closing = a.close();
  engine.close();
  assert.equal(await pending, 0n);
  await assert.rejects(invalid);
  assert.deepEqual(await result, [
    { status: 'committed', revision: 9007199254740993n },
    { status: 'aborted', error: 'conflict' },
    { status: 'indeterminate', error: 'reopen' },
  ]);
  await closing;
  await b.close();
  await c.close();
  assert.ok(events.indexOf('(count: ())') < events.indexOf('add'));
  assert.equal(events.filter((event) => event === 'session free').length, 3);
  assert.equal(events.filter((event) => event === 'group free').length, 1);
  assert.ok(!events.includes('individual commit'));
  await assert.rejects(engine.commitGroup([]), /closed/);
});

test('group validation rejects invalid and closing members before consuming any handle', async () => {
  const events = [];
  const engine = new WasmEngine(groupBinding(events));
  const other = new WasmEngine(groupBinding(events));
  const local = engine.begin(),
    foreign = other.begin();
  const closed = engine.begin();
  await closed.close();
  const closing = engine.begin();
  const close = closing.close();
  for (const invalid of [
    null,
    {},
    [local, local],
    [foreign],
    [closed],
    [closing],
    [local, null],
    // eslint-disable-next-line no-sparse-arrays -- a hole is the invalid input under test.
    [local, ,],
  ]) {
    await assert.rejects(engine.commitGroup(invalid), TypeError);
  }
  await close;
  assert.equal(await local.commit(), 1n);
  assert.equal(await foreign.commit(), 1n);
  assert.deepEqual(await engine.commitGroup([]), []);
  await local.close();
  await foreign.close();
  engine.close();
  other.close();
});

test('allocation errors preserve sessions, while add and commit errors clean up every consumed handle', async () => {
  for (const flag of ['failAllocate', 'failAdd', 'failCommit']) {
    const events = [];
    const engine = new WasmEngine(groupBinding(events, { [flag]: true }));
    const a = engine.begin(),
      b = engine.begin();
    await assert.rejects(engine.commitGroup([a, b]), /failed/);
    if (flag === 'failAllocate') assert.equal(await a.commit(), 1n);
    else await assert.rejects(a.commit(), /commit group/);
    await a.close();
    await b.close();
    engine.close();
    assert.equal(events.filter((event) => event === 'session free').length, 2);
    assert.equal(
      events.filter((event) => event === 'group free').length,
      flag === 'failAllocate' ? 0 : 1,
    );
  }
});

test('internal transfers require ownership and cannot repeat', async () => {
  const session = { request: () => '(count: 0)', free() {} };
  const borrowed = new WasmTransport(session);
  assert.equal(borrowed[canTransferHandle](), false);
  assert.throws(() => borrowed[transferHandle](), /closed or already transferred/);
  await borrowed.close();
  const owned = new WasmTransport(session, { owned: true });
  const handle = await owned[transferHandle]();
  assert.equal(handle, session);
  assert.throws(() => owned[transferHandle](), /closed or already transferred/);
  await owned.close();
});

test('forkAndMerge awaits edits and frees private handles on success, failure and conflict', async () => {
  const events = [];
  let conflict = false;
  class Native {
    fork(options, journal) {
      assert.equal(options, '{}');
      assert.equal(journal, '[]');
      return {
        engine: () => ({
          begin: () => ({
            request: () => '',
            rollback() {},
            commit() {
              events.push('commit');
              return 1n;
            },
            free: () => events.push('session freed'),
          }),
          free: () => events.push('engine freed'),
        }),
        merge() {
          events.push('merge');
          if (conflict) throw new Error('conflict: divergent edits');
          return 2n;
        },
        free: () => events.push('branch freed'),
      };
    }
    free() {}
  }
  const parent = new WasmEngine({ StagedEngine: Native });
  const edit = async (tx) => {
    await tx.requestText('()');
    events.push('edited');
  };
  assert.equal(await parent.forkAndMerge(edit), 2n);
  const completed = ['edited', 'commit', 'session freed', 'merge', 'engine freed', 'branch freed'];
  assert.deepEqual(events.splice(0), completed);
  await assert.rejects(
    parent.forkAndMerge(() => {
      throw new Error('cancel');
    }),
    /cancel/u,
  );
  assert.deepEqual(events.splice(0), ['session freed', 'engine freed', 'branch freed']);
  conflict = true;
  await assert.rejects(parent.forkAndMerge(edit), /conflict/u);
  assert.deepEqual(events, completed);
  parent.close();
});
