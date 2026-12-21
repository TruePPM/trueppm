"""The workspace availability baseline is the over-allocation denominator (#5113).

ADR-1686's rule, asserted on every read that divides by a capacity: the smaller of the
base capacity (roster override, else ``Resource.max_units``) and the member's baseline,
on the days the baseline covers. The figures are chosen so the baseline decides the
verdict: 0.6 booked is fine against 1.0 and over against 0.5.
"""

from __future__ import annotations

import itertools
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Program, Project, Sprint, Task, TaskStatus
from trueppm_api.apps.projects.services import capacity_check, capacity_summary
from trueppm_api.apps.projects.utilization import (
    Allocation,
    compute_people_load,
    compute_team_utilization,
    worst_capacity_breach,
)
from trueppm_api.apps.resources.capacity import (
    AvailabilityBaseline,
    CapacityProfile,
    member_baselines,
    projects_effective_units,
    resolve_capacity,
)
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership

User = get_user_model()

MONDAY, FRIDAY = date(2026, 3, 2), date(2026, 3, 6)
WEEK2, WEEK2_END = date(2026, 3, 9), date(2026, 3, 13)
WINDOW = {"start": MONDAY.isoformat(), "end": WEEK2_END.isoformat()}
MON_FRI = 31
HALF = ("0.50", "member_availability")
FULL = ("1.00", "resource_default")


def _profile(
    base: str, percent: int | None, start: date | None = None, end: date | None = None
) -> CapacityProfile:
    baseline = None if percent is None else AvailabilityBaseline(Decimal(percent) / 100, start, end)
    return CapacityProfile(resolve_capacity(None, Decimal(base)), baseline)


class TestRule:
    @pytest.mark.parametrize(
        ("override", "max_units", "percent", "expected"),
        [
            (None, "1.0", 80, ("0.80", "member_availability")),
            # Both say "part-time at 60%". A product would call it 36%.
            (None, "0.6", 60, ("0.60", "resource_default")),
            (None, "0.5", 80, ("0.50", "resource_default")),
            ("0.5", "1.0", 80, ("0.50", "project_override")),
            ("0.9", "1.0", 80, ("0.80", "member_availability")),
            ("0", "1.0", 80, ("0.00", "project_override")),
            (None, "1.0", 0, ("0.00", "member_availability")),
        ],
    )
    def test_the_smaller_figure_wins_and_names_its_source(
        self, override: str | None, max_units: str, percent: int, expected: tuple[str, str]
    ) -> None:
        profile = CapacityProfile(
            resolve_capacity(None if override is None else Decimal(override), Decimal(max_units)),
            AvailabilityBaseline(Decimal(percent) / 100),
        )
        units, source = profile.on(MONDAY)
        assert (f"{units:.2f}", source.value) == expected

    def test_bounds_are_inclusive_and_periods_cover_every_day_once(self) -> None:
        profile = _profile("1.0", 50, MONDAY, FRIDAY)
        day = timedelta(days=1)
        assert [profile.on(d).units for d in (MONDAY - day, MONDAY, FRIDAY, FRIDAY + day)] == [
            Decimal("1.0"),
            Decimal("0.5"),
            Decimal("0.5"),
            Decimal("1.0"),
        ]
        periods = profile.periods()
        assert (periods[0].start, periods[-1].end) == (None, None)
        for before, after in itertools.pairwise(periods):
            assert before.end is not None
            assert after.start == before.end + day

    @pytest.mark.parametrize("bounds", [(MONDAY, None), (None, FRIDAY), (None, None)])
    def test_open_bounds(self, bounds: tuple[date | None, date | None]) -> None:
        profile = _profile("1.0", 50, *bounds)
        assert profile.on(MONDAY).units == Decimal("0.5")
        assert len(profile.periods()) == 1 + sum(b is not None for b in bounds)


