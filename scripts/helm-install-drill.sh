#!/usr/bin/env bash
# Helm chart deploy smoke test on a real (kind) cluster (#2279).
#
# This is the runtime half of the §2.4 beta-QA check that `helm lint` /
# `helm template` / scripts/helm-structure-check.sh cannot reach: it actually
# BOOTS the chart and proves
#   1. images pull and every workload rolls out (`helm install --wait`);
#   2. the migrate -> bootstrap(create_admin) init sequence completes and the api
#      answers its health probe (`helm test`, templates/tests/api-connection.yaml);
#   3. the one-time admin password lands in the shared emptyDir and is retrievable
#      (`kubectl exec <api-pod> -- cat <passwordFile>`);
#   4. the settings.prod boot guards fail CLOSED — a deploy missing SECRET_KEY
#      does not start (negative probe).
#
# DRILL_LEG (#3941) selects which of six legs runs:
#   install (default) — `helm install` the HEAD chart straight from a clean
#     cluster, as above. This is the leg the `helm:install` CI job runs on
#     every MR and main push.
#   demo (#4018) — `helm install` the HEAD chart with `values-demo.yaml`
#     layered on top (the public, read-only, share-link-only overlay,
#     ADR-0658), waits for the demo-seed post-install hook, then asserts the
#     allowlist matrix from a probe pod placed where the chart's own
#     NetworkPolicy admits it (the `ingress-nginx` namespace, same as the
#     admin-denied-at-edge probe in section 8): `/`, both `/share/...` SPA
#     routes and both `/api/v1/share/...` projections answer 200; every other
#     `/api/` route, `/admin/*` and `/ws/` answer 404; a write verb to a share
#     projection answers 403 `demo_read_only`; path-traversal and
#     double-slash variants still 404; and a case-different path falls to the
#     SPA (`text/html`) rather than being proxied. It also re-proves the
#     per-visitor throttle property from #4017: two distinct
#     `X-Forwarded-For` values must land in two distinct `share_access`
#     buckets, not one shared one. Nothing here is visible to `helm template`
#     — the allowlist and the throttle are both runtime-only surfaces (#4018).
#     The `helm:demo` CI job runs this leg on MRs and main pushes that touch
#     the chart or this script, like `helm:install`/`helm:upgrade`.
#   upgrade — `helm install` the PREVIOUS released chart version (pulled from
#     the public OCI registry, oci://${CHART_GHCR_HOST}/${CHART_OCI_REPO}) at
#     its OWN default image tag, then `helm upgrade` the SAME release to the
#     HEAD chart/images, before running the identical section 5-9 assertions
#     below. This is the leg real self-hosters walk on every upgrade
#     (beta.1 -> beta.2 -> beta.3, three cuts in six days at the time #3941
#     was filed) and it is the leg with the failure modes that hurt: migration
#     ordering under a rolling update, bundled-datastore password regeneration
#     on upgrade, post-upgrade hook re-runs (the demo-seed Job), and subchart
#     field immutability. It never got a runtime drill before #3941 — only
#     `helm install` from empty ever ran, and until #4353 this leg itself ran
#     at the chart's single-replica default despite its own comments claiming
#     otherwise — see section 4's `upgrade` branch for why replicaCount=2 is
#     now real. "Previous released" is resolved
#     dynamically against the OCI registry's tag list (see
#     resolve_previous_chart_version below) rather than a hardcoded version
#     string, so it keeps tracking the real last tag as releases ship. The
#     `helm:upgrade` CI job runs this leg on MRs and main pushes that touch
#     the chart or this script, and nightly (see .gitlab/ci/deploy-drills.yml's
#     `helm:upgrade` job comment for why MRs pay for it, #4000).
#   demo-upgrade (#4340) — the combination neither `upgrade` nor `demo` ever
#     covers: `upgrade` installs/upgrades with DEFAULT values only, so it
#     never fires the demo-seed Job's post-upgrade hook re-run; `demo` only
#     ever `helm install`s from empty, so it never exercises an upgrade at
#     all. #3941 named the re-fire explicitly as an untested risk ("the
#     demo-seed Job re-fires, and nothing proves that is safe") and it stayed
#     untested long enough for #4339 to ship in 0.4.0-beta.7 (the seed hook
#     failing a sprint_finish_after_start CHECK on a real post-upgrade run,
#     leaving the release "failed"). `helm install`s the PREVIOUS released
#     chart (same resolve_previous_chart_version() as `upgrade`, below) WITH
#     THAT RELEASE'S OWN values-demo.yaml layered on — not HEAD's (#4365:
#     HEAD's file can declare a key the old release's values.schema.json has
#     never seen, which is a real operator upgrade modeled wrong, not a drill
#     bug) — waits for its install-time demo-seed hook, checks served assets
#     against that pre-upgrade state (see check_served_assets below), then
#     `helm upgrade`s the SAME release to the HEAD chart, NOW with HEAD's own
#     values-demo.yaml (the file every real upgrade lands on), and re-runs
#     section 10's allowlist/throttle matrix, this time against the
#     POST-upgrade hook re-fire rather than only a fresh install. Both the
#     pre-upgrade install and the HEAD-side upgrade force the web tier to
#     DEMO_WEB_ROLLOUT_REPLICAS (3) regardless of either chart version's own
#     replicas.web/web.replicaCount pin — that pin is correctly 1 for the
#     real demo overlay (#4348), but a single web pod can never overlap with
#     another, and this leg's reason to exist (#4353) is observing exactly
#     that overlap. A mid-rollout probe asserts >1 old AND >1 new web pod
#     were Ready at the same time at least once during the upgrade, failing
#     the leg if that window was never opened (#4378) — see
#     web_rollout_window_evaluate below for the pass/fail rule and
#     scripts/tests/helm-web-rollout-window.test.sh for its unit coverage. It
#     also asserts every asset index.html references (script src, link
#     rel=modulepreload, link rel=stylesheet) answers 2xx with the right
#     content-type, via scripts/check-served-assets.sh (#4338: a beta.7 web
#     image blank-screened by serving missing JS chunks and empty CSS through
#     the SPA catch-all's clean 200 text/html fallback for "/" — a bare
#     "GET / -> 200" check
#     cannot see that at all). That script is reached through `kubectl
#     port-forward` rather than the ingress-nginx-namespace probe pod section
#     8/10 use for a genuine cross-pod request: port-forward tunnels through
#     the kubelet straight into the pod's network namespace, so it reaches
#     the web Service without needing the NetworkPolicy-admitted placement a
#     real pod-to-pod request needs. Per #3941's own cost note this leg is
#     MORE expensive than either `upgrade` or `demo` alone (it pays for
#     both), so the `helm:demo-upgrade` CI job runs it on main pushes and
#     nightly only, not on every MR (see that job's own comment in
#     .gitlab/ci/deploy-drills.yml).
#   walkthrough (#4027) — drills administration/deployment.md's "Production
#     install walkthrough" step for step, the path `helm:install`/`helm:upgrade`/
#     `helm:demo` never touch: a NAMED namespace (`trueppm`, not `default`),
#     `values-prod.yaml` as the base overlay (bundled postgresql/valkey
#     disabled), and managed datastores reached the documented way —
#     `env.DATABASE_URL`/`env.REDIS_URL` as `secretKeyRef` maps pointing at
#     operator-owned Secrets, never a chart-built connection string. "Managed"
#     here means a second, unrelated Postgres + Valkey stood up by THIS drill
#     in their own namespace, outside the chart's own release — never the
#     bundled postgresql/valkey subcharts, which values-prod.yaml turns off.
#     The managed Postgres runs with TLS on and a self-signed certificate
#     specifically so `sslmode=require` in the operator-supplied DATABASE_URL
#     is a REAL negotiated TLS handshake, not just a substring settings.prod's
#     boot guard happens to see — a plaintext "managed" database would prove
#     nothing about that guard. The commands this leg runs (namespace, both
#     `kubectl create secret` invocations, the `my-values.yaml` shape, and the
#     admin-password retrieval) are asserted to match deployment.md's own
#     fenced code blocks by scripts/check-helm-walkthrough-drift.py, so the
#     drill and the doc cannot silently diverge again the way #4025's two bugs
#     (Secret created before its namespace existed; DATABASE_URL supplied in a
#     shape the chart's render rejects) did. The `helm:walkthrough` CI job
#     runs this leg on MRs and main pushes that touch the chart, this script,
#     or deployment.md, and on the nightly schedule.
#   restricted (#3733): the walkthrough leg's cluster, datastores and checks,
#     installed with openshift.md's documented values into a namespace that
#     ENFORCES Pod Security Admission `restricted`. A PARTIAL proxy for
#     OpenShift's restricted-v2 SCC: it proves the pods' securityContext fields
#     pass the restricted profile and that the chart boots under a UID that is
#     not the image's own. It does NOT run an SCC: no UID range is assigned or
#     validated (the drill sets RESTRICTED_SCC_UID itself to stand in for the
#     assignment), and there is no Route conversion, SELinux or OpenShift router.
#
# The api/web images are built per-commit by ci:build-deploy-images (#2284) and
# tagged $CI_COMMIT_SHA, so this drills the HEAD chart against the SAME commit's
# application code (RELEASE_IMAGE_TAG defaults to $CI_COMMIT_SHA in CI). There is
# no version skew: the migration-aware /api/v1/readyz endpoint (#1894, #2217) is
# present in the image, so the install below gates readiness on the chart default
# (/readyz) and runs the full `helm test` incl. its readyz leg — no overrides on
# the api readiness path. The install DOES change the celery probe settings: the
# worker's LIVENESS is turned off and beat's is widened; the worker's STARTUP and
# READINESS are left at chart defaults and are genuinely exercised by
# `--wait` (#3346 — see the CELERY_PROBE_OVERRIDES block below for why liveness
# alone still needs the override, and the current evidence for readiness/startup
# no longer needing it). #3230 settled the liveness half of this: a runtime gate
# is unavailable for `inspect ping` under kind-in-dind CPU contention at ANY
# timing, so its defaults were re-derived against the 300s worker grace instead
# and are held statically by section N+5 of scripts/helm-structure-check.sh.
# For a local run against an already-published tag, set RELEASE_IMAGE_TAG (e.g.
# `latest`) and, if that tag predates readyz, add the /health/ readiness override
# yourself. See #2279 (drill) and #2284 (per-commit image).
#
# Expects a working Docker daemon (dind in CI) and helm, kind, kubectl, docker on
# PATH. Registry auth via $CI_REGISTRY{,_USER,_PASSWORD} (set by GitLab CI).
set -euo pipefail

CHART="${CHART:-packages/helm}"
CLUSTER="${CLUSTER:-trueppm-drill}"
RELEASE="${RELEASE:-trueppm}"
REGISTRY="${CI_REGISTRY:-registry.gitlab.com}"
IMAGE_REPO="${IMAGE_REPO:-${REGISTRY}/trueppm/trueppm}"
RELEASE_IMAGE_TAG="${RELEASE_IMAGE_TAG:-latest}"
# Host:port the kubeconfig points at from OUTSIDE the dind daemon. In CI the dind
# service is reachable as `docker`; locally kind's own 127.0.0.1 mapping is used.
APISERVER_HOST="${APISERVER_HOST:-docker}"
INSTALL_TIMEOUT="${INSTALL_TIMEOUT:-8m}"
# Which leg to run — see the DRILL_LEG note in the header comment (#3941).
DRILL_LEG="${DRILL_LEG:-install}"
# DRILL_LEG values compared throughout the script below.
LEG_UPGRADE="upgrade"
LEG_WALKTHROUGH="walkthrough"
LEG_DEMO_UPGRADE="demo-upgrade"
LEG_RESTRICTED="restricted"
# The UID/fsGroup the restricted leg injects where OpenShift's SCC would assign
# one from the namespace's range (#3733). Any large id no image declares will do.
RESTRICTED_SCC_UID="${RESTRICTED_SCC_UID:-1000720000}"
OPENSHIFT_DOC="${OPENSHIFT_DOC:-packages/website/src/content/docs/administration/openshift.md}"
# Both legs install into the named namespace against "managed" datastores.
uses_walkthrough_setup() { [ "$DRILL_LEG" = "$LEG_WALKTHROUGH" ] || [ "$DRILL_LEG" = "$LEG_RESTRICTED" ]; }
# Extra `kubectl run` args for the drill's own throwaway pods (restricted leg only).
PROBE_POD_ARGS=()
# The --set value every manual `helm install`/`helm upgrade` below uses to wire
# the chart's envFrom to the same trueppm-env Secret the chart creates.
ENVFROM_SECRET_SET='envFrom[0].secretRef.name=trueppm-env'
# jsonpath for "the name of the first (only expected) matching object" — used
# every time this script resolves a single pod/job/service by label selector.
JSONPATH_FIRST_NAME='{.items[0].metadata.name}'
# The public OCI coordinates helm:publish pushes the chart under (matches
# scripts/check-chart-registry.sh's CHART_REPO/GHCR_HOST defaults exactly —
# same registry, same repo path — so the two scripts can never disagree about
# where "the published chart" lives).
CHART_GHCR_HOST="${CHART_GHCR_HOST:-ghcr.io}"
CHART_OCI_REPO="${CHART_OCI_REPO:-trueppm/charts/trueppm}"
# Two-space indent for nesting diagnostic output under its section header.
INDENT_SED='s/^/  /'

# ---- WALKTHROUGH-LEG-ONLY namespace + managed-datastore names (#4027) ------
# deployment.md's walkthrough uses the literal namespace "trueppm" throughout
# (its own kubectl commands hardcode --namespace trueppm), so that is the
# default here too — overridable only so a test can point it elsewhere without
# colliding with a real "trueppm" namespace. The managed-datastore namespace is
# this drill's OWN invention (the doc has no namespace for "your managed
# database" — it is, by definition, somewhere outside this cluster); any name
# works as long as it differs from WALKTHROUGH_NAMESPACE, which the render/
# runtime never see or care about.
WALKTHROUGH_NAMESPACE="${WALKTHROUGH_NAMESPACE:-trueppm}"
WALKTHROUGH_MANAGED_NAMESPACE="${WALKTHROUGH_MANAGED_NAMESPACE:-trueppm-managed}"

# ---- DRILL-SPECIFIC celery probe settings (#3218) --------------------------
# The chart's probe defaults are NOT changed — packages/helm is byte-identical
# to main and production keeps its liveness semantics. This overrides them for
# the drill only, and the reason is stronger than "CI is slow".
#
# The evidence, from two jobs on two runners:
#
#   job 16191930558 (chart defaults). The worker cannot reach the bundled Valkey
#   for the first few seconds, so Celery is still in its consumer-reconnect
#   backoff when the first probe fires at initialDelay 30. `celery inspect ping`
#   exits non-zero with its OWN message, `Error: No nodes replied within time
#   constraint`. Three 60s periods later failureThreshold 3 is reached, kubelet
#   restarts the container, and because lifecycle.worker's
#   terminationGracePeriodSeconds is 300 the pod stays 0/1 for five more
#   minutes. `helm install --wait --timeout 8m` gives up.
#
#   job 16193488334 (this drill, with initialDelay 45 / period 30 / --timeout 15
#   / failureThreshold 10). RESTARTS=0 — the container was never killed, so the
#   mechanism above did NOT happen. The install failed anyway. The worker logged
#   `celery@<pod> ready.` 16 seconds after the install started and stayed up,
#   and the readiness probe still failed x13 over 6m41s without a single success
#   against that healthy worker.
#
# The second run is what forces the shape of this fix. Readiness needs ONE
# success to turn a pod Ready — it has no failure budget to widen — so a probe
# that never succeeds cannot be repaired by any timing value. Ten failures x 30s
# exhausting without one success is the proof, and it is why the first attempt
# at this fix (raising the budget) was wrong.
#
# Why the probe cannot succeed here is a resource story, not a correctness one.
# The command is well formed: kubelet puts HOSTNAME in the container
# ENVIRONMENT, so `$HOSTNAME` expands even though /bin/sh is dash, and running
# the exact command by hand against a healthy worker returns `1 node online` in
# well under a second. But an exec probe runs INSIDE the container it measures,
# so every probe forks a full Django + Celery import into the worker's own
# 1-CPU cgroup and competes with the MainProcess that has to answer the ping.
# On a loaded kind-in-dind node that is self-defeating — and shortening the
# period, as the first attempt did, makes it worse rather than better.
#
# So the worker's LIVENESS is off for the drill — #3230's split
# (probes.worker.liveness.* / .readiness.* / .startup.*, each with its own
# `enabled`) is what makes narrowing the override to liveness ALONE possible;
# before that split the only lever was the blunt `probes.worker.enabled=false`,
# which also removed readiness and therefore proved nothing about it.
#
# Readiness and startup are deliberately left ON (#3236, #3346). They no longer
# run `celery inspect ping` at all: the worker's own `heartbeat_sent` signal
# (trueppm_api.core.worker_heartbeat) touches a file on a fixed ~2s timer that
# runs on the MainProcess event loop independent of task load, and the probes
# just stat that file (`find`/`test`, no fork of Django, Celery, or the broker).
# That is exactly the resource story two paragraphs up, with the resource cost
# removed rather than worked around — so `helm install --wait` now gates on a
# probe that has nothing left in common with the one that failed in job
# 16193488334, and a green install is real evidence the worker answers, not
# merely that it rolled out. Section 9 below keeps an independent, RETRY-able
# `inspect ping` from OUTSIDE the probe path as a second, harder proof — and now
# treats a failure there as fatal (see that section), since a functional worker
# has nothing left to explain a failure against a probe with no load-dependent
# cost.
#
# Beat keeps its probe: it renders a livenessProbe only (no readiness), so it
# never gates `--wait`, and at the chart's 60s period a kill needs
# 45 + 9*60 = ~585s, past the whole install budget. Its other knobs are widened
# for the same contention, but its period is deliberately left alone so the
# drill does not double Django-import forks into the chart's tightest cgroup
# (250m CPU / 256Mi).
#
# This array is held identical to the one in scripts/helm-netpol-drill.sh by
# scripts/tests/helm-celery-probe-overrides.test.sh (#3230), which extracts both
# and compares them — the prose note that used to say "keep the two in sync" had
# no mechanism behind it.
#
# staleSeconds widened 30 -> 120 for the drill only (#3692). Two consecutive CI
# runs failed with the worker's readiness probe (heartbeat-file freshness)
# reporting zero successes over a full 7-8 minute --wait window, on different
# runners (nuc-4, then nuc-2), while the worker itself logged `ready.` and was
# never killed (RESTARTS=0) — i.e. the #3218 shape, but against the #3346
# mechanism that was built specifically to not have that shape. Extensive local
# repro (live Valkey under docker-compose, both unthrottled and at a synthetic
# 0.05-CPU cgroup limit; a from-scratch kind cluster on the same kind/k8s
# versions CI pins, node CPU capped to 2 and then 1 for the whole cluster) could
# not reproduce a single stale reading — heartbeat_sent kept the file within 0-2s
# of wall clock throughout every one of those runs, which rules out the file
# never being touched as an explanation reproducible from a laptop. What's left
# is genuine host-level contention on the shared NUC runner fleet at the two
# moments these jobs ran (see docs for the class: several MRs' pipelines were
# open concurrently against just two physical runners) — a story a 30s staleness
# window has very little room to absorb across ~32 checks spread over 8 minutes,
# but a 120s window has substantially more. This does not touch the chart's
# production default (still 30s in values.yaml) and is not a claim that the
# mechanism is proven safe under contention this severe — see the heartbeat-age
# diagnostic added to dump_diagnostics() below, which will show directly, on any
# future recurrence, whether the file genuinely went stale (host contention) or
# reads fresh despite a reported failure (a different bug entirely).
CELERY_PROBE_OVERRIDES=(
  --set probes.worker.liveness.enabled=false
  --set probes.worker.readiness.staleSeconds=120
  --set probes.beat.initialDelaySeconds=45
  --set probes.beat.timeoutSeconds=15
  --set probes.beat.failureThreshold=10
)

# Budget for the independent, retry-able worker control-plane ping in section 9
# (#3236, #3346) — a second, harder proof of worker function alongside the
# chart's own (now heartbeat-based) readiness probe. Worst case 3 x (20 + 10)
# = ~90s, after the install rather than gating it.
WORKER_PING_ATTEMPTS="${WORKER_PING_ATTEMPTS:-3}"
WORKER_PING_TIMEOUT="${WORKER_PING_TIMEOUT:-20}"
WORKER_PING_RETRY_DELAY="${WORKER_PING_RETRY_DELAY:-10}"

