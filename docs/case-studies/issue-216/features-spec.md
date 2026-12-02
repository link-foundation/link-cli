# Shared specification: S3 features, active-active replication, erasure coding, TLS

This is the contract that the Rust, C# and JavaScript `clink` implement in the same way. Because
of it, a store written by one of them can be served by another, and nodes in different languages
can replicate to each other. The user guide is `docs/OBJECT-STORAGE.md`; this file holds the
exact formats and rules.

Words: *K* is a user object key. *Inner store* is the store below a decorator. *Stamp* is the
pair `(modified, origin)` described in section 3.

## 1. Layers

The server stacks these decorators, from top to bottom. Each one is optional except the first:

```text
S3 API (HTTP)          sigv4/sigv2, policy, CORS, TLS
FeatureObjectStore     versioning, object tags, bucket configs, lifecycle
MultiPrimaryObjectStore  --s3-peer: active-active, last writer wins
ReplicatedObjectStore  --s3-replica: primary to replicas (unchanged)
backend                LinksObjectStore over a BlobStore (dir, memory, LFS, erasure),
                       LfsObjectStore (--s3-volume), or S3ClientStore
```

`ErasureBlobStore` is a `BlobStore` decorator below `LinksObjectStore` (section 5).

### 1.1 Trait additions

These are added to `ObjectStore`, or to the `IObjectStore` interface in C# and the store class
contract in JS:

- `copy_object(src_bucket, src_key, dst_bucket, dst_key, meta) -> ObjectInfo`. The default reads
  the source and puts it with `meta` (write condition `Always`). `LinksObjectStore` overrides it:
  it reuses the source parts and ETag without copying bytes. `S3ClientStore` overrides it with a
  server-side CopyObject (`x-amz-metadata-directive: REPLACE`). The other stores may keep the
  default.
- `raw() -> Option<&mut dyn ObjectStore>`. The default is `None`. `FeatureObjectStore` returns its
  inner store. The API uses `raw()` for replicated requests (section 3.1).

`BlobStore` gets:

- `put_at(id, data)`, which stores `data` under the address `id` exactly. Ids are
  `[0-9a-f]{64}` or `[0-9a-f]{64}.[0-9]+`.
- `maintain()`, with a no-op default. `LinksObjectStore::maintain` calls it.

### 1.2 Reserved names

- **Reserved key prefix `.clink/`.** The API rejects a client write (PUT, POST, CopyObject
  destination, multipart, DeleteObject) to a key that starts with `.clink/` with
  `400 InvalidArgument` "Keys starting with .clink/ are reserved.", unless it is a replicated
  request. ListObjects v1/v2, ListObjectVersions and ListMultipartUploads leave these keys out,
  unless the request `prefix` itself starts with `.clink/`. A HEAD or GET of such a key passes
  through to the store.
- **Reserved metadata prefix `clink-`.** These are user metadata entries (`x-amz-meta-clink-*`
  over HTTP):

  | name | value |
  |------|-------|
  | `clink-version-id` | the version id; when absent, the version is `null` |
  | `clink-delete-marker` | `true` on a delete-marker version, whose data is empty |
  | `clink-tagging` | the object tags as an `application/x-www-form-urlencoded` string, `k=v&k2=v2`, sorted by key; when absent, there are no tags |
  | `clink-modified` | the write time, in decimal milliseconds since the epoch |
  | `clink-origin` | the node id that wrote this version (active-active) |
  | `clink-key` | the user key that a hidden entry belongs to (versions, tombstones) |

  The API removes `x-amz-meta-clink-*` from client requests, and from GET, HEAD and listing
  responses, unless the request is a replicated request. Inside the stores, these entries travel
  in `ObjectMeta.user` like any user metadata, so every backend keeps them, including
  `S3ClientStore` against any S3 service.

### 1.3 Hidden keys

They live in the same bucket as the objects they belong to:

