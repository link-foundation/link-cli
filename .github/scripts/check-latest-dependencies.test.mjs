// Tests for the dependency freshness check. They use no network: the parsers
// and the version comparison decide whether a declared version is behind, so
// a parser that misses an entry would be a silent false negative.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  blockerOf,
  checkNpmLockfiles,
  compareVersions,
  debianReleases,
  debianStable,
  diffPackageLocks,
  fetchJson,
  fetchText,
  isOutdated,
  latestRunner,
  latestStable,
  parseCargoManifest,
  parseCargoUpdates,
  parseCsproj,
  parseDockerfile,
  parsePackageJson,
  parsePackageLock,
  parsePreCommitConfig,
  parseRequirements,
  parseRunnerLabels,
  parseScriptUbuntuImages,
  parseTargetFrameworks,
  parseWorkflowActions,
  parsePinnedWorkflowActions,
  parseWorkflowTools,
  rustStable,
  verdict,
  versionParts,
  withRetries,
} from './check-latest-dependencies.mjs';

test('pinned Python tooling participates in freshness checks instead of disappearing', () => {
  assert.deepEqual(parseRequirements('# CI tools\nruff==0.17.4\nmypy==2.4.1\n'), [
    { name: 'ruff', version: '0.17.4' },
    { name: 'mypy', version: '2.4.1' },
  ]);
  assert.throws(() => parseRequirements('ruff>=0.17'), /Unsupported/);
});

test('requirements with wheel hashes still participate in freshness checks', () => {
  const hash = `--hash=sha256:${'a'.repeat(64)}`;
  assert.deepEqual(parseRequirements(`zizmor==1.33.1 ${hash}\n`), [
    { name: 'zizmor', version: '1.33.1' },
  ]);
  assert.throws(() => parseRequirements('zizmor==1.33.1 --hash=sha256:bad'), /Unsupported/);
});

test('versions compare numerically, not as text', () => {
  assert.deepEqual(versionParts('v24.21.0'), [24, 21, 0]);
  assert.deepEqual(versionParts('10.0.x'), [10, 0]);
  assert.deepEqual(versionParts('1.2.3-beta.1'), [1, 2, 3]);
  // An exact Cargo requirement is still audited, not silently skipped.
  assert.deepEqual(versionParts('=0.3.5'), [0, 3, 5]);
  assert.equal(compareVersions('0.2.129', '0.2.13'), 1);
  assert.equal(compareVersions('2.0', '2.0.0'), 0);
  assert.equal(compareVersions('18.9.0', '18.10.1'), -1);
});

test('a declared version is compared only as far as it is written', () => {
  assert.equal(isOutdated('v7', 'v7'), false);
  assert.equal(isOutdated('v6', 'v7'), true);
  assert.equal(isOutdated('=0.3.5', '0.3.6'), true);
  assert.equal(isOutdated('=0.3.6', '0.3.6'), false);
  assert.equal(isOutdated('24.x', 'v24.21.0'), false);
  assert.equal(isOutdated('20.x', 'v24.21.0'), true);
  assert.equal(isOutdated('10.0.x', '10.0'), false);
  assert.equal(isOutdated('2.0.20', '2.0.21'), true);
  assert.equal(isOutdated('2.0.21', '2.0.21'), false);
  // A version ahead of the registry (for example a yanked release) is not behind.
  assert.equal(isOutdated('3.0.0', '2.9.9'), false);
});

test('pre-releases are never the latest version', () => {
  assert.equal(latestStable(['1.0.0', '1.1.0-rc.1', '1.0.1']), '1.0.1');
  assert.equal(latestStable(['v6', 'v6.1.0', 'v7.0.0-beta', 'v7-preview']), 'v6.1.0');
  assert.equal(latestStable([]), undefined);
});

test('every Cargo dependency form is found, path-only ones are skipped', () => {
  const manifest = `
[package]
version = "9.9.9"

[dependencies]
thiserror = "2.0.21" # a comment
link-cli = { path = ".." }
serde = { version = "1.0.229", features = ["derive"] }

[dev-dependencies]
tempfile = "3.27.0"

[target.'cfg(unix)'.dependencies]
libc = "0.2.180"

[dependencies.web-sys]
version = "0.3.106"
features = [
  "console",
]

[features]
default = ["x"]
`;
  assert.deepEqual(parseCargoManifest(manifest), [
    { name: 'thiserror', version: '2.0.21' },
    { name: 'serde', version: '1.0.229' },
    { name: 'tempfile', version: '3.27.0' },
    { name: 'libc', version: '0.2.180' },
    { name: 'web-sys', version: '0.3.106' },
  ]);
});

