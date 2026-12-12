"""Multi-invite and the shareable invite link (#1410).

The link is a new unauthenticated entry point, so most of this file is about what a
link-holder can NOT do: create an account, choose a role, learn which addresses
exist, or keep using a link after it was rotated, revoked, expired, used up or its
issuer lost Admin.
"""

from __future__ import annotations

import re
import secrets
from datetime import timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.services import revoke_pending_workspace_invites
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import SCOPE_LEGACY_FULL, ApiToken
from trueppm_api.apps.workspace import services
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    InviteStatus,
    Workspace,
    WorkspaceInvite,
    WorkspaceInviteLink,
    WorkspaceMembership,
    WorkspaceRole,
)

User = get_user_model()
BULK = "/api/v1/workspace/invites/bulk/"
LINK = "/api/v1/workspace/invite-link/"
REDEEM = "/api/v1/workspace/invites/accept/link/"
REPO_ROOT = Path(__file__).resolve().parents[5]


def _user(name: str, role: int | None = None) -> Any:
    user = User.objects.create_user(username=name, password="pw", email=f"{name}@example.com")
    if role is not None:
        WorkspaceMembership.objects.create(workspace=Workspace.load(), user=user, role=role)
    return user


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _bearer(owner: Any) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=owner,
        name="pat",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=[SCOPE_LEGACY_FULL],
        expires_at=timezone.now() + timedelta(days=30),
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c


@pytest.fixture(autouse=True)
def _clear_throttles() -> None:
    cache.clear()


@pytest.fixture
def owner(db: object) -> Any:
    return _user("inv_owner", WorkspaceRole.OWNER)


@pytest.fixture
def admin(db: object) -> Any:
    return _user("inv_admin", WorkspaceRole.ADMIN)


def _issue(user: Any) -> str:
    resp = _client(user).post(LINK)
    assert resp.status_code == 201, resp.content
    token: str = resp.json()["token"]
    return token


# --- bulk invites -----------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize("role", [WorkspaceRole.OWNER, WorkspaceRole.ADMIN])
def test_owner_and_admin_can_bulk_invite(role: int) -> None:
    actor = _user("actor", role)
    body = {"invites": [{"email": "a@x.io", "role": 100}, {"email": "b@x.io", "role": 100}]}
    resp = _client(actor).post(BULK, body, format="json")
    assert resp.status_code == 200, resp.content
    assert [r["outcome"] for r in resp.json()["results"]] == ["invited", "invited"]
    assert WorkspaceInvite.objects.filter(status=InviteStatus.PENDING).count() == 2
    assert (
        AuditEvent.objects.filter(
            event_type=AuditEventType.INVITE_SENT, metadata__source="bulk"
        ).count()
        == 2
    )


@pytest.mark.django_db
@pytest.mark.parametrize("role", [WorkspaceRole.MEMBER, None])
def test_member_and_implicit_member_cannot_bulk_invite(role: int | None) -> None:
    body = {"invites": [{"email": "a@x.io", "role": 100}]}
    resp = _client(_user("m", role)).post(BULK, body, format="json")
    assert resp.status_code == 403
    assert not WorkspaceInvite.objects.exists()


@pytest.mark.django_db
def test_anonymous_and_api_token_cannot_bulk_invite(owner: Any) -> None:
    body = {"invites": [{"email": "a@x.io", "role": 100}]}
    assert APIClient().post(BULK, body, format="json").status_code == 401
    assert _bearer(owner).post(BULK, body, format="json").status_code == 403
    assert not WorkspaceInvite.objects.exists()


