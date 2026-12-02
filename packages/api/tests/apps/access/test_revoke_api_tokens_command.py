"""``manage.py revoke_api_tokens`` — the operator's breach-recovery lever (#2878).

Why the command exists at all: ``administration/security.md`` told operators that
rotating ``JWT_SIGNING_KEY`` after a suspected token leak signs everyone out. It does,
for sessions and JWTs — and an API token is resolved by a SHA-256 hash lookup with no
signature anywhere in the path, so it is completely untouched. An operator could follow
the documented runbook exactly and leave every leaked token live. ``test_key_rotation_
does_not_touch_a_token`` below is the assertion that made that concrete; the rest cover
the lever that closes it.
"""

from __future__ import annotations

import secrets
from datetime import date
from io import StringIO
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import override_settings

from trueppm_api.apps.integrations.models import BoardAutomation
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    ApiToken,
    ApiTokenAuditAction,
    ApiTokenAuditEntry,
    Calendar,
    Project,
    ShareLink,
)
from trueppm_api.apps.webhooks.models import Webhook

User = get_user_model()


@pytest.fixture
def alice(db: object) -> Any:
    return User.objects.create_user(username="alice", email="alice@example.com", password="pw")


@pytest.fixture
def bob(db: object) -> Any:
    return User.objects.create_user(username="bob", email="bob@example.com", password="pw")


@pytest.fixture
def project(db: object) -> Project:
    calendar = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="P", start_date=date(2026, 4, 1), calendar=calendar)


def _mint(**kwargs: Any) -> ApiToken:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    return ApiToken.objects.create(
        name=kwargs.pop("name", "t"),
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        **kwargs,
    )


def _run(*args: str) -> str:
    out = StringIO()
    call_command("revoke_api_tokens", *args, stdout=out)
    return out.getvalue()


@pytest.mark.django_db
def test_dry_run_is_the_default(alice: Any) -> None:
    """Revocation is one-way, so the command must not act on a mistyped scope."""
    token = _mint(owner=alice, created_by=alice)
    output = _run("--user", "alice")

    assert "Dry run" in output
    token.refresh_from_db()
    assert token.revoked_at is None


@pytest.mark.django_db
def test_user_scope_revokes_only_that_account(alice: Any, bob: Any) -> None:
    mine = _mint(owner=alice, created_by=alice)
    theirs = _mint(owner=bob, created_by=bob)

    _run("--user", "alice", "--commit", "--yes")

    mine.refresh_from_db()
    theirs.refresh_from_db()
    assert mine.revoked_at is not None
    assert theirs.revoked_at is None


@pytest.mark.django_db
def test_user_scope_accepts_an_email(alice: Any) -> None:
    """An operator mid-incident has whichever handle the alert gave them."""
    token = _mint(owner=alice, created_by=alice)
    _run("--user", "alice@example.com", "--commit", "--yes")
    token.refresh_from_db()
    assert token.revoked_at is not None


@pytest.mark.django_db
def test_unknown_user_is_an_error_not_a_silent_no_op(alice: Any) -> None:
    """A typo must not report "nothing to revoke" and leave the operator reassured."""
    with pytest.raises(CommandError, match="No account matches"):
        _run("--user", "alicce", "--commit", "--yes")


@pytest.mark.django_db
def test_an_ambiguous_identifier_fails_closed(alice: Any) -> None:
    """Django's stock ``User`` puts no uniqueness constraint on ``email`` at all.

    So one address can match several accounts, and ``.first()`` on an unordered
    queryset would silently contain the lowest pk — mid-incident, while reporting
    success, leaving the actually-leaked token live and breaking an uninvolved
    account's automations. ``apps/sso/services.py`` and ``core/password_reset.py``
    already treat this lookup as hazardous; the breach-recovery lever must not be the
    one that guesses.
    """
    twin = User.objects.create_user(username="alice-two", email="alice@example.com", password="pw")
    mine = _mint(owner=alice, created_by=alice)
    theirs = _mint(owner=twin, created_by=twin)

    with pytest.raises(CommandError, match="matches more than one account"):
        _run("--user", "alice@example.com", "--commit", "--yes")

    for token in (mine, theirs):
        token.refresh_from_db()
    assert mine.revoked_at is None
    assert theirs.revoked_at is None


