"""``roll_up_summary`` derives a summary row from its scheduled leaves (#5010)."""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    InvalidScheduleInput,
    Project,
    Task,
    collect_leaves,
    expand_summary_dependencies,
    roll_up_summary,
    schedule,
)

_D = timedelta(days=1)


def _leaf(task_id: str, **fields: object) -> Task:
    task = Task(id=task_id, name=task_id, duration=_D)
    for key, value in fields.items():
        setattr(task, key, value)
    return task


def test_rolls_up_extremes_tightest_float_and_any_critical() -> None:
    a = _leaf(
        "a",
        early_start=date(2026, 3, 2),
        early_finish=date(2026, 3, 4),
        late_start=date(2026, 3, 5),
        late_finish=date(2026, 3, 9),
        scheduled_start=date(2026, 2, 27),
        total_float=3 * _D,
        free_float=2 * _D,
    )
    b = _leaf(
        "b",
        early_start=date(2026, 3, 3),
        early_finish=date(2026, 3, 10),
        late_start=date(2026, 3, 3),
        late_finish=date(2026, 3, 10),
        scheduled_start=date(2026, 3, 3),
        total_float=timedelta(0),
        is_critical=True,
    )

    rolled = roll_up_summary("s", [a, b], name="Phase 1")

    assert rolled is not None
    assert (rolled.id, rolled.name, rolled.duration) == ("s", "Phase 1", timedelta(0))
    assert rolled.early_start == date(2026, 3, 2)
    assert rolled.early_finish == date(2026, 3, 10)
    assert rolled.late_start == date(2026, 3, 3)
    assert rolled.late_finish == date(2026, 3, 10)
    assert rolled.scheduled_start == date(2026, 2, 27)
    assert rolled.total_float == timedelta(0)
    assert rolled.free_float == timedelta(0)
    assert rolled.is_critical is True


def test_missing_late_and_scheduled_dates_fall_back_to_the_early_dates() -> None:
    leaf = _leaf("a", early_start=date(2026, 3, 2), early_finish=date(2026, 3, 4))
    rolled = roll_up_summary("s", iter([leaf]))
    assert rolled is not None
    assert rolled.name == "s"
    assert rolled.late_start == rolled.scheduled_start == date(2026, 3, 2)
    assert rolled.late_finish == date(2026, 3, 4)
    assert rolled.is_critical is False


def test_leaves_without_total_float_roll_up_to_zero_float() -> None:
    # Documented: total_float is the tightest leaf float, "zero when no leaf has one".
    a = _leaf("a", early_start=date(2026, 3, 2), early_finish=date(2026, 3, 4), total_float=None)
    summary = roll_up_summary("s", [a])
    assert summary is not None
    assert summary.total_float == timedelta(days=0)
    # A leaf with a float alongside one without: the None is ignored, not treated as zero.
    b = _leaf("b", early_start=date(2026, 3, 3), early_finish=date(2026, 3, 5), total_float=2 * _D)
    mixed = roll_up_summary("s", [a, b])
    assert mixed is not None
    assert mixed.total_float == 2 * _D


def test_no_leaf_with_both_early_dates_rolls_up_to_none() -> None:
    assert roll_up_summary("s", []) is None
    assert roll_up_summary("s", [_leaf("a", early_start=date(2026, 3, 2))]) is None


def test_rolls_up_a_real_schedule_result() -> None:
    tasks = [
        Task(id="s", name="s", duration=timedelta(0)),
        Task(id="a", name="a", duration=2 * _D),
        Task(id="b", name="b", duration=3 * _D),
        Task(id="c", name="c", duration=_D),
    ]
    children = {"s": ["a", "b"]}
    leaves, deps = expand_summary_dependencies(
        tasks, [Dependency(predecessor_id="a", successor_id="c")], children
    )
    project = Project(
        id="p", name="p", start_date=date(2026, 3, 2), tasks=leaves, dependencies=deps
    )
    result = schedule(project)
    by_id = {t.id: t for t in result.tasks}

    rolled = roll_up_summary("s", [by_id[i] for i in collect_leaves("s", children)])

    assert rolled is not None
    assert rolled.early_start == date(2026, 3, 2)
    assert rolled.early_finish == max(by_id["a"].early_finish, by_id["b"].early_finish)
    assert rolled.total_float == min(by_id["a"].total_float, by_id["b"].total_float)
    assert rolled.is_critical == (by_id["a"].is_critical or by_id["b"].is_critical)


# --- #5183: float and criticality come from the incomplete leaves only -------------

_MON = date(2026, 3, 2)


def _scheduled_with_finished_work() -> dict[str, Task]:
    """A finished A, an open B with slack, and an open C that drives the finish."""
    a = Task(
        id="A",
        name="A",
        duration=2 * _D,
        actual_start=_MON,
        actual_finish=date(2026, 3, 3),
        percent_complete=100.0,
    )
    b = Task(id="B", name="B", duration=2 * _D)
    c = Task(id="C", name="C", duration=10 * _D)
    result = schedule(
        Project(id="p", name="p", start_date=_MON, status_date=date(2026, 3, 4), tasks=[a, b, c])
    )
    return {t.id: t for t in result.tasks}


