"""The arithmetic duration layout equals the day walk it replaced (#1531).

``_finish_from_start`` / ``_start_from_finish`` used to step one working day at a
time; they now jump by rank arithmetic over the weekday mask and the calendar's
exception prefix sum. This is a pure performance change, so the oracle is the
old walk itself, kept as ``_finish_from_start_walk`` / ``_start_from_finish_walk``:

- the helper level compares the two over random masks, exception sets (including
  runs long enough to trip the walk's per-step scan budget), anchors near both
  ends of the ``date`` range, and durations — dates **and** raised errors, message
  included;
- the engine level runs ``schedule()`` twice on the same random project, once with
  the walk patched back into every module that imported the helpers, and requires
  the two results to be identical. The generator sweeps the combinations where CPM
  defects have historically hidden: FS/SS/SF/FF links with positive and negative
  lag, x actuals (start only, finish only, both, on non-working days, 100% with
  none), x calendar scope (project calendar vs per-task calendars), plus status
  dates on either side of the project start, SNETs and milestones.
"""

from __future__ import annotations

import copy
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date, timedelta

import pytest
from hypothesis import HealthCheck, example, given, settings
from hypothesis import strategies as st

from tests.hypothesis_budget import examples, fixed_sample
from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    SchedulerError,
    Task,
    schedule,
)
from trueppm_scheduler.engine import calendar_math as cm
from trueppm_scheduler.engine.limits import MAX_CALENDAR_SCAN_DAYS

pytestmark = pytest.mark.fuzz

_BASE = date(2026, 1, 1)


def _outcome(fn: object, *args: object) -> tuple[str, object]:
    try:
        return "ok", fn(*args)  # type: ignore[operator]
    except SchedulerError as err:
        return type(err).__name__, str(err)


@st.composite
def _calendars(
    draw: st.DrawFn,
    base: date = _BASE,
    *,
    budget_runs: bool = True,
    range_edges: bool = False,
    dense: bool = False,
    wide_masks: bool = True,
) -> Calendar:
    # Bits above 6 and negative ints are accepted by ``Calendar`` and only the low
    # seven bits are ever read, so they must lay out exactly like their 7-bit twin.
    # ``schedule()`` rejects them at validation, so only helper-level tests draw them.
    mask = draw(
        st.one_of(
            st.integers(min_value=1, max_value=127),
            st.integers(min_value=1, max_value=127),
            st.sampled_from([255, -1, -2, 128 | 5, (1 << 40) | 5, (1 << 40) | 127]),
        )
        if wide_masks
        else st.integers(min_value=1, max_value=127)
    )
    if wide_masks and draw(st.integers(0, 20)) == 0:
        mask = 128  # no weekday bit set: the walk's own "no working day" error
    count = draw(st.integers(min_value=0, max_value=12))
    if dense and draw(st.booleans()):
        count = draw(st.integers(min_value=100, max_value=300))
    exceptions = []
    if range_edges:
        # Runs touching the representable ends: the landing/push loop must hand
        # these to the walk (or land inside them) exactly as the walk does.
        if draw(st.booleans()):
            n = draw(st.one_of(st.integers(0, 6), st.integers(7, 30)))
            exceptions.append(DateRange(start=date.max - timedelta(days=n), end=date.max))
        if draw(st.booleans()):
            n = draw(st.one_of(st.integers(0, 6), st.integers(7, 30)))
            exceptions.append(DateRange(start=date.min, end=date.min + timedelta(days=n)))
    for _ in range(count):
        start = base + timedelta(days=draw(st.integers(min_value=-400, max_value=900)))
        lengths = [st.integers(min_value=0, max_value=20), st.integers(min_value=21, max_value=400)]
        if budget_runs:
            # Around the walk's per-step budget: where the arithmetic must hand
            # back to the walk so the same error is raised.
            lengths.append(
                st.integers(
                    min_value=MAX_CALENDAR_SCAN_DAYS - 20, max_value=MAX_CALENDAR_SCAN_DAYS + 5
                )
            )
        length = draw(st.one_of(*lengths))
        exceptions.append(DateRange(start=start, end=start + timedelta(days=length)))
    return Calendar(working_days=mask, exceptions=exceptions)


