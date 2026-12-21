{{/*
Celery worker Deployment body, shared by the default worker and the optional
heavy-queue worker (#2276) so the two cannot drift on probes, security context,
volumes or env. Both pods run the same image and the same probe/heartbeat
mechanism; only the consumed queues (-Q), the process model, resources and the
scaling owner differ.

Args (dict): root, suffix ("" | "-heavy"), label (values path, for error text),
cfg (concurrency/maxTasksPerChild/extraArgs), resources, queues (-Q value),
replicas (int, or "" when an HPA/KEDA owns the count).
*/}}
{{- define "trueppm.celeryWorkerDeployment" -}}
{{- $root := .root -}}
{{- $suffix := .suffix -}}
{{- $label := .label -}}
{{- $cfg := .cfg -}}
{{- $resources := .resources -}}
{{- $queues := .queues -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "trueppm.fullname" $root }}-celery-worker{{ $suffix }}
  labels:
    {{- include "trueppm.labels" $root | nindent 4 }}
    app.kubernetes.io/component: celery-worker{{ $suffix }}
spec:
  # Celery workers are stateless; replica count is independent of the API tier.
  # Same HPA interaction as the api tier — see #3188. The worker HPA is gated
  # separately (autoscaling.worker.enabled), so both flags are consulted.
  {{- if ne (toString .replicas) "" }}
  replicas: {{ .replicas }}
  {{- end }}
  {{- with (include "trueppm.rollout" (dict "root" $root "tier" "worker")) }}
  {{- . | nindent 2 }}
  {{- end }}
  selector:
    matchLabels:
      {{- include "trueppm.selectorLabels" $root | nindent 6 }}
      app.kubernetes.io/component: celery-worker{{ $suffix }}
  template:
    metadata:
      labels:
        {{- include "trueppm.selectorLabels" $root | nindent 8 }}
        app.kubernetes.io/component: celery-worker{{ $suffix }}
      {{- include "trueppm.podAnnotations" $root | nindent 6 }}
    spec:
      automountServiceAccountToken: false
      {{- include "trueppm.terminationGrace" (dict "root" $root "tier" "worker") | nindent 6 }}
      {{- include "trueppm.podPlacement" (dict "root" $root "component" (printf "celery-worker%s" $suffix)) | nindent 6 }}
      securityContext:
        {{- toYaml $root.Values.podSecurityContext | nindent 8 }}
      volumes:
        # /tmp is the only writable path the worker needs (tempfile-backed
        # MS Project parsing and workspace export run in the worker too).
        - name: tmp
          emptyDir: {}
        # The api tier writes a seed-import payload through default_storage and a
        # task in this worker opens it back, so the worker reads the SAME media
        # volume — it is not per-pod scratch (#3184).
        {{- with (include "trueppm.mediaVolume" $root) }}
        {{- . | nindent 8 }}
        {{- end }}
      initContainers:
        # Hold a NEW worker pod until the schema matches its image (#5428).
        # On `helm upgrade` the new api pods migrate while this Deployment rolls
        # in parallel; without the gate a new-image worker could run tasks
        # against the old schema, or query tables the running migration locks.
        # It cannot hold back the previous release's worker pods, which keep
        # running until their replacements are Ready: that overlap is bounded
        # by migrate_locked's per-statement lock timeout instead (ADR-1683).
        {{- include "trueppm.waitForMigrationsInit" (dict "root" $root "component" (printf "celery-worker%s" $suffix)) | nindent 8 }}
      containers:
        - name: celery-worker
          image: "{{ $root.Values.image.repository }}:{{ include "trueppm.imageTag" $root }}"
          imagePullPolicy: {{ $root.Values.image.pullPolicy }}
          securityContext:
            {{- toYaml $root.Values.containerSecurityContext | nindent 12 }}
          # --concurrency is PINNED, never left to Celery's cpu_count() default:
          # cpu_count() reads the node's cores, not the cgroup limit, so an
          # unpinned worker forks a node-sized prefork pool into a 2Gi pod and
          # OOMKills the whole background tier at zero load (#2571).
          #
          # 0 is rejected rather than passed through: `--concurrency=0` does not
          # mean "no workers", it means "fall back to the default" — i.e. exactly
          # the cpu_count() behavior this flag exists to prevent. Failing the
          # render is the only way that footgun stays unreachable.
          {{- $concurrency := int (required (printf "%s.concurrency must be set (Celery's cpu_count() default OOMKills the worker on multi-core nodes)" $label) $cfg.concurrency) }}
          {{- if lt $concurrency 1 }}
            {{- fail (printf "%s.concurrency must be >= 1, got %d — 0 makes Celery fall back to cpu_count(), which is the OOMKill this setting prevents (#2571)" $label $concurrency) }}
          {{- end }}
          command:
            - celery
            - -A
            - trueppm_api.celery
            - worker
            - --loglevel=info
            - --concurrency={{ $concurrency }}
            # Queues are named explicitly on every worker: with no -Q a worker
            # consumes only the default queue, which would strand the heavy tasks
            # that settings/base.py routes to "heavy" (#2276).
            - --queues={{ $queues }}
            {{- with $cfg.maxTasksPerChild }}
            {{- /* Validated, not interpolated raw: a string value carrying a
                   newline would otherwise inject extra argv entries into the
                   command list, and a bare `| int` would silently coerce any
                   non-numeric value to 0 rather than saying so. */}}
            {{- if not (regexMatch "^[0-9]+$" (toString .)) }}
              {{- fail (printf "%s.maxTasksPerChild must be a non-negative integer, got %q" $label (toString .)) }}
            {{- end }}
            - --max-tasks-per-child={{ . | int }}
            {{- end }}
            {{- range $cfg.extraArgs }}
            - {{ . | quote }}
            {{- end }}
          {{- with (include "trueppm.envFromList" $root | fromYamlArray) }}
          envFrom:
            {{- toYaml . | nindent 12 }}
          {{- end }}
          env:
            {{- include "trueppm.appEnv" $root | nindent 12 }}
            # Keeps the signal handler's write path (trueppm_api.core.worker_heartbeat)
            # and this Deployment's startup/readiness exec probes reading the SAME
            # file (#3346) even when an operator overrides probes.worker.heartbeatFile.
            - name: TRUEPPM_CELERY_WORKER_HEARTBEAT_FILE
              value: {{ $root.Values.probes.worker.heartbeatFile | quote }}
          volumeMounts:
            - name: tmp
              mountPath: /tmp
            {{- with (include "trueppm.mediaVolumeMount" $root) }}
            {{- . | nindent 12 }}
            {{- end }}
          {{- if include "trueppm.celeryProbeEnabled" (dict "probe" $root.Values.probes.worker "kind" "startup") }}
          # Heartbeat-file EXISTENCE check (#3346): true once the worker has fired
          # worker_ready at least once (trueppm_api.core.worker_heartbeat), which
          # only happens after mingle/gossip complete — i.e. the broker connection
          # this pod needs is genuinely established. A filesystem stat, so unlike
          # the ping-based probes it costs nothing to poll every few seconds.
          # While a startup probe is in play kubelet suspends liveness, so a slow
          # first boot cannot restart-loop; a worker that never reaches
          # worker_ready is still caught once failureThreshold is exhausted.
          startupProbe:
            {{- include "trueppm.celeryProbe" (dict "probe" $root.Values.probes.worker "kind" "startup" "mode" "heartbeat-exists" "file" $root.Values.probes.worker.heartbeatFile) | nindent 12 }}
          {{- end }}
          {{- if include "trueppm.celeryProbeEnabled" (dict "probe" $root.Values.probes.worker "kind" "liveness") }}
          # `inspect ping` against this pod's own worker node — a wedged event loop
          # stops answering the control-plane ping even while the process lingers.
          #
          # Liveness and readiness resolve their timings SEPARATELY (#3230). They
          # were one rendered body until then, which forced identical numbers onto
          # two probes with opposite costs: a readiness failure is free backpressure,
          # a liveness failure kills the container and burns the 300s worker grace.
          # Liveness keeps this ping-based mechanism on purpose (#3346): a missed
          # liveness check only restarts the container, a bounded cost, unlike
          # readiness below, which has none.
          livenessProbe:
            {{- include "trueppm.celeryProbe" (dict "probe" $root.Values.probes.worker "kind" "liveness" "app" "trueppm_api.celery" "destination" "celery@$HOSTNAME") | nindent 12 }}
          {{- end }}
          {{- if include "trueppm.celeryProbeEnabled" (dict "probe" $root.Values.probes.worker "kind" "readiness") }}
          # Heartbeat-file FRESHNESS check (#3236, #3346) — NOT `inspect ping`.
          # An exec probe runs INSIDE the container it measures, so a worker busy
          # processing a full queue could miss the ping's window and fail the
          # probe while doing exactly the job it exists to do; readiness has no
          # failure budget to widen around that (one success is all it needs, so
          # a probe that never gets one cannot be repaired by any timing value).
          # The heartbeat file is refreshed by celery's own heartbeat_sent signal
          # on a fixed ~2s timer independent of task load, so this check is a
          # plain filesystem stat with no fork of Django, Celery, or the broker.
          readinessProbe:
            {{- include "trueppm.celeryProbe" (dict "probe" $root.Values.probes.worker "kind" "readiness" "mode" "heartbeat-fresh" "file" $root.Values.probes.worker.heartbeatFile) | nindent 12 }}
          {{- end }}
          resources:
            {{- toYaml $resources | nindent 12 }}
{{- end }}
