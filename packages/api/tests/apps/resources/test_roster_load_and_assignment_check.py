"""Roster load read, and the ceiling check on a task assignment (ADR-1500)."""

from __future__ import annotations

import datetime
import uuid
from decimal import Decimal
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    CalendarException,
    Project,
    ProjectLifecycle,
    Sprint,
    Task,
    TaskActivityEvent,
)
from trueppm_api.apps.resources import allocation_views
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership

User = get_user_model()

ASSIGN = "/api/v1/task-resources/"


def monday() -> datetime.date:
    """Next week's Monday: the assignment check leaves out days already past."""
    today = timezone.localdate()
    return today + datetime.timedelta(days=7 - today.weekday())


def date(offset: int) -> datetime.date:
    return monday() + datetime.timedelta(days=offset)


def day(offset: int) -> str:
    return date(offset).isoformat()


def client_for(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user)
    return client


@pytest.fixture
def world(db: Any) -> dict[str, Any]:
    cal = Calendar.objects.create(name="Std")
    booker = User.objects.create_user(username="rm", password="x")
    person_user = User.objects.create_user(username="aisha", password="x")
    mine = Project.objects.create(name="Mine", start_date=date(0), calendar=cal)
    home = Project.objects.create(name="Home", start_date=date(0), calendar=cal)
    theirs = Project.objects.create(name="Secret", start_date=date(0), calendar=cal)
    for project in (mine, home):
        ProjectMembership.objects.create(user=booker, project=project, role=Role.SCHEDULER)
    person = Resource.objects.create(name="Aisha", calendar=cal, user=person_user, job_role="Dev")
    ProjectResource.objects.create(project=mine, resource=person)
    task = Task.objects.create(
        project=mine,
        name="Build",
        duration=5,
        status="NOT_STARTED",
        early_start=date(7),
        early_finish=date(11),
    )
    return {
        "cal": cal,
        "booker": booker,
        "mine": mine,
        "home": home,
        "theirs": theirs,
        "person": person,
        "task": task,
        "client": client_for(booker),
    }


def book(project: Project, resource: Resource, pct: int, first: int = 0, last: int = 18) -> None:
    ProjectResource.objects.update_or_create(
        project=project,
        resource=resource,
        defaults={"share_pct": pct, "share_start": date(first), "share_end": date(last)},
    )


def baseline(world: dict[str, Any], percent: int, **bounds: Any) -> None:
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(),
        user=world["person"].user,
        availability_percent=percent,
        **bounds,
    )


def roster(world: dict[str, Any], client: APIClient | None = None, **query: Any) -> Any:
    return (client or world["client"]).get(
        f"/api/v1/projects/{world['mine'].pk}/roster-load/", {"start": day(0), **query}
    )


def person_row(world: dict[str, Any], client: APIClient | None = None, **query: Any) -> Any:
    response = roster(world, client, **query)
    assert response.status_code == 200, response.data
    (row,) = [p for p in response.json()["people"] if p["resource"] == str(world["person"].pk)]
    return row


def shares(lines: list[dict[str, Any]]) -> list[tuple[str, str | None, float | None]]:
    return [(c["kind"], c["project_name"], c["pct"]) for c in lines]


def check(world: dict[str, Any], client: APIClient | None = None, **overrides: Any) -> Any:
    query = {
        "task": str(world["task"].pk),
        "resource": str(world["person"].pk),
        "units": "0.60",
        **overrides,
    }
    return (client or world["client"]).get(
        f"/api/v1/projects/{world['mine'].pk}/assignment-check/", query
    )


def assign(world: dict[str, Any], **overrides: Any) -> Any:
    body = {
        "task": str(world["task"].pk),
        "resource": str(world["person"].pk),
        "units": "0.60",
        **overrides,
    }
    return world["client"].post(ASSIGN, body, format="json")


# ── roster load ──────────────────────────────────────────────────────────


def test_a_row_names_booking_ceiling_peak_and_every_visible_share(world: dict[str, Any]) -> None:
    book(world["mine"], world["person"], 60)
    book(world["home"], world["person"], 60, 7, 11)
    row = person_row(world)
    assert row["booking"] == {"share_pct": 60, "start": day(0), "end": day(18)}
    assert (row["ceiling_pct"], row["peak_pct"], row["over"]) == (100.0, 120.0, True)
    assert (row["peak_week"], row["reason"]) == (day(7), None)
    assert shares(row["shares"]) == [
        ("this_project", "Mine", 60.0),
        ("other_project", "Home", 60.0),
    ]
    assert (row["resource_name"], row["role_title"]) == ("Aisha", "Dev")


