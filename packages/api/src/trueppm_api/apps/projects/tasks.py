"""Celery tasks for the projects app — sprint close drain + burndown beat.

The transactional outbox pattern from ``apps/scheduling`` is mirrored here
for sprint close: the API endpoint inserts a ``SprintCloseRequest`` row in
the same DB transaction as the state change and returns 202 Accepted; this
drain task picks up PENDING rows and applies the actual close transition
under ``select_for_update`` (so concurrent drains never double-close).

See ADR-0037 for the full spec.
"""

from __future__ import annotations

import logging
from datetime import date, datetime, time, timedelta, tzinfo
from typing import Any

from celery import shared_task
from celery.exceptions import SoftTimeLimitExceeded
from django.core.cache import cache
from django.db import transaction
from django.db.models import F
from django.utils import timezone

from trueppm_api.core.idempotent import idempotent_task
from trueppm_api.core.sweep_cursor import clear_cursor, rotate_after_cursor, save_cursor

logger = logging.getLogger(__name__)

EXPORT_MAX_RETRIES = 3  # ADR-0219 §Durable Execution item 8
EXPORT_ORPHAN_WINDOW_MINUTES = 5  # ADR-0219 §Durable Execution item 3
EXPORT_DRAIN_BATCH_SIZE = 10
# A pending or running export job older than this is failed by the drain (#2400).
# One attempt is hard-killed at 660 s, and a job gets EXPORT_MAX_RETRIES + 1
# attempts with 10/20/40 s backoff: about 46 minutes in the worst case. Two hours
# is well past that, so a job this old has no worker left that will finish it
# (a lost worker, a broker that dropped the message). Failing it clears the
# encryption params it holds and stops it answering every later encrypted
# request for the same export with a 409.
EXPORT_STALE_JOB_MINUTES = 120
DEFAULT_EXPORT_RETENTION_DAYS = 7  # ADR-0219 §Durable Execution item 6 (shared with ADR-0174)

# Rows one purge run may reap, shared by the export and import purges (#2615).
# Sized so a full batch of storage DELETE round-trips finishes well inside the
# 55 s soft limit those tasks carry; a larger backlog drains over several runs.
PURGE_BATCH_SIZE = 500


# ---------------------------------------------------------------------------
# Config-change notices — outbox worker, drain, purge (#3009, ADR-1174)
# ---------------------------------------------------------------------------

# Pending rows younger than this are left to their own on-commit dispatch, which
# may still be in flight; the drain only picks up what that dispatch stranded.
CONFIG_NOTICE_ORPHAN_WINDOW = timedelta(minutes=5)
# Past this a dispatched or running row is presumed lost. Well clear of the emit's
# 150 s hard time limit, so a live emit is never re-driven underneath itself.
CONFIG_NOTICE_RECOVERY_WINDOW = timedelta(minutes=10)
CONFIG_NOTICE_DRAIN_BATCH_SIZE = 100
CONFIG_NOTICE_RETENTION = timedelta(days=7)


@idempotent_task(
    lock_key_template="config_notice:{0}",
    lock_ttl=180,
    on_contention="skip",
    soft_time_limit=120,
    time_limit=150,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.emit_config_notice",
)
def emit_config_notice(self: object, request_id: str) -> None:
    """Emit one queued config-change notice.

    Idempotent on the outbox row: the business logic claims it with a conditional
    UPDATE and no-ops on a row that is running elsewhere or already finished, so a
    drain re-dispatch racing the on-commit dispatch sends the notice once.

    Args:
        request_id: ConfigNoticeRequest UUID string.
    """
    from trueppm_api.apps.projects.config_notice import run_config_notice_request

    run_config_notice_request(request_id)


@idempotent_task(
    lock_key_template="drain_config_notice_requests",
    lock_ttl=60,
    on_contention="skip",
    soft_time_limit=25,
    time_limit=30,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.drain_config_notice_requests",
)
def drain_config_notice_requests(self: object) -> None:
    """Recover lost config-notice rows and dispatch stranded pending ones.

    Runs every 30 seconds via Celery Beat. The singleton lock plus
    ``on_contention="skip"`` means an overlapping tick is dropped rather than
    queued — the next tick covers it.
    """
    _do_config_notice_drain()


@idempotent_task(
    lock_key_template="purge_old_config_notice_requests",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.purge_old_config_notice_requests",
)
def purge_old_config_notice_requests(self: object) -> None:
    """Delete done/dead ConfigNoticeRequest rows older than seven days. Nightly."""
    _do_config_notice_purge()


def _do_config_notice_drain() -> None:
    """Business logic for drain_config_notice_requests — extracted for testability."""
    from trueppm_api.apps.projects.config_notice import MAX_CONFIG_NOTICE_ATTEMPTS
    from trueppm_api.apps.projects.models import ConfigNoticeRequest, ConfigNoticeRequestStatus

    now = timezone.now()
    stale = ConfigNoticeRequest.objects.filter(
        status__in=[ConfigNoticeRequestStatus.DISPATCHED, ConfigNoticeRequestStatus.RUNNING],
        claimed_at__lt=now - CONFIG_NOTICE_RECOVERY_WINDOW,
    )
    abandoned = stale.filter(attempt_count__gte=MAX_CONFIG_NOTICE_ATTEMPTS).update(
        status=ConfigNoticeRequestStatus.DEAD, completed_at=now
    )
    recovered = stale.filter(attempt_count__lt=MAX_CONFIG_NOTICE_ATTEMPTS).update(
        status=ConfigNoticeRequestStatus.PENDING, celery_task_id=""
    )
    if abandoned:
        logger.error(
            "drain_config_notice_requests: abandoned %d notice(s) after %d attempts",
            abandoned,
            MAX_CONFIG_NOTICE_ATTEMPTS,
        )
    if recovered:
        logger.warning("drain_config_notice_requests: recovered %d lost notice(s)", recovered)

    pending = list(
        ConfigNoticeRequest.objects.filter(
            status=ConfigNoticeRequestStatus.PENDING,
            requested_at__lt=now - CONFIG_NOTICE_ORPHAN_WINDOW,
        )
        .order_by("requested_at")
        .values_list("pk", flat=True)[:CONFIG_NOTICE_DRAIN_BATCH_SIZE]
    )
    dispatched = 0
    for pk in pending:
        try:
            result = emit_config_notice.delay(str(pk))
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.warning(
                "drain_config_notice_requests: broker unavailable — %d notice(s) stay pending",
                len(pending) - dispatched,
            )
            break
        # Conditional: a concurrent on-commit dispatch may already have moved it.
        ConfigNoticeRequest.objects.filter(pk=pk, status=ConfigNoticeRequestStatus.PENDING).update(
            status=ConfigNoticeRequestStatus.DISPATCHED,
            celery_task_id=str(result.id),
            claimed_at=now,
        )
        dispatched += 1

    if dispatched:
        logger.info("drain_config_notice_requests: dispatched=%d", dispatched)


def _do_config_notice_purge() -> None:
    """Business logic for purge_old_config_notice_requests — extracted for testability."""
    from trueppm_api.apps.projects.models import ConfigNoticeRequest, ConfigNoticeRequestStatus

    deleted, _ = ConfigNoticeRequest.objects.filter(
        status__in=[ConfigNoticeRequestStatus.DONE, ConfigNoticeRequestStatus.DEAD],
        requested_at__lt=timezone.now() - CONFIG_NOTICE_RETENTION,
    ).delete()
    logger.info("purge_old_config_notice_requests: deleted %d row(s)", deleted)


# ---------------------------------------------------------------------------
# close_sprint — applies a single SprintCloseRequest
# ---------------------------------------------------------------------------


# How many times a close may be attempted before the request is abandoned, and
# how long a failed one waits before the drain re-queues it (#2894). The budget
# is enforced by the drain rather than by the Celery decorator's ``max_retries``
# — see the exception handler in close_sprint for why a broker-level retry
# cannot work here.
_MAX_CLOSE_ATTEMPTS = 3
_CLOSE_RETRY_BACKOFF = timedelta(seconds=60)
# Per-sweep caps. Fresh closes and retries draw from separate dispatch budgets so
# neither can starve the other — see the drain for why one shared, ordered slice
# stopped being safe once failed rows could re-enter the pool.
_DISPATCH_BUDGET = 50
_RETRY_DISPATCH_BUDGET = 10
_RETRY_REQUEUE_BUDGET = 200
# Deliberately far below _RETRY_REQUEUE_BUDGET (#2992). Re-queueing is one bulk
# UPDATE whose cost barely moves with the row count; abandoning now costs a
# transaction, a BoardEvent insert and a channel-layer fan-out *per row*, and it
# runs ahead of the dispatch sweeps inside a 25 s soft limit. The path fires in
# bulk precisely during a correlated outage, which is the worst moment to spend
# that budget — so it takes a small bite and leaves the rest for the next sweep.
_ABANDON_BUDGET = 50


