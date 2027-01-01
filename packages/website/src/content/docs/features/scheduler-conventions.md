---
title: "Scheduler Conventions"
description: "Every modeling convention the CPM and Monte Carlo engine commits to — units, lag, constraints, links, progress, float, and sampling — with how each compares to MS Project and Primavera P6."
documentedFor: "0.5"
---

**This page is a reference for evaluators and library users** who need to know
whether `trueppm-scheduler` models their schedule the way they expect. Each table
row is one rule the engine implements today, and links to a short section with the
detail.

The **vs MS Project / P6** column says how far each rule has been compared:

- **Differs**: a schedule built in MS Project or Primavera P6 can come out
  differently here.
- **Same**: the convention matches. Where cases were checked against a saved MS
  Project file, the section lists them; a section that lists none records no such
  check.
- **Unverified**: nobody has checked what those tools do.
- **Not compared**: the rule describes this engine's own behavior, and the page
  makes no claim either way.

This page is the one list of these rules; the package README links here. Which of
these behaviors are independently verified, which are known defects and which are
deliberate limitations is on the
[Scheduler correctness ledger](/architecture/scheduler-correctness-ledger/). The
narrative for each rule lives on [CPM Scheduler](/features/scheduler/) and
[Monte Carlo](/features/monte-carlo/).

:::note[Ships in 0.5]
This page describes `main`, which will ship as 0.5. Each section has a
**Changed in 0.5** line where 0.4.0 behaves differently. On 0.4.0, also read the
`[0.4.0]` section of
[`CHANGELOG.md`](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/CHANGELOG.md)
and the package README at the `scheduler-v0.4.0` tag. The changes planned for 0.5
are the `[0.5.0a1]` and `[0.5.0a3]` entries there (`[0.5.0a2]` carries no library
change).

