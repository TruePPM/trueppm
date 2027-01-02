"""Webhooks that belong to a person, and the two events only they receive (ADR-1810 §7).

``time_entry.changed`` and ``timesheet.status_changed`` are about one person's time. They
go to that person, and to their current reviewer for what the reviewer may read at that
moment. The right is asked twice, by the same functions (``timetracking.changes``): when
the delivery is written, and again before every attempt to send it, because a manager, or
the week's status, can change while a delivery waits.
"""

from __future__ import annotations

from datetime import date
from typing import TYPE_CHECKING, Any
from uuid import UUID

from django.db import transaction
from django.db.models import Q

from trueppm_api.apps.timetracking.changes import change_readers, week_readers
from trueppm_api.apps.timetracking.signals import announcement_memo
from trueppm_api.apps.webhooks.dispatch import _create_and_enqueue

if TYPE_CHECKING:
    from trueppm_api.apps.webhooks.models import WebhookDelivery


def _readers(event_type: str, subject: dict[str, Any]) -> set[int]:
    """Who may read what this event is about right now. An unknown event: nobody."""
    if event_type == "time_entry.changed":
        return change_readers(UUID(subject["change"]))
    if event_type == "timesheet.status_changed":
        week = date.fromisoformat(subject["week_start"])
        return week_readers(subject["owner"], [week])[week]
    return set()


def may_still_receive(delivery: WebhookDelivery) -> bool:
    """Whether this delivery may be sent now. Always true for a project or program webhook.

    A personal webhook's event with no ``subject`` cannot be checked, so it is refused. A
    test ping is about nobody's time and needs only an active registrant.
    """
    from trueppm_api.apps.webhooks.models import PING_EVENT_TYPE

    webhook = delivery.webhook
    if webhook.user is None:
        return True
    if not webhook.user.is_active:
        return False
    if delivery.event_type == PING_EVENT_TYPE:
        return True
    if not delivery.subject:
        return False
    return webhook.user.pk in _readers(delivery.event_type, delivery.subject)


def dispatch_personal_webhooks(
    event_type: str, payload: dict[str, Any], *, subject: dict[str, Any]
) -> None:
    """Write a delivery for each webhook of the person, or of their reviewer if allowed.

    ``subject["owner"]`` is whose time it is. Nearly everyone has no personal webhook, so
    that is asked first and costs one query. The savepoint keeps a failed insert from
    undoing the change to the person's time.
    """
    from trueppm_api.apps.timetracking.models import ReportingLine
    from trueppm_api.apps.webhooks.models import Webhook

    owner_id = subject["owner"]
    # A cascade announces thousands of steps at once: one lookup per person, not per step.
    memo = announcement_memo.get()
    key = ("personal_webhooks", owner_id, event_type)
    webhooks = None if memo is None else memo.get(key)
    if webhooks is None:
        managers = ReportingLine.objects.filter(user_id=owner_id).values("manager_id")
        webhooks = list(
            Webhook.objects.filter(
                Q(user_id=owner_id) | Q(user_id__in=managers),
                user__is_active=True,
                is_active=True,
                events__contains=[event_type],
            )
        )
        if memo is not None:
            memo[key] = webhooks
    if not webhooks:
        return
    readers = _readers(event_type, subject)
    with transaction.atomic():
        _create_and_enqueue(
            [webhook for webhook in webhooks if webhook.user_id in readers],
            event_type,
            [payload],
            None,
            enqueue_on_commit=True,
            subject=subject,
        )


def on_time_entry_changed(
    sender: object, change_id: str, entry_id: str, owner_id: int, **_: object
) -> None:
    """``time_entry.changed``: which entry and which step of its history, nothing else."""
    dispatch_personal_webhooks(
        "time_entry.changed",
        {"id": entry_id, "change": change_id},
        subject={"owner": owner_id, "change": change_id},
    )


def on_timesheet_review_changed(sender: object, user_id: int, week_start: str, **_: object) -> None:
    """``timesheet.status_changed``: whose week and which one, not the new status."""
    dispatch_personal_webhooks(
        "timesheet.status_changed",
        {"user": user_id, "week_start": week_start},
        subject={"owner": user_id, "week_start": week_start},
    )


def connect_time_receivers() -> None:
    from trueppm_api.apps.timetracking.signals import time_entry_changed, timesheet_review_changed

    time_entry_changed.connect(on_time_entry_changed, dispatch_uid="webhooks.time_entry_changed")
    timesheet_review_changed.connect(
        on_timesheet_review_changed, dispatch_uid="webhooks.timesheet_status_changed"
    )