@idempotent_task(
    lock_key_template="sprint_close_lock:{0}",
    lock_ttl=120,
    on_contention="skip",
    max_retries=3,
    retry_backoff=10,
    retry_backoff_max=60,
    retry_jitter=True,
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
)
def close_sprint(self: object, request_id: str) -> None:
    """Apply a queued sprint close transition.

    Idempotency: if the SprintCloseRequest is already COMPLETED or FAILED, the
    task is a no-op. If the sprint is already COMPLETED for any reason, the
    request is short-circuited to COMPLETED. Re-entry under broker retry
    therefore never produces duplicate close side-effects.

    Recovery from a failure runs through the **drain**, not through the broker
    (#2894). A failure rolls the transaction back and marks the row FAILED with
    a ``next_attempt_at``; ``drain_sprint_close_requests`` resets it to PENDING
    once that time passes and re-dispatches, up to ``_MAX_CLOSE_ATTEMPTS``. The
    decorator's ``max_retries`` cannot serve this: its retry re-enters here and
    hits the FAILED short-circuit above, so it would spend the budget without
    running the close. When the budget is spent ``next_attempt_at`` stays null,
    the row is abandoned, and the sprint remains ACTIVE — recoverable only by
    issuing a fresh close request. That abandonment is announced on the board as
    ``sprint_close_failed`` (#2992) via ``_finalize_close_failure``, which is the
    one place any close request is marked FAILED; an intermediate, still-
    retryable failure deliberately announces nothing.

    On success the function:
      1. Snapshots ``completed_*`` from current task state
      2. Transitions sprint state to COMPLETED + sets closed_at
      3. Applies carry-over (FK move on incomplete tasks)
      4. Marks the SprintCloseRequest COMPLETED
      5. Enqueues a ScheduleRequest with ``reason=SPRINT_CLOSED`` for CPM recompute
      6. Broadcasts a ``sprint_closed`` board event to connected clients
      7. After the commit, reforecasts the bound milestone and notifies the PM
         cohort of a material shift (ADR-0106 §3, #861)

    Args:
        request_id: SprintCloseRequest UUID string.
    """
    from trueppm_api.apps.projects.models import (
        SprintCloseRequest,
        SprintCloseRequestFailureReason,
        SprintCloseRequestStatus,
        SprintState,
    )
    from trueppm_api.apps.projects.project_event_notices import notify_sprint_closed
    from trueppm_api.apps.projects.services import (
        apply_carry_over,
        apply_pending_disposition,
        drop_blocked_carry_outcomes,
        notify_carryover_assignees,
        snapshot_completed_metrics,
        snapshot_sprint_task_outcomes,
    )
    from trueppm_api.apps.scheduling.models import ScheduleRequestReason
    from trueppm_api.apps.scheduling.services import (
        dispatch_schedule_request,
        ensure_pending_schedule_request,
    )
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    try:
        req = SprintCloseRequest.objects.select_related("sprint", "sprint__project").get(
            pk=request_id
        )
    except SprintCloseRequest.DoesNotExist:
        logger.warning("close_sprint: request %s not found, skipping", request_id)
        return

    if req.status in (SprintCloseRequestStatus.COMPLETED, SprintCloseRequestStatus.FAILED):
        logger.info("close_sprint: request %s already %s — short-circuit", request_id, req.status)
        return

    # This increment MUST stay outside the `transaction.atomic()` below, and that
    # placement is load-bearing rather than incidental (#2894): the retry budget
    # is the only thing bounding the drain's re-queue loop, and it is enforced by
    # comparing attempt_count. Wrapping close_sprint in @transaction.atomic — or
    # moving this inside the block — rolls the increment back together with the
    # failed close, so attempt_count never advances, the budget is never spent,
    # and a permanently failing close is re-queued forever.
    SprintCloseRequest.objects.filter(pk=req.pk).update(
        status=SprintCloseRequestStatus.IN_FLIGHT,
        started_at=timezone.now(),
        attempt_count=req.attempt_count + 1,
    )

    try:
        with transaction.atomic():
            # Lock the sprint row: prevents two concurrent close attempts from
            # double-snapshotting completed_* or applying carry-over twice.
            from trueppm_api.apps.projects.models import Sprint

            #
            # FOR NO KEY UPDATE, not FOR UPDATE (#5257): this transaction saves the
            # sprint and then draws sync cursors (project row) for every carried
            # task, while a concurrent task write holds the project from its own
            # cursor draw and then takes FOR KEY SHARE on this sprint at FK check.
            # FOR UPDATE conflicts with KEY SHARE, closing that ABBA cycle; NO KEY
            # UPDATE does not, and still conflicts with itself, so two closes (and
            # a close against activate, cancel or a milestone bind) stay serialized.
            sprint = Sprint.objects.select_for_update(no_key=True, of=("self",)).get(
                pk=req.sprint_id
            )

            if _finalize_non_closable_sprint(req, sprint):
                return

            snapshot_completed_metrics(sprint)
            sprint.state = SprintState.COMPLETED
            sprint.closed_at = timezone.now()
            sprint.save(
                update_fields=[
                    "completed_points",
                    "completed_task_count",
                    "goal_outcome",
                    "state",
                    "closed_at",
                ]
            )

            # ADR-0176 §2 (#982): snapshot the closing task membership BEFORE
            # apply_carry_over mutates Task.sprint — otherwise "what didn't ship"
            # is destroyed (carried tasks move to the next sprint, dropped tasks
            # to the backlog). NOT wrapped in try/except: the audit is part of the
            # close's definition of done, so a failure rolls the whole close back
            # and the drain re-queues the request.
            #
            # That second clause was false when written (#2894) — the handler
            # marked the row FAILED and nothing ever picked a FAILED row up. It
            # is true now, but bounded: _MAX_CLOSE_ATTEMPTS tries, then the
            # request is abandoned and the sprint stays ACTIVE. An audit failure
            # that reproduces will still strand the close; it just no longer does
            # so on the first try, silently.
            snapshot_sprint_task_outcomes(sprint, carry_over_to=req.carry_over_to)

            _clear_sprint_ranks(sprint)

            carry_over_warnings: list[dict[str, Any]] = []
            carried_task_ids = apply_carry_over(
                sprint, req.carry_over_to, warnings_out=carry_over_warnings
            )
            # A task the ADR-0101 guardrails refused stays in this sprint: its
            # snapshot row must not claim it was carried (#5401).
            blocked_ids = [w["task_id"] for w in carry_over_warnings if w["blocked"]]
            drop_blocked_carry_outcomes(sprint, blocked_ids)

            # ADR-0102 §7: dispose of tasks still pending acceptance at close.
            # Runs AFTER carry-over (so a carried task's new sprint_id is set) and
            # never blocks the close. 'carry' re-flags pending tasks in the
            # incoming sprint; 'reject' removes them from the sprint.
            apply_pending_disposition(sprint, req.pending_disposition, by=req.requested_by)

            # ADR-0232 (#1470): tell each carried task's assignee their committed
            # work crossed the close→plan seam. Sourced from the faithful moved-id
            # set; defers create_event_notifications to on_commit inside the
            # service. Non-blocking like the reforecast digest below: a
            # notification bug must never strand or revert a sprint close.
            try:
                notify_carryover_assignees(
                    sprint,
                    req.carry_over_to,
                    carried_task_ids,
                    actor_id=req.requested_by_id,
                )
            except SoftTimeLimitExceeded:
                raise
            except Exception:
                logger.exception(
                    "close_sprint: carryover notification failed for sprint %s — continuing close",
                    sprint.pk,
                )

            _recompute_bound_milestone(sprint)

            SprintCloseRequest.objects.filter(pk=req.pk).update(
                status=SprintCloseRequestStatus.COMPLETED,
                completed_at=timezone.now(),
                error_message="",
                failure_reason="",
                carry_over_warnings=carry_over_warnings,
                # Structural, not incidental: every terminal writer clears the
                # retry clock, so "null means no further attempt" holds by
                # construction rather than because no live path happens to leave
                # a stale value behind.
                next_attempt_at=None,
            )

            # Enqueue downstream CPM recompute with the SPRINT_CLOSED reason
            # so the audit trail records why the recalculation fired.
            project_id = sprint.project_id
            # The PENDING outbox row is inserted (or an existing one adopted, in a
            # savepoint, so the one-pending-per-project index cannot roll the close
            # back, #5180) inside this transaction; only the dispatch waits for
            # commit. Dispatching here would let a worker run against pre-close
            # state and exit, stranding a DISPATCHED row for RECALC_ORPHAN_AFTER.
            # If the dispatch never happens, drain_schedule_queue replays the row.
            recalc_row, recalc_adopted = ensure_pending_schedule_request(
                str(project_id), reason=ScheduleRequestReason.SPRINT_CLOSED
            )
            transaction.on_commit(
                lambda: dispatch_schedule_request(
                    str(project_id), recalc_row, adopted=recalc_adopted
                )
            )

            _compute_velocity_suggestions_safe(sprint)

            sprint_id_str = str(sprint.pk)
            project_id_str = str(project_id)
            transaction.on_commit(
                lambda: broadcast_board_event(
                    project_id_str,
                    "sprint_closed",
                    {"id": sprint_id_str},
                )
            )
            # ADR-0147: emit the sprint.closed webhook. The completion snapshot in
            # the payload is team velocity and is privacy-gated by the builder
            # (ADR-0104) — built now, inside the close transaction, so the gate reads
            # the committed policy and the on_commit callback does no DB work.
            from trueppm_api.apps.projects.views import (
                _dispatch_webhooks,
                _sprint_closed_webhook_payload,
            )

            closed_payload = _sprint_closed_webhook_payload(sprint, source="sprint_close")
            transaction.on_commit(
                lambda: _dispatch_webhooks(project_id_str, "sprint.closed", closed_payload)
            )
            notify_sprint_closed(sprint, actor=req.requested_by)
            # The carried-over tasks changed sprint (and possibly status). Without
            # a broadcast, connected clients keep rendering them under the closed
            # sprint until a manual refetch. Emit one bulk event for the batch.
            # Bind the ids via a default arg (matches the backlog_services pattern)
            # so closure late-binding can't swap them if this grows more branches.
            if carried_task_ids:

                def _broadcast_carry_over(
                    pid: str = project_id_str, ids: list[str] = carried_task_ids
                ) -> None:
                    broadcast_board_event(pid, "tasks_bulk_mutated", {"task_ids": ids})

                transaction.on_commit(_broadcast_carry_over)

    except Exception as exc:
        logger.exception("close_sprint: failed for request %s", request_id)
        # A failure inside the transaction rolled the whole close back, so the
        # sprint is still ACTIVE and the row is safe to run again from the top.
        # That is not true of a time limit raised in a post-commit callback: the
        # close has committed by then (#4421). Schedule a retry until the budget
        # is spent; ``next_attempt_at=None`` on the last one is what makes it
        # terminal (#2894). On a row that already reads COMPLETED the finalize
        # call below is a no-op.
        #
        # Deliberately NOT re-raised to drive the decorator's max_retries. A
        # retry there re-enters close_sprint, which short-circuits on a FAILED
        # row and returns immediately — the retry would burn the budget without
        # ever reaching the work. The drain is the recovery path because it is
        # the thing that can reset status back to PENDING first.
        attempts = req.attempt_count + 1  # this run, already applied above
        exhausted = attempts >= _MAX_CLOSE_ATTEMPTS
        _finalize_close_failure(
            req_pk=req.pk,
            sprint_id=req.sprint_id,
            project_id=req.sprint.project_id,
            error_message=str(exc)[:1000],
            failure_reason=SprintCloseRequestFailureReason.ERROR,
            attempt_count=attempts,
            next_attempt_at=None if exhausted else timezone.now() + _CLOSE_RETRY_BACKOFF,
        )
        if exhausted:
            logger.error(
                "close_sprint: request %s exhausted %d attempts — sprint %s stays ACTIVE",
                request_id,
                attempts,
                req.sprint_id,
            )
        # Raised only after the row is finalized above, so it is not left IN_FLIGHT
        # with no retry clock (#4421).
        if isinstance(exc, SoftTimeLimitExceeded):
            raise
    else:
        # ADR-1485 D4 (#5130): a close adds velocity history, which can switch the
        # forecast the project headlines. In `else`, after the close committed, so
        # nothing here can mark a completed close as failed.
        from trueppm_api.apps.scheduling.headline_forecast import note_headline_forecast_kind

        note_headline_forecast_kind(req.sprint.project_id)
        # Also after the commit, so the simulation never holds the close's locks.
        _reforecast_bound_milestone_after_close(sprint, req)


def _finalize_close_failure(
    *,
    req_pk: Any,
    sprint_id: Any,
    project_id: Any,
    error_message: str,
    failure_reason: str,
    attempt_count: int,
    next_attempt_at: Any = None,
    expected_status: str | None = None,
) -> None:
    """Mark a close request FAILED and, when that is terminal, tell the board (#2992).

    The single writer of ``status=FAILED``. It exists because the *terminal*
    failure — the one a user has to be told about, because the sprint stays
    ACTIVE forever — is reached from four independent places, and a broadcast
    wired into only the obvious one would miss three:

      1. ``close_sprint``'s exception handler once the attempt budget is spent,
      2. ``_finalize_non_closable_sprint`` when the sprint was cancelled,
      3. the same function when the sprint is in some other non-closable state,
      4. ``_do_drain``'s orphan sweep, for a close that never raised at all
         because its worker died mid-attempt on every try.

    ``next_attempt_at`` is the terminality test, not ``status``: a FAILED row
    with a live retry clock is one the drain will pick up again in a minute, and
    announcing *that* as a failure would alarm a user about something that
    self-heals. This is the same rule ``SprintCloseRequestStateSerializer.
    get_terminal`` names on the read side, kept in one place on the write side so
    the two cannot drift.

    The broadcast is deferred with ``transaction.on_commit`` inside an explicit
    ``atomic`` block because the four call sites do **not** share an ambient
    transaction: two run inside ``close_sprint``'s ``with transaction.atomic()``
    and two (the exception handler, which sits outside the block that just rolled
    back, and the drain) run in worker autocommit. Registering the callback
    against a transaction this function opens itself makes the ordering — row
    durable, then announce — identical at all four, instead of correct at two by
    construction and at the other two by accident.

    The payload deliberately carries no ``error_message``. That field is
    role-gated on ``GET /sprints/{id}/close-request/`` — raw exception text is
    Admin-only and is withheld from agent tokens entirely, because a database or
    broker failure puts internal hostnames and SQL fragments in it. A board
    broadcast fans out to the whole project group with no per-recipient
    filtering available, so putting the text here would silently reverse that
    gate. Clients learn the failure happened from the event and read the text
    they are entitled to from the endpoint. Everything in the payload below is
    already unconditional on that endpoint for every reader who can receive the
    event.

    Args:
        req_pk: SprintCloseRequest primary key.
        sprint_id: The sprint that failed to close.
        project_id: Board group to fan out on — a ``Project`` pk, which is what
            makes this event deliverable (a program pk would not be).
        error_message: Stored failure text; never broadcast.
        failure_reason: A ``SprintCloseRequestFailureReason`` member.
        attempt_count: Attempts made including the one that just failed.
        next_attempt_at: When the drain may retry, or None for terminal.
        expected_status: Only write if the row is still in this status. Used by
            the drain, whose select-then-write split would otherwise clobber a
            row that moved on in between.

    The write is a check-and-set and the announcement is conditional on it. Two
    races make a blind ``filter(pk=...).update()`` wrong here, and both end in
    the same user-visible lie — "your sprint didn't close" about one that did:

      * Django runs non-robust ``on_commit`` hooks from ``Atomic.__exit__``,
        *after* the commit. ``close_sprint``'s success path registers three, and
        one of them dispatches webhooks and can raise — which lands in the very
        ``except`` block that calls this function, with the COMPLETED row already
        durable. Excluding COMPLETED stops a committed close being rewritten as a
        failure by its own post-commit fallout.
      * The drain's orphan sweep selects candidates and then writes them one at a
        time, so the guard that used to live in a single ``UPDATE … WHERE`` no
        longer covers the write. ``expected_status`` puts it back.

    Returning early when the update matched nothing keeps the broadcast honest:
    an event is sent only for a row this call actually made terminal.
    """
    from trueppm_api.apps.projects.models import SprintCloseRequest, SprintCloseRequestStatus
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    with transaction.atomic():
        rows = SprintCloseRequest.objects.filter(pk=req_pk)
        if expected_status is not None:
            rows = rows.filter(status=expected_status)
        updated = rows.exclude(status=SprintCloseRequestStatus.COMPLETED).update(
            status=SprintCloseRequestStatus.FAILED,
            completed_at=timezone.now(),
            error_message=error_message,
            failure_reason=failure_reason,
            next_attempt_at=next_attempt_at,
        )
        if next_attempt_at is not None or not updated:
            return

        # Bound to locals rather than read off the closure: the callback runs
        # after this frame is gone, and the drain calls this in a loop.
        sprint_id_str = str(sprint_id)
        request_id_str = str(req_pk)
        project_id_str = str(project_id)
        reason = str(failure_reason)
        attempts = int(attempt_count)
        transaction.on_commit(
            lambda: broadcast_board_event(
                project_id_str,
                "sprint_close_failed",
                {
                    "id": sprint_id_str,
                    "request_id": request_id_str,
                    "failure_reason": reason,
                    "attempt_count": attempts,
                    # Constant by construction — this event is only ever emitted
                    # for a request that will not be retried. Stated on the wire
                    # so a consumer that never calls the read route still knows
                    # it is not looking at a transient blip.
                    "terminal": True,
                },
            )
        )


