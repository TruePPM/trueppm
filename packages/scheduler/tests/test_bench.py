"""CPM performance benchmark — regression guard for scheduler throughput.

Run by the ``scheduler:bench`` CI check (``scheduler:post-test`` job), which
stores timing as an artifact
and fails if the 500-task chain exceeds 2 s. The 2 s budget is deliberately
conservative (typical run is < 50 ms); the goal is catching catastrophic
regressions (O(n²) graph walk, missing index, accidental full recompute).

Per the Wave 2 scope decision: the bench CI job tracks timing across commits
and alerts on > 20% regression. The 2 s hard limit in this test is the
circuit-breaker for outright failures; the CI artifact-based comparison is
the per-commit regression signal.
"""

from __future__ import annotations

import os
import sys
import time
from collections.abc import Callable
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    MAX_DEPENDENCIES,
    Calendar,
    Dependency,
    DependencyType,
    Project,
    Task,
    find_cycle,
    monte_carlo,
    schedule,
)

# Budgets here assume one uncontended process: xdist workers and coverage tracing
# stretch elapsed time, so CI runs this file in the serial leg.
pytestmark = pytest.mark.wall_clock


def _make_fs_chain(n: int, start: date = date(2026, 1, 4)) -> Project:
    """Build an n-task FS chain — worst-case for forward-pass traversal."""
    tasks = [Task(id=f"t{i}", name=f"Task {i}", duration=timedelta(days=1)) for i in range(n)]
    deps = [
        Dependency(
            predecessor_id=f"t{i}",
            successor_id=f"t{i + 1}",
            dep_type=DependencyType.FS,
            lag=timedelta(0),
        )
        for i in range(n - 1)
    ]
    return Project(
        id="bench",
        name="Bench Project",
        start_date=start,
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(working_days=31, hours_per_day=8.0, timezone="UTC"),
    )


@pytest.mark.parametrize(
    "task_count,budget_s,expected_finish",
    [
        # A 1-day-per-task FS chain occupies the first ``task_count`` working days
        # (Mon-Fri) starting from the project-start floor. ``start_date`` 2026-01-04
        # is a Sunday, so the floor is Mon 2026-01-05 (working day #1). The finish
        # is therefore working day #task_count from Mon 2026-01-05:
        #   100 → Fri 2026-05-22, 500 → Fri 2027-12-03 (both the 5th weekday of
        #   their week, since 100 and 500 are ≡ 0 mod 5).
        (100, 1.0, date(2026, 5, 22)),
        (500, 2.0, date(2027, 12, 3)),
    ],
    ids=["100-tasks", "500-tasks"],
)
def test_schedule_performance(task_count: int, budget_s: float, expected_finish: date) -> None:
    """schedule() must complete within budget_s AND land on the exact finish date.

    The exact-finish assertion turns the bench into a correctness guard too: a
    fast-but-wrong scheduler (e.g. one that skips a working-day advance) would keep
    ``scheduler:bench`` green on the old ``result is not None`` + task-count checks
    alone (#1511). The nth-working-day finish is the computable oracle.
    """
    project = _make_fs_chain(task_count)

    # Warm-up: first call may include import-time costs.
    schedule(project)

    # Timed run.
    t0 = time.perf_counter()
    result = schedule(project)
    elapsed = time.perf_counter() - t0

    assert len(result.tasks) == task_count
    assert result.project_finish == expected_finish
    assert elapsed < budget_s, (
        f"schedule() on {task_count}-task chain took {elapsed:.3f}s — budget is {budget_s}s. "
        "This indicates a performance regression. Profile with cProfile before investigating."
    )


def _emit_target_evidence(
    record_property: Callable[[str, object], None],
    case: str,
    elapsed_s: float,
    target_s: float,
) -> None:
    """Report a measured time against its documented target without gating on it.

    The gating assertion in each case stays the loose tripwire (shared CI runners are
    several times slower than the laptops the targets were measured on). The documented
    target is evidence only: it lands in the junit XML as ``bench_<case>_*`` properties
    and in the ``-s`` / failure output as one ``BENCH-TARGET`` line, so drift toward or
    past the published table is visible without failing the build (#3786).
    """
    record_property(f"bench_{case}_elapsed_ms", round(elapsed_s * 1000, 3))
    record_property(f"bench_{case}_target_ms", round(target_s * 1000, 3))
    record_property(f"bench_{case}_within_target", elapsed_s <= target_s)
    verdict = "within" if elapsed_s <= target_s else "OVER"
    print(
        f"BENCH-TARGET {case}: {elapsed_s * 1000:.1f} ms vs documented "
        f"{target_s * 1000:.0f} ms ({verdict}; evidence only, not gating)"
    )


