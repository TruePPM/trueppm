---
title: "Schedule view"
description: "Canvas-rendered Schedule (Gantt-style) with critical path, baselines, milestones, and the unscheduled gutter."
documentedFor: "0.5"
---

This is the home view for a PM planning and tracking a project's timeline. The **Schedule view** is TruePPM's project-timeline surface — what the rest of the industry calls a *Gantt chart*. TruePPM calls it **Schedule** in the product because the view does more than a historical Gantt chart: the **critical path** (the chain of dependent tasks that determines the earliest the project can finish), baselines, milestones, the unscheduled gutter, and a live re-forecast driven by **CPM** — the Critical Path Method, the calculation engine that works out every task's dates from durations and dependencies — off sprint velocity all live in the same canvas.

:::note[A note on "Gantt"]
*Gantt chart* is the well-known industry term and is what most evaluators search for. We use **Schedule** in product copy and route names; the underlying paradigm is still a Gantt. The two words refer to the same thing in this docs site.
:::

:::note[Ships in 0.5]
The task drawer will link a task between the Schedule and the Board. From a
desktop-width drawer, **Show in Schedule** will open the Schedule at that task's row, and
**Show on Board** will open the Board at its card with the drawer open. A link will not
appear for the view you are on, for a view you have hidden, or (for the Board) on a
summary, an epic or a backlog task. Unsaved edits will be kept until you save or discard
them.
:::

## In this section