# ---- DEMO-LEG-ONLY values overlay (#4018) -----------------------------------
# `helm template` needs no live cluster, so this is resolved up front, before
# section 1 even creates one. values-demo.yaml ships with demo.baseUrl and
# both demo.shareToken.* deliberately empty (see that file's own SECRETS
# comment) — the chart's demo-seed-job.yaml `fail`s the WHOLE render without
# them, not just that one template, so every `helm template`/`helm install`
# call below that layers values-demo.yaml on must carry all three.
#
# demo.baseUrl is the operator's public origin, used verbatim in the `/`
# route's redirect (templates/web/configmap.yaml, #3911). A drill has no real
# public origin, so this points it at the web Service's OWN in-cluster DNS
# name instead of a placeholder host: a placeholder would make the redirect
# resolve nowhere, and "GET / -> 200" (section 10) can only be asserted by
# actually following that redirect back through the same allowlisted nginx.
# Namespace is the chart's implicit "default" — nothing in this script ever
# passes -n/--namespace to helm or kubectl.
#
# demo-upgrade (#4340) reuses every variable set here identically: the
# release name and chart name (trueppm.fullname's only inputs) stay the same
# across the previous chart and HEAD chart, so the Service name resolved
# below from the local HEAD checkout is correct for BOTH the pre-upgrade
# install and the post-upgrade state.
#
# DEMO_SET_ARGS/DEMO_ARGS are split in two (#4365). DEMO_SET_ARGS is just the
# --set overrides above — safe to layer onto ANY chart version, previous
# release or HEAD, because they fill keys values-demo.yaml has declared
# since #4018 and the schema has never moved underneath them. DEMO_ARGS adds
# `-f "${CHART}/values-demo.yaml"` on top, which is HEAD's checkout — correct
# for every install/upgrade of the HEAD chart (demo leg 4c, demo-upgrade's
# post-upgrade half 4e), but wrong for demo-upgrade's PRE-upgrade install of
# the previous chart (4d): HEAD's values-demo.yaml can declare a key (e.g.
# #4348's top-level `replicas`) the previous release's values.schema.json
# has never seen, and `additionalProperties` rejects it outright — the drill
# would then be modeling an upgrade no real operator performs (OLD chart +
# NEW values) instead of the real one (OLD chart + THAT RELEASE'S OWN
# values, upgraded to NEW chart + NEW values). 4d therefore pulls the
# previous chart's own values-demo.yaml and combines it with DEMO_SET_ARGS
# instead of using DEMO_ARGS — see that install call's own comment.
if [ "$DRILL_LEG" = "demo" ] || [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
  demo_web_svc="$(helm template "$RELEASE" "$CHART" --set image.tag="$RELEASE_IMAGE_TAG" \
    --show-only templates/web/service.yaml \
    | awk '/^  name:/{print $2; exit}')"
  [ -n "$demo_web_svc" ] || fail "could not resolve the web Service name from the render (#4018)"
  DEMO_BASE_URL="http://${demo_web_svc}.default.svc.cluster.local"
  DEMO_SCHEDULE_TOKEN="$(head -c 32 /dev/urandom | base64 | tr -d '=+/')"
  DEMO_BOARD_TOKEN="$(head -c 32 /dev/urandom | base64 | tr -d '=+/')"
  DEMO_SET_ARGS=(
    --set "demo.baseUrl=${DEMO_BASE_URL}"
    --set "demo.shareToken.schedule=${DEMO_SCHEDULE_TOKEN}"
    --set "demo.shareToken.board=${DEMO_BOARD_TOKEN}"
    # demo.enabled + no rendered Ingress + the default
    # networkPolicy.ingressControllerSelector (an "ingress-nginx" namespace)
    # trips trueppm.webExposureNetworkPolicyGuard (#4003) on a FRESH install,
    # not just an upgrade — the guard exists because that default peer is
    # normally the WRONG one for a tunnel-fronted demo. Here it is the right
    # one: section 10's probe pod deliberately runs IN that namespace (same
    # trick section 8 already uses for the admin-denied-at-edge probe), so
    # confirming the default is what makes the peer under test match the
    # probe's real placement.
    --set networkPolicy.ingressControllerConfirmed=true
  )
  DEMO_ARGS=(
    -f "${CHART}/values-demo.yaml"
    "${DEMO_SET_ARGS[@]}"
  )
fi

API_IMAGE="${IMAGE_REPO}/api:${RELEASE_IMAGE_TAG}"
WEB_IMAGE="${IMAGE_REPO}/web:${RELEASE_IMAGE_TAG}"

log() { echo "==> $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

# ---- admin password retrievable from the shared emptyDir (#3964, #4226) ----
# The password file lives on an emptyDir — pod-local, not persisted across a
# pod replacement — and create_admin is deliberately idempotent: it no-ops the
# moment a superuser already exists (packages/api/.../create_admin.py). So this
# can only ever be checked against the pod bootstrap actually ran on, which for
# the upgrade leg is the PRE-upgrade pod from the initial `helm install` of the
# previous chart — `helm upgrade` rolls a new pod whose create_admin init
# container correctly skips writing the file a second time, and checking the
# post-upgrade pod for it (the original bug, #3964) fails by construction,
# not because anything is broken.
#
# Loops every api pod rather than trusting `.items[0]` — that indexing was
# only ever safe while every leg that calls this ran a single api replica.
# #4226 raised the demo overlay's replicaCount to 3, and create_admin's
# bootstrap advisory lock means only ONE of those pods actually wins and
# writes the file; `.items[0]` picks whichever pod the API server happens to
# list first, which is frequently a loser and reads as "create_admin did not
# write it" on a bootstrap that in fact succeeded (#4226). Same
# exactly-one-holder assertion check_admin_password_documented used to make, just
# scoped to the current kubectl context namespace instead of
# $WALKTHROUGH_NAMESPACE, matching this function's existing callers (install/
# demo/upgrade legs never switch off the default namespace).
# LEGACY delivery (PREV_ADMIN_DELIVERY=file, #5336): used only against a PREVIOUS
# chart's install in the upgrade legs, and only when that chart predates #4043.
# A previous chart that already ships #4043 is checked by
# check_admin_password_secret instead (see check_prev_admin_password).
# A HEAD-chart install is likewise checked by check_admin_password_secret.
check_admin_password() {
  local pw_file pod pw admin_pw holders=0
  # Chart default admin.passwordFile; overridable via $ADMIN_PASSWORD_FILE.
  pw_file="${ADMIN_PASSWORD_FILE:-/run/trueppm/admin_password}"
  log "reading admin password from every api pod (${pw_file})"
  for pod in $(kubectl get pods -o name \
      -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=api"); do
    pw="$(kubectl exec "$pod" -c api -- cat "$pw_file" 2>/dev/null || true)"
    if [ -n "$pw" ]; then
      holders=$((holders + 1))
      admin_pw="$pw"
      log "  ${pod} holds ${pw_file}"
    fi
  done
  [ "$holders" -eq 1 ] \
    || fail "expected exactly one api pod to hold ${pw_file}, found ${holders} — create_admin's bootstrap advisory lock (#4039) is not serializing the replicas, or no pod bootstrapped"
  log "admin password present (${#admin_pw} chars) — bootstrap wrote the shared emptyDir"
}

# HEAD-chart delivery (#4043): the admin bootstrap Secret.
check_admin_password_secret() {
  # #4043: the bootstrap password is delivered through the admin bootstrap Secret,
  # so one `kubectl get secret` answers regardless of replica count, and NO api pod
  # holds a file copy (create_admin writes none for a supplied password).
  local secret="${RELEASE}-trueppm-admin-bootstrap" admin_pw pod pw_file
  log "reading admin password from Secret/${secret}"
  admin_pw="$(kubectl get secret "$secret" -o jsonpath='{.data.password}' 2>/dev/null | base64 -d || true)"
  [ -n "$admin_pw" ] \
    || fail "Secret/${secret} is missing or has no password key — the admin bootstrap Secret delivery (#4043) did not render"
  pw_file="${ADMIN_PASSWORD_FILE:-/run/trueppm/admin_password}"
  for pod in $(kubectl get pods -o name \
      -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=api"); do
    if kubectl exec "$pod" -c api -- test -e "$pw_file" 2>/dev/null; then
      fail "${pod} holds ${pw_file} — with the Secret delivery no pod should carry a per-pod copy (#4043)"
    fi
  done
  log "admin password present (${#admin_pw} chars) in Secret/${secret}; no pod holds a file copy"
}

# Which admin-password delivery does the PREVIOUS released chart use? Decided from
# the chart itself, never from a hardcoded version (#5336): v0.5.0-alpha.1 became
# the first released chart carrying #4043, so "the previous chart predates #4043"
# stopped being true the day it was tagged and will not come back.
#   secret = renders the admin bootstrap Secret (#4043, templates/admin-bootstrap-secret.yaml)
#   file   = legacy per-pod emptyDir file (pre-#4043)
# `helm template` sets Release.IsInstall=true and `lookup` returns empty, which is
# exactly the state trueppm.adminBootstrapSecretRendered sees on a real fresh
# install, so with the chart's default admin.* values a post-#4043 chart renders
# the Secret (component label admin-bootstrap) and a pre-#4043 chart has no such
# template. Sets PREV_ADMIN_DELIVERY; fails (never defaults) when inconclusive.
detect_prev_admin_delivery() {
  local rendered
  rendered="$(helm template "${RELEASE:-drill}" "oci://${CHART_GHCR_HOST}/${CHART_OCI_REPO}" \
      --version "$PREV_CHART_VERSION" 2>&1)" \
    || fail "could not helm template previous chart ${PREV_CHART_VERSION} to detect its admin-password delivery (#5336): ${rendered}"
  # Sanity: a render that produced no workloads proves nothing about the Secret.
  grep -q '^kind: Deployment' <<<"$rendered" \
    || fail "helm template of previous chart ${PREV_CHART_VERSION} rendered no Deployment — detection is inconclusive, refusing to guess the admin-password delivery (#5336)"
  if grep -q 'app.kubernetes.io/component: admin-bootstrap' <<<"$rendered"; then
    PREV_ADMIN_DELIVERY=secret
  else
    PREV_ADMIN_DELIVERY="file"
  fi
  log "previous chart ${PREV_CHART_VERSION} delivers the admin password via: ${PREV_ADMIN_DELIVERY}"
}

# Pre-upgrade admin-password check against the PREVIOUS chart's install, per its
# detected delivery (#5336). For `secret` it also captures the value into
# PREV_ADMIN_PASSWORD so check_prev_admin_after_upgrade can prove the upgrade did
# not re-mint it.
PREV_ADMIN_PASSWORD=""
check_prev_admin_password() {
  case "${PREV_ADMIN_DELIVERY:-}" in
    file) check_admin_password ;;
    secret)
      check_admin_password_secret
      PREV_ADMIN_PASSWORD="$(kubectl get secret "${RELEASE}-trueppm-admin-bootstrap" -o jsonpath='{.data.password}' | base64 -d)"
      [ -n "$PREV_ADMIN_PASSWORD" ] || fail "could not capture the pre-upgrade admin password from the bootstrap Secret (#5336)"
      ;;
    *) fail "PREV_ADMIN_DELIVERY is '${PREV_ADMIN_DELIVERY:-}', expected file or secret — detect_prev_admin_delivery did not run (#5336)" ;;
  esac
}

# Post-upgrade counterpart of check_prev_admin_password.
check_prev_admin_after_upgrade() {
  case "${PREV_ADMIN_DELIVERY:-}" in
    file) check_no_admin_secret_on_upgrade ;;
    secret) check_admin_secret_survives_upgrade ;;
    *) fail "PREV_ADMIN_DELIVERY is '${PREV_ADMIN_DELIVERY:-}', expected file or secret (#5336)" ;;
  esac
}

# After `helm upgrade` from a post-#4043 chart: the Secret minted at install time
# must still exist with the SAME value (resource-policy keep + the chart re-renders
# an existing Secret with its own value, _helpers.tpl). A different value means the
# upgrade re-minted it, which no longer matches the superuser's password.
check_admin_secret_survives_upgrade() {
  local secret="${RELEASE}-trueppm-admin-bootstrap" now
  now="$(kubectl get secret "$secret" -o jsonpath='{.data.password}' 2>/dev/null | base64 -d || true)"
  [ -n "$now" ] \
    || fail "Secret/${secret} is gone after helm upgrade from ${PREV_CHART_VERSION:-the previous chart} — it should survive (helm.sh/resource-policy: keep, #4043)"
  [ "$now" = "$PREV_ADMIN_PASSWORD" ] \
    || fail "Secret/${secret} changed value across helm upgrade from ${PREV_CHART_VERSION:-the previous chart} — the upgrade re-minted the admin bootstrap password (#4043)"
  log "admin bootstrap Secret survived the upgrade with its pre-upgrade value"
}

# After `helm upgrade` from a pre-#4043 chart (PREV_ADMIN_DELIVERY=file): the install
# already has its superuser, so the HEAD chart must NOT mint an admin bootstrap Secret whose value
# would never be applied (trueppm.adminBootstrapSecretRendered, ADR-1531).
check_no_admin_secret_on_upgrade() {
  local secret="${RELEASE}-trueppm-admin-bootstrap"
  if kubectl get secret "$secret" >/dev/null 2>&1; then
    fail "helm upgrade from ${PREV_CHART_VERSION:-the previous chart} minted Secret/${secret} — an upgraded install already has its superuser, so that password would never apply (#4043)"
  fi
  log "upgrade minted no admin bootstrap Secret (the existing superuser keeps its password)"
}

# ---- resolve the previous released chart version (upgrade leg only, #3941) -
# Pins "the previous version" to the real last published tag instead of a
# hardcoded string, so it keeps tracking reality as releases ship (beta.1 ->
# beta.2 -> beta.3 -> ...). Reuses the exact anonymous-pull-token + tags/list
# read that scripts/check-chart-registry.sh's list_versions() uses against the
# same registry/repo, and the same STABLE_RE/PRE_RE shape, so the two scripts
# can never disagree about what counts as a chart version vs. a stray
# cosign sha256-* tag.
#
# "Previous" is defined as: the highest published version AT OR BELOW HEAD's
# own packages/helm/Chart.yaml `version`. release.sh bumps Chart.yaml at tag
# time, and it stays there until the next cut, so on every main commit after
# the 0.4.0-beta.3 tag HEAD still says 0.4.0-beta.3. The operators this job
# speaks for are running the PUBLISHED 0.4.0-beta.3 chart and will upgrade to
# whatever main becomes. Upgrading from that exact artifact to HEAD is their
# next path. An earlier "strictly below" rule resolved that to 0.4.0-beta.2,
# so the drill kept testing a path nobody on the latest release takes (#4000).
# HEAD equal to a published version is not a no-op: the published chart is the
# artifact from the tag, and HEAD is main's chart since then.
# If HEAD has been bumped ahead of anything published (a release branch mid-
# cut), this is the highest version actually in the registry.
resolve_previous_chart_version() {
  local head_version token body versions
  # HEAD_CHART_VERSION lets a test stub the version without a real Chart.yaml
  # on disk (mirrors CHART_TAGS below and check-chart-registry.sh's own
  # override style) — see scripts/tests/helm-upgrade-leg-version.test.sh.
  if [ -n "${HEAD_CHART_VERSION:-}" ]; then
    head_version="$HEAD_CHART_VERSION"
  else
    head_version="$(awk '/^version:[[:space:]]/{print $2; exit}' "${CHART}/Chart.yaml")"
  fi
  [ -n "$head_version" ] || fail "could not read 'version' from ${CHART}/Chart.yaml"

  # CHART_TAGS (whitespace-separated) skips the network read — same override
  # name and shape as scripts/check-chart-registry.sh's list_versions(), so a
  # test can stub both scripts identically.
  if [ "${CHART_TAGS+set}" = set ]; then
    versions="$(printf '%s\n' $CHART_TAGS \
      | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$|^[0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z.-]+$' || true)"
  else
    token="$(curl -fsS --max-time 30 --retry 3 \
      "https://${CHART_GHCR_HOST}/token?scope=repository:${CHART_OCI_REPO}:pull" \
      | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')" \
      || fail "could not get an anonymous pull token from ${CHART_GHCR_HOST} for ${CHART_OCI_REPO}"
    [ -n "$token" ] || fail "empty pull token from ${CHART_GHCR_HOST} for ${CHART_OCI_REPO}"
    body="$(curl -fsS --max-time 30 --retry 3 -H "Authorization: Bearer ${token}" \
      "https://${CHART_GHCR_HOST}/v2/${CHART_OCI_REPO}/tags/list?n=1000")" \
      || fail "could not read the chart tag list for ${CHART_GHCR_HOST}/${CHART_OCI_REPO}"
    versions="$(printf '%s' "$body" \
      | sed -n 's/.*"tags":\[\([^]]*\)\].*/\1/p' | tr ',' '\n' | tr -d '"' \
      | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$|^[0-9]+\.[0-9]+\.[0-9]+-[0-9A-Za-z.-]+$' || true)"
  fi
  [ -n "$versions" ] || fail "no chart versions found in ${CHART_GHCR_HOST}/${CHART_OCI_REPO} — is the registry readable?"

  # #4346 withdrew 0.4.0-beta.7 (it blank-screened every visitor, #4338) and
  # temporarily skipped it here so this leg kept testing beta.6 -> HEAD, the
  # path installs actually took, instead of the untaken beta.7 -> HEAD one.
  # That skip is gone (#4347): this function always picks the highest
  # published version <= HEAD (below), and once beta.8 published it already
  # outranks beta.7 under SemVer precedence, so the skip had gone inert on
  # its own before removal. Unlike resolve-prev-web-image.sh's
  # SKIP_PREV_WEB_VERSIONS (which this function's withdrawn-release handling
  # is otherwise meant to mirror, per .claude/rules/upgrade.md), this resolver has no
  # strictly-below-HEAD self-exclusion mode for a tag build to rediscover
  # beta.7 through — it is only ever called with "at or below HEAD", from
  # helm:upgrade/helm:demo-upgrade on MR/main/schedule pipelines, never from a
  # release tag's own publish job. There is therefore no reachable path back
  # to beta.7 here, so nothing takes its place; if a future release is ever
  # withdrawn the same way, reintroduce an equivalent skip list then.
  #
  # Pick the highest published version <= HEAD under SemVer precedence, in
  # POSIX awk rather than `sort -V`: GNU sort -V ranks 0.4.0 BELOW 0.4.0-beta.1
  # (the registry does carry a bare 0.4.0, #3914), and the busybox sort in the
  # docker:27 job image has no V key modifier at all.
  PREV_CHART_VERSION="$(printf '%s\n' "$versions" | awk -v head="$head_version" '
    function isnum(s) { return s ~ /^[0-9]+$/ }
    # SemVer 2.0.0 §11 precedence: -1 if a<b, 0 if equal, 1 if a>b.
    function cmp(a, b,    ac, bc, ap, bp, i, n, x, y, na, nb, xa, ya) {
      ac = a; ap = ""; if ((i = index(a, "-")) > 0) { ac = substr(a, 1, i - 1); ap = substr(a, i + 1) }
      bc = b; bp = ""; if ((i = index(b, "-")) > 0) { bc = substr(b, 1, i - 1); bp = substr(b, i + 1) }
      split(ac, x, "."); split(bc, y, ".")
      for (i = 1; i <= 3; i++) { if (x[i] + 0 != y[i] + 0) return (x[i] + 0 < y[i] + 0) ? -1 : 1 }
      if (ap == bp) return 0
      if (ap == "") return 1
      if (bp == "") return -1
      na = split(ap, xa, "."); nb = split(bp, ya, ".")
      n = (na < nb) ? na : nb
      for (i = 1; i <= n; i++) {
        if (xa[i] == ya[i]) continue
        if (isnum(xa[i]) && isnum(ya[i])) return (xa[i] + 0 < ya[i] + 0) ? -1 : 1
        if (isnum(xa[i])) return -1
        if (isnum(ya[i])) return 1
        return (xa[i] < ya[i]) ? -1 : 1
      }
      return (na < nb) ? -1 : (na > nb) ? 1 : 0
    }
    NF && cmp($0, head) <= 0 && (best == "" || cmp($0, best) > 0) { best = $0 }
    END { print best }
  ')"

  if [ -z "$PREV_CHART_VERSION" ]; then
    log "no published chart version at or below HEAD (${head_version}) found in ${CHART_GHCR_HOST}/${CHART_OCI_REPO} — nothing to upgrade FROM yet; skipping the ${DRILL_LEG} leg"
    exit 0
  fi
  log "${DRILL_LEG} leg: previous released chart = ${PREV_CHART_VERSION}, HEAD chart = ${head_version}"
}