def _make_mixed_topology(n: int, start: date = date(2026, 1, 5)) -> Project:
    """Build an n-task mixed-topology project with ~2n dependencies.

    A pure FS chain (test above) exercises the deepest single forward path but a
    thin graph. A real schedule fans out: every task also links to its
    grandparent with a rotating dependency type, roughly doubling the edge count
    and mixing FS/SS/FF constraint propagation. All edges point from a lower to a
    higher index, so the graph stays acyclic no matter how the links interleave.
    """
    tasks = [Task(id=f"t{i}", name=f"Task {i}", duration=timedelta(days=1)) for i in range(n)]
    rotating = [DependencyType.FS, DependencyType.SS, DependencyType.FF]
    deps = [
        Dependency(
            predecessor_id=f"t{i - 1}",
            successor_id=f"t{i}",
            dep_type=DependencyType.FS,
            lag=timedelta(0),
        )
        for i in range(1, n)
    ]
    deps += [
        Dependency(
            predecessor_id=f"t{i - 2}",
            successor_id=f"t{i}",
            dep_type=rotating[i % 3],
            lag=timedelta(0),
        )
        for i in range(2, n)
    ]
    return Project(
        id="bench-mixed",
        name="Bench Mixed",
        start_date=start,
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(working_days=31, hours_per_day=8.0, timezone="UTC"),
    )


def test_schedule_large_mixed_topology_performance() -> None:
    """schedule() on 5,000 tasks / ~10,000 mixed-type deps must stay near-linear.

    This is a throughput tripwire, not a tight SLA (#1862): a healthy run is well
    under 200 ms, so the 5 s budget is a comfortable ~25x headroom on CI while
    still failing loudly on a super-linear regression (an accidental O(n²) graph
    walk on 5,000 tasks is ~25M ops and would blow past 5 s immediately).
    """
    project = _make_mixed_topology(5_000)
    assert len(project.dependencies) >= 9_990  # ~2n edges

    schedule(project)  # warm-up (import/JIT-style first-call costs)

    t0 = time.perf_counter()
    result = schedule(project)
    elapsed = time.perf_counter() - t0

    assert len(result.tasks) == 5_000
    assert elapsed < 5.0, (
        f"schedule() on a 5,000-task / ~10,000-dep mixed graph took {elapsed:.3f}s — "
        "budget is 5.0s. This indicates a super-linear regression; profile with cProfile."
    )


# task_count -> (loose gating budget, documented target). 1,000 and 10,000 are the two
# CPM rows of the published performance table; 50,000 has no documented target.
@pytest.mark.parametrize(
    ("task_count", "budget_s", "target_s"),
    [(1_000, 2.0, 0.050), (10_000, 10.0, 0.500), (50_000, 30.0, None)],
)
def test_schedule_large_mixed_topology_scales_linearly(
    task_count: int,
    budget_s: float,
    target_s: float | None,
    record_property: Callable[[str, object], None],
) -> None:
    """schedule() at 1,000, 10,000 and 50,000 tasks (~2 edges per task) stays near-linear (#3825).

    Measured on an Apple-silicon laptop: 10,000 tasks / ~20k edges about 0.13 s and
    50,000 tasks / ~100k edges about 1.2 s (181 MB peak RSS). The budgets are ~10-25x
    that so a loaded CI runner passes while a super-linear regression (O(n^2) at 50,000
    tasks is 2.5 billion steps) fails loudly. The 50,000-task case also pins that the
    network clears MAX_DEPENDENCIES, which bound it exactly at the old 100,000 cap.

    The 1,000 and 10,000 cases are the documented CPM targets (<50 ms and <500 ms,
    #3786): the loose budget is what gates, the target is emitted as evidence only.
    """
    project = _make_mixed_topology(task_count)
    assert len(project.dependencies) >= 2 * task_count - 5
    assert len(project.dependencies) <= MAX_DEPENDENCIES

    if target_s is not None:
        schedule(project)  # warm-up: the documented figures are steady-state

    t0 = time.perf_counter()
    result = schedule(project)
    elapsed = time.perf_counter() - t0

    if target_s is not None:
        _emit_target_evidence(record_property, f"cpm_{task_count}_tasks", elapsed, target_s)

    assert len(result.tasks) == task_count
    assert elapsed < budget_s, (
        f"schedule() on a {task_count:,}-task / ~{len(project.dependencies):,}-dep mixed "
        f"graph took {elapsed:.3f}s — budget is {budget_s}s. Super-linear regression; profile."
    )


