"""Broadcast helper — sends events to a project's WebSocket group.

All mutations and CPM completions call broadcast_board_event() wrapped in
transaction.on_commit() so that clients never receive an event for a write
that was subsequently rolled back.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from datetime import UTC
from typing import Any

from asgiref.sync import async_to_sync
from django.conf import settings

logger = logging.getLogger(__name__)

# Wire-protocol version for the ``board.event`` envelope (#1325). A bare integer
# down-payment reserved *before* 0.3 ships and freezes 60+ ``event_type`` strings:
# once a client builds against the envelope, adding a versioning handshake later
# would be a breaking change, whereas a field that is already present can grow a
# meaning without one. Clients that don't read it are unaffected; future clients
# can branch on it. Bump only on a backward-incompatible envelope change.
WS_PROTOCOL_VERSION = 1

# Channel-layer marker naming the number space of a message's ``seq`` (ADR-1285,
# #4386). See ``_board_message``; read by ``ProjectConsumer.board_event``.
SEQ_SCOPE_PROJECT = "project"

# Event types that are deliberately NOT persisted to the BoardEvent replay buffer
# (ADR-0236, #321). Everything else is persisted so a reconnecting client can
# replay it via ``?since=``. A *denylist* (not an allowlist) is the fail-safe
# default: every mutation event maps to an idempotent client cache-invalidation,
# so replaying one is always safe, and a newly-added mutation event should be
# replayable without anyone remembering to register it. Two reasons to exclude:
#
#   1. **Ephemeral** high-frequency live progress / presence pings — a stale
#      progress bar or a presence ping for a since-departed peer carries no value
#      on replay.
#   2. **Post-delete** — ``project_hard_deleted`` fires from an on_commit callback
#      *after* the project row (and its cascade-deleted buffer rows) are gone, so
#      persisting a BoardEvent for it would dangle the project FK. The DEFERRABLE
#      FK check surfaces at COMMIT, past ``_persist_board_event``'s try/except, so
#      it cannot be swallowed — it must not be attempted. A hard-deleted project
#      has no replay value anyway (a reconnecting member is evicted or 404s).
#   3. **Program-scoped** — the ``program_*`` lifecycle events (split / deleted /
#      closed / reopened / sponsorship_transferred) fan out on a *program*'s WS
#      group but pass the **Program** pk as ``project_id``. A Program pk is never a
#      ``projects.Project`` pk, so persisting a BoardEvent for one always violates
#      the Project FK at COMMIT — an unhandled IntegrityError → 500 for an
#      otherwise-valid request (#2126). Like ``project_hard_deleted``, the FK check
#      surfaces past ``_persist_board_event``'s try/except, so the persist must not
#      be attempted; these events are live-only signals with no project replay row.
DONT_PERSIST_EVENT_TYPES = frozenset(
    {
        "presence_join",
        "presence_leave",
        "task_run_started",
        "task_run_progress",
        "task_run_completed",
        "task_run_failed",
        "task_run_cancelled",
        "project_hard_deleted",
        "program_split",
        "program_deleted",
        "program_closed",
        "program_reopened",
        "program_sponsorship_transferred",
    }
)


def group_name_for_project(project_id: str) -> str:
    """Return the channel layer group name for a project.

    The single source of truth: ``ProjectConsumer`` joins this group and every
    broadcast fans out to it, so the two sides cannot drift apart silently.
    """
    return f"project_{project_id}"


def _record_broadcast_metric() -> None:
    """Best-effort increment of the WS broadcast counter (#1900).

    Imported lazily (matching this module's lazy-import convention) and wrapped so a
    telemetry error can never touch the latency-sensitive broadcast path — the
    broadcast is best-effort, and so is its metric.
    """
    try:
        from trueppm_api.apps.observability.otel import metrics

        metrics.record_ws_broadcast()
    except Exception:
        logger.debug("broadcast metric increment skipped", exc_info=True)


# Upper bound on one date-delta row's JSON, used to skip measuring a delta that
# cannot reach the cap. A row is a UUID, ISO dates, integers and flags: about 325
# bytes keyed, about 77 as a positional float row.
_MAX_DELTA_ROW_BYTES = 512


def _delta_bytes(payload: dict[str, Any]) -> int:
    """Size of ``payload`` as the JSON a socket receives.

    The channel layer stores the same content as msgpack, which is slightly smaller,
    so a cap on this figure also bounds the stored copy.
    """
    return len(json.dumps(payload, separators=(",", ":")).encode())


def _cap_dates_updated(payload: dict[str, Any]) -> dict[str, Any]:
    """Shrink a ``task_dates_updated`` delta too large for the channel layer (#4468).

    The layer stores one copy of a group message for every API process with a socket
    on the project, in a ``noeviction`` Valkey that is also the Celery broker, so an
    oversized delta competes with recalculation requests for the same memory. Row caps
    (``CPM_DELTA_BROADCAST_CAP``) choose the cheaper wire for a client; this one
    protects the broker.

    Both results are existing forms every client already re-fetches on: a split delta
    drops its float-only rows first (``float_truncated``, the moved bars still
    splice), and only a delta still too large becomes ``truncated``.
    """
    cap: int = settings.TRUEPPM_WS_MAX_DELTA_BYTES
    rows = sum(len(payload[k]) for k in ("tasks", "float_tasks") if payload.get(k))
    # Serializing is the expensive part, so it happens only when the cap is reachable.
    if rows * _MAX_DELTA_ROW_BYTES <= cap or _delta_bytes(payload) <= cap:
        return payload
    if payload.get("float_tasks") and payload.get("tasks"):
        bars = {k: v for k, v in payload.items() if k != "float_tasks"}
        bars["float_truncated"] = True
        if _delta_bytes(bars) <= cap:
            return bars
    return {"count": payload.get("count", rows), "truncated": True}


def _replay_payload_for_dates_updated(payload: dict[str, Any]) -> dict[str, Any]:
    """Collapse a ``task_dates_updated`` delta to the ``truncated`` signal for replay.

    The live broadcast keeps the full per-task delta; only the replay buffer is
    shrunk. A full delta is up to ``CPM_DELTA_BROADCAST_CAP`` rows (~160 KB) per
    recalc, per project, held for the retention window. A client replaying after a
    reconnect treats ``truncated`` as "invalidate and refetch" (the same shape the
    live path already emits above the cap), which is also the correct recovery: a
    replayed splice could apply on top of newer state it does not know about.
    """
    if payload.get("truncated") is True:
        return {"truncated": True, "count": payload.get("count", 0)}
    # A split delta carries date-movers in ``tasks`` (keyed objects) and float-only movers in
    # ``float_tasks`` (positional arrays, id first); count distinct ids across both so a
    # float-only delta is not recorded as ``count: 0``.
    ids: set[Any] = set()
    rows = payload.get("tasks")
    if isinstance(rows, list):
        ids.update(r.get("id") if isinstance(r, dict) else id(r) for r in rows)
    float_rows = payload.get("float_tasks")
    if isinstance(float_rows, list):
        ids.update(r[0] if isinstance(r, (list, tuple)) and r else id(r) for r in float_rows)
    return {"truncated": True, "count": len(ids)}


def _persist_board_event(project_id: str, event_type: str, payload: dict[str, Any]) -> int | None:
    """Persist a replayable event to the BoardEvent buffer; return its sequence.

    The sequence is drawn from the project's own counter in the same transaction
    as the INSERT (ADR-1285, #4386), so per project it is dense (1, 2, 3, …) and
    commit-ordered. Returns ``None`` for non-persisted events
    (``DONT_PERSIST_EVENT_TYPES``), for a project id that names no project, and on
    any DB failure: best-effort exactly like the broadcast itself, so a failed
    insert logs and is swallowed — the live event still goes out (without a
    ``seq``) and a rolled-back allocation leaves no hole in the sequence.

    Callers run this inside a ``transaction.on_commit`` callback (ATOMIC_REQUESTS
    has already committed), so the ``atomic()`` below is normally the outermost
    transaction and the counter row is locked only for this one INSERT. A caller
    that broadcasts *inside* an open transaction breaks the on-commit contract
    ``broadcast-check`` enforces, and here that costs more than a phantom frame:
    the outer rollback would return the value to the counter, the next event
    would reuse it, and a client that saw the phantom would drop the real one as a
    duplicate.
    """
    if event_type in DONT_PERSIST_EVENT_TYPES:
        return None

    if event_type == "task_dates_updated":
        payload = _replay_payload_for_dates_updated(payload)

    from django.db import DatabaseError, transaction

    from trueppm_api.apps.sync.models import BoardEvent
    from trueppm_api.apps.sync.sequence import allocate_board_event_seq

    try:
        with transaction.atomic():
            seq = allocate_board_event_seq(project_id)
            if seq is None:
                return None
            BoardEvent.objects.create(
                project_id=project_id, seq=seq, event_type=event_type, payload=payload
            )
    except DatabaseError:
        logger.exception(
            "broadcast: failed to persist BoardEvent %s for project %s", event_type, project_id
        )
        return None
    return seq


def _board_message(
    event_type: str, payload: dict[str, Any], seq: int | None = None
) -> dict[str, Any]:
    """Build the ``board.event`` channel-layer envelope consumers expect.

    Shared by the sync and async broadcast helpers so the wire shape stays in
    one place — ``ProjectConsumer.board_event`` reads ``event_type``/``payload``
    off the top level. The ``protocol_version`` field is the single source of the wire
    version for every board event (#1325).

    ``seq`` is the BoardEvent sequence for a persisted (replayable) event, or
    ``None`` for an ephemeral event that was not buffered (ADR-0236). It is
    additive: a client that ignores it behaves exactly as before, so
    ``protocol_version`` stays ``1``.

    ``seq_scope`` is a channel-layer-internal marker, never forwarded to a client
    (ADR-1285, #4386). It says the ``seq`` on this message is the per-project
    sequence. During a rolling update a pod still running the older code
    group-sends the *global* row id as ``seq`` with no marker; the consumer
    forwards such a ``seq`` as ``None`` so a client never adopts a value from the
    other number space as its cursor.
    """
    return {
        "type": "board.event",
        "protocol_version": WS_PROTOCOL_VERSION,
        "event_type": event_type,
        "payload": payload,
        "seq": seq,
        "seq_scope": SEQ_SCOPE_PROJECT,
    }


def broadcast_task_updated(
    project_id: str,
    *,
    task_id: str,
    changed_fields: list[str],
    version: int | None,
    actor_id: str | None,
    extra: Mapping[str, Any] | None = None,
) -> None:
    """Broadcast a field-level ``task_updated`` delta (ADR-0152, #327).

    Assembles the standard mutation-delta payload so every task-mutation call site
    emits the same shape: collaborators learn *which* fields changed, at what
    ``server_version``, and *who* changed them — without the field *values* ever
    crossing the wire. Values are deliberately omitted because task fields are
    role-gated (ADR-0104 nulls ``story_points`` below the velocity audience, cost
    fields are gated, etc.); a client that needs the new values re-reads the task
    through the serializer, which re-applies per-user gating. ``actor_id`` lets the
    originating client suppress its own echo and avoid clobbering an in-flight
    optimistic update.

    Like :func:`broadcast_board_event`, this is best-effort and must be wrapped in
    ``transaction.on_commit`` by the caller. The ``id`` key is retained for
    backward compatibility with consumers that only read it.

    ``extra`` carries site-specific context keys (``source``, ``sprint_id`` ...) that a
    caller already published. It is merged *under* the standard keys, so it can add to
    the frame but never override ``id`` / ``changed_fields`` / ``version`` /
    ``actor_id`` / ``ts`` — the keys the client's dedupe and echo gates read.
    """
    fields = sorted(changed_fields)
    ts = _utcnow_iso()
    if extra:
        # ``**extra`` first, so a colliding key is overwritten by the standard one.
        # The spread makes this one call opaque to the payload-shape conformance scan
        # (``tests/apps/sync/test_broadcast_payload_shape.py``); the literal call below
        # keeps the standard shape visible to it.
        broadcast_board_event(
            project_id,
            "task_updated",
            {
                **extra,
                "id": task_id,
                "changed_fields": fields,
                "version": version,
                "actor_id": actor_id,
                "ts": ts,
            },
        )
        return
    broadcast_board_event(
        project_id,
        "task_updated",
        {
            "id": task_id,
            "changed_fields": fields,
            "version": version,
            "actor_id": actor_id,
            "ts": ts,
        },
    )


def defer_task_updated(
    task: Any,
    *,
    changed_fields: list[str],
    actor: Any = None,
    task_row_bumped: bool = True,
    extra: Mapping[str, Any] | None = None,
) -> None:
    """Queue a post-commit :func:`broadcast_task_updated` for ``task`` (ADR-0152, #4600).

    The single entry point for write paths that touch a task outside the main
    ``TaskViewSet`` update: it snapshots ``project_id`` / ``server_version`` /
    ``actor_id`` at call time (the row may be re-saved before commit) and defers the
    emit with ``transaction.on_commit`` so a rolled-back write never broadcasts.
    ``task`` must have been saved already so ``server_version`` is the post-bump value.
    Pass ``task_row_bumped=False`` when the write touched a child row (acceptance
    criterion, ...) and left ``Task.server_version`` unchanged: the frame then carries
    ``version=None``, because the client's version-dedupe gate would otherwise drop it as
    a replay of the version it already holds.
    ``actor`` is the user (or ``None`` for system writes); its id lets the originating
    client suppress its own echo. Pass a user **only** when that client already
    patched or invalidated its ``['tasks', project]`` cache for this write: the web
    skips a self-echo entirely, so naming the actor on a write whose hook refreshes a
    different cache leaves the actor's own task list stale. Non-interactive writes
    (CI ingest, token paths) pass ``None`` for the same reason.
    ``extra`` is forwarded to :func:`broadcast_task_updated` (snapshotted here).
    """
    from django.db import transaction

    project_id = str(task.project_id)
    task_id = str(task.pk)
    version = task.server_version if task_row_bumped else None
    actor_id = str(actor.pk) if actor is not None and getattr(actor, "pk", None) else None
    fields = list(changed_fields)
    extra_keys = dict(extra) if extra else None
    transaction.on_commit(
        lambda: broadcast_task_updated(
            project_id,
            task_id=task_id,
            changed_fields=fields,
            version=version,
            actor_id=actor_id,
            extra=extra_keys,
        )
    )


def _utcnow_iso() -> str:
    """Current UTC time as an ISO-8601 string (factored out for test stubbing)."""
    from datetime import datetime

    return datetime.now(UTC).isoformat()


def broadcast_board_event(
    project_id: str,
    event_type: str,
    payload: dict[str, Any],
) -> None:
    """Send a JSON event to all WebSocket clients connected to a project group.

    Synchronous helper for Django views and Celery tasks. Uses asgiref's
    async_to_sync adapter (the official Channels approach) rather than
    asyncio.run() so the existing thread's event-loop context is reused
    instead of a fresh one being booted per call.

    Durability: this broadcast is **best-effort by design** and safe to lose.
    Every event it carries is durably persisted in the DB before the broadcast
    is scheduled (callers wrap this in ``transaction.on_commit``), and clients
    reconcile by pulling the sync delta on (re)connect. If the channel layer is
    down at commit time the event is dropped and the client recovers it on its
    next delta fetch — nothing durable is lost. This is why ``on_commit``
    callbacks that *only* broadcast need no outbox row, whereas callbacks that
    dispatch Celery work must commit one first. See
    ``docs/durability/on-commit-audit.md`` (#659).

    Args:
        project_id:  UUID string of the project whose group to broadcast to.
        event_type:  Short identifier for the event, e.g. "task_created" or
                     "cpm_complete".
        payload:     JSON-serializable dict with event-specific data.
    """
    from channels.layers import get_channel_layer

    channel_layer = get_channel_layer()
    if channel_layer is None:
        logger.warning("broadcast_board_event: no channel layer configured, skipping broadcast")
        return

    # Persist the replay-buffer row first so its sequence can ride the live
    # payload (ADR-0236). The row is committed before group_send, so a replay that
    # races this send already sees it. Best-effort: a persist failure yields
    # seq=None and the event still broadcasts.
    seq = _persist_board_event(project_id, event_type, payload)
    if event_type == "task_dates_updated":
        payload = _cap_dates_updated(payload)

    group = group_name_for_project(project_id)
    try:
        async_to_sync(channel_layer.group_send)(group, _board_message(event_type, payload, seq))
    # SoftTimeLimitExceeded is deliberately not re-raised here (#4421). Callers run
    # this from on_commit, after their write is durable: raising would drop the
    # later callbacks (sprint.closed webhooks, say) and make the task record
    # committed work as failed. The hard time limit still bounds the task.
    except Exception:
        logger.exception("broadcast_board_event: failed to send %s to group %s", event_type, group)
    else:
        # Count the successful fan-out (#1900). A strict no-op unless telemetry is
        # on, self-guarding, and in the ``else`` branch so a failed send is not
        # counted — this only observes the broadcast, never alters its semantics.
        _record_broadcast_metric()


async def abroadcast_board_event(
    project_id: str,
    event_type: str,
    payload: dict[str, Any],
) -> None:
    """Async-native broadcast for callers already on an event loop.

    The synchronous ``broadcast_board_event`` wraps ``group_send`` in
    ``async_to_sync``, which raises ``RuntimeError`` when called from a thread
    that already runs an event loop — exactly the case inside a Channels
    consumer. Async callers (e.g. ``ProjectConsumer`` presence join/leave) must
    ``await`` this instead so ``group_send`` is awaited directly.

    Same best-effort durability contract as the sync helper: a channel-layer
    failure is logged and swallowed, never raised — clients reconcile on
    reconnect (#958).

    Args:
        project_id:  UUID string of the project whose group to broadcast to.
        event_type:  Short identifier for the event, e.g. "presence_join".
        payload:     JSON-serializable dict with event-specific data.
    """
    from channels.layers import get_channel_layer

    channel_layer = get_channel_layer()
    if channel_layer is None:
        logger.warning("abroadcast_board_event: no channel layer configured, skipping broadcast")
        return

    # Persist the replay-buffer row (ADR-0236). The only async callers today are
    # presence join/leave, which are ephemeral and short-circuit to seq=None
    # without touching the DB; the database_sync_to_async hop only runs if a future
    # async caller broadcasts a replayable event, keeping this path symmetric with
    # the sync helper rather than silently dropping such an event from the buffer.
    if event_type in DONT_PERSIST_EVENT_TYPES:
        seq = None
    else:
        from channels.db import database_sync_to_async

        seq = await database_sync_to_async(_persist_board_event)(project_id, event_type, payload)
    if event_type == "task_dates_updated":
        payload = _cap_dates_updated(payload)

    group = group_name_for_project(project_id)
    try:
        await channel_layer.group_send(group, _board_message(event_type, payload, seq))
    except Exception:
        logger.exception("abroadcast_board_event: failed to send %s to group %s", event_type, group)
    else:
        # Count the successful fan-out (#1900) — same contract as the sync helper.
        _record_broadcast_metric()


def evict_project_group(project_id: str) -> None:
    """Close every live socket on a project's board WS group (#4577).

    Role is checked only at ``websocket_connect``, so trashing a project — which
    leaves memberships live and confers no role from then on — would otherwise leave
    already-open sockets in the group, receiving every later ``board_event`` until
    they disconnect. Every consumer closes with 4003 on ``all=True``, regardless of
    user. Callers send it after the ``project_deleted`` event, on commit: a channel
    group delivers in send order, so clients see the deletion before the close.

    Best-effort like ``evict_project_connection``.
    """
    from channels.layers import get_channel_layer

    channel_layer = get_channel_layer()
    if channel_layer is None:
        logger.warning("evict_project_group: no channel layer configured, skipping")
        return

    group = group_name_for_project(project_id)
    try:
        async_to_sync(channel_layer.group_send)(group, {"type": "connection.evict", "all": True})
    except Exception:
        logger.exception("evict_project_group: failed to evict group %s", group)


def evict_project_connection(project_id: str, user_id: str) -> None:
    """Push a ``connection.evict`` to a project's board WS group (#813).

    Project membership is checked only at ``websocket_connect``; once accepted, a
    socket keeps receiving every ``board_event`` until it disconnects. When a
    ``ProjectMembership`` is soft-deleted or demoted below ``Role.MEMBER``, this
    evicts the user's *live* sockets so they stop receiving real-time project data
    immediately (the reconnect path is already gated — this closes the active-
    connection gap, the analog of #419). Each consumer whose authenticated user
    matches ``user_id`` closes with code 4003; sockets for other users ignore it.

    Best-effort like ``broadcast_board_event`` — callers defer it with
    ``transaction.on_commit``.
    """
    from channels.layers import get_channel_layer

    channel_layer = get_channel_layer()
    if channel_layer is None:
        logger.warning("evict_project_connection: no channel layer configured, skipping")
        return

    message = {"type": "connection.evict", "user_id": str(user_id)}
    group = group_name_for_project(project_id)
    try:
        async_to_sync(channel_layer.group_send)(group, message)
    except Exception:
        logger.exception("evict_project_connection: failed to evict %s from %s", user_id, group)
