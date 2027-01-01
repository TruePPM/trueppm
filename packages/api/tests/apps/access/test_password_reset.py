"""Self-service password reset endpoint tests (#765, ADR-0209).

Covers the two endpoints and the security properties they must hold:
  - the request endpoint returns an identical 200 for existing and non-existing
    addresses (no user enumeration) and only sends mail for a real account;
  - confirm with a valid uid+token sets the password and revokes every other
    session (all refresh tokens blacklisted);
  - invalid, unknown, and expired tokens all return the same ``invalid_token``;
  - the password policy is enforced server-side (length, number/symbol, reuse);
  - both endpoints are throttled under the shared ``password_reset`` scope, and the
    mail one account receives is capped whatever address the requests come from.
"""

from __future__ import annotations

import html
import secrets
import time
from typing import Any
from unittest.mock import patch

import pytest
from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.tokens import default_token_generator
from django.core import mail
from django.core.cache import cache
from django.core.checks import run_checks
from django.test import override_settings
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode
from rest_framework.test import APIClient
from rest_framework_simplejwt.token_blacklist.models import BlacklistedToken, OutstandingToken

from trueppm_api.core.password_reset import enforce_reset_password_policy
from trueppm_api.core.throttling import PasswordResetAccountRateThrottle

User = get_user_model()

_REQUEST_URL = "/api/v1/auth/password/reset/"
_CONFIRM_URL = "/api/v1/auth/password/reset/confirm/"
_LOGIN_URL = "/api/v1/auth/token/"
_REFRESH_URL = "/api/v1/auth/token/refresh/"
_COOKIE = settings.AUTH_REFRESH_COOKIE_NAME

_LOCMEM = "django.core.mail.backends.locmem.EmailBackend"
_OLD_PASSWORD = "correct-horse-battery"
_NEW_PASSWORD = "N3w-Secure-Passw0rd!"


@pytest.fixture(autouse=True)
def _clear_throttle_cache():
    # The reset endpoints are scoped-throttled (password_reset). Isolate the LocMem
    # throttle history so repeated calls across tests don't trip the 5/min cap.
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def user():
    return User.objects.create_user(
        username="reset_user", email="reset@example.com", password=_OLD_PASSWORD
    )


def _uid_token(u) -> tuple[str, str]:
    return urlsafe_base64_encode(force_bytes(u.pk)), default_token_generator.make_token(u)


# ---------------------------------------------------------------------------
# Request endpoint — no user enumeration
# ---------------------------------------------------------------------------


@override_settings(EMAIL_BACKEND=_LOCMEM, FRONTEND_BASE_URL="https://ppm.example.com")
@pytest.mark.django_db
def test_request_existing_email_returns_200_and_sends_link(user) -> None:
    mail.outbox.clear()
    resp = APIClient().post(_REQUEST_URL, {"email": "reset@example.com"}, format="json")

    assert resp.status_code == 200
    assert len(mail.outbox) == 1
    body = mail.outbox[0].body
    uid, _ = _uid_token(user)
    # The emailed link points at the SPA confirm route and carries the uid — in
    # the URL FRAGMENT, never the path (#3553).
    assert f"/reset-password/confirm#uid={uid}&token=" in body


def test_allauth_email_verification_is_mandatory() -> None:
    """Fail closed if allauth routes are ever mounted (#1732)."""
    assert settings.ACCOUNT_EMAIL_VERIFICATION == "mandatory"
    # "mandatory" requires an email field at signup; allauth's system check errors otherwise.
    assert "email*" in settings.ACCOUNT_SIGNUP_FIELDS
    errors = [c for c in run_checks() if c.is_serious()]
    assert errors == []