**Go deeper:** [#4458](https://gitlab.com/trueppm/trueppm/-/issues/4458),
[#4527](https://gitlab.com/trueppm/trueppm/-/issues/4527),
[#4601](https://gitlab.com/trueppm/trueppm/-/issues/4601),
[#4690](https://gitlab.com/trueppm/trueppm/-/issues/4690),
[#4697](https://gitlab.com/trueppm/trueppm/-/issues/4697),
[#4698](https://gitlab.com/trueppm/trueppm/-/issues/4698),
[#4703](https://gitlab.com/trueppm/trueppm/-/issues/4703),
[#4704](https://gitlab.com/trueppm/trueppm/-/issues/4704).
:::

## Units and calendars

| Rule | vs MS Project / P6 | Detail |
|------|--------------------|--------|
| Durations and three-point estimates count whole working days, and a sub-day duration or lag is rejected. | Differs | [Whole days](#whole-days) |
| `Calendar.hours_per_day` and `Calendar.timezone` change no computed date. | Differs | [Inert calendar fields](#inert-calendar-fields) |
| Lag counts calendar days, and the result always snaps forward to the successor's next working day. | Differs | [Lag](#lag) |
| With per-task calendars, a duration expands on the task's own calendar and lag is consumed on the successor's. | Same | [Task calendars](#task-calendars) |
| An FF or SF link across two calendars reads its anchor on the predecessor's calendar and places the finish on the successor's. | Unverified | [Task calendars](#task-calendars) |

### Whole days

- A sub-day duration or lag raises `InvalidScheduleInput`.
- MS Project and P6 schedule in hours.

**Go deeper:** [#826](https://gitlab.com/trueppm/trueppm/-/issues/826).

### Inert calendar fields

- Both fields round-trip through serialization.
- In MS Project, hours per day converts a day-denominated duration into working time.

**Go deeper:** [#4131](https://gitlab.com/trueppm/trueppm/-/issues/4131).

### Lag

- A lead (negative lag) follows the same rule. It never snaps backward.
- A weekend can therefore absorb a short lag or lead.
- MS Project counts lag in working time by default and treats elapsed days (`2ed`)
  as the opt-in. P6 counts lag on a working calendar.
- Whether lag should count calendar or working days is an open decision.

**Go deeper:** [#2534](https://gitlab.com/trueppm/trueppm/-/issues/2534), open
question [#2535](https://gitlab.com/trueppm/trueppm/-/issues/2535).

### Task calendars

For an FF or SF link between tasks on different calendars:

- A positive lag counts calendar days from the anchor and snaps forward to the
  successor's next working day.
- With no lag, the successor only has to reach the anchor in working time on its
  own week. A Monday-to-Friday task linked FF to a seven-day task that ends on
  Saturday finishes on Friday.
- A lead counts back from that zero-lag finish.
- Late dates and float invert the same rule.

The task-calendar model is the same as MS Project's. Where MS Project or P6 places
the finish of a zero-lag or lead FF/SF link across two calendars has not been
checked.

**Changed in 0.5:** 0.4 snaps a zero-lag or lead link forward on the successor's
calendar, so the task in the example finishes on the following Monday.

**Go deeper:** [ADR-0120](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0120-cross-project-dependencies-within-program.md),
[ADR-1574](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1574-ff-sf-links-across-calendars.md),
[#4639](https://gitlab.com/trueppm/trueppm/-/issues/4639).

## Links and constraints

| Rule | vs MS Project / P6 | Detail |
|------|--------------------|--------|
| All four link types (FS, SS, FF, SF) take a lead or lag. | Same | — |
| A zero-lag FF and a zero-lag SS on a whole-day Standard calendar reproduce the Start and Finish that MS Project saved for the same tasks. | Same | [Confirmed against MS Project](#confirmed-against-ms-project) |
| A task driven by an FF or SF link stays contiguous and is right-aligned on its pinned finish, so its start moves back. | Same | [FF and SF drive the finish](#ff-and-sf-drive-the-finish) |
| An SF link finishes the successor at the start of the predecessor's start day. | Same | [The SF anchor](#the-sf-anchor) |
| A task with an SF link may be placed before the project start. | Unverified | [Before the project start](#before-the-project-start) |
| A zero-duration milestone is an instant: driven by work it sits at the end of the driver's finish day, held by a floor at the start of that day. | Same | [Milestones](#milestones) |
| A milestone whose links put it before the project start is shown on the first working day, but its successors' lags still count from the earlier point. | Unverified | [Milestones at the project start](#milestones-at-the-project-start) |
| Recording an `actual_start` or `planned_start` on the day a milestone is shown moves nothing. | Unverified | [Milestones held by a floor](#milestones-held-by-a-floor) |
| Links into and out of a milestone are measured from its instant, not from a finish day. | Unverified | [Links into and out of a milestone](#links-into-and-out-of-a-milestone) |
| The only date constraint is start-no-earlier-than, set with `Task.planned_start` and snapped to the next working day. | Differs | [Constraints](#constraints) |
| An SS or SF link from a summary task is rejected with `InvalidScheduleInput`. | Differs | [Links from a summary](#links-from-a-summary) |
| An **FF or SF link into a summary task** is rejected the same way, from 0.5. | Unverified | [Links into a summary](#links-into-a-summary) |
| A data date or SNET on or before the project start moves nothing on a task with no SF link. | Not compared | [Data date and SNET before the start](#data-date-and-snet-before-the-start) |

### Confirmed against MS Project

The check is against a real MS Project export (`LinkTypes.mpp`), not only the
documented rule.

**Go deeper:** [#4323](https://gitlab.com/trueppm/trueppm/-/issues/4323).

### FF and SF drive the finish

- CPM is therefore not monotone in duration on a network with FF or SF links. A
  longer task can start earlier and pull an SS successor with it.

**Go deeper:** [#3806](https://gitlab.com/trueppm/trueppm/-/issues/3806) (decided: keep).

### The SF anchor

- With zero lag, the successor's last working day is the day before the
  predecessor starts.
- A positive lag counts from the predecessor's start itself, so a weekend just
  before that start cannot absorb it. A predecessor starting Monday with `SF+2d`
  finishes its successor on Tuesday.
- A lead counts back from the zero-lag finish, so a shorter lag never finishes
  the successor later.
- The rule is the same for a task predecessor and a milestone predecessor at the
  same instant, with one exception. A milestone held by a floor (an SNET, the
  data date or a recorded `actual_start`) on a day that follows non-working time
  links from the earliest midnight that is the same working-time point (Saturday
  00:00 for a Monday; see [Milestones held by a floor](#milestones-held-by-a-floor)).
  A positive lag out of it counts from there.
- With an SNET on Monday, `SF+2d`, `SF+3d` and `SF+5d` finish a successor of work
  on Tuesday, Wednesday and Friday, and a successor of the milestone on Monday,
  Monday and Wednesday. Held on a Tuesday, the two agree.

What has been checked against saved MS Project schedules:

- The zero-lag, ordinary-work case (`link_types_2013.py`, whose SF predecessor
  starts on a Tuesday).
- A positive lag, against four independently corroborated alignments
  (`task_links_cross_version.py`). They include a Monday start with a
  weekend-adjacent anchor, and all four agree with MS Project.
- One divergence remains. The engine counts lag in calendar days and snaps forward
  once, so a lag long enough to reach a second weekend from the anchor finishes one
  working day short of MS Project. All four alignments show it when their lag is
  raised past what the saved files used: the Monday-start case agrees through
  lag 6 and diverges at lag 7, and a mid-week start diverges as early as lag 3.
- The `#4333` fix is also pinned by a hand-built regression test,
  `test_sf_from_work.py`.
- No MS Project sample covers an SF link out of a milestone.

**Go deeper:** [#4145](https://gitlab.com/trueppm/trueppm/-/issues/4145),
[#4322](https://gitlab.com/trueppm/trueppm/-/issues/4322),
[#4327](https://gitlab.com/trueppm/trueppm/-/issues/4327),
[#4333](https://gitlab.com/trueppm/trueppm/-/issues/4333),
[#5094](https://gitlab.com/trueppm/trueppm/-/issues/5094),
[#2534](https://gitlab.com/trueppm/trueppm/-/issues/2534).

### Before the project start

- A predecessor on the project's first working day puts a zero-lag SF successor on
  the working day before it.
- The task's project-start floor is the earlier of the project start and the place
  its SF links put it. Those links already hold it there, so the project start
  never holds back a task with an SF link.
- Its other links still apply, so a binding FS, SS or FF lead can also place it
  before the project start.
- A task with no SF link keeps the project-start floor, so its leads stay floored.
- A data date or `planned_start` after the project start, and a recorded
  `actual_start`, hold every task.
- The data date is compared with the project start as a calendar date. One after
  it holds every task even when it lands on the project start's first working day
  on the task's calendar: a Tuesday data date holds an SF-linked task on a
  Tuesday-to-Saturday calendar in a project that starts on Monday.
- A data date on or before the project start holds nothing, SF-linked tasks
  included.
- A `planned_start` on an SF-linked task holds it wherever it falls, even before
  the project start, because it can only hold the task later than its links place
  it. The Schedule's "snap to project start", "move project start" and "start at
  the earliest" options write exactly such a `planned_start`.
- A shorter lag never finishes work later.
- On a network of tasks with work, adding an FS, SS or FF link that does not bind
  moves nothing. Adding an SF link can move its successor earlier, because it lifts
  that task's floor.
- A zero-duration milestone held only by the project start is an exception: its
  successors measure from its unfloored instant, so adding a link into it can move
  them.

A task whose links are all SF schedules ahead of the project start, as in MS
Project. For a task with mixed links, and for leads, whether MS Project or P6
floors it at the project start has not been checked.

**Changed in 0.5:** in 0.4.0 a data date after the project start that lands on its
first working day holds nothing, so an SF-linked task can be placed before it.

**Older releases:** 0.4.0b4 and earlier hold an SF-only task on the project's first
working day instead of placing it before the project start. Through 0.4.0b6, any FS,
SS or FF link on a task holds it at the project start even when the link does not
bind, so a shorter SF lag can finish work later.

**Go deeper:** [#4218](https://gitlab.com/trueppm/trueppm/-/issues/4218),
[#4220](https://gitlab.com/trueppm/trueppm/-/issues/4220),
[#4319](https://gitlab.com/trueppm/trueppm/-/issues/4319),
[#4635](https://gitlab.com/trueppm/trueppm/-/issues/4635),
[#5184](https://gitlab.com/trueppm/trueppm/-/issues/5184) (decided: the data date
always floors).

### Milestones

- When a lag places the milestone after a weekend or holiday, it is shown at the
  start of the next working day.
- A predecessor's recorded finish on a non-working day does not do this. It is read
  as the end of the last working day before it (see
  [Recorded dates on non-working days](#recorded-dates-on-non-working-days)), so the
  milestone is shown at the end of that day.

MS Project also moves an elapsed lag that ends on non-working time to the next
working time. That is confirmed for the work-driven case against a real export with
all 10 zero-duration milestones in a saved `.mpp` chain.

**Older releases:** 0.4.0b4 and earlier schedule a milestone as a one-day task and
place an SF successor one working day later.

**Go deeper:** [#4079](https://gitlab.com/trueppm/trueppm/-/issues/4079),
[#4173](https://gitlab.com/trueppm/trueppm/-/issues/4173),
[#4323](https://gitlab.com/trueppm/trueppm/-/issues/4323).

### Milestones at the project start

- The project start only bounds where a milestone is shown.
- A milestone with an SF link into it is shown where its links place it, even
  before the project start.
- The project-start floor alone never makes inserting a milestone into a
  finish-to-start link move anything.
- A data date or `planned_start` after the project start, and a recorded
  `actual_start`, still hold the milestone and every lag measured from it. A
  milestone held by one of those can move a successor later than the same link
  without it.
- A milestone held this way can keep zero total float and read as critical while
  its successors have slack, because slipping it loses the earlier point. It does
  so only when those successors are near enough to the project finish.
- A data date on or before the project start is the project-start floor, so it
  never moves a successor. The same holds for a `planned_start` on or before the
  start, unless the milestone has an SF link into it, where it holds the milestone
  as on any SF-linked task. A project that starts in the future, whose default data
  date (today) is before the start, therefore keeps every lag out of its kickoff
  milestones.

Passing the earlier point on to a floored milestone's successors has not been
checked against MS Project or P6.

**Older releases:** through 0.4.0b6, a milestone held at the project start measures
its successors' lags from the project start, not from the earlier point its
predecessors put it at.

**Go deeper:** [#4225](https://gitlab.com/trueppm/trueppm/-/issues/4225),
[#4635](https://gitlab.com/trueppm/trueppm/-/issues/4635).

### Milestones held by a floor

- A floor is the same point in working time as every midnight back to the close of
  the last working day before it: Saturday 00:00 for a Monday on a
  Monday-to-Friday week, and for a recorded Sunday `actual_start`, which is kept
  verbatim.
- A held milestone links from the later of its link and that earliest midnight. A
  milestone with no predecessor links from that midnight itself. So a predecessor
  that does not hold the milestone never changes what its successors measure from,
  and pinning a milestone on its shown late start never moves the finish.
- Slipping a predecessor never moves the milestone's successors earlier. This holds
  for an SNET, the data date and a recorded `actual_start`. Moving the project start
  later can still move them earlier.

The cost of this rule:

- A successor on a wider calendar can sit on the weekend before a Monday-floored
  milestone.
- A calendar-day lag out of the milestone, on any link type, counts from that
  Saturday. `M -FS+2cd-> B` with `M` held at Monday puts `B` on Monday, not
  Wednesday.
- An SS or SF lag out of it bounds its successor up to two working days earlier
  than the same link out of work starting that Monday (see
  [The SF anchor](#the-sf-anchor)).
- Recording a milestone's start on Monday instead of Sunday never moves its
  successors earlier.
- A lag out of a started milestone can count from before its recorded
  `actual_start`, and the successors of a completed (signed-off) milestone can sit
  on the non-working days before its recorded date.

**Changed in 0.5** (this note covers only the three changes listed here):

- In 0.4.0, a milestone placed at a midnight before the start of the day it is shown
  on (Sunday 00:00 shown on Monday, or a point before the project start) measures
  its successors' lags from the recorded day once it is closed, started
  (`actual_start`) or pinned (`planned_start`) on that day. The same happens when
  the data date is that day or a non-working day just before it. A lagged successor
  can then move up to two working days later, and the project finish with it.
- For a milestone closed while a predecessor is still open, the fix will depend on
  the caller handing back the previous run's link (see
  [Handing the link back](#handing-the-link-back)). A caller that hands back nothing
  will keep the old behavior.
- In 0.4.0 a floored milestone links from the floor itself unless its link already
  ties it, so a predecessor slipping into the tie can move the milestone's
  successors earlier by as many calendar days as the non-working time before the
  floor (two across a weekend).
- In 0.4.0 a floored milestone with no predecessor links from the floor itself.
  Adding a predecessor that does not hold it moves its lagged successors earlier,
  and pinning it on its shown late start (a Monday it reaches from the weekend
  before) can move the project finish. An SS or SF lag out of such a milestone held
  on a Monday counts from Monday; 0.5 will count it from Saturday. The same applies
  to a milestone marked complete with no actuals, which will link from the midnight
  it did live.

**Go deeper:** [#4690](https://gitlab.com/trueppm/trueppm/-/issues/4690),
[#4883](https://gitlab.com/trueppm/trueppm/-/issues/4883),
[#5055](https://gitlab.com/trueppm/trueppm/-/issues/5055),
[#5089](https://gitlab.com/trueppm/trueppm/-/issues/5089),
[#5094](https://gitlab.com/trueppm/trueppm/-/issues/5094).

### Links into and out of a milestone

A milestone's start and finish are one instant.

- A finish-to-finish link into a milestone places it exactly where the same
  finish-to-start link would.
- A lagged start-to-finish link places it on its anchor plus the lag (a positive
  lag counts from the predecessor's start itself).
- Neither is snapped as if the milestone had a finish day to land on.
- A finish-to-finish link out of a milestone measures a positive lag from the
  milestone's instant, the point a finish-to-start link measures from.
- With no lag, the successor only has to finish by the end of the working day
  before the milestone. A lead counts back from there, so a longer lead never
  finishes the successor later than a shorter one.

**Older releases:** through 0.4.0b6, a lagged finish-to-finish or start-to-finish
link into a milestone can place it a working day after the same finish-to-start
link. So can a zero-lag one whose predecessor finishes on a day that is
non-working for the milestone, such as a recorded Saturday finish. A
finish-to-finish link out of a milestone at the start of a day measures from the
end of the working day before it, so a weekend can absorb a lag after it. A
positive start-to-finish lag also counts from the end of the working day before the
predecessor's start, so a weekend just before a Monday start absorbs up to two days
of it.

**Go deeper:** [#4272](https://gitlab.com/trueppm/trueppm/-/issues/4272),
[#4273](https://gitlab.com/trueppm/trueppm/-/issues/4273),
[#4333](https://gitlab.com/trueppm/trueppm/-/issues/4333).

### Constraints

- There is no finish constraint, must-start-on, or as-late-as-possible.
- From 0.5, `planned_finish` will be a **deadline**: finish on or before the end of
  that day. It will never move an early date, the project finish or a Monte Carlo
  result. It lowers late dates, on the task and on everything that feeds it, so
  `total_float` goes negative when it cannot be met. In 0.4 the field is accepted and
  ignored.
- A deadline on a day the task's calendar does not work is read as the last working
  day before it. A milestone meets a deadline when the day it is shown on does.
- A deadline on or after the project finish changes nothing. One between the task's
  early finish and the project finish reduces its float, to zero at the least.
- A deadline on a summary applies to every leaf under it, and the tightest one wins.
  A completed task's deadline is ignored.
- A deadline more than 1,000 years before the project start is read as 1,000 years
  before it.
- The TruePPM API feeds a task's `deadline` into this field. Its own `planned_finish`
  request key is a different thing: a resize that is converted to a duration.
- The Rust/WASM engine, which is being retired, ignores `planned_finish`. Its late
  dates, floats and critical flags differ from Python's when a deadline binds.
- MS Project has eight constraint types plus deadlines. P6 has primary and
  secondary constraints.

**Go deeper:** [ADR-1049](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1049-schedule-constraint-types-b-lite-with-a-soft-deadline.md)
(the constraint types planned for 0.6); deadlines
are [ADR-1763](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1763-deadline-driven-negative-float.md).

### Links from a summary

- FS and FF links from a summary are expanded to its leaves.
- The rule belongs to the summary expansion step (`expand_summary_dependencies`),
  not to the CPM pass. The CPM pass has no summary concept and schedules every task
  it is given as a leaf.
- TruePPM runs the expansion before every schedule. A library user of
  `trueppm-scheduler` must call it first, or a phase row is scheduled as an
  ordinary task, with no error. From 0.5 a library user can instead set
  `Project.children_map`, which `schedule()` and `monte_carlo()` apply themselves.
- TruePPM refuses to create such a link. It also refuses the indirect route: a
  structural edit that would make a task driving such a link a summary (indent,
  outdent, reparent, create under it). An import (MS Project, CSV/Excel, template)
  skips the link and lists it in its warnings.
- MS Project accepts any link type on a summary.

**Changed in 0.5:** in 0.4 the structural edits and imports store the link, and the
project then fails every recalculation.

**Go deeper:** [ADR-0370](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0370-reject-ss-sf-from-summary-tasks.md),
[#4830](https://gitlab.com/trueppm/trueppm/-/issues/4830).

### Links into a summary

- A summary finishes with its latest leaf, so fanning an FF or SF link out to every
  leaf would make each short leaf finish with the predecessor too.
- FS and SS links into a summary expand to its leaves.
- How MS Project treats these links has not been checked.

**Changed in 0.5:** 0.4 fans an FF or SF link into every leaf.

**Go deeper:** [#4437](https://gitlab.com/trueppm/trueppm/-/issues/4437).

### Data date and SNET before the start

- The data date (`status_date`) is compared with `start_date` as a calendar date.
- An SNET is compared after snapping to the task's calendar. A bound on or before
  the project's first working day is the project-start floor, so the engine treats
  it as that floor. Every task that takes the project start already has it. The
  places that leave it out (an SF-linked task, and the point a milestone's
  successors measure their lags from) do not get it back through it.
- So adding `status_date <= start_date` changes no task's dates, floats or the
  finish, and a `null` status date schedules exactly like one on the start.
- This matters because callers often default the data date to today. On a project
  that starts in the future that is a date before the start, and it would otherwise
  pull a free milestone's successors up to (start − today) days earlier.
- The data-date half applies to SF-linked tasks too, by decision: a sub-start data
  date could hold an SF-linked task that its link places even earlier, and it does
  not.
- An SNET on an SF-linked task is kept verbatim, even before the start. Snapping a
  task to the project start (or moving the start to it) writes exactly that SNET.
- A recorded `actual_start` is kept verbatim, because a fact may precede the plan.
- A data date or SNET after the start binds. A data date after the start binds even
  when it snaps to the project's first working day on the task's calendar: it holds
  an SF-linked task and caps completed work with no actuals like any other data
  date.

**Changed in 0.5:** 0.4.0 drops a data date after the start that snaps to the first
working day, and pulls a free milestone's successors earlier for a data date before
the start.

**Go deeper:** [#4635](https://gitlab.com/trueppm/trueppm/-/issues/4635),
[#5184](https://gitlab.com/trueppm/trueppm/-/issues/5184).

## Progress and actuals

| Rule | vs MS Project / P6 | Detail |
|------|--------------------|--------|
| A completed task (`actual_finish` set, or 100 percent) is pinned to its recorded dates, is out of network logic, and is never re-sampled in Monte Carlo. | Not compared | [Completed tasks](#completed-tasks) |
| A completed task with no `actual_finish` never finishes after the data date. | Not compared | [Completed without a finish](#completed-without-a-finish) |
| A completed milestone stays a milestone, and nothing about open work moves it. | Not compared | [Completed milestones](#completed-milestones) |
| Elapsed days are `floor(duration × percent_complete / 100)`, computed exactly on the percentage as written. | Not compared | [Elapsed days](#elapsed-days) |
| A link from a recorded actual date on a non-working day measures from the same working-time point as the nearest working day. | Unverified | [Recorded dates on non-working days](#recorded-dates-on-non-working-days) |
| An in-progress task schedules only its remaining work, forward from the data date. | Not compared | [Remaining work](#remaining-work) |
| An SS or SF link out of an in-progress task with an `actual_start` measures from that date. | Same | [Links from in-progress work](#links-from-in-progress-work) |
| An open task with no remaining work is placed as an instant, keeping its duration and percent complete. | Not compared | [Open work with nothing left](#open-work-with-nothing-left) |

### Completed tasks

- A completed task is pinned to its recorded dates verbatim, even when they fall on
  a non-working day.
- With no recorded actuals at all it is pinned too. Its full duration is laid out
  from the project start, or from its `planned_start` when that is later, and no
  predecessor moves it. Its predecessors' float is therefore measured without it,
  and it still drives its own successors.

**Go deeper:** [ADR-0136](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0136-completed-task-full-duration-span.md),
[#4343](https://gitlab.com/trueppm/trueppm/-/issues/4343),
[#4433](https://gitlab.com/trueppm/trueppm/-/issues/4433),
[#4525](https://gitlab.com/trueppm/trueppm/-/issues/4525).

### Completed without a finish

- With no actuals at all, when the laid-out span would run past the data date, the
  task is laid back to finish on the data date (the working day before it, when the
  data date is not a working day). It keeps its full duration even if that starts it
  before the project start.
- Recording no actuals therefore never slips the schedule further than recording an
  `actual_finish` on the data date would.
- A data date on or before the project start changes nothing. One after it caps the
  task even when it lands on the project start's first working day: with the week
  after a Monday 03-02 start closed, a data date of Friday 03-06 or Monday 03-09
  finishes a 3-day completed task by the data date, not on 03-09 to 03-11.
- With a recorded `actual_start` but no `actual_finish`, the task is laid out over
  its full duration from that start and capped the same way. It keeps its recorded
  start: only its finish moves back to the data date. Its successors sit exactly
  where recording an `actual_finish` on the data date would put them, and its bar is
  shorter than its duration.
- When no working day lies between the recorded start and the data date (a Saturday
  start read on the Sunday), the finish is the recorded start's own day.
- An `actual_start` after the data date is left as recorded.

**Changed in 0.5:** in 0.4 such a task, and its successors, can be pushed past the
data date.

**Go deeper:** [#4539](https://gitlab.com/trueppm/trueppm/-/issues/4539),
[#5043](https://gitlab.com/trueppm/trueppm/-/issues/5043),
[#5184](https://gitlab.com/trueppm/trueppm/-/issues/5184).

### Completed milestones

Where the milestone sits:

- With no actuals it is an instant at the start of its pinned day.
- With actuals it sits on its `actual_finish` day (else its `actual_start` day),
  `early_start` and `scheduled_start` included, even when an earlier `actual_start`
  is recorded.
- It sits at the start of that day, unless the last schedule recorded it at the end
  of that very day. Then it stays at the end, so work after it starts the next
  working day. The TruePPM API hands that back on every run; library callers pass
  `live_day_end_on`.

The sign-off pin is authoritative:

- Nothing about the predecessors is read for the milestone's edge of the day: not
  their actual finishes, links or lags, and not whether they are still open. So
  recording a later actual finish on a predecessor, correcting completed work,
  removing a link or changing a lag on a completed link never flips it.
- Nothing about open work's forecast is read, so no change to open work moves a
  completed task. Closing a milestone on the day it was forecast keeps the edge of
  the day its successors measure from.
- Without a hand-back, a milestone that work finishing that day placed at the end of
  its day sits at the start of it once closed.

Lags out of a closed milestone:

- A calendar-day lag can still count from an earlier equivalent midnight, so a
  completed predecessor's change can move its lagged successors in the same
  direction as the change: a later finish or longer lag moves them later, an earlier
  finish or shorter lag earlier.
- Once every predecessor is complete, a milestone shown at the start of a day may
  sit at an earlier midnight, such as Sunday 00:00 shown on Monday. Once closed it
  keeps linking from that midnight, read from its completed predecessors. That only
  picks which midnight equivalent to the pinned day a lag counts from, never an
  earlier one for a later predecessor finish.
- With a predecessor still open and no hand-back, the milestone links from the start
  of its recorded day, so closing it can move its lagged successors.

**Changed in 0.5:** from 0.5 the sign-off pin is authoritative. 0.4.0 also reads
the predecessors: for a milestone signed off on a Thursday, whose FS predecessor
finished that same day, 0.4.0 starts the successor on Friday and 0.5 starts it on
Thursday. The TruePPM API will hand a live milestone's end of day back from 0.5, so
closing a milestone moves nothing there.

**Go deeper:** [#4458](https://gitlab.com/trueppm/trueppm/-/issues/4458),
[#4690](https://gitlab.com/trueppm/trueppm/-/issues/4690),
[#4703](https://gitlab.com/trueppm/trueppm/-/issues/4703),
[#4740](https://gitlab.com/trueppm/trueppm/-/issues/4740),
[#5017](https://gitlab.com/trueppm/trueppm/-/issues/5017).

#### Handing the link back

A caller can remove the earlier-midnight reading by handing back what its previous
run reported.

- Pass the previous `milestone_link_on` as `live_link_on`. The closed milestone then
  links from that midnight, clamped into the recorded day and the non-working run
  before it. A change to a completed predecessor's lag or recorded finish moves none
  of its successors, and signing off on the shown day keeps the live midnight.
- Pass `milestone_link_at_day_end` as `live_link_at_day_end` with it. That edge is
  read on the project start's day: a milestone the project start alone holds is
  shown at the start of that day but can link from the end of an earlier one, and a
  milestone linked from it with no lag takes that edge.
- With `live_link_on` alone, closing a milestone that only the project start holds
  can still move a milestone linked right after it, from the end of one working day
  to the start of the next.
- On the project start's day the hand-back is not clamped below, since the project
  start only bounds where a milestone is shown. A milestone with an SF link into it
  takes no project-start reading, so its hand-back is clamped as on any other day.
- The clamp applies only where the hand-back is read. `milestone_link_on` returns
  the hand-back unchanged, so moving the project start off the milestone's recorded
  day and back restores its successors.
- The TruePPM server passes the hand-back. The web client's drag preview and offline
  recompute do not, so until the server reconciles they can place such a lagged
  successor up to two working days from the server's date.

**Go deeper:** [#5089](https://gitlab.com/trueppm/trueppm/-/issues/5089),
[#5407](https://gitlab.com/trueppm/trueppm/-/issues/5407) (awaits confirmation of
this sign-off reading),
[#5535](https://gitlab.com/trueppm/trueppm/-/issues/5535).

### Elapsed days

- The percentage is read as the decimal it prints as (its shortest round-trip form,
  Python's `repr`), so 18.4 means 18.4 rather than the stored double `18.39999…`.
  18.4% of a 375-day task is 69 days done.
- With `x = duration × P / 100`, elapsed is the nearest whole day when `x` is within
  1e-9 days of it, and `floor(x)` otherwise. The tolerance covers percentages derived
  as `100 × k / n`, which print as a repeating decimal cut at 17 digits
  (`11.11111111111111` for 1 of 9 days) and would otherwise count one day fewer
  about half the time.
- Below 100%, elapsed is capped at `duration − 1`, so an in-progress task keeps at
  least one day of remaining work.
- Monte Carlo and `perturb_task_duration` use the same rule.

**Changed in 0.5:** 0.4 computes `int(duration * pct / 100.0)` in floating point.
That is exact for whole-number percentages but can floor a day short on a
fractional one: a 375-day task at 18.4% counts 68 days, and a stored 1-of-9-days
percentage counts none. Whole-number percentages schedule exactly as before.

**Go deeper:** [#5034](https://gitlab.com/trueppm/trueppm/-/issues/5034).

### Recorded dates on non-working days

- "Non-working" means non-working on the calendar of the task that holds the date.
- A non-working `actual_finish` is read as the end of the last working day before
  it, and a non-working `actual_start` as the start of the next working day.
- This holds for all four link types at every lag, for in-progress and completed
  work, on the project calendar and on a per-task calendar.
- On a Monday-to-Friday week, recording completed work as finished on Saturday or
  Sunday places every successor exactly where a Friday `actual_finish` does. A
  weekend `actual_start` places SS and SF successors where a Monday one does.
- The task's own dates are still shown verbatim.
- MS Project's absolute-time model may place a weekend finish's finish-to-finish
  successor on Monday.

**Changed in 0.5:** in 0.4 a link counts its lag from the recorded weekend day, so a
finish-to-finish successor of a Saturday finish lands on Monday instead of Friday,
and a lagged FS, SS or SF successor can land a working day earlier or later than its
weekday twin.

**Go deeper:** [#4332](https://gitlab.com/trueppm/trueppm/-/issues/4332),
[#4631](https://gitlab.com/trueppm/trueppm/-/issues/4631),
[#4702](https://gitlab.com/trueppm/trueppm/-/issues/4702).

### Remaining work

- Remaining work is `duration − elapsed` working days (see
  [Elapsed days](#elapsed-days)).
- It runs forward from the data date (`status_date`).
- It is floored at `actual_start`, which is kept unsnapped, and at the task's
  `planned_start`, which acts as "resume no earlier than". A `planned_start` after
  the data date holds the remaining work there, while `scheduled_start` stays on
  `actual_start`.
- Dragging an in-progress bar on the Schedule writes exactly that `planned_start`.

**Go deeper:** [ADR-0132](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0132-data-date-aware-progress-forecasting.md),
[#5034](https://gitlab.com/trueppm/trueppm/-/issues/5034).

### Links from in-progress work

A start-to-start or start-to-finish link measures from when the task started, not
from where its remaining work starts.

- With a recorded `actual_start`, that is the date used, at any
  `percent_complete`, including 0% just after the task moves to in progress. It can
  differ from where the bar is drawn: a task with no progress yet still starts where
  its remaining work does.
- A status update that moves only the data date leaves the successor where it was
  until the data date reaches it, since the data date still holds every unfinished
  task.
- Because that start is history, the link sets no late date on the task and does not
  limit its free float.
- With no `actual_start` (progress entered as a percentage only), the link measures
  from the task's `early_start`, where remaining work resumes. It does not use
  `scheduled_start`: that bar start is the full duration counted back from the
  forecast finish, so a longer task at the same percentage would read an earlier
  start and move its successors, or the finish, earlier.
- Because `early_start` moves when the remaining work slips, that link still bounds
  the task's late dates and free float, and a data-date-only update moves the
  successor too.
- Tasks created already in progress, MS Project imports without `<ActualStart>`, and
  `PATCH {actual_start: null}` all leave `actual_start` null. Record it to have the
  link measure from when the work began.
- An open task with no remaining work and no recorded start links from its instant.
- Either way the link is reported as the successor's driving link when it holds the
  successor.
- Finish-to-start and finish-to-finish links measure from the forecast finish.

MS Project and P6 also measure from the predecessor's actual start once it has one.
MS Project records an actual start as soon as progress is entered, so it has no
percentage-only case to compare.

**Changed in 0.5:** in 0.4 the link measures from `scheduled_start`.

**Go deeper:** [ADR-0132 §2a](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0132-data-date-aware-progress-forecasting.md),
[#4523](https://gitlab.com/trueppm/trueppm/-/issues/4523),
[#5182](https://gitlab.com/trueppm/trueppm/-/issues/5182); keeping the credit for
progress with no start is
[#5208](https://gitlab.com/trueppm/trueppm/-/issues/5208).

### Open work with nothing left

- The flag is `Task.zero_remaining`, set by `perturb_task_duration` when a pull-in
  uses up the remaining work.
- The task is placed as an instant like a milestone, so FS and FF links out of it
  measure from that instant. SS and SF links keep measuring from its recorded
  `actual_start`, or from the instant when none is recorded.
- A bigger pull-in therefore never finishes later than a smaller one on any link
  type.
- The flag is ignored on a completed task and a milestone.

**Changed in 0.5:** the flag ships in 0.5.

**Go deeper:** [ADR-1474](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1474-open-work-with-no-remaining-work.md),
[#4819](https://gitlab.com/trueppm/trueppm/-/issues/4819),
[#5182](https://gitlab.com/trueppm/trueppm/-/issues/5182).

## Float and output

| Rule | vs MS Project / P6 | Detail |
|------|--------------------|--------|
| `total_float` is the working days from early start to late start, negative when a deadline cannot be met, and `is_critical` means zero float or less on a task that is not complete. | Not compared | [Total float](#total-float) |
| `critical_path` lists every critical task in topological order, not a single chain. | Not compared | [The critical path list](#the-critical-path-list) |
| Float stops where a slip would move the shown project finish. | Not compared | [Where float stops](#where-float-stops) |
| `free_float` inverts all four link types against each successor's early date, capped at total float and never below zero. | Same | [Free float](#free-float) |
| A summary row's float is the tightest among its incomplete leaves, and it is critical when any incomplete leaf is. | Not compared | [Summary float](#summary-float) |
| A summary's finish sits at the start of its day only when every leaf finishing that day does. | Not compared | [Summary finish edge](#summary-finish-edge) |
| The project-level tightest float is taken over incomplete leaf tasks. | Not compared | [Project float](#project-float) |
| The order of `ScheduleResult.tasks` is unspecified, so look tasks up by `id`. | Not compared | [Task order](#task-order) |
| A finish is reported as the day it is shown on plus which edge of that day, not as an instant. | Not compared | [Shown days](#shown-days) |

### Total float

- Critical means `total_float <= 0` and not complete. A completed task has zero float too, but is never critical.
- Float is negative only when a deadline on the task, or on a task it feeds, cannot be
  met: `-3` is three working days behind. A task with no deadline downstream never has
  negative float. Deadlines ship in 0.5; in 0.4 float is never negative.
- The rule holds for milestones because a milestone's late start is shown the way
  its early start is.
- A milestone at the start of a day whose float runs to a non-working midnight (such
  as Saturday 00:00, reached through a calendar-day lag, the data date or a
  non-working `actual_start`) shows its late start on the next working day (the
  Monday), not the Friday before. Saturday 00:00 and Monday 00:00 are the same point
  in working time, and pinning the milestone to that Monday moves nothing.
- That late start is the latest the milestone can start when the milestone itself is
  held there. When a predecessor is what places it on that Monday, the finish can
  still move. In `P -SS-> M -FS+3cd-> S` with a finish of Tuesday 03-16, holding M on
  Monday 03-15 with `planned_start` leaves the finish where it is, but holding P on
  Monday 03-15 puts M at Monday 00:00 and moves S to Thursday 03-18 and the finish
  by two working days, because the calendar-day lag then runs from Monday rather
  than Saturday.
- A milestone whose float stops early because a milestone linked after it with no
  lag works a narrower week (see [Where float stops](#where-float-stops)) shows its
  late start on the day its float stops: the start of Thursday when that milestone
  works Monday to Thursday and the project finishes on a Friday.

**Changed in 0.5:**

- In 0.4 a milestone whose float runs to a non-working midnight shows its late start
  on the Friday, one working day short of its `total_float`.
- In 0.4 the narrower-week milestone shows its late start and `total_float` running
  to the Friday. From 0.5, both will be a working day shorter.
- In 0.4.0 a task's late finish is measured on its own calendar, so a task on a
  wider week than the finishing milestone (seven-day work beside a Monday-to-Friday
  milestone shown Monday) can report less float than it has, and be marked critical.
  One on a narrower week can report float that, used, moves `project_finish`. A
  lagged link into a milestone that lands in a calendar closure can understate float
  the same way.
- In 0.4.0 the cap on a milestone reached at the start of a day reads only that
  milestone's calendar, so a predecessor can report float that moves the finish once
  a zero-lag milestone after it is shown on a later day of its own week.

**Go deeper:** [#4436](https://gitlab.com/trueppm/trueppm/-/issues/4436),
[#4526](https://gitlab.com/trueppm/trueppm/-/issues/4526),
[#4528](https://gitlab.com/trueppm/trueppm/-/issues/4528),
[#5092](https://gitlab.com/trueppm/trueppm/-/issues/5092),
[#2535](https://gitlab.com/trueppm/trueppm/-/issues/2535) (calendar or working-day
lag, still open).

### The critical path list

- Its last entry is not necessarily the task that sets `project_finish`: a critical
  task can have successors that all carry float.
- Two rules produce that. A milestone held at the project start can read as critical
  while its successors keep slack. A calendar-day lag across a weekend lets a
  successor slip a working day that the task before it cannot.
- Among critical tasks, the latest `early_finish` is `project_finish` when any live
  task decides the finish.
- `critical_path` is empty when completed work holds the finish, including in a
  project where every task is complete.

**Go deeper:** [#4174](https://gitlab.com/trueppm/trueppm/-/issues/4174),
[#4183](https://gitlab.com/trueppm/trueppm/-/issues/4183),
[#4281](https://gitlab.com/trueppm/trueppm/-/issues/4281).

### Where float stops

- When the project ends at the end of a day (work finishing Friday), a milestone
  placed at the start of a day, by an SS link from work or by a floor, can slip only
  to the start of that Friday. One more day puts it at the start of Monday and moves
  `project_finish`.
- An FS predecessor places the same milestone at the end of a day, so it keeps its
  float up to the finish. That holds when `project_finish` is a non-working day too
  (a completed task finishing on a Sunday): the milestone can slip to the end of the
  Friday before it.
- When a milestone at the start of a day sets the finish, anything may end as late
  as the start of the day that milestone is shown on, whatever calendar it works on.
  Beside a milestone shown at the start of Monday, a task on a seven-day week can
  finish on the Sunday before it, and its float runs to that Sunday.
- A milestone linked to another with no lag puts it on the same midnight and passes
  on its edge of the day, and each is shown on a day its own calendar works.
- The edge passed on is the one the milestone has where a slip puts it, not where it
  sits at its early dates. A chain shown at the start of Monday at its early dates is
  shown at the end of Monday once a slip pushes the lag to Tuesday 00:00, and the
  slip stops only where that end of day would pass the finish.
- Float stops where any milestone in that chain would be shown past the finish: a
  milestone at the start of Friday can be followed by one on a Monday-to-Thursday
  week, which is then shown on Monday.
- An SF link into a milestone places it the way an FS link does, and its
  predecessor's float stops at the same point.
- None of this stops float short of a started milestone's recorded `actual_start`,
  even on a non-working day: that start holds the milestone on its own day, so a
  predecessor can slip up to it without moving anything.

**Changed in 0.5:** see [Total float](#total-float).

**Go deeper:** [#4174](https://gitlab.com/trueppm/trueppm/-/issues/4174),
[#4183](https://gitlab.com/trueppm/trueppm/-/issues/4183),
[#4344](https://gitlab.com/trueppm/trueppm/-/issues/4344),
[#4431](https://gitlab.com/trueppm/trueppm/-/issues/4431),
[#4436](https://gitlab.com/trueppm/trueppm/-/issues/4436),
[#4526](https://gitlab.com/trueppm/trueppm/-/issues/4526),
[#4677](https://gitlab.com/trueppm/trueppm/-/issues/4677),
[#5229](https://gitlab.com/trueppm/trueppm/-/issues/5229).

### Free float

- A task with no live successor falls back to its total float (zero when a missed
  deadline makes that negative), and completed successors are skipped.
- Across a lead or a calendar-day lag, free float can read short of the slip that
  would first move a successor. A 7-day task from a Monday, with a `-2cd` lead into a milestone,
  can read zero and still slip one day without moving it.
- A slip that leaves a milestone on the same midnight but changes the edge of the day
  it is shown on still moves it. When a milestone sits at the end of Wednesday and an
  SS link would place it at the start of Thursday, the same instant, free float
  through that link stops a day short.
- The slipping milestone keeps the edge it is shown at. One shown at the start of the
  project's first day, though a lead links it from the end of an earlier day, slips
  to the start of the next one, so where a successor already occupies that midnight
  at the end of the day before, its free float stops a day short too.
- A successor whose recorded `actual_start` falls on a non-working day is anchored on
  the next working day, so a link reaching only the working day before it neither
  reads zero free float nor drives it. The same anchor bounds how far a milestone
  between them may move.

**Changed in 0.5:** in 0.4 the milestone at the project's first day reads a day of
free float that slipping it does not have.

**Go deeper:** [#1828](https://gitlab.com/trueppm/trueppm/-/issues/1828),
[#4183](https://gitlab.com/trueppm/trueppm/-/issues/4183),
[#4332](https://gitlab.com/trueppm/trueppm/-/issues/4332),
[#4345](https://gitlab.com/trueppm/trueppm/-/issues/4345),
[#5227](https://gitlab.com/trueppm/trueppm/-/issues/5227).

### Summary float

- This covers `roll_up_summary` and the API's summary write-back.
- A completed leaf is left out of both readings: its zero float comes from being
  pinned to its recorded dates, not from a lack of slack. A phase holding finished
  work reports the slack of the work still open in it.
- A summary whose leaves are all complete reads like a completed task: zero float,
  not critical.

**Changed in 0.5:** in 0.4.0 a completed leaf's zero float counts, so any summary
holding finished work shows zero float while not marked critical.

**Go deeper:** [#5183](https://gitlab.com/trueppm/trueppm/-/issues/5183).

### Summary finish edge

- The start-of-day leaves that count are milestones, or open tasks with no remaining
  work at the start of their day. Any other leaf finishing on that day makes it the
  end.
- `roll_up_summary` states the edge as `summary_at_day_end`. A summary's
  `milestone_at_day_end` is always `False`.
- The API reads it for a phase's baseline variance, drift and baseline capture, and
  leaves the finish day out of a phase's or program lane's working-day duration when
  the finish is its start. A phase held to Monday by a lagged or date-constrained
  gate therefore reports the same slip as the gate, and no day of work on Monday.

**Changed in 0.5:** in 0.4 every summary finish is read as the end of its day, so
such a phase reports a one-day slip and is one day too long.

**Go deeper:** [#5442](https://gitlab.com/trueppm/trueppm/-/issues/5442).

### Project float

- This covers the forecast snapshot's `total_float_days` and the schedule print
  export's **Float** figure.
- Finishing one task does not make the project read zero days of slack.
- A fully complete project records zero float in the snapshot, and the print export
  says *all work is complete*.

**Changed in 0.5:** in 0.4.0 both read zero once any task is complete.

**Go deeper:** [#5205](https://gitlab.com/trueppm/trueppm/-/issues/5205).

### Task order

Never read a task by its position in `ScheduleResult.tasks`.

**Go deeper:** [#1862](https://gitlab.com/trueppm/trueppm/-/issues/1862).

### Shown days

- `ScheduleResult.project_finish` and a milestone's `early_finish` are the day the
  finish is shown on. `milestone_at_day_end` says which edge of that day it is.
- The end of a Friday and the start of the following Monday are the same point in
  working time, so the shown day can move across a weekend or holiday while the
  working-time finish does not.
- To measure a slip, compare in working time and read a start-of-day milestone finish
  as the end of the working day before it. Never subtract two shown days.
- TruePPM measures a finish shift this way everywhere it reports one: the project
  end-date shift notification, the activity feed, the milestone forecast digest and
  sprint bridge card, what-if, the cross-project sprint-boundary check, baseline
  drift (activity feed, the overview's "Slipped vs baseline" list, a task's Baseline
  tab and a closed sprint's milestone slip), the milestone rollup variance, the
  program rollup's baseline and schedule variance, and every Monte Carlo delta
  (`delta_vs_cpm`, added time as `risk_premium_days`, run to run in the forecast
  history, and what-if).
- A task's `schedule_variance_days` (actual finish vs baseline) and
  `baseline_finish_variance_days` (forecast finish vs baseline, the baseline chip on
  a board card and in the task drawer) are measured the same way.
- A baseline or Monte Carlo run recorded before TruePPM kept the edge of the day is
  read as the end of its day.
- Monte Carlo percentiles carry the same reading (see
  [Percentile edges](#percentile-edges)).

**Go deeper:** [#4178](https://gitlab.com/trueppm/trueppm/-/issues/4178),
[#4203](https://gitlab.com/trueppm/trueppm/-/issues/4203),
[#4204](https://gitlab.com/trueppm/trueppm/-/issues/4204).

## Monte Carlo

| Rule | vs MS Project / P6 | Detail |
|------|--------------------|--------|
| A three-point estimate samples a Beta distribution fitted to the classic PERT mean and standard deviation. | Differs | [The distribution](#the-distribution) |
| Every sampled duration is floored at the task's own `duration`. | Differs | [The plan is the floor](#the-plan-is-the-floor) |
| On a zero-duration task, a draw under half a day rounds away and a larger one is simulated as work. | Unverified | [Zero-duration tasks](#zero-duration-tasks) |
| Sampled durations are continuous, and a run's finish is shown on the day its work ends in. | Unverified | [Fractional finishes](#fractional-finishes) |
| No percentile precedes the CPM finish on a network built only from FS and SS links. | Not compared | [Percentiles and CPM](#percentiles-and-cpm) |
| P50, P80 and P95 are ranked by each run's working-time finish. | Not compared | [Ranking](#ranking) |
| With mixed calendars, each percentile is also held to the days the runs are shown on. | Not compared | [Mixed calendars](#mixed-calendars) |
| A fixed `seed` reproduces percentiles on the same numpy and `trueppm-scheduler` versions. | Not compared | [Reproducibility](#reproducibility) |
| Each task draws from its own random stream, keyed by the seed and the task's id. | Not compared | [Per-task streams](#per-task-streams) |
| Percentiles are linear interpolation over all runs, so use a few hundred runs before quoting P95. | Not compared | [Precision](#precision) |
| `p50`, `p80` and `p95` are shown days, each with a flag for which edge of that day it is. | Not compared | [Percentile edges](#percentile-edges) |
| From 0.5, a task is critical in a run when any slip of it moves that run's project finish. A deadline does not count. | Not compared | [Critical in a run](#critical-in-a-run) |

### Critical in a run

- From 0.5, the criticality index will be the share of runs in which this holds.
- Slack is counted to the run's project finish, through the same links, lags and calendars
  that placed the run. A task whose lag lands across a weekend can have none although its
  successor still has some.
- `is_critical` from `schedule()` also counts a deadline. The two agree on a project
  without deadlines whose durations do not vary.
- A milestone is compared in working time, not by the day it is shown on.

**Go deeper:** [the measures](/features/scheduler/#criticality-ssi-and-cruciality),
[ADR-0140](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0140-schedule-forecast-sensitivity.md),
[#4134](https://gitlab.com/trueppm/trueppm/-/issues/4134).

### The distribution

- The fit is by method of moments to the PERT mean `(O + 4M + P) / 6` and σ
  `(P − O) / 6`.
- This is not the λ=4 Beta-PERT that @RISK and Primavera Risk Analysis default to.
  Both have the same mean, but on a symmetric estimate the band here is about 12%
  narrower, so P80 and P95 land slightly earlier. On an estimate whose most-likely
  value sits at one end, the band is wider.
- Neither MS Project nor P6 samples on its own.

**Go deeper:** [ADR-1245](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1245-pert-sampler-moment-fit-convention.md),
[#4133](https://gitlab.com/trueppm/trueppm/-/issues/4133).

### The plan is the floor

- The optimistic tail below the plan is not expressed. To model finishing early,
  lower `duration`.
- Risk tools sample the whole estimate.

**Go deeper:** [#3765](https://gitlab.com/trueppm/trueppm/-/issues/3765).

### Zero-duration tasks

- The decision is made run by run. "Sampled" covers a three-point estimate and story
  points on the velocity path.
- A draw under half a day is the instant the CPM pass places, links and lags
  included, and hands no fraction on to the work after it. An O=0, M=0, P=1 estimate
  leaves P50 on the CPM finish (the triple `(0, 0, 1)`). Three 0.2-day draws in a chain therefore cost
  nothing, although they add up to 0.6 of a day of work.
- A larger draw is simulated as work. With no recorded start, it behaves like a task
  of that length with the same link. A started zero-duration task can differ from a
  started real task.
- On a network with FF or SF links a work-sized draw can back-solve a start, so a run
  can finish before CPM. This is a documented exception, the same one as a story
  behind an FF or SF link: a task with an FF or SF link in, a start derived backward
  from its finish, and an SS or SF successor inheriting that start. It does not occur
  on FS/SS-only networks.
- No MS Project or P6 sample covers this.

**Changed in 0.5:** in 0.4 every run charges such a task at least one working day.

**Go deeper:** [#4698](https://gitlab.com/trueppm/trueppm/-/issues/4698),
[#4822](https://gitlab.com/trueppm/trueppm/-/issues/4822),
[#5042](https://gitlab.com/trueppm/trueppm/-/issues/5042).

### Fractional finishes

- Work ending 0.3 of the way into a Monday finishes on Monday (`ceil(offset) - 1`).
- A link carries the fraction, unless its lag lands the successor on a day it does
  not work, in which case the successor starts when its next working day begins.
- That exception covers FS and SS links only. An FF or SF link carries the fraction
  without testing where the lag lands: an FF bound only moves within the day it
  snapped to, and an SF bound whose lagged point lands in non-working time can read
  up to a day late, never early.
- A milestone after such work sits at that point in working time, shown at the end of
  its day.
- A run with no spread reproduces the CPM finish exactly.
- An interpolated percentile is read the same way, so one between two whole-day
  positions is shown on the later day.
- A zero-duration task with an estimate is exempt: its draws under half a day round
  away.
- Risk tools schedule in hours, so this has not been checked against them.

**Changed in 0.5:** in 0.4 the finish is read as the nearest day, and a lagged link
can lose another day. Upgrading moves seeded percentiles. On networks built from FS
and SS links no percentile lands before the CPM finish. Most percentiles move one
working day later, and lagged links can move them up to four working days later,
because the nearest-day reading can lose a day at each lagged link. In a few lagged
cases a percentile moves one working day earlier, because that reading can also add
a day at a lagged link. On networks with FF or SF links a percentile can also move
earlier.

**Go deeper:** [ADR-1245](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1245-pert-sampler-moment-fit-convention.md),
[#4697](https://gitlab.com/trueppm/trueppm/-/issues/4697).

### Percentiles and CPM

On an FF or SF network a percentile can land earlier than the CPM finish, because
CPM itself is not monotone there (see
[FF and SF drive the finish](#ff-and-sf-drive-the-finish)).

**Go deeper:** [#3806](https://gitlab.com/trueppm/trueppm/-/issues/3806).

### Ranking

- Where runs at the same position are shown on different days (the end of a Friday,
  the start of the Monday after it), each is shown on the day its rank lands on, with
  runs ordered by position and then shown day. It stays a quantile of the
  `distribution` in both directions.
- `p50_at_day_start`, `p80_at_day_start` and `p95_at_day_start` say which edge of
  the day each one is.
- A run whose finish is a start-of-day milestone ranks level with a run ending the
  Friday before it.
- Compare a percentile with the CPM finish, or with another run's, in working time.
- A completed milestone keeps the edge of its day here too. A project that ends on a
  closed milestone with no predecessor, one placed after work that finished on an
  earlier day, or one with an open predecessor, reads its percentiles as the start of
  that day, matching the CPM finish. The exception is a milestone last shown at the
  end of its day.

**Changed in 0.5:** in 0.4 such a finish is read as the end of its day, one working
day after the CPM finish. Upgrading can also change the duration-sensitivity index
of tasks in a project that has such a milestone, because runs are ranked by where
the milestone sits in working time.

**Go deeper:** [#4204](https://gitlab.com/trueppm/trueppm/-/issues/4204),
[#4601](https://gitlab.com/trueppm/trueppm/-/issues/4601).

### Mixed calendars

- At least the percentile's share of runs finish on or before it, and less than that
  share plus one run finish strictly before it.
- Working-time order alone cannot promise that, because a milestone waiting out one
  calendar's closure shares a working-time position with the day before the closure.
- A percentile that falls between two runs can still be shown on a day none of the
  tasks works (the end of a Friday when every task works Monday to Thursday). It lies
  between those two runs.

**Changed in 0.5:** in 0.4 runs are ranked by working-time position alone, so a
percentile can sit days from the same quantile of `distribution`.

**Go deeper:** [#5440](https://gitlab.com/trueppm/trueppm/-/issues/5440).

### Reproducibility

Upgrading either numpy or `trueppm-scheduler` can move seeded percentiles.

**Go deeper:** [#4099](https://gitlab.com/trueppm/trueppm/-/issues/4099).

### Per-task streams

- A task's draws depend only on the seed and its own inputs.
- Adding, removing or re-estimating one task leaves every other task's draws
  unchanged under the same seed, so a seeded what-if is a paired comparison.

**Changed in 0.5:** in 0.4 every task draws in turn from one shared stream, so an
estimate on one task moves the draws of unrelated tasks. Upgrading moves every
seeded percentile once.

**Go deeper:** [#5020](https://gitlab.com/trueppm/trueppm/-/issues/5020).

### Precision

- The interpolation is `numpy.percentile`'s, so a reading can fall on a day no run
  finished on, between two runs far apart.
- With `n` runs, a P*q* reading has more than `q × (1 − 1/n)` percent of runs on or
  before it, never fewer. At the default 10,000 runs that is within 0.01 points; at
  10 runs a P95 can have only 90% of runs on or before it.
- An exact midpoint between two runs (an even run count's P50 between two days) is
  read on the later day, not rounded half-to-even.

**Go deeper:** [#4540](https://gitlab.com/trueppm/trueppm/-/issues/4540).

### Percentile edges

- `MonteCarloResult.p50`, `p80` and `p95` are shown days, and `p50_at_day_start`,
  `p80_at_day_start` and `p95_at_day_start` say which edge of each.
- Compare a percentile with the CPM finish, or with another run's percentile, in
  working time.
- These are read-only properties over `MonteCarloResult.percentiles`, a
  `dict[int, Percentile]` of the levels that were computed
  (`Percentile(date=..., at_day_start=...)`), so `result.percentiles[80].date` equals
  `result.p80`.

**Go deeper:** [#4204](https://gitlab.com/trueppm/trueppm/-/issues/4204),
[#4514](https://gitlab.com/trueppm/trueppm/-/issues/4514).
