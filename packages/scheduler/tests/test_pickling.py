"""Pickle round-trips for the public model and result types (#4448).

``multiprocessing``, Dask and Ray ship ``Project`` in and ``ScheduleResult`` out by
pickling, so each public type must survive ``loads(dumps(x))`` equal to the
original, and scheduling the unpickled input must give the same answer. These also
guard the ``slots=True`` change (#4548), which alters default pickle behavior.
"""

from __future__ import annotations

import copyreg
import pickle
from concurrent.futures import ProcessPoolExecutor
from datetime import date, timedelta
from typing import Any

import pytest

from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Task,
    derive_value,
    monte_carlo,
    schedule,
)

_PROTOCOLS = list(range(pickle.HIGHEST_PROTOCOL + 1))


def _calendar() -> Calendar:
    return Calendar(
        working_days=0b0011111,
        exceptions=[
            DateRange(start=date(2026, 1, 19), end=date(2026, 1, 19)),
            DateRange(start=date(2026, 2, 2), end=date(2026, 2, 4)),
        ],
    )


def _project() -> Project:
    return Project(
        id="p",
        name="Pickle",
        start_date=date(2026, 1, 5),
        calendar=_calendar(),
        tasks=[
            Task(id="A", name="A", duration=timedelta(days=5)),
            Task(
                id="B",
                name="B",
                duration=timedelta(days=4),
                optimistic_duration=timedelta(days=2),
                most_likely_duration=timedelta(days=4),
                pessimistic_duration=timedelta(days=9),
            ),
            Task(id="C", name="C", duration=timedelta(days=3)),
            Task(id="M", name="M", duration=timedelta(0)),
        ],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="B",
                dep_type=DependencyType.FS,
                lag=timedelta(days=1),
            ),
            Dependency(predecessor_id="A", successor_id="C", dep_type=DependencyType.SS),
            Dependency(predecessor_id="B", successor_id="M", dep_type=DependencyType.FS),
            Dependency(predecessor_id="C", successor_id="M", dep_type=DependencyType.FF),
        ],
    )


def _roundtrip(obj: Any, protocol: int) -> Any:
    return pickle.loads(pickle.dumps(obj, protocol=protocol))


@pytest.mark.parametrize("protocol", _PROTOCOLS)
class TestRoundTrip:
    def test_task(self, protocol: int) -> None:
        task = _project().tasks[1]
        assert _roundtrip(task, protocol) == task

    def test_scheduled_task_keeps_computed_fields(self, protocol: int) -> None:
        task = schedule(_project()).tasks[0]
        assert task.early_finish is not None
        assert _roundtrip(task, protocol) == task

    def test_dependency(self, protocol: int) -> None:
        dep = _project().dependencies[0]
        assert _roundtrip(dep, protocol) == dep

    def test_date_range(self, protocol: int) -> None:
        rng = DateRange(start=date(2026, 1, 1), end=date(2026, 1, 3))
        assert _roundtrip(rng, protocol) == rng

    def test_calendar_with_exceptions(self, protocol: int) -> None:
        cal = _calendar()
        copy = _roundtrip(cal, protocol)
        assert copy == cal
        assert isinstance(copy.exceptions, tuple)
        for d in (date(2026, 1, 19), date(2026, 2, 3), date(2026, 1, 20), date(2026, 1, 24)):
            assert copy.is_working_day(d) == cal.is_working_day(d)

    def test_calendar_with_a_warm_cache(self, protocol: int) -> None:
        """The lazy exception index is built on first use; a pickle taken after must still work."""
        cal = _calendar()
        cal.is_working_day(date(2026, 1, 19))  # builds the cache
        copy = _roundtrip(cal, protocol)
        assert copy == cal
        assert copy.is_working_day(date(2026, 1, 19)) is False
        assert copy.is_working_day(date(2026, 1, 20)) is True

    def test_calendar_unpickled_is_still_normalized_and_cached(self, protocol: int) -> None:
        copy = _roundtrip(_calendar(), protocol)
        copy.exceptions = [DateRange(start=date(2026, 3, 2), end=date(2026, 3, 2))]  # type: ignore[assignment]
        assert isinstance(copy.exceptions, tuple)
        assert copy.is_working_day(date(2026, 3, 2)) is False
        assert copy.is_working_day(date(2026, 1, 19)) is True  # old exception is gone

    def test_project_equal_and_schedules_identically(self, protocol: int) -> None:
        project = _project()
        copy = _roundtrip(project, protocol)
        assert copy == project
        assert schedule(copy) == schedule(project)

    def test_schedule_result(self, protocol: int) -> None:
        project = _project()
        result = schedule(project)
        copy = _roundtrip(result, protocol)
        assert copy == result
        assert copy.to_dict() == result.to_dict()

    def test_schedule_result_unpickled_still_derives(self, protocol: int) -> None:
        """The result's weakref replay cache is dropped on pickle; derive still works."""
        project = _project()
        result = schedule(project)
        copy = _roundtrip(result, protocol)
        assert derive_value(project, "M", "early_start", copy) == derive_value(
            project, "M", "early_start", result
        )

    def test_monte_carlo_result(self, protocol: int) -> None:
        result = monte_carlo(_project(), runs=200, seed=7)
        copy = _roundtrip(result, protocol)
        assert copy == result
        assert copy.to_dict() == result.to_dict()

    def test_derivation(self, protocol: int) -> None:
        derivation = derive_value(_project(), "M", "early_start")
        copy = _roundtrip(derivation, protocol)
        assert copy == derivation
        assert copy.to_dict() == derivation.to_dict()


