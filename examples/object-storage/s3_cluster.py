#!/usr/bin/env python3
"""Checks an active-active `clink` cluster (every node lists the others with
--s3-peer) through boto3.

    python3 s3_cluster.py ACCESS SECRET STEP URL...

STEP is
  converge  writes on each node, concurrent writes to one key, a delete and a
            versioned bucket, and waits until every node shows the same data;
  put       writes the object `while-down` (body `written while a node was
            down`) to the first URL;
  expect    waits until every URL serves the object `while-down`.

AWS_CA_BUNDLE names the CA of https:// endpoints. Replication is eventually
consistent, so every read waits up to 60 seconds for the cluster to converge.
"""

import sys
import threading
import time

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

BUCKET = "cluster"


def check(condition, message):
    if not condition:
        raise SystemExit(f"FAILED: {message}")
    print(f"ok - {message}")


def body(s3, key):
    try:
        return s3.get_object(Bucket=BUCKET, Key=key)["Body"].read()
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] == 404:
            return None
        raise


def eventually(nodes, probe, expected, message):
    """Waits until probe(node) == expected on every node."""
    deadline = time.time() + 60
    seen = None
    while time.time() < deadline:
        seen = [probe(s3) for s3 in nodes]
        if all(value == expected for value in seen):
            break
        time.sleep(0.2)
    check(seen is not None and all(value == expected for value in seen), message)


def converge(nodes):
    first = nodes[0]
    if BUCKET not in [b["Name"] for b in first.list_buckets()["Buckets"]]:
        first.create_bucket(Bucket=BUCKET)
    eventually(
        nodes,
        lambda s3: BUCKET in [b["Name"] for b in s3.list_buckets()["Buckets"]],
        True,
        "a bucket created on one node exists on all of them",
    )
    for index, s3 in enumerate(nodes):
        s3.put_object(Bucket=BUCKET, Key=f"from-{index}", Body=f"node {index}".encode())
    for index in range(len(nodes)):
        eventually(
            nodes,
            lambda s3, i=index: body(s3, f"from-{i}"),
            f"node {index}".encode(),
            f"a write to node {index} reaches every node",
        )

    def write(s3, value):
        s3.put_object(Bucket=BUCKET, Key="contended", Body=value)

    threads = [
        threading.Thread(target=write, args=(s3, f"value {i}".encode()))
        for i, s3 in enumerate(nodes)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    deadline = time.time() + 60
    values = []
    while time.time() < deadline:
        values = [body(s3, "contended") for s3 in nodes]
        if values[0] is not None and len(set(values)) == 1:
            break
        time.sleep(0.2)
    check(
        len(set(values)) == 1 and values[0] is not None,
        f"concurrent writes converge to one winner ({values[0]!r})",
    )
    nodes[-1].delete_object(Bucket=BUCKET, Key="from-0")
    eventually(
        nodes,
        lambda s3: body(s3, "from-0"),
        None,
        "a delete on one node removes the key everywhere",
    )
    first.put_bucket_versioning(
        Bucket="cluster", VersioningConfiguration={"Status": "Enabled"}
    )
    eventually(
        nodes,
        lambda s3: s3.get_bucket_versioning(Bucket=BUCKET).get("Status"),
        "Enabled",
        "the versioning configuration replicates",
    )
    first.put_object(Bucket=BUCKET, Key="versioned", Body=b"v1")
    first.put_object(Bucket=BUCKET, Key="versioned", Body=b"v2")
    eventually(
        nodes,
        lambda s3: [
            v["IsLatest"]
            for v in s3.list_object_versions(Bucket=BUCKET, Prefix="versioned").get(
                "Versions", []
            )
        ],
        [True, False],
        "both versions are listed on every node",
    )


def main():
    access, secret, step, urls = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
    nodes = [
        boto3.client(
            "s3",
            endpoint_url=url,
            aws_access_key_id=access,
            aws_secret_access_key=secret,
            region_name="us-east-1",
            config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}),
        )
        for url in urls
    ]
    if step == "converge":
        converge(nodes)
    elif step == "put":
        nodes[0].put_object(
            Bucket=BUCKET, Key="while-down", Body=b"written while a node was down"
        )
        check(True, "a write is accepted while a peer is down")
    elif step == "expect":
        eventually(
            nodes,
            lambda s3: body(s3, "while-down"),
            b"written while a node was down",
            "a node that was down catches up",
        )
    else:
        raise SystemExit(f"unknown step {step}")


if __name__ == "__main__":
    main()
