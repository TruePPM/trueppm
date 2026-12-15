"""``Task.assignee`` follows the task's resource assignments (#5366)."""

from __future__ import annotations

import secrets
from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Project,
    Task,
)
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

User = get_user_model()

URL = "/api/v1/task-resources/"


@pytest.fixture
def project(db: object) -> Project:
    calendar = Calendar.objects.create(name="Std")
    return Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=calendar)


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(project=project, name="T", duration=3)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="admin", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    api = APIClient()
    api.force_authenticate(user=user)
    return api


def _person(project: Project, name: str, *, member: bool = True) -> tuple[Any, Resource]:
    user = User.objects.create_user(username=name, password="pw")
    if member:
        ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    resource = Resource.objects.create(name=name, user=user)
    ProjectResource.objects.create(project=project, resource=resource)
    return user, resource


def _assign(client: APIClient, task: Task, resource: Resource) -> str:
    res = client.post(URL, {"task": str(task.pk), "resource": str(resource.pk), "units": "1.00"})
    assert res.status_code == 201, res.data
    return str(TaskResource.objects.get(task=task, resource=resource).pk)


def _assignee(task: Task) -> Any:
    task.refresh_from_db()
    return task.assignee_id


@pytest.mark.django_db
def test_first_assignment_fills_an_empty_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    ana, res = _person(project, "ana")
    version = task.server_version
    _assign(client, task, res)
    assert _assignee(task) == ana.pk
    assert task.server_version > version


@pytest.mark.django_db
def test_add_then_remove_moves_the_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    ana, ana_res = _person(project, "ana")
    bo, bo_res = _person(project, "bo")
    first = _assign(client, task, ana_res)
    _assign(client, task, bo_res)
    assert _assignee(task) == ana.pk
    assert client.delete(f"{URL}{first}/").status_code == 204
    assert _assignee(task) == bo.pk


@pytest.mark.django_db
def test_removing_the_only_assignment_clears_the_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    _, res = _person(project, "ana")
    row = _assign(client, task, res)
    assert client.delete(f"{URL}{row}/").status_code == 204
    assert _assignee(task) is None


@pytest.mark.django_db
def test_repointing_hands_the_task_to_the_new_person(
    client: APIClient, project: Project, task: Task
) -> None:
    _, zed_res = _person(project, "zed")
    _, amy_res = _person(project, "amy")
    cy, cy_res = _person(project, "cy")
    row = _assign(client, task, zed_res)
    _assign(client, task, amy_res)
    res = client.patch(f"{URL}{row}/", {"resource": str(cy_res.pk)})
    assert res.status_code == 200, res.data
    assert _assignee(task) == cy.pk


@pytest.mark.django_db
def test_assignee_set_without_an_assignment_is_left_alone(
    client: APIClient, project: Project, task: Task
) -> None:
    ana, _ = _person(project, "ana")
    _, bo_res = _person(project, "bo")
    Task.objects.filter(pk=task.pk).update(assignee=ana)
    row = _assign(client, task, bo_res)
    assert client.delete(f"{URL}{row}/").status_code == 204
    assert _assignee(task) == ana.pk


@pytest.mark.django_db
def test_non_member_resource_never_becomes_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    _, res = _person(project, "guest", member=False)
    _assign(client, task, res)
    assert _assignee(task) is None


@pytest.mark.django_db
def test_forced_roster_removal_moves_the_assignee(
    client: APIClient, project: Project, task: Task
) -> None:
    _, ana_res = _person(project, "ana")
    bo, bo_res = _person(project, "bo")
    _assign(client, task, ana_res)
    _assign(client, task, bo_res)
    roster = ProjectResource.objects.get(project=project, resource=ana_res)
    res = client.delete(f"/api/v1/project-resources/{roster.pk}/?force=true")
    assert res.status_code == 200, res.data
    assert _assignee(task) == bo.pk


@pytest.mark.django_db
def test_nested_assignments_list_the_assignee_first(
    client: APIClient, project: Project, task: Task
) -> None:
    zed, zed_res = _person(project, "zed")
    _, amy_res = _person(project, "amy")
    _, bo_res = _person(project, "bo")
    for resource in (zed_res, bo_res, amy_res):
        _assign(client, task, resource)
    assert _assignee(task) == zed.pk
    res = client.get(f"/api/v1/tasks/{task.pk}/")
    assert [a["resource_name"] for a in res.data["assignments"]] == ["zed", "amy", "bo"]


@pytest.mark.django_db
def test_summary_task_assignee_is_cleared_never_moved(
    client: APIClient, project: Project, task: Task
) -> None:
    ana, ana_res = _person(project, "ana")
    _, bo_res = _person(project, "bo")
    first = _assign(client, task, ana_res)
    _assign(client, task, bo_res)
    assert _assignee(task) == ana.pk
    # The rows predate the task becoming a parent.
    Task.objects.filter(pk=task.pk).update(wbs_path="1")
    Task.objects.create(project=project, name="Child", duration=1, wbs_path="1.1")
    assert client.delete(f"{URL}{first}/").status_code == 204
    assert _assignee(task) is None