def test_finished_leaf_does_not_zero_the_summary_float() -> None:
    by_id = _scheduled_with_finished_work()
    # The premise: the engine reports the finished leaf at zero float, not critical.
    assert by_id["A"].total_float == timedelta(0)
    assert by_id["A"].is_critical is False
    assert by_id["B"].total_float == 8 * _D

    rolled = roll_up_summary("S", [by_id["A"], by_id["B"]])
    assert rolled is not None
    assert rolled.total_float == 8 * _D
    assert rolled.is_critical is False


def test_finished_leaf_beside_critical_open_work_stays_critical() -> None:
    by_id = _scheduled_with_finished_work()
    rolled = roll_up_summary("S", [by_id["A"], by_id["C"]])
    assert rolled is not None
    assert rolled.total_float == timedelta(0)
    assert rolled.is_critical is True


def test_all_complete_summary_reads_like_a_completed_leaf() -> None:
    by_id = _scheduled_with_finished_work()
    rolled = roll_up_summary("S", [by_id["A"]])
    assert rolled is not None
    assert rolled.total_float == timedelta(0)
    assert rolled.is_critical is False
    # 100% with no recorded actual_finish counts as complete too.
    done = _leaf(
        "d", early_start=_MON, early_finish=_MON, total_float=timedelta(0), percent_complete=100.0
    )
    stale_flag = _leaf(
        "e", early_start=_MON, early_finish=_MON, actual_finish=_MON, is_critical=True
    )
    only_done = roll_up_summary("S", [done, stale_flag])
    assert only_done is not None
    assert only_done.total_float == timedelta(0)
    assert only_done.is_critical is False


def test_summary_float_and_criticality_never_contradict_on_engine_output() -> None:
    """On engine output, a rolled row with open work is critical exactly at zero float."""
    by_id = _scheduled_with_finished_work()
    for ids in (["A", "B"], ["A", "C"], ["B", "C"], ["A", "B", "C"], ["B"], ["C"]):
        rolled = roll_up_summary("S", [by_id[i] for i in ids])
        assert rolled is not None
        assert rolled.is_critical == (rolled.total_float == timedelta(0)), ids


# --- #5442: which edge of its day a summary's finish is ----------------------------

_FRI, _NEXT_MON = date(2026, 3, 6), date(2026, 3, 9)


def _phase(*, lag: int = 0, gate_start: date | None = None) -> tuple[Task, Task]:
    """``Build(5d, Mon..Fri) -FS-> Gate`` under one phase: ``(gate, phase row)``."""
    result = schedule(
        Project(
            id="p",
            name="p",
            start_date=_MON,
            children_map={"phase": ["build", "gate"]},
            tasks=[
                Task(id="phase", name="Phase", duration=timedelta(0)),
                Task(id="build", name="Build", duration=5 * _D),
                Task(id="gate", name="Gate", duration=timedelta(0), planned_start=gate_start),
            ],
            dependencies=[Dependency(predecessor_id="build", successor_id="gate", lag=lag * _D)],
        )
    )
    rows = {t.id: t for t in result.tasks}
    assert all(t.summary_at_day_end is None for t in result.tasks)
    phase = roll_up_summary("phase", [rows["build"], rows["gate"]])
    assert phase is not None
    return rows["gate"], phase


@pytest.mark.parametrize(
    ("network", "finish", "at_day_end"),
    [
        pytest.param({}, _FRI, True, id="gate-right-after-build"),
        pytest.param({"lag": 1}, _NEXT_MON, False, id="gate-lagged-over-the-weekend"),
        pytest.param({"gate_start": _NEXT_MON}, _NEXT_MON, False, id="gate-held-to-monday"),
    ],
)
def test_summary_carries_the_edge_of_its_closing_milestone(
    network: dict[str, Any], finish: date, at_day_end: bool
) -> None:
    gate, phase = _phase(**network)
    assert (gate.early_finish, gate.milestone_at_day_end) == (finish, at_day_end)
    assert (phase.early_finish, phase.summary_at_day_end) == (finish, at_day_end)
    assert phase.milestone_at_day_end is False


def _finishing(task_id: str, day: date, *, work: bool = False, day_end: bool = False) -> Task:
    row = _leaf(task_id, early_start=day, early_finish=day, milestone_at_day_end=day_end)
    if not work:
        row.duration = timedelta(0)
    return row