| key | content |
|-----|---------|
| `.clink/config/versioning` | `VersioningConfiguration` XML, canonical form (section 2.1) |
| `.clink/config/policy` | the bucket policy JSON, stored as received |
| `.clink/config/cors` | `CORSConfiguration` XML, stored as received |
| `.clink/config/lifecycle` | `LifecycleConfiguration` XML, stored as received |
| `.clink/config/tagging` | bucket `Tagging` XML, stored as received |
| `.clink/versions/<enc(K)>/<vid>` | one version of K, a data version or a delete marker |
| `.clink/tombstones/<enc(K)>` | the deletion of K in active-active mode (section 3) |

`enc(K)` replaces `%` with `%25` and `/` with `%2F`, and nothing else. A prefix `P` of keys
therefore maps to the prefix `.clink/versions/enc(P)` of version entries.

Content types: XML is stored as `application/xml`, the policy as `application/json`, versions
keep the content type of the object, and tombstones and markers are `application/octet-stream`.

## 2. FeatureObjectStore

It always runs in the server. For a bucket without configuration it behaves exactly like the
inner store, except for tags, and costs one extra `head_object` of `.clink/config/versioning` per
object write.

### 2.1 Versioning

- **State.** Read from `.clink/config/versioning`: absent means *Unversioned*; `Enabled`;
  `Suspended`. PutBucketVersioning (`PUT ?versioning`) stores the canonical document
  `<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>`
  (or `Suspended`). These requests fail:
  - a missing or invalid `Status`: `400 MalformedXML`;
  - `<MfaDelete>Enabled</MfaDelete>`: `400 InvalidArgument` "MFA delete is not supported.".

  GetBucketVersioning returns the stored document, or `<VersioningConfiguration xmlns="..."/>`
  when there is none.
- **Version id.** 32 lowercase hex characters: 16 for the write time in milliseconds, then 16
  random characters. The null version's id is the string `null`.
- **Version order.** Versions are ordered newest first by `(modified, vid)` compared as
  `(number, string)`. `modified` is the first 16 hex digits of the vid. For `null`, it is the
  `clink-modified` meta, or `last_modified` when that is absent.
- **Representation.** In a bucket that is or was versioned:
  - Every version written while versioning is `Enabled` or `Suspended`, including delete markers,
    is a hidden entry `.clink/versions/<enc(K)>/<vid>`, whose meta carries `clink-version-id`,
    `clink-modified` and `clink-key`. A marker also carries `clink-delete-marker: true` and has
    empty data.
  - The key K itself holds a copy of the latest version when that version is not a delete marker,
    with the same meta. It is absent otherwise.
  - An object written before versioning was enabled exists only at K, without
    `clink-version-id`: it is the null version.
  - The versions of K are the hidden entries, plus K when K's version id is not among them.
- **PutObject, CopyObject and CompleteMultipartUpload** in an `Enabled` or `Suspended` bucket:
  1. Check the write condition against K.
  2. If K exists without `clink-version-id`, copy K to `.clink/versions/<enc>/null` first. Skip
     this when `Suspended`, because step 3 replaces that null version anyway.
  3. vid is a new id (`Enabled`) or `null` (`Suspended`). Put the hidden entry. For a multipart
     upload, complete it into K through the inner store first, then copy K to the hidden entry
     with the version meta.
  4. Copy the hidden entry to K (`copy_object`).

  The response carries `x-amz-version-id: vid`.
- **DeleteObject without versionId:**
  - In an Unversioned bucket: delete K, as before.
  - When `Enabled` or `Suspended`:
    1. Preserve K's null version as in step 2 above, when `Enabled`.
    2. Put a marker `.clink/versions/<enc>/<vid>`, where vid is new, or `null` when `Suspended`.
    3. Delete K.

    The response carries `x-amz-delete-marker: true` and `x-amz-version-id: vid`.
