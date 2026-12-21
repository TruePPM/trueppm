#!/usr/bin/env bash
# Dev and demo docker-compose boot drills (#4026).
#
# installation.md leads every evaluator through `docker compose up -d`
# (docker-compose.yml, the DEVELOPMENT stack) and try-it.md leads through
# `docker compose -f docker-compose.demo.yml up` (the public read-only demo
# stack) — the two paths most people actually take before ever touching
# docker-compose.prod.yml. Until this script, nothing booted either one:
# compose:image-pins and compose:project-names (see .gitlab-ci.yml) only render
# and grep the YAML statically. scripts/prod-compose-drill.sh proved a compose
# file rendering clean is not evidence it boots (#2817, #2828 found four
# independently fatal faults invisible to `docker compose config`); the dev and
# demo stacks carried exactly that same unproven status.
#
# One script, two modes (DRILL_MODE=dev|demo), mirroring the TLS_MODE parameter
# on scripts/prod-compose-drill.sh rather than forking a second file: both legs
# share the "own compose project, forced teardown, poll for health, curl the
# routes" shape, and a shared script keeps that shape from drifting between the
# two the way two independent scripts eventually would.
#
# ── dev leg (DRILL_MODE=dev) ──────────────────────────────────────────────────
# Boots the UNMODIFIED docker-compose.yml, building the api/web images from
# THIS commit's source (`docker compose up -d --build`) — the dev target is a
# distinct build path from the runtime image ci:build-deploy-images produces
# (packages/api/Dockerfile's `dev` stage skips the compiled psycopg extra;
# packages/web/Dockerfile's `dev` stage runs the Vite dev server, not the nginx
# serve stage), so nothing else in CI exercises it. Asserts:
#   1. db, valkey, api reach the `healthy` state their own healthchecks define
#      (api's IS `/api/v1/readyz`, so this doubles as the migration-completion
#      check the compose file relies on for `depends_on: condition:
#      service_healthy`);
#   2. GET /api/v1/readyz reports `status: ok` through the published port;
#   3. `/tmp/trueppm_admin_password` exists in the api container and the
#      password it holds authenticates — the exact two-line retrieval
#      installation.md hands every evaluator;
#   4. GET :5173/ (the Vite dev server) returns the SPA document;
#   5. `celery -A trueppm_api.celery inspect ping` gets a reply from the
#      worker;
#   6. GET /api/v1/health/beat/ returns 200, proving celery-beat actually
#      dispatches CELERY_BEAT_SCHEDULE rather than merely being declared.
#   7. neither the worker nor beat queried a half-migrated schema on first
#      boot: no `relation/column ... does not exist` in their logs and no
#      `deadlock detected` in the db log (#5426). The stack comes up healthy
#      either way, so 1-6 cannot see it.
#   8. restarting `api` with a new migration does not migrate alongside the
#      running worker (#5428): a no-op migration is dropped into the
#      bind-mounted source, the worker must stop itself, and the restarted
#      api's `migrate_locked --drain-workers` must log that no worker was
#      running before it applies the migration. The worker must then come back.
#
# ── demo leg (DRILL_MODE=demo) ────────────────────────────────────────────────
# Boots the UNMODIFIED docker-compose.demo.yml. Its `api`/`web` images
# reference `ghcr.io/trueppm/{api,web}:${APP_VERSION:-latest}` — a PUBLISHED
# release tag, not a build context (#939, #2271) — so a naive `up` on a non-tag
# pipeline would drill the last release's code, not this commit's, silently
# widening the gap between "what CI proved" and "what merged" for any compose-
# or nginx-template change bundled with an application change. This script
# retags the SAME per-commit images ci:build-deploy-images already built (see
# the identical step in scripts/prod-compose-drill.sh) under the `ghcr.io/
# trueppm/*:latest` names the demo file resolves, so the drill boots HEAD code
# through an unmodified compose file and pulls nothing from GHCR. That is the
# deliberate accommodation the prod drill also makes, and the only one made
# here.
#
# Consequence worth stating plainly: this proves the demo BOOT CHAIN (compose
# wiring, migrations, seed, the nginx allowlist, the share-link mint) against
# HEAD. It does not exercise the edge WAF / challenge rules, the try.trueppm.com
# TLS termination, or anything about the real hosted demo's edge — those are
# outside a compose file entirely.
#
# Asserts:
#   1. db, valkey reach `healthy`; api-init and demo-seed each exit 0; api
#      reaches `healthy`;
#   2. demo-seed's log contains the printed share URL, and following it
#      through nginx returns the SPA document (200, text/html) — the same
#      "read the logs, open the link" path try-it.md documents;
#   3. the underlying share API endpoint (`/api/v1/share/schedule/<token>/`)
#      answers 200 with no authentication — the demo's one real data plane;
#   4. the nginx allowlist in deployment.md's "Public route" table holds:
#      `/api/v1/health/` is reachable, `/robots.txt` disallows everything and
#      carries `X-Robots-Tag: noindex`, and three representative DISALLOWED
#      routes (`/api/v1/auth/token/`, `/api/v1/programs/`, `/admin/`) come
#      back closed — 404 for the two bare `/api/` catch-all routes, and
#      `/admin/`'s explicit `deny all` (403, never reaching Django).
#
# ── shared shape ──────────────────────────────────────────────────────────────
# Own compose project per mode (trueppm-{dev,demo}-drill), FORCED via
# COMPOSE_PROJECT_NAME rather than left to the compose file's own `name:` pin
# (`trueppm-dev` / `trueppm-demo`) — those pins exist so a developer's real dev
# stack and the public demo never collide with each other or with
# docker-compose.prod.yml (#3928); this drill must equally never collide with a
# developer's *actual* running stack. Teardown always runs `down -v` — the
# volumes are throwaway CI artifacts, and leaving a populated postgres_data
# behind would let the next run skip migrations and pass for the wrong reason
# (same reasoning as scripts/prod-compose-drill.sh).
#
# Expects a working Docker daemon (dind in CI) with docker compose v2, curl,
# and python3 on PATH.
set -euo pipefail

