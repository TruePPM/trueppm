"""The multi-calendar Monte Carlo path converts columns to the union ruler per calendar (#4710).

Converting an exclusive offset in calendar c to the union ruler is a fixed function
of c, so the engine tabulates it once per calendar and gathers whole column groups
in place instead of re-running a searchsorted per column. These tests pin that the
result is unchanged (values captured from the per-column implementation it replaced)
and that one extra calendar costs an index-sized table, not a runs x tasks matrix.
"""

from __future__ import annotations

import hashlib
import tracemalloc
from datetime import date, timedelta
from typing import Any

import numpy as np
import pytest

from trueppm_scheduler import Calendar, DateRange, Dependency, Project, Task, engine, monte_carlo
from trueppm_scheduler.engine.montecarlo import run as mc_run
from trueppm_scheduler.models import DependencyType

START = date(2026, 3, 2)  # Monday


def _mixed_project() -> Project:
    """Thirty PERT tasks over three calendars, FS/SS/FF/SF edges and a milestone."""
    cals = {
        "seven": Calendar(working_days=0b111_1111),
        "tue_sat": Calendar(
            working_days=0b101_1110 << 0,
            exceptions=(DateRange(start=date(2026, 4, 7), end=date(2026, 4, 9)),),
        ),
    }
    keys: list[str | None] = [None, "seven", "tue_sat"]
    tasks: list[Task] = []
    deps: list[Dependency] = []
    kinds = [DependencyType.FS, DependencyType.SS, DependencyType.FF, DependencyType.SF]
    for i in range(30):
        d = 2 + (i * 7) % 9
        tasks.append(
            Task(
                id=f"t{i}",
                name=f"t{i}",
                duration=timedelta(days=d),
                optimistic_duration=timedelta(days=max(1, d - 1)),
                most_likely_duration=timedelta(days=d),
                pessimistic_duration=timedelta(days=d + 1 + i % 4),
                calendar_id=keys[i % 3],
            )
        )
        if i >= 3:
            deps.append(
                Dependency(
                    predecessor_id=f"t{i - 3}",
                    successor_id=f"t{i}",
                    dep_type=kinds[i % 4] if i % 5 else DependencyType.FS,
                    lag=timedelta(days=i % 3),
                )
            )
    tasks.append(Task(id="m", name="m", duration=timedelta(0), calendar_id="seven"))
    deps.append(Dependency(predecessor_id="t29", successor_id="m"))
    return Project(
        id="p", name="p", start_date=START, tasks=tasks, dependencies=deps, calendars=cals
    )


def _snapshot() -> dict[str, Any]:
    d = monte_carlo(_mixed_project(), runs=500, seed=4710).to_dict()
    digest = hashlib.sha256("|".join(d["distribution"]).encode()).hexdigest()
    return {
        "p50": d["p50"],
        "p80": d["p80"],
        "p95": d["p95"],
        "distribution_sha256": digest,
        "sensitivity": [(r["task_id"], repr(r["index"])) for r in d["sensitivity"]],
    }


# Captured from the per-column implementation before #4710, and recaptured when each
# task got its own random stream.
EXPECTED: dict[str, Any] = {
    "p50": "2026-04-15",
    "p80": "2026-04-16",
    "p95": "2026-04-17",
    "distribution_sha256": "066003b2a784ee1f9a89417650451ce17dc388dffdd2eb04adb74994356119b3",
    "sensitivity": [
        ("t14", "0.5186374067582677"),
        ("t26", "0.4709521203867374"),
        ("t5", "0.3809987519829161"),
        ("t17", "0.35474423512727427"),
        ("t29", "0.2647623200232973"),
        ("t13", "0.12822866877775835"),
        ("t24", "0.08800395196844793"),
        ("t4", "0.07931901712586088"),
        ("t18", "0.05403182077405175"),
        ("t8", "0.048499356040622776"),
        ("t28", "0.04729280958049143"),
        ("t27", "0.04313551513292226"),
        ("t2", "0.031297865799605196"),
        ("t10", "0.03046899041834531"),
        ("t20", "0.028639200684881204"),
        ("t11", "0.02779238906273983"),
        ("t19", "0.025941723292253062"),
        ("t25", "0.022810838077386066"),
        ("t12", "0.020675766807597376"),
        ("t7", "0.01831843202223371"),
    ],
}


