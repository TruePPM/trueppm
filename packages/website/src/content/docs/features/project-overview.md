---
title: Project overview
description: The project Overview page leads with the P80 finish date, and the P80 cost for project managers, then supporting figures, and states what it cannot compute in one line instead of an empty tile.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This page describes the redesigned Overview that ships in 0.5 as the default. In the current release the Overview shows its metrics as equal-weight cards, and the [previous layout](/features/interface/#switch-back-to-the-previous-layout) keeps that Overview until 0.6.
:::

This page is for project managers who want to read a project's state in one glance.

## What the page shows

- **Plan and health status**, at the top of the page. On a draft, a sentence says the project is held out of the program rollup, portfolio health, search and My Work until the plan is committed, and a Project Manager or Owner gets **Commit plan**. **Update status** opens the health report for every role; only a Project Manager or Owner can change it. The page states the forecast's P80 against the commitment date, or why there is nothing to compare. While a manual report stands, it also shows the reported health beside what the engine computes ("PM reports At risk · engine says On track"), the report's note, and how old the report is; from 14 days old, a Project Manager or Owner is asked **Still right? Reconfirm**.
- **The commitment date.** When there is none, a Project Manager or Owner gets **Set commitment**. When the commitment is the project's own target date, the button reads **Change commitment**. A commitment that comes from a baseline or a program target is changed where it lives.
- **What needs attention.** Above the lead figure, two counts: overdue tasks (leaf tasks past their finish date and not done) and blocked tasks (flagged blocked by a person). A count of zero is shown as zero. When anything is overdue, **View overdue tasks** opens the Grid filtered to those tasks. When anything is blocked, **View blocked tasks** will list them on the page, oldest first, each linking to its task.
- **One lead figure, or a pair.** The P80 forecast finish leads the page. A Project Manager or Owner also gets the [P80 cost](#p80-cost-beside-the-p80-date) beside it at the same size. Nothing else on the page is that large. The P50, the commitment and the CPM finish sit beside it at a smaller size, with a chip saying how far the P80 is past (or ahead of) the commitment, and an S-curve showing the spread. The footer gives when the forecast was computed, how many runs it used, and, when the previous run's P80 was a different date, where it moved from. **Why this date?** links to the schedule and names the task the forecast is most sensitive to; **Show the driver chain** opens the chain of driving links through that task, from the earliest task holding it up down to the project finish, as the schedule's last calculation drew it. When the server reports that the forecast is out of date (stale, or the project was edited since the run) or that some runs hit the velocity limit, a line under the figure says so in words, so a stale P80 is never shown bare.
- **Supporting tiles.** Critical tasks, Complete, Over-allocated and Open risks, each with a label. **Over-allocated** counts the resources (people, and any AI agent, machine or crew) whose load on this project goes over 100% in at least one week of the next 8 weeks, with time off removed. From 0.5, a booking made on the Team tab will count here: each day takes the larger of the booked share and the assigned task units. It is per-resource capacity, so it shows only to a Scheduler, or to an Admin or Owner once the team shares its capacity signal with the project-manager band in the project's signal privacy settings; otherwise the tile is left out. On a wide screen the tiles sit in one row, as many columns as there are tiles, so a tile that is left out leaves no gap. An agent token reads the figure only when its scope includes Resources. The lead figure, the P50 and commitment, and all four supporting tiles carry a definition from the server, so their labels are dotted-underlined: hover, focus or tap one to read what the figure measures.
- **Cost variance.** Shown to a Project Manager or Owner only, the same gate as the [project cost breakdown](/features/cost-model/#the-project-cost-breakdown) it reads. When it can be computed it shows the amount and says in words whether the project is over or under budget. Anyone below Project Manager sees no cost anywhere on this page, and the page does not ask the server for it.
- **Cost to date.** For a Project Manager or Owner: labor cost by role (people, hours, amount), then labor, expenses to date and actual cost. A line under it says how many logged hours have a rate, for example "1,240 of 1,240 logged hours have a rate."
- **Expenses.** For a Project Manager or Owner: each [expense](/features/cost-model/#expenses) on the project, with buttons to add, edit and delete one.
- **Items needing attention.** Below the tiles and any cost variance, the server's list of late critical tasks, unassigned work coming due, baseline drift and over-allocation. The over-allocation items read assigned task units: from 0.5 they will not count bookings made on the Team tab, and will say so, so they can disagree with the **Over-allocated** tile. An item about a task links to it.
- **Project history.** At the foot of the page, for a project that has had an import: each import's file name, when it ran and who ran it, its status, how many tasks came in and any import notices. An import that created the project says so.
- **Detail last.** The next milestone sits below the attention list, then **Changes since Monday**: the latest five entries from the project's change history since Monday 00:00, with a link to the full list on the Activity tab. Who made each change is not shown here. On a project that uses the Schedule, the [Baseline drift](/features/baselines/#baseline-drift-on-the-project-overview) summary follows: what moved against the active baseline. It is left out on an Agile project.

:::note
Critical-path figures follow the Schedule tab. On an Agile project, which hides that tab, the redesigned Overview will leave out the Critical tasks tile. In 0.5 the current Overview will also leave the critical-path count out of its header line, and its Schedule health tile will open Sprints instead of the Schedule.
:::

On a phone the lead card is laid out for one column: the P50, commitment and CPM dates sit in one row under the figure, the S-curve is drawn at the card's own width so its labels stay readable, and **Why this date?** is a full-width 44px link. The supporting tiles sit in a two-column grid: two by two, or with the third tile on its own row when Over-allocated is left out.

With cost shown, the P80 cost stacks under the date with its own row of three figures.

Every figure and every definition on this page comes from the server. The page formats them and never recomputes them, so it cannot disagree with the schedule or the forecast panel.

## P80 cost beside the P80 date

The P80 date and the P80 cost come from the same [Monte Carlo run](/features/cost-model/#p50-and-p80-cost). Beside the cost:

- A chip says how far the P80 cost is from the budget: "+$18,250 past budget", "$2,000 under budget" or "on budget". With no budget there is no chip.
- **P50 cost**, **Budget** and **Actual** sit under it at a smaller size. Actual is labor plus expenses to date. Amounts here are rounded to whole units; **Cost to date** shows the cents.
- "Out of date. Rerun the forecast to update this cost" appears when costs have changed since the run, or a newer run recorded no cost.

When anyone on the project has no rate, the cost half is replaced by one line under the date, and no cost figure is shown on the page. Expenses still list the amounts people entered. The hours line under **Cost to date** stays, so you can see how much of the logged work is still unpriced.

## When something cannot be computed

A figure that cannot be computed is stated in one line that names the missing input and links the fix, never as an empty tile. For example, the lead card reads "Cost can't be computed: no cost rates are set for 9 of 12 people". See [Cost model](/features/cost-model/).

| The line says | Its link |
|---|---|
| No cost rates are set for some people | **Set rates in People** |
| No forecast has recorded a cost yet, or the last forecast ran before everyone had a rate | **Run the forecast**, on the [Forecast page](/features/interface/#the-new-layout-shell-v2) |
| No budget is set | **Set a budget**, in [Project settings › Budget](/features/cost-model/#set-a-budget) |
| No task has a planned duration | **Add durations in Schedule** |

While rates are missing, that is the only cost line on the page: nothing else about cost can be computed until they are set.

The **Set rates in People** link opens [People › Rates](/features/cost-model/#people--rates). It is shown to workspace admins and Rate editors, the people who can set a rate. Everyone else is told to ask a workspace admin.

## Empty and error states

- With no saved forecast the lead card reads "No forecast yet".
- If cost fails to load, the page says "Cost didn't load" with a **Retry**, and keeps everything else.
- If the forecast fails to load, the page says so and keeps the tiles; the CPM date is unaffected.
