# Object storage: links networks as S3

`clink --serve ADDR --s3` serves a links network over the
[Amazon S3 REST API](https://docs.aws.amazon.com/AmazonS3/latest/API/Welcome.html).
Any S3 tool can then use it: the AWS CLI and SDKs, boto3, rclone, s3cmd, and
[hasura-storage](https://github.com/nhost/hasura-storage), which Deep uses. The
catalog of buckets, objects, metadata and multipart uploads is kept as links.
The bytes go to a folder of files, to RAM, or to a
[links file system (LFS)](https://github.com/link-foundation/lfs) volume. Every
write can also be copied to other nodes, either in the same request or after it.
This feature comes from [issue #216](https://github.com/link-foundation/link-cli/issues/216);
the requirements, research and plan are in
[`docs/case-studies/issue-216`](case-studies/issue-216/README.md).

```sh
clink --db s3.links --serve 127.0.0.1:9000 --s3 \
      --s3-access-key clink --s3-secret-key clink-secret
# clink S3 server listening on 127.0.0.1:9000 (links + files)

export AWS_ACCESS_KEY_ID=clink AWS_SECRET_ACCESS_KEY=clink-secret AWS_DEFAULT_REGION=us-east-1
aws --endpoint-url http://127.0.0.1:9000 s3 mb s3://default
aws --endpoint-url http://127.0.0.1:9000 s3 cp photo.jpg s3://default/photos/
aws --endpoint-url http://127.0.0.1:9000 s3 ls s3://default/photos/
```

## Modes

Every part of the store is a decorator, and each one is optional. The flags
below combine them:

| Mode | Flags | Catalog | Bytes | One request is |
|------|-------|---------|-------|----------------|
| links + files (default) | `--db s3.links` | links in `s3.links` (with every links decorator of the other flags) | files in `s3.links.objects/` (`--s3-blobs dir:PATH` to move them) | bytes written first (content-addressed, so idempotent), then the links in an undo log, committed when saved |
| links + RAM | `--s3-blobs memory` | links in `--db` | process memory | as above; bytes are lost on exit |
| links + LFS blobs (Rust) | `--s3-blobs lfs:IMAGE [--s3-volume-size 4G]` | links in `--db` | an LFS volume image (a file or a raw partition) | as above |
| LFS volume (Rust) | `--s3-volume IMAGE [--s3-volume-size 4G]` | the LFS volume's links | the same volume | **one journal commit**: catalog and bytes are one atomic transaction |
| LFS volume in RAM (Rust) | `--s3-volume memory --s3-volume-size 256M` | an LFS volume in memory | the same | as above, nothing on disk |

Any of these can be a primary for replicas: add `--s3-replica URL` (once per
replica) and `--s3-replication sync|sync:N|async` (see
[Replication](#replication-sync-and-async)).

LFS is a Rust crate ([`links-fs`](https://crates.io/crates/links-fs)) and has
no C# or JavaScript bindings. The C# and JavaScript `clink` therefore reject
`--s3-volume` and `--s3-blobs lfs:` with a message that names the Rust `clink`.
The other modes work the same in all three implementations, with the same
flags, link layout and banner. CI runs `smoke-all-modes.sh` against each of
them, with the replica of its replication check in another implementation.
Argument errors are worded by each CLI's own parser.

### "Process + links data files + folder for actual files"

The default mode is exactly this layout:

```text
clink --db /data/s3.links --serve 0.0.0.0:9000 --s3
/data/s3.links            the links network: buckets, objects, metadata, uploads
/data/s3.links.objects/   the bytes, one file per distinct content (SHA-256)
```

`--db` accepts every storage option of `clink`, so the catalog can use the
other links decorators too: `--transactions`, the engine strategies, version
control and so on.

### RAM disks

For tests and caches, anything can live in memory:

- `--s3-blobs memory`, `--s3-volume memory`, or a `--db` on a tmpfs.
- On a bare host or CI runner: `mount -t tmpfs -o size=512m tmpfs /mnt/ram`, or
  `/dev/shm`.
- In Docker: `--mount type=tmpfs,dst=/data,tmpfs-size=268435456`. See
  `examples/object-storage/deploy/compose.ram.yml`.
- In Kubernetes: `emptyDir: {medium: Memory, sizeLimit: 256Mi}`. See the
  `k8s/memory` overlay.

`examples/object-storage/smoke-all-modes.sh` runs the boto3 and AWS CLI checks
against every mode. LFS uses fixed-size images, and tmpfs has no `O_DIRECT`,
so a volume in RAM is a separate code path (`MemDevice`). Durability tests
still need a real disk.

## Link layout

A bucket store is a links network of named points
(`rust/src/object_storage/catalog.rs`):

```text
(s3:buckets: s3:buckets s3:buckets)            the root
(s3:buckets s3:bucket:photos)                  a bucket of the root
(s3:bucket:photos s3:d:created=...&kind=bucket) its metadata
(s3:bucket:photos s3:object:photos/cat.jpg)    an object of the bucket
(s3:object:photos/cat.jpg s3:d:etag=...&...)   its metadata, a descriptor
(s3:d:etag=...&... s3:blob:<sha256>)           a blob of its bytes
(s3:bucket:photos s3:upload:photos/<id>)       a multipart upload
```

- A descriptor is a point whose name is the metadata it holds. The metadata is
  written as `field=value` pairs, percent-encoded, sorted and joined with `&`:
  `etag=…&size=11&type=text%2Fplain&u.owner=deep`. Equal metadata is therefore
  one link.
- A blob is one link, however many objects share its content.
- A multipart object links its descriptor to one blob per part, in order. This
  keeps the S3 multipart ETag (`md5(part md5s)-N`) and lets reads cut ranges
  across parts.
- Blobs that no link names any more are garbage. The store collects them after
  the request that released them, and again on the periodic maintenance pass
  (`--s3-maintain-every`).

You can read the catalog with ordinary `clink` queries. Names that contain
`:` must be quoted:

```sh
$ clink --db s3.links --changes "((\$i: 's3:bucket:photos' \$o)) ((\$i: 's3:bucket:photos' \$o))"
((5: 's3:bucket:photos' 's3:d:created=1796128829515&kind=bucket')) (...)
((7: 's3:bucket:photos' 's3:object:photos/cat.txt')) (...)
$ clink --db s3.links --after ''     # every link, the whole catalog
```

Links of your own, such as a Deep link, can point at an `s3:object:…` point,
so files become part of the same links network.

In a whole LFS volume (`--s3-volume`), each object is a file
(`/<bucket>/<sha256(key)>`) next to a `.meta` descriptor file. The volume's
directory tree is itself a links network, so the bytes and the catalog share
one journal (`rust/src/object_storage/lfs.rs`).

## Transactions: sync and async

- **One node, one request.** Every S3 request is one transaction:
  - links modes: the blobs are written first, which is idempotent; then the
    links change inside an undo log; a failure undoes them and leaves the
    blobs to garbage collection;
  - LFS volume mode: the request is one journal commit.

  Compare-and-swap writes (`If-None-Match: *` and `If-Match: "etag"` on
  PutObject and CompleteMultipartUpload) let a client build its own
  transactions on top.
- **Many nodes, synchronously** (`--s3-replication sync`, the default, or
  `sync:N`):
  - every write is applied to the replicas and then to the primary, which is
    the commit point;
  - the client gets an answer only after all replicas, or `N` of them,
    acknowledged the write;
  - if too few did, or the primary failed, the replicas are repaired back to
    the primary's state and the request fails. One request is therefore one
    transaction across the nodes.
- **Many nodes, asynchronously** (`--s3-replication async`): the primary
  commits and answers, and replicas catch up on the next maintenance tick
  (`--s3-maintain-every`, 1000 ms by default).

In every mode:

- a replica that missed a write is queued for repair;
- a full anti-entropy pass (`reconcile`) runs on the primary's first
  maintenance tick, so a replica that was down catches up after the primary
  restarts;
- multipart uploads live on the primary until they complete, then the object
  is copied to the replicas part by part, so their ETags match.

Replicas are ordinary S3 endpoints: another `clink`, or MinIO, Garage, Ceph
RGW or AWS S3. They use the same credentials as the primary.

## Authentication and API surface

- **Signatures.**
  - With `--s3-access-key`/`--s3-secret-key` (or `CLINK_S3_ACCESS_KEY` and
    `CLINK_S3_SECRET_KEY`), every request must be signed. Unsigned or wrongly
    signed requests are refused with `403`.
  - Accepted: Signature Version 4 in the header or in presigned URLs, and
    Signature Version 2 in the header or in presigned URLs, which is what
    boto3's `generate_presigned_url` uses by default.
  - The region comes from the credential scope, so `us-east-1`, `no-region`
    (hasura-storage) or any other region all work.
  - Requests may be at most 15 minutes off the server's clock.
- **Payloads.**
  - Accepted: the hex SHA-256 of the body, `UNSIGNED-PAYLOAD`, signed
    `aws-chunked` (`STREAMING-AWS4-HMAC-SHA256-PAYLOAD`, checked chunk by
    chunk) and the `…-TRAILER` variants.
  - `x-amz-checksum-{crc32,crc32c,crc64nvme,sha1,sha256}` in headers or
    trailers is checked, and a mismatch is answered with `BadDigest`. This is
    why AWS SDKs and CLIs from 2025 on work with their default settings.
- **Addressing.** Path style (`http://host/bucket/key`) always works. With
  `--s3-domain example.com`, virtual-hosted style (`bucket.example.com`) works
  too.
- **Operations:**
  - buckets: ListBuckets, CreateBucket, DeleteBucket, HeadBucket,
    GetBucketLocation, GetBucketVersioning (unversioned), GetBucketAcl;
  - objects: PutObject, GetObject (with `Range`, `If-Match`,
    `If-None-Match`, `If-Modified-Since` and `If-Unmodified-Since`),
    HeadObject, DeleteObject, DeleteObjects, CopyObject;
  - listings: ListObjects v1 and v2 (`prefix`, `delimiter`, `max-keys`,
    markers and continuation tokens, `start-after`);
  - multipart: CreateMultipartUpload, UploadPart, UploadPartCopy, ListParts,
    ListMultipartUploads, CompleteMultipartUpload, AbortMultipartUpload.
- **Not supported:**
  - versioning, bucket policies, CORS, lifecycle and the other bucket
    configuration sub-resources, and object tagging and ACL writes; these are
    answered with `501 NotImplemented`;
  - TLS: put a reverse proxy (Caddy, nginx, Traefik or a Kubernetes ingress)
    in front for HTTPS. Without it, SigV2 does not protect the body.

### Client settings

| Client | Settings |
|--------|----------|
| AWS CLI v2 | `--endpoint-url http://HOST:9000`; `aws configure set default.s3.addressing_style path` if you do not use `--s3-domain` |
| boto3 | `boto3.client("s3", endpoint_url=..., config=Config(s3={"addressing_style": "path"}))` |
| AWS SDK for JS v3 | `new S3Client({ endpoint, forcePathStyle: true, region: "us-east-1", credentials })` |
| rclone | `type = s3`, `provider = Other`, `endpoint = http://HOST:9000`, `force_path_style = true` |
| hasura-storage (Deep) | `S3_ENDPOINT=http://clink-s3:9000`, `S3_BUCKET=default`, `S3_ACCESS_KEY`/`S3_SECRET_KEY` = the clink keys; it already uses path style and `no-region` |

To replace the `minio` service of Deep's
[`docker-compose.yml`](https://github.com/deep-foundation/deeplinks/blob/main/docker-compose.yml):

1. Run the `clink-s3` image instead of MinIO.
2. Point `S3_ENDPOINT` at it.
3. Create the `default` bucket once, with `aws s3 mb s3://default`.

hasura-storage uses PutObject, GetObject with Range, presigned GET,
DeleteObject and ListObjects v1. The smoke test exercises all of them.

## Deployment

Everything is in [`examples/object-storage/deploy`](../examples/object-storage/deploy):

| File | What it runs |
|------|--------------|
| `Dockerfile` | the Rust `clink`, with LFS, as user 10001. Build it from the repository root with `docker build -f examples/object-storage/deploy/Dockerfile -t clink-s3:local .` Its entrypoint, `docker-entrypoint.sh`, adds `--serve 0.0.0.0:9000 --s3` and reads `*_FILE` secrets |
| `compose.yml` | one node, links + files on a named volume |
| `compose.ram.yml` | three nodes in RAM: tmpfs, RAM blobs and an LFS volume in memory |
| `compose.replicated.yml` | a primary with two replicas (one of them on LFS blobs), synchronous by default; set `CLINK_S3_REPLICATION=async` for asynchronous |
| `stack.yml` | the same for Docker Swarm (`docker stack deploy`), with keys as Swarm secrets and one replica kept in RAM as an in-memory LFS volume (a Swarm tmpfs mount loses its `mode`, so the non-root user could not write to it) |
| `k8s/base` | Kubernetes: a StatefulSet with a PersistentVolumeClaim, a client Service, a headless Service and a generated Secret (`kubectl apply -k`) |
| `k8s/memory` | overlay: `emptyDir` with `medium: Memory` instead of a volume |
| `k8s/replicated` | overlay: a primary and a two-pod replica StatefulSet with stable DNS names, synchronous replication |
| `smoke-deploy.sh` | deploys one of the above (`compose`, `ram`, `replicated`, `swarm`, `k8s-base`, `k8s-memory`, `k8s-replicated`) and drives it with boto3: the full smoke test, a restart that keeps the data, and reads from every replica |

**minikube**:

```sh
docker build -f examples/object-storage/deploy/Dockerfile -t clink-s3:local .
minikube start
minikube image load clink-s3:local
kubectl apply -k examples/object-storage/deploy/k8s/replicated
kubectl rollout status statefulset/clink-s3
kubectl port-forward svc/clink-s3 9000:9000
```

**kind** is the same, with `kind create cluster` and
`kind load docker-image clink-s3:local`.

CI (`.github/workflows/object-storage.yml`) builds `clink`, runs
`examples/object-storage/smoke-all-modes.sh` (boto3 against all five storage
modes), builds the image and runs `smoke-deploy.sh` for every target: the
three compose files, a single-node swarm and all three Kubernetes overlays on
a kind cluster. To run one locally:

```sh
python3 -m pip install -r examples/object-storage/requirements.txt
docker build -f examples/object-storage/deploy/Dockerfile -t clink-s3:local .
examples/object-storage/deploy/smoke-deploy.sh replicated
```

Without Docker, run the binary from a release (or `cargo install link-cli`)
under any supervisor, such as systemd. `SIGTERM` and `Ctrl+C` stop it cleanly:
the links are saved and an LFS volume is closed.

## Using it as a library (Rust)

The decorators are types, so you can build a store of your own:

```rust
use link_cli::{DirectoryBlobStore, LinkStorage, LinksObjectStore, ReplicatedObjectStore,
               S3ClientStore, S3Server, S3Settings, Synchronization};

let links = LinkStorage::new("s3.links", false)?;              // any NamedTypeLinks
let blobs = DirectoryBlobStore::open("s3.links.objects")?;      // or MemoryBlobStore, LfsBlobStore, yours
let primary = LinksObjectStore::new(links, blobs);
let replica = S3ClientStore::new("http://replica:9000", None, "us-east-1")?;
let mut store = ReplicatedObjectStore::new(primary, vec![Box::new(replica)],
                                           Synchronization::Sync { acks: 1 });
S3Server::bind("127.0.0.1:9000")?.serve(&mut store, S3Settings::default())?;
```

`ObjectStore` is the seam: implement it to add a store, or wrap one to add a
decorator (caching, quotas, encryption…). `BlobStore` does the same for bytes.
`S3ClientStore` makes any S3 endpoint an `ObjectStore`, so a `clink` can also
front MinIO or AWS. The JavaScript (`js/server/src/s3-*.js`) and C#
(`Foundation.Data.Doublets.Cli.Library/ObjectStorage`) libraries have the same
seams.

## Limits

- One writer per store, as for every `clink` database. The server handles
  requests one at a time on the thread that owns the store; connections are
  read and written concurrently.
- An LFS volume has a fixed size (`--s3-volume-size`, 1 GiB by default). Grow
  it offline with `lfs resize`.
- `LastModified` is the time each node wrote the object, so it differs between
  replicas.
- Replication is primary-to-replica. Multi-primary (active-active) setups and
  erasure coding are not implemented. For redundancy, combine replicas with
  volumes on separate disks or nodes.
- Upload metadata of in-flight multipart uploads lives in the replication
  decorator's memory. If the primary restarts, uploads in flight are still
  completed on the primary, then the replicas are repaired from it.
- The largest request body is `--s3-max-body` (5 GiB by default). Bodies are
  held in memory while a request runs, so size the memory limits for your
  largest part. Multipart uploads keep each request small. A body never
  exceeds the address space: the C# `clink` caps it just under 2 GiB (the
  largest .NET array) and the WebAssembly build of the library at 4 GiB.
- The writes a replica missed are kept in the primary's memory until it
  catches up; a primary that restarts repairs its replicas by reconciling
  the listings instead.
