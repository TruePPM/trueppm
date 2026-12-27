# ADR-1511: Forecast-vs-actual calibration capture and its export contract

## Status

Accepted (2026-11-26), #4747

## Context

Saying that TruePPM's P50/P80/P95 are "statistically calibrated" requires
evidence: over many forecasts, about 80% of forecast items should finish on or
before their P80. Nothing recorded that evidence. A baseline froze each task's
deterministic finish (`BaselineTask`), but the Monte Carlo distribution behind
it was not kept. `MonteCarloRun` keeps project percentiles, but it is capped to
the newest N runs and purged. `ForecastSnapshot` (ADR-0106) is milestone-grain
and read latest-per-milestone, and #952 purges it after 90 days. An actual
finish usually arrives months after the forecast it tests, which is longer than
either of those lifetimes.

#4747 asks for the instrumentation and a data contract only. The calibration
analysis and report are #2299. Per-task percentiles depend on #4135: the engine
already computes them (`monte_carlo(targets=...)`), but the API cannot call it
until a `trueppm-scheduler` release that contains it is published.

## Decision

### What is captured, and when

One capture is written at **every baseline snapshot** of an opted-in project.
It hooks `baselines.snapshot_tasks`, the single function that the commit moment
(ADR-0845), a named REST capture, and a taken baseline decision (ADR-1477) all
call. A capture is therefore taken once per baseline, on every path.

- `kind` is `replan` for a taken decision's v(n+1), and `baseline` for every
  other path.
- A capture is one **project-scope** row plus one **task-scope** row for each
  task in `Task.committed`, the CPM domain. Backlog, epic and recurring rows
  carry no forecast and are skipped.
