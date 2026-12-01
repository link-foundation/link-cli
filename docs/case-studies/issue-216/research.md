# Issue 216: online research notes

Issue: https://github.com/link-foundation/link-cli/issues/216 ("Ensure we fully support
associative storage as S3 storage compatible storage").

Research date: 2026-12-01. Repository metadata (archived flag, license, latest release) was
read with the GitHub API on that date. Every fact below has a source URL next to it.

---

## 1. S3 API essentials (what a compatible server must speak)

### 1.1 Core operations

| Area | Operations | Source |
|------|------------|--------|
| Buckets | ListBuckets, CreateBucket, DeleteBucket, HeadBucket, GetBucketLocation | https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListBuckets.html, https://docs.aws.amazon.com/AmazonS3/latest/API/API_CreateBucket.html, https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadBucket.html, https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketLocation.html |
| Objects | PutObject, GetObject (`Range` header, returns `206 Partial Content`), HeadObject, DeleteObject, DeleteObjects (multi-delete), CopyObject | https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html, https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObjects.html, https://docs.aws.amazon.com/AmazonS3/latest/API/API_CopyObject.html |
| Listing | ListObjectsV2 (`prefix`, `delimiter`, `max-keys`, `continuation-token`, `start-after`) and the older ListObjects (v1, `marker`) | https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html, https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjects.html |
| Multipart | CreateMultipartUpload, UploadPart, UploadPartCopy, CompleteMultipartUpload, AbortMultipartUpload, ListParts, ListMultipartUploads | https://docs.aws.amazon.com/AmazonS3/latest/API/API_CreateMultipartUpload.html, https://docs.aws.amazon.com/AmazonS3/latest/API/API_CompleteMultipartUpload.html |
| Errors | XML `<Error><Code/><Message/><RequestId/></Error>` body; codes such as `NoSuchKey`, `NoSuchBucket`, `BucketAlreadyOwnedByYou`, `BadDigest`, `PreconditionFailed`, `SignatureDoesNotMatch` | https://docs.aws.amazon.com/AmazonS3/latest/API/ErrorResponses.html |

### 1.2 Authentication

- SigV4 in the `Authorization` header. The canonical request includes the `x-amz-content-sha256`
  payload hash. https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
- Presigned URLs carry SigV4 in the query string (`X-Amz-Algorithm`, `X-Amz-Credential`,
  `X-Amz-Date`, `X-Amz-Expires`, `X-Amz-SignedHeaders`, `X-Amz-Signature`).
  https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
- Payload hash values that a server has to accept: the hex SHA-256 of the body, `UNSIGNED-PAYLOAD`,
  `STREAMING-AWS4-HMAC-SHA256-PAYLOAD` (signed chunks),
  `STREAMING-UNSIGNED-PAYLOAD-TRAILER` and `STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER`.
  https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-streaming.html,
  https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity-upload.html

### 1.3 Default checksums and trailers (the main compatibility trap)

- Since December 2024 the AWS SDKs and the CLI compute a CRC checksum on every upload by default.
  https://aws.amazon.com/about-aws/whats-new/2024/12/amazon-s3-default-data-integrity-protections
- Settings:
  - `request_checksum_calculation` (env `AWS_REQUEST_CHECKSUM_CALCULATION`, JVM property
    `aws.requestChecksumCalculation`) and `response_checksum_validation`
    (env `AWS_RESPONSE_CHECKSUM_VALIDATION`).
  - Both accept `WHEN_SUPPORTED` (the default) or `WHEN_REQUIRED`.
  - https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html
- Default algorithm: CRC64NVME for CLI v2 and C++, CRC32 for Go v2, Java 2.x, JS v3, .NET, Python,
  Rust and the other SDKs. https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html
- JS SDK v3 has this behavior from 3.729.0.
  https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/s3-checksums.html
- Trailing-checksum upload, wire format
  (https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity-upload.html):
  - Headers:
    - `x-amz-decoded-content-length: <real size>`
    - `x-amz-content-sha256: STREAMING-UNSIGNED-PAYLOAD-TRAILER` (or the signed `...-PAYLOAD-TRAILER` variant)
    - `x-amz-trailer: x-amz-checksum-crc32` (or crc32c, crc64nvme, sha1, sha256)
    - `Content-Encoding: aws-chunked` is optional and may be combined, e.g. `aws-chunked, gzip`.
  - Body: chunks of `<hex-size>\r\n<data>\r\n`. Every chunk except the last must be at least
    8192 bytes. In signed mode the size line is `<hex>;chunk-signature=<sig>`.
  - End: the zero chunk `0\r\n`, then the trailer `x-amz-checksum-crc32:<base64>\n\r\n\r\n`.
    In signed mode an `x-amz-trailer-signature` line follows the trailer.
  - A checksum mismatch must return `BadDigest`.
