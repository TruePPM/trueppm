# 2026-12-20 — Schedule bootstrap read (#3382)

Raw data behind the bootstrap figures in
`packages/website/src/content/docs/administration/sizing.md`. #3382 added
`GET /api/v1/schedule-tasks/`, the one-request slim projection the Schedule paints its
first frame from, and its acceptance list asked for the capacity harness to be re-run.
This is that re-run: `full_load` with `CAPACITY_FULL_LOAD_PAGINATION=bootstrap`, then
the default `keyset` walk on the same stack, build and seeds minutes later.

## Host — read this before any number

Apple M5 Pro (18 cores), Docker Desktop 29.10.1 allocated 18 CPU / 8 GB. **The host was
heavily loaded** by unrelated work: the 1-minute load average was 15.7 to 20.7 at every
measured step (26.6 when the stack started). Every step's control read stayed under the
150 ms contamination line (24 to 115 ms), so no step was flagged, but read the
**bootstrap-vs-keyset ratio within one size**, not the absolute times. The keyset walk
ran 1.0 to 1.75 times slower than the 2026-11-30 run of the same walk at 100 to 4,000
tasks, which is the size of the host's effect.

## Code under test

Built from the #3382 branch at `c3425694d`, whose `packages/api/src` is identical to
`origin/main` at `5179ada9e`, as `cap-3382` with `PSYCOPG_EXTRA=binary`. The image's
`org.opencontainers.image.revision` label reads `8a43e416…`: that is a build-argument
default, not the commit built, so do not use it to identify the code.
`scripts/compose.diff` is the whole difference from the committed
`docker-compose.capacity.yml` (image tag, and Postgres on host port 35432 because 25432
was taken by another stack). `scripts/run.sh` is the driver.

## Files

| Path | What |
|---|---|
| `capacity-full_load-bootstrap.json` | `run_capacity.py --dimension full_load` with `bootstrap`: 100 to 4,000 tasks, 5 warm-up + 21 measured reads per size, `ANALYZE` after each seed. |
| `capacity-full_load-keyset.json` | The same sweep with the default `keyset` walk (500-row pages). |
| `run.log` | Everything the run printed, with the host load average at each step. |

## Result

| Tasks | Bootstrap, one request (p50 / p95) | Keyset walk (p50 / p95) | Walk ÷ bootstrap (p50) |
|---|---|---|---|
| 100 | 46 / 54 ms | 111 / 177 ms | 2.4 |
| 250 | 62 / 155 ms | 224 / 268 ms | 3.6 |
| 500 | 89 / 178 ms | 279 / 322 ms | 3.2 |
| 1,000 | 238 / 270 ms | 561 / 733 ms | 2.4 |
| 2,000 | 332 / 394 ms | 1,279 / 1,471 ms | 3.9 |
| 4,000 | 630 / 751 ms | 3,392 / 3,958 ms | 5.4 |

The bootstrap read stays under the 2 s line through 4,000 tasks; the keyset walk crosses
it at 4,000 on this loaded host (it did not on 2026-11-30's quieter one: 1.94 s). The
Schedule still issues the keyset walk after the bootstrap, so a cold load's server cost
is the two columns added: this is a lower bound on the server-side cost of the first bar, not the total: the first bar also waits for the full `/dependencies/` walk, which this does not time.
Sizes above 4,000 were not run.
