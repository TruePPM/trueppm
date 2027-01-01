# ADR-1751: The non-human resource profile, and a review limit the server computes

## Status
Accepted (2026-12-29), #1836.

## Context

P3M layer: Programs and Projects, OSS. ADR-0190 left the AI-agent half of its worker model to
a second phase. #1836 asks for kind, throughput, concurrency, review capacity and a "budget
cliff"; #4808 builds the form and allocation rows and may compute nothing itself.

`max_units` already drives every capacity read. The issue's example is a resource that
finishes 12 units a day, holds 3 tasks at once and gets 2 hours of review a day, with an
effective rate of 8. No field it names says how long one review takes, so 8 cannot be derived.

## Decision

1. **`resource_kind`** on `Resource`: `person` (default), `ai_agent`, `machine`, `crew`.
   Every existing row is a person. A resource with no user account is not evidence of
   anything else, so nothing is guessed.
2. **Concurrency is `max_units`, not a column.** `concurrency` is that value read as a whole
   number. Three one-unit tasks on a resource that holds three are therefore full, not 300%
   over, in every load read. The API accepts either name and refuses two that disagree.
3. **`throughput`** is units per working day at 100%, for the whole resource. Concurrency does
   not multiply it.
4. **Review capacity** is `review_hours_per_day` and `reviewer`, plus the missing input,
   **`review_minutes_per_unit`**. In the example it is 15.
5. **The server computes the limit** (`review`): `review_rate` = hours x 60 / minutes, and
   `effective_rate` = the lower of that and `throughput`. The result is `review_bound`,
   `not_review_bound`, or `not_computable` with the first missing input as the `reason`. The
   object repeats its inputs, so a client can explain it. 0 minutes states that a unit needs
   no review.
6. **`usage_ceiling` with `usage_ceiling_unit`** (`tokens`, `iterations`, `calls`) is the
   issue's `budget_cliff`. It is renamed because "budget" reads as money. **It never carries a
   currency or a cost basis**; that belongs to the Enterprise cost model. Nothing counts usage
   against it in 0.5: it is a stated limit.
7. **`agent`** links an AI agent resource to a row on the Agents page (an `ApiToken`). It
   grants nothing, and no permission or assignment rule reads it. It is not the ADR-0112
   actor identity, which stays in the audit log.
8. **Non-human resources are not costed and have no account.** Linking a user or setting a
   rate is refused, and a person who has either cannot change kind. This replaces the sentence
   in ADR-1324 that let a non-human carry a rate.

### Which field applies to which kind

| Field | Person | AI agent | Machine | Crew |
|---|---|---|---|---|
| `throughput`, `concurrency`, `review_hours_per_day`, `review_minutes_per_unit`, `reviewer` | no | yes | yes | yes |
| `usage_ceiling`, `usage_ceiling_unit` | no | yes | yes | no |
| `agent` | no | yes | no | no |
| User account, `cost_rate` | yes | no | no | no |

A write that would leave a field on the wrong kind is refused, not cleared. A kind change that
would give `max_units` a new meaning must send it again. A roster `units_override` on a
non-human is a whole number too, and a kind change is refused while a live roster holds an
override that would read differently (anything but 0 or 1).

### Changing the kind while work is planned

**A change between a person and a non-human is refused while the resource has current work**
(decided by the maintainer, 2026-12-29). Otherwise a 60% booking stays 60 but turns from 60%
of a person's week into 0.6 of one task at once, and every load figure moves with no one
having changed the plan. The refusal is a 400 on `resource_kind`, code
`resource_has_current_work`, and says to remove the work first. It gives counts only, because
the Admin may not be able to see every project behind them.

- **Current** means a live roster row whose booked share (`share_pct`) has not ended, or an
  assignment on a task that is not deleted and not complete. Archived projects count, as they
  do in the load reads. Work in a deleted project does not. A roster row that deactivating the
  resource took off counts too, for the booking and for the roster override, because restore
  brings it back.
- **Finished history does not block**, because nobody can remove it and the kind would become
  permanent. It is not converted. A past 60% booking then reads as 0.6 of a task at once, so
  load figures for past weeks are in the new unit.
- A change between two non-human kinds is allowed: both read capacity as tasks at once.
- **Concurrent writes.** The kind change locks the resource row. A booking takes the same
  lock, and an assignment written through the API holds the row until it commits
  (`hold_resources`). One that started first is therefore counted. One that waited behind the
  change is saved against the new kind, like a request sent a moment later. Three things can
  still slip past: an import or sample load in progress, a completed task reopened, and a
  deleted task or project restored. Their assignments then read in the new unit.

### Who reads what

| Data | Readers |
|---|---|
| Kind, the numbers, `review` | Any signed-in user, like the rest of the catalog |
| `reviewer`, `reviewer_name` | Workspace Admin, and the reviewer |
| `agent`, `agent_name` | Workspace Admin in a signed-in session. The Agents page refuses tokens, and so does this |

All writes need workspace Admin, as for every other field here.

**This is not a surveillance surface** (ADR-0104). The hours are entered by the team, never
measured. The reviewer's name is withheld. Hours are not summed for a reviewer named on
several resources, because that total would be a load figure about a person.

## Alternatives considered

