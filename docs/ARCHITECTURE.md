# link-cli Architecture

`link-cli` is a multi-implementation repository centered on the same data
model: each link is a doublet with an index, source, and target.

```text
(index: source target)
```

The CLI accepts LiNo substitution expressions and applies them to a persistent
links database.

This project calls linked data a **links network** or **network** in code
and documentation. See the [contribution guide](../CONTRIBUTING.md#terminology).

## Repository Layout

| Path | Responsibility |
|------|----------------|
| `README.md` | User-facing quick start and feature overview. |
| `docs/` | Requirements, architecture notes, behavior notes, and case studies. |
| `csharp/` | Production .NET CLI package published as the `clink` tool. |
| `rust/` | Rust library and native `clink` binary that mirror core C# behavior. |
| `csharp/scripts/` | C# release, changeset, and repository validation helpers. |
| `rust/scripts/` | Rust release, changelog, crate publication, and repository validation helpers. |
| `rust/wasm/` | `wasm-bindgen` wrapper crate around the Rust query processor. |
| `js/` | React/Vite browser workbench and JavaScript package lockfile. |
| `js/server/` | `@link-foundation/link-cli-server`: the Rust `clink` in pure JavaScript, as the `clink` executable, an embedded store and a server (protocol, IPC and GraphQL), with the Rust file formats. |
| `js/client/` | `@link-foundation/link-cli-client`: the links contract in JavaScript and TypeScript over TCP, any IPC endpoint (`./ipc`), a `clink --serve` process or WebAssembly, plus the union, remap and external-id layers. |
| `docs/protocol/` | The links protocol: binary links notation, links operations and subscriptions, with test vectors, and the IPC transports every implementation carries it over. |
| `docs/case-studies/` | Research notes per issue, with evidence. |
| `examples/` | Runnable examples, one folder per feature (TCP, IPC transports, permissions, composition, transactions, version control, type hierarchy, archives, embedding). |
| `.github/workflows/` | CI per part of the repository; see [CI Workflows](#ci-workflows). |

## C# Implementation

The C# implementation is the production NuGet tool.

Key files:

- `csharp/Foundation.Data.Doublets.Cli/Program.cs`: command-line surface and
  command orchestration.
- `csharp/Foundation.Data.Doublets.Cli/CliVersionControl.cs` handles checkout,
  branch selection, tags and listing before the query pipeline.
- `csharp/Foundation.Data.Doublets.Cli/CliPermissions.cs`: the parts of
  `clink` behind `--permissions`, `--subject` and the token options.

The library files below are in `csharp/Foundation.Data.Doublets.Cli.Library/`.

Queries:

- `AdvancedMixedQueryProcessor.cs`: LiNo restriction/substitution processing,
  split by concern into `.Matching.cs` (patterns against the store),
  `.Mutations.cs` (creates, updates and deletes) and `.References.cs` (the ids
  and names a substitution defines).
- `MixedQueryProcessor.cs` and `BasicQueryProcessor.cs`: the earlier, simpler
  query processors, which only the library API and their tests use; the CLI
  and the server use `AdvancedMixedQueryProcessor`.
- `QueryParser.cs`: keeps reference kinds (names, addresses, variables,
  wildcards) across the notation parser, whose string model drops them.
- `QueryConstants.cs`: the constants of query patterns.
- `ChangesSimplifier.cs`: reduces the raw changes of a query to one change per
  link.
- `LinksUniquenessAndUsagesRepointingResolver.cs`: keeps every doublet unique;
  an update that would duplicate a link merges into it and repoints its usages.
- `Exceptions.cs`: the exceptions of malformed links and queries.

Storage and names:

- `NamedLinks.cs`, `NamedLinksDecorator.cs`: names stored as Unicode sequences
  in links; `INamedTypes.cs` declares `INamedTypes<T>` and
  `INamedTypesLinks<T>`, the contract every layer implements.
- `UnicodeStringStorage.cs`: Unicode strings as doublet sequences.
- `PinnedTypes.cs`: the pinned type addresses behind `PinnedTypesDecorator`.
- `SimpleLinksDecorator.cs`: a links file with automatic uniqueness and a
  names file beside it, without the named-types layer.
- `LinksExtensions.cs`: helpers over `ILinks<T>`, including `EnsureCreated`,
  which asks a composed network where an address belongs.
- `LinksFacadeDisposer.cs`: releases every disposable facade of a decorator
  chain.
- `EnumerableExtensions.cs`: deconstruction of short sequences.
- `NamedTypesDecorator.cs`: names layered over links with a sidecar names
  database.
- `PinnedTypesDecorator.cs`: pinned type support composed into named types.
- `TypesDecorator.cs`: optional type hierarchy layer (#148). `ITypes` answers
  `TypeOf`, `IsType`, `ParentsOf`, `AncestorsOf`, `IsA` and `IsOf` through
  sub-types `(S: T S)` and extra parents `(p: S T2)` marked by
  `(m: Extends p)`, and writes with `Define`, `Extend` and `Instance`. It wraps
  any `ILinks`, is not sealed, and its members are virtual; pinned types are
  sub-types of its root.
- `TripletsOverDoublets.cs`: optional triplets layer (#151). `ITriplets` keeps
  `(index: type from to)` in doublets, a node as `(i: T i)` and a link as
  `(i: T ((Pair f) t))`, and answers `GetTriplet`, `EachTriplet` and
  `CountTriplets` by index, type, from and to; `CreateTriplet`,
  `UpdateTriplet` (in place) and `DeleteTriplet` (cascading) collect the
  wrappers and pairs nothing uses. `TripletsQueryProcessor.cs` runs
  substitution queries with three parts and `TripletsLino.cs` imports and
  exports `(index: type from to)` lines. `TripletsPermissionsDecorator.cs`
  judges triplets under permissions. See [TRIPLETS.md](TRIPLETS.md).
- `LinoDatabaseInput.cs`: `.lino` import.
- `LinoDatabaseOutput.cs`: database export, change formatting, and structure
  formatting.
- `PersistentTransformationDecorator.cs`: stored trigger support.
- `TransactionsDecorator.cs`: optional transactions layer that records each
  Create/Update/Delete as a reversible transition into a sidecar doublets
  store.
- `VersionControlDecorator.cs`: optional version-control layer that sits above
  the transactions decorator and provides branching, tagging, and time-travel
  checkout.
- `Protocol/`: LiNo over TCP (#105) and, through `Ipc/`, over every IPC
  transport (#140). The binary links notation itself
  (`LinksPacket`, `LinoMapping`, `LinoFormat`, `PacketReader`) comes from
  `Link.Foundation.Links.Notation.Binary` (#104). This folder contains the
  transport around it:
  - `TextLinoProtocol` and `BinaryLinoProtocol` (`LinoProtocols.cs`)
  - `LinksServer` and `LinksClient`
  - `RemoteLinks` and `LinksOperation`
  - `TripletsOperation` and `RemoteTriplets.cs`, where `RemoteLinks` is an
    `ITriplets` store: triplets over the protocol (#152), which a server reads
    with `LinksServerOptions.Triplets` (`--triplets`)
  - `StoreArchive`
- `Permissions.cs`, `PermissionsDecorator.cs`: the optional permission layer
  (#149), `PermissionPolicy` over rules stored as links and the
  `PermissionsDecorator` view of a subject; see [Permissions](#permissions).
- `LinksUndoLog.cs`: `UndoableLinksDecorator`, which makes a request atomic
  under permissions.
- `LinksTokenTable.cs`: the token table of `(auth: token)`, stored as links.
- `Protocol/LinksSessions.cs`: a store served to many sessions, each with its
  subject; `LinksServer` gives every connection one.
- `UnionLinksDecorator.cs`, `RemapLinksDecorator.cs`, `AddressMaps.cs`
  (`IComposedLinks`, `IAddressMap`, `OffsetAddressMap`, `AddressTable`) and
  `LinksExternalIds.cs`: the composing layers of #149; see
  [Composing Links Networks](#composing-links-networks).
- `Protocol/LinksConnection.cs`: one server connection, with its
  subscriptions and pending documents. `Protocol/LinoProtocolException.cs`:
  protocol errors and their kinds.
- `Ipc/`: the IPC transports (#140) of
  [IPC transports v1](protocol/ipc-transports-v1.md), the decorators under the
  protocol. `Endpoint` parses an endpoint string; `IpcTransports` connects,
  listens (`ListenAll` on several endpoints), relays and registers custom kinds;
  `IpcStream` and `IIpcListener` are the duplex stream and listener every kind
  returns. The kinds: `NetTransports.cs` (TCP, UDP, Unix sockets),
  `StdioTransports.cs` (`stdio`, `exec:`), `RingRegion.cs` and
  `RingTransport.cs` (`shm`, `mmap`, `file`, `signal`), `DatagramSession.cs`
  (the reliable session of the datagram kinds), `PosixQueues.cs` (FIFOs, POSIX
  and System V queues), `WindowsPipe.cs`, `WindowsMailslot.cs`,
  `WindowsCopyData.cs` and `WindowsAlpc.cs`; `Rendezvous.cs` is the directory
  handshake, `PosixNative.cs` and `WindowsNative.cs` the system calls.
  `LinksServer.ListenAll` and `LinksClient.ConnectEndpoint` take any endpoint.
- `Foundation.Data.Doublets.Cli/CliServe.cs`: `--serve` on several endpoints,
  the `--forward` relay and the endpoint of `--graphql`.
- `LinksFileLock.cs`: advisory locking of a database's `.lock` sidecar plus the
  `StorageRevision` fingerprint used to detect writes by other processes.
- `StoreLock.cs`, `StoreLockOwner.cs`, `StoreFileLock.cs`, `StorePidLock.cs`
  and `Foundation.Data.Doublets.Cli/CliStoreLocks.cs`: the store lock every
  `clink` run holds (`--lock`, `--no-lock`, `--lock-timeout`,
  `--lock-status`; see [Store Locking](#store-locking)).

Main C# dependencies:

- `Platform.Data`
- `Platform.Data.Doublets`
- `Platform.Data.Doublets.Sequences`
- `links-notation`
- `System.CommandLine`

## Rust Implementation

The Rust implementation mirrors the core CLI behavior and is the basis for the
browser runtime.

Key files:

- `rust/src/main.rs`: native `clink` entry point.
- `rust/src/cli_transaction.rs` parses commit and retention options and
  groups local imports and queries into a transaction.
- `rust/src/cli.rs` parses arguments. `rust/src/cli/help.rs` contains the help text.
- `rust/src/lib.rs`: the public surface of the `link_cli` crate.
- `rust/src/error.rs`: `LinkError`.
- `rust/src/link.rs`, `rust/src/lino_link.rs`, `rust/src/parser.rs`: the
  doublet, the parsed LiNo link, and the LiNo parser.
- `rust/src/query_processor.rs`: LiNo query execution, with
  `query_processor/matching.rs` and `query_processor/mutations.rs`.
- `rust/src/query_parser.rs`, `rust/src/query_types.rs`,
  `rust/src/query_options.rs`: reference kinds over the notation parser, the
  patterns a query passes through, and the options it runs with.
- `rust/src/changes_simplifier.rs`: the net change of every link of a query.
- `rust/src/query_processor_substitution.rs`: substitution preservation helpers.
- `rust/src/link_reference_validator.rs`: reference validation and auto-create.
- `rust/src/named_types.rs`: names sidecar storage.
- `rust/src/named_type_links.rs`: `NamedTypeLinks`, the interface every layer
  is written against, with `claims` for composed networks.
- `rust/src/named_links.rs`, `rust/src/unicode_string_storage.rs`: names
  stored as Unicode sequences in links, as C# `NamedLinks`.
- `rust/src/link_storage.rs`: `LinkStorage`, the CLI's store, in memory or in
  a file; `rust/src/link_storage_doublets.rs` bridges it to the `doublets`
  traits.
- `rust/src/pinned_types.rs`, `rust/src/hybrid_reference.rs`: pinned types and
  the `Hybrid<uint>` reference encoding, compatible with C#.
- `rust/src/persistent_transformations.rs`: stored triggers.
- `rust/src/union_links.rs`, `rust/src/remap_links.rs`,
  `rust/src/external_ids.rs`: `UnionLinks`, `RemapLinks` with `AddressMap`,
  `OffsetAddressMap` and `AddressTable`, and `LinksExternalIds` (#149); see
  [Composing Links Networks](#composing-links-networks).
- `rust/src/types.rs`: the `Types` trait and `TypesDecorator`, the type
  hierarchy layer of `TypesDecorator.cs`, over any `NamedTypeLinks`, with the
  same test cases in `rust/tests/types_decorator_tests.rs`.
- `rust/src/triplets/`: the `Triplets` trait and `TripletsOverDoublets`
  (`mod.rs`), substitution queries with three parts (`query.rs`) and Links
  Notation import and export (`lino.rs`), permissions (`permissions.rs`), the
  triplets layer of
  `TripletsOverDoublets.cs`, with the same test cases in
  `rust/tests/triplets_over_doublets_tests.rs`.
- `rust/src/indexed_links.rs`: optional `IndexedLinksDecorator`, composed by
  `with_indexed_lookups()` / Rust `--indexed-lookups` under local data and names
  stores. It maintains pair/source/target indexes at raw mutation boundaries;
  the default remains the plain map with scans.
- `rust/src/lino_database_input.rs`: `.lino` import.
- `rust/src/sequences/`: Unicode sequence conversion and related parity code.
- `rust/src/storage/`: the `LinksStorage` trait the transactions layer is
  written against, the doublets-backed `DoubletsStorage`, the
  `PersistentFileMapped` backing memory, the advisory-locking helpers, and
  `NamedLinksStorage`, which makes any `NamedTypeLinks` layer (a permissions
  view, a union, a remap) a `LinksStorage` so transactions stack over it.
- `rust/src/store_lock/`: the store lock every `clink` run holds: the `flock`
  and `pid` kinds, owner records and `--lock-status` (see
  [Store Locking](#store-locking)).
- `rust/src/transactions/`: optional transactions decorator and the
  transitions-log, retention-policy, and commit-mode types.
- `rust/src/version_control/`: optional version-control decorator with
  branching, tagging, and time-travel checkout.
- `rust/src/protocol/`: LiNo over TCP (#105) and, through `ipc/`, over every
  IPC transport (#140). The binary links notation
  itself comes from `links_notation::binary` (#104); the module adds the
  transport around it and mirrors the C# `Protocol/` folder file for file:
  - `protocols.rs`
  - `server.rs`
  - `client.rs`
  - `remote_links.rs`
  - `links_operations.rs`
  - `triplets_operations.rs` and `remote_triplets.rs`, where `RemoteLinks` is a
    `Triplets` store
  - `archive.rs`
  - `sessions.rs`: `LinksSessions`, the counterpart of `LinksSessions.cs`.
  - `ipc/`: the IPC transports (#140) of
    [IPC transports v1](protocol/ipc-transports-v1.md), the counterpart of the
    C# `Ipc/` folder: `endpoint.rs`, `net.rs`, `stdio.rs`, `ring.rs`,
    `datagram.rs`, `rendezvous.rs`, `unix/` (FIFOs, POSIX and System V queues,
    signals) and `windows/` (named pipes, Unix sockets, shared memory, events,
    mailslots, `WM_COPYDATA`, ALPC), with `connect`, `listen`, `listen_all`,
    `relay` and `register`.
- `rust/src/permissions.rs`: the optional permission layer (#149):
  `PermissionPolicy`, `PermissionsDecorator`, `LinksTokenTable` and
  `Forbidden`, with the same test cases as C# in
  `rust/tests/permissions_decorator_tests.rs`, and with the other layers in
  `rust/tests/permissions_integration_tests.rs`.
- `rust/src/undoable_links.rs`: `UndoableLinksDecorator` and `LinksUndoLog`.

The [Rust manifest](../rust/Cargo.toml) lists the versions of these dependencies.

- `doublets` for links storage foundations.
- `links-notation` for LiNo parsing and binary links notation.
- `lino-arguments` for loading `.lenv` and `.env` in `Cli::parse`. Disabling
  its default features keeps the startup constructor out of the library.
- `anyhow` and `thiserror` for error handling.

The Rust CLI supports the same options as the C# one: query, storage,
import/export, structure, output, named-reference, auto-create, persistent
transformation trigger, transaction and version-control options.

## WebAssembly Workbench

The browser workbench is a wrapper around the Rust query processor.

Key files:

- `rust/wasm/src/lib.rs`: exports `Clink` with `execute`, `snapshot`, `reset`, `version`,
  and `rustCoreVersion`.
- `js/src/App.jsx`: React application, query editor, links network view, and runtime
  status.
- `js/src/styles.css`: application styling.
- `js/vite.config.js`: Vite build configuration.

Runtime flow:

1. Vite loads the generated `clink-wasm` package.
2. `Clink` stores links in `LinkStorage::in_memory`, the CLI's store without a
   file, so deletes cascade and updates merge exactly as in the CLI.
3. Queries are passed into the Rust `QueryProcessor`.
4. The result includes formatted output plus a structured `links` snapshot.
5. React renders the snapshot and mirrors it into `doublets-web` `UnitedLinks`.

The committed lockfile currently pins `doublets-web` to `0.1.3`.

## JavaScript Server and Embedded Store

`js/server` is `@link-foundation/link-cli-server`, a module-for-module port of
`rust/src` to JavaScript with no WebAssembly. See
[js/server/README.md](../js/server/README.md).

- `bin/clink.js`, `src/main*.js`, `src/cli.js`, `src/env-files.js`: the
  command line of `rust/src/main.rs` and `rust/src/cli.rs`, `.lenv`/`.env`
  included.
- `src/link-storage*.js`, `src/storage-lock*.js`: the doublets store, its
  file format and the `<database>.lock` sidecar lock (`flock` or
  `LockFileEx` through the runtime's foreign function interface).
- `src/store-lock.js`: the store lock every `clink` run holds, the port of
  `rust/src/store_lock/`.
- `src/named-types.js`, `src/named-type-links.js`, `src/types.js`,
  `src/pinned-types.js`, `src/unicode-string-storage.js`: names, types and
  strings.
- `src/query-*.js`, `src/changes-simplifier.js`: the query processor.
- `src/transactions*.js`, `src/version-control*.js`,
  `src/persistent-transformations.js`, `src/permissions*.js`,
  `src/triplets*.js`: the decorators.
- `src/protocol-*.js`, `src/ipc*.js`, `src/graphql-*.js`: the protocol
  server, client and relay over every IPC endpoint Node.js can reach, and
  the GraphQL endpoint.

`test/differential/` runs the same invocations through the Rust `clink` and
`bin/clink.js` and compares their output and files.

## JavaScript Client

`js/client` is `@link-foundation/link-cli-client`, one links contract over
interchangeable backends, the JS counterpart of `INamedTypesLinks` /
`NamedTypeLinks`. See [js/client/README.md](../js/client/README.md).

- `src/client.js`: the client over a transport; `src/tcp.js` (Node.js, Bun,
  Deno), `src/process.js` (a `clink --serve` child process) and `src/wasm.js`
  (the in-process `clink-wasm` store) are the transports.
- `src/ipc.js` (`@link-foundation/link-cli-client/ipc`): `connectIpc` over any
  endpoint of [IPC transports v1](protocol/ipc-transports-v1.md) (#140),
  natively (`ipc-endpoint.js`, `ipc-ring.js`, `ipc-fifo.js`,
  `ipc-datagram.js`, `ipc-rendezvous.js`, `ipc-joined.js`, `ipc-trace.js`) or
  through a `clink --serve stdio --forward ENDPOINT` bridge for the kinds
  Node.js cannot reach.
- `src/framing.js`, `src/lino.js`, `src/operations.js`: the text protocol
  framing, canonical LiNo text, and the LinksOperation documents, triplets
  included, with every address a `BigInt`.
- `src/capabilities.js`, `src/errors.js`, `src/deadline.js`: what each backend
  guarantees, the errors with their outcomes, and cancellation.
- `src/composed.js`, `src/union.js`, `src/remap.js`, `src/external-ids.js`:
  `UnionLinks`, `RemapLinks`, `OffsetAddressMap`, `AddressTable`,
  `LinksExternalIds` and `ExternalIdMap` (#149).
- `types/index.d.ts`: the TypeScript declarations.

## Composing Links Networks

Every layer is a links network over another one, so the layers stack in any
order: permissions over a union restrict every member, permissions under it
one member, a remap moves a network out of the way of another, and external
ids keep the ids of other systems in links. [COMPOSITION.md](COMPOSITION.md)
describes each layer in C#, Rust and JavaScript, what each order does, where
rules and type roots may come from, and the scenarios they serve.

## Data Files

`--db` selects the primary links database file. Companion files are derived from
the primary filename.

| File pattern | Owner | Purpose |
|--------------|-------|---------|
| `<name>.links` | C#, Rust and JavaScript | Primary numeric links database: a binary `UnitedMemoryLinks<uint>` store (C#) or text rows (Rust and JavaScript); every `clink` opens both, see [DATABASE-FILES.md](DATABASE-FILES.md). |
| `<name>.names.links` | C#, Rust and JavaScript | Mapping between string names and numeric link references, in the same format as its data file. |
| `<name>.triggers.links` | C#, Rust and JavaScript | Persistent trigger definitions when triggers are not embedded. |
| `<name>.transitions.log` | C#, Rust and JavaScript | Optional append-only transitions journal (created when `--transactions` is requested; retention bounds it). |
| `<name>.transitions.links` | C#, Rust and JavaScript | Legacy journal. Import validates entries before publication. After a crash the text journal must pass validation and start with the original entries in order before cleanup. |
| `<name>.versioncontrol.links` | C#, Rust and JavaScript | Optional version-control branches/tags store (created when `--vc` is requested). |
| `<name>.links.lock` | C#, Rust and JavaScript | Advisory lock sidecar. Local `clink` runs lock it under `--lock flock`, and library callers may lock it too. |
| `<name>.links.lock.owner` | C#, Rust and JavaScript | Owner record of the exclusive `flock` holder, while one is held. |
| `<name>.links.lock.d/` | C#, Rust and JavaScript | The `--lock pid` lock directory with its `owner` record, while one is held. |
| `<name>.links.<pid>.<random>.saving` | Rust and JavaScript | The temporary file a save writes before renaming it onto the database. |

For `network.links`, the default names file is `network.names.links`, and the
default triggers file is `network.triggers.links`.

## Query Pipeline

Rust, C# and JavaScript share the same high-level pipeline.

1. Parse the LiNo input into local link-pattern structures.
2. Split the top-level expression into restriction and substitution sides.
3. Validate references, optionally creating missing point links.
4. Find all database links that satisfy the restriction patterns.
5. Resolve variables from each match into substitution patterns.
6. Determine create, read/no-op, update, and delete operations.
7. Apply writes to storage.
8. Format requested output: before, changes, after, structure, import/export.

## Optional Transactions Layer

See [sharing and recovery](RESILIENCE.md) for how lock scope, transaction
decisions and staged-engine replication interact. The CLI locks the effective
journal, version and trigger paths even when derived from the database name.
It rechecks for newly activated side stores after waiting and releases the
old set before acquiring a larger one in sorted order.

The `TransactionsDecorator` (C#) and `transactions::TransactionsDecorator`
(Rust) wrap a `NamedTypesDecorator` and record each Create / Update /
Delete as a reversible `Transition` (before + after doublet state, plus a
sequence number, transaction id, and timestamp). Transitions are serialized
as names inside a *second* links store — the transitions log is itself a
links database, so the same storage, recovery, and tooling apply. In C#
that second store is a `UnitedMemoryLinks` doublets store; in the Rust CLI
it is the same text-backed `LinkStorage` the CLI uses for data, and the
library also offers two alternatives (see *Embedding the Library* below).

Composition: `LinkStorage → NamedTypesDecorator → TransactionsDecorator`.

Public surface:

- `Create / Update / Delete / CreateAndUpdate` — recorded automatically;
  logical writes that affect multiple links record one transition per affected
  link so rollback and checkout restore the complete links network.
- `BeginTransaction()` / `begin_transaction()` — explicit batches with
  commit and rollback APIs. C# returns a disposable transaction handle;
  Rust keeps the active transaction on the decorator and commits or rolls
  it back through that decorator.
- `Log()` — read the recorded transitions.
- Three retention policies: `infinite`, `sized:<n>` (drop oldest applied),
  and `chunked:<n>:<dir>` (archive oldest applied to rolling files).
- Two commit modes: `sync` (default — flushes data side-effects before
  returning) and `async` (durably persists the log first).
- Crash recovery: on open, every committed-but-not-applied transition is
  replayed against the underlying store.
- Deterministic disposal: file-backed `NamedTypesDecorator` instances close
  the decorated data and names stores so tests and callers can reopen the same
  sidecar files in-process.

When no transaction flag is passed at the CLI and the decorator is not
instantiated through the library API, the existing `NamedTypesDecorator`
behaviour is preserved exactly — no transitions file is written and no
extra runtime cost is paid.

## Embedding the Library

The Rust and C# packages, and the JavaScript server package
`@link-foundation/link-cli-server`, are usable as libraries, not just as the
backing code of a CLI (issue #98). The transactions layer is written against a storage abstraction
rather than against one concrete store, so an embedding application can supply
its own.

Rust:

- `storage::LinksStorage<T>` is the trait every backend implements. The CLI's
  in-memory `LinkStorage`, `PinnedTypesDecorator`, and `NamedTypesDecorator`
  implement it, and so does `storage::DoubletsStorage`.
- `storage::DoubletsStorage` is the doublets-backed implementation.
  `DoubletsStorage::open` (and the locking variants) create a file-mapped
  `doublets::unit::Store` whose links are mutated **in place**, so the inode
  never changes and other processes keep observing the same data.
  `DoubletsStorage::wrap` adopts a store the caller already owns.
- `transactions::GenericTransactionsDecorator<T, S, L>` is generic over the
  doublets address type `T`, the wrapped store `S`, and the transitions log
  `L`. `TransactionsDecorator` is the `u32` + `NamedTypesDecorator`
  specialisation `clink` uses.
- `transactions::FileTransitionLog` is an append-only, `fsync`-per-append text
  log for consumers that do not want a second links database. A tail torn by a
  crash is discarded when the log is reopened.
- Public entry points take `AsRef<Path>` and return the typed `LinkError`.

C#:

- `TransactionsDecorator<TLinkAddress>` is generic over the doublets address
  type (`IUnsignedNumber<TLinkAddress>`); the non-generic
  `TransactionsDecorator` is the `uint` specialisation the CLI uses.
- `LinksFileLock` and `StorageRevision` provide the same locking and
  external-change primitives as the Rust `storage::lock` module.

JavaScript (`js/server`, Node.js, Bun and Deno):

- `DoubletsStorage` (`src/doublets-storage.js`) is the port of
  `storage::DoubletsStorage` over a port of the file-mapped
  `doublets::unit::Store` (`src/unit-store*.js`). It writes the same database
  file byte for byte (golden fixtures and differential runs against
  `rust/examples/unit_store_trace.rs` check it), changes links in place and
  writes each change through to the file before it returns, so the file is
  never renamed and other holders, Rust mappings included, keep a valid view.
  `DoubletsStorage.open`, `openShared`, `openExclusive`, `tryOpenExclusive` and
  `wrap` mirror the Rust constructors. A `u64` address is limited to
  `Number.MAX_SAFE_INTEGER`; a larger one fails with `AddressOverflowError`.
- `TransactionsDecorator` takes a `DoubletsStorage` as is (the role of
  `GenericTransactionsDecorator`), or adapts a `LinkStorage` or a
  `NamedTypesDecorator`; `FileTransitionLog` is the same `fsync`-per-append
  log.
- `FileLock`, `storageRevision` and `sameRevision` are the `<database>.lock`
  sidecar lock and the change fingerprint of the Rust `storage::lock` module.

The transition wire format writes addresses in decimal, so it is identical
across address types: a log written by a `u32`/`uint` store reads back
unchanged in a `u64`/`ulong` one, and an address too wide for the target type
is rejected rather than silently truncated.

### Durability

| Store | What survives a process crash | What is needed for a machine crash |
|-------|-------------------------------|------------------------------------|
| In-memory (`LinkStorage` and the CLI decorators) | Nothing that was not saved — `flush()`/`save()` is required. | Same. |
| File-mapped (`DoubletsStorage`) | Every write: the mapping is the page cache, and the kernel writes dirty pages back. | `flush()`, which `fsync`s the mapping. A clean drop also syncs. |
| JavaScript `DoubletsStorage` | Every write: each change is written through to the file before it returns. | `flush()`, which `fsync`s the file. |
| `FileTransitionLog` | Every append (`fsync` per append by default); at most the in-flight entry is lost. | Same. |

Transitions are appended to the log before the write they describe is reported
as committed, so recovery on the next open can replay committed-but-unapplied
transitions and roll back transitions that were never committed.

### Multi-Process Access

A doublets store has no internal concurrency control, so concurrent writers to
one file corrupt it. All implementations therefore expose advisory locking of
a `<database>.lock` sidecar — shared for readers, exclusive for writers, with a
blocking acquire and a non-blocking try-acquire — plus a cheap
`StorageRevision` fingerprint (`has_external_changes()` in Rust,
`StorageRevision.HasChanged` in C#, `hasExternalChanges()` in JavaScript) that answers "has anyone else written since
I last looked?" without reparsing the database. Rust uses `std::fs::File::lock`
(hence the 1.89 minimum supported Rust version); C# expresses the same
semantics through `FileShare`, which the runtime maps onto `flock` on Unix and
share modes on Windows.

### Store Locking

Local CLI owners coordinate by default (issues #194 and #248). Use the
[same lock family and paths](RESILIENCE.md) for all cooperating writers.
Each run sorts the database, journal, version, trigger, token and permission
stores it needs by path. A conventional journal also reserves the legacy
journal path. After waiting, the CLI checks for newly enabled stores. If the
set grows, it releases the locks and acquires the expanded set in order.
It holds these locks through save and close. Writers, recovery and first
opens that may initialize files take exclusive locks, including a reader
opening an incomplete token store. For a plain export from an
existing data and names store, Rust and JavaScript skip the save and C# opens
private copy-on-write mappings. Exports can therefore share an existing
`flock` sidecar on a read-only mount while writing to a separate directory.

- **`flock`** (default where supported) locks `<store>.lock` with `FileLock` /
  `LinksFileLock` (`LockFileEx` on Windows). Shared holders open an existing
  sidecar with read access. The exclusive holder writes its owner record to
  `<store>.lock.owner` (staged under a unique name and
  renamed into place) and removes it on release; on Windows the lock keeps
  other processes from reading `<store>.lock` itself. A shared acquirer
  removes a record left by a crashed writer.
- **`pid`** (default on Node.js without FFI) builds a directory under a
  unique name with its `owner` record inside and renames it to `<store>.lock.d`. A rename onto an existing
  directory fails, so exactly one process publishes the lock, and a published
  lock always has its record. A waiter breaks the lock when the record names
  a process on this host and in this PID namespace that is gone, or whose PID
  now has another start time: it renames the directory to a tombstone, checks
  the token it read, and removes it.
- **`none`** leaves serialization to the caller. Migrations require a lock.

The owner record is the same in all three implementations: `key=value` lines
`pid`, `host`, `pid_namespace`, `start_time`, `acquired_at_ms`, `token` and
`program`. Waiting backs off from 1 ms to 50 ms until `--lock-timeout`
(30000 ms by default) runs out; then the run fails with `Lock error: store is
locked: <path> is held by <holder>; gave up waiting ...` and exit status 1.
`--lock-status` reads the locks without taking or creating any.

Rust and JavaScript save a store by writing `<db>.<pid>.<random>.saving`,
created exclusively, and renaming it onto the database; before issue #194
every writer used the same `<db>.saving`. C# stores are memory-mapped and
written in place. See [case-studies/issue-194](case-studies/issue-194/README.md).

## Optional Version-Control Layer

The version-control decorator in C#, Rust and JavaScript sits *above*
the transactions decorator. It operates on the recorded transitions log.

- **Branching** — `Branch(name, forkSeq?)` creates a new branch that
  points at an existing sequence number; `SwitchBranch(name)` rewinds or
  replays transitions so the live store matches the target branch's head.
- **Tagging** — `Tag(name, seq?)` records a stable name for any
  sequence number.
- **Time-travel checkout** — `Checkout(seq)` rewinds (or replays) the
  live store to an arbitrary sequence number.
- **Version-control transactions** — `BeginTransaction()` delegates to the
  inner transactions layer and defers branch attribution until commit; rollback
  leaves branch heads and transition-to-branch metadata unchanged.

Composition:
`LinkStorage → NamedTypesDecorator → TransactionsDecorator → VersionControlDecorator`.

Branch metadata, tags, current-branch, and applied-seq markers are all
stored inside a second sidecar doublets store so version-control state
is itself a links database.

C# trigger support stores transformation queries as links. `--always` and
`--once` create trigger records, `--never` removes matching records, and normal
write operations apply stored triggers afterward. One-shot triggers delete
themselves after a successful application.

Trigger storage can be:

- A default sidecar file derived from the primary database.
- A custom file selected by `--triggers-file`.
- The main database itself when `--embed-triggers` is enabled.

## Permissions

The permission layer (#149) is optional: without `--permissions`, or without
`Permissions` in the server options, nothing is checked and nothing changes.
It ports `createPolicy` and `withPermissions` of `@link-foundation/ui-links`
and replays its permission tests in both ports
(`PermissionsDecoratorTests.cs`, `rust/tests/permissions_decorator_tests.rs`).

Rules are links. A rule is a pair `(g: Subject Object)` marked by
`(r: AllowRead g)`, `(r: AllowWrite g)` or `(r: AllowReference g)`, where
`AllowRead`, `AllowWrite`, `AllowReference` and `Anything` are named points:

- a subject matches `Subject` when it is that link or a link of that type
  (types of the `TypesDecorator` hierarchy, #148);
- a link matches `Object` when it is a value or sub-type of `Object`;
  `Anything` matches every subject or every link;
- write implies read;
- a reference is a right of its own (#161): a subject may refer to a link it may
  read, to itself, to what an `AllowReference` rule covers (`Object` itself and
  the links of type `Object`), and to the `Object` of its own `AllowRead` and
  `AllowWrite` rules. Anything else answers as a missing link, after the write
  check, and `AllowReference` does not allow reading.

The rules live in the data (`--permissions self`) or in a links file of their
own (`--permissions rules.links`); the markers are always points of the data,
so both places behave the same. Rules in the data are links like any other:
whoever may write them may change the rules.

`PermissionsDecorator` is the store as a subject sees it:

- Reads skip what the subject may not read, so a hidden link is as missing as
  a deleted one, to reads and writes alike (`Link not found`).
- Create, update and delete the subject may not make fail with `Forbidden`
  (`Forbidden: update 14`) and leave the store unchanged. An update needs the
  right to write the link before and after it. The store below may change
  more than asked (cascading deletes, merges); every link a write changes must
  be the subject's to change, or the write is undone and refused whole.
- Ownership: a link the subject created through the view is its own while
  its source is 0 (it has no type yet), so it can give it one.
- Names are references, not links: a subject may refer to a type it cannot
  read by name; naming a link needs the right to write it.
- References of a query are checked in the store below the view
  (`AdvancedMixedQueryProcessor.Options.References` in C#,
  `NamedTypeLinks::reference_exists` in Rust), so a query may refer to a link
  its subject cannot read, such as the type of its own link. A hidden link is
  still not found by reads and writes, and its address stays taken, so a
  query cannot probe which addresses are taken by creating links there. This
  is the decision #149 asked to document.

Requests are atomic. `UndoableLinksDecorator` records every write under the
view in an undo log; `clink --permissions` and every served request begin it,
commit on success and roll back on any error, undoing writes the store made
on its own, names included, even on links the subject cannot see. Triggers
(`--always`, `--once`, `--never`) run below the view, as the store itself, so
they are refused together with `--permissions`.

The server gives every connection a session (`LinksSessions`) with the
default subject (`--subject`, 0 is a guest). `(auth: token)` replies
`(subject: i)` and switches the session to the subject the authenticator
gives; an unknown token, or no authenticator, replies
`(error: 'Forbidden: authentication failed')`. The authenticator is a
callback (`LinksServerOptions.Authenticate` in C#,
`LinksSessions::with_authenticator` in Rust). `LinksTokenTable` is the one
`clink --tokens` uses: a subject `s` has a pair `(p: Token s)`, and each token
is a link `(t: p t)` named `sha256:<hex>` after the token's SHA-256, so the
store never holds a token itself. The table lives in the data
(`--tokens self`) or a file of its own; `--grant-token` and `--revoke-token`
write it, and `clink --connect --token` sends `(auth: token)` first.

`docs/protocol/links-operations.txt` is unchanged: `(auth:)` is a session
message, not a links operation.

## GraphQL for Deep

`clink --serve --graphql` (`rust/src/graphql/`,
`csharp/Foundation.Data.Doublets.Cli/Graphql/`) is a transport and a store over
the same stack: `DeepStore` reads and writes through triplets over the undoable
decorator, under `PermissionsDecorator` when a policy is given. See
[GRAPHQL.md](GRAPHQL.md).

## Object Storage (S3)

`clink --serve --s3` (`rust/src/object_storage/`,
`csharp/Foundation.Data.Doublets.Cli.Library/ObjectStorage/`,
`js/server/src/s3-*.js`) serves a links network over the S3 REST API. The
HTTP front end (signatures, `aws-chunked` bodies, checksums, XML) talks to an
`ObjectStore`, and every store is a decorator:

- `LinksObjectStore`: the catalog (buckets, objects, metadata, uploads) as
  links in any links store, plus a `BlobStore` for the bytes (a directory,
  memory, or an LFS volume);
- `LfsObjectStore`: catalog and bytes in one LFS volume, one journal commit
  per request; in C# and JavaScript it runs in the Rust `clink`, started as a
  sidecar (`--s3-lfs-clink` or `CLINK_LFS_CLINK`), until links-fs has bindings for them
  ([lfs#5](https://github.com/link-foundation/lfs/issues/5));
- `ErasureBlobStore`: a `BlobStore` that splits every object into K data and
  M parity Reed-Solomon shards over other blob stores, `ObjectStoreBlobStore`
  among them (shards as objects on another S3 endpoint);
- `S3ClientStore`: any other S3 endpoint as a store;
- `ReplicatedObjectStore`: a primary and replicas, synchronous (quorum, undone
  on failure) or asynchronous;
- `MultiPrimaryObjectStore`: active-active peers, each accepting writes;
  last-writer-wins stamps, tombstones for deletes and anti-entropy repair;
- `FeatureObjectStore`: versioning, tags, bucket policies, CORS, lifecycle and
  canned ACLs, kept under the hidden `.clink/` key prefix of the store below,
  so every other decorator carries them unchanged.

The front end serves plain HTTP or TLS (`--s3-tls-cert`, `--s3-tls-key`).
The [features spec](case-studies/issue-216/features-spec.md) fixes the
layout and behaviour all three languages share.

See [OBJECT-STORAGE.md](OBJECT-STORAGE.md) and
[case-studies/issue-216](case-studies/issue-216/README.md).

## CI Workflows

| Workflow | Scope |
|----------|-------|
| `.github/workflows/javascript.yml` | Stage 1, the entry for `.github/workflows/javascript-stage.yml`: `npm ci`, ESLint and Prettier, `npm run test:js`, the JavaScript golden fixture receipt and the parity checker (`parity/check-parity.mjs`), with no Rust or .NET. Reports the required `Pipeline Status (javascript)`. |
| `.github/workflows/csharp.yml` | .NET restore, build, tests, the golden fixture receipt, package, and release; the release jobs push the version commit with the deploy key from the `release` environment. Reports the required `Pipeline Status (csharp)`. |
| `.github/workflows/rust.yml` | Rust formatting, clippy, file-size gate, tests, the golden fixture receipt, package, and release; the release jobs push the version commit with the deploy key from the `release` environment. Reports the required `Pipeline Status (rust)`. |
| `.github/workflows/wasm.yml` | Rust core tests, wasm-pack tests, Vite build, artifact upload, and manual Pages deployment. |
| `.github/workflows/js-server.yml` | `@link-foundation/link-cli-server` unit tests with complete coverage on Node.js, Bun and Deno; the unit tests on Linux, macOS and Windows with Node.js 20, 22 and 26; differential tests against the Rust `clink`; the client conformance scenarios against its `clink --serve`; and npm release with trusted publishing. |
| `.github/workflows/js-client.yml` | `@link-foundation/link-cli-client` unit tests and type declarations, conformance against the Rust, C# and WebAssembly backends on Node.js, Bun and Deno, the composition example, and npm release with trusted publishing. |
| `.github/workflows/ipc.yml` | Every IPC kind of Linux, macOS and Windows between the Rust and C# servers and relays and the Rust, C# and JavaScript clients, in both protocols (`examples/ipc/interop.mjs`). |
| `.github/workflows/object-storage.yml` | `clink --serve --s3` of Rust, C# and JavaScript driven by boto3 in every storage mode with versioning, tags, policies, CORS, lifecycle and ACLs; a mixed-language active-active cluster over TLS with erasure-coded shards; then the container image under Docker Compose (one node, RAM disks, replicated), Docker Swarm and Kubernetes on kind (`examples/object-storage`). Reports `Pipeline Status (object-storage)`. |
| `.github/workflows/deep-client.yml` | The real `DeepClient` against the Rust and C# `clink --serve --graphql`. |
| `.github/workflows/docs.yml` | Builds the C# (DocFX), Rust (rustdoc) and workbench documentation into one site. |
| `.github/workflows/links.yml` | Checks the links of every Markdown and HTML file with lychee, falling back to the Web Archive. |
| `.github/workflows/security.yml` | CodeQL, dependency review, `cargo audit` of every committed `Cargo.lock`, and `npm audit`. |
| `.github/workflows/workflows.yml` | actionlint, zizmor, and the workflow policy tests. |
| `.github/workflows/dependencies.yml` | Fails while any Cargo, NuGet or npm dependency, lock file entry, GitHub Action, or the Node.js or .NET version declared in any tracked manifest is behind its latest release, unless a comment on its manifest line links an open issue that blocks the update. Runs on pull requests and daily; `.github/dependabot.yml` opens the update pull requests. On `main`, a failure opens or updates the tracking issue "Dependencies check is failing on main", and the next green run closes it. |

Since issue #111 the workflows run in two stages. Every workflow that builds
or runs Rust or .NET calls `javascript-stage.yml` as its `javascript` job and
lists it in `needs:`, so a failing JavaScript stage starts no Rust or C# job;
`.github/scripts/workflow-policy.test.mjs` enforces this. `rust.yml`,
`csharp.yml` and `javascript.yml` have no path filter, because their status
checks are required on `main`; `.github/scripts/stack-paths.mjs` skips a
stack's build jobs inside the run when a pull request does not touch it.
See [ci-cd/troubleshooting.md](ci-cd/troubleshooting.md) and
[PARITY.md](PARITY.md).

## External References

- NuGet `clink`: https://www.nuget.org/packages/clink
- crates.io `link-cli`: https://crates.io/crates/link-cli
- Rust `doublets`: https://docs.rs/doublets/latest/doublets/
- Rust `links-notation`: https://docs.rs/crate/links-notation/0.26.0
- npm `doublets-web`: https://www.npmjs.com/package/doublets-web
- WebAssembly local docs and implementation notes: [../js/README.md](../js/README.md)
