---
title: Program schedule — the cross-project critical path
description: One read-only timeline across a program's projects, with the program-true critical path highlighted across project lanes and cross-project dependencies drawn between them.
documentedFor: "0.5"
---

:::note[Added in 0.3]
The program schedule view was added in 0.3 (the agile team release), available since the `0.3.0-alpha.1` pre-release (Jun 28, 2026).
:::

This is for a program manager coordinating several related projects who needs to see how they fit together in time. The **Schedule** tab on a [program](/features/programs/) shows every member project on one timeline and draws the **program-true critical path** — the **critical path** is the longest chain of dependent work in a schedule, the sequence of tasks that determines the earliest possible finish date; here it's calculated across the whole program, even where the chain crosses from one project into another. It answers the question a single-project schedule can't: *which handoff between projects is actually driving the program's finish date?*

This is a **read-only** view. It is the place to see and explain the cross-project schedule; you still edit tasks, dates, and dependencies on each project's own [schedule](/features/schedule/).

## Opening it

Open a program and choose the **Plan** tab in its header. Any program member can view it — including on a closed program, so the cross-project schedule stays available for a retrospective. Tasks in member projects you don't have access to appear as [limited-view bars](#limited-view-tasks) rather than being hidden, so the chain is never broken by a `blocked by [redacted]` gap.

:::note[Ships in 0.5]
The program header ships in 0.5. In the current release, choose **Schedule** in the program's left rail, between **Projects** and **Resources**.
:::

![The read-only program schedule: the cross-project critical path across three project lanes with cross-project links dashed](../../../assets/screenshots/program-schedule.webp)

The view is computed on demand from the current state of every member project, so it always reflects the latest dates — there is nothing to "rebuild."

## Project lanes

Each member project is a lane: a summary row carrying the project name, with that project's tasks grouped beneath it. Lanes are ordered by start date, so the program reads left-to-right and top-to-bottom the way the work actually flows.

## The cross-project critical path

The critical path is computed across the **merged** program graph, not stitched together from per-project paths. An upstream task that gates another project's milestone is therefore shown as **critical** — drawn with the same red bar fill as on a single-project schedule — and its float is measured against the whole program. Any red bar that slips can slip the program.

:::note[Ships in 0.5]
When a project leaves the program, or its last accepted cross-project dependency is removed, the float and critical path on every remaining project's own schedule will be recalculated. In 0.4 the other projects keep their old values until someone edits one of them.
:::

### Each project keeps its own start and data date

:::note[Ships in 0.5]
In the current release the merged program graph floors every task at the earliest member project's start date and applies no data date. A task in a later-starting project with nothing driving it is drawn at that earliest start, unstarted work can sit before the data date, and once a program has an accepted cross-project dependency those dates are written back to every member project ([#5178](https://gitlab.com/trueppm/trueppm/-/issues/5178)).
:::

Merging the graph does not move a project's own floors. Each member project's tasks are scheduled no earlier than that project's start date, and its unstarted and remaining in-progress work no earlier than its own data date (its **status date**, or today when none is set), exactly as on its own schedule. Completed work keeps its recorded dates. Accepting a cross-project dependency therefore moves only the work that dependency drives.

Three cases still differ from the project's own schedule. A zero-duration milestone held only by its project's start date, in a project that starts later than another member, can put a successor linked to it with a positive lag one day earlier. A task marked complete with no recorded actual dates, whose duration runs past its project's data date, is not laid back to finish on the data date as it is on the project's own schedule. And a task marked complete with only a recorded actual start, whose duration runs past that data date, keeps its start but is not capped to finish on the data date as it is on the project's own schedule. All three are tracked in [#5204](https://gitlab.com/trueppm/trueppm/-/issues/5204).

## Cross-project dependencies

A dependency between two different projects is drawn as a **dashed line**, distinct from the solid lines used for dependencies within a single project. The dashed style makes every cross-project handoff easy to pick out — these are the seams where one team's delay becomes another team's problem. Only **accepted** cross-project dependencies are drawn; a proposed link that the downstream team has not yet accepted is not yet a real constraint and does not appear.

A small legend above the timeline names each treatment — critical path, cross-project link, within-project link, milestone — so the view is readable on first sight.

## Limited-view tasks

When a cross-project dependency reaches into a project you cannot open, the counterpart task still appears — positioned by its program-true dates — but as a muted, hatched **limited-view** bar. Hovering it shows only its title, the project it belongs to, its dates, and whether it sits on the critical path. Its description, assignee, status, and estimate are never shown. This keeps the cross-project chain honest without leaking the contents of a project you are not a member of.

## Live updates

The view updates as the member projects change. When a teammate reschedules a task, edits a dependency, or a project's schedule recomputes, the program timeline refetches and redraws — no reload needed.