def test_everyone_rostered_is_listed_the_unbooked_included(world: dict[str, Any]) -> None:
    ProjectResource.objects.create(
        project=world["mine"],
        resource=Resource.objects.create(name="Ben", max_units=Decimal("0.5")),
    )
    gone = Resource.objects.create(name="Gone", is_deleted=True)
    ProjectResource.objects.create(project=world["mine"], resource=gone)
    people = roster(world).json()["people"]
    assert [p["resource_name"] for p in people] == ["Aisha", "Ben"]
    # Nothing booked and nothing hidden is a true 0, which is not the withheld null.
    ben = people[1]
    assert (ben["booking"], ben["peak_pct"], ben["ceiling_pct"]) == (None, 0.0, 50.0)
    assert (ben["over"], ben["reason"], ben["shares"]) == (False, None, [])


def test_other_work_the_caller_cannot_read_is_one_unnamed_withheld_line(
    world: dict[str, Any],
) -> None:
    second = Project.objects.create(name="Hush", start_date=date(0), calendar=world["cal"])
    book(world["mine"], world["person"], 30)
    book(world["theirs"], world["person"], 40, 7, 11)
    book(second, world["person"], 45, 7, 11)
    response = roster(world)
    row = person_row(world)
    # 30 + 40 + 45 is over, and says so; no figure that includes the hidden part is shown.
    assert (row["peak_pct"], row["reason"], row["over"]) == (None, "withheld", True)
    assert row["peak_week"] == day(7)
    assert shares(row["shares"]) == [("this_project", "Mine", 30.0), ("other_work", None, None)]
    text = response.content.decode()
    assert not any(word in text for word in ("Secret", "Hush", "115.0", "85.0", "40.0", "45.0"))


def test_hidden_load_under_the_ceiling_does_not_say_which_week_it_is_in(
    world: dict[str, Any],
) -> None:
    book(world["mine"], world["person"], 30, 0, 4)
    book(world["theirs"], world["person"], 60, 14, 18)
    row = person_row(world)
    assert (row["peak_pct"], row["reason"], row["over"]) == (None, "withheld", False)
    assert row["peak_week"] == day(0)  # the busiest by load the caller can read


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER])
def test_below_resource_manager_reads_the_booking_and_no_load(
    world: dict[str, Any], role: int
) -> None:
    book(world["mine"], world["person"], 60)
    book(world["home"], world["person"], 60)
    user = User.objects.create_user(username="low", password="x")
    ProjectMembership.objects.create(user=user, project=world["mine"], role=role)
    # Scheduling another project of hers does not open her load here.
    ProjectMembership.objects.create(user=user, project=world["home"], role=Role.SCHEDULER)
    row = person_row(world, client_for(user))
    assert row["booking"]["share_pct"] == 60
    assert row["reason"] == "withheld"
    assert [row[k] for k in ("ceiling_pct", "peak_pct", "peak_week", "over")] == [None] * 4
    assert row["shares"] == []


def test_task_load_here_is_withheld_when_the_signal_is_not_shared(world: dict[str, Any]) -> None:
    """An Admin may book here, but the ADR-0104 capacity signal defaults to the team band."""
    ProjectMembership.objects.filter(user=world["booker"]).update(role=Role.ADMIN)
    TaskResource.objects.create(task=world["task"], resource=world["person"], units=Decimal("0.7"))
    row = person_row(world)
    # Never a 0% for this project: its tasks are the hidden part.
    assert row["shares"] == []
    assert (row["peak_pct"], row["reason"]) == (None, "withheld")
    book(world["mine"], world["person"], 20)
    row = person_row(world, start=day(7), weeks=1)
    assert shares(row["shares"]) == [("this_project", "Mine", 20.0), ("other_work", None, None)]


def test_who_may_read_the_roster_load(world: dict[str, Any]) -> None:
    assert roster(world, APIClient()).status_code == 401
    outsider = User.objects.create_user(username="out", password="x")
    assert roster(world, client_for(outsider)).status_code == 403


