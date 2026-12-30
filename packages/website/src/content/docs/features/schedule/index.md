---
title: "Schedule view"
description: "What the dates on the Schedule mean, which date to promise, and why a task is critical."
documentedFor: "0.5"
---

The **Schedule view** is a project's timeline: a task list beside a Gantt chart
with the critical path, baselines and milestones. TruePPM calls it **Schedule**;
the rest of the industry calls it a *Gantt chart*.

This page says what the dates on it mean and what you can promise. The columns,
controls, gestures and export are in the [Schedule view
reference](/features/schedule/view/).

## How to read these dates

Every date on this view — the bars, the Start and Finish columns, the milestone
diamonds — comes from the **CPM pass**. It is the *earliest feasible* schedule:
what happens if every task takes exactly the duration you estimated, no task
slips, and no risk fires. That makes it a single point, and an optimistic one.

This matters because a Gantt bar looks like a commitment. It isn't one. On a
network of FS and SS links the CPM finish is the earliest any run of the same
project's [Monte Carlo forecast](/features/monte-carlo/) can finish, so the odds
of hitting it are low and fall as more work carries an estimate. Committing to
the date on the bar is committing to the plan with no slip.

The [Forecast](#forecast) bar below the timeline is
where the confidence bands live. The short version:

| | What it is | What to do with it |
|---|---|---|
| The bars on this view | The deterministic CPM schedule — earliest feasible | Plan, sequence, find the critical path |
| **P50** | Half of simulated runs finished by here | Read as a midpoint, never quote it |
| **P80** | 4 in 5 runs finished by here | **The date you commit to** |
| **P95** | 19 in 20 runs finished by here | Contractual and externally-visible deadlines |

So a Finish column reading `3 Mar` next to a P80 of `14 Mar` is not a
contradiction — it is the added time the CPM pass cannot express. See
[Interpreting results](/features/monte-carlo/#interpreting-results) for the
full treatment, including what to do when all three percentiles come back
identical.

:::note[Computed is not the same as committed]
A separate distinction, easy to conflate: a task can carry a PM-set **committed
start** or run purely on **computed** CPM dates, and the app flags the second
case where it matters. That is about *provenance* — who put the date there.
This section is about *probability* — how likely any date is to hold. A
committed date is no more likely to be met than a computed one. The provenance
axis is covered in full:
[Committed vs computed start dates](/features/schedule/dates/#committed-vs-computed-start-dates).
:::

## Float and free float

The engine computes two kinds of slack for every task, and 0.4 put both in
the outline as their own columns:

| Column | Reads | Answers |
|---|---|---|
| **Float** | Total float | How long can this task slip before the **project finish** moves (from 0.5, or a deadline is missed)? |
| **Free** | Free float | How long can it slip before **the task after it** has to move? |

Free float is never larger than total float (from 0.5, unless a missed deadline
makes total float negative; free float is then zero), and the two are equal for a
task with nothing downstream of it. The gap between them is the useful part: a task with
`8d` of total float and `2d` of free float has eight days of room in the plan but
only two before its own successor is pushed, so spending the other six costs
somebody else their start date. See the [scheduler
reference](/features/scheduler/#output-fields) for how each is derived.

On the Table/Grid view's column header and in a task's Float cell, the **?** button beside the label opens a short explanation of the two numbers, with a link back to this section.

Both columns are read-only, right-aligned, and set in tabular figures so a
column of them scans. A task the scheduler has not reached yet shows an em
dash rather than `0d` — no answer yet and no slack left are opposite readings, and
only one of them is a warning. **Negative float** (how far a task is already
behind a deadline it has to meet) ships in 0.5. A task that cannot meet its
[deadline](/features/schedule/dates/), and every task that feeds it, will show a red
value such as `-3d`: three working days behind. A task with no deadline on it or after
it will never show a negative value. In 0.4 and earlier, float stops at zero.

Which of them you see by default follows the project's [methodology
preset](/features/methodology-preset/): both are **on** for Waterfall and
Hybrid projects, where float is the number a planner scans a plan by, and **off**
for Agile projects, whose Schedule tab is not in the nav by default. That is a
default, not a restriction — turn either on or off from **Display ▸ Columns** on
any project and the choice sticks.

Sorting is a Table/Grid affordance rather than a Schedule one: the outline's row
order **is** the work breakdown structure, so it cannot be re-ordered by a column
without destroying the containment it exists to show. To rank tasks by slack, open
the same two columns on the [Table/Grid view](/features/schedule-toolbar/#layout-grid-and-timeline), where they are
sortable. Tasks with no computed float sort last in both directions.

## Forecast

The Monte Carlo forecast gives the P50, P80 and P95 finish dates and the tasks that
move the date most. From 0.5 you will run and read it on the project's **Forecast**
page, opened from **Forecast** in the project header. In 0.4, and in the
[previous layout](/features/interface/#switch-back-to-the-previous-layout), it is a collapsible
**Forecast** bar below the timeline. Until a simulation has run, the Schedule shows
only the CPM dates, which are the earliest the project can finish and not a date to
commit to. See [Forecast](/features/schedule/view/#forecast).

## Why a task is critical

:::note[Ships in 0.5]
This section describes the **Why critical** drawer section, which ships in 0.5. In the current release the task drawer shows a `CP` chip on critical tasks and does not explain what drives them.
:::

Open a critical or near-critical task from the Schedule, and the first section of the drawer's **Details** tab is **Why critical**. It leads with one plain sentence, for example "Can't start until Pour foundation finishes on Mar 14. A delay to any step in this chain moves it." The task name is a link that opens that task in the same drawer.

The header badge (**Critical · 0 wd float** or **Near-critical · 6 wd float**) is a button that jumps to the section. You can share a link to it: the drawer adds `drawerSection=why-critical` to the page address.

**Show technical detail** lists the driving chain, nearest first. Every number carries its unit: float in working days (**wd**) and lag in calendar days (**cal d**). Link types are spelled out (Finish-to-start, Start-to-start, Finish-to-finish, Start-to-finish). Links that do not drive any date are dashed and labeled **Not driving**. Tasks committed to a sprint collapse into one team-owned card that shows only the sprint's name and end date. When the chain is cut at its depth or task limit, the section says so and how many links it shows.

- **Copy as text** copies the whole chain as plain text, wrapped at 60 characters, for a status report. It includes everything the screen shows, plus the near-critical threshold, the unit key and when the schedule was computed.
- **Open network view** (screens 768 px and wider) draws the upstream chain as a diagram you can move through with the arrow keys.
- **Refresh** asks the server again. After a schedule recompute the section refreshes on its own and stays readable, dimmed, while it updates. A Viewer gets no live updates, so for them it refreshes every five minutes while it is open. If the server is busy it shows a countdown and waits for you to try again.

Backlog items, uncommitted tasks, summary tasks and tasks without dependency links have no chain, and the section says why instead.

The section appears only in the Schedule view. It does not appear in My Tasks or the board drawer. The near-critical threshold is set under **Settings → General** at workspace, program and project scope (1 to 260 working days). A program or project inherits the level above until you choose **Override**. Workspace admins set the workspace default; anyone who can edit a program's or project's General settings sets that scope. The section always prints the threshold the server used for that computation, so a settings change shows up after the next schedule recompute.

## What a longer or shorter task would do

:::note[Ships in 0.5]
The **Downstream** section ships in 0.5. The current release answers this question only through the API and the MCP `whatif` tool.
:::

Below **Why critical**, or first in the **Details** tab when the task is not critical, the **Downstream** section will answer the opposite question: if this task ran longer or shorter, what would happen to the project finish? It will show the forecast dates now and with the change, and say whether the critical path changes. Nothing is saved. See [Ask from the Schedule](/features/monte-carlo/#ask-from-the-schedule) for the steps and the limits.

## When dates change

A teammate's edit recalculates the schedule and the bars move for everyone, with no
refresh. The people affected by a moved start are notified. See [Live
recalculation](/features/schedule/view/#live-recalculation), and [why a date is
where it is and why it
moved](/features/schedule/dates/#why-is-this-date-here-and-why-did-it-move).

## If a date looks wrong

From 0.5, start with [**Why these dates**](/features/schedule/dates/#ask-the-schedule-what-sets-a-date) on the task, which will name the predecessor, lag or constraint that sets a date. If the date is still wrong, or the schedule will not recalculate, see [A date looks wrong](/administration/troubleshooting/#a-date-looks-wrong) and [A recalculation failed](/administration/troubleshooting/#a-recalculation-failed-or-the-schedule-is-marked-as-refused), and [How to report a scheduling bug](/overview/known-issues/#how-to-report-a-scheduling-bug).

## In this section

- [Schedule view reference](/features/schedule/view/) — layout, filtering, phone, toolbar, bar types, zoom, drag and resize, PDF export and accessibility.
- [Schedule dates](/features/schedule/dates/) — [why a date is where it is and why it moved](/features/schedule/dates/#why-is-this-date-here-and-why-did-it-move) (from 0.5, the drawer will [answer for one task](/features/schedule/dates/#ask-the-schedule-what-sets-a-date)), why nothing or everything is critical, late start and late finish, committed, computed and actual dates, and scheduling before the project start.
- [Editing the schedule](/features/schedule/editing/) — the task detail drawer, dependency types, creating dependencies, and placing unscheduled tasks on the timeline.
- [Sprint windows on the schedule](/features/schedule/sprint-windows/) — how sprint windows are drawn on the Schedule, and what they tell a PM and a Scrum Master.

## Where this lives in the story

Step 2 ([Schedule the skeleton — CPM, milestones, baseline](/the-story/#2-schedule-the-skeleton--cpm-milestones-baseline)) and Step 6 ([Execute](/the-story/#6-execute--daily-cadence-two-worlds-in-sync)) of the [hybrid PM flow](/the-story/) — Sarah's home; the view that recalculates when the team moves a card on the board.

## If you are…

- **Sarah (PM)** — this is your home. The critical path lights up automatically; a task's actual dates overlay as a dashed bar once you record them; the milestone diamonds are your contractual signal.
- **Alex (Scrum Master)** — you don't open this day to day. When you do, the sprint windows are where your cadence is visible against Sarah's gates — and the one place you can see a gate landing inside one of your sprints.
- **Priya (engineer)** — you don't open this either. The Schedule recalculates from your board moves.
