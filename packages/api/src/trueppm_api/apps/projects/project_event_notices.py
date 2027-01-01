"""Opt-in notices for events a write causes: risks, sprints, card moves, milestones (#3016).

These are the first rows of the project notification matrix with no single person as
their subject. A task notice goes to the task's assignee; "Sprint started" is about the
project, so the row itself decides who hears it: **every live project member is a
candidate, and only one who turned the row on for this project gets a notice**
(#3016). The rows default off on every channel, so shipping them sends nothing
to anyone who did not ask.

Every candidate can already read what the notice says: listing risks and sprints is
open to Viewer and up. The copy still leaves out completed points and velocity, which
follow the team's signal policy (ADR-0104).

The notices are written inside the caller's transaction, under a savepoint. The
``Notification`` row is the outbox for its email (ADR-0075), so a row that commits with
the risk or the sprint cannot be lost between that commit and a callback, and a sprint
close that rolls back and is retried leaves no duplicate. A failure is logged and never
refuses the write it describes.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from datetime import datetime
from typing import TYPE_CHECKING, Any

from celery.exceptions import SoftTimeLimitExceeded
from django.db import transaction
from django.utils import timezone

from trueppm_api.apps.projects.commitment_risk import _notice_subject

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Project, Risk, Sprint, Task

logger = logging.getLogger(__name__)


def _actor_name(actor: Any) -> str:
    if actor is None:
        return "Someone"
    return (actor.get_full_name() or actor.get_username()).strip() or "Someone"


def _notify_members(
    *, event_type: str, project_id: Any, actor_id: Any, subject: str, body: str
) -> None:
    """Offer one notice to every live member but the actor; the matrix gate decides.

    Constant query cost: one membership read plus the fan-out's own batched preference
    reads, whatever the size of the project.
    """
    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.notifications.services import create_event_notifications

    try:
        with transaction.atomic():
            recipients = (
                ProjectMembership.objects.filter(
                    project_id=project_id,
                    project__is_deleted=False,
                    is_deleted=False,
                    user__is_active=True,
                )
                .exclude(user_id=actor_id)
                .values_list("user_id", flat=True)
            )
            create_event_notifications(
                event_type=event_type,
                recipient_ids=list(recipients),
                subject=_notice_subject(subject),
                body=body,
                project_id=project_id,
            )
    except SoftTimeLimitExceeded:
        # The sprint close runs under a Celery time limit whose handler re-queues it.
        raise
    except Exception:
        logger.exception("%s notice failed for project %s", event_type, project_id)


def _severity(risk: Risk) -> str:
    return (
        f"Severity {risk.probability * risk.impact} "
        f"(probability {risk.probability}, impact {risk.impact})."
    )


def opted_in_members(*, event_type: str, project_id: Any, actor_id: Any = None) -> list[int]:
    """Live members, other than the actor, who turned this event's project row on.

    The first query reads stored rows only (the rows default off, so a member with no
    row cannot be opted in) and answers "nobody" for almost every project, which
    keeps the cost on a task save to one query. Drafts send nothing (#2962).
    """
    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.notifications.models import ProjectNotificationPreference
    from trueppm_api.apps.notifications.services import (
        PROJECT_MATRIX_ROW_FOR_EVENT,
        project_opted_in,
    )
    from trueppm_api.apps.projects.lifecycle import exclude_draft_projects

    row = PROJECT_MATRIX_ROW_FOR_EVENT[str(event_type)]
    stored = exclude_draft_projects(
        ProjectNotificationPreference.objects.filter(
            project_id=project_id,
            project__is_deleted=False,
            paused=False,
            **{f"matrix__{row}__in_app": True},
        )
    ).exclude(user_id=actor_id)
    candidates = list(stored.values_list("user_id", flat=True))
    if not candidates:
        return []
    live = list(
        ProjectMembership.objects.filter(
            project_id=project_id,
            user_id__in=candidates,
            user__is_active=True,
            project__is_deleted=False,
            is_deleted=False,
        ).values_list("user_id", flat=True)
    )
    return project_opted_in(str(event_type), project_id, live)


def _hour_start() -> datetime:
    return timezone.now().replace(minute=0, second=0, microsecond=0)


def _upsert_hourly(
    *,
    event_type: str,
    task: Task,
    actor: Any,
    compose: Callable[[datetime, str, list[int]], tuple[str, str, Any]],
) -> None:
    """Keep ONE notice per member, project and clock hour, rewritten as events arrive.

    A board can see hundreds of moves a day, so these two events must not write a row,
    or send an email, per event. The first event of an hour writes the notice; later
    ones rewrite it and mark it unread. Email is queued only by the first, so it is
    bounded to one per member, project and hour too.
    """
    from trueppm_api.apps.notifications.services import upsert_grouped_event_notification

    try:
        with transaction.atomic():
            recipients = opted_in_members(
                event_type=event_type,
                project_id=task.project_id,
                actor_id=getattr(actor, "pk", None),
            )
            if not recipients:
                return
            hour = _hour_start()
            group_key = f"{event_type.split('.')[0]}:{task.project_id}:{hour:%Y%m%d%H}"
            subject, body, task_id = compose(hour, group_key, recipients)
            upsert_grouped_event_notification(
                event_type=event_type,
                recipient_ids=recipients,
                project_id=task.project_id,
                group_key=group_key,
                subject=_notice_subject(subject),
                body=body,
                task_id=task_id,
            )
    except SoftTimeLimitExceeded:
        raise
    except Exception:
        logger.exception("%s notice failed for task %s", event_type, task.pk)


def notify_card_moved(task: Task, *, actor: Any) -> None:
    """Announce that a person moved a task to another status column."""
    from trueppm_api.apps.notifications.models import Notification, NotificationEventType
    from trueppm_api.apps.projects.models import TaskStatus
    from trueppm_api.apps.workspace.models import Workspace

    event_type = NotificationEventType.TASK_STATUS_CHANGED.value

    def _compose(_hour: datetime, group_key: str, recipients: list[int]) -> tuple[str, str, Any]:
        move = (
            f'{_actor_name(actor)} moved "{task.name}" to '
            f"{TaskStatus(task.status).label} in {task.project.name}."
        )
        # Worded for "more than one move" once any member's notice for this hour exists.
        # It may be one card moved twice, so the text counts moves, not cards.
        if Notification.objects.filter(
            recipient_id__in=recipients, event_type=event_type, group_key=group_key
        ).exists():
            return (
                f"Card moves in {task.project.name}",
                f"More than one move in the last hour. Latest: {move}",
                None,
            )
        return (f"Card moved: {task.name}", move, task.pk)

    # The board belongs to the Agile area; a workspace that turned it off is not told
    # about its columns.
    if Workspace.objects.filter(singleton_key=1, agile_enabled=False).exists():
        return
    _upsert_hourly(event_type=event_type, task=task, actor=actor, compose=_compose)


def notify_milestone_reached(task: Task, *, actor: Any) -> None:
    """Announce that a milestone was completed."""
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.projects.models import Task, TaskStatus

    def _compose(hour: datetime, _group_key: str, _recipients: list[int]) -> tuple[str, str, Any]:
        names = list(
            Task.objects.filter(
                project_id=task.project_id,
                is_milestone=True,
                is_deleted=False,
                status=TaskStatus.COMPLETE,
                status_changed_at__gte=hour,
            )
            .order_by("status_changed_at")
            .values_list("name", flat=True)
        )
        if len(names) > 1:
            return (
                f"{len(names)} milestones reached in {task.project.name}",
                f"Reached in the last hour: {', '.join(names[-10:])}.",
                None,
            )
        return (
            f"Milestone reached: {task.name}",
            f'{_actor_name(actor)} completed the milestone "{task.name}" in {task.project.name}.',
            task.pk,
        )

    _upsert_hourly(
        event_type=NotificationEventType.MILESTONE_REACHED.value,
        task=task,
        actor=actor,
        compose=_compose,
    )


def notify_risk_opened(risk: Risk, *, actor: Any) -> None:
    """Announce a risk created in the Open state, the ADR-0206 ``risk.opened`` trigger."""
    from trueppm_api.apps.notifications.models import NotificationEventType

    _notify_members(
        event_type=NotificationEventType.RISK_OPENED,
        project_id=risk.project_id,
        actor_id=actor.pk,
        subject=f"New risk: {risk.title}",
        body=(
            f'{_actor_name(actor)} logged the risk "{risk.title}" in {risk.project.name}. '
            f"{_severity(risk)}"
        ),
    )


def notify_risk_escalated(risk: Risk, *, previous_severity: int, actor: Any) -> None:
    """Announce a rise in severity, the ADR-0206 ``risk.escalated`` trigger."""
    from trueppm_api.apps.notifications.models import NotificationEventType

    _notify_members(
        event_type=NotificationEventType.RISK_ESCALATED,
        project_id=risk.project_id,
        actor_id=actor.pk,
        subject=f"Risk escalated: {risk.title}",
        body=(
            f'{_actor_name(actor)} raised the severity of "{risk.title}" in '
            f"{risk.project.name} from {previous_severity}. {_severity(risk)}"
        ),
    )


def notify_risks_imported(project: Project, risks: Sequence[Risk], *, actor: Any) -> None:
    """Announce a CSV import of risks as ONE notice, however many rows it held.

    Counts only the risks imported as Open, matching the single-create trigger.
    """
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.projects.models import RiskStatus

    opened = [risk for risk in risks if risk.status == RiskStatus.OPEN]
    if not opened:
        return
    if len(opened) == 1:
        notify_risk_opened(opened[0], actor=actor)
        return
    _notify_members(
        event_type=NotificationEventType.RISK_OPENED,
        project_id=project.pk,
        actor_id=actor.pk,
        subject=f"{len(opened)} new risks in {project.name}",
        body=f"{_actor_name(actor)} imported {len(opened)} open risks into {project.name}.",
    )


def notify_sprint_started(sprint: Sprint, *, actor: Any) -> None:
    """Announce a sprint's activation to the members who asked to hear about it."""
    from trueppm_api.apps.notifications.models import NotificationEventType

    _notify_members(
        event_type=NotificationEventType.SPRINT_ACTIVATED,
        project_id=sprint.project_id,
        actor_id=actor.pk,
        subject=f"Sprint started: {sprint.name}",
        body=(
            f"{_actor_name(actor)} started {sprint.name} in {sprint.project.name}. "
            f"It runs from {sprint.start_date.isoformat()} to {sprint.finish_date.isoformat()}."
        ),
    )


def notify_sprint_closed(sprint: Sprint, *, actor: Any) -> None:
    """Announce a completed close. ``actor`` is ``None`` if the requester was deleted."""
    from trueppm_api.apps.notifications.models import NotificationEventType

    _notify_members(
        event_type=NotificationEventType.SPRINT_CLOSED,
        project_id=sprint.project_id,
        actor_id=getattr(actor, "pk", None),
        subject=f"Sprint closed: {sprint.name}",
        body=f"{_actor_name(actor)} closed {sprint.name} in {sprint.project.name}.",
    )