def test_a_draft_project_does_not_open_a_persons_load(world: dict[str, Any]) -> None:
    """Otherwise a throwaway draft would answer what the booking check refuses to."""
    book(world["theirs"], world["person"], 120)
    Project.objects.filter(pk=world["mine"].pk).update(lifecycle=ProjectLifecycle.DRAFT)
    row = person_row(world)
    assert (row["over"], row["ceiling_pct"], row["reason"]) == (None, None, "withheld")
    # On a live roster the caller schedules, she can be checked, so she is read here too.
    ProjectResource.objects.create(project=world["home"], resource=world["person"])
    assert person_row(world)["over"] is True


def test_the_roster_agrees_with_the_booking_check(world: dict[str, Any]) -> None:
    """Same function, same week: re-checking the stored booking gives the row's figures."""
    book(world["mine"], world["person"], 50, 0, 20)
    book(world["home"], world["person"], 40, 7, 20)
    TaskResource.objects.create(task=world["task"], resource=world["person"], units=Decimal("0.7"))
    CalendarException.objects.create(calendar=world["cal"], exc_start=date(14), exc_end=date(14))
    row = person_row(world, weeks=3)
    verdict = world["client"].get(
        f"/api/v1/projects/{world['mine'].pk}/allocation-check/",
        {
            "resource": str(world["person"].pk),
            "share_pct": 50,
            "start": day(0),
            "end": day(20),
        },
    )
    weeks = {w["week_start"]: w for w in verdict.json()["weeks"]}
    week = weeks[row["peak_week"]]
    assert (row["peak_pct"], row["ceiling_pct"], row["over"]) == (
        week["load_pct"],
        week["ceiling_pct"],
        week["over"],
    )
    assert row["peak_pct"] == verdict.json()["peak_pct"] == 110.0


def test_availability_baseline_is_the_ceiling(world: dict[str, Any]) -> None:
    """80% available, 60% here and 60% there: over, against 80."""
    baseline(world, 80)
    book(world["mine"], world["person"], 60)
    book(world["home"], world["person"], 60)
    row = person_row(world)
    assert (row["ceiling_pct"], row["peak_pct"], row["over"]) == (80.0, 120.0, True)


def test_a_dated_baseline_is_the_ceiling_only_in_its_weeks(world: dict[str, Any]) -> None:
    baseline(world, 50, availability_effective_from=date(7), availability_effective_to=date(13))
    book(world["mine"], world["person"], 60)
    row = person_row(world)
    assert (row["peak_week"], row["ceiling_pct"], row["over"]) == (day(7), 50.0, True)
    after = person_row(world, start=day(14), weeks=1)
    assert (after["ceiling_pct"], after["peak_pct"], after["over"]) == (100.0, 60.0, False)


def test_the_window_defaults_to_eight_weeks_from_this_monday(world: dict[str, Any]) -> None:
    data = world["client"].get(f"/api/v1/projects/{world['mine'].pk}/roster-load/").json()
    assert (data["start"], data["weeks"]) == (day(-7), 8)
    assert data["end"] == day(-7 + 55)
    assert data["as_of"] and data["definitions"]["allocation.load_pct"]
    assert roster(world, start=day(3)).json()["start"] == day(0)


@pytest.mark.parametrize(
    "query", [{"weeks": 0}, {"weeks": 27}, {"start": "x"}, {"start": "0001-01-01"}]
)
def test_bad_roster_windows_are_field_keyed_400s(
    world: dict[str, Any], query: dict[str, Any]
) -> None:
    response = roster(world, **query)
    assert response.status_code == 400
    assert set(response.json()) == set(query)


def test_query_count_does_not_grow_with_the_roster(world: dict[str, Any]) -> None:
    def add(first: int, last: int) -> None:
        for n in range(first, last):
            user = User.objects.create_user(username=f"u{n}", password="x")
            # Every other person has no calendar and is measured on the project's.
            cal = None
            if n % 2:
                cal = Calendar.objects.create(name=f"c{n}")
                CalendarException.objects.create(calendar=cal, exc_start=date(1), exc_end=date(1))
            resource = Resource.objects.create(name=f"P{n}", calendar=cal, user=user)
            book(world["mine"], resource, 50)
            book(world["home"], resource, 40)
            book(world["theirs"], resource, 5)
            TaskResource.objects.create(task=world["task"], resource=resource)

    add(0, 2)
    roster(world)  # warm the per-process caches
    counts = []
    for upto in (2, 12):
        add(2, upto)
        with CaptureQueriesContext(connection) as queries:
            assert len(roster(world).json()["people"]) == upto + 1
        counts.append(len(queries))
    assert counts[0] == counts[1]
    assert counts[0] <= 15, [q["sql"][:90] for q in queries]