test('Cargo inline dependencies can span a multiline features array', () => {
  const blocker = 'https://github.com/example/project/issues/42';
  const manifest = `
[target.'cfg(windows)'.dependencies]
windows-sys = { version = "0.61.2", features = [
  "Win32_Foundation",
  # Ignore references inside the array: ${blocker}
  "Win32_System_IO",
] }
other = { features = [
  "a#b",
], version = "1.0.0" } # held back: ${blocker}
local = { path = "..", features = [
  "local",
] }
last = "2.0.0"
`;
  assert.deepEqual(parseCargoManifest(manifest), [
    { name: 'windows-sys', version: '0.61.2' },
    { name: 'other', version: '1.0.0', blocker },
    { name: 'last', version: '2.0.0' },
  ]);
});

test('NuGet package references are found', () => {
  const project = `<ItemGroup>
    <PackageReference Include="xunit" Version="2.9.3" />
    <PackageReference Include="coverlet.collector" Version="10.1.0">
      <PrivateAssets>all</PrivateAssets>
    </PackageReference>
    <ProjectReference Include="..\\Library.csproj" />
  </ItemGroup>`;
  assert.deepEqual(parseCsproj(project), [
    { name: 'xunit', version: '2.9.3' },
    { name: 'coverlet.collector', version: '10.1.0' },
  ]);
});

test('npm ranges lose their operator, and locked versions come from the lock file', () => {
  const manifest = JSON.stringify({
    dependencies: { react: '^19.3.0' },
    devDependencies: { '@vitejs/plugin-react': '~6.1.1', vite: '8.3.2' },
  });
  const dependencies = parsePackageJson(manifest);
  assert.deepEqual(dependencies, [
    { name: 'react', version: '19.3.0' },
    { name: '@vitejs/plugin-react', version: '6.1.1' },
    { name: 'vite', version: '8.3.2' },
  ]);
  const lock = JSON.stringify({
    packages: {
      '': {},
      'node_modules/react': { version: '19.2.8' },
      'node_modules/vite': { version: '8.3.2' },
      'node_modules/nested/node_modules/react': { version: '1.0.0' },
    },
  });
  assert.deepEqual(
    parsePackageLock(
      lock,
      dependencies.map(({ name }) => name),
    ),
    [
      { name: 'react', version: '19.2.8' },
      { name: 'vite', version: '8.3.2' },
    ],
  );
});

test('actions pinned to a major tag are found once per repository', () => {
  const workflow = `
      - uses: actions/checkout@v7
      - uses: github/codeql-action/init@v4
      - uses: github/codeql-action/analyze@v4
      - uses: dtolnay/rust-toolchain@stable
      - uses: ./.github/actions/local
      - uses: actions/setup-node@v7
`;
  assert.deepEqual(parseWorkflowActions(workflow), [
    { name: 'actions/checkout', version: 'v7' },
    { name: 'github/codeql-action', version: 'v4' },
    { name: 'actions/setup-node', version: 'v7' },
  ]);
});

test('runtimes and installed tools are found', () => {
  const workflow = `
        with:
          node-version: '24.x'
          dotnet-version: "10.0.x"
          python-version: '3.14'
      - run: rustup toolchain install 1.98.0 --profile minimal --target wasm32-unknown-unknown
      - run: rustup toolchain install stable --profile minimal
      - uses: taiki-e/install-action@v2
        with:
          tool: cargo-audit@0.22.2, wasm-pack
      - run: cargo install wasm-pack --version 0.14.0 --locked
      - run: cargo install cargo-edit --locked
      - run: |
          pipx run zizmor==1.31.1 --config .github/zizmor.yml \\
            .github
          npm install --global npm@11.21.1
          npm i -g @scope/tool@2.0.0
          npm install --global npm
`;
  assert.deepEqual(parseWorkflowTools(workflow), [
    { kind: 'node', name: 'Node.js', version: '24.x' },
    { kind: 'dotnet', name: '.NET', version: '10.0.x' },
    { kind: 'python', name: 'Python', version: '3.14' },
    { kind: 'rust', name: 'Rust', version: '1.98.0' },
    { kind: 'crate', name: 'cargo-audit', version: '0.22.2' },
    { kind: 'crate', name: 'wasm-pack', version: '0.14.0' },
    { kind: 'pypi', name: 'zizmor', version: '1.31.1' },
    { kind: 'npm', name: 'npm', version: '11.21.1' },
    { kind: 'npm', name: '@scope/tool', version: '2.0.0' },
  ]);
});

