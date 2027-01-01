---
title: Testing & quality
description: How TruePPM is tested — the test layers and what each covers, how code coverage is measured across the monorepo, the CI gates that enforce it, and exactly what is (and is not) excluded from the coverage denominator.
---

TruePPM treats tests as part of the change, not a follow-up: every feature or fix
ships its tests and docs in the same merge request, and CI blocks a merge that
regresses a test suite, a type check, or coverage on the changed lines. This page
describes what we test, how we measure it, and — in the interest of an honest
number — what we deliberately exclude from coverage and why.

## Test layers

The scheduling engine is the core of the product, so correctness is tested at the
math level and kept in conformance across its two implementations; the rest of the
stack is tested with a conventional pyramid.

| Layer | Tool | Location | Covers |
| --- | --- | --- | --- |
| **API** | pytest + pytest-django | `packages/api/tests/` | Endpoints, serializers, permission gates (the 5-role RBAC model), object-level access, and edge/error cases against a real PostgreSQL. |
| **Web units** | vitest | `packages/web/src/**/*.test.{ts,tsx}` | Hooks, utility functions, client-side logic, Zustand stores, and component behavior in jsdom. |
| **Web E2E** | Playwright | `packages/web/e2e/**/*.spec.ts` | Golden-path plus one error/empty state for every user-visible flow or API-backed component, against the built app with mocked API/WS. |
| **Scheduler** | pytest | `packages/scheduler/tests/` | Mathematical correctness of the CPM passes, Monte Carlo sampling, float calculations, and calendar-day lag snapped to working days — the standalone `trueppm-scheduler` library. |
| **WASM scheduler** | Rust (`wasm:test`) + `scheduler:snapshot-regression` | `packages/wasm-scheduler/` | The Rust/petgraph CPM engine, kept in conformance with the Python library in CI. No client calls it, and the suite cannot see summary-task rollups, so it does not show that an offline result matches the server. Both engines assert against one shared oracle — the `fixtures/expected/` snapshots — from their own side: Rust in `wasm:test`, Python in `scheduler:snapshot-regression`. The engine is frozen and planned for removal after the 0.5 tag (ADR-1573); its Rust jobs run only when `packages/wasm-scheduler/` changes and on the nightly schedule. |

Every feature that touches a layer must add tests at that layer — a new endpoint
needs pytest coverage of permissions/happy-path/errors, a new hook needs a vitest
unit test, and a new user-visible flow needs a Playwright spec, all in the same MR.

### Running the suites

```bash
make test        # pytest + vitest across all packages
make lint        # ruff + eslint (incl. ruff format --check)
make typecheck   # mypy --strict + tsc
make pre-push    # the fast CI gates locally: lint, typecheck, migration-check, schema drift

# Or per package:
cd packages/scheduler && pytest
cd packages/api && pytest
cd packages/web && npm test                          # vitest
cd packages/web && npx playwright test e2e/<spec>     # a single E2E spec
```

## How coverage is measured

Two systems report coverage, and they measure different things:

- **CI per-package gates** enforce a floor on each package as its tests run
  (pytest `--cov-fail-under`, the web coverage floor), and **diff-coverage** gates
  require new/changed lines in a merge request to be covered. These are the gates
  that block a merge.
- **SonarCloud** runs a nightly, full-surface analysis. It does not run tests — it
  *imports* the coverage reports the CI jobs produce and measures them against the
  **entire analyzed codebase**, unioning the web unit (vitest) and E2E (Playwright)
  reports so a file exercised only in E2E is not counted as uncovered.

Because Sonar's denominator is the whole codebase while a per-package tool's
denominator is that package's own source, the two numbers are not directly
comparable — Sonar's full-surface figure is the more conservative one, and the one
we track as the honest measure of coverage.

The nightly Sonar scan is informational (`allow_failure`, never a merge gate); the
per-package floors and diff-coverage are the gates that actually block merges.

## Complexity limits

Lint gates complexity: ruff `C901` for the API and scheduler packages, and ESLint
`complexity`, `max-depth` and `max-params` for the web app. By convention a ceiling
is only ever lowered. Cognitive complexity is **not** gated. The ESLint rule set for it,
`eslint-plugin-sonarjs`, is LGPL-3.0-only, which is not on the web license
allowlist, so it has been declined. The nightly SonarCloud scan reports cognitive
complexity (rule S3776).

