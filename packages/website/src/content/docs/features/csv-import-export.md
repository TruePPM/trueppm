---
title: CSV / Excel import & export
description: What TruePPM's CSV and Excel surfaces can and cannot do — the round-trip table, the file format, the import wizard, the column-alias reference, the limits, and why a CSV is not a backup.
documentedFor: "0.5"
---

TruePPM reads and writes CSV and Excel files so data can move between a
spreadsheet and a schedule. This page tells you exactly what each surface does,
what it does **not** do, and which file to use when CSV is the wrong tool —
then covers the import wizard and the reference tables for anyone scripting
against the endpoints directly.

:::caution[A CSV is not a backup]
A CSV file holds one flat list — tasks, or risks — with no hierarchy beyond a
WBS column, no version, and no way to represent a whole project. It is for
moving a table between tools.

To back up, archive, or move a project between instances, export a
**[JSON seed or an export bundle](/administration/data-export/)** instead. That is
the format built for it.
:::

Most teams that have never used dedicated project software still run a real
schedule — in Excel, or in a Google Sheet shared over email. For them the
barrier to adopting TruePPM is not features, it is **getting the existing plan
in without retyping it**. CSV / Excel import removes that barrier: upload the
sheet, confirm what each column means, and TruePPM builds a CPM-schedulable
network from it — tasks, durations, dates, a WBS hierarchy, dependencies, and
assignees. This is also the import path for the many tools that export CSV —
Asana, Trello, Basecamp and others all produce a CSV you can feed directly to
this endpoint.

:::note[An offline import, not a live connector]
Like [MS Project](/features/msproject-import-export/) and
[Jira](/features/jira-import/) import, this is a **one-way, file-based,
point-in-time** migration. TruePPM never talks to your spreadsheet's source,
never authenticates against it, and never writes anything back.
:::

## What round-trips, and what doesn't

"Round-trips" means: export it, import it back, and get the same thing.

| Surface | Export | Import | Round-trips? |
|---|---|---|---|
| **Risks** | Yes | Yes | **Yes** — the two are counterparts |
| **Tasks** | Yes | Shipped in 0.4 | **No** — see below |
| **Labels** | No | Yes | **No** — import-only; there is no label export to round-trip from |
| Sprints, resources, calendars, dependencies | No | No | — |

### Why tasks don't round-trip

The task CSV export is a **snapshot of what's on your screen**. Three of its
eight columns are values TruePPM *calculated* rather than values you entered:

| Column | Where it comes from |
|---|---|
| `WBS` | your outline |
| `Name` | you |
| `Start` | **calculated** — the earliest the scheduler can start this task |
| `Finish` | **calculated** — the earliest it can finish |
| `Duration (days)` | you |
| `Progress (%)` | you |
| `Status` | you |
| `Critical` | **calculated** — whether it's on the critical path |

The task import that shipped in 0.4 reads `Start` and `Finish` as dates *you are
committing to*. So if you export tasks to CSV and import that file back, you get
new tasks whose committed dates are yesterday's calculated output — not a copy of
your project.

Use the export to hand someone a status table. Use a
[JSON seed](/administration/data-export/) to move the project.

