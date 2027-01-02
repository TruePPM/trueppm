"""Builders shared by the tests of what a reviewer may see (ADR-1810 §4, §8)."""

from __future__ import annotations

import secrets
from datetime import date, datetime, time, timedelta
from typing import Any

from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import SCOPE_MCP_READ, ApiToken, Calendar, Project, Task
from trueppm_api.apps.resources.models import Resource, TaskResource
from trueppm_api.apps.timetracking.models import (
    ReportingLine,
    TimeEntry,
    TimesheetStatus,
    TimesheetSubmission,
)

User = get_user_model()

MONDAY = date(2026, 3, 2)
FRIDAY = MONDAY + timedelta(days=4)
NEXT = MONDAY + timedelta(days=7)
WEEK = MONDAY.isoformat()
REPORTS = "/api/v1/me/reports/"


def person(username: str, **fields: Any) -> Any:
    return User.objects.create_user(username=username, password="pw", **fields)


def reports_to(user: Any, manager: Any) -> None:
    ReportingLine.objects.update_or_create(user=user, defaults={"manager": manager})


def session(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def agent(owner: Any) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        name="t",
        token_hash=sha256_hex(raw),
        token_prefix=raw[:8],
        created_by=owner,
        owner=owner,
        scopes=[SCOPE_MCP_READ],
        expires_at=timezone.now() + timedelta(days=30),
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def project(name: str, *members: Any, hours: float = 8.0, **fields: Any) -> Project:
    calendar = Calendar.objects.create(name=name, working_days=31, hours_per_day=hours)
    made = Project.objects.create(name=name, start_date=MONDAY, calendar=calendar, **fields)
    for user in members:
        ProjectMembership.objects.create(project=made, user=user, role=Role.MEMBER)
    return made


def task(
    on: Project, name: str = "Pour", start: date = MONDAY, finish: date = FRIDAY, **kw: Any
) -> Task:
    return Task.objects.create(
        project=on, name=name, duration=5, early_start=start, early_finish=finish, **kw
    )


def book(on: Task, resource: Resource, units: str = "1.0") -> None:
    TaskResource.objects.create(task=on, resource=resource, units=units)


def log(user: Any, on: Task | None, minutes: int = 60, day: date = MONDAY, **kw: Any) -> TimeEntry:
    return TimeEntry.objects.create(user=user, task=on, minutes=minutes, entry_date=day, **kw)


def submit(
    user: Any,
    week: date = MONDAY,
    status: str = TimesheetStatus.SUBMITTED,
    first: datetime | None = None,
) -> TimesheetSubmission:
    """A submission row as the service leaves it. ``first`` defaults to now."""
    at = first or timezone.now()
    return TimesheetSubmission.objects.create(
        user=user,
        week_start=week,
        status=status,
        submitted_at=at,
        first_submitted_at=at,
        return_reason="Look again" if status == TimesheetStatus.RETURNED else "",
    )


def days_ago(days: int) -> datetime:
    return timezone.make_aware(datetime.combine(timezone.localdate(), time())) - timedelta(
        days=days
    )
