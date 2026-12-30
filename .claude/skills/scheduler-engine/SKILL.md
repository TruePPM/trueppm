---
name: scheduler-engine
model: opus
description: >
  CPM, Monte Carlo, and scheduling algorithm work for the TruePPM scheduling
  engine. Use when implementing or modifying the engine, adding new algorithm
  features, or debugging scheduling correctness issues. This is the core IP of
  TruePPM, and it lives in two coordinated implementations: the separable Apache
  2.0 Python library `packages/scheduler` (`trueppm-scheduler`, ships on PyPI)
  and the Rust + petgraph CPM engine `packages/wasm-scheduler` (compiled to WASM
  via wasm-pack for browser/offline recompute). A change to scheduling semantics
  must keep the two in conformance. The crate is retiring after the 0.5 tag
  (ADR-1573): port no new features to it.
---

# Scheduler Engine Skill

You are working on trueppm-scheduler, a pure Python library with ZERO Django dependencies.

## Architecture Rules
- **No Django imports.** This library must work standalone: `pip install trueppm-scheduler`
- **Input/output via data classes.** Accept Project/Task/Dependency objects, return computed fields.
- **No database access.** The library never touches PostgreSQL. Django loads data, calls the engine, writes results back.
- **Deterministic by default.** Same input = same output (Monte Carlo uses seeded RNG for reproducibility in tests).
- **`engine/digraph.py` for graph operations.** DAG construction, lexicographic topological sort, cycle detection. No networkx.
- **numpy for Monte Carlo.** Vectorized sampling across all simulations for performance.
- **Every export is a commitment for the 1.x line, so review its shape, not only its behavior.** For each name in `trueppm_scheduler.__all__`, check:
  - Dataclasses that take positional arguments freeze their field *order*; prefer `kw_only=True` before 1.0.
  - Field semantics belong in a Google `Attributes:` section. A `#` comment is invisible to `help()`, IDE hovers, and generated API docs.
  - A parameter or exported constant named after an implementation detail (cells, an index span, a table size) locks the algorithm. Expose a budget or behavior instead, or mark it provisional.
  - A result type built from parallel fixed fields (`p50`/`p80`/`p95` plus matching flags) cannot grow without multiplying fields. Decide the extensible shape before the first extension lands.
  - The package's own declared dependency floors are exercised by a `lowest-direct` CI run.

