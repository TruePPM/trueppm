{{/*
Expand the name of the chart.
*/}}
{{- define "trueppm.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this
(by the DNS naming spec).
*/}}
{{- define "trueppm.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart label value — used in the "helm.sh/chart" label.
*/}}
{{- define "trueppm.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Tag for the first-party api / web images (#2811).

`.Values.image.tag` wins when set. When it is empty the chart pins itself to its
own appVersion — but the tag it must ask for is `v<appVersion>`, NOT the bare
version, because that is the only form the release pipeline ever pushes to the
registry this chart points at: api:publish / web:publish push
`${CI_REGISTRY_IMAGE}/<img>:${CI_COMMIT_TAG}` (v-prefixed) and `:latest`. The
bare `${VERSION}` tag exists only on ghcr.io, a different registry.

Rendering the bare appVersion — which the chart did until 0.4 — therefore made a
stock `helm install` permanently unresolvable: ImagePullBackOff on the `migrate`
init container, before the app logs anything an operator can act on.

Pushing an extra bare-version tag to the GitLab registry would also "fix" the
render, but it is the wrong side of the seam: the container-registry cleanup
policy keeps `^v.*$|^latest$` (#2803), so a bare `0.4.0` tag would fail the
keep-regex and be deleted by the daily sweep — a release image that pulls for a
few days and then 404s, which is the exact defect that policy was set to stop.
Keeping the chart on v-prefixed tags also matches what
scripts/check-release-images.sh probes.

Usage: {{ include "trueppm.imageTag" . }}
*/}}
{{- define "trueppm.imageTag" -}}
{{- .Values.image.tag | default (printf "v%s" .Chart.AppVersion) -}}
{{- end }}

{{/*
Common labels applied to every resource.
*/}}
{{- define "trueppm.labels" -}}
helm.sh/chart: {{ include "trueppm.chart" . }}
{{ include "trueppm.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels — used in matchLabels and pod template labels.
*/}}
{{- define "trueppm.selectorLabels" -}}
app.kubernetes.io/name: {{ include "trueppm.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
NetworkPolicy ingress `from:` podSelector list for a bundled datastore (#2560).

Emits one podSelector per component name in `.components`, each matching this
release's chart-level selector labels plus that component's
`app.kubernetes.io/component`. Factored out because the list was previously
duplicated verbatim across both datastore policies, and every duplicate is a place
for a component to be forgotten — which is exactly what happened: the `backup`
CronJob and `demo-seed` Job both open PostgreSQL but neither was listed, so with an
enforcing CNI their connections were dropped. Nothing caught it because the only
cluster the chart is installed on (kind, kindnetd) does not enforce NetworkPolicy
at all.

Usage: include "trueppm.datastoreClientSelectors" (dict "root" . "components" (list "api" "backup"))
*/}}
{{- define "trueppm.datastoreClientSelectors" -}}
{{- $root := .root -}}
{{- range .components }}
- podSelector:
    matchLabels:
      {{- include "trueppm.selectorLabels" $root | nindent 6 }}
      app.kubernetes.io/component: {{ . }}
{{- end }}
{{- end }}

{{/*
Build a list of env vars from values.env for use in container specs.

Each entry in .Values.env may be either:
  - a scalar (string / number / bool) → rendered as a literal `value:`
  - a map with a `secretKeyRef` key → rendered as `valueFrom: secretKeyRef`,
    e.g.  MY_VAR: { secretKeyRef: { name: my-secret, key: my-key } }

The secretKeyRef form lets an operator point any env var (e.g.
EMAIL_HOST_PASSWORD) at a Secret they already manage, so no credential is ever
rendered in plaintext into a Deployment manifest.

DATABASE_URL and REDIS_URL are deliberately EXCLUDED here (#2810). They are owned
end to end by trueppm.connectionEnv, which resolves whichever shape the operator
supplied to a single secretKeyRef. Emitting them here too produced two defects at
once: a duplicate env key (Kubernetes keeps the last, so the entry written here
never took effect anyway) and — for the plaintext string form on the managed-DB
path — the database password rendered verbatim into every api/worker/beat/init
container, which is exactly what the chart's "no plaintext credentials in any
Deployment" guarantee promises never happens.
*/}}
{{- define "trueppm.envVars" -}}
{{- range $key, $value := .Values.env }}
{{- if has $key (list "DATABASE_URL" "REDIS_URL") }}
{{- /* owned by trueppm.connectionEnv — see the note above */}}
{{- else if and (eq $key "TRUEPPM_THROTTLE_USER_RATE") $.Values.demo.interactive }}
{{- /* owned by demo.throttle.userRate in this mode — see api/deployment.yaml. The
     chart's own env default always sets this key, so an "operator override wins"
     hasKey check can never tell an override from that default and the demo value
     never rendered (#3998). */}}
{{- else if kindIs "map" $value }}
- name: {{ $key }}
  valueFrom:
    secretKeyRef:
      name: {{ $value.secretKeyRef.name }}
      key: {{ $value.secretKeyRef.key }}
{{- else }}
- name: {{ $key }}
  value: {{ $value | quote }}
{{- end }}
{{- end }}
{{- end }}

{{/*
OpenTelemetry env vars, rendered from the structured observability.otlp.* values
into the standard OTEL_* / TRUEPPM_OTEL_* variables the API reads (ADR-0223, #708).
Included in the api AND celery-worker deployments so traces/metrics from the
Beat-driven worker carry the same resource attributes as the web tier. Emits
NOTHING when observability.otlp.endpoint is empty (the default) — telemetry is
opt-in with no default endpoint, so the provider stays a strict no-op. The
optional headers Secret keeps auth tokens (e.g. a SaaS OTLP bearer token) out of
the rendered manifest.
*/}}
{{- define "trueppm.observabilityEnv" -}}
{{- with .Values.observability.otlp }}
{{- if .endpoint }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ .endpoint | quote }}
- name: OTEL_EXPORTER_OTLP_PROTOCOL
  value: {{ .protocol | default "grpc" | quote }}
- name: OTEL_SERVICE_NAME
  value: {{ .serviceName | default "trueppm-api" | quote }}
{{/* A `kindIs "invalid"` presence guard replaces `| default true` on these
     three (#4351): Sprig's `default` treats false as unset too, which
     clobbered an explicit `enabled: false` / `tracesEnabled: false` /
     `metricsEnabled: false` — the documented master kill switch and
     per-signal toggles — back to "true" whenever an endpoint was also set.
     Bare dot-access after dropping `| default` would reopen a different
     hole: the chart's documented null-to-delete override idiom
     (packages/website/src/content/docs/administration/openshift.md) deletes a key set to `null` from the
     merged map, and dot-accessing a deleted key renders an empty string, not
     "true"/"false". The guard below renders true for both "never set" and
     "explicitly nulled", and the explicit value otherwise. */}}
{{- $otlpEnabled := true }}
{{- if not (kindIs "invalid" .enabled) }}{{- $otlpEnabled = .enabled }}{{- end }}
{{- $otlpTracesEnabled := true }}
{{- if not (kindIs "invalid" .tracesEnabled) }}{{- $otlpTracesEnabled = .tracesEnabled }}{{- end }}
{{- $otlpMetricsEnabled := true }}
{{- if not (kindIs "invalid" .metricsEnabled) }}{{- $otlpMetricsEnabled = .metricsEnabled }}{{- end }}
- name: TRUEPPM_OTEL_ENABLED
  value: {{ $otlpEnabled | quote }}
- name: TRUEPPM_OTEL_TRACES_ENABLED
  value: {{ $otlpTracesEnabled | quote }}
- name: TRUEPPM_OTEL_METRICS_ENABLED
  value: {{ $otlpMetricsEnabled | quote }}
{{- if .tracesSampler }}
- name: OTEL_TRACES_SAMPLER
  value: {{ .tracesSampler | quote }}
{{- end }}
{{- if .tracesSamplerArg }}
- name: OTEL_TRACES_SAMPLER_ARG
  value: {{ .tracesSamplerArg | quote }}
{{- end }}
{{- if .headersSecret.name }}
- name: OTEL_EXPORTER_OTLP_HEADERS
  valueFrom:
    secretKeyRef:
      name: {{ .headersSecret.name }}
      key: {{ .headersSecret.key | default "headers" }}
{{- else if .headers }}
- name: OTEL_EXPORTER_OTLP_HEADERS
  value: {{ .headers | quote }}
{{- end }}
{{/* Actor attributes on the request span (#2880) — trueppm.user.id / .user.role.
     Rendered only when explicitly disabled, so the default path adds no env var
     and the app default (on) stands. */}}
{{- if hasKey . "actorAttributes" }}
{{- if not .actorAttributes }}
- name: TRUEPPM_OTEL_ACTOR_ATTRIBUTES_ENABLED
  value: "false"
{{- end }}
{{- end }}
{{/* Live export-health strip (ADR-0601, #2109). The pod name comes from the
     downward API so each pod's record carries a stable, human-readable identity
     (the app falls back to gethostname():pid without it). The three tuning knobs
     render only when explicitly set, so an unset value keeps the app default. */}}
- name: TRUEPPM_POD_NAME
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
- name: TRUEPPM_OTEL_EXPORT_HEALTH_ENABLED
  value: {{ dig "exportHealth" "enabled" true . | quote }}
{{- with .exportHealth }}
{{- if .stalenessSeconds }}
- name: TRUEPPM_OTEL_EXPORT_HEALTH_STALENESS_SECONDS
  value: {{ .stalenessSeconds | quote }}
{{- end }}
{{- if .healthyWithinSeconds }}
- name: TRUEPPM_OTEL_EXPORT_HEALTH_HEALTHY_WITHIN_SECONDS
  value: {{ .healthyWithinSeconds | quote }}
{{- end }}
{{- if .windowSeconds }}
- name: TRUEPPM_OTEL_EXPORT_HEALTH_WINDOW_SECONDS
  value: {{ .windowSeconds | quote }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Application logging env (#1899). Threads the operator-chosen root Django log level
into the api, celery-worker, and celery-beat containers via DJANGO_LOG_LEVEL so a
single values knob (logging.level) tunes verbosity across every tier. Emits nothing
when the value is empty, letting the app fall back to its own default.
*/}}
{{- define "trueppm.loggingEnv" -}}
{{- with .Values.logging }}
{{- if .level }}
- name: DJANGO_LOG_LEVEL
  value: {{ .level | quote }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Standard app env block shared by the api, celery-worker, and celery-beat
containers: the operator env, the chart-owned connection Secret, the bundled-DB
security posture, OpenTelemetry, and the log-level knob. Kept as one helper so the
three long-lived Python processes stay wired identically (a drifted beat that
missed a new env var was the #1892 failure mode this consolidates against).
*/}}
{{/*
Pod placement and scheduling (#3188).

None of nodeSelector / tolerations / affinity / topologySpreadConstraints /
imagePullSecrets / priorityClassName existed, and because values.schema.json
closes the root with additionalProperties:false they were not merely absent —
they were actively REJECTED. `--set imagePullSecrets[0].name=regcred` failed
schema validation, which meant an operator mirroring our images into a private
registry could not install the chart at all without forking it. There was no
air-gapped path.

Usage: include "trueppm.podPlacement" (dict "root" . "component" "api")

`component` is what makes topologySpreadConstraints correct rather than
decorative. A spread constraint needs a labelSelector, and a single global list
applied verbatim to four Deployments would spread whichever tier the operator's
selector happened to name and silently no-op on the rest. So the chart FILLS IN
the selector per tier — this release's selectorLabels plus that tier's
component — and honors an explicit labelSelector if the operator supplies one.
Write the constraint once; it means the right thing on every tier.
*/}}
{{/*
Graceful shutdown (#3188). Usage:
  include "trueppm.terminationGrace" (dict "root" . "tier" "api")
  include "trueppm.preStop"          (dict "root" . "tier" "api")

The preStop sleep runs `sleep` from the container's own shell rather than
Kubernetes' `sleep` lifecycle action, which is 1.29+ and behind a feature gate on
1.29-1.30 — the chart's floor is lower than that (Chart.yaml kubeVersion).
Emitted only when the tier's preStopSleepSeconds is > 0, so a tier that does not
want the hook gets no `lifecycle:` block at all rather than a no-op one.
*/}}
{{- define "trueppm.terminationGrace" -}}
{{- $tier := index .root.Values.lifecycle .tier -}}
{{- with $tier.terminationGracePeriodSeconds }}
terminationGracePeriodSeconds: {{ . }}
{{- end }}
{{- end -}}

{{- define "trueppm.preStop" -}}
{{- $tier := index .root.Values.lifecycle .tier -}}
{{- if gt (int $tier.preStopSleepSeconds) 0 }}
lifecycle:
  preStop:
    exec:
      # Endpoints/ingress deregistration is asynchronous with SIGTERM, so this
      # covers the window where the pod is terminating but still being routed
      # to — a race the application cannot win from inside.
      command: ["/bin/sh", "-c", "sleep {{ int $tier.preStopSleepSeconds }}"]
{{- end }}
{{- end -}}

{{/*
Deployment rollout knobs (#4354). Usage, at the Deployment spec level (same
indent as `replicas:`/`selector:`, NOT the pod spec):
  {{- include "trueppm.rollout" (dict "root" . "tier" "api") | nindent 2 }}

Every field is emitted only when the operator sets it, so the default render
(every rollout.<tier>.* field at its values.yaml default of ""/null) stays
byte-identical to a chart that renders no `strategy:`, `minReadySeconds:` or
`progressDeadlineSeconds:` at all — Kubernetes applies its own Deployment
defaults (RollingUpdate 25%/25%, minReadySeconds 0, progressDeadlineSeconds
600) exactly as it did before this knob existed.

minReadySeconds/progressDeadlineSeconds use the `kindIs "invalid"` presence
guard (#4351 sweep), not `| default` or `with`: explicit 0 is a real,
distinct minReadySeconds setting (accept a replacement pod the instant it
reports ready) and must render rather than being treated as unset.

strategy: Recreate cannot carry maxSurge/maxUnavailable — Kubernetes has no
surge/unavailable concept for a tear-down-then-start-up rollout, and silently
dropping them would leave an operator believing a budget applies that does
not. The render fails instead. maxSurge/maxUnavailable follow the same
int-or-percent-string, empty-string-means-unset shape as
podDisruptionBudget.<tier>.maxUnavailable (see templates/pdb.yaml) rather
than falling back to a chart-asserted default — an unset value should track
whatever Kubernetes' own RollingUpdate default is, not freeze today's 25%.
*/}}
{{- define "trueppm.rollout" -}}
{{- $tier := index .root.Values.rollout .tier -}}
{{- $strategy := $tier.strategy | default "" -}}
{{- $surgeSet := $tier.maxSurge -}}
{{- $unavailSet := $tier.maxUnavailable -}}
{{- $hasSurge := not (or (kindIs "invalid" $surgeSet) (and (kindIs "string" $surgeSet) (eq $surgeSet ""))) -}}
{{- $hasUnavail := not (or (kindIs "invalid" $unavailSet) (and (kindIs "string" $unavailSet) (eq $unavailSet ""))) -}}
{{- if eq $strategy "Recreate" }}
{{- if or $hasSurge $hasUnavail }}
{{- fail (printf "rollout.%s.strategy is Recreate, which cannot carry maxSurge/maxUnavailable (RollingUpdate-only fields, #4354) — unset them or set rollout.%s.strategy to RollingUpdate instead" .tier .tier) }}
{{- end }}
strategy:
  type: Recreate
{{- else if or (eq $strategy "RollingUpdate") $hasSurge $hasUnavail }}
strategy:
  type: RollingUpdate
  {{- if or $hasSurge $hasUnavail }}
  rollingUpdate:
    {{- if $hasSurge }}
    maxSurge: {{ $surgeSet }}
    {{- end }}
    {{- if $hasUnavail }}
    maxUnavailable: {{ $unavailSet }}
    {{- end }}
  {{- end }}
{{- end }}
{{- if not (kindIs "invalid" $tier.minReadySeconds) }}
minReadySeconds: {{ $tier.minReadySeconds }}
{{- end }}
{{- if not (kindIs "invalid" $tier.progressDeadlineSeconds) }}
progressDeadlineSeconds: {{ $tier.progressDeadlineSeconds }}
{{- end }}
{{- end -}}

{{- define "trueppm.podPlacement" -}}
{{- $root := .root -}}
{{- $component := .component -}}
{{- with $root.Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $root.Values.priorityClassName }}
priorityClassName: {{ . | quote }}
{{- end }}
{{- with $root.Values.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $root.Values.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $root.Values.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $root.Values.topologySpreadConstraints }}
topologySpreadConstraints:
{{- range . }}
  - {{- if .labelSelector }}
    {{- toYaml . | nindent 4 }}
    {{- else }}
    {{- toYaml . | nindent 4 }}
    labelSelector:
      matchLabels:
        {{- include "trueppm.selectorLabels" $root | nindent 8 }}
        app.kubernetes.io/component: {{ $component }}
    {{- end }}
{{- end }}
{{- end }}
{{- end -}}

{{- define "trueppm.appEnv" -}}
{{ include "trueppm.envVars" . }}
{{ include "trueppm.connectionEnv" . }}
{{ include "trueppm.datastoreSecurityEnv" . }}
{{ include "trueppm.poolingEnv" . }}
{{ include "trueppm.mediaEnv" . }}
{{ include "trueppm.observabilityEnv" . }}
{{ include "trueppm.loggingEnv" . }}
{{ include "trueppm.demoReadOnlyEnv" . }}
{{- end -}}

{{/*
Attachment/media volume (#3184).

Four defines, because the media claim has to reach every container that imports
Django settings, not just the ones that serve uploads: settings/prod.py probes
MEDIA_ROOT for writability at import time, so an unmounted migrate init container
crash-loops the api pod before the api container is ever created.

  trueppm.mediaEnv          TRUEPPM_MEDIA_ROOT, derived from mountPath so the app
                            and the volume cannot disagree. Yields to an explicit
                            env.TRUEPPM_MEDIA_ROOT.
  trueppm.mediaVolume       the pod-level `volumes:` entry
  trueppm.mediaVolumeMount  the container-level `volumeMounts:` entry
  trueppm.mediaClaimName    chart-created claim, or the operator's existingClaim

The access-mode guard lives in mediaVolume so it fires from every workload that
mounts the claim, and only for a claim the chart itself creates — the mode of an
existingClaim is not ours to police and cannot be read at render time.
*/}}
{{- define "trueppm.mediaClaimName" -}}
{{- if .Values.persistence.media.existingClaim -}}
{{- .Values.persistence.media.existingClaim -}}
{{- else -}}
{{- printf "%s-media" (include "trueppm.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "trueppm.mediaEnv" -}}
{{- if and .Values.persistence.media.enabled (not (hasKey .Values.env "TRUEPPM_MEDIA_ROOT")) }}
- name: TRUEPPM_MEDIA_ROOT
  value: {{ .Values.persistence.media.mountPath | quote }}
{{- end -}}
{{- end -}}

{{- define "trueppm.mediaVolume" -}}
{{- if .Values.persistence.media.enabled -}}
{{- $media := .Values.persistence.media -}}
{{- if and (not $media.existingClaim) (ne $media.accessMode "ReadWriteMany") -}}
{{- /*
Every pod that mounts the media claim counts, not just the API: the light worker
mounts it too (#3184), at replicas.worker when set, and so does the heavy worker
when enabled (KEDA owns its count, so its ceiling is maxReplicaCount). The widest
tier decides, and the message names it.
*/ -}}
{{- $tier := "" -}}
{{- $count := int .Values.replicaCount -}}
{{- if gt $count 1 -}}{{- $tier = "API (replicaCount)" -}}{{- end -}}
{{- $wr := .Values.replicas.worker -}}
{{- $workerCount := int .Values.replicaCount -}}
{{- if not (or (kindIs "invalid" $wr) (and (kindIs "string" $wr) (eq $wr ""))) -}}{{- $workerCount = int $wr -}}{{- end -}}
{{- if gt $workerCount $count -}}{{- $count = $workerCount -}}{{- $tier = "worker (replicas.worker)" -}}{{- end -}}
{{- if .Values.heavyWorker.enabled -}}
{{- $heavy := int .Values.heavyWorker.replicas -}}
{{- if .Values.heavyWorker.keda.enabled -}}{{- $heavy = int .Values.heavyWorker.keda.maxReplicaCount -}}{{- end -}}
{{- if gt $heavy $count -}}{{- $count = $heavy -}}{{- $tier = "heavy worker (heavyWorker.replicas / keda.maxReplicaCount)" -}}{{- end -}}
{{- end -}}
{{- if .Values.autoscaling.enabled -}}
{{- /* The HPA owns the replica count, so replicaCount says nothing about how many pods mount the claim. */ -}}
{{- $auto := list -}}
{{- if include "trueppm.apiHpaOn" . -}}{{- $auto = append $auto (printf "API (autoscaling.api.minReplicas=%d, maxReplicas=%d)" (int .Values.autoscaling.api.minReplicas) (int .Values.autoscaling.api.maxReplicas)) -}}{{- end -}}
{{- if .Values.autoscaling.worker.enabled -}}{{- $auto = append $auto (printf "worker (autoscaling.worker.minReplicas=%d, maxReplicas=%d)" (int .Values.autoscaling.worker.minReplicas) (int .Values.autoscaling.worker.maxReplicas)) -}}{{- end -}}
{{- if $auto -}}
{{- fail (printf "persistence.media.accessMode is %q with autoscaling.enabled=true: the HPA owns the pod count of every autoscaled tier that mounts the media claim, so replicaCount does not bound it. Autoscaled tiers: %s. A ReadWriteOnce claim binds to one node, so an upload accepted by one pod is a 404 from every other one, and replicas on other nodes cannot mount it at all. Use accessMode: ReadWriteMany, or put attachments on object storage (TRUEPPM_DEFAULT_FILE_STORAGE + TRUEPPM_S3_BUCKET_NAME) and set persistence.media.enabled=false." $media.accessMode (join "; " $auto)) -}}
{{- end -}}
{{- end -}}
{{- if gt $count 1 -}}
{{- fail (printf "persistence.media.accessMode is %q with more than one pod mounting the media claim: the %s tier runs %d. A ReadWriteOnce claim binds to one node, so an upload accepted by one pod is a 404 from every other one, and replicas on other nodes cannot mount it at all. Use accessMode: ReadWriteMany, or put attachments on object storage (TRUEPPM_DEFAULT_FILE_STORAGE + TRUEPPM_S3_BUCKET_NAME) and set persistence.media.enabled=false." $media.accessMode $tier $count) -}}
{{- end -}}
{{- end -}}
- name: media
  persistentVolumeClaim:
    claimName: {{ include "trueppm.mediaClaimName" . }}
{{- end -}}
{{- end -}}

{{- define "trueppm.mediaVolumeMount" -}}
{{- if .Values.persistence.media.enabled -}}
- name: media
  mountPath: {{ .Values.persistence.media.mountPath | quote }}
{{- end -}}
{{- end -}}

{{/*
Celery liveness/readiness exec probe (#1904). `celery inspect ping` round-trips a
control-plane message over the broker and exits non-zero if the target does not
answer, so it detects a wedged event loop that a bare process-alive check would
miss AND confirms the pod can reach the broker.

`destination` selects the semantics:
  - a node name (e.g. "celery@$HOSTNAME") pings THIS pod's own worker — the true
    self-liveness check used on the worker Deployment;
  - empty pings the whole fleet — used on the beat Deployment, which runs no worker
    control plane of its own, so the probe there asserts broker reachability from
    the beat pod (a generous failureThreshold keeps a brief worker blip from
    killing beat).

`kind` is "liveness" or "readiness" and selects WHICH timings to resolve (#3230).
Before #3230 this helper emitted one body that celery-worker/deployment.yaml
included twice, so the two probes were forced to identical numbers — despite
opposite risk profiles. A readiness failure is free (the worker sits behind no
Service; readiness paces rolling updates and nothing else). A liveness failure
KILLS the container, and for the worker that burns
lifecycle.worker.terminationGracePeriodSeconds — 300s of unavailability per kill.

Resolution order for every numeric knob, and note that the FLAT key wins:

  1. .Values.probes.<component>.<key>           — the pre-#3230 flat form
  2. .Values.probes.<component>.<kind>.<key>    — the per-probe form
  3. the built-in below                         — only if the block was emptied

The flat keys used to mean "both probes", and preserving that meaning exactly is
what keeps an existing operator values file working: if the per-probe layer won,
the chart's own re-derived defaults (which ship UNDER liveness:/readiness:) would
silently override a flat value an operator had already set — the precise break the
split must not cause. So a flat key is a SHARED OVERRIDE that forces both probes to
one number, exactly as before; to tune the two apart, set the per-probe key and
leave the flat one null. The built-ins are the pre-#3230 numbers, so a values file
that strips the probe block back to `enabled` still renders today's behavior.

kubelet's own `timeoutSeconds` is derived rather than configured, because it has to
cover the celery ping budget PLUS the `sh` fork, the Python start, and the
Django/Celery app import that every exec probe pays inside the container it is
measuring. It was hardcoded at the celery --timeout +5, which does not scale: raise
the ping budget because the node is slow, and the fixed 5s of import headroom stays
5s on the same slow node. If kubelet fires first there is no celery stderr to read,
so the failure presents as a bare `Liveness probe failed:` with an empty body and
nothing naming the cause. The derivation is therefore max(t+5, 1.5t) — identical to
the old +5 at the default t=10 (both give 15), and widening headroom as t grows
(t=20 -> 30 rather than 25) so celery's own timeout is what fires and reports.
Override with `kubeletTimeoutSeconds` (flat or per-probe) when the derived value is
wrong for your node.

`app` names the Celery application (matches the worker/beat -A argument).
Usage: include "trueppm.celeryProbe" (dict "probe" .Values.probes.worker "kind" "liveness" "app" "trueppm_api.celery" "destination" "celery@$HOSTNAME")

--- mode (#3346) ---------------------------------------------------------

`mode` selects the exec command this renders, and defaults to "ping" (the
`celery inspect ping` body above) so the worker liveness caller is
unaffected. More modes back the worker's startup and
readiness probes, both reading a file a Celery signal handler touches
(`trueppm_api.core.worker_heartbeat`) instead of round-tripping the broker:

  - "heartbeat-exists" (startup): `test -e <file>`. True once the worker has
    fired `worker_ready` at least once — i.e. mingle/gossip completed and the
    broker connection is genuinely established, which is exactly what a
    startup probe needs to confirm once.
  - "heartbeat-fresh" (readiness): `find <file> -newermt "-Ns"`, true when the
    file's mtime is within the last N seconds (`staleSeconds`, resolved with
    the same flat-then-per-kind precedence as every other numeric knob here).
    The file is refreshed by celery's own `heartbeat_sent` signal, fired on a
    fixed ~2s timer that runs on the worker's MainProcess event loop —
    independent of whether the prefork pool is idle or saturated — so probing
    it costs a plain filesystem stat with no fork of Django, Celery, or a
    broker round trip. This is what replaces `inspect ping` for readiness
    (#3236): an exec probe that runs INSIDE the container it measures can
    starve under load and fail a worker that is doing its job, and readiness
    has no failure budget to widen around that.

A third mode, "schedule-exists" (#5375), backs BEAT's liveness probe. It renders
`set -- '<file>'*; test -e "$1"`: true once beat has opened its persistent
schedule shelve, forking no Python, no Django import and no broker round trip.
The trailing glob is deliberate: `shelve` hands the name to whichever `dbm`
backend the image's Python has, and the dumb/ndbm/sqlite backends append a suffix
(`.db`, `.dat`, ...) while gdbm does not. It is an EXISTENCE check, not a
freshness check, on purpose: celery syncs the shelve only after a task fires or
every `sync_every` (3 min) when the loop wakes, and a sync of unchanged entries is
not guaranteed to move the file's mtime on every dbm backend, so any stale window
would risk killing a healthy beat. The previous fleet `inspect ping` forked a
Django import into beat's own cgroup every period, which OOM-killed it on the
demo (192Mi limit) and left the timed-out probe's children as zombies under
beat (PID 1 never wait()s). The Docker Compose stacks use the same check (#3346).

All non-ping modes skip the ping-specific kubelet-timeout derivation above
(there is no celery ping budget to add headroom to) and use `timeoutSeconds`
directly — the check is a filesystem stat, so the pre-existing default of 10s
is generous, not tight.
*/}}
{{- define "trueppm.celeryProbe" -}}
{{- $p := .probe -}}
{{- $o := (index $p .kind) | default dict -}}
{{- $mode := .mode | default "ping" -}}
{{- $init := 30 -}}
{{- if not (kindIs "invalid" $o.initialDelaySeconds) }}{{- $init = $o.initialDelaySeconds -}}{{- end -}}
{{- if not (kindIs "invalid" $p.initialDelaySeconds) }}{{- $init = $p.initialDelaySeconds -}}{{- end -}}
{{- $period := 60 -}}
{{- if not (kindIs "invalid" $o.periodSeconds) }}{{- $period = $o.periodSeconds -}}{{- end -}}
{{- if not (kindIs "invalid" $p.periodSeconds) }}{{- $period = $p.periodSeconds -}}{{- end -}}
{{- $threshold := 3 -}}
{{- if not (kindIs "invalid" $o.failureThreshold) }}{{- $threshold = $o.failureThreshold -}}{{- end -}}
{{- if not (kindIs "invalid" $p.failureThreshold) }}{{- $threshold = $p.failureThreshold -}}{{- end -}}
{{- $timeout := 10 -}}
{{- if not (kindIs "invalid" $o.timeoutSeconds) }}{{- $timeout = $o.timeoutSeconds -}}{{- end -}}
{{- if not (kindIs "invalid" $p.timeoutSeconds) }}{{- $timeout = $p.timeoutSeconds -}}{{- end -}}
{{- if eq $mode "ping" }}
{{- $t := $timeout | int64 -}}
{{- $kubelet := max (add $t 5) (div (mul $t 3) 2) -}}
{{- if not (kindIs "invalid" $o.kubeletTimeoutSeconds) }}{{- $kubelet = $o.kubeletTimeoutSeconds -}}{{- end -}}
{{- if not (kindIs "invalid" $p.kubeletTimeoutSeconds) }}{{- $kubelet = $p.kubeletTimeoutSeconds -}}{{- end -}}
{{- $dest := "" -}}
{{- if .destination }}{{- $dest = printf "--destination %s " .destination -}}{{- end -}}
exec:
  # Wrapped in `sh -c` so a $HOSTNAME-derived node name expands at probe time (an
  # exec command array is run without a shell, so the literal would never resolve).
  command:
    - sh
    - -c
    - {{ printf "celery -A %s inspect ping %s--timeout %v" .app $dest $timeout | quote }}
initialDelaySeconds: {{ $init }}
periodSeconds: {{ $period }}
timeoutSeconds: {{ $kubelet }}
failureThreshold: {{ $threshold }}
{{- else }}
{{- $stale := 30 -}}
{{- if not (kindIs "invalid" $o.staleSeconds) }}{{- $stale = $o.staleSeconds -}}{{- end -}}
{{- if not (kindIs "invalid" $p.staleSeconds) }}{{- $stale = $p.staleSeconds -}}{{- end -}}
{{- /* .file is an operator-supplied Helm value (probes.worker.heartbeatFile), not
       attacker-controlled at request time — but it still becomes a literal
       fragment of an `sh -c` command below, so it is single-quoted like any other
       untrusted-enough string handed to a shell. `quote` (used elsewhere in this
       file) only YAML-quotes the rendered manifest string; it does not shell-quote
       the value going INTO that string. Embedded single quotes are escaped the
       standard POSIX way: close the quote, emit an escaped quote, reopen it. */}}
{{- $safeFile := .file | replace "'" "'\\''" -}}
exec:
  command:
    - sh
    - -c
    {{- if eq $mode "heartbeat-exists" }}
    - {{ printf "test -e '%s'" $safeFile | quote }}
    {{- else if eq $mode "schedule-exists" }}
    - {{ printf "set -- '%s'*; test -e \"$1\"" $safeFile | quote }}
    {{- else }}
    - {{ printf "test -n \"$(find '%s' -newermt '-%v seconds' 2>/dev/null)\"" $safeFile $stale | quote }}
    {{- end }}
initialDelaySeconds: {{ $init }}
periodSeconds: {{ $period }}
timeoutSeconds: {{ $timeout }}
failureThreshold: {{ $threshold }}
{{- end }}
{{- end }}

{{/*
Is the `kind` ("liveness"/"readiness") probe rendered for this celery component?
Non-empty output = yes.

Note the precedence here is the OPPOSITE of the numeric knobs above, on purpose.
For a timing, the flat key wins, because the flat keys predate the split and must
keep meaning "both probes". For `enabled` there is nothing to preserve — the
per-probe key ships null, so `probes.<component>.enabled` is the effective master
switch and an existing `--set probes.worker.enabled=false` still removes both
probes. Set a per-probe `enabled` explicitly and it wins, including re-enabling one
probe under a component-level false; that is the point of having it. The per-probe
key exists because the two are not equally safe to run: the worker's readiness
probe gates nothing in production but still forks a Django import into the worker's
own CPU budget, while liveness is the one that can kill the container (#3230).
*/}}
{{- define "trueppm.celeryProbeEnabled" -}}
{{- $p := .probe -}}
{{- $o := (index $p .kind) | default dict -}}
{{- $on := $p.enabled -}}
{{- if not (kindIs "invalid" $o.enabled) }}{{- $on = $o.enabled -}}{{- end -}}
{{- if $on }}true{{- end -}}
{{- end }}

{{/*
Name of the chart-owned Secret holding the connection URLs (DATABASE_URL,
REDIS_URL) and the raw DB/cache passwords. Derived from `.Release.Name` only —
NOT from trueppm.fullname — so the bundled subcharts (which can't see the
parent's nameOverride / fullnameOverride) can reconstruct the exact same name
from `.Release.Name` alone and reference this one Secret as the single credential
source of truth. Mirrors the subchart naming convention (`<release>-postgresql`,
`<release>-valkey-primary`).
*/}}
{{- define "trueppm.urlSecretName" -}}
{{- printf "%s-trueppm-connection" .Release.Name -}}
{{- end -}}

{{/*
Is DATABASE_URL supplied as a reference to a Secret the OPERATOR owns (the map
form, `env.DATABASE_URL: {secretKeyRef: {name:…, key:…}}`) rather than as a
string the chart must store for them? Non-empty output = true.

Only meaningful on the managed-DB path: when the bundled PostgreSQL is enabled
the chart builds the URL itself and env.DATABASE_URL is rejected outright (see
trueppm.databaseUrl).
*/}}
{{- define "trueppm.databaseUrlIsExternalRef" -}}
{{- if eq (include "trueppm.postgresqlMode" .) "external" -}}
{{- if kindIs "map" (index (.Values.env | default dict) "DATABASE_URL") -}}
true
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Same question for REDIS_URL against the bundled Valkey. Honored even under
Sentinel: the app ignores REDIS_URL entirely when TRUEPPM_VALKEY_SENTINELS is
set, so an operator-supplied reference is harmless there and it is better to
pass their value through than to silently substitute the chart's placeholder.
*/}}
{{- define "trueppm.redisUrlIsExternalRef" -}}
{{- if not .Values.valkey.enabled -}}
{{- if kindIs "map" (index (.Values.env | default dict) "REDIS_URL") -}}
true
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
The `secretKeyRef` body (name + key, no indentation of its own) that a connection
URL env var is injected from. Two sources, and exactly one is used per URL:

  - the chart-owned connection Secret — the default, and the only option on the
    bundled path. The operator's string URL is stored there by templates/secret.yaml.
  - a Secret the operator already manages, when they supplied the map form.
    The chart then never sees, stores, or re-emits the credential at all.

Usage: include "trueppm.connectionSecretRef" (dict "root" . "var" "DATABASE_URL" "external" (include "trueppm.databaseUrlIsExternalRef" .))
*/}}
{{- define "trueppm.connectionSecretRef" -}}
{{- if .external -}}
{{- $ref := (index .root.Values.env .var).secretKeyRef | default dict -}}
name: {{ required (printf "env.%s is a map, so it must be the secretKeyRef form: set env.%s.secretKeyRef.name to the Secret holding the URL" .var .var) $ref.name }}
key: {{ required (printf "env.%s is a map, so it must be the secretKeyRef form: set env.%s.secretKeyRef.key to the key inside that Secret" .var .var) $ref.key }}
{{- else -}}
name: {{ include "trueppm.urlSecretName" .root }}
key: {{ .var }}
{{- end -}}
{{- end -}}