- **DeleteObject with versionId V:**
  1. Delete `.clink/versions/<enc>/V`. When V is `null` and K has no `clink-version-id`, delete K
     instead.
  2. If V was K's version, recompute K: copy the newest remaining version to K if it is a data
     version, and delete K otherwise.

  The response carries `x-amz-version-id: V`, and `x-amz-delete-marker: true` when V was a
  marker. A V that does not exist still answers `204`.
- **GetObject and HeadObject with versionId V:** read the hidden entry, or K when V is `null` and
  K has no `clink-version-id`.
  - A missing V gets `404 NoSuchVersion` "The specified version does not exist.".
  - A marker gets `405 MethodNotAllowed` with `x-amz-delete-marker: true`.
- **Without versionId:** read K. When K is missing in a versioned bucket and the newest version
  is a marker, the `404 NoSuchKey` carries `x-amz-delete-marker: true` and `x-amz-version-id`.
- **The `x-amz-version-id` header** is sent on GET, HEAD, PUT, Copy and Complete in `Enabled` or
  `Suspended` buckets. It is `null` for null versions.
- **CopyObject** reads the source `bucket/key?versionId=V` and answers with
  `x-amz-copy-source-version-id`.
- **UploadPartCopy** accepts `?versionId=` on its source too.
- **ListObjectVersions** (`GET ?versions`) takes:
  - `prefix`, `delimiter`, `key-marker`, `version-id-marker`, `max-keys` (default 1000) and
    `encoding-type=url`.

  It returns `ListVersionsResult` with:
  - `Name`, `Prefix`, `KeyMarker`, `VersionIdMarker`, `MaxKeys`, `Delimiter`, `IsTruncated`,
    `NextKeyMarker` and `NextVersionIdMarker`;
  - `Version` (`Key`, `VersionId`, `IsLatest`, `LastModified`, `ETag`, `Size`,
    `StorageClass=STANDARD`, `Owner`);
  - `DeleteMarker` (`Key`, `VersionId`, `IsLatest`, `LastModified`, `Owner`);
  - `CommonPrefixes`, and `EncodingType` when it was requested.

  Entries are sorted by key ascending, then newest first. `LastModified` is `clink-modified` when
  it is present. The list is built from the hidden entries and the keys themselves. An entry of
  size 0 is read with `head_object` to tell a marker apart. In an Unversioned bucket every object
  is listed once, as version `null` with `IsLatest=true`.
- **DeleteObjects** accepts `<VersionId>` per object. The `Deleted` result carries `VersionId`,
  `DeleteMarker` and `DeleteMarkerVersionId` like AWS.
- **DeleteBucket** fails with `BucketNotEmpty` while user objects or any version entries remain.
  Otherwise it deletes the remaining `.clink/` entries (configs, tombstones), then the bucket.

### 2.2 Object tags

- Sources: the `x-amz-tagging` header (query-string form) on PutObject, CreateMultipartUpload and
  CopyObject (with `x-amz-tagging-directive: COPY|REPLACE`, default COPY), and PutObjectTagging.
  Limits:
  - at most 10 tags;
  - keys of 1 to 128 characters and values of 0 to 256 characters;
  - no duplicate keys.

  Violations get `400 InvalidTag`.
- PutObjectTagging (`PUT ?tagging`, body `Tagging/TagSet/Tag{Key,Value}`), GetObjectTagging and
  DeleteObjectTagging (`204`) work on K or on `?versionId`. They rewrite the meta with
  `copy_object` to the same key: on the hidden entry and, when it is the current version, on K.
  They answer with `x-amz-version-id` when the bucket is versioned.
- GET and HEAD send `x-amz-tagging-count` when there is at least one tag.
- GetObjectTagging of an object without tags returns an empty `TagSet`.

### 2.3 Bucket configuration

