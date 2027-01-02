"""Entry ids made on the device, and edits that name a version (ADR-1810 §5).

One test per row of the create contract, and one per check the id must come before: time
that was saved is never answered as refused, and never logged twice.
"""

from __future__ import annotations

import threading
import uuid
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.idempotency.models import IdempotencyKey
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import SCOPE_MCP_READ, ApiToken, Project, Task
from trueppm_api.apps.sync.tasks import _do_reap
from trueppm_api.apps.timetracking import entry_ids, services
from trueppm_api.apps.timetracking.models import (
    TimeEntry,
    TimeEntryChange,
    TimesheetStatus,
    TimesheetSubmission,
    week_monday,
)
from trueppm_api.apps.webhooks.models import Webhook, WebhookDelivery

User = get_user_model()
TODAY = timezone.localdate()
ME = "/api/v1/me/time-entries/"
CONFLICT = {"detail": "This entry id is already in use.", "code": "entry_id_conflict"}
DELETED = {"detail": "This entry was deleted.", "code": "entry_deleted"}


@pytest.fixture
def user(db: object) -> Any:
    return User.objects.create_user(username="logger", password="pw")


@pytest.fixture
def other(db: object) -> Any:
    return User.objects.create_user(username="colleague", password="pw")


@pytest.fixture
def task(user: Any, other: Any) -> Task:
    project = Project.objects.create(name="P", start_date=date(2026, 4, 1))
    for person in (user, other):
        ProjectMembership.objects.create(project=project, user=person, role=Role.MEMBER)
    return Task.objects.create(project=project, name="Pour", duration=1)


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def client(user: Any) -> APIClient:
    return _client(user)


@pytest.fixture(params=["task", "non_project"])
def route(request: pytest.FixtureRequest, task: Task) -> tuple[str, dict[str, Any]]:
    """Each create route with a full body for it."""
    body = {
        "id": str(uuid.uuid4()),
        "minutes": 65,
        "entry_date": TODAY.isoformat(),
        "note": "bolts",
    }
    if request.param == "task":
        return _url(task), {**body, "category": "task"}
    return ME, {**body, "category": "admin"}


def _url(task: Task) -> str:
    return f"/api/v1/tasks/{task.pk}/time-entries/"


def _approve_week(user: Any) -> None:
    TimesheetSubmission.objects.create(
        user=user,
        week_start=week_monday(TODAY),
        submitted_at=timezone.now(),
        status=TimesheetStatus.APPROVED,
    )


# --- the table ------------------------------------------------------------------


def test_new_id_creates_the_entry_under_it(client: APIClient, route: Any) -> None:
    url, body = route
    resp = client.post(url, body, format="json")
    assert resp.status_code == 201, resp.content
    assert resp.json()["id"] == body["id"]
    assert str(TimeEntry.objects.get().pk) == body["id"]


def test_repeat_returns_the_entry_once(client: APIClient, route: Any) -> None:
    url, body = route
    first = client.post(url, body, format="json")
    again = client.post(url, body, format="json")
    assert again.status_code == 200, again.content
    assert again.json() == first.json()
    assert TimeEntry.objects.count() == 1


@pytest.mark.parametrize(
    "change",
    [
        {"minutes": 64},
        {"entry_date": (TODAY - timedelta(days=1)).isoformat()},
        {"note": "nuts"},
        {"category": "training"},
    ],
    ids=lambda c: next(iter(c)),
)
def test_other_body_is_a_conflict(client: APIClient, route: Any, change: dict[str, Any]) -> None:
    url, body = route
    client.post(url, body, format="json")
    resp = client.post(url, {**body, **change}, format="json")
    assert (resp.status_code, resp.json()) == (422, CONFLICT)
    entry = TimeEntry.objects.get()
    assert (entry.minutes, entry.note, entry.server_version) == (65, "bolts", 1)


