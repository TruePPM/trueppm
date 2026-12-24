---
title: Sprint burndown
description: Actual vs ideal burn line, scope-add markers, today line, and forecast close date.
documentedFor: "0.5"
---

This is for anyone tracking how a sprint is progressing — the Scrum Master watching for trouble, or a PM checking whether the team is on pace. A **burndown chart** tracks how much work is left in the current sprint, day by day, against how much should be left if the team stays on pace — so a chart that trends toward zero on schedule means the sprint is healthy, and one trailing above the line means work is falling behind. The chart shows the Actual line (solid), the Ideal pace line (dashed), amber dots marking days when new work was added mid-sprint, and a vertical line marking today — with a trending callout below the chart and a forecast close date to the right.

## Where this lives in the story

Step 6 ([Execute](/the-story/#6-execute--daily-cadence-two-worlds-in-sync)) of the [hybrid PM flow](/the-story/) — this is the chart Alex watches during the standup and the chart Janet's exec view derives confidence from at Step 7.

## What you see

- **Y-axis:** remaining story points
- **X-axis:** working days of the sprint (Day 1 → Day N)
- **Today marker:** vertical dashed `semantic-critical` line labeled `TODAY`
- **Trending callout:** `Trending {N} pts ahead/behind of ideal · scope-add {date} (+{N} pts)` — color reflects on-track / at-risk
- **Forecast close:** linear extrapolation from current pace to zero remaining

![The Sprints page for Sprint 5: sprint goal, burndown chart, capacity preflight per person, and velocity](../../../assets/screenshots/sprints.webp)

## Burn up view

A **Burn down / Burn up / Combined** toggle sits on the chart card. **Burn up** plots two ascending lines instead of the descending remaining line:

- **Completed:** cumulative completed points per day.
- **Total scope:** committed scope plus accepted mid-sprint injections (`committed_points + scope_change_points`). When accepted scope is injected, this line **steps up** — making scope creep visible at a glance, which a burndown alone hides (a flat burndown can mean "no work done" *or* "work done but matched by added scope"). **Combined** overlays remaining, completed, scope, and ideal on one chart.

## Where to find it in the app

- **Sprints view** (`/projects/:projectId/sprints`, left ~60% of the metrics row) — renders for the active sprint; selecting a closed sprint shows its frozen historical burndown in the read-only review.
- **Reports → Metrics** (`/projects/:projectId/reports`) — the full sprint-scoped burndown with a sprint selector (defaults to the active sprint), alongside the project burn chart. This is the reporting home for the burndown.
- **Board** (`/projects/:projectId/board`) — deliberately *demoted* so the Kanban columns are the primary content: the sprint header carries a compact at-a-glance sparkline (ships in 0.5: only once the header strip is expanded; the current release always shows it), and the full chart is a pull-on-demand "Burndown" disclosure inside the (collapsed-by-default) sprint panel. The board is never blocked by the chart on open.

## API endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/v1/sprints/{id}/burndown/` | Sprint metadata + actual snapshot series |

The ideal line is computed client-side from `committed_points`; the API does not return it.

## Where the data comes from

:::note[Ships in 0.5]
In 0.5 a snapshot day will follow the project's own timezone, not the server's. The Beat task will run hourly. Its first run after a project's midnight will write the day that just ended, so points and scope edited after that day's last status change are counted. Later runs will write that day only if it has no row. A day before the sprint was activated will get no row. The current release runs it once a day at 01:00 UTC.
:::

- `SprintBurnSnapshot` rows are written daily at 01:00 UTC by the `update_sprint_burndown_snapshots` Beat task.
- Real-time UPSERTs fire from the `task_status_changed` signal whenever a task in the active sprint changes status — today's row stays current without waiting for the nightly job.
- Scope-change markers (`scope_change_points`) signal mid-sprint scope additions/removals separately from burn movement.

## Related ADRs

- [ADR-0022](/architecture/decisions/) — Burn charts (API endpoint design)
- [ADR-0037](/architecture/decisions/) — Sprint model: snapshot semantics

## If you are…

- **Alex** — your at-a-glance sprint health. The trending callout tells you whether to escalate at standup.
- **Janet** — you don't open this directly. You read the aggregate milestone-health and schedule-confidence signals; the [velocity forecast](/features/velocity/) it feeds is team-private by default (ADR-0104) and visible to you only when the team's signal audience includes your tier.