# Shared sed program for indenting diagnostic output (compose ps/logs, curl
# bodies) by 2 spaces when it is echoed to stderr.
SED_INDENT2='s/^/  /'

DRILL_MODE="${DRILL_MODE:-}"
case "${DRILL_MODE}" in
  dev|demo) ;;
  *) echo "DRILL_MODE must be 'dev' or 'demo' (got '${DRILL_MODE}')" >&2; exit 2 ;;
esac

# Host the drill reaches the stack's published ports on. In CI the dind
# service is addressable as `docker`; locally the daemon publishes on the
# loopback.
PROBE_HOST="${PROBE_HOST:-docker}"
READY_TIMEOUT="${READY_TIMEOUT:-300}"
# beat-heartbeat runs on a 30s period (settings/base.py CELERY_BEAT_SCHEDULE);
# three periods of headroom keeps a loaded shared runner from reading as a dead
# scheduler. Dev leg only — the demo stack runs no celery/beat at all (it is
# read-only, so nothing ever needs auto-scheduling).
BEAT_TIMEOUT="${BEAT_TIMEOUT:-120}"

REGISTRY="${CI_REGISTRY:-registry.gitlab.com}"
IMAGE_REPO="${IMAGE_REPO:-${REGISTRY}/trueppm/trueppm}"
RELEASE_IMAGE_TAG="${RELEASE_IMAGE_TAG:-latest}"

# Authenticate Docker Hub pulls for both legs (#4202); no-op without DOCKERHUB_* vars.
. "$(dirname "${BASH_SOURCE[0]}")/lib/dockerhub-auth.sh"  # optional Docker Hub auth (#4202)
dockerhub_login
if [ "${DRILL_MODE}" = "dev" ]; then
  COMPOSE_FILE="docker-compose.yml"
  export COMPOSE_PROJECT_NAME="trueppm-dev-drill"
  API_BASE_URL="http://${PROBE_HOST}:8000"
  WEB_BASE_URL="http://${PROBE_HOST}:5173"
else
  COMPOSE_FILE="docker-compose.demo.yml"
  export COMPOSE_PROJECT_NAME="trueppm-demo-drill"
  BASE_URL="http://${PROBE_HOST}"
fi

log()  { echo "==> [${DRILL_MODE}] $*"; }
fail() { echo "FAIL [${DRILL_MODE}]: $*" >&2; exit 1; }

compose() { docker compose -f "${COMPOSE_FILE}" "$@"; }

