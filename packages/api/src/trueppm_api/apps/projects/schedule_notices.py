"""Dependency-slip and became-critical notices from the CPM write-back (#1668).

Two of the #82 schedule-notification rules, read off the transition a recalculation
has just written:

* ``task.dependency_slipped``: a predecessor's finish moved later, so did its
  successor's, and the link between them is one the engine reports as driving after
  the run. The successor's assignees are told which of their tasks moved and what it
  waited on. A slip that float absorbed is not told (nothing changed for them), and
  neither is a successor that moved for some other reason while the slipped link
  still had slack.
* ``task.became_critical``: a task that was not on the critical path now is. Its
  assignees are told it has no slack left.

Both compare the values the run loaded with the values it wrote, and the driving
links are the engine's own ``driving_edges``, so neither computes a date, a float or
a binding: the engine did. Neither fires on a task with no prior schedule (a
project's first run, or a task scheduled for the first time), because there is no
"before" to have slipped from or to have been off the critical path in. Neither
fires on a run whose request was a calendar or project start-date change or a
sample re-anchor (``scheduling.models.MOVEMENT_SILENT_REASONS``): the caller passes
those projects in ``skip_project_ids``.

Assignees are the user-linked ``TaskResource`` rows, as for every other per-task
notice (see :func:`trueppm_api.apps.projects.amend._assignee_pairs`). Each recipient
gets one notice per event per project per run, naming every task, however many moved.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable, Mapping
from typing import Any

from celery.exceptions import SoftTimeLimitExceeded
from django.db import transaction

logger = logging.getLogger(__name__)

#: Task names a notice body lists before it says "and N more".
_NAME_LIMIT = 5

#: ``Notification.subject`` is varchar(255) while ``Task.name`` allows 512.
_SUBJECT_LIMIT = 255

#: How a notice refers to a predecessor in a project its recipient may not see.
_OTHER_PROJECT = "a task in another project"


def _names(names: list[str]) -> str:
    shown = ", ".join(
        n if n == _OTHER_PROJECT else f"“{n or 'Untitled'}”" for n in names[:_NAME_LIMIT]
    )
    extra = len(names) - _NAME_LIMIT
    return f"{shown} and {extra} more" if extra > 0 else shown


def _task_subject(name: str, suffix: str) -> str:
    """``“name” suffix``, with the name cut so the subject fits its column.

    The batch insert skips field validation, so an over-long subject raises a
    DataError that costs every notice of the run, not only this one.
    """
    name = name or "Untitled"
    room = min(200, _SUBJECT_LIMIT - len(f"“…” {suffix}"))
    if len(name) > room:
        name = name[:room].rstrip() + "…"
    return f"“{name}” {suffix}"


def _is_done(task: Any) -> bool:
    from trueppm_api.apps.projects.models import TaskStatus

    return (
        task.status == TaskStatus.COMPLETE
        or (task.percent_complete or 0) >= 100
        or task.actual_finish is not None
    )


def _later(old: Any, new: Any) -> bool:
    return old is not None and new is not None and new > old


def _transitions(
    tasks: Iterable[Any],
    old_dates: Mapping[str, tuple[Any, Any, Any, Any]],
    old_critical: Mapping[str, bool],
    skip_project_ids: set[str],
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """``(slipped, moved_later, became_critical)``, each ``{task_id: task}``.

    ``slipped`` is every task whose finish moved later (a candidate predecessor);
    ``moved_later`` is its open subset (a candidate successor). Both key on the
    finish alone: ``early_start`` is the start of the REMAINING work (ADR-0752), so an
    in-progress task's start moves with the data date while its finish does not, and
    that is not a slip. A task with no prior finish has no "before" and is in none
    of them.
    """
    slipped: dict[str, Any] = {}
    moved_later: dict[str, Any] = {}
    critical: dict[str, Any] = {}
    for t in tasks:
        if str(t.project_id) in skip_project_ids:
            continue
        key = str(t.id)
        old = old_dates.get(key)
        if old is None or old[1] is None:
            continue
        finished_later = _later(old[1], t.early_finish)
        if finished_later:
            slipped[key] = t
        if _is_done(t):
            continue
        if finished_later:
            moved_later[key] = t
        if t.is_critical and not old_critical.get(key, True):
            critical[key] = t
    return slipped, moved_later, critical


def _slip_rows(
    slipped: dict[str, Any],
    moved_later: dict[str, Any],
    already_told: set[tuple[Any, str]],
    driving_edges: Iterable[Any],
) -> dict[Any, list[tuple[Any, str, str, Any]]]:
    """Per project, one ``(user, subject, body, task)`` row per successor assignee.

    The links are the engine's driving edges for this run, on leaf task ids (a
    summary-level link arrives expanded). The engine built them from the live graph
    it scheduled, so a deleted or still-pending cross-project link is not among them.
    """
    from trueppm_api.apps.projects.amend import _assignee_pairs
    from trueppm_api.apps.projects.models import Project, SlipPropagation

    if not slipped or not moved_later:
        return {}
    links = list(
        dict.fromkeys(
            (str(e.predecessor_id), str(e.successor_id))
            for e in driving_edges
            if str(e.predecessor_id) in slipped and str(e.successor_id) in moved_later
        )
    )
    # A program whose slip propagation is "none" opted out of cross-project slip
    # notifications (the successor's program decides). Links inside one project
    # are not what that policy governs.
    crossing = {
        moved_later[str(s)].project_id
        for p, s in links
        if slipped[str(p)].project_id != moved_later[str(s)].project_id
    }
    silenced: set[Any] = set()
    if crossing:
        silenced = set(
            Project.objects.filter(
                pk__in=crossing, program__risk_slip_propagation=SlipPropagation.NONE
            ).values_list("pk", flat=True)
        )
    waited_on: dict[str, list[str]] = {}
    for pred_id, succ_id in links:
        pred = slipped[str(pred_id)]
        succ_project_id = moved_later[str(succ_id)].project_id
        if pred.project_id != succ_project_id and succ_project_id in silenced:
            continue
        names = waited_on.setdefault(str(succ_id), [])
        # A cross-project predecessor (program pass) is not named: the notice is
        # filed on the successor's project, and its recipient may not be a member of
        # the predecessor's.
        name = pred.name if pred.project_id == succ_project_id else _OTHER_PROJECT
        if name not in names:
            names.append(name)
    if not waited_on:
        return {}

    by_user: dict[tuple[Any, Any], list[str]] = {}
    for uid, tid in _assignee_pairs(list(waited_on)):
        if (uid, tid) in already_told:
            continue
        task = moved_later[tid]
        tids = by_user.setdefault((task.project_id, uid), [])
        if tid not in tids:
            tids.append(tid)

    rows: dict[Any, list[tuple[Any, str, str, Any]]] = {}
    for (project_id, uid), tids in by_user.items():
        if len(tids) == 1:
            task = moved_later[tids[0]]
            subject = _task_subject(task.name, "moved later because work it depends on slipped")
            body = (
                f"{_names([task.name])} now finishes on {task.early_finish.isoformat()}, "
                f"after {_names(waited_on[tids[0]])} slipped."
            )
            anchor: Any = task.pk
        else:
            preds: list[str] = []
            for tid in tids:
                preds.extend(n for n in waited_on[tid] if n not in preds)
            subject = f"{len(tids)} of your tasks moved later because work they depend on slipped"
            body = (
                f"{_names([moved_later[t].name for t in tids])} moved later after "
                f"{_names(preds)} slipped."
            )
            anchor = None
        rows.setdefault(project_id, []).append((uid, subject, body, anchor))
    return rows


def _critical_rows(critical: dict[str, Any]) -> dict[Any, list[tuple[Any, str, str, Any]]]:
    """Per project, one ``(user, subject, body, task)`` row per assignee."""
    from trueppm_api.apps.projects.amend import _assignee_pairs

    if not critical:
        return {}
    by_user: dict[tuple[Any, Any], list[str]] = {}
    for uid, tid in _assignee_pairs(list(critical)):
        tids = by_user.setdefault((critical[tid].project_id, uid), [])
        if tid not in tids:
            tids.append(tid)
    rows: dict[Any, list[tuple[Any, str, str, Any]]] = {}
    for (project_id, uid), tids in by_user.items():
        names = [critical[t].name for t in tids]
        if len(tids) == 1:
            subject = _task_subject(names[0], "is now on the critical path")
            body = (
                f"{_names(names)} has no slack left: any delay to it now moves the "
                "project finish or misses a deadline."
            )
            anchor: Any = critical[tids[0]].pk
        else:
            subject = f"{len(tids)} of your tasks are now on the critical path"
            body = (
                f"{_names(names)} have no slack left: any delay to them now moves the "
                "project finish or misses a deadline."
            )
            anchor = None
        rows.setdefault(project_id, []).append((uid, subject, body, anchor))
    return rows


def notify_schedule_transitions(
    tasks: Iterable[Any],
    old_dates: Mapping[str, tuple[Any, Any, Any, Any]],
    old_critical: Mapping[str, bool],
    *,
    skip_project_ids: Iterable[Any] = (),
    already_told: set[tuple[Any, str]] | None = None,
    driving_edges: Iterable[Any] = (),
) -> int:
    """Write the dependency-slip and became-critical notices for one CPM write-back.

    ``tasks`` are the rows the engine returned, already carrying the new values;
    ``old_dates`` and ``old_critical`` are what the run loaded before overwriting
    them. ``skip_project_ids`` are member projects whose movement this run must not
    report: the one-shot status-date floor arming run (ADR-0752 §7), an engine
    correction no person caused. ``already_told`` holds the ``(user_id, task_id)``
    pairs this run's plan-amended notices covered; no slip notice repeats them.
    ``driving_edges`` is the engine result's ``driving_edges`` (objects with
    ``predecessor_id`` and ``successor_id``); a slip is told only along one of them,
    so with none, no ``task.dependency_slipped`` notice is written.

    Runs inside the recalculation's write transaction, so a notice commits with the
    dates it describes and a rolled-back run tells nobody; the email, when a
    recipient opted in, goes through the existing ``email_pending`` drain. It runs in
    a savepoint and swallows its own faults: a notice is never worth losing a
    schedule over. Returns the number of rows written.
    """
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import create_event_notifications_batch
    from trueppm_api.apps.projects.commitment_risk import notices_suppressed

    if notices_suppressed():
        return 0
    written = 0
    try:
        with transaction.atomic():
            slipped, moved_later, critical = _transitions(
                tasks, old_dates, old_critical, {str(p) for p in skip_project_ids}
            )
            for event_type, by_project in (
                (
                    NotificationEventType.DEPENDENCY_SLIPPED,
                    _slip_rows(slipped, moved_later, already_told or set(), driving_edges),
                ),
                (NotificationEventType.TASK_BECAME_CRITICAL, _critical_rows(critical)),
            ):
                for project_id, rows in by_project.items():
                    written += create_event_notifications_batch(
                        event_type=event_type, project_id=str(project_id), rows=rows
                    )
    except SoftTimeLimitExceeded:
        raise
    except Exception:
        logger.warning("schedule transition notices failed", exc_info=True)
        return 0
    return written