@pytest.mark.django_db
def test_bulk_is_idempotent_on_repeated_and_existing_emails(owner: Any) -> None:
    _user("taken")  # taken@example.com is an active account
    body = {
        "invites": [
            {"email": "new@x.io", "role": 100},
            {"email": "NEW@x.io", "role": 300},  # same person, first row wins
            {"email": "taken@example.com", "role": 100},
        ]
    }
    c = _client(owner)
    first = c.post(BULK, body, format="json").json()["results"]
    assert [(r["email"], r["outcome"]) for r in first] == [
        ("new@x.io", "invited"),
        ("taken@example.com", "already_member"),
    ]
    assert first[0]["invite"]["role_value"] == WorkspaceRole.MEMBER
    second = c.post(BULK, body, format="json").json()["results"]
    assert [r["outcome"] for r in second] == ["already_pending", "already_member"]
    assert all(r["invite"] is None for r in second)
    assert WorkspaceInvite.objects.count() == 1


@pytest.mark.django_db
def test_bulk_role_ceiling_refuses_the_whole_batch(admin: Any) -> None:
    body = {"invites": [{"email": "a@x.io", "role": 100}, {"email": "b@x.io", "role": 300}]}
    assert _client(admin).post(BULK, body, format="json").status_code == 403
    assert not WorkspaceInvite.objects.exists()


@pytest.mark.django_db
def test_bulk_rejects_empty_oversized_and_unknown_roles(owner: Any) -> None:
    c = _client(owner)
    assert c.post(BULK, {"invites": []}, format="json").status_code == 400
    many = [{"email": f"u{i}@x.io", "role": 100} for i in range(21)]
    assert c.post(BULK, {"invites": many}, format="json").status_code == 400
    bad = {"invites": [{"email": "a@x.io", "role": 200}]}
    assert c.post(BULK, bad, format="json").status_code == 400


@pytest.mark.django_db
def test_bulk_query_count_does_not_grow_per_existing_row(
    owner: Any, django_assert_max_num_queries: Any
) -> None:
    for i in range(10):
        _user(f"ex{i}")
    body = {"invites": [{"email": f"ex{i}@example.com", "role": 100} for i in range(10)]}
    with django_assert_max_num_queries(20):
        resp = _client(owner).post(BULK, body, format="json")
    assert {r["outcome"] for r in resp.json()["results"]} == {"already_member"}


# --- shareable link: issue / read / revoke -----------------------------------


@pytest.mark.django_db
def test_issue_returns_token_once_and_stores_only_its_hash(owner: Any) -> None:
    resp = _client(owner).post(LINK)
    data = resp.json()
    assert resp.status_code == 201
    assert data["active"] is True and data["role"] == "Member"
    assert len(data["token"]) >= 43  # token_urlsafe(32): 256 bits
    link = WorkspaceInviteLink.objects.get()
    assert link.token_hash == sha256_hex(data["token"])
    assert data["token"] not in link.token_hash
    assert link.expires_at - timezone.now() <= timedelta(days=7)
    read = _client(owner).get(LINK).json()
    assert read["active"] is True and "token" not in read
    assert AuditEvent.objects.filter(event_type=AuditEventType.INVITE_LINK_CREATED).count() == 1


@pytest.mark.django_db
def test_get_with_no_link_is_inactive(owner: Any) -> None:
    assert _client(owner).get(LINK).json() == {
        "active": False,
        "role": "Member",
        "created_at": None,
        "expires_at": None,
        "redemption_count": 0,
        "max_redemptions": 0,
    }


@pytest.mark.django_db
@pytest.mark.parametrize("role", [WorkspaceRole.MEMBER, None])
def test_member_cannot_read_issue_or_revoke_link(role: int | None) -> None:
    c = _client(_user("m", role))
    assert c.get(LINK).status_code == 403
    assert c.post(LINK).status_code == 403
    assert c.delete(LINK).status_code == 403
    assert not WorkspaceInviteLink.objects.exists()


@pytest.mark.django_db
def test_anonymous_and_api_token_cannot_issue_link(owner: Any) -> None:
    assert APIClient().post(LINK).status_code == 401
    assert _bearer(owner).post(LINK).status_code == 403
    assert _bearer(owner).delete(LINK).status_code == 403
    assert not WorkspaceInviteLink.objects.exists()


