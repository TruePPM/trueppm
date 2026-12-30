---
title: Project status updates
description: Post a RAG call and a narrative with a server-frozen snapshot of the plan, read the history with what has moved since, and share one update read-only.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
Status updates ship in 0.5: the API, the composer and history on the Project
Overview of the new interface (turned on with `?ff=shell_v2`), the one-page PDF,
and the read-only share page. In 0.4 a project has a computed health band and no
posted status a stakeholder can read, print or share.
:::

A **status update** is the project manager's report on a project at a point in
time: a RAG call (green, amber or red), a narrative of up to 600 characters, and
a **snapshot** of the plan that the server takes at the moment of posting. The
snapshot is stored and never recomputed. Reading an update later shows what the
plan said when it was posted, and separately what has changed since.

## Who can do what

| Action | Who |
|---|---|
| Post a status update | Project Manager or above, signed in. An API token cannot post, an agent's included, even one acting for the project manager. |
| Read the history | Every project member, Viewer and above. An `mcp:read` token (an agent) can read the history and one update, as the person it acts for, unless the project has turned agent access off. |
| Create or revoke a share link for an update | Project Manager or above. |
| Open a share link | Anyone holding the link, with no sign-in. |

A posted update cannot be edited or deleted. To correct one, post a new update.
Updates on an archived project cannot be posted.

An agent can read status updates and cannot post one. A post sent with any API
token, an `mcp:read` token or a full-access personal access token alike, is
refused with `403`, even when the token belongs to the project manager. Posting
needs the person signed in.

Posting is rate limited per account and per project: every project manager on a
project shares the project's limit.

## Posting from the Project Overview

In the new interface the **Status updates** section sits at the bottom of the
Project Overview.

- **Post update** opens the composer: **Your call** (On track ✓, At risk ◆ or
  Critical ▲, the same words the health band uses), a plain-text narrative with
  a 600-character counter, and the snapshot that will freeze. When the plan's
  computed band is available, it is shown beside your call, so the call reads as
  your opinion next to the plan's, never a hidden override. That holds on a project
  whose health is reported by hand too. There is no generated draft.
- An archived project is read-only: the section says so and offers no **Post update**.
- The narrative's **first line** is the summary: it is what the history and the
  program overview's project row show.
- Your draft is saved on this device as you type, one per project per person, so
  a reload keeps it. **Save draft** closes the composer and keeps it; **Cancel**
  discards it. When a draft exists the button reads **Resume draft**.
- **Offline**, the draft keeps saving and **Post update** is disabled: the update
  becomes available again when you reconnect. Nothing posts on its own: you post
  it, and the snapshot freezes then, not when you typed it.
- If a post fails, the composer stays open with your call and narrative kept as a
  draft, and says which update number did not post.
- The history lists updates newest first: the call, the first line, the author
  and the date. Select a row to see that update's frozen snapshot. A figure that
  has moved since carries a **now …** tag with today's value from the server; the
  posted value is never rewritten.

On a phone the call options are larger and the snapshot is a row you open.

## Printing an update as a PDF

Select a row in the history, then choose **PDF (Letter)** or **PDF (A4)**. Every
project member can download it. The PDF is one page, drawn by the server from the
update's frozen snapshot, never the live plan:

