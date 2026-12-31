"""`calendar_preset: "always_on"`, and every load read counting its weekends (#5620)."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, CalendarException, Project, Sprint, Task
from trueppm_api.apps.projects.services import (
    _utilization_signal,
    capacity_summaries_for_sprints,
    capacity_summary,
)
from trueppm_api.apps.projects.utilization import compute_people_load, compute_person_week
from trueppm_api.apps.resources.allocation import build_verdict
from trueppm_api.apps.resources.capacity import EVERY_BASELINE
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.apps.resources.services import always_on_calendar
from trueppm_api.apps.resources.views import _check_overallocation
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

User = get_user_model()
pytestmark = pytest.mark.django_db

RESOURCES = "/api/v1/resources/"
BOT = {"name": "Bot", "resource_kind": "ai_agent", "concurrency": 1}
PRESET = {"calendar_preset": "always_on"}
MONDAY, SATURDAY, SUNDAY = date(2026, 3, 2), date(2026, 3, 7), date(2026, 3, 8)


@pytest.fixture
def admin() -> APIClient:
    user = User.objects.create_user(username="admin_5620", password="pw")
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(), user=user, role=WorkspaceRole.ADMIN
    )
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def test_one_request_gives_a_resource_a_calendar_with_no_days_off(admin: APIClient) -> None:
    created = admin.post(RESOURCES, {**BOT, **PRESET}, format="json")
    assert created.status_code == 201, created.data
    assert "calendar_preset" not in created.data
    calendar = Calendar.objects.get(pk=created.data["calendar"])
    assert (calendar.working_days, calendar.hours_per_day) == (127, 8.0)
    assert not calendar.exceptions.exists()

    # A second resource, and an existing one, share the calendar.
    other = Resource.objects.create(name="Press", resource_kind="machine")
    patched = admin.patch(f"{RESOURCES}{other.pk}/", {**PRESET, "calendar": None}, format="json")
    assert patched.status_code == 200, patched.data
    assert patched.data["calendar"] == created.data["calendar"]
    assert Calendar.objects.filter(working_days=127).count() == 1


def test_an_always_on_calendar_given_a_holiday_is_not_reused() -> None:
    first = always_on_calendar()
    CalendarException.objects.create(calendar=first, exc_start=MONDAY, exc_end=MONDAY)
    second = always_on_calendar()
    assert second.pk != first.pk
    assert always_on_calendar().pk == second.pk


@pytest.mark.parametrize("preset", ["weekdays", "", None])
def test_an_unknown_preset_is_refused(admin: APIClient, preset: str | None) -> None:
    refused = admin.post(RESOURCES, {**BOT, "calendar_preset": preset}, format="json")
    assert refused.status_code == 400
    assert "calendar_preset" in refused.data


def test_a_calendar_and_a_preset_together_are_refused(admin: APIClient) -> None:
    calendar = Calendar.objects.create(name="Std")
    refused = admin.post(RESOURCES, {**BOT, **PRESET, "calendar": str(calendar.pk)}, format="json")
    assert refused.status_code == 400
    assert refused.data["calendar_preset"][0].code == "calendar_conflict"
    assert refused.json()["code"] == "calendar_conflict"
    assert not Calendar.objects.filter(working_days=127).exists()


def test_the_preview_takes_the_preset_and_creates_no_calendar(admin: APIClient) -> None:
    preview = admin.post(f"{RESOURCES}preview/", {**BOT, **PRESET}, format="json")
    assert preview.status_code == 200, preview.data
    assert not Calendar.objects.filter(working_days=127).exists()


def test_a_project_owner_cannot_reach_the_calendar_library_through_it() -> None:
    user = User.objects.create_user(username="owner_5620", password="pw")
    project = Project.objects.create(name="Atlas", start_date=MONDAY)
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    client = APIClient()
    client.force_authenticate(user=user)
    assert client.post(RESOURCES, {**BOT, **PRESET}, format="json").status_code == 403
    assert not Calendar.objects.filter(working_days=127).exists()


# -- Load and capacity over a weekend -------------------------------------------------


@pytest.fixture
def plan() -> dict[str, Any]:
    """One seven-day task shared by an always-on bot and a person on the project calendar."""
    project = Project.objects.create(
        name="Atlas", start_date=MONDAY, calendar=Calendar.objects.create(name="Std")
    )
    sprint = Sprint.objects.create(
        project=project, name="S1", start_date=MONDAY, finish_date=SUNDAY
    )
    task = Task.objects.create(
        project=project,
        name="Draft",
        duration=5,
        sprint=sprint,
        early_start=MONDAY,
        early_finish=SUNDAY,
    )
    bot = Resource.objects.create(
        name="Bot", resource_kind="ai_agent", calendar=always_on_calendar()
    )
    ada = Resource.objects.create(name="Ada")
    for resource in (bot, ada):
        ProjectResource.objects.create(project=project, resource=resource)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.5"))
    user = User.objects.create_user(username="pm_5620", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    client = APIClient()
    client.force_authenticate(user=user)
    return {"project": project, "sprint": sprint, "client": client, "bot": bot, "ada": ada}


def test_sprint_capacity_credits_the_weekend(plan: dict[str, Any]) -> None:
    single = capacity_summary(plan["sprint"], EVERY_BASELINE)
    hours = {
        m["member_name"]: (m["committed_hours"], m["available_hours"]) for m in single["members"]
    }
    assert hours == {"Bot": (28.0, 56.0), "Ada": (20.0, 40.0)}
    # Each row carries the days its hours were counted on.
    basis = {m["member_name"]: (m["working_days"], m["hours_per_day"]) for m in single["members"]}
    assert basis == {"Bot": (7, 8.0), "Ada": (5, 8.0)}
    batched = capacity_summaries_for_sprints([plan["sprint"]], EVERY_BASELINE)
    assert batched[plan["sprint"].pk] == single


@pytest.mark.parametrize("closed", ["weekend sprint", "project shutdown"])
def test_sprint_capacity_counts_own_calendars_when_the_project_does_not_work(
    plan: dict[str, Any], closed: str
) -> None:
    """No working day on the project calendar is no reason to lose who does work then."""
    project, sprint = plan["project"], plan["sprint"]
    if closed == "weekend sprint":
        sprint = Sprint.objects.create(
            project=project, name="S2", start_date=SATURDAY, finish_date=SUNDAY
        )
        Task.objects.filter(project=project).update(sprint=sprint, early_start=SATURDAY)
        bot_hours = (2, 8.0, 16.0)
    else:
        CalendarException.objects.create(
            calendar=project.calendar, exc_start=MONDAY, exc_end=SUNDAY
        )
        bot_hours = (7, 28.0, 56.0)
    # My Work reads the same summary for its own reader, here a person who works every day.
    user = User.objects.create_user(username="cy_5620", password="pw")
    cy = Resource.objects.create(name="Cy", user=user, calendar=always_on_calendar())
    task = Task.objects.get(project=project)
    TaskResource.objects.create(task=task, resource=cy, units=Decimal("0.5"))

    single = capacity_summary(sprint, EVERY_BASELINE)
    rows = {
        m["member_name"]: (m["working_days"], m["committed_hours"], m["available_hours"])
        for m in single["members"]
    }
    assert rows == {"Ada": (0, 0.0, 0.0), "Bot": bot_hours, "Cy": bot_hours}
    assert single["working_days"] == 0  # the project calendar's own count
    assert single["totals"]["committed_hours"] == 2 * bot_hours[1]
    assert single["totals"]["ratio"] == 0.5
    batched = capacity_summaries_for_sprints([sprint], EVERY_BASELINE)
    assert batched[sprint.pk] == single

    mine = _utilization_signal(user, sprint)
    assert mine is not None
    assert (mine["committed_hours"], mine["available_hours"]) == bot_hours[1:]


def test_sprint_capacity_reads_every_calendar_at_once(plan: dict[str, Any]) -> None:
    def queries() -> int:
        with CaptureQueriesContext(connection) as ctx:
            capacity_summary(plan["sprint"], EVERY_BASELINE)
        return len(ctx)

    queries()  # fills the project's own cached relations
    before = queries()
    task = Task.objects.get(project=plan["project"])
    for n in range(3):
        own = Calendar.objects.create(name=f"Own {n}")
        resource = Resource.objects.create(name=f"Extra {n}", calendar=own)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.5"))
    assert queries() == before


def test_the_load_grid_puts_work_on_the_weekend(plan: dict[str, Any]) -> None:
    url = f"/api/v1/projects/{plan['project'].pk}/utilization/"
    response = plan["client"].get(url, {"start": str(MONDAY), "end": str(SUNDAY)})
    assert response.status_code == 200, response.data
    days = {r["resource_name"]: set(r["days"]) for r in response.data["resources"]}
    weekend = {str(SATURDAY), str(SUNDAY)}
    assert weekend <= days["Bot"]
    assert not weekend & days["Ada"]


def test_people_load_counts_seven_days_of_booking_and_of_capacity(plan: dict[str, Any]) -> None:
    ids = [plan["project"].pk]
    figures = {}
    for name in ("bot", "ada"):
        week = compute_person_week(ids, MONDAY, plan[name].pk, access=EVERY_BASELINE)
        assert week is not None
        figures[name] = (week["booked_days"], week["capacity_days"])
    assert figures == {"bot": (3.5, 7.0), "ada": (2.5, 5.0)}


def test_work_only_on_a_weekend_over_books_the_always_on_resource(plan: dict[str, Any]) -> None:
    project = plan["project"]
    task = Task.objects.create(
        project=project,
        name="Weekend run",
        duration=2,
        early_start=SATURDAY,
        early_finish=SUNDAY,
    )
    for name in ("bot", "ada"):
        TaskResource.objects.create(task=task, resource=plan[name], units=Decimal("1"))

    load = compute_people_load([project.pk], MONDAY, 1, access=EVERY_BASELINE)
    cells = {p["name"]: p["cells"][0]["load_pct"] for p in load["people"]}
    assert cells == {"Bot": 79, "Ada": 50}  # 5.5 of 7 days, 2.5 of 5

    warnings = _check_overallocation(plan["bot"], str(project.pk), EVERY_BASELINE)
    assert [w["code"] for w in warnings] == ["resource_overallocated"]
    assert str(SATURDAY) in str(warnings[0])
    assert _check_overallocation(plan["ada"], str(project.pk), EVERY_BASELINE) == []

    # The booking check, asked about a 50% booking over the same week.
    booked = {
        name: build_verdict(
            resource=plan[name],
            project=project,
            share_pct=50,
            start=MONDAY,
            end=SUNDAY,
            visible_projects={str(project.pk): project.name},
        )["peak_pct"]
        for name in ("bot", "ada")
    }
    assert booked == {"bot": 150.0, "ada": 50.0}