{{/*
DATABASE_URL / REDIS_URL env entries. ALWAYS a secretKeyRef — never a literal
value — so the password is never rendered into a Deployment manifest in
plaintext, whichever shape the operator configured (#2810). This helper is the
single owner of these two keys; trueppm.envVars deliberately skips them.

The Valkey Sentinel block is appended here rather than in each Deployment so it
reaches every container that already receives REDIS_URL. Adding it per-workload
would silently miss one — and a worker that resolves a different primary from the
API is exactly the split-brain this issue set out to remove.
*/}}
{{- define "trueppm.connectionEnv" -}}
{{- include "trueppm.databaseUrlEnv" . }}
- name: REDIS_URL
  valueFrom:
    secretKeyRef:
      {{- include "trueppm.connectionSecretRef" (dict "root" . "var" "REDIS_URL" "external" (include "trueppm.redisUrlIsExternalRef" .)) | nindent 6 }}
{{- include "trueppm.valkeySentinelEnv" . }}
{{- end -}}

{{/*
Just the DATABASE_URL env entry. Split out of trueppm.connectionEnv so the backup
CronJob — which needs the database and nothing else — resolves it identically. A
second hand-written copy there is how the map form would come back broken for
backups only, silently, on the one workload nobody watches until a restore.
*/}}
{{- define "trueppm.databaseUrlEnv" -}}
{{- if eq (include "trueppm.postgresqlMode" .) "operator" -}}
{{- if hasKey (.Values.env | default dict) "DATABASE_URL" -}}
{{- fail "postgresql.mode is operator, so DATABASE_URL comes from the CloudNativePG Cluster's own app Secret — env.DATABASE_URL would be silently ignored. Remove it, or use postgresql.mode=external to point at a database you run yourself." -}}
{{- end -}}
{{/* The operator's `uri` key holds the credential, so it is
     read by reference and DATABASE_URL is assembled in the container by
     Kubernetes dependent-variable expansion: the password never appears in a
     manifest or in the chart's connection Secret. sslmode=require keeps the
     #1550 boot guard armed; CNPG serves TLS from its own CA by default. The
     order matters: $(VAR) expands only from entries listed earlier. */}}
