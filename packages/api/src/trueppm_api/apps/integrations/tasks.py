"""Celery workers for user-scoped external task sync (ADR-0097 §4).

Four tasks, all registered under short names for Beat (#319):

- ``external_sync`` — pull one ``ExternalSyncRequest``'s connection: fetch the
  owner's assigned items from the source, upsert them into ``ExternalWorkItem``,
  soft-remove any that vanished, and flip the connection to ``connected`` /
  ``auth_failed`` / ``invalid_filter``. Idempotent under the row's
  ``@idempotent_task`` lock.
- ``drain_external_sync`` — 300 s outbox drain: dispatch stranded ``PENDING``
  rows and recover orphaned ``DISPATCHED`` ones (ADR-0097 §Durable Execution #2).
- ``poll_external_sources`` — low-frequency poll: enqueue a pull for every
  connection with ``config["poll_enabled"]`` set. Connecting a source sets it, and the
  Connected Accounts toggle turns it off (ADR-0097 §4, #2707 amendment). No-ops until
  a user connects a source.
- ``purge_external_sync`` — nightly cleanup: hard-delete terminal outbox rows and
  long-stale ``ExternalWorkItem`` cache rows (ADR-0097 §Durable Execution #6).

Security (ADR-0097 §Resolution #2): the PAT and ``Authorization`` header never
reach a log line — only the source key, user id, and a scrubbed error class are
recorded. The pull can **never** mint a ``Task`` (the §2 read-only invariant).
"""

from __future__ import annotations

import copy
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any
from uuid import UUID

from celery.exceptions import SoftTimeLimitExceeded
from django.db import IntegrityError, models, transaction
from django.utils import timezone

from trueppm_api.apps.timetracking.external_time import apply_span, read_since, record_status
from trueppm_api.core.idempotent import idempotent_task

from .connections import (
    STATUS_AUTH_FAILED,
    STATUS_CONNECTED,
    STATUS_INVALID_FILTER,
    SYNC_FAILURE_REASONS,
    SYNC_REASON_AUTH_FAILED,
    SYNC_REASON_DECRYPT_FAILED,
    SYNC_REASON_INVALID_FILTER,
    SYNC_REASON_RATE_LIMITED,
    SYNC_REASON_UNREACHABLE,
    reads_time,
)
from .encryption import decrypt_secret
from .external_sources import (
    EXTERNAL_TASK_SOURCES,
    ExternalFetchResult,
    ExternalSourceAuthError,
    ExternalSourceConfigError,
    ExternalSourceError,
    ExternalSourceRateLimited,
    ExternalWorkItemDTO,
)
from .jira_worklogs import (
    MAX_PULL_SECONDS,
    TIME_SOURCES,
    TIME_STATUS_UNAVAILABLE,
    JiraAccount,
    OutOfTime,
    SpanReading,
    WorklogReader,
    spans_to_read,
    time_status_for,
)
from .models import (
    CredentialKind,
    ExternalSyncRequest,
    ExternalSyncRequestReason,
    ExternalSyncRequestStatus,
    ExternalWorkItem,
    IntegrationCredential,
)
from .services import (
    claim,
    dispatch_external_sync,
    dispatch_on_commit,
    enqueue_external_sync,
    ready_to_run,
    violates,
)

logger = logging.getLogger(__name__)

# Per-(user, source) cache cap (ADR-0097 §Decision #4 "bounded growth"). The
# frozen source ABC fetches a single ~100-item page, so this is a defensive DB
# bound rather than a routinely-hit limit; when a page ever exceeds it we keep
# the first CACHE_ITEM_CAP and drop the rest so the cache stays bounded.
CACHE_ITEM_CAP = 500

# The ``config["last_sync"]["reason"]`` vocabulary is defined in ``connections``
# — beside the read surface that serves it, so that surface can validate against
# it without importing back into this module. Re-exported here because this is
# the only module that *writes* it, and every writer should reach for it by name.
__all__ = [
    "SYNC_FAILURE_REASONS",
    "SYNC_REASON_AUTH_FAILED",
    "SYNC_REASON_DECRYPT_FAILED",
    "SYNC_REASON_INVALID_FILTER",
    "SYNC_REASON_RATE_LIMITED",
    "SYNC_REASON_UNREACHABLE",
    "drain_external_sync",
    "external_sync",
    "poll_external_sources",
    "purge_external_sync",
]

# Drain floor: a PENDING row younger than this was almost certainly just handed
# to on_commit dispatch, so the drain skips it to avoid a double-dispatch race
# (ADR-0097 §Durable Execution #3). Older PENDING rows are genuinely stranded.
_DRAIN_PENDING_FLOOR = timedelta(minutes=2)

# Hard limit of one pull. Reading a person's time takes many requests, so it is well above
# MAX_PULL_SECONDS: a request under way when that runs out may still finish.
_SYNC_TIME_LIMIT = 60

# How old the copy of a person's time is before the background poll reads it again. A read
# can hold a worker slot for the whole pull, and the shipped chart has two for both queues.
# A pull someone asked for reads every time.
_POLL_TIME_FLOOR = timedelta(hours=1)

# Orphan recovery: a DISPATCHED row this old outlived any real pull (which is killed at
# _SYNC_TIME_LIMIT), so its worker died — reset it to PENDING for re-dispatch. Must stay
# above that limit. Matches the scheduling drain's 10-minute window.
_DRAIN_ORPHAN_CUTOFF = timedelta(minutes=10)

