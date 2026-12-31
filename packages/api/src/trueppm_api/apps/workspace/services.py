"""Service-layer helpers for the workspace app (ADR-0087).

Three multi-row transactions live here:

- :func:`reconcile_group_access` — the Group→project access **cascade**. It
  materializes, updates, and removes ``ProjectMembership`` rows so that every
  (group member × linked project) pair has the project ``Role`` the group
  confers. Reconciliation is idempotent and recomputed from scratch per affected
  pair, so it is safe to call after any group/member/link/role change.

- :func:`accept_invite` — atomically provisions (or links) a user account and
  creates the ``WorkspaceMembership`` from a token-bearing invite.

- :func:`create_invite` — issues a pending invite with a one-time token.

The owner-counting helpers back the last-owner guard: a workspace must never be
left without at least one active owner (explicit OWNER membership or an active
Django superuser).
"""

from __future__ import annotations

import hashlib
import logging
import secrets
import uuid
from typing import Any

from django.contrib.auth import get_user_model
from django.contrib.auth.password_validation import validate_password

# ``ValidationError`` here is Django's (used for the ownership-transfer guards and
# the password-policy check) — distinct from DRF's ValidationError raised in views.
from django.core.exceptions import ValidationError
from django.db import IntegrityError, transaction
from django.db.models import F
from django.db.models.functions import Upper
from django.utils import timezone

from trueppm_api.apps.access.models import ProjectMembership
from trueppm_api.apps.access.services import clear_revocation
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    ExportJobStatus,
    GroupMembership,
    GroupProject,
    InviteStatus,
    MemberStatus,
    OnboardingStage,
    OnboardingState,
    Workspace,
    WorkspaceExportJob,
    WorkspaceInvite,
    WorkspaceInviteLink,
    WorkspaceMembership,
    WorkspaceRole,
)
from trueppm_api.apps.workspace.signals import audit_event_created
from trueppm_api.core.extension_signals import dispatch_extension_signal

logger = logging.getLogger(__name__)

_PK = uuid.UUID | str


class InviteSenderUnauthorizedError(Exception):
    """Resend refused: the invite's sender no longer holds a role above the invited role (#4589)."""


class InviteAlreadyPendingError(Exception):
    """Resend refused: reviving this failed invite would leave two pending for one address."""


_AMBIGUOUS_INVITE_EMAIL_MESSAGE = (
    "More than one account uses this invitation's email address, so it cannot be "
    "accepted automatically. Ask a workspace admin to resolve the duplicate accounts."
)


class InviteError(Exception):
    """Raised when an invite cannot be accepted (invalid/expired token, etc.).

    The message is deliberately generic for token failures to avoid leaking
    whether a given token exists (enumeration).
    """


# Deliberately generic so an invalid/expired/consumed token never reveals whether
# a given token exists (enumeration). Shared by every failure path in the accept
# flow so the three sites cannot drift apart (S1192).
_INVALID_INVITE_MESSAGE = "This invitation link is invalid or has expired."


# ---------------------------------------------------------------------------
# Owner counting / last-owner guard
# ---------------------------------------------------------------------------


def workspace_owner_user_ids(exclude_user_id: _PK | None = None) -> set[Any]:
    """Return the set of user ids that currently hold workspace-owner authority.

    An owner is an active explicit OWNER ``WorkspaceMembership`` **or** an active
    Django superuser with no explicit (overriding) membership row. ``exclude_user_id``
    drops a candidate so callers can ask "who would remain if I changed this user?".
    """
    User = get_user_model()
    owners: set[Any] = set(
        WorkspaceMembership.objects.filter(
            role=WorkspaceRole.OWNER,
            status=MemberStatus.ACTIVE,
            is_deleted=False,
        ).values_list("user_id", flat=True)
    )
    # Active superusers are implicit owners unless an explicit row overrides them
    # (that row's role is already reflected above if it is OWNER).
    explicit_ids = set(
        WorkspaceMembership.objects.filter(is_deleted=False).values_list("user_id", flat=True)
    )
    for uid in User.objects.filter(is_superuser=True, is_active=True).values_list("id", flat=True):
        if uid not in explicit_ids:
            owners.add(uid)
    if exclude_user_id is not None:
        owners.discard(exclude_user_id)
    return owners


def would_strand_workspace(user_id: _PK) -> bool:
    """True if removing/demoting ``user_id`` would leave the workspace ownerless."""
    return len(workspace_owner_user_ids(exclude_user_id=user_id)) == 0


# ---------------------------------------------------------------------------
# Operational audit log (ADR-0157, #859)
# ---------------------------------------------------------------------------


def _actor_label(actor: Any) -> str:
    """Human-readable display for an audit actor, captured at event time.

    Denormalized onto the row so the log stays readable after the user is deleted
    (the ``actor`` FK then resolves to NULL). Prefers a full name, then email,
    then username; an absent actor (system action) yields an empty string.
    """
    if actor is None or not getattr(actor, "pk", None):
        return ""
    full_name = ""
    get_full_name = getattr(actor, "get_full_name", None)
    if callable(get_full_name):
        full_name = (get_full_name() or "").strip()
    label = full_name or getattr(actor, "email", "") or actor.get_username()
    return label[:255]


def record_audit_event(
    *,
    event_type: str,
    actor: Any,
    target_type: str = "",
    target_id: Any = None,
    target_label: str = "",
    metadata: dict[str, Any] | None = None,
) -> AuditEvent:
    """Write one operational ``AuditEvent`` and fan it out to enterprise receivers.

    The single choke point for the OSS audit log (ADR-0157): every emission site
    calls this rather than ``AuditEvent.objects.create`` directly. The row is
    written synchronously inside the caller's transaction (so it rolls back with a
    failed action — the log never claims an action that did not happen), and the
    ``audit_event_created`` signal is fired from ``transaction.on_commit`` via
    ``dispatch_extension_signal`` so a raising enterprise receiver is contained
    and logged, and can never break the OSS write path. OSS itself connects no
    receiver.
    """
    event = AuditEvent.objects.create(
        actor=actor if (actor is not None and getattr(actor, "pk", None)) else None,
        actor_label=_actor_label(actor),
        event_type=event_type,
        target_type=target_type,
        target_id=target_id,
        target_label=(target_label or "")[:512],
        metadata=metadata or {},
    )
    transaction.on_commit(
        lambda: dispatch_extension_signal(
            audit_event_created,
            sender=AuditEvent,
            audit_event=event,
            audit_event_id=str(event.pk),
        )
    )
    return event


#: ``metadata["fields_basis"]`` on a ``SETTINGS_CHANGED`` row whose ``fields`` lists what
#: changed (and a methodology first named at its stored value, #3430). A row without it
#: lists what the client sent and proves no change (#3297).
FIELDS_BASIS_CHANGED = "changed"


def _newest_methodology_row() -> AuditEvent | None:
    """The newest settings row naming the methodology, whatever its basis."""
    return (
        AuditEvent.objects.filter(
            event_type=AuditEventType.SETTINGS_CHANGED,
            metadata__fields__contains=["methodology"],
        )
        .order_by("-created_at")
        .first()
    )


def workspace_methodology_recorded() -> bool:
    """Whether a row already says who set the default methodology, and when (#3430).

    Decides if a save that repeats the stored value is recorded: the first one is, and
    a later one must not take the attribution over.
    """
    row = _newest_methodology_row()
    return row is not None and row.metadata.get("fields_basis") == FIELDS_BASIS_CHANGED


