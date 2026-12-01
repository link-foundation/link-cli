// `clink --serve ADDR --s3`: the S3 REST API over the store (issue #216).
// Port of rust/src/cli_s3.rs.
//
// The store is built of decorators, each optional:
//
// - the catalog of buckets, objects and uploads is links in `--db` (with
//   every links decorator the other options add: transactions, version
//   control...), the bytes are files in a folder (`--s3-blobs dir:PATH`, the
//   default `<db>.objects`) or in RAM (`memory`);
// - `--s3-replica URL` (repeatable) copies every write to other S3 nodes, in
//   the request (`--s3-replication sync[:ACKS]`) or after it (`async`).
//
// The LFS volumes of the Rust clink (`--s3-blobs lfs:IMAGE` and
// `--s3-volume`) are not ported: both are refused with an error that names
// the Rust clink. SIGINT, SIGTERM and SIGHUP stop the server (the
// `termination` feature of the `ctrlc` crate); the store is saved when it
// stops.

import { Endpoint } from './ipc-endpoint.js';
import { rustTrim } from './query-parser.js';
import { DirectoryBlobStore, MemoryBlobStore } from './s3-blob.js';
import { LinksObjectStore } from './s3-catalog.js';
import { S3ClientStore } from './s3-client.js';
import { apiSettings } from './s3-api.js';
import { ASYNC, ReplicatedObjectStore, sync } from './s3-replicated.js';
import { s3Settings, S3Server } from './s3-server.js';
import { Credentials } from './s3-sigv4.js';

const OPTIONS = [
  's3',
  's3-blobs',
  's3-volume',
  's3-volume-size',
  's3-replica',
  's3-replication',
  's3-access-key',
  's3-secret-key',
  's3-region',
  's3-domain',
  's3-max-body',
  's3-min-part-size',
  's3-maintain-every',
];

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const U64_MAX = (1n << 64n) - 1n;

/** The longest `setTimeout` Node.js takes; a longer one fires at once. */
const MAX_TIMER = 2 ** 31 - 1;

/** `sync` without a count: every replica (Rust's `usize::MAX`). */
const EVERY_REPLICA = Number.POSITIVE_INFINITY;

const asciiUpper = (text) => text.replace(/[a-z]/g, (letter) => letter.toUpperCase());
const asciiLower = (text) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Rust's `str::parse::<u64>()` (a leading `+` allowed), as a BigInt; `null` when it fails. */
function parseU64(text) {
  if (!/^\+?[0-9]+$/.test(text)) return null;
  const value = BigInt(text);
  return value <= U64_MAX ? value : null;
}

/** True when `--s3` (or any `--s3-*` option) was given. */
export function requested(cli) {
  return cli.s3.some(([name, value]) => name !== 's3' || value !== 'false');
}

/** True when the whole store would live in an LFS volume, without `--db`. */
export function usesVolume(cli) {
  return requested(cli) && cli.s3.some(([name]) => name === 's3-volume');
}

/** The value of the last `--name`, or `null`. */
function last(cli, name) {
  const found = cli.s3.findLast(([option]) => option === name);
  return found === undefined ? null : found[1];
}

/** `1073741824`, `512M`, `1G`, `2T`: a byte count as a BigInt. */
export function parseSize(option, text) {
  const trimmed = rustTrim(text);
  const at = trimmed.search(/[^0-9]/);
  const digits = at < 0 ? trimmed : trimmed.slice(0, at);
  const unit = at < 0 ? '' : trimmed.slice(at);
  const shifts = { '': 0n, K: 10n, M: 20n, G: 30n, T: 40n };
  const shift =
    shifts[
      asciiUpper(rustTrim(unit))
        .replace(/(IB)*$/, '')
        .replace(/B*$/, '')
    ];
  if (shift === undefined) {
    throw new Error(`Invalid --${option} value '${trimmed}'. Use bytes or a K, M, G or T suffix.`);
  }
  const number = parseU64(digits);
  if (number === null) throw new Error(`Invalid --${option} value '${trimmed}'.`);
  const size = number << shift;
  if (size > U64_MAX) throw new Error(`--${option} value '${trimmed}' is too large.`);
  return size;
}

