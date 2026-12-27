"""Project-wide full-text search over task notes (#751).

The endpoint must show exactly the notes the per-task list shows: the RBAC,
cross-project, deleted-task, deleted-note and trashed-project cases below are that
contract.
"""

from __future__ import annotations

from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task, TaskNote
from trueppm_api.apps.projects.note_search_views import search_notes, split_headline

User = get_user_model()
pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def _mute_broadcasts() -> object:
    with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
        yield


@pytest.fixture
def calendar() -> Calendar:
    return Calendar.objects.create(name="Standard")


def _project(calendar: Calendar, name: str) -> Project:
    return Project.objects.create(name=name, start_date=date(2026, 1, 1), calendar=calendar)


def _task(project: Project, name: str, wbs: str = "1") -> Task:
    return Task.objects.create(project=project, name=name, duration=1, wbs_path=wbs)


def _user(username: str, project: Project | None = None, role: int = Role.MEMBER, **kw: Any) -> Any:
    user = User.objects.create_user(username=username, password="pw", **kw)
    if project is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _url(project: Project) -> str:
    return f"/api/v1/projects/{project.pk}/notes/search/"


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return _project(calendar, "Alpha")


@pytest.fixture
def task(project: Project) -> Task:
    return _task(project, "Foundation")


@pytest.fixture
def viewer(project: Project) -> Any:
    return _user("viewer", project, Role.VIEWER)


def _note(task: Task, body: str, author: Any = None) -> TaskNote:
    return TaskNote.objects.create(task=task, body=body, author=author)


def _ids(response: Any) -> list[str]:
    assert response.status_code == 200, response.content
    return [row["id"] for row in response.json()["results"]]


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.ADMIN, Role.OWNER])
def test_every_project_role_can_search(project: Project, task: Task, role: int) -> None:
    note = _note(task, "the vendor slipped")
    user = _user("u", project, role)
    assert _ids(_client(user).get(_url(project), {"search": "vendor"})) == [str(note.pk)]


def test_non_member_and_anonymous_are_refused(project: Project, task: Task) -> None:
    _note(task, "the vendor slipped")
    assert _client(_user("outsider")).get(_url(project), {"search": "vendor"}).status_code == 403
    assert APIClient().get(_url(project), {"search": "vendor"}).status_code == 401


def test_removed_member_is_refused(project: Project, task: Task, viewer: Any) -> None:
    ProjectMembership.objects.filter(user=viewer).update(is_deleted=True)
    assert _client(viewer).get(_url(project), {"search": "x"}).status_code == 403


def test_no_cross_project_leak(
    calendar: Calendar, project: Project, task: Task, viewer: Any
) -> None:
    other = _project(calendar, "Beta")
    ProjectMembership.objects.create(project=other, user=viewer, role=Role.OWNER)
    mine = _note(task, "vendor here")
    _note(_task(other, "Elsewhere"), "vendor there", author=viewer)
    assert _ids(_client(viewer).get(_url(project), {"search": "vendor"})) == [str(mine.pk)]
    # The author-name arm of the OR is scoped to the project too.
    assert _ids(_client(viewer).get(_url(project), {"search": "viewer"})) == []


def test_deleted_note_and_deleted_task_are_hidden(
    project: Project, task: Task, viewer: Any
) -> None:
    author = _user("zed", project)
    _note(task, "vendor gone", author=author).soft_delete(actor=author)
    doomed = _task(project, "Doomed", "2")
    _note(doomed, "vendor on a deleted task", author=author)
    doomed.soft_delete()
    client = _client(viewer)
    assert _ids(client.get(_url(project), {"search": "vendor"})) == []
    assert _ids(client.get(_url(project), {"search": "zed"})) == []


def test_trashed_project_serves_nothing(project: Project, task: Task, viewer: Any) -> None:
    _note(task, "vendor")
    Project.objects.filter(pk=project.pk).update(is_deleted=True)
    assert _client(viewer).get(_url(project), {"search": "vendor"}).status_code == 403


def test_archived_project_is_still_readable(project: Project, task: Task, viewer: Any) -> None:
    note = _note(task, "vendor")
    Project.objects.filter(pk=project.pk).update(is_archived=True)
    assert _ids(_client(viewer).get(_url(project), {"search": "vendor"})) == [str(note.pk)]


@pytest.mark.parametrize(
    "term",
    ["", "   ", "the and of", '"', '"unterminated', "a & | ! :*", "((((", "-", "x" * 5000],
)
def test_odd_queries_never_fail(project: Project, task: Task, viewer: Any, term: str) -> None:
    _note(task, "the vendor slipped and recovered")
    assert _ids(_client(viewer).get(_url(project), {"search": term})) == []


def test_nul_byte_is_refused_not_a_500(project: Project, viewer: Any) -> None:
    assert _client(viewer).get(_url(project), {"search": "a\x00b"}).status_code == 400


def test_missing_term_returns_an_empty_page(project: Project, task: Task, viewer: Any) -> None:
    _note(task, "vendor")
    assert _client(viewer).get(_url(project)).json() == {
        "count": 0,
        "next": None,
        "previous": None,
        "results": [],
    }


