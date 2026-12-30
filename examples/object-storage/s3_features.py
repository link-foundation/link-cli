#!/usr/bin/env python3
"""Drives the S3 features of a running `clink --serve ... --s3` with boto3.

    python3 s3_features.py http://127.0.0.1:9000 ACCESS_KEY SECRET_KEY [BUCKET]

Covers versioning, object and bucket tags, bucket policies (with anonymous
requests), CORS (with preflight), ACLs and the sub-resources that stay
unimplemented. With S3_SMOKE_LIFECYCLE=1 it also checks that lifecycle rules
run, which needs a server started with a short day, for example
`--s3-lifecycle-day 1000 --s3-lifecycle-every 100 --s3-maintain-every 100`.
AWS_CA_BUNDLE names the CA of an https:// endpoint, as for boto3 itself.
The rules are in docs/case-studies/issue-216/features-spec.md.
"""

import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.request

import boto3
from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import ClientError


def check(condition, message):
    if not condition:
        raise SystemExit(f"FAILED: {message}")
    print(f"ok - {message}")


def error_of(call, *args, **kwargs):
    """Runs a call that must fail; returns (HTTP status, S3 error code)."""
    try:
        call(*args, **kwargs)
    except ClientError as error:
        return (
            error.response["ResponseMetadata"]["HTTPStatusCode"],
            error.response.get("Error", {}).get("Code"),
        )
    raise SystemExit(f"FAILED: {getattr(call, '__name__', call)} succeeded")


def client(endpoint, access=None, secret=None):
    config = Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1})
    if access is None:
        config = config.merge(Config(signature_version=UNSIGNED))
    return boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=access or "anonymous",
        aws_secret_access_key=secret or "anonymous",
        region_name="us-east-1",
        config=config,
    )


def raw_request(url, method, headers):
    """Sends an unsigned request; returns (status, headers, body)."""
    context = None
    bundle = os.environ.get("AWS_CA_BUNDLE")
    if url.startswith("https://"):
        context = ssl.create_default_context(cafile=bundle)
    request = urllib.request.Request(url, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, context=context, timeout=60) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


def versioning(s3, bucket):
    s3.put_object(Bucket=bucket, Key="v.txt", Body=b"before")
    check(
        s3.get_bucket_versioning(Bucket=bucket).get("Status") is None,
        "a new bucket is unversioned",
    )
    s3.put_bucket_versioning(
        Bucket=bucket, VersioningConfiguration={"Status": "Enabled"}
    )
    check(
        s3.get_bucket_versioning(Bucket=bucket)["Status"] == "Enabled",
        "versioning enabled",
    )
    one = s3.put_object(Bucket=bucket, Key="v.txt", Body=b"one")["VersionId"]
    two = s3.put_object(Bucket=bucket, Key="v.txt", Body=b"two")["VersionId"]
    check(
        one != two and len(one) == 32 and one != "null", "each write gets a version id"
    )
    versions = s3.list_object_versions(Bucket=bucket, Prefix="v.txt")["Versions"]
    check(
        [(v["VersionId"], v["IsLatest"]) for v in versions]
        == [(two, True), (one, False), ("null", False)],
        "versions listed newest first, with the pre-versioning null version",
    )
    old = s3.get_object(Bucket=bucket, Key="v.txt", VersionId=one)
    check(
        old["Body"].read() == b"one" and old["VersionId"] == one, "older version read"
    )
    check(
        s3.get_object(Bucket=bucket, Key="v.txt", VersionId="null")["Body"].read()
        == b"before",
        "null version read",
    )
    marker = s3.delete_object(Bucket=bucket, Key="v.txt")
    check(
        marker["DeleteMarker"] and len(marker["VersionId"]) == 32,
        "delete puts a marker",
    )
    check(
        error_of(s3.get_object, Bucket=bucket, Key="v.txt")[0] == 404,
        "marked key is gone",
    )
    listing = s3.list_object_versions(Bucket=bucket, Prefix="v.txt")
    check(
        [m["VersionId"] for m in listing["DeleteMarkers"]] == [marker["VersionId"]],
        "marker listed",
    )
    check(
        error_of(
            s3.head_object, Bucket=bucket, Key="v.txt", VersionId=marker["VersionId"]
        )[0]
        == 405,
        "HEAD of a marker version is 405",
    )
    s3.delete_object(Bucket=bucket, Key="v.txt", VersionId=marker["VersionId"])
    check(
        s3.get_object(Bucket=bucket, Key="v.txt")["Body"].read() == b"two",
        "removing the marker restores the latest version",
    )
    s3.delete_object(Bucket=bucket, Key="v.txt", VersionId=two)
    check(
        s3.get_object(Bucket=bucket, Key="v.txt")["Body"].read() == b"one",
        "deleting the latest version promotes the previous one",
    )
    check(
        error_of(s3.get_object, Bucket=bucket, Key="v.txt", VersionId="0" * 32)
        == (404, "NoSuchVersion"),
        "unknown version is NoSuchVersion",
    )
    copied = s3.copy_object(
        Bucket=bucket,
        Key="v-copy.txt",
        CopySource={"Bucket": bucket, "Key": "v.txt", "VersionId": "null"},
    )
    check(copied["CopySourceVersionId"] == "null", "copy from a version")
    check(
        s3.get_object(Bucket=bucket, Key="v-copy.txt")["Body"].read() == b"before",
        "copied version content",
    )
    s3.put_bucket_versioning(
        Bucket=bucket, VersioningConfiguration={"Status": "Suspended"}
    )
    check(
        s3.put_object(Bucket=bucket, Key="v.txt", Body=b"suspended")["VersionId"]
        == "null",
        "a suspended bucket writes the null version",
    )
    check(
        len(s3.list_object_versions(Bucket=bucket, Prefix="v.txt")["Versions"]) == 2,
        "the suspended write replaced the null version",
    )
    listed = [o["Key"] for o in s3.list_objects_v2(Bucket=bucket).get("Contents", [])]
    check(listed == ["v-copy.txt", "v.txt"], "hidden keys stay out of listings")
    check(
        error_of(s3.put_object, Bucket=bucket, Key=".clink/x", Body=b"x")
        == (400, "InvalidArgument"),
        "reserved keys are refused",
    )
    check(
        error_of(s3.delete_bucket, Bucket=bucket) == (409, "BucketNotEmpty"),
        "a bucket with versions is not empty",
    )
    everything = s3.list_object_versions(Bucket=bucket)
    entries = everything.get("Versions", []) + everything.get("DeleteMarkers", [])
    result = s3.delete_objects(
        Bucket=bucket,
        Delete={
            "Objects": [{"Key": e["Key"], "VersionId": e["VersionId"]} for e in entries]
        },
    )
    check(len(result["Deleted"]) == len(entries), "every version deleted in one batch")