# Rate-limit backoff (#2924). Used when a 429 carries no usable ``Retry-After``;
# a header value always wins. Clamped at the top end so a source answering with an
# absurd Retry-After (or a clock-skewed HTTP-date) cannot park a pull for hours.
_RATE_LIMIT_DEFAULT_BACKOFF = timedelta(seconds=60)
_RATE_LIMIT_MAX_BACKOFF = timedelta(minutes=15)

# How many times one pull may be re-queued for rate limiting before it retires.
# Bounds the loop for a source that 429s indefinitely; the user's next manual
# refresh (or the poll) starts a fresh row, so this is not a permanent give-up.
_MAX_RATE_LIMIT_ATTEMPTS = 3

# Retention windows for the nightly purge.
_OUTBOX_RETENTION = timedelta(days=7)
# Stale (vanished-from-Jira) items linger briefly so My Work can show a just-
# completed item, then are hard-deleted (ADR-0097 §5).
_STALE_ITEM_RETENTION = timedelta(days=7)


# ---------------------------------------------------------------------------
# external_sync — pull one connection
# ---------------------------------------------------------------------------


@idempotent_task(
    lock_key_template="external_sync:{0}",
    lock_ttl=90,
    on_contention="skip",
    soft_time_limit=50,
    time_limit=_SYNC_TIME_LIMIT,
    acks_late=True,
    reject_on_worker_lost=True,
    # The outcome is on the outbox row; nothing reads the Celery result. Keeping one would
    # also make every send subscribe to the result store first, which retries for about
    # 20 s when Valkey is down, and the send can be in a web request.
    ignore_result=True,
    name="integrations.external_sync",
)
def external_sync(self: object, request_id: str) -> None:
    """Execute one queued external-source pull.

    Locked per request id so a duplicate dispatch (on_commit + drain racing)
    converges rather than double-fetching; ``on_contention="skip"`` drops the
    loser because the winner already did the work.
    """
    _do_sync(request_id)


#: ``config`` keys a fetch does not depend on: the worker's own three, and the poll switch.
#: Every other key counts as a fetch setting, including one a source outside this repo adds.
_NON_FETCH_CONFIG_KEYS = frozenset({"status", "last_sync", "time_status", "poll_enabled"})


def _fetch_settings(config: dict[str, Any] | None) -> dict[str, Any]:
    """The part of ``config`` that decides what a fetch asks the source for."""
    return {k: v for k, v in (config or {}).items() if k not in _NON_FETCH_CONFIG_KEYS}


@dataclass(frozen=True)
class _PullInputs:
    """What one fetch was made with, kept to check the connection still says the same.

    The plaintext secret is compared, not the ciphertext: Fernet output differs on every
    encryption, so ``reencrypt_integration_secrets`` rewrites the column without
    changing the token.
    """

    credential_id: UUID
    source: str
    base_url: str
    config: dict[str, Any]
    secret: str = field(repr=False)

    def still_match(self, cred: IntegrationCredential) -> bool:
        """Whether ``cred`` is the same connection with the same fetch settings."""
        if cred.pk != self.credential_id or cred.base_url != self.base_url:
            return False
        if _fetch_settings(cred.config) != _fetch_settings(self.config):
            return False
        try:
            return decrypt_secret(cred.secret_ciphertext) == self.secret
        except Exception:
            # Unreadable now but readable before the fetch, so it was replaced.
            return False


def _do_sync(request_id: str) -> None:
    """Business logic for ``external_sync`` — extracted for direct testing.

    Three steps, so that no row lock is held across the network call:

    1. In one transaction, check the outbox row and read the connection.
    2. Fetch the owner's assigned items, outside any transaction.
    3. In a second transaction, lock the row and the connection again and write the
       outcome, but only if the connection is still the one the fetch used. The owner
       can disconnect, rotate the token or change the filter while the source answers,
       and an outcome of the old settings says nothing about the new ones.
    4. If the owner also has their time read, :func:`_pull_time` repeats steps 2 and 3 for
       it before the row is retired, so no second pull of the connection runs beside it.
       A background poll leaves out time read within :data:`_POLL_TIME_FLOOR`.

    Lock order is outbox row, then connection, then cached items. Disconnecting takes
    the connection before the items too, so it either runs first (and step 3 finds no
    connection) or waits and then deletes what step 3 wrote.

    Rate limiting also locks the connection's waiting outbox row, last. Whoever holds a
    waiting row asks for another lock only after claiming it, which is refused while the
    pull being rate-limited is running, so that cannot deadlock.

    A finished row is a no-op, so a re-dispatch is safe. A ``PENDING`` one is claimed and run
    only when it is ready and no other pull of the connection is running: a duplicate
    message must not end a rate-limit wait.
    """
    now = timezone.now()
    deadline = time.monotonic() + MAX_PULL_SECONDS
    with transaction.atomic():
        inputs = _open_pull(request_id, now)
    if inputs is None:
        return

    source_cls = EXTERNAL_TASK_SOURCES.get(inputs.source)
    assert source_cls is not None  # _open_pull retired the row otherwise
    outcome: ExternalFetchResult | ExternalSourceError
    try:
        outcome = source_cls().fetch_assigned_items_result(
            base_url=inputs.base_url,
            secret=inputs.secret,
            # A copy, because ``inputs`` is what the connection is compared with below. A
            # source that edits its argument would make every pull look out of date.
            config=copy.deepcopy(inputs.config),
        )
    except ExternalSourceError as exc:
        outcome = exc

    read_time = False
    items_error = ""  # why the items were not read, when the pull goes on to the time
    with transaction.atomic():
        locked = _lock_live_pull(request_id)
        if locked is None:
            return
        req, cred = locked
        if not inputs.still_match(cred):
            _supersede(req, cred, inputs, outcome, now)
        elif isinstance(outcome, ExternalSourceConfigError):
            # The stored filter picks the items and the time search never uses it (ADR-1813
            # §3), so a refused one flags the connection and the pull goes on to the time.
            read_time = _time_is_due(req, cred, now)
            items_error = STATUS_INVALID_FILTER
            _record_fetch_error(req, cred, outcome, now, keep_row=read_time)
        elif isinstance(outcome, ExternalSourceError):
            _record_fetch_error(req, cred, outcome, now)
        else:
            stored = _apply_pull(req.user_id, req.source, outcome.items, now)
            # Successful pull: stamp the connection with its outcome and retire the row.
            cred.last_used_at = now
            _set_connection_status(
                cred,
                STATUS_CONNECTED,
                last_sync=_successful_outcome(outcome, stored, now),
                extra_save_fields=["last_used_at"],
            )
            read_time = _time_is_due(req, cred, now)
            if not read_time:
                _retire(req, ExternalSyncRequestStatus.DONE)
    if read_time:
        _pull_time(request_id, inputs, now, deadline, items_error=items_error)


