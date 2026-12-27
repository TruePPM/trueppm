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
below two closed sprints, with no points left, or with recent sprint results too low or too
uneven to give a range (the low end of the velocity range is 0), the reforecast stores P50 = P80 = the
computed finish. Serving that as a band would claim certainty nobody computed.

### 3. Stale is judged on the computed finish and the forecast's age

`is_stale` is true when the milestone's computed finish has moved in working time since the
forecast (`finish_moved`), or the forecast is older than the bound sprint is long in days and
more than seven days old (`aged`). This forecast is refreshed at sprint close, so the
seven-day Monte Carlo threshold alone would mark a two-week sprint's forecast out of date for
half of every sprint. With several bound sprints the length is their mean, as the reforecast
counts it. The age is served either way. The Monte Carlo `plan_version` rule does not fit: a snapshot
records no plan version, and "the project was written to since" is true minutes after every
sprint close. `false` therefore means "these two checks pass", not "nothing changed".

### 4. No probability percent

`confidence` is a tier. A percent chance of meeting a date needs a simulated distribution
for that milestone. The velocity band is a formula, and a Monte Carlo run keeps
three percentiles per milestone (`targets`, #5143), not the milestone's distribution. A
number here would be invented. The two forecasts stay separate reads and can differ.

### 5. No band per selection in the story picker

The picker shows the band of the last forecast and, live, how many selected stories the
milestone waits on. A preview endpoint that took a selection was rejected because the
reforecast's formula only moves P80 later as points are added, so it would tell a Product
Owner that pulling in the milestone's own work hurts it.

Privacy was not a reason that decides this. P80 minus P50 is one combined term (the
remaining points times the difference between the slow pace and the average pace), so it
limits what a reader can infer and does not give the pace by itself. A reader who knows the
points can still learn something from it, and the existing `reforecast_preview` read already
responds to committed points for any project member. ADR-0106 §3 accepts that residue.
Keeping the picker to the last forecast adds no new way to vary the input, but it does not
close that one.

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
