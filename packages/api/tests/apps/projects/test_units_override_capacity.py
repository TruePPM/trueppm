"""Every per-project capacity read applies ``ProjectResource.units_override`` (#3574).

The daily engine's own coverage lives in ``test_utilization.py`` and the heat map's in
``test_heatmap.py``. This module covers the surfaces that do *not* go through the
engine and each carried their own copy of the capacity comparison:

  - ``GET projects/<pk>/resource-allocation/`` — the published ``max_units``
  - ``GET projects/<pk>/attention/`` — ``_overallocation_items``
  - ``TaskSerializer.assignee_is_overallocated`` — was a hardcoded ``1.0``
  - ``POST /task-resources/`` — ``_check_overallocation``'s write-time warning
  - ``Sprint`` capacity preflight — ``capacity_summary`` and its batched twin

plus the deliberate exception: ``GET programs/<pk>/resource-contention/`` is
cross-project, has no single project's override to apply, and keeps
``Resource.max_units``.

Each positive case is paired with a negative control at the same load and no
override, so a passing assertion cannot be explained by the load alone.
"""

from __future__ import annotations

from datetime import date, timedelta
from decimal import Decimal
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Program, Project, Sprint, Task, TaskStatus
from trueppm_api.apps.projects.services import capacity_summaries_for_sprints, capacity_summary
from trueppm_api.apps.resources.capacity import EVERY_BASELINE
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def cal(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard", working_days=31, hours_per_day=8.0)


@pytest.fixture
def owner(db: object) -> Any:
    return User.objects.create_user(username="uo_3574", password="pw")


@pytest.fixture
def project(cal: Calendar) -> Project:
    # 2026-03-02 is a Monday.
    return Project.objects.create(name="Atlas", start_date=date(2026, 3, 2), calendar=cal)


@pytest.fixture
def client(owner: Any, project: Project) -> APIClient:
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


def _resource(name: str, *, max_units: str = "1.0", user: Any = None) -> Resource:
    return Resource.objects.create(name=name, max_units=Decimal(max_units), user=user)


def _roster(project: Project, resource: Resource, units_override: str | None) -> ProjectResource:
    return ProjectResource.objects.create(
        project=project,
        resource=resource,
        units_override=Decimal(units_override) if units_override is not None else None,
    )


def _task(
    project: Project,
    *,
    name: str = "T",
    start: date = date(2026, 3, 2),
    days: int = 5,
    status: str = TaskStatus.NOT_STARTED,
    assignee: Any = None,
    wbs: str = "1",
) -> Task:
    return Task.objects.create(
        project=project,
        name=name,
        duration=days,
        early_start=start,
        early_finish=start + timedelta(days=days - 1),
        status=status,
        assignee=assignee,
        wbs_path=wbs,
    )


# ---------------------------------------------------------------------------
# resource-allocation — the published per-project capacity
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestResourceAllocationPublishesEffectiveCapacity:
    """ADR-0031 puts the overallocation verdict in the client, so the capacity this
    endpoint publishes IS the verdict. Publishing the raw default made the client
    contradict the heat map."""

    def url(self, project: Project) -> str:
        return f"/api/v1/projects/{project.pk}/resource-allocation/"

    def test_override_is_published(self, client: APIClient, project: Project) -> None:
        resource = _resource("Ada")
        _roster(project, resource, "0.5")
        TaskResource.objects.create(task=_task(project), resource=resource, units=Decimal("0.5"))

        resp = client.get(self.url(project))
        assert resp.status_code == 200
        assert resp.data["resources"][0]["max_units"] == "0.50"

    def test_no_override_publishes_the_resource_default(
        self, client: APIClient, project: Project
    ) -> None:
        resource = _resource("Ada")
        _roster(project, resource, None)
        TaskResource.objects.create(task=_task(project), resource=resource, units=Decimal("0.5"))

        resp = client.get(self.url(project))
        assert resp.status_code == 200
        assert resp.data["resources"][0]["max_units"] == "1.00"

    def test_zero_override_is_published_as_zero(self, client: APIClient, project: Project) -> None:
        """The truthiness trap: ``units_override or max_units`` would print 1.00."""
        resource = _resource("Ada")
        _roster(project, resource, "0")
        TaskResource.objects.create(task=_task(project), resource=resource, units=Decimal("0.5"))

        resp = client.get(self.url(project))
        assert resp.data["resources"][0]["max_units"] == "0.00"


# ---------------------------------------------------------------------------
# attention feed — _overallocation_items
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestAttentionOverallocationUsesEffectiveCapacity:
    def url(self, project: Project) -> str:
        return f"/api/v1/projects/{project.pk}/attention/"

    def _items(self, client: APIClient, project: Project) -> list[dict[str, Any]]:
        resp = client.get(self.url(project))
        assert resp.status_code == 200
        return [i for i in resp.data["items"] if i["type"] == "overallocation"]

    def test_over_the_override_but_under_the_default_is_flagged(
        self, client: APIClient, project: Project
    ) -> None:
        resource = _resource("Ada")
        _roster(project, resource, "0.5")
        TaskResource.objects.create(task=_task(project), resource=resource, units=Decimal("0.6"))

        items = self._items(client, project)
        assert len(items) == 1
        assert items[0]["task_name"] == "Ada"

    def test_the_same_load_is_silent_without_the_override(
        self, client: APIClient, project: Project
    ) -> None:
        """Negative control — 0.6 against a 1.0 default is not overallocation."""
        resource = _resource("Ada")
        _roster(project, resource, None)
        TaskResource.objects.create(task=_task(project), resource=resource, units=Decimal("0.6"))

        assert self._items(client, project) == []

    def test_an_override_above_the_default_suppresses_a_stale_warning(
        self, client: APIClient, project: Project
    ) -> None:
        """The override widens capacity as well as narrowing it."""
        resource = _resource("Ada")
        _roster(project, resource, "1.5")
        TaskResource.objects.create(task=_task(project), resource=resource, units=Decimal("1.2"))

        assert self._items(client, project) == []


# ---------------------------------------------------------------------------
# assignee_is_overallocated — was a hardcoded 1.0
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestAssigneeIsOverallocatedUsesEffectiveCapacity:
    """The badge is keyed on ``Task.assignee`` (a User); the bridge to a capacity is
    ``Resource.user``. Before #3574 it compared every assignee's committed units
    against a literal 1.0, so it could not agree with any other surface."""

    def _flag(self, client: APIClient, task: Task) -> bool:
        resp = client.get(f"/api/v1/tasks/{task.pk}/")
        assert resp.status_code == 200
        return bool(resp.data["assignee_is_overallocated"])

    def test_over_the_override_but_under_one_is_flagged(
        self, client: APIClient, project: Project, owner: Any
    ) -> None:
        resource = _resource("Ada", user=owner)
        _roster(project, resource, "0.5")
        task = _task(project, assignee=owner)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.6"))

        assert self._flag(client, task) is True

    def test_the_same_load_is_not_flagged_without_the_override(
        self, client: APIClient, project: Project, owner: Any
    ) -> None:
        """Negative control: 0.6 against a 1.0 default is the old hardcoded verdict
        too, so this pins that the fix did not simply flip the default."""
        resource = _resource("Ada", user=owner)
        _roster(project, resource, None)
        task = _task(project, assignee=owner)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.6"))

        assert self._flag(client, task) is False

    def test_a_generous_resource_default_raises_the_bar(
        self, client: APIClient, project: Project, owner: Any
    ) -> None:
        """No roster override, but a 1.5 FTE resource: 1.2 units is within capacity
        and the hardcoded 1.0 called it overallocated."""
        resource = _resource("Ada", max_units="1.5", user=owner)
        task = _task(project, assignee=owner)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("1.2"))

        assert self._flag(client, task) is False

    def test_an_assignee_with_no_resource_row_keeps_the_1_0_default(
        self, client: APIClient, project: Project, owner: Any
    ) -> None:
        """Nothing links this user to a capacity, so full time stands in — exactly
        the population the old hardcoded value was right for. With no Resource row
        there are no tracked units either (#3059): each task counts as one full-time
        assignment, so one is within 1.0 and two overlapping are not."""
        first = _task(project, assignee=owner, name="A", wbs="1")
        assert self._flag(client, first) is False
        _task(project, assignee=owner, name="B", wbs="2")
        assert self._flag(client, first) is True

    def test_an_override_on_another_project_does_not_leak(
        self, client: APIClient, project: Project, cal: Calendar, owner: Any
    ) -> None:
        other = Project.objects.create(name="Other", start_date=date(2026, 3, 2), calendar=cal)
        resource = _resource("Ada", user=owner)
        _roster(other, resource, "0.5")
        task = _task(project, assignee=owner)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.6"))

        assert self._flag(client, task) is False

    def test_retiring_a_rostered_resource_drops_its_load_from_the_flag(
        self, client: APIClient, project: Project, owner: Any
    ) -> None:
        """The roster candidate supplies the capacity; #3572 then removes the load.

        The live half is what pins ``roster_capacity_subq``: 0.6 units against a
        0.5 roster override is over capacity, and only that candidate can produce
        the 0.5. Retiring the catalog row then flips the flag OFF, because #3572
        filters assignments through ``TaskResource.objects.active()`` *before*
        either capacity candidate is consulted.

        This used to assert the opposite (True after the soft-delete), pinning the
        candidates' deliberate asymmetry: the roster candidate does not filter
        soft-deletes while the user-link fallback does. That asymmetry still
        exists in the two subqueries, but it is no longer reachable through this
        endpoint — a retired resource contributes no load for a capacity to be
        compared against. The drawer now agrees with the heat map, the utilization
        view and program contention, which drop the same rows.
        """
        resource = _resource("Ada", user=owner)
        _roster(project, resource, "0.5")
        task = _task(project, assignee=owner)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.6"))

        # Not vacuous: the flag is genuinely on while the resource still counts.
        assert self._flag(client, task) is True

        resource.is_deleted = True
        resource.save(update_fields=["is_deleted"])
        assert self._flag(client, task) is False

    def test_retiring_an_unrostered_resource_drops_its_load_too(
        self, client: APIClient, project: Project, owner: Any
    ) -> None:
        """The same removal on the other capacity candidate.

        No roster row, so the 1.5 can only come from ``resource_capacity_subq``
        (the user-link fallback); 1.6 units is over it. Retiring the resource then
        drops the assignment entirely.

        Pre-#3572 this flipped the other way: the fallback excluded soft-deleted
        resources, so retiring one made the flat 1.0 default apply and turned the
        flag ON. The load is now gone before that choice is reached.
        """
        resource = _resource("Ada", max_units="1.5", user=owner)
        task = _task(project, assignee=owner)
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("1.6"))

        assert self._flag(client, task) is True

        resource.is_deleted = True
        resource.save(update_fields=["is_deleted"])
        assert self._flag(client, task) is False


