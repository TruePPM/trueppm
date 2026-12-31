"""Opt-in notices for project-wide events: a risk logged, a sprint started or closed (#3016).

These are the first rows of the project notification matrix with no single person as
their subject. A task notice goes to the task's assignee; "Sprint started" is about the
project, so the row itself decides who hears it: **every live project member is a
candidate, and only one who turned the row on for this project gets a notice**
(ADR-1696 §4). The rows default off on every channel, so shipping them sends nothing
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
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from celery.exceptions import SoftTimeLimitExceeded
from django.db import transaction

from trueppm_api.apps.projects.commitment_risk import _notice_subject

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Project, Risk, Sprint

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