def test_seeded_percentiles_and_tornado_unchanged() -> None:
    assert _snapshot() == EXPECTED


def test_conversion_adds_an_index_sized_table_not_a_matrix(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Re-expressing the columns on the union ruler must not copy a runs x tasks matrix.

    The traced peak is reset around each in-place conversion call, so what is
    measured is what the conversion adds on top of the live matrices. (It used to be
    reset where the reference index is built; since the forward pass runs over row
    chunks, #3824, that index is built before the pass, and a reset there would
    measure the pass itself.) One float64 matrix here is ~16 MB; the per-calendar
    table and bounded gather blocks are a small fraction.
    """
    runs, n = 20_000, 100
    tasks = [
        Task(
            id=f"t{i}",
            name=f"t{i}",
            duration=timedelta(days=3),
            optimistic_duration=timedelta(days=2),
            most_likely_duration=timedelta(days=3),
            pessimistic_duration=timedelta(days=6),
            calendar_id="seven" if i == 0 else None,
        )
        for i in range(n)
    ]
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=tasks,
        dependencies=[
            Dependency(predecessor_id=f"t{i - 1}", successor_id=f"t{i}") for i in range(1, n)
        ],
        calendars={"seven": Calendar(working_days=0b111_1111)},
    )
    added: list[int] = []
    real = mc_run._to_reference_columns_inplace

    def spy(*args: Any, **kwargs: Any) -> Any:
        before = tracemalloc.get_traced_memory()[0]
        tracemalloc.reset_peak()
        out = real(*args, **kwargs)
        added.append(tracemalloc.get_traced_memory()[1] - before)
        return out

    monkeypatch.setattr(mc_run, "_to_reference_columns_inplace", spy)
    tracemalloc.start()
    try:
        monte_carlo(project, runs=runs, seed=1)
    finally:
        tracemalloc.stop()
    matrix = runs * n * 8
    assert added, "multi-calendar path was not taken"
    assert max(added) < matrix // 2, (max(added), matrix)


def _oracle_and_inplace(
    mat: np.ndarray, cols: np.ndarray, own: np.ndarray, ref: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    expected = mat.copy()
    for c in cols:
        expected[:, c] = engine._to_reference_offset(mat[:, c], own, ref)
    got = mat.copy()
    engine._to_reference_columns_inplace((got, None), cols, own, ref)
    return expected, got


@pytest.mark.parametrize("seed", range(20))
def test_in_place_conversion_matches_the_per_column_oracle(seed: int) -> None:
    rng = np.random.default_rng(seed)
    n_days = 200
    own = np.sort(rng.choice(np.arange(740_000, 740_400), size=n_days, replace=False))
    ref = np.union1d(own, rng.choice(np.arange(740_000, 740_400), size=60, replace=False))
    n_cols = int(rng.integers(3, 12))
    # Row count deliberately not a multiple of the block size for this column count.
    rows = int(rng.integers(1, 3)) * (engine._MC_REFERENCE_BLOCK_CELLS // 3) + 7
    mat = rng.uniform(-1.5, n_days - 1, size=(rows, n_cols))
    mat[rng.random(mat.shape) < 0.1] = 0.0
    cols = np.sort(rng.choice(n_cols, size=int(rng.integers(1, n_cols + 1)), replace=False))
    expected, got = _oracle_and_inplace(mat, cols.astype(np.intp), own, ref)
    assert np.array_equal(expected, got)


def test_in_place_conversion_refuses_an_index_overrun_like_the_oracle() -> None:
    own = np.arange(740_000, 740_010, dtype=np.int64)
    mat = np.array([[3.0, 11.5]])
    with pytest.raises(engine.InvalidScheduleInput):
        engine._to_reference_offset(mat[:, 1], own, own)
    with pytest.raises(engine.InvalidScheduleInput):
        engine._to_reference_columns_inplace((mat, None), np.array([0, 1]), own, own)
