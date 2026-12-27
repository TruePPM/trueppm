"""A starter skipped over a name clash is seeded under a distinct name (#5580)."""

from __future__ import annotations

import logging

import pytest
from pytest_django.fixtures import SettingsWrapper

from trueppm_api.apps.projects import bundled_templates
from trueppm_api.apps.projects.backfill_bundled_templates import (
    BLOCKED_STARTER_SUFFIX,
    STAGE_GATE,
    seed_blocked_bundled_templates,
)
from trueppm_api.apps.projects.models import ProjectTemplate

pytestmark = pytest.mark.django_db

SUFFIXED = STAGE_GATE + BLOCKED_STARTER_SUFFIX


@pytest.fixture(autouse=True)
def _empty_gallery() -> None:
    ProjectTemplate.objects.all().delete()


def _names() -> list[str]:
    return sorted(ProjectTemplate.objects.values_list("name", flat=True))


def test_blocked_starter_is_added_once_and_logged(caplog: pytest.LogCaptureFixture) -> None:
    own = ProjectTemplate.objects.create(name=STAGE_GATE, source_kind="workspace")

    with caplog.at_level(logging.WARNING):
        seed_blocked_bundled_templates(ProjectTemplate)
        seed_blocked_bundled_templates(ProjectTemplate)

    assert _names() == [STAGE_GATE, SUFFIXED]
    added = ProjectTemplate.objects.get(name=SUFFIXED)
    assert (added.source_kind, added.program, added.owner) == ("community", None, None)
    fresh = {n: b for n, _, b in bundled_templates.BUNDLED_TEMPLATES}[STAGE_GATE]()
    assert added.structure == fresh
    assert added.carries == fresh["carries"]
    assert "three_point_estimates" in added.carries
    own.refresh_from_db()
    assert (own.source_kind, own.structure) == ("workspace", {})
    assert caplog.text.count("never seeded") == 1


def test_no_row_added_when_the_bundled_starter_exists_or_nothing_holds_the_name() -> None:
    ProjectTemplate.objects.create(name=STAGE_GATE, source_kind="community", is_published=False)
    ProjectTemplate.objects.create(name=STAGE_GATE, source_kind="workspace", version=2)

    seed_blocked_bundled_templates(ProjectTemplate)

    assert _names() == [STAGE_GATE, STAGE_GATE]


def test_both_names_taken_is_logged_and_left_alone(caplog: pytest.LogCaptureFixture) -> None:
    ProjectTemplate.objects.create(name=STAGE_GATE, source_kind="workspace")
    ProjectTemplate.objects.create(name=SUFFIXED, source_kind="workspace")

    with caplog.at_level(logging.WARNING):
        seed_blocked_bundled_templates(ProjectTemplate)

    assert _names() == [STAGE_GATE, SUFFIXED]
    assert "is not seeded" in caplog.text


def test_opt_out_writes_nothing(settings: SettingsWrapper) -> None:
    settings.TRUEPPM_SEED_BUNDLED_TEMPLATES = False
    ProjectTemplate.objects.create(name=STAGE_GATE, source_kind="workspace")

    seed_blocked_bundled_templates(ProjectTemplate)

    assert _names() == [STAGE_GATE]
