"""Criticality index, schedule sensitivity index and cruciality (#4134).

"Critical in a run" means a slip of the task moves that run's project finish. The oracle
for it is :func:`schedule` itself: a run whose durations are whole days is a deterministic
project, and its ``is_critical`` is the answer. The one place the two read a run
differently, a milestone shown at the start of the finish day, is pinned here too.
"""

from __future__ import annotations

import copy
import math
import random
from datetime import date, timedelta

import numpy as np
import pytest

import trueppm_scheduler.engine.montecarlo.run as mc_run
import trueppm_scheduler.engine.montecarlo.sampling as mc_sampling
from trueppm_scheduler import (
    Calendar,
    DeliveryMode,
    Dependency,
    DependencyType,
    MonteCarloResult,
    Project,
    SimulationTimeExceeded,
    Task,
    TaskSensitivity,
    monte_carlo,
    schedule,
)
from trueppm_scheduler.engine import MC_SENSITIVITY_SUBSAMPLE
from trueppm_scheduler.engine.montecarlo.criticality import _CriticalityCollector

START = date(2026, 3, 2)  # a Monday
FS, SS, FF, SF = (
    DependencyType.FS,
    DependencyType.SS,
    DependencyType.FF,
    DependencyType.SF,
)


def _days(n: int) -> timedelta:
    return timedelta(days=n)


def _task(tid: str, days: int, pert: tuple[int, int, int] | None = None, **kw: object) -> Task:
    if pert is not None:
        kw.update(
            optimistic_duration=_days(pert[0]),
            most_likely_duration=_days(pert[1]),
            pessimistic_duration=_days(pert[2]),
        )
    return Task(id=tid, name=tid, duration=_days(days), **kw)  # type: ignore[arg-type]


def _dep(pred: str, succ: str, kind: DependencyType = FS, lag: int = 0) -> Dependency:
    return Dependency(predecessor_id=pred, successor_id=succ, dep_type=kind, lag=_days(lag))


def _project(tasks: list[Task], deps: list[Dependency], **kw: object) -> Project:
    return Project(
        id="p",
        name="p",
        start_date=START,
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(),
        **kw,  # type: ignore[arg-type]
    )


def _beta_tail(o: float, m: float, p: float, at: float) -> float:
    """P(X > at) for the engine's documented PERT-Beta, integrated here on its own.

    Method of moments: mean ``(o + 4m + p) / 6`` and deviation ``(p - o) / 6`` on [o, p].
    """
    mean = (o + 4 * m + p) / 6
    mu, var = (mean - o) / (p - o), (1 / 6) ** 2
    k = mu * (1 - mu) / var - 1
    a, b = mu * k, (1 - mu) * k
    x = np.linspace((at - o) / (p - o), 1.0, 400_001)
    x = (x[:-1] + x[1:]) / 2
    log_norm = math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b)
    pdf = np.exp(log_norm + (a - 1) * np.log(x) + (b - 1) * np.log1p(-x))
    return float(pdf.sum() * (1 - (at - o) / (p - o)) / len(x))


# --- The known answer -------------------------------------------------------------------


def _two_branches() -> Project:
    # A varies over 10..22 days; B is always 13. Whichever is longer drives J.
    return _project(
        [_task("A", 10, (10, 14, 22)), _task("B", 13), _task("J", 2)],
        [_dep("A", "J"), _dep("B", "J")],
    )


@pytest.mark.parametrize("seed", [1, 4134, 90210])
def test_criticality_index_matches_the_closed_form(seed: int) -> None:
    """A is critical exactly when it outlasts B, whose probability the Beta gives."""
    p = _beta_tail(10, 14, 22, 13)
    assert 0.6 < p < 0.8  # the network the issue asks for: about 70%
    runs = MC_SENSITIVITY_SUBSAMPLE
    mc = monte_carlo(_two_branches(), runs=runs, seed=seed)
    standard_error = math.sqrt(p * (1 - p) / runs)
    ci = mc.criticality_index
    assert ci["A"] == pytest.approx(p, abs=4 * standard_error)
    # Continuous draws never tie, so exactly one branch drives each run.
    assert ci["A"] + ci["B"] == 1.0
    assert ci["J"] == 1.0


