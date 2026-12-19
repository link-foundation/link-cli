#!/usr/bin/env node

/**
 * Fail when any dependency of the repository is behind its latest release.
 *
 * Checked, each against its own registry, in every manifest git tracks
 * (the projects, the examples and the case-study reproductions alike):
 * - Cargo dependencies (crates.io), plus every package in the Cargo.lock
 *   files (`cargo update --dry-run`);
 * - NuGet packages of every .csproj (nuget.org);
 * - npm dependencies, declared and locked (registry.npmjs.org), plus every
 *   package in the package-lock.json files (`npm update --package-lock-only`
 *   in a scratch copy, compared with the tracked lock);
 * - GitHub Actions used by the workflows (major tags of the action's repo);
 *   actions and Docker images pinned to a commit or digest with a `# vX.Y.Z`
 *   comment, or to an exact tag, against the latest release tag of the repo;
 * - Node.js and .NET versions set up by the workflows (latest LTS), the
 *   Python version (the newest that actions/setup-python installs), Rust
 *   toolchains installed by version (the stable channel), tools installed
 *   with taiki-e/install-action or `cargo install --version` (crates.io),
 *   `pipx run name==version` (PyPI) and `npm install --global name@version`
 *   (npm);
 * - the target framework of every .csproj and .props file (latest .NET LTS);
 * - the repositories (`rev:`) and the `additional_dependencies` of
 *   .pre-commit-config.yaml (release tags and PyPI);
 * - the base images of every Dockerfile: a version tag against the release of
 *   its runtime, and a Debian codename against Debian stable;
 * - the GitHub-hosted runner labels of the workflows (`ubuntu-X.Y`,
 *   `macos-N`, `windows-N`) and the `ubuntu:X.Y` images the CI scripts start,
 *   against the newest label of each family in the runner-images README.
 *
 * A declared version is compared only as far as it is written: `v7` matches
 * any 7.x release, `24.x` any 24.x, and `2.0.21` exactly 2.0.21.
 *
 * A dependency that cannot be updated yet is held back by a comment on its
 * manifest line that links the open issue explaining the blocker:
 *
 *   foo = "1.2.0" # held back: https://github.com/owner/repo/issues/12
 *   <PackageReference Include="Foo" Version="1.2.0" /> <!-- https://github.com/owner/repo/issues/12 -->
 *   - uses: owner/action@v3 # https://github.com/owner/repo/issues/12
 *
 * The issue is looked up (with GITHUB_TOKEN when set): while it is open the
 * dependency is reported as held back; once it is closed the dependency is
 * outdated again. JSON has no comments, so npm dependencies cannot be held
 * back this way.
 *
 * Usage:
 *   node .github/scripts/check-latest-dependencies.mjs [--skip-lockfiles]
 * CHECK_DEPENDENCIES_MODE=report reports new releases without failing main.
 * Lookup failures still fail: an unavailable registry is not a clean audit.
 *
 * Registry lookups that fail on the network, or answer 429 or 5xx, are
 * retried with backoff. Set CHECK_DEPENDENCIES_DEBUG=1 to log each retry.
 *
 * Exit codes:
 *   - 0: everything is on its latest version
 *   - 1: something is behind (listed in the output and the step summary)
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const userAgent = 'link-cli dependency check (https://github.com/link-foundation/link-cli)';

/**
 * Splits a version into its numeric parts; `x` and anything after `-` or `+`
 * end it. A leading `v`, or Cargo's exact `=` requirement, is skipped.
 */
export function versionParts(version) {
  const parts = [];
  for (const part of version
    .replace(/^(?:v|=\s*)/, '')
    .split(/[-+]/)[0]
    .split('.')) {
    if (!/^\d+$/.test(part)) break;
    parts.push(Number(part));
  }
  return parts;
}

/** Compares two versions part by part, missing parts counting as 0. */
export function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** True when `latest`, cut to as many parts as `declared` has, is newer than it. */
export function isOutdated(declared, latest) {
  const precision = versionParts(declared).length;
  const cut = versionParts(latest).slice(0, precision).join('.');
  return compareVersions(cut, declared) > 0;
}

/** The newest version without a pre-release suffix. */
export function latestStable(versions) {
  return versions
    .filter((version) => /^v?\d+(\.\d+)*$/.test(version))
    .reduce(
      (best, version) =>
        best === undefined || compareVersions(version, best) > 0 ? version : best,
      undefined,
    );
}

