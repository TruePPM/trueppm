#!/usr/bin/env bash
# scripts/helm-valkey-failover-drill.sh (#3404, ADR-1532)
#
# Valkey failover drill on a real kind cluster: boot a Sentinel-managed Valkey,
# kill the PRIMARY, and assert the application survives the promotion.
#
# DRILL_LEG selects which topology is under test:
#
#   replication (default)  the chart's own in-cluster HA mode
#                          (`valkey.replication.enabled=true`): a StatefulSet of
#                          data-node + Sentinel pods, TruePPM pointed at the
#                          Sentinels by the chart.
#   sentinel               the EXTERNAL Sentinel path (`valkey.enabled=false`,
#                          `valkey.sentinel.*`). The "external" Valkey is a
#                          SEPARATE Helm release of the chart's own valkey
#                          subchart in its own namespace, so the app release
#                          shares nothing with it but the Sentinel addresses and
#                          the password -- the same contract an operator's own
#                          Sentinel presents. It is not an independent
#                          implementation: a defect in the subchart's Sentinel
#                          config would pass both legs together.
#
# What a pass proves, in order:
#   1. The release rolls out and /api/v1/readyz is 200 before the failure.
#   2. A Celery task round-trips (broker AND result backend) before the failure.
#   3. The primary Sentinel names is killed (pod force-deleted) and held down by
#      cordoning the node; Sentinel names a DIFFERENT primary within
#      FAILOVER_WINDOW. The node is then uncordoned so the old primary rejoins.
#   4. /api/v1/readyz returns 200 again within FAILOVER_WINDOW of the kill.
#   5. A Celery task submitted after the kill COMMAND was issued (its submit
#      timestamp is checked against the epoch taken just before the kill command
#      runs) is EXECUTED, and its result is back within FAILOVER_WINDOW of the
#      kill (#5253). The in-pod deadline is only checked between attempts, so
#      one attempt that blocks past it and then succeeds used to pass; the
#      completion epoch is now compared with kill_epoch + FAILOVER_WINDOW, the
#      same bound /readyz is held to. Every attempt logs when send_task and
#      res.get started and returned, relative to the kill, so one CI trace
#      shows which call a stall is in. This guarantees only that the system
#      accepts and runs a task once the kill has been issued. It does NOT prove
#      the task crossed the promotion: the force delete removes the API object
#      at once but the container stops later, so the first attempt can still
#      reach the dying primary, and the timestamp check cannot fail in a real
#      run (the submit starts after the kill returns on the same host clock).
#      The submit loop retries: replication is asynchronous, so a task the old
#      primary acknowledged but had not replicated is lost (documented in
#      administration/valkey-ha.md). The number of attempts is logged.
#   6. A Channels group message round-trips through the NEW primary using a
#      freshly connected channel (the broadcast path every WebSocket consumer
#      uses). NOT covered: a real browser WebSocket reconnect and the ADR-0236
#      replay of missed events (#3404 asks for these; this drill does NOT meet
#      that criterion). Replay is read from the database by sequence number and
#      does not depend on Valkey, so a Valkey failover cannot lose it; the
#      drill does not claim to have exercised it.
#
# Per the helm:netpol lesson (#2647): every probe here expects the GOOD
# direction (a 200, a SUCCESS), so retrying until the deadline absorbs a slow
# start without hiding a real failure -- the deadline is what fails. Nothing
# infers "down" from a timeout. Logs go to stderr so a `$()` capture carries
# only the verdict.
#
# Needs a kind cluster, so it only runs end to end in CI (helm:valkey-failover
# in .gitlab/ci/deploy-drills.yml). The verdict helpers are covered by
# scripts/tests/helm-valkey-failover-drill.test.sh, which sources this file with
# DRILL_SOURCE_ONLY=1.
set -euo pipefail

DRILL_LEG="${DRILL_LEG:-replication}"
CHART="${CHART:-packages/helm}"
CLUSTER="${CLUSTER:-trueppm-valkey-drill}"
RELEASE="${RELEASE:-trueppm}"
REGISTRY="${CI_REGISTRY:-registry.gitlab.com}"
IMAGE_REPO="${IMAGE_REPO:-${REGISTRY}/trueppm/trueppm}"
RELEASE_IMAGE_TAG="${RELEASE_IMAGE_TAG:-latest}"
APISERVER_HOST="${APISERVER_HOST:-127.0.0.1}"
INSTALL_TIMEOUT="${INSTALL_TIMEOUT:-8m}"