def workspace_methodology_provenance(*, show_actor: bool) -> dict[str, Any]:
    """Who last set the workspace default methodology, for the provenance line (ADR-1721).

    ``set_at`` is left out when the newest row naming the field predates ``fields_basis``:
    that row says only that a page holding the field was saved, so neither a name nor
    "never" can be claimed from it. There is no ``created_at``, which the workspace does
    not record.
    """
    row = _newest_methodology_row()
    if row is None:
        return {"set_at": None, "set_by": None}
    if row.metadata.get("fields_basis") != FIELDS_BASIS_CHANGED:
        return {}
    # The audit row keeps the token owner as actor. This line names only a person who
    # was signed in (ADR-1721).
    named = show_actor and not row.metadata.get("via_api_token")
    return {
        "set_at": row.created_at,
        "set_by": (row.actor_label or None) if named else None,
    }


# ---------------------------------------------------------------------------
# Lifecycle: transfer ownership / export / delete (ADR-0174, #641)
# ---------------------------------------------------------------------------


# One body for every "this user cannot be the new owner" refusal — unknown id,
# non-member, deactivated member — so the endpoint is not an existence oracle over
# the integer user-id space (#4575, #4596).
WORKSPACE_OWNER_NOT_MEMBER_DETAIL = "The new owner must be an active workspace member."


def transfer_workspace_ownership(*, new_owner: Any, actor: Any) -> WorkspaceMembership:
    """Atomically promote a workspace member to OWNER, demote the actor to ADMIN.

    Mirrors :func:`access.services.transfer_project_ownership`. The target must
    already be an **active** workspace member — requiring an explicit membership
    forces an invite step and keeps a clean "joined → promoted" audit sequence.

    The actor's explicit OWNER row (if any) is demoted to ADMIN. If the actor is
    an *implicit* owner (an active superuser with no explicit row), nothing is
    demoted — there is no row to change and the superuser bootstrap is intentional.
    Promoting the target always leaves at least one owner, so this never strands
    the workspace.

    Args:
        new_owner: The user who will become OWNER.
        actor: The current owner initiating the transfer.

    Returns:
        The new owner's ``WorkspaceMembership`` row.

    Raises:
        ValidationError: if ``new_owner`` is the actor, or has no active membership.
    """
    if new_owner.pk == actor.pk:
        raise ValidationError("You already own this workspace.")

    # Defense in depth — the view gates with ``IsWorkspaceOwner``, but the service
    # is reusable (management commands, signals, future endpoints). Without this an
    # actor who is not actually an owner would promote the target while no one is
    # demoted, minting an extra owner. Assert authority before any state change.
    if actor.pk not in workspace_owner_user_ids():
        raise ValidationError("Only an existing workspace Owner can transfer ownership.")

    with transaction.atomic():
        try:
            target = WorkspaceMembership.objects.select_for_update().get(
                user=new_owner,
                is_deleted=False,
            )
        except WorkspaceMembership.DoesNotExist as exc:
            raise ValidationError(WORKSPACE_OWNER_NOT_MEMBER_DETAIL) from exc
        # A deactivated account (``User.is_active=False``) can still hold an ACTIVE
        # membership row; it cannot sign in, so it gets the same refusal as an
        # unknown id rather than an ownerless-in-practice workspace (#4596).
        if target.status == MemberStatus.DEACTIVATED or not new_owner.is_active:
            raise ValidationError(WORKSPACE_OWNER_NOT_MEMBER_DETAIL)

        # Promote the target first so the workspace is never momentarily ownerless.
        if target.role != WorkspaceRole.OWNER:
            target.role = WorkspaceRole.OWNER
            target.role_changed_at = timezone.now()
            target.save(update_fields=["role", "role_changed_at"])

        # Demote the actor's explicit OWNER row, if they have one.
        actor_row = (
            WorkspaceMembership.objects.select_for_update()
            .filter(user=actor, is_deleted=False)
            .first()
        )
        if actor_row is not None and actor_row.role == WorkspaceRole.OWNER:
            actor_row.role = WorkspaceRole.ADMIN
            actor_row.role_changed_at = timezone.now()
            actor_row.save(update_fields=["role", "role_changed_at"])
            # The demoted Owner can no longer vouch for invites at Admin or above.
            from trueppm_api.apps.access.services import revoke_pending_workspace_invites

            revoke_pending_workspace_invites(actor, actor=actor, min_role=WorkspaceRole.ADMIN)

        # Audit inside the same transaction so the row rolls back with a failed
        # transfer. target_id is left null — a User PK is an int, not a UUID — and
        # the new owner's id is carried in metadata instead (ADR-0157).
        record_audit_event(
            event_type=AuditEventType.OWNERSHIP_TRANSFERRED,
            actor=actor,
            target_type="member",
            target_label=_actor_label(new_owner),
            metadata={"new_owner_user_id": new_owner.pk},
        )

    return target


def enqueue_workspace_export(*, requested_by: Any) -> WorkspaceExportJob:
    """Create an export job row and best-effort dispatch the Celery task (ADR-0174).

    Follows the transactional-outbox convention (ADR-0080): the row commits with
    the request; ``.delay()`` is attempted in ``transaction.on_commit`` and broker
    errors are swallowed because ``drain_workspace_exports`` re-dispatches stuck
    ``pending`` rows. ``.delay()`` is only ever called from here and the drain.

    De-dupes in-flight work: a full-workspace archive is expensive, so if an export
    is already ``pending``/``running`` the existing job is returned rather than
    queuing a second build (also bounds an owner triggering repeated exports).
    """
    existing = WorkspaceExportJob.objects.filter(
        status__in=[ExportJobStatus.PENDING, ExportJobStatus.RUNNING]
    ).first()
    if existing is not None:
        return existing

    job = WorkspaceExportJob.objects.create(requested_by=requested_by)

    # Audit only the path that actually queues a new export — the dedupe branch
    # above returns an in-flight job without minting work, so it is not an event.
    record_audit_event(
        event_type=AuditEventType.EXPORT_TRIGGERED,
        actor=requested_by,
        target_type="workspace_export",
        target_id=job.id,
        target_label="Workspace export",
    )

    def _dispatch() -> None:
        from trueppm_api.apps.workspace.tasks import run_workspace_export

        try:
            run_workspace_export.delay(str(job.id))
        except Exception:  # pragma: no cover - broker-down path, drain recovers
            logger.warning(
                "broker unavailable; drain_workspace_exports will pick up export %s", job.id
            )

    transaction.on_commit(_dispatch)
    return job


class OnboardingTransitionError(Exception):
    """A refused onboarding move; ``code`` is the stable wire code."""

    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail


# The server owns this table: the client asks for a target and
# never decides what is reachable. Nothing leaves ``completed``.
_ONBOARDING_TRANSITIONS: dict[str, frozenset[str]] = {
    OnboardingState.PENDING: frozenset({OnboardingState.DISMISSED, OnboardingState.COMPLETED}),
    OnboardingState.DISMISSED: frozenset({OnboardingState.PENDING}),
    OnboardingState.COMPLETED: frozenset(),
}


