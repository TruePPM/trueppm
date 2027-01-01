---
title: OpenTelemetry & OTLP Export
description: How to export TruePPM's traces and metrics to your own OpenTelemetry collector over OTLP — an opt-in, off-by-default integration configured with environment variables or Helm values.
documentedFor: "0.5"
---


TruePPM exports distributed **traces** (a record of the steps one request or
job took, and how long each one spent) and **metrics** (aggregate numbers over
time, like request latency or queue depth) using
[OpenTelemetry](https://opentelemetry.io/) (OTel), the vendor-neutral CNCF
standard, over **OTLP** (the OpenTelemetry Protocol — the wire format traces and
metrics are sent in). Point it at your existing observability stack — Grafana
Tempo/Alloy, Jaeger, an OpenTelemetry Collector, or a SaaS APM — with no custom
exporter code.

Export is **opt-in and off by default**. There is **no default endpoint**: until
you configure a collector, TruePPM installs no telemetry provider at all — a
strict no-op that costs nothing per request and opens no outbound connection.
Telemetry is a deliberate operator choice, never a silent egress.

## What's included

- A provider bootstrap that builds the OTel `TracerProvider` / `MeterProvider` at
  API startup and wires the OTLP exporter — **only** when an endpoint is set.
- The opt-in configuration surface below (environment variables + Helm values).
- A stable `trueppm.*` span-, metric-, and resource-attribute naming convention.
- **Trace instrumentation** for HTTP requests, database queries, Celery tasks,
  WebSocket connections, and the scheduling engine (see
  [Instrumented spans](#instrumented-spans) below).
- **Native metrics** for request latency/count, Celery task duration, transactional
  outbox depth/lag, and database backend counts (see
  [Instrumented metrics](#instrumented-metrics) below).

Configure a collector now and you immediately see TruePPM's resource identity, the
trace spans, and the metrics below. Traces and metrics export over the **same** OTLP
endpoint and can be toggled independently with `TRUEPPM_OTEL_TRACES_ENABLED` /
`TRUEPPM_OTEL_METRICS_ENABLED`.

## Turning it on

Telemetry is active only when the master switch is on **and** an OTLP endpoint is
set. Setting the endpoint is what turns export on.

### Environment variables

TruePPM reads the well-known upstream `OTEL_*` variables, so they match every
other OpenTelemetry-emitting service in your cluster, plus a few `TRUEPPM_OTEL_*`
switches for behavior the standard variables do not express.

| Variable | Default | Purpose |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | *(empty)* | **The gate.** Your collector's **base** URL, e.g. `http://otel-collector:4317`. Empty means telemetry is **off**. |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `grpc` | `grpc` (port 4317) or `http/protobuf` (port 4318). Match your collector. |
| `OTEL_EXPORTER_OTLP_HEADERS` | *(empty)* | Comma-separated `key=value` pairs sent with every export, e.g. `authorization=Bearer <token>` for a SaaS backend. |
| `OTEL_SERVICE_NAME` | `trueppm-api` | The `service.name` reported on every span and metric. |
| `TRUEPPM_OTEL_ENABLED` | `true` | Master kill switch. Set `false` to disable export while leaving the endpoint configured. |
| `TRUEPPM_OTEL_TRACES_ENABLED` | `true` | Export traces (when telemetry is on). |
| `TRUEPPM_OTEL_METRICS_ENABLED` | `true` | Export metrics (when telemetry is on). |
| `OTEL_TRACES_SAMPLER` | `parentbased_always_on` | Trace sampler. Set `parentbased_traceidratio` with `OTEL_TRACES_SAMPLER_ARG` to sample a fraction on a busy instance. |
| `OTEL_TRACES_SAMPLER_ARG` | *(empty)* | Sampler argument, e.g. `0.1` to keep 10% of root traces. |
| `TRUEPPM_OTEL_ACTOR_ATTRIBUTES_ENABLED` | `true` | Stamp `trueppm.user.id` and `trueppm.user.role` on each request span ([below](#span-attributes)). `false` exports no per-user identifier; project/program/task ids are unaffected. |
| `TRUEPPM_OTEL_EXPORT_HEALTH_ENABLED` | `true` | Records per-pod export health for the live strip on the Telemetry card ([below](#live-export-health)). `false` disables the recorder; export itself is unaffected. |
| `TRUEPPM_OTEL_EXPORT_HEALTH_STALENESS_SECONDS` | `600` | Advanced. How long a pod counts as live after its last export; beyond it a silent signal reads "never". **Must exceed** the healthy window below. |
| `TRUEPPM_OTEL_EXPORT_HEALTH_HEALTHY_WITHIN_SECONDS` | `150` | Advanced. A success newer than this is *healthy*; older (still live) is *stalled* (metrics) / *idle* (traces). |
| `TRUEPPM_OTEL_EXPORT_HEALTH_WINDOW_SECONDS` | `60` | Advanced. Rolling window the exported-item counts cover; the card labels the strip from it ("last 60s"). |
| `TRUEPPM_POD_NAME` | *(hostname)* | Per-pod identity for the export-health record. The Helm chart injects it from the downward API; unset, it falls back to the pod hostname. |
| `TRUEPPM_SCHEDULER_SELFCHECK_ENABLED` | `true` | Ships in 0.5. Run the [scheduler self-check](#scheduler-self-check) after every schedule recalculation. `false` turns it off. |
| `TRUEPPM_SCHEDULER_SELFCHECK_MAX_TASKS` | `2000` | Ships in 0.5. Skip the self-check on projects with more tasks than this (the [sizing envelope](/administration/sizing/)). `0` or empty removes the ceiling. |
| `TRUEPPM_SCHEDULER_SELFCHECK_BUDGET_SHARE` | `0.25` | Ships in 0.5. Largest share of recalculation time the self-check may spend over time. |
| `DJANGO_LOG_LEVEL` | *(app default)* | Root Django log level (`DEBUG` \| `INFO` \| `WARNING` \| `ERROR`). One knob for the api, worker, and beat tiers. |

Export is enabled when `TRUEPPM_OTEL_ENABLED` is true **and**
`OTEL_EXPORTER_OTLP_ENDPOINT` is non-empty. Leaving the endpoint empty — the
default — keeps the provider a no-op regardless of the other switches.

Give the endpoint as a **base URL with no signal path**. On `http/protobuf`
TruePPM appends the OTLP path per signal — `/v1/traces` and `/v1/metrics` — so
`http://otel-collector:4318` is the correct value for both. A base URL that
already carries a signal path is normalized, so pasting
`http://otel-collector:4318/v1/traces` still exports both signals correctly. On
`grpc` the signal is the RPC method and no path is added.

### Helm values

The chart exposes these settings under `observability.otlp.*` and renders them
into the standard environment variables for **both** the API and the Celery
worker/beat, so traces and metrics from background work carry the same identity as
the web tier.

```yaml
observability:
  otlp:
    # Collector endpoint. Empty (the default) = telemetry off.
    endpoint: "http://otel-collector:4317"
    protocol: "grpc"          # or "http/protobuf" (port 4318)
    serviceName: "trueppm-api"
    enabled: true             # master switch
    tracesEnabled: true
    metricsEnabled: true
    # Trace sampling on a busy instance. Empty keeps the SDK default
    # (parentbased_always_on); these render into OTEL_TRACES_SAMPLER[_ARG].
    tracesSampler: "parentbased_traceidratio"
    tracesSamplerArg: "0.1"   # keep 10% of root traces
    # Optional OTLP headers. Prefer headersSecret for tokens so they never
    # render into a plaintext manifest; `headers` is the inline fallback.
    headers: ""
    headersSecret:
      name: ""                # e.g. "trueppm-otlp"
      key: "headers"
    # Stamp trueppm.user.id / trueppm.user.role on each request span. Set false to
    # export no per-user identifier at all (see "Span attributes" below).
    actorAttributes: true
    # Live export-health strip on the Telemetry card (see below). The pod name is
    # injected from the downward API automatically — no config needed.
    exportHealth:
      enabled: true
      # Advanced tuning (seconds). Leave empty to use the app defaults. The
      # staleness window MUST exceed the healthy window or the stalled/idle
      # states become unobservable.
      stalenessSeconds: ""      # default 600
      healthyWithinSeconds: ""  # default 150
      windowSeconds: ""         # default 60
```

The root log level is a separate top-level value, threaded into the api, worker,
and beat containers as `DJANGO_LOG_LEVEL`:

```yaml
logging:
  level: "INFO"   # DEBUG | INFO | WARNING | ERROR; empty = app default
```

When your collector requires an authorization token, put it in a Kubernetes
Secret and reference it with `headersSecret` rather than the inline `headers`
field, so the token never appears in the rendered Deployment. `headersSecret` is
deprecated: put `OTEL_EXPORTER_OTLP_HEADERS` in your application Secret instead
([Secrets](/administration/secrets/#migrating-per-feature-secret-values)). It
still works for one release:

```yaml
observability:
  otlp:
    endpoint: "https://otlp.example-apm.com:4317"
    headersSecret:
      name: "trueppm-otlp"
      key: "headers"
```

```bash
kubectl create secret generic trueppm-otlp \
  --from-literal=headers="authorization=Bearer <your-token>"
```

## Verifying export from the app

Once the pods restart with an endpoint set, a workspace admin can confirm export
is actually working from **Settings → Workspace → Observability**, without
shelling into a pod. (The **System Health** page keeps a one-line export-status
readout that links across to Observability.) The card shows the effective configuration —
endpoint, protocol, service name and version, sampler, and per-signal (traces /
metrics) on/off — and reports whether export is live, switched off, or
unconfigured. The OTLP headers are **never** shown: the bearer token stays in
your Secret and never reaches the browser.

The card cannot edit any of this. Configuration is env/Helm only (ADR-0223); the
card is a read-only view with one action.

**Test export.** The **Test export** button proves the export path **from the pod
that served the click**:

- When export is on, it sends a single synthetic **canary span**
  (`trueppm.telemetry.canary`, carrying `trueppm.telemetry.test=true` so you can
  filter it out of real traces) through a one-off exporter built from the same
  settings, and reports whether the collector accepted it, with the round-trip
  time.
- When an endpoint is set but export is switched off
  (`TRUEPPM_OTEL_ENABLED=false`), it runs a TCP reachability probe instead — no
  span is sent — so you can confirm the collector is healthy before turning
  export on.

:::caution[A green canary is one pod, not the fleet]
The canary runs inside your request, so it exercises the web pod's connection and
nothing else. The **Celery worker and beat pods export on their own connections and
carry almost all of the span and metric volume** — under a per-workload
NetworkPolicy, a green canary here is entirely compatible with zero telemetry
reaching your collector from the workers. Use the **live export strip** above for the
cross-pod answer: it aggregates every exporting pod and shows the count reporting.
:::

If the probe fails, the message names the likely cause (connection refused,
timeout, an unresolvable host, or a port that does not match your configured
protocol) — but never echoes the collector's auth headers, so a failing test can be
shared safely. The button is admin-only and rate-limited.

When export is not configured at all, the card switches to a guided-setup view:
pick your backend (Grafana Tempo, Jaeger, or a generic OTLP collector) and copy
ready-to-paste environment-variable or Helm-values snippets.

### Live export health

When export is on, the card also shows a live strip with the
cross-process export health aggregated across the pods that actually export — the
Celery worker and beat pods carry almost all the span and metric volume, not the
web pod that serves this page. Per signal (traces, metrics) it reports the state —
exporting, idle, failing, or stalled — the last successful export ("8s ago"), and
the exported item count over the trailing 60 seconds ("1,204 spans", "340 metric
points"). A **stalled** metrics signal (the fixed export cadence has gone silent)
or a **failing** signal (the collector is rejecting exports, with the error string)
raises a red indicator. The numbers are recorded by the export pipeline and computed
server-side; the recorder is strictly best-effort and can never slow or break
export. If the shared metrics store is unreachable the strip reports itself
unavailable and the card falls back to the configuration posture — it never shows a
fabricated number.

The **Settings → Workspace → Observability** page refreshes the strip on its own
while it is open, so a stall that begins after you land on the page still surfaces.
The same card also renders inline on the consolidated settings page, which
deliberately does **not** poll in the background; a **Refresh** control on the strip
re-reads it on demand in either place.

Set `TRUEPPM_OTEL_EXPORT_HEALTH_ENABLED=false` (Helm:
`observability.otlp.exportHealth.enabled`) to switch the recorder off entirely (the
strip then reports unavailable and the pipeline exports exactly as before). Three
advanced thresholds tune the state machine for unusual export cadences —
`TRUEPPM_OTEL_EXPORT_HEALTH_STALENESS_SECONDS` (600), `…_HEALTHY_WITHIN_SECONDS`
(150), and `…_WINDOW_SECONDS` (60), mirrored at
`observability.otlp.exportHealth.{stalenessSeconds,healthyWithinSeconds,windowSeconds}`.
The staleness window must exceed the healthy window, or an overdue signal is masked
as "never" (the app logs a warning if you invert them).

:::note[Deployment requirement — Valkey eviction policy]
The live strip stores each pod's export health in the same Valkey/Redis logical DB
(`/2`) as the rate-limit counters, under short TTLs. Run that instance with
`maxmemory-policy noeviction` (the default) — the same requirement the rate-limit
counters already impose. Under an eviction policy that discards TTL'd keys
(`allkeys-lru`, etc.) a health record could be dropped while export is healthy; the
strip degrades safely to "waiting for first export" rather than a false alarm, but
the counts will be understated. This does not affect trace/metric export itself.
:::

:::tip[Watch Valkey memory, not only the queue]
The same Valkey also holds the Celery broker and the live-update channel layer. At
`maxmemory` with `noeviction` it refuses writes, so recalculations stop being queued
and API logs show `OOM command not allowed`. Alert on `used_memory` against
`maxmemory` (`valkey-cli info memory`) before that point.
[Real-time messages and Valkey memory](/administration/sizing/#real-time-messages-and-valkey-memory)
shows how to size it.
:::

## What has been verified against a real collector

OTLP export has been checked against OpenTelemetry Collector Contrib 0.104.0, the
image `docker-compose.o11y.yml` pins, over both `grpc` (port 4317) and
`http/protobuf` (port 4318).

**One manual pass over the running application.** The API under uvicorn, a Celery
worker and Celery beat ran under Docker Compose with the o11y collector and
Prometheus, once per protocol. It showed:

- HTTP server spans from `trueppm-api`, with `trueppm.project.id`,
  `trueppm.user.id` and `trueppm.user.role` on a project request.
- Database spans from all three processes, and task spans from `trueppm-worker`.
  A recalculation queued by an API request carried the same trace ID in both.
- `trueppm-beat` spans and metrics, with the same `service.namespace`,
  `service.version` and `trueppm.edition` resource attributes as the other two.
- `http_server_duration`, task-duration and gauge series in Prometheus.
- The [export test](#verifying-export-from-the-app) canary span in the collector's output.

The pass shortened the metric export interval to 5 seconds and raised the
collector's `debug` exporter to `detailed` so that individual spans could be read.

**A repeatable check.** From a source checkout, with Docker running and the API's
Python environment able to reach PostgreSQL (`DATABASE_URL`) and Valkey
(`REDIS_URL`):

```bash
make otel-collector-e2e
```

It runs the API's export pipeline once per protocol and fails if the expected
spans, metrics or attributes do not reach the collector. It drives a single test
process, with an in-process HTTP request and an eagerly executed task, so it does
not cover uvicorn, a separate worker or beat.

**Not verified:** TLS or authenticated (`OTEL_EXPORTER_OTLP_HEADERS`) endpoints,
the Helm chart on a cluster, any collector or backend other than the one above,
WebSocket spans, behavior under load, and the Grafana dashboard.

## What TruePPM reports

Every span and metric carries these **resource attributes** identifying the
process:

| Attribute | Value |
|---|---|
| `service.name` | `OTEL_SERVICE_NAME` (default `trueppm-api`) |
| `service.version` | The running TruePPM API version |
| `service.namespace` | `trueppm` |
| `trueppm.edition` | `community` or `enterprise` |

TruePPM-owned span attributes and metric dimensions live under the reserved
**`trueppm.*`** namespace, so you can filter and group TruePPM signals cleanly in
your backend. Attributes that follow OpenTelemetry's own semantic conventions
(`http.*`, `db.*`, `messaging.*`) keep their standard keys.

### Span attributes

These are the `trueppm.*` span attributes TruePPM writes, and where each one appears.
A backend processor may key on any of them.

| Attribute | Where | Value |
|---|---|---|
| `trueppm.project.id` | HTTP request span (project-scoped route), CPM + Monte Carlo spans | Project UUID |
| `trueppm.program.id` | HTTP request span (program-scoped route) | Program UUID |
| `trueppm.task.id` | HTTP request span (task-scoped route) | Task UUID |
| `trueppm.user.id` | HTTP request span | Acting account's UUID — see the privacy note below |
| `trueppm.user.role` | HTTP request span | `VIEWER` \| `MEMBER` \| `SCHEDULER` \| `ADMIN` \| `OWNER` |
| `trueppm.schedule.recompute_reason` | CPM span | Why the recompute ran |
| `trueppm.schedule.task_count` / `.dependency_count` / `.critical_count` | CPM span | Graph size |
| `trueppm.schedule.stage_seconds` | CPM span and each `schedule.stage.*` span | Wall-clock seconds the stage took |
| `trueppm.schedule.simulation_count` | Monte Carlo span | Iterations run |
| `trueppm.agent.token_prefix` / `.capability` / `.actor_kind` / `.verdict` | HTTP request span, MCP/agent token calls | First 8 chars of the token, the scope checked, the actor kind, and the decision |

:::note[Three keys are reserved and never written]
`trueppm.project.key`, `trueppm.board.id`, and `trueppm.request.edition` exist in the
namespace but TruePPM does **not** emit them, and this is not a "not yet" — a
processor keyed on one will never fire. `trueppm.project.key` names a field the data
model does not have (a project's short code is `Project.code`, optional and not an
identifier); `trueppm.board.id` has no referent because a board is a view of a
project, so board-scoped events fan out on the project id; and
`trueppm.request.edition` would duplicate the `trueppm.edition` **resource**
attribute that already rides on every span from the process. Use
`trueppm.project.id` and `trueppm.edition`.
:::

:::caution[`trueppm.user.*` and privacy]
`trueppm.user.id` is the account's opaque UUID and `trueppm.user.role` is a symbolic
role — TruePPM never exports an email, username, display name, or client IP under
`trueppm.*`. Because those two are still a per-user identifier, they can be switched
off entirely with `TRUEPPM_OTEL_ACTOR_ATTRIBUTES_ENABLED=false` (Helm:
`observability.otlp.actorAttributes`). Project, program, and task ids are unaffected.

`trueppm.user.role` is set only when a request resolved to exactly **one** project or
program. Roles in TruePPM are project-scoped, so a list endpoint spanning many
projects carries no role rather than an arbitrary one.
:::

## Instrumented spans

With a collector configured, TruePPM emits these spans out of the box. Every span
is a child of the request or task that produced it, so a single trace links an
HTTP request through its database queries and any Celery work it enqueues.

| Source | What you get | Key attributes |
|---|---|---|
| **HTTP requests** (Django) | One server span per API request, with route, method, and status | `http.*` semantic conventions, plus `trueppm.project.id` / `trueppm.program.id` / `trueppm.task.id` when the route names one, and `trueppm.user.id` / `trueppm.user.role` for the acting account |
| **Database** (psycopg) | One span per SQL statement | `db.*` semantic conventions. SQL is **never** modified — comment injection is off. |
| **Celery tasks** | One span per task; trace context propagates from the enqueuing request into the worker, so a recompute links back to the request that triggered it | `messaging.*` semantic conventions |
| **WebSocket** (Channels/ASGI) | One span per WebSocket connection | `http.*` (ASGI) semantic conventions |
| **CPM recompute** | `schedule.cpm` span timing a full critical-path recompute | `trueppm.project.id`, `trueppm.schedule.recompute_reason`, `trueppm.schedule.task_count`, `trueppm.schedule.dependency_count`, `trueppm.schedule.critical_count` |
| **Recompute stages** | `schedule.stage.load`, `.graph_build`, `.selfcheck`, `.writeback` and `.broadcast`, children of the recompute task span (the engine stage is `schedule.cpm` above) | `trueppm.project.id`, `trueppm.schedule.task_count`, `trueppm.schedule.stage_seconds` |
| **Monte Carlo** | `schedule.monte_carlo` span timing a probabilistic forecast (including what-if) | `trueppm.project.id`, `trueppm.schedule.simulation_count` |

:::note[Database spans dominate the volume]
One span per SQL statement means the database is by far the largest span source.
Export runs on a background batch processor and drops rather than blocks on a slow
collector, so it never adds latency to a request — but size your collector's
ingest for the query volume, or sample at the collector.
:::

## Instrumented metrics

With a collector configured, TruePPM exports these metrics over OTLP on a periodic
interval. The HTTP and Celery families follow OpenTelemetry's semantic conventions;
the outbox, database, broker, and WebSocket families are TruePPM-specific instruments
under the `trueppm.*` namespace.

:::note[Ships in 0.5]
The `trueppm.schedule.recalc.coalesced` counter, the two `trueppm.scheduler.selfcheck.*`
counters, and the workflow outbox's `retrying` state ship in 0.5. 0.4 exports none of
them.
:::

| Metric | Type | What it measures | Dimensions |
|---|---|---|---|
| `http.server.duration` | histogram, **milliseconds** | API request latency | `http.*` semantic conventions |
| `http.server.active_requests` | up/down counter | In-flight API requests | `http.*` semantic conventions |
| `flower.task.runtime.seconds` | histogram | Celery task duration, from the auto-instrumentor | task name, worker |
| `trueppm.task.duration_seconds` | histogram | Celery task duration, from `task_prerun` to `task_postrun` | `trueppm.celery.task_name`, `trueppm.celery.outcome` (`success` \| `failure` \| `retry` \| etc.) |
| `trueppm.outbox.depth` | gauge | Live backlog of a transactional outbox (rows not yet done) | `trueppm.outbox.name` (`schedule` \| `workflow`), `trueppm.outbox.state` (`pending` \| `dispatched`; the `workflow` outbox adds `retrying` in 0.5 — a failed step waiting on its retry clock) |
| `trueppm.outbox.oldest_age_seconds` | gauge | Age of the oldest not-yet-done outbox row — the dispatch **lag** (0 when empty) | `trueppm.outbox.name` |
| `trueppm.db.connections` | gauge | Server-side PostgreSQL backend count for the current database | `trueppm.db.state` (`active` \| `idle` \| `idle_in_transaction` \| `other`) |
| `trueppm.broker.queue.depth` | gauge | Celery messages **waiting** in the broker (Valkey/Redis `LLEN`), downstream of the outboxes | `messaging.destination.name` (queue, e.g. `celery`) |
| `trueppm.ws.connections.active` | up/down counter | Active WebSocket connections accepted by this process's Channels consumers | — |
| `trueppm.ws.broadcast.count` | counter | WebSocket board-event broadcasts fanned out to a project group | — |
| `trueppm.schedule.recalc.coalesced` | counter | Ships in 0.5. Redundant CPM recalculations avoided while a run was already covering the project | `trueppm.schedule.coalesce_outcome` (`dispatch_skipped` \| `run_bailed`) |
| `trueppm.scheduler.selfcheck.violations` | counter | Ships in 0.5. Schedule recalculations whose result broke an engine invariant ([below](#scheduler-self-check)) | `trueppm.scheduler.selfcheck.check` |
| `trueppm.scheduler.selfcheck.runs` | counter | Ships in 0.5. Self-check evaluations, so a zero violation count can be told apart from a check that never ran | `trueppm.scheduler.selfcheck.check` |
| `trueppm.ratelimit.enabled` | gauge | `1` when API rate limiting is on, `0` when an operator has disabled it (ADR-0604) — alert on `0`, it means DoS/abuse protection is off instance-wide | — |

The two `trueppm.outbox.*` metrics are the operational signal for TruePPM's durable
execution: a rising `depth` or `oldest_age_seconds` means the CPM-recompute or
workflow-step dispatchers are falling behind. They complement the System Health
overview, which reports the same backlog in the admin UI. `trueppm.broker.queue.depth`
measures the next stage — messages the dispatchers have handed to Celery but no
worker has yet picked up — so a healthy outbox paired with a rising broker depth
points at under-scaled workers rather than a stuck dispatcher. The two `trueppm.ws.*`
instruments give WebSocket real-time collaboration its first quantitative signal:
how many live sockets a node holds and how much it is fanning out.

:::note[`http.server.duration` is milliseconds, not the stable-semconv name]
`opentelemetry-instrumentation-django` ships two HTTP metric name/unit pairs behind
the `OTEL_SEMCONV_STABILITY_OPT_IN` environment variable: the **old** name
`http.server.duration` in **milliseconds** (the default, unset), and the **stable**
name `http.server.request.duration` in **seconds** (opt in with
`OTEL_SEMCONV_STABILITY_OPT_IN=http`). TruePPM does not set that variable, so the
old name and unit are what a collector actually receives — behind a Prometheus
exporter, `http_server_duration_milliseconds_{bucket,count,sum}`, not
`http_server_request_duration_seconds*`. An alert or dashboard panel built on the
stable-semconv name will never fire against an unmodified TruePPM deployment.
:::

:::note[Two Celery duration metrics, on purpose]
`flower.task.runtime.seconds` comes from the Celery auto-instrumentor
(`CeleryInstrumentor`), so it exists only once that instrumentor is wired *and* a
meter provider is bound. `trueppm.task.duration_seconds` is timed independently off
TruePPM's own Celery-signal bridge and additionally carries an `outcome` dimension
(`success` \| `failure` \| `retry`), so a stuck retry loop or a rising failure rate
is visible in the histogram itself, not only inferable from a separate task-count
series. Use whichever your dashboards already key off; both report the same
underlying task executions.
:::

:::caution[Aggregate the `trueppm.*` gauges with `max`/`last`, never `sum`]
The `trueppm.outbox.*` and `trueppm.db.connections` gauges read **shared database
state**, and `trueppm.broker.queue.depth` reads the **shared broker**. Every TruePPM
process that exports telemetry — the web API, the Celery worker, and Celery beat —
reports the same cluster-wide figure as its own series (kept distinct by
`service.instance.id`). Summing across instances multiplies the true value; a
dashboard or alert must aggregate these gauges with `max` or `last` (for example
`max by (trueppm_outbox_name) (trueppm_outbox_depth)`). The HTTP, Celery, and
`trueppm.ws.*` metrics are **per-process** counts and rates — they aggregate
normally with `sum` across instances.
:::

:::note[TruePPM uses persistent connections, not a client-side pool]
`trueppm.db.connections` is the server-side backend count from `pg_stat_activity`,
because TruePPM holds persistent connections (`CONN_MAX_AGE`) rather than a
client-side connection pool. It answers "how close is this database to
`max_connections`?" — for per-pooler saturation, scrape your PgBouncer/pooler
directly.
:::

### Scheduler self-check

:::note[Ships in 0.5]
The self-check and its two counters ship in 0.5. 0.4 does not check its schedules.
:::

After every schedule recalculation that is saved, the worker checks the result against rules the
scheduling engine must always follow. It counts each broken rule and logs it. It never
blocks the recalculation, never changes a date, and never raises an error into the
recalculation. A violation means the engine may have a bug. It does not mean your plan
is wrong.

Two recalculations are checked: a single project's, and a program's merged
recalculation across its member projects (when they are linked by accepted
cross-project dependencies). The program view you open in the browser schedules the
same merge on the fly and saves nothing, so it is not checked.

| `check` value | The rule |
|---|---|
| `negative_float` | No unfinished task has negative total float, unless the schedule has a deadline before its finish. No unfinished task has negative free float. |
| `critical_float_mismatch` | An unfinished task is critical exactly when its total float is zero or less. |
| `finish_not_critical_max` | The project finish is the latest finish among the critical tasks, unless a finished task ends last. |
| `recompute_not_idempotent` | Scheduling the same input again gives the same result. |
| `zero_variance_mc_mismatch` | With every three-point estimate and velocity signal removed, Monte Carlo P50, P80 and P95 all equal the critical-path finish. |
| `selfcheck_error` | The self-check itself failed. This is not an engine bug, but report it. |

A task counts as finished the way the engine counts it: it has an actual finish date,
or it is 100% complete. A finished task is never critical, whatever its float.

Each violation also writes one `WARNING` log line from
`trueppm_api.apps.scheduling.selfcheck`. The JSON log carries `selfcheck_check`,
`task_count`, `engine_version`, and `project_id` (or `program_id` for a program
recalculation) fields.

**Cost.** The first three rules are cheap and run every time. The last two cost about
one more recalculation each, so they are sampled:

- A check expected to take under 2 ms runs every time. On a small project both do.
- Otherwise each recalculation adds `TRUEPPM_SCHEDULER_SELFCHECK_BUDGET_SHARE`
  (default `0.25`) of its own time to a per-process budget, split evenly between the
  two checks. A check runs only when its half covers its expected cost.
- A check that takes longer than expected empties its half of the budget but leaves
  no debt, and the next run waits for the new, higher cost.

So over time the self-check stays near that share of recalculation time, plus at most
a few milliseconds on recalculations cheap enough to run every check. Measured on a
laptop with the default share: a 10-task project runs both checks on every
recalculation, adding about 0.4 ms each time. A 200-task project runs each one about
once in eight recalculations, about a quarter of its recalculation time. Projects
and programs above `TRUEPPM_SCHEDULER_SELFCHECK_MAX_TASKS` (default 2,000, the
[sizing envelope](/administration/sizing/)) are not checked.

**Alert on it.** Any non-zero `rate(trueppm_scheduler_selfcheck_violations_total[1h])`
is worth a look. If you see one, export the affected project's schedule and
[report it](/overview/known-issues/#how-to-report-a-scheduling-bug).

To turn the self-check off, set `TRUEPPM_SCHEDULER_SELFCHECK_ENABLED=false`, or in
Helm, `env.TRUEPPM_SCHEDULER_SELFCHECK_ENABLED: "false"`.

### Scraping with Prometheus

TruePPM exports metrics over **OTLP only** — there is no `/metrics` scrape endpoint,
which keeps telemetry a single, deliberate, opt-in egress with no always-on surface.
If your stack is Prometheus-native, run an [OpenTelemetry
Collector](https://opentelemetry.io/docs/collector/) as a bridge: receive TruePPM's
OTLP metrics and re-expose them for Prometheus to scrape.

```yaml
# otel-collector-config.yaml
receivers:
  otlp:
    protocols:
      grpc:            # point OTEL_EXPORTER_OTLP_ENDPOINT at this collector
exporters:
  prometheus:
    endpoint: "0.0.0.0:9464"   # Prometheus scrapes the collector here
service:
  pipelines:
    metrics:
      receivers: [otlp]
      exporters: [prometheus]
```

## Structured logging & trace correlation

Alongside OTLP export, TruePPM **emits structured application logs**
correlated with the traces above. In production the API writes **single-line
JSON** to stdout — one object per log record — so your log stack (Loki,
Elasticsearch, CloudWatch) can index the fields directly instead of parsing free
text. Development keeps human-readable console output.

Every record carries three correlation fields:

| Field | Value |
|---|---|
| `trace_id` | The active OpenTelemetry trace id (32-hex), or `null` when no span is active |
| `span_id` | The active span id (16-hex), or `null` |
| `request_id` | A per-request id, adopted from an inbound `X-Request-ID` header when present and otherwise generated, and echoed back on the response `X-Request-ID` header |

Because `trace_id` / `span_id` are formatted identically to the ids on the exported
spans, a slow request seen in Tempo/Jaeger can be pivoted straight to the exact log
lines emitted while that trace was active — and a user quoting the `X-Request-ID`
from their browser's network tab lets an operator find that request's logs directly.

:::note[Log correlation, not log export]
TruePPM ships structured logs to **stdout** for your existing log collector to
scrape. Shipping these records to the OTLP collector as OpenTelemetry log signals
is planned for a later release; for now, collect logs the way you already collect
container stdout.
:::

Two environment variables control logging:

| Variable | Default | Purpose |
|---|---|---|
| `DJANGO_LOG_LEVEL` | `INFO` | Root log level (`DEBUG`, `INFO`, `WARNING`, `ERROR`). |
| `TRUEPPM_LOG_JSON` | `false` (base) / forced `true` in production | Emit JSON when `true`; human-readable console lines when `false`. Production always emits JSON. |
## Browser (frontend) telemetry

The sections above cover the **API's** server-side traces and metrics. The
**web frontend** has its own opt-in, off-by-default client telemetry
(#1901), so a self-hoster can also see what breaks in the browser:

- **Uncaught render errors** — when a route or section error boundary catches a
  crash, it reports the error message, stack, and route to your collector
  (alongside the console log it already writes). No user tokens, form contents,
  or URL query strings are ever included.
- **Core Web Vitals** — CLS, LCP, INP, FCP, and TTFB, collected from the browser's
  native `PerformanceObserver` (no third-party script and no added bundle
  dependency) and sent with `navigator.sendBeacon`.

Like the API export, frontend telemetry is a **strict no-op until you
configure an endpoint** — no observers are registered, and nothing leaves the
browser. Point it at a collector that accepts a JSON `POST` (for example an
OpenTelemetry Collector's OTLP/HTTP receiver) in one of two ways:

- **Runtime config** (no rebuild) — inject a global into `index.html` at deploy
  time:

  ```html
  <script>
    window.__TRUEPPM_CONFIG__ = {
      telemetryEndpoint: 'https://collector.example.com/v1/client',
    };
  </script>
  ```

- **Build-time variable** — set `VITE_TELEMETRY_ENDPOINT` when building the web
  bundle. Runtime config, when present, takes precedence.

## Starter dashboard and alerts (Helm)

The Helm chart ships a starter Grafana dashboard and a set of Prometheus alerting
rules for the async/outbox subsystem. Both are **off by default** — they depend on
tooling (a Grafana sidecar; the Prometheus Operator CRDs) that not every cluster
runs.

```yaml
# Grafana dashboard as a labeled ConfigMap, auto-imported by the Grafana sidecar.
dashboards:
  enabled: true
  label: grafana_dashboard   # the label key your sidecar watches
  labelValue: "1"

# Prometheus Operator PrometheusRule (requires kube-prometheus-stack CRDs).
alerts:
  enabled: true
  labels:
    release: kube-prometheus-stack   # so the operator's ruleSelector picks it up
  thresholds:
    outboxDepth: 500
    outboxOldestAgeSeconds: 900   # 15m; from 0.5 you can write `outboxOldestAge: 15m` instead
```

The dashboard (**TruePPM — Async & Outbox Health**) charts outbox depth and oldest
age, dead-letter parked tasks, PostgreSQL backends, and Celery Beat liveness. The
rules alert on **beat staleness** (the `/api/v1/health/beat/` endpoint returning
503), from 0.5 also on **a beat probe that fails any other way**, **rising outbox
depth**, **rising oldest-age**, **dead-lettered tasks**, and **outbound email
failures**.

:::note[Beat-liveness, dead-letter, and email signals need extra scrape wiring]
The outbox and database panels read the native `trueppm.*` OTLP metrics directly.
The other three signals do not, and each needs a job you add yourself:

- **Beat staleness** reads a [Blackbox
  Exporter](https://github.com/prometheus/blackbox_exporter) probe of
  `/api/v1/health/beat/` (200 = fresh heartbeat, 503 = stale). Point a Blackbox
  probe job whose name matches `.*beat.*` at that endpoint ([working
  config](/administration/beat-liveness/#wiring-it-into-kubernetes--monitoring)), or the beat-liveness
  panel and `TruePPMBeatStale` alert stay empty. Celery Beat itself upserts a
  heartbeat row every 30s that the endpoint reads.
- **Dead-letter** reads the `trueppm_task_dead_letter_parked` gauge, which is
  **not** an OTLP metric: it is Prometheus text exposition served by
  `/api/v1/health/dead-letter/`. Add a scrape job that targets that path on the
  API service, or the dead-letter panel stays blank and
  `TruePPMDeadLetterPresent` evaluates an empty vector — so it can never fire,
  and permanently-lost background work goes unnoticed. See [Dead-letter
  alerting](/administration/dead-letter-alerting/) for the scrape config and the
  metric's labels.
- **Outbound email** reads four gauges — `trueppm_email_sends_failed_recent`,
  `trueppm_email_sends_delivered_recent`, `trueppm_email_queue_aging`, and
  `trueppm_email_transport_unavailable` — which are likewise Prometheus text
  exposition, served by `/api/v1/health/email/`. Add a second scrape job for that path
  (Prometheus takes one `metrics_path` per job; the
  [example](/administration/dead-letter-alerting/#wiring-it-into-prometheus) has both) or `TruePPMEmailDeliveryFailing`,
  `TruePPMEmailQueueAging`, and `TruePPMEmailTransportUnavailable` all evaluate
  empty vectors and a dead SMTP relay raises nothing. See [Outbound
  email](/administration/email/#knowing-when-mail-stops-working) for what each
  gauge means.

:::note[Ships in 0.5: agent refusal gauge]
`/api/v1/health/mcp/` will serve the Prometheus gauge
`trueppm_mcp_refusals_recent{constraint}`: agent-token requests refused in the last
hour. Add one more scrape job for it, with the same metrics token.
:::

**All of these endpoints take one credential**, the
[metrics token](/administration/dead-letter-alerting/#the-metrics-token), which will ship
in 0.5. It does not expire and it can read these endpoints only. Do not use an access token
from the login API: it expires after 15 minutes, and the alerts above then go quiet.

**On Helm, scrapes from inside the cluster are blocked by default.** The chart's
default-deny ingress NetworkPolicy on the api pod only admits the ingress
controller. A Prometheus server or Blackbox exporter in another namespace that
calls the api Service directly is dropped. The panels go blank, and
`TruePPMDeadLetterPresent` and `TruePPMBeatStale` never fire. From 0.5,
`TruePPMBeatProbeFailing` will fire for the blocked beat probe, but nothing in the chart
alerts on the blocked dead-letter and email scrapes: add
[`TruePPMScrapeDown`](/administration/dead-letter-alerting/#wiring-it-into-prometheus) for
those. To allow those scrapes, set
`networkPolicy.monitoringSelector` to your monitoring namespace (for example
`{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"monitoring"}}}`).
Scrapes that go through your public hostname pass the ingress controller and need
nothing extra.
:::

## Enterprise

The provider is an OSS extension point. The TruePPM Enterprise edition attaches
its own exporters and instrumentation against the **same** provider — no
additional collector wiring is required on your side beyond the settings above.