@pytest.mark.django_db
def test_case_differing_usernames_are_also_ambiguous(alice: Any) -> None:
    """``username`` uniqueness is case-*sensitive*, so ``__iexact`` can match two rows."""
    User.objects.create_user(username="Alice", email="other@example.com", password="pw")
    with pytest.raises(CommandError, match="matches more than one account"):
        _run("--user", "alice", "--commit", "--yes")


@pytest.mark.django_db
def test_all_personal_leaves_integration_tokens_alone(
    alice: Any, bob: Any, project: Project
) -> None:
    """The "our secret store leaked" case must not break every team's CI."""
    a = _mint(owner=alice, created_by=alice)
    b = _mint(owner=bob, created_by=bob)
    team = _mint(project=project, created_by=alice)

    _run("--all-personal", "--commit", "--yes")

    for token in (a, b, team):
        token.refresh_from_db()
    assert a.revoked_at is not None
    assert b.revoked_at is not None
    assert team.revoked_at is None


@pytest.mark.django_db
def test_all_includes_integration_tokens(alice: Any, project: Project) -> None:
    """The full-compromise lever. Documented as breaking inbound sync until re-minted."""
    personal = _mint(owner=alice, created_by=alice)
    team = _mint(project=project, created_by=alice)

    _run("--all", "--commit", "--yes")

    for token in (personal, team):
        token.refresh_from_db()
    assert personal.revoked_at is not None
    assert team.revoked_at is not None


@pytest.mark.django_db
def test_all_sweeps_share_links_and_git_automation_secrets_instance_wide(
    alice: Any, project: Project
) -> None:
    """#2939/#4461: the full-compromise lever must also reach the three non-token
    durable grants a leaked token or compromised session can mint — instance-wide,
    not scoped to one account, matching every other effect of ``--all``.
    """
    link = ShareLink.objects.create(
        project=project,
        token_prefix="tok-prefix1",
        token_hash=sha256_hex("a-share-link"),
        created_by=alice,
    )
    automation = BoardAutomation(project=project, enabled=True, configured_by=alice)
    automation.set_secret("s3cr3t-webhook-token")
    automation.save()
    webhook = Webhook.objects.create(
        project=project,
        url="https://example.com/hook",
        secret="w3bhook-secret-1234567890123456789",
        events=["task.created"],
        created_by=alice,
    )

    output = _run("--all", "--commit", "--yes")

    assert "Active share links matched: 1" in output
    assert "Configured git-automation secrets matched: 1" in output
    assert "Active outgoing webhooks matched: 1" in output
    assert (
        "Revoked 1 share link(s), cleared 1 git-automation secret(s), "
        "deactivated 1 outgoing webhook(s)." in output
    )
    link.refresh_from_db()
    automation.refresh_from_db()
    webhook.refresh_from_db()
    assert link.revoked_at is not None
    assert automation.has_secret is False
    assert webhook.is_active is False
    assert webhook.disabled_at is not None


@pytest.mark.django_db
def test_all_personal_without_a_matched_token_leaves_durable_grants_alone(
    alice: Any, project: Project
) -> None:
    """``--all-personal``'s scope is "every personal access token on the instance"
    (see the command's module docstring) — an account that owns durable grants
    but no live personal token sits outside that population. ``--user`` (below)
    is the lever for containing that account by name regardless of token
    ownership; this test is what keeps ``--all-personal`` from quietly growing
    into ``--all``'s unscoped, instance-wide sweep.
    """
    link = ShareLink.objects.create(
        project=project,
        token_prefix="tok-prefix2",
        token_hash=sha256_hex("another-link"),
        created_by=alice,
    )
    automation = BoardAutomation(project=project, enabled=True, configured_by=alice)
    automation.set_secret("s3cr3t-webhook-token")
    automation.save()
    webhook = Webhook.objects.create(
        project=project,
        url="https://example.com/hook2",
        secret="w3bhook-secret-9876543210987654321",
        events=["task.created"],
        created_by=alice,
    )

    _run("--all-personal", "--commit", "--yes")

    link.refresh_from_db()
    automation.refresh_from_db()
    webhook.refresh_from_db()
    assert link.revoked_at is None
    assert automation.has_secret is True
    assert webhook.is_active is True
    assert webhook.disabled_at is None


