"""Monte Carlo's forward pass runs over row chunks and is exact under any chunk size (#3824).

The chunk size is a memory knob, never a modeling one: every seeded output —
P50/P80/P95, their day-edge readings, the full distribution and the sensitivity
tornado — must be byte-identical whether the pass runs over every run at once or
one run at a time. These tests pin that by forcing a one-run chunk and comparing
against a pass with a chunk larger than any project here.

The one-run side also replays the sampled-duration matrix a row block at a time
instead of holding it (:class:`_SampledDurations`), so the same comparisons pin the
replay to the whole matrix.
"""

from __future__ import annotations

import hashlib
import json
from datetime import date, timedelta
from itertools import pairwise, product

import numpy as np
import pytest
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from tests.test_contract_fuzz import _per_task_calendar_projects, _plausible_projects
from trueppm_scheduler import (
    Calendar,
    DateRange,
    DeliveryMode,
    Dependency,
    DependencyType,
    Project,
    Task,
    monte_carlo,
)
from trueppm_scheduler.engine.montecarlo import run as mc_run
from trueppm_scheduler.engine.montecarlo.instants import _InstantColumns
from trueppm_scheduler.engine.montecarlo.sampling import (
    _sample_duration_matrix,
    _SampledDurations,
)


def _both_ways(
    monkeypatch: pytest.MonkeyPatch, project: Project, runs: int, seed: int, **kwargs: object
) -> tuple[object, object]:
    """``(one-run chunks + replayed durations, one chunk + held matrix)`` results."""
    outcomes: list[object] = []
    for cells in (1, 10**12):
        monkeypatch.setattr(mc_run, "_MC_FORWARD_CHUNK_CELLS", cells)
        monkeypatch.setattr(mc_run, "_MC_SAMPLED_MATRIX_CELLS", cells)
        try:
            result = monte_carlo(project, runs=runs, seed=seed, **kwargs)  # type: ignore[arg-type]
            out = result.to_dict()
            if result.samples is not None:
                out["samples"] = (
                    result.samples.durations.tobytes(),
                    result.samples.early_finish.tobytes(),
                )
            outcomes.append(out)
        except Exception as exc:  # the same refusal either way is also equivalence
            outcomes.append((type(exc).__name__, str(exc)))
    return outcomes[0], outcomes[1]


@pytest.mark.fuzz
@settings(deadline=None, suppress_health_check=list(HealthCheck))
@given(
    project=st.one_of(
        _plausible_projects(),
        _plausible_projects(per_task_calendars=True),
        _per_task_calendar_projects(estimates=True),
    ),
    seed=st.integers(min_value=0, max_value=2**16),
)
def test_chunked_forward_pass_is_byte_identical(
    monkeypatch: pytest.MonkeyPatch, project: Project, seed: int
) -> None:
    chunked, whole = _both_ways(monkeypatch, project, runs=23, seed=seed)
    assert chunked == whole


def test_chunked_pert_network_is_byte_identical(monkeypatch: pytest.MonkeyPatch) -> None:
    """A wide PERT network with lags across all four link types, chunked one run at a time."""
    tasks = [
        Task(
            id=f"t{i:03d}",
            name=f"T{i}",
            duration=timedelta(days=2 + i % 4),
            optimistic_duration=timedelta(days=2 + i % 4),
            most_likely_duration=timedelta(days=3 + i % 4),
            pessimistic_duration=timedelta(days=9 + i % 5),
            percent_complete=40.0 if i % 11 == 0 else None,
            actual_start=date(2026, 1, 5) if i % 11 == 0 else None,
        )
        for i in range(60)
    ]
    kinds = list(DependencyType)
    deps = [
        Dependency(
            predecessor_id=f"t{i - 1 - i % 3:03d}",
            successor_id=f"t{i:03d}",
            dep_type=kinds[i % 4],
            lag=timedelta(days=i % 3 - 1),
        )
        for i in range(3, 60)
    ]
    project = Project(
        id="chunk",
        name="chunk",
        start_date=date(2026, 1, 5),
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(),
        status_date=date(2026, 1, 12),
    )
    chunked, whole = _both_ways(monkeypatch, project, runs=500, seed=3824)
    assert chunked == whole


