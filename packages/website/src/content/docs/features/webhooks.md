---
title: Webhooks
description: Outbound HTTP callbacks for project events — integrate TruePPM with CI systems, Slack, or custom tooling.
documentedFor: "0.5"
---


**This page is for developers and admins** wiring TruePPM up to other tools. Webhooks let you subscribe to TruePPM project events and receive an HTTP POST to a URL you control when those events occur. Common uses: posting notifications to Slack, triggering a CI pipeline when a milestone is resolved, or syncing changes to an external system.

## Registering a webhook

Register a webhook from the **Integrations** page (`Project → Settings →
Integrations` or `Program → Settings → Integrations`) or via the API:

```http
POST /api/v1/projects/{project_id}/webhooks/
Content-Type: application/json

{
  "url": "https://hooks.example.com/trueppm",
  "events": ["task.created", "task.updated", "schedule.recalculated"],
  "format": "generic"
}
```

The URL must be **`https://`**. A plaintext `http://` receiver is rejected with
`400`, because it would expose every payload (task names, assignee ids, comment
metadata) and each signed delivery to anyone on the network path, which defeats the
replay protection the signature provides. URLs that resolve to a private, loopback,
or link-local address are rejected as well, so there is no `http://localhost`
exception. The `https://` requirement also applies to hosts on the operator egress
allow-list (`TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_WEBHOOKS`), which are exempt from the
private-address check but not from this rule. A webhook registered with `http://` before this rule keeps delivering and
stays editable as long as its URL is not changed; repointing it requires `https://`.

Webhooks honor only the webhook allow-list,
`TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_WEBHOOKS`. A host your operator allow-listed for
single sign-on, such as an in-cluster identity provider, is refused as a webhook
target, both at registration and at delivery.

:::note[Ships in 0.5]
The per-purpose lists are introduced by 0.5. In 0.4, use `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS` for webhook receivers on a
private network; it applies to every outbound caller, and
`TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_WEBHOOKS` is not read.
:::

`events` is an array of **one or more** event type strings (see below). It is
required and may not be empty — there is no "subscribe to everything" shorthand,
because a catalog that grows would silently widen an existing subscription.