@pytest.mark.django_db
def test_all_personal_sweeps_durable_grants_for_matched_token_owners(
    alice: Any, bob: Any, project: Project
) -> None:
    """#4576: once an account's personal tokens are in ``--all-personal``'s matched
    scope, its other durable grants are contained too — only an account with no
    live personal token (the test above) is left alone.
    """
    _mint(owner=alice, created_by=alice)
    link = ShareLink.objects.create(
        project=project,
        token_prefix="tok-prefix4",
        token_hash=sha256_hex("alice-link"),
        created_by=alice,
    )
    # bob owns no personal token, so his grant must stay untouched even though
    # --all-personal matches and revokes other accounts' tokens in the same run.
    bob_link = ShareLink.objects.create(
        project=project,
        token_prefix="tok-prefix5",
        token_hash=sha256_hex("bob-link"),
        created_by=bob,
    )

    output = _run("--all-personal", "--commit", "--yes")

    link.refresh_from_db()
    bob_link.refresh_from_db()
    assert link.revoked_at is not None
    assert bob_link.revoked_at is None
    assert "Revoked 0 refresh token(s), 1 share link(s)" in output


@pytest.mark.django_db
def test_user_scope_sweeps_durable_grants_refresh_tokens_and_live_sockets(
    alice: Any, project: Project, django_capture_on_commit_callbacks: Any
) -> None:
    """#4576: ``--user`` is the lever ``administration/management-commands.md``
    documents for off-boarding / "this person's laptop was stolen" — so it must
    contain everything a leaked credential or hijacked session could still hold,
    not PATs alone. Mirrors the composition password reset
    (``core/password_reset.py``) and workspace off-boarding already use:
    ``revoke_all_refresh_tokens`` + ``revoke_personal_durable_grants`` +
    ``evict_all_live_project_sockets``. Alice owns no personal token at all here,
    proving the sweep is keyed on the named account, not on token ownership.
    """
    from unittest.mock import patch

    from rest_framework_simplejwt.token_blacklist.models import BlacklistedToken, OutstandingToken
    from rest_framework_simplejwt.tokens import RefreshToken

    from trueppm_api.apps.access.models import ProjectMembership, Role

    link = ShareLink.objects.create(
        project=project,
        token_prefix="tok-prefix6",
        token_hash=sha256_hex("alice-link-2"),
        created_by=alice,
    )
    automation = BoardAutomation(project=project, enabled=True, configured_by=alice)
    automation.set_secret("s3cr3t-webhook-token-2")
    automation.save()
    webhook = Webhook.objects.create(
        project=project,
        url="https://example.com/hook3",
        secret="w3bhook-secret-0123456789012345678",
        events=["task.created"],
        created_by=alice,
    )
    refresh = RefreshToken.for_user(alice)
    ProjectMembership.objects.create(project=project, user=alice, role=Role.MEMBER)

    with (
        patch("trueppm_api.apps.access.signals.evict_project_connection") as evict,
        django_capture_on_commit_callbacks(execute=True),
    ):
        output = _run("--user", "alice", "--commit", "--yes")

    link.refresh_from_db()
    automation.refresh_from_db()
    webhook.refresh_from_db()
    assert link.revoked_at is not None
    assert automation.has_secret is False
    assert webhook.is_active is False
    assert webhook.disabled_at is not None

    outstanding = OutstandingToken.objects.get(jti=refresh["jti"])
    assert BlacklistedToken.objects.filter(token=outstanding).exists()

    evicted = {call.args[0] for call in evict.call_args_list}
    assert evicted == {str(project.pk)}
    assert all(call.args[1] == str(alice.pk) for call in evict.call_args_list)

    assert (
        "Revoked 1 refresh token(s), 1 share link(s), cleared 1 git-automation "
        "secret(s), deactivated 1 outgoing webhook(s), and scheduled eviction of "
        "1 live project connection(s)." in output
    )


