"""#5307 — webhook URLs are bearer credentials and are redacted below Admin."""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Program, Project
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
