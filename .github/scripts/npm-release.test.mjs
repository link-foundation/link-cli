import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJobs, workflows } from './workflow-files.mjs';

for (const name of ['js-client', 'js-server']) {
  test(`${name}: pull requests validate the tarball without npm registry credentials`, () => {
    const { text } = workflows.find((workflow) => workflow.name === `${name}.yml`);
    const jobs = readJobs(text);
    const { body: pack } = jobs.find((job) => job.name === 'package-check');
    const { body: release } = jobs.find((job) => job.name === 'release');
    const { body: preflight } = jobs.find((job) => job.name === 'release-preflight');
    const { body: publicPackage } = jobs.find((job) => job.name === 'verify-public-package');
    const { body: status } = jobs.find((job) => job.name === 'pipeline-status');
    const mainOnly = /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/;
    assert.match(pack, /if: inputs\.verify_trusted_publishing != true/);
    assert.match(
      pack,
      /shell: bash\n +run: npm pack --dry-run --json \| node .*check-npm-tarball-size\.mjs/,
    );
    assert.doesNotMatch(pack, /main-writer|npm (view|publish)|id-token: write/);
    assert.match(release, mainOnly);
    assert.match(release, /needs: \[release-preflight, package-check,/);
    assert.match(preflight, mainOnly);
    assert.match(publicPackage, /needs: \[release\]/);
    assert.match(publicPackage, /run: bash .*verify-public-npm-package\.sh/);
    assert.doesNotMatch(publicPackage, /id-token: write|secrets\.|registry-url:|main-writer/);
    assert.match(status, /^ {6}- verify-public-package$/m);
  });
}

test('the npm tarball size check requires a report and identifies the largest files on failure', () => {
  const script = fileURLToPath(new URL('./check-npm-tarball-size.mjs', import.meta.url));
  const validate = (report) =>
    spawnSync(process.execPath, [script], {
      input: JSON.stringify(report),
      encoding: 'utf8',
    });
  const maxTarballBytes = 157 * 1024 * 1024;
  const pack = {
    name: 'fixture',
    size: maxTarballBytes,
    files: [
      { path: 'small.js', size: 1 },
      { path: 'large.bin', size: maxTarballBytes },
    ],
  };
  const accepted = validate([pack]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /compressed bytes/);

  const oversized = validate([{ ...pack, size: maxTarballBytes + 1 }]);
  assert.equal(oversized.status, 1);
  assert.match(oversized.stderr, /Largest files: "large\.bin".*"small\.js"/);

  const missing = validate([]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Expected one npm pack report/);
});

test('server publication waits for cross-language database compatibility', () => {
  const { text } = workflows.find((workflow) => workflow.name === 'js-server.yml');
  const release = readJobs(text).find((job) => job.name === 'release');
  assert.match(release.body, /needs: \[.*\bbinary-compat\b.*\]/);
});

test('server release skips existing versions and publishes only a missing version via OIDC', () => {
  const { text } = workflows.find((workflow) => workflow.name === 'js-server.yml');
  const { body } = readJobs(text).find((job) => job.name === 'release');
  assert.match(body, /id-token: write/);
  assert.doesNotMatch(body, /secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN/);
  assert.match(body, /- name: Publish to npm\n +if: steps\.check\.outputs\.published == 'false'/);
  assert.match(body, /npm publish --access public --provenance/);
  const lookup = /id: check\n +run: \|\n((?: {10}.*\n)+)/.exec(body)[1];
  for (const [code, expected] of [
    ['', 'true'],
    ['E404', 'false'],
    ['E503', null],
  ]) {
    const result = spawnSync(
      'bash',
      [
        '-e',
        '-c',
        `
      npm() {
        [[ "$1" == view && "$2" == @link-foundation/link-cli-server@* ]] || return 1
        if [[ -n "$CODE" ]]; then echo "npm error code $CODE"; return 1; fi
      }
      GITHUB_OUTPUT=$(mktemp)
      trap 'cat "$GITHUB_OUTPUT"; rm -f "$GITHUB_OUTPUT"' EXIT
      ${lookup}
    `,
      ],
      {
        cwd: new URL('../../js/server/', import.meta.url),
        env: { PATH: process.env.PATH, CODE: code },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, expected === null ? 1 : 0, result.stderr);
    if (expected === null) assert.doesNotMatch(result.stdout, /published=/);
    else assert.ok(result.stdout.includes(`published=${expected}`));
  }
});