# ---------------------------------------------------------------------------
# _check_overallocation — the write-time warning
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestAssignmentWarningUsesEffectiveCapacity:
    def _post(self, client: APIClient, task: Task, resource: Resource, units: str) -> Any:
        return client.post(
            "/api/v1/task-resources/",
            {"task": str(task.pk), "resource": str(resource.pk), "units": units},
        )

    def test_warns_over_the_override(self, client: APIClient, project: Project) -> None:
        resource = _resource("Ada")
        _roster(project, resource, "0.5")
        resp = self._post(client, _task(project), resource, "0.6")
        assert resp.status_code == 201
        codes = [w["code"] for w in resp.data["warnings"]]
        assert codes == ["resource_overallocated"]
        # The warning quotes the capacity it judged against; quoting the raw default
        # while judging against the override would be its own contradiction.
        assert "capacity: 50%" in resp.data["warnings"][0]["detail"]

    def test_silent_at_the_same_load_without_the_override(
        self, client: APIClient, project: Project
    ) -> None:
        resource = _resource("Ada")
        _roster(project, resource, None)
        resp = self._post(client, _task(project), resource, "0.6")
        assert resp.status_code == 201
        assert resp.data["warnings"] == []

    def test_an_override_above_the_default_suppresses_the_warning(
        self, client: APIClient, project: Project
    ) -> None:
        resource = _resource("Ada", max_units="1.0")
        _roster(project, resource, "1.5")
        resp = self._post(client, _task(project), resource, "1.2")
        assert resp.status_code == 201
        assert resp.data["warnings"] == []