# ── dind caveat, mirroring scripts/prod-compose-drill.sh (#2817/#2828) ────────
# `docker compose` runs in THIS container but the daemon lives in the dind
# service, so a bind mount's SOURCE path is resolved by the daemon — on its
# own filesystem, where our checkout does not exist. Docker's response to a
# missing bind source is to create it as an empty DIRECTORY. `api` (and
# celery/celery-beat, which share its image) tolerate this silently: their
# PYTHONPATH prepends the bind-mounted src dir ahead of the venv's already-
# installed copy, and Python just falls through to the installed copy when
# the override directory is empty, so they boot fine but silently lose hot-
# reload of this commit's source. `web`'s `npm run dev` and `nginx`'s
# `envsubst` have no such fallback and hard-fail instead — `npm error ...
# ENOENT ... package.json` and `envsubst: ... Is a directory` respectively.
#
# Fix: place the checkout on the daemon's filesystem at the SAME absolute
# path first, via a throwaway container mounting `-v /:/host` on the dind
# root, so the compose files' relative bind sources resolve to real files —
# the identical mechanism scripts/prod-compose-drill.sh's
# sync_checkout_to_daemon uses for nginx/active.conf.template.
#
# Some runners share the job's builds volume with the dind service, so
# `/host${PWD}` IS this checkout rather than a copy of it (#4066). There the
# sync is not merely redundant but destructive: the extractor's `rm -rf` deletes
# the very files the sending tar is still streaming, and a tree the size of
# packages/web loses that race every time. Probe for the shared view first and
# skip the sync when the daemon already sees our files.
daemon_shares_checkout() {
  local marker=".compose-drill-probe.$$" rc=0
  : > "${marker}"
  docker run --rm -v /:/host alpine:3 test -e "/host${PWD}/${marker}" || rc=$?
  rm -f "${marker}"
  return "${rc}"
}

sync_checkout_to_daemon() {
  if daemon_shares_checkout; then
    log "dind daemon already sees this checkout (shared builds volume) — skipping sync of $*"
    return 0
  fi
  local paths=("$@") targets
  targets="$(printf "'/host${PWD}/%s' " "${paths[@]}")"
  tar -C "${PWD}" -cf - "${paths[@]}" \
    | docker run --rm -i -v /:/host alpine:3 \
        sh -c "rm -rf ${targets} && mkdir -p '/host${PWD}' && tar -C '/host${PWD}' -xf -"
}

dump_diagnostics() {
  echo "======== DIAGNOSTICS (${DRILL_MODE} compose stack did not reach a healthy state) ========" >&2
  compose ps -a 2>&1 | sed "$SED_INDENT2" >&2 || true
  local services
  services="$(compose config --services 2>/dev/null || true)"
  for svc in ${services}; do
    echo "---- logs: ${svc} ----" >&2
    compose logs --tail=120 "${svc}" 2>&1 | sed "$SED_INDENT2" >&2 || true
  done
}

teardown() {
  local status=$?
  # The #5428 step writes a throwaway migration into the checkout; never leave it.
  [ -z "${DRILL_MIGRATION:-}" ] || rm -f "${DRILL_MIGRATION}"
  [ "${status}" -eq 0 ] || dump_diagnostics
  log "tearing down (down -v)"
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  return "${status}"
}
trap teardown EXIT

# Poll a container's Docker healthcheck status (not `compose ps`'s formatted
# text, which changes shape across compose versions) until it reports
# "healthy", or fail with diagnostics on timeout.
wait_healthy() {
  local service="$1" timeout="${2:-${READY_TIMEOUT}}" deadline cid status
  deadline=$(( $(date +%s) + timeout ))
  while :; do
    cid="$(compose ps -q "${service}" 2>/dev/null || true)"
    if [ -n "${cid}" ]; then
      status="$(docker inspect --format '{{.State.Health.Status}}' "${cid}" 2>/dev/null || echo "")"
      [ "${status}" = "healthy" ] && return 0
      [ "${status}" = "unhealthy" ] && fail "${service} reported unhealthy (see diagnostics)"
    fi
    [ "$(date +%s)" -lt "${deadline}" ] || fail "${service} did not become healthy within ${timeout}s"
    sleep 3
  done
}

