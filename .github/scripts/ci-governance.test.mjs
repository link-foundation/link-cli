// Repository governance rules of issue #111 that are not the stage gate
// itself (the gate rule lives in workflow-policy.test.mjs): the required
// status checks always report, every suite proves it loaded the golden
// fixtures, no workflow closes or flags pull requests because of age, and a
// red Dependencies check on main is tracked in an issue.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readJobs, workflows } from './workflow-files.mjs';

test('the required stage checks report on every pull request (issue #111)', () => {
  for (const name of ['javascript.yml', 'rust.yml', 'csharp.yml']) {
    const { text } = workflows.find((workflow) => workflow.name === name);
    const on = text.slice(text.indexOf('\non:\n'), text.indexOf('\njobs:\n'));
    assert.match(on, /^ {2}pull_request:/m, `${name} must run on pull requests`);
    assert.doesNotMatch(
      on,
      /^ {4}paths(?:-ignore)?:/m,
      `${name}: a path filter would skip the parity check and leave its required check pending`,
    );
    assert.match(text, /^ {2}pipeline-status:\n {4}name: Pipeline Status \(\w+\)/m);
  }
});

test('read-only concurrency only replaces superseded PR synchronizations (issue #207)', () => {
  const scope =
    "${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' && github.ref || github.event_name == 'push' && github.sha || github.run_id }}";
  const cancel =
    "${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' }}";
  for (const { name, text } of workflows) {
    const groups = [...text.matchAll(/^ +group: (.*)\n +cancel-in-progress: (.*)$/gm)];
    assert.ok(groups.length, `${name}: missing concurrency groups`);
    const queueCount = [...text.matchAll(/^ +queue\s*:/gm)].length;
    let writerGroups = 0;
    for (const [block, group, policy] of groups) {
      if (group.startsWith('main-writer-')) {
        writerGroups++;
        const nextLine = text.slice(text.indexOf(block) + block.length + 1).split('\n')[0];
        assert.equal(nextLine.trim(), 'queue: max', `${name}: writer lost its queue`);
      }
      if (policy === 'false') continue;
      assert.equal(policy, cancel, `${name}: ${group} cancels unrelated runs`);
      assert.ok(group.includes(scope), `${name}: ${group} can collide across revisions or events`);
    }
    assert.equal(queueCount, writerGroups, `${name}: queue is only supported for shared writers`);
  }
});

test('every suite proves it loaded the shared golden fixtures (issue #111)', () => {
  for (const [name, suite, job] of [
    ['rust.yml', 'rust', 'test'],
    ['csharp.yml', 'csharp', 'test'],
    ['javascript-stage.yml', 'javascript', 'stage'],
  ]) {
    const { text } = workflows.find((workflow) => workflow.name === name);
    const tests = readJobs(text).find((candidate) => candidate.name === job).body;
    assert.match(
      tests,
      new RegExp(`GOLDEN_FIXTURES_RECEIPT: \\$\\{\\{ runner\\.temp \\}\\}/golden-${suite}\\.json`),
    );
    assert.match(
      tests,
      new RegExp(`node parity/check-parity\\.mjs --receipt ${suite} "\\$RECEIPT"`),
    );
  }
});