class TestWorstBreach:
    def test_a_quieter_day_inside_the_baseline_beats_the_busiest_day_outside(self) -> None:
        breach = worst_capacity_breach(
            [
                Allocation(Decimal("0.9"), MONDAY, FRIDAY),
                Allocation(Decimal("0.6"), WEEK2, WEEK2_END),
            ],
            MON_FRI,
            [],
            _profile("1.0", 50, WEEK2, None),
        )
        assert breach is not None
        assert (breach.peak, breach.day) == (Decimal("0.6"), WEEK2)
        assert breach.capacity.source.value == "member_availability"

    def test_a_span_that_started_earlier_is_judged_from_the_day_the_baseline_starts(self) -> None:
        breach = worst_capacity_breach(
            [Allocation(Decimal("0.6"), MONDAY, WEEK2_END)],
            MON_FRI,
            [],
            _profile("1.0", 50, date(2026, 3, 11), None),
        )
        assert breach is not None
        assert breach.day == date(2026, 3, 11)

    def test_a_baseline_covering_only_the_weekend_of_a_span_is_not_a_breach(self) -> None:
        saturday = date(2026, 3, 7)
        profile = _profile("1.0", 50, saturday, saturday + timedelta(days=1))
        span = [Allocation(Decimal("0.6"), MONDAY, WEEK2_END)]
        assert worst_capacity_breach(span, MON_FRI, [], profile) is None

    @pytest.mark.parametrize(("ends_in_days", "over"), [(-1, False), (0, True), (30, True)])
    def test_undated_work_answers_only_to_a_baseline_that_has_not_ended(
        self, ends_in_days: int, over: bool
    ) -> None:
        profile = _profile("1.0", 50, None, timezone.localdate() + timedelta(days=ends_in_days))
        breach = worst_capacity_breach(
            [Allocation(Decimal("0.6"), None, None)], MON_FRI, [], profile
        )
        assert (breach is not None) is over


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Std", working_days=MON_FRI, hours_per_day=8.0)
    program = Program.objects.create(name="Prog", code="PRG")
    return Project.objects.create(name="Atlas", start_date=MONDAY, calendar=cal, program=program)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="rm_5113", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    ProgramMembership.objects.create(program=project.program, user=user, role=Role.SCHEDULER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _baseline(user: Any, percent: int, start: date | None = None, end: date | None = None) -> None:
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(),
        user=user,
        availability_percent=percent,
        availability_effective_from=start,
        availability_effective_to=end,
        availability_notes="Parental leave",
    )


def _person(project: Project, name: str, *, rostered: bool = True) -> Resource:
    user = User.objects.create_user(username=name.lower(), password="pw")
    resource = Resource.objects.create(name=name, user=user)
    if rostered:
        ProjectResource.objects.create(project=project, resource=resource)
    return resource


def _load(
    project: Project,
    resource: Resource,
    units: str = "0.6",
    start: date | None = MONDAY,
    end: date | None = FRIDAY,
    **fields: Any,
) -> Task:
    task = Task.objects.create(
        project=project,
        name=f"work-{resource.name}",
        status=TaskStatus.IN_PROGRESS,
        early_start=start,
        early_finish=end,
        duration=5,
        **fields,
    )
    TaskResource.objects.create(task=task, resource=resource, units=Decimal(units))
    return task


@pytest.fixture
def eve(project: Project) -> Resource:
    """Available at 50%, always. 0.6 on this project is over, and only the baseline says so."""
    person = _person(project, "Eve")
    _baseline(person.user, 50)
    return person


@pytest.fixture
def finn(project: Project) -> Resource:
    """Available at 50% from the second week on."""
    person = _person(project, "Finn")
    _baseline(person.user, 50, WEEK2)
    return person


def _get(client: APIClient, path: str, **params: str) -> Any:
    resp = client.get(f"/api/v1/{path}", params)
    assert resp.status_code == 200, resp.content
    return resp.json()


