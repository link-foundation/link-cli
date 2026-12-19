import assert from 'node:assert/strict';
import test from 'node:test';
import {
  electedMember,
  localRaftArgs,
  memberEnvironment,
  waitForLeader,
  waitForMembers,
} from './etcd-harness.mjs';

test('a replacement is required while the leader is paused, and any member may lead after healing', () => {
  const statuses = (members, leader) =>
    members.map((member_id) => ({ header: { member_id }, leader }));
  const majority = ['n0', 'n2'];
  assert.throws(() => electedMember(statuses(majority, 'n1')), /outside the sampled group/);
  assert.throws(
    () => electedMember([...statuses(['n0'], 'n0'), ...statuses(['n2'], 'n2')]),
    /disagree on leader/,
  );
  assert.equal(electedMember(statuses(majority, 'n2')), 1);
  assert.equal(electedMember(statuses(['n0', 'n1', 'n2'], 'n1')), 1);
});

test('a ready majority cannot hide a slow third member', async () => {
  const calls = new Map();
  let pauses = 0;
  const status = await waitForMembers(['http://n0', 'http://n1', 'http://n2'], {
    pause: async () => {
      pauses++;
    },
    fetch: async (url) => {
      const count = (calls.get(url) ?? 0) + 1;
      calls.set(url, count);
      if (url.includes('n1') && count === 1) throw Error('ECONNREFUSED');
      if (url.includes('n1') && count === 2) return new Response('{}', { status: 503 });
      if (url.includes('n1') && count === 3) return Response.json({ leader: '0' });
      return Response.json({ header: { member_id: url }, leader: 'elected' });
    },
  });
  assert.equal(status.length, 3);
  assert.equal(pauses, 3);
  assert.deepEqual([...calls.values()].sort(), [1, 1, 4]);
});
test('readiness has a finite attempt limit and preserves the failure', async () => {
  let calls = 0;
  await assert.rejects(
    waitForMembers(['http://absent'], {
      attempts: 2,
      pause: async () => {},
      fetch: async () => {
        calls++;
        throw Error('still absent');
      },
    }),
    /still absent/,
  );
  assert.equal(calls, 2);
});

test('two inconclusive Raft rounds fit before the replacement is observed', async () => {
  // Default etcd clocks on fa820abe were 100 ms / 1 s. The last possible
  // election tick is 2 * electionTicks - 1 for each randomized round.
  const flags = localRaftArgs;
  const heartbeat = Number(flags[flags.indexOf('--heartbeat-interval') + 1]);
  const election = Number(flags[flags.indexOf('--election-timeout') + 1]);
  assert.ok(heartbeat > 0);
  assert.equal(election / heartbeat, 10);
  const round = 2 * election - heartbeat;
  let elapsed = 0;
  let reads = 0;
  const options = {
    pause: async (ms) => {
      elapsed += ms;
    },
    fetch: async (url) => {
      const member_id = new URL(url).hostname;
      const leader = elapsed < round ? 'paused' : elapsed < 3 * round ? '0' : 'n2';
      return Response.json({ header: { member_id }, leader });
    },
    verify: async () => {
      reads++;
    },
  };
  const endpoints = ['http://n1', 'http://n2'];
  assert.equal(await waitForLeader(endpoints, options), 1);
  assert.equal(reads, 1);
  assert.ok(elapsed >= 3 * round && elapsed < 3000);
});

test('election probes require agreement in the same term and a successful read', async () => {
  let round = 0;
  let reads = 0;
  const messages = [];
  const endpoints = ['http://n1', 'http://n2'];
  const options = {
    attempts: 3,
    pause: async () => {
      round++;
    },
    trace: (...args) => messages.push(args),
    fetch: async (url) => {
      const member_id = new URL(url).hostname;
      const raftTerm = round === 0 && member_id === 'n1' ? '1' : '2';
      return Response.json({ header: { member_id }, leader: 'n1', raftTerm });
    },
    verify: async () => {
      if (++reads === 1) throw Error('read still unavailable');
    },
  };
  assert.equal(await waitForLeader(endpoints, options), 0);
  assert.equal(reads, 2);
  assert.match(messages[1][2], /disagree on term/);
  assert.match(messages[3][2], /read still unavailable/);
});

test('a permanently stale leader fails within the poll budget without reading', async () => {
  let polls = 0;
  await assert.rejects(
    waitForLeader(['http://n1', 'http://n2'], {
      attempts: 3,
      pause: async () => {},
      fetch: async (url) => {
        polls++;
        return Response.json({ header: { member_id: new URL(url).hostname }, leader: 'paused' });
      },
      verify: () => assert.fail('cannot read before the election'),
    }),
    /outside the sampled group/,
  );
  assert.equal(polls, 6);
});

test('etcd children receive the heap limit without harness-only settings', () => {
  const env = memberEnvironment('80MiB', {
    ETCD_BIN: '/bin/etcd',
    ETCD_TEST_VERBOSE: '1',
    ETCD_LOG_LEVEL: 'warn',
    ETCD_NAME: 'member',
  });
  assert.equal(env.ETCD_NAME, 'member');
  assert.equal(env.GOMEMLIMIT, '80MiB');
  assert.equal(env.ETCD_BIN, undefined);
  assert.equal(env.ETCD_TEST_VERBOSE, undefined);
  assert.equal(env.ETCD_LOG_LEVEL, undefined);
});
