"""Tests for the writable workspace SMTP configuration (#712, ADR-0213).

Covers the security-critical contracts from the pre-build review: password
encrypted at rest + never echoed, superuser-only writes (C1), validate-before-
persist (§3), the empty-password rotate-vs-keep semantics (M2), SSRF rejection
of an internal SMTP host / bounce URL (H1/M3), header-injection guards (M3), the
dynamic backend resolver (cloud fallback vs. model SMTP), and the send-test /
health actions.
"""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from django.core import mail
from django.test import override_settings
from django.urls import resolve
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications import email_backend, email_health
from trueppm_api.apps.notifications.email_backend import (
    resolve_email_connection,
    resolve_from_email,
    resolve_reply_to,
)
from trueppm_api.apps.notifications.models import (
    EmailTransportMode,
    WorkspaceEmailSettings,
)
from trueppm_api.apps.projects.models import Calendar, Project
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole
from trueppm_api.core.deprecation import CONTRACT_05_DEPRECATED_AT, CONTRACT_05_SUNSET

User = get_user_model()

URL = "/api/v1/workspace/email-settings/"
TEST_URL = "/api/v1/workspace/email-settings/send-test/"
HEALTH_URL = "/api/v1/health/email/deliverability/"
LEGACY_HEALTH_URL = "/api/v1/workspace/email-settings/health/"


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def operator(db: object) -> object:
    """A Django superuser — the install operator who may write mail config."""
    return User.objects.create_superuser(username="root", email="root@corp.test", password="pw")


@pytest.fixture
def project_admin(db: object) -> object:
    """A non-superuser who is ADMIN on one project but holds no workspace role.

    Resolves to the implicit workspace MEMBER (``_workspace_membership_role``), so
    they must NOT read the installation mail config under the strict gate (#2016).
    """
    user = User.objects.create_user(username="pm", email="pm@corp.test", password="pw")
    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(name="Alpha", start_date=date(2026, 1, 1), calendar=calendar)
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    return user


@pytest.fixture
def workspace_admin(db: object) -> object:
    """A non-superuser with an explicit workspace ADMIN membership (#2016).

    The genuine reader: workspace-scoped ADMIN, distinct from a mere project
    admin, mirroring the SSO config read gate.
    """
    user = User.objects.create_user(username="wsadmin", email="wsadmin@corp.test", password="pw")
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(), user=user, role=WorkspaceRole.ADMIN
    )
    return user


@pytest.fixture
def workspace_admin_client(workspace_admin: object) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=workspace_admin)
    return client


@pytest.fixture
def operator_client(operator: object) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=operator)
    return client


@pytest.fixture
def admin_client(project_admin: object) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=project_admin)
    return client


@pytest.fixture
def _no_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    """Neutralize the validate-before-persist SMTP probe (no live server in CI)."""
    monkeypatch.setattr(email_backend, "probe_transport", lambda **kwargs: None)


# ---------------------------------------------------------------------------
# Model: encryption round-trip
# ---------------------------------------------------------------------------


def test_set_get_password_round_trip(db: object) -> None:
    obj = WorkspaceEmailSettings.load()
    obj.set_password("hunter2")
    obj.save()
    reloaded = WorkspaceEmailSettings.load()
    # Stored ciphertext is not the plaintext, and decrypt recovers it.
    assert bytes(reloaded.password_ciphertext) != b"hunter2"
    assert reloaded.get_password() == "hunter2"
    assert reloaded.password_is_set is True


def test_get_password_empty_returns_blank_not_error(db: object) -> None:
    # L1: an unconfigured/cloud row must never raise on decrypt.
    obj = WorkspaceEmailSettings.load()
    assert obj.get_password() == ""
    assert obj.password_is_set is False


def test_set_empty_password_clears(db: object) -> None:
    obj = WorkspaceEmailSettings.load()
    obj.set_password("x")
    obj.set_password("")
    assert obj.password_ciphertext == b""


# ---------------------------------------------------------------------------
# RBAC: writes require superuser (C1); reads require workspace ADMIN (#2016) —
# a single-project admin must not read installation mail-transport posture.
# ---------------------------------------------------------------------------


