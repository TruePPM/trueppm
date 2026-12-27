"""Program decisions in a project status update follow program RBAC (#5311, ADR-1310).

A status update freezes the awaiting program decisions linked to the project's tasks
and risks. The project's audience is wider than the program's, so every path that
serves the frozen snapshot withholds those rows from a reader who is not a live member
of the decisions' program: the in-app list, detail and post responses, the PDF, and
the anonymous share link, which reveals them only while its publisher is a member.
"""

from __future__ import annotations

import re
import uuid
import zlib
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects import status_update_pdf, status_update_services
from trueppm_api.apps.projects.models import (
    Calendar,
    Program,
    ProgramDecision,
    Project,
    StatusUpdate,
    Task,
)

User = get_user_model()

TITLE = "Pick the vendor"


@pytest.fixture(autouse=True)
def _clear_cache() -> Any:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def program(db: object) -> Program:
    return Program.objects.create(name="Apollo", code="APOLLO")


@pytest.fixture
def project(program: Program) -> Project:
    return Project.objects.create(
        name="Riverside",
        code="RIV",
        start_date=date(2026, 1, 5),
        calendar=Calendar.objects.create(name="Standard"),
        public_sharing=True,
        program=program,
    )


def _user(
    username: str, project: Project, project_role: int, program: Program | None = None
) -> Any:
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=project_role)
    if program is not None:
        ProgramMembership.objects.create(program=program, user=user, role=Role.VIEWER)
    return user


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def pm(project: Project, program: Program) -> Any:
    """Project Admin who is also a program member: may post and publish decisions."""
    return _user("pm", project, Role.ADMIN, program)


@pytest.fixture
def outsider_pm(project: Project) -> Any:
    """Project Admin with no program membership."""
    return _user("outsider", project, Role.ADMIN)


@pytest.fixture
def update(project: Project, program: Program, pm: Any) -> StatusUpdate:
    task = Task.objects.create(project=project, name="Contract", duration=3)
    ProgramDecision.objects.create(program=program, title=TITLE, linked_task=task)
    resp = _client(pm).post(
        f"/api/v1/projects/{project.pk}/status-updates/",
        {"rag": "amber", "narrative": "Waiting on procurement."},
        format="json",
    )
    assert resp.status_code == 201, resp.content
    row = StatusUpdate.objects.get(pk=resp.json()["id"])
    assert [d["title"] for d in row.snapshot["decisions"]] == [TITLE]
    return row


def _list(client: APIClient, project: Project) -> dict[str, Any]:
    resp = client.get(f"/api/v1/projects/{project.pk}/status-updates/")
    assert resp.status_code == 200
    return resp.json()["results"][0]


def _detail(client: APIClient, project: Project, update: StatusUpdate) -> dict[str, Any]:
    resp = client.get(f"/api/v1/projects/{project.pk}/status-updates/{update.pk}/")
    assert resp.status_code == 200
    return resp.json()


def _pdf_text(client: APIClient, project: Project, update: StatusUpdate) -> bytes:
    resp = client.get(f"/api/v1/projects/{project.pk}/status-updates/{update.pk}/pdf/")
    assert resp.status_code == 200
    m = re.search(rb"stream\n(.*?)\nendstream", resp.content, re.S)
    assert m is not None
    return zlib.decompress(m.group(1))


def _mint(client: APIClient, project: Project, update: StatusUpdate, **extra: Any) -> Any:
    body = {"content_kind": "status_update", "status_update": str(update.pk), **extra}
    return client.post(f"/api/v1/projects/{project.pk}/share-links/", body, format="json")


def _share(token: str) -> dict[str, Any]:
    resp = APIClient().get(f"/api/v1/share/status-update/{token}/")
    assert resp.status_code == 200
    return resp.json()


# ── in-app reads ─────────────────────────────────────────────────────────────


@pytest.mark.django_db
def test_program_member_reads_the_decisions(
    project: Project, pm: Any, update: StatusUpdate
) -> None:
    client = _client(pm)
    assert "decisions_withheld" not in _detail(client, project, update)["snapshot"]
    assert [d["title"] for d in _list(client, project)["snapshot"]["decisions"]] == [TITLE]
    assert [d["title"] for d in _detail(client, project, update)["snapshot"]["decisions"]] == [
        TITLE
    ]


@pytest.mark.django_db
@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.ADMIN])
def test_project_only_member_gets_no_decisions(
    project: Project, update: StatusUpdate, role: int
) -> None:
    client = _client(_user(f"p{role}", project, role))
    listed = _list(client, project)
    assert listed["snapshot"]["decisions"] == []
    detail = _detail(client, project, update)
    assert detail["snapshot"]["decisions"] == []
    assert detail["snapshot"]["decisions_withheld"] is True
    assert listed["snapshot"]["decisions_withheld"] is True
    # Withholding is a projection of the response, not an edit of the sealed row.
    assert detail["snapshot_verified"] is True
    update.refresh_from_db()
    assert [d["title"] for d in update.snapshot["decisions"]] == [TITLE]


