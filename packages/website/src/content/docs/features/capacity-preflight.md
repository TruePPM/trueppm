---
title: Capacity preflight
description: Per-person committed/available hours with on-track / at-risk / over-capacity bands.
documentedFor: "0.5"
---

This is the Resource Manager's at-a-glance check of a sprint's workload: a donut chart showing the team's overall committed hours
against available hours, and a list of what each person is committed to. Three
color bands flag severity — under, at, or over capacity — so contention shows up
at planning time rather than partway through the sprint.

## Where this lives in the story

Step 3 ([Capacity preflight](/the-story/#3-capacity-preflight--the-resource-manager-vetoes)) of the [hybrid PM flow](/the-story/) — David's veto surface. Catches contention at plan time before sprint execution starts.

## What you see

- **Donut chart** — the ratio of hours committed to hours available for the whole
  team, colored by how tight it is:
  - under 90% — on track (green)
  - 90–100% — at risk (amber)
  - over 100% — over capacity (red)
- **Aggregate label** — a line like *"32 / 40 hours committed · On track · 8 hours
  of buffer"* (or *"... hours overrun"* once you're past capacity)
- **Per-person rows** — each teammate's initials, name, and their own
  committed-vs-available hours; anyone over-allocated gets a red-tinted avatar so
  they stand out in the list

:::note[Ships in 0.5]
The committed hours count assigned task units. Bookings made on the Team tab will not be
counted, in the panel, in the warnings shown when a sprint is activated or on My Work's
**Load vs target** card, and each will say so.
:::

:::note[Ships in 0.5]
An AI agent, machine or crew will show a square tile for its kind instead of initials. The
tile will not change color: when one is over-allocated, its hours will turn red. Anyone with a
calendar of their own will be counted on it, so an always-on agent will keep its hours in a
sprint that falls on a weekend or a project shutdown, and everyone on the project calendar
will read 0 hours there.
:::

:::note[Ships in 0.5]
When hours are committed but nobody on them has any capacity in the sprint, for example
because everyone is at 0% availability, the panel will say *"No capacity, 24 h committed"*
with the over-capacity label instead of a percentage. My Work will say **No capacity** for
your own sprint load in the same case.
:::

![The Sprints page for Sprint 5: sprint goal, burndown chart, capacity preflight per person, and velocity](../../../assets/screenshots/sprints.webp)

## Who sees the per-person list

:::note[Ships in 0.5]
In the current release every project member, including a Viewer, sees each person's name and hours. From 0.5 the per-person list is governed by [Signal privacy](/features/settings/signal-privacy/).
:::

The per-person list is the **capacity** signal. By default it is visible to the team (members, viewers and the Scrum Master) and not to the project-manager band. Someone outside the signal's audience still sees the donut and the team totals, with a note in place of the names: *"Per-person capacity is team-private."* The team can share it upward from **Settings → Signal privacy** (the **Sprint capacity per person** row).

The over-capacity warnings shown when a sprint is activated carry the same names and hours, so they follow the same rule: outside the audience the banner says how many members are over capacity without naming them.

## Points ceiling (added in 0.3)

:::note[Added in 0.3]
The points chip and capacity footer below were added in 0.3 (the agile team release), available since the `0.3.0-alpha.1` pre-release (Jun 28, 2026).
:::

The per-person hours view answers "who is overcommitted?" A team that plans in
**story points** (the team's own relative-size unit for a piece of work, instead of
a time estimate) also needs to know "are we over the sprint's points ceiling?" When
the sprint has a planning-capacity ceiling set, the panel adds a points-based read
alongside the hours view:

- **Points chip** — shows committed points against the ceiling and the percentage,
  adding up the story points of every task committed to the sprint. It turns red
  once the committed points go over the sprint's ceiling.
- **Plain-English footer** — a one-line summary the whole team can read without
  parsing the donut: *"Team is at 75% of capacity. 6 pts free."* (or *"Team is 4
  pts over capacity."* once over the ceiling).

Both are **left off entirely when no points ceiling is set** — a sprint that plans
in hours only never sees an empty or zero-valued points chip. The points ceiling is
**not** part of creating a sprint — the [Plan Sprint dialog](/features/plan-sprint/)
is deliberately minimal (name, dates, optional goal) and has no points field. Set
or change it from the **Capacity** card on the Board's active-sprint panel: click
the card and type a value, or clear it to go back to hours-only. You can change it
any time while the sprint stays open.

## Where to find it in the app

- Route: `/projects/:projectId/sprints` (right column of the metrics row, top half)

## API endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/v1/sprints/{id}/capacity/` | Per-member committed/available hours + aggregate totals |

Activating a sprint also runs a lighter warnings-only version of this same check; this endpoint exposes the full underlying numbers.

## Where the data comes from

For everyone assigned to a task in the sprint, TruePPM works out:

- **Committed hours** — each person's share of a task (their assignment
  percentage) multiplied by the working days in the sprint and the hours in a
  working day, added up across all their tasks in the sprint.
- **Available hours** — the same calculation, but using each person's full
  capacity instead of their assignment percentage — i.e., how many hours they
  could theoretically give the sprint.

"Working days" follows the project's [working-day calendar](/features/calendars/)
— which days of the week count as working, and how many hours make up a working
day (8 hours by default).

From 0.5, a person or other resource with a calendar of its own will be counted on that
calendar instead, for committed and available hours alike, as on the load grids. An agent
or machine on an [Always on](/features/resources/) calendar will be credited with weekends.

Time off isn't factored in yet — it counts as zero hours until a dedicated
time-off feature ships. Days off entered on a person's own calendar are the exception: from
0.5 they will be left out of both figures.

## Related ADRs

- [ADR-0037 §Q2](/architecture/decisions/) — Capacity check at activate time

## If you are…

- **David (Resource Manager)** — this is your veto surface. If the aggregate is over 100% before activate, escalate before the sprint starts.
- **Alex (Scrum Master)** — the per-person list answers "who's overcommitted?" without a separate spreadsheet. The points footer (0.3) gives you the one-line "are we over the ceiling?" answer to read out at planning.
- **Sarah (PM)** — capacity warnings on activate inform whether to pull scope before the sprint window opens.
