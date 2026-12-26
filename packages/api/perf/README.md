# API perf/load harness

`load.js` is a [k6](https://k6.io) script that exercises TruePPM's hot read
endpoints under concurrency. It runs nightly in CI as the `perf:load` job and can
be run locally against a dev stack.

## What it is (and isn't)

This is a **relative-regression harness**, not a capacity test. In CI it drives a
single in-pipeline `uvicorn` process on shared runner hardware, so the absolute
latency numbers are **not** representative of production. Its value is:

- **Trend** — the same harness against the same seed each night; a sudden p95
  jump points at a regression (a new N+1, a dropped index, a full-table scan).
- **Tripwires** — the `thresholds` in `load.js` are deliberately loose. k6 exits
  non-zero on a breach, but the CI job is `allow_failure: true`, so a breach is a
  triage signal (warning + artifact), never a red merge gate.

Per-MR N+1 protection lives elsewhere and stays there: the query-count guards in
`tests/apps/projects/test_perf_n_plus_one.py` (#1482) assert *work done*, are
deterministic, and block MRs. This harness complements them by measuring behavior
under concurrent load, which a query count can't.

## Two windows: alone, then under load

The run has two parts that never overlap (#5536):

| Window | Load | What its rows answer | What gates |
|---|---|---|---|
| `solo_reads`, first 90 s at most | 1 VU, one request in flight | "What does one request to this endpoint cost?" | all five endpoints, as a multiple of a reference request |
| `hot_reads`, the next 55 s | 20 VUs, the original mix | "Does the stack keep up?" | `task_list` and `task_list_deep`, in milliseconds |

Under load, every request waits its turn in one `uvicorn` process, so a cheap read
is recorded with the wait included. Measured on one machine on 2026-12-25, a project
list with a median of 35 ms alone had a p95 of 1,639 ms under load. In December
2026 `project_list` breached its budget two nights running. The endpoint had not
changed. Measured alone on one machine, before and after the commits in question:
12 queries both times, 24.6 ms then 24.5 ms. `program_list` was the same: 5 queries,
14.1 ms both times. What had changed was the
**task** list in the same mix, which took 1.7x as long per request and so lengthened
the queue. How much of the breach was that and how much was the runner is not known,
which is the problem with the measurement.

The solo window divides each read by a `GET /health/` sent just before it. A slow
runner slows both, so most of the runner's speed cancels out. Two limits:

- A cost added to **every** request raises the reference too, and makes every
  multiple smaller. Watch the `reference` row for that.
- A multiple is not a count of work. A new per-row query on a two-project list is far
  too small to breach. The query-count guards named above catch that.

## Endpoints covered

Mirrors QA plan §9: project list (#1482 N+1 path), task list, program list, and
the sync delta. The task/sync reads are data-driven off the fixture — no
hard-coded UUIDs. In the solo window the tag is the same name with a `solo_` prefix,
and the multiple is the `solo_cost` metric tagged with the plain name.

| Tag | Request |
|---|---|
| `solo_reference` | `GET /health/`, without the token |
| `project_list` | `GET /projects/` |
| `program_list` | `GET /programs/` |
| `task_list` | `GET /tasks/?project=<id>&page_size=200` — page 1, mirroring what `useScheduleTasks` actually requests |
| `task_list_deep` | the same read at the **last** page, so the OFFSET cost in #2814 lands on the trend line |
| `sync_delta` | `GET /projects/<id>/sync/` |

## Fixture size is part of the measurement

Read this before comparing any two runs.

CI seeds **two** projects: `seed_integration_fixtures` (one task, the login and
smoke fixture) and `seed_capacity` at `PERF_FIXTURE_TASKS` tasks. The harness
targets the capacity project **by name** (`PERF_PROJECT_NAME`, default
`Capacity project 1`), and the digest prints the row count it measured.

Both of those are deliberate, and both are scar tissue from #2816:

- Until then the script took `results[0]` of `/projects/`, which in CI was the
  one-task fixture. **Every `task_list` number the nightly ever reported was the
  latency of serializing a single row.** None of the three regression classes the
  harness advertises was detectable at that size — on one row a dropped index and
  a full-table scan produce the same plan, and an N+1 is one extra query. It is
  why #2767's 3.3x swing survived a 20-commit bisect: no data-scale hypothesis can
  move a one-row query, and the real cause was per-request fixed cost plus runner
  contention.
- With two projects seeded, `results[0]` is whichever the list happens to order
  first — and !1953 has already changed task ordering once. Resolving by name
  makes the target independent of that.

The digest also prints how many projects and programs the two lists returned. Until
#5536 the measuring account belonged to no program, so **every `program_list` number
before then timed an empty page**. `seed_capacity --member-email` now grants the
program as well. Do not compare `program_list` across that change.

**The seed ends with `ANALYZE`** (#5539). A bulk load leaves the planner without
statistics until autovacuum reaches the tables, about a minute later. The first nightly
with a solo window started inside that minute: on unchanged code `task_list_deep` took
1.8 to 2.1 s for the first 51 seconds, then 0.3 to 0.4 s, and three medians breached.
Load a fixture any other way and you must run `ANALYZE` yourself before measuring.
Nightlies before the solo window (#5536) went straight from the seed to the loaded
window, so their under-load rows were probably taken inside that minute too.

If `PERF_PROJECT_NAME` does not match anything, the harness falls back to the
first visible project and **says so loudly** in the job log. Treat that warning as
"this run's `task_list` numbers are not comparable to any other night's", not as
noise.

## Reading the output

The run prints a digest to the job log and writes the full k6 metrics blob to
`perf-summary.json` (kept as a CI artifact for 30 days). This is one local run, not a
nightly:

```
=== TruePPM perf/load digest ===
iterations:            112 (under load)
http_req_failed:       0.00%  (under load)
                       0.00%  (whole run)
task_list fixture:     1000 tasks
list fixtures:         2 projects, 1 programs
p95 all endpoints:     2520 ms  (aggregate under load — not gated)

Alone, nothing else in flight (median, and multiple of the reference request):
  reference            7.7 ms      1.0x
  program_list        24.0 ms     3.3x  /    7x  ok
  project_list        34.6 ms     4.3x  /    9x  ok
  sync_delta         166.3 ms    22.8x  /   57x  ok
  task_list_deep     208.3 ms    25.7x  /   60x  ok
  task_list          162.4 ms    19.8x  /   50x  ok

Under load, p95 by endpoint (ms):
  program_list      1436  /     --  untracked
  project_list      1639  /     --  untracked
  sync_delta        2753  /     --  untracked
  task_list_deep    2592  /  50000  ok
  task_list         2452  /  58000  ok

RESULT: all thresholds within budget
================================
```

**Alone** rows read `median ms, multiple / budget`. The multiple is the median of the
per-sample ratios, so it is close to the two medians divided but not equal to it.
`BREACH (no samples)` means the endpoint or the reference never answered 200: there is
nothing to judge, and that fails instead of passing.

**Under load** rows read `p95 / budget` in milliseconds. `p95 all endpoints` is an
average across every endpoint in that window and no threshold gates it. `iterations`
counts that window only, so it stays comparable with older nightlies.

`http_req_failed` is gated twice, at 1% each time. The solo window adds about 200 requests
that hardly ever fail, so on a slow runner a few failures under load can be over 1% of
the loaded requests and still under 1% of the run. The first figure is the one to read.

`task_list fixture` is the row count behind the two task rows. A `task_list` p95
is only comparable to another run's if both measured the same number of rows, so
check this line before reading a jump as a regression.

`ok` / `BREACH` come from k6's own threshold verdict rather than being re-derived
from the value, so the digest can never disagree with the exit code.

`untracked` means the row is measured but has no budget in that window. k6 only records a
tagged submetric when a threshold references the tag, so an endpoint with no
threshold is invisible — it produces no row, no artifact entry, and no trend.
Such endpoints are therefore given an always-true `p(95)>=0` threshold purely to
materialize the submetric.

### Endpoint budgets

**Alone.** Each budget is twice the highest median multiple below, rounded. They are
**provisional**: every number comes from one developer machine (2026-12-25, Apple
silicon, PostgreSQL in Docker, k6 0.50.0, 20 samples per run), because no nightly has
run this window on analyzed tables yet. Replace them once 15 nightlies after #5539 have,
by the same rule (#5540). The runs
cover the tree before the #5536 regression and the tree that fixes it.

| Condition | `program_list` | `project_list` | `task_list` | `task_list_deep` | `sync_delta` |
|---|---|---|---|---|---|
| light host load, 7 runs | 3.0-3.5 | 3.9-4.5 | 17.0-22.0 | 23.4-29.1 | 17.4-23.4 |
| server held to background CPU priority, 2 runs | 3.2-3.4 | 4.0-4.1 | 23.7-24.6 | 28.4-29.2 | 26.4-28.4 |
| test suite running on 4 workers, 3 runs | 3.2-3.3 | 4.3-4.4 | 19.5-21.4 | 22.8-29.0 | 18.9-22.9 |
| **Budget** | **7** | **9** | **50** | **60** | **57** |

The two list multiples barely move, so their budgets catch a doubling. The three heavy
rows move by up to 1.6x with no code change, so theirs catch only a larger one: the
regression behind #5536 made `task_list` 1.7x slower and read 28 to 32 here, which is
**inside** the budget. Its guard is a test that pins the length of the SQL statement,
`test_task_list_builds_the_baseline_verdict_only_when_it_can_apply`.

Part of that cost is still there for some readers. The capacity fixture has nobody below
full time, so this harness never pays it. A Scheduler or above on a project where a
part-timer has open work, and that part-timer, still get the longer statement: about
40,200 characters against 28,700. It added about 20 ms to building the statement, and
30 to 100 ms to a 200-row request in noisy local timings.

**Under load.** `task_list` and `task_list_deep` were baselined in **#2826** from 15
nightlies against the 1,000-task fixture (2026-09-04 → 2026-09-15). The two list
columns are kept as the record of how far a queueing number moves on unchanged code;
they no longer set a budget. Per-night p95 (ms):

| date | iterations | `program_list` | `project_list` | `task_list` | `task_list_deep` |
|---|---|---|---|---|---|
| 09-04 | 70 | 1895 | 2208 | 12815 | 9429 |
| 09-05 | 36 | 3097 | 3256 | 21345 | 23602 |
| 09-06 | 69 | 2637 | 3352 | 5240 | 6468 |
| 09-07 | 20 | 156 | 493 | 50447 | 38850 |
| 09-08 | 84 | 1913 | 1918 | 6295 | 3970 |
| 09-09 | 55 | 2094 | 2753 | 18519 | 13080 |
| 09-10 | 79 | 1394 | 1582 | 11919 | 8623 |
| 09-11 01:32 | 57 | 3571 | 3224 | 6676 | 7423 |
| 09-11 05:07 | 75 | 1593 | 1756 | 9032 | 9530 |
| 09-12 | 81 | 1365 | 1478 | 11149 | 9825 |
| 09-13 | 47 | 402 | 830 | 11668 | 13248 |
| 09-14 | 38 | 197 | 450 | 17018 | 17727 |
| 09-15 03:24 | 74 | 2529 | 2485 | 5105 | 4747 |
| 09-15 05:07 | 41 | 389 | 517 | 14496 | 16317 |
| 09-15 12:02 | 46 | 2844 | 3033 | 18622 | 11714 |

Each budget is the observed ceiling in that table times roughly 1.3 (30%
headroom), rounded. It is a gross-regression tripwire, not an SLA:

| Endpoint | Ceiling | Budget |
|---|---|---|
| `task_list` | 50447 | `p(95)<58000` |
| `task_list_deep` | 38850 | `p(95)<50000` |

`task_list`'s budget is capped at 58,000 rather than the arithmetic ~65,600: k6's
default per-request timeout is 60 s and `load.js` does not override it, so a
response that actually took 65 s would already have aborted as a request error
(`http_req_failed`) instead of landing in `http_req_duration` as a slow success. A
budget above ~60,000 could never be exercised, so it is capped just under that
wall instead of extrapolating past it.

The wider 15-night sample also complicates the original "faster task reads → more
list-request concurrency → higher list p95" story from the 2026-08-14 breach:
09-07 has both the fewest iterations *and* the slowest task reads *and* some of
the lowest list p95s. Contention on shared CI hardware remains the working
explanation for the spread; it is just not a clean function of iteration count
once more nights are in the sample.

`sync_delta`, `project_list` and `program_list` are `untracked` under load, with the
always-true `p(95)>=0` expression (`UNTRACKED_EXPR` in `load.js`). Their cost is gated
in the solo window.

## Run it locally

```bash
# 1. Boot the stack and seed fixtures (from repo root)
make up
docker compose exec api python manage.py seed_integration_fixtures

# 2. Seed the task-scale fixture the task-list reads are measured against, and
#    grant the account from step 1 access to it. Skipping this step leaves you
#    measuring a ONE-task project — see "Fixture size is part of the measurement".
export TRUEPPM_CAPACITY_PASSWORD=$(python3 -c \
  'import secrets; print(secrets.token_urlsafe(16))')
docker compose exec -e TRUEPPM_CAPACITY_PASSWORD api python manage.py seed_capacity \
  --projects 1 --tasks 1000 --edge-ratio 1.2 --member-email '<seeded-email>'

# 3. Mint a JWT for that seeded user
TOKEN=$(curl -sf -X POST http://127.0.0.1:8000/api/v1/auth/token/ \
  -H 'Content-Type: application/json' \
  -d '{"username":"<seeded-email>","password":"<password>"}' \
  | python -c 'import sys,json; print(json.load(sys.stdin)["access"])')

# 4. Run the harness
k6 run -e BASE_URL=http://127.0.0.1:8000 -e PERF_TOKEN="$TOKEN" packages/api/perf/load.js
```

The harness looks for a project named `Capacity project 1` and warns loudly if it
finds none, falling back to whatever project it can see. Override the name with
`-e PERF_PROJECT_NAME='<name>'` to point it at a different fixture.

Install k6 from <https://k6.io/docs/get-started/installation/> (Homebrew:
`brew install k6`).

## Cadence in CI

The `perf:load` job is schedule-only (`rules: if $CI_PIPELINE_SOURCE ==
"schedule"`) and non-gating (`allow_failure: true`). Like `api:fuzz` (which,
unlike this job, fails its scheduled pipeline), it
piggybacks on the existing nightly schedules that the workflow allowlist admits
(`SONAR_SCHEDULED`, `SSO_NIGHTLY` or `REGISTRY_NIGHTLY`, #2092) — it runs on those scheduled pipelines and never
on MR/push pipelines.

A dedicated weekly schedule with its own flag was the original intent, but
**pipeline-schedule variables are disabled for this project/group** (#2280), so
there is no per-schedule flag to gate on — piggybacking on the nightly is the
working equivalent of `api:fuzz`'s cadence. If schedule variables are re-enabled
later, the job can be moved back onto its own `PERF_SCHEDULED` schedule.
