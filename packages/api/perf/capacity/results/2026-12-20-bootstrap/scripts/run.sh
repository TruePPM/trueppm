#!/usr/bin/env bash
# #3382 capacity re-run: full_load in `bootstrap` mode, then the `keyset` walk on the
# same stack and build, so a cold Schedule load (both reads) can be added up.
set -uo pipefail
WT=<worktree>
H="$WT/packages/api/perf/capacity"
C="$H/docker-compose.capacity.yml"
OUT=<scratch>/cap3382/out
mkdir -p "$OUT/bootstrap" "$OUT/keyset"
PY="$WT/packages/api/.venv/bin/python"
export CAPACITY_INTEGRATION_KEY=$("$PY" -c 'import base64,os; print(base64.urlsafe_b64encode(os.urandom(32)).decode())')
export TRUEPPM_CAPACITY_PASSWORD=$("$PY" -c 'import secrets; print(secrets.token_urlsafe(16))')
export CAPACITY_DB_PASSWORD=$("$PY" -c 'import secrets; print(secrets.token_urlsafe(18))')
cd "$H"
{
  echo "== $(date) host load: $(sysctl -n vm.loadavg)"
  docker info --format 'docker NCPU={{.NCPU}} MemTotal={{.MemTotal}} Server={{.ServerVersion}}'
  echo "image $(docker image inspect cap-3382 --format '{{.Id}} created={{.Created}} rev={{index .Config.Labels "org.opencontainers.image.revision"}}')"
  docker compose -f "$C" down -v --remove-orphans >/dev/null 2>&1 || true
  docker compose -f "$C" up -d --wait api >/dev/null 2>&1 || { echo "stack up failed"; docker compose -f "$C" logs --tail 40; exit 1; }
  echo "== full_load sweep (bootstrap) $(date) load: $(sysctl -n vm.loadavg)"
  CAPACITY_FULL_LOAD_PAGINATION=bootstrap "$PY" run_capacity.py --dimension full_load --out "$OUT/bootstrap"
  echo "== full_load sweep (keyset) $(date) load: $(sysctl -n vm.loadavg)"
  CAPACITY_FULL_LOAD_PAGINATION=keyset "$PY" run_capacity.py --dimension full_load --out "$OUT/keyset"
  echo "== done $(date) load: $(sysctl -n vm.loadavg)"
  docker compose -f "$C" down -v --remove-orphans >/dev/null 2>&1
} 2>&1 | tee "$OUT/run.log"