- name: TRUEPPM_PG_OPERATOR_URI
  valueFrom:
    secretKeyRef:
      name: {{ include "trueppm.postgresqlClusterName" . }}-app
      key: uri
- name: DATABASE_URL
  value: "$(TRUEPPM_PG_OPERATOR_URI)?sslmode=require"
{{- else -}}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      {{- include "trueppm.connectionSecretRef" (dict "root" . "var" "DATABASE_URL" "external" (include "trueppm.databaseUrlIsExternalRef" .)) | nindent 6 }}
{{- end -}}
{{- end -}}

{{/*
Which PostgreSQL path this release uses: bundled, external or operator.

`postgresql.enabled` cannot be retired for the enum: it is the Chart.yaml
dependency condition, which Helm evaluates before any template runs, so no
template can switch the subchart off. An unset `mode` therefore derives from
`enabled` (true = bundled, false = external), which keeps every values file
written before the enum rendering unchanged; an explicit `mode` must agree with
`enabled`. A disagreement fails here rather than picking one, because either
pick leaves a subchart running that the operator believed was off, or none
running that they believed was on.
*/}}
{{- define "trueppm.postgresqlMode" -}}
{{- $mode := .Values.postgresql.mode | default "" -}}
{{- $enabled := .Values.postgresql.enabled -}}
{{- if eq $mode "" -}}
{{- $mode = ternary "bundled" "external" (eq (toString $enabled) "true") -}}
{{- else if eq $mode "bundled" -}}
{{- if not $enabled -}}
{{- fail "postgresql.mode is bundled but postgresql.enabled is false. enabled is the subchart's on/off switch, so bundled needs it true; for a database you run yourself use postgresql.mode=external." -}}
{{- end -}}
{{- else if or (eq $mode "external") (eq $mode "operator") -}}
{{- if $enabled -}}
{{- fail (printf "postgresql.mode is %s but postgresql.enabled is true (its default), which would ALSO start the bundled single-node PostgreSQL. Set postgresql.enabled=false as well: Helm reads enabled as the subchart's on/off switch before any template runs, so mode cannot turn it off by itself." $mode) -}}
{{- end -}}
{{- else -}}
{{- fail (printf "postgresql.mode must be bundled, external or operator (or empty to follow postgresql.enabled); got %q" $mode) -}}
{{- end -}}
{{- $mode -}}
{{- end -}}

{{/*
Name of the CloudNativePG Cluster in operator mode. CNPG derives everything the
app touches from it: the `<name>-rw` primary Service and the `<name>-app` Secret.
*/}}
{{- define "trueppm.postgresqlClusterName" -}}
{{- printf "%s-pg" (include "trueppm.fullname" .) | trunc 50 | trimSuffix "-" -}}
{{- end -}}

{{/*
Transaction-pooling switch (#2275). Emitted only when the chart's own PgBouncer is
enabled; an operator fronting the database with a managed pooler (RDS Proxy ...)
sets env.TRUEPPM_DB_TRANSACTION_POOLING themselves, which trueppm.envVars renders,
so this stays silent then and no duplicate key is emitted.
*/}}
{{- define "trueppm.poolingEnv" -}}
{{- if and .Values.pgbouncer.enabled (not (hasKey .Values.env "TRUEPPM_DB_TRANSACTION_POOLING")) }}
- name: TRUEPPM_DB_TRANSACTION_POOLING
  value: "true"
{{- end }}
{{- end -}}

{{/*
Bundled-datastore dev/demo posture env (#1716). Auto-enables the app's
unencrypted-DB boot-guard escape hatch (TRUEPPM_ALLOW_UNENCRYPTED_DB) — but ONLY
for the exact dev/demo shape: the bundled PostgreSQL is in use AND a NetworkPolicy
is enforcing that only the API/worker pods can reach it.

Why this is needed: the chart-built bundled DATABASE_URL (trueppm.databaseUrl)
carries no sslmode — the bundled Postgres speaks plaintext on the pod network — so
settings.prod's #1550 boot guard would otherwise crash-loop a default
`helm install`. The safe reconciliation is to grant the escape hatch precisely
when the network layer already isolates that plaintext hop, NOT to train operators
to disable the check by hand.

Scope: this clears the #1550 DB-encryption guard ONLY. settings.prod has four
other import-time guards — SECRET_KEY, ALLOWED_HOSTS, the attachment-storage
choice, and INTEGRATION_ENCRYPTION_KEY — that no chart default can satisfy,
because their values are the operator's secrets. An install that supplies no
app-env source still crash-loops in the migrate init container; NOTES.txt says so
at install time.

Why it fails closed everywhere else:
  - External DB (postgresql.enabled=false): emits nothing, so the operator's
    DATABASE_URL must still carry sslmode=require — the #1550 guard stays live.
  - NetworkPolicy disabled: emits nothing, so a bundled plaintext DB on a flat pod
    network fails the guard, forcing transport security to be a deliberate choice.

Operator precedence: if .Values.env.TRUEPPM_ALLOW_UNENCRYPTED_DB is set, it is
rendered by trueppm.envVars and this helper stays silent, so the operator's value
wins and no duplicate env key is emitted.
*/}}
{{- define "trueppm.datastoreSecurityEnv" -}}
{{- if and .Values.postgresql.enabled .Values.networkPolicy.enabled (not (hasKey .Values.env "TRUEPPM_ALLOW_UNENCRYPTED_DB")) }}
- name: TRUEPPM_ALLOW_UNENCRYPTED_DB
  value: "true"
{{- end }}
{{- end -}}