def set_onboarding_state(*, target: str, actor: Any) -> Workspace:
    """Move first-run setup to ``target``, idempotently.

    The row is locked for the read-check-write so two admins finishing at once record
    one ``onboarding_completed_at`` and one audit event. Repeating a transition
    returns the stored row untouched; the completion timestamp is set on the first
    move to ``completed`` and never overwritten. Raises ``OnboardingTransitionError``
    for a move the table does not allow.
    """
    Workspace.load()
    with transaction.atomic():
        workspace = Workspace.objects.select_for_update().get(singleton_key=1)
        current = workspace.onboarding_state
        if target == current:
            return workspace
        if current == OnboardingState.COMPLETED:
            raise OnboardingTransitionError(
                "onboarding_completed", "Setup is already completed and cannot be changed."
            )
        if target not in _ONBOARDING_TRANSITIONS[current]:
            raise OnboardingTransitionError(
                "onboarding_invalid_transition",
                f"Setup cannot move from {current} to {target}.",
            )
        workspace.onboarding_state = target
        fields = ["onboarding_state", "updated_at"]
        if target == OnboardingState.COMPLETED and workspace.onboarding_completed_at is None:
            workspace.onboarding_completed_at = timezone.now()
            fields.append("onboarding_completed_at")
        workspace.save(update_fields=fields)
        # Only the two outcomes are audited; stage moves are not.
        if target in (OnboardingState.DISMISSED, OnboardingState.COMPLETED):
            record_audit_event(
                event_type=AuditEventType.SETTINGS_CHANGED,
                actor=actor,
                target_type="workspace",
                target_label="Workspace onboarding",
                metadata={"fields": ["onboarding_state"], "onboarding_state": target},
            )
    return workspace


def set_onboarding_stage(*, stage: str) -> Workspace:
    """Record which stage the admin is on; only while setup is ``pending``."""
    Workspace.load()
    with transaction.atomic():
        workspace = Workspace.objects.select_for_update().get(singleton_key=1)
        if workspace.onboarding_state == OnboardingState.COMPLETED:
            raise OnboardingTransitionError(
                "onboarding_completed", "Setup is already completed and cannot be changed."
            )
        if workspace.onboarding_state != OnboardingState.PENDING:
            raise OnboardingTransitionError(
                "onboarding_invalid_transition", "Resume setup before changing its stage."
            )
        if workspace.onboarding_stage != stage:
            workspace.onboarding_stage = OnboardingStage(stage)
            workspace.save(update_fields=["onboarding_stage", "updated_at"])
    return workspace


def mark_onboarding_completed() -> None:
    """Mark setup completed without an actor (the demo seed path)."""
    workspace = Workspace.load()
    if workspace.onboarding_state != OnboardingState.COMPLETED:
        workspace.onboarding_state = OnboardingState.COMPLETED
        if workspace.onboarding_completed_at is None:
            workspace.onboarding_completed_at = timezone.now()
        workspace.save(update_fields=["onboarding_state", "onboarding_completed_at", "updated_at"])


def purge_workspace() -> None:
    """Hard-delete every workspace-scoped row and the singleton itself (ADR-0174).

    Because ``Workspace.load()`` re-materializes the singleton on next access,
    deleting the row is a factory reset: the next request gets a fresh default
    workspace. Deletes run in FK-safe order in one transaction — ``PROTECT``
    membership rows (project/program) and ``Project``-referenced ``Calendar`` rows
    must be removed before their referents, so a naive ``Workspace.delete()``
    cascade is not enough.
    """
    # Imported lazily: this is the only place the workspace service reaches across
    # into the projects/access/resources models, and doing it at module load would
    # widen the import graph for every workspace request.
    from trueppm_api.apps.access.models import ProgramMembership
    from trueppm_api.apps.projects.models import Calendar, Program, Project
    from trueppm_api.apps.resources.models import Resource, Skill

    with transaction.atomic():
        # Group access cascade first (GroupProject/GroupMembership → Group).
        GroupProject.objects.all().delete()
        GroupMembership.objects.all().delete()
        from trueppm_api.apps.workspace.models import Group

        Group.objects.all().delete()
        WorkspaceInvite.objects.all().delete()
        WorkspaceMembership.objects.all().delete()
        # Accounts survive the reset; their Rate editor grants must not (ADR-1462).
        from trueppm_api.apps.access.models import RateEditorGrant
        from trueppm_api.apps.access.services import (
            lock_projects_for_delete,
            revoke_rate_editor_grant,
        )

        for grant in RateEditorGrant.objects.select_related("user"):
            revoke_rate_editor_grant(grant.user)
        # Lock every project, as hard_delete_projects does, so a concurrent writer
        # pinning a project waits for the reset (#5257). GroupProject rows are
        # already gone above; the lock precedes the project-scoped deletes below,
        # and Project.objects.all().delete()'s cascade revisits every remaining
        # child in a fresh READ COMMITTED snapshot taken after the lock.
        lock_projects_for_delete(Project.objects.all())
        # PROTECT memberships must precede their parents.
        ProjectMembership.objects.all().delete()
        ProgramMembership.objects.all().delete()
        # Programs and program memberships go without a tombstone, so every
        # client holding them would keep them through any later program pull.
        # Raising the program pull's floor in this transaction makes those pulls
        # answer resync_required instead (#2474). Project pulls need no floor:
        # their projects are gone, and the pull 404s.
        from trueppm_api.apps.sync.sequence import raise_program_tombstone_floor

        raise_program_tombstone_floor()
        # Projects cascade tasks/deps/baselines/sprints/risks/attachments/etc.
        Project.objects.all().delete()
        Program.objects.all().delete()
        # Workspace-global flat tables (no project/workspace FK).
        Resource.objects.all().delete()
        Skill.objects.all().delete()
        # Calendars are PROTECT-referenced by Project; safe now projects are gone.
        Calendar.objects.all().delete()
        WorkspaceExportJob.objects.all().delete()
        Workspace.objects.all().delete()


# ---------------------------------------------------------------------------
# Group → project access cascade (ADR-0087 §5)
# ---------------------------------------------------------------------------


def _build_confer_map(
    user_ids: set[Any], project_ids: set[Any]
) -> dict[tuple[Any, Any], tuple[int, Any]]:
    """Bulk-compute the conferred project ``Role`` per (user, project) pair.

    Returns ``{(user_id, project_id): (role, source_group_id)}`` for the highest
    role any active group the user belongs to confers on that project. Replaces a
    per-pair query with two bulk reads (GroupProject + GroupMembership), so a
    cascade over M members × P projects costs O(1) queries, not O(M·P).
    """
    gp_rows = list(
        GroupProject.objects.filter(
            project_id__in=project_ids, group__is_deleted=False
        ).values_list("project_id", "group_id", "role")
    )
    involved_group_ids = {gid for _, gid, _ in gp_rows}
    members_by_group: dict[Any, set[Any]] = {}
    for gid, uid in GroupMembership.objects.filter(
        group_id__in=involved_group_ids, is_deleted=False, user_id__in=user_ids
    ).values_list("group_id", "user_id"):
        members_by_group.setdefault(gid, set()).add(uid)

    confer: dict[tuple[Any, Any], tuple[int, Any]] = {}
    for project_id, gid, role in gp_rows:
        for uid in members_by_group.get(gid, ()):
            key = (uid, project_id)
            current = confer.get(key)
            if current is None or role > current[0]:
                confer[key] = (int(role), gid)
    return confer


