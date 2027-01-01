"""Celery tasks for the scheduling app."""

from __future__ import annotations

import functools
import logging
import operator
import re
import uuid
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import date, timedelta
from typing import Any, NamedTuple, cast

import redis as redis_lib
from celery.exceptions import SoftTimeLimitExceeded
from django.db import OperationalError
from trueppm_scheduler import SchedulerError

from trueppm_api.apps.projects.services import clear_uncommitted_cpm_output, uncommitted_tasks
from trueppm_api.apps.scheduling.finish_reading import (
    FINISH_READING_FIELDS,
    Finish,
    finish_shift_days,
    latest_finish,
    snapshot_summaries_at_day_start,
    summaries_at_day_start,
    task_finish_at_day_start,
    values_finish_at_day_start,
)
from trueppm_api.core.idempotent import idempotent_task

#: An active-baseline finish for one task: ``(baseline_id, finish, at_day_start)``,
#: ``at_day_start`` being ``BaselineTask.finish_at_day_start`` (#4197).
BaselineFinish = tuple[str, date, bool | None]

logger = logging.getLogger(__name__)

# Exceptions that are transient and should trigger Celery's built-in retry.
_RETRIABLE = (ConnectionError, redis_lib.ConnectionError, OperationalError)


def _message_id(task: object) -> str:
    """The id the outbox knows this message by.

    A lock-contention re-queue gets a new Celery id, so the original travels in a
    header (``core.idempotent``).
    """
    request = getattr(task, "request", None)
    headers = getattr(request, "headers", None)
    origin = headers.get("x-origin-task-id") if isinstance(headers, dict) else None
    task_id = origin or getattr(request, "id", None)
    return task_id if isinstance(task_id, str) else ""


def _release_dropped_recalc(task: object, args: tuple[Any, ...]) -> None:
    """A message dropped on lock contention must not leave its row DISPATCHED."""
    from trueppm_api.apps.scheduling.services import release_dropped_schedule_request

    release_dropped_schedule_request(str(args[0]), _message_id(task))


@idempotent_task(
    lock_key_template="schedule_lock:{0}",
    lock_ttl=300,
    on_contention="queue",
    queue_countdown=10,
    max_queue_attempts=5,
    on_drop=_release_dropped_recalc,
    autoretry_for=_RETRIABLE,
    retry_backoff=30,
    retry_backoff_max=300,
    retry_jitter=True,
    max_retries=3,
    soft_time_limit=480,
    time_limit=600,
    acks_late=True,
    reject_on_worker_lost=True,
)
def recalculate_schedule(
    self: object,
    project_id: str,
) -> None:
    """Run CPM on a project and persist the results.

    Idempotency is enforced by the ``@idempotent_task`` decorator which
    acquires a Redis SET NX lock keyed by project_id and auto-extends it
    for long-running schedules. On lock contention the task is re-queued
    with a 10-second countdown (up to 5 attempts).

    Progress is tracked via TaskRunTracker, which persists status to the
    TaskRun model and broadcasts task_run_* WebSocket events. The frontend
    subscribes to these events instead of the old cpm_queued/complete/error
    events (replaced by ADR-0020).

    A full CPM recompute runs on every dispatch: the engine-level incremental
    recompute designed in ADR-0027 is tracked separately under #235 (0.5). The
    earlier API-layer write-back narrowing was removed in #1528 as unreachable
    dead code — no dispatch site ever supplied the changed-task set.

    Args:
        project_id: UUID string of the project to reschedule.
    """
    from trueppm_api.apps.scheduling.services import (
        claim_schedule_request,
        retire_schedule_requests,
    )
    from trueppm_api.apps.taskruns.tracker import TaskRunProjectGone, TaskRunTracker

    # Claimed before any project data is read (see claim_schedule_request).
    claimed_ids = claim_schedule_request(project_id, _message_id(self))
    if not claimed_ids and _request_already_served(self, project_id):
        # layering-ok: the OTel metric sink, a no-op unless telemetry is enabled
        from trueppm_api.apps.observability.otel.metrics import record_recalc_coalesced

        record_recalc_coalesced("run_bailed")
        logger.info(
            "recalculate_schedule: request for project %s already served; skipping", project_id
        )
        return

    # Set once the results are committed and the project is stamped, so a time limit
    # in the follow-up steps is not recorded as a failed recalculation (#4421).
    results_saved = False
    try:
        with TaskRunTracker(
            self,
            project_id=project_id,
            task_name="scheduling.recalculate",
        ) as tracker:
            escalated = _run_schedule(project_id, tracker, claimed_ids)
            if not escalated:
                # Stamp the successful CPM completion so the web Schedule view can show
                # the "recalculating" badge until the first post-import pass lands
                # (#1053). A bulk update avoids a save() + history row + server_version
                # bump for a non-domain timestamp. Inside the tracker, so a client that
                # refetches on ``task_run_completed`` reads the new run's identity.
                from django.utils import timezone

                from trueppm_api.apps.projects.models import Project
                from trueppm_api.apps.scheduling.services import recalculated_version_expr

                Project.objects.filter(pk=project_id).update(
                    recalculated_at=timezone.now(),
                    schedule_failed_at=None,
                    recalculated_version=recalculated_version_expr(),
                )
        if escalated:
            return
        results_saved = True

        from trueppm_api.apps.scheduling.forecast_recompute import notify_if_forecast_stale

        notify_if_forecast_stale(project_id)

        from trueppm_api.apps.scheduling.headline_forecast import note_headline_forecast_kind

        note_headline_forecast_kind(project_id)

        from trueppm_api.apps.projects.commitment_risk import detect_commitment_at_risk

        detect_commitment_at_risk(project_id)

        # Last: the run it queues is measured against the dates and stamp saved above.
        from trueppm_api.apps.scheduling.owed_forecast import queue_owed_forecasts

        queue_owed_forecasts([project_id])
    except TaskRunProjectGone:
        # The project was deleted while this message was queued (or held in the
        # lock-retry loop). Return normally: raising would dead-letter a task
        # that can never succeed, and it is not in autoretry_for (#4751).
        retire_schedule_requests(claimed_ids)
        logger.info("recalculate_schedule: project %s no longer exists; skipping", project_id)
        return
    except SchedulerError as exc:
        # Stored data the scheduler refuses (every SchedulerError is a deterministic
        # verdict on the data, never a transient fault — e.g. an SS/SF link from a summary, which
        # older writes and the structural edits that turn a task into a summary can
        # still leave behind) fails identically on every attempt, so re-raising kills
        # the task, and leaving the outbox row DISPATCHED makes the drain's orphan
        # recovery re-dispatch it every ten minutes forever (a fresh FailedTask and
        # alert each time). TaskRunTracker has already marked the run FAILED and
        # broadcast task_run_failed with the generic WS_FAILURE_MESSAGE (the engine's
        # message stays in the Admin-only error_detail) before we
        # got here; retire the claimed outbox row as DONE (the drain's own "retired" state;
        # DEAD would turn the System Health outbox card CRIT over a data problem),
        # keep the dead-letter row so operators still see it, and end the task
        # cleanly. Only the claimed ids are retired, so a newer row (a fresh edit)
        # is left alone and repairing the edge recovers the schedule on the next write.
        logger.warning(
            "recalculate_schedule: project %s holds input the scheduler refuses: %s",
            project_id,
            exc,
        )
        retire_schedule_requests(claimed_ids)
        _dead_letter_current(self, project_id, exc)
        _mark_schedule_failed(project_id)
        return
    except SoftTimeLimitExceeded:
        if results_saved:
            logger.warning(
                "recalculate_schedule: soft time limit exceeded after the results for "
                "project %s were saved",
                project_id,
            )
            raise
        logger.error(
            "recalculate_schedule: soft time limit exceeded for project %s",
            project_id,
        )
        from django.db import transaction

        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        # Record the failure first, then broadcast cpm_error only after that row
        # commits (#896): clients should not be told a recompute failed unless the
        # dead-letter record actually persisted. Default-arg binding pins the id.
        with transaction.atomic():
            _dead_letter_current(
                self, project_id, SoftTimeLimitExceeded("CPM computation timed out")
            )
            retire_schedule_requests(claimed_ids)
            _mark_schedule_failed(project_id)

            def _broadcast_error(pid: str = project_id) -> None:
                broadcast_board_event(
                    project_id=pid, event_type="cpm_error", payload={"error": "timeout"}
                )

            transaction.on_commit(_broadcast_error)
    except Exception as exc:
        # #5214: a failure that is neither a refusal nor a timeout leaves no dates
        # written, so the marker must go up once no retry is left to repair it. A
        # retriable error with retries remaining is not marked: Celery re-runs it and
        # a success clears the column anyway. Not after the results are saved, where
        # the dates are good and a follow-up step failed. The outbox rows stay
        # DISPATCHED either way (see below).
        if not results_saved and _failure_is_final(self, exc):
            _mark_schedule_failed(project_id)
        raise
    # Any other failure leaves the claimed rows DISPATCHED, deliberately. Only the
    # verdicts above are known to be deterministic. Anything else may be transient
    # even when it is outside _RETRIABLE (an InterfaceError on a closed connection, a
    # redis TimeoutError, a kombu error during a broadcast), so retiring the rows
    # would drop an edit that is never recalculated. Releasing them as a fresh
    # PENDING row instead would let the drain re-run a failure that does recur (a
    # statement timeout on a large project) every 30 s. A DISPATCHED row is served
    # by Celery's next retry, which re-claims it, and otherwise by the drain's
    # orphan sweep, no sooner than RECALC_ORPHAN_AFTER after the last claim. That is
    # the same bound as a crashed worker. The cost is that an edit made after the
    # failure waits for that sweep too, because a DISPATCHED row reads as a run in
    # flight to enqueue_recalculate and to the drain.