@pytest.mark.django_db
class TestEveryRead:
    def test_utilization(self, client: APIClient, project: Project, eve: Resource) -> None:
        _load(project, eve)
        (row,) = _get(client, f"projects/{project.pk}/utilization/", **WINDOW)["resources"]
        assert (row["max_units"], row["max_units_source"]) == HALF
        day = row["days"][MONDAY.isoformat()]
        assert (day["capacity_hours"], day["load_pct"], day["overallocated"]) == (4.0, 120.0, True)

    def test_utilization_capacity_changes_on_the_day_the_baseline_starts(
        self, client: APIClient, project: Project, finn: Resource
    ) -> None:
        _load(project, finn, end=WEEK2_END)
        (row,) = _get(client, f"projects/{project.pk}/utilization/", **WINDOW)["resources"]
        # One figure for the window is its lowest day; the verdict is per day.
        assert (row["max_units"], row["max_units_source"]) == HALF
        verdicts = {
            day: (row["days"][day.isoformat()]["capacity_hours"], over)
            for day in (FRIDAY, WEEK2)
            for over in (row["days"][day.isoformat()]["overallocated"],)
        }
        assert verdicts == {FRIDAY: (8.0, False), WEEK2: (4.0, True)}

    def test_heatmap_sums_capacity_day_by_day(self, client: APIClient, project: Project) -> None:
        person = _person(project, "Mid")
        _baseline(person.user, 50, date(2026, 3, 4))  # Wednesday
        _load(project, person, end=WEEK2_END)
        path = f"projects/{project.pk}/resources/heatmap/"
        (row,) = _get(client, path, weeks="4", start=WINDOW["start"])["resources"]
        # Week 1: two days at 8 h and three at 4 h.
        assert row["util_capacity_hours"][:2] == [28.0, 20.0]
        assert row["util"][:2] == [86, 120]

    def test_team_utilization_counts_an_idle_persons_baseline(
        self, project: Project, eve: Resource
    ) -> None:
        busy = _person(project, "Gus")
        _load(project, busy, "0.75")
        # 30 h booked against 40 h (Gus) + 20 h (Eve, idle at 50%).
        assert compute_team_utilization(project, MONDAY, FRIDAY)["pct"] == 50.0

    @pytest.mark.parametrize("rostered", [True, False])
    def test_resource_allocation_publishes_the_periods_a_client_needs(
        self, client: APIClient, project: Project, rostered: bool
    ) -> None:
        person = _person(project, "Hana", rostered=rostered)
        _baseline(person.user, 50, WEEK2, WEEK2_END)
        _load(project, person)
        rows = _get(client, f"projects/{project.pk}/resource-allocation/", **WINDOW)["resources"]
        assert (rows[0]["max_units"], rows[0]["max_units_source"]) == HALF
        assert [tuple(p.values()) for p in rows[0]["capacity_periods"]] == [
            (None, "2026-03-08", *FULL),
            ("2026-03-09", "2026-03-13", *HALF),
            ("2026-03-14", None, *FULL),
        ]

    def test_program_contention_caps_the_persons_own_capacity(
        self, client: APIClient, project: Project, eve: Resource
    ) -> None:
        ProjectResource.objects.filter(resource=eve).update(units_override=Decimal("0.25"))
        _load(project, eve)
        path = f"programs/{project.program_id}/resource-contention/"
        (row,) = _get(client, path, **WINDOW)["resources"]
        assert (row["max_units"], row["max_units_source"]) == HALF
        assert row["capacity_periods"] == [
            {"start": None, "end": None, "max_units": HALF[0], "max_units_source": HALF[1]}
        ]

    def test_attention(self, client: APIClient, project: Project, finn: Resource) -> None:
        _load(project, finn, "0.9")
        items = _get(client, f"projects/{project.pk}/attention/")["items"]
        assert [i for i in items if i["type"] == "overallocation"] == []
        _load(project, finn, start=WEEK2, end=WEEK2_END)
        items = _get(client, f"projects/{project.pk}/attention/")["items"]
        (item,) = [i for i in items if i["type"] == "overallocation"]
        assert (item["max_units"], item["max_units_source"]) == HALF
        assert (item["peak_units"], item["peak_date"]) == ("0.60", WEEK2.isoformat())

    def test_assignment_warning(self, client: APIClient, project: Project, eve: Resource) -> None:
        task = _load(project, Resource.objects.create(name="Other"), "0.1")
        resp = client.post(
            "/api/v1/task-resources/",
            {"task": str(task.pk), "resource": str(eve.pk), "units": "0.6"},
        )
        assert resp.status_code == 201, resp.content
        (warning,) = resp.json()["warnings"]
        assert (warning["max_units"], warning["max_units_source"]) == HALF
        assert "(capacity: 50%)" in warning["detail"]

    def test_sprint_capacity_is_summed_across_a_mid_sprint_start(
        self, project: Project, finn: Resource
    ) -> None:
        sprint = Sprint.objects.create(
            project=project, name="S1", start_date=MONDAY, finish_date=WEEK2_END
        )
        _load(project, finn, "0.8", end=WEEK2_END, sprint=sprint)
        (member,) = capacity_summary(sprint)["members"]
        # 5 days x 8 h + 5 days x 4 h, against 0.8 x 10 x 8.
        assert (member["available_hours"], member["committed_hours"]) == (60.0, 64.0)
        assert (member["max_units"], member["max_units_source"]) == HALF
        assert len(capacity_check(sprint)) == 1

    def test_people_load_across_projects(self, project: Project, finn: Resource) -> None:
        other = Project.objects.create(
            name="Borealis", start_date=MONDAY, calendar=project.calendar
        )
        _load(project, finn, "0.45", end=WEEK2_END)
        _load(other, finn, "0.45", end=WEEK2_END)
        (person,) = compute_people_load([project.pk, other.pk], MONDAY, 2)["people"]
        assert [(c["load_pct"], c["overallocated"]) for c in person["cells"]] == [
            (90, False),
            (180, True),
        ]

    @pytest.mark.parametrize(("offset", "expected"), [(0, HALF), (1, FULL)])
    def test_the_roster_reads_the_baseline_as_of_today(
        self, client: APIClient, project: Project, offset: int, expected: tuple[str, str]
    ) -> None:
        person = _person(project, "Ivy")
        _baseline(person.user, 50, timezone.localdate() + timedelta(days=offset))
        (row,) = _get(client, "project-resources/", project=str(project.pk))["results"]
        assert (row["effective_max_units"], row["effective_max_units_source"]) == expected
        units = projects_effective_units([project.pk])[str(project.pk)][str(person.pk)]
        assert f"{units:.2f}" == expected[0]

    def test_the_note_behind_a_baseline_is_never_published(
        self, client: APIClient, project: Project, eve: Resource
    ) -> None:
        """Any workspace member may read the percentage; why it is low stays on the member."""
        _load(project, eve)
        for path in (
            f"projects/{project.pk}/utilization/",
            f"projects/{project.pk}/resource-allocation/",
            f"programs/{project.program_id}/resource-contention/",
            f"projects/{project.pk}/attention/",
            "project-resources/",
        ):
            assert "Parental" not in str(_get(client, path, project=str(project.pk), **WINDOW))


