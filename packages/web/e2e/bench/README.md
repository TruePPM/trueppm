# Schedule scale benchmark (#3832)

Measures what the browser pays to open the Schedule for a project of N tasks:
time to first bar, time to interactive, JS heap after load, long tasks during load,
and `pointermove` to next-frame latency while scrolling. It is **not** part of
`web:e2e`: it lives in `*.bench.ts` files under its own Playwright config
(`playwright.bench.config.ts`), so `npx playwright test` from the web package never
collects it (`npx playwright test --list` shows no bench entries).

## Run it

Seed a stack with `seed_capacity` (it writes 10,000 tasks in about 10 seconds and
100,000 in about a minute), rename each project so it can be addressed by name, serve
a **production** build, and point the harness at it.

```bash
cd packages/api
export TRUEPPM_CAPACITY_PASSWORD=$(python3 -c 'import secrets; print(secrets.token_urlsafe(16))')
python manage.py seed_capacity --projects 1 --tasks 10000 --edge-ratio 1.2 \
  --member-email ci@trueppm.test

# Run CPM once (a Celery worker does not see a bulk seed). Unscheduled tasks all sit at
# the seed's January 2026 start, and the timeline then opens with no bar in view.
# ANALYZE after it: CPM rewrites every task, so the seed's statistics are out of date.
python manage.py shell -c "from trueppm_api.apps.projects.models import Project; \
  from trueppm_api.apps.scheduling.tasks import recalculate_schedule; \
  recalculate_schedule.apply(args=[str(Project.objects.get(name='Capacity project 1').pk)], throw=True); \
  from django.db import connection; connection.cursor().execute('ANALYZE')"

# Start the API with CSRF_TRUSTED_ORIGINS=http://127.0.0.1:4173 (the preview origin).
# `vite preview` rewrites Host when it proxies /api, so without it the API refuses the
# session refresh as cross-site and the Schedule never draws.

cd ../web && npm run build
API_URL=http://127.0.0.1:8000 npx vite preview --host 127.0.0.1 --port 4173 &

BENCH_BASE_URL=http://127.0.0.1:4173 BENCH_PASSWORD=<password> \
BENCH_PROJECT_NAME="Capacity project 1" \
  npx playwright test -c playwright.bench.config.ts
```

`seed_capacity` always names its project `Capacity project 1` and reuses the program
code, so to hold several sizes in one database rename the project and its `code`
between seeds (the 10k/50k/100k project names in `sizing.md` are `Bench <N>`).

Results land in `test-results/bench/schedule-<project>-<payload>.json`, with the OS,
CPU, core count, RAM and browser version recorded in every file. A figure without
that block is not publishable (the lesson of #3829).

A run that never reaches first bar writes `failure-<payload>.log` (the measured page's
console, page errors, failed and 4xx/5xx requests) and `failure-<payload>.png` next to
the results, and a refused session refresh fails at once rather than after the 10-minute
wait. Playwright's own output goes to `test-results/bench-playwright/`, so the second
run of a pair does not delete the first run's results.

## Payload modes

`BENCH_PAYLOAD=slim` (default) is the app as shipped: one `GET /schedule-tasks/`
paints the first bars (#3382), then the full rows are re-read. `BENCH_PAYLOAD=full`
answers `/schedule-tasks/` with 404 (what a server that predates #3382 does), so the
Schedule takes the full keyset walk only. Run both for every size: that pair is the
numbers #3119 asks for.

The slim route refuses a project over **20,000 tasks** (400 `schedule_too_large`) and
the app then walks the full list. At 50,000 and 100,000 tasks a `slim` run therefore
measures the full walk; `bootstrap.outcome` is `refused_too_large` and `bootstrap.bytes`
is the refusal body, so such a run cannot be mistaken for a slim number. Only the 10,000
size has a real slim-versus-full comparison.

Bootstrap and full-walk traffic are recorded separately (`bootstrap`, `fullWalk`).

## Dry run

`BENCH_DRY_RUN=1 npx playwright test -c playwright.bench.config.ts` needs no stack: it
starts `vite preview` on the worktree's preview port (after `npm run build`), with its
proxy pointed at an address nothing answers on, mocks the
API with `BENCH_DRY_TASKS` (default 500) generated tasks and writes
`schedule-Bench-dry-run-<payload>-dryrun.json` and a `.md` table. It proves the
measurement code runs end to end. Its numbers are labeled `dryRun: true`, come from a mock
with no server cost, and are **not** measurements; never publish them.

Every run also writes a one-row markdown table next to the JSON, and fails if the result
lacks a machine stamp or a positive first-bar time (`validateResult`). The pure helpers
live in `bench-lib.ts` and are unit-tested in `src/lib/benchHarness.test.ts`.

## What each signal means

| Field                  | Definition                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `firstBarMs`           | `performance.now()` at the first animation frame where the bars canvas holds a non-transparent pixel   |
| `interactiveMs`        | first instant after `firstBarMs` followed by one second with no long task                              |
| `jsHeapUsedMiB`        | CDP `JSHeapUsedSize` after a forced garbage collection                                                 |
| `longTasksDuringLoad`  | `PerformanceObserver` `longtask` entries (over 50 ms), from navigation to the end of the settle window |
| `pointerMoveToFrameMs` | `pointermove` dispatch to the next animation frame, over 300 moves with a wheel scroll every fifth     |

All signals are taken from outside the app; the harness adds no production code. The
bars canvas is read by position (`canvas[1]`: bg, bars, interaction), so a change to the
layer order in `CanvasScheduleTimeline.tsx` needs the index updated here.
