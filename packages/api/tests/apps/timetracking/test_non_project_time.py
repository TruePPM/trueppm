"""Non-project time with no task: PTO, admin, training (ADR-1495 §4 amendment, #5243)."""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import IntegrityError, transaction
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task
from trueppm_api.apps.timetracking.models import (
    ReportingLine,
    TimeEntry,
    TimeEntryCategory,
    TimesheetStatus,
    TimesheetSubmission,
)

User = get_user_model()

TODAY = timezone.localdate()
MONDAY = TODAY - timedelta(days=TODAY.weekday())
WEEK = MONDAY.isoformat()
URL = "/api/v1/me/time-entries/"


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def world(db: object) -> dict[str, Any]:
    cal = Calendar.objects.create(name="Standard")
    project = Project.objects.create(name="P1", start_date=date(2026, 1, 1), calendar=cal)
    task = Task.objects.create(project=project, name="Build", duration=1)
    owner = User.objects.create_user(username="owner", password="pw")
    other = User.objects.create_user(username="other", password="pw")
    manager = User.objects.create_user(username="manager", password="pw")
    for u in (owner, other):
        ProjectMembership.objects.create(project=project, user=u, role=Role.MEMBER)
    ReportingLine.objects.create(user=owner, manager=manager, updated_by=manager)
    return {"project": project, "task": task, "owner": owner, "other": other, "manager": manager}


def _create(user: Any, **body: Any) -> Any:
    payload = {"minutes": 480, "entry_date": TODAY.isoformat(), "category": "pto", **body}
    return _client(user).post(URL, payload, format="json")


def _week(user: Any) -> dict[str, Any]:
    end = MONDAY + timedelta(days=6)
    resp = _client(user).get(URL, {"from": WEEK, "to": end.isoformat()})
    assert resp.status_code == 200
    data: dict[str, Any] = resp.json()
    return data


@pytest.mark.parametrize("category", ["pto", "admin", "training"])
def test_owner_records_taskless_non_project_time(world: dict[str, Any], category: str) -> None:
    resp = _create(world["owner"], category=category, note="Course")
    assert resp.status_code == 201, resp.content
    body = resp.json()
    assert body["task"] is None
    assert body["category"] == category
    assert body["user"] == world["owner"].pk
    entry = TimeEntry.objects.get(pk=body["id"])
    assert entry.task_id is None and entry.user == world["owner"]


def test_weekly_read_returns_taskless_entry_with_null_labels(world: dict[str, Any]) -> None:
    _client(world["owner"]).post(
        f"/api/v1/tasks/{world['task'].pk}/time-entries/",
        {"minutes": 60, "entry_date": TODAY.isoformat()},
        format="json",
    )
    _create(world["owner"], minutes=120)
    data = _week(world["owner"])
    by_task = {r["task"]: r for r in data["results"]}
    pto = by_task[None]
    assert pto["category"] == "pto"
    for field in ("task_short_id", "task_name", "project", "project_code", "project_name"):
        assert pto[field] is None
    assert by_task[str(world["task"].pk)]["project_name"] == "P1"
    assert data["totals"]["by_cell"][f"|{TODAY.isoformat()}"] == 120
    assert data["totals"]["week_minutes"] == 180


def test_user_with_no_project_membership_may_record(world: dict[str, Any]) -> None:
    loner = User.objects.create_user(username="loner", password="pw")
    assert _create(loner).status_code == 201
    assert len(_week(loner)["results"]) == 1


@pytest.mark.parametrize("body", [{"category": "task"}, {"category": None}, {}])
def test_create_requires_a_non_project_category(world: dict[str, Any], body: Any) -> None:
    payload: dict[str, Any] = {"minutes": 60, "entry_date": TODAY.isoformat(), **body}
    resp = _client(world["owner"]).post(URL, payload, format="json")
    assert resp.status_code == 400
    assert not TimeEntry.objects.exists()


def test_create_error_carries_the_code(world: dict[str, Any]) -> None:
    resp = _client(world["owner"]).post(
        URL, {"minutes": 60, "entry_date": TODAY.isoformat()}, format="json"
    )
    assert resp.status_code == 400
    assert "category" in resp.json() or "non_project_category_required" in resp.content.decode()


def test_body_task_is_ignored_on_create(world: dict[str, Any]) -> None:
    resp = _create(world["owner"], task=str(world["task"].pk))
    assert resp.status_code == 201
    assert resp.json()["task"] is None


def test_create_validates_minutes_and_date(world: dict[str, Any]) -> None:
    assert _create(world["owner"], minutes=0).status_code == 400
    future = (TODAY + timedelta(days=5)).isoformat()
    assert _create(world["owner"], entry_date=future).status_code == 400


