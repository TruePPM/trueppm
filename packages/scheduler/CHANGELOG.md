# Changelog

All notable changes to **trueppm-scheduler** are documented here.

This is the changelog for the standalone PyPI package only. The suite-wide
`CHANGELOG.md` at the monorepo root covers the API, web, and deployment
artifacts, which are not relevant to library consumers.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

While the package is in the `0.x` series (`Development Status :: 4 - Beta` from
0.4.0b1), the public API — the `__all__` surface of `trueppm_scheduler` — may
change between releases. Pin an exact version (e.g.
`trueppm-scheduler==0.4.0`).

## [Unreleased]

### Changed

- **`Task.planned_finish` is now a deadline**
  ([#804](https://gitlab.com/trueppm/trueppm/-/issues/804)). 0.4 accepted the field and
  ignored it. It now bounds the backward pass, so `total_float`, `late_start`,
  `late_finish`, `free_float`, `is_critical` and `critical_path` can change, and
  `total_float` can be negative. `is_critical` is `total_float <= 0` on unfinished work.
  Early dates, the project finish and Monte Carlo percentiles do not change.
  `ContributionKind` gains `DEADLINE`.
- **Breaking: a project document with an unknown key is refused**
  ([#5029](https://gitlab.com/trueppm/trueppm/-/issues/5029)). `Project`,
  `Dependency`, `Calendar` and `DateRange` `from_dict()` dropped a key they did not know,
  so a misspelled `lag` or `dep_type` gave a wrong schedule with no warning; only `Task`
  refused one. All five now raise `InvalidScheduleInput` and name the key. Remove your
  own extra keys (a comment, a holiday name) before you load a document. Everything
  `to_dict()` writes still loads.
- **Breaking: `derive_value(result=...)` refuses a result from another project**, or one
  computed from other task inputs, with `InvalidScheduleInput`, and one that does not hold
  the same task ids with `UnknownTaskError`
  ([#5025](https://gitlab.com/trueppm/trueppm/-/issues/5025)). It used to
  return that result's dates explained by this project's links. A changed link, calendar,
  `start_date` or `status_date`, and a project edited in place after `schedule()`, are
  still not detected: schedule again after any change.

### Added

- **Criticality index, schedule sensitivity index and cruciality**
  ([#4134](https://gitlab.com/trueppm/trueppm/-/issues/4134)).
  `MonteCarloResult.criticality_index` maps each unfinished task to the share of runs in
  which it is on the critical path, and each `TaskSensitivity` gains `criticality_index`,
  `ssi` and `cruciality`. `to_dict()` writes all of them. Seeded percentiles and the
  existing ranking are unchanged. A deadline does not make a task critical here.
- **`format_version` on the project document**, optional, and the constant
  `PROJECT_FORMAT_VERSION` (1)
  ([#5029](https://gitlab.com/trueppm/trueppm/-/issues/5029)). A document without
  the key is version 1; another version is refused. `to_dict()` does not write the key.

### Fixed

- **Parse errors name the field and the object it is on**
  ([#5028](https://gitlab.com/trueppm/trueppm/-/issues/5028)). A refused document
  now says `tasks[1] (id 'b'): optimistic_duration must be a number` or
  `missing required field 'start_date'`, where it said "Duration must be a number" or
  showed Python's own error text. `GraphExport.from_dict()` names the node or the edge and
  a missing key in the same way.
- Behavioral: `derive_value` now reports the right `calendar_days_added` for an SF
  successor term with zero or negative lag
  ([#5571](https://gitlab.com/trueppm/trueppm/-/issues/5571)). It was one day too
  high, counting the link's own extra day as a calendar snap. Dates and binding terms
  are unchanged.

## [0.5.0a3] - 2026-12-25

Upgrading from 0.4? The changes you have to act on are collected, with a before and an after, on the [upgrade guide](https://docs.trueppm.com/embedding/upgrade-from-0-4/).

### Changed

- **Breaking: some inputs that were accepted are now refused with
  `InvalidScheduleInput`** ([#5466](https://gitlab.com/trueppm/trueppm/-/issues/5466),
  [#5470](https://gitlab.com/trueppm/trueppm/-/issues/5470)):
  `velocity_band_dates(sprint_days=...)` must be an integer from 1 to 366 (`14.0` and
  `0` are refused); `next_working_day`, `previous_working_day`, `nth_working_day` and
  `working_day_count` refuse a `datetime` (pass `.date()`);
  `expand_summary_dependencies` takes `tasks` and `deps` only as a list or tuple; and a
  forecast history or sample must be a list, tuple or 1-D numpy array.

- **Breaking: every exported dataclass is now constructed by keyword only**
  ([#3788](https://gitlab.com/trueppm/trueppm/-/issues/3788)). `Task`, `Project`,
  `Calendar`, `Dependency`, `DateRange`, `MonteCarloResult` and the other 14
  dataclasses in `__all__` (the three cost types already were) are
  `kw_only=True`, and `MonteCarloResult.__init__` takes a leading `*`. `Task("t1",
  "Build", timedelta(days=5))` now raises `TypeError` instead of binding by
  position; write `Task(id="t1", name="Build", duration=timedelta(days=5))`.
  Positional order is therefore no longer part of the public contract, so fields
  can be added anywhere without re-binding a consumer's arguments. This lands
  before 1.0 because it cannot be made after it.

- An FF or SF link between tasks on two different calendars is now drawn
  (ADR-1574, #4639): the predecessor's calendar reads the anchor and the
  successor's calendar places the finish. A zero-lag link reaches the anchor in
  working time on the successor's calendar, and a lead counts back from there on
  the successor's calendar. Cross-calendar FF/SF links with zero lag or a lead
  can therefore finish earlier than before, which affects `schedule()`,
  `derive_value` and `monte_carlo`.

- Durations that cross a long calendar closure are laid out faster, with the same dates.

- Links that name a summary task are resolved to its leaf tasks faster in
  `find_cycle()`, `expand_summary_dependencies()` and `schedule()`, with the same dates.

- Chains of linked milestones on many different calendars are scheduled faster, with the
  same dates.

### Added

- `Project.children_map` (summary task id to direct child ids), appended as the
  last field. `schedule()`, `monte_carlo()` and `to_graph()` apply it through
  `expand_summary_dependencies` and return leaf rows only, matching a project you
  expanded yourself; `to_dict()`/`to_json()` write it only when set, and
  `from_dict()`/`from_json()` read it back. A key naming no task in `tasks` (an
  already-expanded project) raises `InvalidScheduleInput`, as do `derive_value()`
  on a project carrying the field and `perturb_task_duration()` on a summary id
  ([#4171](https://gitlab.com/trueppm/trueppm/-/issues/4171)).
- `Task.summary_at_day_end`, set by `roll_up_summary` on the row it returns: which
  edge of its day the summary's `early_finish` is. `False` (the start) only when
  every leaf finishing on that day is a start-of-day milestone; `None` on any other
  row, and then left out of `to_dict()`. A summary's zero duration with
  `milestone_at_day_end` `False` does not mean the start of the day
  ([#5442](https://gitlab.com/trueppm/trueppm/-/issues/5442)).

### Fixed

- A 100%-complete task with an `actual_start` on a non-working day and no
  `actual_finish` is now capped at the data date before the next working day too. It
  was laid out over its full duration, past the data date, so the project finish and
  `monte_carlo()` read late until a working day had passed
  ([#5441](https://gitlab.com/trueppm/trueppm/-/issues/5441)).
- `derive_value()` names the true cause of a completed task's dates. It cited
  `actual_start` or `actual_finish` for a date nobody recorded, labeled a finish
  computed from the duration `early_start`, and cited `project_finish` with the task's
  own date. An actual is now cited only when it is recorded; a computed date is
  `duration_from_early_start` or `full_duration_backoff`; a completed task's late
  finish cites its own `early_finish`. No date changes and no `ContributionKind` is
  added ([#5443](https://gitlab.com/trueppm/trueppm/-/issues/5443)).
- With more than one calendar, `monte_carlo()` percentiles (the project's and each
  target's) agree with the same quantile of `distribution`: at least that share of runs
  finish on or before the date, and less than that share plus one run strictly before
  it. A lagged milestone beside a crew on another calendar could move a P80 by days,
  and by 16 across a two-week closure. Single-calendar projects do not change
  ([#5440](https://gitlab.com/trueppm/trueppm/-/issues/5440)).
- `derive_value(..., result=result)` no longer reads the whole project on every call.
  The maps it needs are built on the first call and kept on `result`, so explaining
  every task of a schedule is no longer quadratic. They are reused only for the
  `project` object `schedule()` returned `result` for, and rebuilt when a task or link
  is added or removed or a list is replaced
  ([#5457](https://gitlab.com/trueppm/trueppm/-/issues/5457)).
- **The CLI's Monte Carlo summary no longer states what is false
  ([#5488](https://gitlab.com/trueppm/trueppm/-/issues/5488)).** "No task carries a
  three-point estimate" prints only when nothing is sampled. A collapsed result
  with sampled work (three-point or velocity) says that work does not move the
  finish only when the date is the CPM finish, and otherwise states both dates. The P50 caption
  says "later than the CPM finish" only when it is later. `schedule` prints the
  critical path as a list (`[A, B]`), since it is not one chain. The whole-days
  refusal now says a JSON duration or lag is a number of seconds, every
  `project.schema.json` property carries a description with its unit, and `--help`
  (also on `schedule` and `monte-carlo`) shows a sample project file.

## [0.5.0a2] - 2026-12-15

_No library-facing changes in this release._

## [0.5.0a1] - 2026-12-11

### Added

- **Cost percentiles from the Monte Carlo
  ([#4809](https://gitlab.com/trueppm/trueppm/-/issues/4809)).** `monte_carlo()` takes
  an opt-in `cost=CostModel(...)`, and `MonteCarloResult.cost` is then a `CostForecast`
  with P50/P80/P95 cost priced from the same runs as the dates: actual to date plus
  each open task's remaining working days x hours per day x units x hourly rate. It is
  not computable (`computable=False`, no percentiles, `missing_rate_count` set) when
  any assignee has no rate. A velocity task is priced by the sprint capacity it
  claims (each sprint's claimed points over its velocity x sprint length), not by its
  span, which includes waiting for capacity. It draws nothing from the random stream,
  so the dates do not move. `CostModel.validate(project)` runs the same checks up
  front. New exports: `CostAssignment`, `CostModel`, `CostForecast`.
- **A JSON Schema for the project document
  ([#4164](https://gitlab.com/trueppm/trueppm/-/issues/4164)).** Shipped in the wheel
  as `trueppm_scheduler/project.schema.json` (draft 2020-12), generated from
  `trueppm_scheduler.models`. It checks shape only; the engine's semantic rules (cycles,
  unknown task ids, calendar consistency, caps) are outside what a schema can express.
- **The conformance corpus is a release artifact
  ([#4165](https://gitlab.com/trueppm/trueppm/-/issues/4165)).** Each `scheduler-v*`
  release attaches the corpus as a tarball with a SHA-256. It certifies agreement with
  the reference engine, not correctness.

### Changed

- **The derivation vocabulary is published as enums
  ([#4291](https://gitlab.com/trueppm/trueppm/-/issues/4291)).**
  `DerivationContribution.kind` is a `ContributionKind`, `Derivation.quantity` a
  `Quantity`, `Derivation.pass_` a `DerivationPass`, and
  `DerivationContribution.dep_type` / `DrivingEdge.dep_type` / `GraphEdge.dep_type`
  a `DependencyType`.
  `Quantity` and `DependencyType` are now `StrEnum`s: a member compares equal to
  its value and `to_dict()` output is unchanged, but `str(DependencyType.FS)` and
  `str(Quantity.EARLY_START)` return the value (`"FS"`, `"early_start"`) rather
  than `"DependencyType.FS"` / `"Quantity.EARLY_START"`, and a member now equals
  the bare string (`DependencyType.FS == "FS"` is `True`).
- **`Task` docstring now ranks the start/finish vocabularies ([#3795](https://gitlab.com/trueppm/trueppm/-/issues/3795)).** Docstring only; no behavior change.
- **`MAX_DEPENDENCIES` and `MAX_EXPANDED_EDGES` raised from 100,000 to 250,000
  ([#3825](https://gitlab.com/trueppm/trueppm/-/issues/3825)).** A 50,000-task
  network at two links per task sat exactly on the old cap. The Rust/WASM validator
  mirrors the new `MAX_DEPENDENCIES`. `MAX_LAG_DELTA_CELLS` is unchanged.

### Added

- **Per-task completion percentiles: `monte_carlo(targets=[...])`
  ([#4135](https://gitlab.com/trueppm/trueppm/-/issues/4135)).**
  `result.targets` maps each requested task id to a `TargetForecast` with its own
  P50/P80/P95 and per-run distribution, read from the same per-run finishes the
  project finish is the maximum of, so a target is never later than the project at
  any level (a reading that would be shown later takes the project's). At most `MC_TARGET_CAP` (50) targets per call. Off by default. It draws nothing
  from the RNG, so seeded percentiles and the tornado ranking are unchanged.
  `TargetForecast.percentiles` is the extensible `dict[int, Percentile]` mapping,
  as `MonteCarloResult.percentiles` is (#4514).
- **`monte_carlo(return_samples=True)`
  ([#4166](https://gitlab.com/trueppm/trueppm/-/issues/4166)).**
  `result.samples` (a `MonteCarloSamples`) carries the `(runs, n_tasks)`
  duration (`float32` days) and early-finish (`int32` date ordinals) matrices and
  the task-id column order. Costs `runs x n_tasks x 8` bytes; refused above
  50,000,000 cells. Off by default, and no other result value changes.
- **Public working-day helpers in `trueppm_scheduler.calendar`
  ([#5009](https://gitlab.com/trueppm/trueppm/-/issues/5009)).**
  `working_day_count(start, finish, calendar)` (inclusive on both ends),
  `next_working_day` / `previous_working_day` (strictly after / before, or the day
  itself with `inclusive=True`) and `nth_working_day(start, n, calendar)` (the
  "add working days" rule that lays a duration onto a calendar) expose the
  engine's own walks, so an embedder stops re-deriving them with `date +
  timedelta` loops. All four are also exported from `trueppm_scheduler`.
  Scheduling results are unchanged.
- **`roll_up_summary(task_id, leaves, *, name=None)`
  ([#5010](https://gitlab.com/trueppm/trueppm/-/issues/5010)).** Derives a
  summary task's row from its scheduled leaves: earliest starts, latest
  finishes, the tightest leaf `total_float`, zero `free_float`, critical when any
  leaf is. Exported from `trueppm_scheduler`. Scheduling results are unchanged.
- **`WorkingDayCounter` and `collect_leaves` are public API
  ([#4158](https://gitlab.com/trueppm/trueppm/-/issues/4158)).** Both are
  exported from `trueppm_scheduler` and listed in `__all__`, with Google-style
  docstrings. The private `engine._WorkingDayCounter` and `engine._collect_leaves`
  names remain as aliases for one release. Scheduling results are unchanged. The
  API adopts the public names after 0.5 publishes (#4976).
- **`monte_carlo(deadline=...)` and the public `SimulationTimeExceeded`
  ([#4496](https://gitlab.com/trueppm/trueppm/-/issues/4496)).** `deadline` is a
  `time.monotonic()` timestamp; past it the simulation raises
  `SimulationTimeExceeded`, a `SimulationCapExceeded` subclass exported from
  `trueppm_scheduler`, so existing cap handlers keep catching it. It is checked at
  phase boundaries (before and after sampling, before each forward-pass chunk, before the
  distribution build, and before the sensitivity tornado), and with a deadline the forward pass runs in
  about eight chunks (`ceil(runs / 8)` runs each) so an overrun stops inside it. The
  split costs about 2x on the pass for large projects, and the result is unchanged. A project with a milestone or
  zero-base task on a non-working `actual_start` is chunked and checked the same way
  ([#5269](https://gitlab.com/trueppm/trueppm/-/issues/5269)).
  The default `None` sets no limit, and a run that finishes in time returns exactly
  what it would have without one.

### Changed

- **`monte_carlo()` builds `distribution` from the distinct finish days
  ([#5275](https://gitlab.com/trueppm/trueppm/-/issues/5275)).** One date
  conversion per distinct day instead of one per run, and no Python sort. At
  1,000,000 runs of a one-task project the call drops from about 0.47 s to 0.05 s.
  The list is unchanged: one date per run, sorted, for the result and for each
  target.
- **A start-to-start or start-to-finish link out of a task with
  `percent_complete` and no `actual_start` measures from where its remaining work
  resumes (`early_start`), not from the span start its elapsed days imply.** A
  longer task at the same percentage used to read an earlier start and pulled its
  successors, or the project finish, earlier. This reverses the 0.4.0 #4523
  reading, which measured these links from the derived span start for percent-only
  progress. It applies in `schedule()`, `monte_carlo()`, the WASM engine and the
  Gantt drag preview; the bar (`scheduled_start`) still shows the derived span.
  Record `actual_start` to measure the links from when the work began. Seeded
  results on such projects can change, and the 0.5.0-dev result-stability stamp
  is re-stamped for it. The private `trueppm_scheduler.engine` helpers
  `_elapsed_link_days`, `_window_start_bound` and `_mc_span_link` are removed
  ([#5182](https://gitlab.com/trueppm/trueppm/-/issues/5182)).

- **Velocity forecasting shares one team capacity per run
  ([#5011](https://gitlab.com/trueppm/trueppm/-/issues/5011),
  [#5012](https://gitlab.com/trueppm/trueppm/-/issues/5012), ADR-1412;
  experimental).** Each Monte Carlo run draws one per-sprint velocity vector that
  every SCRUM task with `story_points` consumes in topological order (ties by id),
  with fractional sprints instead of whole-sprint rounding per task. An in-progress
  story needs `story_points * (1 - percent_complete / 100)` points and no elapsed
  days are subtracted on this path. Seeded velocity forecasts move: chains of small
  stories finish earlier, parallel stories later, and bands widen.
  `MonteCarloResult.velocity_fallback_reasons` reports why a supplied history was
  not used, and `sprint_length_days <= 0` is refused with `InvalidScheduleInput`
  ([#5013](https://gitlab.com/trueppm/trueppm/-/issues/5013)).
- **The public dataclasses now use `slots=True`
  ([#4548](https://gitlab.com/trueppm/trueppm/-/issues/4548)).** `Task`,
  `Dependency`, `Calendar`, `Project`, `DateRange`, `Derivation`,
  `DerivationContribution`, `DrivingEdge`, `Percentile`, `TaskSensitivity`,
  `SummaryExpansion` and `CycleCheck` no longer carry a per-instance `__dict__`, so
  a project uses about 10% less memory and `schedule()` is faster. You can no longer
  attach ad-hoc attributes to an instance. Pickles written by earlier releases
  still load, and new ones keep the same field-dict format. `ScheduleResult` and
  `MonteCarloResult` are unchanged: `ScheduleResult` keeps a private replay cache
  on the instance, and there is one of each per run.
- **`monte_carlo(sensitivity_cap=...)` is documented as bounding output, not
  compute
  ([#4530](https://gitlab.com/trueppm/trueppm/-/issues/4530)).** Every task
  with a varying duration is still ranked; selecting the top N instead of sorting
  saves about 0.2% of the tornado's cost. No behavior changed.
- **`Project`, `ScheduleResult` and `MonteCarloResult` now have a summarizing
  `__repr__`
  ([#4547](https://gitlab.com/trueppm/trueppm/-/issues/4547)).** The repr shows
  counts, the finish date and a few ids, so printing a large project no longer
  emits megabytes. `eval(repr(x))` no longer round-trips for those three types;
  use `to_dict()` / `from_dict()` instead. `Task`, `Dependency` and the small
  value types are unchanged.
- **The project span limit is now measured along the longest dependency chain,
  not the sum of every task's duration
  ([#3830](https://gitlab.com/trueppm/trueppm/-/issues/3830)).** A wide project
  whose parallel work adds up to more than the span cap, but whose longest chain
  fits, is no longer refused. A new public constant, `MAX_PROJECT_WORK_DAYS`
  (3,660,000 working days, ten times the span cap), bounds total work and backs a
  new "Total project work" refusal, so hostile input is still rejected before an
  unbounded walk. The span refusal message now names the longest chain, a span
  the project actually has, instead of a sum it does not.
- **`CITATION.cff` and `paper.md` no longer carry placeholder ORCID or DOI
  values
  ([#3857](https://gitlab.com/trueppm/trueppm/-/issues/3857)).** The release
  script now bumps the citation version and date with each release.

- **`trueppm_scheduler.engine` is now a subpackage
  ([#4550](https://gitlab.com/trueppm/trueppm/-/issues/4550)).** `engine.py` is
  split into `engine/` (`errors`, `limits`, `results`, `calendar_math`,
  `milestones`, `graph`, `summary`, `validate`, `forward`, `backward`, `cpm`,
  `replay`, and `montecarlo/{sampling,index,forward,run}`) as a pure move:
  scheduling results do not change. Every import from `trueppm_scheduler`, and
  every `from trueppm_scheduler.engine import X` that worked on 0.4 (private
  helpers included), still works through re-exports in `engine/__init__.py` for
  the whole 0.5 line. Three things do change:
  - **Patches on engine internals.** `mock.patch` / `monkeypatch.setattr` on
    `trueppm_scheduler.engine.<helper>` or a module constant such as
    `MAX_DEPENDENCIES` replaces only the re-export, so it silently stops taking
    effect. Patch the submodule that calls the helper or reads the constant
    (`engine.validate.MAX_DEPENDENCIES`, `engine.montecarlo.run._build_graph`),
    which is not always the one that defines it, and patch each one that uses it.
  - **`__module__`.** Moved classes report their submodule:
    `ScheduleResult.__module__` is `trueppm_scheduler.engine.results`, and
    `repr`, Sphinx paths and file-path tooling keyed on
    `trueppm_scheduler/engine.py` follow.
  - **Pickles.** A result pickled by 0.4 still loads; one pickled by 0.5 names
    the new submodule and will not load on 0.4.

- **`monte_carlo()` now defaults to 10,000 runs, up from 1,000
  ([#4670](https://gitlab.com/trueppm/trueppm/-/issues/4670)).** The library
  default matches the CLI's `--runs` and the figure the docs quote. A caller that
  relied on the old default now does ten times the work and sees slightly different
  percentiles for an unseeded call; pass `runs=1_000` to keep the old behavior.
  This supersedes the 1,000 default ADR-0012 set to match the OSS cap.
- **`expand_summary_dependencies` refuses a `children_map` entry that names no task
  ([#4670](https://gitlab.com/trueppm/trueppm/-/issues/4670)).** A child id absent
  from `tasks` now raises `InvalidScheduleInput` naming the `children_map` entry,
  where a sparse task list used to expand silently over a phantom leaf. The check is
  skipped when `tasks` is empty. A task listed under two parents is still accepted.

### Fixed

- **`monte_carlo()` keeps its forward pass chunked when a milestone or zero-duration
  task is recorded as started on a non-working day
  ([#5269](https://gitlab.com/trueppm/trueppm/-/issues/5269)).** Such a project ran
  the pass as one block, which switched off the `deadline` check inside the pass,
  the sampled-duration replay above 32M cells and the velocity capacity chunk cap.
  The deferred per-run columns cost `runs x (2k + 1)` float64 for `k` such tasks,
  so their memory grows with runs, not with the chunk size. Seeded results are
  unchanged.
- **`monte_carlo()` checks its `deadline` before the distribution build
  ([#5021](https://gitlab.com/trueppm/trueppm/-/issues/5021)).** A one-task,
  2,000,000-run call with a 0.3 s deadline used to overshoot it about 3x. With the
  build from distinct days (#5275) it finishes in about 0.1 s. Peak memory at
  1,000,000 runs drops from about 179 MB to 123 MB. Seeded results are unchanged.
- **`derive_value(project, ..., result=...)` validates `project` as `schedule()`
  does ([#4837](https://gitlab.com/trueppm/trueppm/-/issues/4837)).** This applies
  whenever `result` is not the one `schedule()` returned for that very project
  object. A NaN `percent_complete` on a project with no zero-duration task, a
  non-list `tasks` or a non-timedelta `duration` used to return a value or leak a
  bare `TypeError`; each now raises `InvalidScheduleInput`. The trust is in the
  object `schedule()` returned, not its contents: a project changed after
  `schedule()` must be scheduled again before its result is passed in.
- **A Monte Carlo milestone reads its pre-start non-working actual start verbatim
  under an SF link ([#5261](https://gitlab.com/trueppm/trueppm/-/issues/5261)).**
  A live milestone that is the successor of an SF link takes no project-start floor,
  so `schedule()` shows one recorded as started on a Saturday before the project
  start on that Saturday. `monte_carlo()` left any actual on or before the start out
  of its verbatim-date map and snapped it to the Monday, so that milestone's
  `return_samples` early finish and its `targets` P50/P80/P95 were the Monday on a
  project with no uncertainty. The project percentiles were unaffected. The Rust/WASM
  engine does not simulate Monte Carlo, so it has no counterpart.
- A signed-off milestone's lagged successors no longer move when a completed
  predecessor's lag or recorded finish changes, for a caller that hands back the
  link instant (#5089). New `Task.milestone_link_on` (computed: the midnight a
  milestone's successors measure from) and `Task.live_link_on` (input: the
  previous run's `milestone_link_on`). On a milestone closed at the start of its
  recorded day the hand-back is used, clamped into that day and the non-working
  run before it, and no predecessor is read; `milestone_link_on` returns the
  hand-back unchanged, so a clamp a moved project start forced is undone when the
  start moves back. Both fields are omitted from
  `Task.to_dict()` when unset, so an existing document's hash is unchanged.
  Without a hand-back the #4690 reading is unchanged. Rust/WASM engine in step.
- **Recording a milestone the project start holds, on the day it is shown, no longer
  moves a milestone linked from it
  ([#5535](https://gitlab.com/trueppm/trueppm/-/issues/5535)).** Such a milestone is
  shown at the start of the first working day but links from the earlier point its
  predecessors gave it, which can be the *end* of a working day. A milestone linked from
  it with no lag, and with an SF link in so that no project start holds it, takes that
  edge. `live_link_on` carried only the midnight, so closing the first milestone moved
  the second from the end of one working day to the start of the next. New
  `Task.milestone_link_at_day_end` (computed) says which edge the midnight is read on;
  hand it back as `Task.live_link_at_day_end`. Both are omitted from `Task.to_dict()`
  when `False`, so an existing document's hash is unchanged, and leaving the hand-back
  out keeps the old reading. Recording only an `actual_start` there, and closing the
  milestone with nothing handed back once its predecessors are complete, moved it the
  same way when the link fell on the project start's own midnight; both now keep the
  edge. Monte Carlo and the Rust/WASM engine in step.
- **A data date after the project start floors work even on the start's own day
  ([#5184](https://gitlab.com/trueppm/trueppm/-/issues/5184)).** The data date is now
  compared with `Project.start_date` as a calendar date, before snapping. One after the
  start holds every live task on or after its next working day on the task's own
  calendar, an SF-linked task and a milestone's link instant included, and caps
  completed work with no recorded actuals there (#4539). 0.4.0 compared after snapping,
  so a data date that snapped to the project-start floor's own day (the days between
  the start and the data date not being working days on that calendar) was dropped: an
  SF-linked task could be laid out before the data date, and a completed task with no
  actuals after it. Results can move after upgrading: SF-linked work later, completed
  work and its successors earlier. A data date on or before the start still floors
  nothing (#4635). `monte_carlo()` and `derive_value()` apply the same rule.

- **A milestone shown at the project start no longer reads a day of free float that
  slipping it does not have ([#5227](https://gitlab.com/trueppm/trueppm/-/issues/5227)).**
  A milestone a lead links from before the project start is shown at the start of the
  first working day, and slipped a working day it is at the start of the next one. When
  a successor milestone already sat at that midnight as the end of the day before, held
  there by another link, the slip flips the successor to the start of the next day, so
  it moves; free float read the tie with the edge of the instant the milestone links
  from (the end of a day) instead of the edge it is shown at, and reported one more day
  than the forward pass gives. Both engines now read it with the shown edge, which is
  what the reference oracle already did.

- **Each task draws from its own random stream, so unrelated tasks no longer move
  each other's draws ([#5020](https://gitlab.com/trueppm/trueppm/-/issues/5020)).**
  `monte_carlo()` drew every task's durations from one seeded stream in turn, so a
  task's draws depended on every task sampled before it: giving task `a` an estimate
  changed task `z`'s draws under the same seed, and a seeded what-if compared two
  independent samples rather than a paired difference, so a small change could come
  out with the wrong sign. Each task now draws from a stream keyed by one value taken
  from the seed and by its id, so its draws depend only on the seed, its id and its
  own inputs; adding, removing or re-estimating another task leaves them
  bit-identical. A completed task no longer draws at all.
  **Seeded results move once on upgrade:** every seeded P50/P80/P95, distribution
  and sensitivity index changes, and a seeded baseline recorded on an earlier
  version will not reproduce. Unseeded runs are statistically unchanged.

- **A velocity what-if shares its random draws with the current forecast
  ([#4910](https://gitlab.com/trueppm/trueppm/-/issues/4910)).** The shared-capacity
  horizon is sized from the backlog's story points, and each run's sprint velocities
  were drawn row by row at that width, so a what-if that moved the points re-dealt every
  run's draws and a seeded pull-in could land a band later than current. Capacity is
  now drawn sprint-major in fixed 64-run blocks, so a run's first `k` sprints are the
  same draws at any horizon. Seeded velocity percentiles move once; the distribution
  does not.

- **A progress-derived start near `date.min` is refused, not a crash
  ([#5190](https://gitlab.com/trueppm/trueppm/-/issues/5190)).** `schedule()` raised
  a bare `OverflowError` for a started task with no `actual_start` (for example 50%
  complete with `zero_remaining`) on a project starting at `date.min`, because its
  start is walked back from its placement. Validation now raises
  `InvalidScheduleInput` for a start that close to `date.min` whenever such a task
  exists, with the same span x 7 + one scan estimate as the `date.max` guard; the
  WASM engine refuses the same inputs. Projects with no such task are unaffected.
- **A start-of-day milestone's `total_float` equals the working days from its
  `early_start` to its `late_start`
  ([#4528](https://gitlab.com/trueppm/trueppm/-/issues/4528)).** When its float
  ran to a non-working midnight (weekends and holidays, reached through a
  calendar-day lag, the data date or a non-working `actual_start`), its
  `late_start` / `late_finish` were shown on the working day before that
  midnight (the Friday, across a weekend), one working day short of the float.
  They are now shown on the next working day after it (the Monday), unless that
  day is past `project_finish`. `total_float` itself is unchanged.

  That late start is the latest the milestone can start in working time *when
  the milestone itself is held there*. When its predecessor is what places it on
  that day, `project_finish` can still move. In `P -SS-> M -FS+3cd-> S`, with a
  base finish of Tue 2027-03-16, holding `M` on Mon 03-15 with `planned_start`
  leaves the finish where it is, but holding `P` on Mon 03-15, so that the SS
  link puts `M` at Mon 00:00, moves `S` to Thu 03-18 and the finish by two
  working days. Whether lag counts calendar or working days is a separate open
  decision ([#2535](https://gitlab.com/trueppm/trueppm/-/issues/2535)) that this
  fix does not settle.

- **The CLI's human-readable output escapes control, bidi and zero-width
  characters
  ([#4718](https://gitlab.com/trueppm/trueppm/-/issues/4718)).** A task name or
  other project string can no longer reorder, hide or forge a line of
  `trueppm-scheduler schedule` / `monte-carlo` text output, nor smuggle a terminal
  escape sequence. Lone surrogates are escaped too. `--json` output is unchanged;
  it was already JSON-escaped.
- **`CyclicDependencyError` reports a canonical, escaped, bounded cycle
  ([#4729](https://gitlab.com/trueppm/trueppm/-/issues/4729)).** `.cycle` (and
  `find_cycle`) is now the full canonical path: the shortest cycle through the
  smallest id of the smallest non-trivial strongly connected component, starting
  at that id and repeating it at the end, whatever the input order. The message
  `repr()`-escapes ids and lists at most 10, then `... (+M more)`. A caller that
  parsed the old message text, or relied on a particular rotation of `.cycle`,
  sees different output.

- **`MAX_PROJECT_WORK_DAYS` is now exported from `trueppm_scheduler`
  ([#5022](https://gitlab.com/trueppm/trueppm/-/issues/5022)).** The constant was
  documented as public, but only `trueppm_scheduler.engine` had it, so
  `from trueppm_scheduler import MAX_PROJECT_WORK_DAYS` raised `ImportError`. It is
  now imported at the package root and listed in `__all__`; its value is unchanged.

- **The elapsed portion of an in-progress task is now computed exactly
  ([#5034](https://gitlab.com/trueppm/trueppm/-/issues/5034)).** It was
  `int(duration * pct / 100.0)`, which floors a day short on some fractional
  percents: a 375-day task at 18.4% counted 68 elapsed days instead of 69. It is
  now exact rational arithmetic on `x = duration × P / 100`, with `P` the decimal
  the percentage prints as (its `repr`): the nearest whole day when `x` is within
  1e-9 days of it, else `floor(x)`, capped at `duration − 1` below 100%. The
  tolerance keeps `100 × k / n` percents (`11.11111111111111` for 1 of 9 days,
  `83.33333333333333` for 5 of 6) at exactly `k` elapsed days. It applies in
  `schedule()`, `monte_carlo()` and `perturb_task_duration`. Whole-number
  percents schedule exactly as before, and a percentage below 100 still leaves at
  least one remaining working day.

- **The Rust/WASM engine now parses `percent_complete` to the same double as
  Python ([#5015](https://gitlab.com/trueppm/trueppm/-/issues/5015)).** Its JSON
  parser was not correctly rounded, so `99.99999999999999` was read as `100.0`
  (the task pinned as complete) and `12.820512820512821` one ULP low (a 39-day
  task finishing a day later than in Python). Both engines also apply the exact
  rule above, so the same JSON schedules identically in each. Enabling
  `serde_json`'s `float_roundtrip` and the exact rule grow the release wasm
  bundle from 340,959 to 372,873 bytes (+31,914 raw; gzip -9 144,657 to 157,202, +12,545;
  `float_roundtrip` alone is +25,861 raw); the engine is frozen and wired into
  no client (ADR-0015), so no shipped bundle grows.

- **`expand_summary_dependencies` and `find_cycle` validate `children_map` as a whole
  ([#5014](https://gitlab.com/trueppm/trueppm/-/issues/5014),
  [#5018](https://gitlab.com/trueppm/trueppm/-/issues/5018),
  [#5019](https://gitlab.com/trueppm/trueppm/-/issues/5019)).** A cyclic
  `children_map` now raises `InvalidScheduleInput` even when no link touches it; it
  used to be accepted and the tasks in the cycle silently dropped. Two links on the
  same pair of plain tasks are now refused with `schedule()`'s "Duplicate
  dependency" error whether or not `children_map` is empty; with a non-empty map
  they used to merge into one edge. Links that expand from a summary onto the same
  pair still merge by largest lag. With an empty `children_map` the result's lists
  are now fresh copies rather than the ones you passed in. A summary expansion
  past `MAX_EXPANDED_EDGES` is refused from leaf counts before any leaf list is
  built: a 6,000-deep chain took 11 to 18 s and about 490 MB to refuse and now
  takes milliseconds. The limit is an upper bound, and the error says so. The cross-product
  bound now sums root-to-leaf path counts rather than distinct-leaf counts, so a
  diamond `children_map` whose summed products pass the limit can be refused where
  it was previously accepted; forest-shaped WBS maps are unaffected.

- **`GraphExport` loading is bounded
  ([#5016](https://gitlab.com/trueppm/trueppm/-/issues/5016)).** The duplicate-id
  check is linear (a 40,000-node document took 10 s to refuse), `from_dict` refuses
  more than `MAX_DEPENDENCIES` nodes or edges before parsing any, and `from_json`
  raises `InvalidScheduleInput` for deeply nested JSON instead of `RecursionError`.
  The loader also now refuses a float `format_version`, duplicate JSON keys, and
  keys the format does not define.

- **A closed milestone whose `actual_start` and `actual_finish` differ is now
  shown on its `actual_finish` day
  ([#4458](https://gitlab.com/trueppm/trueppm/-/issues/4458)).** Its successors
  already linked from `actual_finish`, but its `early_start`, `scheduled_start`
  and `late_start` still named `actual_start`, so the milestone was shown on one
  day and linked from another. All three now name `actual_finish`, in both the
  Python and Rust/WASM engines; `early_finish`, `late_finish` and every
  successor's dates do not change.

- **`expand_summary_dependencies` now raises `CyclicDependencyError` for a link
  between a summary task and its own descendant, instead of silently rewriting it
  ([#4705](https://gitlab.com/trueppm/trueppm/-/issues/4705),
  [#4538](https://gitlab.com/trueppm/trueppm/-/issues/4538)).** A link whose
  endpoints share a leaf (a summary linked to itself, to one of its own
  descendants, or from one; two summaries holding a common leaf) is what
  `find_cycle` reports as a cycle, but the expansion skipped the self-loop it
  produces. Depending on the shape it dropped the link, invented an order between
  sibling tasks (`S{a, b} → a` scheduled as `b → a`), or `schedule()` later raised a
  cycle through two leaves nobody had linked. **A caller that passed such links in
  without running `find_cycle` first, and got a silently reordered or unconstrained
  schedule, now gets `CyclicDependencyError`.** Its `.cycle` names the source link
  as `[predecessor, successor, predecessor]`, or `[id, id]` for a link to itself.
  The exception is a Start-to-Start or Start-to-Finish link *from* a summary: the
  ADR-0370 check runs first and raises `InvalidScheduleInput`, as it already did.
- **A zero-duration task with a small estimate no longer costs a full working day
  in Monte Carlo, and seeded results for such tasks change.** A 0-day task with a
  `(0, 0, 1)` estimate, mean 1/6 day and mode 0, was floored at one working day in
  every run, so P50 moved a working day past the CPM finish. A run whose draw is under
  half a day now rounds away: it is the instant `schedule()` places, links and lags
  included, and hands no fraction on to the work after it, so P50 stays on the CPM
  finish. Three 0.2-day draws in a chain therefore cost nothing, although they add
  up to 0.6 of a day of work. A larger draw is simulated as work: with no recorded
  start, the same as a task of that length with the same link. A started
  zero-duration task can differ from a started real task. This applies to any
  zero-duration task with a sampled duration, including story points on the velocity
  path, though velocity draws measured no change because they are work-sized. Tasks
  with a duration of one day or more and zero-duration tasks with no estimate or
  velocity signal are unchanged
  ([#4698](https://gitlab.com/trueppm/trueppm/-/issues/4698)).

  Known limit. On a network with FF or SF links a work-sized draw can back-solve a
  start, so a run can finish before the CPM finish
  ([#4822](https://gitlab.com/trueppm/trueppm/-/issues/4822)).

- **Monte Carlo reads a finish on a completed milestone at the edge of the day
  `schedule()` gives it, and seeded sensitivity indices change.** A closed
  milestone stays an instant on the edge of its day it had while open. It sits at
  the start of that day when nothing precedes it, when work that finished on an
  earlier day placed it, or when an open predecessor precedes it, unless it was last
  shown at the end of its day (`live_day_end_on`). Monte Carlo ranked every
  completed task as work ending at the end of its day, so a deterministic project
  finishing on such a milestone reported `p50_at_day_start`/`p80_at_day_start`/
  `p95_at_day_start` as `False`, one working day after the CPM finish, which
  `schedule()` reads as the start of the day. Each run is now ranked at the
  milestone's instant, and the percentile reads as the start of the day exactly
  when `schedule()` does. A project with no spread keeps its percentile dates. A task's
  `sensitivity` index can change in a project with such a milestone, because the
  runs it no longer finishes are now ranked by the work that does
  ([#4601](https://gitlab.com/trueppm/trueppm/-/issues/4601)).

- **Monte Carlo shows a fractional finish on the day it ends in, and seeded
  percentiles move.** Sampled durations are
  continuous, but each run's finish was mapped to a day by rounding to the nearest
  integer, half to even. Work ending 0.3 of the way into a Monday counted as
  finishing the Friday before, so a 10-day task estimated `(10, 10, 11)` reported
  P50 and P80 on the CPM finish although no run finished there. A finish is now on
  `ceil(offset) - 1` and a start on `floor(offset)`. Lagged links read the same
  day and carry the fraction while the lag lands in working time. A milestone after
  fractional work sits at that point in working time, so a milestone on a path
  neither adds nor drops time. A run with no spread still lands exactly on the CPM
  finish. A zero-duration task with an estimate is exempt: its draws under half a
  day still round away (above). Seeded P50/P80/P95 move. On FS/SS networks no
  percentile lands before the CPM finish; most move one working day later, lagged
  links can move them up to four working days later, and in a few lagged cases a
  percentile moves one working day earlier, because the nearest-day reading could
  lose or add a day at each lagged link (measured over 1,000 seeded random
  networks). On FF/SF networks a percentile can also move earlier. A percentile
  interpolated between
  two whole-day positions is now read on the later day, where exact midpoints used
  to round half to even. See the amendment to ADR-1245
  ([#4697](https://gitlab.com/trueppm/trueppm/-/issues/4697)).

- **`perturb_task_duration` no longer completes a task, and its results change.**
  A pull-in that used up a task's remaining work set `actual_finish` and
  `percent_complete=100` and could move `actual_start`, which cut the task off
  from its predecessors: the critical path fell to its successors, and the Monte
  Carlo bands could move further than the pull-in (P80 by 4 working days on a
  1-day pull-in) because the predecessors' risk dropped out. A zero or negative
  delta on a started milestone did the same. The task now stays open with
  `duration`, `percent_complete`, `actual_start` and `actual_finish` as they
  were and the new `Task.zero_remaining` set (ADR-1474): it is placed as an
  instant, so with no lag on finish-to-start or finish-to-finish links out of it
  the CPM finish moves by the days pulled in, and its start-to-start and
  start-to-finish links keep measuring from its recorded `actual_start`, or its
  instant when none is recorded, so a bigger pull-in never finishes later than a smaller
  one on any link type. Its three-point estimate moves by the delta like any
  other shift. This reverses the completion behavior added with the #4432 fix. A
  zero delta now returns every task unchanged
  ([#4536](https://gitlab.com/trueppm/trueppm/-/issues/4536),
  [#4819](https://gitlab.com/trueppm/trueppm/-/issues/4819)).

- **`Task.zero_remaining`**, a new input (appended last to `Task`): open work
  with no remaining work, while `duration` and `percent_complete` still describe
  the work done. Placed as an instant like a milestone; FS/FF links measure from
  that instant and SS/SF links from the recorded `actual_start`, or from the
  instant when none is recorded. `to_dict()` emits it only when `True` (as the Rust engine does), so a
  network that never sets it serializes exactly as before; only a document that
  sets it needs an engine that knows the key (ADR-1474,
  [#4819](https://gitlab.com/trueppm/trueppm/-/issues/4819)).

- **A what-if pull-in no longer moves a sprint-delivered task's bands later at exhaustion.** When a
  pull-in used up the remaining work of a started velocity-sampled task, a band could
  step backward as the pull-in grew (P80 from -10 to -6 working days on a 10-day task
  at 40% with 40 points) or land later than the current forecast. The what-if now moves
  the remaining story points by the pulled-in days at the team's mean pace (ADR-1412),
  so a bigger pull-in does not land a band later than the last pull-in that leaves work
  open. A task whose points reach zero stays on velocity with no sprint work left: it
  is sampled at its remaining duration, never from its three-point estimate, which
  had landed P95 later than no pull-in at all
  ([#4909](https://gitlab.com/trueppm/trueppm/-/issues/4909)). At exhaustion the bands can move further than
  the days pulled in ([#4820](https://gitlab.com/trueppm/trueppm/-/issues/4820)).

## [0.4.0] - 2026-10-31

### Fixed

- A task linked into a live milestone whose recorded `actual_start` falls on a
  non-working day no longer reports a working day less total float than it can
  spend (and is no longer marked critical because of it). The backward pass
  capped the milestone's reference at the last day the link's reading would
  show by `project_finish`, below the recorded start that holds the milestone
  in place ([#4677](https://gitlab.com/trueppm/trueppm/-/issues/4677)).

## [0.4.0rc2] - 2026-10-26

### Fixed

- A `status_date` at or before `Project.start_date` no longer moves any task, and
  neither does a `planned_start` (SNET) at or before the start on a task with no SF
  link. A milestone with no predecessors, a completed milestone with no actuals
  and a pre-start SNET, or a milestone with a pre-start SNET used to measure its
  successors' lags from that earlier date, so a future-start project scheduled
  with today as its data date finished up to (start - today) days early. Results
  can therefore move later after upgrading, and some can move earlier: a milestone
  a lead places before the start is no longer held at a pre-start data date or
  SNET. On an SF-linked task a pre-start data date is now ignored too, while its
  SNET is kept wherever it falls. `monte_carlo()` and `derive_value()` apply the
  same rule ([#4635](https://gitlab.com/trueppm/trueppm/-/issues/4635)).
- A completed milestone that follows work and was closed on a day its own
  calendar does not work is now shown at the end of that day
  (`milestone_at_day_end=True`), the edge it had live. It was shown at the start
  of the day while `project_finish` was seeded from its end, so a task beside it
  could report total float that, spent, moved the shown finish. On the run that
  closes it, successor dates are unchanged. A caller that hands
  `milestone_at_day_end` back as `live_day_end_on` now freezes that edge, so
  reopening a predecessor no longer pulls the milestone's successors a day
  earlier ([#4641](https://gitlab.com/trueppm/trueppm/-/issues/4641)).

## [0.4.0rc1] - 2026-10-20

_No library-facing changes in this release._

## [0.4.0b9] - 2026-10-18

### Changed

- **Advance notice: `trueppm_scheduler.engine` will become a subpackage in 0.5
  (#4550, #4551).** No code changes in this release. In 0.5, `engine.py` will be
  split into an `engine/` subpackage as a pure move. Top-level
  `trueppm_scheduler` imports and every `from trueppm_scheduler.engine import X`
  that works today will keep working through re-exports. A `mock.patch` or
  `monkeypatch.setattr` aimed at an engine internal or module constant (for
  example `trueppm_scheduler.engine.MAX_DEPENDENCIES`) will silently stop
  taking effect, and must be repointed at the defining submodule. Pickles
  written by 0.5 will not load on 0.4. See the README's "API stability and
  versioning" section.

- **`MonteCarloResult` stores its levels in `percentiles` (#4514).** The
  confidence levels now live in `percentiles: dict[int, Percentile]` (new
  exported frozen `Percentile(date, at_day_start)`), and `p50`/`p80`/`p95` and
  `p50_at_day_start`/`p80_at_day_start`/`p95_at_day_start` are read-only
  properties over it. Reads, `to_dict()` and construction with the
  `p50`/`p80`/`p95` keywords or positionally are unchanged; `percentiles=` is a
  new keyword-only alternative. Not backward compatible: `dataclasses.fields()`
  no longer lists the `p*` fields, and assigning to `mc.p50` etc. now raises
  `AttributeError` (assign `mc.percentiles[50] = Percentile(...)` instead).
  `dataclasses.replace(mc, p50=...)` raises `TypeError` for the same reason,
  `repr()` and `==` now key off `percentiles`, and `percentiles=` must contain
  levels 50, 80 and 95 (extra levels are kept; `to_dict()` ignores them).
- **An unknown per-task calendar id is now refused (#4516).** When
  `Project.calendars` is non-empty, a `Task.calendar_id` that names no entry in
  it raises `InvalidScheduleInput` from `schedule()`, `monte_carlo()` and
  `derive_value()` (including with a precomputed `result`). It used to fall back
  silently to `Project.calendar`, so a typo or a dropped registry entry produced
  a plausible schedule on the wrong working week. With no registry (`None` or
  empty) a set `calendar_id` is still ignored and the task uses
  `Project.calendar`. Input that this version refuses was previously accepted.

### Fixed

- **Zero-point sprints are now part of the velocity sample set (#4535).**
  `monte_carlo()` dropped every `Project.velocity_samples` entry equal to zero
  before bootstrapping a `DeliveryMode.SCRUM` task's sprints-to-completion, so
  `[20, 0, 0, 0]` forecast exactly like `[20]`. Zero samples are now drawn like
  any other observation, which moves P50/P80/P95 later for a team with lean
  sprints. `None` and negative samples are still skipped, and a history whose
  samples are all zero still falls back to the task's deterministic `duration`.

- **`derive_value()` no longer replays the CPM passes on a project with a
  milestone (#4524).** Any zero-duration task made every derivation re-run a
  full forward and backward pass plus a graph rebuild to recover the milestone
  instants — ~140x slower at 10k tasks (1.5 ms → 205 ms with a precomputed
  result, measured). `schedule()` now attaches that pass state to the
  `ScheduleResult` it returns as a private, non-field attribute, and
  `derive_value()` reads it when given that result for the same `Project`
  object (or when it schedules the project itself). Derivations are identical;
  a result built any other way — by hand, deserialized, or paired with a
  different `Project` object, including an equal copy — still takes the replay.
  The public `ScheduleResult` fields, equality and `to_dict()` are unchanged.

- **A start-to-start or start-to-finish lag out of an in-progress task is no
  longer re-added on every status update (#4523).** The link measured from the
  task's `early_start` — for in-progress work the start of its *remaining* work,
  floored at the data date — so `A -SS+10d-> B` with `A` started 03-02 put `B`
  on 03-16 at a 03-04 data date and on 03-18 two days later, with nothing else
  changed. SS and SF successors now measure from when the task started, in
  `schedule()`, `monte_carlo()` and `derive_value()` alike: its `actual_start`
  when one is recorded, else its derived `scheduled_start` (ADR-0752). A link
  from a recorded start sets no late date and no free-float limit on the task
  (its start cannot slip); a link from a derived start keeps its bound, moved
  onto the remaining-work window. The recorded start applies at any
  `percent_complete`, including 0%: a task just moved to in progress, whose
  bar still starts at its `early_start`, now has its SS/SF links measured from
  its `actual_start`. FS/FF links, tasks with neither an `actual_start` nor
  elapsed work, completed tasks and milestones are unchanged. Floats change for
  in-progress tasks with SS/SF successors (ADR-0132 §2a).

- **Closing a milestone no longer slips its successors a working day (#4433).**
  A completed zero-duration task with recorded actuals (`actual_finish`, or
  `actual_start`) was laid out as ordinary work ending at the end of its day,
  so every finish-to-start successor — and the project finish — landed one
  working day later than after the same milestone live, or completed with no
  actuals (#4343). It now stays an instant on its `actual_finish` day (else its
  `actual_start` day), shown and linked from that day, at the edge of the day
  it had live: the end when work finishing that day placed it, the start
  when nothing precedes it or a floor (data date, `planned_start`) held it —
  which work counts is narrowed by the #4525 entry below
  (`milestone_at_day_end` is now `True` for a closed milestone on the end edge,
  where it was always `False` for one pinned by actuals). A `planned_start` no longer
  binds once actuals are recorded. `monte_carlo` inherits the same placement,
  and the Rust/WASM engine mirrors it.
- **No change to open work moves a closed milestone (#4525).** The #4433 edge was
  read from every predecessor's current forecast, so a milestone signed off while
  a predecessor was still open moved its successors a working day whenever that
  work's forecast changed, and a longer predecessor could finish an FS-only
  schedule earlier. The edge is now read from completed predecessors, plus a new
  optional input, `Task.live_day_end_on`: the day your previous live run showed
  the milestone at the end of (`early_finish` where `milestone_at_day_end` was
  `True`). Pass it back and a milestone closed on its forecast day keeps its edge
  while work behind it is still open; once every predecessor is complete the
  completed work decides. Leave it `None` and open work reads as not having
  placed it. The Rust/WASM engine accepts and honors the same key.
- **`monte_carlo()` no longer reports P50/P80/P95 before `schedule()` under
  per-task calendars (#4429).** A task on a calendar sparser than its successor's
  (a four-day week, Monday-only, a long shutdown exception) spans more than its
  duration in working days of the denser calendar, but every calendar's
  working-day index was sized by one sum of working-day durations. The successor
  ran past its index end and was silently clamped to the last indexed date, so
  even a zero-variance simulation forecast a finish days to months early. The
  index is now sized from a calendar-date bound (a serial walk over each task's
  own calendar). Every Monte Carlo index lookup that used to clamp a
  past-the-end offset or date onto the last indexed day — lag deltas, ES floors,
  verbatim actuals, milestone lookups, the multi-calendar reference ruler and the
  finish read-out — now raises `InvalidScheduleInput` instead.
- **`expand_summary_dependencies` no longer depends on dependency list order
  (#4434).** When two links expanded onto the same leaf pair — `A → C` plus
  `S(A, B) → C` with a 7-day lag — the first one listed was kept and the other
  silently dropped, so the binding summary lag was lost whenever the leaf link
  came first. Same-type collisions now keep the largest (most binding) lag;
  collisions of different dependency types raise `InvalidScheduleInput` naming
  both source links, since one edge per pair cannot represent both.
- **A start-to-finish link into a milestone no longer overstates its
  predecessor's float (#4431).** #4344 capped the latest instant a milestone may
  take for its finish-to-start and start-to-start predecessors, but an SF
  predecessor still inverted against the uncapped instant. Where that instant
  would show the milestone past `project_finish` — a milestone on its own
  calendar that does not work the finish day, or a completed task with a weekend
  `actual_finish` — the SF predecessor reported one working day too much
  `total_float`, slipping it by that float moved the finish, and a critical
  milestone could have a non-critical sole driver. Fixed in the Python engine and
  the Rust/WASM engine alike.
- **`perturb_task_duration` on an in-progress task now shifts remaining work
  only (#4432).** It shifted `duration` while holding `percent_complete`, so the
  elapsed share `floor(duration * pct / 100)` grew or shrank with the shift and
  absorbed part of the delta. A `+1` day slip on a critical 50%-complete task
  moved the finish by zero, and `-N` and `+N` were not mirror images.
  `percent_complete` is now rescaled so the elapsed working days stay constant,
  and a critical task slipped or pulled in by `N` days moves the CPM finish and
  the Monte Carlo bands by `N` working days (on links with no lag; a lag counted
  in calendar days can gain or lose weekend days). The duration never drops below the
  elapsed days. A pull-in that consumes all remaining work (or more) returns the
  task at 100% with `actual_finish` set to the working day before its remaining
  work would have started in the unperturbed schedule. `actual_start` is clamped
  to that day if it was later. With no lag, the finish therefore moves earlier by exactly the
  remaining working days; it is never laid out later from `actual_start` or the
  project start.
- **`perturb_task_duration` now refuses a completed task (#4515).** A task with
  an `actual_finish`, or at 100% complete, is pinned by its actuals, so shifting
  its duration moved neither `schedule()` nor `monte_carlo()` and the what-if
  read as a zero-impact answer for a change that was never applied. The function
  now raises `InvalidScheduleInput` instead of returning an unperturbed project,
  the same refusal an unknown task id already gets.

## [0.4.0b8] - 2026-10-15

### Fixed

- **A weekend project finish no longer costs milestone predecessors a day of
  float (#4344).** When `project_finish` was a non-working day (a completed task
  with a Saturday or Sunday `actual_finish`), a milestone reached by a
  finish-to-start link was capped at the start of the last working day before
  the finish instead of its end. The milestone and every FS/SS predecessor
  reported one working day less `total_float`, so a task with one day of float
  was `is_critical` and listed in `critical_path`.
- **A milestone's predecessors no longer lose free float to a successor that
  started on a non-working day (#4345).** #4332 made free float read a work
  successor's Saturday `actual_start` at the next working day, but the
  computation of how far a milestone may move before that successor moves still
  read the raw Saturday. The milestone's stretch ended early, so a predecessor
  whose free float is bounded through the milestone reported less `free_float`
  than it can slip (one working day across a plain weekend). Both now read the
  same working-day start. The Rust/WASM engine matches.
- **A completed task with no actuals no longer inflates its predecessors' float
  (#4343).** A task with `percent_complete >= 100` and neither `actual_start`
  nor `actual_finish` was placed after its predecessors by the forward pass but
  treated as out of the network by the backward pass, free float, `monte_carlo`
  and `derive_value`. Its predecessors' `total_float` was measured as if it
  were not there while their dates were not, so a task that drove the finish
  could report float and drop out of `critical_path`, Monte Carlo pinned the
  task at a position that in fact moved with its predecessors, and
  `derive_value` cited a predecessor's constraint as `project_start`. Every
  completed task is now pinned in the forward pass too: with no actuals it is
  laid out at full duration from the project start, or from its
  `planned_start` when later, and no predecessor moves it — it still drives its
  successors. A completed milestone with no actuals stays an instant at the
  start of its pinned day (`milestone_at_day_end` False), so an FS successor
  starts that same day, as after a live milestone. **Behavior change:** such a
  task's `early_start`/`early_finish` move earlier when a predecessor was holding
  it later; one already at the project start or its `planned_start` does not
  move. The Rust/WASM engine matches.

## [0.4.0b7] - 2026-10-09

### Fixed

- **A predecessor is no longer reported as driving a task that started on a
  non-working day (#4332).** An in-progress task's recorded `actual_start` is
  kept verbatim, so it can sit on a Saturday. Free float inverted each link from
  that raw Saturday, so a start-to-start predecessor whose link reached only the
  Friday before read zero slack and was listed in `driving_edges`, although the
  actual start held the task and the predecessor could slip to Monday without
  moving its work. Free float and `driving_edges` now read such a start at the
  next working day, the position `total_float` already used. The Rust/WASM
  engine and `derive_value`'s free-float explanation match.
- **A link that does not bind a task no longer moves it to the project start
  (#4220).** Since #4218 a task whose links are all SF can be placed before the
  project start, but any FS, SS or FF link on it restored the project-start
  floor, even one asking for an earlier date than the SF link. Adding such a
  link, shortening an SF lag, or moving an SF predecessor earlier could move the
  task later. A task's project-start floor is now the earlier of the project
  start and its SF placement: a task with an SF link is not held back by the
  project start, so a binding FS, SS or FF lead on it may also place it there,
  while a task with no SF link keeps the floor. Monte Carlo, the Rust/WASM engine
  and `derive_value` match. MS Project's behavior for mixed links and leads is
  unverified (#4319).
- **A milestone held at the project start no longer delays its successors
  (#4225).** When a lead or an SF-only predecessor (#4218) put a milestone's
  links before the project start, the milestone was floored at the project
  start, and its successors measured their lags from that floored instant. So
  `A -FS-> M -FS(2cd)-> B` placed `B` a working day after `A -FS(2cd)-> B`.
  The project-start floor now only sets where the milestone is shown: its
  successors measure from the latest instant its links, the data date, its
  `planned_start` and its recorded `actual_start` give it, so the project-start
  floor no longer makes inserting a milestone into a finish-to-start link move
  anything. The data date, `planned_start` and `actual_start` still hold the
  milestone and the lags out of it, so a milestone held by one of those can
  still move a successor later than the direct link would. A successor that is
  not SF-only is still floored at the project start itself. `monte_carlo()`,
  `derive_value()` and the Rust/WASM engine apply the same rule.

## [0.4.0b6] - 2026-09-30

_No library-facing changes in this release._

## [0.4.0b5] - 2026-09-29

### Added

- **`Task.milestone_at_day_end` (#4079).** `early_start == early_finish` names
  only the day a milestone is shown on; this new output field says which end of
  that day its instant is. `True` means the end of the day (the milestone follows
  work: `A(Mon..Fri) -FS-> M` is the close of Friday); `False` means the start
  (held by the project start, an SNET, the data date, or a recorded start) and is
  the value for every task that is not a network-placed milestone. Set by
  `schedule()`; an input value is ignored. Appended after `scheduled_start`, so
  positional construction of `Task` is unchanged.
- **`MonteCarloResult.p50_at_day_start` / `p80_at_day_start` / `p95_at_day_start`
  (#4204).** Each percentile's edge-of-day reading, the Monte Carlo counterpart of
  `Task.milestone_at_day_end`: `True` means the percentile is the *start* of its
  shown day (the finish is a start-of-day milestone). Also emitted by `to_dict()`.
  Appended after `sensitivity` with a default of `False`, so positional
  construction is unchanged.

### Fixed

- **Monte Carlo percentiles are ordered by working-time finish, not by shown day
  (#4204).** A start-of-day milestone is shown one working day past the working
  time it occupies, so ordering runs by shown day ranked the start of a Monday
  after the end of the Friday before it although neither is later. `p50`/`p80`/
  `p95` are now order statistics over each run's working-time finish position.
  Where runs at that position are shown on different days (the end of a Friday
  and the start of the Monday after it), each percentile is shown on the day its
  rank lands on with runs ordered by position, then shown day, and reads as the
  start of the day when that day lies past the position. So it stays a two-sided
  quantile of `distribution`: at least 80% of runs are shown on or before P80, and
  fewer than 80% (plus one run) strictly before it. When no run
  finishes on a start-of-day milestone the dates are exactly those the previous
  shown-day ranking gave; the `distribution` is unchanged.
- **A deterministic `monte_carlo()` now finishes on the CPM finish when a live
  task's `actual_start` falls on non-working time (#4175).** `schedule()` keeps a
  recorded start verbatim, even on a weekend or holiday, but Monte Carlo's
  working-day index snapped an in-progress task's or milestone's start to the
  next working day. A downstream calendar-day lag then landed on the other side of
  a weekend, so a project with no uncertainty could simulate 2–3 working days
  past its CPM finish. Monte Carlo now reads the recorded date for a live
  milestone's instant, for SS successors, and for a milestone that is the project
  finish. The `monte_carlo()` docstring's "at most one working day after" bound
  (#2833) is replaced: with deterministic durations, every percentile equals
  `schedule().project_finish`.

- **A zero-duration milestone is an instant, not a one-day task (#4079).**
  `schedule()` gave every zero-duration task a working day of its own, so each
  milestone on a path delayed its successors by one working day, unlike MS Project
  and Primavera P6. A milestone now sits on its driving predecessor's finish day
  (or at the start of its floor day when nothing drives it), and links out of it
  measure from that instant, so `A -FS(l1)-> M -FS(l2)-> B` schedules exactly as
  `A -FS(l1+l2)-> B` for non-negative lags. The backward pass, total and free
  float, driving edges, `derive_value()`, and `monte_carlo()` follow the same
  rule; with deterministic durations every percentile still equals the CPM
  finish. The convention is documented in the `trueppm_scheduler.engine` module
  docstring. Behavior change: schedules containing milestones finish earlier by
  one working day per milestone on the critical path.
- **A lag landing a milestone on a weekend or holiday shows it at the next
  working start (#4173).** The #4079 rule showed a milestone that follows work at
  the end of the working day before its instant, even when non-working days lay
  in between, while an SS link to the same working-time position showed the next
  working day. So lengthening a predecessor could move a milestone, and
  `project_finish`, from Monday back to Friday, and `monte_carlo()` could report
  P50 before the CPM finish on a Finish-to-Start / Start-to-Start network. Such a
  milestone now sits at the start of the next working day
  (`milestone_at_day_end` is `False`), as MS Project places an elapsed lag that
  ends on non-working time. A milestone whose predecessor finishes on a working
  day is unchanged when it has no lag or its lag ends on a working day; one
  following a recorded `actual_finish` on a non-working day now also shows at
  the start of the next working day rather than the working day before it. The Rust/WASM engine moves with it.
- **Free float before a milestone shown at the start of a day counts the
  slip it absorbs (#4180).** Free float compared a milestone successor by its raw
  instant, so `A(4d) -FS+2d-> M` (M at Sunday midnight, shown Monday) gave `A`
  zero free float and reported `A -> M` as a driving edge, although slipping `A`
  a day moves `M` only to Monday midnight, still shown Monday. A milestone that
  reads as the start of a day now admits any midnight up to the one that opens
  that day, capped by its own successor links so a lag cannot carry the move
  downstream. `A` has one day of free float, and the edge no longer drives. A
  milestone that reads as the end of a day is unchanged (`A -FS+1d-> M` keeps
  zero). `derive_value(..., Quantity.FREE_FLOAT)` and the Rust/WASM engine move
  with it. Introduced by the #4079 change above; never released.
- **Work before a project-ending milestone shown at the start of a day keeps
  its total float (#4174).** When the finish instant already reads as the start
  of a day (`project_finish` on or after it), a milestone ending the project may
  sit as late as the midnight that opens the next working day, since both show
  the same finish. The late pass used to admit only the raw instant, so
  `A(4d) -FS+2d-> M` (M at Sunday midnight, shown Monday) gave `A` zero total
  float and put it on the critical path, although slipping it a day moves `M`
  only to Monday midnight, still shown Monday. `A` now has one day of float. A
  finish instant that reads as end of day is unchanged: `A -FS+1d-> M` (Saturday
  midnight, shown Friday) keeps `A` at zero float, which is correct under #4173's
  display rule, because a one-day slip moves the shown finish to Monday.
  Introduced by the #4079 change above; never released. The Rust/WASM engine
  moves with it. This fix measures float by the shown day, not the underlying
  working-time position; the next entry (#4183) fixes a start-of-day milestone
  overstating float under that same measure.
- **Float no longer lets a start-of-day milestone slip onto an end-of-day
  finish (#4183).** When the project ends at the end of a day (`W(5d)` finishing
  Friday, finish instant Saturday midnight), a milestone placed by an SS link
  from work reads as the start of a day. `X(2d) -SS+3d-> M` puts `M` at Thursday
  midnight and reported two days of float for `X`, but a two-day slip lands `M`
  on Saturday midnight, which it shows as Monday, and `project_finish` moves.
  The late pass now caps such a link at the last working day on or before
  `project_finish`, so `X` has one day. The cap is per link: an FS predecessor
  of the same milestone, which places it at the end of a day, keeps the full
  window. The Rust/WASM engine moves with it.
- **A milestone's own total float is measured to the reading it is shown with
  (#4183).** This redefines a milestone's own float, beyond the case above: a
  start-of-day milestone floats only as far as that reading can go without
  moving the shown `project_finish` (`_float_late_instant`). Near the finish
  this makes `total_float` the working-day span between the milestone's shown
  `early_start` and `late_start`, which `_late_display` already capped. Other
  networks change too: a lone milestone held by a floor, or `X -SF-> M`, can
  report one day less float (5 → 4 in the cases found), and some such
  milestones become `is_critical` and join `critical_path`. It is not a general
  invariant: a start-of-day milestone whose late instant is a weekend midnight
  before the finish is still shown late on the Friday while its float runs
  through that Friday.
- **Free float stops before a midnight reading tie (#4183).** An end-of-day
  milestone (`A(3d) -FS-> M`, Thursday midnight, shown the end of Wednesday)
  flips to the start-of-day reading when a start-of-day proposal ties its
  instant, so `X(2d) -SS+1d-> M` moved `M`'s shown day on a two-day slip while
  reporting two days of free float. Free float through a link that would read
  the instant as start of day is now inverted against the day before it
  (`_free_start_ref`, Rust `free_start_ref`), including a zero-lag link carrying
  a start-of-day milestone's reading. `X` has one day.
- **A long calendar exception no longer makes `schedule()` slow in proportion
  to the number of dependencies (#4161).** Every dependency edge snaps a date to
  a working day in the forward pass, the backward pass, and the free-float
  calculation. Each of those snaps used to walk the calendar one day at a time,
  so one exception range close to `MAX_CALENDAR_SCAN_DAYS` long (for example a
  "closed until further notice" entry) cost about 32 ms per edge: 200 edges took
  6 s and 5,000 edges took minutes. Snaps now skip a whole exception range in one
  step, and working-day spans are counted arithmetically, so the same 5,000-edge
  project schedules in under 0.1 s. Dates, floats, and the
  `MAX_CALENDAR_SCAN_DAYS` / date-range errors are unchanged. `monte_carlo()` was
  never affected.

- **The sdist's test suite runs (#3856).** Running `pytest` in an unpacked
  sdist errored at collection on `tests/test_wasm_conformance.py`, which needs
  the monorepo's `packages/wasm-scheduler/fixtures` tree, so zero tests ran.
  That module now skips when its fixtures are absent, and the rest of the suite
  runs. Inside a monorepo checkout a missing fixture is still a hard failure.

### Documentation

- **Conventions reference (#4136).** The README gains a *Conventions* section
  listing every modeling rule the engine commits to — lag units, the constraint
  set, FF/SF placement, progress rules, float definitions, the sampling
  distribution — each linked to the issue or ADR that decided it, with the rules
  that differ from MS Project / Primavera P6 marked.
- **PERT shape named (#4133).** `_sample_pert` and `monte_carlo()` now state the
  convention: a Beta fitted by method of moments to the classic PERT mean and
  `(p − o) / 6` standard deviation, not the λ=4 Beta-PERT. No sampling change.
- **Seed reproducibility scoped (#4099).** A fixed `seed` reproduces P50/P80/P95
  on the same numpy and `trueppm-scheduler` versions; numpy does not promise its
  random streams across releases.
- **FF/SF convention decided (#3806).** An FF/SF-driven task stays contiguous and
  right-aligned on its pinned finish (the MS Project convention), so the
  "never earlier than CPM" guarantee holds on FS/SS-only networks. No engine
  change.
- **Timing claim corrected (#3859).** `monte_carlo()`'s docstring said 10,000 runs
  on a 200-task project took "well under 100 ms"; measured, it is about 60–100 ms
  on a current laptop CPU and more on a CI runner. A loose benchmark in
  `tests/test_bench.py` now keeps the figure from drifting.
- **Milestone display rule stated (#4178).** `ScheduleResult` and `Task` now say
  that `project_finish` and a milestone's `early_finish` are the day the finish
  is *shown* on, which edge of it `milestone_at_day_end` names, and that the
  shown day can move across a weekend or holiday while the working-time finish
  does not. Compute slip in working time, not as a calendar-day difference of two
  finishes. The docstring example runs as a test. No engine change.

- **The test suite passes on Python 3.14 (#3787).**
  `test_project_from_json_deep_nesting_message_is_exact` nested its payload
  20,000 levels deep, which 3.14's JSON parser handles without overflowing, so
  the test failed on 3.14 even though `Project.from_json` still refuses deeper
  documents. The test now nests 1,000,000 levels. Library behavior is unchanged.

## [0.4.0b4] - 2026-09-23

### Fixed

- **A non-working `actual_start` no longer spends one working day of the task's
  duration (#3963).** `duration` counts working days, but the forward pass began
  its expansion *on* the recorded start date — which `schedule()` deliberately
  keeps verbatim, since an actual can legitimately be logged over a weekend
  (ADR-0132 §2). The walk now begins at the next working day; the recorded date is
  unchanged and still floors `early_start`. `_start_from_finish` is snapped
  symmetrically, so a completed task pinned by a non-working `actual_finish` also
  spans its full duration.

  Three observable consequences:

  - `early_finish` (and every date downstream of it) moves up to **one working
    day later** on an affected task. A project whose actuals all fall on working
    days produces byte-identical output.
  - `late_start`/`late_finish` could previously precede `early_start`/`early_finish`
    — an inverted window that `_working_days_between` clamped to zero float,
    reporting the task as critical. The late window is now floored at the early
    one, which also covers a zero-duration milestone pinned to a non-working
    actual (no working days to lay out, so nothing to snap).
  - **That floor is not local to the floored task.** The backward pass runs in
    reverse topological order and reads each successor's `late_start`, so raising
    one task's late window moves its predecessors' `late_start`, `late_finish` and
    `total_float` too — including predecessors that carry no actual and sit
    entirely on working days. On `P → M(milestone, weekend actual) → S`, `P`'s
    total float goes from 1 working day to 2. The new value is the correct one,
    but it is a wider change than "the floored task's own window moved."
  - `schedule()` and `monte_carlo()` returned **different finishes for the same
    fully deterministic project**; `monte_carlo()` was the one that was right
    (it already snapped the floor forward, #2833). They now agree for any task
    with remaining duration >= 1.

  The Rust/WASM engine takes the identical change, as does TruePPM's in-browser
  drag-preview engine (outside this package). `wasm:conformance` compares two of
  the three implementations to each other and so was structurally blind to this —
  they implemented the same rule and agreed wrongly — which is why the guard added
  with the fix is a property over generated projects, not another shared fixture.

### Changed

- **`DerivationContribution.kind` can now be `late_window_floor`.** `derive_value()`
  reports it as the binding term for `late_start`/`late_finish` when the late window
  was raised to the early one — which only happens when the early window sits on a
  non-working day, i.e. a recorded actual the engine keeps verbatim. Previously that
  case fell through to `duration_from_late_finish` and attributed the date to a
  duration expansion that had not occurred. Additive: `kind` is a plain string and
  no existing value changed meaning, but a consumer switching exhaustively on it
  will see a new member.

## [0.4.0b3] - 2026-09-19

_No library-facing changes in this release._

## [0.4.0b2] - 2026-09-19

_No library-facing changes in this release._

## [0.4.0b1] - 2026-09-15

### Added

- **Seven new names on the public `__all__` surface** — a ~20% expansion, none of
  it previously recorded here. Diffed against `scheduler-v0.3.0a3`:
  - **`DrivingEdge`** and **`ScheduleResult.driving_edges`** — the predecessor edge
    that determines each task's early start, so a consumer can walk the chain that
    actually drives a date rather than re-deriving it.
  - **`Derivation`**, **`DerivationContribution`**, **`Quantity`** and
    **`derive_value()`** (ADR-0218) — the explainability surface: ask why a
    computed quantity has the value it has and get back the inputs that produced
    it, rather than a number with no provenance.
  - **`UnknownTaskError`** — now exported, and now a `SchedulerError` subclass (see
    *Fixed*), so `except SchedulerError` catches it.
  - **`MAX_DEPENDENCIES`** — the dependency-count ceiling, exported so a caller can
    check against it instead of discovering it by raising.

### Added

- **`Task.scheduled_start`** (ADR-0752): a new CPM-computed field naming the
  task's *span* start, as distinct from `early_start`, which (since ADR-0132)
  names the *remaining-work window* start for an in-progress task.
  `scheduled_finish` is not a new field — it is always identical to
  `early_finish`, so callers read that under its existing name.
  `derive.Quantity` gains `SCHEDULED_START = "scheduled_start"` and
  `derive_value()` explains it: not-started/complete tasks cite `early_start`
  (the windows coincide); an in-progress task with a recorded `actual_start`
  cites that actual; otherwise the citation is the calendar-aware full-duration
  back-off from `early_finish`. See the ADR for the full per-state derivation
  table and the `scheduled_start > duration`-when-`actual_start`-is-set
  behavior, which is deliberate. It is declared **last** in the `Task` field
  list, so `Task`'s positional signature is unchanged from 0.3.0a3 — see the
  `### Changed` note below for why that placement is load-bearing.
- The public API is now property-fuzzed in CI: every input to `schedule()`,
  `monte_carlo()`, `find_cycle()`, `expand_summary_dependencies()`, and
  `Project.from_json()` either succeeds or raises a documented `SchedulerError`
  (`InvalidScheduleInput` / `CyclicDependencyError` / `SimulationCapExceeded`) —
  an uncaught exception or a hang on any input is treated as a contract
  violation. A fast deterministic sweep runs on every change; an exhaustive
  stochastic sweep runs on a schedule. This is robustness/contract fuzzing, not
  security/memory-safety fuzzing (#1456).

### Changed

- **`Task.scheduled_start` is declared last, so `Task`'s positional field order
  is identical to 0.3.0a3.** While unreleased, the new field sat between
  `late_finish` and `total_float`, which shifted the twelve fields after it by
  one positional slot. Because dataclasses perform no runtime type validation,
  a consumer constructing `Task` positionally would have received **no
  `TypeError`** — a `timedelta` intended for `total_float` would simply have
  been stored in `scheduled_start`, `total_float` would have taken the old
  `free_float` argument, and the wrong values would have propagated silently
  into `schedule()`'s float and criticality output. Moving the field to the end
  of the class keeps the addition genuinely additive for anyone pinned to
  0.3.0a3. Field order in an exported, non-`kw_only` dataclass is part of this
  package's public contract; new fields append. The order of every dataclass in
  `__all__` is now pinned by `tests/test_public_surface.py`, so the next
  mid-sequence insertion fails at test time rather than in a consumer's
  schedule (#2836).
- **`Calendar.exceptions` is now an immutable `tuple` of frozen `DateRange`s.**
  Any iterable is still accepted at construction, so `Calendar(exceptions=[...])`
  — including the whole `from_dict` / `from_json` path — is unchanged. What is no
  longer possible is in-place mutation: `cal.exceptions.append(...)`,
  `cal.exceptions[0] = ...`, and `range.start = ...` now raise rather than leave
  the cached index stale (#2462). Assign a new set instead:

  ```python
  cal.exceptions = [*cal.exceptions, DateRange(holiday, holiday)]
  ```

  Reassignment is normalized and invalidates the cache, so this is the one
  supported way to change a calendar's exception set.
- `schedule` CLI output now labels the project finish as the earliest feasible
  date and points at `monte-carlo` for confidence dates.
- `monte-carlo` CLI output now carries the reading of each percentile (P50 is a
  midpoint, P80 is the commitment date, P95 is for external deadlines), and
  explains a collapsed distribution — every run finishing on the same date
  because no task carries a three-point estimate — rather than printing three
  identical dates with no comment. `--json` output is unchanged.
- **`schedule()` and `monte_carlo()` are faster on large projects.** Cycle
  detection no longer runs an eager `nx.find_cycle` on every call — the
  topological sort the engine already performs raises on a cyclic graph, so the
  expensive edge-DFS runs only on the error path to reconstruct the offending
  cycle for the message. And `schedule()` shallow-copies its input tasks instead
  of deep-copying them: every `Task` field is an immutable scalar, so a
  field-level copy is semantically identical while skipping the recursive
  `deepcopy` machinery. On a 5,000-task / ~5,700-edge project a full `schedule()`
  run drops from roughly 400 ms to under 100 ms with identical output (#1526).
- **`monte_carlo()` is ~2.3× faster at high run counts.** The duration-sensitivity
  tornado is now ranked over a fixed subsample of the runs (the first 2 000 rows of
  the sampled matrix) instead of every run, and its per-column rank sort uses the
  default (unstable) introsort — correct here because the average-rank convention
  groups purely by exact value equality. The tornado cost is now independent of the
  run count rather than scaling with it. **P50/P80/P95 percentiles are computed over
  the full distribution and are byte-identical to before** — only the sensitivity
  ranking is subsampled, and Spearman rank correlation converges well within the
  subsample (top-N ranking within ~0.02 of the full-run correlation) (#1525).

#### Input contract narrowed — a document that scheduled on 0.3.0a3 may now raise

Nine validation tightenings landed in 0.4. Each is a deliberate fix, and each
turns previously-accepted input into an `InvalidScheduleInput` (or, where noted,
a different documented `SchedulerError`). **This is the list to read before
upgrading a pipeline**, because the failure surfaces at runtime on real data
rather than at install time:

| Narrowed | Was accepted on 0.3.0a3 | Now |
|---|---|---|
| Date strings must be strict `YYYY-MM-DD` | compact (`20260401`), ordinal, and week-date ISO forms | rejected |
| Duplicate JSON object keys | silently kept the last value | rejected as malformed |
| Sub-microsecond duration precision | silently truncated | rejected |
| Non-whole-day durations and lags | accepted and rounded | rejected |
| Duplicate `(predecessor, successor)` pairs | accepted as a single edge | rejected |
| Dependency count | unbounded | capped at `MAX_DEPENDENCIES` (100 000) |
| Calendar exception count | unbounded | capped at `MAX_CALENDAR_EXCEPTIONS` (100 000) |
| `Calendar.from_dict` types for `working_days` / `hours_per_day` / `timezone` | coerced loosely | type-strict |
| **SS/SF dependencies *from* a summary task** (ADR-0370) | accepted, with undefined semantics | **rejected outright** |

The last is a behavior removal rather than a validation tightening: a summary
task's start is derived from its children, so a start-anchored link *out of* one
had no well-defined meaning. Re-anchor such a link to the child that really
drives it.

### Fixed

- **`monte_carlo()` never applied the `actual_start` early-start floor, so every
  percentile on an in-progress project could land *earlier* than the `schedule()`
  finish** — a risk forecast under-reporting risk. `_forward_pass` has floored work
  already underway at its recorded actual start since ADR-0132 §2, but the Monte
  Carlo floor helper merged only the `planned_start` (SNET) pin and the data date,
  so a task that actually began after the data date was simulated from the data
  date instead — sampling a window CPM had already rejected. With a data date of
  31-Jul, a 20-day task 50% done that actually started 10-Aug, `schedule()`
  finished 21-Aug while P50, P80 and P95 all came back 13-Aug. The floor is now a
  three-way maximum (SNET pin, data date, actual start), matching the deterministic
  pass. A *non-working* actual is snapped forward to the next working day here
  while `schedule()` keeps it verbatim: the Monte Carlo working-day index holds
  working days only, so the date has no offset of its own, and snapping forward is
  the only stand-in that can report at most one working day *late* rather than
  early. Reachable from any consumer that records progress, including callers who
  never set `status_date` at all (#2833).
- **`monte_carlo()` ignored the `planned_start` floor and every predecessor
  constraint on a task complete by `percent_complete` alone, so its percentiles
  could land *earlier* than the `schedule()` finish** — a risk forecast
  under-reporting risk. `_forward_pass` runs this third completed-task branch
  (100% complete, `actual_start` and `actual_finish` both `None`) through network
  logic, taking the latest of the project-start anchor, the `planned_start` SNET
  floor, and each predecessor constraint (ADR-0136). The Monte Carlo pass pinned it
  at the bare project-start anchor instead: a 10-day task pinned to start two weeks
  out simulated ten working days early, in every run. Completed tasks' pins are now
  read off an actual deterministic forward pass rather than a transcription of one,
  so the branch cannot drift again; both dropped constraints are run-invariant, so
  the constant pin the vectorized path relies on is preserved. Reachable from any
  import path that carries `percent_complete` without actuals (MS Project, CSV,
  Jira), from seed data, and from direct library use, where the caller builds
  `Task` objects itself (#2572).
- **`monte_carlo()` mis-anchored successors of a completed task, so its
  percentiles disagreed with the `schedule()` finish.** Both defects broke the
  documented contract that a fully deterministic project simulates to precisely
  the CPM finish date, and both were found by differential-fuzzing the two passes
  against each other.
  - A completed task recording an `actual_finish` but **no** `actual_start` had
    its simulated start pinned exactly one working day before the finish
    regardless of duration, instead of a full duration back the way
    `schedule()` lays it out. Every Start-to-Start / Start-to-Finish successor was
    therefore anchored up to `duration - 1` working days late (#2460).
  - A completed task whose recorded actual fell on a **non-working day** had its
    successors anchored off the nearest working day, while `schedule()` keeps the
    recorded date verbatim (actuals are truth). The two diverged whenever the link
    carried a lag or was start-anchored, and a project could be reported as
    finishing on a weekend. Completed tasks' constraints are now resolved from
    their recorded dates in scalar date arithmetic, and the terminal finish is
    floored at the latest recorded completion — replacing the per-offset override
    that could attribute a completed task's weekend date to an unrelated live task
    (#2461, completing the terminal-date-only fix in 0.4.0b1).
- **A `Calendar` served stale working-day answers after its exceptions were
  edited in place.** The cached exception index was keyed on the length and
  identity of the `exceptions` list, so replacing an element (or mutating a
  `DateRange`) changed nothing the cache could observe and `is_working_day` kept
  answering from the pre-edit calendar — silently scheduling against holidays that
  had been removed (#2462).
- **`monte_carlo()` honors per-task calendars (ADR-0120 D3).** A project
  declaring a non-empty `Project.calendars` registry was rejected outright with
  `InvalidScheduleInput`, so the program-scoped case per-task calendars exist to
  serve — member projects each keeping their own working week — had a
  deterministic `schedule()` finish and no distribution around it. The
  vectorised pass now works in per-calendar working-day space: a task's duration
  expands on its own calendar, each edge's precomputed delta array carries the
  conversion from the predecessor's space into the successor's (lag is consumed
  on the successor's calendar, exactly as `schedule()` does), and the per-run
  project maximum is taken against a reference index built from the *union* of
  every calendar's working days — raw offsets from different working weeks are
  not comparable, and the larger offset is frequently the earlier date. A fully
  deterministic mixed-calendar project simulates to precisely its CPM finish
  date, which is the contract the suite asserts across all four dependency types
  at zero, positive, and negative lag. **Single-calendar projects take the
  unchanged fast path and their seeded P50/P80/P95 are byte-identical** (#1385).
- **`UnknownTaskError` is now caught by `except SchedulerError`.** It subclassed a
  bare `ValueError`, so the exception raised by `derive_value()` on an unknown task
  id escaped the `SchedulerError` catch-all the base class documents. Reparented to
  `SchedulerError` (still an `is-a ValueError`) ahead of the 1.0 public-surface
  freeze, where interposing the common base would become a breaking change (#2180).
- **The SCRUM/velocity path holds the documented exception contract.** Two hostile
  agile inputs reachable from `Project.from_json(...)` leaked raw exceptions:
  `story_points` over a near-zero mean velocity overflowed float64 and raised a bare
  `OverflowError` from `math.ceil(inf)`, and a non-numeric `sprint_length_days` raised
  a bare `TypeError` from the `<= 0` compare. Both now raise `InvalidScheduleInput`.
  `sprint_length_days` is pinned to an integer on `from_dict`/`from_json` (rejecting
  `bool` and fractional floats like `2.5`), closing a silent Python↔Rust divergence
  where Python simulated a fractional sprint the Rust engine only round-trips as an
  integer (#2178).
- **`Task.percent_complete` now holds the documented exception contract on the
  direct-object API.** A non-finite value (`NaN`/`±inf`) or a non-numeric value
  passed to a `Task` built directly (not via `from_dict`/`from_json`) previously
  escaped as a bare `ValueError`/`TypeError` from `schedule()` while `monte_carlo()`
  silently forecast the *same* input as 0% complete — the two passes disagreeing on
  identical input. Both passes now raise `InvalidScheduleInput`. `None` and finite
  out-of-range values (`<0`, `>100`) remain clamped, consistent with `from_dict`
  (#1452).
- **`monte_carlo(seed=…)` now validates its seed.** A negative or non-integer
  `seed` previously escaped as a bare numpy `ValueError`/`TypeError`; it now raises
  the documented `InvalidScheduleInput`. `None` and any non-negative `int` remain
  valid (#1453).
- **Backward pass no longer corrupts float/critical path across per-task
  calendars.** When a predecessor and its successor use different calendars
  (per-task calendars, #1490), the backward pass computed the predecessor's own
  `late_start`/`late_finish` but snapped them onto the *successor's* calendar
  instead of the predecessor's own, which could yield `late_finish <
  early_finish` (impossible in valid CPM), under-reported total/free float, and
  spurious tasks entering the critical path. The backward pass now snaps every
  predecessor-owned date on the predecessor's own calendar, matching the forward
  pass's existing convention. Single-calendar scheduling is unaffected.

### Documentation

- New README section **Interpreting the output**: `schedule()` returns a
  deterministic, optimistic single date; `monte_carlo()` returns the
  distribution it sits in. Previously the package documented the mechanics of
  both passes but never their relationship.
- Renamed the README's `Monte Carlo determinism` section to
  **Reproducibility (seeded runs)**. It describes seeded repeatability, but was
  the package's only heading containing "determinism" — the word readers search
  for when they want the single-date-vs-distribution distinction.
- `schedule()`, `monte_carlo()`, and `MonteCarloResult` docstrings now state how
  their output should be read.

## [0.3.0a3] - 2026-06-29

_No library-facing changes in this release._

## [0.3.0a2] - 2026-06-29

_No library-facing changes in this release._

## [0.3.0a1] - 2026-06-28

### Added

- Per-task calendars: a `Task` can opt into its own working week via
  `Task.calendar_id` and a `Project.calendars` registry, so a single schedule can
  mix tasks that follow different calendars (the substrate for cross-project
  dependencies within a program). Duration arithmetic uses the task's own calendar;
  lag on a dependency is counted on the successor's calendar. Honored by the CPM
  `schedule()` pass; `monte_carlo()` continues to sample on the pass-level
  calendar. Backward compatible — a project with no `calendars` registry is
  unchanged (#1117).
- Agile-aware Monte Carlo: scrum/flow tasks can be sampled from team velocity
  rather than a three-point estimate, via `DeliveryMode` (#411).
- CycloneDX SBOM (`sbom.cdx.json`) generated, validated, and retained as a
  release artifact at publish time (#936).

### Changed

- WASM/Python validation parity: PERT ordering, start-no-earlier-than span
  caps, and panic/error paths now behave identically across the Rust and Python
  engines.
- Bounded the cycle-check graph expansion to keep `find_cycle` / scheduling from
  doing unbounded work on adversarial summary-dependency graphs.
- Monte Carlo lag-delta precompute is vectorized (`searchsorted`) instead of a
  per-cell Python loop, cutting the worst-case build time on networks with many
  distinct lag values roughly 7× (#1205).
- `Calendar.is_working_day` resolves exceptions via a cached merged-interval
  bisect (O(log E)) rather than a linear scan, and the engine rejects a calendar
  with more than 100,000 exception ranges (#1206).
- `expand_summary_dependencies` now bounds the leaf cross product with the same
  `MAX_EXPANDED_EDGES` cap as the cycle-check path, and caches leaf resolution
  per node (#1208).

### Fixed

- Monte Carlo correctness: milestone handling, velocity index lookups,
  start-no-earlier-than (SNET) lag, and start-to-finish lag.
- Critical-path topological ordering and free-float computation.
- Determinism: a fixed `seed` produces stable P50/P80/P95 results.

### Security

- Deserialization and the public engine API only raise documented exceptions on
  hostile input: deeply nested JSON (`RecursionError`), a start date that would
  overflow the representable date range (`OverflowError`, previously reaching the
  CLI and worker), a non-object top-level document (`AttributeError`), and
  type-confused direct calls (`find_cycle`, non-`timedelta` durations/lags, a
  `datetime` where a `date` is expected, non-numeric velocity samples, a
  non-integer `working_days` mask) now all surface as `InvalidScheduleInput`
  (#1207, #1209).

## [0.2.0a1] - 2026-05-31

### Changed

- Pre-1.0 public-surface decisions: settled the exported `__all__` API and
  raised the Monte Carlo task cap.

### Fixed

- Hardened the CPM engine against hostile calendars (e.g. exceptions blanketing
  the entire search window) and duplicate task IDs.
- Reject structurally-valid-but-out-of-range input up front instead of spinning
  on a degenerate project: duration, lag, and cumulative project-span limits
  (`InvalidScheduleInput`), closing a residual Monte Carlo denial-of-service
  vector (#749).
- `Project.from_json()` rejects the non-standard JSON literals `NaN`,
  `Infinity`, and `-Infinity`.

### Security

- Bounded cumulative project span (`MAX_PROJECT_SPAN_DAYS`) so a small task
  count with extreme durations/lag can no longer exhaust CPU (#749).

## [0.1.0a1] - 2026-05-15

### Added

- Initial public alpha of the critical-path-method and Monte Carlo
  schedule-risk engine.
- Forward/backward CPM pass with all four dependency types (FS, SS, FF, SF),
  total/free float, and critical-path flagging.
- Calendar-aware working-day arithmetic (weekend skip + holiday exceptions).
- Monte Carlo schedule-risk simulation via PERT-Beta distributions
  (numpy-vectorized) producing P50/P80/P95 completion dates.
- JSON round-tripping for plans (`Project.from_json()` / `Project.to_json()`).
- Cycle detection that names the offending task IDs (`CyclicDependencyError`).
- CLI: `trueppm-scheduler schedule` / `trueppm-scheduler monte-carlo`.

[Unreleased]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.5.0a3...main
[0.5.0a3]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.5.0a2...scheduler-v0.5.0a3
[0.5.0a2]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.5.0a1...scheduler-v0.5.0a2
[0.5.0a1]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0...scheduler-v0.5.0a1
[0.4.0]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0rc2...scheduler-v0.4.0
[0.4.0rc2]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0rc1...scheduler-v0.4.0rc2
[0.4.0rc1]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0b9...scheduler-v0.4.0rc1
[0.4.0b9]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0b8...scheduler-v0.4.0b9
[0.4.0b8]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0b7...scheduler-v0.4.0b8
[0.4.0b7]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0b6...scheduler-v0.4.0b7
[0.4.0b6]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0b5...scheduler-v0.4.0b6
[0.4.0b5]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0b4...scheduler-v0.4.0b5
[0.4.0b4]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0b3...scheduler-v0.4.0b4
[0.4.0b3]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0b2...scheduler-v0.4.0b3
[0.4.0b2]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.4.0b1...scheduler-v0.4.0b2
[0.4.0b1]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.3.0a3...scheduler-v0.4.0b1
[0.3.0a3]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.3.0a2...scheduler-v0.3.0a3
[0.3.0a2]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.3.0a1...scheduler-v0.3.0a2
[0.3.0a1]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.2.0a1...scheduler-v0.3.0a1
[0.2.0a1]: https://gitlab.com/trueppm/trueppm/-/compare/scheduler-v0.1.0a1...scheduler-v0.2.0a1
[0.1.0a1]: https://gitlab.com/trueppm/trueppm/-/tags/scheduler-v0.1.0a1
