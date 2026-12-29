"""``Task.deadline`` reaches the engine and comes back as negative float (ADR-1763, #804).

The engine's own rules are proved in ``packages/scheduler``. These tests cover what the
API adds: the deadline is fed in by the one converter every pass shares, a phase's
deadline reaches the tasks inside it, the negative value is stored and served, and
nothing but late dates, float and criticality moves.
"""

from __future__ import annotations

from datetime import date
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient
from trueppm_scheduler.engine import schedule
from trueppm_scheduler.models import Project as SchedProject

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Dependency, Program, Project, Task
from trueppm_api.apps.scheduling.models import ForecastSnapshotTrigger
from trueppm_api.apps.scheduling.services import build_sched_tasks, capture_forecast_snapshot
from trueppm_api.apps.scheduling.tasks import _run_program_schedule, _run_schedule
from trueppm_api.apps.scheduling.views import _mc_input_seed

pytestmark = pytest.mark.django_db

START = date(2026, 1, 5)  # Monday
FIELDS = ("early_start", "early_finish", "scheduled_start")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="StdDeadline")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    # A recorded data date on the start keeps the fixture from drifting with today.
    return Project.objects.create(
        name="Deadline", start_date=START, status_date=START, calendar=calendar
    )


@pytest.fixture
def client(project: Project) -> APIClient:
    user = get_user_model().objects.create_user(username="pm-deadline", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    api = APIClient()
    api.force_authenticate(user)
    return api


def _recompute(project: Project) -> None:
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
    ):
        _run_schedule(str(project.pk))


def _chain(project: Project) -> tuple[Task, Task, Task]:
    """A (5d) -> B (5d) finishing Fri 16 Jan, beside a 12-day W that ends the project."""
    a = Task.objects.create(project=project, name="A", duration=5)
    b = Task.objects.create(project=project, name="B", duration=5)
    w = Task.objects.create(project=project, name="W", duration=12)
    Dependency.objects.create(predecessor=a, successor=b, dep_type="FS")
    return a, b, w


def _reload(*tasks: Task) -> None:
    for task in tasks:
        task.refresh_from_db()


def test_a_missed_deadline_is_stored_and_served_as_negative_float(
    project: Project, client: APIClient
) -> None:
    a, b, w = _chain(project)
    _recompute(project)
    _reload(a, b, w)
    assert (a.total_float, b.total_float, w.total_float) == (2, 2, 0)
    before = {t.pk: [getattr(t, f) for f in FIELDS] for t in (a, b, w)}

    Task.objects.filter(pk=b.pk).update(deadline=date(2026, 1, 13))
    _recompute(project)
    _reload(a, b, w)

    assert (a.total_float, b.total_float, w.total_float) == (-3, -3, 0)
    assert (a.free_float, b.free_float) == (0, 0)
    assert a.is_critical and b.is_critical
    assert b.late_finish == date(2026, 1, 13)
    assert {t.pk: [getattr(t, f) for f in FIELDS] for t in (a, b, w)} == before

    served = client.get(f"/api/v1/tasks/{a.pk}/")
    assert served.status_code == 200, served.data
    assert (served.data["total_float"], served.data["is_critical"]) == (-3, True)

    summary = client.get(f"/api/v1/projects/{project.pk}/status-summary/")
    assert summary.status_code == 200, summary.data
    assert summary.data["at_risk_count"] == 3

    snapshot = capture_forecast_snapshot(project.pk, trigger=ForecastSnapshotTrigger.MANUAL)
    assert snapshot is not None
    assert snapshot.total_float_days == -3


def test_the_derivation_endpoint_names_the_deadline(project: Project, client: APIClient) -> None:
    _, b, _ = _chain(project)
    Task.objects.filter(pk=b.pk).update(deadline=date(2026, 1, 13))
    resp = client.get(
        f"/api/v1/projects/{project.pk}/schedule/derivation/",
        {"task_id": str(b.pk), "quantity": "late_finish"},
    )
    assert resp.status_code == 200, resp.data
    assert (resp.data["value"], resp.data["binding"]["kind"]) == ("2026-01-13", "deadline")


def test_a_phase_deadline_binds_the_tasks_inside_it(project: Project) -> None:
    phase = Task.objects.create(
        project=project, name="Phase", duration=1, wbs_path="1", deadline=date(2026, 1, 7)
    )
    late = Task.objects.create(project=project, name="Late", duration=5, wbs_path="1.1")
    fits = Task.objects.create(project=project, name="Fits", duration=2, wbs_path="1.2")
    other = Task.objects.create(project=project, name="Other", duration=10, wbs_path="2")
    _recompute(project)
    _reload(phase, late, fits, other)

    assert (late.total_float, fits.total_float, other.total_float) == (-2, 1, 0)
    assert (phase.total_float, phase.is_critical) == (-2, True)


def test_a_deadline_crosses_an_accepted_link_in_the_program_pass(calendar: Calendar) -> None:
    program = Program.objects.create(name="Launch")
    up, down = (
        Project.objects.create(
            name=name, start_date=START, status_date=START, calendar=calendar, program=program
        )
        for name in ("Up", "Down")
    )
    a = Task.objects.create(project=up, name="A", duration=5)
    b = Task.objects.create(project=down, name="B", duration=5, deadline=date(2026, 1, 14))
    Dependency.objects.create(predecessor=a, successor=b, dep_type="FS")
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
    ):
        _run_program_schedule(str(program.pk))
    _reload(a, b)
    assert (a.total_float, b.total_float) == (-2, -2)
    assert (a.early_start, b.early_finish) == (START, date(2026, 1, 16))


def _row(pk: int, project_id: int, path: str, deadline: date | None) -> Any:
    fields = {f.attname: f.get_default() for f in Task._meta.concrete_fields}
    fields.update(pk=pk, id=pk, project_id=project_id, wbs_path=path, deadline=deadline)
    return SimpleNamespace(**fields, sprint=None)


def test_the_converter_takes_the_tightest_ancestor_within_one_project() -> None:
    """Rows of two projects can share WBS paths, and one's phase must not bind the other."""
    rows = [
        _row(1, 1, "1", date(2026, 1, 20)),
        _row(2, 1, "1.1", date(2026, 1, 12)),
        _row(3, 1, "1.1.1", date(2026, 1, 15)),
        _row(4, 1, "1.10", None),
        _row(5, 1, "10", None),
        _row(6, 2, "1.1", None),
    ]
    got = {t.id: t.planned_finish for t in build_sched_tasks(rows, suggest_approve=False)}
    assert got == {
        "1": date(2026, 1, 20),
        "2": date(2026, 1, 12),
        "3": date(2026, 1, 12),
        "4": date(2026, 1, 20),
        "5": None,
        "6": None,
    }


def test_a_deadline_does_not_redraw_the_monte_carlo_samples(project: Project) -> None:
    def sched(deadline: date | None) -> SchedProject:
        task = Task(project=project, name="A", duration=5, deadline=deadline, pk=project.pk)
        return SchedProject(
            id="p",
            name="p",
            start_date=START,
            tasks=build_sched_tasks([task], suggest_approve=False),
            dependencies=[],
        )

    late = sched(date(2026, 1, 6))
    assert schedule(late).tasks[0].total_float.days == -3
    assert _mc_input_seed(late, 100) == _mc_input_seed(sched(None), 100)
