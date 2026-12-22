"""A phase's finish carries the day edge of the leaves it ends with (#5442).

``Build(5d, Mon..Fri) -FS-> Gate`` under one phase. A lag over the weekend, or a
start-no-earlier-than date, shows the gate at the *start* of the next Monday, which is
the same point in working time as the end of Friday. The gate's own row already reads
that as no slip (#4197); these tests pin that the phase row does too, through the
persisted CPM write-back and every per-row consumer: variance, drift, the task's
Baseline tab, the task list, baseline capture, and the working-day duration of a phase
and of a program lane.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import date
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient
from trueppm_scheduler import Calendar as SchedCalendar

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    Dependency,
    Program,
    Project,
    Task,
    TaskActivityEvent,
    TaskStatus,
)
from trueppm_api.apps.scheduling import services as scheduling_services
from trueppm_api.apps.scheduling.finish_reading import summaries_at_day_start
from trueppm_api.apps.scheduling.tasks import _run_schedule, summary_working_day_durations

pytestmark = pytest.mark.django_db

User = get_user_model()

START = date(2026, 3, 2)  # Monday
FRI, SUN, MON = date(2026, 3, 6), date(2026, 3, 8), date(2026, 3, 9)


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="PhaseEdge",
        start_date=START,
        status_date=START,
        calendar=Calendar.objects.create(name="Mon-Fri"),
    )


@pytest.fixture
def user(project: Project) -> Any:
    member = User.objects.create_user(username="phase_edge_admin", password="pw")
    ProjectMembership.objects.create(project=project, user=member, role=Role.ADMIN)
    return member


@pytest.fixture
def client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def rows(project: Project) -> dict[str, Task]:
    """``Outer > Phase > (Build -FS-> Gate)``, scheduled with the gate on Friday."""

    def add(name: str, path: str, **fields: Any) -> Task:
        return Task.objects.create(project=project, name=name, wbs_path=path, **fields)

    tasks = {
        "outer": add("Outer", "1", duration=1),
        "phase": add("Phase", "1.1", duration=1),
        "build": add("Build", "1.1.1", duration=5),
        "gate": add("Gate", "1.1.2", duration=0, is_milestone=True),
    }
    Dependency.objects.create(
        predecessor=tasks["build"], successor=tasks["gate"], dep_type="FS", lag=0
    )
    _recompute(project)
    return tasks


def _recompute(project: Project) -> None:
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
    ):
        _run_schedule(str(project.pk))


def _lag(project: Project, days: int) -> None:
    Dependency.objects.filter(predecessor__project=project).update(lag=days)
    _recompute(project)


def _hold_gate(project: Project) -> None:
    Task.objects.filter(project=project, name="Gate").update(planned_start=MON)
    _recompute(project)


def _capture(client: APIClient, project: Project) -> Baseline:
    with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
        res = client.post(f"/api/v1/projects/{project.pk}/baselines/")
    assert res.status_code == 201, res.content
    Baseline.objects.filter(project=project).update(is_active=False)
    Baseline.objects.filter(pk=res.data["id"]).update(is_active=True)
    return Baseline.objects.get(pk=res.data["id"])


def _tab(client: APIClient, project: Project, task: Task) -> dict[str, Any]:
    res = client.get(f"/api/v1/projects/{project.pk}/tasks/{task.pk}/baseline/")
    assert res.status_code == 200, res.content
    return dict(res.json())


def _task_list(client: APIClient, project: Project) -> dict[str, dict[str, Any]]:
    res = client.get(f"/api/v1/tasks/?project={project.pk}&page_size=500")
    assert res.status_code == 200, res.content
    body = res.json()
    return {r["name"]: r for r in (body["results"] if isinstance(body, dict) else body)}


def _finish_deltas(client: APIClient, project: Project, baseline: Baseline) -> dict[str, int]:
    res = client.get(f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/variance/?min_days=0")
    assert res.status_code == 200, res.content
    return {r["task_name"]: r["finish_delta_working_days"] for r in res.json()["results"]}


def _drifted(project: Project) -> dict[str, int]:
    return {
        e.task.name: e.detail["drift_days"]
        for e in TaskActivityEvent.objects.filter(
            task__project=project, event_type="baseline_drift_detected"
        ).select_related("task")
    }


# ---------------------------------------------------------------------------
# The three rows of the issue, end to end
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("change", "finish"),
    [
        pytest.param(lambda p: _lag(p, 0), FRI, id="gate-right-after-build"),
        pytest.param(lambda p: _lag(p, 1), MON, id="gate-lagged-over-the-weekend"),
        pytest.param(_hold_gate, MON, id="gate-held-to-monday"),
    ],
)
def test_a_phase_reads_like_the_gate_that_closes_it(
    client: APIClient,
    project: Project,
    rows: dict[str, Task],
    change: Callable[[Project], None],
    finish: date,
) -> None:
    baseline = _capture(client, project)
    change(project)
    for name in ("gate", "phase", "outer"):
        rows[name].refresh_from_db()
        assert rows[name].early_finish == finish, name

    listed = _task_list(client, project)
    deltas = _finish_deltas(client, project, baseline)
    for name in ("phase", "outer"):
        # Mon..Fri holds five days of work; none is done on the second Monday.
        assert rows[name].duration == 5
        tab = _tab(client, project, rows[name])
        assert (tab["finish_delta_days"], tab["duration_delta"]) == (0, 0)
        assert listed[rows[name].name]["baseline_finish_variance_days"] == 0
    assert deltas == {"Outer": 0, "Phase": 0, "Build": 0, "Gate": 0}
    assert _drifted(project) == {}


def test_a_real_slip_of_the_gate_is_still_a_slip_of_the_phase(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    baseline = _capture(client, project)
    _lag(project, 3)  # Tuesday 00:00: the end of Monday, one working day later
    phase = rows["phase"]
    phase.refresh_from_db()
    assert (phase.early_finish, phase.duration) == (MON, 6)
    assert _tab(client, project, phase)["finish_delta_days"] == 3
    assert _task_list(client, project)["Phase"]["baseline_finish_variance_days"] == 3
    assert _finish_deltas(client, project, baseline) == {
        "Outer": 1,
        "Phase": 1,
        "Build": 0,
        "Gate": 1,
    }
    assert _drifted(project) == {"Outer": 3, "Phase": 3, "Gate": 3}


def test_a_phase_moving_from_the_start_to_the_end_of_a_day_drifts(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    """The shown day does not move, so the *prior* edge is what makes this a crossing."""
    _lag(project, 1)
    baseline = _capture(client, project)
    _lag(project, 3)
    assert _finish_deltas(client, project, baseline)["Phase"] == 1
    assert _drifted(project) == {"Outer": 3, "Phase": 3, "Gate": 3}


# ---------------------------------------------------------------------------
# Capture
# ---------------------------------------------------------------------------


def test_capture_freezes_the_edge_of_every_phase_on_the_day(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    _lag(project, 1)
    baseline = _capture(client, project)
    frozen = dict(baseline.tasks.values_list("task_name", "finish_at_day_start"))
    assert frozen == {"Outer": True, "Phase": True, "Build": False, "Gate": True}

    # Work ending the same Monday makes the outer phase end with it, not the inner one.
    Task.objects.create(project=project, name="Punch list", wbs_path="1.2", duration=6)
    _recompute(project)
    baseline = _capture(client, project)
    frozen = dict(baseline.tasks.values_list("task_name", "finish_at_day_start"))
    assert frozen == {
        "Outer": False,
        "Phase": True,
        "Build": False,
        "Gate": True,
        "Punch list": False,
    }


def test_a_baseline_captured_before_the_edge_was_known_reports_no_pull_in(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    """Older captures froze every phase as end of day. Compared with a start of day
    read today, that alone would turn an unmoved phase into a day gained."""
    from trueppm_api.apps.projects.metric_provenance import _active_baseline_commitment

    _lag(project, 1)
    baseline = _capture(client, project)
    BaselineTask.objects.filter(
        baseline=baseline, task_id__in=[rows["phase"].pk, rows["outer"].pk]
    ).update(finish_at_day_start=False)

    assert set(_finish_deltas(client, project, baseline).values()) == {0}
    assert _tab(client, project, rows["phase"])["finish_delta_days"] == 0
    assert _task_list(client, project)["Phase"]["baseline_finish_variance_days"] == 0
    assert _active_baseline_commitment(project.pk) == (MON, True)
    _lag(project, 3)
    assert _drifted(project) == {"Outer": 3, "Phase": 3, "Gate": 3}


def test_a_baseline_with_no_recorded_edges_stays_unknown_not_end_of_day(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    """A ``None`` edge on the same shown day reads as unmoved (#4197), phases included."""
    _lag(project, 1)
    baseline = _capture(client, project)
    BaselineTask.objects.filter(baseline=baseline).update(finish_at_day_start=None)
    assert set(_finish_deltas(client, project, baseline).values()) == {0}
    assert _tab(client, project, rows["phase"])["finish_delta_days"] == 0
    assert _task_list(client, project)["Phase"]["baseline_finish_variance_days"] == 0


# ---------------------------------------------------------------------------
# A leaf that left the plan since the capture
# ---------------------------------------------------------------------------


def _punch_list(project: Project, name: str = "Punch list", path: str = "1.1.3") -> Task:
    """Work under the phase that ends on the Monday the gate opens."""
    return Task.objects.create(project=project, name=name, wbs_path=path, duration=6)


def _groom_out(task: Task) -> None:
    task.status = TaskStatus.BACKLOG
    task.save()


def _purge(task: Task) -> None:
    """What the nightly tombstone reap leaves: no task row, the snapshot row intact."""
    task.soft_delete()
    Task.objects.filter(pk=task.pk).delete()


@pytest.mark.parametrize(
    "leave",
    [
        pytest.param(Task.soft_delete, id="deleted"),
        pytest.param(_groom_out, id="moved-to-the-backlog"),
        pytest.param(_purge, id="purged"),
    ],
)
def test_replacing_the_work_a_phase_ended_with_is_not_a_slip(
    client: APIClient, project: Project, rows: dict[str, Task], leave: Callable[[Task], None]
) -> None:
    """The baselined phase still ends with the work it was captured with.

    Read off the surviving leaves alone, only the gate would vote, the baselined phase
    would move to the start of its Monday, and the unmoved phase would report a slip.
    """
    _lag(project, 1)
    work = _punch_list(project)
    _recompute(project)
    baseline = _capture(client, project)
    phase = rows["phase"]
    frozen = baseline.tasks.get(task_id=phase.pk)
    assert (frozen.finish, frozen.finish_at_day_start) == (MON, False)

    leave(work)
    _punch_list(project, "Replacement", "1.1.4")
    _recompute(project)

    phase.refresh_from_db()
    assert phase.early_finish == MON
    deltas = _finish_deltas(client, project, baseline)
    assert (deltas["Phase"], deltas["Outer"], deltas["Gate"]) == (0, 0, 0)
    assert _drifted(project) == {}
    assert _tab(client, project, phase)["finish_delta_days"] == 0
    assert _task_list(client, project)["Phase"]["baseline_finish_variance_days"] == 0


def test_replacing_the_work_of_a_drifted_phase_does_not_drift_it_again(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    """The edge *before* the pass is the deleted leaf's too, so there is no new crossing."""

    def phase_events() -> int:
        return TaskActivityEvent.objects.filter(
            task=rows["phase"], event_type="baseline_drift_detected"
        ).count()

    _capture(client, project)  # everything ends on Friday
    Dependency.objects.filter(predecessor__project=project).update(lag=1)
    work = _punch_list(project)
    _recompute(project)
    assert phase_events() == 1

    work.refresh_from_db()  # a save from the stale instance would drop its dates
    work.soft_delete()
    _punch_list(project, "Replacement", "1.1.4")
    _recompute(project)
    assert phase_events() == 1


def test_a_deleted_leaf_is_not_placed_by_the_path_a_renumber_left_it_on(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    """Reorder leaves a deleted row on its old path, which is not where it closed a phase.

    The phase is renumbered 1.1 -> 2.1 while the deleted leaf stays on 1.1.3, so reading
    the leaf at that path would give the baseline's phase the wrong edge and show a slip
    for a phase that did not move.
    """
    _lag(project, 1)
    work = _punch_list(project)
    _recompute(project)
    baseline = _capture(client, project)
    phase = rows["phase"]
    work.refresh_from_db()
    work.soft_delete()
    _punch_list(project, "Replacement", "1.1.4")
    zero = Task.objects.create(project=project, name="Zero", wbs_path="2", duration=1)
    _recompute(project)
    assert _finish_deltas(client, project, baseline)["Phase"] == 0

    with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
        response = client.post(
            f"/api/v1/projects/{project.pk}/tasks/reorder/",
            {"parent_path": "", "ordered_ids": [str(zero.pk), str(rows["outer"].pk)]},
            format="json",
        )
    assert response.status_code == 200, response.content
    _recompute(project)

    phase.refresh_from_db()
    assert phase.wbs_path == "2.1"
    assert _finish_deltas(client, project, baseline)["Phase"] == 0
    assert _drifted(project) == {}
    assert _tab(client, project, phase)["finish_delta_days"] == 0
    assert _task_list(client, project)["Phase"]["baseline_finish_variance_days"] == 0


def test_a_phase_whose_only_start_of_day_gate_was_deleted_still_drifts(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    """The gate held the phase at the start of Monday; with it gone the phase slips.

    The edge before the pass is read off the rows the last pass wrote, and the gate was
    the only one on that day. Dropping it from the pass must not make the phase read as
    ending at the end of the day it was at the start of, which would hide the crossing.
    """
    _lag(project, 1)
    baseline = _capture(client, project)
    rows["gate"].refresh_from_db()
    rows["gate"].soft_delete()
    _punch_list(project)
    _recompute(project)

    assert _finish_deltas(client, project, baseline)["Phase"] == 1
    assert _drifted(project)["Phase"] == 3
    assert _tab(client, project, rows["phase"])["finish_delta_days"] == 3
    assert _task_list(client, project)["Phase"]["baseline_finish_variance_days"] == 3


def test_leaves_that_left_the_plan_cost_a_fixed_number_of_queries(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    """The write-back and the variance report cost the same with 2 such phases as with 12."""

    def queries(act: Callable[[], Any]) -> int:
        with CaptureQueriesContext(connection) as ctx:
            act()
        return len(ctx.captured_queries)

    def costs() -> dict[str, int]:
        work = [
            Task.objects.create(
                project=project, name=f"Work {path}", wbs_path=f"{path}.9", duration=6
            )
            for path in Task.objects.filter(
                project=project, name__startswith="Phase", is_deleted=False
            ).values_list("wbs_path", flat=True)
        ]
        _hold_gate(project)
        baseline = _capture(client, project)
        for task in work:
            task.soft_delete()
        _recompute(project)  # clears the deleted rows and moves the dates
        cost = {"write-back": queries(lambda: _recompute(project))}
        _finish_deltas(client, project, baseline)
        cost["variance"] = queries(lambda: _finish_deltas(client, project, baseline))
        return cost

    costs()  # warm-up: the first request also loads per-process caches
    few = costs()
    for n in range(2, 12):
        Task.objects.create(project=project, name=f"Phase {n}", wbs_path=str(n), duration=1)
        Task.objects.create(
            project=project,
            name=f"Gate {n}",
            wbs_path=f"{n}.1",
            duration=0,
            is_milestone=True,
            planned_start=MON,
        )
    assert costs() == few


# ---------------------------------------------------------------------------
# Cost, and an engine without the field
# ---------------------------------------------------------------------------


def test_the_task_list_reads_phase_edges_in_a_fixed_number_of_queries(
    client: APIClient, project: Project, rows: dict[str, Task], django_assert_num_queries: Any
) -> None:
    def add_phases(count: int) -> None:
        for _ in range(count):
            n = Task.objects.filter(project=project).count() + 1
            Task.objects.create(project=project, name=f"P{n}", wbs_path=str(n), duration=1)
            Task.objects.create(
                project=project,
                name=f"G{n}",
                wbs_path=f"{n}.1",
                duration=0,
                is_milestone=True,
                planned_start=MON,
            )

    add_phases(1)
    _recompute(project)
    _capture(client, project)
    _task_list(client, project)  # warm-up
    with CaptureQueriesContext(connection) as ctx:
        _task_list(client, project)
    before = len(ctx.captured_queries)

    add_phases(4)
    _recompute(project)
    _capture(client, project)
    with django_assert_num_queries(before):
        listed = _task_list(client, project)
    assert {r["baseline_finish_variance_days"] for r in listed.values()} == {0}


def test_the_baseline_endpoints_read_phase_edges_in_a_fixed_number_of_queries(
    client: APIClient, project: Project, rows: dict[str, Task]
) -> None:
    """Capture, variance and the Baseline tab cost the same with 2 phases as with 12."""

    def queries(act: Callable[[], Any]) -> int:
        with CaptureQueriesContext(connection) as ctx:
            act()
        return len(ctx.captured_queries)

    def costs() -> dict[str, int]:
        _hold_gate(project)
        captured: list[Baseline] = []
        cost = {"capture": queries(lambda: captured.append(_capture(client, project)))}
        deltas = _finish_deltas(client, project, captured[0])  # also the warm-up
        assert deltas["Phase"] == 0
        cost["variance"] = queries(lambda: _finish_deltas(client, project, captured[0]))
        cost["tab"] = queries(lambda: _tab(client, project, rows["phase"]))
        return cost

    costs()  # warm-up: the first request also loads per-process caches
    few = costs()
    for n in range(2, 12):
        Task.objects.create(project=project, name=f"P{n}", wbs_path=str(n), duration=1)
        for leaf, fields in (("W", {"duration": 5}), ("G", {"duration": 0, "is_milestone": True})):
            Task.objects.create(
                project=project,
                name=f"{leaf}{n}",
                wbs_path=f"{n}.{1 if leaf == 'W' else 2}",
                planned_start=MON if leaf == "G" else None,
                **fields,
            )
    assert costs() == few


def test_an_engine_without_the_edge_counts_the_finish_day_as_before(
    project: Project, rows: dict[str, Task]
) -> None:
    """The published engine this API still supports has no ``summary_at_day_end``."""
    real = scheduling_services._rollup_one_summary

    def older(*args: Any) -> Any:
        row = real(*args)
        fields = {n: getattr(row, n) for n in type(row).__dataclass_fields__}
        del fields["summary_at_day_end"]
        return SimpleNamespace(**fields)

    with patch.object(scheduling_services, "_rollup_one_summary", older):
        _lag(project, 1)
    rows["phase"].refresh_from_db()
    assert (rows["phase"].early_finish, rows["phase"].duration) == (MON, 6)


def test_a_phase_that_is_only_a_start_of_day_gate_keeps_the_one_day_floor() -> None:
    """Zero working days would read as a milestone, so the floor still applies."""
    summary = SimpleNamespace(early_start=MON, early_finish=MON, summary_at_day_end=False)
    durations = summary_working_day_durations(
        {"s": summary},
        {"s"},
        {"s": SimpleNamespace(project_id="p")},
        {"p": SchedCalendar()},
    )
    assert durations == {"s": 1}


# ---------------------------------------------------------------------------
# Program lanes
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("lag", "days"), [(0, 5), (1, 5), (3, 6)])
def test_a_program_lane_does_not_count_a_day_it_only_reaches_the_start_of(
    client: APIClient, project: Project, user: Any, rows: dict[str, Task], lag: int, days: int
) -> None:
    program = Program.objects.create(name="Edge program", created_by=user)
    ProgramMembership.objects.create(program=program, user=user, role=Role.ADMIN)
    Project.objects.filter(pk=project.pk).update(program=program)
    Dependency.objects.filter(predecessor__project=project).update(lag=lag)
    res = client.get(f"/api/v1/programs/{program.pk}/schedule/")
    assert res.status_code == 200, res.content
    assert [lane["duration"] for lane in res.json()["projects"]] == [days]


# ---------------------------------------------------------------------------
# The rule on its own
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("leaves", "expected"),
    [
        pytest.param([("1.1", MON, True)], {"1"}, id="gate-only"),
        pytest.param([("1.1", MON, True), ("1.2", FRI, False)], {"1"}, id="work-ends-earlier"),
        pytest.param([("1.1", MON, True), ("1.2", MON, False)], set(), id="work-ends-that-day"),
        pytest.param([("1.1", MON, True), ("1.2", MON, None)], set(), id="unknown-edge"),
        pytest.param([("1.1", MON, True), ("2.1", MON, False)], {"1"}, id="another-branch"),
        pytest.param([("11.1", MON, True)], set(), id="a-prefix-is-not-an-ancestor"),
        pytest.param([("1.1", None, True), ("1.2", MON, False)], set(), id="unscheduled"),
    ],
)
def test_summaries_at_day_start(
    leaves: list[tuple[str, date | None, bool | None]], expected: set[str]
) -> None:
    summary = ("1", MON, False, "1")
    rows = [summary, *((path, finish, at_start, path) for path, finish, at_start in leaves)]
    assert summaries_at_day_start(rows) == expected
