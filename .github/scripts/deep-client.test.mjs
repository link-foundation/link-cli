import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('DeepClient reports a failed install before starting the server', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'deep-install-'));
  try {
    const script = fileURLToPath(new URL('../../examples/deep-client/run.sh', import.meta.url));
    const server = 'touch "$STARTED"; echo "listening on 127.0.0.1:1"; exec sleep 10';
    const result = spawnSync('bash', [script, 'bash', '-c', server], {
      encoding: 'utf8',
      env: {
        ...process.env,
        STARTED: join(scratch, 'started'),
        npm_config_cache: join(scratch, 'empty-cache'),
        npm_config_offline: 'true',
      },
      timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /ENOTCACHED/);
    assert.equal(existsSync(join(scratch, 'started')), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