def test_find_cycle_10k_performance(record_property: Callable[[str, object], None]) -> None:
    """find_cycle() on 10,000 tasks: acyclic fast path, then one back edge is found (#3786).

    The documented target is <10 ms for 10,000 tasks; the gating tripwire is 1 s
    (~100x), because the target is evidence only. The acyclic result must be falsy and
    the same graph with one back edge must name a cycle through it, so a fast
    always-acyclic implementation fails the correctness half.
    """
    n = 10_000
    edges = [(f"t{i - 1}", f"t{i}") for i in range(1, n)]
    edges += [(f"t{i - 2}", f"t{i}") for i in range(2, n)]

    find_cycle(edges)  # warm-up
    t0 = time.perf_counter()
    acyclic = find_cycle(edges)
    elapsed = time.perf_counter() - t0

    _emit_target_evidence(record_property, "cycle_detection_10000_tasks", elapsed, 0.010)
    assert not acyclic
    assert acyclic.cycle is None
    assert elapsed < 1.0, (
        f"find_cycle() on a {n:,}-task / {len(edges):,}-edge acyclic graph took {elapsed:.3f}s "
        "— budget is 1.0s. Super-linear regression; profile."
    )

    cyclic = find_cycle([*edges, (f"t{n - 1}", "t0")])
    assert cyclic.cycle is not None
    assert cyclic.cycle[0] == cyclic.cycle[-1]


def test_find_cycle_10k_rejection_performance(
    record_property: Callable[[str, object], None],
) -> None:
    """find_cycle() rejecting one proposed edge that closes a short loop in 10,000 tasks.

    This is the refused ``POST /dependencies/`` shape: the network was acyclic and
    the new edge closes a two-task loop near its middle. The cycle is read from the
    pairs that can lie on a cycle, not from the whole network (#3785), so this is
    recorded against the same <10 ms target as the success path. The tripwire is 1 s, as there.
    """
    n = 10_000
    edges = [(f"t{i - 1}", f"t{i}") for i in range(1, n)]
    edges += [(f"t{i - 2}", f"t{i}") for i in range(2, n)]
    k = n // 2
    edges.append((f"t{k + 1}", f"t{k}"))

    find_cycle(edges)  # warm-up
    t0 = time.perf_counter()
    rejected = find_cycle(edges)
    elapsed = time.perf_counter() - t0

    _emit_target_evidence(record_property, "cycle_rejection_10000_tasks", elapsed, 0.010)
    assert rejected.cycle == [f"t{k}", f"t{k + 1}", f"t{k}"]
    assert elapsed < 1.0, (
        f"find_cycle() rejecting one edge in a {n:,}-task graph took {elapsed:.3f}s "
        "— budget is 1.0s. Super-linear regression; profile."
    )


