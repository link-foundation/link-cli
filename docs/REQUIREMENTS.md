# link-cli Requirements

This document summarizes repository requirements collected from GitHub issues,
pull requests, PR comments, and the current codebase. The evidence for the
issue-71 documentation refresh is stored in
`docs/case-studies/issue-71/evidence/`.

## Current Product Scope

`clink` manipulates a links database with one LiNo substitution expression:

```text
(matching pattern) (substitution pattern)
```

The same expression model covers create, read, update, delete, and mixed
operations. Each stored link is a triple:

```text
(index: source target)
```

The production NuGet tool is implemented in C#. The Rust implementation mirrors
the core CLI behavior and is also used by the WebAssembly browser workbench.
The JavaScript server package provides a native JavaScript CLI and embedded store.

## Implemented Requirements

[Sharing and recovering a links network](RESILIENCE.md) connects the
requirements for optional history (#94), concurrent processes (#194),
journal repair (#195) and one decision per request (#225, #226) to the
[resilience investigation](case-studies/issue-248/README.md).

| Requirement | Source | Status |
|-------------|--------|--------|
| Parse a query passed through the command line. | #1, #6 | Implemented with positional query plus `--query`, `--apply`, and `--do`. |
| Create, read, update, and delete links through substitution. | README examples, #1, #2, #4, #5 | Implemented in the Rust, C# and JavaScript query processors. |
| Report changes only when requested. | #7, #9, #16, #26, #27, #28, #42 | `--changes` prints copyable LiNo-style before/after pairs, and simplification removes intermediate noise. |
| Print database state before and after a query. | #9 | `--before`, `--after`, and `--links` are implemented. |
| Support explicit link indexes. | #5 | Queries can create or update `(id: source target)` when references are valid. |
| Validate references. | #15, #51 | Missing numeric and named references fail unless they will be created in the same operation or auto-create is enabled. |
| Auto-create missing references. | #51 | `--auto-create-missing-references` creates missing numeric and named references as self-referential point links. |
| Support variables. | #13, #14 | `$name` variables can bind index, source, and target positions. |
| Support deep and wildcard patterns. | #10 | Nested LiNo patterns and `*` wildcards are supported by the query processors. |
| Support full string IDs and names. | #11, #23, #29, #45, #53 | Names are implemented through `NamedTypesDecorator` and a sidecar names database. |
| Clean up names when links are deleted. | #11, #23 | Deleting a named link removes its name mapping. |
| Deduplicate identical links and sub-links. | #65, #66 | Creation reuses existing `(source target)` pairs instead of storing duplicates. |
| Export the database as LiNo. | #8, #24, #44, #54 | `--out`, `--export`, and `--lino-output` write a complete LiNo file. |
| Import a database from LiNo. | #25, #43, #200 | `--in`, `--import`, and `--lino-input` read a LiNo file before query execution. Nesting is limited to 64 levels by default; `--in-max-depth <N>` (and the library overloads) sets a limit from 1 to 128. |
| Export and import the whole store in binary links notation. | #105 | `--export-binary` (`--binary-output`, `--binary-out`) writes a [store archive](protocol/binary-links-notation.md#10-store-archive) of every link at its own address plus every name, and `--import-binary` (`--binary-input`, `--binary-in`) reads one before `--in`. Rust `export_store`/`import_store`, C# `StoreArchive.Export`/`Import` and JavaScript `exportStore`/`importStore` use the same archive format. |
| Format a link structure. | #19, #48 | `--structure` recursively formats the left branch with indexes preserved. |
| Store persistent transformations. | #3, #55 | C# supports `--always`, `--once`, `--never`, `--triggers`, `--triggers-file`, and `--embed-triggers`. |
| Optional transactions layer. | #94 | Rust, C# and JavaScript expose `--transactions`, `--transactions-file`, `--commit-mode`, `--retention`, and `--log`. Each Create/Update/Delete is recorded as one or more reversible transitions in an append-only journal sidecar (`<db>.transitions.log`). Each library also supports explicit begin, commit and rollback operations. Three retention policies are supported: `infinite`, `sized:<n>`, and `chunked:<n>:<dir>`. Crash recovery replays committed transitions on the next open. Bare invocations on unmanaged stores create no transaction journal. |
| Keep transactional writes fast and the journal bounded. | #195 | The CLI journal is an append-only text file (`FileTransitionLog`), so a new record can be appended without rewriting the history. `sized` and `chunked` retention also compact the journal on disk, atomically and keeping sequence numbers, decisions and applied markers that recovery and version control need. Import validates the legacy links-backed journal. Crash cleanup checks that the new journal is valid and starts with the legacy entries in order. CI benchmarks write N against write N+100 and fails when later writes slow down. |
| Optional version-control layer. | #94 | Rust, C# and JavaScript expose `--vc`, `--vc-file`, `--branch`, `--branch-from`, `--checkout`, `--tag`, `--list-branches`, and `--list-tags`. The version-control decorator sits above the transactions decorator and adds branching (named DAG of branches), tagging (named pointers to sequence numbers), and time-travel checkout (rewind/replay transitions). Version-control transactions defer branch attribution until commit, so rollback does not leave branch metadata for discarded transitions. Full-stack ACID tests cover rollback, branch isolation, commit consistency, and reopen durability across both layers. When no flag is passed, no version-control sidecar is created. |
| Reusable as an embedded transactional store. | #98 | The transactions layer is written against a storage abstraction instead of one concrete store. Rust adds `storage::LinksStorage<T>`, the doublets-backed `storage::DoubletsStorage` (file-mapped, or wrapping a store the caller owns), and `transactions::GenericTransactionsDecorator<T, S, L>`; C# adds `TransactionsDecorator<TLinkAddress>`. Public entry points take `AsRef<Path>` and return the typed `LinkError` rather than `anyhow::Error`. |
| Support address types other than the CLI's own. | #98 | Both transactions layers are generic over the doublets address type (`u32`/`u64`/`usize`, `uint`/`ulong`). The transition wire format writes addresses in decimal and is identical across address types; an address that does not fit the target type is reported rather than silently truncated. |
| Document and test crash safety. | #98 | Durability is stated per backend: a file-mapped store survives a process crash with no explicit save and needs `flush()` only to survive a machine crash, while in-memory stores need `flush()`/`save()` for anything. Tests crash a file-backed store mid-rebuild and reopen it; recovery replays committed-but-unapplied transitions, rolls back uncommitted ones, and is idempotent. `transactions::FileTransitionLog` discards a tail torn by a crash. |
| Support multi-process access to one database. | #98 | Both implementations take advisory locks on a `<database>.lock` sidecar (shared for readers, exclusive for writers, blocking and non-blocking) and expose a `StorageRevision` fingerprint that answers "has anyone else written since I last looked?" without reparsing. File-mapped stores are mutated in place, so the inode never changes and other processes' mappings stay valid. |
| Concurrent `clink` invocations on one store keep every write. | #194 | By default each local owner locks the database and its side stores for the whole read-modify-write operation. Writes, journal recovery and initialization require exclusive access. Ordinary readers can share an existing store with `flock`. `--lock flock` takes an OS lock on `<db>.lock`, `--lock pid` publishes the directory `<db>.lock.d` with an owner record (pid, host, PID namespace, start time) that a waiter breaks once the owner on this host is gone, and `--lock none` / `--no-lock` takes nothing. `--lock-timeout <ms>` (default 30000) bounds the wait, after which the run exits 1 naming the holder; `--lock-status` and `--trace` name it too. Rust and JavaScript save through a unique `<db>.<pid>.<random>.saving` file created exclusively. Mixed writers must use the same lock family. Older Node.js runtimes default to PID locks. See [recommended settings](RESILIENCE.md). See [case-studies/issue-194](case-studies/issue-194/README.md). |
| Keep dependencies current across every language. | #98 | The dependency workflow checks declared versions and lockfiles. The [coverage toolchain constraints](case-studies/issue-248/README.md#historical-audit-and-release-constraints) are tracked upstream. |
| LiNo substitution operations over TCP. | #105 | Rust, C# and JavaScript expose `--serve` / `--connect` and the `LinksServer` / `LinksClient` library types. Requests are substitution queries covering CRUD. There are two interchangeable protocols, a dot-terminated UTF-8 text protocol and a binary links packet: <ul><li>the binary packet is [binary links notation](protocol/binary-links-notation.md), which counts its links before the links themselves;</li><li>references are 8, 16, 32 or 64 bits wide depending on the largest one;</li><li>three optional decorators, external (Hybrid) references, a configurable arity range (doublets by default, any length with `1..`) and packed per-section widths, can each be switched on independently.</li></ul> The implementations share protocol fixtures and cross-language interoperability tests. |
| Take binary links notation from links-notation. | #104 | Both ports use the binary links notation that `links-notation` 0.23.0 ships (`links_notation::binary` in Rust, `Link.Foundation.Links.Notation.Binary` in C#) instead of a copy of it. link-cli keeps only the transport: text framing, protocol detection, server, client, remote links and the store archive. The golden vectors in `docs/protocol/` still pass byte for byte. |
| Keep every dependency at its latest release. | #98, #104 | The `Dependencies` workflow reads every manifest git tracks (Cargo, NuGet, npm, GitHub Actions, the Node.js, .NET, Python and Rust versions, the .NET target frameworks, the pre-commit hooks, the Dockerfile base images, the pinned runner labels of every workflow and the Ubuntu image of the CI scripts against the [runner-images](https://github.com/actions/runner-images) table, every `Cargo.lock` through `cargo update --dry-run` and every `package-lock.json` through `npm update --package-lock-only` in a scratch copy) and fails while any of them is behind its latest release. A dependency that cannot be updated yet is held back by a comment on its manifest line that links the blocking issue; the check holds it back only while that issue is open. Dependabot watches the same directories. |
| Type hierarchy with multiple inheritance. | #148 | C# `TypesDecorator<TLinkAddress>` (`ITypes<TLinkAddress>`) and Rust `TypesDecorator` (`Types`) keep `Type -> SubType -> … -> Value` in plain links: the type of a link is its source, the root is `(Type: Type Type)`, a sub-type is `(S: T S)`, and extra parents are pairs `(p: S T2)` marked by `(m: Extends p)`. `TypeOf`, `IsType`, `ParentsOf`, `AncestorsOf`, `IsA` and `IsOf` terminate on cycles; `Define`, `Extend` and `Instance` write. Pinned types are sub-types of the root. Both ports pass the same tests, including depth, diamonds and cycles. |
| Triplets stored in doublets with an associative API. | #151 | C# `TripletsOverDoublets<TLinkAddress>` (`ITriplets<TLinkAddress>`) and Rust `TripletsOverDoublets` (`Triplets`) keep `(index: type from to)` in any doublets store: a node `(i: T 0 0)` is `(i: T i)`, a link `(i: T f t)` is `(i: T ((P f) t))` with named markers `Pair` and `Nothing`, so the type stays the source and #148 reads triplets as values of their types. Create, update in place (the address stays, unused pairs are collected), cascading delete with no orphan doublets, `Each` / `Count` by index, type, from and to, substitution queries with three parts (`TripletsQueryProcessor`, `process_triplets_query`) and Links Notation import and export (`TripletsLino`, `triplets_to_lino`). Both ports pass the same 18 tests, including `Each` against a reference triplet store on 1000+ triplets. The encoding, the alternatives and the costs are in [TRIPLETS.md](TRIPLETS.md). |
| Triplets over the text and binary protocol. | #152 | `clink --serve --triplets` (`ServerOptions.triplets`, `LinksServerOptions.Triplets`) answers `(count: (i T f t))`, `(each: (i T f t))`, `(create: (T f t))`, `(update: (i T f t))`, `(delete: i)` and substitution queries with three parts, with subscriptions and permissions over triplets. A server without it serves doublets exactly as before, and the doublet conversation is unchanged. A binary reply under `--arity 2..3` carries `(i: (T f t))`, so a triplet travels as one link of three references. Both ports replay [protocol/triplets.txt](protocol/triplets.txt) in text and in binary, `RemoteLinks` is a triplets store behind such a server, and `@link-foundation/link-cli-client` replays it against both servers. |
| The LiNo protocols over every IPC mechanism. | #140 | Every `--serve`, `--connect` and `--forward` address is an endpoint of [IPC transports v1](protocol/ipc-transports-v1.md): TCP and UDP loopback, Unix domain sockets, Windows named pipes and POSIX FIFOs, anonymous pipes (`stdio`, `exec:`), shared memory, memory-mapped files, files on disk, OS signals, POSIX and System V message queues, mailslots, `WM_COPYDATA` and ALPC, plus custom kinds registered in each implementation. The transports are decorators under the protocol in C# (`Foundation.Data.Doublets.Cli.Ipc`) and Rust (`link_cli::protocol::ipc`) for the server, the client and a relay, and the JavaScript client connects through `@link-foundation/link-cli-client/ipc`. They are optional (a bare `host:port` is still TCP), interchangeable and stackable: `--serve` repeats on one store and `--forward` relays byte for byte. `--trace` logs every transport event. The IPC workflow runs every kind of Linux, macOS and Windows between the Rust and C# servers and relays and the Rust, C# and JavaScript clients, in both protocols. See [case-studies/issue-140](case-studies/issue-140/README.md). |
| Optional permission layer with rules stored in links. | #149 | Rust, C# and JavaScript expose `PermissionsDecorator` over a store, with `PermissionPolicy` reading rules `(g: Subject Object)` marked by `AllowRead` / `AllowWrite` / `AllowReference`, matched through the type hierarchy (#148). `--permissions self` keeps the rules in the data, `--permissions rules.links` in a file of their own, and every test runs both ways. `--subject` picks the subject; refused writes fail with `Forbidden` and undo the whole query through `UndoableLinksDecorator`. A served store authenticates each connection with `(auth: token)` against a `--tokens` table of links. Without the option nothing changes. |
| A reference to an unreadable link needs its own right. | #161 | Without the right an unreadable address answers exactly as a missing one: `Link not found` from an operation and the view, `Invalid reference` from a query, and an unknown name for its name. A subject may refer to a link it may read, to itself, to what `(r: AllowReference (g: Subject Object))` covers, and to the `Object` of its own `AllowRead` and `AllowWrite` rules. A held reference may stay, choosing an address is a reference, taking a hidden name is `Forbidden`, and the write check runs first. `PermissionsReferencesTests.cs` and `rust/tests/permissions_references_tests.rs` hold the same cases; [the case study](case-studies/issue-161/README.md) has the decision. |
| Roots of the permission rules defined in any way. | #149 (PR #157 review) | The type root and the markers may be named points created on first use, any unnamed links at any address, a type system of the caller's own (C# `IsSubject`/`IsObject` overrides, Rust `AccessPolicy` with `PermissionPolicy::granted`), or no rules at all (`IPermissionPolicy<T>` / `AccessPolicy`). One test per option in both ports. |
| Permissions restrict the data flow of every other layer. | #149 (PR #157 review) | Tests in both ports put permissions over and under a union, under a remap, over and under transactions, and over version control, and check that only what the rules allow flows through (`PermissionsIntegrationTests.cs`, `rust/tests/permissions_integration_tests.rs`). [COMPOSITION.md](COMPOSITION.md#over-or-under-another-layer) maps each order to its test. |
| Join several links networks into one. | #149 (PR #157 review) | C# `UnionLinksDecorator<T>`, Rust `UnionLinks` and JS `UnionLinks` read many networks as one: the first member shadows the rest, new links go to the first member, writes go to the member that holds the link, and links may refer across members. The union does not depend on permissions and composes with them. The same cases run in all three languages. |
| Remap other systems' ids to local addresses and back. | #149 (PR #157 review) | C# `RemapLinksDecorator<T>`, Rust `RemapLinks` and JS `RemapLinks` translate addresses both ways through an offset, an address table or a custom map. `LinksExternalIds` keeps the ids of other systems (UUIDs) as links in the data or a store of its own, and the JS `ExternalIdMap` reads a whole network under UUIDs. [`examples/composition`](../examples/composition) joins a client and a served store with permissions, under UUIDs, and CI runs it against both CLIs. |
| Links networks as S3-compatible object storage. | #216 | `clink --serve ADDR --s3` speaks the S3 REST API (SigV4 and SigV2 in headers and presigned URLs, `aws-chunked` bodies with checksum trailers, path-style and virtual-hosted addressing, buckets, objects, listings v1 and v2, multipart uploads, conditional writes), so the AWS CLI and SDKs, boto3, rclone and Deep's hasura-storage work with it. Every part is an optional decorator: the catalog as links in any `--db` with the bytes in a folder (the default), in memory, on an [LFS](https://github.com/link-foundation/lfs) volume (`--s3-blobs lfs:IMAGE`), or in Reed-Solomon shards (`--s3-erasure K+M`, `--s3-shard`); or the whole store in one LFS volume on disk or in RAM (`--s3-volume`), one journal commit per request (C# and JavaScript reach LFS through the Rust `clink` as a sidecar until [lfs#5](https://github.com/link-foundation/lfs/issues/5)). Versioning, tags, bucket policies, CORS, lifecycle and canned ACLs work in all three languages, and `--s3-tls-cert` serves HTTPS. `--s3-replica URL` and `--s3-replication sync|sync:N|async` distribute links and files over other S3 nodes, in one transaction or eventually, and `--s3-peer URL` makes the nodes active-active (last writer wins, tombstones, anti-entropy). `examples/object-storage/deploy` runs it in Docker, Compose, Swarm and Kubernetes (minikube, kind), and the Object storage workflow tests each one. See [OBJECT-STORAGE.md](OBJECT-STORAGE.md) and [case-studies/issue-216](case-studies/issue-216/README.md). |
| Separate code by implementation language. | #63, #64, #77, #79 | C# code and release helpers live under `csharp/`; Rust code, release helpers, and the WebAssembly wrapper crate live under `rust/`; the browser app and JavaScript lockfile live under `js/`. |
| Provide Rust parity for core behavior. | #63, #67, #68 | Rust mirrors query processing, names, import/export, structure formatting, and Unicode sequence support. |
| Run in a browser. | #12, #52, #69, #70 | The Rust query processor is wrapped with `wasm-bindgen` and surfaced through a React/Vite workbench. |
| Keep CI split by surface area. | #63, #69 | Separate C#, Rust, and WebAssembly workflows run relevant checks. |
| Gate Rust and C# CI on a JavaScript stage, and check parity. | #111 | The JavaScript stage (lint, `npm run test:js`, `parity/check-parity.mjs`) runs first and every Rust or .NET job `needs` it. `parity/features.json` records each feature's C#, Rust and JavaScript status, and the checker fails on a one-sided change that is not acknowledged. The C#, Rust and JavaScript suites must each load every fixture in `parity/golden-fixtures.json`, proven by a receipt. `main` requires the three `Pipeline Status` checks. See [PARITY.md](PARITY.md), [JS-WORKBENCH.md](JS-WORKBENCH.md) and [case-studies/issue-111](case-studies/issue-111/README.md). |
| A full JavaScript server and embedded implementation. | #111 | `@link-foundation/link-cli-server` (`js/server`) ports the Rust `clink` to pure JavaScript for Node.js 20 and later, Bun and Deno: the `clink` executable with the same options, output, errors and exit codes; the doublets store and its files, byte for byte, with the `<database>.lock` sidecar lock; names, types and Unicode strings; the query language; LiNo and store archives; triggers, transactions, version control, triplets and permissions; `--serve`, `--forward` and `--connect` over TCP and the IPC transports; and the GraphQL endpoint. Its unit tests need complete coverage and run on Linux, macOS and Windows, its differential tests compare it with the Rust `clink`, and the client conformance scenarios run against its server. The `javascript` cells of `parity/features.json` point at its tests. See [js/server/README.md](../js/server/README.md). |
| Document how to contribute and keep pull requests moving. | #111 | [CONTRIBUTING.md](../CONTRIBUTING.md) and [AGENTS.md](../AGENTS.md) state the single-pusher rule for CI fixes; `.github/CODEOWNERS` requests a review. There is no stale pull request policy: no workflow closes, labels or rebases a pull request because of age, and `ci-governance.test.mjs` enforces that. |

## Open Requirements

| Requirement | Source | Current state |
|-------------|--------|---------------|
| Unify shell quoting across platforms. | #18, PR #49 | Open. Documentation still uses Unix-style single quotes in many examples because that is the current repository convention. |
| LiNo protocol server mode. | #30, PR #41 | Partly covered by #105 and #140: `clink --serve` exposes a database with text and binary LiNo protocols over TCP and every other IPC transport. |
| Benchmark CLI versus protocol server access. | #31, PR #40 | Open. Depends on server mode. |
| LINO REST API. | #32, PR #39 | Open. Not part of the merged CLI. |
| LINO GRPC-style API. | #33, PR #38 | Open. Not part of the merged CLI. |
| LINO GraphQL-style API. | #34, PR #37 | Open. Not part of the merged CLI. |
| Benchmark API transport protocols. | #35, PR #36 | Open. Depends on REST/GRPC/GraphQL API work. |
| MCP support for neural network memory. | #56, PR #57 | Open. Not part of the merged CLI. |
| SPARQL/RDF-compatible API. | #59 | Open. |
| SQL/PostgreSQL-compatible API. | #60 | Open. |

## Implementation Parity Requirements

When adding a code feature:

- Prefer matching behavior in Rust, C# and JavaScript unless the issue explicitly scopes a
  feature to one implementation.
- Record the feature in `parity/features.json` and run
  `node parity/check-parity.mjs --update`; a deliberately one-sided change
  needs `--acknowledge` with a reason (see [PARITY.md](PARITY.md)).
- Add tests in the implementation-specific test tree.
- Keep Rust tests in separate files under `rust/tests/`.
- Add C# changesets or Rust changelog fragments when code changes affect a
  released package.
- Keep documentation aligned with the actual help text and supported aliases.

## Documentation Requirements

The README should remain the quick-start document and show:

- Basic numbered CRUD examples.
- Equivalent named-reference examples.
- Variables, wildcard/deep patterns, and deduplication behavior.
- Import, export, structure formatting, output flags, and storage files.
- Trigger options in all three CLIs.
- Transactions, version control, the type hierarchy, permissions, serving
  over TCP and the other IPC transports, and joining and remapping networks.
- Links to deeper architecture and behavior documentation.

The deeper docs should explain:

- What data is stored in each database file.
- How a LiNo query becomes restrictions, substitutions, matches, and writes.
- How names, pinned types, imports, exports, and triggers are implemented.
- Which dependencies are used and why.
- Which requirements are implemented versus planned.
- How triplets are stored in doublets and what each operation costs
  ([TRIPLETS.md](TRIPLETS.md)).
- How the type hierarchy, permissions, union, remap and external ids work,
  and how each layer composes with the others
  ([COMPOSITION.md](COMPOSITION.md)).

Every source file, public layer and CI workflow should be listed in
[ARCHITECTURE.md](ARCHITECTURE.md), and every package (C#, Rust and both
JavaScript packages) should document its public API in its own README.
