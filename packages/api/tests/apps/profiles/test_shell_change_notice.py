"""The shell v2 "what moved" notice: who is a returning user, and who may dismiss it (#5617)."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from django.apps import apps
from django.contrib.auth import get_user_model
from django.db import connection
from django.test import override_settings
from rest_framework.test import APIClient

from trueppm_api.apps.profiles import backfill
from trueppm_api.apps.profiles.models import UserProfile

User = get_user_model()
ME = "/api/v1/auth/me/"
PROFILE = "/api/v1/auth/me/profile/"
FIELD = "shell_change_notice_pending"

pytestmark = pytest.mark.django_db


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _pending_user(username: str = "returning") -> object:
    user = User.objects.create_user(username=username, password="pw")
    UserProfile.objects.create(user=user, shell_change_notice_pending=True)
    return user


def test_upgrade_marks_every_existing_account_and_no_later_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The run is the cutoff: with a row, without one, and more than one batch of them."""
    monkeypatch.setattr(backfill, "BATCH_SIZE", 2)
    with_row = User.objects.create_user(username="with_row", password="pw")
    cutoff = datetime(2026, 1, 1, tzinfo=UTC)
    UserProfile.objects.create(
        user=with_row,
        timezone="Asia/Tokyo",
        getting_started_dismissed=True,
        credentials_revoked_at=cutoff,
    )
    without_row = [
        User.objects.create_user(username=f"no_row_{i}", password="pw") for i in range(3)
    ]
    inactive = User.objects.create_user(username="inactive", password="pw", is_active=False)

    backfill.raise_shell_change_notice(apps, None)

    newcomer = User.objects.create_user(username="newcomer", password="pw")
    for user in [with_row, *without_row, inactive]:
        assert UserProfile.objects.get(user=user).shell_change_notice_pending is True
    for user in [with_row, *without_row]:
        assert _client(user).get(ME).data[FIELD] is True
    # A new account, before and after its profile row is created lazily.
    assert _client(newcomer).get(ME).data[FIELD] is False
    assert _client(newcomer).get(PROFILE).data[FIELD] is False
    assert _client(newcomer).get(ME).data[FIELD] is False

    # Nothing else on an existing row moved, and a created row holds the defaults.
    kept = UserProfile.objects.get(user=with_row)
    assert (kept.timezone, kept.getting_started_dismissed, kept.credentials_revoked_at) == (
        "Asia/Tokyo",
        True,
        cutoff,
    )
    created = UserProfile.objects.get(user=without_row[0])
    assert (created.default_landing, created.role_context, created.timezone) == (
        "auto",
        "unified",
        "auto",
    )
    assert created.credentials_revoked_at is None


def test_upgrade_of_an_empty_install_creates_nothing() -> None:
    backfill.raise_shell_change_notice(apps, None)
    assert not UserProfile.objects.exists()


def test_clearing_persists_and_reaches_me() -> None:
    user = _pending_user()
    client = _client(user)
    assert client.get(ME).data[FIELD] is True

    resp = client.patch(PROFILE, {FIELD: False}, format="json")

    assert resp.status_code == 200
    assert resp.data[FIELD] is False
    assert client.get(ME).data[FIELD] is False
    # Clearing twice (a second tab) is not an error.
    assert client.patch(PROFILE, {FIELD: False}, format="json").status_code == 200


@pytest.mark.parametrize("has_row", [True, False])
def test_a_client_cannot_raise_it(has_row: bool) -> None:
    user = User.objects.create_user(username="raiser", password="pw")
    if has_row:
        UserProfile.objects.create(user=user)
    resp = _client(user).patch(PROFILE, {FIELD: True}, format="json")
    assert resp.status_code == 400
    assert not UserProfile.objects.filter(user=user, shell_change_notice_pending=True).exists()


def test_echoing_a_pending_flag_back_is_accepted_and_changes_nothing() -> None:
    """A client that GETs the profile and writes it whole must not break while pending."""
    user = _pending_user()
    resp = _client(user).patch(PROFILE, {FIELD: True, "timezone": "Asia/Tokyo"}, format="json")
    assert resp.status_code == 200
    profile = UserProfile.objects.get(user=user)
    assert (profile.shell_change_notice_pending, profile.timezone) == (True, "Asia/Tokyo")


def test_another_preference_write_leaves_it_pending() -> None:
    user = _pending_user()
    _client(user).patch(PROFILE, {"getting_started_dismissed": True}, format="json")
    assert _client(user).get(ME).data[FIELD] is True


def test_clearing_is_per_user_and_needs_a_session() -> None:
    alice, bob = _pending_user("alice"), _pending_user("bob")
    _client(alice).patch(PROFILE, {FIELD: False}, format="json")
    assert _client(bob).get(ME).data[FIELD] is True
    assert APIClient().patch(PROFILE, {FIELD: False}, format="json").status_code == 401


def test_the_shared_demo_account_never_has_it() -> None:
    user = _pending_user()
    with override_settings(DEMO_READ_ONLY=True):
        assert _client(user).get(ME).data[FIELD] is False


def test_column_keeps_a_database_default() -> None:
    """Migration rule 8: an old pod's INSERT during a rolling update omits the column."""
    with connection.cursor() as cur:
        cur.execute(
            "SELECT column_default FROM information_schema.columns "
            "WHERE table_name = %s AND column_name = %s",
            [UserProfile._meta.db_table, FIELD],
        )
        (default,) = cur.fetchone()
    assert default is not None
    assert default.lower() == "false"