def test_find_cycle_10k_long_loop_rejection_performance(
    record_property: Callable[[str, object], None],
) -> None:
    """find_cycle() rejecting one proposed edge that closes a loop through all 10,000 tasks.

    The worst shape for the cycle-core read (#3785): every task lies on a cycle, so
    nothing is trimmed and the rejection is not faster than building the whole
    network. It is recorded against the same <10 ms target so the gap stays visible;
    the tripwire is 1 s, as above.
    """
    n = 10_000
    edges = [(f"t{i - 1}", f"t{i}") for i in range(1, n)]
    edges += [(f"t{i - 2}", f"t{i}") for i in range(2, n)]
    edges.append((f"t{n - 1}", "t0"))

    find_cycle(edges)  # warm-up
    t0 = time.perf_counter()
    rejected = find_cycle(edges)
    elapsed = time.perf_counter() - t0

    _emit_target_evidence(record_property, "cycle_rejection_long_loop_10000_tasks", elapsed, 0.010)
    assert rejected.cycle is not None
    assert rejected.cycle[0] == rejected.cycle[-1] == "t0"
    # The shortest way round takes the two-step edges, so about half the tasks.
    assert len(rejected.cycle) == n // 2 + 2
    assert elapsed < 1.0, (
        f"find_cycle() rejecting a long loop in a {n:,}-task graph took {elapsed:.3f}s "
        "— budget is 1.0s. Super-linear regression; profile."
    )


def _make_pert_chain(n: int, start: date = date(2026, 1, 5)) -> Project:
    """An n-task FS chain where every task carries a three-point PERT estimate.

    Every task samples from a PERT-Beta each run, so the Monte Carlo simulation
    does real per-run work on all n tasks rather than short-circuiting on
    deterministic durations.
    """
    tasks = [
        Task(
            id=f"t{i}",
            name=f"Task {i}",
            duration=timedelta(days=3),
            optimistic_duration=timedelta(days=2),
            most_likely_duration=timedelta(days=3),
            pessimistic_duration=timedelta(days=6),
        )
        for i in range(n)
    ]
    deps = [
        Dependency(
            predecessor_id=f"t{i - 1}",
            successor_id=f"t{i}",
            dep_type=DependencyType.FS,
            lag=timedelta(0),
        )
        for i in range(1, n)
    ]
    return Project(
        id="bench-mc",
        name="Bench MC",
        start_date=start,
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(working_days=31, hours_per_day=8.0, timezone="UTC"),
    )


def test_monte_carlo_large_run_performance(
    record_property: Callable[[str, object], None],
) -> None:
    """monte_carlo() on 1,000 PERT tasks x 10,000 runs must stay well-bounded.

    10M task-samples is the stress case the vectorized sampler is built for; a
    healthy run is under ~1 s, so the 8 s budget is a generous tripwire (#1862).
    A regression that de-vectorizes the sampler (a Python per-run loop) would push
    this into tens of seconds and trip the budget. The percentile ordering assert
    doubles the bench as a correctness guard — a broken sampler that returns fast
    garbage would violate P50 <= P80 <= P95.
    """
    project = _make_pert_chain(1_000)

    t0 = time.perf_counter()
    result = monte_carlo(project, runs=10_000, seed=1862)
    elapsed = time.perf_counter() - t0

    # Documented target (<500 ms, scheduler-engine skill table) is evidence only; the
    # 8.0 s gate below is unchanged.
    _emit_target_evidence(record_property, "monte_carlo_1000_tasks_10000_runs", elapsed, 0.500)

    assert result.p50 <= result.p80 <= result.p95
    assert elapsed < 8.0, (
        f"monte_carlo() on 1,000 tasks x 10,000 runs took {elapsed:.3f}s — budget is 8.0s. "
        "This indicates a Monte Carlo throughput regression; profile with cProfile."
    )


def _make_documented_mc_project(n: int = 200, start: date = date(2026, 1, 5)) -> Project:
    """The project shape ``monte_carlo()``'s docstring quotes a timing for.

    ``n`` PERT tasks on an FS spine, plus a grandparent link cycling through all
    four dependency types with a 0-4 day lag, so the run exercises every edge
    formula and the lag-delta table rather than a bare chain.
    """
    tasks = _make_pert_chain(n).tasks
    rotating = [DependencyType.FS, DependencyType.SS, DependencyType.FF, DependencyType.SF]
    deps = [Dependency(predecessor_id=f"t{i - 1}", successor_id=f"t{i}") for i in range(1, n)]
    deps += [
        Dependency(
            predecessor_id=f"t{i - 2}",
            successor_id=f"t{i}",
            dep_type=rotating[i % 4],
            lag=timedelta(days=i % 5),
        )
        for i in range(2, n)
    ]
    return Project(
        id="bench-mc-documented",
        name="Bench MC documented",
        start_date=start,
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(),
    )


