"""Notification category derivation (ADR-0216 §3).

A notification's *category* is derived from its ``event_type`` (and, for
mention-sourced rows, from the presence of a ``mention`` FK) — there is no
stored column, so there is nothing to backfill or keep in sync. This module is
the single source of truth for the mapping, consumed by BOTH the serializer's
read-only ``category`` field and the queryset ``?category=`` filter so the two
can never drift. A test iterates every ``NotificationEventType`` and asserts each
maps to a category, so a newly added event can't silently fall through.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from .models import NotificationEventType

if TYPE_CHECKING:
    from .models import Notification

# ---------------------------------------------------------------------------
# Category keys — stable API values surfaced by the serializer and accepted by
# the ?category= filter.
# ---------------------------------------------------------------------------

CATEGORY_MENTIONS = "mentions"
CATEGORY_TASKS = "tasks"
CATEGORY_SIGNALS = "signals"
CATEGORY_PROJECT = "project"
CATEGORY_DIGESTS = "digests"

CATEGORIES: tuple[str, ...] = (
    CATEGORY_MENTIONS,
    CATEGORY_TASKS,
    CATEGORY_SIGNALS,
    CATEGORY_PROJECT,
    CATEGORY_DIGESTS,
)

# event_type → category. Exhaustive over NotificationEventType (enforced by
# test_categories). Grouping per ADR-0216 §3:
#   mentions — a person addressing you
#   tasks    — events about a task you own / are on
#   signals  — schedule-health signals and team-visibility proposals
#   project  — project-lifecycle events
#   digests  — clock-driven weekly summaries (ADR-0663), not event-triggered
_EVENT_TYPE_CATEGORY: dict[str, str] = {
    NotificationEventType.MENTION_INDIVIDUAL.value: CATEGORY_MENTIONS,
    NotificationEventType.MENTION_GROUP.value: CATEGORY_MENTIONS,
    NotificationEventType.TASK_ASSIGNED.value: CATEGORY_TASKS,
    NotificationEventType.TASK_DUE_DATE_CHANGED.value: CATEGORY_TASKS,
    NotificationEventType.COMMENT_ON_MY_TASK.value: CATEGORY_TASKS,
    NotificationEventType.TASK_BLOCKED.value: CATEGORY_TASKS,
    NotificationEventType.TASK_STALE.value: CATEGORY_TASKS,
    NotificationEventType.SPRINT_TASK_RESCHEDULED.value: CATEGORY_TASKS,
    NotificationEventType.TASK_MOVED_SPRINT.value: CATEGORY_TASKS,
    NotificationEventType.SPRINT_MEMBERSHIP_CHANGED.value: CATEGORY_TASKS,
    NotificationEventType.SPRINT_SCOPE_CHANGE_REQUESTED.value: CATEGORY_TASKS,
    NotificationEventType.SPRINT_SCOPE_CHANGE_DECIDED.value: CATEGORY_TASKS,
    NotificationEventType.SPRINT_COMMITMENT_AT_RISK.value: CATEGORY_TASKS,
    # `tasks`, not `project` (#2964): the recipients are the people ASSIGNED to
    # the amended task, so it is an event about work they are on — the same
    # reading as SPRINT_MEMBERSHIP_CHANGED above. `project` is for lifecycle
    # events that reach a whole membership, which this is not.
    NotificationEventType.PLAN_AMENDED.value: CATEGORY_TASKS,
    # `tasks` (#1668): both reach the assignees of the task the notice names.
    NotificationEventType.DEPENDENCY_SLIPPED.value: CATEGORY_TASKS,
    NotificationEventType.TASK_BECAME_CRITICAL.value: CATEGORY_TASKS,
    NotificationEventType.MILESTONE_FORECAST_SHIFTED.value: CATEGORY_SIGNALS,
    NotificationEventType.PROJECT_END_DATE_SHIFTED.value: CATEGORY_SIGNALS,
    NotificationEventType.SIGNAL_CEILING_PROPOSAL_OPENED.value: CATEGORY_SIGNALS,
    NotificationEventType.SIGNAL_CEILING_PROPOSAL_RESOLVED.value: CATEGORY_SIGNALS,
    NotificationEventType.PROJECT_DELETED.value: CATEGORY_PROJECT,
    # `project`, not `tasks` (#2972): the subject is the project's own board and
    # view configuration, and the row carries no task anchor — the recipient's
    # item count is context for a project-level change, not the thing that
    # changed. Contrast PLAN_AMENDED above, where a single task IS the subject.
    NotificationEventType.PROJECT_CONFIG_CHANGED.value: CATEGORY_PROJECT,
    # `project` (#3016): offered to the whole membership and about the project, not
    # about work the recipient is on.
    NotificationEventType.RISK_OPENED.value: CATEGORY_PROJECT,
    NotificationEventType.RISK_ESCALATED.value: CATEGORY_PROJECT,
    NotificationEventType.SPRINT_ACTIVATED.value: CATEGORY_PROJECT,
    NotificationEventType.SPRINT_CLOSED.value: CATEGORY_PROJECT,
    NotificationEventType.TASK_OVERDUE.value: CATEGORY_TASKS,
    NotificationEventType.TASK_STATUS_CHANGED.value: CATEGORY_PROJECT,
    NotificationEventType.MILESTONE_REACHED.value: CATEGORY_PROJECT,
    NotificationEventType.BUDGET_EXCEEDED.value: CATEGORY_PROJECT,
    NotificationEventType.PROGRAM_HEALTH_DIGEST.value: CATEGORY_DIGESTS,
    NotificationEventType.RESOURCE_OVERALLOCATION_DIGEST.value: CATEGORY_DIGESTS,
    # `project`, not a new category (#3645): both events are project/program
    # access-lifecycle notices, the same reading as PROJECT_DELETED above.
    NotificationEventType.MEMBERSHIP_GRANTED.value: CATEGORY_PROJECT,
    NotificationEventType.MEMBERSHIP_ROLE_CHANGED.value: CATEGORY_PROJECT,
    # `project`: a notice about the person's own agent configuration (#4814), the
    # same access-lifecycle reading as the membership notices above.
    NotificationEventType.AGENT_REFUSED.value: CATEGORY_PROJECT,
    # `project`: a notice about the person's own booking on a project (#4806).
    NotificationEventType.ALLOCATION_OVERAGE_ACCEPTED.value: CATEGORY_PROJECT,
    # `tasks` (ADR-1495): both are about the recipient's own logged work (my week was
    # returned) or work they review (my report resubmitted), not a project lifecycle.
    NotificationEventType.TIMESHEET_RETURNED.value: CATEGORY_TASKS,
    NotificationEventType.TIMESHEET_RESUBMITTED.value: CATEGORY_TASKS,
    NotificationEventType.TIMESHEET_EXTERNAL_CHANGED.value: CATEGORY_TASKS,
}


def category_for(notification_or_event_type: Notification | str) -> str:
    """Return the category for a ``Notification`` or a raw ``event_type`` string.

    Mention-sourced rows (a ``mention`` FK set with a blank ``event_type``) are
    ``mentions``; every event-sourced row derives from its ``event_type``. An
    unrecognized event_type falls back to ``mentions`` (the inbox's original
    surface) so the derivation never raises inside a serializer render path.
    """
    if isinstance(notification_or_event_type, str):
        event_type = notification_or_event_type
        has_mention = False
    else:
        event_type = notification_or_event_type.event_type or ""
        has_mention = notification_or_event_type.mention_id is not None
    if not event_type and has_mention:
        return CATEGORY_MENTIONS
    return _EVENT_TYPE_CATEGORY.get(event_type, CATEGORY_MENTIONS)


def event_types_for_category(category: str) -> frozenset[str]:
    """Return the ``event_type`` values that map to ``category``.

    Used by the queryset ``?category=`` filter to translate a category back into
    the set of event types it covers. Note the ``mentions`` category ALSO matches
    mention-sourced rows (blank event_type, ``mention`` FK set); that orthogonal
    condition is applied by the viewset, not here. An unknown category returns an
    empty set, so the filter matches nothing rather than everything.
    """
    return frozenset(
        event_type for event_type, cat in _EVENT_TYPE_CATEGORY.items() if cat == category
    )
