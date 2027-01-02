---
title: Change History
description: Every change to a task, project, or dependency is recorded with a field-level diff, so you can see what changed, when, and who changed it (on project-wide history, Admins only).
documentedFor: "0.5"
---

:::note[Shipped in 0.2 (alpha)]
Change history shipped in **TruePPM 0.2**, available since the `0.2.0-alpha.1`
pre-release (May 31, 2026). 0.2 is an alpha release. The [Activity feed
`?include=` parameter](#activity-feed-ships-in-04) below shipped in 0.4.
:::

TruePPM records a **change history** for tasks, projects, dependencies, sprints, and more. Each edit
captures a field-level diff — the old value, the new value, and when it happened — so you
can answer "who changed this task, and when?" without a spreadsheet.

:::note[Edition]
Change history is part of the **Community (OSS)** edition, and it records changes
for tasks, projects, dependencies, sprints, risks, programs, and more.
:::

## Viewing a task's history

Open a task in the Schedule view and switch to the task drawer's **Activity** tab —
the "All events" timeline there is where task history renders; there is no separate
**History** tab. You'll see a reverse
chronological list of changes, each tagged with its type:

- **`+` Created** — the object was added.
- **`~` Updated** — one or more fields changed; the diff lists each field with its old and
  new value.
- **`−` Deleted** — the object was removed.

From 0.5, a task deleted or restored along with its parent, and a task removed by undoing a
template, will have its own entry. In 0.4 some of these leave none.

Each entry shows how long ago the change happened and who made it; every project member
sees the author of a change on the task's own timeline. Long histories paginate with a
**Load more** control.

From 0.5, when a change points at a person — a new assignee, or who flagged the task as
blocked — only project **Owners and Admins** will see that person's name in the diff, as
on the project-level history. Members and Viewers will see that the field changed, with
the value shown as **Hidden**. In 0.4 every member sees the name.

## What is and isn't tracked

History deliberately excludes fields the **scheduling engine** recalculates on its own —
the earliest/latest a task could start and finish, its **float** (how many days it can
slip before it delays the project or, from 0.5, misses a deadline), and whether it's on the critical path — along with
internal bookkeeping used to keep your data in sync across devices. Those recompute
automatically on every schedule run, so recording them would bury the changes you
actually care about — duration, status, percent complete, planned dates, assignee, and
notes — under recalculation noise.

So history cannot tell you why a date moved when another task, the calendar or the status
date moved it. From 0.5, [Why these dates](/features/schedule/dates/#ask-the-schedule-what-sets-a-date)
in the task drawer will show what sets a task's current dates and float. It explains the
value as it stands, not what it was before.

## API

| Method & path | Returns |
|---|---|
| `GET /api/v1/projects/{id}/tasks/{taskId}/history/` | Paginated field-level diffs for one task |
| `GET /api/v1/projects/{id}/history/` | Paginated project-level field changes, plus a `count_truncated` flag |

Any project Viewer or above can read history. On the project-level endpoint the
identity of the editing user (`history_user`) is included only for Admins — for
everyone else the field is present but `null`, so a client should treat it as
optional rather than absent. The per-task endpoint returns `history_user` and
`history_user_display` to every member, since the task drawer shows each change's
author to the whole team.

:::note[Ships in 0.5]
Withholding relation values below Admin ships in 0.5. In 0.4 the project history
and changelog endpoints return the related record's id to every member, and the
per-task history returns the name of a person a change points at to every member.
The board activity feed returns the assignee's name to every member.
:::

From 0.5, the same role gate will cover the values of fields that point at another
record (`assignee`, `lead`, `archived_by`, `sprint`, `calendar`, and every other
relation) on the project history and project changelog endpoints. Below Admin,
`old` and `new` will be `null` for these fields, and `old_display` / `new_display`
will read `Hidden` for a side that held a value. A side with no `*_display` was
empty. From 0.5, the `predecessor` and `successor` values of a dependency change on
the project changelog will also read `Hidden` when they point at a task in a project
you have no access to.

The per-task endpoint will apply the same rule to the fields that point at an account
(`assignee`, `blocked_by`, `on_behalf_of`): below Admin their `old` and `new` will be
`null`, with `old_display` / `new_display` reading `Hidden` for a side that held a
value. Its other relation fields (`sprint`, `parent_epic`, `blocking_task`) keep their
resolved names for every member. In 0.4 the per-task endpoint returns the person's
name to every member.

The board activity feed (`GET /projects/{id}/board/activity/`) will follow the same
rule for the assignee: below Admin, an `assignee` change has `old` and `new` set to
`null`, with `old_display` / `new_display` reading `Hidden` for a side that held a
value. The member who made the change stays visible to every reader.

The project-level endpoint materializes at most a fixed number of records before
paginating. When that cap is reached it sets `count_truncated: true` alongside the
usual `{count, next, previous, results}` envelope, meaning older history exists but
is not reachable through this endpoint.

### Activity feed (shipped in 0.4)

The per-task history endpoint gained an opt-in `?include=` parameter in **0.4**
that merges non-diff activity into the same feed:

| `?include=` token | Adds events |
|---|---|
| `comments` | `comment_added`, `comment_edited`, `comment_deleted` |
| `time` | `time_logged` (scoped to your own entries) |
| `attachments` | `attachment_uploaded` |
| `schedule` | `cpm_recalculated`, `baseline_drift_detected` (system events, `actor_id` and `actor_name` are `null`) |
| `risks` | `risk_linked`, `risk_unlinked` |
| `resources` | `assignee_added`, `assignee_removed`, `assignee_units_changed`; from 0.5, below Admin the assigned person's name will read `Hidden` and the resource id will be omitted. From 0.5, an assignment saved over the person's ceiling will carry `overage` (`week` and `reason`), returned to the Resource Manager role and above |
| `dependencies` | `dependency_added`, `dependency_removed`; from 0.5, `other_task_id` and `other_task_name` will be `null` when you have no access to the other task's project |
| `all` | all of the above |

Without `?include`, the response is unchanged. With it, every entry — including
field-diff changes — carries a consistent `{event_type, actor_id, actor_name, timestamp, detail}`
shape from 0.5, and `actor_id` and `actor_name` are both `null` for authorless or system-generated events. The nested `actor` object (`{id, display_name}`) stays alongside them as a deprecated alias; see the [stability entry](/api/stability/#task-activity-and-duration-change-actor-4479). Time-log
events are deliberately limited to the requesting user's own entries, matching the
privacy boundary of the time-tracking endpoints.

The `schedule` events are written by the CPM engine: a `cpm_recalculated` row is
recorded whenever a recompute moves a task's early start or finish (a change only to
late dates or float is not recorded, and a single recompute records at most 500 tasks
per project, and which 500 it keeps is unspecified rather than ordered by impact; each
row carries the full moved-task count), and a
`baseline_drift_detected` row the moment a task first crosses past its active
baseline finish. Both are system-generated, so their `actor_id` and `actor_name` are `null`. The `risks`
events record when a risk is linked to or unlinked from the task, with the acting
member as `actor_id` and `actor_name`.

## Retention

*For your TruePPM administrator:* history rows are cleared out by a nightly purge job
after **90 days** by default. See [Outbox & Record Retention](/administration/retention/)
to tune or disable it.
