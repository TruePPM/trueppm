"""Webhook dispatch helper — called from transaction.on_commit callbacks."""

from __future__ import annotations

import contextlib
import contextvars
import logging
from collections.abc import Iterator
from functools import partial
from itertools import groupby
from typing import Any, NamedTuple
from uuid import UUID

import redis as redis_lib
from celery.exceptions import SoftTimeLimitExceeded
from django.db import transaction
from kombu.exceptions import (
    OperationalError as KombuOperationalError,
)

from trueppm_api.core.db import transaction_is_aborted

logger = logging.getLogger(__name__)

# Transient broker/connection errors that must not bubble out of dispatch —
# the delivery row stays PENDING and drain_webhook_queue retries it.  Narrow
# on purpose so serialization or programming bugs are not silently swallowed.
_BROKER_ERRORS = (KombuOperationalError, ConnectionError, redis_lib.ConnectionError)


def build_delivery_body(
    webhook: Any,
    event_type: str,
    payload: dict[str, Any],
    sequence: int,
    project_id: str | None = None,
) -> dict[str, Any]:
    """Render ``payload`` for ``webhook``'s format and add the ``_meta`` envelope.

    The single place a delivery body is constructed. It exists because the
    "Send test" action used to build its ping inline as
    ``{"event": "ping", "webhook_id": ...}`` — skipping the renderer entirely and
    omitting ``_meta`` — while the real dispatch path did both (#2884). A
    ``slack``-format subscription (the modal's default) therefore rejected the test
    body with 400 ``invalid_payload``, so the admin's only diagnostic tool reported
    success on a guaranteed failure, and the ping still consumed a sequence number
    with no ``_meta.sequence`` to match, breaking the documented "always identical"
    invariant and firing phantom gap alarms on every Test click.

    Args:
        webhook: The subscription being delivered to (supplies ``format``).
        event_type: The event type, including the reserved ``ping``.
        payload: The domain payload to render.
        sequence: The already-allocated per-subscription sequence number. Passed in
            rather than allocated here because ``render()`` runs before the delivery
            row exists, and the stored row must equal the wire body (ADR-0083).
        project_id: Project the event belongs to, when known. Falls back to the
            webhook's own project so a program-scoped ping still carries a scope.

    Returns:
        The exact dict to persist as ``WebhookDelivery.payload`` and POST verbatim.
    """
    from trueppm_api.apps.integrations.registry import (
        OUTGOING_CHANNEL_PROVIDERS,
        OutgoingChannelEvent,
    )

    scope_id = project_id or (str(webhook.project_id) if webhook.project_id else "")
    event = OutgoingChannelEvent(event_type=event_type, project_id=scope_id, payload=payload)
    # An un-registered format (e.g. an Enterprise provider after a downgrade)
    # degrades to the raw payload rather than 500ing — matches
    # ProviderRegistry.get() returning None by design.
    provider_cls = OUTGOING_CHANNEL_PROVIDERS.get(webhook.format)
    rendered = provider_cls().render(event) if provider_cls is not None else payload
    # ``_meta`` is a reserved top-level namespace (ADR-0089): the generic body is a
    # flat domain dict, so a bare ``sequence`` key could collide with a future event
    # field, and Slack ignores an unknown ``_meta`` key — one uniform rule covers
    # every format. A fresh dict so the shared rendered/payload object is never
    # mutated across the fan-out.
    return {**rendered, "_meta": {"sequence": sequence}}


