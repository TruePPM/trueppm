"""Property-based contract fuzzing of the public API (#1456).

The published exception contract is: every public entry point either **returns**
or raises a :class:`SchedulerError` subclass (``InvalidScheduleInput`` /
``CyclicDependencyError`` / ``SimulationCapExceeded``). Anything else escaping —
a bare ``ValueError``/``TypeError``, an ``OverflowError``, a numpy error, a
``RecursionError``, or a hang — is a contract violation.

``test_redteam_hardening.py`` and ``test_robustness.py`` pin the *known* findings
as deterministic regressions. This module is the *continuous* net: it generates a
broad space of structurally-valid-but-degenerate and adversarial inputs and
asserts the contract holds for each public callable. It makes the one-off
2026-06-30 red-team sweep a permanent, growing gate (see conftest.py for the
``gate`` vs ``deep`` profiles).

The two findings this gate was built to catch — #1452 (``percent_complete``
unvalidated) and #1453 (``monte_carlo`` seed unvalidated) — are now fixed, so their
adversarial vectors are folded directly into the broad strategies below:
``percent_complete`` draws non-finite floats and ``monte_carlo`` draws bad seeds,
both of which must now yield a clean ``InvalidScheduleInput``.

One property here is not about exceptions at all:
:func:`test_monte_carlo_never_precedes_cpm` binds ``monte_carlo()``'s output to
``schedule()``'s. Nothing asserted any relationship between the two passes, which
is how #2833 — a Monte Carlo floor the deterministic pass had and the simulation
did not — survived ~99% line coverage. It runs against its own
:func:`_plausible_projects` strategy rather than the adversarial one, because an
input the engine *rejects* proves nothing about the two passes agreeing.

A generated space is only a net for what it actually generates, and this one was
not: #3765 was the same invariant failing through ``Task.duration``, and
:func:`_plausible_tasks` drew no three-point estimate, so every example took the
deterministic path where the two passes agree by construction. The property could
not fail at any budget for the class it was written to guard. The triple is now
drawn — bracketing the duration and, deliberately, sitting below it.
"""

from __future__ import annotations

import dataclasses
import json
import math
import signal
from collections.abc import Callable
from contextlib import contextmanager
from datetime import date, timedelta
from fractions import Fraction
from itertools import pairwise
from pathlib import Path
from typing import Any

import pytest
from hypothesis import example, given, settings
from hypothesis import strategies as st

from tests.hypothesis_budget import fixed_sample
from trueppm_scheduler import (
    MC_TARGET_CAP,
    Calendar,
    DateRange,
    DeliveryMode,
    Dependency,
    DependencyType,
    Percentile,
    Project,
    Quantity,
    SchedulerError,
    ScheduleResult,
    Task,
    derive_value,
    expand_summary_dependencies,
    find_cycle,
    monte_carlo,
    schedule,
)
from trueppm_scheduler.derive import _ROW_INPUTS

pytestmark = pytest.mark.fuzz

# Hard ceiling for any single public call. The engine's MAX_* caps bound real
# work well under this; the watchdog exists so a *regression* into an unbounded
# spin surfaces as a contract violation ("never hangs") rather than a CI timeout.
HANG_SECONDS = 10.0


class _Timeout(Exception):
    """A public call exceeded HANG_SECONDS — treated as a contract violation."""


@contextmanager
def _time_limit(seconds: float):
    """Raise :class:`_Timeout` if the body runs longer than ``seconds``.

    SIGALRM-based, so it interrupts a pure-Python spin (the failure mode we guard)
    rather than only catching it at a yield point. No-ops where SIGALRM is absent
    (e.g. non-Unix); CI and dev are both Unix, where the guard is live.
    """
    if not hasattr(signal, "SIGALRM"):
        yield
        return

    def _handler(_signum: int, _frame: Any) -> None:
        raise _Timeout(f"exceeded {seconds}s")

    old = signal.signal(signal.SIGALRM, _handler)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, old)


# Per-label [calls, accepted] across a run: the acceptance-rate floor at the end of the file
# (``test_zz_*``) reads it, so a generator that is refused before the engine every draw
# fails loudly instead of passing vacuously (#5471).
_REACH: dict[str, list[int]] = {}


def _tally(label: str, accepted: bool) -> None:
    counts = _REACH.setdefault(label, [0, 0])
    counts[0] += 1
    counts[1] += accepted


def _assert_conforms(
    label: str,
    call: Callable[[], object],
    on_return: Callable[[object], None] | None = None,
) -> None:
    """Assert ``call()`` either returns or raises only a documented SchedulerError.

    ``SchedulerError`` subclasses ``ValueError``, so it is caught first; any *other*
    escaping exception (including a bare ``ValueError`` that is not a SchedulerError,
    ``TypeError``, ``OverflowError``, numpy errors, ``RecursionError``) or a hang is
    a contract violation.

    When ``call()`` returns cleanly and ``on_return`` is given, it is invoked with
    the result to assert output invariants — so a clean return is no longer treated
    as unconditional success (#1511).
    """
    try:
        with _time_limit(HANG_SECONDS):
            result = call()
    except SchedulerError:
        _tally(label, False)
        return
    except _Timeout as exc:
        raise AssertionError(f"{label}: HANG — {exc}") from exc
    except Exception as exc:
        # Classifying *any* non-SchedulerError escape is the whole point.
        raise AssertionError(f"{label}: non-conforming escape {type(exc).__name__}: {exc}") from exc
    _tally(label, True)
    if on_return is not None:
        on_return(result)


def _assert_schedule_invariants(project: Project, result: object) -> None:
    """Basic CPM output invariants that must hold for any clean ``schedule`` return.

    A clean return means the project passed validation (duplicate ids, for one, are
    rejected — see the engine's uniqueness guard), so the task set is preserved and
    every task carries a coherent early window. Asserting these turns "returned
    without raising" from a vacuous pass into a real correctness check (#1511).

    Total float goes negative only behind a deadline (``Task.planned_finish``,
    ADR-1763). Free float never does, so behind one it is zero and exceeds total float.
    """
    tasks = list(result.tasks)  # type: ignore[attr-defined]
    assert len(tasks) == len(project.tasks), "schedule must neither drop nor invent tasks"
    has_deadline = any(t.planned_finish is not None for t in project.tasks)
    for t in tasks:
        if t.early_start is not None and t.early_finish is not None:
            assert t.early_start <= t.early_finish, f"{t.id}: early_start after early_finish"
        if t.free_float is not None and t.total_float is not None:
            assert timedelta(0) <= t.free_float <= max(t.total_float, timedelta(0)), (
                f"{t.id}: free_float {t.free_float} outside [0, max(total_float, 0)], "
                f"total_float {t.total_float}"
            )
        if not has_deadline and t.total_float is not None:
            assert t.total_float >= timedelta(0), f"{t.id}: negative float with no deadline"


# ---------------------------------------------------------------------------
# Strategies
# ---------------------------------------------------------------------------

# Bounded so the *generator* never overflows when constructing timedeltas/dates
# (timedelta tops out near 1e9 days). The engine's MAX_DURATION_DAYS / MAX_LAG_DAYS
# (~36_525) sit well inside this, so values routinely straddle the caps — the
# point is to prove the cap raises InvalidScheduleInput rather than OverflowError.
_day_ints = st.integers(min_value=-100_000_000, max_value=100_000_000)
_ids = st.text(alphabet=st.characters(min_codepoint=33, max_codepoint=122), min_size=1, max_size=8)
# Non-finite included on purpose: these fields are either guarded (story_points,
# velocity_samples, percent_complete — #1209/#1452) or inert (hours_per_day), so
# nan/inf must still yield a clean return or InvalidScheduleInput, never an
# arithmetic escape.
_weird_floats = st.floats()
# monte_carlo seed: None or any int (negative → must raise InvalidScheduleInput,
# #1453), plus floats/bools that are likewise non-conforming and must be rejected.
_seeds = st.none() | st.integers(min_value=-(10**6), max_value=10**6) | st.floats() | st.booleans()
_opt_date = st.none() | st.dates()
_bad_task_ids = st.one_of(
    st.none(),
    st.integers(),
    st.floats(),
    st.booleans(),
    st.lists(st.integers(), max_size=2),
    st.dictionaries(st.text(max_size=3), st.integers(), max_size=2),
)
_opt_td = st.none() | _day_ints.map(lambda d: timedelta(days=d))


@st.composite
def _tasks(draw: st.DrawFn, ids: list[str], bad_ids: bool = False) -> Task:
    aset = draw(st.none() | st.dates())
    return Task(
        # With bad_ids, occasionally a non-string id or name (int/None/list/dict):
        # must raise InvalidScheduleInput, not a bare TypeError/ValueError (#4130).
        id=draw(st.sampled_from(ids) | _bad_task_ids if bad_ids else st.sampled_from(ids)),  # type: ignore[arg-type]
        name=draw(st.text(max_size=12) | _bad_task_ids if bad_ids else st.text(max_size=12)),  # type: ignore[arg-type]
        duration=timedelta(days=draw(_day_ints)),
        planned_start=draw(_opt_date),
        planned_finish=draw(_opt_date),
        percent_complete=draw(_weird_floats),  # non-finite must raise InvalidScheduleInput (#1452)
        actual_start=aset,
        actual_finish=draw(st.none() | st.dates()),
        optimistic_duration=draw(_opt_td),
        most_likely_duration=draw(_opt_td),
        pessimistic_duration=draw(_opt_td),
        story_points=draw(st.none() | _weird_floats),
        delivery_mode=draw(st.none() | st.sampled_from(list(DeliveryMode))),
        calendar_id=draw(st.none() | _ids),
    )


