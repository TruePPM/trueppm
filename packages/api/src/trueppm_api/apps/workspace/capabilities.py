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

from typing import Any

from django.db.models.fields.json import KeyTextTransform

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