def _drop_webhooks_without_live_member_owner(webhooks: list[Any], project_id: str) -> list[Any]:
    """Keep a webhook only when its registrant is a live Admin+ member of the firing project.

    Originally written for program-scoped webhooks (#4310): a program-scoped
    webhook fires for events on every member project, but the program grant is
    not a read grant on the project, so its registrant must hold live
    ``ProjectMembership`` on the project the event came from. #4325 extends the
    identical check to project-scoped webhooks — the ADR-0161 amendment's "project-
    scoped webhooks are unchanged" reasoning was never actually true for a
    project-scoped webhook's own registrant losing membership on that very
    project, only for the cross-project *program* grant the amendment was about.
    A project-scoped webhook's only possible firing project is the one it is
    scoped to, so the same ``project_id`` the caller passes in is also the right
    membership check for it — no separate query shape needed.

    #4330 adds a role floor on top of that same ``ProjectMembership`` row:
    membership alone (any role) used to be enough to keep receiving events, but
    the delivery-log read endpoint (``ProjectWebhookViewSet.get_permissions``)
    has always been Admin-only — payloads are documented information disclosure
    beyond plain project membership (#903). A registrant demoted to Viewer or
    Member (not removed) kept receiving the same payloads via dispatch that they
    could no longer read back through the delivery log, which is the gap #4330
    closes: dispatch now requires ``role >= Role.ADMIN`` on that live
    membership, matching ``IsProjectAdmin`` (the project-scoped read gate)
    exactly so the two cannot drift again.

    This project-role check runs identically for program-scoped webhooks,
    because the membership source here is always the firing project, never the
    program — a program grant was never a project-read grant (#4310), so a
    program-scoped registrant has always needed live membership on the
    specific member project an event comes from, in addition to (not instead
    of) the program-level check in
    ``_drop_program_webhooks_without_live_program_admin_owner`` below, which
    #4330 also adds to close the matching gap on the *program* axis.

    Membership is read here, at dispatch time, so a removed member, or one
    demoted below Admin, stops receiving events on the next write rather than
    when the subscription is edited.

    Fails closed: a webhook whose ``created_by`` is NULL (the registrant was
    deleted — ``SET_NULL``) or whose registrant is deactivated is dropped.

    One membership query per event, not per webhook: all distinct registrants
    of the candidate webhooks (project- and program-scoped alike) are resolved
    together against ``project_id``.
    """
    from trueppm_api.apps.access.models import ProjectMembership, Role

    owner_ids = {w.created_by_id for w in webhooks if w.created_by_id}
    if not owner_ids:
        live_owners: set[Any] = set()
    else:
        live_owners = set(
            # This gates delivery of EVERY event the project fires, not only trash/restore:
            # a project-floored read would drop the trash event itself (its registrants must
            # still resolve against the project just trashed) and any event emitted while
            # the project sits in Trash. Accepted limit: a registrant who was still Admin+
            # keeps receiving events fired on a trashed project until it is hard-deleted.
            # project-axis-ok: the trash event and Trash-time events must still resolve owners
            ProjectMembership.live()
            .filter(
                project_id=project_id,
                user_id__in=owner_ids,
                user__is_active=True,
                role__gte=Role.ADMIN,
            )
            .values_list("user_id", flat=True)
        )
    return [w for w in webhooks if w.created_by_id in live_owners]


def _drop_program_webhooks_without_live_program_admin_owner(
    webhooks: list[Any], program_id: UUID | None
) -> list[Any]:
    """Keep a program-scoped webhook only when its registrant also holds a live
    Admin+ ``ProgramMembership`` on the program itself (#4330).

    ``_drop_webhooks_without_live_member_owner`` above gates every webhook,
    project- and program-scoped alike, on the registrant's role on the FIRING
    PROJECT — necessary because a program grant was never a project-read grant
    (#4310). But the program-scoped delivery-log read gate
    (``ProgramWebhookViewSet._check_delivery_log_access`` plus ``IsProgramAdmin``
    in ``get_permissions``) is keyed on the registrant's *program* role, not
    their project role: it requires them to still be the webhook's creator AND
    still hold Program Admin+ on the program. Without this second check, a
    creator demoted to Program Viewer — while remaining Project Admin on the
    firing project, which is all the function above verifies — would keep
    receiving full program-webhook payloads via dispatch that the read gate
    would already refuse them, the same class of gap #4330 closed on the
    project axis. A program-scoped webhook's dispatch eligibility is therefore
    the AND of both functions, not a replacement of one by the other: the
    project-role check is still required (a program grant alone has never been
    a project-read grant), and this program-role check is now required too.

    Project-scoped webhooks (``program_id`` is ``None`` on the webhook row) are
    untouched — they pass straight through regardless of this project's
    resolved ``program_id``.

    One membership query per event, not per webhook, and skipped entirely
    (zero extra queries) whenever no program-scoped webhook survives the
    project-role filter — the common case for a project with no program, or
    whose program-scoped webhooks already failed that first check. All
    program-scoped candidates in a single ``dispatch_webhooks`` call share the
    same ``program_id`` (the queryset that builds ``webhooks`` filters on
    exactly one project's resolved program), so one lookup against that single
    ``program_id`` resolves every program-scoped registrant together.
    """
    from trueppm_api.apps.access.models import ProgramMembership, Role

    program_webhooks = [w for w in webhooks if w.program_id is not None]
    if not program_webhooks or program_id is None:
        return webhooks

    owner_ids = {w.created_by_id for w in program_webhooks if w.created_by_id}
    if not owner_ids:
        live_program_admins: set[Any] = set()
    else:
        live_program_admins = set(
            ProgramMembership.live()
            .filter(
                program_id=program_id,
                program__is_deleted=False,
                user_id__in=owner_ids,
                user__is_active=True,
                role__gte=Role.ADMIN,
            )
            .values_list("user_id", flat=True)
        )
    return [w for w in webhooks if w.program_id is None or w.created_by_id in live_program_admins]


