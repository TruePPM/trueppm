---
name: test-strategy
model: sonnet
description: >
  Design test strategies for TruePPM features. Use when planning tests for new features,
  reviewing test coverage, or creating test fixtures. Covers unit tests (pytest, vitest,
  jest), integration tests (API with real PostgreSQL), E2E tests (Playwright, Detox),
  and scheduling engine validation (mathematical correctness).
---

# Test Strategy Skill

Design comprehensive test plans for TruePPM.

## Deliverable Quality Dimensions → Test Coverage Mapping

A complete test plan covers all eight quality dimensions. Map each to the test type
that best exercises it:

| Dimension | What to test | Test type |
|-----------|-------------|-----------|
| **Performance** | Correct output for all input combinations, acceptance criteria | Unit + integration |
| **Conformity** | API response shape matches OpenAPI schema, UI matches design spec | Contract tests (schemathesis), snapshot |
| **Reliability** | Idempotency (same input → same output), no flakiness, determinism | Property-based, repeated-run |
| **Resilience** | Error paths, timeouts, partial failures, offline mode, retry exhaustion | Unit (error branches) + integration (chaos) |
| **Satisfaction** | Critical user flows complete successfully end-to-end | E2E (Playwright; web only — see Mobile below) |
| **Uniformity** | Consistent behavior across similar endpoints/components | Integration, visual regression |
| **Efficiency** | No N+1 queries, page size limits enforced, Gantt renders within budget | Benchmark, query count assertions |
| **Sustainability** | No deprecated imports, no circular deps, coverage doesn't regress | Static analysis + coverage gate |

When a test plan is missing coverage for a dimension, call it out explicitly.

## Testing Pyramid
- **Unit tests** (70%): Pure functions, model methods, serializer validation, React components.
  Fast, isolated, no DB/network. Pytest for Python, vitest for web. **Mobile has no
  unit runner installed** — see Mobile below.
- **Integration tests** (20%): API endpoints with real PostgreSQL + Redis via Docker.
  Test auth, RBAC, serialization, side effects (Celery tasks, WS events).
  Pytest-django with `@pytest.mark.django_db`.
- **E2E tests** (10%): Critical user flows through real UI. Playwright for web.
  Login → create project → add tasks → view Gantt → export. Kept minimal — break = investigate.
  **Not mobile** — see Mobile below.

## Mobile — there is no runnable test suite today

`packages/mobile` is a scaffold: a navigation shell over placeholder screens,
with typed boundaries where the offline store, sync client, auth, and API client
will go. **Do not plan mobile tests against a harness that does not exist.**

- No test runner is installed. `jest`, `detox`, and `@nozbe/watermelondb` are
  all absent from `packages/mobile/package.json`.
- CI runs `mobile:lint` and `mobile:type-check` only, both scoped to `src/`.
- Detox was *scaffolded* and never installed; the config and its six flow files
  were deleted in #3367 because they could not run. **#1599 restores a runnable
  Detox gate together with the native `android/` / `ios/` projects it needs.**
- Until #1599, a mobile test plan's honest output is "blocked on #1599", not a
  suite. ADR-0026 §Detox E2E remains the target shape once the harness exists.

## Scheduler Engine Tests (Special Category)
The scheduling engine requires mathematical correctness tests:
- **Known-answer tests**: Hand-calculated CPM results for small graphs (3-10 tasks).
  Compare engine output to known correct values for early/late start/finish, float, critical path.
- **Property-based tests**: For any valid DAG, verify: total_float ≥ 0 when no task has a deadline, critical path tasks
  have total_float = 0, project duration = latest critical early_finish.
- **Monte Carlo statistical tests**: For known distributions, verify P50/P80/P95 converge
  to analytical values within 2% over 10,000 runs.
- **Regression tests**: Every bug fix includes a test case that reproduces the bug.
- **Performance benchmarks**: CPM on 1K/5K/10K tasks, tracked across commits.

## For Each Feature, Produce:
1. Test categories needed (unit / integration / E2E)
2. Specific test cases with expected outcomes
3. Edge cases to cover
4. Test fixtures / factory setup (factory_boy for Django, or similar)
5. Mock boundaries (what to mock, what to test with real dependencies)

## Fixture Strategy
- Django: factory_boy factories for all models (ProjectFactory, TaskFactory, etc.)
- Web: MSW (Mock Service Worker) for API mocking in component tests
- Mobile: none yet — WatermelonDB lands with #41, the runner with #1599
- Scheduler: JSON fixtures for known-answer CPM/MC test cases stored in tests/fixtures/

## Before reporting a coverage gap, prove the test is absent

A "no test covers X" finding is a claim about the whole test tree. Before reporting one:
- Grep every test location for the component, hook, endpoint path and user-visible strings: `packages/api/tests`, the co-located `*.test.ts(x)`, and `packages/web/e2e/`.
- Search by behavior as well as by name.
- Quote the search you ran in the finding.

An endpoint with backend tests and no web consumer is not uncovered. In an API-first codebase it may be consumed by MCP or integrators. Check `packages/mcp` and the changelog's claims before calling a missing UI caller a gap.

## Coverage Requirements
- Overall: ≥80%
- Scheduler engine: ≥95% (this is the core IP)
- API endpoints: ≥85%
- React components: ≥70% (UI tests have diminishing returns)
- Mobile: no coverage gate — there is no runnable suite to measure (#1599)
