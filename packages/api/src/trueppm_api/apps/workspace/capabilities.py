"""Workspace area switches (ADR-1460, #4888).

Four fixed areas a workspace admin can turn off for everyone. Three are hide-only
(``agile``, ``resources``, ``time_cost``): they hide the area in the web and in
resolved view sets, and the API keeps working, because hiding is not authorization
(ADR-0162). The fourth, ``agents``, is ``Workspace.mcp_enabled`` and is enforced by
the ADR-0497/0678 MCP guard, which refuses every MCP token while it is off.

This module is the one place that maps an area to its column and its project views,
so the settings serializer, the view resolver and the docs read the same set.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime
from typing import Any

from django.core import signing
from django.db.models.fields.json import KeyTextTransform
from django.utils import timezone

from trueppm_api.apps.workspace.models import AuditEvent, AuditEventType, Workspace

#: Area key -> the ``Workspace`` column that stores it. Order is the order
#: ``capabilities[]`` lists them in.
CAPABILITY_FIELDS: dict[str, str] = {
    "agile": "agile_enabled",
    "resources": "resources_enabled",
    "time_cost": "time_cost_enabled",
    "agents": "mcp_enabled",
}

#: Areas the server refuses while off. Only Agents: the others are hide-only.
ENFORCED_CAPABILITIES: frozenset[str] = frozenset({"agents"})

#: Area key -> the project view keys it owns (``GET /projects/{id}/views/``). An off
#: area's views resolve as ``source: capability, binding: enforced``. Time & cost and
#: Agents own no project view; they live in workspace and personal surfaces.
CAPABILITY_VIEWS: dict[str, frozenset[str]] = {
    "agile": frozenset({"product-backlog", "sprints", "board"}),
    "resources": frozenset({"resources"}),
    "time_cost": frozenset(),
    "agents": frozenset(),
}

#: The PATCH fields that change a switch, and so need a person, not a token.
CAPABILITY_WRITE_FIELDS: frozenset[str] = frozenset(CAPABILITY_FIELDS.values())


#: How long a ``counts_as_of`` value may be echoed back (ADR-1460 decision 3).
COUNTS_ECHO_MAX_AGE_SECONDS = 600
_COUNTS_SALT = "trueppm.workspace.capability-counts"


def area_data_counts(areas: list[str]) -> dict[str, dict[str, int]]:
    """What turning each hide-only area off would hide, omitting areas with no data.

    Agents is deliberately absent: it is the MCP consent kill switch, and a kill
    switch must not need a second round trip.
    """

    from trueppm_api.apps.projects.models import BacklogItem, Sprint
    from trueppm_api.apps.resources.models import Resource, TaskResource
    from trueppm_api.apps.timetracking.models import TimeEntry

    queries: dict[str, dict[str, Callable[[], int]]] = {
        "agile": {
            "sprints": lambda: Sprint.objects.filter(is_deleted=False).count(),
            "backlog_items": lambda: BacklogItem.objects.filter(is_deleted=False).count(),
        },
        "resources": {
            "resources": lambda: Resource.objects.filter(is_deleted=False).count(),
            "assignments": lambda: TaskResource.objects.filter(task__is_deleted=False).count(),
        },
        "time_cost": {
            "time_entries": lambda: TimeEntry.objects.filter(is_deleted=False).count(),
        },
    }
    out: dict[str, dict[str, int]] = {}
    for area in areas:
        counts = {name: query() for name, query in queries.get(area, {}).items()}
        if any(counts.values()):
            out[area] = counts
    return out


def sign_counts_as_of(areas: list[str], now: datetime | None = None) -> str:
    """The counts timestamp the server hands out, signed so a client cannot make one up."""

    stamp = (now or timezone.now()).isoformat()
    return signing.TimestampSigner(salt=_COUNTS_SALT).sign(f"{','.join(sorted(areas))}@{stamp}")


def counts_echo_covers(value: str, areas: list[str]) -> bool:
    """Whether ``value`` is a fresh server-issued stamp covering every area in ``areas``."""

    try:
        signed = signing.TimestampSigner(salt=_COUNTS_SALT).unsign(
            value, max_age=COUNTS_ECHO_MAX_AGE_SECONDS
        )
    except signing.BadSignature:
        return False
    return set(areas) <= set(signed.partition("@")[0].split(","))


#: Counts MCP refusals since a moment. Registered by the agents app, which sits a
#: layer above workspace and so cannot be imported from here.
_refusal_counter: Callable[[datetime], int] | None = None


def set_refusal_counter(counter: Callable[[datetime], int]) -> None:
    global _refusal_counter
    _refusal_counter = counter


def agent_refusals_since_off(workspace: Workspace) -> int | None:
    """Token requests refused since Agents was last turned off; ``None`` while it is on.

    Also ``None`` when no audit row dates the switch, because a count with no start
    would claim refusals that happened while Agents was on.
    """

    if workspace.mcp_enabled or _refusal_counter is None:
        return None
    off = (
        AuditEvent.objects.filter(
            event_type=AuditEventType.CAPABILITY_CHANGED,
            metadata__key="agents",
            metadata__enabled=False,
        )
        .order_by("-created_at")
        .first()
    )
    return None if off is None else _refusal_counter(off.created_at)


def off_capabilities(workspace: Workspace) -> frozenset[str]:
    """The area keys this workspace has turned off."""

    return frozenset(k for k, f in CAPABILITY_FIELDS.items() if not getattr(workspace, f))


def off_view_keys(workspace: Workspace) -> frozenset[str]:
    """Every project view key owned by an area that is off."""

    keys: set[str] = set()
    for area in off_capabilities(workspace):
        keys |= CAPABILITY_VIEWS[area]
    return frozenset(keys)


def may_see_capability_actor(request: Any) -> bool:
    """Whether ``request`` may see ``changed_by`` on a switch (ADR-1460).

    ``changed_by`` is the audit row's ``actor_label``, which falls back to the admin's
    email. The audit log itself is admin-only, so the name is shown only to a
    workspace Admin signed in as a person. Every API token gets ``null``, an admin's
    own included: a token is handed to scripts and agents, which do not need the name.
    No request (an internal caller) also gets ``null``: withholding is the safe default.
    """

    from trueppm_api.apps.projects.models import ApiToken
    from trueppm_api.apps.workspace.permissions import is_workspace_admin

    if request is None or isinstance(getattr(request, "auth", None), ApiToken):
        return False
    return is_workspace_admin(request.user)


def capabilities_payload(workspace: Workspace, *, show_actor: bool) -> list[dict[str, Any]]:
    """``capabilities[]`` for ``GET /workspace/`` and ``GET /workspace/capabilities/``.

    ``changed_by``/``changed_at`` come from the latest ``CAPABILITY_CHANGED`` audit
    row for that key, so they are ``null`` for an area nobody has switched.
    ``changed_by`` is also ``null`` unless ``show_actor`` (see
    :func:`may_see_capability_actor`); ``changed_at`` is shown to everyone. One query
    returns at most one row per area (``DISTINCT ON``), so an area flipped many times
    cannot push another's last change out of a window; the switch values are columns
    on the row already loaded.
    """

    rows = (
        AuditEvent.objects.filter(
            event_type=AuditEventType.CAPABILITY_CHANGED,
            metadata__key__in=list(CAPABILITY_FIELDS),
        )
        .annotate(area=KeyTextTransform("key", "metadata"))
        .order_by("area", "-created_at")
        .distinct("area")
    )
    latest: dict[str, AuditEvent] = {row.metadata["key"]: row for row in rows}
    out: list[dict[str, Any]] = []
    for key, field in CAPABILITY_FIELDS.items():
        event = latest.get(key)
        out.append(
            {
                "key": key,
                "enabled": bool(getattr(workspace, field)),
                "enforced": key in ENFORCED_CAPABILITIES,
                "changed_by": (
                    (event.actor_label or None) if event is not None and show_actor else None
                ),
                "changed_at": event.created_at if event is not None else None,
            }
        )
    return out