def project_event_has_subscribers(project_id: str, event_type: str) -> bool:
    """Whether any active webhook could receive ``event_type`` from this project.

    For a caller about to dispatch one event per row of a batch: most projects have no
    webhook, and this answers for the whole batch in one query. It ignores the role
    checks :func:`dispatch_webhooks` makes, so ``True`` is not a promise of a delivery.
    """
    from django.db.models import Q

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.webhooks.models import Webhook

    program = Project.objects.filter(pk=project_id).values("program_id")
    return Webhook.objects.filter(
        Q(project_id=project_id) | Q(program_id__in=program),
        is_active=True,
        events__contains=[event_type],
    ).exists()


def dispatch_webhooks(
    project_id: str | None,
    event_type: str,
    payload: dict[str, Any],
    *,
    enqueue_on_commit: bool = False,
    program_id: UUID | None = None,
) -> None:
    """Query matching active webhooks and enqueue a delivery task for each.

    This function MUST be called inside a ``transaction.on_commit`` callback
    (same as ``broadcast_board_event``) so that delivery is never enqueued
    for a rolled-back mutation. The one exception is ``enqueue_on_commit=True``:
    a caller whose delivery rows must commit atomically with its own writes
    calls it inside that transaction, and the delivery tasks are then enqueued
    only once the transaction commits, so a worker never reads a row that is
    not committed yet and a rollback takes the rows with it. A database error while
    writing them is raised, since it has aborted that transaction. A caller that
    dispatches more than once, or locks more rows afterwards, wraps its writes in
    :func:`collect_webhooks`.

    Fans out to BOTH project-scoped webhooks (events on this project) and
    program-scoped webhooks (events on any project within the program that
    owns this project) per ADR-0076. The two queries are combined with a
    single ``Q`` union so the database performs the OR in one round-trip.
    Either scope is then dropped if its registrant lacks a live Admin+
    membership on this project (#4310, #4325, #4330) — see
    ``_drop_webhooks_without_live_member_owner``. A program-scoped webhook is
    further dropped if its registrant also lacks a live Admin+ membership on
    the program itself (#4330) — see
    ``_drop_program_webhooks_without_live_program_admin_owner``.

    A program-level object (ADR-1687: backlog items) has no project. Pass
    ``project_id=None`` with ``program_id``: only that program's webhooks match,
    and only the program-role gate applies.
    """
    if enqueue_on_commit:
        _write_in_transaction(_Held(project_id, program_id, event_type, [payload]))
        return
    webhooks = _live_subscribers(project_id, program_id, event_type)
    _create_and_enqueue(webhooks, event_type, [payload], project_id, enqueue_on_commit=False)


def dispatch_webhook_batch(
    project_id: str, event_type: str, payloads: list[dict[str, Any]]
) -> None:
    """Dispatch one event per payload for one act that touched many objects.

    Call it inside the transaction that made the change: the delivery rows commit or roll
    back with it, and the delivery tasks are enqueued on commit. The subscribers are
    resolved once and each one's rows are written together, so the query count depends on
    how many webhooks listen and not on how many objects the act touched.
    """
    if not payloads:
        return
    _write_in_transaction(_Held(project_id, None, event_type, payloads))


class _Held(NamedTuple):
    """One event, or one batch of a kind, waiting for its delivery rows."""

    project_id: str | None
    program_id: UUID | None
    event_type: str
    payloads: list[dict[str, Any]]


_HELD: contextvars.ContextVar[list[_Held] | None] = contextvars.ContextVar(
    "webhook_collector", default=None
)


