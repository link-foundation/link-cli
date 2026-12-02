// `clink --serve ADDR --s3`: the S3 REST API over the store (issue #216).
// Port of rust/src/cli_s3.rs.
//
// The store is built of decorators (features-spec.md, the stack):
//
// - `FeatureObjectStore`: versioning, tags, bucket configurations and the
//   lifecycle (`--s3-lifecycle-every`, `--s3-lifecycle-day`);
// - `MultiPrimaryObjectStore` with `--s3-peer URL` (repeatable):
//   active-active replication, last writer wins;
// - `ReplicatedObjectStore` with `--s3-replica URL` (repeatable): every
//   write copied to other S3 nodes, in the request (`--s3-replication
//   sync[:ACKS]`) or after it (`async`);
// - the catalog of buckets, objects and uploads as links in `--db` (with
//   every links decorator the other options add), the bytes in a folder
//   (`--s3-blobs dir:PATH`, the default `<db>.objects`), in RAM (`memory`),
//   in an LFS image (`lfs:IMAGE`) or Reed-Solomon coded over the
//   `--s3-shard` stores of `--s3-erasure K+M`.
//
// Until links-fs has JavaScript bindings, the LFS images (`--s3-volume`,
// `lfs:` blobs and shards) are served by the Rust clink as a sidecar
// (s3-sidecar.js), stopped with the server. `--s3-tls-cert` and
// `--s3-tls-key` serve HTTPS. SIGINT, SIGTERM and SIGHUP stop the server
// (the `termination` feature of the `ctrlc` crate); the store is saved when
// it stops.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Endpoint } from './ipc-endpoint.js';
import { rustTrim } from './query-parser.js';
import { DirectoryBlobStore, MemoryBlobStore } from './s3-blob.js';
import { LinksObjectStore } from './s3-catalog.js';
import { S3ClientStore } from './s3-client.js';
import { apiSettings } from './s3-api.js';
import { ErasureBlobStore } from './s3-erasure.js';
import { FeatureObjectStore } from './s3-feature.js';
import { MultiPrimaryObjectStore } from './s3-multi-primary.js';
import { ObjectStoreBlobStore } from './s3-object-blob.js';
import { ASYNC, ReplicatedObjectStore, sync } from './s3-replicated.js';
import { s3Settings, S3Server } from './s3-server.js';
import { lfsClink, Sidecar } from './s3-sidecar.js';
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
  's3-lifecycle-every',
  's3-lifecycle-day',
  's3-peer',
  's3-node-id',
  's3-tombstone-ttl',
  's3-reconcile-every',
  's3-erasure',
  's3-shard',
  's3-scrub-every',
  's3-tls-cert',
  's3-tls-key',
  's3-tls-ca',
  's3-lfs-clink',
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

/** `--name MS` (milliseconds, an `ms` suffix allowed) as a number, `fallback` when not given. */
function millis(cli, name, fallback) {
  const text = last(cli, name);
  if (text === null) return fallback;
  const value = parseU64(rustTrim(text).replace(/(ms)*$/, ''));
  if (value === null) throw new Error(`Invalid --${name} value '${text}' (milliseconds).`);
  return Number(value);
}

/** `K+M` of `--s3-erasure`, checked against the `shards` count: `[K, M]`. */
export function parseErasure(text, shards) {
  const match = /^([0-9]+)\+([0-9]+)$/.exec(rustTrim(text));
  if (match === null) throw new Error(`Invalid --s3-erasure value '${text}'. Use K+M, as 4+2.`);
  const [k, m] = [Number(match[1]), Number(match[2])];
  if (!(k >= 1 && k + m <= 255)) throw new Error('--s3-erasure K+M needs 1 <= K and K+M <= 255.');
  if (shards !== k + m) {
    throw new Error(`--s3-erasure ${k}+${m} needs ${k + m} --s3-shard, not ${shards}.`);
  }
  return [k, m];
}

/** The credentials of `--s3-access-key` and `--s3-secret-key` (or `env`), `null` for none. */
function credentialsOf(cli, env) {
  const access = last(cli, 's3-access-key') ?? env.CLINK_S3_ACCESS_KEY ?? null;
  const secret = last(cli, 's3-secret-key') ?? env.CLINK_S3_SECRET_KEY ?? null;
  if (access !== null && secret !== null && access !== '') return new Credentials(access, secret);
  if (access !== null || secret !== null) {
    throw new Error('--s3-access-key and --s3-secret-key go together.');
  }
  return null;
}

