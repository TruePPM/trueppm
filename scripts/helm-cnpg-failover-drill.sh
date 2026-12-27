#!/usr/bin/env bash
# scripts/helm-cnpg-failover-drill.sh
#
# PostgreSQL primary-failover drill for postgresql.mode=operator (#3403,
# ADR-1542) on a throwaway kind cluster: the runtime half of the in-cluster HA
# database claim. helm-structure-check.sh asserts what the chart renders; only
# this proves the rendered Cluster boots, the app migrates against it, and the
# app survives losing the primary.
#
# What it asserts, in order:
#   1. The CloudNativePG operator installs and the chart renders against its CRD
#      (a live `helm install`, so .Capabilities sees the real API).
#   2. The Cluster reaches Ready, and its database has ltree, pg_trgm and
#      btree_gist installed: the extensions the bootstrap SQL creates.
#   3. The release rolls out (the migrate init container ran `migrate_locked`
#      against the operator's primary through the -rw Service) and
#      /api/v1/readyz is 200 before the failure.
#   4. Force-deleting the primary pod makes the operator promote a DIFFERENT
#      instance (Cluster .status.currentPrimary changes).
#   5. /api/v1/readyz returns 200 again within FAILOVER_WINDOW of the kill.
#   6. The app's own DATABASE_URL lands on a primary, not a standby
#      (pg_is_in_recovery() is false), so writes work after the failover.
#
# What it does NOT prove: the barman WAL archive or a point-in-time restore (no
# object store in kind), the backup CronJob against the operator, behaviour
# under an enforcing CNI other than kindnetd, or a failover while a write is in
# flight. Every poll here waits for a GOOD outcome to appear; nothing infers a
# pass from a timeout.
#
# Status: has run green in CI (helm:cnpg-failover, e.g. job 19321719248). The
# job is still advisory (allow_failure).
#
# The pure verdict helpers are unit-tested by
# scripts/tests/helm-cnpg-failover-drill.test.sh, which sources this file with
# DRILL_SOURCE_ONLY=1.
set -euo pipefail

CHART="${CHART:-packages/helm}"
CLUSTER="${CLUSTER:-trueppm-cnpg-drill}"
RELEASE="${RELEASE:-trueppm}"
REGISTRY="${CI_REGISTRY:-registry.gitlab.com}"
IMAGE_REPO="${IMAGE_REPO:-${REGISTRY}/trueppm/trueppm}"
RELEASE_IMAGE_TAG="${RELEASE_IMAGE_TAG:-latest}"
APISERVER_HOST="${APISERVER_HOST:-127.0.0.1}"
INSTALL_TIMEOUT="${INSTALL_TIMEOUT:-15m}"
# The operator release under test. Bump it deliberately, with a green run.
CNPG_VERSION="${CNPG_VERSION:-1.25.1}"
CNPG_MANIFEST_URL="https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-${CNPG_VERSION%.*}/releases/cnpg-${CNPG_VERSION}.yaml"
# The operator notices a lost primary through the instance manager, fences it
# and promotes the most advanced standby; clients then reconnect to the -rw
# Service. 120 s allows for that on a loaded kind-in-dind node.
FAILOVER_WINDOW="${FAILOVER_WINDOW:-120}"
POLL_INTERVAL="${POLL_INTERVAL:-2}"
PG_INSTANCES="${PG_INSTANCES:-3}"

# Same drill-only probe tuning as helm-install-drill.sh (#3230).
CELERY_PROBE_OVERRIDES=(
  --set probes.worker.liveness.enabled=false
  --set probes.worker.readiness.staleSeconds=120
  --set probes.beat.initialDelaySeconds=45
  --set probes.beat.timeoutSeconds=15
  --set probes.beat.failureThreshold=10
)