def _schedule_in_worker(project: Project) -> Any:
    return schedule(project)


def test_process_pool_round_trip() -> None:
    """Project goes to a worker process and ScheduleResult comes back, both by pickle."""
    project = _project()
    with ProcessPoolExecutor(max_workers=1) as pool:
        remote = pool.submit(_schedule_in_worker, project).result(timeout=60)
    assert remote == schedule(project)


def _dumps_unslotted(obj: Any, state: dict[str, Any], protocol: int) -> bytes:
    """Pickle ``obj`` the way a pre-``slots=True`` release did: ``{field: value}`` state."""
    import io

    class _Pickler(pickle.Pickler):
        def reducer_override(self, o: Any) -> Any:
            if o is not obj:
                return NotImplemented
            if protocol >= 2:
                return (copyreg.__newobj__, (type(o),), state)
            return (copyreg._reconstructor, (type(o), object, None), state)

    buf = io.BytesIO()
    _Pickler(buf, protocol).dump(obj)
    return buf.getvalue()


@pytest.mark.parametrize("protocol", _PROTOCOLS)
def test_pickle_written_before_slots_still_loads(protocol: int) -> None:
    """A 0.4 pickle holds a ``__dict__`` state; slotted classes must still accept it (#4548)."""
    project = _project()
    task = project.tasks[1]
    task_state = {f: getattr(task, f) for f in task.__slots__}
    assert pickle.loads(_dumps_unslotted(task, task_state, protocol)) == task
    cal = project.calendar
    cal_state = {
        "working_days": cal.working_days,
        "exceptions": cal.exceptions,
        "hours_per_day": cal.hours_per_day,
        "timezone": cal.timezone,
    }
    # No ``_exc_cache`` key: the slot must fall back to its default, not stay unset.
    legacy_cal = pickle.loads(_dumps_unslotted(cal, cal_state, protocol))
    assert legacy_cal == cal
    assert legacy_cal.is_working_day(date(2026, 1, 19)) is False


def test_shallow_and_deep_copy_of_slotted_models() -> None:
    """``schedule()`` shallow-copies every task; ``copy`` must keep working on slots (#4548)."""
    import copy

    project = _project()
    task = project.tasks[1]
    shallow = copy.copy(task)
    assert shallow == task
    assert shallow is not task
    shallow.name = "changed"
    assert task.name == "B"
    assert copy.deepcopy(project) == project
    cal = copy.copy(project.calendar)
    assert cal == project.calendar
    cal.exceptions = []  # type: ignore[assignment]
    assert cal.exceptions == ()  # Calendar's __setattr__ normalization still applies to a copy
    assert project.calendar.exceptions != ()


# ── User subclasses keep their own state (slots=True must not drop it) ──────────


class _MyTask(Task):
    """A plain subclass; gets a ``__dict__`` for its extra attribute."""


