# Issue 211 – Dependencies check failing on main

The November 28, 2026 scheduled audit ran in enforcement mode against
`cb3f722f`. It found that `js/package.json` and `js/package-lock.json` still
used `lucide-react` 1.82.0 after 1.83.0 was published. Both entries appeared
in the failure table at lines 1087–1088 of the downloaded workflow log.
[Scheduled audit](https://github.com/link-foundation/link-cli/actions/runs/46152337030/job/141001630826)

Commit `d582c378` updated the workbench manifest and lockfile to 1.83.0 through
PR #212. The subsequent push audit of `8d2d957b` checked 185 declared versions
and all tracked Cargo lockfiles without reporting any outdated entries.
[Dependency update](https://github.com/link-foundation/link-cli/commit/d582c378) · [Push audit](https://github.com/link-foundation/link-cli/actions/runs/46208257169)

The setup commit for PR #214 added a root `.gitkeep` that failed the
repository-layout test in the shared JavaScript stage. The failed stage
prevented the Dependencies job from reaching the registry checks. PR #214
removes that placeholder so the audit can run in enforcement mode on the PR.
[Initial Dependencies run](https://github.com/link-foundation/link-cli/actions/runs/46209383945) · [PR #214](https://github.com/link-foundation/link-cli/pull/214)

Run the audit from the repository root at `cb3f722f` to reproduce the
dependency failure and on the PR branch to verify the update. It uses live
registries, so newer releases can change the results.

```sh
CHECK_DEPENDENCIES_MODE=enforce node .github/scripts/check-latest-dependencies.mjs
```

Run the layout test at `d6fe0756` to reproduce the placeholder failure and on
the PR branch to verify its removal.

```sh
node --test --test-name-pattern='generated evidence stay out' js/test/repositoryLayout.test.mjs
```

On November 29, 2026, after `main` was merged in at `04ab3072`, the PR audit
found `lucide-react` 1.84.0 in the registry. The workbench manifest and
lockfile still used 1.83.0. A local audit later that day also found
`Platform.Data.Doublets` 1.0.1. The C# library and both issue-100 evidence
projects still used 1.0.0. This PR updates all five entries and adds a C# patch
changeset. The C# solution builds, all 3,575 C# tests pass and the enforcement
audit passes locally.
[PR audit](https://github.com/link-foundation/link-cli/actions/runs/46235305982/job/141260036569)