@st.composite
def _calendars(draw: st.DrawFn) -> Calendar:
    n = draw(st.integers(min_value=0, max_value=6))
    exceptions = []
    for _ in range(n):
        # DateRange enforces end >= start at construction, so order the pair here;
        # sorting two full-range dates still spans up to millennia (probes the
        # engine's MAX_CALENDAR_SCAN_DAYS / MAX_PROJECT_SPAN_DAYS guards).
        lo, hi = sorted((draw(st.dates()), draw(st.dates())))
        exceptions.append(DateRange(start=lo, end=hi))
    return Calendar(
        working_days=draw(st.integers(min_value=-5, max_value=300)),  # valid is 0..127
        exceptions=exceptions,
        hours_per_day=draw(_weird_floats),
        timezone=draw(st.text(max_size=8)),
    )


@st.composite
def _projects(draw: st.DrawFn, bad_ids: bool = False) -> Project:
    n = draw(st.integers(min_value=1, max_value=8))
    ids = [f"t{i}" for i in range(n)]
    tasks = [draw(_tasks(ids, bad_ids)) for _ in range(n)]

    deps = []
    for _ in range(draw(st.integers(min_value=0, max_value=12))):
        deps.append(
            Dependency(
                # Mix real ids with dangling refs — an unknown task id must raise
                # InvalidScheduleInput, not a bare KeyError.
                predecessor_id=draw(st.sampled_from(ids) | _ids),
                successor_id=draw(st.sampled_from(ids) | _ids),
                dep_type=draw(st.sampled_from(list(DependencyType))),
                lag=timedelta(days=draw(_day_ints)),
            )
        )

    return Project(
        id=draw(_ids | _bad_task_ids if bad_ids else _ids),  # type: ignore[arg-type]
        name=draw(st.text(max_size=12) | _bad_task_ids if bad_ids else st.text(max_size=12)),  # type: ignore[arg-type]
        start_date=draw(st.dates()),
        tasks=tasks,
        dependencies=deps,
        calendar=draw(_calendars()),
        velocity_samples=draw(st.none() | st.lists(_weird_floats, max_size=8)),
        sprint_length_days=draw(st.none() | st.integers(min_value=-5, max_value=10_000_000)),
        status_date=draw(_opt_date),
    )


# JSON values for the untrusted-input surface. allow_nan=True so non-finite
# literals reach Project.from_json, which must reject them cleanly.
_json_scalars = (
    st.none()
    | st.booleans()
    | st.integers(min_value=-(10**12), max_value=10**12)
    | st.floats()
    | st.text(max_size=10)
)
_json_values = st.recursive(
    _json_scalars,
    lambda children: (
        st.lists(children, max_size=5) | st.dictionaries(st.text(max_size=8), children, max_size=5)
    ),
    max_leaves=30,
)


# ---------------------------------------------------------------------------
# Properties
# ---------------------------------------------------------------------------


def _minimal_project(
    *, pid: object = "p", pname: object = "P", tname: object = "T", working_days: int = 0b0011111
) -> Project:
    """A project that schedules cleanly except for the one field under test.

    The adversarial ``_projects()`` space is rejected by some other validator almost
    every draw, so on its own it never reaches the #4130 id/name check (or the #4435
    ``working_days`` range check); these pin it.
    """
    return Project(
        id=pid,  # type: ignore[arg-type]
        name=pname,  # type: ignore[arg-type]
        start_date=date(2026, 3, 2),
        tasks=[Task(id="t0", name=tname, duration=timedelta(days=2))],  # type: ignore[arg-type]
        dependencies=[],
        calendar=Calendar(working_days=working_days),
    )


# A valid-shaped branch beside the adversarial one, and a seed that is usually valid:
# drawing a junk project AND a junk seed every example was refused at the first
# validator, so schedule() and monte_carlo() never succeeded (0 of 205, #5471).
_DIRECT_ARGS: dict[str, Any] = {
    "project": _projects(bad_ids=True) | st.deferred(lambda: _plausible_projects()),
    "seed": st.sampled_from([0, 1, 7]) | _seeds,
}


@example(project=_minimal_project(pid=5), seed=1)
@example(project=_minimal_project(working_days=200), seed=1)
@example(project=_minimal_project(working_days=-1), seed=1)
@example(project=_minimal_project(pname=None), seed=1)
@example(project=_minimal_project(tname=5), seed=1)
# A milestone already behind its deadline: total float is -1 and free float 0, so
# free float exceeds total float. Mondays only, so the project starts on 01-03 and
# the last working day that meets the deadline is 12-27.
@example(
    project=Project(
        id="p",
        name="P",
        start_date=date(2000, 1, 1),
        tasks=[
            Task(id="t0", name="T", duration=timedelta(0), planned_finish=date(2000, 1, 1)),
        ],
        dependencies=[],
        calendar=Calendar(working_days=1),
    ),
    seed=None,
)
@given(**_DIRECT_ARGS)
def test_direct_object_api_conforms(project: Project, seed: object) -> None:
    """schedule() and monte_carlo() on a fuzzed Project either return or raise a
    documented SchedulerError — never a bare ValueError/TypeError/OverflowError,
    numpy error, or hang. This is the path the TruePPM API itself drives. The
    fuzzed ``seed`` (incl. negative ints, floats, bools) exercises the #1453 guard:
    a non-conforming seed must raise InvalidScheduleInput, not a bare numpy error.

    A non-string project/task id or name must never *return*: the Rust engine
    rejects it at parse, so a Python result would be the two engines disagreeing on
    the same input (#4130). Raising is not enough to assert — silently scheduling it
    is the failure this guards.

    The same holds for a ``working_days`` mask outside ``[0, 127]``: ``from_dict``
    refuses it, so a direct-object result would be a project its own JSON form cannot
    express (#4435, #4517). ``_calendars()`` draws -5..300 so both sides are hit."""
    non_str = (
        not isinstance(project.id, str)
        or not isinstance(project.name, str)
        or any(not isinstance(t.id, str) or not isinstance(t.name, str) for t in project.tasks)
    )
    bad_mask = not 0 <= project.calendar.working_days <= 127

    def _on_return(r: object) -> None:
        assert not non_str, "schedule() returned for a non-string project/task id or name"
        assert not bad_mask, (
            f"schedule() returned for working_days={project.calendar.working_days} outside [0, 127]"
        )
        _assert_schedule_invariants(project, r)

    _assert_conforms("schedule", lambda: schedule(project), on_return=_on_return)
    _assert_conforms(
        "monte_carlo",
        lambda: monte_carlo(project, runs=24, seed=seed, max_runs=None, max_tasks=None),  # type: ignore[arg-type]
    )


_PLAUSIBLE_ANCHOR = date(2026, 3, 2)  # Monday
_PLAUSIBLE_WEEK = Calendar(working_days=0b0011111)  # Mon-Fri, the project week
# Dates within a working year either side of the anchor: far enough to straddle
# the data date, the SNET pin, and every actual, but nowhere near the engine's
# span caps — an input rejected by validation proves nothing about the two passes
# agreeing, and the adversarial ``_projects()`` space is rejected almost always.
_plausible_date = st.dates(min_value=date(2025, 9, 1), max_value=date(2027, 3, 1))
_opt_plausible_date = st.none() | _plausible_date


@st.composite
def _plausible_tasks(draw: st.DrawFn, tid: str) -> Task:
    """A task in the value ranges a real project uses, with real duration uncertainty.

    Every field that feeds an ES floor is drawn (``planned_start``,
    ``actual_start``, ``actual_finish``, ``percent_complete``).

    **The three-point estimate is drawn too, and that is load-bearing (#3765).** It
    used to be deliberately left unset "so the simulation has nothing to vary" —
    which meant every example took the deterministic sampling path where
    ``monte_carlo()`` equals ``schedule()`` *by construction*, so
    :func:`test_monte_carlo_never_precedes_cpm` could not fail at any Hypothesis
    budget. It was written to stop #2833 recurring and was structurally blind to
    #3765, the next instance of the same invariant. A detector that cannot fail is
    not a detector, so the triple is now drawn in three shapes:

    * absent (the original deterministic path, still the most common real project);
    * **bracketing** the drawn duration (``optimistic <= duration <= pessimistic``);
    * **not bracketing** it — the whole triple sitting below the duration, which is
      the #3765 defect exactly, and the state the MS Project importer, the estimates
      drawer and the velocity-suggestion accept can each write on their own.

    The triple is always internally ordered (``o <= m <= p``): an unordered one is
    *rejected* by ``_validate_task_durations``, and a rejected input never produces
    the pair of results this property compares.

    The actuals are drawn as a coherent pair (finish at or after start, and only
    ever alongside one) because ``schedule()`` rejects the incoherent combinations
    outright, and a rejected input tells this invariant nothing.
    """
    actual_start = draw(_opt_plausible_date)
    actual_finish = None
    if actual_start is not None:
        actual_finish = draw(
            st.none() | st.dates(min_value=actual_start, max_value=date(2027, 6, 1))
        )
    duration_days = draw(st.integers(min_value=0, max_value=40))
    shape = draw(st.sampled_from(["none", "brackets", "below"]))
    triple: dict[str, timedelta] = {}
    if shape == "brackets":
        opt = draw(st.integers(min_value=0, max_value=duration_days))
        pess = draw(st.integers(min_value=duration_days, max_value=40))
        ml = draw(st.integers(min_value=opt, max_value=pess))
        triple = {
            "optimistic_duration": timedelta(days=opt),
            "most_likely_duration": timedelta(days=ml),
            "pessimistic_duration": timedelta(days=pess),
        }
    elif shape == "below":
        # The whole triple under the duration. Degenerate when duration is 0 (the
        # only triple at or below it is all-zero), which is fine — that example
        # simply lands back on "equal to the duration".
        pess = draw(st.integers(min_value=0, max_value=max(duration_days, 0)))
        opt = draw(st.integers(min_value=0, max_value=pess))
        ml = draw(st.integers(min_value=opt, max_value=pess))
        triple = {
            "optimistic_duration": timedelta(days=opt),
            "most_likely_duration": timedelta(days=ml),
            "pessimistic_duration": timedelta(days=pess),
        }
    return Task(
        id=tid,
        name="t",
        duration=timedelta(days=duration_days),
        planned_start=draw(_opt_plausible_date),
        # 100.0 included so the complete-by-percent branch is covered too. The
        # day-boundary values ``100*k/n`` (#5015, #5034) are drawn on purpose: an
        # arbitrary float almost never lands where the elapsed floor is sensitive.
        percent_complete=draw(
            st.floats(min_value=0.0, max_value=100.0)
            | st.just(100.0)
            | (
                st.integers(0, duration_days).map(lambda k: 100 * k / duration_days)
                if duration_days > 0
                else st.nothing()
            )
        ),
        actual_start=actual_start,
        actual_finish=actual_finish,
        **triple,  # type: ignore[arg-type]
    )


