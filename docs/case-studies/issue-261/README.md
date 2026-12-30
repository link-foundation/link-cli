# CI/CD review for issue 261

[Issue](https://github.com/link-foundation/link-cli/issues/261) · [Pull request](https://github.com/link-foundation/link-cli/pull/263) · [Evidence and verification logs](../../../dev/log/issues/261/pulls/263/README.md) · [Full run archives](archives/runs)

## Timeline and decisions

Times are UTC. Line numbers refer to decompressed GitHub CLI logs. The issue named 18 runs spanning two commits, with four failures. The five initial PR failures have a separate cause. The [job snapshots](../../../dev/log/issues/261/pulls/263/jobs) record the tested SHAs, individual outcomes and links to Actions.

| Date in December 2026 | Evidence | Finding and action |
| --- | --- | --- |
| 19, 18:56 | 50526628849 L1252, 50526631962, `bc629ce` | Both succeeded. The second zizmor pass ran offline because only the first step received a GitHub token. Supply the same read-only token to both. |
| 19, 20:19 | 50535087036 L166, `51f4b82` | npm rejected the server's OIDC exchange. Anonymous metadata also returned 404. See the registry boundary below. |
| 19, 20:19 | 50535087215 L7689 and L17380 | Linux unexpectedly connected to a supposedly closed port. Windows lost the HTTPS connection during CreateBucket. The terminal gate correctly failed. Investigate these independently. |
| 19, 20:19 | 50535087031 L1936–2019, 50535087097 L2665–2680, 50535087134 L1204, 50535087174 L12933 | Successful builds still emitted diagnostics. See the warning inventory. DeepClient, IPC, JavaScript and JS client had no failing steps. |
| 28, 13:02–15:42 | 52300604884, 52318586591, 52328691573 L3911–3918 and L9479 | Crash and link checks passed. Scheduled Security tried to reserve an existing JavaScript TRAP key for the same SHA. Python extraction also reported a missing dynload path. |
| 29, 13:24 | 52530100116 L1149–1261 | The live registry comparison correctly failed with 101 stale entries and two documented holds. A later local comparison had 92 stale entries. Resolve against the current registries and verify again. |
| 30, 03:43–04:34 | 52673206387, 52673316051 attempts 1–3, 52679949753 L168 | Dependabot's pip run succeeded. A separate Cargo PR's JS server job got no macOS arm64 host on three attempts. The retry limit correctly surfaced the capacity failure. |
| 30, 08:07–08:12 | Issue opened, PR draft `a1daece7`, 52709602620 L939 | A generated root `.gitkeep` violated the repository layout test. Each of the five runs failed at the shared stage. Removing that file fixes the cause. The layout rule stays intact. [Existing report](https://github.com/link-assistant/hive-mind/issues/4186). |

## Reproduction, alternatives and tests

### Transport failures

The old refusal test stopped an ephemeral listener, then tried to connect after any other listener could take the port. A second bind even succeeded against a bound, non-listening .NET socket on Linux. Hold the client end of a live loopback connection instead. Its peer and source port stay allocated until the refusal assertion completes. The C# test also attempts a competing bind. The same lifetime issue affected both JS client refusal cases, including IPv6. See `ConnectingToAClosedPortIsAnIoError` and `js/client/test/ipc-platform.test.mjs`. A fixed port or a retry would leave the race.

The Windows client observed a reset. The log has no peer-side error. An empty S3 request and response both wrote a body after announcing length zero. [SslStream](https://github.com/dotnet/runtime/blob/release/10.0/src/libraries/System.Net.Security/src/System/Net/Security/SslStream.IO.cs#L998-L1008) handles empty writes differently on [Windows](https://github.com/dotnet/runtime/blob/release/10.0/src/libraries/System.Net.Security/src/System/Net/Security/SslStreamPal.Windows.cs#L47) and [Unix](https://github.com/dotnet/runtime/blob/release/10.0/src/libraries/System.Net.Security/src/System/Net/Security/SslStreamPal.Unix.cs#L21). An extra encrypted record may still be unread when the peer closes. The recording stream reproduced writes of 57 and 0 bytes before the change. Both directions now use one writer that omits the empty record. No request is retried. The exact sequence behind the historical reset remains uncertain.

A server also used to rebuild its certificate context on every connection. Validate it once before accepting clients. Keep the [Schannel key handling](https://learn.microsoft.com/en-us/dotnet/core/extensions/sslstream-troubleshooting) and certificate validation. The missing-key test requires startup failure without a peer. The CLI HTTPS test creates a bucket, writes, reads and rejects an untrusted connection. Set `LINK_S3_TLS_TRACE=1` or Actions variable `CI_VERBOSE=true` for connection phase, exception types and HRESULT on a future failure. Default logs omit this trace. No credential or HTTP payload is logged.

### Runner recovery

[Attempt 1](../../../dev/log/issues/261/pulls/263/attempt-1.tsv), [2](../../../dev/log/issues/261/pulls/263/attempt-2.tsv) and [3](../../../dev/log/issues/261/pulls/263/attempt-3.tsv) show empty runner names and zero steps for the same leg. Each job has a hosted-capacity annotation. Node 22 and 26 received macOS hosts. Request one macOS allocation, run clean installs for all three versions and retain Linux and Windows coverage. This reduces demand. GitHub still controls capacity.

[GitHub's failed-jobs rerun](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) includes unrelated failed jobs. A partial jobs page, unexplained cancellation, failed gate checkout or stale attempt could therefore replay a real failure. Check distinct job IDs against every page's total, require hosted annotations, and recognize prerequisite propagation by both failed step and error annotation. Recheck live attempt and newest branch/event run. Preserve the three-attempt ceiling. Use `UNACQUIRED_JOBS_VERBOSE=1` for diagnostics. The offline Python cases and JS gate tests exercise positive and negative decisions. A generic transport retry library such as [Octokit's retry plugin](https://github.com/octokit/plugin-retry.js) cannot classify these job outcomes.

### Release and dependency checks

- Use `GITHUB_TOKEN="$(gh auth token)" node .github/scripts/check-latest-dependencies.mjs` to reproduce the registry audit. Refresh declarations and locks in every reported graph, including examples, tooling and the standalone Rust reproducer. The final audit checked 270 declarations plus lockfiles. Direct Node.js 20 and 22 setup inputs in an intermediate revision correctly triggered the latest-tool check. The macOS job now takes these from the same compatibility matrix as Windows and Linux. The main test runtime follows current Node.js. Rust 1.98.1 and minicov 0.3.8 remain constrained to WASM coverage by [wasm-bindgen #5496](https://github.com/wasm-bindgen/wasm-bindgen/issues/5496). Keep the scheduled check and main tracking issue active.
- The server release did not require `binary-compat`. A green terminal status after publication would be too late to protect a release. Require cross-language database compatibility before the npm writer. The workflow regression test checks this dependency.
- [Secretlint 15](https://github.com/secretlint/secretlint/releases/tag/v15.0.0) rejects the old synthetic classic token as an invalid checksum. Retain the recommended rules and use an assembled fine-grained fixture. Require the specific GitHub rule to fail each tar and gzip case. Invalid archives still fail separately.

### Registry boundary

An anonymous GET for `https://registry.npmjs.org/@link-foundation%2flink-cli-server` returned 404 while the client returned 200. This cannot distinguish an absent package from a private one. A package owner must make the server public or arrange its first public publish and authorize `link-foundation/link-cli`, workflow `js-server.yml`, under [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/). Then run `gh workflow run js-server.yml --ref main -f verify_trusted_publishing=true`. This verifies the exchange without uploading. Only the owner can finish registry setup. The main preflight continues to fail with the exact recovery command until then. PRs validate package contents without publish credentials. Mocked 401/403/404, availability and successful exchange cases cover the diagnostic paths.

## Warning inventory

| Signal | Treatment |
| --- | --- |
| Six rustdoc warnings | Fix private, unresolved and redundant links. Run the same docs build with warnings denied. |
| Two unused dependencies in release script tests | Serialize the actual release payload in tests and check the JSON keys and values. |
| Yanked pin-project-lite in wasm-pack's installation graph | Use the [install-action manifest](https://github.com/taiki-e/install-action/blob/fe39cc19c8f6b1bc171c48a13a5da942d7cdecbd/manifests/wasm-pack.json) and the same pinned binary in all four workflows. |
| Immutable TRAP key and Python extractor lookup | Disable TRAP cache writes as in the Rust, JS and Python templates. Supply the repository's Python version before extraction. Keep full analysis and SARIF gates. |
| Container useradd exceeded SYS_UID_MAX | Retain UID 10001 and the data directory with a non-login account in the regular UID range. |
| Expected storage warnings | Lifecycle expiry, aborted uploads, unavailable peers and healed shards are exercised by fault and lifecycle scenarios. Keep these observable. |
| Tool advisories | Node 26 emits an experimental FFI notice for native file locks. cargo-llvm-cov labels branch coverage unstable. Dependabot's image rehash skips its multi-certificate bundle. Retain actual lock tests and branch measurements. These advisories can recur until the respective tools change. No blanket warning filter was added. |

## Requirement and template coverage

The issue has no sub-issues or follow-up requirements at intake. The scope covers passing and failing runs, missing gates, retry false positives, template comparison, upstream reports, application of the [Hive Mind guidance](https://github.com/link-assistant/hive-mind/blob/main/docs/CI-CD-BEST-PRACTICES.md) and a single PR. The sections above tie observations to changes and checks. The [comparison](../../../dev/log/issues/261/pulls/263/templates/comparison.tsv) compares every blob against main at `51f4b828`. For workflow and CI candidates it additionally compares adjacent word pairs against 349 local inputs. A high Dice score identifies shared text. Semantic decisions still depend on the commands, triggers and gates.

| Priority | Files / CI candidates / workflows | Practices and disposition |
| --- | --- | --- |
| Rust | 396 / 117 / 9 | Reuse single-writer cache policy, complete job classification, fragments, warning gates and locked tools. [Stale attempt report](https://github.com/link-foundation/rust-ai-driven-development-pipeline-template/issues/354). |
| JS/TS | 584 / 167 / 9 | JavaScript first, lock audits, npm preflight, anonymous package verification and release prerequisites. [Partial pages](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/401) and [latest run](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/410) already reported. |
| C# | 376 / 120 / 6 | Preserve changesets, clean SARIF, SDK setup, NuGet gates and merge checks. Reported [mixed retries](https://github.com/link-foundation/csharp-ai-driven-development-pipeline-template/issues/152) and [cache writers](https://github.com/link-foundation/csharp-ai-driven-development-pipeline-template/issues/153). |
| Python | 355 / 107 / 8 | Check the aggregator step, audit locked Python tools and lint helper scripts. [Partial pages](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/231) already reported. |
| Java | 217 / 35 / 4 | Preserve bounded runner recovery and terminal checks. Reported [mixed retries](https://github.com/link-foundation/java-ai-driven-development-pipeline-template/issues/56). |
| C/C++ | 557 / 118 / 7 | Apply single-writer principle, hosted runner evidence and complete audits. Reported [mixed retries](https://github.com/link-foundation/cpp-ai-driven-development-pipeline-template/issues/83). |

The 17 guide principles map to existing and revised gates as follows.

1. Scope optional jobs by paths. Required JavaScript, Rust and C# entry points must always report.
2. Keep 900-line notices and 1000-line limits, formatters and static checks (principles 2–4).
3. Verify the JavaScript stage and fixture receipts before compiled stages. Keep parity acknowledgements explicit (5).
4. Use release fragments, fresh merge simulation, local hooks, automated release writers and concurrency queues (6–10).
5. Scan tracked and compressed evidence, validate documentation, preserve native container builds and lint workflows (11–14).
6. Check live dependencies, prove registry access before mutation and separate external drift from product failures (15–17).

Language-specific publishing tasks for Maven, PyPI, desktop apps and vcpkg have no matching release target here. Only the reusable policies apply. No new publishing credential or automatic PR age policy is introduced.