def test_the_three_measures_follow_from_the_samples() -> None:
    """SSI and cruciality, recomputed from the returned matrices."""
    mc = monte_carlo(_two_branches(), runs=1_500, seed=7, return_samples=True)
    assert mc.samples is not None
    drawn = mc.samples.durations[:, mc.samples.task_ids.index("A")].astype(float)
    finish = np.maximum(drawn, 13.0) + 2.0
    critical = drawn > 13.0
    (row,) = mc.sensitivity
    assert row.criticality_index == mc.criticality_index["A"] == critical.mean()
    assert row.ssi == pytest.approx(critical.mean() * drawn.std() / finish.std(), rel=1e-5)
    # Where A is critical the finish is A plus a constant: a perfect rank correlation.
    assert row.cruciality == pytest.approx(1.0)
    assert row.index < 1.0


def test_a_task_critical_in_every_run_has_its_index_as_cruciality() -> None:
    mc = monte_carlo(
        _project([_task("A", 3, (3, 5, 9)), _task("B", 4, (4, 6, 14))], [_dep("A", "B")]),
        runs=800,
        seed=3,
    )
    assert {s.task_id for s in mc.sensitivity} == {"A", "B"}
    for row in mc.sensitivity:
        assert row.criticality_index == 1.0
        assert row.cruciality == row.index


def test_cruciality_needs_enough_critical_runs() -> None:
    """Two runs always correlate perfectly, so a rarely critical task reports none."""
    project = _project(
        [_task("A", 2, (2, 3, 16)), _task("B", 13), _task("J", 1)],
        [_dep("A", "J"), _dep("B", "J")],
    )
    mc = monte_carlo(project, runs=2_000, seed=11)
    (row,) = mc.sensitivity
    assert row.criticality_index is not None
    assert 0 < row.criticality_index * 2_000 < 30
    assert row.cruciality is None
    assert row.ssi is not None and row.ssi > 0


# --- One outcome: the deterministic answer ----------------------------------------------


def _random_project(
    seed: int, *, milestones: bool, estimates: bool, progress: bool = False
) -> Project:
    """A small network over every link type, lags both ways, SNETs and two calendars."""
    r = random.Random(seed)
    n = r.randint(3, 8)
    tasks = []
    for i in range(n):
        days = 0 if milestones and r.random() < 0.3 else r.randint(1, 6)
        pert = (days, days + 2, days + 7) if estimates and days and r.random() < 0.6 else None
        kw: dict[str, object] = {}
        if r.random() < 0.3:
            kw["calendar_id"] = r.choice(["five", "seven"])
        if r.random() < 0.25:
            kw["planned_start"] = START + _days(r.randint(0, 12))
        if progress and days and pert is None and r.random() < 0.35:
            kw["percent_complete"] = r.choice([30.0, 50.0, 100.0])
            if r.random() < 0.7:
                kw["actual_start"] = START + _days(r.randint(0, 6))
        tasks.append(_task(f"t{i}", days, pert, **kw))
    deps = [
        _dep(f"t{i}", f"t{j}", r.choice([FS, FS, SS, FF, SF]), r.choice([0, 0, 1, 2, 3, -1, -2]))
        for j in range(1, n)
        for i in r.sample(range(j), min(j, r.randint(0, 2)))
    ]
    kw = {"calendars": {"five": Calendar(), "seven": Calendar(working_days=127)}}
    if progress:
        kw["status_date"] = START + _days(5)  # type: ignore[assignment]
    return _project(tasks, deps, **kw)


@pytest.mark.parametrize("milestones", [False, True])
@pytest.mark.parametrize("progress", [False, True])
def test_a_deterministic_project_reports_is_critical(milestones: bool, progress: bool) -> None:
    seen = set()
    for seed in range(120):
        project = _random_project(seed, milestones=milestones, estimates=False, progress=progress)
        planned = {
            t.id: float(t.is_critical)
            for t in schedule(project).tasks
            if (t.percent_complete or 0.0) < 100.0
        }
        assert monte_carlo(project, runs=5, seed=1).criticality_index == planned, seed
        seen.update(planned.values())
    assert seen == {0.0, 1.0}


def test_estimates_equal_to_the_plan_are_still_one_outcome() -> None:
    project = _project(
        [_task("A", 5, (5, 5, 5)), _task("B", 2, (2, 2, 2)), _task("J", 0)],
        [_dep("A", "J"), _dep("B", "J")],
    )
    assert monte_carlo(project, runs=50, seed=1).criticality_index == {
        "A": 1.0,
        "B": 0.0,
        "J": 1.0,
    }


