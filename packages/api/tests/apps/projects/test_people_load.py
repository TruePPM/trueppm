"""A person's load across projects: one owner, scoped to the viewer (#4777, ADR-1314).

The bug class is the one ADR-1314 names: one engineer's load read 128/80, 24/80,
40% and "100% available" on four surfaces because each computed its own. These
tests pin the cross-project owner, ``GET /me/people-load/``:

- it sums bookings across projects on the person's own capacity, and agrees with
  the per-project owner for a single project;
- it never counts a project the viewer cannot already read per-person load on
  (non-member, below Scheduler, outside the capacity signal audience);
- a figure that cannot be computed is null with a reason, never a fabricated 0%;
- the sprint capacity panel and the My Work utilization signal are named as
  sprint-scoped figures, so neither reads as this one.
"""

from __future__ import annotations

import secrets
import uuid
from datetime import date, timedelta

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.response import Response
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import utilization
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.metric_provenance import (
    METRIC_DEFINITIONS,
    PEOPLE_LOAD_DEFINED,
    SPRINT_CAPACITY_DEFINED,
    definitions_by_field,
)
from trueppm_api.apps.projects.models import (
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    CalendarException,
    Program,
    Project,
    Sprint,
    Task,
)
from trueppm_api.apps.projects.utilization import (
    _compute_utilization_internal,
    _project_engine_rows,
    aggregate_utilization_weekly,
    bare_assignee_resource_ids,
    booking_project_ids,
    compute_people_load,
    planned_hours_by_week,
    week_ranges,
)
from trueppm_api.apps.resources.capacity import EVERY_BASELINE, BaselineAccess
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership

User = get_user_model()

MONDAY = date(2026, 3, 2)
URL = "/api/v1/me/people-load/"


@pytest.fixture
def cal(db: object) -> Calendar:
    return Calendar.objects.create(name="Std", working_days=31, hours_per_day=8.0)


@pytest.fixture
def viewer(db: object) -> object:
    return User.objects.create_user(username="rm", password="pw")


@pytest.fixture
def client(viewer: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=viewer)
    return c


def _project(
    name: str, cal: Calendar, viewer: object | None, role: int = Role.SCHEDULER, **kw: object
) -> Project:
    project = Project.objects.create(name=name, start_date=MONDAY, calendar=cal, **kw)
    if viewer is not None:
        ProjectMembership.objects.create(project=project, user=viewer, role=role)
    return project


def _book(project: Project, resource: Resource, units: str, start: date, finish: date) -> Task:
    task = Task.objects.create(
        project=project, name="T", duration=5, early_start=start, early_finish=finish
    )
    TaskResource.objects.create(task=task, resource=resource, units=units)
    return task


def _week(body: dict, name: str) -> list[dict]:
    return next(p for p in body["people"] if p["name"] == name)["cells"]