def _finalize_non_closable_sprint(req: Any, sprint: Any) -> bool:
    """Finalize the close request if the locked sprint can't be closed; return handled.

    Returns True (and updates the ``SprintCloseRequest``) when the sprint is already
    COMPLETED (mark the request COMPLETED — an earlier dispatch closed it), CANCELLED,
    or otherwise not ACTIVE (mark the request FAILED). Returns False when the sprint is
    ACTIVE and the close should proceed.
    """
    from trueppm_api.apps.projects.models import (
        SprintCloseRequest,
        SprintCloseRequestFailureReason,
        SprintCloseRequestStatus,
        SprintState,
    )

    if sprint.state == SprintState.COMPLETED:
        # Already closed by an earlier dispatch; mark request done.
        SprintCloseRequest.objects.filter(pk=req.pk).update(
            status=SprintCloseRequestStatus.COMPLETED,
            completed_at=timezone.now(),
            next_attempt_at=None,
        )
        return True

    if sprint.state == SprintState.CANCELLED:
        _finalize_close_failure(
            req_pk=req.pk,
            sprint_id=sprint.pk,
            project_id=sprint.project_id,
            error_message="Sprint was cancelled before close could complete.",
            failure_reason=SprintCloseRequestFailureReason.CANCELLED,
            # ``req`` was read before the increment this attempt already applied.
            attempt_count=req.attempt_count + 1,
            # Terminal by nature: no retry can un-cancel a sprint. Leaving the
            # clock null is what keeps the drain's retry sweep off this row, and
            # is what makes the helper announce it.
            next_attempt_at=None,
        )
        return True

    if sprint.state != SprintState.ACTIVE:
        _finalize_close_failure(
            req_pk=req.pk,
            sprint_id=sprint.pk,
            project_id=sprint.project_id,
            error_message=f"Sprint state {sprint.state} is not closable.",
            failure_reason=SprintCloseRequestFailureReason.NOT_CLOSABLE,
            attempt_count=req.attempt_count + 1,
            next_attempt_at=None,
        )
        return True

    return False


def _clear_sprint_ranks(sprint: Any) -> None:
    """Clear the within-sprint execution order on close (#365, ADR-0105 §5, #1542).

    A task returns to the product backlog ordered by ``priority_rank``; its
    closed-sprint ``sprint_rank`` stays queryable on the HistoricalTask rows (the
    pre-clear value on the create-time row, the null on the row written here). Runs
    BEFORE apply_carry_over so a carried task re-enters its next sprint un-ranked
    (re-seeded from priority_rank on that sprint's activate), never inheriting a stale
    rank.

    Uses ``bulk_update_with_history`` (a fixed number of statements regardless of N)
    instead of a per-task ``save()``. Bulk paths skip ``VersionedModel.save()``, so the
    two counters it would have advanced are advanced here by hand: ``server_version``
    via an ``F()`` expression (the database evaluates the bump per row), and
    ``sync_seq`` with ONE draw from the project's sequence shared by the whole batch
    (ADR-0686: rows written together may share a cursor value; the delta is
    ``> since``). Without the ``sync_seq`` stamp the cleared rows would sit below
    every client checkpoint and offline clients would keep the stale rank.

    ``edited_at`` is stamped too: the per-task ``save()`` this replaced ran
    ``Task.save()`` without ``system_write``, so a sprint close counted as a touch
    and kept the task out of ``TaskManager.untouched_seeded()``, which governs the
    seeded-data bulk delete (ADR-0786). ``bulk_update_with_history`` skips that hook.
    """
    from django.db.models import F
    from django.utils import timezone
    from simple_history.utils import bulk_update_with_history

    from trueppm_api.apps.projects.models import Task
    from trueppm_api.apps.sync.sequence import allocate_for_projects

    ranked = list(
        Task.objects.filter(sprint_id=sprint.pk, is_deleted=False, sprint_rank__isnull=False)
    )
    if not ranked:
        return
    seq = allocate_for_projects([sprint.project_id])
    now = timezone.now()
    for task in ranked:
        task.sprint_rank = None
        task.edited_at = now
        task.server_version = F("server_version") + 1
        task.sync_seq = seq
    bulk_update_with_history(
        ranked,
        Task,
        ["sprint_rank", "server_version", "sync_seq", "edited_at"],
        batch_size=500,
    )


def _recompute_bound_milestone(sprint: Any) -> None:
    """Recompute the bound milestone rollup with the final snapshot (ADR-0074).

    Runs inside the drain transaction, after carry-over, so the milestone reflects the
    closed sprint's final contribution before the sprint_closed broadcast goes out.
    """
    if sprint.target_milestone_id is None:
        return

    from trueppm_api.apps.projects.services import recompute_milestone_rollup

    recompute_milestone_rollup(sprint.target_milestone_id)


def _reforecast_bound_milestone_after_close(sprint: Any, req: Any) -> None:
    """Reforecast the bound milestone's finish once the close has committed (ADR-0106 §3).

    ADR-0106 §3 (#860) — the bridge WOW: reforecast the bound milestone's finish as a
    range from the just-closed sprint's velocity. It runs after the commit because
    the range may come from a Monte Carlo run over the whole project network (#953),
    and the close holds the sprint row and the project's sync cursor until it commits.
    Wrapped non-blocking: the close is already durable, and a reforecast bug only
    costs this close its forecast.
    """
    if sprint.target_milestone_id is None:
        return

    try:
        from trueppm_api.apps.projects.services import (
            notify_milestone_forecast_shift,
            reforecast_bound_milestone,
        )

        # velocity-unfiltered-ok: writes ForecastSnapshot rows on sprint close; the
        # forecast also goes to notify_milestone_forecast_shift for the PM cohort,
        # carrying only dates + a confidence label, which ADR-0106 permits.
        forecast = reforecast_bound_milestone(sprint.target_milestone_id)
        # #861 — push the PM cohort the milestone-confidence shift so the bridge
        # reforecast isn't silent when the team closes the sprint outside the PM's
        # session. Non-blocking with the reforecast itself.
        if forecast is not None:
            notify_milestone_forecast_shift(forecast, sprint, actor_id=req.requested_by_id)
    except SoftTimeLimitExceeded:
        raise
    except Exception:
        logger.exception(
            "close_sprint: reforecast failed for milestone %s after the close",
            sprint.target_milestone_id,
        )


def _compute_velocity_suggestions_safe(sprint: Any) -> None:
    """Compute velocity-calibration suggestions (ADR-0065), non-blocking on failure.

    Errors log and are swallowed so a calibration bug cannot strand a sprint close;
    ``SoftTimeLimitExceeded`` propagates (#4421).
    """
    try:
        from trueppm_api.apps.scheduling.services import compute_velocity_suggestions

        compute_velocity_suggestions(sprint.pk)
    except SoftTimeLimitExceeded:
        raise
    except Exception:
        logger.exception(
            "close_sprint: velocity calibration failed for sprint %s — continuing close",
            sprint.pk,
        )


# ---------------------------------------------------------------------------
# Drain — every 30 seconds via Beat
# ---------------------------------------------------------------------------


@idempotent_task(
    lock_key_template="drain_sprint_close_requests",
    lock_ttl=60,
    on_contention="skip",
    soft_time_limit=25,
    time_limit=30,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.drain_sprint_close_requests",
)
def drain_sprint_close_requests(self: object) -> None:
    """Dispatch any pending or stranded SprintCloseRequest rows.

    Beat: every 30 s. Like the scheduling drain, this also recovers IN_FLIGHT
    rows that have aged past the 5-minute orphan window (worker died mid-close).
    """
    _do_drain()


def _warn_sweep_truncated(task_name: str, unreached: list[object]) -> None:
    """Log (WARNING) that a Beat sweep hit its soft time limit with items left.

    Operators otherwise see only a clean-looking partial run; naming the first
    unreached ids makes the truncation greppable. Capped so a huge tail cannot
    bloat the log line.
    """
    sample = ", ".join(str(pk) for pk in unreached[:20])
    logger.warning(
        "%s: soft time limit exceeded; %d item(s) not processed (first: %s)",
        task_name,
        len(unreached),
        sample,
    )


#: How long after a project's midnight the sweep may still rewrite the day that ended.
#: Longer than the hourly cadence so a missed or truncated run (#4420) is caught up by a
#: later one; bounded so a lost cache marker cannot write an afternoon's state onto
#: yesterday.
_BURNDOWN_CLOSE_WINDOW = timedelta(hours=3)


def _burndown_day_closed_key(sprint_pk: object, day: date) -> str:
    return f"burndown-day-closed:{sprint_pk}:{day.isoformat()}"


def _should_close_burndown_day(sprint: Any, *, today: date, zone: tzinfo) -> bool:
    """Whether this run is the sprint's first since its project's midnight.

    The signal path writes a day's row on a status change only, so points or scope edited
    after the day's last status change are missing from it. The first run after midnight
    rewrites the row with the state the day ended on; a later run must not, because by then
    the state is today's. A cache failure answers yes inside the window: a repeat rewrite an
    hour later is a smaller error than a stale row that nothing corrects.
    """
    midnight = timezone.make_aware(datetime.combine(today, time.min), zone)
    if timezone.now() - midnight >= _BURNDOWN_CLOSE_WINDOW:
        return False
    try:
        return cache.get(_burndown_day_closed_key(sprint.pk, today)) is None
    except SoftTimeLimitExceeded:
        raise
    except Exception:
        logger.warning("burndown day-closed marker read failed", exc_info=True)
        return True


def _was_active_on(sprint: Any, day: date, *, zone: tzinfo) -> bool:
    """Whether the sprint had been activated by the end of ``day`` on its project's clock.

    A day that ended before activation has no burndown state to record. Writing one gives
    the chart a point the sprint never had, turns its burn status from ``no_snapshots``
    into a pace, and pairs the standup's burndown delta with a day of planning. A sprint
    with no activation time (imported, or older than the field) is not held back.
    """
    if sprint.activated_at is None:
        return True
    activated_on: date = timezone.localdate(sprint.activated_at, timezone=zone)
    return activated_on <= day


