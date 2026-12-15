"""``assignee_is_overallocated`` describes the Owner the client shows (#5354).

The task drawer's At a glance strip renders ``assignments[0]`` as the Owner and the
over-allocated badge beside it. The flag was computed for ``Task.assignee``, which a
reassignment through ``TaskResource`` leaves on the previous person, so after
Clara -> Alex the strip read "Alex Rivera, over-allocated" from Clara's load. The flag
now follows the first assignment in ``TASK_ASSIGNMENT_ORDER``, and the nested
``assignments`` list is serialized in that same order so the client's first row and
the server's are one row.
"""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task, TaskStatus
from trueppm_api.apps.resources.models import Resource, TaskResource

User = get_user_model()

DAY = (date(2026, 3, 2), date(2026, 3, 6))


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Std", working_days=31, hours_per_day=8.0)
    return Project.objects.create(name="Atlas", start_date=date(2026, 3, 2), calendar=cal)


@pytest.fixture
def pm(db: object) -> Any:
    return User.objects.create_user(username="pm_5354", password="pw")


@pytest.fixture
def client(pm: Any, project: Project) -> APIClient:
    ProjectMembership.objects.create(project=project, user=pm, role=Role.OWNER)
    c = APIClient()
    c.force_authenticate(user=pm)
    return c


def _person(name: str) -> tuple[Any, Resource]:
    user = User.objects.create_user(username=name.lower().replace(" ", "_"), password="pw")
    return user, Resource.objects.create(name=name, max_units=Decimal("1.0"), user=user)


def _task(project: Project, name: str, assignee: Any = None) -> Task:
    return Task.objects.create(
        project=project,
        name=name,
        assignee=assignee,
        status=TaskStatus.IN_PROGRESS,
        early_start=DAY[0],
        early_finish=DAY[1],
    )


def _overload(project: Project, res: Resource) -> None:
    """Give ``res`` a full-time task on the same days, so one more unit is too many."""
    TaskResource.objects.create(
        task=_task(project, f"load-{res.name}"), resource=res, units=Decimal("1.0")
    )


def _rows(client: APIClient, project: Project) -> dict[str, dict[str, Any]]:
    resp = client.get(f"/api/v1/tasks/?project={project.pk}&page_size=50")
    assert resp.status_code == 200, resp.content
    rows = resp.data["results"] if isinstance(resp.data, dict) else resp.data
    return {r["name"]: r for r in rows}


def _reassign(task: Task, old: Resource, new: Resource) -> None:
    """Reassign the way the drawer's Assignees section does: TaskResource only.

    ``Task.assignee`` is left on the previous person on purpose -- that stale FK is
    the state the strip was reading the badge from.
    """
    TaskResource.objects.filter(task=task, resource=old).delete()
    TaskResource.objects.create(task=task, resource=new, units=Decimal("0.5"))


@pytest.mark.django_db
class TestFlagFollowsReassignment:
    def test_old_owner_overloaded_new_owner_not_clears_the_flag(
        self, client: APIClient, project: Project
    ) -> None:
        clara_user, clara = _person("Clara Okafor")
        _, alex = _person("Alex Rivera")
        _overload(project, clara)
        task = _task(project, "spec", assignee=clara_user)
        TaskResource.objects.create(task=task, resource=clara, units=Decimal("0.5"))
        # Control: Clara owns it and holds 1.5 units that week.
        assert _rows(client, project)["spec"]["assignee_is_overallocated"] is True

        _reassign(task, clara, alex)
        task.refresh_from_db()
        assert task.assignee_id == clara_user.pk  # the stale FK the badge used to read
        row = _rows(client, project)["spec"]
        assert row["assignments"][0]["resource_name"] == "Alex Rivera"
        # Alex holds 0.5 units: the badge must not report Clara's load next to his name.
        assert row["assignee_is_overallocated"] is False
        assert row["assignee_load_includes_estimate"] is False

    def test_new_owner_overloaded_sets_the_flag_despite_stale_assignee(
        self, client: APIClient, project: Project
    ) -> None:
        clara_user, clara = _person("Clara Okafor")
        _, alex = _person("Alex Rivera")
        _overload(project, alex)
        task = _task(project, "spec", assignee=clara_user)
        TaskResource.objects.create(task=task, resource=clara, units=Decimal("0.5"))
        assert _rows(client, project)["spec"]["assignee_is_overallocated"] is False

        _reassign(task, clara, alex)
        row = _rows(client, project)["spec"]
        assert row["assignments"][0]["resource_name"] == "Alex Rivera"
        assert row["assignee_is_overallocated"] is True

    def test_retrieve_agrees_with_the_list(self, client: APIClient, project: Project) -> None:
        clara_user, clara = _person("Clara Okafor")
        _, alex = _person("Alex Rivera")
        _overload(project, clara)
        task = _task(project, "spec", assignee=clara_user)
        TaskResource.objects.create(task=task, resource=alex, units=Decimal("0.5"))
        resp = client.get(f"/api/v1/tasks/{task.pk}/")
        assert resp.status_code == 200, resp.content
        assert resp.data["assignee_is_overallocated"] is False

    def test_userless_first_resource_does_not_borrow_the_assignees_load(
        self, client: APIClient, project: Project
    ) -> None:
        # A resource with no linked user has no per-person load to measure. Falling
        # back to Task.assignee here would put the assignee's load beside the
        # resource's name, which is the bug this fixes.
        clara_user, clara = _person("Clara Okafor")
        crane = Resource.objects.create(name="Crane", max_units=Decimal("1.0"))
        _overload(project, clara)
        task = _task(project, "lift", assignee=clara_user)
        TaskResource.objects.create(task=task, resource=crane, units=Decimal("1.0"))
        row = _rows(client, project)["lift"]
        assert row["assignments"][0]["resource_name"] == "Crane"
        assert row["assignee_is_overallocated"] is False

    def test_no_assignment_still_reads_the_bare_assignee(
        self, client: APIClient, project: Project
    ) -> None:
        # The #3059 population: a task whose only assignment signal is Task.assignee.
        # The client shows no Owner for it, and the API keeps describing the assignee.
        clara_user, clara = _person("Clara Okafor")
        _overload(project, clara)
        _task(project, "bare", assignee=clara_user)
        row = _rows(client, project)["bare"]
        assert row["assignments"] == []
        assert row["assignee_is_overallocated"] is True
        assert row["assignee_load_includes_estimate"] is True


