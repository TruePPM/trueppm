"""Permanent single-field-mutation contract sweep for the direct-object API (#3846).

The README's "Errors and input limits" section used to claim, unconditionally,
that every exception the engine raises subclasses ``ValueError`` (via
``SchedulerError``). That held for the ``from_dict``/``from_json`` ingestion path
(#826/#1207), but not for the **direct-object API** — constructing
``Project``/``Task``/``Dependency`` in Python, the way every README example does.

The 2026-09-16 pre-release audit measured this by single-field mutation: one field
of ``Task``/``Project``/``Dependency`` changed at a time, over every init field x a
12-value adversarial vector x both public entry points (``schedule()``,
``monte_carlo()``), catching ``SchedulerError`` and recording anything else. That
swept 31 distinct ``(field, entry point, exception)`` leaks across 13 fields, none a
``SchedulerError``. This module makes that sweep a permanent regression test rather
than a one-off finding: ``_validate_project`` was hardened (see ``engine/validate.py``,
``#3846``) to close every leak this sweep found, and the sweep itself stays here so
a future field addition or refactor that reopens one of these gaps fails a test
instead of shipping silently.

``Task.id`` is excluded from the Task sweep: ``Task.id=None``/``[]`` surfaces
``TypeError: None cannot be a node`` from the pre-0.5 graph library and is tracked separately under
**#2463** (0.5, ``release::stretch``) — a deliberate scope boundary, not an
oversight. Fixing it here would silently absorb #2463's scope into this issue.
"""

from __future__ import annotations

import dataclasses
import math
from datetime import date, timedelta
from typing import Any

import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    Project,
    SchedulerError,
    Task,
    expand_summary_dependencies,
    find_cycle,
    monte_carlo,
    schedule,
)

# The 12-value adversarial vector from the audit repro: every value is tried
# against every field regardless of that field's declared type, because the whole
# point is that a direct-object caller is not type-checked by the dataclass itself.
_ADVERSARIAL_VALUES: tuple[Any, ...] = (
    None,
    "x",
    -1,
    0,
    1.5,
    [],
    {},
    math.nan,
    math.inf,
    True,
    timedelta(days=-1),
    object(),
)

_TASK_FIELDS = [
    f.name
    for f in dataclasses.fields(Task)
    if f.init and f.name != "id"  # Task.id: tracked separately under #2463.
]
_PROJECT_FIELDS = [f.name for f in dataclasses.fields(Project) if f.init]
_DEPENDENCY_FIELDS = [f.name for f in dataclasses.fields(Dependency) if f.init]


