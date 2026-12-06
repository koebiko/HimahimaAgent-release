#!/usr/bin/env bash
# Keep the forward tunnel to the GPU model gateway alive: local port 18880 to the configured SSH host.
set -uo pipefail
DESTINATION="${MC_MODEL_SSH_HOST:?Set MC_MODEL_SSH_HOST to an SSH alias}"
PORT="${1:-${MC_MODEL_REMOTE_PORT:?Set MC_MODEL_REMOTE_PORT or pass the remote port}}"
while true; do
  ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o ConnectTimeout=15 -L "18880:127.0.0.1:$PORT" "$DESTINATION"
  echo "tunnel dropped, retrying in 3s" >&2
  sleep 3
done
