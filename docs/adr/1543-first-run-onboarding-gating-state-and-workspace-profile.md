# ADR-1543: First-run onboarding is a per-workspace, admin-only server state with one rail shared by #725 and #4816

## Status

Accepted (2026-12-27)

The maintainer accepted this ADR on 2026-12-27. The notes below dated before then say
"Proposed" because that was the status when they were written.

> **Implementation status (2026-12-02, #1407):** design, plus the server half (state columns, API) on this branch. Verified on `main`
> (724d68872): there is no onboarding state, no `onboarding_completed_at`, no
> `/onboarding` route and no onboarding ADR. Two things the issue asked this ADR to
> design **already exist** and are reused rather than rebuilt: the workspace methodology
> default (`Workspace.methodology`, ADR-0107) and the sample seed
> (`POST /programs/load-sample/`; the `seed_demo_project` command that #732 named was
> retired by #3098). The user answered the three 🔴 questions on 2026-12-02 (see
> "Resolved" below); the ADR itself is still **Proposed**, not accepted.

## Context

P3M layer: **Programs and Projects** (workspace scope, one team's install). OSS.

#725 is first-run onboarding. Its design is Variation B ("Beta Onboarding.html", a setup
rail with a live preview), split into #1408 (rail shell and step routing), #1409 (step 1,
workspace profile), #1410 (step 3, invites) and #1411 (live preview). This issue (#1407)
is the architecture gate those four build on.

Since #725 was designed, three things changed underneath it:

- **The roadmap made onboarding template-first.** The 2026-09-26 pass on 0.5 says "the
  rail starts from a **project template** (#4816 previews the schedule statelessly, with a
  first P80, before anything is created)". #4816 is a Pass 3 restyle of the same
  Variation B rail with four in-page steps (choose a start, pick a template, start date
  and preview, invite) and a new `POST /templates/{id}/preview`. So #725's children and
  #4816 describe **one flow**, and without a decision they would build two state
  machines and two routes.
