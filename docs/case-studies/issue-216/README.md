# Issue 216: links networks as S3-compatible object storage

Issue: https://github.com/link-foundation/link-cli/issues/216 ("Ensure we fully support
associative storage as S3 storage compatible storage"). Pull request:
https://github.com/link-foundation/link-cli/pull/217.

This folder holds:

- `README.md` (this file): the requirements, the solution chosen for each one, the plan and the
  evidence that each requirement is met.
- [`research.md`](research.md): the online research behind it, with a source URL next to every
  fact. It covers the S3 API, MinIO, the other S3-compatible systems, RAM disks, deployment
  targets, LFS, what Deep (deep-foundation) needs, and the client tools.
- [`features-spec.md`](features-spec.md): the shared specification of versioning, tags, bucket
  configurations, policies, CORS, lifecycle, active-active replication, erasure coding, the LFS
  sidecar and TLS, which the Rust, C# and JavaScript `clink` implement byte for byte.

The user documentation is [`docs/OBJECT-STORAGE.md`](../../OBJECT-STORAGE.md).

## 1. Issue summary

link-cli stores links networks. The issue asks for the same store to be served as S3-compatible
object storage, so that any S3 tool and any project that uses S3 (Deep first of all) can keep
files in it. It names several ways to store the data:

- links and files together on an LFS volume (link-foundation/lfs);
- a process with a links data file and a folder for the files;
- RAM disks.

It also names several ways to run it: with or without Docker, on Docker Swarm, minikube and
Kubernetes. Storage must be distributable, both synchronously (one transaction) and
asynchronously. Everything must be configurable, optional and built from decorators. The issue
also asks for this case study.

## 2. Restated requirements

| ID | Requirement (issue wording in quotes) |
|----|---------------------------------------|
| R1 | "Fully support associative storage as S3 storage compatible storage": a links network served over the S3 API, usable by standard S3 clients (AWS CLI, SDKs, boto3, rclone, hasura-storage). |
| R2 | "Combined links + files storage as https://github.com/link-foundation/lfs (directly on disk, as efficient journalled file system + database)". |
| R3 | "We should be able to test that in RAM disks and so on." |
| R4 | "Also as process + links data files + folder for actual files." |
| R5 | "Also inside docker container and without." |
| R6 | "Support for docker swarm, mini kube, k8s and so on." |
| R7 | "See also different ways to support it like minio and other S3 compatible storage system do that." |
| R8 | "Distributed storage of both links and files (sync (in a single transaction) and asynchronous)." |
| R9 | "Support everything https://github.com/deep-foundation will ever need (and for all other similar projects or any project and need)". |
| R10 | "Everything must be configurable, optional, constructed from decorators and so on." |
| R11 | Collect the data in `./docs/case-studies/issue-216`, research online, list every requirement, propose solutions and plans for each, and check existing components and libraries. |
| R12 | "Plan and execute everything in this single pull request". |
| R13 | Implied by the repository rules ([`docs/PARITY.md`](../../PARITY.md)): a `clink` feature exists in the Rust, C# and JavaScript implementations, or is marked as not applicable to a language with a reason. |

