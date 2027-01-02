"""The history of time entry edits: every path writes it, nothing rewrites it (ADR-1810 §3)."""

from __future__ import annotations

import ast
import threading
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, transaction
from django.db.models.signals import pre_delete
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.services import hard_delete_projects
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_API_FULL,
    ApiToken,
    ImmutableModelError,
    Project,
    Task,
)
from trueppm_api.apps.sync.tasks import _do_reap
from trueppm_api.apps.timetracking.models import (
    ActiveTimer,
    TimeEntry,
    TimeEntryChange,
    TimesheetStatus,
    TimesheetSubmission,
    TimesheetWeekLocked,
    week_monday,
)

User = get_user_model()
TODAY = timezone.localdate()
YESTERDAY = TODAY - timedelta(days=1)


@pytest.fixture
def user(db: object) -> Any:
    return User.objects.create_user(username="logger", password="pw")


@pytest.fixture
def task(user: Any) -> Task:
    project = Project.objects.create(name="P", start_date=date(2026, 4, 1))
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    return Task.objects.create(project=project, name="Pour", duration=1)


@pytest.fixture
def entry(user: Any, task: Task) -> TimeEntry:
    return TimeEntry.objects.create(
        user=user, task=task, minutes=65, entry_date=TODAY, note="bolts", written_by="person"
    )


@pytest.fixture
def client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _url(entry: TimeEntry) -> str:
    return f"/api/v1/me/time-entries/{entry.pk}/"


