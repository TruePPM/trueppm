"""The changes a reviewer may see in a submitted week (ADR-1810 §4)."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

import pytest
from django.utils import timezone

from tests.apps.timetracking.report_helpers import (
    MONDAY,
    NEXT,
    REPORTS,
    WEEK,
    days_ago,
    log,
    person,
    project,
    reports_to,
    session,
    submit,
    task,
)
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.timetracking import review
from trueppm_api.apps.timetracking.models import (
    EntryAuthor,
    TimeEntry,
    TimesheetStatus,
)

pytestmark = pytest.mark.django_db


@pytest.fixture
def boss() -> Any:
    return person("boss")


@pytest.fixture
def aisha(boss: Any) -> Any:
    user = person("aisha")
    reports_to(user, boss)
    return user


@pytest.fixture
def work(boss: Any, aisha: Any) -> Any:
    return task(project("Riverside", aisha, boss))


def _week(boss: Any, user: Any, week: Any = MONDAY) -> Any:
    return session(boss).get(f"{REPORTS}{user.pk}/timesheets/{week}/")


def _changes(boss: Any, user: Any, week: Any = MONDAY) -> list[dict[str, Any]]:
    resp = _week(boss, user, week)
    assert resp.status_code == 200, resp.content
    return list(resp.json()["changes_after_submit"])


def _edit(entry: TimeEntry, author: EntryAuthor | None = None, **fields: Any) -> None:
    for name, value in fields.items():
        setattr(entry, name, value)
    if author:
        entry.set_author(author)
    entry.save()


def test_only_changes_after_first_submit(boss: Any, aisha: Any, work: Any) -> None:
    entry = log(aisha, work, 60, note="before")
    _edit(entry, minutes=77, note="private tidy")
    submit(aisha)
    _edit(entry, minutes=90, note="after")

    (change,) = _changes(boss, aisha)

    assert change.pop("id")
    assert change.pop("at")
    assert change == {
        "entry": str(entry.pk),
        "kind": "edited",
        "restricted": False,
        "task": str(work.pk),
        "task_name": "Pour",
        "project": str(work.project_id),
        "project_name": "Riverside",
        "moved": None,
        "old": {"minutes": 77, "entry_date": WEEK, "note": "private tidy", "category": "task"},
        "new": {"minutes": 90, "entry_date": WEEK, "note": "after", "category": "task"},
        "written_by": "system",
        "after_first_submit": True,
        "note_withheld": False,
    }


def test_a_resubmit_does_not_hide_what_changed_in_between(boss: Any, aisha: Any, work: Any) -> None:
    entry = log(aisha, work)
    review.submit_week(user=aisha, week_start=MONDAY)
    review.return_week(reviewer=boss, user_id=aisha.pk, week_start=MONDAY, reason="Check")
    _edit(entry, minutes=90)
    review.submit_week(user=aisha, week_start=MONDAY)

    assert [c["new"]["minutes"] for c in _changes(boss, aisha)] == [90]


def test_deletion_is_shown(boss: Any, aisha: Any, work: Any) -> None:
    entry = log(aisha, work, 60)
    submit(aisha)
    entry.soft_delete(actor=aisha)

    (change,) = _changes(boss, aisha)
    assert (change["kind"], change["moved"], change["new"]) == ("deleted", None, None)
    assert change["old"]["minutes"] == 60


@pytest.mark.parametrize("other_week_submitted", [False, True])
def test_moved_entry_shows_one_side(
    boss: Any, aisha: Any, work: Any, other_week_submitted: bool
) -> None:
    """The other week's values belong to that week's own review."""
    entry = log(aisha, work, 60, note="this side")
    submit(aisha)
    if other_week_submitted:
        submit(aisha, NEXT)
    _edit(entry, entry_date=NEXT, minutes=99, note="other side")

    (out,) = _changes(boss, aisha)
    assert (out["moved"], out["new"]) == ("out", None)
    assert out["old"]["note"] == "this side"
    assert "other side" not in _week(boss, aisha).content.decode()

    if other_week_submitted:
        (into,) = _changes(boss, aisha, NEXT)
        assert (into["moved"], into["old"]) == ("in", None)
        assert into["new"] == {
            "minutes": 99,
            "entry_date": NEXT.isoformat(),
            "note": "other side",
            "category": "task",
        }
        assert "this side" not in _week(boss, aisha, NEXT).content.decode()
    else:
        assert _week(boss, aisha, NEXT).status_code == 404


def test_each_week_counts_from_its_own_first_submission(boss: Any, aisha: Any, work: Any) -> None:
    """Moved out of a submitted week into one that was still private to its owner."""
    entry = log(aisha, work)
    submit(aisha, first=days_ago(3))
    _edit(entry, entry_date=NEXT)
    submit(aisha, NEXT, first=timezone.now() + timedelta(seconds=1))

    assert len(_changes(boss, aisha)) == 1
    assert _changes(boss, aisha, NEXT) == []


def test_withdrawn_week_shows_nothing(boss: Any, aisha: Any, work: Any) -> None:
    entry = log(aisha, work)
    sub = submit(aisha)
    _edit(entry, minutes=90)
    assert len(_changes(boss, aisha)) == 1

    sub.status = TimesheetStatus.DRAFT
    sub.save()
    assert _week(boss, aisha).status_code == 404


def test_no_recorded_first_submission_shows_nothing(boss: Any, aisha: Any, work: Any) -> None:
    entry = log(aisha, work)
    sub = submit(aisha)
    sub.first_submitted_at = None
    sub.save()
    _edit(entry, minutes=90)

    assert _changes(boss, aisha) == []


def test_closed_project_is_restricted(boss: Any, aisha: Any) -> None:
    secret = project("Secret", aisha)
    work = task(secret, name="Hidden task")
    entry = log(aisha, work, note="secret note")
    submit(aisha)
    _edit(entry, minutes=90, note="secret again")

    resp = _week(boss, aisha)

    (change,) = resp.json()["changes_after_submit"]
    assert change["restricted"] is True
    assert change["note_withheld"] is True
    for name in ("task", "task_name", "project", "project_name"):
        assert change[name] is None
    assert (change["old"]["note"], change["new"]["note"]) == (None, None)
    assert (change["old"]["minutes"], change["new"]["minutes"]) == (60, 90)
    for hidden in ("secret", "Secret", "Hidden", str(work.pk), str(secret.pk)):
        assert hidden not in resp.content.decode()


def test_a_task_moved_to_a_closed_project_is_restricted(boss: Any, aisha: Any, work: Any) -> None:
    """The step names the old project, but the task's name now belongs to the new one."""
    entry = log(aisha, work)
    submit(aisha)
    _edit(entry, minutes=90)
    type(work).objects.filter(pk=work.pk).update(project=project("Secret", aisha), name="Hidden")

    resp = _week(boss, aisha)
    assert resp.json()["changes_after_submit"][0]["restricted"] is True
    assert "Hidden" not in resp.content.decode()