| sub-resource | PUT body check | GET when absent |
|--------------|----------------|-----------------|
| `?versioning` | section 2.1 | empty `VersioningConfiguration` |
| `?policy` | section 4.1, at most 20 KiB | `404 NoSuchBucketPolicy` "The bucket policy does not exist" |
| `?cors` | section 4.2 | `404 NoSuchCORSConfiguration` "The CORS configuration does not exist" |
| `?lifecycle` | section 2.4 | `404 NoSuchLifecycleConfiguration` "The lifecycle configuration does not exist" |
| `?tagging` | `Tagging/TagSet`, tag rules of 2.2 but up to 50 tags | `404 NoSuchTagSet` "The TagSet does not exist" |

- PUT answers `200`; DELETE answers `204` (versioning cannot be deleted: `405`).
- A malformed XML body gets `400 MalformedXML`.
- `?acl`:
  - GetBucketAcl and GetObjectAcl return the owner with `FULL_CONTROL`.
  - PutBucketAcl and PutObjectAcl accept no body with no `x-amz-acl` header, or
    `x-amz-acl: private` or `bucket-owner-full-control`.
  - Anything else gets `400 AccessControlListNotSupported` "The bucket does not allow ACLs", as on
    AWS with Object Ownership `BucketOwnerEnforced`.
- The remaining sub-resources (website, replication, encryption, notification, logging,
  object-lock, ownershipControls, publicAccessBlock, accelerate, requestPayment, analytics,
  metrics, inventory, intelligent-tiering) keep `501 NotImplemented`.

### 2.4 Lifecycle

- **Validation.** `LifecycleConfiguration` holds 1 to 1000 `Rule`. Each rule has:
  - `ID?`;
  - `Status` `Enabled|Disabled`;
  - a filter, either a legacy `Prefix` or a `Filter` holding one of `Prefix`, `Tag{Key,Value}`,
    `ObjectSizeGreaterThan`, `ObjectSizeLessThan`, or `And{Prefix?, Tag*, ObjectSize*}`;
  - at least one action:
    - `Expiration{Days | Date | ExpiredObjectDeleteMarker}`;
    - `NoncurrentVersionExpiration{NoncurrentDays, NewerNoncurrentVersions?}`;
    - `AbortIncompleteMultipartUpload{DaysAfterInitiation}`;
    - `Transition` or `NoncurrentVersionTransition`. These are accepted and have no effect,
      because there is one storage class.

  Any other shape gets `400 MalformedXML`. A non-positive `Days` gets `400 InvalidArgument`.
- **When it runs.** On the maintenance tick, at most once per `--s3-lifecycle-every` ms
  (default 3600000). It runs for every bucket with a configuration and every enabled rule.
  - "Day" is `--s3-lifecycle-day` ms (default 86400000).
  - The age of a version is `now - modified`, where `modified` is `clink-modified` or
    `last_modified`.
- **Expiration `Days`:** delete each matching current object whose age is at least Days days.
  This goes through the normal DeleteObject, so a versioned bucket gets a marker.
- **Expiration `Date`:** the same, once now is at or after the date.
- **`ExpiredObjectDeleteMarker`:** delete a latest marker that has no other versions.
- **`NoncurrentVersionExpiration`:** permanently delete each noncurrent version that became
  noncurrent at least `NoncurrentDays` days ago. The time it became noncurrent is the `modified`
  of the next newer version. The newest `NewerNoncurrentVersions` noncurrent versions are kept.
- **`AbortIncompleteMultipartUpload`:** abort the uploads initiated at least that many days ago
  whose key matches the prefix filter.
- **Tag filters** compare the tags of the version being judged.

## 3. Active-active replication: MultiPrimaryObjectStore

- **Flags:**
  - `--s3-peer URL` (repeatable) lists the other nodes. The URL format and credentials are as for
    `--s3-replica`. Every node lists all the others.
  - `--s3-node-id ID` defaults to a random id at start.
  - `--s3-replication sync[:N]|async` applies to peers as it does to replicas. `sync` (and
    `sync:N`) forward a write inside the request and need N peer acknowledgements (all peers when
    N is not given). `async` forwards on the maintenance tick.
  - `--s3-tombstone-ttl` ms defaults to 604800000.
  - `--s3-reconcile-every` ms defaults to 60000.
