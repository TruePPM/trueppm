---
title: Hybrid setup — a waterfall plan with sprints inside it
description: Create a hybrid program and project, build the phases, run a sprint inside them and link it to a milestone.
---

Use this to build a hybrid project of your own. The individual steps for a pure plan and
a pure sprint are in [Waterfall day one](/getting-started/waterfall-day-one/) and
[Agile day one](/getting-started/agile-day-one/); this page covers where the two meet.

## 1. Program and project

1. Create a program ([Programs](/features/programs/)) and set its methodology to
   **Hybrid**.
2. Create a project under it from **New project**. The sheet shows the methodology it
   derives. Confirm it reads **Hybrid** in **Project settings → Methodology**.
3. Changing a program's methodology later does **not** change projects that already
   exist. Set each one in its own settings
   ([methodology preset](/features/methodology-preset/)).

## 2. The waterfall spine

In the **Schedule** view, add phases, indent tasks under them, add milestones with
**⌘ M** / **Ctrl + M**, draw dependencies, and capture a baseline. The exact keys are in
[Waterfall day one](/getting-started/waterfall-day-one/).

## 3. Classify the work

Each task has a governance label and a delivery mode, which you can set on one task or
cascade over a subtree. `GATED` labels work that follows phases and gates; `FLOW` marks work managed
by flow. The governance label says which way of working the work follows: it blocks nothing and
changes no dates. See [Task classification](/features/task-classification/).

## 4. The agile work inside

Add stories in the **Backlog** view, then plan a
sprint, pull the stories in, check capacity and activate, as in
[Agile day one](/getting-started/agile-day-one/#3-plan-the-sprint).

## 5. Link the sprint to a milestone

While the sprint is active, click **Link to milestone** in the Board's sprint panel (this
needs the Resource Manager (Scheduler) role or higher), then bind the milestone that the
sprint delivers toward. The milestone then shows rollup progress from the sprint and
a variance chip when the forecast differs from its planned date
([Sprint to milestone rollup](/features/sprint-milestone-rollup/)).

## 6. Close the sprint

Close it from the **Sprints** view. Closing records velocity and updates the forecast.
It does not move your plan by itself. From the fourth completed sprint, a
**Velocity reforecast available** card can offer new duration estimates; a Project
Manager or Owner chooses **Accept** or **Dismiss**. Accepting updates that task and
recalculates the schedule, which is when CPM dates can move.

## 7. Read the program schedule

The [program schedule](/features/program-schedule/) shows cross-project dependencies and
the critical path across the program's projects.

## 8. What is API-only

On 0.4, these have no button:

- **Program-scope Monte Carlo** is not in 0.4; it is planned for 0.5.
- **MCP opt-out at program scope**: the project has a setting; for a program, set
  `mcp_enabled` through the API (`PATCH /api/v1/programs/{id}/`). 0.5 will add this to
  the program's **Agents** settings. See [Connect an MCP client](/features/mcp-connect/).

Unlinking a milestone from a sprint does have a button: **Change milestone** on the
sprint's *Advancing to milestone* card, then **Unbind**.
