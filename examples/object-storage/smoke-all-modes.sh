#!/usr/bin/env bash
# Runs the boto3 smoke test (examples/object-storage/s3_smoke.py, which also
# runs s3_features.py with lifecycle) against a `clink --serve ... --s3`
# started in each storage mode: links + files, links + RAM, LFS blobs, LFS
# volume, LFS volume in RAM, erasure coding (with a lost shard) and TLS.
#   examples/object-storage/smoke-all-modes.sh [clink command] [python-with-boto3]
#
# The clink command may be any of the three implementations:
#   examples/object-storage/smoke-all-modes.sh rust/target/debug/clink
#   CLINK_LFS_CLINK=rust/target/debug/clink examples/object-storage/smoke-all-modes.sh \
#     "dotnet csharp/Foundation.Data.Doublets.Cli/bin/Release/net10.0/clink.dll"
#   CLINK_LFS_CLINK=rust/target/debug/clink examples/object-storage/smoke-all-modes.sh \
#     "node js/server/bin/clink.js"
# The C# and JavaScript clinks serve LFS images through the Rust clink named
# by CLINK_LFS_CLINK (a sidecar, until links-fs has C# and JavaScript
# bindings: https://github.com/link-foundation/lfs/issues/5); without it
# they must refuse the LFS modes. S3_LFS=0 skips the LFS modes. REPLICA_CLINK
# runs the replica of the replication check with another implementation (by
# default the same one), so a primary of one language replicates to another.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
read -r -a clink <<<"${1:-${CLINK:-$root/rust/target/debug/clink}}"
read -r -a replica_clink <<<"${REPLICA_CLINK:-${clink[*]}}"
python="${2:-python3}"
lfs="${S3_LFS:-1}"
work="$(mktemp -d)"
# The servers are stopped and waited for first: one still writing would
# otherwise put files back while the folder is removed.
cleanup() {
  local pid
  for pid in $(jobs -p); do stop "$pid"; done
  rm -rf "$work"
}
trap cleanup EXIT
export CLINK_S3_ACCESS_KEY=admin CLINK_S3_SECRET_KEY=secret-key-1
# A lifecycle "day" of one second, so s3_features.py sees rules run.
export S3_SMOKE_LIFECYCLE=1
lifecycle=(--s3-lifecycle-day 1000 --s3-lifecycle-every 100 --s3-maintain-every 100)

