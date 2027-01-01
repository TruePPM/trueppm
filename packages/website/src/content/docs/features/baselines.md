---
title: Baselines
description: Capture an immutable snapshot of your schedule and compare planned dates against where the project actually stands.
documentedFor: "0.5"
---

A **baseline** is a frozen snapshot of your project's schedule at a point in time. Capture
one when you commit a plan to stakeholders, then compare it against the live schedule to
see exactly how far — and which tasks — have drifted.


## Committing the plan

Most projects get their first baseline automatically, by being **committed**.

A project can be created as a **draft** — a plan nobody has agreed to yet. Tick
**Create as a draft** in the footer of the New project sheet; leave it unticked and the
project is created active, which is the default.

A draft is fully writable; what it is not is *visible*. TruePPM holds a draft out of
program rollup, portfolio health, search, My Work and the notification fan-out, so a
half-built plan cannot quietly become part of an aggregate someone reports upward.

Committing ends that. On the project **Overview**, a draft shows a **Draft** chip, and a
Project Manager sees a **Commit plan** button beside **Update status**:

```mermaid
stateDiagram-v2
    [*] --> Active: project created
    [*] --> Draft: created with “Create as a draft”
    Draft --> Active: Commit plan
    note right of Draft
        Excluded from rollup,
        portfolio health, search,
        My Work, notifications.
        Fully editable.
    end note
    note right of Active
        Baseline v1 captured.
        Every edit is an
        amendment from here on.
    end note
```

Committing happens in one step and does two things at once:

1. **Captures `Baseline v1`** and makes it active — including a copy of the working
   calendar the dates were computed against, stored *by value*. A later calendar edit
   therefore changes your variance rather than silently moving the thing variance is
   measured from.
2. **Flips the project from draft to active**, so it joins every aggregate it was held
   out of.

:::note[Ships in 0.5]
When an accepted dependency from another project in the same
[program](/features/program-schedule/) feeds the draft, `Baseline v1` will hold the dates
that dependency gives. In 0.4 it holds the dates the draft computed on its own, so the plan
can show a slip as soon as the program recalculates. If the program's schedule cannot be
computed, the commit will be refused with a `422` and the project stays a draft: check
this project's own schedule and the program's **Schedule** tab for the problem, then commit
again. The program's tab leaves out a draft, so a fault inside the draft shows only in the
draft's own schedule. A `503` means the server
is busy; retry after the time in its `Retry-After` header.
:::

You can keep editing afterwards — committing is not a lock. What changes is that editing
a committed plan is **amending** it: the edit is recorded in the project's
[change history](/features/change-history/) and the people who hold an assignment on the
changed work are notified.

The plan's **changeset**, which ships in 0.5, collects structural amendments so each can be
given a reason afterwards; see [Changing a committed plan](#changing-a-committed-plan-the-changeset).

**You cannot un-commit.** A plan is committed once, so that the anchor every variance
number is measured from cannot move — trying to commit an already-active plan again
is refused.

If you're automating this instead of using the button, the same action over the API
looks like:

```bash
# Commit the plan. Requires the Project Manager role. Returns 409 if already committed.
curl -X POST -H "Authorization: Bearer $JWT" \
  https://trueppm.example.com/api/v1/projects/$PROJECT_ID/commit/
```

```json
{
  "baseline_id": "8f14e45f-ceea-467a-9f6b-2c1a3e9d4b70",
  "baseline_name": "Baseline v1",
  "task_count": 12,
  "assigned_resource_count": 4
}
```

`assigned_resource_count` is how many people hold a resource assignment in the plan you
just committed — the audience the commit concerns. It is **not** a count of notifications
sent; committing sends none. People are notified when their work later *moves*, which is
the amendment path described above.

| Method & path | Purpose | Permission |
|---|---|---|
| `POST /api/v1/projects/{id}/commit/` | Commit the plan; capture `Baseline v1` | Project Manager (`ADMIN`), signed-in session only |

Structured rebaseline reasons and a post-commit changeset view also ship in 0.5.

## Capturing and managing baselines in the app

Beyond the automatic `Baseline v1`, you can capture further baselines at any time — for
example one per phase gate.

From the **Schedule** view, open the toolbar's **More** menu (**Actions** in 0.4 and
the previous layout):