@override_settings(EMAIL_BACKEND=_LOCMEM, FRONTEND_BASE_URL="https://ppm.example.com")
@pytest.mark.django_db
def test_reset_link_carries_the_credential_only_in_the_fragment(user) -> None:
    """The uid/token pair must appear after the ``#`` and nowhere else (#3553).

    ``(uid, token)`` is a 30-minute bearer credential for the account. Everything
    before the fragment is visible to the SPA's own telemetry envelope, to its
    route-error boundary, to any path-logging proxy, and to any cross-origin
    destination as ``Referer``. A fragment is never transmitted to a server at
    all, so none of those can see it.

    Asserted on both MIME parts: the plain-text body and the HTML alternative are
    rendered separately, so a fix applied to one and not the other would leak
    through whichever the recipient's client displays.
    """
    mail.outbox.clear()
    APIClient().post(_REQUEST_URL, {"email": "reset@example.com"}, format="json")

    message = mail.outbox[0]
    uid, _ = _uid_token(user)
    parts = [message.body, *(content for content, _mimetype in message.alternatives)]

    for part in parts:
        # Locate the link, then split it at the fragment delimiter. The HTML part
        # renders the URL inside an href, where `&` is correctly written `&amp;`
        # (and decoded by every browser) — so unescape before parsing, rather
        # than asserting something weaker that a real breakage could satisfy.
        start = part.index("https://ppm.example.com/reset-password/confirm")
        link = html.unescape(part[start:].split()[0].split('"')[0])
        before_fragment, _, fragment = link.partition("#")

        assert before_fragment == "https://ppm.example.com/reset-password/confirm"
        assert "?" not in before_fragment, "a query string is sent to the server too"
        assert uid not in before_fragment
        assert fragment.startswith(f"uid={uid}&token=")
        # The token half must be present and non-empty — a link that lost it is
        # not "safe", it is broken.
        assert len(fragment.split("&token=")[1]) > 0


@override_settings(EMAIL_BACKEND=_LOCMEM, FRONTEND_BASE_URL="https://ppm.example.com")
@pytest.mark.django_db
def test_request_unknown_email_returns_200_and_sends_nothing() -> None:
    mail.outbox.clear()
    resp = APIClient().post(_REQUEST_URL, {"email": "nobody@example.com"}, format="json")

    assert resp.status_code == 200
    assert len(mail.outbox) == 0


@override_settings(EMAIL_BACKEND=_LOCMEM, FRONTEND_BASE_URL="https://ppm.example.com")
@pytest.mark.django_db
def test_request_response_body_is_identical_for_existing_and_unknown(user) -> None:
    client = APIClient()
    existing = client.post(_REQUEST_URL, {"email": "reset@example.com"}, format="json")
    cache.clear()  # avoid the throttle counting toward the second call
    unknown = client.post(_REQUEST_URL, {"email": "ghost@example.com"}, format="json")

    # No enumeration: the response is byte-identical whether or not the account exists.
    assert existing.status_code == unknown.status_code == 200
    assert existing.data == unknown.data


@override_settings(EMAIL_BACKEND=_LOCMEM, FRONTEND_BASE_URL="https://ppm.example.com")
@pytest.mark.django_db
def test_request_sso_only_account_sends_no_link_but_still_200() -> None:
    # An SSO-only account has an unusable password — it must get the same silent 200
    # and never a reset link (ADR-0209).
    sso_user = User.objects.create_user(username="sso_user", email="sso@example.com")
    sso_user.set_unusable_password()
    sso_user.save()

    mail.outbox.clear()
    resp = APIClient().post(_REQUEST_URL, {"email": "sso@example.com"}, format="json")

    assert resp.status_code == 200
    assert len(mail.outbox) == 0


@pytest.mark.django_db
def test_request_rejects_malformed_email() -> None:
    resp = APIClient().post(_REQUEST_URL, {"email": "not-an-email"}, format="json")
    assert resp.status_code == 400


# ---------------------------------------------------------------------------
# Confirm endpoint — happy path + session revocation
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_confirm_valid_token_sets_new_password(user) -> None:
    uid, token = _uid_token(user)
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": _NEW_PASSWORD},
        format="json",
    )

    assert resp.status_code == 200
    user.refresh_from_db()
    assert user.check_password(_NEW_PASSWORD)
    assert not user.check_password(_OLD_PASSWORD)


@pytest.mark.django_db
def test_confirm_revokes_all_other_sessions(user) -> None:
    client = APIClient()
    # Two active sessions → two outstanding refresh tokens.
    login1 = client.post(
        _LOGIN_URL, {"username": "reset_user", "password": _OLD_PASSWORD}, format="json"
    )
    cache.clear()
    login2 = client.post(
        _LOGIN_URL, {"username": "reset_user", "password": _OLD_PASSWORD}, format="json"
    )
    cache.clear()
    refresh_cookie_1 = login1.cookies[_COOKIE].value
    assert login2.status_code == 200
    assert OutstandingToken.objects.filter(user=user).count() == 2

    uid, token = _uid_token(user)
    confirm = client.post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert confirm.status_code == 200

    # Every outstanding refresh token for the user is now blacklisted...
    assert BlacklistedToken.objects.filter(token__user=user).count() == 2
    # ...so a pre-reset refresh cookie can no longer be exchanged for an access token.
    cache.clear()
    client.cookies[_COOKIE] = refresh_cookie_1
    refresh = client.post(_REFRESH_URL)
    assert refresh.status_code == 401


