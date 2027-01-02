"""The reviewer's CSV exports (ADR-1810 §8)."""

from __future__ import annotations

import csv
import io
from datetime import timedelta
from typing import Any

import pytest
from rest_framework.test import APIClient

from tests.apps.timetracking.report_helpers import (
    FRIDAY,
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
from trueppm_api.apps.resources.models import Resource
from trueppm_api.apps.timetracking.models import TimesheetStatus

pytestmark = pytest.mark.django_db

EXPORT = f"{REPORTS}export/"


@pytest.fixture
def boss() -> Any:
    return person("boss")


@pytest.fixture
def aisha(boss: Any) -> Any:
    user = person("aisha", first_name="Aisha", last_name="N.")
    reports_to(user, boss)
    return user


def _week_url(user: Any, week: str = WEEK) -> str:
    return f"{REPORTS}{user.pk}/timesheets/{week}/export/"


def _csv(resp: Any) -> list[dict[str, str]]:
    assert resp.status_code == 200, resp.content
    assert resp["Content-Type"] == "text/csv; charset=utf-8"
    return list(csv.DictReader(io.StringIO(resp.content.decode("utf-8"))))


def _weeks(boss: Any, start: Any = MONDAY, end: Any = MONDAY) -> list[dict[str, str]]:
    return _csv(session(boss).get(EXPORT, {"start": str(start), "end": str(end)}))


def test_one_row_per_person_week_and_project(boss: Any, aisha: Any) -> None:
    resource = Resource.objects.create(name="Aisha", user=aisha)
    riverside, secret = project("Riverside", aisha, boss), project("Secret", aisha)
    pour, hidden = task(riverside), task(secret)
    book(pour, resource, "0.8")
    log(aisha, pour, 100)
    log(aisha, hidden, 30)
    log(aisha, None, 480, category="pto")
    log(aisha, pour, 60, day=NEXT)
    submit(aisha)

    # Any two days: the export covers the whole weeks they are in.
    rows = _weeks(boss, FRIDAY, NEXT + timedelta(days=2))

    who = {"person": "Aisha N.", "username": "aisha"}
    no_jira = {"jira_hours": "0.00", "may_double_count": "no"}
    first = {**who, "week_start": WEEK, "status": "submitted"}
    assert rows == [
        {
            **first,
            "project": "Riverside",
            "planned_hours": "32.00",
            "logged_hours": "1.67",
            **no_jira,
        },
        {
            **first,
            "project": "Other projects",
            "planned_hours": "0.00",
            "logged_hours": "0.50",
            **no_jira,
        },
        {
            **first,
            "project": "No project",
            "planned_hours": "0.00",
            "logged_hours": "8.00",
            **no_jira,
        },
        {
            **who,
            "week_start": NEXT.isoformat(),
            "status": "draft",
            "project": "",
            "planned_hours": "",
            "logged_hours": "",
            "jira_hours": "",
            "may_double_count": "",
        },
    ]


def test_an_empty_submitted_week_keeps_a_row(boss: Any, aisha: Any) -> None:
    submit(aisha)
    (row,) = _weeks(boss)
    assert (row["status"], row["project"]) == ("submitted", "")
    assert (row["planned_hours"], row["logged_hours"]) == ("", "0.00")


def test_14_weeks_refused(boss: Any, aisha: Any) -> None:
    thirteen = MONDAY + timedelta(weeks=13, days=-1)
    assert len(_weeks(boss, MONDAY, thirteen)) == 13

    resp = session(boss).get(EXPORT, {"start": WEEK, "end": str(thirteen + timedelta(days=1))})
    assert resp.status_code == 400
    assert resp.json()["code"] == "range_too_long"
    # Thirteen weeks of days, but in fourteen calendar weeks.
    resp = session(boss).get(
        EXPORT, {"start": str(FRIDAY), "end": str(FRIDAY + timedelta(weeks=13, days=-1))}
    )
    assert resp.json()["code"] == "range_too_long"


@pytest.mark.parametrize(
    ("params", "field"),
    [
        ({}, "start"),
        ({"start": WEEK}, "end"),
        ({"start": "soon", "end": WEEK}, "start"),
        ({"start": NEXT.isoformat(), "end": WEEK}, "start"),
        ({"start": WEEK, "end": "9999-12-31"}, "end"),
    ],
)
def test_a_bad_range_is_400(boss: Any, params: dict[str, str], field: str) -> None:
    resp = session(boss).get(EXPORT, params)
    assert resp.status_code == 400
    assert list(resp.json()) == [field]


def test_formula_cells_are_guarded(boss: Any) -> None:
    """Names, projects, tasks and notes are text somebody typed."""
    user = person("+mal", first_name="=cmd()")
    reports_to(user, boss)
    work = task(project("@proj", user, boss), name="-task")
    entry = log(user, work, note="=1+1")
    submit(user)
    entry.note = "=2+2"
    entry.save()

    (row,) = _weeks(boss)
    assert (row["person"], row["username"], row["project"]) == ("'=cmd()", "'+mal", "'@proj")

    for row in _csv(session(boss).get(_week_url(user))):
        assert (row["project"], row["task"], row["note"]) == ("'@proj", "'-task", "'=2+2")
        assert row["previous_note"] == ("'=1+1" if row["record"] == "change" else "")


def test_week_export_lists_entries_then_changes(boss: Any, aisha: Any) -> None:
    work = task(project("Riverside", aisha, boss))
    hidden = task(project("Secret", aisha), name="Hidden task")
    kept, moved, secret, gone = (
        log(aisha, work, 60, note="a"),
        log(aisha, work, 61, note="b"),
        log(aisha, hidden, 62, note="secret note"),
        log(aisha, None, 63, category="pto", note="surgery"),
    )
    submit(aisha)
    kept.minutes = 70
    kept.save()
    moved.entry_date = NEXT
    moved.save()
    secret.minutes = 72
    secret.save()
    gone.soft_delete(actor=aisha)

    resp = session(boss).get(_week_url(aisha))

    rows = _csv(resp)
    assert [(r["record"], r["change"], r["project"], r["task"], r["minutes"]) for r in rows] == [
        ("entry", "", "Riverside", "Pour", "70"),
        ("entry", "", "Other projects", "", "72"),
        ("change", "deleted", "No project", "", ""),
        ("change", "edited", "Other projects", "", "72"),
        ("change", "moved_out", "Riverside", "Pour", ""),
        ("change", "edited", "Riverside", "Pour", "70"),
    ]
    assert [r["previous_minutes"] for r in rows] == ["", "", "63", "62", "61", "60"]
    assert [r["previous_category"] for r in rows[2:]] == ["pto", "task", "task", "task"]
    for private in ("surgery", "secret", "Secret", "Hidden", NEXT.isoformat()):
        assert private not in resp.content.decode()
    assert resp["Content-Disposition"] == f'attachment; filename="timesheet-aisha-{WEEK}.csv"'


@pytest.mark.parametrize("withdrawn", [False, True])
def test_a_draft_week_is_404(boss: Any, aisha: Any, withdrawn: bool) -> None:
    log(aisha, None, category="admin")
    if withdrawn:
        submit(aisha, status=TimesheetStatus.DRAFT)
    assert session(boss).get(_week_url(aisha)).status_code == 404


def test_former_manager_gets_nothing(boss: Any, aisha: Any) -> None:
    submit(aisha)
    assert len(_weeks(boss)) == 1
    new = person("new")
    reports_to(aisha, new)

    assert _weeks(boss) == []
    assert session(boss).get(_week_url(aisha)).status_code == 404
    assert len(_weeks(new)) == 1


def test_nobody_else_can_export(boss: Any, aisha: Any) -> None:
    submit(aisha)
    other = session(person("other"))
    assert other.get(_week_url(aisha)).status_code == 404
    assert other.get(f"{REPORTS}999999/timesheets/{WEEK}/export/").status_code == 404
    assert session(aisha).get(_week_url(aisha)).status_code == 404
    for client in (APIClient(), agent(boss)):
        assert client.get(EXPORT, {"start": WEEK, "end": WEEK}).status_code == 401
        assert client.get(_week_url(aisha)).status_code == 401
