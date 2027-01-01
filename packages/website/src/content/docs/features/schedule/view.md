---
title: "Schedule view reference"
description: "Layout, filtering, phone view, toolbar, bar types, zoom, drag and resize, PDF export and accessibility on the Schedule view."
documentedFor: "0.5"
---

This page describes the controls on the [Schedule view](/features/schedule/). For
what the dates mean and which one to promise, read [that
page](/features/schedule/#how-to-read-these-dates) first.

:::note[Ships in 0.5]
The task drawer will link a task between the Schedule and the Board. From a
desktop-width drawer, **Show in Schedule** will open the Schedule at that task's row, and
**Show on Board** will open the Board at its card with the drawer open. A link will not
appear for the view you are on, for a view you have hidden, or (for the Board) on a
summary, an epic or a backlog task. Unsaved edits will be kept until you save or discard
them.
:::

## Where to find it in the app

- Route: `/projects/:projectId/schedule`
- Tab: **Schedule** (visible by default for HYBRID and WATERFALL projects per [methodology preset](/features/methodology-preset/))

![The Schedule view of the waterfall Migration Tooling project in Grid layout: the WBS task list with links, durations and dates beside the Gantt chart](../../../../assets/screenshots/schedule.webp)

## Layout

Split-pane: a virtualized task list on the left (ten columns — WBS, Task, Links, Dur, Start, Finish, %, Owner, Float, Free — all but Task hideable and resizable, persisted via `localStorage`), and the canvas timeline on the right. Scroll is synchronized in both directions. The **Links** column names the types of each row's dependencies and opens the picker — see [Task-list columns](/features/schedule-toolbar/#the-links-column).

![The Schedule view in Timeline layout: a compact task list with the full-width Gantt chart, critical path, summary rollups, and the P50/P80/P95 forecast bar](../../../../assets/screenshots/schedule-timeline.webp)

*The Schedule in 0.4 and the previous layout.*

:::tip[Build the plan from the keyboard]
The task list is [Schedule build mode](/features/schedule-build-mode/) — a keyboard-first construction surface, on by default: type a task, `Alt + →` to indent, `Space` to complete, `F2` to edit. It builds the schedule; sprint planning still lives on the [Board](/features/board/).
:::

### Recurring tasks take one row

:::note[Ships in 0.5]
In 0.4 every generated occurrence is its own row in the outline.
:::

A [recurring task](/features/recurring-tasks/) will take one row in the outline, with
the number of occurrences generated so far beside its name (**×12**). Select the
number to list the occurrences and select it again to fold them away. Occurrences are
not part of the WBS, so they will be listed at the end of the outline; if that is not
right below the recurring task, the list scrolls to them.

Folding only changes what the outline shows. No task is renumbered, and the item
count, the export and the phone list still include every occurrence. Searching for an
occurrence, following a link to one or stepping to it with `F7` will bring it into
view, and the **no committed start** filter will list occurrences one by one. An
occurrence you have moved under a phase stays there as a row of its own.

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
pinned at the bottom. Rescheduling and drag-to-plan stay on the desktop canvas. From 0.5,
you will also be able to [place every unscheduled task by dependencies](/features/schedule-placement/#on-a-phone)
from one button under the two cards.

Also from 0.5, the read-only demo will start with those cards behind a single **Unscheduled** line that shows how many tasks have no date. Tap it to show the cards; the choice is not saved.

### Your own tasks on a phone

:::note[Ships in 0.5]
The **My tasks** toggle and the quick-edit sheet ship in 0.5. In the current release the
phone list shows every task, and a tap opens the full task drawer.

In **Read** mode the phone list will offer no edits: tapping a row will open the full task drawer
instead of the quick-edit sheet, and the one-tap complete control will be hidden. Outside Read
mode, both will follow your permission on each task, even if you cannot author the plan.
:::

In 0.5, **My tasks** at the top of the phone's list will narrow it to tasks assigned to you, keeping the phases above them so you can see where each one sits. If the project's roster cannot be loaded, the list will keep every task and say so.

For Team Members, tapping a task they can edit will open a short sheet with its status, progress and duration. Each change will save on its own. **Open full details** will lead to the full drawer. A phase, a milestone or a task you cannot edit will open the drawer directly, as it will for Schedulers and above.

### Quick-add on a phone

:::note[Ships in 0.5]
The phone quick-add ships in 0.5. In the current release, add items on a phone with the **+ Task** button, which opens the full form.
:::

In 0.5, people who can edit the plan will see a quick-add row above the phone's list. Type a name, optionally a duration (`3`, `3d` or `2w`; blank means one day), and press Enter or tap **Add**. The fields will clear and the cursor will return to the name, ready for the next one. New rows are created at the top level with no start date, so they will collect under **Not linked**. The row will not queue work offline: without a connection it will keep your text and say so.

## Redesigned toolbar and legend

:::note[Ships in 0.5]
This section describes the redesigned Schedule page, the default from 0.5. You will be able to [switch back](/features/interface/#switch-back-to-the-previous-layout) to the previous one until 0.6. The current release uses the toolbar described in [Schedule toolbar](/features/schedule-toolbar/), with a show/hide **Legend** button and a forecast strip docked under the chart.
:::

In 0.5 the redesigned Schedule page will put a smaller set of controls in its toolbar, and every action of the current toolbar that does not get a control of its own will move into its **More** menu. A few display options are removed rather than moved; they are listed under [Removed from the redesigned page](#removed-from-the-redesigned-page). The redesigned toolbar will hold:

- **Filter**, **Zoom** and **+ Item** will always stay in the bar. With a row focused, a sentence beside **+ Item** will say where the new row lands, as in the current toolbar. Where there is no room to draw it, it is the button's tooltip, and a screen reader hears it at every width.
- What you may change will be stated beside **+ Item**. If you can edit, a mode chip reads **Author** (**Amend** once the plan is committed) or **Read only** with the baseline it protects, and its menu switches mode and opens **Keyboard shortcuts…**. If you cannot, a **View only** badge says to ask the project owner for edit rights; **Links only** means you can link tasks but not change them. Where only the badge fits, hover over it or focus it for the sentence.
- After your first structural change, a count will appear (**3 changes this session**). It opens the list of what you moved, grouped, added or reordered, newest first. **Undo** there reverses the newest change that can be undone; use it again for the one before.
- **Today** and **Baseline** will sit in the bar when the window has room, and move into the **More** menu as it narrows. **Baseline** will only appear when the project has a baseline to draw.
- **Group**, **Columns**, **Expand all**, **Collapse all**, **Dependency links** (show or hide the arrows) and **Export** will live in the **More** menu. Its button will say how many actions it holds, and a control that moved there for lack of room will be listed under **Moved here: no room at this width**.
- The rest of the current toolbar's actions will be in the **More** menu too, each under the same role as today:
  - **Add**: **Add milestone** and **Add phase**.
  - **Structure**: **Ungroup**, **Undo last change** (the newest structural change you can still undo, the same one `⌘Z` / `Ctrl+Z` undoes) and **Edit selection…** for bulk edit, beside **Group**. Each is disabled, with its name still shown, when there is nothing for it to act on.
  - **Export**: **Share this schedule…** beside the exports.
  - **Baselines**: **Capture baseline** and **Baselines…** (the baseline manager). While a baseline is drawn, also how large a move is marked, and **All baseline bars**.
  - **Bring work in**: **Import from MS Project…** and **Import from spreadsheet (CSV/Excel)…**.
  - **View**: **Grid** or **Timeline** (the layout), **Comfortable rows**, **Enter creates a new row** and **How-to bar**, which the current toolbar keeps in its layout switch and in **Display → Outline**. **Sprint windows** is there too when the project has sprints, and is the same setting as **Display → Chart → Sprint windows**. The fiscal or calendar quarter button, shown at quarter and year zoom when the fiscal year does not start in January, will sit beside **Zoom**.
  - **Project**: **Recently deleted…** and **Switch to Read mode** / **Switch to Author mode** (**Switch to Amend mode** once the plan is committed, see [Plan state and Amend](/features/schedule-build-mode/#plan-state-and-amend)). The mode chip in the bar does the same; on a phone, where the chip is not shown, this row is how you change mode.

The toolbar will measure itself rather than switch at fixed screen sizes: it gives up room one step at a time until everything fits, so the exact width at which a control moves depends on your project and on whether the side rail is open. The sentences beside the controls will shorten first. Zoom will then shrink to a single **Month ▾**-style button, then the legend will move into the timeline header, and **+ Item** will become a `+` button only when nothing else is left to give up. Nothing in the bar is ever cut off. Filter chips give up room before any control does: they fold to **+N more** first.

The toolbar will be a single stop for the `Tab` key. Use the left and right arrow keys, `Home` and `End` to move between its controls, and `Escape` to close the **More** menu. Inside a menu, the up and down arrow keys move between rows, and every row is 44 pixels tall.

### Finding your way round a large plan

These will appear in the redesigned Schedule as soon as a plan needs them:

- **Link stubs.** A dependency link that would run for more than two screens is not drawn as a line. Each end gets a small button instead, such as **→ 4 Handover, Oct 4**. Choose it to scroll to the other task and move focus to its row. A bar with several shows arrows only (hover or focus one for its name), and more than six show as a count, such as **×9**, that opens into single stubs. Press `Tab` to reach the stubs and the arrow keys to move between them.
- **Bundled links.** When more than six links run into one task, they are drawn as one line marked with their number. Hover over or select the task to see each of them. Critical links are always drawn singly.
- **Breadcrumb.** Once some rows are off screen, a strip above the chart names the phases that the first row belongs to. Choose one to go to it. The strip also says how many rows are above and below.
- **Row map.** A narrow strip down the chart's right edge stands for the whole list: short ticks are critical tasks, full-width ticks are selected ones, and the box is what you see now. Press or drag to jump.

### Expand or collapse everything

The **Item** column header will have one button, above the row carets, that opens or folds the whole outline. The same two actions, **Expand all** and **Collapse all**, will be in the **More** menu.

- **Expand all** will show every item: every phase at every level, the rows behind each **N more** button and every occurrence of a recurring series. The header button offers it whenever anything is still folded.
- **Collapse all** will fold every phase at every level. A phase you then reopen shows ten rows and **N more** again, and recurring series are folded.
- Your selection and an open item panel will be kept, and the row at the top of the list will stay in place (or the phase that now holds it).

Anyone who can see the schedule can use these, because folding changes only what you see. They are off while the list shows only items with no committed start, which ignores folds. A plan with no phases has no header button.

### On a phone

Below 768 pixels wide the same toolbar will sit above the phone's schedule list, which draws each task as a row with its own bar track. Active filters take a row of their own above the other controls. The legend will sit between the toolbar and the list. The toolbar's controls act on the list: **Filter** opens as a sheet and dims the rows that do not match, and **Today** scrolls to the first task still running on or after today and puts focus on it. **Zoom** and **Baseline** are not offered on a phone, because the list always spans the whole project and draws no baseline bars. For the same reason the phone's **More** menu leaves out **Group**, **Ungroup**, **Expand all**, **Collapse all**, **Dependency links**, **Columns** and the **View** settings, which act on the desktop item list and chart. The phone list will have no fold-all button either.

### Legend and the critical path

The legend will always be on screen on the desktop chart. It names only the marks that are on the chart, each as a swatch drawn the way the chart draws it, plus a word, so that none of them depends on color alone:

| Mark | Looks like |
|---|---|
| Critical | A solid red outline around the bar. The bar's fill still shows its status. |
| Near-critical | A dashed orange outline (amber in dark mode) around the bar: its total float is more than zero and at or under the project's near-critical threshold |
| Moved from baseline | The outline behind a task that moved from the baseline, shown only while baseline bars are on. It reads **Baseline** when every task is outlined, and says so in words when nothing listed moved. See [Marking only what moved](/features/baselines/#marking-only-what-moved) |
| Today | A vertical line |
| Sprint window | A violet hatched band behind the bars, shown only while **Sprint windows** is on |

On a crowded or zoomed-out chart, the redesigned page will leave some marks out:

- With more than 150 rows listed, or zoomed out from **Day**, only these links will be drawn: links between two critical tasks, and the links of the task you select or point at, in the outline or on the chart. A selected task keeps its links two steps back and one step ahead.
- With more than 400 rows listed, task names and progress labels beside the bars will be off. The names stay in the list.

The legend will say what is missing, for example **24 links not drawn · Bar labels off**. To stop this thinning, turn on **All links and labels** in the **More** menu. Long and bundled links will keep their short form. Your browser will remember the choice for every project. A screen reader will hear when the chart starts leaving marks out. The links themselves do not change, and each task's drawer still lists them.

The near-critical threshold is the one set in project settings (10 working days unless changed). Near-critical outlines will appear once the project's settings have loaded, never from a guessed threshold. A selected bar will get a dotted ring, so you can still tell it apart from a critical one.

The **Float** column will print the same two marks beside the same bands: **▲ 0d** for a critical task and **◆ 2d** for a near-critical one, so the band reads without color. A near-critical bar on the chart will carry a small ◆ at its left end, and a dependency between two critical tasks will be drawn as a solid red arrow, so the critical path reads as one connected line. On a touch screen the **Zoom** buttons will be 44 pixels square; with a mouse they stay compact so the toolbar keeps its room.

The forecast strip under the chart will go away in the redesigned page. The P80 date in the project header will be the one forecast shown at rest.

### Commit marker and P80 tick

In the marker lane under the timescale, the commitment the forecast is measured against will read **Commit** rather than **Target**, beside the **P80** tick. Hover either label for its definition and the date the forecast was computed (for example, "P80 finish: … The finish date 80% of the simulated schedules finish on or before. The risk register is not included. As of …"); a screen reader reads the same text from a list of the forecast markers. Both definitions come from the server, from the same forecast the project header shows, so the chart never describes a number differently from the server that computed it. The **P50** and **P95** labels at the top of their lines will show the same date as **as of**, taken from the forecast run on the server. The **Commit** marker only appears when the project has a commitment: an active baseline with dates, or else the program's target date.

The project header will state one forecast and name its kind: **Schedule: P80 …** is the finish simulated from the schedule's links and estimates, and **Team forecast: P80 …** is the finish the team's velocity points to. The server picks which one leads, from whether the project runs sprints and how many of its tasks are linked. **or later** after a team date means some simulations ran out of sprints, so the date is the earliest it could be.

### When the schedule cannot be computed

If the dependency links form a loop (task A waits on B, B on C, and C on A), no dates can be computed. The interactive editor refuses a link that would close a loop, but an import or an older change can still leave one behind. The redesigned page will then show **Schedule couldn't be computed** above the chart, name the tasks in the loop in order (for example **Design → Build → Test → Design**, with a count when the loop is longer than four tasks), and say how to fix it: remove or reverse one link in the loop. The tasks stay on screen with the last dates the scheduler could compute, so you can find the link to change. The message clears on its own within about 30 seconds of the fix. The banner is only about loops: the check is the API's `GET /api/v1/projects/{id}/schedule/feasibility/`, readable by every project member, which looks for a dependency loop and nothing else, so another problem the scheduler refuses does not raise this message.

### How the redesigned page will open

A project will open in the grid layout with the item list taking 40% of the chart area and the timeline 60%. Which columns the list shows will depend on the room, so that task names stay readable:

| Browser window, left rail open (rail collapsed), about | Columns on open |
|---|---|
| 1810px and wider (1630px) | ID, task, delivery mode, owner, finish, float |
| 1430 to 1810px (1250 to 1630px) | ID, task, owner, finish |
| Narrower | ID, task, owner |

On a window too narrow for even the last set (below about 1060px), the list will take a little more than 40% instead of cutting names short. Turn a hidden column on from **More** → **Columns**; your choice sticks, including through a window resize. Turning a column on or off, or resizing one, never changes which other columns are shown, and resizing a column will change that column's width only, so the list may then take more than 40%. While **Mode** is hidden, rows will not show their delivery-mode chip.

This opening state will be applied once, when the project opens: the phase that holds today is open and the others are folded. After that the folds are yours. Adding or deleting a task, whether you or someone else does it, will leave them alone, and a row you add will stay in view.

The 40% split and the column cut-offs apply to the grid layout only. The timeline layout will keep its fixed-width list of ID, task and delivery mode at every window size.

It will also open on a 12-week window that starts about two weeks before today, so today sits in the left fifth of the chart. Only the phase that contains today will be expanded; the others stay folded one caret away. On a plan with more than 1,000 tasks, the phases that hold unfinished critical tasks will be expanded instead, level by level for as long as the list stays within 600 rows, and everything else stays folded. Such a plan with no critical tasks opens on today's phase like any other. A phase shows its first ten children and a **N more** button that reveals the rest. Turning a column on or off overrides the column default, dragging the divider overrides the 40% split, and a zoom or divider position you leave on a project [comes back with it](#what-the-schedule-remembers).

The amber "no committed start" chip will no longer repeat on every row. The item list's footer will say how many tasks there are and how many are blocked, and one **N no committed start** button will filter the list to those tasks (select it again to show everything). The one warning a row still carries is a **Blocked** pill on a blocked task. An empty project will offer **Import plan** and **Add phase** next to **Add item**.

The read-only demo will open the same way: today's phase expanded and the 12-week window, rather than the whole-project **Fit** it opens on in the previous layout. Selecting a row will not reshuffle the list; only reaching a task that the ten-child cap is hiding (by search, a link or a keyboard jump) reveals it.

### Removed from the redesigned page

These current-toolbar options will not be part of the redesigned page. This is a
decision, not unfinished work: they will be revisited only if users ask for
them. Until 0.6 you can
[switch to the previous layout](/features/interface/#switch-back-to-the-previous-layout) to use them:

- **Focus mode** (**Focus chain** in the current toolbar).
- The critical-path-only view (**CP only**), which collapses the task list to the
  critical path. The nearest view is **Filter** → **Critical only** with **Only
  matching rows** on. **Critical only** is also the current toolbar's **Critical
  path** bar filter, and a link that carries it will still work.
- Display options for where task names sit on the bar (**name placement**)
  and **progress pills**.

The redesigned toolbar will keep the page's actions, gathered into one overflow
menu.

## Canvas renderer

TruePPM ships its own canvas Schedule renderer in `packages/web/src/features/schedule/engine/`. It replaced an earlier SVAR React Gantt integration to remove third-party constraints on drag UX, accessibility (ARIA grid overlay), and dark-mode rendering. Three layered canvases (background, bars, interaction) are dirty-rect repainted; row virtualization is mandatory from the first commit. See [ADR-0040](/architecture/decisions/) for the full rationale.

## Bar types

| Bar type | Token | Meaning |
|----------|-------|---------|
| Normal | `barNormal` | Standard task, not on the critical path |
| Critical | `barCritical` (`semantic-critical`) | Task is on the critical path (total float = 0; from 0.5, zero or less, which includes a task that misses a deadline). Drawn as a **dashed** red frame around the bar's state color, so it stays distinct from the solid selection ring without relying on hue |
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

This is the legend of 0.4 and the [previous layout](/features/interface/#switch-back-to-the-previous-layout). The redesigned page will have a [persistent legend](#legend-and-the-critical-path) instead.

A floating panel over the bottom-left of the timeline (1024px and wider) names every mark the canvas draws, grouped under **Bars** (task, summary, milestone, critical path, delivery-mode and sprint-window marks), **Lines** (today line and dependency arrows), and **Gestures** (pan, open details, drag-to-link). Every swatch keeps a text label. It will be closed by default from 0.5, so it never covers the bars until you ask for it — a toolbar toggle (**Legend**, next to the Grid/Timeline switch) and the panel's own close control both show and hide it, and stay in sync with each other. Whichever state you leave it in persists across reloads; at a narrower toolbar width the toggle moves into the **Actions** menu rather than disappearing. In the read-only demo, where it is the only way to find the legend, it is the last control to move there.

## Zoom

You can zoom smoothly from hour-level detail all the way out to a multi-year overview — there are no fixed steps to click through. As you zoom, the two-row date header automatically changes the unit it emphasizes (day → week → month → quarter → year) so the timeline always stays readable.

Three ways to zoom:

- **Toolbar stepper** — the **−**, current-level, and **+** controls, plus a **Fit to project** button that frames the whole project in the viewport.
- **Wheel / pinch** — hold **Ctrl/Cmd** and scroll the mouse wheel, or pinch on a trackpad, while pointing at the timeline. The zoom centers on the cursor: the date under your pointer stays put while everything else scales around it.
- **Touch (tablet)** — on the timeline canvas, **pinch with two fingers** to zoom; the point between your fingers stays put as the scale changes.
- **Row height follows the pointer** — schedule rows are 28px with a mouse or trackpad and **44px on a touch device**, so a row is as tall as the touch-target minimum (not every control inside it has a clear area that large). In 0.5 the triangle that folds a phase will become a bigger button, 24px square with a mouse and 44px on touch. The row's insert **+** will have its own space to the left of every triangle, whether the WBS column is showing or not, so a tap on either one will always do what that button says ([#5660](https://gitlab.com/trueppm/trueppm/-/issues/5660)). With the WBS column hidden, rows will be a little wider to make that space. The taller row applies to the timeline canvas as well as the outline: a bar is itself a drag target, so it gets the same room. It is keyed on the pointer rather than the window width, so a tablet with a keyboard attached keeps the compact rows and re-flows if you detach it. You can also ask for the taller rows on a mouse: **Display → Outline → Comfortable rows** raises the row height to 44px on any pointer. It raises a floor rather than setting one, so a touch device stays at 44px whether the option is on or off.
- **One hint at a time** — from 0.5 four of the hints under the plan will share one place, so only one of them shows at a time: the result of the last group or ungroup, then the notice that a row became a phase, then the how-to bar, then the [Next strip](/features/project-templates/#the-next-strip). The next one will appear when you dismiss the one above it. Date-change and recalculation notices will still show alongside.
- **How-to bar** — the teaching band under the plan shows a short how-to while nothing in the outline is selected, and hands the band to the [build-mode hint strip](/features/schedule-build-mode/) as soon as you focus a row. **Display → Outline → How-to bar** turns the how-to half off once you no longer need it, and turns it back on — dismissing it with its own **×** is never a one-way door, which matters because it is the surface that explains the keyboard.
- **Enter creates a new row** — by default, pressing `Enter` in the outline commits the row you are on **and** inserts a new one below it, which is the motion for typing a plan in one pass. When you are editing rows that already exist — renaming one, fixing a typo — that extra blank row is something to delete every time. **Display → Outline → Enter creates a new row** turns the insert off: `Enter` then commits the field and leaves the cursor in the name cell of the row you were on. `Shift`+`Enter` (sibling above) and `⌘`/`Ctrl`+`Enter` (child) still insert either way, because a modifier is an explicit request for a row.
- **Keyboard** — `⌘/Ctrl` + `=` zooms in, `-` zooms out, and `0` fits the project to the viewport.

### What the Schedule remembers

:::note[Ships in 0.5]
In 0.4 the divider position is shared by every project, and the zoom is not kept when
you reload the page.
:::

The Schedule will keep two things for each project, separately for each person: where
you left the divider between the outline and the chart, and the zoom you chose. Both
will come back when you reopen the project in the same browser, with the chart placed
around today. The exception is the [previous layout](/features/interface/#switch-back-to-the-previous-layout):
with a remembered zoom and the work mostly behind today, the chart will open at the
project start instead. A project you have not adjusted opens on its default view, whatever
you did on another one. The other column widths stay the same across projects.

The read-only demo will keep both only until you reload the page, because its sign-in
is shared.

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

**Resizing a task that is already under way** works on the work still ahead of it. The duration stays the task's whole estimate, and the edge moves it by the working days you dragged: a 10-day task that is 40% done, finishing on a Thursday and dragged to the following Monday, goes from 10 days to 12, the confirmation popover says so, and the task ends on that Monday. Because the done share is a percentage of the duration, rounded down to whole days, the finish lands exactly on the edge only while the number of days that count as done does not change with the new duration. When it does change, even on a one-day drag, the recalculated finish can land a day off the edge you dropped: after it when you shorten the task, before it when you extend it. The live preview shows the edge you dropped; the bar settles at the recalculated finish once the schedule recalculates.

:::note[Ships in 0.5]
Resizing a task under way by the dragged distance lands in 0.5 ([#4896](https://gitlab.com/trueppm/trueppm/-/issues/4896)). In 0.4 the popover and the saved duration can disagree for a task that has progress, and the saved duration ends the task before the edge you dropped.
:::

:::note[Ships in 0.5]
Holiday-aware resizing lands in 0.5 ([#4170](https://gitlab.com/trueppm/trueppm/-/issues/4170)). In 0.4 the count on the canvas and the saved duration use only the calendar's weekly pattern, so a holiday inside the dragged span is counted as a working day and the task ends one working day past where you dropped it once the schedule recalculates.
:::

## Live recalculation

When a teammate edits a dependency or reschedules a task, the recalculation propagates to everyone over WebSocket — the Gantt bars slide into their new positions in real time as CPM finishes, with no manual refresh. See [Real-time collaboration](/features/real-time/) for the underlying broadcast model.

When a confirmed reschedule moves a task's planned start, the people it affects also get a targeted inbox notification — not just a silent bar shift. The task's **assignee** is told their committed date moved (with the old and new dates, deep-linked to the task), and if the task is in an **active sprint**, the rest of the sprint team is notified that a sprint task was rescheduled. From 0.5, when the move takes committed work past the sprint's end, the people who can accept scope changes will get [a notice with your name and reason](/features/notifications/#commitment-notices) instead of that one. You are never notified about your own edit.

## Forecast

:::note[Ships in 0.5]
The redesigned Schedule page will have no forecast bar. You will select **Forecast** in the project header to open the Forecast page, which will show the P50, P80 and P95 dates, the finish-date distribution, **What's holding the date**, **Forecast history** and **Run forecast**. The bar described below is what 0.4 and the [previous layout](/features/interface/#switch-back-to-the-previous-layout) have.
:::

In 0.4, and in the previous layout, a collapsible **Forecast** bar below the timeline surfaces the Monte Carlo result inline. Collapsed, it shows a one-line summary (P50 · P80 · P95 · the top driver). Expanded, it has two columns:

- **Finish-date forecast** — the simulated finish-date histogram with the P50–P80 band and the P50/P80/P95 commit dates.
- **What's holding the date** — a sensitivity ranking of the tasks whose duration moves the project finish most, shown as labeled percent bars (critical-path tasks in red). This is a real duration-sensitivity tornado from the simulation, not a guess based on estimate spread — a high-variance task with plenty of float ranks low, while a task on the binding path ranks high. See the [scheduler reference](/features/scheduler/#sensitivity-whats-holding-the-date) for the underlying metric.

:::note[Ships in 0.5]
**Rank by** will change what the bars measure: **Duration sensitivity** (the ranking above, and the default), **Criticality index** (how often the task was on the critical path), **Schedule sensitivity index**, or **Cruciality**. A line under the picker says what the chosen measure means, and [the scheduler reference](/features/scheduler/#criticality-ssi-and-cruciality) defines each one. Use the criticality index to check that a task near the top actually drives the date before you spend contingency on it. A forecast saved before 0.5 has no picker until you run a new one.
:::

Run a simulation from the bar's Monte Carlo row to populate it; the expand/collapse choice is remembered per user.

Until a simulation has run, the Schedule shows only the deterministic CPM dates — see
[How to read these dates](/features/schedule/#how-to-read-these-dates) for why that is the
earliest the project can finish, not a date to commit to.

## Export to PDF

:::note[Ships in 0.5]
The Schedule will draw its bars before the dependencies and full task details have
loaded. PDF export will stay unavailable until both arrive, and bars will not drag or
resize until the task details are in. A reschedule started before the dependencies
arrive will say its downstream changes are unknown. Until then, the **What moved and
why** panel will list changed dates without a cause, and **Place by dependencies** will
say it is waiting instead of offering a placement. If the dependency read fails, the
bars will stay and a **Retry** button will appear, on the Schedule and in the Grid's
outline.
:::

To export the schedule as a PDF, choose **Export PDF** in the Schedule toolbar, or press <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>E</kbd>. On a narrower window the command moves into the toolbar's **Actions** menu. From 0.5 the redesigned page will keep it in the **More** menu, as **Export PDF…**. The result is a landscape Gantt of the entire project timeline: a boardroom-clean artifact for a deck, a client, or a stakeholder with no portal access. A short schedule prints on one sheet; a longer one bands across several (see below).

In the export dialog you pick a **Destination**: **Download** saves the PDF file, or **Print** sends the *same* rendered pages straight to your browser/OS print dialog — no need to download the file first, open it, and print from there. Both produce byte-identical output, so a printout matches the file exactly. Because we can't tell whether you completed or canceled the system print dialog, the dialog confirms only that it *opened*; if it doesn't appear, an **Open printable PDF** link on the confirmation opens the same document so you can print it manually.

The PDF is **not a screenshot**. It is a light-themed static re-projection of the live (dark) canvas — redrawn for paper — so the lines stay crisp and the colors read on a printed page. It carries:

- **The full project timeline** — task bars, milestone diamonds, and dependency arrows. Hard (mandatory) links draw as solid critical-colored connectors above soft (discretionary) links, and parallel arrows stagger into separate channels so a dense dependency web stays readable.
- **A KPI strip** — the schedule window, the critical path, the P80 forecast, overall progress, and the milestone count.
- **Task labels** (from 0.5) — each activity row shows its [labels](/features/labels/) as colored pills next to the task name, using the same palette as the board and the task drawer. A row shows up to two pills plus a `+N` chip for the rest; the label name is always printed, so color is never the only signal.
- **A "Critical path chain" box** — the activities that drive the finish date, listed in order, so a reader sees *what* is holding the date without reading every bar.
- **The data date** (from 0.5) — the vertical line and the overdue marks will follow the project's data date (its status date, or today when none is set). In 0.4 they follow the day you export.
- **The active baseline's name** (from 0.5) — the masthead will name it.
- **A footer** — a content-fingerprint checksum (two identical schedules export the same stamp, so you can tell at a glance whether a printout is current) and a Community-edition watermark line.

**Wide and edge-case schedules.** A timeline too wide to stay legible on one sheet **bands across multiple sheets at week boundaries** — every sheet repeats the activity (label) column so the rows line up when you lay the sheets side by side, and each carries a **"Sheet n of N"** caption. Long activity names ellipsize rather than wrap (the full name stays intact behind the ellipsis), while the mono WBS code is never clipped. An **empty schedule** still prints a dated cover — masthead and KPI strip with `—`/`0` cells and a "No activities to plot" panel — rather than a blank page.

The document is rasterized **entirely in your browser** (html-to-image + jsPDF) — nothing is uploaded, and the export is private to the person who runs it. The action is **desktop-only**: it is hidden below the 768px breakpoint, mirroring the [board PDF export](/features/board/#export-to-pdf).

### Layout B: the report

:::note[Ships in 0.5]
In TruePPM 0.4 the **B — Report** choice is shown but cannot be selected.
:::

In the export dialog, set **Layout** to **B — Report** for a stakeholder packet. It will print three sections, each starting on a new page:

1. **Cover and summary**: project facts, five KPI cells (schedule performance index and P80 slip, critical path, progress (completed tasks out of all tasks, as the project Overview counts them; phases are not counted), P50 and P80 forecast, open critical and high risks) and summary chips.
2. **The Gantt**, beside an activity table with number, activity, finish, float and owner. Critical activities carry a `CP` chip, and activities linked to an open critical or high risk carry a `RISK` chip.
3. **The critical-path register**: the driving chain, a table with early start, early finish, float, owner and critical predecessor, and cards for float on the chain and the top schedule-risk driver from the last simulation.

A project report's Gantt section will chart **critical activities only** by default, while the cover's activity count and progress describe the whole project. Turn on **Non-critical tasks** in the dialog to chart everything. (The [program export](/features/program-schedule/#export-or-print) starts with it on.)

The driving chain lists critical activities in start order. An arrow joins two neighbors only when a dependency links them.

A short schedule will be three pages. A large or long one will add pages to the Gantt or register section. Every page will carry the project name, the data date (the project's status date, or today when none is set) and **Page X of N**.

A value the server does not provide prints as an em-dash, including planned progress. A chip whose count could not be read is left out. If the risk register cannot be read, the Gantt pages will say so and no activity will carry `RISK`.

The report will not print:

- A client, contract, scheduler or substantial completion date, or a report issue number. A project has no field for them.
- A planned progress percentage (shown as an em-dash).
- A long-lead risk count. The chip counts open critical and high risks instead.
- The length of the longest path in weeks.
- The driving predecessor. The register lists each activity's predecessors that are also critical.

**Critical-path summary box** and **Steering snapshot** apply to Layout A only.

### Steering snapshot

:::note[Ships in 0.5]
The **Steering snapshot** preset is not in TruePPM 0.4.
:::

In the export dialog, set **Preset** to **Steering snapshot** to get a pack for a client or steering meeting. It will add, above the chart:

1. A forecast sentence that names its kind, for example "Schedule forecast · 80% likely to finish by…" or "Team velocity forecast · …", according to the forecast your project headlines.
2. How far the scheduled finish has moved from the active baseline, in working days.
3. The P50, P80 and P95 dates. When the server reports that some simulated runs were cut off, P80 and P95 read "or later".
4. **Why the dates moved**: the five largest slips, critical-path tasks first, each with the reason the server worked out from the schedule. Further slips are named on a "+N more" line and listed on appendix pages.

Without an active baseline, the baseline items are left out; no empty section is printed. A forecast that has not been run is left out too. A schedule forecast that is more than a week old says "this forecast is more than a week old" beside its date, and one run before the latest schedule changes says "run before the latest schedule changes".

The preset reads saved data from the server, so it needs a connection, and the footer counts any unsaved changes that are not included. Its legend lists only the marks drawn on the sheet, and the sheet leaves out float figures and the chart export's P80 forecast cell, so the header's forecast is the only one on the page. If a saved read fails, including the last simulation, the export stops and says so instead of printing without that section.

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
  The sample-project strip, how-to bar and suggestions strip are not shown. The
  [redesigned page](#forecast) will have no docked forecast bar for anyone, and
  the project header will carry the P80 finish.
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
- [ADR-0752](/architecture/decisions/) — Task span (`scheduled_start`) vs. the remaining-work window (`early_start`); [the bar/Duration-chip treatment](/features/schedule/dates/#the-bar-vs-the-remaining-work-window)
- [ADR-1197](/architecture/decisions/) — Read-only interactive demo as a deployment mode, not a role — what the demo landing above is gated on
- [ADR-0803](/architecture/decisions/) — Sprint window bands on the schedule canvas — row attribution, the shared delivery-mode vocabulary, why it is not a second view, and (amended by #3012) why the window's name moved from the band onto the time axis
