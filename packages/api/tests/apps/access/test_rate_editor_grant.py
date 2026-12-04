"""The Rate editor grant: a narrow way to set rates without workspace Admin (ADR-1462, #4849).

The grant widens one gate, ``POST /resources/{id}/rate/`` and the ``cost_rate`` read
on the resource catalog, and nothing else. Each test names the boundary it pins.
"""

from __future__ import annotations

import secrets
from decimal import Decimal
from typing import Any

import pytest
from rest_framework.test import APIClient

from tests.apps.projects import cost_helpers as h
from trueppm_api.apps.access.models import RateEditorGrant, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import SCOPE_MCP_READ, ApiToken
from trueppm_api.apps.resources.models import ProjectResource
from trueppm_api.apps.workspace.models import AuditEvent, AuditEventType

pytestmark = pytest.mark.django_db

RATE = "123.45"


@pytest.fixture
def world(db: object) -> dict[str, Any]:
    grantee, padmin, powner, member, viewer, other = (
        h.user(n) for n in ("grantee", "padmin", "powner", "mem", "view", "other")
    )
    p = h.project("Rated", budget="5000.00")
    h.member(p, padmin, Role.ADMIN)
    h.member(p, powner, Role.OWNER)
    h.member(p, member, Role.MEMBER)
    h.member(p, viewer, Role.VIEWER)
    r = h.resource("Person", member, RATE)
    ProjectResource.objects.create(project=p, resource=r)
    wsadmin = h.workspace_admin()
    RateEditorGrant.objects.create(user=grantee, granted_by=wsadmin)
    return {
        "p": p,
        "r": r,
        "grantee": grantee,
        "padmin": padmin,
        "powner": powner,
        "member": member,
        "viewer": viewer,
        "other": other,
        "wsadmin": wsadmin,
    }


def _rate(c: APIClient, r: Any, rate: str, *, dry_run: bool) -> Any:
    return c.post(
        f"/api/v1/resources/{r.pk}/rate/", {"cost_rate": rate, "dry_run": dry_run}, format="json"
    )


def _bearer(u: Any) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=u,
        name="mcp",
        scopes=[SCOPE_MCP_READ],
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=u,
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c


def test_grantee_previews_and_saves_a_rate_with_an_audit_row(world: dict[str, Any]) -> None:
    c = h.client(world["grantee"])
    preview = _rate(c, world["r"], "150.00", dry_run=True)
    assert preview.status_code == 200, preview.json()
    world["r"].refresh_from_db()
    assert world["r"].cost_rate == Decimal(RATE)
    saved = _rate(c, world["r"], "150.00", dry_run=False)
    assert saved.status_code == 200
    world["r"].refresh_from_db()
    assert world["r"].cost_rate == Decimal("150.00")
    event = AuditEvent.objects.get(event_type=AuditEventType.RESOURCE_RATE_CHANGED)
    assert event.actor_id == world["grantee"].pk


def test_nobody_else_below_workspace_admin_can_set_a_rate(world: dict[str, Any]) -> None:
    for who in ("padmin", "powner", "member", "viewer", "other"):
        resp = _rate(h.client(world[who]), world["r"], "1.00", dry_run=True)
        assert resp.status_code == 403, who
    assert _rate(h.client(world["wsadmin"]), world["r"], "1.00", dry_run=True).status_code == 200


def test_grantee_token_cannot_set_or_read_a_rate(world: dict[str, Any]) -> None:
    c = _bearer(world["grantee"])
    assert _rate(c, world["r"], "1.00", dry_run=False).status_code in (401, 403)
    resp = c.get(f"/api/v1/resources/{world['r'].pk}/")
    if resp.status_code == 200:
        assert "cost_rate" not in resp.json()
    world["r"].refresh_from_db()
    assert world["r"].cost_rate == Decimal(RATE)


def test_grantee_reads_cost_rate_and_non_grantees_do_not(world: dict[str, Any]) -> None:
    url = f"/api/v1/resources/{world['r'].pk}/"
    assert h.client(world["grantee"]).get(url).json()["cost_rate"] == RATE
    for who in ("padmin", "powner", "member", "viewer", "other"):
        body = h.client(world[who]).get(url).json()
        assert "cost_rate" not in body, who
        assert RATE not in str(h.client(world[who]).get("/api/v1/resources/").json()), who


def test_grant_widens_nothing_else(world: dict[str, Any]) -> None:
    c = h.client(world["grantee"])
    p = world["p"]
    assert c.get(f"/api/v1/projects/{p.pk}/cost/").status_code in (403, 404)
    assert c.get(f"/api/v1/projects/{p.pk}/expenses/").status_code in (403, 404)
    assert c.get("/api/v1/grants/rate-editor/").status_code == 403
    body = c.get(f"/api/v1/projects/{p.pk}/")
    assert body.status_code in (403, 404) or "5000.00" not in str(body.json())