@pytest.mark.django_db
def test_user_scope_dry_run_reports_account_sweep_counts_without_acting(
    alice: Any, project: Project
) -> None:
    """Dry run must report what ``--commit`` would do for the whole account sweep
    (#4576), not just the token count — and must not touch anything.
    """
    from rest_framework_simplejwt.tokens import RefreshToken

    from trueppm_api.apps.access.models import ProjectMembership, Role

    link = ShareLink.objects.create(
        project=project,
        token_prefix="tok-prefix7",
        token_hash=sha256_hex("alice-link-3"),
        created_by=alice,
    )
    automation = BoardAutomation(project=project, enabled=True, configured_by=alice)
    automation.set_secret("s3cr3t-webhook-token-3")
    automation.save()
    webhook = Webhook.objects.create(
        project=project,
        url="https://example.com/hook4",
        secret="w3bhook-secret-1111111111111111111",
        events=["task.created"],
        created_by=alice,
    )
    RefreshToken.for_user(alice)
    ProjectMembership.objects.create(project=project, user=alice, role=Role.MEMBER)

    output = _run("--user", "alice")

    assert "Dry run" in output
    assert "Outstanding refresh tokens matched: 1" in output
    assert "Active share links matched: 1" in output
    assert "Configured git-automation secrets matched: 1" in output
    assert "Active outgoing webhooks matched: 1" in output
    assert "Live project socket connections matched: 1" in output

    link.refresh_from_db()
    automation.refresh_from_db()
    webhook.refresh_from_db()
    assert link.revoked_at is None
    assert automation.has_secret is True
    assert webhook.is_active is True


@pytest.mark.django_db
def test_every_revocation_is_audited_with_its_reason(alice: Any, project: Project) -> None:
    """An incident timeline must distinguish a sweep from a user's routine rotation."""
    _mint(owner=alice, created_by=alice, name="personal")
    _mint(project=project, created_by=alice, name="team")

    _run("--all", "--commit", "--yes")

    rows = list(ApiTokenAuditEntry.objects.all())
    assert len(rows) == 2
    assert {row.action for row in rows} == {ApiTokenAuditAction.REVOKED.value}
    assert {row.detail["reason"] for row in rows} == {"operator_bulk_revoke"}
    # actor is null: a shell has no Django user, and inventing one would be worse than
    # recording the absence.
    assert all(row.actor_id is None for row in rows)
    # The scope XOR on ApiTokenAuditEntry requires exactly one of owner/project/program;
    # a row that violated it would raise on insert, so reaching here proves both shapes.
    assert {bool(row.owner_id) for row in rows} == {True, False}


@pytest.mark.django_db
def test_already_revoked_tokens_are_not_swept_again(alice: Any) -> None:
    from django.utils import timezone

    _mint(owner=alice, created_by=alice, revoked_at=timezone.now())
    output = _run("--all-personal", "--commit", "--yes")
    assert "Nothing to revoke" in output
    assert ApiTokenAuditEntry.objects.count() == 0