def _request_already_served(task: object, project_id: str) -> bool:
    """True when this message's outbox request was consumed by an earlier run.

    Only called when the project has no outstanding row. That alone is not proof:
    a dead-letter requeue and a message that overtakes its writer's commit also
    see none, and must run. So require positive evidence that this message had a
    row — it is a lock-contention re-queue, or a DONE row carries its task id
    (a redelivery of a run that already finished).
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    request = getattr(task, "request", None)
    headers = getattr(request, "headers", None)
    if isinstance(headers, dict) and headers.get("x-requeue-count"):
        return True
    task_id = _message_id(task)
    if not task_id:
        return False
    return ScheduleRequest.objects.filter(
        project_id=project_id,
        status=ScheduleRequestStatus.DONE,
        celery_task_id=task_id,
    ).exists()


@idempotent_task(
    lock_key_template="drain_schedule_queue",
    lock_ttl=60,
    on_contention="skip",
    soft_time_limit=25,
    time_limit=30,
    acks_late=True,
    reject_on_worker_lost=True,
    name="scheduling.drain_schedule_queue",
)
def drain_schedule_queue(self: object) -> None:
    """Dispatch any pending ScheduleRequest outbox rows.

    Runs every 30 seconds via Celery Beat. For each project with a pending
    row, calls recalculate_schedule.delay() and marks the row as dispatched.

    Also recovers orphaned dispatched rows older than 10 minutes — the
    recalculate_schedule soft_time_limit is 480 s (8 min), so 10 min ensures
    any prior task invocation has either completed or timed out before we
    re-dispatch.

    The @idempotent_task singleton lock ensures at most one drain runs at a
    time; on_contention="skip" drops any concurrent trigger rather than
    queuing, because the next Beat tick will cover it.
    """
    _do_drain()


@idempotent_task(
    lock_key_template="purge_old_schedule_requests",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="scheduling.purge_old_schedule_requests",
)
def purge_old_schedule_requests(self: object) -> None:
    """Delete done/dead ScheduleRequest rows older than 7 days.

    Runs nightly at 02:15 UTC via Celery Beat. Keeps the outbox table small
    so index scans on (status, requested_at) stay fast.
    """
    _do_purge()


def _do_drain() -> None:
    """Business logic for drain_schedule_queue — extracted for testability."""
    from django.utils import timezone

    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus
    from trueppm_api.apps.scheduling.services import RECALC_ORPHAN_AFTER

    now = timezone.now()
    orphan_cutoff = now - RECALC_ORPHAN_AFTER

    # Recover orphaned rows: dispatched but not completed within 10 minutes.
    #
    # A blanket flip of every stale dispatched row back to pending is unsafe: if
    # the project already has a pending row (a fresh edit arrived after the row was
    # dispatched but before its task finished/died), resurrecting the dead row
    # creates a *second* pending row and violates the
    # schedule_request_one_pending_per_project partial-unique constraint — which
    # aborts the whole UPDATE, so no orphan is recovered and the drain wedges on
    # every tick (#1693). Because CPM is a full recompute, that existing pending
    # row already supersedes the dead dispatched one, so retire the dead row as
    # done rather than resurrecting it. Only stale dispatched rows with no
    # coexisting pending row are flipped back to pending for re-dispatch.
    projects_with_pending = set(
        ScheduleRequest.objects.filter(status=ScheduleRequestStatus.PENDING).values_list(
            "project_id", flat=True
        )
    )
    stale_dispatched = ScheduleRequest.objects.filter(
        status=ScheduleRequestStatus.DISPATCHED,
        dispatched_at__lt=orphan_cutoff,
    )
    superseded = stale_dispatched.filter(project_id__in=projects_with_pending).update(
        status=ScheduleRequestStatus.DONE
    )
    recovered = stale_dispatched.exclude(project_id__in=projects_with_pending).update(
        status=ScheduleRequestStatus.PENDING, celery_task_id=""
    )
    if recovered:
        logger.warning("drain_schedule_queue: recovered %d orphaned dispatched row(s)", recovered)
    if superseded:
        logger.warning(
            "drain_schedule_queue: retired %d stale dispatched row(s) superseded by a pending row",
            superseded,
        )

    # Dispatch all currently pending rows (one Celery task per project). A project
    # with a DISPATCHED row has a run in flight: its pending row waits for a later
    # tick (orphan recovery above bounds that wait), because dispatching it now only
    # adds a message that contends on the lock, and the DISPATCHED transition below
    # would violate schedule_request_one_dispatched_per_project (#4095).
    pending = list(
        ScheduleRequest.objects.filter(status=ScheduleRequestStatus.PENDING).exclude(
            project_id__in=ScheduleRequest.objects.filter(
                status=ScheduleRequestStatus.DISPATCHED
            ).values("project_id")
        )
    )
    dispatched = 0
    for req in pending:
        try:
            result = recalculate_schedule.delay(str(req.project_id))
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.warning(
                "drain_schedule_queue: broker unavailable — project %s stays pending",
                req.project_id,
            )
            continue
        # Conditional update: only flip to dispatched if it's still pending
        # (guards against a concurrent on_commit _enqueue_recalculate call).
        ScheduleRequest.objects.filter(id=req.id, status=ScheduleRequestStatus.PENDING).update(
            status=ScheduleRequestStatus.DISPATCHED,
            celery_task_id=result.id,
            dispatched_at=now,
        )
        dispatched += 1

    if dispatched or recovered:
        logger.info("drain_schedule_queue: dispatched=%d recovered=%d", dispatched, recovered)


def _do_purge() -> None:
    """Business logic for purge_old_schedule_requests — extracted for testability."""
    from django.utils import timezone

    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    cutoff = timezone.now() - timedelta(days=7)
    deleted, _ = ScheduleRequest.objects.filter(
        status__in=[ScheduleRequestStatus.DONE, ScheduleRequestStatus.DEAD],
        requested_at__lt=cutoff,
    ).delete()
    logger.info("purge_old_schedule_requests: deleted %d row(s)", deleted)


@idempotent_task(
    lock_key_template="purge_resolved_slip_conflicts",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="scheduling.purge_resolved_slip_conflicts",
)
def purge_resolved_slip_conflicts(self: object) -> None:
    """Delete cross-project slip conflicts 90 days past resolution (ADR-0120 D4).

    Runs nightly at 02:25 UTC. Removes ``CrossProjectSlipConflict`` rows whose
    acknowledgment or auto-resolution is older than 90 days; unresolved and
    unacknowledged rows are kept indefinitely (they are still live conflicts).
    Idempotent: a re-run deletes nothing new.
    """
    _do_purge_resolved_slip_conflicts()


def _do_purge_resolved_slip_conflicts() -> None:
    """Business logic for purge_resolved_slip_conflicts — extracted for testability."""
    from django.db.models import Q
    from django.utils import timezone

    from trueppm_api.apps.projects.models import CrossProjectSlipConflict

    cutoff = timezone.now() - timedelta(days=90)
    deleted, _ = CrossProjectSlipConflict.objects.filter(
        Q(acknowledged_at__lt=cutoff) | Q(resolved_at__lt=cutoff)
    ).delete()
    if deleted:
        logger.info("purge_resolved_slip_conflicts: deleted %d row(s)", deleted)


@idempotent_task(
    lock_key_template="purge_old_monte_carlo_runs",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="scheduling.purge_old_monte_carlo_runs",
)
def purge_old_monte_carlo_runs(self: object) -> None:
    """Trim project Monte Carlo run history to the newest cap per project.

    Runs nightly at 02:20 UTC via Celery Beat. Keeps the most recent N
    ``MonteCarloRun`` rows per project, where N is the per-workspace-effective
    retention cap (ADR-0144, #1232) — no longer the global constant — so
    forecast-drift history stays bounded. No-ops for a project whose effective cap
    is ``None`` (Enterprise unlimited). Idempotent: rank-based delete is safe to run
    repeatedly.
    """
    _do_monte_carlo_run_purge()


@idempotent_task(
    # Keyed on the TaskRun id (the first arg): acks_late redelivers a message whose
    # worker died, and the same run must not be simulated twice at once. Distinct
    # runs of one project are NOT serialized — the per-user throttle bounds them.
    lock_key_template="monte_carlo_run:{0}",
    lock_ttl=330,
    on_contention="skip",
    # Above MC_WALL_CLOCK_BUDGET_SECONDS, which stops the engine cooperatively and
    # surfaces as a clean simulation_time_exceeded refusal; these limits only catch
    # a worker the budget could not reach.
    soft_time_limit=300,
    time_limit=330,
    acks_late=True,
    reject_on_worker_lost=True,
    name="scheduling.run_monte_carlo_simulation",
)
def run_monte_carlo_simulation(
    self: object,
    task_run_id: str,
    project_id: str,
    *,
    n_simulations: int,
    n_explicit: bool,
    user_id: Any,
    persist: bool,
) -> dict[str, Any] | None:
    """Run a queued Monte Carlo simulation for ``POST /projects/{id}/monte-carlo/``.

    Moved off the request thread by #2273 (ADR-1430). Adopts the ``PENDING`` TaskRun
    the request created, so the id the client is polling is the one that finishes.
    A refusal the endpoint used to return synchronously (cycle, cell cap, busy slot,
    wall-clock budget) becomes a FAILED run whose ``result_summary`` is that body plus
    ``status_code`` — readable by every member, unlike ``error_detail``. No retry: a
    forecast is a re-runnable read, and the user's next click is the recovery.

    Args:
        task_run_id: The request-created TaskRun to adopt.
        project_id: UUID string of the project to simulate.
        n_simulations: Requested run count (the default when ``n_explicit`` is false).
        n_explicit: Whether the caller sent ``n_simulations``.
        user_id: The requesting user's PK, for the attributed history row.
        persist: Whether to append an attributed ``MonteCarloRun`` (Scheduler+).
    """
    return execute_monte_carlo_task_run(
        self,
        task_run_id,
        project_id,
        n_simulations=n_simulations,
        n_explicit=n_explicit,
        user_id=user_id,
        persist=persist,
    )


def execute_monte_carlo_task_run(
    celery_task: Any,
    task_run_id: str,
    project_id: str,
    *,
    n_simulations: int,
    n_explicit: bool,
    user_id: Any,
    persist: bool,
) -> dict[str, Any] | None:
    """Business logic for run_monte_carlo_simulation — extracted for testability.

    Separate from the task so a test can run a queued simulation in place without
    the ``@idempotent_task`` Valkey lock; ``celery_task`` only needs ``request.id``
    and ``name`` for the tracker.
    """
    from django.contrib.auth import get_user_model
    from rest_framework.response import Response

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.scheduling.views import (
        MC_TASK_NAME,
        _qualified_risk_drivers,
        _qualified_targets,
        mc_worker_authorization,
        simulate_and_record_monte_carlo,
    )
    from trueppm_api.apps.taskruns.tracker import (
        ProjectGoneGuard,
        TaskRunAlreadySettled,
        TaskRunRefused,
        TaskRunTracker,
    )

    user = get_user_model().objects.filter(pk=user_id).first() if user_id else None
    guard = ProjectGoneGuard(MC_TASK_NAME, project_id)
    # Stays None when the tracker suppresses a TaskCancelled raised in the body.
    summary: dict[str, Any] | None = None
    try:
        with (
            guard,
            TaskRunTracker(
                celery_task,
                project_id=project_id,
                task_name=MC_TASK_NAME,
                initiated_by_id=user_id,
                task_run_id=task_run_id,
            ) as tracker,
        ):
            # Honors a cancel requested while the run was still PENDING: the engine
            # is one uninterruptible call, so this is the only point it is checked.
            tracker.update(0, "Starting simulation")
            # The archived freeze and membership were checked when the run was
            # queued; re-check them now, because the worker is what writes.
            authorization = mc_worker_authorization(project_id, user_id, persist)
            if isinstance(authorization, Response):
                raise TaskRunRefused(
                    {**(authorization.data or {}), "status_code": authorization.status_code}
                )
            result = simulate_and_record_monte_carlo(
                project_id,
                n_simulations=n_simulations,
                n_explicit=n_explicit,
                user=user,
                persist=authorization and user is not None,
            )
            if isinstance(result, Response):
                raise TaskRunRefused({**(result.data or {}), "status_code": result.status_code})
            summary = {
                "run_id": result.get("run_id"),
                "n_simulations": result.get("n_simulations"),
                "last_run_at": result.get("last_run_at"),
                "stored_as_latest": result.get("stored_as_latest", False),
            }
            if not summary["stored_as_latest"]:
                # A run that did not become the shared latest forecast (caller below
                # Scheduler, or fewer runs than MC_LATEST_MIN_RUNS) has no other
                # place to be read from, so the caller's own result rides the run.
                run_project = Project.objects.only("id", "code").get(pk=project_id)
                summary["result"] = {
                    **result,
                    **_qualified_risk_drivers(run_project, result),
                    "targets": _qualified_targets(run_project, result.get("targets", [])),
                }
            tracker.set_result(summary)
    except TaskRunRefused:
        # Already recorded on the run by the tracker; a refusal is an answer, not
        # a worker fault, so it must not reach Celery's failure handling.
        return None
    except TaskRunAlreadySettled:
        # A redelivery of a run that already finished (or was cancelled while
        # queued): the row is terminal and must stay as it is.
        logger.info("monte carlo: task run %s already settled; skipping", task_run_id)
        return None
    if guard.triggered:
        return None
    return summary


def _do_monte_carlo_run_purge() -> None:
    """Business logic for purge_old_monte_carlo_runs — extracted for testability.

    Each project's retention cap is resolved per-workspace-effective (ADR-0144,
    #1232) via ``resolve_effective_mc_history`` rather than the global
    ``MC_HISTORY_CAP`` constant — a workspace/program/project may raise or lower it
    (clamped to MC_HISTORY_HARD_CAP in the resolver). For each project exceeding its
    own cap, delete every run older than its cap-th most recent. The candidate set
    is the projects whose total run count exceeds the global hard cap floor, so the
    common case (projects under the cap) does no delete work; the per-project cap is
    then applied exactly. A project whose effective cap is None (Enterprise
    unlimited) is skipped.
    """
    from django.db.models import Count

    from trueppm_api.apps.scheduling.forecast_history_settings import resolve_effective_mc_history
    from trueppm_api.apps.scheduling.models import MonteCarloRun

    # Candidate projects: any with more than one run. We can't pre-filter by a single
    # global cap because each project's effective cap may differ; resolving per
    # project below is bounded by the (small) set of projects that actually have
    # history.
    project_ids = (
        MonteCarloRun.objects.values("project_id")
        .annotate(n=Count("id"))
        .filter(n__gt=1)
        .values_list("project_id", flat=True)
    )

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.workspace.models import Workspace

    # Load the workspace singleton once and thread it through every per-project
    # resolve. Workspace.load() is a get_or_create round-trip (not memoized), so
    # passing it in avoids a redundant workspace query per candidate project.
    workspace = Workspace.load()

    total_deleted = 0
    for project_id in list(project_ids):
        project = Project.objects.filter(pk=project_id).select_related("program").first()
        if project is None:
            continue
        cap: int | None = resolve_effective_mc_history(
            project, "mc_history_retention_cap", workspace=workspace
        )
        if cap is None:
            continue  # Enterprise unlimited: nothing to purge for this project.
        # Find the taken_at of the cap-th most recent run; everything strictly
        # older is surplus. Ordered by -taken_at so [cap - 1] is the boundary row.
        boundary = list(
            MonteCarloRun.objects.filter(project_id=project_id)
            .order_by("-taken_at")
            .values_list("taken_at", flat=True)[cap - 1 : cap]
        )
        if not boundary:
            continue
        deleted, _ = MonteCarloRun.objects.filter(
            project_id=project_id, taken_at__lt=boundary[0]
        ).delete()
        total_deleted += deleted

    if total_deleted:
        logger.info("purge_old_monte_carlo_runs: deleted %d row(s)", total_deleted)


@idempotent_task(
    lock_key_template="capture_daily_forecast_floor",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=110,
    time_limit=150,
    acks_late=True,
    reject_on_worker_lost=True,
    name="scheduling.capture_daily_forecast_floor",
)
def capture_daily_forecast_floor(self: object) -> None:
    """Guarantee ≥1 forecast snapshot per active project per day (ADR-0154, #388).

    Runs nightly at 00:30 UTC via Celery Beat. Captures a ``scheduled`` snapshot
    for every non-deleted, non-archived project that has no snapshot in the last
    24 h — covering quiet days with no recompute, and acting as the durability
    backstop that backfills any ``recompute`` capture missed by a broker blip or a
    worker death between commit and on_commit. Idempotent: a project already
    covered in the window is skipped.
    """
    _do_daily_forecast_floor()


def _do_daily_forecast_floor() -> None:
    """Business logic for capture_daily_forecast_floor — extracted for testability."""
    from django.utils import timezone

    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.scheduling.models import ForecastSnapshotTrigger, ProjectForecastSnapshot
    from trueppm_api.apps.scheduling.services import safe_capture_forecast_snapshot
    from trueppm_api.core.sweep_cursor import clear_cursor, rotate_after_cursor, save_cursor

    cutoff = timezone.now() - timedelta(hours=24)
    # Projects already covered in the window — skip them with a single query rather
    # than letting the capture-path dedup absorb each one (dedup only skips when the
    # forecast is *unchanged*; the floor's intent is one row/day regardless).
    covered = set(
        ProjectForecastSnapshot.objects.filter(captured_at__gte=cutoff)
        .values_list("project_id", flat=True)
        .distinct()
    )
    # Drafts are excluded (#2962/#3128). Two reasons, and the second is the one on
    # the exclusion list: a forecast history for a plan nobody has committed to is
    # noise by construction (the dates move because the plan is still being
    # written), and every captured snapshot whose end date moved fires
    # ``notify_project_end_date_shift`` at each ADMIN — a daily "your end date
    # slipped" for a schedule the author is in the middle of typing. The commit
    # moment captures baseline v1, which is where a draft's history should start.
    # Resume cursor (#4420): a truncated run saves its last passed project so the
    # next run starts after it and wraps, rather than starving the same tail.
    project_ids = rotate_after_cursor(
        "capture_daily_forecast_floor",
        list(
            visible_projects(Project.objects.filter(is_deleted=False, is_archived=False))
            .order_by("id")
            .values_list("id", flat=True)
        ),
        lambda pid: pid,
    )
    captured = 0
    for index, project_id in enumerate(project_ids):
        if project_id in covered:
            continue
        try:
            safe_capture_forecast_snapshot(project_id, ForecastSnapshotTrigger.SCHEDULED)
        except SoftTimeLimitExceeded:
            unreached = [pid for pid in project_ids[index:] if pid not in covered]
            logger.warning(
                "capture_daily_forecast_floor: soft time limit exceeded; %d project(s) "
                "not processed (first: %s)",
                len(unreached),
                ", ".join(str(pid) for pid in unreached[:20]),
            )
            if index:
                save_cursor("capture_daily_forecast_floor", project_ids[index - 1])
            raise
        captured += 1
    clear_cursor("capture_daily_forecast_floor")
    if captured:
        logger.info("capture_daily_forecast_floor: captured %d snapshot(s)", captured)


@idempotent_task(
    lock_key_template="prune_forecast_snapshots",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=110,
    time_limit=150,
    acks_late=True,
    reject_on_worker_lost=True,
    name="scheduling.prune_forecast_snapshots",
)
def prune_forecast_snapshots(self: object) -> None:
    """Apply the tiered retention curve to project forecast snapshots (ADR-0154, #388).

    Runs nightly at 04:15 UTC via Celery Beat. Per ``settings.FORECAST_SNAPSHOT_RETENTION``:
    keep all rows younger than ``daily_days`` (default 90); keep one-per-ISO-week up
    to ``weekly_days`` (default 365); keep one-per-calendar-month beyond that (kept
    forever). The same logic is exposed as the ``prune_forecast_snapshots`` management
    command. Idempotent: re-running deletes nothing new.
    """
    _do_prune_forecast_snapshots()


def _snapshot_ids_to_keep(rows: Any, daily_cutoff: Any, weekly_cutoff: Any) -> set[uuid.UUID]:
    """Pick the representative snapshot id to retain in each retention bucket.

    ``rows`` are ``(id, captured_at)`` pairs ordered newest-first, so the first
    row seen in each ISO-week / calendar-month bucket is the freshest and wins.
    Every row inside the recent (daily) tier is kept.
    """
    keep: set[uuid.UUID] = set()
    seen_weeks: set[tuple[int, int]] = set()
    seen_months: set[tuple[int, int]] = set()
    for row_id, captured_at in rows:
        if captured_at >= daily_cutoff:
            keep.add(row_id)  # Recent tier: keep every row.
        elif captured_at >= weekly_cutoff:
            iso = captured_at.isocalendar()
            key = (iso[0], iso[1])
            if key not in seen_weeks:
                seen_weeks.add(key)
                keep.add(row_id)  # Newest row in this ISO week.
        else:
            key = (captured_at.year, captured_at.month)
            if key not in seen_months:
                seen_months.add(key)
                keep.add(row_id)  # Newest row in this calendar month.
    return keep


def _do_prune_forecast_snapshots() -> int:
    """Business logic for prune_forecast_snapshots — extracted for testability.

    Returns the number of rows deleted. Scans each project's snapshots newest-first
    and keeps the first (newest) row in each retention bucket, so the freshest
    representative per day/week/month survives.
    """
    from django.conf import settings
    from django.utils import timezone

    from trueppm_api.apps.scheduling.models import ProjectForecastSnapshot

    policy = getattr(settings, "FORECAST_SNAPSHOT_RETENTION", {})
    daily_days = int(policy.get("daily_days", 90))
    weekly_days = int(policy.get("weekly_days", 365))

    now = timezone.now()
    daily_cutoff = now - timedelta(days=daily_days)
    weekly_cutoff = now - timedelta(days=weekly_days)

    project_ids = ProjectForecastSnapshot.objects.values_list("project_id", flat=True).distinct()

    total_deleted = 0
    for project_id in list(project_ids):
        rows = (
            ProjectForecastSnapshot.objects.filter(project_id=project_id)
            .order_by("-captured_at")
            .values_list("id", "captured_at")
        )
        keep = _snapshot_ids_to_keep(rows, daily_cutoff, weekly_cutoff)

        deleted, _ = (
            ProjectForecastSnapshot.objects.filter(project_id=project_id)
            .exclude(id__in=keep)
            .delete()
        )
        total_deleted += deleted

    if total_deleted:
        logger.info("prune_forecast_snapshots: deleted %d row(s)", total_deleted)
    return total_deleted


def _failure_is_final(task: object, exc: BaseException) -> bool:
    """True when no further automatic attempt will repair ``exc`` (#5214).

    Errors in ``_RETRIABLE`` are re-run by Celery until ``max_retries`` is spent;
    anything else is not retried at all, so the first occurrence is final.
    """
    if not isinstance(exc, _RETRIABLE):
        return True
    retries = getattr(getattr(task, "request", None), "retries", 0) or 0
    max_retries = getattr(task, "max_retries", 0)
    # Celery reads ``max_retries = None`` as "retry forever": never final.
    return max_retries is not None and retries >= max_retries


def _mark_program_members_failed(program_id: str, run_started: Any) -> None:
    """Mark every member the program pass did not stamp, after a timeout or exhausted
    retries (#5214).

    The pass stamps ``recalculated_at`` on every member in the same write that
    clears the marker, so a member still older than ``run_started`` was not
    recomputed by this run. That keeps a time limit that fires in a follow-up step,
    after the results were saved, from marking good dates as failed.
    """
    from django.db.models import Q
    from django.utils import timezone

    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import Project

    members = visible_projects(Project.objects.filter(program_id=program_id, is_deleted=False))
    _best_effort_mark(
        lambda: (
            Project.objects.filter(pk__in=members.values("pk"))
            .filter(Q(recalculated_at__isnull=True) | Q(recalculated_at__lt=run_started))
            .update(schedule_failed_at=timezone.now())
        ),
        f"program {program_id}",
    )


def _mark_schedule_failed(project_id: str) -> None:
    """Record on the project that its stored dates were not recomputed (#5186).

    The transient ``task_run_failed`` / ``cpm_error`` broadcast reaches only the
    clients connected at that moment; this column is what every later reader, of any
    role, sees until a recalculation succeeds and clears it. A bulk ``.update()``
    like ``recalculated_at``: bookkeeping, not a domain write, so no history row and
    no sync bump. Deliberately carries no reason — the engine's message names tasks
    and stays in the Admin-only ``FailedTask.error_detail``.
    """
    from django.utils import timezone

    from trueppm_api.apps.projects.models import Project

    _best_effort_mark(
        lambda: Project.objects.filter(pk=project_id).update(schedule_failed_at=timezone.now()),
        f"project {project_id}",
    )


def _best_effort_mark(write: Any, what: str) -> None:
    """Run a marker write without letting its failure replace the original error.

    The marker is only written from an error handler. If the original failure was a
    dead DB connection, this write raises too, and a second exception would mask the
    first in both the traceback and the ``FailedTask`` record. A savepoint keeps a
    failed statement from poisoning an enclosing atomic block.
    """
    from django.db import transaction

    try:
        with transaction.atomic():
            write()
    except Exception:
        logger.warning("could not record schedule_failed_at for %s", what, exc_info=True)


def _dead_letter_current(task: object, project_id: str, exc: BaseException) -> None:
    """Write a FailedTask record for the current task invocation."""
    from trueppm_api.apps.scheduling.deadletter import record_failed_task

    request = task.request  # type: ignore[attr-defined]
    record_failed_task(
        task_name=getattr(task, "name", "unknown"),
        task_id=request.id or "unknown",
        args=[project_id],
        kwargs={},
        exception=exc,
        project_id=project_id,
    )


_WRITEBACK_BATCH_SIZE = 500
"""Rows per ``bulk_update`` statement when persisting CPM results (#1529).

On PostgreSQL Django's ``bulk_batch_size`` defaults to ``len(objs)``, so an
unbatched write collapses every task into a single UPDATE built from per-field
``CASE WHEN pk=… THEN …`` chains (~17 params/row → ~85K interpolated values at 5K
tasks). psycopg3's client-side binding keeps this under the 65,535 protocol
ceiling, but the multi-MB SQL string is slow to build, parse, and plan and lands
on the <500 ms schedule-trigger budget. Batching bounds each statement's size
without changing the result — the whole writeback still runs in one transaction."""


def _bulk_update_in_batches(manager: Any, objs: Sequence[Any], fields: Sequence[str]) -> None:
    """``manager.bulk_update`` one :data:`_WRITEBACK_BATCH_SIZE` chunk at a time (#3831).

    ``batch_size`` alone bounds each *statement*, not the memory used to build them:
    Django's ``bulk_update`` builds the ``Case``/``When``/``Value`` tree for every
    batch up front and only then executes them in a loop. At 9 fields that tree is
    the recalc's largest single allocation, about 11 KiB per written row measured
    with ``tracemalloc``. That was more than half the traced peak of a first-ever
    pass, and it grows with the row count while every other holder is already
    resident. Calling ``bulk_update`` per chunk emits the same UPDATE statements, in
    the same order, inside the caller's transaction, and keeps only one chunk's tree
    alive at a time.
    """
    fields = list(fields)
    for i in range(0, len(objs), _WRITEBACK_BATCH_SIZE):
        manager.bulk_update(
            objs[i : i + _WRITEBACK_BATCH_SIZE], fields, batch_size=_WRITEBACK_BATCH_SIZE
        )


CPM_DELTA_BROADCAST_CAP = 500
"""Max moved-task count to ship as per-task ``task_dates_updated`` deltas (ADR-0091).

Above this the WS frame grows large enough that a client-side full re-fetch is cheaper
than splicing, so we emit a ``truncated`` signal instead and let the client invalidate.
A full delta row serializes to ≈325 bytes (≈264 before ``scheduled_start`` and
``milestone_at_day_end`` joined it), so a 500-row payload is ≈160 KB.

The cap counts the *moved* set, not the write-back set (#2573). A recalc always
re-assigns every engine-returned row, so counting the write-back set put every
project above ~500 tasks permanently into the truncated branch and made ADR-0091's
splice path unreachable at the documented envelope.

Sized against the moved subset the truncated branch is reachable only when the recalc
genuinely moved that many rows. The backward pass seeds every task's late dates from
the project finish, so **any edit that shifts the project finish moves the whole
network's late dates and floats** even though few bars move. Above this cap the delta
is therefore split (ADR-0091 amendment, #2598): this cap then counts only the
*bar-moving* rows (:data:`_CPM_BAR_FIELDS`), which ship in full, and the rows whose
only change is late dates / float ride the compact ``float_tasks`` array under
:data:`CPM_FLOAT_DELTA_BROADCAST_CAP`. ``truncated`` is reached only when more than
this many *bars* moved — a first-ever pass, a calendar change, a project-start shift.
"""

CPM_FLOAT_DELTA_BROADCAST_CAP = 5000
"""Max float-only rows to ship in a split delta's compact ``float_tasks`` array (#2598).

A float-only row is ``[id, late_start, late_finish, total_float, free_float]`` —
≈77 bytes against a full row's ≈325 — so 5,000 rows is ≈385 KB, the documented
5,000-task envelope. A full re-fetch of that project is ten 500-row pages of full task
rows (several MB per client), so even at the cap the compact array is the cheaper wire.
Above it the split delta sets ``float_truncated`` instead: the bar rows still splice
(and still carry the previous value the reforecast panel needs, #3158), and the client
re-fetches only to refresh float.
"""


# Per-task schedule-shift activity events (ADR-0207, #1604). The CPM writeback
# persists only the history-excluded early_*/late_* fields via bulk_update, so a
# recompute leaves no per-task audit row; these helpers emit one instead.
def _active_baseline_finishes(project_ids: list[Any]) -> dict[str, BaselineFinish]:
    """Return ``{task_id: (baseline_id, baseline_finish, at_day_start)}`` per active baseline.

    One entry per snapshotted task with a non-null finish, drawn from the single
    active baseline per project (enforced by a DB unique constraint). Two indexed
    queries; empty and cheap when no project in ``project_ids`` has an active
    baseline, so the drift check adds no cost to the common no-baseline recalc.
    ``at_day_start`` is ``BaselineTask.finish_at_day_start`` (#4197) — which edge
    of the day the baselined finish sat on, ``None`` for a row captured before
    that was recorded.
    """
    from trueppm_api.apps.projects.models import Baseline, BaselineTask

    baseline_ids = list(
        Baseline.objects.filter(
            project_id__in=project_ids, is_active=True, is_deleted=False
        ).values_list("id", flat=True)
    )
    if not baseline_ids:
        return {}
    finishes: dict[str, BaselineFinish] = {}
    for row in BaselineTask.objects.filter(
        baseline_id__in=baseline_ids, finish__isnull=False
    ).values("task_id", "finish", "finish_at_day_start", "baseline_id"):
        finish = row["finish"]
        if finish is None:  # narrows the nullable DateField for mypy; excluded by the filter
            continue
        finishes[str(row["task_id"])] = (
            str(row["baseline_id"]),
            finish,
            row["finish_at_day_start"],
        )
    return finishes


def _iso_or_none(value: Any) -> str | None:
    return value.isoformat() if value is not None else None


def _cpm_early_dates_changed(old: tuple[Any, Any, Any, Any], t: Any) -> bool:
    """True when a task's early start or finish moved (#4295).

    Late dates are deliberately excluded: the backward pass seeds every late date
    from the project finish, so one critical-path duration edit re-anchors them
    across the whole network (#2598) while no bar a user can see has moved. Counting
    that churn wrote ~N activity rows per edit.
    """
    old_es, old_ef, _old_ls, _old_lf = old
    return bool(old_es != t.early_start or old_ef != t.early_finish)


CPM_ACTIVITY_EVENT_CAP = 500
"""Most ``cpm_recalculated`` rows written per project per recalc (#4295).

The per-project ``recalc_moved_count`` on each row carries the true number of moved
tasks, so a capped recalc still reports its full scale; only the per-task rows past
the cap are dropped.
"""


def _recalc_project_aggregates(
    tasks_to_update: list[Any],
    old_dates: dict[str, tuple[Any, Any, Any, Any]],
    old_day_end: Mapping[str, bool] | None = None,
) -> tuple[dict[Any, int], dict[Any, Finish], dict[Any, Finish]]:
    """Per-project recalc summary denormalized onto every ``cpm_recalculated`` row (#1948).

    Returns ``(moved_by_project, new_finish_by_project, prior_finish_by_project)``,
    each finish a ``(day, at_day_start)`` pair (:mod:`.finish_reading`, #4178) so
    the delta can be measured in working time. ``old_day_end`` is each task's
    ``milestone_at_day_end`` before the writeback overwrote it; a task missing
    from it is read with its current flag. The reading depends on nothing else
    (:func:`.finish_reading.task_finish_at_day_start` reads no actuals since
    #4433), so the prior reading is exact.

    WHY grouped strictly per ``project_id`` and not globally: this feeds a helper
    shared by the program-scoped writeback, where ``tasks_to_update`` spans several
    member projects in one call. A single program-wide count stamped onto every row
    would leak one project's schedule scope onto another project's activity row and
    violate the OSS project-isolation boundary (enterprise-check constraint #1) — so
    each row carries only *its own* project's aggregate.
    """
    moved_by_project: dict[Any, int] = {}
    new_rows: dict[Any, list[tuple[Any, bool, Any]]] = {}
    prior_rows: dict[Any, list[tuple[Any, bool, Any]]] = {}
    for t in tasks_to_update:
        pid = t.project_id
        wbs_path = getattr(t, "wbs_path", None)
        # New finish: latest early_finish across every task in this project,
        # moved or not (an unmoved late task still defines where finish sits).
        new_rows.setdefault(pid, []).append((t.early_finish, task_finish_at_day_start(t), wbs_path))
        task_key = str(t.id)
        old = old_dates.get(task_key)
        if old is None:
            continue
        prior_day_end = old_day_end.get(task_key) if old_day_end is not None else None
        prior_rows.setdefault(pid, []).append(
            (
                old[1],
                task_finish_at_day_start(t, milestone_at_day_end=prior_day_end),
                wbs_path,
            )
        )
        if _cpm_early_dates_changed(old, t):
            moved_by_project[pid] = moved_by_project.get(pid, 0) + 1
    new_finish_by_project = {
        pid: f for pid, rows in new_rows.items() if (f := latest_finish(rows)) is not None
    }
    prior_finish_by_project = {
        pid: f for pid, rows in prior_rows.items() if (f := latest_finish(rows)) is not None
    }
    return moved_by_project, new_finish_by_project, prior_finish_by_project


def _cpm_recalculated_event(
    t: Any,
    old: tuple[Any, Any, Any, Any],
    moved_by_project: dict[Any, int],
    new_finish_by_project: dict[Any, Finish],
    prior_finish_by_project: dict[Any, Finish],
    calendars: Mapping[str, Any] | None = None,
) -> Any:
    """Build a ``cpm_recalculated`` activity row for a task whose CPM dates moved.

    ``recalc_finish_delta_days`` is measured in working time on the project's own
    calendar (:func:`.finish_reading.finish_shift_days`, #4178): a finish whose
    shown day hops a weekend without moving in working time reports 0, not 3.
    With no calendar for the project it falls back to the shown-day difference.
    """
    from trueppm_api.apps.projects.models import TaskActivityEvent

    old_es, old_ef, old_ls, old_lf = old
    new_f = new_finish_by_project.get(t.project_id)
    prior_f = prior_finish_by_project.get(t.project_id)
    # Signed day delta of the project finish (+ = slip later, - = pulled in).
    # None when either side is missing — most importantly the first-ever recalc,
    # where no prior early_finish exists for any task.
    cal = calendars.get(str(t.project_id)) if calendars is not None else None
    delta = (
        finish_shift_days(prior_f, new_f, cal)
        if new_f is not None and prior_f is not None
        else None
    )
    return TaskActivityEvent(
        task_id=t.id,
        actor=None,
        event_type="cpm_recalculated",
        detail={
            "early_start": {"from": _iso_or_none(old_es), "to": _iso_or_none(t.early_start)},
            "early_finish": {"from": _iso_or_none(old_ef), "to": _iso_or_none(t.early_finish)},
            "late_start": {"from": _iso_or_none(old_ls), "to": _iso_or_none(t.late_start)},
            "late_finish": {"from": _iso_or_none(old_lf), "to": _iso_or_none(t.late_finish)},
            "total_float": t.total_float,
            "is_critical": t.is_critical,
            # Per-project recalc summary (#1948) — see _recalc_project_aggregates.
            "recalc_moved_count": moved_by_project.get(t.project_id, 0),
            "recalc_finish": _iso_or_none(new_f[0] if new_f is not None else None),
            "recalc_finish_delta_days": delta,
        },
    )


def _baseline_drift_event(
    t: Any,
    old_ef: Any,
    baseline: BaselineFinish,
    *,
    prior_day_end: bool | None = None,
    calendar: Any | None = None,
    prior_summary_at_start: bool = False,
    new_summary_at_start: bool = False,
) -> Any | None:
    """Build a ``baseline_drift_detected`` row, but only on the transition *into* drift.

    Emitted only when a task was within its baseline finish and is now past it, so a
    persistently-drifted task does not re-fire every recalc. Returns ``None`` otherwise.

    Drift is measured in working time (:func:`.finish_reading.finish_shift_days`,
    #4197), not by the shown day: a start-of-day milestone whose shown day hops a
    weekend relative to its baseline — the end of Friday against the start of the
    next Monday — has not drifted, and ``drift_days`` stays a calendar-day count.
    ``prior_day_end`` is the task's ``milestone_at_day_end`` before this pass
    overwrote it (``None`` reads the current flag); ``calendar`` is the project's
    composed scheduler calendar, and without one the comparison falls back to the
    shown-day difference. ``prior_summary_at_start`` and ``new_summary_at_start`` say
    a phase's finish was, or is, the start of its day; its own row cannot (#5442).
    """
    baseline_id, baseline_finish, baseline_at_start = baseline
    base: Finish = (baseline_finish, baseline_at_start)

    def drift(finish: Any, at_start: bool) -> int | None:
        if finish is None:
            return None
        return finish_shift_days(base, (finish, at_start), calendar)

    old_drift = drift(
        old_ef,
        prior_summary_at_start or task_finish_at_day_start(t, milestone_at_day_end=prior_day_end),
    )
    new_drift = drift(t.early_finish, new_summary_at_start or task_finish_at_day_start(t))
    was_drifted = old_drift is not None and old_drift > 0
    is_drifted = new_drift is not None and new_drift > 0
    if not (is_drifted and not was_drifted):
        return None

    from trueppm_api.apps.projects.models import TaskActivityEvent

    return TaskActivityEvent(
        task_id=t.id,
        actor=None,
        event_type="baseline_drift_detected",
        detail={
            "baseline_id": baseline_id,
            "baseline_finish": baseline_finish.isoformat(),
            "early_finish": t.early_finish.isoformat(),
            "drift_days": new_drift,
        },
    )


def _summary_drift_readings(
    tasks: list[Any],
    old_dates: Mapping[str, tuple[Any, Any, Any, Any]],
    baseline_finishes: Mapping[str, BaselineFinish],
    old_day_end: Mapping[str, bool] | None,
) -> tuple[set[str], set[str], set[str]]:
    """Task ids of the phases finishing at the start of their day (#5442).

    ``(baselined, before this pass, after it)``, each read off that side's own leaf
    rows, one project at a time because a WBS path is only unique within one.

    A leaf that has left the plan is not among ``tasks`` but still decides where its
    phase ended in the baseline, and before this pass. Both sides look those rows up,
    and only on days a phase could read as a start of day: at most two queries,
    whatever the number of phases or projects, and none on a plan with no active baseline.
    """
    after: set[str] = set()
    by_project: dict[Any, list[Any]] = {}
    for t in tasks:
        by_project.setdefault(t.project_id, []).append(t)
    day_end = old_day_end or {}
    prior: dict[Any, list[tuple[str, Any, bool, Any]]] = {}
    for project_id, rows in by_project.items():
        keyed = [(str(t.id), t, getattr(t, "wbs_path", None)) for t in rows]
        if not any(key in baseline_finishes for key, _, _ in keyed):
            continue
        prior[project_id] = [
            (
                key,
                old[1],
                task_finish_at_day_start(t, milestone_at_day_end=day_end.get(key)),
                path,
            )
            for key, t, path in keyed
            if (old := old_dates.get(key)) is not None
        ]
        after |= summaries_at_day_start(
            (key, t.early_finish, task_finish_at_day_start(t), path) for key, t, path in keyed
        )
    return (
        _baselined_summaries_at_day_start(tasks, baseline_finishes),
        _prior_summaries_at_day_start(prior),
        after,
    )


def _baselined_summaries_at_day_start(
    tasks: list[Any], baseline_finishes: Mapping[str, BaselineFinish]
) -> set[str]:
    """The baselined phases at the start of their day, over every row of each snapshot."""
    by_baseline: dict[str, list[tuple[str, date, bool | None]]] = {}
    for key, (baseline_id, finish, at_start) in baseline_finishes.items():
        by_baseline.setdefault(baseline_id, []).append((key, finish, at_start))
    # Only a day some row starts on can hold such a phase, so only its rows are read.
    voting: dict[str, list[tuple[str, date, bool | None]]] = {}
    for baseline_id, rows in by_baseline.items():
        days = {finish for _, finish, at_start in rows if at_start}
        if days:
            voting[baseline_id] = [row for row in rows if row[1] in days]
    if not voting:
        return set()
    paths: dict[str, Any] = {str(t.id): getattr(t, "wbs_path", None) for t in tasks}
    gone = [key for rows in voting.values() for key, _, _ in rows if key not in paths]
    if gone:
        from trueppm_api.apps.projects.models import Task

        # Live rows only: a deleted task keeps the path it had before a renumber, so it is
        # placed like a purged one and its day keeps the edge the capture stored.
        paths.update(
            (str(pk), path)
            for pk, path in Task.objects.filter(id__in=gone, is_deleted=False).values_list(
                "id", "wbs_path"
            )
        )
    found: set[str] = set()
    for rows in voting.values():
        found |= snapshot_summaries_at_day_start(rows, paths)
    return found


def _prior_summaries_at_day_start(
    prior: Mapping[Any, list[tuple[str, Any, bool, Any]]],
) -> set[str]:
    """The phases that finished at the start of their day before this pass.

    ``prior`` is each project's rows as the last pass left them, for the tasks in this
    one. A task that left the committed set since still holds the dates that pass gave
    it, because :func:`clear_uncommitted_cpm_output` nulls them only later in this
    write-back; so a row outside this pass with a finish is exactly one the last pass
    scheduled. Without it a phase that had already drifted would read as back on plan,
    and drift a second time.
    """
    # Every placed finish, not only the start-of-day ones: the gate that read a day as
    # its start may itself have left the plan, and its day is still the one to read.
    days = {finish for rows in prior.values() for _, finish, _, path in rows if finish and path}
    if not days:
        return set()
    from trueppm_api.apps.projects.models import Task

    left: dict[Any, list[tuple[str, Any, bool, Any]]] = {}
    for row in (
        uncommitted_tasks(Task)
        .filter(project_id__in=list(prior), early_finish__in=days)
        .values("id", "project_id", "early_finish", "wbs_path", *FINISH_READING_FIELDS)
    ):
        left.setdefault(row["project_id"], []).append(
            (
                str(row["id"]),
                row["early_finish"],
                bool(values_finish_at_day_start(row)),
                row["wbs_path"],
            )
        )
    found: set[str] = set()
    for project_id, rows in prior.items():
        found |= summaries_at_day_start([*rows, *left.get(project_id, ())])
    return found


def _build_schedule_shift_events(
    tasks_to_update: list[Any],
    old_dates: dict[str, tuple[Any, Any, Any, Any]],
    baseline_finishes: dict[str, BaselineFinish],
    *,
    suppress_movement_events: bool = False,
    suppress_movement_project_ids: Iterable[Any] = (),
    old_day_end: Mapping[str, bool] | None = None,
    calendars: Mapping[str, Any] | None = None,
) -> list[Any]:
    """Build ``TaskActivityEvent`` rows for CPM recomputes and baseline-drift crossings.

    ``old_dates`` maps a task id to its ``(early_start, early_finish, late_start,
    late_finish)`` captured *before* the writeback loop overwrote the in-memory Task
    fields, so a move is detected by comparing against the now-mutated values. A
    ``cpm_recalculated`` row is emitted for every task whose early start or finish
    changed (late-date churn is not a visible shift, #4295), up to
    :data:`CPM_ACTIVITY_EVENT_CAP` rows per project;
    a ``baseline_drift_detected`` row is emitted only on the transition *into* drift
    (was within baseline, now past it) so a persistently-drifted task does not
    re-fire every recalc. Actor is null — CPM runs in Celery with no request user.

    Each ``cpm_recalculated`` row also carries a per-project recalc summary
    (#1948): ``recalc_moved_count`` (how many of the project's tasks moved),
    ``recalc_finish`` (the project's latest early_finish after the pass), and
    ``recalc_finish_delta_days`` (signed slip/pull-in of that finish). These are
    grouped strictly per ``project_id`` because the helper is shared by the
    program-scoped writeback, where a program-wide count would leak cross-project
    scope (see :func:`_recalc_project_aggregates`).

    ``suppress_movement_events`` (ADR-0752 §7) skips the ``cpm_recalculated`` rows
    specifically — the one-shot recalculation that arms a project's status_date
    floor for the first time moves dates as an engine correction, not a user
    action, and must not be recorded as ordinary per-task movement. This is a
    feed-persistence half of the suppression; the caller must also withhold the
    matching ADR-0091 ``task_dates_updated`` broadcast, or the entries reappear on
    that surface instead (ADR-0752 §10). ``baseline_drift_detected`` is left
    unsuppressed — it names an outcome (drift vs. plan), not a change attributed
    to an actor, and is exactly the kind of information the echoed status_date
    exists to make sense of.

    ``suppress_movement_project_ids`` is the same suppression scoped to the given
    member projects, for the program pass, where only some members are on their
    arming run.
    """
    suppressed_projects = set(suppress_movement_project_ids)
    moved_by_project, new_finish_by_project, prior_finish_by_project = _recalc_project_aggregates(
        tasks_to_update, old_dates, old_day_end
    )

    base_at_start, prior_at_start, new_at_start = _summary_drift_readings(
        tasks_to_update, old_dates, baseline_finishes, old_day_end
    )

    events: list[Any] = []
    cpm_rows_by_project: dict[Any, int] = {}
    for t in tasks_to_update:
        old = old_dates.get(str(t.id))
        if old is None:
            continue
        if (
            _cpm_early_dates_changed(old, t)
            and not suppress_movement_events
            and t.project_id not in suppressed_projects
            and cpm_rows_by_project.get(t.project_id, 0) < CPM_ACTIVITY_EVENT_CAP
        ):
            cpm_rows_by_project[t.project_id] = cpm_rows_by_project.get(t.project_id, 0) + 1
            events.append(
                _cpm_recalculated_event(
                    t,
                    old,
                    moved_by_project,
                    new_finish_by_project,
                    prior_finish_by_project,
                    calendars,
                )
            )
        baseline = baseline_finishes.get(str(t.id))
        if baseline is not None:
            if str(t.id) in base_at_start:
                baseline = (baseline[0], baseline[1], True)
            drift = _baseline_drift_event(
                t,
                old[1],
                baseline,
                prior_day_end=old_day_end.get(str(t.id)) if old_day_end is not None else None,
                calendar=calendars.get(str(t.project_id)) if calendars is not None else None,
                prior_summary_at_start=str(t.id) in prior_at_start,
                new_summary_at_start=str(t.id) in new_at_start,
            )
            if drift is not None:
                events.append(drift)
    return events


_CPM_BAR_FIELDS: tuple[str, ...] = (
    "early_start",
    "early_finish",
    "is_critical",
    "duration",
    # scheduled_start (ADR-0752): the task's span start, distinct from
    # early_start's remaining-work window. Same write-back, same broadcast —
    # a client rendering the span bar needs to know it moved too.
    "scheduled_start",
    # #4079: a milestone flipping between the start and the end of its day moves
    # the diamond without moving any date, so it must count as a move.
    "milestone_at_day_end",
)
"""CPM fields whose change moves or restyles a Gantt bar (#2598).

A row where one of these changed is *bar-moving* and always ships as a full delta row.
``is_critical`` is here, not with float: a criticality flip recolors the bar and changes
the critical-path set the client renders.
"""

_CPM_FLOAT_FIELDS: tuple[str, ...] = (
    "late_start",
    "late_finish",
    "total_float",
    "free_float",
)
"""CPM fields that re-anchor on every project-finish shift and move no bar (#2598).

The backward pass seeds every task's late finish from the project finish, so one
critical-path edit changes these on the whole network. A row whose only change is here
is *float-only* and, in a split delta, rides the compact ``float_tasks`` array.
"""

_CPM_DELTA_FIELDS: tuple[str, ...] = _CPM_BAR_FIELDS + _CPM_FLOAT_FIELDS
"""Every CPM-owned field a ``task_dates_updated`` delta can carry (ADR-0091, #2573).

Bar fields first: :func:`_apply_cpm_results` classifies a moved row as float-only by
comparing the first ``len(_CPM_BAR_FIELDS)`` items of the snapshot, so the order is
load-bearing.

Deliberately the same set the write-back persists, so "this row changed", "this row
needs to be written" (#4096) and "this row needs to ship in the delta" are the same
question — with one exception, ``milestone_link_on`` (#5089) and its edge
``milestone_link_at_day_end``: the engine's link-instant hand-back is persisted but read
by no client, so a row whose only change is there is written and not shipped
(:func:`_apply_cpm_results`). ``planned_start`` also rides
in the payload but is a user-owned field the CPM write-back never touches, so it
cannot make a row moved.
"""


_N_BAR_FIELDS = len(_CPM_BAR_FIELDS)

_cpm_delta_snapshot = operator.attrgetter(*_CPM_DELTA_FIELDS)
"""Snapshot the broadcast-relevant CPM fields of a Task for a moved/unmoved diff.

``attrgetter`` rather than a ``getattr`` generator: this runs twice per task inside
the ``_apply_cpm_results`` hot loop, and the C-level multi-attribute form is ~4x
faster than the Python-level loop (0.19 µs vs 0.85 µs per call), which at 5,000
tasks is ~8 ms → ~2 ms. Every name is a concrete column on ``Task`` and neither CPM
load path defers columns, so no access can trigger a deferred-field query.
"""


def summary_working_day_durations(
    result_map: dict[str, Any],
    summary_ids: set[str],
    db_task_by_id: dict[str, Any],
    calendar_by_project: Mapping[str, Any],
) -> dict[str, int]:
    """Working-day duration for each rolled-up summary row (#3530).

    ``Task.duration`` is documented and consumed everywhere as **working days**
    (``help_text="Duration in working days"``; the MSPDI exporter multiplies it by
    ``HOURS_PER_WORKING_DAY``, ``project_span_days`` sums it, and
    ``build_sched_tasks`` feeds it straight back to the engine as
    ``timedelta(days=…)``). The write-back used to store the raw **calendar-day**
    span ``(early_finish - early_start).days`` on summary rows instead, justified by
    a comment asserting nothing read a summary's duration. That was locally true of
    the leaf CPM pass and globally false — a ~1.4x inflation reached every consumer
    above, and 49 of 50 summary rows in the dev database carried it.

    So: count working days in the summary's rolled-up span, **inclusive of both
    endpoints**, which is the engine's own duration convention
    (``_finish_from_start(start, 1) == start``). The counter answers the half-open
    ``[start, end)``, so the finish day is added back — conditionally; see the
    comment on that line for the weekend-``actual_finish`` case it guards. It is not
    added back when the summary finishes at the *start* of that day either (#5442): a
    phase closed by a milestone held to a Monday ends where its Friday's work did, and
    a scheduler release that does not report the edge counts the day, as before.

    WHY a batched pre-pass rather than a call inside the write-back loop: one
    counter per project keeps the calendar lookup out of the per-summary loop.
    :class:`_WorkingDayCounter` is a thin wrapper (#4713): ``build`` is O(1) and
    ``between`` delegates to the arithmetic ``_working_days_between`` (mask days
    minus an O(log E) exception prefix sum), so each span costs microseconds
    whatever its length and a deeply nested WBS no longer re-walks the project span
    once per level.

    Be honest about the other comparison: what this replaced was an O(1) timedelta
    subtraction, so the correct answer costs a little per summary per recompute
    where the wrong one cost nothing. Working days cannot be derived without
    consulting the calendar, and that is a negligible share of the recompute budget.

    The counter only answers the half-open ``[start, end)``; it does not expose
    ``is_working_day``, hence the paired calendar used for the finish-day correction.
    ``schedule()`` makes a counter of its own for float computation. It is local to
    that function and never returned, and the program pass needs one counter *per
    member calendar* anyway (ADR-0120 D3), so reusing it would mean widening the
    PyPI package's public surface for nothing.

    Args:
        result_map: Engine rows keyed by task id, **after** ``apply_summary_rollups``
            has added the synthetic summary rows.
        summary_ids: Task ids that have at least one WBS child.
        db_task_by_id: Django ``Task`` rows keyed by ``str(id)`` — read only for
            each summary's ``project_id``, to pick its calendar.
        calendar_by_project: Composed engine ``Calendar`` per ``str(project_id)``.
            The program pass holds one per member project (ADR-0120 D3), so a
            summary is always measured on its own project's working week.

    Returns:
        ``{summary_id: working_day_duration}``, omitting any summary the engine did
        not roll up (no scheduled leaves) or whose project has no calendar.
    """
    # Private engine symbols, same boundary crossing `scheduling.services` already
    # makes for `_collect_leaves`. `trueppm-scheduler` ships to PyPI on its own
    # semver, so this couples the API to unexported internals: a change to either
    # one's signature or complexity breaks the paragraph above, not just this call.
    # The alternative — a public working-day-count export — is a public-surface
    # change to an Apache 2.0 package and belongs in that package's own MR.
    from trueppm_scheduler.engine import _WorkingDayCounter

    # One pass: collect each summary's span and, per project, the enclosing range
    # its counter must cover. Grouped as we go rather than re-scanning `spans` per
    # project — a program pass holds many member projects and this would otherwise
    # be O(projects · summaries).
    spans: dict[str, tuple[str, Any, Any, bool]] = {}
    ranges: dict[str, tuple[Any, Any]] = {}
    for sid in summary_ids:
        sched = result_map.get(sid)
        db_task = db_task_by_id.get(sid)
        if sched is None or db_task is None:
            continue
        if sched.early_start is None or sched.early_finish is None:
            continue
        project_key = str(db_task.project_id)
        ends_at_start = getattr(sched, "summary_at_day_end", None) is False
        spans[sid] = (project_key, sched.early_start, sched.early_finish, ends_at_start)
        lo, hi = ranges.get(project_key, (sched.early_start, sched.early_finish))
        ranges[project_key] = (
            min(lo, sched.early_start),
            max(hi, sched.early_finish),
        )

    # One counter per calendar, covering that project's full summary date range.
    # Paired with the calendar itself: the closed-interval correction below needs
    # `is_working_day`, which the counter does not expose.
    counters: dict[str, tuple[Any, Any]] = {}
    for project_key, (lo, hi) in ranges.items():
        cal = calendar_by_project.get(project_key)
        if cal is not None:
            counters[project_key] = (_WorkingDayCounter.build(lo, hi, cal), cal)

    durations: dict[str, int] = {}
    for sid, (project_key, early_start, early_finish, ends_at_start) in spans.items():
        entry = counters.get(project_key)
        if entry is None:
            # No calendar for this summary's project — leave its stored duration
            # alone rather than write a value measured on the wrong working week.
            continue
        counter, cal = entry
        # `between` counts the HALF-OPEN [early_start, early_finish); a duration is
        # INCLUSIVE of its finish day, so add the finish back — but only if it is
        # itself a working day. It need not be: a completed task pinned to a weekend
        # `actual_finish` (ADR-0136) contributes a non-working `early_finish` to the
        # rollup's max, and the engine says so in `_gather_successor_constraints`'
        # own docstring. Adding an unconditional 1 there would report a phase as a
        # day longer than the work inside it.
        working = counter.between(early_start, early_finish)
        if cal.is_working_day(early_finish) and not ends_at_start:
            working += 1
        # Floor at 1: a summary whose whole span collapsed onto non-working days
        # still occupied a day of the plan, and 0 reads as a milestone.
        durations[sid] = max(1, working)
    return durations


#: What :func:`_apply_cpm_results` returns; see its docstring for each member.
_AppliedCpm = tuple[
    list[Any], dict[str, tuple[Any, Any, Any, Any]], list[Any], dict[str, bool], set[str], list[Any]
]


def _apply_cpm_results(
    db_tasks: Iterable[Any],
    result_map: dict[str, Any],
    summary_durations: Mapping[str, int],
) -> _AppliedCpm:
    """Write engine CPM results onto Task rows in memory.

    Returns ``(tasks_to_update, old_cpm_dates, moved_tasks, old_day_end, float_only_ids,
    link_only_tasks)``.

    ``link_only_tasks`` are the rows whose only change is ``milestone_link_on`` or
    ``milestone_link_at_day_end`` (#5089), the engine's link-instant hand-back. They
    must be written, or a stale hand-back would let a completed predecessor's edit move
    a signed-off milestone's successors, but they ship in no delta and take no
    ``sync_seq``: the columns are on no serializer and in no sync payload, so a client
    has nothing to learn from them. Kept out of ``moved_tasks`` for that reason; this
    also keeps the one-time fill of the columns on every milestone, at the first recalc
    after the upgrade, from bumping every milestone's ``sync_seq`` and broadcasting it.

    ``float_only_ids`` is the subset of ``moved_tasks`` (by ``str(id)``) whose change is
    confined to :data:`_CPM_FLOAT_FIELDS` — late dates and float that re-anchored on a
    project-finish shift without moving the bar. :func:`_plan_cpm_delta` uses it to keep
    a critical-path edit's delta bounded by the bars it moved (#2598).

    ``old_day_end`` is each task's ``milestone_at_day_end`` before the overwrite,
    which the shift-events helper needs to read the *prior* project finish in
    working time rather than by its shown day (#4178).

    ``old_cpm_dates`` snapshots each task's four CPM dates *before* they are
    overwritten, so :func:`_build_schedule_shift_events` can tell which tasks
    actually moved (ADR-0207).

    ``moved_tasks`` is the subset of ``tasks_to_update`` whose persisted CPM fields
    (:data:`_CPM_DELTA_FIELDS`) actually changed in this pass: the rows the write-back
    persists (#4096) and the delta broadcast ships. WHY it is computed here and not by
    the caller: a CPM run is a *full* recompute — every
    engine-returned row is re-assigned whether or not its value moved — so the only
    place the pre-write value still exists is inside this loop. Broadcasting the
    full write-back set instead of the moved subset put every project above 500
    tasks permanently into the ``truncated`` branch, which made each connected
    client re-fetch the whole paginated task list on every single-field edit and
    left ADR-0091's splice path effectively dead (#2573). ``tasks_to_update``
    itself stays the full set — the ADR-0207 activity events and the project-finish
    aggregates must still see every row.

    INTENTIONAL DESIGN: the caller persists these via ``bulk_update``, which
    bypasses ``VersionedModel.save()``, so ``server_version`` is NOT incremented and
    no history row is written. The moved rows do take a fresh ``sync_seq``
    (:func:`_stamp_recomputed_rows`): no client recomputes CPM output, so the delta
    pull is the only way a reconnecting or offline client learns the new dates.
    ``server_version`` stays put because the ADR-0217 merge reads a version gap with
    no history row as ambiguous and would refuse the user's next edit with a 409. Do
    NOT change the call sites to ``save()`` without understanding both consequences.
    """
    tasks_to_update: list[Any] = []
    old_cpm_dates: dict[str, tuple[Any, Any, Any, Any]] = {}
    old_day_end: dict[str, bool] = {}
    moved_tasks: list[Any] = []
    float_only_ids: set[str] = set()
    link_only_tasks: list[Any] = []
    for db_task in db_tasks:
        # One `str(UUID)` for the row, reused by all three lookups below. Same
        # rationale as the `attrgetter` snapshot above: this loop runs once per task
        # and the conversion is not free at 5,000 rows.
        task_key = str(db_task.id)
        sched = result_map.get(task_key)
        if sched is None:
            continue
        old_cpm_dates[task_key] = (
            db_task.early_start,
            db_task.early_finish,
            db_task.late_start,
            db_task.late_finish,
        )
        old_day_end[task_key] = bool(db_task.milestone_at_day_end)
        before = _cpm_delta_snapshot(db_task)
        db_task.early_start = sched.early_start
        db_task.early_finish = sched.early_finish
        db_task.late_start = sched.late_start
        db_task.late_finish = sched.late_finish
        # `is not None`, NOT truthiness: bool(timedelta(0)) is False, so a truthy
        # test writes NULL for zero float — the defining value of every
        # critical-path task. NULL means "not scheduled"; 0 means "no slack", and
        # collapsing the two blanked the Float cell on exactly the tasks a PM
        # inspects and made capture_forecast_snapshot's tightest-float aggregate skip
        # them, reporting the project's tightest slack as the smallest *positive*
        # float on the plan (#2802).
        db_task.total_float = sched.total_float.days if sched.total_float is not None else None
        db_task.free_float = sched.free_float.days if sched.free_float is not None else None
        db_task.is_critical = sched.is_critical
        # ADR-0752: the task's span start, distinct from early_start's
        # remaining-work window.
        db_task.scheduled_start = sched.scheduled_start
        # #4079: which edge of its shown day a milestone sits on; always False for
        # work and for a summary's synthetic row.
        db_task.milestone_at_day_end = bool(getattr(sched, "milestone_at_day_end", False))
        # #5089: the midnight a milestone links from, handed back next recalc as
        # ``live_link_on``. It can change while no bar or float does (a floor
        # holding the milestone on its shown day), so it is compared on its own
        # below: a stale hand-back would let a completed predecessor's edit move a
        # signed-off milestone's successors. Not a delta field (see the return
        # value's ``link_only_tasks``).
        # The edge that midnight is read on is the other half of the hand-back.
        old_link = (db_task.milestone_link_on, db_task.milestone_link_at_day_end)
        db_task.milestone_link_on = getattr(sched, "milestone_link_on", None)
        db_task.milestone_link_at_day_end = bool(getattr(sched, "milestone_link_at_day_end", False))
        # Belt-and-suspenders: milestones are single-point gates. Even if the
        # boundary normalisation is bypassed, a milestone's finish must equal its
        # start so client-facing rows never render a date range.
        #
        # Collapse onto the engine's early_finish, not its early_start (#4525). The
        # two differ only for a closed milestone with an actual_start on an earlier
        # day than its actual_finish (one that passed through In Progress): the
        # engine reports that pair as its pinned window but places the instant —
        # and measures its successors — from the sign-off day, actual_finish. That
        # is also the day build_sched_tasks hands back as live_day_end_on, which
        # the engine compares against actual_finish; persisting actual_start there
        # released a closed milestone's frozen edge on the next recalculation and
        # moved its successors with no change by anyone.
        if db_task.is_milestone:
            db_task.early_start = db_task.early_finish
            db_task.late_finish = db_task.late_start
        # For summary tasks, overwrite duration with the WORKING-day span of the
        # rolled-up window, so the stored value means what the column documents and
        # what every consumer of it assumes (#3530). Precomputed by
        # `summary_working_day_durations` — the calendar walk is batched per
        # calendar rather than run inside this hot loop. `summary_durations` is keyed
        # exclusively by summary id, so the lookup IS the summary test; a leaf misses
        # it, and so does a summary the engine did not roll up (which keeps its
        # stored duration rather than getting a wrong one).
        new_duration = summary_durations.get(task_key)
        if new_duration is not None:
            db_task.duration = new_duration
        tasks_to_update.append(db_task)
        after = _cpm_delta_snapshot(db_task)
        if after != before:
            moved_tasks.append(db_task)
            # Slice only on the moved path, so the unmoved majority pays nothing.
            if after[:_N_BAR_FIELDS] == before[:_N_BAR_FIELDS]:
                float_only_ids.add(task_key)
        elif (db_task.milestone_link_on, db_task.milestone_link_at_day_end) != old_link:
            link_only_tasks.append(db_task)
    return (
        tasks_to_update,
        old_cpm_dates,
        moved_tasks,
        old_day_end,
        float_only_ids,
        link_only_tasks,
    )


def _critical_snapshot(db_tasks: Iterable[Any]) -> dict[str, bool]:
    """``{task_id: is_critical}`` as loaded, before the write-back overwrites it (#1668)."""
    return {str(t.id): bool(t.is_critical) for t in db_tasks}


_CPM_WRITE_FIELDS: tuple[str, ...] = (
    "early_start",
    "early_finish",
    "late_start",
    "late_finish",
    "total_float",
    "free_float",
    "is_critical",
    "scheduled_start",
    "milestone_at_day_end",
    "milestone_link_on",
    "milestone_link_at_day_end",
)
"""Columns the CPM write-back persists on every row it writes, both passes.

Every entry is an engine OUTPUT: read-only on ``TaskSerializer`` and recomputed from
the inputs on each pass. The write-back is a T0-snapshot/T1-write with no row lock and
no ``server_version`` predicate, so a column listed here is written with whatever the
recalc loaded — and that is only safe for a value the next recalc rederives. An edit
that races the recalc enqueues that next recalc, so a stale output is transient.

``duration`` is deliberately NOT here (#4371). On a leaf it is a user INPUT the engine
never computes: writing it back reverted a PATCH committed mid-recalc, the follow-up
recalc then read the reverted value as truth, and that write-back allocated no
``sync_seq``, so no client ever learned of it. Summary durations, which the engine
does compute (#3530), go through a separate ``duration``-only write restricted to
summary rows — see :func:`_bulk_write_cpm_results`. Narrowing the write-back to the
rows that moved (#4096) keeps that split.
"""


def _ids_with_live_child(task_model: Any, candidates: list[Any]) -> set[str]:
    """Ids of ``candidates`` that have at least one live direct WBS child right now.

    "Direct child" is the same test :func:`build_children_map` used to make these rows
    summaries at load time, so a row drops out only if its children are gone.

    After re-reading the candidates' current paths: one query per chunk, matched with
    an ltree ``lquery[]`` (``<path>.*{1}`` per candidate) and scoped by
    ``project_id`` so the planner reads only the affected projects' rows through the
    project index. The two obvious alternatives are slower
    on a 5,100-task project with 300 summaries, measured with ``EXPLAIN ANALYZE``: a
    correlated ``EXISTS`` with ``wbs_path LIKE parent || '.%'`` casts to text (101 ms),
    and the same ``EXISTS`` with ltree ``<@`` is decorrelated into a hash semi-join on
    ``project_id`` that rechecks every pair (30 ms); this form ran in 9 ms. It runs
    while the write-back holds row locks on every touched row, so it must stay cheap.
    Paths are bound as parameters; the ltree type already restricts labels to
    characters that carry no lquery meaning.
    """
    from django.db import connections

    # Key on the CURRENT path, not the load-time one on the instance: a row re-pathed
    # mid-recalc must be judged by the children it has now, at the place it is now.
    by_key = {
        (str(project_id), str(wbs_path)): str(pk)
        for pk, project_id, wbs_path in task_model.objects.filter(
            pk__in=[t.pk for t in candidates], wbs_path__isnull=False
        )
        .order_by()
        .values_list("pk", "project_id", "wbs_path")
    }
    if not by_key:
        return set()
    # Both callers pass the Task model; the guard keeps the literal table name below honest.
    assert task_model._meta.db_table == "projects_task"
    sql = (
        "SELECT DISTINCT project_id::text, subpath(wbs_path, 0, nlevel(wbs_path) - 1)::text "
        "FROM projects_task WHERE NOT is_deleted AND project_id = ANY(%s::uuid[]) "
        "AND wbs_path ? %s::lquery[]"
    )
    keys = list(by_key)
    live: set[str] = set()
    with connections[task_model.objects.db].cursor() as cursor:
        for i in range(0, len(keys), _WRITEBACK_BATCH_SIZE):
            chunk = keys[i : i + _WRITEBACK_BATCH_SIZE]
            project_ids = sorted({pid for pid, _ in chunk})
            patterns = [f"{path}.*{{1}}" for _, path in chunk]
            cursor.execute(sql, [project_ids, patterns])
            for project_id, parent_path in cursor.fetchall():
                tid = by_key.get((project_id, parent_path))
                if tid is not None:
                    live.add(tid)
    return live


def _bulk_write_cpm_results(
    task_model: Any,
    summary_durations: Mapping[str, int],
    moved_tasks: list[Any],
    float_only_ids: set[str] | None = None,
    link_only_tasks: Sequence[Any] = (),
) -> None:
    """Persist ``_apply_cpm_results``' in-memory mutations, without clobbering user input.

    Only ``moved_tasks`` — the rows where a column in :data:`_CPM_DELTA_FIELDS`
    (every column written here except the link-instant hand-back, ``milestone_link_on``
    and ``milestone_link_at_day_end``, plus summary ``duration``) differs from what the
    pass loaded — and ``link_only_tasks`` — the rows whose only change is in that
    hand-back (#5089) — are written (#4096).
    Rewriting every scheduled row held N row locks and left N dead tuples for an edit
    that changed none of them, and every other writer in the project queued behind
    the write-back. A new persisted CPM column must be added to
    :data:`_CPM_DELTA_FIELDS` as well, or a change to it alone is never written —
    unless, like the link-instant hand-back, it is compared on its own in
    :func:`_apply_cpm_results` because no client reads it;
    ``test_every_write_field_is_snapshotted`` holds the two together and names those
    two exceptions. ``link_only_tasks`` take part in step 1 only: they ship in no
    delta and are re-read for none.

    Must be called inside the write-back's ``transaction.atomic()``, and before the
    ``task_dates_updated`` delta is built from ``moved_tasks``. Three steps:

    1. The engine outputs (:data:`_CPM_WRITE_FIELDS`) on every changed row. This UPDATE
       also takes the row lock on every row it writes, which is what makes the two
       re-reads below see a committed state no concurrent writer can change before
       this transaction commits. The same rows take a fresh ``sync_seq`` later, at the
       end of the write-back (:func:`_stamp_recomputed_rows`), not here.
    2. ``duration`` on summary rows only — the only rows whose duration the recalc
       computes (#3530) — and only those that STILL have a live child now. The
       summary set was captured at load time; if an accidental container lost its last
       child meanwhile, ``sync_structure_shadow_values`` has already restored its own
       estimate into ``duration`` and saved it, and writing the rolled-up span over
       that would be a permanent lost update: the next recalc reads the row as a leaf
       and never writes its duration again (#4371).
    3. Re-read ``duration`` (non-summary rows) and ``planned_start`` (every row) for
       ``moved_tasks`` so the WebSocket delta carries the committed value rather than
       the load-time snapshot. Both are user-owned inputs the recalc never writes; a
       client splices the delta straight into its cache, so a stale value there would
       flicker a just-saved edit back until the next refetch. Only the rows that ship
       as *full* delta rows are re-read (:func:`_plan_cpm_delta`): a truncated project
       ships none, and a split delta's float-only rows carry no user-owned field.
    """
    _bulk_update_in_batches(task_model.objects, [*moved_tasks, *link_only_tasks], _CPM_WRITE_FIELDS)

    candidates = [t for t in moved_tasks if str(t.id) in summary_durations]
    written_summary_ids: set[str] = set()
    if candidates:
        written_summary_ids = _ids_with_live_child(task_model, candidates)
        summary_rows = [t for t in candidates if str(t.id) in written_summary_ids]
        if summary_rows:
            _bulk_update_in_batches(task_model.objects, summary_rows, ["duration"])

    # The delta is built per project (the program pass ships one per member), so the
    # plan is made per project — by the same helper the payload builder uses, so the
    # rows re-read here are exactly the full rows that ship.
    moved_by_project: dict[object, list[Any]] = {}
    for t in moved_tasks:
        moved_by_project.setdefault(t.project_id, []).append(t)
    float_only = float_only_ids or set()
    shipped = [
        t for rows in moved_by_project.values() for t in _plan_cpm_delta(rows, float_only).full_rows
    ]
    current: dict[str, dict[str, Any]] = {}
    for i in range(0, len(shipped), _WRITEBACK_BATCH_SIZE):
        chunk = [t.pk for t in shipped[i : i + _WRITEBACK_BATCH_SIZE]]
        for row in task_model.objects.filter(pk__in=chunk).values(
            "pk", "duration", "planned_start"
        ):
            current[str(row["pk"])] = row
    if current:
        for t in shipped:
            row = current.get(str(t.id))
            if row is None:
                continue
            t.planned_start = row["planned_start"]
            if str(t.id) not in written_summary_ids:
                t.duration = row["duration"]


_DEP_SCHEDULE_FIELDS = ("id", "predecessor_id", "successor_id", "dep_type", "lag", "is_driving")


def _apply_driving_flags(deps: list[Any], driving_edges: Iterable[Any]) -> None:
    """Set ``is_driving`` on each stored Dependency the engine reports as driving (#2095).

    A driving edge binds its successor or has zero relationship free float (#4704).

    Keyed by ``(predecessor_id, successor_id, dep_type)`` on leaf task ids exactly
    as the engine reports; summary-level edges (expanded before CPM) carry no
    driving fact and stay non-driving (the visual default). bulk_update at the call
    site bypasses ``VersionedModel.save`` — is_driving is a derived CPM output, not
    a user edit, and it is not in the sync payload, so no cursor value is drawn.
    """
    driving_edge_keys = {(e.predecessor_id, e.successor_id, e.dep_type) for e in driving_edges}
    for dep in deps:
        dep.is_driving = (
            str(dep.predecessor_id),
            str(dep.successor_id),
            dep.dep_type,
        ) in driving_edge_keys


def _stamp_recomputed_rows(
    task_model: Any, moved_tasks: list[Any], cleared_rows: list[tuple[Any, Any]]
) -> None:
    """Give every row the recompute rewrote or cleared a fresh ``sync_seq``.

    The sync pull returns the CPM columns and selects rows by ``sync_seq``, so a row
    whose output changed must take a new cursor value or a client that resyncs keeps
    its old dates. Moved and cleared rows share one draw per project.

    Call it as the LAST statement of the write-back's ``transaction.atomic()`` block,
    after every task-row write (phase rollup, the clear, the program pass's other
    statements): the draw locks the project row until commit, and ``save()`` takes the
    task row first and the project row second. Drawing earlier would hold the project
    lock across later task-row writes, which can deadlock with a concurrent ``save()``
    and makes every edit in the project wait out the rest of the write-back. The stamp
    runs after this transaction's last task-row write; a phase-status rollup that runs
    earlier still draws before writing phase rows (tracked in #5235).
    """
    from trueppm_api.apps.sync.sequence import stamp_rows_with_sync_seq

    rows = [(t.pk, t.project_id) for t in moved_tasks]
    rows.extend(cleared_rows)
    seqs = stamp_rows_with_sync_seq(task_model, rows)
    for t in moved_tasks:
        if seqs.get(t.project_id):
            t.sync_seq = seqs[t.project_id]


def _clear_output_of_fully_groomed_project(project_id: str) -> None:
    """Clear stale CPM output for a project whose committed set is empty.

    Deliberately separate from the run's ``_settle_empty()``: its other callers are
    the project-not-found path (nothing to clear) and the two escalate-to-program
    paths, where the program run is the sole writer and clears the whole program's
    project set itself.
    """
    from django.db import transaction

    from trueppm_api.apps.projects.models import Task

    cleared_rows: list[tuple[Any, Any]] = []
    with transaction.atomic():
        cleared = clear_uncommitted_cpm_output(
            Task, project_ids=[project_id], cleared_rows=cleared_rows
        )
        _stamp_recomputed_rows(Task, [], cleared_rows)
    if cleared:
        logger.info(
            "recalculate_schedule: project %s cleared CPM output on %d unscheduled row(s)",
            project_id,
            cleared,
        )


def _persist_driving_flags_and_shift_events(
    db_deps: list[Any], schedule_shift_events: list[Any]
) -> None:
    """Persist driving-link flags and schedule-shift events inside the caller's atomic block.

    bulk_update bypasses VersionedModel.save so it never bumps server_version —
    is_driving is a derived CPM output, not a user edit. Unlike the task CPM columns it
    is not in the sync payload, so there is nothing for a delta pull to deliver and no
    ``sync_seq`` is drawn.
    """
    from trueppm_api.apps.projects.models import Dependency, TaskActivityEvent

    if db_deps:
        _bulk_update_in_batches(Dependency.objects, db_deps, ["is_driving"])
    if schedule_shift_events:
        TaskActivityEvent.objects.bulk_create(
            schedule_shift_events, batch_size=_WRITEBACK_BATCH_SIZE
        )


def _schedule_backlog_flip_recompute(project_ids: set[Any]) -> None:
    """Re-enqueue a recompute for projects whose phase status crossed BACKLOG (#3531).

    CPM inputs exclude ``BACKLOG`` rows, and the rollup just changed which phases
    are ``BACKLOG`` *after* this pass built its input, so the dates written here
    used the stale committed set (a phase that left BACKLOG has no dates and its
    successors are not pushed; one that entered it keeps stale dates). One
    follow-up pass, deferred to commit and coalesced by ``enqueue_recalculate``'s
    pending-row dedup, settles it. Not a loop: the follow-up re-derives the same
    statuses from the same leaves, so no phase flips again and nothing is enqueued.
    """
    if not project_ids:
        return

    from trueppm_api.apps.scheduling.services import enqueue_recalculate, recalc_lock_order

    for pid in recalc_lock_order(project_ids):
        enqueue_recalculate(pid)


def _run_schedule(
    project_id: str,
    tracker: object = None,
    claimed_ids: Iterable[uuid.UUID] = (),
) -> bool:
    """Load tasks/dependencies, run CPM, bulk_update results, broadcast completion.

    Returns:
        ``True`` when the run handed off to the program-scoped pass and wrote
        nothing, so the caller must not stamp ``recalculated_at`` (the program pass
        stamps every member project itself, and only on success).

    CPM runs on the full project and every affected task's results are written
    back. The engine-level incremental recompute (recompute only the changed
    subgraph) is tracked under #235 (0.5, ADR-0027).

    Args:
        project_id: UUID string of the project to schedule.
        tracker: Optional TaskRunTracker for progress reporting.
        claimed_ids: Outbox rows the caller claimed before this read; only these
            are retired. Empty retires nothing.
    """
    from django.utils import timezone as _tz

    from trueppm_api.apps.projects.amend import stamp_finish_after
    from trueppm_api.apps.projects.schedule_notices import notify_schedule_transitions

    # The run's input snapshot time (ADR-1477 §4): taken before any input is read.
    run_snapshot_at = _tz.now()
    from time import perf_counter

    from trueppm_scheduler.engine import schedule
    from trueppm_scheduler.models import Dependency as SchedDependency
    from trueppm_scheduler.models import DependencyType
    from trueppm_scheduler.models import Project as SchedProject

    from trueppm_api.apps.observability.otel import attributes
    from trueppm_api.apps.projects.models import (
        Dependency,
        EstimationMode,
        Project,
        Task,
    )
    from trueppm_api.apps.scheduling.calendars import compose_project_calendar
    from trueppm_api.apps.scheduling.services import (
        apply_summary_rollups,
        build_sched_graph,
        build_sched_tasks,
        is_committed_row,
        recalc_tasks_prefetch,
        resolve_cpm_status_date,
        retire_schedule_requests,
        rollup_phase_statuses_detailed,
    )
    from trueppm_api.apps.scheduling.telemetry import cpm_span, record_stage

    def _update(pct: int, msg: str) -> None:
        if tracker is not None:
            tracker.update(pct, msg)  # type: ignore[attr-defined]

    def _settle_empty() -> None:
        """Record a dateless-but-settled result on paths that return before the
        CPM write. Without this the tracker emits task_run_completed with
        result_summary=None, which the web client cannot distinguish from an
        in-flight run, so the "Recalculating…" badge spins forever (#1976). The
        frontend also clears on any completed scheduling run; this keeps the
        result_summary a non-null object for audit and other API consumers."""
        if tracker is not None:
            tracker.set_result({"project_finish": None, "critical_count": 0})  # type: ignore[attr-defined]

    _update(10, "Loading project data…")

    # Per-stage timing (#5340): each stage is measured with perf_counter and emitted as
    # a schedule.stage.* child span once its task count is known. ``load`` is two
    # segments (the project read here, the dependency read below), so it is summed.
    _load_started = perf_counter()

    try:
        db_project = (
            Project.objects.select_related("calendar", "program__calendar")
            # tasks__sprint: build_sched_tasks reads each task's sprint.start_date
            # for the ADR-0168 sprint-window floor; prefetch it to avoid an N+1.
            # calendar__exceptions + calendar_layers__calendar__exceptions:
            # compose_project_calendar reads every CalendarException row of the
            # base calendar (#1491) AND of every applied overlay (#906); prefetch
            # both to avoid an N+1. program__calendar__exceptions: when the project
            # inherits its base calendar from the program (ADR-0441), the resolver
            # reads the program calendar's exceptions too — prefetch to avoid an N+1.
            .prefetch_related(
                # Narrowed load: see RECALC_DEFERRED_TASK_FIELDS (#3831).
                recalc_tasks_prefetch(),
                "tasks__sprint",
                "calendar__exceptions",
                "calendar_layers__calendar__exceptions",
                "program__calendar__exceptions",
            )
            .get(pk=project_id)
        )
    except Project.DoesNotExist:
        logger.warning("recalculate_schedule: project %s not found, skipping", project_id)
        retire_schedule_requests(claimed_ids)
        _settle_empty()
        return False

    # ADR-0752 §4/§7: resolve the floor once, up front, from the state this
    # project was loaded in — before anything below can mutate it. A project
    # with no explicit status_date and no prior arming is about to have its
    # floor armed for the first time by *this* recalculation.
    resolved_status_date = resolve_cpm_status_date(db_project)
    is_first_status_date_floor_use = _is_first_status_date_floor_use(db_project)

    # ADR-0120 D3: if this project belongs to a program that has ≥1 accepted
    # cross-project edge, a single-project CPM would compute program-FALSE floats
    # and criticality (it cannot see the cross-boundary demand). Escalate to the
    # merged program-scoped pass and stop here, *before* any write — the program
    # run is the sole writer for every member project while escalation holds, so no
    # stale single-project dates are ever persisted. The DISPATCHED outbox row is
    # left for the program run to mark done.
    if _escalate_to_program(project_id, db_project.program_id):
        _settle_empty()
        return True

    # Exclude recurrence templates and their generated occurrences from the CPM feed.
    # Recurring tasks are parallel, calendar-driven activities — admitting them to the
    # scheduling engine would corrupt float, the critical path, and Monte Carlo
    # P50/P80/P95. is_recurring is the single load-bearing exclusion key (ADR-0090);
    # CommittedTaskManager applies the same filter for Monte Carlo / capacity / PDF.
    #
    # type=EPIC is excluded for the same reason (ADR-0105): an epic is a grouping
    # node, not schedulable work — its rollup dates are computed from child stories, not
    # fed to CPM. CommittedTaskManager applies the matching exclusion at its boundary.
    #
    # status=BACKLOG and soft-deleted tombstones are excluded so the deterministic CPM
    # feed matches CommittedTaskManager exactly (#1772). Monte Carlo already reads from
    # Task.committed; feeding CPM from the unfiltered manager let backlog ideas and
    # deleted rows into the network, so grooming the backlog could move the deterministic
    # critical path and the two engines could structurally disagree on the Overview page.
    # Filtered in Python so the prefetch cache from the queryset above is reused.
    db_tasks = [t for t in db_project.tasks.all() if is_committed_row(t)]
    if not db_tasks:
        logger.info("recalculate_schedule: project %s has no tasks, skipping", project_id)
        # ADR-1152: a project whose entire committed set was groomed away still holds
        # every row's last schedule, and this return is BEFORE the write-back — so the
        # worst case (100% of rows stale) is exactly the one the atomic block below
        # never reaches. Clear here so the invariant holds on this path too (#3578).
        # Deliberately NOT inside _settle_empty(): its other three callers are the
        # project-not-found path (nothing to clear) and the two escalate-to-program
        # paths, where the program run is the sole writer and clears the whole
        # program's project set itself.
        _clear_output_of_fully_groomed_project(project_id)
        retire_schedule_requests(claimed_ids)
        _settle_empty()
        return False

    _load_seconds = perf_counter() - _load_started
    _update(25, "Building schedule model…")
    _graph_started = perf_counter()

    # Build a trueppm_scheduler.Calendar from the OVERLAY of the project's applied
    # calendars — base + holiday/shutdown overlays — as one composed non-working
    # mask (#906, ADR-0251). Routes through the shared composer so the CPM pass,
    # Monte Carlo, and program scheduling can never drift on which calendars apply.
    sched_calendar = compose_project_calendar(db_project)

    # Convert Django Task objects to scheduler dataclasses through the shared
    # converter (ADR-0132), the single source of truth the Monte Carlo endpoint
    # also uses — so progress/actual fields and milestone normalisation can never
    # drift between the two engines (the cause of #1185). The suggest_approve gate
    # is a no-op for the deterministic CPM pass (which ignores PERT) but is passed
    # for parity so both paths run identical code.
    sched_tasks = build_sched_tasks(
        db_tasks,
        suggest_approve=db_project.estimation_mode == EstimationMode.SUGGEST_APPROVE,
    )

    # Convert Django Dependency objects to scheduler dataclasses. Drop any edge that
    # touches an excluded (recurring) task — its endpoint is absent from sched_tasks,
    # so handing it to the engine would create a dangling dependency. See ADR-0090.
    included_ids = {str(t.id) for t in db_tasks}
    # Dependency.live, not .objects: a soft-deleted edge is a deleted constraint.
    # Feeding it to the engine keeps a link the user removed in the UI binding the
    # persisted CPM dates forever (#3532).
    _deps_started = perf_counter()
    db_deps = list(
        Dependency.live.filter(predecessor__project_id=project_id)
        .only(*_DEP_SCHEDULE_FIELDS)
        .order_by("id")
    )
    _deps_seconds = perf_counter() - _deps_started
    sched_deps = [
        SchedDependency(
            predecessor_id=str(d.predecessor_id),
            successor_id=str(d.successor_id),
            dep_type=DependencyType(d.dep_type),
            lag=timedelta(days=d.lag),
        )
        for d in db_deps
        if str(d.predecessor_id) in included_ids and str(d.successor_id) in included_ids
    ]

    # Strip summary rows and fan their edges down to leaves before CPM (ADR-0105).
    # Shared with every Monte Carlo path since #3527 — one shaping step, one network.
    db_task_by_id = {str(t.id): t for t in db_tasks}
    graph = build_sched_graph(db_tasks, sched_tasks, sched_deps)
    children_map = graph.children_map
    summary_ids = graph.summary_ids
    leaf_tasks, expanded_deps = graph.tasks, graph.dependencies

    sched_project = SchedProject(
        # The engine rejects a non-str id; a caller may hand this a UUID (kombu's
        # JSON serializer round-trips uuid.UUID), so coerce rather than trust the hint.
        id=str(project_id),
        name=db_project.name,
        start_date=db_project.start_date,
        tasks=leaf_tasks,
        dependencies=expanded_deps,
        calendar=sched_calendar,
        # The stored plan honors recorded actuals (completed tasks pin, in-progress
        # tasks use remaining duration) always, and floors not-started work at the
        # data date: the PM's explicit status_date when set, otherwise today
        # (resolved once, above, as resolved_status_date — ADR-0752 §4, correcting
        # ADR-0132 §1). The deterministic CPM pass and the Monte Carlo forecast now
        # share this same resolution; the CPM path no longer passes a null
        # status_date raw (which previously meant "no floor at all").
        status_date=resolved_status_date,
    )

    _graph_seconds = perf_counter() - _graph_started - _deps_seconds
    _load_seconds += _deps_seconds
    record_stage(project_id, "load", _load_seconds, task_count=len(db_tasks))
    record_stage(project_id, "graph_build", _graph_seconds, task_count=len(leaf_tasks))

    _update(50, "Running CPM…")

    # Exceptions propagate to TaskRunTracker.__exit__, which marks the run FAILED
    # and broadcasts task_run_failed to connected clients. The manual CPM span
    # (#709) times the engine call and records the graph shape; it is a no-op span
    # unless OTel export is configured. Runs inside the enqueued Celery task span,
    # so the trace links the recompute back to the request that triggered it.
    with cpm_span(project_id, dependency_count=len(sched_deps)) as _cpm_span:
        _cpm_started = perf_counter()
        result = schedule(sched_project)
        _cpm_seconds = perf_counter() - _cpm_started
        _cpm_span.set_attribute(attributes.SCHEDULE_TASK_COUNT, len(result.tasks))
        _cpm_span.set_attribute(attributes.SCHEDULE_CRITICAL_COUNT, len(result.critical_path))
        _cpm_span.set_attribute(attributes.SCHEDULE_STAGE_SECONDS, _cpm_seconds)

    # Invariant self-check (#4689): counts violations, never raises or blocks.
    from trueppm_api.apps.scheduling.selfcheck import run_post_recompute_selfcheck

    _selfcheck_started = perf_counter()
    run_post_recompute_selfcheck(project_id, sched_project, result, cpm_seconds=_cpm_seconds)
    record_stage(
        project_id,
        "selfcheck",
        perf_counter() - _selfcheck_started,
        task_count=len(result.tasks),
    )
    # The engine's input is one instance per task and nothing reads it past the
    # self-check, so release it before the write-back allocates (#3831).
    del sched_tasks, sched_project, leaf_tasks, expanded_deps, sched_deps, graph

    _update(80, "Writing results…")
    _writeback_started = perf_counter()

    # Build a map from task id string to computed CPM values.
    result_map = {t.id: t for t in result.tasks}

    # Compute summary task dates by rolling up from their leaf descendants
    # (ADR-0105) via the shared helper, so this single-project write-back and the
    # program-scoped write-back derive summary dates through identical code.
    apply_summary_rollups(result_map, summary_ids, children_map, db_task_by_id)

    # Working-day duration for each rolled-up summary (#3530), on the project's own
    # composed calendar — the same one the CPM pass just ran on.
    summary_durations = summary_working_day_durations(
        result_map, summary_ids, db_task_by_id, {str(db_project.pk): sched_calendar}
    )

    # Driving-link flags (#2095): set in memory here and persisted via bulk_update
    # below (like Task CPM fields — no server_version bump).
    _apply_driving_flags(db_deps, result.driving_edges)

    # Apply CPM results to every task the engine returned, in memory; only the changed
    # rows are persisted (#4096) and take a fresh sync_seq; server_version is
    # intentionally NOT bumped — see _apply_cpm_results. old_cpm_dates snapshots
    # each task's dates before the overwrite so the shift-events helper can tell
    # which tasks actually moved (ADR-0207); moved_tasks is that same moved subset
    # as a list, and is what the ADR-0091 delta broadcast ships (#2573).
    # #1668: criticality before the overwrite, for the became-critical notice.
    old_critical = _critical_snapshot(db_tasks)
    (
        tasks_to_update,
        old_cpm_dates,
        moved_tasks,
        old_day_end,
        float_only_ids,
        link_only_tasks,
    ) = _apply_cpm_results(db_tasks, result_map, summary_durations)
    # Every computed value is now on the ORM rows; drop the engine's per-task output
    # and keep only the schedule-level fields read below (#3831).
    del result_map
    result = replace(result, tasks=[])

    # ADR-0752 §7: the suppression only makes sense once there is a prior
    # schedule to have moved *from*. A project's very first-ever CPM pass
    # transitions every task from null to computed — exactly like any other
    # first schedule, floor or no floor — and is not the "someone moved my
    # schedule" confusion this ADR guards against, so it is reported normally
    # (matching the existing null -> computed behavior). is_first_status_date_
    # floor_use still governs whether the armed flag gets persisted below,
    # regardless of this refinement, so the *next* recalculation is never
    # treated as arming again.
    is_arming_status_date_floor = is_first_status_date_floor_use and _had_prior_schedule(
        old_cpm_dates.values()
    )

    from django.db import transaction

    cpm_payload: dict[str, object] = {
        "project_finish": result.project_finish.isoformat(),
        "critical_path": result.critical_path,
        # The data date this run was actually computed against (ADR-0752 §4) —
        # echoed unconditionally (including on the arming run) so every consumer
        # of cpm_complete/task_run_completed/the schedule.recalculated webhook
        # knows which "today" produced these dates, mirroring the MC status_date
        # provenance convention (#2638).
        "status_date": resolved_status_date.isoformat(),
    }

    # Per-task CPM date deltas (ADR-0091). Broadcast the tasks whose dates just moved so
    # collaborators' Gantt bars slide in real time, with no full re-fetch. Built from
    # moved_tasks (already in scope, fields mutated in-memory) so it costs no query.
    # It MUST be the moved subset, not the full write-back set: a CPM pass re-assigns
    # every engine-returned row, so shipping tasks_to_update put any project over
    # CPM_DELTA_BROADCAST_CAP permanently into the truncated branch and turned every
    # single-field edit into a full paginated re-fetch per connected client (#2573).
    # Best-effort, same tier as cpm_complete. Field names mirror SyncTaskSerializer so the
    # web client can splice the payload straight into its task cache (and a future mobile
    # client could too); this is an optimization layer over the sync protocol, not a
    # replacement for it: the same rows also take a fresh sync_seq, so a client that
    # misses this broadcast gets them from its next delta pull. server_version is
    # intentionally NOT in the payload: clients splice these as optimistic CPM updates,
    # they are not a sync anchor (bulk_update bypasses VersionedModel.save(), ADR-0091).
    # Built via the shared helper so the single-project and program-pass deltas (and
    # their >CPM_DELTA_BROADCAST_CAP truncation) can never drift.
    #
    # Built INSIDE the atomic block below, after _bulk_write_cpm_results has re-read
    # the user-owned columns it ships (duration, planned_start) — building it here
    # would broadcast the load-time snapshot of a field a concurrent PATCH just
    # changed (#4371).

    # Persist results and mark the outbox row done in a single transaction, and
    # defer the board broadcasts to on_commit (#896). Previously the bulk_update
    # and the two broadcasts ran in autocommit, *before* the ScheduleRequest
    # status update — a failure on that update (e.g. a lost DB connection) left
    # clients showing CPM dates that were never committed. Wrapping the writes in
    # one atomic block and registering the broadcasts with transaction.on_commit
    # means clients only ever see dates that actually persisted; a rollback
    # broadcasts nothing. Default-arg binding pins the payloads so the deferred
    # callbacks can't late-bind a mutated value.
    # ADR-0120 D3 pre-write guard: a cross-project edge may have been accepted
    # while this single-project CPM was running. Re-check the escalation predicate
    # immediately before the write — if the program now has an accepted cross edge,
    # discard this (now program-FALSE) single-project result and hand off to the
    # program pass rather than persisting stale single-project dates. Cheap EXISTS.
    if _escalate_to_program(project_id, db_project.program_id):
        _settle_empty()
        return True

    # Per-task schedule-shift activity events (ADR-0207, #1604), built from the
    # mutated in-memory tasks and the project's active baseline. Written inside the
    # same atomic block as the writeback so they commit or roll back with it.
    # suppress_movement_events (ADR-0752 §7) withholds the cpm_recalculated rows
    # on this project's one-shot floor-arming recalculation only.
    schedule_shift_events = _build_schedule_shift_events(
        tasks_to_update,
        old_cpm_dates,
        _active_baseline_finishes([project_id]),
        suppress_movement_events=is_arming_status_date_floor,
        old_day_end=old_day_end,
        calendars={str(db_project.pk): sched_calendar},
    )

    # Broadcast-stage markers (#5340): on_commit callbacks run in registration order, so
    # the first marker fires just before the broadcasts and the second just after them.
    # The gap is the dispatch time; everything before it in the block (including the
    # COMMIT itself) is write-back. Unfired in a test's wrapping transaction, in which
    # case no broadcast span is emitted.
    _dispatch_marks: dict[str, float] = {}

    with transaction.atomic():
        # on-commit-ok: timing marker only, dispatches nothing
        transaction.on_commit(functools.partial(_mark_dispatch, _dispatch_marks, "start"))
        # Leaf `duration` is excluded on purpose (#4371): see _CPM_WRITE_FIELDS.
        _bulk_write_cpm_results(
            Task, summary_durations, moved_tasks, float_only_ids, link_only_tasks
        )
        # ADR-1477 §4/§6: stamp open changeset entries and tell downstream
        # assignees, in this write transaction. Every run, even one that re-dated
        # nothing. No new task, no new dispatch.
        already_told: set[tuple[Any, str]] = set()
        stamp_finish_after(
            [project_id],
            snapshot_at=run_snapshot_at,
            moved_tasks=moved_tasks,
            float_only_ids=float_only_ids,
            told=already_told,
        )
        # #1668: dependency-slip and became-critical notices, committed with the
        # dates they describe. Not on the floor-arming run (ADR-0752 §7), nor on a
        # run a calendar, start-date or re-anchor request caused.
        notify_schedule_transitions(
            tasks_to_update,
            old_cpm_dates,
            old_critical,
            skip_project_ids=(
                {project_id} if is_arming_status_date_floor or _movement_silent(claimed_ids) else ()
            ),
            already_told=already_told,
            driving_edges=result.driving_edges,
        )
        delta_payload = _member_cpm_delta(moved_tasks, float_only_ids)

        # #3531: materialize phase status beside the date rollup, same transaction.
        _, backlog_flips, status_changed = rollup_phase_statuses_detailed([project_id])
        # Known, accepted lock cycle: this takes a pending-row lock while holding task locks.
        _schedule_backlog_flip_recompute(backlog_flips)

        # ADR-1152 (#3578): the write-back above covers only the rows the engine
        # returned, which is the committed set. Rows that LEFT it keep their last
        # schedule forever unless something clears them, and nothing did — so a
        # groomed-out card was still read as current by the task serializer and by
        # nine project-level aggregates over Task.objects. Same atomic block as the
        # bulk_update on purpose: the committed set's new dates and the non-committed
        # set's nulls are one consistent picture, or neither lands.
        cleared_rows: list[tuple[Any, Any]] = []
        clear_uncommitted_cpm_output(Task, project_ids=[project_id], cleared_rows=cleared_rows)

        # Persist driving-link flags (#2095). bulk_update bypasses VersionedModel.save
        # so it never bumps server_version — is_driving is a derived CPM output, not a
        # user edit, and it is not in the sync payload, so no sync_seq is drawn.
        _persist_driving_flags_and_shift_events(db_deps, schedule_shift_events)

        # Mark the claimed outbox rows done so the drain knows they are served.
        retire_schedule_requests(claimed_ids)

        # ADR-0752 §4/§7: persist the one-shot arming flag (if this is the
        # first use of the floor) and register the on-commit broadcasts,
        # withholding the per-task movement broadcast on the arming run.
        # Extracted to its own function to keep this transaction block's
        # branching flat.
        _finalize_status_date_floor_arming(
            project_id,
            cpm_payload=cpm_payload,
            delta_payload=delta_payload,
            is_first_status_date_floor_use=is_first_status_date_floor_use,
            is_arming_status_date_floor=is_arming_status_date_floor,
            phase_status_changed=bool(status_changed),
        )
        # on-commit-ok: timing marker only, dispatches nothing
        transaction.on_commit(functools.partial(_mark_dispatch, _dispatch_marks, "end"))

        # Capture a project-grain forecast snapshot for drift history (ADR-0154,
        # #388). Strictly post-commit and best-effort: a capture failure must never
        # roll back the CPM write above. Any miss is backfilled by the daily-floor
        # task, so we do not need an outbox here.
        def _capture_forecast(pid: str = project_id) -> None:
            from trueppm_api.apps.scheduling.models import ForecastSnapshotTrigger
            from trueppm_api.apps.scheduling.services import safe_capture_forecast_snapshot

            safe_capture_forecast_snapshot(pid, ForecastSnapshotTrigger.RECOMPUTE)

        transaction.on_commit(_capture_forecast)

        # Last, after every task-row write above: the draw holds the project row lock
        # until commit (see _stamp_recomputed_rows).
        _stamp_recomputed_rows(Task, moved_tasks, cleared_rows)

    _dispatch_seconds = (
        _dispatch_marks["end"] - _dispatch_marks["start"] if len(_dispatch_marks) == 2 else None
    )
    record_stage(
        project_id,
        "writeback",
        perf_counter() - _writeback_started - (_dispatch_seconds or 0.0),
        task_count=len(tasks_to_update),
    )
    if _dispatch_seconds is not None:
        record_stage(project_id, "broadcast", _dispatch_seconds, task_count=len(moved_tasks))

    logger.info(
        "recalculate_schedule: updated %d of %d tasks for project %s (finish=%s)",
        len(moved_tasks),
        len(tasks_to_update),
        project_id,
        result.project_finish,
    )

    # Store CPM result summary for audit / frontend access. The list is replaced by
    # its count: TaskRun.result_summary is persisted and re-broadcast in
    # task_run_completed to every socket, and an all-critical 5k-task network made
    # that ~200 KB per recalc (#4656). Integrators read the full list from the
    # webhook payload below, which keeps it.
    if tracker is not None:
        tracker.set_result(_ws_cpm_summary(cpm_payload))  # type: ignore[attr-defined]

    # Dispatch schedule.recalculated webhook to external subscribers. Fired after
    # the transaction so subscribers are only notified of committed results.
    from trueppm_api.apps.webhooks.dispatch import dispatch_webhooks

    dispatch_webhooks(
        project_id=project_id,
        event_type="schedule.recalculated",
        payload=schedule_recalculated_payload(
            project_id,
            project_finish=cast("str", cpm_payload["project_finish"]),
            critical_path=cast("list[str]", cpm_payload["critical_path"]),
            status_date=cast("str", cpm_payload["status_date"]),
        ),
    )
    return False


def schedule_recalculated_payload(
    project_id: str,
    *,
    project_finish: str | None,
    critical_path: list[str],
    status_date: str | None,
) -> dict[str, object]:
    """The one ``schedule.recalculated`` webhook payload, for both CPM passes.

    The single-project pass and the program-scoped pass each used to build their own
    dict, so a subscriber's keys depended on whether the project's program held an
    accepted cross-project link: the program pass dropped ``critical_path`` and
    ``status_date``, which the docs and the WebSocket channel point integrators to this
    webhook for (#4656). Both passes now call this, so the key set cannot drift again.

    ``critical_path`` is the full list of critical task ids (the WebSocket frame carries
    only a count). On the program pass it is the member project's own slice of the
    program-true path. ``project_finish`` and ``status_date`` are ISO dates, ``None``
    only for a member with no schedulable work.
    """
    return {
        "project": project_id,
        "project_finish": project_finish,
        "critical_path": critical_path,
        "status_date": status_date,
    }


def _mark_dispatch(marks: dict[str, float], key: str) -> None:
    """Record when an ``on_commit`` marker fires, to time the broadcast dispatch (#5340).

    Registered before and after the write-back's broadcast registrations; the gap between
    the two firings is the dispatch stage. First firing wins, so a retried commit cannot
    stretch the interval.
    """
    from time import perf_counter

    marks.setdefault(key, perf_counter())


def _ws_cpm_summary(cpm_payload: dict[str, object]) -> dict[str, object]:
    """The WebSocket/``TaskRun`` form of the CPM payload: ``critical_count``, not the list.

    ``critical_path`` is one UUID per critical task, uncapped. It stays in the
    ``schedule.recalculated`` webhook payload, where integrators read it; the live
    channel and the persisted ``TaskRun.result_summary`` carry only how many (#4656).
    """
    summary = {k: v for k, v in cpm_payload.items() if k != "critical_path"}
    summary["critical_count"] = len(cast("list[str]", cpm_payload["critical_path"]))
    return summary


def _broadcast_cpm_complete(
    *,
    project_id: str,
    project_finish: str | None,
    critical_count: int,
    status_date: str | None,
    dates_changed: bool = False,
) -> None:
    """Emit ``cpm_complete`` with the one payload shape shared by both CPM passes.

    Both the single-project write-back (``_finalize_status_date_floor_arming``)
    and the program-scoped write-back (``_register_program_broadcasts``) route
    through this one function so the two passes can never again drift on this
    event's keys (#3776 — before this fix they built the payload as two
    separate dict *variables*, one carrying ``status_date`` and one not, and
    both landed in ``test_broadcast_payload_shape.py``'s unscannable bucket,
    which is exactly what let the drift go undetected). The literal dict below
    is what makes this call site — now the *only* ``cpm_complete`` call site —
    scannable by that gate instead of contributing two entries to it.

    ``critical_count`` replaces the old ``critical_path`` id list (#4656): the list
    was persisted to ``BoardEvent`` and fanned out to every socket on every recalc,
    and no client read it.

    Call from inside a ``transaction.on_commit()`` registration (via
    ``functools.partial`` to pin the arguments at registration time, matching
    the default-arg-binding pattern used elsewhere in this module) so clients
    only ever see a payload for a write that actually committed.

    ``status_date`` is the CPM data date this run resolved (ADR-0752 §4),
    echoed so a consumer knows which "today" produced these dates. On the
    program-scoped pass it is that member project's own resolved data date,
    which ``gather_program_schedule`` floors the member's open work at (#5178);
    ``None`` only for a member with no schedulable work, which nothing floored.

    ``dates_changed`` (#4659) is set only by the data-date arming run (ADR-0752
    §7), which moves task dates but withholds the per-task ``task_dates_updated``
    delta. Without it a live peer gets no signal that its task cache is stale
    (the fallback poll only runs while the socket is down). It is a bare
    "re-read the tasks" nudge: it names no task and carries no before/after date,
    so it publishes no movement — the client re-reads through REST, which
    re-applies the serializer's gating. The key is present only when true, so
    every other run's payload is unchanged. Both branches are literal dicts so
    the payload-shape scan still reads this call site.
    """
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    if dates_changed:
        broadcast_board_event(
            project_id=project_id,
            event_type="cpm_complete",
            payload={
                "project_finish": project_finish,
                "critical_count": critical_count,
                "status_date": status_date,
                "dates_changed": True,
            },
        )
        return
    broadcast_board_event(
        project_id=project_id,
        event_type="cpm_complete",
        payload={
            "project_finish": project_finish,
            "critical_count": critical_count,
            "status_date": status_date,
        },
    )


def _is_first_status_date_floor_use(project: Any) -> bool:
    """Whether this run is the first to resolve ``project``'s data date to today.

    ADR-0752 §4/§7: a project with no explicit ``status_date`` that has never been
    armed. Read from the state the run loaded the project in, before any write.
    Shared by the single-project and program passes so the two arm on one rule.
    """
    return project.status_date is None and project.status_date_floor_armed_at is None


def _had_prior_schedule(old_dates: Iterable[tuple[Any, Any, Any, Any]]) -> bool:
    """Whether any task had a computed date before this run (ADR-0752 §7).

    A first-use run only withholds movement events when there is a prior schedule
    to have moved *from*: a brand-new project's first pass is null -> computed and
    is reported normally. Applied per project in the program pass.
    """
    return any(old[0] is not None for old in old_dates)


def _persist_status_date_floor_armed(project_ids: Iterable[Any]) -> None:
    """Persist the one-shot ``status_date_floor_armed_at`` flag (ADR-0752 §7).

    A plain ``.update()`` bypasses ``VersionedModel.save()`` — no server_version
    bump, no history row, no mobile-sync pull — for this server-owned bookkeeping
    field, matching the existing ``recalculated_at`` pattern. Call inside the
    write-back's ``transaction.atomic()`` block so the flag commits or rolls back
    with the dates it armed.
    """
    from django.utils import timezone

    from trueppm_api.apps.projects.models import Project

    ids = list(project_ids)
    if ids:
        Project.objects.filter(pk__in=ids).update(status_date_floor_armed_at=timezone.now())


def _finalize_status_date_floor_arming(
    project_id: str,
    *,
    cpm_payload: dict[str, object],
    delta_payload: dict[str, object],
    is_first_status_date_floor_use: bool,
    is_arming_status_date_floor: bool,
    phase_status_changed: bool = False,
) -> None:
    """Persist the one-shot arming flag and register the on-commit CPM broadcasts.

    ADR-0752 §4/§7: ``is_first_status_date_floor_use`` marks the recalculation
    that first resolves this project's null ``status_date`` to today — the
    armed flag is persisted here so no later recalculation is ever treated as
    the first use again. ``is_arming_status_date_floor`` is the narrower
    condition that actually withholds the ADR-0091 ``task_dates_updated``
    per-task delta broadcast: first use *and* at least one task already had a
    prior computed date (i.e. this is a genuine correction to an established
    schedule, not a brand-new project's first-ever pass, which reports
    null -> computed transitions exactly like it always has). This is the
    pub/sub surface the §10 threat model names explicitly; suppressing only
    the ``cpm_recalculated`` TaskActivityEvent rows (see
    ``_build_schedule_shift_events``) and still firing this broadcast would
    let the same movement reach connected clients as ordinary activity through
    a different channel. ``cpm_complete`` still fires unconditionally,
    including on the arming run — it carries ``project_finish``/
    ``status_date``, not per-task movement, so it is not part of what §7
    suppresses.

    MUST be called from inside the writeback's ``transaction.atomic()`` block,
    matching ``_register_program_broadcasts`` below: the ``.update()`` call
    needs to commit or roll back with the Task writeback, and ``on_commit``
    callbacks must be registered before that block exits. Default-arg binding
    (and, for ``cpm_complete``, ``functools.partial``) pins each payload
    against late mutation.
    """

    from django.db import transaction

    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    if is_first_status_date_floor_use:
        _persist_status_date_floor_armed([project_id])

    # Routed through the shared _broadcast_cpm_complete() (#3776) so this and
    # the program-scoped pass can never again ship cpm_complete with different
    # keys. functools.partial evaluates its keyword arguments immediately,
    # pinning cpm_payload's fields at registration time exactly like the
    # default-arg pattern used for task_dates_updated just below. The casts
    # only narrow cpm_payload's declared dict[str, object] value type back to
    # what _run_schedule actually put there (str project_finish/status_date,
    # list[str] critical_path) — this function never sees a program-pass
    # cpm_payload, whose caller passes its own concretely-typed values instead.
    transaction.on_commit(
        functools.partial(
            _broadcast_cpm_complete,
            project_id=project_id,
            project_finish=cast("str", cpm_payload["project_finish"]),
            critical_count=len(cast("list[str]", cpm_payload["critical_path"])),
            status_date=cast("str", cpm_payload["status_date"]),
            # The arming run withholds the delta below; tell peers to re-read
            # instead (#4659). Only when something actually moved — an arming run
            # that changed no dates leaves every client's cache correct.
            # Also set when the phase-status rollup moved a phase (#3531): no per-task
            # delta carries status, so peers must re-read tasks or show it stale.
            dates_changed=(is_arming_status_date_floor and bool(delta_payload.get("count")))
            or phase_status_changed,
        )
    )

    # An empty delta (count 0, no truncation) tells a client nothing, yet it would
    # still fan out and persist an ADR-0236 replay row (#2599, ADR-0091 amendment).
    if not is_arming_status_date_floor and delta_payload.get("count"):

        def _broadcast_dates(pid: str = project_id, pay: dict[str, object] = delta_payload) -> None:
            broadcast_board_event(project_id=pid, event_type="task_dates_updated", payload=pay)

        transaction.on_commit(_broadcast_dates)


# ---------------------------------------------------------------------------
# Program-scoped CPM dispatch pass — ADR-0120 D3 (#1117)
# ---------------------------------------------------------------------------


def _movement_silent(claimed_ids: Iterable[Any]) -> bool:
    """Whether a run serving ``claimed_ids`` reports no task movement (#1668).

    True when any claimed outbox row carries a ``MOVEMENT_SILENT_REASONS`` reason (a
    calendar or project start change, a sample re-anchor). Read by id, whatever the
    row's status: the escalated program pass claims the single-project rows still
    DISPATCHED, so the reason reaches both passes. A run with no claimed row (a direct
    call) is not silenced.
    """
    from trueppm_api.apps.scheduling.models import MOVEMENT_SILENT_REASONS, ScheduleRequest

    ids = list(claimed_ids)
    return (
        bool(ids)
        and ScheduleRequest.objects.filter(id__in=ids, reason__in=MOVEMENT_SILENT_REASONS).exists()
    )


def _escalate_to_program(project_id: str, program_id: object) -> bool:
    """Dispatch the program-scoped pass instead of a single-project one, if needed.

    Returns ``True`` when the project's program has ≥1 accepted cross-project edge
    (ADR-0120 D3) and a ``recalculate_program_schedule`` was dispatched (best
    effort) — the caller must then return *without* writing single-project results,
    because a single-project CPM cannot see the cross-boundary demand and would
    persist program-FALSE floats/criticality. ``False`` keeps today's per-project
    path. If the dispatch itself fails (broker down) the outbox row stays
    DISPATCHED and the 10-minute orphan sweep re-escalates it — so this never
    silently drops the recompute.
    """
    if program_id is None:
        return False
    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.projects.program_schedule import program_has_accepted_cross_edges

    # The program pass leaves drafts out of its graph, its claim and its stamp, so a
    # draft that handed off would never be computed and its outbox row would stay
    # DISPATCHED for the drain to re-run forever. A draft schedules itself.
    if not visible_projects(Project.objects.filter(pk=project_id)).exists():
        return False

    if not program_has_accepted_cross_edges(program_id):
        return False
    try:
        recalculate_program_schedule.delay(str(program_id))
    except Exception:
        logger.exception(
            "recalculate_schedule: could not dispatch program pass for program %s "
            "— orphan recovery will re-escalate within 10 min",
            program_id,
        )
    return True


@idempotent_task(
    lock_key_template="schedule_lock:program:{0}",
    lock_ttl=300,
    on_contention="queue",
    queue_countdown=10,
    max_queue_attempts=30,
    autoretry_for=_RETRIABLE,
    retry_backoff=30,
    retry_backoff_max=300,
    retry_jitter=True,
    max_retries=3,
    soft_time_limit=480,
    time_limit=600,
    acks_late=True,
    reject_on_worker_lost=True,
)
def recalculate_program_schedule(self: object, program_id: str) -> None:
    """Run the merged, program-true CPM for one program and persist it (ADR-0120 D3).

    Escalated to from ``recalculate_schedule`` whenever a member project's program
    holds ≥1 accepted cross-project edge. It merges every member project's tasks
    and every accepted cross edge into one engine graph (the shared
    ``gather_program_schedule``), runs CPM once, writes program-true CPM fields back
    to every member project, fans the ``cpm_complete`` / ``task_dates_updated``
    broadcasts out to each member project's board channel (there is no program WS
    channel in 0.3 — the program view subscribes per member project), upserts any
    D4 sprint-boundary conflicts, and coalesces every member project's outbox row.

    Idempotent: a pure recompute, safe to run twice. ``schedule_lock:program:{id}``
    serializes program runs; ``max_queue_attempts`` is sized so contenders ride out
    a held lock rather than dropping, and the outbox orphan sweep is the backstop on
    a crash. The lock namespace is disjoint from the per-project ``schedule_lock:{id}``,
    but a per-project task can never *write* while escalation holds (it self-aborts
    at the pre-write guard), so the two never produce a torn write.
    """
    from django.utils import timezone

    run_started = timezone.now()
    progress = _ProgramRunProgress()
    try:
        _run_program_schedule(program_id, task=self, progress=progress)
    except SoftTimeLimitExceeded as exc:
        if progress.results_saved:
            # The write-back committed and its claimed rows were retired with it; the
            # limit fired in the post-commit follow-ups (commitment-risk detection,
            # webhooks). Recording "recompute timed out" or marking the members failed
            # would contradict dates that persisted, as the single-project pass already
            # avoids (#4421).
            logger.warning(
                "recalculate_program_schedule: soft time limit exceeded after the results "
                "for program %s were saved",
                program_id,
            )
            raise
        # #5214: nothing in the program pass handled the limit, so no member was marked.
        # #5436: the claimed outbox rows must be retired too. Left DISPATCHED, the drain
        # reads them as orphans after RECALC_ORPHAN_AFTER and dispatches the same
        # oversized pass again, every ten minutes with no end. A newer edit lands as a
        # fresh row this pass never claimed, so it still gets its own run.
        _end_timed_out_program_run(self, program_id, progress.claimed_ids, exc)
        _mark_program_members_failed(program_id, run_started)
        raise
    except Exception as exc:
        if _failure_is_final(self, exc):
            _mark_program_members_failed(program_id, run_started)
        raise

    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.scheduling.owed_forecast import queue_owed_forecasts

    # Here rather than inside the pass: a caller that runs the pass inline (the demo
    # landing overlay) records its own forecast and must not have a second one queued.
    queue_owed_forecasts(
        visible_projects(
            Project.objects.filter(program_id=program_id, is_deleted=False)
        ).values_list("pk", flat=True)
    )


@dataclass
class _ProgramRunProgress:
    """How far a program pass got, read by the task wrapper when the soft limit fires.

    ``claimed_ids`` are the outbox rows the pass claimed, retired on a timeout (#5436).
    ``results_saved`` is set once the write-back transaction commits; a limit after it
    is a follow-up overrunning, not a recompute that failed.
    """

    claimed_ids: list[Any] = field(default_factory=list)
    results_saved: bool = False


def _end_timed_out_program_run(
    task: object, program_id: str, claimed_ids: list[Any], exc: BaseException
) -> None:
    """Retire the rows a timed-out program pass claimed and leave an operator record.

    Mirrors the single-project pass's ``SoftTimeLimitExceeded`` branch. The task count
    in the log and the dead-letter row is what tells an operator the cause is program
    size rather than a recurring worker stall (#5436). Each step is independent so a
    failure to record cannot strand the retire.
    """
    from django.db.models import Count

    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import Project, Task
    from trueppm_api.apps.scheduling.deadletter import record_failed_task
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    ScheduleRequest.objects.filter(
        id__in=claimed_ids, status=ScheduleRequestStatus.DISPATCHED
    ).update(status=ScheduleRequestStatus.DONE)
    try:
        member_ids = list(
            visible_projects(
                Project.objects.filter(program_id=program_id, is_deleted=False)
            ).values_list("id", flat=True)
        )
        task_count = Task.objects.filter(project_id__in=member_ids, is_deleted=False).aggregate(
            n=Count("id")
        )["n"]
    except Exception:
        member_ids, task_count = [], -1
    message = (
        f"program {program_id} recompute timed out (soft time limit): "
        f"{len(member_ids)} member project(s), {task_count} task(s); "
        f"{len(claimed_ids)} outbox row(s) retired"
    )
    logger.error("recalculate_program_schedule: %s", message)
    try:
        request = task.request  # type: ignore[attr-defined]
        record_failed_task(
            task_name=getattr(task, "name", "unknown"),
            task_id=request.id or "unknown",
            args=[program_id],
            kwargs={},
            exception=type(exc)(message),
            project_id=None,
        )
    except Exception:
        logger.exception("recalculate_program_schedule: could not dead-letter %s", program_id)


class _CpmDeltaPlan(NamedTuple):
    """Which moved rows a ``task_dates_updated`` delta ships, and in which form."""

    full_rows: list[Any]
    float_rows: list[Any]
    truncated: bool
    float_truncated: bool


def _plan_cpm_delta(moved_tasks: list[Any], float_only_ids: set[str]) -> _CpmDeltaPlan:
    """Decide one project's delta shape (ADR-0091, amended by #2598).

    * At or under :data:`CPM_DELTA_BROADCAST_CAP` moved rows: every row ships in full,
      exactly as before the split existed — the common case, unchanged on the wire.
    * Over it, but at most that many *bar-moving* rows: split. The bar-moving rows
      ship in full (a bounded set — the edited task's downstream chain); float-only
      rows ship compact, or not at all above :data:`CPM_FLOAT_DELTA_BROADCAST_CAP`.
      This is the critical-path edit: few bars move, the whole network re-anchors.
    * More bars moved than the cap: ``truncated``, the client re-fetches.

    WHY the split never applies under the cap: a consumer that predates it reads
    only ``tasks``, so keeping every case that already spliced byte-identical means
    such a consumer loses nothing it had. Above the cap it used to re-fetch; it now
    splices the bars and keeps stale float until its next read.
    """
    if len(moved_tasks) <= CPM_DELTA_BROADCAST_CAP:
        return _CpmDeltaPlan(moved_tasks, [], truncated=False, float_truncated=False)
    bars = [t for t in moved_tasks if str(t.id) not in float_only_ids]
    if len(bars) > CPM_DELTA_BROADCAST_CAP:
        return _CpmDeltaPlan([], [], truncated=True, float_truncated=False)
    floats = [t for t in moved_tasks if str(t.id) in float_only_ids]
    if len(floats) > CPM_FLOAT_DELTA_BROADCAST_CAP:
        return _CpmDeltaPlan(bars, [], truncated=False, float_truncated=True)
    return _CpmDeltaPlan(bars, floats, truncated=False, float_truncated=False)


def _member_cpm_delta(
    moved_tasks: list[Any], float_only_ids: set[str] | None = None
) -> dict[str, object]:
    """Build one project's ``task_dates_updated`` delta payload (ADR-0091 shape).

    ``moved_tasks`` must be the *changed set* — only the rows whose CPM fields
    actually moved this pass — not the full write-back set. ``count`` is therefore
    the moved-task count in every branch, as ADR-0091 specifies. Mirrors the
    single-project delta exactly so a web client can splice program-pass results
    into its task cache the same way. The shape is chosen by :func:`_plan_cpm_delta`:
    whole, split (``tasks`` + compact ``float_tasks``, or ``float_truncated``), or
    ``truncated``.
    """
    plan = _plan_cpm_delta(moved_tasks, float_only_ids or set())
    if plan.truncated:
        return {"count": len(moved_tasks), "truncated": True}
    payload: dict[str, object] = {
        "count": len(moved_tasks),
        "tasks": [
            {
                "id": str(t.id),
                "early_start": t.early_start.isoformat() if t.early_start else None,
                "early_finish": t.early_finish.isoformat() if t.early_finish else None,
                "late_start": t.late_start.isoformat() if t.late_start else None,
                "late_finish": t.late_finish.isoformat() if t.late_finish else None,
                "total_float": t.total_float,
                "free_float": t.free_float,
                "is_critical": t.is_critical,
                "planned_start": t.planned_start.isoformat() if t.planned_start else None,
                "duration": t.duration,
                # ADR-0752: the task's span start, distinct from early_start's
                # remaining-work window. Reaches the same project subscribers
                # early_start already does — no new field-leak (ADR §10).
                "scheduled_start": t.scheduled_start.isoformat() if t.scheduled_start else None,
                "milestone_at_day_end": t.milestone_at_day_end,
            }
            for t in plan.full_rows
        ],
    }
    if plan.float_rows:
        # Positional, fixed order, append-only (ADR-0091 #2598 amendment): a keyed
        # object would repeat five key names per row and cost more than the values.
        payload["float_tasks"] = [
            [
                str(t.id),
                t.late_start.isoformat() if t.late_start else None,
                t.late_finish.isoformat() if t.late_finish else None,
                t.total_float,
                t.free_float,
            ]
            for t in plan.float_rows
        ]
    if plan.float_truncated:
        payload["float_truncated"] = True
    return payload


def _member_critical_path(graph: Any, crit_order: list[str], project_id: Any) -> list[str]:
    """One member project's slice of the program-true critical path, in engine order."""
    return [
        tid
        for tid in crit_order
        if tid in graph.db_task_by_id and graph.db_task_by_id[tid].project_id == project_id
    ]


def _register_program_broadcasts(
    graph: Any,
    by_project: dict[object, list[Any]],
    moved_by_project: dict[object, list[Any]],
    crit_order: list[str],
    status_changed_projects: set[Any] | None = None,
    float_only_ids: set[str] | None = None,
    arming_project_ids: set[Any] | None = None,
) -> None:
    """Register each member project's post-commit broadcasts for a program pass.

    Ships a ``cpm_complete`` (full program-true critical path restricted to the
    project) and ``task_dates_updated`` delta per project, plus a forecast-capture,
    all deferred to commit (#896) so clients only ever see dates that persisted; a
    rollback broadcasts nothing. MUST be called from inside the writeback's
    ``transaction.atomic()`` block. Default-arg binding (``task_dates_updated``,
    the forecast capture) and ``functools.partial`` (``cpm_complete``, via the
    shared ``_broadcast_cpm_complete()``) both pin each project's payload against
    late mutation from this loop's next iteration.

    Two groupings, deliberately: ``by_project`` is the full write-back set and
    defines each project's ``project_finish`` (an *unmoved* late task still sets
    where finish sits), while ``moved_by_project`` is the changed subset the
    ADR-0091 delta ships (#2573). Collapsing them would either mis-report the
    finish or re-introduce the full-project delta.

    ``arming_project_ids`` are the members on their ADR-0752 §7 data-date arming
    run, as in ``_finalize_status_date_floor_arming``: their per-task delta is
    withheld and their ``cpm_complete`` carries ``dates_changed`` instead when
    anything moved (#4659).
    """
    from django.db import transaction

    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    arming = arming_project_ids or set()
    for p in graph.member_projects:
        pid = str(p.id)
        project_tasks = by_project.get(p.id, [])
        # The project's full program-true critical path — every critical task in this
        # project, NOT just the ones whose dates moved this pass (a client that
        # replaces its critical-path state on cpm_complete must get the whole set,
        # matching the single-project _run_schedule which ships the full path).
        project_crit = _member_critical_path(graph, crit_order, p.id)
        project_finish = max(
            (t.early_finish for t in project_tasks if t.early_finish is not None),
            default=None,
        )
        delta_payload = _member_cpm_delta(moved_by_project.get(p.id, []), float_only_ids)
        is_arming = p.id in arming

        def _dates(pid: str = pid, pay: dict[str, object] = delta_payload) -> None:
            broadcast_board_event(project_id=pid, event_type="task_dates_updated", payload=pay)

        def _capture(pid: str = pid) -> None:
            from trueppm_api.apps.scheduling.models import ForecastSnapshotTrigger
            from trueppm_api.apps.scheduling.services import safe_capture_forecast_snapshot

            safe_capture_forecast_snapshot(pid, ForecastSnapshotTrigger.RECOMPUTE)

        # Routed through the shared _broadcast_cpm_complete() (#3776) so this
        # pass and the single-project write-back can never again ship
        # cpm_complete with different keys. status_date is this member's own
        # data date, which the program pass floored its open work at (#5178).
        # functools.partial pins pid/project_finish/project_crit at this loop
        # iteration, same as the default-arg pattern _dates and _capture use
        # just above.
        transaction.on_commit(
            functools.partial(
                _broadcast_cpm_complete,
                project_id=pid,
                project_finish=project_finish.isoformat() if project_finish else None,
                critical_count=len(project_crit),
                status_date=(
                    graph.data_dates[p.id].isoformat() if p.id in graph.data_dates else None
                ),
                dates_changed=(is_arming and bool(delta_payload.get("count")))
                or p.id in (status_changed_projects or ()),
            )
        )
        # Skip the empty frame: in a program pass every member the edit did not
        # touch would otherwise get one (#2599). Withheld on the arming run.
        if not is_arming and delta_payload.get("count"):
            transaction.on_commit(_dates)
        transaction.on_commit(_capture)


_UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)


def _offending_project_id(exc: SchedulerError, member_ids: list[Any]) -> str | None:
    """The member project owning the task a scheduler refusal names, if it can tell.

    Same attribution as the on-read path's ``_raise_invalid_input``: a cycle carries
    its task ids, other refusals embed the task uuid in the message. Any uuid is
    matched, not only ``Task '<uuid>'``, because the summary-link refusal words it
    "summary task '<uuid>'".
    """
    from trueppm_scheduler import CyclicDependencyError

    from trueppm_api.apps.projects.models import Task

    if isinstance(exc, CyclicDependencyError):
        task_ids = [str(t) for t in exc.cycle]
    else:
        task_ids = _UUID_RE.findall(str(exc))
    if not task_ids:
        return None
    for task_id in task_ids:
        project_id = (
            Task.objects.filter(id=task_id, project_id__in=member_ids)
            .values_list("project_id", flat=True)
            .first()
        )
        if project_id is not None:
            return str(project_id)
    return None


def _end_refused_program_run(
    task: object,
    program_id: str,
    member_ids: list[Any],
    claimed_ids: list[Any],
    exc: SchedulerError,
) -> None:
    """End a program pass the scheduler refused, without a retry loop or a silent failure.

    The program pass has no ``TaskRunTracker`` of its own, so without this the
    refusal reached the worker as a bare exception: no TaskRun, no event for any
    member project's client, and the claimed outbox rows stayed DISPATCHED for the
    drain to re-dispatch every ten minutes. A failed ``scheduling.recalculate`` run is
    recorded per member project, which is what each project's client already listens
    for. Only the rows this pass claimed are retired, as DONE, so a row dispatched by a
    concurrent edit still gets its own pass.

    The retire comes first and each member is recorded independently: a member
    deleted while the pass ran raises ``TaskRunProjectGone`` from its tracker, and that
    must not strand the claimed rows or the other members' signals.
    """
    from django.utils import timezone

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.scheduling.deadletter import record_failed_task
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus
    from trueppm_api.apps.taskruns.tracker import TaskRunProjectGone, TaskRunTracker

    logger.warning(
        "recalculate_program_schedule: program %s holds input the scheduler refuses: %s",
        program_id,
        exc,
    )
    ScheduleRequest.objects.filter(
        id__in=claimed_ids, status=ScheduleRequestStatus.DISPATCHED
    ).update(status=ScheduleRequestStatus.DONE)
    # #5186: no member was recomputed, so every member's stored dates are stale, not
    # only the offender's. Same bookkeeping write as ``_mark_schedule_failed``; the
    # program success path clears it for every member.
    Project.objects.filter(pk__in=member_ids).update(schedule_failed_at=timezone.now())
    # ADR-0120 D5: the raw message embeds the offending task's id and estimate values,
    # which the on-read path withholds from callers who cannot read that project. A run
    # is readable by every member of its own project, so only the project that owns
    # the offending task gets the actionable text; the rest get a generic one. The
    # unredacted text stays on the operator-only FailedTask below. When the offender
    # cannot be attributed, nobody gets the raw text.
    owner_id = _offending_project_id(exc, member_ids)
    generic = SchedulerError(
        "The program schedule could not be recalculated because of a problem in "
        "another project in this program. Ask a member of that project to resolve it."
    )
    for member_id in member_ids:
        try:
            with TaskRunTracker(
                task, project_id=str(member_id), task_name="scheduling.recalculate"
            ):
                raise exc if str(member_id) == owner_id else generic
        except (SchedulerError, TaskRunProjectGone):
            pass
    # The replay args must be the program id: a requeue re-runs the task with
    # ``failed.args``, and a project id there is "program not found" with nothing
    # recalculated. The failure belongs to the program, so no single member is blamed.
    request = task.request  # type: ignore[attr-defined]
    record_failed_task(
        task_name=getattr(task, "name", "unknown"),
        task_id=request.id or "unknown",
        args=[program_id],
        kwargs={},
        exception=exc,
        project_id=None,
    )


def apply_program_result(graph: Any) -> tuple[dict[str, int], _AppliedCpm]:
    """Write a merged pass's result onto the graph's task rows, in memory only.

    Shared by the program pass, which then persists the rows, and the commit moment,
    which freezes them into Baseline v1 before that pass has run. One implementation,
    because v1 has to equal what the pass stores, summary spans and milestone days
    included. ``graph.result`` must not be ``None``.

    Returns:
        The working-day duration of each summary row (#3530), and
        :func:`_apply_cpm_results`' output.
    """
    from trueppm_api.apps.scheduling.services import apply_summary_rollups

    summary_ids = graph.summary_ids
    # Roll summary dates up from leaves through the shared helper (parity with the
    # single-project write-back).
    apply_summary_rollups(graph.result_map, summary_ids, graph.children_map, graph.db_task_by_id)
    # ADR-0120 D3 holds one calendar per member project, so each summary is measured
    # on its own project's working week rather than a single program-wide one.
    summary_durations = summary_working_day_durations(
        graph.result_map, summary_ids, graph.db_task_by_id, graph.calendars
    )
    return summary_durations, _apply_cpm_results(
        graph.db_task_by_id.values(), graph.result_map, summary_durations
    )


def _run_program_schedule(
    program_id: str,
    task: object | None = None,
    progress: _ProgramRunProgress | None = None,
) -> None:
    """Gather, run, and persist the program-true schedule for ``program_id``.

    Extracted from the Celery task for testability — exercised directly by the
    program-pass tests without a broker.
    """
    from django.utils import timezone as _tz

    from trueppm_api.apps.projects.amend import stamp_finish_after
    from trueppm_api.apps.projects.schedule_notices import notify_schedule_transitions

    # The run's input snapshot time (ADR-1477 §4): taken before any input is read.
    run_snapshot_at = _tz.now()
    from django.db import transaction
    from django.utils import timezone

    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import (
        Dependency,
        Program,
        Project,
        Task,
        TaskActivityEvent,
    )
    from trueppm_api.apps.projects.program_schedule import gather_program_schedule
    from trueppm_api.apps.projects.slip_conflict import detect_and_upsert_slip_conflicts
    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus
    from trueppm_api.apps.scheduling.services import rollup_phase_statuses_detailed
    from trueppm_api.apps.webhooks.dispatch import dispatch_webhooks

    try:
        program = Program.objects.get(pk=program_id, is_deleted=False)
    except Program.DoesNotExist:
        logger.warning("recalculate_program_schedule: program %s not found, skipping", program_id)
        return

    # Drafts are excluded (#2962/#3128) to stay consistent with
    # ``gather_program_schedule``, which drops them from the merged graph. If this
    # list still carried a draft, the pass would stamp ``recalculated_at`` on a
    # project it never scheduled and drain its ScheduleRequests against a result
    # that does not mention it.
    member_ids = list(
        visible_projects(
            Project.objects.filter(program_id=program_id, is_deleted=False)
        ).values_list("id", flat=True)
    )
    if not member_ids:
        return

    # CLAIM before reading data: capture exactly the member outbox rows that are
    # already DISPATCHED. Only these row ids are marked DONE at the end, so a row
    # dispatched *after* this point (a concurrent edit while we run) is never
    # swallowed — it lands a fresh row and is serviced by the next pass.
    claimed_ids = list(
        ScheduleRequest.objects.filter(
            project_id__in=member_ids, status=ScheduleRequestStatus.DISPATCHED
        ).values_list("id", flat=True)
    )
    # Lets the task wrapper retire exactly these rows if the soft limit fires
    # anywhere below (#5436).
    run = progress or _ProgramRunProgress()
    run.claimed_ids.extend(claimed_ids)

    try:
        graph = gather_program_schedule(program, enforce_max=False)
    except SchedulerError as exc:
        if task is None:
            # A direct caller (the demo overlay) has no task to record against and
            # used to get the exception; keep that rather than swallowing it.
            raise
        _end_refused_program_run(task, program_id, member_ids, claimed_ids, exc)
        return

    if graph.result is not None and graph.engine_project is not None:
        # Invariant self-check (#4689) on the persisted program pass, the one whose
        # floats and criticality are written back. Counts violations, never raises.
        # The on-read program view schedules the same merge but persists nothing,
        # so it is not checked.
        from trueppm_api.apps.scheduling.selfcheck import run_post_recompute_selfcheck

        run_post_recompute_selfcheck(
            program_id,
            graph.engine_project,
            graph.result,
            cpm_seconds=graph.cpm_seconds,
            scope="program",
        )
        # The merged engine input is read by the self-check only (#3831).
        graph.engine_project = None

    now = timezone.now()
    tasks_to_update: list[Task] = []
    # The subset of tasks_to_update whose CPM fields actually moved — what the
    # ADR-0091 delta broadcast ships (#2573).
    moved_tasks: list[Task] = []
    # Of those, the ones whose only change is late dates / float (#2598).
    float_only_ids: set[str] = set()
    # Rows whose only change is the link-instant hand-back: written, not shipped (#5089).
    link_only_tasks: list[Task] = []
    # Driving-link flags across every member project (#2095), persisted alongside
    # the task write-back below. Empty when the program has no schedulable result.
    program_db_deps: list[Dependency] = []
    # Snapshot CPM dates before overwrite, for the schedule-shift events (ADR-0207).
    old_cpm_dates: dict[str, tuple[Any, Any, Any, Any]] = {}
    old_day_end: dict[str, bool] = {}
    old_critical: dict[str, bool] = {}
    # Summary-row working-day durations (#3530); empty when nothing was scheduled.
    summary_durations: dict[str, int] = {}
    if graph.result is not None:
        # #1668: criticality before the overwrite, for the became-critical notice.
        old_critical = _critical_snapshot(graph.db_task_by_id.values())
        # Full write-back across every member project (the program pass is coarse;
        # incremental subgraph writes are a later optimization). Shared helper with
        # _run_schedule, so field assignment — milestone single-point normalisation
        # and summary working-day duration included — can never drift.
        (
            summary_durations,
            (
                tasks_to_update,
                old_cpm_dates,
                moved_tasks,
                old_day_end,
                float_only_ids,
                link_only_tasks,
            ),
        ) = apply_program_result(graph)

        # Driving-link flags across the program (#2095), same shared helper as the
        # single-project path; summary-level edges stay non-driving.
        # Dependency.live: the driving-link flag is a CPM output, and the program
        # graph this result came from already excluded soft-deleted edges
        # (gather_program_schedule). Writing flags to a deleted edge would be
        # scoring a constraint that is not in the network (#3532).
        program_db_deps = list(
            Dependency.live.filter(predecessor__project_id__in=member_ids).only(
                *_DEP_SCHEDULE_FIELDS
            )
        )
        _apply_driving_flags(program_db_deps, graph.result.driving_edges)

    # Group the full write-back set by project — this is what defines each member
    # project's finish (an unmoved late task still sets where finish sits).
    by_project: dict[object, list[Task]] = {}
    for t in tasks_to_update:
        by_project.setdefault(t.project_id, []).append(t)

    # And the moved subset by project — this is what the ADR-0091 delta ships, so a
    # program pass over many member projects does not force every subscriber into
    # the truncated full-refetch branch (#2573).
    moved_by_project: dict[object, list[Task]] = {}
    for t in moved_tasks:
        moved_by_project.setdefault(t.project_id, []).append(t)

    # Program-true critical path restricted to each project (clients consuming a
    # project's cpm_complete expect that project's critical ids).
    crit_order = list(graph.result.critical_path) if graph.result is not None else []

    # ADR-0752 §7, per member: the program pass floors each member's open work at
    # its own data date (#5178), so a member with no status_date that was never
    # armed is on its arming run here, exactly as in _run_schedule (which hands off
    # to this pass before its own arming step). Only members the floor reached
    # (those with schedulable work) are armed, matching the single pass's early
    # return for a project with none; the movement suppression further needs a
    # prior schedule, per project.
    first_use_ids = {
        p.id
        for p in graph.member_projects
        if p.id in graph.data_dates and _is_first_status_date_floor_use(p)
    }
    old_dates_by_project: dict[Any, list[tuple[Any, Any, Any, Any]]] = {}
    for tid, old in old_cpm_dates.items():
        old_dates_by_project.setdefault(graph.db_task_by_id[tid].project_id, []).append(old)
    arming_ids = {
        pid for pid in first_use_ids if _had_prior_schedule(old_dates_by_project.get(pid, ()))
    }

    # Per-task schedule-shift activity events across every member project (ADR-0207),
    # keyed off each project's own active baseline for the drift crossings.
    schedule_shift_events = _build_schedule_shift_events(
        tasks_to_update,
        old_cpm_dates,
        _active_baseline_finishes(member_ids),
        suppress_movement_project_ids=arming_ids,
        old_day_end=old_day_end,
        calendars=graph.calendars,
    )

    with transaction.atomic():
        # Same split as the single-project pass: leaf `duration` is never
        # written back, so a concurrent edit anywhere in the program survives
        # (#4371). See _CPM_WRITE_FIELDS.
        _bulk_write_cpm_results(
            Task, summary_durations, moved_tasks, float_only_ids, link_only_tasks
        )
        # ADR-1477 §4/§6, as in the single-project pass: every member, every run.
        already_told: set[tuple[Any, str]] = set()
        stamp_finish_after(
            member_ids,
            snapshot_at=run_snapshot_at,
            moved_tasks=moved_tasks,
            float_only_ids=float_only_ids,
            told=already_told,
        )
        # #1668, as in the single-project pass; arming members are skipped. A
        # movement-silent request on any member silences every member: the program
        # pass moves them as one network, so a start-date shift in one project is what
        # moved its cross-project successors in another.
        notify_schedule_transitions(
            tasks_to_update,
            old_cpm_dates,
            old_critical,
            skip_project_ids=member_ids if _movement_silent(claimed_ids) else arming_ids,
            already_told=already_told,
            driving_edges=graph.result.driving_edges if graph.result is not None else (),
        )

        # #3531: phase status rollup for every member project, same transaction.
        _, backlog_flips, status_changed_projects = rollup_phase_statuses_detailed(member_ids)
        _schedule_backlog_flip_recompute(backlog_flips)

        # ADR-1152 (#3578): mirror of the single-project clear. Scoped to every member
        # project, NOT to the schedulable subset — a member whose whole committed set
        # was groomed away contributes no rows to `tasks_to_update` yet is precisely
        # the project holding the most residue. This also covers the two
        # escalate-to-program returns in _run_schedule, which deliberately clear
        # nothing themselves because the program run is the sole writer while
        # escalation holds (ADR-0120 D3).
        cleared_rows: list[tuple[Any, Any]] = []
        clear_uncommitted_cpm_output(Task, project_ids=member_ids, cleared_rows=cleared_rows)

        # Persist driving-link flags (#2095) — bulk_update, no server_version bump.
        if program_db_deps:
            _bulk_update_in_batches(Dependency.objects, program_db_deps, ["is_driving"])

        if schedule_shift_events:
            TaskActivityEvent.objects.bulk_create(
                schedule_shift_events, batch_size=_WRITEBACK_BATCH_SIZE
            )

        # Coalesce: mark exactly the claimed member outbox rows done (DISPATCHED →
        # DONE). Filtering on DISPATCHED avoids racing the drain's orphan recovery.
        if claimed_ids:
            ScheduleRequest.objects.filter(
                id__in=claimed_ids, status=ScheduleRequestStatus.DISPATCHED
            ).update(status=ScheduleRequestStatus.DONE)

        # Stamp recalculated_at on every member project so each project's Schedule
        # view clears its "recalculating" badge (#1053), bulk to skip history.
        Project.objects.filter(pk__in=member_ids).update(
            recalculated_at=now, schedule_failed_at=None
        )

        # ADR-0752 §7: persist the one-shot arming flag with the dates it armed.
        _persist_status_date_floor_armed(first_use_ids)

        # D4 sprint-boundary firewall: detect and upsert cross-project slip
        # conflicts in the same transaction as the write-back, so a conflict is
        # never visible against dates that did not commit.
        if graph.result is not None:
            detect_and_upsert_slip_conflicts(graph)

        # Per-project broadcasts + forecast capture, deferred to commit (#896) so
        # clients only ever see dates that persisted. Registered from inside this
        # atomic block so the on_commit callbacks are tied to this transaction.
        _register_program_broadcasts(
            graph,
            by_project,
            moved_by_project,
            crit_order,
            status_changed_projects,
            float_only_ids=float_only_ids,
            arming_project_ids=arming_ids,
        )

        # Last, after every task-row write above, one draw per member project: the
        # draw holds that project's row lock until commit (see _stamp_recomputed_rows).
        _stamp_recomputed_rows(Task, moved_tasks, cleared_rows)
        # After the draw, so the pass's own stamps are part of the version it leaves.
        from trueppm_api.apps.scheduling.services import recalculated_version_expr

        Project.objects.filter(pk__in=member_ids).update(
            recalculated_version=recalculated_version_expr()
        )

    run.results_saved = True

    logger.info(
        "recalculate_program_schedule: program %s — %d member project(s), %d of %d task(s) updated",
        program_id,
        len(member_ids),
        len(moved_tasks),
        len(tasks_to_update),
    )

    # schedule.recalculated webhook per member project, after commit.
    from trueppm_api.apps.projects.commitment_risk import detect_commitment_at_risk
    from trueppm_api.apps.scheduling.headline_forecast import note_headline_forecast_kind

    for p in graph.member_projects:
        pid = str(p.id)
        note_headline_forecast_kind(pid)
        detect_commitment_at_risk(pid)
        project_tasks = by_project.get(p.id, [])
        project_finish = max(
            (t.early_finish for t in project_tasks if t.early_finish is not None),
            default=None,
        )
        dispatch_webhooks(
            project_id=pid,
            event_type="schedule.recalculated",
            payload=schedule_recalculated_payload(
                pid,
                project_finish=project_finish.isoformat() if project_finish else None,
                critical_path=_member_critical_path(graph, crit_order, p.id),
                status_date=(
                    graph.data_dates[p.id].isoformat() if p.id in graph.data_dates else None
                ),
            ),
        )
