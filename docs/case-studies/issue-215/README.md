# Issue 215 – Dependencies check failing on main

The November 29 enforcement audit reported five stale entries across the
workbench and C# projects. The November 30 audit reported six entries for
`platform-trees` and `sha2`. The December 1 audit reported 13 entries
across the workbench, Cargo manifests and lockfiles, and GitHub Actions
pins. The failure tables start at lines 1091, 1095, and 1094 of the
respective full run logs. [November 29 audit](https://github.com/link-foundation/link-cli/actions/runs/46270570389) · [November 30 audit](https://github.com/link-foundation/link-cli/actions/runs/46465137985) · [December 1 audit](https://github.com/link-foundation/link-cli/actions/runs/46771764205)

By `c3c910d2`, changes on `main` had resolved those entries. Its next
push audit passed in report mode and listed 27 newer entries at lines
1133–1163 of the full run log. Running the enforcement audit on the PR
setup commit `6532b9f7` reproduced those 27 entries and exited with
status 1. [Push audit on main](https://github.com/link-foundation/link-cli/actions/runs/46969363196)

The dependency refresh updates `lucide-react`, Vite, and its React plugin in
the web workbench, `boto3` in the object storage example, and `rustls` in the Rust
manifest. Both Cargo lockfiles also pick up the compatible `anstream`,
`anstyle` family, `colorchoice`, and `pin-project-lite` releases. The
updated `anstyle` crates resolve to the existing `windows-sys` 0.61.2,
which their dependency ranges accept. Both PRs prepared the same versions,
and PR #221 merged them into `main` first. [Dependency refresh in PR #221](https://github.com/link-foundation/link-cli/pull/221)

The merge closed the local issue referenced by the two WebAssembly
coverage pins. The published `wasm-bindgen-test` 0.3.80 still requires
`minicov` 0.3.8, whose coverage format requires the LLVM 22 toolchain
provided by Rust 1.98.1. The audit requires an open issue for each
exception, so both comments now point directly to the open upstream
issue. [Downstream issue](https://github.com/link-foundation/link-cli/issues/219) · [Upstream blocker](https://github.com/wasm-bindgen/wasm-bindgen/issues/5496)

The same enforcement run also found the newly published `links-fs` 0.22.0.
The branch updates the native Rust package and lockfile to that version.
[links-fs release](https://github.com/link-foundation/lfs/releases/tag/v0.22.0)

The PR stayed open after its checks passed because `main` received the
`rust-v3.6.1` release commit, and the hosted merge rejected the out-of-date
branch. The December 3 scheduled audit on that release commit failed on
the same entries this branch fixes: the two pins citing the closed
issue #219 and `links-fs` 0.22.0. The failure table starts at line 1127
of the full run log. On December 4, merging `main` and running enforcement
locally found 13 newer entries: `cargo-llvm-cov` 0.9.3,
`taiki-e/install-action` v2.90.13, `lucide-react` 1.87.0, `prettier`
3.10.2, and `rustls` 0.23.48 across the workflows, manifests, and
lockfiles. The branch updates all of them. [December 3 audit](https://github.com/link-foundation/link-cli/actions/runs/47037703087)

`rustls` 0.23.48 deprecates `rustls::crypto::ring::default_provider()`,
because _ring_ does not support post-quantum key exchange. The Rust CI
compiles with `-D warnings`, so Clippy and coverage rejected the three
calls in `rust/src/object_storage/tls.rs`. The branch replaces the
deprecated provider instead of allowing the warning. `rustls` and the
test-only `rcgen` now use the aws-lc-rs provider, which rustls
recommends. With that provider, S3 HTTPS handshakes negotiate
`X25519MLKEM768`. The _ring_ provider in the same release negotiates
`secp384r1` instead. A new unit test,
`handshakes_use_post_quantum_key_exchange`, asserts the post-quantum
group. [rustls 0.23.48 release](https://github.com/rustls/rustls/releases/tag/v%2F0.23.48) · [Failed Rust CI](https://github.com/link-foundation/link-cli/actions/runs/47257000387)

The Rust CI run for that change passed every step but still ended
cancelled. `Test (windows-2025)` hit its 45-minute `timeout-minutes`
limit during the last cleanup step. The `main` run on the `rust-v3.6.1`
release commit was cancelled the same way. In the last four runs, the
Windows lib test binary took 1163–1385 seconds, versus 27–53 seconds on
Linux and 156–219 seconds on macOS. Most of that time goes to the 16
native LSM crash-cut tests, which reopen a store at every file-system
boundary. Together with the cache restore and test build, the Windows job
takes 38–45 minutes. The branch raises the job limit to 60 minutes, and
the workflow policy test ceiling to match, without removing any tests.
[Cancelled Rust CI](https://github.com/link-foundation/link-cli/actions/runs/47261352134)

Run the enforcement audit from the repository root on the setup commit
and on the updated branch. It uses live registries, so its output can
change as releases are published.

```sh
CHECK_DEPENDENCIES_MODE=enforce node .github/scripts/check-latest-dependencies.mjs
```

The setup commit also added a root `.gitkeep`. The repository layout test
failed on that file in the common JavaScript stage, before the hosted
audit could query the registries. Run the existing layout test on both
commits to verify its removal.

```sh
node --test --test-name-pattern='generated evidence stay out' js/test/repositoryLayout.test.mjs
```