def test_chunk_rows_respects_budget(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(mc_run, "_MC_FORWARD_CHUNK_CELLS", 1_000)
    assert mc_run._mc_forward_chunk_rows(10_000, 100) == 10
    assert mc_run._mc_forward_chunk_rows(5, 100) == 5
    # A budget smaller than one row still makes progress, one run at a time.
    assert mc_run._mc_forward_chunk_rows(10_000, 5_000) == 1
    # A deadline splits even a project that fits one chunk (#4496).
    assert mc_run._mc_forward_chunk_rows(80, 1, interruptible=True) == 10


def _pert(tid: str, d: int, o: int, m: int, p: int, **kwargs: object) -> Task:
    return Task(
        id=tid,
        name=tid,
        duration=timedelta(days=d),
        optimistic_duration=timedelta(days=o),
        most_likely_duration=timedelta(days=m),
        pessimistic_duration=timedelta(days=p),
        **kwargs,  # type: ignore[arg-type]
    )


def _non_working_actual_projects() -> dict[str, Project]:
    """Milestones and zero-base tasks on a non-working ``actual_start`` (#4175, #5269).

    Each is shown on that day only if EVERY run shows it there, a decision across
    runs that no single chunk can take.
    """
    jan5 = date(2026, 1, 5)
    return {
        # Shown on the Sunday in some runs only: every run reads the Monday.
        "sunday_some_runs": Project(
            id="p",
            name="p",
            start_date=jan5,
            tasks=[
                _pert("a", 3, 3, 4, 12),
                Task(id="m", name="m", duration=timedelta(0), actual_start=date(2026, 1, 11)),
            ],
            dependencies=[Dependency(predecessor_id="a", successor_id="m")],
        ),
        # Shown on the Saturday in every run: the date floors the finish.
        "saturday_every_run": Project(
            id="p",
            name="p",
            start_date=jan5,
            tasks=[
                Task(id="a", name="a", duration=timedelta(days=2)),
                _pert("b", 3, 2, 4, 9),
                Task(id="m", name="m", duration=timedelta(0), actual_start=date(2026, 1, 10)),
                _pert("c", 1, 1, 2, 4),
            ],
            dependencies=[
                Dependency(predecessor_id="a", successor_id="m"),
                Dependency(predecessor_id="m", successor_id="c", dep_type=DependencyType.SS),
            ],
        ),
        # A zero-base task (#4698) on a Saturday actual: an instant in some runs.
        "zero_base": Project(
            id="p",
            name="p",
            start_date=jan5,
            tasks=[
                Task(id="a", name="a", duration=timedelta(days=2)),
                Task(
                    id="z",
                    name="z",
                    duration=timedelta(0),
                    optimistic_duration=timedelta(0),
                    most_likely_duration=timedelta(0),
                    pessimistic_duration=timedelta(days=2),
                    actual_start=date(2026, 1, 10),
                ),
                _pert("b", 3, 2, 3, 6),
            ],
            dependencies=[Dependency(predecessor_id="a", successor_id="z")],
        ),
        # Mixed calendars: two such milestones, read on the union ruler.
        "mixed_calendars": Project(
            id="p",
            name="p",
            start_date=jan5,
            tasks=[
                _pert("a", 3, 2, 3, 7, calendar_id="four"),
                Task(id="m", name="m", duration=timedelta(0), actual_start=date(2026, 1, 11)),
                _pert("b", 4, 3, 4, 10, calendar_id="six"),
                Task(
                    id="m2",
                    name="m2",
                    duration=timedelta(0),
                    actual_start=date(2026, 1, 10),
                    calendar_id="four",
                ),
            ],
            dependencies=[Dependency(predecessor_id="a", successor_id="m")],
            calendars={
                "four": Calendar(working_days=0b0001111),
                "six": Calendar(working_days=0b0111111),
            },
        ),
    }


@pytest.mark.parametrize("name", sorted(_non_working_actual_projects()))
@pytest.mark.parametrize("runs", [1, 7, 300])
def test_non_working_actual_instants_are_chunk_exact(
    monkeypatch: pytest.MonkeyPatch, name: str, runs: int
) -> None:
    """One-run chunks give the single-chunk result, with a target on every task (#5269).

    The pass used to run such a project whole. It is now chunked, and the cross-run
    reading is taken once every chunk has run, so the project finish, the
    distribution, each target and the returned samples must not move.
    """
    project = _non_working_actual_projects()[name]
    ids = [t.id for t in project.tasks]
    chunked, whole = _both_ways(
        monkeypatch, project, runs=runs, seed=5269, targets=ids, return_samples=True
    )
    assert chunked == whole


def test_a_non_working_actual_floor_survives_chunking(monkeypatch: pytest.MonkeyPatch) -> None:
    """The Saturday floor applies only after every chunk agreed on it (#4175, #5269)."""
    project = Project(
        id="p",
        name="p",
        start_date=date(2026, 1, 5),
        tasks=[
            Task(id="a", name="a", duration=timedelta(days=2)),
            _pert("b", 1, 1, 1, 3),  # uncertain, but always done before the Saturday
            Task(id="m", name="m", duration=timedelta(0), actual_start=date(2026, 1, 10)),
        ],
        dependencies=[Dependency(predecessor_id="a", successor_id="m")],
    )
    monkeypatch.setattr(mc_run, "_MC_FORWARD_CHUNK_CELLS", 1)
    calls = [0]
    real = mc_run._mc_forward_pass

    def counting(*args: object, **kwargs: object) -> object:
        calls[0] += 1
        return real(*args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(mc_run, "_mc_forward_pass", counting)
    result = monte_carlo(project, runs=40, seed=1, targets=["m"])
    assert calls[0] == 40  # one chunk per run, not one for the whole pass
    assert result.targets is not None
    assert set(result.targets["m"].distribution) == {date(2026, 1, 10)}
    # Nothing else runs past the Saturday, so it is the project finish in every run.
    assert set(result.distribution) == {date(2026, 1, 10)}
    assert result.p95 == date(2026, 1, 10)


def _mixed_sampling_project() -> Project:
    """Every sampling path: PERT, degenerate PERT, deterministic, completed, velocity."""
    tasks = [
        Task(
            id=f"p{i}",
            name=f"p{i}",
            duration=timedelta(days=2),
            optimistic_duration=timedelta(days=1),
            most_likely_duration=timedelta(days=3),
            pessimistic_duration=timedelta(days=8 + i),
        )
        for i in range(6)
    ]
    tasks += [
        # Degenerate triple: a constant column that draws nothing.
        Task(
            id="deg",
            name="deg",
            duration=timedelta(days=2),
            optimistic_duration=timedelta(days=4),
            most_likely_duration=timedelta(days=4),
            pessimistic_duration=timedelta(days=4),
        ),
        Task(id="det", name="det", duration=timedelta(days=3)),
        # Completed: draws nothing and is a constant.
        Task(
            id="done",
            name="done",
            duration=timedelta(days=2),
            optimistic_duration=timedelta(days=1),
            most_likely_duration=timedelta(days=2),
            pessimistic_duration=timedelta(days=9),
            percent_complete=100.0,
            actual_start=date(2026, 1, 5),
            actual_finish=date(2026, 1, 6),
        ),
        # Floored at duration in every run: varying draws, constant column.
        Task(
            id="floored",
            name="floored",
            duration=timedelta(days=9),
            optimistic_duration=timedelta(days=1),
            most_likely_duration=timedelta(days=2),
            pessimistic_duration=timedelta(days=3),
        ),
    ]
    tasks += [
        Task(
            id=f"s{i}",
            name=f"s{i}",
            duration=timedelta(days=5),
            delivery_mode=DeliveryMode.SCRUM,
            story_points=8.0 + 3 * i,
        )
        for i in range(3)
    ]
    order = [t.id for t in tasks]
    deps = [Dependency(predecessor_id=a, successor_id=b) for a, b in pairwise(order)]
    return Project(
        id="mixed",
        name="mixed",
        start_date=date(2026, 1, 5),
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(),
        velocity_samples=[6, 9, 12, 15],
        sprint_length_days=10,
    )


def test_replayed_durations_match_the_whole_matrix() -> None:
    """Row blocks of the replay concatenate to the whole matrix, bit for bit (#3824).

    Uneven block sizes (one run, a few, the rest) make each column's draws stop and
    resume mid-stream. The main generator must also end where the full sampler leaves
    it, or every draw taken after sampling (the velocity capacity seeds) would move.
    """
    project = _mixed_sampling_project()
    order = [t.id for t in project.tasks]
    task_map = {t.id: t for t in project.tasks}
    runs = 97
    whole_rng = np.random.default_rng(11)
    whole = _sample_duration_matrix(project, order, task_map, runs, whole_rng)

    rng = np.random.default_rng(11)
    durations = _SampledDurations(project, order, task_map, runs, rng, replay=True, keep_rows=40)
    assert durations.replayed
    assert rng.bit_generator.state == whole_rng.bit_generator.state
    blocks = [durations.rows(lo, hi) for lo, hi in ((0, 1), (1, 5), (5, 50), (50, runs))]
    np.testing.assert_array_equal(np.vstack(blocks), whole)
    for col in range(len(order)):
        assert durations.column_any(col) == bool(whole[:, col].any())
    leading = durations.leading_column(40)
    for col in range(len(order)):
        np.testing.assert_array_equal(leading(col), whole[:40, col])


def test_replayed_rows_must_come_in_order() -> None:
    project = _mixed_sampling_project()
    order = [t.id for t in project.tasks]
    durations = _SampledDurations(
        project,
        order,
        {t.id: t for t in project.tasks},
        10,
        np.random.default_rng(1),
        replay=True,
        keep_rows=10,
    )
    with pytest.raises(AssertionError, match="out of order"):
        durations.rows(3, 10)


def test_replay_preserves_velocity_write_back_and_tornado(monkeypatch: pytest.MonkeyPatch) -> None:
    """The forward pass's velocity write-back reaches the tornado in both modes (ADR-1412)."""
    chunked, whole = _both_ways(monkeypatch, _mixed_sampling_project(), runs=300, seed=3824)
    assert chunked == whole
    assert isinstance(whole, dict)
    ranked = {entry["task_id"] for entry in whole["sensitivity"]}
    assert ranked & {"s0", "s1", "s2"}, "velocity tasks dropped out of the tornado"
    assert not ranked & {"deg", "det", "done", "floored"}


def test_replay_write_back_straddles_the_kept_rows(monkeypatch: pytest.MonkeyPatch) -> None:
    """Replayed 1,024-row blocks over 2,600 runs keep exactly the tornado's leading rows.

    The tornado reads the first ``MC_SENSITIVITY_SUBSAMPLE`` (2,000) runs, so one block
    (1,024-2,048) straddles that edge and is copied aside only up to it, and the last
    block (2,048-2,600) starts past it and is not copied at all. One-run blocks never
    straddle and 300 runs never pass the edge, so the test above reaches neither branch.
    A velocity project's chunk is a whole number of capacity draw blocks (1,024 runs
    here), so that is the smallest block size this project can be chunked at.
    """
    project = _mixed_sampling_project()
    blocks: list[tuple[int, int]] = []
    keep_written = _SampledDurations.keep_written

    def spy(self: _SampledDurations, lo: int, block: np.ndarray) -> None:
        if self.replayed:
            blocks.append((lo, lo + block.shape[0]))
        keep_written(self, lo, block)

    monkeypatch.setattr(_SampledDurations, "keep_written", spy)
    outcomes = []
    for chunk_cells, matrix_cells in ((1024 * len(project.tasks), 1), (10**12, 10**12)):
        monkeypatch.setattr(mc_run, "_MC_FORWARD_CHUNK_CELLS", chunk_cells)
        monkeypatch.setattr(mc_run, "_MC_SAMPLED_MATRIX_CELLS", matrix_cells)
        outcomes.append(monte_carlo(project, runs=2600, seed=3824).to_dict())
    assert blocks == [(0, 1024), (1024, 2048), (2048, 2600)]
    replayed, whole = outcomes
    assert replayed == whole
    ranked = {entry["task_id"] for entry in whole["sensitivity"]}
    assert ranked & {"s0", "s1", "s2"}, "velocity tasks dropped out of the tornado"


def test_non_working_actual_keeps_the_replay_and_velocity_bounds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A Sunday milestone no longer holds the sampled matrix or lifts the velocity cap (#5269).

    It used to run the pass whole: the sampled-duration matrix was held above the
    replay threshold and the capacity chunk cap (ADR-1412, #4694) was skipped, so
    the ``(runs, sprints)`` capacity matrices covered every run at once.
    """
    project = _mixed_sampling_project()
    project.tasks.append(
        Task(id="sun", name="sun", duration=timedelta(0), actual_start=date(2026, 1, 11))
    )
    project.dependencies.append(Dependency(predecessor_id="p0", successor_id="sun"))
    replayed: list[bool] = []
    keep_written = _SampledDurations.keep_written

    def spy(self: _SampledDurations, lo: int, block: np.ndarray) -> None:
        replayed.append(self.replayed)
        keep_written(self, lo, block)

    chunk_runs: list[int] = []
    real = mc_run._mc_forward_pass

    def counting(*args: object, **kwargs: object) -> object:
        chunk_runs.append(kwargs["runs"])  # type: ignore[arg-type]
        return real(*args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(_SampledDurations, "keep_written", spy)
    monkeypatch.setattr(mc_run, "_mc_forward_pass", counting)
    outcomes = []
    for cells, velocity_cells in ((0, 1), (10**12, 10**12)):
        monkeypatch.setattr(mc_run, "_MC_SAMPLED_MATRIX_CELLS", cells)
        monkeypatch.setattr(mc_run, "_VELOCITY_CHUNK_CELLS", velocity_cells)
        replayed.clear()
        chunk_runs.clear()
        outcomes.append(monte_carlo(project, runs=2600, seed=5269).to_dict())
        if cells == 0:
            assert replayed and all(replayed), "the sampled matrix was held whole"
            # One capacity draw block per chunk, not all 2,600 runs at once.
            assert max(chunk_runs) == mc_run._CAPACITY_BLOCK_RUNS < 2600
            assert sum(chunk_runs) == 2600
    replayed_run, whole = outcomes
    assert replayed_run == whole


def _instant_dense_project() -> Project:
    """Work, milestones and zero-base tasks interleaved, linked by every type and lag sign.

    Tasks alternate between the default calendar and a four-day week with a holiday,
    and every seventh carries recorded progress, so instants land on non-working
    days, and with recorded progress. :func:`_instant_chain_project` is where a deficit
    and a start-of-day reading arise.
    """
    tasks: list[Task] = []
    for i in range(48):
        if i % 4 == 1:  # a milestone
            tasks.append(Task(id=f"t{i:02d}", name=f"m{i}", duration=timedelta(0)))
        elif i % 4 == 3:  # zero-base: a 0-day task whose estimate can draw work (#4698)
            tasks.append(
                Task(
                    id=f"t{i:02d}",
                    name=f"z{i}",
                    duration=timedelta(0),
                    optimistic_duration=timedelta(0),
                    most_likely_duration=timedelta(days=1),
                    pessimistic_duration=timedelta(days=3),
                )
            )
        else:
            tasks.append(
                Task(
                    id=f"t{i:02d}",
                    name=f"w{i}",
                    duration=timedelta(days=2 + i % 3),
                    optimistic_duration=timedelta(days=1 + i % 3),
                    most_likely_duration=timedelta(days=2 + i % 3),
                    pessimistic_duration=timedelta(days=6 + i % 5),
                )
            )
    kinds = list(DependencyType)
    deps = [
        Dependency(
            predecessor_id=f"t{i - 1 - (i % 2):02d}",
            successor_id=f"t{i:02d}",
            dep_type=kinds[i % 4],
            lag=timedelta(days=i % 5 - 2),
        )
        for i in range(2, 48)
    ]
    for i, task in enumerate(tasks):
        if i % 3 == 1:
            task.calendar_id = "fourday"
        if i % 7 == 0 and task.duration > timedelta(0):
            task.percent_complete = 50.0
            task.actual_start = date(2026, 1, 5)
    return Project(
        id="instants",
        name="instants",
        start_date=date(2026, 1, 5),
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(),
        calendars={
            "fourday": Calendar(
                working_days=0b0001111,
                exceptions=[DateRange(start=date(2026, 1, 14), end=date(2026, 1, 14))],
            )
        },
    )


def _instant_chain_project(
    source: str, tail: str, dep_type: DependencyType, lag_days: int, per_task_calendar: bool
) -> Project:
    """``a -> m -> m2 -> b``: a milestone read two ways, carried to a second, then one link out.

    ``source`` is how the milestone is reached. ``"finish"``: an FS link from PERT
    work that ends part-way into a day, so the milestone sits short of its midnight
    (a deficit, #4697). ``"start"``: an SS link from work, so it reads at the start of
    its day. The link out of it, of every type and lag, then measures from that
    reading. ``tail`` is the last task, so its finish is the project's: ``"work"`` is
    ``b``, and ``"milestone"`` is a third milestone, whose reading the result carries
    in ``p50_at_day_start``.
    """
    pert = {
        "optimistic_duration": timedelta(days=1),
        "most_likely_duration": timedelta(days=2),
        "pessimistic_duration": timedelta(days=7),
    }
    cal = "fourday" if per_task_calendar else None
    tasks = [
        Task(
            id="a",
            name="a",
            duration=timedelta(days=2),
            calendar_id=cal,
            percent_complete=50.0 if source == "start" and per_task_calendar else 0.0,
            actual_start=date(2026, 1, 5) if source == "start" and per_task_calendar else None,
            **pert,
        ),
        Task(id="m", name="m", duration=timedelta(0)),
        Task(id="m2", name="m2", duration=timedelta(0)),
        (
            Task(id="b", name="b", duration=timedelta(days=3), calendar_id=cal)
            if tail == "work"
            else Task(id="b", name="b", duration=timedelta(0))
        ),
    ]
    deps = [
        Dependency(
            predecessor_id="a",
            successor_id="m",
            dep_type=DependencyType.FS if source == "finish" else DependencyType.SS,
        ),
        # A zero-lag link between milestones carries the reading on (a start-of-day
        # one stays so), whatever the type: the display flag reaches m2 only here.
        Dependency(
            predecessor_id="m",
            successor_id="m2",
            dep_type=DependencyType.SS if source == "start" else DependencyType.FS,
        ),
        Dependency(
            predecessor_id="m2",
            successor_id="b",
            dep_type=dep_type,
            lag=timedelta(days=lag_days),
        ),
    ]
    return Project(
        id="chain",
        name="chain",
        start_date=date(2026, 1, 5),
        tasks=tasks,
        dependencies=deps,
        calendar=Calendar(),
        calendars={
            "fourday": Calendar(
                working_days=0b0001111,
                exceptions=[DateRange(start=date(2026, 1, 14), end=date(2026, 1, 14))],
            )
        },
    )


# Seeded P50/P80/P95 and the SHA-256 of the full ``to_dict()`` of
# _instant_dense_project() at runs=300, seed=3824, as the full-width instant matrices
# of origin/main produced them before _InstantColumns, recaptured when each task
# got its own random stream, and again when FF/SF links with no lag or a lead
# across calendars took ``schedule()``'s rule (#4639): the fixture's four-day
# tasks are linked to five-day ones, and at its most-likely and pessimistic
# durations the old values disagreed with ``schedule()`` on 33 of its 48 tasks.
PINNED_INSTANT_PERCENTILES = ("2026-01-15", "2026-01-19", "2026-01-21")
PINNED_INSTANT_RESULT_SHA256 = "1622513130dd750170d28c0da738ca03234500f24f3d2d5a08bda8adfc8a4e7b"


def _without_criticality(result: object) -> dict[str, object]:
    """``to_dict()`` as it was before #4134, so the older digests still pin those values."""
    assert isinstance(result, dict)
    added = {"criticality_index", "ssi", "cruciality"}
    out = {k: v for k, v in result.items() if k not in added}
    out["sensitivity"] = [
        {k: v for k, v in row.items() if k not in added} for row in out["sensitivity"]
    ]
    return out


def test_instant_columns_are_exact_under_chunking(monkeypatch: pytest.MonkeyPatch) -> None:
    """Milestone and zero-base link instants are held per instant column only (#3824).

    Every link type out of an instant reads :class:`_InstantColumns`, under one-run
    chunks and a single chunk alike. The pinned percentiles are the ones the
    full-width instant matrices produced, so the narrower storage moved no result.
    """
    project = _instant_dense_project()
    chunked, whole = _both_ways(monkeypatch, project, runs=300, seed=3824)
    assert chunked == whole
    assert isinstance(whole, dict)
    assert (whole["p50"], whole["p80"], whole["p95"]) == PINNED_INSTANT_PERCENTILES
    pinned = _without_criticality(whole)
    digest = hashlib.sha256(json.dumps(pinned, sort_keys=True, default=str).encode())
    assert digest.hexdigest() == PINNED_INSTANT_RESULT_SHA256


def test_instant_columns_store_only_instant_columns() -> None:
    instants = _InstantColumns(4, [7, 2, 7])
    assert instants.ordinal.shape == instants.deficit.shape == (4, 2)
    assert instants.ordinal.dtype == np.int32
    instants.store(7, np.arange(4), np.array([True, False, True, False]), np.full(4, 0.25))
    assert instants.ordinal_of(7).tolist() == [0, 1, 2, 3]
    assert instants.start_display_of(7).tolist() == [True, False, True, False]
    assert instants.deficit_of(2).tolist() == [0.0] * 4
    # A work column has no instant: reading one is a bug, not a zero.
    with pytest.raises(KeyError):
        instants.ordinal_of(3)


# SHA-256 over every chain of test_instant_chains_are_exact_under_chunking, as the
# full-width instant matrices of origin/main produced them, recaptured when each
# task got its own random stream.
PINNED_INSTANT_CHAINS_SHA256 = "6003f72b0d7210311a58df5492a1fe217095aaba8c56b1dc8818af6d6c215e93"


def test_instant_chains_are_exact_under_chunking(monkeypatch: pytest.MonkeyPatch) -> None:
    """A deficit and a start-of-day reading both reach the work after the milestone (#3824).

    Each chain is the full ``to_dict()``, one-run chunks against one chunk, and the
    digest of them all is the one the full-width instant matrices produced. A
    storage that dropped the deficit, flipped the display flag or shifted the
    ordinal moves some chain's result, which the percentiles of one project may not.
    """
    results = []
    shapes = product(
        ("finish", "start"), ("work", "milestone"), DependencyType, (0, 1), (False, True)
    )
    for source, tail, dep_type, lag_days, per_task_calendar in shapes:
        project = _instant_chain_project(source, tail, dep_type, lag_days, per_task_calendar)
        chunked, whole = _both_ways(monkeypatch, project, runs=200, seed=3824)
        assert chunked == whole
        results.append(_without_criticality(whole))
    digest = hashlib.sha256(json.dumps(results, sort_keys=True, default=str).encode())
    assert digest.hexdigest() == PINNED_INSTANT_CHAINS_SHA256