@pytest.mark.django_db
class TestCrossProjectSum:
    def test_two_projects_sum_on_the_persons_own_capacity(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        a = _project("A", cal, viewer)
        b = _project("B", cal, viewer)
        _book(a, alice, "0.6", MONDAY, MONDAY + timedelta(days=4))
        _book(b, alice, "0.6", MONDAY, MONDAY + timedelta(days=4))

        body = client.get(URL, {"week_start": "2026-03-04", "weeks": 2}).json()

        assert body["weeks"] == ["2026-03-02", "2026-03-09"]  # snapped to Monday
        cells = _week(body, "Alice")
        assert cells[0] == {
            "week_start": "2026-03-02",
            "load_pct": 120,
            "overallocated": True,
            "includes_estimate": False,
            "includes_booking": False,
            "booking_only": False,
            "busiest_day_over": True,
            "reason": None,
        }
        assert cells[1]["load_pct"] == 0
        alice_row = next(p for p in body["people"] if p["name"] == "Alice")
        assert alice_row["project_count"] == 2
        assert alice_row["peak_load_pct"] == 120
        assert body["over_allocated_count"] == 1
        assert body["scope"] == {
            "project_count": 2,
            "withheld_project_count": 0,
            "capacity_withheld_project_count": 0,
            "program_id": None,
        }
        assert body["reason"] is None
        assert body["as_of"]
        assert body["definitions"] == definitions_by_field(PEOPLE_LOAD_DEFINED)

    def test_one_project_agrees_with_the_per_project_owner(
        self, viewer: object, cal: Calendar
    ) -> None:
        """Reconciliation: for one project the two owners give one number."""
        bob = Resource.objects.create(name="Bob", max_units="0.5", calendar=cal)
        p = _project("Solo", cal, viewer)
        ProjectResource.objects.create(project=p, resource=bob)
        _book(p, bob, "0.4", MONDAY, MONDAY + timedelta(days=9))

        cross = compute_people_load([p.pk], MONDAY, 3, access=EVERY_BASELINE)
        per_project = aggregate_utilization_weekly(p, MONDAY, 3)

        assert [c["load_pct"] for c in cross["people"][0]["cells"]] == per_project["resources"][0][
            "util"
        ]

    def test_a_ten_hour_project_calendar_counts_full_time_as_one_unit(
        self, viewer: object, cal: Calendar
    ) -> None:
        """Unit-days, not hours: a full-time booking on a 10 h calendar is 100%, not 125%."""
        long_days = Calendar.objects.create(name="Long", working_days=31, hours_per_day=10.0)
        carol = Resource.objects.create(name="Carol", max_units="1.0")
        p = _project("Long", long_days, viewer)
        _book(p, carol, "1.0", MONDAY, MONDAY + timedelta(days=4))

        cells = compute_people_load([p.pk], MONDAY, 1, access=EVERY_BASELINE)["people"][0]["cells"]
        assert cells[0]["load_pct"] == 100

    def test_time_off_removes_capacity_and_a_week_off_is_not_computable(
        self, viewer: object
    ) -> None:
        own = Calendar.objects.create(name="Dee", working_days=31, hours_per_day=8.0)
        CalendarException.objects.create(
            calendar=own, exc_start=MONDAY, exc_end=MONDAY + timedelta(days=6)
        )
        dee = Resource.objects.create(name="Dee", max_units="1.0", calendar=own)
        p = _project("P", own, viewer)
        ProjectResource.objects.create(project=p, resource=dee)

        cells = compute_people_load([p.pk], MONDAY, 2, access=EVERY_BASELINE)["people"][0]["cells"]
        assert cells[0] == {
            "week_start": MONDAY.isoformat(),
            "load_pct": None,
            "overallocated": False,
            "includes_estimate": False,
            "includes_booking": False,
            "booking_only": False,
            "busiest_day_over": False,
            "reason": "no_capacity",
        }
        assert cells[1]["load_pct"] == 0 and cells[1]["reason"] is None

    def test_idle_roster_member_appears_and_deactivated_people_do_not(
        self, viewer: object, cal: Calendar
    ) -> None:
        idle = Resource.objects.create(name="Idle", max_units="1.0")
        gone = Resource.objects.create(name="Gone", max_units="1.0", is_deleted=True)
        p = _project("P", cal, viewer)
        ProjectResource.objects.create(project=p, resource=idle)
        ProjectResource.objects.create(project=p, resource=gone)

        names = [
            row["name"]
            for row in compute_people_load([p.pk], MONDAY, 1, access=EVERY_BASELINE)["people"]
        ]
        assert names == ["Idle"]

    def test_most_loaded_first(self, viewer: object, cal: Calendar) -> None:
        p = _project("P", cal, viewer)
        light = Resource.objects.create(name="Aaron", max_units="1.0")
        heavy = Resource.objects.create(name="Zed", max_units="1.0")
        _book(p, light, "0.2", MONDAY, MONDAY + timedelta(days=4))
        _book(p, heavy, "0.9", MONDAY, MONDAY + timedelta(days=4))

        names = [
            row["name"]
            for row in compute_people_load([p.pk], MONDAY, 1, access=EVERY_BASELINE)["people"]
        ]
        assert names == ["Zed", "Aaron"]


@pytest.mark.django_db
class TestScope:
    def test_projects_the_viewer_cannot_read_load_on_are_not_counted(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        erin = Resource.objects.create(name="Erin", max_units="1.0", calendar=cal)
        mine = _project("Mine", cal, viewer)
        as_member = _project("Member only", cal, viewer, role=Role.MEMBER)
        not_mine = _project("Not mine", cal, None)
        draft = _project("Draft", cal, viewer, lifecycle="draft")
        for p in (mine, as_member, not_mine, draft):
            _book(p, erin, "0.5", MONDAY, MONDAY + timedelta(days=4))

        body = client.get(URL, {"week_start": MONDAY.isoformat(), "weeks": 1}).json()

        assert _week(body, "Erin")[0]["load_pct"] == 50
        assert body["scope"]["project_count"] == 1
        # The Member-role project is one the viewer has a role in but cannot read
        # per-person load on; a non-member project and a draft are not in scope.
        assert body["scope"]["withheld_project_count"] == 1
        assert body["scope"]["capacity_withheld_project_count"] == 0

    def test_a_project_whose_capacity_signal_audience_excludes_the_viewer_is_withheld(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        """Gate 2 (ADR-0104): the Scheduler+ role gate passes, the ``capacity`` audience does not.

        A project Admin reads as the PM band (TEAM_SM_PM) on the signal ladder; the
        capacity signal defaults to a TEAM-only audience, so per-person load on that
        project must not leak through this cross-project lens. The Scheduler role
        reads as the team band and always passes, so the excluded viewer is an Admin.
        """
        from trueppm_api.apps.projects import signal_privacy_services as svc
        from trueppm_api.apps.projects.models import SignalAudience

        erin = Resource.objects.create(name="Erin", max_units="1.0", calendar=cal)
        open_project = _project("Open", cal, viewer)  # Scheduler: team band, reads
        gated = _project("Gated", cal, viewer, role=Role.ADMIN)
        policy = svc.get_or_create_policy(gated)
        assert policy.audience_of("capacity") == SignalAudience.TEAM
        for p in (open_project, gated):
            _book(p, erin, "0.5", MONDAY, MONDAY + timedelta(days=4))

        body = client.get(URL, {"week_start": MONDAY.isoformat(), "weeks": 1}).json()

        assert _week(body, "Erin")[0]["load_pct"] == 50  # only the readable project
        assert body["scope"]["project_count"] == 1
        assert body["scope"]["withheld_project_count"] == 1
        assert body["scope"]["capacity_withheld_project_count"] == 1

    def test_role_withheld_and_capacity_withheld_are_counted_separately(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        """Owner on two gated projects plus Member on a third: 3 withheld, 2 by capacity."""
        erin = Resource.objects.create(name="Erin", max_units="1.0", calendar=cal)
        for name in ("Gated A", "Gated B"):
            p = _project(name, cal, viewer, role=Role.OWNER)
            _book(p, erin, "0.5", MONDAY, MONDAY + timedelta(days=4))
        _project("Member only", cal, viewer, role=Role.MEMBER)

        body = client.get(URL, {"week_start": MONDAY.isoformat(), "weeks": 1}).json()

        assert body["reason"] == "all_withheld"
        assert body["scope"]["withheld_project_count"] == 3
        assert body["scope"]["capacity_withheld_project_count"] == 2

    def test_every_schedulable_project_withheld_is_all_withheld_not_no_projects(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        """An Owner/Admin whose projects all withhold the capacity signal holds the role.

        ``no_projects`` would tell them to ask for a role they already have, so the
        payload carries ``all_withheld`` and the count of what was withheld.
        """
        erin = Resource.objects.create(name="Erin", max_units="1.0", calendar=cal)
        for name in ("Gated A", "Gated B"):
            p = _project(name, cal, viewer, role=Role.OWNER)
            _book(p, erin, "0.5", MONDAY, MONDAY + timedelta(days=4))

        body = client.get(URL, {"week_start": MONDAY.isoformat(), "weeks": 1}).json()

        assert body["people"] == []
        assert body["reason"] == "all_withheld"
        assert body["scope"]["project_count"] == 0
        assert body["scope"]["withheld_project_count"] == 2
        assert body["scope"]["capacity_withheld_project_count"] == 2

    def test_only_member_role_projects_stays_no_projects(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        """Below Scheduler the role copy is true, so the reason stays ``no_projects``."""
        _project("Member only", cal, viewer, role=Role.MEMBER)
        body = client.get(URL, {"week_start": MONDAY.isoformat()}).json()
        assert body["reason"] == "no_projects"
        assert body["scope"]["withheld_project_count"] == 1
        assert body["scope"]["capacity_withheld_project_count"] == 0

    def test_a_person_booked_only_outside_scope_is_not_listed(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        _project("Mine", cal, viewer)
        hidden = Resource.objects.create(name="Hidden", max_units="1.0")
        _book(_project("Theirs", cal, None), hidden, "1.0", MONDAY, MONDAY + timedelta(days=4))

        body = client.get(URL, {"week_start": MONDAY.isoformat()}).json()
        assert body["people"] == []
        assert body["reason"] == "no_people"

    def test_no_projects_reason(self, client: APIClient) -> None:
        body = client.get(URL).json()
        assert body["people"] == [] and body["reason"] == "no_projects"
        assert len(body["weeks"]) == 8

    def test_program_filter_narrows_to_that_programs_projects(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        program = Program.objects.create(name="Prog")
        fay = Resource.objects.create(name="Fay", max_units="1.0", calendar=cal)
        inside = _project("In", cal, viewer, program=program)
        outside = _project("Out", cal, viewer)
        _book(inside, fay, "0.3", MONDAY, MONDAY + timedelta(days=4))
        _book(outside, fay, "0.3", MONDAY, MONDAY + timedelta(days=4))

        body = client.get(
            URL, {"week_start": MONDAY.isoformat(), "weeks": 1, "program": str(program.pk)}
        ).json()
        assert _week(body, "Fay")[0]["load_pct"] == 30
        assert body["scope"]["program_id"] == str(program.pk)

    def test_anonymous_is_refused(self, db: object) -> None:
        assert APIClient().get(URL).status_code in (401, 403)

    @pytest.mark.parametrize(
        ("params", "field"),
        [
            ({"week_start": "not-a-date"}, "week_start"),
            ({"weeks": "0"}, "weeks"),
            ({"weeks": "27"}, "weeks"),
            ({"weeks": "x"}, "weeks"),
            ({"program": "nope"}, "program"),
        ],
    )
    def test_bad_params_are_400(self, client: APIClient, params: dict, field: str) -> None:
        resp = client.get(URL, params)
        assert resp.status_code == 400
        assert field in resp.json()


@pytest.mark.django_db
def test_query_count_does_not_grow_with_projects(
    client: APIClient, viewer: object, cal: Calendar
) -> None:
    def run() -> int:
        with CaptureQueriesContext(connection) as ctx:
            assert (
                client.get(URL, {"week_start": MONDAY.isoformat(), "weeks": 2}).status_code == 200
            )
        return len(ctx.captured_queries)

    r = Resource.objects.create(name="R0", max_units="1.0", calendar=cal)
    _book(_project("P0", cal, viewer), r, "0.5", MONDAY, MONDAY + timedelta(days=4))
    baseline = run()
    for i in range(1, 5):
        res = Resource.objects.create(name=f"R{i}", max_units="1.0", calendar=cal)
        _book(_project(f"P{i}", cal, viewer), res, "0.5", MONDAY, MONDAY + timedelta(days=4))
    assert run() == baseline


@pytest.mark.django_db
class TestSprintScopedFiguresAreNamed:
    def test_sprint_capacity_carries_definition_and_as_of(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        p = _project("P", cal, viewer)
        sprint = Sprint.objects.create(
            project=p, name="S1", start_date=MONDAY, finish_date=MONDAY + timedelta(days=13)
        )
        body = client.get(f"/api/v1/sprints/{sprint.pk}/capacity/").json()
        assert body["as_of"]
        assert body["definitions"] == definitions_by_field(SPRINT_CAPACITY_DEFINED)
        assert "not a person's load across projects" in body["definitions"]["ratio"]

    def test_definitions_are_distinct_sentences(self) -> None:
        sentences = [
            METRIC_DEFINITIONS[k]
            for k in (
                "people_load.load_pct",
                "load_pct",
                "sprint_capacity.ratio",
                "my_work_utilization.ratio",
            )
        ]
        assert len(set(sentences)) == 4


# ---------------------------------------------------------------------------
# #4936: a bare Task.assignee loads the person's linked resource at full time,
# the rule #3059 applies to the task flag and the attention feed.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBareAssigneeEstimate:
    def test_a_bare_assignee_task_loads_the_linked_resource_and_is_marked(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        person = get_user_model().objects.create_user(username="bare-pl", password="x")
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal, user=person)
        project = _project("A", cal, viewer)
        _book(project, alice, "0.5", MONDAY, MONDAY + timedelta(days=4))
        Task.objects.create(
            project=project,
            name="Bare",
            duration=5,
            early_start=MONDAY,
            early_finish=MONDAY + timedelta(days=4),
            assignee=person,
        )

        body = client.get(URL, {"week_start": MONDAY.isoformat(), "weeks": 2}).json()

        cells = _week(body, "Alice")
        assert cells[0]["load_pct"] == 150
        assert cells[0]["includes_estimate"] is True
        assert cells[1]["includes_estimate"] is False
        row = next(p for p in body["people"] if p["name"] == "Alice")
        assert row["includes_estimate"] is True and row["overallocated"] is True
        assert body["over_allocated_count"] == 1

    def test_a_row_of_the_assignee_suppresses_the_estimate(
        self, viewer: object, cal: Calendar
    ) -> None:
        person = get_user_model().objects.create_user(username="tracked-pl", password="x")
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal, user=person)
        project = _project("A", cal, viewer)
        task = _book(project, alice, "0.5", MONDAY, MONDAY + timedelta(days=4))
        Task.objects.filter(pk=task.pk).update(assignee=person)

        cells = compute_people_load([project.pk], MONDAY, 1, access=EVERY_BASELINE)["people"][0][
            "cells"
        ]

        assert cells[0]["load_pct"] == 50
        assert cells[0]["includes_estimate"] is False


# ---------------------------------------------------------------------------
# The payload contract and the engine's edges, pinned by exact value (#5519).
# ---------------------------------------------------------------------------

FRIDAY = MONDAY + timedelta(days=4)
SUNDAY = MONDAY + timedelta(days=6)


def _load(projects: list[Project], weeks: int = 1, **kw: object) -> dict:
    kw.setdefault("access", EVERY_BASELINE)
    return compute_people_load([p.pk for p in projects], MONDAY, weeks, **kw)


def _named(body: dict) -> dict[str, dict]:
    return {row["name"]: row for row in body["people"]}


def _task(project: Project, name: str, **fields: object) -> Task:
    fields.setdefault("early_start", MONDAY)
    fields.setdefault("early_finish", FRIDAY)
    return Task.objects.create(project=project, name=name, duration=5, **fields)


def _assign(task: Task, resource: Resource, units: str = "1.0") -> None:
    TaskResource.objects.create(task=task, resource=resource, units=units)


def _linked(name: str, **kw: object) -> tuple[object, Resource]:
    user = User.objects.create_user(username=f"linked-{name}", password="x")
    return user, Resource.objects.create(name=name, user=user, **kw)


@pytest.mark.django_db
class TestPayloadShape:
    def test_no_projects_payload(self) -> None:
        assert compute_people_load([], MONDAY, 2, access=EVERY_BASELINE) == {
            "window": {"start": "2026-03-02", "end": "2026-03-15"},
            "weeks": ["2026-03-02", "2026-03-09"],
            "people": [],
            "over_allocated_count": 0,
            "reason": "no_projects",
        }

    def test_one_person_payload(self, cal: Calendar) -> None:
        ada = Resource.objects.create(name="Ada Lovelace", job_role="Analyst", calendar=cal)
        p = _project("P", cal, None)
        _book(p, ada, "0.5", MONDAY, FRIDAY)

        assert _load([p]) == {
            "window": {"start": "2026-03-02", "end": "2026-03-08"},
            "weeks": ["2026-03-02"],
            "people": [
                {
                    "resource_id": str(ada.pk),
                    "name": "Ada Lovelace",
                    "initials": "AL",
                    "resource_kind": "person",
                    "job_role": "Analyst",
                    "overallocated": False,
                    "includes_estimate": False,
                    "peak_load_pct": 50,
                    "project_count": 1,
                    "cells": [
                        {
                            "week_start": "2026-03-02",
                            "load_pct": 50,
                            "overallocated": False,
                            "includes_estimate": False,
                            "includes_booking": False,
                            "booking_only": False,
                            "busiest_day_over": False,
                            "reason": None,
                        }
                    ],
                }
            ],
            "over_allocated_count": 0,
            "reason": None,
        }

    @pytest.mark.parametrize(("units", "pct", "over"), [("1.0", 100, False), ("1.01", 101, True)])
    def test_over_allocation_starts_above_one_hundred(
        self, cal: Calendar, units: str, pct: int, over: bool
    ) -> None:
        r = Resource.objects.create(name="Edge", calendar=cal)
        p = _project("P", cal, None)
        _book(p, r, units, MONDAY, FRIDAY)

        row = _load([p])["people"][0]

        assert (row["cells"][0]["load_pct"], row["cells"][0]["overallocated"]) == (pct, over)
        assert row["overallocated"] is over
        assert row["job_role"] == ""

    def test_peak_is_zero_when_idle_and_null_when_never_computable(self, cal: Calendar) -> None:
        off = Calendar.objects.create(name="Off", working_days=31, hours_per_day=8.0)
        CalendarException.objects.create(calendar=off, exc_start=MONDAY, exc_end=SUNDAY)
        p = _project("P", cal, None)
        for resource in (
            Resource.objects.create(name="Idle", calendar=cal),
            Resource.objects.create(name="Away", calendar=off),
        ):
            ProjectResource.objects.create(project=p, resource=resource)

        rows = _named(_load([p]))

        assert rows["Idle"]["peak_load_pct"] == 0
        assert rows["Away"]["peak_load_pct"] is None

    def test_exactly_one_unit_day_of_capacity_is_computable(self, cal: Calendar) -> None:
        """0.2 units over five days is 1.0 unit-day: small, not missing."""
        r = Resource.objects.create(name="Fifth", max_units="0.2", calendar=cal)
        p = _project("P", cal, None)
        _book(p, r, "0.1", MONDAY, FRIDAY)

        assert _load([p])["people"][0]["cells"][0]["load_pct"] == 50

    def test_booked_with_zero_capacity_is_over_allocated(self, cal: Calendar) -> None:
        r = Resource.objects.create(name="Zero", max_units="0", calendar=cal)
        p = _project("P", cal, None)
        _book(p, r, "0.5", MONDAY, FRIDAY)

        cell = _load([p])["people"][0]["cells"][0]

        assert (cell["load_pct"], cell["overallocated"]) == (None, True)
        assert cell["reason"] == "no_capacity"


@pytest.mark.django_db
class TestOrdering:
    def test_over_allocated_people_come_before_everyone_else(self, cal: Calendar) -> None:
        p = _project("P", cal, None)
        _book(p, Resource.objects.create(name="Aa", calendar=cal), "0.5", MONDAY, FRIDAY)
        _book(p, Resource.objects.create(name="Zz", calendar=cal), "1.5", MONDAY, FRIDAY)

        assert [r["name"] for r in _load([p])["people"]] == ["Zz", "Aa"]

    def test_one_percent_outranks_a_person_with_no_computable_figure(self, cal: Calendar) -> None:
        p = _project("P", cal, None)
        _book(p, Resource.objects.create(name="Zed", calendar=cal), "0.01", MONDAY, FRIDAY)
        none = Resource.objects.create(name="Aaron", max_units="0", calendar=cal)
        ProjectResource.objects.create(project=p, resource=none)

        assert [r["name"] for r in _load([p])["people"]] == ["Zed", "Aaron"]

    def test_ties_break_on_the_lowercased_name(self, cal: Calendar) -> None:
        p = _project("P", cal, None)
        for name in ("Alba", "Al_x"):
            ProjectResource.objects.create(
                project=p, resource=Resource.objects.create(name=name, calendar=cal)
            )

        # "_" sorts before "b" but after "B", so only lowercasing gives this order.
        assert [r["name"] for r in _load([p])["people"]] == ["Al_x", "Alba"]


@pytest.mark.django_db
class TestPeopleLoadInputs:
    def test_resource_ids_narrows_and_never_adds_people(self, cal: Calendar) -> None:
        p = _project("P", cal, None)
        wanted = Resource.objects.create(name="Wanted", calendar=cal)
        other = Resource.objects.create(name="Other", calendar=cal)
        outsider = Resource.objects.create(name="Outsider", calendar=cal)
        for r in (wanted, other):
            _book(p, r, "0.5", MONDAY, FRIDAY)

        body = _load([p], resource_ids={str(wanted.pk), str(outsider.pk)})

        assert [r["name"] for r in body["people"]] == ["Wanted"]

    def test_span_overrides_move_the_reported_load(self, cal: Calendar) -> None:
        r = Resource.objects.create(name="Mover", calendar=cal)
        p = _project("P", cal, None)
        task = _book(p, r, "1.0", MONDAY, FRIDAY)
        week2 = MONDAY + timedelta(days=7)

        body = _load([p], 2, span_overrides={str(task.pk): (week2, week2 + timedelta(days=4))})

        assert [c["load_pct"] for c in body["people"][0]["cells"]] == [0, 100]

    def test_a_one_hour_day_is_counted_and_a_zero_hour_day_is_skipped(self, cal: Calendar) -> None:
        """A zero-hour calendar cannot be turned into unit-days; it must not end the fold."""
        zero = Calendar.objects.create(name="Zero", working_days=31, hours_per_day=0.0)
        hour = Calendar.objects.create(name="Hour", working_days=31, hours_per_day=1.0)
        p = _project("P", cal, None)
        _assign(_task(p, "a"), Resource.objects.create(name="NoHours", calendar=zero))
        _assign(_task(p, "b"), Resource.objects.create(name="OneHour", calendar=hour))

        rows = _named(_load([p]))

        assert rows["OneHour"]["cells"][0]["load_pct"] == 100
        assert rows["OneHour"]["project_count"] == 1
        assert "NoHours" not in rows

    @pytest.mark.parametrize(
        ("access_kind", "pct"),
        [("every", 100), ("self", 100), ("both", 100), ("nobody", 50), ("one_of_two", 50)],
    )
    def test_a_baseline_caps_only_where_the_reader_may_see_it_everywhere(
        self, cal: Calendar, access_kind: str, pct: int
    ) -> None:
        user, r = _linked("Baselined", calendar=cal)
        WorkspaceMembership.objects.create(
            workspace=Workspace.load(), user=user, availability_percent=50
        )
        a, b = _project("A", cal, None), _project("B", cal, None)
        _book(a, r, "0.5", MONDAY, FRIDAY)
        access = {
            "every": EVERY_BASELINE,
            "self": BaselineAccess(user_id=user.pk),
            "both": BaselineAccess(project_ids=frozenset({str(a.pk), str(b.pk)})),
            "nobody": BaselineAccess(),
            "one_of_two": BaselineAccess(project_ids=frozenset({str(a.pk)})),
        }[access_kind]

        cells = _load([a, b], access=access)["people"][0]["cells"]

        assert cells[0]["load_pct"] == pct


@pytest.mark.django_db
def test_baselines_are_read_once_however_many_people(cal: Calendar) -> None:
    p = _project("P", cal, None)

    def run() -> int:
        with CaptureQueriesContext(connection) as ctx:
            _load([p])
        return len(ctx.captured_queries)

    def add(name: str) -> None:
        _user, r = _linked(name, calendar=cal)
        _book(p, r, "0.5", MONDAY, FRIDAY)

    add("first")
    one = run()
    for i in range(3):
        add(f"more-{i}")

    assert run() == one


@pytest.mark.django_db
class TestProjectEngineRows:
    def test_rows_match_the_single_project_engine(self, cal: Calendar) -> None:
        """Hours, hours per day, working days and the differs flag, tracked and estimated."""
        six_day = Calendar.objects.create(name="Six", working_days=63, hours_per_day=10.0)
        CalendarException.objects.create(
            calendar=six_day,
            exc_start=MONDAY + timedelta(days=1),
            exc_end=MONDAY + timedelta(days=1),
        )
        p = _project("P", six_day, None)
        for suffix, own in (("inherits", None), ("same", six_day), ("other", cal)):
            _u, tracked = _linked(f"tracked-{suffix}", calendar=own)
            _assign(_task(p, f"t-{suffix}", early_finish=SUNDAY), tracked, "0.5")
            user, _bare = _linked(f"bare-{suffix}", calendar=own)
            _task(p, f"b-{suffix}", early_finish=SUNDAY, assignee=user)

        rows = _project_engine_rows([p.pk], MONDAY, SUNDAY)[str(p.pk)]
        single = {
            row["resource_id"]: row
            for row in _compute_utilization_internal(p, MONDAY, SUNDAY, EVERY_BASELINE)
        }

        def shape(row: dict) -> tuple:
            return row["hours_per_day"], row["calendar_differs_from_project"], dict(row["_days"])

        assert {k: shape(v) for k, v in rows.items()} == {k: shape(v) for k, v in single.items()}
        inherits = next(r for r in rows.values() if r["resource_name"] == "bare-inherits")
        assert sorted(inherits["_days"]) == [
            "2026-03-02",
            "2026-03-04",
            "2026-03-05",
            "2026-03-06",
            "2026-03-07",
        ]
        assert inherits["_days"]["2026-03-07"]["hours"] == 10.0

    def test_unscheduled_deleted_deactivated_and_out_of_window_work_is_ignored(
        self, cal: Calendar
    ) -> None:
        p = _project("P", cal, None)
        week = timedelta(days=7)
        ignored = {
            "unscheduled": {"early_start": None, "scheduled_start": MONDAY},
            "deleted": {"is_deleted": True},
            "later": {"early_start": MONDAY + week, "early_finish": FRIDAY + week},
            "earlier": {"early_start": MONDAY - week, "early_finish": FRIDAY - week},
        }
        for name, fields in ignored.items():
            _assign(_task(p, name, **fields), Resource.objects.create(name=name, calendar=cal))
        gone = Resource.objects.create(name="gone", calendar=cal, is_deleted=True)
        _assign(_task(p, "deactivated"), gone)

        assert _project_engine_rows([p.pk], MONDAY, SUNDAY) == {}

    def test_load_starts_at_scheduled_start(self, cal: Calendar) -> None:
        r = Resource.objects.create(name="Span", calendar=cal)
        p = _project("P", cal, None)
        _assign(_task(p, "t", early_start=FRIDAY, scheduled_start=MONDAY), r)

        rows = _project_engine_rows([p.pk], MONDAY, SUNDAY)[str(p.pk)]

        assert len(rows[str(r.pk)]["_days"]) == 5

    def test_an_unlinked_bare_task_does_not_stop_the_estimates_after_it(
        self, cal: Calendar
    ) -> None:
        p = _project("P", cal, None)
        nobody = User.objects.create_user(username="no-resource", password="x")
        user, r = _linked("Linked", calendar=cal)
        _task(p, "a", assignee=nobody)
        _task(p, "b", assignee=user)

        assert list(_project_engine_rows([p.pk], MONDAY, SUNDAY)[str(p.pk)]) == [str(r.pk)]

    @pytest.mark.parametrize(
        ("start", "finish", "days"),
        [
            # Straddles the window on both sides: clipped to it.
            (-3, 9, [2, 3, 4, 5, 6]),
            # Touches the first and the last day of the window.
            (-7, 0, [2]),
            (4, 11, [6]),
            # Wholly outside it.
            (7, 11, []),
            (-7, -3, []),
        ],
    )
    def test_an_overridden_span_is_clipped_to_the_window(
        self, cal: Calendar, start: int, finish: int, days: list[int]
    ) -> None:
        r = Resource.objects.create(name="Mover", calendar=cal)
        p = _project("P", cal, None)
        # Stored with no dates at all, so only the override can bring it in.
        task = _task(p, "moved", early_start=None, early_finish=None)
        _assign(task, r)
        span = (MONDAY + timedelta(days=start), MONDAY + timedelta(days=finish))

        rows = _project_engine_rows([p.pk], MONDAY, FRIDAY, {str(task.pk): span})

        # A span wholly outside the window makes no row at all, not an empty one.
        assert {
            rid: sorted(row["_days"]) for rows_of in rows.values() for rid, row in rows_of.items()
        } == ({str(r.pk): [f"2026-03-0{d}" for d in days]} if days else {})

    def test_a_move_out_of_the_window_leaves_the_other_tasks_counted(self, cal: Calendar) -> None:
        r = Resource.objects.create(name="Mover", calendar=cal)
        p = _project("P", cal, None)
        moved = _task(p, "a-moved")
        kept = _task(p, "b-kept")
        for task in (moved, kept):
            _assign(task, r)
        later = (MONDAY + timedelta(days=14), MONDAY + timedelta(days=15))

        rows = _project_engine_rows([p.pk], MONDAY, SUNDAY, {str(moved.pk): later})

        day = rows[str(p.pk)][str(r.pk)]["_days"][MONDAY.isoformat()]
        assert day["tasks"] == [str(kept.pk)]


@pytest.mark.django_db
class TestPlannedHoursByWeek:
    def test_hours_per_person_project_and_week(self, cal: Calendar) -> None:
        """Hours on the project's own calendar, split by week, for the people asked for only."""
        ten = Calendar.objects.create(name="Ten", working_days=31, hours_per_day=10.0)
        _user, asked = _linked("Asked")
        _other_user, other = _linked("Other")
        long_day, normal = _project("A", ten, None), _project("B", cal, None)
        shared = _task(long_day, "t", early_finish=MONDAY + timedelta(days=8))
        _assign(shared, asked)
        _assign(shared, other)
        _assign(_task(normal, "u"), asked, "0.5")
        weeks = week_ranges(MONDAY, 3)

        planned = planned_hours_by_week([long_day.pk, normal.pk], weeks, [asked.pk])

        second = weeks[1][0]
        assert planned == {
            (str(asked.pk), str(long_day.pk), MONDAY): (50.0, False),
            (str(asked.pk), str(long_day.pk), second): (20.0, False),
            (str(asked.pk), str(normal.pk), MONDAY): (20.0, False),
        }

    def test_an_estimate_is_marked_and_nothing_asked_is_nothing(self, cal: Calendar) -> None:
        p = _project("P", cal, None)
        user, r = _linked("Bare")
        _task(p, "t", assignee=user)
        weeks = week_ranges(MONDAY, 1)

        assert planned_hours_by_week([p.pk], weeks, [r.pk]) == {
            (str(r.pk), str(p.pk), MONDAY): (40.0, True)
        }
        assert planned_hours_by_week([], weeks, [r.pk]) == {}
        assert planned_hours_by_week([p.pk], weeks, []) == {}

    def test_booking_projects_are_live_and_in_the_window(self, cal: Calendar) -> None:
        user, r = _linked("Busy")
        tracked, bare = _project("Tracked", cal, None), _project("Bare", cal, None)
        for name in ("a", "b"):
            _assign(_task(tracked, name), r)
        _task(bare, "c", assignee=user)
        later = MONDAY + timedelta(days=14)
        _assign(_task(_project("Later", cal, None), "d", early_start=later, early_finish=later), r)
        _assign(_task(_project("Trashed", cal, None, is_deleted=True), "e"), r)
        _assign(_task(_project("Draft", cal, None, lifecycle="draft"), "f"), r)
        _task(_project("Nobody", cal, None), "g")

        found = booking_project_ids([r.pk], MONDAY, SUNDAY)

        assert len(found) == 2
        assert set(found) == {tracked.pk, bare.pk}


@pytest.mark.django_db
class TestBareAssigneeResourceIds:
    def test_only_the_estimated_assignees_of_the_given_tasks(self, cal: Calendar) -> None:
        p = _project("P", cal, None)
        bare_user, bare = _linked("Bare")
        tracked_user, tracked = _linked("Tracked")
        other_user, _other = _linked("NotAsked")
        estimated = _task(p, "estimated", assignee=bare_user)
        owned = _task(p, "owned", assignee=tracked_user)
        _assign(owned, tracked, "0.5")
        _task(p, "not-asked", assignee=other_user)

        assert bare_assignee_resource_ids([estimated.pk, owned.pk]) == {str(bare.pk)}
        assert bare_assignee_resource_ids([]) == set()


# ---------------------------------------------------------------------------
# GET /me/people-load/{resource_id}/ — the tasks behind one cell (#5615)
# ---------------------------------------------------------------------------


def _open(client: APIClient, resource: Resource | uuid.UUID, **params: str) -> Response:
    pk = resource.pk if isinstance(resource, Resource) else resource
    return client.get(f"{URL}{pk}/", {"week_start": MONDAY.isoformat(), **params})


def _reconciled(client: APIClient, resource: Resource, week: date = MONDAY) -> dict:
    """The opened week, after checking that its rows add up to the page's own cell."""
    params = {"week_start": week.isoformat()}
    body = client.get(f"{URL}{resource.pk}/", params).json()
    page = client.get(URL, {**params, "weeks": 1}).json()
    assert body["cell"] == _week(page, resource.name)[0]
    assert body["scope"] == page["scope"]
    rows = [t for p in body["projects"] for t in p["tasks"]]
    assert body["task_count"] == len(rows) == sum(p["task_count"] for p in body["projects"])
    total = sum(t["booked_days"] for t in rows)
    assert total == pytest.approx(body["booked_days"])
    assert sum(p["booked_days"] for p in body["projects"]) == pytest.approx(total)
    assert all(t["booked_days"] == pytest.approx(t["units"] * t["working_days"]) for t in rows)
    if body["capacity_days"]:
        assert body["cell"]["load_pct"] == round(100 * total / body["capacity_days"])
    else:
        assert body["cell"]["load_pct"] is None
    assert body["cell"]["includes_estimate"] == any(t["is_estimate"] for t in rows)
    return body


@pytest.mark.django_db
class TestOpenedWeek:
    def test_two_projects_partial_week_estimate_and_completed_task_add_up(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        person = User.objects.create_user(username="fay", password="pw")
        fay = Resource.objects.create(name="Fay Oh", max_units="0.8", calendar=cal, user=person)
        other = Resource.objects.create(name="Other", max_units="1.0", calendar=cal)
        a = _project("Apollo", cal, viewer, code="APO")
        b = _project("Borealis", cal, viewer)
        # Starts the week before and ends on Tuesday: two of its days fall in this week.
        partial = _task(
            a, "Partial", early_start=MONDAY - timedelta(days=7), early_finish=MONDAY + timedelta(1)
        )
        _assign(partial, fay, "0.5")
        done = _task(a, "Done", status="COMPLETE")
        _assign(done, fay, "0.25")
        bare = _task(b, "Bare", early_finish=MONDAY + timedelta(days=2), assignee=person)
        # None of these is part of Fay's week.
        _task(b, "Done, no row", status="COMPLETE", assignee=person)
        _assign(_task(b, "Someone else's"), other)
        _assign(_task(b, "Zero"), fay, "0")
        _assign(_task(b, "Weekend", early_start=SUNDAY, early_finish=SUNDAY), fay)
        _assign(_task(b, "Undated", early_start=None, early_finish=None), fay)

        body = _reconciled(client, fay)

        assert body["resource_id"] == str(fay.pk)
        assert (body["name"], body["initials"]) == ("Fay Oh", "FO")
        assert body["window"] == {"start": MONDAY.isoformat(), "end": SUNDAY.isoformat()}
        assert body["as_of"]
        assert body["definitions"] == {"load_pct": METRIC_DEFINITIONS["people_load.load_pct"]}
        assert (body["booked_days"], body["capacity_days"], body["task_count"]) == (5.25, 4.0, 3)
        assert body["cell"]["load_pct"] == 131
        assert body["projects"] == [
            {
                "id": str(b.pk),
                "name": "Borealis",
                "code": b.code,
                "booked_days": 3.0,
                "booking": None,
                "task_count": 1,
                "tasks": [
                    {
                        "id": str(bare.pk),
                        "name": "Bare",
                        "status": "NOT_STARTED",
                        "start": MONDAY.isoformat(),
                        "finish": (MONDAY + timedelta(days=2)).isoformat(),
                        "units": 1.0,
                        "working_days": 3,
                        "booked_days": 3.0,
                        "is_estimate": True,
                    }
                ],
            },
            {
                "id": str(a.pk),
                "name": "Apollo",
                "code": "APO",
                "booked_days": 2.25,
                "booking": None,
                "task_count": 2,
                "tasks": [
                    {
                        "id": str(done.pk),
                        "name": "Done",
                        "status": "COMPLETE",
                        "start": MONDAY.isoformat(),
                        "finish": FRIDAY.isoformat(),
                        "units": 0.25,
                        "working_days": 5,
                        "booked_days": 1.25,
                        "is_estimate": False,
                    },
                    {
                        "id": str(partial.pk),
                        "name": "Partial",
                        "status": "NOT_STARTED",
                        "start": (MONDAY - timedelta(days=7)).isoformat(),
                        "finish": (MONDAY + timedelta(days=1)).isoformat(),
                        "units": 0.5,
                        "working_days": 2,
                        "booked_days": 1.0,
                        "is_estimate": False,
                    },
                ],
            },
        ]

    def test_the_tasks_own_span_start_is_shown(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        gil = Resource.objects.create(name="Gil", max_units="1.0", calendar=cal)
        started = _task(
            _project("P", cal, viewer),
            "Started",
            early_start=FRIDAY,
            early_finish=FRIDAY,
            scheduled_start=MONDAY,
        )
        _assign(started, gil)

        row = _reconciled(client, gil)["projects"][0]["tasks"][0]
        assert (row["start"], row["working_days"]) == (MONDAY.isoformat(), 5)

    def test_projects_with_different_day_lengths_add_up(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        long_days = Calendar.objects.create(name="Long", working_days=31, hours_per_day=10.0)
        hal = Resource.objects.create(name="Hal", max_units="1.0")
        _book(_project("Long", long_days, viewer), hal, "0.6", MONDAY, FRIDAY)
        _book(_project("Std", cal, viewer), hal, "0.33", MONDAY, FRIDAY)

        body = _reconciled(client, hal)
        assert (body["booked_days"], body["cell"]["load_pct"]) == (4.65, 93)

    def test_time_off_removes_days_from_tasks_and_capacity_without_saying_why(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        own = Calendar.objects.create(name="Ida's", working_days=31, hours_per_day=8.0)
        CalendarException.objects.create(
            calendar=own, exc_start=MONDAY, exc_end=MONDAY + timedelta(1), description="Surgery"
        )
        ida = Resource.objects.create(name="Ida", max_units="1.0", calendar=own)
        _book(_project("P", cal, viewer), ida, "1.0", MONDAY, FRIDAY)

        body = _reconciled(client, ida)
        assert (body["booked_days"], body["capacity_days"]) == (3.0, 3.0)
        assert "Surgery" not in str(body)

    def test_a_week_with_no_capacity_still_lists_what_is_booked(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        joy = Resource.objects.create(name="Joy", max_units="0", calendar=cal)
        _book(_project("P", cal, viewer), joy, "0.5", MONDAY, FRIDAY)

        body = _reconciled(client, joy)
        assert body["cell"]["reason"] == "no_capacity" and body["cell"]["overallocated"] is True
        assert (body["booked_days"], body["capacity_days"]) == (2.5, 0.0)

    def test_the_list_is_capped_and_the_totals_are_not(
        self, client: APIClient, viewer: object, cal: Calendar, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(utilization, "PERSON_WEEK_TASK_LIMIT", 1)
        kim = Resource.objects.create(name="Kim", max_units="1.0", calendar=cal)
        _book(_project("Small", cal, viewer), kim, "0.2", MONDAY, FRIDAY)
        _book(_project("Large", cal, viewer), kim, "0.5", MONDAY, FRIDAY)

        body = _open(client, kim).json()
        assert (body["booked_days"], body["task_count"]) == (3.5, 2)
        assert [(p["name"], p["booked_days"], p["task_count"]) for p in body["projects"]] == [
            ("Large", 2.5, 1),
            ("Small", 1.0, 1),
        ]
        assert [len(p["tasks"]) for p in body["projects"]] == [1, 0]

    def test_any_day_opens_its_week(self, client: APIClient, viewer: object, cal: Calendar) -> None:
        lee = Resource.objects.create(name="Lee", max_units="1.0", calendar=cal)
        _book(_project("P", cal, viewer), lee, "0.5", MONDAY, FRIDAY)
        body = _open(client, lee, week_start=SUNDAY.isoformat()).json()
        assert body["cell"]["week_start"] == MONDAY.isoformat()
        assert body["booked_days"] == 2.5


@pytest.mark.django_db
class TestOpenedWeekPopulation:
    def test_projects_the_viewer_cannot_read_load_on_leave_no_trace(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        from trueppm_api.apps.projects import signal_privacy_services as svc

        mia = Resource.objects.create(name="Mia", max_units="1.0", calendar=cal)
        mine = _project("Mine", cal, viewer)
        # An Admin reads the capacity signal at a band its default audience leaves out.
        withheld = _project("Withheld one", cal, viewer, role=Role.ADMIN)
        svc.get_or_create_policy(withheld)
        hidden = [
            withheld,
            _project("Member one", cal, viewer, role=Role.MEMBER),
            _project("Foreign one", cal, None),
            _project("Draft one", cal, viewer, lifecycle="draft"),
        ]
        _book(mine, mia, "0.5", MONDAY, FRIDAY)
        hidden_tasks = [_book(p, mia, "0.5", MONDAY, FRIDAY) for p in hidden]

        body = _reconciled(client, mia)

        assert [p["name"] for p in body["projects"]] == ["Mine"]
        assert body["booked_days"] == 2.5
        assert body["scope"]["withheld_project_count"] == 2
        assert body["scope"]["capacity_withheld_project_count"] == 1
        text = str(body)
        for obj in (*hidden, *hidden_tasks):
            assert str(obj.pk) not in text
        for project in hidden:
            assert project.name not in text

    def test_a_person_outside_the_scope_reads_like_an_unknown_id(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        """Each of these exists; none may answer differently from an id that does not."""
        from trueppm_api.apps.projects import signal_privacy_services as svc

        _project("Mine", cal, viewer)
        withheld = _project("Withheld", cal, viewer, role=Role.ADMIN)
        svc.get_or_create_policy(withheld)
        people = []
        for i, project in enumerate(
            (
                withheld,
                _project("Member", cal, viewer, role=Role.MEMBER),
                _project("Foreign", cal, None),
                _project("Draft", cal, viewer, lifecycle="draft"),
            )
        ):
            res = Resource.objects.create(name=f"N{i}", max_units="1.0", calendar=cal)
            ProjectResource.objects.create(project=project, resource=res)
            _book(project, res, "0.5", MONDAY, FRIDAY)
            people.append(res)
        people.append(Resource.objects.create(name="Unbooked", max_units="1.0"))

        unknown = _open(client, uuid.uuid4())
        assert unknown.status_code == 404
        for res in people:
            got = _open(client, res)
            assert (got.status_code, got.json()) == (404, unknown.json()), res.name

    def test_with_no_project_in_scope_everyone_is_a_404(
        self, client: APIClient, cal: Calendar
    ) -> None:
        assert _open(client, Resource.objects.create(name="N", max_units="1.0")).status_code == 404

    def test_a_deactivated_person_is_a_404(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        gone = Resource.objects.create(name="Gone", max_units="1.0", is_deleted=True)
        _book(_project("P", cal, viewer), gone, "0.5", MONDAY, FRIDAY)
        assert _open(client, gone).status_code == 404

    def test_an_empty_week_of_someone_the_page_can_show_is_not_a_404(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        """Every 0% cell opens: idle on the roster, or loaded only in another week."""
        project = _project("P", cal, viewer)
        idle = Resource.objects.create(name="Idle", max_units="1.0", calendar=cal)
        ProjectResource.objects.create(project=project, resource=idle)
        later = Resource.objects.create(name="Later", max_units="1.0", calendar=cal)
        next_week = MONDAY + timedelta(days=7)
        _book(project, later, "0.5", next_week, next_week)
        person = User.objects.create_user(username="est", password="pw")
        estimated = Resource.objects.create(name="Est", max_units="1.0", calendar=cal, user=person)
        _task(project, "Bare", early_start=next_week, early_finish=next_week, assignee=person)

        for res in (idle, later, estimated):
            body = _open(client, res).json()
            assert (body["booked_days"], body["capacity_days"]) == (0.0, 5.0), res.name
            assert (body["cell"]["load_pct"], body["projects"]) == (0, []), res.name

    def test_work_the_page_never_counts_does_not_put_a_person_in_scope(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        project = _project("P", cal, viewer)
        undated = Resource.objects.create(name="Undated", max_units="1.0")
        _assign(_task(project, "U", early_start=None, early_finish=None), undated)
        person = User.objects.create_user(username="dup", password="pw")
        next_week = MONDAY + timedelta(days=7)
        # The estimate lands on the first of a user's resources by name, never the second.
        Resource.objects.create(name="A dup", max_units="1.0", user=person)
        second = Resource.objects.create(name="B dup", max_units="1.0", user=person)
        _task(project, "Bare", early_start=next_week, early_finish=next_week, assignee=person)
        finisher = User.objects.create_user(username="fin", password="pw")
        finished = Resource.objects.create(name="Fin", max_units="1.0", user=finisher)
        _task(project, "Done", status="COMPLETE", assignee=finisher)

        for res in (undated, second, finished):
            assert _open(client, res).status_code == 404, res.name

    def test_program_narrows_the_projects_and_the_people(
        self, client: APIClient, viewer: object, cal: Calendar
    ) -> None:
        program = Program.objects.create(name="Prog")
        inside = _project("In", cal, viewer, program=program)
        outside = _project("Out", cal, viewer)
        both = Resource.objects.create(name="Both", max_units="1.0", calendar=cal)
        only_out = Resource.objects.create(name="Only out", max_units="1.0", calendar=cal)
        for project, res in ((inside, both), (outside, both), (outside, only_out)):
            _book(project, res, "0.5", MONDAY, FRIDAY)

        body = _open(client, both, program=str(program.pk)).json()
        assert [p["name"] for p in body["projects"]] == ["In"]
        assert body["cell"]["load_pct"] == 50
        assert body["scope"]["program_id"] == str(program.pk)
        assert _open(client, only_out, program=str(program.pk)).status_code == 404

    def test_anonymous_and_bad_params_are_refused(self, client: APIClient, viewer: object) -> None:
        some = uuid.uuid4()
        assert _open(APIClient(), some).status_code == 401
        assert "week_start" in _open(client, some, week_start="nope").json()
        assert "program" in _open(client, some, program="nope").json()

    @pytest.mark.parametrize(
        ("scope", "expected"), [(SCOPE_MCP_READ, 401), (SCOPE_LEGACY_FULL, 200)]
    )
    def test_a_token_is_answered_as_on_the_page(
        self, viewer: object, cal: Calendar, scope: str, expected: int
    ) -> None:
        """An agent token cannot open the page's cells one at a time instead of the page."""
        ned = Resource.objects.create(name="Ned", max_units="1.0", calendar=cal)
        _book(_project("P", cal, viewer), ned, "0.5", MONDAY, FRIDAY)
        raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
        ApiToken.objects.create(
            owner=viewer,
            name="t",
            token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
            token_hash=sha256_hex(raw),
            created_by=viewer,
            scopes=[scope],
            expires_at=timezone.now() + timedelta(days=30),
        )
        bearer = APIClient()
        bearer.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
        assert bearer.get(URL).status_code == expected
        assert _open(bearer, ned).status_code == expected


@pytest.mark.django_db
def test_opened_week_query_count_does_not_grow(
    client: APIClient, viewer: object, cal: Calendar
) -> None:
    person = User.objects.create_user(username="q", password="pw")
    ola = Resource.objects.create(name="Ola", max_units="1.0", calendar=cal, user=person)

    def add(name: str) -> None:
        project = _project(name, cal, viewer)
        for i in range(2):
            _book(project, ola, "0.2", MONDAY, FRIDAY)
            _task(project, f"Bare {i}", assignee=person)
        _book(project, Resource.objects.create(name=name, max_units="1.0"), "1.0", MONDAY, FRIDAY)

    def run() -> int:
        with CaptureQueriesContext(connection) as ctx:
            assert _open(client, ola).status_code == 200
        return len(ctx.captured_queries)

    add("P0")
    baseline = run()
    for i in range(1, 5):
        add(f"P{i}")
    assert run() == baseline
    assert baseline <= 23
