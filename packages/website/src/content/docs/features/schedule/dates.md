---
title: "Schedule dates"
description: "Why a task has its dates and why they move, what critical and late dates mean, committed, computed and actual dates, and scheduling before the project start."
documentedFor: "0.5"
---

## Why is this date here, and why did it move?

The engine starts each unfinished task on the **latest** date that any of these
allows, then moves forward to a working day:

| What holds the date | What it does |
|---|---|
| **Data date** | Unfinished work is never scheduled before it. It is the project's status date (**Project settings → General → Status date**), or today when none is set. It has no effect until it is later than the project start. |
| **Predecessors and lag** | A linked task waits for its predecessor. Lag is counted in calendar days. See [the lag field](/features/schedule/editing/#creating-a-dependency). |
| **Calendar** | Work happens only on [working days](/features/calendars/). Weekends and holidays stretch a task's dates. |
| **Start no earlier than** | Your committed start. It holds a task later, never earlier. See below. |
| **Actual dates** | A task in progress keeps its remaining work at or after its actual start. A finished task keeps its recorded dates, and its successors follow them. |
| **Sprint start** | A task in a sprint with no committed start of its own waits for the sprint to start. Milestones do not. |
| **Project start** | Nothing starts before it, with [one exception](#scheduling-before-the-project-start). |

The data date is the most common reason a date changes on a project that is
underway. The schedule picks up the new date the next time it is recalculated.

### A worked example

The project starts on Monday 1 March 2027 and works Monday to Friday. **Design**
(5 days) is followed by **Build** (5 days), then **Test** (3 days). **Guide**
(2 days) also follows Design. All links are finish-to-start with no lag.

| | Design finishes | Build | Test finishes |
|---|---|---|---|
| The plan, before work starts | Fri 5 Mar | 8–12 Mar | Wed 17 Mar |
| Data date Wed 10 Mar, Design started 1 Mar and is 40% done | Fri 12 Mar | 15–19 Mar | Wed 24 Mar |
| Data date Mon 15 Mar, still 40% done | Wed 17 Mar | 18–24 Mar | Mon 29 Mar |

At 40%, Design has 3 of its 5 days left. Those 3 days cannot sit in the past, so
they start on the data date. Its bar still begins on 1 March, when the work
began. Build and Test follow. Nobody edited the plan between the last two rows:
only the data date moved.

### Ask the schedule what sets a date

:::note[Ships in 0.5]
In 0.4 this explanation is available only through the
[derivation endpoint](/api/reference/scheduling/#derivation-why-a-value-is-what-it-is)
and the MCP `get_schedule_derivation` tool.
:::

From 0.5 you will be able to open a task in the Schedule view, where **Why these
dates**, under the task's dates, will offer **Start**, **Finish**, **Latest start**, **Latest finish** and
**Float**. Choose one to see:

- the value, whether the engine worked forwards or backwards to reach it, and
  whether the task is on the critical path;
- every term the engine weighed: links from or to other tasks (with their type
  and lag), the status date, your committed start, recorded actual dates, the
  project's start or finish, and the duration;
- which term sets the value, and how far the working calendar moved it.

A linked task's name opens that task, so you can follow a chain one step at a
time. Every project member can ask, Viewers included.

It explains the value **as the plan stands now**, not how it moved: it does not
know what the date was before, or which edit changed it. Summary tasks, whose
dates roll up from their subtasks, have no explanation, and neither do backlog items,
epics, or recurring tasks and their occurrences.

Nothing is requested until you choose a value. Each request reschedules the
project and counts against a rate limit; if you reach it, the panel counts down
until you can try again. If the schedule recalculates while an explanation is
open, the panel says so and waits for you to ask again.

### Why is nothing critical, or everything?

A task is **critical** when its float is zero and it is not complete. Float is
the number of working days it can slip before the project finish moves. From
0.5, float will also count down to a deadline and go negative when the deadline
cannot be met, and a task will be critical when its float is zero or less.

- **Everything is critical** when every task sits on a chain that ends on the
  project finish. One unbroken chain does this, and so do parallel chains of
  equal length.
- **Nothing is critical** when every task is complete. It can also happen when
  completed work is recorded as finishing later than all the work still open.
  The finished work then holds the project finish, and every open task has float.
- **Only the longest task or chain is critical** when tasks are not
  linked to each other. Add the missing dependencies.

### Late start and late finish

**Late start** and **late finish** are the latest dates a task can start and
finish without moving the project finish. The engine works them out backward from
the finish. **Float** is the working days between the early start and the late
start. The Schedule shows the float; the two late dates are in the task API
(`late_start`, `late_finish`).

In the second row of the example, Guide is scheduled for 15–16 March. Its late
start is 23 March and its late finish is 24 March, so it has 6 days of float.
Design, Build and Test have none, and are critical.

## Committed vs computed start dates

Every task on the Schedule has a Start and a Finish, but they do not all come
from the same place. Two dates are in play, and only one of them is yours:

| | Field | Who sets it | What it means |
|---|---|---|---|
| **Committed start** | `planned_start` | You (the PM) | "This work is not to begin before this date" |
| **Computed start** | `scheduled_start` | The CPM pass | "Given the network (and, once work has begun, reality), when this task's work spans from" |

The Start column shows the **computed** date, because that is the one the
schedule actually runs on. A committed start does not replace it — it
constrains it.

### What committing a start actually does

A committed start is a **start-no-earlier-than (SNET)** constraint. On each
forward pass the engine takes the later of the two:

```text
early_start = latest of: predecessors plus lag, committed start,
              data date, actual start, project start
```

(In a sprint, a task with no committed start takes the sprint start in its
place. [Why is this date here?](#why-is-this-date-here-and-why-did-it-move) has
the full list.)

So it is a **floor, not a pin**. Committing 12 May does not hold the task on
12 May — it stops the task from drifting *earlier* than 12 May. A predecessor
that slips will still push the task past it, and that is correct: a constraint
that overrode the network would be a way of hiding a late plan rather than
seeing one.

Two consequences worth knowing:

- A task can be uncommitted and still anchored. A schedulable task assigned to
  a sprint inherits its **sprint start date** as a synthetic floor, so agile
  work positions inside its sprint window instead of sliding back to the
  project origin. That floor is engine input only — nothing is written to the
  task, and the task still reads as having no committed start. Deleting the
  sprint removes its start-date floor: the schedule recomputes the task's dates
  as if it had no sprint. From 0.5, cancelling a sprint will remove the floor
  the same way.
- Committing a start is not the same as setting a deadline. There is no
  finish-side constraint yet. From 0.5 a task can carry a soft **deadline**,
  set in the task drawer under the schedule strip. It never moves a date. When
  the forecast finish lands after it, the drawer says how many calendar days
  late it is ("3 days past deadline"), and the task and everything that feeds it
  show negative float: the working days they are behind. On a phase, the deadline
  applies to every task inside it. Setting or clearing one recalculates the
  schedule, which updates float and the critical path. The constraint set TruePPM intends to adopt is recorded in
  [ADR-1049](/architecture/decisions/) (proposed); see
  [Scheduling before the project start](#scheduling-before-the-project-start)
  for the related project-boundary behavior.

### Committing a start that has already arrived

Committing a start on a **To Do** task sets more than the date when that date is
today or earlier. A task whose committed start has arrived *is* underway, so
TruePPM also moves it to **In progress**. If the date is in the past, the task's
**actual start** is recorded as that day too.

Every control that can trigger it says so before you click — the drawer's *Set
committed start* and the Board's **Promote to schedule**. Each gains a clause naming the status change, and the confirmation
after the write repeats what actually happened. A future date changes nothing but
the date, and the controls read as they always have.

"Already arrived" is judged against **the project's date** (its time zone, else the
workspace's, else the server's), as the server resolves it, not your browser's. On
a team spread across time zones the two can disagree by a day, and it is the
server that decides. See "Today" is the project's own date, below, for what
changes in 0.5.

To commit a past start *without* moving the task out of To Do, set the status back
to **To Do** after committing — the promote only fires on the write that sets the
date.

### Why a task in progress with no committed start is flagged

A task that has reached **In progress** or **Review** without a committed start
carries an amber **no committed start** chip on its Schedule row, and the same
advisory inside the [task detail
drawer](/features/schedule/editing/#task-detail-drawer). From 0.5 the row chip
will show as a warning icon with a **No committed start** tooltip, so the task
name stays readable; it will spell out its text only once you widen the Task
column.

A **Complete** task will not be flagged from 0.5: it has finished, so there is no
fix left to make. Its drawer will still say it is not on the timeline because it
finished without a committed start. In 0.4 the chip also appears on completed
tasks.

The flag is not about the task being late. It is about the dates being
**unfalsifiable**. Work is underway, so somebody made a real-world decision to
begin — but nothing on the task records what that decision was, so its Start
and Finish are pure CPM output that will move every time a predecessor moves.
There is no baseline to have been wrong about, and nothing to compare a slip
against. That is the specific case where "computed" stops being a harmless
default and starts costing you the ability to tell a plan from a rewrite of the
plan.

Summary tasks are excluded — their dates are rollups of their children, not a
committed start of their own.

### The two ways to clear it

The chip offers exactly two remediations, because there are exactly two honest
answers:

- **Set committed start** — accepts the CPM-computed start as the committed
  one. Use this when the task genuinely started when the schedule said it
  would; you are confirming the plan, not changing it. From here on, the date
  is a record, and later movement is visible as movement.
- **Move to To Do** — returns the task to **Not started**. Use this when the
  status was the mistake — the card was dragged early, or work was expected to
  begin and did not.

Pick by asking what actually happened in the world, not which one makes the
chip go away.

### When leaving a task uncommitted is right

Not every task needs a committed start, and committing every task is its own
failure mode — a schedule where every task carries a floor is a schedule that
can no longer compress, and the critical path stops telling you anything.
Leave a task on computed dates when its timing is genuinely derived: routine
work in the middle of a chain, tasks whose only real constraint is their
predecessor, anything not yet started.

Commit a start when there is a reason outside the network — a vendor arrives
that week, a gate is fixed, the work has begun. Those are the dates worth
defending; the rest should be free to move.

### The bar vs. the remaining-work window

Once a task is in progress, the schedule engine tracks two related but
different quantities, and the Schedule view is careful to keep them visually
separate:

- **The bar (and the Start/Finish columns)** show the task's **span** —
  where its work began (`scheduled_start`) through where it finishes
  (`early_finish`/`scheduled_finish` — the two are always the same date). The
  bar keeps its full planned length as work progresses; a **fill** grows
  inside it left-to-right as `% complete` rises, the same convention MS
  Project and most Gantt tools use.
- **`early_start`** (an engine-internal field, not shown on this view) is
  different: it names the *remaining-work window* — where the task's
  **unfinished** work would need to start, laid forward from today, to hit
  the same finish. For a task that hasn't started, or one that's finished,
  the two windows are identical. For a task in progress they diverge, and the
  divergence is informative: a 4-day task that's 83% done has roughly a day
  of remaining-work window left, even though its span — when the work
  actually began — may have started days or weeks ago.

Before this distinction existed, the bar was drawn from the remaining-work
window instead of the span. The visible effect was a bar that **shrank** as
progress was logged, rather than filling — a 4-day task at 83% rendered as a
single day, indistinguishable from someone having cut the estimate. The span
is what fixes that: the bar's length now reflects the real commitment, and
the fill is the only thing that moves as work advances.

The task detail drawer's **Duration** cell carries the same idea in numeric
form: the full estimate (`4d`) stays put, and a **"1d left"** qualifier chip
appears beside it once work is underway and the remaining window has shrunk
below the estimate — a property *of* the duration, not a second, disagreeing
date. A task that hasn't started, or one that's complete, shows no chip: there
is nothing left to qualify.

One consequence worth knowing: when a task's actual start is on record and
work has run long, its span can end up **longer** than its estimated
duration — an eleven-day span against a four-day estimate, say. That is not a
bug. It is the visible form of work taking longer than planned, and it is
exactly the situation the span exists to surface rather than hide.

## Scheduling before the project start

The project start date is the floor for the schedule: the critical-path engine does not plan a task to begin before it, with one exception described below. But the floor is elastic in the *earlier* direction. When you place a task on a date before the project start — by typing a date, creating the task, importing from MS Project, or writing through the API — TruePPM keeps the floor honest by **pulling the project start back to fit the task**, in the same change. The task lands where you put it, and the project boundary follows; nothing is silently clamped or discarded.

Only the earlier direction is automatic. Moving the project start *later* (past tasks that already begin before the new date) stays a deliberate Project Settings edit. Pulling the start earlier to fit a task needs only the permission to edit that task — the project boundary is treated as a derived artifact of its tasks — so it isn't gated behind project administration, and collaborators see the new start update in real time.

Because this lives at the API layer, every write path behaves the same way, including integrations and imports that set task dates directly.

The one exception is a task whose links are **all Start-to-Finish**. An SF link can require its successor to finish before the predecessor starts. If that predecessor opens the project, the successor belongs before the project start, and the engine puts it there. The project start date itself does not move. Only the task's computed dates sit ahead of it, and the Schedule draws the bar there. MS Project schedules the same case the same way. A data date after the project start still applies: remaining work is never scheduled before it. A data date on or before the project start does not hold the task. When a project has no status date, the data date is today, so on a project that starts in the future you see the placement the SF links compute. Once the project is underway, the data date holds the task whenever its SF anchor falls before it. A `planned_start` (SNET) on the task holds it wherever it falls, including on or before the project start, which is how the prompt options below place it ([#4635](https://gitlab.com/trueppm/trueppm/-/issues/4635)).

Two consequences to know about:

- **Adding a non-SF link restores the floor.** The exception covers only a task whose links are *all* SF. If you add an FS, SS or FF link to such a task, it returns to the project start, even when the new link would allow an earlier date on its own. Adding a link can therefore move a task later. This is tracked in [#4220](https://gitlab.com/trueppm/trueppm/-/issues/4220).
- **Moving such a task later, but not as far as the project start, changes nothing.** When a task already sits before the project start and you drag or nudge it later while it is still short of the start, TruePPM shows no prompt, saves nothing, and says so: saving that date would pull the project start to it. Dragging it *earlier* is your own edit and still opens the before-project-start prompt. Its options override the SF placement: each writes a `planned_start` on or before the project start, and that SNET holds the task. The same options on a *milestone* with no SF link, which a lead from its predecessor places before the project start, behave differently. The milestone is still shown on the project start, but the lags out of it are measured from where its links place it, not from the SNET, so its successors follow the links. Such a milestone's placement comes from its links, and an SNET before the start carries no information about when its successors can start ([#4635](https://gitlab.com/trueppm/trueppm/-/issues/4635)).

See [Scheduler conventions](/features/scheduler-conventions/) for the exact rule.

## When the server changes your date

The server owns every scheduled date. When you drag a bar or pick a milestone
date, the view shows your value immediately so the plan keeps up with you — but
the authoritative date comes back from the **CPM pass**, and it can differ. The
engine applies the project's real working calendar, including holiday
exceptions the browser never receives; a span you drop next to a shutdown week
will land somewhere you did not predict.

That difference is always shown, never applied silently:

- **A date you have just authored renders in *italic*** until the server
  confirms it.
- **If the server lands on a different date**, the row keeps a `→ new date`
  marker and the value it replaced. The marker **stays until you acknowledge
  it** — you are never asked to spot the change yourself. Widen the Start or
  Finish column and the marker also shows the old date struck through.
- **A strip above the forecast bar reports "N dates changed"** and announces the
  recomputation to screen readers. **Show N changes** filters the outline down
  to just the changed rows; **Acknowledge all** clears the markers.
- **A change the server refuses** — permission, a lock, a validation error —
  is listed with the reason it gave and a **Retry**. It is never reverted
  without explanation.
- **A recalculation too large to itemize** — when one recalculation changes too
  many tasks to list, the **What moved and why** panel says how many tasks
  changed (dates or float) without listing them or giving causes.
- **Changes you could not receive live** — if live updates stopped reaching
  you (the connection dropped, or too much happened while you were away for the
  server to replay it), the Schedule reloads its dates. When that reload moves
  dates, the **What moved and why** panel says the schedule was reloaded and
  that those changes are not listed. It never guesses which tasks moved or why.
- **Dismissing the panel hides what is on it now, not what comes next.** A row
  that moves after you dismiss it, or a recalculation too large to itemize,
  opens the panel again.

The marker states the change as a fact — *"Finish moved Oct 13 → Oct 16"* — and
adds a reason only where one can be proven from the project's work week (*"Oct
13 is not a working day"*). When the move came from a holiday, a dependency
cascade, or a constraint, the strip says what changed but not why: the browser
is not told the cause, and a plausible-sounding guess would be worse than
silence. To see what was edited, open the task's
[change history](/features/change-history/). It does not record dates the engine
recalculates, so it cannot say why a cascade moved one. From 0.5,
[Why these dates](#ask-the-schedule-what-sets-a-date) will show what sets the
date now.

Only dates **you** authored are marked. A teammate's edit arriving over the
live channel updates the plan as it always has — see
[Real-time collaboration](/features/real-time/).

### When the dates are out of date

:::note[Ships in 0.5]
In 0.4 a failed recalculation shows only as a CPM error on the status chip, and
only in a browser that was connected when it failed. A reload shows the old
dates with no warning.
:::

If a recalculation fails, the Schedule keeps the dates from the last one that
succeeded and says so: a **Schedule dates are out of date** banner sits above
the plan, and the status chip in the toolbar shows a CPM error. The banner is
stored on the project, so it is still there after a reload, on a later visit,
and for teammates who were not connected when the recalculation failed. Every
role sees it.

Project Admins and Owners also see the reason the engine gave, for example the
link it could not schedule, so they can fix it. Other roles are told that a
project admin can see why it failed; the reason can name tasks and their values,
so it is not shown to them.

The banner cannot be dismissed. It clears on its own once a recalculation
succeeds, for example after the link is fixed.

### What the preview shows while you drag

You do not have to drop a bar to find out what it costs. While a drag or a
keyboard reschedule is live, TruePPM paints **preview bars** — translucent
ghosts on every downstream task the move would shift, with a red frame and a
**CP** badge on any task the move puts onto the critical path. This works in
both directions: pulling a bar **earlier** shows the successors it pulls in with
it, and the milestone readout reports a date that moves closer just as it
reports one that slips. Work that has actually started stays where it started,
and a task with a committed **start no earlier than** date is never pulled back
through it.

A corner label reads *"Preview — server confirms on drop"*, because this is a
browser-side estimate and the CPM pass on drop is what decides. The estimate
steps on the project's own calendar — its working week and every holiday or
shutdown from the base calendar and any layered calendars — so a bar dragged
across a holiday previews the date the server will commit. At most ten
ghosts are drawn at once; beyond that a **+N more affected** count tells you the
blast radius is larger than what is on screen. Press **Esc** to back out with
nothing changed.

:::note[Ships in 0.5]
Stepping on the project's calendar lands in 0.5
([#4170](https://gitlab.com/trueppm/trueppm/-/issues/4170)). In 0.4 the preview
steps a plain Monday–Friday week: it does not know the project's holiday
exceptions or a custom working week, so near a shutdown it can be several days
out until the drop lands.
:::

**A bar whose dates come from recorded actuals will not move.** Once a task is
complete *and* carries a recorded actual start or finish, the scheduling engine
takes it out of network logic entirely — its actuals are the truth, and the
planned start is never consulted for it again. You can still grab such a bar,
and the drag says so while you hold it: *"Recorded actuals set this task's
dates — the drop won't move it."* Completion alone does not do this. A task
marked 100% with no recorded actuals is out of network logic too — the work is
done, so a predecessor slipping never moves it — but with no actuals to anchor
on it sits at the project start, or at its **start no earlier than** date when
that is later, held back so it never finishes after the data date. So it drags
normally: the drop becomes that committed start. A drop past the day the task
finished is saved too, but it does not move the bar: finished work can't be
waiting to start, so the task keeps its dates, and the start no earlier than date
applies only if the data date later moves past it. In 0.4 that drop draws a bar
that starts after it finishes; the fix ships in 0.5. It
is the actuals, not the checkbox, that freeze the dates. To
move a pinned task, change its actual dates in the task drawer's **Actual
dates** section — see [Recording and correcting actual
dates](#recording-and-correcting-actual-dates).

**The keyboard path draws the same line.** Pressing `r` (or `Shift`+`Enter`) on
a pinned task does not start a reschedule, and says why — the same sentence the
drag shows, announced to a screen reader. A task complete with no recorded
actuals starts a keyboard reschedule normally, exactly as it drags normally.

## Recording and correcting actual dates

Actual dates are the record of what happened, as opposed to the plan. TruePPM
stamps them for you on the transitions where the date is unambiguous, and gives
you one place to correct them when it got the date wrong — which it will, because
people update the board on Monday for work they finished on Friday.

### What TruePPM records automatically

| Transition | What is recorded |
|---|---|
| → **In progress** | **Actual start** = today, if none is on record yet |
| → **In review** | **Actual finish** = today, if none is on record yet |
| → **Complete** | **Actual finish** = today, if none is on record yet |
| **In review** ⇄ **Complete** | Nothing changes — the recorded finish is kept |
| Reopened out of In review or Complete | **Actual finish** is cleared |

**"Today" is the project's own date.** From 0.5, every rule on this page that reads
or records today — the recorded actual dates above, whether the change comes from the
app, the API or an external system's task sync; committing a start that has already
arrived; and the future-date ceiling below — will use the date on the project's
clock: the project's time zone (**Project settings → General**), else the workspace
time zone, else the server's. It is the same date the project's data date defaults
to, so a New York project updated at 10 pm will record that evening's date, not the
next day's UTC date, and a recorded date cannot land past the ceiling it is checked
against. A seed import checks its actual dates on the workspace's clock, because an
imported project has no time zone of its own until you set one.

:::note[Ships in 0.5]
In 0.4 these rules, like the default data date, use the server's date (UTC in the
shipped Helm chart). In the evening west of UTC, a status change can record
tomorrow's date as the actual start or finish.
:::

Two things about this table are deliberate and worth stating plainly, because both
look like omissions.

**Nothing ever invents an actual start.** A card taken straight to done without
ever passing through In progress has no start date to record, and stamping today
would collapse its bar to a single day. TruePPM leaves the field empty instead and
lets the scheduling engine derive the historical span backward from the finish. A
task with a finish and no start is a correct, complete record — not a gap to fill.

**In review records a finish; Complete does not overwrite it.** "In review" means
the work is done and awaiting sign-off, so the finish date is known at that moment.
Sign-off can come days later, and the date that matters is when the work finished,
not when somebody got round to approving it.

That second rule is the one that changes what a contributor's completion is worth.
Marking a task 100% moves it to In review, and before 0.4 that path recorded no
actual dates at all — so the highest-volume way work gets completed produced no
record of when it happened.

### Correcting a date yourself

Open the task drawer and expand **Actual dates** on the Details tab. Both fields
are ordinary date pickers; each change saves immediately and re-runs the schedule,
because an actual date moves where the task sits on the timeline.

Three rules apply, and TruePPM will tell you which one you hit:

- **Actual start cannot be later than actual finish.** Editing either field is
  checked against whatever the other one currently holds.
- **Neither date can be in the future.** The ceiling is the project's data date
  when that is set ahead of today, otherwise today — from 0.5, the project's today, as
  above.
- **Actual finish can only be set on a task that is in review or complete.** On a
  task still in progress the field is present but inert, and says so. This is not
  bureaucracy: the scheduling engine reads a recorded finish as "this task is
  done" and pins the task's dates to it, so a finish on a running task would show
  the work as complete on the timeline while the board still shows it in flight.
  Moving the task and setting the date in the same edit is fine — it is only a
  bare finish date on a running task that is refused.

If you can view a project but not edit it, the section shows the recorded dates as
plain text.

There is **no dialog on any completion path**. Marking a task complete inline,
dragging a card to Done, and bulk-completing a selection all behave exactly as they
did — none of them stops to ask you for dates. The drawer is the correction path,
and it is somewhere you go on purpose.
