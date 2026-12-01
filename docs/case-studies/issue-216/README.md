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
| R1 | `clink --serve ADDR --s3` serves the store over HTTP. It covers buckets, objects (Range, conditional reads and writes, copy, multi-delete), ListObjects v1 and v2, and multipart uploads. It checks SigV4 and SigV2, in headers and presigned URLs, signed and unsigned `aws-chunked` bodies, and CRC32, CRC32C, CRC64NVME, SHA-1 and SHA-256 checksums in headers and trailers. It supports path-style and, with `--s3-domain`, virtual-hosted addressing. Configuration sub-resources that are not supported (versioning, policies, CORS, lifecycle, tagging) are answered with `501 NotImplemented`. | `rust/src/object_storage/{api,http,sigv4,sigv2,digest,xml,time,server}.rs`, the JavaScript `js/server/src/s3-*.js` and the C# `ObjectStorage/` |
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
| R13 | The same flags, link layout and banner in Rust, C# and JavaScript (argument errors are worded by each CLI's parser), checked by the same boto3 smoke run against each implementation. LFS is a Rust crate with no bindings, so the C# and JavaScript `clink` reject the LFS options with a message that names the Rust `clink`. This is recorded in `parity/features.json`. | `parity/features.json`, `js/server/test/s3-*.test.mjs`, the C# tests |

## 5. Evidence

| ID | Verified by |
|----|-------------|
| R1 | Rust unit tests (`rust/src/object_storage/tests*.rs`: signatures, chunked bodies, checksums, XML, listings, multipart) and CLI tests (`rust/tests/cli_s3_tests.rs`). `examples/object-storage/s3_smoke.py` drives the server with boto3, covering presigned GET, Range, multipart, copy and multi-delete. |
| R2, R3, R4 | `examples/object-storage/smoke-all-modes.sh` runs the smoke test against all five modes: links + files, links + RAM, links + LFS blobs, LFS volume, and LFS volume in RAM, then syncs a folder with the AWS CLI when one is installed. CI runs it in the `Every storage mode (boto3)` job of `.github/workflows/object-storage.yml`. The LFS tests in `rust/src/object_storage/lfs/tests.rs` remount a volume, check that a crash keeps the last commit, and check that a full volume fails the request without damaging the store. |
| R5, R6 | `examples/object-storage/deploy/smoke-deploy.sh` deploys each target and drives it with boto3. CI runs it for `compose` (data survives a restart), `ram`, `replicated`, `swarm`, and on a kind cluster for `k8s-base` (data survives a pod restart), `k8s-memory` and `k8s-replicated`. |
| R8 | `rust/src/object_storage/tests/replication.rs` covers sync quorum, rollback after a failed write, async catch-up, reconcile after downtime and read failover. The `replicated`, `swarm` and `k8s-replicated` deployments check that a write reaches every replica. |
| R9 | The smoke test makes the same calls as hasura-storage: PutObject, GetObject with Range, presigned GET, DeleteObject, ListObjects v1, path style and region `no-region`. |
| R13 | `node parity/check-parity.mjs` in the JavaScript stage of CI; the JavaScript and C# test suites; and the `ports` job of `.github/workflows/object-storage.yml`, which runs `smoke-all-modes.sh` against the C# `clink` with a JavaScript replica and against the JavaScript `clink` with a C# replica (`S3_LFS=0` checks that both refuse the LFS modes). |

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

These are outside what the issue asks for, and `docs/OBJECT-STORAGE.md` "Limits" lists them:

- Multi-primary (active-active) replication and erasure coding. Replication is primary to
  replica; for redundancy, combine replicas with volumes on separate disks.
- S3 versioning, bucket policies, CORS, lifecycle and tagging. These are answered with
  `501 NotImplemented`, as Swift s3api and Garage do for the parts they lack.
- TLS. Put a reverse proxy or a Kubernetes ingress in front, as the MinIO and Garage guides do.
- LFS in C# and JavaScript. `links-fs` has no bindings; those implementations reject the LFS
  options and point to the Rust `clink`.