def test_same_body_on_another_task_is_a_conflict(client: APIClient, task: Task) -> None:
    second = Task.objects.create(project=task.project, name="Cure", duration=1)
    body = {"id": str(uuid.uuid4()), "minutes": 30}
    client.post(_url(task), body, format="json")
    assert client.post(_url(second), body, format="json").json() == CONFLICT
    assert client.post(ME, {**body, "category": "pto"}, format="json").json() == CONFLICT
    assert TimeEntry.objects.count() == 1


@pytest.mark.parametrize("state", ["live", "deleted", "cleaned_up"])
def test_other_users_id_answers_like_a_mismatch(
    client: APIClient, other: Any, route: Any, state: str
) -> None:
    """Byte for byte, and with the very body the colleague sent."""
    url, body = route
    theirs = _client(other)
    theirs.post(url, body, format="json")
    mine = {**body, "id": str(uuid.uuid4())}
    client.post(url, mine, format="json")
    mismatch = client.post(url, {**mine, "minutes": 1}, format="json")
    if state != "live":
        theirs.delete(f"{ME}{body['id']}/")
    if state == "cleaned_up":
        TimeEntry.objects.filter(pk=body["id"]).delete()
    resp = client.post(url, body, format="json")
    assert resp.status_code == mismatch.status_code == 422
    assert resp.content == mismatch.content


def test_deleted_id_is_gone(client: APIClient, route: Any) -> None:
    url, body = route
    client.post(url, body, format="json")
    client.delete(f"{ME}{body['id']}/")
    resp = client.post(url, body, format="json")
    assert (resp.status_code, resp.json()) == (410, DELETED)


def test_deleted_id_still_refused_after_cleanup(client: APIClient, task: Task) -> None:
    body = {"id": str(uuid.uuid4()), "minutes": 30}
    client.post(_url(task), body, format="json")
    client.delete(f"{ME}{body['id']}/")
    TimeEntry.objects.update(deleted_at=timezone.now() - timedelta(days=400))
    _do_reap()
    assert not TimeEntry.objects.exists()
    resp = client.post(_url(task), body, format="json")
    assert (resp.status_code, resp.json()) == (410, DELETED)
    assert not TimeEntry.objects.exists()


# --- the order of the checks ----------------------------------------------------


def test_repeat_after_edit_returns_current_entry(client: APIClient, route: Any) -> None:
    """Compared with what was first saved, answered with what is there now."""
    url, body = route
    client.post(url, body, format="json")
    client.patch(f"{ME}{body['id']}/", {"minutes": 50}, format="json")
    client.patch(f"{ME}{body['id']}/", {"minutes": 40, "note": "x"}, format="json")
    resp = client.post(url, body, format="json")
    assert resp.status_code == 200
    data = resp.json()
    assert (data["minutes"], data["note"], data["server_version"]) == (40, "x", 3)
    assert data["original"] == {
        "minutes": 65,
        "entry_date": TODAY.isoformat(),
        "note": "bolts",
        "note_withheld": False,
    }
    edited_body = {**body, "minutes": 40, "note": "x"}
    assert client.post(url, edited_body, format="json").json() == CONFLICT


def test_repeat_works_after_week_is_approved(client: APIClient, user: Any, route: Any) -> None:
    url, body = route
    client.post(url, body, format="json")
    _approve_week(user)
    assert client.post(url, body, format="json").status_code == 200
    fresh = client.post(url, {**body, "id": str(uuid.uuid4())}, format="json")
    assert (fresh.status_code, fresh.json()["code"]) == (409, "time_week_locked")


def test_repeat_works_after_the_date_window_closed(
    client: APIClient, route: Any, settings: Any
) -> None:
    url, body = route
    body["entry_date"] = (TODAY - timedelta(days=3)).isoformat()
    client.post(url, body, format="json")
    settings.TIMETRACKING_BACKDATE_DAYS = 2
    assert client.post(url, body, format="json").status_code == 200
    fresh = client.post(url, {**body, "id": str(uuid.uuid4())}, format="json")
    assert fresh.status_code == 400
    assert list(fresh.json()) == ["entry_date"]