@pytest.mark.django_db
@pytest.mark.parametrize("scope", [("--user", "alice"), ("--all-personal",), ("--all",)])
def test_token_revoked_between_dry_run_read_and_commit_keeps_its_date(
    alice: Any, scope: tuple[str, ...], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A concurrent revocation must not be re-dated or double-audited (#4580)."""
    from datetime import timedelta

    from django.utils import timezone

    from trueppm_api.apps.access.management.commands.revoke_api_tokens import Command

    raced = _mint(owner=alice, created_by=alice, name="raced")
    other = _mint(owner=alice, created_by=alice, name="other")
    lapsing = _mint(owner=alice, created_by=alice, name="lapsing")
    original = timezone.now() - timedelta(hours=3)

    def _concurrent_revoke(self: Any, options: Any, total: int) -> None:
        ApiToken.objects.filter(pk=raced.pk).update(revoked_at=original)
        # Expires after the initial read: the commit-time re-check must drop it.
        ApiToken.objects.filter(pk=lapsing.pk).update(
            expires_at=timezone.now() - timedelta(minutes=1)
        )
        ApiTokenAuditEntry.objects.create(
            owner=alice,
            token=raced,
            token_prefix=raced.token_prefix,
            action=ApiTokenAuditAction.REVOKED.value,
            detail={"reason": "self_service"},
        )

    monkeypatch.setattr(Command, "_confirm", _concurrent_revoke)
    output = _run(*scope, "--commit")

    raced.refresh_from_db()
    other.refresh_from_db()
    assert raced.revoked_at == original
    assert other.revoked_at is not None
    assert "Revoked 1 token(s)." in output
    assert ApiTokenAuditEntry.objects.filter(token=raced).count() == 1
    assert ApiTokenAuditEntry.objects.get(token=raced).detail["reason"] == "self_service"
    assert ApiTokenAuditEntry.objects.filter(token=other).count() == 1
    lapsing.refresh_from_db()
    assert lapsing.revoked_at is None
    assert not ApiTokenAuditEntry.objects.filter(token=lapsing).exists()


@pytest.mark.django_db
@pytest.mark.parametrize("scope", [("--all-personal",), ("--all",)])
def test_token_minted_during_the_confirmation_prompt_is_also_revoked(
    alice: Any, scope: tuple[str, ...], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The commit re-applies the scope, not the dry-run pks (#4580)."""
    from trueppm_api.apps.access.management.commands.revoke_api_tokens import Command

    _mint(owner=alice, created_by=alice, name="before")
    minted: list[ApiToken] = []

    def _mint_during_prompt(self: Any, options: Any, total: int) -> None:
        minted.append(_mint(owner=alice, created_by=alice, name="during-prompt"))

    monkeypatch.setattr(Command, "_confirm", _mint_during_prompt)
    output = _run(*scope, "--commit")

    minted[0].refresh_from_db()
    assert minted[0].revoked_at is not None
    assert ApiTokenAuditEntry.objects.filter(token=minted[0]).count() == 1
    assert "Revoked 2 token(s)." in output


@pytest.mark.django_db
def test_expired_only_account_is_still_swept_under_all_personal(
    alice: Any, project: Project
) -> None:
    """Expiry narrows which tokens are revoked, never which accounts are contained."""
    from datetime import timedelta

    from django.utils import timezone

    expired = _mint(
        owner=alice,
        created_by=alice,
        name="old",
        expires_at=timezone.now() - timedelta(days=1),
    )
    link = ShareLink.objects.create(
        project=project,
        token_prefix="tok-prefix9",
        token_hash=sha256_hex("expired-only-link"),
        created_by=alice,
    )

    dry = _run("--all-personal")
    assert "Active tokens matched: 0" in dry
    assert "Active share links matched: 1" in dry
    assert "Nothing to revoke" not in dry

    _run("--all-personal", "--commit", "--yes")
    link.refresh_from_db()
    expired.refresh_from_db()
    assert link.revoked_at is not None
    assert expired.revoked_at is None
    assert not ApiTokenAuditEntry.objects.filter(token=expired).exists()


@pytest.mark.django_db
@pytest.mark.parametrize("scope", [("--user", "alice"), ("--all-personal",), ("--all",)])
def test_expired_tokens_are_neither_reported_nor_audited_as_revoked(
    alice: Any, scope: tuple[str, ...]
) -> None:
    from datetime import timedelta

    from django.utils import timezone

    expired = _mint(
        owner=alice,
        created_by=alice,
        name="old",
        expires_at=timezone.now() - timedelta(days=1),
    )
    live = _mint(owner=alice, created_by=alice, name="live")

    dry = _run(*scope)
    assert "Active tokens matched: 1" in dry

    _run(*scope, "--commit", "--yes")
    expired.refresh_from_db()
    live.refresh_from_db()
    assert expired.revoked_at is None
    assert live.revoked_at is not None
    assert not ApiTokenAuditEntry.objects.filter(token=expired).exists()
    assert ApiTokenAuditEntry.objects.filter(token=live).count() == 1


@pytest.mark.django_db
def test_a_scope_must_be_chosen(alice: Any) -> None:
    """No default scope: "revoke everything" must never be what happens by accident."""
    with pytest.raises(CommandError):
        _run("--commit", "--yes")


@pytest.mark.django_db
@override_settings(JWT_SIGNING_KEY="a-fresh-key-of-more-than-thirty-two-characters")
def test_key_rotation_does_not_touch_a_token(alice: Any) -> None:
    """The premise of the whole command, asserted rather than argued.

    A token resolves through ``sha256_hex(raw) == token_hash`` — no signature, no key
    material anywhere in the lookup — so the documented "rotate to sign everyone out"
    procedure cannot reach it. The docs now say so and point here.
    """
    token = _mint(owner=alice, created_by=alice)
    token.refresh_from_db()
    assert token.revoked_at is None
    assert ApiToken.objects.filter(token_hash=token.token_hash, revoked_at__isnull=True).exists()


@pytest.mark.django_db
def test_user_scope_cuts_access_jwts_and_says_so(alice: Any, bob: Any) -> None:
    """``--user`` stamps the credential cutoff (#4499): the closing line must not
    tell the operator that JWTs need a separate key rotation for that account."""
    from rest_framework.test import APIClient
    from rest_framework_simplejwt.tokens import AccessToken

    _mint(owner=alice, created_by=alice)
    alice_jwt = str(AccessToken.for_user(alice))
    bob_jwt = str(AccessToken.for_user(bob))

    output = _run("--user", "alice", "--commit", "--yes")

    assert "signed out everywhere" in output
    assert "separate credential class" not in output

    def _me(raw: str) -> int:
        client = APIClient()
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
        return int(client.get("/api/v1/auth/me/").status_code)

    assert _me(alice_jwt) == 401
    assert _me(bob_jwt) == 200  # out of scope, untouched


@pytest.mark.django_db
def test_all_scope_still_points_at_key_rotation(alice: Any, project: Project) -> None:
    """``--all`` sweeps no account's sessions, so the rotation advice stays."""
    _mint(project=project, created_by=alice)
    output = _run("--all", "--commit", "--yes")
    assert "separate credential class" in output
    assert "signed out everywhere" not in output


@pytest.mark.django_db
def test_user_scope_cuts_a_lone_access_jwt_with_nothing_else_to_revoke(alice: Any) -> None:
    """The auditor's repro (#4499): an account with no PAT, no un-blacklisted refresh
    row and no membership — e.g. the victim logged out, blacklisting their refresh
    token but leaving a stolen access JWT live. The sweep must still stamp the
    cutoff rather than early-return "Nothing to revoke."."""
    from rest_framework.test import APIClient
    from rest_framework_simplejwt.token_blacklist.models import OutstandingToken
    from rest_framework_simplejwt.tokens import AccessToken

    assert not ApiToken.objects.filter(owner=alice).exists()
    assert not OutstandingToken.objects.filter(user=alice).exists()
    stolen = str(AccessToken.for_user(alice))

    dry = _run("--user", "alice")
    assert "Nothing to revoke" not in dry
    assert "Accounts with existing access tokens cut off: 1" in dry

    output = _run("--user", "alice", "--commit", "--yes")
    assert "Nothing to revoke" not in output

    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {stolen}")
    assert client.get("/api/v1/auth/me/").status_code == 401
    # ...and it can no longer mint a durable grant either.
    assert client.post("/api/v1/me/api-tokens/", {"name": "x"}, format="json").status_code == 401


@pytest.mark.django_db
def test_account_with_first_token_minted_during_the_prompt_is_swept_under_all_personal(
    alice: Any, bob: Any, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The commit re-resolves --all-personal's accounts, not only its tokens (#4753).

    Bob owns no personal token at the dry run, so the pre-prompt account list does
    not name him. He mints his first one while the prompt is open: the re-applied
    token scope revokes it, and his refresh token, share link and credential cutoff
    must go with it, as they would have had he minted it before the dry run.
    """
    from rest_framework_simplejwt.token_blacklist.models import BlacklistedToken, OutstandingToken
    from rest_framework_simplejwt.tokens import RefreshToken

    from trueppm_api.apps.access.management.commands.revoke_api_tokens import Command
    from trueppm_api.core.credential_cutoff import credentials_revoked_at

    _mint(owner=alice, created_by=alice, name="alice-token")
    refresh = RefreshToken.for_user(bob)
    link = ShareLink.objects.create(
        project=project,
        token_prefix="bob-prefix1",
        token_hash=sha256_hex("bob-first-token-link"),
        created_by=bob,
    )
    minted: list[ApiToken] = []

    def _bob_mints_during_prompt(self: Any, options: Any, total: int) -> None:
        minted.append(_mint(owner=bob, created_by=bob, name="bob-first"))

    monkeypatch.setattr(Command, "_confirm", _bob_mints_during_prompt)
    output = _run("--all-personal", "--commit")

    minted[0].refresh_from_db()
    link.refresh_from_db()
    bob.refresh_from_db()
    assert minted[0].revoked_at is not None
    assert link.revoked_at is not None
    outstanding = OutstandingToken.objects.get(jti=refresh["jti"])
    assert BlacklistedToken.objects.filter(token=outstanding).exists()
    assert credentials_revoked_at(bob) is not None
    assert "Accounts added since the dry run: 1 (bob)" in output
    assert "Cut off existing access tokens for 2 account(s)." in output


@pytest.mark.django_db
def test_invite_of_an_account_added_during_the_prompt_is_counted_in_the_report(
    alice: Any, bob: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The invite line reports what the commit swept, not the dry-run count (#4753).

    The dry run matches no invite. Bob mints his first token and has a pending
    invite while the prompt is open; the commit sweeps both, so the report must
    count the invite rather than print nothing.
    """
    from trueppm_api.apps.access.management.commands.revoke_api_tokens import Command
    from trueppm_api.apps.workspace import services
    from trueppm_api.apps.workspace.models import (
        InviteStatus,
        Workspace,
        WorkspaceInvite,
        WorkspaceRole,
    )

    _mint(owner=alice, created_by=alice, name="alice-token")

    def _bob_acts_during_prompt(self: Any, options: Any, total: int) -> None:
        _mint(owner=bob, created_by=bob, name="bob-first")
        services.create_invite(
            workspace=Workspace.load(),
            email="late@out.io",
            role=WorkspaceRole.MEMBER,
            invited_by=bob,
        )

    monkeypatch.setattr(Command, "_confirm", _bob_acts_during_prompt)
    output = _run("--all-personal", "--commit")

    assert WorkspaceInvite.objects.get(email="late@out.io").status == InviteStatus.REVOKED
    assert "Revoked 1 pending workspace invite(s)" in output


@pytest.mark.django_db
def test_dry_run_accounts_report_no_additions_when_nothing_changed(alice: Any) -> None:
    _mint(owner=alice, created_by=alice, name="alice-token")

    output = _run("--all-personal", "--commit", "--yes")

    assert "Accounts added since the dry run" not in output
    assert "Cut off existing access tokens for 1 account(s)." in output


@pytest.mark.django_db
def test_first_token_minted_after_the_commit_re_resolve_is_still_swept(
    alice: Any, bob: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A token that lands between the re-resolve and the row lock still sweeps its owner."""
    from trueppm_api.apps.access.management.commands.revoke_api_tokens import Command
    from trueppm_api.core.credential_cutoff import credentials_revoked_at

    _mint(owner=alice, created_by=alice, name="alice-token")
    real = Command._resolve_affected_users
    calls: list[int] = []

    def _mint_after_second_resolve(self: Any, options: Any, target: Any, doomed: Any) -> Any:
        result = real(self, options, target, doomed)
        calls.append(1)
        if len(calls) == 2:  # the commit-time re-resolve
            _mint(owner=bob, created_by=bob, name="bob-late")
        return result

    monkeypatch.setattr(Command, "_resolve_affected_users", _mint_after_second_resolve)
    output = _run("--all-personal", "--commit", "--yes")

    bob.refresh_from_db()
    assert credentials_revoked_at(bob) is not None
    assert "Accounts added since the dry run: 1 (bob)" in output
    assert "Revoked 2 token(s)." in output


@pytest.mark.django_db
def test_all_personal_stamps_a_prompt_window_account_before_locking_tokens(
    alice: Any, bob: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Bob's first token, minted during the prompt, takes the in-order path (#4753).

    The commit re-resolves the accounts before stamping, so bob's UserProfile lock
    is taken before the ApiToken ``select_for_update``, the order a concurrent mint
    or reset also takes. The straggler pass after the token lock would sweep him
    too, so the outcome alone cannot tell the two paths apart; the order can.

    Negative control: dropping the re-resolve leaves bob to the straggler pass and
    stamps him after the token lock.
    """
    from django.db import connection

    from trueppm_api.apps.access.management.commands.revoke_api_tokens import Command
    from trueppm_api.core import credential_cutoff

    _mint(owner=alice, created_by=alice, name="alice-token")
    table = ApiToken._meta.db_table
    events: list[Any] = []
    real_mark = credential_cutoff.mark_credentials_revoked

    def _mark(user: Any, **kwargs: Any) -> Any:
        events.append(("stamp", user.pk))
        return real_mark(user, **kwargs)

    def _record_token_lock(execute: Any, sql: str, params: Any, many: bool, context: Any) -> Any:
        if "FOR UPDATE" in sql and sql.split("WHERE")[0].endswith(f'FROM "{table}" '):
            events.append("apitoken_lock")
        return execute(sql, params, many, context)

    def _bob_mints_during_prompt(self: Any, options: Any, total: int) -> None:
        _mint(owner=bob, created_by=bob, name="bob-first")

    monkeypatch.setattr(Command, "_confirm", _bob_mints_during_prompt)
    monkeypatch.setattr(credential_cutoff, "mark_credentials_revoked", _mark)
    with connection.execute_wrapper(_record_token_lock):
        _run("--all-personal", "--commit")

    assert "apitoken_lock" in events, events
    assert ("stamp", bob.pk) in events, events
    assert events.index(("stamp", bob.pk)) < events.index("apitoken_lock"), events


def _deadlock() -> Exception:
    from django.db import OperationalError
    from psycopg.errors import DeadlockDetected

    try:
        raise OperationalError("deadlock detected") from DeadlockDetected("deadlock detected")
    except OperationalError as exc:
        return exc


@pytest.mark.django_db
def test_a_deadlocked_run_revokes_nothing_and_tells_the_operator_to_re_run(
    alice: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """PostgreSQL may pick the command as a deadlock victim; it must say so plainly."""
    from trueppm_api.apps.access import signals
    from trueppm_api.apps.access.management.commands.revoke_api_tokens import DEADLOCK_MESSAGE
    from trueppm_api.core.credential_cutoff import credentials_revoked_at

    token = _mint(owner=alice, created_by=alice, name="alice-token")

    def _deadlocked(user_id: Any) -> None:
        # The last step inside the commit's transaction: everything else was written.
        raise _deadlock()

    monkeypatch.setattr(signals, "evict_all_live_project_sockets", _deadlocked)
    with pytest.raises(CommandError) as excinfo:
        _run("--user", "alice", "--commit", "--yes")

    assert str(excinfo.value) == DEADLOCK_MESSAGE
    assert excinfo.value.returncode != 0
    token.refresh_from_db()
    alice.refresh_from_db()
    assert token.revoked_at is None, "a rolled-back run must not report or leave a revocation"
    assert credentials_revoked_at(alice) is None


@pytest.mark.django_db
def test_an_operational_error_that_is_not_a_deadlock_still_propagates(
    alice: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from django.db import OperationalError

    from trueppm_api.apps.access import signals

    _mint(owner=alice, created_by=alice, name="alice-token")

    def _broken(user_id: Any) -> None:
        raise OperationalError("server closed the connection unexpectedly")

    monkeypatch.setattr(signals, "evict_all_live_project_sockets", _broken)
    with pytest.raises(OperationalError):
        _run("--user", "alice", "--commit", "--yes")
