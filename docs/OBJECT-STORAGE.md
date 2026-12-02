# Object storage: links networks as S3

`clink --serve ADDR --s3` serves a links network over the
[Amazon S3 REST API](https://docs.aws.amazon.com/AmazonS3/latest/API/Welcome.html).
Any S3 tool can then use it: the AWS CLI and SDKs, boto3, rclone, s3cmd, and
[hasura-storage](https://github.com/nhost/hasura-storage), which Deep uses. The
catalog of buckets, objects, metadata and multipart uploads is kept as links.
The bytes go to a folder of files, to RAM, or to a
[links file system (LFS)](https://github.com/link-foundation/lfs) volume, or
they are erasure-coded across several of these. Every write can also be copied
to replicas, either in the same request or after it, or every node can accept
writes and converge with its peers (active-active). Versioning, object and
bucket tags, bucket policies, CORS, lifecycle rules, basic ACLs and TLS work as
on AWS S3.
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
| links + LFS blobs | `--s3-blobs lfs:IMAGE [--s3-volume-size 4G]` | links in `--db` | an LFS volume image (a file or a raw partition); the blobs are the objects of its bucket `blobs` | as above |
| LFS volume | `--s3-volume IMAGE [--s3-volume-size 4G]` | the LFS volume's links | the same volume | **one journal commit**: catalog and bytes are one atomic transaction |
| LFS volume in RAM | `--s3-volume memory --s3-volume-size 256M` | an LFS volume in memory | the same | as above, nothing on disk |
| links + erasure-coded shards | `--s3-erasure K+M --s3-shard SPEC` (K+M times) | links in `--db` | K data and M parity shards of every blob, each in its own store: `dir:PATH`, `memory`, `lfs:IMAGE` or `s3:URL/BUCKET` | as above; any K shards rebuild a blob (see [Erasure coding](#erasure-coding)) |

Any of these can be a primary for replicas: add `--s3-replica URL` (once per
replica) and `--s3-replication sync|sync:N|async` (see
[Transactions](#transactions-sync-and-async)). Or it can be one node of an
active-active cluster: add `--s3-peer URL` once per other node (see
[Active-active](#active-active-replication)).

All modes work the same in the Rust, C# and JavaScript `clink`, with the same
flags, link layout, hidden keys and banner. A store written by one of them can
be served by another, and nodes of different languages replicate to each
other. CI runs `smoke-all-modes.sh` against each of them, with the replica of
its replication check in another implementation, and `cluster.sh` with one
node per language. Argument errors are worded by each CLI's own parser.

LFS is a Rust crate ([`links-fs`](https://crates.io/crates/links-fs)) without
C# or JavaScript bindings yet; they are requested in
[link-foundation/lfs#5](https://github.com/link-foundation/lfs/issues/5). Until
they ship, the C# and JavaScript `clink` serve `--s3-volume` and
`--s3-blobs lfs:` through the Rust `clink` as a sidecar:

```sh
export CLINK_LFS_CLINK=/usr/local/bin/clink        # or --s3-lfs-clink PATH
node js/server/bin/clink.js --serve 127.0.0.1:9000 --s3 --s3-volume s3.lfs
# clink S3 server listening on 127.0.0.1:9000 (LFS volume)
```

The sidecar listens on a random loopback port with random keys and stops with
the server. The image is the one the Rust `clink` makes, so either can open
it. Without `--s3-lfs-clink` or `CLINK_LFS_CLINK`, the command fails with a
message that names both.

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
against every mode, including erasure coding with a lost shard and TLS. LFS uses fixed-size images, and tmpfs has no `O_DIRECT`,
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

Versions, tombstones and bucket configurations are ordinary objects with
reserved names in the same bucket, so every backend (links, LFS, another S3
service through `--s3-replica`) keeps them without changes:

```text
.clink/config/versioning|policy|cors|lifecycle|tagging   bucket configurations
.clink/versions/<key with % and / escaped>/<version id>  one version or delete marker
.clink/tombstones/<key with % and / escaped>             a delete, in active-active mode
```

Their metadata uses the reserved `clink-` prefix (`clink-version-id`,
`clink-delete-marker`, `clink-tagging`, `clink-modified`, `clink-origin`,
`clink-key`). Clients can neither write `.clink/` keys (`400 InvalidArgument`)
nor see them in listings, and `x-amz-meta-clink-*` is removed from their
requests and responses. The exact formats are in the
[shared specification](case-studies/issue-216/features-spec.md).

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

## Active-active replication

With `--s3-peer`, every node accepts writes and the nodes converge. List every
other node on each node and give each one an id:

```sh
clink --db a.links --serve 0.0.0.0:9000 --s3 --s3-node-id a \
      --s3-peer https://b:9000 --s3-peer https://c:9000 --s3-replication sync:1
# clink S3 server listening on 0.0.0.0:9000 (links + files, 2 peer(s))
```

- **Last writer wins.** Every client write gets a stamp: the time in
  milliseconds (`clink-modified`, never lower than the stamp it replaces plus
  one) and the node id (`clink-origin`). A node keeps the entry with the newest
  stamp, comparing the time first and the node id on a tie. Concurrent writes
  to one key therefore end with the same winner on every node.
- **Forwarding.** The node applies a write locally, then forwards the same
  bytes and stamp to its peers. With `sync` (all peers) or `sync:N`, the
  request waits for the acknowledgements. If too few arrive, it answers
  `503 SlowDown` ("Only A of N peers acknowledged the write; it will be
  retried."), and the local write stays and converges later. With `async`, the
  writes are forwarded on the maintenance tick. A forwarded write is never
  forwarded again, and a peer that has a newer entry keeps it.
- **Deletes** leave a tombstone (`.clink/tombstones/…`) with the delete's
  stamp, so a delete also wins over older writes that arrive later. Tombstones
  are removed after `--s3-tombstone-ttl` (7 days by default).
- **Catching up.** Failed forwards are queued per peer and retried on every
  tick. On start, and then every `--s3-reconcile-every` (one minute by
  default), each node compares its listings with every peer, creates the
  buckets a peer has lacked for two passes in a row (one miss may be a delete
  that has not reached this node yet) and pushes the entries it has newer. A
  node that was down, or lost its disk, catches up without a manual step.
- **Buckets, versions and configurations** replicate the same way, because
  they are objects too. Multipart uploads stay on the node that started them
  until they complete; then the whole object is forwarded. The node stamps the
  object in the same step that completes it, so neither a forward nor an
  anti-entropy pass ever sends it unstamped.
- **Deleted buckets stay deleted.** Only a forwarded CreateBucket creates a
  bucket on a peer. A key forwarded to a peer that has deleted its bucket is
  dropped, so a late write cannot bring the bucket back. Uploads that peers
  are still forwarding are not listed by ListMultipartUploads, and deleting
  the bucket aborts them, so they never make the delete fail with
  `BucketNotEmpty`.
- Reads are served by the local node, so a read right after a write to another
  node may still see the old value until the write arrives.

Peers can also be other S3 services, but only a `clink` resolves conflicts by
stamp. `--s3-replica` and `--s3-peer` can be combined: each node then also
copies to its own replicas.

## Erasure coding

`--s3-erasure K+M` splits every blob into K data shards and M parity shards
(Reed-Solomon over GF(2^8)), each in its own store. Any K of the K+M shards
rebuild the blob, so M stores can fail at once:

```sh
clink --db s3.links --serve 0.0.0.0:9000 --s3 --s3-erasure 4+2 \
      --s3-shard /mnt/disk0/shards --s3-shard /mnt/disk1/shards \
      --s3-shard /mnt/disk2/shards --s3-shard dir:/mnt/disk3/shards \
      --s3-shard lfs:/dev/sdf --s3-shard s3:https://other-node:9000/shards
```

- A shard store is a folder (`dir:PATH` or a bare path), `memory`, an LFS
  image (`lfs:IMAGE`) or a bucket on any S3 endpoint (`s3:URL/BUCKET`, signed
  with this server's keys), such as a plain `clink` on another machine.
- Each shard carries a 48-byte header (`clec`, K, M, its index, the blob length
  and the SHA-256 of the shard). A damaged shard is detected and treated as
  missing, and every read checks the SHA-256 of the whole blob.
- A write succeeds when at least K shards are stored (K+1 when K = M).
- A read uses the data shards when they are all good, decodes from parity
  otherwise, and writes back the shards it found missing or damaged.
- The scrub (`--s3-scrub-every`, one hour by default) reads every blob and
  heals its shards, so a replaced disk or an emptied shard server fills up
  again.
- The space used is (K+M)/K of the data, against 1+R for R replicas.

The code and the frame are the same in all three implementations, so shards
written by one `clink` decode in another. `examples/object-storage/erasure/`
has the test vector that every implementation checks.

## TLS

```sh
clink --db s3.links --serve 0.0.0.0:9443 --s3 \
      --s3-tls-cert server.pem --s3-tls-key server.key --s3-tls-ca ca.pem
# clink S3 server listening on 0.0.0.0:9443 (links + files, tls)
```

- `--s3-tls-cert` is the PEM certificate chain and `--s3-tls-key` its PEM
  private key (PKCS#8, PKCS#1 or SEC1). With them, the server speaks only
  HTTPS, and the policy condition `aws:SecureTransport` is true.
- `--s3-tls-ca` adds CA certificates that the server trusts when it connects
  to the `https://` URLs of `--s3-replica`, `--s3-peer` and `s3:` shards, on
  top of the system's roots. Use it for a private CA.
- Clients that do not know the CA need it too: `AWS_CA_BUNDLE=ca.pem` for the
  AWS CLI and boto3, `--ca-bundle` for the AWS CLI, `NODE_EXTRA_CA_CERTS` for
  Node.js.
- A reverse proxy (Caddy, nginx, Traefik or a Kubernetes ingress) in front of
  a plain-HTTP `clink` still works; the policy then sees
  `aws:SecureTransport` as false.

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
    GetBucketLocation;
  - objects: PutObject, GetObject (with `Range`, `If-Match`,
    `If-None-Match`, `If-Modified-Since` and `If-Unmodified-Since`),
    HeadObject, DeleteObject, DeleteObjects, CopyObject, each with
    `versionId` where AWS accepts it;
  - listings: ListObjects v1 and v2 (`prefix`, `delimiter`, `max-keys`,
    markers and continuation tokens, `start-after`), ListObjectVersions;
  - multipart: CreateMultipartUpload, UploadPart, UploadPartCopy, ListParts,
    ListMultipartUploads, CompleteMultipartUpload, AbortMultipartUpload;
  - versioning: Get/PutBucketVersioning (`Enabled`, `Suspended`);
  - tags: Get/Put/DeleteObjectTagging, Get/Put/DeleteBucketTagging, and
    `x-amz-tagging` on uploads and copies;
  - Get/Put/DeleteBucketPolicy, Get/Put/DeleteBucketCors and `OPTIONS`
    preflight, Get/Put/DeleteBucketLifecycleConfiguration;
  - ACLs: Get/PutBucketAcl and Get/PutObjectAcl (see below).
- **Not supported:** the bucket website, replication, encryption,
  notification, logging, object lock, ownership controls, public access
  block, accelerate, request payment, analytics, metrics, inventory and
  intelligent-tiering sub-resources answer `501 NotImplemented`. Without TLS,
  SigV2 does not protect the body.

### Versioning, tags, policies, CORS, lifecycle and ACLs

These work as on AWS S3, in every storage mode and in all three
implementations. `examples/object-storage/s3_features.py` drives each of them
with boto3.

- **Versioning.** After `put-bucket-versioning --versioning-configuration
  Status=Enabled`, every write keeps the previous versions, a delete without a
  version id adds a delete marker, and `versionId` reads, copies or removes one
  version. Objects written before versioning are the `null` version.
  `Suspended` writes and deletes the `null` version. Version ids are 32 hex
  characters, starting with the time in milliseconds.
- **Tags.** Up to 10 tags per object (50 per bucket), keys up to 128
  characters, values up to 256. GET and HEAD answer `x-amz-tagging-count`.
  CopyObject copies the tags unless `x-amz-tagging-directive: REPLACE`.
- **Bucket policies** are IAM-style JSON: `Effect`, `Principal` (`*`, or
  access keys), `Action`/`NotAction`, `Resource`/`NotResource` and
  `Condition` with `StringEquals`, `StringNotEquals`, `StringLike`,
  `StringNotLike`, `Bool` and `IpAddress`/`NotIpAddress` on
  `aws:SecureTransport`, `aws:SourceIp`, `s3:prefix` and `aws:username`. An
  explicit `Deny` wins. Anonymous requests (unsigned while keys are
  configured) are allowed only by an `Allow` for `*`, which is how a bucket or
  a prefix is made public:

  ```json
  {"Statement": [{"Effect": "Allow", "Principal": "*", "Action": "s3:GetObject",
                  "Resource": "arn:aws:s3:::photos/public/*"}]}
  ```

  The policy calls themselves need the keys and are never denied, so the
  owner cannot lock themselves out. Anything else gets `400 MalformedPolicy`
  naming what is not supported.
- **CORS.** `put-bucket-cors` rules (`AllowedOrigin` and `AllowedHeader` with
  one `*` each, `AllowedMethod`, `ExposeHeader`, `MaxAgeSeconds`) answer
  browser preflights and add the `Access-Control-*` headers to the matching
  requests.
- **Lifecycle.** Rules filtered by prefix, tags and size expire current
  versions (`Expiration` `Days` or `Date`), remove lone delete markers
  (`ExpiredObjectDeleteMarker`), expire noncurrent versions
  (`NoncurrentVersionExpiration`, keeping `NewerNoncurrentVersions`) and abort
  old multipart uploads (`AbortIncompleteMultipartUpload`). `Transition`
  rules are accepted and do nothing, because there is one storage class. The
  rules run on the maintenance tick, at most once per `--s3-lifecycle-every`
  (one hour by default); `--s3-lifecycle-day` sets the length of a "day" for
  tests.
- **ACLs.** As on AWS with Object Ownership "bucket owner enforced": the owner
  has `FULL_CONTROL`, and `private` and `bucket-owner-full-control` are
  accepted. Other grants get `400 AccessControlListNotSupported`; use a bucket
  policy instead.

### Flags

| Flag | Default | Meaning |
|------|---------|---------|
| `--s3-access-key`, `--s3-secret-key` | `CLINK_S3_ACCESS_KEY`, `CLINK_S3_SECRET_KEY` | the credentials; without them every request is anonymous and allowed |
| `--s3-region`, `--s3-domain` | `us-east-1`, none | the region of the answers; the domain of virtual-hosted style |
| `--s3-blobs dir:PATH\|memory\|lfs:IMAGE` | `dir:DB.objects` | where the bytes go |
| `--s3-volume IMAGE\|memory`, `--s3-volume-size` | none, 1 GiB | a whole LFS volume |
| `--s3-lfs-clink PATH` | `CLINK_LFS_CLINK` | C# and JavaScript only: the Rust `clink` that serves LFS |
| `--s3-erasure K+M`, `--s3-shard SPEC` | none | erasure coding and its K+M shard stores |
| `--s3-scrub-every MS` | 3600000 | how often every erasure-coded blob is checked and healed |
| `--s3-replica URL` | none | a replica (repeatable) |
| `--s3-peer URL`, `--s3-node-id ID` | none, random | an active-active peer (repeatable); this node's id |
| `--s3-replication sync\|sync:N\|async` | `sync` | how writes reach replicas and peers |
| `--s3-reconcile-every MS`, `--s3-tombstone-ttl MS` | 60000, 604800000 | active-active anti-entropy and tombstone lifetime |
| `--s3-tls-cert FILE`, `--s3-tls-key FILE`, `--s3-tls-ca FILE` | none | HTTPS, and the CAs trusted for outgoing `https://` |
| `--s3-lifecycle-every MS`, `--s3-lifecycle-day MS` | 3600000, 86400000 | how often lifecycle rules run, and the length of a day |
| `--s3-maintain-every MS` | 1000 | the maintenance tick: replication catch-up, garbage collection, scrub, lifecycle |
| `--s3-max-body BYTES`, `--s3-min-part-size BYTES` | 5 GiB, 5 MiB | request and multipart part size limits |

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

CI (`.github/workflows/object-storage.yml`) builds `clink` and runs
`examples/object-storage/smoke-all-modes.sh`: boto3 against every storage
mode, erasure coding with a lost shard, TLS and the S3 features, with
lifecycle rules on a short day. It runs the same script against the C# and
JavaScript `clink`, with their LFS modes served through the Rust sidecar. It
runs `examples/object-storage/cluster.sh` with one node per language: an
active-active cluster over TLS that converges and catches up after a restart,
and erasure coding with each shard on a server of another language. Then it
builds the image and runs `smoke-deploy.sh` for every target: the three
compose files, a single-node swarm and all three Kubernetes overlays on a
kind cluster. To run one locally:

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

The review features stack the same way. This node codes its bytes 2+1 over
two folders and another node's bucket, runs active-active with one peer over
HTTPS, and adds versioning, tags, policies, CORS, lifecycle and ACLs on top:

```rust
use std::path::Path;
use link_cli::object_storage::tls;
use link_cli::{BlobStore, DirectoryBlobStore, ErasureBlobStore, FeatureObjectStore, LinkStorage,
               LinksObjectStore, MultiPrimaryObjectStore, ObjectStore, ObjectStoreBlobStore,
               S3ClientStore, S3Server, S3Settings, Synchronization};

let trust = tls::client_config(Some(Path::new("ca.pem")))?;     // Mozilla's roots and ca.pem
let client = |url: &str| -> anyhow::Result<S3ClientStore> {
    Ok(S3ClientStore::new(url, None, "us-east-1")?.with_tls(trust.clone()))
};
let shards: Vec<Box<dyn BlobStore>> = vec![
    Box::new(DirectoryBlobStore::open("/disk1/shards")?),
    Box::new(DirectoryBlobStore::open("/disk2/shards")?),
    Box::new(ObjectStoreBlobStore::new(client("https://b:9443")?, "shards")),
];
let blobs = ErasureBlobStore::new(2, 1, shards)?.with_scrub_every(3_600_000);
let local = LinksObjectStore::new(LinkStorage::new("s3.links", false)?, blobs);
// Peers take replicated requests: they apply the stamps they are sent.
let peer = client("https://b:9443")?.with_replicated(true);
let peers: Vec<Box<dyn ObjectStore + Send>> = vec![Box::new(peer)];
let nodes = MultiPrimaryObjectStore::new(local, peers, "a", Synchronization::Sync { acks: 1 })
    .with_timing(604_800_000, 60_000);                       // tombstone TTL, anti-entropy period
let mut store = FeatureObjectStore::new(nodes).with_lifecycle(3_600_000, 86_400_000);
let settings = S3Settings {
    tls: Some(tls::server_config(Path::new("tls.pem"), Path::new("tls.key"))?),
    ..S3Settings::default()
};
S3Server::bind("0.0.0.0:9443")?.serve(&mut store, settings)?;
```

`tls::server_config_from_pem` and `tls::client_config_from_pem` take the PEM
text instead of paths.

`ObjectStore` is the seam: implement it to add a store, or wrap one to add a
decorator (caching, quotas, encryption…). `BlobStore` does the same for bytes.
`S3ClientStore` makes any S3 endpoint an `ObjectStore`, so a `clink` can also
front MinIO or AWS, and `ObjectStoreBlobStore` keeps bytes in a bucket of any
`ObjectStore`. The JavaScript (`js/server/src/s3-*.js`) and C#
(`Foundation.Data.Doublets.Cli.Library/ObjectStorage`) libraries have the same
seams.

## Limits

- One writer per store, as for every `clink` database. The server handles
  requests one at a time on the thread that owns the store; connections are
  read and written concurrently.
- An LFS volume has a fixed size (`--s3-volume-size`, 1 GiB by default). Grow
  it offline with `lfs resize`.
- `LastModified` is the time each node wrote the object, so it differs between
  replicas. Versions and active-active stamps use `clink-modified`, which is
  the same on every node.
- Active-active replication is eventually consistent, and last writer wins by
  the nodes' clocks: keep them in sync (NTP). Compare-and-swap writes
  (`If-Match`, `If-None-Match`) are checked on the node that receives them
  only.
- Erasure coding keeps each blob's shards in separate stores, but the catalog
  is still one links file per node; replicate the node or run it
  active-active to survive the loss of the node itself.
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
