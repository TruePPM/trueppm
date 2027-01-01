"""Team tab bookings in People load and the hire what-if (#5669, ADR-1500 decision 13).

Each project counts the larger of a person's booked share and assigned units each day.
The per-project reads (utilization, team utilization) still count task units only.
"""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, CalendarException, Project, Task
from trueppm_api.apps.projects.utilization import (
    aggregate_utilization_weekly,
    compute_people_load,
    compute_team_utilization,
    compute_utilization,
)
from trueppm_api.apps.resources.allocation import build_roster_load, build_verdict
from trueppm_api.apps.resources.capacity import EVERY_BASELINE
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

User = get_user_model()
pytestmark = pytest.mark.django_db

MONDAY = date(2026, 3, 2)
FRIDAY = MONDAY + timedelta(days=4)
URL = "/api/v1/me/people-load/"


@pytest.fixture
def cal() -> Calendar:
    return Calendar.objects.create(name="Std", working_days=31, hours_per_day=8.0)


@pytest.fixture
def viewer() -> Any:
    return User.objects.create_user(username="rm", password="pw")


@pytest.fixture
def client(viewer: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=viewer)
    return c


def _project(
    name: str, cal: Calendar | None, viewer: Any, role: int | None = Role.SCHEDULER, **kw: Any
) -> Project:
    project = Project.objects.create(name=name, start_date=MONDAY, calendar=cal, **kw)
    if role is not None:
        ProjectMembership.objects.create(project=project, user=viewer, role=role)
    return project


def _book(
    project: Project, resource: Resource, share: int, start: date = MONDAY, end: date = FRIDAY
) -> ProjectResource:
    return ProjectResource.objects.create(
        project=project, resource=resource, share_pct=share, share_start=start, share_end=end
    )


def _assign(
    project: Project, resource: Resource, units: str, start: date = MONDAY, end: date = FRIDAY
) -> Task:
    task = Task.objects.create(
        project=project, name="T", duration=5, early_start=start, early_finish=end
    )
    TaskResource.objects.create(task=task, resource=resource, units=units)
    return task


def _cells(client: APIClient, name: str = "Ana", **params: Any) -> list[dict[str, Any]]:
    body = client.get(URL, {"week_start": MONDAY.isoformat(), "weeks": 2, **params}).json()
    return next(p for p in body["people"] if p["name"] == name)["cells"]


def _ana(cal: Calendar | None, **kw: Any) -> Resource:
    return Resource.objects.create(name="Ana", calendar=cal, **{"max_units": "1.0", **kw})