def _sync_existing_membership(
    existing: ProjectMembership,
    confer_role: int,
    src_group_id: Any,
    now: Any,
    user_id: Any,
    project_id: Any,
    events: list[tuple[Any, str, dict[str, Any]]],
) -> None:
    """Role-sync an existing *active* group-derived row to the conferred role.

    Only broadcasts ``member_role_changed`` when the role actually moved — a pure
    source_group reattribution (e.g. one of two overlapping groups removed, role
    unchanged) is invisible to board consumers.
    """
    changed: list[str] = []
    role_changed = existing.role != confer_role
    if role_changed:
        existing.role = confer_role
        existing.role_changed_at = now
        changed += ["role", "role_changed_at"]
    if existing.source_group_id != src_group_id:
        existing.source_group_id = src_group_id
        changed.append("source_group")
    if not changed:
        return
    existing.save(update_fields=changed)
    if role_changed:
        events.append(
            (
                project_id,
                "member_role_changed",
                {
                    "id": str(existing.pk),
                    "membership_id": str(existing.pk),
                    "user_id": str(user_id),
                    "role": existing.role,
                },
            )
        )


def _reconcile_pair(
    user_id: Any,
    project_id: Any,
    confer_entry: tuple[int, Any] | None,
    existing: ProjectMembership | None,
    now: Any,
    events: list[tuple[Any, str, dict[str, Any]]],
) -> None:
    """Reconcile one (user, project) pair from pre-fetched confer + existing data.

    A direct membership (``source_group IS NULL``) always wins and is never
    touched. Otherwise the group-derived row is created, role-synced, resurrected,
    or removed to match the conferred role. Board events are appended to ``events``.
    """
    confer_role, src_group_id = confer_entry if confer_entry is not None else (None, None)

    # Direct grant wins — group reconciliation must not alter or revoke it.
    if existing is not None and not existing.is_deleted and existing.source_group_id is None:
        return

    if confer_role is None:
        if (
            existing is not None
            and not existing.is_deleted
            and existing.source_group_id is not None
        ):
            existing.soft_delete()
            events.append(
                (
                    project_id,
                    "member_removed",
                    {
                        "id": str(existing.pk),
                        "membership_id": str(existing.pk),
                        "user_id": str(user_id),
                    },
                )
            )
        return

    if existing is None:
        pm = ProjectMembership.objects.create(
            project_id=project_id,
            user_id=user_id,
            role=confer_role,
            source_group_id=src_group_id,
        )
        events.append(
            (
                project_id,
                "member_added",
                {
                    "id": str(pm.pk),
                    "membership_id": str(pm.pk),
                    "user_id": str(user_id),
                    "role": confer_role,
                },
            )
        )
    elif existing.is_deleted:
        # Resurrect a previously-removed row as group-derived (the unique constraint on
        # (project, user) means we cannot insert a second row).
        clear_revocation(existing)
        existing.role = confer_role
        existing.source_group_id = src_group_id
        existing.role_changed_at = now
        existing.save()
        events.append(
            (
                project_id,
                "member_added",
                {
                    "id": str(existing.pk),
                    "membership_id": str(existing.pk),
                    "user_id": str(user_id),
                    "role": confer_role,
                },
            )
        )
    else:
        _sync_existing_membership(
            existing, confer_role, src_group_id, now, user_id, project_id, events
        )


@transaction.atomic
def reconcile_group_access(group_id: Any) -> None:
    """Reconcile all affected (member × project) pairs for a group.

    Considers the union of the group's current desired pairs (active members ×
    linked projects) and any pair still attributed to this group in
    ``ProjectMembership.source_group`` (so removals are caught when a member or
    project link is dropped, or the group is soft-deleted). Reconciliation is
    global across groups (overlaps resolve to the highest conferred role) and is
    driven by bulk reads — three queries regardless of group size.
    """
    member_ids = list(
        GroupMembership.objects.filter(group_id=group_id, is_deleted=False).values_list(
            "user_id", flat=True
        )
    )
    project_ids = list(
        GroupProject.objects.filter(group_id=group_id).values_list("project_id", flat=True)
    )
    desired = {(u, p) for u in member_ids for p in project_ids}
    attributed = set(
        ProjectMembership.objects.filter(source_group_id=group_id, is_deleted=False).values_list(
            "user_id", "project_id"
        )
    )
    pairs = desired | attributed
    if not pairs:
        return

    user_ids = {u for u, _ in pairs}
    proj_ids = {p for _, p in pairs}
    confer = _build_confer_map(user_ids, proj_ids)
    # Lock the candidate membership rows once (one query), then reconcile in memory.
    # order_by("pk"): access.views' `create` / `partial_update` lock ProjectMembership
    # rows in ascending-pk order to avoid deadlocking against each other on a
    # reversed actor/target pair (#3438) — this bulk lock joins the same
    # convention rather than leaving Postgres to pick its own row order.
    existing = {
        (m.user_id, m.project_id): m
        for m in ProjectMembership.objects.select_for_update()
        .filter(user_id__in=user_ids, project_id__in=proj_ids)
        .order_by("pk")
    }

    now = timezone.now()
    events: list[tuple[Any, str, dict[str, Any]]] = []
    for user_id, project_id in pairs:
        _reconcile_pair(
            user_id,
            project_id,
            confer.get((user_id, project_id)),
            existing.get((user_id, project_id)),
            now,
            events,
        )
    _broadcast_membership_events(events)


def _broadcast_membership_events(events: list[tuple[Any, str, dict[str, Any]]]) -> None:
    """Defer best-effort board broadcasts for each cascade-affected project."""
    if not events:
        return

    def _send() -> None:
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        for project_id, event_type, payload in events:
            broadcast_board_event(str(project_id), event_type, payload)

    transaction.on_commit(_send)


# ---------------------------------------------------------------------------
# Invites
# ---------------------------------------------------------------------------


def create_invite(
    *,
    workspace: Workspace,
    email: str,
    role: int,
    invited_by: Any,
) -> WorkspaceInvite:
    """Create a pending invite with a one-time token and queue its email.

    The raw token is generated here, hashed for the durable credential, and kept
    in ``email_token`` only until the drain sends the link (ADR-0087 §4).

    The drain is nudged from ``on_commit`` so the email leaves in seconds rather
    than on the next Beat tick (#4191). The nudge is only a latency optimization:
    the row is the durable record and the periodic drain still sends it if the
    broker drops the nudge. Deferring to commit means a rolled-back create never
    enqueues anything, and the drain — the only sender — is lock-serialized, so the
    nudge cannot cause a second send.
    """
    raw_token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(raw_token.encode()).hexdigest()
    invite = WorkspaceInvite.objects.create(
        workspace=workspace,
        email=email,
        role=role,
        token_hash=token_hash,
        email_token=raw_token,
        invited_by=invited_by,
        expires_at=WorkspaceInvite.default_expiry(),
        email_pending=True,
    )
    # Registered after the INSERT: outside an atomic block on_commit runs at once,
    # and the nudged drain must be able to see the row.
    transaction.on_commit(drain_invite_emails_soon)
    return invite