# ---------------------------------------------------------------------------
# Sprint capacity preflight — capacity_summary and its batched twin
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestSprintCapacityUsesEffectiveCapacity:
    """A sprint belongs to exactly one project, so the per-project override is the
    right capacity for its availability figures."""

    def _sprint(self, project: Project) -> Sprint:
        return Sprint.objects.create(
            project=project,
            name="S1",
            start_date=date(2026, 3, 2),
            finish_date=date(2026, 3, 6),
        )

    def _member(self, summary: dict[str, Any]) -> dict[str, Any]:
        assert len(summary["members"]) == 1
        return dict(summary["members"][0])

    def test_available_hours_follow_the_override(self, project: Project) -> None:
        sprint = self._sprint(project)
        resource = _resource("Ada")
        _roster(project, resource, "0.5")
        task = _task(project, days=5)
        task.sprint = sprint
        task.save(update_fields=["sprint"])
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.5"))

        member = self._member(capacity_summary(sprint, EVERY_BASELINE))
        # 0.5 FTE x 5 working days x 8 h = 20 h, not the 40 h a 1.0 default gives.
        assert member["available_hours"] == 20.0
        assert member["committed_hours"] == 20.0
        assert member["ratio"] == 1.0

    def test_no_override_keeps_the_resource_default(self, project: Project) -> None:
        sprint = self._sprint(project)
        resource = _resource("Ada")
        _roster(project, resource, None)
        task = _task(project, days=5)
        task.sprint = sprint
        task.save(update_fields=["sprint"])
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.5"))

        member = self._member(capacity_summary(sprint, EVERY_BASELINE))
        assert member["available_hours"] == 40.0
        assert member["ratio"] == 0.5

    def test_batched_twin_agrees_with_the_per_sprint_path(self, project: Project) -> None:
        """The #1012 batched path must not diverge — it is the same math or it is a
        second surface that can disagree."""
        sprint = self._sprint(project)
        resource = _resource("Ada")
        _roster(project, resource, "0.5")
        task = _task(project, days=5)
        task.sprint = sprint
        task.save(update_fields=["sprint"])
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.5"))

        batched = capacity_summaries_for_sprints(
            Sprint.objects.filter(pk=sprint.pk), EVERY_BASELINE
        )
        assert batched[sprint.pk] == capacity_summary(sprint, EVERY_BASELINE)
        assert batched[sprint.pk]["members"][0]["available_hours"] == 20.0