// Before issue #216 only the versions above were checked, so npm 11.21.1,
// Python 3.14, Rust 1.98.0, pre-commit-hooks v5.0.0 and the pre-commit ruff
// 0.17.4 stayed behind with the check green.
test('target frameworks of project and props files are .NET versions', () => {
  const project = `
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <TargetFrameworks>net8.0;netstandard2.0;net10.0</TargetFrameworks> <!-- ${issue} -->
  </PropertyGroup>`;
  assert.deepEqual(parseTargetFrameworks(project), [
    { name: '.NET', version: '10.0' },
    { name: '.NET', version: '8.0', blocker: issue },
    { name: '.NET', version: '10.0', blocker: issue },
  ]);
});

// Before issue #220 every job stayed on ubuntu-24.04 and two on macos-15
// after ubuntu-26.04 and macos-26 were the newest images.
test('runner labels and the Ubuntu images of CI scripts are OS versions', () => {
  const workflow = `
jobs:
  lint:
    runs-on: ubuntu-26.04
  test:
    strategy:
      matrix:
        os: [ubuntu-24.04, macos-26-intel, windows-2025]
        include:
          - os: macos-15 # ${issue}
    runs-on: \${{ matrix.os }}
    if: matrix.os == 'ubuntu-22.04'
`;
  assert.deepEqual(parseRunnerLabels(workflow), [
    { name: 'ubuntu', version: '26.04' },
    { name: 'ubuntu', version: '24.04' },
    { name: 'macos', version: '26' },
    { name: 'windows', version: '2025' },
    { name: 'macos', version: '15', blocker: issue },
  ]);
  assert.deepEqual(parseScriptUbuntuImages(`  rust: { image: 'ubuntu:24.04', env: {} },\n`), [
    { name: 'ubuntu', version: '24.04' },
  ]);
});

test('the newest runner of a family is read from the runner-images table, without betas', () => {
  const readme = `
| Image | Architecture | YAML Label |
| Ubuntu 28.04 beta | x64 | \`ubuntu-28.04\` |
| Ubuntu 26.04 | x64 | \`ubuntu-latest\` or \`ubuntu-26.04\` |
| Ubuntu 24.04 | x64 | \`ubuntu-24.04\` |
| macOS 26 | x64 | \`macos-26-intel\` |
| macOS 15 Arm64 | arm64 | \`macos-15\` |
| Windows Server 2025 | x64 | \`windows-latest\`, \`windows-2025\` |
A label outside the table, such as \`ubuntu-30.04\`, does not count.
`;
  assert.equal(latestRunner(readme, 'ubuntu'), '26.04');
  assert.equal(latestRunner(readme, 'macos'), '26');
  assert.equal(latestRunner(readme, 'windows'), '2025');
  assert.equal(isOutdated('24.04', latestRunner(readme, 'ubuntu')), true);
  assert.throws(() => latestRunner(readme, 'freebsd'), /lists no freebsd label/);
});

test('pre-commit hook repositories and additional dependencies are found', () => {
  const config = `
repos:
  - repo: https://github.com/pre-commit/pre-commit-hooks
    rev: v5.0.0 # ${issue}
    hooks:
      - id: trailing-whitespace
  - repo: https://github.com/astral-sh/ruff-pre-commit.git
    rev: 'v0.17.4'
  - repo: local
    hooks:
      - id: python-quality
        additional_dependencies: [ruff==0.17.4, 'mypy==2.4.1']
`;
  assert.deepEqual(parsePreCommitConfig(config), [
    {
      kind: 'release',
      name: 'pre-commit/pre-commit-hooks',
      version: 'v5.0.0',
      blocker: issue,
    },
    { kind: 'release', name: 'astral-sh/ruff-pre-commit', version: 'v0.17.4' },
    { kind: 'pypi', name: 'ruff', version: '0.17.4' },
    { kind: 'pypi', name: 'mypy', version: '2.4.1' },
  ]);
  assert.throws(
    () => parsePreCommitConfig('        additional_dependencies: [ruff]\n'),
    /Unsupported pre-commit additional dependency: ruff/,
  );
  assert.throws(
    () => parsePreCommitConfig('        additional_dependencies:\n          - ruff==0.17.4\n'),
    /Unsupported pre-commit additional_dependencies/,
  );
});