A refresh can recompute the critical path across every member project, so the server limits how often one account can request it (see `TRUEPPM_THROTTLE_PROGRAM_SCHEDULE_RATE` in [Optional and advanced settings](/administration/configuration/advanced/)). Each schedule change causes about two or three refreshes, so with the default limit you would need roughly 20 to 30 changes a minute across the program to reach it. From 0.5, a task edit will usually cause one refresh, when its recalculation ends, so the limit will be about 60 edits a minute. It will usually cause two, and the limit will be about 30, in a program with an accepted link between projects, where the project's own recalculation hands over to one for the whole program. Everyone viewing the same program will also share one computation until something in the program changes. Comments and reactions do not count. The limit applies to your account, so several open tabs share it. If a refresh is limited, the view keeps showing the last schedule it loaded, says that live updates are paused, and offers **Refresh**. It also refreshes by itself once the limit window has passed, within a minute.

## On a phone

:::note[Ships in 0.5]
The phone list below ships in 0.5. In the current release the program schedule on a phone shows only a "Best viewed on a larger screen" notice.
:::

On a phone-width screen the timeline is replaced by a list grouped by project. Each project shows its own **P80 finish** (the Monte Carlo forecast date with an 80% chance of being met), and beneath it the tasks on the program-true critical path and any task at either end of a cross-project link, ordered by start date, each with its dates. A summary at the top gives the program's P80 finish. Tap a task to open it on its own project's schedule; the browser's Back button returns you to the program. Tasks in projects you cannot access are listed but not tappable. Open the schedule on a tablet or desktop for the full timeline.

## Opening a task

:::note[Ships in 0.5]
Opening a task from the program timeline ships in 0.5, with the mouse and with the keyboard. In the current release, double-clicking a bar on the program timeline does nothing; open the task from its own project's schedule instead.
:::

On the timeline itself, double-click a bar to open that task on its project's schedule, with the task's details open. Double-click a project lane to open that project's schedule. A project you cannot access does not open, from its lane or from a task in it.

From the keyboard, press Tab until focus reaches the timeline, then:

| Key | What it will do |
|---|---|
| Up and Down arrows | Move between bars |
| Home and End | Go to the first or last bar |
| Enter | Open the bar, as a double-click does |
| Space | Select the bar without opening it |

The browser's Back button returns to the program schedule at the zoom level and scroll position you left, with the same bar selected. If you opened the task from the keyboard, focus returns to its bar. Reloading the page starts again with the whole program in view. The phone list returns to the top.

## Zoom and fit

Use the zoom stepper to move between day, week, month, and quarter scales, or **Fit** to frame the whole program at once. The view opens framed to the full program span.

## When a cross-project slip threatens a sprint

Because an accepted cross-project dependency now recomputes across the boundary on every member project — not just in this view — an upstream slip can push a downstream task in an **active sprint** past its sprint boundary, measured in working time: a milestone shown at the start of the Monday after a sprint that ends on Friday sits at the end of that Friday, so it has not crossed the boundary. When a task does cross it, the program records a **cross-project slip conflict** for the downstream team. The schedule stays honest: the firewall never moves the sprint, its membership, or its commitment math — it only surfaces the conflict so the team can decide how to handle it (move the task out, extend the sprint, or accept the risk) and acknowledge it. Only the threatened team's Scrum Master / Product Owner (or an Admin) can acknowledge. See the [API reference](/api/reference/tasks/#cross-project-slip-conflicts).

:::note[Ships in 0.5]
The slip badge and the acknowledge panel ship in 0.5. In the current release, conflicts are read and acknowledged through the API.
:::

While a conflict is open, a **cross-project slip** badge will show in three places: the header of the running sprint on the **Sprints** page, the same sprint on the **Board**, and the program schedule, which counts the conflicts in the projects you belong to. Select it to see each threatened task, the new finish date against the sprint's end, and the upstream task that pushed it.

**Acknowledge** records that the team has seen the slip. It moves no task, date or sprint, and the entry leaves the list. If the task later slips further, the badge will return and say so. Members who cannot acknowledge will see the same list without the button.

## Proposed links

:::note[Ships in 0.5]
Reviewing proposed links from the program schedule ships in 0.5. In the current release, accept or decline them on the affected project's schedule.
:::

A cross-project link that is [waiting for acceptance](/features/schedule/editing/#creating-a-dependency) does not move any date. The program schedule will draw it as a **dotted** line if you can open the project at either end, so whoever proposed the link will see it too, even without access to the downstream project. It will show a review banner for each downstream project you can open that has one waiting. **Review** opens the same accept and decline panel as that project's schedule, with the same permission: Resource Manager or higher on the downstream project.

## Export or print

:::note[Ships in 0.5]
TruePPM 0.4 has no export on the program schedule.
:::

Choose **Export / Print** in the header, or press <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>E</kbd>. The dialog will offer the same [Layout A and Layout B](/features/schedule/view/#export-to-pdf), paper sizes and **Download** or **Print** destinations as a project export. The sheet will show project lanes, dependencies including cross-project ones, the program critical path and milestones.

Unlike a project export, the program export starts with **Non-critical tasks** on. The program schedule carries no data date, so the sheet will mark today and print when it was generated.

The export is built from the schedule already on screen, so it shows you nothing the page does not. A [limited-view task](#limited-view-tasks) prints its title, dates and dependencies, and is marked critical when it is on the program critical path (the `CP` chip, the red frame and a row in the critical-path register). Its float, progress, status and owner are never printed. The program sheet will not print progress, owners, a forecast or overdue marks, because the program schedule does not carry them. It is not offered on a phone.