def _time_is_due(req: ExternalSyncRequest, cred: IntegrationCredential, now: datetime) -> bool:
    """Whether this pull reads the owner's time after its items (ADR-1813 §3)."""
    return (
        req.source in TIME_SOURCES
        and reads_time(cred.config)
        and not (
            req.reason == ExternalSyncRequestReason.POLL
            and read_since(user_id=req.user_id, source=req.source, moment=now - _POLL_TIME_FLOOR)
        )
    )


def _pull_time(
    request_id: str,
    inputs: _PullInputs,
    now: datetime,
    deadline: float,
    *,
    items_error: str = "",
) -> None:
    """Read the owner's own logged time and end the pull (ADR-1813 §3).

    Runs after the items are stored, so a slow or failing read of time costs My Work
    nothing. It also runs when Jira refused the item filter: ``items_error`` then says so,
    and the row retires ``DEAD`` with it. Each span of days is stored as soon as it is
    read, which is why running out of time loses only what was not reached.

    A failure here never touches the connection's own status. The item pull used the same
    token a moment ago, so "reconnect" would be the wrong advice; the next pull flags a
    token that has really died. A 429 is the exception that does reach the row: the source
    asked for a pause, and it means every request, so the whole pull waits.
    """
    stopped: ExternalSourceError | None = None
    partial = False
    skipped = 0
    try:
        reader = WorklogReader(
            base_url=inputs.base_url,
            secret=inputs.secret,
            config=copy.deepcopy(inputs.config),
            deadline=deadline,
        )
        account = reader.read_account()
        for start, end in spans_to_read(account, now):
            reading = reader.read_span(account, start, end)
            if not _store_span(request_id, inputs, account, reading, now):
                return
            skipped += reading.skipped
            partial = partial or not reading.complete
            if reading.stopped is not None:
                stopped = reading.stopped
                break
    except SoftTimeLimitExceeded:
        stopped = OutOfTime("the pull reached its time limit")
    except ExternalSourceError as exc:
        stopped = exc

    with transaction.atomic():
        locked = _lock_live_pull(request_id)
        if locked is None:
            return
        req, cred = locked
        if not inputs.still_match(cred):
            _supersede(req, cred, inputs, stopped, now)
            return
        _record_time_status(cred, time_status_for(stopped, partial=partial), skipped=skipped)
        if isinstance(stopped, ExternalSourceRateLimited):
            _requeue_rate_limited(req, stopped.retry_after, now, cred=cred, items_recorded=True)
        elif items_error:
            _mark_dead(req, items_error)
        else:
            _retire(req, ExternalSyncRequestStatus.DONE)


def _store_span(
    request_id: str,
    inputs: _PullInputs,
    account: JiraAccount,
    reading: SpanReading,
    now: datetime,
) -> bool:
    """Store one span, or return ``False`` if the pull is over.

    The connection is locked and compared again first: the owner may have turned reading
    off, disconnected or changed the account while Jira answered, and that has already
    deleted what this would write back.
    """
    with transaction.atomic():
        locked = _lock_live_pull(request_id)
        if locked is None:
            return False
        req, cred = locked
        if not inputs.still_match(cred):
            _supersede(req, cred, inputs, reading.stopped, now)
            return False
        apply_span(
            user_id=req.user_id,
            source=req.source,
            account_ref=account.ref,
            time_zone=account.time_zone.key,
            start=reading.start,
            end=reading.end,
            rows=reading.rows,
            complete=reading.complete,
        )
        return True


def _record_time_status(cred: IntegrationCredential, status: str, *, skipped: int = 0) -> None:
    """Record how reading the owner's time went, if they have it read at all.

    On the connection for its settings page, and beside the time itself for the week.
    """
    if cred.provider not in TIME_SOURCES or not reads_time(cred.config):
        return
    _merge_config(cred, {"time_status": status})
    record_status(user_id=cred.user_id, source=cred.provider, status=status, skipped=skipped)


