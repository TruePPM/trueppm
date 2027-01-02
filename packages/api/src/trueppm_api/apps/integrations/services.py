"""Service layer for user-scoped external task sync (ADR-0097 §4).

``enqueue_external_sync`` is the single entry point that queues a read-only pull
of one ``(user, source)`` connection. It follows the canonical transactional
outbox shape (ADR-0017/0019): write an ``ExternalSyncRequest`` row inside a
transaction, then a best-effort ``transaction.on_commit`` dispatch of the
``external_sync`` Celery task. If the broker is down the row stays ``PENDING``
and the 300 s ``drain-external-sync`` Beat task recovers it.

Never call ``external_sync.delay()`` directly from a view — the outbox row is
what makes the pull survive a broker outage (ADR-0097 §Durable Execution #4).
"""

from __future__ import annotations

import logging
from datetime import datetime

from celery.exceptions import SoftTimeLimitExceeded
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone

from .external_sources import EXTERNAL_TASK_SOURCES
from .models import (
    ExternalSyncRequest,
    ExternalSyncRequestReason,
    ExternalSyncRequestStatus,
)

logger = logging.getLogger(__name__)

# Minimum spacing between *manual* refreshes of one connection (ADR-0097
# §Resolution #5 "per-user cooldown ≥60 s"). The partial-unique constraint
# already coalesces a burst onto one in-flight pull; this outer bound also
# rate-limits back-to-back refreshes *after* a pull completes, so a user
# hammering the button cannot walk Jira's rate budget. The periodic poll and the
# on-open refresh are exempt — they are already low-frequency by construction.
MANUAL_SYNC_COOLDOWN_SECONDS = 60


class SyncCooldownActive(Exception):
    """A manual refresh was requested inside the per-connection cooldown window.

    Carries ``retry_after`` (seconds) so the view can answer ``429`` with a
    ``Retry-After`` header rather than silently swallowing the request.
    """

    def __init__(self, retry_after: int) -> None:
        self.retry_after = retry_after
        super().__init__(f"Sync cooldown active — retry in {retry_after}s")


def enqueue_external_sync(
    user_id: int,
    source: str,
    *,
    reason: ExternalSyncRequestReason = ExternalSyncRequestReason.MANUAL,
    ignore_cooldown: bool = False,
) -> ExternalSyncRequest | None:
    """Queue a read-only pull of one external-source connection (outbox + dispatch).

    Idempotent: if a ``PENDING`` row already exists for ``(user, source)`` it is
    adopted (coalescing a burst of triggers onto one pull) rather than stacking a
    second Jira fetch — mirrors ``scheduling.enqueue_recalculate``. While a pull is
    already running, the row waits for it to finish (:func:`dispatch_external_sync`).

    Args:
        user_id: Owner of the connection (rows are strictly per-user).
        source: An ``EXTERNAL_TASK_SOURCES`` key (e.g. ``"jira"``).
        reason: Why the pull was queued. A ``POLL`` pull reads the owner's time less often,
            and an adopted ``POLL`` row takes the reason of anything else that adopts it.
        ignore_cooldown: Skip the manual cooldown. For the worker, which replaces a
            pull it had to drop because the owner changed the connection under it;
            the cooldown would count from the dropped pull.

    Returns:
        The queued (or adopted) ``ExternalSyncRequest``, or ``None`` if a race
        transitioned the pending row out from under the adopt path.

    Raises:
        ValueError: ``source`` is not a registered external task source.
        SyncCooldownActive: ``reason`` is ``MANUAL`` and the last request for this
            connection is inside :data:`MANUAL_SYNC_COOLDOWN_SECONDS`.
    """
    if EXTERNAL_TASK_SOURCES.get(source) is None:
        raise ValueError(f"Unknown external task source {source!r}.")

    now = timezone.now()

    # Manual-refresh cooldown (ADR-0097 §Resolution #5). Measured from the most
    # recent request's ``requested_at`` regardless of its terminal state, so a
    # completed pull still blocks an immediate re-trigger. Poll / on-open reasons
    # skip this — they are already spaced by their Beat cadence.
    if reason == ExternalSyncRequestReason.MANUAL and not ignore_cooldown:
        last = (
            ExternalSyncRequest.objects.filter(user_id=user_id, source=source)
            .order_by("-requested_at")
            .first()
        )
        if last is not None:
            elapsed = (now - last.requested_at).total_seconds()
            if elapsed < MANUAL_SYNC_COOLDOWN_SECONDS:
                raise SyncCooldownActive(
                    retry_after=max(1, int(MANUAL_SYNC_COOLDOWN_SECONDS - elapsed))
                )

    waiting = ExternalSyncRequest.objects.filter(
        user_id=user_id, source=source, status=ExternalSyncRequestStatus.PENDING
    )
    # Look before inserting. While another request is sending the waiting row to the
    # broker, an insert would wait on that row's unique-index entry until the send is
    # over, which takes seconds when the broker is down. A plain read does not wait.
    req = waiting.first()
    if req is None:
        try:
            with transaction.atomic():
                req = ExternalSyncRequest.objects.create(
                    user_id=user_id, source=source, reason=reason
                )
        except IntegrityError:
            # Another trigger inserted the PENDING row after the look above.
            req = waiting.first()
            if req is None:
                # Race: the row left PENDING between the insert and this lookup — the
                # other writer already dispatched it, so there is nothing to do.
                return None

    if reason != ExternalSyncRequestReason.POLL and req.reason == ExternalSyncRequestReason.POLL:
        # Someone asked for the waiting poll, so it must read what they asked for. A row
        # locked by a sender is left alone: this can run in a web request.
        with transaction.atomic():
            row = waiting.select_for_update(skip_locked=True).first()
            if row is not None:
                row.reason = reason
                row.save(update_fields=["reason"])

    # A PENDING row that already existed is adopted. It may be stranded (its own dispatch
    # failed on a broker blip) and every subsequent trigger would otherwise pile up behind
    # it. Re-dispatching now collapses them into one pull with the latest Jira data.
    #
    # Unless it is a rate-limited pull sitting out the clock the source itself gave us
    # (``_requeue_rate_limited`` puts it back in PENDING with ``next_attempt_at``).
    # Dispatching it now would re-hit the source inside its own ``Retry-After`` and earn
    # another 429 — the ADR-0097 §4 "backoff that respects Retry-After" promise, broken by
    # the trigger rather than by the backoff.
    #
    # This is routine, because a new connection polls by default (#2707): the poll ticks
    # every 15 minutes and ``_RATE_LIMIT_MAX_BACKOFF`` is also 15 minutes, so an always-on
    # connection reliably ticks inside an active backoff window with nobody touching the
    # UI. ``drain_external_sync`` already honors the same clock and re-dispatches on its own
    # 300 s cadence, so leaving the row alone loses nothing — the pull still happens, just
    # when the source said it could.
    if req.next_attempt_at is not None and req.next_attempt_at > now:
        return req

    dispatch_on_commit(user_id, source, wait=False)
    return req


