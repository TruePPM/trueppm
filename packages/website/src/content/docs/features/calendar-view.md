---
title: Calendar view
description: Reference for the project Calendar view — month and week modes, working and non-working days, task chips, milestone diamonds, sprint boundaries, and the phone agenda reflow.
documentedFor: "0.5"
---

The **Calendar view** is for anyone on the team who needs a familiar week- or month-view answer to "what's happening when" — a PM prepping for a status meeting, or a team member checking their week. It lays your project's dated work over a calendar that follows your project's working week. Where the Schedule view answers "what depends on what", the Calendar answers "what is happening the week of the 24th" — the question you get asked in a status meeting.

:::note[Ships in 0.5]
Everything this page says about the week start, non-working days, holidays and shutdowns lands in 0.5. In the current release the grid always runs Monday to Sunday, mutes the Saturday and Sunday date numbers whatever the project's working calendar says, shows no holidays or shutdowns, and its legend names only the first six marks.
:::

It is one of the layouts under the **Plan** tab in the project header (**Plan → Calendar**), at `/projects/{projectId}/calendar`.

:::note[Ships in 0.5]
The header tabs ship in 0.5. In the current release, **Calendar** is in the **Plan** group of the left rail.
:::

## Which projects show it, and which tasks appear

The Calendar's nav entry is hidden on **Agile** projects and shown on **Waterfall** and **Hybrid** ones. Hidden means hidden from the navigation, not blocked: the route stays reachable by direct URL, because the methodology preset says "this is not how we work here", not "this is not allowed". See [Methodology presets](/features/methodology-preset/).

Open it on an Agile project with no dated tasks and it says so plainly, with a link across to your iterations rather than an empty grid.

Every task whose date span overlaps the window on screen is drawn. Dates come from the schedule: the earliest a task could start and finish, as the scheduling engine has calculated it (falling back to the task's planned start if the engine hasn't computed dates for it yet). A task with no start date never appears, and a task whose span crosses the edge of the window is drawn clipped to the window rather than dropped.

## Month mode

