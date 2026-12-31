---
title: Project Activity
description: A single project-wide "what changed" feed that aggregates every change across tasks, sprints, risks, dependencies, and project settings into one newest-first, filterable, deep-linkable stream.
documentedFor: "0.5"
---

Every project has an **Activity** view — one screen that answers *"what changed in
the last week?"* across the whole project. Where [Change History](/features/change-history)
shows the history of a *single* task, project, or sprint, Activity **unifies every
object type into one newest-first stream**: tasks, sprints, risks, dependencies,
recurrence rules, and project-settings policies, all in one place.

:::note[Edition]
Project Activity is part of the **Community (OSS)** edition. The change feed is a
read-only view built on the same change-history data as [Change History](/features/change-history) — no new data is
recorded. Cross-**portfolio** activity digests and an immutable, cryptographically
signed audit trail are **Enterprise** features.
:::

## Opening the Activity view

:::note[Ships in 0.5]
The header tabs and the **More** menu ship in 0.5. In the current release, **Activity** is in the **Track** group of the left rail.
:::

Open a project, select **More** at the end of the tab row in its header, then
**Activity**. You'll see a reverse-chronological list:
each row shows the change type, the object it affected, its name, how long ago it
happened, and — for project admins — who made it.

![The project Activity feed filtered by entity type and action, listing created tasks and sprints with actor and time](../../../assets/screenshots/activity.webp)

:::note[Ships in 0.5]
Row kinds, value changes, and folded repeats ship in 0.5. In the current release
every task-backed row reads *Task*, an update lists only the names of the changed
fields, and a run of identical changes shows as one row per change.
:::

Each row tells you, at a glance:

- **What changed** — a verb (`created`, `updated`, `deleted`) paired with what the
  object is and its name, e.g. *"updated Story · Design the API"*. Task-backed rows
  will name their kind: *Milestone*, *Story*, *Bug*, *Epic*, *Spike*, *Tech Debt*,
  *Mitigation* (a task linked to a risk), or *Task*.
- **What it changed from and to** — for an update, each changed field will be
  listed beneath with its old and new value, e.g. *"Status: Not started → In
  progress"*, by the same labels the task drawer's Activity tab uses (*Status*,
  *Outline position*), never as database column names. A soft delete reads
  *Deleted* (or *Restored*). A field that points at another record (*Assignee*,
  *Sprint*, *Epic*) will read *"Assignee changed"*: the feed carries the record's
  id, not its name, so it names the field rather than print an id. Past three
  fields, the rest collapse into *"+N more fields"*.
- **How many times** — consecutive changes that would read identically (same
  object kind and name, same actor, same fields and values) will fold into one row
  with a count, e.g. *"×5"*. For readers who cannot see the actor (readers below
  Project Manager: Viewers, Team Members, Resource Managers), runs by different
  people fold too, since the actor is not part of
  what they see. The row shows the newest of them and opens that
  object. A change to anything else in between breaks the run.