# ── assignment check ─────────────────────────────────────────────────────


def test_the_check_answers_what_the_picker_shows(world: dict[str, Any]) -> None:
    book(world["home"], world["person"], 70, 0, 18)
    TaskResource.objects.create(
        task=Task.objects.create(
            project=world["mine"],
            name="Other",
            duration=1,
            status="NOT_STARTED",
            early_start=date(9),
            early_finish=date(11),
        ),
        resource=world["person"],
        units=Decimal("0.10"),
    )
    data = check(world).json()
    assert (data["judged"], data["not_judged_reason"], data["proposed_pct"]) == (True, None, 60.0)
    verdict = data["verdict"]
    week = verdict["first_breaking_week"]
    assert verdict["fits"] is False
    assert (week["week_start"], week["ceiling_pct"]) == (day(7), 100.0)
    assert (week["current_load_pct"], week["load_pct"]) == (80.0, 140.0)
    # The person's other task here is not presented as part of the change.
    assert shares(week["contributions"]) == [
        ("this_change", "Mine", 60.0),
        ("this_project", "Mine", 10.0),
        ("other_project", "Home", 70.0),
    ]
    assert not TaskResource.objects.filter(task=world["task"]).exists()


@pytest.mark.parametrize(("units", "fits"), [("0.39", True), ("0.40", True), ("0.41", False)])
def test_the_threshold_is_above_the_ceiling(world: dict[str, Any], units: str, fits: bool) -> None:
    book(world["home"], world["person"], 60)
    assert check(world, units=units).json()["verdict"]["fits"] is fits


def test_units_replace_what_the_person_already_has_on_the_task(world: dict[str, Any]) -> None:
    TaskResource.objects.create(task=world["task"], resource=world["person"], units=Decimal("0.9"))
    verdict = check(world, units="1.00").json()["verdict"]
    (week,) = verdict["weeks"]
    assert (week["current_load_pct"], week["load_pct"], verdict["fits"]) == (90.0, 100.0, True)


def test_an_assignment_inside_the_booking_adds_nothing(world: dict[str, Any]) -> None:
    book(world["mine"], world["person"], 60)
    book(world["home"], world["person"], 60)
    (week,) = check(world, units="0.50").json()["verdict"]["weeks"]
    assert (week["current_load_pct"], week["load_pct"]) == (120.0, 120.0)
    assert (week["over"], week["breaks"]) == (True, False)


def test_the_check_adds_up_projects_sprint_work_and_bookings(world: dict[str, Any]) -> None:
    """Three kinds of commitment on two projects, each counted once (#330)."""
    sprint = Sprint.objects.create(
        project=world["mine"], name="S1", start_date=date(7), finish_date=date(18)
    )
    for project, units, in_sprint in (("mine", "0.15", sprint), ("home", "0.25", None)):
        other = Task.objects.create(
            project=world[project],
            name="Other",
            duration=5,
            status="NOT_STARTED",
            sprint=in_sprint,
            early_start=date(7),
            early_finish=date(11),
        )
        TaskResource.objects.create(task=other, resource=world["person"], units=Decimal(units))
    book(world["home"], world["person"], 35)  # Covers the 25% task there; not added to it.

    verdict = check(world, units="0.60").json()["verdict"]
    assert verdict["fits"] is False
    week = verdict["first_breaking_week"]
    assert (week["load_pct"], week["current_load_pct"]) == (110.0, 50.0)
    assert shares(week["contributions"]) == [
        ("this_change", "Mine", 60.0),
        ("this_project", "Mine", 15.0),
        ("other_project", "Home", 35.0),
    ]