class TestCapacityReadsTheComposedCalendar:
    """#3004: the panel counts working days through the same fold as sprint generation,
    so a holiday overlay or inherited calendar cannot make the two disagree."""

    def _generated_sprint(self, project: Project) -> tuple[Sprint, int]:
        from trueppm_api.apps.projects.sprint_cadence import build_cadence

        row = build_cadence(
            project,
            count=1,
            start_date=date(2026, 3, 2),
            length_days=10,
            name_pattern="Sprint {n}",
            first_index=1,
            taken_names=set(),
        )[0]
        sprint = Sprint.objects.create(
            project=project,
            name=row.name,
            start_date=row.start_date,
            finish_date=row.finish_date,
        )
        return sprint, row.working_days

    def _overlay(self, project: Project) -> None:
        from trueppm_api.apps.projects.models import CalendarException, ProjectCalendarLayer

        holidays = Calendar.objects.create(name="Shutdown", working_days=31)
        # Wed 4 - Fri 6 March: inside the generated window.
        CalendarException.objects.create(
            calendar=holidays, exc_start=date(2026, 3, 4), exc_end=date(2026, 3, 6)
        )
        ProjectCalendarLayer.objects.create(project=project, calendar=holidays)

    def test_holiday_overlay_day_count_agrees_with_the_generated_window(
        self, project: Project
    ) -> None:
        self._overlay(project)
        sprint, generated_days = self._generated_sprint(project)
        # The shutdown pushed the finish out past the plain two-week window.
        assert sprint.finish_date > date(2026, 3, 13)

        summary = capacity_summary(sprint, EVERY_BASELINE)
        assert generated_days == 10
        assert summary["working_days"] == generated_days

    def test_batched_path_counts_the_overlay_too(self, project: Project) -> None:
        self._overlay(project)
        sprint, generated_days = self._generated_sprint(project)

        batched = capacity_summaries_for_sprints(
            Sprint.objects.filter(pk=sprint.pk), EVERY_BASELINE
        )
        assert batched[sprint.pk]["working_days"] == generated_days

    def test_committed_overlap_skips_the_holiday(self, project: Project) -> None:
        """Task-window overlap days use the composed calendar as well as the sprint span."""
        self._overlay(project)
        sprint, _ = self._generated_sprint(project)
        resource = _resource("Ada")
        _roster(project, resource, None)
        task = _task(project, days=5)
        task.sprint = sprint
        task.save(update_fields=["sprint"])
        TaskResource.objects.filter(task=task).delete()
        TaskResource.objects.create(task=task, resource=resource, units=Decimal("1.0"))
        Task.objects.filter(pk=task.pk).update(
            early_start=date(2026, 3, 2), early_finish=date(2026, 3, 6)
        )

        member = capacity_summary(sprint, EVERY_BASELINE)["members"][0]
        # Mon 2 - Fri 6 March holds only Mon + Tue as working days (Wed-Fri shut down).
        assert member["committed_hours"] == 16.0

    def test_inherited_program_calendar_is_honored(self, project: Project) -> None:
        """A project with no calendar of its own inherits its program's (ADR-0441)."""
        sat_sun = Calendar.objects.create(name="Six-day", working_days=63, hours_per_day=6.0)
        program = Program.objects.create(name="Prog", calendar=sat_sun)
        Project.objects.filter(pk=project.pk).update(calendar=None, program=program)
        project.refresh_from_db()
        sprint = Sprint.objects.create(
            project=project,
            name="S",
            start_date=date(2026, 3, 2),
            finish_date=date(2026, 3, 8),
        )

        summary = capacity_summary(sprint, EVERY_BASELINE)
        assert summary["working_days"] == 6  # Mon-Sat, not the raw (absent) calendar's 5
        assert summary["hours_per_day"] == 6.0

    def test_inherited_workspace_calendar_is_honored(self, project: Project) -> None:
        """No own or program calendar: the workspace default supplies days and hours."""
        from trueppm_api.apps.workspace.models import Workspace

        ws_cal = Calendar.objects.create(name="WS six-day", working_days=63, hours_per_day=6.0)
        workspace = Workspace.load()
        workspace.calendar = ws_cal
        workspace.save()
        Project.objects.filter(pk=project.pk).update(calendar=None, program=None)
        project.refresh_from_db()
        sprint = Sprint.objects.create(
            project=project,
            name="S",
            start_date=date(2026, 3, 2),
            finish_date=date(2026, 3, 8),
        )

        summary = capacity_summary(sprint, EVERY_BASELINE)
        assert summary["working_days"] == 6
        assert summary["hours_per_day"] == 6.0


