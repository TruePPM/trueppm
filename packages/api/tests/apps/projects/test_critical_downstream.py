"""``GET /projects/<pk>/critical-downstream/``: the board badge's counts (#610, ADR-1766)."""

from __future__ import annotations

from datetime import date, timedelta
from itertools import pairwise
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.critical_downstream import LIST_CAP, _reachability
from trueppm_api.apps.projects.models import Calendar, Dependency, Project, Task, TaskStatus

User = get_user_model()


def _project(name: str = "Cascade") -> Project:
    return Project.objects.create(
        name=name,
        start_date=date(2026, 3, 2),
        calendar=Calendar.objects.create(name=f"Cal {name}"),
        code=name[:4].upper(),
    )


@pytest.fixture
def project(db: object) -> Project:
    return _project()


def _client(project: Project, role: int | None) -> APIClient:
    user = User.objects.create_user(username=f"cd-{role}", password="pw")
    if role is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def pm(project: Project) -> APIClient:
    return _client(project, Role.ADMIN)


def _task(project: Project, name: str, **kw: Any) -> Task:
    """A task whose CPM outputs are written directly: this reads them, it never computes."""
    critical = kw.pop("critical", True)
    finish = kw.pop("finish", date(2026, 3, 10))
    task = Task.objects.create(project=project, name=name, duration=1, **kw)
    Task.objects.filter(pk=task.pk).update(is_critical=critical, early_finish=finish)
    return task


def _link(*pairs: tuple[Task, Task]) -> None:
    # bulk_create: these rows only need to be stored, not validated or recalculated.
    Dependency.objects.bulk_create(
        Dependency(predecessor=p, successor=s, dep_type="FS", lag=0, server_version=1)
        for p, s in pairs
    )


def _url(project: Project, task: Task | None = None) -> str:
    base = f"/api/v1/projects/{project.pk}/critical-downstream/"
    return base if task is None else f"{base}{task.pk}/"


def _counts(client: APIClient, project: Project) -> dict[str, int]:
    res = client.get(_url(project))
    assert res.status_code == 200, res.data
    names = {str(t.pk): t.name for t in Task.objects.filter(project=project)}
    return {names[r["task_id"]]: r["downstream_count"] for r in res.data["tasks"]}


def test_counts_direct_and_indirect_critical_tasks(pm: APIClient, project: Project) -> None:
    a, b, c = (_task(project, n) for n in "ABC")
    _link((a, b), (b, c))
    # C has nothing after it, so it is omitted rather than sent as zero.
    assert _counts(pm, project) == {"A": 2, "B": 1}


def test_a_task_reached_twice_counts_once(pm: APIClient, project: Project) -> None:
    a, b, c, d = (_task(project, n) for n in "ABCD")
    _link((a, b), (a, c), (b, d), (c, d))
    assert _counts(pm, project)["A"] == 3


@pytest.mark.parametrize(
    "middle",
    [{"critical": False}, {"status": TaskStatus.COMPLETE}, {"status": TaskStatus.BACKLOG}],
)
def test_only_open_critical_tasks_count_and_carry_the_path(
    pm: APIClient, project: Project, middle: dict[str, Any]
) -> None:
    a, c = _task(project, "A"), _task(project, "C")
    m = _task(project, "M", **middle)
    _link((a, m), (m, c))
    assert _counts(pm, project) == {}


def test_a_summary_link_stands_for_the_leaves_beneath_it(pm: APIClient, project: Project) -> None:
    s1 = _task(project, "S1", wbs_path="1")
    _task(project, "A", wbs_path="1.1")
    _task(project, "B", wbs_path="1.2")
    s2 = _task(project, "S2", wbs_path="2")
    _task(project, "C", wbs_path="2.1")
    _task(project, "D", wbs_path="2.2")
    _link((s1, s2))
    # The summaries themselves are containers and are never counted.
    assert _counts(pm, project) == {"A": 2, "B": 2}


def test_a_stored_cycle_reports_nothing_instead_of_looping() -> None:
    index = {"a": 0, "b": 1, "c": 2, "d": 3}
    reach = _reachability(index, [("a", "b"), ("b", "a"), ("c", "d")], {})
    assert reach == {"a": 0, "b": 0, "c": 1 << 3, "d": 0}


def test_detail_lists_the_tasks_earliest_finish_first(pm: APIClient, project: Project) -> None:
    a = _task(project, "A")
    late = _task(project, "Late", finish=date(2026, 4, 1))
    soon = _task(project, "Soon", finish=date(2026, 3, 20))
    _link((a, late), (a, soon))
    body = pm.get(_url(project, a)).json()
    assert body["downstream_count"] == 2
    assert body["truncated"] is False
    assert [(t["name"], t["finish"]) for t in body["tasks"]] == [
        ("Soon", "2026-03-20"),
        ("Late", "2026-04-01"),
    ]
    assert body["tasks"][0]["qualified_id"].startswith("CASC-T-")


def test_detail_caps_the_list_and_keeps_the_total(pm: APIClient, project: Project) -> None:
    a = _task(project, "A")
    rest = [
        _task(project, f"T{i}", finish=date(2026, 3, 10) + timedelta(days=i))
        for i in range(LIST_CAP + 2)
    ]
    _link(*((a, t) for t in rest))
    body = pm.get(_url(project, a)).json()
    assert body["downstream_count"] == LIST_CAP + 2
    assert len(body["tasks"]) == LIST_CAP
    assert body["truncated"] is True


def test_another_projects_tasks_are_neither_counted_nor_readable(
    pm: APIClient, project: Project
) -> None:
    a, foreign = _task(project, "A"), _task(_project("Other"), "Foreign")
    _link((a, foreign))
    assert _counts(pm, project) == {}
    assert pm.get(_url(project, foreign)).status_code == 404


@pytest.mark.parametrize(
    "role", [None, Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.ADMIN, 350, Role.OWNER]
)
def test_the_server_refuses_exactly_those_it_tells_to_fold(
    project: Project, role: int | None
) -> None:
    """A client that asks only when ``shows_planning_detail`` is true is never refused."""
    task = _task(project, "A")
    client = _client(project, role)
    detail = client.get(f"/api/v1/projects/{project.pk}/")
    shows = detail.status_code == 200 and detail.data["shows_planning_detail"]
    assert shows is (role is not None and role >= Role.SCHEDULER)
    expected = 200 if shows else 403
    assert client.get(_url(project)).status_code == expected
    assert client.get(_url(project, task)).status_code == expected


def test_anonymous_is_refused(project: Project) -> None:
    assert APIClient().get(_url(project)).status_code == 401


def test_query_count_does_not_grow_with_the_project(pm: APIClient, project: Project) -> None:
    def queries() -> int:
        with CaptureQueriesContext(connection) as ctx:
            assert pm.get(_url(project)).status_code == 200
        return len(ctx)

    first = [_task(project, f"T{i}") for i in range(2)]
    _link((first[0], first[1]))
    pm.get(_url(project))
    small = queries()
    chain = [first[1], *(_task(project, f"U{i}") for i in range(25))]
    _link(*pairwise(chain))
    assert queries() == small
