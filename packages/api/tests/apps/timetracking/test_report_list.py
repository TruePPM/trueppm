"""The reviewer's list: planned beside logged, and nothing for a draft (ADR-1810 §8)."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext

from tests.apps.timetracking.report_helpers import (
    MONDAY,
    NEXT,
    REPORTS,
    WEEK,
    agent,
    book,
    log,
    person,
    project,
    reports_to,
    session,
    submit,
    task,
)
from trueppm_api.apps.access.models import ProjectMembership
from trueppm_api.apps.projects.models import ProjectLifecycle
from trueppm_api.apps.resources.models import Resource
from trueppm_api.apps.timetracking.models import TimesheetStatus

pytestmark = pytest.mark.django_db

NO_JIRA = {"external_minutes": 0, "may_double_count": False}


@pytest.fixture
def boss() -> Any:
    return person("boss")


@pytest.fixture
def aisha(boss: Any) -> Any:
    user = person("aisha", first_name="Aisha", last_name="N.")
    reports_to(user, boss)
    return user


def _rows(boss: Any, week: str = WEEK) -> list[dict[str, Any]]:
    resp = session(boss).get(REPORTS, {"week": week})
    assert resp.status_code == 200, resp.content
    return list(resp.json()["results"])


def _row(boss: Any, week: str = WEEK) -> dict[str, Any]:
    (row,) = _rows(boss, week)
    return row


def test_planned_beside_logged(boss: Any, aisha: Any) -> None:
    """Hours and not unit-days: a full-time week on a 10-hour calendar is 50 hours."""
    resource = Resource.objects.create(name="Aisha", user=aisha)
    riverside = project("Riverside", aisha, boss, hours=10.0)
    annex = project("Annex", aisha, boss)
    pour = task(riverside)
    book(pour, resource)
    book(task(annex), resource, "0.5")
    log(aisha, pour, 1800)
    log(aisha, None, 480, category="pto")
    log(aisha, pour, 999, day=NEXT)
    submit(aisha)

    row = _row(boss)

    assert row["planned_minutes"] == 3000 + 1200
    assert row["week_minutes"] == row["logged_minutes"] == 1800 + 480
    assert row["planned_includes_estimate"] is False
    assert row["changed_after_submit"] is False
    assert row["projects"] == [
        {
            "kind": "project",
            "project": str(annex.pk),
            "name": "Annex",
            "planned_minutes": 1200,
            "logged_minutes": 0,
            **NO_JIRA,
        },
        {
            "kind": "project",
            "project": str(riverside.pk),
            "name": "Riverside",
            "planned_minutes": 3000,
            "logged_minutes": 1800,
            **NO_JIRA,
        },
        {
            "kind": "non_project",
            "project": None,
            "name": None,
            "planned_minutes": 0,
            "logged_minutes": 480,
            **NO_JIRA,
        },
    ]


def test_paid_time_off_on_a_task_is_not_that_projects_time(boss: Any, aisha: Any) -> None:
    log(aisha, task(project("Riverside", aisha, boss)), 480, category="pto")
    submit(aisha)

    assert [(p["kind"], p["logged_minutes"]) for p in _row(boss)["projects"]] == [
        ("non_project", 480)
    ]


def test_no_resource_is_null_not_zero(boss: Any, aisha: Any) -> None:
    """Nobody planned for them, which is not the same as planning nothing."""
    log(aisha, task(project("Riverside", aisha, boss)))
    submit(aisha)

    row = _row(boss)
    assert row["planned_minutes"] is None
    assert row["projects"][0]["planned_minutes"] is None
    assert row["logged_minutes"] == 60

    resource = Resource.objects.create(name="Aisha", user=aisha)
    assert _row(boss)["planned_minutes"] == 0
    assert _row(boss)["projects"][0]["planned_minutes"] == 0

    resource.is_deleted = True
    resource.save()
    assert _row(boss)["planned_minutes"] is None


def test_estimate_is_marked(boss: Any, aisha: Any) -> None:
    Resource.objects.create(name="Aisha", user=aisha)
    task(project("Riverside", aisha, boss), assignee=aisha)
    submit(aisha)
    submit(aisha, NEXT)

    row = _row(boss)
    assert (row["planned_minutes"], row["planned_includes_estimate"]) == (2400, True)
    row = _row(boss, NEXT.isoformat())
    assert (row["planned_minutes"], row["planned_includes_estimate"]) == (0, False)


def test_closed_projects_become_other_projects(boss: Any, aisha: Any) -> None:
    """One line for all of them: no name, no id, and no count."""
    resource = Resource.objects.create(name="Aisha", user=aisha)
    left = project("Left", aisha, boss)
    ProjectMembership.objects.filter(project=left, user=boss).update(is_deleted=True)
    secrets = [project("Secret One", aisha), project("Secret Two", aisha), left]
    for closed in secrets:
        work = task(closed, name="Hidden task")
        book(work, resource, "0.5")
        log(aisha, work, 100)
    submit(aisha)

    resp = session(boss).get(REPORTS, {"week": WEEK})

    (row,) = resp.json()["results"]
    assert row["projects"] == [
        {
            "kind": "other_projects",
            "project": None,
            "name": None,
            "planned_minutes": 3600,
            "logged_minutes": 300,
            **NO_JIRA,
        }
    ]
    assert row["planned_minutes"] == 3600
    for closed in secrets:
        assert closed.name not in resp.content.decode()
        assert str(closed.pk) not in resp.content.decode()


def test_drafts_and_deleted_projects_are_not_planned_work(boss: Any, aisha: Any) -> None:
    resource = Resource.objects.create(name="Aisha", user=aisha)
    book(task(project("Draft", aisha, boss, lifecycle=ProjectLifecycle.DRAFT)), resource)
    book(task(project("Gone", aisha, boss, is_deleted=True)), resource)
    submit(aisha)

    row = _row(boss)
    assert (row["planned_minutes"], row["projects"]) == (0, [])


@pytest.mark.parametrize("withdrawn", [False, True])
def test_draft_shows_nothing(boss: Any, aisha: Any, withdrawn: bool) -> None:
    """A withdrawn week must read exactly like one that was never submitted."""
    riverside = project("Riverside", aisha, boss)
    work = task(riverside)
    book(work, Resource.objects.create(name="Aisha", user=aisha))
    entry = log(aisha, work)
    if withdrawn:
        submit(aisha, status=TimesheetStatus.DRAFT)
        entry.minutes = 90
        entry.save()

    assert _row(boss) == {
        "user": {"id": aisha.pk, "username": "aisha", "name": "Aisha N."},
        "week_start": WEEK,
        "status": "draft",
        "submitted_at": None,
        "week_minutes": None,
        "logged_minutes": None,
        "external_minutes": None,
        "may_double_count": None,
        "planned_minutes": None,
        "planned_includes_estimate": None,
        "changed_after_submit": None,
        "projects": [],
    }


def test_a_draft_beside_a_submitted_week_stays_empty(boss: Any, aisha: Any) -> None:
    """The figures are read for the whole team at once, so a draft could pick some up."""
    ben = person("ben")
    reports_to(ben, boss)
    work = task(project("Riverside", aisha, ben, boss))
    for user in (aisha, ben):
        book(work, Resource.objects.create(name=user.username, user=user))
        log(user, work)
    submit(aisha)

    rows = {row["user"]["username"]: row for row in _rows(boss)}
    assert rows["aisha"]["planned_minutes"] == 2400
    assert rows["ben"]["planned_minutes"] is None
    assert rows["ben"]["logged_minutes"] is None
    assert rows["ben"]["projects"] == []


def test_changed_after_submit_is_per_person(boss: Any, aisha: Any) -> None:
    ben = person("ben")
    reports_to(ben, boss)
    for user in (aisha, ben):
        entry = log(user, None, category="admin")
        if user == ben:  # tidied before submitting: his own business
            entry.minutes = 30
            entry.save()
        submit(user)
        if user == aisha:
            entry.minutes = 30
            entry.save()

    assert {r["user"]["username"]: r["changed_after_submit"] for r in _rows(boss)} == {
        "aisha": True,
        "ben": False,
    }


def test_only_the_current_manager_gets_rows(boss: Any, aisha: Any) -> None:
    submit(aisha)
    other = person("other")
    assert _rows(other) == []
    assert _rows(aisha) == []
    reports_to(aisha, other)
    assert _rows(boss) == []
    assert len(_rows(other)) == 1


def test_a_week_at_the_end_of_time_is_refused(boss: Any, aisha: Any) -> None:
    client = session(boss)
    assert client.get(REPORTS, {"week": "9999-12-31"}).status_code == 400
    assert client.get(f"{REPORTS}{aisha.pk}/timesheets/9999-12-31/").status_code == 400


def test_queries_same_for_2_people_1_week_and_12_people_13_weeks(boss: Any) -> None:
    def grow(people: range, weeks: int) -> None:
        for n in people:
            user = person(f"p{n}")
            reports_to(user, boss)
            resource = Resource.objects.create(name=f"R{n}", user=user)
            for on in (project(f"Open {n}", user, boss), project(f"Closed {n}", user)):
                end = MONDAY + timedelta(weeks=13)
                work = task(on, finish=end)
                book(work, resource, "0.5")
                task(on, "Assigned", finish=end, assignee=user)
                for i in range(weeks):
                    log(user, work, day=MONDAY + timedelta(weeks=i))
            for i in range(weeks):
                submit(user, MONDAY + timedelta(weeks=i))

    def count(path: str, **params: str) -> int:
        client = session(boss)
        with CaptureQueriesContext(connection) as ctx:
            assert client.get(path, params).status_code == 200
        return len(ctx.captured_queries)

    grow(range(2), 1)
    small = count(f"{REPORTS}export/", start=WEEK, end=WEEK)
    small_list = count(REPORTS, week=WEEK)
    grow(range(2, 12), 13)
    last = (MONDAY + timedelta(weeks=12)).isoformat()

    assert count(f"{REPORTS}export/", start=WEEK, end=last) == small
    assert count(REPORTS, week=WEEK) == small_list


def test_agent_token_is_refused(boss: Any, aisha: Any) -> None:
    assert agent(boss).get(REPORTS).status_code == 401