#: Per-task calendars ``_plausible_projects(per_task_calendars=True)`` draws from
#: (#4691): a four-day week, a one-day week and a seven-day week against the five-day
#: project week, so the union reference ruler holds days some tasks never work.
_PLAUSIBLE_TASK_CALENDARS = {
    "fourday": Calendar(working_days=0b0001111),  # Mon-Thu
    "mondays": Calendar(working_days=0b0000001),  # Monday only
    "seven": Calendar(working_days=0b1111111),
}


@st.composite
def _plausible_projects(draw: st.DrawFn, per_task_calendars: bool = False) -> Project:
    """A schedulable project: real-world value ranges, with duration uncertainty.

    The adversarial ``_projects()`` strategy exists to prove the *exception*
    contract, and it earns that by generating inputs the engine rejects — which
    makes it nearly useless for an *output* invariant, since a rejected input
    never produces a pair of results to compare (a first cut of this strategy
    reused its duplicate-id and self-edge draws and put only ~8% of examples
    through the forward pass, so the property passed on an engine that was
    provably broken). This one trades that breadth for inputs that reach the
    forward pass, while keeping every field that can floor an early start in play.

    ``per_task_calendars`` puts each task (and the #4173 join) on a drawn calendar
    from :data:`_PLAUSIBLE_TASK_CALENDARS` or the project week (#4691). Variance on
    mixed calendars is the input where a percentile could land on a reference day no
    run occupies; the zero-variance per-task strategy cannot see it.
    """
    n = draw(st.integers(min_value=1, max_value=6))
    ids = [f"t{i}" for i in range(n)]
    tasks = [draw(_plausible_tasks(tid)) for tid in ids]
    cal_ids = st.none() | st.sampled_from(sorted(_PLAUSIBLE_TASK_CALENDARS))
    if per_task_calendars:
        for task in tasks:
            task.calendar_id = draw(cal_ids)

    # Only forward edges (i < j) and at most one per ordered pair: cycles and
    # duplicate dependencies are both rejected by validation, and neither is what
    # this property is probing.
    pairs = [(ids[i], ids[j]) for i in range(n) for j in range(i + 1, n)]
    chosen = draw(st.lists(st.sampled_from(pairs), max_size=6, unique=True)) if pairs else []
    deps = [
        Dependency(
            predecessor_id=u,
            successor_id=v,
            dep_type=draw(st.sampled_from(list(DependencyType))),
            lag=timedelta(days=draw(st.integers(min_value=-5, max_value=15))),
        )
        for u, v in chosen
    ]

    # An SS-lag and an FS-lag link joined into one milestone (#4173). The uniform
    # draw above almost never produces it, and it is the shape where two proposals
    # at the same working-time position — Sunday and Monday midnight — used to be
    # shown on different days, so a longer predecessor showed the finish earlier
    # and P50 landed before it. No floor is drawn on the milestone: a floor would
    # win the join and hide the two links' disagreement.
    if n >= 2 and draw(st.booleans()):
        ss_src, fs_src = draw(st.lists(st.sampled_from(ids), min_size=2, max_size=2, unique=True))
        tasks.append(
            Task(
                id="join",
                name="t",
                duration=timedelta(0),
                calendar_id=draw(cal_ids) if per_task_calendars else None,
            )
        )
        deps += [
            Dependency(
                predecessor_id=src,
                successor_id="join",
                dep_type=dep_type,
                lag=timedelta(days=draw(st.integers(min_value=0, max_value=9))),
            )
            for src, dep_type in ((ss_src, DependencyType.SS), (fs_src, DependencyType.FS))
        ]

    return Project(
        id="p",
        name="p",
        start_date=_PLAUSIBLE_ANCHOR,
        tasks=tasks,
        dependencies=deps,
        # A five-day week plus a handful of holidays: enough calendar texture for a
        # non-working actual (the case the offset index cannot represent directly).
        calendar=Calendar(
            working_days=0b0011111,
            exceptions=[
                DateRange(start=d, end=d)
                for d in draw(st.lists(_plausible_date, max_size=4, unique=True))
            ],
        ),
        calendars=_PLAUSIBLE_TASK_CALENDARS if per_task_calendars else None,
        status_date=draw(_opt_plausible_date),
    )


#: The #4173 join, pinned: the generator above can draw it, but with every floor
#: and estimate shape also in play the 200-example gate profile does not reach it.
#: ``A(3d) -SS+6d-> M`` and ``B(3d; PERT 3/4/4) -FS+3d-> M`` — runs that sample
#: B at 4 days land the FS link on Monday midnight, which the pre-fix engine showed
#: on Friday while the deterministic finish (Sunday midnight) was shown on Monday.
_SS_FS_JOIN_4173 = Project(
    id="p",
    name="p",
    start_date=_PLAUSIBLE_ANCHOR,
    tasks=[
        Task(id="A", name="t", duration=timedelta(days=3)),
        Task(
            id="B",
            name="t",
            duration=timedelta(days=3),
            optimistic_duration=timedelta(days=3),
            most_likely_duration=timedelta(days=4),
            pessimistic_duration=timedelta(days=4),
        ),
        Task(id="M", name="t", duration=timedelta(0)),
    ],
    dependencies=[
        Dependency(
            predecessor_id="A", successor_id="M", dep_type=DependencyType.SS, lag=timedelta(days=6)
        ),
        Dependency(
            predecessor_id="B", successor_id="M", dep_type=DependencyType.FS, lag=timedelta(days=3)
        ),
    ],
    calendar=Calendar(working_days=0b0011111),
)


def _fourday_gap_4691(pess_days: int, lag_days: int, dep_type: DependencyType) -> Project:
    """The #4691 shape: a Mon-Thu team on a Mon-Fri project.

    ``A`` (1d; PERT 1/1/``pess_days``) links into milestone ``M``, both on the
    four-day calendar. The union reference ruler holds Friday, which no task works;
    runs jump over it, and a percentile interpolated onto it was reported as the end
    of that Friday — before P50 or before every run, and before the CPM finish. The
    two pinned instances below fail the pre-fix engine at exactly the run counts and
    seeds the two properties use (the issue's repro needs 1,000 runs, and is pinned
    in ``test_monte_carlo_finish_reading``).
    """
    return Project(
        id="p",
        name="p",
        start_date=_PLAUSIBLE_ANCHOR,
        calendars={"fourday": Calendar(working_days=0b0001111)},
        tasks=[
            Task(
                id="A",
                name="A",
                duration=timedelta(days=1),
                optimistic_duration=timedelta(days=1),
                most_likely_duration=timedelta(days=1),
                pessimistic_duration=timedelta(days=pess_days),
                calendar_id="fourday",
            ),
            Task(id="M", name="M", duration=timedelta(0), calendar_id="fourday"),
        ],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="M",
                dep_type=dep_type,
                lag=timedelta(days=lag_days),
            )
        ],
    )


#: Fails the pre-fix engine at runs=16, seed=11: P50 on the Friday gap, before the
#: CPM finish and before every run.
_FOURDAY_GAP_FS_4691 = _fourday_gap_4691(6, 6, DependencyType.FS)
#: Fails the pre-fix engine at runs=32, seed=5: P95 on the Friday gap, before P50.
_FOURDAY_GAP_SS_4691 = _fourday_gap_4691(9, 4, DependencyType.SS)


def _sf_prestart_weekend_milestone_5261() -> Project:
    """The nightly fuzz-deep shrink of #5261 (hypothesis 6.170.17), defaults omitted.

    ``t2`` is a live milestone recorded as started on Sat 2025-11-01, four months
    before the start, and SF-linked from ``t1``, so no project-start floor lifts it:
    ``schedule()`` shows it on the Saturday. Monte Carlo left a pre-start actual out
    of its verbatim map, snapped it to Mon 11-03 and reported that for ``t2``'s
    samples and target. A fresh object per call: one property strips estimates.
    """
    return Project(
        id="p",
        name="p",
        start_date=_PLAUSIBLE_ANCHOR,
        tasks=[
            Task(id="t0", name="t", duration=timedelta(0)),
            Task(id="t1", name="t", duration=timedelta(days=1), actual_start=date(2025, 9, 1)),
            Task(id="t2", name="t", duration=timedelta(0), actual_start=date(2025, 11, 1)),
            Task(id="t3", name="t", duration=timedelta(0)),
            Task(id="t4", name="t", duration=timedelta(0)),
            Task(id="t5", name="t", duration=timedelta(0)),
        ],
        dependencies=[
            Dependency(predecessor_id="t0", successor_id="t1", dep_type=DependencyType.FS),
            Dependency(predecessor_id="t1", successor_id="t3", dep_type=DependencyType.FS),
            Dependency(predecessor_id="t1", successor_id="t2", dep_type=DependencyType.SF),
        ],
        calendar=Calendar(working_days=0b0011111),
        calendars={
            "fourday": Calendar(working_days=0b0001111),
            "mondays": Calendar(working_days=0b0000001),
            "seven": Calendar(working_days=0b1111111),
        },
    )