{{/*
Resolve the PostgreSQL password (generate-if-unset), memoized.

Single source of truth = the chart-owned connection Secret. Resolution order:
  1. explicit `.Values.postgresql.auth.password`
  2. the password already persisted in the connection Secret (so repeat
     `helm upgrade` runs never churn the password and orphan the database PVC)
  3. a fresh `randAlphaNum 32`

The result is memoized on `.Values._resolved` so that every template that needs
it (the connection Secret, the subchart, the URL builders) sees the *same* value
within a single render. Without memoization each `randAlphaNum` call on a fresh
install would mint a different password per template, splitting the DB password
from the URL. Lookup keys off the connection Secret — not the subchart Secret —
because the connection Secret is the one object everything else derives from.
*/}}
{{- define "trueppm.postgresqlPassword" -}}
{{- if not .Values._resolved -}}
{{- $_ := set .Values "_resolved" dict -}}
{{- end -}}
{{- if not (hasKey .Values._resolved "pgPassword") -}}
{{- $pw := "" -}}
{{- if .Values.postgresql.auth.password -}}
{{- $pw = .Values.postgresql.auth.password -}}
{{- else -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace (include "trueppm.urlSecretName" .) -}}
{{- if and $existing $existing.data (index $existing.data "POSTGRES_PASSWORD") -}}
{{- $pw = index $existing.data "POSTGRES_PASSWORD" | b64dec -}}
{{- else -}}
{{- $pw = randAlphaNum 32 -}}
{{- end -}}
{{- end -}}
{{- $_ := set .Values._resolved "pgPassword" $pw -}}
{{- end -}}
{{- get .Values._resolved "pgPassword" -}}
{{- end -}}

{{/*
Resolve the Valkey password (generate-if-unset, memoized — same pattern as
PostgreSQL). Only meaningful when `.Values.valkey.auth.enabled` is true.
*/}}
{{- define "trueppm.valkeyPassword" -}}
{{- if not .Values._resolved -}}
{{- $_ := set .Values "_resolved" dict -}}
{{- end -}}
{{- if not (hasKey .Values._resolved "valkeyPassword") -}}
{{- $pw := "" -}}
{{- if .Values.valkey.auth.password -}}
{{- $pw = .Values.valkey.auth.password -}}
{{- else -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace (include "trueppm.urlSecretName" .) -}}
{{- if and $existing $existing.data (index $existing.data "valkey-password") -}}
{{- $pw = index $existing.data "valkey-password" | b64dec -}}
{{- else -}}
{{- $pw = randAlphaNum 32 -}}
{{- end -}}
{{- end -}}
{{- $_ := set .Values._resolved "valkeyPassword" $pw -}}
{{- end -}}
{{- get .Values._resolved "valkeyPassword" -}}
{{- end -}}

{{/*
Server-side DATABASE_URL, for storage in the chart-owned connection Secret. Built
from the resolved PostgreSQL password and the subchart's service fullname when the
bundled DB is enabled; falls back to an operator-supplied string
`.Values.env.DATABASE_URL` when postgresql.enabled is false (managed-DB /
production path). Never rendered into a Deployment in plaintext — it is stored
only in the connection Secret.

NOT called when the operator supplied the secretKeyRef map form: that URL lives in
their own Secret and the chart must not copy it (templates/secret.yaml guards on
trueppm.databaseUrlIsExternalRef). Calling it there would stringify the map into
`map[secretKeyRef:map[…]]`, which is exactly the crash-loop #2810 fixed.
*/}}
{{- define "trueppm.databaseUrl" -}}
{{- if .Values.postgresql.enabled -}}
{{- if hasKey (.Values.env | default dict) "DATABASE_URL" -}}
{{- fail "postgresql.enabled is true, so the chart builds DATABASE_URL from the bundled database's own generated credentials — env.DATABASE_URL would be silently ignored. Remove it, or set postgresql.enabled=false to point at a managed database." -}}
{{- end -}}
{{- $host := printf "%s-postgresql" .Release.Name -}}
{{- $u := .Values.postgresql.auth.username -}}
{{- $p := include "trueppm.postgresqlPassword" . -}}
{{- $db := .Values.postgresql.auth.database -}}
{{- printf "postgres://%s:%s@%s:5432/%s" $u $p $host $db -}}
{{- else -}}
{{- required "postgresql.enabled is false: set env.DATABASE_URL to your managed database URL" (index .Values.env "DATABASE_URL") -}}
{{- end -}}
{{- end -}}

{{/*
Server-side REDIS_URL, for storage in the chart-owned connection Secret. When the
bundled Valkey is enabled the host is derived from the subchart fullname (so it
stays correct on non-`trueppm` release names), and the password is interpolated
only when valkey.auth is enabled. Falls back to an operator-supplied string
`.Values.env.REDIS_URL` when valkey.enabled is false.

Not called for the secretKeyRef map form — same contract as trueppm.databaseUrl.
*/}}
{{- define "trueppm.redisUrl" -}}
{{- if .Values.valkey.enabled -}}
{{- if hasKey (.Values.env | default dict) "REDIS_URL" -}}
{{- fail "valkey.enabled is true, so the chart builds REDIS_URL from the bundled Valkey's own generated credentials — env.REDIS_URL would be silently ignored. Remove it, or set valkey.enabled=false to point at a managed Valkey/Redis." -}}
{{- end -}}
{{- $host := printf "%s-valkey-primary" .Release.Name -}}
{{- if (include "trueppm.valkeyReplicated" .) -}}
{{/* Replicated mode (#3404) has no single endpoint: there is no
     -valkey-primary Service, and every process connects through the Sentinels.
     Store the app's own default so settings' trueppm.valkey.W001 ("REDIS_URL
     set but ignored") stays quiet, as on the external-Sentinel path below. */}}
{{- printf "redis://redis:6379" -}}
{{- else if .Values.valkey.auth.enabled -}}
{{- printf "redis://:%s@%s:6379" (include "trueppm.valkeyPassword" .) $host -}}
{{- else -}}
{{- printf "redis://%s:6379" $host -}}
{{- end -}}
{{- else if (include "trueppm.valkeySentinelEnabled" .) -}}
{{/* Sentinel mode discovers the primary from the sentinels, so there is no
     single URL to supply. Emit the app's own default rather than requiring one;
     settings ignores REDIS_URL entirely when TRUEPPM_VALKEY_SENTINELS is set,
     and its trueppm.valkey.W001 check warns if a stale value is left behind. */}}
{{- printf "redis://redis:6379" -}}
{{- else -}}
{{- required "valkey.enabled is false: set env.REDIS_URL to your managed Valkey/Redis URL, or configure valkey.sentinel" (index .Values.env "REDIS_URL") -}}
{{- end -}}
{{- end -}}

{{/*
Whether external Valkey Sentinel is configured. Non-empty string = true (Helm's
truthiness convention for template output). Sentinel REPLACES the bundled pod, so
it is only honored when valkey.enabled is false — otherwise an operator who set
both would get a chart that renders bundled-pod credentials while the app talks
to a completely different cluster, with nothing to signal the mismatch.
*/}}
{{- define "trueppm.valkeyReplicated" -}}
{{- $repl := (.Values.valkey.replication | default dict) -}}
{{- if $repl.enabled -}}
{{- if not .Values.valkey.enabled -}}
{{- fail "valkey.replication.enabled is true but valkey.enabled is false. The replicated topology IS the bundled Valkey, run as several pods; turn valkey.enabled back on, or use valkey.sentinel to point at a Sentinel you run elsewhere." -}}
{{- end -}}
{{- if and .Values.valkey.sentinel .Values.valkey.sentinel.enabled -}}
{{- fail "valkey.replication.enabled and valkey.sentinel.enabled are both true. replication runs the chart's OWN Sentinels; valkey.sentinel points at external ones. Pick one." -}}
{{- end -}}
true
{{- end -}}
{{- end -}}

{{/*
TRUEPPM_VALKEY_SENTINELS for the replicated topology. Built by the subchart's own
helper (named templates are shared across a parent and its subcharts), handed
the subchart's view of the values, so the address list the clients get and the
one the bootstrap scripts walk cannot drift apart.
*/}}
{{- define "trueppm.valkeyReplicatedSentinels" -}}
{{- include "valkey.sentinelNodes" (dict "Values" .Values.valkey "Release" .Release) -}}
{{- end -}}

{{- define "trueppm.valkeySentinelEnabled" -}}
{{- if and (not .Values.valkey.enabled) .Values.valkey.sentinel .Values.valkey.sentinel.enabled -}}
{{- required "valkey.sentinel.enabled is true: set valkey.sentinel.nodes to a comma-separated host:port list" .Values.valkey.sentinel.nodes | trim | trunc 0 -}}
{{- required "valkey.sentinel.enabled is true: set valkey.sentinel.masterName to the name the sentinels monitor (e.g. mymaster)" .Values.valkey.sentinel.masterName | trim | trunc 0 -}}
true
{{- end -}}
{{- end -}}

{{/*
Non-secret Valkey Sentinel env for the API and worker containers. The two
passwords are deliberately NOT here — they go through the chart-owned connection
Secret via trueppm.valkeySentinelSecretEnv so they are never rendered in
plaintext into a Deployment manifest.
*/}}
{{- define "trueppm.valkeySentinelEnv" -}}
{{- if (include "trueppm.valkeyReplicated" .) }}
{{/* Replicated mode (#3404): the chart's own Sentinels. One credential covers
     the data nodes and the Sentinels, and it is the bundled Valkey's existing
     `valkey-password` key in the connection Secret, so this mode adds no Secret
     key of its own. */}}
- name: TRUEPPM_VALKEY_SENTINELS
  value: {{ include "trueppm.valkeyReplicatedSentinels" . | quote }}
- name: TRUEPPM_VALKEY_MASTER_NAME
  value: {{ include "valkey.masterName" . | quote }}
- name: TRUEPPM_VALKEY_USE_TLS
  value: "false"
{{- if .Values.valkey.auth.enabled }}
{{- range $var := list "TRUEPPM_VALKEY_PASSWORD" "TRUEPPM_VALKEY_SENTINEL_PASSWORD" }}
- name: {{ $var }}
  valueFrom:
    secretKeyRef:
      name: {{ include "trueppm.urlSecretName" $ }}
      key: valkey-password
{{- end }}
{{- end }}
{{- else if (include "trueppm.valkeySentinelEnabled" .) }}
- name: TRUEPPM_VALKEY_SENTINELS
  value: {{ .Values.valkey.sentinel.nodes | quote }}
- name: TRUEPPM_VALKEY_MASTER_NAME
  value: {{ .Values.valkey.sentinel.masterName | quote }}
{{/* `| default false` is reasoned safe (#4351 sweep): values.yaml's own
     default for this flag is already false, so clobbering an explicit
     `tls: false` back to false changes nothing. */}}
- name: TRUEPPM_VALKEY_USE_TLS
  value: {{ .Values.valkey.sentinel.tls | default false | quote }}
{{- if .Values.valkey.sentinel.password }}
- name: TRUEPPM_VALKEY_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "trueppm.urlSecretName" . }}
      key: TRUEPPM_VALKEY_PASSWORD
{{- end }}
{{- if .Values.valkey.sentinel.sentinelPassword }}
- name: TRUEPPM_VALKEY_SENTINEL_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "trueppm.urlSecretName" . }}
      key: TRUEPPM_VALKEY_SENTINEL_PASSWORD
{{- end }}
{{- end }}
{{- end -}}

{{/*
Boot-guard preflight for NOTES.txt (#2812).

settings.prod enforces four values at IMPORT time (packages/api/src/trueppm_api/
settings/prod.py): ALLOWED_HOSTS, SECRET_KEY, an attachment-storage choice, and
INTEGRATION_ENCRYPTION_KEY. gunicorn/uvicorn workers never run `manage.py check`,
so a missing value is not a warning — it raises at settings import and crash-loops
the pod, and because the migrate/bootstrap init containers import the same settings
the failure lands there first, before any app log an operator would think to read.

The chart cannot supply these (they are the operator's secrets) and cannot fail the
render on them either: an `envFrom` Secret's keys are invisible at render time, so
a hard render guard would block the correct configuration. The check is therefore
deliberately narrow — warn only when NO app-env source is configured at all:
`envFrom` is empty AND the key is absent from `.Values.env`. That is exactly the
shape every documented minimal install had, and it is unambiguously broken. A
notice that fires on a correctly-configured release is a notice nobody reads.

`len(envFrom) > 0` is a WEAK signal and #2879 is why: `envFrom` is a LIST, so a
values file that sets it REPLACES the operator's entry rather than appending to it.
A release whose only source became an unrelated Secret (the telemetry card used to
emit `envFrom: [{secretRef: {name: trueppm-otel-auth}}]`) still passes the length
test and still crash-loops. The chart cannot tell which Secret carries which key —
so instead of guessing, the quiet branch NAMES every source it is trusting and says
the list is replace-not-merge. An operator who lost `trueppm-env` can then see it
missing from a line they will actually read, which is the most the render can honestly do.

Factored out of NOTES.txt so the logic is reachable by `helm template` — see the
note at the top of NOTES.txt for why `helm install --dry-run` cannot test it.
*/}}
{{- define "trueppm.bootGuardNotice" -}}
{{- $env := .Values.env | default dict }}
{{- $envFrom := include "trueppm.envFromList" . | fromYamlArray }}
{{- $hasEnvFrom := gt (len $envFrom) 0 }}
{{- $sources := list }}
{{- range $envFrom }}
  {{- if .secretRef }}{{ $sources = append $sources (printf "Secret/%s" .secretRef.name) }}{{ end }}
  {{- if .configMapRef }}{{ $sources = append $sources (printf "ConfigMap/%s" .configMapRef.name) }}{{ end }}
{{- end }}
{{- $missing := list }}
{{- if not $hasEnvFrom }}
  {{- if not (hasKey $env "SECRET_KEY") }}{{ $missing = append $missing "SECRET_KEY" }}{{ end }}
  {{- if not (hasKey $env "ALLOWED_HOSTS") }}{{ $missing = append $missing "ALLOWED_HOSTS" }}{{ end }}
  {{- if not (hasKey $env "INTEGRATION_ENCRYPTION_KEY") }}{{ $missing = append $missing "INTEGRATION_ENCRYPTION_KEY" }}{{ end }}
  {{- if and (not (hasKey $env "TRUEPPM_DEFAULT_FILE_STORAGE")) (not (hasKey $env "TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE")) }}
    {{- $missing = append $missing "TRUEPPM_DEFAULT_FILE_STORAGE (+ TRUEPPM_S3_BUCKET_NAME) or TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true" }}
  {{- end }}
{{- end }}
{{- if $missing }}
##############################################################################
##  THIS RELEASE WILL NOT START — required application secrets are missing  ##
##############################################################################

No app-env source is configured: `envFrom` is empty and none of the required keys
are set under `env`. settings.prod validates these at import time, so the pod will
crash-loop in the `migrate` init container before the API ever runs.

