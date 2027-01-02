---
title: "Scheduling and forecast API"
description: "Every scheduling route: recalculate, derivation, driving chain, what-if, Monte Carlo, forecasts, program schedule and run history, with roles, parameters, errors and response fields."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page documents the 0.5 API. `POST /projects/{id}/schedule/whatif/`, the driving-chain and feasibility reads, and the `commitment_*` and `definitions` fields on the Monte Carlo reads are not in 0.4. 0.4 answers `POST /projects/{id}/monte-carlo/` inline with `200` instead of queueing it; see [Tasks and dependencies API](/api/reference/tasks/#monte-carlo).
:::

This page lists every route that computes, explains or reports on a schedule or a forecast. Paths are under `/api/v1/`. Roles are the project roles from [roles and permissions](/administration/rbac/): a **member** is any role from Viewer up, and **Scheduler** is the role the API messages call "Resource Manager". Field names are checked against `docs/api/openapi.json`; the interactive schema is the authority for anything this page does not list.

## Routes at a glance

| Method | Path | Minimum role | Answers | Rate limit scope |
|---|---|---|---|---|
| POST | `/projects/{id}/schedule/` | Scheduler | `202`, queued | the general account limit |
| GET | `/projects/{id}/schedule/derivation/` | member | `200`, inline | `cpm_on_read` |
| GET | `/projects/{id}/schedule/driving-chain/` | member | `200`, inline | `cpm_on_read` |
| GET | `/projects/{id}/schedule/feasibility/` | member | `200`, inline | `cpm_on_read` |
| GET | `/projects/{id}/schedule/bug-report-export/` | Scheduler | `200`, inline file | `cpm_on_read` |
| POST | `/projects/{id}/schedule/whatif/` | member | `200`, inline | `schedule_whatif_evaluate` or `schedule_whatif_recompute` |
| GET | `/projects/{id}/unscheduled/` | member | `200`, inline | the general account limit |
| POST | `/projects/{id}/unscheduled/accept/` | member, for tasks they may edit | `200`, inline | the general account limit |
| POST | `/projects/{id}/dependencies/dry-run/` | member | `200`, inline | `schedule_whatif_recompute` |
| POST | `/projects/{id}/monte-carlo/` | member | `202`, queued | `monte_carlo` |
| GET | `/projects/{id}/monte-carlo/latest/` | member | `200`, inline | the general account limit |
| GET | `/projects/{id}/monte-carlo/history/` | member | `200`, inline | the general account limit |
| GET | `/projects/{id}/monte-carlo/whatif/` | member | `200`, inline | `monte_carlo_whatif` |
| GET | `/projects/{id}/forecast/` | member | `200`, inline | the general account limit |
| GET | `/projects/{id}/forecast-snapshots/` | member | `200`, inline, paginated | the general account limit |
| GET | `/projects/{id}/sprint-forecast/` | member | `200`, inline | the general account limit |
| GET | `/programs/{id}/schedule/` | program member | `200`, inline | `program_schedule` |
| GET | `/projects/{id}/scheduler-runs/` and `/{run_id}/` | member | `200`, inline | the general account limit |
| GET | `/projects/{id}/task-runs/` and `/{run_id}/` | member | `200`, inline | the general account limit |
| POST | `/projects/{id}/task-runs/{run_id}/cancel/` | Admin | `202` | the general account limit |

Recalculate, queue-a-run and the schedule what-if answer `403` on an archived project (reads pass on an archived project, and so does cancelling a run, which writes no project state). The derivation (CPM quantities), driving-chain, bug-report export and program schedule reads answer `503` with `{"code": "schedule_busy", "detail": ...}` and a `Retry-After` header when no CPM slot is free, which is the signal to retry rather than a fault. Feasibility takes no CPM slot. From 0.5 a schedule what-if in `recompute` mode and the Monte Carlo what-if will answer `503 schedule_busy` the same way; `evaluate` takes no slot. Rate-limit rates and the `429` shape are in [Rate limiting](/api/reference/#rate-limiting).

Two routes are both called "what-if" and do different things:

| | `POST /projects/{id}/schedule/whatif/` | `GET /projects/{id}/monte-carlo/whatif/` |
|---|---|---|
| Question | If these tasks moved to these dates, would the move be safe to apply? | If this one task's duration changed, how does the forecast move? |
| Input | A list of task moves (start and finish dates) | One task and a duration change |
| Output | A verdict: apply or review, with reasons | Two forecasts (current and perturbed) and their signed difference |
| Cost | `evaluate` runs no scheduling pass; `recompute` runs two | Two CPM passes and two simulations |
| Writes | Nothing | Nothing |

## Recalculate

`POST /projects/{id}/schedule/` queues a recalculation of the project's dates. The request is written to the outbox and dispatched at once, or picked up within 30 seconds if the broker is unavailable. There is no body.

| Status | Meaning |
|---|---|
| `202` | Queued. Body `{"queued": true}`. The recalculation runs on a worker; read the outcome from `GET /projects/{id}/scheduler-runs/` |
| `403` | Below Scheduler, or the project is archived |
| `404` | The project does not exist |

A `202` says the request was accepted, not that the dates changed. A request that arrives while a recalculation is already queued may be merged with it.

## Derivation: why a value is what it is

`GET /projects/{id}/schedule/derivation/` explains one computed value. A CPM quantity runs one scheduling pass per call; a percentile reads the stored forecast. Any member may read it, and so may an `mcp:read` token.

| Parameter | Required | Meaning |
|---|---|---|
| `quantity` | yes | A CPM quantity (`early_start`, `early_finish`, `late_start`, `late_finish`, `total_float`, `free_float`, `scheduled_start`) or a Monte Carlo percentile (`p50`, `p80`, `p95`) |
| `task_id` | for a CPM quantity | The task to explain. Ignored for a percentile |

Errors: `400` for a missing or unknown `quantity`, a missing `task_id` on a CPM quantity, a dependency loop or other input the scheduler refuses (CPM quantities only; `detail` names the problem), or a date range the calendar cannot span; `404` for a task that is not in the scheduled network, a CPM quantity on a project with no committed tasks, or a percentile when no Monte Carlo result is stored; `503 schedule_busy` (CPM quantities only).

A CPM quantity answers the first shape below and a percentile the second. The `pass` field tells them apart: `forward`, `backward` or `float` for CPM, `monte_carlo` for a percentile.

| Field (CPM) | Type | Meaning |
|---|---|---|
| `task_id`, `qualified_id`, `task_name` | `string` | The task, with its citable reference |
| `quantity`, `value` | `string`, date or number | What was asked and its computed value |
| `is_critical` | `boolean` | Whether the task is on the critical path |
| `pass` | `string` | The CPM pass that set the value |
| `contributions` | `array` | Every candidate the engine weighed for the value |
| `binding` | `object \| null` | The one contribution that set the value; the same object as the contribution with `is_binding: true` |

Each contribution carries:

| Field | Type | Meaning |
|---|---|---|
| `kind` | `string` | What kind of constraint it is: `project_start`, `data_date`, `planned_start_snet`, `actual_start`, `actual_finish`, `predecessor_fs`, `predecessor_ss`, `predecessor_ff`, `predecessor_sf`, the matching `successor_*` kinds, `project_finish`, and the float and duration terms. The set is open; tolerate a value you do not know |
| `source_task_id`, `source_qualified_id`, `source_task_name` | `string \| null` | The task that imposes it, for a dependency kind |
| `dep_type` | `string \| null` | The dependency type for a dependency kind |
| `lag_days` | `integer \| null` | The link's lag, in calendar days |
| `imposed_date` | `date \| null` | The date this candidate demands, before it competes with the others |
| `calendar_days_added` | `integer \| null` | Calendar days the calendar snap added after the lag, moving the date forward to a working day |
| `slack_days` | `integer \| null` | How far this candidate sits from the binding one, in working days. `0` on the binding contribution |
| `is_binding` | `boolean` | Exactly one contribution per derivation is `true`: the one whose `imposed_date` the value took |

| Field (percentile) | Type | Meaning |
|---|---|---|
| `quantity`, `value` | `string`, date or `null` | `p50`, `p80` or `p95` and its finish date |
| `value_at_day_start` | `boolean \| null` | Which edge of the shown day the finish is: `true` the start of the day (a milestone), `false` the end. `null` on a run recorded before this was stored |
| `cpm_finish`, `cpm_finish_at_day_start` | `date \| null`, `boolean \| null` | The deterministic finish, and its edge of the day |
| `delta_vs_cpm_days` | `integer \| null` | The percentile minus the CPM finish, in calendar days measured in working time |
| `drivers` | `array` | The tasks that drive the spread: `{task_id, qualified_id, index}`, `index` being the sensitivity score. From 0.5 each row also has the three measures described under [`sensitivity`](#latest-and-history) |
| `n_simulations` | `integer` | Simulations the figure comes from. `runs` is a deprecated alias of the same number |
| `last_run_at` | `datetime` | When the simulation ran |
| `forecast_staleness`, `plan_version`, `plan_version_current` | | The same fields as on [the latest forecast](#latest-and-history) |
| `pass` | `string` | Always `monte_carlo` |

## Driving chain, feasibility and bug-report export

These three reads have full parameter and response tables in [Projects, members and workspace API](/api/reference/projects/): [driving chain](/api/reference/projects/#driving-chain) (`task_id`, `depth`), [schedule feasibility](/api/reference/projects/#schedule-feasibility) (does a dependency loop exist) and the [bug-report export](/api/reference/projects/#schedule-export-for-a-bug-report) (Scheduler and up). All three share the `cpm_on_read` limit with the derivation read. Driving chain and the export also answer `503 schedule_busy`; feasibility does not, and instead answers `422` when the loop check cannot run on the stored network.

## Schedule what-if: would these moves be safe to apply

`POST /projects/{id}/schedule/whatif/` computes a verdict on proposed moves and writes nothing, despite the `POST` verb (the move list does not fit a query string), so an `mcp:read` token may call it. Any member may ask; what the answer reveals is gated inside it.

| Body field | Type | Meaning |
|---|---|---|
| `mode` | `string` | `evaluate` (default) runs no scheduling pass and is cheap enough to call while a drag is held. `recompute` runs two passes. Above the operator's task ceiling it answers `200` with `verdict: null` and a `reason`, not an error. `evaluate` has no ceiling |
| `moves` | `array` | `{task_id, start, finish}` per task, at least one, at most 500, one entry per task. `finish` must not precede `start`. Every task must be a committed task of this project |

Errors: `400` for more than 500 moves, a duplicate task, a finish before its start, a task that is not a committed task of this project, or (for `recompute`) a summary task or a dependency loop. `403` on an archived project. From 0.5, `503` with `code: schedule_busy` and `Retry-After` will answer a `recompute` when no CPM slot is free. `429` is per mode: `evaluate` and `recompute` have separate buckets, so a `recompute` loop never starves `evaluate`. Both rates are operator settings; see [Limits](/administration/configuration/limits/).

| Response field | Type | Meaning |
|---|---|---|
| `mode` | `string` | The mode that ran |
| `verdict` | `object \| null` | The verdict below. `null` when `reason` says why there is none |
| `reason` | `string \| null` | `project_above_live_preview_ceiling` when `mode` is `recompute` and the project is above the task ceiling. The set is open |
| `as_of` | `datetime` | When the server answered |
| `_provenance` | `object` | `{schema_version, engine_version, api_version, input_hash, computed_at}`; the same inputs give the same `input_hash`. From 0.5 it will not cover velocity inputs or story points, and `input_hash` will be left out for an agent token without Dependencies read |

| `verdict` field | Type | Meaning |
|---|---|---|
| `commit_mode` | `string` | `apply`: the move commits on release, with Undo. `review`: the caller must confirm first |
| `review_reasons` | `array` | Why a move needs review; empty when it applies. Values: `critical_path_change`, `over_allocation`, `commitment_slip`, `people_load_unchecked` (some load was not checked, because the caller gets `count_only` visibility, the move reaches past the 26-week horizon, or an agent token left out a project closed to agent reads). Open set |
| `people_load` | `object` | `{visibility, over_allocated_count, items}`. `visibility` is `full` for a Scheduler or above whose team shares the `capacity` signal, otherwise `count_only` and `items` is empty. Each item is `{resource, resource_name, week, load_pct}`, `week` being the Monday, `load_pct` the person's load over capacity, bookings included, or `null` when the person has no capacity. For an agent token, load on projects closed to agent reads is not counted. When that leaves out a project where the caller is Scheduler or above, and the moved tasks have people assigned, the move comes back as `review` with `people_load_unchecked`. |
| `sprint_commitment` | `object` | `{slips, accept_authority}`. Each slip is `{task_id, qualified_id, sprint_id, sprint_finish, current_finish, proposed_finish}`: a committed task the move would push past its sprint. `accept_authority` is whether the caller may apply the slip directly with a reason; always `false` for an API token, whose slip becomes a pending request |
| `constraints_added` | `array` | `{task_id, qualified_id, type, date, previous_date}` for each start-no-earlier-than constraint applying the move would write. `previous_date` is `null` when there was none. `type` is `start_no_earlier_than` |
| `recompute` | `object \| null` | Present for `recompute`, `null` for `evaluate`. `tasks_moved`, `moved_task_ids`, `moved_task_qualified_ids`, the `finish` shift and the `critical_path` change |

## Unscheduled work: what each undated task is waiting for

These three endpoints ship in 0.5.

`GET /projects/{id}/unscheduled/` splits the project's tasks that have no planned start.

| Field | What it holds |
|---|---|
| `counts.placeable`, `placeable[]` | To do tasks linked after work the engine schedules. Each row carries the `predecessor_id` behind its date, `dep_type`, `lag`, `predecessor_count`, and the engine's `start` and `finish` |
| `counts.unlinked`, `unlinked_ids[]` | To do tasks with no such predecessor. The engine's start for these is only the project start, so do not offer it. A task linked only after a Backlog item is here, because the engine leaves Backlog items out |
| `successor_only_ids[]` | The unlinked tasks that other work follows |
| `counts.unlinked_with_resources` | How many of the unlinked tasks have a person assigned with units above 0 |
| `counts.backlog` | Backlog items with no sprint. Unscheduled by design, and in neither count above |
| `counts.targeted`, `targeted{}` | Backlog items targeted to a sprint, as task ids by sprint id |
| `cycle` | When a dependency loop stops the engine: the tasks in it, in order, the first repeated at the end. Otherwise `null` |

Summary tasks are in none of these, and neither is a To do task in a sprint, which the sprint dates.

`_provenance` names the engine run: `engine_version`, `plan_version` and `computed_at`. `stale` is
true while the plan has changed since that run and a recalculation is queued or running. An edit that
cannot move a date, such as a rename, raises `plan_version` but queues no recalculation, so it does not
make the dates stale. `computable` is false while the last recalculation failed.

`POST /projects/{id}/unscheduled/accept/` commits the engine's start on the tasks you name:
`{task_ids, plan_version, computed_at}`, at most 500 tasks. Send the last two as you read them. If
either no longer matches, if the dates are `stale`, or if they are not `computable`, the answer is `409`
`stale_schedule` and nothing is written. Otherwise the whole request is one change with one
recalculation, and each task lands in `accepted[]` or `rejected[]` with a `code` and a `message`.
`not_placeable` means the engine has no start to accept for that task. To undo it, send
`planned_start: null` for the accepted ids to `tasks/bulk`.

`POST /projects/{id}/dependencies/dry-run/` answers what linking tasks after one predecessor would do:
`{predecessor_id, successor_ids, type, lag}`, with `type` `FS` and `lag` `0` by default. It writes
nothing. `starts[]` holds each task's `current_start`, `start` and `finish`; `finish_change` the project
finish before and after and the shift in working days; `over_allocated[]` the people the links would push
over 100%, each with the first week it happens. Who may see names there follows the same rule as the
what-if's `people_load`, and `over_allocated_count` is always sent. Above the operator's task ceiling
`starts` is empty and `reason` says why.

## Monte Carlo

### Queue a run

`POST /projects/{id}/monte-carlo/` queues a simulation on a worker. Any member may start one; who started it decides whether the result is stored, as described below.

| Body field | Type | Meaning |
|---|---|---|
| `n_simulations` | `integer` (optional) | Omitted: the largest count the project's size admits. An explicit value is honored exactly or refused; it must not exceed `MC_SIMULATION_CAP` (refused in the `POST`) or the cell cap, `MC_CELL_CAP` runs &times; tasks (refused on the task run). See [Monte Carlo simulation caps](/administration/configuration/limits/#monte-carlo-simulation-caps) |

| Status | Meaning |
|---|---|
| `202` | `{queued: true, task_run_id, status: "pending", n_simulations}`. `n_simulations` is `null` when the body omitted it |
| `400` | `n_simulations` is not a positive integer or exceeds `MC_SIMULATION_CAP` (`code: simulation_cap_exceeded`, with `max_runs`), or the project is over the dependency or committed-task size cap |
| `403`, `404` | No access or archived project; unknown project |

Poll `GET /projects/{id}/task-runs/{task_run_id}/` until `status` is `success` or `failed`. A successful run's `result_summary` is `{run_id, n_simulations, last_run_at, stored_as_latest}`:

- A run becomes the project's latest forecast only when the caller is a Scheduler or above and it has at least 100 simulations (fewer when an operator cap admits fewer for the project). Then `stored_as_latest` is `true`, and `monte-carlo/latest/` and the history hold it.
- Any other run leaves the latest forecast unchanged: `stored_as_latest` is `false`, `run_id` is `null`, and the caller's own forecast is in `result_summary.result`.

On `failed`, `result_summary` holds the error body plus `status_code`. The refusals the `POST` cannot make arrive here: a dependency cycle, the cell cap (`simulation_cell_cap_exceeded`), `simulation_busy` (no Monte Carlo slot was free), `simulation_queue_unavailable` (the run could not be handed to a worker), `simulation_time_exceeded`, and the project archived or your membership removed while the run waited.

A `running` simulation cannot be canceled, because the engine is one uninterruptible call; a `pending` one can. If a worker is killed or lost mid-run, a sweep that runs every five minutes marks the run `failed` with `{error: simulation_abandoned, status_code: 503}` once it is older than the task's time limit plus `TRUEPPM_TASK_RUN_REAP_MARGIN_SECONDS` (default 120).

### Cap refusals

A request over `MC_SIMULATION_CAP` or `MC_TASK_CAP` answers HTTP 400 with a structured error body; `max_runs` and `max_tasks` echo the configured caps. See [Monte Carlo simulation caps](/administration/configuration/limits/#monte-carlo-simulation-caps).

```json
{
  "error": "simulation_cap_exceeded",
  "code": "simulation_cap_exceeded",
  "max_runs": 1000,
  "max_tasks": 5000,
  "message": "Requested runs (2000) exceeds the configured maximum (max_runs=1000); raise max_runs (or pass None to disable the cap) to allow more iterations.",
  "detail": "Requested runs (2000) exceeds the configured maximum (max_runs=1000); raise max_runs (or pass None to disable the cap) to allow more iterations."
}
```

:::note[Ships in 0.5]
In 0.4 an over-cap request answers HTTP 402 with `"tier": "team"` and no `max_runs` / `max_tasks`, and the caps are not environment-configurable.
:::

The engine also has a hard memory ceiling that no setting or edition raises: a run whose sampled durations (runs &times; tasks) would exceed 250,000,000 cells is refused with status 400 and a `detail` message naming the sizes, on a queued run and on the what-if endpoint alike. Reduce the number of runs.

### Velocity and throughput horizons

The backlog and throughput forecasts bound each simulated run at `min(ceil(remaining / mean pace) × 4 + 10, 10,000)` sprints or weeks, and the API and the scheduler library share that one cap ([#2645](https://gitlab.com/trueppm/trueppm/-/issues/2645)). A run that reaches the horizon is counted as finishing there, so the upper percentiles are then lower bounds.

Whether that happened is reported ([#2469](https://gitlab.com/trueppm/trueppm/-/issues/2469)). The backlog forecast response carries `horizon_saturated`, `true` when at least one simulated run hit the horizon. The project Monte Carlo forecast, and the library's `MonteCarloResult`, carry `velocity_saturated_runs`, the number of runs in which an open scrum task's velocity draw hit it. A forecast read back from history after its cache entry expires does not carry it. When either is `false` or zero, nothing was truncated.

:::note[Ships in 0.5]
From 0.5 the project Monte Carlo forecast will not stop at that horizon for a lumpy team. Its drawn team capacity will be the larger of that formula and a bound sized from the spread of the velocity history, long enough for the backlog to burn down in all but about one run in a million. Only the 10,000-sprint cap, or the longest span the engine can represent, will still cut a run off, and `velocity_saturated_runs` will be non-zero only then. The backlog and throughput forecasts will keep the fixed horizon above.
:::

### Latest and history

`GET /projects/{id}/monte-carlo/latest/` returns the most recent run, from the 24-hour cache or, past that, from the persisted record (`from_history: true`). `404` when no run exists. `GET /projects/{id}/monte-carlo/history/` returns `{results, cap, enabled}`, newest first; `?include=distribution` adds each run's persisted distribution (from 0.5; the current release takes only `?expand=distribution`, which will stay as a deprecated alias). Who a run is attributed to is shown to Admin and above by default, an operator setting.

Each history row carries `id`, `taken_at`, `p50`, `p80`, `p95`, `cpm_finish` and their `*_at_day_start` readings, `n_simulations`, `task_count` (committed leaf tasks simulated), `status_date` (`null` on runs recorded before it was stored), `delta` (signed day change per percentile against the previous run, positive is later, `null` on the oldest), `triggered_by_name` (`null` below the attribution audience) and `distribution` (only when it is asked for).

| Field | Type | Meaning |
|---|---|---|
| `project_id` | `string` | The project |
| `from_history` | `boolean` | `true` when served from the persisted record because the cache entry has expired |
| `n_simulations` | `integer` | Simulations the result comes from. `runs` is a deprecated alias of the same number |
| `p50`, `p80`, `p95` | `date \| null` | Percentile finish dates |
| `p50_at_day_start`, `p80_at_day_start`, `p95_at_day_start` | `boolean \| null` | Which edge of its shown day each finish is: `true` the start of the day (a milestone a lag or floor puts there, or from 0.5 a completed milestone that keeps that edge), `false` the end. The start of a Monday and the end of the Friday before it are the same point in working time. When runs at that one point are shown on different days (some at the end of the Friday, some at the start of the Monday), the percentile is shown on whichever day its share of all runs reaches, so `p80` is still a date at least 80% of runs are shown on or before |
| `cpm_finish`, `cpm_finish_at_day_start` | `date \| null`, `boolean \| null` | The deterministic finish |
| `delta_vs_cpm` | `object` | `{p50, p80, p95}`, signed calendar days measured in working time; positive is later. On a run recorded before the day edges were stored, two equal days count as `0` and each date is read as the end of its day |
| `risk_premium_days` | `integer \| null` | P80 finish minus the CPM finish, in calendar days measured in working time |
| `risk_premium_ratio`, `risk_premium_band` | `number \| null`, `string \| null` | The premium as a ratio, and the band it falls in |
| `risk_premium_state` | `string` | Why the premium has or lacks a number: `not_run`, `unmeasurable`, `stale`, `zero`, `premium` or `negative` |
| `risk_premium_reason`, `risk_premium_as_of`, `risk_premium_cpm_finish`, `risk_premium_p80` | | A sentence explaining the state, the as-of time, and the two finishes the premium was measured between |
| `histogram_buckets` | `array` | The finish-date distribution as buckets |
| `confidence_curve` | `array` | The cumulative probability of finishing by each date |
| `sensitivity` | `array` | The tasks that move the finish most, by `index` descending. From 0.5 each row will also carry `criticality_index` (the share of runs, 0 to 1, in which the task was on the critical path), `ssi` (the schedule sensitivity index, which can be more than 1) and `cruciality` (`null` when the task was critical in too few runs to measure). The list then holds the top 20 by each of `index`, `ssi` and `cruciality`, so up to 60 rows. The three are absent on a run recorded before 0.5 |
| `criticality` | `array` | From 0.5. The 20 tasks most often on the critical path: `task_id`, `qualified_id` and `criticality_index`, highest first. It can name a milestone or a task with a fixed duration, which `sensitivity` cannot. Absent on a run recorded before 0.5 |
| `targets` | `array` | From 0.5. Percentiles for each committed milestone, up to 50 in WBS order: `task_id`, `qualified_id`, `p50`, `p80`, `p95` and `p50_at_day_start`, `p80_at_day_start`, `p95_at_day_start`. A milestone deleted since the run is left out of the latest forecast and the run history; the stored task-run result of a run that did not become latest is not filtered again. Absent on a run recorded before 0.5 |
| `targets_truncated` | `boolean` | From 0.5. `true` when the project had more than 50 committed milestones, so `targets` is not all of them. Absent when `targets` is |
| `distribution` | `array` | The full sorted per-run finish sample. Present on a live run or a cache hit; absent on the persisted fallback |
| `forecast_diagnostic` | `object \| null` | Why the forecast has or lacks an uncertainty band: `deterministic` (no band), `reason` (set only when `deterministic` is true), `tasks_total`, `tasks_with_variance`, `tasks_pending_approval`, `agile_tasks_without_velocity`, `tasks_estimates_below_plan` |
| `forecast_staleness` | `string` | `current`, `project_changed`, `aged`, `unknown` or `engine_superseded`: whether the plan changed since the run |
| `plan_version`, `plan_version_current` | `integer \| null` | The plan version the run used and the current one |
| `velocity_saturated_runs`, `velocity_fallback_reasons` | | How many runs hit the sprint horizon for a scrum task, and why the team's velocity history was not used |
| `commitment_date`, `commitment_source` | `date \| null`, `string` | The date the forecast is measured against and which rule supplied it: the active baseline's finish (`baseline`), else the project's own commitment date (`project_target`), else the parent program's target date (`program_target`), else `none`. Worked out on every response, so activating a baseline updates it without a rerun |
| `p80_delta_vs_commitment_days`, `p80_delta_vs_commitment_reason` | | The P80 finish minus the commitment date in calendar days measured in working time, and why it is `null` when it is (`no_commitment` or `no_forecast`) |
| `definitions` | `object` | One sentence per figure, saying what it measures, keyed `p50`, `p80`, `p95`, `p80_delta_vs_commitment_days` and `commitment_date`. Show it verbatim |
| `last_run_at`, `status_date` | `datetime`, `date \| null` | When the simulation ran, which is the as-of time for every figure, and the data date it used |

### Monte Carlo what-if

`GET /projects/{id}/monte-carlo/whatif/` runs one forecast with a task's duration changed and one without, in memory, and writes nothing. It answers inline on the request thread, which is why its rate limit (`monte_carlo_whatif`) is tight.

| Parameter | Required | Meaning |
|---|---|---|
| `task_id` | yes | A committed task of the project |
| `duration_delta` | one of these two | Signed day offset applied to the task's current duration |
| `new_duration` | one of these two | Absolute duration in days, at least 0 |
| `n_simulations` | no | Defaults to the largest count the project's size admits |

Supply exactly one of `duration_delta` and `new_duration`. The target must be a leaf task with work left: a milestone, a phase and a completed task are refused.

Errors: `400` for a project with no committed tasks, a task that is not a committed task or is one of those refused, a missing or contradictory duration parameter, a dependency loop or other input the scheduler refuses (`detail` names the problem), a date range the calendar cannot span, or a size cap; `404` for an unknown project; `503` with `code: simulation_busy` (no Monte Carlo slot, with `Retry-After`), `code: simulation_time_exceeded` (stopped at the time budget; retry with fewer simulations) or, from 0.5, `code: schedule_busy` (no CPM slot, with `Retry-After`).

| Field | Type | Meaning |
|---|---|---|
| `task_id`, `qualified_id` | `string` | The perturbed task |
| `applied` | `object` | `{base_duration_days, duration_delta_days, new_duration_days}`: the change as resolved. `new_duration_days` is `0` once a pull-in uses up the remaining work; the forecast then keeps the full duration with no remaining work ([ADR-1474](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1474-open-work-with-no-remaining-work.md)), so the `0` is not the duration it sampled |
| `current`, `whatif` | `object` | One leg each: `p50`, `p80`, `p95` and their `*_at_day_start`, `cpm_finish`, `cpm_finish_at_day_start`, `critical_path` and `critical_path_qualified_ids` |
| `delta_vs_current` | `object` | `{p50, p80, p95, cpm_finish}`: `whatif` minus `current`, signed calendar days measured in working time; positive is later. A finish shown at the start of a Monday counts as the end of the Friday before it, so a finish whose shown date only hops a weekend is `0` |
| `critical_path_changed` | `boolean` | Whether the change moved the critical path |
| `n_simulations`, `seed` | `integer` | Simulations per leg, and the fixed seed both legs share so the delta isolates the change. `runs` is a deprecated alias of `n_simulations` |
| `cpm_status_date`, `mc_status_date` | `date` | The data dates the CPM and simulation legs used, shared by `current` and `whatif`. Both use today, on the project's own clock, when the project has no status date, so they agree. A what-if stores no run, so these are the only record of which data date produced the answer |

#### How a what-if applies the change

Both forecasts sample with the same fixed RNG seed, so the delta isolates the effect
of your change rather than run-to-run noise, and the same query always returns the
same answer. From 0.5, every task will draw from its own random stream, so the tasks
you did not change will take the same draws in both forecasts, run by run
([#5020](https://gitlab.com/trueppm/trueppm/-/issues/5020)). In 0.4 one shared stream
ran through every task, so a change to one task's estimate re-dealt the draws of the
others and a small delta could come out with the wrong sign.

**In-progress tasks.** On a task that is already partly done, the change applies to
the work that is *left*. The working days already completed stay fixed. The task's
percent complete is adjusted internally so that its completed days stay the same.
On a critical task, a slip of `+N` days moves `cpm_finish` by `N` working days, and a
pull-in of `-N` days moves it `N` working days earlier, whatever its percent
complete. This holds when the task's outgoing links have no lag. A lag counted in
calendar days can gain or lose weekend days, so the shift can then differ from `N`.
A pull-in can move the finish less than this if another path becomes
critical first. The largest possible pull-in equals the remaining working days, and a
bigger one moves `cpm_finish` no further. The bands can keep moving on a task with a
three-point estimate, because the estimate keeps shrinking.

Once a pull-in uses up the remaining work, the what-if treats the task as open with no
work left. It does not record a finish for it, and its percent complete and actual
start stay as they were. Its predecessors still drive what comes after it, so they stay
on the critical path and their risk stays in the bands. A recorded actual start still
holds the task at or after that date, which can limit how far the finish moves. With
no lag on finish-to-start or finish-to-finish links out of the task, `cpm_finish` moves
earlier by the remaining days. On a finish-to-start chain, the bands of a task with no
estimate of its own move by the same amount. Start-to-start and start-to-finish links
out of the task keep measuring from its recorded actual start; with progress and no
recorded start they measure from the task itself, as a milestone's do (this reading ships in 0.5; 0.4 measures such links from the derived span start). So pulling in
more work never moves the finish later, on any link type
([ADR-1474](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1474-open-work-with-no-remaining-work.md)).

:::note[Ships in 0.5]
Keeping the task open ships in 0.5. Through 0.4, a pull-in of all remaining work marks
the task finished on the working day before its remaining work would have started, so
its predecessors can drop off the critical path and the bands can move further than
the pull-in.
:::

On a sprint-delivered task, a what-if pull-in will move the story's remaining points at
the team's mean pace from 0.5, so its bands will move day by day on the shared team
capacity rather than in sprint-sized steps
([ADR-1412](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1412-shared-team-capacity-velocity-forecasting.md)).
When a pull-in uses up the remaining work of a task that has already started, its bands
can still move further than the days you pulled in.

From 0.5, a sprint-delivered task whose story points a pull-in reduces to zero will
stay on the velocity forecast with no sprint work left. It will be forecast at its
remaining planned duration and will not fall back to its three-point estimate, so a
pull-in that uses up its points will not land a band later than a smaller one
([#4909](https://gitlab.com/trueppm/trueppm/-/issues/4909)). From 0.5, a what-if that
changes story points will no longer change the sampled sprint velocities: every run draws
the same velocity for each sprint whatever the backlog size, so the current and
pulled-in forecasts share their random numbers run by run under the same seed, and a
seeded pull-in will not land a band later
([#4910](https://gitlab.com/trueppm/trueppm/-/issues/4910)).

Before the fix
([#4432](https://gitlab.com/trueppm/trueppm/-/issues/4432)), the change was spread
over both the done and the remaining share of the task. A `+1` slip on a task that
was 50% done could report no impact.

**Sprint-delivered tasks.** A task set to the SCRUM delivery mode with story points,
on a project that has a velocity history, is simulated from that team's throughput
rather than from a duration estimate — so a day offset is translated into the
equivalent story points at the team's mean pace before the simulation runs. The
`cpm_finish` still moves by exactly the days you asked for; the `p50`/`p80`/`p95`
bands move by about that much on average. In the current release they move in whole
sprints, so a one-day slip on a two-week cadence either changes nothing or costs a
sprint; from 0.5 they will move by the remaining points at the team's mean pace.

From 0.5, a what-if will start from the same input the saved forecast used, including the
dates of any [other project this one waits on](/features/monte-carlo/#work-that-waits-on-another-project). Moving
a held task earlier will leave it at the date the other project allows.

#### Forecast staleness signal

When a schedule recalculation finishes successfully and the
project's latest forecast is `project_changed` or `aged`, TruePPM fires the
`forecast_recompute_requested` extension signal once for that run. The community
edition only emits it and never re-runs a simulation by itself; a receiver (for
example an Enterprise scheduled-recompute job) decides whether to rerun.

The signal carries `project_id`, `run_id` (the run that is now stale), `staleness`
(`project_changed` or `aged`), `plan_version` (the run's) and `plan_version_current`
(the project's now). Receivers must be idempotent, because a cache outage can repeat
a signal, and must not simulate inline: enqueue the work and return. A receiver that fails is not retried for that run, because the once-per-run guard is claimed before dispatch.

The limit, stated plainly: the signal fires at the end of a successful recalculation.
A run that merely ages past seven days, or an edit that is never followed by a
recalculation, does not signal until a recalculation happens. It does not change
`risk_premium_state` either.

## Forecasts

### Bridge forecast

`GET /projects/{id}/forecast/` combines the team's velocity with the schedule. Any member may call it, but the velocity-derived fields are withheld below the velocity audience (`velocity_withheld`); the schedule-derived fields are not.

| Field | Type | Meaning |
|---|---|---|
| `velocity` | `object` | `{sprints, rolling_avg_points, rolling_stdev_points, forecast_range_low, forecast_range_high, rolling_avg_tasks, rolling_stdev_tasks, team_velocity_per_day, excluded_count}` |
| `remaining_committed_points` | `integer \| null` | Points left on committed work |
| `sprints_to_complete_low`, `sprints_to_complete_high` | `integer \| null` | The remaining work re-paced into a sprint count range |
| `milestones` | `array` | The latest forecast snapshot per bound milestone: `id`, `milestone_id`, `milestone_name`, `basis` (`monte_carlo` or `velocity_band`), `cpm_finish`, `cpm_finish_at_day_start`, `cpm_finish_shift_days`, `p50`, `p80`, `velocity_low`, `velocity_high`, `confidence` (`high`, `medium` or `low`), `unmodeled_dependency`, `taken_at`, `previous` and `previous_sprint_name`. `previous` is `null` or the snapshot before this one (`cpm_finish`, `cpm_finish_at_day_start`, `p50`, `p80`, `velocity_low`, `velocity_high`, `basis`, `confidence`, `taken_at`); `previous_sprint_name` is the closed sprint whose reforecast produced this row, `null` when it cannot be attributed to exactly one |
| `milestone_confidence` | `array` | Ships in 0.5. Every milestone a sprint is bound to: `milestone_id`, `milestone_qualified_id`, `milestone_name` and `forecast`, in the shape below |
| `headline_forecast_kind` | `string` | Which method the headline uses: `cpm_monte_carlo` or `team_velocity` |
| `headline_forecast_reason` | `string \| null` | Why: `sparse_dependency_network`, `no_sprints`, `no_scheduled_tasks`, `dependency_network`, `no_velocity_forecast` or `velocity_withheld` (the caller is below the velocity audience, which says nothing about the project) |

#### Which forecast leads

:::note[Ships in 0.5]
0.4 and earlier return no headline field.
:::

The kind will be `team_velocity` when all three hold: the project has sprints, the [sprint forecast](/features/sprints/) has velocity-based values, and fewer than half of the scheduled tasks touch a dependency. A task under a linked summary counts as linked. Otherwise it will be `cpm_monte_carlo`.

| `headline_forecast_kind` | `headline_forecast_reason` | Meaning |
|---|---|---|
| `team_velocity` | `sparse_dependency_network` | Fewer than half of scheduled tasks are linked |
| `cpm_monte_carlo` | `no_sprints` | The project has no sprints |
| `cpm_monte_carlo` | `no_scheduled_tasks` | No task has computed dates |
| `cpm_monte_carlo` | `dependency_network` | At least half of scheduled tasks are linked |
| `cpm_monte_carlo` | `no_velocity_forecast` | Not enough velocity history, or the team forecasts by throughput |
| `cpm_monte_carlo` | `velocity_withheld` | You are below the project's velocity audience |

The answer will be per caller. Below the velocity audience you will always get `velocity_withheld`, whether or not a velocity forecast exists. The server checks the project's kind for the [`schedule.finish_changed` webhook](/features/webhooks/#event-types) at two moments: after a schedule recalculation and after a sprint close. If the kind differs from the last check and the team shares velocity outward (`program_shared`), the event is sent; a switch that happens between those moments is sent at the next one. Under any other audience no event is sent. Both lists are part of the API contract; a new value is announced in the changelog.

#### The milestone forecast shape

:::note[Ships in 0.5]
0.4 serves only the `milestones` rows above. From 0.5 the `forecast` object below will also be there.
:::

The same `forecast` object will appear in three reads: each `milestone_confidence` row here, `next_milestone.forecast` on `GET /projects/{id}/overview/`, and `target_milestone_detail.forecast` on a sprint.

| Field | Type | Meaning |
|---|---|---|
| `status` | `string` | `computed`, or `not_computed` when there is no band |
| `reason` | `string \| null` | Why there is no band: `no_sprint_bound`, `no_forecast_yet` (no forecast has been made since a sprint was bound), `no_computed_finish`, or `no_range` (fewer than two closed sprints, no points left, or recent sprint results too low or too uneven to give a range) |
| `p50`, `p80` | `date \| null` | The two ends of the band |
| `p80_delta_days` | `integer \| null` | Ships in 0.5. Calendar days from the milestone's scheduled finish to `p80`; positive means `p80` is later. A finish moved since the forecast is counted in working time. `null` with no band or no scheduled finish |
| `confidence` | `string \| null` | `high`, `medium` or `low`: how steady the forecast is |
| `definition` | `string` | What `confidence` measures, in words |
| `basis` | `string \| null` | `velocity_band` (estimated from recent sprints) or `monte_carlo` (simulated) |
| `as_of`, `as_of_sprint_name`, `age_days` | `datetime`, `string`, `integer`, each or `null` | When the forecast was taken, the last sprint that had closed by then, and its age in days |
| `is_stale`, `stale_reason` | `boolean`, `string \| null` | `finish_moved` when the milestone's computed finish has moved since, `aged` when the forecast is older than the bound sprint is long in days, and never before it is more than 7 days old |

Rules for a client:

- Show `p50` and `p80` together. One date, or the tier alone, is not the forecast.
- When `basis` is `velocity_band`, label the dates as an estimate. They are not simulated percentiles. A sprint close will record `monte_carlo` only when [the simulation can price the milestone](/features/sprint-milestone-rollup/#the-forecast-range-at-sprint-close). The live percentiles stay in `targets` on [`monte-carlo/latest/`](#latest-and-history), and the two can differ for the same milestone.
- When `is_stale` is true, say so next to the dates.
- `confidence` is not a percent chance of meeting the date. The API does not serve one for a milestone.

Every member will read this object, including members below the velocity audience. It holds dates and the tier, never a velocity figure.

### Forecast snapshots

`GET /projects/{id}/forecast-snapshots/` is the persisted history of how the CPM finish and the percentiles drifted, newest first, paginated. Rows are written by recalculations and a daily floor; there is no write surface.

| Parameter | Meaning |
|---|---|
| `since`, `until` | Bound `captured_at`. `YYYY-MM-DD` (a bare date is midnight UTC) or a full ISO datetime |
| `ordering`, `page` | The usual list parameters |

Each row: `id`, `captured_at`, `triggered_by` (`recompute`, `scheduled` or `manual`), `cpm_finish`, `cpm_finish_at_day_start`, `total_float_days`, `mc_p50_finish`, `mc_p80_finish`, `mc_p95_finish`, `n_simulations` (`mc_iterations` is a deprecated alias), `task_count`, `completed_task_count`. Fields are `null` when no simulation had run.

### Sprint forecast

`GET /projects/{id}/sprint-forecast/` forecasts how many sprints the remaining sprint work will take, from a velocity simulation. It is gated like `forecast/`: below the velocity audience every figure is withheld and `velocity_suppressed` is `true`.

| Field | Type | Meaning |
|---|---|---|
| `status` | `string` | `ready`, `warming_up` (too few closed sprints) or `insufficient_flow_history` |
| `remaining_points`, `remaining_count` | `integer \| null` | The backlog being forecast, in points and in tasks |
| `sample_count` | `integer \| null` | Samples the simulation drew from |
| `p50_sprints`, `p80_sprints` | `integer \| null` | Sprints needed with 50% and 80% confidence |
| `p50_date`, `p80_date`, `p95_date` | `date \| null` | The same percentiles as calendar dates |
| `basis`, `forecast_basis` | `string` | What the figures were measured in, and the method that produced them |
| `velocity_suppressed` | `boolean` | The caller is below the velocity audience |
| `horizon_saturated` | `boolean \| null` | A run reached the forecast horizon without finishing, so the dates are a lower bound |

## Program schedule

`GET /programs/{id}/schedule/` merges every member project and every accepted cross-project dependency into one network and runs CPM once. No schedule is saved. In 0.4 each call computes; from 0.5, calls that find no input changed will share one computation for up to 60 seconds, and what each caller may see will still be decided on every call. Any program member may read it, and a closed program stays readable. A task in a project the caller cannot read arrives redacted to a title and its program-true dates. It answers `503 schedule_busy` when no CPM slot is free, and its `program_schedule` limit is per account. It answers `422` with `code: program_schedule_invalid_input` when a member project holds input the scheduler refuses, such as a dependency loop (`project` and `task` name the offender when it can be identified), and `422` with `code: program_schedule_too_large` when the program has more than 5,000 tasks.

| Field | Type | Meaning |
|---|---|---|
| `program_id` | `string` | The program |
| `start_date`, `finish_date` | `date \| null` | The merged span |
| `projects` | `array` | One lane per member project: `id`, `name`, `accessible`, `can_subscribe_live` (whether the project's live-update socket will accept the caller; when `false` it closes with `4003`), `duration` |
| `tasks` | `array` | `id`, `name`, `title`, `hex_id`, `project_id`, `project_name`, `is_milestone`, `is_external`, `wbs_path`, `early_start`, `early_finish`, `late_start`, `late_finish`, `total_float_days`, `is_critical`, `duration`, `milestone_at_day_end`. `is_external` is `true` for a redacted task in a project the caller cannot read |
| `links` | `array` | `predecessor_id`, `successor_id`, `dep_type`, `lag_days`, `is_cross_project` (the edge crosses a project boundary) |
| `critical_path` | `array` | Ids of the tasks on the program-true critical path |
| `cross_project_edge_count` | `integer` | How many accepted cross-project edges were in the network |

## Run history

A recalculation and a simulation are both recorded as task runs. `scheduler-runs` is the typed view of the recalculations; `task-runs` is every kind.

- `GET /projects/{id}/scheduler-runs/` lists recalculations, newest first. Filters: `status` (repeat it for several), `started_after`, `started_before`; `ordering` is `created_at` or `-created_at`. `GET .../scheduler-runs/{run_id}/` reads one. Each run: `id`, `status`, `progress_pct`, `progress_msg`, `result_summary` (`{project_finish, critical_count, status_date}`), `error_detail` (the raw failure text; an empty string unless you are a project Admin or above), `initiated_by_username`, `created_at`, `started_at`, `completed_at`. `critical_path` on `result_summary` is deprecated; read `critical_count`.
- `GET /projects/{id}/task-runs/` and `.../{run_id}/` carry the same fields plus `task_name`, `celery_task_id` and `project`. From 0.5, on a `scheduling.monte_carlo` run `initiated_by_username` will be `null` unless you are inside the project's [run-attribution audience](/features/monte-carlo/#forecast-history) or started the run.
- `POST /projects/{id}/task-runs/{run_id}/cancel/` asks an active run to stop (Admin and above). `202` with `{"detail": "Cancellation requested."}`; `409` when the run is not `pending` or `running`, or is a `running` Monte Carlo simulation, which cannot be interrupted.

`status` is one of `pending`, `running`, `success`, `failed` or `cancelled`. A workspace operator reads and retries failed recalculations at `/admin/failed-tasks/`; see [Troubleshooting](/administration/troubleshooting/#a-recalculation-failed-or-the-schedule-is-marked-as-refused).
