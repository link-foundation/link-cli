# Versioned links network migrations

A service deploying a new schema needs to rename relations and backfill links
in its binary store and export an updated LiNo snapshot. Before this change,
`--migrate up` was unknown. Restoring a version-control tag could also discard
writes made after a deployment.

The migration runner calls the ordinary LiNo query processor. It records
changes to address, source, target, and name from the state before and after
each step. Rollback compares the recorded after-images with the current
store and checks references and uniqueness before committing. This lets a
later write survive a rename rollback and prevents removing a backfilled
link that acquired a new reference. Deleting or merging an existing link
requires an authored reverse query.

The transaction journal records the migration history with the row writes
under the same owner and commit decision. Journal compaction carries forward
the last committed migration state when ordinary history expires.

The [runnable example](../../../examples/migrations/README.md) starts from a
fresh store and demonstrates the original use case. CLI integration tests in
Rust, C#, and JavaScript cover manual and automatic opening, range failures,
later writes, and journal retention. The JavaScript recovery test reopens a
store after staging data and history with and without a commit decision.

The [cross-runtime experiment](../../../experiments/issue-209/verify-cross-runtime.sh)
alternates Rust and JavaScript on the same files, then compares their LiNo
exports with C# using its own mapped store format.

Playwright ran the same family-links query in both workbench versions. The
rendered links and counters matched. The heading and accessible name now use
“links network.” [Before](screenshots/workbench-before.png) ·
[After](screenshots/workbench-after.png)