Missing:
{{- range $missing }}
  - {{ . }}
{{- end }}

Fix it without reinstalling — create the Secret, then `helm upgrade` to reference it:

  kubectl create secret generic trueppm-env -n {{ .Release.Namespace }} \
    --from-literal=SECRET_KEY="$(openssl rand -base64 48)" \
    --from-literal=ALLOWED_HOSTS=trueppm.example.com \
    --from-literal=INTEGRATION_ENCRYPTION_KEY="$(python3 -c \
      'import base64,os;print(base64.urlsafe_b64encode(os.urandom(32)).decode())')" \
    --from-literal=TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true

  helm upgrade {{ .Release.Name }} <chart> -n {{ .Release.Namespace }} \
    --reuse-values --set appSecret.existingSecret=trueppm-env

appSecret.existingSecret is the chart's one application Secret contract (it reaches
every container that imports settings). A raw `--set 'envFrom[0].secretRef.name=...'`
also works, but envFrom is a list that another values file REPLACES wholesale.
Full key list: administration/secrets in the docs.

TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true keeps task attachments on the pod's
ephemeral disk — they are LOST on restart. For durable attachments set
TRUEPPM_DEFAULT_FILE_STORAGE=storages.backends.s3.S3Storage and
TRUEPPM_S3_BUCKET_NAME instead.

Full reference: packages/helm/README.md, "Required secrets (prod refuses to boot
without them)".
{{- else }}
Required application secrets: configured{{ if $hasEnvFrom }} via envFrom{{ end }}.
{{- if $hasEnvFrom }}
App-env sources this release trusts for SECRET_KEY, ALLOWED_HOSTS,
INTEGRATION_ENCRYPTION_KEY and the attachment-storage choice:
{{- range $sources }}
  - {{ . }}
{{- end }}
If a Secret you expected is NOT listed, a values file replaced the list: `envFrom`
is a list, so Helm REPLACES it wholesale instead of merging. Re-list every source
you need in one place. The chart cannot read a Secret's keys at render time, so this
list is the only check available before the pod starts.
{{- end }}
{{- if eq (include "trueppm.postgresqlMode" .) "external" }}
Using an external database — settings.prod refuses to boot unless env.DATABASE_URL
carries `sslmode=require` (or TRUEPPM_ALLOW_UNENCRYPTED_DB=true when TLS is
enforced at the network layer).
{{- end }}
{{- end }}
{{- end -}}

{{/*
Deprecation notice for per-feature *Secret values superseded by the application
Secret contract (ADR-1531). Only a value whose keys are IN the contract is an
alias: observability.otlp.headersSecret carries OTEL_EXPORTER_OTLP_HEADERS. It
still renders its secretKeyRef (an alias, not a removal), so setting it changes no
behavior; this notice is the only change. backup.s3.existingSecret,
pgbouncer.auth/tls.existingSecret and admin.existingSecret are NOT aliases: their
keys (AWS_*, userlist.txt, a TLS pair, the admin password) are read by a different
component and are not part of the contract, so folding them in would change
behavior.
*/}}
{{- define "trueppm.deprecatedSecretNotice" -}}
{{- if .Values.observability.otlp.headersSecret.name }}

!! DEPRECATED: observability.otlp.headersSecret (Secret {{ .Values.observability.otlp.headersSecret.name }}, key {{ .Values.observability.otlp.headersSecret.key | default "headers" }}) still works but will be removed.
!! Put OTEL_EXPORTER_OTLP_HEADERS in your application Secret and name it with
!! appSecret.existingSecret instead (administration/secrets).
{{- end }}
{{- end -}}

{{/*
Split-origin CSRF preflight notice (#3945).

CSRF_TRUSTED_ORIGINS is read by the API at settings/base.py:310
(env.list("CSRF_TRUSTED_ORIGINS", default=[])) and is required whenever the web
app's origin differs from the API's — the split-origin Ingress (app.example.com
+ api.example.com) an operator is most likely to build. It is harmless to leave
unset on this chart's default single-origin Ingress, so the notice must fire
ONLY when the two configured origins actually differ, never unconditionally
(the same "warn only on the broken shape" discipline as trueppm.bootGuardNotice
above and trueppm.portForwardHostNotice below).

The break this catches lands specifically on SSO, and only after the hard part
already worked: the IdP redirect completes, the callback validates the ID token
and sets the refresh cookie, and then the SPA's post-login refresh POST is
rejected 403 CSRF because the web origin is not in Django's trusted list. That
sequencing is why an operator who got this far is unlikely to guess
CSRF_TRUSTED_ORIGINS is the missing piece on their own.

Compares scheme+host (not the full origin string) so a trailing slash or an
explicit default port on only one side does not produce a false warning. Both
TRUEPPM_FRONTEND_BASE_URL and TRUEPPM_PUBLIC_API_BASE_URL must be a valid URL
for the comparison to mean anything — an operator who left one blank already
gets the boot-guard-adjacent silence documented on those keys in values.yaml,
not a second, contradictory notice here.
*/}}
{{- define "trueppm.csrfOriginNotice" -}}
{{- $env := .Values.env | default dict }}
{{- $frontend := "" }}
{{- $api := "" }}
{{- if hasKey $env "TRUEPPM_FRONTEND_BASE_URL" }}{{- $frontend = $env.TRUEPPM_FRONTEND_BASE_URL }}{{- end }}
{{- if hasKey $env "TRUEPPM_PUBLIC_API_BASE_URL" }}{{- $api = $env.TRUEPPM_PUBLIC_API_BASE_URL }}{{- end }}
{{- /* $env carries an empty-string default for CSRF_TRUSTED_ORIGINS, so hasKey
     is always true here — "unset" means falsy (missing OR ""), not absent. A
     secretKeyRef map is truthy, so referencing it via a Secret still silences
     the notice, same as a literal string would. */}}
{{- if and $frontend $api (not $env.CSRF_TRUSTED_ORIGINS) }}
{{- $frontendUrl := urlParse $frontend }}
{{- $apiUrl := urlParse $api }}
{{- $frontendOrigin := printf "%s://%s" $frontendUrl.scheme $frontendUrl.host }}
{{- $apiOrigin := printf "%s://%s" $apiUrl.scheme $apiUrl.host }}
{{- if ne $frontendOrigin $apiOrigin }}

!! TRUEPPM_FRONTEND_BASE_URL ({{ $frontend }}) and TRUEPPM_PUBLIC_API_BASE_URL
!! ({{ $api }}) are different origins, and env.CSRF_TRUSTED_ORIGINS is unset.
!! SSO login will complete and set the refresh cookie, then the SPA's
!! post-login refresh request will fail with a 403 CSRF error. From 0.5,
!! password sign-in applies the same check and is refused too. Set:
!!
!!   env.CSRF_TRUSTED_ORIGINS: "{{ $frontend }}"
!!
!! (comma-separate more than one web origin.)
{{- end }}
{{- end }}
{{- end -}}

{{/*
FRONTEND_BASE_URL notice (#4188).

Every workspace-invite email the celery worker sends builds its accept link from
env.TRUEPPM_FRONTEND_BASE_URL (packages/api/src/trueppm_api/apps/workspace/
tasks.py::_render_invite_email). When it is unset, that email omits the link
entirely (there is no relative-path fallback a mail client can follow) and tells
the recipient to ask the admin to fix the setting and resend — but the admin who
never sees this notice will not know to. A hard `fail` is deliberately NOT used
here, unlike the DATABASE_URL/REDIS_URL render guards: this is a legitimate
zero-config default (a single-origin dev/demo install has no other public origin
to name), and failing the render would break every documented minimal-install
path the same way an early values-prod.yaml draft did for the Ingress fields
(see the file header). A NOTES.txt warning is the same "warn only on the broken
shape" posture as trueppm.csrfOriginNotice above.
*/}}
{{- define "trueppm.frontendBaseUrlNotice" -}}
{{- $env := .Values.env | default dict }}
{{- $frontend := "" }}
{{- if hasKey $env "TRUEPPM_FRONTEND_BASE_URL" }}{{- $frontend = $env.TRUEPPM_FRONTEND_BASE_URL }}{{- end }}
{{- if not $frontend }}

!! TRUEPPM_FRONTEND_BASE_URL is not set. Workspace-invite emails cannot include
!! an accept link without it — an invited user has no account yet and no other
!! way to reach the link, so any invite sent while this is unset must be
!! resent once it is fixed. Password-reset, export-ready, and
!! mention-notification emails also degrade to plain prose instead of a
!! clickable link. Set:
!!
!!   env.TRUEPPM_FRONTEND_BASE_URL: "https://{{ if and .Values.route.enabled .Values.route.host }}{{ .Values.route.host }}{{ else if .Values.ingress.hosts }}{{ (first .Values.ingress.hosts).host }}{{ else }}trueppm.example.com{{ end }}"
{{- end }}
{{- end -}}

{{/*
Host header for the api container's HTTP probes (#3183).

kubelet connects to a probe by POD IP, so without an explicit Host header it
sends `Host: <podIP>:8000`. Django validates that against ALLOWED_HOSTS *before*
any view runs — in HttpRequest.get_host(), which no SECURE_REDIRECT_EXEMPT entry
reaches — so a correct, documented `ALLOWED_HOSTS=trueppm.example.com` makes
/readyz return 400 DisallowedHost. The pod never turns Ready, the Service never
gets an endpoint, and the Ingress serves 503 with nothing in the output naming
ALLOWED_HOSTS.

Resolution order (#3237):

  1. an explicit probes.api.hostHeader — always wins;
  2. the first ingress host, but ONLY when ingress.enabled is true (the name the
     operator already had to put in ALLOWED_HOSTS to serve traffic at all);
  3. otherwise the api Service's own DNS name.

Step 2 must test ingress.enabled and not just ingress.hosts. `ingress.enabled:
false` is the chart DEFAULT, while ingress.hosts ships populated with the
placeholder `trueppm.example.com` — so reading hosts alone stamped that example
name onto the probes of every no-Ingress install, which is #3183's mechanism
left in place on the path most operators actually take. Nothing accepts it: the
chart's own values-demo.yaml documents ALLOWED_HOSTS=demo.example.com, so both
probes 400 and the pod never turns Ready.

Step 3 is the api Service name because that is a name the pod genuinely accepts:
it is already the one the README, values-prod.yaml and the deployment guide tell
operators to put in ALLOWED_HOSTS for `helm test`, whose Job curls exactly this
DNS name. Emitting NO header would be worse than useless here — kubelet would
fall back to `Host: <podIP>:8000`, and a pod IP is never in ALLOWED_HOSTS.
*/}}
{{- define "trueppm.probeHostHeader" -}}
{{- if .Values.probes.api.hostHeader -}}
{{- .Values.probes.api.hostHeader -}}
{{- else if and .Values.ingress.enabled .Values.ingress.hosts -}}
{{- (first .Values.ingress.hosts).host | default "" -}}
{{- else if and .Values.route.enabled .Values.route.host -}}
{{- .Values.route.host -}}
{{- else -}}
{{- printf "%s-api" (include "trueppm.fullname" .) -}}
{{- end -}}
{{- end -}}

{{/*
Port-forward ALLOWED_HOSTS notice (#3238).

With ingress.enabled=false — the chart DEFAULT — the port-forward command in
NOTES.txt is the only route into the app. The web tier's nginx proxies /api/ with
`proxy_set_header Host $host`, so Django receives `Host: localhost`, not the
operator's public hostname.

Omitting localhost fails in the most misleading way available: nginx serves the
SPA document and its JS bundles off disk without ever touching Django, so the app
RENDERS, and then every /api/v1/... XHR answers 400 DisallowedHost. It looks like
a broken build, and nothing in the response names ALLOWED_HOSTS.

Lives in a named helper rather than inline in NOTES.txt for the same reason
trueppm.bootGuardNotice does: `helm install --dry-run` needs a reachable cluster
even with --dry-run=client, so the gate cannot render NOTES.txt directly. A
helper can be rendered offline through a throwaway probe template, which is what
scripts/helm-structure-check.sh does.
*/}}
{{- define "trueppm.portForwardHostNotice" -}}
{{- if .Values.web.enabled }}
!! ALLOWED_HOSTS must contain `localhost` before this works.
!! The web tier's nginx proxies /api/ with `Host $host`, so Django sees
!! `Host: localhost` — not your public hostname. If it is missing, the page
!! and its JS load fine (nginx serves those off disk without touching Django)
!! and then EVERY /api/v1/... call answers 400 DisallowedHost. The app looks
!! broken and nothing in the response names ALLOWED_HOSTS.
{{- else }}
!! ALLOWED_HOSTS must contain `localhost` before this works — you are calling
!! the API directly as http://localhost:8080, so Django sees `Host: localhost`
!! and answers 400 DisallowedHost if it is not listed.
{{- end }}
{{- end -}}

{{/*
Interactive demo read-only mode (ADR-1197, #3925).

`trueppm.demoReadOnly` renders the string "true" when DemoReadOnlyMiddleware must be
armed, and the empty string otherwise. Two switches arm it: the share-link demo
(`demo.enabled`, which has done so since #3932) and the interactive demo
(`demo.interactive`). They are independent — `enabled` must not imply `interactive`,
because the share-link demo publishes no login and its rendered manifests are
asserted unchanged by CI.

Callers must compare against the literal string, e.g. `{{ if include
"trueppm.demoReadOnly" . }}`. The env value itself is the literal "true" rather than
a Go bool piped through `| quote`: parse_demo_read_only accepts only specific words
and REFUSES TO BOOT on anything else, so "the value happens to render as true" is not
good enough.
*/}}
{{- define "trueppm.demoReadOnly" -}}
{{- if or .Values.demo.enabled .Values.demo.interactive -}}true{{- end -}}
{{- end -}}

{{/*
TRUEPPM_DEMO_READ_ONLY env entry (#3925).

Must reach EVERY container and initContainer that imports settings.prod, not just
the api container that serves HTTP through DemoReadOnlyMiddleware — same reasoning
as trueppm.mediaEnv below (#3184), and the exact bug #3932 shipped once already:
"a chart that rendered demo mode correctly and set the variable nowhere"
(templates/tests/demo-read-only.yaml). The attachment-storage boot guard (#775)
now accepts writes_disabled=DEMO_READ_ONLY as proof no request can reach storage
(security_checks.validate_attachment_storage); every process that imports
settings.prod evaluates that guard at import time regardless of whether it ever
serves HTTP, so migrate/bootstrap/collectstatic/celery-worker/celery-beat each need
this env var just as much as the api container does, or they crash-loop on
"Refusing to start: Task attachments use local filesystem storage" before
DemoReadOnlyMiddleware is ever relevant to them.

Included from trueppm.appEnv (api container + celery-worker + celery-beat); the
three api/deployment.yaml initContainers include it directly, matching how they
already include trueppm.mediaEnv directly instead of the full appEnv bundle.
*/}}
{{- define "trueppm.demoReadOnlyEnv" -}}
{{- if include "trueppm.demoReadOnly" . }}
- name: TRUEPPM_DEMO_READ_ONLY
  value: "true"
{{- end -}}
{{- end -}}

