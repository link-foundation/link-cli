// `clink --serve ADDRESS --s3`: rust/src/cli_s3.rs and rust/tests/cli_s3_tests.rs
// -- the `--s3*` options as the command line gives them, their checks, the
// banner, a restart over the same files, credentials, replication and the
// LFS volumes that need the Rust clink as a sidecar (s3-cli-features.test.mjs
// runs a sidecar, peers, erasure coding and TLS).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { Cli } from '../src/cli.js';
import { main } from '../src/main.js';
import {
  blobsKind,
  parseOptions,
  parseReplication,
  parseSize,
  requested,
  serveLinks,
  serveVolume,
  usesVolume,
} from '../src/main-s3.js';
import { NamedTypesDecorator } from '../src/named-types.js';
import { S3ClientStore } from '../src/s3-client.js';
import { ASYNC, sync } from '../src/s3-replicated.js';
import { Credentials } from '../src/s3-sigv4.js';
import { objectMeta, WriteCondition } from '../src/s3-store.js';
import { failure } from './helpers/s3-conformance.mjs';
import { capture, scratchDirectory } from './helpers/storage.mjs';

const ACCESS = 'clink-test';
const SECRET = 'clink-test-secret';
const LIMITS = { timeout: 60_000 };
const BIN = fileURLToPath(new URL('../bin/clink.js', import.meta.url));

const parsed = (args) => Cli.parse(args).cli;

/** A stdout that resolves `banner` with the first line written to it. */
function bannerOutput() {
  const output = capture();
  output.banner = new Promise((resolve) => {
    output.write = (chunk) => {
      output.text += chunk;
      resolve(output.text);
    };
  });
  return output;
}

/**
 * Runs `clink --serve 127.0.0.1:0 --s3 ...args` in this process; `{ address,
 * banner, client, stop }`, where `stop` sends SIGTERM and resolves the exit
 * status.
 */
