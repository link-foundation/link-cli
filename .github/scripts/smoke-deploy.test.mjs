import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(
  new URL('../../examples/object-storage/deploy/smoke-deploy.sh', import.meta.url),
);

function deploy(verbose) {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-smoke-'));
  function stub(name, command) {
    writeFileSync(join(dir, name), '#!/bin/bash\n' + command, { mode: 0o755 });
  }
  try {
    stub(
      'docker',
      'echo "docker $*"; if [[ $1 == secret && $2 == create ]]; then cat >/dev/null; fi',
    );
    stub('sleep', 'exit 0');
    stub('python', 'echo "client $2 $5"');
    // A partial transfer can print a real status before curl times out.
    stub(
      'curl',
      `echo "probe $*" >&2
if [[ ! -e "$MARKER" ]]; then
  touch "$MARKER"
  echo 403
  exit 28
fi
echo 403`,
    );
    return spawnSync('bash', [script, 'swarm'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: dir + ':' + process.env.PATH,
        MARKER: join(dir, 'partial'),
        PYTHON: join(dir, 'python'),
        CI_VERBOSE: verbose,
      },
      timeout: 5000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Swarm retries incomplete HTTP responses before checking both replicas', () => {
  const { status, stderr, stdout } = deploy('');
  assert.equal(status, 0, stderr);
  const probes = stderr.split('\n').filter((line) => line.startsWith('probe '));
  assert.equal(probes.length, 4, stderr);
  for (const probe of probes) assert.match(probe, /--max-time [1-9]\d* /);
  assert.equal(probes[0], probes[1]);
  assert.doesNotMatch(stderr, /curl=28/);
  assert.doesNotMatch(stdout, /docker swarm init/);
  assert.match(stdout, /client http:\/\/127\.0\.0\.1:9011 expect/);
  assert.match(stdout, /client http:\/\/127\.0\.0\.1:9012 expect/);
  assert.match(stdout, /docker stack rm clink-smoke/);
});

test('verbose deployment identifies the failed endpoint without exposing keys', () => {
  const { status, stderr } = deploy('true');
  assert.equal(status, 0, stderr);
  assert.match(stderr, /127\.0\.0\.1:9000 .*curl=28/);
  assert.doesNotMatch(stderr, /clink-secret/);
});
