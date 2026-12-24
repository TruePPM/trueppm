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
from trueppm_api.apps.projects.models import SCOPE_API_FULL, SCOPE_MCP_READ, ApiToken
from trueppm_api.apps.resources.models import ProjectResource
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    MemberStatus,
    Workspace,
    WorkspaceMembership,
)
from trueppm_api.apps.workspace.services import purge_workspace

pytestmark = pytest.mark.django_db

RATE = "123.45"


@pytest.fixture
def world(db: object) -> dict[str, Any]:
    grantee, padmin, powner, scheduler, member, viewer, other = (
        h.user(n) for n in ("grantee", "padmin", "powner", "sched", "mem", "view", "other")
    )
    p = h.project("Rated", budget="5000.00")
    h.member(p, padmin, Role.ADMIN)
    h.member(p, powner, Role.OWNER)
    h.member(p, scheduler, Role.SCHEDULER)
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
        "scheduler": scheduler,
        "member": member,
        "viewer": viewer,
        "other": other,
        "wsadmin": wsadmin,
    }


def _rate(c: APIClient, r: Any, rate: str, *, dry_run: bool) -> Any:
    return c.post(
        f"/api/v1/resources/{r.pk}/rate/", {"cost_rate": rate, "dry_run": dry_run}, format="json"
    )


def _bearer(u: Any, scope: str = SCOPE_MCP_READ) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=u,
        name="mcp",
        scopes=[scope],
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
    for who in ("padmin", "powner", "scheduler", "member", "viewer", "other"):
        resp = _rate(h.client(world[who]), world["r"], "1.00", dry_run=True)
        assert resp.status_code == 403, who
    assert _rate(h.client(world["wsadmin"]), world["r"], "1.00", dry_run=True).status_code == 200


def test_grantee_token_cannot_set_or_read_a_rate(world: dict[str, Any]) -> None:
    # Full scope, so the catalog read succeeds: an mcp:read token is refused with 401
    # there, which would prove nothing about the field.
    c = _bearer(world["grantee"], SCOPE_API_FULL)
    assert _rate(c, world["r"], "1.00", dry_run=False).status_code in (401, 403)
    resp = c.get(f"/api/v1/resources/{world['r'].pk}/")
    assert resp.status_code == 200, resp.content
    assert "cost_rate" not in resp.json()
    listed = c.get("/api/v1/resources/")
    assert listed.status_code == 200, listed.content
    rows = listed.json()["results"]
    assert rows and all("cost_rate" not in row for row in rows)
    world["r"].refresh_from_db()
    assert world["r"].cost_rate == Decimal(RATE)


def test_grantee_reads_cost_rate_and_non_grantees_do_not(world: dict[str, Any]) -> None:
    url = f"/api/v1/resources/{world['r'].pk}/"
    assert h.client(world["grantee"]).get(url).json()["cost_rate"] == RATE
    for who in ("padmin", "powner", "scheduler", "member", "viewer", "other"):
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
        "missing_rate_count_after",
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

    for who in ("padmin", "powner", "scheduler", "member", "viewer"):
        found = details(who)
        assert len(found) == 1, who
        assert "cost_rate" not in found[0], who
        assert RATE not in str(found), who
    assert details("other") == []
    # Positive control: the same nested field does carry the rate for a grantee.
    h.member(world["p"], world["grantee"], Role.MEMBER)
    assert details("grantee")[0]["cost_rate"] == RATE


def _revoked_rows(user: Any) -> list[AuditEvent]:
    return [
        e
        for e in AuditEvent.objects.filter(event_type=AuditEventType.RATE_EDITOR_REVOKED)
        if e.metadata["user_id"] == user.pk
    ]


