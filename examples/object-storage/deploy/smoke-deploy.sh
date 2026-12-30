#!/usr/bin/env bash
# Deploys the clink S3 image one way and drives it with boto3, as CI does
# (.github/workflows/object-storage.yml).
#
#   examples/object-storage/deploy/smoke-deploy.sh TARGET
#
# TARGET is one of
#   compose         compose.yml: one node on a volume; the data survives a restart
#   ram             compose.ram.yml: tmpfs, RAM blobs and an in-RAM LFS volume
#   replicated      compose.replicated.yml: a write reaches both replicas
#   swarm           stack.yml on a single-node swarm, keys as Swarm secrets
#   k8s-base        k8s/base: one pod on a PVC; the data survives a pod restart
#   k8s-memory      k8s/memory: one pod on a RAM-backed emptyDir
#   k8s-replicated  k8s/replicated: a write reaches both replica pods
#
# The image must exist first (docker build -f examples/object-storage/deploy/Dockerfile
# -t clink-s3:local .); the k8s targets also need it inside the cluster
# (`kind load docker-image clink-s3:local` or `minikube image load clink-s3:local`).
# PYTHON names an interpreter with boto3 (default python3).
# CI_VERBOSE=true prints each readiness result, without credentials.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
examples="$(cd "$here/.." && pwd)"
python="${PYTHON:-python3}"
access=clink
secret=clink-secret
target="${1:?usage: smoke-deploy.sh compose|ram|replicated|swarm|k8s-base|k8s-memory|k8s-replicated}"
# Undo steps, run newest first when the script exits.
cleanup=()
undo() {
  for ((i = ${#cleanup[@]} - 1; i >= 0; i--)); do eval "${cleanup[i]}" || true; done
}
trap undo EXIT

# A published port can accept TCP before the service answers. Bound the
# entire transfer, including the body, as well as the overall startup wait.
wait_http() {
  local deadline=$((SECONDS + 120)) code status
  echo "Waiting for S3 at $1"
  while ((SECONDS < deadline)); do
    status=0
    code="$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "$1/")" || status=$?
    if [[ ${CI_VERBOSE:-} == true ]]; then
      echo "$1 curl=$status http=$code" >&2
    fi
    # The unsigned request normally gets AccessDenied. A partial reply
    # can also have a status code, so require curl to complete successfully.
    if [[ $status == 0 && ( $code == 403 || $code == 200 ) ]]; then return 0; fi
    sleep 1
  done
  echo "S3 not ready at $1 after 120s (curl=$status http=$code)" >&2
  return 1
}

smoke() { "$python" "$examples/s3_smoke.py" "$1" "$access" "$secret" "${2:-smoke}"; }
kv() { "$python" "$examples/s3_kv.py" "$1" "$access" "$secret" "${@:2}"; }

compose() {
  local file="$1"
  shift
  docker compose -p clink-s3-smoke -f "$here/$file" "$@"
}

up() {
  cleanup+=("compose $1 logs; compose $1 down -v")
  compose "$1" up -d --no-build
}

port_forward() {
  local resource="$1" port="$2"
  kubectl port-forward "$resource" "$port:9000" >/dev/null 2>&1 &
  cleanup+=("kill $!")
  wait_http "http://127.0.0.1:$port"
}

k8s_apply() {
  local overlay="$here/k8s/$1"
  cleanup+=("kubectl get pods -o wide; kubectl logs -l app.kubernetes.io/part-of=clink-s3 --all-containers --tail=50; kubectl delete -k $overlay --wait=true")
  kubectl apply -k "$overlay"
}

rollout() { kubectl rollout status "statefulset/$1" --timeout=180s; }

case "$target" in
compose)
  up compose.yml
  wait_http http://127.0.0.1:9000
  smoke http://127.0.0.1:9000
  kv http://127.0.0.1:9000 put kept note "links and files on a volume"
  compose compose.yml restart s3
  wait_http http://127.0.0.1:9000
  kv http://127.0.0.1:9000 expect kept note "links and files on a volume"
  ;;
ram)
  up compose.ram.yml
  for port in 9000 9001 9002; do
    wait_http "http://127.0.0.1:$port"
    smoke "http://127.0.0.1:$port" "ram-$port"
  done
  ;;
replicated)
  up compose.replicated.yml
  for port in 9000 9011 9012; do wait_http "http://127.0.0.1:$port"; done
  smoke http://127.0.0.1:9000
  kv http://127.0.0.1:9000 put mirrored doc "written once, stored three times"
  kv http://127.0.0.1:9011 expect mirrored doc "written once, stored three times"
  kv http://127.0.0.1:9012 expect mirrored doc "written once, stored three times"
  ;;
swarm)
  if [ "$(docker info --format '{{.Swarm.LocalNodeState}}')" != active ]; then
    # The normal output includes a worker join token.
    docker swarm init --advertise-addr 127.0.0.1 >/dev/null
    cleanup+=("docker swarm leave --force")
  fi
  printf %s "$access" | docker secret create clink_s3_access_key -
  printf %s "$secret" | docker secret create clink_s3_secret_key -
  cleanup+=("docker secret rm clink_s3_access_key clink_s3_secret_key")
  cleanup+=("docker service ls; docker service logs clink-smoke_primary --tail 50; docker stack rm clink-smoke; sleep 10")
  docker stack deploy --detach=true -c "$here/stack.yml" clink-smoke
  for port in 9000 9011 9012; do wait_http "http://127.0.0.1:$port"; done
  smoke http://127.0.0.1:9000
  kv http://127.0.0.1:9000 put mirrored doc "replicated across a swarm"
  kv http://127.0.0.1:9011 expect mirrored doc "replicated across a swarm"
  kv http://127.0.0.1:9012 expect mirrored doc "replicated across a swarm"
  ;;
k8s-base)
  k8s_apply base
  rollout clink-s3
  port_forward svc/clink-s3 19300
  smoke http://127.0.0.1:19300
  kv http://127.0.0.1:19300 put kept note "links and files on a PVC"
  kubectl delete pod clink-s3-0 --wait=true
  kubectl wait --for=condition=Ready pod/clink-s3-0 --timeout=180s
  port_forward pod/clink-s3-0 19301
  kv http://127.0.0.1:19301 expect kept note "links and files on a PVC"
  ;;
k8s-memory)
  k8s_apply memory
  rollout clink-s3
  port_forward svc/clink-s3 19300
  smoke http://127.0.0.1:19300
  ;;
k8s-replicated)
  k8s_apply replicated
  rollout clink-s3-replica
  rollout clink-s3
  port_forward svc/clink-s3 19300
  port_forward pod/clink-s3-replica-0 19301
  port_forward pod/clink-s3-replica-1 19302
  smoke http://127.0.0.1:19300
  kv http://127.0.0.1:19300 put mirrored doc "replicated across pods"
  kv http://127.0.0.1:19301 expect mirrored doc "replicated across pods"
  kv http://127.0.0.1:19302 expect mirrored doc "replicated across pods"
  ;;
*)
  echo "unknown target $target" >&2
  exit 2
  ;;
esac
echo "deployment smoke test passed: $target"