def _lock_live_pull(
    request_id: str, *, claim_at: datetime | None = None
) -> tuple[ExternalSyncRequest, IntegrationCredential] | None:
    """Lock the outbox row and its connection, or retire the row and return ``None``.

    The caller must be in a transaction. ``of=("self",)`` keeps the lock off the joined
    user row, which every write of the account needs.

    ``claim_at`` is set when the pull starts. A pod of the previous release sends the
    message first and marks the row ``DISPATCHED`` afterwards, so during a rolling deploy
    the message can arrive while the row is still ``PENDING``. Ignoring it would leave the
    row ``DISPATCHED`` with no message until the drain recovers it 10 minutes later.
    """
    req = ExternalSyncRequest.objects.select_for_update().filter(id=request_id).first()
    if req is None:
        # Purged between dispatch and execution — nothing to do.
        return None
    if req.status != ExternalSyncRequestStatus.DISPATCHED:
        # Already processed by the winning dispatch, or back in the queue. A queued row
        # that may not start yet stays there: whoever claims it later sends its own message.
        if claim_at is None:
            return None
        ready = ExternalSyncRequest.objects.filter(ready_to_run(claim_at), pk=req.pk)
        if not (ready.exists() and claim(req, claim_at)):
            return None

    cred = (
        IntegrationCredential.objects.select_for_update(of=("self",))
        .select_related("user")
        .filter(user_id=req.user_id, kind=CredentialKind.EXTERNAL_SOURCE, provider=req.source)
        .first()
    )
    if cred is None or EXTERNAL_TASK_SOURCES.get(req.source) is None:
        # The connection was deleted (or its source de-registered) after the pull was
        # queued, or while it was fetching. Nothing to sync; retire the row.
        _mark_dead(req, "connection no longer exists")
        return None
    if not cred.user.is_active:
        # Deactivated after the pull was queued, parked by a rate limit, or started.
        # Their token must not be used, nor its result kept, once they are
        # off-boarded. Not a failed pull, so the connection's own status is left alone.
        _mark_dead(req, "owner is deactivated")
        return None
    return req, cred


def _open_pull(request_id: str, now: datetime) -> _PullInputs | None:
    """Read what the fetch needs, or retire the row and return ``None``."""
    locked = _lock_live_pull(request_id, claim_at=now)
    if locked is None:
        return None
    req, cred = locked
    try:
        secret = decrypt_secret(cred.secret_ciphertext)
    except Exception:
        # A corrupt/undecryptable ciphertext is not user-recoverable by a
        # retry; retire the row without leaking the plaintext into the log
        # (only user_id/source are interpolated below, never the value).
        logger.warning(
            "external_sync: stored connection data could not be decrypted for user=%s source=%s",
            req.user_id,
            req.source,
        )
        _record_failed_pull(cred, SYNC_REASON_DECRYPT_FAILED, now)
        _record_time_status(cred, TIME_STATUS_UNAVAILABLE)
        _mark_dead(req, "credential could not be decrypted")
        return None
    return _PullInputs(
        credential_id=cred.pk,
        source=req.source,
        base_url=cred.base_url,
        config=dict(cred.config or {}),
        secret=secret,
    )


def _supersede(
    req: ExternalSyncRequest,
    cred: IntegrationCredential,
    inputs: _PullInputs,
    outcome: ExternalFetchResult | ExternalSourceError | None,
    now: datetime,
) -> None:
    """Drop the outcome of a pull whose connection changed under it, and pull again.

    Nothing is written to the connection. The replacement is queued here because no one
    else reliably does: the sync the connect wizard asks for after saving is refused by
    the manual cooldown, which counts from the pull being dropped. Each replacement needs
    another edit by the owner during a fetch, so this cannot loop by itself. That holds for
    a poll whose owner has since turned the automatic check off too: the replacement answers
    the edit, it is not an automatic check.

    The one part of the outcome that still counts is a 429. The host asked for a pause, and
    new settings on the same host do not end it. A different host never asked for one.
    """
    _mark_dead(req, "superseded: the connection changed during the pull")
    logger.info(
        "external_sync: connection changed during the pull for user=%s source=%s — dropped",
        req.user_id,
        req.source,
    )
    # Not POLL, whatever the dropped pull was: this one answers the edit, so it reads time.
    enqueue_external_sync(req.user_id, req.source, ignore_cooldown=True)
    if isinstance(outcome, ExternalSourceRateLimited) and cred.base_url == inputs.base_url:
        # Set before the commit, so the dispatch queued above finds a pull that is not ready.
        req.next_attempt_at = now + _rate_limit_backoff(outcome.retry_after)
        _hold_waiting_pull(req, attempt_count=0)