def test_q_is_not_an_alias(project: Project, task: Task, viewer: Any) -> None:
    """The endpoint never shipped with ``q``, so there is no old name to keep."""
    _note(task, "vendor")
    assert _ids(_client(viewer).get(_url(project), {"q": "vendor"})) == []


def test_long_query_is_cut_not_refused(project: Project, task: Task, viewer: Any) -> None:
    note = _note(task, "vendor")
    term = "vendor" + " " * 200 + "unrelated"
    assert _ids(_client(viewer).get(_url(project), {"search": term})) == [str(note.pk)]


def test_stemming_and_web_search_operators(project: Project, task: Task, viewer: Any) -> None:
    blocked = _note(task, "blockers on the permit")
    client = _client(viewer)
    assert _ids(client.get(_url(project), {"search": "blocker"})) == [str(blocked.pk)]
    assert _ids(client.get(_url(project), {"search": "blocker -permit"})) == []
    assert _ids(client.get(_url(project), {"search": '"permit blockers"'})) == []


def test_ranking_puts_the_denser_match_first(project: Project, task: Task, viewer: Any) -> None:
    strong = _note(task, "permit permit permit")
    weak = _note(task, "a long note about many other things that mentions a permit once")
    # ``weak`` is newer, so recency alone would order it first.
    ids = _ids(_client(viewer).get(_url(project), {"search": "permit"}))
    assert ids == [str(strong.pk), str(weak.pk)]


def test_matches_author_name(project: Project, task: Task, viewer: Any) -> None:
    author = _user("jdoe", project, first_name="Jordan", last_name="Doe")
    theirs = _note(task, "nothing relevant", author=author)
    _note(task, "nothing relevant either", author=viewer)
    client = _client(viewer)
    for term in ("jordan doe", "jdo"):
        assert _ids(client.get(_url(project), {"search": term})) == [str(theirs.pk)]


def test_result_shape_excerpt_offsets_and_breadcrumb(project: Project, viewer: Any) -> None:
    _task(project, "Site", "1")
    _task(project, "Civil", "1.2")
    leaf = _task(project, "Footings", "1.2.3")
    author = _user("jdoe", project, first_name="Jordan", last_name="Doe")
    note = _note(leaf, "<script>alert(1)</script> The \U0001f6a7 permit is late", author=author)
    body = _client(viewer).get(_url(project), {"search": "permit"}).json()
    (row,) = body["results"]
    assert row["id"] == str(note.pk)
    assert "<script" not in row["excerpt"]
    assert [row["excerpt"][h["start"] : h["end"]] for h in row["highlights"]] == ["permit"]
    assert row["author"]["display_name"] == "Jordan Doe"
    assert row["created_at"] and row["edited_at"] is None
    assert row["task"]["name"] == "Footings"
    assert [a["name"] for a in row["task"]["ancestors"]] == ["Site", "Civil"]


def test_split_headline_drops_unpaired_markers() -> None:
    assert split_headline("a\x03 \x02bc\x03 d\x02") == ("a bc d", [{"start": 2, "end": 4}])


def test_results_are_paginated(project: Project, task: Task, viewer: Any) -> None:
    TaskNote.objects.bulk_create([TaskNote(task=task, body=f"permit {i}") for i in range(55)])
    client = _client(viewer)
    first = client.get(_url(project), {"search": "permit"}).json()
    second = client.get(_url(project), {"search": "permit", "page": 2}).json()
    assert (first["count"], len(first["results"]), len(second["results"])) == (55, 50, 5)
    assert not {r["id"] for r in first["results"]} & {r["id"] for r in second["results"]}


def test_query_count_does_not_grow_with_results(project: Project, viewer: Any) -> None:
    client = _client(viewer)

    def count() -> int:
        with CaptureQueriesContext(connection) as ctx:
            assert client.get(_url(project), {"search": "permit"}).status_code == 200
        return len(ctx.captured_queries)

    _task(project, "Root", "1")
    author = _user("a0", project)
    _note(_task(project, "c", "1.1"), "permit", author=author)
    one = count()
    for i in range(2, 9):
        _note(_task(project, f"c{i}", f"1.{i}"), "permit", author=_user(f"a{i}", project))
    assert count() == one


def test_search_uses_the_gin_index(project: Project, calendar: Calendar) -> None:
    """The expression in the query must stay identical to the indexed one."""
    other = _project(calendar, "Beta")
    for p in (project, other):
        tasks = [_task(p, f"t{i}", str(i)) for i in range(1, 41)]
        TaskNote.objects.bulk_create(
            [
                TaskNote(task=t, body=f"routine progress update number {i}")
                for t in tasks
                for i in range(60)
            ]
        )
    _note(Task.objects.filter(project=project).first(), "the crane permit")
    with connection.cursor() as cursor:
        cursor.execute("ANALYZE projects_tasknote")
        cursor.execute("ANALYZE projects_task")
    plan = search_notes(TaskNote.objects.all(), str(project.pk), "crane").explain()
    assert "ix_tasknote_body_fts" in plan, plan
