---
title: Roadmap
description: What's shipped, what's underway, and what's planned through 1.0.
---

TruePPM is pre-GA and is built part-time. Through 1.0 we aim for a point release roughly **every 10–12 weeks** — we would rather publish a cadence we can hold than one that slips every cycle.

**This roadmap stops carrying dates after 0.5, deliberately.** 0.4 is the first release we have asked anyone to run a real project on. What those people report should set the order of everything after it — which is why the [0.4 beta period](#the-04-beta-period) sat between the first beta and the start of 0.5, and until we have heard from them, a dated plan past 0.5 is a forecast built from our own assumptions and published at a precision we have not earned. We would rather say so than fill the gap with numbers.

**Two things shape every decision past 0.6**, added 2026-09-23: we increasingly plan TruePPM's own development inside TruePPM itself — a real, adversarial workload for the scheduling engine and the MCP surface, not a demo — and we build for two kinds of worker on the same plan, not one replacing the other. AI augments a delivery team; it does not remove the PM, the Scrum Master, or the person the plan is actually for. So the roadmap holds two things to the same bar: the plan a human runs day to day, and the grounded, citable, refusable facts an agent acts on beside them. Work that serves neither waits in Unsequenced until real usage — ours or a self-hoster's — asks for it specifically.

- **0.5** carries a two-week delivery window whose target is the midpoint. The window says when in that fortnight the tag gets cut — it is not a claim that we are confident to ±7 days.
- **0.6** is named and scoped, but carries no date.
- **Everything beyond 0.6** sits under **Direction** below: committed in intent, uncommitted in position, unassigned in time. The full backlog lives in [GitLab](https://gitlab.com/trueppm/trueppm/-/issues).

Version numbers still appear past 0.6 where another page declares against one. Past 0.6 they record how work is currently sequenced in the tracker — a **sequence, not a schedule**.

## Shipped

:::note[What "Shipped" means here]
A version appears in this section once the release line reaches **the maturity that
version promises** — for 0.4, the first `beta` tag. Alpha prereleases on the way to
that milestone do not move it up.

0.1, 0.2, and 0.3 each promised an alpha and arrived as one (`v0.1.0-alpha.1`,
`v0.2.0-alpha.1`, `v0.3.0-alpha.1`), which is why they are listed here without the
line ever leaving alpha. 0.4 promises a beta, so it moves here at `v0.4.0-beta.1`
and not before — see [how the 0.4 line is numbered](#how-the-04-line-is-numbered).

Everything under this heading is in `main` and tagged. Anything that is not is under
[Underway](#underway) or [Planned](#planned), and the docs pages that describe it
carry a "Ships in 0.X" banner until the release lands.
:::

### 0.1 — first OSS release (alpha: May 2026)

Foundation for self-hosted, scheduling-first PPM. Everything below is in `main` and tagged.

| Surface | What landed |
|---------|-------------|
| Scheduling | Critical Path Method (CPM) engine (4 dependency types, calendar-day lag snapped to working days, cycle detection), Monte Carlo risk analysis giving P50/P80/P95 finish-date confidence bands, auto-reschedule on every write, sub-100ms in-browser drag preview via a TypeScript CPM worker (calendar-approximate — fixed Mon–Fri week; the authoritative server CPM reconciles exact dates on commit). A Rust/WASM CPM engine ships as a conformance reference validated against the Python engine in CI (ADR-0015); it is frozen and not wired into the browser. The decision on its fate (#4743, ADR-1573) is to retire it: the crate is planned for removal after the 0.5 tag, and the TypeScript drag preview stays the only client-side engine |
| Schedule view | Custom canvas Gantt with critical path, milestones, unscheduled gutter, drag-to-reschedule, dependency editing UX (#249), design polish parity (#248) |
| Agile | Board / Kanban (5-column, swimlanes, WIP-overload), Sprints workspace (header + goal + milestone link + cadence + backlog + burndown + capacity + velocity + retro), multi-team Sprints lens, sprint header buttons (#299) |
| Hybrid bridge | Velocity feedback loop (`VelocitySuggestion` model, ADR-0065) — sprint velocity suggests revised CPM durations non-destructively |
| Contributor surface | "My Work" page — flat task list across projects with planned/estimated date disambiguation |
| Risk | Risk Register tab — probability × impact scoring, lifecycle states, task links (#174), CSV export (#222) |
| Methodology | Waterfall / Agile / Hybrid preset driving tab visibility |
| Data exchange | MS Project import/export via REST API — no in-app UI yet, inbound task-sync webhook |
| Platform | REST API, 5-role role-based access control (RBAC), real-time WebSocket, offline sync (WatermelonDB-compatible), application shell, project settings RBAC UI (#144) |
| Operations | Helm 3 chart, Docker images, PyPI publish path for `trueppm-scheduler` (#301) |

### 0.2 — settings, administration & consolidation (alpha: May 31, 2026)

A broad consolidation release — the settings/administration platform, program foundations, board and schedule depth, and the first import/export migration path. Shipped as the **0.2.0-alpha.1** pre-release (tagged May 31, 2026), with `trueppm-scheduler` published to PyPI at **0.2.0a1**. Everything below is in `main` and tagged. 0.2 is an alpha release — there is no separate stable 0.2.0. The release line stays alpha through 0.3, and 0.4 is planned as the first beta — arriving directly as `0.4.0-beta.1`, with no alpha step in between (see [how the 0.4 line is numbered](#how-the-04-line-is-numbered)).

- **Settings shell** — Workspace / Program / Project scope switcher with General, Members, Groups & teams, Roles, Methodology, Workflow, Notifications, Access, Integrations, and lifecycle pages on real APIs
- **Program entity (OSS)** (#502) — container for related projects with rollup KPIs, cadence, and cross-project risk policy; program backlog with epic/feature/story/task item types and proposed→pulled→archived lifecycle (#733 #737 #739)
- **Import / export** — MS Project import/export UI (#68); CSV/Excel import (#111) is sequenced for the 0.4 beta, MPXJ `.mpp` (#128) for 0.6, and risk-register CSV import (#223) shipped at 0.3
- **Board depth** — card weight, bulk actions, full-text search, swimlane grouping, activity feed, PDF export, board zoom, real-time per-card sync
- **Schedule UX** — continuous zoom, drag-to-pan, drag a backlog card onto the timeline, per-task WebSocket date deltas
- **Sprint workspace**, recurring tasks, custom/fractional work hours, overallocation warnings
- **Durable execution** — outbox dispatch hardening, Beat heartbeat, dead-letter alerting, retention purge with UI editor and purge log, Idempotency-Key support, webhook sequence numbers
- **Integrations & notifications** — Git-aware tasks (#637), Slack webhook (#638), email notifications (#639), notification dispatcher + preference matrix
- **Packaging** — `trueppm-scheduler` published to PyPI at 0.2.0a1 (Development Status remains Alpha)

### 0.3 — the agile team (alpha: Jun 28, 2026)

**For the Scrum Master and the self-managing developer.** Close a sprint and the bound milestone's forecast is rewritten from the team's real velocity; merge a PR and the card moves and the dates shift — an agile board as good as the one you have now, with a CPM schedule quietly underneath.

Shipped as the **0.3.0-alpha.1** pre-release (tagged Jun 28, 2026), with `trueppm-scheduler` published to PyPI at **0.3.0a1**. Everything below is in `main` and tagged. The release line stays alpha through 0.3, and 0.4 is planned as the first beta — arriving directly as `0.4.0-beta.1`, with no alpha step in between (see [how the 0.4 line is numbered](#how-the-04-line-is-numbered)).

- **First-class sprint model** — a real sprint *container* (goal, capacity, start/end, burndown) with **state-aware planning and closed views** (sprint-goal + advancing-milestone bridge banner, capacity preflight, carryover preview, sprint outcome cards, retro snapshot), not a board with date columns; auto-computed velocity with a forecast *range*; WIP-overload signal
- **Sprint sovereignty** — mid-sprint scope changes require a deliberate, audited decision; velocity stays a team metric and is never auto-exposed as a management gauge; retro action items flow into the next sprint's backlog
- **The bridge demo** — promote a sprint commitment to a schedule milestone, and sprint velocity forecasts that milestone's finish as a P50/P80 band around its CPM date, with no copy-paste between tools
- **Agile depth** — task-type taxonomy, epic/initiative hierarchy, dual backlog, Product Owner role, acceptance criteria, sprint planning / forecast / grooming views
- **Hybrid foundation** — governance-class / delivery-mode model, parent rollup engine, agile-aware Monte Carlo, Kanban delivery mode
- **Sample projects + universal JSON import/export** (epic #613) — agile / waterfall / hybrid demo data with the bridge wow preloaded
- **The v2 interface refresh** — the navy/sage design system, a single unified app-shell bar (ADR-0134) with a ⌘K command palette, grouped methodology-adaptive view tabs, a context bar with presence and live health drill-through, role-based landing, and a context-aware "+ New" shipped alongside the agile-team features rather than as a separate release. The tracking epic (#1163) stays open past 0.3, though — it also carries the Risks-view redesign (filters/matrix/rollup), Gantt dependency hover-to-trace, task-detail drawer-to-full-page expansion, warm empty/first-run states, and the entitlement-aware Portfolio rollup gate, which are sequenced as conformance work through 0.7

### 0.4 — the self-hosting PM's beta (beta: Sep 15, 2026; stable: Oct 31, 2026)

**For the project manager whose schedule lives on their own infrastructure — and TruePPM's first beta release.** The headliner is a read-only MCP (Model Context Protocol) server: point any MCP client (Claude Desktop, Cursor, Zed) at your self-hosted instance and ask real questions of the live schedule — critical path, a non-mutating Monte Carlo what-if, sprint status — all computed by the CPM engine, never guessed by a model, never leaving your box. That is the principle we call [**computed, not guessed**](/architecture/overview/#computed-not-guessed), and it is the spine of the MCP launch and of everything AI-facing that follows it. Because a beta is judged in its first five minutes, 0.4 is also where TruePPM becomes trivially evaluable: a hosted read-only demo, a one-command trial path, and read-only share links that let a schedule travel beyond its own instance — the evaluation story that stands in for a mobile app until the installable PWA lands in 0.5. And it lands the production foundations the self-hosting community expects at beta: SSO login federation, OpenTelemetry observability, a published rate-limiting and API-stability contract, and a coexistence-first inbound Jira pull so a team can adopt without abandoning the tools they already use. Time capture and in-app baselines move up from 0.5 into this release, because a PM cannot pilot a schedule they can't baseline or log time against. And the largest single body of work in the cycle is none of the above: it is the polish, accessibility, and refactoring pass described at the end of this section — the difference between a demo and a beta.

Shipped as the **0.4.0-beta.1** pre-release (tagged Sep 15, 2026), with `trueppm-scheduler` published to PyPI at **0.4.0b1**. Everything below is in `main` and tagged. 0.4 is the first beta — the release line leaves alpha here and hardened under further `beta.N` tags and two release candidates before the **0.4.0** stable release (tagged Oct 31, 2026), with `trueppm-scheduler`, `trueppm-mcp` and `trueppm-api` published to PyPI at **0.4.0** (see [how the 0.4 line is numbered](#how-the-04-line-is-numbered)).

#### How the 0.4 line is numbered

0.4 is the first beta, and it arrives as one — the first tag on the line **is**
the beta. There is no `0.4.0-alpha.N` step:

| Tag | What it means |
|---|---|
| `v0.4.0-beta.1` … `beta.9` | **The first beta.** Feature-complete for 0.4, in production-shaped hardening (Sep 15 – Oct 18). |
| `v0.4.0-rc.1`, `rc.2` | Release candidates (Oct 20, Oct 26). |
| `v0.4.0` | **Stable** (Oct 31, 2026). |

`trueppm-scheduler` publishes a companion tag per artifact in PEP 440 normalized
form — `scheduler-v0.4.0b1` — following the `scheduler-v0.3.0a1`…`a3` history.

Hardening lands under further `beta.N` tags rather than ahead of the first one.
Leaving beta is a **quality judgment, not a date**, so the number of beta tags is
deliberately open-ended, and "0.4, the first beta" throughout these docs names the
milestone rather than any single tag. The judgment has written criteria, a target
window, and a scope rule for what a `beta.N` tag may carry — see
[the 0.4 beta period](#the-04-beta-period).

One spelling to avoid on the way to a candidate: `0.4.0-beta-rc.1` — a
plausible-looking "candidate for the beta" — is **invalid under PEP 440**, so it
would fail the PyPI publish outright; and under SemVer 2.0.0 it sorts *after*
`0.4.0-beta.1`, inverting the intended meaning, because the `rc` rung of the
alpha → beta → rc ladder sits after beta by construction. Go `beta.N` → `rc.N`.

#### The 0.4 beta period

**Closed Oct 31, 2026, with the `v0.4.0` tag.** 0.4 is the first TruePPM release we advertised, and the first we asked anyone to run a real project on. So before 0.5 development started, the line ran a **beta period**: a stretch of time given over to what beta users actually hit, rather than to the next release's features. It was a phase of the 0.4 line, not a version of its own. Its target close was Oct 15, two weeks from the beta being advertised with `v0.4.0-beta.5` (Sep 29). It did not hold: the beta period closes on a state, not a date, and on Oct 15 the state was not met.

**Why the date slipped.** Four more betas followed `beta.5`: `beta.6` (Sep 30), `beta.7` (Oct 9), `beta.8` (Oct 15, the original target day) and `beta.9` (Oct 18). The cycle moved from "can it run a real project" toward "is it safe to run one", and the work since mid-October was mostly hardening and security:

- **Access control and data exposure** — invite role ceilings are enforced at accept, resend, and demotion; pending workspace invites are revoked on off-boarding; dependency-cycle errors no longer reveal tasks the caller cannot read; SSO verified-email auto-link is refused onto superuser, staff, and workspace Owner and Admin accounts.
- **Data integrity** — cross-project dependency edges fan their events and cascades out to the successor project, and a bulk edit that would create a cross-project cycle is refused instead of returning a 500; retro saves apply as a diff rather than delete-and-recreate.
- **Scheduling correctness** — a milestone closed on a non-working day is shown at the end of that day.
- **Supply chain** — `pip` 26.2.2 or later is required in the api and mcp images, asserted at build time, and a run of dependency bumps cleared the vulnerability scanner.
- **API contract** — enums are published open by default, and project roles are published as a banded integer.

None of this adds a feature. Each item is the kind of defect the beta exists to flush out, and shipping `0.4.0` with them open would have defeated the point, so the date moved rather than the bar.

**How it closed.** Two release candidates followed the last beta: `v0.4.0-rc.1` (Oct 20) and `v0.4.0-rc.2` (Oct 26). The final candidate soaked for five days and was promoted to `v0.4.0` on Oct 31. A `beta.N` or `rc.N` tag carried fixes, hardening, documentation, and the launch items already described under 0.4, and nothing from 0.5. The period was set to close when all of these held:

- no open issue reported by a beta user blocked installing, upgrading, or running a real project, and none had been opened in the last week; and
- the upgrade path from the advertised beta tag (`v0.4.0-beta.5`) to the closing tag had been exercised end to end, following the published [upgrade notes](/getting-started/upgrade/); and
- the final release candidate had soaked for a few days with no new blocking reports.

A beta that ends on a date instead of a state is not a beta.

:::tip[SSO is not an enterprise feature]
Basic single sign-on has been part of the **OSS core** since 0.4. The carve-out line is one sentence:
**log in via your own IdP → OSS; provision, deprovision, and govern accounts from a directory →
Enterprise.** Point TruePPM at Keycloak, Authentik, Zitadel, Okta, Auth0, Microsoft Entra ID,
Google, GitLab, or GitHub with a built-in preset — or at any other standards-compliant OIDC
provider (Authelia, for example) via Generic OIDC — and your whole team logs in through it — no
plugin, no paid tier. The enterprise edition earns its price on identity *governance* (SAML 2.0,
SCIM, LDAP/AD directory sync, enforced org-wide SSO), not on the login screen. See [SSO Is Not an Enterprise Feature](/overview/sso-is-not-enterprise/) for
the full carve-out and a dated comparison against the open-core competition.
:::

:::note[Computed, not guessed — the AI contract]
Every AI-facing feature on this roadmap is one capability with four parts, maturing together
across releases rather than as scattered line items:

- **Compute** — engine-calculated answers, never a model's guess: the deterministic engine
  (shipped) and the read-only MCP server (**0.4**).
- **Cite** — a server-side derivation the agent quotes: the provenance graph (#1058, **0.4**).
- **Refuse** — the engine rejects any change that breaks the plan's rules, identically for
  humans and agents: feasibility refusal is in the engine today; agent **plan mode** —
  `dry_run` proposals answered with verdict + impact, committing nothing — lands at **0.5**
  (#1813), and the committing write path at **0.6** (#1062).
- **Reproduce** — every answer and refusal is attributable and re-derivable: the Phase-0
  agent-action audit foundation (hash-chained record + `audit_verify`, [ADR-0112](/architecture/decisions/)
  Accepted) **lands with this beta** and is already in `main`; a signed answer stamp follows at
  **0.9** (#1065).

See [Computed, not guessed](/overview/computed-not-guessed/) for the full principle.
:::

- **Read-only MCP server** *(headliner)* (#503 #504 #603) — point any MCP client (Claude Desktop and the like) at your self-hosted instance and ask real questions of the live schedule: critical path, a non-mutating Monte Carlo what-if ("slip this task three days — when do we ship?") with feasibility surfaced over the MCP tool (#1663), sprint status and velocity, the risk register, and My Work. Every answer is computed server-side by the same CPM/Monte Carlo engine the UI uses — never an LLM guess, never leaving your box. This is the principle we call [**computed, not guessed**](/architecture/overview/#computed-not-guessed), and it is the spine of everything AI-facing on this roadmap. A token carries a read-only `mcp:read` scope and must be a **personal** token — project- and program-scoped tokens are rejected on the MCP surface, so a token cannot read more than the person who minted it (#1712). What a given answer may include is then governed by the existing signal-audience ladder, which is what keeps sprint internals private. Read-only by design; agent plan mode (`dry_run` proposals — verdict + impact, nothing commits) follows at 0.5, and committing write tools are deliberately held to 0.6. The server's registry manifest is complete and submission to the MCP registries and client directories is a launch-day step (#1485, tracked on #2271), so TruePPM becomes discoverable from the agent ecosystem, not just from PPM searches
- **Core-flow delight** (#1666) — repair the primary schedule editing loop so the beta feels finished: a working drag-to-link affordance between tasks and Enter-to-add-row on the schedule, the two interactions an evaluator hits in the first minute
- **Basic single sign-on (OIDC / OAuth2)** — point TruePPM at your own identity provider and your whole team logs in through it. Nine built-in presets (Keycloak, Authentik, Zitadel, Okta, Auth0, Microsoft Entra ID, Google, GitLab, GitHub) plus Generic OIDC for any other standards-compliant provider, such as Authelia. Self-hosted, login-only, no directory required — the federation a self-hoster expects as table stakes, not behind a paywall. The org identity-*governance* layer (SAML 2.0, SCIM provisioning, LDAP/AD directory sync, enforced org-wide SSO) stays in the enterprise edition. [**SSO is not an enterprise feature**](/overview/sso-is-not-enterprise/) — the positioning page makes that line explicit and compares it against the open-core competition (#1483)
- **OpenTelemetry observability** (#707–#710) — opt-in OTLP export for traces and metrics across Django, Celery, Channels, the DB layer, and the scheduler engine. Telemetry leaves the box over OTLP only; Prometheus-native stacks scrape it through an [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/) prometheus exporter, not a first-party `/metrics` endpoint — one deliberate, opt-in egress with no always-on scrape surface. Plug TruePPM into your existing Grafana/Jaeger/Tempo stack with no custom exporter work
- **API rate limiting &amp; stability contract** (#1080) — published per-endpoint rate limits with standard `Retry-After` headers, a documented deprecation policy, and a stability tier so integrators know what they can rely on across releases
- **Client-ready PDF** (#1436 #1437) — a basic Gantt-with-critical-path schedule export from day one (the rich reporting suite lands at 0.8)
- **Read-only share links** (#1486) — a tokenized, expiring, revocable public link to a schedule or board view: the PDF is for the meeting, the live link is for the follow-up. Read-only projection, rate-limited, with a workspace-level switch to disable public sharing entirely. This is how a self-hosted schedule travels beyond its own instance; the 0.6 shareable roadmap builds on the same token mechanism
- **Try before you install** (#1487) — a hosted read-only demo instance with the sample projects (and the bridge wow) preloaded, plus a one-command trial path leading the getting-started docs. The evaluation story starts here, not at the Helm chart
- **Inbound Jira, coexistence-first** (#1418 #1419 #1420 #1421 #1422 — the web + API slice of umbrella epic #1394, which stays open until its mobile connect leg, #1423, lands at 1.0) — a one-way, personal, read-only Jira → TruePPM card pull into My Work, **on demand by default, continuous if you opt in**: connect your own Jira account (Cloud or Data Center / Server) once, and each pull brings your assigned issues in beside your native tasks so contributors never double-enter. A **Check for new items automatically** switch on the connected card (#3104) turns that on-demand pull into a continuous one — off by default, per connection and per person, checking the source roughly every 15 minutes and pausing itself on a connection that needs reconnecting. Run TruePPM alongside Jira and get the CPM forecast without asking the team to switch first (distinct from the full one-time migration import, which lands at 0.6). Paired with a minimal computable Jira import (#1664) — an offline **Export → XML** upload from Jira Server / Data Center, one import per file and no live connection, that turns issues into a CPM-schedulable network — and a write-parity + cycle guard (#1665) that validates any agent- or importer-generated task graph before it touches the schedule
- **Offline hardening** — WebSocket event replay/resync, sync conflict detection, calm offline states
- **Time capture and the weekly timesheet** *(pulled forward from 0.5)* (#1415) — a live running timer on any task, inline quick-log from My Work, and a keyboard-fast weekly cross-project timesheet grid with a submit-week marker. All of it is already in `main`. This is the *capture* half of the actuals story and it lands with the beta because a PM evaluating TruePPM on their own infrastructure needs actuals from day one; manager approval, non-project time categories (PTO, admin, training), and the earned-value feed remain a separate, later track at 0.5 (#100), and EV-lite itself at 0.8
- **Baselines you can capture in the app** *(pulled forward from 0.5)* (#1864) — in-app baseline capture and management on the Schedule, a baseline-vs-current comparison as a table in the task drawer, plus activity rows that name what actually moved when a baseline drifts. The `Baseline` model has been in the product since 0.1; 0.4 is where capturing and managing one stops requiring the API. The planned-vs-baseline **ghost-bar overlay on the Gantt is deliberately out of 0.4** and lands at 0.5 ([ADR-0376](/architecture/decisions/)), as do structured rebaseline reasons and change control (#101)
- **Settings and administration depth** (#2266 #2319 #2320 #2115 #2109 #2021) — help text with a docs link on every setting across Workspace, Program, and Project; a filter box on the settings rail with individual sections indexed into ⌘K; guided Email/SMTP provider setup; a live telemetry-export health card so an operator can see whether OTLP is actually flowing; and an instance-wide MCP kill switch. A self-hoster administers TruePPM from the UI, not from a settings file
- **Findability off-project** (#1557 #1940 #2102 #2103) — the ⌘K palette grows cross-program global search, recent items, and People; an in-chrome project switcher works from anywhere; the programs directory gets search and sort. Global search no longer silently truncates at the first API page
- **Phases as first-class schedule rows** (#1753 #1754 #1755) — an explicit `is_phase` field with a first-class "Add Phase" action, rollup hardening that blocks a direct status, estimate, assignee, or time log on a phase row, and phase-in-a-sprint promoted from a warning to a hard block
- **External-stakeholder registry** (#1658) — a program-scoped list of non-member people (client contacts, email-only) a PM can fold into program-stakeholder pings, extending the `@program-stakeholders` auto-group so it reaches external stakeholders as well as Viewer-role members. The two are resolved **additively but kept separate**, never unioned ([ADR-0264](/architecture/decisions/) §2): an external stakeholder has no user account, so they receive email only and never produce an in-app notification row — which is also what stops internal thread content leaking to a client contact
- **Board viewability overhaul** (#1457) — fixed-width, horizontally-scrollable board columns replace the shrink-to-fit grid, with a sticky two-tier column-header/phase-lane grid, column collapse-to-stub, phase-lane focus mode, and a consolidated worst-offender card badge, so the board a team lives on all day is easy to scan and orient on real projects, not just small demo ones
- **Security hardening** (#1717 #2246 #2247 #2248 #3456 #3457 #3598 #3581 #3510 #3511 #3436 #3438) — per-account login lockout layered over the IP-only throttle (which a distributed credential-stuffing attempt walks straight past), a dedicated JWT signing key separate from `SECRET_KEY` with a global session-invalidation lever, a genuine session-only sign-in behind "Remember me", and explicit auth-cookie `SameSite`/`HttpOnly` pinning. Two more endpoints get the scoped throttle their siblings already had instead of falling through to the unscoped per-user default: invite-resend, closing the unenforced email-bomb bound (#3598), and the project burn read (#3581). It also closes several more places a **revoked** member is still treated as present: the weekly program-health digest keeps emailing them program names, health bands, and drill-through links (#3456), the seed exporter writes them into the export roster so an export → import round trip silently restores their access (#3457), the teams roster still counts them (#3511), and their notification list keeps naming projects and tasks with only the snippet redacted (#3510). Reviving a previously revoked membership no longer erases the revocation record it should retain (#3436), and membership creation now reads the caller's role ceiling inside the same transaction as the write it guards, closing a race the locked `partial_update` path already closed (#3438). Revocation that holds on the write path but leaks on a scheduled email, a roster count, or a revival is not revocation
- **Operator on-ramp pack** (#2217) — a tested backup and restore runbook, a Helm values reference with sizing guidance, and per-release upgrade notes. The chart shipped at 0.1; this is the documentation that makes running it in anger reasonable
- **Multi-arch images — `linux/amd64` + `linux/arm64`** *(moved up from 0.5)* (#3407) — every published `api` and `web` image, on GHCR and the GitLab Container Registry, is a signed multi-arch manifest from `v0.4.0-beta.4` on. Apple Silicon, AWS Graviton, and Raspberry Pi hosts pull the native image with no emulation and no `platform:`/`nodeSelector` override; Cosign signs the manifest index itself, so `cosign verify` succeeds regardless of which platform resolves, and each per-platform image carries its own CycloneDX SBOM attestation (verify against the platform digest — see [Deployment](/administration/deployment/))
- **CSV / Excel import** *(pulled forward from 0.5)* (#111 → #743 #746) — a three-step wizard (upload → map columns → confirm) with fuzzy header auto-detection, WBS indent detection, and row-level errors that never block the rows that parsed cleanly. Most plans that could be running on a CPM engine are sitting in a spreadsheet, and an evaluator who cannot get their own data in never reaches the part of TruePPM worth evaluating. MS Project XML has been an import path since 0.1; this is the one the other 90% need. The one-time Jira migration import (#627) lands at 0.6, alongside the top-10-tool breadth
- **A tested scale envelope** (#2391) — a published statement of what this software has actually been measured to hold: tasks per project, dependency edges, concurrent users and WebSocket connections, Monte Carlo iterations at the task ceiling. Measured off-CI on documented hardware, with each ceiling naming the constraint that sets it, and with what is *untested* stated rather than implied. A beta that invites you to put a real program on your own hardware owes you a number
- **In-product feedback** (#2392) — a report-a-bug entry in the user menu and in ⌘K that opens the tracker with the version, edition, build SHA, and route already filled in. It is a **link, not a beacon**: nothing is transmitted by rendering it, the context travels in a URL you can read and edit first, and an operator can repoint it at their own tracker or remove it entirely. A beta with no path from "this is broken" to an issue we can read produces silence and misreads it as success
- **Provenance and the audit foundation** (#1058, #1805) — the *cite* and *reproduce* halves of the AI contract, both landing with this beta and already merged to `main`. **Provenance** (#1058) gives every computed date, float, and P80 the server-side derivation an agent cites, so an answer is explainable, not asserted. The **agent-action audit foundation** (#1805, [ADR-0112](/architecture/decisions/) Accepted) records every agent read and every verdict — actor, decision, engine version — in a hash-chained, `audit_verify`-checkable log, with an `identity`/`policy` refusal taxonomy from day one; it makes *computed, not guessed* reproducible rather than merely claimed. An **agent-oversight panel** in the admin UI (#2020) surfaces that record to humans — what agents did, what was refused, and why — so oversight is something a team can see, not just something that was recorded. The rest of the AI-native foundation — a local natural-language query layer (#1060) and a bring-your-own local-model adapter (#1061) — moves to 0.6, after the decision &amp; forecast memory it reasons over lands at 0.5, keeping the beta focused on its MCP and evaluation headliners

#### Beta hardening — the unglamorous majority of 0.4

The feature list above is the smaller half of this release. By volume the 0.4 cycle is a
polish, accessibility, and refactoring pass: roughly **1,500 issues closed** across about
**2,350 commits** since the 0.3 tag, of which fixes, a11y work, refactoring, tests, and
tooling substantially outnumber new surface — around 380 `feat:` commits against roughly
1,930 across `fix`, `test`, `refactor`, `docs`, `chore`, `ci`, and `perf`. That is deliberate. 0.4 is the first release
we ask anyone to run a real project on, and a beta earns that by being *finished*, not by
being *large*. Six standing audits — UX, accessibility, voice-of-customer, red-team,
settings, and security — fed the queue rather than a feature backlog.

0.4 is also the first release to publish a **[tested scale envelope](/administration/sizing/#tested-envelope)** (#2391): measured
capacity per dimension, the issue that sets each ceiling, and an explicit list of what
was *not* tested. A beta that invites people to put a real program on their own hardware
owes them a number rather than silence — including the number that is currently
unflattering. In 0.4 a project stays comfortable in the Schedule view to roughly
**2,000 tasks** (about 1,000 on 0.4.0-beta.1, before PostgreSQL's JIT compiler was turned
off, #3829), bounded by what the Schedule pays to load a whole project. Raising that
ceiling is scheduled work on #3383 in the **0.5** milestone — keyset pagination (#3381), a
slim projection (#3382), and splicing remote edits instead of re-fetching (#2341) — and the
path toward 100,000 tasks also runs through the scheduler's span guard (#3830), worker
memory (#3831), and a first measurement of the browser at scale (#3832).

- **Accessibility remediation** (#1685 #2202 are the axe-gate infrastructure issues; the
  remediation itself ran across the release) — focus traps across roughly seventy dialogs,
  drawers, and popovers,
  44px touch targets on the board and schedule surfaces, contrast fixes in both light and
  dark themes, live-region announcements for route changes and async writes, and keyboard
  operability on the Gantt, board, and outline. Crucially, **axe assertions now run inside
  the Playwright job** across an expanded set of routes and in dark and mobile variants, so
  the pass ratchets instead of decaying. The formal end-to-end WCAG 2.1 AA audit is still a
  0.9 GA-hardening item; this is the remediation that makes that audit survivable
- **Refactoring and complexity reduction** (#2081) — a sustained program against the
  worst-offender functions in both the API and the web app, driven by SonarCloud cognitive
  complexity and CodeQL maintainability findings. No behavior change, and every batch ships
  with its tests: the point is that the 0.5–1.0 feature work lands on a codebase that can
  absorb it
- **Quality gates** — five additions to CI, of two kinds. The difference matters, because
  a job that cannot fail a pipeline is not a gate no matter what it is named.
  **Blocking a merge:** a Helm chart deploy smoke test on a real `kind` cluster (#2279),
  which runs on any change to the chart or to CI and has already caught a real deploy
  regression (the web nginx upstream mismatch, #2283); an OIDC handshake against a live
  Keycloak (#2274) on any change to the SSO app; and deployable images built from the
  commit under test (#2284), so the Helm drill runs HEAD's chart against HEAD's code
  rather than the last released tag. **Nightly:** API fuzzing
  against the live OpenAPI schema (#2121) runs on the nightly schedule with
  `allow_failure: true`. That is deliberate — a fuzz case is a triage signal, and letting
  one red a schedule shared with dependency and coverage runs would train everyone to
  ignore it. Mutation testing on the scheduler (#2282) ran nightly in 0.4, over the
  beachhead modules `models.py`, `derive.py` and `cli.py`, with a score floor on the
  nightly, and moves to a weekly run in 0.5; the CPM and Monte Carlo core is outside that set, and that scope limit is
  recorded as a [known issue](/overview/known-issues/) with its expansion tracked on #2468
- **Correctness fixes** — several hundred, concentrated in the surfaces an evaluator touches
  first: the schedule drawer and Gantt interaction model, board and sprint state, the
  settings shell, time capture, exports, and the offline and reconnect paths

## Underway

From 0.3 onward each release **lands one primary persona** — it ships the feature that turns that persona from interested into advocate — while the hybrid agile/waterfall bridge deepens underneath. The sequence expands by org scope: an agile team first, then the field PM, the people who staff the work, the product owner, and finally the program that ties projects together. Everything here is OSS; portfolio governance stays in the enterprise edition (below) and is intentionally absent until after 1.0. Only 0.5 carries a date; the persona ordering past 0.6 is a sequence we intend, not a schedule we have committed to.

### 0.5 — plan & people (target: Jan 18 – Feb 1, 2027)

**For the resource manager — and anyone who has to staff a plan, whether the workers are people, or people and AI agents.** The tool warns you'd put someone at 130% *before* you save the assignment, not six weeks later from a burned-out engineer — and the same allocation model takes its first step toward treating an AI agent as a schedulable resource, because for software teams "who does the work" now spans both. Resource allocation and the hybrid human/AI first cut share one engine seam (a worker profile on the resource), so they land together as one story rather than two features. The installable PWA below is TruePPM's mobile story — through 1.0, not only for this release (see [the note under 0.6](#06--open--portable-no-date--next-after-05)) — so the milestone concentrates on the staffing charter instead of opening a greenfield native platform alongside it.

0.5 was re-triaged against this charter (#2558). The one-time Jira migration, two-factor authentication, the AI query layer, the agile-team refinement backlog, and the deeper half of the hybrid engine work moved to 0.6; part of the release is deliberately left unallocated, for 0.4 reports that arrive after the beta period closes. 0.5 was re-dated on 2026-09-26. Its original Nov 11 – 25 window counted from the first beta tag, as if 0.5 development started the day 0.4 went to beta. In practice the weeks after an advertised first beta go to the people running it. The window now counts from the [close of the 0.4 beta period](#the-04-beta-period): about ten to twelve weeks of work, plus the year-end holidays. The beta period closed on Oct 31, 2026, 16 days after its Oct 15 target, so on 2026-10-31 the window moved by two weeks, from Jan 4 – 18 to Jan 18 – Feb 1, 2027. What remains in scope is the staffing charter, the PWA, and MCP plan mode — and, added 2026-09-05 as a third headliner, the **project status update** (#3425): the report every PM writes on Monday, assembled from numbers the engine already computes. A PM asked to pilot a schedule in the 0.4 beta cannot report on it today, and no other item in the milestone closes that gap.

A second pass on 2026-09-26 read the same scope through the questions the platform exists to answer — *what work is to be done, what has been completed, and what is my schedule and financial risk* — because those three are what any team built on top of TruePPM asks of it, whatever its vocabulary for the work. The staffing charter, the status update, plan mode, and the PWA already serve them. The pass changed four items at the margin and added one: the worker profile is now a **non-human resource profile** with agents as its first instance; the i18n decision takes **record-type vocabulary** into scope; onboarding starts from **project templates**; and the **cost model** (#754) moves up from 0.8, because the release answered schedule risk in full and financial risk not at all — nothing between the actuals feed and 0.8's EV-lite put a rate on a resource or a budget on a project. The builder-facing pieces that would follow from that lens — attached record types, a per-workspace manifest, tenancy — are deliberately *not* in this release; they are earned by a real team's use, not designed ahead of it.

- **Installable PWA** *(moved from 0.4)* (#1393) — a full installable progressive web app with an offline-capable shell: add to home screen on iOS or Android, time-entry and board reads work without a signal, and a reconnect banner syncs queued writes when connectivity returns. This is the mobile story through 1.0 — a native app is now conditional on what real users report (#3834) — and the 0.4 beta uses the hosted read-only demo as its evaluation story instead
- **Push-notification foundation** (#2132) — service-worker push with a per-user opt-in lands alongside the PWA shell. Its first payload is agent **refusal alerts** — the oversight panel's signal, carried to the phone — and the same plumbing becomes the *approval remote* when the 0.7 change-request queue lands: approve or decline an agent's proposed change from your pocket, projected impact attached
- **First-run onboarding** *(moved from 0.4)* (#725) — a guided setup rail that walks a fresh install from empty dashboard to a running project with real tasks and a schedule: project creation, first task, team invite, and a live-preview mini-board. The rail starts from a **project template** (#4816 previews the schedule statelessly, with a first P80, before anything is created) — a named task list with dependencies and three-point durations, scheduled on the working calendar you choose — so the first schedule appears in the first session rather than a blank Gantt; a template is also the unit a team hands to the next team doing the same kind of work. The full GA-polish pass happens at 0.9; this is the on-ramp that lets a self-hoster be productive in the first session

- **The redesigned shell becomes the default** *(added 2026-10-31)* (#4758) — the first pass of the new navigation shell (a rail of at most five items, a status slot, per-context tabs) is already in `main` behind the `shell_v2` flag ([ADR-1298](/architecture/decisions/)), and the current shell is still the default. The full-page **Work** list (#4756) followed it behind the same flag. The design review gates now check against WCAG 2.2 and a cap on navigation items (#4764). 0.5 builds the rest behind the flag, then makes the new shell the default and either removes the old one or keeps it behind an opt-out for one release, as that decision's ADR settles. The rest of this item ships first:
  - **A home for each role** (#4755) — `/home` opens the page that fits the signed-in person, worked out on the server from their role and assignments and overridable in settings, plus a Monte Carlo view. A **contributor home** (#4768), a **PM home** with the forecast and its S-curve up front (#4769), a **resource manager home** opened from a "Capacity view" setting rather than inferred from a role (#4770), and an **executive home** that shows one program at a time, with a switcher among the programs the viewer can see (#4771)
  - **Numbers that say where they came from** (#4760, #4767) — every headline metric on those homes is one server-computed value with its `as_of` time and its definition, and the P50 / P80 / P95 come from the Monte Carlo result itself. A shared chart layer (S-curve, step burn, heat palette, risk zones) draws them the same way on every page
  - **New destinations** — a **People** capacity heat map limited to the viewer's own programs (#4761), a workspace **Agents** page, with agent refusals delivered to the Inbox (#4757), a **program decision log** where the owner records each decision's expected impact (#4772), and a phone **quick-log** sheet for time entries (#4762)
  - **The pages inside the shell** (#4763, design pass #4801) — a second design pass over Schedule, Board, the Overviews, and Settings, plus shared page conventions, with one implementation issue per screen: Schedule (#4796), Board (#4797), Project Overview (#4798), Program Overview (#4799), Settings (#4800), and the shared primitives they draw on (#4802). The Schedule and Board first-open complaints (#4501 #4502 #4503) are folded into those passes; the Agents page gains pause, capability-scope, token-revoke and verified-log depth (#4814), and the program Decisions tab gains outcome recording and a link from a decision to the baseline it changed (#4815)
  - **Workspace capability toggles** (#4888) — an admin hides whole domain areas per workspace, with the hidden state exposed as a server fact so web, API, and MCP clients agree
  - **Two fixes for the current shell** that ship now rather than waiting for the default to change: hairline borders that render solid black instead of faint (#4765), and a timesheet that shows its empty state to a user who has assigned tasks (#4766)
- **Why is this task critical** *(added 2026-11)* (#4889) — the answer to the question every PM asks of a red bar, computed on the server rather than reconstructed by eye. A bounded, provenance-stamped **driving chain** for a task comes back in one call over the API and MCP, with summary edges expandable (#4891); the task panel renders it, sprint-safe, with a copy-as-text action (#4892); and the scheduler gains a rendering-neutral graph export of nodes, edges, float and driving flags (#4894) that the chain and later diagrams share. The topology diagrams for the docs shipped first (#4893). A whole-project network diagram is deferred and carries no milestone
- **Resource allocation** (#489 #741 #744 #747) — partial (e.g. 60/40) assignments per person per project, against a committed-capacity ceiling
- **Pre-commit conflict warning** (#330 #4806 #4807) — over-allocation surfaced before the booking is confirmed (a dry-run verdict with a per-resource ceiling, #4806), plus a stateless 90-day "what if we hire one more" capacity model that books nothing (#4807)
- **Hybrid human/AI scheduling — the shared seam** *(co-headliner)* (#1836) — the first step toward representing AI agents as first-class *resources*, for software teams whose work now runs across people and agents. A **non-human resource profile** on the resource carries throughput, concurrency, and review capacity (its web surface is #4808, and the engine-side question of overlay versus first-class resource model is decided in #4748), extending the resource-allocation model above; an AI agent is its first instance, but the profile is deliberately not agent-shaped — a machine, a rig, or a crew has the same three numbers, and the seam is designed so it holds them without a second model. This is the engine seam the two headliners share, which is why they land together. The rest of the first cut moves to 0.6, beside the engine depth it belongs with: separating **effort** (work content) from **duration** (elapsed time), so an agent's throughput and round-the-clock availability no longer have to masquerade as an 8-hour human day (#1835), is engine work in the Python engine (the Rust/WASM engine is planned for removal after the 0.5 tag, so it will not carry this change) and is cheaper done alongside sub-day scheduling (#1838) than split across two releases. The **team-owned review-gate read** (#1834) — which surfaces when a team's own review queue, not authoring, has become the bottleneck — follows with it. That queue signal is a team signal by design: team-owned, opt-in to roll upward, never a management surveillance surface ([team ownership is not surveillance](/overview/team-ownership-not-surveillance/))
- **Project status update** *(headliner, added 2026-09-05)* (#3425) — a PM-chosen RAG, a written narrative, and a snapshot of the computed facts captured at post time: milestones with baseline variance, CPM finish vs baseline, P50 / P80, top risks, completed and slipped counts, open decisions. An immutable record with a server-frozen snapshot (#4803), a composer and history on the project Overview (#4804), every project's latest update on the program Overview (#1596), a one-page PDF and a read-only share render over the 0.4 share-link token (#4805, #1200, #147). The narrative is human-written in this release; the generated draft (#370) stays at 0.8 and drafts from the same snapshot. Single-project status is OSS; report builders, scheduled delivery, and cross-program packs are the Enterprise half, per ADR-1048 (proposed)
- **Timesheet depth** (#100) — the governance half of the actuals story, on top of the capture and weekly-grid surface that ships at 0.4: manager approval through a reporting line (#4811, #4812), non-project time categories (PTO, admin, training), and the earned-value actuals feed, with actuals captured alongside the allocation they belong to. Copy-last-week prefill (#1950) and a narrow-viewport weekly grid (#1949) round it out
- **Cost model — the financial half of risk** *(moved up from 0.8, added 2026-09-26)* (#754; engine #4809, web #4810) — a budget on the project, a current rate on the resource (one rate, no history — date-effective rate cards are an enterprise-edition feature), and actual cost as time entries × rate. The engine then emits a **P80 cost beside the P80 date**: the Monte Carlo prices each sampled duration at the rate of the resource doing it, in the Python engine (the Rust/WASM engine has no Monte Carlo). This is what turns "you will be three weeks late" into "three weeks late and this much over" — the sentence the status update above reports, the dollar delta plan mode below carries beside its date delta, and the input the program rollup's `cost_variance` and `budget_utilization` KPIs have been declaring without a source. Labor cost leads, and recording non-labor spend (rentals, cloud, licenses, agent token bills) as fixed or expense costs follows in this release (#4905); the broader non-labor cost model stays with #2557 at 1.0, and the full PV/EV/AC surface stays at 0.8 as EV-lite. The cost summary also gains CPI, EAC, ETC, VAC and TCPI with unambiguous labels (#4852), every cost figure carries its derivation and provenance (#4848), a resource manager can set rates through a narrow rate-editor grant (#4849), the weekly digest gets a cost line governed by an explicit visibility rule (#4850), and two decisions are settled first: the earned-value basis (#4853) and who may see the program cost rollup (#4851)
- **Baseline change control** (#101, #4813) — structured rebaseline reasons and a change-control trail over the in-app baseline capture and comparison that ships at 0.4, so a rebaseline records *why* and not just *when*: a required reason, an impact preview, and an immutable change-control trail
- **i18n framework decision** (#728, moved up from 0.9) — decide string externalization while the UI surface is still small; the self-hosting community is heavily international, and retrofitting extraction gets more expensive every release. The decision takes **record-type vocabulary** into scope alongside language: the nouns for project, task, resource, baseline, and program are a first-class namespace that a workspace can override — a job shop calls a project a *job* and a task an *operation*, a plant calls a program an *outage* — through the same mechanism a translation uses, so the two never need reconciling later. Translations themselves can follow after GA
- **Decision & forecast memory** (#1059) — rebaseline reasons, scope-change decisions, and retro actions become a structured, queryable store, so the team — and any agent reasoning over the plan later — has the *why* behind every change, not just the what (cross-program calibration of that history stays enterprise)
- **MCP plan mode — the agent dry run** *(headliner, pulled forward from 0.6)* (#1813) — the safest slice of the agent write path, shipped a release early because it commits nothing: an agent submits a **proposed** change over MCP with `dry_run` and the engine answers with the verdict, the constraints that fired, and the projected schedule impact — new critical path, date deltas, and, with the cost model above, the cost delta — or a feasibility refusal with its derivation. The same call answers the question every team asks before it says yes to new work — *if we take this on, what happens to everything we have already promised?* — which is why it is the one item in this release that serves the agent story and the human one with a single surface. The *refuse* verb reaches the write side with zero mutation risk, gated by the **same rulebook as human writes** (sprint sovereignty, phase locks, graph validation) — no agent side door. Builds on the 0.5 agent service accounts (#1811), **agent-as-audited-actor** identity scoping (#1063 — extends the 0.4 audit foundation with a capability-scoped actor identity ahead of the write path), and the audit foundation already in `main`; the committing write surface, engine-as-referee enforcement, and standing subscriptions complete the path at 0.6
- **Scheduler engine hardening and credibility gates** (epic #4749, #3988) — the scheduler engine module has been decomposed into an `engine/` subpackage, landed on `main` and shipping with this release (#4550), and CPM and Monte Carlo output will be checked against an independent mathematical oracle (hand-computed networks, textbook CPM examples, analytically derived percentiles) that is extended to milestone late dates and floats (#4275; on networks with progress inputs, #5221) and whose refusal list is closed (#4684), because the cross-engine check (`wasm:test` plus the Python-side `scheduler:snapshot-regression`) proves the two engines agree with each other, not that either is correct. Around it: a cross-version result-stability corpus (#4686), a per-release conformance and benchmark report (#4685), benchmarks at 100 to 5,000 tasks (#4230), a mutation score on the engine core with its own 0.90 floor (set from two complete nightly runs scoring 91.0%), starting with the calendar arithmetic and dependency graph while the CPM passes and Monte Carlo stay unmutated (#2468, #4687), a post-recompute invariant self-check with counters (#4689), an audit that the API never reimplements engine math (#4688), the decision to retire the Rust/WASM engine, planned for removal after the 0.5 tag (#4743), and a forecast-versus-actual capture contract so P50/P80/P95 can be calibrated against outcomes (#4747). The defect fixes the oracle surfaced (for example #4740 #4702 #4539, and the what-if boundary reversals #4819 #4820) ship with it. No new scheduling features. Raising the supported task envelope toward 50,000 (#3825 #3824) and the scale ceiling work behind the published envelope (#3827) belong to the same credibility story
- **Scheduler library contract** *(added 2026-12)* — what a program that embeds `trueppm-scheduler` can rely on. A versioning and deprecation policy for the library will be decided, including whether it keeps sharing the platform's version number (#4169). The library will settle one rule for unknown fields in a project document, which today are rejected on a task and silently dropped elsewhere (#5029). `derive_value` will report a result that is missing tasks as a library error rather than a bare `KeyError`, and will either reject a stale result or document what one returns (#5025), and errors from reading a project document will name the field and task at fault (#5028)
- **Evaluation story and calibration** — five recorded sessions with real PMs before the freeze, because the persona-calibration ledger has no real-user entries yet (#4509); a canonical demo story of import, CPM, risk, an MCP question, and an executive report (#4263); and demo fixes so the seeded Program Overview and landing screen show the product rather than an empty state (#4505 #4506)
- **The docs site in the product brand** *(added 2026-11)* (#5144) — this documentation site will move from near-stock Starlight styling to the look of trueppm.com: navy and sage color tokens in light and dark, the product typefaces served from the docs origin, a distinct treatment for version-status callouts, and a reworked landing hero. The change is styling; the sidebar and page structure will stay as they are
- **Operational and security hardening sweep** (label `0.5-hardening`) — Monte Carlo moved off the request thread into Celery (#2273), a PgBouncer pooling path (#2275), separate heavy and light Celery queues (#2276), WebSocket origin validation and frame caps (#1729), mandatory email verification (#1732), and the Viewer-tier exposure fixes (#1726 #1727). Individually small, collectively the difference between a beta and something a team can run in anger
- **Deep CPM-aware bridge** (#372) — live finish-date forecast and incremental CPM recompute, reconciling sprint capacity with the schedule
- **Durable execution (ADR-0080)** — default workflow backend, workflow versioning, transactional mobile sync upload
- **Fully cloud native — basic HA in the OSS core** (#3408) — operator-managed in-cluster HA PostgreSQL with automatic failover and WAL archiving (#3403), replicated Valkey with Sentinel and a CI failover drill (#3404), one application Secret contract with an ExternalSecret template and rollout-on-rotation (#3405), and zero-downtime rotation of every application key (#3406). Multi-arch images moved up to 0.4 (#3407). External managed datastores stay fully supported; cross-region and DR remain Enterprise
- **System Health operator UI** (#691) — the dead-letter requeue/drop write actions shipped in 0.4; 0.5 adds idempotent requeue (a repeated requeue returns the workflow already started, and the record stays `dead` until the workflow marks it `retried`) and the workflow read endpoints; rich outbox metrics and subscriber breakdown follow at 1.0

## Planned

### 0.6 — open & portable (no date — next after 0.5)

**For the team switching off another tool — and the builder who wants to drive TruePPM from code or an AI agent.** Get your data in, get it out, and automate it from anywhere.

:::note[Native mobile left this roadmap on September 16, 2026]
Until then, this section listed a native Android app as a 0.6 co-headliner and called it "a
hard commitment … it cannot slip again", with iPhone and iPad parity following at 1.0. We have
withdrawn that commitment (#3834). No user of the 0.4 beta has asked for a native app yet: the
case for one rested on personas we modeled, not on reports from people running TruePPM, and
the field-work scenario that motivated offline schedule editing is one we have since judged a
poor fit for this product. The need that remains — logging time in seconds from a phone, and
hearing about a real blocker without being spammed — is what the 0.5 installable PWA and push
notifications are built for. The server-side offline sync protocol stays (the WASM engine is planned for removal after the 0.5 tag, ADR-1573), so
a native app remains cheap to start later. It returns to a numbered release when real users
name a workflow the PWA cannot serve.
:::

- **Multi-format import with preview** (epic #624) — the first wave of the top-10 PM tools: Jira (#627, below), Asana (#626), Monday (#628), and Planview (#629), plus MS Project `.mpp` through MPXJ (#128) and the preview UX (#373). CSV/Excel lands earlier still, with the 0.4 beta. The second wave (Trello #630, ClickUp #631, Smartsheet #632, Wrike #633, Notion #634, Basecamp #635) is sequenced at 0.7 so this release keeps its focus on the write surface and resource leveling; the specialist long-tail (Primavera P6 XER/PMXML, OmniPlan, GanttProject, MPX/ProjectLibre — #109 #110 #118 #119 #120) is Unsequenced
- **Get your data in — the Jira migration** *(returned from 0.5)* (#627) — a one-time Jira migration import, for the team that has decided to move rather than coexist (the personal read-only Jira pull ships at 0.4). Switching tools is not a persona — it is the funnel stage every persona passes through. It sits here, in the release built around getting data in and out, rather than inside the staffing charter
- **MCP write surface** (#505 #604) — write tools (create/update task, move card, log time, update status), session auth, and broader surface coverage layered on top of the read-only MCP server that shipped in 0.4, with read restrictions on sprint-internal fields so automation never becomes surveillance
- **Safe agent writes** — the write path lands **on top of the audit foundation already in `main`** (the *reproduce* substrate from 0.4), so an agent can act without wrecking the plan: an **engine-as-referee** (#1062) that refuses any write which would create an impossible schedule — the committing side of the plan-mode `dry_run` that ships at 0.5 — building on the **agent-as-audited-actor** capability-scoped identity that ships at 0.5 (#1063), and **standing subscriptions** (#1064) so an agent can be told "alert me when P80 crosses the committed date." Two more guarantees ship in the **same release as the write surface — non-negotiable ordering**: **agent write receipts** (#2133), so every committed agent write shows *by agent, on behalf of principal, with verdict and a link to the audit entry* right in the task activity feed and change history — no one should ever wonder whether a robot moved a date, or why — and **containment** (#1815): per-agent suspend, a global "pause all agents" switch, and basic rate ceilings, so the off-switch never trails the capability it controls. Organizational governance of those agents — immutable audit, approval workflows, spend budgets, anomaly auto-suspend — stays in the enterprise edition
- **Instance #2 — the open falsification** (#1998) — the one AI-native item that is *building*, not naming. Everything grounding-related above grounds a single domain: scheduling feasibility. This experiment expresses one concrete **non-scheduling** control — a DORA or data-residency rule — as an `Invariant` and runs it through the *same* verdict → refusal → audit path the scheduling checks use. If it refuses-with-derivation and writes a clean agent-action audit entry with no knowledge of tasks or schedules, the refusal pipeline generalizes and the domain-agnostic `Invariant → Verdict` registry becomes real; if it does not, we have learned the boundary cheaply. **Unproven by design** — the *attempt* is committed, the *outcome* is not: the spike runs time-boxed at the top of 0.6, before the write surface lands, and produces a written result memo either way. If it passes, a domain-agnostic invariant registry follows at 0.7 (#2137); if it fails, we record "scheduling-specific by design" and move on. No public copy describes TruePPM as a general "grounding engine" until it passes
- **Agent-governance starter kit** (#2134) — a docs deliverable shipping the same week as the write surface: a sample agent-use policy, a RACI for agent operations, least-privilege token-scope templates, a staged rollout checklist (agents off by default → read-only Q&A → plan-mode dry runs → approvals → scoped writes), and a one-page data-flow diagram showing nothing leaves the instance boundary. Enablement is always configured as a relaxation, never as a safety setting
- **Public REST API depth** and JSON import/export, including an identity-preserving round trip (#1959)
- **Scheduler library depth — defensible risk and resource intelligence** (epics #4142, #4750) — the trueppm-scheduler package grows the features a risk analyst checks first: risk drivers that correlate task durations through shared causes (#4137), selectable duration distributions with an explicit PERT shape (#4138), and convergence reporting with a standard error on each percentile and a stop-when-stable rule (#4139); resource smoothing within float (#2625) and an optional exact leveling solver (#4558); and the one-resource-model work that the hybrid human/AI items below build on. The library also gains a P6 XER reader (#4563), an MPXJ adapter (#4562), an `[io]` extra for MSPDI and CSV (#4232), a schedule-quality health check in the DCMA 14-point style (#4443), and date conformance against MS Project and P6 (#4745), so the claim that the engine matches the incumbents is a test rather than an assertion
- **Program decision log on MCP, and the Impact Reports** — the program decision log gains a computed impact for a decision linked to a task or risk (#4773) and is exposed to MCP read clients (#4774); three verdict-led reports follow the 0.5 status update: Milestone Slip Bridge (#3632), Critical Path and Float (#3633), and Sprint Velocity (#3634). The remaining reports of the set (#3629) are sequenced at 0.8
- **Spec-to-plan bootstrapper** (umbrella #1865, ADR-0369) — an agent turns a specification into a reviewable plan draft that a human grooms and promotes, with every promoted task traced back to the spec it came from; its ingest-time completeness gate (#2264) refuses to plan from a spec with unanswered gaps. Related provenance and traceability work (#4251 #4253 #4254) sits beside it
- **Project Designer** (epic #2744) — a Git-backed template catalog; the OSS half is read-only
- **Change requests, human or agent** *(moved from 0.7)* (#1312) — a proposed scope or schedule change with its projected impact and a disposition by one PM-chosen approver, raised by a PM or by an agent through plan mode. The PM's own change log, which the waterfall-governance audit found missing entirely; multi-approver boards and mandated approval stay Enterprise (ADR-1048, proposed)
- **Issues register** *(moved from 0.8)* (#2318) — the "I" in RAID beside the shipped risk register and decisions: a program-scoped register with a project sub-view. Cross-program transfer may follow later
- **Read-only shareable roadmap** — a now/next/later + timeline view a PO can hand to a stakeholder, built on the 0.4 share-link token mechanism (#1486)
- **OSS integration connectors** — calendar export, meeting links
- **Jira integration, outbound** (#93) — read-on-demand Jira issue-link previews and one-way TruePPM → Jira status push over the existing webhook infrastructure, so a contributor sees current Jira state without a second account and their status changes flow back to Jira; the bidirectional ingest, reconciliation loop, and Atlassian OAuth flows stay enterprise
- **Ephemeral trial instances** (#1672) — a self-service, on-demand 7- or 30-day sandbox instance that auto-provisions and auto-destroys, the post-beta Tier-3 evaluation story on top of the 0.4 hosted read-only demo (#1487); gated on measured traction from that demo and a hardened trial-mode control set (egress kill switch, no public content hosting, quotas, provisioning friction, audited lifecycle teardown)
- **Hybrid human/AI scheduling — engine depth** (#1837 #1838 #1839 #1840) — the engine work behind the 0.5 first cut. Sub-day scheduling will land in the Python engine (and in the TypeScript drag preview where it changes preview dates) so a 20-minute agent task no longer rounds to a whole working day (#1838); a `delivery_mode="agent"` task class will carry a probabilistic **fallback-to-human** branch the Monte Carlo samples, so a plan honestly reflects "sometimes a human has to step in" (#1837); the Gantt will render agent work as a queue glyph rather than an invisible sub-hour bar (#1839); and three-register reporting will report human dates, agent effort and throughput, and the program's true unit — the length of the human-bound critical path (#1840). The effort/duration split (#1835) and the team-owned review-gate read (#1834) join this release from 0.5, so the whole engine change lands as one body of work rather than split across two releases. Portfolio-level agent governance — agent-ROI, cross-program leveling, org approval workflows — stays in the enterprise edition, after 1.0
- **Resource leveling — the OSS engine** (#1442) — a resource-constrained pass layered on the CPM result: where parallel activities need the same person, leveling shifts them within their float, then beyond it, until no resource is loaded past capacity. CPM assumes infinite resources, and today TruePPM will happily compute dates that assume one engineer does three critical tasks at once; the 0.5 pre-commit warning tells you that conflict exists, and this is the pass that resolves it. Single project or program, in the OSS core — this is the largest functional gap between TruePPM and the traditional schedulers, and closing it in the free core is the point. Leveling **decision derivation** — per-activity "why did this move?" — lands with it (#2624); resource-constrained Monte Carlo so P80 reflects the leveled plan (#2626) joins this release **only if** the four Monte Carlo correctness items it depends on are all closed by the end of 0.5 — a statistical check of the sampler against a known distribution (#3546), a settled convention for how finish-to-finish and start-to-finish links place a task (#3806 — decided: keep MS Project's placement), what-if bands that respond for velocity-sampled tasks (#3533), and the risk register feeding the forecast (#3660); otherwise it stays at 0.7. Layering leveling onto a sampler whose percentiles cannot yet be checked would make a wrong P80 indistinguishable from a right one. Rust/WASM leveling parity (#2627) is not planned: the Rust engine is planned for removal after the 0.5 tag (#4743). Cross-*program* leveling stays enterprise
- **AI query layer & local-model adapter** *(moved from 0.5)* (#1060 #1061) — a local natural-language layer that compiles a question into engine calls (never into an answer) and a bring-your-own local-model adapter so the AI runs against a self-hosted model and nothing — plan or inference — leaves your box. The model translates, the engine answers — *computed, not guessed*, applied to natural language. It lands here rather than at 0.5 because it is not a dependency of MCP plan mode; the decision &amp; forecast memory it reasons over ships at 0.5 ahead of it
- **Two-factor authentication (TOTP)** *(moved from 0.5)* (#2216) — authenticator-app codes (Google Authenticator, Authy, 1Password, or any RFC 6238 app) with single-use recovery codes for local password accounts, plus an admin recovery command and ops runbook. Opt-in per user; SSO logins keep delegating MFA to your IdP — no double challenge. Org-wide MFA *enforcement* (per-role mandates, disabling local-account fallback) stays in the enterprise edition — the same mechanism-vs-governance line as SSO itself
- **Agile-team refinements (continued from 0.3)** *(moved from 0.5)* — sprint, board, and hybrid-bridge polish that keeps maturing the Scrum-Master and Product-Owner surfaces. 0.5 was the holding line for this work; re-triaged against the staffing charter, it lands here. Not all of it is committed to 0.6

### Direction — beyond 0.6

Everything below is **committed in intent, uncommitted in position**. It is on this page
because we intend to build it, not because we know when. Where a version number appears it
records how the work is currently sequenced in the tracker — a **sequence, not a schedule** —
and we expect the 0.4 beta to reorder it. The full backlog lives as open issues in
[GitLab](https://gitlab.com/trueppm/trueppm/-/issues).

The rule we sequence by: **decisions that keep future options open are made now; the order of
features after 0.6 is set by beta evidence.** In practice that means extensibility and evidence
— extension points, stable API contracts, provenance, the audit record — go into the OSS core
as we build, while Enterprise-specific boundaries and governance wait until their requirements
are concrete. A second filter shapes everything below, per the note at the top of this page:
does this serve the plan a human runs, the grounded facts an agent cites, or both? If neither,
it waits in Unsequenced.

**The product owner's surface** *(currently 0.7)* — an editable now/next/later product
roadmap with release-target lanes per epic, release planning across sprints with
velocity-based delivery ranges, and matured backlog ↔ schedule reconciliation, so the PO and
PM never maintain two representations of the same work. The **mindmap view** (#2093) that was
sequenced alongside it — the live WBS as an editable node tree — moves to Unsequenced: it is a
real idea, but a second authoring surface for the same plan is exactly the kind of platform bet
that does not need to exist before either the PM's plan or the agent's judgment layer is solid.

**Engine and library depth** *(currently 0.7)* — the trueppm-scheduler package reaches parity with the deterministic incumbents (epic #4143): probabilistic branching, where a conditional path in the network is sampled per run (#4141), alongside Level of Effort activities (#4555), elapsed-duration tasks that run through non-working days (#4554), longest-path and multiple float paths (#4556), a named near-critical threshold (#4557), Latin hypercube sampling (#4560), and a joint cost and schedule confidence level (#4561). A developer-experience layer rides with it: a builder API with early errors (#4569), result lookup (#4568), a custom duration sampler hook (#4571), parallel Monte Carlo (#4570), and progress callbacks (#4572). Task splitting (#4451) is sequenced at 0.8. These are library features first; the web surfaces follow only where a persona asks.

**Planning aids around the plan** *(currently 0.7)* — a "what changed since I was last here" view for the returning PM (#3710), resource skill tags with a capability match as the OSS half of skill-aware staffing (#2628), a single-project intake form that maps a stakeholder request to a task (#2223), per-project automation rules (#2218), evidence-driven status reconciliation from git, CI, deploy and time signals (#2304), and a plan-as-code text format validated in CI (#2302). Engine-side, incremental rescheduling that recomputes only the affected subgraph (#1455) and the cost-account, data-date, activity-code, and role-based-assignment set (#1444 #1445 #1446 #1447) sit here too.

**The trust gradient for agents** *(currently 0.7; the change-request object itself moved to 0.6 on 2026-09-05 and accepts a human proposer too)* — **Change Requests** (#1312) route agent
plan-mode proposals — and, since the re-scope, a PM's own scope changes — to a **named approver** who sees the projected schedule impact and records
a disposition on the audit chain: *change request, impact analysis, disposition*, the
vocabulary every PMO already uses, applied to agent proposals. **Shadow (advisor) mode**
(#2135) is the rung below — agents propose silently against the dry-run path and nothing
surfaces but a weekly digest of what they would have suggested and what the engine would have
refused, the on-ramp for teams not ready for interactive agents. A single approver is OSS;
multi-step chains, delegated authority, and org-wide policy stay enterprise.

**Memory a forecast can cite** *(currently 0.7)* — the **assumption & constraint log** (#2136)
grows decision memory (#1059) first-class assumptions and constraints, so a derivation can say
"P80 is Oct 22, *assuming vendor delivery by the 3rd*" — and invalidating an assumption flags
every forecast that cited it. The **invariant registry** (#2137) is gated on the #1998
falsification result: if it passes, the shipped scheduling checks (graph validation, sprint
sovereignty, phase locks) lift behind a domain-agnostic `Invariant → Verdict` registry with
behavior-identical conformance tests; if it fails, the issue closes as "scheduling-specific by
design" and the capacity returns to product-owner depth.

**Reporting stakeholders live on** *(currently 0.8)* — the headliner is **auto-narrative: "why
did the date move"**. Every status meeting exists to answer that question, and TruePPM answers
it from the engine: the actual chain of changes behind a date move, computed from the
provenance graph (#1058) rather than reconstructed from memory. An **agents section** (#2138)
extends it to what agents did this period and what was refused, computed the same way from the
audit chain (#1805) — the *reproduce* half of the AI contract made legible to a human reading a
status report, not just to an agent citing a derivation. Task splitting (#4451), a hybrid human/AI earned-value extension (#2308), inverse scheduling that searches for the intervention that reaches a target date (#2301), and a calibration flywheel that learns actual-versus-estimate distributions per team (#2299) are sequenced here as well; the Impact Reports not already at 0.6 (#3635 #3636 #3637 #3638, under #3629) land with them. A lighter **EV-lite** (#2139) rides
alongside it — PV/EV/AC with SPI/CPI over baselines, the timesheet actuals, and the 0.5 cost
model (#754), all already shipping — with cost reports, a configurable fiscal year, and deeper earned-value surfaces held to
Unsequenced until real programs ask for them. The **Team Cohesion technical preview** (#1488)
also publishes here, as a post and an experimental flag — a real bet, but an independent one:
it does not gate 0.8, 0.9, or 1.0, and if it does not hold up under real teams it stays a
preview rather than becoming the 1.0 marquee, the same "unproven by design" posture the 0.6
falsification spike (#1998) holds itself to. Single-project narrative is OSS; cross-program
schedule forensics stays enterprise.

**The program as one view** *(currently 0.8)* — one timeline across a program's projects,
cross-project dependency lines, program rollup, and risk-slip
propagation, plus an opt-in read-only RAG health digest at the program level. This is also
where the five `program_*` WebSocket events become deliverable (#836). The single-program
**resource leveling** engine this view surfaces is sequenced earlier, at 0.6 (#1442).
Cross-*program* portfolio rollups stay enterprise.

**GA hardening** *(currently 0.9)* — public API v1 freeze (#726), the formal WCAG 2.1 AA audit (#727),
performance and scale validation (#729), the confidence-gated commitment badge (#2309), a machine-readable API changelog (#2225), and i18n/l10n execution against the framework decision made
at 0.5 (#728), alongside an onboarding and intuitiveness pass that audits the "easier than MS
Project / Planview / Smartsheet" promise end to end. The *reproduce* verb completes here:
**reproducible answers** (#1065) stamp a computed response with an engine version and input
hash so an AI-surfaced number can be re-run and audited later; **audit & evidence export**
(#2140) puts the agent-action chain, answer stamps, and an `audit_verify` attestation inside
API v1; and the **status snapshot archive** (#2141) seals a monthly point-in-time status pack
— what we reported, and provably what we knew when we reported it. OSS ships complete,
verifiable evidence data anyone can check; regulator-shaped packaging (DORA / SR 11-7 /
AI-Act bundles, retention, legal hold) stays enterprise, building against that seam. 0.9 is
also where we expect to leave the beta line for good — GA hardening is the last `beta.N` cycle
before `1.0.0`, not a promise about which date that lands on.

**1.0 — first stable release** — the marquee is completion, not a single new feature: **human +
agent coexistence substrate** (GitLab epic #1315, labeled `killer-feature`) — a team running
agents safely against one deterministic plan-of-record they plan against, act on, and answer
to, with humans staying the ones who decide. The AI-native arc threaded across this whole
roadmap completes here: the read-only MCP server, provenance, and the agent-action audit
foundation (0.4), the write surface with engine-as-referee and standing subscriptions (0.6),
and the trust-gradient stages above (0.7) land as one coherent substrate rather than a
scattered feature list — judged by the same bar as the human-facing plan it sits beside:
computed, cited, refusable, and reproducible, for a person or an agent equally. Beside it:
workflow-engine maturity (ADR-0080: dead-letter, history API, idempotency hardening,
observability, a second DBOS backend), the 1.0 contract freezes (webhook envelope #852, typed error envelope #1021, the `Task.assignee` PK shape #1356, route shapes #2844, bare-array collections #4121, retention-policy keys #4119, WS event spelling #4120, one cache URL setting #4405, aligned WS and webhook vocabularies #4406, the notification-preference PK #4493), non-labor cost accounting (#2557), further AI-native items (#2300 #2303 #2305), email-to-task (#2226), and a pre-1.0 sample-project refresh (#636). The installable PWA
is the mobile surface at 1.0; the iPhone and iPad parity once planned here left the roadmap
with the native app (#3834). **Team Cohesion** (epic #582) — a Brooks'-Law friction coefficient
that feeds Monte Carlo — remains the most differentiated single idea on this page, but it does
not gate 1.0: it ships as its own release once the 0.8 technical preview validates against real
teams, the same "unproven by design" posture the falsification spike holds itself to. Org-scale
governance of the coexistence substrate — immutable cross-team audit, mandatory approval
policy, capability roles, model/data-egress governance — is the enterprise overlay.

**Unsequenced** — intended, but not placed against any release, and deliberately so: none of
these earn their place against the filter at the top of this page until real usage — ours
building TruePPM, or a self-hoster's — asks for them specifically. The **mindmap view**
(#2093), the **collaborative canvas shell** (#1281 — Excalidraw-based, CRDT co-editing, guest
links), and the public **Extension SDK** (#2094) it was meant to dogfood are the biggest of
these: each is a real, self-contained product, not an incremental feature, and none is required
to run a plan or to give an agent something true to cite. The **importer long-tail** (Primavera
P6 XER/PMXML, OmniPlan, GanttProject, MPX/ProjectLibre — #109 #110 #118 #119 #120) sits here too, behind the
top-10 breadth: the first wave ships at 0.6 and the second (#630–#635) is sequenced at 0.7. **Methodology Packs** (epic #577) — versioned phase bundles
that slot into existing projects, with mechanical validation (cycle detection, milestone
reachability, role coverage) and a local pack registry (file / git / http sources) — joins
them. Deeper earned-value surfaces on the Schedule view (EV-lite itself is above), cycle-time
and throughput analytics on the board, and sub-tasks and checklists on stories sit here too.
**Methodology Marketplace** and **Automated Cohesion Inference** are enterprise-edition
extensions built on the pack format and the Team Cohesion model respectively. When one of these
becomes the next thing we are actually building, it moves up into a numbered release.

## Planned (enterprise edition)

These features live in a separate proprietary repository and overlay the OSS core. The rule that decides which side a capability falls on: **OSS gives you reality and why; Enterprise gives you alternatives and which** — computed values and their derivation are free, along with cycle rejection on dependency writes, while named scenarios, side-by-side comparison, promote-to-plan, and optimization are the enterprise edition. See [Where the free edition ends](/overview/the-oss-enterprise-line/).

- Portfolio dashboard and health scores
- Demand intake and prioritization workspace
- Cross-program resource leveling
- CCPM (Critical Chain Project Management)
- Resource heat map (cross-portfolio)
- Schedule forensics (narrative change detection)
- Org identity governance — SAML 2.0 federation, SCIM provisioning, LDAP/AD directory sync, and enforced org-wide SSO (basic OIDC/OAuth login has been part of the OSS core since 0.4)
- Immutable audit trail
- Custom roles and approval workflows
- Integration hub: org-wide, bidirectional Jira / GitLab / ServiceNow connectors with writeback and conflict resolution (Jira import, personal Jira and Git links, and Git-event automation are in the community edition)
- AI scheduling and scenario modeling
- Portfolio Monte Carlo
- Multi-tenancy, and advanced HA / disaster recovery — cross-region replication, geo failover, active-active with leader-elected singletons, SLA-grade failover evidence, managed backup verification (basic single-cluster HA — in-cluster HA PostgreSQL and Valkey — lands in the OSS core at 0.5, #3408)
- Methodology Marketplace and Automated Cohesion Inference (both undated — see **Direction** above)
- **AI governance overlay** — the organizational counterpart to the OSS AI layer, registering against its extension points: immutable agent audit trail, approval workflows for agent writes, custom agent roles and capability policy, cross-program AI decision-memory and forecast calibration, portfolio AI scenario modeling, org-wide AI model-governance and data-egress policy, compliance evidence export for AI-assisted decisions, and bidirectional Integration-Hub AI-reconciliation
