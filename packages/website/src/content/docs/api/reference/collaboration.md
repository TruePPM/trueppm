---
title: "Webhooks, sync and sharing API"
description: "Webhooks, offline sync, integrations, notification preferences, mention groups, assets, public share links, agent actions and user search."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The `sync_id_collision` response code described under offline sync ships in 0.5. In 0.4 that `409` carries only `detail`.
Polling that starts on for a new external connection also ships in 0.5. In 0.4 it starts off.
:::

## Webhooks

Webhooks are scoped to a project or a program, and from 0.5 also to a person:

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/projects/{id}/webhooks/` | List (also `/programs/{id}/webhooks/`) |
| POST | `/api/v1/projects/{id}/webhooks/` | Create |
| GET | `/api/v1/projects/{id}/webhooks/{wid}/` | Retrieve |
| PUT / PATCH | `/api/v1/projects/{id}/webhooks/{wid}/` | Update |
| DELETE | `/api/v1/projects/{id}/webhooks/{wid}/` | Delete |
| POST | `/api/v1/projects/{id}/webhooks/{wid}/test/` | Send a test ping (Project Manager+) |
| GET | `/api/v1/projects/{id}/webhooks/{wid}/deliveries/` | Delivery history, cursor-paginated (**Admin**, session or full-access token; a `webhooks:manage`-only token is refused, so it can replay a dead letter by id but cannot list them) |
| POST | `/api/v1/projects/{id}/webhooks/{wid}/deliveries/{delivery_id}/replay/` | Replay a `failed` delivery (**Admin**, session or `webhooks:manage` token; ships in 0.5) |
| POST | `/api/v1/programs/{id}/webhooks/{wid}/deliveries/{delivery_id}/replay/` | The same, for a program webhook; registrant only (ships in 0.5) |
| GET | `/api/v1/me/webhooks/` | List your own [personal webhooks](/features/webhooks/#personal-webhooks) (signed-in session only, like the rest of these; ships in 0.5) |
| POST | `/api/v1/me/webhooks/` | Create one, five at most (ships in 0.5) |
| GET | `/api/v1/me/webhooks/{wid}/` | Retrieve one (ships in 0.5) |
| PUT / PATCH | `/api/v1/me/webhooks/{wid}/` | Update one (ships in 0.5) |
| DELETE | `/api/v1/me/webhooks/{wid}/` | Delete one (ships in 0.5) |
| POST | `/api/v1/me/webhooks/{wid}/test/` | Send a test ping (ships in 0.5) |
| GET | `/api/v1/me/webhooks/{wid}/deliveries/` | Delivery history (ships in 0.5) |
| POST | `/api/v1/me/webhooks/{wid}/deliveries/{delivery_id}/replay/` | Replay a `failed` delivery (ships in 0.5) |

On a **closed program**, creating or updating a program webhook returns `403`.
Deleting one still works: the program's projects keep accepting writes, so its
webhooks keep delivering, and deleting is how you stop that without reopening the
program. The delivery history also stays available. From 0.5 a test ping on a closed
program's webhook will return `403` (0.4 still sends it), and you will be able to
replay a dead letter on a closed program's webhook and on an archived project's
(the webhook may keep failing after close, and those failures stay recoverable).

TruePPM emits **19 event types** across tasks, dependencies, schedule, projects,
sprints, risks, baselines, and comments (0.5 will add seventeen more, for 36: `task.restored`, `schedule.finish_changed`, `schedule.change_undone`, `sprint.scope_change_requested`, `sprint.commitment_at_risk`, `changeset.opened`, `changeset.entry_added`, `changeset.entry_reasoned`, `baseline.kept`, `time_entry.logged`, `resource.assigned`, `resource.unassigned`, `decision.recorded`, `backlog_item.status_changed`, `capabilities.changed`, `time_entry.changed` and `timesheet.status_changed`). The full catalog — every event name, what
triggers it, the payload shape, HMAC signature verification, request headers,
delivery ordering and gap detection, and the retry schedule — is documented in
[Webhooks](/features/webhooks/). Start there before subscribing:

- [Event types](/features/webhooks/#event-types) — the 19-event catalog
- [Payload shape](/features/webhooks/#payload-shape) — and the field lists for the
  0.5 changeset, `baseline.kept`, Take v2 `baseline.captured`, `schedule.change_undone`
  and sprint scope payloads, under [Event types](/features/webhooks/#event-types)
- [Signature verification](/features/webhooks/#signature-verification)
- [Delivery ordering and gap detection](/features/webhooks/#delivery-ordering-and-gap-detection)
- [Delivery retries](/features/webhooks/#delivery-retries) — and which statuses are
  *not* retried
- [Automatic deactivation](/features/webhooks/#automatic-deactivation) — the
  consecutive-failure guard and the delivery-health fields it exposes

The signing `secret` (used to HMAC-sign delivered payloads) is **write-only** and
follows a one-time-secret model:

- It is **never** returned on `GET`, list, or update responses.
- It is echoed back **exactly once**, in the `201 Created` response body, so the
  caller can record it. Refetching the webhook afterward never exposes it again —
  if the secret is lost it must be rotated by supplying a new one.
- If omitted or left blank on create, a cryptographically strong secret is
  **auto-generated** (`token_urlsafe(32)`, ~43 URL-safe characters) and returned
  in that one-time create response.
- A supplied secret must be at least **32 characters**. A whitespace-only value
  is rejected; blank is treated as "auto-generate". Validation failures return
  `400`.
- Reads expose only `secret_set` — a boolean saying whether a secret is stored.
- It is **encrypted at rest**, so there is no path (API, database dump, or admin) to
  the plaintext after that one-time create response.
- Webhook create is **exempt from `Idempotency-Key`** for exactly this reason: the
  response carries a value that must not be persisted for replay. See
  [Idempotency](/api/idempotency/).

## Sync

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/projects/{id}/sync/` | Pull delta changes |
| POST | `/api/v1/projects/{id}/sync/` | Push a batch of offline changes |