# Sentinel declares the primary down after downAfterMilliseconds (5 s), runs an
# election, promotes, and every client then reconnects through the Sentinels.
# 90 s is that plus a generous allowance for a loaded kind-in-dind node; it is
# the "failover window" the issue's acceptance criterion names.
FAILOVER_WINDOW="${FAILOVER_WINDOW:-90}"
POLL_INTERVAL="${POLL_INTERVAL:-2}"
VALKEY_REPLICAS="${VALKEY_REPLICAS:-3}"
MASTER_NAME="trueppm"
EXT_NAMESPACE="${EXT_NAMESPACE:-trueppm-ext-valkey}"
EXT_RELEASE="${EXT_RELEASE:-extvalkey}"

# Same drill-only probe tuning as helm-install-drill.sh, held identical by
# scripts/tests/helm-celery-probe-overrides.test.sh (#3230).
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

# parse_primary_pod <sentinel get-master-addr-by-name output> -> pod name.
# Sentinel answers with the announced hostname
# (`<sts>-<n>.<headless>.<ns>.svc.<domain>`); the pod is its first label.
# Prints nothing for empty or IP-shaped input, so a caller cannot kill a pod
# named after an address.
parse_primary_pod() {
  local addr="${1:-}" first
  first="${addr%%.*}"
  case "$addr" in
    ''|*[!A-Za-z0-9.-]*) return 0 ;;
  esac
  case "$first" in
    ''|*[!a-z0-9-]*) return 0 ;;
    *[!0-9-]*) printf '%s\n' "$first" ;;
    *) return 0 ;; # all digits and dashes: an IP octet, not a pod
  esac
}

# parse_replication_role <INFO replication output> -> master | slave.
# Prints nothing for anything else, so an empty or garbled answer is "unknown",
# never a verdict. Tolerates the CR line endings valkey-cli emits.
parse_replication_role() {
  local line role=""
  while IFS= read -r line; do
    line="${line%$'\r'}"
    case "$line" in
      role:master) role=master ;;
      role:slave) role=slave ;;
    esac
  done <<<"${1:-}"
  [ -n "$role" ] && printf '%s\n' "$role"
  return 0
}

# failover_promoted_different <old pod> <new pod>: 0 only when both are known
# and differ.
failover_promoted_different() {
  [ -n "${1:-}" ] && [ -n "${2:-}" ] && [ "$1" != "$2" ]
}

# submitted_after <kill epoch> <submit epoch>: sanity check that the submit
# timestamp is not earlier than the kill command's epoch (not proof of ordering
# against the old primary stopping). Epochs may be
# fractional, so compare with awk.
submitted_after() {
  awk -v k="$1" -v s="$2" 'BEGIN { exit !(s + 0 >= k + 0) }'
}

# within_window <start epoch> <now epoch> <window s>: 0 while elapsed <= window.
within_window() {
  [ $(( $2 - $1 )) -le "$3" ]
}

# completed_within_window <kill epoch> <completed epoch> <window s>: 0 only when
# the completion epoch is a number, not before the kill, and at most window
# seconds after it. Epochs are fractional (Python time.time()), so compare with
# awk; a missing or garbled epoch is a failure, never a pass (#5253).
completed_within_window() {
  case "${2:-}" in
    ''|*[!0-9.]*|*.*.*) return 1 ;;
  esac
  awk -v k="$1" -v c="$2" -v w="$3" 'BEGIN { exit !(c + 0 > 0 && c + 0 >= k + 0 && c - k <= w + 0) }'
}

# celery_ok_field <round-trip output> <field>: the value of <field>=... on the
# LAST `celery-ok` line. The output interleaves stderr (celery-timing,
# celery-retry) with stdout, so the verdict line is found by its prefix, not by
# position. Prints nothing when there is no such line or field.
celery_ok_field() {
  local line value="" field="$2"
  while IFS= read -r line; do
    case "$line" in
      celery-ok\ *) value="$(printf '%s\n' "$line" | sed -n "s/.* ${field}=\\([^ ]*\\).*/\\1/p")" ;;
    esac
  done <<<"${1:-}"
  [ -n "$value" ] && printf '%s\n' "$value"
  return 0
}

# poll_until <timeout s> <interval s> <cmd...>: run cmd until it succeeds or the
# deadline passes. Sets POLL_ELAPSED to the seconds spent. Only ever used for
# good-direction probes (see header).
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

