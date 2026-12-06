"""The ``webhooks:manage`` token scope (#2414, ADR-1536).

A project- or program-scoped token carrying only this scope is bound to that one
project's or program's webhook routes (see the bound-token section below).

A personal token carrying only this scope can create, read, update, delete and
test-ping outbound webhooks, acts under its owner's own role, and authenticates
nowhere else. It never reads the delivery log. A full-access token stays refused on
create/update (#4461), which these tests pin alongside.
"""

from __future__ import annotations

import uuid
from datetime import date
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_API_FULL,
    SCOPE_WEBHOOKS_MANAGE,
    ApiToken,
    Calendar,
    Program,
    Project,
)
from trueppm_api.apps.webhooks.models import Webhook

User = get_user_model()

_BODY = {"url": "https://example.com/hook", "secret": "s" * 40, "events": ["task.created"]}


def _client_and_token(owner: object, scopes: list[str]) -> tuple[APIClient, ApiToken]:
    raw = f"{TOKEN_PREFIX}{uuid.uuid4().hex}{uuid.uuid4().hex}"
    token = ApiToken.objects.create(
        owner=owner,
        name="bot",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=scopes,
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c, token


def _client(owner: object, scopes: list[str]) -> APIClient:
    return _client_and_token(owner, scopes)[0]


def _session(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="WHScope", start_date=date(2026, 3, 1), calendar=Calendar.objects.create(name="Std")
    )


@pytest.fixture
def admin(project: Project) -> object:
    user = User.objects.create_user(username="wh_scope_admin", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    return user


@pytest.fixture
def webhook(project: Project, admin: object) -> Webhook:
    return Webhook.objects.create(
        project=project,
        url="https://example.com/hook",
        secret="test-secret-123",
        events=["task.created"],
        created_by=admin,
    )


def _url(project: Project) -> str:
    return f"/api/v1/projects/{project.pk}/webhooks/"


@pytest.mark.django_db
def test_scoped_token_creates_updates_and_deletes_a_webhook(
    project: Project, admin: object
) -> None:
    c = _client(admin, [SCOPE_WEBHOOKS_MANAGE])
    resp = c.post(_url(project), _BODY, format="json")
    assert resp.status_code == 201, resp.data
    pk = resp.data["id"]
    assert c.get(_url(project)).status_code == 200
    assert c.get(f"{_url(project)}{pk}/").status_code == 200
    resp = c.patch(f"{_url(project)}{pk}/", {"events": ["task.updated"]}, format="json")
    assert resp.status_code == 200, resp.data
    assert c.delete(f"{_url(project)}{pk}/").status_code == 204
    assert not Webhook.objects.filter(pk=pk).exists()


@pytest.mark.django_db
def test_scoped_token_can_test_ping(project: Project, admin: object, webhook: Webhook) -> None:
    from trueppm_api.apps.webhooks import tasks as wh_tasks

    c = _client(admin, [SCOPE_WEBHOOKS_MANAGE])
    with patch.object(wh_tasks.deliver_webhook, "delay"):
        resp = c.post(f"{_url(project)}{webhook.pk}/test/")
    assert resp.status_code == 202, resp.data


@pytest.mark.django_db
def test_scoped_token_cannot_read_the_delivery_log(
    project: Project, admin: object, webhook: Webhook
) -> None:
    """Delivery payloads carry task notes and assignee emails (#903)."""
    url = f"{_url(project)}{webhook.pk}/deliveries/"
    assert _client(admin, [SCOPE_WEBHOOKS_MANAGE]).get(url).status_code == 403
    # A full-access token and a session still can, exactly as before.
    assert _client(admin, [SCOPE_API_FULL]).get(url).status_code == 200


@pytest.mark.django_db
def test_scoped_token_is_nothing_but_webhooks(project: Project, admin: object) -> None:
    """The scope authenticates on the webhook routes only: every other route is 401.

    Includes the surfaces that prepend ``ProjectApiTokenAuthentication`` ahead of the
    default stack — the MCP-readable project reads and the key resolver
    (``resolve/``, ``keys/``) — which the base authenticator refuses for this scope.
    """
    c = _client(admin, [SCOPE_WEBHOOKS_MANAGE])
    for url in (
        "/api/v1/projects/",
        f"/api/v1/projects/{project.pk}/",
        "/api/v1/tasks/",
        "/api/v1/auth/me/",
        f"/api/v1/resolve/?ref={project.pk}",
        "/api/v1/keys/?name=Platform",
        # The MCP-readable schedule-structure reads (#5006).
        f"/api/v1/projects/{project.pk}/history/",
        f"/api/v1/projects/{project.pk}/baselines/",
        f"/api/v1/projects/{project.pk}/phases/",
        f"/api/v1/dependencies/?project={project.pk}",
        "/api/v1/calendars/",
    ):
        assert c.get(url).status_code == 401, url


@pytest.mark.django_db
def test_scoped_token_never_widens_the_owners_role(project: Project) -> None:
    """ADR-0112: a Member's webhooks:manage token is refused where the Member is."""
    member = User.objects.create_user(username="wh_scope_member", password="pw")
    ProjectMembership.objects.create(project=project, user=member, role=Role.MEMBER)
    c = _client(member, [SCOPE_WEBHOOKS_MANAGE])
    assert c.post(_url(project), _BODY, format="json").status_code == 403
    assert not Webhook.objects.filter(project=project).exists()


@pytest.mark.django_db
def test_scoped_token_cannot_reach_a_project_its_owner_is_not_in(admin: object) -> None:
    other = Project.objects.create(
        name="Other", start_date=date(2026, 3, 1), calendar=Calendar.objects.create(name="Std2")
    )
    resp = _client(admin, [SCOPE_WEBHOOKS_MANAGE]).post(_url(other), _BODY, format="json")
    assert resp.status_code in (403, 404)
    assert not Webhook.objects.filter(project=other).exists()


@pytest.mark.django_db
def test_full_access_token_is_still_refused_on_create_and_update(
    project: Project, admin: object, webhook: Webhook
) -> None:
    """#4461 is unchanged: only the narrow scope may mint or repoint a webhook."""
    c = _client(admin, [SCOPE_API_FULL])
    assert c.post(_url(project), _BODY, format="json").status_code == 403
    resp = c.patch(f"{_url(project)}{webhook.pk}/", {"url": "https://x.example.com"}, "json")
    assert resp.status_code == 403


@pytest.mark.django_db
def test_row_carrying_both_scopes_resolves_to_full_and_is_refused(
    project: Project, admin: object
) -> None:
    c = _client(admin, [SCOPE_API_FULL, SCOPE_WEBHOOKS_MANAGE])
    assert c.post(_url(project), _BODY, format="json").status_code == 403


@pytest.mark.django_db
def test_program_webhooks_accept_the_scoped_token() -> None:
    program = Program.objects.create(name="Artemis")
    admin = User.objects.create_user(username="wh_scope_padmin", password="pw")
    ProgramMembership.objects.create(program=program, user=admin, role=Role.ADMIN)
    c = _client(admin, [SCOPE_WEBHOOKS_MANAGE])
    url = f"/api/v1/programs/{program.pk}/webhooks/"
    resp = c.post(url, _BODY, format="json")
    assert resp.status_code == 201, resp.data
    pk = resp.data["id"]
    assert c.patch(f"{url}{pk}/", {"events": ["task.updated"]}, format="json").status_code == 200
    assert c.get(f"{url}{pk}/deliveries/").status_code == 403
    assert c.delete(f"{url}{pk}/").status_code == 204


# --- minting -----------------------------------------------------------------


@pytest.mark.django_db
def test_personal_token_can_be_minted_with_the_scope(admin: object) -> None:
    c = APIClient()
    c.force_authenticate(user=admin)
    resp = c.post(
        "/api/v1/me/api-tokens/",
        {"name": "ci", "scopes": [SCOPE_WEBHOOKS_MANAGE]},
        format="json",
    )
    assert resp.status_code == 201, resp.data
    assert resp.data["scopes"] == [SCOPE_WEBHOOKS_MANAGE]


@pytest.mark.django_db
@pytest.mark.parametrize("other", [SCOPE_API_FULL, "mcp:read"])
def test_the_scope_cannot_be_combined(admin: object, other: str) -> None:
    c = APIClient()
    c.force_authenticate(user=admin)
    resp = c.post(
        "/api/v1/me/api-tokens/",
        {"name": "ci", "scopes": [SCOPE_WEBHOOKS_MANAGE, other]},
        format="json",
    )
    assert resp.status_code == 400
    assert "scopes" in resp.data


@pytest.mark.django_db
def test_project_and_program_tokens_can_be_minted_with_the_scope(
    project: Project, admin: object
) -> None:
    """ADR-1536: the scope mints on project and program tokens, bound to that scope."""
    program = Program.objects.create(name="MintProg")
    ProgramMembership.objects.create(program=program, user=admin, role=Role.ADMIN)
    c = _session(admin)
    for url in (
        f"/api/v1/projects/{project.pk}/api-tokens/",
        f"/api/v1/programs/{program.pk}/api-tokens/",
    ):
        resp = c.post(url, {"name": "ci", "scopes": [SCOPE_WEBHOOKS_MANAGE]}, format="json")
        assert resp.status_code == 201, (url, resp.data)
        assert resp.data["scopes"] == [SCOPE_WEBHOOKS_MANAGE]
        scope_path = "projects" if "/projects/" in url else "programs"
        pk = project.pk if scope_path == "projects" else program.pk
        bearer = APIClient()
        bearer.credentials(HTTP_AUTHORIZATION=f"Bearer {resp.data['token']}")
        listed = bearer.get(f"/api/v1/{scope_path}/{pk}/webhooks/")
        assert listed.status_code == 200, (url, listed.data)
        combined = c.post(
            url, {"name": "ci", "scopes": [SCOPE_WEBHOOKS_MANAGE, SCOPE_API_FULL]}, format="json"
        )
        assert combined.status_code == 400, (url, combined.data)
        assert "scopes" in combined.data


# --- revocation (#2414) ------------------------------------------------------


@pytest.mark.django_db
def test_revoking_the_token_deactivates_the_webhooks_it_configured(
    project: Project, admin: object, webhook: Webhook
) -> None:
    """A leaked token's webhook must stop delivering when the token is revoked.

    Covers both durable-grant shapes the token can produce: a webhook it registered,
    and a session-registered webhook it repointed. A webhook the owner's own session
    configured, and one another token of the same owner configured, stay live.
    """
    c, token = _client_and_token(admin, [SCOPE_WEBHOOKS_MANAGE])
    other_c, _ = _client_and_token(admin, [SCOPE_WEBHOOKS_MANAGE])
    created = c.post(_url(project), _BODY, format="json")
    assert created.status_code == 201, created.data
    repoint = c.patch(
        f"{_url(project)}{webhook.pk}/", {"url": "https://attacker.example.com/h"}, format="json"
    )
    assert repoint.status_code == 200, repoint.data
    untouched = Webhook.objects.create(
        project=project,
        url="https://example.com/own",
        secret="x" * 20,
        events=["task.created"],
        created_by=admin,
    )
    sibling = other_c.post(_url(project), _BODY, format="json")
    assert sibling.status_code == 201, sibling.data

    program = Program.objects.create(name="Revoke")
    ProgramMembership.objects.create(program=program, user=admin, role=Role.ADMIN)
    prog = c.post(f"/api/v1/programs/{program.pk}/webhooks/", _BODY, format="json")
    assert prog.status_code == 201, prog.data

    assert _session(admin).delete(f"/api/v1/me/api-tokens/{token.pk}/").status_code == 204

    for pk in (created.data["id"], webhook.pk, prog.data["id"]):
        row = Webhook.objects.get(pk=pk)
        assert row.is_active is False, pk
        assert row.disabled_at is not None
        assert "API token" in row.disabled_reason
    assert Webhook.objects.get(pk=untouched.pk).is_active is True
    assert Webhook.objects.get(pk=sibling.data["id"]).is_active is True


@pytest.mark.django_db
def test_a_session_edit_after_the_token_does_not_erase_its_attribution(
    project: Project, admin: object
) -> None:
    """Append-only, like WebhookEditor: a later session PUT carrying the same url keeps it."""
    c, token = _client_and_token(admin, [SCOPE_WEBHOOKS_MANAGE])
    pk = c.post(_url(project), _BODY, format="json").data["id"]
    assert (
        _session(admin).patch(f"{_url(project)}{pk}/", {"url": _BODY["url"]}, format="json")
    ).status_code == 200
    assert _session(admin).delete(f"/api/v1/me/api-tokens/{token.pk}/").status_code == 204
    assert Webhook.objects.get(pk=pk).is_active is False


def _revoke_like_destroy(token: ApiToken) -> None:
    """Run ``MyApiTokenViewSet.destroy``'s two statements, as a concurrent revoke would."""
    from django.utils import timezone

    from trueppm_api.apps.webhooks.models import deactivate_webhooks_set_by_token

    ApiToken.objects.filter(pk=token.pk, revoked_at__isnull=True).update(revoked_at=timezone.now())
    deactivate_webhooks_set_by_token(token.pk)


@pytest.mark.django_db
@pytest.mark.parametrize("shape", ["project_create", "program_create", "repoint", "reenable"])
def test_a_revoke_landing_after_authentication_refuses_the_write(
    project: Project, admin: object, webhook: Webhook, shape: str
) -> None:
    """A revoke between authentication and the write's commit leaves no live webhook.

    The request has already authenticated when the revoke runs, and the revoke's
    deactivate sweep cannot see an editor row this write has not inserted yet. The
    write must therefore re-read the token under its row lock and refuse (#2414).
    The revoke is injected at the profile-lock step, i.e. after authentication and
    before ``serializer.save``.
    """
    from trueppm_api.apps.webhooks import views as wh_views

    c, token = _client_and_token(admin, [SCOPE_WEBHOOKS_MANAGE])
    if shape == "reenable":
        webhook.is_active = False
        webhook.save(update_fields=["is_active"])
    before = set(Webhook.objects.values_list("pk", flat=True))
    real = wh_views.lock_and_recheck_credential_cutoff

    def revoke_then_lock(request: object) -> None:
        _revoke_like_destroy(token)
        real(request)

    with patch.object(wh_views, "lock_and_recheck_credential_cutoff", revoke_then_lock):
        if shape == "project_create":
            resp = c.post(_url(project), _BODY, format="json")
        elif shape == "program_create":
            program = Program.objects.create(name="RaceProg")
            ProgramMembership.objects.create(program=program, user=admin, role=Role.ADMIN)
            resp = c.post(f"/api/v1/programs/{program.pk}/webhooks/", _BODY, format="json")
        elif shape == "repoint":
            resp = c.patch(
                f"{_url(project)}{webhook.pk}/",
                {"url": "https://attacker.example.com/h"},
                format="json",
            )
        else:
            resp = c.patch(f"{_url(project)}{webhook.pk}/", {"is_active": True}, format="json")

    assert resp.status_code == 401, resp.data
    assert set(Webhook.objects.values_list("pk", flat=True)) == before
    webhook.refresh_from_db()
    assert webhook.url == "https://example.com/hook"
    assert webhook.is_active is (shape != "reenable")


# --- schema (#4461 403 on the full-token-refused writes) ---------------------


def test_schema_declares_the_token_refusal_on_webhook_writes() -> None:
    """The 403 a full-access token receives on create/update stays in the contract."""
    import json
    from pathlib import Path

    root = next(p for p in Path(__file__).resolve().parents if (p / "docs" / "api").is_dir())
    paths = json.loads((root / "docs" / "api" / "openapi.json").read_text())["paths"]
    # The three operations whose 403 is the token refusal itself; the other webhook
    # writes declare their own, richer 403 first (``setdefault`` keeps it).
    ops = [
        paths["/api/v1/programs/{program_pk}/webhooks/"]["post"],
        paths["/api/v1/projects/{project_pk}/webhooks/{id}/"]["put"],
        paths["/api/v1/projects/{project_pk}/webhooks/{id}/"]["patch"],
    ]
    for op in ops:
        assert "403" in op["responses"], op["operationId"]
        assert "API token" in op["responses"]["403"]["description"], op["operationId"]


# --- project- and program-bound tokens (ADR-1536) ----------------------------


def _bound_client_and_token(
    minter: object,
    *,
    project: Project | None = None,
    program: Program | None = None,
    scopes: list[str] | None = None,
) -> tuple[APIClient, ApiToken]:
    """A project/program token as the settings endpoint mints it: no owner, minter recorded."""
    raw = f"{TOKEN_PREFIX}{uuid.uuid4().hex}{uuid.uuid4().hex}"
    token = ApiToken.objects.create(
        owner=None,
        project=project,
        program=program,
        name="bound-bot",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=minter,
        scopes=scopes if scopes is not None else [SCOPE_WEBHOOKS_MANAGE],
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c, token


def _new_project(name: str) -> Project:
    return Project.objects.create(
        name=name, start_date=date(2026, 3, 1), calendar=Calendar.objects.create(name=f"C-{name}")
    )


def _failed_delivery(hook: Webhook) -> object:
    from trueppm_api.apps.webhooks.models import DeliveryStatus, WebhookDelivery

    return WebhookDelivery.objects.create(
        webhook=hook,
        event_type="task.created",
        payload={"_meta": {"sequence": 1}},
        status=DeliveryStatus.FAILED,
        attempt_count=5,
        response_status=500,
    )


def _every_action(base: str, hook_pk: object, delivery_pk: object) -> list[tuple[str, str, object]]:
    """One request per webhook action, against ``base`` (a ``.../webhooks/`` URL)."""
    detail = f"{base}{hook_pk}/"
    return [
        ("get", base, None),
        ("post", base, _BODY),
        ("get", detail, None),
        ("patch", detail, {"events": ["task.updated"]}),
        ("put", detail, _BODY),
        ("post", f"{detail}test/", None),
        ("get", f"{detail}deliveries/", None),
        ("post", f"{detail}deliveries/{delivery_pk}/replay/", None),
        ("delete", detail, None),
    ]


def _send(c: APIClient, method: str, url: str, body: object) -> int:
    from trueppm_api.apps.webhooks import tasks as wh_tasks
    from trueppm_api.apps.webhooks import views as wh_views

    with (
        patch.object(wh_tasks.deliver_webhook, "delay"),
        patch.object(wh_views.deliver_webhook, "delay"),
    ):
        fn = getattr(c, method)
        resp = fn(url, body, format="json") if body is not None else fn(url)
    return int(resp.status_code)


@pytest.fixture
def program_setup(db: object) -> tuple[Program, Project, object, Webhook]:
    """A program, one member project, a program Admin who is Admin on that project too."""
    program = Program.objects.create(name="BoundProg")
    member_project = _new_project("BoundMember")
    member_project.program = program
    member_project.save(update_fields=["program"])
    padmin = User.objects.create_user(username="wh_bound_padmin", password="pw")
    ProgramMembership.objects.create(program=program, user=padmin, role=Role.ADMIN)
    ProjectMembership.objects.create(project=member_project, user=padmin, role=Role.ADMIN)
    hook = Webhook.objects.create(
        program=program,
        url="https://example.com/prog",
        secret="p" * 40,
        events=["task.created"],
        created_by=padmin,
    )
    return program, member_project, padmin, hook


@pytest.mark.django_db
def test_project_token_manages_its_own_projects_webhooks(
    project: Project, admin: object, webhook: Webhook
) -> None:
    c, _ = _bound_client_and_token(admin, project=project)
    delivery = _failed_delivery(webhook)
    base = _url(project)
    assert _send(c, "get", base, None) == 200
    created = c.post(base, _BODY, format="json")
    assert created.status_code == 201, created.data
    pk = created.data["id"]
    assert Webhook.objects.get(pk=pk).created_by_id == admin.pk  # acts as its minter
    assert _send(c, "get", f"{base}{pk}/", None) == 200
    assert _send(c, "patch", f"{base}{pk}/", {"events": ["task.updated"]}) == 200
    assert _send(c, "put", f"{base}{pk}/", _BODY) == 200
    assert _send(c, "post", f"{base}{pk}/test/", None) == 202
    assert _send(c, "post", f"{base}{webhook.pk}/deliveries/{delivery.pk}/replay/", None) == 202
    assert _send(c, "delete", f"{base}{pk}/", None) == 204


@pytest.mark.django_db
def test_program_token_manages_its_own_programs_webhooks(
    program_setup: tuple[Program, Project, object, Webhook],
) -> None:
    program, _, padmin, hook = program_setup
    c, _ = _bound_client_and_token(padmin, program=program)
    delivery = _failed_delivery(hook)
    base = f"/api/v1/programs/{program.pk}/webhooks/"
    assert _send(c, "get", base, None) == 200
    created = c.post(base, _BODY, format="json")
    assert created.status_code == 201, created.data
    pk = created.data["id"]
    assert _send(c, "get", f"{base}{pk}/", None) == 200
    assert _send(c, "patch", f"{base}{pk}/", {"events": ["task.updated"]}) == 200
    assert _send(c, "put", f"{base}{pk}/", _BODY) == 200
    assert _send(c, "post", f"{base}{pk}/test/", None) == 202
    assert _send(c, "post", f"{base}{hook.pk}/deliveries/{delivery.pk}/replay/", None) == 202
    assert _send(c, "delete", f"{base}{pk}/", None) == 204


@pytest.mark.django_db
def test_bound_tokens_are_401_on_every_other_scope_the_minter_administers(
    project: Project, admin: object, program_setup: tuple[Program, Project, object, Webhook]
) -> None:
    """Wrong project, wrong program, a project token on a program route and vice versa.

    The minter administers every target here, so a 401 can only come from the binding.
    """
    program, member_project, padmin, prog_hook = program_setup
    # The project-token minter also administers another project and the program.
    other = _new_project("WHOther")
    ProjectMembership.objects.create(project=other, user=admin, role=Role.ADMIN)
    ProgramMembership.objects.create(program=program, user=admin, role=Role.ADMIN)
    other_hook = Webhook.objects.create(
        project=other,
        url="https://example.com/o",
        secret="o" * 40,
        events=["task.created"],
        created_by=admin,
    )
    member_hook = Webhook.objects.create(
        project=member_project,
        url="https://example.com/m",
        secret="m" * 40,
        events=["task.created"],
        created_by=padmin,
    )
    project_c, _ = _bound_client_and_token(admin, project=project)
    program_c, _ = _bound_client_and_token(padmin, program=program)
    other_delivery = _failed_delivery(other_hook)
    prog_delivery = _failed_delivery(prog_hook)
    member_delivery = _failed_delivery(member_hook)
    cases = [
        (project_c, _every_action(_url(other), other_hook.pk, other_delivery.pk)),
        (
            project_c,
            _every_action(
                f"/api/v1/programs/{program.pk}/webhooks/", prog_hook.pk, prog_delivery.pk
            ),
        ),
        (program_c, _every_action(_url(member_project), member_hook.pk, member_delivery.pk)),
        (
            project_c,
            _every_action(
                "/api/v1/projects/not-a-uuid/webhooks/", other_hook.pk, other_delivery.pk
            ),
        ),
        (
            program_c,
            _every_action("/api/v1/programs/not-a-uuid/webhooks/", prog_hook.pk, prog_delivery.pk),
        ),
    ]
    before = set(Webhook.objects.values_list("pk", "url", "is_active"))
    for client, requests in cases:
        for method, url, body in requests:
            assert _send(client, method, url, body) == 401, (method, url)
    assert set(Webhook.objects.values_list("pk", "url", "is_active")) == before


@pytest.mark.django_db
def test_full_access_project_and_program_tokens_stay_401_on_webhook_routes(
    project: Project,
    admin: object,
    webhook: Webhook,
    program_setup: tuple[Program, Project, object, Webhook],
) -> None:
    program, _, padmin, prog_hook = program_setup
    project_c, _ = _bound_client_and_token(admin, project=project, scopes=[SCOPE_API_FULL])
    program_c, _ = _bound_client_and_token(padmin, program=program, scopes=[SCOPE_API_FULL])
    delivery = _failed_delivery(webhook)
    prog_delivery = _failed_delivery(prog_hook)
    for client, requests in (
        (project_c, _every_action(_url(project), webhook.pk, delivery.pk)),
        (
            program_c,
            _every_action(
                f"/api/v1/programs/{program.pk}/webhooks/", prog_hook.pk, prog_delivery.pk
            ),
        ),
    ):
        for method, url, body in requests:
            assert _send(client, method, url, body) == 401, (method, url)


@pytest.mark.django_db
def test_bound_tokens_cannot_read_the_delivery_log(
    project: Project,
    admin: object,
    webhook: Webhook,
    program_setup: tuple[Program, Project, object, Webhook],
) -> None:
    program, _, padmin, prog_hook = program_setup
    project_c, _ = _bound_client_and_token(admin, project=project)
    program_c, _ = _bound_client_and_token(padmin, program=program)
    assert project_c.get(f"{_url(project)}{webhook.pk}/deliveries/").status_code == 403
    prog_url = f"/api/v1/programs/{program.pk}/webhooks/{prog_hook.pk}/deliveries/"
    assert program_c.get(prog_url).status_code == 403


@pytest.mark.django_db
def test_bound_token_is_nothing_but_webhooks(project: Project, admin: object) -> None:
    """Task-sync, the MCP-readable project read and a general route all answer 401."""
    c, _ = _bound_client_and_token(admin, project=project)
    assert c.post(f"/api/v1/projects/{project.pk}/task-sync/", {}, format="json").status_code == 401
    for url in (
        f"/api/v1/projects/{project.pk}/",
        f"/api/v1/projects/{project.pk}/phases/",
        "/api/v1/tasks/",
        "/api/v1/auth/me/",
    ):
        assert c.get(url).status_code == 401, url


@pytest.mark.django_db
@pytest.mark.parametrize("change", ["demoted", "removed"])
def test_bound_token_follows_the_minters_live_role(
    project: Project, admin: object, webhook: Webhook, change: str
) -> None:
    """Not an org asset: the token gets exactly what the minter's session now gets."""
    c, _ = _bound_client_and_token(admin, project=project)
    membership = ProjectMembership.objects.get(project=project, user=admin)
    if change == "demoted":
        membership.role = Role.MEMBER
        membership.save(update_fields=["role"])
    else:
        membership.delete()
    session = _session(admin)
    for method, url, body in (
        ("get", _url(project), None),
        ("post", _url(project), _BODY),
        ("patch", f"{_url(project)}{webhook.pk}/", {"events": ["task.updated"]}),
        ("delete", f"{_url(project)}{webhook.pk}/", None),
    ):
        # Every one of these is refused for both callers, so neither consumes a row.
        assert _send(c, method, url, body) == _send(session, method, url, body), (method, url)
        if method != "get":
            assert _send(c, method, url, body) in (403, 404), (method, url)
    assert Webhook.objects.filter(pk=webhook.pk, is_active=True).exists()
    assert Webhook.objects.filter(project=project).count() == 1


@pytest.mark.django_db
def test_bound_token_of_a_disabled_or_deleted_minter_is_401(
    project: Project, admin: object
) -> None:
    from trueppm_api.apps.agents.models import AgentAction, AgentActionRefusalReason

    c, token = _bound_client_and_token(admin, project=project)
    admin.is_active = False
    admin.save(update_fields=["is_active"])
    assert c.get(_url(project)).status_code == 401
    assert c.post(_url(project), _BODY, format="json").status_code == 401
    rows = AgentAction.objects.filter(
        actor_token=token, refusal_reason=AgentActionRefusalReason.IDENTITY
    )
    assert rows.count() == 1
    assert "minting account" in rows.get().summary
    token.refresh_from_db()
    assert token.last_used_at is None

    minter = User.objects.create_user(username="wh_bound_gone", password="pw")
    ProjectMembership.objects.create(project=project, user=minter, role=Role.ADMIN)
    gone_c, gone = _bound_client_and_token(minter, project=project)
    minter.delete()
    gone.refresh_from_db()
    assert gone.created_by_id is None
    assert gone_c.get(_url(project)).status_code == 401


@pytest.mark.django_db
def test_revoking_a_bound_token_deactivates_the_webhooks_it_configured(
    project: Project,
    admin: object,
    webhook: Webhook,
    program_setup: tuple[Program, Project, object, Webhook],
) -> None:
    from trueppm_api.apps.projects.models import ApiTokenAuditAction, ApiTokenAuditEntry

    c, token = _bound_client_and_token(admin, project=project)
    created = c.post(_url(project), _BODY, format="json")
    assert created.status_code == 201, created.data
    repoint = c.patch(
        f"{_url(project)}{webhook.pk}/", {"url": "https://attacker.example.com/h"}, format="json"
    )
    assert repoint.status_code == 200, repoint.data
    disabled = Webhook.objects.create(
        project=project,
        url="https://example.com/off",
        secret="d" * 40,
        events=["task.created"],
        created_by=admin,
        is_active=False,
    )
    reenable = c.patch(f"{_url(project)}{disabled.pk}/", {"is_active": True}, format="json")
    assert reenable.status_code == 200, reenable.data
    untouched = Webhook.objects.create(
        project=project,
        url="https://example.com/own",
        secret="x" * 40,
        events=["task.created"],
        created_by=admin,
    )

    revoke = _session(admin).delete(f"/api/v1/projects/{project.pk}/api-tokens/{token.pk}/")
    assert revoke.status_code == 204
    for pk in (created.data["id"], webhook.pk, disabled.pk):
        row = Webhook.objects.get(pk=pk)
        assert row.is_active is False, pk
        assert "API token" in row.disabled_reason
    assert Webhook.objects.get(pk=untouched.pk).is_active is True
    entry = ApiTokenAuditEntry.objects.get(token=token, action=ApiTokenAuditAction.REVOKED.value)
    assert entry.detail["webhooks_deactivated"] == 3

    program, _, padmin, _ = program_setup
    pc, ptoken = _bound_client_and_token(padmin, program=program)
    prog = pc.post(f"/api/v1/programs/{program.pk}/webhooks/", _BODY, format="json")
    assert prog.status_code == 201, prog.data
    prevoke = _session(padmin).delete(f"/api/v1/programs/{program.pk}/api-tokens/{ptoken.pk}/")
    assert prevoke.status_code == 204
    assert Webhook.objects.get(pk=prog.data["id"]).is_active is False
    pentry = ApiTokenAuditEntry.objects.get(token=ptoken, action=ApiTokenAuditAction.REVOKED.value)
    assert pentry.detail["webhooks_deactivated"] == 1


@pytest.mark.django_db
@pytest.mark.parametrize("scope", ["project", "program"])
def test_a_revoke_landing_after_authentication_refuses_a_bound_tokens_write(
    project: Project, admin: object, scope: str
) -> None:
    from trueppm_api.apps.webhooks import views as wh_views

    if scope == "project":
        c, token = _bound_client_and_token(admin, project=project)
        url = _url(project)
    else:
        program = Program.objects.create(name="BoundRace")
        ProgramMembership.objects.create(program=program, user=admin, role=Role.ADMIN)
        c, token = _bound_client_and_token(admin, program=program)
        url = f"/api/v1/programs/{program.pk}/webhooks/"
    before = set(Webhook.objects.values_list("pk", flat=True))
    real = wh_views.lock_and_recheck_credential_cutoff

    def revoke_then_lock(request: object) -> None:
        _revoke_like_destroy(token)
        real(request)

    with patch.object(wh_views, "lock_and_recheck_credential_cutoff", revoke_then_lock):
        resp = c.post(url, _BODY, format="json")
    assert resp.status_code == 401, resp.data
    assert set(Webhook.objects.values_list("pk", flat=True)) == before


@pytest.mark.django_db
def test_a_minter_password_reset_refuses_writes_and_stops_its_webhooks(
    project: Project, admin: object
) -> None:
    from django.contrib.auth.tokens import default_token_generator
    from django.core.cache import cache
    from django.utils.encoding import force_bytes
    from django.utils.http import urlsafe_base64_encode

    c, _ = _bound_client_and_token(admin, project=project)
    created = c.post(_url(project), _BODY, format="json")
    assert created.status_code == 201, created.data

    resp = APIClient().post(
        "/api/v1/auth/password/reset/confirm/",
        {
            "uid": urlsafe_base64_encode(force_bytes(admin.pk)),
            "token": default_token_generator.make_token(admin),
            "new_password": f"Reset-{uuid.uuid4().hex}",
        },
        format="json",
    )
    assert resp.status_code == 200, resp.data
    cache.clear()

    assert c.post(_url(project), _BODY, format="json").status_code == 401
    assert Webhook.objects.get(pk=created.data["id"]).is_active is False


@pytest.mark.django_db
def test_program_token_webhook_does_not_fire_on_a_project_its_minter_does_not_administer() -> None:
    """Dispatch evaluates the minter, not the token: no project Admin, no delivery."""
    from unittest.mock import MagicMock

    from trueppm_api.apps.webhooks import tasks as wh_tasks
    from trueppm_api.apps.webhooks.dispatch import dispatch_webhooks

    program = Program.objects.create(name="DispatchProg")
    x = _new_project("DispatchX")
    x.program = program
    x.save(update_fields=["program"])
    padmin = User.objects.create_user(username="wh_bound_dispatch", password="pw")
    ProgramMembership.objects.create(program=program, user=padmin, role=Role.ADMIN)
    c, _ = _bound_client_and_token(padmin, program=program)
    created = c.post(f"/api/v1/programs/{program.pk}/webhooks/", _BODY, format="json")
    assert created.status_code == 201, created.data

    def fired() -> int:
        with patch.object(wh_tasks, "deliver_webhook") as task:
            task.delay = MagicMock()
            dispatch_webhooks(str(x.pk), "task.created", {"id": "t1"})
            return int(task.delay.call_count)

    assert fired() == 0
    # Non-vacuous: the same webhook fires once the minter is Admin on X.
    ProjectMembership.objects.create(project=x, user=padmin, role=Role.ADMIN)
    assert fired() == 1


@pytest.mark.django_db
def test_program_token_edit_is_refused_like_the_minters_session_without_member_access(
    program_setup: tuple[Program, Project, object, Webhook],
) -> None:
    program, member_project, padmin, hook = program_setup
    ProjectMembership.objects.filter(project=member_project, user=padmin).delete()
    c, _ = _bound_client_and_token(padmin, program=program)
    url = f"/api/v1/programs/{program.pk}/webhooks/{hook.pk}/"
    token_status = c.patch(url, {"events": ["task.updated"]}, format="json").status_code
    session_status = (
        _session(padmin).patch(url, {"events": ["task.updated"]}, format="json").status_code
    )
    assert token_status == session_status == 403