@example(project=_SS_FS_JOIN_4173)
@example(project=_FOURDAY_GAP_FS_4691)
@given(project=_plausible_projects() | _plausible_projects(per_task_calendars=True))
def test_monte_carlo_never_precedes_cpm(project: Project) -> None:
    """``monte_carlo()`` must never forecast a finish EARLIER than ``schedule()``.

    Nothing in this suite asserted any relationship between the two passes, which
    is the structural reason #2833 survived ~99% line coverage: ``monte_carlo()``
    never received the ``actual_start`` early-start floor ``schedule()`` has
    applied since #2621, so it sampled from a window CPM had already rejected and
    P95 could land *before* the deterministic finish. A risk tool that
    under-reports risk fails silently and plausibly, so the binding is asserted
    here as a property rather than only at the one instance that was found.

    The second instance was #3765, and it is why ``_plausible_tasks`` now draws a
    three-point estimate. With the estimates unset every example took the
    deterministic sampling path, where the two passes agree by construction — so
    this property was structurally incapable of failing, at any budget, for the
    entire class it was written to guard. ``monte_carlo()`` sampled from the triple
    and ignored ``Task.duration`` outright, so a triple sitting below the planned
    duration forecast a finish the deterministic pass had already ruled infeasible.

    P50 is the tightest leg of the assertion (P80 and P95 are >= it, which the
    ordering leg below asserts rather than assumes: on mixed calendars #4691 put P95
    before P50, so the generator now draws per-task calendars too), and the
    direction is one-way: a *later* percentile is the risk
    premium the deterministic pass cannot express and is entirely legitimate.

    Both calls must reach the same verdict on validity — if one raises a
    documented ``SchedulerError`` the input never had a comparable pair, and there
    is nothing to bind.

    **Why the finish-level leg is scoped to FS/SS networks.** CPM is not monotone in
    duration once an FF or SF edge is present: those pin a task's *finish*, so its
    start is placed back from there, and a LONGER task therefore starts EARLIER —
    which an SS successor keyed on that start inherits. ``schedule()`` shows this on
    its own, with no simulation involved: on the five-task network found while fixing
    #3765, raising every duration to its pessimistic value moves the deterministic
    finish from 2026-07-09 *back* to 2026-06-05. So on such a network the CPM finish
    is not a lower bound on the finishes reachable from larger durations, and no
    duration-level floor can make it one — ``monte_carlo()`` is reproducing
    ``schedule()`` faithfully there rather than diverging from it. Asserting the
    binding anyway would red the suite on correct output. The edges stay in the
    generator (they exercise the ``has_ef_constraint`` branch that #2833's ES floors
    run through, and the percentile-ordering leg below is asserted for every
    example); only the finish-level comparison is held back. #3806 decided to keep
    the convention (an FF/SF-driven task stays contiguous and right-aligned on its
    pinned finish, as MS Project renders it), so this exclusion is permanent, not a
    placeholder for a future fix.
    """
    try:
        with _time_limit(HANG_SECONDS):
            cpm = schedule(project)
            mc = monte_carlo(project, runs=16, seed=11, max_runs=None, max_tasks=None)
    except SchedulerError:
        return
    except _Timeout as exc:  # pragma: no cover - guarded by the conformance tests
        raise AssertionError(f"monte_carlo/schedule pair: HANG — {exc}") from exc

    monotone = all(
        d.dep_type not in (DependencyType.FF, DependencyType.SF) for d in project.dependencies
    )
    if monotone:
        assert mc.p50 >= cpm.project_finish, (
            f"monte_carlo P50 {mc.p50} precedes the deterministic CPM finish "
            f"{cpm.project_finish} — the simulation sampled a window schedule() rejected"
        )
    assert mc.p50 <= mc.p80 <= mc.p95, "percentiles must be monotonically non-decreasing"


#: Per-task calendars the zero-variance property draws from (#4429). Each is sparser
#: than the five-day project week in a different way — fewer working weekdays, one
#: working weekday, a long closure — plus a denser seven-day week, because the
#: defect lived in working-day counts that are not comparable across calendars.
_ZERO_VAR_CAL_IDS = ["fourday", "mondays", "plant", "seven"]


@st.composite
def _per_task_calendar_projects(draw: st.DrawFn, estimates: bool = False) -> Project:
    """A project with no three-point estimate whose tasks sit on mixed calendars.

    With ``estimates`` each task may also carry a three-point estimate bracketing
    its duration, which gives the simulation variance (#4691) — and makes the
    project no longer zero-variance, so only the percentile-range property uses it.

    Zero variance by construction: no ``optimistic/most_likely/pessimistic`` triple
    and no scrum velocity, so every Monte Carlo run samples ``Task.duration`` and
    must reproduce ``schedule()`` exactly. Durations reach a few hundred working
    days — on the Monday-only calendar that is years — every link type and lag sign
    is drawn, and an ``actual_start`` is drawn on both sides of the project start (a
    pre-start actual is an anomalous but accepted data state). Percent-only progress
    (50% or 100% with no actuals) is drawn as well. An ``actual_finish``
    is drawn on both sides too, including one that reads before the Monte Carlo
    index origin on the task's own calendar (#4430).
    """
    start = _PLAUSIBLE_ANCHOR
    shutdown_from = draw(st.dates(min_value=start, max_value=start + timedelta(days=200)))
    shutdown_days = draw(st.integers(min_value=1, max_value=200))
    calendars = {
        "fourday": Calendar(working_days=0b0001111),  # Mon-Thu
        "mondays": Calendar(working_days=0b0000001),  # Monday only
        "plant": Calendar(
            exceptions=[
                DateRange(
                    start=shutdown_from, end=shutdown_from + timedelta(days=shutdown_days - 1)
                )
            ]
        ),
        "seven": Calendar(working_days=0b1111111),
    }
    project_cal = Calendar(working_days=0b0011111)
    actual_dates = st.dates(
        min_value=start - timedelta(days=120), max_value=start + timedelta(days=400)
    )
    # The #4429 shape, drawn for half the zero-variance projects (#4459): a chain of
    # sparse-calendar tasks with long durations feeding denser-calendar tasks. D
    # working days on a sparse calendar span far more than D of a dense one, which is
    # exactly what undersized the index. Uniform draws over calendars, links and
    # actuals rarely line that up (~1% of examples against the unfixed engine), and
    # an actual or pin removes the work the bug needs, so this shape draws none.
    chain_shape = not estimates and draw(st.booleans())
    n = draw(st.integers(min_value=4 if chain_shape else 1, max_value=8 if chain_shape else 6))
    n_sparse = draw(st.integers(min_value=1, max_value=n - 1)) if chain_shape else 0
    ids = [f"t{i}" for i in range(n)]
    # The #4691 shape, drawn for half the projects with estimates: every task on a
    # sparse calendar, and no actuals or date pins. The ruler always holds the
    # project week, so its Fridays (and, on Monday-only, Tuesday-Friday) become days
    # no task works — the gap days. One task on a denser calendar fills them, and a
    # pin or actual removes the variance that lets a percentile interpolate onto one.
    gap_shape = estimates and draw(st.booleans())
    cal_choice = (
        st.sampled_from(["fourday", "mondays"])
        if gap_shape
        else st.none() | st.sampled_from(_ZERO_VAR_CAL_IDS)
    )
    plain = gap_shape or chain_shape  # no actuals, pins, progress or data date
    tasks = []
    for position, tid in enumerate(ids):
        if chain_shape:
            calendar_id = draw(
                st.sampled_from(["fourday", "mondays", "plant"])
                if position < n_sparse
                else st.none() | st.just("seven")
            )
        else:
            calendar_id = draw(cal_choice)
        actual_start = None if plain else draw(st.none() | actual_dates)
        actual_finish = None
        if actual_start is not None:
            actual_finish = draw(
                st.none() | st.dates(min_value=actual_start, max_value=start + timedelta(days=500))
            )
        # With estimates, most tasks are short or zero-duration milestones. Long
        # durations and wide estimates make run positions dense, so interpolation
        # almost never lands on a reference day no run occupies — the #4691 input.
        # Short tasks on the sparse calendars spread runs across those gap days.
        duration_days = draw(
            st.integers(min_value=40, max_value=300)
            if chain_shape and position < n_sparse
            else st.one_of(st.just(0), st.integers(min_value=0, max_value=10))
            | st.integers(min_value=0, max_value=300)
            if estimates
            else st.integers(min_value=0, max_value=300)
        )
        triple: dict[str, timedelta] = {}
        if estimates and draw(st.booleans()):
            opt = draw(st.integers(min_value=0, max_value=duration_days))
            spread = 10 if duration_days <= 10 else 30
            pess = draw(st.integers(min_value=duration_days, max_value=duration_days + spread))
            ml = draw(st.integers(min_value=opt, max_value=pess))
            triple = {
                "optimistic_duration": timedelta(days=opt),
                "most_likely_duration": timedelta(days=ml),
                "pessimistic_duration": timedelta(days=pess),
            }
        tasks.append(
            Task(
                id=tid,
                name="t",
                duration=timedelta(days=duration_days),
                calendar_id=calendar_id,
                actual_start=actual_start,
                actual_finish=actual_finish,
                planned_start=None if plain else draw(st.none() | _plausible_date),
                # Percent-only progress, including a completion with no recorded
                # actuals (#4696's class sweep).
                percent_complete=0.0 if plain else draw(st.sampled_from([0.0, 50.0, 100.0])),
                **triple,  # type: ignore[arg-type]
            )
        )
    pairs = [(ids[i], ids[j]) for i in range(n) for j in range(i + 1, n)]
    if chain_shape:
        # Consecutive FS links, so every sparse task's span is on the path to a dense one.
        chosen = [(ids[i], ids[i + 1]) for i in range(n - 1)]
    else:
        chosen = draw(st.lists(st.sampled_from(pairs), max_size=6, unique=True)) if pairs else []
    lag_range = (0, 5) if chain_shape else (-5, 30)
    deps = [
        Dependency(
            predecessor_id=u,
            successor_id=v,
            dep_type=(
                DependencyType.FS if chain_shape else draw(st.sampled_from(list(DependencyType)))
            ),
            lag=timedelta(days=draw(st.integers(min_value=lag_range[0], max_value=lag_range[1]))),
        )
        for u, v in chosen
    ]
    if estimates and draw(st.booleans()):
        # A finish milestone on a sparse calendar, fed by one task. Its start-of-day
        # reading is shown past the gap days after its position, which is the run a
        # gap-day percentile used to be reported before (#4691).
        tasks.append(
            Task(
                id="ms",
                name="t",
                duration=timedelta(0),
                calendar_id=draw(st.sampled_from(["fourday", "mondays"])),
            )
        )
        deps.append(
            Dependency(
                predecessor_id=draw(st.sampled_from(ids)),
                successor_id="ms",
                dep_type=draw(st.sampled_from([DependencyType.FS, DependencyType.SS])),
                lag=timedelta(days=draw(st.integers(min_value=-2, max_value=9))),
            )
        )
    return Project(
        id="p",
        name="p",
        start_date=start,
        tasks=tasks,
        dependencies=deps,
        calendar=project_cal,
        calendars=calendars,
        status_date=None if plain else draw(_opt_plausible_date),
    )


