"""``GET /me/capacity-what-if/``: one modeled hire, nothing written (#4807).

The fixture's answer is worked out by hand. Two engineers at full time, 13 weeks from
Monday 2026-03-02 (week 0):

- Ana is booked at 140% in weeks 0-9 on project A: 2.0 unit-days over each week.
- Ben is booked at 120% in weeks 2-5 on project B: 1.0 unit-day over each week.

That is 10 + 4 = 14 person-weeks over 100%, peak 140%. A hire who starts in week 4 and
ramps over 4 weeks from 25% can take 1.25, 2.1875, 3.125, 4.0625 and then 5 unit-days:

- weeks 0-3 come before the start: 4 (Ana) + 2 (Ben) = 6 remain.
- week 4: Ana needs 2.0 and gets 1.25 (140 -> 115%); Ben gets nothing (120%). 2 remain.
- week 5: Ana gets her 2.0; Ben gets 0.1875 of 1.0 (120 -> 116%). 1 remains.
- week 6 on: Ana's 2.0 fits every week. 0 remain.

So 14 -> 9, and the peak from week 4 goes 140% -> 120%.
"""

from __future__ import annotations

import uuid
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.capacity_whatif import HireInputs
from trueppm_api.apps.projects.metric_provenance import (
    CAPACITY_WHATIF_DEFINED,
    definitions_by_field,
)
from trueppm_api.apps.projects.models import Calendar, Program, Project, Task
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

User = get_user_model()

MONDAY = date(2026, 3, 2)
URL = "/api/v1/me/capacity-what-if/"
PEOPLE_LOAD = "/api/v1/me/people-load/"


def week(n: int) -> date:
    return MONDAY + timedelta(weeks=n)


@pytest.fixture(autouse=True)
def _clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pin "this week" to the fixture's week 0 (a Wednesday, so the snap is exercised)."""
    for module in ("capacity_whatif_views", "people_load_views"):
        monkeypatch.setattr(
            f"trueppm_api.apps.projects.{module}.project_today", lambda _p: date(2026, 3, 4)
        )


@pytest.fixture
def cal(db: object) -> Calendar:
    return Calendar.objects.create(name="Std", working_days=31, hours_per_day=8.0)


@pytest.fixture
def viewer(db: object) -> Any:
    return User.objects.create_user(username="rm", password="pw")


@pytest.fixture
def client(viewer: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=viewer)
    return c


def _project(name: str, cal: Calendar, viewer: Any, role: int = Role.SCHEDULER, **kw: Any) -> Any:
    project = Project.objects.create(name=name, start_date=MONDAY, calendar=cal, **kw)
    if viewer is not None:
        ProjectMembership.objects.create(project=project, user=viewer, role=role)
    return project


def _book(project: Any, resource: Resource, units: str, first: int, last: int) -> None:
    """Book *resource* from the Monday of week *first* to the Friday of week *last*."""
    task = Task.objects.create(
        project=project,
        name="T",
        duration=5,
        early_start=week(first),
        early_finish=week(last) + timedelta(days=4),
    )
    TaskResource.objects.create(task=task, resource=resource, units=units)


def _person(name: str, role: str, cal: Calendar) -> Resource:
    return Resource.objects.create(name=name, job_role=role, max_units="1.0", calendar=cal)


@pytest.fixture
def world(cal: Calendar, viewer: Any) -> dict[str, Any]:
    ana = _person("Ana", "Backend engineer", cal)
    ben = _person("Ben", "backend  Engineer", cal)
    a = _project("Atlas", cal, viewer)
    b = _project("Borealis", cal, viewer)
    _book(a, ana, "1.4", 0, 9)
    _book(b, ben, "1.2", 2, 5)
    return {"ana": ana, "ben": ben, "a": a, "b": b}


HIRE = {
    "role": "Backend engineer",
    "start": week(4).isoformat(),
    "ramp_weeks": 4,
    "ramp_from": 25,
    "capacity": 100,
}


def _get(client: APIClient, **params: Any) -> dict[str, Any]:
    resp = client.get(URL, {**HIRE, **params})
    assert resp.status_code == 200, resp.content
    body: dict[str, Any] = resp.json()
    return body


def _loads(rows: list[dict[str, Any]], name: str) -> list[int | None]:
    return [c["load_pct"] for c in next(r for r in rows if r["name"] == name)["cells"]]


