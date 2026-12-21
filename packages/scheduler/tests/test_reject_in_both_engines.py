"""Reject-in-both-engines validation parity (#1817, #1818).

Two inputs used to be *accepted* by both engines but scheduled *differently*, a
silent Python↔Rust divergence: duplicate ``(predecessor, successor)`` edges (Python's
DiGraph keeps the last, Rust's petgraph applies all) and sub-day durations/lags
(Python floors ``timedelta.days``, Rust rounds ``seconds/86400``). Rather than pick a
shared rounding/merge rule, both engines now *reject* these up front, so they can
never disagree. The cross-engine rejection is asserted by the shared fixtures under
``fixtures/invalid/`` (``duplicate_edge``, ``fractional_duration``, ``fractional_lag``,
plus the #1826 Rust-catch-up cases); these tests pin the Python side and, crucially,
the good paths — that a whole-day project (including a whole-day negative lead lag) is
*not* over-rejected.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    DependencyType,
    InvalidScheduleInput,
    Project,
    Task,
    derive_value,
    monte_carlo,
    schedule,
)


def _project(tasks: list[Task], deps: list[Dependency]) -> Project:
    return Project(id="p", name="p", start_date=date(2026, 4, 1), tasks=tasks, dependencies=deps)


def _task(tid: str, td: timedelta, **kw: object) -> Task:
    return Task(id=tid, name=tid, duration=td, **kw)  # type: ignore[arg-type]


# --- #1817: duplicate edges -------------------------------------------------


def test_duplicate_pred_succ_edge_rejected() -> None:
    deps = [
        Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS),
        Dependency(
            predecessor_id="A", successor_id="B", dep_type=DependencyType.SS, lag=timedelta(days=1)
        ),
    ]
    with pytest.raises(InvalidScheduleInput, match="Duplicate dependency"):
        schedule(_project([_task("A", timedelta(days=5)), _task("B", timedelta(days=3))], deps))


def test_reverse_pair_is_not_a_duplicate_but_forms_a_cycle() -> None:
    """A->B and B->A are distinct edges (keyed on the ordered pair), so the duplicate
    guard does not fire; they form a cycle, which is rejected as such."""
    from trueppm_scheduler import CyclicDependencyError

    deps = [
        Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS),
        Dependency(predecessor_id="B", successor_id="A", dep_type=DependencyType.FS),
    ]
    with pytest.raises(CyclicDependencyError):
        schedule(_project([_task("A", timedelta(days=2)), _task("B", timedelta(days=2))], deps))


# --- #1818: fractional durations / lags -------------------------------------


@pytest.mark.parametrize(
    "bad",
    [timedelta(days=1, hours=12), timedelta(hours=36), timedelta(hours=-10), timedelta(minutes=90)],
)
def test_fractional_duration_rejected(bad: timedelta) -> None:
    with pytest.raises(InvalidScheduleInput, match="whole number of days"):
        schedule(_project([_task("A", bad)], []))


def test_fractional_pert_estimate_rejected() -> None:
    t = _task(
        "A",
        timedelta(days=3),
        optimistic_duration=timedelta(days=1, hours=6),
        most_likely_duration=timedelta(days=3),
        pessimistic_duration=timedelta(days=5),
    )
    with pytest.raises(InvalidScheduleInput, match="whole number of days"):
        schedule(_project([t], []))


def test_fractional_lag_rejected() -> None:
    deps = [
        Dependency(
            predecessor_id="A",
            successor_id="B",
            dep_type=DependencyType.SS,
            lag=timedelta(hours=12),
        )
    ]
    with pytest.raises(InvalidScheduleInput, match="whole number of days"):
        schedule(_project([_task("A", timedelta(days=2)), _task("B", timedelta(days=2))], deps))


# --- good paths must NOT be over-rejected -----------------------------------


def test_whole_day_project_still_schedules() -> None:
    deps = [
        Dependency(
            predecessor_id="A", successor_id="B", dep_type=DependencyType.FS, lag=timedelta(days=2)
        )
    ]
    result = schedule(
        _project([_task("A", timedelta(days=5)), _task("B", timedelta(days=3))], deps)
    )
    assert result.project_finish == date(2026, 4, 14)


def test_whole_day_negative_lead_lag_still_allowed() -> None:
    """A negative *whole-day* lag is a valid lead, not a fractional value; it must
    still schedule (only sub-day lags are rejected)."""
    deps = [
        Dependency(
            predecessor_id="A", successor_id="B", dep_type=DependencyType.FS, lag=timedelta(days=-2)
        )
    ]
    result = schedule(
        _project([_task("A", timedelta(days=5)), _task("B", timedelta(days=3))], deps)
    )
    assert result.project_finish == date(2026, 4, 8)


def test_zero_lag_and_zero_duration_milestone_still_allowed() -> None:
    deps = [Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS)]
    result = schedule(_project([_task("A", timedelta(days=4)), _task("B", timedelta(0))], deps))
    assert result.project_finish is not None


# --- #1862: reserved-field type strictness (Calendar.from_dict) -------------


@pytest.mark.parametrize("bad", ["eight", True, None, [8]])
def test_calendar_from_dict_rejects_non_number_hours_per_day(bad: object) -> None:
    """serde types ``hours_per_day`` as ``f64``; a non-number (and bool, which is not
    a JSON number to serde) parsed in Python but failed in Rust — reject it here too."""
    with pytest.raises(InvalidScheduleInput, match="hours_per_day must be a number"):
        Calendar.from_dict({"hours_per_day": bad})


@pytest.mark.parametrize("bad", [123, True, ["UTC"]])
def test_calendar_from_dict_rejects_non_string_timezone(bad: object) -> None:
    """serde types ``timezone`` as ``String``; a non-string must be rejected to match."""
    with pytest.raises(InvalidScheduleInput, match="timezone must be a string"):
        Calendar.from_dict({"timezone": bad})


# --- #1862: duplicate JSON key (Project.from_json object_pairs_hook) ---------


def test_duplicate_json_key_rejected() -> None:
    """``json.loads`` silently keeps the last value for a repeated key; Rust serde
    rejects it as ``duplicate field``. Reject it here so both engines agree."""
    with pytest.raises(InvalidScheduleInput, match="Duplicate JSON key"):
        Project.from_json('{"id": "p", "id": "q"}')


# --- #1862: sub-microsecond duration quantization ---------------------------


def test_sub_microsecond_duration_rejected() -> None:
    """A raw seconds value with sub-µs precision (1 day + 100 ns) is silently rounded
    to a whole day by ``timedelta`` and would then pass the whole-day check; Rust
    validates the raw f64 and rejects it. Reject it here before the evidence is lost."""
    with pytest.raises(InvalidScheduleInput, match="sub-microsecond precision"):
        Task.from_dict({"id": "A", "name": "A", "duration": 86400.0000001})


# --- #2119: actuals recorded out of order (finish before start) -------------


def test_actual_start_after_finish_rejected() -> None:
    """A completed task cannot have finished before it started. ADR-0136 keeps
    actuals verbatim, so without this guard the engine emits an inverted early
    window (early_start > early_finish) — the contract-fuzz falsifying example that
    opened #2119. Both engines reject it at the validation layer instead.
    """
    bad = Task(
        id="t0",
        name="",
        duration=timedelta(0),
        actual_start=date(2000, 1, 2),
        actual_finish=date(2000, 1, 1),
    )
    project = Project(id="0", name="", start_date=date(2000, 1, 1), tasks=[bad], dependencies=[])
    with pytest.raises(InvalidScheduleInput, match="actual_start must not be after actual_finish"):
        schedule(project)


def test_equal_actuals_not_over_rejected() -> None:
    """A same-day zero-duration completion (actual_start == actual_finish) is valid
    and must schedule; the ordering guard is strict-greater, not >=."""
    same = _task("A", timedelta(0), actual_start=date(2026, 4, 3), actual_finish=date(2026, 4, 3))
    result = schedule(_project([same], []))
    (t,) = result.tasks
    assert t.early_start == t.early_finish == date(2026, 4, 3)


def test_out_of_sequence_actuals_vs_predecessor_still_allowed() -> None:
    """The guard rejects only a task whose *own* actuals invert. A completed task
    whose (internally ordered) actuals sit before its predecessor is genuine
    out-of-sequence reality and must still be surfaced verbatim (ADR-0136), not
    rejected — this is the case the guard must NOT catch."""
    pred = _task("A", timedelta(days=3), planned_start=date(2026, 4, 20))
    # B is complete, its actuals ordered, but earlier than A: reality ran ahead of plan.
    done_early = _task(
        "B", timedelta(days=2), actual_start=date(2026, 4, 1), actual_finish=date(2026, 4, 2)
    )
    deps = [Dependency(predecessor_id="A", successor_id="B", dep_type=DependencyType.FS)]
    result = schedule(_project([pred, done_early], deps))
    b = next(t for t in result.tasks if t.id == "B")
    assert b.early_start == date(2026, 4, 1)
    assert b.early_finish == date(2026, 4, 2)


# --- #4130: non-string task id / name ----------------------------------------


@pytest.mark.parametrize("bad", [7, None, [1], {"a": 1}, 1.5, True])
def test_from_dict_rejects_non_string_task_id(bad: object) -> None:
    base = {"id": "p", "name": "p", "start_date": "2026-01-05"}
    doc = {**base, "tasks": [{"id": bad, "name": "a", "duration": 86400}]}
    with pytest.raises(InvalidScheduleInput, match="id must be a string"):
        Project.from_dict(doc)
    with pytest.raises(InvalidScheduleInput, match="id must be a string"):
        Task.from_dict({"id": bad, "name": "a", "duration": 86400})


@pytest.mark.parametrize("bad", [7, None, ["x"]])
def test_from_dict_rejects_non_string_task_and_project_name(bad: object) -> None:
    with pytest.raises(InvalidScheduleInput, match="name must be a string"):
        Task.from_dict({"id": "a", "name": bad, "duration": 86400})
    with pytest.raises(InvalidScheduleInput, match="name must be a string"):
        Project.from_dict({"id": "p", "name": bad, "start_date": "2026-01-05"})
    with pytest.raises(InvalidScheduleInput, match="id must be a string"):
        Project.from_dict({"id": bad, "name": "p", "start_date": "2026-01-05"})


@pytest.mark.parametrize("bad", [7, None, [1], {"a": 1}])
def test_direct_object_rejects_non_string_task_id(bad: object) -> None:
    p = _project([_task(bad, timedelta(days=1))], [])  # type: ignore[arg-type]
    with pytest.raises(InvalidScheduleInput, match="Task id must be a string"):
        schedule(p)


def _run_schedule(p: Project) -> object:
    return schedule(p)


def _run_monte_carlo(p: Project) -> object:
    return monte_carlo(p, runs=2, seed=1)


def _run_derive_value(p: Project) -> object:
    return derive_value(p, "A", "early_start")


_ENTRY_POINTS = [
    pytest.param(_run_schedule, id="schedule"),
    pytest.param(_run_monte_carlo, id="monte_carlo"),
    pytest.param(_run_derive_value, id="derive_value"),
]


@pytest.mark.parametrize("entry", _ENTRY_POINTS)
@pytest.mark.parametrize("bad", [5, None, ["x"]])
def test_direct_object_rejects_non_string_task_name(
    entry: Callable[[Project], object], bad: object
) -> None:
    """A non-str Task.name used to schedule on the direct-object path while Rust's
    ``String`` serde rejects it — every public entry point must refuse it (#4130)."""
    p = _project([Task(id="A", name=bad, duration=timedelta(days=1))], [])  # type: ignore[arg-type]
    with pytest.raises(InvalidScheduleInput, match="Task 'A' name must be a string"):
        entry(p)


@pytest.mark.parametrize("entry", _ENTRY_POINTS)
@pytest.mark.parametrize("field_name", ["id", "name"])
@pytest.mark.parametrize("bad", [5, None, ["x"]])
def test_direct_object_rejects_non_string_project_id_and_name(
    entry: Callable[[Project], object], field_name: str, bad: object
) -> None:
    p = _project([_task("A", timedelta(days=1))], [])
    setattr(p, field_name, bad)
    with pytest.raises(InvalidScheduleInput, match=f"Project {field_name} must be a string"):
        entry(p)


@pytest.mark.parametrize("entry", _ENTRY_POINTS)
@pytest.mark.parametrize("bad", [7, None])
def test_direct_object_rejects_non_string_task_id_every_entry_point(
    entry: Callable[[Project], object], bad: object
) -> None:
    p = _project([_task(bad, timedelta(days=1))], [])  # type: ignore[arg-type]
    with pytest.raises(InvalidScheduleInput, match="Task id must be a string"):
        entry(p)


@pytest.mark.parametrize("entry", _ENTRY_POINTS)
def test_empty_string_names_still_accepted(entry: Callable[[Project], object]) -> None:
    """Only the *type* is checked — an empty name is a valid ``String`` in Rust too."""
    p = Project(
        id="",
        name="",
        start_date=date(2026, 4, 1),
        tasks=[Task(id="A", name="", duration=timedelta(days=1))],
        dependencies=[],
    )
    entry(p)


def test_string_ids_still_schedule() -> None:
    assert schedule(_project([_task("A", timedelta(days=1))], [])).tasks[0].id == "A"
