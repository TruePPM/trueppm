"""The starter templates forecast a P80, and the 0213 refresh spares touched rows (#4816)."""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.projects.backfill_bundled_estimates import refresh_bundled_templates
from trueppm_api.apps.projects.backfill_bundled_templates import BUNDLED_TEMPLATES
from trueppm_api.apps.projects.bundled_templates import BUNDLED_TEMPLATE_NAMES
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    ProjectTemplate,
    TemplateApplication,
)

pytestmark = pytest.mark.django_db


def _as_seeded_by_0145() -> list[ProjectTemplate]:
    ProjectTemplate.objects.filter(source_kind="community").delete()
    return [
        ProjectTemplate.objects.create(
            name=name,
            description=description,
            source_kind="community",
            structure=build(),
            carries=build()["carries"],
        )
        for name, description, build in BUNDLED_TEMPLATES
    ]


@pytest.mark.parametrize("name", BUNDLED_TEMPLATE_NAMES)
def test_a_refreshed_starter_previews_a_p80_at_its_unchanged_planned_finish(name: str) -> None:
    rows = {row.name: row for row in _as_seeded_by_0145()}
    client = APIClient()
    client.force_authenticate(get_user_model().objects.create_user(username="u", password="pw"))
    url = f"/api/v1/project-templates/{rows[name].pk}/preview/"
    body = {"start": (date.today() + timedelta(days=30)).isoformat()}

    before = client.post(url, body, format="json").data
    refresh_bundled_templates(ProjectTemplate)
    after = client.post(url, body, format="json").data

    assert before["p80"] is None
    assert after["cpm_finish"] == before["cpm_finish"]
    assert after["cpm_finish"] <= after["p50"] <= after["p80"]
    assert after["p80"] > after["cpm_finish"]


def test_an_unadopted_starter_is_rewritten_in_place_and_once() -> None:
    before = {row.pk for row in _as_seeded_by_0145()}

    refresh_bundled_templates(ProjectTemplate)
    refresh_bundled_templates(ProjectTemplate)

    rows = ProjectTemplate.objects.filter(source_kind="community")
    assert {row.pk for row in rows} == before
    assert all("three_point_estimates" in row.carries for row in rows)


def test_an_adopted_starter_gets_a_new_version_and_keeps_the_one_projects_came_from() -> None:
    row = _as_seeded_by_0145()[0]
    project = Project.objects.create(
        name="P", start_date=date(2027, 1, 4), calendar=Calendar.objects.create(name="c")
    )
    TemplateApplication.objects.create(template=row, project=project)
    shipped = row.structure

    refresh_bundled_templates(ProjectTemplate)
    refresh_bundled_templates(ProjectTemplate)

    row.refresh_from_db()
    assert row.structure == shipped
    successor = ProjectTemplate.objects.get(supersedes=row)
    assert successor.version == 2
    assert "three_point_estimates" in successor.carries


@pytest.mark.parametrize(
    "touch",
    [
        {"retired_at": timezone.now()},
        {"is_published": False},
        {"structure": {"version": 1, "tasks": [], "dependencies": [], "carries": []}},
    ],
    ids=["retired", "unpublished", "edited"],
)
def test_a_touched_starter_is_left_alone(touch: dict[str, Any]) -> None:
    row = _as_seeded_by_0145()[0]
    ProjectTemplate.objects.filter(pk=row.pk).update(**touch)
    row.refresh_from_db()
    expected = row.structure

    refresh_bundled_templates(ProjectTemplate)

    row.refresh_from_db()
    assert row.structure == expected
    assert not ProjectTemplate.objects.filter(supersedes=row).exists()


def test_a_starter_the_workspace_replaced_is_left_alone() -> None:
    row = _as_seeded_by_0145()[0]
    ProjectTemplate.objects.create(
        name=row.name, source_kind="community", structure=row.structure, version=2, supersedes=row
    )
    shipped = row.structure

    refresh_bundled_templates(ProjectTemplate)

    row.refresh_from_db()
    assert row.structure == shipped
    assert ProjectTemplate.objects.filter(name=row.name).count() == 2


def test_an_install_that_opted_out_of_starters_gets_none() -> None:
    ProjectTemplate.objects.filter(source_kind="community").delete()

    refresh_bundled_templates(ProjectTemplate)

    assert not ProjectTemplate.objects.filter(source_kind="community").exists()