def _sparse_feeds_dense(sparse: Calendar, days: int) -> Project:
    """``A`` on a sparse per-task calendar feeding ``B`` on the five-day project week."""
    return Project(
        id="p",
        name="p",
        start_date=_PLAUSIBLE_ANCHOR,
        tasks=[
            Task(id="A", name="A", duration=timedelta(days=days), calendar_id="sparse"),
            Task(id="B", name="B", duration=timedelta(days=30)),
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        calendar=Calendar(working_days=0b0011111),
        calendars={"sparse": sparse},
    )


def _cross_calendar_finish_link_4639(kind: DependencyType) -> Project:
    """A zero-lag FF/SF link from a seven-day or Mon-Fri anchor into a sparser week (#4639).

    SF is #4639's own example: ``T0`` starts Mon 2026-01-12, so its anchor is the
    close of Fri 01-09, which ``T2``'s week (Thu/Fri off) reaches at the close of
    Wed 01-07. FF is a six-day seven-day ``T0`` ending Sat 01-10 into a Mon-Fri
    ``T2``, which reaches it at the close of Fri 01-09. ``T3`` follows ``T2`` so the
    successor's finish drives the project finish. Monte Carlo used to snap the
    anchor forward on ``T2``'s calendar (01-12 both times) while ``schedule()`` did not.
    """
    five_off = Calendar(
        working_days=0b0011111,
        exceptions=(DateRange(start=date(2026, 1, 8), end=date(2026, 1, 9)),),
    )
    if kind == DependencyType.SF:
        head = Task(id="T0", name="T0", duration=timedelta(days=1), planned_start=date(2026, 1, 12))
        succ_cal: str | None = "five_off"
    else:
        head = Task(id="T0", name="T0", duration=timedelta(days=6), calendar_id="seven")
        succ_cal = None
    return Project(
        id="p",
        name="p",
        start_date=date(2026, 1, 5),
        tasks=[
            head,
            Task(id="T2", name="T2", duration=timedelta(days=1), calendar_id=succ_cal),
            Task(id="T3", name="T3", duration=timedelta(days=10)),
        ],
        dependencies=[
            Dependency(predecessor_id="T0", successor_id="T2", dep_type=kind),
            Dependency(predecessor_id="T2", successor_id="T3"),
        ],
        calendar=Calendar(working_days=0b0011111),
        calendars={"five_off": five_off, "seven": Calendar(working_days=0b1111111)},
    )


@example(project=_cross_calendar_finish_link_4639(DependencyType.SF))  # #4639 SF+0
@example(project=_cross_calendar_finish_link_4639(DependencyType.FF))  # #4639 FF+0
@example(project=_sparse_feeds_dense(Calendar(working_days=0b0000001), 40))  # #4429 Monday-only
@example(project=_sparse_feeds_dense(Calendar(working_days=0b0001111), 180))  # #4429 Mon-Thu
@example(
    project=_sparse_feeds_dense(  # #4429 plant calendar with a 16-week shutdown
        Calendar(exceptions=[DateRange(start=date(2026, 3, 9), end=date(2026, 6, 26))]), 20
    )
)
@example(
    # #4510: a live milestone with a pre-start actual start links SF+18 into t1, which
    # schedule() places before the project start. The index was padded from the
    # milestone's links only, so t1 clamped to its first cell and MC finished a day late.
    project=Project(
        id="p",
        name="p",
        start_date=_PLAUSIBLE_ANCHOR,
        tasks=[
            Task(id="t0", name="t", duration=timedelta(0), actual_start=date(2025, 11, 2)),
            Task(id="t1", name="t", duration=timedelta(days=12)),
            Task(id="t2", name="t", duration=timedelta(0)),
        ],
        dependencies=[
            Dependency(
                predecessor_id="t0",
                successor_id="t1",
                dep_type=DependencyType.SF,
                lag=timedelta(days=18),
            )
        ],
        calendar=Calendar(working_days=31),
        calendars={
            "fourday": Calendar(working_days=15),
            "mondays": Calendar(working_days=1),
            "plant": Calendar(
                working_days=31,
                exceptions=[DateRange(start=date(2026, 3, 2), end=date(2026, 3, 2))],
            ),
            "seven": Calendar(working_days=127),
        },
    )
)
@given(project=_per_task_calendar_projects())
def test_monte_carlo_zero_variance_equals_cpm_under_per_task_calendars(project: Project) -> None:
    """With no estimates, P50 == P80 == P95 == ``schedule().project_finish`` (#4429).

    Two-sided, unlike :func:`test_monte_carlo_never_precedes_cpm`: with zero
    variance there is no risk premium, so a later percentile is as wrong as an
    earlier one, and the equality holds on FF/SF networks too (no duration varies,
    so the non-monotonicity that scopes that test does not arise).

    #4429 survived because nothing drew per-task calendars. ``monte_carlo()`` sized
    every calendar's working-day index by one sum of working-day durations, but D
    working days on a sparse calendar (four-day week, Monday-only, a long shutdown)
    span far more than D working days of a denser one. A successor on the denser
    calendar ran past its index end, the lookup silently clamped to the last cell,
    and the forecast came back weeks to months before the deterministic finish.

    If ``schedule()`` accepts the project, ``monte_carlo()`` must too: the overrun
    backstop raises ``InvalidScheduleInput``, which a blanket ``except
    SchedulerError`` would read as "no comparable pair" and so hide.
    """
    try:
        with _time_limit(HANG_SECONDS):
            cpm = schedule(project)
    except SchedulerError:
        return
    except _Timeout as exc:  # pragma: no cover - guarded by the conformance tests
        raise AssertionError(f"schedule: HANG — {exc}") from exc
    with _time_limit(HANG_SECONDS):
        mc = monte_carlo(project, runs=8, seed=3, max_runs=None, max_tasks=None)
    assert mc.p50 == mc.p80 == mc.p95 == cpm.project_finish, (
        f"zero-variance Monte Carlo P50/P80/P95 {mc.p50}/{mc.p80}/{mc.p95} != "
        f"schedule() finish {cpm.project_finish}"
    )


@st.composite
def _gap_day_projects(draw: st.DrawFn) -> Project:
    """The #4691 shape, drawn: an estimated task linked into a milestone on sparse calendars.

    ``A`` carries a three-point estimate and links FS or SS into a zero-duration
    milestone ``M``; each sits on a calendar sparser than the five-day project week
    (Mon-Thu, Monday only, or Mon/Wed/Fri), so the reference ruler holds days no task
    works. Most runs end at ``M``'s start-of-day reading, shown past those days, and a
    few end at ``A``'s later finish: a percentile interpolated between them lands on a
    gap day. The broad generators reach this about once in 500 draws; this one is
    built to reach it, so the property catches the defect without its pinned examples.
    """
    sparse = st.sampled_from(["fourday", "mondays", "mwf"])
    opt = draw(st.integers(min_value=1, max_value=4))
    ml = draw(st.integers(min_value=opt, max_value=opt + 4))
    pess = draw(st.integers(min_value=ml, max_value=ml + 8))
    in_progress = draw(st.booleans())
    return Project(
        id="p",
        name="p",
        start_date=_PLAUSIBLE_ANCHOR,
        calendars={
            "fourday": Calendar(working_days=0b0001111),  # Mon-Thu
            "mondays": Calendar(working_days=0b0000001),  # Monday only
            "mwf": Calendar(working_days=0b0010101),  # Mon/Wed/Fri
        },
        tasks=[
            Task(
                id="A",
                name="A",
                duration=timedelta(days=opt),
                optimistic_duration=timedelta(days=opt),
                most_likely_duration=timedelta(days=ml),
                pessimistic_duration=timedelta(days=pess),
                calendar_id=draw(sparse),
                actual_start=_PLAUSIBLE_ANCHOR if in_progress else None,
                percent_complete=30.0 if in_progress else 0.0,
            ),
            Task(id="M", name="M", duration=timedelta(0), calendar_id=draw(sparse)),
        ],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="M",
                dep_type=draw(st.sampled_from([DependencyType.FS, DependencyType.SS])),
                lag=timedelta(days=draw(st.integers(min_value=-2, max_value=9))),
            )
        ],
    )


@example(project=_FOURDAY_GAP_SS_4691)
@given(project=_per_task_calendar_projects(estimates=True) | _gap_day_projects())
def test_monte_carlo_percentiles_lie_inside_the_distribution(project: Project) -> None:
    """``min(distribution) <= p50 <= p80 <= p95 <= max(distribution)`` on mixed calendars.

    A percentile is a quantile of the runs, so it cannot precede the earliest run or
    follow the latest. #4691 broke both the ordering and the lower bound: the union
    reference ruler holds days no task works, interpolation landed a percentile on
    one, and it was shown before every run. The zero-variance property above cannot
    see it — with no variance every run sits at one position and nothing
    interpolates — so this draws estimates on the same per-task calendars.

    Compared as dates: a percentile and the run it equals can sit on different edges
    of one day, and ``distribution`` carries no edge.
    """
    try:
        with _time_limit(HANG_SECONDS):
            mc = monte_carlo(project, runs=32, seed=5, max_runs=None, max_tasks=None)
    except SchedulerError:
        return
    except _Timeout as exc:  # pragma: no cover - guarded by the conformance tests
        raise AssertionError(f"monte_carlo: HANG — {exc}") from exc
    lo, hi = min(mc.distribution), max(mc.distribution)
    assert lo <= mc.p50 <= mc.p80 <= mc.p95 <= hi, (
        f"percentiles {mc.p50}/{mc.p80}/{mc.p95} outside or out of order against the "
        f"run distribution [{lo}, {hi}]"
    )