## What is excluded from coverage — and why

Coverage measures *product code*. A few categories of files are legitimately not
the subject of coverage, and counting them would distort the number rather than
inform it. These are excluded from the **coverage denominator** in
`sonar-project.properties` (they remain in issue and duplication analysis — only
their coverage is not counted):

| Excluded | Why |
| --- | --- |
| **Test files** — `**/tests/**`, `**/*.test.ts(x)`, `**/conftest.py`, `packages/web/e2e/**` | Test code is the instrument that measures coverage, not the code being measured. The underlying tools already ignore it: `pytest --cov=<package>` never counts `tests/`, and vitest excludes `*.test.*`. Counting a test suite as "0%-covered product code" is a measurement error, not a coverage gap. |
| **Generated code** — `packages/web/src/api/types.ts` | Generated from the OpenAPI schema by `openapi-typescript`. There is no hand-written logic to test. |
| **Django migrations** — `**/migrations/**` | Auto-generated schema operations. Where a data migration carries real logic, that logic lives in a separately-tested function that the migration calls — the migration module itself is never imported by a test. |
| **Test doubles** — `packages/web/src/features/schedule/engine/GanttEngineStub.ts` | A hand-written stand-in for the canvas engine, used only by component tests. Vitest already leaves it out of its own map; Sonar now agrees. |
| **Repository tooling** — `scripts/**`, `packages/*/scripts/**`, `packages/api/perf/**`, `packages/website/**` | CI gate scripts, seed builders, release helpers, the capacity benchmark harness and the docs-site configuration. None of it ships in an image, wheel or bundle, and no test runner instruments it: `pytest --cov` is scoped to each package's `src/`, and vitest to the module graph under `packages/web/src`. The shell gates *are* tested (`scripts/tests/*.test.sh`) — bash simply produces no coverage report to import. Counting these trees as 0%-covered product code was the same measurement error as counting the test suites. |

What is **not** excluded, on purpose: the custom canvas Gantt renderer
(`packages/web/src/features/schedule/engine/`). It is real product logic — CPM
coordinate math, hit-testing, dependency routing — and its pure helpers are unit
tested rather than hidden from the number. Visual-regression checks guard the
pixels; unit tests guard the logic.

## Visual regression

Screenshot baselines cover the Schedule, the Board, project settings, Reports, an
empty risk register, and a failed burn chart, each in light and dark. The specs
are `packages/web/e2e/visual/*.visual.ts`, run only through
`playwright.visual.config.ts`, so `npx playwright test` does not pick them up.

The `web:e2e:visual` CI job runs nightly and can be started by hand on a merge
request. It does not block a merge yet. It is promoted to blocking after 14
consecutive scheduled runs in which every failure was an intended visual change.

When it fails, download the job artifacts and open
`playwright-report-visual/index.html` to compare the expected, actual, and diff
images.

### Update the baselines

Baselines are valid only in the CI Playwright image on `linux/amd64`. Do not
generate them on the host: the specs skip themselves outside Linux. Run from the
repository root, with the image tag set to `PLAYWRIGHT_BASE_TAG` in
`.gitlab-ci.yml`:

```bash
(cd packages/web && npm run build)
docker run --rm --platform linux/amd64 --ipc=host -e CI=1 \
  -v "$PWD":/src mcr.microsoft.com/playwright:v1.62.1-noble bash -c '
    mkdir /work && cd /src &&
    tar --exclude=node_modules -cf - packages/web docs/api | tar -xf - -C /work &&
    cd /work/packages/web && npm ci --no-audit --no-fund &&
    npx playwright test --config=playwright.visual.config.ts --update-snapshots &&
    cp -r e2e/visual/surfaces.visual.ts-snapshots /src/packages/web/e2e/visual/'
```

On an arm64 host, add `-e TRUEPPM_VISUAL_EMULATED=1`: Chromium crashes under
emulation without it. Look at every changed image before you commit it.

To check a change without updating anything, run the same command without
`--update-snapshots` and without the final `cp`.

## Beyond coverage — does an assertion actually catch a bug?

