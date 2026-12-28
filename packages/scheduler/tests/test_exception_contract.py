"""Permanent single-field-mutation contract sweep for the direct-object API (#3846).

The "Errors and input limits" docs (then in the README) used to claim, unconditionally,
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

import contextlib
import dataclasses
import math
from collections.abc import Callable
from datetime import date, timedelta
from decimal import Decimal
from fractions import Fraction
from typing import Any

import numpy as np
import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    InvalidScheduleInput,
    Project,
    SchedulerError,
    Task,
    derive_value,
    duration_percentiles,
    expand_summary_dependencies,
    find_cycle,
    forecast_throughput_delivery,
    forecast_velocity_delivery,
    monte_carlo,
    next_working_day,
    nth_working_day,
    previous_working_day,
    schedule,
    velocity_band_dates,
    working_day_count,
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
    Quantity,
    UnknownTaskError,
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
    # These raise only InvalidScheduleInput (or another SchedulerError) for refused
    # input; their malformed-input cases are pinned in the targeted tests below.
    "next_working_day": "calendar helper; refuses bad input or a degenerate calendar",
    "previous_working_day": "calendar helper; refuses bad input or a degenerate calendar",
    "nth_working_day": "calendar helper; refuses bad input or a degenerate calendar",
    "working_day_count": "calendar helper; refuses a non-date or a malformed calendar",
    "roll_up_summary": "leaf-row helper; refuses non-Task rows and malformed fields",
    "duration_percentiles": "forecast helper over plain numbers; refuses bad input",
    "velocity_band_dates": "forecast helper over plain numbers; refuses bad input",
    "forecast_velocity_delivery": (
        "forecast helper over plain numbers; runs monte_carlo, so it raises only a "
        "SchedulerError for refused input"
    ),
    "forecast_throughput_delivery": "forecast helper over plain numbers; refuses bad input",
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
    """#2182: a link to a task added in place, absent from ``result``, is UnknownTaskError."""
    p = _base_project()
    res = schedule(p)
    p.tasks.append(Task(id="C", name="C", duration=timedelta(days=1)))
    p.dependencies.append(Dependency(predecessor_id="C", successor_id="B"))
    with pytest.raises(UnknownTaskError) as exc:
        derive_value(p, "B", Quantity.EARLY_START, result=res)
    assert str(exc.value) == (
        "Dependency of task 'B' references task 'C', which is not in the supplied result."
    )


def _milestone_chain_project() -> Project:
    """``A`` and ``B``, plus a milestone ``m`` linked to a successor ``join`` (#5518)."""
    base = _base_project()
    base.tasks += [
        Task(id="m", name="m", duration=timedelta(0)),
        Task(id="join", name="join", duration=timedelta(days=1)),
    ]
    base.dependencies.append(Dependency(predecessor_id="m", successor_id="join"))
    return base


def _scheduled_before(project: Project, *added: str) -> Any:
    """``schedule()``'s own result for ``project``, which then gained ``added`` in place.

    derive_value compares the task ids of any other result (#5025), so this is the
    only way left for a row the replay reads to be missing.
    """
    tasks, links = project.tasks, project.dependencies
    project.tasks = [t for t in tasks if t.id not in added]
    project.dependencies = [
        d for d in links if d.predecessor_id not in added and d.successor_id not in added
    ]
    res = schedule(project)
    project.tasks, project.dependencies = tasks, links
    return res


@pytest.mark.parametrize(
    ("added", "message"),
    [
        (
            ("m", "join"),
            "Dependency of task 'm' references task 'join', which is not in the supplied result.",
        ),
        (("m",), "Task 'm' is not in the supplied result."),
    ],
)
def test_derive_value_milestone_replay_row_missing_from_result(
    added: tuple[str, ...], message: str
) -> None:
    """#5518: the replay reads rows far from the queried task; a missing one is named."""
    p = _milestone_chain_project()
    with pytest.raises(UnknownTaskError) as exc:
        derive_value(p, "A", "early_start", result=_scheduled_before(p, *added))
    assert str(exc.value) == message


def test_derive_value_after_an_in_place_edit_needs_only_the_rows_it_reads() -> None:
    """An unlinked milestone added in place is never read, so its row may be absent."""
    p = _milestone_chain_project()
    p.dependencies = [d for d in p.dependencies if d.predecessor_id != "m"]
    res = _scheduled_before(p, "m")
    assert derive_value(p, "A", "early_start", result=res).value == "2026-01-01"


def _unscheduled(project: Project, task_id: str) -> Any:
    """``schedule(project)`` with ``task_id``'s row replaced by its never-scheduled task."""
    res = schedule(project)
    blank = {t.id: t for t in project.tasks}[task_id]
    return dataclasses.replace(res, tasks=[blank if t.id == task_id else t for t in res.tasks])


