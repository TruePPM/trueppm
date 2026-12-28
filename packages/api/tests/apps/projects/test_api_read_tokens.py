"""The ``api:read`` tier: a read-only token bound to one project or program (ADR-1722).

The sweep test is the load-bearing one. It presents the token to every route in the live
URLconf, so a view added tomorrow is covered without anybody remembering this file: it
must refuse the token, or be added to ``READ_SURFACE`` in the same change.
"""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

import pytest
from django.utils import timezone
from rest_framework.settings import api_settings
from rest_framework.test import APIClient
from rest_framework.views import APIView

from tests.apps.access._authz_world import (
    Tenant,
    call,
    make_tenant,
    mint,
    routes,
    url_kwargs,
)
from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.permissions import McpReadableViewMixin, TokenIsOwnerScoped
from trueppm_api.apps.projects.api_read import ApiReadTokenMixin
from trueppm_api.apps.projects.models import (
    API_READ_TOKEN_MAX_EXPIRY_DAYS,
    SCOPE_API_FULL,
    SCOPE_API_READ,
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    SCOPE_WEBHOOKS_MANAGE,
    ApiToken,
    Project,
)

pytestmark = pytest.mark.django_db

#: Every route an ``api:read`` token may read. Adding one is a decision: check the list in
#: ``ApiReadTokenMixin``'s docstring first.
PROJECT_READS = {
    "GET api/v1/projects/<pk>/attention/::get",
    "GET api/v1/projects/<pk>/burn/::get",
    "GET api/v1/projects/<pk>/flow-metrics/::get",
    "GET api/v1/projects/<pk>/milestones/::get",
    "GET api/v1/projects/<project_pk>/export/msproject.xml::get",
    "GET api/v1/projects/<str:pk>/forecast-snapshots/::get",
    "GET api/v1/projects/<str:pk>/monte-carlo/history/::get",
}
PROGRAM_READS = {
    "GET api/v1/programs/<program_pk>/label-catalog/::get",
    "GET api/v1/programs/<program_pk>/label-tasks/::list",
}
READ_SURFACE = PROJECT_READS | PROGRAM_READS

IDENTITY_REFUSAL = {"verdict": "refused", "reason": "identity", "constraint": "token_identity"}
WRITE_REFUSAL = {"verdict": "refused", "reason": "policy", "constraint": "capability_scope"}


@pytest.fixture
def tenant() -> Tenant:
    return make_tenant("bound")


@pytest.fixture
def no_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(APIView, "check_throttles", lambda self, request: None)


def _client(raw: str) -> APIClient:
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def _read_token(tenant: Tenant, kind: str = "project") -> str:
    target = {kind: getattr(tenant, kind)}
    return mint(tenant.users["admin"], [SCOPE_API_READ], **target)[1]


def _burn(project: Project) -> str:
    return f"/api/v1/projects/{project.pk}/burn/"


# ---------------------------------------------------------------------------
# Fail closed
# ---------------------------------------------------------------------------


#: Routes that answer without asking who is calling, so they ignore a token instead of
#: refusing it. Each carries its own credential in the URL or body, or none is needed.
IGNORES_CREDENTIALS = {
    "GET api/v1/auth/oidc/callback/::get",
    "GET api/v1/auth/oidc/discover/::get",
    "GET api/v1/auth/oidc/login/::get",
    "GET api/v1/share/board/<token>/::get",
    "GET api/v1/share/schedule/<token>/::get",
    "GET api/v1/share/status-update/<token>/::get",
    "GET api/v1/workspace/logo/::get",
    "POST api/v1/auth/logout/::post",
    "POST api/v1/auth/password/reset/::post",
    "POST api/v1/auth/password/reset/confirm/::post",
    "POST api/v1/auth/token/::post",
    "POST api/v1/digest-unsubscribe/::post",
    "POST api/v1/integrations/projects/<uuid:project_pk>/git-webhook/::post",
    "POST api/v1/workspace/invites/accept/::post",
    "POST api/v1/workspace/invites/accept/link/::post",
}