def test_hidden_load_decides_the_answer_and_is_withheld(world: dict[str, Any]) -> None:
    book(world["theirs"], world["person"], 70)
    response = check(world)
    week = response.json()["verdict"]["first_breaking_week"]
    assert (week["load_pct"], week["current_load_pct"], week["reason"]) == (None, None, "withheld")
    assert shares(week["contributions"]) == [
        ("this_change", "Mine", 60.0),
        ("other_work", None, None),
    ]
    assert not any(word in response.content.decode() for word in ("Secret", "70.0", "130.0"))


def test_editing_a_members_availability_changes_both_checks(world: dict[str, Any]) -> None:
    """Through the API end to end: 60% on Home and 60% here is over, 60% and 40% is not
    until the member's availability drops to 80%."""
    book(world["home"], world["person"], 60)
    admin = client_for(User.objects.create_superuser(username="root", password="x"))

    def fits(pct: int) -> tuple[bool, bool]:
        booking = world["client"].post(
            "/api/v1/allocations/?dry_run=1",
            {
                "project": str(world["mine"].pk),
                "resource": str(world["person"].pk),
                "share_pct": pct,
                "start": day(0),
                "end": day(18),
            },
            format="json",
        )
        assignment = check(world, units=f"{pct / 100:.2f}")
        return booking.json()["verdict"]["fits"], assignment.json()["verdict"]["fits"]

    def set_availability(percent: int) -> None:
        url = f"/api/v1/workspace/members/{world['person'].user_id}/"
        response = admin.patch(url, {"availability_percent": percent}, format="json")
        assert response.status_code == 200, response.content

    assert fits(40) == (True, True)
    set_availability(80)
    assert fits(40) == (False, False)
    assert fits(60) == (False, False)
    set_availability(100)
    assert fits(40) == (True, True)


def test_the_availability_baseline_is_the_ceiling_of_an_assignment(world: dict[str, Any]) -> None:
    baseline(world, 80)
    book(world["home"], world["person"], 60)
    verdict = check(world).json()["verdict"]
    week = verdict["first_breaking_week"]
    assert (week["load_pct"], week["ceiling_pct"]) == (120.0, 80.0)


@pytest.mark.parametrize("role", [None, Role.VIEWER, Role.MEMBER])
def test_a_role_that_cannot_assign_learns_nothing(world: dict[str, Any], role: int | None) -> None:
    user = User.objects.create_user(username="low", password="x")
    if role is not None:
        ProjectMembership.objects.create(user=user, project=world["mine"], role=role)
    assert check(world, client_for(user)).status_code == 403
    assert check(world, APIClient()).status_code == 401


@pytest.mark.parametrize("role", [Role.SCHEDULER, Role.ADMIN, Role.OWNER])
def test_every_role_that_can_assign_sees_the_warning(world: dict[str, Any], role: int) -> None:
    ProjectMembership.objects.filter(user=world["booker"]).update(role=role)
    book(world["theirs"], world["person"], 70)
    assert check(world).json()["verdict"]["fits"] is False


def test_someone_off_every_roster_is_not_judged_and_not_told_apart_from_nobody(
    world: dict[str, Any],
) -> None:
    ProjectResource.objects.filter(project=world["mine"]).delete()
    book(world["theirs"], world["person"], 120)
    hidden, missing = check(world), check(world, resource=str(uuid.uuid4()))
    assert hidden.status_code == missing.status_code == 200
    assert hidden.json() == missing.json()
    assert hidden.json()["not_judged_reason"] == "not_on_your_roster"
    assert (hidden.json()["judged"], hidden.json()["verdict"]) == (False, None)


@pytest.mark.parametrize(
    ("changes", "reason"),
    [
        ({"early_start": None, "early_finish": None}, "no_upcoming_dates"),
        ({"early_start": date(-30), "early_finish": date(-20)}, "no_upcoming_dates"),
        ({"status": "BACKLOG"}, "not_counted"),
        ({"status": "COMPLETE"}, "not_counted"),
        ({"early_finish": date(800)}, "window_too_long"),
    ],
)
def test_a_task_that_adds_no_countable_load_says_why(
    world: dict[str, Any], changes: dict[str, Any], reason: str
) -> None:
    Task.objects.filter(pk=world["task"].pk).update(**changes)
    data = check(world).json()
    assert (data["judged"], data["not_judged_reason"]) == (False, reason)