/** The contents of the PEM file `path` of `--name`. */
function pem(name, path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`--${name} ${path}`, { cause: error });
  }
}

/** `--s3-tls-cert` and `--s3-tls-key` (`{ cert, key }` or `null`), and `--s3-tls-ca` (or `null`). */
function tlsOf(cli) {
  const cert = last(cli, 's3-tls-cert');
  const key = last(cli, 's3-tls-key');
  if ((cert === null) !== (key === null)) {
    throw new Error('--s3-tls-cert and --s3-tls-key go together.');
  }
  const ca = last(cli, 's3-tls-ca');
  return {
    tls: cert === null ? null : { cert: pem('s3-tls-cert', cert), key: pem('s3-tls-key', key) },
    ca: ca === null ? null : pem('s3-tls-ca', ca),
  };
}

const all = (cli, name) => cli.s3.filter(([option]) => option === name).map(([, value]) => value);

/** The `--s3*` options, checked; the credentials fall back to `CLINK_S3_ACCESS_KEY` and `CLINK_S3_SECRET_KEY` of `env`. */
export function parseOptions(cli, env = process.env) {
  const unknown = cli.s3.find(([name]) => !OPTIONS.includes(name));
  if (unknown !== undefined) throw new Error(`unknown option '--${unknown[0]}'`);
  const credentials = credentialsOf(cli, env);
  const settings = s3Settings({
    credentials: credentials === null ? [] : [credentials],
    api: apiSettings({
      region: last(cli, 's3-region') ?? 'us-east-1',
      domain: last(cli, 's3-domain'),
    }),
  });
  const maxBody = last(cli, 's3-max-body');
  if (maxBody !== null) settings.maxBody = Number(parseSize('s3-max-body', maxBody));
  const maintainEvery = millis(cli, 's3-maintain-every', settings.maintainEvery);
  settings.maintainEvery = Math.min(Math.max(maintainEvery, 1), MAX_TIMER);
  const volumeSize = last(cli, 's3-volume-size');
  const replication = last(cli, 's3-replication');
  const minPartSize = last(cli, 's3-min-part-size');
  const erasure = last(cli, 's3-erasure');
  const shards = all(cli, 's3-shard');
  const nodeId = last(cli, 's3-node-id') ?? randomBytes(8).toString('hex');
  if (nodeId === '') throw new Error('--s3-node-id needs a non-empty id.');
  const options = {
    volume: last(cli, 's3-volume'),
    volumeSize: volumeSize === null ? 1n << 30n : parseSize('s3-volume-size', volumeSize),
    blobs: last(cli, 's3-blobs'),
    replicas: all(cli, 's3-replica'),
    replication: replication === null ? sync(EVERY_REPLICA) : parseReplication(replication),
    credentials,
    settings,
    minPartSize: minPartSize === null ? null : Number(parseSize('s3-min-part-size', minPartSize)),
    lifecycleEvery: millis(cli, 's3-lifecycle-every', 3600000),
    lifecycleDay: millis(cli, 's3-lifecycle-day', 86400000),
    peers: all(cli, 's3-peer'),
    nodeId,
    tombstoneTtl: millis(cli, 's3-tombstone-ttl', 604800000),
    reconcileEvery: millis(cli, 's3-reconcile-every', 60000),
    erasure: erasure === null ? null : parseErasure(erasure, shards.length),
    shards,
    scrubEvery: millis(cli, 's3-scrub-every', 3600000),
    ...tlsOf(cli),
    lfsClink: last(cli, 's3-lfs-clink'),
  };
  if (options.volume !== null && options.blobs !== null) {
    throw new Error('--s3-volume keeps the bytes in the volume; drop --s3-blobs.');
  }
  if (options.erasure === null && shards.length > 0) {
    throw new Error('--s3-shard needs --s3-erasure K+M.');
  }
  if (options.erasure !== null && options.volume !== null) {
    throw new Error('--s3-volume keeps the bytes in the volume; drop --s3-erasure.');
  }
  if (options.erasure !== null && options.blobs !== null) {
    throw new Error('--s3-erasure keeps the bytes in its --s3-shard stores; drop --s3-blobs.');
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

/** A client of the S3 endpoint `url` that `what` (an option and its value) names, as every client a server makes. */
function client(options, what, url) {
  try {
    return new S3ClientStore(url, options.credentials, options.settings.api.region, {
      ca: options.ca,
      replicated: true,
    });
  } catch (error) {
    throw new Error(what, { cause: error });
  }
}

/** `io.stderr` line by line, each a warning. */
const logOf = (io) => (text) => io.stderr.write(`warning: ${text}\n`);

/** `io` with the process's standard error and environment where it gives none. */
const withDefaults = (io) => ({ stderr: process.stderr, env: process.env, ...io });

/**
 * The served stack over `backend`: the features, then `--s3-peer`, then
 * `--s3-replica`; `[top, peers, replicas]`.
 */
function stackOf(options, backend, io) {
  const log = logOf(io);
  const peers = options.peers.map((url) => client(options, `--s3-peer ${url}`, url));
  const replicas = options.replicas.map((url) => client(options, `--s3-replica ${url}`, url));
  let store = backend;
  if (replicas.length > 0) {
    store = new ReplicatedObjectStore(store, replicas, options.replication, { log });
  }
  if (peers.length > 0) {
    store = new MultiPrimaryObjectStore(store, peers, options.replication, {
      nodeId: options.nodeId,
      tombstoneTtl: options.tombstoneTtl,
      reconcileEvery: options.reconcileEvery,
      log,
    });
  }
  const top = new FeatureObjectStore(store, {
    lifecycleEvery: options.lifecycleEvery,
    lifecycleDay: options.lifecycleDay,
    log,
  });
  return [top, peers.length, replicas.length];
}

const counted = (count, what) => (count === 0 ? '' : `, ${count} ${what}(s)`);

/**
 * Serves `backend` under the decorators the options ask for until a stop
 * signal. `io.stdout` takes the banner, `io.stderr` the warnings,
 * `io.signals` (the process) the stop signals; `io.lookup` stands for
 * `dns.lookup`.
 */
async function serve(listenOn, options, backend, mode, io) {
  const [store, peers, replicas] = stackOf(options, backend, io);
  const server = await S3Server.bind(listenOn, { lookup: io.lookup, tls: options.tls });
  const signals = io.signals ?? process;
  const stop = () => server.shutdown();
  for (const signal of SIGNALS) signals.on(signal, stop);
  try {
    const { settings } = options;
    if (settings.credentials.length === 0) {
      io.stderr.write(
        'warning: --s3 without --s3-access-key: every request is anonymous and allowed.\n',
      );
    }
    const tls = options.tls === null ? '' : ', tls';
    const details = `${mode}${counted(replicas, 'replica')}${counted(peers, 'peer')}${tls}`;
    (io.stdout ?? process.stdout).write(
      `clink S3 server listening on ${server.localAddr()} (${details})\n`,
    );
    await server.serve(store, settings);
    // A last catch-up for asynchronous replicas and peers; what fails stays
    // missing until the anti-entropy pass on the next start.
    if (peers + replicas > 0) await Promise.allSettled([store.maintain()]);
  } finally {
    for (const signal of SIGNALS) signals.off(signal, stop);
  }
}

/**
 * Reads `--s3-blobs` and `--s3-shard`: `KIND:PLACE`, `memory` (or `ram`), or
 * a bare folder path, which may start with a Windows drive letter
 * (`C:\data`).
 */
export function blobsKind(blobs) {
  const colon = blobs.indexOf(':');
  if (colon === 1 && /^[A-Za-z]$/.test(blobs[0])) return ['dir', blobs];
  if (colon >= 0) return [blobs.slice(0, colon), blobs.slice(colon + 1)];
  if (blobs === 'memory' || blobs === 'ram') return ['memory', ''];
  return ['dir', blobs];
}

/** The LFS sidecars a server starts, stopped together. */
class Sidecars {
  #options;
  #io;
  #running = [];

  constructor(options, io) {
    this.#options = options;
    this.#io = io;
  }

  /** Starts a sidecar serving `volume` for `what` (an option and its value). */
  async start(what, volume) {
    const clink = lfsClink(this.#options.lfsClink, this.#io.env, what);
    const sidecar = await Sidecar.start(clink, volume, {
      spawn: this.#io.spawn,
      stderr: this.#io.stderr,
    });
    this.#running.push(sidecar);
    return sidecar;
  }

  /** A blob store in the bucket `blobs` of the LFS image `image`, for `what`. */
  async blobs(what, image) {
    const sidecar = await this.start(what, { image, size: this.#options.volumeSize });
    return new ObjectStoreBlobStore(sidecar.client(), 'blobs');
  }

  async stop() {
    await Promise.all(this.#running.map((sidecar) => sidecar.stop()));
  }
}

/** The blob store of the `--s3-shard` `spec`. */
async function shardOf(spec, options, sidecars) {
  const [kind, place] = blobsKind(spec);
  if (kind === 'dir') return DirectoryBlobStore.open(place);
  if (kind === 'memory' || kind === 'ram') return new MemoryBlobStore();
  if (kind === 'lfs') return sidecars.blobs(`--s3-shard ${spec}`, place);
  const slash = place.lastIndexOf('/');
  if (kind === 's3' && slash > 0 && slash < place.length - 1) {
    const store = client(options, `--s3-shard ${spec}`, place.slice(0, slash));
    return new ObjectStoreBlobStore(store, place.slice(slash + 1));
  }
  throw new Error(
    `Invalid --s3-shard value '${spec}'. Use 'dir:PATH', 'memory', 'lfs:IMAGE' or 's3:URL/BUCKET'.`,
  );
}

/** Where the bytes go: `[blobStore, mode]`. */
async function blobsOf(cli, options, sidecars, io) {
  if (options.erasure !== null) {
    const [k, m] = options.erasure;
    const children = [];
    for (const spec of options.shards) children.push(await shardOf(spec, options, sidecars));
    const store = new ErasureBlobStore(k, m, children, { log: logOf(io) });
    return [store.withScrubEvery(options.scrubEvery), `links + erasure ${k}+${m}`];
  }
  const blobs = options.blobs ?? `dir:${cli.db}.objects`;
  const [kind, place] = blobsKind(blobs);
  if (kind === 'memory' || kind === 'ram') return [new MemoryBlobStore(), 'links + RAM'];
  if (kind === 'dir') return [DirectoryBlobStore.open(place), 'links + files'];
  if (kind === 'lfs') {
    return [await sidecars.blobs(`--s3-blobs ${blobs}`, place), 'links + LFS volume'];
  }
  throw new Error(`Invalid --s3-blobs value '${blobs}'. Use 'dir:PATH', 'memory' or 'lfs:IMAGE'.`);
}

/**
 * Serves the catalog in the links store `storage` (with its decorators), the
 * bytes where `--s3-blobs` or `--s3-erasure` say, and saves the store once
 * stopped.
 */
export async function serveLinks(cli, storage, given = {}) {
  const io = withDefaults(given);
  const options = parseOptions(cli, io.env);
  const listenOn = address(cli);
  const sidecars = new Sidecars(options, io);
  try {
    const [blobs, mode] = await blobsOf(cli, options, sidecars, io);
    const store = new LinksObjectStore(storage, blobs);
    if (options.minPartSize !== null) store.withMinPartSize(options.minPartSize);
    await serve(listenOn, options, store, mode, io);
  } finally {
    await sidecars.stop();
  }
  storage.save();
}

/**
 * `--s3-volume IMAGE` (`memory` for a volume in RAM): the whole store in an
 * LFS image, served by the Rust clink as a sidecar.
 */
export async function serveVolume(cli, given = {}) {
  const io = withDefaults(given);
  const options = parseOptions(cli, io.env);
  const listenOn = address(cli);
  const image = options.volume;
  const sidecars = new Sidecars(options, io);
  try {
    const sidecar = await sidecars.start(`--s3-volume ${image}`, {
      image,
      size: options.volumeSize,
      minPartSize: options.minPartSize,
    });
    const mode = image === 'memory' || image === 'ram' ? 'LFS volume in RAM' : 'LFS volume';
    await serve(listenOn, options, sidecar.client(), mode, io);
  } finally {
    await sidecars.stop();
  }
}