@pytest.mark.parametrize("lost", ["demoted", "removed", "archived", "task_deleted"])
def test_repeat_works_after_access_ends(
    client: APIClient, user: Any, task: Task, lost: str
) -> None:
    body = {"id": str(uuid.uuid4()), "minutes": 30}
    client.post(_url(task), body, format="json")
    membership = ProjectMembership.objects.get(user=user)
    if lost == "demoted":
        membership.role = Role.VIEWER
        membership.save()
    elif lost == "removed":
        membership.soft_delete()
    elif lost == "archived":
        Project.objects.update(is_archived=True)
    else:
        Task.objects.update(is_deleted=True)
    assert client.post(_url(task), body, format="json").status_code == 200
    fresh = client.post(_url(task), {**body, "id": str(uuid.uuid4())}, format="json")
    assert fresh.status_code == (404 if lost in ("removed", "task_deleted") else 403)
    assert TimeEntry.objects.count() == 1


def test_shape_is_checked_before_the_id_and_the_date_before_the_role(
    client: APIClient, user: Any, task: Task
) -> None:
    body = {"id": str(uuid.uuid4()), "minutes": 30}
    client.post(_url(task), body, format="json")
    assert client.post(_url(task), {**body, "minutes": 0}, format="json").status_code == 400
    ProjectMembership.objects.filter(user=user).update(role=Role.VIEWER)
    old = {**body, "id": str(uuid.uuid4()), "entry_date": "2001-01-01"}
    assert client.post(_url(task), old, format="json").status_code == 400
    # With no id the role still answers first, as it did before ids existed.
    del old["id"]
    assert client.post(_url(task), old, format="json").status_code == 403


@pytest.mark.parametrize("bad", ["nope", "", None])
def test_malformed_id_is_a_field_error(client: APIClient, route: Any, bad: Any) -> None:
    url, body = route
    resp = client.post(url, {**body, "id": bad}, format="json")
    assert resp.status_code == 400
    assert "id" in resp.json()
    assert not TimeEntry.objects.exists()


def test_undated_repeat_on_a_later_day_is_still_a_repeat(client: APIClient, task: Task) -> None:
    """No date means "today", and today has moved on by the time a late repeat arrives."""
    body = {"id": str(uuid.uuid4()), "minutes": 30}
    client.post(_url(task), body, format="json")
    TimeEntry.objects.update(entry_date=TODAY - timedelta(days=5))
    assert client.post(_url(task), body, format="json").status_code == 200


def test_patch_cannot_change_the_id(client: APIClient, route: Any) -> None:
    url, body = route
    client.post(url, body, format="json")
    resp = client.patch(f"{ME}{body['id']}/", {"id": str(uuid.uuid4())}, format="json")
    assert resp.json()["id"] == body["id"]


# --- two sends at once ----------------------------------------------------------


