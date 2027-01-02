"""Seed schema v2.3: the non-human resource profile survives an export and re-import."""

from __future__ import annotations

from typing import Any

import pytest
from django.contrib.auth import get_user_model

from trueppm_api.apps.projects.models import Task
from trueppm_api.apps.projects.seed.exporter import export_program
from trueppm_api.apps.projects.seed.importer import import_seed
from trueppm_api.apps.projects.seed.validation import SeedValidationError, validate_seed
from trueppm_api.apps.resources.models import Resource, TaskResource

User = get_user_model()

pytestmark = pytest.mark.django_db

RIG = {
    "slug": "rig",
    "name": "Load rig",
    "max_units": 2.0,
    "resource_kind": "machine",
    "throughput": 12.0,
    "review_hours_per_day": 2.0,
    "review_minutes_per_unit": 15.0,
    "task_kinds": [
        {"name": "Replay", "review_minutes_per_unit": 5.0},
        {"name": "Soak run", "throughput": 3.0, "review_minutes_per_unit": 60.0},
    ],
    "usage_ceiling": 500,
    "usage_ceiling_unit": "iterations",
}


def _doc(resource: dict[str, Any], version: str = "2.3") -> dict[str, Any]:
    return {
        "schema_version": version,
        "anchor": "2026-02-01",
        "program": {"slug": "v23", "name": "V23", "methodology": "HYBRID", "lead": "alex"},
        "accounts": [{"slug": "alex", "username": "v23-alex", "role": "OWNER"}],
        "resources": [resource],
        "projects": [
            {
                "slug": "core",
                "name": "Core",
                "methodology": "WATERFALL",
                "start_date": "2026-02-02",
                "tasks": [
                    {
                        "wbs_path": "1",
                        "name": "Soak test",
                        "duration": 3,
                        "assignments": [{"resource": resource["slug"], "units": 1.0}],
                    }
                ],
            }
        ],
    }


def test_the_profile_round_trips_without_the_reviewer() -> None:
    owner = User.objects.create_user(username="v23-owner")
    program = import_seed(_doc(RIG), owner=owner, create_users=True)
    rig = Resource.objects.get(name="Load rig")
    assert (rig.resource_kind, rig.concurrency) == ("machine", 2)
    lead = Resource.objects.create(name="Reviewing lead")
    rig.reviewer = lead
    rig.save()
    assert TaskResource.objects.filter(resource=rig, task__in=Task.objects.all()).exists()

    exported = export_program(program, with_events=True)
    assert exported["schema_version"] == "2.3"
    [block] = [r for r in exported["resources"] if r["name"] == "Load rig"]
    assert {k: v for k, v in block.items() if k != "slug"} == {
        k: v for k, v in RIG.items() if k != "slug"
    }
    assert "Reviewing lead" not in str(exported)
    validate_seed(exported)


def test_a_program_of_people_keeps_its_old_version() -> None:
    owner = User.objects.create_user(username="v23-owner")
    doc = _doc({"slug": "ana", "name": "Ana", "max_units": 0.5}, "2.0")
    exported = export_program(import_seed(doc, owner=owner, create_users=True), with_events=True)
    assert exported["schema_version"] == "2.0"
    assert all("resource_kind" not in r for r in exported["resources"])


@pytest.mark.parametrize(
    ("change", "path"),
    [
        ({"resource_kind": "person"}, "$.resources[0].throughput"),
        ({"resource_kind": "person"}, "$.resources[0].task_kinds"),
        (
            {"task_kinds": [{"name": "a", "throughput": 1}, {"name": " A ", "throughput": 2}]},
            "$.resources[0].task_kinds[1].name",
        ),
        ({"task_kinds": [{"name": "a"}]}, "$.resources[0].task_kinds[0]"),
        ({"task_kinds": [{"name": " ", "throughput": 1}]}, "$.resources[0].task_kinds[0].name"),
        ({"max_units": 1.5}, "$.resources[0].max_units"),
        ({"account": "alex"}, "$.resources[0].account"),
        ({"resource_kind": "crew"}, "$.resources[0].usage_ceiling"),
        ({"usage_ceiling_unit": "USD"}, "$.resources[0].usage_ceiling_unit"),
    ],
)
def test_validation_refuses_with_a_path(change: dict[str, Any], path: str) -> None:
    with pytest.raises(SeedValidationError) as refusal:
        validate_seed(_doc({**RIG, **change}))
    assert any(e.startswith(path) for e in refusal.value.errors), refusal.value.errors