- **Stamp.** Every write accepted from a client gets `clink-modified = max(now, current + 1)`,
  where `current` is the stamp of the key's current entry, and `clink-origin = node id`. Stamps
  compare by modified (as a number), then by origin (as a string). The newer stamp wins.
- **Local writes** are those whose meta has no `clink-origin`:
  1. Stamp the write.
  2. Apply it to the local store with the client's write condition.
  3. Delete `.clink/tombstones/<enc(K)>` if it exists.
  4. Forward the same bytes and meta to each peer.
- **Replicated writes** are those whose meta has `clink-origin`. The node compares the incoming
  stamp with the local key's stamp and with its tombstone's stamp:
  - If the incoming stamp is newer, the node writes it locally (`Always`) and removes the
    tombstone.
  - Otherwise it keeps its own version and answers success.

  A replicated write is never forwarded again, so writes do not loop.
- **Deletes.** A local delete of an existing K:
  1. puts the tombstone `.clink/tombstones/<enc(K)>` (empty, with meta `clink-key`, stamp)
     locally;
  2. deletes K locally;
  3. forwards the tombstone as a put.

  A replicated tombstone that is newer than K's stamp deletes K and is stored; an older one is
  ignored. A delete of a missing K does nothing. Deleting hidden version entries works the same
  way, keyed by their hidden key.
- **Multipart.** Uploads stay local until completion. CompleteMultipartUpload completes locally,
  stamps K with a metadata-only `copy_object`, then forwards the whole object as a put.
- **Buckets.** CreateBucket and DeleteBucket are applied locally and forwarded. A peer's
  `BucketAlreadyOwnedByYou` or `NoSuchBucket` counts as success. Any other failure is queued and
  retried. Before deleting a bucket, a node removes its own tombstones in it.
- **Writes into deleted buckets.** Only a forwarded CreateBucket (queued before the keys of its
  bucket) creates a bucket on a peer; forwarding a key never does. When a peer answers a key's
  forward with `NoSuchBucket`, the peer has deleted the bucket and the key with it, so the
  forward is dropped and counts as acknowledged, unless this node's CreateBucket for that bucket
  is still queued for the peer (then the key waits behind it). A late forward or anti-entropy
  push therefore cannot bring back a bucket deleted elsewhere.
- **Uploads in flight.** A multipart object is forwarded as a stamped multipart upload. The
  uploads peers began this way are replication in flight: ListMultipartUploads does not show
  them, and DeleteBucket aborts them first, so they cannot make it fail with `BucketNotEmpty`
  (their senders then get `NoSuchBucket` and drop them). A client's own upload still keeps its
  bucket from being deleted.
- **Failures.** A forward that fails is queued, per peer, in memory and retried on every tick.
  In `sync` mode, a request that gets fewer than N acknowledgements answers `503 SlowDown`
  "Only A of N peers acknowledged the write; it will be retried." The local write stays and
  converges later.
- **Anti-entropy.** On start, then every `--s3-reconcile-every` ms, the node lists every bucket,
  including the `.clink/` prefix, on itself and on each peer:
  1. It creates the buckets a peer lacks, but only when that peer also lacked them in the
     previous pass and they still exist locally (a HEAD right before the create). A DeleteBucket
     reaches every node within a pass, since it is forwarded in the request or on the next tick
     and retried, so a bucket that a peer has just deleted is not created there again by a node
     the delete has not reached yet. A node that missed a CreateBucket gets it one pass later.
  2. For each key where the ETags differ, or the key is missing on the peer, it compares stamps
     (HEAD on the peer when needed).
  3. It pushes its own entry (an object or a tombstone) when that entry is newer.

  Because every node pushes, all nodes converge.
- **Tombstone expiry.** On the maintenance tick, a node deletes tombstones older than
  `--s3-tombstone-ttl`, without forwarding.
- **Reads** are served from the local store.

### 3.1 Replicated requests

