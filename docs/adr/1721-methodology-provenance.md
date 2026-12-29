# ADR-1721: Who set the methodology, and when

- **Status:** Accepted
- **Date:** 2026-12-27
- **Issues:** #3297, #2824
- **Amended:** 2026-12-29 (#3430), see the amendment at the end
- **Relates to:** ADR-0041 (methodology preset), ADR-0107 (workspace default and lock),
  ADR-1460 (workspace switches and who may see the name behind one)

## Context

A methodology change reshapes a project for everyone on it, and the settings page says only
what the value is. The three scopes need the date of the last change and the person who made
it. The issue left the source open: (a) stamped columns, (b) a new record table, or (c) read
the change records that django-simple-history already keeps. (c) was the default, unless its
read cost was bad.

## Decision

### 1. Projects and programs: stamped columns, not the change records

The read cost of (c) is fine. Measured on PostgreSQL 16 with 200 projects of 300 records
each (60,000 rows): one query, 0.29 ms planning, 0.19 ms execution, 11 shared buffers, and a
median round trip of 0.96 ms, against 0.55 ms for a stamp.

(c) fails on correctness. The retention job deletes `HistoricalProject` rows older than
`HISTORY_RETENTION_DAYS`, 90 by default. After that, "never changed" and "changed before the
deletion" look the same, so the line would tell a team that nobody configured a value that
someone chose. A record that a schedule deletes cannot answer a question about the past.

`MethodologyStampedModel` therefore adds two facts to `Project` and `Program`:
`methodology_set_at` and `methodology_set_by_label`. `save()` writes them when the stored
value moves. The name is a copy, not a foreign key, so it survives the account. A write with
no signed-in person (a worker, a command, an API token) records the date with no name.
A token is not its owner signing in. A workspace change made with a token is flagged
`via_api_token` on its settings record; the record keeps the owner as actor, and this
line shows the date with no name.

A third column, `methodology_origin_unknown`, is storage only. The migration sets it for a
row whose records cannot prove either answer. It never reaches a payload.

`Project` had no creation date, so it gains a nullable `created_at`.
The migration adds the column empty and only then turns on `auto_now_add`. Adding it in one
step would date every existing project to the day of the upgrade. The backfill then dates only
the projects whose creation record still exists. The line omits a date it does not have.

### 2. Workspace: the existing settings record, corrected

Workspace saves already write a `workspace_settings_changed` row that is never deleted. It
listed every field the request carried, and the page sends all of its fields on each save, so
it named people for changes they did not make. It now lists only settings whose stored value
moved, is not written when nothing moved, and carries `fields_basis: "changed"`.

A row without `fields_basis` predates this and cannot support a name or a date. When the
newest row that mentions the methodology is one of those, the server answers "not known".

### 3. The payload: null is not absent

`GET .../methodology-provenance/` returns `created_at`, `set_at` and `set_by`.

- `set_at: null` means the value never changed. The page says so.
- `set_at` missing means the server does not know. The page renders nothing.

No flag spells this out, because a flag can disagree with the field beside it.

### 4. Who sees the name

The server returns the name to a signed-in person who may write the field at that scope:
Scheduler on a project, Admin on a program, workspace Admin. Everyone else who can read the
object gets the date. API tokens never get the name, as with the workspace switches.

A name that is withheld and a name that does not exist are both `null`, and the page shows
the same sentence for both. This keeps a reader from learning which one it is.

### 5. The line describes the object, not the value in force

Under a workspace lock the line keeps reporting the object's own saved value. That is the
value that returns when the lock is lifted, and the control above already says it is locked.

## Alternatives considered

- **Read the change records (c).** Rejected for the retention reason above.
- **Exempt methodology rows from retention.** Rejected: it would keep whole project snapshots
  forever, against a period the operator chose, to retain one date.
- **A new table (b).** Rejected: nothing asks for more than the last change.
- **A foreign key to the person beside the label.** Rejected: nothing would read it.

## Consequences

- Adding a new way to write `methodology` with a queryset update would skip the stamp. None
  exists today. Writes must go through `save()`.
- The upgrade backfill reads change records, which do not say whether a token made the
  write. A backfilled row can carry a token owner's name.
- During a rolling upgrade, a change made by a pod still on the old version is not stamped.
  The line then shows the earlier answer until the next change.
- A project Scheduler can see this name while the project activity record hides names below
  Admin. The rule here follows who may change the setting.
- Workspace changes made before the settings record existed cannot be told from "never
  changed". Both arrived in 0.3, so only pre-release builds of 0.3 can have this gap.

## Amendment, 2026-12-29: choosing the value already stored counts (#3430)

**Why.** Methodology is NOT NULL with a Hybrid default at every scope, so a project whose
team chose Hybrid still read "never configured". The maintainer chose to widen the facts
above over adding a nullable methodology column. Resolution (ADR-0107) is unchanged: it
never reads these columns.

`set_at` now means "when the value was last set". `null` means nobody has set it. It is
written:

- on any change of the stored value, as before;
- on a project or program create whose request names `methodology`;
- on an update that names the stored value, only while `set_at` is null (this includes a
  row marked `methodology_origin_unknown`, which it settles).

It is not written by a create that fills the value from a default, a template, a seed, an
import or `copy_settings_from`. A client that has to send such a value on a project or program create
passes the create-only `methodology_is_default: true`; an update that sends it `true` is refused
with `400`. There is no new column.

**Workspace.** The settings record stays the source. A save that names the stored methodology
lists it in `fields` only when no `fields_basis: "changed"` row names it yet, so a later
repeat takes no attribution. `fields_basis: "changed"` therefore also covers that first
choice.

**Clients.** A client must send `methodology` only when a person picked it. The web pages
that save a whole form (workspace methodology, program general, onboarding) send it only
when it moved; the create forms leave a preselected value out.

**No backfill.** An existing row keeps what it had. A value picked at create before this
change still reads "No choice recorded" until someone sets it, because nothing recorded it.

**Offline sync.** No column, payload field or tombstone rule changes. The stamp columns are
not in the sync delta. The first-time record on an update is part of an ordinary save,
which already bumps `server_version`.

Section 3's `set_at: null` and Section 1's "when the stored value moves" read as above from
this date.