# Poll a one-shot service (api-init, demo-seed) to exit 0, or fail on any
# non-zero exit or timeout. Mirrors scripts/prod-compose-drill.sh's api-init
# wait exactly.
wait_exited_zero() {
  local service="$1" timeout="${2:-${READY_TIMEOUT}}" deadline state
  deadline=$(( $(date +%s) + timeout ))
  while :; do
    state="$(compose ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}' 2>/dev/null | awk -v s="${service}" '$1==s{print $2" "$3}')"
    case "${state}" in
      "exited 0") return 0 ;;
      exited*) fail "${service} exited non-zero: ${state}" ;;
    esac
    [ "$(date +%s)" -lt "${deadline}" ] || fail "${service} did not complete within ${timeout}s"
    sleep 3
  done
}

http_code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

wait_http_200() {
  local url="$1" timeout="${2:-${READY_TIMEOUT}}" deadline
  deadline=$(( $(date +%s) + timeout ))
  until [ "$(http_code "${url}")" = "200" ]; do
    [ "$(date +%s)" -lt "${deadline}" ] || {
      curl -s "${url}" | sed "$SED_INDENT2" >&2 || true
      fail "GET ${url} did not return 200 within ${timeout}s"
    }
    sleep 3
  done
}

# ============================================================================
if [ "${DRILL_MODE}" = "dev" ]; then

  # scripts/demo-init-secrets.sh is the `secrets-init` service's bind source (#4672):
  # unsynced, the daemon invents an empty directory there and /secrets/env is never
  # written, so api and celery die sourcing it.
  log "syncing bind-mount sources onto the dind daemon filesystem (packages/api/src, packages/web, demo-init-secrets.sh)"
  sync_checkout_to_daemon packages/api/src packages/web scripts/demo-init-secrets.sh

  # Vite 5+'s server.allowedHosts rejects a Host header it does not
  # recognize (docker-compose.yml's own default covers localhost/127.0.0.1/
  # the --host bind address, right for every real `docker compose up`) —
  # "docker" is not a hostname a real browser would ever send; it exists
  # only because this drill reaches the published port through the dind
  # service under that name (PROBE_HOST, see the header comment). Same CI-
  # only-plumbing reasoning as the demo leg's ALLOWED_HOSTS export below.
  export DEV_SERVER_ALLOWED_HOSTS="${PROBE_HOST}"

  # docker-compose.yml publishes api/web on 127.0.0.1 by default (#4648). The
  # drill reaches them through the dind service (PROBE_HOST), where a loopback
  # publish is unreachable from this job container, so bind all interfaces on
  # the isolated, throwaway dind daemon only.
  export TRUEPPM_DEV_BIND_ADDR=0.0.0.0

  log "booting the unmodified dev stack (docker compose up -d --build)"
  compose up -d --build

  log "waiting for db, valkey, api to report healthy"
  wait_healthy db
  wait_healthy valkey
  wait_healthy api

  log "waiting for secrets-init to generate the per-install SECRET_KEY"
  wait_exited_zero secrets-init
  # #4672: the dev stack must run on a generated key, never the published
  # default. Compare inside the container; the value is never echoed.
  dev_key_out="$(compose exec -T api /bin/sh -c \
      'if [ -s /secrets/secret_key ] && ! grep -q dev-secret-key-change-in-prod /secrets/env; then echo OK; else echo BAD; fi')" \
    || fail "could not inspect /secrets in the api container"
  [ "${dev_key_out}" = "OK" ] || fail "dev SECRET_KEY is missing or is the published default (got '${dev_key_out}')"

  # #5226: a process exec'd into the running api container does not inherit the
  # JWT_SIGNING_KEY the start command exports, so settings must load the key
  # file the start command wrote. `check` fails with ImproperlyConfigured if
  # that file or the settings fallback regresses.
  log "asserting an exec'd manage.py check loads settings in the dev api"
  compose exec -T api python manage.py check >/dev/null 2>&1 \
    || fail "manage.py check failed in an exec'd dev api shell — JWT signing key file not written or not read (#5226)"

  log "asserting GET /api/v1/readyz reports ok"
  readyz="$(curl -s "${API_BASE_URL}/api/v1/readyz")"
  grep -q '"status": *"ok"' <<<"${readyz}" || fail "readyz is not ok: ${readyz}"

  log "reading the bootstrapped admin password from /tmp/trueppm_admin_password"
  admin_password="$(compose exec -T api cat /tmp/trueppm_admin_password | tr -d '\r\n')"
  [ -n "${admin_password}" ] || fail "admin password file was empty — create_admin did not write it"

  # create_admin defaults DJANGO_SUPERUSER_EMAIL to admin@example.com when
  # unset (docker-compose.yml sets neither), so the username is its local
  # part — matching installation.md's own curl example.
  log "obtaining an admin JWT"
  token="$(curl -s -X POST "${API_BASE_URL}/api/v1/auth/token/" \
    -H 'Content-Type: application/json' \
    -d "{\"username\":\"admin\",\"password\":\"${admin_password}\"}" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin).get("access",""))')"
  [ -n "${token}" ] || fail "could not obtain an admin JWT — the retrieved password did not authenticate"

  # A token signed with the PUBLIC dev SECRET_KEY must be rejected (#4648): the
  # api generates its own JWT_SIGNING_KEY at start. Re-sign the real token's
  # claims (same user_id) with the old public key and expect 401. The real
  # token is the positive control: the beat check below requires it to get 200.
  log "asserting a JWT forged with the public dev SECRET_KEY is rejected"
  forged="$(TOKEN="${token}" python3 - <<'PY'