def test_monte_carlo_documented_200_task_timing() -> None:
    """The ``monte_carlo()`` docstring's 200-task x 10,000-run figure stays true (#3859).

    The docstring quotes ~60-100 ms on a current laptop for this shape (measured
    88 ms on Apple Silicon, numpy 2.4). This asserts a **loose sanity bound** of
    2 s — ~20x headroom — because a shared CI runner is several times slower than
    the laptop the figure was measured on and a tight budget would flake. It
    catches the failure that matters: the published claim drifting false by an
    order of magnitude (a de-vectorized sampler, a per-run Python loop) while
    nothing notices. If this trips, re-measure and restate the docstring figure.
    """
    project = _make_documented_mc_project()
    assert len(project.tasks) == 200

    monte_carlo(project, runs=10_000, seed=3859)  # warm-up

    t0 = time.perf_counter()
    result = monte_carlo(project, runs=10_000, seed=3859)
    elapsed = time.perf_counter() - t0

    assert result.runs == 10_000
    assert result.p50 <= result.p80 <= result.p95
    assert elapsed < 2.0, (
        f"monte_carlo() on 200 tasks x 10,000 runs took {elapsed:.3f}s — budget is 2.0s. "
        "The monte_carlo() docstring quotes ~60-100 ms for this shape; re-measure and "
        "restate it, or profile for a throughput regression."
    )


def _make_distinct_lag_project(n_tasks: int, n_lags: int, task_days: int) -> Project:
    """A serial chain of ``n_tasks`` with ``n_lags`` distinct FS lag values.

    The lag-delta table holds one array per distinct ``(dep_type, lag)`` key and
    each array is ``index_size`` (the whole working-day span) cells long, so the
    table scales with distinct lags x span and NOT with ``runs`` (#4129).
    """
    tasks = [
        Task(id=f"t{i}", name=f"Task {i}", duration=timedelta(days=task_days))
        for i in range(n_tasks)
    ]
    deps = [
        Dependency(
            predecessor_id=f"t{i - 1}",
            successor_id=f"t{i}",
            dep_type=DependencyType.FS,
            lag=timedelta(days=1 + (i % n_lags)),
        )
        for i in range(1, n_tasks)
    ]
    return Project(
        id="bench-lag",
        name="Bench Lag Project",
        start_date=date(2026, 1, 5),
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(working_days=31, hours_per_day=8.0, timezone="UTC"),
    )


def test_monte_carlo_lag_delta_table_peak_memory() -> None:
    """The lag-delta table is int32 and its footprint is asserted, not just its time (#4129).

    150 distinct FS lags over a 1,000 x 8-day chain is 150 x index_size cells. Measured
    with ``tracemalloc`` (numpy allocations are traced; portable where RSS is not):
    float64 storage peaked at ~112 MB, int32 at ~63 MB. The 85 MB bound sits between
    the two, so reverting to float64 fails it while allocator noise does not.
    """
    import tracemalloc

    project = _make_distinct_lag_project(1_000, 150, 8)

    tracemalloc.start()
    try:
        result = monte_carlo(project, runs=50, seed=4129)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert result.p50 <= result.p80 <= result.p95
    assert peak < 85_000_000, (
        f"peak {peak / 1e6:.1f} MB — the lag-delta table is no longer int32 "
        "(float64 storage peaks at ~112 MB on this shape)."
    )


def test_monte_carlo_forward_pass_peak_memory() -> None:
    """The forward pass runs over row chunks, and its peak is asserted, not just its time (#3824).

    8,000 PERT tasks x 2,000 runs (16M cells: two chunks at the 8M-cell budget).
    The pass holds ES and EF (16 bytes a cell) plus the instant ordinal, display
    flag and deficit for milestone and zero-base columns only (:class:`_InstantColumns`;
    this shape has none). Chunked, ``tracemalloc`` peaks at ~267 MB, 128 MB of which
    is the float64 sampled-duration matrix, held whole at this size (below
    ``_MC_SAMPLED_MATRIX_CELLS``). Unchunked it peaks at ~395 MB, and with the
    instant values held for every column (29 bytes a cell) at ~371 MB chunked and
    ~603 MB unchunked. The 330 MB bound sits below both regressions, so either fails
    it while allocator noise does not. (The shape was 4,000 tasks until #4955
    doubled the chunk budget: that shape now fits one chunk.)
    """
    import tracemalloc
    from dataclasses import replace

    base = _make_mixed_topology(8_000)
    project = replace(
        base,
        tasks=[
            replace(
                t,
                optimistic_duration=timedelta(days=1),
                most_likely_duration=timedelta(days=2),
                pessimistic_duration=timedelta(days=5),
            )
            for t in base.tasks
        ],
    )

    tracemalloc.start()
    try:
        result = monte_carlo(project, runs=2_000, seed=3824)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert result.p50 <= result.p80 <= result.p95
    assert peak < 330_000_000, (
        f"peak {peak / 1e6:.1f} MB — the Monte Carlo forward pass is no longer chunked "
        "over runs (~395 MB unchunked), or holds the instant values for every column "
        "again (~371 MB)."
    )