# ---- walkthrough-leg-only: named namespace + managed datastores (#4027) ----
# Everything this function creates is the RUNTIME half of
# administration/deployment.md's "Production install walkthrough" — the
# commands below are asserted against that page's own fenced code blocks by
# scripts/check-helm-walkthrough-drift.py, so editing one without the other
# fails a cheap lint rather than silently drifting the way #4025's two bugs
# did (Secret created before its namespace existed; DATABASE_URL supplied in
# a shape the chart's render rejects).
setup_walkthrough_datastores() {
  log "walkthrough leg (#4027): creating the documented namespace and Secret, in the order deployment.md shows"
  kubectl create namespace "$WALKTHROUGH_NAMESPACE"
  # Every bare kubectl/helm call from here on targets the CURRENT kube
  # context's default namespace, so pointing it at the walkthrough namespace
  # ONCE here is what lets every later shared assertion (helm test, admin
  # password, negative probe, admin-denied-at-edge, worker/beat health) run
  # against "trueppm" with no further -n/--namespace plumbing — the same way
  # they already run against "default" for the other three legs.
  kubectl config set-context --current --namespace="$WALKTHROUGH_NAMESPACE"

  # ---- the documented application Secret ("Create the application Secret"),
  # reproduced byte-for-byte. openssl and python3 are installed by this job's
  # before_script specifically so this command needs no substitute.
  log "creating trueppm-env Secret (documented form)"
  kubectl create secret generic trueppm-env --namespace "$WALKTHROUGH_NAMESPACE" \
    --from-literal=SECRET_KEY="$(openssl rand -base64 48)" \
    --from-literal=ALLOWED_HOSTS=trueppm.example.com,trueppm-api,localhost,127.0.0.1 \
    --from-literal=INTEGRATION_ENCRYPTION_KEY="$(python3 -c \
      'import base64,os;print(base64.urlsafe_b64encode(os.urandom(32)).decode())')" \
    --from-literal=TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true

  # ---- a "managed" PostgreSQL + Valkey, stood up by THIS drill OUTSIDE the
  # chart's own release, in their own namespace — simulating the managed
  # services values-prod.yaml's comments tell an operator to point at. The
  # bundled subcharts stay OFF throughout (values-prod.yaml's
  # postgresql.enabled/valkey.enabled: false) — that is the whole point of
  # this leg, and the other three legs already cover the bundled path.
  log "creating ${WALKTHROUGH_MANAGED_NAMESPACE} namespace for the managed-datastore stand-in"
  kubectl create namespace "$WALKTHROUGH_MANAGED_NAMESPACE"

  local pg_password valkey_password pg_repo pg_tag valkey_repo valkey_tag
  pg_password="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-32)"
  valkey_password="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-32)"

  # Reuse the SAME pinned images the chart's own bundled subcharts vendor
  # (packages/helm/charts/{postgresql,valkey}/values.yaml) rather than a
  # second, independently-drifting image pin — a dependency bump there
  # updates this drill's "managed" stand-in for free.
  pg_repo="$(awk '/^image:/{f=1} f && /^  repository:/{print $2; exit}' "${CHART}/charts/postgresql/values.yaml" | tr -d '"')"
  pg_tag="$(awk '/^image:/{f=1} f && /^  tag:/{print $2; exit}' "${CHART}/charts/postgresql/values.yaml" | tr -d '"')"
  valkey_repo="$(awk '/^image:/{f=1} f && /^  repository:/{print $2; exit}' "${CHART}/charts/valkey/values.yaml" | tr -d '"')"
  valkey_tag="$(awk '/^image:/{f=1} f && /^  tag:/{print $2; exit}' "${CHART}/charts/valkey/values.yaml" | tr -d '"')"
  [ -n "$pg_repo" ] && [ -n "$pg_tag" ] || fail "could not resolve the postgresql subchart's image from ${CHART}/charts/postgresql/values.yaml"
  [ -n "$valkey_repo" ] && [ -n "$valkey_tag" ] || fail "could not resolve the valkey subchart's image from ${CHART}/charts/valkey/values.yaml"
  local managed_postgres_image="${pg_repo}:${pg_tag}"
  local managed_valkey_image="${valkey_repo}:${valkey_tag}"

  # ---- self-signed TLS material for the managed Postgres, minted HOST-SIDE
  # (openssl is in this job's image) rather than inside the cluster, so the
  # in-cluster side needs no openssl binary at all — only `cp`/`chown`/`chmod`
  # (see the init container below), which every image ships.
  local tls_dir=/tmp/managed-postgres-tls
  mkdir -p "$tls_dir"
  openssl req -x509 -newkey rsa:2048 -sha256 -days 2 -nodes \
    -keyout "${tls_dir}/tls.key" -out "${tls_dir}/tls.crt" \
    -subj "/CN=managed-postgres.${WALKTHROUGH_MANAGED_NAMESPACE}.svc.cluster.local" \
    2>/dev/null \
    || fail "could not mint the managed-postgres self-signed TLS certificate"
  kubectl create secret tls managed-postgres-tls --namespace "$WALKTHROUGH_MANAGED_NAMESPACE" \
    --cert="${tls_dir}/tls.crt" --key="${tls_dir}/tls.key"

  log "standing up the managed PostgreSQL (TLS on) + Valkey in ${WALKTHROUGH_MANAGED_NAMESPACE} (outside the chart)"
  cat <<EOF | kubectl apply --namespace "$WALKTHROUGH_MANAGED_NAMESPACE" -f -
apiVersion: v1
kind: Secret
metadata:
  name: managed-postgres-auth
type: Opaque
stringData:
  POSTGRES_USER: trueppm
  POSTGRES_DB: trueppm
  POSTGRES_PASSWORD: "${pg_password}"
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: managed-postgres
  labels:
    app: managed-postgres
spec:
  replicas: 1
  selector:
    matchLabels:
      app: managed-postgres
  template:
    metadata:
      labels:
        app: managed-postgres
    spec:
      # A permission-fixup init container, not a chart pattern to imitate: it
      # copies the read-only Secret-mounted cert/key into a writable emptyDir
      # owned by the SAME image's own "postgres" user (queried with \`id\`
      # rather than hardcoded, since the exact UID is an implementation
      # detail of the upstream image) at mode 600 — the permission
      # PostgreSQL's own ssl_key_file check requires. A Secret volume's
      # defaultMode only sets permission bits, not ownership, and it is the
      # main container's postgres SERVER process (not its root entrypoint)
      # that actually opens the file, so ownership has to be fixed too.
      initContainers:
        - name: fix-tls-perms
          image: "${managed_postgres_image}"
          command:
            - sh
            - -c
            - |
              set -eu
              cp /tls-source/tls.crt /tls-source/tls.key /tls/
              chown "\$(id -u postgres)":"\$(id -g postgres)" /tls/tls.crt /tls/tls.key
              chmod 644 /tls/tls.crt
              chmod 600 /tls/tls.key
          volumeMounts:
            - name: tls-source
              mountPath: /tls-source
              readOnly: true
            - name: tls
              mountPath: /tls
      containers:
        - name: postgres
          image: "${managed_postgres_image}"
          args:
            - -c
            - ssl=on
            - -c
            - ssl_cert_file=/tls/tls.crt
            - -c
            - ssl_key_file=/tls/tls.key
          envFrom:
            - secretRef:
                name: managed-postgres-auth
          ports:
            - containerPort: 5432
          volumeMounts:
            - name: tls
              mountPath: /tls
          readinessProbe:
            exec:
              command: ["pg_isready", "-U", "trueppm"]
            initialDelaySeconds: 5
            periodSeconds: 3
            failureThreshold: 30
      volumes:
        - name: tls-source
          secret:
            secretName: managed-postgres-tls
        - name: tls
          emptyDir: {}
---
apiVersion: v1
kind: Service
metadata:
  name: managed-postgres
spec:
  selector:
    app: managed-postgres
  ports:
    - port: 5432
      targetPort: 5432
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: managed-valkey
  labels:
    app: managed-valkey
spec:
  replicas: 1
  selector:
    matchLabels:
      app: managed-valkey
  template:
    metadata:
      labels:
        app: managed-valkey
    spec:
      containers:
        - name: valkey
          image: "${managed_valkey_image}"
          command: ["valkey-server", "--requirepass", "${valkey_password}"]
          ports:
            - containerPort: 6379
          # A bare TCP check rather than an authenticated PING: this probe
          # only has to answer "is the process up yet", and quoting a
          # generated password safely inside a probe's exec argv is not worth
          # the fragility — the real proof that auth actually works is the
          # chart's own /readyz deep check succeeding after install.
          readinessProbe:
            tcpSocket:
              port: 6379
            initialDelaySeconds: 3
            periodSeconds: 3
            failureThreshold: 20
---
apiVersion: v1
kind: Service
metadata:
  name: managed-valkey
spec:
  selector:
    app: managed-valkey
  ports:
    - port: 6379
      targetPort: 6379
EOF

  kubectl rollout status deployment/managed-postgres --namespace "$WALKTHROUGH_MANAGED_NAMESPACE" --timeout=180s \
    || fail "managed PostgreSQL (outside the chart) never became Ready — see its pod's describe/logs above"
  kubectl rollout status deployment/managed-valkey --namespace "$WALKTHROUGH_MANAGED_NAMESPACE" --timeout=120s \
    || fail "managed Valkey (outside the chart) never became Ready — see its pod's describe/logs above"

  # ---- the documented datastore Secrets ("values-prod.yaml already disables
  # the bundled datastores..."), pointing at the managed stand-in above via
  # its in-cluster Service DNS. sslmode=require here is a REAL negotiated TLS
  # handshake against a server that actually speaks TLS (see the init
  # container above) — not just a substring settings.prod's boot guard
  # happens to see, which a plaintext "managed" database would leave untested.
  log "creating trueppm-db / trueppm-cache Secrets (documented form)"
  kubectl create secret generic trueppm-db --namespace "$WALKTHROUGH_NAMESPACE" \
    --from-literal=url="postgres://trueppm:${pg_password}@managed-postgres.${WALKTHROUGH_MANAGED_NAMESPACE}.svc.cluster.local:5432/trueppm?sslmode=require"
  kubectl create secret generic trueppm-cache --namespace "$WALKTHROUGH_NAMESPACE" \
    --from-literal=url="redis://:${valkey_password}@managed-valkey.${WALKTHROUGH_MANAGED_NAMESPACE}.svc.cluster.local:6379"

  # ---- the documented my-values.yaml, reproduced verbatim from
  # deployment.md's own fenced block. scripts/check-helm-walkthrough-drift.py
  # asserts this stays byte-for-byte aligned with that block; the ingress
  # host override this kind-in-dind environment needs is passed separately as
  # a --set on the `helm install` call below, precisely so this file can stay
  # identical to what an operator would actually write.
  WALKTHROUGH_VALUES_FILE=/tmp/walkthrough-my-values.yaml
  cat >"$WALKTHROUGH_VALUES_FILE" <<'EOF'
# my-values.yaml (layered on top of values-prod.yaml at install time)
# Point the chart at the Secret created above. This reaches the API, the Celery
# worker, AND the migrate/bootstrap init containers — all of which import the
# same settings module and so hit the same startup checks.
envFrom:
  - secretRef:
      name: trueppm-env

# The managed datastores. These MUST be set under env: in the secretKeyRef
# form shown here (or as plain URL strings). The chart checks for them at render
# time and does not read the envFrom Secret above.
env:
  DATABASE_URL:
    secretKeyRef:
      name: trueppm-db
      key: url
  REDIS_URL:
    secretKeyRef:
      name: trueppm-cache
      key: url

# Required when the Secret sets TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true.
# Omit it if you configured S3 storage instead.
persistence:
  media:
    enabled: true
EOF

  # ---- static RWX PersistentVolume for the media claim (#4027) ---------------
  # values.yaml's own comment on persistence.media is explicit: "ACCESS MODE IS
  # LOAD-BEARING" — ReadWriteOnce above one API replica is a render-time `fail`
  # (trueppm.mediaVolume, _helpers.tpl), so the chart's default is
  # ReadWriteMany, which my-values.yaml above does not override. values-prod.yaml
  # sets replicaCount: 2, so THIS leg is the only one of the four that actually
  # asks for that RWX claim under real load — install/upgrade/demo all pass
  # `--set persistence.media.accessMode=ReadWriteOnce` as a CI-only override
  # instead (see their own helm install/upgrade calls), precisely because
  # kind's default StorageClass ("standard", rancher.io/local-path) cannot
  # satisfy ReadWriteMany at all: it never provisions a PV for one, so the PVC
  # sits Pending forever while every pod referencing it repeatedly retries the
  # scheduler's PreBind step against the same never-provisioned claim. That
  # surfaces as a `PreBind plugin "VolumeBinding": ... object has been
  # modified` loop across the api and celery-worker pods, not an obvious
  # "unsupported access mode" error — the PVC/PV/StorageClass state has to be
  # inspected directly to see the real cause (kubectl get pvc shows Pending
  # with zero PVs ever created).
  #
  # A dynamic RWX provisioner (NFS, the CSI hostpath driver) is real
  # infrastructure this drill does not otherwise need. Every pod in this
  # single-node kind cluster lands on the SAME node regardless, so a plain
  # hostPath directory already gives genuine concurrent multi-pod read/write —
  # no network filesystem or kernel module required. A STATICALLY pre-bound
  # PersistentVolume is therefore sufficient: `claimRef` binds it to the PVC
  # directly the moment the PVC is created, skipping dynamic provisioning (and
  # `standard`'s WaitForFirstConsumer mode) entirely, so local-path's own
  # inability to provision RWX never comes into play.
  #
  # storageClassName has to match what the PVC resolves to: my-values.yaml
  # above never sets persistence.media.storageClass, so pvc-media.yaml renders
  # no storageClassName field at all, and the cluster's default-StorageClass
  # admission plugin fills in the current default ("standard") on the PVC —
  # this PV declares the same string so the two sides match for binding, even
  # though nothing here ever invokes local-path's provisioner. Capacity must
  # be >= persistence.media.size (20Gi, values.yaml's default, unmodified by
  # my-values.yaml) or the binder refuses the pair on size alone; hostPath
  # does not actually enforce it, so the number is a binding formality, not a
  # real disk reservation. No teardown needed — the PV and its backing
  # directory die with the kind cluster this drill deletes on exit.
  media_claim="$(helm template "$RELEASE" "$CHART" --set image.tag="$RELEASE_IMAGE_TAG" \
    --set persistence.media.enabled=true \
    --show-only templates/pvc-media.yaml \
    | awk '/^  name:/{print $2; exit}')"
  [ -n "$media_claim" ] || fail "could not resolve the media PVC name from the render (#4027)"

  # hostPath is deliberately excluded from Kubernetes' fsGroup ownership
  # management (letting a pod chown an arbitrary host path via fsGroup would
  # be a real privilege-escalation vector), so `type: DirectoryOrCreate`
  # below would otherwise leave this directory root-owned — the chart's own
  # values.yaml documents fsGroup: 1000 / runAsUser: 1000 specifically so a
  # REAL (non-hostPath) RWX volume comes up group-writable for that UID/GID;
  # a hostPath one needs the same ownership set by hand. `docker exec` into
  # the kind node directly: this path is on that container's filesystem, not
  # this job's, the same dind-remote-daemon distinction
  # sync_checkout_to_daemon (scripts/dev-demo-compose-drill.sh) exists for.
  local media_uid=1000
  [ "$DRILL_LEG" != "$LEG_RESTRICTED" ] || media_uid="$RESTRICTED_SCC_UID"
  log "pre-creating the media hostPath directory on the kind node, owned by ${media_uid} (fsGroup does not reach hostPath)"
  docker exec "${CLUSTER}-control-plane" mkdir -p /tmp/trueppm-media-walkthrough-drill
  docker exec "${CLUSTER}-control-plane" chown "${media_uid}:${media_uid}" /tmp/trueppm-media-walkthrough-drill

  log "pre-creating a static RWX PersistentVolume for ${WALKTHROUGH_NAMESPACE}/${media_claim} — kind's default StorageClass cannot satisfy ReadWriteMany (#4027)"
  kubectl apply -f - <<PVEOF
apiVersion: v1
kind: PersistentVolume
metadata:
  name: ${media_claim}-walkthrough-drill
spec:
  capacity:
    storage: 20Gi
  accessModes:
    - ReadWriteMany
  persistentVolumeReclaimPolicy: Delete
  storageClassName: standard
  hostPath:
    path: /tmp/trueppm-media-walkthrough-drill
    type: DirectoryOrCreate
  claimRef:
    namespace: ${WALKTHROUGH_NAMESPACE}
    name: ${media_claim}
PVEOF
}

# ---- restricted leg: enforce PSA, then check what would be admitted (#3733) --
# Runs after setup_walkthrough_datastores(): the namespace exists, and the
# datastore stand-in sits in its own unlabeled namespace, as a managed service
# would sit outside the cluster's policy.
setup_restricted_namespace() {
  . "$(dirname "${BASH_SOURCE[0]}")/lib/psa-restricted.sh"
  local helper render
  helper="$(dirname "${BASH_SOURCE[0]}")/helm-openshift-values.py"
  render=/tmp/restricted-render.yaml
  python3 "$helper" values "$OPENSHIFT_DOC" >/tmp/openshift-values.yaml
  python3 "$helper" datastores "$OPENSHIFT_DOC" >/tmp/openshift-datastore-values.yaml
  cat >/tmp/openshift-scc-standin.yaml <<EOF
# Drill-only: what OpenShift's SCC would inject at admission. Not an operator value.
podSecurityContext:
  runAsUser: ${RESTRICTED_SCC_UID}
  fsGroup: ${RESTRICTED_SCC_UID}
EOF

  log "enforcing Pod Security Admission restricted on ${WALKTHROUGH_NAMESPACE}"
  psa_enforce_namespace "$WALKTHROUGH_NAMESPACE"
  psa_assert_enforced "$WALKTHROUGH_NAMESPACE" "$API_IMAGE" \
    || fail "PodSecurity restricted is not being enforced (#3733)"

  log "server-side dry run: the chart with exactly the documented OpenShift values"
  helm template "$RELEASE" "$CHART" --namespace "$WALKTHROUGH_NAMESPACE" \
    -f "${CHART}/values-prod.yaml" -f /tmp/openshift-values.yaml -f "$WALKTHROUGH_VALUES_FILE" \
    --set image.tag="$RELEASE_IMAGE_TAG" >"$render"
  # The documented nulls must DELETE the chart's fixed ids, which PSA would not
  # object to but restricted-v2 refuses.
  if grep -nE '^[[:space:]]*(runAsUser|runAsGroup|fsGroup):' "$render" >&2; then
    fail "the documented OpenShift values still render a fixed UID/GID (#3733)"
  fi
  psa_assert_admissible "$WALKTHROUGH_NAMESPACE" "$render" \
    || fail "the documented OpenShift values are not admissible under restricted"

  log "server-side dry run: the bundled datastore subcharts with their documented empty-string ids"
  helm template "$RELEASE" "$CHART" --namespace "$WALKTHROUGH_NAMESPACE" \
    -f /tmp/openshift-datastore-values.yaml \
    --set podSecurityContext.runAsUser=null --set podSecurityContext.fsGroup=null \
    --set image.tag="$RELEASE_IMAGE_TAG" >"$render"
  psa_assert_admissible "$WALKTHROUGH_NAMESPACE" "$render" \
    || fail "the bundled datastores are not admissible under restricted"

  # The drill's own `kubectl run` probe pod has to satisfy the profile too.
  local overrides
  overrides=$(cat <<EOF
{"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":${RESTRICTED_SCC_UID},"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"secret-guard-probe","securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}}}]}}
EOF
)
  PROBE_POD_ARGS=(--override-type=strategic --overrides="$overrides")
}

# ---- walkthrough: admin password via deployment.md's documented retrieval --
# Runs deployment.md's documented retrieval verbatim: one `kubectl get secret`
# (#4043). Reading a non-empty value proves only that the Secret rendered, not
# that it is the account's password: create_admin applies DJANGO_SUPERUSER_PASSWORD
# only on the boot that creates the superuser, so a Secret re-minted after that
# (a render-only GitOps sync, a reinstall over a kept database) reads fine and
# logs in to nothing. So this also checks the value against the account.
#
# Why check_password in-pod and not an HTTP POST to /api/v1/auth/token/: the slim
# api image has no curl, an in-pod request to 127.0.0.1 is rejected by
# ALLOWED_HOSTS unless the drill forges a Host header, and the token view's
# per-account throttle is shared state another check could trip. check_password
# against the stored hash is the exact comparison the token view makes, without
# those three ways to fail for a reason unrelated to the Secret. The password is
# passed on stdin, never argv, so it does not land in the pod's process list.
#
# Advisory-lock signal (#4039). The old per-pod-file assertion ("exactly one pod
# holds the file") doubled as live evidence that create_admin's advisory lock
# serialized the replicas. With a supplied password there is no file, so the
# signal is now the bootstrap init container's own log: the banner
# "Created admin:" is printed only by the run that created the account, so more
# than one api pod printing it means two pods each passed the "no superuser"
# check — the lock is not arbitrating. Exactly one superuser is asserted too.
# ZERO banners is logged, not failed: init-container logs live and die with the
# pod, so if the creating pod was evicted or rescheduled before this point its
# evidence is gone and every surviving pod truthfully says it skipped. Failing
# on zero would make this check flake on node pressure, which is not what it
# measures; failing on two cannot flake, because no healthy run prints it twice.
check_admin_password_documented() {
  local secret="${RELEASE}-trueppm-admin-bootstrap" admin_pw api_pod verdict pod created=0 holders=""
  log "reading admin password with deployment.md's kubectl get secret"
  admin_pw="$(kubectl get secret "$secret" -n "$WALKTHROUGH_NAMESPACE" \
      -o jsonpath='{.data.password}' 2>/dev/null | base64 -d || true)"
  [ -n "$admin_pw" ] \
    || fail "Secret/${secret} in ${WALKTHROUGH_NAMESPACE} is missing or empty — the documented retrieval does not work (#4043)"
  log "admin password present (${#admin_pw} chars) in Secret/${secret}"

  api_pod="$(kubectl get pod -n "$WALKTHROUGH_NAMESPACE" \
      -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=api" \
      -o jsonpath="$JSONPATH_FIRST_NAME" 2>/dev/null || true)"
  [ -n "$api_pod" ] || fail "no api pod in ${WALKTHROUGH_NAMESPACE} to check the admin password against"
  verdict="$(printf '%s' "$admin_pw" | kubectl exec -i -n "$WALKTHROUGH_NAMESPACE" "$api_pod" -c api -- \
      python manage.py shell -c '
import sys
from django.contrib.auth import get_user_model
U = get_user_model()
pw = sys.stdin.read()
supers = list(U.objects.filter(is_superuser=True))
ok = len(supers) == 1 and supers[0].is_active and supers[0].check_password(pw)
print("superusers=%d login=%s" % (len(supers), "ok" if ok else "refused"))
' 2>&1 | tail -n 1 || true)"
  case "$verdict" in
    "superusers=1 login=ok") ;;
    superusers=1\ *) fail "the password in Secret/${secret} does not log in to the superuser (${verdict}) — create_admin applied a different value, or the Secret was re-minted after the account was created (#4043)" ;;
    superusers=*) fail "expected exactly one superuser after a fresh install, got: ${verdict} (#4039)" ;;
    *) fail "could not check the admin password in ${api_pod}: ${verdict}" ;;
  esac
  log "the password in Secret/${secret} logs in to the only superuser"

  for pod in $(kubectl get pods -n "$WALKTHROUGH_NAMESPACE" -o name \
      -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=api"); do
    if grep -q "Created admin:" <<<"$(kubectl logs -n "$WALKTHROUGH_NAMESPACE" "$pod" -c bootstrap 2>/dev/null || true)"; then
      created=$((created + 1))
      holders="${holders} ${pod}"
    fi
  done
  [ "$created" -le 1 ] \
    || fail "${created} api pods report creating the superuser (${holders# }) — create_admin's bootstrap advisory lock (#4039) is not serializing the replicas"
  if [ "$created" -eq 1 ]; then
    log "exactly one api pod created the superuser (${holders# }); the others skipped (#4039)"
  else
    log "no surviving api pod's bootstrap log carries the create banner — the creating pod was replaced, so its evidence is gone (not a failure, see comment)"
  fi
}

