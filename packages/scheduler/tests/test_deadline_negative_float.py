"""Deadline-driven negative float (ADR-1763, #804).

The known answers are worked by hand from the definition MS Project and the PMBOK
backward pass share: a deadline is a late-finish ceiling, late dates retreat from it
through the links, and total float is late start less early start in working days, so
it is negative when the committed date cannot be met.

The property tests check three things no known answer can: a deadline never moves an
early date, tightening one never gives anybody float, and every late date it sets is
the latest one the *forward* pass itself accepts (``_latest_start_the_links_allow``,
which never runs the inversion under test).
"""

from __future__ import annotations

import dataclasses
import json
import random
from collections import Counter
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    DependencyType,
    InvalidScheduleInput,
    Project,
    ScheduleResult,
    Task,
    WorkingDayCounter,
    monte_carlo,
    roll_up_summary,
    schedule,
)
from trueppm_scheduler.derive import ContributionKind, derive_value
from trueppm_scheduler.engine.calendar_math import _signed_working_days_between
from trueppm_scheduler.models import DateRange

MON = date(2026, 1, 5)
FS, SS, FF, SF = DependencyType.FS, DependencyType.SS, DependencyType.FF, DependencyType.SF


def _task(tid: str, days: int, deadline: date | None = None, **kw: Any) -> Task:
    return Task(id=tid, name=tid, duration=timedelta(days=days), planned_finish=deadline, **kw)


def _link(pred: str, succ: str, dep_type: DependencyType = FS, lag: int = 0) -> Dependency:
    return Dependency(
        predecessor_id=pred, successor_id=succ, dep_type=dep_type, lag=timedelta(days=lag)
    )


def _project(tasks: list[Task], links: list[Dependency] = [], **kw: Any) -> Project:  # noqa: B006
    return Project(id="p", name="p", start_date=MON, tasks=tasks, dependencies=links, **kw)


def _run(project: Project) -> dict[str, Task]:
    return {t.id: t for t in schedule(project).tasks}


def _late(task: Task) -> tuple[date | None, date | None, int]:
    return task.late_start, task.late_finish, task.total_float.days


# ---------------------------------------------------------------------------
# Known answers
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("dep_type", "lag", "b_days", "deadline", "want_a", "want_b"),
    [
        # A 5-9 Jan, B 12-16. B by Wed 14 means 8-14, two working days sooner; A 1-7.
        (
            FS, 0, 5, date(2026, 1, 14),
            (date(2026, 1, 1), date(2026, 1, 7), -2), (date(2026, 1, 8), date(2026, 1, 14), -2),
        ),
        # B starts two calendar days after A: B 7-13. By Mon 12 means 6-12, so A must
        # start by Sunday 4, which is Friday 2.
        (
            SS, 2, 5, date(2026, 1, 12),
            (date(2026, 1, 2), date(2026, 1, 8), -1), (date(2026, 1, 6), date(2026, 1, 12), -1),
        ),
        # B finishes with A: B 7-9. By Thu 8 means A finishes on the 8th too.
        (
            FF, 0, 3, date(2026, 1, 8),
            (date(2026, 1, 2), date(2026, 1, 8), -1), (date(2026, 1, 6), date(2026, 1, 8), -1),
        ),
        # B finishes the working day before A starts: B 31 Dec - 2 Jan. By Thu 1 means A
        # starts on Fri 2.
        (
            SF, 0, 3, date(2026, 1, 1),
            (date(2026, 1, 2), date(2026, 1, 8), -1), (date(2025, 12, 30), date(2026, 1, 1), -1),
        ),
    ],
    ids=["FS", "SS+2", "FF", "SF"],
)  # fmt: skip
def test_a_missed_deadline_reaches_the_predecessor_through_every_link_type(
    dep_type: DependencyType,
    lag: int,
    b_days: int,
    deadline: date,
    want_a: tuple[date, date, int],
    want_b: tuple[date, date, int],
) -> None:
    links = [_link("A", "B", dep_type, lag)]
    before = _run(_project([_task("A", 5), _task("B", b_days)], links))
    got = _run(_project([_task("A", 5), _task("B", b_days, deadline)], links))

    assert _late(got["A"]) == want_a
    assert _late(got["B"]) == want_b
    for tid, task in got.items():
        assert (task.early_start, task.early_finish) == (
            before[tid].early_start,
            before[tid].early_finish,
        )
        assert task.is_critical
        assert task.free_float == timedelta(0)