- **The seed moved.** `seed_demo_project` is gone (#3098). The live seed is
  `ProgramViewSet.load_sample` (`POST /programs/load-sample/`, `{sample}` with five
  bundled keys, default `atlas-platform-launch`). It is synchronous, rate-limited
  (`sample_load`), makes the caller OWNER, creates the demo persona accounts, and
  returns `{program, landing_project_id, sample_key}`, where `landing_project_id` is the
  board to land on. `GET /programs/samples/` lists the catalog with counts and digests.
- **Native mobile left the roadmap** (#3834, 2026-09-16). The installable PWA (#1393,
  ADR-1523) is the mobile story through 1.0.

What exists that the flow writes to:

- `Workspace` is a lazily created singleton (`Workspace.load()`, ADR-0081 pattern) with
  `HistoricalRecords`. `purge_workspace()` (ADR-0174) deletes the row, so a factory
  reset yields a fresh default row on next access.
- `GET/PATCH /workspace/` (`WorkspaceSettingsView`, `IsWorkspaceAdmin`: read for any
  member, write for workspace ADMIN+, `IdempotencyMixin`, audited as
  `SETTINGS_CHANGED`) already writes `name` and `methodology`. A methodology change
  already notifies projects whose effective surface moved (#3292).
- Workspace roles resolve through `workspace_role_for_user`: an explicit membership row
  wins, a superuser with no row is the implicit OWNER, everyone else is the implicit
  MEMBER. `/auth/me/` (`MeSerializer`) already calls the same helper for
  `can_access_admin_settings`.
- **"Default vocabulary" is already two separate axes.** `methodology` (ADR-0041,
  ADR-0107) is the experience preset: which tabs and chrome a project shows, resolved
  project → program → workspace under `methodology_override_policy` (default `SUGGEST`,
  so each project may override). `iteration_label` (ADR-0116) is the word for the
  iteration container ("Sprint"), with its own chain and policy. Waterfall "phases" are
  summary tasks, not iterations, so no methodology-to-`iteration_label` mapping exists
  or is needed.

## Decision

### 1. Gating: per workspace, workspace ADMIN+ only, server-held

Onboarding is a property of the **workspace**, not of a user. It surfaces only to a user
whose `workspace_role_for_user` is ADMIN or above (so the implicit-OWNER superuser on a
fresh install sees it). Invitees, members and viewers never see it, and nothing about it
is shown to them.

The server holds the state (section 4) and exposes one derived boolean,
`onboarding_required`, on `/auth/me/`. It is true only when the caller is ADMIN+ **and**
the workspace state is `pending`. The web client never re-derives it.

A factory reset re-arms onboarding for free: `purge_workspace()` deletes the singleton,
and the recreated row starts `pending`.

**Upgrades.** The migration that adds the state backfills an existing `Workspace` row to
`completed` when any live Project or Program exists, and leaves it `pending` otherwise.
(As built, an install that has projects but no `Workspace` row also gets the row created,
as `completed`; see the As-built amendment.) On a fresh database with no projects there is
no row at migration time, so nothing is created and the lazily created row starts `pending`. Creating projects outside the rail does **not**
resolve the state; an admin of such an install dismisses it in one click (section 3).
The hosted-demo seed path (the `load_sample_project` management command that replaced
`seed_demo_project` in #3098, run by the Helm `demo-reset` CronJob, ADR-0658) marks the state `completed`
explicitly, so demo visitors are never routed into setup.

### 2. Resumability: the server stores the stage, the client stores nothing

The flow has three **stages**. The server persists which stage the admin is on, so
leaving and returning (another tab, another device, after a session expiry) resumes on
the same stage. Each stage writes its real data when the admin presses Continue, so a
resumed stage shows saved values read back from the API, not a client draft:

| Stage key | What it writes on Continue | Through |
|---|---|---|
| `workspace` | `name`, `methodology` | existing `PATCH /workspace/` |
| `first_project` | a project, by one of: template apply (#4816), sample load, blank create, MSP import | existing endpoints (section 5) |
| `invite` | zero or more invites | `POST /workspace/invites/bulk/` and the shareable link (#1410); see the As-built amendment |

Sub-steps inside a stage (#4816's template picker, then start date and preview) are
client state and are not persisted. Resuming lands at the start of that stage; #4816
already requires that a failed apply keeps the entered name, start and calendar, which
is the same in-memory state.

**"Skip for now"** on the invite stage is not recorded as a separate fact. Finishing the
flow with zero invites is simply completion, and whether invites exist is derivable from
the invite table, so storing a "skipped" flag would add a column nothing reads.

**"Set up later"** (leaving the whole flow) sets the state to `dismissed`. A dismissed
workspace no longer redirects, and Settings → General shows "Resume setup", which sets it
back to `pending` on the stage it was left on. `completed` is terminal.

### 3. Routing: a dedicated `/onboarding` route, outside the app shell

- `/onboarding` is a full-page route under `RequireAuth` and **outside** `ShellGate` /
  `AppShell`: the rail is the chrome (#1408), and #4816 already specifies "four steps
  inside the page, not a modal". A modal over the shell would mount every shell query
  behind it on an empty workspace, which is the catch-all-mock crash class in
  `CLAUDE.md`, and it would put the rail's focus trap inside another one.
- The redirect fires **only on the authenticated landing (`/`)**, when
  `onboarding_required` is true. A deep link (an invite acceptance, a shared URL, a
  notification) is never hijacked, and a non-admin is never redirected.
- `/onboarding` for a non-admin, or for a workspace that is not `pending`, redirects to
  `/`.
- **Finale hand-off.** "Open my workspace" sets the state to `completed` and navigates to
  the project the `first_project` stage produced: `landing_project_id` from
  `load-sample` (or the program overview when it is `null`), the project a template
  apply or blank create returned, or `/` as the fallback.

### 4. Data model and API

Columns on the `Workspace` singleton, not a new model: the row is already the one place a
factory reset clears, and `HistoricalRecords` already records who changed what and when,
so no `*_by` column is added.

- `onboarding_state`: `pending` | `dismissed` | `completed`, `db_default="pending"`
  (migration rule 8: an old pod writing `HistoricalWorkspace` during a rolling update
  must not hit NOT NULL).
- `onboarding_stage`: `workspace` | `first_project` | `invite`,
  `db_default="workspace"`.
- `onboarding_completed_at`: nullable timestamp, set once on the first transition to
  `completed` and never overwritten.
- The backfill `RunPython` from section 1, using `apps.get_model` (migration rule 3).

`GET/PATCH /api/v1/workspace/onboarding/`:

- Permission `IsWorkspaceAdminStrict` (ADMIN+ on **every** method, reads included; a
  member has no use for the detail and gets `onboarding_required: false` from
  `/auth/me/`) plus `IsNotTokenAuthenticated` on writes, as ADR-1460 did for capability
  writes: no API or MCP token completes or reopens setup.
- `PATCH {stage}` moves between stages, and `PATCH {state}` performs a transition. The
  server owns the transition table: `pending → dismissed | completed`,
  `dismissed → pending`, and nothing out of `completed` (400 `onboarding_completed`).
- Idempotent by value: repeating a transition returns 200 with the stored state and the
  original `onboarding_completed_at`. Completion is a conditional update
  (`state != completed`), so two admins finishing at once record one timestamp.
- `IdempotencyMixin`, and an `AuditEvent` (`SETTINGS_CHANGED`) on `dismissed` and
  `completed`, not on every stage move.
- Not board-scoped, so no `broadcast_board_event()`.

Profile fields (#1409): `name` and `methodology` already exist and are written through
`PATCH /workspace/`. **No new endpoint and no new serializer is needed for step 1.**
Team size and industry are not collected and not stored (Q1, resolved 2026-12-02).

### 5. Methodology and default vocabulary

Step 1's methodology control writes `Workspace.methodology`. That is the whole mapping:
new projects pre-fill from it (`resolve_new_project_methodology`), and each project can
override it later because the default policy is `SUGGEST`. Step 1 does **not** change
`methodology_override_policy` and does not touch `iteration_label`.

The design's hint "Sets default vocabulary" over-promises: the setting changes which
views a project opens with, and the iteration word stays "Sprint" either way. #1409
should say what happens, for example "Sets which views new projects start with. You can
change it per project later."

### 6. The `first_project` stage and the seed contract (#732, #4816)

The stage offers the starts #4816 lists, plus #732's sample data:

1. **From a template** (recommended, per the roadmap): #4816's picker, then
   `POST /templates/{id}/preview` (stateless CPM dates and P50/P80), then the existing
   atomic template apply (ADR-0789).
2. **Explore with sample data**: `POST /programs/load-sample/` with a sample key. The
   client must not apply its default 30 s timeout (the endpoint documents seconds of
   synchronous work), and it handles the documented 400 and 409. The loader creates the
   demo persona accounts; the stage says so before the admin confirms, and the existing
   "Remove sample" action is the way back out.
3. **Blank**: the existing project create.
4. **Import**: the existing MSP import.

#732's data guarantees (PERT on summary tasks, three closed sprints, an active sprint
linked to a milestone) are properties of the bundled fixture, verified by the seed's own
tests. This ADR does not restate them.

**Live preview (#1411).** The preview is presentation, never source of truth (ADR-0599):

- Before a start is chosen, it shows the typed workspace and project name over an empty
  board.
- On the template path, it renders `POST /templates/{id}/preview`'s response: the same
  server-computed dates and P80 a real apply would give. No client-side schedule math.
- On the sample path, it renders the catalog entry (`GET /programs/samples/`) before the
  load and the real seeded board after it.

The "Riverstone Hospital" mini-board in the design is not a bundled sample and has no
data source. See 🔴 Q3.

### 7. Mobile: responsive web inside the PWA

There is no native target. At compact width the rail collapses to a top progress
indicator and shows one stage per screen, with #4816's 52 px primary buttons. Onboarding
is online-only: every stage is a server write, and ADR-1523's offline surface (shell
precache, My Work snapshot, outbox) deliberately does not cover it. Offline, the route
shows the shell's offline state instead of queuing setup writes.

## 🔴 Questions for the user: resolved 2026-12-02

The user answered all three on 2026-12-02, each as recommended. The ADR status stays
**Proposed**: the answers resolve the questions, they do not accept the ADR.

- **Q1: drop both.** Step 1 collects only workspace name and methodology, which
  `PATCH /workspace/` already writes. Team size and industry are neither asked nor stored,
  and no column exists for them. #1409 builds one step with two controls, not four.
- **Q2: one flow, three stages.** `workspace`, `first_project`, `invite`: one state
  machine and one `/onboarding` route, owned by this ADR. #4816's choose-a-start, template
  picker and preview are sub-steps inside `first_project`, with template the recommended
  start ahead of sample data. #4816 builds stage 2's body and the preview endpoint, not a
  second rail.
- **Q3: typed names over an empty board, then server data only.** No hard-coded client
  fixture. This narrows #1411.

The original questions and recommendations are kept below for the record.

1. **Team size and industry: store them, or drop them from step 1?** Nothing in the
   product reads either value. There is no telemetry (a self-hosted install never phones
   home), no default derived from them, and no report. Storing them adds two columns and
   a questionnaire whose answers go nowhere, and asking for "industry" on a self-hosted
   install reads like data collection. **Recommendation: drop both selects from #1409,
   and store neither.** If a real consumer appears later (a template recommendation keyed
   on industry, say), add the field with that consumer.
2. **One rail for #725 and #4816: confirm the three-stage shape.** The roadmap says the
   rail starts from a template, and #4816 restyles Variation B with four steps and no
   workspace step. **Recommendation: one flow, one state machine and one `/onboarding`
   route, owned by this ADR. Three stages (`workspace`, `first_project`, `invite`), with
   #4816's choose-a-start, template picker and preview as sub-steps inside
   `first_project`, and template the recommended start, ahead of sample data.** #1408's
   three-step tracker stays as designed, and #4816 builds stage 2's body and the preview
   endpoint rather than a second rail. #4816's "Empty workspace start" frame for a
   non-admin, or for an admin after onboarding, stays a separate empty state on `/`, not
   this route.
3. **#1411's live preview before anything exists.** The design shows a populated
   "Riverstone Hospital" board while the admin is still typing, and no sample or
   template produces it. Rendering it would mean either a hard-coded client fixture
   presented as if it were the admin's data, or fetching a whole sample file to draw a
   thumbnail. **Recommendation: section 6. Show the typed names over an empty board until
   a start is chosen, then render server data only (the template preview, or the sample
   catalog and seeded board).** This changes #1411's build list, so #1411's issue body
   needs the correction before it starts.

### Decided here, open to override

- **Upgrade backfill** (section 1): an existing install with any project or program never
  sees onboarding, and an empty upgraded install does.
- **Who**: workspace ADMIN+, not OWNER only. That matches who may already write `PATCH
  /workspace/`, and an owner who delegates setup to an admin should not be the bottleneck.
- **Server-side stage**, not client storage. Setup is a shared workspace fact. Two admins
  see the same stage, and an API or MCP reader can see whether setup finished.

## Alternatives Considered

| Alternative | Why not |
|---|---|
| Per-user "has seen onboarding" flag | Re-shows the flow to every invitee and every new admin, which the issue rules out, and splits a workspace fact across user rows. |
| Gate on "no projects exist" (computed, no column) | Cannot express dismissal or resumption, and flips back to "first run" when the last project is deleted. |
| Client-only step state (`localStorage`) | Lost across devices and on a private window, invisible to a second admin, and against API-first: whether setup finished would not be a server fact. |
| A separate `WorkspaceOnboarding` model | A second singleton to keep in step with the first, and one more thing `purge_workspace()` must remember to delete. The columns are few. |
| Modal over the app shell | Mounts the shell's queries over an empty workspace, nests focus traps, and contradicts #4816's in-page rail. |
| A new workspace-profile endpoint for step 1 | `PATCH /workspace/` already writes `name` and `methodology`, with RBAC, idempotency, audit and the methodology surface notice. |
| Mapping methodology onto `iteration_label` | They are separate axes by design (ADR-0107, ADR-0116). Waterfall phases are summary tasks, not iterations. |
| A native compact layout | Native mobile is off the roadmap through 1.0 (#3834). |

## Consequences

- #1409 shrinks to a web step over an existing endpoint with two controls (name and methodology); Q1 dropped team size and industry.
- #4816 and #1408 must not each build a rail. Q2's answer is the contract both read.
- #1411's scope changes (Q3), and its issue body needs a dated correction.
- #1410's shareable invite link is a new unauthenticated entry point, a trust boundary
  this ADR does not design. #1410 must run `threat-model` before implementation.
- An install whose admin creates projects before ever opening `/` sees the rail once on
  next landing, and dismisses it in one click.
- The sample path creates the demo persona accounts in a real workspace. That is the
  existing "Load demo data" behavior, now one click from first run, so the stage has to
  say so.

## Implementation Notes

- Affected packages: api (state columns, migration, endpoint, `/auth/me/` field), web
  (route, guard, rail and stages), docs (a getting-started page and an administration
  note on resuming and on the upgrade backfill). Not mcp.
- Migration: yes, `workspace` app. Two `AddField` with `db_default` and one nullable
  timestamp, then the `RunPython` backfill. Reserve the number with
  `scripts/wt reserve migration workspace`.
- API changes: `GET/PATCH /workspace/onboarding/` (new route, so
  `tests/apps/access/test_route_table_invariants.py` and the role-route matrix apply), and
  `onboarding_required` on `/auth/me/`. Regenerate `docs/api/openapi.json` and update
  `packages/web/src/api/types.ts` by hand.
- Tests (pytest): ADMIN+ can read and write, while MEMBER and VIEWER get 403 on every
  method and implicit-OWNER superuser passes; token writes are refused; the transition
  table, including the 400 out of `completed`; idempotent completion keeps the first
  timestamp; the backfill with and without existing projects; `onboarding_required`
  true only for ADMIN+ on a `pending` workspace; a factory reset re-arms it.
- OSS.

### Durable Execution

1. Broker-down behavior: none. Every onboarding write is a local, synchronous row update.
2. Drain task: none.
3. Orphan window: none.
4. Service layer: `workspace/services.py::set_onboarding_state()` and
   `set_onboarding_stage()`, which own the transition table.
5. API response: synchronous 200.
6. Outbox cleanup: none.
7. Idempotency: by value, plus `IdempotencyMixin`.
8. Dead-letter: none. `load-sample` and template apply keep their own semantics.

### AI-review (2026-12-02)

- Whether setup finished is a server fact (`onboarding_state`), readable over the API.
  Nothing about it lives only in the client.
- Agents cannot drive setup: writes refuse token authentication (section 4). MCP stays
  read-only and needs no onboarding tool.
- The live preview renders server-computed values only (section 6), so no schedule
  number exists that an agent could not also read.

### Enterprise-check (2026-12-02)

**OSS**, 0 findings. Setting up one self-hosted workspace is what a single team needs
before it can run anything. Nothing here coordinates programs or enforces org policy.

### Threat model: the shareable invite link (#1410, 2026-12-02)

STRIDE over the one new unauthenticated entry point, `POST /workspace/invites/accept/link/`.
The design choice that removes most rows: redeeming a link **creates no account and no
membership**. It queues an ordinary email-bound `WorkspaceInvite` at Member, issued in the
link creator's name, so the existing accept path (email fixed by the invite, proven by
delivery) stays the only way an account is made.

| Threat | Mitigation |
|---|---|
| Spoofing: link-holder claims someone else's address (pre-registering it ahead of their SSO login) | No account is created from the link; the address is proven by the emailed accept link |
| Elevation: link grants a role | No `role` column; always Member (`WorkspaceRole.MEMBER`), whoever issued it; a role in the body is ignored |
| Tampering / guessing the token | `secrets.token_urlsafe(32)` (256 bits), SHA-256 at rest, shown once at issue |
| Repudiation | `invite_link_created` / `invite_link_revoked` audit verbs; each redemption is `invite_sent` with `source: link` and the link id |
| Information disclosure: which addresses have accounts | One `202` body whether or not a mail went out; one `400` for every dead link |
| Information disclosure: token in logs | Token travels in the POST body, never a path or query; the web reads it from the URL fragment, which no server receives |
| Denial of service / email bombing | 7-day expiry, 50-redemption cap, 10/min per-client throttle, the edge auth rate limit (route sits under `invites/accept/`), and an address with a pending invite or account costs no mail and no redemption |
| Lingering authority | One live link; reissue revokes; the link dies when its issuer is deactivated or demoted below Admin, and the credential security sweep revokes it with the issuer's invites |

Residual: anyone holding a live link can make the server mail an invite to an address they
choose, up to the cap. That is the feature; the cap, the throttle and revocation bound it.
Recorded as `threat-model — 0 findings` against the implementation (the design table above
is the output, not a defect list).

### As built (amendment, 2026-12-02)

The decision above stands; the implementation differs from the text in these places.

- **Invite stage.** Section 2 says the stage uses the existing `/workspace/invites/`. It
  does not only: it adds `POST /workspace/invites/bulk/` (idempotent per address,
  serialized on the `Workspace` row so concurrent identical requests cannot double-invite),
  a `WorkspaceInviteLink` model, `GET/POST/DELETE /workspace/invite-link/`, and the public
  unauthenticated `POST /workspace/invites/accept/link/` analyzed in the threat model
  above. The web reads the link token from the URL fragment on `/join`.
- **Audit.** Two new `AuditEventType` values, `invite_link_created` and
  `invite_link_revoked`; redemptions and bulk invites reuse `invite_sent` with a `source`.
- **Backfill (sections 1 and 4).** Migration 0034 also creates the `Workspace` row, as
  `completed`, when an install has projects or programs but no row, so such an upgrade
  never sees setup.
- **Leaving setup.** The web clears `onboarding_required` in the cached `/auth/me/` before
  leaving `/onboarding` on a non-pending state or a 403, so a stale cache cannot bounce the
  user back (a redirect loop with `/`).

### Template preview endpoint (amendment, 2026-12-24)

Section 6 names the preview; this records its contract.

`POST /project-templates/{id}/preview/` takes `{start, calendar?}` and returns the CPM
dates of every row, the project finish, and P50 / P80 / P95. It is a compute, not a job:
synchronous, no outbox, no stored run, no broadcast.

- **One row builder.** `build_structure_rows` turns a document into unsaved tasks and
  links. Apply saves them; the preview schedules them through the converters and the
  write-back mapping the recalculation uses. An unsaved `Project` carries the start and
  the calendar, so calendar inheritance and the data date resolve as they would for the
  real one. It has no program, even for a program template: the web creates the project
  outside any program, so it inherits the workspace calendar, not the program's. A
  caller that creates inside a program with its own calendar must name that calendar to
  preview its dates. Dates, float and criticality are equal, and a test holds them so
  against the web's create and apply payloads.
- **Percentiles agree up to sampling noise.** A run's seed covers its task ids, and a
  real project's ids are new. The preview's ids are derived from the template and row, so
  the same request repeats its answer. Making the two draws equal would mean reseeding
  every existing project's forecast.
- **No range, no percentile.** When every run would finish on one day, the percentiles
  are null and `forecast_diagnostic.reason` carries the run endpoint's own code. The run
  endpoint repeats the CPM finish as its P80 there; the preview leads with the P80, so
  the same number would read as a confidence nobody computed.
- **Who.** Anyone who can see the template. Applying takes Admin on the target project,
  and any signed-in user may create a project and own it, so visibility is the gate.
  Restricting project creation later must restrict this too.
- **Bounds.** The CPM slot, then the simulation slot; the run count is the most the server
  admits; 20 a minute per account. It stays in the request transaction, so a token's audit
  row commits with it, at the price of a database connection held while it computes.
- **Templates now carry three-point estimates.** Without them no template could ever
  produce a P80. They are a property of the shape, as durations are (ADR-0789 section 1).
  A range still waiting for approval in the source project is left behind, and applied
  ranges arrive approved. The structure version stays 1: the keys are optional, and an
  older document simply has none.
- **`origin`** on the gallery row (`trueppm`, `workspace`, `program`) backs the picker's
  source filter. `source_kind` cannot: a workspace admin may publish as `community`.

The starters that ship with the product carry single durations, so on a fresh install the
preview has CPM dates and a reason, not a P80, until they are given ranges.

### The `first_project` stage (as built, 2026-12-24)

- **Failed template apply.** Creating the project and applying the template are two
  requests. If the apply is refused or fails, the web deletes the empty project it just
  made (a soft delete) and keeps the typed answers. If that delete fails too, the message
  names the project and the next attempt removes it. An apply that has not reported after
  60 seconds is treated as still running: the project stays and setup moves on.
- **Skip for now.** The stage can be skipped, like the invite stage, and nothing records it.
- **Hand-off.** The project to open at the end lives in the page. After a reload on the
  invite stage it is gone, and finishing goes to `/`.
- **Live preview.** Mini-board cards show the server's critical flag and float. There is no
  "on track" word, because the server gives no such verdict for one task.

### The compact layout (as built, 2026-12-24)

Section 7, for every width at which the rail is hidden (below `lg`).

- **Strip.** One bar segment per stage, the stage's name and "Step N of 3". Sub-steps of
  `first_project` do not move it, because the server does not hold them.
- **Footer.** The content scrolls between the strip and the footer. A `sticky` footer would
  cover the field a keyboard user has just reached (WCAG 2.4.11). Under 30rem of height,
  the page scrolls as one instead.
- **Preview step.** The preview stacks below the form, so its finish date is repeated above
  the "Create project" button.
- **Offline.** The page shows a line of its own rather than the shell's banner, whose
  "edits sync when you reconnect" is about the outbox. No setup write enters the outbox.

### As built (amendment, 2026-12-27)

Checked against the code on acceptance.

- **Redirect (section 3).** It fires on `/` and also as the default landing after sign-in
  (`postLoginLanding`). A safe `next` deep link still wins, so no followed link is taken over.
- **Starter estimates (#4816).** The note above that the shipped starters carry single
  durations no longer holds. Their leaf tasks carry three-point ranges, with most likely
  equal to the planned duration, so the preview returns a P50 and P80 and the CPM dates do
  not change. Migration `projects.0213` refreshes existing installs: an unapplied starter
  is rewritten in place, an applied one gets version 2, and a retired, unpublished,
  replaced or edited one is left alone.

### On Acceptance

- [x] `python3 scripts/adr-accepted-issue-sweep.py --adr 1543`, and record the count
      (#1407, #1408, #1409, #1410, #1411 and #4816 at least). Run 2026-12-27: 837 open
      issues scanned, 0 flagged for review. The sweep reads open issues only, and #1408,
      #1409, #1410, #1411 and #732 are closed.
- [x] Rewrite #1409 (Q1, and the hint copy), #1411 (Q3) and #4816 (Q2) with a dated
      correction note. Posted 2026-12-27 as a comment on each issue.
- [x] Update #732's closing comment pointer from `seed_demo_project` to
      `POST /programs/load-sample/`. Posted 2026-12-27 as a follow-up comment.