# Defined before the DRILL_SOURCE_ONLY guard so the unit test can run the
# shipped script against stub modules (#5253).
# Runs inside the api pod with the app's real settings: the same
# sentinel-aware broker, result backend and channel layer the processes use.
CELERY_ROUNDTRIP_PY='
import os, sys, time
import django
django.setup()
from celery import current_app
started = time.time()
after = float(os.environ.get("DRILL_AFTER_EPOCH", "0"))
# Timings are printed relative to the kill (or to this process start for the
# baseline run), so a stall reads directly as "N s after the primary died".
origin = after if after > 0 else started
deadline = started + float(os.environ.get("DRILL_DEADLINE", "30"))
def rel(t):
    return "%+.1fs" % (t - origin)
def span(name, t0, t1):
    return "%s=%s..%s(%.1fs)" % (name, rel(t0), rel(t1), t1 - t0)
print("celery-timing origin=%s epoch=%.3f" % ("kill" if after > 0 else "start", origin), file=sys.stderr)
attempts = 0
while time.time() < deadline:
    attempts += 1
    send_start = time.time()
    send_end = None
    try:
        submitted = send_start
        res = current_app.send_task("scheduling.drain_schedule_queue")
        send_end = time.time()
        res.get(timeout=20)
        completed = time.time()
        print("celery-timing attempt=%d %s %s outcome=ok" % (
            attempts, span("send_task", send_start, send_end), span("res.get", send_end, completed)),
            file=sys.stderr)
        if submitted < after:
            # Submitted before the kill took effect: it proves nothing about
            # the failover, so submit again rather than count it.
            print("celery-early attempt=%d submitted=%.3f" % (attempts, submitted), file=sys.stderr)
            continue
        print("celery-ok attempts=%d submitted=%.3f completed=%.3f" % (attempts, submitted, completed))
        sys.exit(0)
    except Exception as exc:  # broker or backend mid-failover: retry until the deadline
        raised = time.time()
        if send_end is None:
            timing = "%s raised_in=send_task" % span("send_task", send_start, raised)
        else:
            timing = "%s %s raised_in=res.get" % (
                span("send_task", send_start, send_end), span("res.get", send_end, raised))
        print("celery-timing attempt=%d %s outcome=%s" % (attempts, timing, type(exc).__name__), file=sys.stderr)
        print("celery-retry attempt=%d %s: %s" % (attempts, type(exc).__name__, exc), file=sys.stderr)
        time.sleep(2)
print("celery-fail attempts=%d" % attempts)
sys.exit(1)
'

# Holding the killed primary down (#5518). The StatefulSet recreates a
# force-deleted pod within seconds -- before Sentinel's down-after window -- and
# Sentinel then logs +reboot, keeps it primary and promotes nobody. Cordoning
# the node leaves the replacement Pending until the promotion has been seen.
# Containers already running are unaffected. Defined above the source guard so
# the unit test can run them against a stub kubectl.
cordoned_nodes=""

cordon_nodes() {
  cordoned_nodes="$(kubectl get nodes -o jsonpath='{.items[*].metadata.name}')"
  [ -n "$cordoned_nodes" ] || return 1
  # shellcheck disable=SC2086 # one word per node name
  kubectl cordon $cordoned_nodes >&2
}

# Safe to call when nothing is cordoned, so the exit path can always call it.
uncordon_nodes() {
  [ -n "$cordoned_nodes" ] || return 0
  # shellcheck disable=SC2086 # one word per node name
  kubectl uncordon $cordoned_nodes >&2 || return 1
  cordoned_nodes=""
}

# kill_primary <namespace> <pod>: cordon first, so the replacement cannot be
# scheduled in the gap after the delete.
kill_primary() {
  cordon_nodes || return 1
  log "force-deleting $1/$2 (nodes cordoned so it stays down until a promotion)"
  kubectl delete pod -n "$1" "$2" --grace-period=0 --force >&2
}

if [ "${DRILL_SOURCE_ONLY:-0}" = "1" ]; then
  return 0 2>/dev/null || exit 0
fi

case "$DRILL_LEG" in
  replication|sentinel) ;;
  *) fail "DRILL_LEG must be 'replication' or 'sentinel', got '${DRILL_LEG}'" ;;
esac

# ---- cluster-facing helpers ------------------------------------------------

# Namespace and StatefulSet that hold the Sentinels for the leg under test.
if [ "$DRILL_LEG" = "replication" ]; then
  VALKEY_NS="default"
  VALKEY_STS="${RELEASE}-valkey"
