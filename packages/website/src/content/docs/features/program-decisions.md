---
title: Program Decision Log
description: Track the calls a program is waiting on — each with an owner, a due date, and the owner's own impact estimate — until they are made.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The program decision log ships in **0.5**. The current release has no program-level
decision log; the closest thing is the project [Decisions](/features/decisions/) view,
which collects decision-flagged task notes. In the 0.5 preview, the **Decisions** tab
is reached from **More** in the redesigned shell (`?ff=shell_v2`), or directly at
`/programs/<key>/decisions` in either shell.
:::

A program waits on decisions: a vendor go/no-go, a scope cut, a release date. The
**program decision log** keeps each of those calls in one place, with the person who
owns it, when it is due, and what the owner expects it to change, until somebody
makes the call.

## How it differs from project Decisions

The project [Decisions](/features/decisions/) view is a record of what a team **already
decided**, written as notes on tasks. The program decision log tracks a call **before it
is made**: it has an owner, a due date, and an open state. A decision can be logged
here and later explained in a task note. The two features are separate and neither
one feeds the other.

## The log

Open a program, then **More → Decisions**. The page has two lists:

- **Awaiting**: decisions that are still open, soonest due first. Undated decisions
  come last. A decision past its due date reads **Overdue**.
- **Made**: decisions that have been made, most recent first, each with the date it
  was decided.

On a wide screen each list is a table. On a phone the awaiting decisions are cards, and the
made ones start collapsed under **Made** with their count.

A decision that is **withdrawn** leaves both lists. The record is kept, and nobody
has to pretend the call was made.

A program with no decisions shows **No decisions logged**.

## Logging a decision

Choose **Log a decision** and fill in:

| Field | Notes |
|-------|-------|
| **Decision** | Required. The call being waited on, e.g. "Go or no-go on the vendor cutover". |
| **Owner** | Optional. Any member of the program. |
| **Due date** | Optional. |
| **Owner's impact estimate** | Optional free text, e.g. "recovers 2 days · P80 back to Dec 5". |

On an awaiting decision, its owner sees **Record outcome**, which moves it to Made and
records the date. A decision with no owner shows **Make me the owner** instead.
**Withdraw** removes it from the log. On a made decision, **Reopen** moves it back to
Awaiting. A made decision cannot be withdrawn directly: reopen it first.

### The impact estimate is the owner's, not the engine's

TruePPM does not compute the impact estimate. It is text the owner typed, and it is
always shown with the label **Owner's estimate** and **as of** the date the decision was
last changed. It is never styled like a forecast figure. Editing any field of the
decision moves that date. Impact computed from a linked task or risk against the live
P80 is planned separately ([#4773](https://gitlab.com/trueppm/trueppm/-/issues/4773)).

## Who can do what

The log follows the program's [roles](/features/programs/):

| Action | Role |
|--------|------|
| Read the log | Viewer and up |
| Log, edit, withdraw, reopen | Team Member and up |
| Record outcome in the app | The decision's owner, if Team Member or up |
| Delete a decision | Program Manager and up |

The API lets any Team Member set the status. The log records decisions and never gates them,
so there is no approve or reject.

A closed program's log is read-only. Deleting is held one tier above editing because
the log is a record. To take a decision off the log, withdraw it.

## Linking a task or risk

Through the API, a decision can link to **one** task or **one** risk. The linked item
must belong to a project in the same program, and you must be a member of that
project to set the link. A program member who is not in the linked project still
sees that a task or risk is linked, but not its name.

## The baseline a decision led to

A Project Manager who [takes a new baseline](/features/baselines/#before-you-take-a-new-baseline)
can link the decision behind it. The decision then reads **Led to Baseline v3** with the
project's name, and links to that project's change-control trail. The link stays when a later
baseline replaces that one. A program member who is not in the project sees that the
decision led to a new baseline, but not the project or the baseline's name.

## Backups and exports

The workspace backup archive includes the decision log. The program seed export
does not include decisions yet
([#4776](https://gitlab.com/trueppm/trueppm/-/issues/4776)), so a program exported
and re-imported that way arrives without its decision log.

## API

```
GET    /api/v1/programs/{program_id}/decisions/?status=awaiting|made|withdrawn
POST   /api/v1/programs/{program_id}/decisions/
GET    /api/v1/programs/{program_id}/decisions/{id}/
PATCH  /api/v1/programs/{program_id}/decisions/{id}/
DELETE /api/v1/programs/{program_id}/decisions/{id}/
```

`decided_at` is set by the server when `status` becomes `made` and cleared on reopen.
It cannot be written directly. The full schema is in the
[API reference](/api/reference/).