def _assert_grant_gone_after_reactivation(world: dict[str, Any], actor: Any) -> None:
    grantee = world["grantee"]
    admin = h.client(world["wsadmin"])
    url = f"/api/v1/workspace/members/{grantee.pk}/"
    assert admin.patch(url, {"status": "active"}, format="json").status_code == 200
    grantee = type(grantee).objects.get(pk=grantee.pk)
    assert grantee.is_active
    body = h.client(grantee).get(f"/api/v1/resources/{world['r'].pk}/")
    assert body.status_code == 200
    assert "cost_rate" not in body.json()
    [event] = _revoked_rows(grantee)
    assert event.actor_id == (actor.pk if actor is not None else None)


@pytest.mark.parametrize("how", ["patch", "delete"])
def test_offboarding_a_member_revokes_the_grant_for_good(world: dict[str, Any], how: str) -> None:
    admin = h.client(world["wsadmin"])
    url = f"/api/v1/workspace/members/{world['grantee'].pk}/"
    if how == "patch":
        assert admin.patch(url, {"status": "deactivated"}, format="json").status_code == 200
    else:
        assert admin.delete(url).status_code == 204
    assert not RateEditorGrant.objects.filter(user=world["grantee"]).exists()
    _assert_grant_gone_after_reactivation(world, world["wsadmin"])


def test_moving_a_member_to_guest_revokes_the_grant_for_good(world: dict[str, Any]) -> None:
    grantee = world["grantee"]
    url = f"/api/v1/workspace/members/{grantee.pk}/"
    resp = h.client(world["wsadmin"]).patch(url, {"status": "guest"}, format="json")
    assert resp.status_code == 200, resp.content
    assert not RateEditorGrant.objects.filter(user=grantee).exists()
    [event] = _revoked_rows(grantee)
    assert event.actor_id == world["wsadmin"].pk
    fresh = type(grantee).objects.get(pk=grantee.pk)
    body = h.client(fresh).get(f"/api/v1/resources/{world['r'].pk}/")
    assert body.status_code == 200, body.content
    assert "cost_rate" not in body.json()
    _assert_grant_gone_after_reactivation(world, world["wsadmin"])


def test_deactivating_the_account_directly_revokes_the_grant(world: dict[str, Any]) -> None:
    grantee = world["grantee"]
    grantee.is_active = False
    grantee.save(update_fields=["is_active"])
    assert not RateEditorGrant.objects.filter(user=grantee).exists()
    _assert_grant_gone_after_reactivation(world, None)


def test_workspace_reset_revokes_every_grant(world: dict[str, Any]) -> None:
    purge_workspace()
    assert not RateEditorGrant.objects.exists()
    [event] = _revoked_rows(world["grantee"])
    assert event.actor_id is None


def test_a_grant_left_on_a_guest_is_ignored(world: dict[str, Any]) -> None:
    """A write that bypasses the services keeps the row; it must widen nothing."""
    grantee = world["grantee"]
    url = f"/api/v1/resources/{world['r'].pk}/"
    membership, _ = WorkspaceMembership.objects.get_or_create(
        workspace=Workspace.load(), user=grantee
    )
    assert h.client(grantee).get(url).json()["cost_rate"] == RATE
    WorkspaceMembership.objects.filter(pk=membership.pk).update(status=MemberStatus.GUEST)
    assert RateEditorGrant.objects.filter(user=grantee).exists()

    fresh = type(grantee).objects.get(pk=grantee.pk)
    body = h.client(fresh).get(url)
    assert body.status_code == 200, body.content
    assert "cost_rate" not in body.json()
    resp = _rate(h.client(fresh), world["r"], "1.00", dry_run=False)
    assert resp.status_code == 403, resp.content
    world["r"].refresh_from_db()
    assert world["r"].cost_rate == Decimal(RATE)


def test_a_guest_cannot_be_given_the_grant(world: dict[str, Any]) -> None:
    guest = h.user("guest")
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(), user=guest, status=MemberStatus.GUEST
    )
    resp = h.client(world["wsadmin"]).post(
        "/api/v1/grants/rate-editor/", {"user": guest.pk}, format="json"
    )
    assert resp.status_code == 400, resp.content
    assert "guest" in str(resp.json()["user"]).lower()
    assert not RateEditorGrant.objects.filter(user=guest).exists()


