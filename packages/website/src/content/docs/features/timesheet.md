---
title: Timesheet
description: Three ways to capture time — a running timer, a global quick-log popover, and a keyboard-fast weekly grid — plus how to review and submit your week.
documentedFor: "0.5"
---

This is for anyone who needs to record time spent on their work — a contributor logging hours against tasks, or a PM who wants an accurate picture of effort. TruePPM offers three ways to capture time, and all three feed the same record behind the scenes: a
**running timer** you start and stop against a task, a **quick-log popover** for logging a chunk
of time you already finished, and the **weekly grid** below for reviewing and submitting a whole
week. Whichever you use, the same entry shows up in the others — stop a timer and its entry
appears in today's grid cell immediately; log time from the grid and it counts toward the same
task total the timer would show.

With the new layout, which 0.5 will make the default, the top bar will have no **Log time**
button. The same quick-log form will open from **Log time…** in the **⌘K** palette or in your
account menu, and a running timer's chip will sit beside the status pill.

## The running timer

A **timer chip** appears in the TopBar's right cluster — but only while a timer is running; the
calm shell stays quiet when nothing is being tracked. Start one from a task row on
[My Work](/features/my-work/): its **Start timer** affordance begins a server-side timer scoped to
that task.

The timer is a **server singleton** — exactly one active timer per person, persisted so it
survives a reload, a navigation, or switching devices. The chip's live clock (`1:24:06`) is derived
client-side from the server's `started_at` every second; the server, not the browser tab, is the
authoritative source, so the elapsed time is never lost to a closed tab and never drifts.

**Starting a second timer while one is already running stops and logs the first one
automatically** — there is no "timer already running" error to work around. The just-logged entry
surfaces in a confirmation toast with **Undo**, naming the task the prior timer was on. The one
exception: if the *prior* timer's own project has since been archived, or your membership there
has ended, it is silently **discarded** instead — no entry, no toast, nothing to undo — rather
than logging a chunk of time against a project you can no longer write to. Your new timer still
starts normally either way.

