"""Service layer for scheduling outbox operations.

This module is the canonical home for ``enqueue_recalculate`` — the function
that writes a ``ScheduleRequest`` outbox row and attempts an immediate
best-effort Celery dispatch.  It lives in the ``scheduling`` app because it
directly manages ``ScheduleRequest``, which is owned by that app.

It also owns ``compute_velocity_suggestions`` — the sprint-close hook that
generates ``VelocitySuggestion`` rows from rolling team velocity (ADR-0065).

Call sites:
  - ``projects.views`` — task/dependency mutations (direct call, inside the
    ``ATOMIC_REQUESTS`` transaction; the row commits with the write)
  - ``scheduling.views`` — manual trigger endpoint (direct call, inside
    ``ATOMIC_REQUESTS`` transaction)
  - ``msproject.tasks`` — post-import recalculation (direct call, Celery task
    has already committed its writes)
  - ``projects.tasks.close_sprint`` — calls ``compute_velocity_suggestions``
    inside the same atomic block as the SPRINT_CLOSED ScheduleRequest.
"""

from __future__ import annotations

import contextlib
import contextvars
import functools
import logging
import statistics
import uuid
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from datetime import date, timedelta, tzinfo
from decimal import Decimal
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast

from celery.exceptions import SoftTimeLimitExceeded
from django.db import IntegrityError, transaction
from django.db.models import F, Q
from django.utils import timezone

from trueppm_api.apps.projects.wbs_paths import WbsSortKey
from trueppm_api.apps.scheduling.models import MOVEMENT_SILENT_REASONS, ScheduleRequestReason

if TYPE_CHECKING:
    from collections.abc import Iterable

    from trueppm_api.apps.projects.models import Calendar, Sprint
    from trueppm_api.apps.scheduling.models import MonteCarloRun, ScheduleRequest

logger = logging.getLogger(__name__)

# Minimum number of prior closed sprints required before any velocity
# suggestion is generated. Three sprints is the smallest sample that yields a
# stable rolling average; below that the suggestion is noise and would erode
# PM trust in the surface.
MIN_CLOSED_SPRINTS_FOR_SUGGESTION = 3

#: The order every engine input reads tasks in: ``Task.Meta.ordering`` with ``id`` to
#: break ties (two rows with no ``wbs_path`` and one name), so an unchanged plan
#: builds the same engine document and ``input_hash`` (#5329). The Monte Carlo seed
#: does not depend on it: ``_mc_input_seed`` sorts the task list itself.
ENGINE_TASK_ORDER = (WbsSortKey("wbs_path"), "name", "id")

#: A DISPATCHED outbox row older than this is treated as dead, not in flight:
#: ``recalculate_schedule``'s soft limit is 480 s, so ten minutes means any
#: invocation has completed or timed out. Shared by the drain's orphan recovery and
#: the enqueue-time coalescing check.
RECALC_ORPHAN_AFTER = timedelta(minutes=10)

# Rolling window for team_velocity_per_day. ADR-0065 picks six sprints as the
# balance between responsiveness to a real velocity shift and smoothing of
# one-off scope churn.
VELOCITY_ROLLING_WINDOW = 6


#: Instance attribute ``project_today`` caches ``(project.timezone, zone)`` under.
_PROJECT_ZONE_CACHE_ATTR = "_project_today_zone"


def project_today(project: Any, *, workspace: Any = None) -> date:
    """Today's date on the project's wall clock — THE "today" of every project-scoped date rule.

    The project clock rule (#5213): any rule that compares a project's dates against
    "today", or stamps "today" onto one, reads this — never ``timezone.localdate()``,
    which is the server's zone (UTC in the shipped chart). That covers the default
    data date, the actual-date future bound (``actual_date_rules._bound_upper``), the
    ``actual_start`` / ``actual_finish`` stamps a status change or the date-gated start
    rule writes (``TaskEditSerializer``), and the ``server_date`` the project payload
    emits so a client can predict those rules. Mixing the two clocks is the bug: a New
    York project in the evening had the data date on today and ``actual_start``
    stamped tomorrow, which the future bound then had to tolerate.

    A data date is a calendar date, and "today" depends on where the project runs: with
    the server on UTC, a project in the Americas would be floored at tomorrow for its
    whole local evening, and one at UTC+13 at yesterday for part of its morning (#5189).

    ``project=None`` is the clock for a value that belongs to no single project (a
    cross-project week window, a roster default): the workspace's zone, then the
    server's.

    The zone comes from the same chain the quiet-hours window uses
    (``notifications.services.resolve_quiet_hours_timezone``): ``Project.timezone``,
    then ``Workspace.timezone``, then ``settings.TIME_ZONE``, then UTC; an unparseable
    value at any tier walks to the next one, and nothing here raises.

    The resolved zone is cached on the ``project`` instance, keyed on its own
    ``timezone`` string. A project with no zone of its own reads the workspace row, and
    a per-task caller (``actual_date_rules._bound_upper`` under the MS Project import
    and seed replay) would otherwise pay that query once per task. The date itself is
    not cached, so a long-lived instance still crosses midnight correctly; a workspace
    zone changed while one instance is in use is picked up by the next instance.
    ``workspace`` is an already-loaded workspace (anything with a ``timezone``) for a
    caller resolving many projects at once, so a list costs one workspace read, not one
    per row.
    """
    return timezone.localdate(timezone=project_zone(project, workspace=workspace))


def project_zone(project: Any, *, workspace: Any = None) -> tzinfo:
    """The wall clock :func:`project_today` reads, for bucketing timestamps into project days."""
    from trueppm_api.apps.notifications.services import resolve_quiet_hours_timezone

    key = (getattr(project, "timezone", "") or "") if project is not None else ""
    zone: tzinfo
    cached = getattr(project, _PROJECT_ZONE_CACHE_ATTR, None)
    if cached is not None and cached[0] == key:
        zone = cached[1]
    else:
        resolved, _source = resolve_quiet_hours_timezone(project, workspace=workspace)
        zone = resolved
        if project is not None:
            # An object that refuses attributes (slots, a frozen stub) just resolves
            # every time.
            with contextlib.suppress(AttributeError):
                setattr(project, _PROJECT_ZONE_CACHE_ATTR, (key, zone))
    return zone


def workspace_clock() -> Any:
    """The workspace zone, read once, to pass as ``workspace=`` across a fan-out.

    Never ``None``, so a caller that holds it makes no further workspace read.
    """
    from trueppm_api.apps.notifications.services import _workspace_timezone_name

    return SimpleNamespace(timezone=_workspace_timezone_name())


def project_zones(project_ids: Any) -> dict[Any, tzinfo]:
    """``project_id -> project_zone`` for many projects, in two queries.

    A read that needs several per-project dates resolves this once and passes it down,
    rather than calling :func:`project_todays` in each helper.
    ``project_ids`` may be a list or a subquery.
    """
    from trueppm_api.apps.projects.models import Project

    rows = list(Project.objects.filter(pk__in=project_ids).values_list("pk", "timezone"))
    if not rows:
        return {}
    clock = workspace_clock()
    return {pk: project_zone(SimpleNamespace(timezone=name), workspace=clock) for pk, name in rows}


def project_todays(project_ids: Any) -> dict[Any, date]:
    """``project_id -> project_today`` for many projects, in two queries.

    For program and cross-project reads, where there is no single "today": each row is
    judged on its own project's clock. ``project_ids`` may be a list or a subquery.
    """
    return {
        pk: timezone.localdate(timezone=zone) for pk, zone in project_zones(project_ids).items()
    }


def ids_by_today(todays: dict[Any, date]) -> dict[date, list[Any]]:
    """Group a :func:`project_todays` map by date (at most three distinct dates exist)."""
    grouped: dict[date, list[Any]] = {}
    for pk, day in todays.items():
        grouped.setdefault(day, []).append(pk)
    return grouped


def today_q(todays: dict[Any, date], lookup: str) -> Q:
    """``Q`` comparing ``lookup`` against each row's own project's today.

    ``today_q(todays, "early_finish__lt")`` is "late on its project's clock" as one
    predicate, so a cross-project query stays one query.
    """
    q = Q(pk__in=[])
    for day, ids in ids_by_today(todays).items():
        q |= Q(project_id__in=ids, **{lookup: day})
    return q


def overdue_q(todays: dict[Any, date]) -> Q:
    """THE definition of an overdue task: finish before its project's today, and not done.

    A row outside the schedulable set has no ``early_finish`` (ADR-1152), so a backlog
    card or an epic is never overdue. Aggregates add their own leaf-only population on
    top, because a phase's finish is a rollup of the child it would double-count.
    """
    from trueppm_api.apps.projects.models import TaskStatus

    return today_q(todays, "early_finish__lt") & ~Q(status=TaskStatus.COMPLETE)


def resolve_cpm_status_date(project: Any) -> date:
    """Resolve a project's CPM data date, flooring a null value at today.

    "Today" is :func:`project_today` — the project's own wall-clock date, not the
    server's. The deterministic CPM pass, the Monte Carlo run and the read-time
    ``current`` block all resolve through here (ADR-0752 §4, correcting ADR-0132 §1),
    so the persisted recalculation (``scheduling/tasks.py::_run_schedule``) and every
    read-time caller (the Monte Carlo what-if ``current`` block, the
    schedule-derivation builder) cannot drift on which data date they used.
    """
    return project.status_date or project_today(project)


def recalc_lock_order(project_ids: Iterable[object]) -> list[str]:
    """Return the distinct project ids in the order a multi-project enqueue must use.

    ``enqueue_recalculate`` writes in the caller's transaction and holds a row lock
    on each project's pending ``ScheduleRequest`` until that transaction commits.
    Two transactions that each enqueue the same two projects in opposite orders
    (an edge A to B created while B to A is deleted) can therefore deadlock. Sorting
    orders only the ids passed to one call: a transaction that enqueues in several
    calls (its own project here, the far side of a cascaded edge there) still takes
    the locks in call order. Such a transaction wraps its writes in
    :func:`collect_recalculates`, which holds every enqueue until the block ends and
    then takes the locks once, in this order. The scheduler's write-back, which
    enqueues while holding task row locks, is the accepted residual: a deadlock
    there can abort either side: Postgres picks the victim. The Celery task retries
    when the worker is chosen; a web request chosen as the victim fails and the
    client retries.
    """
    return sorted({str(pid) for pid in project_ids})


_COLLECTING: contextvars.ContextVar[dict[str, ScheduleRequestReason] | None] = (
    contextvars.ContextVar("recalc_collector", default=None)
)


@contextlib.contextmanager
def collect_recalculates() -> Iterator[None]:
    """Hold every ``enqueue_recalculate`` in the block; enqueue once, sorted, on exit.

    For a write whose recomputes are enqueued from more than one place (a task
    delete enqueues the far side of each cascaded cross-project edge inside the
    cascade helper and its own project afterwards): the outbox rows are written only
    when the block ends, in ``recalc_lock_order``, so two such writes on the same
    pair of projects cannot take the pending-row locks in opposite orders. The block
    therefore ends after the last write that locks task rows. Nothing is enqueued
    when the block raises, which is also when the transaction rolls back. A nested
    block defers to the outermost one. The first reason recorded for a project wins,
    as it does on an adopted row, except that a movement-silent reason replaces an
    ordinary one (see :func:`ensure_pending_schedule_request`).
    """
    if _COLLECTING.get() is not None:
        yield
        return
    held: dict[str, ScheduleRequestReason] = {}
    token = _COLLECTING.set(held)
    try:
        yield
    finally:
        _COLLECTING.reset(token)
    for pid in recalc_lock_order(held):
        enqueue_recalculate(pid, reason=held[pid])