def _record_fetch_error(
    req: ExternalSyncRequest,
    cred: IntegrationCredential,
    error: ExternalSourceError,
    now: datetime,
    *,
    keep_row: bool = False,
) -> None:
    """Write a failed fetch to the connection and retire or re-queue the row.

    The specific errors are tested first because they subclass the generic one.
    ``keep_row`` leaves the row of a refused filter live, for the read of time that follows.
    """
    # The owner's time was not read either, for the same reason. A refused filter is not a
    # reason: time does not use it, so only a read of time says how time went.
    if not isinstance(error, ExternalSourceConfigError):
        _record_time_status(cred, time_status_for(error))
    if isinstance(error, ExternalSourceAuthError):
        # 401/403: the token is dead. Flip the connection to auth_failed so My
        # Work shows "Reconnect", stop using the token, keep the last-good
        # cache (ADR-0097 §5). No retry loop on an auth failure.
        _set_connection_status(
            cred,
            STATUS_AUTH_FAILED,
            last_sync=_failed_outcome(SYNC_REASON_AUTH_FAILED, now),
        )
        _mark_dead(req, "auth_failed")
        logger.info(
            "external_sync: auth failed for user=%s source=%s — connection flagged",
            req.user_id,
            req.source,
        )
    elif isinstance(error, ExternalSourceConfigError):
        # The stored filter cannot be scoped safely (a project key that is not
        # a project key, or a JQL whose parentheses do not balance — both are
        # reachable on rows written before those values were validated). A
        # retry can never fix it, and the alternative to refusing is pulling
        # wider than the owner selected, so flag the connection with a state
        # whose remedy is the connect wizard and stop.
        _set_connection_status(
            cred,
            STATUS_INVALID_FILTER,
            last_sync=_failed_outcome(SYNC_REASON_INVALID_FILTER, now),
        )
        if not keep_row:
            _mark_dead(req, STATUS_INVALID_FILTER)
        logger.info(
            "external_sync: stored filter unusable for user=%s source=%s — connection flagged",
            req.user_id,
            req.source,
        )
    elif isinstance(error, ExternalSourceRateLimited):
        # 429: the source told us WHEN to come back, so re-queue against that
        # clock instead of dead-lettering (#2924). Before this the row was
        # marked DEAD "unreachable" and the owner saw a broken connection for
        # what is a routine, self-healing condition. Deliberately does NOT
        # touch the connection status: the credential is valid and the host is
        # reachable, so flagging it would send the user to re-issue a token
        # that was never the problem.
        _requeue_rate_limited(req, error.retry_after, now, cred=cred)
    else:
        # Transient (5xx / timeout): keep the last-good cache and retire this
        # attempt. The user (or the next poll) re-triggers; the cooldown keeps
        # the retry cadence sane. No data is lost.
        _record_failed_pull(cred, SYNC_REASON_UNREACHABLE, now)
        _mark_dead(req, f"unreachable: {type(error).__name__}")
        logger.info(
            "external_sync: source unreachable for user=%s source=%s (%s)",
            req.user_id,
            req.source,
            type(error).__name__,
        )


def _apply_pull(
    user_id: int,
    source: str,
    items: list[ExternalWorkItemDTO],
    now: datetime,
) -> int:
    """Upsert the fetched DTOs and soft-remove anything that vanished.

    Items are already sanitized (field caps + URL scheme) at the registry
    boundary. Capped at :data:`CACHE_ITEM_CAP` per (user, source). An
    ``external_id`` no longer returned by a *successful* pull is soft-removed
    (``is_stale=True``) — never hard-deleted here — so a transient partial
    response can never wipe the list (ADR-0097 §5).

    Returns:
        How many rows this pull actually stored (after the cap and after
        duplicate ``external_id``s collapse) — the "showing the first N" the
        owner is told about, so the number they see is the number that landed
        rather than the number the provider sent (#2925).
    """
    capped = items[:CACHE_ITEM_CAP]
    seen: set[str] = set()
    for raw in capped:
        # Re-sanitize at the persistence boundary (idempotent): the OSS Jira
        # source already returns sanitized DTOs, but making *this* the enforcement
        # point means a future/Enterprise source that forgets ``.sanitized()``
        # still cannot land an over-long field or a ``javascript:``/``data:`` URL
        # in the cache — URLField scheme validation does not run on ``.save()``
        # (ADR-0097 §Resolution #4, defense in depth).
        dto = raw.sanitized()
        seen.add(dto.external_id)
        ExternalWorkItem.objects.update_or_create(
            user_id=user_id,
            source=source,
            external_id=dto.external_id,
            defaults={
                "external_url": dto.external_url,
                "title": dto.title,
                "external_status": dto.external_status,
                "display_bucket": dto.display_bucket,
                "due_date": dto.due_date,
                "last_synced_at": now,
                "is_stale": False,
            },
        )
    # Soft-remove cached rows for this connection that this pull did not return.
    stale_qs = ExternalWorkItem.objects.filter(user_id=user_id, source=source)
    if seen:
        stale_qs = stale_qs.exclude(external_id__in=seen)
    stale_qs.filter(is_stale=False).update(is_stale=True, last_synced_at=now)
    return len(seen)


def _iso_z(value: datetime) -> str:
    """Serialize a timestamp the way DRF does, so one object has one spelling.

    ``config`` is a JSON column, so ``at`` is stored as a string and DRF's
    ``DateTimeField.to_representation`` passes a ``str`` straight through. Its
    sibling ``last_synced_at`` is a real ``DateTimeField`` and renders as
    ``…Z``, so a bare ``isoformat()`` would put ``…+00:00`` and ``…Z`` in the
    same response object. Both are valid RFC 3339 and no client breaks on it —
    it is just two spellings of one thing in one payload, which is the kind of
    inconsistency an integrator has to write a special case for.
    """
    return value.isoformat().replace("+00:00", "Z")