@pytest.mark.django_db
def test_confirm_revokes_personal_access_tokens_but_not_project_tokens(user) -> None:
    """A password reset revokes the user's PATs but leaves org tokens alone (ADR-0214)."""
    from datetime import date

    from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
    from trueppm_api.apps.projects.models import ApiToken, Calendar, Project

    def _mint(**kwargs):
        raw = TOKEN_PREFIX + secrets.token_hex(32)
        return ApiToken.objects.create(
            name="tok",
            token_prefix=raw[len(TOKEN_PREFIX) :][:8],
            token_hash=sha256_hex(raw),
            **kwargs,
        )

    # Two personal tokens owned by the resetting user, plus one project token they
    # happen to have minted (an org asset).
    pat_a = _mint(owner=user)
    pat_b = _mint(owner=user)
    cal = Calendar.objects.create(name="Std")
    project = Project.objects.create(name="P", start_date=date(2026, 1, 5), calendar=cal)
    project_token = _mint(project=project, created_by=user)

    uid, token = _uid_token(user)
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert resp.status_code == 200

    pat_a.refresh_from_db()
    pat_b.refresh_from_db()
    project_token.refresh_from_db()
    # Both personal tokens are revoked; the project token is untouched.
    assert pat_a.revoked_at is not None
    assert pat_b.revoked_at is not None
    assert project_token.revoked_at is None


@pytest.mark.django_db
def test_confirm_evicts_every_live_project_socket(user, django_capture_on_commit_callbacks) -> None:
    """#4462: revoking every credential is not enough — an already-open socket
    keeps streaming until it disconnects on its own, so a reset must also close
    it. One evict is scheduled per project the user holds a live membership in
    (the same loop account deactivation uses, #2850).

    Two *live* memberships, not one — a ``.first()``-style regression in the
    shared eviction helper would still pass a single-membership fixture, and
    that regression is exactly the shape this test exists to catch.
    """
    from datetime import date

    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.projects.models import Calendar, Project

    cal = Calendar.objects.create(name="Std")
    project_a = Project.objects.create(name="A", start_date=date(2026, 1, 5), calendar=cal)
    project_b = Project.objects.create(name="B", start_date=date(2026, 1, 5), calendar=cal)
    project_c = Project.objects.create(name="C", start_date=date(2026, 1, 5), calendar=cal)
    ProjectMembership.objects.create(project=project_a, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=project_b, user=user, role=Role.MEMBER)
    membership_c = ProjectMembership.objects.create(project=project_c, user=user, role=Role.MEMBER)
    membership_c.soft_delete()  # already evicted at revocation time; must not double-evict

    uid, token = _uid_token(user)
    with (
        patch("trueppm_api.apps.access.signals.evict_project_connection") as evict,
        django_capture_on_commit_callbacks(execute=True),
    ):
        resp = APIClient().post(
            _CONFIRM_URL,
            {"uid": uid, "token": token, "new_password": _NEW_PASSWORD},
            format="json",
        )
    assert resp.status_code == 200

    evicted = {call.args[0] for call in evict.call_args_list}
    assert evicted == {str(project_a.pk), str(project_b.pk)}
    assert all(call.args[1] == str(user.pk) for call in evict.call_args_list)


@pytest.mark.django_db
def test_confirm_revokes_share_links_and_git_automation_secret(user) -> None:
    """#4006: a reset is the "my credentials are compromised" path, so it must

    revoke the same durable, non-token grants that off-boarding revokes
    (``_revoke_offboarded_credentials``) — a public share link the user minted and
    a git-automation webhook secret they configured — not just sessions and PATs.
    A co-admin's own grant on the same project must survive untouched.
    """
    from datetime import date

    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.integrations.models import BoardAutomation
    from trueppm_api.apps.projects.authentication import sha256_hex
    from trueppm_api.apps.projects.models import Calendar, Project, ShareLink

    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=calendar)
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)

    coadmin = User.objects.create_user(username="coadmin_pwreset", password="pw")
    ProjectMembership.objects.create(project=project, user=coadmin, role=Role.ADMIN)

    user_link = ShareLink.objects.create(
        project=project,
        token_prefix="user-tok-pfx",
        token_hash=sha256_hex("user-share-link"),
        created_by=user,
    )
    coadmin_link = ShareLink.objects.create(
        project=project,
        token_prefix="coadmin-pfx",
        token_hash=sha256_hex("coadmin-share-link"),
        created_by=coadmin,
    )
    automation = BoardAutomation(project=project, enabled=True, configured_by=user)
    automation.set_secret("s3cr3t-webhook-token")
    automation.save()

    uid, token = _uid_token(user)
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert resp.status_code == 200

    user_link.refresh_from_db()
    coadmin_link.refresh_from_db()
    automation.refresh_from_db()
    assert user_link.revoked_at is not None
    assert coadmin_link.revoked_at is None
    assert automation.has_secret is False