See [Offline Sync](/features/offline-sync/).

The pull response's `changes` object is keyed by collection name. Each collection holds
a bucket `{created: [row, ...], updated: [row, ...], deleted: [id, ...]}`: `created` and
`updated` carry full rows and `deleted` carries ids only (tombstones). The schema
declares only that envelope, on purpose: the collection names and each row's columns
follow the synced model set and grow with it, so integrators should treat unknown
collections and unknown row keys as additive.

The push endpoint accepts a batch of `created` / `updated` / `deleted` task rows
with a client-generated `client_batch_id` for idempotent replay. Two boundary
rules:

- **Idempotency replay is scoped per actor.** A repeated batch with the same
  `client_batch_id` from the **same** authenticated user replays the original
  stored response. A **different** user who reuses the same `client_batch_id`
  gets a **fresh** batch — never the original actor's response — because the
  stored response carries that actor's task ids, server versions, and sync
  watermark. Replay never crosses the project *or* the user boundary.
- **Cross-project id collisions return `409`.** A `created` row whose
  client-generated `id` collides with a task that lives in **another** project
  returns `409 Conflict` with a `detail` message telling the client to
  regenerate the id and re-upload — the server will not silently mutate a task
  in a project the caller's URL scope does not own. From 0.5 the body will also
  carry `code: "sync_id_collision"`; in 0.4 it has no `code` key, so branch on
  the `409` status there.

## Integrations

