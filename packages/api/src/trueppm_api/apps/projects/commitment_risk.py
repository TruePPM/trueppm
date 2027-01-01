"""Sprint commitment status, at-risk detection and commitment notices (ADR-1485 D3, D8, D10).

Three things share this module because they share one definition of *at risk*: a
committed task of an ACTIVE sprint that the last recalculation places after the
sprint's finish date.

* :func:`commitment_status_payload` is the read behind
  ``GET /sprints/<id>/commitment-status/``.
* :func:`detect_commitment_at_risk` runs after a recalculation, announces the tasks
  that have just become at risk (webhook ``sprint.commitment_at_risk`` and an
  unmutable in-app notice for the accept authority) and forgets the ones that
  recovered.
* :func:`notify_scope_change_requested` is the batched notice for a change awaiting
  a decision, and :func:`notify_scope_change_decided` tells the requester the answer.
* :func:`notify_commitment_slip_applied` tells the other sprint leads who moved
  committed work past the sprint's end, and why, when nobody had to decide it, and
  :func:`notify_commitment_slip_assignee` tells the person who holds the task.

Nothing here computes a schedule date. At-risk is a comparison of the task's stored
CPM ``early_finish`` with the sprint's ``finish_date``; the slip in working days is
read with the variance read's own calendar arithmetic; ``cause`` is the engine's
derivation sentence from :func:`~trueppm_api.apps.scheduling.derivation_summary.finish_causes`.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

from celery.exceptions import SoftTimeLimitExceeded
from django.db import transaction
from django.utils import timezone

logger = logging.getLogger(__name__)

#: Task names listed in a notice body before it says "and N more".
_NOTICE_NAME_LIMIT = 5

#: Set on the task instance by :func:`notify_commitment_slip_applied`: the leads it
#: told. The task write's own reschedule fan-out leaves them out, so a lead who also
#: has work in the sprint is not told about one move twice.
SLIP_LEADS_NOTIFIED_ATTR = "_commitment_slip_leads_notified"

_suppressed: ContextVar[bool] = ContextVar("commitment_detection_suppressed", default=False)


@contextmanager
def suppress_commitment_detection() -> Iterator[None]:
    """Skip :func:`detect_commitment_at_risk` for the duration of the block.

    For a schedule run that no person caused, where a notice would be noise: the demo
    seed's landing overlay schedules the sample program, and its sprints already
    carry committed tasks past their ends, so the run would otherwise fill the demo
    inboxes with at-risk notices before any visitor arrives.
    """
    token = _suppressed.set(True)
    try:
        yield
    finally:
        _suppressed.reset(token)


def notices_suppressed() -> bool:
    """Whether the running block is inside :func:`suppress_commitment_detection`.

    The other schedule notices read it too (``projects.schedule_notices``, #1668):
    a schedule run no person caused is noise for every one of them, not only for
    at-risk detection.
    """
    return _suppressed.get()


def _at_risk_queryset(sprint: Any) -> Any:
    """Committed, unfinished tasks whose recalculated finish is after the sprint's end.

    ``committed_sprint_tasks`` is the one definition of "in the commitment"
    (ADR-0102): it already leaves out pending injections and deleted tasks. A task
    with no CPM finish yet, a finished task and a completed one cannot be at risk.
    """
    from trueppm_api.apps.projects.models import TaskStatus, committed_sprint_tasks

    return (
        committed_sprint_tasks(sprint.pk)
        .filter(early_finish__gt=sprint.finish_date, actual_finish__isnull=True)
        .exclude(status=TaskStatus.COMPLETE)
        .exclude(percent_complete__gte=100)
        .order_by("early_finish", "name", "pk")
    )


def _working_days_late(sprint: Any, tasks: list[Any]) -> dict[Any, int | None]:
    """``{task_id: working days between the sprint end and the task's finish}``."""
    from trueppm_api.apps.projects.baseline_variance import finish_delta, memoized_count
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars

    if not tasks:
        return {}
    calendar = project_sched_calendars([sprint.project_id])[str(sprint.project_id)]
    count = memoized_count(calendar)
    return {
        t.pk: finish_delta((sprint.finish_date, False), (t.early_finish, False), calendar, count)
        for t in tasks
    }


def _requester_name(user: Any) -> str | None:
    if user is None:
        return None
    return str(user.get_full_name() or user.get_username())


def commitment_status_payload(sprint: Any, *, with_causes: bool = True) -> dict[str, Any]:
    """The ``commitment-status`` body: at-risk committed tasks and open scope changes.

    ``at_risk`` is read from the last recalculation's stored finishes and carries the
    provenance of each finish (``cause``, ``derivation_ref``; ADR-1485 D10.2), which
    costs one CPM pass for the whole list. An ACTIVE sprint is the only one with a
    commitment to be at risk against, so any other state reads empty.
    ``open_scope_changes`` lists the PENDING rows of both kinds. Names are returned
    to a caller who is already a project member, as on the existing scope-changes read.

    ``with_causes=False``, for a caller that is not served causes, leaves every
    ``cause`` and ``derivation_ref`` null without running the pass; that is not
    reported as ``causes_unavailable``.
    """
    from trueppm_api.apps.projects.models import (
        ScopeChangeStatus,
        SprintScopeChange,
        SprintState,
        format_qualified_ref,
        format_short_id_display,
    )
    from trueppm_api.apps.scheduling.derivation_summary import finish_causes

    # Every task listed here is in this sprint's project, so its key qualifies all
    # of them (#3888): an agent cites ``PLAT-T-10``, not a UUID.
    code = sprint.project.code

    def _qualified(task: Any) -> str | None:
        if task is None:
            return None
        return format_qualified_ref(code, format_short_id_display(task.short_id, "T"))

    now = timezone.now()
    at_risk: list[dict[str, Any]] = []
    causes_unavailable = False
    if sprint.state == SprintState.ACTIVE:
        tasks = list(_at_risk_queryset(sprint))
        late = _working_days_late(sprint, tasks)
        expected = {str(t.pk): t.early_finish for t in tasks}
        found = finish_causes(sprint.project, expected) if with_causes else None
        causes_unavailable = with_causes and found is None
        causes = found or {t: {"cause": None, "derivation_ref": None} for t in expected}
        at_risk = [
            {
                "task_id": t.pk,
                "task_qualified_id": _qualified(t),
                "task_name": t.name,
                "finish": t.early_finish,
                "working_days_after_sprint_end": late[t.pk],
                **causes[str(t.pk)],
            }
            for t in tasks
        ]

    rows = (
        SprintScopeChange.objects.filter(sprint_id=sprint.pk, status=ScopeChangeStatus.PENDING)
        .select_related("task", "added_by")
        .order_by("added_at", "pk")
    )
    open_changes = [
        {
            "id": r.pk,
            "kind": r.kind,
            "batch_id": r.batch_id,
            "task_id": r.task_id,
            "task_qualified_id": _qualified(r.task),
            "task_name": r.item_name,
            "requested_by": r.added_by_id,
            "requested_by_name": _requester_name(r.added_by),
            "requested_at": r.added_at,
            "age_seconds": max(0, int((now - r.added_at).total_seconds())),
            "proposed_start": r.proposed_start,
            "proposed_finish": r.proposed_finish,
            "reason": r.reason,
        }
        for r in rows
    ]
    return {
        "sprint_id": sprint.pk,
        "sprint_finish_date": sprint.finish_date,
        "at_risk_count": len(at_risk),
        "at_risk": at_risk,
        "open_scope_change_count": len(open_changes),
        "oldest_open_age_seconds": open_changes[0]["age_seconds"] if open_changes else None,
        "open_scope_changes": open_changes,
        "as_of": now,
        "causes_unavailable": causes_unavailable,
    }


def _notice_subject(text: str) -> str:
    """Fit ``text`` to ``Notification.subject``, ending in an ellipsis when it is cut.

    A sprint name is user text and can be as long as the subject column itself, so a
    subject built around it overflows the column. The insert then raises, the
    best-effort notice swallows it, and nobody is told. The bound is read from the
    model field so it follows a column change.
    """
    from trueppm_api.apps.notifications.models import Notification

    limit = Notification._meta.get_field("subject").max_length or 255
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _notice_names(names: list[str]) -> str:
    shown = ", ".join(f'"{n}"' for n in names[:_NOTICE_NAME_LIMIT])
    extra = len(names) - _NOTICE_NAME_LIMIT
    return f"{shown} and {extra} more" if extra > 0 else shown


def detect_commitment_at_risk(project_id: Any) -> int:
    """Announce committed tasks that a recalculation has just pushed past a sprint's end.

    Called once after every successful recalculation, single-project or program,
    and after a sprint is activated, which changes the at-risk set without a
    recalculation. (An active sprint's dates cannot be edited, ADR-0073, so no other
    sprint write needs it.) For each ACTIVE sprint it diffs the current
    at-risk set with :class:`SprintCommitmentRisk` (the ones already announced):
    tasks newly at risk are announced once, tasks no longer at risk are forgotten so
    a later relapse is announced again. Per sprint, the diff, the in-app notices, the
    dedupe rows and the webhook's delivery rows are one transaction under the
    sprint's row lock, so two detections of one sprint cannot both announce a task,
    and a crash leaves nothing marked announced for the next run to skip. The
    delivery jobs are queued after that commit.

    Never raises, and each sprint is isolated from the others: the caller is a
    recalculation that has already persisted, and neither a notice nor a webhook is
    worth failing or retrying one over. Returns the number of tasks announced.
    """
    from trueppm_api.apps.projects.models import Sprint, SprintState

    if _suppressed.get():
        return 0
    announced = 0
    try:
        sprints = list(
            Sprint.objects.filter(
                project_id=project_id, state=SprintState.ACTIVE, is_deleted=False
            ).select_related("project")
        )
    except Exception:
        logger.warning(
            "commitment at-risk detection failed for project %s", project_id, exc_info=True
        )
        return 0
    for sprint in sprints:
        try:
            announced += _detect_for_sprint(sprint)
        except SoftTimeLimitExceeded:
            # The soft limit fired after the CPM results persisted. Re-raising would
            # land in the recalculation's timeout handler, which dead-letters the run
            # and broadcasts cpm_error for a schedule that was in fact saved. Stop
            # here instead and let the task return inside the grace period before
            # the hard limit; the sprints left unchecked are checked by the next
            # recalculation, since nothing was recorded for them.
            logger.warning(
                "commitment at-risk detection for project %s stopped at the soft time limit",
                project_id,
            )
            break
        except Exception:
            logger.warning(
                "commitment at-risk detection failed for sprint %s", sprint.pk, exc_info=True
            )
    return announced


def _detect_for_sprint(sprint: Any) -> int:
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import create_event_notifications
    from trueppm_api.apps.projects.models import Sprint, SprintCommitmentRisk, SprintState
    from trueppm_api.apps.projects.services import _sprint_lead_recipient_ids
    from trueppm_api.apps.projects.views import _dispatch_webhooks

    with transaction.atomic():
        # Serialize concurrent detections of one sprint on its row (a project run and
        # its program run finishing back to back). The lock is held until this
        # transaction commits, and every write below, including the dedupe rows, is
        # in it, so a second detection waits here and then reads the first one's
        # rows: it cannot see a task as new that the first already announced.
        # FOR NO KEY UPDATE (#5257): it conflicts with itself, which is all the
        # serialization needs, and unlike FOR UPDATE it does not block the FOR KEY
        # SHARE a task write takes on this sprint while holding the project row.
        Sprint.objects.select_for_update(no_key=True, of=("self",)).filter(pk=sprint.pk).first()
        # Re-read the sprint under the lock: a close or cancel that committed while
        # this run waited means there is no commitment left to be at risk against.
        sprint = (
            Sprint.objects.select_related("project")
            .filter(pk=sprint.pk, state=SprintState.ACTIVE, is_deleted=False)
            .first()
        )
        if sprint is None:
            return 0
        tasks = list(_at_risk_queryset(sprint))
        flagged = {r.task_id: r for r in SprintCommitmentRisk.objects.filter(sprint_id=sprint.pk)}
        current_ids = {t.pk for t in tasks}

        gone = [r.pk for tid, r in flagged.items() if tid not in current_ids]
        if gone:
            SprintCommitmentRisk.objects.filter(pk__in=gone).delete()
        for t in tasks:
            row = flagged.get(t.pk)
            if row is not None and row.finish != t.early_finish:
                row.finish = t.early_finish
                row.save(update_fields=["finish"])
        new = [t for t in tasks if t.pk not in flagged]
        if not new:
            return 0
        late = _working_days_late(sprint, new)
        pid = str(sprint.project_id)
        payload = {
            "project": pid,
            "sprint": str(sprint.pk),
            "task_count": len(new),
            "tasks": [
                {
                    "task": str(t.pk),
                    "finish": t.early_finish.isoformat(),
                    "working_days_after_sprint_end": late[t.pk],
                }
                for t in new
            ],
            "sprint_finish_date": sprint.finish_date.isoformat(),
        }
        names = [t.name for t in new]
        count = len(new)
        # One notice per recipient per run, however many tasks are newly at risk.
        create_event_notifications(
            event_type=NotificationEventType.SPRINT_COMMITMENT_AT_RISK,
            recipient_ids=_sprint_lead_recipient_ids(sprint.project_id, None),
            project_id=sprint.project_id,
            subject=_notice_subject(
                f"{count} committed task{'s' if count != 1 else ''} at risk of missing "
                f"the end of {sprint.name}"
            ),
            body=(
                f"After the last recalculation, {_notice_names(names)} "
                f"{'are' if count != 1 else 'is'} expected to finish after "
                f"{sprint.name} ends on {sprint.finish_date.isoformat()}."
            ),
            task_id=new[0].pk if count == 1 else None,
        )
        # The dedupe rows, the notices and the webhook's delivery rows (ADR-1485 D6,
        # ids and working-day deltas only) commit together or not at all: a crash
        # before the commit leaves nothing marked announced, and the next detection
        # announces again. The delivery jobs are queued only after the commit, so a
        # worker never looks for a row that is not there yet.
        SprintCommitmentRisk.objects.bulk_create(
            [
                SprintCommitmentRisk(sprint_id=sprint.pk, task_id=t.pk, finish=t.early_finish)
                for t in new
            ]
        )
        _dispatch_webhooks(pid, "sprint.commitment_at_risk", payload, enqueue_on_commit=True)
    return len(new)


def notify_scope_change_requested(row: Any) -> None:
    """Tell the accept authority a change to the sprint's commitment awaits a decision.

    Slips of one request share a ``batch_id``, so they share one notice per
    recipient that is rewritten as each further row lands ("3 tasks · accept all /
    review"). An injection has no batch, so each is its own notice. The requester is
    never told about their own request. Runs inside the write's transaction: the
    notice and the row commit together, and the email, when a recipient opted into
    it, goes out through the existing notification-email drain.

    Best-effort by design for the write it rides on: a failure is logged and
    swallowed, because a notice is not worth refusing the request that caused it.
    """
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import (
        create_event_notifications,
        upsert_grouped_event_notification,
    )
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )
    from trueppm_api.apps.projects.services import _sprint_lead_recipient_ids

    try:
        project_id = row.task.project_id
        recipients = _sprint_lead_recipient_ids(project_id, row.added_by_id)
        if not recipients:
            return
        sprint_name = row.sprint.name
        with transaction.atomic():
            if row.kind == ScopeChangeKind.SLIP and row.batch_id:
                names = list(
                    SprintScopeChange.objects.filter(
                        batch_id=row.batch_id, status=ScopeChangeStatus.PENDING
                    )
                    .order_by("added_at", "pk")
                    .values_list("subtask_name", flat=True)
                )
                count = len(names)
                upsert_grouped_event_notification(
                    event_type=NotificationEventType.SPRINT_SCOPE_CHANGE_REQUESTED,
                    recipient_ids=recipients,
                    project_id=project_id,
                    group_key=f"batch:{row.batch_id}",
                    subject=_notice_subject(
                        f"{count} commitment change{'s' if count != 1 else ''} awaiting "
                        f"your decision in {sprint_name}"
                    ),
                    body=(
                        f"{count} task{'s' if count != 1 else ''} · accept all / review: "
                        f"{_notice_names(names)}. Dates move only when someone with the "
                        f"authority to accept them does."
                    ),
                    task_id=row.task_id if count == 1 else None,
                )
            else:
                create_event_notifications(
                    event_type=NotificationEventType.SPRINT_SCOPE_CHANGE_REQUESTED,
                    recipient_ids=recipients,
                    subject=_notice_subject(
                        f"A task was added to {sprint_name} and awaits your decision"
                    ),
                    body=(
                        f'"{row.item_name}" was added to {sprint_name} after it started. '
                        "It stays out of the commitment until someone accepts it."
                    ),
                    project_id=project_id,
                    task_id=row.task_id,
                )
    except Exception:
        logger.warning(
            "scope-change notice failed for row %s", getattr(row, "pk", None), exc_info=True
        )


def _slip_why(rows: Any, shown: list[Any], *, may_read: bool) -> str:
    """The closing sentence of a slip notice: the reason, or that it is withheld.

    The reason is free text that lives in the Decisions log, whose readers the team
    chooses (ADR-0167), so a recipient that log would refuse is told that a reason
    exists and not what it says.
    """
    if not may_read:
        return " A reason was recorded in the Decisions log, which your role cannot open."
    if len(rows.order_by().values_list("reason", flat=True).distinct()[:2]) < 2:
        return f" Reason: {shown[0].reason.strip()}"
    each = "; ".join(f'"{r.item_name}": {r.reason.strip()}' for r in shown)
    return f" Reasons: {each}"


def _notify_slip_leads(row: Any, rows: Any, leads: list[Any], readers: set[Any]) -> None:
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import upsert_grouped_event_notification

    count = rows.count()
    shown = list(rows[:_NOTICE_NAME_LIMIT])
    who = _requester_name(row.decided_by) or "Someone"
    if count == 1:
        subject = f'{who} moved "{row.item_name}" past the end of {row.sprint.name}'
        what = (
            f'{who} moved "{row.item_name}". It is now expected to finish on '
            f"{row.proposed_finish.isoformat()}, after {row.sprint.name} ends on "
            f"{row.sprint.finish_date.isoformat()}."
        )
    else:
        subject = f"{who} moved {count} committed tasks past the end of their sprint"
        listed = ", ".join(f'"{r.item_name}" ({r.proposed_finish.isoformat()})' for r in shown)
        extra = f" and {count - len(shown)} more" if count > len(shown) else ""
        what = f"{who} moved {listed}{extra}. Each is now expected to finish after its sprint ends."
    for may_read in (True, False):
        recipients = [uid for uid in leads if (uid in readers) is may_read]
        if recipients:
            upsert_grouped_event_notification(
                event_type=NotificationEventType.SPRINT_COMMITMENT_AT_RISK,
                recipient_ids=recipients,
                project_id=row.task.project_id,
                group_key=_slip_group_key(row),
                subject=_notice_subject(subject),
                body=what + _slip_why(rows, shown, may_read=may_read),
                task_id=row.task_id if count == 1 else None,
            )


def _slip_change_text(row: Any) -> str:
    changes = []
    if row.proposed_start != row.base_start:
        was = row.base_start.isoformat() if row.base_start else "unscheduled"
        changes.append(f"moved its start from {was} to {row.proposed_start.isoformat()}")
    if row.proposed_duration != row.base_duration:
        changes.append(
            f"changed its duration from {row.base_duration} to {row.proposed_duration} working days"
        )
    return " and ".join(changes)


def _notify_slip_assignee(row: Any, rows: Any, *, may_read: bool) -> None:
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import upsert_grouped_event_notification

    assignee_id = row.task.assignee_id
    mine = rows.filter(task__assignee_id=assignee_id)
    count = mine.count()
    shown = list(mine[:_NOTICE_NAME_LIMIT])
    who = _requester_name(row.decided_by) or "Someone"
    if count == 1:
        subject = f'Your task "{row.item_name}" now runs past the end of {row.sprint.name}'
        what = (
            f"{who} {_slip_change_text(row)}. It is now expected to finish on "
            f"{row.proposed_finish.isoformat()}, after {row.sprint.name} ends on "
            f"{row.sprint.finish_date.isoformat()}."
        )
    else:
        subject = f"{count} of your tasks now run past the end of their sprint"
        listed = ", ".join(f'"{r.item_name}" ({r.proposed_finish.isoformat()})' for r in shown)
        extra = f" and {count - len(shown)} more" if count > len(shown) else ""
        what = (
            f"{who} rescheduled {listed}{extra}. Each is now expected to finish "
            "after its sprint ends."
        )
    upsert_grouped_event_notification(
        event_type=NotificationEventType.TASK_DUE_DATE_CHANGED,
        recipient_ids=[assignee_id],
        project_id=row.task.project_id,
        group_key=_slip_group_key(row),
        subject=_notice_subject(subject),
        body=what + _slip_why(mine, shown, may_read=may_read),
        task_id=row.task_id if count == 1 else None,
    )


def _slip_group_key(row: Any) -> str:
    # The project is in the key because one sync push can span several, each with its
    # own leads and its own notice.
    return f"slip:{row.batch_id or row.pk}:{row.task.project_id}"


def _applied_slip_rows(row: Any) -> Any:
    """The applied slips one notice covers: this request's, by this actor, in this project."""
    from trueppm_api.apps.projects.models import (
        ScopeChangeKind,
        ScopeChangeStatus,
        SprintScopeChange,
    )

    return (
        SprintScopeChange.objects.filter(
            kind=ScopeChangeKind.SLIP,
            status=ScopeChangeStatus.ACCEPTED,
            decided_by_id=row.decided_by_id,
            task__project_id=row.task.project_id,
            **({"batch_id": row.batch_id} if row.batch_id else {"pk": row.pk}),
        )
        .select_related("sprint")
        .order_by("added_at", "pk")
    )


def notify_commitment_slip_applied(row: Any) -> None:
    """Tell the sprint's other leads that someone moved committed work past its end.

    ``row`` is a slip an accept-authority holder has just applied directly, so no
    request ever reached anyone else. Each other holder of that authority gets one
    notice naming the actor, the task, its new finish and the reason; the rest of the
    same request's slips rewrite that notice (the :func:`notify_scope_change_requested`
    pattern).

    Sent as ``sprint.commitment_at_risk``, whose in-app row nobody can mute: ADR-1485
    accepts that one person may apply their own slip only because the others who hold
    the authority are certain to be told.

    The rows are written in the slip's own transaction, so they commit with it or not
    at all, and email goes out through the notification-email drain. Best-effort: a
    failure is logged and never refuses the write.
    """
    from trueppm_api.apps.projects.decisions_services import decision_reader_ids
    from trueppm_api.apps.projects.services import _sprint_lead_recipient_ids

    try:
        with transaction.atomic():
            project_id = row.task.project_id
            leads = _sprint_lead_recipient_ids(project_id, row.decided_by_id)
            if leads:
                readers = decision_reader_ids(project_id, leads)
                _notify_slip_leads(row, _applied_slip_rows(row), leads, readers)
        setattr(row.task, SLIP_LEADS_NOTIFIED_ATTR, leads)
    except Exception:
        logger.warning(
            "applied-slip notice failed for row %s", getattr(row, "pk", None), exc_info=True
        )


def notify_commitment_slip_assignee(row: Any, *, start_notice_follows: bool) -> None:
    """Tell the task's assignee that someone else's applied slip moved their work.

    Call it after the task is saved: the same write can reassign the task, and the
    notice, with its reason, belongs to whoever holds the task now.

    ``start_notice_follows`` is the caller's word that it sends the ordinary reschedule
    notice itself when the start moves. Only the single-task PATCH does; a bulk edit and
    a sync push send none, so without this the assignee would hear nothing. It does not
    cover a longer duration, which no caller announces.

    Nobody is told who made the change, has left the project, or was just told as a
    lead. Best-effort, in the write's transaction, like
    :func:`notify_commitment_slip_applied`.
    """
    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.projects.decisions_services import decision_reader_ids

    try:
        task = row.task
        assignee_id = task.assignee_id
        if assignee_id is None or assignee_id == row.decided_by_id:
            return
        if start_notice_follows and task.planned_start != row.base_start:
            return
        if assignee_id in getattr(task, SLIP_LEADS_NOTIFIED_ATTR, ()):
            return
        with transaction.atomic():
            if not ProjectMembership.objects.filter(
                project_id=task.project_id,
                user_id=assignee_id,
                is_deleted=False,
                project__is_deleted=False,
            ).exists():
                return
            readers = decision_reader_ids(task.project_id, [assignee_id])
            _notify_slip_assignee(row, _applied_slip_rows(row), may_read=assignee_id in readers)
    except Exception:
        logger.warning(
            "applied-slip assignee notice failed for row %s",
            getattr(row, "pk", None),
            exc_info=True,
        )


def notify_scope_change_decided(
    rows: list[Any], *, accepted: bool, decider: Any, reason: str = "", at_close: bool = False
) -> None:
    """Tell each requester that their mid-sprint additions were accepted or rejected.

    ``rows`` are injection rows of one sprint that this call has just decided. Each
    requester gets one notice for all of theirs, so a bulk decision costs one
    membership read in total and one preference read per requester, not per row.
    Nobody is told about their own decision, and a requester who has left the
    project is told nothing: the notice names tasks they can no longer read.
    ``reason`` is included on a rejection only. It is already readable by every
    project member through the sprint's scope-change audit.

    Runs inside the decision's transaction, like
    :func:`notify_scope_change_requested`, so the notice and the decision commit
    together. Best-effort: a failure is logged and never refuses the decision.
    """
    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import create_event_notifications

    try:
        decider_id = getattr(decider, "pk", None)
        groups: dict[tuple[Any, Any], list[Any]] = {}
        for row in rows:
            if row.added_by_id is not None and row.added_by_id != decider_id:
                groups.setdefault((row.task.project_id, row.added_by_id), []).append(row)
        if not groups:
            return
        with transaction.atomic():
            members = set(
                ProjectMembership.objects.filter(
                    project_id__in={project_id for project_id, _ in groups},
                    user_id__in={user_id for _, user_id in groups},
                    is_deleted=False,
                    project__is_deleted=False,
                ).values_list("project_id", "user_id")
            )
            verb = "accepted" if accepted else "rejected"
            who = (decider.get_full_name() or decider.get_username()) if decider else ""
            by = f" by {who}" if who else ""
            why = "" if accepted or not reason.strip() else f" Reason: {reason.strip()}"
            sprint_name = rows[0].sprint.name
            for (project_id, user_id), mine in groups.items():
                if (project_id, user_id) not in members:
                    continue
                count = len(mine)
                one = count == 1
                what = _notice_names([row.item_name for row in mine])
                if accepted:
                    outcome = f"{'is' if one else 'are'} now part of the commitment."
                elif at_close:
                    outcome = f"{'was' if one else 'were'} rejected when {sprint_name} closed."
                else:
                    outcome = f"{'was' if one else 'were'} removed from {sprint_name}."
                subject = _notice_subject(
                    f"A task you added to {sprint_name} was {verb}{by}"
                    if one
                    else f"{count} tasks you added to {sprint_name} were {verb}{by}"
                )
                create_event_notifications(
                    event_type=NotificationEventType.SPRINT_SCOPE_CHANGE_DECIDED,
                    recipient_ids=[user_id],
                    subject=subject,
                    body=f"{what} {outcome}{why}",
                    project_id=project_id,
                    task_id=mine[0].task_id if one else None,
                )
    except Exception:
        logger.warning(
            "scope-decision notice failed for rows %s",
            [getattr(row, "pk", None) for row in rows],
            exc_info=True,
        )