_QUANTITIES = [
    "early_start",
    "early_finish",
    "late_start",
    "late_finish",
    "total_float",
    "free_float",
    "scheduled_start",
]


@pytest.mark.parametrize("quantity", _QUANTITIES)
@pytest.mark.parametrize("unscheduled", ["A", "B", "m", "join"])
def test_derive_value_unscheduled_result_row_never_asserts(quantity: str, unscheduled: str) -> None:
    """#5518: a row with no dates answers or raises a SchedulerError, never an assert."""
    p = _milestone_chain_project()
    blank = _unscheduled(p, unscheduled)
    for task_id in ("A", "B", "m", "join"):
        with contextlib.suppress(InvalidScheduleInput):
            derive_value(p, task_id, quantity, result=blank)


def test_derive_value_unscheduled_milestone_successor_is_named() -> None:
    p = _milestone_chain_project()
    with pytest.raises(InvalidScheduleInput, match="'join' has no early_start"):
        derive_value(p, "A", "early_start", result=_unscheduled(p, "join"))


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


# --- Public-export hardening sweep (#5466, #5467, #5468, #5469, #5470) --------
#
# The 2026-12-21 audit found the forecast helpers, the calendar helpers, CostModel,
# the summary helpers and the error formatters still leaking bare exceptions, an
# unbounded message, or a non-finite "computable" cost. Each row below is one call
# from those reports.

import inspect  # noqa: E402
import json  # noqa: E402
from datetime import datetime  # noqa: E402

import trueppm_scheduler  # noqa: E402
from trueppm_scheduler import (  # noqa: E402
    CostAssignment,
    CostModel,
    GraphExport,
    collect_leaves,
    roll_up_summary,
)

_TODAY = date(2026, 1, 5)
_INF, _NAN = float("inf"), float("nan")


def _one_task_project(**task_kw: Any) -> Project:
    return Project(
        id="p",
        name="p",
        start_date=_TODAY,
        calendar=Calendar(),
        tasks=[Task(id="a", name="a", duration=timedelta(days=2), **task_kw)],
    )


_FORECAST_ROWS: dict[str, Any] = {
    "throughput history [inf]": lambda: forecast_throughput_delivery([_INF], 5, today=_TODAY),
    "throughput history [nan, 2]": lambda: forecast_throughput_delivery([_NAN, 2], 5, today=_TODAY),
    "throughput history [2, nan]": lambda: forecast_throughput_delivery([2, _NAN], 5, today=_TODAY),
    "throughput history [-1]": lambda: forecast_throughput_delivery([-1], 5, today=_TODAY),
    "throughput history not a list": lambda: forecast_throughput_delivery(
        "12",
        5,
        today=_TODAY,  # type: ignore[arg-type]
    ),
    "throughput today=datetime": lambda: forecast_throughput_delivery(
        [1], 5, today=datetime(2026, 1, 5, 13)
    ),
    "throughput runs=0": lambda: forecast_throughput_delivery([1], 5, today=_TODAY, runs=0),
    "throughput runs=10**15": lambda: forecast_throughput_delivery(
        [1], 5, today=_TODAY, runs=10**15
    ),
    "throughput runs=True": lambda: forecast_throughput_delivery([1], 5, today=_TODAY, runs=True),
    "throughput seed=-1": lambda: forecast_throughput_delivery([1], 5, today=_TODAY, seed=-1),
    "throughput remaining=nan": lambda: forecast_throughput_delivery([1], _NAN, today=_TODAY),
    "throughput today=date.max": lambda: forecast_throughput_delivery([1], 5, today=date.max),
    "velocity sprint_length_days=36500": lambda: forecast_velocity_delivery(
        5, [5], sprint_length_days=36500, today=_TODAY
    ),
    "velocity remaining='5'": lambda: forecast_velocity_delivery(
        "5",
        [5],
        sprint_length_days=14,
        today=_TODAY,  # type: ignore[arg-type]
    ),
    "velocity remaining=10**400": lambda: forecast_velocity_delivery(
        10**400, [5], sprint_length_days=14, today=_TODAY
    ),
    "velocity samples [inf]": lambda: forecast_velocity_delivery(
        5, [_INF], sprint_length_days=14, today=_TODAY
    ),
    "velocity sprint_length_days=1.5": lambda: forecast_velocity_delivery(
        5,
        [5],
        sprint_length_days=1.5,
        today=_TODAY,  # type: ignore[arg-type]
    ),
    "velocity today=datetime": lambda: forecast_velocity_delivery(
        5, [5], sprint_length_days=14, today=datetime(2026, 1, 5)
    ),
    "velocity runs=10**15": lambda: forecast_velocity_delivery(
        5, [5], sprint_length_days=14, today=_TODAY, runs=10**15
    ),
    "duration_percentiles([nan, 1])": lambda: duration_percentiles([_NAN, 1]),
    "duration_percentiles(None)": lambda: duration_percentiles(None),  # type: ignore[arg-type]
    "band remaining=10**9 is clamped, not raised": None,
    "band velocity_low=-1": lambda: velocity_band_dates(
        cpm_finish=_TODAY, remaining=10, sprint_days=14, velocity_low=-1, avg=5
    ),
    "band velocity_low above avg": lambda: velocity_band_dates(
        cpm_finish=_TODAY, remaining=10, sprint_days=14, velocity_low=9, avg=5
    ),
    "band sprint_days=0": lambda: velocity_band_dates(
        cpm_finish=_TODAY, remaining=10, sprint_days=0, velocity_low=1, avg=5
    ),
    "band cpm_finish=datetime": lambda: velocity_band_dates(
        cpm_finish=datetime(2026, 1, 5), remaining=10, sprint_days=14, velocity_low=1, avg=5
    ),
}