def test_get_forbidden_for_single_project_admin(admin_client: APIClient) -> None:
    # #2016: the read gate is IsWorkspaceAdminStrict, aligned with the SSO config
    # read. ADMIN on one project resolves to workspace MEMBER — not enough to see
    # SMTP host / from-domain / bounce-webhook / rate-limit disclosure.
    resp = admin_client.get(URL)
    assert resp.status_code == 403


def test_get_allowed_for_workspace_admin(workspace_admin_client: APIClient) -> None:
    resp = workspace_admin_client.get(URL)
    assert resp.status_code == 200
    assert resp.data["transport_mode"] == EmailTransportMode.CLOUD
    assert resp.data["can_edit"] is False  # workspace admin, but not the superuser operator


def test_get_allowed_for_operator(operator_client: APIClient) -> None:
    # The superuser install operator resolves to the implicit workspace OWNER and
    # can both read and (uniquely) write.
    resp = operator_client.get(URL)
    assert resp.status_code == 200
    assert resp.data["can_edit"] is True


def test_get_requires_auth(db: object) -> None:
    resp = APIClient().get(URL)
    assert resp.status_code in (401, 403)


@override_settings(FRONTEND_BASE_URL="https://app.example.com")
def test_public_url_surfaced_when_configured(workspace_admin_client: APIClient) -> None:
    # The install's public origin is shown read-only so an admin can confirm that
    # emailed invite/reset deep-links will resolve (#2015).
    resp = workspace_admin_client.get(URL)
    assert resp.data["frontend_base_url"] == "https://app.example.com"
    assert resp.data["frontend_base_url_configured"] is True


@override_settings(FRONTEND_BASE_URL="https://app.example.com/")
def test_public_url_trailing_slash_stripped(workspace_admin_client: APIClient) -> None:
    resp = workspace_admin_client.get(URL)
    assert resp.data["frontend_base_url"] == "https://app.example.com"


@override_settings(FRONTEND_BASE_URL="")
def test_public_url_flagged_unconfigured_when_unset(workspace_admin_client: APIClient) -> None:
    # Unset → the page shows a warning that emailed links are broken.
    resp = workspace_admin_client.get(URL)
    assert resp.data["frontend_base_url"] == ""
    assert resp.data["frontend_base_url_configured"] is False


def test_write_forbidden_for_single_project_admin(admin_client: APIClient, _no_probe: None) -> None:
    # The core C1 finding: a project admin must NOT be able to repoint workspace mail.
    resp = admin_client.patch(URL, {"from_name": "Evil"}, format="json")
    assert resp.status_code == 403
    assert WorkspaceEmailSettings.load().from_name == ""


def test_write_allowed_for_operator(operator_client: APIClient, _no_probe: None) -> None:
    resp = operator_client.patch(
        URL, {"from_name": "Ops", "from_email": "o@corp.test"}, format="json"
    )
    assert resp.status_code == 200
    assert resp.data["can_edit"] is True
    assert WorkspaceEmailSettings.load().from_name == "Ops"


# ---------------------------------------------------------------------------
# Password never echoed
# ---------------------------------------------------------------------------


def test_password_never_returned(operator_client: APIClient, _no_probe: None) -> None:
    resp = operator_client.patch(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "username": "u",
            "password": "s3cret",
        },
        format="json",
    )
    assert resp.status_code == 200
    assert "password" not in resp.data
    assert resp.data["password_is_set"] is True
    # And a fresh GET also never leaks it.
    body = operator_client.get(URL).data
    assert "password" not in body
    assert "s3cret" not in str(body)


# ---------------------------------------------------------------------------
# Validate-before-persist (§3) + empty-password no-op (M2)
# ---------------------------------------------------------------------------


def test_bad_transport_rejected_and_not_persisted(
    operator_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    def boom(**kwargs: object) -> None:
        raise email_backend.EmailTransportError("Could not connect to the mail server.")

    monkeypatch.setattr(email_backend, "probe_transport", boom)
    resp = operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "port": 587,
            "security": "tls",
            "username": "u",
            "password": "s3cret",
        },
        format="json",
    )
    assert resp.status_code == 400
    # The row must remain unconfigured — the workspace is not locked out.
    assert WorkspaceEmailSettings.load().transport_mode == EmailTransportMode.CLOUD
    # A real connect failure (not an egress block) keeps the generic message —
    # only EmailHostNotAllowedError gets the specific one (#4189).
    assert "Check the host, port, security, and credentials." in resp.data["non_field_errors"][0]