BELOW_THE_RATE_FLOOR = ("padmin", "powner", "scheduler", "member", "viewer", "other")


def test_me_tells_a_grantee_who_gave_the_grant_and_when(world: dict[str, Any]) -> None:
    """A grantee cannot list grants, so ``/auth/me/`` is where the client learns of theirs."""
    grant = RateEditorGrant.objects.get(user=world["grantee"])
    me = h.client(world["grantee"]).get("/api/v1/auth/me/").json()["rate_editor_grant"]
    assert me["scope_all"] is True
    assert me["granted_by_name"] == "wsadmin"
    assert me["granted_at"].startswith(grant.granted_at.strftime("%Y-%m-%dT%H:%M"))
    for who in (*BELOW_THE_RATE_FLOOR, "wsadmin"):
        body = h.client(world[who]).get("/api/v1/auth/me/").json()
        assert body["rate_editor_grant"] is None, who
    token = _bearer(world["grantee"], SCOPE_API_FULL).get("/api/v1/auth/me/")
    assert token.status_code == 200
    assert token.json()["rate_editor_grant"] is None


def test_grant_list_names_the_holder_and_the_granter(world: dict[str, Any]) -> None:
    [row] = h.client(world["wsadmin"]).get("/api/v1/grants/rate-editor/").json()["results"]
    assert (row["user_name"], row["granted_by_name"]) == ("grantee", "wsadmin")


def test_rate_coverage_matches_the_cost_summary_and_names_nothing(world: dict[str, Any]) -> None:
    p = world["p"]
    t = h.task(p, "Build")
    h.log(t, world["member"], 90)
    h.log(t, world["viewer"], 30)  # no resource, so these hours cannot be priced
    h.resource("Unrated")
    gone = h.project("Deleted project")
    h.log(h.task(gone, "Old"), world["member"], 600)
    gone.is_deleted = True
    gone.save()

    summary = h.client(world["padmin"]).get(f"/api/v1/projects/{p.pk}/cost/").json()
    for who in ("grantee", "wsadmin"):
        resp = h.client(world[who]).get("/api/v1/resources/rate-coverage/")
        assert resp.status_code == 200, resp.json()
        body = resp.json()
        for field in ("logged_hours", "priced_hours", "unpriced_hours"):
            assert body[field] == summary[field], field
        assert body["logged_hours"] == "2.00"
        assert body["priced_hours"] == "1.50"
        assert (body["resource_count"], body["missing_rate_count"]) == (2, 1)
        assert body["currency"] == "USD"
        for leaked in (p.name, str(p.pk), RATE):
            assert leaked not in str(body), leaked
    for who in BELOW_THE_RATE_FLOOR:
        assert h.client(world[who]).get("/api/v1/resources/rate-coverage/").status_code == 403, who


def test_rate_coverage_query_count_does_not_grow_with_projects(
    world: dict[str, Any], django_assert_max_num_queries: Any
) -> None:
    for i in range(6):
        h.log(h.task(h.project(f"P{i}"), "T"), world["member"], 60)
    c = h.client(world["wsadmin"])
    with django_assert_max_num_queries(14):
        assert c.get("/api/v1/resources/rate-coverage/").status_code == 200


def test_rate_response_counts_who_still_has_no_rate(world: dict[str, Any]) -> None:
    unrated = h.resource("Unrated")
    h.resource("Also unrated")
    c = h.client(world["grantee"])
    preview = _rate(c, unrated, "10.00", dry_run=True).json()
    saved = _rate(c, unrated, "10.00", dry_run=False).json()
    assert preview["missing_rate_count_after"] == saved["missing_rate_count_after"] == 1
    cleared = c.post(
        f"/api/v1/resources/{unrated.pk}/rate/", {"cost_rate": None, "dry_run": True}, format="json"
    ).json()
    assert cleared["missing_rate_count_after"] == 2