class TestGrid:
    def test_a_booking_with_no_task_is_load_and_is_marked(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        _book(_project("A", cal, viewer), _ana(cal), 60)

        booked, after = _cells(client)

        assert (booked["load_pct"], booked["overallocated"]) == (60, False)
        assert booked["includes_booking"] and booked["booking_only"]
        assert booked["busiest_day_over"] is False
        assert after["load_pct"] == 0
        assert not (after["includes_booking"] or after["booking_only"])

    @pytest.mark.parametrize(
        ("units", "load", "includes", "only"),
        [("0.4", 60, True, False), ("0.6", 60, False, False), ("0.9", 90, False, False)],
    )
    def test_tasks_use_up_a_booking_and_do_not_stack_on_it(
        self,
        client: APIClient,
        viewer: Any,
        cal: Calendar,
        units: str,
        load: int,
        includes: bool,
        only: bool,
    ) -> None:
        project, ana = _project("A", cal, viewer), _ana(cal)
        _book(project, ana, 60)
        _assign(project, ana, units)

        cell = _cells(client)[0]

        assert cell["load_pct"] == load
        assert (cell["includes_booking"], cell["booking_only"]) == (includes, only)

    def test_the_larger_is_taken_per_project_and_per_day(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        a, b, ana = _project("A", cal, viewer), _project("B", cal, viewer), _ana(cal)
        _book(a, ana, 50)
        # Monday and Tuesday at 100% on A, and B's tasks never use up A's booking.
        _assign(a, ana, "1.0", MONDAY, MONDAY + timedelta(days=1))
        _assign(b, ana, "0.2")

        # A: 2 x 1.0 + 3 x 0.5 = 3.5 days. B: 5 x 0.2 = 1 day. 4.5 of 5.
        assert _cells(client)[0]["load_pct"] == 90

    def test_hidden_projects_leave_no_booking_behind(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        ana = _ana(cal)
        _project("Seen", cal, viewer).resource_pool.create(resource=ana)
        for name, role, kw in (
            ("No role", None, {}),
            ("Member", Role.MEMBER, {}),
            ("Withheld", Role.ADMIN, {}),
            ("Draft", Role.SCHEDULER, {"lifecycle": "draft"}),
        ):
            project = _project(name, cal, viewer, role, **kw)
            _book(project, ana, 90)
            _book(project, Resource.objects.create(name=f"Only {name}", calendar=cal), 90)

        response = client.get(URL, {"week_start": MONDAY.isoformat(), "weeks": 1})

        (person,) = response.json()["people"]
        assert (person["name"], person["project_count"]) == ("Ana", 0)
        cell = person["cells"][0]
        assert cell["load_pct"] == 0
        assert not (cell["includes_booking"] or cell["busiest_day_over"])
        week = client.get(f"{URL}{ana.pk}/", {"week_start": MONDAY.isoformat()})
        assert week.json()["projects"] == []
        for text in (response.content.decode(), week.content.decode()):
            assert not any(n in text for n in ("No role", "Member", "Withheld", "Draft"))

    def test_query_count_does_not_grow_with_people_or_projects(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        def add(n: int) -> None:
            project = _project(f"P{n}", cal, viewer)
            for i in range(3):
                own = Calendar.objects.create(name=f"C{n}{i}", working_days=31, hours_per_day=8)
                person = Resource.objects.create(name=f"R{n}{i}", calendar=own)
                _book(project, person, 50)
                _assign(project, person, "0.2")

        def count(url: str) -> int:
            with CaptureQueriesContext(
                connection,
            ) as ctx:
                assert client.get(url, {"week_start": MONDAY.isoformat()}).status_code == 200
            return len(ctx)

        add(0)
        week = f"{URL}{Resource.objects.get(name='R00').pk}/"
        count(URL)  # warm any per-process cache
        before = (count(URL), count(week))
        for n in range(1, 4):
            add(n)
        assert (count(URL), count(week)) == before


class TestBusiestDay:
    def _verdict(self, ana: Resource, project: Project, start: date, end: date, share: int) -> dict:
        return build_verdict(
            resource=ana,
            project=project,
            share_pct=share,
            start=start,
            end=end,
            visible_projects={str(p.pk): p.name for p in Project.objects.all()},
        )

    def test_a_week_over_on_one_day_is_marked_while_its_average_is_under(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        a, b, ana = _project("A", cal, viewer), _project("B", cal, viewer), _ana(cal)
        _book(a, ana, 80)
        _assign(b, ana, "0.5", MONDAY, MONDAY)

        assert self._verdict(ana, a, MONDAY, FRIDAY, 80)["weeks"][0]["over"]
        cell = _cells(client)[0]
        assert (cell["load_pct"], cell["overallocated"]) == (90, False)
        assert cell["busiest_day_over"] is True

    def test_exactly_full_is_not_over(self, client: APIClient, viewer: Any, cal: Calendar) -> None:
        a, b, ana = _project("A", cal, viewer), _project("B", cal, viewer), _ana(cal)
        _book(a, ana, 50)
        _assign(b, ana, "0.5", MONDAY, MONDAY)
        assert _cells(client)[0]["busiest_day_over"] is False

    def test_a_holiday_on_the_projects_calendar_counts_as_the_check_counts_it(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        """No calendar of their own: the check charges the project's holiday as time off."""
        CalendarException.objects.create(calendar=cal, exc_start=FRIDAY, exc_end=FRIDAY)
        a, ana = _project("A", cal, viewer), _ana(None)
        row = _book(a, ana, 90)

        (roster,) = build_roster_load(
            rows=[row],
            project=a,
            start=MONDAY,
            end=MONDAY + timedelta(days=6),
            visible_projects={str(a.pk): a.name},
            assessable={str(ana.pk)},
        )
        assert roster["over"]
        cell = _cells(client)[0]
        assert cell["load_pct"] == 72
        assert cell["busiest_day_over"] is True

    def test_a_booking_over_part_of_a_week_is_judged_on_its_own_days(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        """Booked Thursday and Friday with Friday off: half of the days judged are off."""
        CalendarException.objects.create(calendar=cal, exc_start=FRIDAY, exc_end=FRIDAY)
        a, ana = _project("A", cal, viewer), _ana(cal)
        thursday = MONDAY + timedelta(days=3)
        _book(a, ana, 60, thursday, FRIDAY)

        assert self._verdict(ana, a, thursday, FRIDAY, 60)["weeks"][0]["over"]
        cell = _cells(client)[0]
        assert cell["load_pct"] == 15
        assert cell["busiest_day_over"] is True


class TestWeekList:
    def test_the_booking_is_listed_and_the_parts_add_up(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        a, b, ana = _project("A", cal, viewer), _project("B", cal, viewer), _ana(cal)
        last = MONDAY + timedelta(weeks=3)
        _book(a, ana, 60, MONDAY - timedelta(weeks=1), last)
        _assign(a, ana, "0.2")
        _book(b, ana, 40, MONDAY, MONDAY)

        body = client.get(f"{URL}{ana.pk}/", {"week_start": MONDAY.isoformat()}).json()

        first, second = body["projects"]
        assert first["booking"] == {
            "share_pct": 60,
            "start": (MONDAY - timedelta(weeks=1)).isoformat(),
            "end": last.isoformat(),
            "added_days": 2.0,
        }
        assert (first["booked_days"], first["task_count"]) == (3.0, 1)
        assert (second["booked_days"], second["task_count"], second["tasks"]) == (0.4, 0, [])
        assert body["booked_days"] == 3.4
        assert body["cell"] == _cells(client)[0]
        assert body["cell"]["load_pct"] == 68

    def test_a_used_up_booking_adds_nothing_and_an_absent_one_is_null(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        a, b, ana = _project("A", cal, viewer), _project("B", cal, viewer), _ana(cal)
        _book(a, ana, 50)
        _assign(a, ana, "0.5")
        _assign(b, ana, "0.1")

        body = client.get(f"{URL}{ana.pk}/", {"week_start": MONDAY.isoformat()}).json()

        by_name = {p["name"]: p for p in body["projects"]}
        assert by_name["A"]["booking"]["added_days"] == 0
        assert by_name["A"]["booked_days"] == 2.5
        assert by_name["B"]["booking"] is None


class TestHireWhatIf:
    def test_a_booking_is_overflow_the_hire_can_take(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        from trueppm_api.apps.scheduling.services import project_today

        today = project_today(None)
        monday = today - timedelta(days=today.weekday())
        a, ana = _project("A", cal, viewer), _ana(cal, job_role="Engineer")
        _book(a, ana, 150, monday, monday + timedelta(weeks=2, days=4))

        body = client.get(
            "/api/v1/me/capacity-what-if/",
            {"start": (monday + timedelta(weeks=1)).isoformat(), "ramp_weeks": 0},
        ).json()

        grid = client.get(URL, {"week_start": monday.isoformat(), "weeks": 13}).json()["people"]
        assert body["before"] == grid
        before, after = body["before"][0]["cells"], body["after"][0]["cells"]
        assert [c["load_pct"] for c in before[:4]] == [150, 150, 150, 0]
        assert [c["load_pct"] for c in after[:4]] == [150, 100, 100, 0]
        assert all(c["booking_only"] for c in after[:3])
        # Untouched weeks keep the verdict; the model cannot say which day work leaves.
        assert [c["busiest_day_over"] for c in after[:4]] == [True, None, None, False]


def test_project_reads_still_count_task_units_only(viewer: Any, cal: Calendar) -> None:
    project, ana = _project("A", cal, viewer), _ana(cal)
    _book(project, ana, 80)
    assert compute_utilization(project, MONDAY, FRIDAY)["resources"] == []
    assert aggregate_utilization_weekly(project, MONDAY, 1)["resources"] == []
    team = compute_team_utilization(project, MONDAY, FRIDAY, EVERY_BASELINE)
    assert team == {"pct": 0.0, "reason": None}
    _assign(project, ana, "0.3")
    assert aggregate_utilization_weekly(project, MONDAY, 1)["resources"][0]["util"] == [30]
    load = compute_people_load([project.pk], MONDAY, 1, access=EVERY_BASELINE)
    assert load["people"][0]["cells"][0]["load_pct"] == 80