- [Schedule dates](/features/schedule/dates/) — [why a date is where it is and why it moved](/features/schedule/dates/#why-is-this-date-here-and-why-did-it-move), why nothing or everything is critical, late start and late finish, committed, computed and actual dates, and scheduling before the project start.
- [Editing the schedule](/features/schedule/editing/) — the task detail drawer, dependency types, creating dependencies, and placing unscheduled tasks on the timeline.
- [Sprint windows on the schedule](/features/schedule/sprint-windows/) — how sprint windows are drawn on the Schedule, and what they tell a PM and a Scrum Master.

## Where this lives in the story

Step 2 ([Schedule the skeleton — CPM, milestones, baseline](/the-story/#2-schedule-the-skeleton--cpm-milestones-baseline)) and Step 6 ([Execute](/the-story/#6-execute--daily-cadence-two-worlds-in-sync)) of the [hybrid PM flow](/the-story/) — Sarah's home; the view that auto-re-forecasts when the team moves a card on the board.

## Where to find it in the app

- Route: `/projects/:projectId/schedule`
- Tab: **Schedule** (visible by default for HYBRID and WATERFALL projects per [methodology preset](/features/methodology-preset/))

![The Schedule view of the waterfall Migration Tooling project in Grid layout: the WBS task list with links, durations and dates beside the Gantt chart](../../../../assets/screenshots/schedule.webp)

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
contradiction — it is the risk premium the CPM pass cannot express. See
[Interpreting results](/features/monte-carlo/#interpreting-results) for the
full treatment, including what to do when all three percentiles come back
identical.

:::note[Computed is not the same as committed]
A separate distinction, easy to conflate: a task can carry a PM-set **committed
start** or run purely on **computed** CPM dates, and the app flags the second
case where it matters. That is about *provenance* — who put the date there.
This section is about *probability* — how likely any date is to hold. A
committed date is no more likely to be met than a computed one. The provenance
axis is covered in full below:
[Committed vs computed start dates](/features/schedule/dates/#committed-vs-computed-start-dates).
:::

## Layout

Split-pane: a virtualized task list on the left (ten columns — WBS, Task, Links, Dur, Start, Finish, %, Owner, Float, Free — all but Task hideable and resizable, persisted via `localStorage`), and the canvas timeline on the right. Scroll is synchronized in both directions. The **Links** column names the types of each row's dependencies and opens the picker — see [Task-list columns](/features/schedule-toolbar/#the-links-column).

![The Schedule view in Timeline layout: a compact task list with the full-width Gantt chart, critical path, summary rollups, and the P50/P80/P95 forecast bar](../../../../assets/screenshots/schedule-timeline.webp)

:::tip[Build the plan from the keyboard]
The task list is [Schedule build mode](/features/schedule-build-mode/) — a keyboard-first construction surface, on by default: type a task, `Alt + →` to indent, `Space` to complete, `F2` to edit. It builds the schedule; sprint planning still lives on the [Board](/features/board/).
:::

### Float and free float

The engine computes two kinds of slack for every task, and 0.4 put both in
the outline as their own columns:

| Column | Reads | Answers |
|---|---|---|
| **Float** | Total float | How long can this task slip before the **project finish** moves? |
| **Free** | Free float | How long can it slip before **the task after it** has to move? |

Free float is never larger than total float, and the two are equal for a task with
nothing downstream of it. The gap between them is the useful part: a task with
`8d` of total float and `2d` of free float has eight days of room in the plan but
only two before its own successor is pushed, so spending the other six costs
somebody else their start date. See the [scheduler
reference](/features/scheduler/#output-fields) for how each is derived.

On the Table/Grid view's column header and in a task's Float cell, the **?** button beside the label opens a short explanation of the two numbers, with a link back to this section.

Both columns are read-only, right-aligned, and set in tabular figures so a
column of them scans. A task the scheduler has not reached yet shows an em
dash rather than `0d` — no answer yet and no slack left are opposite readings, and
only one of them is a warning. **Negative float** (how far a task is already
behind a finish or deadline it has to meet) is not computed yet
([#804](https://gitlab.com/trueppm/trueppm/-/issues/804)), so do not wait for a
red, below-zero value to tell you a task is late.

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

### On a narrow desktop window

The outline and the bar track share one row, and the track is what makes the view a
timeline — so on a window too narrow to hold both at their full width, the **outline
gives ground first**. It keeps the columns you sized and clips the rightmost ones;
the bar track holds a 320px floor and stays readable. Nothing you set is changed:
widen the window, or collapse the left rail, and your outline comes back exactly as
it was. Drag the divider if you would rather spend the width the other way.

Worth knowing what that costs in practice, because the numbers are not obvious. At
1280px with the left rail expanded the eight-column outline already asks for more
room than the clamp can give it, so the Owner column has always been the first to
clip there. The two float columns added in 0.4 are the rightmost pair, which puts them
first in line: at 1440px and above the full ten-column set fits, and below that you
will want to hide a column you are not reading, collapse the rail, or drag the
divider. That order is deliberate — float is the pair a planner consults rather
than reads on every row, so it is the right thing to spend first.

### Filter the Schedule

**Filter** will open the same panel as the Grid and the Board, with the same fields: search, owner, status, label, overdue, sprint, epic, critical and blocked. A filter set on one of those views will still be on when you switch to the Schedule. Search finds a task by the words in its name or by its reference, such as `T-10` or `PLAT-T-10`. Press `F` to show or hide the chips and `M` to show only your own work. See [Filtering tasks](/features/filtering/).

The Schedule will dim what does not match instead of hiding it, because a hidden predecessor would leave a date with no explanation:

- No row, arrow or date changes. Bars outside the filter are drawn paler and their names lighter. A critical bar keeps its red outline.
- Tasks that match carry a green mark at the start of the row. A phase that does not match itself says how many of its tasks do, such as **1 of 4 match**, even when it is folded.
- The count beside **Filter** reads **9 / 41**: nine of the 41 rows match.
- If nothing matches, nothing is dimmed and the page says **Nothing to highlight — all rows shown at full contrast**.

Two switches in the panel apply to the Schedule only. **Milestones only** removes every row that is not a milestone or a phase. **Only matching rows** removes the dimmed rows; it is off each time you open the page.

A backlog task has no place on the Schedule, so a **Status: Backlog** filter that follows you here stays as a dashed chip and does nothing.

### On a phone

Below the `md` breakpoint the split-pane canvas gives way to a dedicated
touch-native surface: a vertically-scrolling, WBS-ordered list where each row
carries the task name, its planned dates, `% complete`, and a compact timeline
strip. Every strip is drawn against one shared project window, so the rows read
top-to-bottom as a cascade you can scan for sequence and slack. The critical
path shows as a border cue plus a warning glyph (never colour alone), milestones
render as an amber diamond, and tasks with no dates collect at the top: in 0.4 in an
**Unscheduled** tray, and from 0.5 on two cards, **Can be placed** and **Not linked**. Each
card will open a full-screen list you can act on ([how they differ](/features/schedule/editing/#put-an-unscheduled-task-on-the-timeline)). Tap any row to open its detail sheet; leaf
tasks you can edit get a one-tap complete. The Monte Carlo forecast card stays
pinned at the bottom. Rescheduling and drag-to-plan stay on the desktop canvas.

### Quick-add on a phone

:::note[Ships in 0.5]
The phone quick-add ships in 0.5. In the current release, add items on a phone with the **+ Task** button, which opens the full form.
:::

In 0.5, people who can edit the plan will see a quick-add row above the phone's list. Type a name, optionally a duration (`3`, `3d` or `2w`; blank means one day), and press Enter or tap **Add**. The fields will clear and the cursor will return to the name, ready for the next one. New rows are created at the top level with no start date, so they will collect under **Not linked**. The row will not queue work offline: without a connection it will keep your text and say so.

## Redesigned toolbar and legend

:::note[Ships in 0.5]
This section describes the redesigned Schedule page that ships in 0.5 behind the `shell_v2` preview flag (add `?ff=shell_v2` to the URL). The current release uses the toolbar described in [Schedule toolbar](/features/schedule-toolbar/), with a show/hide **Legend** button and a forecast strip docked under the chart.
:::

In 0.5 the redesigned Schedule page will put a smaller set of controls in its toolbar, and every action of the current toolbar that does not get a control of its own will move into its **More** menu. A few display options are removed rather than moved; they are listed under [Removed from the redesigned page](#removed-from-the-redesigned-page). The redesigned toolbar will hold:

- **Filter**, **Zoom** and **Add task** will always stay in the bar.
- **Today** and **Baseline** will sit in the bar when the window has room, and move into the **More** menu as it narrows. **Baseline** will only appear when the project has an active baseline.
- **Group**, **Columns**, **Expand all**, **Dependency links** (show or hide the arrows) and **Export** will live in the **More** menu. Its button will say how many actions it holds, and a control that moved there for lack of room will be listed under **Moved here: no room at this width**.
- The rest of the current toolbar's actions will be in the **More** menu too, each under the same role as today:
  - **Add**: **Add milestone** and **Add phase**.
  - **Structure**: **Ungroup**, **Undo last change** (the newest structural change you can still undo, the same one `⌘Z` / `Ctrl+Z` undoes) and **Edit selection…** for bulk edit, beside **Group**. Each is disabled, with its name still shown, when there is nothing for it to act on.
  - **Export**: **Share this schedule…** beside the exports.
  - **Baselines**: **Capture baseline** and **Baselines…** (the baseline manager).
  - **Bring work in**: **Import from MS Project…** and **Import from spreadsheet (CSV/Excel)…**.
  - **Project**: **Recently deleted…** and **Switch to Read mode** / **Switch to Author mode**. The redesigned bar has no mode chip, so this row is how you change mode with the preview flag on.

The toolbar will measure itself rather than switch at fixed screen sizes: it gives up room one step at a time until everything fits, so the exact width at which a control moves depends on your project and on whether the side rail is open. Zoom will first shrink to a single **Month ▾**-style button, then the legend will move into the timeline header, and **Add task** will become a `+` button only when nothing else is left to give up. Nothing in the bar is ever cut off. Filter chips give up room before any control does: they fold to **+N more** first.

The toolbar will be a single stop for the `Tab` key. Use the left and right arrow keys, `Home` and `End` to move between its controls, and `Escape` to close the **More** menu. Inside a menu, the up and down arrow keys move between rows, and every row is 44 pixels tall.

### On a phone

Below 768 pixels wide the same toolbar will sit above the phone's schedule list, which draws each task as a row with its own bar track. Active filters take a row of their own above the other controls. The legend will sit between the toolbar and the list. The toolbar's controls act on the list: **Filter** opens as a sheet and dims the rows that do not match, and **Today** scrolls to the first task still running on or after today and puts focus on it. **Zoom** and **Baseline** are not offered on a phone, because the list always spans the whole project and draws no baseline bars. For the same reason the phone's **More** menu leaves out **Group**, **Ungroup**, **Expand all**, **Dependency links** and **Columns**, which act on the desktop item list and chart.

### Legend and the critical path

The legend will always be on screen on the desktop chart. It names up to four marks, each as a swatch drawn the way the chart draws it, plus a word, so that none of them depends on color alone:

| Mark | Looks like |
|---|---|
| Critical | A solid red outline around the bar. The bar's fill still shows its status. |
| Near-critical | A dashed orange outline (amber in dark mode) around the bar: its total float is more than zero and at or under the project's near-critical threshold |
| Baseline | The pale bar behind a task, shown only while baseline bars are on |
| Today | A vertical line |

The near-critical threshold is the one set in project settings (10 working days unless changed). Near-critical outlines will appear once the project's settings have loaded, never from a guessed threshold. A selected bar will get a dotted ring, so you can still tell it apart from a critical one.

The **Float** column will print the same two marks beside the same bands: **▲ 0d** for a critical task and **◆ 2d** for a near-critical one, so the band reads without color. A near-critical bar on the chart will carry a small ◆ at its left end, and a dependency between two critical tasks will be drawn as a solid red arrow, so the critical path reads as one connected line. On a touch screen the **Zoom** buttons will be 44 pixels square; with a mouse they stay compact so the toolbar keeps its room.

The forecast strip under the chart will go away in the redesigned page. The P80 date in the project header will be the one forecast shown at rest.

### Commit marker and P80 tick

In the marker lane under the timescale, the commitment the forecast is measured against will read **Commit** rather than **Target**, beside the **P80** tick. Hover either label for its definition and the date the forecast was computed (for example, "P80 finish: … The finish date 80% of the simulated schedules finish on or before. As of …"); a screen reader reads the same text from a list of the forecast markers. Both definitions come from the server, from the same forecast the project header shows, so the chart never describes a number differently from the server that computed it. The **P50** and **P95** labels at the top of their lines will show the same date as **as of**, taken from the forecast run on the server. The **Commit** marker only appears when the project has a commitment: an active baseline with dates, or else the program's target date.

### When the schedule cannot be computed

If the dependency links form a loop (task A waits on B, B on C, and C on A), no dates can be computed. The interactive editor refuses a link that would close a loop, but an import or an older change can still leave one behind. The redesigned page will then show **Schedule couldn't be computed** above the chart, name the tasks in the loop in order (for example **Design → Build → Test → Design**, with a count when the loop is longer than four tasks), and say how to fix it: remove or reverse one link in the loop. The tasks stay on screen with the last dates the scheduler could compute, so you can find the link to change. The message clears on its own within about 30 seconds of the fix. The banner is only about loops: the check is the API's `GET /api/v1/projects/{id}/schedule/feasibility/`, readable by every project member, which looks for a dependency loop and nothing else, so another problem the scheduler refuses does not raise this message.

### How the redesigned page will open

A project will open on a fixed 560-pixel item list showing ID, task, owner, finish and float, and a 12-week window that starts about two weeks before today, so today sits in the left fifth of the chart. Only the phase that contains today will be expanded; the others stay folded one caret away. A phase shows its first ten children and a **N more** button that reveals the rest. Resizing a column or turning a column on in the Display menu overrides these defaults.

The amber "no committed start" chip will no longer repeat on every row. The item list's footer will say how many tasks there are and how many are blocked, and one **N no committed start** button will filter the list to those tasks (select it again to show everything). The one warning a row still carries is a **Blocked** pill on a blocked task. An empty project will offer **Import plan** and **Add phase** next to **Add item**.

The read-only demo will open the same way with the preview flag on: today's phase expanded and the 12-week window, rather than the whole-project **Fit** it opens on without the flag. Selecting a row will not reshuffle the list; only reaching a task that the ten-child cap is hiding (by search, a link or a keyboard jump) reveals it.

### Removed from the redesigned page

These current-toolbar options will not be part of the redesigned page. This is a
decision, not unfinished work: they will be revisited only if users ask for
them. Turn the preview flag off to use them:

- **Focus mode** (**Focus chain** in the current toolbar).
- The critical-path-only view (**CP only**), which collapses the task list to the
  critical path. The nearest view is **Filter** → **Critical only** with **Only
  matching rows** on. **Critical only** is also the current toolbar's **Critical
  path** bar filter, and a link that carries it will still work.
- Display options for where task names sit on the bar (**name placement**),
  **progress pills** and **sprint bands**.

The redesigned toolbar will keep the page's actions, gathered into one overflow
menu.

### Not in the redesigned Schedule page yet

This is not part of the redesigned page yet, and no release is promised for it:

- Grouping recurring tasks under one row ([#4503](https://gitlab.com/trueppm/trueppm/-/issues/4503)).

## Canvas renderer

TruePPM ships its own canvas Schedule renderer in `packages/web/src/features/schedule/engine/`. It replaced an earlier SVAR React Gantt integration to remove third-party constraints on drag UX, accessibility (ARIA grid overlay), and dark-mode rendering. Three layered canvases (background, bars, interaction) are dirty-rect repainted; row virtualization is mandatory from the first commit. See [ADR-0040](/architecture/decisions/) for the full rationale.

## Bar types

| Bar type | Token | Meaning |
|----------|-------|---------|
| Normal | `barNormal` | Standard task, not on the critical path |
| Critical | `barCritical` (`semantic-critical`) | Task is on the critical path (total float = 0). Drawn as a **dashed** red frame around the bar's state color, so it stays distinct from the solid selection ring without relying on hue |
| Complete | `barComplete` (`semantic-on-track`) | Task marked as 100% complete |
| Summary | `barSummary` 8px tall | WBS parent / summary row |
| Milestone | Diamond | Zero-duration event (`is_milestone=true`), drawn at the instant it sits on: a milestone that follows work sits at the **end** of its day, exactly where its predecessor's bar ends (`milestone_at_day_end=true`); one held by the project start or a start-no-earlier-than date sits at the **start** of its day. When a lag, or a predecessor's recorded finish, puts a milestone after a weekend or holiday, it sits at the **start** of the next working day instead (`milestone_at_day_end=false`) |
| Actual-date overlay | `ghost-fill`/`ghost-border` 6px, dashed | A task's recorded actual start/finish, drawn below the live bar once it has at least one actual date; colored by schedule variance (late/early/in-progress) |

The shaded columns behind the bars are the project's non-working days: the weekly pattern of its working calendar (a four-day week or a Sunday-to-Thursday week shades the days that calendar blocks, not just Saturday and Sunday) plus its holidays and shutdowns. Until the project's calendar has loaded, the chart shades Saturday and Sunday.

:::note[Milestone placement in older releases]
The instant-based milestone placement (#4079, with the weekend and holiday
reading from #4173) is not in `trueppm-scheduler` 0.4.0b4 or earlier. Those
releases schedule a milestone as a one-day task, so each one delays the work
after it by a working day.
:::

:::note[Not the same thing as a baseline overlay]
This dashed bar reads a task's own `actualStart`/`actualFinish` fields — it is
unrelated to a **baseline** comparison. The planned-vs-baseline ghost-bar
overlay on the Gantt is a separate, not-yet-shipped surface: see
[Baselines](/features/baselines/#capturing-and-managing-baselines-via-the-api)
for what capturing a baseline does today and when the overlay itself lands.
:::

Bar labels use `COLOR.text` (`#1A1917` light / palette swap in dark mode). The canvas font is set once at engine init to the Tailwind `font-sans` stack so labels match the task list typography.

### Legend

A floating panel over the bottom-left of the timeline (1024px and wider) names every mark the canvas draws, grouped under **Bars** (task, summary, milestone, critical path, delivery-mode and sprint-window marks), **Lines** (today line and dependency arrows), and **Gestures** (pan, open details, drag-to-link). Every swatch keeps a text label. It will be closed by default from 0.5, so it never covers the bars until you ask for it — a toolbar toggle (**Legend**, next to the Grid/Timeline switch) and the panel's own close control both show and hide it, and stay in sync with each other. Whichever state you leave it in persists across reloads; at a narrower toolbar width the toggle moves into the **Actions** menu rather than disappearing. In the read-only demo, where it is the only way to find the legend, it is the last control to move there.

## Zoom

You can zoom smoothly from hour-level detail all the way out to a multi-year overview — there are no fixed steps to click through. As you zoom, the two-row date header automatically changes the unit it emphasizes (day → week → month → quarter → year) so the timeline always stays readable.

Three ways to zoom:

- **Toolbar stepper** — the **−**, current-level, and **+** controls, plus a **Fit to project** button that frames the whole project in the viewport.
- **Wheel / pinch** — hold **Ctrl/Cmd** and scroll the mouse wheel, or pinch on a trackpad, while pointing at the timeline. The zoom centers on the cursor: the date under your pointer stays put while everything else scales around it.
- **Touch (tablet)** — on the timeline canvas, **pinch with two fingers** to zoom; the point between your fingers stays put as the scale changes.
- **Row height follows the pointer** — schedule rows are 28px with a mouse or trackpad and **44px on a touch device**, so the row and its controls meet the touch-target minimum. The taller row applies to the timeline canvas as well as the outline: a bar is itself a drag target, so it gets the same room. It is keyed on the pointer rather than the window width, so a tablet with a keyboard attached keeps the compact rows and re-flows if you detach it. You can also ask for the taller rows on a mouse: **Display → Outline → Comfortable rows** raises the row height to 44px on any pointer. It raises a floor rather than setting one, so a touch device stays at 44px whether the option is on or off.
- **One hint at a time** — from 0.5 four of the hints under the plan will share one place, so only one of them shows at a time: the result of the last group or ungroup, then the notice that a row became a phase, then the how-to bar, then the [Next strip](/features/project-templates/#the-next-strip). The next one will appear when you dismiss the one above it. Date-change and re-forecast notices will still show alongside.
- **How-to bar** — the teaching band under the plan shows a short how-to while nothing in the outline is selected, and hands the band to the [build-mode hint strip](/features/schedule-build-mode/) as soon as you focus a row. **Display → Outline → How-to bar** turns the how-to half off once you no longer need it, and turns it back on — dismissing it with its own **×** is never a one-way door, which matters because it is the surface that explains the keyboard.
- **Enter creates a new row** — by default, pressing `Enter` in the outline commits the row you are on **and** inserts a new one below it, which is the motion for typing a plan in one pass. When you are editing rows that already exist — renaming one, fixing a typo — that extra blank row is something to delete every time. **Display → Outline → Enter creates a new row** turns the insert off: `Enter` then commits the field and leaves the cursor in the name cell of the row you were on. `Shift`+`Enter` (sibling above) and `⌘`/`Ctrl`+`Enter` (child) still insert either way, because a modifier is an explicit request for a row.
- **Keyboard** — `⌘/Ctrl` + `=` zooms in, `-` zooms out, and `0` fits the project to the viewport.

### Today, P80 and Target markers

An 18px lane under the timescale rows (and under the sprint-window rail, when it is drawn) carries the labels for **Today**, the Monte Carlo **P80** date, and the **Target** (the commitment the forecast is measured against, when the project has one). The P80 label sits to the left of its line and the Target label to the right, so two dates a few days apart open away from each other. If labels would still touch, the one that does not fit shortens to its name (for example "P80" without the date), and as a last resort it drops its label and keeps its tick; hover the tick for the full date. P80 is labeled once, in the lane. The P50 and P95 lines keep their own labels at the top of the chart.

:::note[Ships in 0.5]
The marker lane lands in 0.5. In 0.4 the P80 label is a chip over the first task rows and Today has no label.
:::

### Timescale labels

:::note[Ships in 0.5]
On **0.4** the two header rows at quarter zoom read `Q2 FY26` over `FY26` — the
fiscal year twice, the upper copy cut off mid-word in a cell too narrow for it.
The step-down described here lands in 0.5.
:::

The date header is two rows, and each row carries **one label per cell** with no
wrapping. Because a canvas label cannot reflow, the header instead **steps down**
to a shorter form as cells narrow, and shows nothing at all rather than a cut-off
stub — the cell's own rule still marks the boundary:

| Unit | Wide | Narrow | Too narrow |
|---|---|---|---|
| Quarter | `FY26 · Q4` (≥ 80px) | `Q4` (≥ 28px) | blank |
| Month | `Sep` (≥ 30px) | `S` (≥ 14px) | blank |

The fiscal year rides **inside** the quarter cell rather than occupying a row of
its own, which is what frees the lower row for months. So across the whole
quarter range the header reads `FY26 · Q3` over `Jul` — each fact stated once.
In [calendar-quarter mode](/features/schedule/dates/) the same shape reads
`2026 · Q3`, because "FY" would be a claim about a fiscal year that is not in
use.

## Interaction

- **Drag-to-reschedule** with a 4-pixel hover threshold and FSM (`IDLE → HOVER_WAIT → DRAG_STARTED → DRAGGING → DROP/CANCELLED`). In 0.4 a bar can be dragged at any window width.

  :::note[Ships in 0.5]
  Dragging a bar to move or resize it will need a window at least 1024 px wide. On a narrower one the bar will stay put, clicking it will still select it, and you will still be able to open the task or reschedule it from the keyboard.
  :::
- **Drag-to-pan** — hold **Space** and drag, or drag with the **middle mouse button**, to pan the timeline in any direction. The cursor shows a grab/grabbing hand while you pan, and task-bar dragging is paused so a pan never moves a task by accident. The hint is documented in the schedule legend. On a **tablet**, drag a single finger on empty canvas to pan both axes — a finger that lands on a task bar drags the bar.

  :::note[Ships in 0.5]
  A finger that lands on a task bar will drag the bar on a screen 1024 px or wider and pan on a narrower one, and a tap on the bar will still select it.
  :::
- **Snap-to-day** is applied inside the renderer before emitting `drag-task-move`; hold Shift to suspend snap
- **Pointer events** throughout (no mouse/touch branching); pinch-to-zoom via two simultaneous active pointers
- **Keyboard reschedule** as a WCAG 2.1.1 alternative (left/right arrows nudge dates; Enter confirms; Esc cancels) — see issue #34

  :::note[Ships in 0.5]
  Pressing `D` during a keyboard reschedule will let you type an exact date, and confirming it will save that date. If the schedule holds the task later than the date you ask for, for example behind a predecessor, the bar will show the held date and a message will give the start-no-earlier-than date that was saved. **Escape** or **Cancel** in the date box will return you to the reschedule without saving.
  :::

### The confirmation popover names what moves with the task

Releasing a drag or a resize opens a **Confirm / Cancel** popover. Under the task's own change (the old and new start, or the old and new duration) it carries one line from the same live calculation that drew the preview: how many downstream tasks move, and whether the project finish moves with them, for example "3 downstream tasks move; finish 2d later" or "No downstream tasks move; finish unchanged". The finish clause compares the project's latest finish before and after, so a task that is not on the longest chain reads "finish unchanged" even when its successors shift. This is the in-browser preview; the schedule the server then computes is the one that is saved.

The preview applies the server's rules to the tasks it moves. It is a fast estimate drawn in the browser, and the schedule the server computes when you confirm is the one that is saved. The two agree in these cases:

- A task that has already started, dropped before the data date, is drawn from the date you dropped it on. Its remaining work still starts no earlier than the data date ([#5458](https://gitlab.com/trueppm/trueppm/-/issues/5458)).
- Resizing a task whose finish is set by a Finish-to-Finish or Start-to-Finish link keeps that finish and moves the start, so nothing linked to its finish moves ([#5459](https://gitlab.com/trueppm/trueppm/-/issues/5459)). That holds while the start has room to move. It does not go earlier than the task's other predecessors, its start-no-earlier-than date, a recorded start or the project start allow (a task with a Start-to-Finish link into it is not held at the project start); from there the start stays and the finish moves, with the tasks after it. A successor linked to the task's start moves with the start.
- No task the preview moves as a consequence of your edit starts its remaining work before the data date ([#5463](https://gitlab.com/trueppm/trueppm/-/issues/5463)). A data date on or before the project start holds nothing, as on the server.
- A lag out of a milestone held by its start-no-earlier-than date or by the data date counts from the close of the last working day before that date, as the server counts it: a +1 day lag out of a milestone held on a Monday starts its successor that Monday ([#5461](https://gitlab.com/trueppm/trueppm/-/issues/5461)). A milestone held on the project start counts its lags from the milestone itself.
- A task in a sprint that has no start-no-earlier-than date of its own is not pulled in to before its sprint starts ([#5460](https://gitlab.com/trueppm/trueppm/-/issues/5460)). Dropping the task yourself is different: the date you drop it on becomes its own start-no-earlier-than date and replaces the sprint's.
- A task that also waits for a task in another project of the program is held behind it, once that link is accepted ([#5462](https://gitlab.com/trueppm/trueppm/-/issues/5462)). The preview reads the other project's task at its last saved dates, which it reloads after every recalculation of the program, and does not move it. While your own project is a draft, neither the preview nor the server applies links from other projects.

One hold is not in the preview: the project start. A task the preview pulls in to before the project start is held there by the server, unless a Start-to-Finish link places it.

Two readings are approximate. A milestone that sits on the first working day after a weekend or a holiday can count its lags from any midnight of that break, depending on its own predecessors. For a milestone your edit does not move, the preview works that midnight out from the saved dates of the tasks after it. When those dates do not settle it, a task after such a milestone can be drawn a day or two earlier or later than the server then places it.

A task in another project is the second. If your edit would move that task (your project feeds it, and it feeds your project back), or if it has already started and is linked by its start, or if the other project is still a draft (the server does not wait for a draft), the preview can keep your task where it is while the server pulls it in. It never draws your task later than its saved dates because of another project. If that task started or finished on a day off, the preview can also hold your task a day or two less than the server does.

:::note[Ships in 0.5]
The cascade line lands in 0.5. In 0.4 the popover states only the dragged task's own change.
:::

### Dropping a task earlier than its predecessors allow

The date you drop a task on is saved as its **start-no-earlier-than** date, not as a fixed start. The server still waits for the task's predecessors, so a task dropped earlier than they allow stays where the network puts it, and nothing downstream moves. The drag preview shows the same result: the preview bar stops at the earliest start its predecessors allow, although the drag shadow still follows the pointer further left. After you release, the pending bar and the confirmation popover show that held start (for a milestone too), and confirming saves the date you dropped on, so the task can move earlier toward it later if its predecessors do. A task that already sits at the earliest start it can take does not move when you drop it earlier: no confirmation opens, nothing is saved, and a notice says it cannot start before its current date. When a task in another project holds a dropped task, wholly or in part, the confirmation names the start-no-earlier-than date that will be saved and says that the schedule is recalculated after you save and may keep the task where the preview shows it. It opens even when the dates do not change on screen, and after you save, a notice repeats the saved date. If you release before the preview has caught up with the pointer (a very fast release), the confirmation shows the date you dropped on instead of the held start; confirming saves the same date either way, and the server still decides where the task lands. A completed task is the exception: its predecessors no longer hold it. A completed task with recorded actual dates is pinned and does not move, and one with no actual dates moves to the date you drop it on, but not past the project's data date.

### Resizing a task, and why the bar sometimes doesn't move

Dragging a task bar's **right edge** changes its **duration**, and duration is counted in **working days** taken from the project's [working calendar](/features/calendars/) — not in calendar days. A task's finish date always lands on a working day, because a day the calendar excludes is not a day the task can occupy.

That has one consequence worth knowing, because it looks like a glitch the first time you meet it: **dragging the edge onto a non-working day does not make the task longer.** On a Monday–Friday calendar, a task finishing on a Friday and dragged one or two columns to the right lands on Saturday or Sunday — neither of which adds a working day, so the duration is unchanged and the bar stays where it was. TruePPM tells you so rather than leaving you to guess, with a note naming the day you dropped on and the task's actual finish.

To genuinely add a day, drag to the **next working day** — past a Friday finish on a Monday–Friday calendar, that's the following Monday. The same rule follows whatever calendar the project actually uses: on a six-day work week, Saturday *is* a working day and dragging onto it extends the task by one day.

Holidays and shutdowns count the same way. A holiday inside the span you drag over is not a working day, so it adds nothing: drop the edge on the day you want the task to end and it ends there. Dropping the edge **on** a holiday ends the task on the working day before it. The live preview, the confirmation popover and the saved duration all use the project's own calendar, including any layered holiday calendars, so they agree.

**Resizing a task that is already under way** works on the work still ahead of it. The duration stays the task's whole estimate, and the edge moves it by the working days you dragged: a 10-day task that is 40% done, finishing on a Thursday and dragged to the following Monday, goes from 10 days to 12, the confirmation popover says so, and the task ends on that Monday. Because the done share is a percentage of the duration, rounded down to whole days, the finish lands exactly on the edge only while the number of days that count as done does not change with the new duration. When it does change, even on a one-day drag, the re-forecast finish can land a day off the edge you dropped: after it when you shorten the task, before it when you extend it. The live preview shows the edge you dropped; the bar settles at the re-forecast finish once the schedule recalculates.

:::note[Ships in 0.5]
Resizing a task under way by the dragged distance lands in 0.5 ([#4896](https://gitlab.com/trueppm/trueppm/-/issues/4896)). In 0.4 the popover and the saved duration can disagree for a task that has progress, and the saved duration ends the task before the edge you dropped.
:::

:::note[Ships in 0.5]
Holiday-aware resizing lands in 0.5 ([#4170](https://gitlab.com/trueppm/trueppm/-/issues/4170)). In 0.4 the count on the canvas and the saved duration use only the calendar's weekly pattern, so a holiday inside the dragged span is counted as a working day and the task ends one working day past where you dropped it once the schedule re-forecasts.
:::

## Live re-forecast

When a teammate edits a dependency or reschedules a task, the recalculation propagates to everyone over WebSocket — the Gantt bars slide into their new positions in real time as CPM finishes, with no manual refresh. See [Real-time collaboration](/features/real-time/) for the underlying broadcast model.

When a confirmed reschedule moves a task's planned start, the people it affects also get a targeted inbox notification — not just a silent bar shift. The task's **assignee** is told their committed date moved (with the old and new dates, deep-linked to the task), and if the task is in an **active sprint**, the rest of the sprint team is notified that a sprint task was rescheduled. You are never notified about your own edit.

## Forecast

Below the timeline, a collapsible **Forecast** bar surfaces the Monte Carlo result inline. Collapsed, it shows a one-line summary (P50 · P80 · P95 · the top driver). Expanded, it has two columns:

- **Finish-date forecast** — the simulated finish-date histogram with the P50–P80 band and the P50/P80/P95 commit dates.
- **What's holding the date** — a sensitivity ranking of the tasks whose duration moves the project finish most, shown as labeled percent bars (critical-path tasks in red). This is a real duration-sensitivity tornado from the simulation, not a guess based on estimate spread — a high-variance task with plenty of float ranks low, while a task on the binding path ranks high. See the [scheduler reference](/features/scheduler/#sensitivity-whats-holding-the-date) for the underlying metric.

Run a simulation from the Monte Carlo row to populate it; the expand/collapse choice is remembered per user.

Until you do, the view shows only the deterministic CPM dates — see
[How to read these dates](#how-to-read-these-dates) for why that is the
earliest the project can finish, not a date to commit to.

## Export to PDF

To export the schedule as a PDF, open the Schedule toolbar's **Actions** menu — the same menu that holds **Export to MS Project (.xml)** — and choose **Export schedule as PDF**. The result is a landscape Gantt of the entire project timeline: a boardroom-clean artifact for a deck, a client, or a stakeholder with no portal access. A short schedule prints on one sheet; a longer one bands across several (see below).

In the export dialog you pick a **Destination**: **Download** saves the PDF file, or **Print** sends the *same* rendered pages straight to your browser/OS print dialog — no need to download the file first, open it, and print from there. Both produce byte-identical output, so a printout matches the file exactly. Because we can't tell whether you completed or canceled the system print dialog, the dialog confirms only that it *opened*; if it doesn't appear, an **Open printable PDF** link on the confirmation opens the same document so you can print it manually.

The PDF is **not a screenshot**. It is a light-themed static re-projection of the live (dark) canvas — redrawn for paper — so the lines stay crisp and the colors read on a printed page. It carries:

- **The full project timeline** — task bars, milestone diamonds, and dependency arrows. Hard (mandatory) links draw as solid critical-colored connectors above soft (discretionary) links, and parallel arrows stagger into separate channels so a dense dependency web stays readable.
- **A KPI strip** — the schedule window, the critical path, the P80 forecast, overall progress, and the milestone count.
- **Task labels** (from 0.5) — each activity row shows its [labels](/features/labels/) as colored pills next to the task name, using the same palette as the board and the task drawer. A row shows up to two pills plus a `+N` chip for the rest; the label name is always printed, so color is never the only signal.
- **A "Critical path chain" box** — the activities that drive the finish date, listed in order, so a reader sees *what* is holding the date without reading every bar.
- **A footer** — a content-fingerprint checksum (two identical schedules export the same stamp, so you can tell at a glance whether a printout is current) and a Community-edition watermark line.

**Wide and edge-case schedules.** A timeline too wide to stay legible on one sheet **bands across multiple sheets at week boundaries** — every sheet repeats the activity (label) column so the rows line up when you lay the sheets side by side, and each carries a **"Sheet n of N"** caption. Long activity names ellipsize rather than wrap (the full name stays intact behind the ellipsis), while the mono WBS code is never clipped. An **empty schedule** still prints a dated cover — masthead and KPI strip with `—`/`0` cells and a "No activities to plot" panel — rather than a blank page.

The document is rasterized **entirely in your browser** (html-to-image + jsPDF) — nothing is uploaded, and the export is private to the person who runs it. The action is **desktop-only**: it is hidden below the 768px breakpoint, mirroring the [board PDF export](/features/board/#export-to-pdf). An options dialog (paper-size picker, page setup) and a keyboard shortcut are coming next.

## Accessibility

The canvas is `aria-hidden="true"`; a transparent DOM overlay (`ScheduleAriaOverlay`) provides the WCAG 2.1 grid structure (`role="grid"` → `role="row"` → `role="gridcell"`). Roving tabindex; `engine.scrollToDate()` is called before `.focus()` so virtualized rows scroll into view before keyboard focus lands. In the grid, `↑`/`↓` move between tasks and `Home`/`End` jump to the first and last task (each row is a single cell, so there is no horizontal cell navigation); `r` on a reschedulable task starts the keyboard reschedule described above (`←`/`→` nudge, `Enter` confirms, `Esc` cancels), and `Space` selects a task without rescheduling.

**What `Enter` does on a bar depends on whether you can author the row**, and it matches the outline sitting beside it (ADR-0909):

| Keys | On a row you can edit, in build mode | Otherwise |
|---|---|---|
| `Enter` | Add a task below this one | Open the task drawer |
| `Shift`+`Enter` | Add a task above this one | Start a keyboard reschedule |
| `⌘`/`Ctrl`+`Enter` | Add a task underneath this one | — |
| `Alt`+`Enter` | Open the task drawer | Open the task drawer |
| `r` | Start a keyboard reschedule | Start a keyboard reschedule |

Two things follow that are worth knowing. `Alt`+`Enter` opens the drawer in **both** cases and on the outline row too, so it is the one binding you can always reach for. And `r` is always the reschedule key — `Shift`+`Enter` is a second way to reach it only when the Enter family is not being used to add rows. The overlay announces whichever map is live, so a screen-reader user is never told about a shortcut that does nothing.

If you are a viewer, or you are not in build mode, none of this changes: `Enter` opens the drawer exactly as it always has. Every task the pointer can drag is reachable this way: the keyboard refuses only summary tasks and tasks pinned by recorded actuals, and it announces which of the two it hit rather than ignoring the keypress.

## Schedule deep-link

The [Advancing-to-Milestone card](/features/sprints/) on the Sprints view links into this Schedule view scrolled to a specific milestone task via the URL hash (`#task-<uuid>`). That's how the Sprints workspace bridges back to the Schedule without forcing the user to find the milestone manually.

From 0.5, a linked row will also be revealed when it sits in a folded phase or past a
phase's first ten children, and the timeline will open on that task's dates.

## On the hosted interactive demo

:::note[Ships in 0.5]
Everything in this section ships in 0.5, on the **hosted read-only demo**
(`try.trueppm.com`). Today that demo lands in Author mode, with the legend open,
the unscheduled tray expanded, and five bands of chrome above the chart. Your own install is not
affected either way — none of this applies to a deployment that is not running
in demo mode.
:::

A deployment running as a [read-only interactive demo](/administration/security/#interactive-demo-mode)
opens the Schedule differently, because a first-time visitor is not a planner
mid-session:

- **No demo bar.** A marker in the top bar discloses the demo and opens a short
  explainer, so the toolbar stays directly under the project header. See
  [the hosted read-only demo](/getting-started/try-it/#how-the-demo-says-it-is-read-only).
  The sample-project strip, how-to bar and suggestions strip are not shown. In
  the [new interface](/features/interface/) the docked forecast bar is not shown
  either, and the project header carries the P80 finish.
- **Read mode, every time.** The demo opens in **Read** even if someone on that
  browser previously chose Author — the demo login is shared, so a stored
  preference is the last visitor's choice, not yours. Switch to Author from the
  toolbar's mode control or with `⌥A`; the choice lasts for the page
  and is never written down.
- **The whole plan in view.** The opening framing is **Fit** rather than
  today-at-25%, the unscheduled strip is a single line with its
  counts, and phases that are already 100% complete open collapsed.
- **Nothing is saved.** Every write is refused server-side; a drag shows you what
  would happen and says so.

## Related ADRs

- [ADR-0030](/architecture/decisions/) — Schedule rename (Gantt → Schedule), tab order
- [ADR-0040](/architecture/decisions/) — Wave/3 Schedule: bar render, task drawer, unscheduled gutter, canvas rationale
- [ADR-0027](/architecture/decisions/) — Incremental CPM recompute (subgraph delta strategy)
- [ADR-0752](/architecture/decisions/) — Task span (`scheduled_start`) vs. the remaining-work window (`early_start`); the bar/Duration-chip treatment above
- [ADR-1197](/architecture/decisions/) — Read-only interactive demo as a deployment mode, not a role — what the demo landing above is gated on
- [ADR-0803](/architecture/decisions/) — Sprint window bands on the schedule canvas — row attribution, the shared delivery-mode vocabulary, why it is not a second view, and (amended by #3012) why the window's name moved from the band onto the time axis

## If you are…

- **Sarah (PM)** — this is your home. The critical path lights up automatically; a task's actual dates overlay as a dashed bar once you record them; the milestone diamonds are your contractual signal.
- **Alex (Scrum Master)** — you don't open this day to day. When you do, the sprint windows are where your cadence is visible against Sarah's gates — and the one place you can see a gate landing inside one of your sprints.
- **Priya (engineer)** — you don't open this either. The Schedule auto-re-forecasts off your board moves.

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

## If a date looks wrong

Start with **why this date** on the task, which names the predecessor, lag or constraint that set it. If the date is still wrong, or the schedule will not recalculate, see [A date looks wrong](/administration/troubleshooting/#a-date-looks-wrong) and [A recalculation failed](/administration/troubleshooting/#a-recalculation-failed-or-the-schedule-is-marked-as-refused), and [How to report a scheduling bug](/overview/known-issues/#how-to-report-a-scheduling-bug).