def held_recalculates() -> frozenset[str]:
    """Project ids the active :func:`collect_recalculates` block holds, else empty."""
    return frozenset(_COLLECTING.get() or ())


def enqueue_recalculate(
    project_id: str,
    reason: ScheduleRequestReason = ScheduleRequestReason.TASK_CHANGE,
) -> None:
    """Insert a ScheduleRequest outbox row now and dispatch it once the caller commits.

    Inside a :func:`collect_recalculates` block the insert is held until the block
    ends, so the block can order it against the other projects it enqueues.

    Call it directly inside the transaction whose write needs the recompute, never
    from a ``transaction.on_commit()`` callback. The row is written in the caller's
    transaction, so it commits or rolls back with the write it describes: a process
    death between that commit and the dispatch leaves a committed PENDING row for
    ``drain_schedule_queue``, rather than no record at all. Only the Celery send is
    deferred to ``on_commit``, because a worker started before the commit would
    find the row invisible, or recompute from data without the write. Outside any transaction
    (a Celery task body after its writes) ``on_commit`` runs the send at once.

    The ``reason`` is recorded on the outbox row for forensics and does not change
    dispatch behavior. When the same project already has a PENDING row, the
    existing row's reason is preserved (whatever triggered the queue first wins)
    so debugging "why did this recalc fire?" still points at the initial cause
    rather than the last edit to pile on. The exception is a reason in
    ``MOVEMENT_SILENT_REASONS``, which the run reads to withhold its dependency-slip
    and became-critical notices (#1668): see :func:`ensure_pending_schedule_request`.

    If a pending row already exists for the project we adopt it — coalescing
    every edit that happened while it was waiting into a single CPM run — and
    still attempt the immediate dispatch.  Without this, a stranded pending
    row (e.g. from an earlier broker outage) would silently swallow every
    subsequent edit until ``drain_schedule_queue`` ran, which is the failure
    mode that produced #314.

    The one exception (#4095): when the project already has a pending row *and* a
    live dispatched one (a run is in flight), no further message is sent. The
    message that created the pending row, or the drain, runs it after the current
    pass, so K edits during a run cost one follow-up pass rather than up to K.

    If the broker is unavailable the row is left PENDING and
    ``drain_schedule_queue`` picks it up within 30 seconds.
    """
    held = _COLLECTING.get()
    if held is not None:
        if _silent_reason_wins(held.get(str(project_id)), reason):
            held[str(project_id)] = reason
        else:
            held.setdefault(str(project_id), reason)
        return
    req, adopted = ensure_pending_schedule_request(project_id, reason)
    transaction.on_commit(
        functools.partial(dispatch_schedule_request, project_id, req, adopted=adopted)
    )


def _silent_reason_wins(current: str | None, incoming: str) -> bool:
    """Whether ``incoming`` should replace ``current`` on a coalesced request (#1668)."""
    return (
        current is not None
        and incoming in MOVEMENT_SILENT_REASONS
        and current not in MOVEMENT_SILENT_REASONS
    )


class PendingScheduleRequestLost(RuntimeError):
    """No PENDING outbox row could be secured for an edit after repeated claims."""


_ENSURE_PENDING_ATTEMPTS = 3


