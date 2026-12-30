# ADR-1381: Bounded driving chain for a task — one call, summary edges expanded server-side

- **Status:** Accepted (2026-11-09; provenance option B chosen by the user)
- **Date:** 2026-11-09
- **Issue:** #4891 (epic #4889)
- **Related:** ADR-0218 (schedule value derivation), ADR-0112 (signed-answer provenance), ADR-0105 (summary strip), #2642 (`stamp_answer` does not exist), #4656 (uncapped `critical_path` lists), #3602 (client walkers blind to summary-gated edges)

## Context

`GET /projects/<pk>/schedule/derivation/` (ADR-0218) explains one hop of one quantity.
"Why is this task critical" needs the chain to the project finish and back to the
anchor: N calls today, each a full `schedule()` pass under `cpm_on_read`. A client that
walks the chain itself re-implements ADR-0105's summary expansion and gets
summary-gated edges wrong (#3602).

The engine already produces everything needed in one pass:
`ScheduleResult.driving_edges` (`DrivingEdge`: predecessor, successor, dep_type — the
union of binding links and zero relationship-free-float links, #4704), per-task
`total_float` / `is_critical`, and `project_finish`. The API's `build_sched_graph`
already applies `expand_summary_dependencies`, and keeps the `children_map` and the
raw (pre-expansion) dependency list, so whether a leaf edge came from a summary link is
derivable API-side. **No scheduler change is required.**

## Decision (settled parts)

1. **Endpoint:** `GET /projects/<pk>/schedule/driving-chain/?task_id=<id>[&depth=<n>]`,
   operation id `project_schedule_driving_chain`. Same view posture as
   `ScheduleDerivationView`: `McpReadableViewMixin`, `mcp_scope = PATH`,
   `project_url_kwarg = "pk"`, `[IsAuthenticated, IsProjectMember, IsProjectNotArchived]`,
   403 for a non-member (same as derivation), `mcp_compute_heavy = True`, `throttle_scope = "cpm_on_read"`.
   Input built by the shared `_build_cpm_sched_project`, so it explains the same
   network `_run_schedule` persisted.
2. **One pass:** a single `schedule()` call; the chain is walked over
   `driving_edges` in the API layer.
3. **Walk:** upstream from the task along driving predecessors to tasks with no
   driving predecessor (the anchor set); downstream along driving successors to tasks
   with no driving successor (the finish set; a node finishing on `project_finish` is
   flagged `is_project_finish`). Breadth-first, deterministic order (sorted ids), each
   node visited once — the graph is a DAG after `schedule()` validates it, so the
   result is cycle-free by construction.
4. **Bounds:** `depth` default 25, max 50 (hops per direction); hard node cap 200 per
   response. Either limit sets `truncated: true` plus `truncated_reason`
   (`depth` | `node_cap`). No uncapped id list anywhere in the payload (#4656).
   **Cap split:** the task takes one slot and downstream (the path to the finish, the
   half that answers "why critical") is guaranteed `min(its reachable nodes,
   node_cap // 2)` slots; upstream gets the rest, and downstream then fills any slots
   upstream left unused. A fan-in larger than the cap therefore cannot starve the
   downstream half. When both limits bind, one reason is reported and `node_cap` wins
   over `depth`.
5. **Node:** `task_id`, `name`, `status`, `total_float` (`{value, unit: "working_days"}`),
   `band`, `is_critical`, `is_project_finish`, `sprint` (`{id, finish_date}` or `null`).
   **No assignee, hours or velocity** — the sprint field states only that the node is
   sprint-bound and when the sprint ends.
6. **Edge:** `predecessor_id`, `successor_id`, `dep_type`, `lag` (`{value, unit:
   "calendar_days"}`), `is_driving` (always true for an emitted edge in this version;
   kept so a later "near-driving" widening is additive), `via_summary` (`null`, or a list
   of `{task_id, name}` for the summary task(s) the leaf edge was expanded from). An edge
   that is both a direct link and a summary fan-out reports the direct link
   (`via_summary: null`) and the merged lag the engine used.
7. **Not computable:** a task CPM does not cover returns 200 with
   `{computable: false, reason: "backlog" | "not_committed" | "summary" | "not_in_network"}`
   and no chain — never a fabricated one. Unknown task id → 404 (same as derivation).
8. **MCP:** `get_schedule_driving_chain(project_id, task_id, depth?)` in
   `packages/mcp/src/trueppm_mcp/tools.py`, mirroring `_get_schedule_derivation`,
   returning the server payload with null and empty fields omitted (the tool's shared
   `_compact_mapping`), so an edge with no `via_summary` key is a direct link.

## Provenance (decided 2026-11-09: option B)

The issue requires the response be "routed through `stamp_answer` so the `_provenance`
envelope is attached", and the acceptance criteria require `_provenance` on the MCP
response. **`stamp_answer` and `apps/provenance/` do not exist** (#2642, open,
`release::stretch`). ADR-0218 deliberately shipped the derivation unstamped and
deferred a uniform envelope so it would "land once, consistently, not be introduced
piecemeal". Options:

*Note (2026-12-30):* this section records the state on the decision date. What of ADR-0112 §2
exists now is in its 2026-12-30 amendment, and the unbuilt work is owned by #1065, not #2642.

<!-- adr-path-ok: apps/provenance/services.py the rejected option A, not built (#2642) -->

- **A. Build `stamp_answer` here** (ADR-0112 §2: `apps/provenance/services.py`,
  canonical input hash, `signed_answer_emitted` signal). Resolves #2642's option 1, but
  adds a new app (app-layering assignment), a new OSS↔Enterprise extension signal
  (triggers `threat-model`, a stable-shape commitment to Enterprise), and roughly
  doubles the branch. #2642 is stretch; #4891 is committed.
- **B. Minimal local envelope** — `_provenance: {engine_version, input_hash,
  computed_at}` from a small helper (reusing `agents.services.engine_version()`), no
  signal, no new app; #2642 later adopts or replaces it. Fast, but is exactly the
  piecemeal introduction ADR-0218 rejected, and fixes a shape before #2642 decides it.
- **C. Ship unstamped** like ADR-0218, amending #4891's criterion; the chain payload is
  its own derivation. Consistent with every other computed read today; fails the
  issue's stated criterion and the panel blocker "bounded contract with provenance".

**Decision: B.** The response carries `_provenance` with the ADR-0112 §2.1 shape verbatim — `schema_version` (1), `engine_version`, `api_version`, `input_hash` (`sha256:` over the canonical JSON of the scheduler `Project.to_dict()` the pass received: sorted keys, no insignificant whitespace), `computed_at` (UTC ISO-8601). `actor` is omitted, as in the §2.1 JSON example. `engine_version` reads `trueppm_scheduler.__version__` with the same `"unknown"` fallback as `agents.services.engine_version()`, rather than importing it: `scheduling` is a core-layer app and `agents` a satellite, so the import would be an upward edge that `api:app-layering` rejects (`packages/api/app-layering.toml`). #2642 consolidates both copies when the helper moves to a platform-level home. The helper is `stamp_answer(payload, *, engine_inputs)` in `apps/scheduling/answer_stamp.py` — the ADR-0112 signature minus `actor` — with **no new app and no `signed_answer_emitted` signal**, so no new OSS↔Enterprise extension point is created and `threat-model` stays n/a.

- **A rejected:** building `apps/provenance/` and the signal here would pull the stretch issue #2642 into a committed one, add a stable-shape Enterprise hook without its own threat model, and roughly double the branch.
- **C rejected:** shipping unstamped fails the issue's acceptance criterion and the panel blocker "bounded contract with provenance".
- **Cost accepted:** this is the piecemeal introduction ADR-0218 warned against. It is contained by copying the §2.1 shape exactly, so #2642 adopts (moves) this helper rather than competing with it; when #2642 lands, `stamp_answer` moves to `apps/provenance/services.py` and gains `actor` and the signal, with no wire change.

**Amendment (2026-12-24): what the hash covers.** From 0.5, `input_hash` will leave out the engine document's velocity fields (`velocity_samples`, `sprint_length_days`, `story_points`), which no critical-path quantity is computed from (ADR-0104). It covers the rest of the document, the whole schedule and its dependency list, so an agent token is served it on this endpoint only if it also reads the Schedule area.

## Amendment (2026-11-09, mockup review)

A mockup review surfaced contract gaps before any client shipped on this payload; the
fields below replace the first draft's bare numbers. Findings that came from a simulated
persona panel are labelled as such on the issues (it is not user research); the
threshold setting and its default are the maintainer's decision.

1. **Every duration is `{value, unit}`.** The engine counts float in working days and lag
   in calendar days, so the first draft's `total_float_days` / `lag_days` invited a
   client to add two numbers that do not share a unit. The shape matches ADR-0088's
   `{value, unit}`. Float is always `working_days`; lag is always `calendar_days`.
2. **`schema_version`** at the top level (ADR-0086), independent of
   `_provenance.schema_version`. Additive changes keep it.
3. **Truncation is countable.** `total_links` is the uncapped number of driving links in
   the whole chain (cheap: a reachability walk over driving edges only), so a consumer
   can tell a short chain from a cut one. `omitted_non_driving_count` is the number of
   non-driving dependency links into the task or its *upstream* chain — predecessors
   that carry float and are not drawn. It is scoped upstream because the view shipped on
   this payload is upstream-only; a downstream view would add its own field.
4. **`band` per node, an open enum** — `complete` (the task is finished: it keeps
   zero float but the engine never marks it critical, #1863), `critical` (float 0, or
   late), `near_critical` (`0 < float <= threshold`), `ample`. Server-computed so no client re-derives it. The
   set is deliberately open: clients must tolerate a value they do not know, so a later
   tier is additive. The response echoes the effective `near_critical_threshold`
   (`{value, unit: "working_days"}`) it used.
5. **`via_summary` carries names**, `[{task_id, name}]`. The summary task is usually not
   a node on the chain, so a bare id could not be turned into a label by a client.
6. **`calendar_id`** in the payload body: the id of the base calendar the pass scheduled
   against, resolved through the inheritance chain (project, else program, else
   workspace; a workspace lock wins), `null` only when none resolves and the system
   default applies. Overlay layers (exceptions, resource calendars) are not named. Provenance stays the ADR-0112 §2.1 envelope; there is no schedule version in
   the API, so `input_hash` is the identity of an answer.
7. **Near-critical threshold setting.** `near_critical_threshold_days`, an integer in
   working days, 1–260, **default 10** (two weeks; at two days a task is effectively an
   emergency, so the amber band has to start earlier to warn anyone). Inheritable
   Workspace → Program → Project with a non-null workspace root and nullable
   program/project overrides (NULL = inherit), resolved computed-on-read in
   `apps.projects.near_critical_threshold` (ADR-0108) and exposed as
   `effective_*` / `inherited_*`, like the estimation scale (ADR-0510). It has **no
   enforcement seam**: it only shades a display band, so no OSS lock exists and a
   workspace-admin lock would be an Enterprise provider hook if it were ever wanted.
   Project-scope writes are Scheduler-and-up (it is a schedule-presentation preference,
   the same tier as the estimation scale); program writes are Program Admin.
8. **Cost and rate.** One schedule pass per call, under `cpm_on_read`. A throttled caller
   gets the standard DRF `429` with `Retry-After`. There is **no response cache** in this
   version. `input_hash` identifies an answer, so a caller can detect an unchanged result,
   but the server still builds the inputs and runs the pass to compute it.
9. **Parity.** The text and MCP rendering are views of this payload. Any web view built on
   it draws only fields present here, so the MCP surface is never a strict subset of the UI.

## Consequences

- One round trip and one CPM pass replace N; summary expansion stays a server fact.
- The chain is a bounded view, not a network diagram (epic out-of-scope).
- `driving_edges` includes zero-free-float links that do not bind (#4704), so a merge
  can show two driving predecessors; the payload says so rather than picking one.
- `driving_edges` includes a link whose calendar-day lag lands on a weekend (#4537). The
  empty `driving_edges` reported for that shape through the API input builder (#4906) was
  present in every release through 0.4.0, since the #4537 fix is in no tag; it is fixed on
  main, and `test_schedule_driving_chain.py` now sweeps the class through the builder.