def test_empty_password_on_update_keeps_secret(operator_client: APIClient, _no_probe: None) -> None:
    operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "port": 587,
            "security": "tls",
            "username": "u",
            "password": "keepme",
        },
        format="json",
    )
    # Edit another field, submit blank password → secret retained.
    resp = operator_client.patch(URL, {"from_name": "Later"}, format="json")
    assert resp.status_code == 200
    assert WorkspaceEmailSettings.load().get_password() == "keepme"


def test_transport_change_requires_password_reentry(
    operator_client: APIClient, _no_probe: None
) -> None:
    operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "username": "u",
            "password": "smtp-pw",
        },
        format="json",
    )
    # M2: switching to SendGrid without a new key must be rejected, not silently
    # reuse the SMTP password as the API key.
    resp = operator_client.patch(URL, {"transport_mode": "sendgrid"}, format="json")
    assert resp.status_code == 400
    assert "password" in resp.data


# ---------------------------------------------------------------------------
# Username is required wherever a password is (#2552)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("mode", "payload"),
    [
        ("smtp", {"host": "mail.corp.test", "port": 587, "security": "tls"}),
        ("ses", {"host": "email-smtp.us-east-1.amazonaws.com"}),
    ],
)
def test_blank_username_rejected_and_probe_never_runs(
    operator_client: APIClient,
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
    payload: dict[str, object],
) -> None:
    """A blank username must 400 *before* the transport probe (#2552).

    Django's SMTP backend calls login() only when username and password are both
    truthy, so a blank username would make probe_transport open an unauthenticated
    connection that succeeds — persisting a config whose every real send then
    fails 530. Assert the probe is not reached at all, not merely that the save
    failed: a probe that ran and passed is the exact false green this closes.
    """
    calls: list[dict[str, object]] = []
    monkeypatch.setattr(email_backend, "probe_transport", lambda **kw: calls.append(kw))

    resp = operator_client.put(
        URL,
        {"transport_mode": mode, "username": "", "password": "pw", **payload},
        format="json",
    )

    assert resp.status_code == 400
    assert "username" in resp.data
    assert calls == []
    assert WorkspaceEmailSettings.load().transport_mode == EmailTransportMode.CLOUD


def test_whitespace_only_username_rejected(operator_client: APIClient, _no_probe: None) -> None:
    """ "   " is a blank username — the serializer strips before checking."""
    resp = operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "port": 587,
            "security": "tls",
            "username": "   ",
            "password": "pw",
        },
        format="json",
    )
    assert resp.status_code == 400
    assert "username" in resp.data


def test_sendgrid_accepts_blank_username(operator_client: APIClient, _no_probe: None) -> None:
    """SendGrid's username is server-fixed to "apikey" — the UI hides the field."""
    resp = operator_client.put(
        URL,
        {"transport_mode": "sendgrid", "username": "", "password": "SG.key"},
        format="json",
    )
    assert resp.status_code == 200
    assert WorkspaceEmailSettings.load().transport_mode == EmailTransportMode.SENDGRID


def test_cloud_accepts_blank_username(operator_client: APIClient, _no_probe: None) -> None:
    """The built-in relay stores no credentials, so there is nothing to require."""
    resp = operator_client.put(URL, {"transport_mode": "cloud", "username": ""}, format="json")
    assert resp.status_code == 200


def test_username_preserved_on_unrelated_patch(operator_client: APIClient, _no_probe: None) -> None:
    """The requirement reads through to the stored value, not just the payload.

    A PATCH that omits `username` entirely must not trip the new gate — the
    effective value comes from the instance.
    """
    operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "port": 587,
            "security": "tls",
            "username": "postmaster@corp.test",
            "password": "pw",
        },
        format="json",
    )
    resp = operator_client.patch(URL, {"from_name": "Ops"}, format="json")
    assert resp.status_code == 200
    assert WorkspaceEmailSettings.load().username == "postmaster@corp.test"


# ---------------------------------------------------------------------------
# Custom SMTP with no authentication (#4190)
# ---------------------------------------------------------------------------


