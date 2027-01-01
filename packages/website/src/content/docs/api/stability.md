---
title: API Stability & Deprecation Policy
description: What the v1 REST API guarantees across releases, how changes are classified, and how deprecations are announced and retired.
---

This page states what integrators can rely on when building against the TruePPM
REST API, how the API changes between releases, and how deprecations are
announced and retired. It applies to the versioned REST surface under
`/api/v1/` and the WebSocket channels documented alongside it.

:::note[Pre-1.0 status]
TruePPM is pre-GA. This policy is published now — ahead of the full v1 freeze —
so that integrators building against the read-only MCP surface and the coming
write surface have a stable contract to plan against. The **full v1 API freeze
will land in 0.9** as part of GA hardening (see the
[roadmap](/overview/roadmap/)). Until then the guarantees below describe the
policy we hold ourselves to; the freeze is what makes them permanent.
:::

## What the v1 surface covers

The **stable, integrator-facing surface** is:

- Every path under `/api/v1/` documented in the [API reference](/api/reference/)
  and present in the published [OpenAPI schema](/api/reference/#interactive-schema).
- The request and response **field names, types, and semantics** described in
  that schema.
- HTTP [status codes](/api/reference/#status-codes) and error-body shape,
  including every machine-readable `code` enumerated in
  [Errors and status codes](/api/errors/).
- Authentication flows (JWT, project-scoped API tokens) and the
  [rate-limiting contract](/api/reference/#rate-limiting).
- The WebSocket channels and event envelopes in the
  [real-time](/api/websockets/) documentation. Their payloads are not described by a
  schema; see [how strong the payload guarantee is](/api/websockets/#how-strong-the-payload-guarantee-is).
- The [Idempotency-Key](/api/idempotency/) protocol.

The following are **explicitly not part of the stable surface** and may change
at any time without notice:

- The Django admin (`/admin/`) and any internal management endpoints.
- Undocumented query parameters, response fields, or endpoints not present in
  the published OpenAPI schema.
- The exact wording of human-readable `detail` messages (the machine-readable
  status code and error `code` are stable; the prose is not).
- Ordering of list results where no explicit ordering is documented.
- Internal header names beyond the documented ones.

## Experimental endpoints

::::note[Ships in 0.5]
No endpoint is marked experimental in 0.4 and earlier. The first one in 0.5 is the [baseline variance read](/features/baselines/#comparing-the-whole-project-against-a-baseline).
::::

An operation marked `x-experimental: true` in the OpenAPI schema is published for use, but its shape may still change. Its `x-stability-window` states the notice you get before a breaking change: at least two minor releases. When a removal or change is scheduled, responses carry `Deprecation` and `Sunset` headers, and every change has a changelog entry.

## Change classes

Every change to the API falls into one of three classes.

| Class | Examples | Compatibility |
|-------|----------|---------------|
| **Additive** | A new endpoint, a new optional request field, a new response field, a new value on an open enum (see [Open and exhaustive enums](#open-and-exhaustive-enums)), a new WebSocket event type | Backward-compatible. Ships in any release. |
| **Behavioral** | A default value change, a validation tightening, a new required-only-on-new-resource constraint | Announced in the changelog. Ships in a minor release; avoided within a series where possible. |
| **Breaking** | Removing or renaming an endpoint or field, changing a field type, changing an existing status code, making an existing optional field required, removing an enum value, adding a value to an exhaustive enum | Requires a deprecation window (below) and, at GA, a new API version. |

A change in the **Behavioral** class that alters the computed value of an existing
field (for example a corrected health or schedule calculation) is announced in the
changelog with a `Behavioral:` lead-in on the fragment, so it can be found by search.

**Clients must tolerate additive change.** A conforming client ignores response
fields it does not recognize and does not break when a new value appears on an
open enum or a new event type appears. Building a client that rejects unknown fields will cause it
to break on an additive change that this policy considers backward-compatible.

### Open and exhaustive enums

Every enum in the [OpenAPI schema](/api/reference/#interactive-schema) carries a
vendor extension saying which kind it is:

- **`"x-trueppm-enum": "open"`** is the default. A later release may add a value.
  On a response field, your client must accept a value it does not recognize. Treat
  it as "something newer than I know about" rather than as an error. On a request
  field, the server you are talking to accepts exactly the listed values and answers
  `400` to anything else. A later release may accept more.
- **`"x-trueppm-enum": "exhaustive"`** marks a closed set. Adding a value to it is a
  Breaking change. Only a few enums are exhaustive: the structural `BlankEnum` and
  `NullEnum`, the four dependency types (`DepTypeEnum`), the weekdays
  (`DigestWeekdayEnum`), and the discriminator tags that say which variant of a
  `oneOf` response you received.

The `enum` list stays in the schema beside the marker, so generated clients keep
their typed known values. Many generators build decoders that reject an unlisted
value by default, so configure yours to keep unknown values on open enums. In
openapi-generator, that is the `enumUnknownDefaultCase` option.

**Role ordinals are not an enum.** Every field that carries a project or program
role is published as the integer `RoleOrdinal`, in the range 1–400. That covers
`role` on project and program memberships (read and write) and on workspace-group
project grants, `default_member_role`, `my_role`, and `max_project_role` on
`/auth/me/`. Workspace roles use a separate scale and are not `RoleOrdinal`:
`workspace_role` on `/auth/me/`, `role_value` on workspace members and invites, the
`role` you write to a workspace member or invite, and an SSO provider's
`default_role`. On workspace member and invite reads, `role` is a string label,
not an ordinal. The five built-in roles
are `1`, `100`, `200`, `300` and `400`. The ranges between them (2–99, 101–199,
201–299 and 301–399) are reserved for Enterprise custom roles, so an Enterprise
installation can return one. To decide what a role may do, compare it with `>=`
against the built-in ordinal at the bottom of its range. Show an ordinal you do not
recognize by the range it falls in. A Community edition server accepts only the
five built-in ordinals on write.

### Workspace member `role`: a label on read, an integer on write

On `GET /api/v1/workspace/members/` and the invite list (`GET /api/v1/workspace/invites/`),
`role` is a display label such as `"Admin"`, and the ordinal sits beside it in
`role_value`. The invite-link read (`GET /api/v1/workspace/invite-link/`) carries only
the label, `"Member"`, and no `role_value`: a link cannot grant any other role. The write side
(`PATCH /api/v1/workspace/members/{user_id}/` and `POST /api/v1/workspace/invites/`)
takes `role` as the integer. A client therefore cannot read a member and send the
`role` it read straight back: send `role_value` instead. Never compare or branch on
the label; it is for display and can change wording.

This asymmetry stays until the 1.0 freeze. The plan for the freeze is one shape
everywhere: `role` becomes the integer ordinal on reads as well, and the
display string moves to a new `role_label` field (ADR-0072 proposed `role_name`).
That change will go through the [deprecation window](#deprecation-window--notice)
and is tracked in #4610.

## Query-parameter vocabulary

:::note[Ships in 0.5]
This vocabulary is written down in 0.5. On the current release
`GET /api/v1/me/time-entries/` takes only `from` and `to`, the search endpoints below take
only `q`, and the forecast history takes only `expand`. From 0.5 they will also accept
the names in this table.
:::

New endpoints use these names. Older endpoints that spell a concept differently are
listed here and keep working. An old name that has a replacement is a deprecated alias:
see [Current deprecations](#current-deprecations).

| Concept | Name | Notes |
|---|---|---|
| Date window | `start` and `end` | Inclusive ISO dates, sent together. `GET /api/v1/me/time-entries/` reads `start`/`end`; its 0.4 `from`/`to` are deprecated aliases (see [Current deprecations](#current-deprecations)). `GET /api/v1/tasks/` filters with `start__gte`, and the resource heat map takes `start` plus `weeks` |
| Free-text search | `search` | Eight endpoints that shipped with `q` will read `search`, with `q` as a deprecated alias. `GET /api/v1/tasks/` is the exception: its `search` and `q` are two different filters, and neither is deprecated |
| Embedding related data | `include` | Read by `GET /api/v1/projects/{id}/tasks/{task_id}/history/`. `GET /api/v1/projects/{id}/monte-carlo/history/` will read it from 0.5, with `expand` as a deprecated alias |
| Page-number pagination | `page` and `page_size` | The default for list endpoints |
| Cursor pagination | `cursor` | Allowed only where rows can be inserted while a client pages through the list, so page numbers would skip or repeat rows. Each endpoint's schema says which style it uses |

## Deprecation window & notice

[Current deprecations](#current-deprecations) is the single registry: every element
scheduled for removal, and every Breaking change taken without a window, is listed
there. Nothing deprecated is announced only in a feature page or a code comment. The window mechanism has not yet
been exercised through to a removal; the Breaking changes taken so far all
bypassed it deliberately, and each is recorded inline in step 3 or under
[Current deprecations](#current-deprecations). When a **breaking** change to a
stable element becomes necessary, the intent is for it to go through a
deprecation window rather than being removed outright:

1. **Announcement.** The deprecation will be called out in the
   [changelog](https://gitlab.com/trueppm/trueppm-suite/-/blob/main/CHANGELOG.md)
   under a `Changed` or `Deprecated` heading, and the affected endpoint or
   field will be marked `deprecated` in the OpenAPI schema.
2. **Runtime signal.** The plan is for responses from a deprecated endpoint to
   carry a `Deprecation` header (and, where a replacement exists, a `Link`
   header pointing at it), so a client can detect reliance on a deprecated
   surface without reading release notes. From 0.5 the deprecated aliases
   listed under [Current deprecations](#current-deprecations) will send `Deprecation`
   (RFC 9745), `Sunset` (RFC 8594) and, where there is a replacement, a `Link` with `rel="successor-version"`.
3. **Window.** Once a deprecation is announced, the intent is for the
   deprecated element to keep working for **at least one full minor release**
   (roughly 10–12 weeks at the current [release cadence](/overview/roadmap/))
   before it may be removed — and never less.
   Security-critical removals would be the only exception, and would be
   documented as such.

   **Invoked once, in 0.4 (#2881).** `POST /api/v1/integrations/projects/{id}/git-webhook/`
   answered `401` for a bad or missing signature in 0.3; in 0.4 it answers the same `404`
   it returns for "no automation configured". Changing an existing status code is a
   **Breaking** change by the table above, and it shipped with no deprecation window
   because the window would have been self-defeating: the `401` *was* the vulnerability.
   It told any caller holding a project ID — which every project Viewer has — that the
   project has automation enabled with a secret set. A client branching on `401` from
   that endpoint must treat `404` as the same condition.

   **Bypassed a second time, in 0.4 (#3137).** The `schedule_in_deliver` field is
   removed outright from `GET /api/v1/auth/me/` and `PATCH /api/v1/auth/me/profile/`
   with no deprecation window. Removing a field is **Breaking** by the table above, so
   this is a policy exception and is recorded as one rather than as routine. The
   reasoning ([ADR-0942](https://gitlab.com/trueppm/trueppm-suite/-/blob/main/docs/adr/0942-project-rail-verb-bands-and-a-workspace-scope-band.md)
   §3): the field was display-only — no rollup, report, export, schedule computation
   or webhook read it — so the deprecation window would have preserved nothing but the
   field's own ability to round-trip a value that changed nothing. Marking it
   `deprecated` for a release would have meant publishing, for another 10–12 weeks, a
   documented and writable setting that the product no longer honors.

   Unlike an ordinary removal, a stale write **does not fail silently**: a `PATCH`
   carrying `schedule_in_deliver` is refused with a `400` keyed to the field name, so
   an integration still sending it finds out at the moment it sends it rather than
   inferring it from a response body. The whole request is rejected, so sibling fields
   in the same body are not applied.

   **Bypassed a third time, in 0.4 (#3301).** Board Workshop Mode is removed outright,
   taking four paths (`POST /api/v1/projects/{id}/workshop/start/`, `.../workshop/end/`,
   `.../workshop/force-end/`, and `GET /api/v1/projects/{id}/workshop/current/`), the
   `WorkshopSession` and `WorkshopParticipant` schemas, and the `workshop_started` /
   `workshop_ended` WebSocket event types with it. Removing an endpoint is **Breaking**
   by the table above, so this is a policy exception and is recorded as one rather than
   as routine. The reasoning: the feature was single-user by construction. The web
   client's workshop state was component-local and set only in the start mutation's
   success handler, no join endpoint was ever built, and `start` is ADMIN-gated and
   answers `409` while a session is active — so no second participant could reach an
   active session by any route, and the presence apparatus behind these endpoints was
   unreachable. A deprecation window exists to let a client migrate to a replacement;
   there is no replacement here, and the `Deprecation` header described in step 2 does
   not exist to send.

   As with the removal above, a stale call **does not fail silently**: the removed paths
   answer `404`, so an integration still calling one finds out at the moment it calls
   rather than inferring it from a response body. The changelog fragment names every
   removed path, schema, and event type, and the removal is declared in
   `scripts/schema-removal-allowlist.txt` so the schema gate treats it as reviewed
   rather than accidental.

   **Bypassed a fourth time, in 0.4 (#3370).** Three read endpoints are removed outright:
   `GET /api/v1/teams/{id}/`, `GET /api/v1/projects/{id}/board/lanes/`, and
   `GET /api/v1/tasks/{id}/scope/`, together with the `BoardLane`, `BoardLanes` and
   `TaskScopeRollup` component schemas. Removing an endpoint is **Breaking** by the table
   above, so this is a policy exception and is recorded as one rather than as routine.

   What the three have in common is that **nothing calls them**: a repository-wide search
   across the web client, its Playwright suite, the mobile app, the MCP server, the docs
   tree and the three closed-source client repos finds no caller of any of them. A
   deprecation window exists to give a client time to migrate, and there is no client to
   give time to. What each one leaves behind differs, and is worth stating exactly:

   - `teams/{id}/` — looking a team up **by its id alone** is gone. Team attributes
     (`name`, `short_id`, `is_default`, `member_count`) are still served by the
     project-scoped list `GET /api/v1/projects/{project_id}/teams/`, which is what our own
     web client has always used. The two `teams/{id}/members/` routes are unaffected, but
     they return the team as a bare id, not as an object.
   - `board/lanes/` — **there is no server-side replacement.** The WBS swimlane grouping
     it returned is not what `board-config` carries: `board-config`'s `lanes` are the named
     lanes *within* a status column, a different concept with a different shape. The
     swimlane grouping is a client-side derivation again, and re-exposing it would be a
     fresh API-design decision rather than restoring this route. The route has never
     appeared in a tagged release at all — it was built during the 0.4 cycle and is removed
     before that line reaches beta — so no client can be holding it.
   - `tasks/{id}/scope/` — the rollup behind it stays. `services.compute_scope_rollup` is
     ADR-0108 §3 engine logic, is unchanged, and is now covered as a unit rather than
     through the route. What is withdrawn is only the claim that the scope delta is
     reachable over the API; a client that needs it has no endpoint today.

   As with the removals above, a stale call **does not fail silently**: the removed paths
   answer `404`, so an integration still calling one finds out at the moment it calls
   rather than inferring it from a response body. The changelog fragment names every
   removed path and schema, and the removal is declared in
   `scripts/schema-removal-allowlist.txt` so the schema gate treats it as reviewed rather
   than accidental.

   **Bypassed a fifth time, in 0.4 (#3365).** Eight object-ownership refusals change
   status from `400` to `403`, with no deprecation window. Changing an existing status
   code is **Breaking** by the table above, so this is a policy exception and is recorded
   as one rather than as routine. The operations: `DELETE` and `PATCH` on
   `/api/v1/projects/{project_pk}/tasks/{task_pk}/comments/{id}/` and
   `.../notes/{id}/`, `DELETE .../attachments/{id}/`,
   `DELETE .../comments/{comment_pk}/reactions/{id}/`, and — for the peer-role guard
   only — `DELETE /api/v1/projects/{project_pk}/members/{id}/` and
   `DELETE /api/v1/programs/{program_pk}/members/{id}/`.

   The reasoning: each of these refusals answers "you may not do this" — the caller is
   not the author, uploader, or reaction owner, or holds a role no higher than the
   member they are removing — and the `400` was an accident of *how* the guard raised,
   not a decision about *what* it meant. The check beside each one already answered
   `403` for the same class of refusal, so a client branching on status had two status
   classes for one kind of answer, and a `400` told it to fix a request that was never
   at fault. A deprecation window would have meant publishing, for another release, a
   status that instructs clients to retry a request that can never succeed. The six
   task-collaboration refusals also now carry the stable `code` they had always named
   in source but never put on the wire (see
   [Errors and status codes](/api/errors/#403--refused-by-policy)); the two membership
   refusals keep a bare `detail`. The last-Owner guard on the two membership deletes is
   a refusal on the roster's *state* and stays a `400`.

   A client that branched on `400` from these operations should treat `403` as the same
   condition. Nothing else about the operations changes: success responses, paths and
   request bodies are as before.

   **Bypassed a sixth time, in 0.4 (#3573).** `POST /api/v1/skills/` starts answering
   `201` when it adds a skill to the catalog, having answered `200` on every request
   since 0.1. Changing an existing status code is **Breaking** by the table above, so
   this is recorded as a policy exception rather than as routine.

   The reasoning: the `200` on the create path was never the published contract. The
   endpoint's own docstring and the OpenAPI schema both declared `201` for a create,
   and only `201` — the `200` came from a created/existing flag re-derived after the
   save from a `server_version=0` probe that the model's save method never leaves
   behind, so the `201` the schema promised was unreachable. A deprecation window
   would have meant publishing, for another release, a status the schema never
   promised and which no generated client was built against. The de-dup path keeps
   its `200`, which the schema now publishes alongside the `201`, and the response
   body is unchanged on both paths.

   A client that treats any 2xx from this endpoint as success is unaffected. One that
   branched on `200` to mean "already existed" was reading a bug and should branch on
   `201` for "created" instead.

   **Bypassed a seventh time, in 0.4 (#3599).** `GET /api/v1/projects/{id}/resource-allocation/`
   and `GET /api/v1/programs/{id}/resource-contention/` stop returning `email` on each
   resource row. Removing a response field is **Breaking** by the table above, so this is
   recorded as a policy exception rather than as routine.

   The reasoning: this is the security carve-out named in step 3's opening — the field was
   the last bypass of the org-wide address-harvest control. Both endpoints build their rows
   by hand and so never reached the resource serializer that enforces that control, and both
   are gated on Resource Manager+ against the caller's *own* project or program, which any account
   can grant itself by creating a project. A deprecation window on a field in that position
   would mean publishing a known disclosure for another release.

   A client reading `resources[].email` from either endpoint should read the Directory (`/api/v1/resources/`)
   (`GET /api/v1/resources/`) instead, where the field is gated. Nothing else about either
   response changes.

   **Bypassed an eighth time, in 0.4 (#3641).** `user` stops being accepted in the
   request body of `PATCH /api/v1/projects/{id}/members/{mid}/` and
   `PATCH /api/v1/programs/{id}/members/{mid}/`; a body carrying it is answered `400`
   where it previously reassigned the membership row and answered `200`. Removing a
   field and changing an existing status code are both **Breaking** by the table
   above. The two `PatchedProject/ProgramMembershipWriteRequest` component schemas are
   also renamed to `…UpdateRequest`, which renames the generated model classes in an
   SDK built from this schema.

   The reasoning: the field was an address-disclosure door. `POST /api/v1/projects/`
   is ungated and makes its caller an Owner, and a membership write answers with the
   target account's email address — so an unbounded `user` let any signed-in account
   read every address on the installation, one request per account. Reassigning a live
   row was the same disclosure a second way, and it silently rewrote who held access
   while keeping the row's `joined_at` access evidence. This is deliberately the
   inverse of the `group_by=project` decision below, which kept a useless enum value
   accepted for its window rather than start answering `400`: a value with no effect
   can wait out a deprecation window, and an open disclosure door cannot.

   A client that PATCHed `user` was reassigning a membership. Remove the member and add
   the other account instead — two requests, and the second is subject to the same
   target bound as any other add. `role` (and `role_title` on the program route) are
   unchanged, and the response body is unchanged on both routes.

   **Bypassed a ninth time, in 0.4 (#3372).** `GET /api/v1/projects/{id}/history/summary/`
   is removed outright, together with the `ProjectHistorySummaryView` class and its
   `VALID_WINDOWS` constant (confirmed unshared — no other view read it). Removing an
   endpoint is **Breaking** by the table above, so this is recorded as a policy exception
   rather than as routine.

   The reasoning: the endpoint shipped 2026-03-25 in 0.1 — the oldest and longest-lived
   orphan found on the API surface — with a docstring claiming "the UI should call this
   when the user hits the refresh button". Nothing ever did; the web client reads
   `/changelog/` and per-task/per-project history instead. Being the oldest orphan made it,
   in principle, the endpoint most likely to have picked up an unknown external integrator
   in three-plus releases, which is exactly why a real deprecation window looked more
   defensible here than for any younger orphan in this list. A repository-wide search —
   web client (source and Playwright), mobile app, MCP server, docs tree, and this app's
   own `urls.py` — found no caller of it anywhere, including no external one visible from
   inside the monorepo. A deprecation window exists to give a real caller time to migrate;
   it has nothing to protect when the search that would find that caller comes back empty,
   and the age that made this endpoint worth a harder look did not change that answer.

   As with the removals above, a stale call **does not fail silently**: the removed path
   answers `404`, so an integration still calling it finds out at the moment it calls
   rather than inferring it from a response body. The changelog fragment names the removed
   path, and the removal is declared in `scripts/schema-removal-allowlist.txt` so the
   schema gate treats it as reviewed rather than accidental. The per-task and
   project history views' `_MAX_HISTORY_ROWS` caps, and the unified project
   changelog (ADR-0201), are unaffected — see ADR-0011's dated Superseded note.

   **Bypassed a tenth time, in 0.4 (#695).** `POST /api/v1/admin/failed-tasks/{id}/retry/`
   and `POST /api/v1/admin/failed-tasks/{id}/dismiss/` — present in the published
   `v0.3.0-alpha.3` schema — are renamed to `.../requeue/` and `.../drop/`. Renaming an
   endpoint is **Breaking** by the table above, so this is recorded as a policy exception
   rather than as routine; it was not caught and disclosed until #3880, well after the
   0.4 cycle that shipped it.

   The reasoning: the rename accompanied a rewrite of what each action does, not just
   what it is called. The old `retry` re-enqueued a parked task through a raw `send_task`
   side channel with no shipped caller ever exercising it in anger; `requeue` routes the
   re-enqueue through the durable outbox-composing workflow backend (ADR-0210 §1) instead,
   so a broker outage cannot silently drop it. The old `dismiss` had no audit trail beyond
   the status flip; `drop` retains the row with an optional operator note
   (`resolution_note`/`resolved_by`/`resolved_at`) so the audit survives (ADR-0084,
   "no silent discards"). Both are workspace-operator-only (`IsWorkspaceOperator`,
   superuser-gated — moved off `IsAdminUser` by #4009) System Health operator
   actions with no documented external integration and no caller in the web client's
   Playwright suite, the mobile app, or the MCP server referencing the old names.

   Unlike a pure removal, the old paths do not 404 into silence any more clearly than a
   rename normally would: `retry` and `dismiss` are gone from the router entirely, so a
   caller still using either gets a plain `404` with no `Deprecation` header and no
   signpost to the new name — this is exactly the gap this entry exists to close. A client
   calling `retry` should call `requeue` instead: an empty body behaves the same
   (immediate re-enqueue), and the response gains a `workflow_id` field; an optional
   `backoff_seconds` (0–86400, default `0`) is new. A client calling `dismiss` should call
   `drop` instead: an empty body behaves the same, and an optional `note` (up to 1000
   characters) is new.

   **Bypassed an eleventh time, in 0.4 (#4290).** `created_by` changes type on four
   response schemas between betas, with no deprecation window. On `ShareLink`,
   `ShareLinkCreateResponse` (`/api/v1/projects/{id}/share-links/`) and
   `ExternalStakeholder` (`/api/v1/programs/{id}/external-stakeholders/`) it carried the
   creator's **display name**; on `BoardSavedView` (`/api/v1/projects/{id}/board-views/`)
   it carried the creator's user id as a **string**. All four now carry the creator's
   **integer user id**, which is what `created_by` means on every other schema, and is
   `null` once that user is deleted. The display name moves to a new
   `created_by_name` field on the three schemas that had it, following the existing
   `*_name` convention (`owner_name`, `actor_name`, `assignee_name`).

   Changing a field's type is **Breaking** by the table above. The exception is
   available because all four surfaces are new in 0.4 and have only appeared in beta
   tags. After `0.4.0` the same change would need a full window. Before this change a
   client could not join `created_by` across resources, and a display name never
   parses as an id. A client that rendered `created_by` on a share link or external
   stakeholder should read `created_by_name` instead. A client that compared a board
   view's `created_by` to a user id should compare it as a number. `/auth/me/` still
   returns `id` as a decimal string, so convert one side before you compare.

   **Bypassed a twelfth time, in 0.4 (#4593).** The `RoleEnum` component is removed
   and replaced by `RoleOrdinal`, a banded integer. It is recorded under
   [Current deprecations](#roleenum-replaced-by-roleordinal) below.

   These exceptions are available because TruePPM is pre-1.0 alpha and the v1 surface is
   not yet under a GA compatibility promise. They should not be read as a precedent for
   removals after GA.
4. **Removal.** The element would be removed only after the window elapses, in
   a minor release before GA or in the next major version at and after GA.

## Current deprecations

**This list is enforced, not just maintained.** CI diffs the committed OpenAPI schema
against the schema at the latest `v*` release tag (prereleases included) and fails the
merge request on any Breaking change in the table above: a removed endpoint, method,
response status code, property, parameter or enum value, a changed `type`, or an
optional field made required. A removed enum value is flagged in both the request and
the response direction; an enum value *addition* is Additive and never trips it.
A response property that became optional and a request body that became required
are Breaking too. A Breaking change can merge only with an allowlist entry that cites
one of the headings below, which is why each accepted break has a row here. (`scripts/check-schema-breaking.py`;
not diffed: `format`, `nullable` and constraint changes.)

### `hybrid` deprecated on `governance_class`

From 0.5 the schema will mark the value `hybrid` of a task's `governance_class` as deprecated;
use `flow` or `gated`. The API will keep accepting and returning it, and no removal is
planned. If that changes, it will be announced at least one minor release ahead. A new child
of a Hybrid parent takes the project default, never `hybrid`.

### `task` on the weekly time-entry read is nullable

`GET /api/v1/me/time-entries/` (the weekly read) will no longer guarantee `task` on every
entry. From 0.5 an entry recorded as non-project time (`pto`, `admin` or `training`,
via `POST /api/v1/me/time-entries/`) has no task, so `task`, `project` and their label
fields are `null` or absent. It ships without a deprecation window because the feature
arrives with 0.5 and 0.4 never returned such an entry: a client built against 0.4 keeps seeing the
old shape until a user records non-project time. Integrators should treat `task` as
optional and null-check before joining to a task.

### `baseline_series` removed from the burn response

`GET /api/v1/projects/{id}/burn/` no longer returns the `baseline_series` array
(`{date, planned}` rows) that a `burndown` or `burnup` response carried in 0.4 for a
project with an active baseline. No TruePPM screen read it, and the response carries no
planned curve. It was removed in #3246 without a deprecation window because it had no
consumer; the schema-breaking gate did not see inside `oneOf` until #5203, so the removal
was recorded here after the fact. Integrators who read it should compute a planned curve
from the baseline endpoints.

### `group_by=project` on the resource heatmap

`GET /api/v1/projects/{id}/resources/heatmap/` accepts `group_by` values of
`role`, `project`, and `none`. **`project` has been deprecated since 0.4 and has
never had any effect.** The endpoint is scoped to a single project, so grouping
its rows by project is a single group by construction; the cross-project heat map
is an Enterprise feature. A request using it is served exactly as `none`.

Because `project` is a documented enum value in the published schema, removing it
outright is a **Breaking** change by the table above, so it stays accepted for the
window rather than starting to answer `400`.

What changes in 0.4 is that the silence ends: the response gains a **`group_by`
field naming the grouping actually applied**, so a caller asking for `project`
reads back `"group_by": "none"` instead of having no way to tell. That field is an
additive change and is safe for every existing client.

| | |
|---|---|
| Announced | 0.4 |
| Behavior during the window | accepted, served as `none`, echoed as `none` |
| Earliest removal | 0.6 |
| Migration | send `none`; read the response's `group_by` field rather than assuming the request value was honored |

### Webhook `X-TruePPM-Signature` (V1) header (ADR-0837)

Every webhook delivery carries two signature headers. `X-TruePPM-Signature-V2` signs
`"<unix timestamp>.<raw body>"` and is the recipe to implement. The original
`X-TruePPM-Signature` signs the raw body alone, carries no timestamp, and so cannot
detect a replay. It is still sent for receivers written against it and is scheduled
for removal at 1.0. Recipes and a verification sample are in
[Webhooks](/features/webhooks/#signature-versions).

| | |
|---|---|
| Announced | 0.4 |
| Behavior during the window | both headers sent on every delivery, from the same secret |
| Earliest removal | 1.0 |
| Migration | verify `X-TruePPM-Signature-V2` and add the timestamp check; reject deliveries that lack it |

### Deprecated aliases registered in #4090

These were deprecated in code comments or field descriptions only (#4090). They are
registered here so the list is complete. Their removals, along with the sync `has_more`
flag and the retrospective `task_id` alias from the same registration, are recorded under
the headings below.

Still deprecated: `detail` and `cycle` on the `cyclic_dependency` 400
(#3800) are replaced by `code` and `offending`. No removal date is set; it was announced
as "one minor".

### `/auth/me/pinned/` moves to `/me/pinned/` (#4289)

`GET /api/v1/auth/me/pinned/` was the only per-user collection under `/auth/me/`.
Every sibling, `/me/recent-projects/` among them, lives under `/me/`. From 0.5 the list
will be served at `GET /api/v1/me/pinned/`, and the old path will be an alias that returns the
same body.

| | |
|---|---|
| Announced | 0.5 |
| Behavior during the window | identical body; responses will carry `Deprecation`, `Sunset` and `Link: </api/v1/me/pinned/>; rel="successor-version"`; the operation will be `deprecated: true` in the schema |
| Earliest removal | 0.6 |
| Migration | read `GET /api/v1/me/pinned/` |

### Task activity and duration-change `actor` (#4479)

The acting user reaches you in several wire types across the API. From 0.5 the four
0.4 and 0.5-alpha reads below will also send the one shape the rest converge on: an integer
`actor_id` beside an `actor_name` display string, both `null` for a system event.

- `GET /api/v1/tasks/{id}/duration-events/` keeps `actor`, the same integer, as a
  deprecated alias of the new `actor_id`. `actor_name` is unchanged.
- `GET /api/v1/projects/{project_pk}/tasks/{task_pk}/history/?include=…` keeps the nested
  `actor` object (`{id, display_name}`, with `id` a string) beside the new flat pair.
- `GET /api/v1/projects/{project_pk}/baseline-decisions/` (and the `POST` that returns one
  row) keeps `actor`, the same integer, as a deprecated alias of the new `actor_id`.
  `actor_name` is unchanged.
- `GET /api/v1/sprints/{id}/duration-events/` sent only `actor_name`; each event will also
  carry `actor_id`. Nothing is deprecated there.

| | |
|---|---|
| Announced | 0.5 |
| Behavior during the window | both shapes are sent and carry the same user; the old `actor` is `deprecated: true` in the schema |
| Earliest removal | 0.6 |
| Migration | read `actor_id` and `actor_name`; compare `actor_id` as an integer user id |

The 0.3 shapes (`actor` on the API-token audit log, `actor_id` with `actor_label` on
the workspace audit log, and the string `actor` and `actor_id` on the board activity
feed) are unchanged until the 1.0 API freeze.

### External connection settings move under `config` (#4292)

`/api/v1/me/connections/{source}/` is keyed by any registered external task source, but
its response carried the Jira source's settings at the top level. From 0.5 the response
will also carry a `config` object holding the source's own settings, so a later source
can add its keys there without reshaping the response.

| | |
|---|---|
| Announced | 0.5 |
| Behavior during the window | `deployment`, `account_email`, `jql` and `project_keys` are sent both at the top level and under `config`, with the same values; the top-level copies are `deprecated: true` in the schema |
| Earliest removal | 0.6 |
| Migration | read `config.deployment`, `config.account_email`, `config.jql` and `config.project_keys` |

### `from` / `to` on the weekly time-entry read (#4480)

From 0.5, `GET /api/v1/me/time-entries/` will take its window as `start` and `end`, the
[query-parameter vocabulary](#query-parameter-vocabulary) name. `from` and `to`,
the only names on the current release, become deprecated aliases that filter the same way
when neither `start` nor `end` is sent. Those responses will carry `Deprecation` and `Sunset` headers,
and both parameters will be `deprecated: true` in the schema.

| | |
|---|---|
| Announced | 0.5 |
| Behavior during the window | `from`/`to` are read when `start`/`end` are absent; the response will be flagged |
| Earliest removal | 0.6 |
| Migration | send `start` and `end` |

### Email deliverability moves under `health/email` (#4485)

0.4 served email health under two paths: the delivery gauges at
`GET /api/v1/health/email/` and the SPF/DKIM/DMARC posture at
`GET /api/v1/workspace/email-settings/health/`. From 0.5 both will live under
`health/email/`: the gauges stay where they are, and the posture will be served at
`GET /api/v1/health/email/deliverability/`. The two return different data and are not merged.

| | |
|---|---|
| Announced | 0.5 |
| Behavior during the window | identical body, permissions and rate limit; responses will carry `Deprecation`, `Sunset` and `Link: </api/v1/health/email/deliverability/>; rel="successor-version"`; the operation will be `deprecated: true` in the schema |
| Earliest removal | 0.6 |
| Migration | read `GET /api/v1/health/email/deliverability/` |

### `q` on the search endpoints (#4480)

From 0.5 these endpoints will take their search text as `search`, the
[query-parameter vocabulary](#query-parameter-vocabulary) name:

- `GET /api/v1/assets/`, `GET /api/v1/projects/{id}/assets/` and `GET /api/v1/programs/{id}/assets/`
- `GET /api/v1/me/search/`
- `GET /api/v1/programs/{id}/task-search/`
- `GET /api/v1/programs/{id}/backlog-items/`
- `GET /api/v1/tasks/search/`
- `GET /api/v1/users/search/`

`q`, the only name on the current release, becomes a deprecated alias that matches the same
way. When a request sends both, `search` will win.

| | |
|---|---|
| Announced | 0.5 |
| Behavior during the window | `q` is read when `search` is absent; the response will carry `Deprecation` and `Sunset` headers, and `q` will be `deprecated: true` in the schema. The schema will list neither name as required, because either one will do |
| Earliest removal | 0.6 |
| Migration | send `search` |

`GET /api/v1/tasks/` is not part of this change. There `search` matches part of a task name,
and `q` is the text filter shared with the Schedule, Board and Grid views.

### `expand` on the forecast history (#4480)

From 0.5, `GET /api/v1/projects/{id}/monte-carlo/history/` will take `include=distribution`,
the name task history already uses. `expand=distribution` becomes a deprecated alias.

| | |
|---|---|
| Announced | 0.5 |
| Behavior during the window | `expand` is read when `include` is absent; the response will carry `Deprecation` and `Sunset` headers, and `expand` will be `deprecated: true` in the schema |
| Earliest removal | 0.6 |
| Migration | send `include` |

### Utilization `load_band` replaced by `load_health` (#4478)

`GET /api/v1/projects/{id}/utilization/` gives each day a load band. The current release
sends it as `load_band` with hyphenated values (`on-track`, `at-risk`, `critical`). Every
other band in the API uses the snake_case `HealthBandEnum` values. From 0.5 each day
will also carry `load_health`, the same verdict as `on_track`, `at_risk` or `critical`, in
the same `HealthBandEnum` component. `load_band` stays as a deprecated alias.
The value is renamed under a new field name, not in place, so that a client
that matches the hyphenated strings keeps working through the window. Renaming the
values of an existing field would remove enum values, which is **Breaking** by the
table above.

| | |
|---|---|
| Announced | 0.5 |
| Behavior during the window | both fields are sent and carry the same verdict; `load_band` is `deprecated: true` in the schema |
| Earliest removal | 0.6 |
| Migration | read `load_health` and compare against `on_track`, `at_risk` and `critical` |

Two band spellings remain, and both are held for the 1.0 API freeze (#1356) rather than
renamed under a window. `Project.health` and `Program.health` use the stored upper-case
`HealthEnum` (`AUTO`, `ON_TRACK`, `AT_RISK`, `CRITICAL`). The sprint capacity `totals.label`
field uses the snake_case values `on_track`, `at_risk` and `over_capacity`; only its field
name differs from the other bands.

### WebSocket `?token=` fallback removed (#4989)

The WebSocket handshake will accept only `?ticket=` from 0.5. The `?token=<access_token>`
fallback and `TRUEPPM_WS_LEGACY_TOKEN_AUTH_ENABLED` will both be removed. This is a
**Breaking** removal, taken pre-GA at the end of the announced window.

| | |
|---|---|
| Announced | 0.4 (off by default and documented as deprecated) |
| Migration | mint a ticket with `POST /api/v1/ws/ticket/` and connect with `?ticket=`; see [WebSocket API](/api/websockets/#authentication) |

### Sprint scope-change `subtask_name` alias removed (#4992)

The `sprint_scope_changes[]` rows on a task will no longer carry `subtask_name` from 0.5.
`item_name` holds the same value. This is a **Breaking** removal, taken pre-GA at the end of
the announced window.

| | |
|---|---|
| Announced | 0.4 (`deprecated: true` in the OpenAPI schema) |
| Migration | read `item_name` |

### Sync delta `has_more` removed (#4990)

The sync pull responses (`GET /api/v1/projects/{id}/sync/` and
`GET /api/v1/sync/user/programs/`) will no longer carry `has_more` from 0.5. This is a
**Breaking** removal, taken pre-GA at the end of the announced window: the field was
exactly `next_cursor is not null`. A client that still branches on `has_more` will read
`undefined` and stop after the first page, so update the drain loop before you upgrade.

| | |
|---|---|
| Announced | 0.4 (marked deprecated in the field description, #2842); 0.5 will remove it |
| Migration | loop until `next_cursor` is null, then adopt `timestamp` as the next `since` |

### Retrospective `task_id` WebSocket alias removed (#4991)

The `task_created` frame sent by retrospective promotion and the `task_updated` frame sent
by retrospective carryover will no longer carry `task_id` from 0.5. `id` holds the same
value and is the key every other task event uses; 0.4 already sends both.

| | |
|---|---|
| Announced | 0.4 sends the alias beside `id`; 0.5 will remove it |
| Migration | read `id` |

### Simulation count published as `n_simulations` (#4663)

The Monte Carlo simulation count shipped under three names. `n_simulations` is now the
one canonical name (it matches the request parameter and the `MonteCarloRun` column), and
the two older spellings are `deprecated: true` in the OpenAPI schema and carry the same
value. The scheduler library's `monte_carlo(runs=...)` argument is the library's own API
and is unchanged.

| Element | Replacement | Removal |
|---------|-------------|---------|
| `runs` on the Monte Carlo forecast (`GET .../monte-carlo/latest/`, and the `POST .../monte-carlo/` response through 0.4), the what-if response, and the percentile derivation | `n_simulations` | no date set; announced as "a later minor" |
| `mc_iterations` on forecast snapshots (`GET .../forecast-snapshots/`) | `n_simulations` | no date set; announced as "a later minor" |

`POST .../monte-carlo/` now declares its request body (`n_simulations`, optional) instead
of a free-form object. That is documentation of what the endpoint already accepted.

### Monte Carlo cap refusal is 400, not 402 (#4652)

An over-cap Monte Carlo request (an explicit `n_simulations` above `MC_SIMULATION_CAP`,
or a project with more committed tasks than `MC_TASK_CAP`) answers HTTP `400` with
`{error, code: "simulation_cap_exceeded", message, detail, max_runs, max_tasks}`, on
both `POST .../monte-carlo/` and the what-if `GET`. It used to answer `402 Payment
Required` with `"tier": "team"`; the `tier` key is gone. No `402` is declared on either
operation any more. This is **Breaking** by the table above and ships without a
deprecation window as a pre-1.0 exception: the `402`/`tier` shape described a pricing
tier no edition has, and the earlier it moves the fewer integrators have coded against
it. Branch on `code`, not on the status. The caps are now operator-configurable
(`TRUEPPM_MC_SIMULATION_CAP`, `TRUEPPM_MC_TASK_CAP`).

### Monte Carlo run answers 202 instead of the forecast (#2273)

From 0.5, `POST /api/v1/projects/{id}/monte-carlo/` will no longer answer `200` with the
forecast. It will queue the simulation on a Celery worker and answer `202` with
`{queued: true, task_run_id, status: "pending", n_simulations}`
([ADR-1430](https://gitlab.com/trueppm/trueppm-suite/-/blob/main/docs/adr/1430-monte-carlo-runs-on-a-celery-worker.md)).
Removing a documented status code is **Breaking** by the table above, and it ships with
no deprecation window as a pre-1.0 policy exception, recorded as one rather than as
routine. The reasoning: the defect the change exists to remove is the synchronous
response itself — every in-flight run held a web worker and an open database
transaction for its whole duration, so a handful of concurrent runs could pin the
connection pool. Keeping the `200` for a window, or behind an opt-out, would have kept
that defect on by default for every client that did not change. A per-project size
threshold choosing between the two contracts was rejected for the same reason: every
client would still need the polling path, behind a cutoff it cannot see.

The break does not fail silently. A client that reads the forecast from the `POST`
body receives a `202` whose body has no percentiles, so the missing fields surface at
the first read rather than as a stale value. The refusals the request can still decide
(an invalid or too-large `n_simulations`, too many committed tasks or dependencies, no
membership, an archived project, the throttle) keep their bodies and, with one exception,
their status codes: the static run cap is now checked first, so an explicit `n_simulations`
above `MC_SIMULATION_CAP` answers the cap refusal even where the project is also over the task or
dependency cap, or where runs × tasks exceeds `MC_CELL_CAP` (previously `400`). The
rest arrive on the failed task run with the same body plus `status_code`. The MCP
server only reads `latest/` and is unaffected.

| | |
|---|---|
| Announced | 0.5 (changed with no window; pre-1.0 policy exception, see above) |
| Migration | poll `GET /api/v1/projects/{id}/task-runs/{task_run_id}/` until `status` is `success` or `failed`, then read the forecast from `GET /api/v1/projects/{id}/monte-carlo/latest/` when `result_summary.stored_as_latest` is `true`, else from `result_summary.result`; on `failed`, `result_summary` is the refusal body plus `status_code` |

### Task delete answers 200 with a receipt, not 204 (#1779)

From 0.5, `DELETE /api/v1/tasks/{id}/` will answer `200` with a receipt instead of `204`
with no body. The receipt lists what the delete removed: `deleted`, `links_removed`,
`epic_children` and `sprint_impact`. It also carries an `undo_token` that
`POST /api/v1/tasks/{id}/restore/` and `POST /api/v1/tasks/restore/` take until
`expires_at`. Removing a documented status code is **Breaking** by the table above, and it
ships with no deprecation window as a pre-1.0 policy exception. A `204` cannot carry a
body, so the two answers cannot be served side by side.

A client that accepts any `2xx` needs no change. Other deletes, `DELETE` on a phase
included, will keep their `204`.

| | |
|---|---|
| Announced | 0.5 (changed with no window; pre-1.0 policy exception, see above) |
| Migration | accept `200`, or any `2xx`, from `DELETE /api/v1/tasks/{id}/`; read the body only if you want the receipt |

### Timer and timesheet-submit paths published with a trailing slash (#3792)

`POST /api/v1/me/timer/start`, `POST /api/v1/me/timer/stop` and
`POST`/`DELETE /api/v1/me/timesheets/{week_start}/submit` were the only unsafe-method
paths published without the trailing slash every other endpoint carries. The schema now
publishes them as `/api/v1/me/timer/start/`, `/api/v1/me/timer/stop/` and
`/api/v1/me/timesheets/{week_start}/submit/`. This is a declaration change only: the
server accepts both spellings, so a client still calling the unslashed path keeps
working. Generated SDKs should regenerate against the slashed paths.

### Mention-group member email removed (#4578)

`members[]` on the user-defined and program-scoped @mention group payloads no longer
carries `email` (the member object is now `id` and `username`). This is a **Breaking**
removal, taken without a window because it is a security fix: a program Viewer could
read the email of a project member on a project they hold no membership on, crossing
the program/project visibility boundary. Resolve and render an @mention from `username`.

| | |
|---|---|
| Announced | 0.4 (removed with no window; security-critical exception) |
| Migration | use `username`; email is not available on these payloads |

### Roster member email now nullable (#1727)

From 0.5, `user_detail.email` on the project, program and team roster payloads will be
`null` unless the caller is that member, a workspace Admin, or an Admin of the roster
being read. Making a string field nullable is a **Breaking** change, taken without a
window because it is a security fix: anyone who could read a roster, including a Viewer,
could collect every co-member's email address. Clients must treat the field as nullable
and identify a member by `username`. The `lead_detail.email` field on project and
program payloads follows the same rule (#5222): `null` unless the caller is the lead, a
workspace Admin, or an Admin of that project or program.

| | |
|---|---|
| Announced | 0.5 (changed with no window; security-critical exception) |
| Migration | handle `null` in `user_detail.email`; display `username` when it is |

### My Work delta high-water mark removed (#2512)

`GET /api/v1/me/work/` no longer returns `server_version_high_water`. This is a
**Breaking** removal, taken without a window as a policy exception, on the same
reasoning as #3137: nothing read the field, and the endpoint never accepted a `?since=`
to send it back to. The window would have preserved only the field's documented
instruction, which was unsafe. The value was the largest `server_version` across tasks
from several projects. `server_version` counts one row's saves, so that maximum is not
an ordering: a client that sent it back as a sync cursor would have lost every task
edited less often than the busiest one, permanently.

| | |
|---|---|
| Announced | 0.5 (removed with no window; policy exception, see above) |
| Migration | none needed for My Work; offline clients pull each project from `/api/v1/projects/{id}/sync/` and adopt that response's `timestamp` |

### Task-run initiator id replaced and error text redacted (#1726)

The task-run payloads (`/projects/{id}/task-runs/`, `/task-runs/{id}/`,
`/task-runs/active/`) no longer carry `initiated_by`, the raw integer user id of
whoever started the run; they carry `initiated_by_username` instead, matching the
scheduler-runs payload. `error_detail` is now an empty string for callers below the
project Admin role (on `/projects/{id}/scheduler-runs/` as well), because it holds raw worker exception text. This is a **Breaking**
removal, taken without a window because it is a security fix: any project Viewer could
read user ids and internal error text. Render the run's initiator from
`initiated_by_username`.

| | |
|---|---|
| Announced | 0.5 (removed with no window; security-critical exception) |
| Migration | use `initiated_by_username`; Admin and above still receive `error_detail` over REST; the `task_run_failed` WebSocket event now carries a generic message instead of the exception text |

### Import provenance initiator id removed (#1726)

`GET /api/v1/projects/{id}/imports/` no longer carries `initiated_by`, the raw integer
user id of whoever started the import; `initiated_by_username` is unchanged. This is a
**Breaking** removal, taken without a window because it is a security fix: any project
member could read user ids from this list. Render the initiator from
`initiated_by_username`.

| | |
|---|---|
| Announced | 0.5 (removed with no window; security-critical exception) |
| Migration | use `initiated_by_username`; the user id is not available on this payload |

### Transfer target refusals unified to 400 (#4575)

`POST /api/v1/projects/{id}/transfer/` no longer answers `404` for a target user who
does not resolve; it answers the same `400` it returns for every other unusable target,
so the status code cannot be used to tell a real user id from an unknown one. The
`POST /api/v1/programs/{id}/transfer-sponsorship/` already answered `400` for these and
is unchanged on the wire. Changing an existing status code is **Breaking**; this is a
security-critical exception.

| | |
|---|---|
| Announced | 0.4 (changed with no window; security-critical exception) |
| Migration | treat `400` as "target unusable"; do not branch on `404` from these endpoints |

### `critical_path` removed from `cpm_complete` and `task_run_completed` (#4656)

The `cpm_complete` WebSocket event, the `result_summary` of the
`task_run_completed` event, and the `result_summary` of a new scheduler run as served
by `GET /api/v1/projects/{id}/scheduler-runs/` carried `critical_path`, the
uncapped list of every critical task id: about 39 KB per 1,000 critical tasks on each
recalculation, persisted in the replay buffer. All three now carry `critical_count`,
an integer, instead. Removing a field is **Breaking** by the table above, and this ships in
0.5 with no deprecation window: no web or MCP client in this repository reads the old
key, so a window would only have kept the payload bloat alive. Enterprise-side
consumers could not be checked from this repository; an integration that reads
`critical_path` from any of them must switch to `critical_count`, or read the ids
from the `schedule.recalculated` webhook payload, which keeps the full list, or, for a
program, from the program schedule read. Runs recorded before 0.5 keep their
`critical_path`, and `GET /api/v1/projects/{id}/scheduler-runs/` still returns it on
those rows, so the property stays declared on `SchedulerRunResultSummary` in the
OpenAPI schema, marked `deprecated`; runs recorded from 0.5 on omit it.

| | |
|---|---|
| Announced | 0.5 (ships in 0.5, no window) |
| Replacement | `critical_count` (integer) |
| Migration | read `critical_count`; fetch ids from the `schedule.recalculated` webhook or the program schedule read |

### Sprint retro request schema corrected (#4591)

The published request body of `POST` and `PATCH /api/v1/sprints/{id}/retro/` was
declared as the sprint write schema (`name`, `start_date`, `goal`, ...), which this
endpoint does not read (only `notes`, `team_visibility` and `action_items` are retro
fields). It is now declared as the retro write schema, so a client
generated from the OpenAPI schema loses those sprint properties from its retro request
type. No request that worked before is refused. This is a schema-declaration correction,
recorded here because the schema diff reports it as removed properties. It is a
declaration correction, not a change taken without a window.

| | |
|---|---|
| Announced | 0.4 |
| Migration | regenerate clients; send the retro fields the endpoint documents |

### No-body actions no longer declare a request body (#2870)

Eighteen `POST` actions that never read the request body (archive/unarchive a project,
close/reopen/remove-sample a program, activate/cancel/unbind-milestone a sprint,
promote a retro action item, mark-all-read, approve-estimates, auto-rank, comment
acknowledge, webhook test ping on both routes, accept/decline/revoke a suggested assignee) were published with the viewset's whole
write serializer as a *required* request body. They now declare no body, and the
request-validation `400` that was injected only because a body was declared is gone
(`activate`, `cancel` and `approve-estimates` still declare a `400`, now for a refused
state rather than a bad request). Actions that do read a body now declare the small
payload they read instead of a whole sprint, task, program or project:
`POST /sprints/{id}/close/` (`carry_over_to`/`pending_disposition`), the bulk
scope-change accept/reject (`ids`), `POST /tasks/{id}/split/` (`name`), retro-board
sticky create, retro pulse, pull-to-sprint, promote-to-milestone, load-sample, program
split and sponsorship transfer, project transfer, product-backlog and queue reorder,
and the program rollup-config and risk-policy `PATCH`. Fields those handlers already
required are now declared required. No request that worked before is refused. This is a
schema-declaration correction, recorded here because the schema diff reports it as
removed media types, statuses and properties.

The project and sponsorship transfer actions declare their user ids (`new_owner_user_id`,
`new_lead_user_id`) as `integer`, matching the roster ids below; the server also still
accepts a numeric string such as `"42"` for backward compatibility.

| | |
|---|---|
| Announced | 0.5 |
| Migration | regenerate clients; call these actions with an empty body |

### User ids declared as integers (#4293)

The four mention-group roster request bodies (`add-member` and `remove-member`, on both
the project and the program routes) declared `user` as `format: uuid`. The endpoint
resolves it as a user primary key, which is an integer, so a client that validates the
declared format could not send a real id. `user` is now declared `integer`. The server
already accepted an integer, and still accepts a stringified integer such as `"42"`, so
no request that worked before is refused. `assignee_id` on the retro carryover response
(`GET /api/v1/projects/{id}/retrospective/carryover/`) is declared `integer` for the same
reason: it always carried an integer. `deleted_by` (Trash list) and `configured_by`
(Git automation) are declared `string`, which is what they always emitted.

Changing a declared type is **Breaking** by the table above. The exception is available
because the mention-group roster schemas are new in the 0.4 line and have only appeared
in pre-release tags (the betas and `v0.4.0-rc.1`, which is the breaking-check baseline,
so the gate flags the change). It is a pre-GA declaration correction with unchanged wire
behavior, following the #4591 precedent; after `0.4.0` the same change would need a full
window.

| | |
|---|---|
| Announced | 0.4 (schema declaration corrected; wire behavior unchanged) |
| Migration | regenerate clients; send `user` as an integer id |

### `search` / `ordering` no longer declared where they were ignored (#3452)

55 operations published `search` and/or `ordering` query parameters that the
server never read: custom actions that build their own queryset (for example
`GET /api/v1/projects/{id}/export/jobs/`, `/projects/trash/`, `/tasks/search/`) and
list endpoints whose view declares no `search_fields`. A request that sent them got the
unfiltered, unsorted result, exactly as before. The schema no longer advertises them, so
a generated client drops the argument. Removing a documented parameter is **Breaking**
on paper; on the wire nothing changes. Endpoints that honor the parameters (for example
`/projects/`, `/tasks/`, `/resources/`, `/skills/`) are unchanged.

| | |
|---|---|
| Announced | 0.5 (declaration correction; wire behavior unchanged) |
| Migration | stop sending `search` / `ordering` to the listed operations; filter and sort client-side |

### API fuzz declaration corrections (#5093)

The nightly Schemathesis run drove declarations that did not match the server. Each
documented behavior that never worked or never held:

- `POST /projects/{project_pk}/tasks/{task_pk}/labels/{label_id}/` and
  `DELETE /projects/{project_pk}/tasks/{task_pk}/labels/` were published, but the
  handler for each took the other route's arguments and answered `500`. Attach is
  `POST .../labels/` with `{"label_id": ...}`; detach is `DELETE .../labels/{label_id}/`.
  Those two are unchanged and still work. The other two verbs now answer `405`.
- The workspace group routes had the same defect:
  `DELETE /workspace/groups/{group_id}/members/`,
  `POST /workspace/groups/{group_id}/members/{user_id}/`,
  `DELETE /workspace/groups/{group_id}/projects/` and
  `POST /workspace/groups/{group_id}/projects/{project_id}/` were published and answered
  `500`. Adding is `POST .../members/` (or `.../projects/`) with a body; removing is
  `DELETE .../members/{user_id}/` (or `.../projects/{project_id}/`). Those are unchanged;
  the other four verbs now answer `405`.
  Splitting the routes also renamed two generated `operationId`s: `DELETE
  /workspace/groups/{group_id}/projects/{project_id}/` is now
  `v1_workspace_groups_projects_destroy` (was `v1_workspace_groups_projects_destroy_2`)
  and `DELETE /workspace/groups/{group_id}/members/{user_id}/` is now
  `v1_workspace_groups_members_destroy` (was `v1_workspace_groups_members_destroy_2`),
  so a client generated from the schema sees those two method names change; the `_create_2`
  duplicates for the two add routes are gone for the same reason.
- `count` on the task list is no longer `required` in `PaginatedTaskList`: a
  `pagination=keyset` response has never carried it.
- Response properties the server already omits on some paths were declared `required` and
  are now optional: the task-collaboration `403` `code` (a role refusal that fires before the
  ownership check carries `detail` alone), and fields on `ProgramScheduleTask`,
  `ProjectVelocity`, `SprintPulseTrend`, `SprintScopeChangeBulkResult` and the
  external-source error bodies (`CredentialVerificationError`, `ExternalConnectionError`,
  `PinLimitReachedResponse`, `TaskLinkCredentialRequired`). The server never sent those
  keys in the omitting case; the schema overclaimed them. A client must not read them
  unconditionally.
- `GET /programs/samples/{key}/download/` declared a binary string; the body is a JSON
  object served as `application/json`, and still is.

| | |
|---|---|
| Announced | 0.5 (declaration correction; no working call changes behavior) |
| Migration | none for a client that used the documented attach/detach and group add/remove calls; read `count` as optional |

### Order-suffixed `operationId`s given explicit names (#4664)

**This is a pre-GA rename of generated method names, not a scheduled deprecation.**
Four operations shared a path-derived `operationId` with a sibling route, and the
schema generator told them apart with a numeric suffix that depended on URL
registration order. An unrelated route reorder could therefore rename a method in a
client generated from the schema. From 0.5 each carries an explicit name:

| Operation | Was | Now |
|---|---|---|
| `GET /api/v1/agents/{id}/` | `v1_agents_retrieve_2` | `v1_agents_detail_retrieve` |
| `POST /api/v1/projects/{project_pk}/import/msproject/` | `v1_projects_import_msproject_create_2` | `v1_projects_import_msproject_into_project_create` |
| `GET /api/v1/projects/{project_pk}/status-updates/{update_id}/` | `v1_projects_status_updates_retrieve_2` | `v1_projects_status_updates_detail_retrieve` |
| `GET /api/v1/reporting-lines/{user_id}/` | `v1_reporting_lines_retrieve_2` | `v1_reporting_lines_detail_retrieve` |

Paths, methods, parameters and payloads are unchanged, so a client that calls the API
directly sees no difference. No window applies: keeping the suffixed names would keep
the order-dependence that is the defect. A schema test now fails on any `operationId`
ending in `_<number>`, so the published names no longer move with route order.

| | |
|---|---|
| Announced | 0.5 |
| Wire behavior | unchanged |
| Migration | regenerate the client and update calls to the four renamed methods |

### Generated type names frozen (#4664)

**This is a pre-GA rename of generated type names, not a scheduled deprecation.** The
names of some schema components came from Python class names, so a refactor that never
touched the wire could rename a type in a client generated from the schema. From 0.5
those names are explicit. 55 components change name:

- **A doubled suffix is dropped.** `<Name>RequestRequest` becomes `<Name>Request` for:
  `AgentControl`, `Allocation`, `ApplySeed`, `BacklogItemPull`, `BulkFields`, `CeilingVote`, `DeleteUntouchedSeeded`, `MentionGroupAddMember`, `MentionGroupRemoveMember`, `NotificationPreferencePreset`, `PasswordReset`, `ProgramMentionGroupAddMember`, `ProgramMentionGroupRemoveMember`, `PromoteToMilestone`, `PurgeRun`, `SeedImport`, `SprintClose`, `SyncUpload`, `TaskCustomFieldValueWrite`, `TaskGroup`, `TaskLabelAttach`, `TaskReparent`, `TaskSplit`, `TaskUngroup`, `TimesheetReturn`.
- **A leading underscore is dropped** from: `_ActiveSprintCardSprint`, `_ActiveSprintCardVelocity`, `_BlockedUserRef`, `_BlockingTaskRef`, `_CookieRefreshResponse`, `_FlowDataIntegrity`, `_FlowPercentiles`, `_LoginResponse`, `_MentionAuthorMini`, `_MentionGroupMember`, `_OverlayInputRequest`, `_OverlayInputRoleEnum`, `_PeopleLoadCell`, `_PeopleLoadCellReasonEnum`, `_PeopleLoadPerson`, `_PeopleLoadScope`, `_PeopleLoadWindow`, `_SignalPair`, `_TeamUserSummary`, `_UserSummary`, `_UserSummaryRequest`.
  `_LoginRequestRequest` becomes `LoginRequest`.
- **An enum published twice keeps one name:**

| Was | Now |
|---|---|
| `MinProficiencyEnum` | `ProficiencyEnum` |
| `PolicyAppliedEnum` | `TaskDurationChangePercentPolicyEnum` |
| `ProgramHealthEnum` | `ScheduleHealthEnum` |
| `PublicStatusUpdateShareRagEnum` | `StatusUpdateRagEnum` |
| `RiskSlipPropagationEnum` | `SlipPropagationEnum` |
| `RollupAggregationPolicyEnum` | `AggregationPolicyEnum` |
| `UnitEnum` | `DurationUnitEnum` |
| `ValueEnum` | `PointsEnum` |

Paths, methods, field names and values are unchanged, so a client that calls the API
directly sees no difference. No window applies: publishing both names would keep the
instability that is the defect. Every enum name is now pinned, and a schema test fails
on a new unpinned enum, a repeated vocabulary or a leaked class name.

| | |
|---|---|
| Announced | 0.5 |
| Wire behavior | unchanged |
| Migration | regenerate the client and update references to the renamed types |

### `RoleEnum` replaced by `RoleOrdinal`

**This is a pre-GA break with no deprecation window, not a scheduled
deprecation.** It is listed here so the break has one place to point to.

The schema published `role` (project and program memberships) and
`default_member_role` (projects) through a closed `RoleEnum` of
`[1, 100, 200, 300, 400]`. That list ruled out the role ordinals reserved for
Enterprise custom roles, so an Enterprise installation broke the published
contract by design. In 0.4 the component is removed. Those fields, and the
project-role fields that were already bare integers (`my_role`, `max_project_role`,
the membership write `role`, and the workspace-group project grant `role`), now
reference `RoleOrdinal`: an integer from 1 to 400, described in
[Open and exhaustive enums](#open-and-exhaustive-enums) above.

Removing a component is **Breaking** by the table above, because an SDK generated
from the schema loses its `RoleEnum` type. No window applies, for two reasons. A
`RoleEnum` kept during a window would go on declaring the reserved ordinals
invalid, which is the defect itself. And no value the server sends changes: every
role that was valid before is still valid.

| | |
|---|---|
| Announced | 0.4 |
| Behavior during the window | none — the component is replaced in the same release |
| Wire values | unchanged; the Community edition still sends and accepts only `1`, `100`, `200`, `300`, `400` |
| Migration | type role fields as an integer, not as a five-member enum. Compare with `>=` against the built-in ordinals, and accept any integer from 1 to 400 |

## Held for the 1.0 API freeze

These moves are planned for the 1.0 freeze. Nothing here is deprecated yet, and each
current path keeps working until the move ships with its
[deprecation window](#deprecation-window--notice).

| Today | At 1.0 | Why |
|---|---|---|
| `/api/v1/health/retention/`, `health/retention/impact/`, `health/retention/runs/` | `/api/v1/workspace/retention/`, `workspace/retention/impact/`, `workspace/retention/runs/`, served on both paths during the window | retention policy is configuration, not health (tracked in #2844) |

## Bare-array list ceiling

:::note[Ships in 0.5]
The 2,000-row ceiling and its `X-Truncated` / `X-Total-Count` headers ship in 0.5. In 0.4 and earlier these endpoints return every row.
:::

A few list endpoints return a bare JSON array instead of a paginated envelope:
project and program memberships, project and program mention groups, and a user's
own time entries on a task. Each returns at most **2,000** rows. When more exist the
body is still a bare array, cut to 2,000 rows, and the response carries
`X-Truncated: true` and `X-Total-Count: <n>` headers. The body shape does not change,
so existing clients are unaffected. The time-entry `total_logged_minutes` always
covers every entry, not only the returned rows.

## Async endpoints: the `202 Accepted` contract

A new endpoint that queues work and returns `202` follows one shape, so an integrator can write a single submit-then-poll helper:

- The body carries `queued: true`, always. (`detail` is optional.)
- The job handle has one name per resource family and a `description` that names the endpoint that polls it. Prefer `Location` or a status URL over a bare id on new endpoints.
- There is one polling resource. A handle that nothing can poll does not ship.

Existing endpoints predate this rule and are not renamed before 1.0 (tracked with the route-shape batch in #2844). Today the handles are `import_request_id` (CSV import polls `GET /projects/{id}/import/csv/{import_request_id}/`, seed import polls `GET /programs/{id}/import/jobs/{import_request_id}/`), `run_id` (retention purge, read from `GET /health/retention/`), and `id` (project, program and workspace export jobs, which are full job resources). MS Project import returns an `import_request_id` that you find by id in `GET /projects/{project_id}/imports/` (its `status` is pending, dispatched, done or dead). Jira import returns an `import_request_id` that is only a correlation handle: it has no status resource of its own, so follow its progress through task-run events. A test fails any new `202` JSON body that omits `queued`, except the three export job resources, the `CeilingProposal` created resource and the `WebhookTestPingResponse` receipt it names; it also fails any `202` with no body outside a short pinned list.

## Surfaces with their own policy / not covered

The sections above cover the REST and WebSocket surface in the OpenAPI schema.
Other surfaces an integrator can depend on are not governed by the change classes
on this page, and several have no written compatibility promise yet. Treat the
last column as the place to look, not as a guarantee.

| Surface | Status | Where it is described |
|---------|--------|-----------------------|
| Outbound webhook payloads, headers and event catalog | Not covered by this policy. The signature headers are in the registry above | [Webhooks](/features/webhooks/) |
| Offline sync protocol | Not covered by this policy | [Webhooks, sync and sharing API](/api/reference/collaboration/) |
| MCP tool names and result shapes | The read-only server is covered for the data it returns; tool names are not frozen | [MCP server](/administration/mcp-server/) |
| Helm values contract | Not covered by this policy | [Helm values](/administration/helm-values/) |
| OSS and Enterprise extension points | Not covered by this policy | [Architecture overview](/architecture/overview/) |
| Django admin and internal management endpoints | Explicitly unstable (see the list above) | none |

A surface in this table can change in any release until it gets its own written
policy. Any such policy will be linked from here.

## Versioning approach

- The API is versioned **in the URL path** (`/api/v1/`). This is the version an
  integrator pins against.
- Within `v1`, changes follow the change-class rules above: additive changes
  ship freely; breaking changes go through the deprecation window.
- A **new URL version (`/api/v2/`) is introduced only for breaking changes that
  cannot be made additively** once the surface is frozen. Before that point,
  while TruePPM is pre-1.0, the deprecation window is the mechanism and no `v2`
  is planned.
- TruePPM follows [semantic versioning](https://semver.org/) for the product as
  a whole; the API-path version tracks the compatibility of the API surface
  specifically.

## Why this policy ships now

Two upcoming surfaces make an early, written contract worthwhile:

- The **read-only MCP server shipped in 0.4** exposes the live schedule to MCP
  clients. Integrators wiring an agent to it need to know which fields and
  computed values they can depend on across releases.
- The **MCP write surface arriving in 0.6** will let automation create and
  update work. A write client that pins against a moving target is fragile, so
  the deprecation policy above is committed to in writing before that surface
  lands — ahead of the runtime `Deprecation`-header mechanism itself, which
  will be built out before it is first needed.

Publishing the policy at beta — rather than waiting for the 0.9 freeze — means
early integrators build against a known contract from the start. The **0.9
freeze will make the v1 surface permanent**; this policy is the promise we hold
in the interim.