@pytest.mark.parametrize("kind", ["project", "program"])
def test_every_route_outside_the_read_surface_refuses_the_token(
    tenant: Tenant, no_throttle: None, kind: str
) -> None:
    raw = _read_token(tenant, kind)
    # The program holds the project, so a program token reads both sets.
    expected = PROJECT_READS if kind == "project" else READ_SURFACE
    answered = {}
    for route in routes():
        response = call(
            route,
            url_kwargs(route, tenant),
            bearer=raw,
            data={"label": "x"} if "label-tasks" in route.path else None,
        )
        if response.status_code not in (401, 403):
            answered[route.key] = response.status_code
    admitted = {key: status for key, status in answered.items() if key not in IGNORES_CREDENTIALS}
    assert admitted == dict.fromkeys(expected, 200)
    assert set(answered) >= IGNORES_CREDENTIALS, "a stale pin hides a route from this sweep"


def test_no_opted_in_view_is_on_the_mcp_surface() -> None:
    opted_in = {r.view_class for r in routes() if issubclass(r.view_class, ApiReadTokenMixin)}
    assert len(opted_in) == len(READ_SURFACE)
    assert not [v for v in opted_in if issubclass(v, McpReadableViewMixin)]


def test_a_viewset_that_names_no_action_admits_nothing() -> None:
    class Undeclared(ApiReadTokenMixin):
        action_map = {"get": "list", "head": "list"}  # noqa: RUF012

    view = Undeclared()
    view.request = type("R", (), {"method": "GET"})()
    assert view._api_read_admits_method() is False


# ---------------------------------------------------------------------------
# Reads, and only inside the bound project or program
# ---------------------------------------------------------------------------


def test_a_project_token_reads_its_project_and_no_other(tenant: Tenant) -> None:
    minter = tenant.users["admin"]
    other = make_tenant("other").project
    # The minter can read the other project, so only the binding refuses the token.
    ProjectMembership.objects.create(project=other, user=minter, role=Role.OWNER)
    client = _client(_read_token(tenant))

    assert client.get(_burn(tenant.project)).status_code == 200
    refused = client.get(_burn(other))
    assert refused.status_code == 401
    assert refused.data["refusal"] == IDENTITY_REFUSAL
    # Same answer as for a project that does not exist.
    ghost = client.get(f"/api/v1/projects/{uuid.uuid4()}/burn/")
    assert (ghost.status_code, ghost.data) == (refused.status_code, refused.data)
    # And never the program the project belongs to.
    assert client.get(f"/api/v1/programs/{tenant.program.pk}/label-catalog/").status_code == 401


def test_a_program_token_reads_only_its_own_programs_projects(tenant: Tenant) -> None:
    minter = tenant.users["admin"]
    other = make_tenant("other")
    ProjectMembership.objects.create(project=other.project, user=minter, role=Role.OWNER)
    ProgramMembership.objects.create(program=other.program, user=minter, role=Role.OWNER)
    client = _client(_read_token(tenant, "program"))

    assert client.get(f"/api/v1/programs/{tenant.program.pk}/label-catalog/").status_code == 200
    assert client.get(_burn(tenant.project)).status_code == 200
    assert client.get(f"/api/v1/programs/{other.program.pk}/label-catalog/").status_code == 401
    assert client.get(_burn(other.project)).status_code == 401

    # Binding follows the live program, not the one at mint time.
    Project.objects.filter(pk=tenant.project.pk).update(program=None)
    assert client.get(_burn(tenant.project)).status_code == 401


def test_a_program_token_does_not_read_a_project_its_minter_is_not_in(tenant: Tenant) -> None:
    ProjectMembership.objects.filter(project=tenant.project, user=tenant.users["admin"]).update(
        is_deleted=True
    )
    assert _client(_read_token(tenant, "program")).get(_burn(tenant.project)).status_code == 403


def test_leaving_the_program_ends_the_token_even_for_a_remaining_project_member(
    tenant: Tenant,
) -> None:
    client = _client(_read_token(tenant, "program"))
    ProgramMembership.objects.filter(program=tenant.program, user=tenant.users["admin"]).update(
        is_deleted=True
    )
    assert client.get(_burn(tenant.project)).status_code == 401


def test_the_token_ends_with_its_minters_access(tenant: Tenant) -> None:
    minter = tenant.users["admin"]
    client = _client(_read_token(tenant))
    ProjectMembership.objects.filter(project=tenant.project, user=minter).update(is_deleted=True)
    assert client.get(_burn(tenant.project)).status_code == 403

    ProjectMembership.objects.filter(project=tenant.project, user=minter).update(is_deleted=False)
    assert client.get(_burn(tenant.project)).status_code == 200
    minter.is_active = False
    minter.save(update_fields=["is_active"])
    assert client.get(_burn(tenant.project)).status_code == 401


