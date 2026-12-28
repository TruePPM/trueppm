# Contributing to trueppm-scheduler

The scheduler is a pure Python library with no Django dependency.
It ships independently as `trueppm-scheduler` on PyPI and is also consumed
by the TruePPM Django API as a service-layer dependency.

## Prerequisites

- Python 3.11+
- [uv](https://docs.astral.sh/uv/) (recommended) or `pip`

```bash
# Install with dev dependencies using uv
cd packages/scheduler
uv sync --extra dev

# Or with pip
pip install -e ".[dev]"
```

## Running the tests

```bash
cd packages/scheduler
pytest                          # all tests, short output
pytest -v                       # verbose
pytest tests/test_engine.py -x  # stop on first failure
```

`tests/test_wasm_conformance.py` checks the Python engine against the shared
Python↔WASM fixtures in `packages/wasm-scheduler/fixtures`. That tree is only in
the TruePPM monorepo, not in the sdist, so when you run the suite from an
unpacked sdist the module is skipped and every other test runs. Inside a
monorepo checkout a missing fixture still fails the run: the module recognizes
the checkout's layout, and `TRUEPPM_MONOREPO=1` (set by CI and
`make test-scheduler`) enforces the same thing independently.

### The independent Monte Carlo oracle

`tests/oracle/reference_monte_carlo.py` does for `monte_carlo()` what the CPM oracle
does for `schedule()` (#5267). It draws each task's durations from the documented
per-task stream one scalar at a time, schedules each run task by task on continuous
working-time positions (a whole-day link is read off `reference_cpm.link_need`, so a
run with no spread is the CPM reference's schedule), and reads each run's finish and
P50/P80/P95 with the documented rules. Like the CPM oracle it imports nothing from
`trueppm_scheduler`, and must stay slow and obvious. Its one shared dependency is
numpy's `PCG64` and `Generator.beta`, which the documented stream is defined in terms
of; that is what makes the comparison exact rather than statistical.
The per-task stream recipe is copied from `sampling.py` (ADR-0711), not derived
independently, so that seeded parity can be exact. A defect in how a task's stream
is keyed is therefore invisible to this reference; the recipe's correctness rests
on the distribution oracle (#3546) and the order-independence tests.
`tests/test_monte_carlo_reference_oracle.py` compares the two run for run, task for
task and percentile for percentile on generated networks, with negative controls (a
finish misread by a working day, a dropped fraction, a dropped SNET, an FF bound snapped
to its day, an SF-linked task given the project-start floor), a 1/sqrt(n) convergence check and
two closed-form cases. It covers networks of work with links of all four types and SNET
floors on the project calendar. It refuses, each for a named reason (#5333):
milestones and per-milestone percentiles (a milestone's day-edge deficit is not a
working-time position), progress and a data date (only remaining work is sampled
and actuals are pinned in date space; the CPM reference checks the deterministic half), per-task calendars
(no independently stated cross-calendar landing rule), and velocity, throughput and
shared team capacity (a different sampler with no reference input; ADR-1412). The
module docstring gives the full reasons and the conformance page lists them. Extend the reference rather than the refusal list when the engine
gains a Monte Carlo rule.

### The correctness ledger

The published [scheduler correctness ledger](https://docs.trueppm.com/architecture/scheduler-correctness-ledger/)
gives every scheduling behavior one status and cites its evidence. A change that adds
an oracle, fixes a defect or documents a new limitation updates its row in the same MR;
`scripts/check-correctness-ledger.py` (CI check `docs:correctness-ledger`) fails on a cited
path that no longer exists.

### The independent CPM oracle

The conformance fixtures above prove the Python and Rust engines **agree**. They
do not prove either is **right**: every `fixtures/expected/*.json` snapshot is
Python's own output, so a rule both engines get wrong passes — one snapshot,
`milestone_tasks.json`, did (#4079). `tests/oracle/reference_cpm.py` closes that
gap. It is a deliberately slow, day-by-day reference CPM pass written from the
documented conventions (the [Scheduler Conventions](https://docs.trueppm.com/features/scheduler-conventions/) list), and it
imports nothing from `trueppm_scheduler`. Do not make it faster or share code
with the engine; its value is that it is independent and easy to read.

`tests/test_cpm_oracle.py` holds both engines to it over Hypothesis-generated
networks — all four link types, leads and lags, random working-day masks and
calendar exceptions, milestones — plus the named milestone properties: inserting
a zero-duration milestone into an FS link moves nothing and the milestone sits on
the predecessor's finish; a start milestone at the project start delays nothing;
`EF - ES + 1 == duration` for every task with work; a dangling FS milestone is
time-neutral.

What is compared:

| Field | Compared |
|-------|----------|
| `early_start`, `early_finish` (task with work) | Exactly, always |
| `late_start`, `late_finish`, `total_float`, `free_float`, `is_critical` (task with work) | Exactly on every planning network, including work upstream of a milestone and networks a milestone finishes (#4275). On a network with progress inputs (data date, `planned_start`, recorded progress, per-task calendars) too, everywhere (#5221) |
| Milestone early date | By working-time position: the shown day folded with `milestone_at_day_end`, never by shown day alone (#4178, #4207) |
| Milestone `late_start`, `late_finish`, `total_float`, `free_float`, `is_critical` | Exactly on every planning network (#4275). The reference models where a milestone is *shown*: float stops where a slip would move the shown finish or the milestone's shown day and edge, a zero-lag milestone chain shares one reading (the one a slip gives the milestone it pushes to a later midnight, not that milestone's early one, #5229), a milestone floored at the project start reads as a day start there and keeps zero float, and its late start keeps the edge of its early one. On a network with progress inputs too (#5221), where the reference also shows a milestone its recorded `actual_start` holds on that day verbatim (a non-working day included) and lets a slip into a floored milestone's earliest equivalent midnight move its successors (#4883); a completed milestone's late side is its pinned early one (zero float, not critical). Live work with no remaining work (`zero_remaining`, ADR-1474) is compared the same way, as an instant (#5115) |
| `scheduled_start`, `critical_path`, `driving_edges` | Not compared |
| Monte Carlo | Not compared by this oracle. The Rust engine has no Monte Carlo; the Python engine's is checked by the independent Monte Carlo oracle described above (#5267) |

"Compared" is not "agrees on every network": the seeded corpus and the gate
profile's draws agree. The engine/reference disagreements on milestone late dates
and floats that a wider probe found outside them were classified and settled
(#5221: two display rules the reference now models; #5227: an engine defect,
fixed; #5229: a third display rule, a slipped milestone's new edge passed down its
chain, which the reference now models). A disagreement found outside the corpus is a new `correctness`
issue, fixed in the engine as a class, not patched in the reference.

The reference also models progress (ADR-0132, ADR-0136; #4633): remaining
duration, the data-date and SNET floors, a verbatim `actual_start` as a floor,
SS/SF links measured from the recorded or derived start (ADR-0132 §2a), completed
work pinned at its actuals, completed milestones, completed successors and
recorded-start links left out of the late-date and free-float searches, late
dates floored at the early ones (#3963; modeled — for work the floor is not
discriminated by any generated or pinned case, because the search never reaches
it; for milestones the pinned shape
`floored_at_the_project_start_keeps_zero_float` covers it), and per-task
calendars. The
`*_with_progress` properties draw percent complete, actual starts and finishes
(including on non-working days and before the project start), a data date,
`planned_start`, and four-, five- and seven-day per-task calendars with
exceptions, and compare both engines against it. Completed tasks are compared
like any other work: pinned, zero float, never critical.

Summary tasks are generated: `expand_summary_dependencies` is compared with the
reference's own expansion (`expand_summaries`), refusals included, and the leaf
network it returns is scheduled against the reference (Python only, #4684).
`live_day_end_on` is generated on every task the documented contract says does not
read it, and must change nothing (#4684). An FF or SF link between tasks on different
calendars is drawn and compared like any other (ADR-1574, #4639: the predecessor's
calendar reads the anchor, the successor's places the finish). A completed
milestone with recorded actuals, the one task that reads `live_day_end_on` and
`live_link_on` (with its edge, `live_link_at_day_end`), is drawn with both hand-backs, the way the API passes them, and
compared against the sign-off pin (ADR-0136, #5017, #5089, #4684): the hand-backs are
drawn, not taken from an engine run, so the engine is not checked against itself.
Two corners of it the reference refuses, so the generator does not draw them. A
start-of-day sign-off after non-working time with no `live_link_on` links from an
instant read off its completed predecessors (#4690), a history rule no other shape
reads; that refusal is a decision (#5052), and the close-or-start properties check
what the shape must guarantee: closing a milestone on its forecast moves nothing
(#4740). An end-of-day pin on a day the milestone's own calendar does not work is
never handed back by a live run, and the edge a zero-lag successor takes from it is
undocumented; deciding it is #5406.
Every link shape is otherwise generated, and none is excluded: when the engines
disagree with the reference on one, fix the engine (or, with a concrete reason,
the documented rule and the reference together) — do not carve the shape out of
the generator. The last two planning-network exclusions, a lagged FF/SF link
into a milestone (#4272) and an FF link out of one (#4273), were removed that
way.

The **perturbation oracle** in the same file checks float without any model. It
draws the same progress inputs, including the shapes the reference refuses, then
slips each live task through `planned_start`: by its total float the shown
project finish must not move and by one more day it must; by its free float
nothing live downstream may move later and by one more day something must move
later. A successor moved *earlier* delays nothing, so it does not spend free
float (#4882); a separate live property, "slipping a predecessor never moves
work earlier", polices that instead. It cannot
see a bug that moves early dates while keeping floats consistent. The reference
properties above cover that class, #4433's shape (a completed milestone with
recorded actuals) included; its corners the reference refuses stay pinned by a
metamorphic closed-versus-live test. It runs on Rust only where `cargo` (or
`TRUEPPM_ORACLE_RUST_RUNNER`) is available.

No reference property carves a shape out by a named filter. The last one, #4631
(an FF successor of a non-working `actual_finish`), was settled on the
working-time reading and now compares; `_ff_out_of_a_non_working_actual_finish`
survives only as the corpus generator's redraw filter, so the committed corpus's
seeded inputs stay stable.

The live property `test_slipping_a_predecessor_never_moves_work_earlier` carves
nothing out either. #4883 (a floor that only tied a milestone's link, #4690,
handed its successors the link's earlier midnight, so slipping a predecessor into
the tie moved them earlier) is fixed; its repros (`SLIP_INTO_A_TIED_FLOOR_SHAPES`)
run on Python and Rust, and `FLOORED_MILESTONE_SWEEP` covers the class: every
link type, lags -3..+2, four floors, and same- and wider-calendar successors.
`WEEKEND_FLOOR_SWEEP` walks an `actual_start`, SNET or data date from Friday to
Tuesday and checks that a later floor moves nothing earlier
(`work_moved_earlier_by_a_later_floor`), which a predecessor slip cannot reach.

The Rust engine is checked two ways. Locally, when `cargo` is on `PATH`, the
Rust properties build the crate's `oracle_runner` example and feed it the same
generated networks; without a toolchain they skip. In CI, `wasm:test` runs
`packages/wasm-scheduler/tests/oracle_conformance.rs` against
`packages/wasm-scheduler/fixtures/oracle/corpus.json`, a seeded corpus generated
**by the reference** (160 planning networks, 80 progress networks, and the named shapes in `NAMED_CORPUS_CASES`), and `scheduler:test` fails if that corpus no longer matches
the reference. The Rust engine is not held to the FF/SF cross-calendar rule (ADR-1574
section 6): the crate is retiring after the 0.5 tag and takes no new semantics
(ADR-1573). Its disagreement on a zero-lag or lead FF/SF link between two calendars is
a reviewed known divergence (#4639) in `tests/oracle_conformance.rs`, and the local Rust
properties can fail on that shape in a deep Hypothesis run; the Python engine is the one
held to the rule. After
changing the reference, regenerate it with:

```bash
REGEN_ORACLE_CORPUS=1 pytest tests/test_cpm_oracle.py -k corpus
```

Whenever you add a conformance fixture or regenerate a snapshot (this corpus
included), update its entry in `packages/wasm-scheduler/fixtures/PROVENANCE.json`;
`test_wasm_conformance.py` fails on a missing or stale entry.

The corpus is published with each release, and the fixture format is the project
document described by `project.schema.json` (from 0.5; see the library reference and
<https://docs.trueppm.com/architecture/testing-another-implementation/>).

### The cross-version result-stability corpus

The oracles check the engine against a rule or against the other engine. None
checks it against **its own previous release**, which is the question a PM asks
when they baselined in one release and upgrade to the next: will my dates move?
`tests/test_result_stability.py` answers it. `tests/fixtures/stability/<stamp>/corpus.json`
freezes about 300 inputs and, for each, the full `ScheduleResult` and a seeded
`MonteCarloResult` (40 runs, seed 4686). The inputs are the Python/Rust
conformance fixtures, the MS Project parity fixtures, and a seeded Hypothesis
draw (the oracle corpus's named cases plus every twelfth generated one). The
inputs are embedded in the stamp, so regenerating a source corpus never moves it.
The agile, waterfall, and hybrid seed projects in `packages/api` are not in the
corpus yet: they use the API's seed schema, not the engine's project document.

- `test_corpus_results_are_stable` re-runs the `CURRENT_STAMP` inputs and diffs
  every field. Any drift fails, naming the case and field.
- `test_restamp_carries_a_changelog_fragment` fails a branch that rewrites or
  deletes an existing stamp unless it adds a `changelog.d/*.changed.md` or
  `*.fixed.md` fragment that names an issue (`#N`) or ADR (`ADR-N`) and the
  re-stamped version directory. With no `origin/main` merge base it skips locally
  but fails when `CI` is set; `scheduler:test` sets `GIT_DEPTH: "0"` for this.
- `test_current_stamp_tracks_the_package_version` fails a branch that points
  `CURRENT_STAMP` at a name whose version stem differs from the `pyproject.toml`
  version, because a new stamp directory would otherwise need no fragment.
  An MR that edits the `CURRENT_STAMP` line to such a name fails until the release
  bump; that is intended, because the stamp and the package version are bumped
  together at release. Like the fragment test, it fails rather than skips in CI
  when there is no merge base.
- Older stamps are kept, never rewritten, so release-over-release drift can be
  reported. `0.4.0` was generated by the `v0.4.0` engine; `0.5.0-dev` is the
  baseline for the 0.5 line.

To re-stamp after a deliberate change, write the fragment first, then:

```bash
REGEN_STABILITY=1 pytest tests/test_result_stability.py -k regenerate
```

and commit the changed `corpus.json` in the same MR. Re-stamping re-blesses
whatever the engine emits, so the fragment is the record that a person decided the
old answer should go. At each release, bump `CURRENT_STAMP`, stamp the new
directory, and keep the previous one. Pre-1.0 this is a disclosure guarantee, not
a stability promise.

### Timing suite (pytest-benchmark)

`tests/benchmarks/bench_engine.py` times `schedule()` and `monte_carlo(runs=1000)` at
100 to 5,000 tasks. It is opt-in (the `bench_*.py` name is not collected by a bare
`pytest`) and asserts no budget; run it with
`pytest tests/benchmarks/bench_engine.py --benchmark-only`. CI stores its JSON as an
artifact from the `scheduler:post-test` job (its `scheduler:benchmarks` check).

### Performance benchmarks

The bench suite asserts hard time budgets. Run it before submitting a MR
that touches the engine:

```bash
pytest tests/test_bench.py -v
```

Expected output:

```
PASSED tests/test_bench.py::test_schedule_performance[100-tasks]
PASSED tests/test_bench.py::test_schedule_performance[500-tasks]
```

If either test fails, profile before investigating — a warm-up run is included
to exclude import-time costs, so a failure indicates a genuine algorithmic
regression.

### Patching engine internals in a test

`trueppm_scheduler.engine` is a package whose `__init__.py` re-exports every
name. A submodule that uses a helper or a `MAX_*` cap imports its own binding, so
`monkeypatch.setattr(engine, "_build_graph", spy)` replaces only the re-export
and the engine never sees it — usually without failing the test. Patch the
module that **calls** the helper or **reads** the constant: `monte_carlo()`
builds its graph in `engine.montecarlo.run`, so a spy goes on
`engine.montecarlo.run._build_graph`, not on `engine.graph`, where it is defined.
A name used by several modules (`_forward_pass` in both `engine.cpm` and
`engine.replay`) needs a patch on each. Each submodule's import block lists what
it reads. Then prove the patch takes: break the behavior it guards and watch the
test fail.

### History of the engine modules

The `engine/` modules were cut out of one `engine.py` in a single commit (#4550),
so each one is a new file to git. `git log --follow` stops at that commit, and so
does plain `git blame -C -C` for most of the code, as does ignoring the commit
via `.git-blame-ignore-revs`. To trace a line back to the `engine.py` commit that
wrote it, use the histogram diff:

```bash
git -c diff.algorithm=histogram blame -C -C src/trueppm_scheduler/engine/cpm.py
```

On `engine/cpm.py` that leaves 48 of 255 lines on the split commit (the module's
new docstring and imports), where plain `blame -C -C` leaves 240. For the
commits before the split, run `git log <split-commit>^ --
src/trueppm_scheduler/engine.py`; the split commit is the one listed in
`.git-blame-ignore-revs`.

## Linting and type checking

```bash
ruff check src tests    # lint
ruff format src tests   # format
mypy src                # strict type check
```

CI runs all three on every MR. Fixes must address root causes — do not use
`# type: ignore` or `# noqa` to silence errors.

## Interactive notebooks

The `notebooks/` directory contains Jupyter notebooks that serve as
executable documentation:

| Notebook | Topic |
|----------|-------|
| `01-cpm-quickstart.ipynb` | Project definition, CPM, float table, cycle detection |
| `02-monte-carlo.ipynb` | PERT estimates, Monte Carlo, P50/P80/P95 |
| `03-calendar-aware.ipynb` | Custom working weeks, holiday exceptions, lag |
| `04-performance-bench.ipynb` | Full-recompute benchmark, determinism check, bench target |

Run them locally:

```bash
pip install -e ".[dev]" jupyter matplotlib
jupyter notebook notebooks/
```

The `scheduler:notebooks` CI check (in the `scheduler:post-test` job) executes all notebooks with `jupyter nbconvert
--execute` to catch regressions. A notebook cell that raises an exception fails
the job.

## Adding a new notebook

1. Create `notebooks/0N-topic.ipynb` with a markdown header cell explaining
   the topic and install instructions.
2. Keep each cell self-contained — cells are run top-to-bottom by CI.
3. Avoid dependencies outside `trueppm-scheduler` and `matplotlib`
   (already installed in the CI image). Use a `try/import` guard for
   optional visualisation libraries.
4. Add a row to the table in `packages/website/src/content/docs/features/scheduler.md`.

## Project structure

```
packages/scheduler/
├── src/
│   └── trueppm_scheduler/
│       ├── __init__.py     # Public API exports
│       ├── models.py       # Data classes: Task, Dependency, Project, Calendar
│       ├── calendar.py     # working-day helpers (nth_working_day, working_day_count, ...)
│       ├── forecast.py     # forecast_velocity_delivery, forecast_throughput_delivery, ...
│       ├── graph_export.py # to_graph() and the GraphExport types
│       ├── summary_rollup.py # roll_up_summary()
│       ├── project.schema.json # JSON Schema of the project document (generated)
│       ├── _slots.py       # slots/pickle helper for the dataclasses
│       ├── engine/         # schedule(), monte_carlo(), CPM algorithms (a package, #4550)
│       │   ├── __init__.py #   re-exports every engine name; import from here
│       │   ├── errors.py, limits.py, results.py   # exceptions, MAX_* caps, result types
│       │   ├── calendar_math.py, milestones.py     # working-day math, milestone instants
│       │   ├── graph.py, digraph.py, summary.py, validate.py   # graph + cycles, summary expansion, input checks
│       │   ├── forward.py, backward.py, cpm.py     # CPM passes and floats; schedule()
│       │   ├── replay.py                           # milestone state kept for derive.py
│       │   └── montecarlo/                         # sampling, index, forward, run (monte_carlo())
│       ├── derive.py       # derive_value() explainability
│       └── cli.py          # CLI entry point (trueppm-scheduler command)
├── tests/
│   ├── test_engine.py      # Unit tests for schedule() and monte_carlo()
│   ├── test_bench.py       # Performance regression guard
│   └── conftest.py         # Shared fixtures
├── notebooks/              # Executable documentation (see above)
├── pyproject.toml
└── CONTRIBUTING.md         # This file
```

## Design constraints

1. **Zero Django dependency.** The scheduler must import and run in any Python
   environment without Django installed. Never import from `django` or
   `trueppm_api` inside `src/trueppm_scheduler/`.

2. **Pure data in, pure data out.** `schedule()` and `monte_carlo()` accept
   `Project` dataclasses and return `ScheduleResult` / `MonteCarloResult`
   dataclasses. No side effects, no I/O.

3. **Deterministic at a given seed.** Monte Carlo results are reproducible when
   `seed` is provided. Do not introduce sources of non-determinism outside the
   PERT sampler.

4. **Incremental results must match full recompute.** There is no incremental
   path today; `schedule()` always recomputes the whole project. If one lands
   (ADR-0027, #235), it must produce results identical to a full recompute,
   enforced by a randomized equivalence test.

## Commit and MR conventions

See the [Contributing guide](https://docs.trueppm.com/contributing/guide/) for
branch naming, commit format, and changelog fragments. The short version:

```bash
git checkout -b feat/scheduler-<topic>      # or fix/, docs/, perf/
# make changes
git commit -m "feat(scheduler): <description>"
# create changelog fragment: changelog.d/<issue>.<type>.md
```

### Release notes for library consumers

The `changelog.d/` fragment above feeds the **suite-wide** root `CHANGELOG.md`.
A change that is visible to PyPI consumers of `trueppm-scheduler` (public API,
engine behavior, CLI, validation, security) must **also** get an entry under
`## [Unreleased]` in this package's own [`CHANGELOG.md`](./CHANGELOG.md) — that
file is force-included into the wheel, so it is the changelog people see on
PyPI. Add a bullet under the matching `### Added / Changed / Fixed / Security`
heading; pure-internal refactors with no consumer-visible effect don't need one.

At release time `scripts/release.sh` rotates `[Unreleased]` into a dated
`## [<version>]` section automatically (and `scheduler:publish` refuses to
publish a tag whose version has no section), so the only manual step is writing
the bullet during the cycle.

### Keeping the README and docs pages honest about unreleased behavior

`README.md` is rendered on PyPI and read on `main`, and a user on the latest tag
reads the `main` copy. While `[Unreleased]` in [`CHANGELOG.md`](./CHANGELOG.md) is
non-empty, `main` describes behavior the latest tag does not have. Review checklist
for any MR that adds an `[Unreleased]` entry or edits the README or a library page
under `packages/website/src/content/docs/` (`embedding/`,
`features/scheduler-conventions.md`, `features/scheduler.md`,
`features/monte-carlo*.md`), where the README's reference material now lives:

- Every sentence, on the README or those pages, that states behavior absent at the latest **stable**
  `scheduler-v*` tag (today `scheduler-v0.4.0`) uses explicit future tense ("From
  0.5, X will ...") or sits under a `Ships in 0.X` note. A pre-release tag (`a`,
  `b`, `rc`) does **not** count as the latest tag: the page describes the latest
  stable release in present tense, and the note at the top of the README says which
  pre-release tags carry the "From 0.X" behavior and which `[Unreleased]` items no
  tag has yet (marked "unreleased"). The statement of the stable release stays in
  present tense and must be true at its tag. The README carries one `==` pin, the
  version in `pyproject.toml`, which `scripts/bump-readme-pins.sh` moves.
- Walk the `[Unreleased]` entries, and for each one `grep` the README and those pages
  for the name or number it changes (a default, a cap, an exported name, an error message).
  Check each hit against `git show scheduler-v<latest>:packages/scheduler/src/...`.
- When a version ships, the release sweep rewrites the "From 0.X" phrases back to
  present tense in the same MR that promotes the version.

All scheduler MRs require a green `scheduler:lint`, `scheduler:type-check`,
`scheduler:test`, and `scheduler:bench` pipeline.
