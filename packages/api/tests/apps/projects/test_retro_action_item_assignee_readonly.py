"""RetroActionItemSerializer.assignee is read-only (#5165)."""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model

from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    RetroActionItem,
    Sprint,
    SprintRetro,
)
from trueppm_api.apps.projects.serializers import RetroActionItemSerializer

User = get_user_model()


@pytest.fixture
def item(db: object) -> RetroActionItem:
    cal = Calendar.objects.create(name="Std")
    proj = Project.objects.create(name="P", start_date=date(2026, 4, 1), calendar=cal)
    sprint = Sprint.objects.create(
        project=proj, name="S1", start_date=date(2026, 4, 1), finish_date=date(2026, 4, 14)
    )
    retro = SprintRetro.objects.create(sprint=sprint, notes="n")
    return RetroActionItem.objects.create(retro=retro, text="fix it")


@pytest.mark.django_db
def test_assignee_is_declared_read_only() -> None:
    assert RetroActionItemSerializer().fields["assignee"].read_only is True


@pytest.mark.django_db
def test_serializer_write_ignores_an_arbitrary_account_id(item: RetroActionItem) -> None:
    stranger = User.objects.create_user(username="stranger", password="pw")
    ser = RetroActionItemSerializer(item, data={"assignee": stranger.pk}, partial=True)
    assert ser.is_valid(), ser.errors
    assert "assignee" not in ser.validated_data


@pytest.mark.django_db
def test_stored_assignee_still_renders_by_username(item: RetroActionItem) -> None:
    gone = User.objects.create_user(username="departed", password="pw", is_active=False)
    item.assignee = gone
    item.save()
    data = RetroActionItemSerializer(item).data
    assert data["assignee"] == gone.pk
    assert data["assignee_username"] == "departed"