| Method | Path | Description |
|--------|------|-------------|
| GET / POST / DELETE | `/api/v1/me/credentials/{provider}/` | Connect, read, or revoke your own credential for an external provider (ADR-0049) |
| GET / PUT / PATCH / DELETE | `/api/v1/me/connections/{source}/` | Your personal, read-only external task-source connection (ADR-0097 §3 — the OSS carve-out: user-scoped and one-way). `PATCH` takes `poll_enabled` alone. The response's `config` object holds the source's own settings (for Jira: `deployment`, `account_email`, `jql`, `project_keys`); the same keys at the top level are deprecated (see [Current deprecations](/api/stability/#external-connection-settings-move-under-config-4292)). Session/JWT only — a personal access token gets 403 |
| POST | `/api/v1/me/connections/{source}/sync/` | Trigger a manual pull of your connection; returns `202 {"queued": true}` |
| GET | `/api/v1/me/external-items/` | Your cached external work items, for the My Work external section |
| GET / PUT | `/api/v1/integrations/projects/{project_id}/git-automation/` | A project's Git-event board-automation config (Project Manager+, ADR-0158) |
| POST | `/api/v1/integrations/projects/{project_id}/git-automation/rotate-secret/` | Rotate the webhook signing secret |
| POST | `/api/v1/integrations/projects/{project_id}/git-webhook/` | Inbound Git-event receiver (unauthenticated by session; verified by the rotatable secret). Every refusal before signature verification — no automation, disabled, no secret, unknown provider, an undecryptable secret, bad signature — returns the **same** `404`, so the endpoint cannot be used to discover which projects have automation configured; bodies over 1 MB get a `413` |

**Connections and credentials are two resources.** A credential
(`/me/credentials/{provider}/`) is a token you store so TruePPM can link tasks to an
external system on your behalf, such as Git commit links. A connection
(`/me/connections/{source}/`) is a read-only pull of your own assigned items into My
Work. From 0.5 a Jira connection will also be able to read your own worklogs. The path names differ (`provider` and `source`) because they key two registries,
and so do the upsert verbs (`POST` and `PUT`). Connecting a Jira source creates no
credential, and a credential does not create a connection.

`PUT /api/v1/me/connections/{source}/` takes `jql` and `project_keys`, which
compose rather than compete: `project_keys` is applied as an additional
`AND project IN (...)` on top of `jql` (or on top of the default
"assigned to me and not done" when `jql` is blank), so it can only narrow the
pull. Each key must be a Jira project key — a letter followed by letters, digits
or underscores — and is stored upper-cased and de-duplicated; anything else is a
`400` on the field. `jql` must have balanced parentheses and quotes for the same
reason (the narrowing wraps it), and an unbalanced value is likewise a `400`.

`GET /api/v1/me/connections/{source}/` returns a `last_sync` object describing
the **outcome** of the last pull: `{at, ok, reason, fetched, stored,
total_available, truncated}`. `fetched` is what the provider returned on this
pull; `stored` is what survived the cache cap and de-duplication, and is
therefore the "first N" a user is shown. `total_available` is the provider's own
count of everything matching your filter, or `null` when it did not report one —
`null` means *unknown*, never zero, so do not render it as a denominator.
From 0.5 it will be `null` for a cut Jira Cloud pull, because Jira Cloud's search no
longer reports a total. `truncated` means the source had more than this pull carried (a
pull carries at most 100 items for Jira, and the cache is capped at 500 rows per source),
so the
items you see are the first `stored` of your assigned work. On a failure `reason`
is a token from a fixed set — `auth_failed`, `invalid_filter`, `unreachable`,
`rate_limited`, `credential_unreadable` — deliberately never a formatted message,
so nothing from the request URL or the provider's response can reach it; an
unrecognized value is served as `""`.

`last_sync` is `null` in two cases: before the connection's first pull completes,
and after any successful `PUT /api/v1/me/connections/{source}/`. The `PUT`
rebuilds the stored config from its payload and deliberately discards the
previous outcome — that outcome described a pull made with the old token and
filter, so carrying it onto a re-connect would report a count, or a truncation,
that no longer applies. `PUT` returns the same summary object as `GET`.

The same `last_sync` object rides on each `external_sources` row of
`GET /api/v1/me/work/`.

`PATCH /api/v1/me/connections/{source}/` takes `poll_enabled`, and turns the
background poll (ADR-0097 §4) on or off for your connection. From 0.5 it will also take
`read_time`, and a body needs at least one of the two; the one you leave out keeps its
value. `read_time` (default `false`, `jira` only, `400` for another source) turns on
reading your own Jira worklogs into your timesheet. Turning it on queues a pull. Turning it
off deletes the time read so far, except in submitted and approved weeks. `PUT` ignores
`read_time` and keeps the stored value. The summary will return `read_time` and
`time_status`, which says how the last read ended: `ok`, `partial`, `rate_limited`,
`auth_failed`, `unavailable` or `tracking_off`. Expect values that are not in this list. It
is `null` while `read_time` is off and before the first read. `PATCH` is a separate verb from `PUT` because `PUT` requires `secret`,
which is write-only and can never be read back — reusing it would make
re-entering your API token the price of changing one boolean. Anything else in
the body is ignored, so this endpoint cannot rewrite a host, a token, or a
filter. It returns the same summary object as `GET`, and `404`s when you have no
connection to that source; a connection belonging to another user is a `404` for
the same reason every other action here is scoped — the `(user, source)` filter
is the only lookup.

`poll_enabled` also appears on the summary and is accepted by `PUT`. On `PUT` it
is the one config key that is **preserved when omitted** on a connection you already
have: the rest of the stored config is rebuilt from the payload, but silently switching a connection's polling
off on every token rotation would be a change the caller never asked for. From 0.5, a
`PUT` that creates a **new** connection and omits `poll_enabled` will turn polling on;
in 0.4 it starts off. Send `poll_enabled: false` explicitly to turn it off. A connection whose `status` is
`auth_failed` or `invalid_filter` is skipped by the poll regardless of the flag —
those states need a re-connect, and polling them would spend a request per tick to
fail the same way.

The org-wide, admin-configured, bidirectional Integration Hub is Enterprise;
everything in this table is the OSS carve-out — a personal, one-way credential
or connection, or a single project's own Git automation. See
[Webhooks](/features/webhooks/) for the outbound event side.

## Notification preferences

The per-user notification matrix is one row per `(event_type, channel)` pair.
The first `GET` lazily backfills the default matrix for a user who has none.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/me/notification-preferences/` | Your full matrix (paginated) |
| PATCH | `/api/v1/me/notification-preferences/{id}/` | Toggle one row — only `enabled` is writable |
| POST | `/api/v1/me/notification-preferences/apply-preset/` | Apply a preset across the whole matrix |

Project-scoped routing is a separate, per-(project, user) document:

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/projects/{id}/notification-preferences/` | Any project member | Your routing for this project. Lazily created on first read. |
| PATCH | `/api/v1/projects/{id}/notification-preferences/` | Any project member | Partial update; the matrix is merged, not replaced. |

Each member reads and writes only their own row — there is no admin surface for
editing another member's routing, and the row is resolved from the authenticated
user rather than from a path segment.

Alongside the stored window (`quiet_hours_enabled`, `quiet_hours_from`,
`quiet_hours_until`), the response carries the zone that window is actually read in.
Both fields are read-only; `PATCH`ing them is ignored.

| Field | Type | Description |
|---|---|---|
| `quiet_hours_timezone` | string (IANA) | The zone `quiet_hours_from` / `quiet_hours_until` are interpreted in, e.g. `"Asia/Tokyo"`. |
| `quiet_hours_timezone_source` | enum | Which tier of the chain supplied it: `project`, `workspace`, `server`, or `fallback`. |

The chain is the project's own `timezone`, then the workspace `timezone`, then the
server's `TIME_ZONE`, then UTC; an unparseable value at any tier falls through to the
next. In normal operation only `project` and `workspace` occur — `server` means no
workspace row exists yet, and `fallback` means no tier was usable at all. These two
fields shipped in 0.4; see [Project notifications](/features/settings/project-notifications/#which-timezone-the-window-is-read-in).

Both methods return the same document, published as the
`ProjectNotificationPreferenceDocument` schema — the stored row plus two fields the
view adds:

| Field | Type | Description |
|---|---|---|
| `event_delivery` | object of `event_type` → boolean | Whether a delivery path is wired for that matrix row. `false` means the row is stored and honored but nothing dispatches it yet, so render it as such rather than implying a delivery that never happens. |
| `channel_delivery` | object of `channel` → boolean | Whether TruePPM delivers on that matrix column at all. `false` means the column is rendered and the preference stored, but nothing delivers on it yet and no setting anywhere turns it on — so label it rather than imply a delivery that never happens. |

Both fields shipped in 0.4. They are independent axes: a cell delivers only when its
event is dispatched **and** its channel delivers. Both are server-global — they
report server wiring, not anything about the user or project whose document carries
them — and both are read-only. Read them rather than hard-coding either list: a
client-side copy drifts the moment a delivery path lands.

From 0.5, `event_delivery.task_assigned` will be `true`. That row will only suppress: an
assignment notice will be delivered on a channel when both the account-wide
`task.assigned` preference and this matrix cell allow it and `paused` is `false`.
`quiet_hours_*` will not apply to it; the window applies to mention email. A stored
`task_assigned` row that predates 0.5 and is off on every channel will read as on for
`in_app` and `email`, on both methods. A pre-0.5 row with `in_app` off and another channel on
will read with `in_app` on and the other channels as stored, because an assignment notice
without an inbox row sends no email either. An `in_app` cell that is off, in this matrix or
in the account-wide preference, therefore stops the `email` channel too.

From 0.5, `risk_created`, `sprint_start` and `sprint_end` will be `true` as well, under the
same suppress-only rule and with no quiet hours. `risk_created` pairs with the account-wide
`risk.opened` and `risk.escalated` events, `sprint_start` with `sprint.activated`, and
`sprint_end` with `sprint.closed`. All three rows default to off on every channel, so a
member receives nothing until they turn one on. A pre-0.5 row that still holds exactly the
values a 0.2 or 0.3 release seeded will read as off.

From 0.5, `task_overdue`, `status_change`, `budget_alert` and `milestone_reached` will be
`true` too, on the same rules (default off, old seed read as off). They pair with the
account-wide `task.overdue`, `task.status_changed`, `budget.exceeded` and
`milestone.reached` events. `status_change` and `milestone_reached` write at most one
notice per member, project and hour. `budget_alert` reaches Project Managers and Project
Admins only.

`apply-preset` takes a preset name, not a preference row:

```json
{ "preset": "signal_only" }
```

`signal_only` turns in-app on for a task being blocked, a due date moving and, from
0.5, @mentions (plus the notices that cannot be muted, and `risk.*` and `sprint.activated` /
`sprint.closed`, `task.overdue`, `task.status_changed`, `budget.exceeded` and
`milestone.reached`, which send nothing until a project row asks for them), and turns every other pair off — the escape from a
noisy default without auditing the grid cell by cell. `everything` restores the
shipped defaults. Any other value returns `400`.

The response is the **full rewritten matrix as a bare JSON array**, not the
paginated `{count, results}` envelope the list route returns and not a single
preference object — apply the array to your local state directly rather than
refetching.

Do Not Disturb and the digest schedule use `GET /api/v1/me/notification-settings/` and `PATCH /api/v1/me/notification-settings/`; see [Do Not Disturb](/features/notifications/#do-not-disturb).

## Mention groups

A user-defined `@mention` group is a named alias for a curated set of people, so
a comment can address `@design-review` instead of five usernames. Groups are
scoped to a **project** or to a **program**; the two surfaces are mirrors of each
other and take identical payloads.

| Method | Path | Description |
|--------|------|-------------|
| GET / POST | `/api/v1/projects/{project_pk}/mention-groups/` | List / create a project group |
| GET / PATCH / DELETE | `/api/v1/projects/{project_pk}/mention-groups/{id}/` | Retrieve, rename, or soft-delete one |
| POST | `/api/v1/projects/{project_pk}/mention-groups/{id}/add-member/` | Add one member to the roster |
| POST | `/api/v1/projects/{project_pk}/mention-groups/{id}/remove-member/` | Remove one member from the roster |
| POST | `/api/v1/projects/{project_pk}/mention-groups/{id}/mute/` | Mute the group **for yourself** |
| POST | `/api/v1/projects/{project_pk}/mention-groups/{id}/unmute/` | Unmute it for yourself |
| GET / POST | `/api/v1/programs/{program_pk}/mention-groups/` | The program-scoped mirror of the whole table above |

**`add-member` and `remove-member` take a body**, and it is required:

```json
{ "user": 42 }
```

`user` is the integer id of an active project (or program) member; a stringified integer such as `"42"` is also accepted.

The response to all four actions is the group's read shape — `id`, `name`,
`members` (id + username only — no email, so a program Viewer reading a
program group's roster never sees a member's address from a project they
cannot otherwise see), `member_count`, and `muted_by_me`, the per-user
override reflecting whether *the calling user* has muted it. Omitting `user`
returns `400 {"user": "This field is required."}`; naming an unknown id, an
inactive account, or someone who is not a member of the project (or, for a
program group, of any project in the program) all return the **same** `400`
body — the refusal does not reveal which of the three happened, so it cannot
be used to probe whether a given user id exists.

**`mute` and `unmute` take no body.** They act on the caller's own subscription
only — there is no way to mute a group on someone else's behalf.

Roles differ per action. On a project group: Project Manager+ creates, renames, and
deletes; Resource Manager+ curates the roster; **any** member mutes or unmutes.
On a program group the lifecycle actions are Program Admin-only and roster curation is
Program Manager+. A group in an archived project or a closed program is read-only.

## Assets (unified file/link feed)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/assets/?mine=&program=&kind=&label=&provider=&search=&cursor=&page_size=` | Workspace-wide feed across every project the caller can read |
| GET | `/api/v1/projects/{id}/assets/?kind=&label=&provider=&search=&cursor=&page_size=` | One project's feed (Viewer+; readable even on an archived project) |
| GET | `/api/v1/programs/{id}/assets/?kind=&label=&provider=&search=&cursor=&page_size=` | A program's feed, aggregated across its member projects |

Read-only, cursor-paginated aggregation of every task's file attachments and
external links (ADR-0215/ADR-0428). The workspace tier never surfaces an asset
from a project the caller cannot already open — it grants no new reach, which
is what keeps it OSS rather than a portfolio-governance surface. `?mine=true`
hard-scopes to the caller's own assigned tasks; there is no `?user=` escape
hatch. See [Assets](/features/assets/).

## Project status updates

These endpoints ship in 0.5. See [Project status updates](/features/status-updates/).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/projects/{id}/status-updates/` | The history, newest first, page-number paginated (project members) |
| POST | `/api/v1/projects/{id}/status-updates/` | Post `{rag, narrative}`; the server freezes the snapshot (Project Manager+, signed in; API tokens are refused) |
| GET | `/api/v1/projects/{id}/status-updates/{update_id}/` | One update with its frozen `snapshot` and `live_diff` (project members) |
| GET | `/api/v1/projects/{id}/status-updates/{update_id}/pdf/` | One-page PDF of the frozen snapshot; `?size=letter` (default) or `a4`; `?phases=true` adds the frozen phases (default `false`). `400` for another value of either, `409` when the row no longer matches its seal (project members) |
| GET | `/api/v1/projects/{id}/summary/pdf/` | One-page project summary: the latest update's PDF, or the same page drawn from the live plan when none is posted. `?size=letter` (default) or `a4`; same `400` and `409` as above (project members) |

There is no `PUT`, `PATCH` or `DELETE`: a posted update is immutable, and a
correction is a new post. A status-update share link is minted on
`/share-links/` with `content_kind: "status_update"` and the `status_update` id;
its public endpoint returns the same `404` for every unavailable link, revoked
and expired included. `show_phases` (default `false`) adds the update's frozen phases:
the public payload's `phases` is null without it, and otherwise
`{state, truncated, items}`, where `state` is `captured` or `not_captured` (see
[What the snapshot holds](/features/status-updates/#what-the-snapshot-holds)). Its `cost` is null unless the link was made while the project's
`show_cost_on_share_links` was on and enough people shared the labor cost; the link list
reports that as `show_cost`. `cost.p80_cost` can be null by itself. See
[Show cost on share links](/features/cost-model/#show-cost-on-share-links).

## Public share links

| Method | Path | Description |
|--------|------|-------------|
| GET / POST | `/api/v1/projects/{id}/share-links/` | List / mint a public link (Project Manager+) |
| POST | `/api/v1/projects/{id}/share-links/{link_id}/revoke/` | Revoke a link (Project Manager+, idempotent) |
| GET | `/api/v1/share/board/{token}/` | Public, unauthenticated board snapshot |
| GET | `/api/v1/share/schedule/{token}/` | Public, unauthenticated schedule/Gantt snapshot |
| GET | `/api/v1/share/status-update/{token}/` | Public, unauthenticated snapshot of one posted status update (ships in 0.5) |

The board and schedule endpoints return `410` for a revoked link and a uniform
`404` for an unknown token or a disabled instance-wide sharing kill switch (so a
caller cannot distinguish "never existed" from "feature disabled"). The
status-update endpoint returns the same `404` for every unavailable link: unknown,
revoked, expired, for a project in Trash, blocked by the sharing policy, minted by
a deactivated account, or the kill switch. All three support
`ETag`/`If-None-Match` (`304` on an unchanged snapshot). See
[Board sharing](/features/board-sharing/).

## Agent actions

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/agent-actions/` | List the append-only, hash-chained log of MCP/agent decisions. An unknown `?verdict=` value returns `400` naming the valid values; an empty value is ignored |
| GET | `/api/v1/agent-actions/{id}/` | Retrieve one action record |

Read-only team-visible audit trail (ADR-0112). See
[Agent oversight](/features/agent-oversight/).

## Agents (control plane)

Ships in 0.5.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/agents/` | Agents you can see, with the scope vocabulary (`agents`, `truncated`, `areas` with each area's `key`, `label` and `covers`, `grantable_levels`) and `can_verify_log` (true for a workspace Admin); at most 200 agents, `truncated` is true when more exist; `?program=` narrows to agents that acted in one program |
| GET | `/api/v1/agents/{id}/` | One agent with its 20 most recent actions, redacted by project membership |
| POST | `/api/v1/agents/{id}/pause/` | Pause the agent: every call it makes is refused (`agent_paused`) until resumed |
| POST | `/api/v1/agents/{id}/resume/` | Resume a paused agent |
| PATCH | `/api/v1/agents/{id}/scope/` | Set `read` / `propose` (Dry run) per area; `write` is refused (400 `write_not_grantable`), and raising an area above what the person the agent acts for can do now is refused (400 `above_principal`); lowering any area, or keeping a stored level, is always accepted |
| POST | `/api/v1/agents/{id}/revoke/` | Revoke the agent's token, effective on its next call |
| GET | `/api/v1/agents/audit-verify/` | Workspace Admins only (403 otherwise). The `audit_verify` result for the whole chain: `ok`, `record_count`, `checked_at`; reused for up to ten minutes. A cache miss is computed once; a concurrent request waits for it and answers 503 with `Retry-After` if it does not finish in time |

An agent is a personal token carrying `mcp:read` and not the full scope. You see your
own agents, agents that acted in a project you belong to, and every agent if you are
a workspace Admin. Only the person an agent acts for, or a
workspace Admin, can pause, resume, edit or revoke it. Every route refuses API
tokens, so these calls need a signed-in session. The pause, resume, scope and
revoke bodies accept an optional `reason`, which is recorded in the hash chain.
See [Agent oversight](/features/agent-oversight/#workspace-agents-page).

## User search

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/users/search/` | Typeahead over workspace users, for the member-invite / mention-group pickers |

`GET /api/v1/me/search/` is the omni-search behind the global search box; its parameters and response are in the [interactive schema](/api/reference/#interactive-schema).

Throttled at `user_search` (60/min per user — see
[Rate limiting](/api/reference/#rate-limiting)) to bound bulk scraping of the user directory.
