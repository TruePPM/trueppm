"""Task/sprint model hygiene (#1781).

Four of the six findings in the issue were still live on main:

1. The legacy ``ON_HOLD`` status was writable, and sprint close neither completed nor
   carried it over, so it stayed linked to a closed sprint.
2. ``committed_sprint_tasks`` (the ADR-0102 commitment helper) counted epics, which
   ``CommittedTaskManager`` excludes.
3. ADR-0101 guardrails ran on an update that assigned a sprint, but not on a create
   carrying one, over REST or through a sync-upload create.
4. The sync pull served a summary row's stored ``percent_complete`` instead of the
   rollup the REST task API serves.
"""

from __future__ import annotations

import uuid
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.inbound_sync import _resolve_status
from trueppm_api.apps.projects.models import (
    Calendar,
    GuardrailLevel,
    GuardrailPolicySource,
    Project,
    ProjectGuardrailPolicy,
    Sprint,
    SprintState,
    Task,
    TaskStatus,
    TaskType,
    committed_sprint_tasks,
)
from trueppm_api.apps.projects.services import (
    _sprint_rollup_aggregates,
    apply_carry_over,
    snapshot_completed_metrics,
    snapshot_sprint_task_outcomes,
)

User = get_user_model()


@pytest.fixture
def owner(db: object) -> Any:
    return User.objects.create_user(username="owner1781", password="pw")


@pytest.fixture
def project(owner: Any) -> Project:
    cal = Calendar.objects.create(name="Standard")
    p = Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=cal)
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    return p


@pytest.fixture
def client(owner: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )


@pytest.fixture
def next_sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S2",
        start_date=date(2026, 1, 19),
        finish_date=date(2026, 1, 30),
        state=SprintState.PLANNED,
    )


# --------------------------------------------------------------------------- #
# 1. ON_HOLD
# --------------------------------------------------------------------------- #


def test_on_hold_refused_on_create(client: APIClient, project: Project) -> None:
    resp = client.post(
        "/api/v1/tasks/",
        {"project": str(project.pk), "name": "T", "duration": 1, "status": "ON_HOLD"},
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "legacy_status"
    assert not Task.objects.filter(name="T").exists()


def test_on_hold_refused_on_update(client: APIClient, project: Project) -> None:
    task = Task.objects.create(project=project, name="T", wbs_path="1", duration=1)
    resp = client.patch(f"/api/v1/tasks/{task.pk}/", {"status": "ON_HOLD"}, format="json")
    assert resp.status_code == 400
    assert resp.data["code"] == "legacy_status"
    task.refresh_from_db()
    assert task.status == TaskStatus.NOT_STARTED


def test_legacy_on_hold_row_can_echo_its_status(client: APIClient, project: Project) -> None:
    # A row written before the refusal is still editable while it keeps ON_HOLD: a
    # write that re-sends the value it already holds is not a change.
    task = Task.objects.create(
        project=project, name="T", wbs_path="1", duration=1, status=TaskStatus.ON_HOLD
    )
    resp = client.patch(
        f"/api/v1/tasks/{task.pk}/", {"status": "ON_HOLD", "name": "Renamed"}, format="json"
    )
    assert resp.status_code == 200, resp.data
    task.refresh_from_db()
    assert task.name == "Renamed"
    assert task.status == TaskStatus.ON_HOLD


def test_on_hold_carries_to_next_sprint(
    project: Project, sprint: Sprint, next_sprint: Sprint
) -> None:
    task = Task.objects.create(
        project=project, name="Held", wbs_path="1", status=TaskStatus.ON_HOLD, sprint=sprint
    )
    snapshot_sprint_task_outcomes(sprint, carry_over_to=str(next_sprint.pk))
    moved = apply_carry_over(sprint, str(next_sprint.pk))
    task.refresh_from_db()
    assert moved == [str(task.pk)]
    assert task.sprint_id == next_sprint.pk
    assert task.status == TaskStatus.ON_HOLD  # a sprint target moves the FK only
    outcome = sprint.task_outcomes.get(task=task)
    assert outcome.disposition == "carried"


def test_on_hold_folds_to_backlog_on_backlog_carry_over(project: Project, sprint: Sprint) -> None:
    task = Task.objects.create(
        project=project, name="Held", wbs_path="1", status=TaskStatus.ON_HOLD, sprint=sprint
    )
    before = task.server_version
    apply_carry_over(sprint, "backlog")
    task.refresh_from_db()
    assert task.sprint_id is None
    assert task.status == TaskStatus.BACKLOG
    assert task.server_version > before  # saved, so the offline delta picks it up


def test_inbound_status_map_folds_on_hold(project: Project) -> None:
    from types import SimpleNamespace

    token = SimpleNamespace(status_map={"parked": "ON_HOLD"}, token_prefix="tp_x")
    assert _resolve_status("parked", token) == TaskStatus.BACKLOG.value  # type: ignore[arg-type]


def test_new_token_status_map_refuses_on_hold(client: APIClient, project: Project) -> None:
    from trueppm_api.apps.projects.serializers import ProjectApiTokenCreateSerializer

    ser = ProjectApiTokenCreateSerializer(data={"name": "t", "status_map": {"parked": "ON_HOLD"}})
    assert not ser.is_valid()
    assert "status_map" in ser.errors


# --------------------------------------------------------------------------- #
# 2. Epics are not committed sprint scope
# --------------------------------------------------------------------------- #


def test_epic_in_sprint_is_not_committed_scope(project: Project, sprint: Sprint) -> None:
    story = Task.objects.create(
        project=project, name="Story", wbs_path="1", sprint=sprint, story_points=3
    )
    Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="2",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
    )
    assert list(committed_sprint_tasks(sprint.pk)) == [story]
    committed, _ = _sprint_rollup_aggregates([sprint])
    assert committed[sprint.pk] == 3


