---
title: "Summary Tasks and WBS Rollup"
description: "Hierarchical task grouping with duration, date, and percent-complete rollup from children."
documentedFor: "0.5"
---

This is for anyone building or reading a project plan who wants to group related tasks into phases or deliverables. A **summary task** is a parent row in the Work Breakdown Structure (WBS) — the tree of phases and tasks that makes up the plan. A summary's duration, dates, and progress are computed automatically from its children; you never edit them directly on the summary itself.

![The Grid view of Migration Tooling in Outline mode: phases, owners, percent done, start and finish dates, durations, and predecessors, with critical-path rows highlighted](../../../assets/screenshots/grid.webp)

Use summary tasks to group related work into phases, deliverables, or work packages.

:::note[Ships in 0.5]
In the Grid's Outline mode, <kbd>Delete</kbd> or <kbd>Backspace</kbd> will delete the focused
row and everything under it, without asking first. The message that follows will offer
**Undo**, and <kbd>Cmd</kbd>/<kbd>Ctrl</kbd>+<kbd>Z</kbd> will do the same.
:::

## What rolls up

| Field | Rollup rule |
|-------|-------------|
| **Start** | Earliest start date among the children |
| **Finish** | Latest finish date among the children |
| **Duration** | Span from Start to Finish (working days, per the project calendar) |
| **% complete** | Duration-weighted average of the children's own percent complete |
| **Critical** | Marked critical if **any** task beneath it is on the critical path — the chain of dependent work driving the project's finish date (from 0.5, a task that misses a deadline is also critical) |

When a phase ends in a milestone that sits at the **start** of its day (a gate held to a Monday, with the last work done on Friday), that day holds no work, so the phase's duration will not count it, and its variance against a baseline will match the milestone's. This ships in 0.5; in 0.4 such a phase is one day too long and reports a one-day slip.

Summary tasks cannot hold resource assignments, time entries, or direct dependencies. Add those on leaf tasks; the rollup will update on the next scheduler run.