Every `S3ClientStore` that a server creates for `--s3-replica`, `--s3-peer`, `s3:` shards or the
LFS sidecar sends `x-clink-replicated: 1`. The API treats a request with this header as
*replicated* only when the request is authenticated (or the server has no credentials). An
anonymous request with this header gets `403 AccessDenied`. For a replicated request the API:

- uses `store.raw()` when there is one, which skips versioning, tag and config logic;
- keeps and returns `x-amz-meta-clink-*`;
- allows `.clink/` keys;
- skips the bucket policy.

## 4. Policy and CORS in the API

### 4.1 Bucket policy

- **Validation.** The policy is JSON with `Version?` and `Statement`, a single object or an
  array. Each statement has:
  - `Sid?`;
  - `Effect` `Allow|Deny`;
  - `Principal`: `"*"`, or `{"AWS": "*" | string | [string]}`;
  - `Action` or `NotAction`: a string or array of `s3:...` patterns;
  - `Resource` or `NotResource`: a string or array of `arn:aws:s3:::bucket[/key-pattern]`
    patterns, which must name this bucket;
  - `Condition?`, limited to:
    - operators `StringEquals`, `StringNotEquals`, `StringLike`, `StringNotLike`, `Bool`,
      `IpAddress` and `NotIpAddress`;
    - keys `aws:SecureTransport`, `aws:SourceIp` (IPv4 and IPv6 CIDR), `s3:prefix` and
      `aws:username`.

  `NotPrincipal` and any other operator or key get `400 MalformedPolicy` with a message that
  names them.
- **Principals.**
  - An anonymous request (no signature, while credentials are configured) is only matched by
    `"*"` or `{"AWS":"*"}`.
  - An authenticated request with access key AK is matched by `"*"`, `{"AWS":"*"}`, `AK`, or an
    ARN whose text after the last `/` or `:` is AK.
  - `aws:username` is AK, and is absent for anonymous requests.
- **Patterns.** `*` matches any run of characters and `?` matches one. Actions compare
  case-insensitively, resources case-sensitively.
- **Decision.**
  - An explicit `Deny` that matches denies the request: `403 AccessDenied`.
  - Otherwise an authenticated request, or any request when the server has no credentials, is
    allowed.
  - An anonymous request is allowed only when an `Allow` matches.
  - Anonymous ListBuckets and anonymous bucket creation are always denied.
  - Get/Put/DeleteBucketPolicy need an authenticated request and are never denied by the
    policy, so the owner cannot lock themselves out.
- **Actions and resources.**
  - Bucket-level actions use the resource `arn:aws:s3:::bucket`:
    - ListObjects v1/v2 and HeadBucket: `s3:ListBucket`;
    - ListObjectVersions: `s3:ListBucketVersions`;
    - ListMultipartUploads: `s3:ListBucketMultipartUploads`;
    - GetBucketLocation: `s3:GetBucketLocation`;
    - CreateBucket: `s3:CreateBucket`;
    - DeleteBucket: `s3:DeleteBucket`;
    - versioning: `s3:Get/PutBucketVersioning`;
    - CORS: `s3:GetBucketCORS` and `s3:PutBucketCORS` (DELETE uses Put);
    - lifecycle: `s3:GetLifecycleConfiguration` and `s3:PutLifecycleConfiguration` (DELETE
      uses Put);
    - bucket tagging: `s3:GetBucketTagging` and `s3:PutBucketTagging` (DELETE uses Put);
    - ACLs: `s3:GetBucketAcl` and `s3:PutBucketAcl`.
  - Object-level actions use the resource `arn:aws:s3:::bucket/key`:
    - GetObject and HeadObject: `s3:GetObject`, or `s3:GetObjectVersion` with a versionId;
    - PutObject, CopyObject (destination), CreateMultipartUpload, UploadPart and
      CompleteMultipartUpload: `s3:PutObject`. CopyObject and UploadPartCopy also need
      `s3:GetObject` on their source;
    - DeleteObject: `s3:DeleteObject`, or `s3:DeleteObjectVersion`. DeleteObjects checks each
      key;
    - AbortMultipartUpload: `s3:AbortMultipartUpload`;
    - ListParts: `s3:ListMultipartUploadParts`;
    - object tagging: `s3:GetObjectTagging`, `s3:PutObjectTagging` and
      `s3:DeleteObjectTagging`, with `...Version...` forms for a versionId;
    - object ACLs: `s3:GetObjectAcl` and `s3:PutObjectAcl`.

