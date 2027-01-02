"""Who may read the history of time entry edits, and the recent tasks (ADR-1810 §4)."""

from __future__ import annotations

import secrets
import uuid
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test import override_settings
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.services import hard_delete_projects
from trueppm_api.apps.agents.models import AgentAction
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_API_FULL,
    SCOPE_API_READ,
    SCOPE_MCP_READ,
    SCOPE_WEBHOOKS_MANAGE,
    ApiToken,
    Project,
    Task,
)
from trueppm_api.apps.timetracking import views
from trueppm_api.apps.timetracking.models import (
    EntryAuthor,
    ReportingLine,
    TimeEntry,
    TimeEntryChange,
    TimesheetSubmission,
    week_monday,
)
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

User = get_user_model()

CHANGES = "/api/v1/me/time-entry-changes/"
RECENT = "/api/v1/me/time-entries/recent-tasks/"
TODAY = timezone.localdate()
MONDAY = week_monday(TODAY)
YESTERDAY = TODAY - timedelta(days=1)

pytestmark = pytest.mark.django_db


def _session(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _token(owner: Any, scope: str, **binding: Any) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        name="t",
        token_hash=sha256_hex(raw),
        token_prefix=raw[:8],
        created_by=owner,
        owner=None if binding else owner,
        scopes=[scope],
        expires_at=timezone.now() + timedelta(days=30),
        **binding,
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c


def _agent(owner: Any) -> APIClient:
    return _token(owner, SCOPE_MCP_READ)


def _project(name: str, user: Any, role: int = Role.MEMBER) -> Project:
    project = Project.objects.create(name=name, start_date=date(2026, 1, 1))
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return project


def _task(project: Project, name: str = "Pour", **fields: Any) -> Task:
    return Task.objects.create(project=project, name=name, duration=1, **fields)


def _entry(user: Any, task: Task | None, **fields: Any) -> TimeEntry:
    fields.setdefault("minutes", 65)
    fields.setdefault("entry_date", TODAY)
    return TimeEntry.objects.create(user=user, task=task, **fields)


def _edit(entry: TimeEntry, *, author: EntryAuthor | None = None, **fields: Any) -> None:
    for name, value in fields.items():
        setattr(entry, name, value)
    if author is not None:
        entry.set_author(author)
    entry.save()


def _read(client: APIClient, **params: Any) -> dict[str, Any]:
    resp = client.get(CHANGES, params)
    assert resp.status_code == 200, resp.content
    return dict(resp.json())


@pytest.fixture
def owner() -> Any:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def project(owner: Any) -> Project:
    return _project("Open", owner)


@pytest.fixture
def task(project: Project) -> Task:
    return _task(project)


@pytest.fixture
def edited(owner: Any, task: Task) -> TimeEntry:
    """65 minutes, edited to 60 by a token and then deleted by the person."""
    entry = _entry(owner, task, note="bolts")
    token = EntryAuthor(
        written_by="token", actor_id=owner.pk, token_id=uuid.uuid4(), token_name="Nightly script"
    )
    _edit(entry, author=token, minutes=60, note="checked bolts")
    entry.set_author(EntryAuthor(written_by="person", actor_id=owner.pk))
    entry.soft_delete(actor=owner)
    return entry


# --- the owner --------------------------------------------------------------------


def test_owner_sees_all(owner: Any, task: Task, edited: TimeEntry) -> None:
    seen = _read(_session(owner))
    assert (seen["truncated"], seen["total_count"]) == (False, 2)
    deleted, changed = seen["results"]
    step = TimeEntryChange.objects.get(kind="edited")
    day = TODAY.isoformat()
    assert changed == {
        "id": str(step.pk),
        "entry": str(edited.pk),
        "kind": "edited",
        "at": changed["at"],
        "task": str(task.pk),
        "project": str(task.project_id),
        "old": {"minutes": 65, "entry_date": day, "note": "bolts", "category": "task"},
        "new": {"minutes": 60, "entry_date": day, "note": "checked bolts", "category": "task"},
        "written_by": "token",
        "token_name": "Nightly script",
        "after_first_submit": False,
        "note_withheld": False,
    }
    assert (deleted["kind"], deleted["new"], deleted["old"]["minutes"]) == ("deleted", None, 60)
    assert (deleted["written_by"], deleted["token_name"]) == ("person", None)
    # By id too, although the entry is deleted; and through their own full-access token.
    assert _read(_session(owner), entry=str(edited.pk)) == seen
    assert _read(_token(owner, SCOPE_API_FULL)) == seen


def test_owner_keeps_the_history_of_a_project_they_left_or_that_is_gone(
    owner: Any, project: Project, edited: TimeEntry
) -> None:
    ProjectMembership.objects.filter(project=project).update(is_deleted=True)
    assert _read(_session(owner))["total_count"] == 2
    hard_delete_projects([project.pk])
    assert _read(_session(owner), entry=str(edited.pk))["total_count"] == 2


def test_owner_reads_notes_on_personal_time(owner: Any) -> None:
    entry = _entry(owner, None, category="pto", note="dentist")
    _edit(entry, minutes=30)
    (row,) = _read(_session(owner))["results"]
    assert (row["old"]["note"], row["new"]["note"]) == ("dentist", "dentist")
    assert (row["task"], row["project"], row["note_withheld"]) == (None, None, False)


def test_range_matches_the_date_before_or_after(owner: Any, task: Task) -> None:
    long_ago = TODAY - timedelta(days=30)
    moved = _entry(owner, task, entry_date=long_ago)
    _edit(moved, entry_date=TODAY)
    stayed = _entry(owner, task, entry_date=long_ago - timedelta(days=1))
    _edit(stayed, minutes=1)
    client = _session(owner)
    # Both changes were made today; only one touches this week.
    assert [r["entry"] for r in _read(client)["results"]] == [str(moved.pk)]
    for day, want in ((TODAY, moved), (long_ago, moved), (stayed.entry_date, stayed)):
        seen = _read(client, start=day.isoformat(), end=day.isoformat())
        assert [r["entry"] for r in seen["results"]] == [str(want.pk)]


def test_after_first_submit(owner: Any, task: Task) -> None:
    last_week = MONDAY - timedelta(days=7)
    entry = _entry(owner, task, entry_date=last_week)
    _edit(entry, minutes=50)
    now = timezone.now()
    TimesheetSubmission.objects.create(
        user=owner, week_start=last_week, submitted_at=now, first_submitted_at=now
    )
    _edit(entry, minutes=40)
    # Moved out of the submitted week into one never submitted: still a change to it.
    _edit(entry, entry_date=MONDAY)
    _edit(entry, minutes=30)
    seen = _read(_session(owner), entry=str(entry.pk))["results"]
    assert [r["after_first_submit"] for r in seen] == [False, True, True, False]


@pytest.mark.parametrize(
    ("params", "field"),
    [
        ({"start": "2026-06-01"}, "end"),
        ({"end": "2026-06-01"}, "start"),
        ({"start": "2026-06-02", "end": "2026-06-01"}, "start"),
        ({"start": "soon", "end": "2026-06-01"}, "start"),
        ({"start": "2026-01-01", "end": "2026-04-03"}, "end"),
        ({"entry": "42"}, "entry"),
        ({"entry": ""}, "entry"),
        ({"entry": str(uuid.uuid4()), "start": "2026-06-01", "end": "2026-06-02"}, "entry"),
    ],
)
def test_bad_parameters_are_refused(owner: Any, params: dict[str, str], field: str) -> None:
    resp = _session(owner).get(CHANGES, params)
    assert resp.status_code == 400
    assert list(resp.json()) == [field]


def test_92_days_is_the_longest_range(owner: Any) -> None:
    assert _read(_session(owner), start="2026-01-01", end="2026-04-02")["results"] == []


# --- everyone else ----------------------------------------------------------------


def test_other_member_admin_and_manager_see_none(
    owner: Any, project: Project, edited: TimeEntry
) -> None:
    """Not by asking for the week, for the entry, or with a parameter naming the owner."""
    readers = []
    for name, role in (("member", Role.MEMBER), ("admin", Role.ADMIN), ("boss", Role.OWNER)):
        reader = User.objects.create_user(username=name, password="pw")
        ProjectMembership.objects.create(project=project, user=reader, role=role)
        readers.append(reader)
    ReportingLine.objects.create(user=owner, manager=readers[2])
    WorkspaceMembership.objects.update_or_create(
        workspace=Workspace.load(), user=readers[1], defaults={"role": WorkspaceRole.OWNER}
    )
    readers.append(User.objects.create_superuser(username="root", password="pw"))
    nothing = {"results": [], "truncated": False, "total_count": 0}
    for reader in readers:
        for client in (_session(reader), _agent(reader)):
            assert _read(client) == nothing
            assert _read(client, user=str(owner.pk), owner_id=str(owner.pk)) == nothing
            # The same answer as an id that never existed, so neither confirms the other.
            assert _read(client, entry=str(edited.pk)) == nothing
            assert _read(client, entry=str(uuid.uuid4())) == nothing


@pytest.mark.parametrize("method", ["post", "put", "patch", "delete"])
def test_the_history_has_no_write(owner: Any, edited: TimeEntry, method: str) -> None:
    assert getattr(_session(owner), method)(CHANGES, {}, format="json").status_code == 405
    assert getattr(_agent(owner), method)(CHANGES, {}, format="json").status_code == 403
    assert TimeEntryChange.objects.count() == 2


def test_credentials(owner: Any, project: Project, task: Task) -> None:
    assert APIClient().get(CHANGES).status_code == 401
    assert APIClient().get(RECENT).status_code == 401
    for scope in (SCOPE_API_READ, SCOPE_WEBHOOKS_MANAGE):
        assert _token(owner, scope).get(CHANGES).status_code in (401, 403)
    assert _token(owner, SCOPE_MCP_READ, project=project).get(CHANGES).status_code == 401
    # An agent cannot log time, so the picker that feeds it stays closed.
    assert _agent(owner).get(RECENT).status_code == 401
    assert _token(owner, SCOPE_API_FULL).get(RECENT).status_code == 200


# --- an agent token -----------------------------------------------------------------


def test_agent_token_rules(owner: Any, edited: TimeEntry) -> None:
    """Project work on an open project comes back whole, but the token is never named."""
    mine, seen = _read(_session(owner)), _read(_agent(owner))
    assert "Nightly script" in str(mine)
    assert "Nightly script" not in str(seen)
    for row in mine["results"]:
        row["token_name"] = None
    assert seen == mine


def test_agent_is_not_told_of_a_closed_project(owner: Any, edited: TimeEntry) -> None:
    closed = _project("Closed", owner)
    secret = _entry(owner, _task(closed), note="secret")
    _edit(secret, minutes=7)
    personal = _entry(owner, _task(closed), category="pto")
    _edit(personal, minutes=8)
    agent = _agent(owner)
    assert _read(agent)["total_count"] == 4
    Project.objects.filter(pk=closed.pk).update(mcp_enabled=False)
    seen = _read(agent)
    assert {r["entry"] for r in seen["results"]} == {str(edited.pk)}
    assert seen["total_count"] == 2
    assert "consent-scoped" in AgentAction.objects.latest("occurred_at").summary
    for entry in (secret, personal):
        assert _read(agent, entry=str(entry.pk))["total_count"] == 0
    assert _read(_session(owner))["total_count"] == 4
    # Purging the project takes its setting along. Its history must not reopen.
    hard_delete_projects([closed.pk])
    assert {r["entry"] for r in _read(agent)["results"]} == {str(edited.pk)}


@pytest.mark.parametrize("how", ["left", "trashed"])
def test_agent_sees_no_project_its_owner_cannot_open(
    owner: Any, project: Project, edited: TimeEntry, how: str
) -> None:
    if how == "left":
        ProjectMembership.objects.filter(project=project).update(is_deleted=True)
    else:
        Project.objects.filter(pk=project.pk).update(is_deleted=True)
    # Another member's live membership is not the owner's.
    other = User.objects.create_user(username="other", password="pw")
    ProjectMembership.objects.create(project=project, user=other, role=Role.MEMBER)
    assert _read(_agent(owner))["total_count"] == 0


@pytest.mark.parametrize("category", ["pto", "admin", "training"])
@pytest.mark.parametrize("side", ["both", "old", "new"])
def test_agent_gets_no_notes_when_either_category_is_personal(
    owner: Any, task: Task, category: str, side: str
) -> None:
    entry = _entry(owner, task, category="task" if side == "new" else category, note="chemo")
    _edit(entry, category="task" if side == "old" else category, note="chemo again")
    (row,) = _read(_agent(owner))["results"]
    assert (row["old"]["note"], row["new"]["note"], row["note_withheld"]) == (None, None, True)
    assert (row["old"]["minutes"], row["new"]["minutes"]) == (65, 65)
    (mine,) = _read(_session(owner))["results"]
    assert (mine["old"]["note"], mine["new"]["note"]) == ("chemo", "chemo again")


@pytest.mark.parametrize("path", [("pto", "task"), ("task", "pto")])
def test_agent_gets_no_notes_from_any_step_of_once_personal_time(
    owner: Any, task: Task, path: tuple[str, str]
) -> None:
    """A step between two project-work versions can still hold the personal note."""
    entry = _entry(owner, task, category=path[0], note="chemo")
    if path[0] == "task":
        _edit(entry, minutes=10)
    _edit(entry, category=path[1])
    if path[1] == "task":
        _edit(entry, note="poured")
    other = _entry(owner, task, note="bolts")
    _edit(other, minutes=5)
    seen = _read(_agent(owner))["results"]
    assert "chemo" not in str(seen)
    withheld = {r["entry"]: r["note_withheld"] for r in seen}
    assert withheld == {str(entry.pk): True, str(other.pk): False}
    assert len(seen) == 3
    assert all(r["note_withheld"] for r in seen if r["entry"] == str(entry.pk))


def test_withholding_does_not_say_whether_there_was_a_note(owner: Any) -> None:
    entry = _entry(owner, None, category="pto", note="")
    _edit(entry, minutes=5)
    (row,) = _read(_agent(owner))["results"]
    assert (row["old"]["note"], row["note_withheld"]) == (None, True)


def test_500_rows_then_truncated(owner: Any, task: Task, monkeypatch: pytest.MonkeyPatch) -> None:
    assert views.TIME_ENTRY_CHANGE_ROWS == 500
    monkeypatch.setattr(views, "TIME_ENTRY_CHANGE_ROWS", 2)
    entry = _entry(owner, task)
    for minutes in (1, 2, 3):
        _edit(entry, minutes=minutes)
    for client in (_session(owner), _agent(owner)):
        seen = _read(client)
        assert [r["new"]["minutes"] for r in seen["results"]] == [3, 2]
        assert (seen["truncated"], seen["total_count"]) == (True, 3)


def test_the_agent_switches_stop_it(owner: Any, edited: TimeEntry) -> None:
    agent = _agent(owner)
    with override_settings(TRUEPPM_MCP_ENABLED=False):
        assert agent.get(CHANGES).status_code == 403
    areas = {"schedule": "read", "dependencies": "read", "baselines": "read"}
    ApiToken.objects.update(agent_scope={**areas, "resources": "none"})
    refused = agent.get(CHANGES)
    assert refused.status_code == 403
    assert refused.data["refusal"]["constraint"] == "capability_scope"


# --- recent tasks -----------------------------------------------------------------


def _recent(client: APIClient, **params: Any) -> list[dict[str, Any]]:
    resp = client.get(RECENT, params)
    assert resp.status_code == 200, resp.content
    return list(resp.json()["results"])


def test_recent_tasks_lists_the_last_entry_of_each(owner: Any, project: Project) -> None:
    Project.objects.filter(pk=project.pk).update(code="PLAT")
    old, new = _task(project, "Old"), _task(project, "New")
    _entry(owner, new, minutes=10, entry_date=YESTERDAY)
    _entry(owner, new, minutes=90)
    _entry(owner, old, minutes=20, entry_date=YESTERDAY)
    _entry(owner, None, category="pto")
    _entry(owner, _task(project, "Ancient"), entry_date=TODAY - timedelta(days=70))
    undone = _entry(owner, _task(project, "Undone"))
    undone.soft_delete(actor=owner)
    other = User.objects.create_user(username="other", password="pw")
    _entry(other, _task(project, "Theirs"))
    first, second = _recent(_session(owner))
    new.refresh_from_db()
    assert first == {
        "task": str(new.pk),
        "name": "New",
        "ref": first["ref"],
        "project": str(project.pk),
        "project_name": "Open",
        "last_minutes": 90,
        "last_entry_date": TODAY.isoformat(),
    }
    assert first["ref"].startswith("PLAT-T-")
    assert (second["name"], second["last_minutes"]) == ("Old", 20)


def test_recent_tasks_skips_tasks_i_cannot_log_to(owner: Any, task: Task) -> None:
    """Each of these is a task the log time route refuses, checked against that route."""
    viewer = _task(_project("Viewer", owner, Role.VIEWER))
    left = _task(_project("Left", owner))
    archived = _task(_project("Archived", owner))
    trashed = _task(_project("Trashed", owner))
    gone = _task(task.project, "Gone")
    phase = _task(task.project, "Phase", wbs_path="7")
    for each in (task, viewer, left, archived, trashed, gone, phase):
        _entry(owner, each)
    _task(task.project, "Child", wbs_path="7.1")
    ProjectMembership.objects.filter(project=left.project).update(is_deleted=True)
    other = User.objects.create_user(username="other", password="pw")
    ProjectMembership.objects.create(project=left.project, user=other, role=Role.MEMBER)
    Project.objects.filter(pk=archived.project_id).update(is_archived=True)
    Project.objects.filter(pk=trashed.project_id).update(is_deleted=True)
    Task.objects.filter(pk=gone.pk).update(is_deleted=True)
    client = _session(owner)
    assert [r["task"] for r in _recent(client, limit=50)] == [str(task.pk)]
    for each in (viewer, left, archived, trashed, gone, phase):
        resp = client.post(f"/api/v1/tasks/{each.pk}/time-entries/", {"minutes": 5}, format="json")
        assert resp.status_code in (400, 403, 404), each.name
    resp = client.post(f"/api/v1/tasks/{task.pk}/time-entries/", {"minutes": 5}, format="json")
    assert resp.status_code == 201


def test_recent_tasks_limit_counts_only_tasks_it_returns(owner: Any, project: Project) -> None:
    for n in range(7):
        _entry(owner, _task(project, f"T{n}"), entry_date=TODAY - timedelta(days=n + 1))
    _entry(owner, _task(_project("Viewer", owner, Role.VIEWER)))
    client = _session(owner)
    assert [r["name"] for r in _recent(client)] == ["T0", "T1", "T2", "T3", "T4"]
    assert [r["name"] for r in _recent(client, limit=1)] == ["T0"]
    for bad in ("0", "51", "-1", "five", "", "1_0"):
        resp = client.get(RECENT, {"limit": bad})
        assert (resp.status_code, list(resp.json())) == (400, ["limit"])


# --- cost -------------------------------------------------------------------------


def _queries(client: APIClient, url: str) -> int:
    with CaptureQueriesContext(connection) as seen:
        assert client.get(url).status_code == 200
    return len(seen)


def test_query_count_is_constant(owner: Any, task: Task) -> None:
    def add(count: int) -> None:
        for n in range(count):
            project = _project(f"P{n}", owner)
            entry = _entry(owner, _task(project), category="pto" if n % 2 else "task", note="n")
            _edit(entry, minutes=10)
            _edit(entry, minutes=20)

    clients = {"person": _session(owner), "agent": _agent(owner)}
    add(2)
    urls = [("person", CHANGES), ("agent", CHANGES), ("person", RECENT)]
    for who, url in urls:
        _queries(clients[who], url)  # warm per-process caches
    few = [_queries(clients[who], url) for who, url in urls]
    add(10)
    assert [_queries(clients[who], url) for who, url in urls] == few