def _successful_outcome(result: ExternalFetchResult, stored: int, now: datetime) -> dict[str, Any]:
    """Describe a completed pull for ``config["last_sync"]`` (#2925).

    The truncation decision, in priority order, because each rung is a stronger
    claim than the next:

    1. The cache cap bit — more DTOs came back than we were willing to store.
       Tested against :data:`CACHE_ITEM_CAP` rather than ``stored < fetched``,
       because ``stored`` counts *distinct* ``external_id``s: a page containing a
       duplicate satisfies ``stored < fetched`` with no cap anywhere near, which
       would tell an owner their complete list is partial. De-duplication is not
       truncation.
    2. The provider reported a ``total`` larger than what we stored. Exact.
    3. No total, but the page came back **full**. A guess, and the weakest rung:
       a user with exactly ``page_size`` assigned items is indistinguishable from
       one with more. It is the conservative direction — over-reporting "there
       may be more" costs a line of UI, while under-reporting is the silent
       truncation this issue exists to end.

    ``total_available`` stays ``None`` when the source did not report one. The web
    must render that as "the first N" without a denominator rather than inventing
    a total — ``None`` here means *unknown*, never *zero*.
    """
    fetched = len(result.items)
    total = result.total_available
    if fetched > CACHE_ITEM_CAP:
        truncated = True
    elif total is not None:
        truncated = total > stored
    else:
        truncated = result.page_size is not None and fetched >= result.page_size
    return {
        "at": _iso_z(now),
        "ok": True,
        "reason": "",
        "fetched": fetched,
        "stored": stored,
        "total_available": total,
        "truncated": truncated,
    }


def _failed_outcome(reason: str, now: datetime) -> dict[str, Any]:
    """Describe a failed pull for ``config["last_sync"]`` (#2925).

    Counts are zero rather than absent so the shape is uniform for every reader —
    a failure did not store anything, and the last-good cache the owner is still
    being served is described by the *previous* successful outcome, not this one.
    ``reason`` is a :data:`SYNC_FAILURE_REASONS` token; see that constant for why
    it is never a formatted message.
    """
    return {
        "at": _iso_z(now),
        "ok": False,
        "reason": reason,
        "fetched": 0,
        "stored": 0,
        "total_available": None,
        "truncated": False,
    }


def _merge_config(
    cred: IntegrationCredential,
    updates: dict[str, Any],
    *,
    extra_save_fields: list[str] | None = None,
) -> None:
    """Merge this worker's keys into the ``config`` of a locked credential row.

    ``config`` is one JSON column holding several independently-owned keys: the
    owner writes ``{jql, project_keys, account_email, deployment, poll_enabled}``, and
    this worker writes ``{status, last_sync}``. A save from either side rewrites the
    **whole** column, so ``cred`` must be the row :func:`_lock_live_pull` returned in
    *this* transaction. A copy loaded before the fetch would revert anything the owner
    changed while the pull was in flight, such as turning the automatic check off.
    """
    cred.config = {**(cred.config or {}), **updates}
    cred.save(update_fields=["config", *(extra_save_fields or [])])


def _record_failed_pull(cred: IntegrationCredential, reason: str, now: datetime) -> None:
    """Stamp a failure onto ``config["last_sync"]`` without touching ``status``.

    Used by the failure paths that deliberately leave the connection lifecycle
    alone — an unreachable host or an unreadable ciphertext is not ``auth_failed``
    and must not send the owner to re-issue a working token. The outcome is still
    recorded, because "connected, last synced 5 minutes ago" reading identically
    whether the last pull worked or not is the defect (#2925).
    """
    _merge_config(cred, {"last_sync": _failed_outcome(reason, now)})


def _set_connection_status(
    cred: IntegrationCredential,
    status: str,
    *,
    last_sync: dict[str, Any] | None = None,
    extra_save_fields: list[str] | None = None,
) -> None:
    """Write ``config["status"]`` on the credential row (the connection lifecycle).

    ``config`` is the ADR-0097 §2 reuse of ``IntegrationCredential`` — the
    connection's ``{account_email, jql, project_keys, status, last_sync}`` live
    there. Only ``status``, an optional ``last_sync`` outcome, and any
    ``extra_save_fields`` the caller already set are persisted — see
    :func:`_merge_config` for why the other keys are merged rather than rewritten.
    """
    updates: dict[str, Any] = {"status": status}
    if last_sync is not None:
        updates["last_sync"] = last_sync
    _merge_config(cred, updates, extra_save_fields=extra_save_fields)


def _rate_limit_backoff(retry_after: float | None) -> timedelta:
    """How long to leave a source alone after a 429.

    ``Retry-After`` wins when the source sent a usable one; otherwise a default applies.
    Either way the value is clamped to :data:`_RATE_LIMIT_MAX_BACKOFF` so a hostile or
    clock-skewed header cannot park the pull indefinitely.
    """
    if retry_after is None:
        return _RATE_LIMIT_DEFAULT_BACKOFF
    return min(timedelta(seconds=retry_after), _RATE_LIMIT_MAX_BACKOFF)


