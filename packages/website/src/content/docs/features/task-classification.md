---
title: Task classification
documentedFor: "0.5"
description: Set a task's type, governance label, and delivery mode — what each field means, which of them the product reads today, and how the defaults follow your project's methodology.
---

Every task can be classified along three axes — its **Type**, its **Governance label**, and its **Delivery mode** — that describe *what kind of work it is*, *which way of working it follows*, and *how it executes and rolls up*. This is for anyone setting up how a task is planned and tracked: a PM laying out a phase-gated plan, a Scrum team running sprints, or a hybrid team mixing both. These three fields have always been part of TruePPM's [unified data model](/features/unified-data-model/) and are set automatically by the demo seeds, but until now there was no way to change them yourself from the task editor.

The three fields are not used to the same depth today. **Type** and **Delivery mode** drive behavior across the product; **Governance label** is stored, carried along when you classify a whole branch of the plan at once, and included in imports and exports, but only one place in the product currently changes what it shows based on this value. Each section below says which.

:::note[Added in 0.3]
The **Classification** controls were added in **0.3** (the agile team). The fields were already stored and set by the seeds; 0.3 added the editor. They are purely additive — every existing task keeps its current values (`task` / `flow` / `waterfall`), so nothing changes unless you set them.
:::

## Where you will set it

The dialog that creates a task has a **Classification** group with three selects — Type, Governance label, and Delivery mode — each with a one-line description of the selected value. The group is hidden when you create a milestone (a milestone is a zero-duration marker, not work you give a type or a label — its `is_milestone` flag is what matters there).

Since **0.4**, each of the three fields also carries an info (ⓘ) button next to its label. Clicking it opens a short popover that lists *every* option for that field with its one-line meaning — so you can compare all the choices before you pick, rather than selecting each in turn to read its description — plus a **Learn more** link back to the relevant section of this page. The inline description of the current selection stays put; the popover is additive.