def test_monte_carlo_replayed_durations_peak_memory(monkeypatch: pytest.MonkeyPatch) -> None:
    """Past the cell budget the sampled-duration matrix is replayed, not held (#3824).

    The same 8,000 PERT tasks x 2,000 runs as above, with the replay threshold forced
    to zero so the shape stays cheap enough for the blocking pipeline. Held whole,
    ``tracemalloc`` peaks at ~267 MB; replayed it peaks at ~206 MB, which is one
    forward chunk plus its row block of durations. The 240 MB bound sits between the
    two, so holding the 128 MB matrix again fails it. (Before :class:`_InstantColumns`
    the two were ~371 MB and ~309 MB.) The seeded percentiles are the whole-matrix
    ones (the byte-for-byte check is in test_monte_carlo_chunking.py).
    """
    import tracemalloc
    from dataclasses import replace

    from trueppm_scheduler.engine.montecarlo import run as mc_run

    base = _make_mixed_topology(8_000)
    project = replace(
        base,
        tasks=[
            replace(
                t,
                optimistic_duration=timedelta(days=1),
                most_likely_duration=timedelta(days=2),
                pessimistic_duration=timedelta(days=5),
            )
            for t in base.tasks
        ],
    )
    monkeypatch.setattr(mc_run, "_MC_SAMPLED_MATRIX_CELLS", 0)

    tracemalloc.start()
    try:
        result = monte_carlo(project, runs=2_000, seed=3824)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert (result.p50, result.p80, result.p95) == (
        date(2097, 7, 22),
        date(2097, 10, 2),
        date(2097, 12, 5),
    )
    assert peak < 240_000_000, (
        f"peak {peak / 1e6:.1f} MB — the sampled-duration matrix is held whole again "
        "(held, this shape peaks at ~267 MB)."
    )


