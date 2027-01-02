"""Every undo says what it reversed, and every delete and restore leaves a trace.

One ``schedule.change_undone`` per undo of a recorded batch, whichever ledger it sits in
(ADR-1485 D6), one ``task.deleted`` or ``task.restored`` per root, and one history row per
task, a cascaded one included (ADR-1719). Deliveries are read without running any on-commit
callback: they are outbox rows written with the change.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.csvimport.models import CsvImportRequest, CsvImportStatus
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Project,
    ProjectTemplate,
    Task,
    TemplateApplication,
    TemplateApplicationStatus,
)
from trueppm_api.apps.projects.task_batch_services import (
    record_cascade_classification_operation,
    record_paste_many_operation,
    undo_paste_many_operation,
)
from trueppm_api.apps.webhooks.models import Webhook, WebhookDelivery

pytestmark = pytest.mark.django_db


@pytest.fixture
def owner() -> Any:
    return get_user_model().objects.create_user(username="undo_owner", password="pw")


@pytest.fixture
def author() -> Any:
    return get_user_model().objects.create_user(username="undo_author", password="pw")


@pytest.fixture
def project(owner: Any, author: Any) -> Project:
    p = Project.objects.create(
        name="Apollo", start_date=date(2026, 4, 1), calendar=Calendar.objects.create(name="Std")
    )
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    ProjectMembership.objects.create(project=p, user=author, role=Role.MEMBER)
    Webhook.objects.create(
        project=p,
        url="https://hooks.example.com/t",
        events=["schedule.change_undone", "task.deleted", "task.restored"],
        secret="s3cret",
        created_by=owner,
    )
    return p


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _sent(event: str) -> list[dict[str, Any]]:
    rows = WebhookDelivery.objects.filter(event_type=event).order_by("sequence_number")
    return list(rows.values_list("payload", flat=True))


def _created(project: Project, n_leaves: int = 1) -> list[Task]:
    """Rows a machine wrote and nobody edited: ``1`` over ``1.1``.., and ``2`` beside it."""
    paths = ["1", *(f"1.{i + 1}" for i in range(n_leaves)), "2"]
    rows = Task.objects.bulk_create(
        [
            Task(
                project=project,
                name=f"t{path}",
                duration=1,
                wbs_path=path,
                short_id=f"T-{i + 1}",
                server_version=1,
                early_finish=date(2026, 5, 29),
            )
            for i, path in enumerate(paths)
        ]
    )
    Dependency.objects.create(predecessor=rows[1], successor=rows[-1], dep_type="FS")
    return rows


def _paste(project: Project, author: Any, rows: list[Task]) -> tuple[Any, str]:
    op = record_paste_many_operation(project, author, [r.pk for r in rows])
    return op, f"/api/v1/paste-many-operations/{op.pk}/undo/"  # type: ignore[union-attr]


def _import(project: Project, author: Any, rows: list[Task]) -> tuple[Any, str]:
    op = CsvImportRequest.objects.create(
        project=project,
        initiated_by=author,
        status=CsvImportStatus.DONE,
        created_task_versions={str(r.pk): r.server_version for r in rows},
    )
    return op, f"/api/v1/projects/{project.pk}/import/csv/{op.pk}/undo/"


def _template(project: Project, author: Any, rows: list[Task]) -> tuple[Any, str]:
    op = TemplateApplication.objects.create(
        template=ProjectTemplate.objects.create(name="T", structure={}),
        project=project,
        applied_by=author,
        status=TemplateApplicationStatus.SUCCESS,
        created_task_ids=[r.pk for r in rows],
    )
    return op, f"/api/v1/template-applications/{op.pk}/undo/"


def _classification(project: Project, author: Any, rows: list[Task]) -> tuple[Any, str]:
    before = {"delivery_mode": rows[0].delivery_mode}
    op = record_cascade_classification_operation(
        project, author, rows[0].pk, {str(r.pk): {"before": before, "after": {}} for r in rows}
    )
    return op, f"/api/v1/cascade-classification-operations/{op.pk}/undo/"  # type: ignore[union-attr]


def _bulk_edit(project: Project, author: Any, rows: list[Task]) -> tuple[Any, str]:
    from trueppm_api.apps.projects.models import BulkEditOperation

    body = {
        "operations": [{"op": "update", "id": str(r.pk), "data": {"duration": 4}} for r in rows[1:]]
    }
    # Sent by the owner, since a member may edit only their own rows, then credited to the
    # author so the payload has two different people to tell apart.
    editor = project.memberships.get(role=Role.OWNER).user
    resp = _client(editor).post(f"/api/v1/projects/{project.pk}/tasks/bulk/", body, format="json")
    op = BulkEditOperation.objects.get(pk=resp.json()["bulk_edit_operation_id"])
    op.applied_by = author
    op.save()
    return op, f"/api/v1/bulk-edit-operations/{op.pk}/undo/"


Maker = Callable[[Project, Any, list[Task]], tuple[Any, str]]
LEDGERS: list[tuple[str, Maker]] = [
    ("paste", _paste),
    ("csv_import", _import),
    ("template", _template),
    ("classification", _classification),
    ("bulk_edit", _bulk_edit),
]
CREATING = LEDGERS[:3]
#: The documented ``summary`` keys (features/webhooks.md): the HTTP response alone cannot
#: catch a renamed key, since the payload is built from the same dict.
SUMMARY_KEYS = {
    "paste": {"deleted", "kept"},
    "csv_import": {"deleted", "kept"},
    "template": {"deleted", "kept"},
    "classification": {"reverted", "kept"},
    "bulk_edit": {"reverted", "kept", "refused"},
}


@pytest.mark.parametrize(("kind", "make"), LEDGERS, ids=[k for k, _ in LEDGERS])
def test_an_undo_is_announced_once_and_names_what_it_reversed(
    owner: Any, author: Any, project: Project, kind: str, make: Maker
) -> None:
    op, url = make(project, author, _created(project))
    assert _client(author).post(url).status_code == 403
    assert _sent("schedule.change_undone") == []

    resp = _client(owner).post(url)
    assert resp.status_code == 200, resp.content
    # A second undo is refused, and says nothing more.
    assert _client(owner).post(url).status_code == 400
    (payload,) = _sent("schedule.change_undone")
    op.refresh_from_db()
    assert payload.pop("_meta")
    assert set(payload["summary"]) == SUMMARY_KEYS[kind]
    assert payload == {
        "project": str(project.pk),
        "event_id": str(op.pk),
        "operation_kind": kind,
        "undone_by": str(owner.pk),
        "applied_by": str(author.pk),
        "undone_at": op.undone_at.isoformat(),
        # Read before the undo deleted the rows that held it.
        "project_finish_before": "2026-05-29",
        "summary": resp.json()["undo"],
    }


@pytest.mark.parametrize(("kind", "make"), LEDGERS, ids=[k for k, _ in LEDGERS])
def test_an_undo_with_nothing_left_to_reverse_announces_nothing(
    owner: Any, author: Any, project: Project, kind: str, make: Maker
) -> None:
    _, url = make(project, author, _created(project))
    for row in Task.objects.filter(project=project):
        row.name += " edited"
        row.save()
    assert _client(owner).post(url).status_code == 400
    assert WebhookDelivery.objects.count() == 0


@pytest.mark.parametrize(("kind", "make"), CREATING, ids=[k for k, _ in CREATING])
def test_an_undo_that_deletes_rows_reaches_webhooks_and_every_rows_history(
    owner: Any, author: Any, project: Project, kind: str, make: Maker
) -> None:
    parent, child, loose = rows = _created(project)
    _, url = make(project, author, rows)
    assert _client(owner).post(url).status_code == 200

    link = str(Dependency.objects.get().pk)
    sent = {p["id"]: p for p in _sent("task.deleted")}
    assert set(sent) == {str(parent.pk), str(loose.pk)}
    assert [sent[str(r.pk)]["subtree_count"] for r in (parent, loose)] == [1, 0]
    assert {p["actor"] for p in sent.values()} == {owner.pk}
    # The link ran between the two subtrees, so both name it.
    assert [p["links_removed"] for p in sent.values()] == [[link], [link]]
    for row in (parent, child, loose):
        # One each: a row its parent's delete took is not deleted a second time.
        (entry,) = Task.history.filter(id=row.pk, is_deleted=True)
        assert (entry.history_type, entry.history_user_id) == ("~", owner.pk)
        row.refresh_from_db()
        assert entry.history_server_version == row.server_version == 2
    assert Dependency.history.filter(id=link, is_deleted=True).count() == 1


def test_an_undo_rolled_back_later_leaves_no_event(
    owner: Any, author: Any, project: Project
) -> None:
    op, _ = _paste(project, author, _created(project))
    with pytest.raises(RuntimeError), transaction.atomic():
        undo_paste_many_operation(op, undone_by=owner)
        assert WebhookDelivery.objects.count() == 3
        raise RuntimeError
    assert WebhookDelivery.objects.count() == 0
    assert not Task.history.filter(is_deleted=True).exists()


def test_deleting_untouched_rows_reaches_webhooks_and_history_once(
    owner: Any, project: Project
) -> None:
    parent, child, loose = _created(project)
    Task.objects.filter(project=project).update(source_kind="template", seeded_at=timezone.now())
    resp = _client(owner).post(
        "/api/v1/tasks/delete-untouched-seeded/", {"project": str(project.pk)}, format="json"
    )
    assert resp.json() == {"deleted": 3}
    assert {p["id"] for p in _sent("task.deleted")} == {str(parent.pk), str(loose.pk)}
    assert Task.history.filter(id=child.pk, is_deleted=True).count() == 1


def test_grouping_ungrouping_and_their_undos_announce_the_phase(
    owner: Any, project: Project
) -> None:
    client = _client(owner)
    rows = [
        Task.objects.create(project=project, name=n, duration=1, wbs_path=p)
        for n, p in (("a", "1"), ("b", "2"))
    ]
    base = f"/api/v1/projects/{project.pk}/tasks"

    def group() -> Any:
        resp = client.post(f"{base}/group/", {"task_ids": [str(r.pk) for r in rows]}, format="json")
        assert resp.status_code in (200, 201), resp.content
        return resp.json()

    def undo(operation_id: str) -> None:
        resp = client.post(f"/api/v1/structural-operations/{operation_id}/undo/")
        assert resp.status_code == 200, resp.content

    first = group()
    undo(first["operation_id"])
    (unmade,) = _sent("task.deleted")
    assert (unmade["id"], unmade["subtree_count"]) == (first["container"]["id"], 0)

    phase = group()["container"]["id"]
    resp = client.post(f"{base}/ungroup/", {"task_id": phase}, format="json")
    assert resp.status_code == 200, resp.content
    dissolved = _sent("task.deleted")[-1]
    # Its tasks were lifted out first: only the phase went.
    assert (dissolved["id"], dissolved["subtree_count"]) == (phase, 0)
    assert dissolved["actor"] == owner.pk

    undo(resp.json()["operation_id"])
    (back,) = _sent("task.restored")
    assert (back["id"], back["actor"]) == (phase, owner.pk)
    assert back["restored_from"]["via"] == "undo" and back["restored_from"]["deleted_at"]
    assert len(_sent("task.deleted")) == 2
    assert [p["operation_kind"] for p in _sent("schedule.change_undone")] == ["group", "ungroup"]


def test_a_restored_subtree_is_in_every_rows_history(owner: Any, project: Project) -> None:
    parent, child, _ = _created(project)
    client = _client(owner)
    token = client.delete(f"/api/v1/tasks/{parent.pk}/").json()["undo_token"]
    resp = client.post("/api/v1/tasks/restore/", {"undo_token": token}, format="json")
    assert resp.status_code == 200, resp.content
    for row in (parent, child):
        entries = Task.history.filter(id=row.pk).order_by("history_date", "history_id")
        assert [(e.is_deleted, e.history_user_id) for e in entries] == [
            (True, owner.pk),
            (False, owner.pk),
        ]
    link = Dependency.history.order_by("history_date", "history_id")
    assert [e.is_deleted for e in link] == [False, True, False]


@pytest.mark.parametrize("act", ["template_undo", "restore"])
def test_history_and_events_cost_the_same_for_a_large_cascade(
    owner: Any, author: Any, act: str
) -> None:
    def cost(n: int) -> int:
        cal = Calendar.objects.create(name=f"Std {n}")
        p = Project.objects.create(name=f"P{n}", start_date=date(2026, 4, 1), calendar=cal)
        ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
        Webhook.objects.create(
            project=p,
            url="https://hooks.example.com/t",
            events=["schedule.change_undone", "task.deleted", "task.restored"],
            secret="s3cret",
            created_by=owner,
        )
        rows = _created(p, n)
        client = _client(owner)
        if act == "template_undo":
            url, body = _template(p, author, rows)[1], {}
        else:
            token = client.delete(f"/api/v1/tasks/{rows[0].pk}/").json()["undo_token"]
            url, body = "/api/v1/tasks/restore/", {"undo_token": token}
        with CaptureQueriesContext(connection) as ctx:
            assert client.post(url, body, format="json").status_code == 200
        return len(ctx)

    assert cost(40) == cost(3)