@pytest.mark.django_db
def test_an_agent_with_the_role_is_not_counted_or_relieved(
    client: APIClient, world: dict[str, Any], cal: Calendar
) -> None:
    bot = Resource.objects.create(
        name="Bot",
        job_role="Backend engineer",
        resource_kind="ai_agent",
        max_units="1",
        calendar=cal,
    )
    _book(world["a"], bot, "2.0", 4, 9)

    body = _get(client)

    assert [r["people_count"] for r in body["roles"]] == [2]
    assert "Bot" not in {r["name"] for r in body["before"] + body["after"]}
    # Its overflow neither takes the seat nor counts as another role's.
    assert body["over_person_weeks"] == {"before": 14, "after": 9}
    assert body["remaining"]["other_roles"] == 0


@pytest.mark.django_db
@pytest.mark.usefixtures("world")
class TestKnownAnswer:
    def test_overflow_moves_to_the_seat_from_the_start_week(self, client: APIClient) -> None:
        body = _get(client)

        assert body["weeks"] == [week(i).isoformat() for i in range(13)]
        assert _loads(body["before"], "Ana") == [140] * 10 + [0] * 3
        assert _loads(body["before"], "Ben") == [0, 0, 120, 120, 120, 120] + [0] * 7
        assert _loads(body["after"], "Ana") == [140] * 4 + [115] + [100] * 5 + [0] * 3
        assert _loads(body["after"], "Ben") == [0, 0, 120, 120, 120, 116] + [0] * 7
        assert [c["load_pct"] for c in body["seat"]] == (
            [None] * 4 + [100, 100, 64, 49, 40, 40, 0, 0, 0]
        )
        assert body["over_person_weeks"] == {"before": 14, "after": 9}
        assert body["peak_after_start_pct"] == {"before": 140, "after": 120}
        assert body["remaining"] == {
            "before_start": 6,
            "seat_full": 3,
            "other_projects": 0,
            "other_roles": 0,
        }
        assert body["reason"] is None
        assert body["as_of"]
        assert body["definitions"] == definitions_by_field(CAPACITY_WHATIF_DEFINED)

    def test_the_two_grids_list_the_same_people_in_the_same_order(self, client: APIClient) -> None:
        body = _get(client)
        assert [r["name"] for r in body["before"]] == ["Ana", "Ben"]
        assert [r["resource_id"] for r in body["after"]] == [
            r["resource_id"] for r in body["before"]
        ]

    def test_a_start_after_the_overflow_weeks_fixes_nothing(self, client: APIClient) -> None:
        body = _get(client, start=week(10).isoformat())
        assert body["over_person_weeks"] == {"before": 14, "after": 14}
        assert body["remaining"]["before_start"] == 14
        assert body["remaining"]["seat_full"] == body["remaining"]["other_projects"] == 0
        assert body["peak_after_start_pct"] == {"before": 0, "after": 0}
        assert [r["cells"] for r in body["after"]] == [r["cells"] for r in body["before"]]

    def test_a_start_after_the_window_has_no_peak(self, client: APIClient) -> None:
        body = _get(client, start=week(20).isoformat())
        assert body["over_person_weeks"] == {"before": 14, "after": 14}
        assert body["remaining"]["before_start"] == 14
        assert body["peak_after_start_pct"] == {"before": None, "after": None}
        assert {c["reason"] for c in body["seat"]} == {"no_capacity"}

    def test_a_midweek_start_counts_from_the_next_monday(self, client: APIClient) -> None:
        body = _get(client, start=(week(4) + timedelta(days=1)).isoformat(), ramp_weeks=0)
        assert body["inputs"]["start_week"] == week(5).isoformat()
        assert _loads(body["after"], "Ana")[4:6] == [140, 100]

    def test_no_ramp_and_a_part_time_seat(self, client: APIClient) -> None:
        """40% of a week is 2.0 unit-days: Ana's overflow fits, Ben's never does."""
        body = _get(client, ramp_weeks=0, capacity=40)
        assert _loads(body["after"], "Ana")[4:10] == [100] * 6
        assert _loads(body["after"], "Ben")[4:6] == [120, 120]
        assert body["remaining"]["seat_full"] == 2

    def test_only_chosen_projects_give_up_work(
        self, client: APIClient, world: dict[str, Any]
    ) -> None:
        body = _get(client, projects=str(world["b"].pk))
        assert _loads(body["after"], "Ana") == _loads(body["before"], "Ana")
        assert _loads(body["after"], "Ben")[4:6] == [100, 100]
        assert body["remaining"] == {
            "before_start": 6,
            "seat_full": 0,
            "other_projects": 6,
            "other_roles": 0,
        }
        assert body["inputs"]["project_ids"] == [str(world["b"].pk)]
        assert [p["name"] for p in body["projects"]] == ["Atlas", "Borealis"]

    def test_an_empty_project_list_means_none(self, client: APIClient) -> None:
        body = _get(client, projects="")
        assert body["inputs"]["project_ids"] == []
        assert body["over_person_weeks"]["after"] == 14
        assert body["remaining"]["other_projects"] == 8

    def test_another_role_is_untouched_and_counted_apart(
        self, client: APIClient, world: dict[str, Any], cal: Calendar
    ) -> None:
        dee = _person("Dee", "Designer", cal)
        _book(world["a"], dee, "1.5", 6, 8)
        body = _get(client)
        assert [r["name"] for r in body["before"]] == ["Ana", "Ben"]
        assert body["over_person_weeks"] == {"before": 14, "after": 9}
        assert body["remaining"]["other_roles"] == 3
        assert body["roles"] == [
            {"role": "Backend engineer", "people_count": 2, "over_person_weeks": 14},
            {"role": "Designer", "people_count": 1, "over_person_weeks": 3},
        ]

    def test_defaults_pick_the_most_overloaded_role_and_a_start_in_four_weeks(
        self, client: APIClient, world: dict[str, Any], cal: Calendar
    ) -> None:
        _book(world["a"], _person("Dee", "Architect", cal), "1.5", 0, 0)
        body = client.get(URL).json()
        assert body["inputs"] == {
            "role": "Backend engineer",
            "start": week(4).isoformat(),
            "start_week": week(4).isoformat(),
            "ramp_weeks": 4,
            "ramp_from_pct": 25,
            "capacity_pct": 100,
            "project_ids": sorted([str(world["a"].pk), str(world["b"].pk)]),
        }
        assert body["over_person_weeks"] == {"before": 14, "after": 9}

    def test_before_is_the_people_capacity_views_own_figures(self, client: APIClient) -> None:
        """One owner per metric (ADR-1314): the same person reads the same load on both."""
        people = client.get(PEOPLE_LOAD, {"weeks": 13}).json()["people"]
        assert _get(client)["before"] == people

    def test_work_booked_with_no_capacity_moves_whole(
        self, client: APIClient, world: dict[str, Any], cal: Calendar
    ) -> None:
        """No capacity is over with no percent; taking all of the work clears the week."""
        cy = Resource.objects.create(
            name="Cy", job_role="Backend engineer", max_units="0", calendar=cal
        )
        _book(world["a"], cy, "0.4", 9, 9)
        body = _get(client)
        before, after = (
            next(r for r in body[grid] if r["name"] == "Cy")["cells"][9]
            for grid in ("before", "after")
        )
        assert (before["load_pct"], before["overallocated"]) == (None, True)
        assert (after["load_pct"], after["overallocated"]) == (None, False)
        # Cy's 2.0 unit-days and Ana's 2.0 both fit in the seat's 5.
        assert body["seat"][9]["load_pct"] == 80
        assert body["over_person_weeks"] == {"before": 15, "after": 9}