- **Capture baseline** takes a snapshot of every task's current planned dates. It
  requires the Project Manager role, auto-names the snapshot (`Baseline N`), and makes it
  active. A short confirmation first explains what a baseline is and — if one is already
  active — reminds you that capturing a new one keeps the previous baseline in the
  project's history rather than overwriting it. You can also capture from the **Baseline**
  section of a task's detail drawer when no baseline exists yet.
- **Baselines…** opens the baseline manager, where any project member can see every
  baseline (name, capture date, and task count) and which one is active. A Project
  Manager can **Set active** to switch the comparison baseline on a draft plan (a committed plan hides it: its baseline moves only through **Take v2** in the changeset review), and a Project Owner can
  **Delete** one.

:::note[Ships in 0.5]
A Project Manager can also **rename** a baseline: choose the pencil beside its name in the
baseline manager, type a new name and press **Save** (Enter saves, Escape cancels). Only
the name changes. The snapshot and which baseline is active are untouched, and names must
stay unique within the project. In 0.4 a captured baseline's name is fixed.
:::

The same operations are available through the [REST API](#capturing-and-managing-baselines-via-the-api)
for automation. Baseline ghost bars drawn directly on the Gantt canvas and structured
rebaseline reasons are planned for 0.5.

## What a baseline captures

Capturing a baseline records, for every task in the project at that moment:

- the task name (kept even if the task is later deleted),
- planned **start** and **finish** dates,
- **duration**, and any **actual** start/finish already recorded.

Snapshots are **immutable** — once written, a baseline's task rows never change, so a
baseline remains a faithful record of what the plan looked like when you took it. A
baseline notes whether its tasks had computed CPM dates at capture time, so a comparison
can flag a snapshot that was taken before the schedule was fully calculated.

## Multiple baselines

A project can hold **many baselines** — for example one per phase gate — but **one is
active** at a time. The active baseline is the one used for comparison. Activating a
different baseline automatically deactivates the previous one.

## Changing a committed plan: the changeset

:::note[Ships in 0.5]
The changeset, its reason line, the review sheet and the two exits below ship in 0.5. In
the current release a committed plan's amendments are recorded in change history without a
reason, and a Project Manager switches the comparison baseline with **Set active**.
:::

Committing is not a lock. After baseline v1 you keep editing the plan with the same
gestures, and nothing waits for you to explain yourself first. What changes is that every
**structural** edit (adding, moving or deleting a task) joins an open **changeset**: the
set of changes made since the active baseline, each with room for one line of *why*.

- **What counts.** Adding a task or phase, moving one (indent, outdent, reparent, reorder,
  group, ungroup), and deleting one. Date, duration, owner and status edits never join, and
  neither does moving a card between sprints or from the backlog into a sprint.
- **The edit applies first.** An entry is created the moment the edit lands, with no
  reason. A Scheduler, Project Manager (`ADMIN`) or Owner answers it afterwards, or gives
  the reason with the edit itself. A Member's structural edit joins the changeset too, always
  without a reason (a reason sent with a Member's edit is not stored), and someone at
  Scheduler or above answers it.
- **Related acts group.** Acts of the same kind, on the same surface, by the same person,
  within two minutes of each other share one entry and one reason. One multi-select action
  is one entry. Answering an entry closes it, so a later act opens a new one. In the app,
  the Grid, Outline, Timeline and Board are separate surfaces, so a Board drag never joins
  a Grid restructure. Switching view or mode, opening the review, or leaving or reloading
  the page also closes the open entry, so the next act starts a new one.
- **A reason is set once.** It cannot be rewritten afterwards.
- **Undo retracts the act it undoes, and only that act.** Restoring a deleted task takes
  back the delete, undoing a paste or a CSV import takes back the add, and undoing an outline
  restructure takes back the move. An earlier add or a later move of the same task stays
  listed, because it still happened. Undoing the last act in an entry deletes the entry.
- **Not yet in the changeset.** Tasks added by an inbound task push, by promoting a sprint to
  a milestone, by applying a template, or by a recurring task's next occurrence do not open
  an entry yet. That is tracked in
  [#5126](https://gitlab.com/trueppm/trueppm/-/issues/5126). <!-- TODO(#5126) -->

### The two exits

When you review the changeset, there are two equal ways out, and both are recorded on the
project's decision trail:

- **Take a new baseline (v2).** Needs a reason code (approved scope change, sponsor moved
  the commitment, external delay, estimate correction, team change, calendar change) and a
  written reason. It is refused while any change still needs a reason. The changes it
  covers are resolved. Before you confirm, the sheet shows
  [what it would change](#before-you-take-a-new-baseline).
- **Keep the current baseline and let variance stand.** Always available, with an optional
  note. The changes stay listed, and the next structural edit brings the review back.

Re-baselining is for a plan that was re-agreed, not for turning a red number green. Only a
Project Manager (`ADMIN`) or Owner takes either exit, and only from a signed-in session: an
API token cannot re-baseline a plan.

### Before you take a new baseline

The **Take baseline v2** card shows what the decision would do, worked out by the same server
code that then does it: the old and new baseline finish, the milestones that move, how many
tasks get new dates, and what happens to the commitment.

- **Also move the commitment date** is off by default. Re-baselining re-agrees the plan;
  moving the date you promised is a separate decision. Ticked, it sets the project's
  commitment date to the new baseline's finish in the same step and records it in project
  history. It is unavailable while the plan has no computed finish.
- **Project health follows the active baseline either way.** Health compares the P80 forecast
  with the active baseline's finish first, and with the project's commitment date only when no
  baseline is active. So taking a new baseline changes the date health is measured against
  even with the tick off, and the card says so whenever that date changes.
- **Link a decision** is optional. It appears when the project belongs to a program whose
  [decision log](/features/program-decisions/) you can read, and the decision then shows the
  baseline it led to.

You can also start from **Project settings → Baselines → Rebaseline…**. With no open changes
the sheet shows just the impact and the two exits. With changes open it is the same review
sheet as above, so their reasons can't be skipped.

### The change-control trail

**Project settings → Baselines** shows the active baseline, its finish, the computed finish now
with the difference in days, and the working calendar frozen with the baseline. Below it is
the trail, newest first. Each entry says who took or kept which baseline and when, the reason
code and the written reason (or the note, for a baseline that was kept), the change in finish,
whether the commitment date moved, how many changes were open, and the linked decision.

Any project member can read the trail, on a phone too. Entries can't be edited or deleted by
anyone, in the app or through the API. It is a record, not an approval step: nothing waits for
a second person. A linked decision's title shows only to members of its program.

### Reviewing the changeset in the app

Only Schedulers, Admins and Owners see any of this. Members' edits still join the
changeset, and the plan owner answers them.

- **The header.** Once a committed plan has open changes, the project header and the
  Schedule view show **◷ N changes open · M need a reason** with a **⚑ Review N changes**
  button. After you keep the baseline, the button steps down to **◷ N changes · v1 kept**
  until the next structural edit lands.
- **The reason line.** Right after a structural edit, a line under the Schedule toolbar
  says what happened in the system's words, such as *Structural repairs moved · finish
  Nov 14 → Nov 19*, with a **Why?** field. It never takes focus by itself; press
  **⌥W** (Alt+W) to reach the field, type the reason and press Enter. **Esc** or **✕**
  dismisses the line without answering, and the change stays marked.
- **The review sheet.** **Review** opens a sheet that lists changes that need a reason
  first, each with its author, time and finish impact. A change with no reason has a field
  to answer it in place. Below the list are the net effect on the finish and the two exits
  as equal cards. Neither is the default: Enter chooses nothing, and **Esc** or **✕**
  closes the sheet without deciding.
- **On a phone.** Instead of the header, a card at the top of the Schedule shows
  **◷ N changes open since v1** with the date of the first open change, the finish against
  v1 (*Finish Nov 14 → Nov 19 · +3 days vs v1 · as of 15:22*), and **Review N changes**.
  Under it, a note says that adding, moving and deleting tasks is on desktop and what the
  phone can still do (update status, % complete and dates, review the changeset, and give
  a missing reason). **Copy link** copies the page's address, and **Email it to me** opens
  a draft in your mail app addressed to your own account's email only. The sheet fills the
  screen, and the two exits sit in a sticky footer as equal buttons. **Take v2…** opens a
  step for the reason code and the reason. **Keep v1** takes one tap and shows an **Undo**
  for 10 seconds before the decision is recorded.
- **Offline.** Both exits are disabled with **Reconnect to decide**, and the reason you
  typed is kept on the device.
- **If the changes moved.** If someone else changed the plan after you opened the sheet,
  the decision is refused and the sheet reloads the current list.

On a committed plan, the active baseline moves only through this decision. Activating a
different baseline directly is refused, though you can still capture a named baseline to
compare against.

## Capturing and managing baselines via the API

All endpoints are project-scoped and authenticated with a bearer token (`$JWT`);
`$PROJECT_ID` is the project UUID.

```bash
# 1. Capture a baseline (name optional — auto-named "Baseline N" if omitted).
#    Requires the Project Manager role. Snapshots every task atomically.
curl -X POST -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{"name": "Phase 1 commit"}' \
  https://trueppm.example.com/api/v1/projects/$PROJECT_ID/baselines/

# 2. List baselines for the project.
curl -H "Authorization: Bearer $JWT" \
  https://trueppm.example.com/api/v1/projects/$PROJECT_ID/baselines/

# 3. Activate a baseline (deactivates any other). Requires the Project Manager role.
curl -X POST -H "Authorization: Bearer $JWT" \
  https://trueppm.example.com/api/v1/projects/$PROJECT_ID/baselines/$BASELINE_ID/activate/

# 4. Delete a baseline. Requires the Project Admin (owner) role.
curl -X DELETE -H "Authorization: Bearer $JWT" \
  https://trueppm.example.com/api/v1/projects/$PROJECT_ID/baselines/$BASELINE_ID/
```

| Method & path | Purpose | Permission |
|---|---|---|
| `GET /api/v1/projects/{id}/baselines/` | List baselines | Project member |
| `POST /api/v1/projects/{id}/baselines/` | Capture a baseline (auto-named if blank) | Project Manager (`ADMIN`) |
| `GET /api/v1/projects/{id}/baselines/{baselineId}/` | Retrieve (with task count) | Project member |
| `POST /api/v1/projects/{id}/baselines/{baselineId}/activate/` | Make active, deactivate others. On a committed project, refused with `409 use_baseline_decision` | Project Manager (`ADMIN`); signed-in session only from 0.5 |
| `GET /api/v1/projects/{id}/changeset/` | Open changes since the active baseline, unanswered first, with counts, the finish against the baseline and `_provenance` | Any project member |
| `PATCH /api/v1/projects/{id}/changeset/entries/{entryId}/` | Answer an entry's reason once (`{"reason": "..."}`). A second answer is `409 reason_already_set` | Scheduler (`SCHEDULER`) |
| `GET /api/v1/projects/{id}/baseline-decisions/` | The decision trail, newest first | Any project member |
| `GET /api/v1/projects/{id}/baseline-decisions/preview/` | What taking a new baseline would do: finish before and after, milestones that move, tasks with new dates, the commitment date and what health is measured against. Add `?commitment_moved=true` to preview the tick | Project Manager (`ADMIN`) |
| `POST /api/v1/projects/{id}/baseline-decisions/` | Take a new baseline (`kind: "taken"`) or keep this one (`kind: "kept"`). Send `expected_open_count`; a stale count is `409 changeset_changed`, and an unanswered change blocks `taken` with `409 changeset_unreasoned` naming the entries. With `taken`, `commitment_moved: true` also moves the project's commitment date to the new finish, and `decision` links a program decision | Project Manager (`ADMIN`), signed-in session only |
| `PATCH /api/v1/projects/{id}/baselines/{baselineId}/` | Rename a baseline (`{"name": "..."}`, required, trimmed, at most 255 characters, unique per project; other fields in the body are ignored). `PUT` is not supported. Ships in 0.5 | Project Manager (`ADMIN`) |
| `GET /api/v1/projects/{id}/baselines/{baselineId}/acknowledgment/` | Whether you have confirmed editing against this baseline, and when. Ships in 0.5 | Any project member |
| `POST /api/v1/projects/{id}/baselines/{baselineId}/acknowledgment/` | Record that you are editing against this baseline. No body; a repeat keeps the first record. Refused on an archived project. Ships in 0.5 | Team Member, Project Manager or Project Admin (not Resource Manager or Viewer); signed-in session only |
| `DELETE /api/v1/projects/{id}/baselines/{baselineId}/` | Delete a baseline | Project Admin (`OWNER`); from 0.5 the active baseline takes a signed-in session |

## Baseline bars on the Gantt

:::note[Ships in 0.5]
Baseline bars on the Gantt ship in 0.5. In 0.4 the comparison is the per-task table
described in [Comparing against the plan](#comparing-against-the-plan).
:::

While a baseline is **active**, the Schedule draws it behind your tasks: a hollow outline
spanning each task's baseline start and finish, sitting just behind the live bar. Where a
task has slipped or been pulled in, the outline is left showing on the side where the bar
moved away from the plan, so you can see which work moved across the whole schedule at once.

- Turn it on or off with **Baseline** in the toolbar (in **More** when the window is narrow), or
  with **Display → Chart → Baseline bars** in the previous layout. The control appears only when
  there is a baseline to draw, and the choice is remembered in your browser.
- The legend names it while it is drawn.
- One baseline is drawn at a time: the active one, unless you choose another (below).
- Phases (summary rows) and milestones are marked only where they moved by a day or more. A
  phase gets a thin whisker from its baseline finish to its current finish and a signed label
  such as `+5d` (later than planned) or `−3d` (earlier). It is not outlined, so on-plan phases
  stay clean. A milestone gets a hollow diamond at its baseline date, joined by a whisker to
  the filled current diamond. The legend adds **Baseline slip** while at least one is drawn.
- A task added after the baseline was captured has no outline.
- The signed labels count **working** days, the same numbers as the comparison page. In the
  previous layout they count **calendar** days, so the two can differ across a weekend or holiday.

### Marking only what moved

The redesigned Schedule outlines a task only where it moved from the baseline, so the outlines
that remain are the changes. In the previous layout every task in the baseline is outlined.

- A task whose start or finish moved by one working day or more gets the outline. To ignore
  small moves, choose **More → Mark moves of 3+ working days** or **5+ working days**.
- A task that finishes later also gets a whisker from its baseline finish to its current finish
  and a label such as `+4d`. One that finishes earlier gets only the label, `−2d early`. The
  label is left out where a dependency arrow or another label needs the space.
- **More → All baseline bars** outlines every task in the baseline, for a full review. Both
  settings are remembered in your browser.
- The legend says which moves are marked, for example **Moved 3+ days from baseline**. When no
  listed task moved that far it says so, so a chart without outlines is not mistaken for a
  baseline that failed to load.
- If TruePPM cannot work out what moved, every task is outlined and the legend reads
  **Baseline: could not check what moved**. If it worked that out earlier but the latest check
  failed, the earlier marks stay and the legend adds **(out of date)** until a check succeeds.
- The marks update a few seconds after a recalculation finishes.
- On a plan with more than 5,000 moves, the chart marks the 5,000 largest, later or earlier, and
  the legend gives the number.

### Drawing a baseline that is not active

In **More → Baselines…** (**Actions → Baselines…** in 0.4 and the previous layout), any
project member can choose **Show on Gantt** on a baseline.
This changes only the view. It does not activate the baseline, and project health is still
measured against the active one. If you had turned baseline bars off, choosing a baseline turns
them back on, as does following **Show … on the Gantt** from the comparison page, or opening a
shared link to a baseline for the first time in a browser tab. Reloading the page or going back
leaves them off.

While another baseline is drawn, a label at the bottom right of the chart reads, for example,
**Showing Baseline 1 · health uses Baseline 2**, and the legend marks it **(not active)**.
**Show active baseline** switches back. The choice is part of the page address
(`?baseline=`), so a link to the Schedule carries it. Phones draw no baseline bars.

## Comparing the whole project against a baseline

::::note[Ships in 0.5]
0.4 and earlier compare one task at a time (below). The project-wide read is in 0.5, and it is **experimental**: see [experimental endpoints](/api/stability/#experimental-endpoints).
::::

```bash
curl -H "Authorization: Bearer $JWT" \
  "https://trueppm.example.com/api/v1/projects/$PROJECT_ID/baselines/$BASELINE_ID/variance/?min_days=1"
```

Any project member can read it. It works against any baseline of the project, not only the active one.

- Each row has `start_delta_working_days` and `finish_delta_working_days`. **Positive means later than the baseline.** They count working days on the project's calendar, so a Friday finish that moves to Monday is `1`. This differs from the per-task comparison below, which counts calendar days.
- `min_days` (default `1`) lists a task when its start or finish moved by at least that many working days. `0` lists every task that is in both the baseline and the project.
- `added` and `removed` count tasks with no counterpart. They are not listed as rows.
- Rows are ordered by finish slip, latest first, 50 per page (`page=`).
- `cause` is the server's one-line explanation of the task's **current** finish, and `derivation_ref` holds the `task_id` and `quantity` to pass to [`GET /api/v1/projects/{id}/schedule/derivation/`](/api/reference/scheduling/#derivation-why-a-value-is-what-it-is) for the full chain. A summary task reads "Rolled up from its subtasks." with no ref. `cause` is `null` when the server has none, for example while a recalculation is pending. Both keys follow the Dependencies area: they are omitted for an agent token that cannot read it. `causes_unavailable` is `true` when the server was too busy to work causes out; every `cause` and `derivation_ref` is then `null`, and a retry returns them.
- A delta is `null` when either side has no date. `has_cpm_dates: false` means the baseline was captured before the schedule had computed dates.
- `summary` is the "what moved" rollup over **every** row, so it is the same on every page:
  - `tasks_moved` counts tasks whose start or finish moved by at least `min_days` working days (at least 1, so `min_days=0` never counts an unmoved task). `tasks_finishing_later` and `tasks_finishing_earlier` count those whose **finish** moved by that much. They do not add up to `tasks_moved`: a task whose start alone moved is counted as moved but neither later nor earlier.
  - `finish_slip_working_days_total` adds up the finish slips of the tasks finishing later.
  - `top_slip` is the task whose finish slipped most, with its `cause` and `derivation_ref`. It is `null` when nothing finishes later.
  - `project_finish` holds the latest finish in the baseline (deleted tasks included, because that is the finish that was committed), the latest finish now (added tasks included) and `delta_working_days` between them. It is read the way the program dashboard reads the project finish: a phase ending on a milestone at the start of a Monday ends at the start of that Monday. `delta_working_days` is `null` when either side has no finish, and when `has_cpm_dates` is `false` (then `baseline_finish` is `null` too).
  - Summary tasks are not counted, so one slip is not counted twice on the task and on its parent. The rows still list them, so add up `summary`, not the rows.

The MCP server exposes the same read as `get_baseline_variance`.

### Baseline drift on the project Overview

The project Overview shows a **Baseline drift** panel for the active baseline, both on the redesigned Overview (the default from 0.5) and on the previous layout's Overview: how far the project finish moved, how many tasks moved and in which direction, the total finish slip, how many tasks were added and removed since the baseline, and the task that slipped most, with the server's explanation of its current finish. Every figure is the variance `summary` above. With no active baseline, the panel says so and links to the Schedule, where you can set one. When the active baseline was captured before the schedule had computed dates, or no task has dates on both sides, the panel says the baseline can't be compared rather than reporting that nothing moved. The panel is hidden on Agile projects, along with the critical path.

## Comparing two baselines

::::note[Ships in 0.5]
Comparing one baseline with another is in 0.5. Its API is **experimental**: see [experimental endpoints](/api/stability/#experimental-endpoints).
::::

With two or more baselines, **Compare baselines** will appear in **More → Baselines…** on
the Schedule and in **Project settings → Baselines**. The page opens on the two newest, older
first, and both can be changed or swapped. It will show:

- how many tasks moved, the total finish slip in working days, how far the project finish
  moved, and how many tasks were added and removed;
- each task's start and finish in both baselines, with the move as a sign and a word
  (**+6d later**, **−2d earlier**);
- on request, the tasks that did not move;
- **Show … on the Gantt**, which draws the first baseline on the Schedule.

The same comparison is available to scripts:

```bash
curl -H "Authorization: Bearer $JWT" \
  "https://trueppm.example.com/api/v1/projects/$PROJECT_ID/baselines/$FROM_ID/compare/$TO_ID/?min_days=1"
```

Any project member can read it. Neither baseline has to be active, and nothing is changed or recalculated.

- Each row has both baselines' dates (`from_start`, `from_finish`, `to_start`, `to_finish`) and `start_delta_working_days` and `finish_delta_working_days`. **Positive means later in the second baseline.** Swapping the two ids negates every delta.
- `presence` is `both`, `only_in_from` or `only_in_to`. A task in one baseline only is always listed, with null deltas, and is never counted as moved.
- Working days are counted on the project's calendar **as it is now**. A baseline does not store holidays, so editing the calendar can change a delta. `calendar_matches_capture` is `false` when the project's calendar id or working week differs from the one recorded at capture, and `null` when none was recorded. It does not detect an edited holiday or calendar layer.
- `summary` covers every row, on every page. Summary tasks are not counted, so one slip is counted once. `is_summary` and `is_milestone` describe the task as it is today.
- There is no cause on a row: the dependencies that drove each set of dates were not captured. For why the plan was re-baselined, read its baseline decisions.
- Rows are ordered by finish slip, largest first, 50 per page. `min_days` (default `1`) filters tasks present in both; `0` lists them all.

The MCP server exposes the same read as `get_baseline_comparison`.

## Comparing against the plan

Once a baseline is **active**, opening a task in the Schedule view shows a **Baseline**
section in the task detail drawer with the planned-vs-current comparison for that task:

![The Baseline section of a task's detail page, expanded: the active baseline's name and capture date above a Field / Current / Baseline / Delta comparison table](../../../assets/screenshots/task-detail-baseline.webp)

| Planned (baseline) | Current (live) | Delta |
|---|---|---|
| Start / finish at capture | Start / finish from the latest CPM run | Variance in days (e.g. `+3 days`) |

The same per-task comparison is available directly from the API:

```bash
# Active baseline vs current schedule for a single task.
curl -H "Authorization: Bearer $JWT" \
  https://trueppm.example.com/api/v1/projects/$PROJECT_ID/tasks/$TASK_ID/baseline/
```

The response is discriminated by `has_baseline` / `in_baseline`: it reports no baseline,
a task added after the baseline was taken, or a full comparison row with
`start_delta_days` / `finish_delta_days` (positive = slipping later than planned).
Both are calendar days, measured in working time: a milestone shown at the start of a
Monday is at the same point as one shown at the end of the Friday before it, so a
milestone baselined at Friday's end and now shown at Monday's start reads `0`, not `3`.
From 0.5 a phase will be read the same way as the milestone that ends it: it will be at the
start of its finish day only when every task finishing that day is. A task deleted or
removed from the schedule since the capture will keep the edge the capture stored for its
day, because a baseline does not record which phase a task was in, and a deleted task does
not move with its phase. For the same reason a task moved to another phase since will be
counted under its new one, and either phase can then be off by the edge of that one day. A
baseline captured before 0.5 stored the end of the day for every phase, so a phase it
recorded that way can show a gain of one working day (`-3` calendar days) when an unrelated
task finishing at the end of that day is deleted or removed.
Each task in a baseline's detail (`GET /api/v1/projects/{id}/baselines/{baseline_id}/`,
`tasks[]`) records which edge of the day its finish sat on as `finish_at_day_start`.
For a baseline captured before TruePPM recorded it, the finish is read as the end of its day.

The task list carries the same comparison on every task, so a client does not have to
subtract dates itself: `baseline_finish_variance_days` is the forecast finish against the
active baseline's finish, and `schedule_variance_days` is the actual finish of completed
work against it. Both are measured in working time the same way and are `null` when
either date is missing. The baseline chip on a board card and in the task drawer shows
`baseline_finish_variance_days`.

`current_start` and `start_delta_days` compare against the task's **span**
(`scheduled_start` — see [the bar vs. the remaining-work
window](/features/schedule/dates/#the-bar-vs-the-remaining-work-window)), not the
narrower *remaining-work* window that `early_start` shrinks toward as an
in-progress task approaches completion. Comparing against the remaining-work
window would make `start_delta_days` grow purely from progress being
reported, not from any actual schedule slip.