@pytest.mark.django_db
def test_reissue_revokes_the_previous_link(owner: Any) -> None:
    old = _issue(owner)
    new = _issue(owner)
    anon = APIClient()
    assert anon.post(REDEEM, {"token": old, "email": "a@x.io"}, format="json").status_code == 400
    assert anon.post(REDEEM, {"token": new, "email": "a@x.io"}, format="json").status_code == 202


@pytest.mark.django_db
def test_reissue_leaves_exactly_one_live_link(owner: Any) -> None:
    _issue(owner)
    _issue(owner)
    assert WorkspaceInviteLink.objects.count() == 2
    assert WorkspaceInviteLink.objects.filter(revoked_at__isnull=True).count() == 1


@pytest.mark.django_db
def test_issue_locks_the_workspace_row_before_revoking(owner: Any) -> None:
    """Concurrent issuers serialize on the singleton, so only one link stays live.

    Without the row lock two POSTs each revoke only the links they can see and both
    commit a live one. The lock must come before the revoke to close that window.
    """

    with CaptureQueriesContext(connection) as ctx:
        services.issue_invite_link(created_by=owner)
    sqls = [q["sql"] for q in ctx.captured_queries]
    ws_table = f'"{Workspace._meta.db_table}"'
    link_table = f'"{WorkspaceInviteLink._meta.db_table}"'
    lock = next(i for i, q in enumerate(sqls) if "FOR UPDATE" in q and ws_table in q)
    revoke = next(i for i, q in enumerate(sqls) if link_table in q)
    assert lock < revoke


@pytest.mark.django_db
def test_active_agrees_with_redemption_when_the_issuer_loses_admin(owner: Any, admin: Any) -> None:
    """``active`` must not report a link live that redemption would refuse."""
    token = _issue(admin)
    assert _client(owner).get(LINK).json()["active"] is True
    WorkspaceMembership.objects.filter(user=admin).update(role=WorkspaceRole.MEMBER)
    assert _client(owner).get(LINK).json()["active"] is False
    resp = APIClient().post(REDEEM, {"token": token, "email": "a@x.io"}, format="json")
    assert resp.status_code == 400


@pytest.mark.django_db
def test_delete_revokes(owner: Any) -> None:
    token = _issue(owner)
    assert _client(owner).delete(LINK).status_code == 204
    resp = APIClient().post(REDEEM, {"token": token, "email": "a@x.io"}, format="json")
    assert resp.status_code == 400
    assert _client(owner).get(LINK).json()["active"] is False
    assert AuditEvent.objects.filter(event_type=AuditEventType.INVITE_LINK_REVOKED).count() == 1


# --- shareable link: redeem ---------------------------------------------------


@pytest.mark.django_db
def test_redeem_creates_an_email_bound_member_invite_not_an_account(admin: Any) -> None:
    token = _issue(admin)
    users_before = User.objects.count()
    resp = APIClient().post(REDEEM, {"token": token, "email": "joiner@x.io"}, format="json")
    assert resp.status_code == 202
    assert User.objects.count() == users_before
    invite = WorkspaceInvite.objects.get()
    assert invite.email == "joiner@x.io"
    assert invite.role == WorkspaceRole.MEMBER  # never above Member, whoever issued it
    assert invite.invited_by == admin
    assert invite.email_pending is True
    assert WorkspaceInviteLink.objects.get().redemption_count == 1
    assert AuditEvent.objects.filter(
        event_type=AuditEventType.INVITE_SENT, metadata__source="link"
    ).exists()


@pytest.mark.django_db
def test_owner_issued_link_still_yields_member_only(owner: Any) -> None:
    token = _issue(owner)
    APIClient().post(REDEEM, {"token": token, "email": "j@x.io"}, format="json")
    assert WorkspaceInvite.objects.get().role == WorkspaceRole.MEMBER