def test_estimates_that_only_move_the_plan_are_simulated() -> None:
    """Every run is 9 days of B, not the plan's 2, so the plan's critical path is not it."""
    project = _project([_task("A", 5), _task("B", 2, (9, 9, 9))], [])
    assert {t.id for t in schedule(project).tasks if t.is_critical} == {"A"}
    assert monte_carlo(project, runs=50, seed=1).criticality_index == {"A": 0.0, "B": 1.0}


# --- Many outcomes: each whole-day run is a deterministic project -------------------------


def _run_matrix(
    monkeypatch: pytest.MonkeyPatch, project: Project, runs: int, seed: int
) -> tuple[MonteCarloResult, _CriticalityCollector]:
    """Simulate with the vectorized pass forced on; return its collector too."""
    made: list[_CriticalityCollector] = []

    class Recorded(_CriticalityCollector):
        def index(self) -> dict[str, float]:
            made.append(self)
            return super().index()

    monkeypatch.setattr(mc_run, "_CriticalityCollector", Recorded)
    monkeypatch.setattr(mc_run, "_single_outcome_criticality", lambda *a, **k: None)
    mc = monte_carlo(project, runs=runs, seed=seed, return_samples=True)
    return mc, made[0]


def _disagreements(
    monkeypatch: pytest.MonkeyPatch, *, milestones: bool, progress: bool
) -> tuple[list[tuple[bool, bool]], set[bool]]:
    """``(simulated, planned)`` of every task and run where the two differ."""
    sample = mc_run._sample_duration_matrix
    monkeypatch.setattr(mc_run, "_sample_duration_matrix", lambda *a, **k: np.rint(sample(*a, **k)))
    out = []
    seen = set()
    for seed in range(90):
        project = _random_project(seed, milestones=milestones, estimates=True, progress=progress)
        mc, collector = _run_matrix(monkeypatch, project, 8, seed)
        assert mc.samples is not None
        for run in range(8):
            as_run = copy.copy(project)
            as_run.tasks = []
            for task in project.tasks:
                drawn = copy.copy(task)
                if task.optimistic_duration is not None:
                    col = mc.samples.task_ids.index(task.id)
                    drawn.duration = _days(int(mc.samples.durations[run, col]))
                    drawn.optimistic_duration = None
                    drawn.most_likely_duration = None
                    drawn.pessimistic_duration = None
                as_run.tasks.append(drawn)
            for task in schedule(as_run).tasks:
                simulated = bool(collector.matrix[run, mc.samples.task_ids.index(task.id)])
                seen.add(simulated)
                if simulated != task.is_critical:
                    out.append((simulated, task.is_critical))
    return out, seen


@pytest.mark.parametrize("progress", [False, True])
def test_every_run_agrees_with_schedule(monkeypatch: pytest.MonkeyPatch, progress: bool) -> None:
    """All four link types, lags across weekends, two working weeks, SNETs and progress."""
    differ, seen = _disagreements(monkeypatch, milestones=False, progress=progress)
    assert seen == {True, False}
    assert differ == []


def test_with_milestones_only_the_shown_day_rule_differs(monkeypatch: pytest.MonkeyPatch) -> None:
    """The simulation compares finishes in working time, ``schedule()`` by the shown day.

    A milestone at the start of the finish day could move to the end of that day without
    moving the finish in working time, though it would be shown a day later. So the
    simulated reading may be the looser one, never the stricter.
    """
    differ, _seen = _disagreements(monkeypatch, milestones=True, progress=False)
    assert set(differ) <= {(False, True)}
    assert len(differ) < 60  # of about 4,000 task runs


