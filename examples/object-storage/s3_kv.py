#!/usr/bin/env python3
"""Writes or checks one object, to follow data across restarts and replicas.

    python3 s3_kv.py ENDPOINT ACCESS SECRET put BUCKET KEY VALUE
    python3 s3_kv.py ENDPOINT ACCESS SECRET expect BUCKET KEY VALUE

`put` creates the bucket when it is missing. `expect` retries for a few
seconds (asynchronous replicas catch up later) and exits non-zero when the
object never holds VALUE.
"""

import sys
import time

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError


def main():
    endpoint, access, secret, action, bucket, key, value = sys.argv[1:8]
    s3 = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=access,
        aws_secret_access_key=secret,
        region_name="us-east-1",
        config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}),
    )
    if action == "put":
        if bucket not in [b["Name"] for b in s3.list_buckets()["Buckets"]]:
            s3.create_bucket(Bucket=bucket)
        s3.put_object(Bucket=bucket, Key=key, Body=value.encode())
        print(f"ok - put {endpoint}/{bucket}/{key}")
        return
    if action != "expect":
        raise SystemExit(f"unknown action {action!r}")
    got = None
    for _ in range(50):
        try:
            got = s3.get_object(Bucket=bucket, Key=key)["Body"].read().decode()
        except ClientError as error:
            got = error.response["Error"]["Code"]
        if got == value:
            print(f"ok - {endpoint}/{bucket}/{key} holds {value!r}")
            return
        time.sleep(0.2)
    raise SystemExit(
        f"FAILED: {endpoint}/{bucket}/{key} holds {got!r}, expected {value!r}"
    )


if __name__ == "__main__":
    main()