- **When** — a relative time ("5m ago", "2d ago").
- **Who** — the actor's name, shown to **project admins and owners** only. Readers
  below Project Manager (Viewers, Team Members, Resource Managers) see the change
  itself but not the user, by design (the same rule as Change History). One exception
  will ship in 0.5: the row recording that someone
  [started editing against a baseline](/features/schedule-build-mode/#editing-a-plan-that-has-a-baseline)
  names that person to every member, because who did it is what the row is for.

Click any row to **jump straight to the affected object** — a task opens its
detail, a risk opens the Risk register, a sprint opens the sprint list, and a
settings change opens the project settings.

## Filtering

Filter chips and selectors narrow the stream to exactly what you need:

- **Object type** — show only tasks, only risks, only sprints, and so on (multi-select).
- **Change type** — `created`, `updated`, or `deleted` (multi-select).
- **Date range** — the last 24 hours, 7 days, or 30 days (or any time).
- **User** — everything a specific person changed. This selector is honored for
  **admins and owners** only; lower roles cannot slice the feed by person, so the
  view can never become a per-person activity tracker.

The filters live in the URL, so the view is **deep-linkable**. Set the filters you
want, hit **Copy link**, and paste it into Slack — the recipient lands on the exact
same filtered feed ("the changes since last Tuesday"). The list uses **infinite
scroll**: it loads more automatically as you reach the bottom, backed by a stable
cursor so nothing is ever skipped or shown twice.

## What is and isn't included

Activity aggregates the **project-scoped** history tables: tasks, sprints, risks,
dependencies, task-recurrence rules, the project itself, and the guardrail,
signal-privacy, and decisions policies. From 0.5 it will also list each
person's confirmation that they started editing against a baseline
(`object_type=baseline_acknowledgment`). It shares one field policy with the
task drawer's Activity tab, so a change hidden on one surface is hidden on the
other: **CPM-derived fields** (early/late dates, float, critical-path flag), **sync
bookkeeping**, low-signal housekeeping columns (sprint reorder ranks, derived
timestamps), and the private **blocker reason** field are never shown. The one
deliberate difference: a task's soft delete appears here as *updated Task ·
Deleted*, because this stream is the only record of it — the drawer of a deleted
task cannot be opened.

**Program-level** changes (a program's own settings, ceremony templates) are **not**
in a project's Activity feed — Activity is single-project by design. Per-user or
team-private data (time entries, retrospectives) never appears, because it isn't
recorded in the shared history tables at all.

## Undoing a batch later

:::note[Ships in 0.5]
In the current release a paste, a classification change, an applied template or an import
can be undone only from the message shown right after it, and a bulk edit not at all.
:::

The **Batches** view, next to **Changes** and **Agents**, will list every change made to
many tasks at once: pasted rows, bulk edits, classification changes, applied templates and
spreadsheet imports. Each row says what the batch did, when, and where it stands now:

| The row says | What it means |
|---|---|
| An **Undo** button | You can reverse it. You will be asked once before anything changes |
| *3 of 12 tasks changed since and will be kept* | An undo reverses the other nine and leaves those three alone |
| *3 of 12 tasks will be kept: changed since, or above a task that stays* | The same, for a paste, template or import. Undoing one of these removes tasks, and a task cannot be removed without everything under it |
| *Nothing left to undo*, or *Every task has changed since* | An undo would keep every task, so no button is shown |
| *Undone 2h ago* | Someone has already reversed it |
| *Undoing this needs the Project Manager role* | You can see the batch but not reverse it |
| *The project is archived* | Unarchive the project first |

An undo never overwrites newer work: a task that anyone has edited since keeps all of its
current values. "Changed" does not always mean by a person. When a phase's status follows
its tasks, a paste, an import or a classification change counts that phase as changed and
keeps it; a bulk edit does so only if it had set the phase's status itself.

Start dates you accept from the [unscheduled strip](/features/schedule/editing/#put-an-unscheduled-task-on-the-timeline)
will be listed as a bulk edit.

Project Managers and Owners see who made each batch; other roles see only
their own name, and roles below Resource Manager do not see the name of an imported file.
The [template divergence](/features/project-templates/#template-divergence) page still tells
every member who applied the project's template.
Batches stay listed for 30 days unless your administrator changes
[the retention window](/administration/retention/).

Moves, indents and groupings are not listed here. They undo one step at a time from the
Schedule; see [Undoing a structural change](/features/schedule-build-mode/#undoing-a-structural-change).
If an integration edited and moved the same tasks in one request, undo the edit here before
you undo the move: undoing the move counts as a newer change, and the edit's undo then leaves
those tasks alone.

## For integrators

Activity is backed by a documented, read-only endpoint:

```http
GET /api/v1/projects/{id}/changelog/?since=&object_type=&change_type=&user=&cursor=
```

It returns a newest-first page plus an opaque `next_cursor`. Each entry will carry
`object_kind` and `object_kind_label` next to `object_type` (from 0.5): a task-backed
entry's kind is `milestone`, `epic`, `story`, `bug`, `spike`, `tech_debt`,
`mitigation` (linked to a risk), or `task`, and every other source repeats its
`object_type`. The kind is read from the history row, so an entry reports what the
object was at that change; the risk link has no history, so `mitigation` reflects
the link as it stands now. A change to a choice field (a status, a type) will also
carry `old_display` and `new_display`, the current label for each side, e.g.
`"Not started"` for `NOT_STARTED`. Either key is absent for a non-choice field, a
null side, or a code that is no longer a choice; the labels come from the current
code's choices, not from the history row. The per-object history endpoints carry
the same keys in each `diff` entry. Folding repeats is a display choice of the Activity
tab: the endpoint returns every row. The cursor is a stable
keyset (safe to persist, no duplicates or gaps across pages even when writes land
mid-scroll), which makes the endpoint a reliable substrate for a polling
integration. See the [API reference](/api/reference/) for the full parameter and response
contract.