### 4.2 CORS

- **Validation.** `CORSConfiguration` holds 1 to 100 `CORSRule`. Each rule has:
  - `ID?`;
  - `AllowedMethod+`, each one of `GET PUT POST DELETE HEAD`;
  - `AllowedOrigin+`;
  - `AllowedHeader*`;
  - `ExposeHeader*`;
  - `MaxAgeSeconds?`.

  An origin or header holds at most one `*`. A violation gets `400 MalformedXML` or
  `400 InvalidRequest`.
- **Preflight** (`OPTIONS` on a bucket or object, never authenticated):
  - It needs `Origin` and `Access-Control-Request-Method`; without them it gets
    `400 BadRequest`. A missing bucket gets `404 NoSuchBucket`.
  - The first rule that matches the origin and the method, and whose `AllowedHeader` patterns
    (compared case-insensitively) cover every name in `Access-Control-Request-Headers`, answers
    `200` with:
    - `Access-Control-Allow-Origin`: the request origin, or `*` when the matching pattern is `*`;
    - `Access-Control-Allow-Methods`: the rule's methods joined with `, `;
    - `Access-Control-Allow-Headers`: the requested headers, when there are any;
    - `Access-Control-Expose-Headers` and `Access-Control-Max-Age`, when set;
    - `Access-Control-Allow-Credentials: true`, unless the origin answer is `*`;
    - `Vary: Origin, Access-Control-Request-Headers, Access-Control-Request-Method`.
  - When no rule matches, or there is no configuration, the answer is `403 AccessForbidden`
    "CORSResponse: This CORS request is not allowed. This is usually because the evaluation of
    Origin, request method / Access-Control-Request-Method or Access-Control-Request-Headers are
    not whitelisted by the resource's CORS spec."
- **Actual requests.** A request with an `Origin` header on a bucket with a configuration gets
  the same headers from the first rule that matches the origin and the request method, except
  `Allow-Headers`. Error responses get them too.

## 5. Erasure coding: ErasureBlobStore

- **Flags.** `--s3-erasure K+M` (1 ≤ K, 0 ≤ M, K+M ≤ 255) with exactly K+M repeatable
  `--s3-shard SPEC`, where SPEC is one of:
  - `dir:PATH`, or a bare path;
  - `memory`;
  - `lfs:IMAGE` (section 6);
  - `s3:URL/BUCKET`, a bucket on any S3 endpoint, signed with the server's keys, which may be
    another `clink`.

  It replaces `--s3-blobs`; combining it with `--s3-blobs` or `--s3-volume` is an error.
  `--s3-scrub-every` ms defaults to 3600000.
- **Code.** Reed-Solomon over GF(2^8) with the polynomial `0x11d` and generator 2. It is
  systematic:
  - Data of length L is zero-padded to K·S bytes, where S = ⌈L/K⌉ (S = 0 when L = 0), and cut
    into K data shards.
  - Parity shard K+i is Σⱼ C[i][j]·dataⱼ, with the Cauchy matrix
    C[i][j] = 1 / ((K+i) XOR j).
  - Any K shards rebuild the data: invert the K×K rows of `[I; C]` for the available shards.
- **Shard frame.** The shard is stored under the id `<sha256>.<index>` (index in decimal) in
  child store `index`. Its layout:
  - bytes 0–3: `"clec"`;
  - byte 4: version 1;
  - byte 5: K;
  - byte 6: M;
  - byte 7: index;
  - bytes 8–15: L as a big-endian u64;
  - bytes 16–47: the SHA-256 of the shard bytes;
  - then the shard bytes.
