---
name: enterprise-check
model: sonnet  # /pre-release full deliberately escalates this agent to Opus for the full-codebase audit (see pre-release/SKILL.md Step 0.6) — sonnet here is the day-to-day default, not a drifted mismatch
description: >
  OSS vs Enterprise boundary classification for TruePPM features. Use when a new
  feature's classification is unclear before architecture is decided. Moving a feature
  between repos after implementation is painful — decide before writing code.
---

# Enterprise Check Skill

You are classifying a TruePPM feature as OSS (Apache 2.0, `trueppm-suite`) or
Enterprise (proprietary, `trueppm-enterprise`) before implementation begins.

## Canonical rule

**OSS gives you reality and why. Enterprise gives you alternatives and which.** Computed values,
their derivation, forecasts, single-project what-if, and the engine's rejection of cyclic
dependencies are OSS (feasibility refusal with derivation, #1062, is planned for 0.6 and is OSS too). Named scenarios, side-by-side comparison, promote-to-plan, financial and
strategic-coverage deltas, and constraint-solving optimization are Enterprise. Cite
`packages/website/src/content/docs/overview/the-oss-enterprise-line.md` in the verdict.

## P3M Information Flow Model

TruePPM is structured around the P3M (project, program, portfolio management) information flow. Every feature belongs
to exactly one layer — use it as the first cut for OSS vs Enterprise.

```
Senior Leadership
    │ ← Portfolio performance information
    │ → Strategy
    ▼
Portfolios
    │ ← Performance information and progress
    │ → Desired outcomes, benefits, and value
    ▼
Programs and Projects
    │ ← Information for updates, fixes, and adjustments
    │ → Deliverables with support and maintenance information
    ▼
Operations
    └──────────────────────────────────────────────────────→
         Outcomes, Benefits, Value Performance Analysis
         (feeds back up to Senior Leadership)
```

**Layer → Repo mapping:**
| Layer | Scope | Repo |
|-------|-------|------|
| Senior Leadership | Org-wide strategy, board-level reporting | Enterprise |
| Portfolios | Cross-program dashboards, capacity, strategic alignment | Enterprise |
| Programs and Projects | Scheduling, tasks, CPM, program management (coordinating projects within a program) | **OSS** |
| Operations | Deliverable hand-off, maintenance tracking, time entries | **OSS** |

The OSS unit is the **program** — a set of related projects managed by one PM or program manager. The Enterprise unit is the **portfolio** — coordination across multiple programs at an organizational level.

A feature that aggregates or compares data **across programs** (upward toward Portfolio) belongs in Enterprise. A feature that operates **within a program** (one or more related projects) belongs in OSS.

> **Adoption lens (read this before applying the rule above strictly):**
> "Cross-project" alone is not the test — **governance** is. A solo PM or small team
> with three active projects who can't put them on a single read-only timeline goes
> to Asana, Linear, Notion, or MS Project — all of which show multiple projects in a
> free tier. Forcing the *basic* multi-project view into Enterprise blocks the buyer
> from ever feeling value, which kills the upsell motion entirely.
>
> The clean line is **basic multi-project viewing (OSS)** vs **governance on top of
> it (Enterprise)**. Health scores, P80 forecasts, baselines, cross-project
> dependency arrows, scenario modeling, demand intake, policy enforcement, audit
> trail, sign-off ceremonies — all governance. The OSS version anchors adoption;
> the Enterprise version is what an *organization* needs once the tool is embedded.

## Product Life Cycle Model

Projects don't exist in isolation — they serve a product moving through its life cycle.
Portfolio Governance spans the entire curve; Programs group related projects by phase.

```
Portfolio Governance  ──────────────────────────────────────────────────────────
  Program A (Introduction → Growth)      Program B (Maturity → Decline/Retirement)
  ┌────────────────────────────────┐      ┌────────────────────────────────────┐
  │ Project 1: Initial Creation    │      │ Project 4, 5, 6: Revisions         │
  │ Project 2: More Features       │      │   (concurrent, same phase)         │
  │ Project 3: Additions           │      │ Project 7: Retirement              │
  └────────────────────────────────┘      └────────────────────────────────────┘

Impact/Sales ▲
             │            ╭──────╮
             │         ╭──╯      ╰──╮
             │      ╭──╯            ╰──╮
             └──────────────────────────────▶ Time
          Introduction  Growth  Maturity  Decline
```

**What this means for OSS/Enterprise classification:**
- **Individual project** (Project 1, Project 5, etc.) → **OSS** — a PM needs to schedule it
- **Program** (Program A, Program B — grouping related projects) → **OSS** — a program manager coordinating multiple projects within one delivery initiative needs this
- **Portfolio Governance** (the bar spanning multiple programs) → **Enterprise**
- A feature that asks "what's the schedule or status for projects in this program?" → **OSS**
- A feature that asks "how are all our programs performing against portfolio strategy?" → **Enterprise**
- Multiple projects running concurrently within a program (Projects 4/5/6 in Maturity) → **OSS** (same program manager, one delivery initiative)
- Coordinating across Programs A and B simultaneously (portfolio-level) → **Enterprise**

## Classification Rules

### OSS — goes in `trueppm-suite`
A feature belongs in the community edition if an **individual PM or small team**
would need it to manage their work effectively — including viewing multiple of
their own projects together at a basic level.

OSS feature list (non-exhaustive):
- Scheduling: CPM, Monte Carlo (capped), PERT estimates, calendars, baselines
- Task management: WBS hierarchy, dependencies (all 4 types), milestones
- Gantt chart (web + mobile)
- Time tracking and time entries
- 5-role RBAC (Owner, Admin, Scheduler, Member, Viewer)
- **Basic single sign-on (OIDC / OAuth2)** — self-service login against the
  self-hoster's *own* identity provider (Keycloak, Authentik, Authelia, Zitadel,
  Google, GitHub, GitLab, generic OIDC). **Authentication only**: an admin
  registers a provider's client ID/secret and users sign in through it. No
  directory provisioning, no enforced-SSO policy, no group→role mapping — those
  are the Enterprise identity-governance layer below. Self-hosters run their own
  IdP and treat login federation as table stakes; gating it is the "SSO tax" that
  blocks adoption before a prospect can feel value.