import base64, hashlib, hmac, json, os
def b64(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
payload = os.environ["TOKEN"].split(".")[1]
payload += "=" * (-len(payload) % 4)
claims = base64.urlsafe_b64decode(payload)
head = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
body = b64(claims)
sig = hmac.new(b"dev-secret-key-change-in-prod", f"{head}.{body}".encode(), hashlib.sha256).digest()
print(f"{head}.{body}.{b64(sig)}")
PY
)"
  [ -n "${forged}" ] || fail "could not build the forged token"
  forged_code="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${forged}" "${API_BASE_URL}/api/v1/health/beat/")"
  [ "${forged_code}" = "401" ] || fail "a JWT signed with the public dev SECRET_KEY got HTTP ${forged_code}, expected 401"

  log "waiting for the Vite dev server on :5173 to serve the SPA"
  wait_http_200 "${WEB_BASE_URL}/"
  web_headers="$(curl -s -o /dev/null -D - "${WEB_BASE_URL}/")"
  grep -qi '^content-type:.*text/html' <<<"${web_headers}" || \
    fail "GET ${WEB_BASE_URL}/ did not carry a text/html content-type"

  log "waiting for the celery worker to report healthy (heartbeat file, #3346)"
  wait_healthy celery

  log "asserting the celery worker answers inspect ping"
  # inspect ping forks a full Django import into the worker being measured
  # (#3236), so it is deliberately NOT the healthcheck itself — but it is the
  # right assertion here, since it is the exact command
  # installation.md#4-celery-worker---consuming-the-queue hands an operator.
  # Retried rather than one-shot: it can transiently miss just after the
  # worker's own healthcheck first goes green.
  deadline=$(( $(date +%s) + 60 ))
  while :; do
    ping_out="$(compose exec -T celery celery -A trueppm_api.celery inspect ping 2>&1 || true)"
    grep -qi 'pong' <<<"${ping_out}" && break
    [ "$(date +%s)" -lt "${deadline}" ] || fail "celery inspect ping got no pong: ${ping_out}"
    sleep 3
  done

  log "waiting for GET /api/v1/health/beat/ to return 200 (proves celery-beat dispatches)"
  deadline=$(( $(date +%s) + BEAT_TIMEOUT ))
  until [ "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${token}" "${API_BASE_URL}/api/v1/health/beat/")" = "200" ]; do
    [ "$(date +%s)" -lt "${deadline}" ] || {
      compose logs --tail=60 celery-beat 2>&1 | sed "$SED_INDENT2" >&2 || true
      fail "/api/v1/health/beat/ never returned 200 within ${BEAT_TIMEOUT}s — celery-beat is declared but not dispatching"
    }
    sleep 5
  done

  # Run last, once beat has provably dispatched (above), so both startup
  # lines below are in the logs.
  # #5426: celery and celery-beat must not query the schema before api's
  # migrate finishes (their `depends_on: api: service_healthy`). Without that
  # ordering the stack still comes up healthy, so the health checks above
  # cannot see the regression; the worker's task tracebacks can. A query
  # against a half-migrated schema logs `relation "x" does not exist` or
  # `column x does not exist` in the WORKER's log (beat only dispatches, so
  # its log carries none of it), and a lock deadlock with the migrate logs
  # `deadlock detected` in the db log whichever side Postgres cancels.
  log "asserting celery/celery-beat issued no query against a half-migrated schema (#5426)"
  premigration_re='(relation "[^"]+"|column [A-Za-z0-9_."]+) does not exist|deadlock detected'
  # Captured into variables, then grepped from here-strings: no pipe, so
  # neither a failed `logs` (checked) nor grep -q's early exit (SIGPIPE under
  # pipefail) can turn into a silent pass.
  worker_logs="$(compose logs --no-color celery celery-beat 2>&1)" \
    || fail "could not read the celery/celery-beat logs: ${worker_logs}"
  db_logs="$(compose logs --no-color db 2>&1)" \
    || fail "could not read the db logs: ${db_logs}"
  # Positive controls: both processes' startup lines are in what was read, so
  # an empty or truncated capture cannot pass for a clean one.
  grep -qE 'celery@[^ ]+ ready\.' <<<"${worker_logs}" \
    || fail "the celery worker's 'ready.' line is not in its log; the pre-migration query check would be vacuous"
  grep -q 'beat: Starting' <<<"${worker_logs}" \
    || fail "celery-beat's 'beat: Starting' line is not in its log; the pre-migration query check would be vacuous"
  if grep -qE "${premigration_re}" <<<"${worker_logs}"; then
    grep -E "${premigration_re}" <<<"${worker_logs}" | sed -n 1,20p | sed "$SED_INDENT2" >&2 || true
    fail "celery/celery-beat queried the schema before migrations finished (#5426)"
  fi
  if grep -q 'deadlock detected' <<<"${db_logs}"; then
    grep -E -A3 'deadlock detected' <<<"${db_logs}" | sed -n 1,20p | sed "$SED_INDENT2" >&2 || true
    fail "PostgreSQL logged a deadlock during first boot (#5426)"
  fi

  # #5428: `depends_on` orders only a first boot. A restart of `api` with a new
  # migration is ordered by the worker's schema guard (it stops itself) and the
  # api command's `migrate_locked --drain-workers` (it waits for that). Without
  # either the restart still comes up healthy, so assert the log lines that only
  # the ordered path prints. The migration is a no-op on the highest-numbered
  # notifications migration, written into the checkout and synced to the daemon.
  drill_leaf="$(cd packages/api/src/trueppm_api/apps/notifications/migrations && ls [0-9][0-9][0-9][0-9]_*.py | sort | tail -n 1)"
  drill_leaf="${drill_leaf%.py}"
  [[ "${drill_leaf}" =~ ^[0-9]{4}_[A-Za-z0-9_]+$ ]] || fail "could not find the notifications leaf migration (got '${drill_leaf}')"
  DRILL_MIGRATION="packages/api/src/trueppm_api/apps/notifications/migrations/9999_drill_5428_restart_order.py"
  log "restart ordering (#5428): adding ${DRILL_MIGRATION##*/} (after ${drill_leaf}) under the running worker"
  cat > "${DRILL_MIGRATION}" <<MIGRATION