def test_only_workspace_admin_manages_grants_and_each_change_is_audited(
    world: dict[str, Any],
) -> None:
    url = "/api/v1/grants/rate-editor/"
    for who in ("grantee", "padmin", "powner", "member", "other"):
        c = h.client(world[who])
        assert c.get(url).status_code == 403, who
        assert c.post(url, {"user": world["other"].pk}, format="json").status_code == 403, who
    admin = h.client(world["wsadmin"])
    listed = admin.get(url).json()
    listed = listed["results"] if isinstance(listed, dict) else listed
    assert [g["username"] for g in listed] == ["grantee"]
    created = admin.post(url, {"user": world["other"].pk}, format="json")
    assert created.status_code == 201, created.json()
    assert created.json()["scope_all"] is True
    assert admin.post(url, {"user": world["other"].pk}, format="json").status_code == 400
    granted = AuditEvent.objects.get(event_type=AuditEventType.RATE_EDITOR_GRANTED)
    assert granted.actor_id == world["wsadmin"].pk
    assert granted.metadata["user_id"] == world["other"].pk
    assert admin.delete(f"{url}{created.json()['id']}/").status_code == 204
    assert not RateEditorGrant.objects.filter(user=world["other"]).exists()
    assert AuditEvent.objects.filter(event_type=AuditEventType.RATE_EDITOR_REVOKED).count() == 1
    # Taking the grant away closes the rate gate again.
    other = h.client(world["other"])
    assert _rate(other, world["r"], "1.00", dry_run=True).status_code == 403


def test_workspace_admin_token_cannot_manage_grants(world: dict[str, Any]) -> None:
    c = _bearer(world["wsadmin"])
    resp = c.post("/api/v1/grants/rate-editor/", {"user": world["other"].pk}, format="json")
    assert resp.status_code in (401, 403)
    assert not RateEditorGrant.objects.filter(user=world["other"]).exists()


@pytest.mark.parametrize("dry_run", [True, False])
def test_rate_response_gives_a_grantee_no_project_identity_or_total(
    world: dict[str, Any], dry_run: bool
) -> None:
    """ADR-1462 §5: the grantee is on no project, so the re-cost must name none."""
    p, r = world["p"], world["r"]
    h.log(h.task(p, "Build"), world["member"], 120)

    grantee = _rate(h.client(world["grantee"]), r, "150.00", dry_run=dry_run)
    assert grantee.status_code == 200, grantee.json()
    body = grantee.json()
    assert set(body) == {
        "resource_id",
        "currency",
        "cost_rate_before",
        "cost_rate_after",
        "dry_run",
        "as_of",
        "total_hours",
        "total_delta",
    }
    assert body["total_hours"] == "2.00"
    assert body["total_delta"] == "53.10"
    for leaked in (p.name, str(p.pk), "actual_before", "actual_after"):
        assert leaked not in str(body), leaked


@pytest.mark.parametrize("dry_run", [True, False])
def test_rate_response_keeps_the_per_project_rows_for_a_workspace_admin(
    world: dict[str, Any], dry_run: bool
) -> None:
    p, r = world["p"], world["r"]
    h.log(h.task(p, "Build"), world["member"], 120)

    resp = _rate(h.client(world["wsadmin"]), r, "150.00", dry_run=dry_run)
    assert resp.status_code == 200, resp.json()
    [row] = resp.json()["projects"]
    assert row["project_id"] == str(p.pk)
    assert row["name"] == p.name
    assert row["actual_before"] == "246.90"
    assert row["actual_after"] == "300.00"


def test_roster_resource_detail_carries_no_rate_for_a_non_grantee(world: dict[str, Any]) -> None:
    url = f"/api/v1/project-resources/?project={world['p'].pk}"

    def details(who: str) -> list[dict[str, Any]]:
        resp = h.client(world[who]).get(url)
        assert resp.status_code == 200, who
        data = resp.json()
        rows = data["results"] if isinstance(data, dict) else data
        return [row["resource_detail"] for row in rows]

    for who in ("padmin", "powner", "member", "viewer"):
        found = details(who)
        assert len(found) == 1, who
        assert "cost_rate" not in found[0], who
        assert RATE not in str(found), who
    assert details("other") == []
    # Positive control: the same nested field does carry the rate for a grantee.
    h.member(world["p"], world["grantee"], Role.MEMBER)
    assert details("grantee")[0]["cost_rate"] == RATE