@pytest.mark.parametrize("label", [k for k, v in _FORECAST_ROWS.items() if v is not None])
def test_forecast_helpers_refuse_bad_input_with_scheduler_error(label: str) -> None:
    """Every audited row of #5466 raises SchedulerError, never a bare exception or a result."""
    with pytest.raises(SchedulerError):
        _FORECAST_ROWS[label]()


def test_a_saturated_velocity_horizon_clamps_to_the_last_date() -> None:
    """A backlog whose horizon passes date.max is clamped, as the docstring says (#5466)."""
    got = forecast_velocity_delivery(
        1e12, [1.0, 2.0], sprint_length_days=366, today=date(2026, 1, 5)
    )
    assert got is not None
    assert got.horizon_saturated
    assert got.p95_date <= date.max


def test_velocity_band_clamps_a_huge_penalty_to_the_last_date() -> None:
    p50, p80, p95, usable = velocity_band_dates(
        cpm_finish=_TODAY, remaining=10**9, sprint_days=14, velocity_low=1, avg=5
    )
    assert usable
    assert p50 <= p80 <= p95 <= date.max  # type: ignore[operator]
    assert p95 == date.max


# --- #5467: a finite cost product that overflows ------------------------------


@pytest.mark.parametrize(
    ("rate", "units"), [(1e308, 1.0), (1e200, 1e200), (float(10**400 > 0), 10**400)]
)
def test_cost_model_with_an_overflowing_product_is_refused_not_nan(
    rate: float, units: float
) -> None:
    model = CostModel(
        assignments=[CostAssignment(task_id="a", resource_id="r", rate=rate, units=units)]
    )
    with pytest.raises(SchedulerError):
        monte_carlo(_one_task_project(), runs=5, seed=1, cost=model)


@pytest.mark.parametrize(
    ("field", "values"),
    [("hours_per_day", (1e308, 10**400)), ("actual_to_date", (math.inf, math.nan, 10**400, -1))],
)
def test_cost_model_scalar_beyond_the_bound_is_refused(
    field: str, values: tuple[float, ...]
) -> None:
    for bad in values:
        model = CostModel(
            assignments=[CostAssignment(task_id="a", resource_id="r", rate=1.0)], **{field: bad}
        )
        with pytest.raises(SchedulerError):
            monte_carlo(_one_task_project(), runs=5, seed=1, cost=model)


def test_cost_actual_to_date_above_the_operand_bound_is_priced() -> None:
    """A large IDR or VND project's spend passes 1e12 and is only ever added."""
    model = CostModel(
        assignments=[CostAssignment(task_id="a", resource_id="r", rate=1.0)],
        actual_to_date=5e15,
    )
    cost = monte_carlo(_one_task_project(), runs=5, seed=1, cost=model).cost
    assert cost is not None and cost.p50 is not None and cost.p50 > 5e15


def test_cost_percentiles_are_strict_json_at_the_largest_accepted_values() -> None:
    model = CostModel(
        assignments=[CostAssignment(task_id="a", resource_id="r", rate=1e12, units=1e12)],
        hours_per_day=1e12,
        actual_to_date=1e12,
    )
    cost = monte_carlo(_one_task_project(), runs=20, seed=1, cost=model).cost
    assert cost is not None
    if cost.computable:
        assert all(math.isfinite(p) for p in (cost.p50, cost.p80, cost.p95))  # type: ignore[arg-type]
    json.dumps(cost.to_dict(), allow_nan=False)


# --- #5468: messages are bounded and carry no raw control character -----------

_BIG = "k\x1b[31m\n" + "x" * 1_000_000
_DAY = "2026-01-05"
_NODE = {
    "name": "n",
    "early_start": _DAY,
    "early_finish": _DAY,
    "late_start": _DAY,
    "late_finish": _DAY,
    "total_float_days": 0,
    "is_critical": False,
    "milestone_at_day_end": False,
}


