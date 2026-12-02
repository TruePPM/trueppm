"""The project pull delivers the calendar on its own ``calendar_cursor``.

A calendar may be shared by many projects, so it carries no value from any one
project's ``sync_seq``. The pull sends it when the client's cursor names another
calendar or an older ``server_version`` of this one, and pins the cursor it reports
for the whole paging session, exactly like ``timestamp``.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, CalendarException, Project, Task

User = get_user_model()


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Std")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=calendar)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="cal_cursor", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _pull(client: APIClient, project: Project, **params: Any) -> Any:
    resp = client.get(f"/api/v1/projects/{project.pk}/sync/", params)
    assert resp.status_code == 200, resp.data
    return resp.data


def _calendar_ids(data: Any) -> list[str]:
    bucket = data["changes"]["calendars"]
    return [row["id"] for row in bucket["created"] + bucket["updated"]]


def _add_holiday(calendar: Calendar) -> None:
    """What the exception endpoint does: insert, then save the aggregate root."""
    CalendarException.objects.create(
        calendar=calendar, exc_start=date(2026, 12, 25), exc_end=date(2026, 12, 25)
    )
    calendar.save()


@pytest.mark.django_db
def test_cold_start_delivers_the_calendar_and_its_cursor(
    client: APIClient, project: Project, calendar: Calendar
) -> None:
    data = _pull(client, project, since=0)

    assert _calendar_ids(data) == [str(calendar.pk)]
    calendar.refresh_from_db()
    assert data["calendar_cursor"] == f"{calendar.pk}:{calendar.server_version}"


@pytest.mark.django_db
def test_echoed_cursor_withholds_an_unchanged_calendar_and_sends_a_changed_one(
    client: APIClient, project: Project, calendar: Calendar
) -> None:
    first = _pull(client, project, since=0)
    params = {"since": first["timestamp"], "calendar_cursor": first["calendar_cursor"]}

    Task.objects.create(project=project, name="T", duration=1)
    assert _calendar_ids(_pull(client, project, **params)) == []

    _add_holiday(calendar)
    data = _pull(client, project, **params)
    assert _calendar_ids(data) == [str(calendar.pk)]
    assert data["calendar_cursor"] != first["calendar_cursor"]
    assert len(data["changes"]["calendars"]["updated"][0]["exceptions"]) == 1


@pytest.mark.django_db
def test_a_calendar_edit_reaches_a_project_whose_own_sequence_did_not_move(
    client: APIClient, project: Project, calendar: Calendar
) -> None:
    """The case the shared draw existed for, now without touching the project row."""
    first = _pull(client, project, since=0)
    _add_holiday(calendar)

    project.refresh_from_db()
    assert project.last_sync_version == first["timestamp"]
    data = _pull(
        client, project, since=first["timestamp"], calendar_cursor=first["calendar_cursor"]
    )
    assert _calendar_ids(data) == [str(calendar.pk)]


@pytest.mark.django_db
def test_without_a_cursor_the_calendar_is_sent_on_every_pull(
    client: APIClient, project: Project, calendar: Calendar
) -> None:
    first = _pull(client, project, since=0)
    data = _pull(client, project, since=first["timestamp"])
    assert _calendar_ids(data) == [str(calendar.pk)]


@pytest.mark.django_db
def test_repointed_project_sends_the_new_calendar(
    client: APIClient, project: Project, calendar: Calendar
) -> None:
    first = _pull(client, project, since=0)
    replacement = Calendar.objects.create(name="Replacement")
    project.calendar = replacement
    project.save()

    data = _pull(
        client, project, since=first["timestamp"], calendar_cursor=first["calendar_cursor"]
    )
    assert _calendar_ids(data) == [str(replacement.pk)]
    assert data["calendar_cursor"].startswith(f"{replacement.pk}:")


@pytest.mark.django_db
def test_project_without_a_calendar_reports_a_null_cursor(client: APIClient) -> None:
    bare = Project.objects.create(name="Bare", start_date=date(2026, 1, 1))
    membership = ProjectMembership.objects.get(role=Role.MEMBER)
    ProjectMembership.objects.create(project=bare, user=membership.user, role=Role.MEMBER)

    data = _pull(client, bare, since=0)
    assert data["calendar_cursor"] is None
    assert _calendar_ids(data) == []


@pytest.mark.django_db
@pytest.mark.parametrize(
    "bad",
    ["nope", "not-a-uuid:3", "00000000-0000-0000-0000-000000000000:x", f"{'0' * 70}:1"],
)
def test_malformed_cursor_is_a_400(client: APIClient, project: Project, bad: str) -> None:
    resp = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": 1, "calendar_cursor": bad})
    assert resp.status_code == 400
    assert "calendar_cursor" in resp.data


@pytest.mark.django_db
def test_cursor_is_pinned_across_a_paging_session(
    client: APIClient, project: Project, calendar: Calendar
) -> None:
    """A calendar edited mid-drain must not move the cursor the client adopts.

    Reporting the fresh version on the last page would let a client adopt a
    cursor above a calendar it was handed in its pre-edit form.
    """
    for i in range(4):
        Task.objects.create(project=project, name=f"T{i}", duration=1)
    page = _pull(client, project, since=0, page_size=2)
    pinned = page["calendar_cursor"]
    assert page["next_cursor"] is not None

    _add_holiday(calendar)
    while page["next_cursor"] is not None:
        page = _pull(client, project, since=0, page_size=2, cursor=page["next_cursor"])
        assert page["calendar_cursor"] == pinned
