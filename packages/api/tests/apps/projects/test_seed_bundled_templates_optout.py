"""Operator opt-out for the bundled starter templates (#3085)."""

from __future__ import annotations

from typing import Any

import pytest

from trueppm_api.apps.projects.backfill_bundled_templates import (
    BUNDLED_TEMPLATE_NAMES,
    seed_bundled_templates,
)
from trueppm_api.apps.projects.models import ProjectTemplate


@pytest.mark.django_db
@pytest.mark.parametrize(("enabled", "expected"), [(True, 3), (False, 0)])
def test_seeding_follows_the_setting(settings: Any, enabled: bool, expected: int) -> None:
    ProjectTemplate.objects.filter(source_kind="community").delete()
    settings.TRUEPPM_SEED_BUNDLED_TEMPLATES = enabled

    seed_bundled_templates(ProjectTemplate)

    rows = ProjectTemplate.objects.filter(source_kind="community")
    assert rows.count() == expected
    assert set(rows.values_list("name", flat=True)) <= set(BUNDLED_TEMPLATE_NAMES)