- Checksum algorithms S3 lists: CRC64NVME, CRC32, CRC32C, SHA-1, SHA-256, MD5, plus the newer
  XXHASH64/XXHASH3/XXHASH128 and SHA-512. Checksum types are `FULL_OBJECT` and `COMPOSITE`
  (composite applies to multipart uploads).
  https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity-upload.html
- ETag semantics: the ETag equals the body MD5 only for single-part plaintext or SSE-S3 objects.
  A multipart ETag is `md5(concat(part_md5s))-N`.
  https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity-upload.html

### 1.4 Conditional writes (useful for one-transaction semantics)

- `If-None-Match: *` (create only if absent) and `If-Match: <etag>` (compare-and-swap) are
  supported on PutObject, CompleteMultipartUpload and CopyObject.
- Status codes:
  - Failed precondition: `412 Precondition Failed`.
  - Concurrent conflicting delete: `409` for If-None-Match, `404` for If-Match.
- Requires SigV4.
- https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html

### 1.5 Limits and addressing

- Multipart limits (https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html):
  - Maximum object size: 48.8 TiB per the current page.
  - Parts: up to 10,000, numbered 1-10,000, each 5 MiB-5 GiB. The last part has no minimum.
  - ListParts and ListMultipartUploads return at most 1000 entries per page.
- Path-style `https://host/bucket/key` versus virtual-hosted `https://bucket.host/key`. AWS has
  delayed the deprecation of path-style (update of 2020-09-23). Self-hosted servers usually need
  path-style because wildcard DNS is not available.
  https://docs.aws.amazon.com/AmazonS3/latest/userguide/VirtualHosting.html

---

## 2. MinIO

- Status in 2025-2026:
  - The community edition lost its console admin features in May/June 2025.
    https://blocksandfiles.com/2025/06/19/minio-removes-management-features-from-basic-community-edition-object-storage-code/
  - Free Docker images stopped in October 2025 (source-only distribution).
    https://www.gigazine.net/gsc_news/en/20251023-minio-stops-distributing-free-docker-images,
    https://www.linuxtoday.com/blog/minio-again-under-fire-for-source-only-decision/
  - The README switched to "maintenance mode" on 2025-12-03 and now says "THIS REPOSITORY IS NO
    LONGER MAINTAINED", pointing to AIStor Free and AIStor Enterprise.
    https://linuxiac.com/minio-ends-active-development/,
    https://www.infoq.com/news/2025/12/minio-s3-api-alternatives/
  - The GitHub API reports `github.com/minio/minio` as `archived: true`, license AGPL-3.0, last
    push 2026-04-24. https://github.com/minio/minio
  - The `minio/mc` client is archived too. https://github.com/minio/mc
- Storage engine:
  - Per-object metadata is stored in an `xl.meta` file (`xlStorageFormatFile = "xl.meta"`).
  - Objects up to `smallFileThreshold = 128 KiB` are inlined into `xl.meta`.
  - Data files are written with O_DIRECT.
  - https://github.com/minio/minio/blob/master/cmd/xl-storage.go
- Erasure coding:
  - Reed-Solomon over erasure sets of 2-16 drives; the 16-drive example uses parity EC:4.
  - Reads need K data shards. Writes need K acknowledgments, or K+1 when parity is exactly half
    the set.
  - https://docs.min.io/community/minio-object-store/operations/concepts/erasure-coding.html
