#!/usr/bin/env node
// Run one Rust, one JavaScript and one C# writer against a disposable store.
// Use the same command variables as matrix.mjs. Requires Node.js 26+.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const programs = {
  rust: process.env.CLINK_RUST ?? 'rust/target/debug/clink',
  js: process.env.CLINK_JS ?? 'node js/server/bin/clink.js',
  csharp:
    process.env.CLINK_CSHARP ??
    'dotnet csharp/Foundation.Data.Doublets.Cli/bin/Debug/net10.0/clink.dll',
};
const writers = Object.keys(programs);
const work = mkdtempSync(join(tmpdir(), 'clink-mixed-'));
const db = join(work, 'shared.links');

function clink(language, ...args) {
  const [command, ...prefix] = programs[language].trim().split(/\s+/);
  return run(command, [...prefix, '--db', db, '--transactions', '--commit-mode', 'sync', ...args]);
}

try {
  const writes = writers.map(async (writer) => {
    const input = join(work, `${writer}.lino`);
    writeFileSync(input, `(${writer}: ${writer} ${writer})\n`);
    await clink(writer, '--in', input);
  });
  // Wait for every owner to close its files before any assertion or cleanup.
  for (const result of await Promise.allSettled(writes)) {
    if (result.status === 'rejected') throw result.reason;
  }
  for (const reader of writers) {
    const output = join(work, `${reader}.out`);
    await clink(reader, '--out', output);
    const rows = readFileSync(output, 'utf8');
    for (const name of writers) {
      assert.ok(rows.includes(`(${name}: ${name} ${name})`), `${reader} lost ${name}: ${rows}`);
    }
  }
  const log = readFileSync(join(work, 'shared.transitions.log'), 'utf8');
  const decisions = log.split('\n').filter((row) => row.startsWith('__transactions:commit:'));
  assert.equal(decisions.length, writers.length);
  assert.equal(new Set(decisions).size, writers.length);
  console.log('Three concurrent writers, three distinct commits, all names visible to each port.');

  // A real failed write can surface asynchronously in Node. Discard only
  // optional diagnostics. Reopen to check the branch operation took effect.
  if (process.platform === 'linux') {
    const full = openSync('/dev/full', 'w');
    try {
      for (const writer of writers) {
        const [command, ...prefix] = programs[writer].trim().split(/\s+/);
        const args = [...prefix, '--db', join(work, `trace-${writer}.links`)];
        execFileSync(command, [...args, '--branch', 'draft', '--tag', 'ready', '--trace'], {
          stdio: ['ignore', full, full],
        });
        const tags = await run(command, [...args, '--list-tags', '--lock-timeout', '0']);
        assert.match(tags.stdout, /^ready\t0$/m, writer);
      }
    } finally {
      closeSync(full);
    }
    console.log('All three ports kept the tag and released their locks with failed trace output.');
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
