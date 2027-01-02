"""Builders shared by the tests of time read from Jira (ADR-1813)."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from typing import Any

from django.db import transaction

from tests.apps.timetracking.report_helpers import MONDAY
from trueppm_api.apps.projects.models import InboundTaskLink, Task
from trueppm_api.apps.timetracking.external_time import (
    ExternalWorklog,
    apply_span,
    record_status,
    set_reading,
)


def worklog(number: int, key: str, minutes: int = 60, day: date = MONDAY) -> ExternalWorklog:
    return ExternalWorklog(
        external_id=str(number),
        issue_key=key,
        title=f"Title of {key}",
        url=f"https://example.atlassian.net/browse/{key}",
        started_at=datetime(day.year, day.month, day.day, 9, tzinfo=UTC),
        minutes=minutes,
    )


def pull(user: Any, *rows: ExternalWorklog, week: date = MONDAY) -> None:
    """Turn reading on and store one week, as the worker does."""
    with transaction.atomic():
        set_reading(user_id=user.pk, source="jira", enabled=True)
        apply_span(
            user_id=user.pk,
            source="jira",
            account_ref="acc-1",
            time_zone="UTC",
            start=week,
            end=week + timedelta(days=6),
            rows=rows,
            complete=True,
        )
        record_status(user_id=user.pk, source="jira", status="ok")


def link(on: Task, key: str, source: str = "jira") -> InboundTaskLink:
    """The link a task push or the Jira import leaves."""
    return InboundTaskLink.objects.create(
        project=on.project, task=on, source=source, external_id=key
    )