def test_completed_epic_does_not_count_toward_velocity(project: Project, sprint: Sprint) -> None:
    Task.objects.create(
        project=project,
        name="Story",
        wbs_path="1",
        sprint=sprint,
        story_points=3,
        status=TaskStatus.COMPLETE,
    )
    Task.objects.create(
        project=project,
        name="Epic",
        wbs_path="2",
        sprint=sprint,
        story_points=8,
        type=TaskType.EPIC,
        status=TaskStatus.COMPLETE,
    )
    snapshot_completed_metrics(sprint)  # sets the fields; the close transaction saves
    assert sprint.completed_points == 3
    assert sprint.completed_task_count == 1


# --------------------------------------------------------------------------- #
# 3. Guardrails on create-with-sprint
# --------------------------------------------------------------------------- #


def _block_window(project: Project) -> None:
    ProjectGuardrailPolicy.objects.create(
        project=project,
        levels={"task_outside_sprint_window": GuardrailLevel.BLOCK},
        source=GuardrailPolicySource.OWNER,
    )


def test_create_into_sprint_blocked_by_escalated_guardrail(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    _block_window(project)
    resp = client.post(
        "/api/v1/tasks/",
        {
            "project": str(project.pk),
            "name": "Late",
            "duration": 1,
            "sprint": str(sprint.pk),
            "planned_start": "2026-02-02",
        },
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "guardrail_blocked"
    assert resp.data["rule"] == "task_outside_sprint_window"
    assert not Task.objects.filter(name="Late").exists()


def test_create_into_sprint_warns_at_default_level(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    resp = client.post(
        "/api/v1/tasks/",
        {
            "project": str(project.pk),
            "name": "Late",
            "duration": 1,
            "sprint": str(sprint.pk),
            "planned_start": "2026-02-02",
        },
        format="json",
    )
    assert resp.status_code == 201, resp.data
    rules = [w["rule"] for w in resp.data.get("warnings", [])]
    assert rules == ["task_outside_sprint_window"]


def test_create_inside_sprint_window_is_clean(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    _block_window(project)
    resp = client.post(
        "/api/v1/tasks/",
        {
            "project": str(project.pk),
            "name": "Fits",
            "duration": 1,
            "sprint": str(sprint.pk),
            "planned_start": "2026-01-06",
        },
        format="json",
    )
    assert resp.status_code == 201, resp.data
    assert [w for w in resp.data.get("warnings", []) if w["rule"] != "dropped_fields"] == []


def test_sync_create_into_sprint_blocked_by_escalated_guardrail(
    client: APIClient, project: Project, sprint: Sprint
) -> None:
    _block_window(project)
    task_id = str(uuid.uuid4())
    resp = client.post(
        f"/api/v1/projects/{project.pk}/sync/",
        {
            "client_batch_id": str(uuid.uuid4()),
            "changes": {
                "tasks": {
                    "created": [
                        {
                            "id": task_id,
                            "name": "Late",
                            "sprint": str(sprint.pk),
                            "planned_start": "2026-02-02",
                        }
                    ],
                    "updated": [],
                    "deleted": [],
                }
            },
        },
        format="json",
    )
    assert resp.status_code == 400
    assert not Task.objects.filter(pk=task_id).exists()


# --------------------------------------------------------------------------- #
# 4. Sync pull serves the rollup percent
# --------------------------------------------------------------------------- #


def test_sync_pull_serves_summary_rollup_percent(client: APIClient, project: Project) -> None:
    parent = Task.objects.create(
        project=project, name="Phase", wbs_path="1", duration=2, percent_complete=0
    )
    Task.objects.create(project=project, name="A", wbs_path="1.1", duration=1, percent_complete=100)
    Task.objects.create(project=project, name="B", wbs_path="1.2", duration=1, percent_complete=20)

    rest = client.get(f"/api/v1/tasks/{parent.pk}/")
    assert rest.status_code == 200
    resp = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": "0"})
    assert resp.status_code == 200
    rows = {r["id"]: r for r in resp.data["changes"]["tasks"]["updated"]}
    synced = rows[str(parent.pk)]["percent_complete"]
    assert synced == pytest.approx(60.0)
    assert synced == pytest.approx(float(rest.data["percent_complete"]))
    # A leaf still serves its own stored value.
    leaf = next(r for r in rows.values() if r["name"] == "B")
    assert float(leaf["percent_complete"]) == pytest.approx(20.0)