- Every row stores `capture_id`, `captured_at` (the forecast timestamp),
  `kind`, `deterministic_finish` and `deterministic_finish_at_day_start` (the
  CPM finish and its day edge, #4178), `p50`/`p80`/`p95` with their three
  `*_at_day_start` flags, and `finished_at_capture`.
- `finished_at_capture` is true when the task already had an actual finish at
  capture (project scope: every committed task had one). A later baseline
  re-records finished work, and that row is not a forecast. It is flagged, not
  skipped, so an analysis drops it and the capture stays a complete picture.
- Task scope also freezes the estimate as it stood: `duration`,
  `optimistic_duration`, `most_likely_duration`, `pessimistic_duration` and
  `estimate_status`. #2299 compares actual with estimated duration, a task is
  re-estimated during execution, and a past estimate cannot be backfilled.
- Project scope: the percentiles, their day-start flags,
  `distribution_computed_at`, `mc_iterations`, and the run's own `cpm_finish`
  (as `distribution_cpm_finish`, with its day-start flag) are **copied** from
  the project's latest `MonteCarloRun`. They are null when Monte Carlo has
  never run. `distribution_computed_at` can be earlier than `captured_at`. A
  `distribution_cpm_finish` that differs from `deterministic_finish` means the
  plan moved after the run, and an analysis can drop that distribution. Equal
  finishes do not prove the run is current, because a change can leave the
  finish where it was.
- Task scope: the percentiles stay null. A run reports milestone percentiles
  (#4135, #5143), but the capture does not copy them; that is tracked in #5582.
  The columns already exist, so filling them changes no schema.
- Writing a capture is best-effort. It runs in a savepoint, and a failure is
  logged and never raised, because instrumentation must not be able to block a
  baseline.

### When the actuals are joined

**At export, from `Task.actual_start` and `Task.actual_finish`. They are never
copied onto the row** (`actual_start` is task scope only).
`Task.actual_finish` is the system of record, and a PM can correct it. A copy
taken at completion would then contradict the corrected value. A copy would
also need a hook on every completion path: REST PATCH, sync push, import,
agent writes and bulk edits. Missing one hook would bias the sample without any
visible sign. A read-time join covers every path at once.

- Task outcome: `finished` (an actual finish is present), `open`, or `deleted`
  (the task is soft- or hard-deleted; its forecast is kept, with no actual).
- Project outcome: `finished` only once every committed task has an actual
  finish. The project's actual finish is then the latest of those dates.

### Consent (ADR-0104)

- The opt-in is a per-project flag, `Project.forecast_calibration_capture`. It
  is off by default. It is **not inherited** from a program or workspace and
  **not copied** by a settings template: it is the team's own opt-in, and a
  project that changed nothing shares nothing (ADR-0104 §3).
- Writing the flag requires Admin+ (the serializer's allowlist default; it is
  not in `_SCHEDULER_WRITABLE_FIELDS`). It is not excluded from history, so
  every change of consent is audited (ADR-0104 §4).
- Withdrawing consent stops capture and removes the project from **every later
  export**. The rows themselves are kept, so the project can opt back in
  without losing history. A project in the trash is not exported, and its rows
  are deleted when it is permanently deleted (CASCADE).
- Aggregate only. A row holds dates, UUIDs, durations, the estimate approval
  state and two bits, never a user, an assignee, a task or project name, or free
  text. Calibration measures the forecast, not the people doing the work.
- **No team or task-type key**, although #2299 wants to group by them. The
  consent given here is for aggregate schedule facts (ADR-0104). A team key
  would turn the export into a comparison between teams, which is a different
  and broader consent than the one this flag asks for; a task-type key is
  derived from labels or custom fields, which are free text a team wrote. Either
  needs its own consent decision in #2299 and is not collected speculatively.
  The accepted cost: rows captured before that decision carry no such key unless
  it is joined from the live task.

### Retention, and #952

Calibration rows live in their own table, `projects_forecast_calibration_record`.
No purge touches that table: not #952 (`ForecastSnapshot`), not the
`ProjectForecastSnapshot` tiered prune (ADR-0154), and not the `MonteCarloRun`
cap (ADR-0175). This is deliberate, because a row is useless until its actual
arrives. The Monte Carlo percentiles are copied rather than referenced for the
same reason. Deleting a baseline keeps the row, because it does not undo the
forecast it carried: the product's delete is a soft delete, so `baseline` still
points at it, and only a permanent removal sets `baseline` to null. Growth is
bounded by baseline frequency: about one row per committed task per baseline.

### Actual duration in working days (for #2299)

`duration` and the three-point estimate are working days. `actual_start` and
`actual_finish` are calendar dates, so they cannot be subtracted and compared
with an estimate directly. Each row carries `baseline_id`, and that `Baseline`
froze the project calendar (`calendar_working_days`, the weekday mask) when the
forecast was made. #2299 derives the actual duration of a finished, non-milestone
task as the number of dates from `actual_start` to `actual_finish`, both
included, whose weekday is set in that mask.

The limits of that derivation:

- The mask is not in the export file. It is read from the `Baseline` row on the
  instance that produced the file.
- The snapshot holds weekdays and hours per day only. It holds no holidays or
  other calendar exceptions and no applied overlay calendars, so a task that
  spanned one is overstated. Work done on a non-working weekday is not counted.
  It is the project calendar, not a task's or a resource's own calendar.
- The working-day actual is unknown, not zero, when `actual_start` or
  `actual_finish` is null, when `baseline_id` is null (the baseline was
  permanently removed), or when the baseline has no mask.

### Export: a management command, schema `trueppm.forecast-calibration` v1

The export is `manage.py export_forecast_calibration [--project <uuid>]...
[--output <file>]`. It writes JSON Lines: a header line `{"record": "header",
"schema": "trueppm.forecast-calibration", "version": 1, "exported_at",
"project_count"}`, then one line for each record:

| Field | Type | Meaning |
|---|---|---|
| `record` | `"forecast"` | Line type |
| `project_id`, `capture_id` | UUID string | Project; capture group |
| `baseline_id` | UUID string \| null | Baseline that recorded it; null once permanently removed |
| `captured_at` | ISO datetime | When the forecast was made |
| `forecast_kind` | `baseline` \| `replan` | Which plan event |
| `scope` | `project` \| `task` | Grain |
| `task_id` | UUID string \| null | Null on project scope |
| `is_milestone` | bool | Task is a milestone |
| `finished_at_capture` | bool | Already finished when recorded |
| `duration` | int \| null | Working days at capture; null on project scope |
| `optimistic_duration`, `most_likely_duration`, `pessimistic_duration` | int \| null | Three-point estimate at capture |
| `estimate_status` | string \| null | Estimate approval state at capture |
| `deterministic_finish` | ISO date \| null | CPM finish at capture |
| `deterministic_finish_at_day_start` | bool \| null | Day edge of that finish |
| `p50`, `p80`, `p95` | ISO date \| null | Forecast percentiles |
| `p50_at_day_start`, `p80_at_day_start`, `p95_at_day_start` | bool \| null | Day edge of each percentile |
| `distribution_computed_at` | ISO datetime \| null | When the copied distribution ran |
| `distribution_cpm_finish` | ISO date \| null | CPM finish that run was computed against |
| `distribution_cpm_finish_at_day_start` | bool \| null | Day edge of that finish |
| `mc_iterations` | int \| null | Runs behind it |
| `actual_start` | ISO date \| null | Joined at export; task scope only |
| `actual_finish` | ISO date \| null | Joined at export |
| `outcome` | `finished` \| `open` \| `deleted` | Join result |

Adding a field is a minor change and keeps version 1. Renaming, removing or
retyping a field bumps `version`. `test_forecast_calibration.py` pins the key
set.

**Why a command and not an HTTP endpoint.** The export crosses every opted-in
project, which makes it an exfiltration surface. Running a command requires
shell access to an API pod, which is above any role an API token, an MCP agent
or a self-granted workspace role can hold. That keeps agents governed: no token
can pull the data. Dogfooding on TruePPM's own instance and receiving a file
from a design partner are both operator actions, so a command fits both. The
opt-in setting itself is in the API, as API-first requires.

## Alternatives considered

- **Extend `ForecastSnapshot`** (add `p95`, `kind`, `task`, and a calibration
  scope). Rejected for the same reasons ADR-0175 rejected its Alternative A.
  The calibration rows would have to be exempted from #952's 90-day purge and
  filtered out of the latest-per-milestone read, and they would dilute that
  model's velocity-privacy invariant.
- **Join from `BaselineTask` at export, with no new table.** Rejected because
  `BaselineTask` cascades when its baseline is deleted, and it holds no
  distribution.
- **Stamp the actual on completion.** Rejected; see *When the actuals are
  joined*.
- **An HTTP export behind `IsWorkspaceAdminStrict`.** Possible later, if design
  partners need an export without shell access. Not needed for the dogfooding
  this issue asks for.
- **Workspace-level opt-in.** Rejected, because a workspace admin would be
  consenting on a team's behalf (ADR-0104).

## Consequences

- Calibration can be measured from the day a project opts in. It cannot be
  backfilled, because past distributions were never kept.
- The acceptance item "one month of TruePPM's own data captured" is operational
  and cannot be met by the MR that ships this. It stays open on #4747.
- Task-scope percentiles stay null until the capture copies them (#5582). Until
  then, the project scope is the only grain where calibration can be measured.
- OSS. A single project's own forecast record is not cross-program governance.