// link-foundation repositories have no stale pull request policy: work on a
// pull request can always continue, so nothing closes, labels or rebases one
// because time has passed (the owner's review of PR #180 for issue #111).
test('no workflow flags or closes pull requests for inactivity (issue #111)', () => {
  for (const { name, text } of workflows) {
    assert.doesNotMatch(text, /uses: actions\/stale@/, `${name}: actions/stale is not allowed`);
    assert.doesNotMatch(
      text,
      /days-before-(?:pr-)?(?:stale|close)|stale-pr-label|close-pr-message/,
      `${name}: a stale pull request setting is not allowed`,
    );
    assert.doesNotMatch(
      text,
      /gh pr close|pulls\/[^\n]*state[^\n]*closed|pulls\.update\([^)]*state: ['"]closed/,
      `${name}: a workflow must not close pull requests`,
    );
  }
  assert.ok(
    !workflows.some(({ name }) => /^stale\.ya?ml$/.test(name)),
    'a stale workflow is not allowed',
  );
});

test('a red Dependencies check on main opens or updates a tracking issue (issue #111)', () => {
  const { text } = workflows.find(({ name }) => name === 'dependencies.yml');
  const jobs = readJobs(text);
  const job = jobs.find(({ name }) => name === 'tracking-issue');
  assert.ok(job, 'dependencies.yml has no tracking-issue job');
  assert.match(job.body, /^ {6}- latest$/m);
  assert.match(job.body, /\$\{\{ !cancelled\(\) && github\.ref == 'refs\/heads\/main'/);
  assert.match(
    job.body,
    /\(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch' \|\|\s+needs\.latest\.result == 'failure' \|\| needs\.javascript\.result == 'failure'\)/,
  );
  assert.match(
    jobs.find(({ name }) => name === 'latest').body,
    /CHECK_DEPENDENCIES_MODE: \$\{\{ github\.event_name == 'push' && 'report' \|\| 'enforce' \}\}/,
  );
  assert.doesNotMatch(text, /^concurrency:/m);
  assert.match(job.body, /^ {6}issues: write$/m);
  assert.match(job.body, /^ {6}group: dependencies-tracking-\$\{\{ github\.ref \}\}$/m);
  assert.match(job.body, /^ {6}cancel-in-progress: false$/m);
  assert.match(job.body, /run: node \.github\/scripts\/dependency-tracking-issue\.mjs/);
  assert.match(text, /^ {2}schedule:/m);
});

// .github/zizmor.yml disables the self-repository audit because actionlint
// cannot parse `uses: $/...` yet (rhysd/actionlint#711). That is safe only
// while every local reference is a job-level reusable workflow call, which
// GitHub resolves from the caller's commit rather than the workspace.
test('no step loads a local action from the workspace', () => {
  for (const { name, text } of workflows) {
    assert.doesNotMatch(text, /^\s+- uses: \.\//m, `${name}: a step-level uses: ./ action`);
    assert.doesNotMatch(text, /^ {6,}uses: \.\//m, `${name}: a step-level uses: ./ action`);
  }
});

// The rules on main require the three stage checks, and the release jobs'
// version commits are new commits without checks. Only the release deploy key
// bypasses those rules; GITHUB_TOKEN cannot be a bypass actor (issue #111).
test('jobs that push a version commit to main use the release deploy key (issue #111)', () => {
  const pushers = workflows.flatMap(({ name, text }) =>
    readJobs(text)
      .filter(({ body }) => /version-and-commit\.(?:mjs|rs)/.test(body))
      .map((job) => ({ workflow: name, ...job })),
  );
  assert.deepEqual(pushers.map(({ workflow, name }) => `${workflow}: ${name}`).sort(), [
    'csharp.yml: instant-release',
    'csharp.yml: release',
    'rust.yml: auto-release',
    'rust.yml: manual-release',
  ]);
  for (const { workflow, name, body } of pushers) {
    const where = `${workflow}: ${name}`;
    assert.match(
      body,
      /^ {4}environment: release$/m,
      `${where} must run in the release environment`,
    );
    const checkout = /- uses: actions\/checkout@\S+\n(?: {8}.*\n)+/.exec(body)?.[0] ?? '';
    assert.match(checkout, /^ {10}ssh-key: \$\{\{ secrets\.RELEASE_DEPLOY_KEY \}\}$/m, where);
    assert.doesNotMatch(checkout, /^ {10}token:/m, `${where} must not push with a token`);
  }
});

test('repeat CodeQL scans cannot reserve the same immutable cache', () => {
  const { text } = workflows.find(({ name }) => name === 'security.yml');
  const { body } = readJobs(text).find(({ name }) => name === 'codeql');
  assert.match(
    body,
    /codeql-action\/init@[^\n]+\n +with:\n(?: +[^\n]+\n)*? +trap-caching: false\n/,
  );
});

test('documented APIs and pinned wasm-pack binaries stay warning-free', () => {
  const docs = workflows.find(({ name }) => name === 'docs.yml');
  assert.match(docs.text, /RUSTDOCFLAGS: -D warnings\s+run: cargo doc /);
  for (const workflow of ['docs', 'crash', 'js-client', 'wasm']) {
    const { text } = workflows.find(({ name }) => name === workflow + '.yml');
    assert.match(
      text,
      /taiki-e\/install-action@[a-f0-9]{40}[^\n]*\n +with:\n +tool: wasm-pack@\d+\.\d+\.\d+\s/,
    );
  }
});

test('server portability keeps all three versions on Intel and shared arm64 macOS', () => {
  for (const [workflow, job, runner] of [
    ['js-server.yml', 'portability', 'macos-26-intel'],
    ['ipc.yml', 'interop', 'macos-26'],
  ]) {
    const { text } = workflows.find(({ name }) => name === workflow);
    const { body } = readJobs(text).find(({ name }) => name === job);
    assert.ok(body.includes('- os: ' + runner + '\n'));
    if (job === 'portability') {
      assert.match(body, /node: \['20\.x', '22\.x', '26\.x'\]/);
      assert.match(body, /os: \[ubuntu-[\d.]+, windows-\d+\]/);
      assert.match(body, /node-version: \$\{\{ matrix\.node \}\}[\s\S]+run: npm test/);
    } else {
      assert.match(body, /os: \[ubuntu-[\d.]+, windows-\d+, macos-26\]/);
      assert.match(body, /id: node26\s+with:\s+node-version: '26\.x'/);
      assert.match(
        body,
        /steps.node26.outcome == 'success' \}\}\s+working-directory: js\/server\s+run: npm ci && npm test/,
      );
      assert.equal(text.split("'js/server/**'").length, 3);
    }
    for (const node of ['20', '22']) {
      const setup = body.split('id: mac' + node)[1].split('run: npm ci && npm test');
      assert.ok(setup.length > 1);
      assert.ok(body.includes('compat' + node + ": '" + node + ".x'"));
      assert.ok(setup[0].includes('node-version: ${{ matrix.compat' + node + ' }}'));
      assert.ok(setup[0].includes('steps.mac' + node + ".outcome == 'success'"));
    }
  }
});