def lock_workspace_for_invites() -> Workspace:
    """Take the workspace row lock that serializes every invite-creation path.

    The pending-invite index is a plain index, so the "no pending invite for this
    address" check is only race-free if the check and the insert run under one lock
    shared by the bulk, single, link-redemption and resend paths. Call this inside
    the caller's transaction, before the pending read and before locking any invite
    or invite-link row: the workspace row is always the FIRST lock. That order is
    load-bearing, because ``issue_invite_link`` holds this lock and then row-locks
    every unrevoked link through its revoke UPDATE, so a path that locked a link and
    then waited here would deadlock against it.
    """
    workspace = Workspace.load()
    return Workspace.objects.select_for_update().get(pk=workspace.pk)


class BulkInviteOutcome:
    """Per-row result of :func:`bulk_create_invites` (#1410)."""

    INVITED = "invited"
    ALREADY_PENDING = "already_pending"
    ALREADY_MEMBER = "already_member"


def bulk_create_invites(
    *, rows: list[tuple[str, int]], invited_by: Any
) -> list[tuple[str, str, WorkspaceInvite | None]]:
    """Invite several addresses at once, idempotent per address (#1410).

    ``rows`` is already de-duplicated case-insensitively and role-checked by the
    caller. An address that already belongs to an active account, or already has a
    pending invite, is reported rather than refused, so re-submitting the same list
    (a double click, a retried request, the setup step revisited) changes nothing
    and mails nobody twice. Existing accounts and pending invites are each resolved
    in ONE query on ``UPPER(email)``, the expression both tables index, so the cost
    is two reads plus one insert per new invite whatever the row count.

    Returns ``(email, outcome, invite)`` per row, in request order.
    """
    User = get_user_model()
    wanted = [email.upper() for email, _ in rows]
    results: list[tuple[str, str, WorkspaceInvite | None]] = []
    with transaction.atomic():
        # Serialize bulk creation on the workspace singleton BEFORE the pending
        # check: index 0033 is a plain index, so without this two concurrent
        # identical POSTs both read "no pending invite" and each insert + mail one.
        workspace = lock_workspace_for_invites()
        members = set(
            User.objects.annotate(_email=Upper("email"))
            .filter(_email__in=wanted, is_active=True)
            .values_list("_email", flat=True)
        )
        pending = set(
            WorkspaceInvite.objects.annotate(_email=Upper("email"))
            .filter(_email__in=wanted, status=InviteStatus.PENDING)
            .values_list("_email", flat=True)
        )
        for email, role in rows:
            key = email.upper()
            if key in members:
                results.append((email, BulkInviteOutcome.ALREADY_MEMBER, None))
                continue
            if key in pending:
                results.append((email, BulkInviteOutcome.ALREADY_PENDING, None))
                continue
            invite = create_invite(
                workspace=workspace, email=email, role=role, invited_by=invited_by
            )
            record_audit_event(
                event_type=AuditEventType.INVITE_SENT,
                actor=invited_by,
                target_type="invite",
                target_id=invite.pk,
                target_label=invite.email,
                metadata={"role": WorkspaceRole(invite.role).label, "source": "bulk"},
            )
            results.append((email, BulkInviteOutcome.INVITED, invite))
    return results


# A link failure says nothing about WHY (revoked, expired, used up, issuer
# demoted), for the same enumeration reason as _INVALID_INVITE_MESSAGE.
_INVALID_INVITE_LINK_MESSAGE = "This invite link is invalid or has expired."


def _hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def live_invite_link() -> WorkspaceInviteLink | None:
    """The one unrevoked, unexpired link, if any (it may be used up)."""
    return (
        WorkspaceInviteLink.objects.filter(revoked_at__isnull=True, expires_at__gt=timezone.now())
        .order_by("-created_at")
        .first()
    )


def issue_invite_link(*, created_by: Any) -> tuple[WorkspaceInviteLink, str]:
    """Mint a fresh shareable link, revoking any previous one (#1410).

    Only one link is live at a time, so issuing is also how an admin kills a link
    that leaked. Returns the row and the raw token; the token is shown to the admin
    once and never stored (only its SHA-256 is), and must never be logged.
    """
    workspace = Workspace.load()
    with transaction.atomic():
        # Serialize issuers on the singleton row. Without it two concurrent POSTs
        # each revoke the links they can see, neither sees the other's uncommitted
        # row, and both commit a live link: "one live link" would quietly fail.
        Workspace.objects.select_for_update().get(pk=workspace.pk)
        revoke_invite_links(actor=created_by)
        raw = secrets.token_urlsafe(32)
        link = WorkspaceInviteLink.objects.create(
            workspace=workspace,
            token_hash=_hash_token(raw),
            created_by=created_by,
            expires_at=WorkspaceInviteLink.default_expiry(),
        )
        record_audit_event(
            event_type=AuditEventType.INVITE_LINK_CREATED,
            actor=created_by,
            target_type="invite_link",
            target_id=link.pk,
            metadata={
                "role": WorkspaceRole.MEMBER.label,
                "expires_at": link.expires_at.isoformat(),
                "max_redemptions": link.max_redemptions,
            },
        )
    return link, raw


def revoke_invite_links(*, actor: Any) -> int:
    """Revoke every unrevoked link; one ``INVITE_LINK_REVOKED`` row per link."""
    ids = list(
        WorkspaceInviteLink.objects.filter(revoked_at__isnull=True).values_list("pk", flat=True)
    )
    if ids:
        WorkspaceInviteLink.objects.filter(pk__in=ids).update(revoked_at=timezone.now())
    for link_id in ids:
        record_audit_event(
            event_type=AuditEventType.INVITE_LINK_REVOKED,
            actor=actor,
            target_type="invite_link",
            target_id=link_id,
        )
    return len(ids)


def invite_link_is_redeemable(link: WorkspaceInviteLink | None) -> bool:
    """Whether redeeming ``link`` would succeed right now.

    The one predicate both redemption and the admin's ``active`` read use, so the
    settings page never reports a link live that a visitor would be refused on
    (an issuer who lost Admin, for one, kills the link without revoking the row).
    """
    return link is not None and link.is_live and _link_issuer_still_authorized(link)


def _link_issuer_still_authorized(link: WorkspaceInviteLink) -> bool:
    """The link vouches with its issuer's authority, so it dies with that authority."""
    from trueppm_api.apps.workspace.permissions import workspace_role_for_user

    issuer = link.created_by
    if issuer is None or not issuer.is_active:
        return False
    role = workspace_role_for_user(issuer)
    return role is not None and role >= WorkspaceRole.ADMIN


