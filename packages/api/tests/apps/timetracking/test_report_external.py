"""Jira time in the reviewer's list, week and exports (ADR-1813, AC4.19, #5673)."""

from __future__ import annotations

import csv
import io
from datetime import date, timedelta
from typing import Any

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext

from tests.apps.timetracking.external_helpers import link, pull, worklog
from tests.apps.timetracking.report_helpers import (
    MONDAY,
    REPORTS,
    WEEK,
    log,
    person,
    project,
    reports_to,
    session,
    task,
)
from trueppm_api.apps.projects.models import Project, Task
from trueppm_api.apps.timetracking.review import (
    approve_week,
    return_week,
    submit_week,
    withdraw_week,
)

pytestmark = pytest.mark.django_db

TUESDAY = MONDAY + timedelta(days=1)


@pytest.fixture
def boss() -> Any:
    return person("boss")


@pytest.fixture
def aisha(boss: Any) -> Any:
    user = person("aisha", first_name="Aisha", last_name="N.")
    reports_to(user, boss)
    return user


def _submit(user: Any, week: date = MONDAY) -> None:
    submit_week(user=user, week_start=week)


def _row(boss: Any) -> dict[str, Any]:
    (row,) = session(boss).get(REPORTS, {"week": WEEK}).json()["results"]
    return dict(row)


def _week(boss: Any, user: Any) -> Any:
    return session(boss).get(f"{REPORTS}{user.pk}/timesheets/{WEEK}/")


def _csv(boss: Any, path: str, **params: str) -> list[dict[str, str]]:
    resp = session(boss).get(f"{REPORTS}{path}", params)
    assert resp.status_code == 200, resp.content
    return list(csv.DictReader(io.StringIO(resp.content.decode())))


def _export(boss: Any) -> list[dict[str, str]]:
    return _csv(boss, "export/", start=WEEK, end=WEEK)


@pytest.fixture
def mixed(boss: Any, aisha: Any) -> Any:
    """Time here and in Jira: a shared project, two closed ones and two unmatched issues."""
    pour = task(project("Riverside", aisha, boss))
    link(pour, "RIV-1")
    for n, name in enumerate(("Secret", "Hidden"), start=1):
        link(task(project(name, aisha), name=f"{name} task"), f"SEC-{n}")
    log(aisha, pour, 30)
    pull(
        aisha,
        worklog(1, "RIV-1", 60, TUESDAY),
        worklog(2, "SEC-1", 10),
        worklog(3, "SEC-2", 20),
        worklog(4, "XYZ-7", 5),
        worklog(5, "XYZ-8", 7),
    )
    _submit(aisha)
    return pour


def test_jira_shown_apart(boss: Any, aisha: Any, mixed: Any) -> None:
    row = _row(boss)
    assert (row["week_minutes"], row["logged_minutes"], row["external_minutes"]) == (132, 30, 102)
    assert [
        (p["kind"], p["name"], p["logged_minutes"], p["external_minutes"]) for p in row["projects"]
    ] == [
        ("project", "Riverside", 30, 60),
        ("other_projects", None, 0, 30),
        ("external_unmatched", None, 0, 12),
    ]

    week = _week(boss, aisha).json()
    assert (week["week_minutes"], week["logged_minutes"], week["external_minutes"]) == (
        132,
        30,
        102,
    )
    assert [entry["minutes"] for entry in week["entries"]] == [30]
    nothing = {"task": None, "task_name": None, "project": None, "project_name": None}
    base = {"source": "jira", "entry_date": WEEK, "may_double_count": False}
    assert sorted(week["external_time"], key=lambda item: item["minutes"]) == [
        {**base, **nothing, "minutes": 12, "restricted": False},
        {**base, **nothing, "minutes": 30, "restricted": True},
        {
            **base,
            "entry_date": TUESDAY.isoformat(),
            "minutes": 60,
            "restricted": False,
            "task": str(mixed.pk),
            "task_name": "Pour",
            "project": str(mixed.project_id),
            "project_name": "Riverside",
        },
    ]


def test_jira_in_the_exports(boss: Any, aisha: Any, mixed: Any) -> None:
    rows = _export(boss)
    assert list(rows[0])[-2:] == ["jira_hours", "may_double_count"]
    assert [(r["project"], r["logged_hours"], r["jira_hours"]) for r in rows] == [
        ("Riverside", "0.50", "1.00"),
        ("Other projects", "0.00", "0.50"),
        ("Jira, no matching task", "0.00", "0.20"),
    ]
    week = _csv(boss, f"{aisha.pk}/timesheets/{WEEK}/export/")
    assert {(r["record"], r["project"], r["task"], r["minutes"]) for r in week} == {
        ("entry", "Riverside", "Pour", "30"),
        ("jira", "Riverside", "Pour", "60"),
        ("jira", "Other projects", "", "30"),
        ("jira", "Jira, no matching task", "", "12"),
    }


def test_unmatched_has_no_key_or_title(boss: Any, aisha: Any, mixed: Any) -> None:
    client = session(boss)
    answers = [
        client.get(REPORTS, {"week": WEEK}),
        _week(boss, aisha),
        client.get(f"{REPORTS}export/", {"start": WEEK, "end": WEEK}),
        client.get(f"{REPORTS}{aisha.pk}/timesheets/{WEEK}/export/"),
    ]
    for answer in answers:
        assert answer.status_code == 200
        text = answer.content.decode()
        for private in ("XYZ-", "RIV-1", "SEC-", "Title of", "atlassian", "Secret", "Hidden"):
            assert private not in text