@pytest.mark.django_db
def test_redeem_body_cannot_choose_a_role(owner: Any) -> None:
    token = _issue(owner)
    body = {"token": token, "email": "j@x.io", "role": WorkspaceRole.ADMIN}
    assert APIClient().post(REDEEM, body, format="json").status_code == 202
    assert WorkspaceInvite.objects.get().role == WorkspaceRole.MEMBER


@pytest.mark.django_db
def test_redeem_does_not_reveal_existing_accounts_or_pending_invites(owner: Any) -> None:
    _user("exists")
    token = _issue(owner)
    anon = APIClient()
    a = anon.post(REDEEM, {"token": token, "email": "exists@example.com"}, format="json")
    b = anon.post(REDEEM, {"token": token, "email": "fresh@x.io"}, format="json")
    c = anon.post(REDEEM, {"token": token, "email": "FRESH@x.io"}, format="json")
    assert a.status_code == b.status_code == c.status_code == 202
    assert a.json() == b.json() == c.json()
    # Only the genuinely new address cost an invite and a redemption.
    assert list(WorkspaceInvite.objects.values_list("email", flat=True)) == ["fresh@x.io"]
    assert WorkspaceInviteLink.objects.get().redemption_count == 1


@pytest.mark.django_db
def test_redeem_does_the_same_synchronous_work_for_known_and_new_addresses(
    owner: Any, django_capture_on_commit_callbacks: Any
) -> None:
    """Equal statements and an equal drain nudge, so timing does not mark accounts (#5305)."""
    _user("exists")
    token = _issue(owner)

    def redeem(email: str) -> tuple[list[str], int]:
        with (
            patch("trueppm_api.apps.workspace.services.drain_invite_emails_soon") as nudge,
            CaptureQueriesContext(connection) as queries,
            django_capture_on_commit_callbacks(execute=True),
        ):
            services.redeem_invite_link(token=token, email=email)
        # Statement verb and table only: parameters and savepoint ids differ.
        shape = [
            " ".join(re.findall(r'^\w+|(?:FROM|INTO|UPDATE) "\w+"', q["sql"]))
            for q in queries.captured_queries
            if not q["sql"].startswith(("SAVEPOINT", "RELEASE", "ROLLBACK"))
        ]
        return shape, nudge.call_count

    known_shape, known_nudges = redeem("exists@example.com")
    assert not WorkspaceInvite.objects.exists()
    assert not AuditEvent.objects.filter(event_type=AuditEventType.INVITE_SENT).exists()
    assert WorkspaceInviteLink.objects.get().redemption_count == 0

    new_shape, new_nudges = redeem("fresh@x.io")

    assert known_shape == new_shape
    assert any(s.startswith("INSERT") for s in known_shape)
    assert known_nudges == new_nudges == 1


@pytest.mark.django_db
def test_unknown_expired_and_used_up_links_share_one_refusal(owner: Any) -> None:
    anon = APIClient()
    unknown = anon.post(REDEEM, {"token": "nope", "email": "a@x.io"}, format="json")
    token = _issue(owner)
    WorkspaceInviteLink.objects.update(expires_at=timezone.now() - timedelta(seconds=1))
    expired = anon.post(REDEEM, {"token": token, "email": "a@x.io"}, format="json")
    token = _issue(owner)
    WorkspaceInviteLink.objects.filter(revoked_at__isnull=True).update(
        redemption_count=5, max_redemptions=5
    )
    used_up = anon.post(REDEEM, {"token": token, "email": "a@x.io"}, format="json")
    assert unknown.status_code == expired.status_code == used_up.status_code == 400
    assert unknown.json() == expired.json() == used_up.json()
    assert not WorkspaceInvite.objects.exists()


