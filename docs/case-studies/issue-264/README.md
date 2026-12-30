# crates.io environment mismatch in issue 264

At `c47b3af2`, only the two Rust publishers declared `environment: release`.
The authentication preflight could not read the environment variable, so
it used `CARGO_TOKEN`. The verification dispatch requested an OIDC token
without the environment configured on crates.io. The preflight job also
granted OIDC permission on PRs despite the script returning early.
The [3.8.1 upload](https://github.com/link-foundation/link-cli/actions/runs/52782868721/job/163407713331)
predated the switch and cannot prove the new publisher works.

The [authentication-only dispatch on main](https://github.com/link-foundation/link-cli/actions/runs/52837576472)
reproduced this on the same revision. GitHub issued a JWT, then crates.io
returned HTTP 400 at line 45 of the run log because the JWT omitted the
required `release` environment. No upload ran. A new dispatch must use a
revision of `main` containing the corrected workflow.

Run `node --test .github/scripts/crates-workflow.test.mjs` against the old
workflow to reproduce all four failures. The tests check the environment
and branch, isolate advisory runs, execute the confirmation with and
without a mock credential and check both upload guards. The workflow
policy tests also check token selection. Only a disabled gate can select
a stored token. The [verification procedure](../../ci-cd/troubleshooting.md#verify-cratesio-authentication-on-main)
distinguishes exchange, scope check and upload.

A search for both Cargo secret names found only `rust.yml` consuming them
as GitHub secrets in this repository. The standalone helpers
`.github/scripts/crates-publish-preflight.mjs` and
`rust/scripts/publish-crate.rs` also accept both environment variables.
`release-preflight.mjs` receives the selected token as
`CARGO_REGISTRY_TOKEN`. This inventory cannot rule out external consumers.
Neither fallback was removed.

For npm, [attempt 2](https://github.com/link-foundation/link-cli/actions/runs/52792450480/attempts/2)
passed the trusted publisher exchange, skipped the existing server version
0.3.2 and downloaded its tarball anonymously. The anonymous check also
passed locally from `js/server` with
`bash ../../.github/scripts/verify-public-npm-package.sh`.
The server workflow already uses OIDC with provenance for a new version.
The lookup regression test covers an existing version, E404 and E503.
The trust tests distinguish package visibility from a missing publisher
mapping and a registry outage. A successful skip cannot prove a new upload.