def redeem_invite_link(*, token: str, email: str) -> None:
    """Turn a shareable-link visit into an ordinary email-bound Member invite (#1410).

    The link never provisions anything itself: it only causes ``create_invite`` for
    ``email`` at Member, issued in the link creator's name, and the visitor proves
    the address by following the emailed accept link. That keeps "the email is
    fixed by the invite, never user-chosen" true for every account this server
    creates, so a leaked link cannot pre-register someone else's address ahead of
    their SSO login.

    Returns silently, without mailing anyone and without spending a redemption,
    when the address already has an active account or a pending invite: the
    response must not tell a link-holder which addresses exist. Response *time* must
    not either (#5305), so that path runs the same reads and writes inside a
    savepoint it rolls back, and publishes the same drain nudge.

    Raises:
        InviteError: unknown, revoked, expired or used-up link, or an issuer who is
            no longer an active workspace Admin. One message for all of them.
    """
    token_hash = _hash_token(token)
    with transaction.atomic():
        # Unlocked screen first, so an unknown or dead token never queues on the
        # workspace row every invite writer shares. Nothing is decided by it: the
        # locked re-read below is the check that counts.
        candidate = (
            WorkspaceInviteLink.objects.select_related("created_by")
            .filter(token_hash=token_hash)
            .first()
        )
        if candidate is None or not invite_link_is_redeemable(candidate):
            raise InviteError(_INVALID_INVITE_LINK_MESSAGE)
        # Workspace THEN link, the order ``issue_invite_link`` takes them in (its
        # revoke UPDATE row-locks every unrevoked link, this one included). Locking
        # the link first would deadlock against a concurrent issue.
        lock_workspace_for_invites()
        link = (
            WorkspaceInviteLink.objects.select_for_update(of=("self",))
            .select_related("created_by")
            .filter(pk=candidate.pk)
            .first()
        )
        # Re-checked under the lock: a concurrent issue may have revoked it, or a
        # concurrent redemption spent the last use, while we waited.
        if link is None or not invite_link_is_redeemable(link):
            raise InviteError(_INVALID_INVITE_LINK_MESSAGE)
        User = get_user_model()
        # Both reads always run: short-circuiting would be a timing signal of its own.
        has_account = User.objects.filter(email__iexact=email, is_active=True).exists()
        has_invite = WorkspaceInvite.objects.filter(
            email__iexact=email, status=InviteStatus.PENDING
        ).exists()
        known = has_account or has_invite
        with transaction.atomic():
            _issue_link_invite(link, email)
            if known:
                # Discards the rows AND the on_commit callbacks registered above, so
                # nothing is sent, spent, audited or dispatched to receivers.
                transaction.set_rollback(True)
        if known:
            # The real path nudges the drain (from create_invite), a broker round
            # trip inside the request. With nothing new queued the drain is a no-op.
            # on-commit-ok: timing decoy with no work behind it, so nothing to lose (#5305)
            transaction.on_commit(drain_invite_emails_soon)


def _issue_link_invite(link: WorkspaceInviteLink, email: str) -> None:
    """The writes one link redemption makes: invite, use count and audit row."""
    invite = create_invite(
        workspace=link.workspace,
        email=email,
        role=WorkspaceRole.MEMBER,
        invited_by=link.created_by,
    )
    WorkspaceInviteLink.objects.filter(pk=link.pk).update(
        redemption_count=F("redemption_count") + 1
    )
    record_audit_event(
        event_type=AuditEventType.INVITE_SENT,
        actor=link.created_by,
        target_type="invite",
        target_id=invite.pk,
        target_label=invite.email,
        metadata={
            "role": WorkspaceRole.MEMBER.label,
            "source": "link",
            "invite_link": str(link.pk),
        },
    )


# Statuses an admin may resend (ADR-0149). PENDING covers a lost/bounced live
# invite; FAILED is a send-exhausted invite — resend is its recovery path. An
# ACCEPTED/REVOKED/EXPIRED invite is intentionally *not* revivable.
RESENDABLE_INVITE_STATUSES = (InviteStatus.PENDING, InviteStatus.FAILED)

_RESEND_UPDATE_FIELDS = [
    "token_hash",
    "email_token",
    "status",
    "expires_at",
    "email_pending",
    "email_sent_at",
    "email_failed_at",
    "email_attempts",
]


def _reissue_invite_token(invite: WorkspaceInvite) -> None:
    """Reset an (unsaved, locked) invite back into the drain-eligible queued shape.

    Regenerates the one-time token — so any link in a previously-sent email stops
    working, which is the correct posture for a re-issue (ADR-0149) — and clears the
    outbox columns (``email_pending`` on, ``email_sent_at``/``email_failed_at`` off,
    attempts zeroed) so the existing ``drain_invite_emails`` picks the row up on its
    next 30 s tick (or sooner, when the view nudges it on commit).
    """
    raw_token = secrets.token_urlsafe(32)
    invite.token_hash = hashlib.sha256(raw_token.encode()).hexdigest()
    invite.email_token = raw_token
    invite.status = InviteStatus.PENDING
    invite.expires_at = WorkspaceInvite.default_expiry()
    invite.email_pending = True
    invite.email_sent_at = None
    invite.email_failed_at = None
    invite.email_attempts = 0


def _is_in_flight(invite: WorkspaceInvite) -> bool:
    """True if a send is already queued and not yet sent (idempotent-resend guard).

    A double-click on Resend (or a created-but-not-yet-drained invite) must not
    re-issue a token the drain is about to send with the *current* token, so resend
    is a no-op for these rows.
    """
    return invite.email_pending and invite.email_sent_at is None


def drain_invite_emails_soon() -> None:
    """Best-effort nudge the invite-email drain to run now instead of next tick.

    Every queued invite (a fresh create or a resend) is drain-eligible as soon as it
    commits — the drain has no age floor (#4191) — so this shortens the wait from the
    30 s Beat cadence to "right after commit". Broker errors are swallowed: the
    periodic ``drain_invite_emails`` is the durability guarantee, this is only an
    optimization (ADR-0149). If a drain already holds the singleton lock the nudged
    run skips, and the row goes on the next tick. Call inside
    ``transaction.on_commit``.
    """
    from trueppm_api.apps.workspace.tasks import drain_invite_emails

    try:
        drain_invite_emails.delay()
    except Exception:  # pragma: no cover - broker-down path, periodic drain recovers
        logger.warning("broker unavailable; periodic drain_invite_emails will send queued invites")


def resend_invite(invite_id: _PK) -> WorkspaceInvite | None:
    """Re-queue one resendable invite's email with a fresh token (ADR-0149).

    Returns the invite on success, the unchanged invite when it is already in
    flight (idempotent no-op), or ``None`` when it does not exist or is not
    resendable (accepted/revoked/expired) — the view maps ``None`` to 409/404.
    Locks the row so a concurrent double-submit re-issues at most once.

    No ``lock_and_recheck_credential_cutoff`` here (or in ``resend_all_pending``),
    unlike invite *create*. The fresh token goes only to the invite's own address,
    never back to the caller, so a resend hands a pre-reset session no new grant.
    The caller's own invites are covered by the row lock: the reset's sweep
    (``revoke_pending_workspace_invites``) locks the same rows, so a resend that
    runs second sees ``REVOKED`` and refuses, and one that runs first is revoked
    after it commits.

    Resending a ``FAILED`` invite revives it to ``PENDING``, which makes this an
    invite-creating path: it takes the workspace lock first, like the others, and
    raises ``InviteAlreadyPendingError`` when another invite to the same address is
    already pending (a fresh invite sent after this one failed).
    """
    with transaction.atomic():
        # Workspace first, then the invite row: the order every invite path uses.
        lock_workspace_for_invites()
        invite = WorkspaceInvite.objects.select_for_update().filter(pk=invite_id).first()
        if invite is None or invite.status not in RESENDABLE_INVITE_STATUSES:
            return None
        # Never silently re-attribute: a fresh token for a sender who could not
        # accept their own invite today would launder the grant (#4589).
        if not _inviter_still_authorized(invite):
            raise InviteSenderUnauthorizedError
        if _is_in_flight(invite):
            return invite
        if (
            invite.status == InviteStatus.FAILED
            and WorkspaceInvite.objects.filter(
                email__iexact=invite.email, status=InviteStatus.PENDING
            )
            .exclude(pk=invite.pk)
            .exists()
        ):
            raise InviteAlreadyPendingError
        _reissue_invite_token(invite)
        invite.save(update_fields=_RESEND_UPDATE_FIELDS)
    return invite


