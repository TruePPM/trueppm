---
title: Project templates
description: Reusable project shapes — phases, gates, dependencies and durations — that never carry owners, dates, or anyone else's progress.
documentedFor: "0.5"
---

A template captures a project's **shape** so the next project like it does not
start from an empty outline.

## What a template carries — and what it refuses to

This is the whole design, so it is worth stating as a table rather than burying in
prose.

| Carried | Stripped |
|---|---|
| Phase / task tree | Owners and assignees |
| Dependencies, with lag and type | Planned, actual and baseline dates |
| Durations, with three-point estimates from 0.5 | Percent complete and status |
| Milestones and gates | Comments, files, time entries |
| Delivery modes (waterfall / scrum / kanban) | Baselines |
| Sprint length | |

The right column is not a limitation, it is the point. A template applied in
November must not schedule to the publisher's March, and a user id from the
publishing workspace is either unresolvable in yours or — worse — resolvable to the
wrong person. Adopting a template can never import somebody else's moment into your
plan.

Durations *are* carried, because a duration is an estimate of effort: a property of
the shape, not of when the shape ran.

:::note[Ships in 0.5]
From 0.5 a template will also keep each task's three-point estimate (optimistic, most
likely, pessimistic), so a project started from it can be forecast without re-entering
them. All three values must be set. If the source project needs estimates approved, only
approved ones are kept, and they arrive approved. In 0.4 only the single duration is
carried.
:::

## Structure over content

Templates deliberately seed **phases, gates, milestones and dependencies** rather
than sixty guessed task names. The working assumption is that teams delete most of
what a template writes, and deleting is treated as a first-class act rather than a
failure — see the seeded-row provenance that makes "delete untouched rows"
computable.

If it turns out teams keep the detail, nothing is lost by having started small.

## Provenance, before you adopt

Every template in the gallery carries a chip:

| Chip | Meaning |
|---|---|
| **Workspace** | Published for everyone in this workspace |
| **Community** | Published by someone else, shared into view |
| **Yours** | You published it |

The chip is visible *before* adoption, because who published a skeleton is the
first thing most delivery leads judge it by. Workspace and Community are stored on
the template, so every reader sees the same answer; **Yours** is the one label
resolved per reader, since it is the only one that is genuinely relative to who is
asking.

Alongside the chip, each row states how many rows it will write and what it
carries.

### The row names, before you apply

:::note[Ships in 0.5]
The row-name list below ships in 0.5. In 0.4 a gallery card shows only the counts
("carries 5 phases · 4 gates · 9 deps") and the description; the names appear once
the template has been applied.
:::

Counts tell you how big a shape is, not what it calls things. If your steering
committee already knows its hold points as "Gate 2 — approved to execute", that is
worth checking before the project exists, not after. So every card ends in
**Show the N row names**: open it and the card lists every phase, gate, milestone
and task name the template will write, in WBS order, with phases, gates and
milestones labeled. It is collapsed by default and loads the names only when you
open it. Opening it does not choose the template.

The names come from the same frozen copy that applying the template writes from, so
the list cannot disagree with what lands on your Schedule. They are the only part of
that copy the list shows: notes, durations and dependency links stay out of it.

## Applying one

Pick a template in the new-project flow. **Blank project** is the default and a
first-class choice, not an escape hatch.

Seeding runs in the background: the create sheet never blocks on it. TruePPM
schedules the new rows against *your* calendar and start date as soon as they
land — the dates never come from the template.

Applying a template requires the **Project Manager** role or above on the target
project. Publishing one requires the same on the source project. Seeing the gallery
needs only authentication — for a workspace-wide template. A template published
from inside a program is offered only to that program's members; everyone else's
gallery simply omits it.

### Leave phases out

:::note[Ships in 0.5]
This choice is not in the current release.
:::

A template often fits except for one phase. From 0.5 you will be able to leave whole phases
out before you apply it. Choose the template, open **Leave phases out**, and clear the
phases you do not want. Both the new project sheet and the blank Schedule will offer it.

- A phase you leave out will not be written, and neither will anything under it.
- Every link to a row in that phase will be left out too. TruePPM will not draw a new link
  across the gap. A phase that waited on the missing one will start free, and the banner
  will say how many links went.
