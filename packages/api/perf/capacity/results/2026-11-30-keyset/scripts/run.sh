#!/usr/bin/env bash
# Keyset re-measurement for #3381: the harness's full_load sweep (keyset walk, its
# default), then one fresh database per larger size with keyset_probe.py.
set -uo pipefail
H="$(cd "$(dirname "$0")" && pwd)"
OUT="$H/../out"
mkdir -p "$OUT"
PY="${TRUEPPM_REPO:?path to a trueppm checkout}/packages/api/.venv/bin/python"
C="$H/docker-compose.capacity.yml"
export CAPACITY_INTEGRATION_KEY=$("$PY" -c 'import base64,os; print(base64.urlsafe_b64encode(os.urandom(32)).decode())')
export TRUEPPM_CAPACITY_PASSWORD=$("$PY" -c 'import secrets; print(secrets.token_urlsafe(16))')
export CAPACITY_DB_PASSWORD=$("$PY" -c 'import secrets; print(secrets.token_urlsafe(18))')
cd "$H"

fresh() {
  docker compose -f "$C" down -v --remove-orphans >/dev/null 2>&1 || true
  docker compose -f "$C" up -d --wait api >/dev/null 2>&1 || { echo "stack up failed"; docker compose -f "$C" logs --tail 40; exit 1; }
}

{
  echo "== $(date) host load: $(sysctl -n vm.loadavg)"
  docker info --format 'docker NCPU={{.NCPU}} MemTotal={{.MemTotal}} Server={{.ServerVersion}}'
  echo "image $(docker image inspect cap-3381 --format '{{.Id}}')"
  fresh
  echo "pg jit (server default; the app turns it off per connection, #3829): $(docker compose -f "$C" exec -T db psql -U trueppm -d trueppm -Atc 'show jit')"
  echo "== full_load sweep (keyset) $(date)"
  "$PY" run_capacity.py --dimension full_load --out "$OUT"
  for n in 8000 16000 32000 100000; do
    walks=1; [ "$n" -ge 100000 ] && walks=0
    echo "== fresh database, n=$n $(date) load: $(sysctl -n vm.loadavg)"
    fresh
    "$PY" keyset_probe.py "$n" "$walks"
  done
  echo "== done $(date)"
  docker compose -f "$C" down -v --remove-orphans >/dev/null 2>&1
} 2>&1 | tee "$OUT/run.log"
