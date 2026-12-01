#!/usr/bin/env python3
"""Drives a running `clink --serve ... --s3` with boto3, as any S3 tool would.

    python3 s3_smoke.py http://127.0.0.1:9000 ACCESS_KEY SECRET_KEY

Exits non-zero on the first mismatch. Covers buckets, single and multipart
uploads (with SDK checksums), ranges, listings with delimiters, copies,
batch deletes, conditional writes and presigned URLs.
"""

import hashlib
import io
import os
import sys
import urllib.request

import boto3
from boto3.s3.transfer import TransferConfig
from botocore.config import Config
from botocore.exceptions import ClientError


def check(condition, message):
    if not condition:
        raise SystemExit(f"FAILED: {message}")
    print(f"ok - {message}")


def main():
    endpoint, access, secret = sys.argv[1], sys.argv[2], sys.argv[3]
    bucket = sys.argv[4] if len(sys.argv) > 4 else "smoke"
    s3 = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=access,
        aws_secret_access_key=secret,
        region_name="us-east-1",
        config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}),
    )
    s3.create_bucket(Bucket=bucket)
    check(bucket in [b["Name"] for b in s3.list_buckets()["Buckets"]], "bucket listed")

    s3.put_object(
        Bucket=bucket,
        Key="docs/a.txt",
        Body=b"hello links",
        ContentType="text/plain",
        Metadata={"owner": "deep"},
    )
    got = s3.get_object(Bucket=bucket, Key="docs/a.txt")
    check(got["Body"].read() == b"hello links", "object read back")
    check(
        got["Metadata"] == {"owner": "deep"} and got["ContentType"] == "text/plain",
        "metadata kept",
    )
    check(
        s3.get_object(Bucket=bucket, Key="docs/a.txt", Range="bytes=6-10")[
            "Body"
        ].read()
        == b"links",
        "range read",
    )

    big = os.urandom(12 * 1024 * 1024 + 123)
    config = TransferConfig(
        multipart_threshold=5 * 1024 * 1024, multipart_chunksize=5 * 1024 * 1024
    )
    s3.upload_fileobj(io.BytesIO(big), bucket, "media/big.bin", Config=config)
    head = s3.head_object(Bucket=bucket, Key="media/big.bin")
    check(
        head["ContentLength"] == len(big) and head["ETag"].endswith('-3"'),
        "multipart upload of 3 parts",
    )
    out = io.BytesIO()
    s3.download_fileobj(bucket, "media/big.bin", out, Config=config)
    check(
        hashlib.sha256(out.getvalue()).digest() == hashlib.sha256(big).digest(),
        "multipart download",
    )

    s3.copy_object(
        Bucket=bucket,
        Key="docs/b.txt",
        CopySource={"Bucket": bucket, "Key": "docs/a.txt"},
    )
    listing = s3.list_objects_v2(Bucket=bucket, Delimiter="/")
    prefixes = [p["Prefix"] for p in listing.get("CommonPrefixes", [])]
    check(prefixes == ["docs/", "media/"], "delimiter listing")
    keys = [
        o["Key"] for o in s3.list_objects_v2(Bucket=bucket, Prefix="docs/")["Contents"]
    ]
    check(keys == ["docs/a.txt", "docs/b.txt"], "prefix listing after copy")

    try:
        s3.put_object(Bucket=bucket, Key="docs/a.txt", Body=b"x", IfNoneMatch="*")
        check(False, "conditional write refused")
    except ClientError as error:
        check(
            error.response["ResponseMetadata"]["HTTPStatusCode"] == 412,
            "conditional write refused",
        )

    url = s3.generate_presigned_url(
        "get_object", Params={"Bucket": bucket, "Key": "docs/b.txt"}, ExpiresIn=60
    )
    with urllib.request.urlopen(url) as response:
        check(response.read() == b"hello links", "presigned GET")

    deleted = s3.delete_objects(
        Bucket=bucket,
        Delete={
            "Objects": [
                {"Key": k} for k in ["docs/a.txt", "docs/b.txt", "media/big.bin"]
            ]
        },
    )
    check(len(deleted["Deleted"]) == 3, "batch delete")
    s3.delete_bucket(Bucket=bucket)
    check(
        bucket not in [b["Name"] for b in s3.list_buckets()["Buckets"]],
        "bucket deleted",
    )
    print("all S3 smoke checks passed")


if __name__ == "__main__":
    main()