@pytest.mark.django_db
class TestAssignmentOrder:
    def _two_owner_task(self, project: Project) -> tuple[Task, Resource, Resource]:
        _, zed = _person("Zed Quinn")
        _, amy = _person("Amy Lowe")
        task = _task(project, "pair")
        # Inserted Zed first: the read order must not depend on insertion order.
        TaskResource.objects.create(task=task, resource=zed, units=Decimal("0.5"))
        TaskResource.objects.create(task=task, resource=amy, units=Decimal("0.5"))
        return task, zed, amy

    def test_assignments_are_listed_by_resource_name(
        self, client: APIClient, project: Project
    ) -> None:
        task, _, _ = self._two_owner_task(project)
        names = [a["resource_name"] for a in _rows(client, project)["pair"]["assignments"]]
        assert names == ["Amy Lowe", "Zed Quinn"]
        detail = client.get(f"/api/v1/tasks/{task.pk}/").data
        assert [a["resource_name"] for a in detail["assignments"]] == names
        slim = client.get("/api/v1/schedule-tasks/", {"project": str(project.pk)}).data
        pair = next(r for r in slim["results"] if r["name"] == "pair")
        assert [a["resource_name"] for a in pair["assignments"]] == names

    def test_flag_describes_the_first_listed_assignment_only(
        self, client: APIClient, project: Project
    ) -> None:
        _, zed, amy = self._two_owner_task(project)
        _overload(project, zed)
        # Zed is over-allocated but listed second; the Owner shown is Amy.
        assert _rows(client, project)["pair"]["assignee_is_overallocated"] is False
        _overload(project, amy)
        assert _rows(client, project)["pair"]["assignee_is_overallocated"] is True

    def test_the_assignee_is_the_owner_the_flag_describes(
        self, client: APIClient, project: Project
    ) -> None:
        task, zed, amy = self._two_owner_task(project)
        Task.objects.filter(pk=task.pk).update(assignee_id=zed.user_id)
        _overload(project, amy)
        row = _rows(client, project)["pair"]
        assert row["assignments"][0]["resource_id"] == str(zed.pk)
        assert row["assignee_is_overallocated"] is False
        _overload(project, zed)
        assert _rows(client, project)["pair"]["assignee_is_overallocated"] is True

    def test_same_name_resources_tie_break_on_id(self, client: APIClient, project: Project) -> None:
        _, first = _person("Sam Hill")
        second_user = User.objects.create_user(username="sam_hill_2", password="pw")
        second = Resource.objects.create(
            name="Sam Hill", max_units=Decimal("1.0"), user=second_user
        )
        task = _task(project, "twins")
        rows = [
            TaskResource.objects.create(task=task, resource=r, units=Decimal("0.5"))
            for r in (first, second)
        ]
        # The tie-break is the assignment row's own id (Postgres orders a uuid the way
        # its lowercase hex string sorts).
        lo, hi = (tr.resource for tr in sorted(rows, key=lambda tr: str(tr.pk)))
        _overload(project, lo)
        row = _rows(client, project)["twins"]
        assert [a["resource_id"] for a in row["assignments"]] == [str(lo.pk), str(hi.pk)]
        assert row["assignee_is_overallocated"] is True