test('Dockerfile base images are checked by runtime version and Debian codename', () => {
  const dockerfile = `
FROM rust:1-slim-trixie AS build
RUN cargo build # ${issue}
# Held back: ${issue}
FROM --platform=linux/amd64 node:26-bookworm-slim AS web
FROM build AS test
FROM debian:trixie-slim
FROM scratch
`;
  assert.deepEqual(parseDockerfile(dockerfile), [
    { kind: 'rust', name: 'rust:1-slim-trixie', version: '1' },
    { kind: 'debian', name: 'rust:1-slim-trixie', version: '13' },
    {
      kind: 'node',
      name: 'node:26-bookworm-slim',
      version: '26',
      blocker: issue,
    },
    {
      kind: 'debian',
      name: 'node:26-bookworm-slim',
      version: '12',
      blocker: issue,
    },
    { kind: 'debian', name: 'debian:trixie-slim', version: '13' },
  ]);
  assert.equal(debianReleases.trixie, '13');
  assert.throws(() => parseDockerfile('FROM ubuntu\n'), /Unsupported base image tag: ubuntu/);
  assert.throws(
    () => parseDockerfile('FROM ubuntu:24.04\n'),
    /Unsupported versioned base image: ubuntu:24.04/,
  );
});

test('the Rust and Debian stable releases are read from their manifests', () => {
  const channel =
    'manifest-version = "2"\n[pkg.cargo]\nversion = "0.101.0 (abc 2026-11-20)"\n' +
    '[pkg.rust]\nversion = "1.100.1 (20ddd0171 2026-11-25)"\n';
  assert.equal(rustStable(channel), '1.100.1');
  assert.throws(() => rustStable('[pkg.cargo]\nversion = "0.101.0"\n'), /no rust version/);
  assert.equal(debianStable('Origin: Debian\nVersion: 13.8\nCodename: trixie\n'), '13');
  assert.throws(() => debianStable('Origin: Debian\n'), /no version/);
});

test('actions pinned to a commit, a digest or an exact tag are found', () => {
  const sha = 'c6f97d42243bad5fab37ca0427f495c86d5b1a18';
  const digest = 'b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667';
  const workflow = `
      - uses: rust-lang/crates-io-auth-action@${sha} # v1.0.5
      - uses: docker://rhysd/actionlint@sha256:${digest} # v1.7.12
      - uses: zizmorcore/zizmor-action@v0.8.0
      - uses: dtolnay/rust-toolchain@${sha} # master branch @ 2026-10-01
      - uses: NuGet/login@${sha} # v1.2.0 # https://github.com/link-foundation/link-cli/issues/1
      - uses: actions/checkout@v7
`;
  assert.deepEqual(parsePinnedWorkflowActions(workflow), [
    { name: 'rust-lang/crates-io-auth-action', version: 'v1.0.5' },
    { name: 'rhysd/actionlint', version: 'v1.7.12' },
    {
      name: 'NuGet/login',
      version: 'v1.2.0',
      blocker: 'https://github.com/link-foundation/link-cli/issues/1',
    },
    { name: 'zizmorcore/zizmor-action', version: 'v0.8.0' },
  ]);
});

test('only real updates of cargo update --dry-run count', () => {
  const report = `    Updating crates.io index
     Locking 2 packages to latest compatible versions
    Updating autocfg v1.5.0 -> v1.5.1
    Updating thiserror v2.0.20 -> v2.0.21
      Adding tokio v1.53.2
   Unchanged rand v0.8.5 (available: v0.9.2)
warning: aborting update due to dry run
`;
  assert.deepEqual(parseCargoUpdates(report), [
    { name: 'autocfg', version: '1.5.0', latest: '1.5.1' },
    { name: 'thiserror', version: '2.0.20', latest: '2.0.21' },
  ]);
});

const issue = 'https://github.com/link-foundation/link-cli/issues/104';