#: Two shapes that must be tried on every run, not left to the search (#3963).
#:
#: The default ``gate`` profile is 200 derandomized examples, and that budget
#: reliably finds the *duration-walk* half of #3963 but **not** the
#: *late-window-floor* half — the floor's trigger needs a task whose early window
#: sits on a non-working day AND a successor tight enough to pull the backward
#: bound below it, which the generator produces rarely enough to miss at 200. A
#: property that only fails under ``fuzz-deep`` is not a gate on the blocking
#: pipeline, so the two triggers are pinned as examples and the search is left to
#: find the rest.
_FLOOR_TRIGGERS = [
    # A milestone pinned to a Saturday actual: it lays out no working days for
    # the duration walk to snap, so its early_finish IS the Saturday, while the
    # successor's backward bound resolves to the Friday.
    Project(
        id="p",
        name="p",
        start_date=_PLAUSIBLE_ANCHOR,
        tasks=[
            Task(
                id="t0",
                name="t",
                duration=timedelta(days=0),
                actual_start=date(2026, 3, 7),  # Saturday
            ),
            Task(id="t1", name="t", duration=timedelta(days=0)),
        ],
        dependencies=[Dependency(predecessor_id="t0", successor_id="t1")],
        calendar=Calendar(working_days=0b0011111),
    ),
    # The LS-pullback shape: an SF edge retreats the late start below the early
    # start, and the re-expanded late finish lands below a WORKING-day early
    # finish. Both legs floor, and the finish leg floors onto a working day —
    # the case a calendar-based discriminator cannot see (see
    # ``test_derive.TestLateWindowFloorDerivation``).
    Project(
        id="p",
        name="p",
        start_date=date(2027, 2, 1),
        tasks=[
            Task(
                id="t0",
                name="t",
                duration=timedelta(days=5),
                percent_complete=37.0,
                actual_start=date(2027, 2, 28),  # Sunday
            ),
            Task(id="t1", name="t", duration=timedelta(days=11), percent_complete=58.0),
        ],
        dependencies=[
            Dependency(
                predecessor_id="t0",
                successor_id="t1",
                dep_type=DependencyType.SF,
                lag=timedelta(days=5),
            )
        ],
        calendar=Calendar(working_days=0b0011111),
    ),
]


@example(project=_FLOOR_TRIGGERS[0])
@example(project=_FLOOR_TRIGGERS[1])
@given(project=_plausible_projects())
def test_late_window_never_precedes_early_window(project: Project) -> None:
    """Every task ``schedule()`` returns has ``late_start >= early_start`` and
    ``late_finish >= early_finish``.

    This is the float definition itself: total float is the working days between
    the early and late start, and a late date before its early counterpart is not
    "negative float" but an incoherent window — the task is asked to start after
    it has to start and before it is allowed to. No consumer can draw it. The web
    reads ``late_start``/``late_finish`` off the persisted CPM output
    (``useScheduleTasks.ts``), so a float bar spanning ES→LS renders backwards,
    and ``_working_days_between`` clamps the negative span to ``0`` on the way out
    — which reports the task as **critical** and erases the evidence that anything
    was wrong.

    **Why this is a property and not three regression cases (#2861).** The class is
    "a working-day duration walk that does not begin on a working day", and it has
    now been entered from four separate readers (#1830, #1929, #2461, #1827) — each
    of which fixed *its* reader and left the walk alone, because nothing in the
    suite asserted an invariant that spanned them. #3963 was found by an invariant
    fuzzer, not by any of those fixes: 143 of 3,000 generated projects produced
    ``late_start < early_start`` and every one traced to an ``actual_start`` on a
    non-working day, which ``_early_start_floors`` keeps verbatim by design
    (ADR-0132 §2) and ``_finish_from_start`` then counted as work-day 1.

    The generator is ``_plausible_projects``, which already draws exactly the input
    that breaks it: a Mon-Fri calendar with holiday exceptions, and
    ``actual_start``/``actual_finish``/``planned_start``/``status_date`` drawn over
    a working year, so non-working actuals arrive on their own rather than needing
    a special case. That is load-bearing and is why this property lives here rather
    than in its own module with a bespoke strategy — a detector built around the
    one shape that was found would be blind to the fifth instance in the same way
    its predecessors were.

    Scoped to tasks whose four dates are all set, which after a clean return is all
    of them; the guard is there so a future engine that legitimately leaves a
    window unresolved fails on the new behavior rather than on a ``None``
    comparison. An input the engine *rejects* is not a counterexample — it never
    produced a window to check.

    **What the search finds and what is pinned.** At the ``gate`` profile's 200
    derandomized examples this fails on a pre-#3963 engine through the duration
    walk, so the main defect is guarded on the blocking pipeline. The
    late-window-floor half needs a rarer shape and was not reached at that budget
    — see ``_FLOOR_TRIGGERS`` above, which pins both triggers as explicit examples
    rather than leaving a second half of the fix guarded only by the scheduled
    ``fuzz-deep`` job.
    """
    try:
        with _time_limit(HANG_SECONDS):
            result = schedule(project)
    except SchedulerError:
        return
    except _Timeout as exc:  # pragma: no cover - guarded by the conformance tests
        raise AssertionError(f"schedule: HANG — {exc}") from exc

    for t in result.tasks:
        if t.early_start is None or t.late_start is None:
            continue
        assert t.late_start >= t.early_start, (
            f"{t.id}: late_start {t.late_start} precedes early_start {t.early_start} — "
            f"the late window is inverted (actual_start={t.actual_start}, "
            f"actual_finish={t.actual_finish}, duration={t.duration})"
        )
        if t.early_finish is None or t.late_finish is None:
            continue
        assert t.late_finish >= t.early_finish, (
            f"{t.id}: late_finish {t.late_finish} precedes early_finish "
            f"{t.early_finish} (actual_start={t.actual_start}, "
            f"actual_finish={t.actual_finish}, duration={t.duration})"
        )


#: #5076: an *open* milestone (1% complete — the percent scale is 0..100) whose
#: recorded ``actual_start`` is a Saturday on a Mon-Fri calendar. The engine lays it
#: out as a point on the recorded day, as every milestone keeps its verbatim date;
#: the property's oracle used to read it as one remaining working day.
_OPEN_MILESTONE_ON_SATURDAY_5076 = Project(
    id="p",
    name="p",
    start_date=_PLAUSIBLE_ANCHOR,
    calendar=Calendar(working_days=0b0011111),
    tasks=[
        Task(
            id="t0",
            name="t",
            duration=timedelta(0),
            percent_complete=1.0,
            actual_start=date(2027, 1, 23),  # Saturday
        )
    ],
)


@example(project=_OPEN_MILESTONE_ON_SATURDAY_5076)
@given(project=_plausible_projects())
def test_duration_walk_spends_only_working_days(project: Project) -> None:
    """A task's early window spans exactly its scheduled working-day duration.

    The companion to the ordering property above, asserting the *cause* rather
    than the symptom: ``duration`` counts working days, so the working days in
    ``[early_start, early_finish]`` must equal the duration the pass laid out — the
    full estimate for a not-started or completed task, the remaining portion for an
    in-progress one (ADR-0132 §3). Before #3963 a non-working ``actual_start`` was
    counted as work-day 1, so the window held one working day *fewer* than the
    duration and the task finished a working day early — a defect the ordering
    property only catches when it happens to invert the late window, and which
    propagates to ``ProjectForecastSnapshot`` (append-only) whether it does or not.

    Only network-scheduled tasks are checked. A task pinned by a recorded
    ``actual_finish`` (:func:`_pinned_placement`) deliberately spans whatever its
    actuals say — possibly out of sequence, possibly longer or shorter than its
    estimate — because actuals are truth (ADR-0136), so its window is not a
    statement about duration at all. A completed task with only a recorded
    ``actual_start`` is cut short at the data date when its full span would run past
    it, keeping that start, so it may hold fewer working days, ending exactly on that
    cap. An ``early_finish`` pushed out by an FF/SF constraint is likewise longer than
    the duration by design.
    """
    try:
        with _time_limit(HANG_SECONDS):
            result = schedule(project)
    except SchedulerError:
        return
    except _Timeout as exc:  # pragma: no cover - guarded by the conformance tests
        raise AssertionError(f"schedule: HANG — {exc}") from exc

    has_finish_constraint = {
        d.successor_id
        for d in project.dependencies
        if d.dep_type in (DependencyType.FF, DependencyType.SF)
    }
    cal = project.calendar
    for t in result.tasks:
        if t.early_start is None or t.early_finish is None:
            continue
        if t.actual_finish is not None or t.id in has_finish_constraint:
            continue
        duration_days = t.duration.days
        pct = t.percent_complete or 0.0
        if duration_days > 0 and 0 < pct < 100:
            # The exact decimal rule (#5034), not float math: the widened percent
            # draw lands on day boundaries where the two differ by a day. Within
            # 1e-9 days of a whole day it snaps to it; an open task keeps a day.
            # A zero-duration task is skipped, as ``_elapsed_working_days`` skips
            # it: it has no day to keep, and ``duration_days - 1`` is then -1, so
            # the cap below *added* a working day to an open milestone and the
            # oracle demanded a one-day window for a point (#5076).
            x = duration_days * Fraction(repr(pct)) / 100
            elapsed = round(x) if abs(x - round(x)) <= Fraction(1, 10**9) else math.floor(x)
            duration_days -= min(elapsed, duration_days - 1)
        if duration_days <= 0:
            # A milestone (or fully-burned remaining work) is a single pinned day.
            assert t.early_start == t.early_finish, f"{t.id}: zero-duration span is not a point"
            continue
        worked = sum(
            1
            for n in range((t.early_finish - t.early_start).days + 1)
            if cal.is_working_day(t.early_start + timedelta(days=n))
        )
        if (
            worked < duration_days
            and pct >= 100
            and t.actual_start is not None
            and project.status_date is not None
        ):
            # Completed work with only a recorded start is cut short at the data date,
            # keeping that start: the one sanctioned shortfall, and it must end on the
            # last working day on or before the data date, or on the start itself when no
            # working day lies between the two.
            cap = project.status_date
            while cap > t.actual_start and not cal.is_working_day(cap):
                cap -= timedelta(days=1)
            assert t.early_finish == cap, (
                f"{t.id}: completed window {t.early_start}..{t.early_finish} is short of "
                f"its duration but does not end on the data-date cap {cap}"
            )
            continue
        assert worked == duration_days, (
            f"{t.id}: early window {t.early_start}..{t.early_finish} holds {worked} "
            f"working days but the pass laid out {duration_days} "
            f"(actual_start={t.actual_start}, percent_complete={t.percent_complete})"
        )


