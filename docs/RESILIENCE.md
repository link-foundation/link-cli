# Sharing and recovering a links network

For a new local project, use one database path on local disk. Run every
writer with **`--transactions`**. Keep the default synchronous commit, OS
lock and 30 second wait. For example, from an empty directory with a recent
Rust, C# or Node.js 26+ `clink`, run

```sh
clink --db work.links --transactions '() ((draft: draft draft))'
clink --db work.links --transactions --lock-status
clink --db work.links --transactions --trace --after
```

For many small requests, let one process own the store for its lifetime.
Start it with `clink --db work.links --transactions --serve 127.0.0.1:8080`.
Use a client such as `clink --connect 127.0.0.1:8080 '(count: ())'` instead of
opening files behind the server. Keep it private and configure authentication
and permissions before exposing a service. A compound LiNo mutation has one
transaction decision. Separate requests can interleave.

| Situation | What to use | Limit or cost |
| --- | --- | --- |
| Several local CLI processes | Same paths, lock family, flags and compatible file format across all clients. Use synchronous transactions on every invocation that needs recovery. | The writer holds all locks through save. Waiting writers reload the latest files. A held server lock can exhaust the wait. |
| Several threads | One staged engine per journal. Share the engine, begin a separate session per operation and close it on every exit. | Default serializable revision validation can reject an edit after another commit. Sessions and raw mutable decorators have one owner. |
| Different hosts | Send requests to an owner, or use the [cluster engine](ENGINE-CLUSTERS.md) with an atomic coordinator. | Availability depends on the owner or coordinator and the network. |
| One owner of disposable data | Bare CLI, optionally `--no-lock` **only** when the application excludes all other readers, writers and maintenance. Memory stores for scratch data. | No transaction replay. Overlapping owners can lose successful writes. Migrations require locking. |

## Keep the whole store together

- The CLI always defaults to locking. History remains opt-in for existing
  bare invocations. A bare export does not run journal recovery. Stick to
  your original `--transactions-file`, `--vc`, trigger and policy settings.
  Give each database a distinct stem and directory. Reserve the entire set
  of filenames for it, including names, locks, temporary files and journals.
  Keep data and names separate from the journal. Avoid file symlinks,
  hard-link aliases, different mount paths and renaming an open store.
- Conventional and explicit journals, version metadata, trigger stores and
  separate token and permission stores participate in the same lock order.
  A read that may initialize token files needs exclusive access. With a
  conventional journal the CLI reserves both `work.transitions.log` and
  the old `work.transitions.links` path before checking for an import.
  `--lock-status` accepts the same flags
  as a write and prints each holder. On contention inspect the owner first.
  Leave live locks alone. Once the wait expires, a lock acquisition failure
  is safe to retry. Check the journal before retrying an ambiguous write.
