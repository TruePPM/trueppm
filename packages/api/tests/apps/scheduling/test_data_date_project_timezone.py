"""The default data date is today on the project's wall clock, not the server's (#5189).

A project with no ``status_date`` is floored at "today" by CPM and Monte Carlo alike.
With ``TIME_ZONE = "UTC"`` that used to be the UTC date, so a project in New York was
floored at tomorrow for its whole local evening, and one in Auckland at yesterday for
part of its morning. Both engines now resolve through ``resolve_cpm_status_date`` ->
``project_today``, which reads the project's zone (then the workspace's, then the
server's).

Every test pins the clock with ``django.utils.timezone.now`` (which ``localdate``
reads), on *both* sides of a UTC midnight, so a wrong zone shows up as an off-by-one
date rather than passing by the luck of the hour the suite ran at.
"""

from __future__ import annotations

from datetime import UTC, date, datetime

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.utils import timezone as dj_timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task
from trueppm_api.apps.scheduling.services import project_today, resolve_cpm_status_date
from trueppm_api.apps.workspace.models import Workspace

User = get_user_model()

#: 23:30 UTC on 9 March and 00:30 UTC on 10 March 2026 — the two sides of one UTC
#: midnight. New York is UTC-4 (DST began 8 March), Auckland UTC+13 (NZDT).
BEFORE_UTC_MIDNIGHT = datetime(2026, 3, 9, 23, 30, tzinfo=UTC)
AFTER_UTC_MIDNIGHT = datetime(2026, 3, 10, 0, 30, tzinfo=UTC)


def _pin_now(monkeypatch: pytest.MonkeyPatch, instant: datetime) -> None:
    monkeypatch.setattr(dj_timezone, "now", lambda: instant)


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


def _project(calendar: Calendar, tz: str) -> Project:
    return Project.objects.create(
        name=f"TZ {tz or 'unset'}", start_date=date(2026, 1, 5), calendar=calendar, timezone=tz
    )


@pytest.mark.django_db
class TestProjectToday:
    @pytest.mark.parametrize(
        ("tz", "instant", "expected"),
        [
            # UTC project: the date flips at UTC midnight.
            ("UTC", BEFORE_UTC_MIDNIGHT, date(2026, 3, 9)),
            ("UTC", AFTER_UTC_MIDNIGHT, date(2026, 3, 10)),
            # New York: still the evening of the 9th on both sides.
            ("America/New_York", BEFORE_UTC_MIDNIGHT, date(2026, 3, 9)),
            ("America/New_York", AFTER_UTC_MIDNIGHT, date(2026, 3, 9)),
            # Auckland: already the morning of the 10th on both sides.
            ("Pacific/Auckland", BEFORE_UTC_MIDNIGHT, date(2026, 3, 10)),
            ("Pacific/Auckland", AFTER_UTC_MIDNIGHT, date(2026, 3, 10)),
        ],
    )
    def test_today_is_read_on_the_projects_wall_clock(
        self,
        monkeypatch: pytest.MonkeyPatch,
        calendar: Calendar,
        tz: str,
        instant: datetime,
        expected: date,
    ) -> None:
        _pin_now(monkeypatch, instant)
        assert project_today(_project(calendar, tz)) == expected

    def test_unset_project_zone_falls_back_to_the_workspace(
        self, monkeypatch: pytest.MonkeyPatch, calendar: Calendar
    ) -> None:
        Workspace.objects.update_or_create(
            singleton_key=1, defaults={"timezone": "America/New_York"}
        )
        _pin_now(monkeypatch, AFTER_UTC_MIDNIGHT)
        assert project_today(_project(calendar, "")) == date(2026, 3, 9)

    def test_unparseable_project_zone_walks_to_the_next_tier(
        self, monkeypatch: pytest.MonkeyPatch, calendar: Calendar
    ) -> None:
        Workspace.objects.update_or_create(
            singleton_key=1, defaults={"timezone": "Pacific/Auckland"}
        )
        _pin_now(monkeypatch, BEFORE_UTC_MIDNIGHT)
        assert project_today(_project(calendar, "Not/AZone")) == date(2026, 3, 10)

    def test_an_explicit_status_date_wins_over_today(
        self, monkeypatch: pytest.MonkeyPatch, calendar: Calendar
    ) -> None:
        _pin_now(monkeypatch, AFTER_UTC_MIDNIGHT)
        project = _project(calendar, "America/New_York")
        project.status_date = date(2026, 2, 1)
        assert resolve_cpm_status_date(project) == date(2026, 2, 1)
        project.status_date = None
        assert resolve_cpm_status_date(project) == date(2026, 3, 9)


@pytest.mark.django_db
class TestEnginesShareTheProjectDataDate:
    """The CPM and Monte Carlo halves of the what-if ``current`` block, and a real
    Monte Carlo run, all report the project-local date."""

    @pytest.fixture(autouse=True)
    def _clear_cache(self) -> None:
        cache.clear()

    @pytest.fixture
    def ny_project(self, calendar: Calendar) -> Project:
        project = _project(calendar, "America/New_York")
        Task.objects.create(
            project=project,
            name="T1",
            duration=5,
            optimistic_duration=3,
            most_likely_duration=5,
            pessimistic_duration=10,
        )
        return project

    @pytest.fixture
    def client_for(self, ny_project: Project) -> APIClient:
        admin = User.objects.create_user(username="tz_admin", password="pw")
        ProjectMembership.objects.create(project=ny_project, user=admin, role=Role.ADMIN)
        c = APIClient()
        c.force_authenticate(user=admin)
        return c

    @pytest.mark.parametrize("instant", [BEFORE_UTC_MIDNIGHT, AFTER_UTC_MIDNIGHT])
    def test_monte_carlo_run_floors_at_the_local_date(
        self,
        monkeypatch: pytest.MonkeyPatch,
        ny_project: Project,
        client_for: APIClient,
        instant: datetime,
    ) -> None:
        _pin_now(monkeypatch, instant)
        res = client_for.post(
            f"/api/v1/projects/{ny_project.pk}/monte-carlo/", {"n_simulations": 100}, format="json"
        )
        assert res.status_code == 200, res.data
        assert res.data["status_date"] == "2026-03-09"

    @pytest.mark.parametrize("instant", [BEFORE_UTC_MIDNIGHT, AFTER_UTC_MIDNIGHT])
    def test_whatif_cpm_and_mc_report_the_same_local_date(
        self,
        monkeypatch: pytest.MonkeyPatch,
        ny_project: Project,
        client_for: APIClient,
        instant: datetime,
    ) -> None:
        _pin_now(monkeypatch, instant)
        task = ny_project.tasks.get()
        res = client_for.get(
            f"/api/v1/projects/{ny_project.pk}/monte-carlo/whatif/",
            {"task_id": str(task.pk), "duration_delta": 2, "n_simulations": 100},
        )
        assert res.status_code == 200, res.data
        assert res.data["cpm_status_date"] == "2026-03-09"
        assert res.data["mc_status_date"] == "2026-03-09"
