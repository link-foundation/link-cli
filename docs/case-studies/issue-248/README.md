# Sharing a links network without losing writes

[Issue 248](https://github.com/link-foundation/link-cli/issues/248) ·
[PR 249](https://github.com/link-foundation/link-cli/pull/249) ·
[Evidence and commands](../../../dev/log/issues/248/pulls/249/README.md) ·
[Operator guide](../../RESILIENCE.md)

## Incident and failure model

The [incident that prompted this review](https://github.com/link-assistant/hive-mind/pull/4377)
concerns tasks with access to the same SQLite files. Its reproduction
deliberately writes an invalid header and exercises recovery. That establishes
the impact of damage. It cannot establish that two ordinary SQLite clients
corrupt the file. The proposed remedy gives each task a consistent snapshot,
merges against a baseline and keeps a failed fork.

SQLite documents how [inconsistent locking, aliases, hot journal loss and
copying live files](https://www.sqlite.org/howtocorrupt.html) can defeat
recovery. [WAL](https://sqlite.org/wal.html) permits concurrent readers and
a single writer on the same host. Its [backup API](https://www.sqlite.org/backup.html)
can take a live snapshot. Our normal CLI stores data, names and optional
history separately. A rename can publish one file atomically while leaving
those files at different revisions. A backup must capture a consistent set.
A file lock, a transaction decision and a backup solve different failures.

Consider two workers that read revision 7, allocate the same free address,
then publish independently. Unique temporary filenames still allow the second
save to erase the first. Holding a common lock from **before open through
save** makes the second worker read the new state. A process killed after
a partial save still needs a journal. A mistaken but committed deletion
needs a separate history or backup. The tests below distinguish these cases.

## Findings and reproduction

1. [PR 197](https://github.com/link-foundation/link-cli/pull/197) serialized
   CLI owners of the same database. Its lock set assumed derived side stores
   belonged exclusively to that database. Hold the conventional journal's
   PID directory lock, then start a transactional writer with a zero wait.
   It succeeded because it only checked the database path. An owner that
   enables migrations or triggers while another waits can also change the
   required lock set. All ports now compute the actual journal, version and
   trigger paths and recheck them under lock. If the set grows they drop
   the old locks and reacquire in global order before opening. The set grows
   monotonically over a finite list of paths.
2. On a disposable named store, point `--transactions-file` at the database
   itself. The legacy importer could interpret the database as a historical
   journal, replace it and later overwrite the journal at checkpoint. The
   trace in [validation.txt](../../../dev/log/issues/248/pulls/249/validation.txt)
   records identical input and output paths. All three journal openers
   reject normalized overlap with data and names before conversion. This
   includes the compaction copy removed at open, the temporary import
   file and the legacy names store deleted after a successful conversion.
   A healthy text journal can still share a stem with its data file.
   Reserve the whole directory. Hard links or aliases across mounts can
   still defeat pathname-based checks.
3. [Rust](https://github.com/link-foundation/link-cli/pull/241) and
   [C#](https://github.com/link-foundation/link-cli/pull/243) had gained a
   request transaction. In JavaScript, submit
   `(() ((data: data data) (sync: sync sync)))` through a transactional
   `LinksSessions`. Six transitions had six transaction IDs. Reject the
   sixth append and earlier edits survived. A request now owns a decision
   through the trigger and version decorators. Read-only requests leave
   no marker. Refusal restores names, rows and session ownership. An
   uncertain commit finishes the same decision where possible and suppresses
   success and notifications. The client must check the durable outcome.
4. A single JavaScript read could leave unfilled bytes in the suffix buffer.
   Interpreting them as disk contents could truncate good records. Read
   until full or fail before truncation, and write complete entries in the
   journal and archives. All ports retain automatic suffix repair, report
   the byte count on demand and reject interior NULs during replay. Append
   three unterminated bytes and reopen twice with `--trace`. Only the first
   open should report a repair. Keep a copy before opening damaged media.

## Follow-up verification

The [review request](https://github.com/link-foundation/link-cli/pull/249#issuecomment-7868299452)
asked for another pass over the entire inventory below. Rechecking the
opening sequence, import paths and failure handling on `c867384e` exposed
three gaps. The [reproduction results](../../../dev/log/issues/248/pulls/249/follow-up.txt)
cover the following cases.

- Before discovering a conventional legacy journal, reserve its path
  alongside the text journal. An owner of the old store could otherwise
  write during conversion. Also take an exclusive lock when a separate
  token store needs initialization. Rust may leave it in memory until a
  write, so the shared-reader test explicitly saves a complete store.
- An arbitrary links file could pass the old format check. Opening a missing
  names sidecar produced zero entries. Checking whether every entry was
  already present then succeeded for *any* target and removed the source.
  Require a names sidecar, recognizable transaction history and valid
  entries before cleanup or conversion. Validate with the same parser as
  recovery. C# reads a private view so validation itself cannot convert a
  text store. Sync the published directory entry before unlinking the old
  files on platforms with directory sync. The interrupted-import tests use
  actual transaction markers and still check both partial and complete copies.
- Trace writes after lock acquisition could throw before the caller received
  a release handle. Version commands could also fail after changing state.
  Use best-effort writes for optional messages. Node can report a stream
  error after `write` returns, so process diagnostics use a Console with
  `ignoreErrors` bound to the process streams. Bun and Deno can bypass
  redirected streams with the global console. The [runtime tests](https://github.com/link-foundation/link-cli/actions/runs/50498552108/job/155816509909)
  caught this when the validator and relay wrote outside captured stderr.
  The Linux [mixed writer check](../../../examples/binary-compat/mixed-writers.mjs)
  directs both streams to `/dev/full`, then requires each CLI to reopen the
  store immediately and read the saved tag. Normal result output still
  uses the requested stream directly.

Two other [CI failures](../../../dev/log/issues/248/pulls/249/follow-up.txt)
on `fa820abe` exposed assumptions in the tests.

- The interrupted-import test split lines on LF and treated CR in Windows
  line endings as journal data. Check both encodings on every OS through
  the production reader and compare the entire file byte for byte.
- The [checkpoint run](https://github.com/link-foundation/link-cli/actions/runs/50498552252/job/155819440255)
  exhausted its 30 polls with no leader after a pause. The member logs
  confirm loss of contact with the paused peer, but cannot distinguish a
  split vote from a delayed round. With [etcd's defaults](https://github.com/etcd-io/etcd/blob/v3.7.3/server/embed/config.go#L533-L534)
  and [Raft's randomized election clock](https://github.com/etcd-io/raft/blob/v3.7.0/raft.go#L2053-L2055),
  two rounds can take 3.8 seconds. Keep ten ticks per election and use
  50 ms ticks for the loopback failover tests so three rounds fit the
  original polling window. Sample the live group together and check both
  term and leader before proceeding. Recheck leadership before each cut.
  Keep the [partition scenarios](../../ENGINE-CLUSTERS.md#reproduce-verification)
  on the original clock and never retry a mutation to mask a failed election.

[Patch coverage](https://github.com/link-foundation/link-cli/pull/249#issuecomment-7865416123)
pointed to the C# empty-name check. Each general log reader skips unnamed
links. With one valid sequence marker and a second unnamed row, all three
importers accepted a target containing just the marker and removed the
source. Import now accounts for **every** row before checking the target.
[Regression results](../../../dev/log/issues/248/pulls/249/follow-up.txt)
cover both conversion in place and cleanup beside an existing journal.
Ordinary reads keep their existing behavior.

When both journals survived an interrupted import, cleanup opened the
text file, checked set membership and closed the handle. A second open
reported zero repaired bytes even if the first open had discarded a torn
tail. A copy with an invalid sequence marker after the original records
could also pass the membership check. The three implementations now
return the first handle and its repair count. They compare the imported
prefix in order, then run recovery validation on the full text history
before deleting either source file. This allows valid later appends and
preserves the original if entries were reordered or recovery fails.

The dependency audit again found only the two coverage constraints below.
The [standalone resolver check](../issue-219/README.md#reproduce-the-cargo-conflict)
also failed on the latest released runner. A local fork would leave the
released-runner requirement of issue 219 unmet.

## Requirements, design choices and checks

| Request | Alternatives and implementation plan applied in this PR | Evidence and limits |
| --- | --- | --- |
| Test and recommend a process-safe configuration | Compare shared file owners with one server. Serialize local CLI owners and use synchronous transactions for recoverable data. Use the server to amortize opens. | CLI store lock suites, [Rust and JS contention](../../../js/server/test/differential/store-lock.test.mjs) and [three concurrent ports](../../../examples/binary-compat/mixed-writers.mjs) check names, decisions and reopened data across both file formats. |
| Review stability and thread safety throughout | Separate mutable per-owner state from shared engines. Share only synchronized publication and use one session per edit. Check exceptional exits and concurrent forks. | Source inventory below, engine session, journal, branch and corruption suites, plus the four-worker test. |
| Safe defaults, automatic conflict handling and a fast path | Wait and reload by default. Keep serializable staged validation. Merge disjoint or identical row edits automatically. Reject divergent address reuse. Silent last-writer selection can change references. Explicit `--no-lock` is for externally exclusive owners only. | [Guide](../../RESILIENCE.md), [#94 R9 and R17](../issue-94/README.md) preserve optional history, and #210 preserves plain read-only export. No new history files for bare users. |
| Keep safe operation simple and efficient, with replaceable implementations | Group transitions per request and scan only the journal suffix on open. Inject log, flush, replication and validation strategies. Choose group commit before relaxing durability. | Six transitions now share one decision. [Strategy costs](../../ENGINE-STRATEGIES.md) cover full snapshots, deltas and indexing. This is a count of decisions, with no universal latency claim. |
| Recheck previously closed issues and merged work | Cross-reference outcomes with requirements, case studies, current code and release evidence. Reproduce suspected gaps and supply the missing JS request boundary. | Historical audit below. |
| Check distributed reliability | Use a fenced primary for fixed replicas or atomic generation checks for multiple publishers. Test ambiguous publication and stale primary restoration. | [Cluster tests](../../../rust/tests/engine_cluster_tests.rs) and [file replica test](../../../rust/tests/engine_resilience_tests.rs). |
| Update every dependency and report upstream defects | Audit declared versions and locks. Update compatible dependencies and remove the obsolete standalone Secretlint preset. Reproduce any resolver block and check the existing report. | 94 stale entries cleared. Two coverage pins remain blocked, detailed below. |
| Simplify fork and merge | Add one-call private edits in Rust, C# and JS. For resumable work preserve a durable branch and merge base. Avoid replaying an arbitrary callback. | Engine branch tests exercise callback failure and concurrent edits. The parent validates publication. Memory forks copy the current state. |
| Verify virtual joins | Compose existing remote clients, address remapping and union. Preserve per-store authorization. | [Live example](../../../examples/composition/client-and-server.mjs) created a local draft referring to remote news and received a forbidden update. There is no cross-owner transaction in a union. |
| Automatic repair and diagnostics | Repair only a recognizable damaged suffix, count bytes, fail closed for interior damage and check replicas for staged recovery. | Corruption, compaction, short-read, alias, trace and second-open tests. |
| Preserve data, external research, alternatives and a single delivery | Capture the issue, related work, history, registry results and test extracts beside this study. Link practical steps from each package. | [Evidence directory](../../../dev/log/issues/248/pulls/249/README.md) and [PR 249](https://github.com/link-foundation/link-cli/pull/249). |

## Ownership and distributed review

The initial production source inventory covered 255 Rust core and CLI files, four
WASM files, 214 C# library and 22 CLI files, 65 JS client and 141 server
files and the three workbench JS/JSX files. We looked for shared mutable
state, unsafe boundaries, file writers, publication order and recovery.
This is a risk review and targeted fault testing. It cannot rule out every
race in every adapter or filesystem.

- CLI stores, decorators, permission views, subscription buffers and undo
  logs have one owner. A single JS event loop still permits interleaving
  across awaits. The request boundary here is synchronous. Keep browser
  bindings within their owning instance. C# thread-local disposal state
  does not synchronize a shared session.
- The Rust IPC ring relies on single-producer/single-consumer ownership
  and atomic publication. Windows handles and mappings require lifetime
  discipline. Adding more writers to one ring violates that contract.
  IPC transports requests to the owner. It does not lock the database.
- Staged engines serialize publication and validate snapshots. Caches,
  checkpoints, SQLite, sorted runs and physical LSM adapters also depend
  on the underlying store's generation and flush semantics. Reject
  volatile storage when durable flush is required. Check constraints
  on the merged parent, including uniqueness across disjoint edits.
- In the file replica test four threads start from the same base behind
  a barrier. Two exclusive file logs must acknowledge every decision.
  After the seed and four edits the files agree at revision five. Removing
  a complete record from the primary leaves a plausible but stale log.
  Reopen refuses publication. Repair preserves that prefix, restores the
  acknowledged revision from the replica and verifies all four names.
  This models storage failure locally. It cannot test network partitions
  or independent power loss.
- [etcd guarantees](https://etcd.io/docs/v3.6/learning/api_guarantees/)
  distinguish strict serializability for KV operations from asynchronous
  watches. Our [cluster adapter](../../ENGINE-CLUSTERS.md) compares every
  selected generation, including read dependencies. Fault tests cover
  lost replies and coordinator failure. Reopen to determine the outcome
  before replay. For disconnected writers, [Automerge](https://automerge.org/docs/reference/documents/conflicts/)
  illustrates deterministic selection while retaining concurrent values.
  Our [causal replicas](../../ENGINE-CAUSAL-REPLICAS.md) need independent
  author identities and address reservations. [Object storage](../../OBJECT-STORAGE.md)
  uses its own tombstones, conflict policies and anti-entropy. None of
  these mechanisms turns an arbitrary network mount into a local lock.

## Historical audit and release constraints

The [closed history](../../../dev/log/issues/248/pulls/249/history.tsv) has
92 completed issues, 85 merged PRs, 45 closed unmerged PRs and one
explicitly declined request (#17). The following groups account for the
completed issues. Check the [requirements register](../../REQUIREMENTS.md)
and linked studies for per-feature behavior.

| Area | Issues | Evidence checked |
| --- | --- | --- |
| Basic edits, names, patterns, types, import and output | 1–16, 19, 20, 22–27, 65, 73, 77, 110, 112, 128–130, 200 | CLI examples, golden fixtures, named and pinned types, import atomicity and query tests |
| Ports, architecture, access and transports | 63, 67, 92, 98, 105, 108, 140, 147–153, 161 | Three implementations, parity declarations, IPC and server tests, permissions, triplets and GraphQL |
| Storage, durability and deployment | 94, 102, 138, 194, 195, 199, 209, 210, 216, 218, 225, 226 | Mapped reopen, staged strategies, writer and recovery suites, migrations, object storage, unit storage and request handling |
| Release, docs and CI quality | 69, 71, 75, 79, 82, 84, 86, 88, 96, 111, 117, 134, 136, 165, 172, 181, 207, 220, 239 | Workflows, release assets, package contents, Pages, badges and packaged Cargo.lock audit |
| Dependency history | 58, 100, 104, 176, 189, 191, 193, 201, 204, 211, 215, 219, 224 | Live registry audit, cargo-audit installation and coverage constraint |

Unchecked historical task lists in #66, #81, #85, #89, #179, #181 and
#182 prompted publication checks. Pages responded successfully, the README
contains version badges, and both NuGet package indexes include 5.1.0 and
5.6.2. The release includes both package assets. The C# workflow checks
package exclusions. This checks current artifacts and controls without
replaying past releases. The earlier request-boundary ports left a real
behavioral difference despite a clean feature inventory.

The initial five CI runs on the placeholder commit all stopped at the
JavaScript layout assertion about the root `.gitkeep`. Removing it allowed
the stage to run. The separate registry comparison went from 94 outdated
entries to zero unaccounted entries. Between the first audit and
[CI on the first implementation](https://github.com/link-foundation/link-cli/actions/runs/50470714339/job/155731162654),
`smallvec` 1.16.7 was published. Both Cargo locks now include it.
The [next registry check](https://github.com/link-foundation/link-cli/actions/runs/50475102884/job/155746584839)
found `taiki-e/install-action` v2.91.5, published after the local audit.
The Rust, security and WASM workflows now pin its commit.

The [next dependency failure](https://github.com/link-foundation/link-cli/actions/runs/50515528587/job/155869232194)
reported `lino-arguments` 0.6.0. Its [new option](https://github.com/link-foundation/lino-arguments/pull/53)
lets the Rust library opt out of loading the host's working-directory files
before `main`. With 0.5.0 a child launched in a directory with a synthetic
`.lenv` setting saw it before parsing any arguments. The
[startup test](../../../rust/tests/cli_environment_tests.rs) now checks that
the host environment stays intact through `Cli::parse_from` and that
`Cli::parse` still loads both files before the CLI starts worker threads.
Inherited values take precedence over `.lenv`, then `.env`.

The lockfile review also exposed an audit gap. The `windows-sys` table
spans a multiline feature array. Reading one line at a time skipped the
direct requirement, and a lockfile refresh alone could not move it across
incompatible version ranges. The audit now joins those lines. Both lockfiles
use 0.101.0 for the direct dependency. Transitive users with older requirements
keep their compatible versions. [Verification](../../../dev/log/issues/248/pulls/249/follow-up.txt)
compares all five tracked Cargo manifests against a second parser.

The exact-all-updates requirement
remains **blocked** for WASM coverage. The latest published
`wasm-bindgen-test` 0.3.80 pins `minicov =0.3.8`.
[Cargo rejects 0.3.9](../../../dev/log/issues/248/pulls/249/minicov.txt).
The [last runner that accepts 0.3.9](../issue-219/README.md) requires
downgrading the bindings from 0.2.130 to 0.2.127.
The two runtimes target different LLVM profile layouts. The existing
[upstream report](https://github.com/wasm-bindgen/wasm-bindgen/issues/5496)
covers both. Keep the matching Rust 1.98.1 compiler for coverage only.
When the upstream constraint permits LLVM 23, upgrade both together and
verify the actual WASM branch report and author-fencing assertions before
removing the pins. Production builds follow stable Rust.
