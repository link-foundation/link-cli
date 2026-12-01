#!/usr/bin/env node
// Opens a `--db` written by each clink (Rust, C#, JavaScript) with each other
// one, in all six directions, for a plain database and for an S3 catalog:
//
//   1. the writer builds the database (links, a name, a freed address);
//   2. the reader prints it, which has to match what the writer printed;
//   3. the reader writes to it (reusing the freed address), the writer reads
//      it back, writes again, and the reader reads that.
//
// "reads" is whether every read matched. "store" compares the links, the
// allocator end and the freed-address stack the run left with those of the
// reader doing every step alone. "bytes" compares the files themselves: they
// differ when the two runs keep different formats (Rust and JavaScript write
// text until they open a binary C# database, then binary), and two binary
// files of the same links differ in the shape of their index trees, which
// depends on the order the links were written in.
//
//   CLINK_RUST=rust/target/debug/clink \
//   CLINK_CSHARP=csharp/Foundation.Data.Doublets.Cli/bin/Release/net10.0/clink \
//   node examples/binary-compat/matrix.mjs [--plain|--s3] [--json FILE]
//
// CLINK_JS defaults to `node js/server/bin/clink.js`. Each command may carry
// arguments (`dotnet path/clink.dll`). Exits 1 when any read failed or any
// run left other links or another free list than the reader alone.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinkStorage } from '../../js/server/src/link-storage.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const words = (value) => value.split(/\s+/).filter(Boolean);
const clinks = {
  rust: words(process.env.CLINK_RUST ?? join(root, 'rust/target/debug/clink')),
  csharp: words(
    process.env.CLINK_CSHARP ??
      join(root, 'csharp/Foundation.Data.Doublets.Cli/bin/Release/net10.0/clink'),
  ),
  js: words(process.env.CLINK_JS ?? `node ${join(root, 'js/server/bin/clink.js')}`),
};
const args = process.argv.slice(2);
const only = args.find((value) => value === '--plain' || value === '--s3');
const jsonAt = args.indexOf('--json');
const pairs = Object.keys(clinks).flatMap((writer) =>
  Object.keys(clinks)
    .filter((reader) => reader !== writer)
    .map((reader) => [writer, reader]),
);

