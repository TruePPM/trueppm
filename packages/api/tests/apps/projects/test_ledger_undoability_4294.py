"""One undoability vocabulary across the undo ledgers (#4294).

Every ledger list returns ``is_undoable`` + ``undo_blocked_reason``, computed from the
checks the matching ``undo`` action enforces; every list's ``?project=`` filter is
declared in the schema; and the CSV import status carries the same pair beside
``can_undo``.
"""

from __future__ import annotations

import json
import uuid
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.csvimport.models import CsvImportRequest, CsvImportStatus
from trueppm_api.apps.projects.models import (
    BulkEditOperation,
    CascadeClassificationOperation,
    PasteManyOperation,
    Project,
    StructuralOperation,
    SyncBatchOperationStatus,
    TemplateApplication,
    TemplateApplicationStatus,
)

User = get_user_model()

SCHEMA = Path(__file__).resolve().parents[5] / "docs" / "api" / "openapi.json"

BATCH_LEDGERS = (
    "paste-many-operations",
    "bulk-edit-operations",
    "cascade-classification-operations",
    "template-applications",
)
ALL_LEDGERS = (*BATCH_LEDGERS, "structural-operations")


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _project(name: str) -> Project:
    return Project.objects.create(name=name, start_date=date(2026, 1, 1))


def _member(project: Project, username: str, role: int) -> Any:
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


def _rows(project: Project, user: Any) -> None:
    PasteManyOperation.objects.create(project=project, applied_by=user)
    BulkEditOperation.objects.create(project=project, applied_by=user)
    CascadeClassificationOperation.objects.create(
        project=project, applied_by=user, subtree_id=uuid.uuid4()
    )
    TemplateApplication.objects.create(
        project=project, applied_by=user, status=TemplateApplicationStatus.SUCCESS
    )
    StructuralOperation.objects.create(project=project, applied_by=user, kind="indent")


def _results(resp: Any) -> list[dict[str, Any]]:
    assert resp.status_code == 200, resp.content
    data = resp.data
    return list(data["results"] if isinstance(data, dict) else data)


@pytest.mark.django_db
@pytest.mark.parametrize("ledger", ALL_LEDGERS)
def test_every_ledger_list_reports_the_pair_and_scopes_by_project(ledger: str) -> None:
    a, b = _project("A"), _project("B")
    admin = _member(a, "admin", Role.ADMIN)
    ProjectMembership.objects.create(project=b, user=admin, role=Role.ADMIN)
    _rows(a, admin)
    _rows(b, admin)
    c = _client(admin)

    assert len(_results(c.get(f"/api/v1/{ledger}/"))) == 2
    scoped = _results(c.get(f"/api/v1/{ledger}/", {"project": str(a.pk)}))
    assert len(scoped) == 1
    row = scoped[0]
    assert str(row["project"]) == str(a.pk)
    assert row["is_undoable"] is True
    assert row["undo_blocked_reason"] == ""


@pytest.mark.django_db
@pytest.mark.parametrize("ledger", BATCH_LEDGERS)
def test_batch_ledger_reports_forbidden_below_admin(ledger: str) -> None:
    p = _project("P")
    member = _member(p, "member", Role.MEMBER)
    _rows(p, member)
    row = _results(_client(member).get(f"/api/v1/{ledger}/"))[0]
    assert row["is_undoable"] is False
    assert row["undo_blocked_reason"] == "forbidden"