_EDGE_ANCHORS = st.sampled_from(
    [date.min, date.min + timedelta(days=3), date.max - timedelta(days=3), date.max]
)


@given(
    cal=_calendars(dense=True),
    offset=st.integers(min_value=-500, max_value=1500),
    duration=st.integers(min_value=0, max_value=600),
)
@settings(max_examples=examples(600), deadline=None, suppress_health_check=[HealthCheck.too_slow])
@example(cal=Calendar(), offset=3, duration=10)  # Sunday start, Mon-Fri
@example(cal=Calendar(working_days=0b1000000), offset=0, duration=53)
def test_arithmetic_layout_equals_the_walk(cal: Calendar, offset: int, duration: int) -> None:
    anchor = _BASE + timedelta(days=offset)
    for new, old in (
        (cm._finish_from_start, cm._finish_from_start_walk),
        (cm._start_from_finish, cm._start_from_finish_walk),
    ):
        assert _outcome(new, anchor, duration, cal) == _outcome(old, anchor, duration, cal)


@given(
    cal=_calendars(base=date(5000, 1, 1), range_edges=True),
    anchor=_EDGE_ANCHORS,
    duration=st.integers(0, 40),
)
@settings(max_examples=examples(300), deadline=None)
# A short run touching each end, with the anchor just inside it: the landing is
# pushed over the run and off the representable range, where the walk raises.
@example(
    cal=Calendar(
        working_days=127, exceptions=[DateRange(start=date.min, end=date.min + timedelta(days=1))]
    ),
    anchor=date.min + timedelta(days=3),
    duration=3,
)
@example(
    cal=Calendar(
        working_days=127, exceptions=[DateRange(start=date.max - timedelta(days=1), end=date.max)]
    ),
    anchor=date.max - timedelta(days=3),
    duration=3,
)
def test_arithmetic_layout_equals_the_walk_at_the_date_range_edges(
    cal: Calendar, anchor: date, duration: int
) -> None:
    for new, old in (
        (cm._finish_from_start, cm._finish_from_start_walk),
        (cm._start_from_finish, cm._start_from_finish_walk),
    ):
        assert _outcome(new, anchor, duration, cal) == _outcome(old, anchor, duration, cal)


def test_mask_tables_are_keyed_on_the_seven_weekday_bits() -> None:
    """High-bit and negative masks share their 7-bit twin's table (bounded cache)."""
    for wide, narrow in ((255, 127), (-1, 127), ((1 << 40) | 5, 5), (128 | 5, 5)):
        assert cm._mask_table(wide) is cm._mask_table(narrow)
    assert set(cm._MASK_TABLES) <= set(range(128))


def test_a_run_past_the_scan_budget_raises_the_walks_error() -> None:
    """A gap longer than the walk's budget raises, not a silent far landing."""
    start = date(2026, 1, 5)
    blanket = DateRange(
        start=start + timedelta(days=1), end=start + timedelta(days=MAX_CALENDAR_SCAN_DAYS + 3)
    )
    cal = Calendar(exceptions=[blanket])
    new = _outcome(cm._finish_from_start, start, 2, cal)
    assert new == _outcome(cm._finish_from_start_walk, start, 2, cal)
    assert new[0] == "InvalidScheduleInput"


def _closure(start: date, days: int) -> DateRange:
    return DateRange(start=start, end=start + timedelta(days=days - 1))


