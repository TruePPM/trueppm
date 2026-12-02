"""A revoke that loses a race to the durable-grant sweep must not overwrite it (#4752).

``revoke_share_link`` and the workspace invite DELETE both read the row, check its
state in memory, then write. ``revoke_personal_durable_grants`` (password reset,
off-boarding, ``revoke_api_tokens``) can revoke the same row in between. The tests
reproduce that interleaving deterministically by revoking the row through the
sweep's own code path after the caller has read it, so the caller holds a stale
copy, exactly the state a concurrent request would leave it in.
"""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.services import revoke_personal_durable_grants
from trueppm_api.apps.projects import share_services
from trueppm_api.apps.projects.models import Calendar, Project, ShareLink
from trueppm_api.apps.workspace import services as workspace_services
from trueppm_api.apps.workspace import views as workspace_views
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    InviteStatus,
    Workspace,
    WorkspaceInvite,
    WorkspaceRole,
)

User = get_user_model()


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="Riverside",
        start_date=date(2026, 1, 1),
        calendar=Calendar.objects.create(name="Standard"),
        public_sharing=True,
    )


@pytest.mark.django_db
def test_revoke_keeps_the_sweeps_revoked_at_and_revoked_by(project: Project) -> None:
    minter = User.objects.create_user(username="minter", password="pw")
    sweeper = User.objects.create_user(username="sweeper", password="pw")
    admin = User.objects.create_user(username="admin", password="pw")
    link, _raw = share_services.mint_share_link(project, minter)

    stale = ShareLink.objects.get(pk=link.pk)  # the view's get_object_or_404 read
    original = timezone.now() - timedelta(hours=2)
    # The sweep wins the race: it revokes the row after the caller has read it.
    revoke_personal_durable_grants(minter, actor=sweeper)
    ShareLink.objects.filter(pk=link.pk).update(revoked_at=original)
    assert stale.revoked_at is None

    share_services.revoke_share_link(stale, admin)

    link.refresh_from_db()
    assert link.revoked_at == original
    assert link.revoked_by_id == sweeper.pk
    # The caller's instance reflects the row, not a write that did not happen.
    assert stale.revoked_at == original
    assert stale.revoked_by_id == sweeper.pk


@pytest.mark.django_db
def test_revoke_still_revokes_an_unrevoked_link(project: Project) -> None:
    admin = User.objects.create_user(username="admin", password="pw")
    link, _raw = share_services.mint_share_link(project, admin)

    share_services.revoke_share_link(link, admin)
    first = link.revoked_at
    share_services.revoke_share_link(ShareLink.objects.get(pk=link.pk), None)

    link.refresh_from_db()
    assert first is not None
    assert link.revoked_at == first
    assert link.revoked_by_id == admin.pk


@pytest.mark.django_db
def test_invite_delete_does_not_overwrite_a_concurrent_accept(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    admin = User.objects.create_user(username="inv_admin", password="pw", is_superuser=True)
    invite = workspace_services.create_invite(
        workspace=Workspace.load(), email="p@x.io", role=WorkspaceRole.MEMBER, invited_by=admin
    )
    real = workspace_views.get_object_or_404

    def racing(model: Any, **kwargs: Any) -> Any:
        row = real(model, **kwargs)
        if model is WorkspaceInvite:
            # The invitee accepts after the view read the row as PENDING.
            WorkspaceInvite.objects.filter(pk=row.pk).update(status=InviteStatus.ACCEPTED)
        return row

    monkeypatch.setattr(workspace_views, "get_object_or_404", racing)
    client = APIClient()
    client.force_authenticate(user=admin)

    resp = client.delete(f"/api/v1/workspace/invites/{invite.pk}/")

    assert resp.status_code == 204
    invite.refresh_from_db()
    assert invite.status == InviteStatus.ACCEPTED
    assert not AuditEvent.objects.filter(
        event_type=AuditEventType.INVITE_REVOKED, target_id=invite.pk
    ).exists()