@pytest.mark.parametrize("state", ["minter_deleted", "revoked", "expired", "project_trashed"])
def test_a_dead_token_is_the_same_generic_401(tenant: Tenant, state: str) -> None:
    token, raw = mint(tenant.users["admin"], [SCOPE_API_READ], project=tenant.project)
    changes: dict[str, Any] = {
        "minter_deleted": {"created_by": None},
        "revoked": {"revoked_at": timezone.now()},
        "expired": {"expires_at": timezone.now() - timedelta(minutes=1)},
    }.get(state, {})
    if changes:
        ApiToken.objects.filter(pk=token.pk).update(**changes)
    else:
        Project.objects.filter(pk=tenant.project.pk).update(is_deleted=True)
    response = _client(raw).get(_burn(tenant.project))
    assert response.status_code == 401
    assert response.data["detail"] == "Invalid token."


# ---------------------------------------------------------------------------
# Writes
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("method", ["post", "put", "patch", "delete"])
def test_a_write_on_the_bound_project_names_the_capability(tenant: Tenant, method: str) -> None:
    response = getattr(_client(_read_token(tenant)), method)(_burn(tenant.project), {})
    assert response.status_code == 403
    assert response.data["refusal"] == WRITE_REFUSAL


@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/tasks/",
        "/api/v1/projects/{p}/tasks/bulk/",
        "/api/v1/projects/{p}/task-sync/",
        "/api/v1/projects/{p}/acceptance-results/",
        "/api/v1/projects/{p}/sync/",
        # Reads that travel as a POST, and the WebSocket ticket: refused in this version.
        "/api/v1/projects/{p}/schedule/whatif/",
        "/api/v1/projects/{p}/webhooks/",
        "/api/v1/projects/{p}/api-tokens/",
        "/api/v1/ws/ticket/",
    ],
)
def test_write_routes_refuse_with_the_standard_envelope(tenant: Tenant, path: str) -> None:
    response = _client(_read_token(tenant)).post(
        path.format(p=tenant.project.pk), {}, format="json"
    )
    assert response.status_code == 401, response.data
    assert response.data["refusal"] == IDENTITY_REFUSAL


# ---------------------------------------------------------------------------
# The MCP guard is unchanged (#1712)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("scope", [SCOPE_API_READ, SCOPE_API_FULL, SCOPE_LEGACY_FULL])
@pytest.mark.parametrize("kind", ["project", "program"])
def test_the_mcp_guard_refuses_bound_tokens_by_type(tenant: Tenant, scope: str, kind: str) -> None:
    """Call the guard itself, so an earlier refusal cannot make this pass."""
    from rest_framework.exceptions import AuthenticationFailed
    from rest_framework.test import APIRequestFactory

    token, raw = mint(tenant.users["owner"], [scope], **{kind: getattr(tenant, kind)})
    request = APIRequestFactory().get("/")
    request.auth = token  # type: ignore[attr-defined]
    with pytest.raises(AuthenticationFailed):
        TokenIsOwnerScoped().has_permission(request, None)  # type: ignore[arg-type]
    for path in (f"/api/v1/tasks/?project={tenant.project.pk}", "/api/v1/projects/"):
        assert _client(raw).get(path).status_code == 401


# ---------------------------------------------------------------------------
# Tokens that existed before the tier
# ---------------------------------------------------------------------------


def test_opting_a_view_in_changes_nothing_for_other_tokens(tenant: Tenant) -> None:
    owner = tenant.users["owner"]
    statuses = {
        "personal full": mint(owner, [SCOPE_LEGACY_FULL], owner=owner),
        "personal mcp:read": mint(owner, [SCOPE_MCP_READ], owner=owner),
        "personal webhooks": mint(owner, [SCOPE_WEBHOOKS_MANAGE], owner=owner),
        "project full": mint(owner, [SCOPE_API_FULL], project=tenant.project),
        "project webhooks": mint(owner, [SCOPE_WEBHOOKS_MANAGE], project=tenant.project),
    }
    got = {
        k: _client(raw).get(_burn(tenant.project)).status_code for k, (_, raw) in statuses.items()
    }
    assert got == {
        "personal full": 200,
        "personal mcp:read": 401,
        "personal webhooks": 401,
        "project full": 401,
        "project webhooks": 401,
    }