def _doc(**extra: Any) -> dict[str, Any]:
    return {
        "id": "p",
        "name": "p",
        "start_date": _DAY,
        "dependencies": [],
        "tasks": [{"id": "a", "name": "a", "duration": 86400, **extra}],
    }


def _export(
    nodes: list[dict[str, Any]], edges: list[dict[str, Any]] | None = None
) -> dict[str, Any]:
    return {
        "format_version": 1,
        "project_id": "p",
        "project_start": _DAY,
        "project_finish": _DAY,
        "nodes": nodes,
        "edges": edges or [],
    }


def _cost_model(**kw: Any) -> CostModel:
    return CostModel(
        assignments=[CostAssignment(**{"task_id": "a", "resource_id": "r", "rate": 1.0, **kw})]
    )


_BOUNDED_CASES: dict[str, Any] = {
    "from_json unknown 1 MB task key": lambda: Project.from_json(json.dumps(_doc(**{_BIG: 1}))),
    "from_dict unknown task key": lambda: Project.from_dict(_doc(**{_BIG: 1})),
    "Task.from_dict unknown key": lambda: Task.from_dict(
        {"id": "a", "name": "a", "duration": 1, _BIG: 1}
    ),
    "GraphExport 100,000 extra keys": lambda: GraphExport.from_dict(
        {**_export([]), **{f"extra-{i}": 1 for i in range(100_000)}}
    ),
    "GraphExport duplicated node ids": lambda: GraphExport.from_dict(
        _export([dict(_NODE, id=f"node-{i // 2:05d}") for i in range(20_000)])
    ),
    "GraphExport unknown edge ids": lambda: GraphExport.from_dict(
        _export(
            [dict(_NODE, id="n")],
            [
                {
                    "predecessor_id": f"u{i}",
                    "successor_id": "n",
                    "dep_type": "FS",
                    "lag_days": 0,
                    "is_driving": False,
                }
                for i in range(20_000)
            ],
        )
    ),
    "CostModel unknown 1 MB task id": lambda: monte_carlo(
        _one_task_project(), runs=5, seed=1, cost=_cost_model(task_id=_BIG)
    ),
    "CostModel bad rate, 1 MB resource id": lambda: monte_carlo(
        _one_task_project(), runs=5, seed=1, cost=_cost_model(resource_id=_BIG, rate=-1.0)
    ),
    "CostModel non-assignment": lambda: monte_carlo(
        _one_task_project(),
        runs=5,
        seed=1,
        cost=CostModel(assignments=[_BIG]),  # type: ignore[list-item]
    ),
}


@pytest.mark.parametrize("label", list(_BOUNDED_CASES))
def test_error_messages_are_bounded_and_have_no_raw_control_character(label: str) -> None:
    with pytest.raises(SchedulerError) as caught:
        _BOUNDED_CASES[label]()
    text = str(caught.value)
    assert len(text) < 2000, f"{label}: {len(text):,} characters"
    assert not any(ord(c) < 0x20 or ord(c) == 0x7F for c in text), f"{label}: raw control character"


def test_to_graph_with_another_projects_result_is_bounded() -> None:
    from trueppm_scheduler import schedule, to_graph

    mine = Project(
        id="p",
        name="p",
        start_date=_TODAY,
        calendar=Calendar(),
        tasks=[Task(id=f"m{i}", name="m", duration=timedelta(days=1)) for i in range(3000)],
    )
    other = Project(
        id="p",
        name="p",
        start_date=_TODAY,
        calendar=Calendar(),
        tasks=[Task(id=f"o{i}", name="o", duration=timedelta(days=1)) for i in range(3000)],
    )
    with pytest.raises(SchedulerError) as caught:
        to_graph(schedule(other), mine)
    assert len(str(caught.value)) < 2000


# --- #5469: four inputs that escaped the untrusted-document path --------------


def test_a_deeply_nested_value_is_a_scheduler_error_not_recursion_error() -> None:
    deep: list[Any] = []
    for _ in range(100_000):
        deep = [deep]
    for key in ("name", "id", "velocity_samples", "start_date"):
        with pytest.raises(SchedulerError):
            Project.from_dict({**_doc(), key: deep})
    with pytest.raises(SchedulerError):
        Project.from_dict({**_doc(), "calendar": {"working_days": deep}})


def test_a_five_thousand_digit_integer_is_a_scheduler_error() -> None:
    huge = 10**5000
    with pytest.raises(SchedulerError):
        schedule(_one_task_project(percent_complete=huge))
    with pytest.raises(SchedulerError):
        Project.from_dict({**_doc(), "name": huge})
    with pytest.raises(SchedulerError):
        monte_carlo(_one_task_project(), runs=huge)  # type: ignore[arg-type]
    with pytest.raises(SchedulerError):
        perturb_task_duration(_one_task_project(), "a", huge)