- All processes must agree on `--lock flock` or `--lock pid`. Older Node.js
  runtimes default to PID directories. Choose one supported family explicitly
  across mixed runtimes. PID directories have stale-owner and namespace
  limits. Prefer one server when filesystem lock semantics are uncertain.
  Keep .NET file locking enabled. All three ports read the [standard text
  and binary formats](DATABASE-FILES.md). C# converts text rows to binary
  on write. Use a names sidecar when sharing files. C# rejects inline names.
  The [mixed writer example](../examples/binary-compat/README.md#concurrent-transactional-writers)
  checks the same journal from all three processes.
- Before a file copy, stop all owners and copy the **whole directory** plus
  any external side stores and archives as one unit. Restore into an empty
  directory and check names, counts and recent writes there. For live staged
  engines use [online backup](ENGINE-BACKUP.md) to an empty destination and
  reopen that copy. Replication also propagates bad application writes.

## Diagnose an interrupted write

1. Fence writers and save a copy before opening a suspect file. Check free
   space and file permissions. Use the same CLI and storage options as the
   writer. Run `clink --db work.links --transactions --trace --log` on a
   working copy. This command can repair files. Diagnostics go to stderr.
2. An incomplete final line or a sequence of trailing zero-damaged records
   is removed and synced on open. Trace reports the path and byte count.
   The lock, repair and version operations tolerate a broken trace stream.
   Check requested output separately before relying on an export.
   Recovery uses recorded decisions to replay committed work or undo
   unfinished changes. A second healthy open should report no tail repair.
3. An interior NUL, invalid UTF-8 or contradicting decisions require
   investigation. Preserve the bytes. Restore a verified backup to a separate
   path and compare exports. Never drop a damaged line to force a successful
   open. The CLI transition stream lacks the staged engine's revision
   checksums. No tail scanner can identify every possible complete bad write.
4. If legacy import fails, check that `work.transitions.links` and
   `work.transitions.names.links` came from the same backup. Import stops
   if even one row lacks its journal entry. Keep both files and restore a
   matching pair before attempting conversion again. An explicit
   `--transactions-file` must point to a dedicated journal. Conversion
   replaces a recognized legacy journal in place. If both old and new
   journals survive a crash, cleanup requires a valid text journal that
   starts with every old entry in order. Later valid entries are allowed.
   Trace reports any tail repair during this check. Preserve both files
   if they disagree and verify the history before resuming writes.
5. For a **staged engine journal** follow [check, recover and repair](ENGINE-RECOVERY.md).
   Inspect the valid prefix of each copy. An ahead replica can restore a
   missing suffix. Conflicting histories require reconciliation. Keep the
   damaged backup and verify the recovered revision before resuming.
   Staged revision logs and CLI transition logs use different formats.

## Edit a fork or join two stores

For an isolated edit on a small staged database, the helper creates a
temporary memory fork, begins a session, applies the callback once, commits
privately and merges into the parent. Leave commit and cleanup to the helper.

```rust
let revision = parent.fork_and_merge(|draft| {
    draft.set_name(2, Some("reviewed".into()))
})?;
```

```csharp
var revision = await parent.ForkAndMergeAsync(draft =>
{
    draft.SetName(2, "reviewed");
    return Task.CompletedTask;
});
```

```js
const revision = await parent.forkAndMerge(async (draft) => {
  await draft.setName(2n, 'reviewed');
});
```

The example assumes row 2 exists. The parent checks its constraints and
uses its own flush policy. Independent edits and identical final rows merge
automatically. Divergent changes to one address, including concurrent
allocation of that address, fail without publishing a partial merge.
Review the conflicting row and reapply a decision explicitly. A three-way
merge validates changed rows. Use a serializable parent transaction for a
decision that depends on other rows staying unchanged.

For large, long-running or resumable edits, use an [independent branch](ENGINE-STRATEGIES.md#branches-and-merge-recovery)
with its own durable journal. Save the merge base with both database
identities at fork and after each successful merge. Keep the branch and
base on conflict. For historical navigation within a CLI store use `--vc`,
`--branch` and `--checkout`.

To see two stores together without copying them, run
`node examples/composition/client-and-server.mjs path/to/clink`. The client
connects to separate processes, remaps remote addresses out of the local
range and composes `UnionLinks` over the connections. It creates a local
draft referencing remote news, then the server refuses a forbidden edit.
Reserve disjoint ranges for future growth too. Each owner enforces its own
permissions and commit boundary. See [composition](COMPOSITION.md).

## Tune performance or distribute writes

Start with serializable sessions and request durable flush from your log.
Use Rust `FileTransitionLog::open_exclusive`, C# `FileCommitLog`, or a
persistent JavaScript adapter that implements durable flush. Set
`require_durable_flush`, `RequireDurableFlush` or `requireDurableFlush`
respectively. This rejects a volatile adapter. Enforce reference or naming
constraints when your data requires them.

- Batch related edits in one transaction. For independent sessions use
  [group commit](ENGINE-GROUP-COMMIT.md) to share a flush. For point reads
  try [read-set validation](ENGINE-VALIDATION.md). For hot rows consider
  [bounded pessimistic waits](ENGINE-PESSIMISTIC.md). Measure waits,
  conflicts, flush latency and replay time with your data before changing
  storage, indexing or retention policies. The [strategy table](ENGINE-STRATEGIES.md)
  lists interchangeable layers.
- Retry only a known rejection with a fresh snapshot and a bounded budget,
  and only if the operation is safe to replay. On a lost response or failed
  flush, check the operation's identity and durable outcome first. Keep
  external effects out of retried callbacks.
- With a fixed primary and one replica, require **two acknowledgements**
  for a synchronous staged commit. Keep copies in independent failure
  domains. Fence the old primary before promotion. Acknowledgements count
  copies and provide no election. Async catch-up can lose recent writes on
  primary loss. The [four-writer test](../rust/tests/engine_resilience_tests.rs)
  exercises the two-copy policy locally.
- For disconnected writers use [causal replicas](ENGINE-CAUSAL-REPLICAS.md)
  with distinct authors and address reservations. Decide how to handle
  concurrent values before projecting them. [Object storage](OBJECT-STORAGE.md)
  has separate replication policies, including active-active last-writer
  selection, tombstones and anti-entropy.

Run [the process example](../examples/concurrent-writers/README.md) with
`--transactions --commit-mode sync` on the intended filesystem before
deployment. See the [investigation and validation matrix](case-studies/issue-248/README.md).