@pytest.mark.django_db
def test_confirm_deactivates_webhooks_the_user_registered(user) -> None:
    """#4461: an outgoing webhook is exactly as durable as a PAT, and a leaked PAT
    or hijacked session could otherwise keep one delivering every subscribed
    event after the owner reset their password. A co-admin's own webhook on the
    same project must survive untouched.
    """
    from datetime import date

    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.projects.models import Calendar, Project
    from trueppm_api.apps.webhooks.models import Webhook

    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=calendar)
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)

    coadmin = User.objects.create_user(username="coadmin_pwreset_wh", password="pw")
    ProjectMembership.objects.create(project=project, user=coadmin, role=Role.ADMIN)

    user_webhook = Webhook.objects.create(
        project=project,
        url="https://example.com/hook-user",
        secret="user-secret-12345678901234567890",
        events=["task.created"],
        created_by=user,
    )
    coadmin_webhook = Webhook.objects.create(
        project=project,
        url="https://example.com/hook-coadmin",
        secret="coadmin-secret-1234567890123456789",
        events=["task.created"],
        created_by=coadmin,
    )

    uid, token = _uid_token(user)
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert resp.status_code == 200

    user_webhook.refresh_from_db()
    coadmin_webhook.refresh_from_db()
    assert user_webhook.is_active is False
    assert user_webhook.disabled_at is not None
    assert coadmin_webhook.is_active is True
    assert coadmin_webhook.disabled_at is None


@pytest.mark.django_db
def test_confirm_revoked_share_link_serves_410_after_reset(user) -> None:
    """The revoked-row effect is observable from the public serve path, not just

    the model: a share link the resetting user minted 410s once the reset runs.
    """
    from datetime import date

    from trueppm_api.apps.projects.authentication import sha256_hex
    from trueppm_api.apps.projects.models import Calendar, Project, ShareLink

    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(
        name="P", start_date=date(2026, 1, 1), calendar=calendar, public_sharing=True
    )
    raw_token = "user-share-link-raw"
    ShareLink.objects.create(
        project=project,
        token_prefix=raw_token[:12],
        token_hash=sha256_hex(raw_token),
        created_by=user,
    )

    uid, token = _uid_token(user)
    confirm = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert confirm.status_code == 200

    serve = APIClient().get(f"/api/v1/share/board/{raw_token}/")
    assert serve.status_code == 410


# ---------------------------------------------------------------------------
# Confirm endpoint — invalid / expired token (all indistinguishable)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_confirm_wrong_token_returns_invalid_token(user) -> None:
    uid, _ = _uid_token(user)
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": "not-a-real-token", "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "invalid_token"


@pytest.mark.django_db
def test_confirm_unknown_uid_returns_same_invalid_token() -> None:
    # A uid for a non-existent user must be indistinguishable from a wrong token.
    uid = urlsafe_base64_encode(force_bytes(999999))
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": "whatever", "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "invalid_token"


@pytest.mark.django_db
def test_confirm_malformed_uid_returns_invalid_token() -> None:
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": "!!!not-base64!!!", "token": "whatever", "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "invalid_token"


@override_settings(PASSWORD_RESET_TIMEOUT=-1)
@pytest.mark.django_db
def test_confirm_expired_token_returns_invalid_token(user) -> None:
    # A negative timeout makes any freshly-minted token already expired, so
    # check_token rejects it — deterministic, no time travel needed.
    uid, token = _uid_token(user)
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "invalid_token"
    user.refresh_from_db()
    assert user.check_password(_OLD_PASSWORD)  # unchanged


@pytest.mark.django_db
def test_confirm_token_is_single_use(user) -> None:
    uid, token = _uid_token(user)
    client = APIClient()
    first = client.post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": _NEW_PASSWORD},
        format="json",
    )
    assert first.status_code == 200
    # The same token no longer validates once the password hash has changed.
    cache.clear()
    second = client.post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": "An0ther-Passw0rd!"},
        format="json",
    )
    assert second.status_code == 400
    assert second.data["code"] == "invalid_token"


# ---------------------------------------------------------------------------
# Confirm endpoint — password policy
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize(
    "weak",
    [
        "short1!",  # < 10 chars
        "alllowercaseletters",  # >= 10 but no number/symbol
    ],
)
def test_confirm_weak_password_returns_weak_password(user, weak) -> None:
    uid, token = _uid_token(user)
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": weak},
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "weak_password"
    assert isinstance(resp.data["messages"], list) and resp.data["messages"]
    user.refresh_from_db()
    assert user.check_password(_OLD_PASSWORD)  # unchanged