else
  VALKEY_NS="$EXT_NAMESPACE"
  VALKEY_STS="${EXT_RELEASE}-valkey"
fi

api_pod() {
  kubectl get pod -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=api" \
    -o jsonpath='{.items[0].metadata.name}'
}

# The primary according to a Sentinel that is NOT the one we are about to kill is
# not needed: any live Sentinel answers. Ask pod 0..N-1 in turn and take the
# first non-empty answer.
current_primary_pod() {
  local i out
  for i in $(seq 0 $((VALKEY_REPLICAS - 1))); do
    out="$(kubectl exec -n "$VALKEY_NS" "${VALKEY_STS}-${i}" -c sentinel -- sh -c \
      "REDISCLI_AUTH=\"\$VALKEY_PASSWORD\" timeout 5 valkey-cli -p 26379 --raw SENTINEL get-master-addr-by-name ${MASTER_NAME}" \
      2>/dev/null | sed -n 1p || true)"
    if [ -n "$out" ]; then
      parse_primary_pod "$out"
      return 0
    fi
  done
  return 0
}

# pod_role <pod>: the role the data container itself reports, via the same
# kubectl exec path as current_primary_pod. Prints nothing when unreachable.
pod_role() {
  local out
  out="$(kubectl exec -n "$VALKEY_NS" "$1" -c valkey -- sh -c \
    'REDISCLI_AUTH="$VALKEY_PASSWORD" timeout 5 valkey-cli --raw INFO replication' 2>/dev/null || true)"
  parse_replication_role "$out"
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

CHANNEL_ROUNDTRIP_PY='
import asyncio, os, sys, time
import django
django.setup()
from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
deadline = time.time() + float(os.environ.get("DRILL_DEADLINE", "30"))
while time.time() < deadline:
    try:
        layer = get_channel_layer()
        async def once():
            ch = await layer.new_channel()
            await layer.group_add("drill.valkey.failover", ch)
            await layer.group_send("drill.valkey.failover", {"type": "drill.event", "n": 1})
            # Bounded: an unbounded receive on a dead primary would block past
            # the deadline, which is only checked between attempts.
            msg = await asyncio.wait_for(layer.receive(ch), 10)
            await layer.group_discard("drill.valkey.failover", ch)
            return msg
        msg = async_to_sync(once)()
        if msg.get("n") == 1:
            print("channel-ok")
            sys.exit(0)
    except Exception as exc:  # layer still pointed at the dead primary: retry
        print("channel-retry %s" % type(exc).__name__, file=sys.stderr)
    time.sleep(2)
print("channel-fail")
sys.exit(1)
'

run_in_api() { # <deadline seconds> <python source>
  # The outer timeout (busybox `timeout SECS cmd` in the docker:27 CI image)
  # keeps a stuck in-pod call from hanging `wait` on the background Celery leg
  # until the job timeout; the in-pod deadline is only checked between attempts.
  printf '%s' "$2" | timeout $(( $1 + 30 )) kubectl exec -i "$(api_pod)" -c api -- env DRILL_DEADLINE="$1" DRILL_AFTER_EPOCH="${DRILL_AFTER_EPOCH:-0}" python -
}

dump_diagnostics() {
  echo "---- diagnostics (${DRILL_LEG} leg) ----" >&2
  kubectl get pods -A -o wide 2>&1 | sed 's/^/  /' >&2 || true
  local i
  for i in $(seq 0 $((VALKEY_REPLICAS - 1))); do
    echo "---- ${VALKEY_STS}-${i} sentinel log ----" >&2
    kubectl logs -n "$VALKEY_NS" "${VALKEY_STS}-${i}" -c sentinel --tail=40 2>&1 | sed 's/^/  /' >&2 || true
  done
  echo "---- api /readyz body ----" >&2
  kubectl exec "$(api_pod)" -c api -- python -c '
import urllib.request, urllib.error
try:
    print(urllib.request.urlopen("http://127.0.0.1:8000/api/v1/readyz", timeout=5).read().decode())
except urllib.error.HTTPError as e:
    print(e.code, e.read().decode())
except Exception as e:
    print(type(e).__name__, e)
' 2>&1 | sed 's/^/  /' >&2 || true
  # The celery-timing lines are lost when the drill fails before the `wait`
  # that prints them, so show whatever the background leg has written so far.
  if [ -n "${celery_out:-}" ] && [ -s "$celery_out" ]; then
    echo "---- celery round-trip ----" >&2
    sed 's/^/  /' "$celery_out" >&2 || true
  fi
}

cleanup() { log "deleting kind cluster '$CLUSTER'"; kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; }
on_exit() {
  local rc=$?
  [ "$rc" -ne 0 ] && dump_diagnostics
  # After the diagnostics, so they show the state the failure happened in.
  uncordon_nodes || true
  cleanup
  exit "$rc"
}
trap on_exit EXIT

# ---- 1. cluster + images --------------------------------------------------
. "$(dirname "${BASH_SOURCE[0]}")/lib/dockerhub-auth.sh"
log "creating kind cluster '$CLUSTER' (leg: ${DRILL_LEG})"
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

# ---- 2. the application Secret + values -----------------------------------
valkey_password="$(head -c 24 /dev/urandom | base64 | tr -d '=+/')"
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
install_args=(
  --set image.tag="$RELEASE_IMAGE_TAG"
  --set 'envFrom[0].secretRef.name=trueppm-env'
  --set networkPolicy.ingressControllerConfirmed=true
  --set persistence.media.enabled=true
  --set persistence.media.accessMode=ReadWriteOnce
)

if [ "$DRILL_LEG" = "replication" ]; then
  install_args+=(
    --set valkey.replication.enabled=true
    --set "valkey.replication.replicas=${VALKEY_REPLICAS}"
    --set "valkey.auth.password=${valkey_password}"
  )
else
  log "standing up the 'external' Valkey + Sentinel (${EXT_RELEASE}, namespace ${EXT_NAMESPACE})"
  helm install "$EXT_RELEASE" "${CHART}/charts/valkey" --namespace "$EXT_NAMESPACE" --create-namespace \
    --set replication.enabled=true \
    --set "replication.replicas=${VALKEY_REPLICAS}" \
    --set "auth.password=${valkey_password}" \
    --set podDisruptionBudget.enabled=false \
    --wait --timeout "$INSTALL_TIMEOUT" >&2
  sentinels=""
  for i in $(seq 0 $((VALKEY_REPLICAS - 1))); do
    sentinels="${sentinels:+${sentinels},}${EXT_RELEASE}-valkey-${i}.${EXT_RELEASE}-valkey-headless.${EXT_NAMESPACE}.svc.cluster.local:26379"
  done
  install_args+=(
    --set valkey.enabled=false
    --set valkey.sentinel.enabled=true
    --set "valkey.sentinel.nodes=${sentinels//,/\\,}"
    --set "valkey.sentinel.masterName=${MASTER_NAME}"
    --set "valkey.sentinel.password=${valkey_password}"
    --set "valkey.sentinel.sentinelPassword=${valkey_password}"
  )
fi

log "helm install ${RELEASE} (${DRILL_LEG} leg, image tag ${RELEASE_IMAGE_TAG})"
helm install "$RELEASE" "$CHART" "${install_args[@]}" "${CELERY_PROBE_OVERRIDES[@]}" \
  --wait --timeout "$INSTALL_TIMEOUT" >&2
kubectl get pods -o wide >&2

# ---- 3. healthy baseline --------------------------------------------------
poll_until 120 "$POLL_INTERVAL" readyz_ok || fail "/readyz was not 200 before the failure"
log "baseline: /readyz 200"
run_in_api 60 "$CELERY_ROUNDTRIP_PY" >&2 || fail "baseline Celery task did not round-trip before the failure"
run_in_api 30 "$CHANNEL_ROUNDTRIP_PY" >&2 || fail "baseline channel-layer group message did not round-trip before the failure"

# ---- 4. kill the primary --------------------------------------------------
old_primary="$(current_primary_pod)"
[ -n "$old_primary" ] || fail "Sentinel did not name a primary before the failure"
log "primary before failure: ${old_primary}"

kill_epoch="$(date +%s)"
kill_primary "$VALKEY_NS" "$old_primary" || fail "could not take the primary '${old_primary}' down"

# The Celery submit starts only AFTER the kill and keeps retrying across the
# failover. The in-pod script refuses to count a task submitted before
# DRILL_AFTER_EPOCH, and the submit timestamp it prints is re-checked below.
celery_out="$(mktemp)"
DRILL_AFTER_EPOCH="$kill_epoch" run_in_api "$FAILOVER_WINDOW" "$CELERY_ROUNDTRIP_PY" >"$celery_out" 2>&1 &
celery_pid=$!

promoted() {
  local p
  p="$(current_primary_pod)"
  failover_promoted_different "$old_primary" "$p"
}
poll_until "$FAILOVER_WINDOW" "$POLL_INTERVAL" promoted \
  || fail "Sentinel did not promote a different primary within ${FAILOVER_WINDOW}s (still '${old_primary}')"
new_primary="$(current_primary_pod)"
log "new primary: ${new_primary} (promoted ${POLL_ELAPSED}s after the kill)"
# Only now may the old primary be rescheduled; section 5 asserts it rejoins.
uncordon_nodes || fail "could not uncordon the node, so ${old_primary} cannot rejoin"

# ---- 5. recovery assertions -----------------------------------------------
remaining=$(( FAILOVER_WINDOW - ($(date +%s) - kill_epoch) ))
[ "$remaining" -lt 10 ] && remaining=10
poll_until "$remaining" "$POLL_INTERVAL" readyz_ok \
  || fail "/readyz did not return 200 within ${FAILOVER_WINDOW}s of the primary being killed"
within_window "$kill_epoch" "$(date +%s)" "$FAILOVER_WINDOW" \
  || fail "/readyz recovered, but only after ${FAILOVER_WINDOW}s"
log "/readyz 200 ${POLL_ELAPSED}s into the recovery poll (window ${FAILOVER_WINDOW}s)"

# The per-attempt send_task / res.get timings are the evidence for #5253, so they
# are printed on a pass as well as on a failure.
celery_rc=0
wait "$celery_pid" || celery_rc=$?
celery_text="$(cat "$celery_out")"
log "Celery round-trip after the kill (times relative to the kill):"
printf '%s\n' "$celery_text" | sed 's/^/  /' >&2
[ "$celery_rc" -eq 0 ] \
  || fail "the Celery task submitted during the failover was not executed within ${FAILOVER_WINDOW}s"
celery_submitted="$(celery_ok_field "$celery_text" submitted)"
submitted_after "$kill_epoch" "${celery_submitted:-0}" \
  || fail "the Celery task counted as post-kill was submitted at '${celery_submitted}', before the kill at ${kill_epoch}"
# The in-pod deadline is only checked between attempts, so an attempt that
# blocked past it and then succeeded still exits 0. Hold the completion to the
# window here, as /readyz is held to it above.
celery_completed="$(celery_ok_field "$celery_text" completed)"
completed_within_window "$kill_epoch" "${celery_completed:-}" "$FAILOVER_WINDOW" \
  || fail "the Celery task submitted after the kill completed at '${celery_completed}', more than ${FAILOVER_WINDOW}s after the kill at ${kill_epoch} (see the celery-timing lines for the call that blocked)"
log "Celery task submitted after the kill executed within ${FAILOVER_WINDOW}s: $(printf '%s\n' "$celery_text" | grep '^celery-ok' | tail -n 1 || true)"

run_in_api 30 "$CHANNEL_ROUNDTRIP_PY" >&2 \
  || fail "a freshly connected channel-layer client could not exchange a group message through the new primary"
log "channel layer reconnected and delivered a group message through the new primary"

# The killed pod is recreated by the StatefulSet and must rejoin as a REPLICA of
# the promoted node, never as a second primary (split brain).
kubectl rollout status "statefulset/${VALKEY_STS}" -n "$VALKEY_NS" --timeout=180s >&2
rejoined() { [ "$(current_primary_pod)" = "$new_primary" ]; }
poll_until 60 "$POLL_INTERVAL" rejoined \
  || fail "primary changed again after the old primary rejoined (expected ${new_primary})"
log "old primary ${old_primary} rejoined without displacing ${new_primary}"

# Sentinel still naming new_primary is not enough: a recreated pod that came up
# as a second master would pass that. Assert the roles on the data nodes
# themselves, retrying until the deadline (the replica link takes a moment).
old_is_replica() { [ "$(pod_role "$old_primary")" = "slave" ]; }
new_is_master() { [ "$(pod_role "$new_primary")" = "master" ]; }
poll_until 90 "$POLL_INTERVAL" old_is_replica \
  || fail "recreated ${old_primary} does not report role:slave (split brain or no replica link)"
poll_until 30 "$POLL_INTERVAL" new_is_master \
  || fail "promoted ${new_primary} does not report role:master"
log "${old_primary} reports role:slave and ${new_primary} role:master"

log "PASS: ${DRILL_LEG} leg survived loss of the Valkey primary"
