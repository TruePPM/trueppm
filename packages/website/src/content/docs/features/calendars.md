---
title: Calendars
description: Working-day calendars define which days count toward task durations, so the schedule reflects real availability — weekends and holidays included — and record the hours per day that drive resource capacity.
documentedFor: "0.5"
---

This page is for a PM or scheduler who wants finish dates that reflect real availability,
not just a raw day count. A **calendar** defines which days are working days and how many
hours a working day holds. The scheduling engine uses its working days and exceptions
to convert a task's duration (expressed in working days) into real calendar dates —
skipping weekends and holidays so your finish dates reflect actual availability.

:::note[0.1]
Calendars shipped in 0.1 and are part of the **Community (OSS)** edition.
:::

## What a calendar contains

| Setting | Meaning |
|---------|---------|
| **Working days** | Which days of the week count as working (default Monday–Friday). |
| **Hours per day** | Length of a working day. Accepts fractions — set `6.0` for a six-hour day. |
| **Time zone** | An IANA zone name such as `Europe/Berlin` (default UTC); a non-IANA value like `Pacific Time` is rejected on save, and the field cannot be blank. |
| **Exceptions** | Date ranges that override the weekly pattern — public holidays, company shutdowns, or one-off non-working spans. |

The time zone is recorded for API parity only — like hours per day, it round-trips on
every read, but it is not consumed by CPM or Monte Carlo and never changes a computed
date; see [Calendar arithmetic](/features/scheduler/#calendar-arithmetic).

**Hours per day** is a decimal, so part-time and custom-hour teams can record their real
day length. It is used in three places:

- **Resource capacity.** The resource heatmap and the project Overview's Team utilization
  card compute a resource's daily capacity as hours per day × units, and the sprint
  capacity preflight counts committed and available hours the same way. The sprint
  panel's working-day count uses the project's full calendar — inherited base,
  overlays and holiday exceptions — so it matches the sprint's own window and the
  schedule rather than a plain Monday-to-Friday count. From 0.5, a resource that has its
  own calendar will be counted on that calendar instead: its working days, exceptions and
  hours per day.
  Hours per day follows the same inherited base calendar (project, then program, then
  workspace), so a project with no calendar of its own uses its program's or the
  workspace's day length.
- **Estimates entered in hours.** An `#4h`-style estimate is divided by the project
  calendar's hours per day and rounded **up** to whole days when you enter it, so `7h` is
  two days on a 6-hour calendar and one day on an 8-hour one — see
  [Schedule build mode](/features/schedule-build-mode/). The task stores the whole-day
  count. Changing hours per day later keeps that day count. A task whose duration unit is
  set to hours then reads differently (two stored days show as `12h` on a 6-hour
  calendar, `16h` on an 8-hour one); a task shown in days is unaffected.
- It does **not** change how the scheduler counts a duration that is already in days.
  The engine counts whole working days, so a 5-day task spans the same elapsed days on a
  6-hour calendar as on an 8-hour one. Sub-day scheduling is planned for 0.6.

## How calendars attach

A calendar attaches to a **project** — every task in that project schedules against it by
default. A **resource** can carry its own calendar to model an individual's availability
(for example, someone who doesn't work Fridays); where a resource has no calendar, the
project's calendar applies.

## Composable working calendars

A project's effective non-working time will be the **overlay (union)** of every calendar
applied to it, not just a single calendar. A project will apply:

- a **base project calendar** — the org standard work week and hours;
- a reusable **holidays calendar** — public holidays, created once and applied to many
  projects; and
- an optional **workspace / shutdown calendar** — for an org-wide winter shutdown.

A day counts as **non-working if *any* applied calendar marks it so**: the weekly
patterns compose by intersection (a weekday is working only when every applied calendar
treats it as working) and the holiday/shutdown exceptions compose by union. Because the
overlay is a union, the order calendars appear in is a display grouping only — it never
changes the computed schedule.

A **Working calendars** panel in Project Settings will let anyone with the Resource
Manager (Scheduler) role or above apply and reorder a project's calendars and preview the
**effective working time** day-by-day — each non-working day showing *which* applied
calendar blocked it. Reading the applied set and its preview will be open to any project
member; changing it will require the Resource Manager role, the same gate as editing the
schedule.

Applying calendars to a project draws only on the shared calendar **library** — the same
calendars managed below. Per-resource / PTO calendars that make a task's duration depend
on *who* is assigned, holiday-feed (iCal) import, and cross-program calendar governance
are **not** part of this release.

| Method & path | Purpose |
|---|---|
| `GET /api/v1/projects/{id}/calendars/` | The calendars applied to a project (base + overlays) |
| `PUT /api/v1/projects/{id}/calendars/` | Replace the applied set (base calendar + ordered overlays) |
| `GET /api/v1/projects/{id}/calendars/preview/?start=&end=` | Per-day effective working time, with the source that blocked each non-working day |

:::note[Ships in 0.5]
The preview's use of an inherited or locked base calendar lands in 0.5. In the current
release the preview reads only the calendar applied directly to the project, so a project
that inherits its calendar shows inherited weekends and holidays as working days, and a
project under a locked workspace calendar shows its own override's days instead.
:::

From 0.5 the preview will evaluate the same base calendar the schedule uses. A project with no calendar of its own will be previewed against the calendar it inherits from its program or the workspace, and a project under a locked workspace calendar against that calendar, so a day shown as non-working will be a day the schedule skips. A day blocked by an inherited base calendar will still report the `project` role as its source, whether the base comes from the program or the workspace; which roles the preview should name is decided in [#5236](https://gitlab.com/trueppm/trueppm/-/issues/5236). `GET /calendars/` will still list only the calendar applied directly to the project.

## Effect on the schedule

When the scheduling engine works out task dates, non-working days — weekends, plus any day
inside a calendar exception — are skipped entirely. A task with a 5-day duration starting
on a Thursday finishes the following Wednesday on a Monday–Friday calendar, not the
following Monday. Add a holiday exception in that span and the finish slides another day.

## Managing calendars

Calendars are managed via the REST API (a visual settings editor is planned):

| Method & path | Purpose |
|---|---|
| `GET /api/v1/calendars/` | List calendars |
| `POST /api/v1/calendars/` | Create a calendar |
| `GET /api/v1/calendars/{id}/` | Retrieve (with exceptions) |
| `PATCH /api/v1/calendars/{id}/` | Update |
| `DELETE /api/v1/calendars/{id}/` | Delete |

Any authenticated user can read calendars — a project member has to be able to see
which calendar schedules their plan. Creating, editing, and deleting them requires the
**workspace Admin** role (or Owner): a calendar is shared, so changing its working days
or exceptions moves finish dates on every project bound to it, including projects the
editor is not a member of. A project-level role — even Owner — is not enough, because
anyone can create a project and become its Owner. This is the same role that sets the
workspace default calendar, so editing a shared calendar's contents is no easier than
pointing a project at a different one.

A `DELETE` that would orphan a live schedule is refused with `409` and a body naming
what still references the calendar, so you can detach those first. Projects and programs
you are not a member of appear in that list by id only, without their name; the
`reference_count` still counts them, so the refusal tells you how much is blocking even
where it cannot tell you what.

## Managing exceptions

> **Implementation status:** exceptions have no web editor. The API below is kept: apart
> from importing a project, it is the only way to add or change a holiday, and the web
> calendar and schedule read what it writes.

Exceptions — the holiday and shutdown date ranges that override a calendar's weekly
pattern — are managed through a nested sub-resource on the calendar. The exceptions
sub-resource **landed in 0.4**.

| Method & path | Purpose |
|---|---|
| `GET /api/v1/calendars/{id}/exceptions/` | List a calendar's exceptions |
| `POST /api/v1/calendars/{id}/exceptions/` | Add an exception |
| `GET /api/v1/calendars/{id}/exceptions/{exc_id}/` | Retrieve one exception |
| `PATCH /api/v1/calendars/{id}/exceptions/{exc_id}/` | Edit an exception |
| `DELETE /api/v1/calendars/{id}/exceptions/{exc_id}/` | Remove an exception |

An exception carries a start date (`exc_start`), an end date (`exc_end`), and an
optional `description`. Set `exc_start` equal to `exc_end` for a single non-working
day; `exc_end` must fall on or after `exc_start`. Overlapping ranges are allowed —
the scheduler treats their union as non-working.

The parent calendar is taken from the URL, never the request body: an exception
always belongs to the calendar it was created under and cannot be reassigned. Any
authenticated user can read exceptions; creating, editing, and deleting them requires
the **workspace Admin** role — the same gate as editing the calendar itself, and for
the same reason: one holiday added here moves finish dates on every project bound to
the calendar.

Adding, editing, or removing an exception recomputes every project scheduled against
the calendar — whether the calendar is that project's base or one of its overlays — so
dependent task dates stay true to the new working time. The change also syncs down
automatically to anyone working offline, so critical-path calculations made without a
connection still account for holidays. (Offline recompute currently only accounts for a
project's base calendar, not any additional calendars layered on top — a tracked
follow-up; the server always computes against the full combined set.)
