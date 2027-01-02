"""``TimesheetSubmission.first_submitted_at``: set once, and filled for old weeks (ADR-1810 §4)."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model

from trueppm_api.apps.timetracking import review
from trueppm_api.apps.timetracking.backfill import backfill_first_submitted_at
from trueppm_api.apps.timetracking.models import TimesheetSubmission, TimesheetTransition

MONDAY = date(2026, 11, 2)
T0 = datetime(2026, 11, 6, 17, tzinfo=UTC)


@pytest.fixture
def user(db: object) -> Any:
    return get_user_model().objects.create_user(username="logger", password="pw")


def test_set_once(user: Any) -> None:
    first = review.submit_week(user=user, week_start=MONDAY).first_submitted_at
    assert first is not None
    review.withdraw_week(user=user, week_start=MONDAY)
    again = review.submit_week(user=user, week_start=MONDAY)
    again.refresh_from_db()
    assert again.first_submitted_at == first
    assert again.submitted_at > first


def test_backfill_uses_first_transition(user: Any) -> None:
    def week(offset: int, submitted_at: datetime) -> TimesheetSubmission:
        return TimesheetSubmission.objects.create(
            user=user, week_start=MONDAY + timedelta(weeks=offset), submitted_at=submitted_at
        )

    resubmitted, marker, known = week(0, T0 + timedelta(days=3)), week(1, T0), week(2, T0)
    steps = [(3, "draft", "submitted"), (1, "submitted", "draft"), (0, "draft", "submitted")]
    for days, old, new in steps:
        TimesheetTransition.objects.create(
            submission=resubmitted,
            from_status=old,
            to_status=new,
            created_at=T0 + timedelta(days=days),
        )
    kept = T0 - timedelta(days=9)
    TimesheetSubmission.objects.filter(pk=known.pk).update(first_submitted_at=kept)

    assert backfill_first_submitted_at(TimesheetSubmission, TimesheetTransition) == 2
    got = dict(TimesheetSubmission.objects.values_list("pk", "first_submitted_at"))
    assert got == {resubmitted.pk: T0, marker.pk: T0, known.pk: kept}