def test_only_the_tasks_feeding_the_deadline_are_late() -> None:
    got = _run(
        _project(
            [_task("A", 5), _task("B", 5, date(2026, 1, 14)), _task("C", 5), _task("W", 12)],
            [_link("A", "B"), _link("A", "C")],
        )
    )
    assert {tid: t.total_float.days for tid, t in got.items()} == {"A": -2, "B": -2, "C": 2, "W": 0}
    assert not got["C"].is_critical


def test_a_deadline_met_exactly_is_zero_float_and_critical() -> None:
    got = _run(_project([_task("A", 5, date(2026, 1, 9)), _task("W", 10)]))
    assert _late(got["A"]) == (MON, date(2026, 1, 9), 0)
    assert got["A"].is_critical


def test_a_deadline_before_the_project_finish_reduces_float_and_after_it_changes_nothing() -> None:
    def float_with(deadline: date | None) -> int:
        return _run(_project([_task("A", 5, deadline), _task("W", 10)]))["A"].total_float.days

    assert float_with(None) == 5
    assert float_with(date(2026, 1, 13)) == 2
    assert float_with(date(2026, 1, 16)) == 5
    assert float_with(date(2026, 2, 16)) == 5


def test_a_non_working_deadline_is_the_last_working_day_before_it() -> None:
    for day in (date(2026, 1, 9), date(2026, 1, 10), date(2026, 1, 11)):
        got = _run(_project([_task("A", 6, day), _task("W", 10)]))["A"]
        assert (got.late_finish, got.total_float.days) == (date(2026, 1, 9), -1), day


def test_the_deadline_and_the_float_are_read_on_the_tasks_own_calendar() -> None:
    """A seven-day task meets a Sunday deadline on Sunday, and counts weekend days."""
    seven = Calendar(working_days=0b1111111)
    got = _run(
        _project(
            [_task("A", 9, date(2026, 1, 11), calendar_id="7"), _task("W", 15)],
            calendars={"7": seven},
        )
    )["A"]
    assert got.early_finish == date(2026, 1, 13)
    assert (got.late_finish, got.total_float.days) == (date(2026, 1, 11), -2)


def test_a_milestone_is_late_by_the_day_it_is_shown_on() -> None:
    def gate(deadline: date) -> Task:
        tasks = [_task("A", 5), _task("M", 0, deadline), _task("W", 15)]
        return _run(_project(tasks, [_link("A", "M")]))["M"]

    # A ends Friday 9 and M is shown that day; the weekend after it is no later.
    assert gate(date(2026, 1, 9)).total_float.days == 0
    assert gate(date(2026, 1, 11)).total_float.days == 0
    late = gate(date(2026, 1, 7))
    assert _late(late) == (date(2026, 1, 7), date(2026, 1, 7), -2)


def test_a_started_milestones_record_floors_the_start_its_predecessors_see() -> None:
    # M is recorded as started on Fri 9 and A, which feeds it SS, cannot start before
    # then: A runs 9-15. M's deadline is Wed 7, so M itself is two working days late.
    # The record holds M on the 9th, so the latest start A is offered is not Wed 7 but
    # the instant closing it, Thu 8: A is one day late (LS 8, LF 14), not two.
    got = _run(
        _project(
            [
                _task("A", 5, planned_start=date(2026, 1, 9)),
                _task("M", 0, date(2026, 1, 7), actual_start=date(2026, 1, 9)),
            ],
            [_link("A", "M", SS)],
        )
    )
    assert got["M"].total_float.days == -2
    assert (got["A"].early_start, got["A"].early_finish) == (date(2026, 1, 9), date(2026, 1, 15))
    assert _late(got["A"]) == (date(2026, 1, 8), date(2026, 1, 14), -1)