@contextlib.contextmanager
def collect_webhooks() -> Iterator[None]:
    """Hold every in-transaction dispatch in the block; write them together on exit.

    Allocating a sequence number locks the webhook row until the transaction commits, so
    the webhooks must be the **last** rows a transaction locks: after its tasks, its
    project and its recalculation requests. A delete announces a sprint scope change
    before it draws the project's sync cursor, so without this block it holds a webhook
    while it waits for the project, and any other delete in that project holds them the
    other way round. The block also takes the webhooks of all its events at once, in pk
    order, where two separate dispatches could take them in opposite orders.

    Put it inside the transaction and around the last write that locks a row. Payloads
    are built when the event is dispatched and delivered in that order. Nothing is written
    when the block raises. A nested block defers to the outermost one. Code in the block
    that catches an error and carries on must use :func:`webhook_savepoint`.
    """
    if _HELD.get() is not None:
        with webhook_savepoint():
            yield
        return
    held: list[_Held] = []
    token = _HELD.set(held)
    try:
        yield
    finally:
        _HELD.reset(token)
    _write_held(held)


@contextlib.contextmanager
def webhook_savepoint() -> Iterator[None]:
    """Forget the events held in this block when it raises.

    Pair it with a database savepoint whose error the caller handles: the rows that
    savepoint wrote are gone, so their events must not be sent. Outside
    :func:`collect_webhooks` the delivery rows roll back with the savepoint and this does
    nothing.
    """
    held = _HELD.get()
    mark = len(held) if held is not None else 0
    try:
        yield
    except BaseException:
        if held is not None:
            del held[mark:]
        raise


def _write_in_transaction(event: _Held) -> None:
    held = _HELD.get()
    if held is not None:
        held.append(event)
    else:
        _write_held([event])


def _write_held(held: list[_Held]) -> None:
    from trueppm_api.apps.webhooks.models import Webhook

    subscribers: dict[Any, list[Any]] = {}
    writes: list[tuple[_Held, list[dict[str, Any]]]] = []
    # A run of one kind is written as one batch, so fifty scope changes cost one insert.
    for key, run in groupby(held, key=lambda event: event[:3]):
        events = list(run)
        if key not in subscribers:
            subscribers[key] = _live_subscribers(*key)
        if subscribers[key]:
            writes.append((events[0], [p for event in events for p in event.payloads]))
    if len(writes) > 1:
        # All of them before the first write, in the order one dispatch takes its own.
        # NO KEY UPDATE is the mode the allocation itself takes.
        ids = {webhook.pk for event, _ in writes for webhook in subscribers[event[:3]]}
        locks = Webhook.objects.select_for_update(no_key=True).filter(pk__in=ids)
        list(locks.order_by("pk").values_list("pk", flat=True))
    for event, payloads in writes:
        _create_and_enqueue(
            subscribers[event[:3]],
            event.event_type,
            payloads,
            event.project_id,
            enqueue_on_commit=True,
        )


def _live_subscribers(
    project_id: str | None, program_id: UUID | None, event_type: str
) -> list[Any]:
    """The active webhooks ``event_type`` may be sent to, after the live-owner gates."""
    from django.db.models import Q

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.webhooks.models import Webhook

    # Resolve the project's program (if any) so program-scoped webhooks fire
    # for events on any of the program's projects. One extra SELECT for the
    # program FK; cached by Django's queryset evaluation.
    if project_id is not None:
        program_id = (
            Project.objects.filter(pk=project_id).values_list("program_id", flat=True).first()
        )
        scope_filter = Q(project_id=project_id)
        if program_id is not None:
            scope_filter |= Q(program_id=program_id)
    else:
        assert program_id is not None, "dispatch_webhooks needs a project or a program"
        scope_filter = Q(program_id=program_id)

    webhooks = list(
        Webhook.objects.filter(
            scope_filter,
            is_active=True,
            events__contains=[event_type],
        )
    )
    if project_id is not None:
        webhooks = _drop_webhooks_without_live_member_owner(webhooks, project_id)
    return _drop_program_webhooks_without_live_program_admin_owner(webhooks, program_id)


def dispatch_workspace_webhooks(event_type: str, payload: dict[str, Any]) -> None:
    """Deliver a workspace-wide event to every subscribed webhook (ADR-1460, #4888).

    There is no workspace-scoped webhook, so each project and program subscription
    gets one delivery, after the same live-owner gates :func:`dispatch_webhooks`
    applies. A webhook on a trashed project or program gets nothing. Call inside
    the writing transaction: rows commit with the write and the tasks are enqueued
    on commit.
    """
    from trueppm_api.apps.webhooks.models import Webhook

    scoped: dict[tuple[str | None, UUID | None], list[Any]] = {}
    # A trashed project is hidden from everyone, so nothing about the workspace
    # goes to its webhooks. exclude() keeps program webhooks (no project row).
    # A personal webhook has neither scope, so no gate below would apply to it.
    subscribed = Webhook.objects.filter(
        is_active=True, user__isnull=True, events__contains=[event_type]
    ).exclude(project__is_deleted=True)
    for webhook in subscribed:
        project = str(webhook.project_id) if webhook.project_id else None
        scoped.setdefault((project, webhook.program_id), []).append(webhook)
    live: list[Any] = []
    for (project_id, program_id), group in scoped.items():
        if project_id is not None:
            live += _drop_webhooks_without_live_member_owner(group, project_id)
        else:
            live += _drop_program_webhooks_without_live_program_admin_owner(group, program_id)
    _create_and_enqueue(live, event_type, [payload], None, enqueue_on_commit=True)