# ---------------------------------------------------------------------------
# The deliberate exception: cross-project reads keep Resource.max_units
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestCrossProjectContentionKeepsTheResourceDefault:
    """A per-project override is a slice of one person's time, not a statement about
    their total capacity, and the slices are not additive — so the program-scoped
    contention span states the whole person. Pinned so the ruling is visible in the
    suite rather than only in a docstring."""

    def test_contention_publishes_the_resource_default(
        self, client: APIClient, owner: Any, cal: Calendar, project: Project
    ) -> None:
        program = Program.objects.create(name="Prog", code="PRG")
        project.program = program
        project.save(update_fields=["program"])
        ProgramMembership.objects.create(program=program, user=owner, role=Role.SCHEDULER)

        resource = _resource("Ada")
        _roster(project, resource, "0.5")
        TaskResource.objects.create(task=_task(project), resource=resource, units=Decimal("0.5"))

        resp = client.get(f"/api/v1/programs/{program.pk}/resource-contention/")
        assert resp.status_code == 200
        assert resp.data["resources"][0]["max_units"] == "1.00"


# ---------------------------------------------------------------------------
# Query-count guards — the whole design of #3574 is "one roster query, not N"
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestCapacityResolutionIsNotPerRow:
    """These assert the count is FLAT as the input grows, not that it equals some
    number: a fixed expectation would pass a per-row lookup at n=1."""

    def test_daily_engine_roster_query_does_not_scale_with_assignments(
        self, project: Project, cal: Calendar
    ) -> None:
        from trueppm_api.apps.projects.utilization import compute_utilization

        one = _resource("Solo")
        _roster(project, one, "0.5")
        TaskResource.objects.create(
            task=_task(project, name="A", wbs="1"), resource=one, units=Decimal("0.5")
        )
        with CaptureQueriesContext(connection) as captured:
            compute_utilization(project, date(2026, 3, 2), date(2026, 3, 6))
        baseline = len(captured)

        for i in range(2, 7):
            extra = _resource(f"Extra {i}")
            _roster(project, extra, "0.5")
            TaskResource.objects.create(
                task=_task(project, name=f"T{i}", wbs=str(i)),
                resource=extra,
                units=Decimal("0.5"),
            )
        with CaptureQueriesContext(connection) as grown:
            compute_utilization(project, date(2026, 3, 2), date(2026, 3, 6))
        assert len(grown) == baseline

    def test_batched_sprint_capacity_does_not_query_per_sprint(
        self, project: Project, cal: Calendar
    ) -> None:
        """The #1012 guard. `capacity_summaries_for_sprints` exists so many sprints
        cost one TaskResource query; threading the override must not add one each.

        Sprints are passed with ``project__calendar`` select_related, which is the
        contract the function's own docstring states — without it the per-sprint
        calendar read is a caller-side N+1 that predates this change and would mask
        the thing being measured.
        """
        resource = _resource("Ada")
        _roster(project, resource, "0.5")

        def _sprint(n: int) -> Sprint:
            sprint = Sprint.objects.create(
                project=project,
                name=f"S{n}",
                start_date=date(2026, 3, 2),
                finish_date=date(2026, 3, 6),
            )
            task = _task(project, name=f"T{n}", wbs=str(n))
            task.sprint = sprint
            task.save(update_fields=["sprint"])
            TaskResource.objects.create(task=task, resource=resource, units=Decimal("0.5"))
            return sprint

        first = _sprint(1)
        # The composed-calendar fold reads the workspace singleton, and its very
        # first read in a fresh test DB INSERTs that row (#3004). Warm it so the
        # baseline measures steady state, not the one-off create.
        capacity_summaries_for_sprints(
            Sprint.objects.select_related("project__calendar").filter(pk=first.pk),
            EVERY_BASELINE,
        )
        with CaptureQueriesContext(connection) as captured:
            capacity_summaries_for_sprints(
                Sprint.objects.select_related("project__calendar").filter(pk=first.pk),
                EVERY_BASELINE,
            )
        baseline = len(captured)

        for n in range(2, 6):
            _sprint(n)
        with CaptureQueriesContext(connection) as grown:
            capacity_summaries_for_sprints(
                Sprint.objects.select_related("project__calendar"), EVERY_BASELINE
            )
        assert len(grown) == baseline