def test_a_row_mixing_in_the_full_scope_is_a_full_token(tenant: Tenant) -> None:
    """Not mintable; if one exists it resolves to full, as every other mix does."""
    _, raw = mint(tenant.users["owner"], [SCOPE_API_READ, SCOPE_API_FULL], project=tenant.project)
    assert _client(raw).get(_burn(tenant.project)).status_code == 401


def test_reads_are_throttled_per_token(tenant: Tenant, monkeypatch: pytest.MonkeyPatch) -> None:
    from trueppm_api.apps.access.throttles import McpTokenReadThrottle

    monkeypatch.setattr(McpTokenReadThrottle, "rate", "2/min", raising=False)
    first, second = _client(_read_token(tenant)), _client(_read_token(tenant))
    url = f"/api/v1/projects/{tenant.project.pk}/milestones/"
    assert [first.get(url).status_code for _ in range(3)] == [200, 200, 429]
    assert second.get(url).status_code == 200


# ---------------------------------------------------------------------------
# Minting
# ---------------------------------------------------------------------------


def _mint_via_api(tenant: Tenant, kind: str, **body: Any) -> Any:
    client = APIClient()
    client.force_authenticate(tenant.users["admin"])
    url = {
        "project": f"/api/v1/projects/{tenant.project.pk}/api-tokens/",
        "program": f"/api/v1/programs/{tenant.program.pk}/api-tokens/",
        "personal": "/api/v1/me/api-tokens/",
    }[kind]
    return client.post(url, {"name": "Dashboard", **body}, format="json")


def _in_days(days: int) -> str:
    return (timezone.now() + timedelta(days=days)).isoformat()


@pytest.mark.parametrize("kind", ["project", "program"])
def test_mint_and_use_a_read_only_token(tenant: Tenant, kind: str) -> None:
    minted = _mint_via_api(tenant, kind, scopes=[SCOPE_API_READ], expires_at=_in_days(30))
    assert minted.status_code == 201, minted.data
    assert minted.data["scopes"] == [SCOPE_API_READ]
    assert _client(minted.data["token"]).get(_burn(tenant.project)).status_code == 200


@pytest.mark.parametrize(
    ("body", "field"),
    [
        ({}, "expires_at"),
        ({"expires_at": _in_days(API_READ_TOKEN_MAX_EXPIRY_DAYS + 2)}, "expires_at"),
        ({"scopes": [SCOPE_API_READ, SCOPE_API_FULL], "expires_at": _in_days(30)}, "scopes"),
        ({"scopes": [SCOPE_API_READ, SCOPE_LEGACY_FULL], "expires_at": _in_days(30)}, "scopes"),
        ({"scopes": [SCOPE_API_READ, SCOPE_MCP_READ], "expires_at": _in_days(30)}, "scopes"),
        ({"scopes": [SCOPE_API_READ, SCOPE_WEBHOOKS_MANAGE], "expires_at": _in_days(30)}, "scopes"),
    ],
)
def test_mint_refusals(tenant: Tenant, body: dict[str, Any], field: str) -> None:
    response = _mint_via_api(tenant, "project", **{"scopes": [SCOPE_API_READ], **body})
    assert response.status_code == 400
    assert list(response.data) == [field]


def test_a_personal_token_cannot_carry_the_scope(tenant: Tenant) -> None:
    response = _mint_via_api(tenant, "personal", scopes=[SCOPE_API_READ], expires_at=_in_days(30))
    assert response.status_code == 400
    assert "personal token" in str(response.data["scopes"])
    # A row written some other way still authenticates nowhere.
    admin = tenant.users["admin"]
    _, raw = mint(admin, [SCOPE_API_READ], owner=admin)
    assert _client(raw).get(_burn(tenant.project)).status_code == 401


def test_the_default_authentication_stack_does_not_know_the_scope() -> None:
    names = {cls.__name__ for cls in api_settings.DEFAULT_AUTHENTICATION_CLASSES}
    assert "ApiReadTokenAuthentication" not in names
