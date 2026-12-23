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
from datetime import date, datetime, time, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from django.utils import timezone as dj_timezone
from trueppm_scheduler import Calendar, DateRange
from trueppm_scheduler.calendar import (
    next_working_day,
    nth_working_day,
    previous_working_day,
    working_day_count,
)

from trueppm_api.apps.projects import sprint_cadence, standup, utilization
from trueppm_api.apps.projects.services import _layered_working_days, _working_days
from trueppm_api.apps.scheduling.finish_reading import working_time_end_day

_BASE = date(2026, 1, 5)


def _calendar(seed: int) -> Calendar:
    rng = random.Random(seed)
    exceptions = []
    for _ in range(rng.randint(0, 5)):
        lo = _BASE + timedelta(days=rng.randint(0, 150))
        exceptions.append(DateRange(start=lo, end=lo + timedelta(days=rng.randint(0, 15))))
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


# Old-loop oracles (#5009): the hand-rolled walks this branch replaced, restated
# verbatim from origin/main, so the wrappers are checked against the answers they
# used to give rather than against the library calls they now make.
_MAX = sprint_cadence.MAX_CALENDAR_SCAN_DAYS


def _old_next_working_day(cal: Calendar, d: date) -> date:
    """``sprint_cadence._next_working_day`` before #5009."""
    scanned = 0
    while not cal.is_working_day(d):
        if scanned >= _MAX:
            raise sprint_cadence.CadenceError("no working day")
        d += timedelta(days=1)
        scanned += 1
    return d


def _old_window_from_start(cal: Calendar, start: date, length_days: int) -> tuple[date, int]:
    """``sprint_cadence._window_from_start`` before #5009."""
    counted = 1
    cursor = start
    skipped = 0
    scanned = 0
    while counted < length_days:
        cursor += timedelta(days=1)
        scanned += 1
        if scanned >= _MAX:
            raise sprint_cadence.CadenceError("cannot fit")
        if cal.is_working_day(cursor):
            counted += 1
        else:
            skipped += 1
    return cursor, skipped


def _old_standup_day(mask: int, ranges: list[tuple[date, date]], today: date) -> date:
    """The reverse scan in ``standup._last_working_day_start`` before #5009."""
    day = today - timedelta(days=1)
    for _ in range(standup._MAX_BACK_SCAN_DAYS):
        if _old_raw_predicate(mask, ranges, day):
            break
        day -= timedelta(days=1)
    return day


def _first_working_at(offset: int) -> Calendar:
    """Every weekday works, but a holiday blacks out the first ``offset`` days."""
    exceptions = (
        [DateRange(start=_BASE, end=_BASE + timedelta(days=offset - 1))] if offset > 0 else []
    )
    return Calendar(working_days=127, exceptions=exceptions)


def _outcome(fn: Any, *args: Any) -> Any:
    try:
        return fn(*args)
    except sprint_cadence.CadenceError:
        return "CadenceError"


@pytest.mark.parametrize("offset", [0, 1, _MAX - 1, _MAX, _MAX + 1])
def test_next_working_day_keeps_its_pre_library_reach(offset: int) -> None:
    cal = _first_working_at(offset)
    old = _outcome(_old_next_working_day, cal, _BASE)
    assert _outcome(sprint_cadence._next_working_day, cal, _BASE) == old
    # The boundary itself: exactly _MAX days out is found, one more is refused.
    assert old == ("CadenceError" if offset > _MAX else _BASE + timedelta(days=offset))


@pytest.mark.parametrize("offset", [1, 2, _MAX - 1, _MAX, _MAX + 1])
def test_window_from_start_keeps_its_pre_library_reach(offset: int) -> None:
    # Day one is _BASE; the second working day is ``offset`` days later.
    holiday = (
        [DateRange(start=_BASE + timedelta(days=1), end=_BASE + timedelta(days=offset - 1))]
        if offset > 1
        else []
    )
    cal = Calendar(working_days=127, exceptions=holiday)
    old = _outcome(_old_window_from_start, cal, _BASE, 2)
    assert _outcome(sprint_cadence._window_from_start, cal, _BASE, 2) == old
    assert old == (
        "CadenceError" if offset >= _MAX else (_BASE + timedelta(days=offset), offset - 1)
    )


@pytest.mark.parametrize("length", [1, 0, -3])
def test_window_from_start_below_one_day_is_a_one_day_window(length: int) -> None:
    cal = Calendar(working_days=31)
    assert _old_window_from_start(cal, _BASE, length) == (_BASE, 0)
    assert sprint_cadence._window_from_start(cal, _BASE, length) == (_BASE, 0)


@pytest.mark.parametrize("seed", SEEDS)
def test_cadence_walks_keep_their_pre_library_answers(seed: int) -> None:
    cal = _calendar(seed)
    start, _, length = _span(seed)
    first = _old_next_working_day(cal, start)
    assert sprint_cadence._next_working_day(cal, start) == first
    assert sprint_cadence._window_from_start(cal, first, length) == _old_window_from_start(
        cal, first, length
    )


@pytest.mark.parametrize("seed", SEEDS)
def test_working_time_end_day_keeps_its_pre_library_answer(seed: int) -> None:
    from trueppm_scheduler.engine import _prev_working_day

    cal = _calendar(seed)
    start, _, _ = _span(seed)
    # The removed call, verbatim: the engine's private snap from the day before.
    assert working_time_end_day((start, True), cal) == _prev_working_day(
        start - timedelta(days=1), cal
    )


def _standup_day(mask: int, ranges: list[tuple[date, date]], today: date) -> date:
    exc = [SimpleNamespace(exc_start=lo, exc_end=hi) for lo, hi in ranges]
    tz = dj_timezone.get_current_timezone()
    # Its own zone: without one the project clock falls through to the workspace row.
    project = SimpleNamespace(
        timezone=dj_timezone.get_current_timezone_name(),
        calendar=SimpleNamespace(working_days=mask, exceptions=SimpleNamespace(all=lambda: exc)),
    )
    now = datetime.combine(today, time(12), tzinfo=tz)
    start = standup._last_working_day_start(project, SimpleNamespace(activated_at=None), now)
    return dj_timezone.localtime(start, tz).date()


@pytest.mark.parametrize("blackout", [0, 1, 365, 366, 367, 400])
def test_standup_floor_keeps_its_pre_library_answer(blackout: int) -> None:
    today = _BASE + timedelta(days=500)
    ranges = [(today - timedelta(days=blackout), today - timedelta(days=1))] if blackout else []
    assert _standup_day(127, ranges, today) == _old_standup_day(127, ranges, today)


def test_standup_floor_with_no_working_day_at_all() -> None:
    today = _BASE + timedelta(days=500)
    old = _old_standup_day(0, [], today)
    assert old == today - timedelta(days=standup._MAX_BACK_SCAN_DAYS + 1)
    assert _standup_day(0, [], today) == old


@pytest.mark.parametrize("seed", SEEDS)
def test_standup_day_keeps_its_pre_library_answer(seed: int) -> None:
    cal = _calendar(seed)
    ranges = [(r.start, r.end) for r in cal.exceptions]
    today, _, _ = _span(seed)
    assert _standup_day(cal.working_days, ranges, today) == _old_standup_day(
        cal.working_days, ranges, today
    )