{{/*
Render-time guards for the interactive demo (ADR-1197 D5/D6, #3925).

Included from templates/api/deployment.yaml, which renders on every install, so the
guards cannot be skipped by turning another component off. Nothing is emitted on the
happy path — every branch either fails the render or produces no output.
*/}}
{{- define "trueppm.demoGuards" -}}
{{- $hint := .Values.demo.loginHint | default dict -}}
{{- $hintSet := or ($hint.username | default "") ($hint.password | default "") -}}
{{- /*
  The inverse of the obvious check, and the more important direction: a login hint on
  an instance whose write fence is OFF publishes a WORKING credential to a writable
  deployment. A missing hint only breaks a demo; this one hands the internet an
  account. Fail the render rather than letting an operator discover it in production.
*/ -}}
{{- if and $hintSet (not (include "trueppm.demoReadOnly" .)) -}}
{{- fail "demo.loginHint is set but neither demo.interactive nor demo.enabled is true, so TRUEPPM_DEMO_READ_ONLY is not rendered and DemoReadOnlyMiddleware is off. That combination publishes a working login to a WRITABLE instance. Set demo.interactive=true, or clear demo.loginHint." -}}
{{- end -}}
{{- /*
  The quieter half of the same mistake: with demo.enabled on and demo.interactive
  off, the fence IS armed, so the guard above does not fire — and nothing reads
  demo.loginHint, so the operator gets a demo with no login and no diagnostic. An
  inert credential is not dangerous, but silence about it is how an operator
  concludes the mode is broken rather than unconfigured.
*/ -}}
{{- if and $hintSet (not .Values.demo.interactive) -}}
{{- fail "demo.loginHint is set but demo.interactive is false, so nothing reads it: the seed enables no account and the login page is shown no credential. demo.enabled alone is the SHARE-LINK demo, which publishes no login. Set demo.interactive=true, or clear demo.loginHint." -}}
{{- end -}}
{{- /*
  The external access gate's disclosure (#3969, ADR-1197 D8 resolution).

  Same shape of failure as the loginHint guards above, for the same reason: a value
  that nothing reads is a disclosure the operator BELIEVES they made and did not. The
  api Deployment renders these only inside the demoReadOnly branch, and the edition
  endpoint emits the field only while demo_read_only is true, so a provider declared
  with the fence off is silently inert — and a silently inert privacy disclosure is
  worse than an absent one, because the operator has stopped looking.
*/ -}}
{{- $gate := .Values.demo.accessGate | default dict -}}
{{- $gateProvider := $gate.provider | default "" | toString -}}
{{- $gatePrivacyUrl := $gate.privacyUrl | default "" | toString -}}
{{- if and $gateProvider (not (include "trueppm.demoReadOnly" .)) -}}
{{- fail "demo.accessGate.provider is set but neither demo.enabled nor demo.interactive is true, so TRUEPPM_DEMO_ACCESS_GATE_PROVIDER is not rendered and GET /api/v1/edition/ emits no disclosure. The notice you think you published does not exist. Turn the demo on, or clear demo.accessGate.provider." -}}
{{- end -}}
{{- if and $gatePrivacyUrl (not $gateProvider) -}}
{{- fail "demo.accessGate.privacyUrl is set but demo.accessGate.provider is empty. The link is an attribute of a declared gate, not a disclosure on its own — nothing renders it without a provider to name. Set demo.accessGate.provider, or clear privacyUrl." -}}
{{- end -}}
{{- if $gateProvider -}}
{{- /*
  The provider name is published copy rendered into a pre-auth page, and the URL
  becomes an href there. Constrain both at RENDER time rather than sanitizing at use
  — the same line demo.loginHint and demo.shareToken draw. The API refuses a
  non-https URL at boot as well (#3997); this is the earlier and louder of the two.
*/ -}}
{{- if not (regexMatch "^[A-Za-z0-9 .,'()&/_-]{1,60}$" $gateProvider) -}}
{{- fail "demo.accessGate.provider may contain only letters, digits, spaces and . , ' ( ) & / _ - (max 60 chars). It is published as-is on the login page — e.g. \"Cloudflare Access\"." -}}
{{- end -}}
{{- if and $gatePrivacyUrl (not (regexMatch "^https://[A-Za-z0-9._~:/?#@!$&'()*+,;=%-]{1,500}$" $gatePrivacyUrl)) -}}
{{- fail "demo.accessGate.privacyUrl must be an https:// URL (max 500 chars). It is rendered as a link on the pre-auth login page, so any other scheme -- including plain http:// -- is refused rather than escaped at use." -}}
{{- end -}}
{{- end -}}
{{- if .Values.demo.interactive -}}
{{- if not (and ($hint.username | default "") ($hint.password | default "")) -}}
{{- fail "demo.interactive is true but demo.loginHint.username / demo.loginHint.password are not both set. The interactive demo IS a published login — without one the login page has nothing to show, the seed enables no account, and the demo verification hook fails. Set both to the credential you intend to publish; the username must name an account the loaded sample seeds (atlas-visitor for the bundled Atlas pack)." -}}
{{- end -}}
{{- /*
  Both halves are interpolated into a JSON body inside the verification hook's shell
  command, and into env values. Constrain them to what a username and a demo password
  legitimately need, so neither can close a quote and inject a command — the same
  "fail the render, never sanitize at use" line demo.shareToken draws (#3911).
*/ -}}
{{- if not (regexMatch "^[A-Za-z0-9._@+-]{1,150}$" ($hint.username | toString)) -}}
{{- fail "demo.loginHint.username may contain only letters, digits and . _ @ + - (max 150 chars). It is interpolated into the demo verification hook's request body." -}}
{{- end -}}
{{- if not (regexMatch "^[A-Za-z0-9._@+~!*=:,;?-]{8,128}$" ($hint.password | toString)) -}}
{{- fail "demo.loginHint.password must be 8-128 characters of letters, digits and . _ @ + ~ ! * = : , ; ? - (no quotes, spaces, backslashes or $). It is interpolated into the demo verification hook's request body, and it is published, so it must be unguessable but shell-inert." -}}
{{- end -}}
{{- /*
  ADR-1197 D5, fail-fast at install time. `--with-personas` passwords EVERY persona
  in the pack with one shared secret and refuses only staff/superuser rows, so a
  persona holding project or program OWNER/ADMIN gets it too. TRUEPPM_DEMO_PASSWORD
  is that flag's env-side half; its presence here means someone intends the persona
  path in the one mode where a published password must open exactly one unprivileged
  account. load_sample_project refuses the flag itself at runtime — this refuses the
  intent minutes earlier, before anything is deployed.
*/ -}}
{{- if (.Values.env | default dict).TRUEPPM_DEMO_PASSWORD -}}
{{- fail "demo.interactive is true and env.TRUEPPM_DEMO_PASSWORD is set. That variable is the persona-login password: load_sample_project --with-personas gives it to EVERY persona in the sample and refuses only staff/superuser rows, so personas holding OWNER/ADMIN receive it as well. A published demo credential must open exactly one unprivileged account — use demo.loginHint, and remove env.TRUEPPM_DEMO_PASSWORD (ADR-1197 D5)." -}}
{{- end -}}
{{- /*
  ADR-1197 D2 already refuses the upload (TaskAttachmentViewSet's create is a
  POST, not in ALLOWED_WRITES). This is defence in depth for a hypothetical D2
  hole: the api pod gets no writable media path in this mode at all, so an
  upload that somehow got past the fence has nowhere to land. Fail the render
  rather than let the two flags silently coexist — persistence.media.enabled
  mounts a PersistentVolumeClaim at trueppm.mediaVolumeMount, which every
  container importing Django settings gets (see the comment above
  trueppm.mediaClaimName), so this checks the one values key that controls it.
*/ -}}
{{- if .Values.persistence.media.enabled -}}
{{- fail "demo.interactive is true and persistence.media.enabled is true. This mode must give the api pod NO writable media path (ADR-1197 D2 defence in depth) — set persistence.media.enabled=false. Durable attachments are not needed here: the bundled Atlas seed's TaskAttachment rows are external_url-only, not uploaded files." -}}
{{- end -}}
{{- /*
  ADR-1197 D7's egress NetworkPolicy (templates/networkpolicy.yaml) allows only
  DNS and the IN-CLUSTER datastores — it has no rule for a managed/external
  Postgres or Valkey, because the chart cannot know that endpoint at render
  time. Rendering it against a managed datastore would silently cut the api and
  worker pods off from their own database. Only checked when networkPolicy is
  actually enabled; an operator who has turned that off has already opted out
  of chart-rendered egress control and restricts it at the platform layer instead.
*/ -}}
{{- if and .Values.networkPolicy.enabled (or (not .Values.postgresql.enabled) (not .Values.valkey.enabled)) -}}
{{- fail "demo.interactive and networkPolicy.enabled are both true, but postgresql.enabled and/or valkey.enabled is false. ADR-1197 D7's egress policy for this mode allows only DNS and the chart's OWN bundled datastore pods — it has no rule for a managed/external database, so rendering it here would cut the api and worker pods off from their own datastore. Either enable the bundled postgresql/valkey subcharts, or set networkPolicy.enabled=false and restrict egress at the platform layer instead." -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
TRUEPPM_DEMO_LOGIN_HINT (#3925, read by #3926).

MUST be `username:password` — parse_demo_login_hint (core/demo_read_only.py) splits
on the FIRST colon and raises ImproperlyConfigured on anything else, refusing to
boot. #3926 parses this at settings-import time into DEMO_LOGIN_HINT (a
{"username", "password"} dict), which urls.py then re-serializes as the structured
`demo_login_hint` field on GET /api/v1/edition/ — the web app builds its own display
text from those two fields; nothing reads this env var as display text directly, so
the chart does not own that format and must not assemble one here. A prior version
of this define rendered "%s / %s" on exactly that (stale) assumption, which meant
demo.interactive could never actually boot with a login hint set — it always hit
this guard's refusal, just never surfaced until #3925's own boot-guard fixes let the
pod get far enough to reach it.
*/}}
{{- define "trueppm.demoLoginHint" -}}
{{- printf "%s:%s" (include "trueppm.demoLoginUsername" .) (include "trueppm.demoLoginPassword" .) -}}
{{- end -}}

{{/*
The published demo credential's two halves, nil-safe (#3925).

Templates must NOT dereference `.Values.demo.loginHint.username` directly:
`--set demo.loginHint=null` then dies with a raw Go nil-pointer error from whichever
template happens to render first, burying trueppm.demoGuards' crafted message. These
resolve through `| default dict`, so the guard is always the thing that speaks.
*/}}
{{- define "trueppm.demoLoginUsername" -}}
{{- ((.Values.demo.loginHint | default dict).username | default "") -}}
{{- end -}}
{{- define "trueppm.demoLoginPassword" -}}
{{- ((.Values.demo.loginHint | default dict).password | default "") -}}
{{- end -}}

{{/*
The chart's default networkPolicy.ingressControllerSelector, as JSON. Used to
tell "left at the default" from "set by the operator", which is what decides
whether the k3s/RKE2 kube-system peer is added and whether the transition guard
below fires. scripts/helm-structure-check.sh asserts it still equals the
default in values.yaml, so the two cannot drift apart.
*/}}
{{- define "trueppm.defaultIngressControllerSelectorJson" -}}
{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"ingress-nginx"}},"podSelector":{}}
{{- end -}}

{{- define "trueppm.ingressControllerSelectorIsDefault" -}}
{{- if eq (toJson (.Values.networkPolicy.ingressControllerSelector | default dict)) (include "trueppm.defaultIngressControllerSelectorJson" .) -}}true{{- end -}}
{{- end -}}

{{/*
The NetworkPolicyPeer list the api/web ingress policies admit for the ingress
controller, as YAML list items. The operator's selector is rendered verbatim so
any peer shape works, including the ipBlock a cloud load balancer needs.

k3s and RKE2 run their bundled controller (Traefik, rke2-ingress-nginx) in
kube-system, not in an ingress-nginx namespace, and both enforce NetworkPolicy
out of the box, so the bare default blackholed them (#4000). While the selector
is still the default on either distribution, kube-system is admitted too. That
is looser than naming the controller pod, but the controller's pod labels vary
by version, and a guess that misses reproduces the outage. The distribution is
read from the version string (v1.30.4+k3s1, v1.30.4+rke2r1). `helm template`
reports a generic version, so offline renders never add this peer.

An empty result would render `from:` with no peers, which Kubernetes reads as
"allow from anywhere". An empty selector therefore refuses to render.
*/}}
{{- define "trueppm.ingressControllerPeers" -}}
{{- $sel := .Values.networkPolicy.ingressControllerSelector | default dict -}}
{{- if not $sel -}}
{{- fail "networkPolicy.ingressControllerSelector is empty. An empty peer list would admit ingress from anywhere, so the chart refuses to render. Set it to your ingress controller's NetworkPolicyPeer, or set networkPolicy.enabled=false." -}}
{{- end -}}
- {{- toYaml $sel | nindent 2 }}
{{- $kv := .Capabilities.KubeVersion.Version -}}
{{- if and (include "trueppm.ingressControllerSelectorIsDefault" .) (or (contains "+k3s" $kv) (contains "+rke2" $kv)) }}
- namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: kube-system
{{- end -}}
{{- end -}}