/** `sync` (every replica), `sync:N` (N replicas) or `async`. */
export function parseReplication(text) {
  const lowered = asciiLower(rustTrim(text));
  const colon = lowered.indexOf(':');
  if (colon < 0 && lowered === 'async') return ASYNC;
  if (colon < 0 && lowered === 'sync') return sync(EVERY_REPLICA);
  if (colon >= 0 && lowered.slice(0, colon) === 'sync') {
    const text = lowered.slice(colon + 1);
    const acks = parseU64(text);
    if (acks === null) throw new Error(`Invalid --s3-replication acknowledgements '${text}'.`);
    return sync(Number(acks));
  }
  throw new Error(`Invalid --s3-replication value '${lowered}'. Use 'sync', 'sync:N' or 'async'.`);
}

/** The `--s3*` options, checked; the credentials fall back to `CLINK_S3_ACCESS_KEY` and `CLINK_S3_SECRET_KEY` of `env`. */
export function parseOptions(cli, env = process.env) {
  const unknown = cli.s3.find(([name]) => !OPTIONS.includes(name));
  if (unknown !== undefined) throw new Error(`unknown option '--${unknown[0]}'`);
  const access = last(cli, 's3-access-key') ?? env.CLINK_S3_ACCESS_KEY ?? null;
  const secret = last(cli, 's3-secret-key') ?? env.CLINK_S3_SECRET_KEY ?? null;
  let credentials = null;
  if (access !== null && secret !== null && access !== '') {
    credentials = new Credentials(access, secret);
  } else if (access !== null || secret !== null) {
    throw new Error('--s3-access-key and --s3-secret-key go together.');
  }
  const settings = s3Settings({
    credentials: credentials === null ? [] : [credentials],
    api: apiSettings({
      region: last(cli, 's3-region') ?? 'us-east-1',
      domain: last(cli, 's3-domain'),
    }),
  });
  const maxBody = last(cli, 's3-max-body');
  if (maxBody !== null) settings.maxBody = Number(parseSize('s3-max-body', maxBody));
  const maintainEvery = last(cli, 's3-maintain-every');
  if (maintainEvery !== null) {
    const millis = parseU64(rustTrim(maintainEvery).replace(/(ms)*$/, ''));
    if (millis === null) {
      throw new Error(`Invalid --s3-maintain-every value '${maintainEvery}' (milliseconds).`);
    }
    settings.maintainEvery = Math.min(Math.max(Number(millis), 1), MAX_TIMER);
  }
  const volumeSize = last(cli, 's3-volume-size');
  const replication = last(cli, 's3-replication');
  const minPartSize = last(cli, 's3-min-part-size');
  const options = {
    volume: last(cli, 's3-volume'),
    volumeSize: volumeSize === null ? 1n << 30n : parseSize('s3-volume-size', volumeSize),
    blobs: last(cli, 's3-blobs'),
    replicas: cli.s3.filter(([name]) => name === 's3-replica').map(([, url]) => url),
    replication: replication === null ? sync(EVERY_REPLICA) : parseReplication(replication),
    credentials,
    settings,
    minPartSize: minPartSize === null ? null : Number(parseSize('s3-min-part-size', minPartSize)),
  };
  if (options.volume !== null && options.blobs !== null) {
    throw new Error('--s3-volume keeps the bytes in the volume; drop --s3-blobs.');
  }
  return options;
}

/** The address `--serve` gives, which must be TCP. */
function address(cli) {
  if (cli.serve.length === 0) throw new Error('--s3 needs --serve <ADDR> to listen on.');
  if (cli.serve.length > 1 || cli.graphql || cli.forward != null) {
    throw new Error(
      '--s3 serves HTTP on one TCP address; give --serve once, without --graphql or --forward.',
    );
  }
  if (cli.query != null || cli.queryArg != null) {
    throw new Error('--serve does not take a query.');
  }
  const endpoint = Endpoint.parse(cli.serve[0]);
  if (endpoint.kind !== 'tcp') {
    throw new Error(`--s3 serves HTTP over TCP only, not over \`${endpoint.kind}:\`.`);
  }
  return endpoint.address;
}