def tags(s3, bucket):
    s3.put_object(
        Bucket=bucket, Key="t.txt", Body=b"tagged", Tagging="team=links&tier=hot"
    )
    head = s3.head_object(Bucket=bucket, Key="t.txt")
    check(
        head["ResponseMetadata"]["HTTPHeaders"].get("x-amz-tagging-count") == "2",
        "tag count on HEAD",
    )
    check(
        not any(k.startswith("clink-") for k in head["Metadata"]),
        "reserved metadata is hidden",
    )
    got = s3.get_object_tagging(Bucket=bucket, Key="t.txt")["TagSet"]
    check(
        sorted((t["Key"], t["Value"]) for t in got)
        == [("team", "links"), ("tier", "hot")],
        "tags from x-amz-tagging",
    )
    s3.put_object_tagging(
        Bucket=bucket,
        Key="t.txt",
        Tagging={"TagSet": [{"Key": "tier", "Value": "cold"}]},
    )
    check(
        s3.get_object_tagging(Bucket=bucket, Key="t.txt")["TagSet"]
        == [{"Key": "tier", "Value": "cold"}],
        "tags replaced",
    )
    check(
        s3.get_object(Bucket=bucket, Key="t.txt")["Body"].read() == b"tagged",
        "tagging keeps the data",
    )
    s3.copy_object(
        Bucket=bucket, Key="t2.txt", CopySource={"Bucket": bucket, "Key": "t.txt"}
    )
    check(
        s3.get_object_tagging(Bucket=bucket, Key="t2.txt")["TagSet"]
        == [{"Key": "tier", "Value": "cold"}],
        "copy keeps the tags",
    )
    s3.delete_object_tagging(Bucket=bucket, Key="t.txt")
    check(
        s3.get_object_tagging(Bucket=bucket, Key="t.txt")["TagSet"] == [],
        "tags deleted",
    )
    too_many = "&".join(f"k{i}=v" for i in range(11))
    check(
        error_of(
            s3.put_object, Bucket=bucket, Key="t3.txt", Body=b"x", Tagging=too_many
        )
        == (400, "InvalidTag"),
        "more than 10 tags are refused",
    )
    check(
        error_of(s3.get_bucket_tagging, Bucket=bucket)[1] == "NoSuchTagSet",
        "no bucket tags yet",
    )
    s3.put_bucket_tagging(
        Bucket=bucket, Tagging={"TagSet": [{"Key": "project", "Value": "clink"}]}
    )
    check(
        s3.get_bucket_tagging(Bucket=bucket)["TagSet"]
        == [{"Key": "project", "Value": "clink"}],
        "bucket tags",
    )
    s3.delete_bucket_tagging(Bucket=bucket)
    s3.delete_objects(
        Bucket=bucket, Delete={"Objects": [{"Key": "t.txt"}, {"Key": "t2.txt"}]}
    )