**Stopping** a timer (the chip's stop control, or starting a new one) writes a `TimeEntry` dated to
the day the timer *started* — so a timer that happens to cross midnight is attributed to the day
the work began, not the day it happened to stop.

### The stale-timer warning

A timer left running is capped, not unbounded: if you forget to stop it, it keeps ticking visibly
in the chip, but the value it eventually logs is **capped at a ceiling** (default 10 hours,
`TRUEPPM_TIMETRACKING_TIMER_MAX_MINUTES`, operator-configurable) (the `TRUEPPM_` name ships in 0.5; 0.4 reads it without the prefix, as `TIMETRACKING_TIMER_MAX_MINUTES`) so a timer left running over a weekend
logs the ceiling rather than thousands of minutes. Once elapsed time passes that ceiling, the chip
flips from its running (on-track) tint to a critical tint — a "check me" signal rather than a
silent overrun — while continuing to run until you stop it.

:::note[Ships in 0.5]
- The chip will show hours and minutes (`1:24`), and turn **amber** with **Still running?** past
  the ceiling. Red will stay reserved for critical and blocked work.
- Pressing the chip will open the **Log time** form on its task. **Stop** will still log at once.
- The message after a timer stops, or after you log time, will offer **Edit** beside **Undo**, so
  you can correct the time, date or note right away.
- Starting and stopping a timer will need a connection. Offline, nothing will change and a message
  will say so. Typed time will still be saved on your device.
- If the timer's week was approved while it ran, stopping it will tell you that its time was not
  logged.
:::

## Quick-log

**Log time**, in the TopBar's right cluster next to the timer chip, is the fast path for a chunk of
time you already worked and want to log without starting a timer for it — the "under 30 seconds"
capture the design calls Pattern C. It is always mounted (icon-only below the `md` breakpoint, icon
+ label above it) and opens a popover on desktop or a bottom sheet on mobile.

The form is the same on both surfaces:

- **Task** — search starts against your own assigned work; once you type two or more characters it
  also searches every task across your projects, so logging time on a task you're helping with but
  not assigned to is never a dead end.
- **Duration** — four preset chips (**15m / 30m / 1h / 2h**) or type your own: `2.5` and `2:30`
  both mean two and a half hours, and a whole number on its own, such as `90`, means minutes.
- **Date** — defaults to today; no future dates (the server enforces this too).
- **Note** — optional, up to 500 characters.

Logging shows a success toast with **Undo**, matching the timer's confirmation pattern — the same
`useCreateTimeEntry` mutation backs both surfaces, so the experience of logging time is identical
whichever entry point you used.

:::note[Ships in 0.5]
This will become the one log time form that every surface uses. It will have five preset chips
(**15m / 30m / 1h / 2h / 4h**), a plain number will be hours (`2` is 2:00), and a plain number over
10 will ask whether you mean hours or minutes. See
[Log time on My Work](/features/my-work/#log-time-shipped-in-04).
:::

:::note[Ships in 0.5]
You will also be able to log time from a task's detail page and drawer: a **Log time** section
will record hours, date, and a note against that task. It will appear only when you are allowed
to log time on it, and it will be disabled in the read-only demo.
:::

## The weekly grid

Open the grid from **Timesheet** in the sidebar's Personal group, or go straight to
`/me/timesheet`. In the new layout (the default from 0.5), which has no sidebar,
**Timesheet** will be in your account menu. Where the timer and quick-log capture single entries fast, the grid is where you
fill gaps and submit at the end of the week — every project and task you logged against, laid out
Monday to Sunday.

![The weekly Timesheet grid with a day column per weekday and a week total](../../../assets/screenshots/timesheet.webp)

- **Rows are your tasks, across every project.** Each row shows the task and its project; the grid spans all the projects you're a member of, so a cross-project week is one screen, not a tab per project.
- **Columns are the seven days** of the selected week (Mon … Sun). Each cell is the hours you logged on that task that day; an empty cell reads as a muted `·`.
- **Type hours however is fastest** — `2.5` and `2:30` both mean two and a half hours, and `2` means two hours. `Tab` moves between cells, `Enter` saves the cell, `Esc` discards the edit. Clearing a cell removes that day's entry.
- **Totals update as you type** — a row total per task, a daily total under each day, and the week total in the header. A daily total over eight hours is flagged amber so an over-long day is obvious.
- **Weekends are shaded** and today's column is tinted, so you can orient at a glance.

:::note[Ships in 0.5]
In 0.5 a cell will read typed time the way the log time form does: `1.5` (or `1,5`), `1:30`, `90m` and `1h 30m` all mean an hour and a half, and `0` or an empty field clears the cell. A bare number over 10, such as `15`, will ask whether you mean hours or minutes, and nothing will be saved until you pick one. A cell you leave without picking will say **◆ Not saved** and keep what you typed on its own day while you look at another day or week, until you leave the page. The page header will also get a **Log time** button, for time on a task that has no row yet.
:::

![The weekly grid header and daily-total row, zoomed: Saturday and Sunday shaded, Sunday's date tinted as today, and the Total column on the right](../../../assets/screenshots/timesheet-grid.webp)

Step between weeks with the `‹ … ›` stepper, and start logging against a task that isn't in the grid yet with **Add project or task**, which lists the tasks assigned to you.

:::note[Ships in 0.5]
In the current release the grid lists only tasks you've already logged time against that
week; a task with no time yet is added with **Add project or task**. That changes when 0.5 lands:
your open assigned tasks scheduled during the week you're viewing will already be rows, even
before you've logged anything against them: a row of empty cells ready for your first hours.
A task counts as scheduled that week when its scheduled start-to-finish span overlaps it. Three
cases will be handled on purpose:

- **Late work stays visible.** An open task whose scheduled finish has already passed will
  be a row in the current week (and every week since it was due), because you're still
  working on it. It won't appear in future weeks.
- **Unscheduled work stays loggable.** An open task with no scheduled dates at all will be a
  row in every week.
- **Completed tasks aren't rows** unless you logged time on them that week.

Tasks you logged time on that week will still appear, even if they're complete or no longer
assigned to you. **Add project or task** will offer your open assigned tasks that aren't rows
yet, such as one scheduled for a later week that you've started early. To log time on a
completed task you haven't logged against that week, use the quick-log popover. If nothing
is assigned to you for the week and nothing is logged, the grid will say so instead of
showing an empty table.

Two shortcuts for filling a week will ship alongside it. In the current release neither exists:
you add rows with **Add project or task** and key every cell by hand.

- **Copy last week's rows.** **Copy last week's rows**, beside the week stepper, will add a row for every task you logged against the previous week that this week doesn't already show. The new rows start at **zero hours** — only the rows are copied, never last week's hours — so what you key stays your own. Nothing is saved and nothing is submitted until you type hours. If last week had no rows, or this week already has them all, a short note says so. The action is hidden once the week is submitted, and disabled until the current week has loaded.
- **Fill across.** A row with hours on a weekday will show **Fill across**: it copies the hours from the first weekday that has hours into that row's empty Monday–Friday cells that aren't in the future. It never overwrites a cell that already has hours and never touches weekends. A failed write (for example on a closed task) is shown on its own cell and doesn't undo the others. Review the numbers, then correct any day that differed.
:::

### On a phone

:::note[Ships in 0.5]
On a phone-width screen the seven-column grid becomes a **single-day list**: one row per task with one hours field each, and the **‹ ›** buttons step between days (stepping past Monday or Sunday moves to the adjacent week). Hours use the same shorthand as the grid, a day over 8 hours is flagged, a cell with several entries opens them as a list, and read-only cells (a submitted week, a future date) explain why. In the current release, hours you enter while the phone is offline are held in the open tab and sent when the connection returns; they are not stored across a reload, so keep the page open until they sync. In 0.5 they will be saved on the device: see [Working offline](#working-offline).
:::

### Days with more than one entry

If you logged two separate sessions against the same task on the same day, that cell shows the **sum** and is read-only in the grid — a single number can't be split back into the individual entries without losing their notes and provenance. Edit those entries from [My Work](/features/my-work/), where each one is listed on its own.

:::note[Ships in 0.5]
In 0.5 such a cell will show the total with the number of entries after it (`2:00 · 2`), and opening it will list them. You will be able to change each entry's time, note or date, delete it, or add more time to that day. Each one will say whether it came from a timer or was typed, and an edited entry will say what it was before, such as "edited, was 1:05". A timer entry will also show its clock times, unless the timer ran past its limit. In a submitted or approved week the list will be read-only.
:::

## Submitting your week

**Submit week** marks the week as done. In the current release it's a signal, not a lock: your entries stay fully editable after you submit, and you can **Reopen** the week at any time. There is no approver and no manager view. From 0.5 that last freedom will end at approval; see below.

:::note[Ships in 0.5]
In 0.5 a submitted week will go to your **reviewer**: the one direct manager a workspace admin has set for you (see [reporting lines](/administration/workspace-settings/#reporting-lines)). A week will move through four states:

| State | What it means | Can you edit it? |
|---|---|---|
| **Draft** | Not submitted, or withdrawn. | Yes |
| **Submitted** | Waiting for your reviewer. You can withdraw it back to draft. | Yes. Your reviewer can only approve the entries you submitted; if you change them, they will need you to resubmit. |
| **Returned** | Your reviewer sent it back with a reason, which arrives in your Inbox. | Yes. Fix it and submit again; your reviewer is told. |
| **Approved** | Your reviewer accepted it. | No. Nobody can edit, add, or delete time in an approved week through the product: not the grid, a timer, or the API. A running timer whose week is approved is discarded when you stop it, and the response says the time was not logged. 0.5 will have no reopen: an approved week shows no **Withdraw** button, and a withdraw request for it (for example from another tab) is refused with "An approved week cannot be withdrawn." |

Your reviewer will not see a draft week at all: until you submit, your week and its time are yours. Withdrawing a week will hide it from them again, but not what you change afterwards: once you submit it again, they will see the edits and deletions made since you first submitted it, including those made while it was withdrawn. Once a week is submitted, approved, or returned, your reviewer will see its totals and every entry's hours and category. They will see the task, project, and note of a project-work entry only on projects they're also a member of; on other projects they'll see the hours and "restricted". The note on paid time off, admin, or training is never shown to a reviewer, whether or not the entry names a task, and a project or program export bundle carries that entry with a blank note. An entry that was ever one of those kinds will keep its note hidden from both, even after it becomes project work. The return reason is visible to you and to the reviewer who wrote it, and to nobody else.

Non-project time (paid time off, admin, training) belongs to no project, so there is nothing to restrict: your reviewer sees its hours and kind but never its note, because notes on time off can hold health details. The same applies to any entry of those kinds, even one that names a task.

Each entry will also carry a **category**: task work (the default), paid time off, admin, or training. Only task work counts toward a project's actual cost; PTO, admin, and training time is recorded but never costed.

This is a single, one-level review. There are no approval chains, delegation, escalation, or rules that approve weeks in bulk, and an approved week does not block anything else in TruePPM.
:::

### Returned, submitted and approved in the grid

:::note[Ships in 0.5]
From 0.5 the page shows where your week stands without taking a second row of chrome. A **three-step track** beside the week stepper reads Draft, Submitted, then Approved or Returned, with a glyph and a word on every step. **Returned** and **Not submitted** are neutral outlines, never red: a returned week is a request for another look, not a failure.

A **banner takes the toolbar row** (the one that holds **Copy last week's rows**), so the page never grows a fourth row:

- **Returned** shows your reviewer's words and **Resubmit**. The reason is the one they typed, and it also reaches your Inbox. The grid stays editable.
- **Submitted** says the week is waiting for your manager and offers **Withdraw**, which takes it back to draft (the 0.4 button called **Reopen week**).
- A submit that fails says the week was not submitted, that your hours are saved, and offers **Retry**.

**Submit week**, **Resubmit** and **Retry** will wait until everything you typed has reached your week, and will say which of these is in the way: a cell still asking for hours or minutes (pressing the button will take you to it), no connection, time saved on this device that is still syncing, or a change that was refused, expired or conflicts with another device, which you settle on [My Work](/features/my-work/) first. The phone's [whole-day sheet](/features/my-work/#log-time-shipped-in-04) will wait in the same way.

An approved week is read-only and has no Withdraw.

The grid groups rows under **Projects**, then **Non-project** for paid time off, admin, and training, with the note "Not costed to a project; PTO excluded from cost." The Non-project heading appears only when you have such time that week.

To record paid time off, admin, or training time, pick the kind under **Add non-project time** below the grid and choose **Add row**. The new row is named for its kind and reads "No task": type hours into its day cells as you would on any other row. This time belongs to no project, so it is never costed to one and never appears in a project's cost, utilization, export, or offline sync. Your manager sees its hours and kind, but not its note, when they review your submitted week. Each kind is one row a week; the control stops offering a kind once its row is on the grid. Integrations record the same entry with `POST /api/v1/me/time-entries/` and a `category` of `pto`, `admin`, or `training`.

A day total over 10 hours also gets a **◆** and an outline on its total cell, on top of the amber over-8-hours flag, so an unusual day gets a second look before you submit. The flag is a prompt, not a block.

On an empty week, **Fill from assignments** adds a row for every open task assigned to you (with no hours), and **Copy last week** adds last week's rows. When you are offline, a small **Offline** pill appears. On a phone, **Resubmit** and **Withdraw** are 52px targets.
:::

### Working offline

:::note[Ships in 0.5]
- **The weeks you last opened** will be saved on your device for up to 7 days, and `/me/timesheet` will open without a connection, showing when its copy was saved. Signing out will delete them, and so will anyone signing in.
- **Hours you type offline** will be saved on the device. They will survive a reload or a closed tab, and will be sent once when you reconnect, for up to 7 days. A small pill will say how many changes are waiting.
- **A week this device has no copy of** can still take hours. The page will say that time you already logged is not shown, so check before you type the same hours again.
- **Hours that could not be saved**, for example because the week was approved meanwhile, will keep their value in the cell with the reason. Settle them under **Offline changes that weren't saved** on [My Work](/features/my-work/); the week cannot be submitted until you do.

Starting a timer needs a connection. See [Without a signal](/getting-started/install-on-your-phone/#without-a-signal) for everything the app does offline.
:::

### Time you log in Jira

:::note[Ships in 0.5]
The current release does not read time from Jira.
:::

If you [turn on reading your Jira time](/features/connected-accounts/#read-the-time-you-log-in-jira), your own worklogs will be part of your week and its totals. They are read-only here: change them in Jira. When you have time on the same task and day in both places, TruePPM will point it out and keep counting both, because two real sessions look the same as one entered twice. Delete the entry here if it is the same work.

On screen, Jira time will be marked **in Jira**:

- A timesheet cell that holds any shows the mark, and opens the list of its entries instead of taking typed hours. The week total says how much of it is from Jira.
- An issue that matches no task has its own row under **Jira**. The phone's whole-day list shows it below your tasks.
- Where a task and day have time in both places, the row says so, and opening it lets you delete the entry made here.
- The timesheet, the phone's list and My Work say how old the Jira copy is, and ask for a fresh one when it is more than 5 minutes old.
- If Jira refuses your token, cannot be reached or has time tracking switched off, the timesheet says so and keeps the last copy. If Jira changes after you submit a week, the week says that it keeps the hours you submitted.

What happens to those hours depends on the week:

| Week | Jira changes later | You turn it off or disconnect Jira | Jira cannot be reached |
|---|---|---|---|
| **Draft or returned** | The week follows Jira | The Jira hours leave at once | The last copy stays, with its age |
| **Submitted** | The hours you submitted stay, and your week says that Jira differs | The hours you submitted stay | The same |
| **Approved** | The same, and you get one Inbox item | The same | The same |

Submitting a week again takes a fresh copy, and withdrawing it goes back to following Jira. With reading turned off, submitting again leaves the Jira hours out. A week you submitted before you turned reading on, or before you turned it off and on again, is never marked as changed.

An issue counts on a TruePPM task when the project knows the issue: the task came from a [Jira import](/features/jira-import/) in 0.5 or later, or from the project's [task push](/features/inbound-task-sync/), and you are a Team Member or above there. Any other issue keeps its own row under Jira, and so does one that leads to tasks in two of your projects. TruePPM does not guess by title. Issues are matched again on every sync and when you submit the week.

Jira hours are not part of a project's [actual cost](/features/cost-model/), exports, or offline sync.

## Approving your reports' timesheets

:::note[Ships in 0.5]
If a workspace admin has made you someone's manager, **People › Timesheets** is your approval queue. The tab order is Capacity, Directory, Rates, Timesheets, Grants; Capacity stays the landing tab. Rates is shown to workspace admins and [Rate editors](/features/cost-model/#rate-editors), and Grants to workspace admins.

- **One week at a time.** Step between weeks with the stepper. Each of your direct reports will be a row with a state chip (Not submitted, Submitted, Approved, Returned) and, for a week they submitted, the hours **logged of planned** and the **non-project** hours. Where some of the time is from Jira the row reads as, for example, `46:00 of 32:00 planned · 37:00 logged here · 9:00 in Jira`. The row also says when a day is over 10 hours (**◆ Check**), when the same work may be counted twice, and when the person changed something after submitting. A draft week shows as Not submitted with no hours: it is the person's own until they submit it.
- **Select a person** to open their week: seven day totals (Jira time included), the split **by project** with planned, logged, and Jira hours, the **time from Jira** by day and task, and the changes made after they first submitted. A day over 10 hours has a ◆ and an outline. A project you can't open is counted as **Other projects**.
- **Approve** accepts the week. **Return with reason** opens a dialog; the **Return week** button stays disabled until you have typed a reason. The person sees it in their timesheet banner and in their Inbox.
- **See what changed after submitting.** The week will list the edits and deletions made since the person first submitted it: what the entry was for, the old and new time, date, or note, when, and whether an API or agent token made the change. What they tidied up before that is their own business and is never shown.
- **There is no bulk approve.** Each week is approved on its own, so a week with a flagged day is never approved as part of a batch.
- If the person changed their entries after submitting, approving is refused with a message; ask them to resubmit.
- On a phone the opened week will follow the list, and **Approve**, **Return with reason**, and **Export week (CSV)** will be 52px.
:::

### Planned hours and CSV exports

:::note[Ships in 0.5]
These figures and exports will be on **People › Timesheets** and in the API in 0.5. The current release shows a reviewer logged hours only, with no planned figure and no export.
:::

For each submitted week a reviewer will be able to read the hours **planned** for the person beside the hours they **logged**, in total and by project:

- **Planned** is what the schedule books for them in that week, as the schedule stands now. Someone with no [resource](/features/resources/) linked to their account has no planned figure, which is not the same as zero. A figure that includes an estimate, for an open task that names them only as assignee, says so.
- **Time logged in Jira** is a figure of its own, as it was when the person submitted the week, and the week's total includes it. Hours on issues that match no task are one line, without the issue's key or title. A project with time in both places on the same task and day is marked, because it may be the same work counted twice. Nothing is subtracted.
- **Projects you can't open** are added together as "other projects". You will see the hours, but not which projects or how many.
- **A draft week shows nothing** but that it is a draft.

Two CSV files will hold the same information. **Export CSV** above the list will download up to 13 weeks for everyone who reports to you, with one row per person, week, and project: you pick the first and last day, and the file covers whole weeks. **Export week (CSV)** in an opened week will download that one submitted week with its entries, its Jira time, and the changes made after it was submitted. Both follow the reporting line as it is today: once someone no longer reports to you, you can't export their weeks, including past ones.

## Your own time only

The timesheet is a personal, individual-contributor surface: it shows and submits **your** logged time on tasks you can access. It carries no cross-project rollup and no portfolio or governance scope. The one exception, from 0.5, is your reviewer's read of the weeks you submit, described above.

From 0.5 an AI assistant that you connect with your own read-only token will also be able to read your time, and say whether you have submitted the week ([`list_my_time_entries`](/features/mcp-server/#tasks--work)). It will see only your time, and it can't log, edit, or submit any. It won't get the notes on time that is, or ever was, paid time off, admin, or training, or the reason a reviewer gave for returning a week, and time on a project that is closed to agents is left out. The same goes for what you changed or deleted ([`list_my_time_entry_changes`](/features/mcp-server/#tasks--work)). To stop it from reading your time at all, turn off **Read** on the agent's [Resources area](/features/agent-oversight/).

### If you leave a project, or it's archived

Logging, editing, and deleting time are all **live** checks, not one-time checks made when the entry was first created. If a project is archived, or you are removed from it (or demoted below Team Member), logging a new entry, editing or deleting an existing one, or starting a timer there is refused, even though those entries belonged to you and still exist.

A **running timer** is treated differently from a logged entry, and the archived case and the membership case both lead here: if the project a timer is running on is archived, or your membership there ends, that timer is **discarded**, not auto-logged. Nothing silently turns into a `TimeEntry` on a project you can no longer write to — the time simply isn't recorded, the same as if you had never started the timer. This applies whichever way the timer stops: you stop it yourself (the chip answers as if nothing was running — not an error), or you start a *different* timer elsewhere, which discards the stale one instead of logging it (see above). Unlike every other write here, stopping a timer is never **refused** outright — a refusal would leave the timer stuck running forever with no way to clear it, so the server always resolves it one way or the other.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET`/`POST` | `/api/v1/tasks/{task_id}/time-entries/` | Your own entries on a task, plus your `total_logged_minutes`. `POST` creates one. From 0.5 a client can send its own `id`, so [sending the same entry twice](/api/reference/resources/#sending-a-time-entry-once) logs it once. |
| `PATCH`/`DELETE` | `/api/v1/me/time-entries/{id}/` | Author-only edit or (soft) delete of one entry. From 0.5 an edit can send `X-Base-Version` and is refused with `409` if the entry changed in the meantime. |
| `GET` | `/api/v1/me/time-entries/?start=&end=` | The weekly cross-project rollup that backs the grid: entries in range plus precomputed daily/cell/week totals and the week's submission marker. From 0.5 the range parameters are `start` and `end`; the older `from` and `to` will keep working, flagged deprecated, until the sunset date announced in the response headers. |
| `GET` | `/api/v1/me/time-entries/recent-tasks/` | From 0.5: the tasks you logged to lately and still can, for a task picker. |
| `GET` | `/api/v1/me/time-entry-changes/` | From 0.5: [every edit and deletion](/api/reference/resources/#edit-history) of your own entries. |
| `POST`/`DELETE` | `/api/v1/me/timesheets/{week_start}/submit/` | Submit or un-submit a week (`week_start` is normalized to its ISO Monday). |
| `GET` | `/api/v1/me/reports/?week=` | From 0.5: your direct reports and each one's state and total minutes for the week. Also planned beside logged time, by project. A draft week shows as `draft` with no figures (`null`) and no submit time. |
| `GET` | `/api/v1/me/reports/export/?start=&end=` | From 0.5: those rows as CSV, for up to 13 weeks. |
| `GET` | `/api/v1/me/reports/{user_id}/timesheets/{week_start}/` | From 0.5: one direct report's submitted, approved, or returned week. Lists the changes made after it was first submitted. `404` for a draft week and for anyone who is not your direct report, with the same response. |
| `GET` | `/api/v1/me/reports/{user_id}/timesheets/{week_start}/export/` | From 0.5: that week as CSV, with its entries and those changes. |
| `POST` | `/api/v1/me/reports/{user_id}/timesheets/{week_start}/approve/` | From 0.5: approve a submitted week. `409` if it isn't submitted, or its entries changed since submit. API tokens are refused (`403`): a person approves. |
| `POST` | `/api/v1/me/reports/{user_id}/timesheets/{week_start}/return/` | From 0.5: return a submitted week with `{"reason": "..."}`. A blank reason is `400`. |
| `GET` | `/api/v1/me/timer/` | The caller's running timer, if any, with server-computed `elapsed_seconds` and `stale`. |
| `POST` | `/api/v1/me/timer/start/` | Start a timer on a task (`403` if that project is archived or you're below Team Member); second-start atomically stops and logs the prior one, returned as `finalized_entry` — or discards it with `finalized_entry: null` if the prior timer's own project is archived or your access there has lapsed. |
| `POST` | `/api/v1/me/timer/stop/` | Stop the running timer and log it as a `TimeEntry`; `409` if none is running, including when the timer is discarded rather than logged because its project is archived or your access there has lapsed. From 0.5, a timer whose week was approved while it ran is also discarded, with `409` and code `time_week_locked`. |

Every read and write here is scoped to the authenticated caller. There is no cross-project rollup
of *other* people's time and no admin surface to log or edit on someone else's behalf; from 0.5 the
`me/reports/` routes give a reviewer read access to their direct reports' submitted weeks only.
