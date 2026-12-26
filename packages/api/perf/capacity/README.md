# Capacity harness — the published scale envelope

This harness produces the numbers behind **"Tested envelope"** in
`packages/website/src/content/docs/administration/sizing.md` (issue #2391). It is a different instrument from
`../load.js`, and conflating the two would misread both:

|  | `perf/load.js` (k6) | `perf/capacity/` (this) |
|---|---|---|
| Question | "did this get slower than last night?" | "what has this been tested to hold?" |
| Runs | nightly in CI, shared runner | on demand, off-CI, dedicated stack |
| Load | fixed profile | stepped up until first sustained breach |
| Verdict | trend / tripwire, `allow_failure` | a published number, or explicitly *not measured* |

## Why it is not k6

`load.js` needs k6 installed. This harness is plain Python against `requests` +
`websockets`, both already in the API environment, so any contributor with the
venv can reproduce a published figure without installing anything. A capacity
number nobody can re-run is a marketing claim, not a measurement.

## The stack under test

`docker-compose.capacity.yml` — an isolated stack under the `trueppm-capacity`
project name with its own volumes and ports (API 28000, Postgres 25432). It never
touches the dev stack's database.

It deliberately runs **`settings.prod` with `DEBUG=False` and the shipped image's
default CMD**. That default is a **single uvicorn process** (`Dockerfile:101`, no
`--workers`), which is itself one of the headline constraints — overriding it here
would measure a stack nobody deploys.

The `api` service has **no source mount**, so every measured number comes from the
packaged code as shipped. Only the on-demand `seeder` service mounts the working
tree, and seeding is not a measured path.

`CAPACITY_FULL_LOAD_PAGINATION` selects how `full_project_load` reads the project: `keyset` (default) or `offset` for the old page-number walk, or `bootstrap` for the one-request slim projection the Schedule paints its first frame from (`GET /schedule-tasks/`, #3382). Any other value stops the run with an error rather than falling back to a walk under the wrong label. The Schedule issues the bootstrap **and** the keyset walk on a cold load, so a cold load's server cost is the `bootstrap` and `keyset` figures added, not either one. Above the route's ceiling (20,000 tasks) the bootstrap answers `400 schedule_too_large`; the step then records `{"400": N}` in its `status_histogram` and breaches, and that breach is the configured ceiling, not a measured capacity limit: do not publish it as one. The whole-project figures published in `administration/sizing.md` were taken with `keyset` on 2026-11-30 (`results/2026-11-30-keyset/`, which also carries a same-build `offset` control); the 2026-09-16 figures under `results/2026-09-16-same-host/` were taken with `offset`.

`seed_capacity` now sets `planned_start` to the project start on every task and skips a repeated predecessor/successor pair. Capacity results recorded before this change used the earlier fixture, which set no start on any task and could contain repeated pairs.

## Running it

```bash
# 0. Mint the three throwaway secrets this stack needs. All are supplied from
#    the environment rather than committed: a literal key or password in a
#    tracked file is a secret-scanner finding however disposable it is. Same
#    `${VAR:?}` pattern the prod compose uses.

#    a. Fernet key for the integration-PAT boot guard (#1002).
export CAPACITY_INTEGRATION_KEY=$(python3 -c \
  'import base64,os; print(base64.urlsafe_b64encode(os.urandom(32)).decode())')

#    b. Password for the load driver's account, capacity@trueppm.local (#2457).
#       `seed_capacity` creates the account with it and `run_capacity.py`
#       authenticates as it, so both read this one variable. Export it in the
#       same shell you run both from; the value is thrown away with the stack.
export TRUEPPM_CAPACITY_PASSWORD=$(python3 -c \
  'import secrets; print(secrets.token_urlsafe(16))')

#    c. Datastore password, shared by Postgres and the API's DATABASE_URL. It
#       must be at least 12 characters: `settings.prod` (which this stack runs)
#       refuses to boot on a shorter service password. A URL-safe alphabet is
#       required because it is interpolated into the connection URL.
export CAPACITY_DB_PASSWORD=$(python3 -c \
  'import secrets; print(secrets.token_urlsafe(18))')

# 1. Bring the isolated stack up (from repo root)
docker compose -f packages/api/perf/capacity/docker-compose.capacity.yml up -d

# 2. Sweep one dimension, or all of them
python packages/api/perf/capacity/run_capacity.py --dimension tasks
python packages/api/perf/capacity/run_capacity.py --dimension all --out packages/api/perf/capacity/results

# 3. Tear it down — `-v` also drops the seeded database
docker compose -f packages/api/perf/capacity/docker-compose.capacity.yml down -v
```

The runner re-seeds the database at each step via `manage.py seed_capacity`, so a
sweep is destructive **to the capacity stack only**.

## Gates

A step "breaches" when p95 > **2000 ms** or the error rate > **1%**.

2 s is the "still usable" line for opening a schedule — past it the Gantt reads as
broken rather than slow. The error gate is near-zero deliberately: a ceiling that
starts returning 500s is a different and worse failure than one that merely gets
slow, and the envelope must not conflate them.

## The host-noise control — read this before trusting any number

This harness runs on a developer workstation that is not otherwise idle. During
development the **same 2,000-task read measured 253 ms on a quiet host and
4,147 ms at load average 14** — a 16× swing with identical data. Publishing either
number unqualified would be meaningless.

So every step also measures `/api/v1/auth/me/` (`CONTROL_PATH` in the code), which
does one indexed `auth.User` primary-key lookup plus a serializer call — cost that
does not grow with however much data the stack has been seeded with, and no
project- or task-scoped query — and records the host load average. If that control
exceeds **150 ms** the step is retried up to 3 times; if it stays high the step is
recorded with `contaminated: true` and **must not be published**. Contaminated
steps are kept in the results rather than dropped — silently discarding them would
misreport the sweep as having covered ground it did not.

**Why the control is authenticated (#3828).** The control used to poll the
unauthenticated `/api/v1/health/`. A sweep that runs longer than
`ACCESS_TOKEN_LIFETIME` (15 minutes) lets its cached JWT expire mid-run — the
harness minted the token once and never refreshed it — and every request past that
point fails with `401` at the speed of an auth rejection (~4.8 ms), not a database
read. The 16,000-task step of a 17m51s `tasks` sweep recorded `error_rate=0.9667`
this way and was published as a capacity ceiling; a targeted re-run at the same
sizes returned `200` on every request, with the API container's memory flat and
`OOM=false`. Nothing was exhausted — the sweep had simply logged itself out.
`/api/v1/health/` needs no token, so it stayed green (~6.7 ms) for the entire
step and never saw the failure it existed to catch. The control now polls an
authenticated endpoint instead, so an expired or rejected token is now seen by the
control. A rejection is fast (~5 ms), so it does not inflate the control's latency;
what catches it is the failure itself, which raises `InstrumentFault` (see below).
**Fixed alongside it:** the token cache is now
time-aware (`TOKEN_REFRESH_AFTER`, refreshes at ~10 minutes — well inside the
15-minute lifetime) instead of cached for the life of the process, checked once
per attempt and before each `full_load` walk rather than per request
so the anti-credential-stuffing throttle is not tripped; and every step's results
now carry a `status_histogram` (e.g. `{"401": 29, "200": 1}`) alongside
`error_rate`, so a wall of `401`s is distinguishable from a wall of `500`s or
timeouts without re-running the sweep.

**An all-401/403 step is an instrument fault, not a ceiling.** Refreshing the
token makes the failure unlikely; it does not make it impossible (a revoked
account, a rotated secret, a throttled login). `measure_step` therefore raises
`InstrumentFault` when every failed request in a step, or in its control samples,
was a 401 or 403. The sweep exits with status 2, prints the status histogram to
stderr, and writes **no** result file. An overloaded API returns 5xx, timeouts or
slow `200`s; it does not selectively reject credentials, so a step that fails
only on auth measured the harness, and recording it would publish a plausible
wrong number.

**Every seed is followed by `ANALYZE`.** `seed_capacity` bulk-loads and `--reset`
rewrites the tables, so until autovacuum runs the planner works from stale or
absent statistics. Without the explicit `ANALYZE` a step measures whichever plan
those statistics produce, and autovacuum landing mid-step moves the answer
part-way through a sweep. `seed_capacity` now ends with its own `ANALYZE`; the harness
keeps this one so that a run pointed at an older seeder is still analyzed.

**Warm-up and sample counts.** Both `tasks` and `full_load` discard
`WARMUP_REQUESTS` (5) requests before the first measured sample. `full_load`
takes `FULL_LOAD_SAMPLES` (21) samples per step, up from 7. The percentile index
is `int(n * 0.95)`, which selects the slowest sample for every n up to 20 and the
second-slowest first at n=21, so 21 is the smallest count at which one outlier
cannot set p95 alone. It is still a coarse statistic, which is why every step also
records and prints `p50_ms`. Read p50 for the typical cost and p95 as a tail
indicator, not as a tight bound.

All three secrets from step 0 are checked before anything is
seeded, so a missing or too-short one fails in a second with a message naming it.

**Known limitation of the control.** Neither the old nor the new probe touches
project- or task-scoped tables, so it detects host **CPU** starvation and auth
failures but not **database** contention on the tables under test. A step can pass
the control and still be noisy. This is why `concurrent_users` is published as
*not measured* rather than as a number — see below.

**Operational lesson.** Any capacity sweep that runs longer than the access-token
lifetime will fabricate a ceiling at whatever step it happens to be on when the
token expires, unless the token is refreshed mid-sweep and the control can see an
auth failure. Both are now true of this harness; if `ACCESS_TOKEN_LIFETIME` is ever
changed in `packages/api/src/trueppm_api/settings/base.py`, re-check that
`TOKEN_REFRESH_AFTER` in `run_capacity.py` still leaves a comfortable margin under it.

## Dimensions

| Dimension | What it measures | Status |
|---|---|---|
| `tasks` | first page of the task list at rising project sizes | measured |
| `full_load` | every page of one project — what the Schedule pays before drawing a bar (#2277) | measured |
| `edges` | dependency-list read at rising edge density | measured, no breach found |
| `workspace` | project-list read at rising project and total-task counts | measured, no breach found |
| `concurrency` | concurrent authenticated readers | **not measured — irreproducible here** |

### Why `concurrent_users` is not published

Three runs of the identical single-reader step returned **90,433 ms**, **11,959 ms**
and **3,037 ms**, against **1,319 ms** for the same read in the `tasks` sweep. The
first two were partly a harness defect — too few samples and no warm-up, so p95 was
essentially the cold first call after a re-seed, now fixed. The residual spread is
host contention that the control does not catch (see the limitation above).

A concurrency ceiling asserted from that spread would be invented. It is recorded
as untested until it can be run on a quiet, dedicated host.

## What a result file contains

`results/capacity-<dimension>.json` carries the gates, the host description
(platform, CPU count, chip model, performance/efficiency core split, load
average, and the Docker VM's CPU, memory and swap allocation, each `null` when
it could not be read), the **git SHA the measured image was built
from**, and every step with `p50_ms`, `p95_ms`, `error_rate`, `status_histogram`,
`control_p95_ms`, `load_avg`, `attempts` and `contaminated`. A number without its
SHA and host is not repeatable, so both are recorded rather than assumed.
`status_histogram` (e.g. `{"200": 29, "401": 1}`) is the per-status-code breakdown
behind `error_rate` — added after #3828, where a bare error rate could not tell a
reader whether a step failed on auth, on the database, or on something else.

## Fidelity caveats

`seed_capacity` writes rows with `bulk_create`, which skips per-row `save()`. So the
seeded database has **no `django-simple-history` rows** and leaves `server_version`
at 0. Neither is read by a schedule or task-list request, so read latency is
unaffected — but on-disk size and any sync-delta measurement would understate an
organically grown database. Dependencies are generated strictly forward, which is
acyclic by construction and tidier than a real plan's topology.