@pytest.mark.parametrize("mask", [0b1111111, 0b0011111, 0b0000001, 0b1000001])
def test_layout_uses_the_walk_only_where_the_walk_raises(
    mask: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Sweep closure lengths across the scan budget, in both directions.

    A closure the calendar can still cross is laid out arithmetically, on the walk's
    own date; only one it cannot cross goes to the walk, for the walk's own error.
    """
    walk = cm._walk_working_days
    walked: list[date] = []

    def counting_walk(first: date, days: int, cal: Calendar, *, forward: bool) -> date:
        walked.append(first)
        return walk(first, days, cal, forward=forward)

    outcomes = set()
    before = date(2026, 1, 5)  # a Monday, a working day of every mask above
    for offset in range(1, 8):
        for days in range(MAX_CALENDAR_SCAN_DAYS - 20, MAX_CALENDAR_SCAN_DAYS + 2):
            closed = _closure(before + timedelta(days=offset), days)
            cal = Calendar(working_days=mask, exceptions=[closed])
            for new, old, anchor in (
                (cm._finish_from_start, cm._finish_from_start_walk, before),
                (
                    cm._start_from_finish,
                    cm._start_from_finish_walk,
                    closed.end + timedelta(days=20),
                ),
            ):
                expected = _outcome(old, anchor, 30, cal)
                walked.clear()
                with monkeypatch.context() as patch:
                    patch.setattr(cm, "_walk_working_days", counting_walk)
                    assert _outcome(new, anchor, 30, cal) == expected
                assert bool(walked) == (expected[0] != "ok"), (offset, days, expected)
                outcomes.add(expected[0])
    assert outcomes == {"ok", "InvalidScheduleInput"}


def test_a_long_closure_the_layout_does_not_cross_is_not_walked(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A closure wholly before the start or after the finish does not affect the layout."""
    monkeypatch.setattr(cm, "_walk_working_days", _no_walk)
    start = date(2150, 1, 5)
    behind = _closure(date(2026, 1, 1), MAX_CALENDAR_SCAN_DAYS + 50)
    ahead = _closure(date(2160, 1, 1), MAX_CALENDAR_SCAN_DAYS + 50)
    cal = Calendar(exceptions=[behind, ahead])
    finish = cm._finish_from_start(start, 10, cal)
    assert finish == cm._finish_from_start(start, 10, Calendar())
    assert cm._start_from_finish(finish, 10, cal) == start


def _no_walk(first: date, days: int, cal: Calendar, *, forward: bool) -> date:
    raise AssertionError("laid out day by day")


def test_schedule_across_a_long_closure_makes_no_walk(monkeypatch: pytest.MonkeyPatch) -> None:
    """Tasks of different lengths cross one long closure on the walk's own dates."""
    days = MAX_CALENDAR_SCAN_DAYS - 9
    cal = Calendar(working_days=0b0010010, exceptions=[_closure(date(2031, 6, 18), days)])
    start = date(2031, 5, 6)  # a Tuesday
    lengths = [15 + 40 * i for i in range(12)]
    expected = {f"t{n}": cm._finish_from_start_walk(start, n, cal) for n in lengths}
    assert min(expected.values()) > date(2131, 1, 1), "every task crosses the closure"
    monkeypatch.setattr(cm, "_walk_working_days", _no_walk)
    project = Project(
        id="p",
        name="p",
        start_date=start,
        calendar=cal,
        tasks=[Task(id=f"t{n}", name="", duration=timedelta(days=n)) for n in lengths],
        dependencies=[],
    )
    result = schedule(project)
    assert {t.id: t.early_finish for t in result.tasks} == expected
    assert {t.early_start for t in result.tasks} == {start}


# ---------------------------------------------------------------------------
# Engine level: schedule() with the arithmetic == schedule() with the walk
# ---------------------------------------------------------------------------


@contextmanager
def _walk_patched() -> Iterator[None]:
    """Patch the day walk into every engine module that imported the helpers."""
    swaps = {
        cm._finish_from_start: cm._finish_from_start_walk,
        cm._start_from_finish: cm._start_from_finish_walk,
    }
    patched: list[tuple[object, str, object]] = []
    for name, module in list(sys.modules.items()):
        if not name.startswith("trueppm_scheduler") or module is None:
            continue
        for attr in ("_finish_from_start", "_start_from_finish"):
            current = getattr(module, attr, None)
            if current in swaps:
                patched.append((module, attr, current))
                setattr(module, attr, swaps[current])
    assert len(patched) >= 4, "the patch reached too few modules to compare anything"
    try:
        yield
    finally:
        for restored, attr, original in patched:
            setattr(restored, attr, original)


def _snapshot(project: Project) -> tuple[str, object]:
    try:
        result = schedule(copy.deepcopy(project))
    except SchedulerError as err:
        return type(err).__name__, str(err)
    return "ok", repr(result)


_LINK_TYPES = st.sampled_from(list(DependencyType))


@st.composite
def _projects(draw: st.DrawFn) -> Project:
    start = _BASE + timedelta(days=draw(st.integers(0, 6)))
    per_task = draw(st.booleans())
    calendars = (
        {
            "a": draw(_calendars(base=start, budget_runs=False, wide_masks=False)),
            "b": draw(_calendars(base=start, budget_runs=False, wide_masks=False)),
        }
        if per_task
        else None
    )
    n = draw(st.integers(min_value=1, max_value=10))
    day = st.integers(min_value=-20, max_value=120).map(lambda d: start + timedelta(days=d))
    tasks = []
    for i in range(n):
        progress = draw(st.sampled_from(["none", "pct", "start", "finish", "both", "done"]))
        actual_start = draw(day) if progress in ("start", "both") else None
        actual_finish = draw(day) if progress in ("finish", "both") else None
        if actual_start and actual_finish and actual_finish < actual_start:
            actual_start, actual_finish = actual_finish, actual_start
        tasks.append(
            Task(
                id=f"t{i}",
                name=f"T{i}",
                duration=timedelta(days=draw(st.sampled_from([0, 0, 1, 2, 5, 13, 40]))),
                percent_complete=(
                    100.0
                    if progress == "done"
                    else float(draw(st.integers(1, 99)))
                    if progress in ("pct", "start")
                    else 0.0
                ),
                actual_start=actual_start,
                actual_finish=actual_finish,
                planned_start=draw(st.none() | day),
                live_day_end_on=actual_finish or actual_start if draw(st.booleans()) else None,
                calendar_id=draw(st.sampled_from([None, "a", "b"])) if per_task else None,
            )
        )
    deps = []
    for i in range(1, n):
        for p in draw(st.sets(st.integers(0, i - 1), max_size=2)):
            deps.append(
                Dependency(
                    predecessor_id=f"t{p}",
                    successor_id=f"t{i}",
                    dep_type=draw(_LINK_TYPES),
                    lag=timedelta(days=draw(st.integers(-5, 10))),
                )
            )
    return Project(
        id="p",
        name="p",
        start_date=start,
        tasks=tasks,
        dependencies=deps,
        # Budget-length runs are swept by the helper-level tests; here they would
        # make most projects unschedulable and starve the comparison.
        calendar=draw(_calendars(base=start, budget_runs=False, wide_masks=False)),
        status_date=draw(st.none() | day),
        calendars=calendars,
    )


@given(project=_projects())
@settings(max_examples=examples(400), deadline=None, suppress_health_check=[HealthCheck.too_slow])
def test_schedule_is_identical_with_the_walk(project: Project) -> None:
    new = _snapshot(project)
    with _walk_patched():
        old = _snapshot(project)
    assert new == old


def test_generator_reaches_the_forward_pass() -> None:
    """Guard the acceptance rate: a generator the engine mostly rejects compares nothing."""
    accepted = 0

    @given(project=_projects())
    @settings(max_examples=fixed_sample(200), deadline=None, database=None)
    def probe(project: Project) -> None:
        nonlocal accepted
        accepted += _snapshot(project)[0] == "ok"

    probe()
    assert accepted >= 150
