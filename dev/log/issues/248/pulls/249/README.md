# Evidence for [issue 248](https://github.com/link-foundation/link-cli/issues/248) and [PR 249](https://github.com/link-foundation/link-cli/pull/249)

Collected on 2026-12-19 against main `309adcd9`, the first PR implementation
`c5845a51` and follow-up checks after review of `05d6d7b9` and `c867384e`.
See the [case study](../../../../../../docs/case-studies/issue-248/README.md)
for interpretation, external references and the requirement inventory.

- [Issue](issue.json) and [linked incident response](hive-mind-4377.json)
  contain GitHub CLI snapshots. The issue had no comments or sub-issues.
- [History](history.tsv) lists GitHub numbers, outcomes and titles. The
  paginated closed issues endpoint also includes pull requests. A closed
  unmerged proposal alone supplies no evidence of delivery.
- [Before](dependencies-before.txt) and [after](dependencies-after.txt)
  show the registry audit with `CHECK_DEPENDENCIES_MODE=enforce` and
  `node .github/scripts/check-latest-dependencies.mjs`. [Cargo output](minicov.txt)
  shows a lockfile attempt with only the coverage pin changed to
  `=0.3.9` in a scratch copy pointing back to the same sources, followed
  by [isolated checks with the older runner](../../../../../../docs/case-studies/issue-219/README.md).
- [Review follow-up](follow-up.txt) includes the seven further failing tests,
  the three-port diagnostic failure reproduction and the fresh registry check.
- [Validation](validation.txt) contains selected lines from the five initial
  failed-job logs, failing probes, focused tests and coverage summaries.
  Line numbers in the first section are relative to `gh run view --log-failed`.
  Local paths were shortened. The ignored Rust journal test is the child
  entry point invoked by a parent test. The client suite has conditional tests.

## Reproduce from the repository root

Use a disposable working directory for data. Build the Rust binary first
or point `CLINK_RUST` to an existing debug build. Run one suite at a time.

```sh
npm --prefix js run lint
npm --prefix js run test:js
node parity/check-parity.mjs --base origin/main
node --test js/server/test/session-transactions.test.mjs js/server/test/main-store-lock.test.mjs
npm --prefix js/server run test:coverage
(cd js/client && node --test --test-concurrency=1 --experimental-test-coverage --test-coverage-include='src/**' --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 test/*.test.mjs)
npm --prefix js/client run typecheck
cargo test -j1 --manifest-path rust/Cargo.toml --all-features \
  --test cli_store_lock_tests --test session_transactions_tests \
  --test engine_branch_tests --test engine_recovery_tests \
  --test engine_resilience_tests --test file_log_corruption_tests \
  --test engine_cluster_tests --test engine_journal_tests \
  --test engine_session_tests -- --test-threads=1
dotnet test csharp --filter 'FullyQualifiedName~CliStoreLockTests|FullyQualifiedName~ServerTransactionTests|FullyQualifiedName~TransactionsJournalCompactionTests|FullyQualifiedName~EngineBranchTests' -m:1
CLINK_RUST="$PWD/rust/target/debug/clink" node --test js/server/test/differential/store-lock.test.mjs
node examples/composition/client-and-server.mjs "$PWD/rust/target/debug/clink"
node examples/binary-compat/mixed-writers.mjs
cargo test -j1 --manifest-path rust/Cargo.toml --all-features \
  --test transactions_journal_compaction_tests --test file_log_corruption_tests \
  --test diagnostic_output_tests --test cli_store_lock_tests -- --test-threads=1
dotnet test csharp --filter 'FullyQualifiedName~CliStoreLockTests|FullyQualifiedName~TransactionsJournalCompactionTests|FullyQualifiedName~DiagnosticOutputTests' -m:1
dotnet test csharp --filter 'FullyQualifiedName~CliStoreLockTests|FullyQualifiedName~CliMigrationsTests' -m:1 --collect:'XPlat Code Coverage;Format=json'
```
