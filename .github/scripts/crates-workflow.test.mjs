import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readJobs, workflows } from './workflow-files.mjs';

const rust = workflows.find(({ name }) => name === 'rust.yml');
const jobs = Object.fromEntries(readJobs(rust.text).map(({ name, body }) => [name, body]));
const condition = (name) => /^ {4}if: (.*)$/m.exec(jobs[name])?.[1];

test('only main release jobs request the crates.io environment claim', () => {
  const privileged = [
    'release-preflight',
    'verify-trusted-publishing',
    'auto-release',
    'manual-release',
  ];
  assert.deepEqual(
    Object.keys(jobs).filter((name) => /environment: release/.test(jobs[name])),
    privileged,
  );
  for (const name of privileged) {
    assert.match(condition(name), /github\.ref == 'refs\/heads\/main' &&/);
    assert.match(jobs[name], /^ {6}id-token: write$/m);
    assert.match(jobs[name], /uses: rust-lang\/crates-io-auth-action@/);
    assert.doesNotMatch(jobs[name], /continue-on-error:/);
  }
  assert.equal(
    condition('release-preflight'),
    "github.ref == 'refs/heads/main' && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.release_mode == 'instant'))",
  );
  assert.match(
    jobs['release-preflight'],
    /permissions:\n {6}contents: read\n {6}id-token: write\n {4}concurrency:/,
  );
});

test('PR and changelog advisories have no publishing credentials', () => {
  assert.equal(
    condition('release-advisory'),
    "github.event_name == 'pull_request' || (github.event_name == 'workflow_dispatch' && inputs.release_mode == 'changelog-pr')",
  );
  const job = jobs['release-advisory'];
  assert.match(job, /run: node .github\/scripts\/release-preflight.mjs crates/);
  assert.match(job, /RELEASE_MODE: \$\{\{ inputs.release_mode \}\}/);
  assert.doesNotMatch(job, /environment:|secrets\.|id-token|: write|crates-io-auth|CARGO_.*TOKEN/);
  assert.doesNotMatch(jobs['changelog-pr'], /environment:|id-token|crates-io-auth|CARGO_.*TOKEN/);
  assert.match(jobs['pipeline-status'], /^ {6}- release-advisory$/m);
});

test('verification requires an enabled, successful exchange without a checkout or upload', (t) => {
  const name = 'verify-trusted-publishing';
  assert.equal(
    condition(name),
    "github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && inputs.release_mode == 'verify-trusted-publishing'",
  );
  const job = jobs[name];
  assert.match(job, /permissions:\n {6}id-token: write\n {4}concurrency:/);
  assert.match(
    job,
    /if: vars\.CRATES_IO_TRUSTED_PUBLISHING == 'true'\n +uses: rust-lang\/crates-io-auth-action@/,
  );
  assert.match(job, /CARGO_REGISTRY_TOKEN: \$\{\{ steps\.auth\.outputs\.token \}\}/);
  assert.doesNotMatch(
    job,
    /checkout|secrets\.|publish-crate|release-preflight\.mjs|cargo publish|version-and-commit/,
  );
  assert.equal(job.match(/^ {6}- /gm).length, 2);
  const confirmation = /run: \|\n((?: {10}.*\n)+)/.exec(job)[1];
  const scratch = mkdtempSync(join(tmpdir(), 'crates-verification-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const summary = join(scratch, 'summary');
  for (const token of ['', 'mock-credential']) {
    const result = spawnSync('bash', ['-e', '-c', confirmation], {
      env: { CARGO_REGISTRY_TOKEN: token, GITHUB_STEP_SUMMARY: summary },
      encoding: 'utf8',
    });
    assert.equal(result.status === 0, !!token, result.stderr);
    if (token) {
      const message = readFileSync(summary, 'utf8');
      assert.match(message, /OIDC authentication succeeded/);
      assert.doesNotMatch(message, /mock-credential/);
    } else assert.match(result.stderr, /CRATES_IO_TRUSTED_PUBLISHING/);
    assert.doesNotMatch(result.stdout + result.stderr, /mock-credential/);
  }
});

test('both publishers reject absent credentials before calling the publish helper', () => {
  for (const name of ['auto-release', 'manual-release']) {
    const job = jobs[name];
    assert.match(
      job,
      /\$\{CARGO_REGISTRY_TOKEN:\?[^}]+\}"\n +rust-script rust\/scripts\/publish-crate.rs/,
    );
    assert.match(job, /GITHUB_STEP_SUMMARY/);
  }
});