wait_for() {
  for _ in $(seq 1 300); do
    (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0
    sleep 0.1
  done
  echo "server on port $1 did not start" >&2
  return 1
}

run() {
  local name="$1" port="$2"
  shift 2
  echo "== $name"
  "${clink[@]}" "$@" "${lifecycle[@]}" --serve "127.0.0.1:$port" --s3 >"$work/$name.log" 2>&1 &
  local pid=$!
  wait_for "$port" || { cat "$work/$name.log" >&2; return 1; }
  "$python" "$root/examples/object-storage/s3_smoke.py" "${scheme:-http}://127.0.0.1:$port" admin secret-key-1 "bucket-$port"
  stop "$pid"
  cat "$work/$name.log"
}

# Interrupts a server as Ctrl+C would, then terminates it if it lingers.
stop() {
  kill -INT "$1" 2>/dev/null || { wait "$1" 2>/dev/null || true; return 0; }
  for _ in $(seq 1 100); do
    kill -0 "$1" 2>/dev/null || break
    sleep 0.1
  done
  kill -TERM "$1" 2>/dev/null || true
  wait "$1" || true
}

run links-and-files 19101 --db "$work/a.links"
run links-and-ram 19102 --db "$work/b.links" --s3-blobs memory
if [ "$lfs" = 1 ]; then
  if [ -n "${CLINK_LFS_CLINK:-}" ]; then
    echo "== without a Rust clink for the sidecar, the LFS modes are refused"
    if env -u CLINK_LFS_CLINK "${clink[@]}" --s3-volume memory --serve 127.0.0.1:19103 --s3 >"$work/lfs.log" 2>&1; then
      echo "accepted --s3-volume without CLINK_LFS_CLINK" >&2
      exit 1
    fi
    grep -q CLINK_LFS_CLINK "$work/lfs.log" || { cat "$work/lfs.log" >&2; exit 1; }
    echo "ok - the refusal names CLINK_LFS_CLINK"
  fi
  run links-and-lfs-blobs 19103 --db "$work/c.links" --s3-blobs "lfs:$work/c.lfs" --s3-volume-size 128M
  run lfs-volume 19104 --s3-volume "$work/d.lfs" --s3-volume-size 128M
  run lfs-volume-in-ram 19105 --s3-volume memory --s3-volume-size 128M
fi

echo "== erasure coding 2+1 over two folders and RAM"
run erasure 19108 --db "$work/e.links" --s3-erasure 2+1 \
  --s3-shard "dir:$work/e0" --s3-shard "$work/e1" --s3-shard memory
echo "== erasure coding 2+1: a lost shard folder is decoded around and healed by the scrub"
"${clink[@]}" --db "$work/f.links" --s3-erasure 2+1 --s3-shard "dir:$work/f0" \
  --s3-shard "dir:$work/f1" --s3-shard "dir:$work/f2" --s3-scrub-every 200 \
  --serve 127.0.0.1:19109 --s3 >"$work/erasure-heal.log" 2>&1 &
heal_pid=$!
wait_for 19109
kv() { "$python" "$root/examples/object-storage/s3_kv.py" http://127.0.0.1:19109 admin secret-key-1 "$@"; }
kv put coded note.txt "survives a lost shard"
shards() { find "$work/f1" -type f | wc -l; }
test "$(shards)" -ge 1 || { echo "no shard was written to f1" >&2; exit 1; }
rm -rf "$work/f1"
kv expect coded note.txt "survives a lost shard"
echo "ok - the object is decoded without the lost shard folder"
for _ in $(seq 1 100); do [ -d "$work/f1" ] && [ "$(shards)" -ge 1 ] && break; sleep 0.1; done
test -d "$work/f1" && test "$(shards)" -ge 1 || { cat "$work/erasure-heal.log" >&2; echo "the scrub did not heal f1" >&2; exit 1; }
echo "ok - the scrub wrote the lost shards back"
stop "$heal_pid"
cat "$work/erasure-heal.log"

if command -v openssl >/dev/null; then
  echo "== TLS with a self-signed certificate"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=127.0.0.1 \
    -addext "subjectAltName=IP:127.0.0.1,DNS:localhost" \
    -keyout "$work/tls.key" -out "$work/tls.pem" 2>/dev/null
  AWS_CA_BUNDLE="$work/tls.pem" scheme=https run tls 19110 --db "$work/t.links" \
    --s3-tls-cert "$work/tls.pem" --s3-tls-key "$work/tls.key"
  grep -q 'tls)' "$work/tls.log" || { echo "the banner does not mention tls" >&2; exit 1; }
fi

echo "== replicated (sync, primary + 1 replica: ${replica_clink[*]})"
"${replica_clink[@]}" --db "$work/r.links" "${lifecycle[@]}" --serve 127.0.0.1:19106 --s3 >"$work/replica.log" 2>&1 &
wait_for 19106
"${clink[@]}" --db "$work/p.links" "${lifecycle[@]}" --serve 127.0.0.1:19107 --s3 \
  --s3-replica http://127.0.0.1:19106 --s3-replication sync >"$work/primary.log" 2>&1 &
wait_for 19107
"$python" "$root/examples/object-storage/s3_smoke.py" http://127.0.0.1:19107 admin secret-key-1 replicated
"$python" - <<PY
import boto3
def client(port):
    return boto3.client("s3", endpoint_url=f"http://127.0.0.1:{port}", aws_access_key_id="admin",
                        aws_secret_access_key="secret-key-1", region_name="us-east-1")
primary, replica = client(19107), client(19106)
primary.create_bucket(Bucket="mirrored")
primary.put_object(Bucket="mirrored", Key="note.txt", Body=b"written once, stored twice")
assert replica.get_object(Bucket="mirrored", Key="note.txt")["Body"].read() == b"written once, stored twice"
print("ok - a write to the primary is readable from the replica")
PY
cat "$work/primary.log"

if command -v aws >/dev/null; then
  echo "== aws cli against the primary"
  export AWS_ACCESS_KEY_ID=admin AWS_SECRET_ACCESS_KEY=secret-key-1 AWS_DEFAULT_REGION=us-east-1
  mkdir -p "$work/tree/sub" && echo one >"$work/tree/a.txt" && echo two >"$work/tree/sub/b.txt"
  aws --endpoint-url http://127.0.0.1:19107 s3 mb s3://cli-bucket
  aws --endpoint-url http://127.0.0.1:19107 s3 sync "$work/tree" s3://cli-bucket/tree
  aws --endpoint-url http://127.0.0.1:19107 s3 ls --recursive s3://cli-bucket
  aws --endpoint-url http://127.0.0.1:19106 s3 cp s3://cli-bucket/tree/sub/b.txt "$work/b.txt"
  test "$(cat "$work/b.txt")" = two && echo "ok - aws cli sync replicated"
  aws --endpoint-url http://127.0.0.1:19107 s3 rb --force s3://cli-bucket
fi
echo "all modes passed"
