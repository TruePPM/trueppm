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

## Payload modes

`BENCH_PAYLOAD=current` (default) is the payload the Schedule requests today.
`BENCH_PAYLOAD=slim` appends `BENCH_SLIM_PARAM` (a `key=value` pair) to every
`GET /tasks/` request. The slim projection (#3382) has not shipped, so there is no
such parameter yet and the harness refuses `slim` without one instead of inventing it.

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

## Known blocker (not yet resolved)

`seed_capacity` writes CPM dates (`early_start`) but no committed start
(`planned_start` / `scheduled_start`), so the Schedule shows every seeded task as
unscheduled and the bars canvas stays empty: `firstBarMs` never resolves. The seeder
needs to write committed starts before this harness can produce a number. Until then
`administration/sizing.md` lists every cell as not yet measured.