def test_a_lone_surrogate_task_id_is_refused_by_both_entry_points() -> None:
    doc = json.dumps(
        {
            **_doc(),
            "tasks": [
                {
                    "id": "\ud800",
                    "name": "a",
                    "duration": 172800,
                    "optimistic_duration": 86400,
                    "most_likely_duration": 172800,
                    "pessimistic_duration": 259200,
                }
            ],
        }
    )
    project = Project.from_json(doc)
    with pytest.raises(SchedulerError):
        schedule(project)
    with pytest.raises(SchedulerError):
        monte_carlo(project, runs=10, seed=1)


@pytest.mark.parametrize("digits", [400, 5000])
def test_graph_export_lag_days_written_as_a_huge_integer_is_refused(digits: int) -> None:
    node = dict(_NODE, id="n")
    text = json.dumps(
        _export(
            [node, dict(node, id="m")],
            [
                {
                    "predecessor_id": "n",
                    "successor_id": "m",
                    "dep_type": "FS",
                    "lag_days": 0,
                    "is_driving": False,
                }
            ],
        )
    ).replace('"lag_days": 0', '"lag_days": 1' + "0" * digits)
    with pytest.raises(SchedulerError):
        GraphExport.from_json(text)


# --- #5470: wrong types on public exports -------------------------------------

_CAL = Calendar()
_WRONG_TYPE_ROWS: dict[str, Any] = {
    "monte_carlo(deadline=10**400)": lambda: monte_carlo(
        _one_task_project(), runs=2, deadline=10**400
    ),
    "CostModel(hours_per_day=10**400)": lambda: monte_carlo(
        _one_task_project(), runs=2, cost=CostModel(hours_per_day=10**400)
    ),
    "CostModel(actual_to_date=10**400)": lambda: monte_carlo(
        _one_task_project(), runs=2, cost=CostModel(actual_to_date=10**400)
    ),
    "CostModel(assignments=None)": lambda: CostModel(assignments=None),  # type: ignore[arg-type]
    "CostModel(assignments='x')": lambda: CostModel(assignments="x"),  # type: ignore[arg-type]
    "CostModel list task_id": lambda: _cost_model(task_id=["a"]).validate(_one_task_project()),
    "CostModel list resource_id": lambda: _cost_model(resource_id=["r"]).validate(
        _one_task_project()
    ),
    "CostModel.validate(None)": lambda: CostModel().validate(None),  # type: ignore[arg-type]
    "perturb tasks='x'": lambda: perturb_task_duration(
        Project(id="p", name="p", start_date=_TODAY, calendar=_CAL, tasks="x"),  # type: ignore[arg-type]
        "a",
        1,
    ),
    "perturb string duration": lambda: perturb_task_duration(
        Project(
            id="p",
            name="p",
            start_date=_TODAY,
            calendar=_CAL,
            tasks=[Task(id="a", name="a", duration="x")],
        ),  # type: ignore[arg-type]
        "a",
        1,
    ),
    "perturb partial three-point": lambda: perturb_task_duration(
        Project(
            id="p",
            name="p",
            start_date=_TODAY,
            calendar=_CAL,
            tasks=[Task(id="a", name="a", duration=timedelta(days=2), optimistic_duration="x")],
        ),  # type: ignore[arg-type]
        "a",
        1,
    ),
    "expand tasks=None": lambda: expand_summary_dependencies(None, [], {}),  # type: ignore[arg-type]
    "expand non-dependency": lambda: expand_summary_dependencies([], ["x"], {}),  # type: ignore[list-item]
    "expand unhashable id": lambda: expand_summary_dependencies(
        [Task(id=["a"], name="a", duration=timedelta(days=1))],
        [],
        {},  # type: ignore[arg-type]
    ),
    "expand lag=None": lambda: expand_summary_dependencies(
        [Task(id="a", name="a", duration=timedelta(days=1))],
        [Dependency(predecessor_id="a", successor_id="b", lag=None)],  # type: ignore[arg-type]
        {},
    ),
    "collect_leaves None map": lambda: collect_leaves("a", None),  # type: ignore[arg-type]
    "collect_leaves str child value": lambda: collect_leaves("a", {"a": "xyz"}),  # type: ignore[dict-item]
    "collect_leaves non-list child value": lambda: collect_leaves("a", {"a": 5}),  # type: ignore[dict-item]
    "collect_leaves non-str task_id": lambda: collect_leaves(None, {}),  # type: ignore[arg-type]
    "roll_up_summary None": lambda: roll_up_summary("s", None),  # type: ignore[arg-type]
    "roll_up_summary non-task": lambda: roll_up_summary("s", ["x"]),  # type: ignore[list-item]
    "roll_up_summary mixed dates": lambda: roll_up_summary(
        "s",
        [
            Task(
                id="a",
                name="a",
                duration=timedelta(days=1),
                early_start=_TODAY,
                early_finish=_TODAY,
            ),
            Task(
                id="b",
                name="b",
                duration=timedelta(days=1),
                early_start=datetime(2026, 1, 5),
                early_finish=_TODAY,
            ),  # type: ignore[arg-type]
        ],
    ),
    "next_working_day str": lambda: next_working_day("2026-01-05", _CAL),  # type: ignore[arg-type]
    "next_working_day datetime": lambda: next_working_day(datetime(2026, 1, 5), _CAL),
    "next_working_day calendar=None": lambda: next_working_day(_TODAY, None),  # type: ignore[arg-type]
    "nth_working_day 1.5": lambda: nth_working_day(_TODAY, 1.5, _CAL),  # type: ignore[arg-type]
    "nth_working_day None": lambda: nth_working_day(_TODAY, None, _CAL),  # type: ignore[arg-type]
    "nth_working_day 10**400": lambda: nth_working_day(_TODAY, 10**400, _CAL),
    "working_day_count calendar=None": lambda: working_day_count(_TODAY, date(2026, 1, 9), None),  # type: ignore[arg-type]
    "working_day_count datetime": lambda: working_day_count(datetime(2026, 1, 5), _TODAY, _CAL),
}