Coverage answers "did a test *execute* this line?" It does not answer "would a
test *fail* if this line were wrong?" A suite can run every line and still assert
almost nothing. Three techniques close that gap, strongest signal on the
scheduler because it is the core IP:

- **Property-based testing** (Hypothesis) generates thousands of inputs and checks
  invariants that must always hold — a schedule never starts a task before its
  predecessor finishes, float is never negative without a deadline — rather than a handful of
  hand-picked examples. Runs as a deterministic gate on every scheduler MR and,
  under a large stochastic budget, nightly via `scheduler:fuzz-deep`.
- **Contract fuzzing** (Schemathesis) drives every documented API operation with
  generated inputs and flags any unhandled 500 or response that violates the
  declared OpenAPI schema. Runs nightly via `api:fuzz`.
- **Mutation testing** (mutmut) is the direct test of assertion strength: it
  deliberately corrupts the source — flips a `<` to `<=`, a `+` to `-`, a `True` to
  `False` — and reruns the suite. If no test fails, that *mutant* **survived**: the
  line is executed but not actually checked. A surviving mutant points at exactly
  the assertion the suite is missing.

### Running mutation testing

Mutation testing runs against the `trueppm-scheduler` package. It is scoped (via
`[tool.mutmut]` in `packages/scheduler/pyproject.toml`) to the pure-logic
modules — `models.py`, `derive.py`, `cli.py` — where a weak assertion is most
dangerous, plus the first two `engine/` modules, `engine/calendar_math.py` and
`engine/digraph.py`. `engine/forward.py` and `engine/backward.py` will also be mutated
in 0.5, report-only, with no floor until CI has measured them. The rest of the
CPM/Monte-Carlo `engine/` package is the tracked next expansion (#2468); add a module by
its package path (`*/engine/cpm.py`), since a bare `*/cpm.py` can also match a module of
the same name in a sub-package.

```bash
cd packages/scheduler
pip install -e ".[dev]"          # mutmut is in the dev extra
mutmut run                        # corrupt + rerun; writes results into mutants/
mutmut results                    # list surviving mutants
mutmut show <mutant-name>         # see the exact corruption that survived
```

Each survivor is a triage item: write the assertion that would kill it, then rerun.
`mutmut export-cicd-stats` writes `mutants/mutmut-cicd-stats.json`, and
`scripts/check_mutation_score.py` turns that into a single **mutation score** —
the fraction of mutants the suite killed, excluding mutants on lines no test covers
(that is a coverage gap, which the coverage gate already owns, not an
assertion-strength gap).

In CI the run happens only on a pipeline schedule that sets `MUTATION_TEST=true`; it is
not part of the nightly. The cadence is weekly (Saturday 02:00 America/New_York,
`0 2 * * 6`). The first sharded weekly run (2026-12-26, pipeline 3249080457) failed: the
non-engine score was 94.6% against the 95.0% floor, and the engine score passed at 92.5%
against 90.0% ([#5377](https://gitlab.com/trueppm/trueppm/-/issues/5377)).
`scheduler:mutation:shard` splits it into twelve parallel jobs (two for
`models.py`, `derive.py` and `cli.py`, four for `calendar_math.py` and `digraph.py`, six
for the report-only forward and backward passes, dealt round-robin), and
**`scheduler:mutation`** merges them and applies the floors. The report-only set is
scored into `mutmut-passes-stats.json` and never changes the job's result.
`scripts/mutation_shards.py` owns the shard count. A score below a floor goes red and
stays red until the survivor is killed. `scheduler:mutation` also exits `2`, not
measured, on a missing, duplicate or inconsistent shard, or on any gated mutant with
no verdict, so a partial run cannot pass on the mutants it did reach. None of this applies to
the report-only set.

**On a merge request nothing runs by itself.** An MR that changes the measuring
instrument (`packages/scheduler/pyproject.toml`, `scripts/check_mutation_score.py`,
`scripts/mutation_shards.py`, `scripts/mutmut_workers.py`), the mutated code
(`models.py`, `derive.py`, `cli.py`), anything under `engine/`, or the engine kill tests
gets the same jobs as **manual, non-blocking** jobs. Play all twelve shards, then
`scheduler:mutation`. The weekly run is the gate, so a score drop can merge and surface
up to a week later. The driver and score self-tests run on every MR in
`lint:repo-static`.

`MUTATION_MIN` is `0.95`, one point under the lowest score in the nightly record under
mutmut 3.8.0 (96.1-97.2%, 2026-11-14 to 2026-11-25). The pin is now 3.10.0. Raise a floor from a new
multi-run record as the score improves; never lower it to quiet a red.

A mutant that does not terminate is stopped at (its covering tests' time + 3 s) x 5
(`timeout_multiplier` and `timeout_constant` in `[tool.mutmut]`). A timeout counts as a
kill, so each gated scope also caps how many there may be (`MUTATION_MAX_TIMEOUTS` 3,
`MUTATION_ENGINE_MAX_TIMEOUTS` 28; over the cap fails). Each shard job has a 2 h timeout
and stops `mutmut run` itself at `MUTMUT_RUN_BUDGET` (100 min), so it can still report;
whatever a gated shard did not reach then fails the merge job. The arithmetic is in the job comment.

Each shard caps mutmut's worker count at the runner's cgroup CPU quota
(`scripts/mutmut_workers.py`). mutmut defaults to `os.cpu_count()`, which reports the
host's cores, so a runner limited to 6 of 16 cores ran 16 workers, slowed every test,
and turned ordinary mutants into timeouts.

The two gated scopes carry separate floors. `MUTATION_MIN` gates the beachhead
(`models.py`, `derive.py`, `cli.py`) and `MUTATION_ENGINE_MIN` is the floor for the gated
`engine/` modules (0.90, measured 2026-12-19); the job scores each from `mutmut results --all true`
(`check_mutation_score.py --results`). A blended number would let a few dozen new
engine survivors hide among the beachhead's ~3,400 mutants, and would silently
change what the beachhead floor means. Both values, and the date the engine floor
was measured, are published on the
[scheduler conformance page](/architecture/scheduler-conformance/).

`check_mutation_score.py` exits `0` when the score meets the floor and the share of
untested mutants is within its ceiling, `1` when it is measured and either below the
floor or over the `no_tests` ceiling, and **`2` when it could not be measured at all** — a missing,
unparseable or empty stats file. That last state used to exit `0`, and it hid
thirteen consecutive nightly runs that measured nothing (a test read a repo file that
was not listed in `[tool.mutmut] also_copy`, so mutmut's stats pass died inside its
sandbox and every mutant came back `not checked`). If you add a test under
`packages/scheduler/` that reads a file from the package root, add that file to
`also_copy`.

The score excludes `no_tests` mutants, so deleting the test that covers a function
would leave it unchanged. A second gate closes that hole: the share of checked
mutants that no test reached (`no_tests` over every mutant that was generated and
checked; `skipped` mutants are not counted) must stay at or below 5%. Override the
ceiling with `--max-no-tests-share` or the `MUTATION_MAX_NO_TESTS_SHARE` variable.
Like the floor, it only gates when `MUTATION_MIN` is above 0; at `0` the job is
report-only.

mutmut itself is pinned to an exact version in the scheduler's `dev` extra, unlike
its neighbors, because a minor mutmut release changes *what* gets measured. 3.8.0
began mutating `@dataclass` methods, which grew the mutant set by 459 overnight and
broke the run with no change on our side. Bump the pin in its own merge request:
play the manual scheduler mutation jobs on that
merge request, so you see the new score before it merges. Two consequences of
mutmut's sandbox are worth knowing when you write a test: mutated methods gain
sibling attributes such as `xǁTaskǁto_dict__mutmut_orig` on their class and
`mutants_x...__mutmut` dicts on their module, so a test that walks `vars(cls)` must skip
them with `mutmut.is_mutmut_generated_name()`, and the stats pass stops at the first failing
test — one such failure means no mutant runs at all. A test that reads a mutated
module's source text sees mutmut's copy, which carries every mutant as its own
function (`engine/digraph.py` reads about 6,000 lines there), so a size or text
check must skip files containing `__mutmut_`.

### Mutation testing on the API

The API side has its own beachhead, scoped the same way for the same reason:
a narrow, pure-ish computation module where a weak assertion is most
dangerous. `[tool.mutmut]` in `packages/api/pyproject.toml` covers
`apps/projects/utilization.py` — the calendar-aware resource-utilization
engine — chosen over the 5-role RBAC permission matrix because capacity and
utilization computations in this exact shape have already shipped wrong on
green suites twice: capacity reading the zero load of a bare `Task.assignee`
instead of `TaskResource.units`, and progress on an in-progress task reading
as *lost* allocation because `early_start` is the remaining-work date, not
the commitment date.

```bash
cd packages/api
pip install -e ".[dev]"          # mutmut is in the dev extra
python scripts/run_mutation.py    # mutmut run, serial — see the note on the DB below
mutmut results                    # list surviving mutants
mutmut show <mutant-name>         # see the exact corruption that survived
```

Use `run_mutation.py` rather than calling `mutmut run`. It passes
`--max-children=1` and fixes the test database name (`TRUEPPM_TEST_DB`). Without a
fixed name, Django builds and migrates a new `test_test_…` database for each pytest
session mutmut starts. The first mutants that use the database then time out during
that migration and are counted as killed.

The script builds the test database before it starts mutmut, with its own
10-minute limit, so that a slow host is not charged the 180-second per-test limit
for the migrations. If that step fails, the message says the database build failed
and no mutant was tested.

The test database is kept between runs and migrated forward. If the run fails in
that step or in its first pass after you edit a migration or switch branches, drop that database
(the script prints its name) and run again.

`--max-children=1` is not optional the way it is for the scheduler. The
scheduler's mutmut config mutates pure, DB-free code, so its workers can run
in parallel. The API's tests are pytest-django tests against a real
PostgreSQL, and `[tool.mutmut] pytest_add_cli_args` adds `--reuse-db` so each
mutant reuses the one test database the stats pass created rather than
re-migrating per mutant. Parallel mutant workers sharing that one reused
database by name would have no isolation across OS processes — pytest-django
only isolates tests *within* one process — so a parallel run can manufacture
false survivors that are really cross-process DB contention. Serial execution
trades worker parallelism for a score that means what it says.

The stats-collection pass and every per-mutant run are both scoped (via
`pytest_add_cli_args_test_selection`) to the specific test files that exercise
the beachhead module — not pytest's default `testpaths`, which would pull in
the ~3,500-test API suite before mutating a single line. If you add a function
to a mutation-tested module, check it is actually covered by one of the listed
test selectors before trusting its mutants' `no_tests` count: a function
tested only by a *different* file reads as fully uncovered under mutmut even
though the repo's own coverage gate sees it fine — this is what the module's
`compute_team_utilization` did on the first local baseline run, until
`tests/apps/projects/test_overview.py::TestTeamUtilization` was added to the
selector alongside `test_utilization.py`.

In CI this runs as **`api:mutation`** on the nightly schedule, with a score floor
(`MUTATION_MIN`, set in `.gitlab-ci.yml` one point under the lowest score in a
record of six nightly runs). A run below the floor fails the job, and so does one
where more than 5% of the mutants are `no_tests` (no selected test reached them). A
run that cannot be scored fails with exit code `2` and the reason: it measured
nothing, it was stopped at its 50-minute budget with mutants left, or more than five
mutants timed out. A timeout counts as a kill, so a stalled host or database would
otherwise raise the score. The per-mutant durations are kept in the job's
`utilization.py.meta` artifact. On merge requests that change the module or the instrument it runs
as an allowed failure. Ratchet the floor up from a new multi-night record only;
never lower it to quiet a red.

## CI gates

The quality gates that run on every merge request:

- **`lint`** — ruff (Python) and eslint (TypeScript), including `ruff format --check`
  and the design-system token checks.
- **`typecheck`** — `mypy --strict` and `tsc --noEmit`.
- **Per-package coverage floors** — pytest `--cov-fail-under=95` for the scheduler,
  a 93% floor for the MCP package and 85% for the API package; a web coverage floor enforced when the vitest shards are
  stitched.
- **Diff-coverage** — new and changed lines in the MR must be covered
  (`api:diff-coverage`, `web:diff-coverage`), and a check fails the pipeline if a
  file added in the MR is absent from the coverage report entirely.
- **`migration-check`** — `makemigrations --check` proves the committed migrations
  fully describe the models.
- **Schema drift** — the committed OpenAPI schema matches the current code.

Run the fast subset locally before pushing with `make pre-push`; it mirrors the
gates that most commonly fail, in seconds rather than minutes.
