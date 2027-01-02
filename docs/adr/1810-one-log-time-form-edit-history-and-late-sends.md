# ADR-1810: One log time form, a history of edits, and time that is sent late

## Status

Accepted (2027-01-01)

> **Implementation status (2027-01-01):** Built, to ship in 0.5: the one typed-time field and log
> time form, the timesheet's entry list, the edit history and what a reviewer sees of it,
> client-made ids, offline timesheet cells and the 7-day send, the phone's day list, planned beside
> logged with its CSV exports, and the personal webhooks. The Context below describes 0.4.

## Context

**P3M layer:** Operations. **Edition:** OSS. A person logs their own time and their manager
reviews the week, which is what one team needs to run its work.

This record covers the time half of #3358 (AC4.1 to AC4.19). The design is pass 7, frames
`7a/frames/S4-*` under `docs/design/pass7`. Time read from Jira is ADR-1813 (#5673). The
end-of-day reminder is #2221: nothing in this work sends one, which is how AC4.17 is met here.

What `main` has:

- **Six forms and two parsers.** `QuickLogTime`, `commandPalette/LogTimeForm`,
  `me/LogTimePopover`, `BoardCardPopover/CardPopoverLogTime`, `shell2/QuickLogSheet` and
  `pwa/OfflineLogTimeCta`. `features/timeentry/durationInput.ts` reads "2" as two minutes and
  `lib/parseHours.ts` reads it as two hours. Two hooks are both named `useCreateTimeEntry`.
- **An edit leaves no trace.** A deleted entry stays as a tombstone, which the nightly cleanup
  removes for good after 90 days (`sync/tasks.py:232`).
- **Time sent late could be logged twice.** An `Idempotency-Key` is remembered for 24 hours, so
  the queue stops sending at 24 hours.
- **A timesheet cell typed offline is lost on reload.** It is held in memory
  (`hooks/useWeekTimesheet.ts`), and `/me/timesheet` is not an offline route (ADR-1523
  Decision 5).
- **A manager sees logged hours with nothing to compare them to** (`review_views.py`,
  `MeReportsView`).
- **A webhook belongs to a project or a program** (`webhooks/models.py`, `webhook_scope_xor`),
  never to a person.

## Who decided what

### The maintainer (design pass 7 and the #3358 comments, 2027-01-01)

- One form everywhere. The phone keeps its whole-day list, and a plain number over 10 asks
  whether it means hours or minutes.
- Edits are kept as history, in 0.5. If time runs short the entry list can wait and the history
  cannot. Steps are only ever added, never changed or removed, including by an administrator.
- The person sees all of their history, over REST and MCP too. Their reviewer sees only changes
  made after the week was first submitted, deletions included, and can export them with the
  week. Nobody else sees any. Each step says whether a person or a token wrote it.
- Time typed offline sends itself for up to 7 days. The device makes the entry's id, and the
  server accepts that id once, for good.
- The names `time_week_locked`, `entry_deleted` and `edited_at`, `source` as an open list, and
  two signed events that carry ids only and reach only someone who may already read that time.
- The reviewer's list shows planned beside logged, with an export of up to 13 weeks.

### This record

Everything in the Decision section that is not in the list above. The choices most worth a
second look:

- The history holds no foreign key and has no database trigger (§3).
- `time_week_locked` replaces the code the 0.5 alphas use, instead of joining it (§7).
- The two events need a webhook that belongs to a person, which is new (§7).
- Planned hours come from the schedule's bookings, not from a person's capacity (§8).

## Decision

### 1. One form

Everything lives in `packages/web/src/features/timeentry/`.

| Part | What it is |
|---|---|
| `LogTimeForm` | The only form. Props: `task` (fixed, no picker), `initialTask` (picker shown with this task chosen), `date` (default today), `onClose(reason)` with `logged`, `timer`, `dismissed` or `navigate` |
| `LogTimePopover` | Holds the form: anchored from the `md` breakpoint, a bottom sheet below it. Returns focus to whatever opened it, except on `navigate` |
| `TimeField` | The typed field with its read-back ("= 1 hour") and the hours-or-minutes question. Used by the form, each row of the phone list and each timesheet cell |
| `DayLogSheet` | The phone's whole-day list. It saves several entries at once and has no timer, so it shares the field and not the form |
| `TaskPicker`, `EntryList`, `TimerChip`, `LogTimeButton` | Recent tasks then search; the entries of one cell; the running timer; the button for the timesheet header and the frozen top bar |

The form's states are those of frame S4-States: no task yet, another timer running, this task's
timer running, hours or minutes, week approved, offline, and logged (a toast with Edit and
Undo). The server's message is shown and the input kept when a save is refused.

**Deleted**, with their tests: the six forms, `quickLogModel.ts`, `durationInput.ts`,
`parseHoursToMinutes`, one of the two `useCreateTimeEntry` hooks, and `features/timer/`, whose
chip moves here. The offline button on My Work stays and opens the shared popover.
`features/shell/TopBar.tsx` only changes its imports, so the frozen shell still compiles.

Starting or stopping a timer sends one `Idempotency-Key` per press. The chip is amber when a
timer has run long and never uses the critical color. Start and stop are announced once; the
ticking time is not.

### 2. One parser

`parseTypedTime` in `lib/parseHours.ts` returns empty, minutes, a question, or a refusal.

- A time with a unit or a colon is never questioned: `90m`, `1h 30m`, `1:30`.
- A decimal is hours: `1.5` is 1:30 and `12.5` is 12:30. A decimal comma reads the same as a
  point (`1,5`). Nobody types a fraction of a minute.
- A whole number from 1 to 10 is hours. From 11 to 24 it asks hours or minutes. From 25 to 1440
  it offers only minutes, because that many hours is more than a day.
- Zero parses. The form refuses it, and a timesheet cell takes it as "clear".

### 3. The edit history

`timetracking.TimeEntryChange` has one row per edit or deletion: the entry's id and version
before the change, whose time it is, the task and project, old and new minutes, date, note and
category, when, and `written_by` (`person`, `token` or `system`, an open list) with the acting
user and the token's id and name.

- **Written inside `TimeEntry.save()` and `delete()`**, next to the approved-week check, which
  already reads the stored row. Every path that saves an entry is covered. A change that
  arrives with no author is recorded as `system`, never skipped.
- **A cascade never calls `delete()`**, so a `pre_delete` receiver writes the deletion step.
  Purging a project, task or account therefore records each live entry it removes, as
  `system`.
- **One write is left out on purpose.** Moving a sample program's dates to today shifts its
  entries with a bulk update and adds no steps: the demo's calendar moved, nobody's time did.
- **No foreign keys.** Ids are plain columns, so deleting a task, a project, an account or a
  tombstone cannot remove or blank a row.
- **Refuses change.** The model and its queryset refuse update and delete, as
  `BaselineDecision` does (`projects/models.py:6578`). There is no endpoint and no admin page.
- **No database trigger.** Only an operator with database access could get past the model, and
  an operator can also drop a trigger. A legal request to erase one person's data has to stay
  possible for that operator.
- `(entry_id, entry_version)` is unique, which orders the steps and stops a double write.

`TimeEntry` gains `edited_at`, `written_by` and `written_by_token_name`. Rows from before the
migration have no `written_by`: nothing recorded it. `TimesheetSubmission` gains
`first_submitted_at`, set once and filled for existing weeks from their first transition.

"Edited, was 1:05" is the first recorded value, read from the history and not stored on the
entry. The times beside it ("Timer, 7:30 to 8:35") are worked out from `created_at` and that
first value, and are left out when the timer hit its limit.

### 4. Who reads the history

| Reader | What they get |
|---|---|
| The person | Everything, at `GET /me/time-entry-changes/`, and `original` on each edited entry |
| Their own agent token (`mcp:read`) | The same, by the rules #5668 set for entries: nothing from a project closed to agents, and notes withheld when the old **or** the new category is not project work. Token names are never given to a token. At most 500 rows, with `truncated` |
| Their current reviewer | In the week's detail: changes made at or after `first_submitted_at` that touch that week, and nothing while the week is a draft. Task and notes are withheld for a project the reviewer cannot open. A change that moved the entry to another week shows this week's side only |
| Anyone else | Nothing. It is not in the sync delta, the project export, the task activity, a changelog or an event |

The project export copies whole rows (`export_bundle.py:216`), so it must drop the three new
`TimeEntry` columns. A test pins its exact keys.

### 5. Entry ids made on the device

Both create routes accept an optional `id`, which becomes the entry's primary key. It is looked
up **before** the date, role and approved-week checks, so a late repeat of a saved entry gets
its entry back even after the week was approved.

| The id belongs to | Answer |
|---|---|
| No entry | The entry is created, 201 |
| The caller's entry, first saved with the same body | That entry as it is now, 200 |
| The caller's entry, first saved with another body | 422 `entry_id_conflict` |
| Someone else's entry | The same 422, word for word |
| A deleted entry of the caller's | 410 `entry_deleted`, also after the cleanup has removed the row, because the history remembers the deletion |

"First saved with" is the oldest step in the history, or the entry itself if it was never
edited. Two sends at the same moment meet at the primary key, and the loser is answered as a
repeat. `Idempotency-Key` stays as it is. It does not store a refusal
(`idempotency/mixins.py`, `finalize_response`), so a week that was locked and is reopened can be
logged to with the same key.

### 6. Offline

- Queue rows that carry an entry id live for 7 days. Rows left by an older version of the app
  have none and keep 24 hours. "Send anyway" reuses the id, so it cannot log twice either.
- Two new kinds, `edit_time` and `delete_time`. An edit may send `X-Base-Version`, and a 409
  `entry_changed` puts both values in the panel for the person to choose. A delete that finds
  nothing is done.
- **Typing over a queued entry** changes that row only if it was never attempted. Otherwise an
  `edit_time` is added behind it: the server may already have the first version, and would
  refuse the same id with a new body.
- Rows for one entry are sent in order, and one that fails holds back those behind it.
- `/me/timesheet` becomes an offline route. The weeks last loaded are saved on the device for up
  to 7 days, for that person only, and removed at sign-out with the rest.
- Starting a timer needs a connection, and the button says so.

### 7. Names, fields and events

- **`time_week_locked`** (409) replaces `timesheet_week_approved`. A response has one `code`, and
  the old name has only been in `v0.5.0-alpha.1` to `alpha.3`. No stable release returned it.
- **`source`** stays open in the schema (`x-trueppm-enum: "open"`). `jira` is added by ADR-1813.
- **`time_entry.changed`** sends the entry's id and the step's id.
  **`timesheet.status_changed`** sends the user id and the week's start, which is how a
  timesheet is addressed. Neither says what changed. `time_entry.logged` is untouched.

Sending `time_entry.changed` to a project's webhook would tell its admins that someone tidied
their own draft. So both events go only to a **personal webhook**: `Webhook.user`, a third scope
beside project and program, at `/me/webhooks/`. The person always qualifies. Their reviewer
qualifies for what they can read at that moment, and this is checked again before every attempt.

A personal webhook needs a signed-in session and not a token, is limited to five per person,
and gets no exemption from the operator's allowed hosts, because every member can create one.
It is API only in 0.5. This record authorizes raising `OSS_WEBHOOK_EVENT_CAP` from 34 to 36.
`timetracking` sends a signal and `webhooks` listens, so the layers stay the right way round.

### 8. The reviewer's list and exports

`GET /me/reports/` adds planned, logged here and logged in Jira for the week, and the same split
by project. A draft shows nothing but its status.

- **Planned** is the hours booked for the person in the schedule that week, from the daily
  engine behind `/me/people-load/` (`utilization.py`, `_project_engine_rows`). Someone with no
  linked resource has `null`, not 0. Estimates from a task with only an assignee are included and
  marked. Planned hours are never recomputed in `timetracking`.
- **A project the manager cannot open** is added into one "other projects" line.
- **`GET /me/reports/export/`** returns CSV for whole weeks, 13 at most: one row per person,
  project and week, with a draft as one row without figures.
- **`GET /me/reports/{user}/timesheets/{week}/export/`** returns one submitted week: its entries and
  the changes the reviewer may see.
- Both follow today's reporting line, and both pass every cell through the formula guard in
  `projects/risk_export.py:46`.
- **Cost:** a fixed number of queries for any number of people, weeks and projects. A test
  compares 2 people and 1 week with 12 people and 13 weeks.

### 9. What changes for API clients

| Change | Kind | Announced in |
|---|---|---|
| `timesheet_week_approved` becomes `time_week_locked` | Breaking, for clients of the 0.5 alphas | Changelog, `api/errors.md`, `getting-started/upgrade.md` |
| An `id` in a create body is used, where it was ignored | Behavioral | Changelog, endpoint description |
| New fields, routes, events, error codes and one MCP tool | Additive | Changelog, reference, `features/webhooks.md` |
| "2" in the quick log means two hours, not two minutes | Web app only | Changelog |

### 10. Threat model and AI review

| Threat | Answer |
|---|---|
| A reviewer reads edits made before the first submission | One function builds the reviewer's view. Tests cover draft, returned, withdrawn and moved entries |
| A guessed or stolen id reveals or overwrites another person's entry | Same 422 as a body mismatch, and never a write |
| History is altered to hide a change | §3. An operator with database access is still trusted |
| Any member makes the server call an internal address | No allowed-host exemption for personal webhooks, five per person, ids only |
| A former manager's webhook keeps receiving | The right is checked before each attempt |
| A note or project name runs as a formula in a spreadsheet | The existing guard, on every cell |

AI review: an agent can read each new value (`list_my_time_entry_changes` is added to the MCP
server), planned hours say when they include an estimate, agents still cannot write time, and
the history records token writes. No part of it decides anything for a person.

## Alternatives considered

| Option | Why not |
|---|---|
| Keep the forms and share a hook | That is how two parsers came to read "2" differently |
| One component with a variant for the phone list | The list saves many entries and has no timer. It would be two forms in one file |
| History through the existing per-row history tables | They cascade with their row, hold every column and are read by other features |
| History rows with foreign keys set to null | The row would survive without saying whose task it was |
| A database trigger | See §3 |
| A longer `Idempotency-Key` window | The key store grows with every request, and a limit would remain |
| Answer a deleted id with 409 | Clients treat 409 here as "the week is locked". 410 is what the API uses for "was here, is gone" |
| Send the events to project webhooks filtered by who registered them | Other project admins read the delivery log |
| Planned hours from capacity | It answers "was the person available", not "what was this week for" |
| A broadcast to the person's other tabs | ADR-0185 §5 keeps time off the board channel, and refetching on focus is enough |

## Consequences

- One place to fix a log time bug. More than 1,400 lines of old form code are deleted.
- Time typed on a plane arrives once, up to a week later.
- The history grows with every edit and is never cleaned up. Rows are small, and a person makes
  few.
- Notes stay in the history after an entry is deleted. Erasing them on a legal request is a
  database task for the operator until there is a command for it.
- Entries imported or created before the migration do not say who wrote them.

## Implementation notes

- **Layer and packages:** Operations; `api` (`timetracking`, `webhooks`, `projects`), `web`,
  `mcp`.
- **Migrations:** `timetracking` 0009 (new table, nullable columns, a backfill through frozen
  helpers in `timetracking/backfill.py`) and one in `webhooks` (nullable `user`, the scope
  constraint replaced, and on a delivery a nullable `subject`: whose time it is about, kept
  beside the rendered body because a Slack body holds no ids to check the right against).
- **Frozen by:** the OpenAPI drift check and the role and token matrices for routes, the
  documented-codes check for error codes, `OSS_WEBHOOK_EVENT_CAP` for events, and the MCP
  tool-surface test for the tool.
- **OSS or Enterprise:** OSS. An audit export across an organization stays Enterprise.

### Durable Execution

1. **Broker down:** webhook deliveries are rows written with the change and sent later.
   Everything else happens in the request.
2. **Drain task:** the existing webhook drain. None is added.
3. **Orphan window:** the existing webhook one.
4. **Service layer:** `timetracking/changes.py` and `services.py`; `webhooks` receives the signal.
5. **API response:** never depends on a delivery.
6. **Outbox cleanup:** the existing purge of deliveries. `TimeEntryChange` has none, on purpose.
7. **Idempotency:** the entry id, and the unique entry and version in the history.
8. **Failures:** existing dead-letter handling for webhooks. On the device, a refused row stays
   in view with its reason until the person settles it.

### On Acceptance

`scripts/adr-accepted-issue-sweep.py --adr 1810`, run on 2027-01-01: 0 open issues to correct.