log() { echo "==> $*" >&2; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# ---- pure helpers (unit-tested) --------------------------------------------

# parse_instance_pod <cluster> <name>: prints <name> only when it is one of the
# Cluster's own instance pods (<cluster>-<n>). The drill force-deletes what this
# returns, so anything else (empty, another pod, metacharacters) prints nothing.
parse_instance_pod() {
  local cluster="${1:-}" name="${2:-}" n
  [ -n "$cluster" ] && [ -n "$name" ] || return 0
  case "$name" in "${cluster}-"*) ;; *) return 0 ;; esac
  n="${name#"${cluster}-"}"
  case "$n" in ''|*[!0-9]*) return 0 ;; esac
  printf '%s\n' "$name"
}

# failover_promoted_different <old> <new>: 0 only when both are known and differ.
failover_promoted_different() {
  [ -n "${1:-}" ] && [ -n "${2:-}" ] && [ "$1" != "$2" ]
}

# within_window <start epoch> <now epoch> <window s>: 0 while elapsed <= window.
within_window() {
  [ $(( $2 - $1 )) -le "$3" ]
}

# extensions_present <comma list from pg_extension>: 0 only when all three of
# the migrations' extensions are in it.
extensions_present() {
  local have=",${1:-}," e
  for e in ltree pg_trgm btree_gist; do
    case "$have" in *",${e},"*) ;; *) return 1 ;; esac
  done
}

# poll_until <timeout s> <interval s> <cmd...>: run cmd until it succeeds or the
# deadline passes. Sets POLL_ELAPSED to the seconds spent.
poll_until() {
  local timeout="$1" interval="$2" start now
  shift 2
  start="$(date +%s)"
  while true; do
    if "$@"; then
      POLL_ELAPSED=$(( $(date +%s) - start ))
      return 0
    fi
    now="$(date +%s)"
    if [ $(( now - start )) -ge "$timeout" ]; then
      POLL_ELAPSED=$(( now - start ))
      return 1
    fi
    sleep "$interval"
  done
}

if [ "${DRILL_SOURCE_ONLY:-0}" = "1" ]; then
  return 0 2>/dev/null || exit 0
fi

# ---- cluster-facing helpers ------------------------------------------------

PG_CLUSTER="$(helm template "$RELEASE" "$CHART" --set image.tag="$RELEASE_IMAGE_TAG" \
  --set postgresql.mode=operator --set postgresql.enabled=false \
  --api-versions postgresql.cnpg.io/v1/Cluster --show-only templates/postgresql-cluster.yaml \
  | awk '/^kind: Cluster/{c=1} c && /^  name:/{print $2; exit}')"
[ -n "$PG_CLUSTER" ] || fail "could not resolve the CNPG Cluster name from the render"

api_pod() {
  kubectl get pod -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=api" \
    -o jsonpath='{.items[0].metadata.name}'
}

current_primary_pod() {
  parse_instance_pod "$PG_CLUSTER" \
    "$(kubectl get cluster "$PG_CLUSTER" -o jsonpath='{.status.currentPrimary}' 2>/dev/null || true)"
}

readyz_ok() {
  kubectl exec "$(api_pod)" -c api -- python -c '
import sys, urllib.request
try:
    r = urllib.request.urlopen("http://127.0.0.1:8000/api/v1/readyz", timeout=5)
    sys.exit(0 if r.status == 200 else 1)
except Exception:
    sys.exit(1)
' >/dev/null 2>&1
}

# Through the app's own settings, so this is the URL the processes use.
ON_PRIMARY_PY='
import sys
import django
django.setup()
from django.db import connection
with connection.cursor() as cur:
    cur.execute("SELECT pg_is_in_recovery()")
    standby = cur.fetchone()[0]
print("in_recovery=%s" % standby)
sys.exit(1 if standby else 0)
'
app_on_primary() {
  printf '%s' "$ON_PRIMARY_PY" | kubectl exec -i "$(api_pod)" -c api -- python - >&2 2>&1
}

dump_diagnostics() {
  echo "---- diagnostics (cnpg) ----" >&2
  kubectl get pods -A -o wide 2>&1 | sed 's/^/  /' >&2 || true
  kubectl get cluster -o yaml 2>&1 | sed -n '/^  status:/,$p' | sed -n 1,60p | sed 's/^/  /' >&2 || true
  kubectl -n cnpg-system logs deploy/cnpg-controller-manager --tail=60 2>&1 | sed 's/^/  /' >&2 || true
  echo "---- api migrate init log ----" >&2
  kubectl logs "$(api_pod)" -c migrate --tail=40 2>&1 | sed 's/^/  /' >&2 || true
}