@pytest.mark.parametrize("label", list(_WRONG_TYPE_ROWS))
def test_wrong_typed_public_export_raises_scheduler_error(label: str) -> None:
    with pytest.raises(SchedulerError):
        _WRONG_TYPE_ROWS[label]()


def test_collect_leaves_accepts_a_tuple_of_children() -> None:
    assert collect_leaves("a", {"a": ("b", "c")}) == ["b", "c"]


def test_cycle_check_to_dict_returns_a_copy() -> None:
    check = find_cycle([("a", "b"), ("b", "a")])
    assert check.cycle is not None
    snapshot = list(check.cycle)
    check.to_dict()["cycle"].append("zzz")
    assert check.cycle == snapshot


# Every function in ``__all__`` is called with junk arguments of its own arity: nothing
# may escape as anything but a SchedulerError, and a new export joins the sweep without
# anyone remembering to add it. ``schedule`` and the others with a dedicated contract
# above or in the single-field sweep stay in; what is exempt carries its reason.
_JUNK_SWEEP_EXEMPT: dict[str, str] = {
    "to_graph": "needs a ScheduleResult/Project pair; covered by test_graph_export",
    "derive_value": "covered by the derive hardening suite and the contract fuzz",
}


def _junk_arities() -> list[tuple[str, int, tuple[str, ...]]]:
    out = []
    for name in trueppm_scheduler.__all__:
        fn = getattr(trueppm_scheduler, name)
        if not inspect.isfunction(fn) or name in _JUNK_SWEEP_EXEMPT:
            continue
        params = [p for p in inspect.signature(fn).parameters.values() if p.default is p.empty]
        positional = [p for p in params if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]
        keyword = tuple(p.name for p in params if p.kind is p.KEYWORD_ONLY)
        out.append((name, len(positional), keyword))
    return out


@pytest.mark.parametrize(("name", "arity", "keywords"), _junk_arities())
@pytest.mark.parametrize(
    "junk",
    [None, "x", 1.5, [], 10**400, 10**5000, -(10**5000), object()],
    ids=["none", "str", "float", "list", "huge-int", "unprintable-int", "negative", "object"],
)
def test_every_exported_function_refuses_junk_with_scheduler_error(
    name: str, arity: int, keywords: tuple[str, ...], junk: Any
) -> None:
    fn = getattr(trueppm_scheduler, name)
    with contextlib.suppress(SchedulerError):
        fn(*([junk] * arity), **dict.fromkeys(keywords, junk))