@pytest.mark.django_db
@pytest.mark.parametrize("ineligible", ["deactivated_account", "removed_membership"])
def test_ineligible_person_never_inherits_the_task(
    client: APIClient, project: Project, task: Task, ineligible: str
) -> None:
    _, ana_res = _person(project, "ana")
    bo, bo_res = _person(project, "bo")
    first = _assign(client, task, ana_res)
    _assign(client, task, bo_res)
    if ineligible == "deactivated_account":
        User.objects.filter(pk=bo.pk).update(is_active=False)
    else:
        ProjectMembership.objects.filter(project=project, user=bo).update(is_deleted=True)
    assert client.delete(f"{URL}{first}/").status_code == 204
    assert _assignee(task) is None


class _Effects:
    """The side effects an assignee move shares with a ``PATCH`` of the field."""

    def __init__(self, broadcast: MagicMock, webhooks: MagicMock, notify: MagicMock) -> None:
        self.broadcast, self.webhooks, self.notify = broadcast, webhooks, notify

    def assignee_broadcasts(self) -> int:
        return sum(
            call.kwargs.get("changed_fields") == ["assignee"]
            for call in self.broadcast.call_args_list
        )

    def assignee_webhooks(self) -> list[str]:
        names = ("task.assigned", "task.assignee_changed")
        return [c.args[1] for c in self.webhooks.call_args_list if c.args[1] in names]

    def assignee_notices(self) -> list[list[str]]:
        return [c.args[1] for c in self.notify.call_args_list if c.args[0] == "task.assigned"]


def _capture_effects(capture: Callable[..., Any], write: Callable[[], Any]) -> _Effects:
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_task_updated") as broadcast,
        patch("trueppm_api.apps.projects.views._dispatch_webhooks") as webhooks,
        patch("trueppm_api.apps.projects.views._notify_event") as notify,
    ):
        with capture(execute=True):
            res = write()
        assert res.status_code in (200, 201, 204), res.data
    return _Effects(broadcast, webhooks, notify)


@pytest.mark.django_db
def test_assignee_move_emits_each_event_once(
    client: APIClient,
    project: Project,
    task: Task,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    _, ana_res = _person(project, "ana")
    bo, bo_res = _person(project, "bo")
    first = _assign(client, task, ana_res)
    _assign(client, task, bo_res)

    effects = _capture_effects(
        django_capture_on_commit_callbacks, lambda: client.delete(f"{URL}{first}/")
    )

    assert effects.assignee_broadcasts() == 1
    assert effects.assignee_webhooks() == ["task.assignee_changed"]
    assert effects.assignee_notices() == [[str(bo.pk)]]


@pytest.mark.django_db
def test_units_only_patch_emits_no_assignee_events(
    client: APIClient,
    project: Project,
    task: Task,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    _, ana_res = _person(project, "ana")
    row = _assign(client, task, ana_res)

    effects = _capture_effects(
        django_capture_on_commit_callbacks,
        lambda: client.patch(f"{URL}{row}/", {"units": "0.50"}),
    )

    assert effects.assignee_broadcasts() == 0
    assert effects.assignee_webhooks() == []
    assert effects.assignee_notices() == []


@pytest.mark.django_db
def test_actor_is_not_notified_of_their_own_assignment(
    client: APIClient,
    project: Project,
    task: Task,
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    admin = User.objects.get(username="admin")
    resource = Resource.objects.create(name="admin", user=admin)
    ProjectResource.objects.create(project=project, resource=resource)

    effects = _capture_effects(
        django_capture_on_commit_callbacks,
        lambda: client.post(
            URL, {"task": str(task.pk), "resource": str(resource.pk), "units": "1.00"}
        ),
    )

    assert _assignee(task) == admin.pk
    assert effects.assignee_broadcasts() == 1
    assert effects.assignee_webhooks() == ["task.assigned"]
    assert effects.assignee_notices() == []


def _agent_token(user: Any, *, resources: str, schedule: str) -> tuple[str, ApiToken]:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    token = ApiToken.objects.create(
        owner=user,
        name="agent",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=user,
        scopes=[SCOPE_MCP_READ],
        agent_scope={"resources": resources, "schedule": schedule},
    )
    return raw, token


@pytest.mark.django_db
@pytest.mark.parametrize(("schedule", "syncs"), [("none", False), ("read", False), ("write", True)])
def test_agent_needs_schedule_write_to_move_the_assignee(
    client: APIClient, project: Project, task: Task, schedule: str, syncs: bool
) -> None:
    ana, res = _person(project, "ana")
    row = _assign(client, task, res)
    admin = User.objects.get(username="admin")
    _, token = _agent_token(admin, resources="write", schedule=schedule)
    # force_authenticate skips the authenticator, which refuses agent tokens here.
    agent = APIClient()
    agent.force_authenticate(user=admin, token=token)

    assert agent.delete(f"{URL}{row}/").status_code == 204
    assert not TaskResource.objects.filter(pk=row).exists()
    assert _assignee(task) == (None if syncs else ana.pk)


@pytest.mark.django_db
def test_agent_token_does_not_authenticate_on_assignment_writes(
    client: APIClient, project: Project, task: Task
) -> None:
    _, res = _person(project, "ana")
    row = _assign(client, task, res)
    raw, _ = _agent_token(User.objects.get(username="admin"), resources="write", schedule="write")
    agent = APIClient()
    agent.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")

    assert agent.delete(f"{URL}{row}/").status_code == 401
    assert TaskResource.objects.filter(pk=row).exists()
