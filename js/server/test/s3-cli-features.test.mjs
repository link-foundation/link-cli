// `clink --serve ADDRESS --s3` with the options of issue #216
// (features-spec.md sections 2, 3, 5, 6 and 7): their checks, the lifecycle
// settings, active-active peers, erasure coding over every kind of shard,
// TLS and the Rust clink as the LFS sidecar (a stand-in here,
// helpers/s3-fake-lfs-clink.mjs).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as spawnProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Cli } from '../src/cli.js';
import { main } from '../src/main.js';
import { parseErasure, parseOptions } from '../src/main-s3.js';
import { S3ClientStore } from '../src/s3-client.js';
import { bannerAddress, LFS_CLINK, lfsClink, Sidecar, sidecarArgs } from '../src/s3-sidecar.js';
import { Credentials } from '../src/s3-sigv4.js';
import { objectMeta, WriteCondition } from '../src/s3-store.js';
import { failure } from './helpers/s3-conformance.mjs';
import { capture, scratchDirectory } from './helpers/storage.mjs';
import { tlsCertificate } from './helpers/tls-certificate.mjs';

const ACCESS = 'clink-test';
const SECRET = 'clink-test-secret';
const LIMITS = { timeout: 60_000 };
const { cert: CERT, key: KEY, text: CA } = tlsCertificate(scratchDirectory());
const FAKE = fileURLToPath(new URL('helpers/s3-fake-lfs-clink.mjs', import.meta.url));
const TLS = ['--s3-tls-cert', CERT, '--s3-tls-key', KEY];

const parsed = (args) => Cli.parse(args).cli;
const options = (args, env = {}) => parseOptions(parsed(args), env);

/** A `spawn` that runs the stand-in sidecar with `behaviour`, whatever clink it is asked for. */
const fakeSpawn =
  (behaviour, seen = []) =>
  (clink, args, spawnOptions) => {
    seen.push([clink, args]);
    return spawnProcess(process.execPath, [FAKE, behaviour, ...args], spawnOptions);
  };

/** `count` distinct free TCP ports of 127.0.0.1. */
async function freePorts(count) {
  const servers = Array.from({ length: count }, () => createServer());
  for (const server of servers) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  }
  const ports = servers.map((server) => server.address().port);
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  return ports;
}

/**
 * Runs `clink --serve LISTEN --s3 ...args` in this process; `{ banner,
 * stderr, url, client, stop }`. `io` adds to what `main` gets.
 */
async function start(args, { listen = '127.0.0.1:0', io = {} } = {}) {
  const signals = new EventEmitter();
  const stdout = capture();
  const stderr = capture();
  const banner = new Promise((resolve) => {
    stdout.write = (chunk) => resolve((stdout.text += chunk));
  });
  const keys = ['--s3-access-key', ACCESS, '--s3-secret-key', SECRET];
  const done = main(['--serve', listen, '--s3', ...keys, ...args], {
    stdout,
    stderr,
    signals,
    env: {},
    ...io,
  });
  const line = await Promise.race([banner, done.then(() => stderr.text)]);
  const address = bannerAddress(line);
  assert.ok(address, line);
  const secure = line.endsWith(', tls)\n');
  const url = `${secure ? 'https' : 'http'}://${address}`;
  return {
    banner: line,
    stderr,
    url,
    client: () =>
      new S3ClientStore(url, new Credentials(ACCESS, SECRET), 'us-east-1', {
        ca: secure ? CA : null,
      }),
    stop: () => {
      signals.emit('SIGINT');
      return done;
    },
  };
}

/** What `clink ...args` prints on standard error when it fails; `io` adds to what `main` gets. */
async function fails(args, io = {}) {
  const stderr = capture();
  const status = await main(args, {
    stdout: capture(),
    stderr,
    env: {},
    signals: new EventEmitter(),
    ...io,
  });
  assert.equal(status, 1, `${args.join(' ')} should fail`);
  return stderr.text;
}

const put = (store, bucket, key, text) =>
  store.putObject(bucket, key, Buffer.from(text), objectMeta(), WriteCondition.always());

const read = async (store, bucket, key) =>
  (await store.readObject(bucket, key, null))[1].toString();