def ensure_pending_schedule_request(
    project_id: str,
    reason: ScheduleRequestReason = ScheduleRequestReason.TASK_CHANGE,
) -> tuple[ScheduleRequest, bool]:
    """Insert, or adopt, the project's PENDING outbox row without dispatching.

    The insert runs in a savepoint so the one-pending-per-project unique index
    cannot poison a caller's enclosing transaction. Returns ``(row, adopted)``. A
    caller inside its own transaction calls this there (the row is the durable
    outbox, recovered by ``drain_schedule_queue`` if the dispatch never happens) and
    defers :func:`dispatch_schedule_request` to ``transaction.on_commit``.

    Raises :class:`PendingScheduleRequestLost` when no row can be secured within a
    few attempts, so the request fails rather than committing an edit no outbox row
    describes.

    Adopting a row with a movement-silent ``reason`` (a calendar or project start
    change, a sample re-anchor) stamps that reason over an ordinary one. The one run
    serves both writes and cannot tell which of them moved a task, so it reports no
    movement at all: a coalesced task edit loses its slip notice rather than every
    assignee in the project getting one for a start-date shift.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    for _attempt in range(_ENSURE_PENDING_ATTEMPTS):
        try:
            with transaction.atomic():
                return ScheduleRequest.objects.create(project_id=project_id, reason=reason), False
        except IntegrityError:
            # A pending row already exists. Adopt it instead of returning — the
            # existing row may be stranded (the request that created it failed to
            # dispatch, e.g. broker outage) and every subsequent edit will pile up
            # on it. Re-dispatching it now coalesces all those edits into a single
            # CPM run with the latest data.
            # Row lock, held to the end of the caller's transaction (no lock_timeout
            # is set; the cost of that is #5240): a worker claiming this row
            # (``claim_schedule_request``) waits for it, so a caller still inside its
            # own transaction cannot have its request consumed by a run that read the
            # data before that commit.
            with transaction.atomic():
                existing = (
                    ScheduleRequest.objects.select_for_update()
                    .filter(project_id=project_id, status=ScheduleRequestStatus.PENDING)
                    .first()
                )
                if existing is not None and _silent_reason_wins(existing.reason, reason):
                    existing.reason = reason
                    existing.save(update_fields=["reason"])
            if existing is not None:
                return existing, True
            # A worker claimed the row between the conflicting insert and the lookup.
            # That run reads committed data, and this caller's write is still
            # uncommitted, so the run cannot carry it: returning here would leave the
            # edit with no outbox row and the schedule stale until the next edit.
            # Insert again; the claim has freed the one-pending-per-project slot.
    raise PendingScheduleRequestLost(
        f"project {project_id}: no PENDING ScheduleRequest after "
        f"{_ENSURE_PENDING_ATTEMPTS} attempts"
    )


def dispatch_schedule_request(
    project_id: str, req: ScheduleRequest, *, adopted: bool = False
) -> None:
    """Best-effort Celery dispatch of an already-inserted PENDING outbox row.

    ``adopted`` rows skip the send when a run is already in flight (#4095). A
    broker failure leaves the row PENDING for ``drain_schedule_queue``.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    if (
        adopted
        and ScheduleRequest.objects.filter(
            project_id=project_id,
            status=ScheduleRequestStatus.DISPATCHED,
            dispatched_at__gte=timezone.now() - RECALC_ORPHAN_AFTER,
        ).exists()
    ):
        # layering-ok: the OTel metric sink, a no-op unless telemetry is enabled
        from trueppm_api.apps.observability.otel.metrics import record_recalc_coalesced

        record_recalc_coalesced("dispatch_skipped")
        return

    # Best-effort immediate dispatch — reduces recalculation latency when the
    # broker is healthy.  Failure here is not fatal; the row stays PENDING.
    from trueppm_api.apps.scheduling.tasks import recalculate_schedule

    try:
        result = recalculate_schedule.delay(project_id)
    except Exception:
        # Use logger.exception so the broker error and stack trace are visible.
        # A previous regression (#314) silently swallowed `OperationalError:
        # Connection refused` here for weeks because logger.warning hid the
        # cause — the cascade quietly stopped firing for every dependency edit.
        logger.exception(
            "enqueue_recalculate: could not immediately dispatch for project %s "
            "— drain task will pick it up within 30 s",
            project_id,
        )
        return

    # Guard the PENDING→DISPATCHED transition with a savepoint: another row for
    # this project may already be DISPATCHED (stranded by a missing worker — the
    # CI integration env, or a Celery outage in prod) and the partial unique
    # index `schedule_request_one_dispatched_per_project` will reject the
    # update. Treat that as the same situation as a broker outage: leave the
    # row PENDING and let `drain_schedule_queue` coalesce on the next tick.
    try:
        with transaction.atomic():
            ScheduleRequest.objects.filter(id=req.id, status=ScheduleRequestStatus.PENDING).update(
                status=ScheduleRequestStatus.DISPATCHED,
                celery_task_id=result.id,
                dispatched_at=timezone.now(),
            )
    except IntegrityError:
        logger.warning(
            "enqueue_recalculate: project %s already has a DISPATCHED outbox row "
            "— leaving new request PENDING for drain_schedule_queue to coalesce",
            project_id,
        )


def claim_schedule_request(project_id: str, task_id: str = "") -> list[uuid.UUID]:
    """Take ownership of the project's outbox work before the recalc reads any data.

    Without this a run only retired DISPATCHED rows, so a PENDING row left by an
    edit during an earlier run stayed PENDING after the pass that had already read
    that edit, and the drain ran it all over again (#4095).

    The PENDING row is promoted to DISPATCHED and any older DISPATCHED row is
    retired as DONE, since this pass supersedes it. With no PENDING row, the
    DISPATCHED row already there is the one this run serves. Claiming happens
    *before* the data is read, so an edit committed afterwards creates a fresh row
    that this run never retires. The claimed row stays DISPATCHED until the
    write-back commits, so a crashed run is still recovered by the drain's orphan
    sweep.

    The run must retire only the ids returned here. A row that appears after the
    claim carries an edit this run may not have read.

    ``dispatched_at`` is refreshed so the orphan sweep cannot recycle a row whose
    run has only just started: the sweep flips the same row back to PENDING, where
    a new edit can adopt it, and this run would then retire that edit by id.

    Args:
        project_id: UUID string of the project about to be recalculated.
        task_id: Celery id of the claiming message, stored on the claimed row so a
            redelivery can recognize a request that was already served.

    Returns:
        Ids of the outbox rows this run serves; empty when none is outstanding.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    dispatched = ScheduleRequest.objects.filter(
        project_id=project_id, status=ScheduleRequestStatus.DISPATCHED
    )
    claim: dict[str, Any] = {"dispatched_at": timezone.now()}
    if task_id:
        claim["celery_task_id"] = task_id
    with transaction.atomic():
        pending = (
            ScheduleRequest.objects.select_for_update()
            .filter(project_id=project_id, status=ScheduleRequestStatus.PENDING)
            .first()
        )
        if pending is None:
            seen = list(dispatched.select_for_update().values_list("id", flat=True))
            ScheduleRequest.objects.filter(id__in=seen).update(**claim)
            return seen
        dispatched.update(status=ScheduleRequestStatus.DONE)
        ScheduleRequest.objects.filter(id=pending.id).update(
            status=ScheduleRequestStatus.DISPATCHED, **claim
        )
    return [pending.id]


def retire_schedule_requests(request_ids: Iterable[uuid.UUID]) -> None:
    """Mark the rows a run claimed as DONE.

    Scoped to ids, never to the project: a DISPATCHED row the run did not claim
    belongs to a later edit. Filtering on DISPATCHED leaves a row the orphan sweep
    has since reset to PENDING to be run again.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    ScheduleRequest.objects.filter(
        id__in=list(request_ids), status=ScheduleRequestStatus.DISPATCHED
    ).update(status=ScheduleRequestStatus.DONE)


def release_schedule_requests(request_ids: Iterable[uuid.UUID]) -> None:
    """Hand unserved DISPATCHED rows back to the drain.

    Each row is retired and replaced by a fresh PENDING row rather than flipped
    back in place: if a run still holds the old id, its retire cannot consume the
    replacement, or an edit that adopted it. A PENDING row already waiting stands
    in for the replacement.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    for request_id in request_ids:
        with transaction.atomic():
            row = (
                ScheduleRequest.objects.select_for_update()
                .filter(id=request_id, status=ScheduleRequestStatus.DISPATCHED)
                .first()
            )
            if row is None:
                continue
            ScheduleRequest.objects.filter(id=row.id).update(
                status=ScheduleRequestStatus.DONE, celery_task_id=""
            )
            try:
                with transaction.atomic():
                    ScheduleRequest.objects.create(project_id=row.project_id, reason=row.reason)
            except IntegrityError:
                pass  # a PENDING row already covers this project


def release_dropped_schedule_request(project_id: str, task_id: str) -> None:
    """Release the row a message was carrying when it is dropped without running.

    Only the row still stamped with that message's id: once a run claims a row it
    carries the run's id instead, and is that run's to settle.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    if not task_id:
        return
    release_schedule_requests(
        ScheduleRequest.objects.filter(
            project_id=project_id,
            status=ScheduleRequestStatus.DISPATCHED,
            celery_task_id=task_id,
        ).values_list("id", flat=True)
    )


def failed_task_is_actionable(failed_task_id: str) -> bool:
    """True unless the operator dropped the dead letter (``DISMISSED``).

    The requeue workflow checks this immediately before it re-dispatches: the
    row is no longer stamped at request time (#2994), so an operator can drop it
    while this workflow waits in the outbox, and that drop must be honored.

    ``RETRIED`` is deliberately still actionable. During a rolling update an
    API pod running the pre-#2994 code stamps ``RETRIED`` when the requeue is
    POSTed, before its workflow has run; a worker on the new code that refused
    ``RETRIED`` would drop that requeue silently. A second workflow for an
    already-retried row cannot arise from the current code: the view refuses a
    requeue of a ``RETRIED`` row, and the workflow key is bound to the observed
    ``failure_count``, so one failure maps to one workflow.
    """
    from trueppm_api.apps.scheduling.models import FailedTask, FailedTaskStatus

    return (
        FailedTask.objects.filter(pk=failed_task_id)
        .exclude(status=FailedTaskStatus.DISMISSED)
        .exists()
    )


def mark_failed_task_retried(failed_task_id: str, resolved_by_id: int | None) -> int:
    """Stamp a dead letter ``RETRIED`` once its requeue has actually run (#2994).

    Called by the requeue workflow's activity *after* the re-dispatch succeeded,
    never by the view: stamping at request time made the admin screen assert a
    recovery the code had not delivered, and a requeue workflow that then failed
    left a row that read as resolved. A ``DISMISSED`` row is not touched, so a
    row the operator dropped in the meantime is not resurrected; a row already
    ``RETRIED`` (stamped by a pre-#2994 pod at POST time) is re-stamped with the
    real completion time. Returns the number of rows updated.

    ``resolved_by_id`` was captured when the requeue was POSTed and the user may
    have been deleted since. The FK is checked at COMMIT, after the caller's
    error handling has run, so a dangling id would fail the whole step and
    re-dispatch the task again. The user row is therefore locked here: if it is
    gone the stamp records no operator, and if it exists the lock keeps it from
    being deleted before this transaction commits. ``FOR NO KEY UPDATE`` is
    enough to block that delete and does not block other transactions' FK
    checks (``FOR KEY SHARE``) against the same user row.
    """
    from django.contrib.auth import get_user_model

    from trueppm_api.apps.scheduling.models import FailedTask, FailedTaskStatus

    if resolved_by_id is not None:
        resolved_by_id = (
            get_user_model()
            .objects.select_for_update(no_key=True)
            .filter(pk=resolved_by_id)
            .values_list("pk", flat=True)
            .first()
        )
    return (
        FailedTask.objects.filter(pk=failed_task_id)
        .exclude(status=FailedTaskStatus.DISMISSED)
        .update(
            status=FailedTaskStatus.RETRIED,
            resolved_by_id=resolved_by_id,
            resolved_at=timezone.now(),
        )
    )


def redispatch_dead_lettered_task(
    task_name: str,
    args: list[Any] | tuple[Any, ...],
    kwargs: dict[str, Any],
    countdown: int = 0,
) -> str:
    """Re-enqueue a dead-lettered Celery task, optionally after a backoff.

    The engine boundary for the requeue workflow (ADR-0210): the
    ``scheduling.requeue_failed_task`` consumer activity calls this rather than
    importing ``celery`` itself (ADR-0080 §E consumer import discipline). By the
    time execution reaches here the requeue has already round-tripped through the
    durable workflow outbox, so this is the final best-effort hop that puts the
    original task back on the broker.

    ``countdown`` is the operator-chosen backoff in seconds, applied as a Celery
    ``countdown`` (best-effort, broker-side — ADR-0210 §2). ``0`` means dispatch
    immediately. Returns the Celery ``AsyncResult`` id of the re-dispatched task so
    the workflow can record it in history.
    """
    from celery import current_app

    async_result = current_app.send_task(
        task_name,
        args=list(args) if args else [],
        kwargs=dict(kwargs) if kwargs else {},
        countdown=countdown or None,
    )
    logger.info(
        "redispatch_dead_lettered_task: re-enqueued %s (countdown=%ss) as %s",
        task_name,
        countdown,
        async_result.id,
    )
    return str(async_result.id)


# ---------------------------------------------------------------------------
# Monte Carlo run history — ADR-0175 (#961)
# ---------------------------------------------------------------------------


def record_monte_carlo_run(
    project_id: str | uuid.UUID,
    *,
    p50: date | None,
    p80: date | None,
    p95: date | None,
    n_simulations: int,
    cpm_finish: date | None = None,
    task_count: int | None = None,
    user: Any = None,
    distribution: dict[str, Any] | None = None,
    diagnostic: dict[str, Any] | None = None,
    status_date: date | None = None,
    plan_version: int | None = None,
    readings: dict[str, bool | None] | None = None,
    cost_forecast: dict[str, Any] | None = None,
) -> MonteCarloRun | None:
    """Persist one project-level Monte Carlo run for the forecast history (ADR-0175).

    Called from the Monte Carlo worker task (``simulate_and_record_monte_carlo``,
    #2273) after the simulation returns.
    Persistence is **best-effort**: the simulation result is the primary
    deliverable, so a write failure is logged and swallowed (the caller still
    returns the computed result; the history simply misses that row). Returns the
    created ``MonteCarloRun`` or ``None`` on failure.

    ``user`` is stored as ``triggered_by`` and is serialized only to the resolved
    attribution audience (ADR-0144 / VoC): forecast drift must not become a
    named-individual signal at the team level. An ``AnonymousUser`` (never expected
    here behind IsAuthenticated) is normalized to ``None``.

    ``distribution`` is the size-bounded ``{histogram_buckets, confidence_curve,
    sensitivity, criticality, targets, targets_truncated}`` payload (#1231) persisted so the
    histogram survives cache expiry; ``None`` (legacy / no distribution) renders
    the empty-state prose on read.

    ``diagnostic`` is the :func:`forecast_diagnostic` payload (#1340) telling a later
    reader *why* the run is flat. It is what keeps a structural zero (no estimates
    anywhere) distinguishable from a measured zero (estimates exist, variance is
    genuinely low) once the run is read back from history rather than the cache —
    see the field docstring on :class:`MonteCarloRun` (#2483).

    ``status_date`` is the data date the simulation was actually computed against —
    the caller's already-resolved ``resolve_cpm_status_date(project)``
    (ADR-0132) — so a persisted run states which "today" produced its percentiles
    instead of leaving that substitution unrecorded (#2638).

    ``plan_version`` is the project's ``last_sync_version`` (ADR-0686) as the caller read
    it *before* loading the task set, so a later reader can tell whether the plan has been
    written to since — the server-owned answer to "is this forecast still current?" that
    replaced a session-local counter in the web client (#3140). ``None`` for callers that
    do not supply one; such a run classifies as ``unknown``, never ``current``.

    ``readings`` maps ``p50_at_day_start`` / ``p80_at_day_start`` /
    ``p95_at_day_start`` / ``cpm_finish_at_day_start`` to which edge of its shown
    day each finish is (#4204); omitted keys persist as ``None`` (unknown).

    ``cost_forecast`` is the run's cost percentiles (#4809), the
    :func:`~trueppm_api.apps.projects.cost.mc_cost_record` payload, or ``None``.
    """
    from trueppm_api.apps.scheduling.forecast_staleness import MC_ENGINE_EPOCH
    from trueppm_api.apps.scheduling.models import MonteCarloRun

    reading_fields = (
        "p50_at_day_start",
        "p80_at_day_start",
        "p95_at_day_start",
        "cpm_finish_at_day_start",
    )
    reading_values = {f: (readings or {}).get(f) for f in reading_fields}

    triggered_by = user if getattr(user, "is_authenticated", False) else None
    try:
        return MonteCarloRun.objects.create(
            project_id=project_id,
            p50=p50,
            p80=p80,
            p95=p95,
            cpm_finish=cpm_finish,
            n_simulations=n_simulations,
            task_count=task_count,
            triggered_by=triggered_by,
            distribution=distribution,
            diagnostic=diagnostic,
            status_date=status_date,
            plan_version=plan_version,
            # Stamped here so no caller of this function can omit it. The seed writers
            # (`projects/seed/forecast_backfill.py` and `demo_landing_overlay.py`) create rows
            # directly and leave it null: no engine computed those under an epoch (#5064).
            engine_epoch=MC_ENGINE_EPOCH,
            cost_forecast=cost_forecast,
            **reading_values,
        )
    except Exception:
        logger.exception(
            "record_monte_carlo_run: failed to persist run for project %s "
            "— returning computed result without history row",
            project_id,
        )
        return None


# ---------------------------------------------------------------------------
# Velocity calibration — ADR-0065
# ---------------------------------------------------------------------------


def _sprint_working_days(sprint: Sprint, calendar: Any | None = None) -> int:
    """Count working days in the sprint window, inclusive of both endpoints.

    Counted on the project's *composed* calendar (weekday mask, inherited base,
    overlay layers and holiday exceptions), the same rule the capacity path uses.
    A hardcoded Mon-Fri count divided a 4-day-week team's achieved velocity by
    five (#3125). ``calendar`` lets a loop over one project's sprints compose once.
    """
    from trueppm_api.apps.projects.services import _layered_working_days
    from trueppm_api.apps.scheduling.calendars import compose_project_calendar

    if calendar is None:
        calendar = compose_project_calendar(sprint.project)
    return _layered_working_days(calendar, sprint.start_date, sprint.finish_date)


def compute_team_velocity_per_day(
    project_id: str | uuid.UUID,
    *,
    exclude_sprint_id: str | uuid.UUID | None = None,
) -> Decimal | None:
    """Return rolling team_velocity_per_day for the project, or None if undefined.

    Uses the last ``VELOCITY_ROLLING_WINDOW`` completed sprints excluding the
    optional ``exclude_sprint_id`` (typically the sprint that just closed —
    its velocity is what we're calibrating *toward*, so feeding it back into
    the rolling window would double-weight it on the very first run).

    Draws from ``velocity_eligible_sprints`` (ADR-0113) so a sprint flagged
    ``exclude_from_velocity`` — a setup/ramp-up "Sprint 0" — never contaminates
    the calibration the CPM duration suggestions are derived from. This is the
    single source of truth for "counts toward velocity"; do not re-filter here.

    Returns ``None`` when fewer than ``MIN_CLOSED_SPRINTS_FOR_SUGGESTION``
    prior sprints have completed; callers must treat this as "not enough
    history to suggest" rather than "velocity is zero".
    """
    from trueppm_api.apps.projects.services import velocity_eligible_sprints

    # velocity-unfiltered-ok: server-side calibration of CPM duration suggestions;
    # the rolling figure is not returned to a reader raw.
    qs = velocity_eligible_sprints(project_id)
    if exclude_sprint_id is not None:
        qs = qs.exclude(pk=exclude_sprint_id)
    closed = list(qs[:VELOCITY_ROLLING_WINDOW])

    if len(closed) < MIN_CLOSED_SPRINTS_FOR_SUGGESTION:
        return None

    from trueppm_api.apps.scheduling.calendars import compose_project_calendar

    per_day_samples: list[float] = []
    calendar = None
    for s in closed:
        if s.completed_points is None:
            continue
        if calendar is None:
            calendar = compose_project_calendar(s.project)
        working_days = _sprint_working_days(s, calendar)
        if working_days <= 0:
            continue
        per_day_samples.append(s.completed_points / working_days)

    if len(per_day_samples) < MIN_CLOSED_SPRINTS_FOR_SUGGESTION:
        return None
    avg = statistics.fmean(per_day_samples)
    if avg <= 0:
        # Zero-velocity team produces an infinite suggested_duration — refuse.
        return None
    # Quantize to three decimal places to match the model's DecimalField scale.
    return Decimal(f"{avg:.3f}")


def compute_velocity_suggestions(sprint_id: str | uuid.UUID) -> int:
    """Generate VelocitySuggestion rows for tasks in a just-closed sprint.

    Called synchronously from ``projects.tasks.close_sprint`` after the
    SPRINT_CLOSED ``ScheduleRequest`` has been inserted, inside the same
    atomic block so the suggestions commit (or roll back) together with the
    sprint close itself.

    Behavior:

    - Requires the sprint to be COMPLETED. A non-completed sprint is treated
      as a no-op (defensive — the drain only calls this after the state
      transition succeeds).
    - Skips when team_velocity_per_day is undefined (fewer than three prior
      completed sprints, or zero/negative average). The PM will simply not
      see a prompt until enough history accumulates.
    - For each non-deleted task in the closing sprint with ``story_points``
      set, other than a phase (ADR-0293: accepting it would always be refused),
      computes ``suggested_duration = round(story_points / velocity)``,
      clamped to at least 1 working day.
    - Skips tasks whose current ``most_likely_duration`` already equals the
      suggestion (no point prompting the PM to accept a value already in
      place).
    - Idempotent: a duplicate run upserts the suggestion row via the unique
      constraint on (task, sprint); the PM's accept/dismiss decision on a
      prior row is preserved (we only refresh truly pending rows).

    Returns the number of suggestion rows touched (created or refreshed).
    """
    from trueppm_api.apps.projects.models import (
        EstimationMode,
        Sprint,
        SprintState,
        Task,
    )
    from trueppm_api.apps.projects.program_rollup import task_is_phase_expr
    from trueppm_api.apps.scheduling.models import VelocitySuggestion

    try:
        sprint = Sprint.objects.select_related("project").get(pk=sprint_id)
    except Sprint.DoesNotExist:
        logger.warning("compute_velocity_suggestions: sprint %s not found", sprint_id)
        return 0

    if sprint.state != SprintState.COMPLETED:
        return 0

    velocity = compute_team_velocity_per_day(
        sprint.project_id,
        exclude_sprint_id=sprint.pk,
    )
    if velocity is None:
        logger.info(
            "compute_velocity_suggestions: project %s lacks enough closed sprints "
            "for a stable rolling average — skipping",
            sprint.project_id,
        )
        return 0

    flag_for_review = sprint.project.estimation_mode == EstimationMode.SUGGEST_APPROVE

    tasks = list(
        Task.objects.filter(
            sprint_id=sprint.pk,
            is_deleted=False,
            story_points__isnull=False,
            story_points__gt=0,
        )
        .annotate(is_phase_row=task_is_phase_expr())
        .filter(is_phase_row=False)
    )

    # Pre-load existing suggestions for the (sprint, task ∈ tasks) set in a
    # single query rather than issuing one .filter().first() per task — for a
    # sprint with many tasks the drain is the hot path and N+1 would slow
    # sprint close noticeably.
    existing_by_task = {
        sugg.task_id: sugg
        for sugg in VelocitySuggestion.objects.filter(
            sprint=sprint,
            task_id__in=[t.pk for t in tasks],
        )
    }

    touched = 0
    for task in tasks:
        # story_points is narrowed by the filter above (isnull=False, gt=0);
        # the explicit cast satisfies mypy without an assert in a hot loop.
        story_points = task.story_points or 0
        suggested = max(1, round(float(story_points) / float(velocity)))
        if task.most_likely_duration == suggested:
            # Already in place — no point creating a suggestion the PM would
            # have to dismiss.
            continue
        # Preserve a prior accept/dismiss decision: only the pending row is
        # refreshed. update_or_create with a where-pending filter expressed as
        # a get-then-update keeps the audit trail correct.
        existing = existing_by_task.get(task.pk)
        if existing is None:
            VelocitySuggestion.objects.create(
                task=task,
                sprint=sprint,
                suggested_duration=suggested,
                team_velocity_per_day=velocity,
                flag_for_review=flag_for_review,
            )
            touched += 1
            continue
        if existing.is_pending:
            VelocitySuggestion.objects.filter(pk=existing.pk).update(
                suggested_duration=suggested,
                team_velocity_per_day=velocity,
                flag_for_review=flag_for_review,
            )
            touched += 1
    if touched:
        logger.info(
            "compute_velocity_suggestions: wrote %d suggestion(s) for sprint %s",
            touched,
            sprint_id,
        )
    return touched


def recalculated_version_expr() -> Any:
    """The value a finished recalculation stores in ``Project.recalculated_version``.

    The project's current ``last_sync_version``, unless a newer request is PENDING. That
    request was queued by a write this run did not read, so advancing past the write
    would call the old dates current until the next run lands.
    """
    from django.db.models import BigIntegerField, Case, Exists, F, OuterRef, When

    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    newer = ScheduleRequest.objects.filter(
        project_id=OuterRef("pk"), status=ScheduleRequestStatus.PENDING
    )
    return Case(
        When(Exists(newer), then=F("recalculated_version")),
        default=F("last_sync_version"),
        output_field=BigIntegerField(),
    )


def schedule_is_stale(project: Any) -> bool:
    """Whether the stored engine dates are waiting on a recalculation.

    Two facts, both required. The plan version moved past the one the last run left, and
    a recalculation is queued or running. The version alone is not enough: a rename or a
    note also draws a ``sync_seq`` but queues no run (#965), so on its own it would read
    "recomputing" for a run that is never coming.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    version = project.recalculated_version
    if version is not None and project.last_sync_version <= version:
        return False
    return ScheduleRequest.objects.filter(
        project_id=project.pk,
        status__in=(ScheduleRequestStatus.PENDING, ScheduleRequestStatus.DISPATCHED),
    ).exists()


def is_committed_row(task: Any) -> bool:
    """Whether a loaded or unsaved ``Task`` belongs in the CPM network.

    ``Task.committed``'s filter, for rows that are already in memory (a prefetch) or
    were never saved (a template preview). Keep the two in step.
    """
    from trueppm_api.apps.projects.models import TaskStatus, TaskType

    return not (
        task.is_recurring
        or task.type == TaskType.EPIC
        or task.status == TaskStatus.BACKLOG
        or task.is_deleted
    )


def _is_closed_milestone(t: Any) -> bool:
    """Whether the engine reads ``live_link_on`` on ``t`` (#5089).

    The engine reads the hand-back only on a zero-duration task that is complete
    (an ``actual_finish``, or ``percent_complete`` at 100, as the engine's
    ``_is_complete``) and has a recorded day (``actual_finish`` or ``actual_start``).
    """
    if not t.is_milestone:
        return False
    if t.actual_finish is None and t.actual_start is None:
        return False
    return t.actual_finish is not None or (t.percent_complete or 0) >= 100


def effective_start_floor(task: Any) -> date | None:
    """The start-no-earlier-than date the engine schedules ``task`` with (ADR-0014).

    An explicit ``planned_start`` always wins. Otherwise a sprint-assigned task
    inherits its sprint's ``start_date`` as a *synthetic* floor (ADR-0168), so agile
    work positions in its sprint window instead of at the project origin. The value is
    engine input only and is never written back: the stored row stays null.

    Shared by :func:`build_sched_tasks` (so CPM and Monte Carlo cannot drift, #1185)
    and by the task payload's ``effective_start_floor``, so the floor a client previews
    with is the one the server will schedule with.

    What floors nothing, and why:

    - A milestone: a sprint review or demo gate sits at the sprint end, not its start
      (ADR-0106).
    - A soft-deleted sprint: ``Sprint.soft_delete`` keeps the row and leaves
      ``Task.sprint_id`` pointing at it, so without the ``is_deleted`` check a deleted
      sprint would keep pinning its tasks to a window that no longer exists.
    - A CANCELLED sprint: it will never run, so its window is not a commitment
      (ADR-0168 amendment).

    Reads ``task.sprint``; callers that pass many rows ``select_related("sprint")``.
    """
    from trueppm_api.apps.projects.models import SprintState

    if task.planned_start is not None:
        return cast("date", task.planned_start)
    if not task.sprint_id or task.is_milestone:
        return None
    sprint = task.sprint
    if sprint.is_deleted or sprint.state == SprintState.CANCELLED:
        return None
    return cast("date", sprint.start_date)


RECALC_DEFERRED_TASK_FIELDS: tuple[str, ...] = (
    # Board and blocker state.
    "board_lane",
    "notes",
    "blocked_reason",
    "blocker_type",
    "blocking_task",
    "blocked_since",
    "blocked_by",
    "dor",
    # Backlog ordering and prioritization scores (WSJF / RICE).
    "priority_rank",
    "sprint_rank",
    "remaining_points",
    "business_value",
    "time_criticality",
    "risk_reduction",
    "job_size",
    "reach",
    "impact",
    "confidence",
    "effort",
    "value",
    "effort_estimate",
    "governance_class",
    "parent_governance_inherited",
    "color",
    # Recurrence, provenance, agent and tombstone bookkeeping.
    "recurrence_rule",
    "recurrence_occurrence_date",
    "status_changed_at",
    "deleted_at",
    "deleted_version",
    "source_kind",
    "source_id",
    "source_version",
    "seeded_at",
    "edited_at",
    "executor_kind",
    "agent_state",
    "agent_refusal_reason",
    "on_behalf_of",
    # Structure shadow values, estimate metadata and hierarchy flags.
    "own_status",
    "own_estimate",
    "auto_container",
    "structure_role",
    "duration_unit",
    "duration_is_placeholder",
    "estimate_authority",
    "sprint_pending",
    "parent_epic",
    "is_subtask",
)
"""Task columns a CPM recalculation does not read, left out of its task load (#3831).

A recalculation holds every committed task of the project (or of the whole program,
when the pass is escalated) as a model instance from the load until the write-back
commits, so each loaded column is paid once per task for the whole pass. Reading a
deferred column costs one query **per task**, which on a large project is far worse
than the memory it saves, so a column belongs here only while nothing that runs on
a loaded task reads it.

The number of columns left also matters in itself. A model instance's ``__dict__``
holds one key per loaded column (plus ``_state``), and CPython's dict table doubles
past 42 keys: 1,584 bytes per task instead of 832. Loading a 43rd key costs about
750 bytes on every task, so ``test_recalc_memory`` holds the loaded instance to 42.

What that is checked against, by ``test_recalc_memory``: the single-project pass and
the program pass, each over a first run and a re-dating run, covering the engine feed,
summary rollups, milestone handling, write-back, shift events, notices and the delta
broadcast; the on-read program view; and the commit moment's merged-date overlay.
Anything else that starts reading loaded tasks, or any new loader, is not covered
until it is added to those tests.
"""


def recalc_tasks_prefetch() -> Any:
    """The ``Prefetch`` a recalculation loads a project's tasks through (#3831).

    Same rows as a plain ``prefetch_related("tasks")`` (the related manager's own
    filter still applies), minus :data:`RECALC_DEFERRED_TASK_FIELDS`, in
    :data:`ENGINE_TASK_ORDER`, which is the order of the engine document's task list.

    Returns:
        A ``Prefetch`` for the ``tasks`` reverse relation.
    """
    from django.db.models import Prefetch

    from trueppm_api.apps.projects.models import Task

    queryset = Task._default_manager.defer(*RECALC_DEFERRED_TASK_FIELDS)
    return Prefetch("tasks", queryset=queryset.order_by(*ENGINE_TASK_ORDER))


def _effective_deadlines(db_tasks: list[Any]) -> dict[Any, date]:
    """The deadline each task must meet, by primary key: the tightest of its own and its phases'.

    A phase finishes by a date exactly when everything in it does, and phase rows are
    stripped before the engine runs (:func:`build_sched_graph`), so their deadline is
    handed to the rows beneath them here, where every caller converts its tasks
    (ADR-1763). Keyed by project as well as path: a WBS path is unique only within one
    project, and one caller converts the rows of several.
    """
    by_path = {
        (t.project_id, str(t.wbs_path)): t.deadline
        for t in db_tasks
        if t.deadline is not None and t.wbs_path
    }
    result: dict[Any, date] = {t.pk: t.deadline for t in db_tasks if t.deadline is not None}
    if not by_path:
        return result
    for t in db_tasks:
        parts = str(t.wbs_path or "").split(".")
        for depth in range(1, len(parts)):
            phase = by_path.get((t.project_id, ".".join(parts[:depth])))
            if phase is not None:
                result[t.pk] = min(result.get(t.pk, phase), phase)
    return result


def build_sched_tasks(db_tasks: list[Any], *, suggest_approve: bool) -> list[Any]:
    """Convert Django ``Task`` rows into scheduler ``Task`` dataclasses.

    Single source of truth for the API → engine task mapping, shared by the
    deterministic CPM pass (``scheduling.tasks``) and the Monte Carlo endpoint
    (``scheduling.views``). Keeping one converter is what stops the CPM and MC
    inputs from drifting — the exact failure mode of #1185, where Monte Carlo
    silently dropped ``planned_start``. Every progress/actual field (ADR-0132) is
    mapped here, so it reaches both engines or neither.

    Args:
        db_tasks: Django ``Task`` rows, already filtered to the committed set.
        suggest_approve: When True (``project.estimation_mode`` is
            ``SUGGEST_APPROVE``) a task's three-point estimate is withheld unless
            its ``estimate_status`` is ACCEPTED. The scheduler's all-or-none rule
            means a single ``None`` falls back to the deterministic duration.
            (No-op for the deterministic CPM pass, which ignores PERT, but applied
            uniformly so the two paths share one code path.)

    ``Task.deadline`` becomes the engine's ``planned_finish``, a ceiling on late dates
    that lets total float go negative and moves nothing (ADR-1763). An engine older
    than 0.5 accepts the field and ignores it.
    """
    from datetime import timedelta

    from trueppm_scheduler.models import DeliveryMode as SchedDeliveryMode
    from trueppm_scheduler.models import Task as SchedTask

    from trueppm_api.apps.projects.models import DeliveryMode, EstimateStatus

    def _pert(value: int | None, estimate_status: str | None) -> timedelta | None:
        if value is None:
            return None
        if suggest_approve and estimate_status != EstimateStatus.ACCEPTED:
            return None
        return timedelta(days=value)

    # Passed only when set, and only to an engine that has the field: the API's
    # declared floor admits a published engine without it, which refuses the keyword.
    hands_back_edge = hasattr(SchedTask, "live_link_at_day_end")
    no_edge: dict[str, Any] = {}
    deadlines = _effective_deadlines(db_tasks)

    return [
        SchedTask(
            id=str(t.id),
            name=t.name,
            # Milestones are zero-duration gates regardless of any stored duration
            # (MS Project allows non-zero milestone durations); the engine operates
            # on duration only, so normalise at the boundary.
            duration=timedelta(days=0) if t.is_milestone else timedelta(days=t.duration),
            planned_start=effective_start_floor(t),
            planned_finish=deadlines.get(t.pk),
            percent_complete=t.percent_complete,
            actual_start=t.actual_start,
            actual_finish=t.actual_finish,
            optimistic_duration=_pert(t.optimistic_duration, t.estimate_status),
            most_likely_duration=_pert(t.most_likely_duration, t.estimate_status),
            pessimistic_duration=_pert(t.pessimistic_duration, t.estimate_status),
            # Agile-aware Monte Carlo (#411): only SCRUM tasks sample from team
            # velocity, so map just that mode (the scheduler enum has no KANBAN /
            # MILESTONE — those stay None == WATERFALL, deterministic/PERT, exactly
            # as before). story_points is the velocity path's burn-down target. Both
            # are inert for the deterministic CPM pass, which reads neither — the
            # shared converter (ADR-0132) simply carries them for the MC path.
            delivery_mode=(
                SchedDeliveryMode.SCRUM if t.delivery_mode == DeliveryMode.SCRUM else None
            ),
            story_points=(float(t.story_points) if t.story_points is not None else None),
            # The last run's own output, handed back (#4525): the day this milestone
            # was shown on at the end of. Once it is closed on that day this is the
            # only thing that keeps it at the end of the day — no predecessor is read
            # for a signed-off milestone's edge (ADR-0136, #5017) — so closing a
            # milestone on its forecast day moves none of its FS successors. The
            # engine reads it only on a completed milestone with actuals.
            live_day_end_on=(
                t.early_finish if (t.is_milestone and t.milestone_at_day_end) else None
            ),
            # The midnight the last run linked this milestone from (#5089), handed
            # back so a signed-off milestone's lagged successors depend on its pin
            # and this alone, not on edits to its completed predecessors. Passed
            # only on a closed milestone (complete, with a recorded day), the only
            # place either engine reads it: the engine document feeds input_hash
            # and the Monte Carlo seed, so passing it on an open milestone would
            # change both for every project with a milestone, with no edit, at
            # the first recalc after the upgrade. The write-back persists it on
            # every milestone, so the value is there on the run that signs it off.
            live_link_on=(t.milestone_link_on if _is_closed_milestone(t) else None),
            # The edge that midnight was read on, handed back with it.
            **(
                {"live_link_at_day_end": True}
                if hands_back_edge and t.milestone_link_at_day_end and _is_closed_milestone(t)
                else no_edge
            ),
        )
        for t in db_tasks
    ]


def build_children_map(db_tasks: list[Any]) -> dict[str, list[str]]:
    """Map each summary task's id to its direct children's ids via the WBS hierarchy.

    A task is a *summary* when another task's ``wbs_path`` is a direct child of its
    own (e.g. ``1.2`` is a direct child of ``1``). Tasks are indexed by ``wbs_path``
    in a single pass so each task resolves its parent with one dict lookup — O(N)
    total. The former inline construction scanned ``db_tasks`` for every task to find
    its parent by string equality (O(N^2)), the one superlinear step left in recalc;
    at 5k+ tasks it began to dominate the "Building schedule model" phase (#1011).

    ``setdefault`` makes the first task in ``db_tasks`` order win a duplicate
    ``wbs_path``, exactly mirroring the prior loop's first-match-and-break semantics,
    and children are appended in ``db_tasks`` order — so the result is byte-for-byte
    identical to the O(N^2) version it replaces.

    Lives here rather than in ``scheduling.tasks`` (#3527) because summary shaping is
    part of the shared API→engine graph construction, not a detail of the Celery
    recalc: see :func:`build_sched_graph`.
    """
    id_by_wbs_path: dict[str, str] = {}
    for t in db_tasks:
        if t.wbs_path:
            id_by_wbs_path.setdefault(str(t.wbs_path), str(t.id))

    children_map: dict[str, list[str]] = {}
    for t in db_tasks:
        if not t.wbs_path:
            continue
        parts = str(t.wbs_path).rsplit(".", 1)
        if len(parts) < 2:
            continue
        parent_id = id_by_wbs_path.get(parts[0])
        if parent_id is not None:
            children_map.setdefault(parent_id, []).append(str(t.id))
    return children_map


@dataclass(frozen=True)
class SchedGraph:
    """The leaf-only scheduler graph for a project, with the summary shape that made it.

    ``tasks``/``dependencies`` are what goes into ``SchedProject``; ``summary_ids``
    and ``children_map`` are what the deterministic pass needs afterwards to roll the
    summaries back up (ADR-0105), and ``leaf_db_tasks`` is the Django-row subset that
    corresponds to ``tasks`` — for any per-task reporting that must describe the set
    actually simulated rather than the set loaded.
    """

    tasks: list[Any]
    dependencies: list[Any]
    summary_ids: set[str]
    children_map: dict[str, list[str]]
    leaf_db_tasks: list[Any]


def build_sched_graph(
    db_tasks: list[Any], sched_tasks: list[Any], sched_deps: list[Any]
) -> SchedGraph:
    """Strip summary rows out of a scheduler graph and fan their edges down to leaves.

    Summary (phase) rows are grouping nodes, not schedulable work: ADR-0105 excludes
    them from the CPM pass and derives their dates by rolling up their leaves. This is
    the shaping step that enforces that, and it is shared for the same reason
    :func:`build_sched_tasks` is (#1185): the deterministic CPM pass and every Monte
    Carlo path must schedule *the same network*.

    Sharing only the converter was not enough (#3527). ``_run_schedule`` did this
    shaping inline while the Monte Carlo endpoint, the what-if endpoint and the
    derivation builder all called ``build_sched_tasks`` and fed the result straight to
    the engine, so every phase entered those simulations as an ordinary task: a large,
    never-started, unconstrained block of work. A summary's stored ``percent_complete``
    is 0 (the 100% the UI shows is the read-time ``percent_complete_rollup``
    annotation, never a stored value) and it carries no dependencies of its own, so
    each phase floored at the data date and the longest one became the simulated
    project finish. The forecast was flat, unrelated to the network, and *worsened* by
    recording real progress — closing a task stretched the phase span the phantom's
    duration was read from. Every project with phases was affected; a flat-WBS project
    was not, which is why no unit suite caught it.

    Removing summaries from the network also removes the only reader that turned
    #3530 into a wrong forecast: ``_apply_cpm_results`` writes a summary's ``duration``
    as a **calendar-day** span while the engine reads ``duration`` as **working days**,
    which inflated the phantom a further ~1.4x. That field is still wrong for every
    other consumer — #3530 owns it, and this function is not a fix for it.

    Args:
        db_tasks: the Django ``Task`` rows the graph was built from, in the same order.
        sched_tasks: scheduler tasks from :func:`build_sched_tasks`, summaries included.
        sched_deps: scheduler dependencies, which may reference summary endpoints.

    Returns:
        A :class:`SchedGraph`. When the project has no summaries the task and
        dependency lists are the inputs unchanged.
    """
    from trueppm_scheduler.engine import (
        MAX_DEPENDENCIES,
        InvalidScheduleInput,
        expand_summary_dependencies,
    )

    # The O(1) raw-edge cap, enforced HERE rather than left to the engine (#3527).
    # `_validate_project` checks it too, but only once `schedule()`/`monte_carlo()`
    # is called — which is *after* this function has already walked the edge list.
    # `run_monte_carlo`'s synchronous-by-design argument (#1203) rests on the cheap
    # cap running before any per-edge work, and moving expansion onto the request
    # path put the expensive step first. Checking the list length restores that
    # order for every caller, including the Celery pass, where it is simply earlier.
    if len(sched_deps) > MAX_DEPENDENCIES:
        raise InvalidScheduleInput(
            f"Project has {len(sched_deps)} dependencies, exceeding the maximum of "
            f"{MAX_DEPENDENCIES}; the graph cannot be scheduled within resource limits."
        )

    children_map = build_children_map(db_tasks)
    summary_ids = set(children_map.keys())
    leaf_tasks, expanded_deps = expand_summary_dependencies(sched_tasks, sched_deps, children_map)
    return SchedGraph(
        tasks=leaf_tasks,
        dependencies=expanded_deps,
        summary_ids=summary_ids,
        children_map=children_map,
        leaf_db_tasks=[t for t in db_tasks if str(t.id) not in summary_ids],
    )


def build_sched_calendar(cal: Calendar | None, *, skip_malformed: bool = False) -> Any:
    """Convert a Django ``Calendar`` (plus its ``CalendarException`` rows) into a
    scheduler ``Calendar`` dataclass.

    Single source of truth for the API → engine calendar mapping (issue #1491).
    Every call site that feeds a project's calendar to the CPM pass or Monte
    Carlo previously constructed ``trueppm_scheduler.models.Calendar`` inline
    with only ``working_days``/``hours_per_day``/``timezone`` — never
    ``exceptions`` — so a configured holiday or shutdown (``CalendarException``)
    was silently scheduled straight through: early/late dates, float, the
    critical path, and Monte Carlo P50/P80/P95 all ignored it. Routing every
    caller through this one converter is what stops that field from being
    forgotten again at a fourth call site.

    Args:
        cal: The project's Django ``Calendar``, or ``None`` if the project has
            no calendar assigned (falls back to the Mon-Fri/8h/UTC default).
            When not ``None``, callers should have prefetched ``cal.exceptions``
            (e.g. via ``prefetch_related("calendar__exceptions")``) to avoid an
            N+1 query per project.

        skip_malformed: Drop (and log) a ``CalendarException`` whose end precedes its
            start instead of letting ``DateRange`` raise. Read paths that only
            DISPLAY a calendar (the drag preview's ``scheduling_calendar``, #4170)
            pass ``True`` so one bad row cannot 500 every project shell bound to the
            calendar; the CPM path keeps the default and fails loudly.

    Returns:
        A ``trueppm_scheduler.models.Calendar`` with ``exceptions`` populated
        from the calendar's ``CalendarException`` rows.
    """
    from trueppm_scheduler.models import Calendar as SchedCalendar
    from trueppm_scheduler.models import DateRange

    if cal is None:
        return SchedCalendar(working_days=31, hours_per_day=8.0, timezone="UTC")

    rows = list(cal.exceptions.all())
    if skip_malformed:
        valid = [
            r
            for r in rows
            if r.exc_start is not None and r.exc_end is not None and r.exc_end >= r.exc_start
        ]
        if len(valid) != len(rows):
            logger.warning(
                "Calendar %s has %d malformed exception row(s) (end before start); "
                "skipped for display",
                cal.pk,
                len(rows) - len(valid),
            )
        rows = valid

    return SchedCalendar(
        working_days=cal.working_days,
        hours_per_day=cal.hours_per_day,
        timezone=cal.timezone,
        # Sorted here, not in SQL: ``rows`` is the caller's prefetch cache, and an
        # ``order_by`` would bypass it (one query per calendar). The order is part of
        # the engine document (#5329).
        exceptions=sorted(
            (DateRange(start=exc.exc_start, end=exc.exc_end) for exc in rows),
            key=lambda r: (r.start, r.end),
        ),
    )


# Reason codes for a flat (deterministic) Monte Carlo forecast, in precedence order.
# Exposed so the API contract and tests reference one source rather than literals.
FORECAST_NO_COMMITTED_TASKS = "no_committed_tasks"
FORECAST_ALL_COMPLETE = "all_complete"
FORECAST_ESTIMATES_BELOW_PLAN_DURATION = "estimates_below_plan_duration"
FORECAST_ESTIMATES_OFF_CRITICAL_PATH = "estimates_off_critical_path"
FORECAST_ESTIMATES_PENDING_APPROVAL = "estimates_pending_approval"
FORECAST_NO_VELOCITY_HISTORY = "no_velocity_history"
FORECAST_NO_ESTIMATES = "no_estimates"


def _forecast_task_signal(
    t: Any, *, suggest_approve: bool, has_velocity_signal: bool
) -> tuple[bool, bool, bool, bool, bool]:
    """Classify one committed task for :func:`forecast_diagnostic`.

    Returns ``(is_incomplete, has_variance, is_pending_approval,
    is_agile_without_velocity, is_estimate_below_plan)`` — mirroring the exact
    sampling gate the engine applies (``build_sched_tasks._pert`` plus the velocity
    condition) so the diagnostic explains what the forecast actually did.
    """
    from trueppm_api.apps.projects.models import DeliveryMode, EstimateStatus

    # Completion mirrors trueppm_scheduler.engine._is_complete (ADR-0136): a
    # finished task is laid out at fixed duration and contributes no variance.
    is_complete = t.actual_finish is not None or (t.percent_complete or 0) >= 100

    has_triple = (
        t.optimistic_duration is not None
        and t.most_likely_duration is not None
        and t.pessimistic_duration is not None
    )
    # Mirror build_sched_tasks._pert: SUGGEST_APPROVE withholds a triple from the
    # engine until it is ACCEPTED — a withheld triple is "pending", not variance.
    withheld = suggest_approve and t.estimate_status != EstimateStatus.ACCEPTED
    # A real spread needs opt != pess; a degenerate triple samples to a constant.
    pert_spread = has_triple and not withheld and t.optimistic_duration != t.pessimistic_duration
    # ...and, since #3765, sampling room ABOVE the floor. The engine clamps every
    # sampled duration up to ``Task.duration``, so a triple whose pessimistic value
    # sits at or below the planned duration collapses to a constant column no matter
    # how wide its spread is. Counting it as variance made the flat-forecast reason
    # resolve to ``estimates_off_critical_path`` — telling a PM their estimates miss
    # the critical path when the real cause is that they sit under the plan. This
    # function's whole contract is to mirror the sampling gate; the gate moved, so
    # it moves with it.
    below_plan = bool(pert_spread and t.pessimistic_duration <= (t.duration or 0))
    pert_variance = pert_spread and not below_plan
    is_scrum_pointed = t.delivery_mode == DeliveryMode.SCRUM and t.story_points is not None
    velocity_variance = is_scrum_pointed and has_velocity_signal

    return (
        not is_complete,
        bool(pert_variance or velocity_variance),
        bool(has_triple and withheld),
        bool(is_scrum_pointed and not has_velocity_signal),
        below_plan,
    )


def _forecast_reason(
    *,
    total: int,
    incomplete: int,
    with_variance: int,
    pending_approval: int,
    agile_without_velocity: int,
    estimates_below_plan: int,
) -> str:
    """Derive the single most-actionable flat-forecast reason code, in precedence order."""
    if total == 0:
        return FORECAST_NO_COMMITTED_TASKS
    if incomplete == 0:
        return FORECAST_ALL_COMPLETE
    if with_variance > 0:
        # Variance exists but never reaches the project finish: the estimated work
        # sits off the critical path (the sensitivity tornado's own empty case).
        # Surfacing this stops the UI telling a user with estimates to add some.
        return FORECAST_ESTIMATES_OFF_CRITICAL_PATH
    if pending_approval > 0:
        return FORECAST_ESTIMATES_PENDING_APPROVAL
    if agile_without_velocity > 0:
        return FORECAST_NO_VELOCITY_HISTORY
    if estimates_below_plan > 0:
        # Last before the fallback, so it strictly narrows ``no_estimates`` rather
        # than displacing any existing explanation. The task DOES carry a spread —
        # it just sits at or below the planned duration the engine floors at
        # (#3765), so it samples to a constant. "Add estimates" is the one piece of
        # advice guaranteed not to help here, and it is exactly what the fallback
        # would have said.
        return FORECAST_ESTIMATES_BELOW_PLAN_DURATION
    return FORECAST_NO_ESTIMATES


def forecast_diagnostic(
    db_tasks: list[Any],
    *,
    suggest_approve: bool,
    has_velocity_signal: bool,
    deterministic: bool,
) -> dict[str, Any]:
    """Explain why a Monte Carlo forecast carries — or lacks — an uncertainty band.

    A flat forecast (``P50 == P80 == P95``) is *correct* whenever no committed task
    can contribute duration variance, but the bare percentiles give the user no clue
    *why*. The UI historically hard-coded "add PERT estimates", which is wrong when
    the estimates already exist but are withheld (``SUGGEST_APPROVE`` pending
    approval), when the work is agile (its uncertainty comes from velocity history,
    not a three-point range), or when the estimated work simply sits off the critical
    path. This derives the single most-actionable reason from the committed task set,
    mirroring the exact sampling gate the engine applies — ``build_sched_tasks._pert``
    plus the velocity condition in ``trueppm_scheduler.engine.monte_carlo`` — so the
    message the UI shows matches what the forecast actually did.

    Args:
        db_tasks: the committed ``Task`` rows fed to the simulation (already
            BACKLOG-filtered by ``Task.committed``).
        suggest_approve: whether the project withholds un-accepted estimates
            (``estimation_mode == SUGGEST_APPROVE``) — the same flag passed to
            :func:`build_sched_tasks`.
        has_velocity_signal: whether the project has usable completed-sprint velocity
            (a non-empty ``scheduler_velocity_inputs`` sample set).
        deterministic: whether the simulation collapsed to a single date.

    Returns:
        A diagnostic dict with ``deterministic``, a ``reason`` code (``None`` when the
        forecast has a real band), and supporting counts (``tasks_total``,
        ``tasks_with_variance``, ``tasks_pending_approval``,
        ``agile_tasks_without_velocity``, ``tasks_estimates_below_plan``).
        ``reason`` is one of the ``FORECAST_*`` codes above.
    """
    total = len(db_tasks)
    incomplete = 0
    with_variance = 0
    pending_approval = 0
    agile_without_velocity = 0
    estimates_below_plan = 0

    for t in db_tasks:
        t_incomplete, t_variance, t_pending, t_agile, t_below_plan = _forecast_task_signal(
            t, suggest_approve=suggest_approve, has_velocity_signal=has_velocity_signal
        )
        incomplete += t_incomplete
        with_variance += t_variance
        pending_approval += t_pending
        agile_without_velocity += t_agile
        estimates_below_plan += t_below_plan

    reason: str | None = None
    if deterministic:
        reason = _forecast_reason(
            total=total,
            incomplete=incomplete,
            with_variance=with_variance,
            pending_approval=pending_approval,
            agile_without_velocity=agile_without_velocity,
            estimates_below_plan=estimates_below_plan,
        )

    return {
        "deterministic": deterministic,
        "reason": reason,
        "tasks_total": total,
        "tasks_with_variance": with_variance,
        "tasks_pending_approval": pending_approval,
        "agile_tasks_without_velocity": agile_without_velocity,
        "tasks_estimates_below_plan": estimates_below_plan,
    }


def _rollup_one_summary(
    sid: str, leaf_results: list[Any], db_task_by_id: dict[str, Any]
) -> Any | None:
    """Derive one summary task's synthetic CPM row from its leaf results (ADR-0105).

    The derivation is the engine's, not the API's (#5010):
    ``trueppm_scheduler.roll_up_summary`` takes the earliest start, the latest
    finish, and the tightest ``total_float`` and critical-if-any over the
    **incomplete** leaves (#5183: a completed leaf's pinned zero float says nothing
    about the open work beside it). Which float a summary reports decides whether a
    WBS group reads as critical, so it is a scheduling rule and lives beside the pass
    that produced the leaf values. This wrapper only supplies the row's display name.

    Returns ``None`` when no leaf carries both an early start and an early finish:
    there is nothing to roll up, and a half-populated row would render a bar with
    no span rather than no bar at all.
    """
    from trueppm_scheduler import roll_up_summary

    name = db_task_by_id[sid].name if sid in db_task_by_id else sid
    return roll_up_summary(sid, leaf_results, name=name)


def apply_summary_rollups(
    result_map: dict[str, Any],
    summary_ids: set[str],
    children_map: dict[str, list[str]],
    db_task_by_id: dict[str, Any],
) -> None:
    """Add synthetic CPM rows for summary tasks to ``result_map`` in place (ADR-0105).

    Summary tasks are excluded from the leaf CPM pass (they are grouping nodes, not
    schedulable work), so their dates are *derived* from their leaf descendants:
    ``early_start = min(leaf early_start)``, ``early_finish = max(leaf early_finish)``,
    tightest float and critical-if-any over the incomplete leaves (#5183). Shared by
    the single-project write-back (``scheduling.tasks._run_schedule``) and the
    program-scoped write-back (``recalculate_program_schedule``) so the two never
    drift (the #1185 class). The merged ``children_map`` keys are globally-unique
    task ids, so this works unchanged across the per-project and program graphs.
    """
    from trueppm_scheduler.engine import _collect_leaves

    for sid in summary_ids:
        leaves = _collect_leaves(sid, children_map)
        leaf_results = [result_map[lid] for lid in leaves if lid in result_map]
        if not leaf_results:
            continue
        rolled = _rollup_one_summary(sid, leaf_results, db_task_by_id)
        if rolled is not None:
            result_map[sid] = rolled


def derive_phase_status(leaf_statuses: Iterable[str]) -> str | None:
    """Phase status from its leaf descendants' statuses (#3531, ADR-0293).

    First match wins. ``None`` means "no status" (no leaves: a declared container
    that is still empty); the caller leaves such a row alone rather than stamping
    ``NOT_STARTED``, which is the bug this rollup exists to remove. The derivation
    reads **status only**, never percent: percent is duration-weighted and status
    is not, so mixing them lets a row say *Complete* at 80%.

    * every leaf ``BACKLOG`` -> ``BACKLOG``
    * every non-backlog leaf ``COMPLETE`` -> ``COMPLETE``
    * every non-backlog leaf ``COMPLETE``/``REVIEW`` with >=1 ``REVIEW`` -> ``REVIEW``
    * any non-backlog leaf ``IN_PROGRESS``/``REVIEW`` -> ``IN_PROGRESS``
    * any non-backlog leaf ``COMPLETE`` (none underway) -> ``IN_PROGRESS``
    * otherwise -> ``NOT_STARTED``
    """
    from trueppm_api.apps.projects.models import TaskStatus

    statuses = list(leaf_statuses)
    if not statuses:
        return None
    pool = [x for x in statuses if x != TaskStatus.BACKLOG]
    if not pool:
        return TaskStatus.BACKLOG
    done = TaskStatus.COMPLETE
    review = TaskStatus.REVIEW
    if all(x == done for x in pool):
        return done
    if all(x in (done, review) for x in pool):
        return review
    if any(x in (TaskStatus.IN_PROGRESS, review) for x in pool):
        return TaskStatus.IN_PROGRESS
    if any(x == done for x in pool):
        return TaskStatus.IN_PROGRESS
    return TaskStatus.NOT_STARTED


def rollup_phase_statuses(project_ids: Iterable[Any]) -> int:
    """Materialize every phase's ``status`` and return how many rows changed.

    Thin wrapper over :func:`rollup_phase_statuses_detailed` for callers that only
    need the count.
    """
    return rollup_phase_statuses_detailed(project_ids)[0]


def rollup_phase_statuses_detailed(
    project_ids: Iterable[Any],
) -> tuple[int, set[Any], set[Any]]:
    """Materialize every phase's ``status`` from its leaf descendants (#3531).

    The write ADR-0293's ``phase_status_rollup_locked`` always promised and nothing
    performed. Runs in the CPM write-back transaction (single-project and program
    pass), beside the date rollup, so a recompute — which every child create,
    delete, reparent and status write already triggers — keeps it fresh and the two
    write-backs cannot drift. One SELECT over the project's non-subtask rows and one
    ``bulk_update`` of only the phases whose value changed; no per-phase query.

    Leaves are non-subtask rows with no live structural descendant, the same set
    ``percent_complete_rollup`` reads. Writes ``status`` only and **never**
    ``own_status``: that is the parked authored value
    ``sync_structure_shadow_values`` restores when a phase loses its last child.
    Unlike the CPM outputs, ``status`` is a synced field no client derives, so the
    ``bulk_update`` bumps ``server_version`` and draws a fresh ``sync_seq`` (one
    draw per project, ADR-0686); otherwise a rolled-up status would sit below the
    project's checkpoint and never reach an offline client.

    Returns ``(changed_count, flipped_project_ids, changed_project_ids)``.
    ``changed_project_ids`` are every project with a phase whose status moved (the
    caller tells live peers to re-read tasks, since no per-task delta carries
    status). ``flipped_project_ids`` are the
    projects where a phase moved into or out of ``BACKLOG``: CPM feeds exclude
    ``BACKLOG`` rows (``_run_schedule``), so that flip changes the committed set and
    the pass that just ran used the old one. The caller schedules one follow-up
    recompute for those projects. It cannot loop: the follow-up re-derives the same
    statuses from the same leaves, so nothing flips again.
    """
    from trueppm_api.apps.projects.models import Task, TaskStatus
    from trueppm_api.apps.sync.sequence import allocate_for_projects

    rows = list(
        Task.objects.filter(
            project_id__in=list(project_ids),
            is_deleted=False,
            is_subtask=False,
            wbs_path__isnull=False,
        ).only("id", "project_id", "wbs_path", "status", "server_version", "sync_seq")
    )
    by_key: dict[tuple[Any, str], Any] = {(r.project_id, str(r.wbs_path)): r for r in rows}
    parent_keys: set[tuple[Any, str]] = set()
    for pid, path in by_key:
        parts = path.split(".")
        for i in range(1, len(parts)):
            parent_keys.add((pid, ".".join(parts[:i])))

    leaf_statuses: dict[tuple[Any, str], list[str]] = {}
    for (pid, path), row in by_key.items():
        if (pid, path) in parent_keys:
            continue
        parts = path.split(".")
        for i in range(1, len(parts)):
            anc = (pid, ".".join(parts[:i]))
            if anc in by_key:
                leaf_statuses.setdefault(anc, []).append(row.status)

    changed: list[Any] = []
    flipped: set[Any] = set()
    for key, statuses in leaf_statuses.items():
        derived = derive_phase_status(statuses)
        phase = by_key[key]
        if derived is not None and phase.status != derived:
            if TaskStatus.BACKLOG in (phase.status, derived):
                flipped.add(phase.project_id)
            phase.status = derived
            changed.append(phase)
    if changed:
        seq_by_project = {
            pid: allocate_for_projects([pid])
            for pid in sorted({p.project_id for p in changed}, key=str)
        }
        for phase in changed:
            phase.server_version = F("server_version") + 1
            phase.sync_seq = seq_by_project[phase.project_id]
        Task.objects.bulk_update(changed, ["status", "server_version", "sync_seq"], batch_size=500)
    return len(changed), flipped, {p.project_id for p in changed}


# Capture-path dedup window (ADR-0154 §3): a recompute that produces an
# unchanged forecast within this window of the previous snapshot is a no-op, so
# a project recomputed many times during a heavy edit session does not write a
# row per recompute. This window also makes a duplicate recompute (broker retry,
# manual re-queue) idempotent.
FORECAST_DEDUP_WINDOW_SECONDS = 3600

# The fields compared for the dedup no-op decision — the forecast itself plus the
# schedule-shape context. captured_at/triggered_by are intentionally excluded.
_FORECAST_DEDUP_FIELDS = (
    "cpm_finish",
    "cpm_finish_at_day_start",
    "total_float_days",
    "mc_p50_finish",
    "mc_p80_finish",
    "mc_p95_finish",
    "mc_iterations",
    "task_count",
    "completed_task_count",
)


def _open_leaf_tightest_float(
    rows: Iterable[tuple[Any, int | None, Any, float | None]],
) -> int | None:
    """Tightest ``total_float`` over the incomplete leaves of a committed set (#5205).

    ``rows`` are ``(wbs_path, total_float, actual_finish, percent_complete)``. This is
    the #5183 rule that :func:`_rollup_one_summary` applies to a summary row, lifted
    to the project: the engine pins a completed task to its recorded dates, which
    yields a zero float that says nothing about the open work, so a plain ``Min``
    reported "0 days of slack" for every project holding one finished task. Summary
    rows are skipped because their float is already a rollup of these same leaves.

    An all-complete set reads like a completed leaf: ``0`` when any leaf carries a
    float, ``None`` when none does (nothing was scheduled). A set whose open leaves
    carry no float reports ``None``, not the zero of its finished work — NULL and 0
    are different facts here (``test_cpm_zero_float_writeback``).
    """
    materialized = list(rows)
    parents = {
        str(path).rsplit(".", 1)[0] for path, *_ in materialized if path and "." in str(path)
    }
    leaves = [r for r in materialized if not (r[0] and str(r[0]) in parents)]
    open_floats: list[int] = []
    any_open = False
    for _path, total_float, actual_finish, percent in leaves:
        if actual_finish is None and (percent or 0) < 100:
            any_open = True
            if total_float is not None:
                open_floats.append(total_float)
    if any_open:
        return min(open_floats) if open_floats else None
    return 0 if any(r[1] is not None for r in leaves) else None


def capture_forecast_snapshot(project_id: str | uuid.UUID, trigger: str) -> Any | None:
    """Capture a project-grain ``ProjectForecastSnapshot`` (ADR-0154, #388).

    Derives every field from already-committed state — the just-recomputed
    ``Task`` rows (CPM spine) plus the project's most-recent ``MonteCarloRun``
    (probabilistic band, best-effort, may be absent or stale). Idempotent within
    ``FORECAST_DEDUP_WINDOW_SECONDS``: if the latest snapshot is newer than the
    window and every forecast field is unchanged, this no-ops and returns ``None``.

    The aggregate population is ``Task.committed`` — the same set every
    ``SchedProject`` construction site feeds to CPM. See the comment on the
    aggregate below for why using ``Task.objects`` here was a correctness bug
    (#3539) rather than a scoping preference.

    Returns the created row, or ``None`` when the capture was deduped.
    """
    from datetime import timedelta

    from django.db.models import Count, Max, Q
    from django.utils import timezone

    from trueppm_api.apps.projects.models import Task, TaskStatus
    from trueppm_api.apps.scheduling.finish_reading import (
        FINISH_READING_FIELDS,
        latest_finish,
        task_finish_at_day_start,
    )
    from trueppm_api.apps.scheduling.models import MonteCarloRun, ProjectForecastSnapshot
    from trueppm_api.apps.scheduling.views import mc_latest_read_floor

    # One aggregate query for the whole-project schedule shape. cpm_finish is the
    # latest task finish; total_float_days is the tightest slack across the project's
    # incomplete leaves (negative = a deadline cannot be met, ADR-1763; #5205 — see
    # _open_leaf_tightest_float for why finished work is left out).
    #
    # The population is Task.committed, NOT Task.objects (#3539). A snapshot must
    # describe the population CPM actually ran on, and every SchedProject
    # construction site schedules Task.committed — BACKLOG rows, EPIC grouping
    # nodes and recurring occurrences are never fed to the engine. Two things go
    # wrong when they are admitted to the aggregate:
    #
    #   1. A task groomed back to BACKLOG keeps whatever early_finish/total_float
    #      it carried when it was last scheduled — _apply_cpm_results only
    #      bulk_updates the rows it scheduled, so nothing ever clears them
    #      (clearing them is a separate decision, tracked in #3578).
    #      That stale value then wins the Max/Min and reports a finish date, or a
    #      slack figure, belonging to work the schedule does not contain. Measured
    #      on dev: a 6-day false project finish, and a project with no float at
    #      all reporting 30 days of it from seven groomed-out stories.
    #   2. cpm_finish feeds notify_project_end_date_shift, which emails the
    #      PM/Owner cohort on a material move. A stale BACKLOG row entering or
    #      leaving the Max moves cpm_finish with no change to any committed work,
    #      so the wrong population does not merely mis-report — it emails owners
    #      that their end date shifted when it did not, and symmetrically hides a
    #      real shift inside that noise.
    #
    # The counts are aggregated over the same population on purpose: they are
    # recorded as "schedule shape at capture time — context for interpreting the
    # forecast", and a task_count drawn from a wider set than cpm_finish makes the
    # snapshot internally incoherent (a trend chart annotating a committed-set
    # finish with a whole-board task count).
    agg = Task.committed.filter(project_id=project_id).aggregate(
        cpm_finish=Max("early_finish"),
        task_count=Count("id"),
        completed=Count("id", filter=Q(status=TaskStatus.COMPLETE)),
    )
    agg["total_float_days"] = _open_leaf_tightest_float(
        Task.committed.filter(project_id=project_id).values_list(
            "wbs_path", "total_float", "actual_finish", "percent_complete"
        )
    )

    latest_mc = (
        MonteCarloRun.objects.filter(
            project_id=project_id, n_simulations__gte=mc_latest_read_floor()
        )
        .order_by("-taken_at")
        .values("p50", "p80", "p95", "n_simulations")
        .first()
    )

    # Which edge of cpm_finish the project ends on (#4178). Only the rows on the
    # finish day decide it, so this reads a handful of rows off the same index the
    # Max just used, and is skipped outright when there is no finish.
    cpm_finish_at_day_start: bool | None = None
    if agg["cpm_finish"] is not None:
        on_finish_day = Task.committed.filter(
            project_id=project_id, early_finish=agg["cpm_finish"]
        ).only("early_finish", "wbs_path", *FINISH_READING_FIELDS)
        reading = latest_finish(
            (t.early_finish, task_finish_at_day_start(t), t.wbs_path) for t in on_finish_day
        )
        cpm_finish_at_day_start = reading is not None and reading[1]

    fields = {
        "cpm_finish": agg["cpm_finish"],
        "cpm_finish_at_day_start": cpm_finish_at_day_start,
        "total_float_days": agg["total_float_days"],
        "mc_p50_finish": latest_mc["p50"] if latest_mc else None,
        "mc_p80_finish": latest_mc["p80"] if latest_mc else None,
        "mc_p95_finish": latest_mc["p95"] if latest_mc else None,
        "mc_iterations": latest_mc["n_simulations"] if latest_mc else None,
        "task_count": agg["task_count"] or 0,
        "completed_task_count": agg["completed"] or 0,
    }

    # Capture-path dedup: no-op if the latest snapshot is within the window AND
    # every tracked field matches. The latest-row read is the idempotency guard.
    latest = (
        ProjectForecastSnapshot.objects.filter(project_id=project_id)
        .order_by("-captured_at")
        .first()
    )
    if latest is not None:
        within_window = (timezone.now() - latest.captured_at) < timedelta(
            seconds=FORECAST_DEDUP_WINDOW_SECONDS
        )
        unchanged = all(getattr(latest, name) == fields[name] for name in _FORECAST_DEDUP_FIELDS)
        if within_window and unchanged:
            return None

    return ProjectForecastSnapshot.objects.create(
        project_id=project_id, triggered_by=trigger, **fields
    )


def notify_project_end_date_shift(snapshot: Any) -> None:
    """Notify the project's PM/Owner cohort when the CPM finish moves by more
    than the project's configurable threshold (#1911, the third #82 schedule-
    notification rule — companion to #1668's dependency-slip / became-critical
    pair, and the ``ProjectForecastSnapshot`` analog of
    ``projects.services.notify_milestone_forecast_shift`` (#861)).

    Compares ``snapshot`` (the just-captured row) against the immediately-prior
    ``ProjectForecastSnapshot`` for the same project. Material shift = the
    absolute day delta between the two ``cpm_finish`` values is strictly
    greater than ``Project.end_date_shift_threshold_days``. The delta is taken
    between the two finishes' positions in working time
    (:func:`~trueppm_api.apps.scheduling.finish_reading.finish_shift_days`), not
    between the shown days: a start-of-day milestone finish on a Monday is the
    same finish as the end of the Friday before it, so a shown day that hops a
    weekend with no working-time move notifies nobody (#4178). A project with no
    prior snapshot (or no cpm_finish on either side) has nothing to compare
    against and is skipped — the first-ever finish is not a "shift".

    Debounce (issue AC) is structural, not a separate guard here: this is
    called once per *newly created* snapshot, and ``capture_forecast_snapshot``
    already no-ops (creates no row) when the forecast is unchanged within
    ``FORECAST_DEDUP_WINDOW_SECONDS`` — so a recompute that doesn't move the
    finish produces no new snapshot and therefore no repeat notification for
    the same shift.

    Role targeting mirrors ``notify_milestone_forecast_shift``: PM/Owner cohort
    is ``role >= Role.ADMIN``, ``is_deleted=False``. The ``is_deleted=False``
    filter is load-bearing for privacy — member removal is a soft delete that
    leaves the row (with its role) intact, so without it a revoked PM would
    keep receiving end-date-shift digests for a project they no longer belong
    to (rbac-check).
    """
    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.notifications.models import NotificationEventType
    from trueppm_api.apps.notifications.services import create_event_notifications
    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.scheduling.calendars import compose_project_calendar
    from trueppm_api.apps.scheduling.finish_reading import finish_shift_days
    from trueppm_api.apps.scheduling.models import ProjectForecastSnapshot

    if snapshot.cpm_finish is None:
        return

    prior = (
        ProjectForecastSnapshot.objects.filter(project_id=snapshot.project_id)
        .exclude(pk=snapshot.pk)
        .order_by("-captured_at")
        .first()
    )
    if prior is None or prior.cpm_finish is None:
        return  # no prior finish to compare against — not a "shift"

    prior_finish = (prior.cpm_finish, prior.cpm_finish_at_day_start)
    new_finish = (snapshot.cpm_finish, snapshot.cpm_finish_at_day_start)
    if new_finish == prior_finish:
        return

    project = (
        Project.objects.filter(pk=snapshot.project_id)
        .select_related("calendar")
        .prefetch_related("calendar__exceptions", "calendar_layers__calendar__exceptions")
        .first()
    )
    if project is None:
        return
    # Measured in working time, not between the shown days (#4178): the end of a
    # Friday and the start of the next Monday are the same finish, so a milestone
    # whose shown day hops a weekend is not a shift and must not email anyone.
    signed_days = finish_shift_days(prior_finish, new_finish, compose_project_calendar(project))
    delta_days = abs(signed_days)
    if delta_days <= project.end_date_shift_threshold_days:
        return

    # rbac-check: recipients are computed server-side from role, never taken from
    # request input or filtered client-side — a plain member can never end up in
    # this list regardless of what the caller passes.
    recipient_ids = list(
        ProjectMembership.objects.filter(
            project_id=snapshot.project_id,
            project__is_deleted=False,
            role__gte=Role.ADMIN,
            is_deleted=False,
        ).values_list("user_id", flat=True)
    )
    if not recipient_ids:
        return

    direction = "pushed out" if signed_days > 0 else "pulled in"
    day_word = "day" if delta_days == 1 else "days"
    subject = f"Project end date shifted — {project.name}"
    body = (
        # "measured in working time": the shown dates below can be further apart
        # than the move (a start-of-day milestone finish on a Monday counts as the
        # end of the Friday before it, #4178), so the body says which one it counts.
        f"The project finish {direction} by {delta_days} {day_word}, measured in "
        f"working time: {prior.cpm_finish.isoformat()} → {snapshot.cpm_finish.isoformat()}."
    )

    project_id_str = str(snapshot.project_id)
    # Deferred like every other event-notification write in this codebase
    # (notify_milestone_forecast_shift, notify_carryover_assignees): on_commit
    # is safe to call even with no active transaction (runs immediately), and
    # protects a future caller that invokes this from inside an open one.
    transaction.on_commit(
        lambda: create_event_notifications(
            event_type=NotificationEventType.PROJECT_END_DATE_SHIFTED,
            recipient_ids=recipient_ids,
            subject=subject,
            body=body,
            project_id=project_id_str,
        )
    )


def safe_capture_forecast_snapshot(project_id: str | uuid.UUID, trigger: str) -> None:
    """Best-effort wrapper around :func:`capture_forecast_snapshot` (ADR-0154 §3).

    Used by the recompute ``on_commit`` hook: a capture failure must never roll
    back or block the CPM write (we are strictly post-commit), and the data is
    fully reconstructable, so any exception is logged and discarded — the daily
    floor task backfills the miss.

    Also fires the project end-date shift notification (#1911) whenever a new
    snapshot is actually captured. Wiring it here — rather than at each of the
    three call sites (recompute, program recompute, daily floor) — is the
    single hook point that covers every trigger uniformly. Wrapped in its own
    try/except so a notification bug can never surface as (or mask) a snapshot
    capture failure.
    """
    try:
        snapshot = capture_forecast_snapshot(project_id, trigger)
    except SoftTimeLimitExceeded:
        # The task-level time limit is not a capture failure — let the sweep stop.
        raise
    except Exception:
        logger.warning("forecast snapshot capture failed for project %s", project_id, exc_info=True)
        return

    if snapshot is not None:
        try:
            notify_project_end_date_shift(snapshot)
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.warning(
                "project end-date shift notification failed for project %s",
                project_id,
                exc_info=True,
            )
