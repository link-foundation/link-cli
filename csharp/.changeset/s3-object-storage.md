---
'Foundation.Data.Doublets.Cli': minor
---

Added S3-compatible object storage (issue #216): `clink --serve ADDR --s3` serves the Amazon S3 REST API (buckets, objects, ranges, conditional writes, multipart uploads, listings v1/v2, checksums, aws-chunked bodies, Signature Version 4 and 2, presigned URLs) over a links catalog whose buckets, objects and blobs are named links in `--db`, with object bytes in a content-addressed folder of files (`--s3-blobs dir:PATH`, default `<db>.objects`) or in RAM (`--s3-blobs memory`). A node can replicate every write to other S3 nodes with `--s3-replica URL` and `--s3-replication sync|sync:N|async`, with quorum rollback, an in-memory backlog of missed writes and periodic catch-up. The LFS volume options (`--s3-volume`, `lfs:` blobs) are recognised but need the Rust `clink`.