cleanup() { log "deleting kind cluster '$CLUSTER'"; kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; }
on_exit() {
  local rc=$?
  [ "$rc" -ne 0 ] && dump_diagnostics
  cleanup
  exit "$rc"
}
trap on_exit EXIT

# ---- 1. cluster + images + operator ---------------------------------------
. "$(dirname "${BASH_SOURCE[0]}")/lib/dockerhub-auth.sh"
log "creating kind cluster '$CLUSTER'"
cat >/tmp/kind-config.yaml <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  apiServerAddress: "0.0.0.0"
  apiServerPort: 6443
kubeadmConfigPatches:
  - |
    kind: ClusterConfiguration
    apiServer:
      certSANs:
        - "${APISERVER_HOST}"
        - localhost
        - 127.0.0.1
EOF
dockerhub_login
dockerhub_kind_containerd_patch >>/tmp/kind-config.yaml
attempt=1
while true; do
  if kind create cluster --name "$CLUSTER" --config /tmp/kind-config.yaml --wait 120s; then
    break
  fi
  [ "$attempt" -ge 3 ] && fail "kind create cluster failed after 3 attempts"
  kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true
  sleep 5
  attempt=$((attempt + 1))
done
if [ "$APISERVER_HOST" != "127.0.0.1" ] && [ "$APISERVER_HOST" != "localhost" ]; then
  kubectl config set-cluster "kind-${CLUSTER}" --server="https://${APISERVER_HOST}:6443"
fi
kubectl wait --for=condition=Ready nodes --all --timeout=90s

if [ -n "${CI_REGISTRY_PASSWORD:-}" ]; then
  echo "${CI_REGISTRY_PASSWORD}" | docker login -u "${CI_REGISTRY_USER}" --password-stdin "${REGISTRY}" >&2
fi
for img in "${IMAGE_REPO}/api:${RELEASE_IMAGE_TAG}" "${IMAGE_REPO}/web:${RELEASE_IMAGE_TAG}"; do
  log "pull + load $img"
  docker pull "$img" >&2
  kind load docker-image "$img" --name "$CLUSTER" >&2
done

log "installing CloudNativePG ${CNPG_VERSION}"
curl --proto '=https' --proto-redir '=https' -fsSLo /tmp/cnpg.yaml "$CNPG_MANIFEST_URL" || fail "could not download $CNPG_MANIFEST_URL"
kubectl apply --server-side -f /tmp/cnpg.yaml >&2
kubectl -n cnpg-system rollout status deploy/cnpg-controller-manager --timeout=300s >&2

# ---- 2. the application Secret + install ----------------------------------
secret_key="$(head -c 48 /dev/urandom | base64 | tr -d '=+/')"
integration_key="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_')"
probe_host="$(helm template "$RELEASE" "$CHART" --set image.tag="$RELEASE_IMAGE_TAG" \
  --show-only templates/api/deployment.yaml \
  | awk '/httpHeaders:/{h=1} h && /value:/{gsub(/"/,"",$2); print $2; exit}')"
api_svc="$(helm template "$RELEASE" "$CHART" --set image.tag="$RELEASE_IMAGE_TAG" \
  --show-only templates/api/service.yaml | awk '/^  name:/{print $2; exit}')"
[ -n "$api_svc" ] || fail "could not resolve the api Service name from the render"
kubectl create secret generic trueppm-env \
  --from-literal=SECRET_KEY="$secret_key" \
  --from-literal=ALLOWED_HOSTS="${probe_host},${api_svc},localhost,127.0.0.1" \
  --from-literal=INTEGRATION_ENCRYPTION_KEY="$integration_key" \
  --from-literal=TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true

