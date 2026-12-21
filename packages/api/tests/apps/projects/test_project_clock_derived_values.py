"""User-facing derived values read the project clock; server artifacts do not (#5385).

The instant is pinned to 10:30 UTC on 2026-03-14, where three clocks give three dates:
Pago Pago (UTC-11) is still on the 13th, the server (UTC) is on the 14th and Kiritimati
(UTC+14) is already on the 15th. A site still reading the server's date fails in one
direction or the other.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.expenses import project_expense_totals
from trueppm_api.apps.projects.models import (
    Expense,
    Program,
    Project,
    Sprint,
    SprintBurnSnapshot,
    SprintState,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.program_rollup import (
    _milestone_health_by_project,
    compute_program_rollup,
    drift_counts_by_project,
    next_program_milestone,
)
from trueppm_api.apps.projects.serializers import MeWorkActiveSprintSerializer
from trueppm_api.apps.projects.services import flow_metrics, upsert_burndown_for_sprint
from trueppm_api.apps.projects.tasks import update_sprint_burndown_snapshots
from trueppm_api.apps.scheduling.services import project_todays
from trueppm_api.apps.timetracking.services import log_time

pytestmark = pytest.mark.django_db

User = get_user_model()

_INSTANT = datetime(2026, 3, 14, 10, 30, tzinfo=UTC)
_WEST = date(2026, 3, 13)
_SERVER = date(2026, 3, 14)
_EAST = date(2026, 3, 15)


@pytest.fixture(autouse=True)
def _pinned_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(timezone, "now", lambda: _INSTANT)


@pytest.fixture
def program() -> Program:
    return Program.objects.create(name="Prog")


def _project(program: Program | None, zone: str, name: str) -> Project:
    return Project.objects.create(
        name=name, start_date=date(2026, 3, 1), timezone=zone, program=program
    )


@pytest.fixture
def west(program: Program) -> Project:
    return _project(program, "Pacific/Pago_Pago", "West")


@pytest.fixture
def east(program: Program) -> Project:
    return _project(program, "Pacific/Kiritimati", "East")


def _task(project: Project, finish: date, **kw: Any) -> Task:
    return Task.objects.create(
        project=project, name=f"t-{finish}", duration=1, early_finish=finish, **kw
    )


def _sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S",
        start_date=date(2026, 3, 1),
        finish_date=date(2026, 3, 20),
        state=SprintState.ACTIVE,
        committed_points=10,
    )


def test_project_todays_gives_each_project_its_own_date(west: Project, east: Project) -> None:
    assert project_todays([west.pk, east.pk]) == {west.pk: _WEST, east.pk: _EAST}


def test_overdue_is_judged_on_each_rows_own_clock(west: Project, east: Project) -> None:
    # Due the 13th: not late in the west (server clock says late). Due the 14th: late
    # in the east (server clock says not).
    _task(west, _WEST)
    _task(east, _SERVER)
    counts = drift_counts_by_project([west.pk, east.pk])
    assert counts.get(west.pk, (0, 0))[0] == 0
    assert counts[east.pk][0] == 1


def test_milestone_health_and_next_milestone(west: Project, east: Project) -> None:
    _task(west, _WEST, is_milestone=True)
    _task(east, _SERVER, is_milestone=True)
    assert _milestone_health_by_project([west.pk, east.pk]) == {
        west.pk: "at_risk",
        east.pk: "critical",
    }
    nxt = next_program_milestone([west.pk, east.pk])
    assert nxt is not None
    assert (nxt["project_id"], nxt["date"]) == (str(west.pk), _WEST.isoformat())


def test_expense_to_date_uses_the_projects_date(west: Project, east: Project) -> None:
    for project, day in ((west, _SERVER), (east, _EAST)):
        Expense.objects.create(
            project=project, kind="one_time", category="other", amount=10, date=day
        )
    totals = project_expense_totals([west.pk, east.pk])
    assert totals[west.pk].to_date == 0
    assert totals[east.pk].to_date == 10


@pytest.mark.parametrize(("fixture", "today"), [("west", _WEST), ("east", _EAST)])
def test_sprint_days_remaining_and_burndown_date(
    request: pytest.FixtureRequest, fixture: str, today: date
) -> None:
    project: Project = request.getfixturevalue(fixture)
    sprint = _sprint(project)
    data = MeWorkActiveSprintSerializer(sprint, context={}).data
    assert data["days_remaining"] == (sprint.finish_date - today).days

    upsert_burndown_for_sprint(sprint)
    assert [s.snapshot_date for s in SprintBurnSnapshot.objects.filter(sprint=sprint)] == [today]
    assert flow_metrics(project.pk)["until"] == today.isoformat()


@pytest.mark.parametrize(("fixture", "today"), [("west", _WEST), ("east", _EAST)])
def test_beat_fills_the_projects_yesterday_and_never_overwrites(
    request: pytest.FixtureRequest, fixture: str, today: date
) -> None:
    project: Project = request.getfixturevalue(fixture)
    sprint = _sprint(project)
    yesterday = today - timedelta(days=1)

    update_sprint_burndown_snapshots.run()
    row = SprintBurnSnapshot.objects.get(sprint=sprint)
    assert row.snapshot_date == yesterday

    # A later run (after the day's state has moved on) leaves the row as it was.
    Task.objects.create(project=project, name="late", duration=1, sprint=sprint, story_points=5)
    update_sprint_burndown_snapshots.run()
    row.refresh_from_db()
    assert row.remaining_points == 0


@pytest.mark.parametrize(("fixture", "today"), [("west", _WEST), ("east", _EAST)])
def test_time_entry_default_date_and_my_work(
    request: pytest.FixtureRequest, fixture: str, today: date
) -> None:
    project: Project = request.getfixturevalue(fixture)
    user = User.objects.create_user(username="clock-member", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    task = _task(
        project,
        date(2026, 3, 30),
        assignee=user,
        status=TaskStatus.NOT_STARTED,
        planned_start=today,
    )

    entry = log_time(user=user, task=task, minutes=30)
    assert entry.entry_date == today

    client = APIClient()
    client.force_authenticate(user=user)
    me = client.get("/api/v1/me/work/")
    assert me.status_code == 200, me.data
    assert me.data["due_today_count"] == 1
    assert me.data["results"][0]["group"] == "today"

    week = client.get("/api/v1/me/time-entries/")
    assert week.status_code == 200, week.data
    assert week.data["totals"]["today_minutes"] == 30


def _rollup_queries(program: Program) -> int:
    with CaptureQueriesContext(connection) as ctx:
        compute_program_rollup(Program.objects.get(pk=program.pk))
    return len(ctx.captured_queries)


def test_rollup_query_count_does_not_grow_with_projects(
    program: Program, west: Project, east: Project
) -> None:
    # One project per distinct date to start with: grouped SPI reads run once per date
    # (at most three exist), never once per project.
    for project in (west, east, _project(program, "UTC", "server")):
        _task(project, _SERVER, is_milestone=True)
    three = _rollup_queries(program)
    for i, zone in enumerate(["Pacific/Pago_Pago", "Pacific/Kiritimati", "", "UTC"]):
        _task(_project(program, zone, f"more-{i}"), _SERVER, is_milestone=True)
    assert _rollup_queries(program) == three


def test_no_project_falls_back_to_the_workspace_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    from trueppm_api.apps.notifications import services as notification_services
    from trueppm_api.apps.scheduling.services import project_today

    monkeypatch.setattr(
        notification_services,
        "_workspace_timezone_name",
        lambda workspace=None: "Pacific/Kiritimati",
    )
    assert project_today(None) == _EAST
    assert project_today(SimpleNamespace(timezone="")) == _EAST