/** Retries `check` until it stops throwing (a peer catching up). */
async function eventually(check, tries = 200) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await check();
    } catch (error) {
      if (attempt >= tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

describe('the --s3 options of issue #216', () => {
  it('has defaults for the lifecycle, peers, erasure and TLS', () => {
    const defaults = options(['--s3']);
    assert.equal(defaults.lifecycleEvery, 3600000);
    assert.equal(defaults.lifecycleDay, 86400000);
    assert.deepEqual(defaults.peers, []);
    assert.match(defaults.nodeId, /^[0-9a-f]{16}$/);
    assert.notEqual(options(['--s3']).nodeId, defaults.nodeId);
    assert.equal(defaults.tombstoneTtl, 604800000);
    assert.equal(defaults.reconcileEvery, 60000);
    assert.equal(defaults.erasure, null);
    assert.deepEqual(defaults.shards, []);
    assert.equal(defaults.scrubEvery, 3600000);
    assert.equal(defaults.tls, null);
    assert.equal(defaults.ca, null);
    assert.equal(defaults.lfsClink, null);
    for (const option of ['--s3-peer', '--s3-erasure', '--s3-tls-cert', '--s3-lfs-clink']) {
      assert.ok(Cli.helpText().includes(option), `help lacks ${option}`);
    }
  });

  it('reads the options it is given', () => {
    const given = options([
      '--s3-lifecycle-every',
      '100',
      '--s3-lifecycle-day=1000ms',
      '--s3-peer',
      'http://a:1',
      '--s3-peer',
      'https://b:2',
      '--s3-node-id',
      'n1',
      '--s3-tombstone-ttl',
      '5',
      '--s3-reconcile-every',
      '0',
      '--s3-erasure',
      ' 2+1 ',
      '--s3-shard',
      'memory',
      '--s3-shard',
      'dir:x',
      '--s3-shard',
      's3:http://c:3/shards',
      '--s3-scrub-every',
      '7',
      ...TLS,
      '--s3-tls-ca',
      CERT,
      '--s3-lfs-clink',
      '/opt/clink',
    ]);
    assert.equal(given.lifecycleEvery, 100);
    assert.equal(given.lifecycleDay, 1000);
    assert.deepEqual(given.peers, ['http://a:1', 'https://b:2']);
    assert.equal(given.nodeId, 'n1');
    assert.equal(given.tombstoneTtl, 5);
    assert.equal(given.reconcileEvery, 0);
    assert.deepEqual(given.erasure, [2, 1]);
    assert.deepEqual(given.shards, ['memory', 'dir:x', 's3:http://c:3/shards']);
    assert.equal(given.scrubEvery, 7);
    assert.deepEqual(given.tls, { cert: CA, key: readFileSync(KEY, 'utf8') });
    assert.equal(given.ca, CA);
    assert.equal(given.lfsClink, '/opt/clink');
  });

  it('checks them', () => {
    const refused = (args, message) => assert.throws(() => options(args), message);
    refused(['--s3-lifecycle-day', 'a day'], /^Error: Invalid --s3-lifecycle-day value 'a day'/);
    refused(['--s3-reconcile-every', '-1'], /Invalid --s3-reconcile-every value '-1'/);
    refused(['--s3-node-id', ''], /--s3-node-id needs a non-empty id\./);
    refused(['--s3-tls-cert', CERT], /--s3-tls-cert and --s3-tls-key go together\./);
    refused(['--s3-tls-key', KEY], /--s3-tls-cert and --s3-tls-key go together\./);
    const missing = join(scratchDirectory(), 'missing.pem');
    assert.throws(
      () => options(['--s3-tls-ca', missing]),
      (error) => error.message === `--s3-tls-ca ${missing}` && error.cause.code === 'ENOENT',
    );
    refused(['--s3-shard', 'memory'], /--s3-shard needs --s3-erasure K\+M\./);
    const pair = ['--s3-erasure', '1+1', '--s3-shard', 'memory', '--s3-shard', 'memory'];
    refused([...pair, '--s3-blobs', 'memory'], /drop --s3-blobs\./);
    refused([...pair, '--s3-volume', 'memory'], /drop --s3-erasure\./);
    assert.deepEqual(parseErasure('4+0', 4), [4, 0]);
    assert.throws(() => parseErasure('4-2', 6), /^Error: Invalid --s3-erasure value '4-2'/);
    assert.throws(() => parseErasure('0+2', 2), /needs 1 <= K and K\+M <= 255\./);
    assert.throws(() => parseErasure('200+56', 256), /needs 1 <= K and K\+M <= 255\./);
    assert.throws(() => parseErasure('2+1', 2), /--s3-erasure 2\+1 needs 3 --s3-shard, not 2\./);
  });
});

describe('clink --serve --s3 with the options of issue #216', () => {
  it('codes the bytes over shards of every kind and survives a lost one', LIMITS, async () => {
    const directory = scratchDirectory();
    const target = await start(['--db', join(directory, 'target.links'), '--s3-blobs', 'memory']);
    const seen = [];
    const args = [
      '--db',
      join(directory, 'coded.links'),
      '--s3-erasure',
      '3+2',
      '--s3-shard',
      `dir:${join(directory, 'one')}`,
      '--s3-shard',
      join(directory, 'two'),
      '--s3-shard',
      'memory',
      '--s3-shard',
      `s3:${target.url}/shards`,
      '--s3-shard',
      `lfs:${join(directory, 'five.lfs')}`,
      '--s3-scrub-every',
      '0',
      '--s3-maintain-every',
      '20',
    ];
    const io = {
      env: { [LFS_CLINK]: 'rust-clink' },
      spawn: fakeSpawn('serve', seen),
    };
    const coded = await start(args, { io });
    assert.match(coded.banner, /\(links \+ erasure 3\+2\)\n$/);
    assert.deepEqual(
      seen.map(([clink]) => clink),
      ['rust-clink'],
    );
    const client = coded.client();
    await client.createBucket('coded');
    await put(client, 'coded', 'doc', 'spread over five shards');
    rmSync(join(directory, 'one'), { recursive: true, force: true });
    assert.equal(await read(client, 'coded', 'doc'), 'spread over five shards');
    // The scrub writes the lost shard again, into a new folder.
    await eventually(() => assert.ok(existsSync(join(directory, 'one'))));
    assert.equal(await coded.stop(), 0);
    assert.equal(await target.stop(), 0);
  });

  it('refuses shards it cannot read', LIMITS, async () => {
    const database = join(scratchDirectory(), 's3.links');
    const serve = ['--db', database, '--serve', '127.0.0.1:0', '--s3-erasure', '1+0'];
    for (const [shard, message] of [
      ['tape:/dev/st0', "Invalid --s3-shard value 'tape:/dev/st0'. Use 'dir:PATH', 'memory'"],
      ['s3:bucket', "Invalid --s3-shard value 's3:bucket'"],
      ['s3:http://h:1/', "Invalid --s3-shard value 's3:http://h:1/'"],
      ['s3:ftp://h:1/b', '--s3-shard s3:ftp://h:1/b'],
      ['s3:ftp://h:1/b', 'Only http:// and https:// S3 endpoints'],
      ['lfs:x.lfs', '--s3-shard lfs:x.lfs needs the Rust clink'],
    ]) {
      const stderr = await fails([...serve, '--s3-shard', shard]);
      assert.ok(stderr.includes(message), `${shard}: ${stderr}`);
    }
  });

  it('replicates active-active between peers over TLS', LIMITS, async () => {
    const directory = scratchDirectory();
    const [portA, portB] = await freePorts(2);
    const replica = await start(['--db', join(directory, 'r.links'), '--s3-blobs', 'memory']);
    const node = (name, port, peer, extra = []) =>
      start(
        [
          '--db',
          join(directory, `${name}.links`),
          '--s3-blobs',
          'memory',
          ...TLS,
          '--s3-tls-ca',
          CERT,
          '--s3-peer',
          `https://127.0.0.1:${peer}`,
          '--s3-node-id',
          name,
          '--s3-maintain-every',
          '20',
          '--s3-reconcile-every',
          '50',
          '--s3-lifecycle-every',
          '0',
          '--s3-lifecycle-day',
          '1000',
          ...extra,
        ],
        { listen: `127.0.0.1:${port}` },
      );
    const a = await node('a', portA, portB, ['--s3-replica', replica.url]);
    assert.match(a.banner, /\(links \+ RAM, 1 replica\(s\), 1 peer\(s\), tls\)\n$/);
    // B is not up yet: a synchronous write keeps the local copy and says so.
    const early = await failure(a.client().createBucket('shared'));
    assert.deepEqual([early.status, early.code], [503, 'SlowDown']);
    assert.match(a.stderr.text, /warning: replication: peer 1 missed a write to s3:\/\/shared\//);

    const b = await node('b', portB, portA);
    assert.match(b.banner, /\(links \+ RAM, 1 peer\(s\), tls\)\n$/);
    // The anti-entropy pass brings the bucket over; then writes go both ways.
    await eventually(() => b.client().headBucket('shared'));
    await put(a.client(), 'shared', 'from-a', 'written on a');
    assert.equal(await read(b.client(), 'shared', 'from-a'), 'written on a');
    await put(b.client(), 'shared', 'from-b', 'written on b');
    assert.equal(await read(a.client(), 'shared', 'from-b'), 'written on b');
    assert.equal(await read(replica.client(), 'shared', 'from-b'), 'written on b');
    await b.client().deleteObject('shared', 'from-a');
    const gone = await failure(a.client().headObject('shared', 'from-a'));
    assert.equal(gone.code, 'NoSuchKey');

    // Plain HTTP gets no answer from a TLS server.
    const plain = new S3ClientStore(
      a.url.replace('https', 'http'),
      new Credentials(ACCESS, SECRET),
      'us-east-1',
    );
    await assert.rejects(plain.listBuckets());
    assert.equal(await a.stop(), 0);
    assert.equal(await b.stop(), 0);
    assert.equal(await replica.stop(), 0);
  });

  it('serves an LFS volume through the sidecar and stops it', LIMITS, async () => {
    const directory = scratchDirectory();
    const image = join(directory, 'store.lfs');
    // The image keeps what the second run writes for the third to read.
    for (const [volume, mode, fresh] of [
      ['memory', 'LFS volume in RAM', true],
      [image, 'LFS volume', true],
      [image, 'LFS volume', false],
    ]) {
      const seen = [];
      const server = await start(['--s3-volume', volume, '--s3-min-part-size', '1'], {
        io: {
          env: { [LFS_CLINK]: 'from-env' },
          spawn: fakeSpawn('serve', seen),
        },
      });
      assert.ok(server.banner.endsWith(`(${mode})\n`), server.banner);
      const [[clink, args]] = seen;
      assert.equal(clink, 'from-env');
      assert.deepEqual(args.slice(0, 9), [
        '--serve',
        '127.0.0.1:0',
        '--s3',
        '--s3-volume',
        volume,
        '--s3-volume-size',
        '1073741824',
        '--s3-min-part-size',
        '1',
      ]);
      const client = server.client();
      if (fresh) {
        await client.createBucket('vol');
        await put(client, 'vol', 'k', 'in the image');
      }
      assert.equal(await read(client, 'vol', 'k'), 'in the image');
      assert.equal(await server.stop(), 0);
    }
  });

  it('keeps the bytes of a links catalog in an LFS image', LIMITS, async () => {
    const directory = scratchDirectory();
    const image = join(directory, 'blobs.lfs');
    const seen = [];
    const server = await start(
      [
        '--db',
        join(directory, 's3.links'),
        '--s3-blobs',
        `lfs:${image}`,
        '--s3-lfs-clink',
        'from-option',
      ],
      {
        io: {
          env: { [LFS_CLINK]: 'from-env' },
          spawn: fakeSpawn('serve', seen),
        },
      },
    );
    assert.ok(server.banner.endsWith('(links + LFS volume)\n'), server.banner);
    assert.equal(seen[0][0], 'from-option');
    await server.client().createBucket('docs');
    await put(server.client(), 'docs', 'k', 'a blob in the image');
    assert.equal(await read(server.client(), 'docs', 'k'), 'a blob in the image');
    assert.equal(await server.stop(), 0);
    // The image (the stand-in's links) holds the blob in its bucket `blobs`.
    assert.ok(existsSync(`${image}.objects`));
  });

  it('tells why a sidecar did not start', LIMITS, async () => {
    const directory = scratchDirectory();
    const serve = ['--serve', '127.0.0.1:0', '--s3-volume', 'memory'];
    const env = { [LFS_CLINK]: 'clink' };
    const exited = await fails(serve, { env, spawn: fakeSpawn('exit') });
    assert.match(exited, /The LFS sidecar clink exited \(3\) before it listened\./);
    assert.match(exited, /this clink has no lfs feature/);
    const junk = await fails(serve, { env, spawn: fakeSpawn('junk') });
    assert.match(junk, /printed 'hello from a clink that is not a sidecar' instead of its banner/);
    const absent = join(directory, 'no-such-clink');
    const missing = await fails([...serve, '--s3-lfs-clink', absent]);
    assert.ok(missing.includes(`The LFS sidecar ${absent} could not start: `), missing);
    // A second sidecar that fails stops the first.
    const shards = ['--s3-erasure', '1+1'];
    for (const name of ['a', 'b']) shards.push('--s3-shard', `lfs:${join(directory, name)}`);
    let calls = 0;
    const second = (clink, args, spawnOptions) =>
      fakeSpawn((calls += 1) === 1 ? 'serve' : 'exit')(clink, args, spawnOptions);
    const both = await fails(
      ['--db', join(directory, 's.links'), ...serve.slice(0, 2), ...shards],
      {
        env,
        spawn: second,
      },
    );
    assert.match(both, /exited \(3\) before it listened/);
  });
});

/** A child process for `Sidecar.start`: `stdout` and `stderr` emitters and `kill`. */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.resume = () => {};
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = [];
  child.kill = (signal) => {
    child.killed.push(signal);
    child.signalCode = signal;
    child.emit('close', null, signal);
  };
  return child;
}

describe('the LFS sidecar', () => {
  it('names its clink and its arguments', () => {
    assert.equal(lfsClink('a', { [LFS_CLINK]: 'b' }, 'x'), 'a');
    assert.equal(lfsClink(null, { [LFS_CLINK]: 'b' }, 'x'), 'b');
    assert.throws(
      () => lfsClink(null, { [LFS_CLINK]: '' }, '--s3-volume v'),
      /^Error: --s3-volume v needs the Rust clink as a sidecar until links-fs has JavaScript bindings: give its path with --s3-lfs-clink PATH or CLINK_LFS_CLINK\.$/,
    );
    const credentials = new Credentials('a', 's');
    assert.deepEqual(sidecarArgs({ image: 'v.lfs' }, credentials), [
      '--serve',
      '127.0.0.1:0',
      '--s3',
      '--s3-volume',
      'v.lfs',
      '--s3-access-key',
      'a',
      '--s3-secret-key',
      's',
    ]);
    assert.equal(
      bannerAddress('clink S3 server listening on 127.0.0.1:9 (LFS volume)'),
      '127.0.0.1:9',
    );
    assert.equal(bannerAddress('warning: something'), null);
  });

  it('reads a banner in pieces, forwards standard error and stops once', async () => {
    const child = fakeChild();
    const stderr = capture();
    const starting = Sidecar.start('clink', { image: 'memory' }, { spawn: () => child, stderr });
    child.stderr.emit('data', Buffer.from('warning: from the sidecar\n'));
    child.stdout.emit('data', Buffer.from('clink S3 server listening on 127.0.0.1:7 (LFS'));
    child.stdout.emit('data', Buffer.from(' volume in RAM)\nmore\n'));
    const sidecar = await starting;
    assert.equal(sidecar.endpoint(), 'http://127.0.0.1:7');
    assert.ok(sidecar.client() instanceof S3ClientStore);
    assert.equal(stderr.text, 'warning: from the sidecar\n');
    await sidecar.stop();
    await sidecar.stop();
    assert.deepEqual(child.killed, ['SIGINT']);

    const exited = fakeChild();
    exited.exitCode = 0;
    const stopped = new Sidecar(exited, Promise.resolve(), 'http://x:1', null);
    await stopped.stop();
    assert.deepEqual(exited.killed, []);
  });

  it('fails without a clink to run', async () => {
    await assert.rejects(
      Sidecar.start(join(scratchDirectory(), 'absent'), { image: 'memory' }),
      /could not start: /,
    );
  });
});
