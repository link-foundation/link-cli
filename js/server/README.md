# @link-foundation/link-cli-server

The Rust `clink` in pure JavaScript: the same command line, the same output,
errors and exit codes, and the same files on disk, as an executable, as an
embedded store and as a server. It has no WebAssembly and no native code, and
it runs on Node.js 20 and later, Bun and Deno, on Linux, macOS and Windows.

The client library, [`@link-foundation/link-cli-client`](../client/README.md),
talks to a `clink` server. This package **is** a `clink`: it opens a store in
your process, or serves one to clients over TCP, IPC, GraphQL or the S3 API.

| Use | Entry point |
| --- | --- |
| Command line | `clink` (`bin/clink.js`), or `main(args, io)` in-process |
| Embedded store | `NamedTypesDecorator.open(path)` and `QueryProcessor` |
| File-backed doublets store, as Rust's `storage::DoubletsStorage` | `DoubletsStorage.open(path)` under `TransactionsDecorator` |
| Transactions, version control, triggers, permissions | the decorators of `src/index.js` |
| Protocol server and client | `LinksServer`, `LinksClient`, `Endpoint` |
| GraphQL endpoint for Deep | `GraphqlServer`, or `clink --serve ADDR --graphql` |
| S3-compatible object storage | `S3Server` over `LinksObjectStore`, or `clink --serve ADDR --s3` |

Use the CLI's [versioned migrations](../../docs/MIGRATIONS.md) to deploy and
roll back changes to a local links network.

## Install

```bash
npm install @link-foundation/link-cli-server
npx clink --help
```

From a checkout of this repository: `cd js/server && npm ci`, then
`node bin/clink.js --help`.

## Command line

Every option of the Rust `clink` (`clink --help` prints the same text):

```bash
clink --db family.links '() ((child: father mother))' --auto-create-missing-references --changes --after
clink --db family.links --structure 3
clink --db family.links --transactions '((child: father mother)) ()' --changes
clink --db family.links --vc --tag v1 --list-tags
clink --db family.links --serve 127.0.0.1:7878            # the clink protocol over TCP
clink --serve unix:/tmp/links.sock --forward 127.0.0.1:7878 # a relay
clink --connect 127.0.0.1:7878 '() ((1 1))'                 # a protocol client
clink --db family.links --serve 127.0.0.1:8080 --graphql    # GraphQL for Deep
clink --db objects.links --serve 127.0.0.1:9000 --s3 --s3-access-key k --s3-secret-key s # S3
clink --db family.links --lock pid --lock-timeout 5000 --in batch.lino # store locking
clink --db family.links --lock-status                       # who holds the store
```

LiNo text imports have a default nesting limit of 64 levels. Set a limit from
1 to 128 with `--in-max-depth <N>` or pass `{ maxDepth }` to the library's
`importLinoText` and `importLinoFile` functions.