def test_smtp_no_auth_saves_with_blank_username_and_password(
    operator_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An internal relay with no SMTP AUTH (Postfix `mynetworks`) can be saved.

    Before #4190 this was rejected — either "re-enter the password" (mode
    change) or "a username is required" — leaving the docs' own "trusted
    internal relay" use case for Security: None configurable only via the
    EMAIL_* env fallback, never in-app. Asserts the probe reaches
    `probe_transport` with blank credentials, not merely that the save 200s.
    """
    calls: list[dict[str, object]] = []
    monkeypatch.setattr(email_backend, "probe_transport", lambda **kw: calls.append(kw))

    resp = operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "port": 25,
            "security": "none",
            "username": "",
            "password": "",
        },
        format="json",
    )
    assert resp.status_code == 200
    assert calls == [
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "port": 25,
            "security": "none",
            "username": "",
            "password": "",
        }
    ]
    obj = WorkspaceEmailSettings.load()
    assert obj.transport_mode == EmailTransportMode.SMTP
    assert obj.username == ""
    assert obj.password_is_set is False


def test_smtp_no_auth_clears_a_previously_stored_password(
    operator_client: APIClient, _no_probe: None
) -> None:
    """Switching an already-credentialed SMTP transport to no-auth clears the secret.

    Blanking the username while leaving password untouched (the natural thing
    to do — a no-auth relay needs no password) must not leave the old
    credential sitting in storage: `resolve_email_connection` would never send
    it (username stays blank so Django's backend skips login()), but a stale
    secret at rest is exactly the "silently keep sending an old password"
    failure the issue calls out, and it would resurface unexpectedly if a
    username were ever added back without also re-entering a password.
    """
    operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "port": 587,
            "security": "tls",
            "username": "postmaster@corp.test",
            "password": "s3cret",
        },
        format="json",
    )
    assert WorkspaceEmailSettings.load().get_password() == "s3cret"

    resp = operator_client.patch(URL, {"username": ""}, format="json")
    assert resp.status_code == 200
    obj = WorkspaceEmailSettings.load()
    assert obj.username == ""
    assert obj.get_password() == ""
    assert obj.password_is_set is False


def test_mode_change_into_smtp_no_auth_does_not_require_password_reentry(
    operator_client: APIClient, _no_probe: None
) -> None:
    """Switching transports into a no-auth SMTP config skips the M2 re-entry gate.

    `needs_fresh_password` normally fires on any mode change with no incoming
    password (M2 — don't reuse a SendGrid key as an SES password). That gate
    doesn't apply here: there is no password to reuse, because a no-auth
    config never carries one forward.
    """
    operator_client.put(
        URL,
        {"transport_mode": "sendgrid", "username": "", "password": "SG.key"},
        format="json",
    )
    resp = operator_client.patch(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "username": "",
            "password": "",
        },
        format="json",
    )
    assert resp.status_code == 200
    obj = WorkspaceEmailSettings.load()
    assert obj.transport_mode == EmailTransportMode.SMTP
    assert obj.password_is_set is False


def test_ses_still_requires_a_credential_with_no_auth_carve_out(
    operator_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SES has no unauthenticated mode — the #4190 carve-out is SMTP-only.

    Configures a working SES transport first (no mode change in play), then
    tries the same blank-username/blank-password pair that a Custom SMTP relay
    may use — it must still 400 on the username, and the probe must not run.
    """
    monkeypatch.setattr(email_backend, "probe_transport", lambda **kw: None)
    operator_client.put(
        URL,
        {
            "transport_mode": "ses",
            "host": "email-smtp.us-east-1.amazonaws.com",
            "username": "AKIA123",
            "password": "sespw",
        },
        format="json",
    )

    calls: list[dict[str, object]] = []
    monkeypatch.setattr(email_backend, "probe_transport", lambda **kw: calls.append(kw))
    resp = operator_client.patch(URL, {"username": "", "password": ""}, format="json")
    assert resp.status_code == 400
    assert "username" in resp.data
    assert calls == []


def test_sendgrid_still_requires_a_credential_with_no_auth_carve_out(
    operator_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SendGrid has no unauthenticated mode either — only its username is fixed."""
    calls: list[dict[str, object]] = []
    monkeypatch.setattr(email_backend, "probe_transport", lambda **kw: calls.append(kw))

    resp = operator_client.put(
        URL, {"transport_mode": "sendgrid", "username": "", "password": ""}, format="json"
    )
    assert resp.status_code == 400
    assert "password" in resp.data
    assert calls == []


def test_smtp_password_with_no_username_is_still_rejected(
    operator_client: APIClient, _no_probe: None
) -> None:
    """A password with no username is a dead credential, not "no auth" — reject it.

    Distinguishes the two blank-username cases: BOTH username and password
    blank is the new no-auth path; a password with a still-blank username is
    the original #2552 bug class (a credential the backend will never present)
    and must keep failing.
    """
    resp = operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.corp.test",
            "username": "",
            "password": "pw",
        },
        format="json",
    )
    assert resp.status_code == 400
    assert "username" in resp.data
    assert "no authentication" in resp.data["username"][0].lower()


def test_resolver_smtp_no_auth_builds_connection_without_credentials(db: object) -> None:
    """`resolve_email_connection` builds a connection Django's backend won't auth with."""
    obj = WorkspaceEmailSettings.load()
    obj.transport_mode = EmailTransportMode.SMTP
    obj.host = "mail.corp.test"
    obj.port = 25
    obj.security = "none"
    obj.username = ""
    obj.save()
    conn = resolve_email_connection(obj)
    assert conn.username == ""
    assert conn.password == ""


# ---------------------------------------------------------------------------
# SSRF + header-injection guards (H1/M3)
# ---------------------------------------------------------------------------


def test_internal_smtp_host_rejected(operator_client: APIClient) -> None:
    # localhost resolves to 127.0.0.1 → the SSRF guard must reject it. No probe
    # patch: the rejection happens in build_smtp_connection's host check.
    resp = operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "localhost",
            "port": 587,
            "security": "tls",
            "username": "u",
            "password": "s3cret",
        },
        format="json",
    )
    assert resp.status_code == 400
    assert WorkspaceEmailSettings.load().transport_mode == EmailTransportMode.CLOUD
    # The SSRF guard must not echo the DNS-resolved internal address back to the
    # client (#2082 — CodeQL py/stack-trace-exposure). localhost → 127.0.0.1.
    assert "127.0.0.1" not in str(resp.data)
    # #4189: an egress-blocked host must get a specific, actionable message —
    # not the generic "check the host, port, security, and credentials" a real
    # connect failure gets, which sends an operator with a fine credential
    # looking in the wrong place. It must point at the escape hatch.
    message = resp.data["non_field_errors"][0]
    assert "TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SMTP" in message
    assert "check the host, port, security, and credentials" not in message.lower()


def test_egress_blocked_host_error_is_distinct_from_generic_connect_failure(
    operator_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Regression for #4189 at the serializer layer.

    ``_probe_or_raise`` used to catch every ``EmailTransportError`` alike and
    always raise the generic connect-failure message, discarding the curated,
    already-safe-to-surface ``EmailHostNotAllowedError`` text from
    ``_assert_host_public``. Exercised here via a monkeypatched ``probe_transport``
    so the assertion is about the serializer's exception handling, independent of
    ``test_internal_smtp_host_rejected``'s real DNS-resolution path above.
    """

    def blocked(**kwargs: object) -> None:
        raise email_backend.EmailHostNotAllowedError(
            "The mail server host is not permitted — it resolves to a non-public "
            "address. If this is a trusted internal relay on a private network, "
            "add its hostname to TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SMTP on the API, "
            "Celery worker, and Celery beat processes, restart or redeploy them "
            "(the setting is read at startup), then save these settings again."
        )

    monkeypatch.setattr(email_backend, "probe_transport", blocked)
    resp = operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "mail.internal.test",
            "port": 587,
            "security": "tls",
            "username": "u",
            "password": "s3cret",
        },
        format="json",
    )
    assert resp.status_code == 400
    message = resp.data["non_field_errors"][0]
    assert "TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SMTP" in message
    assert "check the host, port, security, and credentials" not in message.lower()
    assert WorkspaceEmailSettings.load().transport_mode == EmailTransportMode.CLOUD


def test_an_internal_bounce_webhook_can_no_longer_be_stored_at_all(
    operator_client: APIClient, _no_probe: None
) -> None:
    """The field left the serializer in #2860, so the SSRF target is unreachable.

    This used to assert a 400 from ``validate_bounce_webhook_url``. With the field
    removed the key is not a serializer field, so the metadata URL is dropped
    before validation rather than rejected by it — a strictly narrower surface.
    The assertion that matters is unchanged: the internal target never lands in
    the model and is never reflected to the client (#2082).
    """
    resp = operator_client.patch(
        URL, {"bounce_webhook_url": "http://169.254.169.254/latest/meta-data/"}, format="json"
    )
    assert resp.status_code == 200
    assert WorkspaceEmailSettings.load().bounce_webhook_url == ""
    assert "169.254.169.254" not in str(resp.data)


def test_smtp_egress_block_does_not_leak_resolved_ip(monkeypatch: pytest.MonkeyPatch) -> None:
    """`_assert_host_public` must not copy the resolved IP into EmailTransportError.

    Regression for #2082: the egress guard's message can embed the DNS-resolved
    internal address; surfacing it would turn the transport probe into an SSRF
    oracle. The raised EmailTransportError must carry a curated message only.
    """
    from trueppm_api.apps.integrations import http as egress_http

    def _blocked(host: str, port: int, **_kw: object) -> None:
        raise egress_http.EgressBlocked(f"host {host!r} resolves to non-public address 10.9.8.7")

    monkeypatch.setattr(egress_http, "assert_host_allowed", _blocked)

    with pytest.raises(email_backend.EmailHostNotAllowedError) as excinfo:
        email_backend._assert_host_public("mail.internal.test", 587)
    assert "10.9.8.7" not in str(excinfo.value)
    # #4189: the raised type must be the distinguishable subclass, not the bare
    # EmailTransportError a real connect failure raises — it is what lets
    # _probe_or_raise tell the two apart and give an actionable message.
    assert isinstance(excinfo.value, email_backend.EmailTransportError)


def test_the_bounce_webhook_field_is_no_longer_writable(
    operator_client: APIClient, _no_probe: None
) -> None:
    """The field was removed from the serializer in #2860 — there is no ingest for it.

    It persisted, validated through the SSRF egress guard, rendered back and was
    documented in four places, while nothing in ``apps/notifications/`` ever POSTed
    to it. Replaces the #2082 validator regression test, which covered a validator
    that no longer exists. The column is retained so no stored value is destroyed;
    #2872 builds the endpoint and re-exposes the field.
    """
    resp = operator_client.get(URL)
    assert resp.status_code == 200
    assert "bounce_webhook_url" not in resp.data

    # A write is ignored rather than accepted-and-dropped: the key is not a
    # serializer field at all, so it never reaches the model.
    resp = operator_client.patch(
        URL, {"bounce_webhook_url": "https://hook.example.com/x"}, format="json"
    )
    assert resp.status_code == 200
    assert WorkspaceEmailSettings.load().bounce_webhook_url == ""


def test_from_name_crlf_rejected(operator_client: APIClient, _no_probe: None) -> None:
    resp = operator_client.patch(URL, {"from_name": "Ops\r\nBcc: victim@corp.test"}, format="json")
    assert resp.status_code == 400
    assert "from_name" in resp.data


def test_dkim_selector_injection_rejected(operator_client: APIClient, _no_probe: None) -> None:
    resp = operator_client.patch(URL, {"dkim_selector": "bad selector!"}, format="json")
    assert resp.status_code == 400
    assert "dkim_selector" in resp.data


# ---------------------------------------------------------------------------
# Dynamic backend resolver
# ---------------------------------------------------------------------------


def test_resolver_cloud_uses_global_backend(db: object) -> None:
    obj = WorkspaceEmailSettings.load()  # default cloud
    conn = resolve_email_connection(obj)
    # In tests the global EMAIL_BACKEND is locmem; it is NOT the smtp backend.
    assert "smtp" not in type(conn).__module__


def test_resolver_smtp_builds_from_model(db: object) -> None:
    obj = WorkspaceEmailSettings.load()
    obj.transport_mode = EmailTransportMode.SMTP
    obj.host = "mail.corp.test"
    obj.port = 2525
    obj.security = "ssl"
    obj.username = "u"
    obj.set_password("s3cret")
    obj.save()
    conn = resolve_email_connection(obj)
    assert conn.host == "mail.corp.test"
    assert conn.port == 2525
    assert conn.username == "u"
    assert conn.password == "s3cret"
    assert conn.use_ssl is True
    assert conn.use_tls is False


def test_resolver_sendgrid_forces_fixed_host(db: object) -> None:
    obj = WorkspaceEmailSettings.load()
    obj.transport_mode = EmailTransportMode.SENDGRID
    obj.host = "ignored.example"
    obj.set_password("SG.key")
    obj.save()
    conn = resolve_email_connection(obj)
    assert conn.host == email_backend.SENDGRID_HOST
    assert conn.username == email_backend.SENDGRID_USERNAME
    assert conn.password == "SG.key"


def test_resolver_fails_closed_on_decrypt_failure(db: object) -> None:
    """An undecryptable credential must NOT silently reroute mail (#2886 item 2).

    This used to log a warning and return the process-global backend, so mail
    configured for the operator's relay went out over a different transport (or into
    a console backend and nowhere at all) while the settings page still reported
    ``configured_via: "database"`` and ``password_is_set: true``. Fail closed instead,
    matching ``apps.integrations.encryption``, which has always raised rather than
    handing back a usable-looking empty secret.
    """
    obj = WorkspaceEmailSettings.load()
    obj.transport_mode = EmailTransportMode.SMTP
    obj.host = "mail.corp.test"
    obj.password_ciphertext = b"not-a-valid-fernet-token"
    obj.save()
    with pytest.raises(email_backend.EmailTransportError):
        resolve_email_connection(obj)


def test_transport_status_names_the_undecryptable_credential(db: object) -> None:
    """The fail-closed fault is a *read-derived* signal, not an inferred one.

    This is what makes the health card and the ``trueppm_email_transport_unavailable``
    gauge able to report the cause at the instant the credential breaks, without any
    row having to fail first.
    """
    obj = WorkspaceEmailSettings.load()
    assert email_backend.transport_status(obj) == email_backend.TRANSPORT_GLOBAL

    obj.transport_mode = EmailTransportMode.SMTP
    obj.host = "mail.corp.test"
    obj.set_password("s3cret")
    obj.save()
    assert email_backend.transport_status(obj) == email_backend.TRANSPORT_OK

    obj.password_ciphertext = b"not-a-valid-fernet-token"
    obj.save()
    assert email_backend.transport_status(obj) == email_backend.TRANSPORT_UNDECRYPTABLE


def test_from_identity_resolution(db: object) -> None:
    obj = WorkspaceEmailSettings.load()
    assert "@" in resolve_from_email(obj)  # falls back to DEFAULT_FROM_EMAIL
    assert resolve_reply_to(obj) == []
    obj.from_name = "TruePPM"
    obj.from_email = "hi@corp.test"
    obj.reply_to = "help@corp.test"
    obj.save()
    assert resolve_from_email(obj) == "TruePPM <hi@corp.test>"
    assert resolve_reply_to(obj) == ["help@corp.test"]


# ---------------------------------------------------------------------------
# Send-test action (M5)
# ---------------------------------------------------------------------------


def test_send_test_delivers_to_operator_only(operator_client: APIClient, operator: object) -> None:
    mail.outbox.clear()
    resp = operator_client.post(TEST_URL, {}, format="json")
    assert resp.status_code == 200
    assert resp.data["sent"] is True
    assert len(mail.outbox) == 1
    # Recipient is server-derived (the operator's own address) — never body input.
    assert mail.outbox[0].to == [operator.email]


def test_send_test_ignores_body_recipient(operator_client: APIClient, operator: object) -> None:
    mail.outbox.clear()
    resp = operator_client.post(TEST_URL, {"to": "attacker@evil.test"}, format="json")
    assert resp.status_code == 200
    assert mail.outbox[0].to == [operator.email]


def test_send_test_forbidden_for_project_admin(admin_client: APIClient) -> None:
    resp = admin_client.post(TEST_URL, {}, format="json")
    assert resp.status_code == 403


def test_send_test_requires_email_on_file(db: object) -> None:
    user = User.objects.create_superuser(username="noemail", email="", password="pw")
    client = APIClient()
    client.force_authenticate(user=user)
    resp = client.post(TEST_URL, {}, format="json")
    assert resp.status_code == 400
    assert resp.data["sent"] is False


def test_send_test_blocked_by_egress_guard_gets_specific_error(
    operator_client: APIClient, _no_probe: None
) -> None:
    """Regression for #4189 on the send-test path.

    ``WorkspaceEmailTestView.post`` had no coverage of its failure branch at
    all. It resolves a live connection at send time
    (``resolve_email_connection`` -> ``build_smtp_connection`` ->
    ``_assert_host_public``), which the (neutralized) validate-before-persist
    probe never reaches — so a host that was persisted before this stricter
    egress posture, or the mocked-probe path used to configure it here, can
    still be blocked at send time. Before the fix this fell into the view's
    generic ``except Exception`` and returned "Could not send the test email.
    Check the transport configuration.", the same wrong-direction message the
    save path used to give.
    """
    operator_client.put(
        URL,
        {
            "transport_mode": "smtp",
            "host": "localhost",  # resolves to 127.0.0.1 -> loopback -> blocked
            "port": 587,
            "security": "tls",
            "username": "u",
            "password": "s3cret",
        },
        format="json",
    )
    resp = operator_client.post(TEST_URL, {}, format="json")
    assert resp.status_code == 502
    assert resp.data["sent"] is False
    message = resp.data["error"]
    assert "TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SMTP" in message
    assert "check the transport configuration" not in message.lower()
    # Must not echo the DNS-resolved internal address (#2082).
    assert "127.0.0.1" not in str(resp.data)


# ---------------------------------------------------------------------------
# Deliverability health
# ---------------------------------------------------------------------------


def test_health_unavailable_without_from_domain(db: object) -> None:
    result = email_health.check_deliverability("", "")
    assert result["available"] is False


# ---------------------------------------------------------------------------
# Delivery limits are validated, not silently clamped (#2887 item 2)
# ---------------------------------------------------------------------------


def test_max_recipients_above_the_ceiling_is_rejected_not_discarded(
    operator_client: APIClient, _no_probe: None
) -> None:
    """An operator who sets 500 to clear a backlog used to get 50 and no feedback.

    The value persisted, echoed back in the GET, and was then dropped by the drain's
    unconditional ``min(EMAIL_BATCH_SIZE, ...)``. A control that reports a value it
    does not apply is the dead-control failure mode in another costume — so say so
    with a 400 instead.
    """
    resp = operator_client.patch(URL, {"max_recipients": 500}, format="json")
    assert resp.status_code == 400
    assert "max_recipients" in resp.data
    assert WorkspaceEmailSettings.load().max_recipients == 50


def test_max_recipients_accepts_the_ceiling_and_the_no_cap_sentinel(
    operator_client: APIClient, _no_probe: None
) -> None:
    """``0`` is "no explicit cap" — the input's ``min=1`` implies otherwise, and
    clearing the field posts ``0``, so it must stay accepted."""
    assert operator_client.patch(URL, {"max_recipients": 50}, format="json").status_code == 200
    resp = operator_client.patch(URL, {"max_recipients": 0}, format="json")
    assert resp.status_code == 200
    assert WorkspaceEmailSettings.load().max_recipients == 0


def test_health_endpoint_superuser_gated(
    operator_client: APIClient, admin_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        email_health,
        "check_deliverability",
        lambda from_email, selector="": {
            "available": True,
            "domain": "corp.test",
            "spf": "pass",
            "dkim": "warn",
            "dmarc": "fail",
        },
    )
    assert admin_client.get(HEALTH_URL).status_code == 403
    assert admin_client.get(LEGACY_HEALTH_URL).status_code == 403
    resp = operator_client.get(HEALTH_URL)
    assert resp.status_code == 200
    assert resp.data["spf"] == "pass"
    assert "Deprecation" not in resp

    # The 0.4 path keeps answering with the same body, flagged deprecated (#4485).
    legacy = operator_client.get(LEGACY_HEALTH_URL)
    assert legacy.status_code == 200
    assert legacy.json() == resp.json()
    assert legacy["Deprecation"] == CONTRACT_05_DEPRECATED_AT
    assert legacy["Sunset"] == CONTRACT_05_SUNSET
    assert legacy["Link"] == f'<{HEALTH_URL}>; rel="successor-version"'


def test_legacy_email_health_alias_cannot_drift_from_the_canonical_gate() -> None:
    """Same permissions and the same throttle scope, so the alias shares the bucket."""
    canonical = resolve(HEALTH_URL).func.view_class
    legacy = resolve(LEGACY_HEALTH_URL).func.view_class
    assert legacy.permission_classes == canonical.permission_classes
    assert legacy.throttle_classes == canonical.throttle_classes
    assert legacy.throttle_scope == canonical.throttle_scope