def ready_to_run(now: datetime) -> Q:
    """Select the waiting pulls that may start at ``now``.

    A rate-limited pull carries the time the source gave us; sending it earlier would only
    earn another 429 (#2924). Null is the ordinary case and means "ready".
    """
    return Q(status=ExternalSyncRequestStatus.PENDING) & (
        Q(next_attempt_at__isnull=True) | Q(next_attempt_at__lte=now)
    )


def violates(exc: IntegrityError, constraint: str) -> bool:
    """Whether ``exc`` was raised by exactly this database constraint."""
    diag = getattr(exc.__cause__, "diag", None)
    return getattr(diag, "constraint_name", None) == constraint


class _SendFailed(Exception):
    """The broker refused the message; raised to roll the claim back."""


def claim(req: ExternalSyncRequest, now: datetime) -> bool:
    """Mark a waiting pull as the running one, unless another pull is running.

    The only place a row goes from ``PENDING`` to ``DISPATCHED``. The caller must hold the
    lock on ``req`` and have checked :func:`ready_to_run`.
    """
    running = ExternalSyncRequest.objects.filter(
        user_id=req.user_id, source=req.source, status=ExternalSyncRequestStatus.DISPATCHED
    )
    if running.exists():
        return False
    req.status = ExternalSyncRequestStatus.DISPATCHED
    req.dispatched_at = now
    try:
        with transaction.atomic():
            req.save(update_fields=["status", "dispatched_at"])
    except IntegrityError as exc:
        # Another pull started after the check above. No other claim can do that, because
        # the row it would start is the one locked here, but a pod of the previous release
        # updates rows without locking them.
        if not violates(exc, "external_sync_one_dispatched_per_user_source"):
            raise
        return False
    return True


def dispatch_external_sync(user_id: int, source: str, *, wait: bool = True) -> bool:
    """Claim the connection's waiting pull and send it, unless one is already running.

    A connection has at most one waiting row, so ``(user_id, source)`` names it, and its
    row lock lets one of several dispatchers (request, drain, poll, a finishing pull)
    through.

    While another pull is running, the waiting row stays ``PENDING``: retiring the running
    one calls this again, and the drain covers a worker that died before it could.

    The message is sent inside the claim's transaction. A failed send therefore rolls the
    row back to ``PENDING`` with no release step that a crash could skip, and a worker that
    picks the message up early waits on the row lock until the claim is committed. The
    lock is held for as long as the send takes: well under a second when the broker refuses
    the connection, and up to its socket timeout (10 s) when it accepts one and says nothing.

    Args:
        user_id: Owner of the connection.
        source: An ``EXTERNAL_TASK_SOURCES`` key.
        wait: Whether to wait for the row lock. ``False`` for a trigger, which can run in a
            web request: whoever holds the row is already sending it or parking it. A
            finishing pull and the drain must wait. The holder may have looked before that
            pull was retired and be about to leave the row alone, and then no one else
            would start it until the next drain.

    Returns:
        Whether this call claimed the row and sent it to Celery. ``False`` when nothing is
        ready, another pull is running, the broker is unavailable, or the row is locked
        and ``wait`` is ``False``.
    """
    from .tasks import external_sync

    now = timezone.now()
    try:
        with transaction.atomic():
            req = (
                ExternalSyncRequest.objects.select_for_update(skip_locked=not wait)
                .filter(ready_to_run(now), user_id=user_id, source=source)
                .first()
            )
            if req is None or not claim(req, now):
                return False
            try:
                result = external_sync.delay(str(req.pk))
            except SoftTimeLimitExceeded:
                raise
            except Exception as exc:
                raise _SendFailed from exc
            req.celery_task_id = result.id
            req.save(update_fields=["celery_task_id"])
    except _SendFailed:
        logger.exception(
            "external_sync: could not send the pull for user=%s source=%s "
            "— it stays pending and drain_external_sync will retry",
            user_id,
            source,
        )
        return False
    return True


def dispatch_on_commit(user_id: int, source: str, *, wait: bool = True) -> None:
    """Start the connection's waiting pull once the current transaction commits.

    Deferred so the outbox row, or the retirement of the pull it waits for, is committed
    before :func:`dispatch_external_sync` looks. ``wait`` is passed on to it.
    """
    transaction.on_commit(lambda: dispatch_external_sync(user_id, source, wait=wait))
