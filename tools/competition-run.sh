#!/usr/bin/env bash
# Competition launcher: local agent against a configured game API, models over the GPU tunnel.
#   tools/competition-run.sh <spec> [state-dir]
# Requires: model gateway running on the GPU host and the forward tunnel on 18880.
set -euo pipefail
cd "$(dirname "$0")/.."
SPEC="${1:-experiments/competition-local-mainline-8h.json}"
STAMP="$(date +%Y%m%d-%H%M%S)"
STATE="${2:-benchmarks/minecraft/runtime/experiment-groups/competition-$(basename "$SPEC" .json)-$STAMP/state.json}"
mkdir -p "$(dirname "$STATE")"
# The tunnel self-heals; a single failed probe must not abort the launch.
for i in $(seq 1 30); do
  if curl -fsS -m 5 http://127.0.0.1:18880/health >/dev/null 2>&1; then break; fi
  if [ "$i" = 30 ]; then echo "model tunnel down (18880)" >&2; exit 1; fi
  sleep 2
done
DEEPSEEK_MODEL=Qwen3.5-4B \
DEEPSEEK_API_KEY=local \
MC_TINYJEV_ENDPOINT=http://127.0.0.1:18880/api/alpha/decisions \
MC_TINYJEV_TOKEN_COUNT_ENDPOINT=http://127.0.0.1:18880/api/alpha/tokens \
MC_GATEWAY_HEALTH_ENDPOINT=http://127.0.0.1:18880/health \
MC_GATEWAY_PLANNER_ENABLED=1 \
node benchmarks/minecraft/experiments.js run \
  --spec "$SPEC" \
  --profiles benchmarks/minecraft/profiles.competition-local.json \
  --state "$STATE"