The write restriction above is strictest for a **phase** — a summary with a real task nested under it, as opposed to one whose only children are checklist [subtasks](/features/subtasks/). See [Phases](#phases) below for exactly what's locked, why, and how the two cases differ.

## Phases

A **phase** is a summary task with at least one *structural* child — another
task, not a checklist subtask — nested under it in the WBS. It is not a field
you set: TruePPM never stores "this row is a phase" anywhere ([ADR-0293](/architecture/decisions/)).
The server derives it on every read, the same way it derives whether a row is
a summary at all, from whether the row has a real task beneath it in the tree.
Give a row a structural child — by indenting a task under it (`Alt` + `→`),
reparenting one onto it, or using **`+ Phase`** below — and it becomes a
phase; remove its last structural child and it stops being one.

This is the distinction that matters: a task broken into
[subtasks](/features/subtasks/) in its detail drawer is a summary (it has
children) but **not** a phase, because subtasks are checklist items, not
structural WBS children. It keeps its own assignee, status, and logged time
exactly as a leaf task does. Only a row with a real task nested under it in
the outline becomes a phase and picks up the locks below.

### What a phase cannot carry

A phase groups work. Its status and percent complete are computed from its
children. It has no three-point estimate (optimistic / most likely / pessimistic) or assignee of its own: those belong to the tasks
inside it, and nothing rolls them up. The API refuses to set any of these on a
phase, and refuses to let a checklist subtask be added straight into one:

| Write | Refusal message |
|---|---|
| `status` | "Phase status is rolled up from its children and cannot be set directly." |
| the [three-point estimate](/features/monte-carlo/#step-1--add-three-point-estimates-to-tasks) (`optimistic_duration` / `most_likely_duration` / `pessimistic_duration`) | "A phase has no three-point estimate of its own. Estimate the tasks inside it; a value left on the phase can only be cleared." |
| `assignee` | "A phase cannot be assigned. Assign the tasks inside it; an assignee left on the phase can only be cleared." |
| a logged time entry — manual, PATCH, or the running timer | "Time cannot be logged against a phase — it rolls up the logged time of its child tasks. Log against a leaf task instead." |
| adding a drawer subtask under a phase | "Phases group work — add tasks inside the phase, not subtasks." |
| `percent_complete` | the pre-existing summary-task lock above, unchanged |

A phase's status is computed from the status of the leaf tasks beneath it, at
any depth, and refreshed on every schedule recompute. Backlog leaves are ignored
unless every leaf is in the backlog. The phase is *Complete* when every other
leaf is complete, *In review* when the rest are complete or in review, *In
progress* when any leaf is underway or any leaf is complete, and *Not started*
otherwise. A successor of a completed phase is therefore no longer shown as
blocked, and the schedule-performance index counts leaf work only. Task
responses carry `status_source` (`derived` on a phase, `none` on an empty
container, `committed` on ordinary work) and `status_rollup_count` (how many
leaves the status was read from).

In the Grid and the task drawer a rolled-up status reads as derived: the pill is
dashed and carries the word "rolled up", screen readers hear "In progress,
rolled up from 4 tasks", and the drawer says "Rolled up from 4 tasks in this
phase. Not editable by anyone." There is no status control and no Mark complete
action on the row. A phase with no tasks shows an em dash instead of a status.

Each lock fires only when a write actually tries to *change* the locked
value — a PATCH that omits the field, or resends the value already stored,
still succeeds. Set the assignee and log time on the leaf tasks inside the
phase instead. This is enforced in the
API itself, so an MCP client or any other direct caller is refused identically
to the UI.

:::note[Ships in 0.5]
From 0.5, a three-point estimate or assignee that a task carried before it became
a phase will be removable: send `null` for the field. In 0.4 that write is refused.
:::

Each refusal above also carries a stable code (`phase_status_rollup_locked`,
`phase_estimate_rollup_locked`, `assignee_on_phase`, `time_log_on_phase`,
`subtask_on_phase`). From 0.5 it will be a `code` key beside the field-keyed
message, as listed in the
[error reference](/api/errors/#refusals-that-keep-their-field-keyed-body). In 0.4
only the message reaches the response, so match on the field name there.

### Adding a phase

The **`+ Phase`** button next to `+ Item` and `+ Milestone` inserts a new
summary row at the insertion point and creates its first task inside it in
the same action, so a phase is never left empty. With a task row focused
instead, the same button turns *that* row into a phase by adding a new first
task inside it — its label states which of the two it is about to do. The
keyboard shortcut is `⌥⌘P` (`Ctrl+Alt+P` on Windows and Linux) and works
either way, regardless of whether the button is showing.

`+ Phase` is off by default in the toolbar — turn it on from **Display →
Outline → Structure buttons** if you'd rather click than use the shortcut.
Indenting a task under another task (`Alt` + `→`) makes the same structural
change and needs no toggle.

A newly-inserted phase with no task inside it yet shows a small dashed hint
beside its name ("This phase has no items yet"); the hint disappears the
moment the row gains a real child, because at that point it already is one.

### A task that drives a Start-to-Start or Start-to-Finish link cannot become a summary

:::note[Ships in 0.5]
This refusal ships in 0.5. In the current release the move succeeds, and the
project's schedule then stops recalculating until the link is deleted or retyped.
:::

A summary task cannot be the predecessor of a Start-to-Start (SS) or
Start-to-Finish (SF) link: a summary starts when its earliest subtask starts,
but the scheduler applies the link to every subtask, so the successor would wait
for the *latest* one ([scheduler conventions](/features/scheduler-conventions/)).
Finish-to-Start and Finish-to-Finish links from a summary are fine.

So any move that would give such a task its first child is refused, and nothing
moves: indenting a task under it, outdenting the task itself when it would adopt
the tasks below it, reparenting or dragging a task onto it, reordering its level
so that it lands where another task's children sit, restoring its last child from
the trash, undoing an earlier move that had taken its children away, and creating
a task or a subtask inside it. The message names the links in the way:

> “Design” cannot become a summary task: it drives “Build” (SS) with a
> Start-to-Start or Start-to-Finish link, and a summary cannot drive a successor
> from its start. Change those links to Finish-to-Start or Finish-to-Finish, or
> delete them, first.

The same goes for the other end of a summary: from 0.5 a **Finish-to-Finish or
Start-to-Finish link *into* a summary task** is refused with a 400 when you save
it, and an import skips it with a warning. A summary finishes when its last
subtask does, so applying the link to every subtask would force even a short,
unrelated subtask to finish with the predecessor. Link to the subtask that
should finish with it instead. Finish-to-Start and Start-to-Start links into a
summary are unaffected: they constrain its start, which every subtask shares.
0.4 accepts such a link and applies it to every subtask
([#4437](https://gitlab.com/trueppm/trueppm/-/issues/4437)).

Retype or delete those links, or move them to one of the subtasks, then try the
move again. A task that is already a summary is not affected by this check.
Restoring a deleted task or project from the trash leaves any of its old
Start-to-Start or Start-to-Finish links deleted when their predecessor has become a
summary in the meantime; its other links come back. Nothing on screen says so: re-add
the link from one of the summary's subtasks if you still need it.

Over the API, indent, outdent, reparent, reorder and task restore answer `400`
with `code: "summary_start_link"` and a `blocking_dependencies` list. Each entry
gives the link's `id` and `dep_type`, plus the `successor_id`, which is `null` when
the successor is in another project. Structural undo answers `409` with the same
code and list. Creating a task with `parent_id` answers `400` with the message under
`parent_id`, `code: "summary_start_link"` beside it, and no `blocking_dependencies`.

### A summary cannot be linked to one of its own subtasks

:::note[Ships in 0.5]
This refusal will ship in 0.5. In the current release the move succeeds, and the
project's schedule then stops recalculating until the link is deleted.
:::

A move will be refused when it would put a summary over a task it is linked to: with
`Design → Build` on adjacent rows, indenting Build under Design would leave Design
linked to its own subtask, which the scheduler treats as a cycle. Indent, outdent and
reparent will answer `400` with `code: "summary_descendant_link"` and the same
`blocking_dependencies` list, and nothing will move. Delete or change the link, then
try the move again. Saving such a link as a dependency is already refused.

A move will also be refused when it would leave links the scheduler cannot combine.
A summary's links apply to every task inside it, so moving a task under a summary can
make a summary link and the moved task's own link land on the same pair of tasks with
different types: with `Phase → Close` Finish-to-Start and `Review → Close`
Finish-to-Finish, moving Review into Phase gives Review two different links to Close.
Indent, outdent and reparent will answer `400` with `code: "unschedulable_change"` and
a message naming the tasks, and nothing will move. Change one link's type to match the
other, or delete one, then try the move again. A project whose schedule already fails
to recalculate is not refused, so the edits that repair it stay possible.

Changing a task's status, type or recurrence will be refused for the same reason when
the change decides whether the scheduler sees the task at all. Backlog, epic and
recurring tasks are left out of the schedule, so a parent whose only subtasks are in
the backlog is scheduled as an ordinary task, and a Finish-to-Finish link into it is
allowed. Committing one of those subtasks turns the parent into a summary that link
cannot drive. The edit will answer `400` with the reason under `status` (or `type`),
and the task will keep its old value. Adding a scheduled subtask to such a parent,
restoring one from the trash, and removing the recurrence rule from one are refused the
same way. A mobile sync upload reports the refused row as a conflict, and an external
tool pushing through inbound task sync gets a warning while the task keeps its old
status. Retype or delete the link into the parent first.

A link with a task in another project is checked too, including one still awaiting
acceptance, because the program schedule follows the same summary rule. An edit,
including grouping or ungrouping rows, is refused when it would turn a task with a
Finish-to-Finish or Start-to-Finish link from another project, or a Start-to-Start or
Start-to-Finish link to one, into a summary.

Any of these writes will also be refused when it would break only the program's
schedule: a loop, or two links of different types on one pair of tasks, that runs
through other projects of the program. Links awaiting acceptance and draft projects
will count. The message will name only tasks in the project you are editing. A link
between two tasks of one project, created through the dependencies API or a
`tasks/bulk` batch, will be refused too when it closes a loop through another project.
A program whose schedule already fails will not be refused.

Deleting a task will be refused in one case. A parent that loses its last subtask is
scheduled by its own status again instead of its subtasks' (a task that became a parent
by gaining a subtask gets back the status it had before). If that puts it back in the
schedule, the phase above it becomes a summary, and a Finish-to-Finish link into that
phase would stop the recalculation. Moving the last subtask out of a task that became a
parent by gaining it will be refused the same way. Delete will answer `400` with
`code: "unschedulable_change"`, a mobile sync upload will report the row as a
conflict, and deleting several selected tasks at once will leave that one task in
place and report it. Undoing a paste, a spreadsheet import or a template application,
and **Delete untouched rows**, will be refused whole when a row they would remove is
such a last subtask: nothing will be removed, and the undo will still be available
once the link is changed. Retype or delete the link first. Every other delete, and
returning unfinished tasks to the backlog when a sprint closes, only takes tasks out
of the schedule, which cannot break it, so neither will be refused.

Importing a seed file will refuse a file whose links could not be recalculated.

Restoring a task from the trash will be refused for the same reason. A deleted task
keeps its old outline position, so if another task now sits above that position and
the two are linked, bringing the task back would put the link between a summary and
its own subtask. Restore will answer `400` with `code: "cyclic_dependency"` and an
`offending` list of task ids, and nothing will be restored: no task, subtask or link
comes back. Delete the link or move the other task, then restore again. This applies
to links on any task that comes back with the restore, not only the one you clicked.

Restoring a whole project from the trash will not be refused. A trashed project is
write-locked, so you could not remove the link yourself. The project comes back with
every task, and only the link that would run between a summary and its own subtask
stays deleted. The `200` response lists it under `skipped_links` (`id`, `predecessor`,
`successor`, `dep_type`, `lag`); re-add it from one of the summary's subtasks if you
still need it. A project that was already in this state when it was deleted is restored
the same way.

One case still refuses the whole project restore: a restored outline that the schedule
recalculation rejects for one of the `unschedulable_change` reasons described above.
That refusal carries no `offending` list, so there is no link the restore can pick to
leave deleted: it answers `400` with `code: "unschedulable_change"` and nothing is
restored.

One other way to end up with such a link is not refused yet: an MS Project, CSV or
Jira import
([#4856](https://gitlab.com/trueppm/trueppm/-/issues/4856)).

### Phases and sprints

Assigning a phase to a sprint is refused outright on the `sprint` field —
*"Phases group work; assign the tasks inside it to the sprint instead"* —
because a phase has no status or estimate of its own to burn down. (From 0.5,
the response body will carry `code: "phase_in_sprint_forbidden"` beside the
field error; in 0.4 there is no `code` key, so match on the `sprint` field
name.) Unlike TruePPM's other sprint-composition guardrails,
this one is not escalatable or relaxable by a project's guardrail policy; it
applies unconditionally. Assign the phase's individual tasks to the sprint
instead. See [Sprint windows on the schedule](/features/schedule/sprint-windows/)
for how a sprint-driven phase reads on the Schedule.

## Gantt visual

Summary bars render as an 8px-tall filled bar with filled-diamond end-caps at the start and finish dates — the same diamond geometry used for milestones, rotated 45°. The end-caps disambiguate a summary from a regular task bar at a glance.

A chevron on the summary row collapses and expands the subtree:

- `▸` — collapsed
- `▾` — expanded

Collapsing a summary only hides its descendants from the list; it does not affect the schedule or the rollup.

The row states how many tasks are in the subtree beside its name — **`4 inside`**
when the summary is open, **`4 hidden`** when it is folded. This is drawn on the
row itself, not in a tooltip: a collapsed summary is otherwise indistinguishable
from one with no children at all, and that has to survive a glance down the
outline rather than requiring a hover on every row you are unsure about. The
same words are on the chevron's accessible name, so screen-reader and sighted
users read the identical phrase.

## Keyboard shortcuts (WBS view)

When a task row is focused in the WBS view:

| Shortcut | Action |
|----------|--------|
| `Alt` + `→` | Indent — make this task a child of the task above it |
| `Alt` + `←` | Outdent — move this task up one level in the hierarchy |
| `Alt` + `↑` / `Alt` + `↓` | Reorder within the current parent |
| `↑` / `↓` | Move focus to the previous / next visible task |
| `Enter` on chevron | Toggle expand / collapse of the focused summary |

Plain `Tab` and `Shift` + `Tab` are deliberately left alone on a focused row — they fall through to the browser's normal focus traversal, so a keyboard user can always Tab out of the grid.

Every indent and outdent announces what happened to screen-reader users — "Task indented", "Cannot outdent: task is already at root level", and so on.

Expanding or collapsing a summary announces `"<Name> expanded, N inside."` or
`"<Name> collapsed, N hidden."` — the same words the row and the chevron use, so
there is one vocabulary for the fact rather than one per surface. A summary with
no children states no count at all.

## Drag-and-drop indent

Dragging a task row onto a summary row in the WBS view re-parents the dragged task under that summary. A drop-zone indicator highlights the target summary, and an aria-live region announces `"<Task> will become child of <Summary>"` on hover before the drop commits.

Dropping onto the empty area below a summary's children inserts at the end of that subtree. The scheduler recomputes the rollup on the next tick.

## API

```http
GET /api/v1/tasks/?project={id}
```

Returns the full hierarchy with each task's `wbs_path` (ltree) and `parent_id`. Summary rows carry a read-only `is_summary` annotation so clients can render the chevron without a second query.

See the [API reference](/api/reference/) for the complete schema.

## Source

| Path | Purpose |
|------|---------|
| `src/features/grid/OutlineMode.tsx` | Outline table with keyboard + DnD handlers |
| `src/features/schedule/engine/GanttRenderer.ts` | `drawSummaryBar` — 8px bar with diamond end-caps |
| `src/features/schedule/wbsAnnouncement.ts` | Expand / collapse aria-live formatter |
| `src/hooks/useTaskMutations.ts` | `useIndentTask`, `useOutdentTask`, `useReorderTasks` |
| `src/stores/wbsStore.ts` | Expanded / collapsed state per summary |