@pytest.mark.django_db
def test_confirm_rejects_reuse_of_current_password(user) -> None:
    uid, token = _uid_token(user)
    resp = APIClient().post(
        _CONFIRM_URL,
        {"uid": uid, "token": token, "new_password": _OLD_PASSWORD},
        format="json",
    )
    assert resp.status_code == 400
    assert resp.data["code"] == "weak_password"
    assert any("different" in m.lower() for m in resp.data["messages"])


@pytest.mark.django_db
def test_enforce_policy_aggregates_all_violations(user) -> None:
    # A too-short, letters-only password should surface both the length and the
    # number/symbol failures in one pass (rendered as an inline checklist).
    from django.core.exceptions import ValidationError as DjangoValidationError

    with pytest.raises(DjangoValidationError) as exc:
        enforce_reset_password_policy("abc", user)
    joined = " ".join(exc.value.messages).lower()
    assert "10 characters" in joined
    assert "number or symbol" in joined


# ---------------------------------------------------------------------------
# Throttling
# ---------------------------------------------------------------------------


@override_settings(EMAIL_BACKEND=_LOCMEM)
@pytest.mark.django_db
def test_request_endpoint_is_throttled() -> None:
    client = APIClient()
    # password_reset scope is 5/min; the 6th call from the same client is throttled.
    statuses = [
        client.post(_REQUEST_URL, {"email": "reset@example.com"}, format="json").status_code
        for _ in range(6)
    ]
    assert statuses[:5] == [200, 200, 200, 200, 200]
    assert statuses[5] == 429


def _request_from(ip: str, email: str) -> Any:
    return APIClient(REMOTE_ADDR=ip).post(_REQUEST_URL, {"email": email}, format="json")


@override_settings(EMAIL_BACKEND=_LOCMEM, FRONTEND_BASE_URL="https://ppm.example.com")
@pytest.mark.django_db
def test_one_account_is_not_mailed_without_limit_from_many_addresses(
    user, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Rotating the client address resets the per-IP scope, not the recipient's cap."""
    User.objects.create_user(username="other", email="other@example.com", password=_OLD_PASSWORD)
    mail.outbox.clear()
    responses = [_request_from(f"10.0.0.{n}", "reset@example.com") for n in range(1, 9)]

    assert [m.to for m in mail.outbox] == [["reset@example.com"]] * 3
    # Held-back requests are indistinguishable from served ones and from unknown addresses.
    unknown = _request_from("10.0.1.1", "nobody@example.com")
    assert {r.status_code for r in responses} == {200}
    assert {r.content for r in responses} == {unknown.content}

    # The cap is the recipient's own: another account still gets its link.
    _request_from("10.0.1.2", "other@example.com")
    assert mail.outbox[-1].to == ["other@example.com"]

    # It lifts once the links already sent have expired.
    now = time.time()
    monkeypatch.setattr(
        PasswordResetAccountRateThrottle,
        "timer",
        staticmethod(lambda: now + settings.PASSWORD_RESET_TIMEOUT + 1),
    )
    _request_from("10.0.1.3", "reset@example.com")
    assert len(mail.outbox) == 5


@override_settings(EMAIL_BACKEND=_LOCMEM, FRONTEND_BASE_URL="https://ppm.example.com")
@pytest.mark.django_db
def test_mail_cap_honors_the_rate_limit_kill_switch(user, monkeypatch: pytest.MonkeyPatch) -> None:
    """``apply_rate_limit_disable`` nulls every rate; the cap must read that as off."""
    monkeypatch.setitem(
        PasswordResetAccountRateThrottle.THROTTLE_RATES, "password_reset_account", None
    )
    mail.outbox.clear()
    for n in range(1, 6):
        _request_from(f"10.0.2.{n}", "reset@example.com")
    assert len(mail.outbox) == 5


@override_settings(EMAIL_BACKEND=_LOCMEM, FRONTEND_BASE_URL="https://ppm.example.com")
@pytest.mark.django_db
def test_an_undelivered_email_does_not_use_up_the_cap(user) -> None:
    """After a mail outage the account can still be sent a link."""
    with patch("trueppm_api.core.password_reset.send_password_reset_email", return_value=False):
        for n in range(1, 6):
            _request_from(f"10.0.3.{n}", "reset@example.com")
    mail.outbox.clear()
    _request_from("10.0.3.9", "reset@example.com")
    assert len(mail.outbox) == 1
