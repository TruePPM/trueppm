# ADR-0190: Resource Engagement Window and Availability Profile (Contractor Keystone, Phase 1)

## Status
Accepted (2026-06-30). Phase 1 of a larger two-axis "worker as actor" model
(`actor_kind` human|agent × `engagement` employee|contractor|usage_based); the
AI-agent layer (Phase 2/3) is out of scope here and reuses this phase's window
machinery (date-cliff → token/$ budget-cliff). Numbered 0190 because 0185–0189 are
claimed by in-flight worktrees (0185 time-tracking/mobile, 0186 MCP, 0187 SSO,
0188 schedule-PDF) and an untracked 0189 (multi-tenancy).

> **Implementation status (2026-09-04 ADR audit, #3379):** the *decision* stands, but
> **none of Phase 1 is built on `main`**. Verified against
> `packages/api/src/trueppm_api/apps/resources/models.py`: `ProjectResource` carries only
> `project`, `resource`, `role_title`, `units_override` and `notes` — there is no
> `engaged_from`, no `engaged_to`, no `availability_percent` and no `ramp_state`, and its
> only index is `proj_res_proj_del_idx` on `(project, is_deleted)`, not the
> `projres_engaged_to_idx` this ADR specifies. No `engagement_window_exceeded` warning
> code exists anywhere in the tree, and `contractor_count` in `apps/projects/views.py`
> still counts the ADR-0042 `job_role` / `role_title` string match rather than "has an
> `engaged_to` set". The one field that does exist —
> `WorkspaceMembership.availability_percent` in `apps/workspace/models.py` — is the
> pre-existing #542 workspace baseline this ADR builds *on*: it is stored, validated
> `0..100` and echoed by the members API, and it is still read by nothing in the
> utilization overlay. Treat all five Decision items as open implementation work.
>
> **Implementation status (2026-11-23, #3840):** the data layer of Phase 1 has since
> shipped: `ProjectResource.engaged_from`, `engaged_to`, `availability_percent` and
> `ramp_state`, the partial index `projres_engaged_to_idx`, migration `resources/0018`
> and the serializer validation (`engaged_to` on or after `engaged_from`). The audit
> text above is the 2026-09-04 snapshot. The `engagement_window_exceeded` warning
> overlay, the roll-off summary, composing the baseline into capacity and the
> `contractor_count` switch to "has an `engaged_to`" remain open in #5112.

> **Phase 2 profile (2026-12-29, #1836):** the maintainer decided that the kind is
> `resource_kind` (person, AI agent, machine, crew), not `actor_kind`, and that the profile
> lives on the workspace `Resource`, not on `ProjectResource`. The "budget-cliff" became
> `usage_ceiling`, in tokens, iterations or calls and never in money. See ADR-1751.
> Time-varying ramp curves stay unbuilt.

> **Note (2027-01-01, ADR-1718 accepted).** "The engine is resource-agnostic" in this record
> now reads "`schedule()` is resource-agnostic". The scheduler library will carry resources
> and assignments as data, and only an explicit leveling pass will read them. The warning
> overlay this record describes stays in force.

## Context

**P3M layer:** Programs and Projects / Operations → **OSS** (confirmed by `enterprise-check`,
2026-06-30: single-project, SCHEDULER+ role, no governance/audit, passes the adoption test).

**Problem.** TruePPM cannot express that a resource is available only for a bounded period
(a contractor engagement) or at reduced/ramping capacity on a project. "Contractor" is
detected today *only* by string convention (`"contractor" in job_role/role_title`, ADR-0042).
Two Voice-of-Customer panels were run:

- **Contractor panel** (avg 6.5/10, zero unconditional blockers): **6 of 8 personas named
  "engagement end-date cliff + roll-off warning" as the #1 ask** — the keystone. The reframe
  (David, Alex): generalize "contractor" into an **availability profile** that also serves
  parental leave, part-time, and onboarding.
- **Dignity/surveillance constraints** (Agile Coach 🔴, Team Member 🔴): employment status
  must be a back-office attribute, **never on team surfaces**, must not branch the
  contributor's UX, and field naming must stay neutral.

**As-built forces (from codebase research):**
- **The CPM engine is resource-agnostic.** `scheduling/tasks.py::recalculate_schedule`
  passes only tasks/dependencies/calendars to `trueppm_scheduler.engine.schedule()`.
  Resources (`TaskResource`, `max_units`, availability) are a **post-CPM overlay**
  (`utilization.py`). A true hard CPM constraint = resource-constrained scheduling /
  leveling, a major engine change that is largely **Enterprise** (cross-program leveling,
  ADR-0030). → Phase 1 cannot make `engaged_to` a hard CPM constraint; it is a **warning overlay**.
  > **Note (2026-10-18):** "largely Enterprise" here and in Alternative D below is
  > broader than the boundary as later drawn. Single-program resource leveling is
  > **OSS** (epic #1442, `CLAUDE.md` § Two-Repo Rule); only **cross-program** leveling
  > is Enterprise. ADR-0030 does not draw this line. The decision above is unaffected —
  > it rests on leveling being a major engine change, not on its edition.
- Three established **non-blocking** warning patterns exist: inline `warnings[]` on a
  mutation (ADR-0028 over-allocation, ADR-0033 skill-mismatch); the post-CPM
  `CrossProjectSlipConflict` model + acknowledge endpoint + WS event (ADR-0120);
  client-side detection (ADR-0031). **No blocking validation exists anywhere in the
  resource domain** — a hard block would be the first.
- `ProjectResource` (ADR-0033) is the per-project roster join (`VersionedModel`;
  `role_title`, `units_override`; `roster_changed` broadcast already wired; soft-delete
  per ADR-0034). `WorkspaceMembership.availability_percent` + effective window already
  exists as a **workspace-global** baseline (#542) but is **consumed by nothing** today.

## Decision

1. **Carry the engagement window + availability profile on `ProjectResource`** (per-project),
   not `WorkspaceMembership` (which stays the global person baseline). New fields:
   - `engaged_from: DateField(null=True, blank=True)` — null = no start bound
   - `engaged_to: DateField(null=True, blank=True)` — null = open-ended
   - `availability_percent: PositiveSmallIntegerField(default=100, validators=[Min(0), Max(100)])`
   - `ramp_state: CharField(choices=ramping|full|winding_down, default=full)` — advisory label only
   - `Meta.indexes += Index(fields=["project", "engaged_to"], condition=Q(is_deleted=False), name="projres_engaged_to_idx")`

2. **No employment-type field in Phase 1.** "External/contractor" is expressed *entirely* as
   "has an engagement end date." There is no flag to stigmatize; the fields live on the
   SCHEDULER+ roster, invisible to the contributor. This is the structural answer to the
   dignity/surveillance 🔴s. **The ADR-0042 `contractor_count` metric is redefined** as
   "resources with an `engaged_to` set", retiring the brittle `job_role` string match.

3. **The "cliff" is a non-blocking warning overlay** (honest to the resource-agnostic engine):
   - **Assignment-time warning** — reuse the ADR-0028/0033 `warnings[]` channel on
     `TaskResource` POST/PATCH. When an assignment's CPM window (`task.early_start..early_finish`)
     falls outside `[engaged_from, engaged_to]`:
     `{"code": "engagement_window_exceeded", "detail": "...", "resource_id", "task_id", "engaged_to"}`.
     The save proceeds.
   - **Standing roll-off signal** — computed on read in `GET /projects/{id}/resources/summary/`:
     resources whose `engaged_to` is within 45/14 days *and* who hold tasks scheduled at/after
     that date → `{resource_id, engaged_to, days_remaining, tasks_at_risk}`. Surfaced as a
     roster/heatmap banner (SCHEDULER+ only).

4. **Effective capacity composition (overlay only, never CPM):**
   `effective_pct = min(WorkspaceMembership.availability_percent, ProjectResource.availability_percent) × effective_max_units`,
   treated as **0 outside `[engaged_from, engaged_to]`**. This wires the long-dormant
   `WorkspaceMembership.availability_percent` into the utilization overlay for the first time.
   *Superseded in part (2026-12-21, #5113, ADR-1686 decision 8):* the workspace baseline
   shipped as a cap, `min(base, availability_percent)`, not as a multiplier.

5. **OSS/Enterprise seam.** The engagement *window* is OSS. The deferred *rate/cost/vendor*
   layer attaches at existing Enterprise extension slots (ADR-0034 `resources_page.create_form_extension`
   "cost center"; ADR-0033 `resource-detail-skills-extension`) plus one new roster-detail slot
   `roster_detail.engagement_extension` for the Enterprise rate/SOW panel. Per the
   no-premature-upsell rule this slot renders **empty** in OSS. No cost field enters OSS.

6. **Reuse `roster_changed`** broadcast (already fired on `ProjectResource` writes). No new
   WS event in core Phase 1.

## Alternatives Considered

| Option | Pros | Cons |
|--------|------|------|
| **A. Window on `ProjectResource`** (chosen) | per-project matches contractor reality (a contractor on 2 projects has 2 windows); reuses roster RBAC/broadcast/sync/soft-delete | overlay must compose two availability sources |
| B. Window on `WorkspaceMembership` | single home; extends existing `availability_*` | wrong scope — engagement is per-project, not per-person; can't model two concurrent engagements |
| C. New `EngagementWindow` model | clean separation | over-modeled — `ProjectResource` already *is* the per-project join; adds a sync surface for no gain |
| D. Hard CPM constraint / resource leveling | a true enforced cliff | massive scheduler change; leveling is largely Enterprise (ADR-0030); VoC need is "warn me", not "refuse"; would be the first blocking resource validation, risking contributor friction |

## Consequences

- **Easier:** roll-off risk visible *before* the cliff; availability generalizes to
  leave/part-time/onboarding; the dormant `WorkspaceMembership.availability_percent` finally
  feeds the overlay; the agent layer (Phase 2) reuses window → budget-cliff machinery.
- **Harder:** the utilization/heatmap overlay now composes two availability sources + a date
  window; the heatmap must visually distinguish "outside engagement window" (0 capacity) from
  "0% allocated".
- **Risks:** (a) the cliff is advisory, not enforced — a PM *can* still assign past `engaged_to`
  by design; document the expectation. (b) ramp is a single value + label, not a time-varying
  curve (deferred to Phase 2). (c) Phase-1 roll-off is computed-on-read — a PM must *look* at the
  heatmap (Phase 1.5 adds a proactive Beat-driven notification). (d) mobile WatermelonDB schema
  migration required (`ProjectResource` syncs).

## Implementation Notes
- **P3M layer:** Programs and Projects / Operations.
- **Affected packages:** `api`, `web`, `mobile` (sync schema). **Not `scheduler`** — explicit
  non-change; the engine stays resource-agnostic.
- **Migration required:** yes — one migration on `apps/resources`, 4 new `ProjectResource`
  fields (all nullable or defaulted → safe, mirrors the `WorkspaceMembership` 0014 precedent) +
  one partial B-tree index. Batch `makemigrations` once; follow with `ruff check --fix && ruff format`.
- **API changes:** yes — `ProjectResourceSerializer` gains the 4 fields (writes SCHEDULER+ via
  `CanAssignResource`); `TaskResource` POST/PATCH emits `engagement_window_exceeded`;
  `resources/summary` gains the roll-off block. Regenerate `docs/api/openapi.json`.
- **OSS or Enterprise:** **OSS** (confirmed by `enterprise-check`). Enterprise rate/cost attaches
  at the extension slots above.
- **Sync (ADR-0142):** `ProjectResource` is `VersionedModel`; new fields advance `server_version`
  automatically. Confirm the `last_sync_version` receiver covers `ProjectResource` and extend the
  sync-conformance test.

### Durable Execution
1. **Broker-down behaviour:** N/A — engagement-window edits do **not** enqueue CPM recalc (the
   scheduler ignores resource availability), and `roster_changed` broadcast is best-effort
   (recovered by the client's next sync pull). No outbox row needed.
2. **Drain task:** N/A in core Phase 1. (A Phase-1.5 proactive roll-off notifier would add one
   Beat scan, reusing existing notification infra.)
3. **Orphan window:** N/A — no outbox.
4. **Service layer:** `ProjectResource` writes go through the existing viewset/serializer; **no**
   `enqueue_recalculate` call (justified: CPM is resource-agnostic). Roll-off detection is a new
   read helper in `apps/resources/services.py`, called by the `resources/summary` action.
5. **API response on best-effort dispatch:** synchronous 200/201 with a non-blocking `warnings[]`;
   roll-off via the summary GET. No `{"queued": true}`.
6. **Outbox cleanup:** N/A.
7. **Idempotency:** PATCH edits are idempotent; roll-off is a pure read with no persisted state.
8. **Dead-letter / failure handling:** N/A — no async work in core Phase 1.

## Resolved Decisions (2026-06-30)
1. **Enforcement → non-blocking warning.** Assigning a resource to a task scheduled past
   `engaged_to` emits a `warnings[]` entry; the save proceeds. No hard block.
2. **Roll-off delivery → computed-on-read.** The roster/heatmap surfaces the 45/14-day banner
   from `resources/summary`; no Beat task or new WS event in Phase 1.
3. **Ramp → single `availability_percent` + advisory `ramp_state` label.** Time-varying ramp
   curves deferred to Phase 2.
4. **`contractor_count` → redefined** as "resources with an `engaged_to` set"; the `job_role`
   string match is retired.

## Follow-on scope (explicitly deferred)
- **Phase 1.5:** proactive Beat-driven roll-off notification + WS event.
- **Phase 2:** time-varying ramp curves; the AI-agent actor layer (reuses window → budget-cliff).
- **Enterprise:** rate / cost / vendor / SOW layer at the extension slots; cross-project and
  cross-program roll-off and leveling.