def test_anonymous_cannot_record(world: dict[str, Any]) -> None:
    resp = APIClient().post(URL, {"minutes": 60, "category": "pto"}, format="json")
    assert resp.status_code == 401


def test_owner_edits_and_deletes_own_taskless_entry(world: dict[str, Any]) -> None:
    eid = _create(world["owner"]).json()["id"]
    c = _client(world["owner"])
    resp = c.patch(f"{URL}{eid}/", {"minutes": 240, "category": "training"}, format="json")
    assert resp.status_code == 200, resp.content
    assert resp.json()["minutes"] == 240 and resp.json()["category"] == "training"
    assert c.delete(f"{URL}{eid}/").status_code == 204
    assert TimeEntry.objects.get(pk=eid).is_deleted is True


def test_patch_cannot_turn_taskless_entry_into_project_work(world: dict[str, Any]) -> None:
    eid = _create(world["owner"]).json()["id"]
    resp = _client(world["owner"]).patch(f"{URL}{eid}/", {"category": "task"}, format="json")
    assert resp.status_code == 400
    assert "non_project_category_required" in resp.content.decode() or "category" in resp.json()
    assert TimeEntry.objects.get(pk=eid).category == TimeEntryCategory.PTO


def test_another_user_cannot_read_edit_or_delete(world: dict[str, Any]) -> None:
    eid = _create(world["owner"]).json()["id"]
    c = _client(world["other"])
    assert c.patch(f"{URL}{eid}/", {"minutes": 1}, format="json").status_code == 404
    assert c.delete(f"{URL}{eid}/").status_code == 404
    assert _week(world["other"])["results"] == []
    assert TimeEntry.objects.get(pk=eid).minutes == 480


def test_db_check_requires_a_task_for_project_work(world: dict[str, Any]) -> None:
    with pytest.raises(IntegrityError), transaction.atomic():
        TimeEntry.objects.create(
            user=world["owner"], task=None, minutes=60, category=TimeEntryCategory.TASK
        )
    # A task-less non-project entry, and a legacy non-project entry on a task, both hold.
    TimeEntry.objects.create(user=world["owner"], task=None, minutes=60, category="admin")
    TimeEntry.objects.create(user=world["owner"], task=world["task"], minutes=60, category="pto")


def test_approved_week_locks_taskless_create(world: dict[str, Any]) -> None:
    TimesheetSubmission.objects.create(
        user=world["owner"],
        week_start=MONDAY,
        submitted_at=timezone.now(),
        status=TimesheetStatus.APPROVED,
    )
    resp = _create(world["owner"])
    assert resp.status_code == 409
    assert resp.json()["code"] == "timesheet_week_approved"


def test_taskless_time_is_in_no_project_rollup(world: dict[str, Any]) -> None:
    from trueppm_api.apps.projects.cost import _load_inputs
    from trueppm_api.apps.resources.models import Resource
    from trueppm_api.apps.resources.services import _rate_scope_project_ids

    TimeEntry.objects.create(user=world["owner"], task=world["task"], minutes=60)
    for cat in ("pto", "admin", "training"):
        TimeEntry.objects.create(user=world["owner"], task=None, minutes=600, category=cat)
    rows = _load_inputs([world["project"].pk]).time_rows
    assert [row["m"] for row in rows] == [60]
    resource = Resource.objects.create(name="Owner", user=world["owner"])
    assert _rate_scope_project_ids(resource) == [world["project"].pk]
    # The ``task__isnull=False`` guard is what keeps a None id out of the id set; the
    # ``Project`` lookup alone would drop it silently, so assert on the loggers query.
    from unittest import mock

    from trueppm_api.apps.projects.models import Project

    seen: list[set[Any]] = []
    real = Project.objects.filter

    def spy(*a: Any, **k: Any) -> Any:
        if "id__in" in k:
            seen.append(set(k["id__in"]))
        return real(*a, **k)

    with mock.patch.object(Project.objects, "filter", side_effect=spy):
        _rate_scope_project_ids(resource)
    assert seen and all(None not in ids for ids in seen)


def test_taskless_time_is_outside_project_sync_scope(world: dict[str, Any]) -> None:
    project_entry = TimeEntry.objects.create(user=world["owner"], task=world["task"], minutes=60)
    eid = _create(world["owner"]).json()["id"]
    resp = _client(world["owner"]).get(f"/api/v1/projects/{world['project'].pk}/sync/?since=0")
    assert resp.status_code == 200
    te = resp.data["changes"]["time_entries"]
    synced = {str(r["id"]) for bucket in ("created", "updated") for r in te[bucket]}
    assert str(project_entry.pk) in synced  # the delta does carry time entries
    assert eid not in synced
    # No owning project, so the sequence allocator draws nothing for it.
    taskless = TimeEntry.objects.get(pk=eid)
    assert taskless.sync_project_id is None
    assert not taskless.sync_seq
    project_entry.refresh_from_db()
    assert project_entry.sync_project_id == world["project"].pk
    assert project_entry.sync_seq