`format` selects how the payload is rendered — `generic` (default) or `slack`
(see [Payload format](#payload-format)).

### The signing secret

`secret` is **optional, and omitting it is the recommended path**. When you leave
it out, TruePPM generates a 256-bit secret and returns it in the `201` response:

```json
{
  "id": "b3f1…",
  "url": "https://hooks.example.com/trueppm",
  "events": ["task.created", "task.updated", "schedule.recalculated"],
  "format": "generic",
  "secret": "Zk8s…",
  "secret_set": true,
  "is_active": true
}
```

Three rules about that value:

- **It is returned exactly once.** The create response is the only time `secret`
  appears in any response body. Every later `GET` reports `secret_set: true` and
  nothing more. Record it when you register the webhook.
- **If you supply your own, it must be at least 32 characters.** Shorter values
  are rejected with `400`. The secret is the only thing standing between a forged
  request and an accepted delivery, so a short one is brute-forceable offline.
- **To rotate it, `PATCH` a new value.** Omitting `secret` on a `PATCH` leaves the
  stored one unchanged; sending an empty string on an existing webhook is rejected
  rather than silently disabling verification.

The secret is stored encrypted at rest (AES-128-CBC with an HMAC-SHA256 tag,
under the deployment's `INTEGRATION_ENCRYPTION_KEY`), the same mechanism used for
every other stored credential in TruePPM. There is no API path that reads it back.

**Permissions**: requires Project Manager or above on the project (Program Manager or above on
the program, for program-scoped webhooks).

### Project vs. program scope

A webhook is scoped to exactly one project **or** one program ([personal webhooks](#personal-webhooks) ship in 0.5):

- **Project** — `/api/v1/projects/{id}/webhooks/` — fires for events on that one project.
- **Program** — `/api/v1/programs/{id}/webhooks/` — fires for events on **any** project in the program. Configure one endpoint once instead of copying it into every child project.

Program-scoped reads require program Viewer+; mutations require Program Manager or above. The two scopes are additive: a project event reaches both its own project webhooks and its program's webhooks.

A program-scoped webhook delivers events from a member project only while the user who created it still holds **Project Manager or above** on the specific project the event fires from — a program grant has never been a project-read grant, so dispatch checks the registrant's role on that project directly — **and** still holds **Program Manager or above** on the program itself. The second check is what matches the delivery-log read gate exactly: both are Admin-only on the *program* axis, because the full event payload is disclosure beyond plain project membership (see [Permissions](#permissions)), so a creator demoted on the program cannot be left receiving via dispatch what they can no longer read back. The first check has no equivalent in the read gate — dispatch alone hands over a specific project's data, so it alone needs a role on that project. Demoting the creator below Project Manager on the firing project, or below Program Manager on the program, each independently stops new deliveries for that project, even though the creator is still a live member on both axes; removing either membership entirely has the same effect. Events already queued, or retrying after a failed attempt, are still delivered. A webhook whose creator was deleted delivers no member-project events. Editing (`PATCH`/`PUT`) requires the caller to currently hold Program Manager or above on the program **and** be the webhook's creator **and** still hold live membership (any role — this leg checks presence, not role) on every project the program covers; deleting requires only that the caller currently hold Program Manager or above, with no creator check and no project-membership check at all — any current Program Admin can delete it, not only its creator. So a demotion below Program Manager on the *program* removes the creator's own ability to edit **or** delete the webhook at the same time it stops dispatch on that axis — only restoring their program role, or a *different* Program Admin deleting the subscription, remedies it, since nobody else can ever satisfy editing's creator check. A demotion below Project Manager on the *firing project* alone, with Program Manager intact, does not block edit or delete — the project-membership leg only checks presence, and delete does not consult it at all — it only stops that project's deliveries. A **full removal** from a covered project blocks editing (the presence check fails) but not deleting. If the creator has been fully removed from any project in the program, including one added later, nobody can edit the webhook, but any Program Admin can still delete it and it can be re-created under a qualifying account. Only the creator can read its delivery log.

A project-scoped webhook gets the identical dispatch-time check against its own project: it delivers only while its creator still holds **Project Manager or above** there, checked on each event. Removing that membership, demoting the creator below Project Manager, deleting the creator's account, or deactivating it all stop new deliveries; already-queued or retrying deliveries are unaffected. Editing a project webhook, deleting it, and reading its delivery log already require Project Manager or above on the project and re-check the *caller's* current membership and role on every request, so those abilities were never stale — only the asynchronous dispatch path needed this fix, first to react to membership removal and then, from the same release, to a demotion below Project Manager. See [Upgrading to 0.4](/getting-started/upgrade/#program-exports-and-program-and-project-webhooks-honor-project-membership) for what changed from earlier betas.

### Personal webhooks

:::note[Ships in 0.5]
Personal webhooks and their two events ship in 0.5, through the API only. There will be no
settings page for them.
:::

A third kind of webhook will belong to you and not to a project or a program:

```http
POST /api/v1/me/webhooks/
Content-Type: application/json

{
  "url": "https://hooks.example.com/my-time",
  "events": ["time_entry.changed", "timesheet.status_changed"]
}
```

It will take these two events and no others, and a project or program webhook will refuse
both with `400`. An admin can read a project webhook's delivery history, and nobody should
learn that way that you corrected your own timesheet.

**Who will receive an event:**

- **You**, for your own time, whoever made the change.
- **The manager who reviews you**, on their own personal webhook, for what they can read at
  that moment: a week that is submitted, approved or returned, and a change made after that
  week was first submitted. A draft week sends them nothing, and that includes the moment
  you withdraw a week.

This will be checked when the event happens and **again before every attempt to send it**. If
your manager changes, or you withdraw the week, while a delivery is waiting or being
retried, it will be dropped: it shows as `failed` in their delivery history, with an empty
`payload`, and a replay is checked the same way. A dropped delivery leaves a gap in the
[sequence numbers](#delivery-ordering-and-gap-detection) that reach the receiver, and does
not count toward [automatic deactivation](#automatic-deactivation).

What differs from a project webhook:

- **Signed-in session only.** Every API token will be refused, on reads as well, including one
  with the `webhooks:manage` scope.
- **At most five per person.** A sixth is refused with `400` and the code
  `webhook_limit_reached`.
- **No allowed-host exemption.** `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_WEBHOOKS` will not apply,
  because every member can create one. A URL that resolves to a private address is always
  refused.
- **Only you can see it.** Anyone else, a workspace admin included, gets `404`.

Everything else works as for a project webhook, at the same paths under
`/api/v1/me/webhooks/{id}/`: the signing secret, `test/`, `deliveries/` and
`deliveries/{delivery_id}/replay/`. Resetting your password deactivates your personal
webhooks too (see [Containment](#containment)).

## Payload format

Each webhook renders its payload in one of two OSS formats, set per subscription via the `format` field:

| Format | What is sent |
|--------|--------------|
| `generic` (default) | The raw TruePPM event envelope, unchanged (see [Payload shape](#payload-shape)). |
| `slack` | A Slack incoming-webhook message (`text` + a single attachment). Discord and Mattermost incoming webhooks accept the same shape, so one format covers all three. |

Point a `slack`-format webhook at a Slack/Discord/Mattermost incoming-webhook URL and messages render in-channel with no consumer-side parsing. The OSS build registers two formats, `generic` and `slack`; an Enterprise extension point can register additional formats without an OSS change.

## Event types

OSS fires **19 event types** (a deliberate hard cap), and 0.5 will add seventeen more: `task.restored`, `schedule.finish_changed`, `schedule.change_undone`, `sprint.scope_change_requested`, `sprint.commitment_at_risk`, `changeset.opened`, `changeset.entry_added`, `changeset.entry_reasoned`, `baseline.kept`, `time_entry.logged`, `resource.assigned`, `resource.unassigned`, `decision.recorded`, `backlog_item.status_changed`, `capabilities.changed`, `time_entry.changed` and `timesheet.status_changed`, for 36:

| Event | When fired |
|-------|-----------|
| `task.created` | A task is created |
| `task.updated` | A task field is changed |
| `task.deleted` | A task is deleted. From 0.5 this includes tasks deleted together in the Grid or the Schedule, one event for each, a phase removed on the Workflow page or dissolved by Ungroup, tasks an undo or a template clean-up deletes, and tasks deleted offline once they sync |
| `task.restored` | A deleted task comes back, through Undo or from Trash (ships in 0.5, see note) |
| `task.assigned` | A task's assignee transitions from nobody to a user |
| `task.assignee_changed` | A task is reassigned from one user to another |
| `task.mentioned` | A new comment mentions a user |
| `task.due_date_changed` | A task's `deadline` changes (see note) |
| `dependency.created` | A task link (FS/SS/FF/SF) is created |
| `dependency.deleted` | A task link is deleted |
| `schedule.recalculated` | The CPM scheduler completes a recalculation |
| `schedule.finish_changed` | The forecast the project [headlines](/features/monte-carlo/#which-forecast-a-project-headlines) switches kind (ships in 0.5; sent only when velocity is shared outward, see note) |
| `project.created` | A new project is created in the organization |
| `sprint.activated` | A sprint transitions PLANNED → ACTIVE |
| `sprint.closed` | A sprint is closed (carries the completion snapshot — see note) |
| `sprint.scope_changed` | A mid-sprint scope change is **decided**: accepted or rejected, including a direct accept with a reason (from 0.5; in 0.4 only an accepted injection fires it). `status` says which way it went. From 0.5 it also fires when committed work **leaves** a running sprint (`kind` `removal`) and when a pending injection stops applying because its task was deleted or taken out (`status` `reverted`) |
| `sprint.scope_change_requested` | A scope change is left awaiting a decision: a mid-sprint injection or a commitment slip (ships in 0.5) |
| `sprint.commitment_at_risk` | Committed tasks of the active sprint are now expected to finish after its end, found after a recalculation or when the sprint starts; sent once per task until it recovers (ships in 0.5) |
| `schedule.change_undone` | An act on the plan was undone: an outline change, a paste, a bulk edit, a cascade classification, a template or a CSV import. `event_id` names the reversed change (ships in 0.5) |
| `changeset.opened` | The first structural change since a baseline was taken, on a committed plan (ships in 0.5) |
| `changeset.entry_added` | Each later changeset entry on a committed plan: once per entry, not per act, so a batched editing session sends one (ships in 0.5) |
| `changeset.entry_reasoned` | An unreasoned changeset entry is given its reason (ships in 0.5) |
| `baseline.kept` | **Keep v1, let variance stand**: the plan's active baseline was kept on purpose (ships in 0.5) |
| `risk.opened` | A risk is created (new risks default to status OPEN) |
| `risk.escalated` | A risk's computed severity (probability × impact) increases |
| `risk.closed` | A risk transitions into status CLOSED |
| `baseline.captured` | A baseline snapshot is captured — manually, or automatically by [committing the plan](/features/baselines/#committing-the-plan). Its `source` field distinguishes the two: `"commit"` for the automatic `Baseline v1`, `"api"` for a later manual capture |
| `comment.created` | A comment is added to a task (every comment; no body in the payload) |
| `time_entry.logged` | Time is logged on a task, by manual entry or a stopped timer (ships in 0.5) |
| `resource.assigned` | A resource is assigned to a task (ships in 0.5) |
| `resource.unassigned` | A resource is removed from a task (ships in 0.5) |
| `decision.recorded` | A task note enters the Decisions log (ships in 0.5) |
| `backlog_item.status_changed` | A program backlog item changes status. **Program webhooks only** (ships in 0.5) |
| `capabilities.changed` | A workspace admin turns a [workspace area](/administration/workspace-areas/) on or off. Every subscribed project and program webhook receives it, except on a trashed project or program (ships in 0.5, see note) |
| `time_entry.changed` | A logged time entry is edited or deleted. **[Personal webhooks](#personal-webhooks) only** (ships in 0.5) |
| `timesheet.status_changed` | A timesheet week is submitted, withdrawn, approved or returned. **[Personal webhooks](#personal-webhooks) only** (ships in 0.5) |

`schedule.recalculated` carries `project`, `project_finish` (an ISO date, `null` for a project with no schedulable work), `critical_path` (the ids of every critical task in the project, in schedule order) and `status_date` (the data date the run was computed against, an ISO date; `null` for a project with no schedulable work). The full `critical_path` list is delivered here and not on the WebSocket channel, which carries only a count. In 0.4, a project whose program held an accepted cross-project link received only `project` and `project_finish`; from 0.5 every project will receive the same four fields, and in a program with such a link `critical_path` is the project's own part of the program-wide critical path.

::::note[Ships in 0.5: `schedule.finish_changed`]
0.4 and earlier do not have this event. From 0.5 it is sent **only when the team has shared the `velocity` signal outward** (audience `program_shared` in the project's signal-privacy settings). Which forecast a project headlines tells a reader whether it has a velocity forecast, so under the default audience no event is sent, even to a subscribed webhook. When sharing is on, it fires when the project's headline forecast switches between `cpm_monte_carlo` and `team_velocity`, checked after a schedule recalculation and after a sprint close. The check runs only at those two moments, so another change (for example a new dependency before the recalculation runs) is announced at the next one. The first check of a project records the kind and sends nothing, and a switch that happened before you turned sharing on is not sent afterwards. The payload is `project`, `finish_delta_working_days` (how far the project finish moved since the previous check, in working days, positive is later, `null` when either finish is unknown), `velocity_suppressed` (always `false`), `headline_forecast_kind`, `headline_forecast_reason`, and `previous_headline_forecast_kind`; it carries no velocity figure.
::::

::::note[Ships in 0.5: changeset, undo and scope-request payloads]
These payloads carry ids, enums, counts and dates, with no names beyond the actor.

- The three `changeset.*` events carry `project`, `baseline_id` and an `entry` object: `id`, `kind`, `surface`, `reason_state`, `task_ids`, `author`, `actor` (`agent_actor_id` and `on_behalf_of`, the human an agent acted for; both `null` for a person's own edit), `finish_impact` (`before`, `after` and a `_provenance` block; `after` is `null` until the recalculation that follows the change) and `opened_at`. `changeset.opened` also carries `baseline_version`. No task names and no reason text: read the changeset for those. Edits that land in the same open group within two minutes are one entry and send one event.
- `baseline.kept` carries `project`, `decision_id` (the baseline decision this Keep recorded), `baseline_id` and `from_baseline_id` (both the baseline that stays active), `baseline_version` (that baseline's number: `1` for the commit's v1, one more for each Take), `note` (the text the user typed, `null` when none), `open_entries` (how many changeset entries were open when it was kept; they stay open), `variance_wd` (the project finish's shift against the kept baseline, in working days, positive is later; `null` before CPM has run or when the variance read fails, which never undoes the Keep) and `actor` (the user id, `null` for no signed-in user). It never fires together with `baseline.captured`.
- A `baseline.captured` from **Take v2** adds `reason_code` (one of `approved_scope_change`, `sponsor_moved_commitment`, `external_delay`, `estimate_correction`, `team_change`, `calendar_change`, or `""`), `reason` (the decision's reason text), `commitment_moved` (`true` when the decision also moved the project's commitment date to the new finish), `decision_id` and `changeset_id` (the same value: the baseline decision that resolved the changeset, the id `baseline.kept` also calls `decision_id`), and `from_baseline_id` (the baseline the capture replaced, `null` when no baseline was active; `id` is the new one). A capture from committing a plan or from the API carries none of these fields.
- `schedule.change_undone` carries `project`, `event_id` (the id of the change that was reversed, as its own operations list serves it), `operation_kind`, `undone_by` and `applied_by` (user ids, `null` when unknown), `undone_at`, `project_finish_before` and `summary`, the undo's counts.
  - `operation_kind` is the outline gesture (`indent`, `outdent`, `reparent`, `reorder`, `group` or `ungroup`), or `paste`, `bulk_edit`, `classification`, `template` or `csv_import`.
  - `summary` holds `restored`, `created_removed`, `deleted_restored`, `dependencies_restored` and `dependencies_skipped` for an outline gesture, `deleted` and `kept` for a paste, a template or an import, `reverted` and `kept` for a classification, and `reverted`, `kept` and `refused` for a bulk edit.
  - `project_finish_before` is the project's finish date before the undo, `null` when nothing was scheduled. The new finish is not known yet when the event is sent: it is `project_finish` on the `schedule.recalculated` that follows.
  - It is sent once for each undo, and not when there was nothing left to undo. Undoing a task delete sends `task.restored` instead.
- `sprint.scope_changed` and `sprint.scope_change_requested` carry `id` (the scope-change row), `sprint`, `project`, `task`, `status` (`pending`, `accepted` or `rejected`; from 0.5 also `recorded`, a removal, which needs no decision, and `reverted`, a row that no longer applies), `kind` (`injection`, an item added to an active sprint, `slip`, a date change that would move committed work past the sprint's end, or, from 0.5, `removal`, a committed task deleted, taken out of, or moved out of an active sprint), `goal_impact`, `requested_by` and `decided_by` (user ids; `decided_by` is `null` until someone decides), `added_at` and `source`. A slip also carries `batch_id`, `proposed_start`, `proposed_finish` and `proposed_duration`. `sprint.scope_changed` adds `closed_by`: `"person"` when someone accepted or rejected the request, `"system"` when TruePPM closed a pending slip itself (superseded by the same requester's newer proposal, found stale when someone accepted it, closed because another slip on the task was accepted, or closed with the sprint). A system closure has `status` `rejected` and `decided_by` `null`, so every slip that sent `sprint.scope_change_requested` also sends a closing `sprint.scope_changed`. A pending *injection* that the sprint close rejects or carries over sends no closing event yet (#5153): a rejected one stays `rejected` on the closed sprint, and a carried one stays `pending` on the closed sprint while a new pending request opens on the next sprint under a new `id` with its own `sprint.scope_change_requested`. A consumer mirroring requests should treat any request still open on a closed sprint as ended when it sees `sprint.closed`. A `removal` has `requested_by` set to whoever removed the task, `closed_by` `"person"` (or `"system"` when no user made the change), and `decided_by` `null`.
- `sprint.commitment_at_risk` carries `project`, `sprint`, `sprint_finish_date`, `task_count` and a `tasks` list of `{task, finish, working_days_after_sprint_end}`. It carries no task names. One event covers every task a single check newly found at risk.
- `sprint.scope_change_requested` carries no item name. `sprint.scope_changed` keeps its `item_name` field, which it has carried since 0.3, so existing subscribers keep working.
::::

::::note[Ships in 0.5: delete and restore payloads]
- `task.deleted` will carry, besides `id` and `project`, `actor` (the user id), `subtree_count` (how many tasks went with it) and `links_removed` (the ids of the task links that went too). A subtask deleted with its parent is counted there and sends no event of its own.
- `task.restored` will carry `id`, `project`, `actor` and `restored_from`, an object with `via` (`undo` or `trash`) and `deleted_at`. It has the same `id` as the `task.deleted` before it, so treat it as the same task coming back, not as a new one.
::::

::::note[Ships in 0.5: time, assignment, decision and backlog payloads]
These payloads carry ids, plus the status values for the backlog event. Read the object through the REST API for anything else, subject to your own role.

- `time_entry.logged` carries `id`, `project` and `task`. It does not say who logged the time or how long it was: the API serves a time entry only to the person who logged it, so a webhook does not widen that. Editing or deleting an entry sends nothing to a project or program webhook, and time logged outside a project (leave, admin) has no project to send it to.
- `resource.assigned` and `resource.unassigned` carry `id` (the assignment), `project`, `task` and `resource`. Moving an assignment to a different resource sends both; changing only the allocation sends nothing. Assignments removed because their task, resource or project was deleted, and assignments created by an MS Project or sample-data import of a whole project, send nothing.
- `decision.recorded` carries `id` (the note), `project` and `task`, never the note text. It fires when a note is flagged as a decision, or when a scope decision with a reason creates one. Unflagging sends nothing. The program decision log is not covered.
- `backlog_item.status_changed` carries `id`, `program`, `status` and `previous_status` (`proposed`, `pulled` or `archived`). A backlog item belongs to a program and not to a project, so only a program webhook receives it, and the API refuses the event on a project webhook. Creating or deleting an item sends nothing.
- `time_entry.changed` carries `id` (the entry) and `change` (the step in its edit history), and nothing about what changed. Read your own steps at `GET /api/v1/me/time-entry-changes/`; a reviewer finds the same step ids in the week's detail. Logging an entry sends nothing here. Saving one without changing it sends nothing either.
- `timesheet.status_changed` carries `user` (whose week it is) and `week_start` (its Monday), and not the new status.
::::

::::note[Ships in 0.5: `capabilities.changed`]
The payload is `name` (always `"Workspace areas"`), `summary` (each changed area and its new state, comma-separated, for example `agile off`) and `changes`, a list of `{"key": "agile", "enabled": false}`. It names no person and no project.
::::

All of them except the two personal events are selectable from the **Integrations** settings page as well as the API. A single PATCH that both reassigns a task and moves its date fires `task.updated` **plus** the specific events — subscribe to whichever you want.

The last four task events were added in 0.2 (available since the `0.2.0-alpha.1` pre-release).

The three `sprint.*` events were added in **0.3** so external dashboards, Slack, and CI can observe the sprint cadence. In 0.3 and 0.4 `sprint.scope_changed` fires only when a mid-sprint injection is *accepted* (it models scope that entered the commitment), never on a silent injection or a reject. From 0.5 it will fire on every decision, a reject included, and when the system closes a pending slip (with `closed_by: "system"`), never on a silent injection.

The five `risk.*`, `baseline.*`, and `comment.created` events shipped in **0.4**, extending the catalog beyond agile so external reporting and alerting tooling can observe the risk register, baseline captures, and the comment thread. `risk.escalated` fires whenever an update raises the computed severity (probability × impact); `risk.closed` fires on the transition into CLOSED (never on a move to RESOLVED or another state). A single risk update may fire both `risk.escalated` and `risk.closed`. `comment.created` fires for *every* comment (distinct from `task.mentioned`, which fires only when a comment @mentions someone) and deliberately carries **no comment body** — only the comment id, author, task context, and timestamp — so a webhook consumer never receives comment content.

:::caution[`sprint.closed` velocity is privacy-gated]
The `sprint.closed` payload carries the completion snapshot (`completed_points`, `completed_task_count`, `goal_outcome`) — this is team velocity. A webhook consumer is external to the team, so these fields are sent only when the team has explicitly shared the `velocity` signal outward (the team raises the `velocity` signal's audience to `program_shared` in the project's signal-privacy settings). Otherwise the three fields are `null` and a `velocity_suppressed: true` marker is added so consumers keep a stable payload shape. The committed plan (`committed_points`, `committed_task_count`) is the team's published plan, not a performance metric, so it is never gated.
:::

:::caution[Ships in 0.5: `task.due_date_changed` moves from `planned_start` to `deadline`]
In 0.4 and earlier this event fires when a task's **planned start** changes, and its payload carries `previous_planned_start`.

From 0.5, `Task` has a soft `deadline` field (a committed date that the scheduler does not move or enforce), and the event fires **only** when `deadline` changes: set, moved, or cleared. A `planned_start`-only edit, such as a Gantt drag, no longer fires it. It still fires `task.updated`. The payload carries `deadline` and `previous_deadline` in place of `previous_planned_start`. The event name is unchanged. If you relied on it to hear about start-date moves, subscribe to `task.updated` and compare `planned_start`.

The in-app and email notification of the same name is unaffected for start moves: it fires when `planned_start` **or** `deadline` changes.
:::

## Payload shape

A `generic`-format delivery sends the flat event payload — for task events, the changed task's fields at the top level — plus a reserved `_meta` object:

```json
{
  "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "project": "9c8b...",
  "name": "Draft proposal",
  "status": "in_progress",
  "duration": 5,
  "assignee": "7a1f...",
  "planned_start": "2026-05-11",
  "deadline": null,
  "actual_start": null,
  "actual_finish": null,
  "source": "schedule",
  "_meta": { "sequence": 42 }
}
```

The domain fields are the task as serialized for the event; the event type itself is carried in the `X-TruePPM-Event` header, not the body. (`slack`-format deliveries instead send a Slack message — `{ "text", "attachments" }` — with the same `_meta` object added.)

`_meta` is a **reserved top-level namespace for delivery metadata**, kept separate from the domain fields so it can never collide with a payload field of the same name. Today it holds one key: `_meta.sequence`, the per-subscription delivery sequence number (see [Delivery ordering and gap detection](#delivery-ordering-and-gap-detection)). It is added to **every** format, so a consumer can detect gaps from the body alone without reading the `X-TruePPM-Webhook-Sequence` header — the two always carry the same value.

## Signature verification

Every delivery carries **two** signature headers. `X-TruePPM-Signature-V2` is the
recipe to implement; `X-TruePPM-Signature` is the original one, still emitted so
existing receivers keep working (see [Signature versions](#signature-versions)).

```http
X-TruePPM-Signature-V2: t=1755432000,v1=<hmac>
X-TruePPM-Signature: sha256=<hmac>
```

For `X-TruePPM-Signature-V2` the HMAC is
`HMAC-SHA256(secret, "<t>.<raw_body>")` — the Unix timestamp, a literal `.`, then
the raw request bytes. `v1` names the HMAC scheme *inside* the header; the header
name carries the recipe version.

Verification is two steps, and **both are required**:

1. **Check the timestamp is recent** — reject anything more than 300 seconds from
   your own clock, reading `t` **out of this header**. This is what stops replay: `t`
   is inside the signed material, so an attacker who captured a delivery cannot move
   it forward without the secret, and an old capture is always stale. TruePPM
   deliberately does **not** send the timestamp in a separate header: an unsigned
   copy could be edited to "now" by whoever replays the capture, which would pass a
   freshness check while the HMAC still verified over the original `t` — voiding the
   whole protection.
2. **Recompute the HMAC over `"<t>.<body>"`** and compare in constant time.

```python
import hashlib, hmac, time

TOLERANCE_SECONDS = 300


def verify(secret: str, body: bytes, header: str) -> bool:
    """Verify an X-TruePPM-Signature-V2 header. Both checks are load-bearing."""
    parts = dict(p.split("=", 1) for p in header.split(","))
    timestamp, signature = parts["t"], parts["v1"]

    # Step 1 — without this the signature verifies forever and a captured
    # delivery can be replayed at any time.
    if abs(time.time() - int(timestamp)) > TOLERANCE_SECONDS:
        return False

    # Step 2 — constant-time comparison, to prevent timing attacks.
    expected = hmac.new(
        secret.encode(),
        timestamp.encode() + b"." + body,
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, signature)
```

The timestamp is recomputed on **every attempt**, not once per event. A delivery
that succeeds on its final attempt — 450 seconds after the first — still carries a
fresh `t`, so a 300-second window never rejects a legitimate redelivery.

### Signature versions

| Header | Signed material | Status |
|--------|-----------------|--------|
| `X-TruePPM-Signature-V2` | `"<unix timestamp>.<raw body>"` | **Current.** Implement this. |
| `X-TruePPM-Signature` | `<raw body>` only | **Deprecated.** Still sent; scheduled for removal at 1.0. |

Both headers are sent on every delivery, computed from the same secret, so a
receiver written against either one verifies. The original recipe signs the body
alone and carries no timestamp, which means a captured delivery verifies
indefinitely — storing seen `X-TruePPM-Delivery` ids protects you against
duplicate *processing*, but nothing lets you *detect* a replay. That is why it is
deprecated rather than merely supplemented.

Migrate before 1.0: switch to `X-TruePPM-Signature-V2` and add the timestamp check.

:::caution[Fail closed once you have migrated]
Do **not** write "verify V2 if present, otherwise fall back to V1". Both headers are
computed from the same secret, so whoever replays a captured delivery can simply
*delete* the V2 and timestamp headers and present the legacy one — and a receiver
that falls back gains no replay protection at all. Once your receiver understands
V2, **reject any delivery that does not carry `X-TruePPM-Signature-V2`**. The
presence of the legacy header is never a reason to fall back, and if you verify both
a delivery is authentic only when V2 passes.
:::

## Request headers

Every delivery carries these headers. Delivery metadata lives in headers; the only metadata also mirrored into the body is `_meta.sequence`, so that in-body gap detection does not require reading headers.

| Header | Value |
|--------|-------|
| `X-TruePPM-Event` | The event type (e.g. `task.updated`), or `ping` for a test delivery |
| `X-TruePPM-Delivery` | UUID of this delivery record |
| `X-TruePPM-Signature-V2` | `t=<unix>,v1=<hmac>` (see above) — the timestamp is published only here, inside the signed material |
| `X-TruePPM-Signature` | `sha256=<hmac>` — deprecated, see [Signature versions](#signature-versions) |
| `X-TruePPM-Webhook-Sequence` | Monotonic per-subscription sequence number (see below) |

### The `ping` event

`ping` is a **reserved, non-domain event type**. No subscription can select it and
no project mutation emits it — it is sent only when an admin clicks **Test** on a
webhook, or `POST`s to the test endpoint. It is otherwise an ordinary delivery: it
renders through the subscription's format, is signed identically, and consumes a
sequence number with a matching `_meta.sequence`, so a test click never shows up
as a gap in your counter. Handle it as a no-op, or use it to confirm your endpoint
is reachable.

Test pings are rate limited to 10 per minute per user (`429` beyond that;
tunable with the `webhook_test` scope in `DEFAULT_THROTTLE_RATES`).

## Delivery ordering and gap detection

Deliveries are **at-least-once** and their arrival order at your endpoint is **not guaranteed** — two events that race (e.g. `task.updated` then `task.deleted`) can arrive in either order. To let you cope with this, every delivery carries a sequence number — both in the `X-TruePPM-Webhook-Sequence` header and as `_meta.sequence` in the body (see [Payload shape](#payload-shape)):

- The number is **monotonic and contiguous per subscription**: the first delivery to a given webhook is `1`, the next `2`, and so on. It is **not** shared across webhooks — each registration has its own counter.
- It is **stable across retries**: a redelivered event keeps the same number.
- It survives delivery-history pruning — a number is never reused, even after old `WebhookDelivery` records are purged.

Consumers MAY use the sequence to:

- **Detect gaps** — if you receive sequence `7` then `9`, delivery `8` is missing (lost or still in flight). You can inspect it via the [delivery history](#delivery-history) endpoint.
- **Reorder** events that arrive out of order by buffering on the sequence.

The sequence is a **hint, not a contract**: TruePPM still guarantees only eventual, at-least-once delivery — not strict ordering or exactly-once. Use the sequence alongside idempotent handling keyed on `X-TruePPM-Delivery`.

The same value is carried in three places, always identical: the `X-TruePPM-Webhook-Sequence` header, `_meta.sequence` in the delivered body, and `sequence_number` on each record from the [delivery history](#delivery-history) endpoint. That holds for **every** delivery, including a [`ping`](#the-ping-event).

## Delivery retries

A failed delivery is attempted up to **5 times** with exponential back-off. The
four back-off waits are 30s, 60s, 120s, and 240s, so the attempts land at **0, 30,
90, 210, and 450 seconds** — a total span of **7 minutes 30 seconds**. After the
fifth attempt the delivery record is marked `failed`.

**Not every failure is retried.** A response in the 4xx range other than 408, 425,
and 429 is a *permanent* client error: the request itself is wrong, so replaying
identical bytes cannot succeed. Those fail after a single attempt.

| Receiver response | Behavior |
|---|---|
| `2xx` | Success. Resets the subscription's failure counter. |
| `408`, `425`, `429` | Retried — the receiver is asking you to come back. |
| Other `4xx` (e.g. `400`, `401`, `403`, `404`, `410`) | **Permanent.** One attempt, then `failed`. |
| `5xx`, connection error, timeout | Retried on the back-off schedule above. |

A delivery that is terminal after the back-off window is exhausted is a **dead
letter**. Successful delivery records are purged after
`TRUEPPM_WEBHOOK_RETENTION_DAYS` (default 7); failed ones are kept for at least 14
days so they can be replayed (see [Dead letters and replay](#dead-letters-and-replay)).

:::note[Ships in 0.5: replay]
In 0.4 and earlier a terminal delivery has no replay path and failed records are purged with the rest after `TRUEPPM_WEBHOOK_RETENTION_DAYS`: **a receiver down for more than 7.5 minutes loses the events fired during the outage.** Plan a reconciliation read against the API for anything you cannot afford to miss.
:::

## Automatic deactivation

A webhook that keeps failing terminally is deactivated automatically after **5
consecutive terminal failures spanning at least 5 minutes**, and stops receiving
deliveries. The time floor means a single short receiver outage (a rotating token, a
gateway briefly answering `403`) cannot deactivate the webhook, however many
events fire during it; the next terminal failure after the 5 minutes have elapsed
does. It is not a guarantee against repeated outages: if no delivery succeeds
between two bursts of failures at least 5 minutes apart, the webhook is still
deactivated. This bounds the
damage from a receiver that has been decommissioned or has had its URL revoked —
before it, a revoked endpoint answering `410` was retried for every matching event
indefinitely.

### Alerting on deactivation (extension point)

When the guard deactivates a webhook, TruePPM sends the `webhook_auto_deactivated` Django signal (`trueppm_api.apps.webhooks.signals`) after the transaction commits. It exists so an add-on, such as an alerting feature in the Enterprise edition, can tell an operator that an integration has gone quiet. Keyword arguments: `sender` (the `Webhook` class), `webhook_id`, `project_id`, `program_id` or `user_id` (exactly one is set; `user_id` is the owner of a [personal webhook](#personal-webhooks)), `reason` (the short failure reason also shown on the webhook), `failure_count`, and `deactivated_at` (ISO 8601). Receivers run synchronously and an exception in one cannot fail the delivery. The signal is not sent when an admin disables a webhook.

:::note[Ships in 0.5]
The extension signal lands in 0.5. Earlier releases record the deactivation on the webhook row only.
:::

The guard still has one residual risk: a project member who can cause `403` responses from the receiver can trip deactivation with two bursts of terminal failures at least 5 minutes apart, if no delivery succeeds between them.

:::note[Ships in 0.5]
The 5-minute floor is introduced by 0.5. In 0.4, a webhook is deactivated after 5
consecutive terminal failures over any span of time, so a short receiver outage on
a busy project can deactivate it within seconds.
:::

Two kinds of terminal failure are recorded but deliberately **not** counted toward
that threshold, because neither is evidence about the receiver's health under
production traffic:

- **A failed test ping.** A ping is a human probe. Counting it would make your own
  debugging loop the trip wire — five clicks on **Test** against a broken receiver
  would deactivate the subscription.
- **A delivery refused by the SSRF egress guard.** The guard re-resolves the
  receiver's hostname on every delivery, so counting it would let whoever controls
  that name's resolution deactivate the subscription. The delivery is still refused
  and recorded; it just does not move the counter.

Each webhook reports its own delivery health:

| Field | Meaning |
|---|---|
| `consecutive_failures` | Terminal failures since the last success. Any success resets it to `0`. |
| `last_failure_at`, `last_failure_reason` | When the most recent terminal failure happened, and why. |
| `disabled_at`, `disabled_reason` | Set when the automatic guard deactivated the subscription, **or** when a security sweep revoked the credentials of its registrant, or of anyone who has ever set its URL or secret (see [Containment](#containment) below), **or** when upgrading to 0.5 finds the webhook stored with no signing secret (set a new secret, then re-enable it). A webhook an admin paused by hand has `disabled_at: null`. |

All five are read-only. To resume deliveries, fix the receiver and re-enable the
webhook — `PATCH {"is_active": true}` clears the failure record in the same write,
so the guard starts counting again from zero.

### Containment

A webhook is also deactivated — not deleted — when the credentials of **anyone
who registered it, or has ever set its URL or secret**, are contained: a
password reset, an admin off-boarding that account, or an operator's
[`revoke_api_tokens --user`, `--all-personal`, or `--all`](/administration/management-commands/#maintenance-commands)
sweep. This closes the gap where a leaked personal access token, or a hijacked
session, belonging to a project Admin who is **still active** could keep a webhook
delivering every subscribed event — to wherever it currently points — after the
documented compromise-response steps ran for that Admin. Two cases, both covered:

- The registrant's own credentials are contained — dispatch's own membership
  re-check (above) already catches a registrant who has actually lost Admin+
  access; this sweep is what catches one whose credentials were merely stolen
  while access was not.
- **A different Admin's** credentials are contained after that Admin repointed
  someone else's project webhook (any project Admin may edit any project
  webhook — see [Permissions](#permissions)). The webhook is still swept, even
  though its registrant is untouched, because every account that has ever set
  `url` or `secret` stays eligible for the sweep — **permanently, not only
  until the next edit.** A routine, unrelated edit by someone else afterward
  (a secret rotation, or even a write that only means to change `events`, since
  the API re-submits the current `url` either way) does not remove the
  attacker-controlled admin from that set. Program webhooks cannot hit this
  case: only the registrant may edit a program webhook (see
  [Permissions](#permissions)).

See [Revoking a token](/features/personal-access-tokens/#revoking-a-token) for the
full containment picture.

**Before re-enabling a webhook this sweep deactivated, verify `url` and rotate
`secret` — do not just `PATCH {"is_active": true}`.** Unlike an automatic
deactivation (the receiver was failing, not hostile), a credential-sweep
deactivation can mean the stored `url` still points at an attacker's host: the
sweep stops *delivery*, it does not revert the repoint. Re-check the delivery
settings, rotate the secret, confirm with the team which admin should own the
webhook going forward, and only then `PATCH {"is_active": true}`. Re-enabling
is itself tracked the same way a URL or secret change is: whoever flips a
disabled webhook back on also becomes eligible for this sweep going forward,
because re-enabling restarts delivery to wherever the webhook currently
points, URL and secret untouched or not.

For operators: a terminally failed delivery is also recorded in the
[dead-letter queue](/administration/dead-letter-alerting/), which is where alerting
and the parked-task metric live. Note that once a subscription is deactivated its
skipped deliveries are **not** recorded there — so the dead-letter stream for that
webhook goes quiet at the moment it is deactivated. The record for the failure that
crossed the threshold says so explicitly, and it is the last one you will see: do not
read the silence that follows as a recovery.

## Delivery history

```http
GET /api/v1/projects/{project_id}/webhooks/{webhook_id}/deliveries/
GET /api/v1/programs/{program_id}/webhooks/{webhook_id}/deliveries/
```

**Requires Admin** on the project or program (see [Permissions](#permissions)).

Returns `WebhookDelivery` records with `sequence_number`, `status`, `response_status`, `attempt_count`, and timestamps. Useful for debugging and for inspecting a delivery flagged as a gap by its sequence number.

This is also how you find out what a **test ping** actually did. `POST
.../webhooks/{id}/test/` answers `202` with a `delivery_id` — that acknowledges the
*enqueue*, not the receiver's answer. Read the matching delivery record back to see
the `status` and `response_status` your endpoint returned.

From 0.5 a test ping on a **closed program's** webhook will be refused with `403`,
as it already is on an archived project's.

A test ping is gated on the **caller's** current Admin role, not the webhook's
registrant's membership or role, so a current Admin's test ping still succeeds — and
shows up in the log — against a dormant webhook whose registrant has lost project
membership, or been demoted below Project Manager on the firing project, or (for a
program-scoped webhook) below Program Manager on the program, and so is no longer
receiving real events. A successful test is not proof the webhook is live.

The delivery log grows without bound, so it is **cursor**-paginated rather than
page-numbered: the envelope is `{next, previous, results}` with **no `count`**.
Follow `next` until it is `null`. See [Pagination](/api/reference/#pagination).

## Dead letters and replay

:::note[Ships in 0.5]
Dead-letter listing, replay and the 14-day retention ship in 0.5.
:::

A permanently failed delivery is a dead letter. List them with the delivery history's
`status` filter:

```http
GET /api/v1/projects/{project_id}/webhooks/{webhook_id}/deliveries/?status=failed
```

Failed deliveries are kept for at least **14 days**, even when
`TRUEPPM_WEBHOOK_RETENTION_DAYS` is set lower for successful ones. To re-send one:

```http
POST /api/v1/projects/{project_id}/webhooks/{webhook_id}/deliveries/{delivery_id}/replay/
POST /api/v1/programs/{program_id}/webhooks/{webhook_id}/deliveries/{delivery_id}/replay/
```

It answers `202` with the `delivery_id`. The replay keeps the delivery's identity:
the same `delivery_id` (`X-TruePPM-Delivery`) and the same sequence number, so a
consumer deduplicates on either. Delivery is **at-least-once**: expect to see the same
`delivery_id` more than once and treat it as the idempotency key. The stored body is
re-sent unchanged and the signature is recomputed.

Replay needs Admin on the scope, from a session or a `webhooks:manage` token. On a
program webhook it also needs you to be the webhook's registrant, the same rule as
the program delivery log: another Program Admin is refused with `403`. A
full-access (`api:full`) token is refused with `403`. Replay works on a closed
program's webhook and on an archived project's: a closed program's webhook keeps
delivering its projects' events, so its dead letters keep accruing and stay
replayable.

**A `webhooks:manage`-only token can replay a delivery by id but cannot list them.**
The delivery history (including `?status=failed`) is refused to a narrow-scoped
token, because each record carries a full past payload. Find dead-letter ids from a
signed-in session or a full-access token, or from your own receiver's logs (the
`X-TruePPM-Delivery` header), then replay them with the narrow token. It answers `404` for a delivery
that is not this webhook's, and `409` when the delivery is not `failed` or the webhook
is inactive.

## Disabling a webhook

Set `is_active: false` via PATCH to pause deliveries without deleting the registration. This is the manual counterpart to [automatic deactivation](#automatic-deactivation) — a hand-paused webhook leaves `disabled_at` null, so the two are distinguishable:

```http
PATCH /api/v1/projects/{project_id}/webhooks/{webhook_id}/
{"is_active": false}
```

## Permissions

| Action | Minimum role |
|--------|-------------|
| List / view webhooks | Viewer (URL redacted below Admin, from 0.5) |
| See a webhook's full URL | Admin (from 0.5) |
| Create / update / delete webhooks | Admin |
| Send a test ping | Admin |
| **Read the delivery history** | **Admin** |

The delivery history is Admin-only, not Viewer: each record carries the full event
payload that was sent, which is disclosure beyond plain project membership. A
Viewer following the first row of this table can list webhooks but receives `403`
from the `deliveries` endpoint.

:::note[Ships in 0.5]
Redacting the URL below Admin ships in 0.5. In 0.4 every role that can list
webhooks receives the full URL.
:::

An incoming-webhook URL for Slack, Teams and similar services is a credential:
anyone holding it can post to the channel. Below Admin, webhook list and detail
responses and the `integrations-summary` endpoint will return only the scheme and
host (for example `https://hooks.slack.com`), with no path, query or user info.
Because redaction keeps the scheme and host, a service that puts its secret in the
subdomain will still show that secret to roles below Admin. An API token carrying
the `mcp:read` scope will get the same reduced form, whatever role its owner holds.
Writing that reduced form back as `url` will be refused with `400`, so a read
followed by an update cannot repoint delivery to the bare host.

Deleting a program webhook stays allowed on a closed program, because the
program's projects keep sending it events and deleting it is how you stop that
without reopening the program.

The same roles apply at each scope: project Viewer/Admin for project-scoped webhooks, program Viewer/Admin for program-scoped ones.

**Create and update require a session or JWT — a personal access token is refused**,
even an Admin's. Minting a webhook's signing secret, or repointing its delivery URL
or rotating that secret via update, is a durable grant a leaked token must not be
able to extend itself with — the same rule applied to minting a public share link or
rotating a git-automation secret. List, read, delete, and test-ping remain reachable
with a token.

### Automating webhook setup with a `webhooks:manage` token

:::note[Ships in 0.5]
The `webhooks:manage` scope ships in 0.5. In 0.4 the only way to create or update a
webhook is a signed-in session; no token scope narrower than full access exists.
:::

A CI bot or an integration that registers, rotates, or tests webhooks will not need a
full-access token. You will mint a personal access token with the single scope
`webhooks:manage` by API call only: `POST /api/v1/me/api-tokens/` with
`{"name": "ci-webhooks", "scopes": ["webhooks:manage"]}`, authenticated with a signed-in
session or a JWT (a token cannot mint tokens). There will be no settings-page control for
this scope. The token will be able to:

- list, read, create, update, delete, and test-ping webhooks, at project and program
  scope;
- do so only on the projects and programs where **its owner** holds the Admin role
  above. The token acts as its owner and never exceeds the owner's own session: a
  Member's `webhooks:manage` token is refused on create, and a token owned by someone
  with no access to a project cannot see its webhooks.

It cannot do anything else:

- **It cannot read the delivery history.** Delivery records carry task notes, comment
  snippets, and assignee emails, so `deliveries` answers `403` to this token. Use a
  session or a full-access token for that.
- **It authenticates nowhere outside the webhook routes.** Every other endpoint
  answers `401` to it.
- **It cannot be combined with another scope.** It is available on a personal token
  and, bound to one project or program, on a project or program token (below).

:::caution[Treat this token as access to future event data]
Refusing the delivery history protects only events that were already sent. The token
can create a webhook, or `PATCH` an existing one's `url` and `events`, to point at any
endpoint it chooses, and that endpoint then receives the full payload of every
**future** event the webhook subscribes to: the same task notes, comment snippets, and
assignee emails the delivery history holds. Store and rotate a `webhooks:manage` token
with the same care as the data your projects' events carry.
:::

A full-access token is still refused on create and update, as above: `webhooks:manage`
is the one token that may register or repoint a webhook.

#### A token bound to one project or program

A personal `webhooks:manage` token reaches every project and program its owner
administers. To give a CI job access to **one** project's or program's webhooks, mint the
scope on that project's or program's own token instead: `POST
/api/v1/projects/{id}/api-tokens/` (or `/api/v1/programs/{id}/api-tokens/`) with
`{"name": "ci-webhooks", "scopes": ["webhooks:manage"]}`, from a signed-in session as an
Admin of that project or program. As with the personal token, there will be no
settings-page control for minting it, but the token will appear in the project's or
program's token list labeled **Webhooks only**, and you can revoke it there.

A bound token will:

- authenticate only on the webhook routes of the project or program it was minted for.
  A project token used on any other project, or on a program, answers `401`, and so does
  a program token used on one of its member projects' project-level routes. Every route
  outside the webhooks answers `401` too, including task sync and the MCP surface;
- act as the Admin who minted it, under that person's **current** role. It is not an
  organization asset like a full-access sync token: if the minter is demoted below
  Admin, removed from the project or program, or has their account disabled or deleted,
  the token's writes are refused exactly as that person's own session would be, and
  their webhooks stop firing. To hand an integration over, mint a new token under
  another Admin and revoke the old one;
- stop being able to create, repoint, or re-enable a webhook when the minter's password
  is reset, and every webhook the minter registered or edited is deactivated by that
  reset. Revoking the token itself on a password reset is not part of this release
  (#5285); revoke it from the settings page;
- keep every limit of the personal token: no delivery history, no other scope.

A full-access project or program token is still refused on every webhook route.

**Revoking the token deactivates what it configured.** Revoking a `webhooks:manage`
token (`DELETE /api/v1/me/api-tokens/{id}/`, or, for a bound token, `DELETE
/api/v1/projects/{id}/api-tokens/{token_id}/` or the program equivalent, which is
what the settings page's Revoke button calls) will deactivate every webhook that token
registered, repointed (`url` or `secret`), or re-enabled, in the same request, with the
reason shown on the webhook. Webhooks the owner configured from a session, or with a
different token, stay active. The owner's password reset, off-boarding, or
`revoke_api_tokens` go further and deactivate every webhook the owner registered or
edited. A token that simply **expires** does not deactivate anything: revoke it if it
may have leaked. Before re-enabling a deactivated webhook, check its URL and signing
secret.