def test_notes_of_time_off_are_withheld_after_it_becomes_work(
    boss: Any, aisha: Any, work: Any
) -> None:
    """The second edit is project work on both sides and still holds the private note."""
    entry = log(aisha, work, category="pto", note="surgery")
    submit(aisha)
    _edit(entry, category="task")
    _edit(entry, note="Poured")

    resp = _week(boss, aisha)

    changes = resp.json()["changes_after_submit"]
    assert [c["note_withheld"] for c in changes] == [True, True]
    assert "surgery" not in resp.content.decode()


def test_the_week_and_its_csv_withhold_the_note_of_time_off_turned_into_work(
    boss: Any, aisha: Any, work: Any
) -> None:
    """The entry is project work now and still carries what was written on time off."""
    entry = log(aisha, work, category="pto", note="surgery")
    _edit(entry, category="task")
    log(aisha, work, note="poured slab")
    submit(aisha)

    resp = _week(boss, aisha)
    csv = session(boss).get(f"{REPORTS}{aisha.pk}/timesheets/{MONDAY}/export/")

    assert sorted(row["note"] for row in resp.json()["entries"]) == ["", "poured slab"]
    assert csv.status_code == 200
    assert "poured slab" in csv.content.decode()
    assert "surgery" not in resp.content.decode() + csv.content.decode()


def test_no_token_name_and_no_other_person(boss: Any, aisha: Any, work: Any) -> None:
    ben = person("ben")
    reports_to(ben, boss)
    ProjectMembership.objects.create(project=work.project, user=ben, role=Role.MEMBER)
    submit(ben)
    _edit(log(ben, work), minutes=11)
    entry = log(aisha, work)
    submit(aisha)
    _edit(entry, EntryAuthor("token", aisha.pk, None, "laptop-key"), minutes=90)

    resp = _week(boss, aisha)
    (change,) = resp.json()["changes_after_submit"]
    assert change["written_by"] == "token"
    assert "token_name" not in change
    assert "laptop-key" not in resp.content.decode()


def test_former_manager_and_peers_get_404(boss: Any, aisha: Any, work: Any) -> None:
    submit(aisha)
    new = person("new")
    assert _week(new, aisha).status_code == 404
    reports_to(aisha, new)
    assert _week(boss, aisha).status_code == 404
    assert _week(aisha, aisha).status_code == 404
    assert _week(new, aisha).status_code == 200
