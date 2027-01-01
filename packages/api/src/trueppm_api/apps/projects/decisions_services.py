"""Decisions-view visibility gate + queryset helpers (ADR-0167, #748).

The Decisions view surfaces every task note flagged ``decision=True`` for a project,
optionally scoped to one sprint. Visibility is team-owned: by default the list is
readable by the team and the PM only; an *oversight reader* (a project member who is
not on the default team and is below Admin) sees it only once a project Admin opts in
via :class:`~trueppm_api.apps.projects.models.ProjectDecisionsPolicy`.

These helpers are pure (no view imports) so both the ``ProjectViewSet.decisions``
list action and the consent ``ProjectDecisionsPolicyView`` can share the gate without
an import cycle.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from django.db import transaction
from django.db.models import F, QuerySet

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.permissions import _membership_role
from trueppm_api.apps.projects.models import Project, ProjectDecisionsPolicy, TaskNote


def get_or_create_decisions_policy(project: Project) -> ProjectDecisionsPolicy:
    """Lazily materialize the project's decisions-visibility policy.

    Mirrors ``signal_privacy_services.get_or_create_policy`` — the row is created on
    first access so existing projects need no data migration. A fresh row carries the
    default-closed posture (``oversight_visible=False``).
    """
    policy, _ = ProjectDecisionsPolicy.objects.get_or_create(project=project)
    return policy


def set_oversight_visible(
    policy: ProjectDecisionsPolicy, oversight_visible: bool
) -> ProjectDecisionsPolicy:
    """Flip the team's oversight-visibility switch and notify live clients (#4283).

    Mirrors ``signal_privacy_services.set_signal_audience``'s layering: the write and
    its live-client broadcast live in the one chokepoint every writer of this field
    passes through, so a future caller can never persist the switch without
    broadcasting it — the defect this closes (``ProjectDecisionsPolicyView.patch``
    saved the policy with no broadcast anywhere in the write path). Plain ``save()``
    (not ``update_fields``) so ``VersionedModel`` bumps ``server_version`` and
    ``HistoricalRecords`` captures who flipped the switch.
    """
    policy.oversight_visible = oversight_visible
    policy.save()
    _emit_oversight_visible_changed(policy.project_id, oversight_visible)
    return policy


def _emit_oversight_visible_changed(project_id: Any, oversight_visible: bool) -> None:
    """Broadcast the oversight-visibility change on commit (#4283).

    Mirrors ``signal_privacy_services._emit_consent_changed``'s deferral: the write
    must commit before a peer's refetch could observe the new value, so the
    broadcast is deferred with ``transaction.on_commit()`` per project convention.
    """
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    project_id_str = str(project_id)

    def _broadcast() -> None:
        # #5098: ``decision_policy_changed`` is the grammar-conforming name. The plural
        # ``decisions_policy_changed`` shipped in 0.4, so it is dual-emitted for one
        # minor (0.5) in this same callback and removed in 0.6; clients handle both.
        # TODO(#5096): drop the plural alias emit below in 0.6.
        broadcast_board_event(
            project_id_str,
            "decision_policy_changed",
            {"id": project_id_str, "oversight_visible": oversight_visible},
        )
        broadcast_board_event(
            project_id_str,
            "decisions_policy_changed",
            {"id": project_id_str, "oversight_visible": oversight_visible},
        )

    transaction.on_commit(_broadcast)


def can_read_decisions(
    request: Any,
    project_id: Any,
    *,
    policy: ProjectDecisionsPolicy | None = None,
) -> bool:
    """Whether the requester may read the project's Decisions view (ADR-0167 §3).

    "Team + PM" = ``Role.MEMBER`` (Team Member) and above — the project's contributors and
    managers, who see the log by default. A requester below the Member band — a Viewer, or
    an Enterprise read-augmented/auditor role in the reserved 1–99 ordinal band (ADR-0072) —
    is the single-project stand-in for a PMO/oversight reader and is suppressed until the
    team opts in (``oversight_visible``).

    Role, not team membership, is the discriminator: every ``ProjectMembership`` mirrors
    onto the default team (teams/signals.py), so ``is_team_member`` cannot tell a
    read-only observer apart from a contributor — the Role ladder can. ``policy`` may be
    passed to avoid a second lookup; it is fetched lazily otherwise (read path, no row
    creation).
    """
    role = _membership_role(request, project_id)
    if role is None:
        return False
    if role >= Role.MEMBER:
        return True
    if policy is None:
        # Read path: do not create the row on a denied/allowed check. Absent row ⇒
        # default-closed, so a missing policy resolves to "not oversight-visible".
        oversight_visible = (
            ProjectDecisionsPolicy.objects.filter(project_id=project_id)
            .values_list("oversight_visible", flat=True)
            .first()
            or False
        )
    else:
        oversight_visible = policy.oversight_visible
    return bool(oversight_visible)


def decision_reader_ids(project_id: Any, user_ids: Iterable[Any]) -> set[Any]:
    """Which of ``user_ids`` pass :func:`can_read_decisions`, without a request.

    For a server-side sender about to put a decision's reason in front of someone who
    did not ask for it: the same rule (Team Member and up, or anyone in the project once
    the team opted in), so a notice can never show a reason the log would refuse.
    """
    roles = dict(
        ProjectMembership.objects.filter(
            project_id=project_id,
            user_id__in=list(user_ids),
            is_deleted=False,
            project__is_deleted=False,
        ).values_list("user_id", "role")
    )
    readers = {uid for uid, role in roles.items() if role >= Role.MEMBER}
    if (
        len(readers) < len(roles)
        and ProjectDecisionsPolicy.objects.filter(
            project_id=project_id, oversight_visible=True
        ).exists()
    ):
        return set(roles)
    return readers


def decision_notes_queryset(project_id: Any, sprint_id: str | None = None) -> QuerySet[TaskNote]:
    """Decision-flagged, non-deleted notes for a project, optionally one sprint.

    Ordered newest-sprint-first then newest-decision-first so the web client can group
    by sprint with the most recent sprint (and the backlog group, sprint null) leading.
    ``select_related`` pulls the task + sprint + author so the serializer renders the
    task/sprint context and the author mini without an N+1, and the project for the key
    in the task's qualified reference.
    """
    qs = TaskNote.objects.filter(
        task__project_id=project_id,
        task__is_deleted=False,
        is_deleted=False,
        decision=True,
    ).select_related("author", "task__project", "task__sprint")
    if sprint_id is not None:
        qs = qs.filter(task__sprint_id=sprint_id)
    # NULLS LAST on sprint start so the backlog (sprint-less) group trails the dated
    # sprints — Postgres sorts NULLs first under a bare DESC, so make it explicit;
    # -created_at orders decisions newest-first within each sprint.
    return qs.order_by(F("task__sprint__start_date").desc(nulls_last=True), "-created_at")
