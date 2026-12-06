# ADR-0370: Reject Start-to-Start / Start-to-Finish Dependencies From Summary Tasks

## Status
Accepted

## Context

ADR-0024 §3 established that summary tasks may participate in the dependency graph
(phase-to-phase links), and that summary dependencies are expanded to leaf-task
edges before the CPM pass by `expand_summary_dependencies()` in the scheduler
package. The implemented expansion fans a summary edge out to the **cross product
of both endpoints' leaves**, carrying the original dependency type onto every
produced edge.

That cross-product is correct for links anchored on a summary's **finish**:

- **FS from a summary** (`S —FS→ T`): the summary's finish is its
  *latest*-finishing leaf. Fanning out to `leaf —FS→ T` for every leaf makes `T`
  wait for `max(leaf finishes)` = the summary's finish. Correct.
- **FF from a summary** (`S —FF→ T`): same — `T`'s finish is bound to
  `max(leaf finishes)` = the summary's finish. Correct.

It is **wrong** for links anchored on a summary's **start**. Per ADR-0024 §3 and
MS Project semantics, a summary's *start* is its *earliest*-starting leaf. But the
cross-product preserves the dep type, so:

- **SS from a summary** (`S —SS→ T`): fanning out to `leaf —SS→ T` for every leaf
  binds `T`'s start to `max(leaf starts)` — the summary's **latest**-starting leaf,
  not its earliest. CPM's `max()` over predecessors turns the intended "start when
  the phase starts" into "wait for the last leaf of the phase to start."
- **SF from a summary** (`S —SF→ T`): the predecessor's start likewise drives the
  successor's finish, and is over-constrained by the same last-leaf anchoring.

### The bug (#1854, High severity, verified)

