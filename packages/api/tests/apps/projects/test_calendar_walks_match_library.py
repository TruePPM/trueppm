"""The API's working-day walks are ``trueppm_scheduler.calendar``'s (#5009).

Each API walk is pinned, input for input, to the public library helper it now
delegates to, so a later edit that re-derives one in the API (or wraps it with a
bound that changes the answer) fails here. ``utilization``'s raw-calendar builder is
pinned to the hand-rolled mask-and-ranges predicate it replaced, which is the
behavior the read paths had before the swap.

Pure functions over a scheduler ``Calendar``: no database.
"""

from __future__ import annotations

import random
from datetime import date, timedelta

import pytest
from trueppm_scheduler import Calendar, DateRange
from trueppm_scheduler.calendar import (
    next_working_day,
    nth_working_day,
    previous_working_day,
    working_day_count,
)

from trueppm_api.apps.projects import sprint_cadence, utilization
from trueppm_api.apps.projects.services import _layered_working_days, _working_days
from trueppm_api.apps.scheduling.finish_reading import working_time_end_day

_BASE = date(2026, 1, 5)


def _calendar(seed: int) -> Calendar:
    rng = random.Random(seed)
    exceptions = []
    for _ in range(rng.randint(0, 5)):
        lo = _BASE + timedelta(days=rng.randint(0, 150))
        exceptions.append(DateRange(lo, lo + timedelta(days=rng.randint(0, 15))))
    return Calendar(working_days=rng.randint(1, 127), exceptions=exceptions)


def _span(seed: int) -> tuple[date, date, int]:
    rng = random.Random(seed * 7919 + 1)
    start = _BASE + timedelta(days=rng.randint(-5, 160))
    return start, start + timedelta(days=rng.randint(-2, 120)), rng.randint(1, 30)


SEEDS = range(150)


@pytest.mark.parametrize("seed", SEEDS)
def test_layered_working_days_is_the_library_count(seed: int) -> None:
    cal = _calendar(seed)
    start, finish, _ = _span(seed)
    assert _layered_working_days(cal, start, finish) == working_day_count(start, finish, cal)


@pytest.mark.parametrize("seed", SEEDS)
def test_mask_only_working_days_is_the_library_count_on_a_bare_calendar(seed: int) -> None:
    start, finish, _ = _span(seed)
    assert _working_days(start, finish) == working_day_count(start, finish, Calendar())


@pytest.mark.parametrize("seed", SEEDS)
def test_cadence_walks_are_the_library_walks(seed: int) -> None:
    cal = _calendar(seed)
    start, finish, length = _span(seed)

    first = sprint_cadence._next_working_day(cal, start)
    assert first == next_working_day(start, cal, inclusive=True)

    window_finish, skipped = sprint_cadence._window_from_start(cal, first, length)
    assert window_finish == nth_working_day(first, length, cal)
    assert skipped == (window_finish - first).days + 1 - length

    if finish > start:
        working, non_working = sprint_cadence.working_days_in_window(cal, start, finish)
        assert working == working_day_count(start, finish, cal)
        assert working + non_working == (finish - start).days + 1


@pytest.mark.parametrize("seed", SEEDS)
def test_working_time_end_day_is_the_library_previous_working_day(seed: int) -> None:
    cal = _calendar(seed)
    start, _, _ = _span(seed)
    assert working_time_end_day((start, True), cal) == previous_working_day(start, cal)
    assert working_time_end_day((start, False), cal) == start


def _old_raw_predicate(mask: int, ranges: list[tuple[date, date]], d: date) -> bool:
    """The hand-rolled predicate ``utilization`` used before #5009 (the oracle)."""
    if not (mask & (1 << d.weekday())):
        return False
    return not any(lo <= d <= hi for lo, hi in ranges)


@pytest.mark.parametrize("seed", SEEDS)
def test_utilization_is_working_day_is_the_library_predicate(seed: int) -> None:
    # utilization reads the raw mask + exception ranges (not the composed calendar).
    cal = _calendar(seed)
    ranges = [(r.start, r.end) for r in cal.exceptions]
    rng = random.Random(seed * 31 + 7)
    for _ in range(40):
        d = _BASE + timedelta(days=rng.randint(-10, 200))
        assert utilization._raw_calendar(cal.working_days, ranges).is_working_day(d) == (
            _old_raw_predicate(cal.working_days, ranges, d)
        )


def _old_first_in(
    mask: int, ranges: list[tuple[date, date]], start: date, end: date
) -> date | None:
    """``utilization._first_working_day_in`` before #5009 (bounded day walk)."""
    d = start
    for _ in range(utilization._MAX_FLOOR_SCAN_DAYS):
        if d > end:
            return None
        if _old_raw_predicate(mask, ranges, d):
            return d
        d += timedelta(days=1)
    return None


@pytest.mark.parametrize("seed", SEEDS)
def test_utilization_walks_keep_their_pre_library_answers(seed: int) -> None:
    cal = _calendar(seed)
    ranges = [(r.start, r.end) for r in cal.exceptions]
    start, finish, _ = _span(seed)
    mask = cal.working_days

    expected_days = [
        start + timedelta(days=i)
        for i in range(max((finish - start).days + 1, 0))
        if _old_raw_predicate(mask, ranges, start + timedelta(days=i))
    ]
    raw = utilization._raw_calendar(mask, ranges)
    assert list(utilization._iter_working_days(raw, start, finish)) == expected_days
    assert utilization._count_working_days_in_range(mask, ranges, start, finish) == len(
        expected_days
    )
    assert utilization._first_working_day_in(mask, ranges, start, finish) == _old_first_in(
        mask, ranges, start, finish
    )


def test_raw_calendar_drops_an_inverted_exception_range_it_never_matched() -> None:
    monday = date(2026, 1, 5)
    raw = utilization._raw_calendar(31, [(monday, monday - timedelta(days=3))])
    assert raw.is_working_day(monday)


def test_degenerate_raw_calendar_walks_end_instead_of_raising() -> None:
    start = date(2026, 1, 5)
    finish = start + timedelta(days=30)
    assert (
        list(utilization._iter_working_days(utilization._raw_calendar(0, []), start, finish)) == []
    )
    assert utilization._first_working_day_in(0, [], start, finish) is None
    assert utilization._count_working_days_in_range(0, [], start, finish) == 0


def test_first_working_day_in_keeps_its_one_year_reach() -> None:
    # Only a working day more than _MAX_FLOOR_SCAN_DAYS out: the old walk gave up.
    start = date(2026, 1, 5)
    blackout = [(start, start + timedelta(days=utilization._MAX_FLOOR_SCAN_DAYS + 3))]
    far = start + timedelta(days=utilization._MAX_FLOOR_SCAN_DAYS * 2)
    assert utilization._first_working_day_in(31, blackout, start, far) is None
    assert _old_first_in(31, blackout, start, far) is None