async function start(args, { credentials = true, env = {} } = {}) {
  const signals = new EventEmitter();
  const stdout = bannerOutput();
  const stderr = capture();
  const keys = credentials ? ['--s3-access-key', ACCESS, '--s3-secret-key', SECRET] : [];
  const done = main(['--serve', '127.0.0.1:0', '--s3', ...keys, ...args], {
    stdout,
    stderr,
    signals,
    env,
  });
  const banner = await Promise.race([stdout.banner, done.then(() => stderr.text)]);
  const match = /^clink S3 server listening on (\S+) \(/.exec(banner);
  assert.ok(match, banner);
  const address = match[1];
  return {
    address,
    banner,
    stderr,
    url: `http://${address}`,
    client: (secret = SECRET) =>
      new S3ClientStore(
        `http://${address}`,
        secret === null ? null : new Credentials(ACCESS, secret),
        'us-east-1',
      ),
    stop: () => {
      signals.emit('SIGTERM');
      return done;
    },
  };
}

const put = (store, bucket, key, text) =>
  store.putObject(bucket, key, Buffer.from(text), objectMeta(), WriteCondition.always());

const read = async (store, bucket, key) =>
  (await store.readObject(bucket, key, null))[1].toString();

/** What `clink ...args` prints on standard error when it fails. */
async function fails(args, env = {}) {
  const stderr = capture();
  const status = await main(args, { stdout: capture(), stderr, env, signals: new EventEmitter() });
  assert.equal(status, 1, `${args.join(' ')} should fail`);
  return stderr.text;
}

/** Writes through one server, restarts it with the same arguments and reads back. */
async function survivesARestart(args, mode) {
  let server = await start(args);
  assert.ok(server.banner.includes(mode), server.banner);
  let client = server.client();
  await client.createBucket('kept');
  await put(client, 'kept', 'notes/a.txt', 'stored as links and bytes');
  const id = await client.createUpload('kept', 'big', objectMeta());
  const first = await client.uploadPart('kept', 'big', id, 1, Buffer.from('ab'));
  const second = await client.uploadPart('kept', 'big', id, 2, Buffer.from('cd'));
  await client.completeUpload('kept', 'big', id, [
    [1, first],
    [2, second],
  ]);
  assert.equal(await server.stop(), 0);

  server = await start(args);
  client = server.client();
  assert.equal(await read(client, 'kept', 'notes/a.txt'), 'stored as links and bytes');
  assert.equal(await read(client, 'kept', 'big'), 'abcd');
  const keys = (await client.listObjects('kept', '')).map((object) => object.key);
  assert.deepEqual(keys, ['big', 'notes/a.txt']);
  assert.equal(await server.stop(), 0);
}

describe('the --s3 options', () => {
  it('reads blob kinds, and bare paths with drive letters as folders', () => {
    assert.deepEqual(blobsKind('dir:/srv/blobs'), ['dir', '/srv/blobs']);
    assert.deepEqual(blobsKind('dir:C:\\blobs'), ['dir', 'C:\\blobs']);
    assert.deepEqual(blobsKind('lfs:disk.img'), ['lfs', 'disk.img']);
    assert.deepEqual(blobsKind('ram'), ['memory', '']);
    assert.deepEqual(blobsKind('plain'), ['dir', 'plain']);
    assert.deepEqual(blobsKind('C:\\Temp\\plain'), ['dir', 'C:\\Temp\\plain']);
    assert.deepEqual(blobsKind('d:/blobs'), ['dir', 'd:/blobs']);
    assert.deepEqual(blobsKind('1:/blobs'), ['1', '/blobs']);
    assert.deepEqual(blobsKind('tape:/dev/st0'), ['tape', '/dev/st0']);
  });

  it('parses the s3 options in order', () => {
    const cli = parsed([
      '--serve',
      '127.0.0.1:0',
      '--s3',
      '--s3-blobs=memory',
      '--s3-replica',
      'http://a:1',
      '--s3-replica=http://b:2',
      '--s3-replication',
      'sync:1',
    ]);
    assert.deepEqual(cli.s3, [
      ['s3', 'true'],
      ['s3-blobs', 'memory'],
      ['s3-replica', 'http://a:1'],
      ['s3-replica', 'http://b:2'],
      ['s3-replication', 'sync:1'],
    ]);
    assert.deepEqual(parsed([]).s3, []);
    assert.equal(parsed(['--s3=false']).s3[0][1], 'false');
    assert.deepEqual(parsed(['--s3', 'no', 'q']).s3, [['s3', 'false']]);
    assert.equal(parsed(['--s3', 'no', 'q']).queryArg, 'q');
    assert.throws(() => Cli.parse(['--s3-blobs']), /missing value for option '--s3-blobs'/);
    for (const option of [
      '--s3\n',
      '--s3-blobs',
      '--s3-volume',
      '--s3-replica',
      '--s3-replication',
    ]) {
      assert.ok(Cli.helpText().includes(option), `help lacks ${option}`);
    }
  });

  it('tells when --s3 is requested and when it asks for a volume', () => {
    assert.equal(requested(parsed([])), false);
    assert.equal(requested(parsed(['--s3=false'])), false);
    assert.equal(requested(parsed(['--s3'])), true);
    assert.equal(requested(parsed(['--s3-region', 'x'])), true);
    assert.equal(usesVolume(parsed(['--s3-volume', 'memory'])), true);
    assert.equal(usesVolume(parsed(['--s3'])), false);
    assert.equal(usesVolume(parsed(['--s3=false'])), false);
  });

  it('parses sizes', () => {
    assert.equal(parseSize('x', '1024'), 1024n);
    assert.equal(parseSize('x', '512M'), 512n << 20n);
    assert.equal(parseSize('x', '1g'), 1n << 30n);
    assert.equal(parseSize('x', '2TiB'), 2n << 40n);
    assert.equal(parseSize('x', ' 4 KB '), 4096n);
    assert.equal(parseSize('x', '1kibib'), 1024n);
    assert.throws(() => parseSize('x', '12Q'), /^Error: Invalid --x value '12Q'\. Use bytes/);
    assert.throws(() => parseSize('x', 'M'), /^Error: Invalid --x value 'M'\.$/);
    assert.throws(() => parseSize('x', '99999999999999999999'), /Invalid --x value/);
    assert.throws(() => parseSize('x', '99999999999T'), /--x value '99999999999T' is too large\./);
  });

  it('parses replication modes', () => {
    assert.equal(parseReplication('async'), ASYNC);
    assert.deepEqual(parseReplication(' SYNC '), sync(Number.POSITIVE_INFINITY));
    assert.deepEqual(parseReplication('sync:2'), sync(2));
    assert.throws(
      () => parseReplication('sync:many'),
      /Invalid --s3-replication acknowledgements 'many'\./,
    );
    assert.throws(() => parseReplication('later'), /Invalid --s3-replication value 'later'/);
    assert.throws(() => parseReplication('async:1'), /Invalid --s3-replication value 'async:1'/);
  });

  it('checks the options and reads the credentials from the environment', () => {
    const options = (args, env = {}) => parseOptions(parsed(args), env);
    assert.throws(() => options(['--s3-colour', 'red']), /unknown option '--s3-colour'/);
    assert.throws(() => options(['--s3-access-key', 'only']), /go together/);
    assert.throws(() => options(['--s3-secret-key', 'only']), /go together/);
    assert.throws(
      () => options(['--s3-access-key', '', '--s3-secret-key', 'secret']),
      /go together/,
    );
    const fromEnv = options(['--s3'], { CLINK_S3_ACCESS_KEY: 'a', CLINK_S3_SECRET_KEY: 's' });
    assert.deepEqual(fromEnv.settings.credentials, [new Credentials('a', 's')]);
    assert.deepEqual(fromEnv.credentials, new Credentials('a', 's'));
    assert.equal(options(['--s3']).credentials, null);
    assert.deepEqual(parseOptions(parsed(['--s3'])).settings.credentials, []);

    const defaults = options(['--s3']);
    assert.deepEqual(defaults.settings.api, { region: 'us-east-1', domain: null });
    assert.equal(defaults.settings.maxBody, 5 * 1024 ** 3);
    assert.equal(defaults.settings.maintainEvery, 1000);
    assert.equal(defaults.volumeSize, 1n << 30n);
    assert.deepEqual(defaults.replication, sync(Number.POSITIVE_INFINITY));
    assert.equal(defaults.minPartSize, null);
    assert.deepEqual(defaults.replicas, []);

    const given = options([
      '--s3-region=eu-west-1',
      '--s3-domain',
      's3.test',
      '--s3-max-body',
      '1M',
      '--s3-maintain-every',
      '250msms',
      '--s3-volume-size',
      '16M',
      '--s3-min-part-size',
      '1',
      '--s3-replication',
      'async',
      '--s3-replica',
      'http://a:1',
      '--s3-replica',
      'http://b:2',
    ]);
    assert.deepEqual(given.settings.api, {
      region: 'eu-west-1',
      domain: 's3.test',
    });
    assert.equal(given.settings.maxBody, 1 << 20);
    assert.equal(given.settings.maintainEvery, 250);
    assert.equal(given.volumeSize, 16n << 20n);
    assert.equal(given.minPartSize, 1);
    assert.equal(given.replication, ASYNC);
    assert.deepEqual(given.replicas, ['http://a:1', 'http://b:2']);
    assert.equal(options(['--s3-maintain-every', '0']).settings.maintainEvery, 1);
    assert.equal(
      options(['--s3-maintain-every', '18446744073709551615']).settings.maintainEvery,
      2 ** 31 - 1,
    );
    assert.throws(
      () => options(['--s3-maintain-every', 'soon']),
      /Invalid --s3-maintain-every value 'soon' \(milliseconds\)\./,
    );
    assert.throws(
      () => options(['--s3-volume', 'memory', '--s3-blobs', 'memory']),
      /drop --s3-blobs/,
    );
  });
});

describe('clink --serve --s3', () => {
  it('keeps a links catalog with a folder of files across restarts', LIMITS, async () => {
    const database = join(scratchDirectory(), 's3.links');
    await survivesARestart(['--db', database, '--s3-min-part-size', '1'], 'links + files');
    assert.ok(statSync(`${database}.objects`).isDirectory());
  });

  it('keeps the bytes in a folder --s3-blobs names', LIMITS, async () => {
    const directory = scratchDirectory();
    for (const [blobs, bucket] of [
      [join(directory, 'plain'), 'plain'],
      [`dir:${join(directory, 'named')}`, 'named'],
    ]) {
      const server = await start(['--db', join(directory, 's3.links'), '--s3-blobs', blobs]);
      assert.ok(server.banner.includes('(links + files)'), server.banner);
      await server.client().createBucket(bucket);
      await put(server.client(), bucket, 'k', 'on disk');
      assert.equal(await server.stop(), 0);
    }
    assert.ok(existsSync(join(directory, 'plain', 'tmp')));
    assert.ok(existsSync(join(directory, 'named', 'tmp')));
    assert.ok(!existsSync(join(directory, 's3.links.objects')));
  });

  it('serves RAM blobs and refuses wrong keys', LIMITS, async () => {
    const database = join(scratchDirectory(), 's3.links');
    for (const blobs of ['memory', 'ram', 'ram:', 'memory:']) {
      const server = await start(['--db', database, '--s3-blobs', blobs]);
      assert.ok(server.banner.includes('links + RAM'), server.banner);
      assert.equal(server.stderr.text, '');
      await server.stop();
    }
    const server = await start(['--db', database, '--s3-blobs', 'memory']);
    const client = server.client();
    await client.createBucket('ram');
    await put(client, 'ram', 'k', 'volatile');
    assert.equal(await read(client, 'ram', 'k'), 'volatile');

    const error = await failure(server.client('wrong-secret').listBuckets());
    assert.deepEqual([error.status, error.code], [403, 'SignatureDoesNotMatch']);
    const anonymous = await failure(server.client(null).listBuckets());
    assert.equal(anonymous.status, 403);
    assert.equal(await server.stop(), 0);
  });

  it(
    'takes its keys from the environment, or warns that every request is allowed',
    LIMITS,
    async () => {
      const database = join(scratchDirectory(), 's3.links');
      const keyed = await start(['--db', database, '--s3-blobs', 'memory'], {
        credentials: false,
        env: { CLINK_S3_ACCESS_KEY: ACCESS, CLINK_S3_SECRET_KEY: SECRET },
      });
      assert.equal(keyed.stderr.text, '');
      await keyed.client().createBucket('env');
      const refused = await failure(keyed.client(null).listBuckets());
      assert.equal(refused.status, 403);
      await keyed.stop();

      const open = await start(['--db', database, '--s3-blobs', 'memory'], { credentials: false });
      assert.match(open.stderr.text, /^warning: --s3 without --s3-access-key: every request/);
      assert.deepEqual(
        (await open.client(null).listBuckets()).map((bucket) => bucket.name),
        ['env'],
      );
      assert.equal(await open.stop(), 0);
    },
  );

  it('replicates every write of a primary to its replicas', LIMITS, async () => {
    const directory = scratchDirectory();
    const replica = await start(['--db', join(directory, 'replica.links')]);
    const primary = await start([
      '--db',
      join(directory, 'primary.links'),
      '--s3-replica',
      replica.url,
      '--s3-replication',
      'sync',
    ]);
    assert.ok(primary.banner.includes('(links + files, 1 replica(s))'), primary.banner);
    const client = primary.client();
    await client.createBucket('mirrored');
    await put(client, 'mirrored', 'doc', 'written once, stored twice');
    assert.equal(await read(replica.client(), 'mirrored', 'doc'), 'written once, stored twice');
    await client.deleteObject('mirrored', 'doc');
    assert.deepEqual(await replica.client().listObjects('mirrored', ''), []);
    assert.equal(await primary.stop(), 0);
    assert.equal(await replica.stop(), 0);
  });

  it('lets asynchronous replicas catch up, the last time as it stops', LIMITS, async () => {
    const directory = scratchDirectory();
    const replica = await start(['--db', join(directory, 'replica.links')]);
    const primary = await start([
      '--db',
      join(directory, 'primary.links'),
      '--s3-blobs',
      'memory',
      '--s3-replica',
      replica.url,
      '--s3-replication',
      'async',
      '--s3-maintain-every',
      '3600000',
    ]);
    assert.ok(primary.banner.includes('(links + RAM, 1 replica(s))'), primary.banner);
    await primary.client().createBucket('later');
    await put(primary.client(), 'later', 'doc', 'caught up');
    assert.equal(await primary.stop(), 0);
    assert.equal(await read(replica.client(), 'later', 'doc'), 'caught up');
    assert.equal(await replica.stop(), 0);
  });

  it('rejects inconsistent s3 options', LIMITS, async () => {
    const database = join(scratchDirectory(), 's3.links');
    const check = async (extra, message) => {
      const stderr = await fails(['--db', database, ...extra]);
      assert.ok(stderr.includes(message), `${extra.join(' ')}: ${stderr}`);
    };
    const serve = ['--serve', '127.0.0.1:0'];
    await check(['--s3'], '--s3 needs --serve');
    await check([...serve, '--s3-colour', 'red'], '--s3-colour');
    await check([...serve, '--s3-access-key', 'only'], 'go together');
    await check(
      [...serve, '--s3-blobs', 'tape:/dev/st0'],
      "Invalid --s3-blobs value 'tape:/dev/st0'",
    );
    await check([...serve, '--s3-replication', 'sometimes'], 'Invalid --s3-replication');
    await check([...serve, '--s3-volume', 'memory', '--s3-blobs', 'memory'], 'drop --s3-blobs');
    await check([...serve, '--s3-volume-size', '12Q', '--s3-volume', 'memory'], '--s3-volume-size');
    await check(['--serve', 'unix:/tmp/x.sock', '--s3'], 'TCP only');
    await check([...serve, '--serve', '127.0.0.1:0', '--s3'], 'give --serve once');
    await check([...serve, '--s3', '--graphql'], 'without --graphql or --forward');
    await check([...serve, '--s3', '()'], '--serve does not take a query.');
    await check([...serve, '--s3', '--query', '()'], '--serve does not take a query.');
    await check([...serve, '--s3-replica', 'ftp://elsewhere'], '--s3-replica ftp://elsewhere');
    await check(
      [...serve, '--s3-replica', 'ftp://elsewhere'],
      'Only http:// and https:// S3 endpoints',
    );
  });

  it('needs the Rust clink as a sidecar for the LFS volumes', LIMITS, async () => {
    const directory = scratchDirectory();
    const database = join(directory, 's3.links');
    const serve = ['--serve', '127.0.0.1:0'];
    const volume = await fails([...serve, '--s3-volume', join(directory, 'store.lfs')]);
    assert.match(volume, /--s3-volume \S+ needs the Rust clink as a sidecar/);
    assert.match(volume, /--s3-lfs-clink PATH or CLINK_LFS_CLINK\./);
    assert.ok(!existsSync(database));
    const image = `lfs:${join(directory, 'blobs.lfs')}`;
    const blobs = await fails(['--db', database, ...serve, '--s3-blobs', image]);
    assert.ok(blobs.includes(`--s3-blobs ${image} needs the Rust clink`), blobs);
    assert.ok(blobs.includes('CLINK_LFS_CLINK'), blobs);
    // Without an `io`, the keys come from the process environment.
    await assert.rejects(serveVolume(parsed(['--s3-volume', 'memory'])), /--s3 needs --serve/);
  });

  it('refuses --forward, which main relays before it gets here', async () => {
    const directory = scratchDirectory();
    const cli = parsed(['--serve', '127.0.0.1:0', '--s3', '--s3-blobs', 'memory']);
    cli.forward = '127.0.0.1:1';
    const storage = NamedTypesDecorator.open(join(directory, 's3.links'));
    await assert.rejects(serveLinks(cli, storage), /without --graphql or --forward/);
  });

  // Windows has no POSIX signals: Node.js kills the child outright there.
  const signals = {
    ...LIMITS,
    skip: process.platform === 'win32' && 'Windows has no SIGTERM or SIGINT to send',
  };
  it('stops cleanly on SIGTERM and SIGINT as a process', signals, async () => {
    const directory = scratchDirectory();
    const anonymous = { ...process.env };
    delete anonymous.CLINK_S3_ACCESS_KEY;
    delete anonymous.CLINK_S3_SECRET_KEY;
    for (const signal of ['SIGTERM', 'SIGINT']) {
      const child = spawn(
        process.execPath,
        [BIN, '--db', join(directory, 's3.links'), '--serve', '127.0.0.1:0', '--s3'],
        { stdio: ['ignore', 'pipe', 'pipe'], env: anonymous },
      );
      const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
      const [line] = await EventEmitter.once(createInterface({ input: child.stdout }), 'line');
      assert.match(line, /^clink S3 server listening on 127\.0\.0\.1:\d+ \(links \+ files\)$/);
      child.kill(signal);
      assert.equal(await exited, 0);
    }
  });
});