/** The URL of the GitHub issue a manifest comment links, if any. */
export function blockerOf(comment) {
  return /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+/.exec(comment ?? '')?.[0];
}

/** `entry`, plus the issue its comment links as `blocker`. */
function withBlocker(entry, comment) {
  const blocker = blockerOf(comment);
  return blocker ? { ...entry, blocker } : entry;
}

/** Splits a TOML line into its code and its `#` comment, minding quoted strings. */
function splitTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const character = line[i];
    if (quote) {
      if (character === '\\' && quote === '"') i++;
      else if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '#') {
      return [line.slice(0, i), line.slice(i + 1)];
    }
  }
  return [line, ''];
}

/** Registry dependencies of a Cargo.toml; path-only dependencies are skipped. */
export function parseCargoManifest(text) {
  const dependencies = [];
  let table = null; // 'list' inside [dependencies], or the name of [dependencies.NAME]
  let pending = null;
  for (const raw of text.split('\n')) {
    const [code, note] = splitTomlComment(raw);
    let comment = note;
    let line = code.trim();
    if (line === '') continue;
    // An inline table may contain a multiline array (e.g. windows-sys).
    // Only comments on the opening or closing line can hold it back.
    if (pending) {
      pending.parts.push(line);
      if (!line.endsWith('}')) continue;
      line = pending.parts.join(' ');
      comment = pending.comment + ' ' + note;
      pending = null;
    } else if (table === 'list' && /^[\w-]+\s*=\s*\{/.test(line) && !line.endsWith('}')) {
      pending = { parts: [line], comment: note };
      continue;
    }
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      const path = header[1].trim();
      const inline = /(?:^|\.)(?:dev-|build-)?dependencies$/.exec(path);
      const named = /(?:^|\.)(?:dev-|build-)?dependencies\.([A-Za-z0-9_-]+)$/.exec(path);
      table = inline ? 'list' : named ? named[1] : null;
      continue;
    }
    if (table === 'list') {
      const plain = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]+)"$/.exec(line);
      const detailed = /^([A-Za-z0-9_-]+)\s*=\s*\{(.*)\}$/.exec(line);
      if (plain) {
        dependencies.push(withBlocker({ name: plain[1], version: plain[2] }, comment));
      } else if (detailed) {
        const version = /\bversion\s*=\s*"([^"]+)"/.exec(detailed[2]);
        if (version)
          dependencies.push(withBlocker({ name: detailed[1], version: version[1] }, comment));
      }
    } else if (table) {
      const version = /^version\s*=\s*"([^"]+)"$/.exec(line);
      if (version) dependencies.push(withBlocker({ name: table, version: version[1] }, comment));
    }
  }
  return dependencies;
}

/** `<PackageReference Include="…" Version="…" />` entries of a project file. */
export function parseCsproj(text) {
  return [...text.matchAll(/<PackageReference\s+Include="([^"]+)"\s+Version="([^"]+)"/g)].map(
    (match) => {
      const end = match.index + match[0].length;
      const lineEnd = text.indexOf('\n', end);
      // The rest of the line holds the `<!-- … -->` comment, if any.
      return withBlocker(
        { name: match[1], version: match[2] },
        text.slice(end, lineEnd === -1 ? undefined : lineEnd),
      );
    },
  );
}

/** Dependencies and devDependencies of a package.json, without range operators. */
export function parsePackageJson(text) {
  const manifest = JSON.parse(text);
  return Object.entries({
    ...manifest.dependencies,
    ...manifest.devDependencies,
  }).map(([name, range]) => ({
    name,
    version: range.replace(/^[\^~=]/, ''),
  }));
}

/** Locked versions of a package-lock.json's direct dependencies. */
export function parsePackageLock(text, names) {
  const packages = JSON.parse(text).packages ?? {};
  return names
    .filter((name) => packages[`node_modules/${name}`])
    .map((name) => ({
      name,
      version: packages[`node_modules/${name}`].version,
    }));
}