def _mark_burndown_day_closed(sprint: Any, *, today: date) -> None:
    """Record that the sprint's previous day has had its closing rewrite."""
    try:
        cache.set(
            _burndown_day_closed_key(sprint.pk, today),
            1,
            int(_BURNDOWN_CLOSE_WINDOW.total_seconds()),
        )
    except SoftTimeLimitExceeded:
        raise
    except Exception:
        logger.warning("burndown day-closed marker write failed", exc_info=True)


@idempotent_task(
    lock_key_template="update_sprint_burndown_snapshots",
    lock_ttl=300,
    on_contention="skip",
    soft_time_limit=120,
    time_limit=180,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.update_sprint_burndown_snapshots",
)
def update_sprint_burndown_snapshots(self: object) -> None:
    """Close yesterday's burndown row for every ACTIVE sprint.

    Beat: hourly. Real-time UPSERTs from the task_status_changed signal cover
    today's row; this Beat task covers days where no status changed (no signal fired)
    and points or scope edited after a day's last status change. "Yesterday" is the day
    before today on each sprint's project clock. The first run after that clock's
    midnight writes the row, replacing one the signal left; every later run that day
    only fills a missing row, because the state has moved on. A day before the sprint's
    activation gets no row.
    """
    from trueppm_api.apps.projects.models import Sprint, SprintState
    from trueppm_api.apps.projects.services import upsert_burndown_for_sprint
    from trueppm_api.apps.scheduling.services import project_zone, workspace_clock

    # "Yesterday" is per project (#5385), so the sweep runs hourly: some project's
    # midnight falls in every hour.
    clock = workspace_clock()
    # Deterministic order plus a resume cursor: a truncated run saves the last
    # completed sprint so the next run starts after it and wraps (#4420), instead of
    # re-cutting the same tail forever. The WARNING names the unreached sprints.
    sprints = rotate_after_cursor(
        "update_sprint_burndown_snapshots",
        list(
            Sprint.objects.filter(state=SprintState.ACTIVE, is_deleted=False)
            .select_related("project")
            .order_by("pk")
        ),
        lambda s: s.pk,
    )
    for index, sprint in enumerate(sprints):
        try:
            zone = project_zone(sprint.project, workspace=clock)
            today = timezone.localdate(timezone=zone)
            yesterday = today - timedelta(days=1)  # engine-boundary-ok: calendar day
            if not _was_active_on(sprint, yesterday, zone=zone):
                continue
            closing = _should_close_burndown_day(sprint, today=today, zone=zone)
            upsert_burndown_for_sprint(
                sprint,
                snapshot_date=yesterday,
                overwrite=closing,
            )
            if closing:
                _mark_burndown_day_closed(sprint, today=today)
        except SoftTimeLimitExceeded:
            # Per-item fault isolation must not swallow the task-level time limit:
            # an `except Exception` below would log this as one sprint's failure and
            # keep looping until the hard kill, silently truncating the sweep.
            _warn_sweep_truncated(
                "update_sprint_burndown_snapshots", [s.pk for s in sprints[index:]]
            )
            if index:
                save_cursor("update_sprint_burndown_snapshots", sprints[index - 1].pk)
            raise
        except Exception:
            logger.exception("update_sprint_burndown_snapshots: failed for sprint %s", sprint.pk)
    clear_cursor("update_sprint_burndown_snapshots")


@idempotent_task(
    lock_key_template="generate_recurring_occurrences",
    lock_ttl=300,
    on_contention="skip",
    soft_time_limit=120,
    time_limit=180,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.generate_recurring_occurrences",
)
def generate_recurring_occurrences(self: object) -> None:
    """Lazily materialize upcoming occurrences for every active recurrence rule.

    Beat: hourly. Generates only occurrences due within
    ``settings.TRUEPPM_RECURRENCE_HORIZON_DAYS`` (a bounded look-ahead — never the
    full series) that do not already exist, honoring each rule's end condition.
    Idempotent via the (rule, date) unique constraint and the skip-on-contention
    lock; per-rule try/except so one malformed rule cannot starve the sweep (ADR-0090).
    """
    from django.conf import settings as dj_settings

    from trueppm_api.apps.projects.models import TaskRecurrenceRule
    from trueppm_api.apps.projects.services import _generate_due_occurrences
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    horizon = getattr(dj_settings, "TRUEPPM_RECURRENCE_HORIZON_DAYS", 14)
    total = 0
    # Collect new occurrence ids per project so each project's open boards get a
    # single bulk event rather than one per task.
    created_by_project: dict[str, list[str]] = {}
    # Resume cursor (#4420): a truncated run saves its last completed rule so the
    # next run starts after it and wraps, rather than starving the same tail.
    rules = rotate_after_cursor(
        "generate_recurring_occurrences",
        list(
            TaskRecurrenceRule.objects.filter(is_deleted=False)
            .select_related("task", "task__assignee", "task__project")
            .order_by("pk")
        ),
        lambda r: r.pk,
    )
    for index, rule in enumerate(rules):
        try:
            created = _generate_due_occurrences(rule, horizon_days=horizon)
        except SoftTimeLimitExceeded:
            _warn_sweep_truncated("generate_recurring_occurrences", [r.pk for r in rules[index:]])
            if index:
                save_cursor("generate_recurring_occurrences", rules[index - 1].pk)
            raise
        except Exception:
            logger.exception("generate_recurring_occurrences: failed for rule %s", rule.pk)
            continue
        for task in created:
            created_by_project.setdefault(str(task.project_id), []).append(str(task.id))
        total += len(created)
    clear_cursor("generate_recurring_occurrences")
    if total:
        logger.info("generate_recurring_occurrences: created %d occurrence(s)", total)

    # Materialized occurrences are board-scoped tasks that show up on the project
    # board; without a broadcast a connected client only sees them on its next manual
    # refresh or delta pull (#1008). Emit one bulk event per project so open boards
    # live-update. Deferred via on_commit to honor the broadcast contract (broadcast
    # only after the rows are durably committed); this Beat task runs in autocommit,
    # where the occurrences are already committed and the callback fires immediately.
    for pid, task_ids in created_by_project.items():

        def _broadcast(pid: str = pid, ids: list[str] = task_ids) -> None:
            broadcast_board_event(pid, "tasks_bulk_mutated", {"task_ids": ids})

        transaction.on_commit(_broadcast)


@idempotent_task(
    lock_key_template="purge_sprint_close_requests",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.purge_sprint_close_requests",
)
def purge_sprint_close_requests(self: object) -> None:
    """Delete COMPLETED / *terminally* FAILED SprintCloseRequest rows older than 7 days.

    The retention window is measured from ``requested_at``, so a request that sat
    PENDING for longer than the window — a drain or broker outage, which the purge
    survives because it excludes PENDING — is already older than the cutoff the
    moment it finally runs. Without the ``next_attempt_at`` guard below, a
    transient failure on that first attempt would schedule a 60-second retry and
    the nightly purge could delete the row before the retry ever fired: the sprint
    stays ACTIVE *and* the record of why is gone, which is strictly worse than the
    stranding #2894 exists to fix. A row with a live retry clock is not finished,
    whatever its status says, so it is not eligible for retention purging.
    """
    from trueppm_api.apps.projects.models import (
        SprintCloseRequest,
        SprintCloseRequestStatus,
    )

    cutoff = timezone.now() - timedelta(days=7)
    deleted, _ = (
        SprintCloseRequest.objects.filter(
            status__in=[
                SprintCloseRequestStatus.COMPLETED,
                SprintCloseRequestStatus.FAILED,
            ],
            requested_at__lt=cutoff,
        )
        .exclude(
            status=SprintCloseRequestStatus.FAILED,
            next_attempt_at__isnull=False,
        )
        .delete()
    )
    logger.info("purge_sprint_close_requests: deleted %d row(s)", deleted)


# ---------------------------------------------------------------------------
# Soft-deleted project retention purge (#1114, ADR-0173)
# ---------------------------------------------------------------------------

# Projects hard-deleted per transaction. Each project's DB-level CASCADE loads
# its whole child subtree (tasks, edges, sprints, risks, baselines, …) into the
# collector, so — unlike the flat single-table purges (webhook/taskrun/sync) — the
# delete is bounded into batches to cap collector memory and lock-hold time. A
# soft-deleted project is already invisible to every reader (#1112), so spreading
# the hard-delete across several transactions has no user-visible effect.
_PROJECT_PURGE_BATCH_SIZE = 50


def _do_project_purge(*, dry_run: bool = False, override_value: int | None = None) -> int:
    """Business logic for purge_soft_deleted_projects — extracted for testability.

    Hard-deletes (row + DB CASCADE children) projects whose soft-delete age exceeds
    the window resolved by ``resolve_retention`` (operator override → the
    ``TRUEPPM_PROJECT_SOFT_DELETE_RETENTION_DAYS`` default, ADR-0173); ``None``
    disables the purge (unbounded retention). Returns the number of ``Project`` rows
    deleted, or — when ``dry_run`` — the number eligible. ``override_value`` forces a
    hypothetical window (used by the System Health impact estimate).

    Eligibility is ``is_deleted=True AND deleted_at <= now - window``. A NULL
    ``deleted_at`` is deliberately **excluded**: a project soft-deleted before the
    ``deleted_at`` column existed has an unknown age and must never be silently
    hard-deleted — the safe default is to retain it (an operator can still remove it
    via ``?force=true``).

    Several FKs to Project are ``on_delete=PROTECT`` and would block a bare
    ``Project.delete()``, so the delete is delegated to ``hard_delete_projects``,
    which resolves those children reflectively from ``_meta`` and purges them first —
    the same helper the ``?force=true`` hard-delete path uses. This used to be a
    hand-written ``ProjectMembership`` pre-delete asserting it was the *only* PROTECT
    FK; that enumeration went stale when mention groups landed and a single project
    that had ever carried one aborted the whole batch (#2372).

    ``broadcast=True`` is passed on every batch so a purged project's board gets its
    own ``project_hard_deleted`` event, same as every other hard-delete path (#3860,
    #4374) — a connected client is unlikely this late in the retention window, but
    a stale socket or a shortened window should not surface as silent desync.

    HistoricalProject rows are intentionally not touched here; they age out via the
    separate history retention purge.
    """
    from trueppm_api.apps.access.services import hard_delete_projects
    from trueppm_api.apps.observability.retention import resolve_retention
    from trueppm_api.apps.projects.models import Project

    retention_days = (
        override_value
        if override_value is not None
        else resolve_retention("TRUEPPM_PROJECT_SOFT_DELETE_RETENTION_DAYS")
    )
    if retention_days is None:
        return 0

    cutoff = timezone.now() - timedelta(days=retention_days)
    eligible = Project.objects.filter(
        is_deleted=True,
        deleted_at__isnull=False,
        deleted_at__lte=cutoff,
    )
    if dry_run:
        return eligible.count()

    project_ids = list(eligible.values_list("pk", flat=True))
    deleted_projects = 0
    for start in range(0, len(project_ids), _PROJECT_PURGE_BATCH_SIZE):
        batch = project_ids[start : start + _PROJECT_PURGE_BATCH_SIZE]
        # hard_delete_projects is itself @transaction.atomic, so each batch remains a
        # single transaction — the batching still caps collector memory and lock-hold
        # time without one failure rolling back previously purged batches.
        deleted_projects += hard_delete_projects(batch, broadcast=True)
    if deleted_projects:
        logger.info(
            "purge_soft_deleted_projects: hard-deleted %d soft-deleted project(s)",
            deleted_projects,
        )
    return deleted_projects


@idempotent_task(
    lock_key_template="purge_soft_deleted_projects",
    lock_ttl=600,
    on_contention="skip",
    soft_time_limit=540,
    time_limit=600,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.purge_soft_deleted_projects",
)
def purge_soft_deleted_projects(self: object) -> None:
    """Hard-delete soft-deleted projects past the retention window.

    Dispatchable directly, but not on its own Beat schedule — the consolidated
    retention coordinator (``retention.run_purge``) owns scheduled purging and picks
    this up via the ``purge_registry`` binding (ADR-0173 §C), running it alongside
    the other retention purges in one unified ``PurgeRun``.
    """
    _do_project_purge()