def _subclassed_task() -> _MyTask:
    t = _MyTask(id="t1", name="T", duration=timedelta(days=3))
    t.extra = "kept"  # type: ignore[attr-defined]
    return t


def test_subclass_extra_attribute_survives_copy_and_deepcopy() -> None:
    import copy

    t = _subclassed_task()
    for c in (copy.copy(t), copy.deepcopy(t)):
        assert type(c) is _MyTask
        assert c.extra == "kept"  # type: ignore[attr-defined]
        assert c.id == "t1"


@pytest.mark.parametrize("protocol", range(2, pickle.HIGHEST_PROTOCOL + 1))
def test_subclass_extra_attribute_survives_pickle(protocol: int) -> None:
    c = pickle.loads(pickle.dumps(_subclassed_task(), protocol))
    assert type(c) is _MyTask
    assert c.extra == "kept"  # type: ignore[attr-defined]


def test_schedule_preserves_subclass_attribute() -> None:
    project = Project(
        id="p",
        name="P",
        start_date=date(2026, 3, 2),
        tasks=[_subclassed_task()],
        calendar=_calendar(),
    )
    result = schedule(project)
    (out,) = result.tasks
    assert type(out) is _MyTask
    assert out.extra == "kept"  # type: ignore[attr-defined]


# ── Subclasses across every protocol, slots/weakref/mangling edge cases ─────────


class _P(Project):
    """Subclass of the weakref_slot dataclass; instances get a ``__dict__``."""


class _SlotTask(Task):
    __slots__ = ("__priv", "extra")


class _StrSlotTask(Task):
    __slots__ = "extra"


class _Cal(Calendar):
    pass


class _DR(DateRange):
    pass


def _roundtrips(obj: Any) -> list[Any]:
    import copy

    out = [copy.copy(obj), copy.deepcopy(obj)]
    out += [pickle.loads(pickle.dumps(obj, p)) for p in _PROTOCOLS]
    return out


def test_project_subclass_survives_copy_and_every_protocol() -> None:
    p = _P(id="p", name="P", start_date=date(2026, 3, 2), tasks=[], calendar=_calendar())
    p.extra = "kept"  # type: ignore[attr-defined]
    for c in _roundtrips(p):
        assert type(c) is _P
        assert c.extra == "kept"  # type: ignore[attr-defined]
        assert c.id == "p"


def test_project_subclass_schedules_and_keeps_attribute() -> None:
    p = _P(
        id="p",
        name="P",
        start_date=date(2026, 3, 2),
        tasks=[Task(id="A", name="A", duration=timedelta(days=2))],
        calendar=_calendar(),
    )
    p.extra = "kept"  # type: ignore[attr-defined]
    assert schedule(p).project_finish is not None
    assert p.extra == "kept"  # type: ignore[attr-defined]


def test_task_subclass_with_declared_slots_survives() -> None:
    t = _SlotTask(id="t", name="T", duration=timedelta(days=1))
    t.extra = "kept"
    t._SlotTask__priv = "private"  # type: ignore[attr-defined]
    for c in _roundtrips(t):
        assert type(c) is _SlotTask
        assert c.extra == "kept"
        assert c._SlotTask__priv == "private"  # type: ignore[attr-defined]


def test_task_subclass_with_string_slots_survives() -> None:
    t = _StrSlotTask(id="t", name="T", duration=timedelta(days=1))
    t.extra = "kept"
    for c in _roundtrips(t):
        assert type(c) is _StrSlotTask
        assert c.extra == "kept"


def test_calendar_and_frozen_daterange_subclasses_survive() -> None:
    cal = _Cal(working_days=0b0011111, exceptions=[])
    cal.extra = "kept"  # type: ignore[attr-defined]
    for c in _roundtrips(cal):
        assert type(c) is _Cal
        assert c.extra == "kept"  # type: ignore[attr-defined]
        assert c.working_days == 0b0011111
    dr = _DR(start=date(2026, 1, 1), end=date(2026, 1, 2))
    object.__setattr__(dr, "extra", "kept")
    for c in _roundtrips(dr):
        assert type(c) is _DR
        assert c.extra == "kept"  # type: ignore[attr-defined]
        assert c.start == date(2026, 1, 1)
