#!/usr/bin/env bash
# Passive (baseline) OWASP ZAP scan of a seeded API stack, driven by the OpenAPI
# schema (#4241). Runs inside the ZAP image; the `api:zap` CI job is the caller.
#
# Needs DATABASE_URL and REDIS_URL for a THROWAWAY database: the schema import
# sends every documented method, including writes and deletes, as the seeded
# owner. Never point it at data you want to keep.
set -euo pipefail

: "${DATABASE_URL:?}" "${REDIS_URL:?}" "${INTEGRATION_USER_EMAIL:?}" "${INTEGRATION_USER_PASSWORD:?}"
# Fewer distinct /api/v1/ URLs answering 2xx than this means the scan did not get
# in, and a clean report from it proves nothing.
min_ok="${ZAP_MIN_OK_URLS:?}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
out="${ZAP_OUT_DIR:-$root}"
base="http://127.0.0.1:8000"

export PATH="$HOME/.local/bin:$PATH"
# The image's Python is externally managed and has no venv module; the job
# container is thrown away, so a user install is contained.
pip install --user --break-system-packages --quiet \
  "$root/packages/scheduler" "$root/packages/api[binary]"

cd "$root/packages/api"
export PYTHONPATH="$root/packages/api/src"
python3 manage.py migrate --noinput >"$out/zap-migrate.log" 2>&1
python3 manage.py seed_integration_fixtures
python3 -m uvicorn trueppm_api.asgi:application --host 127.0.0.1 --port 8000 \
  --no-access-log >"$out/uvicorn-zap.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
timeout 60 sh -c "until curl -sf $base/api/v1/health/ >/dev/null; do sleep 1; done"

token="$(curl -sf -X POST "$base/api/v1/auth/token/" -H 'Content-Type: application/json' \
  -d "{\"username\":\"$INTEGRATION_USER_EMAIL\",\"password\":\"$INTEGRATION_USER_PASSWORD\"}" |
  python3 -c 'import sys, json; print(json.load(sys.stdin)["access"])')"
export ZAP_AUTH_HEADER_VALUE="Bearer $token"
export ZAP_AUTH_HEADER_SITE="127.0.0.1"

mkdir -p /zap/wrk
cp "$root/.zap/api-scan.conf" /zap/wrk/api-scan.conf
rm -f /zap/wrk/zap-coverage.json
# The published schema names a templated server ({scheme}://{host}), which ZAP
# would follow instead of the stack under test, so point the copy at it.
curl -sf "$base/api/schema/?format=json" | python3 -c '
import json, sys
schema = json.load(sys.stdin)
schema["servers"] = [{"url": sys.argv[1]}]
json.dump(schema, sys.stdout)
' "$base" >/zap/wrk/openapi.json

# -S is safe mode: passive rules only, no active scan. Exit 1 = a FAIL rule,
# 2 = a WARN (an untriaged finding); both are red. The scanner prints each rule and
# URL, and this project's job logs are public, so its output goes to an artifact.
status=0
zap-api-scan.py -t openapi.json -f openapi -O "$base" -S -c api-scan.conf \
  -J zap-report.json --hook="$root/.zap/hooks.py" >"$out/zap-scan.log" 2>&1 || status=$?
cp /zap/wrk/zap-report.json /zap/wrk/zap-coverage.json "$out/" || status=3
echo "zap exit status: $status (details: zap-report.json and zap-scan.log in the job artifacts, Developer role or higher)"

python3 - "$out/zap-coverage.json" "$min_ok" <<'PY'
import json, sys

seen = json.load(open(sys.argv[1], encoding="utf-8"))
# Named counts only: this line is in a public log.
print("zap coverage:", *(f"{key}={seen[key]}" for key in ("messages", "ok_urls", "unauthorized_urls")))
if seen["ok_urls"] < int(sys.argv[2]):
    sys.exit(f"NOT MEASURED: only {seen['ok_urls']} API URLs answered 2xx, need {sys.argv[2]}")
PY
exit "$status"
