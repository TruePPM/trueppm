---
title: WebSocket API
description: Real-time collaboration events over WebSocket — channels and event taxonomy.
documentedFor: "0.8"
---

TruePPM pushes real-time collaboration events over WebSocket. OpenAPI 3.0 cannot
describe WebSocket channels, so this page is the reference for the WS surface that
`docs/api/openapi.json` does not cover.

There is one endpoint, scoped to a single project by its UUID.

| Endpoint | Consumer | Purpose |
|----------|----------|---------|
| `ws/v1/projects/{project_id}/` | `ProjectConsumer` | Board/schedule events + presence |

`{project_id}` is the project's UUID. Use `wss://` against a TLS deployment and
`ws://` only for local development.

:::caution[Ships in 0.8 — program-scoped channels; the five `program_*` events are not deliverable today]
There is no `ws/v1/programs/{program_id}/` endpoint, and no client can subscribe to a
program's channel group. The server does emit five program lifecycle events —
`program_closed`, `program_reopened`, `program_deleted`, `program_split`, and
`program_sponsorship_transferred` — but it fans them out on the group
`project_{program_id}`, and **nothing in the product can join that group**: the only WS
route is the project endpoint above, and `ProjectConsumer` resolves membership
against `ProjectMembership`, which a program UUID never matches. A handshake against a
program UUID is closed with `4003`.

