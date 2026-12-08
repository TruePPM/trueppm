"""#5307 — webhook URLs are bearer credentials and are redacted below Admin."""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.authentication import sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    SCOPE_WEBHOOKS_MANAGE,
    ApiToken,
    Calendar,
    Program,
    Project,
)
from trueppm_api.apps.webhooks.models import Webhook

# ---------------------------------------------------------------------------
# #5307: the delivery URL is a credential; only Admin+ reads it in full
# ---------------------------------------------------------------------------

_SECRET_URL = "https://user:pw@hooks.example.com:8443/services/T000/B000/s3cr3t?k=v"
_REDACTED_URL = "https://hooks.example.com:8443"


@pytest.mark.django_db
@pytest.mark.parametrize("scope", ["project", "program"])
@pytest.mark.parametrize(
    ("role", "expected"), [(Role.VIEWER, _REDACTED_URL), (Role.ADMIN, _SECRET_URL)]
)
def test_webhook_url_is_redacted_below_admin(scope: str, role: int, expected: str) -> None:
    user = get_user_model().objects.create_user(username="reader5307", password="pw")
    calendar = Calendar.objects.create(name="Std5307")
    if scope == "project":
        target = Project.objects.create(name="P5307", calendar=calendar, start_date="2026-01-05")
        ProjectMembership.objects.create(project=target, user=user, role=role)
    else:
        target = Program.objects.create(name="Pg5307")
        ProgramMembership.objects.create(program=target, user=user, role=role)
    hook = Webhook.objects.create(
        url=_SECRET_URL, events=["task.created"], secret="s" * 32, **{scope: target}
    )
    client = APIClient()
    client.force_authenticate(user=user)
    base = f"/api/v1/{scope}s/{target.pk}"

    listed = client.get(f"{base}/webhooks/")
    assert listed.status_code == 200
    rows = listed.data["results"] if isinstance(listed.data, dict) else listed.data
    assert [r["url"] for r in rows] == [expected]
    assert client.get(f"{base}/webhooks/{hook.pk}/").data["url"] == expected
    summary = client.get(f"{base}/integrations-summary/")
    assert summary.status_code == 200
    assert [i["url"] for i in summary.data["webhooks"]["items"]] == [expected]


@pytest.mark.django_db
@pytest.mark.parametrize("scope", ["project", "program"])
@pytest.mark.parametrize(
    "token_scopes", [[SCOPE_MCP_READ], [SCOPE_MCP_READ, SCOPE_WEBHOOKS_MANAGE]]
)
def test_agent_token_of_an_admin_reads_only_the_redacted_url(
    scope: str, token_scopes: list[str]
) -> None:
    user = get_user_model().objects.create_user(username="agent5307", password="pw")
    calendar = Calendar.objects.create(name="Std5307a")
    if scope == "project":
        target = Project.objects.create(name="P5307a", calendar=calendar, start_date="2026-01-05")
        ProjectMembership.objects.create(project=target, user=user, role=Role.ADMIN)
    else:
        target = Program.objects.create(name="Pg5307a")
        ProgramMembership.objects.create(program=target, user=user, role=Role.ADMIN)
    hook = Webhook.objects.create(
        url=_SECRET_URL, events=["task.created"], secret="s" * 32, **{scope: target}
    )
    raw = "tppm_" + "b" * 64
    ApiToken.objects.create(
        name="a5307",
        token_prefix=raw[:8],
        token_hash=sha256_hex(raw),
        scopes=token_scopes,
        owner=user,
        created_by=user,
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    base = f"/api/v1/{scope}s/{target.pk}"

    summary = client.get(f"{base}/integrations-summary/")
    listed = client.get(f"{base}/webhooks/")
    detail = client.get(f"{base}/webhooks/{hook.pk}/")

    if SCOPE_WEBHOOKS_MANAGE not in token_scopes:
        # mcp:read alone reaches only the summary.
        assert (listed.status_code, detail.status_code) == (401, 401)
        assert summary.status_code == 200
        assert [i["url"] for i in summary.data["webhooks"]["items"]] == [_REDACTED_URL]
    else:
        # The extra scope opens the webhook routes; the summary refuses nothing new.
        assert [r["url"] for r in listed.data["results"]] == [_REDACTED_URL]
        assert detail.data["url"] == _REDACTED_URL
        if summary.status_code == 200:
            assert [i["url"] for i in summary.data["webhooks"]["items"]] == [_REDACTED_URL]
        else:
            assert summary.status_code == 401