def test_completed_work_ignores_its_deadline_and_shields_what_came_before_it() -> None:
    done = {"actual_start": MON, "actual_finish": date(2026, 1, 9), "percent_complete": 100.0}
    got = _run(
        _project(
            [_task("P", 8), _task("A", 5, date(2026, 1, 6), **done), _task("W", 15)],
            [_link("P", "A")],
        )
    )
    assert (got["A"].total_float.days, got["A"].is_critical) == (0, False)
    assert got["P"].total_float.days == 7


def test_in_progress_work_is_measured_on_what_remains() -> None:
    # Ten days, 60% done, data date Mon 12: four days left, 12-15. By Tue 13 is two short.
    got = _run(
        _project(
            [
                _task("A", 10, date(2026, 1, 13), actual_start=MON, percent_complete=60.0),
                _task("W", 20),
            ],
            status_date=date(2026, 1, 12),
        )
    )["A"]
    assert (got.early_start, got.early_finish) == (date(2026, 1, 12), date(2026, 1, 15))
    assert _late(got) == (date(2026, 1, 8), date(2026, 1, 13), -2)


def test_a_summary_deadline_binds_every_leaf_and_the_tightest_ancestor_wins() -> None:
    tasks = [
        _task("Phase", 1, date(2026, 1, 14)),
        _task("Sub", 1, date(2026, 1, 8)),
        _task("A", 5),
        _task("B", 5, date(2026, 1, 13)),
        _task("W", 20),
    ]
    result = schedule(
        _project(tasks, [_link("A", "B")], children_map={"Phase": ["Sub", "B"], "Sub": ["A"]})
    )
    got = {t.id: t for t in result.tasks}
    # B 12-16 against its own Tue 13 (tighter than the phase's Wed 14): 3 behind, and A
    # behind it needs 6 Jan, tighter than the sub-phase's own 8 Jan.
    assert got["B"].total_float.days == -3
    assert got["A"].late_finish == date(2026, 1, 6)
    assert got["A"].planned_finish is None, "the echo is the caller's input, not the ceiling"
    rolled = roll_up_summary("Phase", [got["A"], got["B"]])
    assert (rolled.total_float.days, rolled.is_critical) == (-3, True)


def test_critical_path_lists_late_tasks_and_the_longest_path() -> None:
    result = schedule(_project([_task("A", 5, date(2026, 1, 7)), _task("W", 10), _task("X", 2)]))
    assert result.critical_path == ["A", "W"]
    assert result.project_finish == date(2026, 1, 16)


def test_an_absurd_deadline_reports_a_float_instead_of_failing_the_schedule() -> None:
    got = _run(_project([_task("A", 5, date.min), _task("W", 10)]))["A"]
    assert got.total_float.days < -200_000


def test_a_deadline_that_is_not_a_plain_date_is_refused() -> None:
    task = _task("A", 5)
    task.planned_finish = datetime(2026, 1, 9)
    with pytest.raises(InvalidScheduleInput, match="planned_finish"):
        schedule(_project([task]))


def test_the_public_counter_still_reads_an_inverted_span_as_empty() -> None:
    cal = Calendar()
    assert WorkingDayCounter(cal).between(date(2026, 1, 12), MON) == 0
    assert _signed_working_days_between(date(2026, 1, 12), MON, cal) == -5
    assert _signed_working_days_between(MON, date(2026, 1, 12), cal) == 5


def test_a_missed_deadline_leaves_monte_carlo_alone() -> None:
    est = {
        "optimistic_duration": timedelta(days=3),
        "most_likely_duration": timedelta(days=5),
        "pessimistic_duration": timedelta(days=12),
    }

    def percentiles(deadline: date | None) -> tuple[date, date, date]:
        got = monte_carlo(_project([_task("A", 5, deadline, **est)]), runs=200, seed=7)
        return got.p50, got.p80, got.p95

    assert percentiles(date(2026, 1, 2)) == percentiles(None)


