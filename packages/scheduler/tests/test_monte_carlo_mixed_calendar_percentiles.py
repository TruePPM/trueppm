"""Mixed-calendar percentiles agree with the same quantile of their own distribution.

Runs are ranked by working-time position and shown as days. With several calendars the
two orders differ by days, not by an edge: a milestone at the start of the day after one
calendar's closure sits, by position, before the closure. The percentile then named a
date far from the same quantile of ``distribution``.

Single-calendar projects keep the working-time ranking. That half is checked against a
frozen copy of the reader as it was, over the per-run offsets the simulation hands it.
"""

from __future__ import annotations

import math
import random
from collections.abc import Sequence
from datetime import date, timedelta
from typing import Any
from unittest.mock import patch

import numpy as np
import pytest

from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Task,
    monte_carlo,
)
from trueppm_scheduler.engine import _finish_day_key, _offset_to_date
from trueppm_scheduler.engine.montecarlo import run as mc_run
from trueppm_scheduler.engine.montecarlo.index import _MC_DAY_EPS

DAY = timedelta(days=1)
LEVELS = (50, 80, 95)
RUNS = 1_000


def _estimated(tid: str, days: tuple[int, int, int], calendar_id: str | None = None) -> Task:
    low, likely, high = days
    return Task(
        id=tid,
        name=tid,
        duration=low * DAY,
        optimistic_duration=low * DAY,
        most_likely_duration=likely * DAY,
        pessimistic_duration=high * DAY,
        calendar_id=calendar_id,
    )


def _breaches(reported: date, distribution: Sequence[date], q: int) -> bool:
    """Whether ``reported`` is not a two-sided ``q`` percent quantile of the runs."""
    n = len(distribution)
    on_or_before = sum(d <= reported for d in distribution)
    before = sum(d < reported for d in distribution)
    return on_or_before * 100 < q * n or before * 100 >= q * n + 100


def _office_beside_a_crew(rng: random.Random) -> Project:
    """A lagged office milestone beside site work on a six- or seven-day week."""
    start = date(2026, 11, 30) + rng.randrange(28) * DAY
    closure = start + rng.randint(3, 16) * DAY
    exceptions = (
        (DateRange(start=closure, end=closure + rng.randint(0, 13) * DAY),)
        if rng.random() < 0.7
        else ()
    )

    def estimate(low: int, spread: int) -> tuple[int, int, int]:
        first = rng.randint(1, low)
        likely = first + rng.randint(0, spread)
        return first, likely, likely + rng.randint(1, spread)

    return Project(
        id="p",
        name="p",
        start_date=start,
        calendar=Calendar(exceptions=exceptions),
        calendars={"site": Calendar(working_days=rng.choice((0b1111111, 0b0111111)))},
        tasks=[
            _estimated("docs", estimate(5, 4)),
            Task(id="ok", name="Approval received", duration=0 * DAY),
            _estimated("site", estimate(12, 8), "site"),
        ],
        dependencies=[
            Dependency(predecessor_id="docs", successor_id="ok", lag=rng.randint(1, 4) * DAY)
        ],
    )


def test_the_reported_p80_is_the_eightieth_percentile_of_the_runs() -> None:
    """Office shutdown 12-21 to 01-03 beside a seven-day crew: P80 read 01-04."""
    project = Project(
        id="p",
        name="p",
        start_date=date(2026, 12, 14),
        calendar=Calendar(exceptions=(DateRange(start=date(2026, 12, 21), end=date(2027, 1, 3)),)),
        calendars={"site": Calendar(working_days=0b1111111)},
        tasks=[
            _estimated("docs", (3, 3, 6)),
            Task(id="ok", name="Approval received", duration=0 * DAY),
            _estimated("site", (10, 13, 18), "site"),
        ],
        dependencies=[Dependency(predecessor_id="docs", successor_id="ok", lag=DAY)],
    )
    mc = monte_carlo(project, runs=10_000, seed=1)
    assert (mc.p50, mc.p80, mc.p95) == (
        date(2026, 12, 27),
        date(2026, 12, 29),
        date(2027, 1, 4),
    )
    # The start of the office's first day back, not the end of it.
    assert (mc.p80_at_day_start, mc.p95_at_day_start) == (False, True)
    again = monte_carlo(project, runs=10_000, seed=1)
    assert again.percentiles == mc.percentiles


@pytest.mark.parametrize("block", range(4))
def test_every_percentile_is_a_quantile_of_the_distribution(block: int) -> None:
    """For the project and for each target, whatever the calendars do to the order."""
    position_ranking_breaches = 0
    real = mc_run._mc_percentiles

    for seed in range(block * 100, (block + 1) * 100):
        calls: list[tuple[Any, ...]] = []

        def spy(*args: Any, _calls: list[tuple[Any, ...]] = calls, **kwargs: Any) -> Any:
            _calls.append(args)
            return real(*args, **kwargs)

        project = _office_beside_a_crew(random.Random(seed))
        with patch.object(mc_run, "_mc_percentiles", spy):
            mc = monte_carlo(project, runs=RUNS, seed=seed, targets=["ok", "site"])
        assert mc.p50 <= mc.p80 <= mc.p95, seed
        for q in LEVELS:
            assert not _breaches(mc.percentiles[q].date, mc.distribution, q), (seed, q)
        assert mc.targets is not None
        for tid, forecast in mc.targets.items():
            for q in LEVELS:
                reading = forecast.percentiles[q].date
                assert not _breaches(reading, forecast.distribution, q), (seed, tid, q)
        by_position = real(*calls[0])
        position_ranking_breaches += any(
            _breaches(day, mc.distribution, q)
            for q, (day, _) in zip(LEVELS, by_position, strict=True)
        )
    # The generator reaches the shape: working-time ranking alone gets it wrong.
    assert position_ranking_breaches >= 2