@pytest.mark.django_db
def test_batch_ledger_reports_state_reasons() -> None:
    p = _project("P")
    admin = _member(p, "admin", Role.ADMIN)
    PasteManyOperation.objects.create(
        project=p, applied_by=admin, status=SyncBatchOperationStatus.UNDONE
    )
    TemplateApplication.objects.create(
        project=p, applied_by=admin, status=TemplateApplicationStatus.RUNNING
    )
    c = _client(admin)
    paste = _results(c.get("/api/v1/paste-many-operations/"))[0]
    assert (paste["is_undoable"], paste["undo_blocked_reason"]) == (False, "already_undone")
    tmpl = _results(c.get("/api/v1/template-applications/"))[0]
    assert (tmpl["is_undoable"], tmpl["undo_blocked_reason"]) == (False, "not_completed")

    p.is_archived = True
    p.save(update_fields=["is_archived"])
    CascadeClassificationOperation.objects.create(
        project=p, applied_by=admin, subtree_id=uuid.uuid4()
    )
    cascade = _results(c.get("/api/v1/cascade-classification-operations/"))[0]
    assert (cascade["is_undoable"], cascade["undo_blocked_reason"]) == (
        False,
        "project_archived",
    )


@pytest.mark.django_db
@pytest.mark.parametrize("ledger", BATCH_LEDGERS)
def test_batch_ledger_archived_check_costs_one_query_per_distinct_project(
    ledger: str,
) -> None:
    """Rows share a project, so the archived lookup must be memoized per project, not
    per row — otherwise a page of N rows pays N extra queries."""
    a, b = _project("A"), _project("B")
    admin = _member(a, "admin", Role.ADMIN)
    ProjectMembership.objects.create(project=b, user=admin, role=Role.ADMIN)
    for _ in range(4):
        _rows(a, admin)
        _rows(b, admin)
    c = _client(admin)

    with CaptureQueriesContext(connection) as ctx:
        rows = _results(c.get(f"/api/v1/{ledger}/"))
    assert len(rows) == 8
    archived_lookups = [
        q["sql"]
        for q in ctx.captured_queries
        if 'FROM "projects_project"' in q["sql"]
        and '"is_archived"' in q["sql"]
        and "LIMIT 1" in q["sql"]
    ]
    assert len(archived_lookups) == 2


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("role", "status", "expected"),
    [
        (Role.ADMIN, CsvImportStatus.DONE, (True, "", True)),
        (Role.ADMIN, CsvImportStatus.UNDONE, (False, "already_undone", True)),
        (Role.ADMIN, CsvImportStatus.DEAD, (False, "not_completed", True)),
        (Role.SCHEDULER, CsvImportStatus.DONE, (False, "forbidden", False)),
        # Archived: the GET still answers (safe methods pass IsProjectNotArchived) but the
        # undo POST is a 403, so the read must say so. Status outranks archived.
        (Role.ADMIN, "archived", (False, "project_archived", True)),
        (Role.ADMIN, "archived_undone", (False, "already_undone", True)),
    ],
)
def test_csv_import_status_carries_the_pair_beside_can_undo(
    role: int, status: str, expected: tuple[bool, str, bool]
) -> None:
    p = _project("P")
    if status.startswith("archived"):
        p.is_archived = True
        p.save(update_fields=["is_archived"])
        status = CsvImportStatus.UNDONE if status == "archived_undone" else CsvImportStatus.DONE
    user = _member(p, "u", role)
    req = CsvImportRequest.objects.create(project=p, filename="plan.csv", status=status)
    resp = _client(user).get(f"/api/v1/projects/{p.pk}/import/csv/{req.pk}/")
    assert resp.status_code == 200
    assert (
        resp.data["is_undoable"],
        resp.data["undo_blocked_reason"],
        resp.data["can_undo"],
    ) == expected


def test_schema_declares_the_project_filter_and_describes_undoability() -> None:
    schema = json.loads(SCHEMA.read_text())
    for ledger in ALL_LEDGERS:
        params = schema["paths"][f"/api/v1/{ledger}/"]["get"].get("parameters", [])
        assert any(p["name"] == "project" and p["in"] == "query" for p in params), ledger
    structural = schema["components"]["schemas"]["StructuralOperation"]["properties"]
    assert "description" in structural["undoable"]
    assert "description" in structural["is_undoable"]
