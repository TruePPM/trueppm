"""One provider key, two namespaces: ``IntegrationCredential.kind`` (#1651).

``TASK_LINK_PROVIDERS`` and ``EXTERNAL_TASK_SOURCES`` may both register ``jira``
(Enterprise owns the task-link one). These tests register a stand-in for it and
check that neither surface reads, rotates or deletes the other's row.
"""

from __future__ import annotations

from typing import Any

import pytest
from django.apps import apps as django_apps
from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, transaction
from rest_framework.test import APIClient

from trueppm_api.apps.integrations.backfill import frozen_backfill_credential_kind
from trueppm_api.apps.integrations.encryption import decrypt_secret, encrypt_secret
from trueppm_api.apps.integrations.models import CredentialKind, IntegrationCredential
from trueppm_api.apps.integrations.providers import GenericTaskLinkProvider, resolve_provider_key
from trueppm_api.apps.integrations.registry import TASK_LINK_PROVIDERS

pytestmark = pytest.mark.django_db

_BASE = "https://acme.atlassian.net"
_CONNECTION_URL = "/api/v1/me/connections/jira/"
_CREDENTIAL_URL = "/api/v1/me/credentials/jira/"


class _JiraTaskLink(GenericTaskLinkProvider):
    key = "jira"
    label = "Jira"


@pytest.fixture
def jira_task_link_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    """Stand in for the Enterprise registration; undone after each test."""
    monkeypatch.setitem(TASK_LINK_PROVIDERS._registry, "jira", _JiraTaskLink)


@pytest.fixture
def user(db: object) -> Any:
    return get_user_model().objects.create_user(username="priya", password="pw")


@pytest.fixture
def client(user: Any) -> APIClient:
    api = APIClient()
    api.force_authenticate(user=user)
    return api


def _external_row(user: Any, **extra: Any) -> IntegrationCredential:
    return IntegrationCredential.objects.create(
        user=user,
        provider="jira",
        kind=CredentialKind.EXTERNAL_SOURCE,
        secret_ciphertext=encrypt_secret("external-token"),
        base_url=_BASE,
        config={"jql": "", "account_email": "priya@acme.io"},
        **extra,
    )


def _rows(user: Any) -> dict[str, str]:
    """``{kind: plaintext}`` for every row the user holds."""
    return {
        row.kind: decrypt_secret(row.secret_ciphertext)
        for row in IntegrationCredential.objects.filter(user=user)
    }


def test_both_kinds_coexist_and_task_link_rotate_leaves_external_row(
    user: Any, jira_task_link_provider: None
) -> None:
    _external_row(user)

    IntegrationCredential.upsert(user=user, provider="jira", secret="link-token")
    IntegrationCredential.upsert(user=user, provider="jira", secret="link-token-2")

    assert _rows(user) == {"external_source": "external-token", "task_link": "link-token-2"}


def test_same_kind_and_provider_is_still_unique(user: Any) -> None:
    _external_row(user)

    with pytest.raises(IntegrityError), transaction.atomic():
        _external_row(user)


def test_deleting_the_task_link_credential_leaves_the_external_one(
    user: Any, client: APIClient, jira_task_link_provider: None
) -> None:
    _external_row(user)
    IntegrationCredential.upsert(user=user, provider="jira", secret="link-token")

    assert client.delete(_CREDENTIAL_URL).status_code == 204

    assert _rows(user) == {"external_source": "external-token"}


def test_disconnecting_the_external_source_leaves_the_task_link_one(
    user: Any, client: APIClient, jira_task_link_provider: None
) -> None:
    _external_row(user)
    IntegrationCredential.upsert(user=user, provider="jira", secret="link-token")

    assert client.delete(_CONNECTION_URL).status_code == 204

    assert _rows(user) == {"task_link": "link-token"}


def test_each_surface_reports_only_its_own_row(
    user: Any, client: APIClient, jira_task_link_provider: None
) -> None:
    _external_row(user)

    assert client.get(_CREDENTIAL_URL).data["exists"] is False
    assert client.get(_CONNECTION_URL).data["exists"] is True

    client.delete(_CONNECTION_URL)
    IntegrationCredential.upsert(user=user, provider="jira", secret="link-token")

    assert client.get(_CREDENTIAL_URL).data["exists"] is True
    assert client.get(_CONNECTION_URL).data["exists"] is False
    assert client.post(f"{_CONNECTION_URL}sync/").status_code == 404


def test_external_row_base_url_does_not_resolve_a_task_link(
    user: Any, jira_task_link_provider: None
) -> None:
    _external_row(user)

    assert resolve_provider_key(f"{_BASE}/browse/ABC-1", user=user) == "generic"

    IntegrationCredential.upsert(user=user, provider="jira", secret="t", base_url=_BASE)
    assert resolve_provider_key(f"{_BASE}/browse/ABC-1", user=user) == "jira"


def test_insert_without_kind_gets_the_database_default(user: Any) -> None:
    """A previous-image pod does not name the column during a rolling update."""
    with connection.cursor() as cursor:
        cursor.execute(
            "INSERT INTO integrations_integrationcredential"
            " (id, user_id, provider, secret_ciphertext, base_url, created_at,"
            " updated_at, config)"
            " VALUES (gen_random_uuid(), %s, 'github', 'x', '', now(), now(), '{}')",
            [user.pk],
        )

    assert IntegrationCredential.objects.get(user=user).kind == CredentialKind.TASK_LINK


def test_disconnect_purges_a_row_an_old_pod_filed_as_task_link(
    user: Any, client: APIClient
) -> None:
    IntegrationCredential.objects.create(
        user=user,
        provider="jira",
        secret_ciphertext=b"x",
        config={"jql": "", "account_email": "priya@acme.io"},
    )

    assert client.delete(_CONNECTION_URL).status_code == 204

    assert not IntegrationCredential.objects.filter(user=user).exists()


def test_backfill_moves_only_the_external_source_key(user: Any) -> None:
    for provider in ("jira", "github", "gitlab"):
        IntegrationCredential.objects.create(user=user, provider=provider, secret_ciphertext=b"x")

    model = django_apps.get_model("integrations", "IntegrationCredential")
    assert frozen_backfill_credential_kind(model) == 1

    kinds = dict(IntegrationCredential.objects.values_list("provider", "kind"))
    assert kinds == {"jira": "external_source", "github": "task_link", "gitlab": "task_link"}