# persistence.media is on because the pods run with readOnlyRootFilesystem: with
# TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE and no claim the boot guard refuses to start.
log "helm install ${RELEASE} (postgresql.mode=operator, image tag ${RELEASE_IMAGE_TAG})"
helm install "$RELEASE" "$CHART" \
  --set image.tag="$RELEASE_IMAGE_TAG" \
  --set 'envFrom[0].secretRef.name=trueppm-env' \
  --set networkPolicy.ingressControllerConfirmed=true \
  --set persistence.media.enabled=true \
  --set persistence.media.accessMode=ReadWriteOnce \
  --set postgresql.mode=operator --set postgresql.enabled=false \
  --set "postgresql.operator.instances=${PG_INSTANCES}" \
  --set postgresql.operator.storage.size=1Gi \
  "${CELERY_PROBE_OVERRIDES[@]}" \
  --wait --timeout "$INSTALL_TIMEOUT" >&2
kubectl wait "cluster/${PG_CLUSTER}" --for=condition=Ready --timeout=600s >&2
kubectl get pods -o wide >&2

# ---- 3. healthy baseline --------------------------------------------------
old_primary="$(current_primary_pod)"
[ -n "$old_primary" ] || fail "Cluster ${PG_CLUSTER} reports no current primary"
exts="$(kubectl exec "$old_primary" -c postgres -- psql -U postgres -d trueppm -tAc \
  "SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension" | tr -d '[:space:]')"
extensions_present "$exts" || fail "the bootstrap did not install every required extension; pg_extension has: ${exts}"
log "extensions present: ${exts}"
poll_until 120 "$POLL_INTERVAL" readyz_ok || fail "/readyz was not 200 before the failure"
app_on_primary || fail "before the failure, the app's DATABASE_URL did not reach a primary"
log "baseline: /readyz 200, app on primary ${old_primary}"

# ---- 4. kill the primary ----------------------------------------------------
# No cordon here, unlike the Valkey drill (#5518). Deleting the primary pod is a
# documented failover trigger, and the deleted primary cannot come back as
# primary first (#5532):
#   - CloudNativePG 1.25 docs, "Automated failover": with .spec.failoverDelay at
#     its default 0 (the chart does not set it) failover starts immediately, and
#     the former primary restarts, sees it is no longer primary and becomes a
#     replica. https://cloudnative-pg.io/documentation/1.25/failover/
#   - Operator v1.25.1, internal/controller/cluster_controller.go: each reconcile
#     chooses the target primary (handleSwitchover) before it recreates missing
#     pods (reconcileResources), and returns early while a failover is pending.
# In CI the replica was promoted 4-5 s after the kill (jobs 19321719248,
# 19318671364, 19314402907, 19305414272). Re-check this if the chart ever sets
# failoverDelay or CNPG_VERSION moves.
kill_epoch="$(date +%s)"
log "force-deleting primary ${old_primary}"
kubectl delete pod "$old_primary" --grace-period=0 --force >&2

promoted() {
  new_primary="$(current_primary_pod)"
  failover_promoted_different "$old_primary" "$new_primary"
}
poll_until "$FAILOVER_WINDOW" "$POLL_INTERVAL" promoted \
  || fail "no different primary was promoted within ${FAILOVER_WINDOW}s (still '${new_primary:-}')"
log "promoted ${new_primary} ${POLL_ELAPSED}s after the kill"

remaining=$(( FAILOVER_WINDOW - ( $(date +%s) - kill_epoch ) ))
[ "$remaining" -gt 0 ] || remaining=1
poll_until "$remaining" "$POLL_INTERVAL" readyz_ok \
  || fail "/readyz did not return 200 within ${FAILOVER_WINDOW}s of the primary being killed"
within_window "$kill_epoch" "$(date +%s)" "$FAILOVER_WINDOW" \
  || fail "/readyz recovered, but only after ${FAILOVER_WINDOW}s"
log "/readyz 200 within the ${FAILOVER_WINDOW}s window"

poll_until 60 "$POLL_INTERVAL" app_on_primary \
  || fail "after the failover, the app's DATABASE_URL still does not reach a primary"
log "PASS: CloudNativePG failover ${old_primary} -> ${new_primary}; app ready and writing"
