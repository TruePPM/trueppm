"""Every project-scoped "today" is the project clock (#5213).

#5189 made the default data date the project's local date; the actual-date rules still
read the server's (UTC) date. At 22:00 in New York the data date was today and a status
change stamped ``actual_start`` tomorrow. The rule now is one clock,
``scheduling.services.project_today``: the date-gated start, the progress auto-promote,
the transition stamps (REST and inbound task sync), the actual-date future bound and
``server_date`` all read it.

The instant is pinned to 02:00 UTC on 2026-03-14, which is 22:00 on 2026-03-13 in New
York (EDT): the two clocks disagree by one date, so a site still on UTC fails here.
"""

from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import Project, ProjectApiToken, Task, TaskStatus

pytestmark = pytest.mark.django_db

User = get_user_model()

_INSTANT = datetime(2026, 3, 14, 2, 0, tzinfo=UTC)
_NY_TODAY = "2026-03-13"
_UTC_TODAY = "2026-03-14"


@pytest.fixture(autouse=True)
def _pinned_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(timezone, "now", lambda: _INSTANT)


@pytest.fixture
def project() -> Project:
    return Project.objects.create(
        name="NY", start_date=date(2026, 3, 1), timezone="America/New_York"
    )


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="clock-pm", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _patch(client: APIClient, task: Task, data: dict[str, Any]) -> Any:
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.scheduling.tasks.recalculate_schedule.delay"),
    ):
        return client.patch(f"/api/v1/tasks/{task.pk}/", data, format="json")


def test_server_date_is_the_projects_local_date(client: APIClient, project: Project) -> None:
    r = client.get(f"/api/v1/projects/{project.pk}/")
    assert r.status_code == 200, r.data
    assert r.data["server_date"] == _NY_TODAY


def test_server_date_follows_each_projects_own_zone(client: APIClient, project: Project) -> None:
    utc_project = Project.objects.create(name="UTC", start_date=date(2026, 3, 1), timezone="UTC")
    user = User.objects.get(username="clock-pm")
    ProjectMembership.objects.create(project=utc_project, user=user, role=Role.ADMIN)
    r = client.get(f"/api/v1/projects/{utc_project.pk}/")
    assert r.data["server_date"] == _UTC_TODAY


def test_status_change_stamps_actual_start_on_the_project_clock(
    client: APIClient, project: Project
) -> None:
    task = Task.objects.create(project=project, name="T", duration=5)
    r = _patch(client, task, {"status": "IN_PROGRESS"})
    assert r.status_code == 200, r.data
    task.refresh_from_db()
    assert task.actual_start == date.fromisoformat(_NY_TODAY)


def test_progress_auto_promote_stamps_actual_start_on_the_project_clock(
    client: APIClient, project: Project
) -> None:
    task = Task.objects.create(project=project, name="T", duration=5)
    r = _patch(client, task, {"percent_complete": 40})
    assert r.status_code == 200, r.data
    task.refresh_from_db()
    assert task.status == TaskStatus.IN_PROGRESS
    assert task.actual_start == date.fromisoformat(_NY_TODAY)


def test_date_gated_start_waits_for_the_projects_own_today(
    client: APIClient, project: Project
) -> None:
    task = Task.objects.create(project=project, name="T", duration=5)
    # UTC's today, still tomorrow in New York: not arrived, no promote.
    r = _patch(client, task, {"planned_start": _UTC_TODAY})
    assert r.status_code == 200, r.data
    task.refresh_from_db()
    assert task.status == TaskStatus.NOT_STARTED

    r = _patch(client, task, {"planned_start": _NY_TODAY})
    assert r.status_code == 200, r.data
    task.refresh_from_db()
    assert task.status == TaskStatus.IN_PROGRESS


def test_actual_date_bound_is_the_project_clock(client: APIClient, project: Project) -> None:
    task = Task.objects.create(project=project, name="T", duration=5, status=TaskStatus.IN_PROGRESS)
    r = _patch(client, task, {"actual_start": _UTC_TODAY})
    assert r.status_code == 400, r.data
    assert "actual_start" in r.data

    r = _patch(client, task, {"actual_start": _NY_TODAY})
    assert r.status_code == 200, r.data


def _inbound_push(project: Project, status: str) -> Task:
    """Push the same external item to ``project``'s inbound task-sync endpoint at ``status``."""
    import secrets

    user = User.objects.get(username="clock-pm")
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ProjectApiToken.objects.create(
        project=project,
        name="clock",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=user,
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
        r = c.post(
            f"/api/v1/projects/{project.pk}/task-sync/",
            {"source": "jira", "external_id": "CLK-1", "name": "T", "status": status},
            format="json",
        )
    assert r.status_code in (200, 201), r.data
    return Task.objects.get(pk=r.data["task_id"])


@pytest.mark.parametrize(
    ("status", "field"), [("in_progress", "actual_start"), ("done", "actual_finish")]
)
def test_inbound_sync_stamps_actual_dates_on_the_project_clock(
    client: APIClient, project: Project, status: str, field: str
) -> None:
    # Create first (lands in the backlog), then the update path's transition stamps.
    _inbound_push(project, "todo")
    task = _inbound_push(project, status)
    assert getattr(task, field) == date.fromisoformat(_NY_TODAY)


def _seed_with_actual_start(actual_start: str) -> dict[str, Any]:
    return {
        "schema_version": "1.0",
        "program": {"slug": "clk", "name": "Clock", "methodology": "WATERFALL", "lead": "pm"},
        "accounts": [{"slug": "pm", "username": "clk-pm", "role": "OWNER"}],
        "projects": [
            {
                "slug": "p",
                "name": "P",
                "methodology": "WATERFALL",
                "start_date": "2026-03-01",
                "tasks": [
                    {
                        "wbs_path": "1",
                        "name": "T",
                        "status": "IN_PROGRESS",
                        "duration": 5,
                        "actual_start": actual_start,
                    }
                ],
            }
        ],
    }


class _ServerDate(date):
    """``date`` whose ``today()`` is the server's (UTC) date at the pinned instant."""

    @classmethod
    def today(cls) -> _ServerDate:
        return cls(2026, 3, 14)


def test_seed_import_bounds_actual_dates_on_the_imported_projects_clock(
    client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A seed carries no project zone and the importer sets none, so the imported
    project runs on the workspace clock — and the seed's future bound must be that
    date, not the server's (it mirrors ``actual_date_rules._bound_upper``)."""
    from trueppm_api.apps.projects.seed import SeedValidationError, import_seed, validation
    from trueppm_api.apps.workspace.models import Workspace

    # Seed validation is Django-free, so its fallback clock is ``date.today()``;
    # pin that to the server's date too, or a regression to it would pass here on
    # any real day after the pinned one.
    monkeypatch.setattr(validation, "date", _ServerDate)

    ws = Workspace.load()
    ws.timezone = "America/New_York"
    ws.save()
    owner = User.objects.get(username="clock-pm")

    with pytest.raises(SeedValidationError) as exc:
        import_seed(_seed_with_actual_start(_UTC_TODAY), owner=owner, create_users=True)
    assert any("actual_start" in e for e in exc.value.errors), exc.value.errors

    program = import_seed(_seed_with_actual_start(_NY_TODAY), owner=owner, create_users=True)
    task = Task.objects.get(project__program=program)
    assert task.actual_start == date.fromisoformat(_NY_TODAY)