@pytest.mark.django_db
def test_post_response_withholds_from_a_poster_outside_the_program(
    project: Project, program: Program, outsider_pm: Any
) -> None:
    task = Task.objects.create(project=project, name="Contract", duration=3)
    ProgramDecision.objects.create(program=program, title=TITLE, linked_task=task)
    resp = _client(outsider_pm).post(
        f"/api/v1/projects/{project.pk}/status-updates/",
        {"rag": "green", "narrative": "On track."},
        format="json",
    )
    assert resp.status_code == 201
    assert resp.json()["snapshot"]["decisions"] == []
    stored = StatusUpdate.objects.get(pk=resp.json()["id"])
    assert [d["title"] for d in stored.snapshot["decisions"]] == [TITLE]


@pytest.mark.django_db
def test_decisions_keep_their_program_after_the_project_moves(
    project: Project, update: StatusUpdate
) -> None:
    other = Program.objects.create(name="Gemini", code="GEM")
    project.program = other
    project.save(update_fields=["program"])
    newcomer = _user("newcomer", project, Role.ADMIN, other)
    assert _detail(_client(newcomer), project, update)["snapshot"]["decisions"] == []


@pytest.mark.django_db
def test_an_unresolvable_decision_row_is_withheld(db: object, pm: Any) -> None:
    snap = {"decisions": [{"decision_id": str(uuid.uuid4()), "title": "x"}]}
    assert status_update_services.decision_visibility(pm, [snap]) == [False]
    assert status_update_services.decision_visibility(pm, [{"decisions": []}]) == [True]
    assert status_update_services.decision_visibility(None, [{}]) == [True]


@pytest.mark.django_db
def test_a_deleted_program_withholds_its_decisions(
    program: Program, pm: Any, update: StatusUpdate
) -> None:
    Program.objects.filter(pk=program.pk).update(is_deleted=True)
    assert status_update_services.decision_visibility(pm, [update.snapshot]) == [False]


# ── PDF ──────────────────────────────────────────────────────────────────────


@pytest.mark.django_db
def test_pdf_prints_decisions_only_for_program_members(
    project: Project, pm: Any, update: StatusUpdate
) -> None:
    # Member first, so a non-member would be served the member's page if the cache
    # key ignored visibility.
    assert TITLE.encode() in _pdf_text(_client(pm), project, update)
    text = _pdf_text(_client(_user("viewer", project, Role.VIEWER)), project, update)
    assert TITLE.encode() not in text
    assert b"Shown to program members only." in text
    assert b"No open decisions." not in text


@pytest.mark.django_db
def test_pdf_facts_never_alter_the_stored_snapshot(update: StatusUpdate) -> None:
    facts = status_update_pdf.facts_for(update, decisions_visible=False)
    assert facts.snapshot["decisions"] == []
    assert facts.decisions_withheld is True
    assert [d["title"] for d in update.snapshot["decisions"]] == [TITLE]


# ── anonymous share link ─────────────────────────────────────────────────────


@pytest.mark.django_db
def test_program_member_can_publish_decisions(
    project: Project, pm: Any, update: StatusUpdate
) -> None:
    resp = _mint(_client(pm), project, update, show_decisions=True)
    assert resp.status_code == 201
    body = _share(resp.json()["token"])
    assert body["show_decisions"] is True
    assert [d["title"] for d in body["decisions"]] == [TITLE]


@pytest.mark.django_db
def test_publisher_outside_the_program_cannot_publish_decisions(
    project: Project, outsider_pm: Any, update: StatusUpdate
) -> None:
    resp = _mint(_client(outsider_pm), project, update, show_decisions=True)
    assert resp.status_code == 400
    assert "show_decisions" in resp.json()
    # The rest of the update can still be shared.
    assert _mint(_client(outsider_pm), project, update).status_code == 201


@pytest.mark.django_db
def test_link_stops_revealing_when_the_publisher_leaves_the_program(
    project: Project, program: Program, pm: Any, update: StatusUpdate
) -> None:
    token = _mint(_client(pm), project, update, show_decisions=True).json()["token"]
    # Product removal soft-deletes the row, so only ``live()`` excludes it.
    ProgramMembership.objects.filter(program=program, user=pm).update(is_deleted=True)
    cache.clear()
    body = _share(token)
    assert body["decisions"] is None
    assert body["show_decisions"] is False


def test_live_summary_pdf_prints_decisions_only_for_program_members(
    project: Project, program: Program, pm: Any
) -> None:
    """The header's Export with nothing posted reads decisions live, under the same rule."""
    task = Task.objects.create(project=project, name="Contract", duration=3)
    ProgramDecision.objects.create(program=program, title=TITLE, linked_task=task)

    def text(user: Any) -> bytes:
        resp = _client(user).get(f"/api/v1/projects/{project.pk}/summary/pdf/")
        assert resp.status_code == 200
        m = re.search(rb"stream\n(.*?)\nendstream", resp.content, re.S)
        assert m is not None
        return zlib.decompress(m.group(1))

    assert TITLE.encode() in text(pm)
    withheld = text(_user("viewer", project, Role.VIEWER))
    assert TITLE.encode() not in withheld
    assert b"program" in withheld  # says they are withheld, not that there are none