test('a manifest comment links the issue that holds a dependency back', () => {
  assert.equal(blockerOf(`held back: ${issue}, see there`), issue);
  assert.equal(blockerOf('https://github.com/link-foundation/link-cli/pull/107'), undefined);
  assert.equal(blockerOf('just a comment'), undefined);
  assert.equal(blockerOf(undefined), undefined);
});

test('Cargo comments hold back the dependency on their line only', () => {
  const manifest = `
[dependencies]
doublets = "0.5.0" # held back: ${issue}
url = "2.5.0" # "#" in a comment
quoted = { version = "1.0.0", features = ["a#b"] } # ${issue}
plain = "1.0.0"

[dependencies.web-sys]
version = "0.3.106" # ${issue}
`;
  assert.deepEqual(parseCargoManifest(manifest), [
    { name: 'doublets', version: '0.5.0', blocker: issue },
    { name: 'url', version: '2.5.0' },
    { name: 'quoted', version: '1.0.0', blocker: issue },
    { name: 'plain', version: '1.0.0' },
    { name: 'web-sys', version: '0.3.106', blocker: issue },
  ]);
});

test('csproj comments hold back the package reference on their line', () => {
  const project = `<ItemGroup>
    <PackageReference Include="Platform.Data.Doublets" Version="0.18.1" /> <!-- held back: ${issue} -->
    <PackageReference Include="xunit" Version="2.9.3" />
    <!-- ${issue} -->
  </ItemGroup>`;
  assert.deepEqual(parseCsproj(project), [
    { name: 'Platform.Data.Doublets', version: '0.18.1', blocker: issue },
    { name: 'xunit', version: '2.9.3' },
  ]);
});

test('workflow comments hold back actions, runtimes and tools', () => {
  const workflow = `
      - uses: actions/checkout@v6 # ${issue}
      - uses: actions/setup-node@v7
        with:
          node-version: '22.x' # ${issue}
          dotnet-version: '10.0.x'
          tool: cargo-audit@0.22.1 # ${issue}
`;
  assert.deepEqual(parseWorkflowActions(workflow), [
    { name: 'actions/checkout', version: 'v6', blocker: issue },
    { name: 'actions/setup-node', version: 'v7' },
  ]);
  assert.deepEqual(parseWorkflowTools(workflow), [
    { kind: 'node', name: 'Node.js', version: '22.x', blocker: issue },
    { kind: 'dotnet', name: '.NET', version: '10.0.x' },
    { kind: 'crate', name: 'cargo-audit', version: '0.22.1', blocker: issue },
  ]);
});

test('only an open issue holds an outdated dependency back', () => {
  const behind = { version: '0.16.1', latest: '0.23.0' };
  assert.equal(verdict({ version: '0.23.0', latest: '0.23.0' }, undefined), 'current');
  assert.equal(verdict(behind, undefined), 'outdated');
  assert.equal(verdict(behind, 'open'), 'held');
  assert.equal(verdict(behind, 'closed'), 'outdated');
});

// A fake fetch that plays back `answers` in order: an Error is thrown like a
// network failure, a number is answered as that HTTP status.
function fakeFetch(answers) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const answer = answers[calls.length - 1];
    if (answer instanceof Error) throw answer;
    return {
      ok: answer === 200,
      status: answer,
      json: async () => ({ version: '1.2.3' }),
      text: async () => 'Version: 13.8\n',
    };
  };
  return { calls, fetchImpl };
}

const networkFailure = () =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  });

test('a dropped connection to a registry is retried instead of failing the check', async () => {
  const { calls, fetchImpl } = fakeFetch([networkFailure(), 503, 429, 200]);
  assert.deepEqual(await fetchJson('https://registry.example/foo', {}, { fetchImpl, delayMs: 0 }), {
    version: '1.2.3',
  });
  assert.equal(calls.length, 4);
});

test('text lookups are retried like JSON ones', async () => {
  const { calls, fetchImpl } = fakeFetch([503, 200]);
  assert.equal(
    await fetchText('https://deb.example/Release', {}, { fetchImpl, delayMs: 0 }),
    'Version: 13.8\n',
  );
  assert.equal(calls.length, 2);
});

test('a lookup that keeps failing reports the network cause and the attempts', async () => {
  const { calls, fetchImpl } = fakeFetch([networkFailure(), networkFailure()]);
  await assert.rejects(
    fetchJson('https://registry.example/foo', {}, { fetchImpl, attempts: 2, delayMs: 0 }),
    {
      message: 'https://registry.example/foo: fetch failed: ECONNRESET (after 2 attempts)',
    },
  );
  assert.equal(calls.length, 2);
});