The server decides who may write each field; see
[Who can change these fields](#who-can-change-these-fields).

:::note[Ships in 0.5]
For Team Members and Viewers the group will start folded under **Planning details**, whose
closed row will name the values the project will use. Opening it will show the same three
selects. Schedulers, Project Managers and Project Admins will see the group open, as today.
:::

### In the task drawer and on the task page

:::note[Ships in 0.5]
The three fields in the drawer, and everything on this page about the outline's **Mode**
column, the **Now** block and the server preview, arrive in **0.5**. Until then the
dialog above is the only place to read or change them.
:::

The drawer's **Details** tab and the task page will show **Type**, **Delivery mode** and **Governance** for every task,
including one that is still on the project's default. On a phone they are the same fields.

- **Delivery mode** will save as soon as you pick a value. It reads *project default* when
  the value equals the mode new tasks in this project start in. That is a comparison, not a
  flag: TruePPM does not record whether someone chose the value or it was filled in.
- **Rolls up as** will say how the percent complete is worked out: *Percent complete you
  enter*, *Burndown of points*, *Done ÷ total items*, or *Zero-duration gate*. A phase takes
  this from the tasks inside it, lists them by mode, and reads *A mix, each task by its own
  mode* when they differ. Its own delivery mode decides nothing
  about its percent.
- **Governance** is a separate field and a label. It doesn't block anything. A line under it
  will say what the chosen label means: **Flow**, work is pulled as the team is ready;
  **Gated**, work follows planned phases and gates. A task that still holds Hybrid will read
  **Hybrid · a label**.

Under each field a line will say who last changed it and when, with a link to the task's
history. A field nobody has changed since the task was created has no such line.

Project Managers and Project Admins will edit the fields there. Viewers and Members will find
them in a collapsed **Planning details** group, as plain text. That is what the drawer offers,
which is narrower than what the server accepts.

### Who can change these fields

The two fields are task content, so changing them on one existing task follows the same server
rule as any other task edit:

- A Project Manager or Project Admin can change any task.
- A project member who holds the Product Owner team facet can change an epic or a story,
  whatever their project role, including Resource Manager (the Scheduler role).
- Otherwise, a Team Member can change a task assigned to them, and a Resource Manager or a
  Viewer can change none.

Creating a task, editing in bulk and classifying a subtree also need permission to author the
plan. That refuses every Resource Manager and Viewer, with or without the Product Owner facet.

## Type — what kind of work this is

`type` drives the board lane, the work-item badge, and whether the task carries schedulable effort.

| Type | Meaning |
|------|---------|
| **Task** | Standard unit of work with effort and dates. The default. |
| **Story** | A user-facing increment, estimated in story points. |
| **Bug** | A defect against accepted scope. |
| **Spike** | Time-boxed research; answers a question and ships no deliverable. |
| **Tech Debt** | Refactoring or remediation work. Scheduled like a Task and **counts toward velocity**, but reported separately so a team can see how much capacity went to debt. |
| **Epic** | A structural parent. It groups child work and rolls up — and it is **excluded from CPM scheduling** and every committed-delivery aggregate, exactly like a recurring template. |

Epic is special: it changes hierarchy rather than adding schedulable work, so changing a task to or from `epic` is gated to the Product Owner or an Admin. If you do not hold that role, the editor surfaces the server's refusal rather than silently dropping the change.

**Tech Debt** is the deliberate opposite of Epic: it *is* schedulable work that consumes sprint capacity, so it is **not** excluded from velocity — hiding it would understate a team's real throughput. Its only distinct treatment is visibility. A tech-debt card will carry a **Tech Debt** badge on its board face (other types stay unbadged to keep the board calm), the board toolbar will gain a quiet **Tech debt** filter that narrows the board to remediation work, and any client can chart debt distinctly through the `?type=tech_debt` task-list filter. Together these answer the recurring engineering question — *how much of our capacity is going to debt versus features?* — without removing that capacity from the numbers.

## Governance label — which way of working the subtree follows

The governance label says which way of working a task, and everything beneath it in the plan, follows. It blocks nothing and changes no dates. It is distinct from delivery mode: the label describes oversight, delivery mode decides execution. A **Gated** label holds nothing back.

**What it affects today.** One thing: a template's **gates** count, which tallies the milestones marked **Gated** in the shape you are about to publish or adopt. Everything else about this field is stored and carried along faithfully — setting it on a whole branch of the plan at once keeps track of any tasks that were deliberately set differently, an MS Project or seed import/export round-trips the value, and it comes back from the API — but no board lane, rollup figure, forecast, or schedule display currently changes just because a task is **Gated** rather than **Flow**. Set it to describe your plan and to drive the template gate count; don't expect a different number to show up anywhere else yet.

| Governance label | Meaning |
|------------------|---------|
| **Flow** | Work pulled as the team is ready, on a sprint or kanban board. |
| **Gated** | Work that follows planned phases and gates. |
| **Hybrid** | Mixes flow and gated within the same subtree. |

:::note[Ships in 0.5]
The field will be called **Governance label** in the create form, the classification
popover's choices and bulk edit. The task drawer, the popover's **Now** block,
history and the filter chip will shorten it to **Governance**. The API field stays
`governance_class`. **Filter** on Schedule, Grid and Board will offer **Governance label**,
and `GET /api/v1/tasks/?governance_class=hybrid` will return the same set. To clear
**Hybrid** from a plan: on Schedule, filter by **Hybrid**, turn on **Only matching rows**,
select the rows, and set **Governance label** in bulk edit. The list will still hold the
phases above each match, for context. Leave those unselected: a phase that is not Hybrid
itself has no green mark and says how many of its tasks match, such as **1 of 4 match**. Bulk
edit writes to every selected row, phases included, so selecting everything could relabel a
**Gated** phase. The API schema will mark `hybrid` as deprecated and name `flow` and `gated`
as the values to use.
:::

:::note[Ships in 0.5]
**Hybrid** will no longer be offered when you create or edit a task. A task that already
holds it will keep showing **Hybrid** until you choose another value, and the API,
imports and exports will keep accepting it. A built-in template can still set it: the
**Preparation** phase in **Regulated release** is **Hybrid**.
:::

## Delivery mode — how the work executes and rolls up

Delivery mode selects *how* a task is executed, estimated, and rolled up into its parent's progress. It is finer-grained than the project-level [methodology preset](/features/methodology-preset/): a single hybrid program can hold tasks running in different delivery modes side by side.

| Delivery mode | Rolls up from |
|---------------|---------------|
| **Waterfall** | Explicit percent-complete. Participates in CPM and the baseline. |
| **Scrum** | Story-point burndown; velocity-tracked. |
| **Kanban** | Item throughput (done / total) on a WIP-limited board. |
| **Milestone** | A zero-duration gate marking a date or phase. |

Delivery mode is what the rollup engine reads to interpret a parent's percent-complete — a Scrum subtree rolls up from burndown while a Waterfall subtree rolls up from explicit percent — so setting it correctly keeps a hybrid program's rollups honest.

## Defaults follow the project

Creating a task pre-selects Governance label and Delivery mode from the project's [effective methodology](/features/methodology-preset/) *(shipped in 0.4)* — the values a self-managing team would pick anyway, so the dialog never opens on a value that contradicts the project it belongs to:

| Project methodology | Governance label default | Delivery mode default |
|---|---|---|
| **Waterfall** | Gated | Waterfall |
| **Agile** | Flow | Scrum — or **Kanban** if the project's board already runs continuous flow with no sprint cadence |
| **Hybrid** | Flow | Waterfall (unchanged — Hybrid is the preset that deliberately mixes both models) |

The picker does not narrow its choices by methodology. In 0.5 it will offer every delivery mode, and the **Flow** and **Gated** governance labels, on every methodology; **Hybrid** will show only on a task that already holds it. The taxonomy stays additive, so a Waterfall program can mark one compliance-sensitive subtree `flow` / `scrum` without losing anything, and a Hybrid program can mix freely as before. The methodology-consistent value(s) are simply listed first; the rest sit under an "Other" group in the same select, one click away.

The default is resolved **server-side**, in the task-create request, so web, mobile, and the MCP server agree — none of them re-implements the rule. It is a *create-time* default only: switching a project's methodology later never rewrites the stored `governance_class` / `delivery_mode` on its existing tasks, and editing an existing task always shows what is actually stored, never a re-derived value.

## Declaring a whole subtree at once

A hybrid plan is usually declared a **branch** at a time, not a row at a time. Press
`⌘⇧M` (`Ctrl+Shift+M` on Windows and Linux) to open a popover that sets both axes for a
task and, optionally, everything beneath it.

It is reachable from two surfaces, because an agile project and a scheduled one start in
different places:

- **Schedule** — focus a row and press the chord, or right-click the row and choose
  **Classification…**.
- **Product backlog** — select a story or epic and press the chord, or use the classify
  affordance on the card itself. A project created with an agile methodology opens on the
  backlog, so a compliance subtree can be declared without going to the Schedule first.

In 0.5 the popover will open with a **Now** block: the row's own delivery mode and
governance, then its tasks counted by mode, with milestones left out of the count. Where
**Hybrid** is held anywhere in a branch, the block will also count the row and everything
under it by governance label, phases and milestones included, and **Keep each row's current
label** will say how many stay **Hybrid**.

Below it are three choices:

- **Preset** — *Gated*, *Scrum*, or *Flow*. Each writes **both** fields, which covers the
  common case in one click.
- **Governance** — `governance_class`. In 0.5 it will be headed **Governance label** and
  offer **Flow** and **Gated** only. A row that holds **Hybrid** will keep it unless you
  choose one of those.
- **Delivery mode** — the `delivery_mode` values above.

Each value will say how many tasks it changes, and **Apply** will stay off until something
would change.

The two axis rows stay visible under the presets, so a blended team can say
*flow + kanban* without being routed through Scrum vocabulary. Either axis can be left
alone, and the cascade writes only what you name: delivery mode on **Keep each task's
current mode**, and governance on its keep choice, which in 0.5 will read **Keep each row's
current label**.

### The footer says what will happen before it happens

Before you apply anything, the popover's footer states the outcome: how many tasks
change, how many milestones are left alone, and how many explicit governance overrides
are preserved. In 0.5 it will also say how the branch would roll up and how many more or
fewer tasks the forecast would sample from team velocity. The server works all of this out
with the same rule **Apply** uses, and writes nothing. Three of the numbers are worth
understanding:

- **Milestones are never re-typed.** `is_milestone`, `delivery_mode = milestone`, and
  `duration = 0` are three encodings of one fact. Cascading an agile delivery mode across
  a phase skips every gate inside it and says so — a gate is not a delivery mode.
- **Your per-task edits survive by default.** A task whose governance label was set
  explicitly (rather than inherited from its parent) keeps it, and the footer counts how
  many were kept. Clear **Keep explicit governance overrides** to cascade over them.
- **"Overrides kept" is a governance-only number.** TruePPM only tracks whether a task
  inherited its **governance label** or was set explicitly; it doesn't track that for
  **delivery mode**, so there's no override count for delivery mode.

After the cascade lands, a receipt names what the **server** actually wrote — not what the
preview predicted — including any rows it skipped.

### The receipt counts rows

The receipt counts in the unit you selected. You pointed at a subtree and the grid shows
rows, so it reads *"3 rows reclassified"* — or *"9 of 10 rows reclassified"* when part of
the subtree was left alone, which happens whenever a milestone was skipped, an explicit
governance override was kept, or a row already held the value you asked for. A cascade
that changed nothing says *"0 of 10 rows reclassified"* rather than going quiet.

Which axes moved is stated separately, at the front of the same sentence
(*"governance → gated, delivery → scrum"*). Nothing in the receipt counts fields or
database columns: setting a task's governance label writes two columns rather than one
(the label, plus whether the task still inherits it), so a column count would be a number
you could not check against anything on screen.

### An inherit-only cascade still leaves a record

Declaring a governance label on a subtree that already holds it is not a no-op. The root
of a subtree is the *declaration point*, so cascading `gated` onto a root already set to
`gated` still changes one thing: that root stops inheriting its governance from its parent
and starts asserting it. That is a real write — it counts toward the rows in the receipt,
it is reversible with **Undo**, and it reaches every other client watching the project.

It also appears on the task's **Activity** tab, as a **Governance source** entry reading
*Inherited from parent → Set on this task*. Previously such a cascade left no entry
anywhere, because the inherit flag was treated as internal bookkeeping and an entry with
nothing else to show was dropped — it was the one classification write with no visible
record. The flag is still hidden when it moves alongside a governance-label change, where
it would only repeat what the *Governance* entry beside it already says.

### When the cascade is refused

A cascade is all-or-nothing: if the server refuses it, nothing is written. The popover
stays open with your choices intact and shows the server's own reason, not a generic
failure — because each of the three reasons points at a different next step.

- **Your role cannot author part of the subtree.** The message names how many of the
  matched tasks you may not edit. Permission here is deliberately all-or-nothing:
  applying a split to only the rows you happen to be assigned would leave the plan
  asserting something that is not true. Narrow the scope to a branch you own, or ask a
  Project Manager or Project Admin to apply it.
- **The subtree is above the row cap.** One cascade may resolve at most 2,000 tasks. The
  message names how many it resolved and what the cap is, so you can clear **Cascade to
  descendants** or start from a lower-level parent rather than guessing.
- **The project's dependency graph is not schedulable.** A cascade writes no dependencies,
  but it does queue a recalculation, so a plan carrying a cycle is refused here rather
  than failing later in the scheduler. Fix the cycle first.

The primary button offers **Retry** only for a failure a retry can actually clear — a lost
connection or a server error. A refusal is a decision the server has already made, so the
button keeps reading **Apply to subtree** and the way forward is to change the scope or the
axis and apply again.

### Undo a cascade

The toast that reports what the cascade wrote carries an **Undo** action. Applying it
restores every changed task's prior `governance_class` and `delivery_mode` — but only for
rows nobody has reclassified again since. A row someone else recascaded, or that you
changed again yourself, is left as it is rather than being stomped; the undo toast says
how many it kept. From 0.5, if every row has changed since, the undo will be refused, the
message will say why, and the undo will stay available instead of doing nothing. Undo is a single step per cascade — undoing an older cascade once a
newer one has landed on the same subtree is not supported.

**Undo is Project Manager or above.** Applying a cascade and reversing one sit on different roles:
a Member may cascade a subtree they are assigned to, but reversing the batch stays with a
Project Manager or Project Admin. When your role cannot undo, the toast simply reports what the
cascade wrote and carries no **Undo** action — rather than offering one that would be
refused. The cascade itself is unaffected; to reverse it, ask a Project Manager or Project Admin, or
reclassify the subtree back to its previous values.

**You are told before you apply, not after.** If your role cannot reverse a cascade, the
popover says so in its footer while you are still choosing — *"You won't be able to
reverse this — someone with Project Manager rights can."* It does not disable **Apply**:
you may still cascade, and nothing is deleted. What you cannot get back is what each row
held *before*, which is what the undo replays; reclassifying afterwards sets every row in
the subtree to one value. This applies on both entry points, and the product backlog is
where it matters most — that page lets a Product Owner classify without the Project Manager role, so
a PO can apply a cascade they cannot themselves reverse.

## Seeing the split without auditing it

A declared split is only useful if you can see it. On the Schedule outline, a task whose
delivery mode is not the project's default carries two marks:

- a **3px gutter** at the left edge of the row, and
- a **mode chip** with a symbol and a word: ▬ Waterfall, ◷ Scrum, ⇶ Kanban, ◐ Mixed,
  ◆ Milestone.

In 0.5 the chip will have its own **Mode** column, which you can show or hide from the column list.
In the grid layout of the redesigned Schedule it will be off by default on windows narrower than
about 1810px (1630px with the left rail collapsed); see
[how the redesigned page will open](/features/schedule/view/#how-the-redesigned-page-will-open).

A summary row reads from its **descendants**, not from its own stored field, so a phase
whose branches disagree reads **Mixed** and gets a gutter split between the modes actually
present. Milestones inside it do not count toward the mix — otherwise nearly every phase
in every plan would read mixed.

**A blank Mode cell means the project's default mode** when the Mode column is shown. In a Waterfall or Hybrid project
that is Waterfall; in an Agile project it is Scrum, or Kanban on a continuous-flow board.
Marking every row would say nothing, so what stands out is the work that departs from the
default. From 0.5 the outline will say what a blank means on a line at its foot, the legend
will list it with the other modes in the plan, and the row you select will name its mode even
when it is the default. A mode this version does not know reads **? Unknown**, with the raw
value in its tooltip.

On the timeline, Scrum and Kanban tasks carry a colored bar gutter and a fill texture
(diagonal hatching for Scrum, dots for Kanban) in every project. Color is never the only
signal: the chip states the mode in words, and the textures survive a monochrome print.

The outline and the timeline read the **same** rolled-up value, so they cannot disagree
about a row. A phase that reads **Mixed** on the outline carries a **split gutter** on its
bar: one band per mode actually present, separated by a visible gap. The gap is what does
the work — under a forced-colors theme every delivery hue collapses to a single system
color, so bands that merely differed in color would read as one band, while bands you can
count stay countable. A mixed bar draws no body texture: the three textures each name one
mode, so overlaying two of them would produce a fourth pattern that means neither.

Screen-reader users get the same fact in words. The timeline's bars live on a canvas, so
each one is described by an accessible overlay — and that description names the rolled-up
mode, including the modes a mixed phase is composed of ("…, Mixed delivery — this branch
contains waterfall and scrum work"). In 0.5 a row in the default mode will name its mode too.

**Nothing forks.** Dependencies cross the boundary freely: a gated 4.1 still drives a
sprint 4.2, on one plan and one timeline.

Where a subtree is driven by a sprint, the Schedule also paints the sprint's **window** as
a band across that subtree's rows — the same violet and the same diagonal hatch, at a
region's scale. So the delivery mode says *how* the work executes and the band says *when*
the cadence puts it, both on the timeline that already carries the gated critical path. See
[Sprint windows](/features/schedule/sprint-windows/#sprint-windows).

## Why this matters

The three fields are the seam that lets one task hierarchy serve Waterfall, Agile, and Hybrid teams at once without translation. A program manager can mark a compliance subtree `gated` / `waterfall` while the team next to it runs `flow` / `kanban`, and both roll up into the same program view. Before the editor, that taxonomy could only be set through the seed data or the API; 0.3 puts it in front of the user.

## From the API

In 0.5 `GET /api/v1/projects/{id}/tasks/{task_id}/classification/` will return a task's two
values, the project's defaults, `rolls_up_as`, `mode_counts` for the tasks inside a phase, and
who last changed each value. Add `delivery_mode` or `governance_class` to the query for a
`preview` of the cascade that writes nothing. Any project member can read it.

`rolls_up_as` is `entered_percent`, `burndown`, `throughput`, `gate`, or, for a phase whose
tasks differ, `mixed`. `governance_class` is a descriptive label: it blocks nothing. The project
payload will carry `default_delivery_mode` and `default_governance_class`. The MCP server's
`get_task_classification` tool will read the same endpoint.

## Related

- [Unified data model](/features/unified-data-model/) — the full Task field set these three fields belong to
- [Methodology preset](/features/methodology-preset/) — the project-level planning model, which delivery mode refines per task
- [Scheduler](/features/scheduler/) — how CPM consumes the schedulable fields (and skips epics)
