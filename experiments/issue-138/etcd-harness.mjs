// Keep ten ticks per election on loopback. Three randomized election rounds
// (up to 19 ticks each) fit within the existing 30 polls spaced 100 ms apart.
export const localRaftArgs = ['--heartbeat-interval', '50', '--election-timeout', '500'];

// Harness options are not etcd flags. Passing them on makes etcd log warnings.
export function memberEnvironment(memory, parent = process.env) {
  const env = { ...parent, GOMEMLIMIT: memory };
  delete env.ETCD_BIN;
  delete env.ETCD_TEST_VERBOSE;
  delete env.ETCD_LOG_LEVEL;
  return env;
}

export async function memberStatus(endpoint, fetch = globalThis.fetch) {
  const response = await fetch(`${endpoint}/v3/maintenance/status`, {
    method: 'POST',
    body: '{}',
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw Error(`member status HTTP ${response.status}`);
  const status = await response.json();
  if (!status.header?.member_id || !status.leader || status.leader === '0') {
    throw Error(`member has no leader at ${endpoint} (term ${status.raftTerm ?? '?'})`);
  }
  return status;
}

// Require agreement and a leader in the sampled group. A majority that still
// reports the paused member has not elected its replacement yet.
export function electedMember(statuses) {
  const leader = statuses[0]?.leader;
  if (!leader || statuses.some((status) => status.leader !== leader)) {
    throw Error(
      `members disagree on leader: ${statuses.map((status) => status.leader).join(', ')}`,
    );
  }
  if (statuses.some((status) => status.raftTerm !== statuses[0].raftTerm)) {
    throw Error(
      `members disagree on term: ${statuses.map((status) => status.raftTerm).join(', ')}`,
    );
  }
  const index = statuses.findIndex((status) => status.header.member_id === leader);
  if (index < 0) throw Error(`reported leader ${leader} is outside the sampled group`);
  return index;
}

// Each intended member must be ready before injecting failures. A majority's
// readiness alone says nothing about a slower member's listening socket.
export async function waitForMembers(
  endpoints,
  {
    fetch = globalThis.fetch,
    attempts = 30,
    pause = (ms) => new Promise((done) => setTimeout(done, ms)),
  } = {},
) {
  return Promise.all(
    endpoints.map(async (endpoint) => {
      let failure;
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          return await memberStatus(endpoint, fetch);
        } catch (error) {
          failure = error;
          await pause(100);
        }
      }
      throw failure;
    }),
  );
}

// Sample the entire live group again after a failed poll. Mixing independent
// successes from different terms can select the very member just stopped.
export async function waitForLeader(
  endpoints,
  {
    fetch = globalThis.fetch,
    attempts = 30,
    pause = (ms) => new Promise((done) => setTimeout(done, ms)),
    verify,
    trace = process.env.ETCD_TEST_VERBOSE === '1' ? console.error : undefined,
  } = {},
) {
  let failure;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const statuses = await Promise.all(
        endpoints.map((endpoint) => memberStatus(endpoint, fetch)),
      );
      trace?.(
        'etcd election status',
        statuses.map(({ header, leader, raftTerm }) => ({
          member: header.member_id,
          leader,
          raftTerm,
        })),
      );
      const leader = electedMember(statuses);
      // Only a read-only readiness probe may be retried after an election.
      await verify?.();
      return leader;
    } catch (error) {
      failure = error;
      trace?.('etcd election pending', attempt + 1, error.message);
      if (attempt + 1 < attempts) await pause(100);
    }
  }
  throw failure;
}