/** Runs `language`'s clink on `db` and returns its standard output. */
function clink(language, db, ...rest) {
  const [command, ...prefix] = clinks[language];
  const run = spawnSync(command, [...prefix, '--db', db, ...rest], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (run.status !== 0) {
    throw new Error(`${language} ${rest.join(' ')}: exit ${run.status}\n${run.stderr}`);
  }
  return run.stdout;
}

const view = (language, db) => clink(language, db, '--after', '').trim();
const files = (db) =>
  [db, join(dirname(db), 'db.names.links')].map((path) =>
    existsSync(path) ? readFileSync(path) : Buffer.alloc(0),
  );
/** The links, allocator end and freed-address stack of a text or binary database file. */
const image = (path) => {
  if (!existsSync(path)) return '';
  const storage = new LinkStorage(path);
  const rows = storage.all().map((value) => `${value.index}:${value.source}:${value.target}`);
  return JSON.stringify([rows, storage.allocated, storage.unused]);
};
const images = (db) => [db, join(dirname(db), 'db.names.links')].map(image).join('\n');
const format = (bytes) => (bytes.subarray(0, 64).includes(0) ? 'binary' : 'text');

/** The steps of a plain database: [who writes or reads, query]. */
const PLAIN = [
  ['writer', '() ((1 1) (2 2) (3 3) (1 2) (2 1))'],
  ['writer', '() ((type: type type))'],
  ['writer', '((3 3)) ()'],
  ['reader', '() ((child: 4 5))'],
  ['writer', '() ((5 4))'],
];

function plain(work, writer, reader) {
  const db = join(work, 'db.links');
  const problems = [];
  let previous = null;
  for (const [who, query] of PLAIN) {
    const language = who === 'writer' ? writer : reader;
    const other = who === 'writer' ? reader : writer;
    if (previous !== null && view(language, db) !== previous) {
      problems.push(`${language} read a different database before "${query}"`);
    }
    clink(language, db, query);
    previous = view(language, db);
    if (view(other, db) !== previous)
      problems.push(`${other} read it differently after "${query}"`);
  }
  const alone = join(work, 'alone', 'db.links');
  spawnSync('mkdir', ['-p', dirname(alone)]);
  for (const [, query] of PLAIN) clink(reader, alone, query);
  const [data, names] = files(db);
  const [aloneData, aloneNames] = files(alone);
  if (view(reader, alone) !== previous) problems.push(`${reader} alone built a different database`);
  return {
    reads: problems.length === 0,
    store: images(db) === images(alone),
    bytes: data.equals(aloneData) && names.equals(aloneNames),
    formats: `${format(data)}/${format(aloneData)}`,
    view: previous,
    problems,
  };
}

const freePort = () =>
  new Promise((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

const listening = (port) =>
  new Promise((done) => {
    const socket = createConnection(port, '127.0.0.1');
    socket.on('connect', () => socket.end(() => done(true)));
    socket.on('error', () => done(false));
  });

// Without credentials every S3 request is anonymous and allowed.
const anonymous = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('CLINK_S3_')),
);

/** Serves `db` over S3 with `language`'s clink while `work` runs. */
async function serving(language, db, work) {
  const port = await freePort();
  const [command, ...prefix] = clinks[language];
  const child = spawn(command, [...prefix, '--db', db, '--serve', `127.0.0.1:${port}`, '--s3'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: anonymous,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise((done) => child.on('exit', done));
  try {
    for (let tries = 0; !(await listening(port)); tries++) {
      if (tries > 600 || child.exitCode !== null) {
        throw new Error(`${language} did not serve S3: ${stderr}`);
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    return await work(`http://127.0.0.1:${port}`);
  } finally {
    child.kill('SIGINT');
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    await exited;
    clearTimeout(timer);
  }
}

async function request(url, method = 'GET', body = undefined) {
  const response = await fetch(url, { method, body });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
  return text;
}

async function s3(work, writer, reader) {
  const db = join(work, 'db.links');
  const problems = [];
  const expect = async (base, key, text, who) => {
    const got = await request(`${base}/bucket/${key}`).catch((error) => error.message);
    if (got !== text) problems.push(`${who} read ${key} as ${JSON.stringify(got)}`);
  };
  await serving(writer, db, async (base) => {
    await request(`${base}/bucket`, 'PUT');
    await request(`${base}/bucket/a.txt`, 'PUT', `from ${writer}`);
  });
  await serving(reader, db, async (base) => {
    await expect(base, 'a.txt', `from ${writer}`, reader);
    await request(`${base}/bucket/b.txt`, 'PUT', `from ${reader}`);
  });
  await serving(writer, db, async (base) => {
    await expect(base, 'a.txt', `from ${writer}`, writer);
    await expect(base, 'b.txt', `from ${reader}`, writer);
    const list = await request(`${base}/bucket?list-type=2`);
    if (!list.includes('<Key>a.txt</Key>') || !list.includes('<Key>b.txt</Key>')) {
      problems.push(`${writer} listed ${list}`);
    }
  });
  return {
    reads: problems.length === 0,
    store: null,
    bytes: null,
    formats: format(files(db)[0]),
    problems,
  };
}

const results = [];
for (const [kind, run] of [
  ['plain', plain],
  ['s3', s3],
]) {
  if (only && only !== `--${kind}`) continue;
  for (const [writer, reader] of pairs) {
    const work = mkdtempSync(join(tmpdir(), `binary-compat-${kind}-`));
    try {
      results.push({ kind, writer, reader, ...(await run(work, writer, reader)) });
    } catch (error) {
      results.push({
        kind,
        writer,
        reader,
        reads: false,
        store: null,
        bytes: null,
        problems: [error.message],
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}

const mark = (value) => (value === null ? 'n/a' : value ? 'yes' : 'NO');
console.log(
  '| database | written by | reopened by | reads correctly | same links and free list as reader alone | same bytes as reader alone | formats (run/alone) |',
);
console.log('|---|---|---|---|---|---|---|');
for (const result of results) {
  console.log(
    `| ${result.kind} | ${result.writer} | ${result.reader} | ${mark(result.reads)} | ${mark(result.store)} | ` +
      `${mark(result.bytes)} | ${result.formats ?? ''} |`,
  );
}
for (const result of results.filter((value) => value.problems.length > 0)) {
  console.log(
    `\n${result.kind} ${result.writer} -> ${result.reader}:\n  ${result.problems.join('\n  ')}`,
  );
}
if (jsonAt !== -1) writeFileSync(args[jsonAt + 1], `${JSON.stringify(results, null, 2)}\n`);
process.exitCode = results.every((result) => result.reads && result.store !== false) ? 0 : 1;