# ---- beat: pinned singleton, Running, and it STAYS up ----------------------
# `--wait` already gates on beat's Deployment reporting its replica ready, but
# beat renders NO readiness probe (by design — see templates/celery-beat/
# deployment.yaml's own comment), so a container with no readiness gate counts
# as "ready" the instant it starts Running: `--wait` alone would not catch a
# beat stuck restart-looping on its liveness probe after that first tick.
# Runs for every leg (not just walkthrough) since it is cheap and was
# previously untested by any leg.
check_beat_health() {
  local beat_pod beat_restarts beat_phase
  beat_pod="$(kubectl get pod -l app.kubernetes.io/component=celery-beat -o jsonpath="$JSONPATH_FIRST_NAME")"
  [ -n "$beat_pod" ] || fail "no celery-beat pod found"
  beat_phase="$(kubectl get pod "$beat_pod" -o jsonpath='{.status.phase}')"
  [ "$beat_phase" = "Running" ] || fail "celery-beat pod is not Running (phase=${beat_phase:-<empty>})"
  beat_restarts="$(kubectl get pod "$beat_pod" -o jsonpath='{.status.containerStatuses[0].restartCount}')"
  [ "${beat_restarts:-0}" -eq 0 ] \
    || fail "celery-beat restarted ${beat_restarts}x since rollout — the pinned singleton scheduler should not be restart-looping"
  log "celery beat pinned singleton Running with 0 restarts: $beat_pod"
}

# ---- wait for the demo-seed hook (install OR post-upgrade re-fire, #4340) --
# Factored out of section 10 so the demo-upgrade leg's pre-upgrade phase
# (section 4) can assert the install-time hook BEFORE upgrading, and section
# 10 can assert the post-upgrade re-fire with the identical check. Helm
# always blocks `helm install`/`helm upgrade` on hook completion regardless
# of --wait (post-install/post-upgrade hooks run synchronously as part of
# the command), and demo-seed-job.yaml's hook-delete-policy is
# before-hook-creation — meaning the Job object this resolves to is always
# the one just (re-)created for THIS install/upgrade, never a stale
# completed one left over from before. So this `kubectl wait` should never
# actually block; it is asserted anyway, explicitly, so a future Helm or
# hook-ordering change that broke either assumption fails HERE, at the point
# closest to the install/upgrade call that just ran, instead of resurfacing
# confusingly a few lines down at the allowlist probe.
wait_for_demo_seed_hook() {
  local label="$1" demo_seed_job
  demo_seed_job="$(kubectl get job -l app.kubernetes.io/component=demo-seed -o jsonpath="$JSONPATH_FIRST_NAME" 2>/dev/null || true)"
  [ -n "$demo_seed_job" ] || fail "no demo-seed Job found (component=demo-seed) for ${label} — did the chart actually render demo.enabled? (#4018)"
  kubectl wait --for=condition=complete "job/${demo_seed_job}" --timeout=180s \
    || fail "demo-seed hook (job/${demo_seed_job}) did not reach Complete for ${label} — see its pod logs above"
  log "demo-seed hook complete for ${label} — log tail: $(kubectl logs "job/${demo_seed_job}" -c demo-seed 2>&1 | tail -3 || true)"
}

# ---- served-asset content-type check (#4338, #4340, #4341) -----------------
# scripts/check-served-assets.sh (#4338) takes one argument, a base URL: it
# fetches "<base_url>/", parses every asset index.html references (`<script
# src>`, `<link rel="modulepreload">`, `<link rel="stylesheet">`), and
# asserts each answers 2xx with the right content-type and a non-empty body.
# It also fetches "<base_url>/asset-manifest.json" (Vite's build manifest) and
# checks every chunk and asset IT names too — including a route behind a lazy
# `import()` that index.html never references at all, which the index-only
# pass above cannot see (#4341).
#
# Why this exists alongside the plain "GET / -> 200" check section 10 already
# runs: the chart's SPA route is a catch-all, so it answers a clean 200
# text/html for "/" (and for any other unmatched path) regardless of whether
# the JS chunks and CSS that page actually references exist, are non-empty,
# or serve the right content-type. #4338 (a beta.7 web image that
# blank-screened on missing JS chunks / empty CSS served as the SPA fallback)
# is exactly the failure class a bare "/" check cannot see — only fetching
# the referenced assets themselves can.
#
# Takes an optional 4th argument, the path to fetch under the Service (default
# "/"). The demo overlay's `location = /` is an EXACT match that `return 302`s
# to demo.baseUrl (templates/web/configmap.yaml, #3911) — it never reaches the
# catch-all `location /` that actually serves index.html, and that redirect's
# target is the in-cluster DNS name section 4's comment set demo.baseUrl to,
# which this function's `kubectl port-forward` tunnel cannot resolve or reach
# at all. So a demo-mode caller must pass a path that is NOT the bare origin —
# one of the demo share links is exactly such a path: it is not matched by any
# more specific location block, falls through to the SPA catch-all, and is the
# same index.html (and therefore the same referenced assets) a real visitor
# lands on after following the "/" redirect.
#
# Reached via `kubectl port-forward` rather than the ingress-nginx-namespace
# probe pod section 8/10 use for a genuine cross-pod request: port-forward
# tunnels through the kubelet straight into the target pod's network
# namespace rather than over the pod network the CNI's NetworkPolicy
# filters, so it reaches the Service without needing that NetworkPolicy-
# admitted placement at all. This also means it runs from the HOST (this
# job's own container, which already has curl/bash — see resolve_previous_
# chart_version's registry reads above), not from inside the cluster, so
# check-served-assets.sh needs nothing beyond what a plain CI shell ships.
# $5 (manifest_check, default 1): pass 0 for a release installed from a
# PREVIOUS published chart — it predates check-served-assets.sh's #4341
# asset-manifest.json pass and never had one to find, which is a fact about
# the fixed point in history being probed, not a regression in HEAD's code.
check_served_assets() {
  local svc="$1" ns="$2" label="$3" path="${4:-/}" manifest_check="${5:-1}"
  local script="scripts/check-served-assets.sh"
  local local_port="${SERVED_ASSETS_PORT:-18080}"
  local pf_log="/tmp/port-forward-served-assets.log"
  local waited pid rc base_url

  # Fail LOUDLY and immediately if the script is missing rather than
  # silently skipping the check — this leg exists specifically to close a
  # coverage gap (#4340), and a missing script must not read as green.
  [ -x "$script" ] \
    || fail "${script} not found or not executable (${label}) — this leg must not silently skip the served-asset check"

  log "port-forwarding svc/${svc} (ns ${ns}) -> 127.0.0.1:${local_port} to run ${script} against ${path} (${label})"
  : >"$pf_log"
  kubectl port-forward -n "$ns" "svc/${svc}" "${local_port}:80" >"$pf_log" 2>&1 &
  pid=$!
  waited=0
  while ! grep -q "Forwarding from 127.0.0.1" "$pf_log" 2>/dev/null; do
    if ! kill -0 "$pid" 2>/dev/null; then
      fail "kubectl port-forward for ${label} exited before the tunnel came up: $(cat "$pf_log" 2>/dev/null)"
    fi
    waited=$((waited + 1))
    if [ "$waited" -ge 30 ]; then
      kill "$pid" >/dev/null 2>&1 || true
      fail "kubectl port-forward for ${label} never reported ready after 30s: $(cat "$pf_log" 2>/dev/null)"
    fi
    sleep 1
  done

  base_url="http://127.0.0.1:${local_port}${path}"
  rc=0
  SERVED_ASSETS_MANIFEST="$manifest_check" bash "$script" "$base_url" || rc=$?

  kill "$pid" >/dev/null 2>&1 || true
  wait "$pid" 2>/dev/null || true

  [ "$rc" -eq 0 ] \
    || fail "${script} found a served-asset problem for ${label} (${base_url}, svc/${svc}) — see its output above (#4338/#4340)"
  log "served assets GREEN for ${label} (#4338/#4340)"
}

