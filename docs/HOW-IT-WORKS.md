# How link-cli Works

`clink` treats every operation as a substitution over links. A link is a triple:

```text
(index: source target)
```

A query has two sides:

```text
(restriction pattern) (substitution pattern)
```

The restriction side describes what to match. The substitution side describes
what the matched data should become.

## CRUD by Substitution

Create:

```text
() ((1 1))
```

The restriction side is empty, so the substitution side creates a link.

Read:

```text
(((1: 1 1)) ((1: 1 1)))
```

Restriction and substitution are the same, so the database is not modified. With
`--changes`, the matched link is still printed as a no-op change.

Update:

```text
((1: 1 1)) ((1: 1 2))
```

The same index appears on both sides, so the existing link is updated.

Delete:

```text
((1 2)) ()
```

The substitution side is empty, so matched links are deleted.

Deleting a link also deletes every link that uses it, transitively, so a link
never refers to an address that no longer exists. After
`() ((1 1) (2 2) (1 2))`, the query `((2: 2 2)) ()` deletes `(3: 1 2)` too,
and `--changes` reports both:

```text
((2: 2 2)) ()
((3: 1 2)) ()
```

## Pattern Elements

Patterns can contain:

- Numeric references, such as `1` or `42`.
- Named references, such as `father` or `child`.
- Variables, such as `$index`, `$source`, and `$target`.
- Wildcards, written as `*`.
- Nested links, such as `((m a) (m a))`.
- Explicit indexes, such as `(child: father mother)`.

Variables bind during restriction matching and are reused during substitution.
Wildcards match without naming the matched value.

## Reference Validation

The query processor validates references before it writes.

Without `--auto-create-missing-references`, references must already exist or be
created in the same operation. This prevents links from pointing to missing
targets.

With `--auto-create-missing-references`, missing numeric and named references
are created as self-referential point links. For named references:

```text
(father: father father)
(mother: mother mother)
```

Those point links then become valid source and target references for other
links.

## Named References

Names are aliases for numeric link indexes. The primary database stores numeric
links; the names sidecar stores name mappings.

For `family.links`, the sidecar is:

```text
family.names.links
```

When output is formatted, numeric references with names are rendered as names.
When a named link is deleted, its name mapping is removed.

## Deduplication

The storage layer enforces uniqueness by `(source, target)`. If a query creates
the same sub-link more than once, the existing link is reused.

```text
() (((m a) (m a)))
```

This creates one `(m a)` link and then creates the outer link with that same
link as both source and target.

## LiNo Import

`--in`, `--import`, and `--lino-input` read a `.lino` file before processing the
query.

Each non-empty line is imported as one two-value link definition whose
references can themselves be nested pairs. Nesting is limited to 64 levels by
default, counting the outermost pair as level 1; `--in-max-depth <N>` sets a
limit from 1 to 128. Deeper data can name inner pairs and define them on
separate lines:

```text
(father: father father)
(mother: mother mother)
(child: father mother)
```

Named references are created as needed during import. Numeric indexes are
ensured before they are updated.

## LiNo Export

`--out`, `--export`, and `--lino-output` write the complete database after the
query finishes. Output is ordered by link index and names are used when
available:

```text
(father: father father)
(mother: mother mother)
(child: father mother)
```

Unnamed links are exported with numeric references:

```text
(1: 1 1)
(2: 1 2)
```

## Binary Store Archive

