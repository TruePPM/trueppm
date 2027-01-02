"""Every read that publishes a per-project capacity says where it came from (#3592).

"Half-allocated to this project" and "works half-time" are the same ``0.50`` and call
for opposite responses, so the two people below are identical in load and in capacity
and differ only in ``max_units_source`` (ADR-1686). Each surface is asserted on both:
a response that hardcoded either value would fail on the other person.

The resolution itself (override wins, ``0`` is a value) is covered by
``test_units_override_capacity.py``; this module covers what is published about it.
"""

from __future__ import annotations

import json
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Program, Project, Sprint, Task, TaskStatus
from trueppm_api.apps.projects.services import capacity_check, capacity_summary
from trueppm_api.apps.resources.capacity import (
    EVERY_BASELINE,
    CapacitySource,
    project_user_capacities,
    resolve_capacity,
)
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

User = get_user_model()

MONDAY, FRIDAY = date(2026, 3, 2), date(2026, 3, 6)
OVERRIDE = ("0.50", "project_override")
DEFAULT = ("0.50", "resource_default")

pytestmark = pytest.mark.django_db


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Std", working_days=31, hours_per_day=8.0)
    program = Program.objects.create(name="Prog", code="PRG")
    return Project.objects.create(name="Atlas", start_date=MONDAY, calendar=cal, program=program)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="rm_3592", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    ProgramMembership.objects.create(program=project.program, user=user, role=Role.SCHEDULER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _person(project: Project, name: str, *, max_units: str, override: str | None) -> Resource:
    user = User.objects.create_user(username=name.lower(), password="pw")
    resource = Resource.objects.create(name=name, max_units=Decimal(max_units), user=user)
    ProjectResource.objects.create(
        project=project,
        resource=resource,
        units_override=None if override is None else Decimal(override),
    )
    return resource


def _load(
    project: Project, resource: Resource, units: str = "0.6", *, sprint: Sprint | None = None
) -> Task:
    task = Task.objects.create(
        project=project,
        name=f"work-{resource.name}",
        status=TaskStatus.IN_PROGRESS,
        early_start=MONDAY,
        early_finish=FRIDAY,
        duration=5,
        sprint=sprint,
    )
    TaskResource.objects.create(task=task, resource=resource, units=Decimal(units))
    return task


@pytest.fixture
def pair(project: Project) -> dict[str, Resource]:
    """Ada gives this project half her time; Ben works half-time. Both hold 0.6."""
    return {
        "Ada": _person(project, "Ada", max_units="1.00", override="0.50"),
        "Ben": _person(project, "Ben", max_units="0.50", override=None),
    }


def _get(client: APIClient, path: str, **params: str) -> Any:
    resp = client.get(f"/api/v1/{path}", params)
    assert resp.status_code == 200, resp.content
    return resp.json()


def _sources(rows: list[dict[str, Any]], name_key: str = "name") -> dict[str, tuple[str, str]]:
    return {r[name_key]: (r["max_units"], r["max_units_source"]) for r in rows}


WINDOW = {"start": MONDAY.isoformat(), "end": FRIDAY.isoformat()}


class TestSourceIsPublished:
    def test_utilization_publishes_source_and_the_daily_denominator(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        for resource in pair.values():
            _load(project, resource)
        rows = _get(client, f"projects/{project.pk}/utilization/", **WINDOW)["resources"]
        assert _sources(rows, "resource_name") == {"Ada": OVERRIDE, "Ben": DEFAULT}
        for row in rows:
            day = row["days"][MONDAY.isoformat()]
            assert (day["hours"], day["capacity_hours"], day["load_pct"]) == (4.8, 4.0, 120.0)
            assert day["capacity_hours"] == row["hours_per_day"] * float(row["max_units"])

    def test_heatmap_publishes_both_sides_of_the_weekly_division(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        for resource in pair.values():
            _load(project, resource)
        body = _get(
            client, f"projects/{project.pk}/resources/heatmap/", weeks="4", start=WINDOW["start"]
        )
        assert _sources(body["resources"]) == {"Ada": OVERRIDE, "Ben": DEFAULT}
        for row in body["resources"]:
            assert row["util"] == [120, 0, 0, 0]
            assert row["util_hours"] == [24.0, 0.0, 0.0, 0.0]
            # Idle weeks still state their capacity; that is what tells idle from absent.
            assert row["util_capacity_hours"] == [20.0, 20.0, 20.0, 20.0]

    def test_a_zero_capacity_week_is_told_apart_from_an_idle_one(
        self, client: APIClient, project: Project
    ) -> None:
        _load(project, _person(project, "Zed", max_units="1.00", override="0"))
        path = f"projects/{project.pk}/resources/heatmap/"
        row = _get(client, path, weeks="4", start=WINDOW["start"])["resources"][0]
        assert (row["max_units"], row["max_units_source"]) == ("0.00", "project_override")
        assert (row["util"][0], row["util_hours"][0], row["util_capacity_hours"][0]) == (0, 24, 0)

    def test_resource_allocation(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        for resource in pair.values():
            _load(project, resource)
        rows = _get(client, f"projects/{project.pk}/resource-allocation/", **WINDOW)["resources"]
        assert _sources(rows) == {"Ada": OVERRIDE, "Ben": DEFAULT}

    def test_an_assignee_off_the_roster_reads_the_resource_default(
        self, client: APIClient, project: Project
    ) -> None:
        _load(project, Resource.objects.create(name="Cy", max_units=Decimal("0.50")))
        rows = _get(client, f"projects/{project.pk}/resource-allocation/", **WINDOW)["resources"]
        assert _sources(rows) == {"Cy": DEFAULT}

    def test_contention_never_claims_a_project_override(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        for resource in pair.values():
            _load(project, resource)
        path = f"programs/{project.program_id}/resource-contention/"
        assert _sources(_get(client, path, **WINDOW)["resources"]) == {
            "Ada": ("1.00", "resource_default"),
            "Ben": DEFAULT,
        }

    def test_roster(self, client: APIClient, project: Project, pair: dict[str, Resource]) -> None:
        rows = _get(client, "project-resources/", project=str(project.pk))["results"]
        assert {
            r["resource_detail"]["name"]: (
                r["effective_max_units"],
                r["effective_max_units_source"],
            )
            for r in rows
        } == {"Ada": OVERRIDE, "Ben": DEFAULT}

    def test_attention_item_carries_load_day_and_capacity(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        for resource in pair.values():
            _load(project, resource)
        Task.objects.create(
            project=project,
            name="late",
            is_critical=True,
            status=TaskStatus.IN_PROGRESS,
            early_start=MONDAY,
            early_finish=FRIDAY,
        )
        items = _get(client, f"projects/{project.pk}/attention/")["items"]
        over = [i for i in items if i["type"] == "overallocation"]
        assert _sources(over, "task_name") == {"Ada": OVERRIDE, "Ben": DEFAULT}
        for item in over:
            assert (item["peak_units"], item["peak_date"]) == ("0.60", MONDAY.isoformat())
            assert item["detail"] == (
                "Allocated 60% — over capacity (50% on this project). "
                "Bookings made on the Team tab are not counted here."
            )
        others = [i for i in items if i["type"] != "overallocation"]
        assert [i["type"] for i in others] == ["critical_task_late"]
        for item in others:
            keys = ("peak_units", "peak_date", "max_units", "max_units_source")
            assert [item[k] for k in keys] == [None] * 4

    @pytest.mark.parametrize(("name", "expected"), [("Ada", OVERRIDE), ("Ben", DEFAULT)])
    def test_assignment_warning(
        self,
        client: APIClient,
        project: Project,
        pair: dict[str, Resource],
        name: str,
        expected: tuple[str, str],
    ) -> None:
        task = _load(project, Resource.objects.create(name="Other"), "0.1")
        resp = client.post(
            "/api/v1/task-resources/",
            {"task": str(task.pk), "resource": str(pair[name].pk), "units": "0.6"},
        )
        assert resp.status_code == 201, resp.content
        (warning,) = resp.json()["warnings"]
        assert (warning["max_units"], warning["max_units_source"]) == expected
        assert (warning["peak_units"], warning["peak_date"]) == ("0.60", MONDAY.isoformat())

    def test_undated_overload_has_no_peak_date(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        task = Task.objects.create(project=project, name="undated", duration=5)
        resp = client.post(
            "/api/v1/task-resources/",
            {"task": str(task.pk), "resource": str(pair["Ada"].pk), "units": "0.6"},
        )
        (warning,) = resp.json()["warnings"]
        assert warning["peak_date"] is None

    def test_sprint_capacity_and_activation_warning(
        self, project: Project, pair: dict[str, Resource]
    ) -> None:
        sprint = Sprint.objects.create(
            project=project, name="S1", start_date=MONDAY, finish_date=FRIDAY
        )
        for resource in pair.values():
            _load(project, resource, sprint=sprint)
        summary = capacity_summary(sprint, EVERY_BASELINE)
        assert _sources(summary["members"], "member_name") == {"Ada": OVERRIDE, "Ben": DEFAULT}
        for member in summary["members"]:
            assert member["available_hours"] == (
                float(member["max_units"]) * summary["working_days"] * summary["hours_per_day"]
            )
        assert _sources(capacity_check(sprint, EVERY_BASELINE), "member_name") == {
            "Ada": OVERRIDE,
            "Ben": DEFAULT,
        }


class TestTaskFlagDenominator:
    def _rows(self, client: APIClient, project: Project) -> dict[str, tuple[Any, Any, Any]]:
        rows = _get(client, "tasks/", project=str(project.pk), page_size="50")["results"]
        return {
            r["name"]: (
                r["assignee_is_overallocated"],
                r["assignee_max_units"],
                r["assignee_max_units_source"],
            )
            for r in rows
        }

    def test_flagged_rows_state_their_capacity_and_the_rest_are_null(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        for resource in pair.values():
            _load(project, resource)
        _load(project, _person(project, "Dee", max_units="1.00", override=None))
        assert self._rows(client, project) == {
            "work-Ada": (True, *OVERRIDE),
            "work-Ben": (True, *DEFAULT),
            "work-Dee": (False, None, None),
        }

    def test_detail_read_agrees_with_the_list(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        body = _get(client, f"tasks/{_load(project, pair['Ada']).pk}/")
        assert (body["assignee_max_units"], body["assignee_max_units_source"]) == OVERRIDE

    def test_an_owner_with_no_resource_is_assumed_full_time(
        self, client: APIClient, project: Project
    ) -> None:
        user = User.objects.create_user(username="bare", password="pw")
        for name in ("one", "two"):
            Task.objects.create(
                project=project,
                name=name,
                assignee=user,
                status=TaskStatus.IN_PROGRESS,
                early_start=MONDAY,
                early_finish=FRIDAY,
            )
        assert set(self._rows(client, project).values()) == {(True, "1.00", "assumed_full_time")}

    def test_the_capacity_is_the_owners_not_the_stale_assignees(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        """The flag describes the first assignment's person (#5354), so must this."""
        task = _load(project, pair["Ada"])
        task.assignee = pair["Ben"].user
        task.save(update_fields=["assignee"])
        assert self._rows(client, project)["work-Ada"] == (True, *OVERRIDE)

    def test_an_unlinked_second_assignment_does_not_stand_in_for_no_assignee(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        """No assignee and a resource linked to nobody are both null, not the same person."""
        task = _load(project, pair["Ada"])
        TaskResource.objects.create(
            task=task, resource=Resource.objects.create(name="Vendor"), units=Decimal("0.1")
        )
        assert self._rows(client, project)["work-Ada"] == (True, *OVERRIDE)

    def test_query_count_does_not_scale_with_flagged_people(
        self, client: APIClient, project: Project, pair: dict[str, Resource]
    ) -> None:
        _load(project, pair["Ada"])
        self._rows(client, project)  # warm one-off reads
        with CaptureQueriesContext(connection) as one:
            self._rows(client, project)
        for i in range(5):
            _load(project, _person(project, f"P{i}", max_units="0.50", override=None))
        with CaptureQueriesContext(connection) as many:
            rows = self._rows(client, project)
        assert sum(flag for flag, _, _ in rows.values()) == 6
        assert len(many) == len(one)

    def test_a_retired_catalog_row_is_not_resurrected(self, project: Project) -> None:
        """Mirrors the SQL: off the roster, only a live ``Resource`` speaks for a user."""
        user = User.objects.create_user(username="gone", password="pw")
        resource = Resource.objects.create(name="Gone", max_units=Decimal("0.5"), user=user)
        Task.objects.create(project=project, name="t", assignee=user)
        profile = project_user_capacities(project.pk)[user.pk]
        assert profile.base == resolve_capacity(None, Decimal(".5"))
        Resource.objects.filter(pk=resource.pk).update(is_deleted=True)
        assert user.pk not in project_user_capacities(project.pk)


def test_every_published_capacity_declares_its_source() -> None:
    """The class guard: a response schema with a capacity and no source fails here.

    ``Resource`` and its seed-export twin are the stored fact itself, not a resolution
    of it, so they have no source to state; request bodies are excluded by the
    ``Request`` suffix.
    """
    schema = json.loads(
        (Path(__file__).resolve().parents[5] / "docs/api/openapi.json").read_text(encoding="utf-8")
    )
    components: dict[str, Any] = schema["components"]["schemas"]
    emitting = {
        (name, prop)
        for name, component in components.items()
        for prop in component.get("properties", {})
        if prop.endswith("max_units") and not name.endswith("Request")
    }
    missing = {
        (name, prop)
        for name, prop in emitting
        if f"{prop}_source" not in components[name]["properties"]
    }
    assert len(emitting) >= 8
    assert {name for name, _ in missing} == {"Resource", "SeedDocumentResource"}
    assert set(components["CapacitySourceEnum"]["enum"]) == set(CapacitySource.values)