@pytest.mark.django_db
def test_link_dies_when_its_issuer_is_demoted_or_deactivated(admin: Any) -> None:
    token = _issue(admin)
    WorkspaceMembership.objects.filter(user=admin).update(role=WorkspaceRole.MEMBER)
    resp = APIClient().post(REDEEM, {"token": token, "email": "a@x.io"}, format="json")
    assert resp.status_code == 400
    WorkspaceMembership.objects.filter(user=admin).update(role=WorkspaceRole.ADMIN)
    User.objects.filter(pk=admin.pk).update(is_active=False)
    resp = APIClient().post(REDEEM, {"token": token, "email": "a@x.io"}, format="json")
    assert resp.status_code == 400
    assert not WorkspaceInvite.objects.exists()


@pytest.mark.django_db
def test_security_sweep_revokes_the_issuers_links(admin: Any) -> None:
    token = _issue(admin)
    revoke_pending_workspace_invites(admin, actor=None)
    assert WorkspaceInviteLink.objects.get().revoked_at is not None
    resp = APIClient().post(REDEEM, {"token": token, "email": "a@x.io"}, format="json")
    assert resp.status_code == 400


@pytest.mark.django_db
def test_redeem_ignores_session_and_validates_email(owner: Any) -> None:
    token = _issue(owner)
    resp = _client(owner).post(REDEEM, {"token": token, "email": "not-an-email"}, format="json")
    assert resp.status_code == 400
    assert not WorkspaceInvite.objects.exists()


@pytest.mark.django_db
def test_redeem_is_throttled_per_client(owner: Any) -> None:
    token = _issue(owner)
    anon = APIClient()
    codes = [
        anon.post(REDEEM, {"token": token, "email": f"t{i}@x.io"}, format="json").status_code
        for i in range(11)
    ]
    assert codes[:10] == [202] * 10
    assert codes[10] == 429


@pytest.mark.parametrize(
    "conf",
    [
        "nginx/app.conf.template",
        "nginx/app-http.conf.template",
        "packages/helm/templates/web/configmap.yaml",
    ],
)
def test_redeem_path_is_inside_the_edge_auth_rate_limit(conf: str) -> None:
    """The edge auth limit (#5170) is a regex location; the redeem route must match it."""
    text = (REPO_ROOT / conf).read_text()
    match = re.search(r"location ~ (\^/api/v1/\(auth/[^ ]*workspace/invites/accept\)/) \{", text)
    assert match, f"auth rate-limit location not found in {conf}"
    assert re.match(match.group(1), REDEEM)


@pytest.mark.django_db
def test_zero_invites_skip_path_completes_onboarding(owner: Any) -> None:
    """The invite step is optional: finishing setup needs no invite and no link."""
    c = _client(owner)
    c.patch("/api/v1/workspace/onboarding/", {"stage": "invite"}, format="json")
    resp = c.patch("/api/v1/workspace/onboarding/", {"state": "completed"}, format="json")
    assert resp.status_code == 200
    assert resp.json()["state"] == "completed"
    assert not WorkspaceInvite.objects.exists()
    assert not WorkspaceInviteLink.objects.exists()


@pytest.mark.django_db
def test_bulk_locks_the_workspace_row_before_the_pending_check(owner: Any) -> None:
    """Concurrent identical bulk POSTs serialize, so one address gets one invite.

    The pending-invite index is a plain index, so the lock must be taken before
    the pending read or both requests pass the check and each mails the address.
    """

    with CaptureQueriesContext(connection) as ctx:
        services.bulk_create_invites(rows=[("lock@x.io", WorkspaceRole.MEMBER)], invited_by=owner)
    sqls = [q["sql"] for q in ctx.captured_queries]
    ws_table = f'"{Workspace._meta.db_table}"'
    invite_table = f'"{WorkspaceInvite._meta.db_table}"'
    lock = next(i for i, q in enumerate(sqls) if "FOR UPDATE" in q and ws_table in q)
    pending = next(i for i, q in enumerate(sqls) if invite_table in q and "SELECT" in q)
    assert lock < pending


