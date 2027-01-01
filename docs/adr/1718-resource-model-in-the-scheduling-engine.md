# ADR-1718: Resources are data in the scheduler library, and only an explicit leveling pass reads them

## Status

Accepted (2027-01-01). Proposed 2026-12-26, #4748. The maintainer accepted the decision as
written and answered every question; the answers are at the end.

> **Implementation status (2026-12-26):** no code ships with this ADR. The library has no
> `Resource`, no `Assignment` and no leveling pass: none is in `__all__` in
> `packages/scheduler/src/trueppm_scheduler/__init__.py`.

## Context

P3M layer: Programs and Projects, OSS. Effort-driven durations (#1835), leveling (#1442,
#4143, #4558) and agents as resources (#1833) each need an answer to one question: does
the engine know about resources? #4573 would answer it by default, by publishing a
library `Resource` and `Assignment`.

What is on `main` today:

- **`schedule()` reads no resource.** `Project` and `Task` (`models.py`) have no resource
  field. The API's CPM path (`apps/scheduling/tasks.py`, `services.py`) passes none.
- **The overlay ADR-0190 describes is in the API, not the library.** It is
  `packages/api/src/trueppm_api/apps/projects/utilization.py`. It reads computed dates and
  reports load. It moves nothing.
- **One resource-shaped type is already public.** `CostAssignment` (`task_id`,
  `resource_id`, `rate`, `units`) is passed to `monte_carlo(cost=...)` as an argument
  (#4809). It changes no date. It is in 0.5.0a3, not in 0.4.0.
- **Capacity changes over time.** `apps/resources/capacity.py` returns a `CapacityProfile`
  with dated periods (ADR-1686). Engagement windows (ADR-0190) and bookings (ADR-1500) are
  dated too.
- **The API may not do engine math.** `CLAUDE.md` principle 5, held by
  `lint:api-engine-boundary`. A leveler in the API would break it.
- **Python is the only engine that gets new features** (ADR-1573, Accepted).

## Options

| Option | For | Against |
|---|---|---|
| **(a) Keep the overlay.** A second pass outside the engine rewrites dates and emits `warnings[]` | No change to the library | The pass computes dates, so it is engine math in the API (principle 5). A library user gets no leveling. It has no engine state to explain a move with (#2624) |
| **(b) First-class `Resource`, separate leveling pass** | CPM is unchanged by construction. One leveler for the API, the CLI and library users. One document holds a resourced plan | New public types, which are costly to change after a release |
| **(c) Hybrid.** Effort and units inside CPM, leveling as an overlay | Assigning a second person shortens a task with no extra call | CPM dates would depend on assignments, so existing plans move. This fails the issue's determinism criterion. Leveling keeps every problem of (a) |

## Decision

**Option (b), kept narrow.**

1. **Resources and assignments are optional data on `Project`.** `Project.resources` and
   `Project.assignments`, beside `Project.calendars`. One document can then carry a
   resourced plan from a file import to the leveler.
2. **`schedule()` and `monte_carlo()` do not read them.** Adding, changing or removing a
   resource changes no date, float or percentile from either call.
3. **Leveling is a separate library call.** Its input is one `Project` (for a program, the
   merged program network) and its options. It returns its own result, does not change the
   project it is given, and reports each move with its reason (#2624). The algorithm, the
   result type and how applied dates are stored belong to #1442.
4. **Effort converts to duration in an explicit library function, not inside CPM.** The API
   calls it when an assignment or an effort value changes, and stores the resulting
   `duration`. This keeps the first cut #1835 prefers, with the math in the library. A task
   with no effort value keeps its duration.
5. **Money stays out of the document.** Rates remain an argument (`CostModel`). A rate is
   readable only by a workspace admin (`Resource.cost_rate`), and a project document is
   shared more widely than that.
6. **Contention inside Monte Carlo is not decided here** (#2626). It must be opt-in, and
   must stay vectorized over runs. ADR-1412 shows one vectorized shared-capacity model.

**Why (b).** It is the only option where leveling lives in the engine and CPM cannot
change. (a) puts date math where the project forbids it. (c) moves dates on plans whose
owner changed nothing.

### Shape

This is a constraint on #4573, not the final signature.

| Type | Fields | Not included, and why |
|---|---|---|
| `Resource` | `id`, `name`, `calendar_id`, `max_units`, and optional dated capacity periods | No kind, person, skill or rate. The leveler must treat a person and a machine with the same numbers the same way |
| `Assignment` | `task_id`, `resource_id`, `units` | No `work` until #1835 reads it. Adding an optional field later is a minor change; an unread public field is a promise |

- **#4573's single `max_units` is not enough.** It cannot say "60% from March", which the API
  already stores. Without dated periods the leveler and the load view would disagree.
- **Units are compared as exact decimals**, not binary floats. The API stores two decimal
  places, and `0.1 + 0.2 > 0.3` must not report an over-allocation.

### Determinism of CPM without leveling

- The oracle, conformance and result-stability suites must pass with no changed expected
  value.
- A new test must run `schedule()` and `monte_carlo()` with and without resources and
  compare the output, in the way `tests/test_reserved_fields_inert.py` does for
  `hours_per_day`. The existing suites hold no resource, so they cannot prove this.
- Leveling must be deterministic too: the same document and options give the same dates.
  Ties break on task id, never on input order.

### Naming: actor and resource

| Word | Means | Lives in | Holds |
|---|---|---|---|
| **Actor** | Who performed an action (ADR-0112) | API only, `apps/agents` | Credential, principal, audit record |
| **Resource** | What does work and has limited capacity | API `Resource`, library `Resource` | Calendar, units, assignments |

One AI agent can be both. They stay two records; an API resource may link to an agent, as
`Resource.user` links to a person. The library never sees the link.

**`actor_kind` must not be the name of the resource field.** The audit log already publishes
`actor_kind` with the values `mcp_token` and `person` (`AgentActorKind`). #1836
(after ADR-0190's status text) proposes the same name for `human` or `agent`, which would give
one API two meanings for one field. Use `resource_kind`, with the four kinds in #4808: person, AI agent, machine, crew.

Agent numbers map to the general model, so the library needs no agent type:

- **Concurrency** is `max_units` (8 tasks at once is `8.0`).
- **Throughput** is an input to the effort function.
- **Review capacity** is the capacity of the person who reviews.
- **The human fallback** is sampled per task, through `delivery_mode` (#1837).

### Serialization, against #4169

#4169 is open and set for 0.6, so there is no deprecation policy yet. The rules in force are
in the library README ("API stability and versioning"): a new optional property is a minor
change, and removing, renaming or narrowing one is breaking.

| Surface | Effect |
|---|---|
| Documents without resources | Byte-identical. The keys are written only when set, as `children_map` is |
| JSON Schema (`project.schema.json`) | Two optional properties. Minor |
| `__all__` | New names, pinned by `tests/test_public_surface.py` |
| A reader without the feature | 0.4.0 and today's `main` **silently drop** an unknown project key (both run and checked). The open change for #5028 would make 0.5 refuse it, which is the safe behavior |
| Rust crate | Refuses the new keys (`deny_unknown_fields`). No Rust structs are added (ADR-1573, item 7), and no shared fixture may carry resources while the crate exists |
| API answer stamp | The CPM path must keep building its document without resources. Otherwise `input_hash` would change when an assignment does, though no date moved |
| Bug-report export | `test_every_engine_key_is_classified` will fail until the new keys are classified. Null them: `schedule()` does not read them, and they name people |

Until #4169 decides, the new names carry the README's **provisional** label. It covers only
two memory limits today, so this widens its use.

### What #4573 becomes

It is still the implementation issue for the library model, with four changes:

1. Drop the Rust structs. ADR-1573 forbids them.
2. Drop `work`, and add dated capacity.
3. Add the test that CPM ignores resources.
4. **Land with the first code that reads the model, not a release before it.** The reason for
   going first was to settle the Rust wire format, and that reason is gone. A model with no
   reader is a public shape nothing has tested. That puts it in 0.6, with #1442.

#1836 does not wait for it: its fields are on the API model.

## Consequences

- **Easier:** one leveler for every caller. Enterprise can call the same pass with a wider
  pool of resources, so cross-program leveling extends it and does not fork it.
- **Harder:** two places compute load, the leveler and `utilization.py`. A shared set of cases
  must hold them to the same over-allocation verdict.
- **ADR-0190 stays in force** for warnings. "The engine is resource-agnostic" narrows to
  "`schedule()` is resource-agnostic".
- **#84 conflicts with this ADR.** It asks the CPM pass to stretch durations by `units`. Under
  decision 4 that becomes the effort function, and #84 needs rewriting.
- **Risk:** the next `schedule()` run does not know about leveling, so applied dates are lost
  unless they are stored as an input CPM reads. #1442 must solve this before it ships "apply".
- **Risk:** `Assignment` and `CostAssignment` share three fields. This is accepted, because
  merging them would put rates in the document.
- Sub-day scheduling (#1216) is not blocked. Nothing here depends on the length of a day.

## Design gates

- **enterprise-check: OSS.** Leveling inside one project or program is core scheduling.
  Across programs it is Enterprise. One finding: `overview/the-oss-enterprise-line.md` lists
  "constraint-solving optimization that proposes a schedule" as Enterprise, while #4558 calls
  an exact solver OSS (question 5).
- **ai-review: one gap, for #1442.** Applying a leveled plan is a decision, so the write must
  record the run and its options. The other checks pass by design: leveled dates come from the
  server, each move has a reason, leveling writes nothing, and agent governance stays
  Enterprise.

## Implementation notes

- Affected packages: none in this change. Later: `scheduler`, then `api` and `web`.
- Migration: no. API changes: no.
- **Durable execution**, all eight points: N/A. This ADR adds no task, dispatch or write.
  #1442 must answer them for "apply".

## Questions for the maintainer

1. Accept option (b), with CPM never reading resources? (yes / no)
   > **Answered 2027-01-01: yes.**
2. Move #4573 to 0.6, to land with leveling? The alternative is to ship it in 0.5 as
   provisional. (0.6 / 0.5)
   > **Answered 2027-01-01: 0.6.**
3. Convert effort in an explicit function, and rewrite #84 to match? (yes / no)
   > **Answered 2027-01-01: yes.**
4. Name the API field `resource_kind`, not `actor_kind`, in #1836 and #4808? (yes / no)
   > **Answered 2026-12-29: yes.** The maintainer chose `resource_kind` with the four kinds
   > person, AI agent, machine and crew, on the workspace `Resource`. ADR-1751 records the
   > profile.
5. Is an exact single-program solver (#4558) OSS or Enterprise? (OSS / Enterprise)
   > **Answered 2027-01-01: OSS.** `overview/the-oss-enterprise-line.md` was updated to say
   > that solving within one program is OSS.
6. May the provisional label cover whole types until #4169 decides? (yes / no)
   > **Answered 2027-01-01: yes.**

### On Acceptance

- [ ] Open issues naming this ADR re-read against the settled decision:
      `python3 scripts/adr-accepted-issue-sweep.py --adr 1718`
- [ ] #4573, #84, #1835 and #1836 rewritten, title and body, each led by a dated note.
- [ ] #4808 (open, 0.5), which also specifies `actor_kind`, updated to the field name question 4
      settles.
- [ ] #3839 (open, 0.6) re-read: a comment there names `ProjectResource.actor_kind` too.
- [ ] Dated note added to ADR-0190 on "the engine is resource-agnostic".