@pytest.mark.parametrize(
    ("n_tasks", "runs", "max_chunks"),
    [(10_000, 1_000, 2), (50_000, 1_000, 7)],
)
def test_monte_carlo_forward_chunk_count_stays_small(
    n_tasks: int, runs: int, max_chunks: int
) -> None:
    """The forward pass runs in few chunks at the 10k and 50k envelope (#4955).

    Each chunk re-walks every task in a Python loop, so the pass costs
    ``chunks x tasks`` of fixed numpy-call overhead: at 50,000 tasks x 1,000 runs the
    old 4M-cell budget made 13 chunks and ran ~6.5 s against ~4.9 s unchunked. Wall
    time is too host-dependent to assert, so this pins the structural quantity that
    drives it. The bounds are the 8M-cell rule's counts (2 and 7); the old rule
    gives 3 and 13.
    """
    from trueppm_scheduler.engine.montecarlo.run import _mc_forward_chunk_rows

    rows = _mc_forward_chunk_rows(runs, n_tasks)
    chunks = -(-runs // rows)
    assert chunks <= max_chunks, (
        f"{chunks} forward-pass chunks at {n_tasks} tasks x {runs} runs (bound {max_chunks}) — "
        "per-chunk loop overhead regresses wall time (#4955); raise the cell budget or cut "
        "the per-chunk cost."
    )


def test_monte_carlo_max_lag_delta_cells_rejects_before_allocating() -> None:
    """A request-scoped ``max_lag_delta_cells`` rejects an over-cap table (#4129)."""
    import tracemalloc

    from trueppm_scheduler import InvalidScheduleInput

    project = _make_distinct_lag_project(400, 60, 5)

    tracemalloc.start()
    try:
        with pytest.raises(InvalidScheduleInput, match="lag-delta table would exceed 10,000"):
            monte_carlo(project, runs=10, seed=1, max_lag_delta_cells=10_000)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert peak < 5_000_000


def _make_realistic_project(n: int) -> Project:
    """A branching project with PERT, percent-complete and pinned-start tasks."""
    import random

    rng = random.Random(1)
    tasks: list[Task] = []
    deps: list[Dependency] = []
    for i in range(n):
        extra: dict[str, object] = {}
        if i % 5 == 0:
            extra.update(
                optimistic_duration=timedelta(days=1),
                most_likely_duration=timedelta(days=3),
                pessimistic_duration=timedelta(days=6),
            )
        if i % 7 == 0:
            extra["percent_complete"] = 25.0
        if i % 11 == 0:
            extra["planned_start"] = date(2026, 2, 2) + timedelta(days=rng.randint(0, 60))
        tasks.append(
            Task(
                id=f"t{i}",
                name=f"Task {i}",
                duration=timedelta(days=rng.randint(1, 10)),
                **extra,  # type: ignore[arg-type]
            )
        )
        if i:
            for p in {rng.randrange(max(0, i - 30), i) for _ in range(2)}:
                deps.append(
                    Dependency(
                        predecessor_id=f"t{p}",
                        successor_id=f"t{i}",
                        dep_type=DependencyType.FS,
                        lag=timedelta(0),
                    )
                )
    return Project(
        id="bench",
        name="Bench",
        start_date=date(2026, 1, 5),
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(working_days=31, hours_per_day=8.0, timezone="UTC"),
    )


def _count_validation_work(project: Project) -> tuple[int, int]:
    """Run ``_validate_project`` and count its two avoidable costs, not its seconds.

    Returns ``(label_builds, chain_walks)``: how many times validation called
    ``_short_repr`` (the helper every error-message label is built from) and how many
    times it ran the O(tasks + dependencies) longest-chain walk. Both are what #4711
    removed from the valid-input path, and a counter sees their return on any host.
    """
    from trueppm_scheduler.engine import _validate_project

    calls = {"label": 0, "chain": 0}
    patched: list[tuple[object, str, object]] = []

    def counting(original: object, key: str) -> object:
        def wrapper(*args: object, **kwargs: object) -> object:
            calls[key] += 1
            return original(*args, **kwargs)  # type: ignore[operator]

        return wrapper

    # Each submodule binds its own copy of the helper at import, so patching one
    # namespace misses the others; patch every binding that validation can reach.
    for mod in list(sys.modules.values()):
        if mod is None or not getattr(mod, "__name__", "").startswith("trueppm_scheduler"):
            continue
        for name, key in (("_short_repr", "label"), ("_longest_chain_days", "chain")):
            original = getattr(mod, name, None)
            if original is not None:
                patched.append((mod, name, original))
                setattr(mod, name, counting(original, key))
    # A renamed helper must fail loudly here, not count 0 and pass vacuously.
    patched_names = {name for _, name, _ in patched}
    for helper_name in ("_short_repr", "_longest_chain_days"):
        assert helper_name in patched_names, f"{helper_name} was not patched"
    try:
        _validate_project(project)
    finally:
        for mod, name, original in patched:
            setattr(mod, name, original)
    return calls["label"], calls["chain"]


def test_input_validation_stays_a_small_share_of_schedule() -> None:
    """Validation of a valid project builds no labels and walks no chain (#4711, #4898).

    #4711 found validation at 24-31% of ``schedule()`` at 10k tasks because every
    valid field built an error-message f-string it never used, and a later change
    added an unconditional longest-chain walk. This test used to time validation as
    a share of ``schedule()`` and assert under 15%; on a loaded CI runner that ratio
    wandered across the budget with no code change, so it reddened ``main`` and
    unrelated MRs. It now counts the work instead: a valid 10,000-task project must
    reach no error-label construction (``_short_repr``) and skip the chain walk. Those
    two costs are what the ratio guarded, and a count does not depend on host load or
    on coverage tracing, so it also runs under ``--cov``.
    """
    project = _make_realistic_project(10_000)
    labels, chain_walks = _count_validation_work(project)
    assert labels == 0, (
        f"validating a valid 10,000-task project built {labels} error labels; each "
        "valid field must take the exact-type fast path and format nothing (#4711)."
    )
    assert chain_walks == 0, (
        f"validating a valid 10,000-task project ran the longest-chain walk {chain_walks} "
        "time(s); the serial bound already passes, so it must be skipped (#4711)."
    )


# --- At the MAX_DEPENDENCIES cap (#3825) --------------------------------------------
# The default benchmarks above reach ~100,000 edges, 40% of the cap. These two run the
# project at the cap itself. They are slow (tens of seconds, hundreds of MB), so they
# are opt-in: set TRUEPPM_SLOW_BENCH=1 (the ``slow`` marker is for selection with -m).

_slow_bench = pytest.mark.skipif(
    os.environ.get("TRUEPPM_SLOW_BENCH") != "1",
    reason="at-the-cap benchmark; set TRUEPPM_SLOW_BENCH=1 to run",
)


def _make_cap_topology(edges: int = MAX_DEPENDENCIES, tasks: int = 100_000) -> Project:
    """A ``tasks``-task mixed-type network with exactly ``edges`` dependencies.

    Starts from the ~2-per-task mixed topology and adds FS links from three tasks back
    until the edge count is reached, so every edge still points low index to high
    index and the graph stays acyclic.
    """
    project = _make_mixed_topology(tasks)
    deps = list(project.dependencies)
    i = 3
    while len(deps) < edges:
        deps.append(
            Dependency(
                predecessor_id=f"t{i - 3}",
                successor_id=f"t{i}",
                dep_type=DependencyType.FS,
                lag=timedelta(0),
            )
        )
        i += 1
    return Project(
        id="bench-cap",
        name="Bench Cap",
        start_date=project.start_date,
        tasks=project.tasks,
        dependencies=deps[:edges],
        calendar=project.calendar,
    )


@pytest.mark.slow
@_slow_bench
def test_schedule_at_max_dependencies_cap() -> None:
    """schedule() on 100,000 tasks at exactly MAX_DEPENDENCIES edges is accepted and bounded.

    One-off runs with the cap lifted on an Apple-silicon laptop measured 3.5 s at
    ~300k edges; the 120 s budget is a loose tripwire for a super-linear regression.
    """
    project = _make_cap_topology()
    assert len(project.dependencies) == MAX_DEPENDENCIES

    t0 = time.perf_counter()
    result = schedule(project)
    elapsed = time.perf_counter() - t0

    assert len(result.tasks) == 100_000
    assert elapsed < 120.0, f"schedule() at the edge cap took {elapsed:.1f}s (budget 120s)"


@pytest.mark.slow
@_slow_bench
def test_monte_carlo_at_max_dependencies_cap_stays_bounded() -> None:
    """monte_carlo() with few runs on a project at the edge cap finishes within a budget.

    The cap adds no product term beyond the lag-delta table, which is bounded by
    distinct lags x index span (see the test below), so Monte Carlo cost at the cap is
    runs x edges and ``runs=5`` keeps it to a smoke check of that claim.
    """
    project = _make_cap_topology()

    t0 = time.perf_counter()
    result = monte_carlo(project, runs=5, seed=3825)
    elapsed = time.perf_counter() - t0

    assert result.p50 <= result.p80 <= result.p95
    assert elapsed < 300.0, f"monte_carlo(runs=5) at the edge cap took {elapsed:.1f}s (budget 300s)"


def test_many_distinct_lags_still_trip_max_lag_delta_cells() -> None:
    """Raising MAX_DEPENDENCIES does not lift MAX_LAG_DELTA_CELLS.

    The delta table is distinct (type, lag) keys x index span and does not depend on
    the edge count, so a project with many distinct lags is still refused by the
    default cap before any table is allocated.
    """
    from trueppm_scheduler import InvalidScheduleInput

    project = _make_distinct_lag_project(600, 600, 8)

    with pytest.raises(InvalidScheduleInput, match="lag-delta table would exceed"):
        monte_carlo(project, runs=2, seed=1)