@pytest.mark.django_db
class TestScope:
    """The population is the People capacity view's, and an input cannot widen it."""

    def test_a_program_the_viewer_cannot_see_contributes_nothing(
        self, client: APIClient, world: dict[str, Any], cal: Calendar
    ) -> None:
        baseline = _get(client)
        hidden_program = Program.objects.create(name="Hidden")
        hidden = _project("Secret", cal, None, program=hidden_program)
        zoe = _person("Zoe", "Backend engineer", cal)
        ProjectResource.objects.create(project=hidden, resource=zoe)
        _book(hidden, zoe, "2.0", 0, 12)
        _book(hidden, _person("Quin", "Astrologer", cal), "2.0", 0, 12)
        # A person the viewer does see, over-booked further where they cannot look.
        _book(hidden, world["ben"], "1.0", 0, 12)

        body = _get(client)
        assert {**body, "as_of": None} == {**baseline, "as_of": None}

        # Asking for the hidden project by id reads the same as asking for one that
        # does not exist: skipped, counted, and not named.
        named = client.get(URL, {**HIRE, "projects": str(hidden.pk)})
        missing = client.get(URL, {**HIRE, "projects": str(uuid.uuid4())})
        assert named.json()["ignored_project_count"] == 1
        assert {**named.json(), "as_of": None} == {**missing.json(), "as_of": None}
        for text in ("Secret", "Zoe", "Quin", "Astrologer", str(hidden.pk)):
            assert text not in named.content.decode()

    def test_a_role_only_on_a_hidden_project_reads_as_a_role_nobody_has(
        self, client: APIClient, world: dict[str, Any], cal: Calendar
    ) -> None:
        hidden = _project("Secret", cal, None)
        _book(hidden, _person("Quin", "Astrologer", cal), "2.0", 0, 12)
        body = _get(client, role="Astrologer")
        assert body["reason"] == "no_people_in_role"
        assert body["before"] == body["after"] == body["seat"] == []
        assert body["over_person_weeks"] == {"before": 0, "after": 0}

    def test_a_program_role_alone_and_a_member_role_add_nothing(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        program = Program.objects.create(name="P")
        ProgramMembership.objects.create(program=program, user=viewer, role=Role.ADMIN)
        in_program = _project("InProgram", cal, None, program=program)
        member_of = _project("MemberOf", cal, viewer, role=Role.MEMBER)
        for project in (in_program, member_of):
            _book(project, _person(f"On {project.name}", "Engineer", cal), "2.0", 0, 12)
        body = client.get(URL).json()
        assert body["reason"] == "no_projects"
        assert body["scope"]["withheld_project_count"] == 1
        assert body["projects"] == body["roles"] == body["before"] == []
        assert "On " not in str(body)

    def test_a_withheld_capacity_signal_is_said(
        self, client: APIClient, world: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            "trueppm_api.apps.projects.signal_privacy_services.can_read_signal_for_projects",
            lambda _r, ids, _s: dict.fromkeys(ids, False),
        )
        body = _get(client)
        assert body["reason"] == "all_withheld"
        assert body["scope"]["capacity_withheld_project_count"] == 2
        assert body["before"] == body["projects"] == []

    def test_nobody_has_a_job_role(self, client: APIClient, viewer: Any, cal: Calendar) -> None:
        project = _project("Solo", cal, viewer)
        _book(project, _person("Ana", "", cal), "1.5", 0, 1)
        body = client.get(URL).json()
        assert body["reason"] == "no_roles"
        assert body["inputs"]["role"] is None
        assert body["remaining"]["other_roles"] == 2

    def test_an_empty_roster(self, client: APIClient, viewer: Any, cal: Calendar) -> None:
        _project("Solo", cal, viewer)
        assert client.get(URL).json()["reason"] == "no_people"

    def test_sign_in_is_required(self) -> None:
        assert APIClient().get(URL).status_code == 401


@pytest.mark.django_db
class TestStateless:
    def test_nothing_is_written(self, client: APIClient, world: dict[str, Any]) -> None:
        """No statement but a read runs, so no table can have gained or changed a row."""
        with CaptureQueriesContext(
            connection,
        ) as ctx:
            _get(client, projects=str(world["a"].pk))
        verbs = {q["sql"].lstrip("( ").split(None, 1)[0].upper() for q in ctx.captured_queries}
        assert ctx.captured_queries
        assert verbs <= {"SELECT", "SAVEPOINT", "RELEASE"}

    @pytest.mark.usefixtures("world")
    def test_no_write_method(self, client: APIClient) -> None:
        for method in ("post", "put", "patch", "delete"):
            assert getattr(client, method)(URL, HIRE).status_code == 405

    def test_query_count_does_not_grow_with_people_or_projects(
        self, client: APIClient, world: dict[str, Any], viewer: Any, cal: Calendar
    ) -> None:
        _get(client)
        with CaptureQueriesContext(connection) as few:
            _get(client)
        for i in range(4):
            project = _project(f"More {i}", cal, viewer)
            for j in range(3):
                _book(project, _person(f"P{i}{j}", "Backend engineer", cal), "1.3", 0, 12)
        with CaptureQueriesContext(connection) as many:
            _get(client)
        assert len(many) == len(few)


@pytest.mark.django_db
class TestParameters:
    @pytest.mark.parametrize(
        ("name", "value"),
        [
            ("start", "soon"),
            ("start", "9999-12-31"),
            ("ramp_weeks", "14"),
            ("ramp_weeks", "-1"),
            ("ramp_from", "101"),
            ("capacity", "0"),
            ("capacity", "101"),
            ("projects", "not-a-uuid"),
            ("role", "x" * 121),
        ],
    )
    def test_bad_input_is_a_400_on_its_own_key(
        self, client: APIClient, name: str, value: str
    ) -> None:
        resp = client.get(URL, {name: value})
        assert resp.status_code == 400
        assert list(resp.json()) == [name]

    def test_a_start_in_the_past_is_part_way_through_the_ramp(self) -> None:
        hire = HireInputs(
            start=MONDAY - timedelta(weeks=2),
            ramp_weeks=4,
            ramp_from_pct=20,
            capacity_pct=100,
            project_ids=set(),
        )
        assert [hire.seat_unit_days(week(i)) for i in range(3)] == [3.0, 4.0, 5.0]

    def test_the_earliest_date_is_answered(self, client: APIClient) -> None:
        assert client.get(URL, {"start": "0001-01-01"}).status_code == 200
