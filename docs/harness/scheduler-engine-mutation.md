# Scheduler engine mutation survivors

Triage of the engine survivors of `scheduler:mutation` (#5377). The measured set is the
65 mutants that survived both complete runs: 2026-12-17 (job 19066812862) and
2026-12-19 (job 19142222660), each 657 of 722 killed or timed out. Both runs predate
the change to `_runs_within_scan_budget` in `calendar_math.py`, so no CI score exists
for the current source yet.

| Outcome | Survivors |
|---|---|
| Killed by a test added for #5377 | 40 |
| Equivalent (no input can tell them apart) | 21 |
| Gone: the code of `_runs_within_scan_budget` was rewritten | 4 |

The kills are in `packages/scheduler/tests/test_calendar_math_kills.py` and
`tests/test_digraph.py`. Each of the 40 was run against those two files with the
mutant switched on, and failed them.

## Equivalent mutants

Mutant numbers are those of mutmut 3.8.0 on the 2026-12-19 source. They move when the
function changes.

| Function (mutant numbers) | Mutation | Why no test can fail |
|---|---|---|
| `_effective_duration_days` (4) | `not pct or pct <= 0` to `and` | Differs only for `percent_complete=None`, which validation refuses. A negative value takes the other branch to the same answer. |
| `_effective_duration_days` (6) | `pct <= 0` to `pct < 0` | `not pct` already covers zero. |
| `_elapsed_working_days` (2) | `pct <= 0` to `pct < 0` | Zero percent then computes `duration * 0 // 100`, which is 0. |
| `_is_complete` (4) | `percent_complete or 0` to `or 1` | Both fallbacks are below 100. |
| `_mask_table` (10) | `range(7)` to `range(8)` | The mask is already cut to 7 bits, so bit 7 is never set. |
| `_nth_working_day` (28) | first lower bound of the search, -1 to +1 | The answer is at least `n - 1`, so with that bound either the first probe is already the answer or the search widens and overwrites the bound. |
| `_nth_working_day` (29) | first lower bound of the search, -1 to -2 | No day is counted below offset 0, so the lower starting bound finds the same offset. |
| `_nth_working_day` (34) | first upper bound `n - 1` to `n + 1` | The binary search still finds the smallest offset that reaches `n`. |
| `_nth_working_day` (47, 50) | the overflow offset `limit + 1` to `limit + 2` | Both offsets leave the `date` range and raise the same error. |
| `_nth_working_day` (58, 59) | growth factor of the exponential search | Only the number of search steps changes. |
| `_prev_working_day` (4), `_start_from_finish` (14, 24), `_start_from_finish_walk` (6) | `forward=False` to `forward=None` | Every callee only tests the flag for truth. |
| `_snap_to_working_day` (23) | `return d if o == origin` to always `date.fromordinal(o)` | An equal `date`. |
| `_snap_to_working_day` (39) | `(o - boundary) * step` to `/ step` | `step` is 1 or -1, so the sign is the same. |
| `_working_days_between` (1) | `end <= start` to `end < start` | An empty span counts 0 by the arithmetic too. |
| `_cycle_core_pairs` (22, 23) | the consumed-pair counter | The counter only takes a shortcut. Without it, the full path returns the same empty list for an acyclic graph. |

## The rewritten scan-budget check

`_runs_within_scan_budget` and its new helper `_gap_around_run` have 40 mutants that
were not in either CI run. Run locally against `tests/test_calendar_exception_jump.py`
and the scan-budget tests in `tests/test_duration_expansion_arithmetic.py`
(2026-12-26): 36 failed a test, 2 timed out and 2 survived. Both survivors are
equivalent.

| Function (mutant number) | Mutation | Why no test can fail |
|---|---|---|
| `_runs_within_scan_budget` (14) | `ends[r] - starts[r]` to `+` | The short-run shortcut is never taken, so the exact gap check decides, with the same answer. |
| `_runs_within_scan_budget` (15) | `< _LONG_RUN_DAYS` to `<=` | A run of exactly that length cannot leave a gap past the budget at the current `MAX_CALENDAR_SCAN_DAYS` (36600). Recheck if the constant changes. |

## The forward and backward passes

`engine/forward.py` and `engine/backward.py` are in `only_mutate` as the `passes` scope
of `scripts/mutation_shards.py`, split across six shards. The scope is report-only: its
mutants are in neither gated score, and a missing or unfinished `passes` shard does not
change the verdict of `scheduler:mutation`.

No score has been measured for them. To set a floor, CI must provide from a weekly run:

1. `mutmut-passes-stats.json`, which is written only when all six shards finished, from
   two runs that agree. The floor is that score minus jitter, as for the engine floor.
2. The duration of each `passes` shard, to check the shard count and the 2h limit. Six
   is an estimate from the engine shards' pace (1,460 mutants, mutmut 3.8.0).
3. The timeout count, for a cap.

Then gate the scope (`gated=True`, a floor in `check_mutation_score.py`) and update
`report_only_engine_files()` in `scripts/gen-scheduler-conformance-report.py`.

Milestones, validation, CPM assembly and Monte Carlo are not in the mutated set.