{{/*
Refuse the one `helm upgrade` that first introduces the app-tier ingress
policies while the ingress-controller selector is an unconfirmed default (#4000).

Before #3850 the chart rendered no policy for the api/web pods. An upgrade that
adds one on a cluster whose controller does not match the default takes a
working site offline, and nothing reports it: the pods stay Ready and the
policy applies cleanly. Failing the render is the only point at which the
operator is still reading output.

"First introduces" means the release is being upgraded and the api-ingress
policy does not exist yet. That lookup is namespace-scoped, like the
Secret lookups above, so it needs no extra RBAC. It returns empty under
`helm template` and client-side `--dry-run`. `helm template` never sets
IsUpgrade, so offline renders are unaffected, but a client-side
`helm upgrade --dry-run` fires the guard. Use `--dry-run=server` for an
accurate preview. Tools that render with `helm template` and apply the result
themselves (Argo CD) never reach this guard; the upgrade notes cover them.
*/}}
{{- define "trueppm.networkPolicyTransitionGuard" -}}
{{- if and .Release.IsUpgrade (not .Values.networkPolicy.ingressControllerConfirmed) (include "trueppm.ingressControllerSelectorIsDefault" .) -}}
{{- $existing := lookup "networking.k8s.io/v1" "NetworkPolicy" .Release.Namespace (printf "%s-api-ingress" (include "trueppm.fullname" .)) -}}
{{- if not $existing -}}
{{- fail "\n\nThis upgrade adds default-deny ingress NetworkPolicies to the api and web pods. They admit traffic only from the ingress controller named by networkPolicy.ingressControllerSelector. That selector is still the chart default (a namespace called ingress-nginx). If your controller runs somewhere else -- including a tunnel client such as cloudflared, which is not an ingress controller at all and does not run in ingress-nginx -- this upgrade would cut off all traffic to the site. Choose one:\n\n  - your controller really is in the ingress-nginx namespace:\n      --set networkPolicy.ingressControllerConfirmed=true\n  - it runs elsewhere (k3s Traefik and RKE2 run in kube-system; a tunnel such as Cloudflare Tunnel runs wherever you deployed cloudflared):\n      --set-json 'networkPolicy.ingressControllerSelector={\"namespaceSelector\":{\"matchLabels\":{\"kubernetes.io/metadata.name\":\"<your-tunnel-or-controller-namespace>\"}},\"podSelector\":{}}'\n  - add the policies later:\n      --set networkPolicy.enabled=false\n\nPrometheus or Blackbox scrapes of the api from another namespace also need networkPolicy.monitoringSelector.\nSee https://docs.trueppm.com/getting-started/upgrade/ (#4000).\n" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Refuse a FRESH install too, for the two documented exposure paths that never go
through an in-cluster ingress controller at all (#4003): the demo's Cloudflare
Tunnel (values-demo.yaml's EXPOSURE block, ADR-0658 D9) and a LoadBalancer/
NodePort web Service (the fix templates/api/service.yaml's own refusal points
operators toward). trueppm.networkPolicyTransitionGuard above only fires on an
UPGRADE that first introduces the policy — it has nothing to compare against on
a fresh install, so a brand-new demo release sailed straight past it: pods Ready,
`helm test` green (the probe and the test Pod are both in-cluster), and the
public tunnel got nothing, because ingressControllerSelector's default (an
ingress-nginx namespace) does not match a tunnel client's namespace or a
LoadBalancer/NodePort's client/node-IP traffic.

Scoped narrowly so the chart's actual default (ClusterIP + port-forward, no
chart-rendered Ingress) adds no friction: this only fires when the chart
renders NO Ingress of its own (ingress.enabled=false -- an Ingress-fronted
release already has a real controller-selector story and is covered by the
guard above on upgrade) AND the selector is still the untouched chart default
AND the operator has not confirmed it AND EITHER demo.enabled is true OR
service.web.type is LoadBalancer/NodePort. It fires on every render meeting
that condition, install or upgrade, unlike the transition guard's fire-once
lookup -- there is no "transition" here to have already happened.

No second values key: networkPolicy.ingressControllerSelector is already
rendered verbatim (trueppm.ingressControllerPeers) into BOTH the api and web
ingress policies, so pointing it at the tunnel's namespace, or at an ipBlock
naming a load balancer's or node's source range, satisfies this the same way
it satisfies the guard above -- setting it once covers both. ingressController-
Confirmed remains the "I have reviewed this and it is fine" escape hatch.
*/}}
{{- define "trueppm.webExposureNetworkPolicyGuard" -}}
{{- if and .Values.networkPolicy.enabled (not .Values.ingress.enabled) (not .Values.networkPolicy.ingressControllerConfirmed) (include "trueppm.ingressControllerSelectorIsDefault" .) -}}
{{- $webType := ((.Values.service.web | default dict).type | default "ClusterIP") -}}
{{- if .Values.demo.enabled -}}
{{- fail "\n\nnetworkPolicy.enabled is true, no Ingress is rendered (ingress.enabled=false), demo.enabled is true, and networkPolicy.ingressControllerSelector is still the chart default (a namespace called ingress-nginx). The documented way to expose this mode is a tunnel -- Cloudflare Tunnel is the one the chart's docs name, ADR-0658 D9 -- pointed at svc/<release>-trueppm-web, with the tunnel client running wherever the operator deployed it, which is not an ingress-nginx namespace. The default peer admits none of that traffic: the web pod stays Ready and `helm test` still passes while every request the tunnel forwards is silently dropped. Choose one:\n\n  - set the selector to the namespace your tunnel (e.g. cloudflared) runs in:\n      --set-json 'networkPolicy.ingressControllerSelector={\"namespaceSelector\":{\"matchLabels\":{\"kubernetes.io/metadata.name\":\"<your-tunnel-namespace>\"}},\"podSelector\":{}}'\n  - you really do have an in-cluster ingress-nginx controller fronting this release:\n      --set networkPolicy.ingressControllerConfirmed=true\n  - add the policy later:\n      --set networkPolicy.enabled=false\n\nSee https://docs.trueppm.com/administration/helm-values/#public-read-only-demo-mode (#4003).\n" -}}
{{- end -}}
{{- if or (eq $webType "LoadBalancer") (eq $webType "NodePort") -}}
{{- fail (printf "\n\nnetworkPolicy.enabled is true, no Ingress is rendered (ingress.enabled=false), service.web.type is %s, and networkPolicy.ingressControllerSelector is still the chart default (a namespace called ingress-nginx). A %s web Service is reached directly from client or node IPs, not from a pod in an ingress controller's namespace, so the default peer admits none of that traffic: the web pod stays Ready while every external request is silently dropped. Choose one:\n\n  - add an ipBlock/source-range peer naming the load balancer's or node's addresses (rendered verbatim into the same policy the ingress-controller peer uses):\n      --set-json 'networkPolicy.ingressControllerSelector={\"namespaceSelector\":null,\"podSelector\":null,\"ipBlock\":{\"cidr\":\"<your-source-cidr>\"}}'\n  - confirm the default is deliberate (e.g. a service mesh or an external firewall already restricts this Service):\n      --set networkPolicy.ingressControllerConfirmed=true\n  - add the policy later:\n      --set networkPolicy.enabled=false\n\nSee https://docs.trueppm.com/administration/helm-values/#network-and-pod-security (#4003).\n" $webType $webType) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Security response header `add_header` lines for the production web nginx
server block (#2849, #4350), factored out of templates/web/configmap.yaml's
production branch so the Cache-Control locations #4350 added — the SPA shell
exact-match, the hashed-assets hit, and its 404 named location — can repeat
the SAME conditional header set rather than hand-duplicating the five
`with`-blocks three more times. nginx's `add_header` is replace-not-merge per
location: a location that sets its own Cache-Control silently drops every
server-level header unless it repeats them (the trap #2849's /assets/ block
sidestepped by adding no `add_header` there at all — the moment a location
DOES need one, this is what fills in the rest).

Emits bare, unindented `add_header` lines (or nothing, per header, when that
knob is empty) — the caller supplies indentation with `nindent`. Takes the
chart root context (pass `$`, not `.`, from inside a `with`/`range`).
*/}}
{{- define "trueppm.webSecurityHeaderAddLines" -}}
{{- if .Values.web.securityHeaders.enabled -}}
{{- with .Values.web.securityHeaders.frameOptions -}}
add_header X-Frame-Options        "{{ . }}" always;
{{ end -}}
{{- with .Values.web.securityHeaders.contentTypeOptions -}}
add_header X-Content-Type-Options "{{ . }}" always;
{{ end -}}
{{- with .Values.web.securityHeaders.permissionsPolicy -}}
add_header Permissions-Policy     "{{ . }}" always;
{{ end -}}
{{- with .Values.web.securityHeaders.referrerPolicy -}}
add_header Referrer-Policy        "{{ . }}" always;
{{ end -}}
{{- with .Values.web.securityHeaders.contentSecurityPolicy -}}
add_header Content-Security-Policy "{{ . | trim | replace "\n" " " }}" always;
{{ end -}}
{{- with .Values.web.securityHeaders.strictTransportSecurity -}}
add_header Strict-Transport-Security "{{ . }}" always;
{{ end -}}
{{- end -}}
{{- end -}}

{{/*
Web-tier nginx proxy trust (#2592, #2593) — rendered at http scope at the top of
every branch of templates/web/configmap.yaml, so all three server blocks agree on
who the client is and what scheme it used.

With web.realIpFrom EMPTY (the default) this renders exactly the map the chart
has shipped since #3522/#4426: an incoming X-Forwarded-Proto is passed through
whenever one is present, falling back to $scheme. That is only sound while the
proxy in front is the sole way in, because the header is otherwise spoofable.

With web.realIpFrom SET, the named CIDRs become the trusted proxies:
- `set_real_ip_from` + `real_ip_header X-Forwarded-For` + `real_ip_recursive on`
  rewrite $remote_addr to the first untrusted address in the chain — the real
  client — so web.adminAccess.allowCIDRs, the admin limit_req bucket, and the
  X-Real-IP / X-Forwarded-For sent to Django all see the client rather than the
  ingress controller pod.
- X-Forwarded-Proto is passed through ONLY when the connection's immediate peer
  ($realip_remote_addr, the address before the rewrite) is one of those CIDRs;
  from anyone else it is replaced by $scheme, so a client that reaches the web
  Service directly cannot claim "https".
*/}}
{{- define "trueppm.web.proxyTrust" -}}
{{- $cidrs := .Values.web.realIpFrom | default list -}}
{{- range $cidrs }}
{{- if not (regexMatch "^[0-9a-fA-F:.]+(/[0-9]{1,3})?$" (toString .)) }}
{{- fail (printf "web.realIpFrom entry %q is not an IP address or CIDR (#2592)" .) }}
{{- end }}
{{- $s := toString . }}
{{- if contains "/" $s }}
{{- $parts := splitList "/" $s }}
{{- $bits := atoi (index $parts 1) }}
{{- $min := 8 }}
{{- if contains ":" $s }}{{- $min = 16 }}{{- end }}
{{- if lt $bits $min }}
{{- fail (printf "web.realIpFrom entry %q is too broad (prefix /%d is shorter than the minimum /%d for this address family). Trusting every peer (0.0.0.0/0, ::/0) lets any client forge X-Forwarded-For, which defeats web.adminAccess.allowCIDRs and the admin rate limit, and forge X-Forwarded-Proto. Name only your ingress controller's or load balancer's CIDR (#2592)" $s $bits $min) }}
{{- end }}
{{- end }}
{{- end }}
{{- if and .Values.web.adminAccess.enabled .Values.web.adminAccess.allowCIDRs (or .Values.ingress.enabled .Values.route.enabled) (not $cidrs) }}
{{- fail "web.adminAccess.allowCIDRs is set with ingress.enabled or route.enabled but web.realIpFrom is empty. Behind an Ingress or Route, nginx sees the ingress controller's pod IP, not the client's, so the allowlist either matches nobody or — if you add the pod CIDR — everybody. Set web.realIpFrom to the ingress controller's pod CIDR so nginx recovers the real client address from X-Forwarded-For, or leave allowCIDRs empty and use kubectl port-forward (#2592). See https://docs.trueppm.com/administration/security/#reaching-django-admin" }}
{{- end }}
{{- if $cidrs }}
# Trusted proxies (web.realIpFrom, #2592). $remote_addr becomes the first
# untrusted address in X-Forwarded-For; $realip_remote_addr keeps the peer.
{{- range $cidrs }}
set_real_ip_from {{ . }};
{{- end }}
real_ip_header X-Forwarded-For;
real_ip_recursive on;

# X-Forwarded-Proto is believed only from a trusted proxy (#2593); from any
# other peer it is replaced by this hop's own $scheme.
geo $realip_remote_addr $trueppm_from_trusted_proxy {
    default 0;
{{- range $cidrs }}
    {{ . }} 1;
{{- end }}
}
map $http_x_forwarded_proto $trueppm_upstream_proto {
    default $scheme;
    ~.      $http_x_forwarded_proto;
}
map $trueppm_from_trusted_proxy $forwarded_proto {
    default $scheme;
    1       $trueppm_upstream_proto;
}
{{- else }}
map $http_x_forwarded_proto $forwarded_proto {
    default $scheme;
    ~.      $http_x_forwarded_proto;
}
{{- end }}
{{- end -}}

{{/*
trueppm.durationSeconds — convert a Prometheus-style duration string ("48h",
"1h30m", "2d") into whole seconds (#4487). PromQL has no duration literal inside an
`expr` comparison on the Prometheus 2.x line, and the alert thresholds that compare
a `time() - metric` age need a number, so the operator-facing duration string is
resolved here. Units: y w d h m s (y = 365d, matching Prometheus). values.schema.json
restricts the input to that grammar; a string it would have refused is not parsed.
*/}}
{{- define "trueppm.durationSeconds" -}}
{{- $total := 0 -}}
{{- $mult := dict "y" 31536000 "w" 604800 "d" 86400 "h" 3600 "m" 60 "s" 1 -}}
{{- range regexFindAll "[0-9]+[ywdhms]" . -1 -}}
{{- $n := regexFind "[0-9]+" . | int64 -}}
{{- $total = add $total (mul $n (index $mult (regexFind "[ywdhms]$" .))) -}}
{{- end -}}
{{- $total -}}
{{- end -}}

{{/*
trueppm.alertSeconds — resolve one age threshold that was an integer-seconds key
and is now a duration-string key (#4487). Precedence: the new duration key, then the
deprecated integer-seconds key (kept for one minor so an existing override file
keeps working), then the chart default. Takes a dict: new, old, default (seconds).
The deprecated key is read with a nil guard rather than `default`, so an explicit
zero-tolerance 0 is not clobbered (#4351).
*/}}
{{- define "trueppm.alertSeconds" -}}
{{- $s := int64 .default -}}
{{- if .new -}}
{{- $s = include "trueppm.durationSeconds" .new | int64 -}}
{{- else if not (kindIs "invalid" .old) -}}
{{- $s = int64 .old -}}
{{- end -}}
{{- $s -}}
{{- end -}}

{{/*
=============================================================================
Application Secret contract (#3405, ADR-1531)
=============================================================================
The ONE Secret an operator owns for the keys TruePPM reads and that must not live
in values: SECRET_KEY, ALLOWED_HOSTS, INTEGRATION_ENCRYPTION_KEY, the optional
*_FALLBACKS rotation keys, TRUEPPM_S3_*, EMAIL_HOST_PASSWORD, OTEL_EXPORTER_OTLP_HEADERS
and anything else settings.prod reads from the environment. The full key list is
administration/secrets.

`appSecret.existingSecret` names it; `externalSecrets.enabled` makes the chart render
an ExternalSecret that produces it, in which case the name defaults to
<release>-trueppm-app. Either way it is wired in through envFrom on every container
that imports settings, ahead of the operator's own `envFrom` list.

Empty output = no contract Secret is configured (the pre-0.5 `envFrom`-only path).
*/}}
{{- define "trueppm.appSecretName" -}}
{{- if .Values.appSecret.existingSecret -}}
{{- .Values.appSecret.existingSecret -}}
{{- else if .Values.externalSecrets.enabled -}}
{{- printf "%s-trueppm-app" .Release.Name -}}
{{- end -}}
{{- end -}}

{{/*
The effective envFrom list, as YAML, for `fromYamlArray`. The contract Secret comes
FIRST: Kubernetes resolves a key present in several envFrom sources to the LAST
source listing it, so an operator's own `envFrom` entry still overrides a contract
key — the same "your explicit config wins" rule explicit `env:` entries already have
over every envFrom source. Empty list when neither is set, which every caller guards
with `with`, so an unconfigured release renders no envFrom at all (unchanged).
*/}}
{{- define "trueppm.envFromList" -}}
{{- $list := list -}}
{{- with (include "trueppm.appSecretName" .) -}}
{{- $list = append $list (dict "secretRef" (dict "name" .)) -}}
{{- end -}}
{{- range (.Values.envFrom | default list) -}}
{{- $list = append $list . -}}
{{- end -}}
{{- toYaml $list -}}
{{- end -}}

{{/*
Pod-template annotations for the tiers that read the chart-owned Secrets: a
checksum so a Helm-driven change to any value landing in them rolls the pods
(#3405), plus the operator's `podAnnotations` (where a Reloader annotation goes for
OUT-OF-BAND rotation — an ExternalSecret refresh changes the Secret, not the
manifest, so no render-time checksum can see it).

The checksum covers the rendered connection Secret and the ExternalSecret
manifest. It is a SHA-256 over the whole rendered manifest, so it reveals nothing
about a high-entropy credential (the chart's generated ones are 32 random
characters); a pod-spec reader could test guesses at a weak operator-chosen
password against it, which is one more reason the docs require generated or
secret-manager values. The admin bootstrap Secret is deliberately excluded: it is
read only by create_admin on first boot, and rolling every tier because it changed
would buy nothing.

Under `helm template` with a bundled datastore and no explicit password the
connection Secret itself regenerates on every render (#3226), so this checksum
moves on every render too. That is the Secret's existing GitOps caveat surfacing as
a rollout, not a new one; set the passwords explicitly (deployment.md).
*/}}
{{- define "trueppm.podAnnotations" -}}
{{- $sum := include (print .Template.BasePath "/secret.yaml") . -}}
{{- if .Values.externalSecrets.enabled -}}
{{- $sum = print $sum (include (print .Template.BasePath "/external-secret.yaml") .) -}}
{{- end -}}
annotations:
  checksum/secret: {{ $sum | sha256sum }}
  {{- with .Values.podAnnotations }}
  {{- toYaml . | nindent 2 }}
  {{- end }}
{{- end -}}

{{/*
Admin bootstrap credential delivery (#4043, ADR-1531).

The bootstrap init container reads DJANGO_SUPERUSER_PASSWORD from a Secret instead
of minting a password into a per-pod emptyDir file. The Secret is either the
operator's (`admin.existingSecret`) or a chart-owned <release>-trueppm-admin-bootstrap
the chart generates once. `kubectl get secret` then works however many replicas run
and however many pods have restarted.

Generated at RENDER time (lookup + randAlphaNum), not by the pod: that keeps the
pods free of Kubernetes API credentials (automountServiceAccountToken stays false,
no Role/RoleBinding), at the cost of the value sitting in Helm release state — the
same place the generated database password already sits.

Empty output from trueppm.adminBootstrapSecretRendered = do not render the
chart-owned Secret:
  - admin.existingSecret is set (the operator owns it); or
  - admin.bootstrapSecret.enabled is false; or
  - this is an UPGRADE and no such Secret exists in the cluster. An install that
    predates 0.5 already has its superuser, so a password minted now would never be
    applied and would sit in a Secret that reads like the admin's credential. Not
    minting it is the honest outcome; the pod's secretKeyRef is optional, so it
    boots either way.
A Secret that DOES exist is re-rendered with its own value on every upgrade, so the
credential is stable across `helm upgrade`.
*/}}
{{- define "trueppm.adminBootstrapSecretName" -}}
{{- if .Values.admin.existingSecret -}}
{{- .Values.admin.existingSecret -}}
{{- else -}}
{{- printf "%s-trueppm-admin-bootstrap" .Release.Name -}}
{{- end -}}
{{- end -}}

{{- define "trueppm.adminBootstrapSecretKey" -}}
{{- if .Values.admin.existingSecret -}}
{{- .Values.admin.existingSecretKey | default "password" -}}
{{- else -}}
password
{{- end -}}
{{- end -}}

{{- define "trueppm.adminBootstrapSecretRendered" -}}
{{- if and (not .Values.admin.existingSecret) .Values.admin.bootstrapSecret.enabled -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace (include "trueppm.adminBootstrapSecretName" .) -}}
{{- if or $existing .Release.IsInstall -}}true{{- end -}}
{{- end -}}
{{- end -}}

{{/*
True when the bootstrap container should read DJANGO_SUPERUSER_PASSWORD from a
Secret at all: the operator named one, or the chart-owned one is enabled.
*/}}
{{- define "trueppm.adminBootstrapSecretWired" -}}
{{- if or .Values.admin.existingSecret .Values.admin.bootstrapSecret.enabled -}}true{{- end -}}
{{- end -}}

{{/*
Post-install admin-password notice (#4043), a helper for the same reason as
trueppm.bootGuardNotice: helm-structure-check.sh renders it offline.

It keys on what the chart actually RENDERED, not on trueppm.adminBootstrapSecretWired:
on an upgraded pre-0.5 install the bootstrap Secret is wired (optional ref) but
deliberately not rendered, and telling that operator to `kubectl get secret` a
Secret that does not exist is the bug this branch fixes. Four cases:
  - admin.existingSecret: the operator's Secret, a permanent dependency;
  - chart-owned Secret rendered: the retrieval command. On an INSTALL the chart
    cannot tell a fresh database from a kept one (uninstall + reinstall after the
    Secret was deleted), so it says the password applies only if no admin exists;
  - wired but not rendered: the install predates 0.5 (so it never had the Secret), or
    the Secret was deleted after first sign-in;
  - disabled: the per-pod file.
*/}}
{{- define "trueppm.adminPasswordNotice" -}}
{{- $ns := .Release.Namespace -}}
{{- $name := include "trueppm.adminBootstrapSecretName" . -}}
{{- $key := include "trueppm.adminBootstrapSecretKey" . -}}
{{- $file := .Values.admin.passwordFile | default "/run/trueppm/admin_password" -}}
{{- if .Values.admin.existingSecret }}
The admin password comes from your Secret {{ $name }} (key {{ $key }}). It is
applied only while no superuser exists. Every api pod's bootstrap init container
requires that Secret and key for the life of the release: deleting it, or rotating
to a Secret without that key, fails new api pods with CreateContainerConfigError.
{{- else if include "trueppm.adminBootstrapSecretRendered" . }}
Retrieve the one-time admin password from its Secret (#4043). It is the same on
every api replica and survives pod restarts:

  kubectl get secret {{ $name }} -n {{ $ns }} \
    -o jsonpath='{.data.{{ $key }}}' | base64 -d; echo
{{- if .Release.IsInstall }}

If the admin account already exists, this password was not applied: the
bootstrap runs only while no superuser exists, so a reinstall over a database
that kept its admin (after the Secret was deleted) mints a value nothing uses.
Sign in with the existing password, or reset it with `manage.py changepassword`.
Under render-only GitOps (Argo CD, Flux template mode) every sync mints a new
value that will not match the account; set admin.existingSecret there.
{{- end }}

After you sign in and change the password, delete the Secret
(`kubectl delete secret {{ $name }} -n {{ $ns }}`); a later upgrade does not
recreate it.
{{- else if include "trueppm.adminBootstrapSecretWired" . }}
No admin bootstrap Secret exists, so `kubectl get secret {{ $name }}` will find
nothing and the superuser keeps the password it already has. An upgrade never
mints one. There are two reasons it can be absent:

- The Secret was deleted after first sign-in, as the install notes advise. The
  password is the one you set when you changed it.
- The install predates 0.5 and the admin bootstrap Secret. The generated password
  was delivered once, at first install, in {{ $file }} on one api pod; an
  upgrade replaces the pods, so that copy is gone.

Either way, if you no longer have the password, reset it:

  kubectl exec -n {{ $ns }} deploy/{{ include "trueppm.fullname" . }}-api -c api \
    -- python manage.py changepassword <admin-username>
{{- else }}
Retrieve the one-time admin password. With admin.bootstrapSecret.enabled=false the
bootstrap init container writes it on exactly ONE api pod (whichever bootstrapped
first), so check each pod rather than `deployment/...`, which picks an arbitrary one:

  for pod in $(kubectl get pods -n {{ $ns }} -o name \
      -l app.kubernetes.io/instance={{ .Release.Name }},app.kubernetes.io/component=api); do
    kubectl exec -n {{ $ns }} "$pod" -c api \
      -- cat {{ $file }} 2>/dev/null \
      && echo "(from $pod)"
  done
{{- end }}
{{- end -}}

{{/*
Env for the bootstrap init container. The chart-owned Secret is referenced
`optional: true` because it is legitimately absent on an upgraded pre-0.5 install
(see above); create_admin then falls back to generating a password into the file.
An operator-named Secret is NOT optional: a typo in admin.existingSecret should stop
the pod with CreateContainerConfigError, not silently mint a password nobody holds.
*/}}
{{- define "trueppm.adminBootstrapEnv" -}}
{{- if include "trueppm.adminBootstrapSecretWired" . -}}
{{- $name := include "trueppm.adminBootstrapSecretName" . -}}
{{- $key := include "trueppm.adminBootstrapSecretKey" . -}}
- name: DJANGO_SUPERUSER_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ $name | quote }}
      key: {{ $key | quote }}
      {{- if not .Values.admin.existingSecret }}
      optional: true
      {{- end }}