# ---------------------------------------------------------------------------
# Drain implementation — extracted for testability
# ---------------------------------------------------------------------------


_ORPHAN_WINDOW = timedelta(minutes=5)


def _do_drain() -> None:
    from trueppm_api.apps.projects.models import (
        SprintCloseRequest,
        SprintCloseRequestFailureReason,
        SprintCloseRequestStatus,
    )

    now = timezone.now()
    orphan_cutoff = now - _ORPHAN_WINDOW

    # Recover IN_FLIGHT rows that have stalled past the orphan window — the
    # task_id may not match anything live, so we reset and let the next
    # dispatch attempt acquire the per-request lock fresh.
    #
    # Bounded by the same budget as the failure path (#2894). ``close_sprint``
    # increments ``attempt_count`` on every entry, so a close that orphans rather
    # than raising — a worker OOM-killed on each attempt — was recovered here
    # without limit while the counter climbed forever. A constant named as *the*
    # close attempt budget that only one of the two recovery paths honors is a
    # guard narrower than the class it names, which is how this bug survived in
    # the failure path to begin with.
    recovered = SprintCloseRequest.objects.filter(
        status=SprintCloseRequestStatus.IN_FLIGHT,
        started_at__lt=orphan_cutoff,
        attempt_count__lt=_MAX_CLOSE_ATTEMPTS,
    ).update(status=SprintCloseRequestStatus.PENDING)

    # An orphan whose budget is spent must be *abandoned*, not left IN_FLIGHT.
    # Capping the recovery above without this would trade an unbounded loop for a
    # row wedged in a non-terminal state that no sweep touches and no reader can
    # interpret — the same silent stranding in a different status.
    #
    # Materialised row-by-row rather than left as one bulk .update() (#2992):
    # this is a terminal failure like any other, so it has to announce itself on
    # the sprint's board — and a bulk update returns a count, which cannot say
    # *which* projects to fan out to. Sliced for the same reason every other
    # statement in this sweep is: one UPDATE that costs the same whether it hits
    # one row or ten thousand becomes N BoardEvent inserts and N group_sends
    # once it broadcasts, inside a task with a soft time limit. A correlated
    # outage (workers OOM-killed across many projects) is exactly when this path
    # fires in bulk, so leaving it unbounded would turn a bad minute into a
    # worse one. The remainder is picked up on the next 30 s sweep.
    stalled = list(
        SprintCloseRequest.objects.filter(
            status=SprintCloseRequestStatus.IN_FLIGHT,
            started_at__lt=orphan_cutoff,
            attempt_count__gte=_MAX_CLOSE_ATTEMPTS,
        ).values("pk", "sprint_id", "sprint__project_id", "attempt_count")[:_ABANDON_BUDGET]
    )
    abandoned = 0
    for row in stalled:
        # Each row belongs to a different project, so this is one event per board
        # rather than a loop fanning the same event out N times. Isolated per row:
        # a channel-layer or BoardEvent fault on one project must not abort the
        # sweep before it dispatches the fresh, healthy closes at the bottom of
        # this function — the bulk UPDATE this replaced could not fail that way.
        try:
            _finalize_close_failure(
                req_pk=row["pk"],
                sprint_id=row["sprint_id"],
                project_id=row["sprint__project_id"],
                error_message=(
                    "The close stopped responding on every attempt and was abandoned. "
                    "The sprint is still open."
                ),
                failure_reason=SprintCloseRequestFailureReason.STALLED,
                attempt_count=row["attempt_count"],
                # Restores the predicate the single bulk UPDATE used to carry in
                # its WHERE clause. Without it the select-then-write split can
                # clobber a row that finished in between and announce a failure
                # for a sprint that closed.
                expected_status=SprintCloseRequestStatus.IN_FLIGHT,
            )
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.exception(
                "drain_sprint_close_requests: abandoning stalled request %s failed", row["pk"]
            )
            continue
        abandoned += 1
    if abandoned:
        logger.error(
            "drain_sprint_close_requests: abandoned %d close request(s) stalled past "
            "the attempt budget",
            abandoned,
        )
    if recovered:
        logger.warning(
            "drain_sprint_close_requests: recovered %d orphaned IN_FLIGHT row(s)",
            recovered,
        )

    # Re-queue FAILED rows whose retry clock has come round (#2894). Before this
    # the drain recovered IN_FLIGHT only, so a single unsnapshottable task left
    # the sprint ACTIVE indefinitely behind a terminally-FAILED request, with no
    # path back except manual DB intervention.
    #
    # `next_attempt_at__isnull=False` is the whole guard: a failure nothing can
    # fix (sprint cancelled, sprint not closable) and an exhausted budget both
    # leave it null, so neither is picked up here. `completed_at` is cleared so
    # the row does not read as finished while it waits to run again.
    # Capped like the dispatch slices below: a correlated failure could otherwise
    # flip an unbounded number of rows, and hold their locks, in one statement
    # inside a task that has a soft time limit.
    retry_ids = SprintCloseRequest.objects.filter(
        status=SprintCloseRequestStatus.FAILED,
        next_attempt_at__isnull=False,
        next_attempt_at__lte=now,
        attempt_count__lt=_MAX_CLOSE_ATTEMPTS,
    ).values("pk")[:_RETRY_REQUEUE_BUDGET]
    requeued = SprintCloseRequest.objects.filter(pk__in=retry_ids).update(
        status=SprintCloseRequestStatus.PENDING,
        next_attempt_at=None,
        completed_at=None,
        # Cleared alongside completed_at: a row waiting to run again has not
        # started, and a stale started_at would both misread on the API and feed
        # the orphan sweep above a start time from a previous attempt.
        started_at=None,
    )
    if requeued:
        logger.warning(
            "drain_sprint_close_requests: re-queued %d failed close request(s) for retry",
            requeued,
        )

    pending = list(
        SprintCloseRequest.objects.filter(
            status=SprintCloseRequestStatus.PENDING,
            requested_at__lt=now - timedelta(seconds=2),
            attempt_count=0,
        ).order_by("requested_at")[:_DISPATCH_BUDGET]
    )
    # Retries draw from their own budget rather than competing for the slice
    # above (#2894). A re-queued row keeps its original ``requested_at`` — that
    # field answers "when did the user ask", and the read route shows it — so it
    # sorts ahead of every newer close. Before the retry sweep existed nothing
    # old could re-enter the PENDING pool, so a single ordered slice was safe;
    # now a correlated failure would let the retry cohort fill the whole budget
    # and strand fresh user closes behind it. Two budgets, neither starving.
    pending += list(
        SprintCloseRequest.objects.filter(
            status=SprintCloseRequestStatus.PENDING,
            requested_at__lt=now - timedelta(seconds=2),
            attempt_count__gt=0,
        ).order_by("requested_at")[:_RETRY_DISPATCH_BUDGET]
    )
    dispatched = 0
    for req in pending:
        try:
            close_sprint.delay(str(req.id))
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.warning(
                "drain_sprint_close_requests: broker unavailable — request %s stays pending",
                req.id,
            )
            continue
        dispatched += 1
    if dispatched or recovered or requeued:
        logger.info(
            "drain_sprint_close_requests: dispatched=%d recovered=%d requeued=%d",
            dispatched,
            recovered,
            requeued,
        )


# ---------------------------------------------------------------------------
# cascade_project_soft_delete — offloaded child tombstone cascade (#1112)
# ---------------------------------------------------------------------------


@idempotent_task(
    lock_key_template="project_cascade_soft_delete:{0}",
    lock_ttl=600,
    on_contention="skip",
    max_retries=3,
    retry_backoff=10,
    retry_backoff_max=120,
    retry_jitter=True,
    soft_time_limit=540,
    time_limit=600,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.cascade_project_soft_delete",
)
def cascade_project_soft_delete(self: object, project_id: str) -> None:
    """Tombstone a soft-deleted project's children off the request path (#1112).

    ``ProjectViewSet.perform_destroy`` tombstones the project row synchronously
    (instant, so the project reads as gone) and enqueues this task to drain the
    potentially huge child cascade — tasks, dependency edges, sprints, risks, and
    baselines — that #1111 previously ran inline inside the request transaction.

    Idempotency: the cascade only touches rows still ``is_deleted=False``, so a
    broker-retry, a duplicate dispatch, or the ``on_contention="skip"`` lock all
    resolve to a safe no-op. A vanished project (hard-deleted in the meantime, so
    its children are gone via DB CASCADE) is simply skipped.

    No Celery retry on a database error: the decorator sets ``max_retries`` and the
    ``retry_*`` backoff but no ``autoretry_for``, and ``on_contention="skip"`` never
    calls ``self.retry``, so an ``OperationalError`` (a deadlock Postgres broke on
    this side, #4959) fails the run with the cascade rolled back. Recovery is the
    request row: it stays ``DISPATCHED``, and ``drain_project_cascade_requests``
    re-dispatches it once ``PROJECT_CASCADE_RECOVERY_WINDOW`` (15 minutes) passes.

    No broadcast here: the ``project_deleted`` board event already fired from
    ``perform_destroy`` on commit, and child tombstones reach mobile clients via
    the sync delta pull (the ``sync_seq`` cursor this cascade stamps, ADR-0686),
    not over WebSocket — so there is nothing to re-broadcast and no double-fire
    risk.
    """
    from trueppm_api.apps.projects.models import (
        Project,
        ProjectCascadeRequest,
        ProjectCascadeRequestStatus,
        cascade_project_children_soft_delete,
    )

    project_state = Project.objects.filter(pk=project_id).values_list("is_deleted", flat=True)
    if not project_state:
        logger.info(
            "cascade_project_soft_delete: project %s gone (hard-deleted?) — skipping",
            project_id,
        )
        return
    if not project_state[0]:
        # Restored before this (possibly drain-re-dispatched) run: tombstoning the
        # children of a live project would be data loss. The obligation is void.
        logger.info("cascade_project_soft_delete: project %s restored — skipping", project_id)
        ProjectCascadeRequest.objects.filter(project_id=project_id).exclude(
            status=ProjectCascadeRequestStatus.DONE
        ).update(status=ProjectCascadeRequestStatus.DONE, completed_at=timezone.now())
        return

    from trueppm_api.apps.projects.models import cross_project_edge_rows
    from trueppm_api.apps.projects.services import fan_out_cross_project_edges

    with transaction.atomic():
        # Collect before the cascade tombstones the edges. The surviving endpoint's
        # project otherwise keeps CPM dates constrained by a predecessor that no
        # longer exists, with no event (#4592). A retry finds no live edges, so the
        # fan-out is idempotent.
        cross_edges = cross_project_edge_rows(project_id=project_id)
        cascade_project_children_soft_delete(project_id)
        fan_out_cross_project_edges(cross_edges, created=False, skip_project_ids={str(project_id)})
    ProjectCascadeRequest.objects.filter(project_id=project_id).exclude(
        status=ProjectCascadeRequestStatus.DONE
    ).update(status=ProjectCascadeRequestStatus.DONE, completed_at=timezone.now())
    logger.info("cascade_project_soft_delete: cascaded children for project %s", project_id)


# Pending rows younger than this are left to their own on-commit dispatch, which
# may still be in flight; the drain only picks up what that dispatch stranded.
PROJECT_CASCADE_ORPHAN_WINDOW = timedelta(minutes=2)
# Past this a dispatched row is presumed lost. Well clear of the cascade task's
# 600 s hard limit, so a live cascade is not re-driven underneath itself (and the
# task's own lock would skip it anyway).
PROJECT_CASCADE_RECOVERY_WINDOW = timedelta(minutes=15)
PROJECT_CASCADE_DRAIN_BATCH_SIZE = 100
PROJECT_CASCADE_RETENTION = timedelta(days=7)


@idempotent_task(
    lock_key_template="drain_project_cascade_requests",
    lock_ttl=60,
    on_contention="skip",
    soft_time_limit=25,
    time_limit=30,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.drain_project_cascade_requests",
)
def drain_project_cascade_requests(self: object) -> None:
    """Re-dispatch stranded project soft-delete cascades (#1602). Beat: every 30 s."""
    _do_project_cascade_drain()


