---
title: "Scheduler performance"
description: "Benchmark method and measured times for schedule() and monte_carlo()."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page describes the `trueppm-scheduler` library on `main`. The latest stable release is 0.4.0; whatever is marked "From 0.5" is not in it, and ships in 0.5.
:::

Measured with the opt-in `pytest-benchmark` suite in `tests/benchmarks/bench_engine.py`
(library only: no API, database, or network). These are **local-machine numbers**, not
CI-runner numbers, and the suite asserts no time budget; `tests/test_bench.py` stays the
hard circuit breaker.

- **Host:** Apple M5 Pro (`arm64`), macOS, one process, nothing else deliberately running.
- **Software:** CPython 3.12.6, numpy 2.5.5, pytest-benchmark 5.3.1. The CI image runs Python 3.11, so
  CI-runner numbers will differ from these.
- **Engine version:** the numbers measure the engine at commit `cc5c7ceb2` on `main`, which already includes the fixes for #1531 (arithmetic duration
  layout instead of a day-by-day walk) and #2838 (per-task-calendar float computed
  arithmetically via the exception-mask span count). The suite doubles as before/after
  evidence for both: run it against an earlier commit to see the difference.
- **`schedule()` (earlier run, since replaced):** 1 warm-up round, then 5 timed rounds of 1 iteration each. The current series and its method are below the table.
- **`monte_carlo(runs=1000)`:** 1 warm-up round, then 3 timed rounds, seed 4230.
- **Shapes:** `chain` is the worst-case single FS spine, every task with a three-point
  estimate. `mixed` is a seeded branching network (about two predecessors per task within
  a 30-task window, FS/SS/FF with 0-3 day lags, three-point estimates on a fifth of the
  tasks, and tasks spread over the project calendar and two per-task calendars).

Wall time in milliseconds, mean of the timed rounds (best round in parentheses). With so
few rounds the mean carries run-to-run noise; treat differences under about 20% as noise.

| Entry point | Shape | 100 | 500 | 1,000 | 2,000 | 5,000 |
|---|---|---|---|---|---|---|
| `monte_carlo(runs=1000)` | chain | 13.9 (13.6) | 78.5 (71.4) | 140.6 (124.7) | 231.6 (230.8) | 578.8 (569.2) |
| `monte_carlo(runs=1000)` | mixed | 7.5 (7.4) | 37.7 (37.6) | 75.5 (73.5) | 167.6 (160.3) | 393.3 (382.5) |

The `schedule()` rows of that table were replaced on 2026-12-12 by the re-measurement
below, which uses a stricter method on current `main`. The `monte_carlo()` rows are from
the earlier run and have not been re-measured.

**`schedule()` re-measured on 2026-12-12** (current `main`, `bench_engine.py` shapes).
Single host, indicative: an earlier single-run measurement the same day (recorded on #4743)
gave 90.0 ms for the 5,000-task chain and 163.0 ms for the mixed network on one laptop, about
twice this run, and absolute times depend on machine load. The ratios between sizes broadly
hold. Apple M5 Pro, CPython 3.12.6, five alternating passes of 1 warm-up
and 15 timed rounds each, median of the pass medians, in milliseconds. This is a measurement
and not a guarantee, and the host was not idle (load average about 10 on 18 cores); pass-to-pass
spread at 5,000 tasks was about 45 to 49 ms (chain) and 68 to 76 ms (mixed).

| Entry point | Shape | 1,000 | 2,000 | 5,000 |
|---|---|---|---|---|
| `schedule()` | chain | 8.89 | 17.47 | 47.26 |
| `schedule()` | mixed | 12.63 | 26.23 | 69.43 |

At 5,000 tasks the profiled share of one `schedule()` call was validation about 20% (mixed)
to 27% (chain), the forward pass about 22%, float computation about 30% and the backward
pass about 16%.

**`schedule()` at 10,000 and 20,000 tasks, measured on 2026-12-13** (on `main` at `32b34fad2`;
a separate run from the one above, with the same `bench_engine.py` builders,
`_BUILDERS["chain"]` and `_BUILDERS["mixed"]`, called at larger sizes). Apple M5 Pro (18
cores), CPython 3.12.6, on AC power, load average falling from about 9 to 2 during the run.
Five passes with the size order alternating, 1 warm-up and 15 timed rounds per pass; median of
the pass medians in milliseconds, with the range of pass medians in parentheses. This is a
measurement and not a guarantee.

| Entry point | Shape | 5,000 | 10,000 | 20,000 |
|---|---|---|---|---|
| `schedule()` | chain | 45.3 (44.7–47.8) | 96.1 (95.3–101.8) | 207.8 (199.7–207.9) |
| `schedule()` | mixed | 68.4 (67.2–69.0) | 139.9 (139.5–146.1) | 306.3 (300.2–306.7) |

The pass-to-pass range was at most 7% of the median in every cell, and the 5,000-task medians
are within 5% of the 2026-12-12 figures above. Each doubling of the task count cost 2.05 to
2.19 times as much, so over this range `schedule()` scales close to linearly. With the garbage
collector disabled, times were 5 to 10% lower and the growth per doubling was still a little
above 2x, so garbage collection is not a major factor. The benchmark suite's own sizes stop
at 5,000 tasks, so the command below does not produce the 10,000 and 20,000 figures.

No incremental-recompute series has been measured for the Python engine. The 2,000-task
`schedule()` target of under 1 s on the CI runner is recorded, not gated: the
`scheduler:post-test` job (its `scheduler:benchmarks` check) stores the benchmark JSON as an artifact on every run.

Reproduce:

```bash
pip install -e "packages/scheduler[dev]"
cd packages/scheduler
pytest tests/benchmarks/bench_engine.py --benchmark-only --benchmark-json=bench.json
```
