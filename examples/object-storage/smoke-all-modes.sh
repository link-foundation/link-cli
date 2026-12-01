#!/usr/bin/env bash
# Runs the boto3 smoke test (examples/object-storage/s3_smoke.py) against a
# `clink --serve ... --s3` started in each storage mode.
#   examples/object-storage/smoke-all-modes.sh [clink command] [python-with-boto3]
#
# The clink command may be any of the three implementations:
#   examples/object-storage/smoke-all-modes.sh rust/target/debug/clink
#   S3_LFS=0 examples/object-storage/smoke-all-modes.sh \
#     "dotnet csharp/Foundation.Data.Doublets.Cli/bin/Release/net10.0/clink.dll"
#   S3_LFS=0 examples/object-storage/smoke-all-modes.sh "node js/server/bin/clink.js"
# S3_LFS=0 skips the LFS modes, which only the Rust clink has. REPLICA_CLINK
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
  "${clink[@]}" "$@" --serve "127.0.0.1:$port" --s3 >"$work/$name.log" 2>&1 &
  local pid=$!
  wait_for "$port"
  "$python" "$root/examples/object-storage/s3_smoke.py" "http://127.0.0.1:$port" admin secret-key-1 "bucket-$port"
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
  run links-and-lfs-blobs 19103 --db "$work/c.links" --s3-blobs "lfs:$work/c.lfs" --s3-volume-size 128M
  run lfs-volume 19104 --s3-volume "$work/d.lfs" --s3-volume-size 128M
  run lfs-volume-in-ram 19105 --s3-volume memory --s3-volume-size 128M
else
  echo "== the LFS modes need the Rust clink; this one must refuse them"
  for flags in "--s3-volume memory" "--db $work/c.links --s3-blobs lfs:$work/c.lfs"; do
    # shellcheck disable=SC2086 # the flags are split on purpose
    if "${clink[@]}" $flags --serve 127.0.0.1:19103 --s3 >"$work/lfs.log" 2>&1; then
      echo "accepted $flags" >&2
      exit 1
    fi
    grep -q Rust "$work/lfs.log" || { cat "$work/lfs.log" >&2; exit 1; }
  done
  echo "ok - the LFS modes are refused with a message naming the Rust clink"
fi

echo "== replicated (sync, primary + 1 replica: ${replica_clink[*]})"
"${replica_clink[@]}" --db "$work/r.links" --serve 127.0.0.1:19106 --s3 >"$work/replica.log" 2>&1 &
wait_for 19106
"${clink[@]}" --db "$work/p.links" --serve 127.0.0.1:19107 --s3 \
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