- Integrity: HighwayHash bitrot checksums (https://blog.min.io/erasure-coding). Background and
  on-read healing: https://docs.min.io/community/minio-object-store/operations/concepts/healing.html
- Replication:
  - Bucket replication is asynchronous by default, with an optional synchronous mode.
    https://docs.min.io/community/minio-object-store/administration/bucket-replication.html
  - Site replication also replicates IAM, policies and bucket configuration, and it is mutually
    exclusive with bucket replication.
    https://docs.min.io/aistor/administration/replication/site-replication/
  - Active-active (two-way, multi-site) setups are supported. https://blog.min.io/active-active-replication
- Deployment topologies: single-node single-drive (SNSD), single-node multi-drive (SNMD) and
  multi-node multi-drive (MNMD), plus Docker and the Kubernetes Operator.
  https://docs.min.io/community/minio-object-store/operations/deployments/installation.html
- Lesson for link-cli: MinIO is the reference that Deep depends on (section 7), but it is now
  archived and AGPL. A link-cli-native S3 endpoint would be a drop-in replacement.

---

## 3. Other S3-compatible systems

| System | Language / license / status | Metadata vs data | Notes | Source |
|--------|-----------------------------|------------------|-------|--------|
| Garage | Rust, AGPL-3.0, active | Separate `metadata_dir` (SSD) and `data_dir` (HDD; multiple dirs since v0.9). `db_engine` = lmdb (default; 511-byte key limit, so object keys max 479 bytes), sqlite, fjall (experimental); sled removed in v1.0 | `replication_factor` 1/2/3/5...; `consistency_mode` = consistent (rf3: write 2 / read 2), degraded (rf3: read 1), dangerous; metadata tables replicated as CRDTs | https://garagehq.deuxfleurs.fr/documentation/reference-manual/configuration/, https://garagehq.deuxfleurs.fr/documentation/design/internals/ |
| SeaweedFS | Go, Apache-2.0, release 4.56 on 2026-11-30 | Master + volume servers (blobs) + filer (namespace). Filer stores: memory, leveldb/2/3 (default), RocksDB, Sqlite, Redis2/3, Cassandra, Etcd, HBase, MongoDB, ArangoDB, ElasticSearch, Tarantool, YDB, MySQL, Postgres, TiDB, CockroachDB, YugabyteDB, TiKV | Pluggable metadata store chosen by config: a clear "decorator/backend" model | https://github.com/seaweedfs/seaweedfs/wiki/Filer-Stores, https://github.com/seaweedfs/seaweedfs |
| Ceph RGW | C++, LGPL, active | Pools `.rgw.root`, `default.rgw.meta`, `default.rgw.buckets.index` (bucket index in omap of `.dir.<marker>` objects, sharded since Hammer), `default.rgw.buckets.data`; a head object holds metadata, may inline data, and a manifest points to tail objects | Bucket index as key-value omap is the closest analog to a links index | https://docs.ceph.com/en/latest/radosgw/layout/ |
| JuiceFS | Go, Apache-2.0, active | Metadata engine (Redis, TiKV, MySQL/MariaDB, PostgreSQL, SQLite) + object storage for data; files split into 64 MB chunks, then slices, then 4 MB blocks | Has an S3 gateway (`juicefs gateway`); POSIX on top of S3 | https://juicefs.com/docs/community/architecture/ |
| Zenko CloudServer | Node.js, Apache-2.0, active | File backend: `S3DATAPATH` and `S3METADATAPATH`; in-memory backend `S3DATA=mem` (`yarn run mem_backend`); `S3DATA=multiple` for cloud backends | Memory backend is useful for tests; JS reference for the JS implementation | https://github.com/scality/cloudserver |
| OpenStack Swift s3api | Python, Apache-2.0 | Swift account/container/object rings | Supports multipart (incl. upload-part-copy, list uploads), versioning status, ACLs, multi-delete, GetBucketLocation; no bucket policy, notifications, lifecycle, website, tagging | https://docs.openstack.org/swift/latest/s3_compat.html |
| RustFS | Rust, Apache-2.0, release 1.0.7 on 2026-11-26 | Distributed erasure mode; MinIO on-disk compatibility in Preview behind `m-compatible` | Bitrot protection, healing, bucket and site replication; Docker image `rustfs/rustfs` (ports 9000/9001, UID 10001), Helm chart, Docker Swarm docs | https://github.com/rustfs/rustfs |
| versitygw | Go, Apache-2.0, v1.11.0 on 2026-11-06 | Stateless S3 translation gateway over POSIX, ScoutFS, Azure Blob, or an S3 proxy; pluggable metadata in `backend/meta/` (`xattr.go`, `sidecar.go`, `none.go`) | Clean model of "S3 front-end + interchangeable backend + interchangeable metadata store" | https://github.com/versity/versitygw, https://github.com/versity/versitygw/tree/main/backend/meta |

Common patterns:
- Metadata and data are kept apart: a small, fast metadata store (KV, LMDB, omap, xl.meta, SQL)
  sits next to bulk blob storage.
- Small objects are inlined into the metadata (MinIO 128 KiB, Ceph head object).
- The metadata backend is pluggable (SeaweedFS, JuiceFS, versitygw, Garage `db_engine`).
- Consistency is a configuration choice (Garage `consistency_mode`, MinIO sync/async replication).

---

## 4. Testing on RAM disks

- Docker tmpfs mounts (https://docs.docker.com/engine/storage/tmpfs/):
  - Syntax: `docker run --tmpfs /data` or `--mount type=tmpfs,dst=/data,tmpfs-size=268435456,tmpfs-mode=1777`.
  - `tmpfs-size` defaults to 50% of host RAM; `tmpfs-mode` defaults to `1777`.
  - Linux only and not shareable between containers. Usage counts against the container's memory limit.
  - `--tmpfs` does not work with swarm services; use `--mount type=tmpfs` there.
- Kubernetes `emptyDir` with `medium: Memory` is a tmpfs
  (https://kubernetes.io/docs/reference/storage/volume-types/#emptydir):
  - "files you write count against the memory limit of the container that wrote them".
  - "If no size is specified, memory-backed volumes are sized to node allocatable memory". The doc's
    example sets `sizeLimit: 500Mi`.
- Linux `/dev/shm`, or `mount -t tmpfs -o size=512m tmpfs /mnt/ram`, gives the same result on a
  bare host or a CI runner. https://www.kernel.org/doc/html/latest/filesystems/tmpfs.html
- In-process RAM backends already exist and can be reused:
  - LFS `MemDevice::new(len)` (section 6).
  - Zenko `S3DATA=mem` (section 3).
  - SeaweedFS `memory` filer store (section 3).
- Caveat: MinIO and LFS use O_DIRECT or fixed-size devices, and tmpfs does not support O_DIRECT.
  Test the O_DIRECT path on a real disk. https://github.com/minio/minio/blob/master/cmd/xl-storage.go

---

## 5. Deployment: Docker, Docker Swarm, minikube, kind, StatefulSet

- Docker Swarm:
  - `docker stack deploy -c compose.yml <stack>` creates or updates a stack from a Compose file
    (version 3.0+). It must run on a manager node and supports `--with-registry-auth` and `--prune`.
    https://docs.docker.com/reference/cli/docker/stack/deploy/
  - Swarm configs and secrets are mounted into the service; secrets land at `/run/secrets/<name>`.
    https://docs.docker.com/engine/swarm/configs/, https://docs.docker.com/engine/swarm/secrets/
- kind:
  - `kind create cluster`, then `kind load docker-image my-app:tag --name <cluster>` to make a
    locally built image visible to the cluster.
  - Avoid the `:latest` tag, or set `imagePullPolicy: IfNotPresent` or `Never`.
  - https://kind.sigs.k8s.io/docs/user/quick-start/
  - In CI: the `helm/kind-action@v1` GitHub Action, with inputs `config`, `cluster_name`
    (default `chart-testing`), `version` and `node_image`. https://github.com/helm/kind-action
- minikube: `minikube image load <image>` (or `eval $(minikube docker-env)`).
  https://minikube.sigs.k8s.io/docs/handbook/pushing/. CI action: https://github.com/medyagh/setup-minikube
- StatefulSet, the natural shape for a storage node
  (https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/):
  - Requires a headless Service (`clusterIP: None`). Pods get stable names
    `<pod>.<svc>.<ns>.svc.cluster.local`, which work as stable peer addresses for replication.
  - `volumeClaimTemplates` give each replica its own PVC, and PVCs survive scale-down unless
    `persistentVolumeClaimRetentionPolicy` says otherwise.
  - `podManagementPolicy: Parallel` starts all peers at once, which is useful for quorum clusters.
- Reference deployments to copy:
  - RustFS ships a Helm chart and Docker Swarm instructions. https://github.com/rustfs/rustfs
  - MinIO MNMD on Kubernetes uses the Operator.
    https://docs.min.io/community/minio-object-store/operations/deployments/installation.html

---

## 6. LFS: Links File System (link-foundation/lfs)

Source for everything below unless noted otherwise: https://github.com/link-foundation/lfs (README
and `src/`), crate https://crates.io/crates/links-fs.

### 6.1 What it is and its storage model

- Model: a Rust filesystem driver for Linux, macOS and Windows. All metadata (inodes, names,
  directory entries, symlinks) lives in an embedded doublets links store (`index: source -> target`).
- User links: users can store their own links in the same store. "One commit is one atomic
  transaction for both", meaning file data and user links commit together.
- Journal: a single optional journal with modes `off`, `metadata` (default) and `full`.
- Data placement:
  - Each file is one contiguous extent, and link chunks fill the gaps between files.
  - Online compaction (`lfs compact`) and `lfs resize` are available.
- Record layouts:
  - `united`: 64-byte records, byte-compatible with `UnitedMemoryLinks<u64>`.
  - `split`: 16-byte data plus a 48-byte index.
  - `data-only`.
- Index modes: `off`, `tree`, `bitstring`, `adaptive`.
- Runtime config:
  - Stored inside the volume in links notation and editable live via `/.lfs/config`.
  - Keys and defaults: `journal=metadata`, `commit-every=64`, `alloc=best-fit`, `gap-fill=on`,
    `growth-percent=25`, `index=off`, `bitstring-threshold=auto`, `hysteresis-percent=50`,
    `auto-compact=on`, `atime=off`, `read-only=off`, `protect-structure=on`.
- `mkfs` options: `--block-size`, `--layout united|split|data-only`, `--names chars|packed`,
  `--journal-blocks`.

### 6.2 Interfaces

- Mount backends: FUSE via `fuser` (Linux, FreeBSD, macOS with macFUSE), Dokan 2 (Windows x64),
  and a built-in NFSv3 server (`lfs mount --nfs`, `lfs serve --listen 127.0.0.1:2049`). An
  NFS-based mount avoids the need for FUSE privileges in containers.
- The virtual `/.lfs` directory exposes `config`, `map.json`, `links` and `stats`.
- CLI: `mkfs`, `put`, `ls`, `cat`, `get`, `links`, `export-links`, `compact`, `resize`, `map`,
  `blueprint`, `demo`, `fsck`, `mount`, `serve`, `config`.
- Rust library API (`src/fs/*.rs`, `src/links/mod.rs`, `src/fs/interchange.rs`):
  - Volume lifecycle: `Fs::format(device, &FormatOptions, label)`,
    `Fs::open(device, writable, overrides)`, `commit`, `close`, `statfs`, `set_config_value`,
    `apply_config_text`.
  - POSIX-like operations: `lookup`, `resolve(path)`, `path_of`, `getattr`, `setattr`, `readdir`,
    `create`, `mkdir`, `symlink`, `readlink`, `link`, `unlink`, `rmdir`, `rename`,
    `read(ino, offset, size)`, `write(ino, offset, data)`, `open_file`, `release`, `compact`,
    `resize`.
  - Links: `create_point`, `create_link(source, target)`, `update_link`, `delete_link`,
    `query_links(Option<source>, Option<target>)`, `export_links(Format)`, `import_links`, and
    `inode_link` / `ino_of_link` to map between files and links.
  - Devices: `MemDevice::new(len)` (RAM), `FileDevice::create/open`, `CrashDevice` (fault
    injection for crash tests).
- Interchange: imports and exports the binary links-notation archive that link-cli writes,
  doublets `.links` files, and LiNo text.

### 6.3 Limits and packaging

- Concurrency: one writer at a time; readers share the lock.
- No extended attributes (xattr), so S3 user metadata (`x-amz-meta-*`), content-type and ETag
  would have to be stored as links.
- Packaging:
  - Crate `links-fs` 0.21.1 (versions 0.21.0 and 0.21.1). https://crates.io/crates/links-fs
  - License: Unlicense.
  - MSRV: `Cargo.toml` says `rust-version = "1.89"`, while the README badge says 1.87+.
  - Features: `cli` (default), `fuse`, `dokan`, `nfs`. Depends on `links-notation` 0.27;
    `doublets` 0.8 is a dev-dependency only.
- Bindings: no C# or JavaScript bindings. The only non-Rust interface is `src/wasm.rs`, a plain
  C ABI over wasm32 linear memory used by the web visualizer (`lfs_alloc`, `lfs_output_ptr/len`).
- Further design notes: https://github.com/link-foundation/lfs/tree/main/docs/case-studies

---

## 7. Deep (deep-foundation) storage needs

Primary source: https://github.com/deep-foundation/deeplinks (`docker-compose.yml`, `index.ts`,
`imports/client.tsx`, `imports/core.tsx`, `imports/engine.ts`, `migrations/`).

### 7.1 Stack

- `docker-compose.yml` services:
  - `postgres` (`deepf/pg12-plv8`).
  - `hasura` (`hasura/graphql-engine:v2.43.0`).
  - `storage` (`nhost/hasura-storage:0.6.1`, port 8000).
  - `minio` (`minio/minio:RELEASE.2023-09-30T07-02-29Z`), started with
    `mkdir -p /export/default && minio server --address 0.0.0.0:9000 --console-address 0.0.0.0:32765 /export`.
  - `links` (`deepf/deeplinks:main`, port 3006).
  - `perception`.
  - Volumes `deep-minio-data` and `deep-minio-config`.
  - A `clamd` antivirus service is commented out.
- Storage container env:
  - `S3_ENDPOINT=http://deep-minio:9000`, `S3_BUCKET=default`, `S3_ROOT_FOLDER=<uuid>`.
  - Access and secret keys are the MinIO root credentials.
  - `imports/engine.ts` defaults: `S3_ENDPOINT=http://host.docker.internal:9000`,
    `minioaccesskey` / `miniosecretkey`, `S3_BUCKET=default`, `S3_ROOT_FOLDER=default`.

### 7.2 File flow

- `index.ts` proxies `/file` to `DEEPLINKS_HASURA_STORAGE_URL` (default `http://localhost:8000`):
  - `GET /file?linkId=` looks up `files(where:{link_id})` and rewrites the request to
    `/v1/files/{fileId}`.
  - `POST /file` checks `AllowUpdate`/`AllowAdmin` permissions, forwards multipart/form-data, then
    sets `files.link_id` and `uploaded_by_link_id`.
- Client: `upload(linkId, file)` posts multipart to `/file?linkId=&token=`.
  `deep.insert({ file, type_id })` creates the link first, then uploads. Inserting multiple files
  at once is rejected. (`imports/client.tsx`)
- Core file types (`imports/core.tsx`; `imports/files.tsx` uses `AsyncFile` through react-dropzone):
  - `File`.
  - `SyncTextFile`: content is the link's String value, i.e. stored inline with the link.
  - `AsyncFile`: the blob lives in object storage. This maps directly to the issue's
    "sync (one transaction) and async" requirement.

### 7.3 Metadata schema

Migration `migrations/1658909585601-hasura-storage.ts`:
- `storage.buckets` columns: `download_expiration` (default 30 s, range 1..604800),
  `min_upload_file_size` (1), `max_upload_file_size` (50000000), `cache_control`
  (`max-age=3600`), `presigned_urls_enabled` (true).
- `storage.files` columns: `id uuid`, `link_id bigint unique` (FK to `public.links`, ON DELETE
  CASCADE), `bucket_id` (default `default`), `name`, `size`, `mime_type`, `etag`, `is_uploaded`,
  `uploaded_by_user_id`, `uploaded_by_link_id`.
- A `storage.virus` table.
- The `default` bucket is protected against deletion and renaming.
- A later migration, `1725896812619-files.ts`, installs the `@deep-foundation/files` package.

### 7.4 S3 calls hasura-storage actually makes

From `storage/s3.go` and `cmd/serve.go` in v0.6.1:
- `PutObject` (Bucket, Key, ContentType).
- `GetObject`, passing `Range` through (returns 206 with `Content-Range`). The If-Match family is
  commented out.
- Presigned `GetObject` via `s3.NewPresignClient` with an expiry; `GetFileWithPresignedURL`
  proxies an HTTP GET and reads `Content-Length` and `ETag`.
- `DeleteObject`.
- `ListObjects` (v1) with a prefix.
- Client settings: `o.UsePathStyle = true`, and the region defaults to `no-region`.
- Repository is archived; development continues in the MIT-licensed monorepo.
  https://github.com/nhost/hasura-storage, https://github.com/nhost/nhost
- Product docs list "Object storage (S3, MinIO)" and "Active/passive sync modes" among Deep's
  storage integrations. https://github.com/deep-foundation/deep/blob/main/PRODUCTS.md

### 7.5 Minimum S3 surface Deep needs today

- Single bucket `default`, path-style addressing, SigV4 with region `no-region`.
- PutObject, GetObject with Range, a presigned GET, DeleteObject, ListObjects v1 with prefix.
- Correct `ETag` and `Content-Length` headers, and the max object size of 50 MB from the bucket
  defaults.
- One file per link: `link_id` is unique and the file is deleted with its link (cascade).

---

## 8. Client tools and compatibility flags

| Client | Custom endpoint | Force path-style | Relax checksums / trailers | Source |
|--------|-----------------|------------------|----------------------------|--------|
| AWS CLI v2 | `--endpoint-url`, `AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_S3` | `aws configure set default.s3.addressing_style path` (`path`/`virtual`/`auto`, default `auto`) | `request_checksum_calculation = when_required`, `response_checksum_validation = when_required`; `payload_signing_enabled`; `multipart_threshold`/`multipart_chunksize` default 8MB | https://docs.aws.amazon.com/cli/latest/topic/s3-config.html, https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html, https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html |
| boto3 / botocore | `endpoint_url=` | `Config(s3={'addressing_style': 'path'})` | `Config(request_checksum_calculation='when_required', response_checksum_validation='when_required')` | https://botocore.amazonaws.com/v1/documentation/api/latest/reference/config.html |
| AWS SDK for JS v3 | `endpoint` | `forcePathStyle: true` | `requestChecksumCalculation: "WHEN_REQUIRED"`, `responseChecksumValidation: "WHEN_REQUIRED"` (since 3.729.0) | https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/s3-checksums.html |
| AWS SDK for Rust | `endpoint_url` | `force_path_style(true)` | `request_checksum_calculation(RequestChecksumCalculation::WhenRequired)` | https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html |
| AWS SDK for .NET | `ServiceURL` | `ForcePathStyle = true` | `RequestChecksumCalculation = WHEN_REQUIRED` | https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html |
| Go SDK v2 (hasura-storage) | `BaseEndpoint` | `o.UsePathStyle = true` | `RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired` | https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html |
| rclone | `endpoint`, `provider = Minio/Ceph/SeaweedFS/Other` | `--s3-force-path-style` (default true) | `--s3-disable-checksum`, `--s3-use-unsigned-payload`, `--s3-use-data-integrity-protections`, `--s3-use-multipart-etag`, `--s3-list-version` | https://rclone.org/s3/ |
| s3cmd | `--host` | `--host-bucket=<host>` (no `%(bucket)s`) | n/a (no trailers) | https://s3tools.org/usage |
| MinIO `mc` (archived) | `mc alias set <name> <url> <key> <secret>` | `--path on` | n/a | https://github.com/minio/mc |

Key observation: a new server that rejects `aws-chunked` trailers works with old clients and
with clients set to `WHEN_REQUIRED`, but fails with default 2025+ AWS SDKs and CLI. Several
third-party S3 servers had to add trailer support for this reason.
https://www.infoq.com/news/2025/12/minio-s3-api-alternatives/

---

## 9. Review features: versioning, tags, CORS, lifecycle, ACLs, active-active, erasure coding

These facts back the [features spec](features-spec.md). They were checked on
2026-12-01 against the pages cited.

### 9.1 AWS S3 behaviour

- **Versioning.** "Objects that are stored in your bucket before you set the
  versioning state have a version ID of `null`", and "after you version-enable
  a bucket, it can never return to an unversioned state", only to Suspended
  ([Versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html)).
- **Delete markers.** A delete in a versioned bucket inserts a delete marker
  instead of removing the object. A GET of a key whose current version is a
  delete marker gets 404, and a GET of a delete marker's `versionId` gets
  405 Method Not Allowed
  ([DeleteMarker](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeleteMarker.html)).
  The page describes the 405 for GET; the spec applies it to HEAD too.
- **Object tags.** "You can associate up to 10 tags with an object", keys are
  up to 128 Unicode characters and values up to 256
  ([object tagging](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-tagging.html)).
  The pages read give no count for bucket tags. The spec's limit of 50 bucket
  tags is our choice, not a quoted AWS limit.
- **ACLs.** With ACLs disabled, requests that set other ACLs "fail and return a
  `400` error with the error code `AccessControlListNotSupported`"
  ([object ownership](https://docs.aws.amazon.com/AmazonS3/latest/userguide/about-object-ownership.html)).
  clink accepts `private` and `bucket-owner-full-control`, which match its
  single-owner model, and refuses other ACLs with that code.
- **CORS.** A preflight `OPTIONS` request is matched by `Origin` and
  `Access-Control-Request-Method`
  ([CORS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/cors.html)).
  "The origin string can contain only one `*` wildcard character", and "you
  can add up to 100 rules to the configuration"
  ([managing CORS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ManageCorsUsing.html)).
- **Lifecycle.** "Each S3 bucket can have one lifecycle configuration ...
  which can contain up to 1,000 rules", with `ExpiredObjectDeleteMarker` and
  `NewerNoncurrentVersions`
  ([lifecycle](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html),
  [rules](https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-rules.html)).
  Those pages say only that incomplete multipart uploads are aborted after "a
  maximum time (in days)". The element name `DaysAfterInitiation` comes from
  the S3 API's `AbortIncompleteMultipartUpload` type, which boto3 sends.
- **Bucket policies.** The pages read
  ([bucket policies](https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucket-policies.html),
  [PutBucketPolicy](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutBucketPolicy.html))
  give no size limit. The spec's cap of 20 KiB is our choice, not a quoted AWS
  limit.

### 9.2 Active-active replication elsewhere

- **Garage** builds its metadata tables on CRDTs, and "CRDT semantics by
  default keep all tombstones"
  ([internals](https://garagehq.deuxfleurs.fr/documentation/design/internals/)).
  The page does not spell out the merge rule for concurrent writes.
- **MinIO** active-active site replication relies on versioning "to easily
  merge changes across the active-active configuration" with
  "eventual-consistency across the data centers"
  ([active-active replication](https://min.io/blog/active-active-replication)).
  The page does not describe its conflict rule.
- clink therefore picks a rule it can state and test: last writer wins by the
  stamp `(modified time, origin node id)`, deletes leave tombstones, and a
  periodic anti-entropy pass repairs what replication missed. Clocks must be
  roughly in sync (NTP), as for any last-writer-wins system.

### 9.3 Erasure coding

- [klauspost/reedsolomon](https://github.com/klauspost/reedsolomon) (Go)
  encodes over GF(2^8), so at most 256 shards ("256 for GF8"), and offers a
  Cauchy matrix (`WithCauchyMatrix()`,
  [package docs](https://pkg.go.dev/github.com/klauspost/reedsolomon)).
- clink uses the same field (polynomial 0x11d) and a Cauchy matrix, because
  every square submatrix of a Cauchy matrix is invertible: any K of the K+M
  shards decode the object. The Rust, C# and JavaScript coders share one
  reference (`examples/object-storage/erasure/reference.py`), so a shard
  written by one language decodes in the others.

---

## Implications for link-cli

1. **Trailers are required, not optional.** The S3 front end must decode `aws-chunked` bodies
   (signed and unsigned, with `x-amz-decoded-content-length`) and verify
   `x-amz-checksum-{crc32,crc32c,crc64nvme,sha1,sha256}` in both headers and trailers, returning
   `BadDigest` on mismatch. Default 2025+ AWS SDKs and CLI break without this. Document
   `WHEN_REQUIRED` only as a fallback.
2. **Path-style first.** hasura-storage (Deep) and most self-hosted setups force path-style. Add
   virtual-hosted style later as an option.
3. **Deep MVP surface:** single bucket `default`, PutObject, GetObject with Range/206, presigned
   GET, DeleteObject, ListObjects v1 and v2 with prefix, correct ETag and Content-Length,
   region-agnostic SigV4. Multipart and conditional writes come next.
4. **Sync vs async maps to Deep's `SyncTextFile` vs `AsyncFile`:**
   - Sync: small objects inlined in the links store (the MinIO 128 KiB and Ceph head-object
     pattern), committed in the same transaction as the links.
   - Async: blobs in a file folder or LFS, with links pointing to them.
   - `If-None-Match` / `If-Match` give compare-and-swap for one-transaction semantics.
5. **LFS as an optional Rust-only backend decorator.** `links-fs` 0.21.1 (Unlicense, MSRV 1.89)
   already commits links and file data atomically and has a `MemDevice` for RAM tests. Its limits:
   - single writer;
   - no xattr, so S3 metadata must become links;
   - no C# or JS bindings, so C# and JS need their own folder backend, or must talk to the Rust
     server over S3, NFS or FUSE.
6. **Pluggable everything, versitygw/SeaweedFS style:** separate decorators for object metadata
   (links DB, sidecar, xattr, none), data (in-links, folder, LFS, memory) and replication (none,
   sync quorum, async). Make consistency configurable, like Garage `consistency_mode`.
7. **RAM-disk CI:** run the conformance suite against `MemDevice`/in-memory backends, Docker
   `--mount type=tmpfs` and Kubernetes `emptyDir: {medium: Memory, sizeLimit: ...}`. Keep one
   real-disk job for durability and O_DIRECT paths.
8. **Deployment artifacts:** a Compose file that also works with `docker stack deploy` (use
   `--mount` and not `--tmpfs`), plus a StatefulSet with a headless Service and
   `volumeClaimTemplates`. Test it in CI with `helm/kind-action` and `kind load docker-image`,
   with minikube as an alternative.
9. **MinIO replacement opportunity.** MinIO is archived, AGPL and source-only, and Deep pins a
   2023 MinIO image. A link-cli S3 endpoint that passes rclone, aws-cli, boto3 and hasura-storage
   smoke tests could replace the `minio` service in Deep's compose file.
