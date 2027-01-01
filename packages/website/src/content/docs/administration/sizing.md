---
title: Deployment Sizing
description: How large a project TruePPM handles and how much hardware to plan for — plain-language recommendations first, then the measurements and engineering detail behind them.
documentedFor: "0.5"
---

This page answers two questions: **how large a project TruePPM handles**, and **what hardware to ask your IT team for**. The short answers come first. Everything after [Technical reference](#technical-reference) is for the people who will install and run it, and every recommendation up here links to the detail behind it.

:::caution[What is measured, and what is an estimate]
The **project-size** figures below are measured, on one fast developer laptop, with one person using the system at a time. A typical server is slower, and many people working at once are slower still. The **team-size hardware** figures are estimates built from how TruePPM is deployed — they have not been load-tested with that many people. Treat every number here as a starting point, and try TruePPM against your own real schedules before committing budget.
:::

## At a glance

### How large a project

Plan for **up to about 2,000 tasks per project**. That is where the Schedule (the Gantt view) still opens in about a second.

This is a Schedule limit, not a data-capacity limit. The API and database hold far more: a single page of the task list has been tested to 10,000 tasks with no breach, and a workspace holds 50 projects and 50,000 tasks with no measurable slowdown. What sets the 2,000-task figure is that opening the Schedule fetches *every* task in the project, and that whole-project fetch is what crosses the 2-second line early — see [why the whole-project ceiling is where it is](#why-the-whole-project-ceiling-is-where-it-is).

| Tasks in one project | What to expect in the Schedule |
|---|---|
| Up to 2,000 | Opens in about a second. **Recommended.** |
| 2,000–4,000 | Opens in a few seconds. Workable. |
| 4,000–8,000 | Takes 3–8 seconds to open — and, while other people are viewing it, about that long again for each of them every time someone makes a change. |
| Above 8,000 | **Not recommended in 0.4.** A 16,000-task project takes about 40 seconds to open, and a 32,000-task one about two minutes. |
| 100,000 | **Not a supported target in 0.4.** The work to get there is [tracked for 0.5](#toward-100000-tasks). |

The one exception: **0.4.0-beta.1**, the first 0.4 beta, shipped with PostgreSQL JIT compilation left on, which halves these numbers to about 1,000 tasks. Every beta since **0.4.0-beta.2** turns it off automatically — see [item 1 of the checklist](#what-to-tell-your-it-team) only if you're still on that original build and haven't upgraded.

Splitting a very large plan into several projects inside one program keeps each Schedule fast. [Other projects in the same system barely slow each other down](#many-users-many-projects-and-programs) — measured up to 50 projects and 50,000 tasks, with no breach found. The exception is a program whose projects have dependencies *between* them: its schedule is recalculated as one, so keep **the whole program under about 50,000 tasks** — a planning recommendation set from the 0.4 recalculation worker's memory use (see [Toward 100,000 tasks](#toward-100000-tasks)), not tested to the same degree as the workspace figure above.

### How large a team

"Users" here means people **working at the same moment**, not everyone with an account. Usually only about a third of a team is active at once.

| Team size | Active at once | Start with (estimate) |
|---|---|---|
| Up to about 25 | ~10 | One server: 4 vCPU, 8 GB RAM — [Profile A](#profile-a--team-of-25-single-program-one-node) |
| About 150 | ~50 | One server or node: 4 vCPU, 8 GB RAM |
| About 300 | ~100 | Two nodes: 8 vCPU, 16 GB RAM in total |
| About 600 | ~200 | Two to three nodes: 16 vCPU, 32 GB RAM in total |

A team of about 250 running a large program should look at [Profile B](#profile-b--team-of-250-large-program-dedicated-pools), which budgets more (about 16 vCPU and 32 GB RAM) because it gives schedule recalculation its own machines. All of these need a separately managed database; see the checklist.

### Other limits in 0.4

- **Monte Carlo forecasts** (P50/P80/P95) run on projects of up to **5,000 tasks**.
- **CSV and Excel import** takes up to **5,000 rows** per file.
- The web app has **not yet been measured** in a browser on very large projects. A benchmark now exists to do it, and one 10,000-task run on the full-walk payload is published under [Browser-side measurement](#browser-side-measurement); the slim payload, 50,000 and 100,000 tasks are not yet measured. See [#3832](https://gitlab.com/trueppm/trueppm/-/issues/3832).

## What to tell your IT team

Hand this list over as it is. Each item links to the detail.

1. **If you run PgBouncer in transaction-pooling mode, turn off PostgreSQL's JIT compiler yourself.** TruePPM's own per-connection setting only lands on whichever server connection happens to serve it there, so every transaction-pooling deployment needs the manual fix regardless of build. *(Legacy case: the original 0.4.0-beta.1 release also shipped with JIT left on; every beta since turns it off automatically, so this only matters if you're still on that first build.)* Left on, it makes a 2,000-task Schedule take about 40 seconds to open instead of about one. → [How to check and change it](#postgresql-jit)
2. **Run more than one API worker.** The single most effective setting for teams working at the same time: eight people opening the same large project waited 22.5 seconds each with the default of one, and 7.3 seconds with four. → [Raising the uvicorn worker count](#raising-the-uvicorn-worker-count)
3. **Use a managed PostgreSQL and a managed Valkey (or Redis)** for anything holding real data. The bundled ones are for evaluation and have no failover. → [Production-vs-default caveats](#production-vs-default-caveats)
4. **Use object storage (S3-compatible) for file attachments** as soon as the API runs more than one copy. → [Production-vs-default caveats](#production-vs-default-caveats)
5. **Give the background worker more than its default 2 GB of memory** on 0.4 if any project, or any program with cross-project dependencies, will pass about 50,000 tasks. 0.5 will use much less (one 64,000-task recalculation peaked at 554 MiB), but 100,000 tasks has not been measured: give the worker 3 GB if you plan to go that large. → [Toward 100,000 tasks](#toward-100000-tasks)
6. **Add a connection pooler (PgBouncer)** for large teams. → [Profile B](#profile-b--team-of-250-large-program-dedicated-pools) and [Bottlenecks](#bottlenecks-in-the-order-they-bite)
7. **Start from the [sizing tiers](#sizing-tiers), then load-test with your own schedules.** → [Before you commit](#before-you-commit)

## Technical reference

Everything below is for the teams who will deploy and operate TruePPM: the sizing tiers and worked profiles, the defaults the Helm chart ships, the bottlenecks in the order they appear, and the full measured envelope with its method, raw data and open questions.

## PostgreSQL JIT

PostgreSQL enables JIT compilation by default, and **0.4.0-beta.1 does not turn it off**. On that build a 2,000-task project takes **about 41 seconds** to open in the Schedule on the test machine (see [Method](#method)), against about 1 second with JIT off. Builds that include [#3829](https://gitlab.com/trueppm/trueppm/-/issues/3829) turn JIT off on every database connection TruePPM opens, the API's and the Celery workers' alike, and need nothing from you.

Two setups should also set it on the server:

- **You run PgBouncer in transaction-pooling mode.** TruePPM's per-connection setting lands only on whichever server connection happened to serve it, so it is best-effort there.
- **You are on 0.4.0-beta.1** and cannot upgrade yet.

Check with `SHOW jit;` as the TruePPM database user, and turn it off for that role:

```sql
ALTER ROLE trueppm SET jit = off;   -- takes effect on new connections
```

Managed PostgreSQL services (RDS, Cloud SQL, Azure) expose `jit` as a parameter-group setting; set it there if you cannot `ALTER ROLE`. TruePPM issues only short, repeated queries, which JIT's compile cost never pays back.

## "Users" means concurrent active users

Throughout this page, **users** means *concurrent active* users, not named seats. PPM tools typically run at **~30–40% concurrency** — a 200-seat license rarely has 200 people clicking at once. If the numbers you are planning against are named seats rather than simultaneous sessions, divide expected load by roughly three before reading the tables below.

## Sizing tiers

| | 50 concurrent | 100 concurrent | 200 concurrent |
|---|---|---|---|
| API (uvicorn) replicas | 2 | 3 | 4–6 |
| Web (nginx SPA) replicas | 2 | 2 | 2–3 |
| Celery worker replicas | 1 (concurrency 2–4) | 2 (concurrency 4) | 3–4 (concurrency 4) |
| API total CPU / RAM | ~1 vCPU / 2Gi | ~1.5 vCPU / 3Gi | ~3 vCPU / 6Gi |
| Celery total CPU / RAM | ~1 vCPU / 2Gi | ~2 vCPU / 4Gi | ~4 vCPU / 8Gi |
| PostgreSQL | 2 vCPU / 4Gi, 20Gi disk | 2–4 vCPU / 8Gi, 50Gi | 4 vCPU / 16Gi, 100Gi |
| Valkey / Redis | 1 vCPU / 1Gi | 1 vCPU / 2Gi | 2 vCPU / 4Gi |
| **Cluster total (with headroom)** | **~4 vCPU / 8 GB, 1 node** | **~8 vCPU / 16 GB, 2 nodes** | **~16 vCPU / 32 GB, 2–3 nodes** |

## Two worked profiles: team of 25 vs team of 250

The tiers above are keyed to *concurrent* users. Most operators plan against a
**team size** (named seats) instead, so here are two fully worked profiles at the
ends of the OSS single-program range. Both apply the ~30–40% concurrency rule:
a **team of 25** is ~8–10 concurrent, a **team of 250** is ~75–100 concurrent.
Every number is a starting point to load-test against your own workload, not a
guarantee.

### Profile A — team of 25 (single program, one node)

A single PM and their team. Fits comfortably on one small node; the bundled
subcharts are *still* not recommended for real data, but a single managed
Postgres and managed Valkey are inexpensive at this size.

| Component | Replicas | Requests (CPU / mem) | Limits (CPU / mem) |
|---|---|---|---|
| API (uvicorn, 2 workers/pod — [non-default](#raising-the-uvicorn-worker-count)) | 2 | `250m / 512Mi` | `1 / 1Gi` |
| Celery worker (`--concurrency 2`) | 1 | `250m / 512Mi` | `1 / 2Gi` |
| PostgreSQL (managed) | 1 | `1 vCPU / 2Gi` | `2 / 4Gi` |
| Valkey / Redis (managed) | 1 | `250m / 512Mi` | `1 / 1Gi` |

- **Cluster total (with headroom):** ~4 vCPU / 8 GB, **1 node**, ~20Gi Postgres disk.
- **PgBouncer:** not needed — connection count stays well under `max_connections=100`.
- **API workers:** the single most important non-default change is `--workers 2`
  on the API pods; at 2 replicas that is 4 request workers, ample for ~10
  concurrent. It is genuinely non-default — see
  [Raising the uvicorn worker count](#raising-the-uvicorn-worker-count) for what
  it takes on each deployment path.

### Profile B — team of 250 (large program, dedicated pools)

A large program at the top of the OSS single-program envelope. (Coordinating
*multiple* programs under one PMO is portfolio governance — an Enterprise
concern — not a bigger version of this profile.) Here the
scheduler CPU and the Postgres connection ceiling both bite, so Celery gets its
own pool and PgBouncer is mandatory.

| Component | Replicas | Requests (CPU / mem) | Limits (CPU / mem) |
|---|---|---|---|
| API (uvicorn, 2–3 workers/pod — [non-default](#raising-the-uvicorn-worker-count)) | 4–6 | `500m / 1Gi` | `1 / 2Gi` |
| Celery worker (`--concurrency 4`, pinned) | 3–4 | `500m / 1Gi` | `2 / 4Gi` |
| PostgreSQL (managed) | 1 (+ replica optional) | `4 vCPU / 16Gi` | `4 / 16Gi` |
| PgBouncer | 2 | `100m / 128Mi` | `500m / 256Mi` |
| Valkey / Redis (managed, persistent) | 1 | `1 vCPU / 2Gi` | `2 / 4Gi` |

- **Cluster total (with headroom):** ~16 vCPU / 32 GB, **2–3 nodes**, ~100Gi Postgres disk.
- **PgBouncer:** **required.** `ATOMIC_REQUESTS=true` + persistent connections mean every
  API and Celery worker holds a Postgres connection; 6 API pods × 3 workers + 4
  Celery pods × 4 will exceed the default `max_connections=100` without pooling.
  See [Database connections](#database-connections).
- **Celery pinning:** set `processes.worker.concurrency: 4` to match the pod CPU
  limit. The chart pins concurrency for you — it defaults to `2` — so the worker
  never falls back to Celery's `cpu_count()` default, which reads the *node's*
  core count rather than the cgroup CPU limit and gets OOM-killed on a large
  shared node.
- **Dedicated Celery node pool:** keep recalculation and Monte Carlo CPU bursts off the
  request-serving API pods so a portfolio recompute never starves interactive traffic.

Both profiles slot into the [values reference](/administration/helm-values/) —
set `replicaCount` / `replicas.web`, `resources.*`, the managed-datastore
`env.DATABASE_URL` / `env.REDIS_URL`, and (for Profile B) `processes.worker.concurrency`.

### Raising the uvicorn worker count

Both profiles above assume more than one uvicorn worker per API pod. **That is not
what the shipped image does**, and the two figures are not in conflict — one
describes the default, the other describes the change you should make.

The image's `CMD` is `uvicorn trueppm_api.asgi:application --host 0.0.0.0 --port
8000`, with no `--workers`. How you change it depends on the path:

| Path | How |
|---|---|
| **Docker Compose** | Override the `api` service's `command` in `docker-compose.override.yml`, appending `--workers 2`. Copy the `K=...` and `export JWT_SIGNING_KEY=...` lines from the base file's `command` into your override: without them the API refuses to start (it would otherwise sign tokens with the public dev key). |
| **Single server with systemd** | Add `--workers N` to the `ExecStart` line. |
| **Helm** | Set `processes.api.workers` (default `1`, the shipped single-process behavior, unchanged). Builds that include [#3833](https://gitlab.com/trueppm/trueppm/-/issues/3833) render it as `--workers N` on the `api` container's command — the same escape-hatch shape as `processes.worker.extraArgs`. See [`processes.api.workers`](/administration/helm-values/#image-and-replicas) in the values reference. |

Raising `processes.api.workers` is a memory and database-connection decision, not just a
CPU one. Each additional worker is its own process — about 160 MiB resident in
the measurement above, on top of Django's base import footprint — and it comes
out of the pod's `resources.limits.memory`; size that limit before raising the
worker count. Each worker also holds its own PostgreSQL connection for most of
its lifetime (`CONN_MAX_AGE=600` under `ATOMIC_REQUESTS` in
`trueppm_api.settings.prod`, the settings module the chart sets), so
`replicaCount x processes.api.workers` counts against PostgreSQL's `max_connections` — add
a connection pooler (PgBouncer) or raise `max_connections` before pushing
either number far ([#2275](https://gitlab.com/trueppm/trueppm/-/issues/2275)).

The **bundled PostgreSQL sub-chart is also part of the ceiling on what more
workers buy you**: it is capped at 2 CPU (see [What the shipped defaults give
you](#what-the-shipped-defaults-give-you)), and in the measurement above
PostgreSQL itself used **11 cores** at 8 concurrent users against an
unconstrained test database — well past what the bundled sub-chart could
supply. Point extra API workers or replicas at a database sized to match, not
at the bundled sub-chart, or the database becomes the next wall.

On Kubernetes, `replicaCount` and multi-worker pods buy the same throughput; a
replica additionally buys you redundancy, which a second worker in the same pod
does not. Prefer replicas there. Only multi-worker pods have been measured (four workers cut eight concurrent Schedule opens from 22.5 s to 7.3 s); replicas are expected to behave the same but have not been. See [Durability &
Redundancy](/administration/durability/#the-step-up-ladder) for what that costs.

## What the shipped defaults give you

The Helm chart (`packages/helm/values.yaml`) ships these defaults:

- **API pod** (Django + uvicorn) and **Celery worker** each request `250m CPU / 512Mi` and limit at `1 CPU / 2Gi`. Both are driven by the **same** `replicaCount` key — there is no separate worker replica key yet — and the production overlay sets it to `2`.
- **Web tier** (nginx + the compiled SPA) follows the top-level `replicaCount` while `replicas.web` is empty (the default), so `values-prod.yaml` runs two web pods. Set `replicas.web` to scale it independently.
- **Bundled PostgreSQL** requests `250m / 1Gi`, limits `2 CPU / 4Gi`, with an 8Gi PVC.
- **Bundled Valkey** requests `100m / 256Mi`, limits `1 CPU / 1Gi`, with a 2Gi PVC and **AOF persistence enabled** (`valkey-server --appendonly yes`).

The key constraint to understand: uvicorn runs a **single worker per pod by default** — `packages/api/Dockerfile` sets `CMD ["uvicorn", …]` with no `--workers` flag, and the chart's `processes.api.workers` value (default `1`) preserves that until you raise it — so on Kubernetes request throughput scales by **replica count alone** unless you also raise the per-pod worker count. That one process is a measured limit, not a theoretical one: eight people opening the same 8,000-task Schedule at once waited 22.5 s each with it, and 7.3 s with four workers ([Many users, many projects, and programs](#many-users-many-projects-and-programs)). See [Raising the uvicorn worker count](#raising-the-uvicorn-worker-count) for the memory and database-connection cost of doing so. Celery concurrency is pinned by the chart at `processes.worker.concurrency` (default `2`); raise it toward the pod's CPU limit as you scale.

The **web** row was absent from this table until 0.4, and so was its redundancy:
the web replica key (then `web.replicaCount`, now `replicas.web`) shipped as a
truthy `1`, which meant the fallback to the top-level `replicaCount` that
`values.yaml` documented could never fire. A
`values-prod.yaml` deploy rendered api=2, worker=2, **web=1**, with no
PodDisruptionBudget on any tier — the only tier a browser actually loads was the
unprotected singleton. It now follows `replicaCount` like the rest.

:::caution[Replica counts alone are not redundancy]
Two replicas can both be scheduled onto the same node, where a node failure
takes 100% of the tier and a PodDisruptionBudget is never consulted. Set
`topologySpreadConstraints` (0.4; `values-prod.yaml` ships one) so replicas
spread across `kubernetes.io/hostname`, and give the cluster at least as many
nodes as your largest replica count. Every "2 nodes" figure below assumes that.
:::

## Production-vs-default caveats

These defaults are tuned for evaluation, not scale. At every tier above:

- The **bundled PostgreSQL and Valkey sub-charts are dev/demo only** — single replica, small PVCs, and **no replication or failover on either**. Both *do* persist: PostgreSQL on an 8Gi PVC and Valkey with AOF on a 2Gi PVC (`--appendonly yes`, default `appendfsync everysec` → roughly a 1 s broker RPO). What they cannot do is survive the loss of their one pod — and because `/api/v1/readyz` gates on a live cache round-trip, losing the Valkey pod marks every API pod `NotReady` and returns 503 for the whole application. Use a **managed PostgreSQL** (RDS, CloudSQL, etc.) and **managed Valkey** (ElastiCache for Valkey, Memorystore for Valkey, etc.) instead; operator-managed in-cluster HA modes for both are planned for 0.5 ([#3403](https://gitlab.com/trueppm/trueppm/-/issues/3403), [#3404](https://gitlab.com/trueppm/trueppm/-/issues/3404)). See [Valkey High Availability](/administration/valkey-ha/) for which topologies are supported, and [Durability & Redundancy](/administration/durability/#broker-persistence-per-artifact) for how the Compose stacks differ: `docker-compose.prod.yml` persists Valkey with AOF on the `valkey_data` volume, while the dev stack has no AOF.
- **File attachments default to the local filesystem**, which is not durable and — above one replica — not even correct. From 0.4 the chart can back local storage with a claim (`persistence.media`), but a `ReadWriteOnce` claim binds to one node, so an upload accepted by one API pod is a `404` from the next; the chart refuses to render that combination. Every tier on this page runs the API at 2+ replicas, so at these sizes **object storage is a requirement, not a durability nicety**: set `TRUEPPM_DEFAULT_FILE_STORAGE` to an S3-compatible backend (MinIO, SeaweedFS, etc.) together with `TRUEPPM_S3_BUCKET_NAME` — see [object storage](/administration/configuration/storage-and-networking/#object-storage-s3-compatible). If you must stay on local disk, the claim needs a `ReadWriteMany` storage class (CephFS, NFS, Azure Files, EFS); see [attachment storage](/administration/helm-values/#attachment-storage-persistencemedia).
- **Check `jit` on the database you bring.** PostgreSQL enables JIT by default. Behind PgBouncer in transaction-pooling mode, set `ALTER ROLE <user> SET jit = off` or the managed service's `jit` parameter yourself — TruePPM's own setting is best-effort there regardless of build. *(Legacy case: the original 0.4.0-beta.1 release didn't turn JIT off on its own at all, making a 2,000-task Schedule take tens of seconds to open; every beta since turns it off per connection.)* See [PostgreSQL JIT](#postgresql-jit).
- **`values-prod.yaml` ships a static two API replicas.** Installing it gives you `replicaCount: 2` and no autoscaling: the API does not add pods under load unless you enable the HPA yourself. The **Horizontal Pod Autoscaler is off by default**, not absent. The chart ships an `autoscaling/v2` HPA for the API tier (and optionally the worker tier) behind `autoscaling.enabled`; the defaults scale the API between 2 and 6 replicas at 75% CPU utilization. It is opt-in because an HPA overrides the static `replicaCount` and **requires `metrics-server`** (or a custom metrics adapter) to be installed in the cluster. Without it, scale replicas manually. To enable it: install `metrics-server` (confirm `kubectl top pods` returns data), then set `autoscaling.enabled=true` (`--set autoscaling.enabled=true`, or uncomment the line in the commented block in `values-prod.yaml`); keep `autoscaling.worker.enabled=false`. Size the database connection budget for `autoscaling.api.maxReplicas` (default 6), not for the static two replicas. See the [values reference](/administration/helm-values/) for the full key list.
- **Autoscale the API tier; keep the worker tier on fixed replicas.** The `processes.worker.concurrency` pinning advice above and a CPU-utilization HPA are two different answers to the same load, and following both naively double-counts: the HPA adds worker pods while each pod's concurrency is already pinned to its CPU limit, so a Monte Carlo burst can multiply total in-flight tasks well past what the database connection ceiling tolerates. Until worker autoscaling keys off queue depth rather than CPU, the safe posture is `autoscaling.enabled=true` with `autoscaling.worker.enabled=false` — HPA for request-serving traffic, fixed replicas plus pinned concurrency for the CPU-bound queue.

## Bottlenecks, in the order they bite

Items 1 and 2 are measured. Items 3 and 4 are reasoned from the deployment shape and have not been load-tested. For item 5, the effect of an import is measured, the throughput of ordinary saves is not.

1. **Project size in the Schedule.** Opening a project fetches every task. Up to about 2,000 tasks that takes about a second; past 8,000 it rises steeply, and every change someone makes costs each open Schedule that load again. This is fixed in code, not hardware — see [Toward 100,000 tasks](#toward-100000-tasks). On 0.4.0-beta.1, [PostgreSQL JIT](#postgresql-jit) makes this far worse.
2. **Single uvicorn worker per pod.** Request CPU is a single process per pod, and it pins at one core: eight concurrent opens of an 8,000-task Schedule took 22.5 s each with one process and 7.3 s with four. WebSocket collaboration keeps connections open (the Channels capacity of 1500 is fine). Add `--workers` or scale replicas before reaching 100 users — see [Raising the uvicorn worker count](#raising-the-uvicorn-worker-count). **This is the single most important non-default change.**
3. **Celery / recalculation and Monte Carlo.** The scheduler is the heavy part. A full CPM recalculation runs on every change, costs about 1 ms per task (the whole recalculation, which includes more than the engine call; the engine call alone took about 0.01 ms per task at 5,000 tasks on one laptop; see the [scheduler README](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/README.md#performance)), and holds about 30 KB of memory per task in 0.4, about 7 KiB from 0.5 — a program with cross-project dependencies counts its whole task total ([#3831](https://gitlab.com/trueppm/trueppm/-/issues/3831)). A portfolio recalculation or a Monte Carlo run is a CPU-bound burst. Scale Celery replicas, and raise `processes.worker.concurrency` to match the pod's CPU limit. The chart pins this at `2` by default precisely so it never falls back to Celery's `cpu_count()` auto-detection, which reads the node's cores rather than the cgroup limit, over-allocates, and gets OOM-killed (the dev compose file caps it at 2 for the same reason).
4. **Postgres connection ceiling.** `ATOMIC_REQUESTS=true` means every request runs inside a transaction and holds a connection, and production keeps connections open for reuse (`CONN_MAX_AGE=600`). With many API and Celery workers, you approach PostgreSQL's default `max_connections=100` at the 200-user tier — add **PgBouncer** or raise `max_connections`. See [Database connections](#database-connections). With four workers, eight concurrent users kept 11 PostgreSQL cores busy, so give the database cores to match the API tier you scale to.
5. **Per-project write serialization.** The first synced write in a request allocates the project's sync sequence number with an `UPDATE` on the project row, and that row lock is held until the request commits. Writes to one project therefore run one at a time, so per-project write throughput is capped at roughly one over the request latency. More API workers do not raise it. A long operation against a single project (an MS Project import, a template apply, a bulk paste) holds up every other edit to that project until it finishes, and interactive saves queued behind it can hit proxy timeouts. In a test on 2027-01-01, four people saving tasks during a 5,000-task import into the same project each finished one save, and only once the import was done. With the import going into another project, the same four kept saving (15 and 18 saves in two runs). The machine was busy with other work, so the times are not published. The benchmark is `packages/api/tests/benchmarks/bench_project_write_lock.py`. Writes to different projects do not contend. Schedule large imports outside working hours, and keep proxy timeouts above your longest import. The lock is what keeps the offline sync cursor from skipping rows, so it is not a setting you can turn off. Shrinking the lock window is tracked in [#4469](https://gitlab.com/trueppm/trueppm/-/issues/4469).

## Real-time messages and Valkey memory

One Valkey carries the Celery broker, the cache, and the channel layer that delivers live updates. With `noeviction`, a full Valkey refuses writes from all three, so a burst of live updates can stop schedule recalculations from being queued. Leave room for it in `maxmemory`.

The channel layer stores **one copy of a message per API process that has a browser connected to the project**, not one per browser. Ten or two hundred people on the same project cost the same when one process serves them. An API process normally reads its copy within milliseconds. A copy nobody reads, because the process is stalled or was killed, is dropped after 10 seconds.

To estimate the peak, multiply:

- the largest message: up to 256 KiB for a schedule change from 0.5. In 0.4 it is about 160 KB, because a change to more than 500 tasks is sent as a short "re-fetch" signal;
- API processes (replicas × `processes.api.workers`);
- schedule changes in 10 seconds, across all projects, if every process has stalled.

| API processes | Changes in 10 seconds | Peak at 256 KiB each |
|---|---|---|
| 2 | 10 | 5 MB |
| 8 | 10 | 20 MB |
| 8 | 100 | 200 MB |

The first two rows fit easily in the bundled Valkey's 768 MB. If you expect the last one, raise `valkey.maxmemory` and the container's memory limit together ([values reference](/administration/helm-values/)), or lower the message limit.

:::note[Ships in 0.5]
The byte limit, `TRUEPPM_WS_MAX_DELTA_BYTES` (default 262144), ships in 0.5. Above it, open pages re-fetch the tasks instead of receiving them, which moves the load from Valkey to the API and database. See [Limits](/administration/configuration/limits/).
:::

These figures come from the message size and how the channel layer stores it, measured on one laptop with up to 200 connections. They are not a load test of a running deployment. The channel layer cannot be pointed at a second Valkey; [ADR-1692](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1692-keep-the-list-backed-channel-layer.md) gives the reasons.

## Worker topology and queue-depth autoscaling

:::note[Ships in 0.5]
Separate queues and the heavy worker ship in 0.5. In 0.4 all tasks share one queue.
:::

Background work runs on two Celery queues. The `celery` queue carries latency-sensitive work: outbox drains (every 30 seconds), notification and invite email, webhook delivery. The `heavy` queue carries MS Project, Jira and CSV import, project, program and workspace export, template application, Monte Carlo, CPM recalculation (per project and program-wide), the child cascade after a project is deleted, and the nightly retention purge, which run for seconds to minutes.

| Install size | Recommended topology |
|---|---|
| Team of 25 | One worker on both queues (the chart default). Nothing to configure. |
| Team of 250, or regular large imports | Set `heavyWorker.enabled: true`. Imports queue behind other imports rather than in front of email and drains. Give `resources.heavyWorker` the memory the largest project needs (see [Toward 100,000 tasks](#toward-100000-tasks)). |
| Bursty imports | Add `heavyWorker.keda.enabled: true` to scale the heavy worker on queue depth. CPU alone does not see a backlog while the tasks wait, so a CPU HPA scales too late. |

**With a dedicated heavy worker, schedule recalculation waits behind imports.** CPM recalculation runs on `heavy`, so when every heavy slot is busy with a multi-minute import or export, a task edit's recalculated dates (and the critical path) appear only once a slot frees up. The split moves the head-of-line delay from email to schedule freshness; it does not remove it. Keep recalculation fresh by leaving headroom: set `heavyWorker.concurrency` (or `replicas`) above the number of imports you expect at once, or turn on KEDA so a backlog adds replicas. Recalculation stays on `heavy` because a large project's recalculation holds a worker for tens of seconds, which on the default worker would compete with the 30-second outbox drains.

Scale the two on different signals: the default worker on CPU (`autoscaling.worker.enabled`), the heavy worker on `heavy` list length. Keep `lifecycle.worker.terminationGracePeriodSeconds` above your longest heavy task. See [Heavy-queue worker](/administration/helm-values/#heavy-queue-worker) for every key. To run a single queue everywhere, set `TRUEPPM_CELERY_HEAVY_QUEUE=celery` on the API and workers; `celery` is the only supported value, because the shipped worker commands hardcode `celery,heavy`. A `kubectl exec` into any worker and `celery -A trueppm_api.celery inspect active_queues` shows which queues it consumes.

## Database connections

:::note[Ships in 0.5]
The `pgbouncer` chart block, `TRUEPPM_DB_TRANSACTION_POOLING` and `DATABASE_DIRECT_URL` ship in 0.5. In 0.4 there is no pooler path in the chart.
:::

Every API worker process and every Celery worker child keeps one PostgreSQL connection open, and each in-flight request holds it for its whole duration (`ATOMIC_REQUESTS`). The steady-state count is:

```
connections ≈ replicaCount × processes.api.workers            (API)
            + worker replicas × processes.worker.concurrency  (default worker)
            + heavy replicas × heavyWorker.concurrency        (heavy worker, if enabled)
            + 1 (beat) + 1 (metrics exporter per API pod) + migrations at rollout
```

With the Profile B shape above (6 API pods × 3 workers, 4 worker pods × 4) that is about 40 connections before a rollout surges the pod count, against PostgreSQL's default `max_connections=100` (RDS and most managed services size it from memory, often lower). A rolling upgrade briefly runs old and new pods side by side, so leave 30 to 50 percent headroom.

Past that, put a **transaction pooler** between the app and PostgreSQL. It multiplexes many client connections onto a small server pool, so the app tier scales without raising `max_connections`.

### What the app does behind a transaction pooler

Set `TRUEPPM_DB_TRANSACTION_POOLING=true` on the API and workers (the chart does this when `pgbouncer.enabled`). It:

- turns on Django's `DISABLE_SERVER_SIDE_CURSORS`, because a named cursor is created on one server connection and fetched from another (`cursor "…" does not exist`); `.iterator()` then chunks on the client;
- turns on `CONN_HEALTH_CHECKS`, so a pooler restart costs one retried ping instead of a failed request.

`ATOMIC_REQUESTS` is compatible: a transaction pins one server connection for its duration and the pooler releases it on commit. Two things in TruePPM are session-scoped and are already handled: the migration advisory lock (below) and the metrics exporter's `statement_timeout`, which is now transaction-local so it cannot leak to another client.

**Migrations need a direct connection.** `migrate_locked` serializes concurrent rollouts with a session-level advisory lock, which a pooler cannot hold. Set `DATABASE_DIRECT_URL` to the real database (not the pooler) and the lock is taken there; `migrate` itself runs through the pooler normally.

**JIT.** The app sets `jit = off` on connect, but behind a pooler that lands on whichever server connection served it. The chart's PgBouncer runs `SET jit = off` on every new server connection; with another pooler, run `ALTER DATABASE <name> SET jit = off`.

### The chart's PgBouncer

Set `pgbouncer.enabled: true` with an **external** PostgreSQL (`postgresql.enabled: false`; the bundled database is a dev/demo database and is not re-pointed). The chart renders a transaction-pooling PgBouncer Deployment and a `<release>-trueppm-pgbouncer:6432` Service. It does not rewrite `DATABASE_URL`, which is your secret:

```yaml
postgresql: { enabled: false }
pgbouncer:
  enabled: true
  upstream: { host: mydb.example.com, database: trueppm }
  auth: { existingSecret: pgbouncer-auth }   # key userlist.txt: "trueppm" "SCRAM-SHA-256$..."
  tls: { existingSecret: pgbouncer-tls }     # kubernetes.io/tls Secret; see "TLS on the pooled connection"
env:
  DATABASE_URL:        { secretKeyRef: { name: trueppm-db, key: pooled-url } }   # ...@<release>-trueppm-pgbouncer:6432/trueppm?sslmode=require
  DATABASE_DIRECT_URL: { secretKeyRef: { name: trueppm-db, key: direct-url } }   # ...@mydb.example.com:5432/trueppm?sslmode=require
```

The server pool is `defaultPoolSize` per PgBouncer replica, so total server connections are `pgbouncer.replicas × pgbouncer.defaultPoolSize` (40 by default). Keep that below `max_connections` minus what you reserve for migrations, backups and operators. `pgbouncer.maxClientConn` bounds the app-side connections. The image is pinned by digest (PgBouncer is ISC-licensed).

### TLS on the pooled connection

There are two hops. PgBouncer to the database is `pgbouncer.upstream.sslmode` (`require` by default). The app to PgBouncer is set by `pgbouncer.tls`, and the pooled `DATABASE_URL` has to match it:

| `pgbouncer.tls.existingSecret` | PgBouncer accepts | Pooled `DATABASE_URL` |
|---|---|---|
| A `kubernetes.io/tls` Secret (keys `tls.crt`, `tls.key`; rename with `certKey` / `keyKey`) | TLS only (`client_tls_sslmode = require`) | `?sslmode=require` |
| Empty (the default) | Plaintext only | `?sslmode=prefer` |

Production refuses to start when `DATABASE_URL` has no `sslmode` parameter. That check only looks for the parameter. It does not check the value, so `sslmode=prefer` passes it.

- **TLS on** is the recommended setting. The certificate's name should be the Service name (`<release>-trueppm-pgbouncer`, plus `.<namespace>.svc` if you want), for example one issued by cert-manager. `sslmode=require` encrypts the connection but does not check the certificate. With TLS on, PgBouncer rejects any client that tries plaintext.
- **TLS off** keeps the app-to-PgBouncer hop **unencrypted inside the cluster**. Database queries and results cross the pod network in the clear. The password does not, because PgBouncer authenticates with SCRAM. `sslmode=require` does not work in this setting: the connection fails with `server does not support SSL, but SSL was required`. Use `prefer`, and accept the plaintext hop only where the pod network is trusted. With `networkPolicy.enabled` (the default), the chart allows only the TruePPM API, workers, beat, backup and demo-seed pods to reach PgBouncer on 6432. That limits who can connect. It does not encrypt anything.

**Certificate renewal needs a restart.** PgBouncer reads `client_tls_cert_file` and `client_tls_key_file` at startup or on `RELOAD`, and nothing restarts the pod when the Secret changes. After a renewal (cert-manager included), run `kubectl rollout restart deployment/<release>-trueppm-pgbouncer`. Clients using `sslmode=require` keep working against the old certificate because they do not check it. Clients using `verify-ca` or `verify-full` break when the old certificate expires.

`DATABASE_DIRECT_URL` goes straight to the database and keeps `sslmode=require`, whichever setting you choose.

### A managed pooler instead

RDS Proxy, Cloud SQL's connection pooling and PgBouncer you already run work the same way: point `DATABASE_URL` at the pooler, `DATABASE_DIRECT_URL` at the database, and set `env.TRUEPPM_DB_TRANSACTION_POOLING: "true"`. Session pinning (an RDS Proxy behavior triggered by session-level `SET`) reduces the benefit but not correctness.

## Startup budget

How long each component can take to boot before Kubernetes gives up on it and
restarts the container, at the chart's shipped probe defaults. This is the
number to compare against your node's actual boot time (image pull, migration
count, broker reconnect) when deciding whether to raise a `failureThreshold` or
`periodSeconds` for a slower environment. Full probe semantics — what each one
checks, and what to do when it fails — are in
[Startup, Readiness, and Liveness Probes](/administration/probes/); this table
is only the arithmetic.

| Component | Time to first Ready (typical) | Time to restart if never Ready |
|---|---|---|
| api | ~10s (`readiness.initialDelaySeconds`) once migrations are applied and the DB/cache answer | With no startup probe (default): `livenessInitialDelaySeconds` (30) + `livenessFailureThreshold` (3) × `livenessPeriodSeconds` (30) = **120s**. With `probes.api.startupEnabled=true`: `startupFailureThreshold` (30) × `startupPeriodSeconds` (5) = **150s**, and liveness is suspended until startup passes. |
| celery worker | ~15s (`readiness.initialDelaySeconds`) once `worker_ready` has fired once | Startup: `failureThreshold` (30) × `periodSeconds` (5) = **150s** — this gates whether the container is ever considered for liveness at all. Liveness (once startup passes): `initialDelaySeconds` (60) + `failureThreshold` (5) × `periodSeconds` (60) = **360s total**, derived to match the worker's 300s termination grace so a kill never costs more unavailability than the detection that ordered it. |
| celery beat | N/A (liveness-only; no readiness, see below) | `initialDelaySeconds` (30) + `failureThreshold` (5) × `periodSeconds` (60) = **330s**. Beat's grace is only 30s, so a kill itself is cheap — the generous threshold exists to absorb a brief worker blip on the fleet ping, not a slow beat boot. |
| web (nginx) | ~5s (`readinessInitialDelaySeconds`) — no startup dependency, so this is close to the container's actual start time | `livenessInitialDelaySeconds` (10) + `failureThreshold` (3, chart default) × `livenessPeriodSeconds` (30) = **100s** |

Two numbers on this page are not tunable per-component budgets, on purpose:

- **Beat renders no readiness probe.** It is a pinned singleton behind no
  Service (`strategy: Recreate`, `replicas: 1`), so a readiness probe would
  gate nothing beyond rolling-update pacing that a singleton doesn't do, while
  still costing a Django import in the chart's tightest cgroup (250m CPU /
  256Mi). "Schedule loaded" — the readiness question the
  [scope table](/administration/probes/) poses for beat — is answered instead
  by the presence of the `--schedule` shelve file, which is what the Docker
  Compose healthchecks check directly (Helm has no Service to gate, so it does
  not render an equivalent probe).
- **The API's `failureThreshold` (3) on liveness is not itself configurable
  independent of the shared default** — it comes from
  `probes.api.livenessInitialDelaySeconds`/`livenessPeriodSeconds` plus
  Kubernetes' own default `failureThreshold: 3` on any probe block that does
  not set one explicitly (the API's `probes.*` values in `values.yaml` do not
  expose it as a separate key). Set it directly in a chart patch if your
  environment needs a different one.

## Tested envelope

The envelope has been measured three times, and the first two runs were read wrongly. **On 2026-09-16 both earlier measurements were re-examined on one machine, back to back** ([#3829](https://gitlab.com/trueppm/trueppm/-/issues/3829)). That run found:

- The 2026-07-26 and 2026-09-15 runs were taken on **different computers**. This page previously recorded only the first, so the difference between them read as a change in the product.
- The harness had been measuring whatever query plan PostgreSQL happened to pick **before its planner statistics caught up** with the freshly seeded data.
- The cause of the 2,000-task "cliff" is **PostgreSQL's JIT compiler**, which TruePPM now turns off.

The whole-project row below is from that run; the other rows carry their date and machine.

These are the numbers TruePPM has been *tested* to hold. They are not the maximum it can hold, and they are not a promise about your hardware. Where a ceiling is set by known, already-triaged work, that issue is named — so you can judge whether your shape of project sits near an edge.

### Method

Measured with the capacity harness in [`packages/api/perf/capacity/`](https://gitlab.com/trueppm/trueppm/-/tree/main/packages/api/perf/capacity), which you can re-run yourself. It steps load up until the **first sustained breach** rather than driving a fixed profile, where a breach is **p95 > 2 s** or an **error rate > 1%**. 2 s is the "still usable" line for opening a schedule.

The stack under test is an isolated Docker Compose stack running `settings.prod` with `DEBUG=False` and the **shipped image's default command** — which is a *single uvicorn process*. That single process is itself one of the constraints below. PostgreSQL 16 runs with `shared_buffers=1GB`, `effective_cache_size=3GB`, `max_connections=200`.

**Hardware.** Two machines have been used, and **figures from different machines cannot be compared with each other** — the chips differ in core generation, performance/efficiency core mix, and memory bandwidth, and those differences do not all point the same way:

| Run | Machine | Docker Desktop allocation | Used for |
|---|---|---|---|
| 2026-07-26 | Apple M1 Max — 8 performance + 2 efficiency cores, 32 GiB | 10 CPU / 7.75 GiB | Dependency and workspace rows |
| 2026-09-15 | Apple M5 Pro — 6 performance + 12 efficiency cores, 64 GiB | 18 CPU / 8 GiB / 1 GiB swap | Task-list page row |
| 2026-09-16 | Apple M5 Pro, as above | 18 CPU / 8 GiB / 1 GiB swap | Whole-project row (0.4), the diagnosis, and every section from "Toward 100,000 tasks" on, except the 0.5 recalculation memory figures |
| 2026-11-30 | Apple M5 Pro, as above, **under heavy unrelated load** (1-minute load average about 3 to 20 as logged at each step) | 18 CPU / 8 GiB / 1 GiB swap | The keyset whole-project figures and their same-run page-number control. Read them as a comparison between the two walks, not as absolute times: the page-number control ran 3 to 5 times slower than the quiet 2026-09-16 run of the same walk |
| 2026-12-14 | Apple M5 Pro — 18 cores, 64 GiB, **under unrelated load** (1-minute load average 18 to 27, read at the start and end of the run) | Not recorded; Django test client, no HTTP server | The keyset page-size comparison (500 against 200 rows) |
| 2026-12-30 | Apple M5 Pro, as above, **under heavy unrelated load** | Not applicable to the measured process: a macOS host process, not a container | Recalculation memory from 0.5 |

Both are **single-node developer-class machines**, not a tuned multi-node cluster, and both are faster per core than a typical small VPS. Do not read either as a worst case.

**Statistics.** PostgreSQL chooses a query plan from statistics that `autovacuum` refreshes some time after data changes. The harness re-seeds a project at every step and, on 0.4, does not run `ANALYZE` (planned for 0.5), so its readings depend on whether autovacuum has caught up yet. A real database has been running long enough that it has. **The whole-project row is therefore measured with `ANALYZE` run after seeding** — the steady state — and every load in it was measured individually, 7 per size. (On 0.4 the harness's own "p95" is its slowest of 7 samples, so it can be set by a single outlier; 0.5 is planned to take 21.)

### What was measured

| Dimension | Tested to | Measured | What sets the ceiling |
|---|---|---|---|
| **Tasks per project** — one page of the task list | **10,000 tasks** | *2026-09-15, single run:* 0.15 s @ 1k · 0.25 s @ 2k · 0.64 s @ 4k · **0.68 s @ 8k**; a separate targeted run measured **0.44 s @ 10k** — no breach at any size | Page-bounded — **on page 1**. Deep pages cost far more (see below). Not re-measured at steady state; the 2026-07-26 breach at 8k (8.3 s) was on the other machine and cannot be compared |
| **Whole-project load** — every page, what the Schedule fetches before drawing a bar | **100,000 tasks** | *2026-09-16, `main` as of that date — the page-number walk 0.4 ships — with JIT off:* 0.47–0.58 s @ 1k · **1.07–1.37 s @ 2k** · 2.6–3.05 s @ 4k · 6.8–8.4 s @ 8k · **37 s @ 16k** · 112 s @ 32k · ~37 min @ 100k — breaches the 2 s line between 2k and 4k. 16k and above are each on a freshly created database; the 100k figure is computed from first- and last-page timings, a method that overestimated the measured 32k load by 13% | [#3381](https://gitlab.com/trueppm/trueppm/-/issues/3381) — every page skips the rows before it with an `OFFSET`, and the skipped rows are not free: the last page of a 100,000-task project takes 8.7 s while the first takes 0.11 s. From 0.5 the Schedule will read with keyset pagination instead, which made a serial whole-project walk 5 to 19 times faster from 8,000 to 32,000 tasks. The 0.4 Schedule fetches four pages at once, so it opens sooner than the serial walk above (3.4 s at 8,000 tasks), and the Schedule's own gain from 0.5 is expected to be smaller than that ratio; see [how this ceiling is raised in 0.5](#how-this-ceiling-is-raised-in-05). **Without the JIT fix** the same build takes **14.4 s @ 2k** — see [why](#why-the-whole-project-ceiling-is-where-it-is), and [toward 100,000 tasks](#toward-100000-tasks) for where everything else runs out |
| **Dependency edges per project** | **12,000 edges** on a 4,000-task project | *2026-07-26:* 0.12–0.15 s, flat — **no breach found** | Not the binding constraint at this scale. Untested above 12,000 |
| **Projects per workspace / total tasks** | **50 projects · 50,000 tasks** | *2026-07-26:* 0.04–0.06 s, flat — **no breach found** | The project-list N+1 ([#1482](https://gitlab.com/trueppm/trueppm/-/issues/1482)) does not bite at this scale. Untested above 50 projects |

PostgreSQL's JIT compiler caused the 2,000-task cliff described below. What to do about it on your own database is in [PostgreSQL JIT](#postgresql-jit).

:::caution[What was corrected on 2026-09-16, and what is still open]
- **Hardware was misattributed.** The 2026-09-15 figures were published as a re-run on the M1 Max. They were taken on the M5 Pro, so "the cause of the improvement is unknown" was comparing two computers. On one machine, the 2026-09-15 code was **slower** than the 2026-07-26 code at every size — 3× at 100 tasks, 6× at 500 — so there was no improvement to attribute ([#3828](https://gitlab.com/trueppm/trueppm/-/issues/3828)).
- **The 2,000-task figure understated the problem.** 2026-09-15 published 4.1 s. At steady state that build takes **~41 s**. The 4.1 s reading came from stale statistics.
- **The 2026-07-26 "60 s cliff" was real, not an artifact.** It is the JIT cost appearing once autovacuum had refreshed statistics, mid-step ([#3385](https://gitlab.com/trueppm/trueppm/-/issues/3385)).
- **The 500-task point is not a harness artifact.** It measures slower than 1,000 tasks in 3 of 3 runs on the 2026-09-15 code, and in 0 of 3 on the 2026-07-26 code, and it persists with JIT off. It is unexplained.
- **The 16,000-task task-list ceiling stays withdrawn.** It was the harness's cached token expiring after 15 minutes, not the product ([#3826](https://gitlab.com/trueppm/trueppm/-/issues/3826)). Figures above 10,000 tasks on the task-list row are still **not** published: two readings were slower than their own warm-up requests, and one landed on exactly 5000.0 ms, which is too round to be a latency.
:::

**Two things in this table matter more than the rest.**

**The Schedule is the binding constraint, not the database.** A project holds several thousand tasks comfortably while you page through a list, and a workspace absorbs 50,000 tasks without noticing. But when the **Schedule** opens a project the client pulls *every* page, and that is a far lower ceiling. Plan against **~2,000 tasks per project** on a build with the JIT fix, and **~1,000** on 0.4.0-beta.1 — not the 10,000 in the first row, which measures a single page rather than opening a project.

**Above that it slows steadily to 8,000 tasks, then steeply.** With JIT off, each doubling up to 8,000 multiplies whole-project load by 2.2–2.7×, so a 4,000-task project opens in about 3 seconds and an 8,000-task one in about 8. The next doubling is 5.5×: a 16,000-task project takes about 37 seconds, and a 32,000-task one about two minutes. The sudden 2,000-task cliff this page used to warn about was JIT; the steepening past 8,000 is the `OFFSET` cost described below, and [toward 100,000 tasks](#toward-100000-tasks) covers what runs out after it.

### Why the whole-project ceiling is where it is

This is the number most likely to decide whether TruePPM fits your project, so here is the mechanism rather than just the figure. Raw data for everything in this section is committed under [`packages/api/perf/capacity/results/2026-09-16-same-host/`](https://gitlab.com/trueppm/trueppm/-/tree/main/packages/api/perf/capacity/results/2026-09-16-same-host).

**The cliff was JIT compilation.** PostgreSQL JIT-compiles a query whose *estimated* cost passes `jit_above_cost` (100,000 by default), and optimizes and inlines it past 500,000. The task list's page query carries a dozen correlated subqueries, and once statistics describe a ~2,000-task project its estimate crosses all three thresholds. `EXPLAIN (ANALYZE, BUFFERS)` of one page, 2,000 tasks, `OFFSET 1000`, on the 2026-09-15 code:

| | Execution time |
|---|---|
| `jit = on` (default) | **4,512 ms** — of which JIT: optimization 549 ms, emission 3,872 ms |
| `jit = off` | **49 ms** |

That cost is paid on **every page**, independent of the offset. The PostgreSQL slow-query log over seven 2,000-task loads recorded 56 statements over 3 s, **every one of them the page query** and none the pagination `COUNT`. Whether a given measurement paid it depended on whether statistics had caught up yet, which is why it appeared as one slow sample on some runs, as a 60 s outlier on another, and not at all on the fastest.

**With JIT off, one cost dominates: the `OFFSET`.** A whole-project load is `ceil(N / 200)` page requests. Each page skips the rows before it, and skipping a row is not free. `EXPLAIN (ANALYZE, BUFFERS)` of the last page of a 32,000-task project (`OFFSET 31800`, ordered by `wbs_path, name`) shows PostgreSQL producing **all 32,000 rows** — evaluating the task list's 21 per-task subqueries for each — and then discarding all but 200: **1,800 ms**, against **24 ms** for the same query at `OFFSET 0`. Page timings, each on a freshly created database:

| Tasks | First page | Middle page | Last page |
|---|---|---|---|
| 2,000 | 67 ms | 86 ms | 123 ms |
| 16,000 | 69 ms | 442 ms | 884 ms |
| 32,000 | 82 ms | 625 ms | 1.5 s |
| 100,000 | 113 ms | 3.3 s | **8.7 s** |

From 0.5 the Schedule will read with keyset pagination ([#3381](https://gitlab.com/trueppm/trueppm/-/issues/3381)), which removes the skip: each request seeks to where the previous one ended instead of producing and discarding the rows before it. Measured on 2026-11-30 on the development build, a 500-row keyset page cost about the same at the start, middle and end of the project (0.36, 0.32 and 0.35 s at 8,000 tasks; 0.45, 0.47 and 0.47 s at 16,000), while in the same run the page-number walk's last page cost 4 to 25 times its first from 8,000 to 32,000 tasks. The figures are in [how this ceiling is raised in 0.5](#how-this-ceiling-is-raised-in-05).

:::note[A heavily churned database was about three times slower]
The first sweep re-seeded one database at every size, deleting and re-inserting every task each time. At the largest sizes it measured about three times slower than a fresh database — 30.3 s for the last page at 100,000 tasks against 8.7 s, and 4.6 s at 32,000 against 1.5 s. Index bloat from that churn is the likely cause but has **not** been verified. The fresh-database figures are the ones this page publishes; a production database after large bulk deletes and imports may sit between the two until autovacuum catches up. The churned sweep is committed alongside the fresh one.
:::

**The pagination `COUNT` is no longer a meaningful cost.** The first page includes it, and the first page takes about 110 ms at 100,000 tasks. It used to dominate: `annotate_tasks_queryset`'s aggregate annotations made `.count()` recompute every annotation for every row ([#2815](https://gitlab.com/trueppm/trueppm/-/issues/2815)), measured at 457–503 ms against a 115 ms page on a 4,000-task project ([#2807](https://gitlab.com/trueppm/trueppm/-/issues/2807)). That figure and page 70 at 4,890 ms predate both #2814 and the JIT finding, and did not separate compile time from execution.

**What has already moved it.** On one machine at 2,000 tasks with JIT on, whole-project load fell from ~41 s on the 2026-09-15 code to ~14 s on `main` as of 2026-09-16. That span includes [#2814](https://gitlab.com/trueppm/trueppm/-/issues/2814), which replaced the aggregate annotations with subqueries and removed the query's `GROUP BY`, but it also includes every other change merged in between, and the gain has not been isolated to #2814. Turning JIT off, the only difference between the last two builds measured, took the same load from ~14 s to ~1.1 s.

### How this ceiling is raised in 0.5

With JIT off, the measured curve now has the shape the remaining costs predict:

| Step | Whole-project load | Growth for 2× the data |
|---|---|---|
| 1,000 → 2,000 | 0.50 s → 1.10 s | 2.2× |
| 2,000 → 4,000 | 1.10 s → 2.85 s | 2.6× |
| 4,000 → 8,000 | 2.85 s → 7.7 s | 2.7× |
| 8,000 → 16,000 | 6.8 s → 37.4 s | **5.5×** |
| 16,000 → 32,000 | 37.4 s → 112 s | 3.0× |

From 2,000 to 32,000 tasks — 16 times the data — the load takes about 100 times as long. The changes that bend this curve, in the order their measured effect now suggests, tracked on [#3383](https://gitlab.com/trueppm/trueppm/-/issues/3383):

| | What ships in 0.5 | Effect on the curve |
|---|---|---|
| [#3381](https://gitlab.com/trueppm/trueppm/-/issues/3381) | Keyset pagination on the task read | Will remove the `OFFSET` term. Measured below as serial whole-project walks: 5× faster than the serial page-number walk at 8,000 tasks, 8× at 16,000, 19× at 32,000 in the same run, and an estimated 30–75× at 100,000 (the page-number walk was not run there). The 0.4 Schedule fetches four pages at once, so the Schedule's own gain from 0.5 is expected to be smaller than these ratios |
| [#3382](https://gitlab.com/trueppm/trueppm/-/issues/3382) | A slim bootstrap projection, so the Schedule stops fetching 99 fields per task to draw a bar | Will paint the Schedule from one request carrying only the bar-drawing fields: about 1.0 KB of JSON per task against 2.8 KB for a full task row (a 200-task fixture, 2026-12-03), with none of the per-task subqueries evaluated. Projects above 20,000 tasks are refused that read and fall back to the paged walk. The full rows are still read alongside that first paint, so a cold Schedule load will cost the server more, not less: the bootstrap read plus the full keyset walk, where before it was the walk alone. First paint gets faster; total transfer, server work per cold load and the cost of every later refresh do not fall yet. Only the Schedule and the Grid will request it. No size above 4,000 tasks was measured, and the route's own ceiling is 20,000. Re-measured with the capacity harness on 2026-12-20 on a heavily loaded host: the bootstrap read took 630 ms (p95 751 ms) at 4,000 tasks against 3.4 s (p95 4.0 s) for the keyset walk on the same stack, 2.4 to 5.4 times faster across 100 to 4,000 tasks; read the ratio, not the absolute times. Raw data: [`results/2026-12-20-bootstrap/`](https://gitlab.com/trueppm/trueppm/-/tree/main/packages/api/perf/capacity/results/2026-12-20-bootstrap) |
| [#2341](https://gitlab.com/trueppm/trueppm/-/issues/2341) | Splice a remote `task_updated` into the cache instead of re-fetching | Will stop a plain field, status, progress, duration, actual-date, blocker, dependency, owner or assignee edit, closing or reopening a task, and a sprint milestone rollup from costing every open Schedule a whole-project load; creating, deleting or restoring a task and bulk changes ([#5635](https://gitlab.com/trueppm/trueppm/-/issues/5635)), planned-date, parent, order, sprint and story-point edits, and task notes will still re-fetch, as will a change that can move more than 1,000 rows ([#4950](https://gitlab.com/trueppm/trueppm/-/issues/4950)) |
| [#2815](https://gitlab.com/trueppm/trueppm/-/issues/2815) | Count on the unannotated queryset | Now small — the first page, count included, is 127 ms at 100,000 tasks |

**Keyset pagination, measured.** On 2026-11-30, on the development build that will become 0.5, one project per size on a freshly created database, the keyset walk against the 0.4 page-number walk on the same build and database minutes apart. Both are serial walks, one page after another. The 0.4 Schedule fetched four pages at once, so its real open time was lower than its serial walk: 3.4 s for one user at 8,000 tasks on 2026-09-16, against 6.8–8.4 s for the serial walk on the same host. The 0.5 keyset walk cannot fan out, because it has no page numbers to fan out over, so the ratio overstates how much sooner the Schedule will open; the four-at-a-time walk was not re-run here. The machine was the M5 Pro above but heavily loaded by unrelated work (see [Method](#method)), which made the page-number walk 3 to 5 times slower than on 2026-09-16; read the ratio, not the absolute times:

| Tasks | Keyset walk (500-row pages, serial) | Page-number walk (200-row pages, serial), same run | Serial-walk speed-up |
|---|---|---|---|
| 1,000 | 0.53 s | — | — |
| 2,000 | 1.12 s | — | — |
| 4,000 | 1.94 s (p95 2.01 s) | — | — |
| 8,000 | 5.4 s | 27.7 s | 5× |
| 16,000 | 14.3 s | 115 s | 8× |
| 32,000 | 30.0 s (22.9–53.2 s across 3 walks) | 560 s | 19× |
| 100,000 | 179 s (139–238 s across 3 walks), started at a 1-minute load average of about 20 | ~2–4 h, estimated, not walked. First and last page: 0.41 and 30.5 s; 500 pages at their mean gives 2.1 h. In this run that first-and-last-page method came out 20–43% below the measured walk at every size it could be checked (15.7 s against 27.7 s at 8,000, 92 s against 115 s at 16,000, 390 s against 560 s at 32,000), so the estimate is more likely low than high, and ~4 h is that 2.1 h corrected by the worst of those misses | roughly 30–75× |

The 1,000 to 4,000 rows are the harness's own sweep (21 walks each, one re-seeded database), taken while the 1-minute load average was between 4.7 and 6.4. They match the 2026-09-16 serial page-number walk at 1,000 and 2,000 tasks and are about a third faster at 4,000 (1.94 s against 2.6–3.05 s): below that size the `OFFSET` was never the large cost, so keyset moves the 2 s line only from about 3,000 tasks to about 4,000. Both sides of that comparison are serial walks; the 0.4 Schedule fetched four pages at once, so it opened sooner than those 2026-09-16 figures. Above that the curve straightens. Each doubling from 8,000 to 32,000 now costs about 2.1 to 2.6×, against 4.2× and 4.9× for the page-number walk in the same run, and the last page costs what the first does. What remains grows with the project because every page still evaluates the per-task subqueries, whose own cost rises with project size. That per-page cost is what [#3382](https://gitlab.com/trueppm/trueppm/-/issues/3382) targets. Raw data: [`results/2026-11-30-keyset/`](https://gitlab.com/trueppm/trueppm/-/tree/main/packages/api/perf/capacity/results/2026-11-30-keyset).

**Why the keyset page is 500 rows, not 200** ([#5334](https://gitlab.com/trueppm/trueppm/-/issues/5334)). Measured 2026-12-14 on the same Apple M5 Pro, PostgreSQL 16.14, one `seed_capacity` project of 5,000 tasks with `ANALYZE` run after the seed, 10 walks of each page size interleaved after 2 warm-up walks. These are in-process request times through the Django test client (routing, permissions, the query and serialization, no HTTP server or network), and the host was shared: the 1-minute load average, read at the start and end of the run, was between 18 and 27. Read them against each other, not against the HTTP figures above. A 500-row page took 263 ms at the median and 359 ms at p95 (1.4 MB of JSON); a 200-row page took 121 ms and 250 ms (0.56 MB). The larger page costs about 2.2 times as much at the median (1.4 at p95) for 2.5 times the rows. The walk totals settle it: 2.73 s median and 2.83 s slowest of 10 walks, in 10 requests each, against 3.77 s and 4.01 s in 25 requests each. Lowering the ceiling to 200 would make the Schedule's whole-project read about 40% slower and buy nothing, so it stays at 500. The same run timed the one-request Schedule bootstrap ([#3382](https://gitlab.com/trueppm/trueppm/-/issues/3382)) at 830 ms median and 939 ms slowest of 10 for all 5,000 tasks in 5.1 MB, about 1.0 KB per task against the full row's 2.8 KB. The bootstrap is followed by the full walk, so it speeds up the first paint, not the total. A re-run on 2026-12-20 (same machine and seed, 5 walks, 1-minute load average 11 to 12) reproduced those times (bootstrap 833 ms median, 500-row walk 2.66 s, 200-row walk 3.88 s) and also counted the SQL statements each whole-project read issues, which unlike a time does not depend on how busy the host is: **8** for the bootstrap in one request, **101** for the 500-row walk in 10 requests and **251** for the 200-row walk in 25. The bootstrap's count does not grow with the project; each walk's grows with its number of pages. The benchmark is `packages/api/tests/benchmarks/bench_task_page_size.py`.

**No other 0.5 number is promised here.** The remaining changes have a mechanism but not yet a measured outcome. The nightly budgets set in [#2826](https://gitlab.com/trueppm/trueppm/-/issues/2826) are gross-regression tripwires (roughly the observed ceiling plus headroom for run-to-run contention), not a capacity signal: a green nightly rules out a large regression, and confirms no improvement. This page has already published one figure that a better measurement overturned. When the work above is measured, the rows will carry numbers instead of mechanisms.

One thing that is **not** on this list, and is deliberately not: loading only the visible
part of the schedule. The outline numbers each task by its position among the siblings
actually loaded, so a partial task set renders *wrong* rather than merely incomplete.
Fetching less is a correctness hazard in a way that fetching more cheaply is not, which is
why every change above makes the fetch cheaper instead.

### Toward 100,000 tasks

:::note[Ships in 0.5]
The current release (0.4) refuses a project whose task durations and lags **sum** past 366,000 days, as if every task ran in series: about 73,000 tasks at a 5-day average, measured refusing at 64,000 ([#3830](https://gitlab.com/trueppm/trueppm/-/issues/3830)). From 0.5 the engine bounds the **longest dependency chain** instead, so parallel work no longer counts against the span; the sum keeps a separate, CPU-based ceiling of 3,660,000 days.
:::

A 100,000-task project is not usable today, and the whole-project load is only one of the reasons. Measured 2026-09-16 on `main` as of that date (the page-number walk 0.4 ships) with JIT off, one project and one user, with `ANALYZE` after seeding, on the M5 Pro above. Load times at 16,000 and above are from freshly created databases; the recalculation, memory and size columns come from the single re-seeded sweep described in the note above, where churn affects load time far more than memory:

| Tasks | Whole-project load | JSON sent to the browser | CPM recalculation | Recalculation peak memory | Task table on disk |
|---|---|---|---|---|---|
| 2,000 | 1.1 s | 4.6 MB | 1.7 s | 189 MiB | 6 MB |
| 8,000 | 6.8 s | 18 MB | 6.9 s | 357 MiB | 25 MB |
| 16,000 | 37 s | 37 MB | 14.0 s | 583 MiB | 46 MB |
| 32,000 | 112 s | 73 MB | 28.4 s | 1.0 GiB | 70 MB |
| 64,000 | not measured on a fresh database | 146 MB | **refused in 0.4** | 1.1 GiB | 129 MB |
| 100,000 | ~37 min (computed) | **229 MB** | **refused in 0.4** | 1.6 GiB | 208 MB |

Each part of the system runs out at a different size, and for a different reason:

| Part | What limits it | Where it runs out | Tracked on |
|---|---|---|---|
| **Opening the Schedule** | In 0.4, the `OFFSET` cost above. From 0.5, keyset pagination will remove it, leaving the per-page cost of the full task payload | 0.4: past the 2 s line near 3,000 tasks; ~37 s at 16,000. 0.5 development build, on a busy host: past it near 4,000; ~14 s at 16,000 and ~30 s at 32,000 | [#3381](https://gitlab.com/trueppm/trueppm/-/issues/3381) (measured above), [#3382](https://gitlab.com/trueppm/trueppm/-/issues/3382) |
| **Editing with others watching** | 0.4 re-fetches on every edit. From 0.5 a plain field, status, progress, duration, actual-date, blocker, dependency, owner or assignee edit, closing or reopening a task, and a sprint milestone rollup will read back only the rows they can move; creating, deleting or restoring a task, a bulk change, a planned-date, parent, order, sprint or story-point edit and a task note will still re-fetch the whole project for every open Schedule, as will a change that can move more than 1,000 rows | Each re-fetching edit costs each viewer a whole-project load — ~7 s at 8,000 tasks | [#2341](https://gitlab.com/trueppm/trueppm/-/issues/2341), [#2598](https://gitlab.com/trueppm/trueppm/-/issues/2598), [#4950](https://gitlab.com/trueppm/trueppm/-/issues/4950), [#5635](https://gitlab.com/trueppm/trueppm/-/issues/5635) |
| **The browser** | ~2.3 KB of JSON per task on 2026-09-16 (~2.8 KB on 2026-11-30), all held in memory, plus paint and hit-testing that scale with the task count | Never measured in a browser — 229 MB of JSON at 100,000 tasks on 2026-09-16; the 2026-11-30 keyset walk returned 275.8 MB | [#3832](https://gitlab.com/trueppm/trueppm/-/issues/3832), [#1539](https://gitlab.com/trueppm/trueppm/-/issues/1539), [#1540](https://gitlab.com/trueppm/trueppm/-/issues/1540), [#3119](https://gitlab.com/trueppm/trueppm/-/issues/3119) |
| **Schedule recalculation — limits** | The engine bounds the longest dependency chain at 366,000 days and the total of all task durations and lags at 3,660,000 days (a CPU bound: ~2 s to schedule at the cap) | A 100,000-task project at 20 days per task totals 2M and is within it; parallel work no longer counts against the span | [#3830](https://gitlab.com/trueppm/trueppm/-/issues/3830) |
| **Schedule recalculation — agile limits** | A scrum story's velocity worst case counts only along its dependency chain, but the sprint horizon summed over every scrum story must stay under 366,000 sprints | About 26,000 five-point stories in an all-agile project | [#4695](https://gitlab.com/trueppm/trueppm/-/issues/4695) |
| **Schedule recalculation — memory** | ~30 KB of resident memory per task in 0.4. From 0.5, plan **7 KiB per task per running recalculation, plus ~140 MiB per worker process**. Measured 2026-12-30 on the M5 Pro above (macOS, under heavy unrelated load), first-ever pass of one project of 10-task finish-to-start chains, fresh process per size: peak RSS 250 MiB at 16,000 tasks, 351 MiB at 32,000 and 554 MiB at 64,000, against 137 MiB before the pass. 0.5 will batch the write-back, release the engine's per-task copies before it, and load fewer task columns. The chart limits the worker pod to 2 GiB, shared by its `concurrency: 2` processes | Measured to 64,000 tasks, one recalculation at a time. Not measured: 100,000 tasks, two recalculations at once, Linux, denser dependency networks, summary phases, or a cross-project program. By extrapolation one 100,000-task recalculation needs about 0.8 GiB and two at once about 1.6 GiB, before the Celery parent process: too close to 2 GiB to rely on, so give the worker 3 GiB at that size | [#3831](https://gitlab.com/trueppm/trueppm/-/issues/3831) |
| **Schedule recalculation — time** | Linear, ~0.9 ms per task for the whole recalculation (includes more than the engine call; the engine call alone took about 0.01 ms per task at 5,000 tasks on one laptop), and repeated in full on every edit | Well inside the 480 s task limit at 100,000 tasks; the cost is per edit | [#235](https://gitlab.com/trueppm/trueppm/-/issues/235) |
| **Dependencies** | `MAX_DEPENDENCIES` and `MAX_EXPANDED_EDGES` = 100,000 in 0.4 and 250,000 from 0.5. The engine scheduled 100,000 tasks with 299,994 edges in 3.5 s and 357 MB, and 499,985 edges in 4.7 s and 454 MB (one run, mixed FS/SS/FF links, no calendars or summaries) | 250,000 edges — 2.5 per task at 100,000 tasks. The engine is not what binds; worker memory, above, binds first. Recalculation memory at this many edges was not measured through the API, and neither was the browser's WASM engine memory at this many edges. From 0.5 the Schedule's drag preview also bounds its own summary-link expansion at 250,000 edges, counted from leaf counts before anything is built; past it the preview falls back to the literal links, since the server refuses that network anyway ([#3853](https://gitlab.com/trueppm/trueppm/-/issues/3853)) | [#3825](https://gitlab.com/trueppm/trueppm/-/issues/3825) |
| **Monte Carlo** | `MC_TASK_CAP` = 5,000. The forward pass runs over chunks of runs; the sampled durations, one runs × tasks float64 matrix, are held whole up to 32M cells and replayed a row block at a time above that | Refuses above 5,000 tasks; ~475 MB at 50,000 × 1,000 runs if the cap were lifted (~785 MB with the matrix held, 2.1 GB before the chunked pass) | [#3825](https://gitlab.com/trueppm/trueppm/-/issues/3825), [#3824](https://gitlab.com/trueppm/trueppm/-/issues/3824), [#4953](https://gitlab.com/trueppm/trueppm/-/issues/4953), [#2273](https://gitlab.com/trueppm/trueppm/-/issues/2273) |
| **Import** | CSV/Excel parser limit | 5,000 rows per file | [#743](https://gitlab.com/trueppm/trueppm/-/issues/743) |
| **The database** | Not a constraint at this size | 208 MB for 100,000 tasks fits in `shared_buffers`; the first page stays at 127 ms | — |

:::note[Ships in 0.5]
The current release (0.4) re-fetches the whole project into every open Schedule on each remote edit. From 0.5 a collaborator's plain field edit (name, notes, labels, custom fields) reads back and splices just that task ([#2341](https://gitlab.com/trueppm/trueppm/-/issues/2341)). A status, percent complete, duration or actual-date edit will splice that row plus its cached ancestor summaries through single-row reads, with no list refetch ([#4950](https://gitlab.com/trueppm/trueppm/-/issues/4950)). A status change will also re-read the task's direct dependency successors, and adding, changing or removing one dependency will re-read its successor. A blocker flag edit will read back just that task, and a batch of new dependencies will re-read each successor. An owner or assignee edit will re-read the task plus every other loaded row that has an owner (only the rows already flagged overallocated when an assignment is removed), because rows do not say which person their owner is. A status change that closes a task while another row is flagged overallocated, or that reopens a task with an assignee or resource, will re-read those rows the same way, because it can move that flag on other rows. These other rows are read in batches of 100, and the whole list is refetched only when more than 1,000 of them could move. A sprint milestone rollup, announced by each save of a task in a sprint that targets a milestone, will re-read only the milestone row and its summaries. A burst that needs more than 20 single-row reads will still refetch the whole list, and so will creating, deleting or restoring a task and bulk changes ([#5635](https://gitlab.com/trueppm/trueppm/-/issues/5635)), a task note, and a sprint opening or closing. Overload flags on other rows will still be able to lag a duration or date change, including the schedule recalculation that follows it, until the next full load; that remainder is tracked on [#5634](https://gitlab.com/trueppm/trueppm/-/issues/5634). Overlapping Schedule loads will no longer be started: remote events that arrive while a load is running collapse into one follow-up load instead of cancelling it ([#4655](https://gitlab.com/trueppm/trueppm/-/issues/4655)).
:::

The seeded projects are flat — leaf tasks with no summary rows — and their dependencies are strictly forward-linked, so a real WBS will cost more in the per-row subqueries, and a real network's sum of durations will be smaller than a single chain's. Treat the table as the shape of the problem, not as a guarantee at any size.

### Many users, many projects, and programs

Everything above is one user opening one project. Three more measurements, same machine and build, show what changes when that is not true.

**Concurrent users on one project** cost far more than project size does, and the limit is the API process, not the database. Users open the same 8,000-task Schedule at the same moment, each fetching page 1 and then the rest four at a time, as the 0.4 web client does (from 0.5 it will follow the keyset cursor one page at a time; this table was not re-measured for that):

| Users at once | One uvicorn process (shipped default) | Four uvicorn workers |
|---|---|---|
| 1 | 3.4 s | 2.4 s |
| 2 | 5.3 s | 3.0 s |
| 4 | 11.0 s | 4.0 s |
| 8 | **22.5 s** | **7.3 s** |

With one process the API pins at one core (118%) while PostgreSQL still has room; with four workers the API used 434% and PostgreSQL 1,107% at eight users. The shipped image runs one process and the chart has no setting to change it — [#3833](https://gitlab.com/trueppm/trueppm/-/issues/3833) adds one; until then see [Raising the uvicorn worker count](#raising-the-uvicorn-worker-count), or scale `replicaCount`. Each edit a user makes then multiplies this: in 0.4 every edit re-fetches the whole project into every open Schedule. From 0.5 plain field, status, progress, duration, actual-date, blocker, dependency, owner and assignee edits, closing or reopening a task, and sprint milestone rollups will read back only the rows they can move, but a planned-date, parent, order, sprint or story-point edit will still re-fetch the whole project, because the client cannot tell which other rows it changes. The same applies to a change that can move more than 1,000 rows ([#4950](https://gitlab.com/trueppm/trueppm/-/issues/4950)) and to task notes. Creating, deleting or restoring a task and bulk changes will re-fetch it too until [#5635](https://gitlab.com/trueppm/trueppm/-/issues/5635).

**Other projects in the same database barely matter.** A 5,000-task project opened in 1.87 s on its own and in 2.14 s with 19 more 5,000-task projects beside it — 100,000 tasks in the database. The program rollup went from 15 ms to 27 ms and the project list from 15 ms to 30 ms. Per-project reads are indexed on the project, so a large workspace costs a little, not a lot.

**A program with cross-project dependencies recalculates as one project the size of the whole program.** Once a program holds an accepted cross-project dependency, every change to any member project re-runs CPM over every member's tasks together (ADR-0120). Measured on 0.4 with twenty 1,500-task projects: one project alone recalculated in 1.4 s and 176 MiB; the merged program — 30,000 tasks — took **36.1 s and 855 MiB**, in line with a single 32,000-task project. Every limit in [toward 100,000 tasks](#toward-100000-tasks) that is about recalculation — the span guard, worker memory, the dependency cap — therefore applies to the **program's total** task count, not to any one project's.

### Would bigger machines, or Kubernetes, help?

It depends on which limit you are hitting:

- **Many users at once — yes.** This is a throughput limit, and it scales out. More API workers or replicas is the single most effective change measured on this page (22.5 s → 7.3 s at eight users). Give PostgreSQL the cores to match: the chart's bundled PostgreSQL is limited to 2 CPU, and eight users needed eleven.
- **One large project opening — barely.** Each page request is a single query on a single PostgreSQL core, and the load grows about 100-fold for 16 times the tasks, so a core twice as fast buys well under twice the tasks. More cores and more replicas do not make one person's load faster. This is fixed in code, not in hardware: keyset pagination ([#3381](https://gitlab.com/trueppm/trueppm/-/issues/3381)) will remove the `OFFSET` term from 0.5, and the slim projection ([#3382](https://gitlab.com/trueppm/trueppm/-/issues/3382)) targets the per-page cost that remains.
- **Recalculating a large project or program — memory, yes.** Raise the Celery worker's `resources.limits.memory` above the chart's 2 GiB before a project or program passes ~50,000 tasks in 0.4. From 0.5, plan 7 KiB per task per concurrent recalculation plus ~140 MiB per worker process (measured to 64,000 tasks on macOS). At 100,000 tasks, which has not been measured, give the worker 3 GiB ([#3831](https://gitlab.com/trueppm/trueppm/-/issues/3831)). In 0.4 no amount of hardware gets past the serial-sum span guard ([#3830](https://gitlab.com/trueppm/trueppm/-/issues/3830)); 0.5 will replace it with a longest-chain bound.
- **The browser — no.** A 100,000-task Schedule was a 229 MB download on 2026-09-16 (275.8 MB on 2026-11-30), held in each user's browser. Server hardware does not change that.

### What was explicitly *not* measured

These are **untested**, not unbounded. Do not read silence as a guarantee.

| Dimension | Status |
|---|---|
| **Concurrent authenticated users, beyond one scenario** | **Measured once:** up to eight users opening one 8,000-task Schedule ([above](#many-users-many-projects-and-programs)). Not measured: mixed read/write traffic, more than eight users, or a multi-node deployment. With many API workers, database connections become the next constraint — [#2275](https://gitlab.com/trueppm/trueppm/-/issues/2275) (`ATOMIC_REQUESTS` with no connection pooler) |
| **Concurrent visitors on the public share-link demo** (`try.trueppm.com`, unauthenticated read-only board/schedule projections) | **Not measured.** This is a different, much lighter workload than the row above — a small fixed projection rather than an 8,000-task Schedule — so the number above does not transfer. [#4226](https://gitlab.com/trueppm/trueppm/-/issues/4226) added Valkey caching of the built projection (short TTL) and raised the demo overlay to 3 API/worker replicas, but did not add a load test for the share endpoint itself; treat this row as still open |
| **Concurrent WebSocket connections per project** | **Not measured** against a running deployment. The cost of sending one message to up to 200 connections is ([above](#real-time-messages-and-valkey-memory)). See [#2339](https://gitlab.com/trueppm/trueppm/-/issues/2339) — reconnect-storm scaling is a known open question |
| **Monte Carlo iterations at the task ceiling** | **Not measured**, but **capped**: `MC_TASK_CAP` (default `5000`) bounds the tasks a simulation will accept, alongside `MC_SIMULATION_CAP`. Within that cap it is untested. In 0.4 Monte Carlo runs on the request thread, so your gateway timeout binds before the cap does; from 0.5 the forecast run will execute on a Celery worker ([#2273](https://gitlab.com/trueppm/trueppm/-/issues/2273)), so the worker task's 300-second soft limit binds instead, and only the what-if will still run in the request |
| **Import size (rows)** | **Not measured here.** CSV/Excel import shipped in 0.4 ([#743](https://gitlab.com/trueppm/trueppm/-/issues/743)); its 10 MB / 5,000-row limit is enforced at the parser, not derived from this run. Note that importing to the row limit puts a project well past the whole-project Schedule ceiling above — the import preview warns when this would happen (see below), but does not block it |
| **Board rendering at scale** | **Not measured as a latency figure.** From 0.5 the board draws at most 50 cards per cell or phone column ([#1538](https://gitlab.com/trueppm/trueppm/-/issues/1538) / [#2340](https://gitlab.com/trueppm/trueppm/-/issues/2340)), so the number of cards in the DOM no longer grows with project size on the board (the Queue and Backlog lists are not windowed yet, [#5002](https://gitlab.com/trueppm/trueppm/-/issues/5002)); in 0.4 it renders every card |
| **Gantt interaction and browser memory at scale** | **Not measured.** [#3832](https://gitlab.com/trueppm/trueppm/-/issues/3832) adds the benchmark; [#1540](https://gitlab.com/trueppm/trueppm/-/issues/1540) / [#1587](https://gitlab.com/trueppm/trueppm/-/issues/1587) — O(N) hit-test per `pointermove` |
| **Sustained multi-day / multi-user soak** | **Not measured.** Every figure above is a point-in-time read sweep |

### Fidelity caveats

The seeded database is written with `bulk_create`, so it carries **no `django-simple-history` rows** and leaves `server_version` at 0. Neither is read by a schedule or task-list request, so read latency is unaffected — but **on-disk size and sync-delta timings would understate** an organically grown database. Generated dependencies are strictly forward-linked, which is tidier than a real plan's topology.

### Re-running this

:::caution[On 0.4 the harness does not start without a one-line change]
In 0.4 as shipped, `docker-compose.capacity.yml` hard-codes an 8-character database password, and `settings.prod` refuses to boot on any service credential shorter than 12 characters, so `api-init` exits before the first migration runs. On 0.4, substitute a longer password in the two places it appears: `POSTGRES_PASSWORD` under the `db` service, and the `DATABASE_URL` in the `&api_env` anchor ([#3826](https://gitlab.com/trueppm/trueppm/-/issues/3826)).

Planned for 0.5: the stack reads the password from `CAPACITY_DB_PASSWORD`, which you export in the next step, and the harness also gains the following. Until you are on a build that has them, do these by hand when you compare a result with this page:

- It will run `ANALYZE` after every seed. On 0.4 it does not, so a step can measure a plan chosen from stale statistics; run `ANALYZE` against the capacity database after each seed to get the steady state this page reports.
- It will record the chip model, the performance/efficiency core split and the Docker CPU, memory and swap allocation. On 0.4 it records only `os.cpu_count()`, so write down the machine and the Docker allocation yourself. A figure without them cannot be compared with anything, which is how two computers came to be published as one.
- It will discard 5 warm-up requests before the first measured whole-project load, as the task-list sweep already does, and it will take 21 samples per size instead of 7. On 0.4 the whole-project sweep has no warm-up and its "p95" is the slowest of 7.
- It will abort, without writing a result, when every failure in a step is a 401 or 403, and it will publish p50 beside p95. On 0.4 an authentication failure inside a step still counts as an error-rate breach.
:::

The numbers carry the version they were measured against so they can be compared next release:

The stack takes its secrets from the environment rather than from committed defaults, so mint throwaway values first — they are discarded with the stack. `CAPACITY_DB_PASSWORD` is read from 0.5 onward; on 0.4 the variable is ignored and you edit the compose file as described above:

```bash
export CAPACITY_INTEGRATION_KEY=$(python3 -c \
  'import base64,os; print(base64.urlsafe_b64encode(os.urandom(32)).decode())')
export TRUEPPM_CAPACITY_PASSWORD=$(python3 -c \
  'import secrets; print(secrets.token_urlsafe(16))')
export CAPACITY_DB_PASSWORD=$(python3 -c \
  'import secrets; print(secrets.token_urlsafe(18))')

docker compose -f packages/api/perf/capacity/docker-compose.capacity.yml up -d
python packages/api/perf/capacity/run_capacity.py --dimension all \
  --out packages/api/perf/capacity/results
docker compose -f packages/api/perf/capacity/docker-compose.capacity.yml down -v
```

Raw results are committed under `packages/api/perf/capacity/results/`: the 2026-07-26 sweep at the top level, the 2026-09-16 same-host run — every sweep, the steady-state diagnostics, `EXPLAIN` output, slow-query logs and the driver scripts — under `results/2026-09-16-same-host/`, and the 2026-11-30 keyset re-measurement with its same-build page-number control under `results/2026-11-30-keyset/`. The 2026-09-15 sweep's raw output was **not** committed.

:::note[This is a regression tripwire, not a capacity ceiling for you to plan against]
TruePPM runs a separate k6 harness (`packages/api/perf/load.js`) on the nightly schedule, and it does target a 1,000-task project. As of [#2826](https://gitlab.com/trueppm/trueppm/-/issues/2826) its under-load task rows carry budgets, but they are gross-regression tripwires — each is roughly the worst p95 observed across 15 nightlies (2026-09-04 → 2026-09-15) plus ~30% headroom, e.g. `task_list` ranged 5,105–50,447 ms across those nights, a ~10× spread on identical data. That spread is runner variance, not contention: no job in `.gitlab-ci.yml` carries a `tags:` key, so every job is free-scheduled across three self-hosted runners of differing capability, and the same commit running the same test split has been recorded at 326 s on one and 783 s on another ([#3671](https://gitlab.com/trueppm/trueppm/-/issues/3671)). Since [#5536](https://gitlab.com/trueppm/trueppm/-/issues/5536) the harness also times each endpoint alone, before the load starts, and compares it with a trivial request sent just before it. That separates what an endpoint costs on its own from the time it spends waiting behind other requests. Its budgets are provisional and wide, so only a large slowdown breaches one, and a smaller one shows only as a trend across nights. They are not capacity figures either.

Two things follow. A green nightly means "no gross regression," not "this page's numbers still hold" — read it as a floor, not a confirmation. And do not read the p95 figures themselves as a concurrency envelope; they are too noisy to be one, which is exactly why concurrent users appear as **not measured** above.
:::

## Before you commit

Load-test against your own workload before committing budget or hardware. The dominant cost is workload-specific — how many schedules are active and how often recalculations and Monte Carlo runs fire matters far more than raw user count. The project-size figures on this page are measured, on one machine; the team-size hardware figures are still **estimates** until a multi-user benchmark exists.

See [Deployment](/administration/deployment/) for the underlying Helm chart and Docker Compose topology, and [Networking](/administration/networking/#scaling-out) for where the load balancer sits and the checklist to work through before raising `replicaCount` past one.

## Browser-side measurement

Every figure above is server-side: the time to fetch the task list. The browser then has to parse, hold, number and paint the whole set, and that cost has not been measured. A Playwright benchmark (`packages/web/playwright.bench.config.ts`, `packages/web/e2e/bench/`) records, for one seeded project: time to first bar, time to interactive, JavaScript heap after load, long tasks during load, and `pointermove`-to-next-frame latency while scrolling. Each result file carries the OS, CPU, core count, RAM and browser version of the machine that produced it. It runs by hand or from the schedule-only `web:schedule-bench` CI job, never on a merge request.

**One size has been measured, once.** The figures below are a single run of the harness against a locally seeded 10,000-task project on the current payload. A single run is a data point, not a distribution: treat the numbers as indicative of the order of magnitude and expect them to move between runs, machines and builds.

Measured 2026-11-28 on an Apple M5 Pro (18 cores, 64 GiB RAM), macOS (Darwin 25.6.0, arm64), Chromium 151.0.7922.34 driven by Playwright 1.62.1, a production web build served by `vite preview`, and the API, PostgreSQL and the browser all on that one machine, so the 27 MB fetch is a loopback transfer with no network latency. The project was seeded by `seed_capacity --tasks 10000 --edge-ratio 1.2` and scheduled once by the CPM engine.

| Measure (10,000 tasks, current payload) | Result |
|---|---|
| Task payload fetched (20 keyset pages of 500) | 27,965,150 bytes (about 2.8 KB per task) |
| Time to first bar | 21.3 s |
| Time to interactive (first bar followed by a second without a long task) | 21.3 s (the long tasks all fell before the first bar) |
| Long tasks during load | 3, totalling 4,007 ms, longest 3,866 ms |
| JavaScript heap in use after load, after a forced garbage collection | 421.6 MiB (457.5 MiB reserved) |
| `pointermove` to next animation frame, 300 moves while scrolling | median 0.1 ms, 95th percentile 0.2 ms, maximum 35.5 ms |

The pointer figure is the time from the event to the next frame callback in a headless browser, which includes the hit test but also an idle main thread and no display refresh to wait for. It shows that a pointer move is not itself expensive here; it is not a measure of how smooth scrolling feels on a real display.

| Tasks | Payload | Result |
|---|---|---|
| 10,000 | full walk (the path before the slim bootstrap) | measured, above |
| 10,000 | slim bootstrap, then full re-read | not yet measured |
| 50,000 | slim bootstrap | not yet measured; the slim route refuses a project over 20,000 tasks (400 `schedule_too_large`), so this run is the full walk and the harness records it as such |
| 50,000 | full walk | not yet measured |
| 100,000 | slim bootstrap | not yet measured; same ceiling, so this is the full walk too |
| 100,000 | full walk | not yet measured |

From 0.5 the first bar will not wait for the dependency list either: the Schedule will draw its bars from the bootstrap and add links when the `/dependencies/` walk (200 rows per request) finishes. In one 10,000-task run before that change the first bar landed with the last dependency request; the change has not been re-measured in a browser.

The slim bootstrap ([#3382](https://gitlab.com/trueppm/trueppm/-/issues/3382)) is a one-request projection of about 1 KB per task against about 2.8 KB for the full row, but the Schedule still reads the full rows alongside it, so it lowers time to first bar and not total transfer, and a cold Schedule load costs the server the bootstrap read on top of the full walk. Whether it lowers time to interactive or heap is exactly what the empty cells above are for.

### How to run the browser benchmark

Follow `packages/web/e2e/bench/README.md`. In short: seed with `seed_capacity --tasks N --edge-ratio 1.2`, run the CPM engine on that project once, run `ANALYZE` on the database, start the API with `CSRF_TRUSTED_ORIGINS` set to the preview origin, serve a production build with `vite preview`, then run the harness twice per size:

```bash
BENCH_PROJECT_NAME="Capacity project 1" BENCH_PASSWORD=<password> \
  npx playwright test -c playwright.bench.config.ts                      # slim bootstrap, then full re-read
BENCH_PAYLOAD=full BENCH_PROJECT_NAME="Capacity project 1" BENCH_PASSWORD=<password> \
  npx playwright test -c playwright.bench.config.ts                      # full walk only
```

Each run writes a JSON result and a one-row markdown table to `test-results/bench/`, with the machine and browser stamp inside. `BENCH_DRY_RUN=1` runs the harness against a mocked 500-task project to check it works; those results are labeled and are not measurements. Publish a figure here only from a real run, with its stamp.

Three fixture findings from setting this up: `seed_capacity` used to write no committed start, so the Schedule listed every seeded task as unscheduled and drew no bars; it now writes one. It used to emit a repeated predecessor/successor pair now and then (44 of about 190,000 edges at 160,000 tasks), which the scheduling engine rejects, so those fixtures could not be scheduled at all; the seeder now skips a repeated pair. And deleting a large capacity program with `seed_capacity --reset` runs through the ORM cascade and took more than seven minutes at 160,000 tasks.
