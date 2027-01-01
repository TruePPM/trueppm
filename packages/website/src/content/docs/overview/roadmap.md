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

Each release below carries a collapsed issue list, generated from the GitLab tracker. A
shipped release lists its closed issues; a release still ahead lists only the work
committed to it. Long groups show their newest issues and link to the milestone. Do not
edit the lists by hand: run `make sync-roadmap`.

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

<!-- roadmap-issues:begin 0.1 -->
<details>
<summary>Closed issues in the 0.1 milestone (182 issues)</summary>

Every group lists its newest issues first. [See the whole milestone on GitLab](https://gitlab.com/trueppm/trueppm/-/milestones/2).

**Schedule** (14)

- [#356](https://gitlab.com/trueppm/trueppm/-/issues/356) Reject impossible dependency creates server&#45;side&#58; cycle detection on POST &#47;dependencies&#47;, with clear 400 message (api, bug, scheduler, web)
- [#342](https://gitlab.com/trueppm/trueppm/-/issues/342) feat&#40;web&#41;&#58; Schedule build&#45;mode keyboard hint strip &#43; ? cheatsheet overlay &#43; empty&#45;state (Claude Design, feat, gantt, web)
- [#341](https://gitlab.com/trueppm/trueppm/-/issues/341) feat&#40;web&#41;&#58; Schedule list row context menu &#40;right&#45;click&#41; (Claude Design, feat, gantt, web)
- [#340](https://gitlab.com/trueppm/trueppm/-/issues/340) feat&#40;web&#41;&#58; &#43; Milestone toolbar action &#43; ⌘M on Schedule &#40;supersedes &#35;253&#41; (Claude Design, feat, gantt, web)
- [#339](https://gitlab.com/trueppm/trueppm/-/issues/339) feat&#40;web&#41;&#58; Tab&#47;Shift&#45;Tab indent&#47;outdent on Schedule list — emergent phases (Claude Design, feat, gantt, web)
- [#338](https://gitlab.com/trueppm/trueppm/-/issues/338) feat&#40;web&#41;&#58; inline cell editing on Schedule list — Enter&#47;Esc&#47;F2 (Claude Design, feat, gantt, web)
- [#336](https://gitlab.com/trueppm/trueppm/-/issues/336) fix&#40;web&#41;&#58; scheduling a task from the gutter does not advance status to IN&#95;PROGRESS when started today (bug, community, gantt, web)
- [#333](https://gitlab.com/trueppm/trueppm/-/issues/333) fix&#40;web&#41;&#58; Monte Carlo strip in Schedule footer is static &#47; disconnected from view (bug, enhancement, gantt, web)
- [#332](https://gitlab.com/trueppm/trueppm/-/issues/332) fix&#40;web&#41;&#58; backlog cards display as scheduled &#40;CP tag, 0d float, planned dates&#41; (board, bug, gantt, web)
- [#319](https://gitlab.com/trueppm/trueppm/-/issues/319) Beat&#45;scheduled drain tasks are silently dropped — short names don't match registered task names (api, bug, scheduler)
- [#314](https://gitlab.com/trueppm/trueppm/-/issues/314) fix&#40;scheduler&#41;&#58; successor cascade does not update Schedule view after dependency edit (api, bug, scheduler, web)
- [#213](https://gitlab.com/trueppm/trueppm/-/issues/213) feat&#40;api&#43;web&#41;&#58; Schedule unscheduled gutter — drag&#45;to&#45;baseline promotion event (api, community, design&#45;aligned&#45;2026&#45;04&#45;27, feature, gantt, wave&#47;3&#45;schedule, web)
- [#212](https://gitlab.com/trueppm/trueppm/-/issues/212) feat&#40;web&#41;&#58; Schedule bar render — &#37; chip inside, name outside &#40;light&#45;mode legibility&#41; (accessibility, community, design&#45;aligned&#45;2026&#45;04&#45;27, feature, gantt, wave&#47;3&#45;schedule, web)
- [#210](https://gitlab.com/trueppm/trueppm/-/issues/210) feat&#40;api&#43;web&#41;&#58; Schedule task drawer — owner, dates, predecessors with lag, float, activity (api, community, design&#45;aligned&#45;2026&#45;04&#45;27, feature, gantt, wave&#47;3&#45;schedule, web)

**Mobile** (1)

- [#53](https://gitlab.com/trueppm/trueppm/-/issues/53) feat&#40;web&#43;mobile&#41;&#58; burn charts — burn down, burn up, and combined (community, mobile, phase&#45;2, web)

**Platform** (93, showing 25)

- [#455](https://gitlab.com/trueppm/trueppm/-/issues/455) test&#58; useBaselines hook has zero test coverage (test, web)
- [#453](https://gitlab.com/trueppm/trueppm/-/issues/453) api&#58; GET &#47;api&#47;v1&#47;health&#47; missing from OpenAPI schema (api, docs)
- [#452](https://gitlab.com/trueppm/trueppm/-/issues/452) types&#58; Task&#46;short&#95;id absent from TypeScript Task interface (types, web)
- [#406](https://gitlab.com/trueppm/trueppm/-/issues/406) ux&#40;web&#41;&#58; editable &#37; complete field in task detail drawer (ux, web)
- [#405](https://gitlab.com/trueppm/trueppm/-/issues/405) ux&#40;web&#41;&#58; editable status selector in task detail drawer (ux, web)
- [#403](https://gitlab.com/trueppm/trueppm/-/issues/403) ux&#40;web&#41;&#58; hide PERT O&#47;M&#47;P inputs on summary tasks&#59; show derived phase uncertainty when available (monte&#45;carlo, ux, web)
- [#402](https://gitlab.com/trueppm/trueppm/-/issues/402) bug&#40;web&#41;&#58; board phase rollup &#37; counts unscheduled cards as 0&#37;, dragging the average down (bug, web)
- [#387](https://gitlab.com/trueppm/trueppm/-/issues/387) ux&#40;web&#41;&#58; synthetic Project Tasks lane should default to BACKLOG &#40;&#35;386 follow&#45;up&#41; (Claude Design, board, ux, web)
- [#386](https://gitlab.com/trueppm/trueppm/-/issues/386) fix&#40;web&#41;&#58; board with no phases has no drop target for backlog promotion (Claude Design, board, bug, web)
- [#385](https://gitlab.com/trueppm/trueppm/-/issues/385) feat&#40;web&#41;&#58; phase&#45;grid quieting — empty cells, lane meta, col header &#40;epic &#35;361 child E&#41; (Claude Design, board, feat, ux, web)
- [#384](https://gitlab.com/trueppm/trueppm/-/issues/384) feat&#40;web&#41;&#58; backlog queue layout variant &#40;epic &#35;361 child D&#41; (Claude Design, board, feat, web)
- [#383](https://gitlab.com/trueppm/trueppm/-/issues/383) feat&#40;web&#41;&#58; backlog drawer layout variant &#40;epic &#35;361 child C&#41; (Claude Design, board, feat, web)
- [#382](https://gitlab.com/trueppm/trueppm/-/issues/382) feat&#40;web&#41;&#58; calm board toolbar &#40;epic &#35;361 child B&#41; (Claude Design, board, feat, ux, web)
- [#381](https://gitlab.com/trueppm/trueppm/-/issues/381) feat&#40;web&#41;&#58; backlog rail &#43; redesigned card &#40;epic &#35;361 child A&#41; (Claude Design, board, feat, web)
- [#378](https://gitlab.com/trueppm/trueppm/-/issues/378) fix&#40;web&#41;&#58; leaf tasks excluded from Add task → Parent phase picker (bug, web)
- [#366](https://gitlab.com/trueppm/trueppm/-/issues/366) feat&#40;api&#43;web&#41;&#58; remaining&#45;effort field on Task for true burndown (api, board, feature, web)
- [#361](https://gitlab.com/trueppm/trueppm/-/issues/361) fix&#40;web&#41;&#58; board phase progress includes BACKLOG cards &#40;should be committed&#45;only&#41; (Claude Design, board, bug, epic, web)
- [#360](https://gitlab.com/trueppm/trueppm/-/issues/360) Schedule&#58; &#43; Task &#47; &#43; Milestone fail with 400 &#40;empty name&#41;&#59; ignore highlighted phase&#59; arrow keys don't navigate rows (bug, web)
- [#355](https://gitlab.com/trueppm/trueppm/-/issues/355) enqueue&#95;recalculate doesn't accept a 'reason' argument — DEPENDENCY&#95;CHANGE enum is dead code (api, chore)
- [#354](https://gitlab.com/trueppm/trueppm/-/issues/354) TaskFormModal&#46;syncPredecessors destructively diffs against stale pristine — can soft&#45;delete real predecessors (bug, web)
- [#353](https://gitlab.com/trueppm/trueppm/-/issues/353) useAddDependency&#46;onSuccess doesn't invalidate &#91;'tasks'&#93; &#47; &#91;'dependencies'&#93; project&#45;level queries (bug, web)
- [#352](https://gitlab.com/trueppm/trueppm/-/issues/352) Silent auth&#45;expiry&#58; UI shows stale cache after 401, no 'session expired' indicator (bug, security, web)
- [#349](https://gitlab.com/trueppm/trueppm/-/issues/349) chore&#40;web&#41;&#58; feature&#45;flag umbrella for Schedule build mode &#40;schedule&#95;build&#95;mode&#95;v1&#41; (chore, dx, web)
- [#348](https://gitlab.com/trueppm/trueppm/-/issues/348) test&#40;web&#41;&#58; shared Playwright API&#45;mock fixture — kill ECONNREFUSED noise, halve boilerplate (chore, ci, dx, testing, web)
- [#335](https://gitlab.com/trueppm/trueppm/-/issues/335) fix&#40;web&#41;&#58; unify Monte Carlo data path &#43; add persistent Rerun forecast affordance &#40;Overview ↔ Schedule&#41; (bug, community, frontend, web)

**Docs** (8)

- [#451](https://gitlab.com/trueppm/trueppm/-/issues/451) docs&#58; Helm chart SECRET&#95;KEY injection not shown in deployment docs (docs, helm)
- [#450](https://gitlab.com/trueppm/trueppm/-/issues/450) docs&#58; admin configuration page missing key env vars (docs)
- [#449](https://gitlab.com/trueppm/trueppm/-/issues/449) docs&#58; unreachable doc drafts not included in website nav (docs)
- [#447](https://gitlab.com/trueppm/trueppm/-/issues/447) docs&#58; board&#47;kanban overview page missing (docs)
- [#446](https://gitlab.com/trueppm/trueppm/-/issues/446) docs&#58; webhooks management page missing (docs)
- [#445](https://gitlab.com/trueppm/trueppm/-/issues/445) docs&#58; risk register feature page missing (docs)
- [#301](https://gitlab.com/trueppm/trueppm/-/issues/301) release&#58; 0&#46;1 publish path — Helm chart &#43; Docker images &#43; PyPI scheduler &#43; install docs (ci, community, docs, helm)
- [#95](https://gitlab.com/trueppm/trueppm/-/issues/95) Code documentation and maintenance standards &#40;100&#37; doc fidelity&#41; (docs, quality)

**Other** (66, showing 25)

- [#456](https://gitlab.com/trueppm/trueppm/-/issues/456) deps&#58; raise numpy floor from &#62;&#61;1&#46;24 to &#62;&#61;1&#46;26 in scheduler (deps)
- [#454](https://gitlab.com/trueppm/trueppm/-/issues/454) test&#58; Task&#46;soft&#95;delete&#40;&#41; not independently unit tested (test)
- [#448](https://gitlab.com/trueppm/trueppm/-/issues/448) test&#58; ProjectResourceMembership&#46;project&#95;id property has zero test coverage (test)
- [#444](https://gitlab.com/trueppm/trueppm/-/issues/444) bug&#58; parent phase picker only shows phase 1 in New Task modal (bug)
- [#443](https://gitlab.com/trueppm/trueppm/-/issues/443) fix&#40;ux&#41;&#58; MonteCarloRow rendered for Contributor role — violates design system rule 47 (0&#46;1, bug)
- [#441](https://gitlab.com/trueppm/trueppm/-/issues/441) fix&#40;a11y&#41;&#58; dropdown list items use bg&#45;tint&#45;only focus indicator — WCAG 1&#46;4&#46;11 failure (0&#46;1, bug)
- [#440](https://gitlab.com/trueppm/trueppm/-/issues/440) fix&#40;ux&#41;&#58; focus&#58;ring instead of focus&#45;visible&#58;ring in 13 schedule&#47;resource instances (0&#46;1, bug)
- [#439](https://gitlab.com/trueppm/trueppm/-/issues/439) fix&#40;a11y&#41;&#58; UserMenu mobile bottom sheet uses role&#61;menu incorrectly &#40;WCAG 4&#46;1&#46;2&#41; (0&#46;1, bug)
- [#438](https://gitlab.com/trueppm/trueppm/-/issues/438) fix&#40;ux&#41;&#58; BoardViewDropdown uses shadow&#45;sm — violates design system rule 1 (0&#46;1, bug)
- [#437](https://gitlab.com/trueppm/trueppm/-/issues/437) fix&#40;a11y&#41;&#58; BoardCard comfortable&#47;detailed aria&#45;label uses stale task&#46;progress instead of effectiveProgress (0&#46;1, bug)
- [#436](https://gitlab.com/trueppm/trueppm/-/issues/436) fix&#40;a11y&#41;&#58; RiskDrawer notes textarea has no accessible label &#40;WCAG 1&#46;3&#46;1&#41; (0&#46;1, bug)
- [#435](https://gitlab.com/trueppm/trueppm/-/issues/435) fix&#40;a11y&#41;&#58; desktop drawers incorrectly set aria&#45;modal&#61;true — background unreachable to AT (0&#46;1, bug)
- [#434](https://gitlab.com/trueppm/trueppm/-/issues/434) fix&#40;a11y&#41;&#58; text&#45;&#91;10px&#93; in 10&#43; locations violates WCAG 1&#46;4&#46;3 and design system rule 50 (0&#46;1, bug)
- [#433](https://gitlab.com/trueppm/trueppm/-/issues/433) fix&#40;ws&#41;&#58; workshops&#47;broadcast&#46;py still uses asyncio&#46;run&#40;&#41; — event&#45;loop conflict under async (0&#46;2, bug)
- [#432](https://gitlab.com/trueppm/trueppm/-/issues/432) fix&#40;ws&#41;&#58; 28 backend event types have no frontend handler — stale UI for collaborators (0&#46;2, bug)
- [#431](https://gitlab.com/trueppm/trueppm/-/issues/431) fix&#40;ws&#41;&#58; cpm&#95;error event has no frontend handler — spinner stuck on CPM timeout (0&#46;2, bug)
- [#430](https://gitlab.com/trueppm/trueppm/-/issues/430) fix&#40;helm&#41;&#58; health probes target &#47;healthz&#47; but API only serves &#47;api&#47;v1&#47;health&#47; (0&#46;2, bug)
- [#427](https://gitlab.com/trueppm/trueppm/-/issues/427) perf&#58; zero route&#45;level code splitting — entire app bundle loads on the login screen (0&#46;1, bug, performance)
- [#426](https://gitlab.com/trueppm/trueppm/-/issues/426) perf&#58; SyncRiskSerializer&#46;get&#95;task&#95;ids bypasses prefetch cache with values&#95;list (0&#46;1, bug, performance)
- [#425](https://gitlab.com/trueppm/trueppm/-/issues/425) perf&#58; broadcast&#95;board&#95;event calls asyncio&#46;run&#40;&#41; synchronously on the request thread (0&#46;1, bug, performance)
- [#424](https://gitlab.com/trueppm/trueppm/-/issues/424) perf&#58; useScheduleTasks 2s poll truncates Gantt at 50 tasks and hammers heaviest API endpoint (0&#46;1, bug, performance)
- [#423](https://gitlab.com/trueppm/trueppm/-/issues/423) security&#58; TaskSkillRequirementViewSet create&#47;list unguarded and queryset globally scoped (0&#46;1, bug, security)
- [#422](https://gitlab.com/trueppm/trueppm/-/issues/422) security&#58; TaskBulkView delete operation bypasses PM&#43;&#47;assignee gate — any Member can delete any task (0&#46;1, bug, security)
- [#421](https://gitlab.com/trueppm/trueppm/-/issues/421) security&#58; CalendarViewSet write operations unguarded — any authenticated user can create&#47;modify&#47;delete calendars (0&#46;1, bug, security)
- [#420](https://gitlab.com/trueppm/trueppm/-/issues/420) security&#58; FailedTaskViewSet exposes Celery tracebacks and task args to any authenticated user (0&#46;1, bug, security)

</details>
<!-- roadmap-issues:end 0.1 -->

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

<!-- roadmap-issues:begin 0.2 -->
<details>
<summary>Closed issues in the 0.2 milestone (231 issues)</summary>

Every group lists its newest issues first. [See the whole milestone on GitLab](https://gitlab.com/trueppm/trueppm/-/milestones/6).

**Agile** (7)

- [#881](https://gitlab.com/trueppm/trueppm/-/issues/881) feat&#40;api&#43;web&#41;&#58; mid&#45;sprint scope&#45;injection approve&#45;gate — pending&#45;acceptance state &#40;deferred from &#35;875 &#47; ADR&#45;0101&#41; (api, feat, hybrid, sprints, web)
- [#875](https://gitlab.com/trueppm/trueppm/-/issues/875) feat&#40;api&#43;web&#41;&#58; sprint&#47;phase&#47;WBS guardrails — tiered warn→team&#45;owned&#45;block &#43; scope&#45;injection audit &#40;ADR&#45;0101&#41; (api, feat, hybrid, sprints, voc&#45;audit, web)
- [#500](https://gitlab.com/trueppm/trueppm/-/issues/500) feat&#40;api&#41;&#58; inbound task&#45;sync protocol — POST &#47;projects&#47;&#123;id&#125;&#47;task&#45;sync&#47; &#40;Jira&#47;Linear&#47;GitHub push&#41; (api, community, feature, hybrid, integration, sync)
- [#499](https://gitlab.com/trueppm/trueppm/-/issues/499) feat&#40;api&#43;web&#43;mobile&#41;&#58; &#34;My Work&#34; contributor surface — GET &#47;me&#47;work&#47; (api, community, feature, hybrid, mobile, web)
- [#498](https://gitlab.com/trueppm/trueppm/-/issues/498) feat&#40;api&#43;web&#41;&#58; CPM velocity feedback — auto&#45;suggest most&#95;likely&#95;duration from sprint velocity (api, feature, hybrid, killer&#45;feature, sprints, web)
- [#486](https://gitlab.com/trueppm/trueppm/-/issues/486) feat&#40;api&#43;web&#41;&#58; retrospective action items → next Sprint backlog pipeline (api, feature, hybrid, web)
- [#409](https://gitlab.com/trueppm/trueppm/-/issues/409) Sprint→milestone rollup&#58; propagate sprint completion metrics to parent Gantt bar (feature, hybrid, sprints)

**Schedule** (24)

- [#874](https://gitlab.com/trueppm/trueppm/-/issues/874) fix&#40;api&#41;&#58; task&#45;history endpoint serves dead view &#43; bare &#34;Updated&#34; pills &#40;routing shadow &#43; narrow diff field set&#41; (0&#46;2, api, bug, correctness, schedule)
- [#838](https://gitlab.com/trueppm/trueppm/-/issues/838) a11y&#58; keyboard nav for menus&#47;listboxes&#47;modal focus traps&#47;panel splitter (0&#46;2, accessibility, board, frontend, schedule)
- [#832](https://gitlab.com/trueppm/trueppm/-/issues/832) design system&#58; focus&#58;ring &#45;&#62; focus&#45;visible &#43; dark&#45;mode focus rings &#40;rules 4&#47;46&#47;137&#41; (0&#46;2, accessibility, frontend, schedule, ux)
- [#826](https://gitlab.com/trueppm/trueppm/-/issues/826) scheduler&#58; pre&#45;1&#46;0 public&#45;surface decisions — phantom fields, docstring drift, percentile convention, exception wrapping (0&#46;2, api&#45;stability, scheduler)
- [#823](https://gitlab.com/trueppm/trueppm/-/issues/823) product&#47;scheduler&#58; MC&#95;TASK&#95;CAP&#61;500 caps Monte Carlo well below the 10k&#45;task scaling target (0&#46;2, question, scheduler)
- [#811](https://gitlab.com/trueppm/trueppm/-/issues/811) chore&#40;scheduler&#41;&#58; include LICENSE in published wheel — Apache 2&#46;0 §4&#40;a&#41; compliance (0&#46;2, scheduler, security)
- [#806](https://gitlab.com/trueppm/trueppm/-/issues/806) fix&#40;web&#41;&#58; right&#45;click broken after deleting a phase on the critical path until manual refresh (bug, community, schedule, web)
- [#798](https://gitlab.com/trueppm/trueppm/-/issues/798) feat&#40;api&#41;&#58; MSPDI three&#45;point&#47;PERT estimate mapping — Duration1–4 ↔ optimistic&#47;most&#45;likely&#47;pessimistic on import &#38; export (api, community, feature, integration, scheduler)
- [#755](https://gitlab.com/trueppm/trueppm/-/issues/755) feat&#40;web&#41;&#58; fiscal&#45;aware quarter tiers in the Schedule timeline &#40;default to workspace fiscal&#95;year&#95;start, overridable&#41; (community, feat, gantt, settings, ux, web)
- [#492](https://gitlab.com/trueppm/trueppm/-/issues/492) feat&#40;web&#41;&#58; require intentional gesture before task&#45;drag commits a reschedule (feat, gantt, safety, ux, web)
- [#491](https://gitlab.com/trueppm/trueppm/-/issues/491) feat&#40;web&#41;&#58; drag&#45;to&#45;pan the Schedule timeline &#40;Space&#45;hold or middle&#45;click&#41; (feat, gantt, needs&#45;design, ux, web)
- [#474](https://gitlab.com/trueppm/trueppm/-/issues/474) feat&#40;schedule&#41;&#58; floating legend overlay with show&#47;hide toggle (feat, schedule, ux)
- [#470](https://gitlab.com/trueppm/trueppm/-/issues/470) feat&#40;web&#41;&#58; hover&#45;reveal anchor dots &#43; quick&#45;link mode for dependency creation on Gantt (feat, gantt, ux, web)
- [#391](https://gitlab.com/trueppm/trueppm/-/issues/391) bug&#40;scheduler&#41;&#58; project&#95;start uses arbitrary topo&#45;order root instead of min&#40;early&#95;start&#41; (bug, scheduler)
- [#390](https://gitlab.com/trueppm/trueppm/-/issues/390) bug&#40;scheduler&#41;&#58; CPM and Monte Carlo handle dep&#46;lag with different units (bug, scheduler)
- [#389](https://gitlab.com/trueppm/trueppm/-/issues/389) bug&#40;scheduler&#41;&#58; Monte Carlo finish date is one working&#45;day late vs CPM (bug, scheduler)
- [#351](https://gitlab.com/trueppm/trueppm/-/issues/351) feat&#40;web&#41;&#58; Schedule zoom — continuous zoom with auto&#45;tier headers, Ctrl&#43;wheel&#47;pinch&#47;&#43;&#47;&#45; controls (feat, gantt, web)
- [#347](https://gitlab.com/trueppm/trueppm/-/issues/347) feat&#40;web&#41;&#58; row reorder on Schedule list — Alt&#45;↑&#47;↓ &#43; drag handle (Claude Design, feat, gantt, web)
- [#346](https://gitlab.com/trueppm/trueppm/-/issues/346) feat&#40;web&#41;&#58; sprint&#45;aware prompt for new Gantt tasks when agile&#95;features&#61;on (Claude Design, feat, gantt, web)
- [#345](https://gitlab.com/trueppm/trueppm/-/issues/345) feat&#40;web&#41;&#58; milestone date picker with quick&#45;set chips on Schedule (Claude Design, feat, gantt, web)
- [#344](https://gitlab.com/trueppm/trueppm/-/issues/344) feat&#40;web&#41;&#58; timeline ghost bar during inline edit &#43; post&#45;commit feedback (Claude Design, feat, gantt, web)
- [#343](https://gitlab.com/trueppm/trueppm/-/issues/343) feat&#40;web&#41;&#58; inline&#45;typing autocomplete on Schedule &#40;project template &#43; existing tasks&#41; (Claude Design, feat, gantt, web)
- [#337](https://gitlab.com/trueppm/trueppm/-/issues/337) epic&#58; Schedule build flow — keyboard&#45;first inline create on Gantt (Claude Design, epic, feat, gantt, web)
- [#315](https://gitlab.com/trueppm/trueppm/-/issues/315) feat&#40;api&#43;web&#41;&#58; per&#45;task WebSocket date deltas to make CPM cascade feel instant (api, feat, scheduler, web)

**Mobile** (2)

- [#839](https://gitlab.com/trueppm/trueppm/-/issues/839) a11y&#58; BoardCard overflow menu trigger is 24x24px — below 44px mobile touch target (0&#46;2, accessibility, board, frontend, mobile)
- [#834](https://gitlab.com/trueppm/trueppm/-/issues/834) ux&#58; CalmToolbar height &#43; critical&#45;path tooltip &#43; global offline banner &#43; board mobile snap (0&#46;2, board, frontend, offline, ux)

**Platform** (138, showing 25)

- [#910](https://gitlab.com/trueppm/trueppm/-/issues/910) security&#40;api&#41;&#58; install token&#95;blacklist so &#35;897 refresh rotation &#43; logout actually revoke (api, auth, bug, security)
- [#901](https://gitlab.com/trueppm/trueppm/-/issues/901) security&#40;api&#41;&#58; invite&#45;accept silently re&#45;activates DEACTIVATED memberships, and email&#95;token persists for full invite TTL on SMTP failure (api, bug, security, workspace)
- [#899](https://gitlab.com/trueppm/trueppm/-/issues/899) security&#40;web&#41;&#58; loginRedirectDest does not validate the captured 'next' is a same&#45;origin path — open&#45;redirect &#47; phishing primitive (auth, bug, security, web)
- [#898](https://gitlab.com/trueppm/trueppm/-/issues/898) security&#40;web&#41;&#58; ExternalLinksSection and AttachmentSection render user&#45;supplied URLs as &#60;a href&#61;&#123;url&#125;&#62; &#47; window&#46;open&#40;url&#41; — javascript&#58; URIs are not blocked &#40;stored XSS sink&#41; (bug, security, web)
- [#897](https://gitlab.com/trueppm/trueppm/-/issues/897) security&#40;web&#41;&#58; refresh tokens persisted in localStorage &#43; no CSP — any XSS chains to full account takeover (auth, bug, security, web)
- [#896](https://gitlab.com/trueppm/trueppm/-/issues/896) security&#40;api&#41;&#58; CPM and other broadcasts fired without transaction&#46;on&#95;commit — clients receive task dates that may not have persisted (api, bug, scheduling, security, sync)
- [#895](https://gitlab.com/trueppm/trueppm/-/issues/895) security&#40;api&#41;&#58; WorkshopConsumer&#46;receive&#95;json broadcasts arbitrary client content with no size&#47;rate&#47;schema limit — Channels&#45;layer DoS amplifier (api, bug, security, workshops)
- [#894](https://gitlab.com/trueppm/trueppm/-/issues/894) security&#40;api&#41;&#58; SyncBatch replay returns prior caller's stored response — uniqueness key omits actor&#59; Viewer can replay an Admin's batch (api, bug, security, sync)
- [#893](https://gitlab.com/trueppm/trueppm/-/issues/893) security&#40;api&#41;&#58; outgoing webhook secret accepted with no minimum length&#47;entropy — empty or single&#45;char string silently defeats HMAC verification (api, bug, security, webhooks)
- [#892](https://gitlab.com/trueppm/trueppm/-/issues/892) security&#40;api&#41;&#58; TaskAttachment&#46;file&#95;name stored unsanitized — stored&#45;XSS &#47; header&#45;injection sink in attachments display (api, bug, projects, security, web)
- [#891](https://gitlab.com/trueppm/trueppm/-/issues/891) security&#40;api&#41;&#58; ResourceViewSet list endpoint enables org&#45;wide email harvest by any authenticated user &#40;parallel to &#35;815&#41; (api, bug, resources, security)
- [#890](https://gitlab.com/trueppm/trueppm/-/issues/890) security&#40;api&#41;&#58; WorkspaceMemberDetailView&#46;patch lets an Admin deactivate or modify a peer&#47;higher&#45;role member (api, bug, security, workspace)
- [#889](https://gitlab.com/trueppm/trueppm/-/issues/889) security&#40;api&#41;&#58; accept&#95;invite provisions users via create&#95;user — AUTH&#95;PASSWORD&#95;VALIDATORS not enforced, accepts password 'a' (api, bug, security, workspace)
- [#888](https://gitlab.com/trueppm/trueppm/-/issues/888) security&#40;api&#41;&#58; WebSocket consumers do not check user&#46;is&#95;active — deactivated accounts keep receiving real&#45;time project events while their JWT is valid (api, bug, security, sync)
- [#887](https://gitlab.com/trueppm/trueppm/-/issues/887) security&#40;api&#41;&#58; cross&#45;project IDOR in sync upload — unscoped existing&#95;by&#95;id lookup allows writing tasks in projects the caller is not a member of (api, bug, critical, security, sync)
- [#882](https://gitlab.com/trueppm/trueppm/-/issues/882) chore&#40;web&#41;&#58; add 4 guardrail UI design rules to frontend&#47;CLAUDE&#46;md &#40;from ADR&#45;0101 ux&#45;design&#41; (chore, docs, web)
- [#879](https://gitlab.com/trueppm/trueppm/-/issues/879) ADR audit C — API&#45;first compliance &#43; tracking&#45;issue gaps &#40;8 ADRs need endpoints, 16 orphan ADRs, &#126;10 follow&#45;up promises unfiled&#41; (adr, api, docs)
- [#878](https://gitlab.com/trueppm/trueppm/-/issues/878) fix&#40;access&#41;&#58; ProgramMembership missing joined&#95;at &#43; role&#95;changed&#95;at &#40;contradicts ADR&#45;0070 &#34;mirrors ProjectMembership exactly&#34;&#41; (api, bug, correctness)
- [#868](https://gitlab.com/trueppm/trueppm/-/issues/868) Replace silent project&#45;start clamp with an explicit prompt &#40;guard &#43; snap&#47;move&#47;cancel&#41; (api, correctness)
- [#846](https://gitlab.com/trueppm/trueppm/-/issues/846) api&#45;docs&#58; expand &#35;781 — query params, response schemas, ghost suggestion paths, global security (0&#46;2, api, api&#45;stability, docs)
- [#837](https://gitlab.com/trueppm/trueppm/-/issues/837) real&#45;time&#58; retro&#47;reaction&#47;ack write paths emit no broadcast — confirm or wire (0&#46;2, api, question, sync)
- [#828](https://gitlab.com/trueppm/trueppm/-/issues/828) contracts&#58; WS event&#45;name convention &#43; WS&#47;webhook divergence &#43; webhook payload envelope (0&#46;2, api, api&#45;stability)
- [#827](https://gitlab.com/trueppm/trueppm/-/issues/827) helm&#58; clean&#45;install can fail on deprecated Bitnami repo &#43; chart version&#47;tag drift (0&#46;2, helm, infrastructure)
- [#821](https://gitlab.com/trueppm/trueppm/-/issues/821) perf&#40;api&#41;&#58; perf&#45;check 0&#46;2 cluster — task comments, retro action items, project history, attachment destroy (0&#46;2, api, perf)
- [#820](https://gitlab.com/trueppm/trueppm/-/issues/820) policy&#40;api&#41;&#58; BoardSavedViewListView POST open to Viewers — confirm or tighten (0&#46;2, api, question, rbac)

**Docs** (14)

- [#880](https://gitlab.com/trueppm/trueppm/-/issues/880) ADR audit D — Starlight docs consistency &#40;Gantt→Schedule view, organization→Workspace, epic→backlog item, tense, coverage gaps&#41; (docs)
- [#877](https://gitlab.com/trueppm/trueppm/-/issues/877) ADR audit A — structural &#38; status hygiene &#40;numbering collisions, missing 0094, status promotions&#41; (adr, chore, docs)
- [#876](https://gitlab.com/trueppm/trueppm/-/issues/876) ADR full audit &#40;2026&#45;05&#45;30&#41; — umbrella (adr, docs)
- [#845](https://gitlab.com/trueppm/trueppm/-/issues/845) docs&#40;website&#41;&#58; add 0&#46;2 version callouts &#43; sync env&#45;var reference &#40;configuration&#46;md&#41; (0&#46;2, docs)
- [#844](https://gitlab.com/trueppm/trueppm/-/issues/844) docs&#40;website&#41;&#58; 0&#46;2 accuracy — CSV import&#47;export, tense, broken ADR links, baselines version (0&#46;2, docs)
- [#800](https://gitlab.com/trueppm/trueppm/-/issues/800) docs&#58; MS Project import&#47;export — user guide &#43; admin guide (community, docs, integration)
- [#679](https://gitlab.com/trueppm/trueppm/-/issues/679) docs&#40;features&#41;&#58; user&#45;facing pages for Project Notifications, Program Risk Policy, Program Rollup KPIs (chore, docs)
- [#507](https://gitlab.com/trueppm/trueppm/-/issues/507) docs&#58; fix admonition contrast &#43; light&#47;dark mode theme (docs)
- [#463](https://gitlab.com/trueppm/trueppm/-/issues/463) docs&#40;security&#41;&#58; publish SECURITY&#46;md, CONTRIBUTING&#46;md, CODE&#95;OF&#95;CONDUCT&#46;md at repo root (community, docs, security)
- [#462](https://gitlab.com/trueppm/trueppm/-/issues/462) chore&#40;repo&#41;&#58; top&#45;level README revamp for first&#45;impression technical credibility (chore, community, docs)
- [#461](https://gitlab.com/trueppm/trueppm/-/issues/461) docs&#40;website&#41;&#58; finish roadmap&#45;vs&#45;shipped &#43; edition tagging across features&#47; and getting&#45;started&#47; (docs)
- [#460](https://gitlab.com/trueppm/trueppm/-/issues/460) docs&#40;website&#41;&#58; landing page leads with technical substance &#40;code, architecture diagram, demo&#41; — not narrative (community, docs)
- [#459](https://gitlab.com/trueppm/trueppm/-/issues/459) docs&#40;website&#41;&#58; add Maintainers &#47; About page with public founder identity (community, docs)
- [#458](https://gitlab.com/trueppm/trueppm/-/issues/458) chore&#40;website&#41;&#58; migrate from gitlab&#46;io random subdomain to trueppm&#46;com custom domain (chore, community, docs)

**Other** (46, showing 25)

- [#911](https://gitlab.com/trueppm/trueppm/-/issues/911) Main red&#58; &#35;897 in&#45;memory access token has no bootstrap refresh → 401 storm on reload, web&#58;integration fails (bug)
- [#886](https://gitlab.com/trueppm/trueppm/-/issues/886) security&#40;helm&#41;&#58; default install ships PG creds trueppm&#47;trueppm, Valkey auth disabled, plaintext DATABASE&#95;URL, no NetworkPolicy, no containerSecurityContext (bug, critical, helm, infra, security)
- [#843](https://gitlab.com/trueppm/trueppm/-/issues/843) rbac&#40;web&#41;&#58; ProgramProjectsPage gates admin controls on &#62;&#61;3, not ROLE&#95;ADMIN (0&#46;2, bug, frontend, programs, rbac)
- [#835](https://gitlab.com/trueppm/trueppm/-/issues/835) real&#45;time&#58; missing frontend WS handlers &#40;task&#95;link, suggestion, api&#95;token, custom&#95;fields&#41; (0&#46;2, frontend, sync)
- [#833](https://gitlab.com/trueppm/trueppm/-/issues/833) design system&#58; disabled&#58;opacity&#45;50 &#45;&#62; rule&#45;122 recipe &#40;WCAG 1&#46;4&#46;3&#41; (0&#46;2, accessibility, frontend, settings, ux)
- [#831](https://gitlab.com/trueppm/trueppm/-/issues/831) design system&#58; sub&#45;12px text outside settings &#40;rule 50 &#47; WCAG 1&#46;4&#46;3&#41; (0&#46;2, accessibility, frontend, ux)
- [#830](https://gitlab.com/trueppm/trueppm/-/issues/830) design system&#58; bg&#45;semantic &#47;N opacity modifier &#43; disabled&#45;text&#45;on&#45;sunken &#40;rules 8b&#47;87&#41; (0&#46;2, accessibility, design system, frontend, ux)
- [#829](https://gitlab.com/trueppm/trueppm/-/issues/829) frontend&#58; api&#47;types&#46;ts is hand&#45;maintained but labeled 'generated' — generate&#58;types would clobber it (0&#46;2, frontend, types)
- [#796](https://gitlab.com/trueppm/trueppm/-/issues/796) Epic&#58; MS Project import&#47;export — production&#45;ready migration on&#45;ramp &#40;0&#46;2&#41; (community, epic, feature, integration)
- [#792](https://gitlab.com/trueppm/trueppm/-/issues/792) Notification preferences page crashes&#58; &#34;preferences is not iterable&#34; (bug)
- [#783](https://gitlab.com/trueppm/trueppm/-/issues/783) fix&#40;api&#43;web&#41;&#58; 0&#46;2 audit — is&#95;critical dependency drift &#43; stale schedule E2E fixture
- [#782](https://gitlab.com/trueppm/trueppm/-/issues/782) docs&#58; 0&#46;2 audit — website docs sync &#40;stale retention&#47;system&#45;health&#47;programs&#47;roadmap, unpublished pages&#41;
- [#780](https://gitlab.com/trueppm/trueppm/-/issues/780) fix&#40;api&#43;web&#41;&#58; 0&#46;2 audit — realtime broadcast gaps &#40;carry&#45;over, missing frontend handlers&#41;
- [#779](https://gitlab.com/trueppm/trueppm/-/issues/779) fix&#40;web&#41;&#58; 0&#46;2 audit — WCAG 2&#46;1 AA gaps &#40;focus traps, skip&#45;link, window&#46;confirm, grid roles&#41;
- [#778](https://gitlab.com/trueppm/trueppm/-/issues/778) fix&#40;web&#41;&#58; 0&#46;2 audit — design&#45;system token&#45;floor, dark&#45;mode badge fills, drop shadows, phantom token
- [#777](https://gitlab.com/trueppm/trueppm/-/issues/777) fix&#40;helm&#43;api&#41;&#58; 0&#46;2 audit — Helm settings&#45;module crash&#45;loop &#43; undocumented required env vars
- [#774](https://gitlab.com/trueppm/trueppm/-/issues/774) chore&#40;scheduler&#41;&#58; pre&#45;1&#46;0 public&#45;surface hardening — MC reproducibility, Apache&#45;2&#46;0 tier&#45;language leak, README, float parity (0&#46;2)
- [#752](https://gitlab.com/trueppm/trueppm/-/issues/752) feat&#40;api&#41;&#58; fire task&#46;created webhook when a backlog item is pulled (feature)
- [#749](https://gitlab.com/trueppm/trueppm/-/issues/749) Harden trueppm&#45;scheduler against adversarial input &#40;red&#45;team findings&#41; (bug)
- [#742](https://gitlab.com/trueppm/trueppm/-/issues/742) feat&#40;web&#41;&#58; backlog list &#43; pull&#45;down UI &#40;split from &#35;501&#41; (feature, needs&#45;design)
- [#739](https://gitlab.com/trueppm/trueppm/-/issues/739) feat&#40;api&#41;&#58; trigram &#40;pg&#95;trgm&#41; search over the backlog &#40;split from &#35;501&#41; (feature)
- [#737](https://gitlab.com/trueppm/trueppm/-/issues/737) feat&#40;api&#41;&#58; backlog list &#43; pull&#45;down endpoints &#40;split from &#35;501&#41; (feature)
- [#733](https://gitlab.com/trueppm/trueppm/-/issues/733) feat&#40;api&#41;&#58; BacklogItem model &#43; offline&#45;sync participation &#43; migration &#40;split from &#35;501&#41; (feature)
- [#718](https://gitlab.com/trueppm/trueppm/-/issues/718) Bound Python dependency constraints against breaking&#45;major drift &#40;standardize on Django 5&#46;2 LTS&#41; (chore)
- [#705](https://gitlab.com/trueppm/trueppm/-/issues/705) Confirm fast&#45;paths classification for perf&#45;advisory follow&#45;ups &#40;architect&#47;UX skip on &#33;359&#41; (devex)

</details>
<!-- roadmap-issues:end 0.2 -->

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

<!-- roadmap-issues:begin 0.3 -->
<details>
<summary>Closed issues in the 0.3 milestone (388 issues)</summary>

Every group lists its newest issues first. [See the whole milestone on GitLab](https://gitlab.com/trueppm/trueppm/-/milestones/7).

**Agile** (107, showing 25)

- [#1347](https://gitlab.com/trueppm/trueppm/-/issues/1347) Sprint planning gives no path to commit existing backlog stories (agile, bug, frontend)
- [#1291](https://gitlab.com/trueppm/trueppm/-/issues/1291) feat&#40;web&#41;&#58; unified sprint&#45;planning rail — capacity &#43; priority &#43; milestone in one flow (agile, backlog, hybrid, sprints, ux, voc&#45;audit, web)
- [#1290](https://gitlab.com/trueppm/trueppm/-/issues/1290) feat&#40;web&#41;&#58; surface velocity Accept&#47;Dismiss on the sprint surface &#40;not only the schedule drawer&#41; (agile, hybrid, sprints, ux, voc&#45;audit, web)
- [#1289](https://gitlab.com/trueppm/trueppm/-/issues/1289) feat&#40;web&#41;&#58; surface a critical&#45;path chip on board cards &#40;column &#43; queue parity&#41; (agile, board, hybrid, ux, voc&#45;audit, web)
- [#1288](https://gitlab.com/trueppm/trueppm/-/issues/1288) fix&#40;web&#41;&#58; retro promoted&#45;task link is a dead &#35;task&#45; fragment anchor (agile, sprints, ux, voc&#45;audit, web)
- [#1285](https://gitlab.com/trueppm/trueppm/-/issues/1285) Helios demo&#58; build stories have no realistic duration, so they render as 1&#45;day slivers in the sprint window (agile, api)
- [#1284](https://gitlab.com/trueppm/trueppm/-/issues/1284) Schedule&#58; sprint&#45;assigned tasks with no planned&#95;start collapse to the project origin instead of their sprint window (agile, api)
- [#1280](https://gitlab.com/trueppm/trueppm/-/issues/1280) feat&#40;api&#43;web&#41;&#58; continuous&#45;flow throughput forecast — 'finish in &#126;N weeks at current throughput' (agile, api, board, feat, hybrid, web)
- [#1279](https://gitlab.com/trueppm/trueppm/-/issues/1279) feat&#40;api&#43;web&#41;&#58; sprint burnup chart — scope line vs completed line alongside burndown (agile, api, feat, sprints, ux, web)
- [#1278](https://gitlab.com/trueppm/trueppm/-/issues/1278) feat&#40;web&#43;api&#41;&#58; daily standup surface — walk&#45;the&#45;board view &#40;per&#45;person yesterday&#47;today&#47;blockers&#41; (agile, api, feat, sprints, ux, web)
- [#1188](https://gitlab.com/trueppm/trueppm/-/issues/1188) feat&#40;web&#41;&#58; surface flow analytics in the Kanban panel — cycle&#47;lead&#47;CFD charts, WIP breach chip, throughput forecast range (agile, board, design&#45;system&#45;v2, feat, ux, web)
- [#1174](https://gitlab.com/trueppm/trueppm/-/issues/1174) feat&#40;web&#41;&#58; blocker roll&#45;up panels &#40;project &#43; sprint&#41; &#43; task&#45;detail expand&#45;to&#45;full&#45;page (agile, design&#45;system&#45;v2, sprints, ux, web)
- [#1168](https://gitlab.com/trueppm/trueppm/-/issues/1168) feat&#40;web&#41;&#58; v2 task detail — drawer &#43; expand&#45;to&#45;full&#45;page&#59; fold blocker UI &#40;&#35;1135&#47;&#35;1134&#41; &#43; Signal Privacy into v2 (agile, design&#45;system&#45;v2, ux, web)
- [#1161](https://gitlab.com/trueppm/trueppm/-/issues/1161) feat&#40;api&#41;&#58; throughput&#45;based delivery forecast for sprintless&#47;flow projects &#40;no velocity dependency&#41; (agile, api, board, feat, hybrid)
- [#1156](https://gitlab.com/trueppm/trueppm/-/issues/1156) feat&#40;web&#41;&#58; distinguish the soft 'waiting on' blocker link from a CPM dependency in the UI (agile, design&#45;system&#45;v2, ux, voc&#45;audit, web)
- [#1149](https://gitlab.com/trueppm/trueppm/-/issues/1149) feat&#40;api&#43;web&#41;&#58; within&#45;program resource contention view — over&#45;allocation across a program's projects &#40;OSS&#41; (api, feat, hybrid, resource, web)
- [#1146](https://gitlab.com/trueppm/trueppm/-/issues/1146) feat&#40;web&#41;&#58; task taxonomy editor — type &#47; governance&#95;class &#47; delivery&#95;mode controls in the task editor (agile, feat, ux, web)
- [#1141](https://gitlab.com/trueppm/trueppm/-/issues/1141) feat&#40;web&#41;&#58; sprint board — 'my cards' filter, persist active&#45;sprint default, switcher pruning &#43; read&#45;only indicator (agile, board, ux, voc&#45;audit, web)
- [#1140](https://gitlab.com/trueppm/trueppm/-/issues/1140) feat&#40;web&#41;&#58; board scope&#45;injection UX — drop confirmation toast &#43; PO&#47;SM&#45;reachable approve action (agile, board, sprints, ux, voc&#45;audit, web)
- [#1139](https://gitlab.com/trueppm/trueppm/-/issues/1139) feat&#40;web&#41;&#58; per&#45;column WIP indicator on the sprint board &#40;count &#47; soft limit&#41; (agile, board, ux, voc&#45;audit, web)
- [#1138](https://gitlab.com/trueppm/trueppm/-/issues/1138) feat&#40;web&#41;&#58; sprint board container chrome — goal &#43; dates &#43; day&#45;counter header and a burndown widget (agile, board, sprints, ux, voc&#45;audit, web)
- [#1135](https://gitlab.com/trueppm/trueppm/-/issues/1135) feat&#40;api&#43;web&#41;&#58; structured blocker fields — type&#47;severity &#43; link to blocking task &#43; blocked&#95;since &#40;the unshipped half of &#35;476&#41; (agile, api, ux, voc&#45;audit, web)
- [#1134](https://gitlab.com/trueppm/trueppm/-/issues/1134) feat&#40;api&#43;web&#41;&#58; blocker visibility for the people who clear blockers — SM&#47;PM notification &#43; 'blocked on my projects' roll&#45;up (agile, api, rbac, sprints, ux, voc&#45;audit, web)
- [#1133](https://gitlab.com/trueppm/trueppm/-/issues/1133) feat&#40;web&#41;&#58; Sprint Review — rename 'not accepted' to 'criteria incomplete'&#59; reconsider count exposure (agile, sprints, ux, voc&#45;audit, web)
- [#1132](https://gitlab.com/trueppm/trueppm/-/issues/1132) feat&#40;web&#41;&#58; Sprint Review — one&#45;tap 'flag for backlog' on not&#45;accepted stories &#40;close the retro loop&#41; (agile, backlog, sprints, ux, voc&#45;audit, web)

**Schedule** (38, showing 25)

- [#1355](https://gitlab.com/trueppm/trueppm/-/issues/1355) contract&#58; 0&#46;3 fix&#45;now public&#45;surface tidies &#40;scheduler enum casing &#43; error base, WS versioning, env&#45;var namespace, pagination envelope, slot&#45;registry reserve&#41; (0&#46;3, api, backend, scheduler)
- [#1353](https://gitlab.com/trueppm/trueppm/-/issues/1353) scheduler&#58; pip public&#45;surface hygiene for 0&#46;3 — &#40;de&#41;serialization docstrings, export validator caps, consistent InvalidScheduleInput (0&#46;3, scheduler)
- [#1344](https://gitlab.com/trueppm/trueppm/-/issues/1344) scheduler&#58; drop cli&#46;py from coverage omit — it's tested by test&#95;cli&#46;py but unmeasured (0&#46;3, scheduler)
- [#1343](https://gitlab.com/trueppm/trueppm/-/issues/1343) scheduler&#58; document reserved&#45;but&#45;inert public fields in Task&#47;Calendar class docstrings (0&#46;3, scheduler)
- [#1342](https://gitlab.com/trueppm/trueppm/-/issues/1342) scheduler&#58; mypy pinned to python&#95;version 3&#46;11 doesn't validate the 3&#46;12&#47;3&#46;13 it advertises (0&#46;3, scheduler)
- [#1341](https://gitlab.com/trueppm/trueppm/-/issues/1341) scheduler&#58; monte&#95;carlo&#40;&#41; default max&#95;runs&#61;1000 contradicts its own 10k&#45;run docstring example (0&#46;3, scheduler)
- [#1340](https://gitlab.com/trueppm/trueppm/-/issues/1340) Monte Carlo silently forecasts a flat date when estimates are missing or withheld — surface the reason (bug, scheduler)
- [#1336](https://gitlab.com/trueppm/trueppm/-/issues/1336) Monte Carlo ignores team velocity on agile &#40;Scrum&#41; projects — forecast collapses to a flat date (bug, scheduler)
- [#1325](https://gitlab.com/trueppm/trueppm/-/issues/1325) contract&#58; 0&#46;3 public&#45;API down&#45;payments &#40;scheduler pip, REST&#47;WS&#47;env&#45;var consistency&#41; (0&#46;3, api, api&#45;stability, scheduler)
- [#1231](https://gitlab.com/trueppm/trueppm/-/issues/1231) feat&#40;api&#43;web&#41;&#58; persist per&#45;run Monte Carlo distribution so historical runs re&#45;render their histogram (api, feature, monte&#45;carlo, scheduler, web)
- [#1222](https://gitlab.com/trueppm/trueppm/-/issues/1222) feat&#40;scheduler&#43;api&#43;web&#41;&#58; Schedule &#34;Forecast &#38; sensitivity&#34; insights panel — duration&#45;sensitivity tornado (Claude Design, api, design&#45;system&#45;v2, feat, scheduler, web)
- [#1209](https://gitlab.com/trueppm/trueppm/-/issues/1209) scheduler&#58; public&#45;API type&#45;confusion leaks undocumented exceptions &#40;find&#95;cycle, direct engine&#47;model calls&#41; (bug, scheduler, security)
- [#1208](https://gitlab.com/trueppm/trueppm/-/issues/1208) scheduler&#58; expand&#95;summary&#95;dependencies has no cross&#45;product cap or leaf cache &#40;the cycle&#45;check twin has both&#41; (bug, performance, scheduler, security)
- [#1207](https://gitlab.com/trueppm/trueppm/-/issues/1207) scheduler&#58; Project&#46;from&#95;json escapes the documented exception contract on untrusted input &#40;RecursionError, OverflowError, AttributeError&#41; (bug, scheduler, security)
- [#1206](https://gitlab.com/trueppm/trueppm/-/issues/1206) scheduler&#58; Calendar&#46;exceptions count is unbounded — is&#95;working&#95;day is O&#40;E&#41; per day → O&#40;span × E&#41; minutes&#45;long worker stall &#40;DoS&#41; (bug, performance, scheduler)
- [#1205](https://gitlab.com/trueppm/trueppm/-/issues/1205) scheduler&#58; Monte Carlo lag&#45;delta precompute is O&#40;distinct&#45;lags × span&#41; pure&#45;Python — &#126;30s synchronous worker stall &#40;DoS&#41; (bug, monte&#45;carlo, performance, scheduler)
- [#1070](https://gitlab.com/trueppm/trueppm/-/issues/1070) Scheduler input&#45;robustness batch&#58; non&#45;finite agile fields, empty&#45;children summary, CLI max&#95;tasks cap (bug, scheduler)
- [#1069](https://gitlab.com/trueppm/trueppm/-/issues/1069) PERT three&#45;point estimates not validated for ordering — most&#95;likely outside &#91;optimistic, pessimistic&#93; silently collapses to a constant beyond pessimistic (bug, scheduler)
- [#1068](https://gitlab.com/trueppm/trueppm/-/issues/1068) Monte Carlo ignores planned&#95;start &#40;SNET&#41; — distributions can be far earlier than the deterministic schedule (bug, scheduler)
- [#1067](https://gitlab.com/trueppm/trueppm/-/issues/1067) Monte Carlo working&#45;day index undersized for velocity&#45;sampled scrum durations — completion dates silently clamped (bug, scheduler)
- [#1066](https://gitlab.com/trueppm/trueppm/-/issues/1066) Monte Carlo diverges from CPM on zero&#45;duration milestones (bug, scheduler)
- [#1053](https://gitlab.com/trueppm/trueppm/-/issues/1053) fix&#40;web&#41;&#58; demo on&#45;ramp — async&#45;CPM 'recalculating' banner after sample load &#43; sample banner on project views &#43; destructive&#45;remove copy (0&#46;3, scheduler, ux, voc&#45;audit, web)
- [#1032](https://gitlab.com/trueppm/trueppm/-/issues/1032) fix&#40;web&#41;&#58; Gantt bar labels use white text on 400&#45;stop fills — fails WCAG 1&#46;4&#46;3 &#40;use dark labels&#41; (0&#46;3, accessibility, gantt, ux, web)
- [#1010](https://gitlab.com/trueppm/trueppm/-/issues/1010) fix&#40;scheduler&#41;&#58; document MC velocity clamp lower&#45;bound, reject non&#45;finite story&#95;points&#47;velocity in from&#95;dict, note is&#95;recurring exclusion contract (0&#46;3, docs, scheduler)
- [#1000](https://gitlab.com/trueppm/trueppm/-/issues/1000) perf&#40;web&#41;&#58; Gantt dependency&#45;arrow layer rebuilds full&#45;N routing structures on every scroll frame &#40;split from &#35;773&#41; (0&#46;3, gantt, perf, web)

**Mobile** (2)

- [#1324](https://gitlab.com/trueppm/trueppm/-/issues/1324) fix&#40;web&#41;&#58; Today view unreachable on mobile — missing from BottomNav (0&#46;3, frontend, mobile)
- [#1136](https://gitlab.com/trueppm/trueppm/-/issues/1136) feat&#40;api&#43;web&#41;&#58; deliver task&#46;blocked off&#45;device — opt&#45;in push&#47;email for the blocked signal (api, mobile, notifications, ux, voc&#45;audit, web)

**Platform** (133, showing 25)

- [#1363](https://gitlab.com/trueppm/trueppm/-/issues/1363) api&#45;docs&#58; 0&#46;3 OpenAPI accuracy — MonteCarloLatest&#47;rollup&#47;resource&#45;contention return rich JSON documented as 'No response body'&#47;untyped (0&#46;3, api, backend)
- [#1359](https://gitlab.com/trueppm/trueppm/-/issues/1359) realtime&#58; untracked broadcast gaps — roster&#95;changed zero&#45;assignment skip, silent sprint&#45;retro upsert&#47;visibility, MS Project import, slip&#45;conflict (0&#46;3, api, backend)
- [#1357](https://gitlab.com/trueppm/trueppm/-/issues/1357) a11y&#58; 0&#46;3 dialog focus&#45;trap &#43; window&#46;confirm regressions &#43; touch targets &#43; Gantt&#45;deps accessible alternative (0&#46;3, frontend, web)
- [#1352](https://gitlab.com/trueppm/trueppm/-/issues/1352) perf&#40;api&#41;&#58; residual N&#43;1 &#47; missing&#45;index &#47; unbounded&#45;list gaps &#40;follow&#45;up to &#35;1316&#45;&#35;1319, &#35;1317&#41; (0&#46;3, api, backend, perf, performance)
- [#1351](https://gitlab.com/trueppm/trueppm/-/issues/1351) rbac&#58; express in&#45;body role gates as DRF permission classes &#40;defense&#45;in&#45;depth&#41; &#43; Viewer WebSocket read consistency (0&#46;3, api, backend, rbac)
- [#1350](https://gitlab.com/trueppm/trueppm/-/issues/1350) security&#58; seed&#95;demo&#95;project hardcodes DEMO&#95;PASSWORD&#61;'demo' with no production guard (0&#46;3, api, backend, bug)
- [#1349](https://gitlab.com/trueppm/trueppm/-/issues/1349) security&#40;api&#41;&#58; BaselineSerializer&#46;is&#95;active is writable — bypasses BaselineActivateView, 500 on double&#45;activate (0&#46;3, api, backend, bug)
- [#1335](https://gitlab.com/trueppm/trueppm/-/issues/1335) Workspace Settings unreachable for the first admin&#58; &#47;auth&#47;me ignores the implicit superuser OWNER bootstrap (api, auth, backend, bug, rbac)
- [#1329](https://gitlab.com/trueppm/trueppm/-/issues/1329) api&#58; OpenAPI schema accuracy for integrators &#40;servers, requestBody, sync params, summaries&#41; (0&#46;3, api, api&#45;stability, docs)
- [#1323](https://gitlab.com/trueppm/trueppm/-/issues/1323) realtime&#58; broadcast gaps &#43; on&#95;commit hardening on board&#45;scoped writes (0&#46;3, api, real&#45;time)
- [#1322](https://gitlab.com/trueppm/trueppm/-/issues/1322) TEST&#45;DELETE&#45;ME prerelease diag (0&#46;3, api, perf)
- [#1320](https://gitlab.com/trueppm/trueppm/-/issues/1320) security&#40;docs&#41;&#58; 0&#46;3 operator security notes — DB TLS default &#43; SSRF rebinding boundary (0&#46;3, api, docs, security)
- [#1319](https://gitlab.com/trueppm/trueppm/-/issues/1319) perf&#40;api&#41;&#58; eliminate hot&#45;path serializer N&#43;1s &#40;missing select&#95;related&#47;prefetch&#41; (0&#46;3, api, perf)
- [#1318](https://gitlab.com/trueppm/trueppm/-/issues/1318) perf&#40;api&#41;&#58; cap unbounded history materialization before pagination (0&#46;3, api, perf)
- [#1317](https://gitlab.com/trueppm/trueppm/-/issues/1317) perf&#40;api&#41;&#58; paginate unbounded list endpoints &#40;members, teams, taskruns, failed&#45;tasks, import&#45;provenance, webhook&#45;deliveries, slip&#45;conflicts&#41; (0&#46;3, api, perf)
- [#1316](https://gitlab.com/trueppm/trueppm/-/issues/1316) perf&#40;api&#41;&#58; wrap multi&#45;write&#47;cascade paths in transaction&#46;atomic &#43; select&#95;for&#95;update (0&#46;3, api, correctness, perf)
- [#1264](https://gitlab.com/trueppm/trueppm/-/issues/1264) feat&#40;api&#41;&#58; live board&#46;activity WebSocket push &#43; HistoricalTask perf index &#40;deferred from &#35;1261&#41; (api, backend, board)
- [#1250](https://gitlab.com/trueppm/trueppm/-/issues/1250) fix&#40;web&#41;&#58; Schedule Build Mode hint strip wastes vertical real estate above the Forecast bar (ux, web)
- [#1249](https://gitlab.com/trueppm/trueppm/-/issues/1249) fix&#40;web&#41;&#58; sprint board header burndown sparkline — ideal &#38; actual lines misaligned &#40;scale&#47;denominator mismatch&#41; (ux, web)
- [#1248](https://gitlab.com/trueppm/trueppm/-/issues/1248) feat&#40;web&#41;&#58; consolidate entity Settings into one scrolling page per workspace&#47;program&#47;project &#40;supersede ADR&#45;0061 multi&#45;route shell&#41; — v2 IA gap (design&#45;system&#45;v2, ux, web)
- [#1233](https://gitlab.com/trueppm/trueppm/-/issues/1233) feat&#40;api&#43;web&#41;&#58; generalize bulk&#45;edit matrix to any inherited field &#40;calendar&#47;notifications&#47;risk&#47;iteration&#41;, workspace→programs &#43; program→projects (design&#45;system&#45;v2, ux, web)
- [#1232](https://gitlab.com/trueppm/trueppm/-/issues/1232) feat&#40;api&#43;web&#41;&#58; workspace&#45;level Monte Carlo forecast&#45;history option &#40;on&#47;off, retention, attribution visibility&#41; (api, feature, monte&#45;carlo, settings, web)
- [#1229](https://gitlab.com/trueppm/trueppm/-/issues/1229) feat&#40;web&#41;&#58; legibility floor — raise structural micro&#45;labels from 10px to the 11px brand floor (design&#45;system&#45;v2, ux, web)
- [#1227](https://gitlab.com/trueppm/trueppm/-/issues/1227) feat&#40;web&#41;&#58; overlay motion — modal scale&#45;in &#43; save&#45;bar slide&#45;up &#43; drawer ease (design&#45;system&#45;v2, ux, web)
- [#1226](https://gitlab.com/trueppm/trueppm/-/issues/1226) feat&#40;web&#41;&#58; task&#45;complete spring &#40;checkpop&#41; &#43; warm toast &#43; My Work checkbox (design&#45;system&#45;v2, ux, web)

**Resource** (1)

- [#621](https://gitlab.com/trueppm/trueppm/-/issues/621) Resources &#43; accounts in sample seed data (feat, rbac, resource)

**Docs** (16)

- [#1330](https://gitlab.com/trueppm/trueppm/-/issues/1330) docs&#58; 0&#46;3 tagging&#45;checklist content &#40;what's&#45;built&#45;today row, upgrade&#45;0&#46;3, v2 refresh page&#41; (0&#46;3, docs)
- [#1275](https://gitlab.com/trueppm/trueppm/-/issues/1275) feat&#40;api&#43;web&#41;&#58; notify eligible voters when a signal ceiling&#45;raise proposal opens &#47; resolves (notification, ux, voc&#45;audit)
- [#1110](https://gitlab.com/trueppm/trueppm/-/issues/1110) docs&#58; full documentation accuracy sweep 2026&#45;06&#45;10 — &#126;58 factual errors across site &#43; READMEs (docs)
- [#1077](https://gitlab.com/trueppm/trueppm/-/issues/1077) docs&#40;personas&#41;&#58; honesty &#43; traceability pass — Sarah&#47;David release&#45;window annotations, persona↔RBAC mapping, seed↔persona mapping (docs, fable&#45;audit&#45;20260610)
- [#979](https://gitlab.com/trueppm/trueppm/-/issues/979) fix&#40;web&#41;&#58; in&#45;app documentation links &#40;&#34;Open runbook&#34; et al&#46;&#41; point to dead &#47;docs&#47;&#42; paths (bug, docs, frontend)
- [#918](https://gitlab.com/trueppm/trueppm/-/issues/918) chore&#40;adr&#41;&#58; resolve 7 ADR&#45;number collisions &#40;carved out of &#35;877 A1&#41; (adr, chore, docs, fable&#45;audit&#45;20260610)
- [#905](https://gitlab.com/trueppm/trueppm/-/issues/905) security&#40;deps&#41;&#58; bump ⁠&#64;⁠astrojs&#47;starlight transitive devalue &#43; fast&#45;uri to clear two HIGH CVEs &#40;build&#45;time only on docs site&#41; (deps, docs, security)
- [#859](https://gitlab.com/trueppm/trueppm/-/issues/859) feat&#40;api&#43;web&#41;&#58; OSS operational audit log — append&#45;only workspace admin event log &#43; Enterprise&#45;signing extension point (enterprise&#45;boundary, voc&#45;audit)
- [#856](https://gitlab.com/trueppm/trueppm/-/issues/856) feat&#40;web&#41;&#58; contributor&#45;scoped settings entry — Member sees Notifications &#43; Profile only (ux, voc&#45;audit)
- [#855](https://gitlab.com/trueppm/trueppm/-/issues/855) feat&#40;web&#41;&#58; Member&#45;default &#34;Signal&#45;only&#34; notification profile with one&#45;click escape to full matrix (ux, voc&#45;audit)
- [#850](https://gitlab.com/trueppm/trueppm/-/issues/850) chore&#58; enterprise SKILL guest clarification &#43; projects signal send&#95;robust &#43; docs&#45;writer skill &#40;Starlight&#41; (0&#46;3, docs, enterprise&#45;boundary, tooling)
- [#807](https://gitlab.com/trueppm/trueppm/-/issues/807) docs&#40;website&#41;&#58; version&#45;status accuracy — single source of truth &#43; CI guard &#43; remaining sweep fixes (community, docs, fable&#45;audit&#45;20260610)
- [#623](https://gitlab.com/trueppm/trueppm/-/issues/623) Docs&#58; sample projects walkthrough &#43; import instructions (docs)
- [#622](https://gitlab.com/trueppm/trueppm/-/issues/622) Risk register entries across sample projects (docs, feat)
- [#614](https://gitlab.com/trueppm/trueppm/-/issues/614) Define JSON seed&#45;data schema for sample projects (data&#45;model, docs, feat)
- [#613](https://gitlab.com/trueppm/trueppm/-/issues/613) Epic&#58; Sample projects &#43; universal JSON import&#47;export (data&#45;model, docs, epic, feat)

**Other** (91, showing 25)

- [#1391](https://gitlab.com/trueppm/trueppm/-/issues/1391) Harden release&#46;sh&#58; pre&#45;tag image Trivy scan &#43; complete base&#45;image build&#45;tool CVE fix &#40;&#35;1388 follow&#45;up&#41; (ci, security)
- [#1390](https://gitlab.com/trueppm/trueppm/-/issues/1390) scheduler&#58;publish fails — twine &#45;&#45;attestations needs sidecars passed as args &#40;post&#45;&#35;1387&#41;
- [#1389](https://gitlab.com/trueppm/trueppm/-/issues/1389) release&#46;sh bumps pyproject versions but never regenerates uv&#46;lock → red main post&#45;tag (bug)
- [#1388](https://gitlab.com/trueppm/trueppm/-/issues/1388) api&#58;publish blocked by Trivy CVE&#45;2026&#45;24049 in wheel 0&#46;45&#46;1 — bump to &#62;&#61; 0&#46;46&#46;2 &#40;needs 0&#46;3&#46;0&#45;alpha&#46;2&#41;
- [#1387](https://gitlab.com/trueppm/trueppm/-/issues/1387) scheduler&#58;publish fails — PyPI Trusted Publisher not registered for trueppm&#45;scheduler &#40;post&#45;&#35;938&#41;
- [#1386](https://gitlab.com/trueppm/trueppm/-/issues/1386) release&#46;sh&#58; release commit omits consumed changelog&#46;d&#47; fragment deletions
- [#1383](https://gitlab.com/trueppm/trueppm/-/issues/1383) release tooling&#58; assemble&#45;changelog&#46;sh uses bash 4&#43; constructs, breaks on macOS bash 3&#46;2
- [#1382](https://gitlab.com/trueppm/trueppm/-/issues/1382) chore&#40;tooling&#41;&#58; broadcast&#45;check — flag indirect&#47;variable&#45;event&#95;type emitters that escape the WS freeze guard (0&#46;3, dx, tooling)
- [#1381](https://gitlab.com/trueppm/trueppm/-/issues/1381) fix&#40;api&#41;&#58; add task&#95;run&#95;&#42; events to FROZEN&#95;WS&#95;EVENT&#95;TYPES &#43; declare application&#47;xml on msproject export before the 0&#46;3 contract freezes (0&#46;3)
- [#1380](https://gitlab.com/trueppm/trueppm/-/issues/1380) docs&#58; fix broken burn&#45;charts anchor &#43; qualify the demo&#45;password claim on install&#47;quickstart pages (0&#46;3)
- [#1379](https://gitlab.com/trueppm/trueppm/-/issues/1379) docs&#40;architecture&#41;&#58; document the WebSocket event&#45;naming convention before 0&#46;3 freezes the event&#45;string surface (0&#46;3)
- [#1378](https://gitlab.com/trueppm/trueppm/-/issues/1378) fix&#40;api&#41;&#58; unify since&#47;until field type &#40;date vs date&#45;time&#41; across new 0&#46;3 computed endpoints before the contract freezes (0&#46;3)
- [#1377](https://gitlab.com/trueppm/trueppm/-/issues/1377) fix&#40;web&#41;&#58; warning&#45;badge contrast fails WCAG 1&#46;4&#46;3 &#40;&#126;2&#46;74&#58;1&#41; on 6 shipped surfaces (0&#46;3)
- [#1376](https://gitlab.com/trueppm/trueppm/-/issues/1376) perf&#40;api&#41;&#58; &#95;backlog&#95;qs missing select&#95;related &#40;met&#95;by, blocked&#95;by, blocking&#95;task&#41; — grooming&#45;board N&#43;1 (0&#46;3)
- [#1375](https://gitlab.com/trueppm/trueppm/-/issues/1375) security&#40;api&#41;&#58; seed&#95;integration&#95;fixtures hardcoded password &#43; no prod guard &#40;residual of &#35;1350&#41; (0&#46;3)
- [#1374](https://gitlab.com/trueppm/trueppm/-/issues/1374) fix&#40;api&#41;&#58; DRF&#45;layer permission residuals — include&#95;deleted admin gate &#43; MsProject import IsProjectAdmin &#40;defense&#45;in&#45;depth&#41; (0&#46;3)
- [#1373](https://gitlab.com/trueppm/trueppm/-/issues/1373) fix&#40;api&#41;&#58; scope accept&#47;decline&#47;revoke&#95;suggestion through project membership &#40;RBAC residual&#41; (0&#46;3)
- [#1372](https://gitlab.com/trueppm/trueppm/-/issues/1372) trueppm&#45;scheduler&#58; rotate package CHANGELOG into a dated release&#45;notes section at tag time
- [#1365](https://gitlab.com/trueppm/trueppm/-/issues/1365) test&#58; 0&#46;3 coverage gaps — &#35;1093 CREATE&#45;bypass &#43; Baseline is&#95;active regression tests, stale MC mocks, routing&#45;only hooks, import&#95;seed CLI, &#35;1347 positive E2E (0&#46;3, backend, frontend)
- [#1364](https://gitlab.com/trueppm/trueppm/-/issues/1364) deps&#40;0&#46;3&#41;&#58; psycopg prod&#45;install hardening &#40;&#91;c&#93;&#43;system libpq&#41; &#43; LGPL&#45;3&#46;0 compliance&#59; html&#45;to&#45;image caret pin (0&#46;3)
- [#1362](https://gitlab.com/trueppm/trueppm/-/issues/1362) docs&#58; 0&#46;3 pre&#45;tag polish — fill screenshot placeholders, add Flow&#45;analytics page, fix version&#45;tense &#43; shipped&#45;feature 'will be', missing nav links (0&#46;3)
- [#1358](https://gitlab.com/trueppm/trueppm/-/issues/1358) ux&#58; residual v2 token drift &#40;raw hex role chips, sub&#45;12px chips, disabled&#45;token on readable text&#41; &#43; WIP&#45;limit at&#45;limit band bug (0&#46;3, frontend)
- [#1354](https://gitlab.com/trueppm/trueppm/-/issues/1354) 🔴 self&#45;host install crash&#45;loops&#58; &#46;env&#46;example &#43; Helm envFrom don't satisfy 0&#46;3's import&#45;time boot guards &#40;INTEGRATION&#95;ENCRYPTION&#95;KEY, storage&#41; (0&#46;3, backend, bug)
- [#1348](https://gitlab.com/trueppm/trueppm/-/issues/1348) CI flakiness&#58; coverage&#47;e2e aggregation jobs fail on heterogeneous&#45;runner builds&#95;dir mismatch (ci, flake, infra)
- [#1346](https://gitlab.com/trueppm/trueppm/-/issues/1346) Product Backlog&#58; no way to edit an epic's details &#40;only rename&#47;delete&#41;

</details>
<!-- roadmap-issues:end 0.3 -->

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
- **Inbound Jira, coexistence-first** (#1418 #1419 #1420 #1421 #1422 — the web + API slice of umbrella epic #1394, which stays open until its mobile connect leg, #1423, lands at 1.0) — a one-way, personal, read-only Jira → TruePPM card pull into My Work, **on demand by default, continuous if you opt in**: connect your own Jira account (Cloud or Data Center / Server) once, and each pull brings your assigned issues in beside your native tasks so contributors never double-enter. A **Check for new items automatically** switch on the connected card (#3104) turns that on-demand pull into a continuous one — off by default (on for a newly connected source from 0.5, #2707), per connection and per person, checking the source roughly every 15 minutes and pausing itself on a connection that needs reconnecting. Run TruePPM alongside Jira and get the CPM forecast without asking the team to switch first (distinct from the full one-time migration import, which lands at 0.6). Paired with a minimal computable Jira import (#1664) — an offline **Export → XML** upload from Jira Server / Data Center, one import per file and no live connection, that turns issues into a CPM-schedulable network — and a write-parity + cycle guard (#1665) that validates any agent- or importer-generated task graph before it touches the schedule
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

<!-- roadmap-issues:begin 0.4 -->
<details>
<summary>Closed issues in the 0.4 milestone (1912 issues)</summary>

Every group lists its newest issues first. [See the whole milestone on GitLab](https://gitlab.com/trueppm/trueppm/-/milestones/8).

**Agile** (58, showing 25)

- [#4051](https://gitlab.com/trueppm/trueppm/-/issues/4051) fix&#40;web&#41;&#58; VelocityPanel chart balloons to &#126;1,800px with few sprints — viewBox width scales with sprint count under w&#45;full h&#45;auto (bug, frontend, sprints, web)
- [#3845](https://gitlab.com/trueppm/trueppm/-/issues/3845) fix&#40;web,api&#41;&#58; CapacityPreflight's hours&#45;axis still paints 0 committed hours 'on&#95;track' — contradicts its own commit's rule 416 (api, bug, frontend, sprints, voc&#45;audit, web)
- [#3644](https://gitlab.com/trueppm/trueppm/-/issues/3644) fix&#40;web&#41;&#58; the program backlog is agile&#45;shaped and methodology&#45;blind — Story Points vocabulary, Tags that are not Labels, and a pull that promises a tab WATERFALL hides (frontend, hybrid, programs, ux, web)
- [#3496](https://gitlab.com/trueppm/trueppm/-/issues/3496) feat&#40;seeds&#41;&#58; a kanban flow lane, bug&#47;spike&#47;tech&#45;debt task types, and blockers of every type — none appear in any sample (agile, api, backend, board, feat)
- [#3488](https://gitlab.com/trueppm/trueppm/-/issues/3488) fix&#40;api&#41;&#58; seed sprint&#46;close bypasses the close service — 0 SprintTaskOutcome rows and no velocity suggestion for any closed sample sprint (agile, api, backend, bug)
- [#3472](https://gitlab.com/trueppm/trueppm/-/issues/3472) fix&#40;web&#41;&#58; Sprints velocity card says 'No closed sprints yet' over four completed sprints — read velocity&#95;suppressed (agile, bug, frontend, ux, ux&#45;audit&#45;20260906, web)
- [#3341](https://gitlab.com/trueppm/trueppm/-/issues/3341) docs&#40;website&#41;&#58; the bridge is described three ways — the&#45;story claims sprint close reschedules&#59; code writes a forecast band (bug, docs, documentation, hybrid, web)
- [#3096](https://gitlab.com/trueppm/trueppm/-/issues/3096) feat&#40;api&#41;&#58; the Aurora agile sample never pivots (agile, api, enhancement)
- [#3040](https://gitlab.com/trueppm/trueppm/-/issues/3040) fix&#40;web&#41;&#58; the outline and the timeline disagree about a MIXED phase, and MIXED never reaches a screen reader on the canvas (accessibility, bug, frontend, hybrid, schedule, voc&#45;audit, web)
- [#3035](https://gitlab.com/trueppm/trueppm/-/issues/3035) fix&#40;web&#41;&#58; ⌘⇧M is unreachable from the backlog an agile project lands on — the TODO blocking it names an issue that has merged (agile, bug, frontend, hybrid, ux, voc&#45;audit, web)
- [#2992](https://gitlab.com/trueppm/trueppm/-/issues/2992) feat&#40;web&#43;mcp&#41;&#58; surface a failed sprint close — the close&#45;request read route has no consumer in either client (api, backend, feat, frontend, real&#45;time, sprints, web)
- [#2972](https://gitlab.com/trueppm/trueppm/-/issues/2972) feat&#40;api&#43;web&#41;&#58; config&#45;change notification — removing a lane or switching the preset must tell everyone assigned (Claude Design, agile, api, backend, feat, settings, web)
- [#2969](https://gitlab.com/trueppm/trueppm/-/issues/2969) feat&#40;web&#41;&#58; &#34;How this team works&#34; — three settings anchors collapse into one page (Claude Design, agile, feat, frontend, settings, web)
- [#2968](https://gitlab.com/trueppm/trueppm/-/issues/2968) feat&#40;api&#43;web&#41;&#58; POST &#47;projects&#47;&#58;id&#47;sprints&#58;generate — standing up twelve sprints is data entry, not planning (Claude Design, agile, api, backend, feat, sprints, web)
- [#2967](https://gitlab.com/trueppm/trueppm/-/issues/2967) feat&#40;api&#43;web&#41;&#58; board lanes — N named lanes over the 5 canonical statuses, Task&#46;status untouched (Claude Design, agile, api, backend, board, feat, web)
- [#2966](https://gitlab.com/trueppm/trueppm/-/issues/2966) feat&#40;web&#41;&#58; the velocity twin — a release forecast in the sprint rail, as a range (Claude Design, agile, feat, frontend, sprints, web)
- [#2743](https://gitlab.com/trueppm/trueppm/-/issues/2743) Epic&#58; Project Designer — team setup and template governance &#40;lanes, cadence, gallery, digest&#41; (Claude Design, agile, api, backend, board, epic, feat, frontend, settings, web)
- [#2741](https://gitlab.com/trueppm/trueppm/-/issues/2741) Epic&#58; Project Designer — declaring the hybrid split &#40;two&#45;axis classification, made visible&#41; (Claude Design, api, backend, epic, feat, frontend, hybrid, schedule, web)
- [#2738](https://gitlab.com/trueppm/trueppm/-/issues/2738) feat&#40;web&#41;&#58; draw the sprint window band on the schedule canvas, not in a second view (Claude Design, feat, frontend, gantt, hybrid, schedule, sprints, web)
- [#2737](https://gitlab.com/trueppm/trueppm/-/issues/2737) feat&#40;web&#41;&#58; make delivery mode visible at a glance — gutter, chip, MIXED parents, bar texture (Claude Design, accessibility, feat, frontend, gantt, hybrid, schedule, ux, web)
- [#2736](https://gitlab.com/trueppm/trueppm/-/issues/2736) feat&#40;web&#41;&#58; the classification popover — declare the hybrid split once, with a preview that names exactly what changes (Claude Design, feat, frontend, hybrid, ux, web)
- [#2735](https://gitlab.com/trueppm/trueppm/-/issues/2735) feat&#40;api&#41;&#58; subtree classification cascade — two orthogonal axes, and milestones must survive it (Claude Design, api, backend, correctness, data&#45;model, feat, hybrid)
- [#2734](https://gitlab.com/trueppm/trueppm/-/issues/2734) feat&#40;web&#41;&#58; agile landing — a backlog that stands itself up, in the same designer (Claude Design, agile, backlog, feat, frontend, ux, web)
- [#2670](https://gitlab.com/trueppm/trueppm/-/issues/2670) design&#40;web&#41;&#58; sprint planning has no story picker — &#34;Pull from backlog&#34; is a link, and DoR readiness is never applied at the point of commit (0&#46;4, Claude Design, agile, api, design, enhancement, sprints, ux, web)
- [#2667](https://gitlab.com/trueppm/trueppm/-/issues/2667) fix&#40;web&#43;api&#41;&#58; task Classification ignores the project methodology — a Waterfall project defaults every task to Flow governance, an Agile project to Waterfall delivery (agile, api, backend, bug, frontend, hybrid, ux, web)

**Schedule** (245, showing 25)

- [#4635](https://gitlab.com/trueppm/trueppm/-/issues/4635) fix&#40;scheduler,wasm&#41;&#58; a data date or SNET before the project start pulls a free milestone's lagged successors earlier — every future&#45;start project's forecast shortens (bug, correctness, prerelease&#45;audit&#45;20261023, scheduler)
- [#4633](https://gitlab.com/trueppm/trueppm/-/issues/4633) test&#40;scheduler&#41;&#58; model ADR&#45;0132&#47;0136 progress in the independent CPM reference and compare both engines against it (scheduler, scheduler&#45;audit&#45;20261016, testing)
- [#4592](https://gitlab.com/trueppm/trueppm/-/issues/4592) fix&#40;api&#41;&#58; cross&#45;project dependency events reach only the predecessor project, and a task delete leaves the successor project's CPM stale (0&#46;4, api, backend, bug, correctness, prerelease&#45;audit&#45;20261019, scheduler)
- [#4551](https://gitlab.com/trueppm/trueppm/-/issues/4551) scheduler&#58; heads&#45;up in 0&#46;4 that 0&#46;5 splits engine&#46;py into a subpackage (scheduler)
- [#4541](https://gitlab.com/trueppm/trueppm/-/issues/4541) docs&#40;scheduler&#41;&#58; CONTRIBUTING says Python 3&#46;12&#43;, PUBLISHING says Alpha, ADR&#45;0190 says leveling is 'largely Enterprise' (documentation, scheduler, scheduler&#45;audit&#45;20261018)
- [#4535](https://gitlab.com/trueppm/trueppm/-/issues/4535) fix&#40;scheduler&#41;&#58; velocity sampler drops every zero&#45;point sprint before bootstrapping — teams with lean sprints are forecast as if they never had them (0&#46;4, bug, correctness, critical, monte&#45;carlo, scheduler, scheduler&#45;audit&#45;20261018)
- [#4534](https://gitlab.com/trueppm/trueppm/-/issues/4534) docs&#40;scheduler&#41;&#58; lay out the engine's current state, known limitations, and the 0&#46;5 &#47; later fix plan in the README and docs (documentation, scheduler)
- [#4525](https://gitlab.com/trueppm/trueppm/-/issues/4525) fix&#40;scheduler&#41;&#58; &#95;live&#95;milestone&#95;edge re&#45;derives a completed milestone's day edge from live predecessors — pinned milestone moves, FS&#45;only CPM non&#45;monotone &#40;regression of &#35;4433's fix&#41; (bug, correctness, scheduler, scheduler&#45;audit&#45;20261018)
- [#4524](https://gitlab.com/trueppm/trueppm/-/issues/4524) perf&#40;scheduler&#41;&#58; derive&#95;value&#40;&#41; replays a full forward&#43;backward CPM pass whenever any task has duration 0 — 140x slower, hits nearly every real project (0&#46;4, bug, critical, performance, scheduler, scheduler&#45;audit&#45;20261018)
- [#4523](https://gitlab.com/trueppm/trueppm/-/issues/4523) fix&#40;scheduler&#41;&#58; in&#45;progress SS&#47;SF lag is re&#45;anchored on early&#95;start &#40;remaining work&#41;, re&#45;adding the lag on every status update (0&#46;4, bug, correctness, critical, scheduler, scheduler&#45;audit&#45;20261018)
- [#4522](https://gitlab.com/trueppm/trueppm/-/issues/4522) fix&#40;scheduler&#41;&#58; sibling parsers leak bare exceptions — Dependency&#46;from&#95;dict&#40;None&#124;str&#124;&#123;&#125;&#41;, find&#95;cycle malformed children&#95;map &#40;&#35;4518 siblings&#41; (api&#45;stability, bug, scheduler)
- [#4521](https://gitlab.com/trueppm/trueppm/-/issues/4521) fix&#40;scheduler&#41;&#58; Dependency&#46;from&#95;dict accepts non&#45;string predecessor&#95;id&#47;successor&#95;id that Rust rejects&#59; Calendar&#47;Sprint numerics unaudited &#40;&#35;4130&#47;&#35;4512 sibling&#41; (api&#45;stability, bug, scheduler)
- [#4520](https://gitlab.com/trueppm/trueppm/-/issues/4520) chore&#40;scheduler&#41;&#58; sdist has no include list — a local python &#45;m build packs &#46;coverage and &#46;hypothesis (scheduler, tech&#45;debt)
- [#4519](https://gitlab.com/trueppm/trueppm/-/issues/4519) docs&#40;scheduler&#41;&#58; 04&#45;incremental&#45;scheduling notebook ships a changed&#95;task&#95;ids API preview nobody plans, and the docs table overstates it (documentation, scheduler)
- [#4518](https://gitlab.com/trueppm/trueppm/-/issues/4518) fix&#40;scheduler&#41;&#58; more refusals escape the SchedulerError hierarchy — derive&#95;value quantity, perturb overflow&#47;bool, None inputs, Calendar&#46;compose, string DateRange &#40;&#35;4132 siblings&#41; (api&#45;stability, bug, scheduler)
- [#4517](https://gitlab.com/trueppm/trueppm/-/issues/4517) fix&#40;scheduler&#41;&#58; direct&#45;object path accepts a Project whose own to&#95;json&#40;&#41; output from&#95;json&#40;&#41; refuses, and to&#95;json&#40;&#41; leaks bare exceptions &#40;&#35;4435 class&#41; (api&#45;stability, bug, scheduler)
- [#4516](https://gitlab.com/trueppm/trueppm/-/issues/4516) fix&#40;scheduler&#41;&#58; an unknown Task&#46;calendar&#95;id silently falls back to the project calendar in both engines (api&#45;stability, needs&#45;design, scheduler)
- [#4515](https://gitlab.com/trueppm/trueppm/-/issues/4515) fix&#40;scheduler&#41;&#58; perturb&#95;task&#95;duration on a completed task is a silent zero&#45;impact what&#45;if &#40;&#35;4432 sibling&#41; (api&#45;stability, bug, scheduler)
- [#4514](https://gitlab.com/trueppm/trueppm/-/issues/4514) feat&#40;scheduler&#41;&#58; MonteCarloResult freezes P50&#47;P80&#47;P95 as parallel fixed fields — decide the extensible shape before &#35;4135 and 1&#46;0 (api&#45;stability, monte&#45;carlo, scheduler)
- [#4513](https://gitlab.com/trueppm/trueppm/-/issues/4513) fix&#40;scheduler&#41;&#58; percent&#95;complete outside &#91;0, 100&#93; is accepted silently by both engines (api&#45;stability, scheduler)
- [#4512](https://gitlab.com/trueppm/trueppm/-/issues/4512) fix&#40;scheduler&#41;&#58; Task&#47;Dependency from&#95;dict coerce JSON strings to numbers and skip bool checks — Rust rejects the same document &#40;&#35;1829 item 4 sibling&#41; (api&#45;stability, scheduler)
- [#4510](https://gitlab.com/trueppm/trueppm/-/issues/4510) fix&#40;scheduler&#41;&#58; zero&#45;variance monte&#95;carlo&#40;&#41; finishes a day after schedule&#40;&#41; when an SF link from a pre&#45;start actual pulls a live successor before start&#95;date &#40;&#35;4430 sibling&#41; (bug, correctness, monte&#45;carlo, scheduler)
- [#4439](https://gitlab.com/trueppm/trueppm/-/issues/4439) test&#40;scheduler&#41;&#58; extend the independent CPM oracle to progress&#47;actuals, per&#45;task calendars and planned&#95;start — the input class behind &#35;4343&#47;&#35;4344&#47;&#35;4345 and five of this audit's findings (correctness, scheduler, scheduler&#45;audit&#45;20261016, testing)
- [#4434](https://gitlab.com/trueppm/trueppm/-/issues/4434) fix&#40;scheduler&#41;&#58; expand&#95;summary&#95;dependencies keeps the FIRST edge on a duplicated leaf pair — a binding summary link is dropped and the finish depends on dependency list order (0&#46;5&#45;hardening, bug, correctness, scheduler, scheduler&#45;audit&#45;20261016)
- [#4433](https://gitlab.com/trueppm/trueppm/-/issues/4433) fix&#40;scheduler,wasm&#41;&#58; a completed milestone with recorded actuals pushes FS successors a working day later than the same milestone live or completed without actuals &#40;&#35;4343 sibling&#41; (0&#46;5&#45;hardening, bug, correctness, monte&#45;carlo, scheduler, scheduler&#45;audit&#45;20261016)

**Mobile** (31, showing 25)

- [#4248](https://gitlab.com/trueppm/trueppm/-/issues/4248) Mobile&#58; BacklogDrawer layout not checked for FAB&#45;clearing &#40;found during &#35;4243&#41; (bug, frontend, mobile)
- [#4243](https://gitlab.com/trueppm/trueppm/-/issues/4243) Mobile board &#40;rail&#47;snap layout&#41;&#58; last card likely covered by the Add task FAB, same class as &#35;4238's Queue&#45;layout fix (bug, frontend, mobile, web)
- [#3505](https://gitlab.com/trueppm/trueppm/-/issues/3505) fix&#40;web&#41;&#58; the mobile TopBar header overflows by 2px on the widest health chip word &#40;On track&#41; at 375px (bug, frontend, mobile, shell, ux, web)
- [#3474](https://gitlab.com/trueppm/trueppm/-/issues/3474) fix&#40;web&#41;&#58; Program › Projects drops the project name at phone width — flex&#45;1 truncate without min&#45;w&#45;0 &#40;20 more sites&#41; (bug, frontend, mobile, ux, ux&#45;audit&#45;20260906, web)
- [#3367](https://gitlab.com/trueppm/trueppm/-/issues/3367) fix&#40;mobile,docs&#41;&#58; the mobile scaffold reads as a beta — reset the version, delete the un&#45;runnable Detox suite, and correct five docs pages that describe screens and sync that do not exist (bug, documentation, mobile, tech&#45;debt)
- [#2726](https://gitlab.com/trueppm/trueppm/-/issues/2726) adr&#40;api&#43;web&#43;sync&#41;&#58; are task row IDs client&#45;mintable? Offline authoring and the batch contract both depend on the answer (adr, api, architecture, needs&#45;design, offline, sync, web)
- [#2498](https://gitlab.com/trueppm/trueppm/-/issues/2498) fix&#40;api&#41;&#58; program sync delta pull drops edits — same per&#45;row&#45;vs&#45;watermark defect as &#35;2491, but across independent programs (api, backend, correctness, needs&#45;design, offline)
- [#2491](https://gitlab.com/trueppm/trueppm/-/issues/2491) fix&#40;api&#41;&#58; sync delta pull silently drops edits — per&#45;row server&#95;version compared against a project&#45;wide MAX watermark (api, backend, correctness, needs&#45;design, offline)
- [#2168](https://gitlab.com/trueppm/trueppm/-/issues/2168) a11y&#40;web&#41;&#58; touch&#45;target batch — 28px drawer section actions, ResourcesPage controls, heatmap week pager on mobile&#45;reachable daily surfaces (accessibility, frontend, mobile, ux&#45;audit&#45;20260718, web)
- [#2164](https://gitlab.com/trueppm/trueppm/-/issues/2164) fix&#40;web&#41;&#58; roster mobile add&#45;member sheet cannot be dismissed by touch&#59; desktop popover has no outside&#45;click dismiss (bug, frontend, mobile, ux, ux&#45;audit&#45;20260718, web)
- [#2160](https://gitlab.com/trueppm/trueppm/-/issues/2160) fix&#40;web&#41;&#58; canvas Gantt is not touch&#45;navigable on tablets — timeline cannot be panned, pinched, or vertically scrolled by touch (bug, frontend, mobile, ux, ux&#45;audit&#45;20260718, web)
- [#2091](https://gitlab.com/trueppm/trueppm/-/issues/2091) Recharter 0&#46;5&#47;0&#46;6&#58; native Android moves to 0&#46;6&#59; 0&#46;5 refocuses on staffing the plan — humans and agents (ai, docs, mobile, planning)
- [#2053](https://gitlab.com/trueppm/trueppm/-/issues/2053) fix&#40;web&#41;&#58; WebSocket staleness is invisible on phones&#59; board has no poll fallback while the socket is down (bug, frontend, mobile, ux, ux&#45;audit&#45;20260716, web)
- [#1947](https://gitlab.com/trueppm/trueppm/-/issues/1947) fix&#40;web&#41;&#58; board card readability improvements are desktop&#45;only — strand on mobile &#40;forced compact&#41; (board, bug, cards, mobile, ux, voc&#45;audit, web)
- [#1939](https://gitlab.com/trueppm/trueppm/-/issues/1939) fix&#40;web&#41;&#58; UserMenu avatar trigger is 32px — fails 44px touch on mobile &#40;rule 5&#41; (accessibility, frontend, mobile, ux, web)
- [#1803](https://gitlab.com/trueppm/trueppm/-/issues/1803) fix&#40;web&#41;&#58; desktop tables render verbatim on phones — SprintBacklogTable &#40;&#43; Risk register&#41; squish at 375px with no reflow (beta, bug, frontend, mobile, ux, web)
- [#1802](https://gitlab.com/trueppm/trueppm/-/issues/1802) fix&#40;web&#41;&#58; hover&#45;revealed row&#47;card affordances are invisible on touch — Programs pin &#43; Risk quick&#45;edit &#40;&#35;1770 follow&#45;up surfaces&#41; (beta, bug, frontend, mobile, ux, web)
- [#1801](https://gitlab.com/trueppm/trueppm/-/issues/1801) fix&#40;web&#41;&#58; mobile touch&#45;target compaction keyed to &#96;sm&#58;&#96; instead of &#96;md&#58;&#96; — controls shrink below 44px at 375px &#40;rule 228&#41; (beta, bug, frontend, mobile, ux, web)
- [#1800](https://gitlab.com/trueppm/trueppm/-/issues/1800) fix&#40;web&#41;&#58; mobile &#34;Log time&#34; bottom sheet clips its right edge — custom&#45;duration input and primary &#34;Log&#34; button are cut off (beta, bug, frontend, mobile, ux, web)
- [#1770](https://gitlab.com/trueppm/trueppm/-/issues/1770) fix&#40;web&#41;&#58; mobile touch pass — hover&#45;only card&#47;row overflow menus, missing My Work nav slot, desktop&#45;only quick&#45;log (bug, fable&#45;audit&#45;20260709, frontend, mobile)
- [#1708](https://gitlab.com/trueppm/trueppm/-/issues/1708) fix&#40;web&#41;&#58; mobile Grid toolbar overlaps the task list — fixed h&#45;9 clamps wrapping controls (frontend, mobile, ux, web)
- [#1591](https://gitlab.com/trueppm/trueppm/-/issues/1591) feat&#40;web&#41;&#58; let users pin a primary mobile BottomNav tab &#40;Schedule&#47;critical&#45;path for waterfall&#41; instead of the fixed methodology&#45;picked 4 (mobile, ux, voc&#45;audit, web)
- [#1044](https://gitlab.com/trueppm/trueppm/-/issues/1044) feat&#40;web&#41;&#58; PO grooming view — filter&#47;search bar &#43; mobile card layout (backlog, feat, mobile, ux, web)
- [#667](https://gitlab.com/trueppm/trueppm/-/issues/667) feat&#40;api&#43;mobile&#41;&#58; mobile sync delta upload — transactional batch atomicity &#40;partial upload &#43; retry semantics&#41; (0&#46;4, api, community, durable&#45;execution, mobile, sync)
- [#606](https://gitlab.com/trueppm/trueppm/-/issues/606) feat&#40;web&#41;&#58; board offline — cached read &#43; queued card&#45;status writes (board, feat, mobile, offline, voc&#45;audit, web)

**Platform** (938, showing 25)

- [#4673](https://gitlab.com/trueppm/trueppm/-/issues/4673) fix&#40;api&#41;&#58; SignalCeilingProposalWithdrawView has no role floor — a proposer demoted to Viewer can still withdraw (api, backend, rbac, security)
- [#4668](https://gitlab.com/trueppm/trueppm/-/issues/4668) docs&#58; upgrade and install pages pin 0&#46;4&#46;0&#45;beta&#46;4 in copy&#45;paste examples, upgrade from main's tip instead of the release tag, and miscount the destructive migrations (devops, docs, documentation)
- [#4651](https://gitlab.com/trueppm/trueppm/-/issues/4651) security&#40;api&#41;&#58; SSO verified&#45;email auto&#45;link still binds onto in&#45;app workspace Owner&#47;Admin accounts — take up &#35;3554's deferred block&#45;for&#45;admins option (api, auth, backend, security)
- [#4649](https://gitlab.com/trueppm/trueppm/-/issues/4649) fix&#40;api,sync&#41;&#58; sync upload turns four TaskSerializer refusals into HTTP 500 — REST maps the same exceptions to 400 (api, backend, bug, correctness, sync)
- [#4648](https://gitlab.com/trueppm/trueppm/-/issues/4648) security&#40;compose&#41;&#58; the README's five&#45;minute &#96;docker compose up &#45;d&#96; publishes an AllowAny, DEBUG, public&#45;SECRET&#95;KEY API on every host interface (api, critical, devops, docs, security)
- [#4637](https://gitlab.com/trueppm/trueppm/-/issues/4637) fix&#40;mcp,api&#41;&#58; list&#95;tasks advertises assignee&#47;updated&#95;after&#47;since filters the server never applies, and its docstring examples match nothing — agents get silently wrong task lists (api, api&#45;stability, bug, mcp, prerelease&#45;audit&#45;20261023)
- [#4636](https://gitlab.com/trueppm/trueppm/-/issues/4636) security&#40;mcp&#41;&#58; the documented Docker HTTP recipe publishes the token owner's read authority on every host interface, and binding 0&#46;0&#46;0&#46;0 disables the MCP SDK's DNS&#45;rebinding protection (api, docs, mcp, prerelease&#45;audit&#45;20261023, security)
- [#4626](https://gitlab.com/trueppm/trueppm/-/issues/4626) fix&#40;api&#41;&#58; POST &#47;tasks&#47;bulk&#47; returns 500 when a cross&#45;project edge closes a program&#45;wide cycle (api, backend, bug)
- [#4602](https://gitlab.com/trueppm/trueppm/-/issues/4602) docs&#40;upgrade&#41;&#58; Upgrading to 0&#46;4 omits projects&#46;0128's write&#45;blocking index builds on projects&#95;dependency &#40;&#43;7 tables&#41; and two transient&#45;500 windows (0&#46;5, devops, documentation, prerelease&#45;audit&#45;20261019)
- [#4597](https://gitlab.com/trueppm/trueppm/-/issues/4597) fix&#40;api&#41;&#58; api&#95;token&#95;minted &#47; api&#95;token&#95;revoked broadcast the token name and secret prefix to every Member&#43; socket (0&#46;5, api, backend, prerelease&#45;audit&#45;20261019, security)
- [#4595](https://gitlab.com/trueppm/trueppm/-/issues/4595) fix&#40;api&#41;&#58; BoardSavedViewDetailView PATCH&#47;DELETE has no role floor — a creator demoted to Viewer keeps write (0&#46;5, api, backend, prerelease&#45;audit&#45;20261019, rbac, security)
- [#4594](https://gitlab.com/trueppm/trueppm/-/issues/4594) ci&#40;api&#41;&#58; nothing enforces stability&#46;md's Breaking&#45;change rule against the released schema — check&#45;schema&#45;regression diffs only path&#47;component names against main (0&#46;4, api, api&#45;stability, ci, prerelease&#45;audit&#45;20261019, tooling)
- [#4593](https://gitlab.com/trueppm/trueppm/-/issues/4593) contract&#40;api&#41;&#58; all 143 OpenAPI enums are closed, but stability&#46;md calls new enum values additive and RoleEnum is closed over ADR&#45;0072's Enterprise bands (0&#46;4, api, api&#45;stability, documentation, prerelease&#45;audit&#45;20261019)
- [#4591](https://gitlab.com/trueppm/trueppm/-/issues/4591) fix&#40;api&#41;&#58; retro save hard&#45;deletes and re&#45;creates every action item — no sync tombstones, and promotion links are lost (0&#46;4, api, backend, bug, correctness, prerelease&#45;audit&#45;20261019, sync)
- [#4590](https://gitlab.com/trueppm/trueppm/-/issues/4590) docs&#40;api&#41;&#58; POST &#47;auth&#47;token&#47; declares only 200&#47;400&#47;429 — the 401 &#40;bad credentials&#41; and 403 &#40;SSO&#45;enforced&#41; it returns are missing (0&#46;4, api, api&#45;stability, documentation, prerelease&#45;audit&#45;20261019)
- [#4587](https://gitlab.com/trueppm/trueppm/-/issues/4587) fix&#40;api&#41;&#58; notification redaction and &#47;auth&#47;me's admin hint still count trashed&#45;project memberships &#40;&#35;4577 stragglers&#41; (0&#46;4, api, backend, bug, prerelease&#45;audit&#45;20261019, security)
- [#4578](https://gitlab.com/trueppm/trueppm/-/issues/4578) security&#40;api&#41;&#58; mention&#45;group member payloads leak email across the program&#47;project boundary (api, backend, security)
- [#4577](https://gitlab.com/trueppm/trueppm/-/issues/4577) fix&#40;api&#41;&#58; a trashed &#40;soft&#45;deleted, not archived&#41; project stays writable until the async cascade completes (api, backend, bug, correctness, security)
- [#4576](https://gitlab.com/trueppm/trueppm/-/issues/4576) fix&#40;api&#41;&#58; revoke&#95;api&#95;tokens &#45;&#45;user doesn't contain the account despite being the documented off&#45;boarding lever (api, backend, security)
- [#4575](https://gitlab.com/trueppm/trueppm/-/issues/4575) security&#40;api&#41;&#58; program transfer&#45;sponsorship's new&#95;lead&#95;user&#95;id is an unvalidated email&#45;harvest oracle (api, backend, bug, security)
- [#4494](https://gitlab.com/trueppm/trueppm/-/issues/4494) fix&#40;web&#41;&#58; remove the Enterprise&#45;badged &#34;Password sign&#45;in&#34; row from the community SSO provider panel &#40;2026&#45;06&#45;30 render&#45;nothing decision&#41; (0&#46;4, auth, enterprise&#45;boundary, frontend, prerelease&#45;audit&#45;20261017, web)
- [#4477](https://gitlab.com/trueppm/trueppm/-/issues/4477) fix&#40;web&#41;&#58; the personal Default&#45;landing preference renders a disabled, EE&#45;badged Portfolio radio in the community edition &#40;rule 231&#40;c&#41;&#41; (0&#46;4, bug, enterprise&#45;boundary, frontend, prerelease&#45;audit&#45;20261017, ux, web)
- [#4466](https://gitlab.com/trueppm/trueppm/-/issues/4466) fix&#40;api&#41;&#58; sync upload create admits the Scheduler band that REST create refuses — IsProjectPlanAuthor &#40;&#35;3034&#41; is missing on the sync path (api, backend, prerelease&#45;audit&#45;20261017, prerelease&#45;audit&#45;20261023, rbac, sync)
- [#4463](https://gitlab.com/trueppm/trueppm/-/issues/4463) fix&#40;api&#41;&#58; sync upload delete skips the structural&#45;parent resync REST destroy performs — accidental container keeps its rolled&#45;up duration &#40;&#35;2950&#47;&#35;4371 class&#41; (0&#46;4, api, backend, bug, correctness, prerelease&#45;audit&#45;20261017, sync)
- [#4462](https://gitlab.com/trueppm/trueppm/-/issues/4462) fix&#40;api&#41;&#58; live WebSockets are not evicted on password reset or PAT revocation &#40;&#35;2850 class, new termination path&#41; (0&#46;4, api, backend, prerelease&#45;audit&#45;20261017, security, websocket)

**Docs** (111, showing 25)

- [#4328](https://gitlab.com/trueppm/trueppm/-/issues/4328) docs&#58; remove unanchored 'ships in the next release' prose for &#35;4310 once it ships (docs)
- [#4301](https://gitlab.com/trueppm/trueppm/-/issues/4301) fix&#40;mcp&#41;&#58; get&#95;schedule&#95;summary's registered tool docstring promises SPI, which the tool never fetches or returns (ai, bug, mcp, prerelease&#45;audit&#45;20261005, voc&#45;audit)
- [#4287](https://gitlab.com/trueppm/trueppm/-/issues/4287) docs&#40;changelog&#41;&#58; before 0&#46;4 assembly, correct the 4257 fragment &#40;no UI renders baseline&#95;series&#41; and flag 4242&#47;4250 as Behavioral value changes (api&#45;stability, docs, documentation, prerelease&#45;audit&#45;20261005, voc&#45;audit)
- [#4106](https://gitlab.com/trueppm/trueppm/-/issues/4106) docs&#58; two pages say the latest release is v0&#46;4&#46;0&#45;beta&#46;1 &#40;beta&#46;4 has shipped&#41; — the version gate cannot see prerelease&#45;level staleness (docs, documentation, prerelease&#45;audit&#45;20260925, tooling)
- [#4075](https://gitlab.com/trueppm/trueppm/-/issues/4075) docs&#58; record what a docs&#45;writer or pre&#45;release docs pass verifies and what it does not (docs, quality)
- [#4074](https://gitlab.com/trueppm/trueppm/-/issues/4074) docs&#40;ci&#41;&#58; cover architecture&#47; and index&#46;mdx in the declaration ratchet, or record why they stay out (docs, quality)
- [#4073](https://gitlab.com/trueppm/trueppm/-/issues/4073) docs&#58; operator&#45;command audit — every copy&#45;paste install&#47;upgrade&#47;values block runs as written (docs, quality)
- [#4072](https://gitlab.com/trueppm/trueppm/-/issues/4072) docs&#58; feature&#45;existence audit — every &#34;you can …&#34; claim resolves to a route or component on main (docs, quality)
- [#4071](https://gitlab.com/trueppm/trueppm/-/issues/4071) docs&#58; edition&#45;claim audit — check every OSS vs Enterprise statement against what main ships (docs, quality)
- [#4058](https://gitlab.com/trueppm/trueppm/-/issues/4058) docs&#58; full claims audit before 0&#46;4 GA — prior sweeps and the pre&#45;release docs audit missed stale future tense and wrong edition claims because no pass checks claims against code (docs, quality)
- [#4057](https://gitlab.com/trueppm/trueppm/-/issues/4057) docs&#58; open&#45;core lists put &#34;Jira &#47; GitLab &#47; ServiceNow connectors&#34; in Enterprise with no qualifier — OSS ships Jira import, a personal Jira source, GitLab&#47;GitHub links and Git&#45;event automation (docs, enterprise&#45;boundary)
- [#4029](https://gitlab.com/trueppm/trueppm/-/issues/4029) docs&#40;deployment&#41;&#58; Helm production walkthrough note doesn't reflect that CI never drills it end&#45;to&#45;end (docs, helm)
- [#4025](https://gitlab.com/trueppm/trueppm/-/issues/4025) docs&#40;install&#41;&#58; Helm walkthrough and single&#45;server &#46;env steps fail when followed literally (bug, docs, helm)
- [#3996](https://gitlab.com/trueppm/trueppm/-/issues/3996) docs&#58; README still says 0&#46;4 is amd64&#45;only — multi&#45;arch landed in 0&#46;4, and README is outside the version gate's scan root (ci, docs, documentation)
- [#3971](https://gitlab.com/trueppm/trueppm/-/issues/3971) fix&#40;web&#41;&#58; SSO egress&#45;blocked card doesn't say it needs a Helm redeploy or what else the allowlist affects (auth, frontend, ux, voc&#45;audit)
- [#3970](https://gitlab.com/trueppm/trueppm/-/issues/3970) fix&#40;web&#41;&#58; demo login copy implies boards&#47;backlog&#47;sprints are explorable when only the Schedule is interactive (frontend, ux, voc&#45;audit)
- [#3969](https://gitlab.com/trueppm/trueppm/-/issues/3969) fix&#40;web,helm&#41;&#58; Cloudflare Access email&#45;capture on the public demo has no visitor disclosure (frontend, helm, security, voc&#45;audit)
- [#3968](https://gitlab.com/trueppm/trueppm/-/issues/3968) fix&#40;web&#41;&#58; demo doesn't disclose it's the OSS&#47;community edition — no link to what's in Enterprise (docs, frontend, ux, voc&#45;audit)
- [#3967](https://gitlab.com/trueppm/trueppm/-/issues/3967) feat&#40;web&#41;&#58; read&#45;only demo gives Product Owner &#47; Delivery Lead zero interactive surface (frontend, ux, voc&#45;audit)
- [#3946](https://gitlab.com/trueppm/trueppm/-/issues/3946) docs&#40;sso&#41;&#58; single&#45;sign&#45;on&#46;md has no Kubernetes&#47;Helm setup path — operators get a wrong redirect URI (auth, docs, helm)
- [#3945](https://gitlab.com/trueppm/trueppm/-/issues/3945) fix&#40;helm&#41;&#58; CSRF&#95;TRUSTED&#95;ORIGINS is absent from the chart — split&#45;origin SSO 403s on token refresh (auth, docs, helm)
- [#3940](https://gitlab.com/trueppm/trueppm/-/issues/3940) docs&#58; three stale facts on the install path — try&#45;it's hosted&#45;demo callout, upgrade&#46;md's APP&#95;VERSION&#61;0&#46;2&#46;0, deployment&#46;md's &#34;the 0&#46;4 tag&#34; (docs, documentation, install&#45;audit&#45;20260920)
- [#3939](https://gitlab.com/trueppm/trueppm/-/issues/3939) docs&#40;observability&#41;&#58; the page is future&#45;tense throughout for shipped 0&#46;4 features — the gate is structurally blind to it (bug, docs, documentation, install&#45;audit&#45;20260920)
- [#3937](https://gitlab.com/trueppm/trueppm/-/issues/3937) docs&#40;compose&#41;&#58; no working backup path for the production compose stack — backup&#45;restore&#46;md's command targets the dev stack (bug, docs, documentation, install&#45;audit&#45;20260920)
- [#3930](https://gitlab.com/trueppm/trueppm/-/issues/3930) docs&#40;helm&#41;&#58; networking&#46;md's outbound firewall matrix names ghcr&#46;io as the image registry — the chart default is registry&#46;gitlab&#46;com (bug, docs, helm, install&#45;audit&#45;20260920)

**Other** (529, showing 25)

- [#4676](https://gitlab.com/trueppm/trueppm/-/issues/4676) docs&#40;release skill&#41;&#58; a stable release's summary covers everything since the last stable release, major changes only
- [#4644](https://gitlab.com/trueppm/trueppm/-/issues/4644) ci&#40;security&#41;&#58; add OpenSSF Scorecard reporting to the CI pipeline &#40;warn&#45;only&#41; (ci, security, supply&#45;chain)
- [#4643](https://gitlab.com/trueppm/trueppm/-/issues/4643) security&#40;ci&#41;&#58; upgrade pip &#62;&#61; 26&#46;2&#46;2 in CI jobs on python&#58;3&#46;11&#45;slim, publish jobs first &#40;emSign CA incident&#41; (ci, dependencies, security)
- [#4642](https://gitlab.com/trueppm/trueppm/-/issues/4642) security&#40;deps&#41;&#58; ship pip &#62;&#61; 26&#46;2&#46;2 in the api and mcp images &#40;emSign CA incident&#41; (dependencies, security)
- [#4498](https://gitlab.com/trueppm/trueppm/-/issues/4498) IsProgramNotClosed&#46;has&#95;object&#95;permission fails open on an unresolvable program &#40;sibling of &#35;3587&#41;
- [#4490](https://gitlab.com/trueppm/trueppm/-/issues/4490) chore&#40;deps&#41;&#58; http&#45;cache&#45;semantics 4&#46;3&#46;0 now patches GHSA&#45;ch52&#45;4w7c&#45;c8xp&#59; the website suppression's no&#45;fix premise is stale (0&#46;4, dependencies, prerelease&#45;audit&#45;20261017, security, website)
- [#4427](https://gitlab.com/trueppm/trueppm/-/issues/4427) ci&#40;helm&#41;&#58; demo&#45;upgrade &#35;4378 window sampler shares the served&#45;asset probe's loop, misses the 2&#47;2 overlap (ci)
- [#4410](https://gitlab.com/trueppm/trueppm/-/issues/4410) ci&#40;helm&#41;&#58; the mid&#45;rollout asset probe fails on inherent forward&#45;skew 404s — flipping ROLLOUT&#95;ASSET&#95;PROBE&#95;STRICT &#40;&#35;4347&#41; would red main on every run (ci, helm, testing)
- [#4377](https://gitlab.com/trueppm/trueppm/-/issues/4377) chore&#40;license&#41;&#58; certifi &#40;MPL&#45;2&#46;0&#41; ships in the trueppm&#45;api and trueppm&#45;mcp runtime closures and container images, with no NOTICES entry (chore, ci, dependencies, prerelease&#45;audit&#45;20261010)
- [#4347](https://gitlab.com/trueppm/trueppm/-/issues/4347) Remove the &#35;4346 drill workarounds &#40;beta&#46;7 skip, pre&#45;upgrade missing&#45;asset probe opt&#45;out&#41; before 0&#46;4&#46;0&#45;rc&#46;1 (ci)
- [#4337](https://gitlab.com/trueppm/trueppm/-/issues/4337) fix&#40;mcp&#41;&#58; packages&#47;mcp&#47;Dockerfile has no OS&#45;package patch mechanism &#40;same bug class as &#35;4335&#41;
- [#4335](https://gitlab.com/trueppm/trueppm/-/issues/4335) fix&#40;web&#41;&#58; Alpine web image has no OS&#45;package patch mechanism — CVE&#45;2026&#45;4775 &#40;tiff&#41; blocks publish
- [#4282](https://gitlab.com/trueppm/trueppm/-/issues/4282) Align completeness&#45;check with the global fix&#45;diff rule and run it inside &#47;batch before push
- [#4266](https://gitlab.com/trueppm/trueppm/-/issues/4266) test&#40;api&#41;&#58; extend mutation testing to one high&#45;risk API module &#40;capacity&#47;utilization or RBAC&#41; (quality, testing)
- [#4256](https://gitlab.com/trueppm/trueppm/-/issues/4256) SessionExpiredBanner title is misleading for non&#45;TTL session&#45;end causes (frontend, ux&#45;copy)
- [#4255](https://gitlab.com/trueppm/trueppm/-/issues/4255) security&#58; devalue 5&#46;9&#46;2 transitive dep of astro has 7 advisories &#40;4 HIGH&#41; (dependencies, security)
- [#4236](https://gitlab.com/trueppm/trueppm/-/issues/4236) security&#58;osv&#58; oauthlib 3&#46;3&#46;1 has two MEDIUM findings, fix needs a major bump to 4&#46;0&#46;0 (bug, dependencies, security)
- [#4233](https://gitlab.com/trueppm/trueppm/-/issues/4233) README&#58; add try&#46;trueppm&#46;com demo link and refresh stale content
- [#4225](https://gitlab.com/trueppm/trueppm/-/issues/4225) scheduler&#58; open question — does a floored intermediate milestone break FS&#45;lag composition through it? (bug)
- [#4219](https://gitlab.com/trueppm/trueppm/-/issues/4219) RateLimitDisabledBanner polls &#47;health&#47;system&#47; for any Project Admin — mismatched with IsWorkspaceOperator gate &#40;403 spam&#41; (bug, frontend, rbac)
- [#4208](https://gitlab.com/trueppm/trueppm/-/issues/4208) Monte Carlo n&#95;simulations silently accepts floats and booleans instead of rejecting them (bug)
- [#4204](https://gitlab.com/trueppm/trueppm/-/issues/4204) fix&#40;scheduler,api&#41;&#58; Monte Carlo percentile deltas diff shown days, not working time &#40;&#35;4203 follow&#45;up&#41; (bug)
- [#4203](https://gitlab.com/trueppm/trueppm/-/issues/4203) fix&#40;api,scheduler&#41;&#58; Monte Carlo deltas and per&#45;task schedule&#95;variance&#95;days still diff shown days &#40;&#35;4197 follow&#45;up&#41;
- [#4192](https://gitlab.com/trueppm/trueppm/-/issues/4192) fix&#40;api&#41;&#58; invite email says &#34;as a Admin&#34; — hard&#45;coded article before the role label (bug, notifications)
- [#4191](https://gitlab.com/trueppm/trueppm/-/issues/4191) fix&#40;api&#41;&#58; new invite and notification emails arrive ≥5 minutes late &#40;orphan window&#41; and the docs never say so (bug, notifications, ux)

</details>
<!-- roadmap-issues:end 0.4 -->

## Underway

From 0.3 onward each release **lands one primary persona** — it ships the feature that turns that persona from interested into advocate — while the hybrid agile/waterfall bridge deepens underneath. The sequence expands by org scope: an agile team first, then the field PM, the people who staff the work, the product owner, and finally the program that ties projects together. Everything here is OSS; portfolio governance stays in the enterprise edition (below) and is intentionally absent until after 1.0. Only 0.5 carries a date; the persona ordering past 0.6 is a sequence we intend, not a schedule we have committed to.

### 0.5 — plan & people (target: Jan 18 – Feb 1, 2027)

**For the resource manager — and anyone who has to staff a plan, whether the workers are people, or people and AI agents.** The tool warns you'd put someone at 130% *before* you save the assignment, not six weeks later from a burned-out engineer — and the same allocation model takes its first step toward treating an AI agent as a schedulable resource, because for software teams "who does the work" now spans both. Resource allocation and the hybrid human/AI first cut share one engine seam (a worker profile on the resource), so they land together as one story rather than two features. The installable PWA below is TruePPM's mobile story — through 1.0, not only for this release (see [the note under 0.6](#06--open--portable-no-date--next-after-05)) — so the milestone concentrates on the staffing charter instead of opening a greenfield native platform alongside it.

0.5 was re-triaged against this charter (#2558). The one-time Jira migration, two-factor authentication, the AI query layer, the agile-team refinement backlog, and the deeper half of the hybrid engine work moved to 0.6; part of the release is deliberately left unallocated, for 0.4 reports that arrive after the beta period closes. 0.5 was re-dated on 2026-09-26. Its original Nov 11 – 25 window counted from the first beta tag, as if 0.5 development started the day 0.4 went to beta. In practice the weeks after an advertised first beta go to the people running it. The window now counts from the [close of the 0.4 beta period](#the-04-beta-period): about ten to twelve weeks of work, plus the year-end holidays. The beta period closed on Oct 31, 2026, 16 days after its Oct 15 target, so on 2026-10-31 the window moved by two weeks, from Jan 4 – 18 to Jan 18 – Feb 1, 2027. What remains in scope is the staffing charter, the PWA, and MCP plan mode — and, added 2026-09-05 as a third headliner, the **project status update** (#3425): the report every PM writes on Monday, assembled from numbers the engine already computes. A PM asked to pilot a schedule in the 0.4 beta cannot report on it today, and no other item in the milestone closes that gap.

A second pass on 2026-09-26 read the same scope through the questions the platform exists to answer — *what work is to be done, what has been completed, and what is my schedule and financial risk* — because those three are what any team built on top of TruePPM asks of it, whatever its vocabulary for the work. The staffing charter, the status update, plan mode, and the PWA already serve them. The pass changed four items at the margin and added one: the worker profile is now a **non-human resource profile** with agents as its first instance; the i18n decision took **record-type vocabulary** into scope (both since deferred to after 1.0); onboarding starts from **project templates**; and the **cost model** (#754) moves up from 0.8, because the release answered schedule risk in full and financial risk not at all — nothing between the actuals feed and 0.8's EV-lite put a rate on a resource or a budget on a project. The builder-facing pieces that would follow from that lens — attached record types, a per-workspace manifest, tenancy — are deliberately *not* in this release; they are earned by a real team's use, not designed ahead of it.

- **Installable PWA** *(moved from 0.4)* (#1393) — a full installable progressive web app with an offline-capable shell: [add to home screen on iOS or Android](/getting-started/install-on-your-phone/), time-entry and board reads work without a signal, and a reconnect banner syncs queued writes when connectivity returns. This is the mobile story through 1.0 — a native app is now conditional on what real users report (#3834) — and the 0.4 beta uses the hosted read-only demo as its evaluation story instead
- **Push-notification foundation** (#2132) — service-worker push with a per-user opt-in lands alongside the PWA shell. Its first payload is agent **refusal alerts** — the oversight panel's signal, carried to the phone — and the same plumbing becomes the *approval remote* when the 0.7 change-request queue lands: approve or decline an agent's proposed change from your pocket, projected impact attached
- **First-run onboarding** *(moved from 0.4)* (#725) — a guided setup rail that walks a fresh install from empty dashboard to a running project with real tasks and a schedule: project creation, first task, team invite, and a live-preview mini-board. The rail starts from a **project template** (#4816 previews the schedule statelessly, with a first P80, before anything is created) — a named task list with dependencies and three-point durations, scheduled on the working calendar you choose — so the first schedule appears in the first session rather than a blank Gantt; a template is also the unit a team hands to the next team doing the same kind of work. The full GA-polish pass happens at 0.9; this is the on-ramp that lets a self-hoster be productive in the first session

- **The redesigned shell becomes the default** *(added 2026-10-31)* (#4758) — the first pass of the new navigation shell (a rail of at most five items, a status slot, per-context tabs) was built behind the `shell_v2` flag ([ADR-1298](/architecture/decisions/)), followed by the full-page **Work** list (#4756). 0.5 makes it the default (ADR-1774) and keeps the previous layout one release longer behind an account-menu switch; 0.6 removes it. The design review gates now check against WCAG 2.2 and a cap on navigation items (#4764). The rest of this item:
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
- **Project status update** *(headliner, added 2026-09-05)* (#3425) — a PM-chosen RAG, a written narrative, and a snapshot of the computed facts captured at post time: milestones with baseline variance, CPM finish vs baseline, P50 / P80, top risks, completed and slipped counts, open decisions. An immutable record with a server-frozen snapshot (#4803), a composer and history on the project Overview (#4804), every project's latest update on the program Overview (#1596), a one-page PDF and a read-only share render over the 0.4 share-link token (#4805, #1200, #147). The narrative is human-written in this release; the generated draft (#370) stays at 0.8 and drafts from the same snapshot. Single-project status is OSS; report builders, scheduled delivery, and cross-program packs are the Enterprise half, per ADR-1048
- **Timesheet depth** (#100) — the governance half of the actuals story, on top of the capture and weekly-grid surface that ships at 0.4: manager approval through a reporting line (#4811, #4812), non-project time categories (PTO, admin, training), and the earned-value actuals feed, with actuals captured alongside the allocation they belong to. Copy-last-week prefill (#1950) and a narrow-viewport weekly grid (#1949) round it out
- **Cost model — the financial half of risk** *(moved up from 0.8, added 2026-09-26)* (#754; engine #4809, web #4810) — a budget on the project, a current rate on the resource (one rate, no history — date-effective rate cards are an enterprise-edition feature), and actual cost as time entries × rate. The engine then emits a **P80 cost beside the P80 date**: the Monte Carlo prices each sampled duration at the rate of the resource doing it, in the Python engine (the Rust/WASM engine has no Monte Carlo). This is what turns "you will be three weeks late" into "three weeks late and this much over" — the sentence the status update above reports, the dollar delta plan mode below carries beside its date delta, and the input the program rollup's `cost_variance` and `budget_utilization` KPIs have been declaring without a source. Labor cost leads, and recording non-labor spend (rentals, cloud, licenses, agent token bills) as fixed or expense costs follows in this release (#4905); the broader non-labor cost model stays with #2557 at 1.0, and the full PV/EV/AC surface stays at 0.8 as EV-lite. The cost summary also gains CPI, EAC, ETC, VAC and TCPI with unambiguous labels (#4852), every cost figure carries its derivation and provenance (#4848), a resource manager can set rates through a narrow rate-editor grant (#4849), the weekly digest gets a cost line governed by an explicit visibility rule (#4850), and two decisions are settled first: the earned-value basis (#4853) and who may see the program cost rollup (#4851)
- **Baseline change control** (#101, #4813) — structured rebaseline reasons and a change-control trail over the in-app baseline capture and comparison that ships at 0.4, so a rebaseline records *why* and not just *when*: a required reason, an impact preview, and an immutable change-control trail
- **i18n decision** (#728, moved up from 0.9) — decided: translation is deferred until after 1.0 ([ADR-1655](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1655-defer-i18n-l10n-to-post-1-0.md)), and no framework or translated catalogs are planned before then. Renamable **record-type nouns** (a workspace calling a project a *job* or a task an *operation*) are deferred with it, so the two can share one mechanism. Vocabulary that already ships, such as the renamable iteration label, is unaffected. Until then, contributors follow the ADR's constraints so that adding translation later stays cheap
- **Decision & forecast memory** (#1059) — rebaseline reasons, scope-change decisions, and retro actions become a structured, queryable store, so the team — and any agent reasoning over the plan later — has the *why* behind every change, not just the what (cross-program calibration of that history stays enterprise)
- **MCP plan mode — the agent dry run** *(headliner, pulled forward from 0.6)* (#1813) — the safest slice of the agent write path, shipped a release early because it commits nothing: an agent submits a **proposed** change over MCP with `dry_run` and the engine answers with the verdict, the constraints that fired, and the projected schedule impact — new critical path, date deltas, and, with the cost model above, the cost delta — or a feasibility refusal with its derivation. The same call answers the question every team asks before it says yes to new work — *if we take this on, what happens to everything we have already promised?* — which is why it is the one item in this release that serves the agent story and the human one with a single surface. The *refuse* verb reaches the write side with zero mutation risk, gated by the **same rulebook as human writes** (sprint sovereignty, phase locks, graph validation) — no agent side door. Builds on the 0.5 agent service accounts (#1811), **agent-as-audited-actor** identity scoping (#1063 — extends the 0.4 audit foundation with a capability-scoped actor identity ahead of the write path), and the audit foundation already in `main`; the committing write surface, engine-as-referee enforcement, and standing subscriptions complete the path at 0.6
- **Scheduler engine hardening and credibility gates** (epic #4749, #3988) — the scheduler engine module has been decomposed into an `engine/` subpackage, landed on `main` and shipping with this release (#4550), and CPM and Monte Carlo output will be checked against an independent mathematical oracle (hand-computed networks, textbook CPM examples, analytically derived percentiles) that is extended to milestone late dates and floats (#4275; on networks with progress inputs, #5221) and whose refusal list is closed (#4684), because the cross-engine check (`wasm:test` plus the Python-side `scheduler:snapshot-regression`) proves the two engines agree with each other, not that either is correct. Around it: a cross-version result-stability corpus (#4686), a per-release conformance and benchmark report (#4685), benchmarks at 100 to 5,000 tasks (#4230), a mutation score on the engine core with its own 0.90 floor (set from two complete nightly runs scoring 91.0%), starting with the calendar arithmetic and dependency graph while the CPM passes and Monte Carlo stay unmutated (#2468, #4687), a post-recompute invariant self-check with counters (#4689), an audit that the API never reimplements engine math (#4688), the decision to retire the Rust/WASM engine, planned for removal after the 0.5 tag (#4743), and a forecast-versus-actual capture contract so P50/P80/P95 can be calibrated against outcomes (#4747). The defect fixes the oracle surfaced (for example #4740 #4702 #4539, and the what-if boundary reversals #4819 #4820) ship with it. No new scheduling features. Raising the supported task envelope toward 50,000 (#3825 #3824) and the scale ceiling work behind the published envelope (#3827) belong to the same credibility story
- **Scheduler library contract** *(added 2026-12)* — what a program that embeds `trueppm-scheduler` can rely on. The library will refuse an unknown field on every object of a project document; today one is rejected on a task and silently dropped elsewhere (#5029). `derive_value` will report a result that is missing tasks as a library error rather than a bare `KeyError`, and will refuse a result whose project id, task ids or task inputs differ from the project; the docs will list the changes it cannot detect (#5025). Errors from reading a project document will name the field and task at fault (#5028)
- **Evaluation story and calibration** — five recorded sessions with real PMs before the freeze, because the persona-calibration ledger has no real-user entries yet (#4509); a canonical demo story of import, CPM, risk, an MCP question, and an executive report (#4263); and demo fixes so the seeded Program Overview and landing screen show the product rather than an empty state (#4505 #4506)
- **The docs site in the product brand** *(added 2026-11)* (#5144) — this documentation site will move from near-stock Starlight styling to the look of trueppm.com: navy and sage color tokens in light and dark, the product typefaces served from the docs origin, a distinct treatment for version-status callouts, and a reworked landing hero. The change is styling; the sidebar and page structure will stay as they are
- **Operational and security hardening sweep** (label `0.5-hardening`) — Monte Carlo moved off the request thread into Celery (#2273), a PgBouncer pooling path (#2275), separate heavy and light Celery queues (#2276), WebSocket origin validation and frame caps (#1729), mandatory email verification (#1732), and the Viewer-tier exposure fixes (#1726 #1727). Individually small, collectively the difference between a beta and something a team can run in anger
- **Deep CPM-aware bridge** (#372) — live finish-date forecast and incremental CPM recompute, reconciling sprint capacity with the schedule
- **Durable execution (ADR-0080)** — default workflow backend, workflow versioning, transactional mobile sync upload
- **Fully cloud native — basic HA in the OSS core** (#3408) — operator-managed in-cluster HA PostgreSQL with automatic failover and WAL archiving (#3403), replicated Valkey with Sentinel and a CI failover drill (#3404), one application Secret contract with an ExternalSecret template and rollout-on-rotation (#3405), and zero-downtime rotation of every application key (#3406). Multi-arch images moved up to 0.4 (#3407). External managed datastores stay fully supported; cross-region and DR remain Enterprise
- **System Health operator UI** (#691) — the dead-letter requeue/drop write actions shipped in 0.4; 0.5 adds idempotent requeue (a repeated requeue returns the workflow already started, and the record stays `dead` until the workflow marks it `retried`) and the workflow read endpoints; rich outbox metrics and subscriber breakdown follow at 1.0

<!-- roadmap-issues:begin 0.5 -->
<details>
<summary>Committed for 0.5 (755 issues, open and closed)</summary>

Only work committed to 0.5 is listed here, not the rest of the milestone. Every group lists its newest issues first. [See the whole milestone on GitLab](https://gitlab.com/trueppm/trueppm/-/milestones/5).

**Agile** (32, showing 25)

- [#5650](https://gitlab.com/trueppm/trueppm/-/issues/5650) fix&#40;web&#41;&#58; first&#45;run setup with the agile template ends on &#34;No stories yet&#34; and loses the previewed forecast (agile, bug, frontend, ux, web)
- [#5567](https://gitlab.com/trueppm/trueppm/-/issues/5567) feat&#40;api&#41;&#58; tell the requester when a mid&#45;sprint scope addition is accepted or rejected (agile, api, feature, flow&#45;audit&#45;20261226, notifications, sprints, voc&#45;audit)
- [#5566](https://gitlab.com/trueppm/trueppm/-/issues/5566) docs&#40;website&#41;&#58; the limits page states the scheduling gaps and has no agile section (agile, board, docs, flow&#45;audit&#45;20261226, sprints, voc&#45;audit, website)
- [#5565](https://gitlab.com/trueppm/trueppm/-/issues/5565) docs&#40;website&#41;&#58; the docs homepage links none of the three day&#45;one pages (agile, docs, flow&#45;audit&#45;20261226, hybrid, voc&#45;audit, website)
- [#5563](https://gitlab.com/trueppm/trueppm/-/issues/5563) docs&#40;website&#41;&#58; role guides send every reader to a CLI and contradict the feature pages (agile, demo, docs, flow&#45;audit&#45;20261226, voc&#45;audit, website)
- [#5556](https://gitlab.com/trueppm/trueppm/-/issues/5556) fix&#40;web&#41;&#58; the demo hint's &#34;Try it&#34; sends a visitor on an agile project to the Schedule with no methodology check (agile, bug, demo, flow&#45;audit&#45;20261226, frontend, ux, voc&#45;audit, web)
- [#5554](https://gitlab.com/trueppm/trueppm/-/issues/5554) fix&#40;web&#41;&#58; an agile project shows five &#34;backlog&#34; sizes on five screens, each over a different set and none saying which (agile, board, bug, flow&#45;audit&#45;20261226, frontend, sprints, ux&#45;copy, voc&#45;audit, web)
- [#5552](https://gitlab.com/trueppm/trueppm/-/issues/5552) fix&#40;web&#41;&#58; an agile project's Overview shows a critical&#45;path count and links its Schedule health tile to the Schedule (agile, bug, flow&#45;audit&#45;20261226, frontend, ux, voc&#45;audit, web)
- [#5548](https://gitlab.com/trueppm/trueppm/-/issues/5548) feat&#40;web&#41;&#58; link a task between the Schedule and the Board from the task drawer (board, feature, flow&#45;audit&#45;20261226, frontend, hybrid, schedule, ux, voc&#45;audit, web)
- [#5546](https://gitlab.com/trueppm/trueppm/-/issues/5546) fix&#40;web&#41;&#58; on an agile project the shell v2 Plan tab opens on a Schedule page that says the schedule is not part of the workflow (agile, bug, flow&#45;audit&#45;20261226, frontend, schedule, shell, ux, voc&#45;audit, web)
- [#5282](https://gitlab.com/trueppm/trueppm/-/issues/5282) feat&#40;api&#41;&#58; removing or deleting a task from an active sprint records no scope change — add a REMOVAL kind (agile, api, backend, feature, voc&#45;audit)
- [#5209](https://gitlab.com/trueppm/trueppm/-/issues/5209) fix&#40;api&#41;&#58; recompute on program&#45;membership changes outside the project PATCH&#59; decide the cancelled&#45;sprint floor &#40;follow&#45;up to &#35;5177&#47;&#35;5179&#41; (api, bug, correctness, scheduler, sprints)
- [#5180](https://gitlab.com/trueppm/trueppm/-/issues/5180) fix&#40;api&#41;&#58; closing a sprint rolls back and can leave it active when a recompute is already pending (api, bug, scheduler, scheduler&#45;audit&#45;20261126, sprints)
- [#5179](https://gitlab.com/trueppm/trueppm/-/issues/5179) fix&#40;api&#41;&#58; editing a planned sprint's start date or deleting a sprint does not recompute the schedule (api, bug, correctness, scheduler, scheduler&#45;audit&#45;20261126, sprints)
- [#5133](https://gitlab.com/trueppm/trueppm/-/issues/5133) feat&#40;api&#43;web&#41;&#58; scope&#45;change and at&#45;risk notifications — batched, with a non&#45;mutable in&#45;app notice for accept&#45;authority members &#40;ADR&#45;1485 D8&#41; (agile, api, backend, feature, web)
- [#5127](https://gitlab.com/trueppm/trueppm/-/issues/5127) feat&#40;api,mcp&#41;&#58; sprint commitment&#45;status read and at&#45;risk detection after recalculation &#40;ADR&#45;1485 D3&#41; (agile, api, backend, feature, schedule)
- [#5013](https://gitlab.com/trueppm/trueppm/-/issues/5013) fix&#40;scheduler,docs&#41;&#58; velocity forecasting silently falls back to the deterministic duration — the README example omits sprint&#95;length&#95;days, and sprint&#95;length&#95;days &#60;&#61; 0 or an all&#45;zero history disable it with no error (20261115&#45;fable&#45;audit, agile, bug, documentation, monte&#45;carlo, scheduler)
- [#5012](https://gitlab.com/trueppm/trueppm/-/issues/5012) fix&#40;scheduler&#41;&#58; an in&#45;progress scrum task ignores story&#45;point progress — forecast at 50&#37; equals 0&#37;, and 99&#37; complete still forecasts weeks out (20261115&#45;fable&#45;audit, agile, bug, correctness, monte&#45;carlo, scheduler)
- [#5011](https://gitlab.com/trueppm/trueppm/-/issues/5011) fix&#40;scheduler&#41;&#58; velocity forecasting rounds every scrum task up to whole sprints and gives each task the full team velocity — sequential small stories inflate &#126;10x, parallel stories share no capacity (20261115&#45;fable&#45;audit, agile, bug, correctness, monte&#45;carlo, needs&#45;design, scheduler)
- [#4963](https://gitlab.com/trueppm/trueppm/-/issues/4963) fix&#40;web&#43;api&#41;&#58; finish &#35;3610 — count Sprint tasks from the same query as the points, and move Exclude&#45;from&#45;velocity into the sprint overflow menu (bug, frontend, sprints, web)
- [#4748](https://gitlab.com/trueppm/trueppm/-/issues/4748) adr&#40;scheduler&#41;&#58; resource model in the engine — revisit ADR&#45;0190 overlay vs first&#45;class Resource vs hybrid (adr, hybrid, scheduler)
- [#3004](https://gitlab.com/trueppm/trueppm/-/issues/3004) fix&#40;api&#41;&#58; the capacity summary reads the unlayered project calendar, so it disagrees with every other working&#45;day count (api, backend, bug, sprints)
- [#2984](https://gitlab.com/trueppm/trueppm/-/issues/2984) fix&#40;api&#41;&#58; sprint sovereignty is enforced only by rendering — the bulk endpoint writes committed dates to sprint&#45;assigned tasks (api, backend, bug, rbac, security, sprints)
- [#2645](https://gitlab.com/trueppm/trueppm/-/issues/2645) fix&#40;api,scheduler&#41;&#58; the API velocity sampler claims to mirror the library and has drifted on the horizon cap &#40;2000 vs 10,000&#41; (agile, api, backend, correctness, monte&#45;carlo, scheduler, voc&#45;audit)
- [#2563](https://gitlab.com/trueppm/trueppm/-/issues/2563) feat&#40;api&#43;web&#41;&#58; commitment&#45;slip gate — a date write past an active sprint's end needs Admin&#43; acceptance &#40;ADR&#45;1485 D1&#41; (agile, api, hybrid, schedule, web)

**Schedule** (239, showing 25)

- [#5685](https://gitlab.com/trueppm/trueppm/-/issues/5685) fix&#40;web&#41;&#58; overlapping task moves can roll back to the wrong state (bug, schedule, web)
- [#5660](https://gitlab.com/trueppm/trueppm/-/issues/5660) fix&#40;web&#41;&#58; the Schedule insert &#43; and the phase expand&#47;collapse toggle overlap (accessibility, bug, frontend, schedule, ux, web)
- [#5658](https://gitlab.com/trueppm/trueppm/-/issues/5658) feat&#40;web&#41;&#58; expand all and collapse all in the Schedule outline, including every task in each phase (feature, frontend, schedule, ux, web)
- [#5656](https://gitlab.com/trueppm/trueppm/-/issues/5656) fix&#40;web&#41;&#58; the phase expand&#47;collapse triangle in the Schedule outline is too small to see or hit (accessibility, bug, frontend, schedule, ux, web)
- [#5571](https://gitlab.com/trueppm/trueppm/-/issues/5571) test&#40;scheduler&#41;&#58; weekly mutation gate is red — models&#47;derive&#47;cli scored 94&#46;6&#37; against the 95&#37; floor (ci, quality, scheduler, testing)
- [#5537](https://gitlab.com/trueppm/trueppm/-/issues/5537) ci&#58; nightly fuzz contract shards exceed their budget, saved fuzz failures never replay in CI, and the Sonar gate is red (bug, ci, scheduler, sonar)
- [#5535](https://gitlab.com/trueppm/trueppm/-/issues/5535) fix&#40;scheduler&#41;&#58; closing a milestone on its forecast day moves an SF&#45;linked successor — the link hand&#45;back drops the day edge (bug, correctness, scheduler)
- [#5484](https://gitlab.com/trueppm/trueppm/-/issues/5484) docs&#40;scheduler&#41;&#58; the README's 'Committed for 0&#46;5' list names two stretch issues and two 0&#46;6 issues (docs, scheduler, scheduler&#45;audit&#45;20261221)
- [#5475](https://gitlab.com/trueppm/trueppm/-/issues/5475) docs&#40;website&#41;&#58; the Schedule overview calls the computed finish a midpoint and promises negative float that is not computed (docs, scheduler, scheduler&#45;audit&#45;20261221)
- [#5474](https://gitlab.com/trueppm/trueppm/-/issues/5474) docs&#40;website&#41;&#58; the schedule pages never say unfinished work is pushed to the data date, and the early&#45;start rule omits it (docs, scheduler, scheduler&#45;audit&#45;20261221)
- [#5447](https://gitlab.com/trueppm/trueppm/-/issues/5447) ci&#40;scheduler&#41;&#58; shard mutation testing, run it weekly, and stop gating MRs on a 3h job (ci, scheduler, testing)
- [#5446](https://gitlab.com/trueppm/trueppm/-/issues/5446) fix&#40;api&#41;&#58; POST schedule&#47;whatif answers 500 instead of 400 when the engine refuses the input (api, bug, reliability, scheduler, scheduler&#45;audit&#45;20261221)
- [#5442](https://gitlab.com/trueppm/trueppm/-/issues/5442) fix&#40;scheduler,api&#41;&#58; a summary row drops the day edge of its closing milestone and reports a phantom one&#45;day slip (api, bug, correctness, scheduler, scheduler&#45;audit&#45;20261221)
- [#5441](https://gitlab.com/trueppm/trueppm/-/issues/5441) fix&#40;scheduler&#41;&#58; a 100&#37;&#45;complete task with a non&#45;working actual&#95;start and no actual&#95;finish is laid out past the data date &#40;incomplete fix of &#35;5043&#41; (bug, correctness, scheduler, scheduler&#45;audit&#45;20261221)
- [#5439](https://gitlab.com/trueppm/trueppm/-/issues/5439) fix&#40;api&#41;&#58; the confidence curve and finish histogram place probability half a bucket early, overstating the chance of finishing by a date (api, bug, correctness, monte&#45;carlo, scheduler, scheduler&#45;audit&#45;20261221)
- [#5434](https://gitlab.com/trueppm/trueppm/-/issues/5434) fix&#40;api&#41;&#58; committing a draft project triggers no recompute, so Baseline v1 is captured from dates that ignore its cross&#45;project links (api, bug, correctness, scheduler, scheduler&#45;audit&#45;20261221)
- [#5433](https://gitlab.com/trueppm/trueppm/-/issues/5433) fix&#40;api&#41;&#58; program members keep stale float and critical path when a project leaves the program or its last cross&#45;project link is removed (api, bug, correctness, scheduler, scheduler&#45;audit&#45;20261221)
- [#5432](https://gitlab.com/trueppm/trueppm/-/issues/5432) fix&#40;api&#41;&#58; Monte Carlo, both what&#45;ifs, the derivation and the driving chain ignore accepted cross&#45;project links that the stored schedule includes (api, bug, correctness, monte&#45;carlo, scheduler, scheduler&#45;audit&#45;20261221)
- [#5421](https://gitlab.com/trueppm/trueppm/-/issues/5421) docs&#40;scheduler&#41;&#58; README Known limitations misses &#35;5406 and &#35;5407, nightly tracker&#45;drift report fails on main (ci, docs, scheduler)
- [#5420](https://gitlab.com/trueppm/trueppm/-/issues/5420) ci&#40;scheduler&#41;&#58; mutmut runs wall&#95;clock budgets inside its instrumented sandbox, aborting the clean&#45;test pass (bug, ci, scheduler)
- [#5382](https://gitlab.com/trueppm/trueppm/-/issues/5382) ci&#40;scheduler&#41;&#58; mutmut oversubscribes cgroup&#45;limited runners&#59; engine mutation shard runs on every engine&#47; MR (ci, scheduler, testing)
- [#5377](https://gitlab.com/trueppm/trueppm/-/issues/5377) scheduler&#58; set MUTATION&#95;ENGINE&#95;MIN from the first CI engine&#45;shard run, triage engine survivors, bring forward&#46;py&#47;backward&#46;py into mutation scope (ci, quality, scheduler, testing)
- [#5355](https://gitlab.com/trueppm/trueppm/-/issues/5355) fix&#40;web&#41;&#58; Schedule rows hide task names behind badges — SCRUM &#47; no&#45;committed&#45;start push the name out&#59; warning shows on Complete tasks (bug, frontend, schedule, ux, web)
- [#5354](https://gitlab.com/trueppm/trueppm/-/issues/5354) fix&#40;web,api&#41;&#58; task drawer Owner stays on the previous person after reassigning — Owner reads Task&#46;assignee, Assignees write TaskResource (bug, frontend, schedule, ux, web)
- [#5340](https://gitlab.com/trueppm/trueppm/-/issues/5340) perf&#40;api&#41;&#58; time every stage of the schedule recompute, not just the engine call (0&#46;5&#45;hardening, observability, perf, scheduler)

**Mobile** (20)

- [#5247](https://gitlab.com/trueppm/trueppm/-/issues/5247) fix&#40;web&#41;&#58; board and blocker offline queues open IndexedDB without blocking handlers and replay through the refresh&#45;and&#45;retry client (bug, mobile, web)
- [#5244](https://gitlab.com/trueppm/trueppm/-/issues/5244) feat&#40;web&#41;&#58; shell v2 has no offline banner or syncing state (feature, mobile, web)
- [#4762](https://gitlab.com/trueppm/trueppm/-/issues/4762) feat&#40;web&#41;&#58; shell v2 — phone quick&#45;log sheet from the bottom bar's center button (design&#45;system&#45;v2, feature, mobile, ux, web)
- [#3520](https://gitlab.com/trueppm/trueppm/-/issues/3520) fix&#40;web&#41;&#58; the shell top bar does not fit the declared xs &#40;320px&#41; breakpoint — 38px of header overflow (bug, frontend, mobile, shell, web)
- [#3480](https://gitlab.com/trueppm/trueppm/-/issues/3480) feat&#40;web&#41;&#58; program Schedule on a phone is a refusal with no fallback — reuse the project schedule's list mode (frontend, mobile, ux, ux&#45;audit&#45;20260906, web)
- [#3366](https://gitlab.com/trueppm/trueppm/-/issues/3366) chore&#40;ci,wasm,docs&#41;&#58; freeze the WASM scheduler with a decision date at 0&#46;6 planning — and correct the offline&#45;parity claim the shared contract cannot honor (backend, ci, documentation, independent&#45;assessment&#45;20260917, offline, tech&#45;debt)
- [#2513](https://gitlab.com/trueppm/trueppm/-/issues/2513) fix&#40;api&#41;&#58; a shared calendar couples sync cursors across projects the actor cannot see (api, backend, correctness, offline)
- [#2510](https://gitlab.com/trueppm/trueppm/-/issues/2510) perf&#40;api&#41;&#58; sync&#95;seq index set — wrong keyset shape, and 4 indexes on always&#45;zero columns (api, backend, offline, performance)
- [#2499](https://gitlab.com/trueppm/trueppm/-/issues/2499) fix&#40;api&#41;&#58; sync upload conflict guard is inert — a project&#45;wide watermark is used as a per&#45;row conflict base (api, backend, correctness, needs&#45;design, offline, sync)
- [#2474](https://gitlab.com/trueppm/trueppm/-/issues/2474) fix&#40;sync&#41;&#58; delta pull has no tombstone&#45;retention guard — a long&#45;offline client silently resurrects reaped rows &#40;must ship with &#35;2342&#41; (api, backend, correctness, offline)
- [#2132](https://gitlab.com/trueppm/trueppm/-/issues/2132) feat&#40;web&#41;&#58; PWA push&#45;notification foundation — service&#45;worker push &#43; per&#45;user opt&#45;in (design&#45;system&#45;v2, feat, mobile, web)
- [#1949](https://gitlab.com/trueppm/trueppm/-/issues/1949) feat&#40;web&#41;&#58; mobile&#47;offline entry path for the weekly timesheet grid &#40;narrow&#45;viewport reflow&#41; (feature, mobile, ux, voc&#45;audit, web)
- [#1592](https://gitlab.com/trueppm/trueppm/-/issues/1592) feat&#40;web&#41;&#58; mobile quick&#45;find — task&#47;project jump on phone &#40;⌘K has no touch equivalent&#41; (mobile, ux, voc&#45;audit, web)
- [#1428](https://gitlab.com/trueppm/trueppm/-/issues/1428) test&#40;web&#41;&#58; PWA install &#43; offline E2E, iPhone install docs, and mobile&#45;review (docs, feat, mobile)
- [#1427](https://gitlab.com/trueppm/trueppm/-/issues/1427) feat&#40;web&#41;&#58; offline shell &#38; sync states — reconnect&#47;syncing banner, cached My Work read, queued time entries, not&#45;cached fallback (feat, mobile)
- [#1426](https://gitlab.com/trueppm/trueppm/-/issues/1426) feat&#40;web&#41;&#58; iOS Add&#45;to&#45;Home&#45;Screen install nudge — instructional share&#45;sheet flow &#40;iOS &#43; standalone detection&#41; (feat, mobile)
- [#1425](https://gitlab.com/trueppm/trueppm/-/issues/1425) feat&#40;web&#41;&#58; installable PWA shell — vite&#45;plugin&#45;pwa manifest &#43; service&#45;worker app&#45;shell precache &#43; versioned launch splash (feat, mobile)
- [#1424](https://gitlab.com/trueppm/trueppm/-/issues/1424) design&#40;web&#41;&#58; ADR — iOS PWA caching strategy, scoped offline surface, and Add&#45;to&#45;Home&#45;Screen UX (feat, mobile, planning)
- [#1412](https://gitlab.com/trueppm/trueppm/-/issues/1412) feat&#40;web&#41;&#58; onboarding — compact 3&#45;step responsive&#47;mobile layout (beta, feat, frontend, mobile, web)
- [#1393](https://gitlab.com/trueppm/trueppm/-/issues/1393) iOS PWA fallback — installable shell &#43; scoped offline mobile&#45;web surface (feat, independent&#45;assessment&#45;20260917, mobile, planning, web)

**Platform** (328, showing 25)

- [#5688](https://gitlab.com/trueppm/trueppm/-/issues/5688) fix&#40;web&#43;api&#41;&#58; governance label still says &#34;governs&#34;, and Hybrid tasks can't be filtered &#40;rest of the &#35;3299 design&#41; (api, backend, frontend, ux, web)
- [#5671](https://gitlab.com/trueppm/trueppm/-/issues/5671) docs&#40;deployment&#41;&#58; the rollback page omits one&#45;way migration projects&#46;0175 and says two exceptions while listing three (bug, devops, documentation, helm, voc&#45;audit)
- [#5669](https://gitlab.com/trueppm/trueppm/-/issues/5669) feat&#40;api&#43;web&#41;&#58; a booking saved on the Team tab does not show in People load, utilization or sprint capacity (api, feature, needs&#45;design, resources, ux, voc&#45;audit, web)
- [#5668](https://gitlab.com/trueppm/trueppm/-/issues/5668) feat&#40;api&#43;mcp&#41;&#58; no tool reads the caller's own logged time — open me&#47;time&#45;entries to MCP tokens and add list&#95;my&#95;time&#95;entries (agents, api, feature, mcp, voc&#45;audit)
- [#5657](https://gitlab.com/trueppm/trueppm/-/issues/5657) fix&#40;web&#41;&#58; dropdown option lists are too small to read on macOS (bug, frontend, ux, web)
- [#5655](https://gitlab.com/trueppm/trueppm/-/issues/5655) fix&#40;web&#41;&#58; the &#34;Not computable&#34; health chip in the shell v2 header does not say why or how to fix it (bug, design&#45;system&#45;v2, frontend, ux, web)
- [#5654](https://gitlab.com/trueppm/trueppm/-/issues/5654) fix&#40;web&#41;&#58; clicking a bar in the Forecast &#34;Finish dates&#34; chart should show its finish date (bug, frontend, monte&#45;carlo, ux, web)
- [#5652](https://gitlab.com/trueppm/trueppm/-/issues/5652) fix&#40;web&#41;&#58; the sign&#45;in page says &#34;status&#58; operational&#34; while the API is still starting (bug, frontend, ux, web)
- [#5651](https://gitlab.com/trueppm/trueppm/-/issues/5651) fix&#40;api&#43;web&#41;&#58; sample data shows a &#34;Chance of finishing&#34; chart with no curve, and a P80 earlier than the computed finish (api, bug, demo, frontend, monte&#45;carlo, web)
- [#5614](https://gitlab.com/trueppm/trueppm/-/issues/5614) fix&#40;web&#41;&#58; the shell v2 Board does not remember 'Mine' and drops the Member 'My tasks' default (ux, voc&#45;audit, web)
- [#5613](https://gitlab.com/trueppm/trueppm/-/issues/5613) feat&#40;web&#41;&#58; the phone quick&#45;log sheet misses in&#45;progress work not due yet, and cannot log yesterday (ux, voc&#45;audit, web)
- [#5605](https://gitlab.com/trueppm/trueppm/-/issues/5605) fix&#40;api&#41;&#58; token write racing a permanent project delete returns 500 (api, bug)
- [#5602](https://gitlab.com/trueppm/trueppm/-/issues/5602) web&#58; shell v2 program Overview drops health, variance, at&#45;risk and next&#45;milestone figures (bug, web)
- [#5596](https://gitlab.com/trueppm/trueppm/-/issues/5596) fix&#40;api&#41;&#58; group sync and seed import restore a project member without setting reinstated&#95;at (api, backend, bug, rbac)
- [#5595](https://gitlab.com/trueppm/trueppm/-/issues/5595) web&#58; shell v2 program Overview shows no cost variance or budget utilization (bug, ux, web)
- [#5593](https://gitlab.com/trueppm/trueppm/-/issues/5593) web&#43;docs&#58; fix stale Settings → Members copy&#59; document PMO cost access and one&#45;person role lines (documentation, voc&#45;audit, web)
- [#5592](https://gitlab.com/trueppm/trueppm/-/issues/5592) web&#58; state that cost figures are priced at current rates (ux, voc&#45;audit, web)
- [#5591](https://gitlab.com/trueppm/trueppm/-/issues/5591) web&#58; add name search and job&#45;role filter to Rates&#59; suggest existing job roles (ux, voc&#45;audit, web)
- [#5590](https://gitlab.com/trueppm/trueppm/-/issues/5590) web&#58; show a read&#45;only rate on the Directory person record (ux, voc&#45;audit, web)
- [#5589](https://gitlab.com/trueppm/trueppm/-/issues/5589) web&#58; link person names on Team, Capacity and Rates to the Directory record (ux, voc&#45;audit, web)
- [#5588](https://gitlab.com/trueppm/trueppm/-/issues/5588) web&#58; use one name per people concept &#40;People, Directory, Team, Members&#41; (ux, voc&#45;audit, web)
- [#5570](https://gitlab.com/trueppm/trueppm/-/issues/5570) fix&#40;api&#41;&#58; files attached to a deleted task still appear in the Assets lists (api, bug)
- [#5564](https://gitlab.com/trueppm/trueppm/-/issues/5564) docs&#40;website&#41;&#58; operators, API developers, MCP users and library users have no route from the homepage to a first page (api, devops, docs, flow&#45;audit&#45;20261226, mcp, voc&#45;audit, website)
- [#5562](https://gitlab.com/trueppm/trueppm/-/issues/5562) docs&#40;website&#41;&#58; correct three stale statements about compose Valkey persistence, sourcing &#46;env in backups, and the health digest (devops, docs, flow&#45;audit&#45;20261226, notifications, voc&#45;audit, website)
- [#5560](https://gitlab.com/trueppm/trueppm/-/issues/5560) fix&#40;devops&#41;&#58; &#46;env&#46;example ships APP&#95;VERSION&#61;latest, and latest is the newest prerelease image (bug, ci, devops, flow&#45;audit&#45;20261226, infra, voc&#45;audit)

**Docs** (24)

- [#5670](https://gitlab.com/trueppm/trueppm/-/issues/5670) fix&#40;docs&#43;api&#41;&#58; the documented Prometheus scrape uses a 15&#45;minute JWT, so the dead&#45;letter alert goes dark (bug, documentation, helm, observability, voc&#45;audit)
- [#5653](https://gitlab.com/trueppm/trueppm/-/issues/5653) docs&#40;website&#41;&#58; lead Getting Started with Try TruePPM — try, next and a sample install side by side (demo, docs, website)
- [#5569](https://gitlab.com/trueppm/trueppm/-/issues/5569) feat&#40;mcp&#41;&#58; no tool lists the files and links on my tasks — add list&#95;my&#95;assets over the existing endpoint (agents, feature, mcp, voc&#45;audit)
- [#5568](https://gitlab.com/trueppm/trueppm/-/issues/5568) feat&#40;web&#41;&#58; the new shell has no link to My Assets — add a command palette jump and a quiet link on My Work (feature, frontend, voc&#45;audit)
- [#5561](https://gitlab.com/trueppm/trueppm/-/issues/5561) docs&#40;website&#41;&#58; the docs site has no version switcher, so 0&#46;4&#46;0 installs read 0&#46;5 instructions (docs, flow&#45;audit&#45;20261226, voc&#45;audit, website)
- [#5551](https://gitlab.com/trueppm/trueppm/-/issues/5551) docs&#40;website&#41;&#58; eleven pages teach the Plan &#47; Deliver &#47; Track rail that shell v2 replaces in 0&#46;5 (docs, flow&#45;audit&#45;20261226, shell, voc&#45;audit, website)
- [#5550](https://gitlab.com/trueppm/trueppm/-/issues/5550) design&#40;web&#41;&#58; run a first&#45;click test with real participants before ADR&#45;1298 is accepted (flow&#45;audit&#45;20261226, needs&#45;design, process, shell, ux, voc&#45;audit)
- [#5542](https://gitlab.com/trueppm/trueppm/-/issues/5542) docs&#40;helm&#41;&#58; a first install with &#45;&#45;wait looks hung — say it is silent, how to watch it, and what is normal (docs, helm)
- [#5144](https://gitlab.com/trueppm/trueppm/-/issues/5144) design&#40;website&#41;&#58; docs site styling is near&#45;stock Starlight — bring it in line with the trueppm&#46;com brand (docs, ux, website)
- [#4893](https://gitlab.com/trueppm/trueppm/-/issues/4893) docs&#40;website&#41;&#58; deployment topology diagrams — ships&#45;today vs planned HA (docs, documentation)
- [#4851](https://gitlab.com/trueppm/trueppm/-/issues/4851) design&#58; decide who may see the program cost rollup without project Admin on every project (design, voc&#45;audit)
- [#4782](https://gitlab.com/trueppm/trueppm/-/issues/4782) docs&#58; &#34;Not yet released&#34; notes for &#35;4331&#47;&#35;4334 token minter floors are stale — both shipped in v0&#46;4&#46;0 (docs, documentation, security)
- [#3977](https://gitlab.com/trueppm/trueppm/-/issues/3977) chore&#40;web&#41;&#58; confirm SSO Default Role field is disabled&#45;but&#45;visible, not hidden, when auto&#45;create is off (frontend, ux, voc&#45;audit)
- [#3976](https://gitlab.com/trueppm/trueppm/-/issues/3976) docs&#40;admin&#41;&#58; SSO egress troubleshooting has no guidance for an operator's own NetworkPolicy (docs, helm, voc&#45;audit)
- [#3975](https://gitlab.com/trueppm/trueppm/-/issues/3975) fix&#40;api&#41;&#58; TRUEPPM&#95;EGRESS&#95;ALLOWLISTED&#95;HOSTS requires a restart — no hot reload (auth, backend, voc&#45;audit)
- [#3974](https://gitlab.com/trueppm/trueppm/-/issues/3974) fix&#40;api&#41;&#58; SSO Test connection probe attempts are not audited (auth, backend, security, voc&#45;audit)
- [#3973](https://gitlab.com/trueppm/trueppm/-/issues/3973) feat&#40;web&#41;&#58; demo has no way to preview admin&#47;workspace&#45;settings screens (frontend, ux, voc&#45;audit)
- [#3972](https://gitlab.com/trueppm/trueppm/-/issues/3972) fix&#40;web&#41;&#58; demo login never demonstrates or links to SSO (frontend, ux, voc&#45;audit)
- [#3900](https://gitlab.com/trueppm/trueppm/-/issues/3900) docs&#40;website&#41;&#58; state the OSS&#47;Enterprise line — &#34;reality and why&#34; is free, &#34;alternatives and which&#34; is paid&#59; it is implemented but articulated nowhere (docs, enterprise&#45;boundary, independent&#45;assessment&#45;20260917, website)
- [#3889](https://gitlab.com/trueppm/trueppm/-/issues/3889) docs&#40;website&#41;&#58; Known Issues sequencing — the candour is an asset, the order is not&#59; end every admission with what to do about it (docs, independent&#45;assessment&#45;20260917, website)
- [#3822](https://gitlab.com/trueppm/trueppm/-/issues/3822) docs&#40;website&#41;&#58; the three evaluator&#45;facing pages understate TruePPM against its own tracker — seven stale version claims (docs)
- [#3421](https://gitlab.com/trueppm/trueppm/-/issues/3421) ADR&#45;0789 §8 contradicts §7 and the implementation&#58; a failed template apply keeps NO partial rows (bug, docs)
- [#2918](https://gitlab.com/trueppm/trueppm/-/issues/2918) feat&#40;web&#41;&#58; PERT three&#45;point estimates cannot be set on any task&#45;create path (frontend, independent&#45;assessment&#45;20260917, ux, voc&#45;audit)
- [#728](https://gitlab.com/trueppm/trueppm/-/issues/728) docs&#58; decide i18n&#47;l10n scope — defer to post&#45;1&#46;0 or commit a framework (architecture, docs, independent&#45;assessment&#45;20260917)

**Other** (112, showing 25)

- [#5643](https://gitlab.com/trueppm/trueppm/-/issues/5643) ci&#58; two per&#45;test time limits fail on slow runners &#40;web upsell gate at 5 s, api&#58;mutation database setup at 180 s&#41; (ci, testing)
- [#5611](https://gitlab.com/trueppm/trueppm/-/issues/5611) fix&#40;ci&#41;&#58; Sonar quality gate red on six new&#45;code findings &#40;S2871, S7739, S4036, S8707&#41; (bug, ci)
- [#5573](https://gitlab.com/trueppm/trueppm/-/issues/5573) fix&#40;mcp&#41;&#58; list&#95;tasks and two resource tools return everything when a filter is empty (bug, mcp)
- [#5572](https://gitlab.com/trueppm/trueppm/-/issues/5572) fix&#40;web&#41;&#58; on phones, My Work's time and date chips run off the right edge (bug, frontend)
- [#5428](https://gitlab.com/trueppm/trueppm/-/issues/5428) Upgrade and api restart still run migrations alongside running Celery workers (ci, helm)
- [#5427](https://gitlab.com/trueppm/trueppm/-/issues/5427) test&#40;api&#41;&#58; xdist worker crashes in test&#95;migrations&#95;backfill&#95;sync&#95;project&#95;over&#95;populated&#95;tables with no traceback (ci, testing)
- [#5426](https://gitlab.com/trueppm/trueppm/-/issues/5426) fix&#40;compose&#41;&#58; celery and celery&#45;beat query the schema while the api is still migrating, deadlocking first boot (ci, testing)
- [#5425](https://gitlab.com/trueppm/trueppm/-/issues/5425) chore&#40;scripts&#41;&#58; clear SonarCloud S3776&#47;S1192 in check&#45;web&#45;types&#45;drift&#46;py and the seed builders (chore, tech&#45;debt)
- [#5423](https://gitlab.com/trueppm/trueppm/-/issues/5423) chore&#58; clear the 14 non&#45;complexity SonarCloud smells opened on main 2026&#45;12&#45;19&#46;&#46;21 (chore, tech&#45;debt)
- [#5376](https://gitlab.com/trueppm/trueppm/-/issues/5376) chore&#40;deps&#41;&#58; bump semver past GHSA&#45;rfgr&#45;cjwv&#45;66j6 &#40;ReDoS&#41; in mobile, web and website lockfiles (chore, dependencies, security)
- [#5371](https://gitlab.com/trueppm/trueppm/-/issues/5371) ci&#40;release&#41;&#58; publish a GitHub Release on the mirror for every v&#42; tag, with multi&#45;arch image refs (ci)
- [#5362](https://gitlab.com/trueppm/trueppm/-/issues/5362) ci&#58; run only the renovate job on the Renovate schedule, not the whole main pipeline (chore, ci, dx, tooling)
- [#5361](https://gitlab.com/trueppm/trueppm/-/issues/5361) ci&#40;web&#41;&#58; start web&#58;build and web tests without waiting for web&#58;lint (chore, ci, dx, tooling)
- [#5360](https://gitlab.com/trueppm/trueppm/-/issues/5360) ci&#40;api&#41;&#58; rebalance the api&#58;test shards — shard 2 runs 2&#46;2x shard 1 on the same runner (chore, ci, dx, tooling)
- [#5332](https://gitlab.com/trueppm/trueppm/-/issues/5332) release&#46;sh bumps packages&#47;scheduler&#47;CITATION&#46;cff but never stages it (bug, ci)
- [#5331](https://gitlab.com/trueppm/trueppm/-/issues/5331) scheduler&#58;conformance&#45;report 404s on the tag&#58; job token cannot fetch main's artifacts, mutation artifact is nightly&#45;only (bug, ci)
- [#5326](https://gitlab.com/trueppm/trueppm/-/issues/5326) feat&#40;web&#41;&#58; shell v2 parity for the read&#45;only demo's first&#45;visit behaviors
- [#5325](https://gitlab.com/trueppm/trueppm/-/issues/5325) feat&#40;web&#41;&#58; the read&#45;only demo defaults to shell v2
- [#5324](https://gitlab.com/trueppm/trueppm/-/issues/5324) fix&#40;web&#41;&#58; web image misses OS fixes Red Hat has not yet tagged as security advisories (bug)
- [#5323](https://gitlab.com/trueppm/trueppm/-/issues/5323) chore&#40;api&#41;&#58; squash migrations at the 0&#46;5&#46;0 stable cut &#40;deferred from 0&#46;5&#46;0&#45;alpha&#46;1&#41; (chore)
- [#5321](https://gitlab.com/trueppm/trueppm/-/issues/5321) chore&#40;deps&#41;&#58; security&#58;osv warns on css&#45;what⁠&#64;⁠7&#46;0&#46;0 &#40;3 MODERATE advisories, fixed in 8&#46;1&#46;0&#41; in website lockfile (chore, dependencies)
- [#5317](https://gitlab.com/trueppm/trueppm/-/issues/5317) ci&#58; semgrep&#58;refresh&#45;mr fails when the registry CDN serves a pack as JSON (bug, ci)
- [#5315](https://gitlab.com/trueppm/trueppm/-/issues/5315) ci&#58; update&#45;semgrep&#45;rules&#46;sh fails when the registry CDN serves a pack as JSON — retry once with Accept&#45;Encoding&#58; br (ci, tooling)
- [#5312](https://gitlab.com/trueppm/trueppm/-/issues/5312) ci&#58; nightly Sonar schedule red — fuzz&#45;deep oracle shard over budget, sonar&#58;scan Node OOM on dell runners, token docs assume Premium (ci, sonar)
- [#5293](https://gitlab.com/trueppm/trueppm/-/issues/5293) fix&#40;deps&#41;&#58; bump serde&#95;json in wasm&#45;scheduler for RUSTSEC&#45;2026&#45;0649&#47;0650 &#40;OSV warning on every MR&#41; (ci, dependencies)

</details>
<!-- roadmap-issues:end 0.5 -->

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
- **Change requests, human or agent** *(moved from 0.7)* (#1312) — a proposed scope or schedule change with its projected impact and a disposition by one PM-chosen approver, raised by a PM or by an agent through plan mode. The PM's own change log, which the waterfall-governance audit found missing entirely; multi-approver boards and mandated approval stay Enterprise (ADR-1048)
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

<!-- roadmap-issues:begin 0.6 -->
<details>
<summary>Committed for 0.6 (4 issues, open and closed)</summary>

Only work committed to 0.6 is listed here, not the rest of the milestone. Every group lists its newest issues first. [See the whole milestone on GitLab](https://gitlab.com/trueppm/trueppm/-/milestones/10).

**Agile** (2)

- [#744](https://gitlab.com/trueppm/trueppm/-/issues/744) feat&#40;scheduler&#43;api&#41;&#58; consume project allocation &#37; in CPM resource leveling &#40;split from &#35;489&#41; (api, feature, hybrid, resource, scheduler)
- [#741](https://gitlab.com/trueppm/trueppm/-/issues/741) feat&#40;api&#41;&#58; more than one booking window per person per project (api, data&#45;model, feature, hybrid, resource)

**Schedule** (1)

- [#84](https://gitlab.com/trueppm/trueppm/-/issues/84) feat&#40;scheduler,api&#41;&#58; convert effort and units to duration in an explicit library function (feature, phase&#45;2, scheduler)

**Other** (1)

- [#3660](https://gitlab.com/trueppm/trueppm/-/issues/3660) The risk register still does not affect the forecast, and &#35;2556 closed on the ADR alone (independent&#45;assessment&#45;20260917)

</details>
<!-- roadmap-issues:end 0.6 -->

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
propagation. (The opt-in weekly program health digest already shipped, in 0.4.) This is also
where the five `program_*` WebSocket events become deliverable (#836). The single-program
**resource leveling** engine this view surfaces is sequenced earlier, at 0.6 (#1442).
Cross-*program* portfolio rollups stay enterprise.

**GA hardening** *(currently 0.9)* — public API v1 freeze (#726), the formal WCAG 2.1 AA audit (#727),
performance and scale validation (#729), the confidence-gated commitment badge (#2309), and a machine-readable API changelog (#2225), alongside an onboarding and intuitiveness pass that audits the "easier than MS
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