@idempotent_task(
    lock_key_template="purge_old_project_cascade_requests",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.purge_old_project_cascade_requests",
)
def purge_old_project_cascade_requests(self: object) -> None:
    """Delete DONE ProjectCascadeRequest rows older than seven days. Nightly."""
    from trueppm_api.apps.projects.models import (
        ProjectCascadeRequest,
        ProjectCascadeRequestStatus,
    )

    deleted, _ = ProjectCascadeRequest.objects.filter(
        status=ProjectCascadeRequestStatus.DONE,
        requested_at__lt=timezone.now() - PROJECT_CASCADE_RETENTION,
    ).delete()
    logger.info("purge_old_project_cascade_requests: deleted %d row(s)", deleted)


def _do_project_cascade_drain() -> None:
    """Business logic for drain_project_cascade_requests — extracted for testability.

    Dispatches PENDING rows past the orphan window and re-queues DISPATCHED rows
    whose cascade never completed. There is no DEAD state: the cascade is
    idempotent and the project is already hidden, so retrying forever costs one
    no-op task per window, whereas abandoning would strand live children.
    """
    from trueppm_api.apps.projects.models import (
        ProjectCascadeRequest,
        ProjectCascadeRequestStatus,
    )

    now = timezone.now()
    recovered = ProjectCascadeRequest.objects.filter(
        status=ProjectCascadeRequestStatus.DISPATCHED,
        dispatched_at__lt=now - PROJECT_CASCADE_RECOVERY_WINDOW,
    ).update(status=ProjectCascadeRequestStatus.PENDING)
    if recovered:
        logger.warning("drain_project_cascade_requests: recovered %d lost cascade(s)", recovered)

    # Recovered rows carry an old requested_at, so they fall inside the same sweep.
    pending = list(
        ProjectCascadeRequest.objects.filter(
            status=ProjectCascadeRequestStatus.PENDING,
            requested_at__lt=now - PROJECT_CASCADE_ORPHAN_WINDOW,
        )
        .order_by("requested_at")
        .values_list("pk", "project_id")[:PROJECT_CASCADE_DRAIN_BATCH_SIZE]
    )
    dispatched = 0
    for pk, project_id in pending:
        try:
            cascade_project_soft_delete.delay(str(project_id))
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.warning(
                "drain_project_cascade_requests: broker unavailable — %d cascade(s) stay pending",
                len(pending) - dispatched,
            )
            break
        ProjectCascadeRequest.objects.filter(
            pk=pk, status=ProjectCascadeRequestStatus.PENDING
        ).update(
            status=ProjectCascadeRequestStatus.DISPATCHED,
            dispatched_at=now,
            attempt_count=F("attempt_count") + 1,
        )
        dispatched += 1
    if dispatched:
        logger.info("drain_project_cascade_requests: dispatched=%d", dispatched)


# ---------------------------------------------------------------------------
# Async project export bundle (ADR-0219, #1266) — mirrors workspace export (ADR-0174)
# ---------------------------------------------------------------------------


@shared_task(  # type: ignore[untyped-decorator]
    bind=True,
    max_retries=EXPORT_MAX_RETRIES,
    soft_time_limit=600,
    time_limit=660,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.run_project_export",
)
def run_project_export(self: object, job_id: str) -> None:
    """Build the project export bundle for ``job_id`` (ADR-0219).

    Idempotent: claims the job under ``select_for_update`` and no-ops unless it is
    ``pending``/``running``, so a duplicate delivery (broker retry, drain re-dispatch)
    cannot produce two archives. Transient failures retry up to ``EXPORT_MAX_RETRIES``
    (the job stays ``running`` so a retry is allowed); on exhaustion the job is marked
    ``failed`` and the Admin can request a fresh export.
    """
    from trueppm_api.apps.projects.export_bundle import build_and_store_project_archive
    from trueppm_api.apps.projects.models import ExportJobStatus, ProjectExportJob

    with transaction.atomic():
        job = ProjectExportJob.objects.select_for_update().filter(pk=job_id).first()
        if job is None:
            logger.warning("run_project_export: job %s not found", job_id)
            return
        if job.status not in (ExportJobStatus.PENDING, ExportJobStatus.RUNNING):
            logger.info("run_project_export: job %s already %s, skipping", job_id, job.status)
            return
        job.status = ExportJobStatus.RUNNING
        job.started_at = timezone.now()
        job.celery_task_id = getattr(getattr(self, "request", None), "id", "") or ""
        job.save(update_fields=["status", "started_at", "celery_task_id"])

    try:
        storage_path, size, sha256 = build_and_store_project_archive(job_id)
    except Exception as exc:
        retries = getattr(getattr(self, "request", None), "retries", 0)
        if retries < EXPORT_MAX_RETRIES:
            logger.warning("run_project_export: job %s failed, retrying", job_id, exc_info=True)
            raise self.retry(exc=exc, countdown=10 * (2**retries)) from exc  # type: ignore[attr-defined]
        logger.exception("run_project_export: job %s failed permanently", job_id)
        ProjectExportJob.objects.filter(pk=job_id).update(
            status=ExportJobStatus.FAILED,
            error_detail=str(exc)[:2000],
            completed_at=timezone.now(),
            encryption_params={},
        )
        return

    retention = _export_retention_days()
    expires_at = timezone.now() + timedelta(days=retention) if retention is not None else None
    # The encryption params (public key, salt, work factor) are needed only to build
    # the file (#2400). Kept after it, they let anyone with database read access test
    # passphrase guesses offline and forge a bundle that opens under the passphrase,
    # so a finished job keeps the mode alone.
    ProjectExportJob.objects.filter(pk=job_id).update(
        status=ExportJobStatus.SUCCESS,
        encryption_params={},
        file_path=storage_path,
        file_size=size,
        file_sha256=sha256,
        expires_at=expires_at,
        completed_at=timezone.now(),
        error_detail="",
    )


@idempotent_task(
    lock_key_template="drain_project_exports",
    lock_ttl=60,
    on_contention="skip",
    soft_time_limit=25,
    time_limit=30,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.drain_project_exports",
)
def drain_project_exports(self: object) -> None:
    """Re-dispatch project export jobs stuck in ``pending``; fail ones past the stale bound."""
    _do_drain_project_exports()


@idempotent_task(
    lock_key_template="purge_expired_project_exports",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.purge_expired_project_exports",
)
def purge_expired_project_exports(self: object) -> None:
    """Delete project export jobs past their link expiry, and their stored archives."""
    _do_purge_expired_project_exports()


def _export_retention_days() -> int | None:
    from django.conf import settings

    return getattr(settings, "TRUEPPM_EXPORT_RETENTION_DAYS", DEFAULT_EXPORT_RETENTION_DAYS)


def _fail_stale_export_jobs(model: Any, label: str) -> int:
    """Fail pending/running export jobs older than ``EXPORT_STALE_JOB_MINUTES``.

    The worker clears ``encryption_params`` only when it finishes. A job whose worker
    was lost (hard kill, dropped message) never finishes, so without this the row
    keeps the public key and salt forever and its in-flight status refuses every
    later request with different encryption settings. ``started_at`` is reset on
    every attempt, so an old one means no attempt has run for the whole bound. The
    status filter on the UPDATE keeps a job that finished in the meantime untouched.
    """
    from django.db.models import Q

    from trueppm_api.apps.projects.models import ExportJobStatus

    cutoff = timezone.now() - timedelta(minutes=EXPORT_STALE_JOB_MINUTES)
    reaped = int(
        model.objects.filter(
            Q(status=ExportJobStatus.PENDING, created_at__lt=cutoff)
            | Q(status=ExportJobStatus.RUNNING, started_at__lt=cutoff)
            | Q(status=ExportJobStatus.RUNNING, started_at__isnull=True, created_at__lt=cutoff)
        ).update(
            status=ExportJobStatus.FAILED,
            error_detail="The export did not finish. Request a new export.",
            completed_at=timezone.now(),
            encryption_params={},
        )
    )
    if reaped:
        logger.warning("%s: failed %d stale export job(s)", label, reaped)
    return reaped


def _do_drain_project_exports() -> None:
    from trueppm_api.apps.projects.models import ExportJobStatus, ProjectExportJob

    _fail_stale_export_jobs(ProjectExportJob, "drain_project_exports")

    orphan_cutoff = timezone.now() - timedelta(minutes=EXPORT_ORPHAN_WINDOW_MINUTES)
    stuck = list(
        ProjectExportJob.objects.filter(
            status=ExportJobStatus.PENDING,
            celery_task_id="",
            created_at__lt=orphan_cutoff,
        ).order_by("created_at")[:EXPORT_DRAIN_BATCH_SIZE]
    )
    if not stuck:
        return
    for job in stuck:
        try:
            run_project_export.delay(str(job.id))
        except SoftTimeLimitExceeded:
            raise
        except Exception:  # pragma: no cover - broker still down, next tick retries
            logger.warning("drain_project_exports: broker still unavailable for %s", job.id)
            break
    logger.info("drain_project_exports: re-dispatched %d job(s)", len(stuck))


def _do_purge_expired_project_exports() -> None:
    from django.core.files.storage import default_storage

    from trueppm_api.apps.projects.models import ProjectExportJob

    retention = _export_retention_days()
    if retention is None:  # retention disabled — keep archives indefinitely
        return
    expired = ProjectExportJob.objects.filter(expires_at__lt=timezone.now())
    count = 0
    for job in expired.iterator():
        if job.file_path:
            try:
                default_storage.delete(job.file_path)
            except OSError:  # pragma: no cover - storage drift, still drop the row
                logger.warning(
                    "purge_expired_project_exports: could not delete file for %s", job.id
                )
        job.delete()
        count += 1
    if count:
        logger.info("purge_expired_project_exports: deleted %d expired export(s)", count)


# ---------------------------------------------------------------------------
# Async program export bundle (ADR-0219, #1958) — the program-grain sibling of
# the project export tasks above; identical durable-execution shape.
# ---------------------------------------------------------------------------


@shared_task(  # type: ignore[untyped-decorator]
    bind=True,
    max_retries=EXPORT_MAX_RETRIES,
    soft_time_limit=600,
    time_limit=660,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.run_program_export",
)
def run_program_export(self: object, job_id: str) -> None:
    """Build the program export bundle for ``job_id`` (ADR-0219, #1958).

    Idempotent: claims the job under ``select_for_update`` and no-ops unless it is
    ``pending``/``running``, so a duplicate delivery (broker retry, drain re-dispatch)
    cannot produce two archives. Transient failures retry up to ``EXPORT_MAX_RETRIES``;
    on exhaustion the job is marked ``failed`` and the Admin can request a fresh export.
    """
    from trueppm_api.apps.projects.export_bundle import build_and_store_program_archive
    from trueppm_api.apps.projects.models import ExportJobStatus, ProgramExportJob

    with transaction.atomic():
        job = ProgramExportJob.objects.select_for_update().filter(pk=job_id).first()
        if job is None:
            logger.warning("run_program_export: job %s not found", job_id)
            return
        if job.status not in (ExportJobStatus.PENDING, ExportJobStatus.RUNNING):
            logger.info("run_program_export: job %s already %s, skipping", job_id, job.status)
            return
        job.status = ExportJobStatus.RUNNING
        job.started_at = timezone.now()
        job.celery_task_id = getattr(getattr(self, "request", None), "id", "") or ""
        job.save(update_fields=["status", "started_at", "celery_task_id"])

    try:
        storage_path, size, sha256 = build_and_store_program_archive(job_id)
    except Exception as exc:
        retries = getattr(getattr(self, "request", None), "retries", 0)
        if retries < EXPORT_MAX_RETRIES:
            logger.warning("run_program_export: job %s failed, retrying", job_id, exc_info=True)
            raise self.retry(exc=exc, countdown=10 * (2**retries)) from exc  # type: ignore[attr-defined]
        logger.exception("run_program_export: job %s failed permanently", job_id)
        ProgramExportJob.objects.filter(pk=job_id).update(
            status=ExportJobStatus.FAILED,
            error_detail=str(exc)[:2000],
            completed_at=timezone.now(),
            encryption_params={},
        )
        return

    retention = _export_retention_days()
    expires_at = timezone.now() + timedelta(days=retention) if retention is not None else None
    # The encryption params (public key, salt, work factor) are needed only to build
    # the file (#2400). Kept after it, they let anyone with database read access test
    # passphrase guesses offline and forge a bundle that opens under the passphrase,
    # so a finished job keeps the mode alone.
    ProgramExportJob.objects.filter(pk=job_id).update(
        status=ExportJobStatus.SUCCESS,
        encryption_params={},
        file_path=storage_path,
        file_size=size,
        file_sha256=sha256,
        expires_at=expires_at,
        completed_at=timezone.now(),
        error_detail="",
    )