def resend_all_pending(workspace: Workspace) -> int:
    """Re-queue every resendable invite in one transaction; return the count.

    Bundled into a single transaction so "Resend all" is one throttle bucket hit
    (ADR-0149) and can never email-bomb regardless of how many invites are pending.
    In-flight rows are skipped, so the returned count reflects only rows actually
    re-issued. A ``FAILED`` invite whose address already has a pending invite (or
    gained one earlier in this run) is skipped too: reviving it would leave two
    pending invites for one address, the state the create paths refuse.
    """
    count = 0
    with transaction.atomic():
        # Workspace first, then the invite rows: the order every invite path uses.
        lock_workspace_for_invites()
        invites = list(
            WorkspaceInvite.objects.select_for_update().filter(
                workspace=workspace,
                status__in=RESENDABLE_INVITE_STATUSES,
            )
        )
        pending_addresses = {
            invite.email.upper() for invite in invites if invite.status == InviteStatus.PENDING
        }
        for invite in invites:
            if _is_in_flight(invite) or not _inviter_still_authorized(invite):
                continue
            if invite.status == InviteStatus.FAILED:
                if invite.email.upper() in pending_addresses:
                    continue
                pending_addresses.add(invite.email.upper())
            _reissue_invite_token(invite)
            invite.save(update_fields=_RESEND_UPDATE_FIELDS)
            count += 1
    return count


# ---------------------------------------------------------------------------
# Workspace logo (ADR-0149, #969)
# ---------------------------------------------------------------------------


def _delete_storage_file_on_commit(name: str) -> None:
    """Best-effort delete of a storage blob after the current transaction commits.

    Deferred to ``on_commit`` so a rolled-back logo write never orphans the *new*
    file by deleting the *old* one prematurely; storage drift (already gone) is
    logged, not raised.
    """
    if not name:
        return

    def _delete() -> None:
        from django.core.files.storage import default_storage

        try:
            default_storage.delete(name)
        except OSError:  # pragma: no cover - storage drift, nothing to clean up
            logger.warning("could not delete old workspace logo file %s", name)

    transaction.on_commit(_delete)


def set_workspace_logo(*, file: Any, mime: str) -> Workspace:
    """Store a new workspace logo, deleting the previously-stored file on commit.

    The validated content type is pinned in ``logo_mime`` so the public serve
    endpoint sets Content-Type from a trusted column rather than re-sniffing. The
    UUID-prefixed ``upload_to`` guarantees the new key differs from the old, so the
    old blob is always safe to delete once the row commits (ADR-0149).
    """
    ws = Workspace.load()
    old_name = ws.logo.name
    ws.logo = file
    ws.logo_mime = mime
    ws.save(update_fields=["logo", "logo_mime", "updated_at"])
    if old_name and old_name != ws.logo.name:
        _delete_storage_file_on_commit(old_name)
    return ws


def clear_workspace_logo() -> Workspace:
    """Remove the workspace logo and delete its stored file on commit (ADR-0149)."""
    ws = Workspace.load()
    old_name = ws.logo.name
    if old_name:
        ws.logo = ""
        ws.logo_mime = ""
        ws.save(update_fields=["logo", "logo_mime", "updated_at"])
        _delete_storage_file_on_commit(old_name)
    return ws


def _load_pending_invite(token: str) -> WorkspaceInvite:
    """Resolve a token to a pending, unexpired invite; raise ``InviteError`` otherwise.

    A lapsed (still-PENDING but expired) invite is marked ``EXPIRED`` via a
    standalone autocommit ``update`` — not inside a provisioning ``atomic`` block —
    so the state change survives the ``InviteError`` raise instead of being rolled
    back and leaving the invite pending.
    """
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    try:
        invite = WorkspaceInvite.objects.get(token_hash=token_hash)
    except WorkspaceInvite.DoesNotExist as exc:
        raise InviteError(_INVALID_INVITE_MESSAGE) from exc

    if invite.status != InviteStatus.PENDING or invite.is_expired:
        if invite.status == InviteStatus.PENDING and invite.is_expired:
            WorkspaceInvite.objects.filter(pk=invite.pk).update(
                status=InviteStatus.EXPIRED, email_pending=False, email_token=""
            )
        raise InviteError(_INVALID_INVITE_MESSAGE)
    return invite


def _inviter_still_authorized(invite: WorkspaceInvite) -> bool:
    """True only if the inviter is an active user who still resolves to workspace Admin+.

    Catches an account deactivated outside the app (``is_active=False`` directly),
    a deleted inviter (``invited_by`` is SET_NULL), a demoted or deactivated
    membership, and an invite whose role is no longer strictly below the sender's.
    Uses ``workspace_role_for_user`` so the answer matches RBAC (including the
    superuser-with-no-row bootstrap OWNER).
    """
    from trueppm_api.apps.workspace.permissions import workspace_role_for_user

    inviter = invite.invited_by
    if inviter is None or not inviter.is_active:
        return False
    role = workspace_role_for_user(inviter)
    # Mirror the create-time ceiling: an invite may only grant a role strictly below
    # the sender's *current* role, so a demoted Owner cannot still mint Admins.
    return role is not None and role >= WorkspaceRole.ADMIN and invite.role < role


def _create_invited_user(*, username: str, email: str, password: str) -> Any:
    """Mint a new account for an invitee, enforcing the configured password policy.

    ``create_user`` hashes but does NOT run ``AUTH_PASSWORD_VALIDATORS``, and the
    serializer accepts any non-empty string — so the policy is enforced here before
    minting the account. Without this an unauthenticated invitee could set a
    trivially-guessable password.
    """
    User = get_user_model()
    try:
        validate_password(password)
    except ValidationError as exc:
        raise InviteError(" ".join(exc.messages)) from exc
    try:
        user = User.objects.create_user(username=username, email=email, password=password)
    except IntegrityError as exc:
        raise InviteError("That username is already taken.") from exc
    from trueppm_api.apps.notifications.services import apply_new_account_defaults

    apply_new_account_defaults(user)  # new accounts start on signal-only (#1137)
    return user


def _link_existing_membership(
    membership: WorkspaceMembership, invite: WorkspaceInvite, user: Any, now: Any
) -> None:
    """Elevate (never reactivate) an existing membership when replaying an invite.

    A deactivated member must NOT be silently reactivated (or re-elevated) by
    replaying a pending invite — that would let an admin's deactivation be undone
    without admin consent. Reactivation is an explicit admin action; refuse the
    invite instead. Otherwise the role is raised (never lowered) to the invite's.
    """
    if membership.status == MemberStatus.DEACTIVATED:
        raise InviteError(
            "Membership is deactivated; an admin must reactivate it before this invite can be used."
        )
    if invite.role <= membership.role:
        return
    old_role = membership.role
    membership.role = invite.role
    membership.role_changed_at = now
    membership.save()
    record_audit_event(
        event_type=AuditEventType.MEMBER_ROLE_CHANGED,
        actor=user,
        target_type="member",
        target_label=_actor_label(user),
        metadata={
            "old_role": WorkspaceRole(old_role).label,
            "new_role": WorkspaceRole(membership.role).label,
            "source": "invite",
        },
    )