def test_the_derivation_names_the_deadline() -> None:
    project = _project([_task("A", 5), _task("B", 5, date(2026, 1, 14))], [_link("A", "B")])
    result = schedule(project)

    finish = derive_value(project, "B", "late_finish", result)
    assert finish.binding is not None
    assert (finish.value, finish.binding.kind) == ("2026-01-14", ContributionKind.DEADLINE)
    upstream = derive_value(project, "A", "late_finish", result)
    assert upstream.binding is not None
    assert (upstream.value, upstream.binding.source_task_id) == ("2026-01-07", "B")
    assert derive_value(project, "A", "total_float", result).value == -2
    assert derive_value(project, "A", "free_float", result).value == 0

    moved = _project([_task("A", 5), _task("B", 5, date(2026, 1, 15))], [_link("A", "B")])
    with pytest.raises(InvalidScheduleInput, match="planned_finish"):
        derive_value(moved, "B", "late_finish", result)


# ---------------------------------------------------------------------------
# Properties over generated networks
# ---------------------------------------------------------------------------

_CALENDARS = {"4": Calendar(working_days=0b0001111), "7": Calendar(working_days=0b1111111)}
_LAGS = [0, 0, 0, 1, 2, 3, -1, -2]
_CASES = 400


def _network(rng: random.Random, *, progress: bool) -> Project:
    """A small random network: all four link types, leads, lags, milestones, calendars."""
    tasks: list[Task] = []
    size = rng.randint(2, 6)
    for i in range(size):
        milestone = rng.random() < 0.25
        task = _task(f"T{i}", 0 if milestone else rng.randint(1, 6))
        task.calendar_id = rng.choice([None, None, "4", "7"])
        roll = rng.random() if progress else 1.0
        if roll < 0.15:
            task.planned_start = MON + timedelta(days=rng.randint(0, 14))
        elif roll < 0.35:
            task.actual_start = MON + timedelta(days=rng.randint(0, 8))
            task.percent_complete = 0.0 if milestone else float(rng.choice([0, 30, 60]))
        elif roll < 0.45:
            task.actual_start, task.percent_complete = MON, 100.0
            task.actual_finish = MON + timedelta(days=rng.randint(0, 6))
        tasks.append(task)
    links = [
        _link(f"T{i}", f"T{j}", rng.choice([FS, SS, FF, SF]), rng.choice(_LAGS))
        for j in range(size)
        for i in range(j)
        if rng.random() < 0.45
    ]
    has_status = progress and rng.random() < 0.4
    closed = [DateRange(start=date(2026, 1, 14), end=date(2026, 1, 15))]
    return _project(
        tasks,
        links,
        status_date=MON + timedelta(days=rng.randint(0, 10)) if has_status else None,
        calendar=Calendar(exceptions=closed if rng.random() < 0.4 else []),
        calendars=_CALENDARS,
    )


def _with(project: Project, deadlines: dict[str, date]) -> Project:
    return dataclasses.replace(
        project,
        tasks=[dataclasses.replace(t, planned_finish=deadlines.get(t.id)) for t in project.tasks],
    )


def _live(project: Project) -> list[Task]:
    return [t for t in project.tasks if t.actual_finish is None and t.percent_complete < 100]


def _dump(result: ScheduleResult, *drop: str) -> str:
    doc = result.to_dict()
    for row in doc["tasks"]:
        for key in ("planned_finish", *drop):
            row.pop(key, None)
    return json.dumps(doc)