Month is the default. The grid runs from the [first day of the week](#non-working-days-and-the-week-start) on or before the 1st through the row holding the last day of the anchored month, which is **four to six week rows** depending on how the month falls.

![The Calendar view in Month mode showing task chips spanning days with a critical-path legend](../../../assets/screenshots/calendar.webp)

- Days that belong to the neighboring months are **dimmed** — sunken cell background, muted date number — so the month's own shape stays legible.
- [Non-working days](#non-working-days-and-the-week-start) carry a pattern fill, and their in-month date numbers are muted — a lighter weight in the secondary text color, still above the 4.5:1 contrast minimum. Milestones and chips on those days are drawn at full strength.
- **Today** gets a tinted cell and its date number in a filled circle.

### The four-lane cap

Chips stack in horizontal **lanes** within a week row: two tasks that don't overlap in time share a lane, two that do overlap get a lane each. A month row shows at most **four lanes**. Any chip that would land in a fifth lane is not drawn; instead the day cell where it would have started shows a small **`+N more`** in its bottom-left corner.

**`+N more` is a button.** Select it (click, tap, or Enter/Space from the keyboard) and a small list opens beside it naming every task the cap hid on that day; choose one to open it in the task drawer. Escape closes the list and returns focus to the button. The month grid reserves a strip below the fourth lane so the button is never drawn behind a chip. Week mode, below, has no cap at all.

The cap is there because a month packs four to six rows into one screen, so each row can only afford about four chips. The way to actually see everything in a busy week is to switch that week to **Week** mode, which has no cap.

## Week mode

Week mode draws the single week containing the anchor date, and the toolbar heading becomes that week's date range instead of a month name. The range takes one of three shapes, so it never repeats information it doesn't need and never drops information you do:

| The week | Heading |
| --- | --- |
| Inside one month | `Aug 24 – 30, 2026` |
| Crossing a month | `Aug 31 – Sep 6, 2026` |
| Crossing a year | `Dec 29, 2025 – Jan 4, 2026` |

Two things change besides the row count:

- **There is no lane cap.** Every task touching the week is drawn, and the row grows taller to fit however many lanes it needs. There is no `+N more` in week mode, because nothing is being hidden. The row never shrinks below a month row's height, so a quiet week doesn't collapse into a strip.
- **A task that began before the week still shows its name.** Month mode labels a task only on the fragment where it starts, except that a task starting before the grid's first visible day is named in the first row, behind the same `◂` marker (there is no earlier row to carry the name). A week has no row above it to carry the label either, so a task continuing in from an earlier week is named on its first visible day, behind a `◂` continuation marker. A task in progress is drawn across its whole span (its scheduled start to its finish), not only the work remaining.
- **Nothing is dimmed for being out of month.** Every day in a week row is inside the window by definition, so the out-of-month graying is a month-mode concept only. The non-working fills and the Today tint still apply.

The heading is followed by the **sprint the week sits inside**, for example `Sprint 7 · 2 days left`. When today is inside the sprint it counts the calendar days remaining (`ends today` on the last day); for any other week it names the sprint alone. A week that straddles two sprints names both, in start order, and a canceled sprint is never named. Month mode has no single week to name, so it shows no sprint.

A week with nothing scheduled in it says **"No tasks in the week of Aug 24 – 30, 2026."** across the row — a tall empty row would otherwise read as a failed render rather than as an empty week.

### Group by assignee

The **Group by assignee** button, shown only in week mode on a desktop-width screen, redraws the week as **one swimlane per person**: a full seven-day row for each assignee, labeled in a name column with how many tasks they carry that week, with **Unassigned** last. Lanes are packed within each person, so a row's height reflects that person's load rather than the whole team's, which makes "is Aisha overbooked this week" a glance instead of a count. A task with two assignees appears in both lanes, because it is load on both. Only people with something in the week get a lane. Turning it off, or switching to month mode, returns the ordinary single row.

## Showing only your tasks

**My tasks only** narrows the Calendar, in either mode and on the phone agenda, to tasks assigned to you. It matches on your roster entry in the project, so if you are not on the project's resource roster the Calendar tells you **"Nothing assigned to you"** and offers **Show all tasks** rather than showing a blank grid. Your own work across every project lives in [My Work](/features/my-work/); this is the same lens applied to one project's calendar. From 0.5, if the project's roster cannot be loaded, the Calendar will keep showing every task and say that it could not load the roster.

## Non-working days and the week start

The grid reads each day from your project's working calendars: the base calendar the project uses, whether its own or inherited from its program or workspace, plus any holiday or workspace calendars applied on top. These are the same calendars the scheduling engine uses, so when a bar crosses a gap in working time, the Calendar shows why.

| The day is | On the grid | Read by a screen reader as |
| --- | --- | --- |
| Outside the working week | Diagonal hatch, muted date number | `Friday, December 18, 2026, Gulf Office, non-working day` |
| A holiday | Dotted fill, with its name beside the date | `Tuesday, December 15, 2026, Founders Day, Gulf Office, non-working day` |
| A shutdown (a dated exception on a calendar applied to the project in the workspace role) | Cross-hatch fill, with its name beside the date | `Friday, December 25, 2026, Year-end shutdown, Workspace Closures, Gulf Office, non-working day` |

A holiday or shutdown with no description of its own shows its calendar's name instead. A holiday on a day that is already outside the working week still shows as the holiday. An exception on the base calendar reads as a holiday, even when that base is inherited from the workspace. When more than one calendar blocks a day, by its weekly pattern or by a dated exception, its bottom-right corner carries a small triangle, and a shutdown takes precedence over a holiday.

The **first column follows the working week** too: it is the first working day that follows a non-working day, walking the week from Monday. It reads the pattern left once every applied calendar is combined: a Monday–Friday project opens on Monday, a Sunday–Thursday project on Sunday, and a Sunday–Thursday project with a Monday–Friday holiday calendar applied works Monday–Thursday and so opens on Monday. A project with no base calendar anywhere uses the pattern of whatever is applied, so a Sunday–Thursday holiday calendar alone opens the week on Sunday; with nothing applied at all it works Monday–Friday. A calendar that works all seven days stays on Monday. Calendars have no separate week-start setting.

Add holidays and working-day patterns through [Calendars](/features/calendars/).

## Reading the marks

### Task chips

A task is a colored bar spanning its start day to its finish day. A task that runs across a week boundary is drawn as one **fragment per week row** it touches, with only its true first and last fragments getting rounded ends — so a multi-week bar reads as continuous down the rows instead of as several separate tasks. The name is printed on the fragment that carries the real start; when the task starts before the month grid, it is printed on the first row's fragment behind a `◂` continuation marker.

Chip fill, first rule that matches:

| The task is | Fill |
| --- | --- |
| On the critical path | Red (critical path), even when the task is complete or in review |
| Complete | Green (on track) |
| In Review | Amber (at risk) |
| Anything else | Blue (on track) |

### Milestones

Milestones are not chips. A milestone is an **amber diamond plus its name**, drawn inside its own day cell under the date number. Whether something is a milestone comes from the task's own milestone flag — never inferred from a zero-length duration — so a one-day task and a milestone are never confused for each other.

### Dots

Two small dots carry information the bars can't:

- A **due dot** sits at the right-hand end of every non-milestone chip's final fragment — the day the task is due. Milestones opt out; a dated diamond already says it.
- A **sprint-boundary dot** sits in the top-right corner of any day on which a sprint starts or finishes, so cadence lands on the calendar without leaving the view. A project with no sprints simply has no dots.

### Legend

A legend strip is pinned along the bottom of the view in both modes and on the phone, naming six marks: **Critical path**, **At risk**, **On track**, **Milestone**, **Due**, **Sprint boundary**. Above the phone breakpoint it also names the three day fills: **Non-working day**, **Holiday**, **Shutdown**. The at-risk color marks tasks in **Review** — on the month and week chips, the phone agenda rows, and the task-detail banner's status dot. A task on the critical path stays red on every surface, whatever its status.

Nothing here depends on color alone: milestones carry a diamond shape and a name, the due marker is a distinct dot, and every chip's screen-reader label spells out its state — `Design review, on critical path, due`.

## Navigating

The toolbar's left cluster is **‹ · Today · ›**, and it steps by whatever mode you're in: a month at a time in month mode, a week at a time in week mode. The buttons name the unit for screen readers (*Previous week* / *Next week*). **Today** re-anchors to the current date without changing mode.

Both pieces of state live in the URL, so a calendar you are looking at is a link you can send:

| Parameter | Values | Default |
| --- | --- | --- |
| `calView` | `month` or `week` | `month` |
| `calAnchor` | A date, `YYYY-MM-DD` | Today |
| `calGroup` | `assignee` (week mode only) | Off |
| `calMine` | `1` | Off |

`…/calendar?calView=week&calAnchor=2026-08-26` opens the week of August 24th on a Monday–Friday calendar, for whoever you send it to. Both parameters are bookmarkable and survive navigating away and back. A link with a value the calendar can't read (a truncated or mistyped date, or an unknown mode) still opens: an unparseable `calAnchor` opens on today, and an unknown `calView` opens the month view.

Switching mode or stepping the window replaces the grid without moving focus, so both are announced to screen readers — *"Week view, Aug 24 – 30, 2026"* — and the grid itself is a labeled region naming the mode and window.

### From the keyboard

The **Month | Week** control is a single tab stop: <kbd>Tab</kbd> lands on the selected mode, and the arrow keys move to the other mode and select it immediately, wrapping at the ends, with <kbd>Home</kbd> and <kbd>End</kbd> jumping to the first and last.

The date grid is a real grid, not a stack of boxes that happens to look like one: it carries the standard grid semantics, every day cell is named with its full date — *"Wednesday, March 11, 2026"*, and *"…, today"* on today — and you move around it with the arrow keys.

| Key | Moves to |
| --- | --- |
| <kbd>←</kbd> / <kbd>→</kbd> | The previous / next day |
| <kbd>↑</kbd> / <kbd>↓</kbd> | The same weekday one week earlier / later |
| <kbd>Home</kbd> / <kbd>End</kbd> | The first / last day of the week you are on |
| <kbd>Ctrl</kbd>+<kbd>Home</kbd> / <kbd>Ctrl</kbd>+<kbd>End</kbd> | The first / last day the window draws |

The grid is a **single stop** in the page's tab order — <kbd>Tab</kbd> brings you into it once, at today if today is on screen and at the anchored day otherwise, and <kbd>Tab</kbd> again takes you on to the tasks in that day. From there, tasks tab in the order you see them: down the rows, left to right across each week, and top to bottom within a day.

Movement stops at the edges of the window rather than rolling on into the next month. Stepping the window is what **‹** and **›** are for, and they announce where you have landed; an arrow key that silently changed the month would move the grid out from under the day you were standing on.



## Opening a task

Clicking a chip or a milestone diamond selects that task and opens an **inline detail banner** directly under the toolbar, rather than a modal — the calendar stays on screen behind it. The banner carries the task's name, its status with a colored dot, its date range (a single date for a milestone), its assignees or **Unassigned**, and an **Open full detail** link through to the task page.

Clicking the same task again closes the banner, as does **Close**.

## On a phone

Below **768px** the seven-column grid would give each day about 60px — far too narrow for a readable chip or a 44px touch target — so the Calendar reflows to a **date-grouped agenda list** instead. The mode toggle, the navigation cluster, the detail banner and the legend all stay exactly as they are; only the grid is replaced.

- Every task overlapping the window is listed **once**, grouped under a sticky date heading.
- A task that started before the window opens is listed on the window's first day, matching where its chip is clipped in the grid.
- Within a day, tasks are sorted by name.
- Each row is a full-width, ≥44px target that opens the same detail banner a chip does. Milestones show a diamond; everything else shows a status color bar — red for critical (which wins over every status), green for complete, blue for in progress, amber for review, gray otherwise.

The list follows whichever mode you are in, so week mode narrows the agenda to that week, starting on the same day as the grid's first column. The agenda lists only days with tasks and does not mark non-working days.

## Empty and error states

| Situation | What you see |
| --- | --- |
| Loading | A skeleton grid, announced as busy |
| The request failed | **"Couldn't load the calendar."** with a **Retry** |
| A working calendar could not be loaded | The grid still draws from whatever did load, down to a Monday–Friday week, and its legend says **"Couldn't load this project's full working calendar, so the days shown as non-working may be wrong."** The phone agenda marks no non-working days, so it carries no such notice |
| The project has no tasks | **"No tasks yet"** with **+ Add task** — the button appears for Member and above, and is withheld from Viewers |
| No tasks, and the project is Agile | **"Calendar isn't part of this project's workflow"**, with a link to your iterations and a pointer to the methodology setting |
| Tasks exist, but none in this window | **"No tasks in {window}."** — named explicitly on the phone list and in a week row, and conveyed by the month grid's empty dated cells |

## See also

- [Schedule view](/features/schedule/) — the dependency-aware plan the Calendar's dates come from
- [Calendars](/features/calendars/) — a different thing with a similar name: the **working-day calendars** that decide which days count toward a duration
- [Methodology presets](/features/methodology-preset/) — which views each preset shows
- [Sprints](/features/sprints/) — the cadence the sprint-boundary dots and the week header come from
- [My Work](/features/my-work/) — your assigned tasks across every project
