---
title: Sprint → milestone rollup
description: Sprints linked to a Schedule-view milestone now propagate their progress live — the milestone's percent complete and date variance reflect sprint state without a status meeting or spreadsheet reconciliation.
documentedFor: "0.5"
---

:::note[Added in 0.3]
The **persistent, clickable scope-changed chip** and its **scope-change audit
drawer** were added in 0.3 (the agile team release), available since the
`0.3.0-alpha.1` pre-release (Jun 28, 2026). The live rollup itself is shipped
behavior.
:::

This is for hybrid teams where a sprint's progress is meant to advance a milestone on the schedule. Binding a sprint to a Schedule-view milestone makes that milestone's percent complete *live*. The number a PM sees on the Schedule view and the
number a Scrum Master sees on the Sprints view are the same number, computed
from the same sprint state, with no manual reconciliation step.

This closes the longest-standing gap between TruePPM's agile and waterfall
views: before this change, the link was display-only — the Sprints view's
"advancing to milestone" card showed the milestone's name and date, but its progress drifted from the
sprint's real state until someone updated the Schedule view by hand.

## What changes

When at least one sprint targets a milestone task:

- The milestone's **percent complete** rolls up live from what each linked sprint committed to and has completed, and the current status of its tasks. The Schedule-view
  task list shows the rolled-up value with a 🔒 lock indicator, and the Sprints
  view's advancing-to-milestone card shows the same number.
- A **sprint plan variance** (positive = slip past the milestone, negative =
  ahead) appears next to the rolled-up value: `Sprint plan: +3d slip` or
  `Sprint plan: -2d ahead`. This compares the latest active or planned
  sprint's finish date against the milestone's date on the schedule. Sprint dates are
  never automatically changed to match.
- The variance chip **is annotated with float** *(shipped in 0.4)* — **float** is
  how many days a task can slip before it delays the project (from 0.5, or misses a
  deadline), the schedule's built-in
  tolerance — so a slip reads against how much room the plan actually has, not just its
  raw size. Off the critical path it reads `Sprint plan: +3d slip · 8d float` and its
  color band reflects slip-vs-float — red when the slip exceeds the available float, amber
  when the float absorbs it, green when ahead. On the critical path it reads
  `Sprint plan: +3d slip · critical path` in the critical color regardless of
  slip magnitude, because a critical milestone has no float to give. The
  `total_float` / `is_critical` inputs are already computed by the CPM engine.
  The annotation appears in all three milestone surfaces: the Schedule-view task
  list, the milestone Overview drawer, and the AdvancingToMilestone card.