def _base_project() -> Project:
    """A minimal, valid two-task/one-dependency project to mutate one field of."""
    return Project(
        id="p",
        name="P",
        start_date=date(2026, 1, 1),
        tasks=[
            Task(id="A", name="A", duration=timedelta(days=1)),
            Task(id="B", name="B", duration=timedelta(days=1)),
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        calendar=Calendar(),
    )


def _assert_only_scheduler_error(label: str, project: Project) -> None:
    """Both public entry points must return or raise only a SchedulerError.

    ``SchedulerError`` subclasses ``ValueError``, matching the README's documented
    contract; any *other* escaping exception (AttributeError, a bare TypeError,
    OverflowError, ...) is exactly the contract violation this issue exists to
    close.
    """

    def _monte_carlo() -> object:
        return monte_carlo(project, runs=5, seed=1, max_runs=None, max_tasks=None)

    for entry_point, call in (
        ("schedule", lambda: schedule(project)),
        ("monte_carlo", _monte_carlo),
    ):
        try:
            call()
        except SchedulerError:
            continue
        except Exception as exc:  # classifying the escape IS the test
            raise AssertionError(
                f"{label} via {entry_point}(): non-conforming escape {type(exc).__name__}: {exc}"
            ) from exc


@pytest.mark.parametrize("value", _ADVERSARIAL_VALUES)
@pytest.mark.parametrize("field", _PROJECT_FIELDS)
def test_project_field_mutation_conforms(field: str, value: Any) -> None:
    """Mutating any single Project field to an adversarial value must raise only
    a SchedulerError from schedule()/monte_carlo() (#3846)."""
    project = dataclasses.replace(_base_project(), **{field: value})
    _assert_only_scheduler_error(f"Project.{field}={value!r}", project)


@pytest.mark.parametrize("value", _ADVERSARIAL_VALUES)
@pytest.mark.parametrize("field", _TASK_FIELDS)
def test_task_field_mutation_conforms(field: str, value: Any) -> None:
    """Mutating any single Task field (except id, see #2463) to an adversarial
    value must raise only a SchedulerError (#3846)."""
    project = _base_project()
    mutated = dataclasses.replace(project.tasks[0], **{field: value})
    project.tasks = [mutated, project.tasks[1]]
    _assert_only_scheduler_error(f"Task.{field}={value!r}", project)


@pytest.mark.parametrize("value", _ADVERSARIAL_VALUES)
@pytest.mark.parametrize("field", _DEPENDENCY_FIELDS)
def test_dependency_field_mutation_conforms(field: str, value: Any) -> None:
    """Mutating any single Dependency field to an adversarial value must raise
    only a SchedulerError (#3846)."""
    project = _base_project()
    mutated = dataclasses.replace(project.dependencies[0], **{field: value})
    project.dependencies = [mutated]
    _assert_only_scheduler_error(f"Dependency.{field}={value!r}", project)


# --- Public entry-point argument sweep (#4518) ------------------------------------
#
# #3846 swept the *fields* of Project/Task/Dependency. This sweeps the *arguments* of
# every public entry point that takes a Project (or builds a model): each positional
# argument x the adversarial vector, accepting only a SchedulerError. Denominator:
# schedule, monte_carlo, derive_value (project/task_id/quantity), perturb_task_duration
# (project/task_id/delta_days), Calendar.compose, DateRange (start/end).

from trueppm_scheduler import (  # noqa: E402
    DateRange,
    InvalidScheduleInput,
    Quantity,
    UnknownTaskError,
    derive_value,
    perturb_task_duration,
    to_graph,
)


def _entry_points() -> dict[str, Any]:
    p = _base_project()
    tid = p.tasks[0].id
    return {
        "schedule(project)": lambda a: schedule(a),
        "monte_carlo(project)": lambda a: monte_carlo(a, runs=3),
        "derive_value(project)": lambda a: derive_value(a, tid, "early_start"),
        "derive_value(task_id)": lambda a: derive_value(p, a, "early_start"),
        "derive_value(quantity)": lambda a: derive_value(p, tid, a),
        "perturb_task_duration(project)": lambda a: perturb_task_duration(a, tid, 1),
        "perturb_task_duration(task_id)": lambda a: perturb_task_duration(p, a, 1),
        "perturb_task_duration(delta_days)": lambda a: perturb_task_duration(p, tid, a),
        "monte_carlo(max_runs)": lambda a: monte_carlo(p, runs=3, max_runs=a),
        "monte_carlo(max_tasks)": lambda a: monte_carlo(p, runs=3, max_tasks=a),
        "monte_carlo(runs)": lambda a: monte_carlo(p, runs=a),
        "derive_value(result)": lambda a: derive_value(p, tid, "early_start", a),
        "Calendar.compose(calendars)": lambda a: Calendar.compose(a),
        "Calendar.compose([element])": lambda a: Calendar.compose([a]),
        "DateRange(start)": lambda a: DateRange(start=a, end=date(2026, 1, 2)),
        "DateRange(end)": lambda a: DateRange(start=date(2026, 1, 1), end=a),
        "to_graph(result)": lambda a: to_graph(a, p),
        "to_graph(project)": lambda a: to_graph(schedule(p), a),
    }


@pytest.mark.parametrize(
    "value", (*_ADVERSARIAL_VALUES, 10**9, "2026-01-01", [{"working_days": 3}])
)
@pytest.mark.parametrize("name", sorted(_entry_points()))
def test_public_entry_point_arguments_conform(name: str, value: Any) -> None:
    """Every public entry point refuses a wrong-typed argument with a SchedulerError."""
    try:
        _entry_points()[name](value)
    except SchedulerError:
        pass
    except Exception as exc:
        pytest.fail(f"{name} with {value!r} leaked {type(exc).__name__}: {exc}")


# Public callables in ``__all__`` that are not swept above, with the reason. A new
# public function must either join ``_entry_points()`` or be listed here on purpose.
_SWEEP_EXEMPT: dict[str, str] = {
    "find_cycle": "edge-list helper with its own contract; not a Project entry point",
    "expand_summary_dependencies": "list-argument helper with its own contract",
    "collect_leaves": "children-map helper with its own contract; not a Project entry point",
    # Calendar helpers: their only raise is InvalidScheduleInput on a degenerate
    # calendar, pinned in tests/test_calendar_helpers.py.
    "next_working_day": "calendar helper with its own contract; not a Project entry point",
    "previous_working_day": "calendar helper with its own contract; not a Project entry point",
    "nth_working_day": "calendar helper with its own contract; not a Project entry point",
    "working_day_count": "calendar helper; total over any date pair, raises nothing",
    "roll_up_summary": "leaf-row helper; total over any leaf list, raises nothing",
    "duration_percentiles": "forecast helper over plain numbers; raises nothing",
    "velocity_band_dates": "forecast helper over plain numbers; raises nothing",
    "forecast_velocity_delivery": (
        "forecast helper over plain numbers; runs monte_carlo, so it raises only what "
        "monte_carlo raises for refused input (a SchedulerError)"
    ),
    "forecast_throughput_delivery": "forecast helper over plain numbers; raises nothing",
}


def test_every_public_callable_is_swept_or_exempt() -> None:
    import inspect

    import trueppm_scheduler as pkg

    swept = {key.split("(")[0].split(".")[-1] for key in _entry_points()}
    for name in pkg.__all__:
        obj = getattr(pkg, name)
        if not callable(obj) or not inspect.isfunction(obj):
            continue  # constants, exception classes, enums and model dataclasses
        assert name in swept or name in _SWEEP_EXEMPT, (
            f"public function {name!r} is in __all__ but neither swept by "
            "_entry_points() nor listed in _SWEEP_EXEMPT"
        )


def test_date_range_refuses_datetime() -> None:
    from datetime import datetime

    with pytest.raises(SchedulerError):
        DateRange(start=datetime(2026, 1, 1), end=date(2026, 1, 2))
    with pytest.raises(SchedulerError):
        DateRange(start=date(2026, 1, 1), end=datetime(2026, 1, 2))


def test_monte_carlo_runs_ceiling_and_cap_types() -> None:
    p = _base_project()
    with pytest.raises(SchedulerError):
        monte_carlo(p, runs=10**19)
    with pytest.raises(SchedulerError):
        monte_carlo(p, runs=3, max_runs="x")  # type: ignore[arg-type]


def test_derive_value_quantity_error_lists_allowed() -> None:
    p = _base_project()
    with pytest.raises(SchedulerError, match="early_start"):
        derive_value(p, p.tasks[0].id, "nope")


@pytest.mark.parametrize("quantity", [None, 3, "EARLY_START", "bogus"])
def test_derive_value_unknown_quantity_is_a_scheduler_error(quantity: Any) -> None:
    """#2182: an unknown quantity is InvalidScheduleInput, still a ValueError."""
    p = _base_project()
    with pytest.raises(InvalidScheduleInput) as exc:
        derive_value(p, "A", quantity)
    assert isinstance(exc.value, SchedulerError)
    assert isinstance(exc.value, ValueError)


@pytest.mark.parametrize("task_id", [["A"], {"A": 1}, None, 7])
def test_derive_value_unhashable_or_non_string_task_id(task_id: Any) -> None:
    """#2182: a non-string task id is UnknownTaskError, never a bare TypeError."""
    with pytest.raises(UnknownTaskError):
        derive_value(_base_project(), task_id, "early_start")


def test_derive_value_dangling_dependency_in_prebuilt_result() -> None:
    """#2182: a dependency naming a task absent from ``result`` is UnknownTaskError."""
    p = _base_project()
    res = schedule(p)
    stale = dataclasses.replace(res, tasks=[t for t in res.tasks if t.id != "A"])
    with pytest.raises(UnknownTaskError, match="A"):
        derive_value(p, "B", Quantity.EARLY_START, result=stale)


@pytest.mark.parametrize("delta", [True, False, 10**9, -(10**9), 1.5])
def test_perturb_rejects_bool_overflow_and_float(delta: Any) -> None:
    p = _base_project()
    with pytest.raises(SchedulerError):
        perturb_task_duration(p, p.tasks[0].id, delta)


def test_string_date_range_refused_at_construction() -> None:
    with pytest.raises(SchedulerError):
        DateRange(start="2026-01-01", end="2026-01-02")  # type: ignore[arg-type]


# --- Sibling parser hardening (#4522) ----------------------------------------
#
# The 2026-10 completeness-check on #4518 found Dependency.from_dict and
# find_cycle's children_map still leaking bare builtins. Both sit outside the
# _entry_points() sweep above — Dependency.from_dict is a classmethod, not a
# module-level function, and find_cycle/expand_summary_dependencies already
# carry a dedicated _SWEEP_EXEMPT entry because they are edge-list helpers
# with their own contract — so they get their own targeted sweep here instead.

_DEPENDENCY_MALFORMED_DOCS: tuple[Any, ...] = (
    None,
    "x",
    [],
    {},
    {"predecessor_id": "A"},
    {"successor_id": "B"},
)


@pytest.mark.parametrize("doc", _DEPENDENCY_MALFORMED_DOCS)
def test_dependency_from_dict_rejects_malformed_document(doc: Any) -> None:
    """Dependency.from_dict refuses a non-mapping document or one missing a
    required key with a SchedulerError, never a bare AttributeError/KeyError/
    TypeError (#4522)."""
    with pytest.raises(SchedulerError):
        Dependency.from_dict(doc)  # type: ignore[arg-type]


# A list/dict child is unhashable (bare TypeError from dict.get()); None is
# hashable and was *silently* accepted as a leaf id instead of erroring at all.
_CHILDREN_MAP_MALFORMED_CHILDREN: tuple[Any, ...] = (None, 1, [], {}, ["x"])


@pytest.mark.parametrize("bad_child", _CHILDREN_MAP_MALFORMED_CHILDREN)
def test_find_cycle_rejects_malformed_child_id(bad_child: Any) -> None:
    """find_cycle refuses a non-string child id in children_map with a
    SchedulerError, never a bare ValueError/TypeError from dict.get(),
    and never silently schedules a None/non-string leaf (#4522)."""
    with pytest.raises(SchedulerError):
        find_cycle([("a", "b")], children_map={"a": [bad_child]})


@pytest.mark.parametrize("bad_child", _CHILDREN_MAP_MALFORMED_CHILDREN)
def test_expand_summary_dependencies_rejects_malformed_child_id(bad_child: Any) -> None:
    """expand_summary_dependencies shares find_cycle's children_map validator
    (_check_children_map) and must refuse the same malformed child ids — a
    None child previously produced a Dependency with a None endpoint instead
    of raising at all (#4522)."""
    tasks = [Task(id="L", name="L", duration=timedelta(days=1))]
    deps = [Dependency(predecessor_id="S", successor_id="L")]
    with pytest.raises(SchedulerError):
        expand_summary_dependencies(tasks, deps, {"S": [bad_child]})


# A non-string key never matches a string edge/task endpoint, so (unlike a bad
# child id) it does not crash at all — the whole entry is silently accepted and
# ignored as a dead no-op. That is the same class of gap as a bad child id, just
# without a bare-exception symptom to notice it by (#4522 completeness-check gap).
_CHILDREN_MAP_MALFORMED_KEYS: tuple[Any, ...] = (None, 1, 1.5, ())


@pytest.mark.parametrize("bad_key", _CHILDREN_MAP_MALFORMED_KEYS)
def test_find_cycle_rejects_non_string_summary_id(bad_key: Any) -> None:
    """find_cycle refuses a non-string children_map key (summary id) with a
    SchedulerError instead of silently accepting it as an inert no-op (#4522)."""
    with pytest.raises(SchedulerError):
        find_cycle([("a", "b")], children_map={bad_key: ["a"]})


@pytest.mark.parametrize("bad_key", _CHILDREN_MAP_MALFORMED_KEYS)
def test_expand_summary_dependencies_rejects_non_string_summary_id(bad_key: Any) -> None:
    """expand_summary_dependencies shares find_cycle's children_map validator and
    must refuse the same non-string summary id (#4522)."""
    tasks = [Task(id="L", name="L", duration=timedelta(days=1))]
    deps = [Dependency(predecessor_id="S", successor_id="L")]
    with pytest.raises(SchedulerError):
        expand_summary_dependencies(tasks, deps, {bad_key: ["L"]})