# The sweep above passes the same junk to every argument, so the first check to refuse
# hides all the later ones. Here one argument at a time is junk and the rest are valid.
_SWEEP_DAY = date(2026, 1, 5)
_SWEEP_PROJECT = Project(
    id="p",
    name="p",
    start_date=_SWEEP_DAY,
    tasks=[Task(id="a", name="a", duration=timedelta(days=1))],
)
_SWEEP_CAL = Calendar()
_VALID_ARGS: dict[str, dict[str, Any]] = {
    "collect_leaves": {"task_id": "a", "children_map": {"a": ["b"]}},
    "duration_percentiles": {"values": [1]},
    "expand_summary_dependencies": {
        "tasks": _SWEEP_PROJECT.tasks,
        "deps": [],
        "children_map": {},
    },
    "find_cycle": {"edges": [("a", "b")], "children_map": {}},
    "forecast_throughput_delivery": {
        "weekly_throughput": [1],
        "remaining_count": 2,
        "today": _SWEEP_DAY,
        "runs": 5,
        "seed": 1,
    },
    "forecast_velocity_delivery": {
        "remaining_points": 2,
        "velocity_samples": [1],
        "sprint_length_days": 14,
        "today": _SWEEP_DAY,
        "runs": 5,
        "seed": 1,
    },
    "monte_carlo": {
        "project": _SWEEP_PROJECT,
        "runs": 3,
        "seed": 1,
        "max_runs": None,
        "max_tasks": None,
        "sensitivity_cap": 5,
        "max_lag_delta_cells": 10**6,
        "max_index_cells": 10**6,
        "deadline": None,
        "return_samples": False,
        "targets": None,
        "cost": None,
    },
    "next_working_day": {"day": _SWEEP_DAY, "calendar": _SWEEP_CAL, "inclusive": True},
    "previous_working_day": {"day": _SWEEP_DAY, "calendar": _SWEEP_CAL, "inclusive": True},
    "nth_working_day": {"start": _SWEEP_DAY, "n": 2, "calendar": _SWEEP_CAL},
    "working_day_count": {"start": _SWEEP_DAY, "finish": _SWEEP_DAY, "calendar": _SWEEP_CAL},
    "perturb_task_duration": {"project": _SWEEP_PROJECT, "task_id": "a", "delta_days": 1},
    "roll_up_summary": {"task_id": "s", "leaves": _SWEEP_PROJECT.tasks, "name": "s"},
    "schedule": {"project": _SWEEP_PROJECT},
    "velocity_band_dates": {
        "cpm_finish": _SWEEP_DAY,
        "remaining": 3,
        "sprint_days": 14,
        "velocity_low": 1,
        "avg": 2,
    },
}


@pytest.mark.parametrize(
    "name", [name for name, _, _ in _junk_arities()], ids=[n for n, _, _ in _junk_arities()]
)
def test_one_junk_argument_among_valid_ones_raises_only_scheduler_error(name: str) -> None:
    """A new export has to add its row to ``_VALID_ARGS``; so does a new parameter."""
    fn = getattr(trueppm_scheduler, name)
    valid = _VALID_ARGS[name]
    assert set(valid) == set(inspect.signature(fn).parameters)
    fn(**valid)
    junk: tuple[Any, ...] = (
        None,
        "x",
        1.5,
        math.nan,
        -1,
        0,
        10**400,
        10**5000,
        -(10**5000),
        [],
        {},
        [None],
        ["x"],
        [10**5000],
        [(10**5000, 10**5000)],
        {"a": 10**5000},
        {"a": [10**5000]},
        _nested(),
        object(),
    )
    for parameter in valid:
        for value in junk:
            with contextlib.suppress(SchedulerError):
                fn(**{**valid, parameter: value})


def _nested(depth: int = 100_000) -> list[Any]:
    value: list[Any] = []
    for _ in range(depth):
        value = [value]
    return value


@pytest.mark.parametrize("field", ["dep_type", "delivery_mode", "quantity", "targets"])
@pytest.mark.parametrize("huge", [_nested(), 10**5000], ids=["deep-list", "huge-int"])
def test_nested_or_huge_values_are_refused(field: str, huge: Any) -> None:
    """#5469: neither the enum lookup nor the message may raise a bare exception."""
    p = _base_project()
    doc = p.to_dict()
    calls = {
        "dep_type": lambda: Project.from_dict(
            {**doc, "dependencies": [{"predecessor_id": "A", "successor_id": "B", field: huge}]}
        ),
        "delivery_mode": lambda: Project.from_dict(
            {**doc, "tasks": [{**doc["tasks"][0], field: huge}]}
        ),
        "quantity": lambda: derive_value(p, "A", huge),
        "targets": lambda: monte_carlo(p, runs=3, targets=[huge]),
    }
    with pytest.raises(InvalidScheduleInput):
        calls[field]()


@pytest.mark.parametrize(
    "bad", [{"working_days": "x"}, {"exceptions": None}, {"hours_per_day": "x"}]
)
@pytest.mark.parametrize(
    "call",
    [
        lambda c: next_working_day(date(2026, 1, 5), c),
        lambda c: previous_working_day(date(2026, 1, 5), c),
        lambda c: nth_working_day(date(2026, 1, 5), 3, c),
        lambda c: working_day_count(date(2026, 1, 5), date(2026, 1, 9), c),
        lambda c: schedule(
            Project(id="p", name="p", start_date=date(2026, 1, 5), tasks=[], calendar=c)
        ),
    ],
    ids=["next", "previous", "nth", "count", "schedule"],
)
def test_malformed_calendar_fields_are_refused(
    call: Callable[[Calendar], object], bad: dict[str, Any]
) -> None:
    with pytest.raises(InvalidScheduleInput):
        call(Calendar(**bad))


