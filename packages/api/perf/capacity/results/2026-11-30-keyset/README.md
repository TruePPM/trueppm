# 2026-11-30 — keyset whole-project load (#3381)

Raw data behind the keyset figures in
`packages/website/src/content/docs/administration/sizing.md`. #3381 added an opt-in
`?pagination=keyset` to `GET /tasks/` and switched the Schedule to it (!3465); its
acceptance list asked for `full_project_load` to be re-run and the published numbers
replaced. This is that re-run.

## Host — read this before any number

Apple M5 Pro (6 performance + 12 efficiency cores), 64 GB, macOS 27.2. Docker Desktop
29.9.3 allocated 18 CPU / 8 GB / 1 GB swap — the same machine and allocation as
`../2026-09-16-same-host/`.

**The host was not quiet.** Other work shared the machine for the whole run. The
1-minute load average was 4.65 to 6.37 across the harness sweep's steps, and at the
start of each fresh-database probe it was 4.65 (8,000 tasks), 14.39 (16,000), 10.57
(32,000) and 19.55 (100,000; 5-minute 22.05). `run.log` records these. The page-number control below ran **3 to 5 times slower** than the quiet
2026-09-16 run of the same walk at the same sizes (8,000: 27.7 s against 6.8–8.4 s;
16,000: 115 s against 37 s; 32,000: 560 s against 112 s), so:

- the **keyset-vs-page-number ratio** within one size is the finding — both walks ran on
  the same build, database and seed, minutes apart;
- the **absolute keyset times** are an upper bound for this machine, not its quiet
  steady state. Re-measure on a quiet host before quoting one as a capacity figure.

## Code under test

`main` at `21cbca878` (0.5 in development), built as `cap-3381` with
`PSYCOPG_EXTRA=binary`. PostgreSQL's server-level `jit` stays at its default; the
application turns it off per connection (#3829). `scripts/compose.diff` is the whole
difference from the committed `docker-compose.capacity.yml`: the image tag, the
seeder's source mount, and the host Postgres port (25432 was taken by another stack).

## Files

| Path | What |
|---|---|
| `capacity-full_load.json` | `run_capacity.py --dimension full_load` with its default `keyset` walk: 100 to 4,000 tasks, 5 warm-up + 21 measured walks per size, `ANALYZE` after each seed, one re-seeded database. |
| `run.log` | Everything the run printed, with the host load average at each step. |
| `scripts/run.sh` | The driver, run from a copy of `perf/capacity/` with `compose.diff` applied and `keyset_probe.py` beside `run_capacity.py`; reads `TRUEPPM_REPO` for the venv. It runs the sweep above, then a **fresh database** (`down -v`) per larger size running `keyset_probe.py`. |
| `scripts/keyset_probe.py` | One size: 3 keyset walks (500-row pages, following `next`) after an untimed warm-up, then the page-number walk (200-row pages) as a control — first, middle and last page (median of 3) and one whole walk (none at 100,000). |
| `scripts/compose.diff` | See above. |

## Results

Harness sweep (keyset, p50 of 21 walks): 0.11 s @ 100 · 0.20 s @ 250 · 0.24 s @ 500 ·
0.53 s @ 1,000 · 1.12 s @ 2,000 · 1.94 s @ 4,000 (p95 2.01 s — the first breach of the
2 s line).

Fresh database per size:

| Tasks | Keyset walk (median of 3) | Keyset page: first / middle / last | Page-number walk, same run | Page-number page: first / middle / last |
|---|---|---|---|---|
| 8,000 | 5.4 s (4.9–5.5) | 364 / 324 / 347 ms | 27.7 s | 149 / 414 / 634 ms |
| 16,000 | 14.3 s (13.9–15.9) | 446 / 473 / 468 ms | 115 s | 225 / 1,141 / 2,086 ms |
| 32,000 | 30.0 s (22.9–53.2) | 609 / 345 / 363 ms | 560 s | 186 / 1,837 / 4,691 ms |
| 100,000 | 179 s (138.8–238.0) | 983 / 835 / 911 ms | not walked (~2–4 h estimated, see below) | 408 / 8,005 / 30,520 ms |

The 100,000-task page-number walk is an estimate. Pages times the mean of the first
and last page (the 2026-09-16 method, 15.5 s per page, 500 pages) gives 2.1 h. In this
run that method came out **below** the measured walk at every size where both exist:
15.7 s against 27.7 s at 8,000 (43% low), 92 s against 115 s at 16,000 (20% low), and
390 s against 560 s at 32,000 (30% low). So the estimate is more likely low than high;
correcting 2.1 h by the 20% and 43% misses gives 2.7 h and 3.8 h. Quote it as ~2–4 h,
roughly 30–75 times the keyset walk (2.1 h against the slowest 238 s keyset walk is 32
times; 3.8 h against the 179 s median is 76 times).

Every walk here is serial — one page after another. The 0.4 Schedule fetched four
page-number pages at once (`SCHEDULE_FETCH_CONCURRENCY = 4` in
`packages/web/src/hooks/useScheduleTasks.ts` at `v0.4.0`), so it opened sooner than its
serial walk: 3.4 s for one user at 8,000 tasks on 2026-09-16, against 6.8–8.4 s for the
serial walk on the same host. The 0.5 keyset walk is serial by construction. The ratios
above therefore compare serial walks; they overstate how much sooner the Schedule opens,
and the four-at-a-time walk was not re-run here.

A keyset page is 500 rows and a page-number page 200, so compare walks, not single
pages. What the keyset pages show is their **shape**: the last page costs what the
first does. The remaining cost grows with the project because each page still
evaluates the per-task subqueries, whose own cost rises with project size — #3382's
slim projection is what targets that.

At 100,000 tasks the keyset walk returned 275,751,549 bytes of JSON (about 2.8 KB per
task, against the ~2.3 KB per task measured on 2026-09-16 — the task payload has grown
since).