def policy(s3, endpoint, bucket):
    anonymous = client(endpoint)
    s3.put_object(Bucket=bucket, Key="public/p.txt", Body=b"public")
    s3.put_object(Bucket=bucket, Key="private/q.txt", Body=b"private")
    check(
        error_of(anonymous.get_object, Bucket=bucket, Key="public/p.txt")[0] == 403,
        "anonymous read is denied without a policy",
    )
    check(
        error_of(s3.get_bucket_policy, Bucket=bucket)[1] == "NoSuchBucketPolicy",
        "no policy yet",
    )
    document = {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Effect": "Allow",
                "Principal": "*",
                "Action": ["s3:GetObject"],
                "Resource": f"arn:aws:s3:::{bucket}/public/*",
            },
            {
                "Effect": "Deny",
                "Principal": {"AWS": "*"},
                "Action": "s3:DeleteObject",
                "Resource": f"arn:aws:s3:::{bucket}/public/*",
            },
        ],
    }
    s3.put_bucket_policy(Bucket=bucket, Policy=json.dumps(document))
    check(
        json.loads(s3.get_bucket_policy(Bucket=bucket)["Policy"]) == document,
        "policy stored",
    )
    check(
        anonymous.get_object(Bucket=bucket, Key="public/p.txt")["Body"].read()
        == b"public",
        "anonymous read allowed by the policy",
    )
    check(
        error_of(anonymous.get_object, Bucket=bucket, Key="private/q.txt")[0] == 403,
        "anonymous read outside the policy is denied",
    )
    check(
        error_of(anonymous.put_object, Bucket=bucket, Key="public/w.txt", Body=b"x")[0]
        == 403,
        "anonymous write is denied",
    )
    check(
        error_of(s3.delete_object, Bucket=bucket, Key="public/p.txt")
        == (403, "AccessDenied"),
        "an explicit Deny applies to the owner too",
    )
    check(
        error_of(anonymous.list_buckets)[0] == 403,
        "anonymous ListBuckets is always denied",
    )
    bad = {
        "Statement": [dict(document["Statement"][0], Condition={"DateLessThan": {}})]
    }
    check(
        error_of(s3.put_bucket_policy, Bucket=bucket, Policy=json.dumps(bad))
        == (400, "MalformedPolicy"),
        "unsupported condition is a MalformedPolicy",
    )
    s3.delete_bucket_policy(Bucket=bucket)
    s3.delete_objects(
        Bucket=bucket,
        Delete={"Objects": [{"Key": "public/p.txt"}, {"Key": "private/q.txt"}]},
    )


def cors(s3, endpoint, bucket):
    url = f"{endpoint}/{bucket}/c.txt"
    preflight = {
        "Origin": "https://app.example",
        "Access-Control-Request-Method": "PUT",
    }
    check(
        raw_request(url, "OPTIONS", preflight)[0] == 403,
        "preflight refused without CORS",
    )
    s3.put_bucket_cors(
        Bucket=bucket,
        CORSConfiguration={
            "CORSRules": [
                {
                    "AllowedOrigins": ["https://*.example"],
                    "AllowedMethods": ["GET", "PUT"],
                    "AllowedHeaders": ["content-*"],
                    "ExposeHeaders": ["ETag"],
                    "MaxAgeSeconds": 600,
                }
            ]
        },
    )
    rules = s3.get_bucket_cors(Bucket=bucket)["CORSRules"]
    check(rules[0]["AllowedMethods"] == ["GET", "PUT"], "CORS stored")
    status, headers, _ = raw_request(
        url,
        "OPTIONS",
        dict(preflight, **{"Access-Control-Request-Headers": "content-type"}),
    )
    check(
        status == 200
        and headers["Access-Control-Allow-Origin"] == "https://app.example"
        and headers["Access-Control-Allow-Methods"] == "GET, PUT"
        and headers["Access-Control-Allow-Headers"] == "content-type"
        and headers["Access-Control-Max-Age"] == "600",
        "preflight allowed by the rule",
    )
    check(
        raw_request(url, "OPTIONS", dict(preflight, Origin="https://other.test"))[0]
        == 403,
        "preflight from another origin refused",
    )
    s3.put_object(Bucket=bucket, Key="c.txt", Body=b"cors")
    s3.put_bucket_policy(
        Bucket=bucket,
        Policy=json.dumps(
            {
                "Statement": [
                    {
                        "Effect": "Allow",
                        "Principal": "*",
                        "Action": "s3:GetObject",
                        "Resource": f"arn:aws:s3:::{bucket}/c.txt",
                    }
                ]
            }
        ),
    )
    status, headers, body = raw_request(url, "GET", {"Origin": "https://app.example"})
    check(
        status == 200
        and body == b"cors"
        and headers["Access-Control-Allow-Origin"] == "https://app.example"
        and headers["Access-Control-Expose-Headers"] == "ETag",
        "an actual request gets the CORS headers",
    )
    s3.delete_bucket_policy(Bucket=bucket)
    s3.delete_bucket_cors(Bucket=bucket)
    check(error_of(s3.get_bucket_cors, Bucket=bucket)[0] == 404, "CORS deleted")
    s3.delete_object(Bucket=bucket, Key="c.txt")