def test_days_already_past_are_not_judged(world: dict[str, Any]) -> None:
    Task.objects.filter(pk=world["task"].pk).update(early_start=date(-28))
    book(world["home"], world["person"], 90, -28, -15)
    verdict = check(world).json()["verdict"]
    assert verdict["fits"] is True
    today = timezone.localdate()
    assert verdict["weeks"][0]["week_start"] == str(today - datetime.timedelta(today.weekday()))


def test_the_check_refuses_a_task_it_cannot_assign(world: dict[str, Any]) -> None:
    other = Task.objects.create(project=world["theirs"], name="x", duration=1)
    for task in (str(other.pk), str(uuid.uuid4()), "nope"):
        response = check(world, task=task)
        assert (response.status_code, set(response.json())) == (400, {"task"})
    for units in ("0", "2.01"):
        assert set(check(world, units=units).json()) == {"units"}
    Task.objects.filter(pk=world["task"].pk).update(wbs_path="1")
    Task.objects.create(project=world["mine"], name="child", duration=1, wbs_path="1.1")
    assert set(check(world).json()) == {"task"}
    Project.objects.filter(pk=world["mine"].pk).update(is_archived=True)
    Task.objects.filter(name="child").delete()
    assert check(world).status_code == 403


# ── saving an assignment against the ceiling ─────────────────────────────


def events(world: dict[str, Any]) -> list[TaskActivityEvent]:
    return list(TaskActivityEvent.objects.filter(task=world["task"]).order_by("created_at"))


def test_an_unaccepted_overage_is_held_with_the_checks_verdict(world: dict[str, Any]) -> None:
    book(world["home"], world["person"], 60)
    checked = check(world).json()["verdict"]
    response = assign(world, accept_overage=False)
    assert response.status_code == 409
    data = response.json()
    assert data["code"] == "allocation_over_ceiling"
    assert {**data["verdict"], "as_of": None} == {**checked, "as_of": None}
    assert not TaskResource.objects.filter(task=world["task"]).exists()
    assert events(world) == []


def test_an_accepted_overage_is_saved_and_recorded_with_its_reason(world: dict[str, Any]) -> None:
    book(world["home"], world["person"], 60)
    response = assign(world, accept_overage=True, reason="  Launch week ")
    assert response.status_code == 201, response.data
    assert {"accept_overage", "reason"}.isdisjoint(response.json())
    (event,) = events(world)
    assert event.event_type == "assignee_added"
    assert event.actor == world["booker"]
    assert event.detail["overage"] == {"week": day(7), "reason": "Launch week"}


@pytest.mark.parametrize("reason", [None, "", "   "])
def test_an_accept_without_a_reason_is_refused(world: dict[str, Any], reason: str | None) -> None:
    extra = {} if reason is None else {"reason": reason}
    response = assign(world, accept_overage=True, **extra)
    assert (response.status_code, set(response.json())) == (400, {"reason"})
    assert not TaskResource.objects.filter(task=world["task"]).exists()


def test_accepting_when_nothing_breaks_records_no_overage(world: dict[str, Any]) -> None:
    assert assign(world, accept_overage=True, reason="Just in case").status_code == 201
    assert "overage" not in events(world)[0].detail


def test_a_client_that_does_not_ask_is_not_held(world: dict[str, Any]) -> None:
    book(world["home"], world["person"], 60)
    assert assign(world).status_code == 201
    assert "overage" not in events(world)[0].detail


def test_only_a_judged_save_queues_behind_the_persons_other_saves(world: dict[str, Any]) -> None:
    """The lock a booking takes, so a booking and an assignment cannot jointly pass."""

    def locks(send: Any) -> int:
        with CaptureQueriesContext(connection) as queries:
            assert send().status_code in (200, 201)
        return sum(
            'FROM "resources_resource"' in q["sql"] and "FOR UPDATE" in q["sql"] for q in queries
        )

    assert locks(lambda: assign(world, accept_overage=False)) == 1
    assert locks(lambda: check(world)) == 0


def test_someone_who_cannot_be_judged_is_not_held(world: dict[str, Any]) -> None:
    ProjectResource.objects.filter(project=world["mine"]).delete()
    book(world["theirs"], world["person"], 120)
    assert assign(world, accept_overage=False).status_code == 201