def test_open_milestone_on_a_non_working_actual_start_is_a_point_5076() -> None:
    """The #5076 input, pinned on the engine rather than only on the property.

    A zero-duration task has no remaining work at any percent, so the forward pass
    places it as a single instant on its recorded ``actual_start`` — a Saturday
    here — and the late window and span coincide with it. Pinned so a future
    change to the remaining-work rule cannot start giving an open milestone a
    working day without failing a named test.
    """
    (t,) = schedule(_OPEN_MILESTONE_ON_SATURDAY_5076).tasks
    saturday = date(2027, 1, 23)
    assert (t.early_start, t.early_finish) == (saturday, saturday)
    assert (t.late_start, t.late_finish) == (saturday, saturday)
    assert t.scheduled_start == saturday


@st.composite
def _mutated_documents(draw: st.DrawFn) -> object:
    """A valid project document with at most one field replaced, dropped or added.

    Arbitrary JSON is almost never a project document, so ``from_json`` refused it at
    the first key and ``schedule()`` / ``monte_carlo()`` were never reached (0 of 200,
    #5471). A near-valid document gets past the top-level checks and fails, if at all,
    on the one field the mutation touched.
    """
    doc: dict[str, Any] = json.loads(draw(_plausible_projects()).to_json())
    where = draw(st.sampled_from(["none", "top", "task", "dependency"]))
    holder: dict[str, Any] = doc
    if where == "task" and doc.get("tasks"):
        holder = doc["tasks"][0]
    elif where == "dependency" and doc.get("dependencies"):
        holder = doc["dependencies"][0]
    elif where != "top":
        return doc
    key = draw(st.sampled_from(sorted(holder)) | st.text(max_size=6))
    if draw(st.booleans()) and key in holder:
        del holder[key]
    else:
        holder[key] = draw(_json_scalars)
    return doc


_FROM_JSON_ARGS: dict[str, Any] = {"value": _json_values | _mutated_documents()}


@given(**_FROM_JSON_ARGS)
def test_from_json_conforms(value: object) -> None:
    """Project.from_json on arbitrary JSON (including NaN/Infinity literals and
    malformed structures) raises only InvalidScheduleInput, or returns a Project
    that then schedules and simulates conformingly."""
    text = json.dumps(value, allow_nan=True)

    def _roundtrip() -> None:
        project = Project.from_json(text)
        schedule(project)
        monte_carlo(project, runs=12, seed=3, max_runs=None, max_tasks=None)

    _assert_conforms("from_json", _roundtrip)


@given(
    edges=st.lists(st.tuples(_ids, _ids), max_size=20)
    | st.lists(st.tuples(_ids, _ids, _ids), max_size=5)  # wrong arity
    | st.none(),
    children_map=st.none() | st.dictionaries(_ids, st.lists(_ids, max_size=4), max_size=6),
)
def test_find_cycle_conforms(edges: object, children_map: object) -> None:
    """find_cycle on well-formed and malformed edge/children inputs raises only
    InvalidScheduleInput or returns a CycleCheck."""
    _assert_conforms("find_cycle", lambda: find_cycle(edges, children_map))  # type: ignore[arg-type]


_children_maps = st.dictionaries(_ids, st.lists(_ids, max_size=5), max_size=6)


@given(project=_projects(), children_map=_children_maps)
def test_expand_summary_conforms(project: Project, children_map: dict[str, list[str]]) -> None:
    """expand_summary_dependencies on a fuzzed graph + children_map raises only
    InvalidScheduleInput (e.g. the cross-product cap) or returns an expansion."""
    _assert_conforms(
        "expand_summary_dependencies",
        lambda: expand_summary_dependencies(project.tasks, project.dependencies, children_map),
    )


# A baseline result with milestones (zero-duration tasks), so a derivation against a
# drifted project reaches the milestone replay rather than the O(degree) shortcut.
_BASELINE_IDS = [f"t{i}" for i in range(4)]
_BASELINE = Project(
    id="base",
    name="base",
    start_date=date(2026, 3, 2),
    tasks=[
        Task(id=tid, name=tid, duration=timedelta(days=0 if i % 2 else 2))
        for i, tid in enumerate(_BASELINE_IDS)
    ],
    dependencies=[
        Dependency(predecessor_id=a, successor_id=b, dep_type=DependencyType.FS)
        for a, b in pairwise(_BASELINE_IDS)
    ],
    calendar=Calendar(working_days=0b0011111),
)
_BASELINE_RESULT = schedule(_BASELINE)


def _foreign_milestone_project(successor_id: str) -> Project:
    """``_BASELINE`` plus a milestone whose successor ``_BASELINE_RESULT`` has no row for.

    The successor is not a dependency of the queried ``t0``: the milestone replay used to
    leak its id (#5518), and now the id comparison refuses the result first (#5025).
    """
    return Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        tasks=[
            *_BASELINE.tasks,
            Task(id="m", name="m", duration=timedelta(0)),
            Task(id=successor_id, name=successor_id, duration=timedelta(0)),
        ],
        dependencies=[
            *_BASELINE.dependencies,
            Dependency(predecessor_id="m", successor_id=successor_id),
        ],
        calendar=Calendar(working_days=0b0011111),
    )


def _malformed_derive_project(kind: str) -> Project:
    """A project whose container schedule() refuses, built past the dataclass (#4837)."""
    project = Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        tasks=[Task(id="t0", name="t0", duration=timedelta(days=2))],
        dependencies=[],
    )
    if kind == "tuple_tasks":
        project.tasks = tuple(project.tasks)  # type: ignore[assignment]
    else:
        project.tasks[0].duration = 2  # type: ignore[assignment]
    return project


def _relabeled_baseline(project: Project) -> ScheduleResult:
    """``_BASELINE_RESULT``'s dates under ``project``'s id, task ids and task inputs.

    derive_value refuses a result whose id, task ids or task inputs differ (#5025), so
    only this form still reaches the derivation with dates that are not the project's.
    """
    dated = {row.id: row for row in _BASELINE_RESULT.tasks}
    spare = _BASELINE_RESULT.tasks[-1]
    rows = [
        dataclasses.replace(
            dated.get(t.id, spare) if isinstance(t.id, str) else spare,
            id=t.id,
            **{n: getattr(t, n) for n in _ROW_INPUTS},
        )
        for t in project.tasks
        if isinstance(t, Task)
    ]
    return dataclasses.replace(_BASELINE_RESULT, project_id=project.id, tasks=rows)


_DERIVE_ARGS: dict[str, Any] = {
    "project": _projects() | st.deferred(lambda: _plausible_projects()),
    "task_id": st.sampled_from(_BASELINE_IDS) | _ids,
    "quantity": st.sampled_from(list(Quantity)),
}


# #5518: a milestone elsewhere in the project has a successor the result never
# scheduled. Both ids the nightly leaked as a bare KeyError.
@example(project=_foreign_milestone_project("join"), task_id="t0", quantity=Quantity.EARLY_START)
@example(project=_foreign_milestone_project("t4"), task_id="t0", quantity=Quantity.FREE_FLOAT)
@example(
    project=Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        tasks=_BASELINE.tasks,
        dependencies=[
            *_BASELINE.dependencies,
            Dependency(predecessor_id="t3", successor_id="t0", dep_type=DependencyType.FS),
        ],
        calendar=Calendar(working_days=0b0011111),
    ),
    task_id="t1",
    quantity=Quantity.EARLY_START,
)
@example(
    project=Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        tasks=_BASELINE.tasks,
        dependencies=[Dependency(predecessor_id="zzz", successor_id="t1")],
        calendar=Calendar(working_days=0b0011111),
    ),
    task_id="t1",
    quantity=Quantity.LATE_FINISH,
)
@example(
    project=Project(
        id="p",
        name="p",
        start_date=date(2000, 1, 1),
        tasks=[Task(id="t0", name="t0", duration=timedelta(0), percent_complete=float("nan"))],
        dependencies=[],
        calendar=Calendar(working_days=1, hours_per_day=0.0),
    ),
    task_id="t0",
    quantity=Quantity.EARLY_START,
)  # #4836: NaN percent_complete reached the replay unvalidated
@example(
    project=Project(
        id="p",
        name="p",
        start_date=date(2026, 3, 2),
        tasks=[Task(id="t0", name="t0", duration=timedelta(days=2), percent_complete=float("nan"))],
        dependencies=[],
    ),
    task_id="t0",
    quantity=Quantity.EARLY_START,
)  # #4837: no zero-duration task, so the replay never validated it
@example(
    project=_malformed_derive_project("tuple_tasks"), task_id="t0", quantity=Quantity.EARLY_START
)  # #4837: a non-list tasks read before any validation
@example(
    project=_malformed_derive_project("int_duration"), task_id="t0", quantity=Quantity.EARLY_START
)  # #4837: a non-timedelta duration read before any validation
@given(**_DERIVE_ARGS)
def test_derive_value_with_result_conforms(
    project: Project, task_id: str, quantity: Quantity
) -> None:
    """derive_value(project, ..., result=<result computed for another project>) raises
    only a SchedulerError. A caller-supplied ``result`` skips the schedule() that would
    validate ``project``, so a project that has drifted from it (a dependency on an
    unknown task, a new cycle) used to leak a bare KeyError or sort error."""
    _assert_conforms(
        "derive_value(result=...)",
        lambda: derive_value(project, task_id, quantity, result=_relabeled_baseline(project)),
    )
    # The same result as it is: refused as another project's (#5025).
    _assert_conforms(
        "derive_value(foreign result)",
        lambda: derive_value(project, task_id, quantity, result=_BASELINE_RESULT),
    )