def _requeue_rate_limited(
    req: ExternalSyncRequest,
    retry_after: float | None,
    now: datetime,
    *,
    cred: IntegrationCredential,
    items_recorded: bool = False,
) -> None:
    """Put a rate-limited pull back in the PENDING pool behind a retry clock.

    The clock comes from :func:`_rate_limit_backoff`.

    Another pull may have been queued while this one ran (opening My Work does that). A
    connection keeps one waiting row, so that one inherits the wait and the attempt count,
    and this one retires. Without the count, opening My Work during each pull would reset
    the budget every time.

    Once the attempt budget is spent the row retires DEAD, so a source that 429s
    forever cannot cycle forever. That is not a permanent give-up: the owner's next
    manual refresh writes a fresh row. A pull already waiting keeps its own budget but
    still sits out the wait.

    Only that terminal give-up is recorded as a failed outcome on the connection
    (#2925). A re-queue is not an outcome — the pull is still in flight, and
    writing "last pull: rate limited" for a request that succeeds forty seconds
    later would show the owner a failure that did not happen. ``items_recorded`` says the items
    already have their outcome on the connection (stored, or refused for their filter) and
    only reading time was rate limited, so that outcome stays.
    """
    backoff = _rate_limit_backoff(retry_after)
    req.next_attempt_at = now + backoff
    req.attempt_count += 1

    if req.attempt_count >= _MAX_RATE_LIMIT_ATTEMPTS:
        if not items_recorded:
            _record_failed_pull(cred, SYNC_REASON_RATE_LIMITED, now)
        _hold_waiting_pull(req, attempt_count=0)
        _mark_dead(req, f"rate_limited: retry budget spent after {req.attempt_count} attempt(s)")
        logger.info(
            "external_sync: rate-limit budget spent for user=%s source=%s",
            req.user_id,
            req.source,
        )
        return

    req.last_error = f"rate_limited: retrying in {int(backoff.total_seconds())}s"[:512]
    if not _return_to_queue(req):
        _hold_waiting_pull(req, attempt_count=req.attempt_count)
        _mark_dead(req, "rate_limited: the pull already queued takes over the wait")
    logger.info(
        "external_sync: rate limited for user=%s source=%s — re-queued in %ss (attempt %d)",
        req.user_id,
        req.source,
        int(backoff.total_seconds()),
        req.attempt_count,
    )


def _waiting_pull(req: ExternalSyncRequest) -> models.QuerySet[ExternalSyncRequest]:
    """The PENDING row of the same connection, if there is one."""
    return ExternalSyncRequest.objects.filter(
        user_id=req.user_id, source=req.source, status=ExternalSyncRequestStatus.PENDING
    )


def _hold_waiting_pull(req: ExternalSyncRequest, *, attempt_count: int) -> None:
    """Make the connection's waiting pull, if any, sit out the wait ``req`` was given.

    Never shortens a wait or lowers a count the waiting row already has.
    """
    waiting = _waiting_pull(req).select_for_update().first()
    if waiting is None or req.next_attempt_at is None:
        return
    waiting.next_attempt_at = max(
        waiting.next_attempt_at or req.next_attempt_at, req.next_attempt_at
    )
    waiting.attempt_count = max(waiting.attempt_count, attempt_count)
    waiting.save(update_fields=["next_attempt_at", "attempt_count"])


def _return_to_queue(req: ExternalSyncRequest) -> bool:
    """Move a locked DISPATCHED row back to PENDING, unless the connection has a waiting one.

    A row being inserted by a request that has not committed yet is invisible to the check,
    so the constraint decides that case.

    Returns:
        ``False`` if another row is waiting. ``req`` is then still DISPATCHED in the
        database and the caller must retire it.
    """
    if _waiting_pull(req).exists():
        return False
    req.status = ExternalSyncRequestStatus.PENDING
    req.celery_task_id = ""
    req.dispatched_at = None
    try:
        with transaction.atomic():
            req.save(
                update_fields=[
                    "status",
                    "next_attempt_at",
                    "attempt_count",
                    "celery_task_id",
                    "dispatched_at",
                    "last_error",
                ]
            )
    except IntegrityError as exc:
        if not violates(exc, "external_sync_one_pending_per_user_source"):
            raise
        return False
    return True


def _retire(req: ExternalSyncRequest, status: ExternalSyncRequestStatus, error: str = "") -> None:
    """End a running pull, and start the one that waited for it once that is committed."""
    req.status = status
    req.last_error = error[:512]
    req.save(update_fields=["status", "last_error"])
    dispatch_on_commit(req.user_id, req.source)


def _mark_dead(req: ExternalSyncRequest, error: str) -> None:
    """Retire an outbox row as ``DEAD`` with a scrubbed error note."""
    _retire(req, ExternalSyncRequestStatus.DEAD, error)


# ---------------------------------------------------------------------------
# drain_external_sync — outbox recovery
# ---------------------------------------------------------------------------


@idempotent_task(
    lock_key_template="drain_external_sync",
    lock_ttl=60,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="integrations.drain_external_sync",
)
def drain_external_sync(self: object) -> None:
    """Dispatch stranded PENDING rows and recover orphaned DISPATCHED ones.

    Runs every 300 s. The singleton lock + ``on_contention="skip"`` guarantee at
    most one drain at a time; the next Beat tick covers any dropped trigger.
    """
    _do_drain()