@pytest.mark.parametrize(
    ("leaves", "at_day_end"),
    [
        pytest.param([_finishing("w", _FRI, work=True)], True, id="work"),
        pytest.param([_finishing("m", _FRI)], False, id="start-of-day-milestone"),
        pytest.param([_finishing("m", _FRI, day_end=True)], True, id="end-of-day-milestone"),
        pytest.param(
            [_finishing("m", _FRI), _finishing("w", _FRI, work=True)], True, id="work-the-same-day"
        ),
        pytest.param(
            [_finishing("m", _FRI), _finishing("n", _FRI, day_end=True)],
            True,
            id="end-of-day-milestone-the-same-day",
        ),
        pytest.param([_finishing("m", _FRI), _finishing("n", _FRI)], False, id="two-at-the-start"),
        pytest.param(
            [_finishing("m", _NEXT_MON), _finishing("w", _FRI, work=True)],
            False,
            id="earlier-work-does-not-count",
        ),
    ],
)
def test_only_the_leaves_on_the_latest_day_decide_the_edge(
    leaves: list[Task], at_day_end: bool
) -> None:
    summary = roll_up_summary("s", leaves)
    assert summary is not None
    assert summary.summary_at_day_end is at_day_end


@pytest.mark.parametrize("day_end", [False, True])
def test_a_nested_summary_gives_the_edge_of_its_leaves(day_end: bool) -> None:
    """Rolling up a rolled phase agrees with rolling up the leaves themselves.

    A phase row is zero-duration with ``milestone_at_day_end`` False, so read as a
    milestone it would claim the start of the day whatever its leaves do.
    """
    gate = _finishing("gate", _NEXT_MON, day_end=day_end)
    build = _finishing("build", _FRI, work=True)
    inner = roll_up_summary("inner", [build, gate])
    assert inner is not None
    outer = roll_up_summary("outer", [inner, build])
    direct = roll_up_summary("outer", [build, gate, build])
    assert outer is not None and direct is not None
    assert outer.summary_at_day_end is direct.summary_at_day_end is day_end


def test_a_leaf_on_another_calendar_ending_the_night_before_keeps_the_start_edge() -> None:
    """A seven-day crew ending Sunday ends at the midnight that opens Monday, which is
    where the office gate sits: the phase finishes at the start of Monday. Working
    Monday as well moves it to the end of the day."""

    def phase(crew_days: int) -> Task:
        result = schedule(
            Project(
                id="p",
                name="p",
                start_date=_MON,
                calendars={"site": Calendar(working_days=127)},
                tasks=[
                    Task(id="crew", name="Crew", duration=crew_days * _D, calendar_id="site"),
                    Task(id="gate", name="Gate", duration=timedelta(0), planned_start=_NEXT_MON),
                ],
            )
        )
        row = roll_up_summary("phase", result.tasks)
        assert row is not None
        assert row.early_finish == _NEXT_MON
        return row

    assert phase(7).summary_at_day_end is False
    assert phase(8).summary_at_day_end is True


def test_work_with_no_remaining_work_is_read_as_the_instant_it_is_placed_at() -> None:
    """ADR-1474: such a leaf is an instant, so its own flag decides, until it completes."""
    leaf = _finishing("w", _NEXT_MON, work=True)
    leaf.zero_remaining = True
    summary = roll_up_summary("s", [leaf])
    assert summary is not None
    assert summary.summary_at_day_end is False
    leaf.percent_complete = 100.0
    summary = roll_up_summary("s", [leaf])
    assert summary is not None
    assert summary.summary_at_day_end is True


@pytest.mark.parametrize("edge", [True, False])
def test_the_edge_round_trips_and_is_absent_from_every_other_row(edge: bool) -> None:
    summary = roll_up_summary("s", [_finishing("m", _FRI, day_end=edge)])
    assert summary is not None
    document = summary.to_dict()
    assert document["summary_at_day_end"] is edge
    assert Task.from_dict(document) == summary
    # Emitted only when set, so an ordinary document is byte-identical to one from
    # before the key existed and an older engine still reads it.
    assert "summary_at_day_end" not in _leaf("a").to_dict()
    assert Task.from_dict({**_leaf("a").to_dict(), "summary_at_day_end": None}) == _leaf("a")


def test_a_wrong_typed_edge_is_refused_on_both_paths() -> None:
    bad = _leaf("a", summary_at_day_end="yes")
    with pytest.raises(InvalidScheduleInput, match="summary_at_day_end"):
        bad.to_dict()
    with pytest.raises(InvalidScheduleInput, match="summary_at_day_end"):
        schedule(Project(id="p", name="p", start_date=_MON, tasks=[bad]))
    with pytest.raises(InvalidScheduleInput, match="summary_at_day_end"):
        Task.from_dict({**_leaf("a").to_dict(), "summary_at_day_end": "yes"})


def test_schedule_clears_an_input_edge() -> None:
    stale = _leaf("a", summary_at_day_end=False)
    result = schedule(Project(id="p", name="p", start_date=_MON, tasks=[stale]))
    assert result.tasks[0].summary_at_day_end is None
