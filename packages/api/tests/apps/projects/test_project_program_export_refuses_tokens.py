"""Project and program seed/bundle exports refuse every API token (#4928).

The workspace export already refuses tokens (#3847). The per-project and per-program
exports hand over the same kind of whole-tree, un-field-gated copy, and a copy pulled
with a leaked token outlives revoking it, so the maintainer ruled the same refusal
(2026-12-16). Covered: the sync seed GET, the async bundle POST, and the job list,
poll and download routes, for a personal token, an ``mcp:read`` token, and a project-
and a program-scoped token. A session must still succeed on every one.

Out of scope on purpose (narrower, field-gated or non-data surfaces): the risk-register
CSV, the MSPDI export, the bug-report export, the status-update PDF and the static CSV
import template.
"""

from __future__ import annotations

import secrets
import uuid
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.permissions import IsNotTokenAuthenticated
from trueppm_api.apps.agents.models import RefusalConstraint
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Program,
    Project,
)

User = get_user_model()

pytestmark = pytest.mark.django_db


@pytest.fixture
def owner() -> Any:
    return User.objects.create_user(
        username="exporter", email="exporter@example.com", password="pw"
    )


@pytest.fixture
def program(owner: Any) -> Program:
    prog = Program.objects.create(name="Apollo")
    ProgramMembership.objects.create(program=prog, user=owner, role=Role.OWNER)
    return prog


@pytest.fixture
def project(owner: Any, program: Program) -> Project:
    proj = Project.objects.create(
        name="P",
        start_date=date(2026, 4, 1),
        calendar=Calendar.objects.create(name="Standard"),
        program=program,
    )
    ProjectMembership.objects.create(project=proj, user=owner, role=Role.OWNER)
    return proj


def _bearer(owner: Any, **kwargs: Any) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    # A project/program-scoped token has no owner (``api_token_scope_xor``).
    scoped = "project" in kwargs or "program" in kwargs
    ApiToken.objects.create(
        owner=None if scoped else owner,
        name="t",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        expires_at=timezone.now() + timedelta(days=30),
        **kwargs,
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def _session(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _routes(kind: str, pk: Any) -> list[tuple[str, str]]:
    base = f"/api/v1/{kind}/{pk}/export/"
    job = uuid.uuid4()
    return [
        ("get", base),
        ("post", base),
        ("get", f"{base}jobs/"),
        ("get", f"{base}jobs/{job}/"),
        ("get", f"{base}jobs/{job}/download/"),
    ]


def _token_clients(owner: Any, project: Project, program: Program) -> dict[str, APIClient]:
    return {
        "personal-full": _bearer(owner, scopes=[SCOPE_LEGACY_FULL]),
        "personal-mcp-read": _bearer(owner, scopes=[SCOPE_MCP_READ]),
        "project-scoped": _bearer(owner, project=project),
        "program-scoped": _bearer(owner, program=program),
    }


@pytest.mark.parametrize("kind", ["projects", "programs"])
def test_every_export_route_refuses_every_token(
    kind: str, owner: Any, project: Project, program: Program
) -> None:
    """Every token kind gets exactly 403 from ``IsNotTokenAuthenticated`` on every route.

    The personal full-access and ``mcp:read`` tokens are the ones #4928 newly refuses:
    each is authenticated, so they only fail here if the permission class is wired to
    the export actions. The project- and program-scoped tokens were already kept off
    these routes before #4928; they are asserted too, but they cannot fail for a
    missing wiring, so the first two are what pin it.
    """
    pk = project.pk if kind == "projects" else program.pk
    for label, client in _token_clients(owner, project, program).items():
        for method, url in _routes(kind, pk):
            resp = getattr(client, method)(url, {}, format="json")
            where = (label, method, url)
            assert resp.status_code == 403, (*where, resp.status_code)
            assert resp.data["detail"].code == "permission_denied", where
            assert str(resp.data["detail"]) == IsNotTokenAuthenticated.message, where
            assert resp.data["refusal"]["constraint"] == RefusalConstraint.CAPABILITY_SCOPE, where


@pytest.mark.parametrize("kind", ["projects", "programs"])
def test_a_session_still_exports(kind: str, owner: Any, project: Project, program: Program) -> None:
    pk = project.pk if kind == "projects" else program.pk
    client = _session(owner)
    base = f"/api/v1/{kind}/{pk}/export/"
    assert client.get(base).status_code == 200
    assert client.get(f"{base}jobs/").status_code == 200
    # An unknown job id is the session path's own 404, not the token refusal's 403.
    assert client.get(f"{base}jobs/{uuid.uuid4()}/").status_code == 404
    assert client.get(f"{base}jobs/{uuid.uuid4()}/download/").status_code == 404
    assert client.post(base, {}, format="json").status_code in (200, 201, 202)