def acl(s3, bucket):
    s3.put_object(Bucket=bucket, Key="a.txt", Body=b"acl")
    grants = s3.get_bucket_acl(Bucket=bucket)["Grants"]
    check(
        [g["Permission"] for g in grants] == ["FULL_CONTROL"],
        "bucket ACL is the owner's",
    )
    grants = s3.get_object_acl(Bucket=bucket, Key="a.txt")["Grants"]
    check(
        [g["Permission"] for g in grants] == ["FULL_CONTROL"],
        "object ACL is the owner's",
    )
    s3.put_bucket_acl(Bucket=bucket, ACL="private")
    s3.put_object_acl(Bucket=bucket, Key="a.txt", ACL="bucket-owner-full-control")
    check(True, "private ACLs accepted")
    check(
        error_of(s3.put_bucket_acl, Bucket=bucket, ACL="public-read")
        == (400, "AccessControlListNotSupported"),
        "public ACLs refused as with BucketOwnerEnforced",
    )
    check(
        error_of(s3.get_bucket_website, Bucket=bucket)[0] == 501,
        "website hosting stays NotImplemented",
    )
    s3.delete_object(Bucket=bucket, Key="a.txt")


def lifecycle(s3, bucket):
    s3.put_object(Bucket=bucket, Key="logs/old.txt", Body=b"expire me")
    s3.put_object(Bucket=bucket, Key="keep/new.txt", Body=b"keep me")
    upload = s3.create_multipart_upload(Bucket=bucket, Key="logs/upload.bin")[
        "UploadId"
    ]
    s3.put_bucket_lifecycle_configuration(
        Bucket=bucket,
        LifecycleConfiguration={
            "Rules": [
                {
                    "ID": "expire-logs",
                    "Status": "Enabled",
                    "Filter": {"Prefix": "logs/"},
                    "Expiration": {"Days": 1},
                    "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 1},
                }
            ]
        },
    )
    rules = s3.get_bucket_lifecycle_configuration(Bucket=bucket)["Rules"]
    check(rules[0]["ID"] == "expire-logs", "lifecycle stored")
    check(
        error_of(
            s3.put_bucket_lifecycle_configuration,
            Bucket=bucket,
            LifecycleConfiguration={
                "Rules": [
                    {"Status": "Enabled", "Filter": {}, "Expiration": {"Days": 0}}
                ]
            },
        )[0]
        == 400,
        "a zero-day expiration is refused",
    )
    deadline = time.time() + 30
    while time.time() < deadline:
        keys = [o["Key"] for o in s3.list_objects_v2(Bucket=bucket).get("Contents", [])]
        uploads = s3.list_multipart_uploads(Bucket=bucket).get("Uploads", [])
        if keys == ["keep/new.txt"] and not uploads:
            break
        time.sleep(0.2)
    check(keys == ["keep/new.txt"], "lifecycle expired the matching object only")
    check(not uploads, f"lifecycle aborted the stale upload {upload}")
    s3.delete_bucket_lifecycle(Bucket=bucket)
    s3.delete_object(Bucket=bucket, Key="keep/new.txt")


def run(s3, endpoint, bucket):
    """Runs every feature check in a fresh bucket, then deletes it."""
    s3.create_bucket(Bucket=bucket)
    tags(s3, bucket)
    policy(s3, endpoint, bucket)
    cors(s3, endpoint, bucket)
    acl(s3, bucket)
    if os.environ.get("S3_SMOKE_LIFECYCLE") == "1":
        lifecycle(s3, bucket)
    versioning(s3, bucket)
    s3.delete_bucket(Bucket=bucket)
    check(True, "feature bucket deleted")


def main():
    endpoint, access, secret = sys.argv[1], sys.argv[2], sys.argv[3]
    bucket = sys.argv[4] if len(sys.argv) > 4 else "features"
    run(client(endpoint, access, secret), endpoint, bucket)
    print("all S3 feature checks passed")


if __name__ == "__main__":
    main()