from django.db import migrations


class Migration(migrations.Migration):
    dependencies = [("notifications", "${drill_leaf}")]
    operations = [migrations.RunSQL("SELECT 1", migrations.RunSQL.noop)]
MIGRATION
  sync_checkout_to_daemon "${DRILL_MIGRATION}"

  deadline=$(( $(date +%s) + 90 ))
  until grep -q 'unapplied migration(s) on disk' <<<"$(compose logs --no-color celery 2>&1)"; do
    [ "$(date +%s)" -lt "${deadline}" ] \
      || fail "the celery worker did not stop itself for the pending migration within 90s (#5428 schema guard)"
    sleep 3
  done

  # Read only what the api printed AFTER the restart. The first boot already
  # logged 'No Celery worker is running; migrating.' (fresh database, and
  # depends_on holds `celery` back until api is healthy), so a whole-log grep
  # would pass on a restart that skipped the drain entirely. The cut-off comes
  # from the DAEMON's clock (`docker info`), the same clock that stamps each
  # log line, because the drill's container and the dind daemon need not agree
  # on the time. RFC3339Nano is a format `logs --since` accepts.
  restart_since="$(docker info --format '{{.SystemTime}}' 2>&1)" \
    || fail "could not read the Docker daemon's clock: ${restart_since}"
  [[ "${restart_since}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(Z|[+-][0-9]{2}:[0-9]{2})$ ]] \
    || fail "the Docker daemon reported an unexpected SystemTime '${restart_since}'"
  log "restarting api (daemon time ${restart_since}); it must wait for the worker before migrating"
  compose restart api
  wait_healthy api
  api_logs="$(compose logs --no-color --since "${restart_since}" api 2>&1)" \
    || fail "could not read the api logs since ${restart_since}: ${api_logs}"
  grep -q 'Applying notifications.9999_drill_5428_restart_order' <<<"${api_logs}" \
    || fail "the restarted api did not apply the drill migration; the ordering check would be vacuous"
  grep -q 'No Celery worker is running; migrating.' <<<"${api_logs}" \
    || fail "the restarted api migrated without seeing the worker stopped (#5428)"
  if grep -q 'Migrating alongside them' <<<"${api_logs}"; then
    fail "the restarted api migrated alongside a running worker (#5428)"
  fi
  # The drain verdict must come before the migration it gates, not after it.
  drain_line="$(grep -n 'No Celery worker is running; migrating.' <<<"${api_logs}" | sed -n 1p | cut -d: -f1)"
  apply_line="$(grep -n 'Applying notifications.9999_drill_5428_restart_order' <<<"${api_logs}" | sed -n 1p | cut -d: -f1)"
  [ "${drain_line}" -lt "${apply_line}" ] \
    || fail "the restarted api applied the drill migration (line ${apply_line}) before its drain finished (line ${drain_line}) (#5428)"

  log "waiting for the worker to come back after the migration"
  deadline=$(( $(date +%s) + READY_TIMEOUT ))
  while :; do
    ping_out="$(compose exec -T celery celery -A trueppm_api.celery inspect ping 2>&1 || true)"
    grep -qi 'pong' <<<"${ping_out}" && break
    [ "$(date +%s)" -lt "${deadline}" ] || fail "the celery worker did not come back after the migration: ${ping_out}"
    sleep 3
  done
  db_logs="$(compose logs --no-color db 2>&1)" || fail "could not read the db logs: ${db_logs}"
  if grep -q 'deadlock detected' <<<"${db_logs}"; then
    fail "PostgreSQL logged a deadlock during the api restart (#5428)"
  fi
  rm -f "${DRILL_MIGRATION}"

  log "dev compose drill passed"

else # DRILL_MODE=demo

  # Same retag as scripts/prod-compose-drill.sh step 0: pulls this commit's
  # already-built images under the names docker-compose.demo.yml resolves, so
  # the drill exercises HEAD code and touches GHCR not at all.
  if [ -n "${CI_REGISTRY_PASSWORD:-}" ]; then
    echo "${CI_REGISTRY_PASSWORD}" | docker login -u "${CI_REGISTRY_USER}" --password-stdin "${REGISTRY}"
  fi
  log "retagging ${IMAGE_REPO}/{api,web}:${RELEASE_IMAGE_TAG} as ghcr.io/trueppm/*:latest"
  for svc in api web; do
    src="${IMAGE_REPO}/${svc}:${RELEASE_IMAGE_TAG}"
    docker pull "${src}" >/dev/null || fail "could not pull ${src} — did ci:build-deploy-images run?"
    docker tag "${src}" "ghcr.io/trueppm/${svc}:latest"
  done

  log "syncing bind-mount sources onto the dind daemon filesystem (nginx, demo-init-secrets.sh)"
  sync_checkout_to_daemon nginx scripts/demo-init-secrets.sh

  # docker-compose.demo.yml's own ALLOWED_HOSTS default (localhost, 127.0.0.1,
  # api, try.trueppm.com) is right for every real deployment of this file —
  # "docker" is not a hostname any self-hoster's browser or curl would ever
  # send; it exists only because this drill reaches the published ports
  # through the dind service under that name (PROBE_HOST, see the header
  # comment). Without it, nginx proxies the share-API probe through to
  # Django with Host: docker, which settings.prod's ALLOWED_HOSTS check
  # correctly refuses (400 DisallowedHost) — so this is CI-only plumbing,
  # exported here rather than added to the compose file itself.
  export ALLOWED_HOSTS="localhost,127.0.0.1,api,try.trueppm.com,${PROBE_HOST}"

  log "booting the unmodified demo stack (docker compose up -d)"
  compose up -d

  log "waiting for db, valkey to report healthy"
  wait_healthy db
  wait_healthy valkey

  log "waiting for secrets-init to generate per-install secrets"
  wait_exited_zero secrets-init
  # #4946: the stack must run on a generated key, never the one that used to be
  # baked into the compose file. Read the secret from the volume through the
  # api image (values are compared, never echoed).
  secrets_out="$(compose run --rm --no-deps -T --entrypoint /bin/sh api -c \
      'if grep -q -e trueppm-public-demo -e bCrnaS7Vi4J94X52yHZ5V1clG-7Sn-WUhO_pIIX8qBk= /secrets/env \
          || [ "$(stat -c %a /secrets/secret_key)" != 600 ]; then echo BAD; else echo OK; fi')" \
    || fail "could not inspect /secrets in the api image"
  [ "${secrets_out}" = "OK" ] || fail "demo secrets are the old baked value or are not mode 0600 (got '${secrets_out}')"

  log "waiting for api-init (migrate -> collectstatic) to complete"
  wait_exited_zero api-init

  log "waiting for demo-seed (load_sample_project -> create_demo_share_link) to complete"
  wait_exited_zero demo-seed

  log "waiting for api to report healthy"
  wait_healthy api

  log "reading the share URL demo-seed printed"
  share_url="$(compose logs demo-seed 2>&1 | grep -oE 'URL: *http://[^[:space:]]+' | tail -n1 | sed -E 's/^URL: *//')"
  [ -n "${share_url}" ] || fail "demo-seed logged no share URL — create_demo_share_link did not print one"
  # The printed URL names TRUEPPM_DEMO_BASE_URL (default http://localhost);
  # rewrite it onto PROBE_HOST, which is what this drill can actually reach.
  share_path="${share_url#http://localhost}"
  share_path="${share_path#https://localhost}"
  token="${share_path##*/}"

  log "waiting for nginx to serve the SPA at the share URL (${BASE_URL}${share_path})"
  wait_http_200 "${BASE_URL}${share_path}"
  spa_headers="$(curl -s -o /dev/null -D - "${BASE_URL}${share_path}")"
  grep -qi '^content-type:.*text/html' <<<"${spa_headers}" || \
    fail "GET ${BASE_URL}${share_path} did not carry a text/html content-type — the share link does not render"

  log "asserting the underlying share API answers with no authentication"
  share_api_code="$(http_code "${BASE_URL}/api/v1/share/schedule/${token}/")"
  [ "${share_api_code}" = "200" ] || fail \
    "GET ${BASE_URL}/api/v1/share/schedule/${token}/ returned ${share_api_code}, not 200 — the demo's one real data plane is not serving"

  log "asserting the nginx allowlist (deployment.md's Public route table) holds"
  health_code="$(http_code "${BASE_URL}/api/v1/health/")"
  [ "${health_code}" = "200" ] || fail "GET ${BASE_URL}/api/v1/health/ returned ${health_code}, not 200 — the allowlisted liveness route is closed"

  robots_headers="$(curl -s -o /tmp/demo-robots.txt -D - "${BASE_URL}/robots.txt")"
  grep -qi '^x-robots-tag:.*noindex' <<<"${robots_headers}" || \
    fail "GET ${BASE_URL}/robots.txt carries no X-Robots-Tag: noindex — the demo is not opted out of indexing"
  grep -q 'Disallow: /' /tmp/demo-robots.txt || fail "/robots.txt does not disallow everything"
  rm -f /tmp/demo-robots.txt

  # Three representative DISALLOWED routes, one per denial mechanism in
  # nginx/demo.conf.template: the bare `/api/` catch-all (`return 404`, twice —
  # auth and a project viewset) and `/admin/`'s `deny all` (403, never reaching
  # Django). A regression that widened the allowlist back to a blanket proxy
  # would turn any of these into a 2xx/3xx or a Django error page instead.
  auth_code="$(http_code -X POST "${BASE_URL}/api/v1/auth/token/")"
  [ "${auth_code}" = "404" ] || fail "POST ${BASE_URL}/api/v1/auth/token/ returned ${auth_code}, not 404 — the auth surface is reachable from the public demo"

  programs_code="$(http_code "${BASE_URL}/api/v1/programs/")"
  [ "${programs_code}" = "404" ] || fail "GET ${BASE_URL}/api/v1/programs/ returned ${programs_code}, not 404 — an authenticated viewset is reachable from the public demo"

  admin_code="$(http_code "${BASE_URL}/admin/")"
  [ "${admin_code}" = "403" ] || fail "GET ${BASE_URL}/admin/ returned ${admin_code}, not 403 — the admin deny-all is not in effect"

  log "demo compose drill passed"

fi