- **put.** The blob id is SHA-256(data), as for every BlobStore. The write succeeds when at least
  K shards are stored (K+1 when K = M); the scrub writes the missing ones later. Otherwise it
  fails and deletes what it wrote.
- **get.**
  1. Read the data shards. Use a frame only when its header matches and its checksum holds.
  2. If any data shard is missing, read parity shards until K good shards are known, then
     decode.
  3. Check SHA-256(data) == id.
  4. Rewrite missing or bad shards (best effort).

  With fewer than K good shards it fails with "only G of K shards are readable".
- **contains** is true when at least K shards exist. **delete** removes all K+M shards.
  **list** returns the distinct `<sha256>` ids.
- **maintain** runs at most once per `--s3-scrub-every`: it reads every blob and heals it.
- **Test vector.** K=3, M=2. The data is the bytes 0..99 followed by `clink erasure coding`
  (120 bytes, SHA-256 `35cd29a0...583d`). See `examples/object-storage/erasure/vector.json`, made by
  `examples/object-storage/erasure/reference.py`. Every implementation checks that it produces the same five
  shards and the same frames 0 and 4. It also checks that every way of losing 2 shards still
  decodes.

## 6. Blobs as objects, LFS in C# and JavaScript

- **`ObjectStoreBlobStore(store, bucket)`** keeps each blob as the object `<id>` of a bucket in
  any `ObjectStore`, creating the bucket on first use:
  - `put_at` puts the object;
  - `get` reads it, honoring ranges;
  - `list` lists the bucket;
  - `delete` deletes the object.
- **Rust `--s3-blobs lfs:IMAGE`** is `ObjectStoreBlobStore(LfsObjectStore(IMAGE), "blobs")`. So
  an image of blobs is an ordinary `--s3-volume` image with a bucket `blobs`.
- **C# and JavaScript `--s3-volume IMAGE` and `--s3-blobs lfs:IMAGE`.** The temporary workaround
  until links-fs ships C# and JavaScript bindings is to start the Rust `clink` as a sidecar:
  - The binary comes from `--s3-lfs-clink PATH`, or the `CLINK_LFS_CLINK` environment variable.
    Without either, the command fails with a message that names both.
  - The sidecar runs
    `clink --serve 127.0.0.1:0 --s3 --s3-volume IMAGE [--s3-volume-size N] --s3-access-key A --s3-secret-key S`,
    with random keys. Its address comes from the first line of its standard output, the banner.
  - `--s3-volume` serves an `S3ClientStore` to the sidecar. `--s3-blobs lfs:` uses an
    `ObjectStoreBlobStore(S3ClientStore(sidecar), "blobs")`.
  - The sidecar is stopped with the server.
  - The image is the same one the Rust `clink` makes.

## 7. TLS

- `--s3-tls-cert FILE` (PEM chain) and `--s3-tls-key FILE` (PEM private key; PKCS#8, PKCS#1 or
  SEC1) go together. With them, the server accepts only HTTPS, and `aws:SecureTransport` is true.
- `--s3-tls-ca FILE` adds trusted CA certificates (PEM) for the `https://` URLs of
  `--s3-replica`, `--s3-peer` and `s3:` shards, on top of the platform's roots (Mozilla's roots
  in Rust).
- The banner is `clink S3 server listening on ADDR (MODE[, N replica(s)][, N peer(s)][, tls])`.

## 8. Shared checks

Each language has unit tests for every section above. `examples/object-storage/s3_smoke.py`
drives the shared behavior with boto3 against each implementation:

- versioning;
- tags;
- policy, with anonymous requests;
- CORS, with preflight;
- lifecycle, using a short `--s3-lifecycle-day`;
- ACLs.

`smoke-all-modes.sh` runs the cross-language checks in CI: erasure coding with a lost shard, a
three-node active-active cluster mixing languages, and TLS.