@idempotent_task(
    lock_key_template="drain_program_exports",
    lock_ttl=60,
    on_contention="skip",
    soft_time_limit=25,
    time_limit=30,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.drain_program_exports",
)
def drain_program_exports(self: object) -> None:
    """Re-dispatch program export jobs stuck in ``pending``; fail ones past the stale bound."""
    _do_drain_program_exports()


@idempotent_task(
    lock_key_template="purge_expired_program_exports",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.purge_expired_program_exports",
)
def purge_expired_program_exports(self: object) -> None:
    """Delete program export jobs past their link expiry, and their stored archives."""
    _do_purge_expired_program_exports()


def _do_drain_program_exports() -> None:
    from trueppm_api.apps.projects.models import ExportJobStatus, ProgramExportJob

    _fail_stale_export_jobs(ProgramExportJob, "drain_program_exports")

    orphan_cutoff = timezone.now() - timedelta(minutes=EXPORT_ORPHAN_WINDOW_MINUTES)
    stuck = list(
        ProgramExportJob.objects.filter(
            status=ExportJobStatus.PENDING,
            celery_task_id="",
            created_at__lt=orphan_cutoff,
        ).order_by("created_at")[:EXPORT_DRAIN_BATCH_SIZE]
    )
    if not stuck:
        return
    for job in stuck:
        try:
            run_program_export.delay(str(job.id))
        except SoftTimeLimitExceeded:
            raise
        except Exception:  # pragma: no cover - broker still down, next tick retries
            logger.warning("drain_program_exports: broker still unavailable for %s", job.id)
            break
    logger.info("drain_program_exports: re-dispatched %d job(s)", len(stuck))


def _do_purge_expired_program_exports() -> None:
    from django.core.files.storage import default_storage

    from trueppm_api.apps.projects.models import ProgramExportJob

    retention = _export_retention_days()
    if retention is None:  # retention disabled — keep archives indefinitely
        return
    # Bounded per run (#2615). Each iteration is a storage DELETE plus a row
    # DELETE, and the task carries a 55 s soft limit — an unbounded walk over a
    # backlog larger than one window is SIGKILLed partway rather than draining,
    # so the same oversized backlog is retried from the start on every tick and
    # never shrinks. A slice drains it incrementally instead: whatever is left
    # is picked up by the next scheduled run.
    expired = ProgramExportJob.objects.filter(expires_at__lt=timezone.now()).order_by("expires_at")
    count = 0
    for job in expired[:PURGE_BATCH_SIZE]:
        if job.file_path:
            try:
                default_storage.delete(job.file_path)
            except OSError:  # pragma: no cover - storage drift, still drop the row
                logger.warning(
                    "purge_expired_program_exports: could not delete file for %s", job.id
                )
        job.delete()
        count += 1
    if count:
        logger.info("purge_expired_program_exports: deleted %d expired export(s)", count)
    if count == PURGE_BATCH_SIZE and (remaining := expired.count()):
        logger.info(
            "purge_expired_program_exports: batch full, %d expired export(s) remain for the "
            "next run",
            remaining,
        )


# ---------------------------------------------------------------------------
# Async program seed import (ADR-0726, #2574) — the mirror of the export tasks
# above. Same durable-execution shape; the payload travels through storage.
# ---------------------------------------------------------------------------

IMPORT_MAX_RETRIES = 3  # ADR-0726 §Durable Execution item 8
IMPORT_ORPHAN_WINDOW_MINUTES = 10  # ADR-0726 §Durable Execution item 3
IMPORT_DRAIN_BATCH_SIZE = 10


def _import_retention_days() -> int | None:
    """Days a terminal import job (and its stored payload) is kept; ``None`` disables."""
    from django.conf import settings

    value = getattr(settings, "TRUEPPM_IMPORT_RETENTION_DAYS", 7)
    return None if value in (None, 0) else int(value)


@shared_task(  # type: ignore[untyped-decorator]
    bind=True,
    max_retries=IMPORT_MAX_RETRIES,
    soft_time_limit=1800,
    time_limit=1860,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.run_program_import",
)
def run_program_import(self: object, job_id: str) -> None:
    """Build the subtree for a queued seed import (ADR-0726, #2574).

    The request already did the parts that must be synchronous: it validated the
    document, resolved and performed any confirmed replacement, and created the
    program shell. This task only fills that shell, which is why it is *purely
    additive* — and why the claim below is load-bearing rather than decorative.
    A duplicate delivery (drain re-dispatch, ``acks_late`` redelivery after a
    worker loss) would otherwise run the whole build a second time into the same
    program and double every task, dependency, and sprint; ``Task`` carries no
    ``(project, wbs_path)`` unique constraint to catch it.

    Only transient faults retry. A validation or referential failure is
    deterministic — and the request already rejected those synchronously — so it
    goes straight to ``failed`` with the diagnostics on the row.

    A failed job deliberately leaves the empty program shell in place rather than
    cleaning it up: the replaced subtree is in Trash, and the Owner needs both the
    shell and the failed job row to reason about what happened.
    """
    import json

    from django.core.files.storage import default_storage

    from trueppm_api.apps.projects.models import ImportJobStatus, ProgramImportJob
    from trueppm_api.apps.projects.seed import SeedValidationError
    from trueppm_api.apps.projects.seed import import_seed as run_import

    with transaction.atomic():
        job = ProgramImportJob.objects.select_for_update().filter(pk=job_id).first()
        if job is None:
            logger.warning("run_program_import: job %s not found", job_id)
            return
        if job.status not in (ImportJobStatus.PENDING, ImportJobStatus.RUNNING):
            logger.info("run_program_import: job %s already %s, skipping", job_id, job.status)
            return
        job.status = ImportJobStatus.RUNNING
        job.started_at = timezone.now()
        job.celery_task_id = getattr(getattr(self, "request", None), "id", "") or ""
        job.save(update_fields=["status", "started_at", "celery_task_id"])

    program = job.program

    # ``requested_by`` is SET_NULL, so an account deleted between the 202 and
    # this run leaves the importer with no owner to build memberships against.
    # It fails safely today — the importer raises rather than granting anything
    # to ``None`` — but it does so as an unhandled exception that burns all three
    # retries first and lands a traceback string in ``error_detail``. The
    # condition is deterministic, so refuse it up front with a reason the
    # polling client can render (#2615).
    if job.requested_by_id is None:
        logger.warning("run_program_import: job %s has no requester, refusing", job_id)
        _fail_import_job(
            job_id,
            "The account that requested this import no longer exists. "
            "Re-import as an existing user.",
        )
        return

    try:
        with default_storage.open(job.file_path, "rb") as handle:
            payload = json.loads(handle.read().decode("utf-8"))
    except Exception:
        # The payload is gone or unreadable: deterministic, so never retry. The
        # reason is logged, not persisted — a storage exception renders the
        # absolute key path, and ``error_detail`` is served verbatim to any
        # program Admin while ``file_path`` is deliberately withheld from the
        # same serializer.
        logger.exception("run_program_import: payload unreadable for job %s", job_id)
        _fail_import_job(job_id, "The uploaded seed could no longer be read. Re-import the file.")
        return

    resource_report: dict[str, Any] = {}
    try:
        # ``target_program`` adopts the shell the request created, which also
        # tells the importer to skip its own replace pass entirely — the
        # replacement, if any, already happened inside the request the operator
        # authorized (ADR-0726 §4).
        run_import(
            payload,
            owner=job.requested_by,
            create_users=False,
            target_program=program,
            adopt_keys_from=job.replaced_project_ids,
            report=resource_report,
        )
    except SeedValidationError as exc:
        _fail_import_job(job_id, "; ".join(exc.errors)[:2000])
        return
    except SoftTimeLimitExceeded:
        # No retry: the same file would run out of time again. The job must still
        # reach a terminal state, because the drain only re-dispatches PENDING rows
        # and nothing would ever pick up a RUNNING one (#4421).
        _finalize_timed_out_import(job_id, program, resource_report)
        raise
    except Exception as exc:
        retries = getattr(getattr(self, "request", None), "retries", 0)
        if retries < IMPORT_MAX_RETRIES:
            logger.warning("run_program_import: job %s failed, retrying", job_id, exc_info=True)
            raise self.retry(exc=exc, countdown=10 * (2**retries)) from exc  # type: ignore[attr-defined]
        logger.exception("run_program_import: job %s failed permanently", job_id)
        _fail_import_job(job_id, str(exc)[:2000])
        return

    _succeed_import_job(job_id, program, resource_report)


def _succeed_import_job(job_id: str, program: Any, resource_report: dict[str, Any]) -> None:
    """Mark a job ``success`` with the entity counts the polling client renders."""
    from trueppm_api.apps.projects.models import ImportJobStatus, ProgramImportJob

    retention = _import_retention_days()
    expires_at = timezone.now() + timedelta(days=retention) if retention is not None else None
    ProgramImportJob.objects.filter(pk=job_id).update(
        status=ImportJobStatus.SUCCESS,
        result_summary={**_import_summary(program), **resource_report},
        expires_at=expires_at,
        completed_at=timezone.now(),
        error_detail="",
    )


def _finalize_timed_out_import(job_id: str, program: Any, resource_report: dict[str, Any]) -> None:
    """Finalize an import cut off by the soft time limit (#4421).

    The importer writes in one transaction, so either nothing landed or all of it
    did. The limit can also fire in a post-commit callback, and calling that
    ``failed`` would invite a re-import on top of data that is already there.

    The importer writes one recalculation request per project in its transaction and
    dispatches each in a separate post-commit callback, so a limit raised inside one
    of them skips the rest. They are queued
    again here: ``enqueue_recalculate`` adopts a project's PENDING row if it has
    one, and a project that was already recalculated only gets one more pass.
    A failure for one project is logged and the rest are still queued. The
    ``project_created`` broadcasts skipped by the same interruption are not
    re-sent.
    """
    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.scheduling.services import enqueue_recalculate

    project_ids = list(
        Project.objects.filter(program=program, is_deleted=False).values_list("pk", flat=True)
    )
    if project_ids:
        _succeed_import_job(job_id, program, resource_report)
        for project_id in project_ids:
            try:
                enqueue_recalculate(str(project_id))
            except SoftTimeLimitExceeded:
                raise
            except Exception:
                logger.exception(
                    "run_program_import: could not queue a recalculation for project %s",
                    project_id,
                )
        return
    _fail_import_job(
        job_id,
        "The import ran past its time limit and was stopped. Nothing was imported.",
    )


def _import_summary(program: Any) -> dict[str, int]:
    """Entity counts the polling client renders once the job reaches ``success``."""
    from trueppm_api.apps.projects.models import Dependency, Project, Sprint, Task

    project_ids = list(
        Project.objects.filter(program=program, is_deleted=False).values_list("pk", flat=True)
    )
    return {
        "projects": len(project_ids),
        "tasks": Task.objects.filter(project_id__in=project_ids, is_deleted=False).count(),
        "sprints": Sprint.objects.filter(project_id__in=project_ids, is_deleted=False).count(),
        "dependencies": Dependency.objects.filter(
            predecessor__project_id__in=project_ids, is_deleted=False
        ).count(),
    }