For a summary `S = { S1 (10d) —FS→ S2 (1d) }` with `S —SS→ T`, the correct result
is that `T` starts when `S1` starts (the summary's start). The cross-product
instead makes `T` wait for `S2`'s start — up to the summary's whole internal span
later (10 working days in the worked example). The over-constraint is silent: the
schedule is internally consistent, just wrong, and the error scales with how long
the summary's internal chain is. Real recalculations route through this function
(`apps/scheduling/tasks.py` project recalc, `apps/projects/program_schedule.py`
program recalc), so the mis-scheduling reached production schedules.

The reachable, high-impact case is **SS/SF where the summary is the predecessor**.

## Decision

**Reject an SS or SF dependency whose predecessor is a summary task**, with an
actionable error, rather than expand it. `expand_summary_dependencies()` raises
`InvalidScheduleInput`:

```
Start-to-Start/Start-to-Finish dependency from summary task '<id>' is not
supported (ADR-0024); link to a specific leaf task instead.
```

FS and FF from a summary keep their existing (correct) cross-product fan-out.

This matches **MS Project's own restriction posture**: MS Project does not allow
SS/SF links on summary tasks. Rejecting is the smallest, safest change — it needs
no new anchoring logic, adds no synthetic graph nodes, and keeps the two engine
implementations trivially in lockstep (see *Cross-engine consistency*).

The rejection lives **only** in the real scheduling expansion
(`expand_summary_dependencies`). The cycle-detection twin
(`_expand_edges_for_cycle_check`) stays conservative and keeps expanding every dep
type to the full cross product: cycle detection must still *see* the edges to catch
a summary that logically depends on its own descendant. Cycle checking never
consumes the (wrong) dates, so the over-constraint is irrelevant there.

### Scope

Only the **predecessor** case is rejected — the case the CPM `max()` over
predecessors actually over-constrains, and the reachable bug in #1854. A leaf
`T —SS→ S` (summary as *successor*) is left conservatively untouched: it anchors on
the successor side and is out of scope for this change.

## Alternatives Considered

| Option | What it does | Why deferred |
|--------|--------------|--------------|
| **(a) Re-anchor to the earliest leaf** | For `S —SS→ T`, emit a single `earliest-starting-leaf —SS→ T` edge instead of the cross product | "Earliest-starting leaf" is only known *after* the CPM forward pass, but expansion runs *before* it. Determining it up front requires a pre-pass or a two-phase expand/schedule loop — real added complexity and a new failure surface. Also has to be mirrored exactly in the Rust engine to stay conformant. Deferred: can be revisited if users demand SS-from-summary as a supported link. |
| **(b) Synthesize a hammock/anchor node** | Insert a zero-duration node representing the summary's start and route the SS/SF edge through it | Adds synthetic nodes to the graph that users never created, complicating result mapping, cycle detection, float attribution, and the sync/serialization surface. Heavyweight for a link MS Project itself forbids. Deferred. |
| **(c) Reject with an actionable error (chosen)** | Raise `InvalidScheduleInput` naming the summary and telling the user to link a leaf | Smallest, safest, lockstep-simple; matches MS Project. Inputs that previously scheduled *wrong* now error clearly. |

## Consequences

### What becomes easier
- Summary-anchored schedules are now correct-or-rejected — never silently wrong.
- The engine invariant is simple and MS-Project-aligned: "no SS/SF from a summary;
  link to a specific leaf."
- No new anchoring or graph-rewriting machinery to maintain across two engines.

### What becomes harder
- **Inputs that previously scheduled (incorrectly) now error.** A project with an
  existing `S —SS→ T` or `S —SF→ T` link that previously produced a schedule will
  now surface `InvalidScheduleInput` on recalculation until the user repoints the
  link at a specific leaf task. This is a deliberate, user-visible behavior change:
  a wrong schedule is replaced with an actionable error. It is a **fix**, not a
  regression — the prior output was over-constrained by up to the summary's span.
- The rule is uniform (even a single-leaf summary rejects SS/SF), so users get one
  predictable rule rather than "rejected only when the fan-out happens to matter."

### ADR-0024 alignment
This refines ADR-0024 §3's "SS/FF/SF variants — same leaf-resolution logic": the
cross-product leaf-resolution is only faithful to ADR-0024's stated anchors
(summary start = earliest leaf, summary finish = latest leaf) for the finish-anchored
types (FS/FF). For the start-anchored types *from* a summary it is not, so those are
rejected until/unless a correct re-anchoring (alternative a) is implemented.

## Cross-engine consistency

Summary dependency expansion is a **server-side (Python) preprocessing step only**.
`expand_summary_dependencies()` runs in the API recalc paths *before* a `Project` is
built for either engine; the resulting `Project` already contains only leaf tasks and
expanded leaf-level edges. The Rust/WASM engine (`packages/wasm-scheduler`) has no
summary, `children_map`, or leaf-expansion concept at all — its `Project` model does
not even carry `children_map` (`#[serde(deny_unknown_fields)]`), and the browser
recompute path expands summaries server-side via `children_map` (#360) before calling
WASM. Consequently the WASM engine never receives a summary edge, and the two engines
agree **by construction**: the invalid SS/SF-from-summary link is rejected in the
Python preprocessing step before either engine's `schedule()` / `schedule_impl()`
CPM pass runs. No Rust-side change and no shared conformance fixture is applicable,
because the shared conformance fixtures are post-expansion `Project` documents fed
directly to `schedule()` / `schedule_impl()`, neither of which invokes
`expand_summary_dependencies`.

## Implementation Notes

- **P3M layer**: Programs and Projects (OSS).
- **Affected packages**: `scheduler` (rejection in `expand_summary_dependencies`).
- **API changes**: None — same public function, one new rejected input class.
- **Migration required**: No.
- **OSS or Enterprise**: OSS (trueppm-suite).

## Amendment (2026-11-15, #4437): the successor side

The same fan-out over-constrains on the other end. A summary's FINISH is its
latest-finishing leaf, so `X -FF-> S` should constrain at most that leaf, but the
cross product forces every leaf to finish no earlier than X, pushing short
independent leaves late and inventing a critical path through them. FF and SF links
whose **successor** is a summary are therefore rejected by the same
`_reject_summary_start_links` check, with an actionable `InvalidScheduleInput`.
FS and SS into a summary anchor on its START (the earliest leaf), where "the earliest
leaf" and "every leaf" give the same constraint, so they keep the fan-out. Modelling a
true max-over-leaves constraint was considered and rejected by the maintainer in
favor of the same refusal posture as the predecessor side. The API write boundary
refuses the link with a 400 through `validate_expansion_with_edge`, and the importers
skip it with a warning through `find_summary_start_links`. Whether MS Project accepts
FF/SF into a summary is unverified.

## Amendment (2026-12-03, #5046): which writes are checked

The API refuses (`unschedulable_change`) a write that would leave a graph this rule, or
any other expansion rule, rejects. Three questions were settled last:

- **Sprint close is not checked.** Returning tasks to the backlog only takes them out
  of the feed, and that cannot break a graph that scheduled. The links left are a
  subset. Map each leaf after the write onto a leaf that was under it before (itself,
  if it was already one): every leaf pair a link expands onto afterwards maps onto a
  pair the same link expanded onto before, so a loop or a type collision afterwards
  implies one before, no task becomes a summary, and the fan-out does not grow. This
  holds for the stored statuses, for the statuses after the phase rollup, and for the
  program's merged graph. `test_recalc_guard_removals.py` pins it.
- **Task delete is checked only when it also puts a task back.** The same argument
  covers the removal. The exception is a parent losing its last non-subtask child: it
  becomes a leaf read by its own stored status, not the rollup of its children (an
  accidental container first gets its parked `own_status` back), so it can re-enter the
  feed and make the phase above it a summary. A stored status can be out of date, so
  the guard reads the graph for every such delete, not only under a parent stored in
  the backlog; one `exists()` query decides it, and any other delete reads nothing.
  Indent, outdent and reparent can empty one too and model it.
- **The deletes that repair no parent are checked too.** A `tasks/bulk` delete, the
  paste, import and template undos and the untouched-seeded sweep tombstone rows and
  run no restore, so an emptied parent keeps its stored status. That makes them safe
  under a parent the rollup has parked, and it does not make them safe: a stored
  status that is out of date puts the parent back in the feed with no restore at all,
  and a row an undo removes can be the only child of a parent it did not write. The
  guard therefore models these without the restore. `tasks/bulk` checks each delete
  against the ones before it in the batch and rejects the row that would empty the
  parent; a row refused alone and then taken by a later delete of its ancestor is
  reported as deleted. An undo or the sweep checks its whole removal once and is
  refused whole with `unschedulable_change`: nothing is written, and the undo stays
  available once the link is changed. Keeping the one row instead would record the
  undo as done with a row left behind and no way to finish it.
- **The program's merged graph is checked** by every write that uses the guard, and by
  a same-project dependency write, when the project has a cross-project link. It is
  checked with what is live today, then again with pending links and draft projects,
  since accepting or committing one later writes no structure. Differential, like the
  rest. The refusal names only tasks of the project being written (ADR-0120 D5).
  Acceptance itself is therefore not guarded. No lock is held across projects: two
  simultaneous writes in two projects of a program can each pass.

## Tracking

Tracking: #1854, #4437, #5046.