@pytest.mark.django_db
class TestWhoHasABaseline:
    def test_a_resource_linked_to_nobody_has_none(
        self, client: APIClient, project: Project, eve: Resource
    ) -> None:
        crane = Resource.objects.create(name="Crane")
        _load(project, crane)
        (row,) = _get(client, f"projects/{project.pk}/utilization/", **WINDOW)["resources"]
        assert (row["max_units"], row["max_units_source"]) == FULL

    def test_the_default_states_nothing(self, project: Project) -> None:
        """100% cannot be told from "never set", so it must not cap a max_units above 1."""
        person = _person(project, "Jo")
        _baseline(person.user, 100)
        assert member_baselines([person.user_id]) == {}

    def test_a_removed_membership_states_nothing(self, project: Project, eve: Resource) -> None:
        assert set(member_baselines()) == {eve.user_id}
        WorkspaceMembership.objects.filter(user=eve.user).update(is_deleted=True)
        assert member_baselines() == {}


@pytest.mark.django_db
class TestTaskFlag:
    """The SQL twin of ``worst_capacity_breach`` (``annotate_tasks_queryset``)."""

    def _row(self, client: APIClient, project: Project, name: str) -> tuple[Any, ...]:
        rows = _get(client, "tasks/", project=str(project.pk), page_size="50")["results"]
        (row,) = {
            (
                r["assignee_is_overallocated"],
                r["assignee_load_includes_estimate"],
                r["assignee_max_units"],
                r["assignee_max_units_source"],
            )
            for r in rows
            if r["name"] == name
        }
        return row

    def test_an_undated_baseline(self, client: APIClient, project: Project, eve: Resource) -> None:
        _load(project, eve)
        assert self._row(client, project, "work-Eve") == (True, False, *HALF)

    def test_load_at_the_baseline_is_not_over(
        self, client: APIClient, project: Project, eve: Resource
    ) -> None:
        _load(project, eve, "0.5")
        assert self._row(client, project, "work-Eve") == (False, False, None, None)

    @pytest.mark.parametrize(
        ("start", "end", "over"),
        [
            (MONDAY, FRIDAY, False),  # ends before the baseline starts
            (MONDAY, WEEK2, True),  # reaches its first day
            (WEEK2, WEEK2_END, True),
        ],
    )
    def test_a_dated_baseline(
        self,
        client: APIClient,
        project: Project,
        finn: Resource,
        start: date,
        end: date,
        over: bool,
    ) -> None:
        _load(project, finn, start=start, end=end)
        expected = (True, False, *HALF) if over else (False, False, None, None)
        assert self._row(client, project, "work-Finn") == expected

    def test_a_task_after_the_baseline_ended(self, client: APIClient, project: Project) -> None:
        person = _person(project, "Kit")
        _baseline(person.user, 50, MONDAY, FRIDAY)
        _load(project, person, start=WEEK2, end=WEEK2_END)
        assert self._row(client, project, "work-Kit")[0] is False

    def test_over_outside_the_baseline_names_the_capacity_it_broke(
        self, client: APIClient, project: Project, finn: Resource
    ) -> None:
        _load(project, finn, "1.2")
        assert self._row(client, project, "work-Finn") == (True, False, *FULL)

    @pytest.mark.parametrize(("ends_in_days", "over"), [(-1, False), (0, True)])
    def test_undated_work(
        self, client: APIClient, project: Project, ends_in_days: int, over: bool
    ) -> None:
        person = _person(project, "Lu")
        _baseline(person.user, 50, None, timezone.localdate() + timedelta(days=ends_in_days))
        _load(project, person, start=None, end=None)
        assert self._row(client, project, "work-Lu")[0] is over

    def test_an_owner_with_no_resource_is_capped_and_reports_the_estimate(
        self, client: APIClient, project: Project
    ) -> None:
        user = User.objects.create_user(username="bare", password="pw")
        _baseline(user, 50)
        Task.objects.create(
            project=project,
            name="bare",
            assignee=user,
            status=TaskStatus.IN_PROGRESS,
            early_start=MONDAY,
            early_finish=FRIDAY,
        )
        assert self._row(client, project, "bare") == (True, True, *HALF)


@pytest.mark.django_db
def test_query_counts_do_not_scale_with_people(client: APIClient, project: Project) -> None:
    paths = [
        f"projects/{project.pk}/utilization/",
        f"projects/{project.pk}/resource-allocation/",
        f"projects/{project.pk}/attention/",
        f"programs/{project.program_id}/resource-contention/",
        "project-resources/",
        "tasks/",
    ]

    def counts() -> list[int]:
        out = []
        for path in paths:
            with CaptureQueriesContext(connection) as ctx:
                _get(client, path, project=str(project.pk), **WINDOW)
            out.append(len(ctx))
        return out

    def add(name: str) -> None:
        person = _person(project, name)
        _baseline(person.user, 50)
        _load(project, person)

    add("P0")
    counts()  # warm one-off reads
    one = counts()
    for i in range(1, 5):
        add(f"P{i}")
    assert counts() == one