def _token_client(user: Any, name: str) -> tuple[APIClient, ApiToken]:
    raw = f"{TOKEN_PREFIX}{'a' * 64}"
    token = ApiToken.objects.create(
        owner=user,
        created_by=user,
        name=name,
        token_prefix="aaaaaaaa",
        token_hash=sha256_hex(raw),
        scopes=[SCOPE_API_FULL],
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c, token


# --- edits ----------------------------------------------------------------------


def test_patch_keeps_old_time_date_note(
    client: APIClient, user: Any, task: Task, entry: TimeEntry
) -> None:
    resp = client.patch(
        _url(entry),
        {"minutes": 60, "entry_date": YESTERDAY.isoformat(), "note": "checked bolts"},
        format="json",
    )
    assert resp.status_code == 200, resp.content
    step = TimeEntryChange.objects.get()
    assert (step.entry_id, step.entry_version, step.kind) == (entry.pk, 1, "edited")
    assert (step.old_minutes, step.old_date, step.old_note) == (65, TODAY, "bolts")
    assert (step.new_minutes, step.new_date, step.new_note) == (60, YESTERDAY, "checked bolts")
    assert (step.old_category, step.new_category) == ("task", "task")
    assert (step.owner_id, step.task_id, step.project_id) == (user.pk, task.pk, task.project_id)
    assert (step.written_by, step.actor_id, step.token_id) == ("person", user.pk, None)
    entry.refresh_from_db()
    assert entry.edited_at == step.created_at

    assert client.patch(_url(entry), {"minutes": 30}, format="json").status_code == 200
    steps = TimeEntryChange.objects.order_by("entry_version")
    assert [(s.entry_version, s.old_minutes, s.new_minutes) for s in steps] == [
        (1, 65, 60),
        (2, 60, 30),
    ]


def test_unchanged_patch_writes_nothing(client: APIClient, entry: TimeEntry) -> None:
    body = {"minutes": 65, "entry_date": TODAY.isoformat(), "note": "bolts"}
    assert client.patch(_url(entry), body, format="json").status_code == 200
    assert client.patch(_url(entry), {}, format="json").status_code == 200
    assert not TimeEntryChange.objects.exists()
    entry.refresh_from_db()
    assert entry.edited_at is None


def test_update_fields_save_records_only_what_it_writes(entry: TimeEntry) -> None:
    entry.minutes, entry.note = 10, "never saved"
    entry.save(update_fields=(f for f in ["minutes"]))
    step = TimeEntryChange.objects.get()
    assert (step.old_minutes, step.new_minutes, step.new_note) == (65, 10, "bolts")
    entry.refresh_from_db()
    assert (entry.minutes, entry.note, entry.edited_at) == (10, "bolts", step.created_at)
    entry.note = "still not saved"
    entry.save(update_fields=["source"])
    assert TimeEntryChange.objects.count() == 1


def test_a_new_instance_on_an_existing_id_is_an_edit(
    user: Any, task: Task, entry: TimeEntry
) -> None:
    """``force_update`` overwrites the row although the instance says it is new."""
    values = {"user": user, "task": task, "minutes": 5, "entry_date": TODAY, "note": "bolts"}
    values["created_at"] = entry.created_at
    with pytest.raises(IntegrityError), transaction.atomic():
        TimeEntry(pk=entry.pk, **values).save()
    assert not TimeEntryChange.objects.exists()
    TimeEntry(pk=entry.pk, **values).save(force_update=True)
    step = TimeEntryChange.objects.get()
    assert (step.old_minutes, step.new_minutes) == (65, 5)
    entry.refresh_from_db()
    assert entry.written_by == "person"  # who made it is not rewritten


def test_a_stale_save_cannot_unmark_an_edit(entry: TimeEntry) -> None:
    stale = TimeEntry.objects.get(pk=entry.pk)
    entry.minutes = 60
    entry.save()
    stale.minutes = 60
    stale.written_by = "system"
    stale.save()
    stale.refresh_from_db()
    assert stale.edited_at is not None
    assert stale.written_by == "person"
    assert TimeEntryChange.objects.count() == 1


def test_a_refused_edit_leaves_no_step(user: Any, entry: TimeEntry) -> None:
    TimesheetSubmission.objects.create(
        user=user,
        week_start=week_monday(TODAY),
        submitted_at=timezone.now(),
        status=TimesheetStatus.APPROVED,
    )
    entry.minutes = 5
    with pytest.raises(TimesheetWeekLocked):
        entry.save()
    with pytest.raises(TimesheetWeekLocked):
        entry.delete()
    assert not TimeEntryChange.objects.exists()


@pytest.mark.django_db(transaction=True)
def test_two_edits_at_once_record_two_true_steps(entry: TimeEntry) -> None:
    """The second edit waits, then records the first one's value and version as its old side."""
    locked, errors = threading.Event(), []

    def second() -> None:
        try:
            other = TimeEntry.objects.get(pk=entry.pk)
            locked.set()
            other.minutes = 20
            other.save()
        except Exception as exc:
            errors.append(exc)
        finally:
            connection.close()

    worker = threading.Thread(target=second)
    with transaction.atomic():
        entry.minutes = 10
        entry.save()
        worker.start()
        assert locked.wait(10)
        worker.join(0.5)
        assert worker.is_alive()
    worker.join(10)
    assert errors == []
    steps = TimeEntryChange.objects.order_by("entry_version")
    assert [(s.old_minutes, s.new_minutes) for s in steps] == [(65, 10), (10, 20)]


# --- deletions ------------------------------------------------------------------


def test_delete_writes_a_step(client: APIClient, user: Any, entry: TimeEntry) -> None:
    assert client.delete(_url(entry)).status_code == 204
    step = TimeEntryChange.objects.get()
    assert (step.kind, step.old_minutes, step.old_note) == ("deleted", 65, "bolts")
    assert (step.new_minutes, step.new_date, step.new_note, step.new_category) == (None,) * 4
    assert (step.written_by, step.actor_id) == ("person", user.pk)


def test_step_survives_cleanup_and_project_delete(
    client: APIClient, user: Any, task: Task, entry: TimeEntry
) -> None:
    live = TimeEntry.objects.create(user=user, task=task, minutes=30, entry_date=TODAY)
    client.patch(_url(entry), {"minutes": 60}, format="json")
    client.delete(_url(entry))
    TimeEntry.objects.filter(pk=entry.pk).update(deleted_at=timezone.now() - timedelta(days=400))
    _do_reap()
    assert not TimeEntry.objects.filter(pk=entry.pk).exists()
    # The cleanup of a tombstone adds nothing: the deletion is already in the history.
    assert TimeEntryChange.objects.filter(entry_id=entry.pk).count() == 2

    hard_delete_projects([task.project_id])
    user.delete()
    assert not TimeEntry.objects.exists()
    step = TimeEntryChange.objects.get(entry_id=live.pk)
    assert (step.kind, step.old_minutes, step.written_by) == ("deleted", 30, "system")
    assert (step.task_id, step.project_id) == (task.pk, task.project_id)
    assert TimeEntryChange.objects.filter(entry_id=entry.pk, owner_id=step.owner_id).count() == 2


@pytest.mark.parametrize("path", ["instance", "queryset", "task", "account"])
def test_every_hard_delete_writes_one_step(
    user: Any, task: Task, entry: TimeEntry, path: str
) -> None:
    pk = entry.pk  # an instance delete clears it
    if path == "instance":
        entry.minutes = 1  # unsaved: the step keeps what was stored
        entry.delete()
    elif path == "queryset":
        TimeEntry.objects.filter(pk=entry.pk).delete()
    elif path == "task":
        Task.objects.filter(pk=task.pk).delete()
    else:
        TimeEntry.objects.filter(pk=entry.pk).update(task=None, category="pto", sync_project=None)
        ProjectMembership.objects.filter(user=user).delete()
        user.delete()
    step = TimeEntryChange.objects.get()
    assert (step.entry_id, step.kind, step.old_minutes) == (pk, "deleted", 65)


def test_a_hard_delete_costs_the_same_however_many_entries(
    user: Any, django_capture_on_commit_callbacks: Any
) -> None:
    """A permanent program delete runs inside a web request, over thousands of entries."""
    costs = []
    for count in (2, 20):
        project = Project.objects.create(name=f"P{count}", start_date=date(2026, 4, 1))
        task = Task.objects.create(project=project, name="Pour", duration=1)
        for _ in range(count):
            TimeEntry.objects.create(user=user, task=task, minutes=5, entry_date=TODAY)
        with (
            CaptureQueriesContext(connection) as captured,
            django_capture_on_commit_callbacks(execute=True),
        ):
            hard_delete_projects([project.pk])
        costs.append(len(captured))
    assert costs[0] == costs[1]
    assert TimeEntryChange.objects.count() == 22


def test_a_delete_that_failed_leaves_no_step_for_the_next_one(entry: TimeEntry) -> None:
    def fail(**kwargs: Any) -> None:
        raise RuntimeError

    pre_delete.connect(fail, sender=TimeEntry)
    try:
        with pytest.raises(RuntimeError), transaction.atomic():
            entry.delete()
    finally:
        pre_delete.disconnect(fail, sender=TimeEntry)
    entry.delete()
    assert TimeEntryChange.objects.count() == 1


# --- the table itself -----------------------------------------------------------


def test_model_has_no_relations() -> None:
    """A foreign key would let a cascade or SET_NULL reach the history."""
    assert [f.name for f in TimeEntryChange._meta.get_fields() if f.is_relation] == []


def test_update_and_delete_are_refused(entry: TimeEntry) -> None:
    entry.minutes = 60
    entry.save()
    step = TimeEntryChange.objects.get()
    step.old_minutes = 1
    copy = TimeEntryChange.objects.values().get()
    refused = [
        step.save,
        step.delete,
        lambda: TimeEntryChange.objects.update(old_minutes=1),
        lambda: TimeEntryChange.objects.all().delete(),
        lambda: TimeEntryChange._base_manager.all().delete(),
        lambda: TimeEntryChange._base_manager.update(old_minutes=1),
        lambda: TimeEntryChange.objects.bulk_update([step], ["old_minutes"]),
        lambda: TimeEntryChange.objects.bulk_create(
            [TimeEntryChange(**copy)],
            update_conflicts=True,
            update_fields=["old_minutes"],
            unique_fields=["id"],
        ),
    ]
    for attempt in refused:
        with pytest.raises(ImmutableModelError), transaction.atomic():
            attempt()
    assert TimeEntryChange.objects.values().get() == copy


# --- who wrote it ---------------------------------------------------------------


def test_full_token_edit_names_the_token(user: Any, task: Task, entry: TimeEntry) -> None:
    client, token = _token_client(user, "CI script")
    assert client.patch(_url(entry), {"minutes": 60}, format="json").status_code == 200
    step = TimeEntryChange.objects.get()
    assert (step.written_by, step.actor_id) == ("token", user.pk)
    assert (step.token_id, step.token_name) == (token.pk, "CI script")

    made = client.post(f"/api/v1/tasks/{task.pk}/time-entries/", {"minutes": 5}, format="json")
    assert made.status_code == 201, made.content
    row = TimeEntry.objects.get(pk=made.json()["id"])
    assert (row.written_by, row.written_by_token_name) == ("token", "CI script")


def test_every_create_route_names_the_person(client: APIClient, user: Any, task: Task) -> None:
    client.post(f"/api/v1/tasks/{task.pk}/time-entries/", {"minutes": 5}, format="json")
    client.post("/api/v1/me/time-entries/", {"minutes": 5, "category": "pto"}, format="json")
    client.post("/api/v1/me/timer/start", {"task": str(task.pk)}, format="json")
    client.post("/api/v1/me/timer/start", {"task": str(task.pk)}, format="json")  # logs the first
    client.post("/api/v1/me/timer/stop")
    assert not ActiveTimer.objects.exists()
    assert list(TimeEntry.objects.values_list("written_by", flat=True)) == ["person"] * 4
    assert not TimeEntryChange.objects.exists()


def test_save_without_author_is_system(client: APIClient, user: Any, entry: TimeEntry) -> None:
    entry.minutes = 60
    entry.save()
    assert TimeEntryChange.objects.get().written_by == "system"
    assert TimeEntry.objects.create(user=user, minutes=5, category="pto").written_by == "system"


def test_an_author_is_used_once(user: Any, entry: TimeEntry) -> None:
    from trueppm_api.apps.timetracking.models import EntryAuthor

    entry.set_author(EntryAuthor(written_by="person", actor_id=user.pk))
    for minutes in (60, 30):
        entry.minutes = minutes
        entry.save()
    steps = TimeEntryChange.objects.order_by("entry_version")
    assert [s.written_by for s in steps] == ["person", "system"]


# --- cost and coverage ----------------------------------------------------------


def test_an_edit_costs_one_insert_and_one_lookup_more(
    entry: TimeEntry, django_assert_num_queries: Any
) -> None:
    """The stored row is read once, and that read replaces the existence probe.

    The lookup asks whether the person or their reviewer has a personal webhook.
    """
    entry = TimeEntry.objects.get(pk=entry.pk)
    with django_assert_num_queries(8) as unchanged:
        entry.save()
    entry.minutes = 60
    with django_assert_num_queries(10) as edited:
        entry.save()
    assert len(edited) == len(unchanged) + 2


#: Every module outside ``timetracking`` that names the model, and why it cannot change
#: an entry without a step.
_NAMED_IN = {
    "apps/projects/cost.py": "reads",
    "apps/projects/export_bundle.py": "reads",
    "apps/projects/views.py": "reads (task activity)",
    "apps/resources/services.py": "reads",
    "apps/workspace/capabilities.py": "counts",
    "apps/sync/views.py": "reads (pull)",
    "apps/sync/serializers.py": "reads (pull)",
    "apps/sync/sequence.py": "sets the sync cursor only",
    "apps/sync/backfill.py": "sets the sync cursor only, in a migration",
    "apps/sync/tasks.py": "reaps tombstones, which already have a step (pre_delete)",
    "apps/projects/seed/importer.py": "bulk-inserts sample entries, marked system",
    "apps/projects/seed/replay.py": "creates through save(), then backdates created_at",
    "apps/projects/seed/reanchor.py": "moves a sample program's dates: no step, by decision",
}


def test_only_listed_callers_bypass_save() -> None:
    """A new module that touches entries has to be classified here.

    ``test_time_entry_write_paths_are_enumerated`` finds the bulk calls it can recognize.
    This one is broader and blunter: it also catches a model handed to a generic helper,
    which is how the re-anchor and the reap reach these rows.
    """
    root = Path(__file__).resolve().parents[3] / "src" / "trueppm_api"
    found = set()
    for path in root.rglob("*.py"):
        rel = path.relative_to(root).as_posix()
        if "/migrations/" in rel or rel.startswith(("apps/timetracking/", "settings/")):
            continue
        text = path.read_text()
        if "TimeEntry" not in text and "timeentry" not in text:
            continue
        for node in ast.walk(ast.parse(text)):
            named = (isinstance(node, ast.Name) and node.id == "TimeEntry") or (
                isinstance(node, ast.Constant)
                and isinstance(node.value, str)
                and node.value.lower() in {"timeentry", "timetracking.timeentry"}
            )
            if named:
                found.add(rel)
                break
    assert found == set(_NAMED_IN)
