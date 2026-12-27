# ADR-1724: A milestone's forecast band is one server shape, with its age and its gaps

- **Status:** Accepted
- **Date:** 2026-12-27
- **Issues:** #1103, #1298, #3606
- **Extends:** ADR-0106 §5 (the forecast read), ADR-1314 (definitions travel with figures)
- **Relates to:** ADR-0104 (velocity privacy), ADR-1697 (shared task filters), #5143

## Context

P3M layer: Programs and Projects. OSS.

`GET /projects/{id}/forecast/` already serves the latest `ForecastSnapshot` per bound
milestone: `p50`, `p80`, `confidence` (high, medium, low), `basis` and `taken_at`. Three
things were missing for a reader that is not our own Sprints page. A milestone with no
snapshot was absent, with no reason. Nothing said whether the plan had moved since. And the
overview and the sprint reads, which name a milestone, did not carry its band.

## Decision

### 1. One builder, one shape, three reads

`projects/milestone_confidence.py` builds the shape. `/forecast/` serves it for every bound
milestone (`milestone_confidence`), the overview for the next milestone
(`next_milestone.forecast`), a sprint for its target (`target_milestone_detail.forecast`).
No new endpoint. The tier is the existing `ForecastConfidence`, not a second vocabulary
derived from the P50 to P80 spread in a browser.

### 2. No band is a state with a reason

`status` is `computed` or `not_computed`, with `reason` one of `no_sprint_bound`,
`no_forecast_yet`, `no_computed_finish`, `no_range`. `no_range` covers the collapsed case:
below two closed sprints, or with no points left, the reforecast stores P50 = P80 = the
computed finish. Serving that as a band would claim certainty nobody computed.

### 3. Stale is judged on what the snapshot recorded

`is_stale` is true when the milestone's computed finish has moved in working time since the
forecast (`finish_moved`), or the forecast is more than seven days old (`aged`, the
Monte Carlo threshold). The Monte Carlo `plan_version` rule does not fit: a snapshot
records no plan version, and "the project was written to since" is true minutes after every
sprint close. `false` therefore means "these two checks pass", not "nothing changed".

### 4. No probability percent

`confidence` is a tier. A percent chance of meeting a date needs a simulated distribution
for that milestone. The velocity band is a formula, and the per-milestone Monte Carlo
percentiles are not stored by the API yet (#5143). A number here would be invented.

### 5. No band per selection in the story picker

The picker shows the band of the last forecast and, live, how many selected stories the
milestone waits on. A preview endpoint that took a selection was rejected for two reasons.
The reforecast's formula only moves P80 later as points are added, so it would tell a
Product Owner that pulling in the milestone's own work hurts it. And a caller who can
vary the points and read back P80 can solve for the team's pace, which ADR-0104 withholds.

## Consequences

- Exec digests, program reads and MCP clients get the band without a screenshot.
- Dates and tier stay readable below the velocity audience, as ADR-0106 §3 ruled. The
  shape has no velocity field for any reader, so no caller can forget to strip one.
- Three more enum contracts. Adding a value needs a changelog entry.
- The Grid, Board and Schedule URL gains `leaf=1`, which maps onto the existing API
  parameters `is_cpm_rollup=false&is_subtask=false`. A count links to exactly its tasks.

### Durable execution

Read-only. No write path, no task, no broadcast. `milestone_forecast_updated` already
tells clients to refetch.
