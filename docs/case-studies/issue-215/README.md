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

The fix updates `lucide-react`, Vite, and its React plugin in the web
workbench, `boto3` in the object storage example, and `rustls` in the Rust
manifest. Both Cargo lockfiles also pick up the compatible `anstream`,
`anstyle` family, `colorchoice`, and `pin-project-lite` releases. The
updated `anstyle` crates resolve to the existing `windows-sys` 0.61.2,
which their dependency ranges accept. The audit reports the WebAssembly
coverage pins under the existing open blocker. [Coverage blocker](https://github.com/link-foundation/link-cli/issues/219)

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
