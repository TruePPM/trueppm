#!/usr/bin/env bash
# End-to-end OTLP export check against a real OpenTelemetry Collector (#3944).
#
# Starts the collector image docker-compose.o11y.yml pins, runs the API's own
# export pipeline against it once over gRPC and once over HTTP/protobuf, then
# asserts on what the collector wrote out (scripts/otel-e2e/verify.py).
#
# Needs Docker, plus the API's Python environment with a reachable PostgreSQL
# (DATABASE_URL) and Valkey (REDIS_URL); pytest creates its own test database.
#
#   scripts/otel-collector-e2e.sh              # run the check
#   scripts/otel-collector-e2e.sh --self-test  # prove the verifier can fail
#
# Optional: PYTHON (default packages/api/.venv/bin/python, else python3),
# OTEL_E2E_COLLECTOR_HOST (where published ports are reachable; "docker" under
# dind), OTEL_E2E_IMAGE_PREFIX (registry mirror, with no trailing slash).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PYTHON="${PYTHON:-$ROOT/packages/api/.venv/bin/python}"
[ -x "$PYTHON" ] || PYTHON="$(command -v python3)"
VERIFY="$ROOT/scripts/otel-e2e/verify.py"

if [ "${1:-}" = "--self-test" ]; then
  exec "$PYTHON" "$VERIFY" --self-test
fi

command -v docker >/dev/null || { echo "FAIL: docker CLI not found; this check needs Docker" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "FAIL: Docker daemon unreachable; this check needs Docker" >&2; exit 1; }

# One pin for the dev o11y stack and this check, so they cannot drift apart.
IMAGE="$(grep -oE 'otel/opentelemetry-collector-contrib:[^[:space:]]+@sha256:[0-9a-f]{64}' \
  "$ROOT/docker-compose.o11y.yml")" || { echo "FAIL: no pinned collector image in docker-compose.o11y.yml" >&2; exit 1; }
IMAGE="${OTEL_E2E_IMAGE_PREFIX:+$OTEL_E2E_IMAGE_PREFIX/}$IMAGE"

HOST="${OTEL_E2E_COLLECTOR_HOST:-127.0.0.1}"
BIND="0.0.0.0"
[ "$HOST" = "127.0.0.1" ] && BIND="127.0.0.1"

WORK="$(mktemp -d)"
CID=""
cleanup() {
  [ -z "$CID" ] || docker rm -f "$CID" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir "$WORK/in" "$WORK/out"
cp "$ROOT/scripts/otel-e2e/collector.yaml" "$WORK/in/config.yaml"

# docker cp rather than a bind mount: under dind the daemon cannot see this
# filesystem. Root, so the file exporter can write beside the copied config.
CID="$(docker create --user 0:0 -p "$BIND::4317" -p "$BIND::4318" -p "$BIND::8889" \
  "$IMAGE" --config=/otel/config.yaml)"
docker cp "$WORK/in" "$CID:/otel"
docker start "$CID" >/dev/null

ready=""
for _ in $(seq 1 60); do
  if grep -q "Everything is ready" <<<"$(docker logs "$CID" 2>&1)"; then ready=1; break; fi
  [ "$(docker inspect -f '{{.State.Running}}' "$CID")" = "true" ] || break
  sleep 1
done
if [ -z "$ready" ]; then
  echo "FAIL: collector did not become ready" >&2
  docker logs "$CID" >&2
  exit 1
fi

port() { docker port "$CID" "$1/tcp" | sed -n '1s/.*://p'; }
GRPC_PORT="$(port 4317)"
HTTP_PORT="$(port 4318)"
PROM_PORT="$(port 8889)"

RUNS=()
for protocol in grpc http/protobuf; do
  if [ "$protocol" = grpc ]; then
    service=trueppm-e2e-grpc; endpoint="http://$HOST:$GRPC_PORT"
  else
    service=trueppm-e2e-http; endpoint="http://$HOST:$HTTP_PORT"
  fi
  echo "=== emitting over $protocol to $endpoint"
  # -rs and the facts file together stop a skipped test from reading as a pass.
  # --timeout=600: the 180s addopts limit also times test-DB setup (-o timeout= would not override it).
  (cd "$ROOT/packages/api" && env \
    PYTHONPATH="$ROOT/packages/api/src:$ROOT/packages/scheduler/src${PYTHONPATH:+:$PYTHONPATH}" \
    TRUEPPM_OTEL_E2E=1 TRUEPPM_OTEL_E2E_FACTS="$WORK/$service.facts" \
    TRUEPPM_OTEL_ENABLED=true TRUEPPM_OTEL_TRACES_ENABLED=true TRUEPPM_OTEL_METRICS_ENABLED=true \
    OTEL_TRACES_SAMPLER=always_on OTEL_SERVICE_NAME="$service" \
    OTEL_EXPORTER_OTLP_ENDPOINT="$endpoint" OTEL_EXPORTER_OTLP_PROTOCOL="$protocol" \
    "$PYTHON" -m pytest tests/otel_e2e -q -rs -p no:cacheprovider --timeout=600)
  [ -s "$WORK/$service.facts" ] || { echo "FAIL: the emitting test did not run" >&2; exit 1; }
  read -r project_id user_id < "$WORK/$service.facts"
  RUNS+=(--run "$service:$project_id:$user_id")
done

# The batch processor holds data for up to 200ms; scrape after it has drained.
sleep 2
"$PYTHON" -c 'import sys,urllib.request; sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=10).read().decode())' \
  "http://$HOST:$PROM_PORT/metrics" > "$WORK/out/prometheus.txt"
# A graceful stop flushes the file exporters.
docker stop "$CID" >/dev/null
docker cp "$CID:/otel/traces.jsonl" "$WORK/out/traces.jsonl"
docker cp "$CID:/otel/metrics.jsonl" "$WORK/out/metrics.jsonl"

if ! "$PYTHON" "$VERIFY" --dir "$WORK/out" "${RUNS[@]}"; then
  echo "--- collector log (tail)" >&2
  docker logs --tail 40 "$CID" >&2
  exit 1
fi
echo "OK: OTLP export verified against $IMAGE over grpc and http/protobuf"