def accept_invite(*, token: str, username: str = "", password: str = "") -> Any:
    """Provision (or link) a user and create their workspace membership.

    Looks the invite up by token hash, validates it is pending and unexpired,
    then atomically links an existing user matching the invite email or creates
    a new account from ``username``/``password``. Idempotent under a double-submit:
    the status flips ``pending → accepted`` under a row lock.

    Raises:
        InviteError: invalid/expired token, account-creation conflict, or more
            than one existing account shares the invite email (refused rather than
            guessing which account receives the role).
    """
    invite = _load_pending_invite(token)

    User = get_user_model()
    # ``auth_user.email`` is not unique, and this endpoint is unauthenticated, so
    # there is no requesting user to disambiguate with. ``.first()`` would grant the
    # invited role to whichever row the planner returned. SSO account linking treats
    # the same collision as an account-takeover risk and refuses it (sso/services.py,
    # "only when unambiguous"); do the same: fetch at most two rows and fail closed.
    matches = list(User.objects.filter(email__iexact=invite.email)[:2])
    if len(matches) > 1:
        raise InviteError(_AMBIGUOUS_INVITE_EMAIL_MESSAGE)
    user = matches[0] if matches else None
    if user is None and (not username or not password):
        raise InviteError("A username and password are required to accept this invitation.")

    with transaction.atomic():
        # Re-fetch under a row lock to make a double-submit create exactly one
        # membership (the second caller sees status != PENDING and bails).
        invite = WorkspaceInvite.objects.select_for_update().get(pk=invite.pk)
        if invite.status != InviteStatus.PENDING:
            raise InviteError(_INVALID_INVITE_MESSAGE)
        # Defense in depth behind the revocation sweep (#4589): the grant is only as
        # good as its minter's standing *now*. Same body as any invalid invite.
        if not _inviter_still_authorized(invite):
            raise InviteError(_INVALID_INVITE_MESSAGE)

        if user is None:
            user = _create_invited_user(
                username=username, email=invite.email.lower(), password=password
            )

        now = timezone.now()
        # Lock order: the invite row, then the membership row. The checks below use
        # the locked row.
        membership, created = WorkspaceMembership.objects.select_for_update().get_or_create(
            workspace=invite.workspace,
            user=user,
            defaults={"role": invite.role, "status": MemberStatus.ACTIVE},
        )
        if created:
            # Self-service join: the actor is the invitee provisioning their own
            # membership via a token (the endpoint is unauthenticated). Audited
            # inside the provisioning transaction so it rolls back with it.
            record_audit_event(
                event_type=AuditEventType.MEMBER_ADDED,
                actor=user,
                target_type="member",
                target_label=_actor_label(user),
                metadata={
                    "role": WorkspaceRole(membership.role).label,
                    "source": "invite",
                },
            )
        else:
            _link_existing_membership(membership, invite, user, now)

        invite.status = InviteStatus.ACCEPTED
        invite.accepted_at = now
        invite.accepted_user = user
        invite.email_pending = False
        invite.email_token = ""  # consume the raw token
        invite.save(
            update_fields=[
                "status",
                "accepted_at",
                "accepted_user",
                "email_pending",
                "email_token",
            ]
        )

        # The invite's own durable record (#2911). Distinct from the MEMBER_ADDED
        # row above and not redundant with it: that row's actor is the *invitee*,
        # because this endpoint is unauthenticated and the invitee provisions
        # themselves. It therefore cannot answer "who let them in". The inviter is
        # carried here explicitly, denormalized to a label as well as an id so the
        # answer survives the inviter's own off-boarding (the AuditEvent.actor_label
        # idiom). Written inside the same transaction, so it rolls back with a
        # failed accept rather than claiming a join that did not happen.
        record_audit_event(
            event_type=AuditEventType.INVITE_ACCEPTED,
            actor=user,
            target_type="invite",
            target_id=invite.pk,
            target_label=invite.email,
            metadata={
                "role": WorkspaceRole(invite.role).label,
                "invited_by": _actor_label(invite.invited_by),
                "invited_by_id": str(invite.invited_by_id) if invite.invited_by_id else None,
                "invited_at": invite.created_at.isoformat(),
            },
        )
    return user


def notify_agile_hidden(actor: Any) -> list[dict[str, Any]]:
    """Tell the PO and SM of every project with an active sprint that Agile is hidden.

    Returns the people who actually got an Inbox row: someone who turned off
    "project settings changed" notices is not reported as notified (ADR-1460).
    Rows are written in the caller's transaction, so they are their own outbox.
    The actor is not told about their own action.
    """
    from django.db.models import Q

    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.notifications.models import Notification, NotificationEventType
    from trueppm_api.apps.notifications.services import (
        create_event_notifications_multi_project,
    )
    from trueppm_api.apps.projects.models import Sprint, SprintState
    from trueppm_api.apps.teams.models import TeamMembership

    projects = Sprint.objects.filter(
        state=SprintState.ACTIVE, is_deleted=False, project__is_deleted=False
    ).values("project_id")
    holders = TeamMembership.objects.filter(
        Q(is_scrum_master=True) | Q(is_product_owner=True),
        is_deleted=False,
        team__is_deleted=False,
        team__project_id__in=projects,
        user__is_active=True,
    ).select_related("user", "team", "team__project")
    # A team row can outlive the person's project access; never notify past it.
    members = set(
        ProjectMembership.objects.filter(
            project_id__in=projects, project__is_deleted=False, is_deleted=False
        ).values_list("project_id", "user_id")
    )
    people: dict[Any, dict[str, Any]] = {}
    rows: dict[tuple[Any, Any], str] = {}
    for holder in holders:
        project = holder.team.project
        if holder.user_id == actor.pk or (project.pk, holder.user_id) not in members:
            continue
        person = people.setdefault(
            holder.user_id,
            {
                "user_id": str(holder.user_id),
                "name": holder.user.get_full_name() or holder.user.get_username(),
                "roles": set(),
            },
        )
        if holder.is_product_owner:
            person["roles"].add("product_owner")
        if holder.is_scrum_master:
            person["roles"].add("scrum_master")
        rows[(holder.user_id, project.pk)] = project.name
    if not rows:
        return []
    before = timezone.now()
    create_event_notifications_multi_project(
        event_type=NotificationEventType.PROJECT_CONFIG_CHANGED,
        rows=[
            (
                user_id,
                project_id,
                f"Agile is now hidden in this workspace ({name})"[:255],
                "A workspace admin turned Agile off while a sprint was active. Board, "
                "Sprints and Product backlog are hidden. Nothing was deleted and no "
                "permission changed.",
                None,
            )
            for (user_id, project_id), name in rows.items()
        ],
    )
    reached = set(
        Notification.objects.filter(
            event_type=NotificationEventType.PROJECT_CONFIG_CHANGED,
            recipient_id__in=list(people),
            created_at__gte=before,
        ).values_list("recipient_id", flat=True)
    )
    return [
        {**person, "roles": sorted(person["roles"])}
        for user_id, person in sorted(people.items(), key=lambda item: item[1]["name"])
        if user_id in reached
    ]