def test_changing_units_is_held_or_recorded_too(world: dict[str, Any]) -> None:
    book(world["home"], world["person"], 60)
    row = TaskResource.objects.create(
        task=world["task"], resource=world["person"], units=Decimal("0.20")
    )
    url = f"{ASSIGN}{row.pk}/"
    client = world["client"]
    held = client.patch(url, {"units": "0.80", "accept_overage": False}, format="json")
    assert held.status_code == 409
    row.refresh_from_db()
    assert row.units == Decimal("0.20")
    accepted = client.patch(
        url, {"units": "0.80", "accept_overage": True, "reason": "Agreed"}, format="json"
    )
    assert accepted.status_code == 200, accepted.data
    (event,) = events(world)
    assert event.event_type == "assignee_units_changed"
    assert event.detail["overage"] == {"week": day(7), "reason": "Agreed"}
    # Lowering while still over is never held.
    lower = client.patch(url, {"units": "0.70", "accept_overage": False}, format="json")
    assert lower.status_code == 200


def test_handing_the_task_to_someone_else_judges_that_person(world: dict[str, Any]) -> None:
    ben = Resource.objects.create(name="Ben", calendar=world["cal"])
    row = TaskResource.objects.create(task=world["task"], resource=ben, units=Decimal("0.60"))
    book(world["home"], world["person"], 60)
    patch = {"resource": str(world["person"].pk)}
    url = f"{ASSIGN}{row.pk}/"
    assert (
        world["client"].patch(url, {**patch, "accept_overage": False}, format="json").status_code
        == 409
    )
    body = {**patch, "accept_overage": True, "reason": "Cover"}
    assert world["client"].patch(url, body, format="json").status_code == 200
    recorded = {e.event_type: "overage" in e.detail for e in events(world)}
    assert recorded == {"assignee_removed": False, "assignee_added": True}


def test_a_failed_check_holds_the_assignment(
    world: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    def boom(**_kwargs: Any) -> None:
        raise RuntimeError("no")

    monkeypatch.setattr(allocation_views, "build_verdict", boom)
    assert check(world).status_code == 503
    response = assign(world, accept_overage=False)
    assert (response.status_code, response.json()["code"]) == (503, "allocation_check_unavailable")
    assert not TaskResource.objects.filter(task=world["task"]).exists()


@pytest.mark.parametrize(
    ("role", "shown"),
    [(Role.VIEWER, False), (Role.MEMBER, False), (Role.SCHEDULER, True), (Role.ADMIN, True)],
)
def test_the_recorded_overage_is_withheld_below_resource_manager(
    world: dict[str, Any], role: int, shown: bool
) -> None:
    book(world["home"], world["person"], 60)
    assert assign(world, accept_overage=True, reason="Launch week").status_code == 201
    reader = User.objects.create_user(username="reader", password="x")
    ProjectMembership.objects.create(user=reader, project=world["mine"], role=role)
    response = client_for(reader).get(
        f"/api/v1/projects/{world['mine'].pk}/tasks/{world['task'].pk}/history/",
        {"include": "resources"},
    )
    assert response.status_code == 200, response.data
    (event,) = [e for e in response.json()["results"] if e.get("event_type") == "assignee_added"]
    assert ("overage" in event["detail"]) is shown
    assert ("Launch week" in response.content.decode()) is shown
    assert event["detail"]["units"] == "0.60"


def test_a_write_that_asked_says_whether_the_ceiling_was_judged(world: dict[str, Any]) -> None:
    judged = {"judged": True, "not_judged_reason": None}
    unasked = assign(world)
    assert unasked.status_code == 201 and "ceiling_check" not in unasked.json()
    TaskResource.objects.all().delete()
    saved = assign(world, accept_overage=True, reason="Launch week")
    assert saved.json()["ceiling_check"] == judged
    url = f"/api/v1/task-resources/{saved.json()['id']}/"
    client = client_for(world["booker"])
    changed = client.patch(url, {"units": "0.10", "accept_overage": False}, format="json")
    assert changed.json()["ceiling_check"] == judged
    assert "ceiling_check" not in client.patch(url, {"units": "0.20"}, format="json").json()
    ProjectResource.objects.filter(resource=world["person"]).delete()
    skipped = client.patch(url, {"units": "0.30", "accept_overage": False}, format="json")
    assert skipped.status_code == 200
    assert skipped.json()["ceiling_check"]["judged"] is False