Like the Rust `clink`, each run locks its store for the whole
read-modify-write (`src/store-lock.js`), so concurrent runs keep every write;
see [Concurrent invocations](../../README.md#concurrent-invocations).

Like the Rust `clink`, it reads `.lenv` and then `.env` from the current
directory before it parses the command line, and never overwrites a variable
that is already set (`src/env-files.js`).

## Embedded store

A store is two files, `family.links` and its names `family.names.links`,
in the format of the Rust `doublets` unit store, so the Rust `clink` and this
package can open each other's stores:

```js
import { NamedTypesDecorator, QueryProcessor } from '@link-foundation/link-cli-server';

const store = NamedTypesDecorator.open('family.links');
const processor = new QueryProcessor().withAutoCreateMissingReferences(true);
const changes = processor.processQuery(store, '() ((child: father mother))');
for (const [before, after] of changes) store.printChangeLino(before, after, process.stdout);
store.printAllLino(process.stdout); // (father: father father) (mother: ...) (child: father mother)
console.log(store.getByName('child'), store.getName(3)); // 3 child
store.save();
```

`LinkStorage.openExclusive`, `openShared` and `tryOpenExclusive`, and
`FileTransitionLog.openExclusive`, hold the advisory `<db>.lock` sidecar lock
of the Rust `clink` (`FileLock`), so a JavaScript and a Rust process that
share a store exclude each other.

### Transactions

`TransactionsDecorator` logs every write to a transitions journal and runs
crash recovery when it opens: a transaction that never committed is rolled
back. The journal can be a links store, as below, or an append-only
`FileTransitionLog`, which `clink --transactions` keeps in
`<db>.transitions.log` and which `sized`/`chunked` retention compacts so
it stays bounded on disk.

```js
import { NamedTypesDecorator, TransactionsDecorator } from '@link-foundation/link-cli-server';

const open = () =>
  new TransactionsDecorator(
    NamedTypesDecorator.open('db.links'),
    NamedTypesDecorator.open(TransactionsDecorator.makeTransitionsDatabaseFilename('db.links')),
  );
const store = open();
store.beginTransaction();
store.create(1, 1);
store.commit();
store.beginTransaction();
store.create(2, 2);
store.rollback();
store.save();
console.log(open().all().map((link) => [link.index, link.source, link.target])); // [[1, 1, 1]]
```

### File-backed doublets storage

`DoubletsStorage` is the port of Rust's `storage::DoubletsStorage` over a
file-mapped `doublets::unit::Store` (`src/unit-store*.js`): the database file
it writes is byte for byte the one Rust writes for the same operations, links
are changed **in place** (the file only grows and is never renamed, so a Rust
or JavaScript process holding it keeps a valid view), and each write reaches
the file before it returns, so committed links survive a process crash
without a `save`; `flush()` adds the `fsync` that a machine crash needs.
`TransactionsDecorator` writes through it directly, as Rust's
`GenericTransactionsDecorator` does:

```js
import {
  CommitMode,
  DoubletsStorage,
  FileTransitionLog,
  INFINITE_RETENTION,
  TransactionsDecorator,
} from '@link-foundation/link-cli-server';

const store = DoubletsStorage.openExclusive('db.links'); // holds db.links.lock until close()
const transactions = new TransactionsDecorator(
  store,
  FileTransitionLog.open('db.transitions.log'),
  INFINITE_RETENTION,
  CommitMode.Sync,
);
transactions.beginTransaction();
const point = transactions.create(0, 0);
transactions.update(point, point, point);
transactions.commit();
console.log(store.allLinks().map((link) => [link.index, link.source, link.target])); // [[1, 1, 1]]
transactions.logStore().close();
store.close();
```

`openShared`, `openExclusive` and `tryOpenExclusive` take the `<db>.lock`
sidecar lock of the Rust storage, `open(path, { addressType: AddressType.U32 })`
opens a `u32`-addressed store, `DoubletsStorage.wrap(store)` adopts a
`UnitStore` the caller owns, `withAutomaticUniquenessAndUsagesResolution()`
adds the resolution decorators of the Rust storage, and `hasExternalChanges()`
with `reload()` (or `storageRevision(path)` and `sameRevision`) tells whether
the file changed since this storage last flushed or reloaded it, that is
whether another holder published a write (`flush` publishes this storage's
own writes).
[`examples/embedded-store/embedded-store.mjs`](../../examples/embedded-store/embedded-store.mjs)
is the JavaScript twin of the Rust embedded-store example and writes the same
database file.

`VersionControlDecorator` adds branches, tags and checkout on top of it,
`PersistentTransformationDecorator` the `--always`/`--once` triggers,
`PermissionsDecorator` the permission policies and tokens, and
`TripletsOverDoublets` triplets.

## Serving

A server started with `--transactions` commits a compound LiNo mutation
once before publishing its changes. Failed requests suppress notifications.
See [sharing and recovery](../../docs/RESILIENCE.md)
for lock compatibility and journal diagnostics.

```js
import {
  LinksClient,
  LinksServer,
  NamedTypesDecorator,
  TextLinoProtocol,
} from '@link-foundation/link-cli-server';

const store = NamedTypesDecorator.open('db.links');
const server = await LinksServer.listen('tcp:127.0.0.1:0');
const stop = server.shutdownHandle();
const serving = server.serve(store);

const client = await LinksClient.connect(server.endpoint(), new TextLinoProtocol());
console.log(await client.queryText('() ((1 1))')); // () ((1: 1 1))
client.stream().shutdown();

stop.shutdown();
await serving;
store.save();
```

The endpoints are those of the Rust `clink --serve` (see
[the client's IPC table](../client/README.md#ipc-endpoints)):

| Kind | Listen | Connect |
| --- | --- | --- |
| `tcp`, `udp`, `pipe`, `mmap`, `file` | everywhere | everywhere |
| `unix`, `fifo`, `signal` | Linux, macOS | Linux, macOS |
| `shm` | Linux | Linux |
| `stdio` | everywhere | no |
| `exec` | no | everywhere |
| `mq`, `sysvmq`, `mailslot`, `copydata`, `alpc` | no | no |

`register(kind, connect, listen)` of `src/ipc.js` adds a kind of your own.
`pipe:` is a Windows named pipe on Windows and a FIFO elsewhere, as in Rust.

## Object storage

`clink --db DB --serve ADDR --s3` serves the store as an S3-compatible
endpoint, as the Rust `clink` does: buckets, objects, multipart uploads and
their metadata are links in `DB`, and the bytes are files in `DB.objects`
(`--s3-blobs dir:PATH` picks another folder, `--s3-blobs memory` keeps them in
RAM, `--s3-erasure K+M` with `--s3-shard` splits them into Reed-Solomon
shards). Versioning, object and bucket tags, bucket policies, CORS, lifecycle
rules and canned ACLs behave as in the Rust and C# `clink`. It speaks Signature Version 4 and 2, `aws-chunked` bodies and the
`x-amz-checksum-*` checksums, so the AWS CLI and `boto3` work against it:

```bash
clink --db objects.links --serve 127.0.0.1:9000 --s3 --s3-access-key k --s3-secret-key s &
AWS_ACCESS_KEY_ID=k AWS_SECRET_ACCESS_KEY=s aws --endpoint-url http://127.0.0.1:9000 s3 sync ./site s3://site
```

Without `--s3-access-key` (or `CLINK_S3_ACCESS_KEY` and `CLINK_S3_SECRET_KEY`)
every request is anonymous and allowed, and `clink` warns about it; with keys
an unsigned request gets `403 AccessDenied`. `--s3-replica URL` (repeatable)
copies every write to other S3 endpoints, within the request
(`--s3-replication sync`, or `sync:N` for N acknowledgements) or after it
(`async`); `--s3-peer URL` (repeatable) makes the nodes active-active, each
accepting writes, and `--s3-tls-cert` with `--s3-tls-key` serves HTTPS. The
LFS modes (`--s3-volume`, `--s3-blobs lfs:IMAGE`) run in the Rust `clink`,
which this `clink` starts as a sidecar from `--s3-lfs-clink PATH` or
`CLINK_LFS_CLINK`, until links-fs has JavaScript bindings
([lfs#5](https://github.com/link-foundation/lfs/issues/5)). SIGINT and
SIGTERM stop the server and save the store. In code,
`(await S3Server.bind(address)).serve(store, s3Settings())` serves a
`LinksObjectStore`, an `S3ClientStore` or a `ReplicatedObjectStore`.

## Differences from the Rust `clink`

- `clink --version` prints the version of this package.
- No POSIX message queue (`mq`) or System V queue (`sysvmq`) endpoints, and
  none of the Windows-only kinds: Node.js, Bun and Deno have no API for
  them.
- `FileLock` needs a runtime with a foreign function interface: Deno, Bun,
  or Node.js 26 and later (`node:ffi`). On an older Node.js, taking a lock
  fails with a `LockError` that says so, and never pretends to hold it.
  There `clink` takes the `--lock pid` lock by default (`--trace` says so)
  and an explicit `--lock flock` fails, so every other process on the store
  must use `--lock pid` too.
- LFS volumes for object storage are served by the Rust `clink` as a sidecar
  (see [Object storage](#object-storage)); without one, `--s3-volume` and
  `--s3-blobs lfs:IMAGE` fail with an error that says so.
  `--s3-maintain-every` is capped at 2^31 - 1 ms, the longest timer Node.js
  keeps.
- I/O error texts use the POSIX wording of the Rust standard library on
  every platform.
- A JavaScript number is exact only up to 2^53 - 1, so a `u64` address of
  `DoubletsStorage` is limited to `Number.MAX_SAFE_INTEGER`: a larger value in
  a database file fails with `AddressOverflowError` instead of being rounded.

## Debugging

- `clink --trace` prints every step of the store, the transactions layer
  and each transport event of `--serve`, `--connect` and `--forward`.
- `CLINK_IPC_TRACE=1` turns the transport trace on without `--trace`.
- `CLINK_DIFFERENTIAL_DEBUG=1` makes the differential tests print each
  invocation and both outputs.

## Development

```bash
npm ci
npm test                     # unit tests (Node.js)
npm run test:coverage        # with 100 % line, branch and function coverage
bun test --timeout 60000 test/
deno test --allow-all --no-check test/
CLINK_RUST=../../rust/target/release/clink \
  CLINK_RUST_UNIT_STORE=../../rust/target/release/examples/unit_store_trace \
  npm run test:differential
```

The differential tests run each invocation through the Rust `clink` and
through `bin/clink.js`, each in its own sandbox, and compare standard output,
standard error, the exit status and every file written, and replay the
unit-store scenarios of `test/fixtures/unit-store-scenarios.json` (and random
ones) through the Rust `DoubletsStorage` driver
([`rust/examples/unit_store_trace.rs`](../../rust/examples/unit_store_trace.rs))
and through `DoubletsStorage`, comparing every printed result and the bytes of
the database file. Build the driver with
`cargo build --release --manifest-path ../../rust/Cargo.toml --example unit_store_trace`.
`node test/conformance/run.mjs` in `js/client`, with
`CLINK_JS=js/server/bin/clink.js`, runs the client's conformance scenarios
against this package's `clink --serve`. CI runs all of them in
[`js-server.yml`](../../.github/workflows/js-server.yml), and the unit tests
also on Linux, macOS and Windows with Node.js 20, 22 and 26.

Every feature's `javascript` cell in
[`parity/features.json`](../../parity/features.json) points at the tests
here; see [PARITY.md](../../docs/PARITY.md) and
[JS-WORKBENCH.md](../../docs/JS-WORKBENCH.md).
