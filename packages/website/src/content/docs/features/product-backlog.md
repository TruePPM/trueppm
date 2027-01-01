---
title: Product backlog & scoring
description: The Product Owner's priority-ordered backlog — epics and stories, acceptance criteria, Definition of Ready, and WSJF/RICE prioritization.
documentedFor: "0.5"
---

:::note[Added in 0.3]
The product backlog was added in the **0.3 "agile team"** milestone, available since
the `0.3.0-alpha.1` pre-release (Jun 28, 2026).
:::

The product backlog is the **Product Owner's** home surface: a single, priority-ordered
list of the work a team will deliver, expressed in agile vocabulary — epics, stories,
acceptance criteria — with no WBS or critical-path jargon required. It lives at
**Projects → (a project) → Product backlog**.

## What "backlog" counts

As a count, "backlog" means one set: the **product backlog**. It holds the stories in
Backlog status that are not in a sprint. Epics and phases are not counted. From 0.5,
the other counts that used the word will have their own names, and each will state its
filter when you hover or focus it. "Backlog forecast" is the name of the Overview card, a
feature name and not a count; it forecasts the remaining sprint work, not the product
backlog:

| Where | 0.5 wording | What it counts |
|---|---|---|
| Product backlog | "X of N stories ready" | The product backlog. |
| Board rail and toolbar | "N ideas in the inbox" | Tasks in Backlog status, including any already in a sprint; summary tasks are left out. |
| Overview forecast | "the remaining sprint work (N pts)" | Points of unfinished, non-epic tasks in sprints that are not completed or canceled. |
| Sprints health badge | "N tasks in no sprint and no phase" | Tasks in any status with neither; summary tasks and milestones are left out. |
| Line under the Schedule strip | "+ N Backlog items … aren't counted" | Tasks in Backlog status with no dates that are not in a sprint. Sprint-targeted tasks are counted separately in the same line. |
| Board Queue layout | "Next up · ready to pull" | Tasks in Not started status; summary tasks are left out. |

## Landing here after creation

Applying an agile template from the Start sheet lands the new project directly on
this page, its backlog already standing — epics, stories, and points in place, not an
empty "add your first task" card. Template rows arrive over the board's live
connection a moment after creation; while they're still arriving, the page shows a
brief "Setting up your backlog…" skeleton instead of the ordinary empty state, so a
genuinely empty backlog and a not-yet-arrived one never read the same.

From 0.5 a template will open the **[Board](/features/board/)** instead. This page lists
only stories, and a template can be made of plain tasks, which the Board shows and this
page does not. A blank agile project will still open here.

A **Not [iteration]-assigned** strip (the label follows the project's configured
iteration term — Sprint by default) summarizes stories with no sprint commitment yet
and how many of those are still unestimated. It is the same "committed vs. not"
concept the Schedule view's unscheduled counts show for waterfall work, read here in
backlog terms.

## Where this lives in the story