- name: TRUEPPM_ADMIN_PASSWORD_HINT
  value: {{ printf "kubectl get secret %s -n %s -o jsonpath='{.data.%s}' | base64 -d" $name .Release.Namespace $key | quote }}
{{- end -}}
{{- end -}}

{{/*
NOTES.txt warning (#3784): the web Service is reachable from outside the cluster
with no chart Ingress, and the web tier sends no HSTS. Whatever terminates TLS in
front of it (a cloud load balancer, a tunnel) is then the only thing that can.
A warning and not a default, because this nginx speaks plain HTTP and the chart
cannot know that the edge is really HTTPS.
*/}}
{{- define "trueppm.hstsNotice" -}}
{{- $headers := .Values.web.securityHeaders }}
{{- if and .Values.web.enabled (not .Values.ingress.enabled) (not .Values.route.enabled) (ne (.Values.service.web.type | default "ClusterIP") "ClusterIP") (or (not $headers.enabled) (not $headers.strictTransportSecurity)) }}

!! The web Service is {{ .Values.service.web.type }} with no Ingress, and it sends no
!! Strict-Transport-Security header. If the web tier's URL is served over HTTPS
!! (by a TLS load balancer or tunnel that does not add HSTS itself), set:
!!
!!   web.securityHeaders.strictTransportSecurity: "max-age=63072000; includeSubDomains"
!!
!! includeSubDomains binds every subdomain of the host you serve from.
{{- end }}
{{- end }}

{{- /*
Per-tier enable switches (#4389, ADR-1248). `autoscaling.enabled` is the master
switch only; `autoscaling.api.enabled` and `podDisruptionBudget.<tier>.enabled`
default to true so every existing values file renders unchanged. "On unless
explicitly false" (not plain truthiness) so the documented null-to-delete idiom
leaves the tier on rather than silently switching it off.

Usage: include "trueppm.tierOn" .Values.autoscaling.api.enabled  -> "true" or "".
*/ -}}
{{- define "trueppm.tierOn" -}}
{{- if not (and (kindIs "bool" .) (not .)) -}}true{{- end -}}
{{- end }}

{{- /* The API HPA is rendered, and owns the API replica count. */ -}}
{{- define "trueppm.apiHpaOn" -}}
{{- if and .Values.autoscaling.enabled (include "trueppm.tierOn" .Values.autoscaling.api.enabled) -}}true{{- end -}}
{{- end }}

{{/*
The `wait-for-migrations` init container (#5426, #5428), shared by celery-beat
and every celery-worker Deployment. Takes (dict "root" $ "component" "<name>").

`migrate --check` applies nothing: it exits non-zero while any migration this
image knows is unapplied (or the database is not reachable yet), and 0 once the
schema is in sync or ahead. So on a first install the pod waits in Init until
the api pods' migrate init container finishes, and on an upgrade a new-image pod
waits until the new migrations are applied. Rolling back to an older image
passes at once: a schema ahead of the image is "in sync or ahead".

The env list is the api pods' migrate init container's, so with the chart's
PgBouncer enabled this read goes through the transaction pooler, as the api's
migrate does. That is safe: `migrate --check` only reads django_migrations in
short transactions and holds no session state (no advisory lock, no server-side
cursor). It sets no resources, like the api's migrate init container: its
measured peak RSS (about 175 MiB, a full Django import) is close to the demo
beat limit (192Mi), so the main container's limits would risk an OOMKill that
leaves the pod stuck in Init. Init containers run before the main container,
so the pod's peak is the larger of the two, not their sum.

The pod's volumes must include `tmp` and, when media is enabled, the media
volume: settings.prod checks MEDIA_ROOT is writable at import (#3184).
*/}}
{{- define "trueppm.waitForMigrationsInit" -}}
{{- $root := .root -}}
- name: wait-for-migrations
  image: "{{ $root.Values.image.repository }}:{{ include "trueppm.imageTag" $root }}"
  imagePullPolicy: {{ $root.Values.image.pullPolicy }}
  command:
    - sh
    - -c
    - |
      until python manage.py migrate --check --noinput >/dev/null; do
        echo "{{ .component }}: migrations not applied yet (the api pods' migration init container is still running, or the database is not reachable); rechecking in 5s"
        sleep 5
      done
  securityContext:
    {{- toYaml $root.Values.containerSecurityContext | nindent 4 }}
  {{- with (include "trueppm.envFromList" $root | fromYamlArray) }}
  envFrom:
    {{- toYaml . | nindent 4 }}
  {{- end }}
  env:
    {{- include "trueppm.envVars" $root | nindent 4 }}
    {{- include "trueppm.connectionEnv" $root | nindent 4 }}
    {{- include "trueppm.datastoreSecurityEnv" $root | nindent 4 }}
    {{- include "trueppm.mediaEnv" $root | nindent 4 }}
    {{- include "trueppm.demoReadOnlyEnv" $root | nindent 4 }}
  volumeMounts:
    - name: tmp
      mountPath: /tmp
    {{- with (include "trueppm.mediaVolumeMount" $root) }}
    {{- . | nindent 4 }}
    {{- end }}
{{- end -}}