def _do_drain() -> None:
    """Business logic for ``drain_external_sync`` — extracted for testability."""
    now = timezone.now()

    lost = ExternalSyncRequest.objects.filter(
        status=ExternalSyncRequestStatus.DISPATCHED,
        dispatched_at__lt=now - _DRAIN_ORPHAN_CUTOFF,
    )
    recovered = sum(_recover_lost_pull(lost, pk) for pk in lost.values_list("pk", flat=True))
    if recovered:
        logger.warning("drain_external_sync: recovered %d orphaned dispatched row(s)", recovered)

    # Only dispatch PENDING rows past the floor — younger ones were just handed to
    # on_commit dispatch, which holds their lock while it sends.
    running = ExternalSyncRequest.objects.filter(
        user_id=models.OuterRef("user_id"),
        source=models.OuterRef("source"),
        status=ExternalSyncRequestStatus.DISPATCHED,
    )
    stranded = list(
        ExternalSyncRequest.objects.filter(
            ready_to_run(now), requested_at__lt=now - _DRAIN_PENDING_FLOOR
        )
        .exclude(models.Exists(running))
        .values_list("user_id", "source")
    )
    dispatched = sum(dispatch_external_sync(user_id, source) for user_id, source in stranded)

    if dispatched or recovered:
        logger.info("drain_external_sync: dispatched=%d recovered=%d", dispatched, recovered)


def _recover_lost_pull(lost: models.QuerySet[ExternalSyncRequest], pk: UUID) -> bool:
    """Queue a pull whose worker died again, or retire it if another one is waiting.

    One transaction per row, so one connection cannot hold up the recovery of the others.
    A row that is locked, or no longer matches ``lost``, is being handled by its worker.
    """
    with transaction.atomic():
        req = lost.select_for_update(skip_locked=True).filter(pk=pk).first()
        if req is None:
            return False
        if not _return_to_queue(req):
            _mark_dead(req, "worker lost: the pull already queued replaces it")
        return True


# ---------------------------------------------------------------------------
# poll_external_sources — low-frequency poll, on for a new connection
# ---------------------------------------------------------------------------


@idempotent_task(
    lock_key_template="poll_external_sources",
    lock_ttl=60,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="integrations.poll_external_sources",
)
def poll_external_sources(self: object) -> None:
    """Enqueue a pull for every connection that has polling on.

    A connection polls only when its ``config`` carries ``poll_enabled: true`` and it
    is in neither ``auth_failed`` nor ``invalid_filter``. Connecting a source turns it
    on (#2707); the owner turns it off from the Connected Accounts page
    (``PATCH /me/connections/{source}/``). A connection made before that default, whose
    owner never turned it on, stays off. An install with no connected source fans out
    zero pulls.

    The connection of a deactivated owner is skipped while the account is inactive.
    """
    _do_poll()


def _do_poll() -> None:
    """Business logic for ``poll_external_sources`` — extracted for testability."""
    source_keys = set(EXTERNAL_TASK_SOURCES.keys())
    if not source_keys:
        return
    # Push the gates into the DB so a tick returns only the rows it will pull
    # rather than every registered-source credential: poll_enabled must be true,
    # the owner active, and the connection in neither auth_failed nor invalid_filter — the
    # two states a retry cannot clear without the user reconnecting, so polling them
    # just burns a pull per tick.
    # The Python re-check below is belt-and-suspenders for the rare config shapes
    # a JSON lookup can't express (e.g. poll_enabled stored as a string).
    # ``.iterator()` keeps memory flat as the polled set grows.
    blocked_statuses = (STATUS_AUTH_FAILED, STATUS_INVALID_FILTER)
    candidates = (
        IntegrationCredential.objects.filter(
            user__is_active=True,
            kind=CredentialKind.EXTERNAL_SOURCE,
            provider__in=source_keys,
            config__poll_enabled=True,
        )
        .exclude(config__status__in=blocked_statuses)
        .iterator()
    )
    queued = 0
    for cred in candidates:
        config = cred.config or {}
        if not config.get("poll_enabled"):
            continue
        if config.get("status") in blocked_statuses:
            continue
        try:
            enqueue_external_sync(
                cred.user_id, cred.provider, reason=ExternalSyncRequestReason.POLL
            )
        except ValueError:
            # provider not a live external source (e.g. a plain git PAT) — skip.
            continue
        queued += 1
    if queued:
        logger.info("poll_external_sources: enqueued %d poll(s)", queued)


# ---------------------------------------------------------------------------
# purge_external_sync — nightly cleanup
# ---------------------------------------------------------------------------


@idempotent_task(
    lock_key_template="purge_external_sync",
    lock_ttl=120,
    on_contention="skip",
    soft_time_limit=55,
    time_limit=90,
    acks_late=True,
    reject_on_worker_lost=True,
    name="integrations.purge_external_sync",
)
def purge_external_sync(self: object) -> None:
    """Hard-delete terminal outbox rows and long-stale cache rows (nightly)."""
    _do_purge()


def _do_purge() -> None:
    """Business logic for ``purge_external_sync`` — extracted for testability."""
    now = timezone.now()

    outbox_deleted, _ = ExternalSyncRequest.objects.filter(
        status__in=[ExternalSyncRequestStatus.DONE, ExternalSyncRequestStatus.DEAD],
        requested_at__lt=now - _OUTBOX_RETENTION,
    ).delete()

    # Stale items are kept briefly (so a just-completed item can show in My Work),
    # then reaped. Guard on last_synced_at so a row still within the grace window
    # survives.
    items_deleted, _ = ExternalWorkItem.objects.filter(
        is_stale=True,
        last_synced_at__lt=now - _STALE_ITEM_RETENTION,
    ).delete()

    if outbox_deleted or items_deleted:
        logger.info(
            "purge_external_sync: outbox=%d stale_items=%d",
            outbox_deleted,
            items_deleted,
        )
