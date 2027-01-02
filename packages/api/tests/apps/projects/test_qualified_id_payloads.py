"""Payloads the MCP tools read cite objects by qualified id and project key (#3888)."""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import (
    ProgramMembership,
    ProjectMembership,
    Role,
)
from trueppm_api.apps.integrations.models import TaskLink
from trueppm_api.apps.projects.models import (
    Calendar,
    Program,
    Project,
    Sprint,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.services import velocity_summary_unfiltered

pytestmark = pytest.mark.django_db


@pytest.fixture
def world() -> dict[str, Any]:
    user = get_user_model().objects.create_user(username="pm", password="pw")
    program = Program.objects.create(name="Prog")
    ProgramMembership.objects.create(program=program, user=user, role=Role.OWNER)
    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(
        name="Platform",
        code="PLAT",
        program=program,
        start_date=date(2026, 1, 1),
        calendar=calendar,
    )
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    today = timezone.localdate()
    sprint = Sprint.objects.create(
        project=project,
        name="Active",
        start_date=today,
        finish_date=today + timedelta(days=13),
        state=SprintState.ACTIVE,
    )
    closed = Sprint.objects.create(
        project=project,
        name="Closed",
        start_date=today - timedelta(days=28),
        finish_date=today - timedelta(days=15),
        state=SprintState.COMPLETED,
        completed_points=5,
    )
    task = Task.objects.create(
        project=project, name="Wire OAuth", wbs_path="1", duration=3, assignee=user, sprint=sprint
    )
    loose = Task.objects.create(project=project, name="Loose", wbs_path="2", duration=1)
    TaskLink.objects.create(task=task, url="https://example.com/x")
    for obj in (task, loose, sprint, closed):
        obj.refresh_from_db()
    client = APIClient()
    client.force_authenticate(user=user)
    return {
        "client": client,
        "program": program,
        "project": project,
        "task": task,
        "loose": loose,
        "sprint": sprint,
        "closed": closed,
    }


def _ref(obj: Any, marker: str) -> str:
    return f"PLAT-{marker}-{int(obj.short_id, 16)}"


def _get(world: dict[str, Any], path: str) -> Any:
    response = world["client"].get(f"/api/v1/{path}")
    assert response.status_code == 200, response.content
    return response.json()


def test_assets_cite_the_task_and_the_project_key(world: dict[str, Any]) -> None:
    (row,) = _get(world, "assets/?mine=true")["results"]
    assert row["task"]["qualified_id"] == _ref(world["task"], "T")
    assert row["project"]["code"] == "PLAT"


def test_sprint_rows_cite_the_sprint(world: dict[str, Any]) -> None:
    pid = world["project"].pk
    # The service, not the endpoint: the ADR-0104 audience gate may strip the series.
    (entry,) = velocity_summary_unfiltered(pid)["sprints"]
    assert entry["qualified_id"] == _ref(world["closed"], "SP")
    (active,) = _get(world, "me/work/")["active_sprints"]
    assert active["qualified_id"] == _ref(world["sprint"], "SP")


def test_classification_and_unscheduled_cite_tasks(world: dict[str, Any]) -> None:
    pid, loose = world["project"].pk, world["loose"]
    state = _get(world, f"projects/{pid}/tasks/{loose.pk}/classification/")
    assert state["qualified_id"] == _ref(loose, "T")
    unscheduled = _get(world, f"projects/{pid}/unscheduled/")
    assert unscheduled["qualified_ids"][str(loose.pk)] == _ref(loose, "T")


def test_program_rollup_carries_the_key_only_for_members(world: dict[str, Any]) -> None:
    hidden = Project.objects.create(
        name="Hidden",
        code="HIDE",
        program=world["program"],
        start_date=date(2026, 1, 1),
        calendar=world["project"].calendar,
    )
    rows = _get(world, f"programs/{world['program'].pk}/rollup/")["projects"]
    codes = {row["id"]: row["code"] for row in rows}
    assert codes[str(world["project"].pk)] == "PLAT"
    assert codes.get(str(hidden.pk), "") == ""