@pytest.mark.django_db(transaction=True)
def test_two_sends_at_once_make_one_entry(
    user: Any, task: Task, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both look the id up before either inserts, so the primary key has to decide."""
    # A webhook sends only while whoever registered it still administers the project.
    ProjectMembership.objects.filter(user=user).update(role=Role.OWNER)
    Webhook.objects.create(
        project=task.project,
        url="https://example.com/hook",
        secret="s" * 32,
        events=["time_entry.logged"],
        created_by=user,
    )
    both_looked = threading.Barrier(2, timeout=10)
    real = services.log_time

    def log_time(**kwargs: Any) -> TimeEntry:
        both_looked.wait()
        return real(**kwargs)

    monkeypatch.setattr(services, "log_time", log_time)
    body = {"id": str(uuid.uuid4()), "minutes": 30, "entry_date": TODAY.isoformat()}
    answers: list[tuple[int, Any]] = []

    def send() -> None:
        try:
            resp = _client(user).post(_url(task), body, format="json")
            answers.append((resp.status_code, resp.json()))
        finally:
            connection.close()

    workers = [threading.Thread(target=send) for _ in range(2)]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join(20)
    assert sorted(status for status, _ in answers) == [200, 201]
    assert answers[0][1] == answers[1][1]
    assert TimeEntry.objects.count() == 1
    assert WebhookDelivery.objects.count() == 1


def _race(monkeypatch: pytest.MonkeyPatch, meanwhile: Any) -> None:
    """Run ``meanwhile`` after the id was found unused and before the insert."""
    real = services.log_time

    def log_time(**kwargs: Any) -> TimeEntry:
        monkeypatch.setattr(services, "log_time", real)
        meanwhile()
        return real(**kwargs)

    monkeypatch.setattr(services, "log_time", log_time)


def test_losing_send_is_a_repeat_even_if_the_week_was_approved_between(
    client: APIClient, user: Any, route: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    url, body = route

    def saved_and_approved() -> None:
        assert client.post(url, body, format="json").status_code == 201
        _approve_week(user)

    _race(monkeypatch, saved_and_approved)
    assert client.post(url, body, format="json").status_code == 200
    assert TimeEntry.objects.count() == 1


def test_losing_to_a_colleagues_id_is_a_conflict(
    client: APIClient, other: Any, route: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    url, body = route
    _race(monkeypatch, lambda: _client(other).post(url, body, format="json"))
    resp = client.post(url, body, format="json")
    assert (resp.status_code, resp.json()) == (422, CONFLICT)


def test_entry_created_and_edited_between_the_two_reads_is_not_deleted(
    client: APIClient, user: Any, task: Task
) -> None:
    """History without a row and without a deletion step is a create still in flight."""
    entry_id = uuid.uuid4()
    client.post(_url(task), {"id": str(entry_id), "minutes": 30}, format="json")
    client.patch(f"{ME}{entry_id}/", {"minutes": 20}, format="json")
    step = TimeEntryChange.objects.get()
    TimeEntry.objects.filter(pk=entry_id)._raw_delete("default")  # type: ignore[attr-defined]
    sent = entry_ids.SentEntry(entry_id, task.pk, step.old_minutes, None, "", "task")
    assert entry_ids.find_saved(user, sent) is None


# --- Idempotency-Key ------------------------------------------------------------


@pytest.mark.parametrize("refusal", ["conflict", "deleted", "locked"])
def test_refusal_is_not_stored_by_idempotency_key(
    client: APIClient, user: Any, task: Task, refusal: str
) -> None:
    body = {"id": str(uuid.uuid4()), "minutes": 30}
    key = {"HTTP_IDEMPOTENCY_KEY": "k"}
    expected = {"conflict": 422, "deleted": 410, "locked": 409}[refusal]
    if refusal == "locked":
        _approve_week(user)
    else:
        client.post(_url(task), {**body, "minutes": 29}, format="json")
        if refusal == "deleted":
            client.delete(f"{ME}{body['id']}/")
    assert client.post(_url(task), body, format="json", **key).status_code == expected
    assert not IdempotencyKey.objects.exists()
    if refusal == "locked":
        TimesheetSubmission.objects.update(status=TimesheetStatus.SUBMITTED)
        assert client.post(_url(task), body, format="json", **key).status_code == 201


# --- X-Base-Version -------------------------------------------------------------


def test_stale_base_version_is_409(client: APIClient, task: Task) -> None:
    created = client.post(_url(task), {"minutes": 30, "note": "a"}, format="json").json()
    url = f"{ME}{created['id']}/"
    assert client.patch(url, {"minutes": 20}, format="json").status_code == 200
    resp = client.patch(url, {"minutes": 10}, format="json", HTTP_X_BASE_VERSION="1")
    assert resp.status_code == 409
    data = resp.json()
    assert data["code"] == "entry_changed"
    assert data["detail"]
    # Real types, not the strings DRF makes of an exception's detail.
    assert (data["current"]["minutes"], data["current"]["server_version"]) == (20, 2)
    assert data["current"]["original"]["minutes"] == 30
    assert data["current"]["read_only"] is False
    assert TimeEntry.objects.get().minutes == 20

    current = client.patch(url, {"minutes": 10}, format="json", HTTP_X_BASE_VERSION="2")
    assert (current.status_code, current.json()["server_version"]) == (200, 3)
    assert client.patch(url, {"minutes": 5}, format="json").status_code == 200


def test_base_version_does_not_open_a_colleagues_entry(
    client: APIClient, other: Any, task: Task
) -> None:
    theirs = TimeEntry.objects.create(user=other, task=task, minutes=30, entry_date=TODAY)
    url = f"{ME}{theirs.pk}/"
    resp = client.patch(url, {"minutes": 1}, format="json", HTTP_X_BASE_VERSION="99")
    assert resp.status_code == 404


# --- what an entry says about itself --------------------------------------------


def test_provenance_on_a_new_and_an_edited_entry(client: APIClient, task: Task) -> None:
    created = client.post(_url(task), {"minutes": 30}, format="json").json()
    assert created["written_by"] == "person"
    assert created["edited_at"] is created["original"] is created["written_by_token_name"] is None
    assert created["read_only"] is False
    edited = client.patch(f"{ME}{created['id']}/", {"minutes": 20}, format="json").json()
    assert edited["edited_at"] is not None
    assert edited["original"]["minutes"] == 30


@pytest.mark.parametrize("path", ["task", "week"])
def test_originals_of_a_list_are_one_query(
    client: APIClient, user: Any, task: Task, path: str
) -> None:
    url = _url(task) if path == "task" else ME

    def add_edited(minutes: int) -> None:
        entry = TimeEntry.objects.create(user=user, task=task, minutes=minutes, entry_date=TODAY)
        for value in (minutes + 1, minutes + 2):
            entry.minutes = value
            entry.save()

    add_edited(10)
    client.get(url)
    with CaptureQueriesContext(
        connection,
    ) as one:
        client.get(url)
    for minutes in (20, 30, 40):
        add_edited(minutes)
    with CaptureQueriesContext(connection) as four:
        rows = client.get(url).json()["results"]
    assert len(four) == len(one)
    assert sorted(r["original"]["minutes"] for r in rows) == [10, 20, 30, 40]


@pytest.mark.parametrize(
    ("before", "after", "withheld"),
    [("pto", "task", True), ("task", "pto", True), ("task", "task", False)],
)
def test_agent_gets_no_personal_original_and_no_token_name(
    user: Any, task: Task, before: str, after: str, withheld: bool
) -> None:
    raw = f"{TOKEN_PREFIX}{'b' * 64}"
    ApiToken.objects.create(
        owner=user,
        created_by=user,
        name="agent",
        token_prefix="bbbbbbbb",
        token_hash=sha256_hex(raw),
        scopes=[SCOPE_MCP_READ],
    )
    entry = TimeEntry.objects.create(
        user=user,
        task=task,
        minutes=30,
        entry_date=TODAY,
        note="flu",
        category=before,
        written_by="token",
        written_by_token_name="my script",
    )
    entry.category, entry.note = after, "done"
    entry.save()

    mine = _client(user).get(ME).json()["results"][0]
    assert mine["written_by_token_name"] == "my script"
    assert (mine["original"]["note"], mine["original"]["note_withheld"]) == ("flu", False)

    agent = APIClient()
    agent.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    row = agent.get(ME).json()["results"][0]
    assert (row["written_by"], row["written_by_token_name"]) == ("token", None)
    assert row["original"]["note_withheld"] is withheld
    assert row["original"]["note"] == ("" if withheld else "flu")
