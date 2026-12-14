---
title: Valkey High Availability
description: Why Valkey is load-bearing for real-time, async, and caching at once, which HA topologies TruePPM actually supports, and how to run it highly available without a commercial Redis license.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The chart's **in-cluster replicated Valkey** (`valkey.replication`, a three-pod
primary/replica set with chart-managed Sentinels) ships in 0.5. In 0.4 the
bundled Valkey is a single pod with no failover, and the only Sentinel option is
pointing TruePPM at Sentinels you run yourself.
:::

TruePPM uses **Valkey** — the BSD-3-Clause, Linux Foundation fork of Redis — for
four distinct roles **at the same time**. A single Valkey outage therefore
degrades or disables four subsystems simultaneously. For a production on-prem
deployment, running Valkey highly available is **effectively mandatory**, not
optional.

Valkey speaks the Redis wire protocol, so TruePPM's configuration surface keeps
the Redis names: the connection string is `REDIS_URL`, the scheme is `redis://`
(or `rediss://` for TLS), and the client libraries are `redis-py` and
`channels-redis`. Any Redis-compatible server works. Valkey is what the chart and
Compose files ship.

:::caution[The bundled Valkey pod is a whole-application single point of failure]
The Valkey pod in the Helm chart is a **single node with no replication or
failover**. It is fine for evaluation and small single-team installs, but it is
**not** a production-HA configuration.