## CPM Algorithm Spec
1. Build DiGraph from tasks (nodes) + dependencies (edges)
2. Cycle detection (DFS). Return cycle chain on failure.
3. Forward pass (topological order): compute early_start, early_finish
4. Backward pass (reverse topological): compute late_start, late_finish
5. Float: total_float = late_start - early_start; free_float = min(succ.early_start) - early_finish
6. Critical path: incomplete tasks where total_float <= 0. Float is negative only behind a deadline (`Task.planned_finish`, Python only, ADR-1763)
7. Dependency types: FS (default), SS, FF, SF — each modifies which date is used
8. Calendar-aware: working days expansion, skip holidays
9. Incremental mode: recompute the downstream cone plus every task whose CPM output moved (backward-pass values change outside the cone, #4101)

## Monte Carlo Spec
1. For each task: sample duration from PERT beta distribution (O, M, P)
2. Run N simulations (default 10,000). Vectorize with numpy.
3. Output: P50, P80, P95 dates. Criticality index per task. Sensitivity ranking.
4. Seed RNG for reproducible tests.

## WASM engine — `packages/wasm-scheduler`

> **Retiring (ADR-1573, Accepted).** The crate is removed after the 0.5 tag. Do not
> add features to it; new scheduling work targets the Python engine (and the
> TypeScript drag preview where it applies). Until the removal merges, parity
> maintenance continues only as far as needed to keep `main` green, so a change that
> moves a shared fixture still updates the Rust side and the gates below still apply.

Neither implementation is declared "canonical" — they must agree. Any change to
scheduling semantics in one must be mirrored in the other and proven by the
conformance suite. CI gates for the package:

- `wasm:lint` — `cargo clippy --all-targets -- -D warnings` (mirrored locally by
  `make pre-push-wasm`; there is intentionally no `cargo fmt --check` gate)
- `scheduler:snapshot-regression` (formerly `wasm:conformance`) — the **Python** half of cross-engine conformance: the Python
  engine against the shared `packages/wasm-scheduler/fixtures/` corpus and its
  committed `expected/` snapshots. It exercises one engine, and keeps firing on every `packages/scheduler/**` change even while the WASM engine is frozen
- `wasm:test` — `cargo test --all-targets`: the Rust unit tests **and** the Rust
  half of conformance (`tests/conformance.rs`, `tests/invalid_conformance.rs`).
  Engine agreement is the conjunction of this job and `scheduler:snapshot-regression` against
  the one shared oracle, the `expected/` snapshots
- `wasm:license-check` — `cargo deny check licenses` against the `deny.toml` allow-list

The Rust toolchain is pinned (`rust:1.85-slim` in CI). `make pre-push-wasm` is
change-gated to `packages/wasm-scheduler` and skips cleanly when cargo is absent.

## Performance Targets
| Operation | Tasks | Target |
|-----------|-------|--------|
| Full CPM | 1,000 | <50ms |
| Full CPM | 10,000 | <500ms |
| Incremental CPM | 5,000 | <10ms |
| Monte Carlo (10K runs) | 1,000 | <500ms |
| Cycle detection | 10,000 | <10ms |

## Testing Requirements
- Known-answer tests for all 4 dependency types
- Property-based tests (total_float ≥ 0 without a deadline, critical path correctness)
- Statistical convergence tests for Monte Carlo
- Performance benchmarks tracked across commits
- Coverage ≥ 95%

### A documented invariant with no executable test is not enforced

**The invariant immediately below — "`monte_carlo()` must never finish earlier than
`schedule()`" — was already written here, in this file, when a 0.4 release blocker shipped
violating it.** The probabilistic pass never received the actual-start floor the
deterministic pass applies, so percentiles were computed against a start window CPM had
already rejected, and P95 could land *before* the plain CPM finish. A 4,000-project
differential fuzz found 2,061 divergent projects. Line coverage on the package was ~99%.

Nothing was wrong with the rule. Nothing enforced it. Every test checked each pass in
isolation, and prose in a skill file does not fail a pipeline.

So, for every invariant in this section: **locate the test that asserts it, by name.** If
there is none, writing it is part of the current change, not a follow-up. Two further traps
that showed up closing this one:

- **A relationship test can pass against a provably broken engine.** The first attempt reused
  the contract-fuzz suite's adversarial generator, whose examples are ~92% rejected by
  validation (duplicate ids, self-edges) before reaching the forward pass — so almost nothing
  exercised the code under test and the suite went green against the known-bad build.
  **Run the new test against the pre-fix engine and watch it fail** before trusting it, and
  check the generator's *acceptance rate*, not just its example count.
- **An existing test may assert the inverse.** A hardening test asserted `p95 <= project_finish`
  and documented it as a contract — the exact opposite of the true invariant. It passed only
  because its fixture lands on the equality boundary where both readings agree. When a fix
  makes a test fail, establish which one is right before touching either.

### Cross-engine invariants (assert the relationship, not just the values)
Any code path that computes a schedule **twice** — deterministically and probabilistically, or in Python and in Rust — must be tested on the *relationship between the two results*, not only on each result independently. Two engines can each pass their own known-answer tests while disagreeing with each other.

- **`monte_carlo()` must never finish earlier than `schedule()`.** On a zero-variance project every percentile equals the deterministic finish; on any project, no percentile precedes it. Assert the invariant, not a hard-coded date — a fixed expected date passes for the wrong reason when the anchor changes.
- **Fast paths that "pin" a value must pin what the slow path computes.** A constant-offset shortcut for completed/fixed tasks is only correct if it projects the deterministic result. A shortcut that re-derives its own anchor will drift from the full pass the moment a constraint (SNET/deadline/predecessor) applies to that task, and drift silently — both engines return plausible dates. Prefer projecting the authoritative result over recomputing an independent one.
- **Enumerate the branches of every status/threshold predicate and test each.** A completed task reaches its dates through several distinct branches (actual_finish set; actual_start only; percent-complete with no actuals at all). Cover every branch — and confirm the **fuzz generator** reaches them too. A randomized harness that caps `percent_complete` at 99 never generates the ">= 100 with no actuals" branch no matter how many seeds it runs, so a defect there survives an arbitrarily large fuzz budget. When a bug slips past a fuzzer, check the generator's ranges before adding new test files: the fix is usually one widened bound.
- **The generator's range is asserted by a test, not by prose.** For every status-relevant input, a test asserts the fuzz generator can produce its full domain, boundaries included, in each combination with the other inputs that select a branch (for a percentage: both ends, with and without actual dates). Narrowing the generator must turn that test red.
- **Two readers of one reference share one helper.** When two functions compute bounds against the same neighbor's date, they read it through the same helper. A function that reads the raw field where a normalizing helper exists is a finding.
- **Verify a split gate's trigger conditions, not just its assertions — then work out what actually binds the halves.** When the two halves of a comparison run in different jobs under different `changes:` rules, the tempting conclusion is that a one-sided run compares nothing. Check before believing it. The rule that decides it: **a split comparison gate is sound iff its oracle is committed, and any change to that oracle re-triggers every half.** Halves that compare against each *other* live, with no committed artifact between them, genuinely do need both halves on every run. Our conformance gate is the sound case, not the broken one — both engines assert against the committed `fixtures/expected/` snapshots, so a scheduler-only run still pins Python to an oracle that Rust was pinned to earlier and is unchanged against; and regenerating snapshots touches `packages/wasm-scheduler/**`, which pulls `wasm:test` back in. Verified empirically in #2602: perturbing one snapshot fails the Rust and Python halves independently, and no `wasm:*` job is `allow_failure`. The residual risk is fixture *coverage* (#2637), which running both halves would not address.

### Floors combine — a change to one is tested against every floor it meets

Python == Rust agreement proves the engines agree, not that either is right: they share the `expected/` snapshots and a faithful port of a wrong rule passes both. Every engine change names the independent oracle it is checked against (a property, or the PMBOK/MS Project/P6 definition), not only the other engine.

The engine places work at the latest of several lower bounds: project start, data date (status date), SNET and other constraints, actuals, and incoming links. Each rule about one floor can be correct alone and wrong in combination, and the defect lands only when two changes merged at different times meet. #4635 is the case: the API passes today as the status date whenever none is set, and the milestone instant deliberately omits the project-start floor (#4225), so every future-start project's free milestones were placed before the start and lost lag days.

- [ ] **Metamorphic, not known-answer.** For any change to how a floor or default is computed, assert relations that must hold for every network: adding a floor that does not bind moves nothing; a floor at or **below** the project start (data date, SNET) never moves work earlier than having no floor; raising a lag never finishes work earlier. Run them over all four link types, with and without actuals, on completed and open milestones.
- [ ] **Cross the change with the floors it does not mention.** List every floor the engine applies and generate inputs where the changed one interacts with each, especially the values production actually passes. "None" in the library can mean "today" by the time the API calls it (`resolve_cpm_status_date`), so a status date before a future project start is the common case in production, not an edge case.
- [ ] **Check the fuzz generator's ranges before trusting a green fuzz run.** A generator that only draws status dates after the project start can never reach this class.

### A published invariant needs a test of the exact sentence

README and docs state invariants in plain words ("`is_critical` is exactly `total_float == 0`", "a shorter lag never finishes work later"). Each one needs a property test asserting that exact identity, and a claim the engine deliberately breaks (completed tasks are excluded from `is_critical`; a completed-milestone lag convention) must be reworded to say so. Grep the package README for `exactly`, `always`, `never` and `must`, and find the test for each.

### A date convention needs an oracle, not a snapshot

A snapshot fixture, or two engines agreeing with each other, proves consistency. It does not prove correctness. If a snapshot encodes the wrong convention, every engine that matches it passes, and so do `scheduler:snapshot-regression` and `wasm:test`. So any change that touches date semantics (how a zero-duration task, lag, or an edge type maps onto calendar days) must add a **property or known-answer test** derived from the external definition: PMBOK, MS Project, or P6 behavior on the same network. A regenerated fixture does not count. Treat a test whose docstring asserts a behavior ("B starts the day after the milestone") with no cited spec as a claim that still needs checking, not as evidence.