- the project, the update number, the project manager and the posting time;
- the call and the computed health, each with its symbol and word;
- the narrative;
- P80, P50, the commitment (the active baseline's finish) and the CPM finish, with
  the CPM finish's variance against the commitment;
- what was completed and what slipped since the previous update;
- the phases, only when you tick **Show phases in PDF** above the PDF buttons: each one's bar for
  the plan and for the commitment, its CPM finish and its slip in working days (up to six),
  then a count of the rest;
- the milestones with their variance (up to six), then a count of the rest;
- the top risks (up to three) and the open decisions (up to three), then a count of
  the rest;
- a footer that says the facts were frozen when the update was posted, and that
  defines P80 and the CPM finish.

**Show phases in PDF** is off each time you open an update, and it applies to the download
only, not to share links (the API parameter is `?phases=true`). An update posted before
phases were recorded shows no checkbox, only a line telling you to post a new update; one
whose plan had no phases says so. A phase is a top-level row with work under it, so a
plan kept under a single root row prints one bar.

The narrative always prints in full, on one page, on both sizes. When a long
narrative needs the room, the lists give way first: milestone rows, then decisions
and risks, then phases, each replaced by a count of what is left out. A narrative of so many short
lines that its line breaks cannot fit even then prints as one flowing paragraph, with
" / " where each line break was. A figure
the server could not compute prints as "Not computable" with the reason. The PDF
carries no cost figures, no links and no scripts. If the stored update no longer
matches the record taken when it was posted, the PDF is refused (`409`) rather than
printed, because its footer would be untrue.

## Exporting a project summary

**Export** in the project header offers a one-page **Project summary** on Letter or A4. Every project member can use it. It shows in the current interface on screens 1024 pixels wide or more, and in the new one from 768 pixels. It is not in the phone layout.

- When the project has a posted update, the file is the latest update's PDF, described above, without phases.
- When it has none, the server draws the same page from the live plan: the computed health, P50 and P80, the milestones and the top risks. It is titled "Project summary", says that no status update has been posted, and prints when the facts were read. Exporting never posts an update.

If the latest update no longer matches its record, the export is refused. It does not fall back to the live plan, which would hide the problem.

## Sharing one update from the history

A Project Manager or above can select a row and choose **Share link**: pick when the
link expires (7, 30 or 90 days), whether to include the top risks and the open
decisions, then **Create link**. The link is shown once; copy it then. People's names
are not included. Revoke a link from the project's share links, as for a board link.

**Show phases** is off unless you tick it. When you do, the panel lists every phase name
the page will publish, so read the list before you create the link. The page then has a
**Phases** section with, for each one, its plan dates, the commitment's dates and the slip
in working days ("+5d late", "−2d early" or "On commitment"), drawn as a solid plan bar
over an outlined commitment bar. A phase with nothing to compare says why. An update
posted before phases were recorded offers no checkbox; post a new update to share them.

The page shows no cost unless **Show cost on share links** was on in Settings › Budget
when the link was made. The panel says which applies before you create the link. See
[Show cost on share links](/features/cost-model/#show-cost-on-share-links).

Anyone holding the link opens a read-only page with no sign-in. It shows the
project, the update number, the call, the computed health, the narrative and the
frozen snapshot, with a **Read-only** label. It has no workspace navigation and no
link into TruePPM, and it follows the reader's light or dark setting. On a phone the
narrative shows its first paragraph and a **Read all N paragraphs** button. A link
that is unknown, revoked or expired shows the same "This link isn't available" page.
The page makes no request to the signed-in API. It reads the public share endpoint
and the anonymous edition check (`/api/v1/edition/`).

## In the weekly digest

The weekly program-health digest names the project driving an at-risk program. When
you are a member of that project and it has a posted update, the digest also prints
the call and the first line of the narrative, so the email says why, in the project
manager's words. See [Notifications](/features/notifications/).

## What the snapshot holds

Each figure carries its value, the time it was true (`as_of`) and its one-sentence
definition from the [metric vocabulary](/features/metric-vocabulary/). A figure
that cannot be computed is returned as null with a reason, such as `no_forecast`
or `no_baseline`, rather than left out.

- **Forecast**: the P50 and P80 finish from the latest saved Monte Carlo run (a Scheduler or above run), the
  CPM finish, and the CPM finish's variance against the active baseline.
- **Milestones**: each milestone's CPM finish, baseline finish and variance, up to
  50 rows, earliest first. `milestones_truncated` is true when the project has more.
- **Phases**: each phase's planned start and CPM finish, the active baseline's start and
  finish for it, and the slip between the two finishes, in outline order, up to 50 rows.
  `phases_truncated` is true when the project has more.
  - A *phase* here is a top-level row with scheduled work under it. A top-level row with
    nothing under it, or with only backlog, epic, recurring or subtask rows, is a work item
    and is left out, so its name is not recorded as a phase. Rows below the top level
    are not listed. A plan kept under one top-level row therefore records one phase.
  - `variance_days` is in **working days** on the project's calendar, positive when the
    phase finishes later than the baseline: the same figure as the
    [baseline variance](/features/baselines/) read.
  - When there is no slip to state, `variance_days` is null and `variance_reason` says
    why: `no_baseline`, `not_in_baseline` or `no_cpm_finish`.
  - An update posted before phases were recorded has no `phases` key. It is never
    filled in later.
- **Slip unit**: the CPM finish's variance, each milestone's `variance_days` and each
  phase's `variance_days` are all **working days** on the project's calendar, so a
  weekend or a holiday is not counted. The snapshot records this as
  `slip_unit: "working_days"`. An update posted before the unit was recorded has no
  `slip_unit`: its CPM finish and milestone figures stay as they were frozen, in
  **calendar days**, and the share page and the PDF label them so. Its phase figures
  were already working days. A share response always carries `slip_unit`.
- **Since the previous update**: tasks completed and milestones slipped. On the
  first update both are null with the reason `no_previous_update`.
  - *Completed* counts tasks whose actual finish falls on or after the **day** the
    previous update was posted, in the project's time zone. It is day-granular, so
    two updates posted on the same day both count that day's completions.
  - *Slipped* counts milestones whose CPM finish moved later between the two
    snapshots. Only the milestones inside each snapshot's 50-row cap are compared,
    so a slip on a milestone past the cap is not counted.
- **Top risks**: the three open or mitigating risks with the highest probability
  times impact.
- **Open decisions**: awaiting program decisions linked to a task or risk of this
  project. These are records of the program, so only its members read them: a
  project member outside the program gets an empty list marked
  `decisions_withheld: true`, and their PDF says the decisions are shown to program
  members only. A snapshot keeps the program its
  decisions came from, even if the project later moves to another program.
- **Computed health**: the engine's health band (the P80 against the commitment) at post time, stored beside
  the project manager's RAG call so a reader can see where the two disagreed.

The snapshot holds no cost figures. When a share link shows cost, the figures are stored with
that link, not in the update.

Every update is numbered within its project (`seq`), and two posts made at the
same moment take consecutive numbers. The server records a SHA-256 digest at post
time over everything a reader is served (the number, the RAG call, the narrative,
the author, the posting time, the computed health and the snapshot) and checks it
on every read; `snapshot_verified` is false if any of them was changed outside
TruePPM, and a share link for such an update stops resolving. Deleting the
author's account is not a change of that kind: TruePPM re-records the digest
without the author as the account is removed, so the update still verifies and
shows no author.

## What has moved since

When you read an update, `live_diff` lists each snapshot figure whose current
value differs from the frozen one, keyed by its place in the snapshot (for
example `forecast.p80` or `milestones.<task id>.cpm_finish`). Figures that have
not moved are left out, and phases are not compared. A milestone that has left the plan reads
`{"value": null, "reason": "removed"}`. A variance is compared, and reported, in the
unit its update froze, so an older update's calendar-day figure is never compared with
a working-day one.

## Sharing one update

A share link for a status update is created with the same
`POST /api/v1/projects/{id}/share-links/` call as board and schedule links, with
`content_kind: "status_update"` and the `status_update` id. The link is bound to
that one update. It never moves to a newer one, and it never shows data newer
than that update's snapshot.

The shared view is the frozen snapshot only. It never carries the "what has moved
since" values, and it carries no ids or links into the workspace. Its contents are
filtered on the server:

| Setting | Default | Controls |
|---|---|---|
| `show_milestone_dates` | on | The milestone rows. |
| `show_risks` | off | The top risks. Risk titles are internal, so they are opt-in. |
| `show_decisions` | off | The open decisions. Decision titles are internal, so they are opt-in. Only a member of the program the decisions belong to can turn this on (otherwise `400`); an update with no decisions accepts it from anyone. The link stops showing them if its creator leaves that program (within about 30 seconds, while the shared view is cached), although the link list still reports the setting as it was requested. |
| `show_phases` | off | The phases: names, plan and commitment dates, and slip. |
| `show_assignees` | off | People's names: the author, and risk and decision owners. |

A link that does not turn `show_phases` on returns `phases: null`. One that does returns
`{state, truncated, items}`. `state` is `not_captured` when the update was posted before
phases were recorded, and `captured` otherwise, with an empty `items` when the plan had no
phases. An item carries only the phase's name, its plan and commitment dates and its slip:
no ids, no task names below the phase, no people, no cost and not the baseline's name.
A link cannot be changed after it is made: to add or remove phases, make a new link and
revoke the old one. Links made before this setting existed show no phases.

Read the phase names before you turn this on. They are frozen with the update, so to change
one, rename the phase, post a new update and share that one.

Hiding milestones removes their rows, but the CPM finish and the counts are still
shown, and so are phase finishes when `show_phases` is on: a phase often ends on a
milestone. Those can bound a withheld date. The setting withholds the dates and does
not guarantee they cannot be inferred.

The narrative is part of the shared view. Write it knowing that anyone holding the
link reads it.

A status-update link that is unknown, revoked, expired, for a project in Trash, or
blocked by the sharing policy returns the same `404`. Revocation, expiry and the
sharing policy otherwise work as they do for
[board and schedule links](/features/board-sharing/).

## API

- `GET /api/v1/projects/{id}/status-updates/`: the history, newest first, paginated.
- `POST /api/v1/projects/{id}/status-updates/`: post `{rag, narrative}`.
- `GET /api/v1/projects/{id}/status-updates/{update_id}/`: one update.
- `GET /api/v1/projects/{id}/status-updates/{update_id}/pdf/?size=letter|a4&phases=true|false`:
  the one-page PDF (`letter`, and no phases, by default). Project members only; `400` for
  another size or another `phases` value,
  `409` when the stored update no longer matches its record. An `mcp:read` token
  can download it, as it can read the update.
- `GET /api/v1/projects/{id}/summary/pdf/?size=letter|a4`: the project summary. The
  latest update's PDF without phases, or a page drawn from the live plan when there is none. The same
  members, sizes and errors as the update's PDF.
- `GET /api/v1/share/status-update/{token}/`: the public, read-only shared view. `cost`
  is null unless the link shows cost.

An AI agent can read the same history through the [MCP server](/features/mcp-server/)
tools `list_status_updates` (one project) and `list_program_status_updates` (the latest
update of each project in a program).

The full schema is in the [API reference](/api/reference/).

## Related

- [Metric vocabulary](/features/metric-vocabulary/)
- [Public sharing (board & schedule)](/features/board-sharing/)
- [Monte Carlo forecasting](/features/monte-carlo/)
- [Risk register](/features/risk-register/)