The product backlog feeds [Sprint planning](/features/plan-sprint/): the Product Owner
grooms and orders work here, and the team pulls from the top of it into a sprint. From
**this page**, that pull is planning-only — grooming never assigns work to a sprint
directly (sprint sovereignty is preserved; see [Sprints](/features/sprints/)). The
Board's own **backlog rail** is a separate, direct-manipulation surface: dragging a card
from it into a phase column *does* assign that task to the viewed sprint immediately —
see [Board → Sprint integration](/features/board/#sprint-integration). The two are not
in tension: this page is where the Product Owner grooms and orders *before* a sprint
exists to pull into, and the Board's rail is where the team pulls *during* an active or
planned sprint.

## The grooming view

The grooming view shows stories grouped under their epics, ordered by priority, each
row carrying its Definition-of-Ready signal, an acceptance-criteria meter, and its story
points. A **grooming-health strip** across the top summarizes:

![The product backlog grouped by epic, with readiness metrics on top and the sprint planning capacity preflight on the right](../../../assets/screenshots/product-backlog.webp)

- **Definition of Ready** — the share of stories marked Ready
- **Ready for next sprint** — ready story points against the active sprint's capacity
- **Unestimated** — stories still missing points
- **Acceptance criteria** — criteria met across the whole backlog

### Backlog forecast

:::note[Ships in 0.5]
The backlog forecast on this page is not in the current release. Today the same
forecast is on the project overview's *Backlog forecast* card and on the Board sprint
panel's release-horizon chip.
:::

Beneath the grooming-health strip, a **Backlog forecast** card answers "when is the
remaining sprint work done?" from a Monte Carlo over the team's velocity: the P50 date,
the P80 date, and the sprint counts behind each. It is the same answer the
`get_release_forecast` [MCP tool](/features/mcp-server/) returns, so you can read it
here rather than asking an assistant. The card covers **all the remaining sprint work**,
not a single epic. A per-epic forecast is not available.

- Until two sprints have closed, the card says so instead of showing a date.
- A team that works in continuous flow sees an item count and dates from its weekly
  throughput instead of sprint counts.
- Velocity is **team-private by default** ([velocity privacy](/features/velocity/)). A
  project Owner or Admin outside the team's velocity audience sees a "team-private"
  note, never the dates, because the horizon can be worked back into the team's
  velocity.
- The card does not appear on an empty backlog.

A dashed **next-sprint ready line** is drawn where the cumulative ready points reach
the active sprint's capacity, so the Product Owner can see at a glance what fits the next
sprint. The ready line is advisory — it never blocks the team from pulling a story.

### Reorganizing by drag

Grooming is direct-manipulation: **drag a story onto an epic** to move it under that
epic. The target epic region lights up to show where the drop lands, and its header
switches to a *"↳ Drop to add to this epic"* prompt. Dropping a story on the **No epic**
bucket removes it from its epic; dragging within a group reorders it. The move applies
immediately and rolls back if it can't be saved. Drag-to-reparent is limited to users
who can manage the backlog (see [Who can do what](#who-can-do-what) below) — everyone keeps
the keyboard-accessible **Parent epic** picker in the story drawer.

### Very large backlogs

:::note[Ships in 0.5]
The paging, **Load next** control, and truncation notice described in this section ship in
0.5. In 0.4 the grooming endpoint returns the whole backlog in one unpaged response, and the
`limit`, `offset`, and `truncated` fields are not present.

The grooming endpoint (`GET /projects/{id}/product-backlog/`) returns at most 500 stories
per request, in rank order, so opening the board on an imported backlog of thousands of
stories stays fast. Pass `?limit=N` (maximum 2000) to change the page size and `?offset=N`
to skip the first N ranked stories and fetch the next page. Every page carries the full epic
list, and the health strip and each epic's rollup always count the whole backlog. The
response carries `truncated: true` while more stories rank beyond the page, plus the `limit`
and `offset` it applied.

On the grooming page (desktop and phone) a capped list shows a notice above the stories,
for example "Showing the top 500 of 3,000 stories by rank", with a **Load next 500** button
that appends the next page in rank order. The sprint story picker shows the same notice and
button, so a story ranked past the first page can still be pulled into a sprint. Search and
filters apply to the stories loaded so far; load more pages to search further down the
backlog. Dragging a story on a capped list loads the remaining pages before the new order
saves, so a reorder works at any backlog size; the drag handle shows a brief loading state
while that happens.
:::

## Export to CSV

:::note[Ships in 0.5]
Backlog CSV export is not in a tagged release yet.
:::

**Export backlog CSV** in the page header (desktop only; the mobile grooming view has no
export button) will download the whole backlog, not only the
stories loaded on screen, in priority order. The columns are `Rank`, `ID` (the qualified
ID such as `PLAT-T-10`, or `T-10` when the project has no code), `Story`, `Score` (under
the active prioritization model, blank when unscored), `Points` and
`Definition of ready`. Anyone who can read the backlog can export it. Cells that a
spreadsheet would read as a formula are prefixed with a single quote.

The same file is served by `GET /api/v1/projects/{id}/product-backlog/export/`.

## Work-item types

Every task carries a **type**: Story, Task, Bug, Spike, or Epic. The type drives the
card icon, grouping, and filtering — it never partitions data, so existing work continues
to behave exactly as before (everything is a Task until you say otherwise).

**Epics** group stories through a *parent-epic* link that is **independent of the WBS** —
an epic can gather stories that sit anywhere in the schedule hierarchy. Epics are
**excluded from the schedule (CPM) and from capacity math**; an epic's dates and points
are rolled up from its child stories rather than scheduled in their own right.

## Managing epics

The grooming view is also where you shape the epic structure itself — not just the
stories underneath it.

- **Add an epic** — a **+ Add epic** button in the header opens an inline input; type
  a name and press Enter to create the epic. It appears as its own group immediately,
  even before any story is assigned to it, so you can lay out the epics first and fill them
  in later.
- **Edit an epic** — clicking an epic's name opens an **epic detail drawer** (the same
  side panel a story opens into) where you can edit the epic's **name** and **description**.
  In 0.5 neither drawer will have a **Save** button: each field saves when you leave it, and a
  change the server refuses stays in its field with the reason.
- **Delete an epic** — each epic group header carries an actions (**⋯**) menu with a
  **Delete** action. Deleting an epic **never deletes its stories**: they show in the
  **Ungrouped** group. In 0.5 the delete will happen at once and offer **Undo**. The stories
  keep their link while the epic is in Trash, so Undo or a restore puts them back under it.

Assigning an *existing* story to an epic stays on the story drawer — set or change the
story's parent epic there. This section is for creating and reorganizing the epics
themselves.

Creating and editing epics are open to the **Product Owner** facet (or an Admin and
above); **deleting** an epic requires **Admin and above** — a Product Owner can create
and edit epics but not delete them. See [Who can do what](#who-can-do-what).

## Acceptance criteria

Each story has first-class, tickable **acceptance criteria** (with optional
Given/When/Then structure), edited from the story drawer. Criteria show an **"X of Y met"**
readiness count and keep a **sprint-review pass/fail trail** — who marked each criterion
met, and when — so "is this actually done?" is answerable at the review instead of from
memory.

The review trail stays on the team's product surface for the sprint review. It is **never
rolled up to a portfolio or PMO dashboard**, and it is shown as the criterion's status
with author attribution on drill-down — never as a per-person scoreboard.

## Splitting a story

A story that is too big for one sprint can be **split** into a sibling under the
same epic. What the new half inherits is a deliberate set, not a copy:

- **Its position in the backlog carries.** A split of the #3 story sits at #3
  alongside its parent — a tie, which the backlog already breaks on a secondary
  sort. The alternative, leaving it unranked, drops it below every ranked item,
  which is the opposite of where the remaining work belongs.
- **The epic carries**, so the split stays grouped with the work it came from.
- **Only the criteria you have not met yet carry** — the remaining work — so the
  new half reads as what is left rather than as a duplicate.
- **Estimates do not carry, and points are never auto-divided.** Both halves come
  back unestimated on purpose: splitting is the moment to re-estimate, and halving
  a number nobody re-checked is how velocity ends up double-counted.
- **The split does not join a sprint**, and it starts back at **Idea** — it is new
  work that has not been refined or committed to.

Splitting never renumbers the stories around it: the backlog's order is owned by
auto-rank and by your own drag-reorder, and a split does not quietly become a third
thing that rewrites it.

## Definition of Ready

Each story carries a Definition-of-Ready signal the Product Owner sets explicitly:

- **Idea** — captured, not yet refined
- **Refine** — being groomed
- **Ready** — ready to be pulled into a sprint

Marking a story **Ready** requires it to be estimated and to have **all** its acceptance
criteria met. This gate is **advisory**: it governs the Product Owner's *Mark ready*
action, not whether the team and Product Owner can jointly pull a not-yet-ready story into
a sprint when they choose to.

:::note[Ships in 0.5]
When you press **+ Add** on a story that is not marked Ready, TruePPM asks first and lists
what is missing. **Add anyway** commits it; **Cancel** leaves it on the backlog. In 0.4 the
story is added without asking.
:::

## Prioritization scoring

Each project chooses one prioritization model — **None**, **WSJF**, **RICE**, or
**Value / Effort**. With a model selected, you enter that model's inputs per story:

| Model | Inputs | Score |
|-------|--------|-------|
| WSJF | business value, time criticality, risk reduction, job size | `(value + criticality + risk) / size` |
| RICE | reach, impact, confidence, effort | `(reach × impact × confidence) / effort` |
| Value / Effort | value, effort | `value / effort` |

The score is computed and shown next to each story — it is never stored, so it can't go
stale. **Auto-rank** sorts the backlog by score in one click; afterward, **manual
drag-reorder always wins** (auto-rank is a one-time sort, not a lock). Switching models is
**non-destructive** — each model keeps its own inputs, so you can trial RICE without losing
your WSJF numbers.

Scores stay on the team's product surface. There is no cross-project or PMO score rollup —
prioritization is a planning input the team owns, not an upward productivity metric.

## Two backlogs, two orders

The **product-backlog priority** order belongs to the Product Owner. Inside a sprint, the
**team** arranges its own execution order: the sprint order is seeded from product-backlog
priority when the sprint starts, then the team can freely reorder it **without** changing
the product backlog. This is the standard dual-backlog model — the Product Owner owns
*what's valuable*, the team owns *how it executes*.

## Quick add

Capturing a story takes under 30 seconds: type a title and press Enter —
no required fields. Stories land at the bottom of the backlog as a Story, ready to groom.

:::note[Ships in 0.5]
The type picker, opening the new item on create, and pasting a list will arrive in 0.5.
In the current release the quick add takes one title at a time, always creates a Story,
and Enter leaves you in the field for the next one.
:::

In 0.5 the quick add will work like this:

- **Type.** Pick **Story**, **Bug**, **Spike**, or **Tech debt** beside the field. The
  choice stays selected, so you can log several bugs in a row.
- **Enter** will add the item and open its drawer on **Story points**. Set the points,
  save, and close the drawer to land back in the quick add.
- **Shift+Enter** will add the item and leave you in the field for the next title. On a
  phone, the add sheet will open the drawer for each new item.
- **Paste a list** (desktop) into the field to create one item per line, all of the
  selected type, up to 500 at a time. Only the first tab-separated column is read, as the
  title, and a first line reading `Title`, `Name`, `Story`, or `Summary` is skipped as a
  header. A receipt will say how many rows were added. Pasting needs plan-authoring
  rights (the Resource Manager role cannot), and **Undo** is offered to Project Manager
  and above.

## Who can do what

| Action | Required role |
|--------|---------------|
| View the backlog | Any project member |
| Draft / tick acceptance criteria | Team Member or above |
| Set types, link epics, score, auto-rank, split stories | Project Manager (Admin) or above |
| Create or edit an epic (name, description) | Product Owner facet or Admin and above |
| Delete an epic | Admin and above (a Product Owner can create and edit, but not delete) |

Backlog management is gated to Project Manager and above today; the dedicated **Product
Owner** facet arrived in 0.3 and slots into the same permission seam — it opens epic
create and rename, and story grooming, without granting the power to delete. See
[RBAC](/administration/rbac/) for the role model.

## Related

- [Sprint planning](/features/plan-sprint/) — pulling groomed, ready work into a sprint
- [Sprints workspace](/features/sprints/) — the team's execution surface
- [Methodology preset](/features/methodology-preset/) — agile / waterfall / hybrid tab visibility
