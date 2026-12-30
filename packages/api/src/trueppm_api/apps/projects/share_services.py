"""Service layer for public read-only board share links (#283, ADR-0245).

Keeps token hashing, minimization, and access metering in one auditable place so
the views stay thin. Token handling mirrors the ``ApiToken`` / ``WorkspaceInvite``
lineage: the raw token is returned once at mint and only its SHA-256 hash is
persisted; lookup is O(1) on the unique hash index.
"""

from __future__ import annotations

import logging
import secrets
from collections.abc import Callable
from typing import Any, cast

from django.conf import settings
from django.core.cache import cache
from django.db import transaction
from django.db.models import F
from django.utils import timezone

from trueppm_api.apps.projects.authentication import sha256_hex
from trueppm_api.apps.projects.models import (
    BoardColumnConfig,
    Dependency,
    Project,
    ShareContentKind,
    ShareLink,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.sharing_settings import resolve_effective_sharing
from trueppm_api.apps.projects.wbs_paths import wbs_order
from trueppm_api.apps.workspace.serializers import display_name_for

logger = logging.getLogger(__name__)

# The board columns shown publicly when a project has no custom BoardColumnConfig:
# the standard non-backlog workflow lane, in order. Backlog is deliberately never
# published (ADR-0245) — a shared board is a delivery-status surface, not the intake
# pool, and unrefined backlog items are the most likely to carry sensitive names.
_PUBLIC_DEFAULT_STATUSES = (
    TaskStatus.NOT_STARTED,
    TaskStatus.IN_PROGRESS,
    TaskStatus.REVIEW,
    TaskStatus.COMPLETE,
)


class PublicSharingDisabledError(Exception):
    """Raised by :func:`mint_share_link` when ADR-0135 ``public_sharing`` is off.

    A domain error from a service with non-view callers (management command, seed
    importer, future bulk paths), so it carries no HTTP semantics; the share view maps
    it to its own 403.
    """


def public_sharing_allowed(project: Any) -> bool:
    """Effective public-sharing policy (ADR-0135) for ``project``.

    Resolved through workspace -> program -> project inheritance, honoring any
    Enterprise org-wide enforcement lock. Both minting and serving a public link
    require it, layered on top of the operator-level instance kill switch.
    """
    return resolve_effective_sharing(project, "public_sharing")


def mint_share_link(
    project: Any,
    user: Any,
    *,
    label: str = "",
    show_assignees: bool = False,
    show_milestone_dates: bool = True,
    content_kind: str = ShareContentKind.BOARD,
    expires_at: Any = None,
    raw_token: str | None = None,
    status_update: Any = None,
    show_risks: bool = False,
    show_decisions: bool = False,
    show_phases: bool = False,
) -> tuple[ShareLink, str]:
    """Create a share link and return ``(link, raw_token)``.

    The raw token is non-enumerable (``secrets.token_urlsafe(32)`` ≈ 256 bits) and
    is returned exactly once — only its hash is stored, so it can never be
    retrieved again. ``expires_at`` (optional, #1486) auto-expires the link — after
    it passes, the public endpoint returns 410 exactly like a revoked link.
    ``show_milestone_dates`` (#2532, schedule links only) defaults **True** so a
    caller that omits it mints exactly the link it minted before the flag existed.
    ``show_phases`` (status-update links only) defaults **False**, so no caller
    publishes phase names and dates without asking to.
    ``raw_token`` lets an operator pin a stable token (the demo deploy); the policy
    gate still runs before any row is written.

    Raises:
        PublicSharingDisabledError: the ADR-0135 ``public_sharing`` policy resolves
            to off for ``project``. Enforced here, at the point of mutation, so a
            caller that is not the share view (a management command, importer,
            future bulk or MCP path) cannot mint a link the policy forbids (#2781,
            #3049). Callers that want a friendlier message may pre-check.
    """
    if not public_sharing_allowed(project):
        raise PublicSharingDisabledError(
            f"Public sharing is turned off for project {getattr(project, 'id', None)}."
        )
    raw = raw_token or secrets.token_urlsafe(32)
    with transaction.atomic():
        link = ShareLink.objects.create(
            project=project,
            content_kind=content_kind,
            token_prefix=raw[:12],
            token_hash=sha256_hex(raw),
            label=label,
            show_assignees=show_assignees,
            show_milestone_dates=show_milestone_dates,
            expires_at=expires_at,
            status_update=status_update,
            show_risks=show_risks,
            show_decisions=show_decisions,
            show_phases=show_phases,
            cost_snapshot=_freeze_cost(project, content_kind),
            created_by=user if getattr(user, "is_authenticated", False) else None,
        )
    logger.info(
        "share_link.minted id=%s project=%s kind=%s by=%s",
        link.id,
        project.id,
        content_kind,
        getattr(user, "id", None),
    )
    return link, raw


def _freeze_cost(project: Any, content_kind: str) -> dict[str, Any] | None:
    """The cost totals to freeze on a link being made now, or None for none (#4810).

    Only a status-update link carries cost, and only while the project's "Show cost on
    share links" setting is on. Frozen rather than read at serve time: a live total on a
    page anyone can poll moves by hours x rate each time someone logs time, which is that
    person's rate.

    The setting is read under a lock on the project row, inside the mint's transaction.
    Turning it off updates the same row before it erases, so a mint racing the switch
    either commits first and is erased, or waits and then reads "off".
    """
    if content_kind != ShareContentKind.STATUS_UPDATE:
        return None
    enabled = (
        Project.objects.select_for_update()
        .filter(pk=project.pk)
        .values_list("show_cost_on_share_links", flat=True)
        .first()
    )
    if not enabled:
        return None
    from trueppm_api.apps.projects.cost import project_cost_facts, public_cost_summary
    from trueppm_api.apps.workspace.models import Workspace

    return public_cost_summary(
        project_cost_facts([project.pk])[project.pk], Workspace.load().currency
    )


def published_cost(link: ShareLink) -> dict[str, Any] | None:
    """The cost totals ``link`` may publish right now: the one gate every reader uses.

    The frozen figures alone are never enough. The project's setting is checked again on
    every serve, so turning it off hides cost at once even for a row the erase missed.
    """
    if link.content_kind != ShareContentKind.STATUS_UPDATE or link.cost_snapshot is None:
        return None
    if not link.project.show_cost_on_share_links:
        return None
    return cast("dict[str, Any]", link.cost_snapshot)


def lock_share_cost_setting(project: Project) -> None:
    """Lock ``project``'s row and re-read "Show cost on share links" onto the instance.

    Call it before any save of a project that writes every column (``soft_delete``;
    the edit and restore paths reload the whole row instead). Such a
    save writes back whatever the instance was loaded with, so one loaded before the
    setting was turned off and saved after would turn it on again, with nobody having
    asked. Only this field is re-read: the instance's other values are the caller's
    edit. Must run in a transaction, and the save must be in the same one.
    """
    project.refresh_from_db(
        fields=["show_cost_on_share_links"],
        from_queryset=Project.objects.select_for_update(),
    )


def erase_shared_cost(project: Any) -> int:
    """Drop the cost frozen on every link of ``project``; returns the links changed.

    Runs when "Show cost on share links" is turned off, in that write's transaction.
    Erasing, rather than only hiding, is what makes turning the setting back on apply to
    new links alone: a link already in someone's inbox never regains cost by surprise.
    """
    return ShareLink.objects.filter(project=project, cost_snapshot__isnull=False).update(
        cost_snapshot=None
    )


# A share link is a project asset, not its minter's. Removing the minter from the
# project (``ProjectMembershipViewSet.destroy``) deliberately leaves their links
# serving: recipients were never members, so revoking every link a departing
# member minted would turn a roster change into an outage for readers who did
# nothing. Credential-level containment is separate and does revoke: workspace
# off-boarding (``_revoke_offboarded_credentials``), a password reset and
# ``revoke_api_tokens`` all call ``revoke_personal_durable_grants``, and the public
# read 410s a link whose creator is deactivated. A single link is revoked by any
# project Admin through ``ProjectShareLinkRevokeView`` (``IsProjectAdmin``).
def revoke_share_link(link: ShareLink, user: Any) -> None:
    """Soft-revoke a link. Idempotent — re-revoking an already-revoked link is a no-op.

    The write is a conditional ``UPDATE ... WHERE revoked_at IS NULL``, not a
    ``save()`` of the caller's instance: ``link`` was read before this call, and a
    durable-grant sweep (``revoke_personal_durable_grants``) can revoke the same row
    in between. A ``save()`` would then overwrite the sweep's ``revoked_at`` and
    ``revoked_by``, re-dating containment and re-attributing it to this caller on
    the two fields an auditor reads (the ``ApiToken`` shape of #4580). A zero
    rowcount means someone else revoked it first, and their record stands.
    """
    if link.revoked_at is not None:
        return
    now = timezone.now()
    actor = user if getattr(user, "is_authenticated", False) else None
    if not ShareLink.objects.filter(pk=link.pk, revoked_at__isnull=True).update(
        revoked_at=now, revoked_by=actor
    ):
        link.refresh_from_db(fields=["revoked_at", "revoked_by"])
        return
    link.revoked_at = now
    link.revoked_by = actor
    logger.info(
        "share_link.revoked id=%s project=%s by=%s",
        link.id,
        link.project_id,
        getattr(user, "id", None),
    )


def resolve_share_link(token: str, content_kind: str) -> ShareLink | None:
    """Return the ``ShareLink`` for a raw token (active *or* revoked), or ``None``.

    Looks up by SHA-256 hash — O(1) on the unique index, no per-row compare, so
    there is no timing-oracle to enumerate against. Filtered on ``content_kind`` so
    a board token can never resolve a schedule view (forward-compat for #1486). The
    caller distinguishes revoked (→ 410) from unknown (``None`` → 404).
    """
    if not token:
        return None
    return (
        ShareLink.objects.filter(token_hash=sha256_hex(token), content_kind=content_kind)
        .select_related("project", "created_by", "status_update__author")
        .first()
    )


def record_access(link: ShareLink) -> None:
    """Bump the access meter with a single atomic UPDATE (no ``save()``, no history).

    Mirrors ``ApiToken.last_used_at``. An ``F()`` increment is retry-safe; a rare
    double-count on a client retry is acceptable for a view meter.
    """
    ShareLink.objects.filter(pk=link.pk).update(
        access_count=F("access_count") + 1,
        last_accessed_at=timezone.now(),
    )


# TTL matches the client-facing `Cache-Control: private, max-age=30` in
# share_views.py (#4226) — a server-side cache hit is never staler than what a
# browser already tolerates on a re-poll. Short on purpose: the projection changes
# at most once a day (the demo reset job, or a real workspace's own edits), so a
# bounded TTL is enough to collapse a burst of concurrent visitors on the same link
# into one DB round trip without needing explicit invalidation on every write that
# could touch the payload.
SHARE_PAYLOAD_CACHE_TTL = 30


def _share_payload_cache_key(link: ShareLink) -> str:
    """Cache key for one link's built projection.

    Keyed on pk, not token: the token is only ever hashed on the way in
    (``resolve_share_link``), and by the time this key is built the caller already
    holds the resolved row. ``content_kind`` is folded in even though a pk alone is
    unique, purely so the key is self-describing in a cache dump.

    A payload with cost has its own key (#4810): once the setting is off the lookup can
    only reach the key built without cost, so a cached body never outlives the switch.
    """
    suffix = ":cost" if published_cost(link) is not None else ""
    return f"share-payload:{link.content_kind}:{link.pk}{suffix}"


def get_cached_public_payload(
    link: ShareLink, serialize: Callable[[ShareLink], dict[str, Any]]
) -> dict[str, Any]:
    """Serve ``serialize(link)`` from Valkey when a recent build exists, else build and cache it.

    Collapses concurrent visitors on the same share link into one DB-hitting build
    per TTL window instead of one per request (#4226) — the projection queries
    (``serialize_public_board`` / ``serialize_public_schedule``) previously ran on
    every single request with no server-side cache in front of them, despite Valkey
    already being deployed for every instance that serves this view.
    """
    key = _share_payload_cache_key(link)
    payload = cache.get(key)
    if payload is None:
        payload = serialize(link)
        cache.set(key, payload, timeout=SHARE_PAYLOAD_CACHE_TTL)
        return payload
    # cache.get()'s return type is untyped (Any) — cast rather than trust it, since
    # this branch returns whatever a previous call stored under this key.
    return cast("dict[str, Any]", payload)


def _public_columns(project: Any) -> list[dict[str, str]]:
    """Ordered ``[{key, label}]`` columns to publish (config order, backlog excluded)."""
    try:
        config = BoardColumnConfig.objects.get(project=project)
        cols = config.columns or None
    except BoardColumnConfig.DoesNotExist:
        cols = None
    if cols:
        return [
            {"key": c["status"], "label": c.get("label") or c["status"].replace("_", " ").title()}
            for c in cols
            if c.get("visible", True) and c["status"] != TaskStatus.BACKLOG.value
        ]
    return [{"key": s.value, "label": s.label} for s in _PUBLIC_DEFAULT_STATUSES]


def _public_card(task: Task, show_assignees: bool) -> dict[str, Any]:
    """Minimized, whitelisted card. Comments/notes/attachments/points are never emitted."""
    due = task.early_finish or task.planned_start
    card: dict[str, Any] = {
        "short_id": task.short_id,
        "name": task.name,
        "status": task.status,
        "is_milestone": task.is_milestone,
        "percent_complete": task.percent_complete,
        "due_date": due.isoformat() if due else None,
        "assignee": None,
    }
    # Assignee identity is opt-in only (ADR-0245): a display name, never email/id/avatar.
    assignee = task.assignee
    if show_assignees and assignee is not None:
        card["assignee"] = display_name_for(
            assignee.first_name, assignee.last_name, assignee.username
        )
    return card


def serialize_public_board(link: ShareLink) -> dict[str, Any]:
    """Build the minimized, bounded public board snapshot for ``link``.

    Excludes soft-deleted tasks and the backlog column; caps the payload at
    ``SHARE_BOARD_MAX_CARDS`` and flags ``truncated`` rather than silently dropping
    cards.
    """
    project = link.project
    columns = _public_columns(project)
    visible_statuses = [c["key"] for c in columns]
    cap = int(getattr(settings, "SHARE_BOARD_MAX_CARDS", 1000))

    qs = (
        Task.objects.filter(
            project=project,
            is_deleted=False,
            status__in=visible_statuses,
        )
        .select_related("assignee")
        .order_by("status", "priority_rank", "name")
    )
    rows = list(qs[: cap + 1])
    truncated = len(rows) > cap
    rows = rows[:cap]

    by_status: dict[str, list[dict[str, Any]]] = {c["key"]: [] for c in columns}
    for task in rows:
        by_status.setdefault(task.status, []).append(_public_card(task, link.show_assignees))

    return {
        "content_kind": link.content_kind,
        "project": {"name": project.name, "short_id": project.code or ""},
        "columns": [
            {"key": c["key"], "label": c["label"], "cards": by_status.get(c["key"], [])}
            for c in columns
        ],
        "show_assignees": link.show_assignees,
        "truncated": truncated,
    }


def _public_schedule_task(task: Task, show_assignees: bool) -> dict[str, Any]:
    """Minimized, whitelisted schedule row for the public timeline (#1486, ADR-0265).

    Emits ONLY what a read-only Gantt needs to draw bars, structure, and the
    critical path. Internal slack intelligence (``late_start``/``late_finish``/
    ``total_float``/``free_float``), PERT/Monte Carlo durations and percentiles,
    baseline overlay, cost, resource units, priority, and blocker fields are
    excluded by omission — criticality is surfaced via the boolean ``is_critical``
    flag, never the raw float. Assignee identity is opt-in only (a display name,
    never email/id/avatar), matching the board projection.

    ``scheduled_start`` (ADR-0752) is a **deliberate** widening of this
    allow-list, not an incidental one: ``actual_start``/``actual_finish`` stay
    withheld, but for an in-progress task ``scheduled_start`` *is*
    ``actual_start`` (the span starts where work actually began). The public
    Gantt needs the real span to draw a correct bar — an
    ignore-``actual_start``, back-off-only span would silently draw a
    *different* schedule than the authenticated product on the one surface
    where trust matters most (ADR-0752 §8) — so the widening is accepted and
    recorded here rather than left for a future reader to discover by diffing
    field names. ``when work actually began`` is the same class of
    delivery-status fact this projection already discloses via
    ``percent_complete`` and ``planned_start``.
    """
    row: dict[str, Any] = {
        "short_id": task.short_id,
        "name": task.name,
        # ltree value coerces to str ("1.2.3") for indent / summary structure.
        "wbs_path": str(task.wbs_path) if task.wbs_path else "",
        "duration": task.duration,
        "planned_start": task.planned_start.isoformat() if task.planned_start else None,
        "early_start": task.early_start.isoformat() if task.early_start else None,
        "early_finish": task.early_finish.isoformat() if task.early_finish else None,
        "scheduled_start": task.scheduled_start.isoformat() if task.scheduled_start else None,
        "is_milestone": task.is_milestone,
        # #4079: which edge of its day a milestone's diamond sits on. A pure
        # rendering fact derived from the same dates already disclosed here.
        "milestone_at_day_end": task.milestone_at_day_end,
        "is_critical": bool(task.is_critical),
        "percent_complete": task.percent_complete,
        "status": task.status,
        "assignee": None,
    }
    assignee = task.assignee
    if show_assignees and assignee is not None:
        row["assignee"] = display_name_for(
            assignee.first_name, assignee.last_name, assignee.username
        )
    return row


def serialize_public_schedule(link: ShareLink) -> dict[str, Any]:
    """Build the minimized, bounded public schedule snapshot for ``link`` (#1486).

    Mirrors :func:`serialize_public_board`: excludes soft-deleted tasks, caps the
    payload at ``SHARE_SCHEDULE_MAX_TASKS`` (flagging ``truncated`` rather than
    silently dropping), and emits dependency edges by ``short_id`` (never task
    UUIDs) so the read-only renderer can draw links. All internal risk/float
    intelligence is withheld — see :func:`_public_schedule_task`.
    """
    project = link.project
    cap = int(getattr(settings, "SHARE_SCHEDULE_MAX_TASKS", 1000))

    # Use the committed-delivery population (not BACKLOG, EPIC, recurring or
    # soft-deleted) instead of hand-rolling a subset of its exclusions, so this
    # public surface cannot drift from the schedulable set (#3677). The backlog is
    # un-triaged and the most likely to carry sensitive raw names (ADR-0245); epics
    # and recurring occurrences are never scheduled and would only render as
    # undated noise on a delivery-status page.
    qs = (
        Task.committed.filter(project=project)
        .select_related("assignee")
        .order_by(wbs_order(), "early_start", "name")
    )
    if not link.show_milestone_dates:
        # Withheld in SQL, not filtered out of the page in Python (#2532): the row
        # must never reach the response at all — the public renderer draws the
        # diamond and its dated label straight from the payload — and excluding
        # before the cap means hidden milestones can't consume the task budget and
        # truncate real work away. Dropping the rows also drops their dependency
        # edges below, since edges are bound to the published id set.
        qs = qs.exclude(is_milestone=True)
    rows = list(qs[: cap + 1])
    truncated = len(rows) > cap
    rows = rows[:cap]

    published_ids = {task.id for task in rows}
    tasks = [_public_schedule_task(task, link.show_assignees) for task in rows]

    # One query for edges, both endpoints among the published (non-deleted) tasks,
    # then map ids → short_ids in Python — no per-task/per-edge N+1. Edges to a
    # task that was truncated away or soft-deleted are dropped so no dangling arrow
    # is ever emitted.
    id_to_short = {task.id: task.short_id for task in rows}
    dependencies: list[dict[str, Any]] = []
    # Bound the edge query to the published (capped, non-deleted) task set in SQL, so
    # a project with far more edges than the task cap can't return rows we'd only
    # discard in Python. The membership re-check below is then a no-op safety net.
    edge_qs = Dependency.objects.filter(
        is_deleted=False,
        predecessor_id__in=published_ids,
        successor_id__in=published_ids,
    ).values_list("predecessor_id", "successor_id", "dep_type", "lag")
    for pred_id, succ_id, dep_type, lag in edge_qs:
        if pred_id in published_ids and succ_id in published_ids:
            dependencies.append(
                {
                    "predecessor_short_id": id_to_short[pred_id],
                    "successor_short_id": id_to_short[succ_id],
                    "dep_type": dep_type,
                    "lag": lag,
                }
            )

    return {
        "content_kind": link.content_kind,
        "project": {"name": project.name, "short_id": project.code or ""},
        "tasks": tasks,
        "dependencies": dependencies,
        "show_assignees": link.show_assignees,
        "show_milestone_dates": link.show_milestone_dates,
        "truncated": truncated,
    }