@pytest.mark.parametrize(
    ("remaining", "low"), [(1, 1e-320), (1e12, 5e-324), (1, 5e-324), (1e12, 1e-300)]
)
@pytest.mark.parametrize("avg", [5.0, None])
def test_velocity_band_denormal_low_is_clamped(
    remaining: float, low: float, avg: float | None
) -> None:
    finish = date(2026, 1, 5)
    mean = low if avg is None else avg
    _, p80, p95, usable = velocity_band_dates(
        cpm_finish=finish,
        remaining=remaining,  # type: ignore[arg-type]
        sprint_days=14,
        velocity_low=low,  # type: ignore[arg-type]
        avg=mean,
    )
    assert usable and p80 is not None and p95 is not None
    assert finish <= p80 <= p95
    assert p95 == (date.max if avg else finish)  # no slow tail when low == avg


@pytest.mark.parametrize(
    ("history", "remaining"), [([1e-320], 1), ([1e-300], 1e12), ([0, 5e-324, 0, 0], 1)]
)
def test_throughput_denormal_history_saturates(history: list[float], remaining: float) -> None:
    out = forecast_throughput_delivery(
        history,  # type: ignore[arg-type]
        remaining,
        today=date(2026, 1, 5),
        runs=20,
    )
    assert out is not None and out.horizon_saturated


@pytest.mark.parametrize("sample", [1e-320, 5e-324])
def test_velocity_forecast_denormal_history_is_contained(sample: float) -> None:
    with contextlib.suppress(SchedulerError):
        forecast_velocity_delivery(
            1e12, [sample], sprint_length_days=14, today=date(2026, 1, 5), runs=20
        )


@pytest.mark.parametrize("number", [np.int64, np.float32, Decimal, Fraction])
def test_forecast_helpers_accept_other_real_numbers(number: Callable[[int], Any]) -> None:
    today = date(2026, 1, 5)
    assert duration_percentiles([number(3)]) == duration_percentiles([3])
    assert forecast_throughput_delivery(
        [number(3)], number(9), today=today, runs=np.int64(20), seed=np.int64(1)
    ) == forecast_throughput_delivery([3], 9, today=today, runs=20, seed=1)
    assert forecast_velocity_delivery(
        number(9), [number(3)], sprint_length_days=np.int64(14), today=today, runs=20
    ) == forecast_velocity_delivery(9, [3], sprint_length_days=14, today=today, runs=20)
    assert velocity_band_dates(
        cpm_finish=today,
        remaining=number(9),
        sprint_days=np.int64(14),
        velocity_low=number(2),
        avg=number(3),
    ) == velocity_band_dates(cpm_finish=today, remaining=9, sprint_days=14, velocity_low=2, avg=3)
    assert nth_working_day(today, np.int64(3), Calendar()) == date(2026, 1, 7)


@pytest.mark.parametrize("bad", [Decimal("NaN"), Decimal("sNaN"), Decimal("Infinity"), np.nan])
def test_forecast_helpers_refuse_non_finite_numbers(bad: Any) -> None:
    with pytest.raises(InvalidScheduleInput):
        duration_percentiles([bad])


def test_forecast_helpers_accept_one_dimensional_numpy_histories() -> None:
    today = date(2026, 1, 5)
    history = np.array([3, 4])
    assert duration_percentiles(history) == duration_percentiles([3, 4])  # type: ignore[arg-type]
    assert forecast_throughput_delivery(
        history, 9, today=today, runs=20
    ) == forecast_throughput_delivery([3, 4], 9, today=today, runs=20)
    assert forecast_velocity_delivery(
        9,
        history.astype(float),  # type: ignore[arg-type]
        sprint_length_days=14,
        today=today,
        runs=20,
    ) == forecast_velocity_delivery(9, [3, 4], sprint_length_days=14, today=today, runs=20)


@pytest.mark.parametrize(
    "bad",
    [
        np.array([[1, 2]]),
        np.array(1),
        np.array(["1"]),
        np.array([1], dtype="timedelta64[ns]"),
        np.zeros(100_001),
    ],
    ids=["2d", "0d", "strings", "timedelta", "too-long"],
)
def test_forecast_helpers_refuse_other_arrays(bad: Any) -> None:
    with pytest.raises(InvalidScheduleInput):
        duration_percentiles(bad)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("duration", 0),
        ("is_critical", "false"),
        ("milestone_at_day_end", "false"),
        ("zero_remaining", "false"),
        ("summary_at_day_end", "false"),
        ("percent_complete", "50"),
    ],
)
def test_roll_up_summary_refuses_a_malformed_leaf_field(field: str, value: object) -> None:
    """A wrong-typed field the rule reads is refused, not read by truthiness (#5470)."""
    leaf = Task(id="a", name="a", duration=timedelta(0), early_start=_TODAY, early_finish=_TODAY)
    setattr(leaf, field, value)
    with pytest.raises(InvalidScheduleInput, match=field):
        roll_up_summary("s", [leaf])
