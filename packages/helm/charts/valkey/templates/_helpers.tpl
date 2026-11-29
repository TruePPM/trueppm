{{/*
Service / workload name. Must resolve to `<release>-valkey-primary` so the
parent's REDIS_URL host (`trueppm-valkey-primary`) keeps working unchanged
(this mirrors the Bitnami valkey chart's `-primary` suffix).
*/}}
{{- define "valkey.fullname" -}}
{{- printf "%s-valkey-primary" .Release.Name -}}
{{- end -}}

{{- define "valkey.labels" -}}
app.kubernetes.io/name: valkey
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "valkey.selectorLabels" -}}
app.kubernetes.io/name: valkey
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/*
Name of the parent TruePPM chart's connection Secret — the single credential
source of truth shared with REDIS_URL. Reconstructed from `.Release.Name` (same
convention as trueppm.urlSecretName); a parent-set
`global.trueppm.connectionSecretName` overrides it.
*/}}
{{- define "valkey.parentConnectionSecret" -}}
{{- if and .Values.global .Values.global.trueppm .Values.global.trueppm.connectionSecretName -}}
{{- .Values.global.trueppm.connectionSecretName -}}
{{- else -}}
{{- printf "%s-trueppm-connection" .Release.Name -}}
{{- end -}}
{{- end -}}

{{/*
True when rendered under the TruePPM parent chart (detected via the presence of
the parent's global block).
*/}}
{{- define "valkey.hasParent" -}}
{{- if and .Values.global .Values.global.trueppm -}}true{{- end -}}
{{- end -}}

{{/*
True when the in-cluster replicated topology is on (#3404, ADR-1532): a
StatefulSet of `replication.replicas` pods, each running a Valkey data node and
a Sentinel sidecar. Non-empty output = true.
*/}}
{{- define "valkey.replicated" -}}
{{- if and .Values.replication .Values.replication.enabled -}}true{{- end -}}
{{- end -}}

{{/*
Replicated-mode names. The StatefulSet is `<release>-valkey` (not `-primary`:
no pod is permanently the primary), governed by the headless Service
`<release>-valkey-headless`, which publishes not-ready addresses so peers can
resolve each other while they bootstrap.
*/}}
{{- define "valkey.replicatedName" -}}
{{- printf "%s-valkey" .Release.Name -}}
{{- end -}}

{{- define "valkey.headlessName" -}}
{{- printf "%s-valkey-headless" .Release.Name -}}
{{- end -}}

{{/*
The name the Sentinels monitor the primary under. Fixed, not a value: the chart
owns both the Sentinels and the client config, so there is nothing for an
operator to reconcile it against.
*/}}
{{- define "valkey.masterName" -}}trueppm{{- end -}}

{{/*
Comma-separated host:port list of every Sentinel, by stable per-pod DNS name.
This is the client contract (TRUEPPM_VALKEY_SENTINELS): the parent chart builds
the identical string (trueppm.valkeyReplicatedSentinels), and the bootstrap
scripts walk the same names to find the current primary.
*/}}
{{- define "valkey.sentinelNodes" -}}
{{- $nodes := list -}}
{{- range $i := until (int .Values.replication.replicas) -}}
{{- $nodes = append $nodes (printf "%s-%d.%s.%s.svc.%s:26379" (include "valkey.replicatedName" $) $i (include "valkey.headlessName" $) $.Release.Namespace ($.Values.replication.clusterDomain | default "cluster.local")) -}}
{{- end -}}
{{- join "," $nodes -}}
{{- end -}}

{{/*
Pod-level securityContext shared by both topologies (#3731). Absent or null omits
the id so OpenShift restricted-v2 can assign one from the namespace range.
*/}}
{{- define "valkey.podSecurityContext" -}}
runAsNonRoot: true
{{- $psc := .Values.podSecurityContext | default dict }}
{{- range $field := list "runAsUser" "runAsGroup" "fsGroup" }}
{{- $id := get $psc $field }}
{{- if not (or (kindIs "invalid" $id) (and (kindIs "string" $id) (eq $id ""))) }}
{{ $field }}: {{ $id }}
{{- end }}
{{- end }}
{{- end -}}