test('an answer a retry cannot change fails at once', async () => {
  const { calls, fetchImpl } = fakeFetch([404, 200]);
  await assert.rejects(
    fetchJson('https://registry.example/missing', {}, { fetchImpl, delayMs: 0 }),
    {
      message: 'https://registry.example/missing answered 404',
    },
  );
  assert.equal(calls.length, 1);
});

test('retries wait longer each time and stop after the last attempt', async () => {
  let calls = 0;
  const started = Date.now();
  await assert.rejects(
    withRetries(
      async () => {
        calls += 1;
        throw new Error('git ls-remote failed');
      },
      { attempts: 3, delayMs: 20 },
    ),
    { message: 'git ls-remote failed (after 3 attempts)' },
  );
  assert.equal(calls, 3);
  assert.ok(Date.now() - started >= 55, 'waits 20 ms, then 40 ms');
});

const lock = (packages) => JSON.stringify({ lockfileVersion: 3, packages });

test('a package-lock.json diff lists every package whose locked version changed', () => {
  const before = lock({
    '': { name: 'app' },
    'node_modules/a': { version: '1.0.0' },
    'node_modules/a/node_modules/b': { version: '2.0.0' },
    'node_modules/gone': { version: '1.0.0' },
    'node_modules/same': { version: '3.0.0' },
  });
  const after = lock({
    '': { name: 'app' },
    'node_modules/a': { version: '1.0.1' },
    'node_modules/a/node_modules/b': { version: '2.1.0' },
    'node_modules/new': { version: '0.1.0' },
    'node_modules/same': { version: '3.0.0' },
  });
  assert.deepEqual(diffPackageLocks(before, after), [
    { name: 'a', version: '1.0.0', latest: '1.0.1' },
    { name: 'a/node_modules/b', version: '2.0.0', latest: '2.1.0' },
    { name: 'gone', version: '1.0.0', latest: 'none' },
    { name: 'new', version: 'none', latest: '0.1.0' },
  ]);
  assert.deepEqual(diffPackageLocks('{}', '{}'), []);
});

test('npm locks are updated in a scratch copy, never in the repository', () => {
  const root = mkdtempSync(join(tmpdir(), 'check-npm-lock-test-'));
  try {
    const tracked = lock({ 'node_modules/a': { version: '1.0.0' } });
    for (const directory of ['web', 'failing']) {
      mkdirSync(join(root, directory));
      writeFileSync(join(root, directory, 'package.json'), '{"name":"app"}');
      writeFileSync(join(root, directory, 'package-lock.json'), tracked);
    }
    writeFileSync(join(root, 'package-lock.json'), tracked);
    const calls = [];
    const run = (command, args, { cwd }) => {
      calls.push([command, ...args].join(' '));
      assert.equal(readFileSync(join(cwd, 'package.json'), 'utf8'), '{"name":"app"}');
      if (calls.length === 2) return { status: 1, stdout: '', stderr: 'E404' };
      writeFileSync(
        join(cwd, 'package-lock.json'),
        lock({ 'node_modules/a': { version: '1.2.0' } }),
      );
      return { status: 0, stdout: '', stderr: '' };
    };
    const files = [
      'package-lock.json',
      'web/package.json',
      'web/package-lock.json',
      'failing/package.json',
      'failing/package-lock.json',
    ];
    assert.deepEqual(checkNpmLockfiles(files, { run, root }), {
      outdated: [
        {
          source: 'web/package-lock.json',
          name: 'a',
          version: '1.0.0',
          latest: '1.2.0',
        },
      ],
      failures: ['failing/package-lock.json: npm update failed (exit 1): E404'],
    });
    assert.deepEqual(calls, [
      'npm update --package-lock-only --ignore-scripts --no-audit --no-fund',
      'npm update --package-lock-only --ignore-scripts --no-audit --no-fund',
    ]);
    assert.equal(readFileSync(join(root, 'web', 'package-lock.json'), 'utf8'), tracked);
    const missing = checkNpmLockfiles(['web/package.json', 'web/package-lock.json'], {
      root,
      run: () => ({ error: new Error('spawn npm ENOENT') }),
    });
    assert.deepEqual(missing.failures, [
      'web/package-lock.json: npm update failed (spawn npm ENOENT): no diagnostic',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