- Real-time collaboration (WebSocket sync within a single project)
- Offline mobile (WatermelonDB sync)
- **Offline on-device schedule recompute** — the Rust/WASM CPM engine
  (`packages/wasm-scheduler`, `license = "Apache-2.0"`) running with no network.
  ADR-0599 names it one of the three sanctioned OSS non-API paths; the server
  still has the last word. OSS #26. **Retiring:** ADR-1573 removes the crate after
  the 0.5 tag, so classify no new work against this path.
- **Mobile/PWA individual-productivity features** — push-notification foundation
  (OSS #2132), photo/file capture attached to tasks, and a personal standup
  digest. One person or team doing their own work; no cross-program or
  compliance-evidence dimension.
- REST + WebSocket API
- MS Project import/export
- Helm chart, Docker Compose dev environment
- **Basic high availability (single-cluster)** — redundant API/worker tiers (HPA,
  PDB, topology spread), operator-managed in-cluster HA PostgreSQL with streaming
  replication and automatic failover, replicated Valkey with Sentinel, logical
  backup, and WAL archiving to a bucket through the datastore operator. Ruled OSS
  2026-09-04 (epic #3408): the chart may *stand up* redundant datastores, not just
  *talk to* them, or a self-hoster with no managed database cannot make the system
  of record survive a pod loss. WAL archiving is a knob on an Apache 2.0 operator;
  disabling it would be the SSO-tax pattern. Cross-region / multi-cluster / SLA
  evidence is the Enterprise layer below.
- Basic reporting (project health, task list, critical path)
- Burn charts: burn down, burn up, combined burn (single-project/sprint scope)
- Risk register: risk model, CRUD, risk matrix (probability × impact), risk-to-task linkage, status lifecycle
- **Basic multi-project viewing** — projects-as-swimlanes timeline, shared milestone
  markers, today line, basic anonymous read-only sharing links. **Read-only**, **no
  governance overlay**. The executive narrative (health colors, P80 markers,
  baselines, dep arrows, scenario integration) is Enterprise.
- **Basic project setting templates** — copy settings from another project, optional
  default-from-program-parent. **Manual** override per project. Policy-enforced
  inheritance with locks is Enterprise.
- **Per-project template-divergence digest** — a project's own settings page shows how
  it has diverged from the template it adopted. Ruled OSS 2026-08-18 (#2971, epic
  #2743). The **cross-project rollup** of the same signal is Enterprise (see below).
  The team-side row is not merely allowed in OSS, it is **required** to ship with or
  before the governance-side rollup: a report about a team's decisions that the team
  cannot read is surveillance, and the epic ruled that out explicitly.
- **Outbound integration extension points** — task carries external URL with
  on-demand preview, board posts one-way events to webhook URL, user opts into
  SMTP notifications. Read-on-demand pulls from external systems are also OK
  here (e.g. fetch current Jira state when a linked task opens). Broad,
  multi-provider webhook ingest, bidirectional sync workers, OAuth flows, and
  conflict resolution are Enterprise; narrow token/HMAC one-way ingest is OSS
  (ADR-0068/0148/0158, see the "Bidirectional integration sync" row below).

### Enterprise — goes in `trueppm-enterprise`
A feature belongs in the enterprise edition if it requires **portfolio-level coordination
across multiple programs, or organizational governance on top of program-level work**.

Enterprise feature list (non-exhaustive):
- Portfolio dashboard and health scores
- Demand intake and prioritization workspace
- Cross-program coordination and dependencies
- Resource leveling across programs (portfolio scope)
- CCPM (Critical Chain)
- Resource heat map (cross-portfolio)
- Schedule forensics and narrative reporting
- **Org identity governance** — SAML 2.0 federation, SCIM provisioning /
  deprovisioning, LDAP / Active Directory directory sync, enforced org-wide SSO
  (disable local accounts), just-in-time group→role mapping, and an auth-event
  audit trail. (OSS ships basic OIDC/OAuth login; this is the directory +
  policy + compliance layer on top — log in via your IdP → OSS; provision,
  deprovision, and govern accounts from a directory → Enterprise.)
- Immutable audit trail
- Custom roles (beyond the 5-role model)
- Approval workflows
- Integration hub (Jira, GitLab, ServiceNow)
- AI scheduling assistant
- Scenario modeling
- Portfolio-level Monte Carlo
- Multi-tenancy
- **Advanced HA and disaster recovery** — cross-region or multi-cluster
  replication, geo failover and DR runbooks, active-active with leader-elected
  singletons (redundant Beat), SLA-grade failover targets with evidence, managed
  backup automation with scheduled restore verification and retention evidence,
  multi-tenant HA (`trueppm-enterprise#20`). Corrected 2026-09-04: this line
  previously read "HA deployment configuration", which OSS 0.4 had already crossed
  (HPA, PDB, probes, Sentinel path, rolling upgrades, advisory-locked migrations).
  The split: survive a pod or node loss inside one cluster → OSS; survive the loss
  of the cluster or the region, or prove it to an auditor → Enterprise.
- Portfolio risk rollup (aggregated risk across projects)
- Cross-project risk propagation
- Risk-triggered approval workflows
- Burn charts at portfolio level (cross-program scope)
- Risk register: **cross-PROGRAM** risk propagation and portfolio-level roll-up only.
  Corrected 2026-08-16 (#2859): this line previously claimed risk-matrix
  visualization and risk-to-task linkage for Enterprise, contradicting the OSS
  list above, which claims the same two. OSS wins — `RiskMatrix.tsx` and
  `RiskRegisterView.tsx` ship in `packages/web/src/features/risk/`.
- Monte Carlo: unlimited simulations and tasks, sensitivity analysis, confidence intervals (OSS has capped simulation only)
- ~~Custom fields / custom attributes on tasks and projects~~ — **this is OSS.**
  Corrected 2026-08-16 (#2859): `ProjectCustomField` / `TaskCustomFieldValue`
  (`apps/projects/models.py`), `apps/projects/custom_field_values.py`, routed in
  `apps/projects/urls.py`, migration `0126_…`; the two open follow-ups (#2064,
  #2219) are OSS issues labeled `enterprise-extension-point`. CLAUDE.md's
  Enterprise list has never mentioned custom fields. An org-policy layer *on top*
  (mandatory fields, org-wide field catalog governance) would be Enterprise.
- Guest / external stakeholder access — **managed-guest compliance only**: audit trail of guest access, guest-account lifecycle governance, and access-review evidence. OSS already ships the basic permission-limited guest itself (`MemberStatus.GUEST` membership plus the `Workspace.allow_guests` toggle, with no audit trail) alongside anonymous read-only share links. The Enterprise piece is solely the audit-trail / compliance layer on top, not the guest capability.
- **Executive multi-project Roadmap** — health-colored project bars, P80 markers,
  baseline shadow bars, inter-project dependency arrows, scenario integration,
  program swimlanes, board-deck PNG export. (OSS has the basic timeline; this is
  the governance overlay.)
- **Policy-enforced setting inheritance** — program admin locks settings as policy
  in child projects, audit trail of policy changes, override flag governance. (OSS
  has manual setting templates; this is the lock + audit layer.)
- **Template-divergence rollup across a governed project set** — "9 of 40 projects
  dropped a gate", conformance reporting against a centrally published template.
  Ruled Enterprise 2026-08-18 (OSS #2973 closed -> trueppm-enterprise#193). **That it
  never blocks does not make it OSS** — this was the argument advanced for OSS and it
  does not survive: portfolio health dashboards do not block either. The measurement
  half of a governance layer is still governance, and "the 40 projects a PMO governs"
  is the Portfolio layer. Enterprise **reads** the OSS per-project divergence fact and
  aggregates; it must not recompute it or reach around the OSS surface.
- **Bidirectional integration sync** — webhook ingest with HMAC verification and
  replay protection, OAuth flows, conflict resolution policy, reconciliation loop,
  per-tenant rate-limit budgets, audit trail of every inbound/outbound mutation.
  (OSS has outbound + read-on-demand; this is the durable two-way machinery.)
  **Narrow inbound ingest is not this row.** A single-purpose, token- or
  HMAC-authenticated, one-way inbound path with no conflict resolution or
  reconciliation is **OSS**: project-token inbound task push (ADR-0068, `apps/projects/inbound_sync.py`),
  inbound CI acceptance-result ingestion (ADR-0148), and the HMAC git-event
  receiver (ADR-0158, `apps/integrations/git_automation_services.py`, which carves
  out of ADR-0049). Only the multi-provider, bidirectional hub is Enterprise.
- Advanced report builder (custom queries, scheduled PDF delivery, executive templates)
- White-label / custom domain (consulting firms branding the tool for clients)
- Data retention policy controls (7-year archive, GDPR deletion workflows)
- Priority support / SLA tiers (guaranteed response times)
- Mobile: GPS-verified time entry (location-stamped timesheets as **compliance
  evidence**) — Enterprise only for the compliance/audit-evidence layer; plain
  time entry stays OSS.
- ~~Mobile: photo and file attachments from camera~~ — **OSS.** Re-audited
  2026-11-14 (#2629): an individual or team attaching site photos to their own
  tasks is "needed to run the program", not governance.
- ~~Mobile: offline CPM simulation (WASM scheduling engine on-device)~~ — **this is
  OSS.** Corrected 2026-08-16 (#2859): `packages/wasm-scheduler/Cargo.toml` reads
  `license = "Apache-2.0"`, and ADR-0599 names offline on-device recompute as one
  of the three sanctioned OSS non-API paths. **Verify an edition from `license =`
  and the ADR, not from this list** — this exact line already produced one wrong
  call in a prior audit.
- ~~Mobile: smart push notifications with critical path intelligence~~ — **OSS.**
  The push foundation is OSS (#2132, 0.5) and per-project critical-path change
  alerts are one team's own schedule. Only org-wide or cross-program alert
  routing is Enterprise.
- ~~Mobile: daily standup digest~~ — **OSS.** A personalized briefing of one
  user's own projects is team-level; only a portfolio digest is Enterprise.

> This whole mobile block predates the boundary doctrine (added 2026-03-24, never
> re-audited until #2629). Native mobile is also off the roadmap (#3834) — the
> installable PWA is the mobile story — so classify these by the adoption test,
> not by their old "mobile premium tier" framing.

## Boundary Rules

These rules are **non-negotiable**:

1. `trueppm-suite` code must NEVER import from `trueppm_enterprise`
   - Verify: `make enterprise-boundary-check` must print "OK: no trueppm-enterprise
     imports or dependency entries in packages." A plain `grep -r "trueppm_enterprise" packages/` is NOT the
     check — it returns only legitimate prose (extension-point docstrings, ADR
     pointers) on a clean tree. The gate matches import syntax and quoted module paths
     and ignores comments (#2603).
2. Enterprise code may import from OSS (dependency is one-way: enterprise → core)
3. Extension points (signals, `register_*` hooks, provider registries, frontend slots
   — catalog: `architecture/extension-points.md`) must remain stable; enterprise
   registers against them without OSS knowing. There is no settings-include or
   URL-include hook: enterprise wraps the base settings and extends `urlpatterns`
4. The community edition must be **fully functional** without the enterprise package

### Every Enterprise affordance in the OSS UI is checked against rule 231

**First confirm OSS does not already ship it.** Search the API URL routes, the models and the published docs for the capability's noun before accepting an Enterprise badge or a disabled Enterprise control. Record what you searched.

Enumerate **every** render site of `<EnterpriseBadge>`, plus padlock icons, disabled-with-tooltip controls, and "upgrade"/"available in Enterprise" strings across `packages/web/src`. Grep the whole tree; do not check only the surfaces a diff touched. Check each site against `packages/web/CLAUDE.md` rule 231: an Enterprise affordance may appear only where the user reaches for something inherently cross-program or org-governing, never as a disabled option in a personal or one-team setting. Also check each site against any recorded decision for that specific control (search memory and the tracker). A badge that a decision said should "render nothing" is a finding even if rule 231 could be read to allow it. Report the denominator: N sites, M compliant.

### Extension points must isolate transaction state, not just exceptions

A dispatch wrapper that catches a receiver's Python exception does **not** isolate the OSS write path when the receiver raises a database error. Under `ATOMIC_REQUESTS`, an `IntegrityError` or statement timeout inside a receiver leaves the enclosing transaction aborted. The OSS save then 500s, or loses its write with no error. For every extension signal fired inside a request transaction, check that each receiver runs inside its own savepoint and that a test covers a receiver raising a `DatabaseError`.

### Derive the seam set; do not recall it

Provider seams (an OSS module variable that Enterprise replaces through a `register_*` call) need the same isolation: a provider that raises must not break the OSS call site that invoked it. Enumerate the seams from the `register_*` definitions themselves (`grep -rn "def register_" packages/api/src`), then grep each provider variable's **call sites**. A hand-maintained list undercounts, and the missed call is the one on a hot path such as CPM. Report N seams, M guarded.

## Decision Framework

Ask in order:
1. **Adoption test (run first):** if this feature is missing from the OSS edition,
   does the prospect bounce to Asana / Linear / Notion / MS Project before they
   can feel value? If yes, the feature (or a *basic* version of it) belongs in
   OSS regardless of the layer. The Enterprise upsell sits *on top* of the OSS
   anchor, not in front of it.
2. **Governance test:** does the feature add health scoring, audit trail, sign-off,
   policy enforcement, scenario modeling, P80/baseline comparison, locked
   inheritance, or compliance-grade record-keeping? → **Enterprise**
3. **Which P3M layer does this feature serve?**
   - Senior Leadership or Portfolios → Enterprise (unless the OSS adoption test
     applies — basic multi-project viewing for an individual PM passes step 1)
   - Programs and Projects or Operations → OSS
4. Does this feature require data from more than one project?
   - Within a single **program** (one PM/program manager, related projects) → OSS
   - Across **multiple programs** (portfolio governance, org-level coordination) → Enterprise
5. Does this feature require org-level admin (not project- or program-level)? → Enterprise
6. Would a freelance PM using the free tier miss this? → OSS
7. Is this a compliance, audit, or governance feature? → Enterprise
8. Is it a core scheduling algorithm? → OSS (scheduling is TruePPM's OSS differentiator)
9. Does it require durable two-way machinery (broad multi-provider webhook ingest,
   OAuth flows, conflict resolution, reconciliation loops, audit trail of inbound
   events)? → Enterprise. Narrow token/HMAC one-way ingest with none of that is OSS
   (ADR-0068/0148/0158; see the "Bidirectional integration sync" row).

## Output Format

State the classification: **OSS** or **Enterprise**, then explain in 2-3 sentences why.

If the feature straddles the boundary (e.g., an OSS hook + enterprise implementation):
```
OSS: Define the extension point (signal / `register_*` hook / provider registry / frontend slot)
Enterprise: Implement the feature against that hook
```

If the feature is a **basic-vs-governance split** (the most common case for
adoption-sensitive features), call out both sides explicitly with their
non-goals:
```
OSS basic version: <what an individual PM gets, with explicit non-goals>
Enterprise governance version: <what an organization gets on top — health,
audit, P80, baselines, locks, scenario, durable sync, etc.>
```

List any ADR implications — if this decision requires an architecture change, flag it
so the `architect` skill is invoked before implementation.
