"""``MonteCarloResult.distribution`` is built from distinct finish days (#5021, #5275).

It used to box every run's finish into a ``date`` and sort ``runs`` of them in Python:
about 1.5 microseconds and ~145 bytes a run, with no deadline check around it. It is
now one ``date`` per distinct day, repeated by count. These tests pin that the list is
exactly the old per-run conversion, sorted, and that the build is deadline-checked.
"""

from __future__ import annotations

from datetime import date, timedelta

import numpy as np
import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    Project,
    SimulationTimeExceeded,
    Task,
    monte_carlo,
)
from trueppm_scheduler.engine import _offset_to_date
from trueppm_scheduler.engine.montecarlo import run as mc_run
from trueppm_scheduler.engine.montecarlo.index import _MC_DAY_EPS
from trueppm_scheduler.engine.montecarlo.sampling import _build_working_day_index


def _pert(tid: str, d: int, o: int, m: int, p: int, **kwargs: object) -> Task:
    return Task(
        id=tid,
        name=tid,
        duration=timedelta(days=d),
        optimistic_duration=timedelta(days=o),
        most_likely_duration=timedelta(days=m),
        pessimistic_duration=timedelta(days=p),
        **kwargs,  # type: ignore[arg-type]
    )


def _fixtures() -> dict[str, Project]:
    jan5 = date(2026, 1, 5)
    return {
        "chain": Project(
            id="p",
            name="p",
            start_date=jan5,
            tasks=[_pert("a", 3, 2, 3, 9), _pert("b", 2, 1, 2, 6)],
            dependencies=[Dependency(predecessor_id="a", successor_id="b")],
        ),
        # Completed work recorded as finishing on a Saturday floors the finish.
        "completed_floor": Project(
            id="p",
            name="p",
            start_date=jan5,
            tasks=[
                Task(
                    id="d",
                    name="d",
                    duration=timedelta(days=5),
                    percent_complete=100.0,
                    actual_start=jan5,
                    actual_finish=date(2026, 1, 17),
                ),
                _pert("a", 2, 1, 2, 12),
            ],
        ),
        # A milestone at the end of the day its predecessor's work finishes.
        "milestone_end_of_day": Project(
            id="p",
            name="p",
            start_date=jan5,
            tasks=[_pert("a", 3, 2, 3, 8), Task(id="m", name="m", duration=timedelta(0))],
            dependencies=[Dependency(predecessor_id="a", successor_id="m")],
        ),
        # A milestone held on its Sunday actual start in every run: a live floor.
        "milestone_on_sunday": Project(
            id="p",
            name="p",
            start_date=jan5,
            tasks=[
                _pert("a", 1, 1, 1, 3),
                Task(id="m", name="m", duration=timedelta(0), actual_start=date(2026, 1, 11)),
            ],
        ),
        "mixed_calendars": Project(
            id="p",
            name="p",
            start_date=jan5,
            tasks=[_pert("a", 3, 2, 3, 7, calendar_id="four"), _pert("b", 4, 3, 4, 10)],
            calendars={"four": Calendar(working_days=0b0001111)},
        ),
    }


@pytest.mark.parametrize("name", sorted(_fixtures()))
def test_distribution_is_the_sorted_per_run_conversion(
    monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    """Seeded: the list equals the old ``sorted(_offset_to_date(o) for o in offsets)``."""
    seen: list[tuple[np.ndarray, object, date | None]] = []
    real = mc_run._mc_distribution

    def spy(offsets: np.ndarray, wd_index: object, floor: date | None) -> list[date]:
        seen.append((offsets.copy(), wd_index, floor))
        return real(offsets, wd_index, floor)  # type: ignore[arg-type]

    monkeypatch.setattr(mc_run, "_mc_distribution", spy)
    result = monte_carlo(_fixtures()[name], runs=2_000, seed=5275)
    offsets, wd_index, floor = seen[0]
    expected = sorted(
        _offset_to_date(o, wd_index, floor)  # type: ignore[arg-type]
        for o in offsets.tolist()
    )
    assert result.distribution == expected
    assert len(result.distribution) == result.runs


def test_floor_and_before_index_offsets_match_the_scalar_reader() -> None:
    """Fractional, whole, zero and floored offsets read exactly as ``_offset_to_date``."""
    wd_index = _build_working_day_index(date(2026, 1, 5), Calendar(), 40)
    rng = np.random.default_rng(0)
    offsets = np.concatenate(
        [
            rng.uniform(0.0, 30.0, 500),
            np.arange(0.0, 30.0),
            np.arange(1.0, 30.0) - _MC_DAY_EPS / 2,  # within the epsilon of a whole day
            [0.0, 0.0],
        ]
    )
    for floor in (None, date(2026, 1, 3), date(2026, 1, 17), date(2026, 3, 1)):
        expected = sorted(_offset_to_date(o, wd_index, floor) for o in offsets.tolist())
        assert mc_run._mc_distribution(offsets, wd_index, floor) == expected


def test_an_offset_past_the_index_still_raises() -> None:
    wd_index = _build_working_day_index(date(2026, 1, 5), Calendar(), 10)
    with pytest.raises(Exception) as caught:
        _offset_to_date(10.5, wd_index, None)
    with pytest.raises(type(caught.value)):
        mc_run._mc_distribution(np.asarray([1.0, 10.5]), wd_index, None)


def test_one_conversion_per_distinct_day(monkeypatch: pytest.MonkeyPatch) -> None:
    """No per-run conversion: 20,000 runs convert only their few distinct days."""
    calls = [0]
    real = mc_run._day_to_date

    def counting(*args: object) -> date:
        calls[0] += 1
        return real(*args)  # type: ignore[arg-type]

    monkeypatch.setattr(mc_run, "_day_to_date", counting)
    result = monte_carlo(_fixtures()["chain"], runs=20_000, seed=1)
    # One per distinct day, plus the three percentile readings (P50/P80/P95).
    assert calls[0] <= len(set(result.distribution)) + 3 < 60


def test_the_distribution_build_is_deadline_checked(monkeypatch: pytest.MonkeyPatch) -> None:
    """A deadline passed in the last forward chunk stops before the O(runs) build (#5021).

    The pass checks before each chunk, not after the last, and the build used to run
    unchecked: 2,000,000 runs of one task overshot a 0.3 s deadline about 3x.
    """
    clock = [0.0]
    monkeypatch.setattr(mc_run.time, "monotonic", lambda: clock[0])
    real_forward = mc_run._mc_forward_pass
    calls = [0]

    def _forward(*args: object, **kwargs: object) -> object:
        calls[0] += 1
        if calls[0] == mc_run._MC_DEADLINE_MIN_CHUNKS:
            clock[0] = 100.0  # the last chunk overran
        return real_forward(*args, **kwargs)  # type: ignore[arg-type]

    def _no_build(*_a: object, **_k: object) -> None:
        raise AssertionError("built the distribution past the deadline")

    monkeypatch.setattr(mc_run, "_mc_forward_pass", _forward)
    monkeypatch.setattr(mc_run, "_mc_distribution", _no_build)
    project = Project(
        id="p", name="p", start_date=date(2026, 1, 5), tasks=[_pert("A", 10, 5, 10, 30)]
    )
    with pytest.raises(SimulationTimeExceeded):
        monte_carlo(project, runs=8_000, seed=1, deadline=50.0)
    assert calls[0] == mc_run._MC_DEADLINE_MIN_CHUNKS