Losing that one pod does not merely degrade real-time collaboration, background
jobs, and caching. `/api/v1/readyz` — which the chart uses as the API's readiness
probe — gates on a live cache round-trip, so a Valkey outage marks **every API pod
`NotReady`**, empties the Service endpoints, and leaves the ingress returning
**503** for the entire application. See the [failure-mode
matrix](#failure-mode-matrix--what-happens-when-valkey-is-down) below.
:::

## The dependency surface — one Valkey, four load-bearing roles

Valkey is not a "nice to have" cache you can shed. It is wired into four
independent subsystems, each on its own logical database index:

| Role | Database | What uses it | What it does |
|------|----------|--------------|--------------|
| **Celery broker** | `/0` | Async / background work | Queues every asynchronous job — CPM recalculation drains, MS Project imports, webhook delivery, retention purges, notification email. |
| **Django Channels layer** | `/1` | Real-time collaboration, WebSocket fan-out | Carries live board/schedule updates and presence between API pods. Every connected client depends on it. |
| **Django cache backend** | `/2` | Read-path caching, rate limiting, transient state | Backs cached reads, DRF throttle counters, and short-lived OIDC/OAuth login state (the PKCE verifier and nonce for an in-flight SSO login). |
| **Notification throttles** | `/3` | Mention fan-out limits | Counters bounding notification volume per user. |

### Client connections and `maxclients`

WebSocket presence uses database `/0`, alongside the Celery broker. In 0.4 each
open project tab holds its own connection for it, so the connection count grows
with the number of tabs. In 0.5 each API process will share one pool for presence
and WebSocket ticket checks,
capped at 50 connections with a single endpoint. In Sentinel mode the pool will
be shared but not capped.

Presence is one consumer among several: the Channels layer, cache, throttles, and
Celery open their own connections. Valkey rejects new clients above
`maxclients` (default 10,000), and the chart does not set it. Watch
`connected_clients` in `INFO clients`, and raise `maxclients` on your server if it
approaches the limit.

Because all four point at the same Valkey instance, its availability is a
**shared fate**: a broker outage is also a Channels outage is also a cache outage.
Sizing and hardening Valkey is therefore a production concern on par with the
database, not an afterthought.

## Which HA topologies TruePPM supports today

This is the part that determines your deployment, so read it before choosing a
topology. TruePPM addresses **four logical databases**, which is what decides
whether a given topology can work at all:

| Topology | Supported | Notes |
|----------|-----------|-------|
| **Replicated Valkey behind one stable endpoint** | Yes | Primary with one or more replicas, fronted by a managed service endpoint, Kubernetes Service, or VIP that always resolves to the current primary. **The simplest production path.** |
| **Managed Valkey / Redis-compatible service** | Yes | Cluster mode must be **disabled** — see below. The provider handles failover, patching, and backups. |
| **Sentinel** | **Experimental** | Shipped in 0.4 as experimental. Configure it with the `TRUEPPM_VALKEY_*` settings below; all four databases are wired to follow the primary across a failover with no restart. **Not yet verified against a live Sentinel quorum** — see the caution below. |
| **In-cluster replicated Valkey (chart-managed Sentinel)** | **Ships in 0.5, not yet drill-verified** | `valkey.replication.enabled: true`: three pods, each a Valkey data node plus a Sentinel. Every TruePPM process connects through the Sentinels. See [In-cluster replicated Valkey](#in-cluster-replicated-valkey). The kind failover drill ([#3404](https://gitlab.com/trueppm/trueppm/-/issues/3404)) has run in CI but has not yet passed within its failover window ([#5253](https://gitlab.com/trueppm/trueppm/-/issues/5253)); until it passes repeatedly inside that window, it carries the same caveat as external Sentinel. |
| **Cluster mode** | **No** | Not supported, and not planned. A clustered endpoint exposes only database `0`, and TruePPM uses four. The Channels layer has no cluster support in any case. |

:::caution[Do not enable Cluster mode]
Pointing TruePPM at a cluster-mode-enabled endpoint will fail: databases `/1`,
`/2`, and `/3` are invalid against a clustered server. On a managed service
(ElastiCache, Memorystore, Azure Managed Redis) choose the
**cluster-mode-disabled** configuration.
:::

So the goal is reachable two ways: **no single Valkey process whose loss takes
down real-time, async, and caching together** — via replication behind one
endpoint that survives failover, or via Sentinel.

**For a production deployment you can only rely on today, choose a replicated
primary behind one stable endpoint.** That path is the one this project exercises;
Sentinel is new and carries the caveat below.

## Configuring Sentinel

:::caution[Sentinel support is experimental in 0.4]
The Sentinel wiring is unit-tested — the right topology, database, and credentials
reach every one of TruePPM's Valkey consumers — but it has **not been verified
against a live Sentinel quorum with a real failover**. TruePPM's bundled
development stack is a single-node Valkey, so there is no continuous end-to-end
test of promotion behavior. An advisory `helm:valkey-failover` drill (#3404) kills
the primary on a kind cluster and checks recovery, but it has not yet passed within
its failover window (its earlier green runs finished the Celery check about 138 s
after the kill, against a 90 s window; #5253), so it does not change this status.

Treat it as experimental: **validate a full failover in a staging environment that
mirrors your production topology before you depend on it**, and prefer a
replicated primary behind one stable endpoint if you need a path that is already
proven. Please report what you find on
[#2554](https://gitlab.com/trueppm/trueppm/-/issues/2554) — real-world results are
what will move this from experimental to supported.
:::

Sentinel monitors a primary/replica set and promotes a replica when the primary
fails. TruePPM resolves the current primary from the Sentinels **on every
connection**, so a failover is designed to need no restart and no config change.

Set these on the API and every Celery worker. A non-empty
`TRUEPPM_VALKEY_SENTINELS` is what switches Sentinel on; when it is empty (the
default), TruePPM uses `REDIS_URL` exactly as before.

| Variable | Required | Meaning |
|----------|----------|---------|
| `TRUEPPM_VALKEY_SENTINELS` | Yes | Comma-separated `host:port` list of the Sentinel nodes. Use **three or more** — Sentinel needs a quorum to authorize a promotion, so two can never fail over. |
| `TRUEPPM_VALKEY_MASTER_NAME` | Yes | The name the Sentinels monitor the primary under — the first argument of `sentinel monitor` in `sentinel.conf`, commonly `mymaster`. |
| `TRUEPPM_VALKEY_PASSWORD` | No | Password for the **data** nodes (primary and replicas). |
| `TRUEPPM_VALKEY_SENTINEL_PASSWORD` | No | Password for the **Sentinel** nodes themselves. Separate on purpose: sentinels commonly carry a different password, or none. |
| `TRUEPPM_VALKEY_USE_TLS` | No | `true` to use TLS to the data nodes. Default `false`. |

In Sentinel mode `REDIS_URL` is **ignored**. Leave it unset — TruePPM emits a
startup warning (`trueppm.valkey.W001`) if a stale value is left behind, so it is
never ambiguous which topology is in effect. A missing
`TRUEPPM_VALKEY_MASTER_NAME` or a malformed sentinel list refuses to boot
(`trueppm.valkey.E001` / `E002`) rather than silently degrading.

### With Helm

Disable the bundled pod and fill in the `valkey.sentinel` block. The chart routes
both passwords through its connection Secret, so neither is rendered into a
Deployment manifest in plaintext:

```yaml
valkey:
  enabled: false
  sentinel:
    enabled: true
    nodes: "sentinel-0.valkey:26379,sentinel-1.valkey:26379,sentinel-2.valkey:26379"
    masterName: "mymaster"
    password: "DATA_NODE_PASSWORD"
    sentinelPassword: ""   # leave empty if the sentinels are unauthenticated
    tls: false
```

With `sentinel.enabled: true` you do **not** need to supply `env.REDIS_URL` — the
chart stops requiring it, because there is no single endpoint to name.

**Verify a failover in staging before relying on it** — this is the step that
matters most while support is experimental. The steps below are a manual runbook
you run yourself; they are not a substitute for an automated, continuously
exercised quorum test, which TruePPM does not yet run (tracked in
[#2554](https://gitlab.com/trueppm/trueppm/-/issues/2554) and
[#3404](https://gitlab.com/trueppm/trueppm/-/issues/3404)). Completing this
runbook once tells you Sentinel works for *your* topology on *that* day — it does
not make Sentinel support any less experimental for the next reader.

### Manual failover verification runbook

**Prerequisites**

- A **Sentinel quorum of three or more nodes**, watching a primary with at least
  one replica. Two Sentinels can observe a failure but can never authorize a
  promotion — you need three to actually exercise one.
- A staging environment that mirrors your intended production topology (same
  network boundaries, same auth/TLS settings you plan to run in production).
- TruePPM's `TRUEPPM_VALKEY_*` settings (or the Helm `valkey.sentinel` block)
  pointed at that quorum, per [Configuring Sentinel](#configuring-sentinel)
  above. `valkey.enabled: false` if you're using the chart, since Sentinel
  replaces the bundled pod rather than fronting it.
- A way to watch all four subsystems while the failover happens: a browser tab
  open on a board (real-time), a way to enqueue and watch a background job
  (Celery — e.g. trigger a CPM recalculation), an active login session (cache),
  and a WebSocket client connected to a project (ticket auth on reconnect).

**Steps**

1. **Confirm the starting state.** Run `SENTINEL master <masterName>` against any
   Sentinel node and note which data node it reports as the current primary.
   Confirm TruePPM is connected and all four roles are functioning normally
   (real-time updates land, a queued job drains, you're logged in, WebSocket is
   connected).
2. **Stop the primary.** Kill the data node process (or its pod/container) that
   Sentinel currently reports as primary — do not fail over manually via
   `SENTINEL failover`; the point is to exercise Sentinel's own failure
   detection, not to skip it.
3. **Watch Sentinel promote a replica.** Poll `SENTINEL master <masterName>`
   on the surviving Sentinels until the reported primary address changes. Note
   how long the promotion took.
4. **Confirm TruePPM follows without a restart.** TruePPM resolves the current
   primary from the Sentinels on every connection, so no pod restart or config
   change should be required. Check, without restarting anything:
   - **Real-time (Channels)** — updates on the open board tab resume.
   - **Async (Celery)** — the in-flight or a freshly queued job drains.
   - **Cache** — your existing login session stays valid; a fresh login
     succeeds (this exercises the cache-backed SSO PKCE/nonce state).
   - **WebSocket reconnect** — disconnect and reconnect the WebSocket client;
     ticket auth succeeds against the new primary.
5. **Bring the old primary back as a replica** (or leave it down, depending on
   what you're testing) and confirm the quorum re-stabilizes cleanly.
6. **Record the result** — see the log below — and report it on
   [#2554](https://gitlab.com/trueppm/trueppm/-/issues/2554), whether it
   passed or found a problem. Real-world results are what move Sentinel from
   experimental to supported; a silent pass helps nobody but you.

If any of the four roles stays broken after promotion, that is a bug worth
reporting on [#2554](https://gitlab.com/trueppm/trueppm/-/issues/2554) — do not
treat it as expected experimental behavior.

**Results log** — copy this table into your own runbook and fill in a row each
time you exercise a failover:

| Date | Environment | TruePPM version | Sentinel version | Promotion time | Result | Notes |
|------|-------------|------------------|-------------------|-----------------|--------|-------|
| — | e.g. staging, 3 Sentinels + 1 primary + 2 replicas, Kubernetes | — | — | — | pass / fail | — |

## Licensing and cost — you do not need a commercial Redis

Self-hosters reasonably ask whether HA means paying for Redis. It does not.
Self-hosting is free either way; the difference is **license terms, not money**.

- **Valkey** is BSD-3-Clause under the Linux Foundation, forked from Redis 7.2.4.
  It is unambiguously open source, and it is what TruePPM ships
  (`valkey/valkey:8-alpine`). There is no license conversation to have.
- **Redis 7.4 and later** moved to RSALv2 / SSPLv1 — source-available, not
  OSI-approved open source. You may still self-host it at no cost; the restriction
  targets offering it as a managed service to third parties.
- **Redis 8.0 and later** added AGPLv3 as a third option, making it OSI-open
  again. Running it alongside TruePPM does not affect TruePPM's Apache 2.0
  licensing — it is a separate process reached over a network protocol, not linked
  code. But AGPL is blocked outright by many enterprise legal teams, which is a
  practical obstacle even though it is not a technical one.

**Where cost actually appears is managed services.** Valkey-based offerings are
generally priced below their Redis-OSS equivalents:

| Provider | Valkey option |
|----------|---------------|
| AWS | ElastiCache for Valkey, MemoryDB for Valkey — priced below the ElastiCache for Redis OSS equivalents |
| Google Cloud | Memorystore for Valkey |
| DigitalOcean | Managed Caching (Valkey) |
| Aiven | Aiven for Valkey |
| Azure | **No first-party Valkey.** Azure Managed Redis is a commercial Redis Enterprise SKU. On Azure, the license-free path is self-hosting Valkey on AKS. |

If you want HA with no vendor bill at all, run a replicated Valkey StatefulSet in
your own cluster with a Kubernetes Service fronting the primary, and give it a
PersistentVolume so the Celery broker survives a pod restart.

## In-cluster replicated Valkey

This mode ships in 0.5. It is for an operator with no managed Valkey who still
needs this tier to survive the loss of a pod or a node. It keeps the bundled
Valkey and runs it as three pods:

```yaml
valkey:
  enabled: true
  replication:
    enabled: true
    replicas: 3   # data nodes AND Sentinels (one Sentinel per pod); 3 is the minimum
    quorum: 2     # must be a strict majority of replicas
```

- **What it renders.** A StatefulSet `<release>-valkey` whose pods each run a
  Valkey data node and a Sentinel sidecar, plus a headless Service
  `<release>-valkey-headless`. There is no `<release>-valkey-primary` Service in
  this mode: a Service over every pod would send writes to read-only replicas.
- **How clients connect.** The chart sets `TRUEPPM_VALKEY_SENTINELS` (each pod's
  stable DNS name on port 26379), `TRUEPPM_VALKEY_MASTER_NAME=trueppm` and both
  passwords on every TruePPM container. The app then finds the primary through
  the Sentinels, exactly as in [Configuring Sentinel](#configuring-sentinel), and
  follows a failover with no restart.
- **Bootstrap and recovery.** Pod 0 starts as the primary on a fresh install. A
  pod that starts later asks the Sentinels who the primary is and joins it as a
  replica. A rescheduled old primary therefore comes back as a replica, not as a
  second primary.
- **Credentials.** The data nodes, the Sentinels and the clients all use the
  bundled Valkey password (`valkey.auth.password`, or the chart-generated one).
- **Disruption.** The PodDisruptionBudget is `maxUnavailable: 1`, so a node drain
  takes one pod at a time and the other two Sentinels keep a quorum.
- **What it does not protect.** Replication is asynchronous. A write the old
  primary acknowledged just before it died can be lost; for the broker, that is
  a task enqueued in that window. It is single-cluster HA. Surviving the loss of
  the cluster or the region is out of scope.
- **Known limitation: a cold start needs pod 0.** If every Sentinel restarts while
  pod 0 (`<release>-valkey-0`) is unavailable, for example a lost node that its
  `ReadWriteOnce` volume is pinned to, the tier stays down until pod 0 returns. A
  restarted Sentinel with no peers to ask falls back to pod 0, and none of them
  has seen a replica to promote. This is deliberate: a smarter fallback that
  promotes another pod risks two primaries. Losing one pod at a time, which the
  PodDisruptionBudget allows, is not affected; losing all Sentinels at once is.
  The failover drill does not cover this case (it kills one pod).
- **Not combinable** with `valkey.enabled: false` or with the external
  `valkey.sentinel` block; the render fails and names the conflict.
- **KEDA.** `heavyWorker.keda.redisAddress` still takes one host, so the
  queue-depth scaler reads a single node in this mode.

### Enabling on an existing install

Turning `valkey.replication.enabled` on for a release that already runs the
single-pod bundled Valkey is a data-discarding change. The single pod
(`<release>-valkey-primary`, with its Service) is no longer rendered, and the new
StatefulSet `<release>-valkey` gets fresh PVCs. Plan for it:

1. **Drain the queues first.** Stop new work (for example, put the ingress in
   maintenance) and leave the workers running until the broker is empty:

   ```bash
   kubectl -n <ns> exec <release>-valkey-primary-0 -- sh -c \
     'valkey-cli -a "$VALKEY_PASSWORD" --no-auth-warning llen celery'   # repeat per queue until 0
   ```

   Do not scale the Deployments by hand to keep them down: the worker replica
   counts come from the chart's values (`replicas.worker`, `replicaCount`,
   `heavyWorker.replicas`), so the `helm upgrade` in step 3 restores them itself
   and would start workers against the new, empty Valkey before you are ready.
2. **Know what is lost.** The old AOF is not carried over. Any task still queued,
   the throttle counters, cached values and Channels group state vanish. Clients
   reconnect on their own; the database is untouched.
3. **Upgrade, holding the workers at zero for the switch.** Set the worker counts
   to 0 in the same upgrade, then restore them once the StatefulSet is ready:

   ```bash
   helm upgrade <release> <chart> -n <ns> --reuse-values \
     --set valkey.replication.enabled=true --set replicas.worker=0 \
     --set heavyWorker.replicas=0        # only if heavyWorker.enabled
   kubectl -n <ns> rollout status sts/<release>-valkey
   helm upgrade <release> <chart> -n <ns> --reuse-values \
     --set replicas.worker=<previous value, or "" to follow replicaCount> \
     --set heavyWorker.replicas=<previous value>
   ```

   The Celery Beat pod is a pinned singleton and keeps running; anything it
   enqueues while the new Valkey comes up is covered by the outbox drains. If the
   workers are owned by an HPA or KEDA, the autoscaler, not these values, sets
   their count.
4. **Delete the orphaned PVC.** Helm does not remove StatefulSet volume claims, so
   the old data volume stays behind and keeps billing:

   ```bash
   kubectl -n <ns> delete pvc data-<release>-valkey-primary-0
   ```

:::caution[The CI failover drill has not yet passed within its window]
The topology has been exercised by hand (a three-node Sentinel set in Docker
promoted a replica about six seconds after the primary hung, kept the data, and
a rescheduled pod rejoined as a replica). A kind-based drill
(`scripts/helm-valkey-failover-drill.sh`, CI job `helm:valkey-failover`) now
exists for both this topology and the external Sentinel path: it force-deletes
the primary and asserts that Sentinel promotes a different node, `/readyz`
returns 200 again within the failover window, a Celery task submitted after the kill
command was issued is executed and its result is back within the same window (this shows the system accepts and runs work
after the kill; it does not prove the task crossed the promotion), a fresh channel-layer client exchanges a group message
through the new primary, and the old primary, once recreated, reports `role:slave` while the new primary
reports `role:master`. Its earlier green runs do not count: the Celery check was not
held to the window then, and it finished about 138 s after the kill. TruePPM now bounds
every Celery connection to Valkey (5 s to connect, 10 s per read) so a call that
reaches the dead primary now fails within seconds and is retried, instead of waiting
about two minutes. Whether this removes the drill's stall is still being measured
(#5253). The drill stays advisory, and this page keeps the
experimental label, until both legs pass within the window repeatedly. It does not drive a browser WebSocket and does not reconnect one: it checks
channel-layer delivery only. Replay of missed WebSocket events is read from the
database, not Valkey, and the drill does not exercise it.
Validate a failover in staging before you depend on it, and record it in the
table under the manual runbook below.
:::

## Helm guidance — point TruePPM at external Valkey

The bundled Valkey subchart is **single-node**. For production, disable it and
point TruePPM at an external, highly available endpoint.

1. **Disable the bundled Valkey pod** in your values override:

   ```yaml
   valkey:
     enabled: false
   ```

2. **Set `REDIS_URL`** to your external endpoint. When the bundled Valkey is
   disabled, the chart no longer builds `REDIS_URL` for you, so you must provide
   it under `env` (or via an override):

   ```yaml
   env:
     # A managed Valkey endpoint, or your own replicated Valkey behind a Service.
     # Use rediss:// for TLS-terminated managed services.
     # Cluster mode must be DISABLED — TruePPM needs databases 0, 1, 2, and 3.
     REDIS_URL: "rediss://:PASSWORD@my-valkey.example.internal:6379"
   ```

   Do **not** append a database index yourself — TruePPM appends `/0`, `/1`,
   `/2`, and `/3` to this base URL for the four roles.

3. **Keep the password out of plaintext.** As with `DATABASE_URL`, prefer sourcing
   `REDIS_URL` (or just its password) from a Kubernetes Secret via `secretKeyRef`
   rather than committing it into a values file.

4. **Verify the endpoint survives failover.** The single most important property
   is that the hostname in `REDIS_URL` keeps resolving to a writable primary after
   a failover, without a TruePPM restart. Managed services do this for you. If you
   assemble it yourself, test it by killing the primary and confirming that
   WebSocket updates and Celery jobs resume on their own — or use
   [Sentinel](#configuring-sentinel), which removes the need for a stable
   endpoint entirely.

All four roles read `REDIS_URL`, so one correct external endpoint moves all four
onto your HA Valkey at once.

## Failure-mode matrix — what happens when Valkey is down

If Valkey becomes unavailable, the impact on a Kubernetes deployment is **total,
not partial**. The API does go dark, and the reason is worth understanding
precisely, because it is a deliberate design choice rather than an accident:

| Subsystem | Behavior when Valkey is unavailable |
|-----------|-------------------------------------|
| **API / REST reads and writes** | **Unreachable in the chart's default topology.** `/api/v1/readyz` performs a `set`-then-`get` round-trip against the cache (`_probe_cache`), and `probes.api.readinessPath` points at it, so every API pod is marked `NotReady`, the Service loses its endpoints, and the ingress returns **503**. Django itself would happily serve database-backed reads — the process stays up and `/api/v1/health/` still answers `200` — but nothing routes to it. |
| **Real-time (Channels / WebSockets)** | **Disrupted.** WebSocket clients disconnect and live updates stop. This is the reason readiness gates on the cache at all: the same Valkey carries the Channels layer, so a pod that cannot reach it cannot serve real-time collaboration and should not claim to be ready. |
| **Async (Celery broker)** | **Halted.** New tasks cannot be enqueued and queued work is not processed; drains (CPM recalculation, imports, webhooks, notification email) stall until Valkey returns. |
| **Cache** | Cold on recovery. Throttle counters reset, and in-flight SSO logins fail and must be retried — the PKCE verifier and nonce live in the cache. |
| **Primary lost, Sentinel fails over** (Sentinel topologies only) | **A short blip, then recovery with no restart.** Until a quorum of Sentinels agrees the primary is down (`downAfterMilliseconds`, 5 s by default, plus the election), writes fail and `/readyz` can report not-ready. Once a replica is promoted, every client finds it through the Sentinels. WebSockets reconnect. Writes the old primary acknowledged but had not yet replicated are lost, including any Celery task enqueued in that window. |
| **Cold start of every Sentinel while pod 0 is unavailable** (in-cluster replication) | **Tier stays down until pod 0 returns.** The restarted Sentinels fall back to pod 0 and no replica has been seen to promote, so the behavior is the single-pod outage above. Not covered by the failover path; see the known limitation under [In-cluster replicated Valkey](#in-cluster-replicated-valkey). |

**Queued work is delayed, not lost.** The Celery queue is not the record of what
needs doing — PostgreSQL is. Fourteen outbox drains run every 30 seconds and
re-dispatch pending and orphaned rows, and every task carries `acks_late=True`
with `reject_on_worker_lost=True`. Within about 30 seconds of Valkey returning,
outbox-backed work resumes on its own. What has no outbox row behind it — a
fire-and-forget dispatch whose only record was the queue entry — is the part that
can be lost. See [Why losing the broker does not lose the
work](/administration/durability/#why-losing-the-broker-does-not-lose-the-work).

**The bundled Valkey does persist**, which is a separate question from
availability. `charts/valkey` runs `valkey-server --appendonly yes` against a 2Gi
PVC, so AOF at the default `appendfsync everysec` puts roughly **one second** of
appended commands at risk on an unclean stop. `docker-compose.prod.yml` is the
opposite: `/data` is a `tmpfs` with no AOF, so a container restart drops the queue
entirely. The [per-artifact
table](/administration/durability/#broker-persistence-per-artifact) states all
three shapes.

The takeaway: an outage does not corrupt committed data, and it does not lose
outbox-backed work — but on Kubernetes it **takes the entire application offline**,
not just its real-time and async layers. For production, that is why HA Valkey is
treated as mandatory.

## Related pages

- [Deployment Topology](/administration/topology/) — where Valkey sits in the
  Helm deployment, and the planned replicated topology.
- [Deployment Sizing](/administration/sizing/) — resource guidance for the API,
  worker, and cache tiers.
- [Durability & Redundancy](/administration/durability/) — what is authoritative,
  what is reconstructible, and the step-up ladder that ends at an HA broker.
- [Beat Liveness](/administration/beat-liveness/) — how a dead Beat process is
  detected.
- [Troubleshooting](/administration/troubleshooting/) — diagnosing a live 503 and
  telling a cache outage from a database one.
- [System Health](/administration/system-health/) — the in-app health surface for
  operators.