- At least one top-level row has to stay.
- [Template divergence](#template-divergence) will name what you left out. It will not count
  it as **Removed**.
- Undo will work as it does for a whole template, and **Try again** after a failed apply
  will make the same choice.

You will choose whole phases only. To trim inside a phase, apply it and edit the rows.

## Landing on a seeded schedule

For a waterfall or hybrid template, applying it lands you straight on the
**Schedule** with the skeleton already scheduled, not on an empty Overview you
have to leave to find it. An agile template lands on the **Product Backlog** the
same way, with its epics and stories standing. From 0.5 it will land on the
**Board** instead: the Product Backlog lists only stories, so a template made of
plain tasks opened on an empty one, and the Board shows every row.

Because seeding runs in the background, the Schedule can be genuinely empty for a
moment after you land on it. While the rows are still being written it shows a
brief **"Setting up your schedule…"** skeleton instead of the ordinary empty
state — so a project whose template is still applying never reads as one that
failed to apply, and never invites you to type a first row into a plan that is
about to be overwritten. The skeleton clears itself the moment the first rows
arrive. The product backlog shows the matching **"Setting up your backlog…"**
state for an agile template, and clears it the same way; from 0.5 the Board will
say **"Setting up your board…"**. An apply that genuinely
*does* fail says so in as many words, on whichever surface you landed — see
[When an apply doesn't finish](#when-an-apply-doesnt-finish) below.

Once the rows have landed, a banner across the top states what just happened and
gives you the fastest way to disagree with it:

- **What was written** — the template's name, and how many rows, milestones and
  dependencies it created, plus which calendar they were scheduled against.
- **The first forecast** — from 0.5, when the template has three-point durations
  and you applied it to a project with no forecast, TruePPM will run one for you.
  The banner will say **"Computing the first forecast…"** and then show the P80
  finish. It needs Scheduler or above, like any stored forecast.
- **Delete untouched rows (N)** — a one-click sweep that removes every row the
  template wrote that nobody has looked at since. It only ever touches rows a
  machine wrote and a person hasn't edited; the moment you rename, reschedule, or
  otherwise touch a row, it drops out of the count and is safe from the sweep.
  A row with something under it that is staying is kept too, even if the count
  includes it. Requires Project Manager or above, and asks you to confirm before it runs.
- **Undo apply (⌘Z)** — reverses the whole application in one step, same as
  described below. From 0.5, once you have made a newer change in the Schedule,
  ⌘Z will apply to that change instead, and will do nothing if it cannot be undone.
  The banner button still undoes the apply. From 0.5, on the board the template
  undo will be the banner button only: ⌘Z / Ctrl+Z there never undoes the template.

Every seeded-and-untouched row also carries a small tick mark in the outline
margin, so you can see at a glance which rows are still exactly as the template
wrote them.

None of this is a commitment you have to act on. Dismiss the banner and keep
working — the tick marks and the delete offer stay available for **seven days**
after a row is seeded, whether or not you ever open the banner again.

### When an apply doesn't finish

Sometimes an apply fails — the template was no longer available while the job sat in the
queue, the project was archived after you asked for it, or the server hit an
error part way through. The surface you landed on tells you — the Schedule for a
waterfall or hybrid template, the Product Backlog (from 0.5, the Board) for an agile one — instead of
leaving you on an empty project wondering whether anything happened at all:

> **Couldn't apply "House shape".** Nothing was written. This project is exactly
> as empty as it was before.

The second sentence is a guarantee, not a soft landing. Seeding runs inside a
single database transaction, so a failure rolls the whole thing back: a template
never lands half-applied, and there is nothing left behind to find, clean up, or
undo. Beneath the headline the banner shows the server's own reason, so you can
tell *this template no longer exists* apart from *the database was briefly
unreachable*.

You have three ways forward:

- **Try again** re-applies the same template to the same project. It appears for
  **Project Manager** and above, and only while the template still exists — if it
  is no longer available, the banner says so rather than offering a button that
  cannot work. From 0.5 a retired template will be treated the same way: no
  **Try again**, and the banner will say it was retired.
- **Keep the empty project.** The ordinary blank schedule — or empty backlog — is
  right there under the banner with the first row waiting for you. Nothing was
  written, so this project is no different from any other new one.
- **Start again from a different template** by creating a new project from the
  gallery. From 0.5 you will also be able to choose another template for this same
  project: see
  [Apply a template to an empty project](#apply-a-template-to-an-empty-project).

From 0.5 an agile template will show the same banner above the **Board**, including
what you left out and the **Delete untouched rows** sweep.

Dismiss the banner with **×** once you have decided. It appears on phones too,
above the "No items yet" card on the Schedule and the empty-backlog card on the
Product Backlog (from 0.5, the empty Board).

### Apply a template to an empty project

:::note[Ships in 0.5]
This entry point is not in the current release.
:::

A project that has no rows yet will not need the new project sheet to use a template.
The blank Schedule's **Ways to fill this project** panel will offer **Apply a
template**. It will open the same gallery, scoped to the project's program, and the
rows will arrive the same way, with the same banner and the same undo.

While that first template is still being written, a second one will be refused, even
after you reload the page or from the API. Wait for it to finish.

Phone-sized screens will offer it too, on the Schedule's **No items yet** card. An
agile project with no rows will offer it on its empty Schedule, on any screen.
The empty Product Backlog will not offer it.

- You will need the **Project Manager** role or above on the project. An archived
  project will not offer it.
- It will be there after an apply that failed, and after an apply that you undid, as
  long as the undo left no rows behind.
- It will be withheld while an apply that this page started is still running, or while
  its status cannot be read. Reloading the page will bring it back, even if the apply
  has not finished (#5581 tracks that limit).
- A project that already has rows will not offer it. A template writes a whole plan's
  shape. Added to a plan that is under way, it would put a second set of phases under
  the first.

### The Next strip

Below the schedule, a second strip — separate from the banner — surfaces a few
things worth doing, in plain language, derived from the plan itself rather than a
fixed checklist:

- rows nobody has assigned an owner to,
- milestones nobody has confirmed since the template wrote them,
- and phases that are not yet connected to the rest of the plan by any
  dependency.

In 0.5 the strip will wait its turn: while the Schedule's how-to bar (or a group
result or became-a-phase notice) is showing, the strip will stay hidden, and it will appear once
you dismiss that hint.

Like the banner, none of this is required — it states so plainly — and it
disappears entirely once there is nothing left worth flagging, rather than
nagging about rows you have already looked at.

:::note[Ships in 0.5]
Each item on the strip is a button that selects the rows it counts in the outline. The
project **Overview** also says how many template rows still have no owner or are
unconfirmed, with a link back to the Schedule.
:::

## Undo is one step — and it keeps what you have typed

An application can be undone as a single step. It removes exactly the rows that
application wrote — nothing that was already in the project, and nothing another
application added.

It deliberately **keeps any row somebody has since edited**, along with the rows
above it in the outline (removing a parent would remove what is under it), and
tells you how many it kept. A row you added yourself under a template row keeps
that row too. Undoing a template five minutes after a teammate started filling in
one of its rows must not take their work with it: leaving a row behind is
disappointing, deleting a sentence somebody wrote is not recoverable.

## What ships with the install

Three starters ship with TruePPM, one per methodology, so the **Template** way in
is never empty on a fresh install:

| Starter | Methodology | Shape |
| --- | --- | --- |
| **Scrum product team** | Agile | Discovery, then two sprints that build a walking skeleton before a real slice |
| **Stage-gate delivery** | Waterfall | Five gated phases with a hold point at each |
| **Regulated release** | Hybrid | A gated validation branch beside a sprint-driven build branch |

They carry a **Bundled** provenance chip and sort last in the gallery: on a
workspace that has published its own shapes, those are the ones worth reading
first.

They are deliberately small. A starter is a shape to argue with, not a plan —
enough structure that the phases and the dependency spine are visible, few enough
rows that deleting the half that does not apply is a minute's work.

Ships in 0.5: each starter task carries optimistic, most likely and pessimistic
durations, so a preview will give a P50 and P80 finish. The most likely value is
the planned duration, so planned dates stay the same. Upgrading will add the
estimates to starters you have left as shipped. A starter that a project was
already created from will get them as version 2, and a starter you retired or
replaced will stay as it is.

:::note[Ships in 0.5]
In 0.4, an upgrade skips a starter without a message if the workspace already has
a template with the same name.
:::

The upgrade to 0.5 will add each starter that was skipped that way, with
`(bundled)` after its name. Your own template will keep its name.

## Publishing a template

A project whose dependencies form a cycle, or link a summary task to one of its own
subtasks, cannot be published as a template. Ships in 0.5: publishing refuses such a
project, and a template already published with such a link refuses to apply until it is
republished from a source project whose links are fixed.

**Project → Settings → Templates.** The page opens on six counts — tasks, phases,
gates, dependencies, milestones and methodology — computed by the server from the
same extraction the publish itself runs, so the number you approve is the number
that gets written.

Publishing needs **Project Manager** role on the source project. Everything a
template would carry is already visible to any member in the Schedule; publishing
is the only act that is gated.

The form asks for a name, a description and a methodology, then states — read
only — what will and will not be carried. That inventory is not a set of toggles
on purpose: per-publish "carries" switches produce templates that differ in
invisible ways, and two templates with the same name that bring different things
destroy the comparability templates exist for.

The methodology also decides where an adopting project lands: an **Agile**
template opens on a seeded Product Backlog (from 0.5, on the Board), not on a
Schedule of dateless bars.

Below the inventory sits **the card itself** — the same card a delivery lead will
meet in the gallery, rendered live from what you have typed. The choice your
template actually faces is a side-by-side one against every other shape on the
list, and a name that reads fine in a text field can still be the one nobody
picks. The description is the only line that argues for it, which is why the
field asks who the template is *for* rather than what it contains.

### Republishing writes a new version

A name that is already taken comes back as a conflict, not a silent overwrite,
and offers to publish the next version instead. In 0.4 the earlier version stays
in the gallery beside the new one, marked **superseded**.

:::note[Ships in 0.5]
The current release does not check who published the earlier version: anyone with
Project Manager role on their own source project can publish a new version of a
template they can see. The rules below ship in 0.5.
:::

Starting with 0.5, publishing a new version will need more than the role on your
source project:

- **You published the version you are replacing, or you are a workspace admin.**
  A bundled starter has no publisher, so only a workspace admin can publish a new
  version of one. If a workspace admin publishes a new version of your template,
  the version after that will be theirs or another workspace admin's to publish.
- **The new version stays in the same pool.** A program's template is replaced
  only from a project in that program. A workspace-wide template is replaced only
  from a project that belongs to no program, whatever your role.

If either rule is not met, there will be no offer of a next version: give your
template a different name.

That is deliberate. Projects already created from v1 are the only record of why
they look the way they do, and a version edited underneath them turns that record
into a lie.

Nobody is notified when you publish. A template is an option that appears, not an
announcement — if the PMs should know, that is a message you send.

### Frozen at publish

Frozen is the operative word: the template does **not** stay linked to the project
it came from. Editing, archiving or deleting that project afterwards leaves every
published template untouched — otherwise a skeleton two teams had already adopted
could change under them, or vanish.

Deleting the source project clears the provenance line and leaves the template
working.

A project can carry at most 2,000 rows into a template.

### Correcting and retiring a template

:::note[Ships in 0.5]
The gallery behavior and **Retire** below ship in 0.5. In 0.4 the gallery lists every
version, and there is no way to take a template out of it.
:::

A published template is never edited. When the process it describes changes, publish the
corrected shape under the **same name**. The gallery will list only the newest version, so
nobody has to be told which one is current. Earlier versions will stay on **Project →
Settings → Templates** of the project they came from, marked **superseded**, and projects
created from them will not change.

When a template should no longer be used at all, choose **Retire** next to its newest
version on that page. The template will leave the gallery together with its earlier
versions, so no older edition takes its place. Nothing is deleted: a project created from it
will keep its rows, its [divergence summary](#template-divergence) and its undo. An apply
that is already running will finish.

Retiring will take the same standing as publishing a new version: you published it, or you
are a workspace admin. A retired name stays taken. Publish the name again and the template
returns to the gallery as its next version. There is no other way to bring one back.

See [Correct a template after the process changes](/administration/project-settings/#correct-a-template-after-the-process-changes)
for the steps.

## Template divergence

Once a template has been applied, **Project → Settings → Template divergence**
states how the project has moved away from it. Four counts, over the rows the
template wrote:

| Count | What it means |
| --- | --- |
| **Unchanged** | Still exactly as the template wrote them — nobody has touched the row. |
| **Adapted** | Someone on the project edited the row after it was seeded. |
| **Removed** | The row was deleted after the template wrote it. (A row deleted long enough ago to have been purged by the tombstone sweep is no longer counted — there is nothing left to count.) |
| **Added** | Rows in the project that no template wrote, including any that predate the adoption. |

Above the counts is the provenance line — which template, which version, who
applied it and when. That line does not depend on the template still being
available: the name and version are recorded on the project's adoption record, so
"this came from Delivery Skeleton v3" outlives v3. If the template row itself is
ever missing, the page says the template is no longer available and reports the
counts as usual. TruePPM has no way to delete a template (retiring one keeps it), so
in practice this happens only after direct changes to the database.

A project that was never created from a template says so, and reports nothing else.

### The digest is symmetric — the team reads it first

The page is readable by **every member of the project, Viewer included**, and it
is the same page for everyone. Project settings used to be admin-only end to end,
so a Viewer or Team Member who opened it was redirected away; they now reach the
page and see the sections that concern them, which today is this one. Everything
else on the page stays admin-only, and the server still refuses their writes. There is no fuller version for a PMO, no second
endpoint, and no audience parameter — a program manager looking at one project's
divergence and that project's own team are reading the identical report. That includes
the name of the person who applied the template.

That is not a courtesy. A report about a team's decisions that the team cannot
read is surveillance with better typography, so the team-side page ships first and
the API has exactly one route for it.

### It is a signal, never a gate

Nothing on this page approves, rejects, queues, or scores anything. There is no
compliance percentage, no health band, and no action that submits the project for
review. Divergence is information, and adapting a template is the expected
outcome — the parts a team changed are the parts that did not fit, which says as
much about the template as about the project.

Templates are authorable centrally and adoptable locally. Hard enforcement is
deliberately not here.
