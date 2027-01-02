"""The one write path for the workspace settings row (#517, ADR-1460, ADR-1807).

``PATCH /workspace/`` and ``manage.py load_workspace_config`` both save through
:func:`apply_workspace_settings`, so the audit rows, the surface-change notices, the
calendar recompute and the typed confirmation cannot hold for one and not the other.

What stays with the caller is who may ask: the role check, and the refusal of API tokens
on the area switches.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from functools import partial
from typing import Any

from django.db import transaction

from trueppm_api.apps.projects.config_notice import (
    capture_workspace_surfaces,
    notify_workspace_surface_changes,
)
from trueppm_api.apps.projects.models import Project
from trueppm_api.apps.workspace import services
from trueppm_api.apps.workspace.capabilities import (
    CAPABILITY_FIELDS,
    area_data_counts,
    counts_echo_covers,
)
from trueppm_api.apps.workspace.models import AuditEventType, Workspace
from trueppm_api.apps.workspace.serializers import WorkspaceSettingsSerializer
from trueppm_api.apps.workspace.signals import capabilities_changed
from trueppm_api.core.extension_signals import dispatch_extension_signal


class SwitchOffUnconfirmed(Exception):
    """Turning areas off would hide data nobody confirmed having seen (ADR-1460).

    Attributes:
        active: Active sprints that turning Agile off would hide.
        counts: Per area that holds data, what would be hidden.
    """

    def __init__(self, active: int, counts: dict[str, dict[str, int]]) -> None:
        super().__init__(active, counts)
        self.active = active
        self.counts = counts


@dataclass
class SwitchChanges:
    """Area key -> new value for each switch a write actually flips, plus its reason."""

    values: dict[str, bool] = field(default_factory=dict)
    reason: str = ""
    active_sprints: int = 0
    #: Per area going off that holds data, what it hides.
    counts: dict[str, dict[str, int]] = field(default_factory=dict)


def lock_workspace_settings() -> Workspace:
    """The settings row, locked until the caller's transaction ends.

    An overlapping save would otherwise write its stale copy back over this one, and its
    before/after compare would record nothing (#3297). NO KEY so membership inserts are
    not blocked.
    """
    return Workspace.objects.select_for_update(no_key=True).get(pk=Workspace.load().pk)


def plan_switch_changes(workspace: Workspace, data: dict[str, Any]) -> SwitchChanges:
    """Which area switches validated ``data`` flips (ADR-1460).

    Pops the write-only ``capability_reason``, ``confirm_text`` and ``counts_as_of`` so the
    model save never sees them.

    Raises:
        SwitchOffUnconfirmed: Agile would go off while a sprint is active and
            ``confirm_text`` is not the workspace's exact name, so a stray click cannot
            hide a running sprint from its team; or a hide-only area that holds data would
            go off without the server's own ``counts_as_of``, which proves the counts
            were shown.
    """
    changes = SwitchChanges(reason=(data.pop("capability_reason", "") or "").strip())
    confirm = data.pop("confirm_text", "") or ""
    echo = data.pop("counts_as_of", "") or ""
    for key, column in CAPABILITY_FIELDS.items():
        if column in data and bool(data[column]) != bool(getattr(workspace, column)):
            changes.values[key] = bool(data[column])
    turning_off = [key for key, enabled in changes.values.items() if not enabled]
    if "agile" in turning_off:
        from trueppm_api.apps.projects.models import Sprint, SprintState

        changes.active_sprints = Sprint.objects.filter(
            state=SprintState.ACTIVE, is_deleted=False
        ).count()
    changes.counts = area_data_counts(turning_off)
    unconfirmed = bool(changes.active_sprints) and confirm != workspace.name
    if unconfirmed or (changes.counts and not counts_echo_covers(echo, list(changes.counts))):
        raise SwitchOffUnconfirmed(changes.active_sprints, changes.counts)
    return changes


def apply_workspace_settings(
    serializer: WorkspaceSettingsSerializer,
    *,
    switches: SwitchChanges,
    actor: Any,
    audit_metadata: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Save a validated ``serializer`` with everything a settings change owes the install.

    The serializer's instance must come from :func:`lock_workspace_settings` in the same
    transaction. ``audit_metadata`` is merged into the ``SETTINGS_CHANGED`` row, for a
    caller that has to say how the change arrived.

    Returns:
        The people told that Agile is now hidden; empty unless it went off over an
        active sprint.
    """
    workspace = serializer.instance
    assert isinstance(workspace, Workspace)
    # The workspace calendar (or its override policy) is the root of the calendar
    # inheritance chain (ADR-0441): changing either re-points every project that
    # inherits up to the workspace, so capture the before-values to fan out a CPM
    # recompute only when they actually change (a no-op write must not recompute).
    old_calendar_id = workspace.calendar_id
    old_calendar_policy = workspace.calendar_override_policy
    # The methodology default and its override policy are the root of the
    # methodology chain (ADR-0107): under INHERIT the workspace value wins for
    # EVERY project, resolved on read, so no project row changes and nothing
    # else would tell those teams their tabs moved (#3292). Snapshot every
    # project's effective surface before the save mutates the instance.
    surface_before = (
        capture_workspace_surfaces(workspace)
        if {"methodology", "methodology_override_policy"} & set(serializer.validated_data)
        else None
    )
    # The client may send every field on the page, so what it sent is not what moved.
    # Compare each stored value across the save instead (#3297).
    sent = list(serializer.validated_data)
    before = {key: getattr(workspace, key) for key in sent}
    with transaction.atomic():
        serializer.save()
        for key, enabled in switches.values.items():
            services.record_audit_event(
                event_type=AuditEventType.CAPABILITY_CHANGED,
                actor=actor,
                target_type="workspace",
                target_label=f"Area: {key}",
                metadata={"key": key, "enabled": enabled, "reason": switches.reason},
            )
        notified: list[dict[str, Any]] = []
        if switches.values:
            if switches.values.get("agile") is False and switches.active_sprints:
                notified = services.notify_agile_hidden(actor)
            changed_areas = [{"key": k, "enabled": v} for k, v in switches.values.items()]
            dispatch_extension_signal(capabilities_changed, sender=Workspace, changes=changed_areas)
            project_ids = [
                str(pk)
                for pk in Project.objects.filter(is_deleted=False).values_list("pk", flat=True)
            ]
            transaction.on_commit(
                partial(_broadcast_capabilities_changed, project_ids, changed_areas)
            )
        if surface_before is not None:
            moved = notify_workspace_surface_changes(workspace, before=surface_before, actor=actor)
            if moved:
                transaction.on_commit(partial(_broadcast_projects_updated, moved))
    if (
        workspace.calendar_id != old_calendar_id
        or workspace.calendar_override_policy != old_calendar_policy
    ):
        from trueppm_api.apps.projects.views import _recalc_projects_for_workspace_calendar

        _recalc_projects_for_workspace_calendar(actor=actor)
    # Audit the change (ADR-0157). Record which settings changed, not their values,
    # which may be large or sensitive (e.g. branding blobs). ``fields_basis`` marks the
    # row as one that can support an attribution: rows written before it list whatever
    # the client sent. A save that set nothing leaves no row.
    changed = sorted(key for key in sent if getattr(workspace, key) != before[key])
    # Naming the stored methodology is a choice the first time only (#3430).
    if (
        "methodology" in sent
        and "methodology" not in changed
        and not services.workspace_methodology_recorded()
    ):
        changed = sorted([*changed, "methodology"])
    if changed:
        services.record_audit_event(
            event_type=AuditEventType.SETTINGS_CHANGED,
            actor=actor,
            target_type="workspace",
            target_label="Workspace settings",
            metadata={
                "fields": changed,
                "fields_basis": services.FIELDS_BASIS_CHANGED,
                **(audit_metadata or {}),
            },
        )
    return notified


def _broadcast_projects_updated(project_ids: list[str]) -> None:
    """Tell open clients each project's resolved preset moved (best-effort push).

    The notice says the team's views changed; a client that never hears
    ``project_updated`` would keep rendering the old surface and make it look wrong.
    """
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    for project_id in project_ids:
        broadcast_board_event(project_id, "project_updated", {"id": project_id})


def _broadcast_capabilities_changed(project_ids: list[str], changes: list[dict[str, Any]]) -> None:
    """Tell every open project board to re-read the area switches (ADR-1460).

    There is no workspace channel, so the event goes to each project's group.
    """
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    for project_id in project_ids:
        broadcast_board_event(project_id, "capability_changed", {"changes": changes})