def _create_and_enqueue(
    webhooks: list[Any],
    event_type: str,
    payloads: list[dict[str, Any]],
    project_id: str | None,
    *,
    enqueue_on_commit: bool,
    subject: dict[str, Any] | None = None,
) -> None:
    from trueppm_api.apps.webhooks.models import WebhookDelivery, _next_delivery_sequence

    # Allocate in pk order: when this runs inside a caller's transaction the row
    # locks are held to commit, and two dispatches over overlapping webhook sets
    # taking them in opposite orders would deadlock. Each allocation is a single
    # UPDATE ... RETURNING (#1545), which reserves the whole batch's numbers at once.
    deliveries: list[Any] = []
    for webhook in sorted(webhooks, key=lambda w: str(w.id)):
        # Render per-webhook: each subscription may have a different format
        # (one project can have a Slack webhook and a generic JSON webhook on
        # the same event). The rendered dict is frozen onto the delivery row,
        # so deliver_webhook posts it verbatim and the row is the audit record
        # of exactly what was sent.
        #
        # render() runs before the row exists, so we pre-allocate the sequence
        # number (#664) and write it as both the body value and ``sequence_number``
        # (ADR-0083 audit invariant: the stored row equals the wire body).
        try:
            last = _next_delivery_sequence(webhook.id, count=len(payloads))
            bodies = [
                (
                    sequence,
                    build_delivery_body(
                        webhook, event_type, payload, sequence, project_id and str(project_id)
                    ),
                )
                for sequence, payload in enumerate(payloads, start=last - len(payloads) + 1)
            ]
        except SoftTimeLimitExceeded:
            # dispatch_webhooks runs inside Celery tasks: the soft limit must stop
            # the whole dispatch, not be logged as one bad webhook and skipped.
            raise
        except Exception:
            # A database error in the caller's transaction (this allocation losing a
            # deadlock) has undone the caller's write. Skipping it would report that
            # write as saved.
            if transaction_is_aborted():
                raise
            # One bad subscription (deleted concurrently, unrenderable body) must
            # not cost every other subscriber its delivery now that rows are
            # inserted in a single batch. Drop only this webhook.
            logger.exception(
                "dispatch_webhooks: skipping webhook %s for %s", webhook.pk, event_type
            )
            continue
        deliveries.extend(
            WebhookDelivery(
                webhook=webhook,
                event_type=event_type,
                payload=body,
                sequence_number=sequence,
                subject=subject,
            )
            for sequence, body in bodies
        )
    # One INSERT for every subscription. bulk_create skips WebhookDelivery.save(),
    # which only lazily allocates a sequence — already set above. Rows are inserted
    # (and committed) before any task is enqueued, so a worker never races an
    # uncommitted row.
    if not deliveries:
        return
    WebhookDelivery.objects.bulk_create(deliveries)

    if enqueue_on_commit:
        transaction.on_commit(partial(_enqueue_deliveries, deliveries, event_type))
    else:
        _enqueue_deliveries(deliveries, event_type)


def _enqueue_deliveries(deliveries: list[Any], event_type: str) -> None:
    from trueppm_api.apps.webhooks.tasks import deliver_webhook

    for delivery in deliveries:
        webhook = delivery.webhook
        try:
            deliver_webhook.delay(str(delivery.pk))
            logger.debug(
                "dispatch_webhooks: enqueued delivery %s for webhook %s (%s)",
                delivery.pk,
                webhook.pk,
                event_type,
            )
        except _BROKER_ERRORS:
            # Broker unavailable — delivery row stays PENDING with attempt_count=0
            # so drain_webhook_queue picks it up within _DRAIN_ORPHAN_MINUTES.
            logger.warning(
                "dispatch_webhooks: broker unavailable — delivery %s will be drained",
                delivery.pk,
            )