def _fail_import_job(job_id: str, detail: str) -> None:
    """Mark a job ``failed`` with a reason the polling client can render.

    Persisted rather than only logged: an async import failure has to be visible
    on the surface that launched it, which is the whole point of returning a job
    handle instead of a 504.
    """
    from trueppm_api.apps.projects.models import ImportJobStatus, ProgramImportJob

    retention = _import_retention_days()
    expires_at = timezone.now() + timedelta(days=retention) if retention is not None else None
    ProgramImportJob.objects.filter(pk=job_id).update(
        status=ImportJobStatus.FAILED,
        error_detail=detail or "The seed could not be imported.",
        expires_at=expires_at,
        completed_at=timezone.now(),
    )


@idempotent_task(
    lock_key_template="drain_program_imports",
    lock_ttl=60,
    on_contention="skip",
    soft_time_limit=25,
    time_limit=30,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.drain_program_imports",
)
def drain_program_imports(self: object) -> None:
    """Re-dispatch seed import jobs stuck in ``pending`` (broker down at on_commit)."""
    _do_drain_program_imports()


@idempotent_task(
    lock_key_template="purge_expired_program_imports",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.purge_expired_program_imports",
)
def purge_expired_program_imports(self: object) -> None:
    """Delete terminal seed import jobs past retention, and their stored payloads."""
    _do_purge_expired_program_imports()


def _do_drain_program_imports() -> None:
    from trueppm_api.apps.projects.models import ImportJobStatus, ProgramImportJob

    # Only rows whose on_commit dispatch demonstrably never landed: still
    # pending, never assigned a task id, and older than the window. A row inside
    # an open on_commit callback is invisible until commit, so the age floor is
    # what stops the drain racing an in-flight upload it would double-dispatch.
    orphan_cutoff = timezone.now() - timedelta(minutes=IMPORT_ORPHAN_WINDOW_MINUTES)
    stuck = list(
        ProgramImportJob.objects.filter(
            status=ImportJobStatus.PENDING,
            celery_task_id="",
            created_at__lt=orphan_cutoff,
        ).order_by("created_at")[:IMPORT_DRAIN_BATCH_SIZE]
    )
    if not stuck:
        return
    for job in stuck:
        try:
            run_program_import.delay(str(job.id))
        except SoftTimeLimitExceeded:
            raise
        except Exception:  # pragma: no cover - broker still down, next tick retries
            logger.warning("drain_program_imports: broker still unavailable for %s", job.id)
            break
    logger.info("drain_program_imports: re-dispatched %d job(s)", len(stuck))


def _do_purge_expired_program_imports() -> None:
    from django.core.files.storage import default_storage

    from trueppm_api.apps.projects.models import ImportJobStatus, ProgramImportJob

    retention = _import_retention_days()
    if retention is None:  # retention disabled — keep rows indefinitely
        return
    # Bounded per run for the same reason as the export purge above (#2615).
    expired = ProgramImportJob.objects.filter(expires_at__lt=timezone.now()).order_by("expires_at")
    count = 0
    reaped = 0
    for job in expired[:PURGE_BATCH_SIZE]:
        if job.file_path:
            try:
                default_storage.delete(job.file_path)
            except OSError:  # pragma: no cover - storage drift, still drop the row
                logger.warning(
                    "purge_expired_program_imports: could not delete payload for %s", job.id
                )
        # A failed import deliberately keeps its program shell so the Owner can
        # reason about what happened (ADR-0726 §Durable Execution 8). That
        # reasoning needs the *job row*, and the job row is what this loop is
        # deleting — so past retention the shell is no longer evidence of
        # anything, it is only an empty program in the Owner's list that nothing
        # reaps. At the seed_import throttle's 6/min that is ~8,600 of them per
        # account per day. Retire it here, at the same moment its explanation
        # goes away, and only if it is still empty: anything the Owner has since
        # built under it makes it theirs, not the importer's leftover.
        # One transaction per job, not one for the batch: a storage error on the
        # next row must not roll back the rows already reaped, and the whole
        # point of the batch is that it can be interrupted and resumed. The
        # atomic block matters because ``soft_delete`` is two statements — the
        # row UPDATE and the ``deleted_version`` stamp the sync tombstone is read
        # from — and this runs in a beat task with no ambient transaction, so
        # without it a crash between them leaves a tombstone sync cannot see.
        with transaction.atomic():
            if job.status == ImportJobStatus.FAILED and _reap_empty_import_shell(job):
                reaped += 1
            job.delete()
        count += 1
    if count:
        logger.info("purge_expired_program_imports: deleted %d expired import(s)", count)
    if reaped:
        logger.info(
            "purge_expired_program_imports: retired %d empty failed-import shell(s)", reaped
        )
    if count == PURGE_BATCH_SIZE and (remaining := expired.count()):
        logger.info(
            "purge_expired_program_imports: batch full, %d expired import(s) remain for the "
            "next run",
            remaining,
        )


def _reap_empty_import_shell(job: Any) -> bool:
    """Tombstone the empty program shell a failed import left behind (#2615).

    Soft-deleted rather than hard-deleted: the program row's ``server_version``
    bump is what reaches offline sync consumers, and a hard delete would strand
    a client that had already seen the shell — the same reasoning that makes
    ``soft_delete_program_subtree`` tombstone the program instead of removing it.
    The shell lands in program Trash (#2587) but is restorable only through the
    API, so every guard below is still a *reason not to touch it*.

    Returns True when a shell was retired.
    """
    from trueppm_api.apps.projects.models import (
        ImportJobStatus,
        Program,
        ProgramImportJob,
        Project,
    )

    # Lock the program before any project row: ``Project.restore`` takes them in
    # that order, and the reverse order here deadlocks the two (#4835). Holding it
    # also keeps the live-project guard below true until commit. The caller owns
    # the transaction.
    program = (
        Program.objects.select_for_update().filter(pk=job.program_id, is_deleted=False).first()
    )
    if program is None:  # already gone, or already tombstoned by a replace
        return False
    if Project.objects.filter(program_id=program.pk, is_deleted=False).exists():
        return False
    # A later import that succeeded into the same shell makes it real, even
    # though *this* job failed.
    if (
        ProgramImportJob.objects.filter(program_id=program.pk)
        .exclude(pk=job.pk)
        .exclude(status=ImportJobStatus.FAILED)
        .exists()
    ):
        return False
    # Projects trashed under the shell still point at it. Detach them (and record
    # them for a program restore) so restoring one cannot bring it back live under
    # a deleted program (#4835). The guard above left no live project here.
    detached = []
    for project in Project.objects.select_for_update().filter(program_id=program.pk):
        project.program = None
        project.save(update_fields=["program"])
        detached.append(project.pk)
    program.detached_project_ids = detached
    # The ``server_version`` bump ``soft_delete`` writes is the delivery
    # mechanism: an offline client learns the shell is gone from its next sync
    # delta, which is the same path that carries every other program tombstone.
    #
    # Deliberately **no** ``program_deleted`` broadcast, unlike
    # ``soft_delete_program_subtree``. That one runs in a request a user is
    # watching; this runs in a nightly sweep, weeks later, over a shell that by
    # definition nobody has open. And ``broadcast_board_event`` is synchronous
    # (``async_to_sync`` over the channel layer) with no enclosing atomic block
    # here, so ``on_commit`` would fire it inline — up to ``PURGE_BATCH_SIZE``
    # blocking round-trips inside the same 55 s budget the batching above exists
    # to protect, for an event that no consumer can currently receive anyway
    # (program groups have no ``group_add``, #836).
    program.soft_delete()
    return True


# ---------------------------------------------------------------------------
# Schedule outline batch operation undo ledgers (ADR-0810, #2756)
# ---------------------------------------------------------------------------
# PasteManyOperation and CascadeClassificationOperation, not CsvImportRequest —
# that table already has its own retention story (task_batch_services.py's
# import-fix section). Shaped like purge_expired_project_exports above, not the
# consolidated ADR-0173 retention coordinator (apps/observability): that
# coordinator's RETENTION_SPECS is a deliberately curated, count-asserted set of
# six tables surfaced in an operator-facing editor, and folding a seventh in
# would be scope beyond what #2756 asked for. A plain settings-driven purge,
# same shape as the export/import job purges already in this file, is
# consistent with the (lighter) precedent those set.


def _batch_operation_retention_days() -> int | None:
    from django.conf import settings

    return getattr(settings, "TRUEPPM_BATCH_OPERATION_RETENTION_DAYS", 30)


@idempotent_task(
    lock_key_template="purge_expired_batch_operations",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="projects.purge_expired_batch_operations",
)
def purge_expired_batch_operations(self: object) -> None:
    """Delete paste-many/cascade/bulk-edit undo ledger rows past retention, undone or not."""
    _do_purge_expired_batch_operations()


def _structural_operation_retention_days() -> int | None:
    """Structural rows get their own, shorter window (ADR-0880 Sec.9).

    A structural act fires on every indent and every drag, so an afternoon of outlining
    is hundreds of rows where a paste-many is a handful. Sharing the 30-day batch
    window would accumulate an order of magnitude more rows for a horizon nobody uses:
    the undo affordance is session-scoped (the session trail caps at 10 entries), so
    7 days comfortably outlives any session while keeping the table small.
    """
    from django.conf import settings

    return getattr(settings, "TRUEPPM_STRUCTURAL_OPERATION_RETENTION_DAYS", 7)


def _do_purge_expired_batch_operations() -> None:
    from trueppm_api.apps.projects.models import (
        BulkEditOperation,
        CascadeClassificationOperation,
        PasteManyOperation,
        StructuralOperation,
    )

    retention = _batch_operation_retention_days()
    paste_deleted = cascade_deleted = bulk_edit_deleted = structural_deleted = 0
    if retention is not None:  # None disables retention — keep rows indefinitely
        cutoff = timezone.now() - timedelta(days=retention)
        paste_deleted, _ = PasteManyOperation.objects.filter(created_at__lt=cutoff).delete()
        cascade_deleted, _ = CascadeClassificationOperation.objects.filter(
            created_at__lt=cutoff
        ).delete()
        bulk_edit_deleted, _ = BulkEditOperation.objects.filter(created_at__lt=cutoff).delete()

    structural_retention = _structural_operation_retention_days()
    if structural_retention is not None:
        structural_cutoff = timezone.now() - timedelta(days=structural_retention)
        structural_deleted, _ = StructuralOperation.objects.filter(
            created_at__lt=structural_cutoff
        ).delete()

    total = paste_deleted + cascade_deleted + bulk_edit_deleted + structural_deleted
    if total:
        logger.info(
            "purge_expired_batch_operations: deleted %d paste-many + %d cascade "
            "+ %d bulk-edit + %d structural row(s)",
            paste_deleted,
            cascade_deleted,
            bulk_edit_deleted,
            structural_deleted,
        )


# ---------------------------------------------------------------------------
# Template application (ADR-0789, #2729)
# ---------------------------------------------------------------------------
# Celery's autodiscover_tasks() only imports ``<app>/tasks.py``, so a task defined
# in a sibling module never registers and its Beat entry silently resolves to
# nothing — the drain would appear scheduled and never run. Re-exported here so
# the two template tasks are discovered, while their implementation stays in
# ``template_tasks.py`` next to the rest of the template code.
from trueppm_api.apps.projects.template_tasks import (  # noqa: E402
    apply_template,
    drain_template_apply_queue,
)

__all__ = ["apply_template", "drain_template_apply_queue"]


@idempotent_task(
    lock_key_template="sweep_project_event_notices",
    lock_ttl=600,
    on_contention="skip",
    soft_time_limit=280,
    time_limit=300,
    acks_late=True,
    reject_on_worker_lost=True,
    max_retries=0,
    name="projects.sweep_project_event_notices",
)
def sweep_project_event_notices(self: object) -> None:
    """Hourly: send the overdue and over-budget notices (#3016, ADR-1797).

    No retry: each sweep is one transaction, and the next tick sees the same state.
    """
    from trueppm_api.apps.projects.project_event_sweeps import (
        sweep_budget_alerts,
        sweep_overdue_tasks,
    )

    # Separately, so a fault in costing cannot stop the overdue notices.
    for sweep in (sweep_overdue_tasks, sweep_budget_alerts):
        try:
            logger.info("%s: %d notice(s)", sweep.__name__, sweep())
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.exception("%s failed", sweep.__name__)