_NETWORKS = [
    pytest.param(seed, progress, id=f"{'progress' if progress else 'plan'}-{seed}")
    for progress in (False, True)
    for seed in range(_CASES // 100)
]


@pytest.mark.parametrize(("block", "progress"), _NETWORKS)
def test_deadline_properties(block: int, progress: bool) -> None:
    seen: Counter[str] = Counter()
    for seed in range(block * 100, (block + 1) * 100):
        rng = random.Random(seed)
        project = _network(rng, progress=progress)
        live = _live(project)
        if not live:
            continue
        base = schedule(project)
        rows = {t.id: t for t in base.tasks}

        # Identity: a deadline the finish already honors changes no byte.
        at_finish = schedule(_with(project, {t.id: base.project_finish for t in live}))
        assert _dump(at_finish) == _dump(base), seed

        # Met exactly everywhere: nothing is late.
        met = {t.id: rows[t.id].early_finish for t in live}
        assert all(t.total_float.days >= 0 for t in schedule(_with(project, met)).tasks), seed

        # Tightening one deadline: monotone, and only late dates and floats move.
        target = rng.choice(live).id
        finish = rows[target].early_finish
        assert finish is not None
        looser = rows
        for offset in (4, 1, 0, -1, -3, -8):
            deadline = finish + timedelta(days=offset)
            result = schedule(_with(project, {target: deadline}))
            moved = ("late_start", "late_finish", "total_float", "free_float", "is_critical")
            for row in result.tasks:
                was = looser[row.id]
                context = (seed, offset, row.id)
                assert row.total_float <= was.total_float, context
                assert row.late_start <= was.late_start, context
                assert row.late_finish <= was.late_finish, context
                assert timedelta(0) <= row.free_float <= max(row.total_float, timedelta(0)), context
                if row.id in {t.id for t in live}:
                    assert row.is_critical == (row.total_float.days <= 0), context
                    _assert_float_is_the_shown_span(project, row, context)
            assert ({t.id: t for t in result.tasks}[target].total_float.days < 0) == (offset < 0)
            critical = {t.id for t in result.tasks if t.is_critical}
            assert set(result.critical_path) == critical
            got, want = json.loads(_dump(result, *moved)), json.loads(_dump(base, *moved))
            got.pop("critical_path"), want.pop("critical_path")
            assert got == want, (seed, offset)
            seen["negative" if offset < 0 else "met"] += 1
            looser = {t.id: t for t in result.tasks}
    assert seen["negative"] > 100, seen


def _assert_float_is_the_shown_span(project: Project, row: Task, context: object) -> None:
    cal = project.calendar if row.calendar_id is None else _CALENDARS[row.calendar_id]
    assert row.early_start is not None and row.late_start is not None
    low, high = sorted((row.early_start, row.late_start))
    span = sum(cal.is_working_day(low + timedelta(days=i)) for i in range((high - low).days))
    assert row.total_float.days == (span if row.late_start >= row.early_start else -span), context


def _latest_start_the_links_allow(project: Project, tid: str, deadline: str, by: date) -> date:
    """The latest working day ``tid`` may start on for ``deadline`` to finish ``by`` then.

    Read off the forward pass alone: only ``tid`` and what follows it, no floors, the
    project start moved a year back so it holds nothing, and ``tid`` pinned day by day.
    """
    after = {tid}
    for t in project.tasks:  # already topological: links only run forward
        if any(d.successor_id == t.id and d.predecessor_id in after for d in project.dependencies):
            after.add(t.id)
    links = [
        d for d in project.dependencies if d.predecessor_id in after and d.successor_id in after
    ]
    links = [d for d in links if d.successor_id != tid]
    bare = [dataclasses.replace(t, planned_start=None) for t in project.tasks if t.id in after]
    start = MON - timedelta(days=364)
    cal = next(
        project.calendar if t.calendar_id is None else _CALENDARS[t.calendar_id]
        for t in project.tasks
        if t.id == tid
    )
    for back in range(-80, 120):
        day = MON - timedelta(days=back)
        if not cal.is_working_day(day):
            continue
        tasks = [dataclasses.replace(t, planned_start=day) if t.id == tid else t for t in bare]
        result = schedule(
            dataclasses.replace(project, start_date=start, tasks=tasks, dependencies=links)
        )
        end = next(t.early_finish for t in result.tasks if t.id == deadline)
        assert end is not None
        if end <= by:
            return day
    raise AssertionError("no start meets the deadline")


def test_late_starts_are_the_latest_the_forward_pass_accepts() -> None:
    """The oracle: every deadline-driven late start, against forward scheduling only."""
    checked = 0
    for seed in range(60):
        rng = random.Random(10_000 + seed)
        project = _network(rng, progress=False)
        rows = _run(project)
        target = rng.choice(project.tasks).id
        finish = rows[target].early_finish
        assert finish is not None
        deadline = finish + timedelta(days=rng.choice([-9, -6, -3, -1, 1]))
        got = _run(_with(project, {target: deadline}))
        reach = {target}
        for link in sorted(project.dependencies, key=lambda d: d.successor_id, reverse=True):
            if link.successor_id in reach:
                reach.add(link.predecessor_id)
        for tid in sorted(reach):
            if got[tid].duration == timedelta(0) or got[tid].late_start == rows[tid].late_start:
                continue
            want = _latest_start_the_links_allow(project, tid, target, deadline)
            assert got[tid].late_start == want, (seed, tid)
            checked += 1
    assert checked > 60, checked


def test_every_derivation_agrees_with_the_schedule_under_deadlines() -> None:
    for seed in range(150):
        rng = random.Random(20_000 + seed)
        project = _network(rng, progress=True)
        rows = {t.id: t for t in schedule(project).tasks}
        deadlines = {
            t.id: (rows[t.id].early_finish or MON) + timedelta(days=rng.choice([-9, -4, -1, 0, 2]))
            for t in _live(project)
            if rng.random() < 0.5
        }
        project = _with(project, deadlines)
        result = schedule(project)
        for row in result.tasks:
            for quantity in ("late_start", "late_finish", "total_float", "free_float"):
                value = getattr(row, quantity)
                want = value.days if isinstance(value, timedelta) else value.isoformat()
                derived = derive_value(project, row.id, quantity, result)
                assert derived.value == want, (seed, row.id, quantity)
                assert sum(c.is_binding for c in derived.contributions) == 1


# ---------------------------------------------------------------------------
# The Rust engine ignores a deadline (ADR-1763 item 10)
# ---------------------------------------------------------------------------

_FIXTURES = Path(__file__).resolve().parents[2] / "wasm-scheduler" / "fixtures"


@pytest.mark.skipif(not _FIXTURES.is_dir(), reason="shared fixtures live in the monorepo only")
def test_no_shared_fixture_carries_a_deadline_that_binds() -> None:
    """The two engines disagree on one, so it cannot be a parity case.

    ``reserved_fields_and_met_deadline.json`` holds the exact difference: with a binding deadline
    Python moves only these fields, and the Rust side (``planned_finish_is_ignored`` in
    ``tests/conformance.rs``) moves none.
    """
    checked = 0
    for path in sorted(_FIXTURES.glob("*.json")):
        doc = json.loads(path.read_text())
        if not isinstance(doc, dict) or "tasks" not in doc:
            continue
        if not any(t.get("planned_finish") for t in doc["tasks"]):
            continue
        project = Project.from_dict(doc)
        assert _dump(schedule(project)) == _dump(schedule(_with(project, {}))), path.name
        checked += 1
    assert checked, "reserved_fields_and_met_deadline.json should carry non-binding values"

    shared = _FIXTURES / "reserved_fields_and_met_deadline.json"
    project = Project.from_dict(json.loads(shared.read_text()))
    plain = {t["id"]: t for t in schedule(project).to_dict()["tasks"]}
    bound = _with(project, {project.tasks[-1].id: date(1990, 1, 1)})
    differs = {
        key
        for row in schedule(bound).to_dict()["tasks"]
        for key, value in row.items()
        if value != plain[row["id"]][key]
    }
    assert differs - {"planned_finish"} <= {
        "late_start", "late_finish", "total_float", "free_float", "is_critical",
    }  # fmt: skip
    assert "total_float" in differs