/** Actions pinned to a major tag (`owner/repo[/path]@vN`), keyed by repository. */
export function parseWorkflowActions(text) {
  const actions = new Map();
  for (const [, repository, version, comment] of text.matchAll(
    /uses:\s*([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@(v\d+)\s*(?:#(.*))?$/gm,
  )) {
    const blocker = actions.get(repository)?.blocker;
    actions.set(repository, withBlocker({ name: repository, version }, blocker ?? comment));
  }
  return [...actions.values()];
}

/**
 * Actions and images pinned to an exact release: a commit SHA or image digest
 * followed by its `# vX.Y.Z` comment, or an exact tag (`@v0.8.0`). Before
 * issue #134 these were not checked at all, so rust-lang/crates-io-auth-action
 * stayed on v1.0.5 after v1.0.6 was released.
 */
export function parsePinnedWorkflowActions(text) {
  const actions = [];
  for (const [, repository, version, comment] of text.matchAll(
    /uses:\s*(?:docker:\/\/)?([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@(?:[0-9a-f]{40}|sha256:[0-9a-f]{64})\s*#\s*(v?\d+(?:\.\d+)+)\b(.*)$/gm,
  )) {
    actions.push(withBlocker({ name: repository, version }, comment));
  }
  for (const [, repository, version, comment] of text.matchAll(
    /uses:\s*([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@(v\d+\.\d+(?:\.\d+)?)\s*(?:#(.*))?$/gm,
  )) {
    actions.push(withBlocker({ name: repository, version }, comment));
  }
  return actions;
}

const runtimes = { node: 'Node.js', dotnet: '.NET', python: 'Python' };

/** Runtimes and tools a workflow installs: node-version, dotnet-version, python-version,
 * `rustup toolchain install x.y.z`, `tool: name@version`, `cargo install name --version x.y.z`,
 * `pipx run name==x.y.z` and `npm install --global name@x.y.z`. */
export function parseWorkflowTools(text) {
  const tools = [];
  for (const [, kind, version, comment] of text.matchAll(
    /^\s*(node|dotnet|python)-version:\s*['"]?([\w.]+)['"]?\s*(?:#(.*))?$/gm,
  )) {
    tools.push(withBlocker({ kind, name: runtimes[kind], version }, comment));
  }
  // A channel name (`stable`) follows the releases by itself.
  for (const [, version, comment] of text.matchAll(
    /\brustup toolchain install\s+(\d+\.\d+(?:\.\d+)?)\b[^#\n]*(?:#(.*))?$/gm,
  )) {
    tools.push(withBlocker({ kind: 'rust', name: 'Rust', version }, comment));
  }
  for (const [, list, comment] of text.matchAll(/^\s*tool:\s*([^#\n]+?)\s*(?:#(.*))?$/gm)) {
    for (const entry of list.split(',')) {
      const pinned = /^\s*([\w-]+)@([\d.]+)\s*$/.exec(entry);
      if (pinned)
        tools.push(withBlocker({ kind: 'crate', name: pinned[1], version: pinned[2] }, comment));
    }
  }
  for (const [, name, version, comment] of text.matchAll(
    /\bcargo install\s+([\w-]+)\s+--version\s+=?([\d.]+)\b[^#\n]*(?:#(.*))?$/gm,
  )) {
    tools.push(withBlocker({ kind: 'crate', name, version }, comment));
  }
  for (const [, name, version, comment] of text.matchAll(
    /\bpipx run\s+([\w.-]+)==([\d.]+)\b[^#\n]*(?:#(.*))?$/gm,
  )) {
    tools.push(withBlocker({ kind: 'pypi', name, version }, comment));
  }
  for (const [, name, version, comment] of text.matchAll(
    /\bnpm (?:install|i) (?:--global|-g)\s+((?:@[\w.-]+\/)?[\w.-]+)@(\d+(?:\.\d+)*)\b[^#\n]*(?:#(.*))?$/gm,
  )) {
    tools.push(withBlocker({ kind: 'npm', name, version }, comment));
  }
  return tools;
}

/**
 * The GitHub-hosted runner labels of a workflow (`runs-on:` and matrix `os:`
 * values) as OS versions: `ubuntu-24.04` is Ubuntu 24.04, `macos-26-intel`
 * macOS 26, `windows-2025` Windows Server 2025.
 */
export function parseRunnerLabels(text) {
  const labels = [];
  for (const [, values, comment] of text.matchAll(
    /^\s*(?:-\s*)?(?:runs-on|os):\s*([^#\n]+?)\s*(?:#(.*))?$/gm,
  )) {
    for (const [, family, version] of values.matchAll(
      /\b(ubuntu|macos|windows)-(\d+(?:\.\d+)?)\b/g,
    ))
      labels.push(withBlocker({ name: family, version }, comment));
  }
  return labels;
}

/**
 * The `ubuntu:X.Y` images a CI script starts. They run binaries built on the
 * runner, so they follow the newest Ubuntu runner (the same glibc).
 */
export function parseScriptUbuntuImages(text) {
  return [...text.matchAll(/['"]ubuntu:(\d+\.\d+)['"][^\n]*?(?:\/\/(.*))?$/gm)].map(
    ([, version, comment]) => withBlocker({ name: 'ubuntu', version }, comment),
  );
}

/**
 * The newest version of a runner family (`ubuntu`, `macos`, `windows`) in
 * the image table of the runner-images README; a beta image does not count.
 */
export function latestRunner(readme, family) {
  const label = new RegExp(`\`${family}-(\\d+(?:\\.\\d+)?)\\b`, 'g');
  const versions = readme
    .split('\n')
    .filter((line) => line.startsWith('|') && !/\bbeta\b/i.test(line))
    .flatMap((line) => [...line.matchAll(label)].map(([, version]) => version));
  if (versions.length === 0) throw Error(`The runner-images README lists no ${family} label`);
  return versions.reduce((newest, version) => (isOutdated(newest, version) ? version : newest));
}

/** `<TargetFramework>netX.Y</TargetFramework>` (or a `;` list of them) as .NET versions. */
export function parseTargetFrameworks(text) {
  const frameworks = [];
  for (const [, list, comment] of text.matchAll(
    /<TargetFrameworks?>([^<]+)<\/TargetFrameworks?>[ \t]*(.*)$/gm,
  )) {
    for (const framework of list.split(';')) {
      const version = /^\s*net(\d+\.\d+)\s*$/.exec(framework)?.[1];
      if (version) frameworks.push(withBlocker({ name: '.NET', version }, comment));
    }
  }
  return frameworks;
}

/**
 * The hook repositories (`rev:` of a GitHub `repo:`, as release tags) and the
 * pinned `additional_dependencies` (PyPI) of a .pre-commit-config.yaml. An
 * unpinned additional dependency would float, so it is refused.
 */
export function parsePreCommitConfig(text) {
  const entries = [];
  let repository = null;
  for (const line of text.split('\n')) {
    const repo = /^\s*-\s*repo:\s*(\S+)/.exec(line);
    if (repo) {
      repository = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(repo[1])?.[1];
      continue;
    }
    const [code, comment] = splitTomlComment(line);
    const rev = /^\s*rev:\s*['"]?([^'"\s]+)['"]?\s*$/.exec(code);
    if (rev && repository)
      entries.push(withBlocker({ kind: 'release', name: repository, version: rev[1] }, comment));
    if (/^\s*additional_dependencies:/.test(code) && !/:\s*\[.*\]\s*$/.test(code))
      throw Error(`Unsupported pre-commit additional_dependencies: ${code.trim()}`);
    const extra = /^\s*additional_dependencies:\s*\[(.*)\]\s*$/.exec(code);
    for (const dependency of extra ? extra[1].split(',') : []) {
      const value = dependency.trim().replace(/^['"]|['"]$/g, '');
      const pinned = /^([\w.-]+)==(\d+(?:\.\d+)+)$/.exec(value);
      if (!pinned) throw Error(`Unsupported pre-commit additional dependency: ${value}`);
      entries.push(withBlocker({ kind: 'pypi', name: pinned[1], version: pinned[2] }, comment));
    }
  }
  return entries;
}

/** Debian releases by codename, for the base images that name one. */
export const debianReleases = Object.freeze({
  buster: '10',
  bullseye: '11',
  bookworm: '12',
  trixie: '13',
  forky: '14',
  duke: '15',
});

/** The runtimes whose version an official image's tag starts with. */
const imageRuntimes = { rust: 'rust', node: 'node', python: 'python' };

/**
 * The base images of a Dockerfile: the version a tag starts with (`rust:1-…`)
 * against the release of the image's runtime, and the Debian codename it
 * names (`…-trixie`) against Debian stable. A later stage that starts from an
 * earlier one is skipped; an image without a tag, or with a version of an
 * image this check does not know, is refused rather than skipped. A
 * Dockerfile comment fills its own line, so the comment lines right above a
 * `FROM` hold its image back.
 */
export function parseDockerfile(text) {
  const entries = [];
  const stages = new Set(['scratch']);
  let comments = '';
  for (const line of text.split('\n')) {
    if (/^\s*#/.test(line)) {
      comments += line;
      continue;
    }
    const from = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line);
    const comment = comments;
    comments = '';
    if (!from) continue;
    const [, image, stage] = from;
    const known = stages.has(image.toLowerCase());
    if (stage) stages.add(stage.toLowerCase());
    if (known) continue;
    const [, name, tag = ''] = /^([^:@]+)(?::([^@]+))?/.exec(image);
    const version = /^\d+(?:\.\d+)*(?=$|-)/.exec(tag)?.[0];
    const codenames = tag.split('-').filter((part) => Object.hasOwn(debianReleases, part));
    if (!version && codenames.length === 0) throw Error(`Unsupported base image tag: ${image}`);
    if (version) {
      if (!Object.hasOwn(imageRuntimes, name))
        throw Error(`Unsupported versioned base image: ${image}`);
      entries.push(withBlocker({ kind: imageRuntimes[name], name: image, version }, comment));
    }
    for (const codename of codenames)
      entries.push(
        withBlocker({ kind: 'debian', name: image, version: debianReleases[codename] }, comment),
      );
  }
  return entries;
}

/** `Updating name vA -> vB` lines of `cargo update --dry-run`. */
export function parseCargoUpdates(output) {
  return [...output.matchAll(/^\s*Updating (\S+) v(\S+) -> v(\S+)/gm)].map(
    ([, name, from, to]) => ({
      name,
      version: from,
      latest: to,
    }),
  );
}

/**
 * What to do with a dependency: `current` when it is on its latest version,
 * `held` when it is behind but an open issue holds it back, `outdated`
 * otherwise. `blockerState` is the state of the linked issue, if any.
 */
export function verdict({ version, latest }, blockerState) {
  if (!isOutdated(version, latest)) return 'current';
  return blockerState === 'open' ? 'held' : 'outdated';
}

/** An answer that a retry cannot change, such as 404. */
class PermanentError extends Error {}

/**
 * Run `operation` until it succeeds, waiting `delayMs`, then twice as long,
 * between attempts. A single dropped connection to a registry used to fail
 * the whole check ("coverlet.collector: fetch failed", issue #134).
 */
export async function withRetries(operation, { attempts = 4, delayMs = 1000 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof PermanentError || attempt >= attempts) {
        if (attempt > 1) error.message += ` (after ${attempt} attempts)`;
        throw error;
      }
      if (process.env.CHECK_DEPENDENCIES_DEBUG) console.error(`Retrying: ${error.message}`);
      await sleep(delayMs * 2 ** (attempt - 1));
    }
  }
}

/**
 * GET `url` as JSON. Network failures, 429 and 5xx are retried. Node's
 * fetch reports every network failure as "fetch failed" and keeps the reason
 * in `cause`, so the cause is added to the message.
 */
export async function fetchJson(url, headers = {}, options = {}) {
  return fetchBody(url, (response) => response.json(), headers, options);
}

/** GET `url` as text, retried like `fetchJson`. */
export async function fetchText(url, headers = {}, options = {}) {
  return fetchBody(url, (response) => response.text(), headers, options);
}

function fetchBody(url, read, headers, { fetchImpl = fetch, ...retry }) {
  return withRetries(async () => {
    let response;
    try {
      response = await fetchImpl(url, {
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/json',
          ...headers,
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      const cause = error.cause
        ? `: ${error.cause.code ?? error.cause.message ?? error.cause}`
        : '';
      throw new Error(`${url}: ${error.message}${cause}`, { cause: error });
    }
    if (response.ok) return read(response);
    const failure = `${url} answered ${response.status}`;
    throw response.status === 429 || response.status >= 500
      ? new Error(failure)
      : new PermanentError(failure);
  }, retry);
}

/** Tag names of a GitHub repository, retried like the registry lookups. */
function remoteTags(name) {
  return withRetries(async () =>
    execFileSync('git', ['ls-remote', '--tags', `https://github.com/${name}`], {
      encoding: 'utf8',
    })
      .split('\n')
      .map((line) => line.split('refs/tags/')[1])
      .filter(Boolean),
  );
}

/** The Rust version of a `channel-rust-stable.toml` manifest. */
export function rustStable(manifest) {
  const version = /^\[pkg\.rust\]\n(?:.*\n)*?version = "(\d+\.\d+\.\d+)/m.exec(manifest)?.[1];
  if (!version) throw Error('The Rust stable channel manifest names no rust version');
  return version;
}

/** The major version of Debian stable, from the suite's `Release` file. */
export function debianStable(release) {
  const version = /^Version:\s*(\d+)/m.exec(release)?.[1];
  if (!version) throw Error('The Debian stable Release file names no version');
  return version;
}

const registries = {
  crate: async (name) =>
    (await fetchJson(`https://crates.io/api/v1/crates/${name}`)).crate.max_stable_version,
  nuget: async (name) =>
    latestStable(
      (await fetchJson(`https://api.nuget.org/v3-flatcontainer/${name.toLowerCase()}/index.json`))
        .versions,
    ),
  npm: async (name) =>
    (await fetchJson(`https://registry.npmjs.org/${name.replaceAll('/', '%2F')}/latest`)).version,
  action: async (name) => `v${versionParts(latestStable(await remoteTags(name)))[0]}`,
  release: async (name) => latestStable(await remoteTags(name)),
  pypi: async (name) => (await fetchJson(`https://pypi.org/pypi/${name}/json`)).info.version,
  node: async () =>
    (await fetchJson('https://nodejs.org/dist/index.json')).find((release) => release.lts).version,
  python: async () =>
    latestStable(
      (
        await fetchJson(
          'https://raw.githubusercontent.com/actions/python-versions/main/versions-manifest.json',
        )
      )
        .filter((release) => release.stable)
        .map((release) => release.version),
    ),
  rust: async () =>
    rustStable(await fetchText('https://static.rust-lang.org/dist/channel-rust-stable.toml')),
  debian: async () =>
    debianStable(await fetchText('https://deb.debian.org/debian/dists/stable/Release')),
  runner: async (family) =>
    latestRunner(
      await fetchText('https://raw.githubusercontent.com/actions/runner-images/main/README.md'),
      family,
    ),
  dotnet: async () =>
    latestStable(
      (
        await fetchJson(
          'https://dotnetcli.blob.core.windows.net/dotnet/release-metadata/releases-index.json',
        )
      )['releases-index']
        .filter(
          (release) => release['release-type'] === 'lts' && release['support-phase'] === 'active',
        )
        .map((release) => release['channel-version']),
    ),
};

/** The state (`open` or `closed`) of a GitHub issue given by its URL. */
export async function issueState(url) {
  const [, owner, repository, number] = /github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/.exec(url);
  const token = process.env.GITHUB_TOKEN;
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  return (
    await fetchJson(`https://api.github.com/repos/${owner}/${repository}/issues/${number}`, headers)
  ).state;
}

function read(path) {
  return readFileSync(join(repoRoot, path), 'utf8');
}

/** Files git tracks, relative to the repository root. */
function trackedFiles() {
  return dependencyFiles(
    execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean),
  );
}

/** Evidence snapshots are immutable inputs, not dependencies of this project. */
export function dependencyFiles(files) {
  return files.filter((file) => !file.startsWith('dev/log/'));
}

/** CI Python tools use exact pins; unsupported entries must not disappear. */
export function parseRequirements(text) {
  return text.split(/\r?\n/).flatMap((line) => {
    const value = line.split('#')[0].trim();
    if (!value) return [];
    const match = /^([\w.-]+)==(\d+(?:\.\d+)+)(?:\s+--hash=sha256:[\da-fA-F]{64})*$/.exec(value);
    if (!match) throw Error(`Unsupported pinned Python requirement: ${value}`);
    return [
      {
        name: match[1],
        version: match[2],
        ...(blockerOf(line) ? { blocker: blockerOf(line) } : {}),
      },
    ];
  });
}

/** Everything to check, as `{ registry, name, version, source[, blocker] }`. */
function collectDependencies(files) {
  const entries = [];
  const named = (name) => files.filter((file) => file === name || file.endsWith(`/${name}`));
  for (const manifest of named('Cargo.toml')) {
    for (const dependency of parseCargoManifest(read(manifest)))
      entries.push({ registry: 'crate', source: manifest, ...dependency });
  }
  for (const project of files.filter((file) => file.endsWith('.csproj'))) {
    for (const dependency of parseCsproj(read(project)))
      entries.push({ registry: 'nuget', source: project, ...dependency });
  }
  for (const project of files.filter((file) => /\.(?:csproj|props)$/.test(file))) {
    for (const framework of parseTargetFrameworks(read(project)))
      entries.push({ registry: 'dotnet', source: project, ...framework });
  }
  for (const config of named('.pre-commit-config.yaml')) {
    for (const { kind, ...dependency } of parsePreCommitConfig(read(config)))
      entries.push({ registry: kind, source: config, ...dependency });
  }
  for (const dockerfile of files.filter((file) => /(?:^|\/)Dockerfile(?:\.[\w-]+)?$/.test(file))) {
    if (dockerfile.endsWith('.dockerignore')) continue;
    for (const { kind, ...image } of parseDockerfile(read(dockerfile)))
      entries.push({ registry: kind, source: dockerfile, ...image });
  }
  for (const manifest of files.filter((file) => /(^|\/)requirements[^/]*\.txt$/.test(file))) {
    for (const dependency of parseRequirements(read(manifest)))
      entries.push({ registry: 'pypi', source: manifest, ...dependency });
  }
  for (const manifest of named('package.json')) {
    const packageJson = parsePackageJson(read(manifest));
    for (const dependency of packageJson)
      entries.push({ registry: 'npm', source: manifest, ...dependency });
    const lockFile = join(dirname(manifest), 'package-lock.json');
    if (!files.includes(lockFile)) continue;
    const locked = parsePackageLock(
      read(lockFile),
      packageJson.map(({ name }) => name),
    );
    for (const dependency of locked)
      entries.push({ registry: 'npm', source: lockFile, ...dependency });
  }
  for (const workflow of files.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file))) {
    const text = read(workflow);
    for (const action of parseWorkflowActions(text))
      entries.push({ registry: 'action', source: workflow, ...action });
    for (const action of parsePinnedWorkflowActions(text))
      entries.push({ registry: 'release', source: workflow, ...action });
    for (const { kind, ...tool } of parseWorkflowTools(text))
      entries.push({ registry: kind, source: workflow, ...tool });
    for (const label of parseRunnerLabels(text))
      entries.push({ registry: 'runner', source: workflow, ...label });
  }
  for (const script of files.filter(
    (file) => /^\.github\/scripts\/[^/]+\.mjs$/.test(file) && !file.endsWith('.test.mjs'),
  )) {
    for (const image of parseScriptUbuntuImages(read(script)))
      entries.push({ registry: 'runner', source: script, ...image });
  }
  const seen = new Set();
  return entries.filter(({ registry, source, name, version }) => {
    const key = [registry, source, name, version].join(' ');
    return !seen.has(key) && seen.add(key);
  });
}

export function checkLockfiles(files, { run = spawnSync, root = repoRoot } = {}) {
  const outdated = [];
  const failures = [];
  for (const directory of files.filter((file) => /(^|\/)Cargo\.lock$/.test(file)).map(dirname)) {
    // cargo reports the updates on stderr.
    const { status, error, stdout, stderr } = run('cargo', ['update', '--dry-run'], {
      cwd: join(root, directory),
      encoding: 'utf8',
    });
    if (error || status !== 0) {
      failures.push(
        `${directory}/Cargo.lock: cargo update failed (${error?.message ?? `exit ${status}`}): ${stderr || stdout || 'no diagnostic'}`,
      );
      continue;
    }
    for (const update of parseCargoUpdates(stderr ?? ''))
      outdated.push({ source: `${directory}/Cargo.lock`, ...update });
  }
  return { outdated, failures };
}

/** The locked packages whose version differs between two package-lock.json texts. */
export function diffPackageLocks(before, after) {
  const versions = (text) =>
    Object.fromEntries(
      Object.entries(JSON.parse(text).packages ?? {})
        .filter(([path]) => path !== '')
        .map(([path, { version }]) => [path.replace(/^node_modules\//, ''), version]),
    );
  const old = versions(before);
  const updated = versions(after);
  return [...new Set([...Object.keys(old), ...Object.keys(updated)])]
    .filter((name) => old[name] !== updated[name])
    .map((name) => ({
      name,
      version: old[name] ?? 'none',
      latest: updated[name] ?? 'none',
    }));
}

/**
 * Transitive npm packages behind the newest release their ranges allow: npm
 * has no dry run that reports them (`npm update --dry-run` lists nothing
 * with `--package-lock-only`), so the lock is updated in a scratch copy of
 * its package and compared with the tracked one.
 */
export function checkNpmLockfiles(files, { run = spawnSync, root = repoRoot } = {}) {
  const outdated = [];
  const failures = [];
  const locks = files.filter(
    (file) =>
      /(^|\/)package-lock\.json$/.test(file) && files.includes(join(dirname(file), 'package.json')),
  );
  for (const lock of locks) {
    const scratch = mkdtempSync(join(tmpdir(), 'check-npm-lock-'));
    try {
      for (const name of ['package.json', 'package-lock.json'])
        copyFileSync(join(root, dirname(lock), name), join(scratch, name));
      const { status, error, stdout, stderr } = run(
        'npm',
        ['update', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'],
        { cwd: scratch, encoding: 'utf8' },
      );
      if (error || status !== 0) {
        failures.push(
          `${lock}: npm update failed (${error?.message ?? `exit ${status}`}): ${stderr || stdout || 'no diagnostic'}`,
        );
        continue;
      }
      const before = readFileSync(join(root, lock), 'utf8');
      const after = readFileSync(join(scratch, 'package-lock.json'), 'utf8');
      for (const update of diffPackageLocks(before, after))
        outdated.push({ source: lock, ...update });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  return { outdated, failures };
}

export function checkExitCode({ outdated, failures, mode = 'enforce' }) {
  if (!['enforce', 'report'].includes(mode)) throw Error(`Unknown dependency check mode: ${mode}`);
  return failures.length || (outdated.length && mode === 'enforce') ? 1 : 0;
}

/** A Markdown table of dependencies, the `blocker` column only when asked for. */
function table(entries, withBlockers) {
  const header = withBlockers
    ? ['| File | Dependency | Used | Latest | Held back by |', '|---|---|---|---|---|']
    : ['| File | Dependency | Used | Latest |', '|---|---|---|---|'];
  const rows = entries
    .sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name))
    .map(({ source, name, version, latest, blocker }) => {
      const cells = [relative(repoRoot, join(repoRoot, source)), name, version, latest];
      if (withBlockers) cells.push(blocker);
      return `| ${cells.join(' | ')} |`;
    });
  return [...header, ...rows].join('\n');
}

function report(title, text) {
  console.log(`\n${title}:\n\n${text}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${title}\n\n${text}\n`);
}

async function main() {
  const files = trackedFiles();
  const entries = collectDependencies(files);
  const cache = new Map();
  const cached = (key, lookup) => {
    if (!cache.has(key)) cache.set(key, lookup());
    return cache.get(key);
  };
  const outdated = [];
  const held = [];
  const failures = [];
  await Promise.all(
    entries.map(async (entry) => {
      try {
        entry.latest = await cached(`${entry.registry}:${entry.name}`, () =>
          registries[entry.registry](entry.name),
        );
        // The issue is looked up only for a dependency that is behind.
        const state =
          entry.blocker && isOutdated(entry.version, entry.latest)
            ? await cached(entry.blocker, () => issueState(entry.blocker))
            : undefined;
        const result = verdict(entry, state);
        if (result === 'held') held.push(entry);
        if (result === 'outdated') outdated.push(entry);
      } catch (error) {
        failures.push(`${entry.source}: ${entry.name}: ${error.message}`);
      }
    }),
  );
  if (!process.argv.includes('--skip-lockfiles')) {
    for (const locked of [checkLockfiles(files), checkNpmLockfiles(files)]) {
      outdated.push(...locked.outdated);
      failures.push(...locked.failures);
    }
  }

  console.log(
    `Checked ${entries.length} declared versions${process.argv.includes('--skip-lockfiles') ? '' : ' and the Cargo.lock and package-lock.json files'}.`,
  );
  if (held.length > 0)
    report(`${held.length} dependencies are held back by open issues`, table(held, true));
  const closed = outdated.filter(({ blocker }) => blocker);
  if (closed.length > 0)
    report(
      `${closed.length} dependencies were held back by issues that are closed now, so they must be updated`,
      table(closed, true),
    );
  if (outdated.length > 0)
    report(
      `${outdated.length} dependencies are behind their latest release`,
      table(outdated, false),
    );
  for (const failure of failures) console.error(`Could not check ${failure}`);
  if (outdated.length && process.env.CHECK_DEPENDENCIES_MODE === 'report') {
    console.log('::warning::New dependency releases are available; update them in a pull request.');
  }
  process.exitCode = checkExitCode({
    outdated,
    failures,
    mode: process.env.CHECK_DEPENDENCIES_MODE || 'enforce',
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