@pytest.mark.django_db
def test_redeem_takes_the_link_row_lock_before_the_cap_check(owner: Any) -> None:
    """Redemptions at a cap of one serialize on the link row (FOR UPDATE)."""

    token = _issue(owner)
    with CaptureQueriesContext(connection) as ctx:
        services.redeem_invite_link(token=token, email="cap@x.io")
    sqls = [q["sql"] for q in ctx.captured_queries]
    link_table = f'"{WorkspaceInviteLink._meta.db_table}"'
    locked = next(
        i for i, q in enumerate(sqls) if "SELECT" in q and "FOR UPDATE" in q and link_table in q
    )
    spend = next(i for i, q in enumerate(sqls) if q.startswith("UPDATE") and link_table in q)
    assert locked < spend


@pytest.mark.django_db
def test_redeem_locks_the_workspace_row_before_the_link_and_the_pending_check(
    owner: Any,
) -> None:
    """Redemption takes workspace THEN link, the order ``issue_invite_link`` uses (#5252).

    Issuing holds the workspace lock and then row-locks every unrevoked link via its
    revoke UPDATE; a redeemer that locked the link first and then waited on the
    workspace would deadlock against it.
    """

    token = _issue(owner)
    with CaptureQueriesContext(connection) as ctx:
        services.redeem_invite_link(token=token, email="race@x.io")
    sqls = [q["sql"] for q in ctx.captured_queries]
    ws_table = f'"{Workspace._meta.db_table}"'
    link_table = f'"{WorkspaceInviteLink._meta.db_table}"'
    invite_table = f'"{WorkspaceInvite._meta.db_table}"'
    lock = next(i for i, q in enumerate(sqls) if "FOR UPDATE" in q and ws_table in q)
    link = next(i for i, q in enumerate(sqls) if "FOR UPDATE" in q and link_table in q)
    pending = next(i for i, q in enumerate(sqls) if invite_table in q and "SELECT" in q)
    assert lock < link < pending
    # No link row lock is held when the workspace lock is requested.
    assert not any("FOR UPDATE" in q and link_table in q for q in sqls[:lock])


@pytest.mark.django_db
def test_redeem_rechecks_the_link_under_the_lock(owner: Any) -> None:
    """A link revoked between the unlocked screen and the lock is refused (#5252)."""

    token = _issue(owner)
    real_lock = services.lock_workspace_for_invites

    def lock_then_revoke() -> Workspace:
        ws = real_lock()
        WorkspaceInviteLink.objects.update(revoked_at=timezone.now())
        return ws

    with (
        patch.object(services, "lock_workspace_for_invites", lock_then_revoke),
        pytest.raises(services.InviteError),
    ):
        services.redeem_invite_link(token=token, email="late@x.io")
    assert not WorkspaceInvite.objects.filter(email__iexact="late@x.io").exists()


@pytest.mark.django_db
def test_single_invite_locks_the_workspace_row_before_the_pending_check(owner: Any) -> None:
    """The single-invite POST takes the same lock before reading pending invites (#5252)."""
    with CaptureQueriesContext(connection) as ctx:
        resp = _client(owner).post(
            "/api/v1/workspace/invites/",
            {"email": "single@x.io", "role": WorkspaceRole.MEMBER},
            format="json",
        )
    assert resp.status_code == 201, resp.content
    sqls = [q["sql"] for q in ctx.captured_queries]
    ws_table = f'"{Workspace._meta.db_table}"'
    invite_table = f'"{WorkspaceInvite._meta.db_table}"'
    lock = next(i for i, q in enumerate(sqls) if "FOR UPDATE" in q and ws_table in q)
    pending = next(
        i for i, q in enumerate(sqls) if invite_table in q and "SELECT" in q and "pending" in q
    )
    assert lock < pending