# ---- capture the PRE-upgrade release's asset names (ADR-1249) ---------------
# The HEAD web image carries the previous release's hashed assets so a tab
# opened before the upgrade keeps working. demo-upgrade proves it end to end:
# before upgrading, record what the running (previous) release names, then the
# post-upgrade check_served_assets requires HEAD to serve every one of them.
#
# Read from the running pod rather than over HTTP, because the previous release
# may predate asset-files.json (0.4.0-beta.6 does): then its assets/ listing
# is the reference, which only the filesystem can give. Names are all
# check-served-assets.sh reads, so the listing becomes empty placeholder files.
capture_prior_web_assets() {
  local svc="$1" out="$2" listing p
  rm -rf "$out"
  mkdir -p "$out"
  # asset-files.json, not asset-manifest.json: Vite's manifest omits the CPM
  # worker chunk (see check-served-assets.sh's prior-release pass).
  if kubectl exec "svc/${svc}" -- cat /usr/share/nginx/html/asset-files.json >"$out/asset-files.json" 2>/dev/null \
      && [ -s "$out/asset-files.json" ]; then
    log "pre-upgrade release lists its assets in asset-files.json — captured for the post-upgrade ADR-1249 check"
    return 0
  fi
  rm -f "$out/asset-files.json"
  listing="$(kubectl exec "svc/${svc}" -- sh -c 'cd /usr/share/nginx/html && find assets -type f')" \
    || fail "could not list the pre-upgrade web pod's assets/ (svc/${svc}) for the ADR-1249 check"
  [ -n "$listing" ] || fail "the pre-upgrade web pod (svc/${svc}) has an empty assets/ — nothing to carry forward (ADR-1249)"
  while IFS= read -r p; do
    case "$p" in
      assets/*/../* | assets/../* | */.. | "") fail "refusing pre-upgrade asset path '${p}' (ADR-1249)" ;;
      assets/*) ;;
      *) fail "unexpected pre-upgrade asset path '${p}' (ADR-1249)" ;;
    esac
    mkdir -p "$out/$(dirname "$p")"
    : >"$out/$p"
  done <<<"$listing"
  log "pre-upgrade release has no asset-files.json (built before ADR-1249) — captured its assets/ listing ($(printf '%s\n' "$listing" | wc -l | tr -d ' ') files)"
}

# ---- demo-upgrade: pin the web tier's --set key to whichever one the chart
# BEING INSTALLED actually accepts (#4378) -----------------------------------
# ADR-1248 renamed the per-tier replica override from `web.replicaCount` to
# the current `replicas.web`. `additionalProperties: false` on both shapes
# means the WRONG key is a hard schema-validation failure, not a silent
# no-op — #4365 hit exactly this class, on the sibling `-f` overlay file
# rather than a --set key. A chart published before the rename (0.4.0-beta.6
# and earlier) only accepts `web.replicaCount`; beta.7 and later only accept
# `replicas.web` (the two are mutually exclusive on-schema, never both).
#
# `grep -q '"replicas"'` is a plain substring search, not a JSON-structural
# one — safe here because today it is unambiguous: beta.6's values.schema.json
# has zero occurrences of the literal `"replicas"` key, beta.7's has exactly
# one (the new top-level property itself), verified against both published
# schemas while fixing #4378. If a future chart version ever nests a
# different `"replicas"` key elsewhere in the schema, this needs to become a
# real JSON-structural check instead of a substring match.
#
# Sets the global array PREV_WEB_REPLICAS_SET_ARGS rather than echoing, so the
# caller can splice it into a `helm install`/`helm upgrade` argv the same way
# every other *_ARGS array in this script already is.
web_replicas_set_arg() {
  local schema_file="$1" n="$2"
  if grep -q '"replicas"' "$schema_file" 2>/dev/null; then
    PREV_WEB_REPLICAS_SET_ARGS=(--set "replicas.web=${n}")
  else
    PREV_WEB_REPLICAS_SET_ARGS=(--set "web.replicaCount=${n}")
  fi
}

# ---- demo-upgrade: parse a kubectl pod dump into (old, new) web-pod READY
# counts (#4378) ---------------------------------------------------------------
# Input (stdin): one "<pod-name> <container-image> <ready>" line per web pod,
# the shape
#   kubectl get pods -l app.kubernetes.io/component=web \
#     -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.containers[0].image}{" "}{.status.containerStatuses[0].ready}{"\n"}{end}'
# prints. Counts a pod on the "old" or "new" side purely by exact image-string
# equality against the two arguments — the pre-upgrade and post-upgrade
# installs below each pin image.tag explicitly (or inherit a chart default
# that resolves to the same string), so the two sides can never collide on
# one image during a single rollout. Only pods whose OWN readiness probe is
# currently reporting ready=true are counted on either side: a pod that is
# merely Running but failing its readiness probe is not serving traffic, and
# counting it would assert an overlap window the Service's endpoints never
# actually had.
#
# Echoes "<old_ready> <new_ready>" on stdout. A line with a pod name but no
# resolved image/ready (not yet scheduled) naturally falls through both
# `case`/`if` branches uncounted rather than erroring — the next sample a few
# seconds later picks it up once it has settled.
web_rollout_window_parse() {
  local old_image="$1" new_image="$2"
  local name image ready old_ready=0 new_ready=0
  while read -r name image ready; do
    [ -n "$name" ] || continue
    case "$ready" in
      true | True) ;;
      *) continue ;;
    esac
    if [ "$image" = "$old_image" ]; then
      old_ready=$((old_ready + 1))
    elif [ "$image" = "$new_image" ]; then
      new_ready=$((new_ready + 1))
    fi
  done
  echo "${old_ready} ${new_ready}"
}

# ---- demo-upgrade: did >1 old AND >1 new web pod ever report Ready at the
# SAME sample during the rollout? (#4378) -------------------------------------
# Reads a log of "<old_ready> <new_ready>" lines — one per poll of
# web_rollout_window_parse, written by the mid-rollout probe loop below — and
# answers the one question this leg exists to force an answer to: was the
# skew window #4353 built to observe ever actually open, or did the chart's
# own replicas.web:1 demo pin (#4348) shrink it back to a scale-down-with-an-
# image-change that never has two pods of either generation serving at once?
#
# Deliberately does NOT require the overlap on the FIRST qualifying sample —
# it scans the whole log and reports the first "old>1 AND new>1" pair it
# finds, continuing to track the running max of each side regardless, so a
# caller whose rollout never opens the window gets back the best it ever
# managed on each side (e.g. "1 1" — one pod of each, never both above one)
# instead of a bare "not observed" with no diagnostic value.
#
# Echoes "<observed:0|1> <old> <new>" — old/new are the overlap sample when
# observed=1, or the per-side running maxima (not necessarily simultaneous)
# when observed=0.
web_rollout_window_evaluate() {
  local log="$1" old new max_old=0 max_new=0 observed=0 obs_old=0 obs_new=0
  while read -r old new; do
    [ -n "$old" ] || continue
    [ "$old" -gt "$max_old" ] && max_old="$old"
    [ "$new" -gt "$max_new" ] && max_new="$new"
    if [ "$observed" -eq 0 ] && [ "$old" -gt 1 ] && [ "$new" -gt 1 ]; then
      observed=1
      obs_old="$old"
      obs_new="$new"
    fi
  done <"$log"
  if [ "$observed" -eq 1 ]; then
    echo "1 ${obs_old} ${obs_new}"
  else
    echo "0 ${max_old} ${max_new}"
  fi
}

# ---- install leg: a Helm-driven secret/config change rolls the tiers (#3405) --
# `helm template` can show that a checksum annotation moves. Only a live
# `helm upgrade` shows that `lookup` keeps it stable when nothing changed, and
# that every tier comes back Ready after a datastore password changes under it.
rollout_checksum_snapshot() {
  local obj
  for obj in $(kubectl get deployment,statefulset -l "app.kubernetes.io/instance=${RELEASE}" -o name | sort); do
    printf '%s %s\n' "$obj" "$(kubectl get "$obj" -o jsonpath='{.spec.template.metadata.annotations}')"
  done
}

# $1 = workload name suffix, $2 = annotation key, $3 = snapshot
# Prints nothing and returns 0 when the annotation is absent (the drill installs
# with no valkey.auth.password, so Valkey starts without one). A grep miss would
# otherwise end the script under `set -e` before the caller could say anything.
rollout_checksum_of() {
  local line
  line="$(grep -E -m 1 -- "[-]$1 " <<<"$3" || true)"
  grep -oE "\"checksum/$2\":\"[0-9a-f]+\"" <<<"$line" | cut -d'"' -f4 || true
}

check_secret_change_rolls() {
  local before noop after spec suffix key old new obj
  before="$(rollout_checksum_snapshot)"
  log "helm upgrade with identical values — must roll nothing (#3405)"
  helm upgrade "$RELEASE" "$CHART" --reuse-values --wait --timeout "$INSTALL_TIMEOUT"
  noop="$(rollout_checksum_snapshot)"
  [ "$before" = "$noop" ] \
    || fail "a helm upgrade with identical values changed a pod-template annotation, so every sync would restart pods (#3405): before=[$before] after=[$noop]"

  log "helm upgrade changing the Valkey password and the web nginx config — every affected tier must roll (#3405)"
  helm upgrade "$RELEASE" "$CHART" --reuse-values \
    --set "valkey.auth.password=drill$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')" \
    --set 'web.realIpFrom[0]=10.0.0.0/8' \
    --wait --timeout "$INSTALL_TIMEOUT"
  after="$(rollout_checksum_snapshot)"
  for spec in api:secret celery-worker:secret celery-beat:secret web:nginx-conf valkey-primary:password; do
    suffix="${spec%%:*}"
    key="${spec#*:}"
    old="$(rollout_checksum_of "$suffix" "$key" "$noop")"
    new="$(rollout_checksum_of "$suffix" "$key" "$after")"
    [ -n "$new" ] || fail "the ${suffix} pod template carries no checksum/${key} annotation after the upgrade (#3405)"
    [ "$new" != "$old" ] || fail "checksum/${key} on ${suffix} did not change, so it kept the old value (#3405)"
  done
  for obj in $(kubectl get deployment,statefulset -l "app.kubernetes.io/instance=${RELEASE}" -o name); do
    kubectl rollout status "$obj" --timeout "$INSTALL_TIMEOUT" \
      || fail "rollout of ${obj} did not complete after the secret change (#3405)"
  done
  helm test "$RELEASE" --timeout 3m \
    || fail "helm test failed after the secret change rolled the tiers (#3405)"
}

# ---- restart + contention evidence ------------------------------------------
# A rollout that times out with `context deadline exceeded` can leave every pod
# Running/Ready by the time dump_diagnostics runs, so the not-Ready loop below
# dumps nothing while the RESTART COUNTS (5 on web, 5 on kube-proxy, 4 on
# local-path-provisioner in one observed run) are the whole story. What that
# loop cannot answer is why a container restarted: OOMKilled (memory limit),
# a failed liveness probe (CPU throttling or a starved host), or the node itself
# stalling. This prints the discriminating fact for each, with no assumptions
# about which one it is.
dump_restart_and_contention_evidence() {
  echo "---- container state: restarts + last termination (all namespaces) ----" >&2
  # Reason=OOMKilled -> memory limit; Error/exit 137 with Reason=Error and
  # nothing OOM-shaped -> killed by the kubelet after a failed liveness probe;
  # Completed/exit 0 -> the container exited on its own.
  kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"/"}{.metadata.name}{"  uid="}{.metadata.uid}{"\n"}{range .status.containerStatuses[*]}{"    "}{.name}{"  ready="}{.ready}{"  restarts="}{.restartCount}{"  waiting="}{.state.waiting.reason}{"  last="}{.lastState.terminated.reason}{"  exit="}{.lastState.terminated.exitCode}{"  signal="}{.lastState.terminated.signal}{"  started="}{.lastState.terminated.startedAt}{"  finished="}{.lastState.terminated.finishedAt}{"\n"}{end}{end}' 2>&1 | sed "$INDENT_SED" >&2 || true

  echo "---- events, oldest to newest (probe failures, kills, OOM, back-off) ----" >&2
  kubectl get events -A --sort-by=.lastTimestamp 2>&1 | tail -n 150 | sed "$INDENT_SED" >&2 || true

  echo "---- previous logs of every container that restarted (Ready or not) ----" >&2
  kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.name}{" "}{range .status.containerStatuses[*]}{.name}{"="}{.restartCount}{","}{end}{"\n"}{end}' 2>/dev/null \
    | while read -r ns pod counts; do
        [ -n "$pod" ] || continue
        for kv in $(echo "${counts:-}" | tr ',' ' '); do
          c="${kv%%=*}"; n="${kv##*=}"
          [ "${n:-0}" -gt 0 ] 2>/dev/null || continue
          echo "---- previous logs ${ns}/${pod} [${c}] (restarts=${n}) ----" >&2
          kubectl logs -n "$ns" "$pod" -c "$c" --previous --tail=40 2>&1 | sed "$INDENT_SED" >&2 || true
        done
      done || true

  # The kind node is a container on the CI host and shares its kernel, so PSI
  # (/proc/pressure) here is the RUNNER's own CPU/memory/IO stall time: avg10 in
  # the tens of percent on `some` means processes were waiting for a CPU or for
  # memory, i.e. host contention rather than anything this chart asked for.
  echo "---- node host pressure (PSI + load + memory) ----" >&2
  docker exec "${CLUSTER}-control-plane" sh -c '
    echo "loadavg: $(cat /proc/loadavg)"
    for r in cpu memory io; do
      echo "psi $r: $(cat /proc/pressure/$r 2>&1 | tr "\n" " ")"
    done
    grep -E "^(MemTotal|MemAvailable|SwapTotal|SwapFree):" /proc/meminfo
  ' 2>&1 | sed "$INDENT_SED" >&2 || true

  # cgroup v2 only (kind on a modern host). A non-zero nr_throttled is a pod
  # that hit its CPU LIMIT and was paused for the rest of the period (slow
  # start, missed probes); oom_kill>0 / max>0 is a memory limit being hit. Only
  # non-zero rows print, so an empty section means "not throttled, not OOM".
  # The uid in each path matches the uid= printed above.
  echo "---- pod cgroups: CPU throttling + memory-limit hits (non-zero only) ----" >&2
  docker exec "${CLUSTER}-control-plane" sh -c '
    if [ ! -f /sys/fs/cgroup/cgroup.controllers ]; then echo "cgroup v2 not present; skipped"; exit 0; fi
    find /sys/fs/cgroup -path "*kubepods*" -name cpu.stat 2>/dev/null | while read -r f; do
      set -- $(awk "\$1==\"nr_periods\"{p=\$2} \$1==\"nr_throttled\"{n=\$2} \$1==\"throttled_usec\"{u=\$2} END{print p+0, n+0, u+0}" "$f")
      [ "$2" -gt 0 ] || continue
      echo "cpu periods=$1 throttled=$2 throttled_usec=$3 $(echo "${f#/sys/fs/cgroup/}" | sed "s#/cpu.stat##; s/_/-/g")"
    done
    find /sys/fs/cgroup -path "*kubepods*" -name memory.events 2>/dev/null | while read -r f; do
      set -- $(awk "\$1==\"max\"{m=\$2} \$1==\"oom_kill\"{o=\$2} END{print m+0, o+0}" "$f")
      [ "$1" -gt 0 ] || [ "$2" -gt 0 ] || continue
      echo "memory max_hits=$1 oom_kill=$2 $(echo "${f#/sys/fs/cgroup/}" | sed "s#/memory.events##; s/_/-/g")"
    done
  ' 2>&1 | sed "$INDENT_SED" >&2 || true
}

# ---- diagnostics on any failure -------------------------------------------
dump_diagnostics() {
  echo "======== DIAGNOSTICS (deploy did not reach a healthy state) ========" >&2
  kubectl get pods -A -o wide 2>&1 | sed "$INDENT_SED" >&2 || true
  # PVC/PV binding state and node capacity, neither previously captured
  # (#4027) — a pod stuck Pending gives no other signal to tell "PVC
  # unbindable on this StorageClass" apart from "node has insufficient
  # CPU/memory to schedule everything at once". Worth keeping for any future
  # PVC-related failure on any leg, not just the triage that added it.
  echo "---- PersistentVolumeClaims (all namespaces) ----" >&2
  kubectl get pvc -A -o wide 2>&1 | sed "$INDENT_SED" >&2 || true
  echo "---- PersistentVolumes ----" >&2
  kubectl get pv -o wide 2>&1 | sed "$INDENT_SED" >&2 || true
  echo "---- StorageClasses ----" >&2
  kubectl get storageclass 2>&1 | sed "$INDENT_SED" >&2 || true
  echo "---- node describe (capacity/allocatable/conditions) ----" >&2
  kubectl describe nodes 2>&1 | sed "$INDENT_SED" >&2 || true
  echo "---- not-Ready pods: describe + logs ----" >&2
  # Filter on the Ready CONDITION, not pod phase: a CrashLoopBackOff container and
  # an up-but-failing-readiness container both keep the pod in phase "Running", so
  # a phase-based filter skips exactly the pods that broke the rollout. `--wait`
  # times out on readiness, so readiness is the signal to dump.
  for p in $(kubectl get pods -o name 2>/dev/null); do
    ready="$(kubectl get "$p" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)"
    phase="$(kubectl get "$p" -o jsonpath='{.status.phase}' 2>/dev/null || true)"
    if [ "$phase" != "Succeeded" ] && [ "$ready" != "True" ]; then
      echo "---- describe $p ----" >&2
      kubectl describe "$p" 2>&1 | sed "$INDENT_SED" >&2 || true
      echo "---- logs $p (all containers, incl. init) ----" >&2
      kubectl logs "$p" --all-containers --prefix --tail=80 2>&1 | sed "$INDENT_SED" >&2 || true
      echo "---- previous logs $p (crash before restart, if any) ----" >&2
      kubectl logs "$p" --all-containers --prefix --previous --tail=80 2>&1 | sed "$INDENT_SED" >&2 || true
    fi
  done
  dump_restart_and_contention_evidence
  # The api pod stays Running-but-0/1 when /readyz returns 503; the access log
  # only shows the 503, not WHICH dependency failed. readyz reports a coarse
  # ok/fail per dependency (database/cache/migrations) in its body, so fetch it
  # in-container (curl is absent from the slim image; python's stdlib is not) to
  # name the exact failing dependency instead of re-guessing across CI cycles.
  api_pod="$(kubectl get pod -l app.kubernetes.io/component=api -o jsonpath="$JSONPATH_FIRST_NAME" 2>/dev/null || true)"
  if [ -n "$api_pod" ]; then
    echo "---- api /readyz body (per-dependency ok/fail) ----" >&2
    kubectl exec "$api_pod" -c api -- python -c 'import urllib.request as u
try:
    print(u.urlopen("http://127.0.0.1:8000/api/v1/readyz", timeout=5).read().decode())
except u.HTTPError as e:
    print("HTTP", e.code, e.read().decode())
except Exception as e:
    print("probe error:", e)' 2>&1 | sed "$INDENT_SED" >&2 || true
  fi
  # #3692: the worker readiness probe's own pass/fail was ALL two prior failures
  # left behind — no signal on whether the heartbeat file was genuinely stale
  # (heartbeat_sent not keeping up, pointing at host contention) or fresh despite
  # a reported failure (a different bug in the probe/exec path). Print the file's
  # actual age against wall clock so a recurrence answers that directly instead
  # of reopening the same investigation from zero.
  worker_pod="$(kubectl get pod -l app.kubernetes.io/component=celery-worker -o jsonpath="$JSONPATH_FIRST_NAME" 2>/dev/null || true)"
  if [ -n "$worker_pod" ]; then
    echo "---- worker heartbeat file age (#3692) ----" >&2
    kubectl exec "$worker_pod" -c celery-worker -- sh -c '
      f="${TRUEPPM_CELERY_WORKER_HEARTBEAT_FILE:-/tmp/trueppm-celery-worker-heartbeat}"
      now=$(date +%s)
      mt=$(stat -c %Y "$f" 2>&1) || { echo "stat failed: $mt"; exit 0; }
      echo "now=$now mtime=$mt age=$((now - mt))s"
    ' 2>&1 | sed "$INDENT_SED" >&2 || true
  fi
  # Walkthrough leg only (#4027): the managed-datastore stand-in lives in its
  # OWN namespace, which the loop above never sees (it only walks the current
  # context's namespace). A TLS misconfiguration on the managed Postgres is
  # exactly the kind of failure that needs its logs, not just "Ready: false".
  if uses_walkthrough_setup; then
    echo "---- managed-datastore namespace (${WALKTHROUGH_MANAGED_NAMESPACE}): pods ----" >&2
    kubectl get pods -n "$WALKTHROUGH_MANAGED_NAMESPACE" -o wide 2>&1 | sed "$INDENT_SED" >&2 || true
    for p in $(kubectl get pods -n "$WALKTHROUGH_MANAGED_NAMESPACE" -o name 2>/dev/null); do
      echo "---- describe ${WALKTHROUGH_MANAGED_NAMESPACE}/$p ----" >&2
      kubectl describe -n "$WALKTHROUGH_MANAGED_NAMESPACE" "$p" 2>&1 | sed "$INDENT_SED" >&2 || true
      echo "---- logs ${WALKTHROUGH_MANAGED_NAMESPACE}/$p (all containers, incl. init) ----" >&2
      kubectl logs -n "$WALKTHROUGH_MANAGED_NAMESPACE" "$p" --all-containers --prefix --tail=80 2>&1 | sed "$INDENT_SED" >&2 || true
    done
  fi
}

cleanup() { log "deleting kind cluster '$CLUSTER'"; kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true; }
on_exit() {
  local rc=$?
  [ "$rc" -ne 0 ] && dump_diagnostics
  cleanup
  exit "$rc"
}
trap on_exit EXIT

# Resolve the upgrade-FROM version before spinning up a cluster — a registry
# read is cheap, a kind cluster is not, and #3941's "nothing published yet"
# case exits 0 here rather than after paying for a cluster we would never use.
# demo-upgrade (#4340) shares this exactly: it is the same upgrade-FROM
# resolution, just with a values-demo.yaml overlay on each side — the
# previous chart's OWN copy pre-upgrade, HEAD's copy post-upgrade (#4365;
# see DEMO_ARGS/DEMO_SET_ARGS's own comment above for why those differ).
if [ "$DRILL_LEG" = "$LEG_UPGRADE" ] || [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
  resolve_previous_chart_version
  # #5336: which admin-password delivery the previous chart uses, from the chart
  # itself. The demo leg installs with the previous chart's own values-demo.yaml,
  # which does not touch admin.*, so default values render the same Secret.
  detect_prev_admin_delivery
fi

# ---- 1. cluster ------------------------------------------------------------
# apiServerAddress 0.0.0.0 + a pinned port + a `docker` cert SAN is the standard
# kind-in-dind recipe: the API server is published on the dind host and the
# kubeconfig (rewritten below) reaches it over the CI network as `docker:6443`
# with a valid TLS SAN.
. "$(dirname "${BASH_SOURCE[0]}")/lib/dockerhub-auth.sh"  # optional Docker Hub auth (#4202)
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
# Authenticated Docker Hub pulls for the node's containerd (#4202); no-op
# without DOCKERHUB_USERNAME/DOCKERHUB_TOKEN.
dockerhub_login
dockerhub_kind_containerd_patch >>/tmp/kind-config.yaml
# kind's own node-boot wait — it tails the node container's log for a systemd
# target, separate from the --wait 120s above, which gates node Readiness —
# has no knob to lengthen and can fail in under two seconds on a loaded runner
# (#3966: "could not find a log line that matches ... Multi-User System"), the
# same runner-contention class that made this drill bimodal under load
# (#3218). Retry it: delete whatever partially came up and try again. Held in
# sync with scripts/helm-netpol-drill.sh's identical retry.
CLUSTER_CREATE_ATTEMPTS="${CLUSTER_CREATE_ATTEMPTS:-3}"
CLUSTER_CREATE_RETRY_DELAY="${CLUSTER_CREATE_RETRY_DELAY:-5}"
attempt=1
while true; do
  if kind create cluster --name "$CLUSTER" --config /tmp/kind-config.yaml --wait 120s; then
    break
  fi
  if [ "$attempt" -ge "$CLUSTER_CREATE_ATTEMPTS" ]; then
    fail "kind create cluster failed after ${CLUSTER_CREATE_ATTEMPTS} attempts"
  fi
  log "kind create cluster failed (attempt ${attempt}/${CLUSTER_CREATE_ATTEMPTS}) — deleting and retrying in ${CLUSTER_CREATE_RETRY_DELAY}s"
  kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true
  sleep "$CLUSTER_CREATE_RETRY_DELAY"
  attempt=$((attempt + 1))
done

# Repoint kubeconfig at the dind-reachable host when running in CI (the generated
# server is https://0.0.0.0:6443, unroutable from the job container).
if [ "$APISERVER_HOST" != "127.0.0.1" ] && [ "$APISERVER_HOST" != "localhost" ]; then
  kubectl config set-cluster "kind-${CLUSTER}" --server="https://${APISERVER_HOST}:6443"
fi
kubectl cluster-info
kubectl wait --for=condition=Ready nodes --all --timeout=90s

# ---- 2. preload the (private) app images ----------------------------------
# kind nodes can't authenticate to the private registry; pull with the job's
# creds and side-load so pullPolicy=IfNotPresent finds them locally. Public
# subchart images (postgres/valkey) and curl pull normally.
if [ -n "${CI_REGISTRY_PASSWORD:-}" ]; then
  log "docker login ${REGISTRY}"
  echo "${CI_REGISTRY_PASSWORD}" | docker login -u "${CI_REGISTRY_USER}" --password-stdin "${REGISTRY}"
fi
for img in "$API_IMAGE" "$WEB_IMAGE"; do
  log "pull + load $img"
  docker pull "$img"
  kind load docker-image "$img" --name "$CLUSTER"
done

# ---- 2b. preload the PREVIOUS release's images (upgrade/demo-upgrade legs,
# #3941/#4340) ----------------------------------------------------------------
# The previous OCI chart's `image.tag` default is "" (resolves to
# v<appVersion>, its OWN appVersion baked in at that historical chart
# version) — so no --set image.tag override is needed on the install-previous
# step below, but the image itself still has to be pulled and side-loaded the
# same way the HEAD images just were, from the SAME registry these release
# tags were published to (packages/helm/values.yaml's image.repository
# default, registry.gitlab.com/trueppm/trueppm/*; the docker login above
# already covers it).
if [ "$DRILL_LEG" = "$LEG_UPGRADE" ] || [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
  PREV_API_IMAGE="${IMAGE_REPO}/api:v${PREV_CHART_VERSION}"
  PREV_WEB_IMAGE="${IMAGE_REPO}/web:v${PREV_CHART_VERSION}"
  # resolve_previous_chart_version only proves PREV_CHART_VERSION's CHART is
  # published to ghcr.io — it says nothing about whether the paired image on
  # THIS registry has landed. The chart-publish job and the api/web
  # image-publish jobs (built as -amd64/-arm64 legs, then merged into a
  # multi-arch manifest) are two unsynchronized jobs on the same tag
  # pipeline, with no `needs:` ordering between them, so the chart can go
  # live several minutes before its image does. A nightly schedule pipeline
  # landing on the exact commit `/release` is actively cutting can race that
  # gap and see "manifest unknown" on an image whose chart is already
  # visible (observed: chart tag visible while this job ran, the api image
  # manifest pushed ~7.5 minutes later, #4224). Retry the pull instead of
  # failing on the first miss — a missing manifest fails fast (no layers to
  # download) so retrying costs no meaningful bandwidth — but still fail
  # loudly once the budget is exhausted: a chart genuinely published with no
  # matching image is a real defect, not something to paper over forever.
  # 8 attempts * 60s = 7m per image, up to 14m worst case across both images —
  # comfortably covers the observed ~7.5m gap with margin, and still leaves
  # well over half of this job's 40m CI timeout for the rest of the drill.
  PREV_IMAGE_PULL_ATTEMPTS="${PREV_IMAGE_PULL_ATTEMPTS:-8}"
  PREV_IMAGE_PULL_RETRY_DELAY="${PREV_IMAGE_PULL_RETRY_DELAY:-60}"
  for img in "$PREV_API_IMAGE" "$PREV_WEB_IMAGE"; do
    attempt=1
    while true; do
      log "pull + load $img (previous release, upgrade FROM, attempt ${attempt}/${PREV_IMAGE_PULL_ATTEMPTS})"
      if docker pull "$img"; then
        break
      fi
      if [ "$attempt" -ge "$PREV_IMAGE_PULL_ATTEMPTS" ]; then
        fail "previous release image ${img} still not pullable after ${PREV_IMAGE_PULL_ATTEMPTS} attempts — chart ${PREV_CHART_VERSION} is published on ${CHART_GHCR_HOST} but its image never appeared on ${REGISTRY} (cross-registry publish race, #4224, or a real publish gap)"
      fi
      log "  not yet available — retrying in ${PREV_IMAGE_PULL_RETRY_DELAY}s"
      sleep "$PREV_IMAGE_PULL_RETRY_DELAY"
      attempt=$((attempt + 1))
    done
    kind load docker-image "$img" --name "$CLUSTER"
  done
fi

# ---- 3. the required operator secret ---------------------------------------
# Walkthrough leg (#4027) skips all of this: it creates its OWN namespace and
# Secret in setup_walkthrough_datastores(), reproducing deployment.md's
# commands verbatim rather than this generic derived-ALLOWED_HOSTS shape,
# which the doc's walkthrough never shows an operator running.
if uses_walkthrough_setup; then
  setup_walkthrough_datastores
  [ "$DRILL_LEG" != "$LEG_RESTRICTED" ] || setup_restricted_namespace
else
# The three secrets settings.prod refuses to boot without (#566/#1002) plus the
# local-storage opt-in (#775). The bundled-postgres DB escape hatch
# (TRUEPPM_ALLOW_UNENCRYPTED_DB) is auto-injected by the chart because
# postgresql.enabled && networkPolicy.enabled (chart defaults), so it is NOT set
# here — proving that default path boots.
secret_key="$(head -c 50 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-60)"
integration_key="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_')"
# ALLOWED_HOSTS is a CONCRETE list, never '*' (#3183). A wildcard makes this
# drill prove the chart boots under a configuration configuration.md marks
# :::danger and no operator should run — and it hid a real install blocker: the
# api probes had no Host header, so kubelet sent `Host: <podIP>:8000`, Django
# answered 400 DisallowedHost from get_host() before any view, and a documented
# single-host ALLOWED_HOSTS left every pod NotReady behind a 503. Listing the
# exact names traffic actually arrives under is what makes that class fail here.
#
# Both names are derived from the render rather than typed, so a change to the
# chart's default ingress host or fullname template cannot silently desync them:
#   - the probe Host header the chart resolves (default: ingress.hosts[0].host)
#   - the api Service DNS name, which is the Host `helm test` curls
probe_host="$(helm template "$RELEASE" "$CHART" --set image.tag="$RELEASE_IMAGE_TAG" \
  --show-only templates/api/deployment.yaml \
  | awk '/httpHeaders:/{h=1} h && /value:/{gsub(/"/,"",$2); print $2; exit}')"
api_svc="$(helm template "$RELEASE" "$CHART" --set image.tag="$RELEASE_IMAGE_TAG" \
  --show-only templates/api/service.yaml \
  | awk '/^  name:/{print $2; exit}')"
[ -n "$probe_host" ] || fail "could not resolve the probe Host header from the render (#3183)"
[ -n "$api_svc" ] || fail "could not resolve the api Service name from the render"
allowed_hosts="${probe_host},${api_svc},localhost,127.0.0.1"
# The demo leg's render has no Ingress (ingress.enabled=false, #4018's
# NetworkPolicy-guard comment above explains why), so the demo-probe reaches
# the deployment through the web Service's own in-cluster DNS name rather than
# an ingress host. templates/web/configmap.yaml's demo server block forwards
# that unchanged (`proxy_set_header Host $host;`) to Django on every
# /api/v1/share/... call, so without it here every one of those calls fails
# get_host()'s check with 400 DisallowedHost before section 10's allowlist
# matrix ever sees a real response — the two "public projection" checks and
# both throttle-property checks depend on it. demo-upgrade (#4340) needs the
# identical entry on both the pre-upgrade (previous chart) and post-upgrade
# (HEAD chart) installs — this Secret is created once, before either.
if [ "$DRILL_LEG" = "demo" ] || [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
  allowed_hosts="${allowed_hosts},${demo_web_svc}.default.svc.cluster.local"
fi
log "ALLOWED_HOSTS=${allowed_hosts}"

log "creating trueppm-env secret"
kubectl create secret generic trueppm-env \
  --from-literal=SECRET_KEY="$secret_key" \
  --from-literal=ALLOWED_HOSTS="$allowed_hosts" \
  --from-literal=INTEGRATION_ENCRYPTION_KEY="$integration_key" \
  --from-literal=TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true
fi

# ---- 4. install + wait for full rollout ------------------------------------
# The image is the current commit's code (ci:build-deploy-images, #2284), so the
# chart's migration-aware /api/v1/readyz readiness probe and the `helm test`
# readyz leg both resolve — no version-skew overrides. The full chart (secret,
# migrate->bootstrap init sequence, uvicorn, postgres, valkey, celery, Services)
# boots and readiness gates on the real deep /readyz check the deploy ships with.
# Each branch below states its own persistence.media / replicaCount choice —
# they are no longer identical (#4353).
if [ "$DRILL_LEG" = "$LEG_UPGRADE" ]; then
  # ---- 4a. install the PREVIOUS released chart from the public OCI registry
  # No CELERY_PROBE_OVERRIDES here on purpose: this chart version already
  # shipped, which means it already passed its OWN release drill (this same
  # script, `install` leg) against its OWN probe defaults — reapplying the
  # HEAD chart's tuning to a possibly-different probe schema would prove
  # nothing about the version actually being installed. No --set image.tag
  # either: this chart version's own default ("" -> v<appVersion>) already
  # resolves to the image just pulled and loaded above.
  #
  # replicaCount=2 (#4353): this leg's whole reason to exist is "migration
  # ordering + the migrate_locked advisory lock ... under values-prod.yaml's
  # replicaCount: 2" (see 4b below) — but neither this install nor the
  # upgrade that follows ever loaded values-prod.yaml or set replicaCount at
  # all, so every run before #4353 actually exercised the chart's plain
  # single-replica default. persistence.media is dropped (enabled=false)
  # rather than switched to ReadWriteMany: trueppm.mediaVolume (_helpers.tpl)
  # refuses a ReadWriteOnce claim above one replica, kind's local-path
  # provisioner cannot satisfy ReadWriteMany at all (see
  # setup_walkthrough_datastores' static-PV comment above for exactly why),
  # and provisioning a real RWX class (NFS, hostpath-CSI) just for this leg
  # would add cluster infrastructure this drill does not otherwise need. The
  # demo leg already answers "how does a multi-replica install keep
  # readOnlyRootFilesystem pods writable without the media PVC" —
  # env.TRUEPPM_MEDIA_ROOT=/tmp, pointed at the emptyDir every pod already
  # mounts (values-demo.yaml's own SECRETS comment) — so this leg reuses that
  # same answer instead of inventing a second one.
  log "helm install ${RELEASE} FROM PREVIOUS RELEASED CHART ${PREV_CHART_VERSION} (oci://${CHART_GHCR_HOST}/${CHART_OCI_REPO}), replicaCount=2 (#4353)"
  helm install "$RELEASE" "oci://${CHART_GHCR_HOST}/${CHART_OCI_REPO}" --version "$PREV_CHART_VERSION" \
    --set replicaCount=2 \
    --set persistence.media.enabled=false \
    --set 'env.TRUEPPM_MEDIA_ROOT=/tmp' \
    --set "$ENVFROM_SECRET_SET" \
    --wait --timeout "$INSTALL_TIMEOUT"
  log "previous release ${PREV_CHART_VERSION} rolled out at replicaCount=2 — now helm upgrade -> HEAD chart"
  kubectl get pods -o wide

  # ---- 4a-cont. admin password, checked against THIS pod before it is gone -
  # For a pre-#4043 previous chart (PREV_ADMIN_DELIVERY=file) this is the only
  # point in the upgrade leg where the check can pass: see
  # check_admin_password's header comment. A post-#4043 previous chart
  # (PREV_ADMIN_DELIVERY=secret, #5336) is read from its Secret and the value is
  # captured for the post-upgrade comparison in section 6. `--wait` above already gates on
  # both pods being Ready, which means their init containers (including
  # create_admin) already ran to completion; for `file`, check_admin_password loops every
  # api pod and asserts exactly one holder (#4226), so replicaCount=2 here
  # needs no extra handling.
  check_prev_admin_password

  # ---- 4b. upgrade THE SAME RELEASE to the HEAD chart/images ---------------
  # This is the leg #3941 exists for: migration ordering + the migrate_locked
  # advisory lock under replicaCount=2 (#4353 — see 4a above for why this is
  # now actually true instead of only claimed), bundled-datastore password
  # regeneration on upgrade (templates/secret.yaml's lookup-returns-empty
  # path), post-upgrade hook re-runs (the demo-seed Job re-fires), and
  # PVC/StatefulSet field immutability on the postgresql/valkey subcharts —
  # none of which a from-empty `helm install` can ever exercise. Same release
  # name, same namespace, same secret: a real operator upgrade never
  # recreates either.
  upgrade_args=(
    --set image.tag="$RELEASE_IMAGE_TAG"
    --set replicaCount=2
    --set persistence.media.enabled=false
    --set 'env.TRUEPPM_MEDIA_ROOT=/tmp'
    --set "$ENVFROM_SECRET_SET"
    "${CELERY_PROBE_OVERRIDES[@]}"
  )
  # The NetworkPolicy transition guard (#4000) must refuse the upgrade that
  # first introduces the api/web ingress policies while the selector is an
  # unconfirmed default. It only runs when the previous release did NOT already
  # render trueppm-api-ingress, so the refusal is asserted only in that case.
  # Once the previous release is itself a post-#4000 chart, the lookup finds the
  # policy and this branch is skipped. The refusal happens at render time, so
  # nothing is applied to the release.
  if ! kubectl get networkpolicy "${RELEASE}-api-ingress" >/dev/null 2>&1; then
    log "expect: upgrade introducing the app-tier ingress policies on the default selector is REFUSED (#4000)"
    if guard_out="$(helm upgrade "$RELEASE" "$CHART" "${upgrade_args[@]}" 2>&1)"; then
      fail "helm upgrade introduced the app-tier ingress NetworkPolicies on an unconfirmed default selector without refusing (#4000)"
    fi
    grep -q 'networkPolicy.ingressControllerConfirmed=true' <<<"$guard_out" \
      || fail "helm upgrade failed, but not with the NetworkPolicy transition guard (#4000): $guard_out"
    upgrade_args+=(--set networkPolicy.ingressControllerConfirmed=true)
  fi
  log "helm upgrade ${RELEASE} -> HEAD chart (image tag ${RELEASE_IMAGE_TAG})"
  helm upgrade "$RELEASE" "$CHART" "${upgrade_args[@]}" --wait --timeout "$INSTALL_TIMEOUT"
  log "upgrade rollout complete"
  # The guard fires once. With the policy now present, the lookup finds it and
  # a later upgrade on the same default selector, without the confirmation,
  # must render. A server-side dry run performs the real lookup and applies
  # nothing.
  helm upgrade "$RELEASE" "$CHART" --dry-run=server \
    --set image.tag="$RELEASE_IMAGE_TAG" \
    --set replicaCount=2 \
    --set persistence.media.enabled=false \
    --set 'env.TRUEPPM_MEDIA_ROOT=/tmp' \
    --set "$ENVFROM_SECRET_SET" \
    "${CELERY_PROBE_OVERRIDES[@]}" >/dev/null \
    || fail "a second upgrade still tripped the NetworkPolicy transition guard after the policy exists; it must fire only once (#4000)"
elif [ "$DRILL_LEG" = "$LEG_WALKTHROUGH" ]; then
  # ---- 4w. install exactly as deployment.md's "Install:" step shows (#4027) -
  # `-f "$CHART/values-prod.yaml" -f "$WALKTHROUGH_VALUES_FILE"` is the same
  # two-file layering the doc's own `helm install ... -f values-prod.yaml -f
  # my-values.yaml` command uses; scripts/check-helm-walkthrough-drift.py
  # asserts the flag shape stays aligned with that fenced block. Everything
  # past that point is CI-environment plumbing a real operator would not need
  # (image tag, celery probe timing, and the ingress host — see below), added
  # as --set overrides rather than folded into $WALKTHROUGH_VALUES_FILE so
  # that file can stay byte-identical to the documented my-values.yaml.
  #
  # ingress.hosts[0].host: values-prod.yaml turns the Ingress on but ships its
  # host EMPTY (a documented REQUIRED placeholder — see that file's own
  # comment); deployment.md's own text says to set it in my-values.yaml
  # ("values-prod.yaml also enables the Ingress and leaves its host ... empty
  # ... Set them in my-values.yaml too"). Left unset, `trueppm.probeHostHeader`
  # resolves to that empty string, and `{{- with ... }}` treats an empty
  # string as falsy (Go templates), so NO Host header renders on the api
  # probes at all — kubelet then sends `Host: <podIP>:8000`, which is in no
  # ALLOWED_HOSTS list, and every pod sits NotReady forever (#3183's exact
  # mechanism). trueppm.example.com is already the first ALLOWED_HOSTS entry
  # created above, matching this. No real Ingress controller runs on this kind
  # cluster — kubelet reaches the probe by pod IP regardless of DNS, so this
  # value never needs to resolve.
  #
  # CELERY_PROBE_OVERRIDES are the same runner-contention accommodation the
  # other three legs already need (#3218/#3346/#3692) — see that array's own
  # header comment. The chart's OWN probe defaults are unchanged; this is a
  # drill-only relaxation for shared CI runners, stated here and in
  # deployment.md's "Verifying a deploy" section rather than left implicit.
  log "helm install ${RELEASE} --namespace ${WALKTHROUGH_NAMESPACE} -f values-prod.yaml -f my-values.yaml (documented walkthrough, #4027)"
  helm install "$RELEASE" "$CHART" --namespace "$WALKTHROUGH_NAMESPACE" \
    -f "${CHART}/values-prod.yaml" -f "$WALKTHROUGH_VALUES_FILE" \
    --set image.tag="$RELEASE_IMAGE_TAG" \
    --set 'ingress.hosts[0].host=trueppm.example.com' \
    "${CELERY_PROBE_OVERRIDES[@]}" \
    --wait --timeout "$INSTALL_TIMEOUT"
  log "walkthrough rollout complete"
elif [ "$DRILL_LEG" = "$LEG_RESTRICTED" ]; then
  # ---- 4r. openshift.md's install line: values-prod, then openshift-values,
  # then my-values; the SCC stand-in comes last so nothing above can undo it.
  log "helm install ${RELEASE} with the documented OpenShift values (#3733)"
  helm install "$RELEASE" "$CHART" --namespace "$WALKTHROUGH_NAMESPACE" \
    -f "${CHART}/values-prod.yaml" -f /tmp/openshift-values.yaml -f "$WALKTHROUGH_VALUES_FILE" \
    -f /tmp/openshift-scc-standin.yaml \
    --set image.tag="$RELEASE_IMAGE_TAG" \
    --set 'ingress.hosts[0].host=trueppm.example.com' \
    "${CELERY_PROBE_OVERRIDES[@]}" \
    --wait --timeout "$INSTALL_TIMEOUT"
  log "restricted rollout complete"
elif [ "$DRILL_LEG" = "demo" ]; then
  # ---- 4c. install the HEAD chart with values-demo.yaml layered on (#4018) -
  # No persistence.media here, unlike the other two branches: values-demo.yaml
  # deliberately does NOT enable it (its own SECRETS comment) — the demo-seed
  # Job's template does not mount that claim, so enabling the PVC would fix the
  # api pod's writability and leave the seed hook failing on a read-only root
  # filesystem. TRUEPPM_MEDIA_ROOT=/tmp (also in values-demo.yaml) is what
  # makes every pod's boot guard pass instead, using the emptyDir every pod
  # already mounts. DEMO_ARGS (baseUrl, both share tokens, the NetworkPolicy
  # confirmation) was assembled above, before section 1, since it needs no
  # live cluster.
  log "helm install ${RELEASE} with values-demo.yaml (image tag ${RELEASE_IMAGE_TAG})"
  helm install "$RELEASE" "$CHART" \
    "${DEMO_ARGS[@]}" \
    --set image.tag="$RELEASE_IMAGE_TAG" \
    "${CELERY_PROBE_OVERRIDES[@]}" \
    --wait --timeout "$INSTALL_TIMEOUT"
  log "demo rollout complete"
elif [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
  # ---- 4d. install the PREVIOUS released chart WITH THAT RELEASE'S OWN
  # values-demo.yaml (#4340, #4365) -----------------------------------------
  # Same previous-version resolution as the `upgrade` leg's 4a (resolved
  # above, before section 1 even creates a cluster) and the same
  # no-CELERY_PROBE_OVERRIDES rule 4a documents: a previously published
  # chart already passed its OWN release drill against its OWN probe
  # defaults — reapplying HEAD's tuning to a possibly-different probe schema
  # would prove nothing about the version actually being installed. No
  # persistence.media either, for the same reason 4c's demo install skips
  # it: values-demo.yaml deliberately leaves it off and points MEDIA_ROOT at
  # the emptyDir every pod already mounts instead.
  #
  # #4365: this install must NOT use DEMO_ARGS (HEAD's -f plus the --set
  # overrides) — only the --set overrides (DEMO_SET_ARGS). HEAD's
  # values-demo.yaml can set a key the previous release's
  # values.schema.json has never declared (#4348's top-level `replicas`,
  # caught live on main by b27be031: `additional property replicas is not
  # allowed`), so layering it onto the OLD chart models an upgrade no real
  # operator performs. The previous release's OWN values-demo.yaml is the
  # file that chart actually ships with, so pull it from the same published
  # artifact being installed rather than trust a second, independent
  # resolution of "the previous version" to agree with PREV_CHART_VERSION.
  # `helm pull --untar` (not a bare OCI manifest fetch) is what makes the
  # chart's files reachable at all in this job image — there is no git here
  # (the docker:27 before_script installs only bash/curl/kind/kubectl/helm),
  # and a shallow GIT_DEPTH clone would not reach an old release tag's
  # commit regardless. Nothing in .helmignore (there is none) excludes
  # values-demo.yaml from the packaged chart, so every published version
  # since #4018 carries its own copy to pull.
  PREV_CHART_DIR="$(mktemp -d)"
  log "pulling previous chart ${PREV_CHART_VERSION} to extract its OWN values-demo.yaml (#4365)"
  helm pull "oci://${CHART_GHCR_HOST}/${CHART_OCI_REPO}" --version "$PREV_CHART_VERSION" \
    --untar --untardir "$PREV_CHART_DIR" \
    || fail "could not pull previous chart ${PREV_CHART_VERSION} to read its values-demo.yaml"
  PREV_VALUES_DEMO="${PREV_CHART_DIR}/trueppm/values-demo.yaml"
  [ -f "$PREV_VALUES_DEMO" ] \
    || fail "previous chart ${PREV_CHART_VERSION} has no values-demo.yaml at ${PREV_VALUES_DEMO} — predates #4018, or the chart's internal layout changed"
  #
  # This assumes the previous published version already ships demo.enabled
  # (#4018, shipped well before 0.4.0-beta.7). If a future squash or an
  # unusually early "previous" version ever predates #4018, the fail above
  # catches it loudly instead of silently stopping being a demo install.
  #
  # #4378: this leg's entire reason to exist (#4340, #4353) is observing an
  # old-build/new-build web rollout OVERLAP — and values-demo.yaml on EITHER
  # side now pins the web tier to 1 replica (#4348, correct for the real
  # demo: nginx serving a static bundle gets nothing from extra pods, and a
  # single pod keeps the public demo's own upgrade-blip window well under a
  # second). A single pod can never overlap with another pod, so left at
  # that pin this leg exercises a scale-down-to-1-with-an-image-change, not
  # the N-old/N-new rolling update #4353 built the mid-rollout probe to
  # watch. Both installs below override it to DEMO_WEB_ROLLOUT_REPLICAS,
  # independent of whatever either chart version's own overlay says —
  # exactly like the `upgrade` leg's own --set replicaCount=2 overrides a
  # few hundred lines up, which exist for the identical reason on the OTHER
  # tiers.
  #
  # 3, not 2 or 4: Kubernetes' default RollingUpdate rounds maxSurge UP and
  # maxUnavailable DOWN from 25% of the Deployment's replica count. At 3
  # that is maxSurge=1, maxUnavailable=0 — maxUnavailable=0 is what forces a
  # STRICT one-pod-at-a-time cadence (never more than one pod in flight),
  # which makes the controller provably pass through an old=2/new=2-Ready
  # plateau on the way from old=3/new=0 to old=0/new=3 (verified by hand
  # against the documented algorithm while fixing #4378 — the controller
  # must scale new up to 2 and wait for both replicas Ready before minAvail=3
  # lets it drop old below 2). The both-Ready part of that plateau is NOT a
  # full pod startup long (#4427): new=2 spends its startup with one pod
  # still unready, and the controller deletes an old pod as soon as the
  # second new pod turns Ready. What keeps old=2 Ready after that is the
  # deleted pod passing its readiness probe through the web tier's preStop
  # sleep (lifecycle.web.preStopSleepSeconds, 5s), so the window is about
  # that long and the sampler has to poll well inside it. At 2, maxUnavailable rounds down to 0 too, but
  # maxSurge is only 1 pod total above a base of 2 — the single-pod cadence
  # it forces never lands on a sample where BOTH sides are above 1 at once
  # (verified the same way: the only reachable states are old=2/new=1 and
  # old=1/new=2). At 4, maxUnavailable rounds to exactly 1 instead of 0,
  # which lets the controller scale old down by MORE than one pod in a
  # single step whenever slack allows (avail-minAvailable can reach 2, not
  # just 1) — an overlap still occurs (old can still land on 2 while new is
  # at 3), but the one-pod cadence that guarantees 3's old=2/new=2 step no
  # longer holds, so 4 can skip the step where both sides sit at 2+ with
  # one deleted old pod still draining — bounded only by controller sync
  # latency. That makes 4 a LESS reliable target for a ~1s-
  # cadence poll than 3, not a safer margin above it. 3 is therefore the
  # smallest replica count whose rounding FORCES (not just permits) a
  # plateau wide enough for this leg's poll interval to reliably sample.
  DEMO_WEB_ROLLOUT_REPLICAS="${DEMO_WEB_ROLLOUT_REPLICAS:-3}"
  web_replicas_set_arg "${PREV_CHART_DIR}/trueppm/values.schema.json" "$DEMO_WEB_ROLLOUT_REPLICAS"
  log "pinning the PRE-upgrade (chart ${PREV_CHART_VERSION}) web tier to ${DEMO_WEB_ROLLOUT_REPLICAS} replicas via ${PREV_WEB_REPLICAS_SET_ARGS[1]} (#4378)"
  log "helm install ${RELEASE} FROM PREVIOUS RELEASED CHART ${PREV_CHART_VERSION} WITH ITS OWN values-demo.yaml (oci://${CHART_GHCR_HOST}/${CHART_OCI_REPO}), web tier forced to ${DEMO_WEB_ROLLOUT_REPLICAS} replicas (#4378)"
  helm install "$RELEASE" "oci://${CHART_GHCR_HOST}/${CHART_OCI_REPO}" --version "$PREV_CHART_VERSION" \
    -f "$PREV_VALUES_DEMO" \
    "${DEMO_SET_ARGS[@]}" \
    "${PREV_WEB_REPLICAS_SET_ARGS[@]}" \
    --wait --timeout "$INSTALL_TIMEOUT"
  log "previous release ${PREV_CHART_VERSION} (demo mode) rolled out — asserting the install-time demo-seed hook before upgrading"
  wait_for_demo_seed_hook "the install-time hook on previous chart ${PREV_CHART_VERSION} (#4340)"
  check_prev_admin_password
  # #4346 opted this leg's PRE-upgrade check out of the manifest pass
  # (manifest_check=0) and the missing-/assets/ 404 probe
  # (SERVED_ASSETS_MISSING_PROBE=0), because PREV_CHART_VERSION then resolved
  # to beta.6 or the withdrawn beta.7, both of which predate #4341 (the
  # asset-manifest.json pass and the missing-path probe it added) and so had
  # neither to check. #4347 removes that opt-out: PREV_CHART_VERSION now
  # always resolves to the highest published chart at or below HEAD, which
  # ships #4341, so this leg runs the full check — same as the post-upgrade
  # check below.
  check_served_assets "$demo_web_svc" default "demo-upgrade PRE-upgrade (chart ${PREV_CHART_VERSION})" "/share/schedule/${DEMO_SCHEDULE_TOKEN}"
  PRIOR_WEB_ASSETS_DIR="$(mktemp -d)"
  capture_prior_web_assets "$demo_web_svc" "$PRIOR_WEB_ASSETS_DIR"
  kubectl get pods -o wide

  # ---- 4e. upgrade THE SAME RELEASE to the HEAD chart, NOW with HEAD's own
  # values-demo.yaml (DEMO_ARGS, not DEMO_SET_ARGS — the real upgrade lands
  # on HEAD's file, #4365) — the leg #3941 named and nothing has drilled
  # since (#4339 shipped in 0.4.0-beta.7 while this gap was open). No
  # NetworkPolicy-transition-guard dance like 4b's: DEMO_SET_ARGS already
  # carried networkPolicy.ingressControllerConfirmed=true on the install
  # above (via the previous chart's own values file + DEMO_SET_ARGS, 4d)
  # and DEMO_ARGS carries it again here (see DEMO_ARGS/DEMO_SET_ARGS' own
  # comment above), so the #4000 guard never has anything to refuse here —
  # that transition is the plain `upgrade` leg's job to prove, not this
  # one's.
  #
  # #4353: closes the two gaps #4340 left open even after adding this leg.
  # (1) `--wait` on this upgrade meant the post-upgrade demo-seed hook only
  # ever ran AFTER the rollout had already finished — Helm always blocks
  # helm upgrade on hook completion regardless of --wait (see
  # wait_for_demo_seed_hook's own comment); --wait is what ADDITIONALLY
  # blocks on the Deployments themselves becoming Ready. Dropping it here
  # means the hook now fires while the rollout is still in flight, the same
  # ordering a real operator's plain `helm upgrade` gets. (2)
  # check_served_assets below only ever ran once before this upgrade and
  # once after it, never DURING it — the only window a mixed-build nginx
  # fallback (#4338's actual failure mode) is observable at all. Closed by
  # polling scripts/check-served-assets.sh, with SERVED_ASSETS_ROUNDS
  # driving fresh connections so kube-proxy's own per-connection balancing
  # samples different backend pods, from an IN-CLUSTER pod against the web
  # Service's ClusterIP DNS name — never `kubectl port-forward`, which
  # tunnels straight into ONE pod's network namespace and so cannot see
  # mixed serving no matter how many rounds it runs (check_served_assets'
  # own header comment explains why port-forward is used for the
  # before/after checks instead: it needs no NetworkPolicy-admitted
  # placement, which is exactly the property that makes it useless here).
  #
  # ingress-nginx is section 8's namespace below (created there, for every
  # leg, as the placement every NetworkPolicy-admitted probe pod in this
  # script uses) — this leg needs a pod in it now, before section 8 ever
  # runs, so create it here too. Both creates are idempotent (#4353) so
  # whichever leg/section runs first wins and the other is a no-op.
  kubectl get namespace ingress-nginx > /dev/null 2>&1 || kubectl create namespace ingress-nginx
  log "starting an in-cluster probe pod for the mid-rollout served-asset check (ingress-nginx namespace, admitted by the web NetworkPolicy — same placement as admin-probe/demo-probe below, #4353)"
  kubectl run rollout-asset-probe -n ingress-nginx \
    --image="$API_IMAGE" --image-pull-policy=IfNotPresent --restart=Never \
    --command -- sleep 3600
  kubectl wait --for=condition=Ready pod/rollout-asset-probe -n ingress-nginx --timeout=60s \
    || fail "rollout-asset-probe pod never became Ready (#4353)"

  # #4346 reported this probe rather than failing on it, because
  # resolve_previous_chart_version() then resolved to beta.6 or the withdrawn
  # beta.7, both of which predate #4341 (ADR-1249's prior-release asset
  # carryover) and so were KNOWN to serve skewed/missing assets mid-rollout
  # against themselves — an accepted, already-tracked condition, not a HEAD
  # regression this probe should fail main for.
  #
  # #4347 flips the default to strict: PREV_CHART_VERSION now always resolves
  # to the highest published chart at or below HEAD, which ships all three
  # preconditions a failing round needs to mean a real HEAD regression —
  # #4341 (the clean /assets/ 404), #4408 (public/boot-guard.js: an unhashed
  # root file, so a pod from a release without it answers the new index.html's
  # request for it with the SPA fallback, 200 text/html, which rollout mode
  # rightly still fails), and #4410 (SERVED_ASSETS_ROLLOUT=1 below, which is
  # what makes a strict run passable at all — see next paragraph). The knob
  # itself stays: a future withdrawn release predating one of these would need
  # ROLLOUT_ASSET_PROBE_STRICT=0 again until a chart shipping all three is
  # published, exactly as beta.7 did here.
  #
  # SERVED_ASSETS_ROLLOUT=1 (#4410) is what makes a strict run passable at
  # all: a round that got the new index.html and asked an old pod for one of
  # its hashed files gets a real 404, which is inherent to any multi-pod
  # rollout and which the client recovers from (#4408). The probe reports
  # those as SKEW instead of failing the round, and still fails on the SPA
  # fallback, a prior-release file not served, or a wrong type. The strict
  # post-rollout check further down is what catches a file genuinely missing
  # from the new build, which rollout mode cannot tell apart from skew.
  ROLLOUT_ASSET_PROBE_STRICT="${ROLLOUT_ASSET_PROBE_STRICT:-1}"

  rollout_probe_dir="$(mktemp -d)"
  rollout_probe_log="$rollout_probe_dir/log"
  rollout_probe_stop="$rollout_probe_dir/stop"
  # #4378: a second, independent log — one "<old_ready> <new_ready>"
  # web-pod-count line per sample, written by its OWN loop below and fed to
  # web_rollout_window_evaluate once the rollout finishes. Kept separate
  # from rollout_probe_log (the served-asset probe's own output) rather than
  # interleaved into it, so the pure line-oriented parser never has to tell
  # the two kinds of line apart.
  rollout_window_log="$rollout_probe_dir/window"
  : > "$rollout_probe_log"
  : > "$rollout_window_log"
  probe_url="${DEMO_BASE_URL}/share/schedule/${DEMO_SCHEDULE_TOKEN}"
  (
    while [ ! -e "$rollout_probe_stop" ]; do
      # `|| rc=$?` (not a bare command) so one failing round reports and the
      # loop keeps polling instead of `set -e` killing this background
      # subshell on the very first text/html round it is here to catch.
      rc=0
      # #4346 set SERVED_ASSETS_MANIFEST=0 here, mirroring this leg's own
      # PRE-upgrade check: some rounds land on the still-rolling-out
      # PREV_CHART_VERSION pod, which (pre-#4341) had no asset-manifest.json
      # at all — a known, already-reported gap, not the text/html
      # SPA-fallback skew this probe exists to catch. #4347 drops that
      # override: PREV_CHART_VERSION now always ships #4341, so every round
      # has a manifest to find and the default (on) is correct.
      kubectl exec -i rollout-asset-probe -n ingress-nginx -- \
        env SERVED_ASSETS_ROUNDS=1 SERVED_ASSETS_ROLLOUT=1 sh -s "$probe_url" \
        < scripts/check-served-assets.sh >> "$rollout_probe_log" 2>&1 || rc=$?
      [ "$rc" -eq 0 ] || echo "#4353 ROUND FAILED rc=${rc} at $(date -u +%H:%M:%S)" >> "$rollout_probe_log"
      sleep 1
    done
  ) &
  rollout_probe_pid=$!
  # #4378 / #4427: the web-pod window sampler runs in its OWN loop, not as a
  # tail step of the served-asset round above. A round is a full
  # check-served-assets.sh pass over every asset (manifest pass included
  # since #4347), several seconds each, so sharing that loop sampled pod
  # counts roughly every 9s. The old=2/new=2-Ready overlap is far shorter
  # than a pod's startup: it opens when the second new pod turns Ready and
  # closes once the old pod the controller then deletes stops reporting
  # Ready, which is about the web tier's preStopSleepSeconds (5s by default)
  # because the container keeps passing its readiness probe while preStop
  # sleeps. A 9s cadence stepped straight from "2 1" to "1 2" over it. One
  # `kubectl get` plus `sleep 1` samples every ~1-1.5s, inside that window.
  (
    while [ ! -e "$rollout_probe_stop" ]; do
      # Counts the web Deployment's OWN pods directly rather than going
      # through the Service — the whole point is how many of EACH generation
      # are Ready at once, which a load-balanced response can never reveal.
      # `|| true` on the whole pipeline (not just kubectl): under `set -e
      # -o pipefail` a transient kubectl error (API server hiccup, or no
      # pods yet matched) would make the PIPELINE's exit status nonzero and
      # kill this background subshell's while loop outright. A skipped
      # sample costs one data point; the next one picks the rollout back up.
      kubectl get pods -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=web" \
          -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.containers[0].image}{" "}{.status.containerStatuses[0].ready}{"\n"}{end}' 2>/dev/null \
        | web_rollout_window_parse "$PREV_WEB_IMAGE" "$WEB_IMAGE" >> "$rollout_window_log" || true
      sleep 1
    done
  ) &
  rollout_window_pid=$!
  log "mid-rollout probe loops started — served-asset rounds against ${probe_url} via rollout-asset-probe (pid ${rollout_probe_pid}), and an independent ~1s sampler of web-pod Ready counts by image (old=${PREV_WEB_IMAGE}, new=${WEB_IMAGE}) (pid ${rollout_window_pid}, #4378/#4427)"

  log "helm upgrade ${RELEASE} -> HEAD chart WITH HEAD's own values-demo.yaml (image tag ${RELEASE_IMAGE_TAG}), web tier forced to ${DEMO_WEB_ROLLOUT_REPLICAS} replicas (#4378), WITHOUT --wait (#4353) — the rollout and the mid-rollout probes above now genuinely overlap; helm still blocks here on the post-upgrade demo-seed hook (always synchronous — see wait_for_demo_seed_hook), exactly as a real operator's own upgrade would"
  helm upgrade "$RELEASE" "$CHART" \
    "${DEMO_ARGS[@]}" \
    --set image.tag="$RELEASE_IMAGE_TAG" \
    --set replicas.web="$DEMO_WEB_ROLLOUT_REPLICAS" \
    "${CELERY_PROBE_OVERRIDES[@]}" \
    --timeout "$INSTALL_TIMEOUT"
  log "helm upgrade returned (post-upgrade hook complete) — waiting for every Deployment of this release to finish rolling out, which is what --wait would otherwise have blocked on above"
  for dep in $(kubectl get deployment -l "app.kubernetes.io/instance=${RELEASE}" -o name); do
    kubectl rollout status "$dep" --timeout="$INSTALL_TIMEOUT" \
      || fail "rollout of ${dep} did not complete after the demo-upgrade leg's no-wait helm upgrade (#4353)"
  done
  log "demo-upgrade rollout complete — post-upgrade demo-seed hook re-fire already waited on by helm upgrade itself (asserted again, explicitly, in section 10 below)"

  : > "$rollout_probe_stop"
  wait "$rollout_probe_pid" 2>/dev/null || true
  wait "$rollout_window_pid" 2>/dev/null || true
  rollout_probe_failures="$(grep -c '^#4353 ROUND FAILED' "$rollout_probe_log" || true)"
  rollout_probe_skew="$(grep -c '^check-served-assets: SKEW ' "$rollout_probe_log" || true)"
  log "mid-rollout served-asset probe: ${rollout_probe_skew:-0} forward-skew 404(s) tolerated (#4410)"
  if [ "${rollout_probe_failures:-0}" -gt 0 ]; then
    if [ "$ROLLOUT_ASSET_PROBE_STRICT" = "1" ]; then
      fail "mid-rollout served-asset probe caught ${rollout_probe_failures} failing round(s) during the demo-upgrade rollout (#4353). Probe log:
$(cat "$rollout_probe_log")"
    else
      log "WARNING (reported, not fatal — ROLLOUT_ASSET_PROBE_STRICT=0 override): mid-rollout served-asset probe caught ${rollout_probe_failures} failing round(s) during the demo-upgrade rollout. Strict is now the default (#4347) because PREV_CHART_VERSION (${PREV_CHART_VERSION}) ships #4341/#4408/#4410; this branch only runs when something has explicitly set ROLLOUT_ASSET_PROBE_STRICT=0, e.g. to probe a future withdrawn release predating one of them. Probe log:
$(cat "$rollout_probe_log")"
    fi
  else
    log "mid-rollout served-asset probe: 0 failing rounds (#4353)"
  fi

  # #4378: the assertion this whole leg exists for. A green run above proves
  # the drill reached a fully-upgraded release; it says nothing about
  # whether a BROWSER sitting on the old build mid-rollout could ever have
  # been served by an old pod while a new pod was ALSO already up — the
  # specific multi-pod skew window a chunk-reload or nginx-404 regression
  # (#4341/#4350) only misbehaves inside. web_rollout_window_evaluate's three fields:
  # observed (0/1), and either the overlapping (old,new) Ready pair when
  # observed=1 or each side's running max (not necessarily simultaneous)
  # when observed=0.
  read -r window_observed window_old window_new < <(web_rollout_window_evaluate "$rollout_window_log")
  if [ "${window_observed:-0}" = "1" ]; then
    log "mid-rollout web-pod window OBSERVED (#4378): ${window_old} old + ${window_new} new web pod(s) Ready at the same time (web tier pinned to ${DEMO_WEB_ROLLOUT_REPLICAS} replicas)"
  else
    fail "mid-rollout web-pod window NEVER observed (#4378) — old and new web pods never both reported >1 Ready at the same sample (best seen: ${window_old} old / ${window_new} new, not necessarily simultaneous). web tier was pinned to ${DEMO_WEB_ROLLOUT_REPLICAS} replicas; this leg exists specifically to prove a multi-pod old+new skew window was exercised, not just a scale-down-with-an-image-change. Window log:
$(cat "$rollout_window_log")"
  fi
  rm -rf "$rollout_probe_dir"
else
  # ---- 4. install + wait for full rollout ----------------------------------
  # The image is the current commit's code (ci:build-deploy-images, #2284), so the
  # chart's migration-aware /api/v1/readyz readiness probe and the `helm test`
  # readyz leg both resolve — no version-skew overrides. The full chart (secret,
  # migrate->bootstrap init sequence, uvicorn, postgres, valkey, celery, Services)
  # boots and readiness gates on the real deep /readyz check the deploy ships with.
  # persistence.media is enabled deliberately (#3184): the chart's pods run with
  # readOnlyRootFilesystem, so a local-attachment-storage install has nowhere to
  # write without this claim and the boot guard now refuses to start rather than
  # accept uploads it would lose. ReadWriteOnce is correct on this single-node kind
  # cluster — the guard only rejects RWO above one replica, where it would mean an
  # upload accepted by one pod 404s from another.
  log "helm install ${RELEASE} (image tag ${RELEASE_IMAGE_TAG})"
  helm install "$RELEASE" "$CHART" \
    --set image.tag="$RELEASE_IMAGE_TAG" \
    --set persistence.media.enabled=true \
    --set persistence.media.accessMode=ReadWriteOnce \
    --set "$ENVFROM_SECRET_SET" \
    "${CELERY_PROBE_OVERRIDES[@]}" \
    --wait --timeout "$INSTALL_TIMEOUT"
  log "rollout complete"
fi
kubectl get pods -o wide

# ---- 5. helm test: api booted end to end (readyz reachable) ----------------
log "helm test ${RELEASE}"
helm test "$RELEASE" --timeout 3m

# ---- 6. admin password retrievable from its Secret (#4043) -----------------
# HEAD-chart installs read it from the admin bootstrap Secret. Upgrade and
# demo-upgrade legs already checked the previous chart's delivery (4a-cont. / 4d,
# above, per PREV_ADMIN_DELIVERY, #5336); after the upgrade they assert instead:
#   file   (pre-#4043 previous chart): the HEAD chart minted no bootstrap Secret
#          for an install that already has its superuser;
#   secret (post-#4043 previous chart): that Secret survived with its value.
if uses_walkthrough_setup; then
  # deployment.md's documented `kubectl get secret` (#4043) — see
  # check_admin_password_documented's own comment.
  check_admin_password_documented
elif [ "$DRILL_LEG" != "$LEG_UPGRADE" ] && [ "$DRILL_LEG" != "$LEG_DEMO_UPGRADE" ]; then
  check_admin_password_secret
else
  check_prev_admin_after_upgrade
fi

# ---- 6b. beat: pinned singleton, Running, and it STAYS up (#4027) ----------
check_beat_health

# ---- 7. negative probe: boot guard fails closed without SECRET_KEY ----------
# settings.prod reads SECRET_KEY (import-time, no default) BEFORE it ever touches
# DATABASE_URL/REDIS_URL, so the pod fails on the missing key without a database
# in reach — no connection strings needed here. It must exit non-zero rather than
# start with an insecure default.
log "negative probe: api image without SECRET_KEY must refuse to start"
# `integration_key` is set by the generic (non-walkthrough) branch above
# (section 3) for its own Secret, and the walkthrough leg never sets it —
# it builds its own INTEGRATION_ENCRYPTION_KEY inline inside
# setup_walkthrough_datastores() instead, scoped to that function's own
# `kubectl create secret` call, not this variable. This probe needs no
# leg's real key: INTEGRATION_ENCRYPTION_KEY only has to be present and
# valid-looking so the pod fails on the missing SECRET_KEY specifically,
# not on this one — so generate a fresh throwaway value unconditionally
# here rather than depend on a variable only some legs set.
integration_key="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_')"
# ALLOWED_HOSTS='*' is deliberate here, and only here: this throwaway pod must
# fail on SECRET_KEY alone, so host validation is taken out of the picture. It
# never serves a request (#3183).
#
# TRUEPPM_ALLOW_WILDCARD_HOSTS keeps that true. Since #3515 the wildcard has its
# own boot guard, and it sits ABOVE the SECRET_KEY read in settings/prod.py — so
# without the acknowledgment this probe refuses on the wildcard instead and the
# grep below, which is the whole assertion, stops seeing that refusal. Widening
# that grep to accept any refusal is the wrong fix: it would let the probe pass
# on a guard it was not written to test.
#
# SECRET_KEY is left unset, so settings.prod's own `env("SECRET_KEY")` read
# (before the guard's weak-key check even runs) raises django-environ's
# ImproperlyConfigured with a fixed, distinguishing message — "Set the
# SECRET_KEY environment variable" — never emitted by any other guard (#3521).
# A bare "SECRET_KEY" substring match would also pass on, e.g., the JWT signing
# key guard's message ("JWT signing inherits SECRET_KEY when ..."), which
# mentions SECRET_KEY without being the guard under test — so a future reorder
# that moved a different guard above this one could still read as green.
kubectl run secret-guard-probe \
  --image="$API_IMAGE" --image-pull-policy=IfNotPresent --restart=Never \
  --env=DJANGO_SETTINGS_MODULE=trueppm_api.settings.prod \
  --env=ALLOWED_HOSTS='*' \
  --env=TRUEPPM_ALLOW_WILDCARD_HOSTS=true \
  --env=INTEGRATION_ENCRYPTION_KEY="$integration_key" \
  --env=TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true \
  ${PROBE_POD_ARGS[@]+"${PROBE_POD_ARGS[@]}"} \
  --command -- python manage.py migrate --noinput
# The pod runs to completion (Never restart); wait for a terminal phase.
kubectl wait --for=jsonpath='{.status.phase}'=Failed pod/secret-guard-probe --timeout=90s \
  || fail "secret-guard probe did not FAIL — the boot guard may not be fail-closed"
probe_log="$(kubectl logs secret-guard-probe 2>&1 || true)"
grep -qi "Set the SECRET_KEY environment variable" <<<"$probe_log" \
  || fail "probe failed but not on the missing-SECRET_KEY refusal; log tail: $(echo "$probe_log" | tail -3)"
log "negative probe GREEN — deploy without SECRET_KEY refuses to start"

# ---- 8. Django admin is NOT reachable through the web tier (#2569) ----------
# The static half of this lives in helm-structure-check.sh; this is the runtime
# proof. Driven with urllib because it needs no extra dependency.
#
# The probe must originate from a pod the #3850 web-ingress NetworkPolicy
# actually admits — as of KIND_VERSION 0.24.0 (pinned above), kindnetd DOES
# enforce basic NetworkPolicy (confirmed empirically; kindnetd gained this in
# kind >=0.20, contrary to the older assumption recorded in
# templates/networkpolicy.yaml and scripts/helm-netpol-drill.sh, both corrected
# alongside this). The api pod is NOT in that admit list — the chart's own
# topology only has web calling OUT to api, never the reverse — so a request
# from api now gets dropped before nginx ever sees it, which reads as a
# connection timeout rather than the nginx-level 403 this probe exists to
# prove. Run it instead from a throwaway pod placed in a namespace matching
# networkPolicy.ingressControllerSelector's default (an `ingress-nginx`
# namespace, matched via the label every namespace has carried since
# Kubernetes 1.21) — the chart default this drill installs under, and
# unmodified here. That pod is treated exactly like real ingress-controller
# traffic: admitted by the NetworkPolicy, then still subject to nginx's own
# `web.adminAccess.allowCIDRs` check, which is what #2569 actually guards.
log "probing /admin/ through the web tier — must be denied"
# Resolve the Service by LABEL, never by string-building the release name:
# `trueppm.fullname` collapses when the release name already contains the chart
# name, so "<release>-trueppm-web" is wrong for the default release `trueppm`
# (the Service is just `trueppm-web`) and right for others. The label selector is
# correct for every release name.
web_svc="$(kubectl get svc -l app.kubernetes.io/component=web -o jsonpath="$JSONPATH_FIRST_NAME")"
[ -n "$web_svc" ] || fail "no web Service found (component=web)"
web_ns="$(kubectl get svc -l app.kubernetes.io/component=web -o jsonpath='{.items[0].metadata.namespace}')"
# Idempotent (#4353): the demo-upgrade leg's mid-rollout asset probe now
# creates this same namespace earlier, before this section ever runs, so it
# may already exist by the time execution reaches here.
kubectl get namespace ingress-nginx > /dev/null 2>&1 || kubectl create namespace ingress-nginx
# URLError (DNS/connection) is caught separately from HTTPError so a
# connectivity failure reports as a distinct sentinel rather than an unhandled
# traceback that `set -e` would turn into an opaque red with no message.
# Run to completion, then read the log. Not `kubectl run --attach`: a probe that
# exits before the attach connects returns no output at all, which read here as
# "Django admin is published".
kubectl run admin-probe -n ingress-nginx \
  --image="$API_IMAGE" --image-pull-policy=IfNotPresent --restart=Never \
  --command -- python -c "
import urllib.request, urllib.error
url = 'http://${web_svc}.${web_ns}.svc.cluster.local/admin/'
try:
    print(urllib.request.urlopen(url, timeout=15).status)
except urllib.error.HTTPError as e:
    print(e.code)
except Exception as e:
    print('UNREACHABLE:%s' % e)
"
# A pod that never succeeds leaves no status code, so the check below fails on
# whatever the log says.
kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/admin-probe -n ingress-nginx --timeout=90s || true
admin_code="$(kubectl logs admin-probe -n ingress-nginx 2>&1 | tr -d '[:space:]' || true)"
# The demo leg's web tier is a completely different nginx server block
# (templates/web/configmap.yaml's `else if .Values.demo.enabled` branch, #2440):
# it has no web.adminAccess allow/deny logic at all — every /admin/ location is a
# flat `return 404;` — so a demo install correctly answers 404 here, not 403.
# Section 10 below asserts that same 404 again as part of the wider allowlist
# matrix; this earlier check still runs unconditionally for every leg because it
# is proving something narrower and unrelated to the allowlist (#2569 held even
# before demo mode existed). demo-upgrade (#4340) ends on the SAME HEAD
# chart + values-demo.yaml combination as the plain demo leg, so it gets the
# same expectation here.
if [ "$DRILL_LEG" = "demo" ] || [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
  expected_admin_code="404"
else
  expected_admin_code="403"
fi
[ "$admin_code" = "$expected_admin_code" ] \
  || fail "/admin/ through the web tier (svc/${web_svc}) returned '${admin_code}', expected ${expected_admin_code} — a default install is publishing Django admin (#2569)"
log "admin denied at the web tier (HTTP ${expected_admin_code}) — deny-by-default holds at runtime"

# ---- 9. celery worker: concurrency pinned, Ready, and it STAYS up (#2571) ---
# `helm install --wait` above already gates on the worker becoming Ready — and
# unlike before #3346, that Ready now comes from the heartbeat-file readiness
# probe rather than a probe this drill has to disable, so it is real evidence.
# What `--wait` cannot see is an OOMKill loop that starts once the prefork
# children are all spawned, so also assert the flag is really on the running
# container and that the pod has not restarted.
worker_pod="$(kubectl get pod -l app.kubernetes.io/component=celery-worker -o jsonpath="$JSONPATH_FIRST_NAME")"
[ -n "$worker_pod" ] || fail "no celery-worker pod found"
worker_cmd="$(kubectl get pod "$worker_pod" -o jsonpath='{.spec.containers[0].command}')"
grep -qE -- '--concurrency=[0-9]+' <<<"$worker_cmd" \
  || fail "running celery-worker has no --concurrency; command was: $worker_cmd"
# Builds the restart-failure message, discriminating the ACTUAL cause instead
# of defaulting every nonzero restart count to #2571. That was ONE cause of a
# celery-worker restart, not the only possible one, and the chart has carried
# its fix (pinned --concurrency, asserted above) since #2571 closed. kubectl
# already reports WHY the last restart happened — the same two fields
# dump_restart_and_contention_evidence prints for every container below — so
# read them here too rather than guessing (#4342: a kubelet-killed-on-a-
# failed-probe restart under host contention was reported as "likely OOMKill
# (#2571)" with the job's own memory.events dump showing zero OOM kills on
# the node). Pure function of its three args — no kubectl call — so it can be
# unit-tested without a cluster.
celery_worker_restart_message() {
  local restarts="$1" last_reason="$2" last_exit="$3"
  if [ "$last_reason" = "OOMKilled" ]; then
    echo "celery-worker restarted ${restarts}x since rollout — OOMKilled (exit=${last_exit:-<unknown>}) — the unpinned prefork pool regression (#2571)"
  else
    echo "celery-worker restarted ${restarts}x since rollout — reason=${last_reason:-<unknown>} exit=${last_exit:-<unknown>}, NOT OOMKilled (no memory.events oom_kill, see diagnostics below) — likely a failed probe or host contention, not #2571 (whose fix, a pinned --concurrency, was just asserted above)"
  fi
}
restarts="$(kubectl get pod "$worker_pod" -o jsonpath='{.status.containerStatuses[0].restartCount}')"
if [ "${restarts:-0}" -ne 0 ]; then
  last_reason="$(kubectl get pod "$worker_pod" -o jsonpath='{.status.containerStatuses[0].lastState.terminated.reason}' 2>/dev/null || true)"
  last_exit="$(kubectl get pod "$worker_pod" -o jsonpath='{.status.containerStatuses[0].lastState.terminated.exitCode}' 2>/dev/null || true)"
  fail "$(celery_worker_restart_message "$restarts" "$last_reason" "$last_exit")"
fi
worker_ready_condition="$(kubectl get pod "$worker_pod" -o jsonpath='{.status.containerStatuses[0].ready}')"
[ "$worker_ready_condition" = "true" ] \
  || fail "celery-worker pod is not Ready (${worker_ready_condition:-<empty>}) despite helm install --wait succeeding — inconsistent chart/cluster state"
log "celery worker pinned, Ready, and stable (0 restarts): $worker_cmd"

# Startup broker race, measured on EVERY run (#3722). Every recorded ping
# failure below began with the worker booting into refused broker connections
# before valkey was up, but the worker log used to be printed only on failure,
# so no green run could say whether the race had happened at all. The worker
# now waits for the broker before it starts (trueppm_api.core.worker_broker_wait),
# which should leave consumer refusals at 0 every run. If a ping failure recurs
# with 0 refusals, the startup-race explanation is wrong.
worker_log="$(kubectl logs "$worker_pod" -c celery-worker 2>&1 || true)"
broker_waits="$(printf '%s\n' "$worker_log" | grep -c 'worker_broker_wait: broker not reachable yet' || true)"
consumer_refusals="$(printf '%s\n' "$worker_log" | grep -c 'consumer: Cannot connect to' || true)"
log "worker startup: ${broker_waits} pre-start broker wait(s), ${consumer_refusals} consumer connect refusal(s) (#3722)"

# An INDEPENDENT, retry-able functional proof that the worker actually SERVES,
# not merely that Kubernetes reports it Ready (#3236, #3346). Before #3346 this
# was diagnostic-only because the chart's own readiness probe had to be
# disabled to get a green install at all (see CELERY_PROBE_OVERRIDES) — a
# ping failure here could not be distinguished from that known #3218/#3236
# defect. Now that readiness is a load-independent heartbeat-file check with
# nothing left to explain a false failure, this is FATAL: a worker this drill
# has already proven Ready with 0 restarts that still cannot answer a
# control-plane ping, driven by `kubectl exec` completely outside the probe
# path, is exactly the "Ready but not serving" failure mode #2279's acceptance
# criterion calls out, and it must fail loudly rather than read as green.
log "checking whether the celery worker answers a control-plane ping (fatal — #3236, #3346)"
ping_ok=""
ping_out=""
for attempt in $(seq 1 "$WORKER_PING_ATTEMPTS"); do
  if ping_out="$(kubectl exec "$worker_pod" -c celery-worker -- \
      celery -A trueppm_api.celery inspect ping \
      --destination "celery@${worker_pod}" --timeout "$WORKER_PING_TIMEOUT" 2>&1)"; then
    ping_ok=1
    log "celery worker answered inspect ping on attempt ${attempt}/${WORKER_PING_ATTEMPTS}"
    break
  fi
  log "  ping attempt ${attempt}/${WORKER_PING_ATTEMPTS} got no reply — retrying in ${WORKER_PING_RETRY_DELAY}s"
  sleep "$WORKER_PING_RETRY_DELAY"
done
if [ -z "$ping_ok" ]; then
  echo "  ---- celery-worker log (broker connect / reconnect is the thing to look at) ----" >&2
  kubectl logs "$worker_pod" -c celery-worker --tail=40 2>&1 | sed 's/^/    /' >&2 || true

  # #3236's local repro (Docker + a from-scratch kind cluster, 2026-09-10/11)
  # refuted the pidbox-reconnect hypothesis in every configuration tried, so a
  # recurrence here needs evidence the local repro could not produce rather than
  # another blind reproduction attempt. Three targeted captures, each aimed at one
  # question the celery CLI's own timeout message cannot answer on its own.
  echo "  ---- ping from a SEPARATE pod, outside the worker's own cgroup (#3236) ----" >&2
  # The failing ping above runs `kubectl exec` INTO the worker container, so it pays
  # the same Django+Celery import cost, in the worker's OWN cpu cgroup, that the
  # MainProcess needs free to answer it — a confound #3236's repro could only push
  # to ~0.1 CPU before the ping degraded from "slow" to "absent" some other way. The
  # api pod shares the image, the celery app, and REDIS_URL, but a different cgroup:
  # a ping that succeeds from here while the in-container one above failed points at
  # the prober's own contention, not a dead control plane.
  kubectl exec "$api_pod" -c api -- \
    celery -A trueppm_api.celery inspect ping \
    --destination "celery@${worker_pod}" --timeout "$WORKER_PING_TIMEOUT" 2>&1 \
    | sed "$INDENT_SED" >&2 || true

  echo "  ---- broker pidbox binding registration (#3236) ----" >&2
  # An earlier version of this capture globbed `PUBSUB CHANNELS celery*` and
  # `KEYS celery*` — verified against the pinned celery 5.6.3 / kombu 5.6.2 /
  # redis-py 7.4.1 versions this chart ships that BOTH are always empty, on a
  # fully healthy worker as much as a wedged one: kombu's redis transport
  # never surfaces pidbox traffic over native Pub/Sub here (PUBSUB CHANNELS
  # stayed empty even polled through a live successful ping), and the real
  # binding key is `_kombu.binding.celery.pidbox` — underscore-prefixed, so
  # `celery*` can never match it. That made the capture dead weight: three
  # lines that print nothing regardless of which failure mode this is.
  #
  # `_kombu.binding.celery.pidbox` is a Redis SET, one member per bound
  # control queue, named `<nodename>.celery.pidbox` — durable for the life of
  # the binding (unaffected by the reply queue's ~10s expiry, which is why
  # the old `KEYS *reply*` line was also normally empty by the time a drill
  # reaches this point). Its member for THIS worker uses the same
  # `celery@<pod>` nodename the ping above already destinations against.
  # Absence is unambiguous: the worker's control queue was never declared —
  # the "pidbox consumer is gone" half of the distinction this issue wants.
  # Presence does not prove the consumer is still being served (the binding
  # is not cleaned up on an unclean death), so it narrows rather than
  # resolves the other half — combine with the cgroup capture below.
  kubectl exec "$api_pod" -c api -- env "TRUEPPM_DRILL_WORKER_NODE=celery@${worker_pod}" python -c '
import os
import redis

# kombu stores each SET member as "routing_key<SEP>pattern<SEP>queue" (SEP is
# the transports own field separator, kombu.transport.redis.Channel.sep) —
# not the bare queue name. Splitting it out and comparing only the last field
# is what makes this an exact match instead of a coincidental False.
SEP = "\x06\x16"
r = redis.from_url(os.environ["REDIS_URL"])
target = os.environ["TRUEPPM_DRILL_WORKER_NODE"] + ".celery.pidbox"
queues = sorted(m.decode().split(SEP)[-1] for m in r.smembers("_kombu.binding.celery.pidbox"))
print("this worker bound:", target in queues)
print("all bound pidbox queues:", queues)
' 2>&1 | sed "$INDENT_SED" >&2 || true

  echo "  ---- worker container cgroup CPU throttling (#3236) ----" >&2
  # Turns "the runner was busy" from a story into a number. #3236's repro showed
  # starvation degrades the ping to slow, never absent, down to 0.1 CPU — so a real
  # recurrence with near-zero nr_throttled here rules starvation back out rather
  # than reopening it as the default explanation.
  kubectl exec "$worker_pod" -c celery-worker -- sh -c '
    for f in /sys/fs/cgroup/cpu.stat /sys/fs/cgroup/cpu/cpu.stat; do
      if [ -r "$f" ]; then echo "$f:"; cat "$f"; exit 0; fi
    done
    echo "no readable cgroup cpu.stat at either the v2 or v1 path"
  ' 2>&1 | sed "$INDENT_SED" >&2 || true

  echo "  ---- worker thread stacks via celery's SIGUSR1 handler (#3722) ----" >&2
  # Every capture above says THAT the worker stopped; none says WHERE. Celery
  # installs a SIGUSR1 "cry" handler in the worker MainProcess that writes every
  # thread's stack to stderr (celery.apps.worker.install_cry_handler). The chart
  # runs `celery` as PID 1, since the api image has no init wrapper, and exec runs
  # as the same user, so no py-spy and no ptrace capability are needed. An empty
  # capture is itself an answer: the main thread never got back to the
  # interpreter to run a Python signal handler, so it is blocked inside a C call.
  kubectl exec "$worker_pod" -c celery-worker -- sh -c 'kill -USR1 1' 2>&1 | sed "$INDENT_SED" >&2 || true
  sleep 3
  kubectl logs "$worker_pod" -c celery-worker --since=10s 2>&1 | sed "$INDENT_SED" >&2 || true

  fail "celery-worker is Ready with ${restarts:-0} restarts but never answered 'inspect ping' after ${WORKER_PING_ATTEMPTS} attempts of ${WORKER_PING_TIMEOUT}s — Ready does not mean serving (#3236). Startup: ${broker_waits} broker wait(s), ${consumer_refusals} consumer refusal(s) — 0 refusals falsifies #3722's startup-race explanation. Last ping output: ${ping_out:-<none>}"
fi

# ---- 10. demo allowlist matrix + per-visitor throttle property (#4018) -----
# Everything above this point is generic chart health, shared with the other
# legs. This is the runtime surface that ONLY exists under demo.enabled — an
# allowlist rendered correctly by helm:template still says nothing about
# what nginx actually returns for a given path, and #4017 (a single shared
# throttle bucket for the whole internet) is proof: it rendered clean, passed
# kubeconform, and passed every static grep.
#
# demo-upgrade (#4340) runs this exact section too, after its upgrade — the
# demo_seed_job this resolves to is the one the post-upgrade hook re-fired
# (hook-delete-policy: before-hook-creation deleted the pre-upgrade one first,
# see wait_for_demo_seed_hook's own comment), and the allowlist/throttle
# matrix below is asserted against the POST-upgrade release, closing the
# #3941 gap that let #4339 ship untested.
if [ "$DRILL_LEG" = "demo" ] || [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
  if [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
    hook_stage_label="the POST-UPGRADE re-fire (#3941, #4340) — the gap that let #4339 ship untested"
  else
    hook_stage_label="the post-install hook"
  fi
  log "waiting for the demo-seed hook (${hook_stage_label}) to complete"
  wait_for_demo_seed_hook "$hook_stage_label"

  if [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
    # ADR-1249: HEAD must still serve every asset the PRE-upgrade release
    # named (captured in 4d), or a tab opened before this upgrade blanks on
    # its next lazy route. REQUIRED: a capture with nothing in it is a fail.
    SERVED_ASSETS_PRIOR_DIR="$PRIOR_WEB_ASSETS_DIR" SERVED_ASSETS_PRIOR_REQUIRED=1 \
      check_served_assets "$demo_web_svc" default "demo allowlist — ${hook_stage_label}, plus the pre-upgrade chart ${PREV_CHART_VERSION}'s assets (ADR-1249)" "/share/schedule/${DEMO_SCHEDULE_TOKEN}"
  else
    check_served_assets "$demo_web_svc" default "demo allowlist — ${hook_stage_label}" "/share/schedule/${DEMO_SCHEDULE_TOKEN}"
  fi

  log "starting an in-cluster probe pod for the demo allowlist matrix (ingress-nginx namespace, admitted by the web-ingress NetworkPolicy — same placement as the admin-probe above)"
  kubectl run demo-probe -n ingress-nginx \
    --image="$API_IMAGE" --image-pull-policy=IfNotPresent --restart=Never \
    --command -- sleep 3600
  kubectl wait --for=condition=Ready pod/demo-probe -n ingress-nginx --timeout=60s \
    || fail "demo-probe pod never became Ready"

  log "asserting the demo allowlist matrix and the #4017 per-visitor throttle property"
  if ! kubectl exec -i demo-probe -n ingress-nginx -- env \
      WEB_HOST="${demo_web_svc}.default.svc.cluster.local" \
      SCHEDULE_TOKEN="$DEMO_SCHEDULE_TOKEN" \
      BOARD_TOKEN="$DEMO_BOARD_TOKEN" \
      python -u - <<'PYEOF'
import os
import sys
import urllib.error
import urllib.request

host = os.environ["WEB_HOST"]
schedule_token = os.environ["SCHEDULE_TOKEN"]
board_token = os.environ["BOARD_TOKEN"]

failures = []


def req(method, path, xff=None):
    url = "http://%s%s" % (host, path)
    r = urllib.request.Request(url, method=method)
    if xff:
        r.add_header("X-Forwarded-For", xff)
    try:
        resp = urllib.request.urlopen(r, timeout=15)
        return resp.status, resp.headers.get("Content-Type", ""), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Content-Type", ""), e.read()
    except Exception as e:
        return None, "UNREACHABLE:%s" % e, b""


def check(label, method, path, expect_status, expect_ct_contains=None, xff=None):
    status, ct, body = req(method, path, xff=xff)
    ok = status == expect_status and (
        expect_ct_contains is None or expect_ct_contains in (ct or "")
    )
    print("%s: %s -> %s %s" % ("OK" if ok else "FAIL", label, status, ct))
    if not ok:
        want = "status=%s" % expect_status
        if expect_ct_contains:
            want += " content-type~%r" % expect_ct_contains
        failures.append(
            "%s: got status=%s content-type=%r, expected %s" % (label, status, ct, want)
        )
    return ok


# --- allowlist matrix -------------------------------------------------------
check("GET / (redirects to the schedule share link)", "GET", "/", 200, "text/html")
check(
    "GET /share/schedule/<token> (SPA route)",
    "GET",
    "/share/schedule/%s" % schedule_token,
    200,
    "text/html",
)
check(
    "GET /share/board/<token> (SPA route)",
    "GET",
    "/share/board/%s" % board_token,
    200,
    "text/html",
)
projection_ok = check(
    "GET /api/v1/share/schedule/<token>/ (public projection)",
    "GET",
    "/api/v1/share/schedule/%s/" % schedule_token,
    200,
    "application/json",
)
check(
    "GET /api/v1/share/board/<token>/ (public projection)",
    "GET",
    "/api/v1/share/board/%s/" % board_token,
    200,
    "application/json",
)

for path in (
    "/admin/",
    "/admin/login/",
    "/api/v1/projects/",
    "/api/v1/auth/token/",
    "/api/v1/users/me/",
    "/ws/",
    "/api/schema/",
):
    check("GET %s (must be absent from the demo)" % path, "GET", path, 404)

for method in ("POST", "PUT", "DELETE"):
    status, ct, body = req(method, "/api/v1/share/schedule/%s/" % schedule_token)
    ok = status == 403 and b"demo_read_only" in body
    print(
        "%s: %s /api/v1/share/schedule/<token>/ -> %s %r"
        % ("OK" if ok else "FAIL", method, status, body[:200])
    )
    if not ok:
        failures.append(
            "%s write to a share projection: got status=%s body=%r, expected 403 demo_read_only"
            % (method, status, body[:200])
        )

# nginx resolves both literal ".." and percent-encoded "%2e%2e" (and merges
# "//") before location matching, so every one of these lands under /api/
# (or, for the last one, /admin/) and must still 404 rather than reach a
# route the plain path would never have matched.
for path in (
    "/api/v1/share/../admin/",
    "/api/v1/share/%2e%2e/admin/",
    "//admin/",
    "/api/v1/share/../../../admin/",
):
    check("traversal GET %s" % path, "GET", path, 404)

# nginx location matching is case-sensitive; none of these match /api/ or
# /admin/, so they fall through to the SPA — never proxied to Django.
for path in ("/API/v1/projects/", "/Admin/", "/ADMIN/"):
    check(
        "case-variant GET %s (falls to the SPA, never proxied)" % path,
        "GET",
        path,
        200,
        "text/html",
    )

# --- per-visitor throttle property (#4017) ----------------------------------
# share_access defaults to 60/min. Burn visitor A's whole bucket, then prove
# visitor B — a DIFFERENT X-Forwarded-For value — gets an untouched one.
# NUM_PROXIES=2 (values-demo.yaml) is what makes DRF key on the FIRST
# X-Forwarded-For entry (the client's own claim) rather than the web tier's
# own appended peer address — the exact regression #4017 found: at
# NUM_PROXIES=1 every visitor collapses into one shared bucket.
#
# Gated on the plain projection GET above having actually reached the
# throttle (status 200): a precondition failure upstream (a host-validation
# 400, a 5xx, anything that never reaches DRF's throttle check) makes every
# request in the loop below fail identically, and an identical failure reads
# exactly like "the bucket is shared" even though the bucket was never
# consulted. Without this gate, that precondition failure prints as
# "#4017 regression" — the label a reader trusts least to be wrong.
if not projection_ok:
    failures.append(
        "throttle: skipped — the plain GET /api/v1/share/schedule/<token>/ check "
        "above did not return 200, so no request in this section ever reached "
        "share_access's throttle in the first place (see that check's own failure "
        "for the real cause; this is a precondition failure, not a #4017 regression)"
    )
else:
    XFF_A = "203.0.113.10"
    XFF_B = "203.0.113.20"
    saw_429 = False
    last_status = None
    for _ in range(61):
        last_status, _, _ = req(
            "GET", "/api/v1/share/schedule/%s/" % schedule_token, xff=XFF_A
        )
        if last_status == 429:
            saw_429 = True
            break
    if saw_429:
        print("OK: visitor A (%s) throttled to 429 within 61 requests" % XFF_A)
    else:
        failures.append(
            "throttle: visitor A (%s) never saw a 429 within 61 requests (last status %s) "
            "— share_access is not enforcing a per-visitor limit" % (XFF_A, last_status)
        )

    status_b, _, body_b = req(
        "GET", "/api/v1/share/schedule/%s/" % schedule_token, xff=XFF_B
    )
    if status_b == 200:
        print(
            "OK: visitor B (%s) got 200 while visitor A is throttled — distinct "
            "X-Forwarded-For values get distinct buckets (#4017)" % XFF_B
        )
    else:
        failures.append(
            "throttle: visitor B (%s) got %s while visitor A (%s) was throttled, expected "
            "200 — distinct X-Forwarded-For values are NOT getting distinct buckets "
            "(#4017 regression)" % (XFF_B, status_b, XFF_A)
        )

if failures:
    print("=== FAILURES (%d) ===" % len(failures))
    for f in failures:
        print(" -", f)
    sys.exit(1)
print("ALL DEMO ALLOWLIST + THROTTLE ASSERTIONS PASSED")
PYEOF
  then
    fail "the demo allowlist matrix and/or the #4017 throttle property did not hold — see the probe output above"
  fi
  log "demo allowlist matrix + per-visitor throttle property GREEN (#4018, #4017)"
fi

if [ "$DRILL_LEG" = "$LEG_UPGRADE" ]; then
  log "HELM UPGRADE DRILL GREEN — ${PREV_CHART_VERSION} -> HEAD upgraded cleanly at replicaCount=2 (#4353); admin retrievable pre-upgrade (per the previous chart's own delivery, #3964/#5336), NetworkPolicy transition guard refused then passed (#4000), admin denied at edge, worker pinned+Ready+serving, guards fail closed"
elif [ "$DRILL_LEG" = "$LEG_WALKTHROUGH" ]; then
  log "HELM WALKTHROUGH DRILL GREEN (#4027) — named namespace, values-prod.yaml, managed PostgreSQL (TLS, sslmode=require) + Valkey reached via env.*.secretKeyRef all boot per deployment.md; admin password read via the documented kubectl get secret and checked against the only superuser (#4043, #4039), admin denied at edge, worker+beat pinned/Ready/serving, guards fail closed"
elif [ "$DRILL_LEG" = "$LEG_RESTRICTED" ]; then
  log "HELM RESTRICTED DRILL GREEN (#3733): documented OpenShift values admissible under PodSecurity restricted (a violating pod was refused in the same namespace), chart boots under UID ${RESTRICTED_SCC_UID}, admin retrievable and denied at edge, worker+beat serving, guards fail closed. NOT proven: a real SCC, its UID range, Route conversion, SELinux"
elif [ "$DRILL_LEG" = "demo" ]; then
  log "HELM DEMO DRILL GREEN — values-demo.yaml boots, seed hook completed, served assets verified (#4338), allowlist matrix holds (200 on /, /share/*, /api/v1/share/*; 404 elsewhere incl. admin/projects/auth/users/ws/schema; 403 demo_read_only on writes; traversal/double-slash variants 404; case variants fall to the SPA), per-visitor throttle buckets distinct (#4017), admin retrievable, worker pinned+Ready+serving, guards fail closed"
elif [ "$DRILL_LEG" = "$LEG_DEMO_UPGRADE" ]; then
  log "HELM DEMO-UPGRADE DRILL GREEN (#4340, #4353, #4378) — previous chart ${PREV_CHART_VERSION} installed with values-demo.yaml, web tier forced to ${DEMO_WEB_ROLLOUT_REPLICAS} replicas (overriding its own replicas.web/web.replicaCount pin of 1, #4348/#4378) so the rollout below has a real old+new overlap to exercise, install-time demo-seed hook completed and served assets verified pre-upgrade; upgraded to HEAD chart (web tier pinned to the same ${DEMO_WEB_ROLLOUT_REPLICAS}) WITHOUT --wait, overlapping the post-upgrade demo-seed hook re-fire with an in-cluster mid-rollout served-asset probe (${rollout_probe_failures:-0} failing round(s), $( [ "$ROLLOUT_ASSET_PROBE_STRICT" = "1" ] && echo "STRICT" || echo "reported-only, ROLLOUT_ASSET_PROBE_STRICT=0 override" )) AND a mid-rollout web-pod window probe that asserted >1 old AND >1 new web pod were Ready at the same time at least once (${window_old} old / ${window_new} new observed, #4378); then kubectl rollout status confirmed every Deployment and the allowlist/throttle matrix + final served-asset check both held against the fully-upgraded release (closing the #3941 gap that let #4339 ship); HEAD still served every asset of the pre-upgrade release (ADR-1249); admin retrievable pre-upgrade (per the previous chart's own delivery, #5336), admin denied at edge, worker pinned+Ready+serving, guards fail closed"
else
  # Last, so its restarts cannot disturb the restart counts asserted above.
  check_secret_change_rolls
  log "HELM INSTALL DRILL GREEN — chart boots, admin retrievable, admin denied at edge, worker pinned+Ready+serving, guards fail closed, a no-op upgrade rolls nothing and a secret change rolls every affected tier (#3405)"
fi