| Option | Why not |
|---|---|
| A `concurrency` column | Two sources for one fact, and every load read would call a busy agent over-allocated |
| Assume a review time per unit | An invented constant behind a figure people plan with |
| Compute the limit in the web client | An API or MCP client could not see it |
| Put the profile on `ProjectResource` | The New resource form creates a workspace row, and a machine does not change per project |
| Throughput per kind of task | Not built at first, because tasks have no field that says which kind of output they produce. Added on 2027-01-01 with this number as the default: see the amendment for #5622 |

## Consequences

- The verdict trusts what was entered. If the reviewer leaves, the stated hours stay until
  someone edits them.
- `review` does not move a date. Effort and throughput enter scheduling through the library
  function ADR-1718 describes.
- `effective_rate` ignores the calendar and the usage ceiling.
- A v1 seed export has no field for the kind, so it still writes a non-human as a person. The
  v2 export carries the profile (schema 2.3) without the reviewer or the agent.

## Design gates

- **enterprise-check: OSS.** One team describing its own workers. The unit list has no
  currency, and a test holds it.
- **ai-review:** the verdict is a server fact with its inputs and a reason (checks 1 and 2).
  Writes are held by database constraints as well as the API (3). No decision to record (4).
  Team level only (5).
- **threat-model: n/a.** The agent link carries no authority and adds no reader: only a
  workspace Admin in a session sees it, and that person already sees every agent.

## Implementation notes

- Packages: `api`; `web` follows in #4808. Not `scheduler`.
- Migration `resources.0022`: columns with a database default or nullable, and two check
  constraints that every existing row satisfies.
- Durable execution: n/a. No task, dispatch or broadcast; the catalog is not board state.

## Maintainer decisions (2026-12-29)

The field name (`resource_kind`) and the home of the profile (the workspace `Resource`)
were decided first. On acceptance the maintainer also decided:

1. `review_minutes_per_unit` stays, an input the issue did not name, so the effective rate
   can be derived.
2. `throughput` covers the whole resource, not each concurrent task.
3. The issue's "budget cliff" is named `usage_ceiling`.
4. A cost rate on a non-human resource is refused, superseding that part of ADR-1324.
5. Seed schema 2.3 leaves out the reviewer and the agent.
6. Changing a person to a non-human, or back, is refused while the resource has current
   bookings or task assignments.

## Amendment (2026-12-31, #5620)

`POST` and `PATCH /resources/` accept a write-only `calendar_preset: "always_on"`, refused
beside a non-null `calendar`. It sets `calendar` to a shared library calendar with seven
working days, 8 hours and no exceptions, created under an advisory lock on first use. It is an
ordinary calendar, not a flag on the resource, so every load read that already lets a
resource's own calendar win needs no new rule. The sprint capacity read did not do that and
now does.

## Amendment (2027-01-01, #5622): throughput per kind of task

An agent that drafts 20 documents a day but reviews 5 pull requests a day cannot be described
by one number. A non-human resource may now list **kinds of task** (`task_kinds`, table
`ResourceTaskKind`, 20 at most): a name and a `throughput`, a `review_minutes_per_unit`, or both.

1. **Which figure applies.** A row's own figure, else the resource's. `throughput` also covers
   every kind that is not listed. A row with neither figure is refused, as it would only copy
   the fallback. The fallback is read, never copied into the row.
2. **The limit is the same function.** Each row carries `review`, from `review_limit` with the
   figures that applied, and repeats them. The review hours are the resource's whole day, so a
   row answers "a day of only this" and rows do not add up. The resource's own `review`, and
   the **review-bound** mark on the Team tab, still read the single figures alone.
3. **Concurrency still multiplies nothing** (Decision 3). #1835 was corrected to match on
   2027-01-01.
4. **Written with the resource**, as one list that replaces the stored one. There is no
   endpoint of its own, so the role, the row lock, the preview and the idempotency key of a
   resource write all cover it. Same readers and writers as `throughput`. Names are unique per
   resource, ignoring case.
5. **A person has none.** A change to a person is refused until the list is sent as `[]`. A
   change between non-human kinds keeps it. No constraint can compare the two tables, so the
   row lock holds this rule, and the seed import applies the same plain rules.
6. Seed schema 2.3, not yet released, carries the rows. So does the workspace archive.

**Not wired: nothing says which kind a task is.** `Task.type` names how work is tracked
(story, bug, spike), labels are free and many to a task, and custom fields differ by project, so
none of them can choose one row. A new Task field would be a second classification to keep up,
with no reader until #1835 turns effort into duration in 0.6. So no task is matched to a row, no
date moves, and #1835 decides how a task names its kind.

| Option | Why not |
|---|---|
| A JSON column on `Resource` | No unique name and no check on a figure in the database |
| `/resource-task-kinds/`, like `/resource-skills/` | A form save becomes several requests that can half fail, and a kind change could race them |
| Share the review hours out between the kinds | It needs the mix of work, which nobody has stated |

- **enterprise-check: OSS.** One team describing its own workers, like the rest of this ADR.
- **ai-review:** each verdict is a server fact with its inputs and a reason, and the limits hold
  for an API client as for the form. An agent token without full scope cannot write it.
- **threat-model: n/a.** No new endpoint, reader or credential.
- **Migration** `resources.0023` creates one empty table. An older pod ignores it.