`--export-binary` writes the complete database wherever `--out` would be
written, and `--import-binary` reads one back before `--in`. An archive is two
[binary links notation](protocol/binary-links-notation.md#10-store-archive)
packets: the links, each at its own address with unused addresses left as
holes, and then the names as code points. Import validates the whole archive
before it writes, then recreates every address, link and name, so exporting
the imported store gives the same bytes again.

## Structure Formatting

`--structure <id>` formats one link by recursively expanding the left branch.
The formatter preserves indexes and uses a visited set to avoid infinite
recursion.

```text
(4: (3: (2: (1: 1 1) 2) 1) 2)
```

For named links, any known name is rendered instead of the numeric reference.

## Persistent Transformations

C# persistent transformations store queries as links and apply them after later
write operations.

- `--always` stores a trigger that remains active.
- `--once` stores a trigger that removes itself after it successfully applies.
- `--never` removes triggers matching the query.
- `--triggers` enables trigger evaluation explicitly.
- `--triggers-file` selects a custom trigger database.
- `--embed-triggers` stores trigger links in the main database.

The trigger schema is link-backed, using named points such as `Always`, `Once`,
`Condition`, and `Substitution`.

## Optional Transactions

Pass `--transactions` (or any flag in the family — `--transactions-file`,
`--commit-mode`, `--retention`, `--log`) to wrap the storage in a
`TransactionsDecorator`. Every Create / Update / Delete then writes a
*reversible* transition into a sidecar journal: an append-only text file
with one entry per line. The default sidecar is named like the database:

```text
data.links              # primary store
data.transitions.log    # transitions journal (sidecar)
```

Local `clink` imports and queries share one transaction when journaling is
enabled, including through `--vc`. If an invocation imports a LiNo document
and runs a mutating query, both changes commit together. An error rolls
back the store changes, and an unchanged import creates no commit.

The CLI syncs the transaction decision once before checkpointing the
data and name stores. After the checkpoint it syncs the applied markers
together. C# also syncs one undo image before changing its memory-mapped
store. These syncs are per transaction. Journal retention and recovery on
open can do additional work. Output files and separate trigger databases
have their own persistence.

With `--retention sized:<n>` or `chunked:<n>:<dir>` the journal on disk is
bounded too: once it holds about twice the entries the retained history
needs, it is rewritten to those entries (written to
`data.transitions.log.compact`, synced and renamed into place). Older
versions kept the journal in `data.transitions.links` and
`data.transitions.names.links`. The first transactional open locks the
legacy store and the text journal, validates the old entries and publishes
a synced text copy before removing the old files. With an explicit
`--transactions-file` the conversion replaces the old journal in place.
Missing names, unrecognized stores and malformed entries stop conversion.
Keep a backup of the complete set and [inspect the files together](RESILIENCE.md#diagnose-an-interrupted-write).

Inspect the log with `--log`:

```text
1  2026-05-20T14:14:03  Create  cf1f...  (0,0,0) -> (1,1,1)
2  2026-05-20T14:14:03  Create  ca32...  (0,0,0) -> (2,2,2)
```

The C# library exposes `BeginTransaction()` returning a handle with
`Commit()` and `Rollback()`; disposing an uncommitted handle rolls back.
The Rust library exposes the same explicit flow as
`begin_transaction()`, `commit()`, and `rollback()` on the decorator.

Retention policies (`--retention`):

- `infinite` — keep every transition (default).
- `sized:<N>` — drop the oldest *applied* transitions once the live log
  exceeds N. Never drops un-applied transitions.
- `chunked:<N>:<DIR>` — archive the oldest N applied transitions into a
  rolling file inside `DIR` once the live log reaches N.

Commit modes (`--commit-mode`):

- `sync` (default) — flushes data side-effects before commit returns.
- `async` — durably persists the log first, then applies side-effects.

Recovery: on open, every committed-but-not-applied transition is
replayed against the underlying store, and every transition belonging to
a transaction that was never committed is rolled back. Recovery is
idempotent, so reopening a recovered store repeats no work.

When no transaction flag is passed, behaviour is byte-identical to the
bare CLI — no sidecar is written.

## Embedding the Libraries

Neither transactions layer is tied to the CLI's own store. Rust's
`transactions::GenericTransactionsDecorator<T, S, L>` is generic over the
doublets address type `T`, the wrapped store `S` (any
`storage::LinksStorage<T>`), and the transitions log `L` (any
`transactions::TransitionLogStore`); C#'s
`TransactionsDecorator<TLinkAddress>` is generic over the address type. The
`u32`/`uint` specialisations are what `clink` itself uses, so nothing about the
CLI changed.

Two storage backends ship in Rust:

- `LinkStorage` and the decorators above it keep links in memory and rewrite
  the whole database file on `flush()`. The rewrite writes a temporary
  sibling and renames it into place. This protects against a process
  stopping partway through a rewrite. The file save has no power-loss
  durability guarantee.
- `storage::DoubletsStorage` is a real memory-mapped `doublets::unit::Store`.
  Writes go straight into the mapping, which *is* the page cache, so a
  **process** crash cannot lose them; surviving a **machine** crash needs the
  `fsync` that `flush()` performs, and a clean drop syncs too.

Rust supports a links-backed transitions log and
`transactions::FileTransitionLog`, the append-only text journal used by the
CLI. The file journal syncs each append by default. The local CLI's import
and query pipeline syncs at transaction boundaries as described above.
Reopening the journal discards an incomplete final line before recovery.

Since a doublets store has no internal concurrency control, sharing one
database between processes needs external serialisation. Both implementations
lock a `<database>.lock` sidecar — shared for readers, exclusive for writers,
with a blocking acquire and a non-blocking try-acquire — and expose a
`StorageRevision` fingerprint (file length plus modification time) so a process
can ask whether anyone else has written since it last looked without reparsing
the database.

## Optional Version Control

Pass `--vc` (or any flag in the family) to add a version-control layer
above transactions. The decorator stores branches, tags, current-branch,
and applied-seq markers inside a second sidecar:

```text
data.versioncontrol.links
```

Operations:

- `--branch <name> [--branch-from <seq>]` — switch to a branch, creating
  it forked off `<seq>` when missing.
- `--tag <name>` or `--tag <name>=<seq>` — name a sequence number.
- `--checkout <seq|tag>` — time-travel the live store backward or
  forward to a sequence number or named tag.
- `--list-branches` / `--list-tags` — print and exit.

Switching branches rewinds (undoes) transitions that are not part of the
target branch and replays transitions that are. Checkout to seq=0
rewinds everything; checkout to a higher seq replays as needed.

When no version-control flag is passed, no `versioncontrol.links`
sidecar is created.

## Type Hierarchy

Types are ordinary links, so the query language needs nothing new for them
(#148):

- the type of a link is its source: `(v: S x)` is a value of type `S`;
- the root is the point `(Type: Type Type)`;
- a sub-type of `T` is `(S: T S)`, a value of `T` that points at itself;
- an extra parent is a pair `(p: S T2)` marked by `(m: Extends p)`.

`TypesDecorator` (C# `ITypes<T>`, Rust `Types`) walks the hierarchy:
`TypeOf`, `IsType`, `ParentsOf`, `AncestorsOf`, `IsA` and `IsOf` follow
sources and `Extends` pairs through any depth and stop on cycles. `Define`,
`Extend` and `Instance` write new types and values. The root and the
`Extends` marker are found by name by default, or passed in as any links.

## Optional Permissions

Pass `--permissions self` (rules in the data) or `--permissions rules.links`
(rules in a file of their own) to run the query as `--subject`, a link given
by index or name. Without the option nothing is checked.

1. The rules are links: a pair `(g: Subject Object)` marked by
   `(r: AllowRead g)`, `(r: AllowWrite g)` or `(r: AllowReference g)`. A subject matches `Subject`
   when it is that link or of that type; a link matches `Object` when it is
   of that type or that link. `Anything` matches everything, and write
   implies read.
2. `PermissionsDecorator` wraps the named store. Each read skips links the
   subject may not read, so they look deleted.
3. Each create, update and delete is checked before it is made. An update
   needs the right to write the link before and after it. A link the subject
   created is its own while its source is the null link, so it can still give
   it a type.
4. The store may change more than asked (merges, cascading deletes). Every
   link a write changed must be the subject's to change.
5. A reference is a right of its own (#161). A subject may refer to a link it
   may read, to itself, to what a rule `(r: AllowReference g)` covers, and to
   the `Object` of its own `AllowRead` and `AllowWrite` rules. Any other address
   answers as a missing one, and any other name as an unknown one, after the
   write check. A reference a link already holds may stay, and choosing the
   address of a new link is a reference.
6. `UndoableLinksDecorator` records the writes of the whole query. A
   `Forbidden: <operation> <link>` error, or any other error, rolls them all
   back, names included.

A served store (`--serve --permissions`) runs each connection as its own
subject. `(auth: token)` looks the token up in `--tokens` (a table of links
that keeps only the SHA-256 of each token) and switches the connection to
its subject. The design is in
[ARCHITECTURE.md](ARCHITECTURE.md#permissions).

## Composing Networks

Every layer exposes the same links contract as the store below it, so
layers stack in any order, and a remote store is one more network:

- `UnionLinks` reads many networks as one. The first member with an address
  shadows the rest, new links go to the first member, and writes go to the
  member that holds the link.
- `RemapLinks` translates addresses both ways through a map: an offset, a
  table of another system's ids, or (in JavaScript) UUIDs kept as links by
  `LinksExternalIds`.
- Permissions restrict whatever is below them. Over a union they restrict
  every member; under it, only theirs.

[COMPOSITION.md](COMPOSITION.md) lists every layer in C#, Rust and
JavaScript, every order and the test that checks it, and the scenarios each
composition serves. [`examples/composition`](../examples/composition) runs a
client joined to a served store with permissions, under UUIDs.

## Serving Over TCP and Other IPC Transports

`clink --serve ENDPOINT` keeps a database open and answers LiNo requests.
`clink --connect ENDPOINT [query]` sends one request and prints the reply.
An endpoint without a kind is a TCP `host:port`. `KIND:ADDRESS` picks any
other mechanism of [IPC transports v1](protocol/ipc-transports-v1.md) (#140):
UDP, Unix sockets, named and anonymous pipes, FIFOs, shared memory, mapped
files, files, signals, POSIX and System V message queues, mailslots,
`WM_COPYDATA` and ALPC.

- The transports are decorators under the protocol: each one hands the
  server and the client a duplex byte stream, and the protocol above it does
  not change. Stream mechanisms carry the bytes directly; shared memory,
  mapped files, files and signals use a ring region; datagram and message
  mechanisms use a reliable, ordered session.
- `--serve` repeats, so one store is served on several endpoints at once and
  every connection shares its pushes. `--forward ENDPOINT` relays each
  connection byte for byte to another endpoint without opening a database,
  so transports stack.
- `--trace` (or `CLINK_IPC_TRACE=1`) logs every transport event on standard
  error.

- A request is the same substitution expression the CLI takes. The reply is
  the list of `(before) (after)` changes. An empty request lists every link.
- Each connection has its own thread. Requests run one at a time under a
  store lock.
- The protocol is detected per message, and the reply uses the same one:
  - **Text**: UTF-8 LiNo. A line holding a single `.` ends a message, and
    leading dots are doubled.
  - **Binary**: a packet of
    [binary links notation](protocol/binary-links-notation.md) whose first
    byte is `0x10 | flags`. It continues with the number of links, or with
    section headers, and then the links themselves. Addresses are implicit,
    and a reference is 1, 2, 4 or 8 bytes wide, depending on the largest
    one.
- Numbers and strings are encoded as links by default: unary numbers and
  code-point lists under marker points. Three options change the encoding:
  - `--external-references` sends them as Hybrid external references instead.
  - `--arity 2..3` or `--arity 1..` turns lists into single links of three or
    any number of references, instead of cons chains of doublets.
  - `--packed-widths` lets each section of a packet use the narrowest
    references its links need.

The wire format and its golden vectors are specified in
[protocol/binary-links-notation.md](protocol/binary-links-notation.md). The
design notes are in [case-studies/issue-105](case-studies/issue-105/README.md).

## Browser Runtime

The WebAssembly workbench uses the Rust query processor in the browser.

1. The `rust/wasm` `clink-wasm` crate compiles with `wasm-pack`.
2. `Clink#execute(query, optionsJson)` parses JSON options.
3. `LinkStorage::in_memory` keeps links and names in memory for the page
   session; it is the CLI's store without a file, so the browser and the CLI
   give the same results.
4. The Rust query processor applies the LiNo query.
5. The result returns formatted output and a structured `links` array.
6. React renders the output and links network.
7. The app mirrors the snapshot into `doublets-web` `UnitedLinks`.

Supported browser options are:

- `before`
- `changes`
- `after`
- `trace`
- `autoCreateMissingReferences`
- `structure`

The browser session is intentionally in-memory. Closing or resetting the page
clears the local database.

## Errors and Tracing

`--trace` enables verbose diagnostic output in the CLI implementations. It is
useful when debugging parser decisions, validation failures, matched solutions,
and write operations.

Common failures include:

- Malformed LiNo syntax.
- Missing references without `--auto-create-missing-references`.
- `--structure` requested for a link that does not exist.
- Import lines that are not two-value link definitions.
- Store archives that are cut short or are not doublets of link addresses.
- Multiple trigger commands such as `--always` and `--once` in one C# command.
