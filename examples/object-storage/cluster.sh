#!/usr/bin/env bash
# Cross-language checks of the S3 server, as CI runs them
# (.github/workflows/object-storage.yml, job "Mixed-language cluster"):
#
#   examples/object-storage/cluster.sh [clink A] [clink B] [clink C] [python-with-boto3]
#
#   examples/object-storage/cluster.sh rust/target/debug/clink \
#     "dotnet csharp/Foundation.Data.Doublets.Cli/bin/Release/net10.0/clink.dll" \
#     "node js/server/bin/clink.js" python
#
# 1. An active-active cluster of three nodes, one per clink, over TLS with a
#    self-signed CA (openssl): writes on every node, concurrent writes to one
#    key, deletes and versioning converge; a node that was stopped catches up
#    after its restart.
# 2. Erasure coding 2+1 with each shard on a plain server of another
#    language (`s3:` shards): an object stays readable after one shard server
#    stops, and the scrub writes the lost shard back when it returns.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
read -r -a clink_a <<<"${1:-$root/rust/target/debug/clink}"
read -r -a clink_b <<<"${2:-${clink_a[*]}}"
read -r -a clink_c <<<"${3:-${clink_a[*]}}"
python="${4:-python3}"
examples="$root/examples/object-storage"
work="$(mktemp -d)"
declare -A pids=()
cleanup() {
  local name
  for name in "${!pids[@]}"; do stop "$name"; done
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

# start NAME PORT COMMAND... starts a server in the background and waits for it.
start() {
  local name="$1" port="$2"
  shift 2
  "$@" --serve "127.0.0.1:$port" --s3 --s3-maintain-every 100 >>"$work/$name.log" 2>&1 &
  pids[$name]=$!
  wait_for "$port" || { cat "$work/$name.log" >&2; return 1; }
}

# Interrupts a server as Ctrl+C would, then terminates it if it lingers.
stop() {
  local pid="${pids[$1]:-}"
  [ -n "$pid" ] || return 0
  unset "pids[$1]"
  kill -INT "$pid" 2>/dev/null || { wait "$pid" 2>/dev/null || true; return 0; }
  for _ in $(seq 1 100); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" || true
}

echo "== a self-signed CA and a certificate for 127.0.0.1"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=clink-test-ca -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj /CN=127.0.0.1 \
  -keyout "$work/server.key" -out "$work/server.csr" 2>/dev/null
printf 'subjectAltName=IP:127.0.0.1,DNS:localhost\nauthorityKeyIdentifier=keyid,issuer\n' >"$work/san.ext"
openssl x509 -req -in "$work/server.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" \
  -CAcreateserial -days 2 -extfile "$work/san.ext" -out "$work/server.pem" 2>/dev/null
export AWS_CA_BUNDLE="$work/ca.pem"
tls=(--s3-tls-cert "$work/server.pem" --s3-tls-key "$work/server.key" --s3-tls-ca "$work/ca.pem")
cluster=(--s3-replication sync:1 --s3-reconcile-every 500)

cluster_node() {
  local name="$1" port="$2" peer1="$3" peer2="$4"
  shift 4
  start "$name" "$port" "$@" --db "$work/$name.links" --s3-node-id "$name" "${tls[@]}" \
    "${cluster[@]}" --s3-peer "https://127.0.0.1:$peer1" --s3-peer "https://127.0.0.1:$peer2"
}

echo "== active-active cluster over TLS: ${clink_a[*]} | ${clink_b[*]} | ${clink_c[*]}"
cluster_node a 19201 19202 19203 "${clink_a[@]}"
cluster_node b 19202 19201 19203 "${clink_b[@]}"
cluster_node c 19203 19201 19202 "${clink_c[@]}"
grep -h 'listening' "$work"/[abc].log
grep -q 'tls)' "$work/a.log" || { echo "the banner does not mention tls" >&2; exit 1; }
urls=(https://127.0.0.1:19201 https://127.0.0.1:19202 https://127.0.0.1:19203)
"$python" "$examples/s3_cluster.py" admin secret-key-1 converge "${urls[@]}"
"$python" "$examples/s3_smoke.py" https://127.0.0.1:19202 admin secret-key-1 over-tls

echo "== node b stops; a write to node a still succeeds and reaches b after its restart"
stop b
"$python" "$examples/s3_cluster.py" admin secret-key-1 put "${urls[0]}"
cluster_node b 19202 19201 19203 "${clink_b[@]}"
"$python" "$examples/s3_cluster.py" admin secret-key-1 expect "${urls[@]}"
for name in a b c; do stop "$name"; done
for name in a b c; do echo "-- $name" && cat "$work/$name.log"; done

echo "== erasure coding 2+1 over s3: shards served by the three clinks"
start shard0 19211 "${clink_a[@]}" --db "$work/shard0.links"
start shard1 19212 "${clink_b[@]}" --db "$work/shard1.links"
start shard2 19213 "${clink_c[@]}" --db "$work/shard2.links"
start erasure 19214 "${clink_a[@]}" --db "$work/erasure.links" --s3-erasure 2+1 \
  --s3-shard s3:http://127.0.0.1:19211/shards --s3-shard s3:http://127.0.0.1:19212/shards \
  --s3-shard s3:http://127.0.0.1:19213/shards --s3-scrub-every 200
"$python" "$examples/s3_smoke.py" http://127.0.0.1:19214 admin secret-key-1 erasure
"$python" "$examples/s3_kv.py" http://127.0.0.1:19214 admin secret-key-1 put coded note.txt "survives a lost shard"
stop shard1
"$python" "$examples/s3_kv.py" http://127.0.0.1:19214 admin secret-key-1 expect coded note.txt "survives a lost shard"
echo "ok - the object is decoded from the two remaining shards"
rm -rf "$work"/shard1.links* "$work"/shard1.names.links
start shard1 19212 "${clink_b[@]}" --db "$work/shard1.links"
"$python" - "$work" <<'PY'
import sys, time
import boto3
s3 = boto3.client("s3", endpoint_url="http://127.0.0.1:19212", aws_access_key_id="admin",
                  aws_secret_access_key="secret-key-1", region_name="us-east-1")
deadline = time.time() + 60
count = 0
while time.time() < deadline:
    try:
        count = s3.list_objects_v2(Bucket="shards").get("KeyCount", 0)
    except Exception:
        count = 0
    if count >= 1:
        break
    time.sleep(0.2)
assert count >= 1, "the scrub did not rewrite the lost shards"
print(f"ok - the scrub rewrote {count} lost shard(s) on the emptied shard server")
PY
stop erasure
cat "$work/erasure.log"
echo "all cluster checks passed"