def test_may_double_count(boss: Any, aisha: Any) -> None:
    """Said on the same task and day only, and never taken off a total."""
    riverside, secret = project("Riverside", aisha, boss), project("Secret", aisha)
    same, other_day, leave = task(riverside, "Same"), task(riverside, "Day"), task(riverside, "Off")
    hidden = task(secret)
    for n, work in enumerate((same, other_day, leave, hidden)):
        link(work, f"RIV-{n}")
    log(aisha, other_day, 10, day=TUESDAY)
    log(aisha, leave, 10, category="pto")
    log(aisha, same, 10, day=MONDAY).soft_delete(actor=aisha)
    pull(aisha, *(worklog(n, f"RIV-{n}") for n in range(4)))
    _submit(aisha)
    row = _row(boss)
    assert (row["may_double_count"], row["projects"][0]["may_double_count"]) == (False, False)
    assert not any(item["may_double_count"] for item in _week(boss, aisha).json()["external_time"])

    log(aisha, hidden, 10)
    row = _row(boss)
    assert row["may_double_count"] is True
    assert {p["kind"]: p["may_double_count"] for p in row["projects"]} == {
        "project": False,
        "other_projects": True,
        "non_project": False,
    }
    assert row["week_minutes"] == 30 + 240

    log(aisha, same, 10)
    flags = {
        item["task_name"]: item["may_double_count"]
        for item in _week(boss, aisha).json()["external_time"]
    }
    assert flags == {"Same": True, "Day": False, "Off": False, None: True}
    assert [(r["project"], r["may_double_count"]) for r in _export(boss)] == [
        ("Riverside", "yes"),
        ("Other projects", "yes"),
        ("No project", "no"),
    ]


def test_a_draft_says_nothing_about_jira(boss: Any, aisha: Any, mixed: Any) -> None:
    withdraw_week(user=aisha, week_start=MONDAY)
    row = _row(boss)
    assert (row["week_minutes"], row["external_minutes"], row["may_double_count"]) == (None,) * 3
    assert row["projects"] == []
    (line,) = _export(boss)
    assert (line["jira_hours"], line["may_double_count"]) == ("", "")
    assert _week(boss, aisha).status_code == 404


@pytest.mark.parametrize("approved", [True, False])
def test_a_reviewed_week_keeps_what_was_submitted(
    boss: Any, aisha: Any, mixed: Any, approved: bool
) -> None:
    if approved:
        approve_week(reviewer=boss, user_id=aisha.pk, week_start=MONDAY)
    else:
        return_week(reviewer=boss, user_id=aisha.pk, week_start=MONDAY, reason="Look again")
    pull(aisha, worklog(1, "RIV-1", 999, TUESDAY))
    assert _row(boss)["external_minutes"] == 102
    assert _week(boss, aisha).json()["external_minutes"] == 102


def test_hours_stay_on_the_project_when_the_task_is_gone(boss: Any, aisha: Any, mixed: Any) -> None:
    project_id = str(mixed.project_id)
    mixed.time_entries.all().delete()
    mixed.delete()
    (item,) = [i for i in _week(boss, aisha).json()["external_time"] if i["project"]]
    assert (item["project"], item["task"], item["minutes"]) == (project_id, None, 60)
    rows = _csv(boss, f"{aisha.pk}/timesheets/{WEEK}/export/")
    assert ("Riverside", "") in [(r["project"], r["task"]) for r in rows]


def test_a_task_moved_to_a_closed_project_is_not_named(boss: Any, aisha: Any, mixed: Any) -> None:
    Task.objects.filter(pk=mixed.pk).update(
        project=Project.objects.get(name="Secret"), wbs_path=None, short_id="MOVED"
    )
    (item,) = [i for i in _week(boss, aisha).json()["external_time"] if i["project"]]
    assert (item["project_name"], item["task"], item["task_name"]) == ("Riverside", None, None)


def test_query_count_is_constant(boss: Any) -> None:
    def grow(people: range, weeks: int) -> None:
        for n in people:
            user = person(f"p{n}")
            reports_to(user, boss)
            work = [task(project(f"P{n}-{i}", user, boss)) for i in range(3)]
            for i, on in enumerate(work):
                link(on, f"K{n}-{i}")
            for w in range(weeks):
                week = MONDAY + timedelta(weeks=w)
                log(user, work[0], day=week)
                rows = [worklog(w * 10 + i, f"K{n}-{i}", day=week) for i in range(3)]
                pull(user, *rows, worklog(w * 10 + 9, "NO-1", day=week), week=week)
                _submit(user, week)

    def count(path: str, **params: str) -> int:
        client = session(boss)
        with CaptureQueriesContext(connection) as ctx:
            assert client.get(path, params).status_code == 200
        return len(ctx.captured_queries)

    grow(range(2), 1)
    small = count(f"{REPORTS}export/", start=WEEK, end=WEEK)
    small_list = count(REPORTS, week=WEEK)
    grow(range(2, 6), 4)
    last = (MONDAY + timedelta(weeks=3)).isoformat()
    assert count(f"{REPORTS}export/", start=WEEK, end=last) == small
    assert count(REPORTS, week=WEEK) == small_list


def test_query_count_of_one_week_does_not_grow_with_its_rows(boss: Any, aisha: Any) -> None:
    def count() -> int:
        with CaptureQueriesContext(connection) as ctx:
            assert _week(boss, aisha).status_code == 200
        return len(ctx.captured_queries)

    riverside = project("Riverside", aisha, boss)
    for n in range(6):
        link(task(riverside, name=f"T{n}"), f"RIV-{n}")
    pull(aisha, worklog(0, "RIV-0"))
    _submit(aisha)
    one = count()
    pull(aisha, *(worklog(n, f"RIV-{n}") for n in range(6)))
    _submit(aisha)
    assert count() == one