def test_a_lag_that_jumps_a_weekend_makes_a_task_critical_behind_a_slack_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One day's slip of A moves S by three, more than the float S has.

    Following links that bind from a critical successor would call A slack, because S is.
    """
    project = _project(
        [_task("A", 5), _task("S", 1), _task("B", 9)],
        [_dep("A", "S", FS, 3)],
    )
    # A ends Friday and S starts Tuesday; were A to end Monday, S would start Friday,
    # past B's Thursday finish.
    floats = {t.id: t.total_float for t in schedule(project).tasks}
    assert floats == {"A": _days(0), "S": _days(2), "B": _days(0)}
    mc, _collector = _run_matrix(monkeypatch, project, 4, 1)
    assert mc.criticality_index == {"A": 1.0, "S": 0.0, "B": 1.0}


def _as_planned(monkeypatch: pytest.MonkeyPatch, project: Project) -> dict[str, float]:
    """The vectorized index of a deterministic project, checked against ``schedule()``."""
    mc, _collector = _run_matrix(monkeypatch, project, 3, 1)
    planned = {t.id: float(t.is_critical) for t in schedule(project).tasks}
    assert mc.criticality_index == planned
    return planned


def test_remaining_work_does_not_move_a_link_from_a_recorded_start(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """S starts ten days after A began, whatever A still has to do (#4523)."""
    project = _project(
        [_task("A", 10, percent_complete=50.0, actual_start=START), _task("S", 10)],
        [_dep("A", "S", SS, 10)],
        status_date=START + _days(2),
    )
    assert _as_planned(monkeypatch, project) == {"A": 0.0, "S": 1.0}


def test_an_instant_may_sit_anywhere_in_the_weekend_its_finish_link_skips(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """M, on a seven-day week, holds W's Friday finish until the Monday after it."""
    project = _project(
        [
            _task("P", 5),
            _task("M", 0, calendar_id="seven"),
            _task("W", 5),
            _task("X", 1),
        ],
        [_dep("P", "M"), _dep("M", "W", FF), _dep("W", "X")],
        calendars={"seven": Calendar(working_days=127)},
    )
    assert _as_planned(monkeypatch, project) == {"P": 1.0, "M": 0.0, "W": 1.0, "X": 1.0}


def test_a_part_day_slip_moves_the_finish_exactly_where_a_task_is_critical(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The definition itself, on continuous draws: hold one task back and look.

    Each task of each run is started a thousandth of a day late, by its floor, and the
    run's finish is compared. This is independent of the backward pass, and covers what
    whole-day runs cannot: how a link carries a part of a day. A task that starts at the
    opening of a day slips by whole days (its float is counted that way), so there a
    critical task may absorb the thousandth, and one that is not may move the finish for
    it but not for a day.
    """
    starts: dict[str, float] = {}
    finish: list[float] = []
    held: dict[str, float] = {}
    forward = mc_run._mc_forward_pass
    tornado = mc_run._duration_sensitivity

    def held_forward(**kw: object) -> object:
        floors = dict(kw["es_floor"])  # type: ignore[call-overload]
        out = forward(**{**kw, "es_floor": {**floors, **held}})  # type: ignore[arg-type]
        if not held:
            starts.update(zip(kw["topo_order"], out[0][0].tolist(), strict=True))  # type: ignore[call-overload]
        return out

    def seen_finish(column: object, offsets: np.ndarray, *rest: object, **kw: object) -> object:
        finish.append(float(offsets[0]))
        return tornado(column, offsets, *rest, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(mc_run, "_mc_forward_pass", held_forward)
    monkeypatch.setattr(mc_run, "_duration_sensitivity", seen_finish)
    outcomes = set()
    for seed in range(600):
        project = _random_project(seed, milestones=False, estimates=True)
        held.clear()
        starts.clear()
        with monkeypatch.context() as m:
            mc, _collector = _run_matrix(m, project, 1, seed)
        base = finish[-1]
        for tid, start in dict(starts).items():
            moves = {}
            for slip in (1e-3, 1.0):
                held.clear()
                held[tid] = start + slip
                monte_carlo(project, runs=1, seed=seed)
                moves[slip] = finish[-1] > base + 1e-6
            critical = mc.criticality_index[tid] == 1.0
            whole = abs(start - round(start)) < 1e-6
            outcomes.add((moves[1e-3], critical, whole))
            if not whole:
                assert critical == moves[1e-3], (seed, tid)
            elif moves[1e-3] and not critical:
                assert not moves[1.0], (seed, tid)
    assert {(True, True, False), (False, False, False)} <= outcomes


# --- What does not count -----------------------------------------------------------------


@pytest.mark.parametrize("estimated", [False, True])
def test_a_deadline_does_not_make_a_task_critical(estimated: bool) -> None:
    """Critical here means driving the finish: a missed deadline is not that (ADR-1763)."""

    def build(deadline: date | None) -> Project:
        return _project(
            [
                _task("Long", 20, (20, 22, 30) if estimated else None),
                _task("Late", 5, planned_finish=deadline),
            ],
            [],
        )

    missed = build(START + _days(1))
    late = next(t for t in schedule(missed).tasks if t.id == "Late")
    assert late.is_critical and late.total_float is not None and late.total_float < _days(0)
    mc = monte_carlo(missed, runs=300, seed=2)
    assert mc.criticality_index == {"Long": 1.0, "Late": 0.0}
    assert mc == monte_carlo(build(None), runs=300, seed=2)


def test_completed_tasks_are_left_out_and_milestones_kept() -> None:
    project = _project(
        [
            _task("Done", 3, (3, 4, 9), percent_complete=100.0, actual_finish=START + _days(2)),
            _task("A", 5, (5, 6, 9)),
            _task("M", 0),
        ],
        [_dep("Done", "A"), _dep("A", "M")],
    )
    mc = monte_carlo(project, runs=200, seed=2)
    assert mc.criticality_index == {"A": 1.0, "M": 1.0}
    assert [s.task_id for s in mc.sensitivity] == ["A"]


# --- What it must not change --------------------------------------------------------------


def test_the_measures_move_no_other_output(monkeypatch: pytest.MonkeyPatch) -> None:
    """Same percentiles, distribution and ranking with the pass on and off."""
    for seed in range(12):
        project = _random_project(seed, milestones=True, estimates=True)
        with_measures = monte_carlo(project, runs=400, seed=seed).to_dict()
        with monkeypatch.context() as m:
            m.setattr(_CriticalityCollector, "add", lambda self, *a: self.instants.clear())
            without = monte_carlo(project, runs=400, seed=seed).to_dict()
        for out in (with_measures, without):
            out.pop("criticality_index")
            out["sensitivity"] = [(s["task_id"], s["index"]) for s in out["sensitivity"]]
        assert with_measures == without


def test_the_membership_matrix_is_one_byte_a_cell(monkeypatch: pytest.MonkeyPatch) -> None:
    """Booleans over the tornado's runs only, never a fourth float64 matrix (#3824)."""
    _mc, collector = _run_matrix(monkeypatch, _two_branches(), 5_000, 1)
    assert collector.matrix.dtype == np.bool_
    assert collector.matrix.shape == (MC_SENSITIVITY_SUBSAMPLE, 3)
    assert collector.matrix.nbytes == MC_SENSITIVITY_SUBSAMPLE * 3
    assert collector.instants == []


def test_chunking_does_not_change_the_index(monkeypatch: pytest.MonkeyPatch) -> None:
    for seed in range(8):
        project = _random_project(seed, milestones=True, estimates=True)
        whole = monte_carlo(project, runs=60, seed=seed)
        with monkeypatch.context() as m:
            m.setattr(mc_run, "_MC_FORWARD_CHUNK_CELLS", 1)
            m.setattr(mc_run, "_MC_SAMPLED_MATRIX_CELLS", 1)
            assert monte_carlo(project, runs=60, seed=seed) == whole


def test_shared_capacity_projects_carry_the_index() -> None:
    project = _project(
        [
            _task("S1", 5, delivery_mode=DeliveryMode.SCRUM, story_points=20),
            _task("W", 2, (2, 3, 6)),
        ],
        [_dep("S1", "W")],
        velocity_samples=[8, 10, 14],
        sprint_length_days=10,
    )
    mc = monte_carlo(project, runs=300, seed=5)
    assert mc.criticality_index == {"S1": 1.0, "W": 1.0}


def test_the_deadline_stops_the_measures_between_entries(monkeypatch: pytest.MonkeyPatch) -> None:
    """The measures are computed per ranked task, so the budget is checked inside that loop."""
    clock = [1000.0]
    monkeypatch.setattr(mc_run.time, "monotonic", lambda: clock[0])
    measure = mc_sampling._with_criticality
    measured: list[str] = []

    def slow(entry: TaskSensitivity, *args: object) -> TaskSensitivity:
        measured.append(entry.task_id)
        clock[0] = 2000.0
        return measure(entry, *args)  # type: ignore[arg-type]

    monkeypatch.setattr(mc_sampling, "_with_criticality", slow)
    project = _project([_task(f"t{i}", 2, (1, 2, 5)) for i in range(300)], [])
    with pytest.raises(SimulationTimeExceeded):
        monte_carlo(project, runs=20, seed=1, sensitivity_cap=300, deadline=1030.0)
    assert len(measured) == 256


def test_an_entry_built_without_the_measures_reads_none() -> None:
    row = TaskSensitivity(task_id="a", index=0.5)
    assert (row.criticality_index, row.ssi, row.cruciality) == (None, None, None)
    assert list(row.to_dict()) == ["task_id", "index", "criticality_index", "ssi", "cruciality"]