_junk_knobs = st.one_of(
    st.none(),
    st.booleans(),
    st.integers(min_value=-5, max_value=50),
    st.floats(allow_nan=True, allow_infinity=True),
    st.text(max_size=3),
    st.lists(st.integers(), max_size=2),
)

# A large space of values every knob accepts. The accepted values inside ``_junk_knobs``
# are a few dozen, which Hypothesis uses up well before the deep profile's 50000
# examples and then draws only refused ones: 204 calls succeeded (#5518). ``flatmap``
# keeps the two halves even; ``one_of`` would flatten the junk branches beside this one.
_valid_knobs = st.integers(min_value=1_000, max_value=2**62)
_knob_values = st.booleans().flatmap(lambda valid: _valid_knobs if valid else _junk_knobs)

_KNOBS = ["sensitivity_cap", "max_runs", "max_tasks", "max_lag_delta_cells", "max_index_cells"]

# Which knobs reached a successful call in the current run; the floor below reads it.
_KNOBS_ACCEPTED: set[str] = set()


@given(knob=st.sampled_from(_KNOBS), value=_knob_values)
def test_monte_carlo_knobs_conform(knob: str, value: object) -> None:
    """monte_carlo's own cap parameters raise only a SchedulerError for any value.

    One junk knob per example, the rest left at their defaults: with all five junk at
    once ``max_runs`` was refused first and the other four were never read (#5471).
    """
    _assert_conforms(
        "monte_carlo(knobs)",
        lambda: monte_carlo(_BASELINE, runs=8, seed=1, **{knob: value}),  # type: ignore[arg-type]
        on_return=lambda _: _KNOBS_ACCEPTED.add(knob),
    )


def _edge(p: Percentile) -> tuple[date, bool]:
    """A percentile as an orderable working-time reading: the start of a day precedes its end."""
    return (p.date, not p.at_day_start)


def _check_targets(project: Project, runs: int) -> None:
    """The opt-in targets output (#4135) against a default run of the same seed."""
    try:
        with _time_limit(HANG_SECONDS):
            base = monte_carlo(project, runs=runs, seed=7, max_runs=None, max_tasks=None)
            ids = [t.id for t in project.tasks][:MC_TARGET_CAP]
            mc = monte_carlo(
                project,
                runs=runs,
                seed=7,
                max_runs=None,
                max_tasks=None,
                targets=ids,
            )
    except SchedulerError:
        return
    except _Timeout as exc:  # pragma: no cover - guarded by the conformance tests
        raise AssertionError(f"monte_carlo targets: HANG — {exc}") from exc
    # The option does not consume the RNG or moves the project reading or the tornado.
    assert mc.percentiles == base.percentiles
    assert mc.distribution == base.distribution
    assert [(s.task_id, s.index) for s in mc.sensitivity] == [
        (s.task_id, s.index) for s in base.sensitivity
    ]
    assert mc.targets is not None and list(mc.targets) == ids
    for tid, forecast in mc.targets.items():
        for q in (50, 80, 95):
            assert _edge(forecast.percentiles[q]) <= _edge(mc.percentiles[q]), (
                f"target {tid} P{q} {forecast.percentiles[q]} is later than the "
                f"project's {mc.percentiles[q]}"
            )
        assert len(forecast.distribution) == runs
        # The percentiles above are capped at the project's, so they cannot show a
        # target that really runs past it. The per-run days are not capped: each is
        # at or before its run's project finish, so the sorted lists compare in order.
        late = [
            (t, p) for t, p in zip(forecast.distribution, mc.distribution, strict=True) if t > p
        ]
        assert not late, f"target {tid} runs end after the project's: {late[:3]}"


@given(project=_plausible_projects() | _plausible_projects(per_task_calendars=True))
def test_targets_never_later_than_project_and_change_nothing_else(project: Project) -> None:
    """Every target is at or before the project at each level; the default reading is unchanged.

    The project finish is the per-run maximum over every column, so the order
    statistic of any one column cannot exceed it (#4135). Asking for targets must
    not touch the RNG stream: P50/P80/P95, the
    distribution and the tornado ranking are compared exactly with a default run.
    """
    _check_targets(project, runs=24)


@example(project=_sf_prestart_weekend_milestone_5261())
@example(project=_cross_calendar_finish_link_4639(DependencyType.SF))  # #4639 SF+0
@example(project=_cross_calendar_finish_link_4639(DependencyType.FF))  # #4639 FF+0
@given(project=_per_task_calendar_projects())
def test_zero_variance_target_equals_its_cpm_early_finish(project: Project) -> None:
    """With no estimates every target's P50 == P80 == P95 == its own ``early_finish`` (#4135).

    Drawn over per-task calendars, so a target off the project calendar is read
    through its own working week, re-expressed on the shared ruler.
    """
    try:
        with _time_limit(HANG_SECONDS):
            cpm = schedule(project)
            ids = [t.id for t in project.tasks][:MC_TARGET_CAP]
            mc = monte_carlo(project, runs=8, seed=3, max_runs=None, max_tasks=None, targets=ids)
    except SchedulerError:
        return
    except _Timeout as exc:  # pragma: no cover - guarded by the conformance tests
        raise AssertionError(f"monte_carlo targets: HANG — {exc}") from exc
    assert mc.targets is not None
    by_id = {t.id: t for t in cpm.tasks}
    for tid, forecast in mc.targets.items():
        expected = by_id[tid].early_finish
        assert forecast.p50 == forecast.p80 == forecast.p95 == expected, (
            f"target {tid}: {forecast.p50}/{forecast.p80}/{forecast.p95} != CPM {expected}"
        )


@pytest.mark.parametrize(
    "fixture",
    sorted(
        p
        for p in (
            Path(__file__).resolve().parent.parent.parent / "wasm-scheduler" / "fixtures"
        ).glob("*.json")
        if p.name != "PROVENANCE.json"
    ),
    ids=lambda p: p.stem,
)
def test_targets_invariant_over_the_conformance_corpus(fixture: Path) -> None:
    """The #4135 target invariant and the no-RNG property on every shared fixture."""
    project = Project.from_dict(json.loads(fixture.read_text()))
    _check_targets(project, runs=64)


# --- Acceptance-rate floors (#5471) ------------------------------------------
#
# Each property above passes whenever a call is refused, so it can pass while no call
# ever succeeds (the four properties this section guards did, on every draw). Each
# floor runs its property itself and reads that run's tally: ``_REACH`` is per process,
# so under ``pytest -n`` a floor that relied on another test having run here skipped.
#
# A floor is an acceptance rate, not a search, so it draws a fixed, seeded sample. At the
# deep count each was a second random search of the same property, which the shard has no
# time for; the property keeps its own full count. The sample skips the ``@example``
# cases, so a pinned success cannot hold up a generator that no longer reaches the engine.


def _sampled(prop: Callable[..., None], strategies: dict[str, Any]) -> Callable[[], None]:
    """A second property over ``prop``'s body and strategies with its own sample size.

    Settings belong to the function ``@given`` returns, so this builds a new one and
    leaves ``prop``, and therefore its search depth, untouched.
    """
    run = given(**strategies)(prop.hypothesis.inner_test)  # type: ignore[attr-defined]
    sample = settings(max_examples=fixed_sample(200), derandomize=True, database=None)
    return sample(run)  # type: ignore[no-any-return]


_sampled_direct = _sampled(test_direct_object_api_conforms, _DIRECT_ARGS)

_REACH_FLOORS: dict[str, tuple[Callable[[], None], float]] = {
    "schedule": (_sampled_direct, 0.05),
    "monte_carlo": (_sampled_direct, 0.05),
    # The one floor that stays at the profile's count: it also requires every knob to
    # be accepted, and its old finite value pool ran dry only at the deep count (#5518),
    # which a small sample cannot see. It costs about 20 s there.
    "monte_carlo(knobs)": (test_monte_carlo_knobs_conform, 0.05),
    "derive_value(result=...)": (
        _sampled(test_derive_value_with_result_conforms, _DERIVE_ARGS),
        0.05,
    ),
    "from_json": (_sampled(test_from_json_conforms, _FROM_JSON_ARGS), 0.05),
}


@pytest.mark.parametrize("label", sorted(_REACH_FLOORS))
def test_zz_the_property_reaches_a_successful_engine_call(label: str) -> None:
    run_property, floor = _REACH_FLOORS[label]
    _REACH.pop(label, None)
    _KNOBS_ACCEPTED.clear()
    run_property()
    calls, accepted = _REACH[label]
    print(f"{label}: {accepted}/{calls}")
    assert accepted / calls >= floor, (
        f"{label}: only {accepted} of {calls} calls succeeded; the generator is refused "
        "before the engine, so the property cannot see a defect past the first validators"
    )
    if label == "monte_carlo(knobs)":
        assert set(_KNOBS) == _KNOBS_ACCEPTED, "a knob never reached the engine"