- A **scope-changed chip** appears when an active sprint's current backlog
  points sum diverges from its activation-time `committed_points` snapshot.
  *(Added in 0.3.)* The percent stays bounded; the chip surfaces the
  discrepancy so the value remains honest. The chip is **persistent and
  clickable** — not a hover-only tooltip — and shows the net scope delta
  (`+N / −M points`). It appears in all three milestone surfaces: the
  Schedule-view task list, the milestone Overview drawer, and the
  sprint-workspace AdvancingToMilestone card. See
  [scope-change audit chip](#scope-change-audit-chip) below.
- The milestone's `percent_complete` becomes **read-only against manual
  writes**. The API rejects writes with a structured 400 (`code:
  milestone_rollup_locked`). To override, unlink or close the sprint first;
  the lock releases immediately.

## Linking a sprint to a milestone

Binding is what turns on every rollup above — until a sprint targets a
milestone, none of it applies.

**In the app.** From the sprint workspace's *Advancing to milestone* card or the
board's sprint panel, a Scheduler (or above) uses **Promote to milestone** while
the sprint is unbound — and **Change milestone** once it is bound, which opens
the same dialog in its [already-bound view](#read-only-override). It carries a
live **reforecast preview** (projected dates and a team-pace band, computed on
the fly and persisted to nothing), then either mints a new milestone from the
sprint goal or binds an existing milestone in the same project.

**Over the API.** `POST /api/v1/sprints/{id}/promote-to-milestone/` (Resource Manager+):

- **Body `{}`** — mints a new `Task(is_milestone=true)` from the sprint goal,
  dated at the sprint finish, and binds it. Returns **201**. Optional
  `{"name", "target_date"}` rename or re-date the minted milestone (create-mode
  only; both are ignored when `milestone_id` is given).
- **Body `{"milestone_id": "<uuid>"}`** — binds an existing milestone in the
  same project. Returns **200**. Re-binding the milestone already bound is an
  idempotent **200**.

A dry run for the dialog is available at
`GET /api/v1/sprints/{id}/reforecast-preview/?milestone_id=<uuid>` (any project
member; omit `milestone_id` to preview the to-be-minted milestone).

To bind a *different* milestone, unbind first — the binding never silently
re-points. `POST /api/v1/sprints/{id}/unbind-milestone/` (Resource Manager+) clears the
binding and its provenance and recomputes the freed milestone's rollup. It is
no-op-safe: an already-unbound sprint returns **200** unchanged.

### Errors

| Status | Code / body | When |
|--------|-------------|------|
| **409** | `{"code": "sprint_already_bound", "current_milestone_id": "<uuid>"}` | Binding a different milestone while the sprint is already bound. Unbind first. |
| **400** | `{"milestone_id": "Milestone not found in this project."}` | `milestone_id` does not name a milestone in the sprint's project. |

## Export the milestone forecast as a PDF

:::note[Ships in 0.5]
The milestone forecast PDF and the `p80_delta_days` field are not in a tagged release yet.
:::

**Export forecast PDF** on the **Advancing to Milestone** card will download one page:
the milestone's scheduled date, the projected finish with its basis beside it, the day
difference, the confidence tier and when the forecast was taken. A band taken from recent
sprints prints as a **velocity estimate**; only a simulated band is labeled P50 and P80.
The button is disabled until the milestone has a forecast.

The difference is the server's `p80_delta_days` on the milestone's `forecast` object:
calendar days from the scheduled finish to P80 (if the scheduled finish has moved since
the forecast, that move is counted in working time, so a shift from a Friday finish to a
following-Monday start counts as 0). Positive means P80 is later.
The PDF will leave that sentence out when its direction disagrees with the two dates
printed above it, which can happen for the same Friday-to-Monday reason.

## Calculation

The rollup uses points by default and falls back to task counts when no team
member sized in points:

```text
if any sprint has committed_points > 0:
    percent_complete = min(100, completed_points / committed_points * 100)
    basis = "points"
elif any sprint has committed_task_count > 0:
    percent_complete = min(100, completed_task_count / committed_task_count * 100)
    basis = "tasks"
else:
    percent_complete = null      # falls back to manual value
    basis = "none"
```

Sums are across **all** sprints targeting the milestone (completed + active
+ planned), reflecting cumulative progress toward the milestone. A milestone
targeted by three sprints reports cumulative completion, not the most recent
sprint alone.

`CANCELLED` sprints are skipped entirely — they contribute nothing to
either the denominator or the numerator.

## Milestones fed by several sprints

:::note[Ships in 0.5]
The list of feeding sprints and the milestone-level caption ship in 0.5. In 0.4 the
card shows the same totals and says "across 3 sprints", without naming them.
:::

A phase gate is often fed by several teams, so its percent complete includes work that
one team does not own. From 0.5, when more than one sprint targets a milestone, the
*Advancing to milestone* card will caption the percent as the whole milestone's
("Whole milestone, by points · across 3 sprints") and offer **Fed by 3 sprints**.
Expanding it will list each sprint with its own variance against the milestone, worst
first, so you can see which team's plan is holding the date without opening each sprint.
A completed sprint is listed without a variance, because its dates are history rather
than a plan. A milestone with one sprint will look exactly as it does today.

Over the API, `target_milestone_detail` on a sprint will carry `targeting_sprint_count`
and `targeting_sprints` (`id`, `name`, `state`, `variance_days`). Canceled sprints are
left out of both, while `rollup.sprint_count` still counts them. The rows carry dates
only. A team's points and [velocity](/features/velocity/) stay behind its own
[signal privacy](/features/settings/signal-privacy/) setting.

## Scope-change audit chip

:::note[Added in 0.3]
This chip and its audit drawer were added in 0.3.
:::

The scope-changed chip is the milestone-side entry point into the same audit
the team sees on the Board. One click opens a **read-only scope-change audit
drawer** listing each per-task scope change behind the net delta — who added
or removed the task, when, the task, its point value, and whether the change
is `accepted`, `pending`, or `rejected`. From 0.5 it will also say
[whether the team or an admin decided](/features/board-sprint-panel/#team-decisions-and-admin-overrides).

The chip is rendered identically in all three milestone surfaces — the
Schedule-view task list, the milestone Overview drawer, and the
sprint-workspace AdvancingToMilestone card — so the **PM** (looking from the
Gantt/Overview) and the **team** (looking from the sprint workspace) open the
**same audit from either side**. There is no team-private vs PM-private split
here: a scope change is a fact about the sprint's commitment, not a velocity
signal, so both audiences read it.

The drawer is backed by
[`GET /sprints/{id}/scope-changes/`](/features/board-sprint-panel/#for-developers-and-integrators) —
the same endpoint that powers the [Board mid-sprint scope-change
badge](/features/board-sprint-panel/#mid-sprint-scope-changes). It is a
visibility surface only; it never accepts or rejects a change.

### What it looks like

On a milestone row in the Schedule-view task list, the chip sits inline after the
rolled-up percent, alongside the lock indicator and the variance chip:

```text
1.4  ▸ UAT signoff        🔒 73%   Sprint plan: +3d slip   Scope changed +5 / −2 pts
```

Clicking the chip opens the audit drawer, one row per scope change:

| Task | Points | Change | Who | When | Decision |
|---|---|---|---|---|---|
| T-4192 Export retry backoff | 5 | Added | Priya N. | Jul 8, 10:12 | accepted |
| T-4088 Legacy shim removal | 2 | Removed | Sam K. | Jul 9, 14:40 | pending |

The chip carries the net delta between the sprint's current backlog and its
activation-time snapshot; the drawer is where you see which individual changes
produced it and whether each one was accepted, is pending, or was rejected.

## What is broadcast

Real-time updates use a new `milestone_rollup_updated` WebSocket event. The
payload is **aggregated only** — never includes per-assignee task lists or
raw committed/completed point counts:

```json
{
  "milestone_id": "<uuid>",
  "percent_complete": 73.5,
  "rollup_basis": "points",
  "variance_days": 3,
  "sprint_scope_changed": false,
  "sprint_count": 1
}
```

This deliberate constraint preserves team autonomy: PMO-visible surfaces see
rolled-up milestone health, but per-team velocity and individual assignments
stay on the sprint side and remain bounded by the sprint board's permissions.

## When the rollup recomputes

- **On sprint state change**: activate, cancel, close — recompute fires in the
  same transaction that runs the existing snapshot.
- **On sprint create / update / delete**: re-link to a new milestone recomputes
  both the old and new milestones so neither holds a stale value.
- **On task save**: tasks in a sprint with a target milestone recompute the
  rollup live (best-effort — broker failures don't block the underlying task
  write; the next state change reconciles).

The authoritative recompute always runs inside the
[`SprintCloseRequest` outbox drain](/administration/durability/) on
close, after the immutable `completed_*` snapshot lands, so the final value
is correct even if a live recompute was missed during an outage.

## The forecast range at sprint close

:::note[Ships in 0.5]
Simulated dates at sprint close ship in 0.5. In 0.4 every reforecast uses the velocity
band, so its `basis` is always `velocity_band`.
:::

Closing a sprint reforecasts its bound milestone as a range, P50 to P80, and records
which method produced it. From 0.5 the close will run the agile-aware
[Monte Carlo](/features/monte-carlo/) over the schedule and record `basis: monte_carlo`
when the simulation can price the remaining work.

The remaining work is every unfinished task committed to a sprint that targets the
milestone and is not completed or canceled. Stories still in **Backlog** status count,
because sprint planning leaves their status there. Epics, tasks waiting for scope
acceptance, and recurring tasks do not count.

The close will simulate only when all of these are true:

- At least one of those tasks has story points.
- Two or more closed sprints that count toward velocity have completed points.
- The milestone is on the schedule, and every one of those tasks has a dependency path into
  it, directly or through other scheduled tasks. A story with subtasks never does: the
  schedule carries the subtasks in its place, so the story's points cannot be sampled.
- Every one of those tasks that has story points has delivery mode **Scrum**
  (`delivery_mode: scrum`). A task created in an Agile project on a sprint cadence defaults
  to Scrum. In a Hybrid project, the default, it defaults to Waterfall, so set it on the
  stories.
- The server accepts and finishes the run: it is within the size and time limits, a
  simulation slot is free, the schedule has no dependency cycle or other invalid input, and
  the velocity history is usable (not all zero).

Otherwise it will record `basis: velocity_band`, the estimate that re-paces the remaining
points by the team's recent velocity. The most common reason is missing dependencies: a
milestone created with **Promote to milestone** has none, so a simulation would report its
date as certain. Draw a dependency from each story (or from the task that gathers them)
to the milestone to get simulated dates. The dry run in the promote dialog stays a velocity
band.

Simulated dates for stories in Backlog status can fall well after the milestone's scheduled
finish, because the schedule itself does not place those stories yet. If some runs cannot
finish the work within the engine's sprint limit, the dates are lower bounds and the
forecast is marked low confidence.

## Forecast-shift notification on close

Sprints are usually closed by the team, often outside the project manager's
working session. So when closing a sprint reforecasts a bound milestone and that
reforecast **materially** moves its likely finish or confidence, TruePPM notifies
the project's manager cohort (Project Manager and Project Admin roles) with a
short schedule-language summary — for example, *"Sprint 4 closed — GA Launch
likely finish Jul 20 → Aug 1 (est. by Aug 15, medium confidence)."* It arrives
in-app and by email, and clicking it opens the milestone in the Schedule.

The summary carries **dates and a confidence label only — never velocity points**,
matching the [signal-privacy model](/features/settings/signal-privacy/). A recompute
that changes nothing produces no notification, so a no-op close is never noise.
Any recipient can mute either channel from **Settings → Notifications**.

## Read-only override

There is no override flag in v1. To edit a milestone's percent manually, either
unlink the sprint or close every sprint targeting the milestone. The field
unlocks immediately once the last live targeting sprint is gone.

**Unlinking in the app.** On a bound sprint, **Change milestone** (Scheduler or
above) — on the sprint workspace's *Advancing to milestone* card, and on the
board's sprint panel — opens the binding dialog in its already-bound view, which
offers **Keep**, **Unbind**, and rebinding to a different milestone. Rebinding
unbinds first: a binding never silently re-points.

**Unlinking over the API.** `POST /api/v1/sprints/{id}/unbind-milestone/`
(Resource Manager+) is the same call the dialog makes. It clears `target_milestone` and
its provenance and recomputes the freed milestone's rollup, and is no-op-safe —
an already-unbound sprint returns **200** unchanged.

Setting `target_milestone = null` through a plain sprint update also releases the
lock, but prefer the endpoint: it is the path that clears the binding provenance
and recomputes the freed milestone in one step.

## Limitations and scope

- Rollup is **single-project** scope. A milestone in Program A and a sprint in
  Program B cannot be linked. Cross-program milestone aggregation is an
  Enterprise concern.
- Variance is **display only** — there is no "shift the milestone" button.
  The PM owns the Schedule view; the rollup advises but never mutates dates.
- Portfolio-level milestone health rollup (across many projects, for a PMO
  dashboard) is part of `trueppm-enterprise`.

## See also

- [ADR-0074](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0074-sprint-to-milestone-rollup.md) — design rationale and broadcast payload contract
- [ADR-0036 — Hybrid PM philosophy](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0036-hybrid-pm-philosophy-and-sprint-model.md) — the auto-advance promise this feature realizes
- [Sprint planning capacity (ADR-0073)](/features/board-sprint-panel/) — the planning surface that feeds `committed_points`
- [Sprint burndown](/features/sprint-burndown/) — sprint-side view of the same numbers