def test_sync_project_is_null_for_taskless_rows_on_save_and_bulk_create(
    world: dict[str, Any],
) -> None:
    """``SyncProjectMixin`` derives ``None`` with no task, and the project with one."""
    project_before = Project.objects.get(pk=world["project"].pk).last_sync_version
    saved = TimeEntry.objects.create(
        user=world["owner"], task=None, category=TimeEntryCategory.PTO, minutes=60
    )
    bulk_taskless, bulk_task = TimeEntry.objects.bulk_create(
        [
            TimeEntry(user=world["owner"], task=None, category="training", minutes=30),
            TimeEntry(user=world["owner"], task_id=world["task"].pk, minutes=45),
        ]
    )
    assert saved.sync_project_id is None and not saved.sync_seq
    assert bulk_taskless.sync_project_id is None
    assert bulk_task.sync_project_id == world["project"].pk
    rows = {r.pk: r for r in TimeEntry.objects.filter(pk__in=[saved.pk, bulk_taskless.pk])}
    assert all(r.sync_project_id is None for r in rows.values())
    # The task-less save drew nothing from the project's sequence.
    assert Project.objects.get(pk=world["project"].pk).last_sync_version == project_before


def test_sync_project_follows_task_on_save(world: dict[str, Any]) -> None:
    """A task-bound row derives its project on save, unchanged by the null tolerance."""
    entry = TimeEntry.objects.create(user=world["owner"], task=world["task"], minutes=60)
    assert entry.sync_project_id == world["project"].pk
    assert entry.sync_seq


def test_manager_sees_taskless_entry_without_its_note(world: dict[str, Any]) -> None:
    _create(world["owner"], note="Dentist", minutes=90)
    _client(world["owner"]).post(f"/api/v1/me/timesheets/{WEEK}/submit/")
    queue = _client(world["manager"]).get(f"/api/v1/me/reports/?week={WEEK}").json()
    assert queue["results"][0]["week_minutes"] == 90
    detail = _client(world["manager"]).get(
        f"/api/v1/me/reports/{world['owner'].pk}/timesheets/{WEEK}/"
    )
    assert detail.status_code == 200, detail.content
    (entry,) = detail.json()["entries"]
    assert entry["restricted"] is False
    assert entry["task"] is None and entry["project"] is None
    assert entry["category"] == "pto" and entry["minutes"] == 90
    assert entry["note"] == ""  # health detail lands in PTO notes; withheld from the manager


def test_manager_can_approve_a_week_holding_taskless_time(world: dict[str, Any]) -> None:
    _create(world["owner"])
    _client(world["owner"]).post(f"/api/v1/me/timesheets/{WEEK}/submit/")
    resp = _client(world["manager"]).post(
        f"/api/v1/me/reports/{world['owner'].pk}/timesheets/{WEEK}/approve/"
    )
    assert resp.status_code == 200, resp.content


def test_manager_member_of_project_never_sees_note_on_non_task_category(
    world: dict[str, Any],
) -> None:
    # The note is withheld by CATEGORY: a manager who IS a project member still gets a
    # blank note on a task-bound PTO entry, while a task-category note stays visible.
    ProjectMembership.objects.create(
        project=world["project"], user=world["manager"], role=Role.MEMBER
    )
    pto = TimeEntry.objects.create(
        user=world["owner"],
        task=world["task"],
        minutes=60,
        entry_date=TODAY,
        note="chemo",
        category="pto",
    )
    work = TimeEntry.objects.create(
        user=world["owner"],
        task=world["task"],
        minutes=120,
        entry_date=TODAY,
        note="built it",
        category="task",
    )
    _client(world["owner"]).post(f"/api/v1/me/timesheets/{WEEK}/submit/")
    detail = _client(world["manager"]).get(
        f"/api/v1/me/reports/{world['owner'].pk}/timesheets/{WEEK}/"
    )
    assert detail.status_code == 200, detail.content
    by_id = {e["id"]: e for e in detail.json()["entries"]}
    assert by_id[str(pto.pk)]["note"] == ""
    assert by_id[str(pto.pk)]["restricted"] is False
    assert by_id[str(work.pk)]["note"] == "built it"