@pytest.mark.parametrize("runs", [1, 2, 3, 7, 10, 19, 21, 99])
def test_the_share_holds_at_any_run_count(runs: int) -> None:
    for seed in range(12):
        project = _office_beside_a_crew(random.Random(seed))
        mc = monte_carlo(project, runs=runs, seed=seed)
        for q in LEVELS:
            assert not _breaches(mc.percentiles[q].date, mc.distribution, q), (seed, q)


def _frozen_reader(
    completion: np.ndarray,
    shown: np.ndarray,
    wd_index: Sequence[date],
    finish_floor: date | None,
    floor_at_day_start: bool,
    completed_end_of_day: date | None = None,
) -> list[tuple[date, bool]]:
    """The percentile reader before the mixed-calendar bound, copied verbatim."""
    n = len(completion)
    shown_rounded = _finish_day_key(shown)
    rounded_positions = _finish_day_key(completion)
    out: list[tuple[date, bool]] = []
    for q, pct in zip(LEVELS, np.percentile(completion, list(LEVELS)).tolist(), strict=True):
        k = math.ceil(pct - _MC_DAY_EPS)
        at_k = rounded_positions == k
        if at_k.any():
            candidates = np.unique(shown_rounded[at_k])
            day = float(candidates[-1])
            for d in candidates.tolist():
                if int(np.count_nonzero(shown_rounded <= d)) * 100 >= q * n:
                    day = float(d)
                    break
        else:
            below = shown_rounded[rounded_positions < k]
            day = max(float(k), float(below.max())) if below.size else float(k)
        resolved = _offset_to_date(day, wd_index, None)
        reading = (
            (finish_floor, floor_at_day_start)
            if finish_floor is not None and (finish_floor > resolved or day <= 0)
            else (resolved, day > k)
        )
        if reading[1] and reading[0] == completed_end_of_day:
            reading = (reading[0], False)
        if out and (reading[0], not reading[1]) < (out[-1][0], not out[-1][1]):
            reading = out[-1]
        out.append(reading)
    return out


def _one_calendar_project(rng: random.Random) -> Project:
    """Estimated work, lagged milestones and completed tasks on one calendar."""
    start = date(2026, 3, 2) + rng.randrange(7) * DAY
    tasks = []
    n = rng.randint(2, 6)
    for i in range(n):
        if rng.random() < 0.4:
            task = Task(id=f"t{i}", name=f"t{i}", duration=0 * DAY)
        else:
            low = rng.randint(1, 5)
            task = _estimated(f"t{i}", (low, low + rng.randrange(3), low + rng.randint(3, 8)))
        if rng.random() < 0.2:
            task.percent_complete = 100.0
            task.actual_finish = start + rng.randrange(20) * DAY
        elif rng.random() < 0.2:
            task.planned_start = start + rng.randrange(20) * DAY
        tasks.append(task)
    return Project(
        id="p",
        name="p",
        start_date=start,
        status_date=rng.choice((None, start + rng.randrange(10) * DAY)),
        calendar=Calendar(
            working_days=rng.choice((0b0011111, 0b0001111, 0b0111111)),
            exceptions=(DateRange(start=start + 8 * DAY, end=start + 15 * DAY),),
        ),
        # A registry naming the same week again is still one calendar.
        calendars=rng.choice((None, {"unused": Calendar(working_days=0b1111111)})),
        tasks=tasks,
        dependencies=[
            Dependency(
                predecessor_id=f"t{i}",
                successor_id=f"t{j}",
                dep_type=rng.choice(tuple(DependencyType)),
                lag=rng.choice((0, 0, 1, 3)) * DAY,
            )
            for j in range(n)
            for i in range(j)
            if rng.random() < 0.5
        ],
    )


@pytest.mark.parametrize("block", range(3))
def test_one_calendar_reads_exactly_as_before(block: int) -> None:
    start_of_day = 0
    real = mc_run._mc_percentiles
    for seed in range(block * 100, (block + 1) * 100):
        expected: list[list[tuple[date, bool]]] = []

        def spy(
            *args: Any, _expected: list[list[tuple[date, bool]]] = expected, **kwargs: Any
        ) -> Any:
            assert kwargs == {"mixed_calendars": False}
            _expected.append(_frozen_reader(*args))
            return real(*args, **kwargs)

        with patch.object(mc_run, "_mc_percentiles", spy):
            mc = monte_carlo(_one_calendar_project(random.Random(seed)), runs=200, seed=seed)
        got = [(mc.percentiles[q].date, mc.percentiles[q].at_day_start) for q in LEVELS]
        assert got == expected[0], seed
        start_of_day += any(at_start for _, at_start in got)
    assert start_of_day >= 5
