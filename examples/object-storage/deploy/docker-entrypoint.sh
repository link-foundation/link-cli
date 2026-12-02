#!/bin/sh
# Starts `clink --serve ADDR --s3` with the arguments given (default: the
# links catalog in /data/s3.links, bytes in /data/s3.links.objects).
#
# Environment:
#   CLINK_S3_LISTEN          address to listen on (default 0.0.0.0:9000)
#   CLINK_S3_ACCESS_KEY      Signature V4 access key (or CLINK_S3_ACCESS_KEY_FILE)
#   CLINK_S3_SECRET_KEY      Signature V4 secret key (or CLINK_S3_SECRET_KEY_FILE)
# The *_FILE forms read Docker Swarm or Kubernetes secrets, e.g.
# /run/secrets/clink_s3_secret_key.
set -eu
for name in CLINK_S3_ACCESS_KEY CLINK_S3_SECRET_KEY; do
  file=$(eval "printf '%s' \"\${${name}_FILE:-}\"")
  if [ -n "$file" ]; then
    value=$(cat "$file")
    export "$name=$value"
  fi
done
exec clink --serve "${CLINK_S3_LISTEN:-0.0.0.0:9000}" --s3 "$@"