The review of the first version of the pull request
([comment](https://github.com/link-foundation/link-cli/pull/217#issuecomment-7319408608) of 2026-12-01)
turned the items of its "Not done" list into requirements, and added three more:

| ID | Requirement (review wording in quotes) |
|----|----------------------------------------|
| R14 | "Active-active (multi-primary) replication and erasure coding ... should be added." |
| R15 | LFS in C# and JavaScript: "bindings must be requested in links-fs in a style of interfaces/APIs we use in link-cli. So in links-fs we have minimal turing complete bindings, so in link-cli we are fully capable of accessing them all." |
| R16 | "S3 versioning, bucket policies, CORS, lifecycle and tagging ... all basic expected from S3 features, should be implemented here also." TLS and ACLs, the other basic features of the old list, are included. |
| R17 | "Double check our CI/CD checks that we use all the latest versions of all dependencies (enforced), and we update to all the latest dependencies we have at the moment." |
| R18 | "Binary compatibility of files produced in C#, JavaScript, Rust and so on, so we should be able create database file with C# and reopen it in Rust and vice versa, we can report all issues to dependencies we need, and still implement here temporary workarounds." |
| R19 | "Nothing should be defered or delayed. The scope is the entire repository, every change in one place should also be applied in all places in the codebase and docs. Ensure all CI/CD checks pass." |

## 3. Existing components and libraries

The full survey, with sources, is in [`research.md`](research.md), sections 2, 3 and 6. In short:

| Component | What it shows | Used how |
|-----------|---------------|----------|
| MinIO (Go, AGPL-3.0, archived in 2026) | `xl.meta` metadata next to the data, small objects inlined, erasure coding, synchronous and asynchronous bucket replication | Design reference. Deep runs a 2023 MinIO image, so a `clink` endpoint can replace it. |
| Garage (Rust, AGPL-3.0) | Separate metadata and data directories, pluggable `db_engine`, configurable `consistency_mode` and replication factor | Model for the `sync`, `sync:N` and `async` replication setting. |
| SeaweedFS (Go, Apache-2.0) | Filer with more than twenty interchangeable metadata stores | Model for "the catalog is a decorator". |
| versitygw (Go, Apache-2.0) | Stateless S3 front end over interchangeable backends and metadata stores | Model for the `ObjectStore` and `BlobStore` seams. |
| Ceph RGW (C++, LGPL) | Bucket index as a key-value map, head object plus tail objects | The bucket index is the closest analog to the links catalog. |
| JuiceFS, Zenko CloudServer, OpenStack Swift s3api, RustFS | Metadata engine plus object data; an in-memory backend for tests; a list of the S3 calls that are worth supporting | `S3DATA=mem` inspired the RAM modes; Swift's list shaped the supported operations. |
| LFS, crate [`links-fs`](https://crates.io/crates/links-fs) 0.21.1 (Unlicense) | A journalled volume where links and file bytes commit in one transaction; `MemDevice` for RAM; `lfs resize` | Used directly, as the optional Rust backend (R2). |
| AWS SDKs, AWS CLI, boto3, rclone, s3cmd | Default 2025+ clients send `aws-chunked` bodies with checksum trailers | The server accepts them, so clients work with their default settings (`research.md` section 8). |
| hasura-storage (Deep) | Uses PutObject, GetObject with Range, presigned GET, DeleteObject and ListObjects v1, all path-style with region `no-region` | The minimum surface for R9, exercised by the smoke test. |

No library was taken for the S3 protocol itself. The Rust crates that exist (`s3s`, the AWS SDK)
pull in an async runtime and many dependencies, while `clink` is synchronous and has to be
ported to C# and JavaScript too. The S3 front end (SigV4, SigV2, `aws-chunked`, checksums, XML)
is therefore written in each language. The three implementations share one specification, each
has a store-contract conformance suite, and CI drives all three with the same boto3 smoke run,
replicating from one language to another.

## 4. Solutions and plan per requirement

| ID | Solution | Where |
|----|----------|-------|
| R1 | `clink --serve ADDR --s3` serves the store over HTTP. It covers buckets, objects (Range, conditional reads and writes, copy, multi-delete), ListObjects v1 and v2, and multipart uploads. It checks SigV4 and SigV2, in headers and presigned URLs, signed and unsigned `aws-chunked` bodies, and CRC32, CRC32C, CRC64NVME, SHA-1 and SHA-256 checksums in headers and trailers. It supports path-style and, with `--s3-domain`, virtual-hosted addressing. Versioning, tags, policies, CORS, lifecycle and ACLs are R16. | `rust/src/object_storage/{api,http,sigv4,sigv2,digest,xml,time,server}.rs`, the JavaScript `js/server/src/s3-*.js` and the C# `ObjectStorage/` |
| R2 | `--s3-volume IMAGE` puts the catalog links and the bytes on one LFS volume, so a whole S3 request is one journal commit. `--s3-blobs lfs:IMAGE` keeps the links in `--db` and the bytes on an LFS volume. The image is a file or a raw partition; `--s3-volume-size` sets its size. | `rust/src/object_storage/lfs.rs` |
| R3 | `--s3-blobs memory`, `--s3-volume memory` (LFS `MemDevice`), or any mode on a tmpfs (`/dev/shm`, Docker `--mount type=tmpfs`, Kubernetes `emptyDir: {medium: Memory}`). | `compose.ram.yml`, `k8s/memory`, `smoke-all-modes.sh` |
| R4 | The default mode: `--db s3.links` holds the links network (buckets, objects, metadata, uploads) and `s3.links.objects/` holds one file per distinct content, named by its SHA-256. `--s3-blobs dir:PATH` moves the folder. | `rust/src/object_storage/{catalog,blob}.rs` |
| R5 | Without Docker: the `clink` binary under any supervisor, which stops cleanly on `SIGTERM`. In Docker: a multi-stage `Dockerfile` that runs as user 10001, with an entrypoint that reads `*_FILE` secrets. | `examples/object-storage/deploy/Dockerfile` |
| R6 | Compose files (one node, RAM, replicated), a Swarm stack with Swarm secrets, and Kustomize overlays (StatefulSet on a PVC, RAM `emptyDir`, replicated) for any Kubernetes, including minikube and kind. | `examples/object-storage/deploy/` |
| R7 | The survey in section 3 and `research.md`. | `research.md` |
| R8 | `--s3-replica URL` (any S3 endpoint) with `--s3-replication sync`, `sync:N` or `async`. Sync writes the replicas first and commits on the primary last. If too few replicas acknowledge, or the primary fails, the replicas are repaired back and the request fails, so one request is one transaction across the nodes. Async commits on the primary and catches up on the maintenance tick. Repair queues, a full reconcile pass and read failover keep the replicas consistent. Compare-and-swap writes (`If-Match`, `If-None-Match: *`) let clients build their own transactions. | `rust/src/object_storage/{replicated,client}.rs` |
| R9 | Everything hasura-storage needs (`research.md` section 7.5), presigned URLs in both signature versions, region-agnostic signing, and a documented swap for the `minio` service of Deep's compose file. The full multipart and listing surface covers rclone, AWS CLI sync and the SDKs. | `docs/OBJECT-STORAGE.md`, "Client settings" |
| R10 | Every part is an optional decorator behind a trait or interface: `ObjectStore` (`LinksObjectStore`, `LfsObjectStore`, `S3ClientStore`, `ReplicatedObjectStore`) and `BlobStore` (directory, memory, LFS). The catalog takes any links store, so every other links decorator of `clink` (`--transactions`, engines, version control) applies to it. Every setting is a flag or an environment variable. | `rust/src/object_storage/mod.rs`, `docs/OBJECT-STORAGE.md` "Using it as a library" |
| R11 | This folder. | `docs/case-studies/issue-216/` |
| R12 | One pull request (#217). | |
| R13 | The same flags, link layout, hidden keys and banner in Rust, C# and JavaScript (argument errors are worded by each CLI's parser), checked by the same boto3 smoke run against each implementation and by a cluster that mixes them. The C# and JavaScript LFS modes go through the Rust sidecar (R15). This is recorded in `parity/features.json`. | `parity/features.json`, `js/server/test/s3-*.test.mjs`, the C# tests |
| R14 | Active-active: `--s3-peer URL` on every node. Every client write is stamped (`clink-modified`, `clink-origin`), applied locally and forwarded; the newest stamp wins on every node, deletes leave tombstones, failed forwards are queued and retried, and a periodic anti-entropy pass pushes newer entries both ways. Erasure coding: `--s3-erasure K+M --s3-shard SPEC...`, a Reed-Solomon `BlobStore` decorator over any K+M blob stores (folders, RAM, LFS, any S3 bucket), with checksummed shard frames, decoding from any K shards, read repair and a periodic scrub. Both formats are in `features-spec.md` sections 3 and 5, with a shared test vector. | `rust/src/object_storage/{multiprimary,erasure,objblob}.rs`, the JavaScript `js/server/src/s3-{multi-primary,erasure}.js`, the C# `ObjectStorage/` |
| R15 | Filed [link-foundation/lfs#5](https://github.com/link-foundation/lfs/issues/5), which asks for a minimal, complete C ABI with NuGet and npm packages in the style of link-cli's own interfaces: volume (format, open, commit, close, stats), files and folders (lookup, attributes, create, read, write, list, rename, remove) and links (create, update, delete, get, count, each), with error kinds and cross-binding image tests. Until it ships, the C# and JavaScript `clink` serve `--s3-volume` and `--s3-blobs lfs:` through the Rust `clink` as a sidecar (`--s3-lfs-clink` or `CLINK_LFS_CLINK`), so the LFS modes work in all three and use the same images. | `features-spec.md` section 6 |
| R16 | `FeatureObjectStore`, a decorator over any store, keeps versions, delete markers, tags and bucket configurations as hidden objects (`.clink/…`), so every backend and every kind of replication carries them. The API checks bucket policies (IAM JSON with `Allow`/`Deny`, principals, actions, resources and the common conditions), answers CORS preflights and adds CORS headers, runs lifecycle rules on the maintenance tick, and answers ACL requests as AWS does with "bucket owner enforced". `--s3-tls-cert`/`--s3-tls-key` serve HTTPS, and `--s3-tls-ca` adds the CAs for outgoing `https://`. | `features-spec.md` sections 1, 2, 4 and 7; `rust/src/object_storage/{features,api_features,policy,cors,lifecycle,tags,tls,front}.rs`, the JavaScript `js/server/src/s3-{feature,policy,cors,lifecycle,tags}.js`, the C# `ObjectStorage/` |
| R17 | `.github/scripts/check-latest-dependencies.mjs` (the `Dependencies` workflow, on every pull request and daily) compares every declared version with its registry: Cargo, NuGet and npm packages, both lock files, GitHub Actions, the Node.js, .NET, Python and Rust toolchains, the .NET target frameworks, the pre-commit hooks, the Docker base images, and the runner labels of every workflow against the [runner-images](https://github.com/actions/runner-images) table. It fails while anything is behind, unless a `# held back:` comment links an open issue. Everything was updated to the latest release, including the runners (ubuntu-26.04, macos-26; #220). Two pins are held back by #219, because `wasm-bindgen-test` requires `minicov =0.3.8` and the coverage toolchain with it (reported upstream as wasm-bindgen#5496). | `.github/scripts/check-latest-dependencies.mjs`, `.github/workflows/dependencies.yml` |
| R18 | Rust and JavaScript read and write the C# `UnitedMemoryLinks<uint>` file and keep the format they opened; the C# CLI reads text rows and converts them when it writes. All three build the same binary file from the same links and free list. The JavaScript unit store was brought to platform-trees 0.3.6 balancing (#218). | `docs/DATABASE-FILES.md`, `rust/src/united_links_file.rs`, `js/server/src/united-links-file.js`, `csharp/Foundation.Data.Doublets.Cli.Library/TextLinksFile.cs` |
| R19 | Every change exists in all three implementations, the docs, the parity manifest, the changelogs and CI; the shared checks run against every implementation. | this pull request |

## 5. Evidence

| ID | Verified by |
|----|-------------|
| R1 | Rust unit tests (`rust/src/object_storage/tests*.rs`: signatures, chunked bodies, checksums, XML, listings, multipart) and CLI tests (`rust/tests/cli_s3_tests.rs`). `examples/object-storage/s3_smoke.py` drives the server with boto3, covering presigned GET, Range, multipart, copy and multi-delete. |
| R2, R3, R4 | `examples/object-storage/smoke-all-modes.sh` runs the smoke test (with the R16 features) against every mode: links + files, links + RAM, links + LFS blobs, LFS volume, LFS volume in RAM, erasure coding and TLS, then syncs a folder with the AWS CLI when one is installed. CI runs it in the `Every storage mode (boto3)` job of `.github/workflows/object-storage.yml`. The LFS tests in `rust/src/object_storage/lfs/tests.rs` remount a volume, check that a crash keeps the last commit, and check that a full volume fails the request without damaging the store. |
| R5, R6 | `examples/object-storage/deploy/smoke-deploy.sh` deploys each target and drives it with boto3. CI runs it for `compose` (data survives a restart), `ram`, `replicated`, `swarm`, and on a kind cluster for `k8s-base` (data survives a pod restart), `k8s-memory` and `k8s-replicated`. |
| R8 | `rust/src/object_storage/tests/replication.rs` covers sync quorum, rollback after a failed write, async catch-up, reconcile after downtime and read failover. The `replicated`, `swarm` and `k8s-replicated` deployments check that a write reaches every replica. |
| R9 | The smoke test makes the same calls as hasura-storage: PutObject, GetObject with Range, presigned GET, DeleteObject, ListObjects v1, path style and region `no-region`. |
| R13 | `node parity/check-parity.mjs` in the JavaScript stage of CI; the JavaScript and C# test suites; and the `ports` job of `.github/workflows/object-storage.yml`, which runs `smoke-all-modes.sh` against the C# `clink` with a JavaScript replica and against the JavaScript `clink` with a C# replica, including the LFS modes through the Rust sidecar and a check that they are refused without it. |
| R14 | The `Mixed-language cluster (TLS, active-active, erasure)` job runs `examples/object-storage/cluster.sh` with a Rust, a C# and a JavaScript node: writes on every node, concurrent writes to one key, a delete and versioning converge (`s3_cluster.py`); a stopped node catches up after its restart; then erasure coding 2+1 with each shard on a server of another language keeps an object readable after a shard server stops, and the scrub writes the lost shard back. `smoke-all-modes.sh` checks erasure coding over folders and RAM and the scrub after a lost folder in each language. Unit tests in each language check the multi-primary merge rules and the coder against `examples/object-storage/erasure/vector.json`, produced by `reference.py`. |
| R15 | [link-foundation/lfs#5](https://github.com/link-foundation/lfs/issues/5) is filed. The `ports` job serves `--s3-blobs lfs:`, `--s3-volume IMAGE` and `--s3-volume memory` from the C# and JavaScript `clink` through the Rust sidecar. |
| R16 | `examples/object-storage/s3_features.py` drives versioning (versions, delete markers, suspend), object and bucket tags, bucket policies (an anonymous Allow, an explicit Deny that binds the owner too, a refused condition), CORS preflight and headers, ACLs and, with `S3_SMOKE_LIFECYCLE=1`, lifecycle expiry; `s3_smoke.py` runs it against every mode and every language, and over TLS. Unit tests in each language cover the policy evaluator, the XML of each configuration and the lifecycle rules. |
| R17 | `node --test .github/scripts/check-latest-dependencies.test.mjs` covers every parser, the held-back rule and the runner table. The `Dependencies` workflow passes on this branch with only the two #219 pins held back. |
| R18 | `examples/binary-compat/matrix.mjs` runs all six writer/reader pairs for a plain database and an S3 catalog; the `binary-compat` job of `.github/workflows/js-server.yml` runs it in CI. Unit tests read a fixture written by the C# CLI in Rust (`united_links_file.rs`) and JavaScript (`united-links-file.test.mjs`), and `TextLinksFileTests.cs` reads text rows in C#. |
| R19 | The `ports` and `cluster` jobs run the same scripts against all three implementations; `node parity/check-parity.mjs` checks the parity manifest; the docs (README, `docs/OBJECT-STORAGE.md`, `docs/ARCHITECTURE.md`, `docs/REQUIREMENTS.md`, `js/server/README.md`) and the Rust and C# changelogs describe the same features. |

### Local verification and its limits

Before pushing, everything above was run in the development sandbox. It has Docker, but:

- its Docker daemon runs with `--live-restore`, which Docker Swarm refuses, so the `swarm` target
  was run inside a `docker:dind` container (with `--storage-driver vfs`), where all of its
  checks passed;
- it cannot start nested Kubernetes: kind stops at "could not find a log line that matches
  Reached target Multi-User System", and k3s stops at "failed to evacuate root cgroup". Locally,
  the three Kubernetes overlays were checked by rendering them with `kubectl kustomize`. The real
  deployment test runs in CI on a kind cluster (the `Container image (k8s)` job).

## 6. Not done, and why

Nothing that the issue or the review asks for is deferred. Two parts are
workarounds by design, and `docs/OBJECT-STORAGE.md` "Limits" explains them:

- LFS in C# and JavaScript goes through the Rust `clink` as a sidecar until
  links-fs ships the bindings asked for in
  [link-foundation/lfs#5](https://github.com/link-foundation/lfs/issues/5);
  then the sidecar can be replaced without changing the image format.
- Active-active replication resolves concurrent writes by last writer wins,
  so the nodes' clocks must be kept in sync (NTP), as in any last-writer-wins
  system.
- Two pins in the experimental WebAssembly coverage build stay one release
  behind: `minicov =0.3.8` and the Rust toolchain whose LLVM it supports.
  Every `wasm-bindgen-test` release requires `minicov =0.3.8`, so they are held
  back by #219 (reported upstream as
  [wasm-bindgen#5496](https://github.com/wasm-bindgen/wasm-bindgen/issues/5496)),
  and the Dependencies check fails again as soon as #219 is closed.