The file is named `tasks-view-<project>.csv` (from 0.5; earlier releases name it differently) so it is not mistaken for a portable
export, and its header spellings (`Duration (days)`, `Progress (%)`) are ones the
importer already recognizes, so a round trip is *attemptable*; only the committed-versus-
calculated dates make it lossy. Making the two into genuine counterparts is part of the
identity-preserving round trip planned for 0.5 (issue #1959).

## Risks

The Risk Register's **Export CSV** and **Import CSV** actions are symmetric: a file
exported from one project imports cleanly into another. See
[Risk register](/features/risk-register/) for the workflow.

Columns: `ID`, `Title`, `Status`, `Category`, `Response`, `P`, `I`, `Severity`,
`Owner`, `Mitigation Due Date`, `Trigger`, `Contingency`, `Description`.

From 0.5 the export follows the interchange dialect (earlier releases, including 0.4, export display labels and `Jun 9, 2026`-style dates): UTF-8 with no byte-order mark, dates as
ISO `YYYY-MM-DD`, and `Status`, `Category` and `Response` as their stored values
(`MITIGATING`, `PROJECT_MANAGEMENT`) rather than display labels. The importer still
accepts the older display labels and `Jun 9, 2026`-style dates, so files exported
before this change import unchanged. Excel opens a BOM-less UTF-8 file as ANSI by
default; if non-ASCII characters look garbled, use **Data > From Text/CSV** and pick
UTF-8.

Only `Title` is required. On import:

- `ID` and `Severity` are ignored — IDs are assigned per project, and severity is
  always calculated from probability × impact.
- `Owner` is matched against **the project's own members** by email, username, or
  ID. Someone who isn't a member of the project can't be assigned by a file; that
  row imports with the risk unassigned and a warning.
- An unrecognized status, category, or response imports the row anyway and warns.
- A probability or impact outside 1–5 skips that row — a stray value there usually
  means the columns were mapped wrong, and guessing would be worse.

A larger file than the [risk import limit](#limits) is rejected outright
rather than partially imported, so a truncated import can never look like a
successful one.

## Tasks

Task CSV **export** is available today from the Table view's **CSV** toolbar
action. It exports the rows currently shown — your filters and sort apply.

Task CSV and Excel **import** shipped in 0.4. Upload the sheet, confirm what
each column means in the wizard below, and TruePPM builds a
CPM-schedulable network from it — tasks, durations, dates, a WBS hierarchy,
dependencies, and assignees.

## What a good spreadsheet looks like

The importer expects a **header row** followed by task rows. Nothing else is
required — every column below is optional except the task name. Download the
[known-good template](#download-the-template) if you want a target shape to
paste into.

The commonest spellings, per field. This table is **hand-copied from the
importer's alias map and is not exhaustive** — a previous version of this page
claimed it could not drift from itself, and by the time anyone checked it was
missing fourteen aliases (#2892). For the authoritative list, read
`available_fields` in the preview response
([`POST …/import/csv/preview/`](#1-preview--nothing-is-saved)), which the wizard's
own column dropdown is built from. And you never need the list at all: any header
the importer does not recognize is one you can map by hand on step 2.

| TruePPM field | Header spellings recognized |
|---|---|
| Task name **(required)** | `Name`, `Task`, `Title`, `Task Name`, `Activity`, `Summary` |
| ID | `ID`, `Task ID`, `UID`, `No`, `Number`, `Ref`, `Key` |
| WBS / phase | `WBS`, `WBS Code`, `Phase`, `Level`, `Outline`, `Outline Number` |
| Duration | `Duration`, `Days`, `Effort`, `Estimate`, `Work Days` |
| Start | `Start`, `Begin`, `Start Date`, `Planned Start` |
| Finish | `Finish`, `End`, `Due`, `Due Date`, `Planned Finish` |
| % complete | `% Complete`, `Percent Complete`, `Done`, `Progress` |
| Assignee | `Assignee`, `Owner`, `Resource`, `Assigned To`, `Responsible` |
| Allocation | `Allocation`, `Units`, `Percent`, `Capacity` |
| Predecessors | `Predecessors`, `Depends On`, `Dependency`, `Blocked By`, `After` |
| Milestone | `Milestone` |
| Notes | `Notes`, `Description`, `Comment`, `Detail` |
| Labels | `Labels`, `Label`, `Tags`, `Tag`, `Category`, `Component`, `Stream`, `Workstream` |

Matching is **case-insensitive, punctuation-insensitive, and plural-aware**, so
`% Complete`, `%complete` and `Percent Completes` all resolve to the same field.
Anything the importer cannot place is shown to you as unmapped rather than
silently dropped, and you can assign it yourself before committing.

### Columns that can appear more than once

Most fields take exactly one column — two `Name` columns is a mistake, so the
second is reported as a duplicate and dropped rather than merged.

**Labels and Predecessors are the exceptions.** Both accept several source
columns, and the values are unioned onto the task:

- A sheet carrying `Tags`, `Component` **and** `Team` gets all three as labels.
- An MS Project export that spreads dependencies across `Predecessor 1` and
  `Predecessor 2` gets both links. The same reference appearing in two columns
  is one relationship, not two.

If auto-detection places only one of them, map the others to the same field
yourself in the [column overrides](#2-override-any-column-you-disagree-with).

### Labels

One cell can carry several labels, separated by `,` `;` or `/` — the same
convention the assignee column uses. `safety, rework` becomes two labels.

Names are matched against your project's **existing label catalog,
case-insensitively**, so importing a sheet that says `Safety` into a project
that already has `safety` reuses the existing label instead of creating a
near-duplicate you then have to merge. The catalog's spelling wins. Labels that
do not exist yet are created and given distinct colors.

Labels are **project-scoped**: a label of the same name in another project is a
different label and is not matched.

An import is capped at 100 distinct labels and 20 per task, and label names are
shortened to 50 characters. Exceeding a cap does not fail the import — the
excess is reported as a row warning and everything else is imported.

### Rows that are skipped

- **Blank rows** — ignored entirely.
- **Rows whose first cell starts with `#`** — treated as comments, so you can
  annotate the sheet without breaking the import.

## How the hierarchy is read

TruePPM builds a real WBS tree, and it recognizes the two ways spreadsheets
actually encode one:

**A WBS / outline column.** Dotted codes map straight to the tree:

```text
WBS   Name
1     Discovery
1.1   Stakeholder interviews
1.2   Requirements draft
2     Build
2.1   Data model
```

:::note[Ships in 0.5]
The WBS-code limits below ship in 0.5. In the current release an extremely deep or
wide code is not checked and can fail the whole import with a database error.
:::

A dotted code may be at most 100 levels deep, with at most 18 digits in any one
level. A code past either limit is **ignored with a warning**
(`excessive_indent_depth`), and that task is placed at the top level instead of
failing the import. Indentation and bare-number depths are clamped to 100 levels.

**Indentation in the name column.** Two spaces (or one tab, or one leading dot)
per level — the convention most hand-built sheets use:

```text
Name
Phase One
  Design
  Build
    Backend
    Frontend
```

Both produce the same nested schedule.

## How dependencies are read

The predecessor column accepts the MS Project shorthand, comma- or
semicolon-separated:

| Cell | Meaning |
|---|---|
| `3` | Finish-to-Start on task 3 |
| `3FS+2d` | Finish-to-Start on task 3, with 2 days of lag |
| `5SS` | Start-to-Start with task 5 |
| `9FS-1d` | Finish-to-Start with 1 day of lead |
| `6,7` | Two Finish-to-Start predecessors |

References resolve against your **ID column** when the sheet has one, and against
**row position** otherwise — so both an MS Project-style export and a hand-typed
sheet work without changes.

:::caution[A circular predecessor column rejects the whole file]
If your predecessors form a cycle (task 1 depends on 2, and 2 depends on 1), or a
summary row is linked to a row indented under it (in either direction), the
import is rejected **before anything is written**. A cyclic network has no
critical path, so importing it would produce a schedule the engine cannot
compute. Fix the loop in the sheet and re-upload. The error names the two rows involved.
:::

:::note[Ships in 0.5]
Refusing a link between a summary row and a row nested under it ships in 0.5. In
the current release such a link is imported, and every recalculation of the project
then fails.
:::

A Start-to-Start or Start-to-Finish predecessor that points at a **summary row** (a
row with rows nested under it) is not created, because a summary cannot drive a link
from its start ([scheduler conventions](/features/scheduler-conventions/)). The rest
of the file still imports, and the import result's `warnings` list names each skipped
link. Ships in 0.5; in the current release the link is imported and the project's
schedule then stops recalculating until it is deleted or retyped.

## Assignee matching

:::note[Ships in 0.5]
Project-scoped matching ships in 0.5. In the current release an assignee name is matched case-insensitively against the workspace-wide Directory, and every unmatched name creates a new resource with no warning and no cap.
:::

Assignee names are matched only against the project's roster and members (matched by id, email, username or exact name, case-insensitive; a value matching more than one person is warned and left unbound), never the workspace-wide library. Anyone who matches nobody gets a warning naming the first source line, how many further lines repeat it, and the column and a new resource, up to `IMPORT_MAX_RESOURCES_CREATED` per import; past that one summary line names up to three of the people refused, their assignments are skipped, and `resources_refused_names` in the result lists them all. See [Resource matching](/features/msproject-import-export/#resource-matching).

## Assignee allocation

:::note[Ships in 0.5]
Allocation columns and `Name:NN` suffixes ship in 0.5. In the current release every
assignee on an imported row is assigned at 100%, whatever the file says.
:::

By default every assignee is assigned at 100%. Capacity, utilization and the heat map
all sum those assignments, so a partly-allocated person looks fully booked unless the
file says otherwise. Two spellings set the allocation:

- **An Allocation column** (`Allocation`, `Units`, `Percent`, `Capacity`) applies to
  every assignee on that row.
- **A `:NN` suffix on a name** sets one person: `Ana:50; Bob` assigns Ana at 50% and
  Bob at 100%. This is the same grammar as the `@ana:50` token in the schedule grid.

When both are present the per-name suffix wins and the column fills in the names that
have none. Only a *trailing* `:` followed by a number counts, so a name such as
`Team: Core` is left alone.

Values are **percentages**: `50`, `50%` and `62.5` are accepted. A bare `0.5` means half
of one percent, not half a person, because the schedule grid's `@ana:NN` token has no
fraction form. Values clamp to 1%-200% instead of failing the import. A blank,
non-numeric or zero cell keeps the 100% default, so a file without the column imports
exactly as before. If the same person is named twice in one cell, the last allocation
wins.

Header matching ignores case, punctuation and a trailing plural "s", so `Allocation %`
and `Unit` also match. Only a whole-header match counts: `Resource Allocation`,
`Work Units` and `Team Capacity` are not detected and need a remap in the wizard.

Two pitfalls. A column headed exactly `Percent` is read as allocation, not progress, so
rename a progress column with that header (`Percent Complete` maps to progress) or
remap it in the wizard. And inside a multi-value cell a comma always separates
assignees, so `Ana:62,5` is read as `Ana:62` and a second assignee named `5`; write the
decimal with a period (`Ana:62.5`).

## Dates, durations and percentages

**Durations** may be written as `5`, `5d`, `5 days`, `16 hours` (converted on an
8-hour day) or `2 weeks`. A duration of `0` marks the row as a milestone.

**With a start and a finish but no duration column**, the duration is the number of
working days from start to finish, both included, on the project's calendar
(weekends, holidays and shutdowns do not count), so the schedule finishes on the date
in your file. A finish on a non-working day schedules to the last working day before
it, and a row that spans only non-working days gets one day.

**Percent complete** accepts `50`, `50%`, or Excel's native `0.5`.

**Either decimal convention works.** `3.5` and `3,5` both mean three and a half
days, and `0,5` means 50 % complete exactly as `0.5` does. Where a separator is
genuinely ambiguous the importer resolves it by convention: a comma with exactly
three digits after it is thousands grouping (`1,500` is fifteen hundred), a
period is always a decimal point (`1.500` is 1.5), and when both appear the last
one is the decimal mark (`1.234,56` and `1,234.56` are both 1234.56).

**Dates** are read as `YYYY-MM-DD` unambiguously. For slash dates the importer
scans the **whole file** before deciding: if any row is unambiguously
day-first (`13/04/2026` cannot be a month), every slash date is read day-first.

The wizard's map step has a **Date order** control, and it states the evidence
for whatever it chose — naming the row, the column and the value that settled
it, so you can check the claim against your own file:

> **Auto read this file as D/M/Y (day first).** Row 14 is “13/04/2026” — there
> is no 13th month, so the file can only be day-first. All 486 values in Start
> and Finish fit that reading.

Four settings are offered:

| Setting | What it does |
| --- | --- |
| **Auto** (default) | Scan the file and settle the order from the first self-identifying value |
| **M/D/Y** | Read every slash date month-first |
| **D/M/Y** | Read every slash date day-first |
| **ISO** | Accept only `YYYY-MM-DD`; a slash date is reported as unreadable rather than guessed at |

### When the file identifies nothing

`Design,03/04/2026,05/04/2026` is a valid date pair under **both** conventions,
and the difference is a one-day task or a forty-four-day one. Auto cannot
resolve that, and says so rather than quietly picking: the block shows both
readings with the duration each produces, and the button reads **Confirm M/D/Y
and continue** so the convention being accepted is named before you press it.

Nothing is blocked — a genuinely ambiguous file still imports — but the choice
is explicit, and the convention the import ran under is recorded on the import
request.

### Scripting against the endpoint

Both `POST …/import/csv/preview/` and `POST …/import/csv/` accept a
`date_order` field: `auto` (the default), `mdy`, `dmy`, or `iso`. An unknown
value is rejected with a `400` rather than silently falling back to `auto` — a
misspelled parameter that quietly reverted would import March dates while the
caller believed they had asserted day-first.

The preview response reports what it resolved and why: `date_order_resolved`,
`date_order_ambiguous`, `date_order_evidence` (`{row, column, value, reason}`),
`values_matched` / `values_failed`, and — for an ambiguous file —
`date_order_readings`, both conventions with the dates and duration each
produces for one sample row.

## The wizard

### Getting to it

There are two ways in, and which one you want depends on whether the project
already exists.

**Starting from a spreadsheet.** Choose **Create & import spreadsheet** in the
new-project flow. TruePPM creates the project and opens the wizard on arrival, so
you go from "I have a plan in Excel" to mapping columns without stopping at an
empty project in between. When you have no projects yet, the **My Work** screen
offers the same thing as **Import from a spreadsheet**, and the previous layout's sidebar
does too. In the new layout that ships in 0.5, a brand-new user lands on **Home**, which
will offer it as well.

**Importing into a project you already have.** Open its **Schedule**, then
**More → Import from spreadsheet (CSV/Excel)…** (**Actions** in 0.4 and the previous
layout).

Both routes open the same wizard. The import always needs a project to import
*into*, which is why the first route creates one for you rather than deferring it
— but that is a detail of the plumbing, not a step you perform.

Importing requires the **Scheduler** role or above on the project. Creating a
project does not require any project role (you become its Owner), so the
create-and-import route is open to anyone who can create a project.

### The three steps

The wizard walks the three steps below so you never have to call the API
yourself.

**Step 1 — Upload.** Drag a `.csv`, `.tsv`, `.txt`, `.xlsx`, or `.xlsm` file onto
the drop zone, or pick one. Files over the size cap are rejected before the
upload runs, so you do not wait on a request that is certain to fail.
**Download a template** here if you want a known-good shape to paste into —
it is the same file the [template endpoint](#download-the-template) serves.

**Step 2 — Map columns.** Every detected column is listed with the TruePPM field
it will import into, already filled in from auto-detection — you confirm rather
than map from scratch. Change any dropdown that is wrong, or set one to
**Don't import** to ignore that column. The first parsed rows sit underneath, so
you can see what the mapping actually produces.

Columns the importer had to guess at are flagged **Guessed — check this**, and a
count above the table tells you how many are waiting on you. A column that lost a
tie for a field — two headers both matching `Name`, say — reads **Not imported —
another column already uses this field**, so it is never just mysteriously blank.
Columns matched exactly carry no note at all: silence is the confident state, and
badging all of them would bury the ones that need an eye.

Anything the parser decided about the **file as a whole** appears under **How we
read this file** — which worksheet was read, how ambiguous dates were resolved,
whether the row cap bit. These are not row problems; they are choices made on
your behalf, and they are repeated on step 3 because that is the last screen
before the import commits.

If a **required** field has no column mapped to it, **Next is disabled** and the
wizard says which field is missing. This is deliberate: a spreadsheet with no
recognizable task-name column imports *zero tasks*, and a silent no-op is a worse
outcome than a blocked button.

Changing a mapping and pressing **Re-check mapping** re-runs the preview **on the
server**, so what you confirm on step 3 is what the parser genuinely produced —
not a client-side guess at what your change would do. Only the columns *you*
changed are pinned; everything else is detected fresh, so a guess you never
looked at still comes back flagged as a guess rather than quietly counting as
reviewed.

**Step 3 — Confirm and import.** The wizard shows the row count, how many tasks
and resources will be created, and **names every column that will not be
imported** rather than dropping them quietly. Rows that will be *lost* and rows
that will merely *land with a field defaulted* are counted separately, because
they are different decisions.

In 0.5 a file over the row cap will be **rejected whole** at this step: nothing will
be imported, and the error will name the cap and your file's row count, so you can
split it. This will ship in 0.5 and replace the 0.4 behavior, where the first 5,000
rows are imported and the rest reported as skipped.

**When it finishes**, you get the number of tasks created and, if any rows had
problems, a list of them **by spreadsheet line number** so you can fix them at
source. **View schedule** takes you to the imported plan.

On a clean import — every row landed and the parser had nothing to report — that
button is already focused, so <kbd>Enter</kbd> takes you straight to the
schedule. When there *is* something to read, it is **Close** that is focused
instead, so you are not walked past the line numbers on your way out.

## The three endpoints

The wizard is a client of the same three endpoints, documented here for anyone
scripting an import.

### 1. Preview — nothing is saved

`POST /api/v1/projects/{id}/import/csv/preview/` parses the file and returns the
detected column mapping, the first ten parsed rows, the task and resource counts,
and any row-level problems. **It writes nothing.** Use it to confirm the mapping
before committing.

It also reports `existing_task_count`, `projected_task_count`,
`recommended_task_ceiling`, and `exceeds_recommended_ceiling` — whether committing this
import would carry the project past the Schedule's tested-comfortable size (see
[Limits](#limits) below). Advisory only: nothing in the response, or in committing
anyway, is refused.

### 2. Override any column you disagree with

Send a `column_map` alongside the file — a JSON object of
`{"header": "field"}` — to pin a column explicitly. An override always beats
auto-detection. Map a column to `""` to have it ignored.

### 3. Commit

`POST /api/v1/projects/{id}/import/csv/` queues the import and returns
**`202`** with an `import_request_id`. The import runs asynchronously; poll
`GET /api/v1/projects/{id}/import/csv/{import_request_id}/` for its terminal
status and summary.

## Partial success is a result, not a failure

A real spreadsheet has a few bad cells in it, and for spreadsheet data that's
the normal outcome — not an exceptional one. A row with an unreadable date, an
unreadable duration, or a predecessor that matches nothing **still imports**,
minus that one field, and the problem is reported against its row number — the
same number you see in Excel's row gutter.

```json
{
  "tasks_created": 5,
  "plan_tasks_created": 5,
  "parked_row_count": 0,
  "review_branch_name": "",
  "row_error_count": 2,
  "error_count": 0,
  "warning_count": 2,
  "row_errors": [
    { "row": 3, "column": "Start", "code": "bad_date", "severity": "warning",
      "message": "Could not read 'not-a-date' as a date; the start was left unset." },
    { "row": 5, "column": "Predecessors", "code": "unknown_predecessor", "severity": "warning",
      "message": "Predecessor '99' does not match any row; the link was skipped." }
  ]
}
```

### Nothing is silently dropped: the Import review branch

Some rows cannot become a task at all — today, a row with no name in the column
you mapped to **Name**. Those rows are **not discarded**. They are imported into
an **Import review** summary branch appended at the bottom of the outline, one
task per row, each named for the spreadsheet row it came from and carrying that
row's original cell values in its notes.

```text
1  Discovery
   1.1  Stakeholder interviews
   1.2  Requirements draft
2  Build
3  Import review              ← added by the import
   3.1  Row 7 — no task name
   3.2  Row 9 — no task name
```

Fixing one is an ordinary edit: rename it and it becomes a normal task, or
delete it. Both are undoable and both broadcast to anyone else on the project,
because they are the same operations you would use on any other task — the
import creates no special repair mode. Once the branch is empty, delete it too.

The wizard says this **before** you commit, on the confirm step, so the branch is
never something you discover afterwards.

:::caution[Parked rows are project data, and they stay]
A parked row's original cell values are stored on a real task and are readable by
everyone on the project, down to the **Viewer** role — the same as any other
imported task. Before this, an unresolvable row's values were discarded. So if a
sheet carries columns you did not intend to import (rates, personal contact
details), delete the review branch once you have worked through it rather than
leaving it in the plan.
:::

Three summary fields describe it:

| Field | Meaning |
|---|---|
| `tasks_created` | Every task row written, the review branch included. |
| `plan_tasks_created` | Your plan alone — what "imported N tasks" is allowed to claim. |
| `parked_row_count` | Rows that landed in the review branch instead. |

The preview endpoint reports the same split before you commit, as `task_count`
(the plan) and `parked_row_count`.

### Undo an import

The wizard's result step carries an **Undo import (⌘Z)** action once a completed import
has created or parked any rows. Applying it removes every row the import wrote — plan
rows and Import review placeholders alike — except any you (or a teammate) have already
edited since; those are left in place, together with any row above them in the outline,
and the confirmation names how many. Undo is a
single step per import and is only offered for a completed import, never a failed or
still-running one.

**Importing and undoing an import both need the Project Manager role**, the same as
MS Project and Jira import. In 0.5 a Resource Manager will no longer be able to run a spreadsheet
import (on 0.4 they can); they can still read the status of an import. If your role is
below Project Manager, the wizard says so in place of the Undo control rather than
offering an action the server would refuse, and `⌘Z` is left alone. The rows an import created are ordinary tasks, so you can still delete them
yourself, or ask a project manager to undo the import. The status endpoint reports the
answer as `can_undo`, so an API client can make the same decision without hard-coding
the role table.

### Severity: did the row become a task?

Every diagnostic carries a `severity`, and it answers exactly one question:

| Severity | Meaning |
|---|---|
| `warning` | The row **imported**, with one field dropped or defaulted — a bad date, an unreadable duration, a predecessor that matched nothing. |
| `error` | The row **did not join the plan**. It is parked in the Import review branch instead, with its values intact. Today the only cause is a row with no task name. |

They are counted separately (`error_count` / `warning_count`) rather than totalled,
because the two are not the same event: seven warnings means seven tasks landed slightly
lossy, while one error means a row of your spreadsheet is waiting for you rather than
being part of the schedule. Both are returned by the preview endpoint too, so you can
see the split **before** committing.

The terminal screen groups the diagnostics **by cause** rather than listing one
line per row — four hundred rows with the same wrong date format is one edit,
not four hundred — and offers them as a CSV download so you can work through
them next to your spreadsheet.

Only a **structurally unusable** file fails outright: no header row, no column
that could be the task name, unreadable bytes, or a cyclic predecessor column —
and in that case nothing is written.

### Imported dates are a starting point, not gospel

Dates you import are constraints the scheduling engine **re-derives** on the
project's calendar, so a date can move — a task starting on a non-working day
will not stay there. The confirm step says so before you commit, whenever a
column is mapped to a date field.

## Who can import and export

- **Importing tasks** requires the **Scheduler** role or above (Scheduler,
  Admin, or Owner) on the destination project. Members and Viewers are denied.
  The preview endpoint is gated identically — it parses an uploaded file, so it
  is not a lighter-privilege surface just because it saves nothing.
- **Importing risks** requires the **Member** role or above (Member,
  Scheduler, Admin, or Owner).
- **Exporting** requires the same permission as the equivalent
  [JSON export](/administration/data-export/) of the same data. A CSV export
  isn't a lower-privilege action just because the file is smaller.

## Limits

| Limit | Default | Setting |
|---|---|---|
| Task import upload size | 10 MB | `TRUEPPM_CSV_IMPORT_MAX_UPLOAD_MB` (0.4: `CSV_IMPORT_MAX_UPLOAD_MB`) |
| Task import data rows | 5 000 | `TRUEPPM_CSV_IMPORT_MAX_ROWS` (0.4: `CSV_IMPORT_MAX_ROWS`) |
| Task import `.xlsx` uncompressed size | 100 MB | `TRUEPPM_CSV_IMPORT_MAX_UNCOMPRESSED_MB` (0.4: `CSV_IMPORT_MAX_UNCOMPRESSED_MB`) |
| Risk import upload size | 2 MB | — |
| Risk import data rows | 500 | — |
| Characters in a single cell (task and risk import) | 131 072 | — |
| Levels in a dotted WBS code | 100 | — |
| Digits in one level of a dotted WBS code | 18 | — |

A task import over its row cap is **rejected outright** with a `400` naming the
cap and the file's row count (`code: row_limit_exceeded`, `row_count`,
`max_rows`), rather than partially imported; on 0.4 the rows past the cap were
skipped and reported instead. A risk import over its cap is also rejected
outright. See
[CSV / Excel import limits](/administration/configuration/limits/#csv--excel-import-limits)
for operator configuration.

:::note[Ships in 0.5]
The `TRUEPPM_`-prefixed task-import setting names and the per-cell and WBS-code limits in this table ship in 0.5; 0.4 reads the three task-import settings without the prefix. From then, a cell over
the limit is **rejected with a 400** that names the limit, rather than failing with a
server error, and a WBS code over its limits is ignored with a warning and the task
placed at the top level. Until then, the current release fails the import with a
server error in both cases.
:::

## Excel specifics

- **Only the first worksheet is imported.** Extra sheets are ignored and you are
  told how many were skipped.
- **Values, not formulas.** The workbook is read with cached values, so a cell
  containing `=SUM(...)` imports as the number Excel last computed.
- `.xlsx` and `.xlsm` are accepted. The legacy `.xls` format is not — re-save it
  as `.xlsx` or export it as CSV.

Two more things will bite you when working with Excel, and neither is specific
to TruePPM:

### Your file opens as a single column

If your regional settings use a semicolon as the list separator (common across
much of Europe), Excel will open a comma-delimited file as one column. Fix it
without changing the file:

1. Open Excel, then **Data → From Text/CSV** (rather than double-clicking the file).
2. Choose **Comma** as the delimiter.

TruePPM always writes comma-delimited files on purpose. Adapting the separator to
each machine would mean the same file meant different things on different
computers — which is exactly what disqualifies CSV as an authoritative format.

### Your file imports as gibberish, or is refused

Excel's **"Unicode Text (\*.txt)"** export writes UTF-16, not UTF-8. TruePPM reads
it correctly when it carries a byte-order mark, which Excel adds. A UTF-16 file
saved *without* that mark is indistinguishable from Windows-1252 bytes, so the
importer **refuses it** with "the decoded content contains NUL bytes" rather than
importing every cell with a NUL between each letter. Re-save as **CSV UTF-8** and
upload again.

The same refusal covers a `.xlsx` renamed to `.csv`, and any other binary file
that reaches the CSV reader.

### Excel changed your data

Opening a CSV in Excel and saving it can silently alter the contents: leading
zeros disappear, long numeric strings become scientific notation, and anything
that looks like a date is rewritten in your machine's local format.

TruePPM's importers tolerate the common damage — including dates written back as
`Jun 9, 2026`. They can't tolerate all of it. If an import produces unexpected
values, re-export from the source tool and import the file **without** opening it
in Excel first.

## Download the template

**Download a template** on step 1 of the wizard saves a known-good CSV with the
canonical headers and a worked example demonstrating nesting, a lagged
dependency, a Start-to-Start link, a zero-duration milestone, and a multi-value
Labels cell.

The same file is served by `GET /api/v1/import-templates/csv/` for scripted use.
The endpoint requires authentication, so it needs your bearer token — pasting the
URL into a browser address bar will not work.

## The file format

Every CSV TruePPM writes or reads follows the same rules
([RFC 4180](https://www.rfc-editor.org/rfc/rfc4180)):

| | |
|---|---|
| **Separator** | Comma |
| **Encoding** | UTF-8 written. On import, a byte-order mark decides the encoding — UTF-8, UTF-16 and UTF-32 marks are all honored, so Excel's "Unicode Text" export reads correctly. Without a mark the importer tries UTF-8 then the Windows-1252 / Latin-1 fallbacks, and **refuses** the file if the result is not readable text rather than importing mojibake. From 0.4 the risk-register importer uses the same decoder |
| **Decimal mark** | Period or comma; see [Dates, durations and percentages](#dates-durations-and-percentages) |
| **Line endings** | CRLF written; either accepted |
| **Quoting** | Fields containing a comma, quote, or newline are wrapped in `"`; embedded quotes are doubled |
| **First row** | Column headers. Their **order doesn't matter** on import — only their names |
| **Dates** | `YYYY-MM-DD` |
| **Blank rows** | Skipped |
| **Rows starting with `#`** | Skipped — use them for comments |
| **Unrecognized columns** | Ignored, with a warning. They never fail the import |

The full normative definition is the
[data interchange specification](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/specs/data-interchange.spec.md).

## What CSV can't do

Collected in one place, because these are properties of the format rather than
things still to be built:

1. **One flat list per file.** No nesting, no cross-references between entity
   types, no version marker.
2. **No identity, so no updates.** Import always *creates*. There is no CSV path to
   modify a task or risk that already exists.
3. **No dependencies on export.** The task export column set (WBS, Name, Start,
   Finish, Duration, Progress, Status, Critical, Total/Free float) carries no
   predecessor column, so a round-tripped export loses the dependency network —
   re-import the original source file if you need dependencies back. Import is
   richer than export here: the predecessor column reads all **four** dependency
   types and lag (see [How dependencies are read](#how-dependencies-are-read)).
4. **No comments, attachments, time entries, or history.**
5. **Excel reformats data**, so a file that has been opened and re-saved is no
   longer guaranteed to match what TruePPM wrote.
6. **Not a backup.** No version, no manifest, no integrity check, and no way to
   represent most of a project.
7. **Calendars and working-time exceptions don't import.** Imported tasks use
   the project's calendar.
8. **Baselines, sprints, and board columns don't import.** Set these up in
   TruePPM after import.
9. **Three-point (PERT) estimates don't import.** A single duration column
   maps to duration only.
10. **Cross-project dependencies don't import.** Import is scoped to one project.
11. **Resource rates, capacity, and calendars don't import.** Assignees are
    matched or created by name; everything else about them stays unset.

For anything on that list, use
[JSON export or an export bundle](/administration/data-export/).

## Related

- [Data export](/administration/data-export/) — JSON seeds and full project bundles
- [Risk register](/features/risk-register/) — the risk CSV workflow
- [MS Project import & export](/features/msproject-import-export/) — for schedules coming from Project
- [Jira import](/features/jira-import/) — for issue sets coming from Jira Server / Data Center
- [Bring your existing plan in](/getting-started/bring-your-plan-in/) — decision table for which importer to use
- [Seed data schema](/architecture/seed-data-schema/) — the canonical JSON format
- [Deployment sizing](/administration/sizing/#tested-envelope) — the Schedule's tested-comfortable task count, and why importing well under the row cap can still exceed it