/** The S3 client of each `--s3-replica`. */
function replicaClients(options) {
  return options.replicas.map((url) => {
    try {
      return new S3ClientStore(url, options.credentials, options.settings.api.region);
    } catch (error) {
      throw new Error(`--s3-replica ${url}`, { cause: error });
    }
  });
}

/**
 * Wraps `primary` in replication when `--s3-replica` is given and serves it
 * until a stop signal. `io.stdout` takes the banner, `io.stderr` the
 * warning, `io.signals` (the process) the stop signals; `io.lookup` stands
 * for `dns.lookup`.
 */
async function serve(cli, options, primary, mode, io) {
  const listenOn = address(cli);
  const replicas = replicaClients(options);
  const server = await S3Server.bind(listenOn, { lookup: io.lookup });
  const signals = io.signals ?? process;
  const stop = () => server.shutdown();
  for (const signal of SIGNALS) signals.on(signal, stop);
  try {
    const { settings } = options;
    if (settings.credentials.length === 0) {
      (io.stderr ?? process.stderr).write(
        'warning: --s3 without --s3-access-key: every request is anonymous and allowed.\n',
      );
    }
    const count = replicas.length === 0 ? '' : `, ${replicas.length} replica(s)`;
    (io.stdout ?? process.stdout).write(
      `clink S3 server listening on ${server.localAddr()} (${mode}${count})\n`,
    );
    if (replicas.length === 0) {
      await server.serve(primary, settings);
      return;
    }
    const replicated = new ReplicatedObjectStore(primary, replicas, options.replication);
    await server.serve(replicated, settings);
    // A last catch-up for asynchronous replicas; what fails stays missing
    // until `reconcile` on the next start.
    await Promise.allSettled([replicated.maintain()]);
  } finally {
    for (const signal of SIGNALS) signals.off(signal, stop);
  }
}

/**
 * Reads `--s3-blobs`: `KIND:PLACE`, `memory` (or `ram`), or a bare folder
 * path, which may start with a Windows drive letter (`C:\data`).
 */
export function blobsKind(blobs) {
  const colon = blobs.indexOf(':');
  if (colon === 1 && /^[A-Za-z]$/.test(blobs[0])) return ['dir', blobs];
  if (colon >= 0) return [blobs.slice(0, colon), blobs.slice(colon + 1)];
  if (blobs === 'memory' || blobs === 'ram') return ['memory', ''];
  return ['dir', blobs];
}

/** Where `--s3-blobs` keeps the bytes: `[kind, place, value]`. */
function blobsOf(cli, options) {
  const blobs = options.blobs ?? `dir:${cli.db}.objects`;
  return [...blobsKind(blobs), blobs];
}

/**
 * Serves the catalog in the links store `storage` (with its decorators), the
 * bytes where `--s3-blobs` says, and saves the store once stopped.
 */
export async function serveLinks(cli, storage, io = {}) {
  const options = parseOptions(cli, io.env ?? process.env);
  const [kind, place, blobs] = blobsOf(cli, options);
  let store;
  let mode;
  if (kind === 'memory' || kind === 'ram') {
    store = new LinksObjectStore(storage, new MemoryBlobStore());
    mode = 'links + RAM';
  } else if (kind === 'dir') {
    store = new LinksObjectStore(storage, DirectoryBlobStore.open(place));
    mode = 'links + files';
  } else if (kind === 'lfs') {
    throw new Error(
      `--s3-blobs ${blobs} needs the Rust clink built with the \`lfs\` feature; the JavaScript clink keeps bytes in 'dir:PATH' or 'memory'.`,
    );
  } else {
    throw new Error(
      `Invalid --s3-blobs value '${blobs}'. Use 'dir:PATH', 'memory' or 'lfs:IMAGE'.`,
    );
  }
  if (options.minPartSize !== null) store.withMinPartSize(options.minPartSize);
  await serve(cli, options, store, mode, io);
  storage.save();
}

/** `--s3-volume`: the options are checked, then refused, as a Rust clink without `lfs` does. */
export function serveVolume(cli, io) {
  parseOptions(cli, io.env ?? process.env);
  throw new Error(
    '--s3-volume needs the Rust clink built with the `lfs` feature; the JavaScript clink keeps the catalog in --db.',
  );
}
