---
title: Project notifications
description: Per-project notification routing — pick which events reach you on which channel, set quiet hours, or pause the notices it routes.
documentedFor: "0.5"
---

The **Project Settings → Notifications** page controls how a single project's events reach *you*. Every project member owns their own copy of this page: the toggles you set apply only to your account on this project, and there is no admin surface for editing another member's routing. Open it at **Project → Settings → Notifications**.

The page has three parts:

1. A **pause-all** switch that stops the notices this page routes: comment mentions and, from 0.5, the other rows of the matrix. Other events are not affected.
2. An **event × channel matrix** — one toggle per (event, channel) pair.
3. A **quiet-hours** window that holds back mention email overnight.

<!-- TODO(#722): screenshot — Project Settings → Notifications page showing the pause switch, the event × channel matrix, and the quiet-hours card. -->

## Event types

The matrix has one row per event. These are the events a project can notify you about:

| Event | Fires when | Delivered today |
|-------|-----------|:---------------:|
| Mention (@) in a comment | Someone `@`-mentions you (or a group you belong to) in a comment | **Yes** |
| Task assigned to me | Someone sets you as the task's assignee, or adds you as an assigned resource to a task that has no assignee yet. Deleting or repointing a resource assignment so that you become the task's assignee also sends one. Adding you to a task that already has an assignee, adding you as an owner while editing the task, creating a task with you already assigned, and a bulk assignee update (`tasks/bulk`) do not send a notice | From 0.5 |
| Task I own is overdue | A task assigned to you is not Complete, and its scheduled finish or its deadline is before today. Checked hourly | From 0.5 |
| Task moves to another column | Someone else changes the status of a task | From 0.5 |
| Budget threshold crossed | Actual cost passes the project budget. Project Managers and Project Admins only. Checked hourly | From 0.5 |
| Risk created or escalated | Someone logs a risk in the *Open* state, or an edit raises a risk's severity (probability × impact). A CSV import sends one notice for the whole file | From 0.5 |
| Milestone reached | Someone else sets a milestone to Complete | From 0.5 |
| Sprint started | A sprint is activated | From 0.5 |
| Sprint closed | A sprint finishes closing. Canceling a sprint does not send one | From 0.5 |

:::note[Ships in 0.5]
In the current release **Task assigned to me** is not routed by this matrix either:
assignment notices follow only your personal preference, and the row's toggles do
nothing. From 0.5 the row will gate assignment notices as described in
[Relationship to your personal preferences](#relationship-to-your-personal-preferences).
The other rows marked *From 0.5* send nothing in the current release either.
:::

### Risk and sprint notices

From 0.5, any project member, Viewers included, will be able to follow a project's risks
or sprints by turning the row on. These rows are about the project rather than about your
own work, so nobody will get one without asking: they default to off on every channel. You
will not be told about something you did yourself. The sprint start notice names the sprint
and its dates, and the close notice names the sprint. Both leave out points and completion figures, which follow your team's
[signal visibility](/features/settings/signal-privacy/) settings.

Turn **In-app** on to follow an event. **Email** alone sends nothing, because the email is
sent from the inbox row.

### Overdue, card move, milestone and budget notices

From 0.5 these four rows will be delivered. Like the risk and sprint rows they will be off
until you turn them on, and you will not be told about something you did yourself.

- **Task I own is overdue.** One notice to the assignee when a task becomes overdue: it is
  not Complete, and its scheduled finish or its deadline is before today. The notice names
  the deadline when that is what passed.
  - It will not repeat while the task stays late, however often the schedule is
    recalculated. You can get another one only after the task was completed and reopened,
    moved to the backlog and back, or deleted and restored, or after someone changed its
    planned start, deadline or duration so that it was no longer late. A new finish caused
    only by a change to another task does not count.
  - **Set a deadline on work that must not slip unnoticed.** Recalculating moves the
    unfinished part of a task to today or later, so in a project that is recalculated every
    day a task with several days of work left never has a finish in the past. Only its
    deadline can show that it is late. A task late by its deadline alone is not in the
    project's count of late tasks, which reads the scheduled finish.
  - Turning the row on does not send notices for tasks that are already overdue, and a task
    that was already more than three days late when it is first checked sends none. Draft and
    archived projects send none.
- **Task moves to another column.** At most one notice per project per hour. Later moves in
  the same hour update that notice and mark it unread again, and no second email is sent.
  If you had archived it, it returns to the inbox. A snoozed notice stays snoozed.
  Changes made by background jobs, such as closing a sprint or importing tasks, send none.
  The row also sends nothing while the workspace's Agile area is off.
- **Milestone reached.** At most one notice per project per hour, listing the milestones
  completed in that hour. A later one updates the notice in the same way as for card moves.
- **Budget threshold crossed.** Sent once when actual cost (labor and expenses) goes above the
  budget, and again only after it has dropped back and passed it again. The threshold is the
  budget itself. Nothing is sent while the Time & cost area is off. The notice carries no
  figures.

## Channels

Each event can be routed to four channels:

:::note[Ships in 0.5]
Extension-registered channel keys are not in the current release, where a `PATCH`
naming any channel outside these four is rejected with a 400.
:::

From 0.5, a `PATCH` will also accept any channel key that an installed extension
registers in `NOTIFICATION_CHANNELS`. Such a key will not be a column on this page
and will not appear in `channel_delivery`.

| Channel | Notes |
|---------|-------|
| In-app | The notification inbox in the app. This is a durable record — see [Quiet hours](#quiet-hours) for why it behaves differently. Turning it off for an event also stops that event's email, because the email is sent from the inbox row. |
| Email | Sent as an email. Email also depends on your workspace-level preference — see [Relationship to your personal preferences](#relationship-to-your-personal-preferences). |
| Slack | **Not delivered yet.** TruePPM has no Slack notification delivery, and no setting anywhere enables it — a toggle here records your intent for when it ships. To get project events into Slack today, add a Slack-format [webhook](/features/webhooks/): a project-wide feed with its own event list, which does not read this matrix. |
| Mobile push | **Not delivered yet.** TruePPM has no push delivery, and no device setting enables it — a toggle here records your intent for when it ships. |

A toggle in the matrix records *your intent to be notified*. It is not a guarantee
of arrival: a cell delivers only when its event **is dispatched** and its channel
**delivers**. Turning on the Slack column has no effect on any row, and there is
nothing you can do about that from Integrations or anywhere else — TruePPM has no
Slack notification delivery to enable. From 0.4 the API reports which columns
deliver, in the [`channel_delivery`](/api/reference/) field, so the page's labels can
never drift from what the server actually does.

## The default matrix

When you first open the page, the matrix is seeded with defaults rather than
everything-on. **An event defaults on only if it is actually delivered** — a
default of "on" is a promise that something will arrive, and TruePPM will not make
that promise for an event it does not yet dispatch. The risk, sprint, overdue, card move,
budget and milestone rows will stay off by default once they are delivered in 0.5, so that
nobody gets a notice they did not ask for.

| Event | In-app | Email | Slack | Mobile push |
|-------|:------:|:-----:|:-----:|:-----------:|
| Mention (@) in a comment | on | on | off | off |
| Task assigned to me | on | on | off | off |
| Task I own is overdue | off | off | off | off |
| Task moves to another column | off | off | off | off |
| Budget threshold crossed | off | off | off | off |
| Risk created or escalated | off | off | off | off |
| Milestone reached | off | off | off | off |
| Sprint started | off | off | off | off |
| Sprint closed | off | off | off | off |

In the current release the *Task assigned to me* row defaults off on every channel;
from 0.5 it will default as shown, because its notices will be routed by this matrix.
Its **Email** default of on does not by itself send email — see
[Relationship to your personal preferences](#relationship-to-your-personal-preferences).

From 0.5, a saved *Task assigned to me* row that is off on **every** channel will be
read as on for in-app and email. Rows first created by a 0.4 release were seeded that
way while the row did nothing, so the seed cannot be told apart from a choice; without
this, saved seeds would silently stop assignment notices. **If you turned this row off
on every channel yourself before 0.5, that choice will be reset too — turn it off again
after upgrading.**

A saved row with **In-app off** and another channel on, such as Email only, will be read
with In-app on and the other channels as you left them. Off in-app is the seed, and with
no inbox row an assignment sends no email either, so keeping it off would stop the notices
you chose. **If you turned In-app off on purpose before 0.5, turn it off again after
upgrading.** A row with In-app on will be kept as-is. Once you save the page from 0.5
onward your choice will be stored and never reset: turning In-app off then will turn
assignment notices off, email included.

From 0.5, a saved risk, sprint, overdue, card move, budget or milestone row will be read as off if it still holds exactly its
original "on" seed. Releases 0.2 and 0.3 seeded these rows on for in-app, email and Slack,
plus mobile push for the risk, overdue and budget rows. The card move row was seeded on for in-app only. Nothing read them, so an untouched seed is not a request
for notices. A row you had
edited in any cell will be kept. **If you left such a row on because you wanted the notices,
turn it on again after upgrading.**

The mention and assignment rows still default **off** for
Slack and mobile push — being dispatched does not make a channel that sends nothing
deliver. Each cell returns to a sensible on/off default in the same release that
wires up the missing half.

If you have used TruePPM before 0.4, whatever you had stored is kept as-is —
including a Slack or mobile-push toggle you already had on. These defaults apply to
a preference row the first time it is created, not to one you already have, and
nothing rewrites a choice you made, with two exceptions coming in 0.5, both described
above: a *Task assigned to me* row that is off on every channel or off only in-app, and any
other row named above that still equals its original seed. From 0.4 the column is labeled **not delivered
yet** either way, so a stored `on` no longer reads as a promise.

Defaults are applied lazily the first time you open the page — there is no per-member backfill when you join a project. If TruePPM adds a new event type later, your saved preferences are merged with the new defaults on read, so a row that predates the new event still routes correctly.

## Quiet hours

Quiet hours hold back **transient** interruptions during a daily window — every channel except the in-app inbox. In practice that means the email for a **mention**, and only that: Slack and mobile push are held back by the window too, but nothing delivers on them in the first place. An email held back this way is not sent later; the mention stays in your inbox. Quiet hours are **enabled by default**, from **20:00 to 07:00** in the project's timezone.

In-app notifications are deliberately **exempt** from quiet hours. The in-app inbox row *is* the notification: suppressing it would lose the event outright rather than defer a ping. So during quiet hours the durable in-app record is always written, and only the transient channels are silenced. This mirrors how Slack and GitHub do-not-disturb behave — the record persists, only the interruption is held back.

A zero-width window (from equals until) means "no quiet hours".

**Quiet hours do not hold back assignment email, and will not hold back the other project notices added in 0.5.** If you opted in to email for
**When a task is assigned to you** in your personal preferences, it is sent at any hour. That will stay
true in 0.5, when this project's *Task assigned to me* row and the pause switch start to
apply to it: turning off the row's **Email** cell or pausing the project will stop the
email, and the quiet window will not. To silence it overnight today, use
[Do Not Disturb](/features/notifications/).

### Which timezone the window is read in

The window resolves top-down and stops at the first usable value:

1. the project's own **Timezone** (Project → Settings → General), when it sets one;
2. the workspace [**Default timezone**](/administration/workspace-settings/#default-timezone);
3. the server's Django `TIME_ZONE`;
4. UTC.

An unparseable value at any tier falls through to the next one rather than
resetting the window to UTC.

You do not have to work the chain out yourself. From 0.4 the **Quiet hours** card
states the answer under the **From** and **Until** selects, and names the scope
that decided it — which is what tells you who to ask to change it:

| What the page says | What it means |
|---|---|
| Times are in `<zone>` — this project's timezone. | The project sets its own **Timezone** (Project → Settings → General). |
| Times are in `<zone>` — the workspace default timezone. This project sets no usable timezone of its own. | The project inherits. A workspace admin changes it under Workspace → Settings → General. |
| Times are in `<zone>` — the server default. Neither this project nor the workspace sets a usable timezone. | The chain fell past both scopes you can edit. Nobody can fix this from the app — see the degradation note below. |
| Times are in `<zone>` — no project, workspace, or server timezone could be read. | Nothing in the chain was usable, so the window falls back to UTC. |

The line is a read-only statement of fact, not a control — quiet hours are a
project policy, so there is no per-member timezone to pick here.

The same answer is on the API. `GET
/api/v1/projects/<id>/notification-preferences/` returns it alongside the window:

| Field | Meaning |
|---|---|
| `quiet_hours_timezone` | The IANA zone `quiet_hours_from` / `quiet_hours_until` are actually read in, e.g. `"Asia/Tokyo"`. |
| `quiet_hours_timezone_source` | Which tier decided it: `project`, `workspace`, `server`, or `fallback`. |

In normal operation you will only ever see `project` or `workspace`. The workspace
row is created on first access with a timezone already set, and the API rejects a
blank one, so tiers 3 and 4 are **degradation signals**: `server` means no workspace
row exists yet (a brand-new install), and `fallback` means every tier was
unusable — the server timezone included. Seeing either on an established install is
worth investigating.

Both are read-only — `PATCH`ing them is ignored. They exist because the winning
tier is not derivable from the stored values: a project and a workspace set to the
same zone are indistinguishable from outside, and re-implementing the chain
client-side means keeping four tiers across three models in sync.

### Wrapping past midnight

The window is half-open — it includes the *from* time and excludes the *until* time — and it correctly wraps past midnight when the *from* time is later than the *until* time.

Worked example with the default **20:00 → 07:00** window:

- **22:30** is inside the window (after 20:00) → mention email is held back.
- **03:00** is inside the window (before 07:00) → mention email is held back.
- **07:00** is *outside* the window (the end is excluded) → mention email resumes.
- **12:00** is outside the window → mention email is sent normally.

If you instead set a same-day window such as **09:00 → 17:00** (from earlier than until, no wrap), only times *between* 09:00 and 17:00 are quiet.

:::note
Quiet hours hold back only comment-mention email today. The [schedule notices](/features/notifications/#schedule-notices) planned for 0.5 ("Work your task depends on slipped" and "A task you own is now on the critical path") are not covered by it: when they ship, quiet hours will not hold back their email either. Do Not Disturb will.
:::

## Pause all notifications

The **Pause all notifications** switch at the top of the page stops the notices this page routes, on every channel, regardless of the matrix: comment mentions and, from 0.5, the other rows of the matrix. It is useful while you are still dialing in your routing.

Pause does not silence every event. Events that this page does not route, such as a task you own becoming blocked, ignore it and still reach you under your personal preferences.

Your matrix is preserved while paused — pausing does not clear your toggles. Unpausing restores your previous preferences exactly.

## Relationship to your personal preferences

This page is **project-scoped** and orthogonal to your **workspace-level** notification preferences, which live under **Me → Settings → Notifications**. The workspace-level preferences are a per-user, per-event-type channel toggle for each kind of notice you can receive, such as the global `@`-mention inbox feed (the inbox that surfaces mentions across every project you belong to) and **When a task is assigned to you**.

The two interact for the events this page routes: comment mentions and, from 0.5, the other rows of the matrix. For **email on comment mentions**, a mention emails you only when **both** of these are true (account-wide Do Not Disturb can still hold it back):

1. The project matrix has the **Email** cell on for *Mention (@) in a comment* (and it is outside quiet hours), **and**
2. Your email opt-in for that kind of mention is on. For a direct mention or an automatic group such as `@all`, that is your workspace-level mention-email preference. For a mention through a user-defined group, it is the email default its manager set for the group, and your workspace-level preference is not consulted.

The in-app inbox row for a mention, by contrast, is governed by the project matrix alone. The matrix cannot turn on an email your personal preferences turn off, and from 0.5 the other events this page will route will need their personal email opt-in too (see below). For **Task assigned to me**, a project's row can only turn a notice off for you, in that project alone.

From 0.5, every row except mentions will follow a stricter rule,
shown here for assignments: the project matrix is a
second gate that can only *suppress*. An assignment notice reaches a channel only when
your personal **When a task is assigned to you** preference allows it **and** this project's row
allows it (the cell is on and the project is not paused). The in-app cell comes first:
with In-app off in either place there is no inbox row, so the email is not sent either. Quiet hours will not apply to
it. A project cell set to on cannot turn on something your personal preference turned off,
so the row's **Email** default of on sends nothing until you also opt into assignment
email under **Me → Settings → Notifications** — where it is off by default. To hear
less from one busy project, turn its row off here without touching any other
project.

## FAQ

**Can a project admin change my notifications for me?**
No. Each member owns their own routing. There is no admin surface to edit another member's preferences — by design, "each user owns their notification contract."

**Why does the in-app inbox still show a notification during quiet hours?**
Because the in-app row is a durable record, not a transient ping. Quiet hours silence every other channel for a mention — today that is email, since Slack and mobile push deliver nothing to silence. (Assignment email is [not held back](#quiet-hours).) Dropping the in-app row would lose the event entirely.

**I turned on the Slack column but nothing arrives in Slack.**
Nothing is delivered on the Slack channel yet. TruePPM has no Slack notification delivery and there is no setting that enables it, so there is nothing you can configure to make this work today — your toggle is saved and applies once delivery ships. If you want project events in Slack now, add a Slack-format [webhook](/features/webhooks/) under **Project Settings → Integrations**. That is a project-wide feed on its own event list; it does not read this matrix and is not per-person routing.

**Do my preferences carry over to other projects?**
No. This page is per-project. Joining another project starts you on that project's default matrix. Your *workspace-level* preferences (**Me → Settings → Notifications**), including the mention and **When a task is assigned to you** settings, are the cross-project notification settings.

**What is the API behind this page?**
`GET` and `PATCH` `/api/v1/projects/{project_id}/notification-preferences/`. Any project member may read and update their own preferences. A `PATCH` accepts a partial matrix — toggling one cell does not require reposting the whole grid. From 0.5 it will also accept a channel key that an installed extension registers in `NOTIFICATION_CHANNELS`; such a key is not a column and is not listed in `channel_delivery`.