So the five events below are **listed for completeness of the event taxonomy, not as a
subscribable surface**. Do not build a program-lifecycle subscriber against them — it
will connect to nothing. The channel that makes them deliverable is tracked as
[#836](https://gitlab.com/trueppm/trueppm/-/issues/836) and is sequenced for **0.8**.
Until then, subscribe to each member project's channel and refetch the program on the
project-level events you care about (the web app does exactly this).
:::

## Authentication

WebSocket handshakes cannot carry an `Authorization` header, so the credential
must travel in the URL. To keep the long-lived JWT out of access logs, load
balancer logs, and browser history, the handshake uses a **short-lived,
single-use ticket** (RFC 6750 §2.3) rather than the access token itself.

First mint a ticket with an authenticated REST call:

```http
POST /api/v1/ws/ticket/
Authorization: Bearer <access_token>

→ 200 { "ticket": "<opaque>", "expires_in": 30 }
```

The mint requires a JWT access token or the session cookie. A personal access
token is refused with `403`, because a ticket would let a long-lived token open
live sockets.

Then open the socket with the ticket as the `ticket` query parameter:

```text
wss://trueppm.example.com/ws/v1/projects/3f9a…/?ticket=<ticket>
```

The ticket is valid for 30 seconds and is consumed on first use — request a fresh
one before every connection, including each reconnect. It carries authentication
only; the server still enforces project membership and role before accepting.

:::caution[Removed in 0.5: `?token=<access_token>`]
0.5 will remove the old fallback that passed the raw access token as `?token=`,
and the `TRUEPPM_WS_LEGACY_TOKEN_AUTH_ENABLED` setting that re-enabled it. The
server will not read the parameter, so a handshake that carries only `?token=`
will be closed with `4001`. Use the ticket flow above. Releases before 0.5 still
accept the parameter when an operator turns the setting on.
:::

## Close codes

A refused connection is **accepted and then immediately closed** with an
application close code. The order matters: a server that closes *before* accepting
rejects the HTTP upgrade with a `403`, and a browser then reports close code `1006`
with no application code at all — indistinguishable from a network drop. Accepting
first is what lets `CloseEvent.code` carry the reason.

| Code | When | Sent | Reaches a browser? |
|------|------|------|--------------------|
| `4001` | Missing, invalid, expired, or already-consumed ticket; a ticket (or, on the deprecated path, a token) issued before the account's credential cutoff, such as one minted just before a password reset (0.5 and later); or, on the deprecated path, an invalid token | after accept | yes |
| `4003` | Authenticated, but not a member of the project, or a role below Team Member — also sent to a live socket when the user is demoted or removed | after accept | yes |
| `4029` | This user sent more than `TRUEPPM_WS_RATE_LIMIT_FRAMES` frames across their sockets on this project in the window, counted per API worker (default 30 per 10 s). Clients are not expected to send any frame (0.5 and later) | closes the open socket | yes |
| `1009` | A client frame larger than `TRUEPPM_WS_MAX_FRAME_BYTES` (default 8192) (0.5 and later) | closes the open socket | yes |
| `4404` | The path matched no WebSocket route | **before** accept | no — the browser sees `1006` |

From 0.5, a handshake whose `Origin` header is not in `ALLOWED_HOSTS` or
`TRUEPPM_WS_ALLOWED_ORIGINS` is rejected at the upgrade (HTTP `403`, browser close
code `1006`, so a client retries rather than seeing a code). A handshake with no `Origin` header, which is what a non-browser client
sends, is allowed unless `TRUEPPM_WS_REQUIRE_ORIGIN=true`. See
[Rate limits](/administration/configuration/limits/).

`4003` is the same for a project that does not exist and one the caller is not a
member of, so the code does not reveal whether a project exists. `4404` stays a
pre-accept rejection on purpose: no client should dial an unrouted path, so there is
nothing for one to act on.

How a client should react:

- **`4003` is terminal.** Retrying can only be refused again. Stop reconnecting,
  refresh from the REST API instead, and tell the user live updates are not
  available for their role. Better still, do not connect at all when
  `can_subscribe_live` is `false` — on the project (`GET /projects/{id}/`) or on a
  lane of the program schedule (`GET /programs/{id}/schedule/`). Both are computed
  from the same rule the socket enforces.
- **`4001`:** mint a fresh ticket (refreshing the access token first if needed) and
  reconnect once; a second consecutive `4001` means the session has expired and the
  user must re-authenticate.
- Retryable transport drops (network loss, server restart) use the standard
  `1006`/`1001` codes and should be reconnected with backoff.

## Board channel — server → client

Every board/schedule event on `ws/v1/projects/{project_id}/` arrives as a JSON
envelope:

```json
{ "protocol_version": 1, "event_type": "<name>", "payload": { ... }, "seq": 1234 }
```

`event_type` is a `snake_case` name. Clients dispatch on it and typically
invalidate the corresponding cache (the web client maps these to TanStack Query
keys). `protocol_version` is a bare integer identifying the envelope wire
version (currently `1`); it is reserved so a future backward-incompatible
envelope change can be negotiated without breaking clients that ignore it today.
The set is open-ended and grows as features land; current event types include:

- **Tasks**: `task_created`, `task_updated`, `task_deleted`, `task_duration_changed`,
  `task_dates_updated`, `task_restored`, `tasks_reordered`, `tasks_restructured`,
  `tasks_bulk_mutated`. No `task_dates_updated` frame is sent when a CPM pass moves no
  tasks; `cpm_complete` always fires.
- **Dependencies**: `dependency_created`, `dependency_updated`, `dependency_deleted`,
  `dependency_accepted`, `dependency_rejected`, `dependency_bulk_created` (one
  aggregated event per `POST /tasks/bulk/` batch, carrying every applied edge's id
  as `dependency_ids` — not one `dependency_created` per edge, #3770). The
  same batch also emits `dependencies_bulk_created`, the plural name this event
  shipped under in 0.4; it is a deprecated alias that will be removed in 0.6 (#5096), so
  subscribe to `dependency_bulk_created`. From 0.5 the links a batch deletes will be
  announced by one `tasks_restructured`, not one `dependency_deleted` per link. A
  cross-project edge fans `dependency_created`, `dependency_updated` and
  `dependency_deleted` to both endpoint projects, pending proposals included. So does
  a task or project delete (bulk, offline sync and permanent delete included) or restore
  that cascades to such an edge: the project on
  the far side receives the edge event and a schedule recompute.
- **Task relations**: `task_relation_created`, `task_relation_updated`,
  `task_relation_deleted` (informational relates-to / blocks / duplicates links;
  payload carries the relation `id`). A cross-project relation fans to both
  endpoint projects. Inert — no schedule recompute follows.
- **Task links** — a **separate family from Task relations above**, despite the
  similar name: `task_link_created`, `task_link_updated`, `task_link_deleted`
  cover an external Git/Jira/GitHub/GitLab reference attached to a task (payload
  carries the link `id` and `task_id`), not an internal task-to-task
  cross-reference. If you are grepping for "link" events looking for the
  relates-to/blocks/duplicates feature, that is **Task relations** above, not
  this family.
- **Scheduling**: `cpm_complete`, `cpm_error`, `task_run_started`,
  `task_run_progress`, `task_run_completed`, `task_run_failed`, `task_run_cancelled`.
  `cpm_complete`'s payload is `{"project_finish": <ISO date or null>,
  "critical_count": <int>, "status_date": <ISO date or null>}` —
  `critical_count` is how many tasks are on the critical path: every critical task in
  the CPM result, so it is not the same figure as `critical_count` on
  `GET /api/v1/projects/health-summary/`, which counts incomplete leaf tasks only. The
  id list is not on the socket: it was uncapped (thousands of ids per recalc on a mostly-critical network),
  persisted in the replay buffer, and read by no client. It ships in 0.5 as that
  replacement; before it the key was `critical_path`. The id list is still in the
  `schedule.recalculated` webhook payload and, for a program, in the program schedule
  read (`GET /api/v1/programs/{id}/schedule/`); single-project reads carry a per-task
  `is_critical` flag instead. The `task_run_completed` `result_summary` of a new run
  carries `critical_count` only; rows written before 0.5 keep their `critical_path`.
  `status_date` is the CPM data date this run resolved (`Project.status_date`
  if set, otherwise today; ADR-0752 §4), echoed so a consumer knows which
  "today" produced the dates. On the program-scoped pass (ADR-0120 D3,
  escalated when the project's program holds an accepted cross-project edge),
  each member project's `cpm_complete` carries that member's own resolved data
  date (ships in 0.5): the merged run floors each member's tasks at that
  member's own start date and data date, so the value describes what was
  computed for that project. It is `null` only for a member with no schedulable
  work. Both dispatch paths build
  this payload through one shared helper so the key set cannot drift between
  them (#3776). One run adds a fourth key (ships in 0.5): the first recalculation
  that resolves a project's empty `status_date` to today on an established schedule
  (the data-date "arming" run, ADR-0752 §7) withholds the per-task
  `task_dates_updated` delta, and if it moved any task its `cpm_complete` carries
  `"dates_changed": true`. On the program-scoped pass arming applies per member:
  the first program pass after the upgrade arms each unarmed member, so those
  members emit no movement events for it. Treat it as "re-read the task list": it names no task and
  no date, so it carries no movement — the confidentiality goal of ADR-0752 §7 — and
  a re-read goes through REST, which applies the reader's field gating. The key is
  absent on every other run, whose movement arrives as `task_dates_updated`. It is also
  set when the recompute rolled a phase's `status` up from its leaves (ships in 0.5): no
  per-task delta carries status, so re-read the task list to see it.
- **Baselines**: `baseline_created`, `baseline_updated` (rename; ships in 0.5), `baseline_activated`, `baseline_deleted`
- **Risks**: `risk_created`, `risk_updated`, `risk_deleted`, `risks_imported`
- **Labels**: `label_created`, `label_updated`, `label_deleted` (catalog changes;
  payload carries the label `id`). Assigning or removing a label from a task emits
  `task_updated` with `changed_fields: ["labels"]`, not a distinct event.
- **Sprints**: `sprint_created`, `sprint_updated`, `sprint_deleted`,
  `sprint_activated`, `sprint_cancelled`, `sprint_closed`, `sprint_close_failed`,
  `sprint_reranked`, `sprint_retro_updated`, `milestone_rollup_updated`,
  `milestone_forecast_updated`, `poker_session_updated`, `demo_toggled`.
  The `sprint_*` events and `demo_reordered` name the sprint as `id`.
  `sprint_reranked`, `sprint_retro_updated`, `sprint_scope_changed` and
  `demo_reordered` also keep their older `sprint_id` key with the same value; the `id`
  key on those four ships in 0.5.
  `sprint_close_failed` is the negative counterpart of `sprint_closed`: closing a
  sprint is asynchronous (the endpoint returns `202` with a `request_id`), and
  this event fires when that request is abandoned and the sprint will stay open.
  It is emitted **only for a terminal outcome** — a failure the server still
  intends to retry emits nothing, so receiving it always means the close is
  dead. Payload: `{"id": <sprint_id>, "request_id": <uuid>, "failure_reason":
  <cancelled|not_closable|stalled|error>, "attempt_count": <int>, "terminal":
  true}`. It deliberately carries **no error text** — that field is role-gated
  and is read from `GET /api/v1/sprints/{id}/close-request/`, which returns the
  detail the calling identity is entitled to.
- **Retro board**: `retro_item_created`, `retro_item_updated`,
  `retro_item_moved`, `retro_item_deleted`
- **Comments / attachments**: `task_comment_created`, `task_comment_updated`,
  `task_comment_deleted`, `task_comment_ack_changed`,
  `task_comment_reaction_added`, `task_comment_reaction_removed`,
  `task_attachment_created`, `task_attachment_deleted`, `comment_created`
- **Notes log**: `task_note_created`, `task_note_updated`, `task_note_deleted`,
  `task_note_pinned`, `task_note_decision_toggled`
- **Decisions visibility (ADR-0167)**: `decision_policy_changed` — a project Admin
  flipped the team's oversight-visibility consent switch for the project Decisions
  view. Payload is `{"id": <project id>, "oversight_visible": <bool>}`; a client
  re-reads `GET /api/v1/projects/{id}/decisions-policy/` to re-apply the gate for
  the reading identity. This reaches a Member-or-above peer's open
  oversight-visibility control live. It does not reach an *oversight reader*
  (below Member — the only role the switch actually gates): the WebSocket
  connection itself requires at least Member (close code `4003` otherwise, see
  [Close codes](#close-codes)), so that role sees the new posture on their next
  page load rather than live. The same write also emits `decisions_policy_changed`,
  the plural name this event shipped under in 0.4; it is a deprecated alias that is
  removed in 0.6 (#5096), so subscribe to `decision_policy_changed`.
- **Roster / assignments**: `roster_changed`, `assignment_created`,
  `assignment_updated`, `assignment_deleted`. The `assignment_*` payload is
  `{"id", "task_id"}`. From 0.5, when one save changes several assignments of a project,
  a single `assignment_updated` will carry `{"id", "ids", "task_ids"}` instead, with no
  `task_id`; `ids` lists every changed assignment and `id` is the first of them
- **Board config**: `board_config_updated`, `board_view_created`,
  `board_view_updated`, `board_view_deleted`, `project_custom_fields_updated`
- **Guardrails (ADR-0101)**: `guardrail_policy_updated` — a sprint-composition
  guardrail level changed, or an external policy was acknowledged by the team.
  Payload is `{"id": <policy id>}` only — never the levels map — so a client
  re-reads `GET /api/v1/projects/{id}/guardrail-policy/`, which re-applies the
  sovereignty gate for the reading identity
- **Mention groups**: `mention_group_changed` — one event for every mutation of a
  user-defined @mention group (ADR-0212, ADR-0248). The payload is `{"id": <group id>,
  "group_id": <same>, "change": <string>}`, plus `scope: "program"` and `program_id`
  when the group is program-scoped (such a group fans out on every live project
  channel in the program). `change` is a closed enum and part of the stable
  contract: `created`, `updated`, `deleted`, `member_added`, `member_removed`. A new
  value is an additive change announced in the changelog; treat an unrecognized
  value as "refetch the group list". There is no per-verb event family for groups,
  unlike `task_created` / `task_updated` / `task_deleted`.
- **Membership / project**: `member_added`, `member_role_changed`,
  `member_removed`, `project_updated`, `capability_changed` (from 0.5: a workspace
  area was switched; sent on every project channel with `{"changes": [{"key", "enabled"}]}`),
  `project_archived`, `project_unarchived`, `project_transferred`,
  `project_deleted`, `project_hard_deleted`. `project_restored` is emitted but
  **not deliverable**: the
  channel refuses a trashed project, so no client is subscribed when a restore broadcasts
  (#2847)
- **Programs** — ⚠️ **not deliverable** until the program channel ships in 0.8 (#836);
  emitted by the server but no client can subscribe, see the caution above:
  `program_closed`, `program_reopened`, `program_deleted`, `program_split`,
  `program_sponsorship_transferred`
- **Task suggestions**: `suggestion_created`, `suggestion_declined`,
  `suggestion_revoked`. All three carry the suggestion as `id` and the task as
  `task_id`; `suggestion_created` also keeps `suggestion_id` (same value) and adds
  `suggested_user_id` (its `id` key ships in 0.5). Decline/revoke carry only the
  suggestion + task id — never the actor — a silent state reconciliation, not a
  callout
- **API tokens**: `api_token_minted`, `api_token_revoked` (project-scoped
  tokens only — payload is `{"id": "<token uuid>"}`; the name, secret prefix, raw token and
  hash are never sent, so refetch the token list for details; program-scoped and
  personal access tokens broadcast nothing, see
  [API reference](/api/reference/authentication/#personal-access-tokens-apiv1meapi-tokens-adr-0214))
- **Cross-project (ADR-0120)**: `slip_conflict_acknowledged`, `slip_conflicts_updated`
- **Velocity suggestions**: `velocity_suggestion_accepted`, `velocity_suggestion_dismissed`
  — the suggestion settling. An *accept* also emits a normal `task_updated`
  carrying `changed_fields: ["most_likely_duration"]`, because the task's own
  field changed and that field is a Monte Carlo input the CPM delta does not carry
- **Signal privacy (ADR-0104)**: `signal_privacy_changed` (an audience or ceiling
  moved), `signal_ceiling_proposal_changed` (a raise proposal opened, ratified,
  was rejected, expired, was superseded, or withdrawn), `signal_ceiling_vote_cast`
  (a vote that left the proposal open — the running tally). Payloads are ID-only:
  no vote values and no voter identities cross the wire, so a client re-reads
  through REST, which re-applies the privacy gate
- **Working-time calendar**: `project_calendar_changed` — the project's *effective*
  calendar changed. Fired on the affected projects for a Calendar edit, a
  calendar-exception edit, a program/workspace calendar reassignment, or a
  replacement of the project's applied calendars (`PUT /projects/{id}/calendars/`
  — this trigger ships in 0.5); Calendar
  itself is a shared org-level resource with no channel of its own. The payload
  carries `actor`, the display name of whoever made the edit (empty for a system or
  unauthenticated write), and `actor_id`, the same user's id as a string (`null` for a
  system write; ships in 0.5) — a calendar edit can move finish dates on a project whose
  own members did nothing, so the event names who did it
- **Presence**: `presence_join`, `presence_leave`

> **Event-name convention.** WebSocket `event_type` values are **`snake_case`**
> across the board — including presence, which previously used a dot-namespaced
> `presence.join` / `presence.leave` (aligned to snake_case in 0.2, #828).
>
> Webhook event names are deliberately **dot-namespaced** (`task.created`,
> `task.updated`, …) — a different transport with a different audience
> (external integrations expect dotted topic-style names). So the *same* domain
> event is `task_created` over the WebSocket and `task.created` in a webhook
> payload. This is an intentional per-transport distinction, not drift.
>
> The naming pattern new events must follow (`<resource>_<past-tense-verb>`), the
> frozen-contract guarantee, and the steps to register a new event are documented
> in [WebSocket event conventions](/architecture/websocket-events/).

Live delivery is **best-effort**: a frame sent while your socket is down never
reaches it. Do not refetch everything on every reconnect, though. Reconnect with
`?since=<cursor>`, as described below. The server either replays exactly the events
you missed or tells you, with `resync_required`, that it cannot. Refetch only in
that case. Event payloads are intentionally minimal (usually `{ "id": "<uuid>" }`
or a small id set): fetch the resource for its full state.

**Identity keys.** An event whose subject is a row — every `*_created`, `*_updated`
and `*_deleted` event, the sprint-family events above, `member_added`,
`member_role_changed`, `member_removed` (the membership), `mention_group_changed`
(the group) and `task_comment_ack_changed` (the comment) — names that row as
`payload.id`. Key on `id`; a more specific key such as `sprint_id` or
`suggestion_id` may appear beside it with the same value, kept for older consumers.
An actor is named as `actor_id`, never by display label alone. The exceptions have
no single subject row: `board_config_updated` (the project's board configuration),
`dependency_bulk_created` and its deprecated alias `dependencies_bulk_created`
(a batch, named by `dependency_ids`),
`milestone_forecast_updated` (a computed forecast, named by `milestone_id`) and
`roster_changed` (named by `resource_id`; it covers both allocation-row and
resource-level writes). The API test suite enforces this rule over every broadcast
call site, with those four as its only waivers (ships in 0.5).

### Sequence numbers and reconnect replay

The replay contract below (`seq`, `?since=` and `resync_required`) is a supported
part of the WebSocket API, not an internal detail of the web client.

A replayable event also carries a `seq` field; an ephemeral one (`presence_*`,
`task_run_*`) carries `"seq": null`. `seq` is **per project, dense and
commit-ordered**: a project's events are numbered `1, 2, 3, …` with no holes, in
the order they committed. It is not a global counter, and two projects' values are
unrelated.

Dense numbering does not make delivery ordered. Two server workers can commit
events 10 and 11 in that order and still deliver 11 first. A client should
therefore keep the highest `seq` it has applied with nothing missing below it, and
then handle each frame like this:

- **`seq` ≤ that cursor**: drop it. Normally the event was already applied. It can
  also be an event that arrived after you stopped waiting for it (next bullet).
- **`seq` = cursor + 1**: apply it, then apply any held frames that are now
  contiguous.
- **`seq` > cursor + 1**: an earlier event is still in flight or was lost. Hold
  the frame briefly (the web client waits 750 ms). If the missing event arrives,
  apply the run in order. If it does not, apply what you hold in order and move
  on. Do not drop a frame because it arrived early.

The wait is a bound, not a guarantee. An event that arrives later than the wait is
lost. Your cursor has already moved past it, so it falls under the first rule. A
reconnect does not recover it either, because `?since=` starts above the hole. The
web client currently recovers such an event only through a later refetch of the
data it affects. A gap signal that triggers a resync is planned
([#2848](https://gitlab.com/trueppm/trueppm/-/issues/2848)).

To resume after a disconnect, reconnect with `?since=<cursor>`. Omitting `since`, or
sending `0` or a non-numeric value, requests no replay: the socket streams live
events only, so load current state over REST first. The server sends
the events you are owed (`seq > since`, in order, each with `"replayed": true`)
before the live stream resumes. It sends a single `resync_required` frame
instead, carrying `{ "latest_seq": <n> }`, when:

- part of the gap has been purged (the buffer keeps
  `TRUEPPM_BOARD_EVENT_RETENTION_HOURS`, 24 h by default);
- you are more than 1,000 events behind;
- the events you are owed add up to more than 4 MiB of payload; or
- `since` is above the project's current head.

After a `resync_required`, refetch your project-scoped state and set your
cursor to `latest_seq`.

:::note[Ships in 0.5]
Storing a replayed `task_dates_updated` as a truncated signal ships in 0.5. Before it, a replayed frame carried the per-task rows.
:::

A replayed `task_dates_updated` event never carries the per-task date rows the live
frame did. The buffer stores only `{ "truncated": true, "count": <n> }`, the same
shape the live stream sends for a recalculation that moved too many tasks or whose
payload is over the size limit. Treat it
like the live one: refetch the project's tasks instead of splicing dates.

:::caution[Cursors saved before the per-project sequence]
Before #4386, `seq` was the replay buffer's global row id. The upgrade starts each
project's sequence far above every global id: at the project's highest old id plus
2³² (4,294,967,296). An old cursor is therefore never mistaken for a newer one. The
first time you reconnect with any cursor saved before the upgrade, you get one
`resync_required`. Continue from its `latest_seq`. Expect `seq` values above 2³² on
projects that existed before the upgrade. They are well within the exact range of a
JavaScript number. Do not reuse a cursor across projects.
:::

An event's payload may be richer at some emitting sites than others, but **all
sites emitting a given `event_type` share at least one key**, so one handler can
always read every emission of an event it subscribes to. For the task events
(`task_created`, `task_updated`) that key is always `id`. This is enforced by a
conformance test over every literal broadcast call site, plus the workspace-group cascade events (`member_added`, `member_removed`, `member_role_changed`), which are built dynamically and asserted by `test_groups_cascade`, not by convention.

The `task_updated` event carries a richer **field-level delta** (ADR-0152):

```json
{
  "id": "<task uuid>",
  "changed_fields": ["status", "assignee"],
  "version": 42,
  "actor_id": "<user uuid or null>",
  "ts": "2026-06-20T16:00:00Z"
}
```

`changed_fields` lists the names of the fields that changed — **never their
values**, because task fields are role-gated (e.g. `story_points` is nulled below
the velocity audience); a client that needs the new values re-reads the task
through the serializer, which re-applies per-user gating. `version` is the
post-commit `server_version` (clients ignore an event whose version they have
already applied), and `actor_id` lets the originating client suppress its own echo
rather than re-fetching over its optimistic update. The `id` key is retained for
backward compatibility.

`version` is `null` when the write changed a row that belongs to the task but not
the task row itself — an acceptance criterion, a suggested-assignee accept that
found the task already assigned, or a recurrence-rule create or delete that did not
flip the task's `is_recurring` flag. Treat a `null` version as unversioned: skip the
replay check and refetch. `actor_id` is likewise `null` for writes that are not
interactive (a CI acceptance-result ingest) and for writes whose originating client
does not update its own task list, so that client still refetches.

`changed_fields` may be empty, meaning "the task changed in a way the server does not
name — refetch it". It may also contain the pseudo-field `acceptance_criteria`, which
is not a stored task field: it says the task's acceptance criteria (and so its
Definition-of-Ready meter) changed.

Two producers emit a leaner or wider frame than the shape above. Inbound task-sync
frames (Jira and Linear) carry only `id` and `source`. The retro carryover frame
also carries `sprint_id` and `source`. Treat any `task_updated` frame
without `changed_fields` as "refetch the task".

For a task edit, `changed_fields` lists every stored task field the write changed, including fields
the server derives from the submitted ones (for example `status` and `actual_start`
when a past `planned_start` starts a task). A PATCH emits no `task_updated`, triggers
no recalculation, and dispatches no `task.updated` webhook only when no stored field
changes at all, derived fields included. Re-sending a value the task already holds
can still change a derived field, and that write is announced as a change.

### How strong the payload guarantee is

WebSocket frames carry a weaker guarantee than REST responses. No schema describes
their payloads, and neither the server nor the web client validates a frame at
runtime, so parse payloads defensively: ignore keys you do not know and treat a
missing key as "refetch".

:::note[Ships in 0.5]
From 0.5, the project's own build will fail when the bundled web client reads a
payload key that no broadcast site of that event sends, which catches a server-side
rename before release.
:::

That check does not protect an integrator's client. It also does not see a rename at
only one of several sites that emit an event, nested keys such as the fields inside
`task_dates_updated.tasks`, value types, or a key that only some code paths send.

## WebSocket ↔ webhook event taxonomy

The *same* domain event uses two different naming conventions depending on the
transport: WebSocket `event_type` values are **`snake_case`** (`task_created`),
while webhook events are **dot-namespaced** `noun.verb` (`task.created`). This is
an intentional per-transport distinction, not drift — see the convention note
above. The two event sets also do not fully overlap: some WS events have no
webhook counterpart (and vice-versa).

### Board events broadcast over WebSocket

These are emitted via `broadcast_board_event()`. The table below highlights the
events with a webhook equivalent plus a representative selection of the
**WS-only** events. It is **illustrative, not exhaustive** — the complete,
authoritative set of WebSocket event types is frozen in the API test suite
(`packages/api/tests/apps/sync/test_broadcast.py`, `FROZEN_WS_EVENT_TYPES`), which
fails CI if a new `broadcast_board_event()` call introduces an event type without
adding it to that frozen set. Events with no webhook counterpart are marked
**WS-only**.

| WebSocket event (`snake_case`) | Webhook event (`noun.verb`) |
|--------------------------------|-----------------------------|
| `task_created` | `task.created` |
| `task_updated` | `task.updated` |
| `task_deleted` | `task.deleted` |
| `task_duration_changed` | **WS-only** |
| `task_dates_updated` | **WS-only** |
| `task_restored` | `task.restored` (from 0.5) |
| `dependency_created` | `dependency.created` |
| `dependency_deleted` | `dependency.deleted` |
| `dependency_updated` | **WS-only** |
| `dependency_accepted` | **WS-only** |
| `dependency_rejected` | **WS-only** |
| `dependency_bulk_created` | **WS-only** |
| `dependencies_bulk_created` | **WS-only** — deprecated alias of `dependency_bulk_created`, removed in 0.6 (#5096) |
| `task_relation_created` | **WS-only** |
| `task_relation_updated` | **WS-only** |
| `task_relation_deleted` | **WS-only** |
| `task_link_created` | **WS-only** — distinct family from `task_relation_*` above, see the note above |
| `task_link_updated` | **WS-only** |
| `task_link_deleted` | **WS-only** |
| `task_comment_ack_changed` | **WS-only** |
| `task_comment_reaction_added` | **WS-only** |
| `task_comment_reaction_removed` | **WS-only** |
| `project_created` | `project.created` |
| `capability_changed` | `capabilities.changed`. Ships in 0.5. |
| `project_updated` | **WS-only** |
| `project_archived` | **WS-only** |
| `project_unarchived` | **WS-only** |
| `project_restored` | **WS-only** — not deliverable (the channel refuses trashed projects) |
| `project_deleted` | **WS-only** |
| `project_custom_fields_updated` | **WS-only** |
| `guardrail_policy_updated` | **WS-only** |
| `api_token_minted` | **WS-only** |
| `api_token_revoked` | **WS-only** |
| `demo_toggled` | **WS-only** |
| `milestone_forecast_updated` | **WS-only** |
| `sprint_close_failed` | **WS-only** |
| `program_sponsorship_transferred` | **WS-only** — ⚠️ **not deliverable** until 0.8 (#836) |
| `backlog_reranked` | **WS-only** |
| `sprint_reranked` | **WS-only** |
| `baseline_updated` | **WS-only** |
| `baseline_activated` | **WS-only** |
| `baseline_deleted` | **WS-only** |
| `board_view_created` | **WS-only** |
| `board_view_updated` | **WS-only** |
| `board_view_deleted` | **WS-only** |
| `milestone_rollup_updated` | **WS-only** |
| `phases_reordered` | **WS-only** |
| `queue_reordered` | **WS-only** |
| `program_closed` | **WS-only** — ⚠️ **not deliverable** until 0.8 (#836) |
| `program_reopened` | **WS-only** — ⚠️ **not deliverable** until 0.8 (#836) |
| `program_deleted` | **WS-only** — ⚠️ **not deliverable** until 0.8 (#836) |
| `program_split` | **WS-only** — ⚠️ **not deliverable** until 0.8 (#836) |
| `risk_created` | **WS-only** |
| `risk_updated` | **WS-only** |
| `risk_deleted` | **WS-only** |
| `risks_imported` | **WS-only** |
| `sprint_created` | **WS-only** |
| `sprint_updated` | **WS-only** |
| `sprint_deleted` | **WS-only** |
| `sprint_scope_changed` | **WS-only** |
| `sprint_retro_updated` | **WS-only** |
| `retro_item_created` | **WS-only** |
| `retro_item_updated` | **WS-only** |
| `retro_item_moved` | **WS-only** |
| `retro_item_deleted` | **WS-only** |
| `demo_reordered` | **WS-only** |
| `demo_presenter_set` | **WS-only** |
| `review_note_set` | **WS-only** |
| `flagged_for_backlog` | **WS-only** |
| `tasks_bulk_mutated` | **WS-only** |
| `tasks_reordered` | **WS-only** |
| `tasks_restructured` | **WS-only** |
| `team_member_changed` | **WS-only** |
| `suggestion_created` | **WS-only** |
| `suggestion_declined` | **WS-only** |
| `suggestion_revoked` | **WS-only** |
| `slip_conflict_acknowledged` | **WS-only** |
| `slip_conflicts_updated` | **WS-only** |
| `velocity_suggestion_accepted` | **WS-only** |
| `velocity_suggestion_dismissed` | **WS-only** |
| `signal_privacy_changed` | **WS-only** |
| `signal_ceiling_proposal_changed` | **WS-only** |
| `signal_ceiling_vote_cast` | **WS-only** |
| `project_calendar_changed` | **WS-only** |
| `decision_policy_changed` | **WS-only** |
| `decisions_policy_changed` | **WS-only** — deprecated alias of `decision_policy_changed`, removed in 0.6 (#5096) |

### WS-only events on other channels

Presence and scheduling-progress events are broadcast over channels other than
the board channel and have no webhook counterpart:

| WebSocket event | Channel / purpose |
|-----------------|-------------------|
| `presence_join` | Presence (a user connected) — **WS-only** |
| `presence_leave` | Presence (a user disconnected) — **WS-only** |
| `cpm_complete` | Scheduling progress (CPM run finished) — **WS-only**¹ |
| `cpm_error` | Scheduling progress (CPM run failed) — **WS-only**¹ |

¹ The `cpm_*` scheduling-progress events relate **approximately** to the webhook
`schedule.recalculated` event — both signal that a schedule recalculation
occurred — but they are not a one-to-one mapping (the webhook fires once per
recalculation; the WS events stream the lifecycle of a run). Treat the
correspondence as loose.

### Webhook-only events

These webhook events have **no** WebSocket broadcast — they are delivered only to
configured webhook endpoints:

| Webhook event | Notes |
|---------------|-------|
| `schedule.recalculated` | Loosely relates to the `cpm_*` WS events (see above). |
| `schedule.finish_changed` | No WS broadcast. The project's headline forecast switched kind (ADR-1485). Ships in 0.5. |
| `task.assigned` | No WS broadcast. |
| `task.assignee_changed` | No WS broadcast. |
| `task.mentioned` | No WS broadcast. |
| `task.due_date_changed` | No WS broadcast. |
| `sprint.activated` | No WS broadcast. First-party agile domain event (ADR-0147). |
| `sprint.closed` | No WS broadcast. Completion snapshot (velocity) is privacy-gated in its payload per ADR-0104. |
| `sprint.scope_changed` | Same fact as the WS `sprint_scope_changed` event (one vocabulary, #4406). Fires when a mid-sprint injection is accepted (ADR-0102). From 0.5 it will fire on every decision, a reject included, and when the system closes a pending slip (ADR-1485 D6). |
| `sprint.scope_change_requested` | No WS broadcast. A scope change is awaiting a decision (ADR-1485 D6). Ships in 0.5. |
| `sprint.commitment_at_risk` | No WS broadcast. Committed tasks are forecast past the sprint end after a recalculation (ADR-1485 D6). Ships in 0.5. |
| `schedule.change_undone` | No WS broadcast. An act on the plan was undone: an outline change, a paste, a bulk edit, a cascade classification, a template or a CSV import (ADR-1485 D6). Ships in 0.5. |
| `changeset.opened` | No WS broadcast under this name (a counts-only `changeset_updated` WS event exists). Ships in 0.5. |
| `changeset.entry_added` | No WS broadcast under this name (a counts-only `changeset_updated` WS event exists). Each later changeset entry (ADR-1477). Ships in 0.5. |
| `changeset.entry_reasoned` | No WS broadcast under this name (a counts-only `changeset_updated` WS event exists). An entry was given its reason (ADR-1477). Ships in 0.5. |
| `baseline.kept` | No WS broadcast under this name. Keep v1 exit (ADR-1477). Ships in 0.5. |
| `risk.opened` | No WS broadcast under this name (a generic `risk_created` WS event exists). First-party domain event (ADR-0206). |
| `risk.escalated` | No WS broadcast under this name. Fires when computed severity (probability × impact) increases (ADR-0206). |
| `risk.closed` | No WS broadcast under this name. Fires on the transition into CLOSED (ADR-0206). |
| `baseline.captured` | No WS broadcast under this name (a generic `baseline_created` WS event exists). First-party domain event (ADR-0206). |
| `comment.created` | No WS broadcast under this name (a generic `task_comment_created` WS event exists). Carries no comment body (ADR-0206). |
| `time_entry.logged` | No WS broadcast. Ids only (ADR-1687). Ships in 0.5. |
| `resource.assigned` | No WS broadcast under this name (an `assignment_created` WS event exists). Ships in 0.5. |
| `resource.unassigned` | No WS broadcast under this name (an `assignment_deleted` WS event exists). Ships in 0.5. |
| `decision.recorded` | No WS broadcast under this name. A note entered the Decisions log (ADR-1687). Ships in 0.5. |
| `backlog_item.status_changed` | No WS broadcast. Program webhooks only (ADR-1687). Ships in 0.5. |

The OSS webhook event set is capped at 19 events: `task.created`,
`task.updated`, `task.deleted`, `dependency.created`, `dependency.deleted`,
`schedule.recalculated`, `project.created`, `task.assigned`,
`task.assignee_changed`, `task.mentioned`, `task.due_date_changed`,
`sprint.activated`, `sprint.closed`, `sprint.scope_changed`, `risk.opened`,
`risk.escalated`, `risk.closed`, `baseline.captured`, and `comment.created`. The
agile trio (`sprint.*`) was added in ADR-0147, raising the cap from 11 to 14; the
risk/baseline/comment domain events were added in ADR-0206, raising it from 14 to
19. In 0.5, ADR-1485 will add `schedule.finish_changed`, `schedule.change_undone`,
`sprint.scope_change_requested` and `sprint.commitment_at_risk`, and ADR-1477
`changeset.opened`, `changeset.entry_added`, `changeset.entry_reasoned` and
`baseline.kept`, raising it to 27.
ADR-1687 will add `time_entry.logged`, `resource.assigned`, `resource.unassigned`,
`decision.recorded` and `backlog_item.status_changed` in 0.5, raising it to 32.
ADR-1719 will add `task.restored` and ADR-1460 `capabilities.changed` in 0.5, raising
it to 34. Adding a 35th event requires its own ADR — the cap is the gate against per-customer
event proliferation.
