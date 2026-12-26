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
from trueppm_api.apps.projects.models import (
    Calendar,
    Program,
    Project,
    Sprint,
    SprintState,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.services import capacity_check, capacity_summary
from trueppm_api.apps.projects.utilization import (
    Allocation,
    compute_people_load,
    compute_team_utilization,
    worst_capacity_breach,
)
from trueppm_api.apps.resources.capacity import (
    EVERY_BASELINE,
    AvailabilityBaseline,
    BaselineAccess,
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

    def test_undated_work_counts_beside_dated_work_inside_an_ended_baseline(self) -> None:
        """Neither task is over 50% alone; together they are, on the day the dated one is."""
        breach = worst_capacity_breach(
            [
                Allocation(Decimal("0.3"), None, None),
                Allocation(Decimal("0.3"), MONDAY, FRIDAY),
            ],
            MON_FRI,
            [],
            _profile("1.0", 50, None, FRIDAY),
        )
        assert breach is not None
        assert (breach.peak, breach.day) == (Decimal("0.6"), MONDAY)

    def test_without_a_baseline_the_one_figure_judges_every_allocation(self) -> None:
        breach = worst_capacity_breach(
            [Allocation(Decimal("1.5"), MONDAY, FRIDAY)], MON_FRI, [], _profile("1.0", None)
        )
        assert breach is not None
        assert (breach.peak, breach.day) == (Decimal("1.5"), MONDAY)

    def test_without_a_baseline_a_weekend_only_span_is_still_judged(self) -> None:
        saturday = date(2026, 3, 7)
        breach = worst_capacity_breach(
            [Allocation(Decimal("1.5"), saturday, saturday)], MON_FRI, [], _profile("1.0", None)
        )
        assert breach is not None
        assert breach.day == saturday

    def test_load_exactly_at_capacity_is_not_a_breach(self) -> None:
        span = [Allocation(Decimal("1.0"), MONDAY, FRIDAY)]
        assert worst_capacity_breach(span, MON_FRI, [], _profile("1.0", None)) is None

    @pytest.mark.parametrize(("start", "end"), [(MONDAY, None), (None, FRIDAY)])
    def test_a_half_dated_allocation_is_undated_in_every_period(
        self, start: date | None, end: date | None
    ) -> None:
        breach = worst_capacity_breach(
            [Allocation(Decimal("0.6"), start, end)], MON_FRI, [], _profile("1.0", 50, WEEK2, None)
        )
        assert breach is not None
        assert (breach.peak, breach.day) == (Decimal("0.6"), None)

    def test_a_one_day_task_before_the_baseline_is_dated_not_undated(self) -> None:
        span = [Allocation(Decimal("0.6"), MONDAY, MONDAY)]
        assert worst_capacity_breach(span, MON_FRI, [], _profile("1.0", 50, WEEK2, None)) is None

    @pytest.mark.parametrize(
        ("mask", "day"),
        [
            (MON_FRI, WEEK2),  # Saturday is not worked, so Monday is the first day over
            (63, date(2026, 3, 7)),  # Monday to Saturday
        ],
    )
    def test_the_working_days_mask_names_the_breach_day(self, mask: int, day: date) -> None:
        breach = worst_capacity_breach(
            [Allocation(Decimal("1.5"), date(2026, 3, 7), WEEK2_END)],
            mask,
            [],
            _profile("1.0", None),
        )
        assert breach is not None
        assert breach.day == day

    def test_a_skipped_ended_period_does_not_hide_the_periods_after_it(self) -> None:
        today = timezone.localdate()
        profile = _profile("1.0", 50, today - timedelta(days=10), today + timedelta(days=10))
        breach = worst_capacity_breach(
            [Allocation(Decimal("0.6"), None, None)], MON_FRI, [], profile
        )
        assert breach is not None
        assert breach.capacity.units == Decimal("0.50")

    @pytest.mark.parametrize(
        ("second_units", "day"),
        [
            ("0.6", MONDAY),  # the same excess of 0.1: the earlier day wins
            ("0.7", WEEK2),  # a larger excess wins
        ],
    )
    def test_the_largest_excess_is_returned_earliest_on_a_tie(
        self, second_units: str, day: date
    ) -> None:
        breach = worst_capacity_breach(
            [
                Allocation(Decimal("1.1"), MONDAY, FRIDAY),
                Allocation(Decimal(second_units), WEEK2, WEEK2_END),
            ],
            MON_FRI,
            [],
            _profile("1.0", 50, WEEK2, None),
        )
        assert breach is not None
        assert breach.day == day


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
        assert compute_team_utilization(project, MONDAY, FRIDAY, EVERY_BASELINE)["pct"] == 50.0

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
        (member,) = capacity_summary(sprint, EVERY_BASELINE)["members"]
        # 5 days x 8 h + 5 days x 4 h, against 0.8 x 10 x 8.
        assert (member["available_hours"], member["committed_hours"]) == (60.0, 64.0)
        assert (member["max_units"], member["max_units_source"]) == HALF
        assert len(capacity_check(sprint, EVERY_BASELINE)) == 1

    def test_people_load_across_projects(self, project: Project, finn: Resource) -> None:
        other = Project.objects.create(
            name="Borealis", start_date=MONDAY, calendar=project.calendar
        )
        _load(project, finn, "0.45", end=WEEK2_END)
        _load(other, finn, "0.45", end=WEEK2_END)
        (person,) = compute_people_load([project.pk, other.pk], MONDAY, 2, access=EVERY_BASELINE)[
            "people"
        ]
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
        """A Scheduler may read the capped figure; why it is low stays on the member."""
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

    def test_an_estimate_beside_tracked_work_in_an_ended_baseline_is_reported(
        self, client: APIClient, project: Project
    ) -> None:
        """The one estimate only the tracked half can report. Undated work answers to no
        ended baseline of its own, but it still counts on the day the tracked work starts."""
        person = _person(project, "Ann")
        yesterday = timezone.localdate() - timedelta(days=1)
        _baseline(person.user, 50, None, yesterday)
        _load(project, person, "0.1", yesterday, yesterday)
        assert self._row(client, project, "work-Ann") == (False, False, None, None)
        Task.objects.create(
            project=project, name="bare", assignee=person.user, status=TaskStatus.IN_PROGRESS
        )
        # 1.1 is over a full-time person as well, so only a roster of 2 leaves it to the baseline.
        ProjectResource.objects.filter(resource=person).update(units_override=Decimal("2"))
        assert self._row(client, project, "work-Ann") == (True, True, *HALF)


@pytest.mark.django_db
@pytest.mark.parametrize("role", [Role.OWNER, Role.MEMBER])
def test_query_counts_do_not_scale_with_people(
    client: APIClient, project: Project, role: int
) -> None:
    ProjectMembership.objects.filter(project=project).update(role=role)
    paths = [
        f"projects/{project.pk}/attention/",
        f"projects/{project.pk}/overview/",
        "project-resources/",
        "tasks/",
    ]
    if role >= Role.SCHEDULER:
        paths += [
            f"projects/{project.pk}/utilization/",
            f"projects/{project.pk}/resource-allocation/",
            f"programs/{project.program_id}/resource-contention/",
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


@pytest.mark.django_db
class TestBookedWithNoCapacity:
    """0% available with hours booked is over-allocated, though it has no percentage."""

    @pytest.fixture
    def away(self, project: Project) -> Resource:
        person = _person(project, "Zoe")
        _baseline(person.user, 0)
        return person

    def test_utilization_and_heat_map(
        self, client: APIClient, project: Project, away: Resource
    ) -> None:
        _load(project, away, "1.2")
        (row,) = _get(client, f"projects/{project.pk}/utilization/", **WINDOW)["resources"]
        day = row["days"][MONDAY.isoformat()]
        assert row["overallocated"] is True
        assert (day["load_pct"], day["load_health"], day["overallocated"]) == (0, "critical", True)

        path = f"projects/{project.pk}/resources/heatmap/"
        (row,) = _get(client, path, weeks="4", start=WINDOW["start"])["resources"]
        assert row["util"] == [0, 0, 0, 0]
        assert row["util_overallocated"] == [True, False, False, False]

    def test_team_summary_counts_them(
        self, client: APIClient, project: Project, away: Resource
    ) -> None:
        monday = timezone.localdate() - timedelta(days=timezone.localdate().weekday())
        _load(project, away, start=monday, end=monday + timedelta(days=4))
        summary = _get(client, f"projects/{project.pk}/resources/summary/")
        assert (summary["over_allocated_count"], summary["over_allocated_weeks"]) == (
            1,
            f"W{monday:%V}",
        )

    def test_people_load_lists_them_first(self, project: Project, away: Resource) -> None:
        _load(project, _person(project, "Abe"), "0.9")
        _load(project, away)
        payload = compute_people_load([project.pk], MONDAY, 2, access=EVERY_BASELINE)
        assert payload["over_allocated_count"] == 1
        zoe = payload["people"][0]
        assert (zoe["name"], zoe["overallocated"], zoe["peak_load_pct"]) == ("Zoe", True, None)
        assert [c["overallocated"] for c in zoe["cells"]] == [True, False]

    def test_sprint_capacity(self, project: Project, away: Resource) -> None:
        sprint = Sprint.objects.create(
            project=project, name="S1", start_date=MONDAY, finish_date=FRIDAY
        )
        _load(project, away, sprint=sprint)
        summary = capacity_summary(sprint, EVERY_BASELINE)
        assert summary["members"][0]["is_over"] is True
        assert summary["totals"]["label"] == "over_capacity"


def _without_clock(value: Any) -> Any:
    if isinstance(value, dict):
        clock = ("as_of", "computed_at")
        return {k: _without_clock(v) for k, v in value.items() if k not in clock}
    return [_without_clock(v) for v in value] if isinstance(value, list) else value


@pytest.mark.django_db
class TestWhoMaySeeIt:
    """Below Scheduler, a project read must not tell that a colleague is part-available.

    Each read is taken twice, before and after a colleague gets a 50% baseline. For a
    Viewer or Member nothing at all may change, which also covers fields nobody thought
    to name. For a Scheduler the same read must change, or the comparison proves nothing.
    """

    #: A POST that reads: the verdict on moving the colleague's task to next week.
    WHATIF = "projects/{project}/schedule/whatif/"
    PATHS = (
        "project-resources/?project={project}",
        "tasks/?project={project}",
        "tasks/{task}/",
        "projects/{project}/attention/",
        "projects/{project}/overview/",
        "sprints/{sprint}/capacity/",
        "me/active-sprints/",
        WHATIF,
    )
    #: Reads that carry no colleague's capacity for any role.
    NEVER = ("me/work/", "projects/{project}/sync/")
    SCHEDULER_ONLY = (
        "project-resources/{roster}/",
        "projects/{project}/utilization/",
        "projects/{project}/resources/heatmap/",
        "projects/{project}/resources/summary/",
        "projects/{project}/resource-allocation/",
        "projects/{project}/allocation-check/",
        "programs/{program}/resource-contention/",
    )

    @pytest.fixture
    def colleague(self, project: Project) -> Resource:
        return _person(project, "Eve")

    @pytest.fixture
    def ids(self, project: Project, colleague: Resource) -> dict[str, Any]:
        monday = timezone.localdate() - timedelta(days=timezone.localdate().weekday())
        friday = monday + timedelta(days=4)
        sprint = Sprint.objects.create(
            project=project,
            name="S1",
            start_date=monday,
            finish_date=friday,
            state=SprintState.ACTIVE,
        )
        task = _load(project, colleague, start=monday, end=friday, sprint=sprint)
        return {
            "project": project.pk,
            "program": project.program_id,
            "roster": ProjectResource.objects.get(resource=colleague).pk,
            "task": task.pk,
            "sprint": sprint.pk,
            "span": (monday, friday),
        }

    def _reader(self, project: Project, ids: dict[str, Any], role: int) -> tuple[Any, APIClient]:
        """Somebody on the project with work of their own in the sprint."""
        resource = _person(project, f"Reader{role}")
        ProjectMembership.objects.create(project=project, user=resource.user, role=role)
        start, end = ids["span"]
        _load(project, resource, "0.2", start, end, sprint_id=ids["sprint"])
        c = APIClient()
        c.force_authenticate(user=resource.user)
        return resource, c

    @classmethod
    def _read(cls, c: APIClient, path: str, ids: dict[str, Any]) -> Any:
        if path == cls.WHATIF:
            return _without_clock(cls._whatif(c, ids))
        return _without_clock(_get(c, path.format(**ids)))

    @classmethod
    def _whatif(cls, c: APIClient, ids: dict[str, Any], task: Any = None) -> Any:
        start, end = (day + timedelta(days=7) for day in ids["span"])
        move = {"task_id": str(task or ids["task"]), "start": str(start), "finish": str(end)}
        resp = c.post(f"/api/v1/{cls.WHATIF.format(**ids)}", {"moves": [move]}, format="json")
        assert resp.status_code == 200, resp.content
        return resp.json()

    @pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER])
    @pytest.mark.parametrize("path", [*PATHS, *NEVER])
    def test_below_scheduler_nothing_changes(
        self, project: Project, ids: dict[str, Any], colleague: Resource, path: str, role: int
    ) -> None:
        _, reader = self._reader(project, ids, role)
        before = self._read(reader, path, ids)
        _baseline(colleague.user, 50)
        assert self._read(reader, path, ids) == before

    @pytest.mark.parametrize("path", PATHS)
    def test_a_scheduler_sees_the_cap(
        self, project: Project, ids: dict[str, Any], colleague: Resource, path: str
    ) -> None:
        _, reader = self._reader(project, ids, Role.SCHEDULER)
        before = self._read(reader, path, ids)
        _baseline(colleague.user, 50)
        assert self._read(reader, path, ids) != before

    @pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER])
    @pytest.mark.parametrize("path", SCHEDULER_ONLY)
    def test_the_load_views_stay_closed_below_scheduler(
        self, project: Project, ids: dict[str, Any], path: str, role: int
    ) -> None:
        _, reader = self._reader(project, ids, role)
        ProgramMembership.objects.create(
            program=project.program, user=reader.handler._force_user, role=role
        )
        assert reader.get(f"/api/v1/{path.format(**ids)}").status_code == 403

    def test_a_revoked_scheduler_loses_it(
        self, project: Project, ids: dict[str, Any], colleague: Resource
    ) -> None:
        """Revoking keeps the row and its role; a Viewer elsewhere must not read through it."""
        from trueppm_api.apps.projects.views import annotate_tasks_queryset

        _baseline(colleague.user, 50)
        resource, _ = self._reader(project, ids, Role.SCHEDULER)

        class _Request:
            user = resource.user
            query_params: dict[str, str] = {}  # noqa: RUF012

        def state() -> int:
            qs = annotate_tasks_queryset(Task.objects.filter(pk=ids["task"]), _Request())  # type: ignore[arg-type]
            return int(qs.get().assignee_overalloc_state)

        assert state() > 0
        ProjectMembership.objects.filter(user=resource.user).update(is_deleted=True)
        assert state() == 0

    def test_a_task_list_across_projects_judges_each_by_its_own_role(
        self, project: Project, ids: dict[str, Any], colleague: Resource
    ) -> None:
        """Scheduler here and Viewer there: one page, one colleague, two answers."""
        _baseline(colleague.user, 50)
        resource, reader = self._reader(project, ids, Role.SCHEDULER)
        other = Project.objects.create(name="Other", start_date=MONDAY, calendar=project.calendar)
        ProjectMembership.objects.create(project=other, user=resource.user, role=Role.VIEWER)
        there = _load(other, colleague)
        rows = {r["id"]: r for r in _get(reader, "tasks/", page_size="50")["results"]}
        here = rows[str(ids["task"])]
        assert (here["assignee_is_overallocated"], here["assignee_max_units_source"]) == (
            True,
            "member_availability",
        )
        assert rows[str(there.pk)]["assignee_is_overallocated"] is False
        assert rows[str(there.pk)]["assignee_max_units"] is None

    def test_everyone_sees_their_own(self, project: Project, ids: dict[str, Any]) -> None:
        me, reader = self._reader(project, ids, Role.MEMBER)
        start, end = ids["span"]
        mine = _load(project, me, "0.5", start, end)
        _baseline(me.user, 50)
        roster = _get(reader, "project-resources/", project=str(project.pk))["results"]
        (row,) = [r for r in roster if r["resource"] == str(me.pk)]
        assert (row["effective_max_units"], row["effective_max_units_source"]) == HALF
        task = _get(reader, f"tasks/{mine.pk}/")
        assert (task["assignee_max_units"], task["assignee_max_units_source"]) == HALF

    def test_an_over_allocated_task_names_the_uncapped_capacity(
        self, project: Project, ids: dict[str, Any], colleague: Resource
    ) -> None:
        """Over both figures, a Member is told the one they may know."""
        start, end = ids["span"]
        _load(project, colleague, "0.6", start, end)  # 1.2 in all
        _baseline(colleague.user, 50)
        _, reader = self._reader(project, ids, Role.MEMBER)
        task = _get(reader, f"tasks/{ids['task']}/")
        assert task["assignee_is_overallocated"] is True
        assert (task["assignee_max_units"], task["assignee_max_units_source"]) == FULL
        items = _get(reader, f"projects/{project.pk}/attention/")["items"]
        (item,) = [i for i in items if i["type"] == "overallocation"]
        assert (item["max_units"], item["max_units_source"]) == FULL

    def test_a_cached_whatif_verdict_does_not_outlive_the_role(
        self, project: Project, ids: dict[str, Any], colleague: Resource
    ) -> None:
        """Same person, same moves, inside the cache lifetime, one role lower.

        An Admin is outside the capacity signal's default audience, so both answers are
        ``count_only`` over this project, and the Product Owner facet keeps the accept
        authority: only the baselines the reader may see tell the two cache keys apart.
        """
        from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole

        _baseline(colleague.user, 50)
        resource, reader = self._reader(project, ids, Role.ADMIN)
        team = Team.objects.create(
            project=project, is_default=True, name="Default", short_id="T01", server_version=1
        )
        TeamMembership.objects.create(
            team=team, user=resource.user, role=TeamRole.MEMBER, is_product_owner=True
        )
        before = self._whatif(reader, ids)["verdict"]
        ProjectMembership.objects.filter(user=resource.user).update(role=Role.VIEWER)
        after = self._whatif(reader, ids)["verdict"]

        for verdict in (before, after):
            assert verdict["people_load"]["visibility"] == "count_only"
            assert verdict["sprint_commitment"]["accept_authority"] is True
        assert before["people_load"]["over_allocated_count"] == 1
        assert "over_allocation" in before["review_reasons"]
        assert after["people_load"]["over_allocated_count"] == 0
        assert "over_allocation" not in after["review_reasons"]

    def test_a_whatif_on_your_own_task_uses_your_own_baseline(
        self, project: Project, ids: dict[str, Any]
    ) -> None:
        me, reader = self._reader(project, ids, Role.MEMBER)
        mine = _load(project, me, "0.6", *ids["span"])
        _baseline(me.user, 50)
        verdict = self._whatif(reader, ids, mine.pk)["verdict"]
        assert verdict["people_load"]["over_allocated_count"] == 1

    @pytest.mark.parametrize(("role", "warned"), [(Role.MEMBER, 0), (Role.SCHEDULER, 1)])
    def test_the_sprint_activation_warning(
        self,
        project: Project,
        ids: dict[str, Any],
        colleague: Resource,
        role: int,
        warned: int,
    ) -> None:
        """Even the count of warnings would tell: 0.6 is over only against the baseline."""
        _baseline(colleague.user, 50)
        _, reader = self._reader(project, ids, role)
        Sprint.objects.filter(pk=ids["sprint"]).update(state=SprintState.PLANNED)
        resp = reader.post(f"/api/v1/sprints/{ids['sprint']}/activate/")
        assert resp.status_code == 200, resp.content
        assert len(resp.json()["warnings"]) == warned

    def test_a_mixed_scope_never_caps(
        self, project: Project, ids: dict[str, Any], colleague: Resource
    ) -> None:
        """A total over projects gives the cap away on each of them."""
        _baseline(colleague.user, 50)
        other = Project.objects.create(name="Other", start_date=MONDAY, calendar=project.calendar)
        monday, _ = ids["span"]

        def over(*granted: Any) -> int:
            access = BaselineAccess(project_ids=frozenset(str(pid) for pid in granted))
            load = compute_people_load([project.pk, other.pk], monday, 1, access=access)
            return int(load["over_allocated_count"])

        assert over(project.pk) == 0
        assert over(project.pk, other.pk) == 1
