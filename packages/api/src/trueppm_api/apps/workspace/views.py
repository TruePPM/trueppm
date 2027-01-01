"""Workspace settings API (#517 General, #518 Members/Invites, #519 Groups).

See ADR-0087. RBAC: any active member reads; ADMIN+ writes (``IsWorkspaceAdmin``).
The invite-accept endpoint is the one public surface (``AllowAny``) — it
authenticates with a one-time token, not a session.
"""

from __future__ import annotations

from collections import defaultdict
from functools import partial
from typing import Any

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.db.models import Count, Q, QuerySet
from django.http import FileResponse, Http404
from django.shortcuts import get_object_or_404
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
    inline_serializer,
)
from rest_framework import serializers, status
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.pagination import CursorPagination, PageNumberPagination
from rest_framework.parsers import FormParser, MultiPartParser
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import AnonRateThrottle, ScopedRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.models import project_role_label
from trueppm_api.apps.access.permissions import (
    IsNotTokenAuthenticated,
    McpReadableViewMixin,
    McpScope,
    SessionOnlyWritesMixin,
    refuse_token_capability_change,
    refuse_token_committed_delete,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.config_notice import (
    capture_workspace_surfaces,
    notify_workspace_surface_changes,
)
from trueppm_api.apps.projects.methodology_provenance import MethodologyProvenanceSerializer
from trueppm_api.apps.projects.models import ApiToken, Project
from trueppm_api.apps.workspace import services
from trueppm_api.apps.workspace.capabilities import (
    CAPABILITY_FIELDS,
    CAPABILITY_WRITE_FIELDS,
    area_data_counts,
    capabilities_payload,
    counts_echo_covers,
    may_see_capability_actor,
    sign_counts_as_of,
)
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    ExportJobStatus,
    Group,
    GroupMembership,
    GroupProject,
    InviteStatus,
    MemberStatus,
    OnboardingState,
    Workspace,
    WorkspaceExportJob,
    WorkspaceInvite,
    WorkspaceMembership,
    WorkspaceRole,
)
from trueppm_api.apps.workspace.permissions import (
    IsWorkspaceAdmin,
    IsWorkspaceAdminStrict,
    IsWorkspaceAuditViewer,
    IsWorkspaceMember,
    IsWorkspaceOwner,
    _workspace_membership_role,
    request_is_workspace_owner,
    workspace_role_for_user,
)
from trueppm_api.apps.workspace.serializers import (
    AuditEventSerializer,
    GroupMemberAddSerializer,
    GroupProjectWriteSerializer,
    GroupSerializer,
    GroupWriteSerializer,
    InviteAcceptResponseSerializer,
    InviteAcceptSerializer,
    InviteLinkRedeemResponseSerializer,
    InviteLinkRedeemSerializer,
    OnboardingPatchSerializer,
    OnboardingSerializer,
    TransferOwnershipSerializer,
    WorkspaceCapabilitiesSerializer,
    WorkspaceExportJobSerializer,
    WorkspaceInviteBulkResponseSerializer,
    WorkspaceInviteBulkSerializer,
    WorkspaceInviteCreateSerializer,
    WorkspaceInviteLinkIssuedSerializer,
    WorkspaceInviteLinkSerializer,
    WorkspaceInviteSerializer,
    WorkspaceMemberSerializer,
    WorkspaceMemberUpdateSerializer,
    WorkspaceSettingsSerializer,
    color_for,
    display_name_for,
    initials_for,
)
from trueppm_api.apps.workspace.signals import capabilities_changed
from trueppm_api.core.credential_cutoff import lock_and_recheck_credential_cutoff
from trueppm_api.core.dateparse import parse_date, parse_datetime
from trueppm_api.core.export_downloads import stream_export_job_or_error
from trueppm_api.core.extension_signals import dispatch_extension_signal
from trueppm_api.core.openapi import CURSOR_PAGINATION_PARAMETERS, state_refusal_400
from trueppm_api.core.query_params import normalize_instant

# Typed-confirmation header for the destructive workspace delete (ADR-0174). Its
# value must equal the workspace name exactly — the web danger page sends it.
CONFIRM_WORKSPACE_HEADER = "X-Confirm-Workspace"

User = get_user_model()


class InviteAcceptThrottle(AnonRateThrottle):
    """Defense-in-depth rate limit on the public invite-accept endpoint.

    The token is 256-bit and SHA-256-hashed at rest, so brute force is already
    infeasible; this caps it regardless and bounds account-provisioning abuse.
    """

    scope = "invite_accept"
    rate = "20/min"


# ---------------------------------------------------------------------------
# Row builders (shared by list + detail responses)
# ---------------------------------------------------------------------------


def _initials(user: Any) -> str:
    return initials_for(user.first_name, user.last_name, user.username)


def _build_member_rows(
    users: list[Any], *, include_credential_state: bool = False
) -> list[dict[str, Any]]:
    """Build member-list row dicts for one page of users.

    ``include_credential_state`` adds ``has_password`` (see ``_has_local_password``).
    It is True only for a caller who may send a set-password link (Admin/Owner):
    whether an account has a local credential is not something a plain member needs
    to learn about colleagues, and omitting the key (rather than nulling it) keeps
    the field's presence itself a role-scoped fact. It costs nothing extra — the
    password column is already on the fetched user rows.
    """
    user_ids = [u.id for u in users]
    memberships = {
        m.user_id: m
        for m in WorkspaceMembership.objects.filter(user_id__in=user_ids, is_deleted=False)
    }
    group_map: dict[Any, list[str]] = defaultdict(list)
    for gm in GroupMembership.objects.filter(
        user_id__in=user_ids, is_deleted=False, group__is_deleted=False
    ).select_related("group"):
        group_map[gm.user_id].append(gm.group.name)

    rows: list[dict[str, Any]] = []
    for u in users:
        membership = memberships.get(u.id)
        if membership is not None:
            role_val = membership.role
            member_status = membership.status
            avail_percent = membership.availability_percent
            avail_from = membership.availability_effective_from
            avail_to = membership.availability_effective_to
            avail_notes = membership.availability_notes
        else:
            role_val = WorkspaceRole.OWNER if u.is_superuser else WorkspaceRole.MEMBER
            member_status = MemberStatus.ACTIVE
            # A user without a membership row is fully available by default —
            # mirrors the lazy-creation default the PATCH handler applies (#542).
            avail_percent = 100
            avail_from = None
            avail_to = None
            avail_notes = ""
        rows.append(
            {
                "id": str(u.id),
                "name": display_name_for(u.first_name, u.last_name, u.username),
                "initials": _initials(u),
                "color": color_for(u.id),
                # pii-ok: IsWorkspaceAdmin member list; address is the surface subject
                "email": u.email,
                "role": WorkspaceRole(role_val).label,
                "role_value": role_val,
                "groups": sorted(group_map.get(u.id, [])),
                "project_count": getattr(u, "project_count", 0),
                "last_active": u.last_login.isoformat() if u.last_login else None,
                "status": member_status,
                "availability_percent": avail_percent,
                "availability_effective_from": avail_from.isoformat() if avail_from else None,
                "availability_effective_to": avail_to.isoformat() if avail_to else None,
                "availability_notes": avail_notes,
                "sso": False,
                "two_fa": False,
            }
        )
        if include_credential_state:
            rows[-1]["has_password"] = _has_local_password(u)
    return rows


def _group_dict(
    group: Group, members: list[Any], project_links: list[dict[str, Any]]
) -> dict[str, Any]:
    lead = group.lead
    return {
        "id": str(group.pk),
        "name": group.name,
        "description": group.description,
        "lead": _initials(lead) if lead is not None else None,
        "lead_user_id": str(lead.pk) if lead is not None else None,
        "member_count": len(members),
        "members": [
            {
                "id": str(gm.user_id),
                "name": display_name_for(gm.user.first_name, gm.user.last_name, gm.user.username),
                "initials": _initials(gm.user),
                "color": color_for(gm.user_id),
            }
            for gm in members
        ],
        # #2253: project links carry id + conferred role (not just the name) so the
        # management UI can render the granted role and revoke by project UUID.
        "projects": project_links,
    }


def _project_link(project_id: Any, name: str, role: int) -> dict[str, Any]:
    """One group→project access grant, with the conferred role and its label (#2253)."""
    return {
        "id": str(project_id),
        "name": name,
        "role": role,
        "role_label": project_role_label(role),
    }


def _build_group_dict(group: Group) -> dict[str, Any]:
    """Single-group dict (used for create/patch/detail responses — 2 queries)."""
    members = list(
        GroupMembership.objects.filter(group=group, is_deleted=False).select_related("user")
    )
    project_links = [
        _project_link(pid, name, role)
        for pid, name, role in GroupProject.objects.filter(
            group=group, project__is_deleted=False
        ).values_list("project_id", "project__name", "role")
    ]
    return _group_dict(group, members, project_links)


def _build_group_dicts(groups: list[Group]) -> list[dict[str, Any]]:
    """Bulk group dicts for the list endpoint — two queries total, no per-group N+1."""
    group_ids = [g.pk for g in groups]
    members_by_group: dict[Any, list[Any]] = defaultdict(list)
    for gm in GroupMembership.objects.filter(
        group_id__in=group_ids, is_deleted=False
    ).select_related("user"):
        members_by_group[gm.group_id].append(gm)
    projects_by_group: dict[Any, list[dict[str, Any]]] = defaultdict(list)
    for group_id, project_id, project_name, role in GroupProject.objects.filter(
        group_id__in=group_ids, project__is_deleted=False
    ).values_list("group_id", "project_id", "project__name", "role"):
        projects_by_group[group_id].append(_project_link(project_id, project_name, role))
    return [
        _group_dict(g, members_by_group.get(g.pk, []), projects_by_group.get(g.pk, []))
        for g in groups
    ]


def _invite_dict(invite: WorkspaceInvite) -> dict[str, Any]:
    """Shape one invite row for the admin list.

    ``accepted_at`` / ``accepted_by`` are the outcome half (#2911): both were
    written by the accept path and read by nothing, so the endpoint could show that
    an invite existed but never that it had been taken up, or by whom. ``accepted_by``
    is initials rather than an email or a name, matching ``invited_by`` — this list
    is already the workspace's PII-heaviest admin surface and there is no reason for
    the outcome column to widen it.
    """
    inviter = invite.invited_by
    accepted_user = invite.accepted_user
    return {
        "id": str(invite.pk),
        # pii-ok: IsWorkspaceAdminStrict invite list; the address is the surface subject
        "email": invite.email,
        "role": WorkspaceRole(invite.role).label,
        "role_value": invite.role,
        "status": invite.status,
        "invited_by": _initials(inviter) if inviter is not None else None,
        "created_at": invite.created_at,
        "expires_at": invite.expires_at,
        "accepted_at": invite.accepted_at,
        "accepted_by": _initials(accepted_user) if accepted_user is not None else None,
    }


# ---------------------------------------------------------------------------
# #517 — General settings
# ---------------------------------------------------------------------------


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


class _ConfirmRequired(Exception):
    """A switch-off the admin has not confirmed: missing name or counts echo (ADR-1460)."""

    def __init__(self, active: int, counts: dict[str, dict[str, int]], areas: list[str]) -> None:
        super().__init__(active)
        self.active = active
        self.counts = counts
        self.areas = areas

    def response(self) -> Response:
        detail = "This hides data. Send counts_as_of back to confirm."
        if self.active:
            # Name both fields: the name may already be right and the echo missing
            # or expired, which is the only reason this request was refused.
            detail = (
                f"{self.active} sprint(s) are active. To turn Agile off, set "
                "confirm_text to the workspace's exact name"
            )
            if self.counts:
                detail += " and send back the counts_as_of from this response"
            detail += "."
        body: dict[str, Any] = {
            "code": "confirm_required" if self.active else "counts_required",
            "detail": detail,
        }
        if self.active:
            body["active_sprint_count"] = self.active
        if self.counts:
            body["counts"] = self.counts
            body["counts_as_of"] = sign_counts_as_of(self.areas)
        return Response(body, status=status.HTTP_400_BAD_REQUEST)


class _SwitchChanges(dict[str, bool]):
    """Area key -> new value for each switch a PATCH actually flips, plus its reason."""

    reason: str = ""
    active_sprints: int = 0


def _capability_changes(
    request: Request, view: APIView, workspace: Workspace, data: dict[str, Any]
) -> _SwitchChanges:
    """Check a settings PATCH's area-switch writes and return what will change (ADR-1460).

    Pops the write-only ``capability_reason``, ``confirm_text`` and ``counts_as_of``
    so the model save never sees them. Refuses any API token that touches a switch, including
    ``mcp_enabled``: a token that could turn Agents back on would unlock itself. Turning
    Agile off while a sprint is active needs ``confirm_text`` set to the workspace's
    exact name, so a stray click cannot hide a running sprint from its team. Turning off
    a hide-only area that holds data needs ``counts_as_of`` echoed from the refusing
    400, so the admin has been shown what will be hidden.
    """

    reason = (data.pop("capability_reason", "") or "").strip()
    confirm = data.pop("confirm_text", "") or ""
    echo = data.pop("counts_as_of", "") or ""
    changes = _SwitchChanges()
    changes.reason = reason
    if not CAPABILITY_WRITE_FIELDS & set(data):
        return changes
    if refuse_token_capability_change(request, view):
        raise PermissionDenied(
            "API tokens cannot turn workspace areas on or off. Sign in to change them."
        )
    for key, field in CAPABILITY_FIELDS.items():
        if field in data and bool(data[field]) != bool(getattr(workspace, field)):
            changes[key] = bool(data[field])
    turning_off = [key for key, enabled in changes.items() if not enabled]
    active = 0
    if "agile" in turning_off:
        from trueppm_api.apps.projects.models import Sprint, SprintState

        active = Sprint.objects.filter(state=SprintState.ACTIVE, is_deleted=False).count()
    counts = area_data_counts(turning_off)
    unconfirmed = bool(active) and confirm != workspace.name
    if unconfirmed or (counts and not counts_echo_covers(echo, list(counts))):
        raise _ConfirmRequired(active, counts, list(counts))
    changes.active_sprints = active
    return changes


class WorkspaceSettingsView(IdempotencyMixin, APIView):
    """GET/PATCH /api/v1/workspace/ — singleton workspace config (#517).

    Read for any active member; PATCH requires workspace ADMIN+.
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdmin]

    @extend_schema(responses={200: WorkspaceSettingsSerializer})
    def get(self, request: Request) -> Response:
        workspace = Workspace.load()
        return Response(WorkspaceSettingsSerializer(workspace, context={"request": request}).data)

    @extend_schema(
        request=WorkspaceSettingsSerializer,
        responses={200: WorkspaceSettingsSerializer},
        description=(
            "Update workspace settings (workspace Admin). The area switches "
            "(``agile_enabled``, ``resources_enabled``, ``time_cost_enabled``, "
            "``mcp_enabled``) also need a signed-in session: an API token that sends one "
            "is refused with 403. Turning ``agile_enabled`` off while a sprint is "
            "active needs ``confirm_text`` set to the workspace's exact name, or the "
            "answer is 400 ``code: confirm_required`` with ``active_sprint_count``. "
            "Turning off a hide-only area that has data needs ``counts_as_of`` echoed "
            "from that 400 (``code: counts_required``, with ``counts``), within 10 "
            "minutes. When Agile is turned off with an active sprint, the response's "
            "``notified`` lists the Product Owners and Scrum Masters told (ADR-1460)."
        ),
    )
    def patch(self, request: Request) -> Response:
        # Locked for the request's transaction: an overlapping save would otherwise
        # write its stale copy back over this one, and its before/after compare would
        # record nothing (#3297). NO KEY so membership inserts are not blocked.
        workspace = Workspace.objects.select_for_update(no_key=True).get(pk=Workspace.load().pk)
        # The workspace calendar (or its override policy) is the root of the calendar
        # inheritance chain (ADR-0441): changing either re-points every project that
        # inherits up to the workspace, so capture the before-values to fan out a CPM
        # recompute only when they actually change (a no-op PATCH must not recompute).
        old_calendar_id = workspace.calendar_id
        old_calendar_policy = workspace.calendar_override_policy
        serializer = WorkspaceSettingsSerializer(
            workspace, data=request.data, partial=True, context={"request": request}
        )
        serializer.is_valid(raise_exception=True)
        try:
            switches = _capability_changes(request, self, workspace, serializer.validated_data)
        except _ConfirmRequired as refusal:
            return refusal.response()
        # The methodology default and its override policy are the root of the
        # methodology chain (ADR-0107): under INHERIT the workspace value wins for
        # EVERY project, resolved on read, so no project row changes and nothing
        # else would tell those teams their tabs moved (#3292). Snapshot every
        # project's effective surface before the save mutates the instance.
        methodology_keys = {"methodology", "methodology_override_policy"}
        surface_before = (
            capture_workspace_surfaces(workspace)
            if methodology_keys & set(serializer.validated_data)
            else None
        )
        # The client may send every field on the page, so what it sent is not what moved.
        # Compare each stored value across the save instead (#3297).
        sent = list(serializer.validated_data)
        before = {key: getattr(workspace, key) for key in sent}
        with transaction.atomic():
            serializer.save()
            for key, enabled in switches.items():
                services.record_audit_event(
                    event_type=AuditEventType.CAPABILITY_CHANGED,
                    actor=request.user,
                    target_type="workspace",
                    target_label=f"Area: {key}",
                    metadata={"key": key, "enabled": enabled, "reason": switches.reason},
                )
            notified: list[dict[str, Any]] = []
            if switches:
                if switches.get("agile") is False and switches.active_sprints:
                    notified = services.notify_agile_hidden(request.user)
                changed_areas = [{"key": k, "enabled": v} for k, v in switches.items()]
                dispatch_extension_signal(
                    capabilities_changed, sender=Workspace, changes=changed_areas
                )
                project_ids = [
                    str(pk)
                    for pk in Project.objects.filter(is_deleted=False).values_list("pk", flat=True)
                ]
                transaction.on_commit(
                    partial(_broadcast_capabilities_changed, project_ids, changed_areas)
                )
            if surface_before is not None:
                moved = notify_workspace_surface_changes(
                    workspace, before=surface_before, actor=request.user
                )
                if moved:
                    transaction.on_commit(partial(_broadcast_projects_updated, moved))
        if (
            workspace.calendar_id != old_calendar_id
            or workspace.calendar_override_policy != old_calendar_policy
        ):
            from trueppm_api.apps.projects.views import _recalc_projects_for_workspace_calendar

            _recalc_projects_for_workspace_calendar(actor=request.user)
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
            metadata: dict[str, Any] = {
                "fields": changed,
                "fields_basis": services.FIELDS_BASIS_CHANGED,
            }
            if isinstance(request.auth, ApiToken):
                metadata["via_api_token"] = True
            services.record_audit_event(
                event_type=AuditEventType.SETTINGS_CHANGED,
                actor=request.user,
                target_type="workspace",
                target_label="Workspace settings",
                metadata=metadata,
            )
        payload = dict(serializer.data)
        if switches.get("agile") is False:
            payload["notified"] = notified
        return Response(payload)

    @extend_schema(
        request=None,
        responses={
            204: OpenApiResponse(description="Workspace purged and reset."),
            400: state_refusal_400(
                f"The {CONFIRM_WORKSPACE_HEADER} header is absent or does not match "
                "the workspace name exactly. Verified against the typed-confirmation "
                "guard in ``delete`` (#3319)."
            ),
        },
        description=(
            "Permanently delete the workspace and all its data (factory reset). "
            f"Owner only. Requires the {CONFIRM_WORKSPACE_HEADER} header set to the "
            "exact workspace name. An API token gets a 403 while any project holds a "
            "commitment (ADR-1464)."
        ),
    )
    def delete(self, request: Request) -> Response:
        """Hard-delete the workspace and all its data (ADR-0174, #641).

        Owner-only (PATCH is ADMIN+, so the owner gate is enforced here rather than
        via the class-level permission). A typed-confirmation header must match the
        workspace name exactly, mirroring the inline typed-confirmation on the web
        danger page. ``purge_workspace`` deletes every workspace-scoped row and the
        singleton; ``Workspace.load()`` recreates a fresh default on next access.

        An API token is refused while any project holds a commitment (ADR-1464): the
        reset is the widest way to delete one.
        """
        if not request_is_workspace_owner(request):
            raise PermissionDenied("Only the workspace Owner can delete the workspace.")

        workspace = Workspace.load()
        confirmation = request.headers.get(CONFIRM_WORKSPACE_HEADER, "")
        if confirmation != workspace.name:
            raise ValidationError(
                {
                    "detail": (
                        f"Confirmation failed — set the {CONFIRM_WORKSPACE_HEADER} header to the "
                        "exact workspace name to delete it."
                    )
                }
            )

        refuse_token_committed_delete(request, self, Project.objects.all())
        services.purge_workspace()
        return Response(status=status.HTTP_204_NO_CONTENT)


# ---------------------------------------------------------------------------
# #518 — Members
# ---------------------------------------------------------------------------


class WorkspaceCapabilitiesView(McpReadableViewMixin, APIView):
    """GET /api/v1/workspace/capabilities/ — which workspace areas are on (ADR-1460).

    The agent-readable copy of ``capabilities[]``. ``GET /workspace/`` takes only a
    full-access token, and trueppm-mcp runs on an ``mcp:read`` token, so the MCP tool
    ``get_workspace_capabilities`` reads this route instead. It returns the switch list
    and no other workspace setting, so opening it to agents opens nothing else. The
    MCP guards refuse every agent token while Agents (``mcp_enabled``) is off.
    """

    # ADR-0678: workspace-wide switches, no project rows to withhold.
    mcp_scope = McpScope.NO_PROJECT_DATA

    permission_classes = [IsAuthenticated, IsWorkspaceMember]

    @extend_schema(
        summary="List the workspace area switches",
        responses={200: WorkspaceCapabilitiesSerializer},
    )
    def get(self, request: Request) -> Response:
        payload = capabilities_payload(
            Workspace.load(), show_actor=may_see_capability_actor(request)
        )
        return Response(WorkspaceCapabilitiesSerializer({"capabilities": payload}).data)


class WorkspaceMethodologyProvenanceView(McpReadableViewMixin, APIView):
    """GET /api/v1/workspace/methodology-provenance/ — when the default was last set (ADR-1721).

    Any active member may read when. ``set_by`` is ``null`` unless the caller is a workspace
    Admin signed in as a person, the same rule as ``changed_by`` on an area switch.
    """

    # ADR-0678: one workspace-wide setting, no project rows to withhold.
    mcp_scope = McpScope.NO_PROJECT_DATA

    permission_classes = [IsAuthenticated, IsWorkspaceMember]

    @extend_schema(
        summary="Get who last set the workspace default methodology, and when",
        responses={200: MethodologyProvenanceSerializer},
    )
    def get(self, request: Request) -> Response:
        return Response(
            services.workspace_methodology_provenance(show_actor=may_see_capability_actor(request))
        )


class WorkspaceOnboardingView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """GET/PATCH /api/v1/workspace/onboarding/ — first-run setup state.

    ADMIN+ on every method, reads included; writes refuse API tokens so no token
    completes or reopens setup. The server owns the transition table.
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdminStrict]

    @extend_schema(responses={200: OnboardingSerializer})
    def get(self, request: Request) -> Response:
        return Response(OnboardingSerializer(Workspace.load()).data)

    @extend_schema(
        request=OnboardingPatchSerializer,
        responses={
            200: OnboardingSerializer,
            400: state_refusal_400(
                "The requested state or stage move is not allowed from the stored state "
                "(``onboarding_completed`` once setup is completed, "
                "``onboarding_invalid_transition`` otherwise).",
                codes=("onboarding_completed", "onboarding_invalid_transition"),
            ),
        },
    )
    def patch(self, request: Request) -> Response:
        body = OnboardingPatchSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        try:
            with transaction.atomic():
                workspace = Workspace.load()
                # Order so a combined body means what it says: a resume
                # (``state: pending``) applies before the stage, which is only
                # writable while pending; a leave (dismissed/completed) applies after
                # it, so "move to stage X, then dismiss" records X. Any refusal rolls
                # the whole body back.
                resume_first = data.get("state") == OnboardingState.PENDING
                if "state" in data and resume_first:
                    workspace = services.set_onboarding_state(
                        target=data["state"], actor=request.user
                    )
                if "stage" in data:
                    workspace = services.set_onboarding_stage(stage=data["stage"])
                if "state" in data and not resume_first:
                    workspace = services.set_onboarding_state(
                        target=data["state"], actor=request.user
                    )
        except services.OnboardingTransitionError as exc:
            return Response(
                {"code": exc.code, "detail": exc.detail}, status=status.HTTP_400_BAD_REQUEST
            )
        return Response(OnboardingSerializer(workspace).data)


class WorkspaceMemberCursorPagination(CursorPagination):
    """Depth-independent pagination for the workspace member list (#1317).

    The roster grows with the org and was previously serialized in full —
    ``User.objects.all()`` with no bound — which risks OOM / slow responses on a
    large workspace. A username-keyed cursor is stable under concurrent member
    creation and avoids the COUNT + deep-OFFSET cost a page-number scheme would
    pay on an unbounded user table. Mirrors AuditEventCursorPagination.
    """

    ordering = "username"
    page_size = 50
    page_size_query_param = "page_size"
    max_page_size = 200


class WorkspaceMemberListView(APIView):
    """GET /api/v1/workspace/members/ — list members (#518).

    Admins see every member; a non-admin member sees only their own row.
    Cursor-paginated (#1317): each page materializes at most ``page_size`` rows,
    so the member-row builder's batched queries stay bounded regardless of org
    size.
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdmin]

    def _annotated_users(self, qs: QuerySet[Any]) -> QuerySet[Any]:
        annotated: QuerySet[Any] = qs.annotate(
            project_count=Count(
                "memberships",
                filter=Q(memberships__is_deleted=False, memberships__project__is_deleted=False),
                distinct=True,
            )
        )
        return annotated

    @extend_schema(
        parameters=CURSOR_PAGINATION_PARAMETERS,
        # This view manually cursor-paginates (it is an APIView, so drf-spectacular
        # does not auto-wrap); declare the envelope explicitly so the schema matches
        # the ``{next, previous, results}`` body (#2127).
        responses={
            200: inline_serializer(
                name="PaginatedWorkspaceMemberList",
                fields={
                    "next": serializers.URLField(allow_null=True),
                    "previous": serializers.URLField(allow_null=True),
                    "results": WorkspaceMemberSerializer(many=True),
                },
            )
        },
    )
    def get(self, request: Request) -> Response:
        role = _workspace_membership_role(request)
        if role is not None and role >= WorkspaceRole.ADMIN:
            qs = self._annotated_users(User.objects.all())
        else:
            # Non-admin: only your own row.
            user_pk = request.user.pk
            assert user_pk is not None  # IsAuthenticated guarantees a real user
            qs = self._annotated_users(User.objects.filter(pk=user_pk))

        # Paginate the user queryset first, then build rows only for the page —
        # _build_member_rows fans out into membership/group lookups keyed on the
        # page's user ids, so bounding the page bounds those queries too.
        paginator = WorkspaceMemberCursorPagination()
        page = paginator.paginate_queryset(qs, request, view=self)
        rows = _build_member_rows(
            list(page) if page is not None else [],
            include_credential_state=role is not None and role >= WorkspaceRole.ADMIN,
        )
        data = WorkspaceMemberSerializer(rows, many=True).data
        return paginator.get_paginated_response(data)


def _enforce_member_mutation_guard(
    *,
    membership: WorkspaceMembership,
    actor_role: int | None,
    actor_pk: Any,
    target: Any,
    new_role: Any,
    new_status: Any,
) -> None:
    """Peer/higher-role guard for a member PATCH.

    An actor may only change the role or the active status of a member whose
    CURRENT role is strictly below their own (mirrors
    access.views.ProjectMembershipViewSet.destroy). Without this an Admin could
    deactivate a peer Admin, or — with two Owners — an Owner could be deactivated
    by an Admin. REACTIVATION (status→ACTIVE) is gated too (#901): otherwise a
    lower-role Admin could flip a deactivated Owner/peer-Admin back to ACTIVE,
    restoring their login. Self-edits are exempt so an actor can still change
    their own row (e.g. step down).
    """
    mutating = new_role is not None or new_status in (
        MemberStatus.DEACTIVATED,
        MemberStatus.ACTIVE,
    )
    if (
        mutating
        and target.pk != actor_pk
        and actor_role is not None
        and membership.role >= actor_role
    ):
        raise PermissionDenied("You can only modify members with a role lower than your own.")


def _apply_member_role_change(
    *,
    membership: WorkspaceMembership,
    new_role: Any,
    actor_role: int | None,
    target: Any,
    actor: Any = None,
) -> int | None:
    """Apply a role change with grant + strand guards; return the prior role if changed.

    An actor may only grant a role STRICTLY BELOW their own (#1728). ``>`` let an
    Admin mint a peer Admin (equal role); combined with the peer-guard (an actor
    can't modify a member at or above their own role) that peer was then
    unmanageable by either Admin. ``>=`` matches the project analog
    (access.views.ProjectMembershipViewSet.create). Demoting an owner must not
    strand the workspace.
    """
    if actor_role is not None and new_role >= actor_role:
        raise PermissionDenied("You cannot assign a role equal to or higher than your own.")
    if (
        membership.role == WorkspaceRole.OWNER
        and new_role < WorkspaceRole.OWNER
        and services.would_strand_workspace(target.pk)
    ):
        raise ValidationError({"detail": "Cannot demote the last Owner of the workspace."})
    if new_role == membership.role:
        return None
    role_changed_from = membership.role
    membership.role = new_role
    membership.role_changed_at = timezone.now()
    if new_role < role_changed_from:
        # A demoted sender can no longer vouch for invites at or above their new role
        # (accept re-checks the ceiling anyway); revoke them now so they do not linger
        # as unacceptable-but-resendable rows that block re-inviting the address
        # (#4589). Below Admin they can vouch for nothing, so everything goes.
        from trueppm_api.apps.access.services import revoke_pending_workspace_invites

        revoke_pending_workspace_invites(
            target,
            actor=actor,
            min_role=None if new_role < WorkspaceRole.ADMIN else new_role,
        )
    return role_changed_from


def _revoke_offboarded_credentials(target: Any, *, actor: Any = None) -> None:
    """Cut off every long-lived credential of a member being off-boarded (#2832).

    ``is_active = False`` alone terminates only the session/JWT path. A Personal
    Access Token is a *separate*, long-lived bearer of the same authority, and its
    ``expires_at`` is optional — a ``legacy:full`` PAT minted without one never
    retires by itself. Off-boarding is the control an operator relies on to
    terminate access, and the visible signal (the browser session dying) made it
    look complete while ``curl -H "Authorization: Bearer <PAT>"`` kept returning
    200 at the member's full pre-departure permissions, indefinitely.

    Revocation is **durable and one-way**: reactivating the member does not
    un-revoke anything, and nothing else in the codebase clears ``revoked_at``.
    That is deliberate. Tokens minted before a departure have been outside the
    organization's control in the interim (a laptop, a CI secret store, a
    personal script), so restoring them would restore credentials of unknown
    provenance; a returning member mints new ones. This mirrors the password-reset
    path (``core/password_reset.py``), which revokes for the same reason.

    Scope: personal (``owner=target``) tokens and refresh tokens only, plus the
    non-token durable grants ``target`` personally minted — their share links,
    any pending workspace invite they sent (#4589), any git-automation webhook
    secret they configured, and (#4461) any outgoing
    webhook they registered **or have ever set the URL/secret on, or re-enabled
    while disabled** (#2939; ``revoke_personal_durable_grants``; see
    ``WebhookEditor``). For a webhook ``target`` only registered (and never
    edited), this sweep is belt-and-suspenders: dispatch already stops
    delivering to an off-boarded registrant because it re-checks live Admin+
    membership on every event (#4325/#4330). It is **not** redundant for a
    webhook ``target`` only edited or re-enabled, since created by someone
    else — dispatch's membership re-check reads only ``created_by``, never the
    editors set, so this sweep is the *only* control that reaches that case.
    ``revoke_all_personal_access_tokens`` deliberately leaves project- and
    program-scoped *tokens* alone — those are org assets minted *by* the
    departing member for a team's integration, not their personal credentials,
    and killing them would break a team's CI on an unrelated person's
    off-boarding.

    All three calls are plain DB updates and run **inside** the caller's
    ``transaction.atomic()`` block, not under ``transaction.on_commit()``: they
    must roll back with a failed deactivation, and there is no external
    side effect that would justify deferring past commit. Deferring would open a
    window in which the deactivation is committed but the credentials are still
    live — precisely the state this function exists to prevent.

    ``actor`` is the admin performing the off-boarding, recorded on the per-token
    ``ApiTokenAuditEntry`` rows the revocation now writes (#2878). Off-boarding is one
    of the two revocations an auditor actually asks about, and it was the one leaving
    no trace at all.
    """
    from trueppm_api.apps.access.services import (
        revoke_all_personal_access_tokens,
        revoke_all_refresh_tokens,
        revoke_personal_durable_grants,
    )

    revoke_all_refresh_tokens(target)
    revoke_personal_durable_grants(target, actor=actor)
    # Last: an agent token among the PATs appends its ``agent.revoke`` chain row, which
    # holds the chain head until COMMIT, so every row lock this transaction takes comes
    # before it (ADR-0902, #4193 addendum). The callers run this as the tail of their
    # transaction for the same reason.
    revoke_all_personal_access_tokens(target, actor=actor, reason="offboarding")


def _revoke_rate_editor(target: Any, *, actor: Any) -> None:
    """Take the Rate editor grant from an off-boarded or guest member (ADR-1462)."""
    from trueppm_api.apps.access.services import revoke_rate_editor_grant

    revoke_rate_editor_grant(target, actor=actor)


def _apply_member_status_change(
    *, membership: WorkspaceMembership, new_status: Any, target: Any, actor: Any = None
) -> Any:
    """Apply a status change, guarding the last Owner and syncing the login flag.

    Returns the **prior** status when it actually changed, else ``None`` — the caller
    audits on that, so a PATCH that re-sends the current status writes no audit row
    (#2867), matching how ``_apply_member_role_change`` gates ``MEMBER_ROLE_CHANGED``.
    """
    if (
        new_status == MemberStatus.DEACTIVATED
        and membership.role == WorkspaceRole.OWNER
        and services.would_strand_workspace(target.pk)
    ):
        raise ValidationError({"detail": "Cannot deactivate the last Owner of the workspace."})
    status_changed_from = membership.status if membership.status != new_status else None
    membership.status = new_status
    # Sync the Django account active flag so a deactivated member cannot
    # authenticate, and reactivation restores login.
    target.is_active = new_status != MemberStatus.DEACTIVATED
    if new_status in (MemberStatus.DEACTIVATED, MemberStatus.GUEST):
        # A guest may not hold the grant either (ADR-1462). Before the save, so the
        # audit row names the admin: the account signal would otherwise revoke a
        # deactivation's grant with no actor.
        _revoke_rate_editor(target, actor=actor)
    target.save(update_fields=["is_active"])
    # A deactivation's credential revoke is not run here: the caller runs
    # _revoke_offboarded_credentials as the tail of its transaction, after the
    # membership save and the audit rows (ADR-0902, #4193 addendum).
    return status_changed_from


def _apply_member_availability(*, membership: WorkspaceMembership, data: dict[str, Any]) -> None:
    """Merge resource-availability baseline fields (#542) and validate the bounds.

    Benign capacity metadata — it neither escalates a role nor gates login — so it
    is deliberately NOT subject to the peer/higher-role guard: a resource manager
    (Admin) declares availability for everyone, peers included. Presence of the key
    (not its truthiness) drives the write so 0% and an explicit-null date clear are
    honored, not skipped. The from<=to guard runs after the partial merge so a PATCH
    that sets only one bound is still validated against the stored other.
    """
    if "availability_percent" in data:
        membership.availability_percent = data["availability_percent"]
    if "availability_effective_from" in data:
        membership.availability_effective_from = data["availability_effective_from"]
    if "availability_effective_to" in data:
        membership.availability_effective_to = data["availability_effective_to"]
    if "availability_notes" in data:
        membership.availability_notes = data["availability_notes"]
    if (
        membership.availability_effective_from is not None
        and membership.availability_effective_to is not None
        and membership.availability_effective_from > membership.availability_effective_to
    ):
        raise ValidationError(
            {"availability_effective_to": ("Must be on or after availability_effective_from.")}
        )


class WorkspaceMemberDetailView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """PATCH/DELETE /api/v1/workspace/members/{user_id}/ (#518). Admin only."""

    permission_classes = [IsAuthenticated, IsWorkspaceAdmin]

    def _get_user_or_404(self, user_id: str) -> Any:
        return get_object_or_404(User, pk=user_id)

    @extend_schema(
        request=WorkspaceMemberUpdateSerializer, responses={200: WorkspaceMemberSerializer}
    )
    def patch(self, request: Request, user_id: str) -> Response:
        target = self._get_user_or_404(user_id)
        serializer = WorkspaceMemberUpdateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data

        actor_role = _workspace_membership_role(request)
        new_role = data.get("role")
        new_status = data.get("status")

        with transaction.atomic():
            membership, _ = WorkspaceMembership.objects.select_for_update().get_or_create(
                workspace=Workspace.load(),
                user=target,
                defaults={
                    "role": WorkspaceRole.OWNER if target.is_superuser else WorkspaceRole.MEMBER,
                    "status": MemberStatus.ACTIVE,
                },
            )

            _enforce_member_mutation_guard(
                membership=membership,
                actor_role=actor_role,
                actor_pk=request.user.pk,
                target=target,
                new_role=new_role,
                new_status=new_status,
            )

            role_changed_from: int | None = None
            if new_role is not None:
                role_changed_from = _apply_member_role_change(
                    membership=membership,
                    new_role=new_role,
                    actor_role=actor_role,
                    target=target,
                    actor=request.user,
                )

            status_changed_from: Any = None
            if new_status is not None:
                status_changed_from = _apply_member_status_change(
                    membership=membership,
                    new_status=new_status,
                    target=target,
                    actor=request.user,
                )

            _apply_member_availability(membership=membership, data=data)

            membership.save()

            # Audit a real status change (#2867) inside the same transaction, so a
            # rolled-back deactivation leaves no audit row. Recorded separately from
            # the role change because a PATCH may carry either or both, and because
            # this is the destructive one: since #2832 a deactivation revokes the
            # target's refresh tokens and PATs durably, so a status-only PATCH is
            # irreversible and previously recorded nothing at all — while DELETE,
            # which does strictly less, recorded MEMBER_REMOVED. `credentials_revoked`
            # is what a later support conversation needs: "account re-enabled,
            # credentials NOT restored" is a real state and this is its evidence.
            if status_changed_from is not None:
                services.record_audit_event(
                    event_type=AuditEventType.MEMBER_STATUS_CHANGED,
                    actor=request.user,
                    target_type="member",
                    target_label=services._actor_label(target),
                    metadata={
                        "old_status": MemberStatus(status_changed_from).label,
                        "new_status": MemberStatus(membership.status).label,
                        "credentials_revoked": new_status == MemberStatus.DEACTIVATED,
                    },
                )

            # Audit a real role change (ADR-0157) inside the same transaction so
            # it rolls back with a failed save. A status-only PATCH leaves
            # role_changed_from None and records nothing here.
            if role_changed_from is not None:
                services.record_audit_event(
                    event_type=AuditEventType.MEMBER_ROLE_CHANGED,
                    actor=request.user,
                    target_type="member",
                    target_label=services._actor_label(target),
                    metadata={
                        "old_role": WorkspaceRole(role_changed_from).label,
                        "new_role": WorkspaceRole(membership.role).label,
                    },
                )

            if new_status == MemberStatus.DEACTIVATED:
                # Deactivation only — the reactivation branch deliberately has no
                # inverse (see _revoke_offboarded_credentials): revocation is durable,
                # and a returning member mints new tokens. The tail of the transaction,
                # because the PAT revoke can append to the agent-action chain and hold
                # its head until COMMIT (ADR-0902, #4193 addendum).
                _revoke_offboarded_credentials(target, actor=request.user)

        users = list(WorkspaceMemberListView()._annotated_users(User.objects.filter(pk=target.pk)))
        rows = _build_member_rows(
            users,
            include_credential_state=actor_role is not None and actor_role >= WorkspaceRole.ADMIN,
        )
        return Response(rows[0] if rows else {})

    @extend_schema(
        responses={
            204: None,
            400: state_refusal_400(
                "Removing this member would leave the workspace with no Owner. "
                "Reachable only on an Owner target — a peer/higher-role removal is "
                "refused earlier with 403. Verified against the strand guard in "
                "``delete`` (#3319)."
            ),
        }
    )
    def delete(self, request: Request, user_id: str) -> Response:
        target = self._get_user_or_404(user_id)
        actor_role = _workspace_membership_role(request)
        with transaction.atomic():
            membership, _ = WorkspaceMembership.objects.select_for_update().get_or_create(
                workspace=Workspace.load(),
                user=target,
                defaults={
                    # Materialize the implicit role so a deactivated superuser's
                    # row reflects their true OWNER tier (consistent with PATCH).
                    "role": WorkspaceRole.OWNER if target.is_superuser else WorkspaceRole.MEMBER,
                    "status": MemberStatus.ACTIVE,
                },
            )
            # Peer/higher-role guard (mirrors PATCH and access.views): an actor may
            # only deactivate a member whose role is strictly below their own, so an
            # Admin cannot deactivate a peer Admin or an Owner. Self-removal is exempt.
            # This runs BEFORE the strand check so a forbidden peer/owner removal
            # returns 403, not a 400 about ownership.
            if (
                target.pk != request.user.pk
                and actor_role is not None
                and membership.role >= actor_role
            ):
                raise PermissionDenied(
                    "You can only remove members with a role lower than your own."
                )
            # Only an Owner removal can strand the workspace — gate the check on the
            # target's role (mirrors PATCH) so deactivating a Member/Admin in an
            # owner-less workspace is not spuriously blocked with a 400.
            if membership.role == WorkspaceRole.OWNER and services.would_strand_workspace(
                target.pk
            ):
                raise ValidationError({"detail": "Cannot remove the last Owner of the workspace."})
            membership.status = MemberStatus.DEACTIVATED
            membership.save()
            target.is_active = False
            _revoke_rate_editor(target, actor=request.user)
            target.save(update_fields=["is_active"])

            # Audit inside the same transaction so the row rolls back with a
            # failed deactivation (ADR-0157). "Removed" here is a deactivation —
            # the OSS workspace deactivates members rather than hard-deleting them.
            services.record_audit_event(
                event_type=AuditEventType.MEMBER_REMOVED,
                actor=request.user,
                target_type="member",
                target_label=services._actor_label(target),
                metadata={"role": WorkspaceRole(membership.role).label},
            )
            # Removal is a deactivation here, so it must cut off the same long-lived
            # credentials the PATCH deactivate path does (#2832) — otherwise "remove
            # from workspace," the strongest off-boarding action the UI offers, would
            # be the weaker of the two. Last in the transaction, as on PATCH (ADR-0902,
            # #4193 addendum).
            _revoke_offboarded_credentials(target, actor=request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)


class SetPasswordLinkThrottle(ScopedRateThrottle):
    """Per-administrator cap on admin-issued set-password links (#2927).

    ``ScopedRateThrottle`` re-reads the scope off the view on every request, so the
    view also declares ``throttle_scope`` — a scope set here alone is overwritten to
    ``None`` and the throttle silently passes everything (#3598).
    """

    scope = "set_password_link"


def _has_local_password(user: Any) -> bool:
    """True when ``user`` can already sign in with a password of their own.

    An empty column is treated as no credential, matching the self-service request
    path (which excludes ``password=""``) and ``sso.services.removal_impact`` — Django's
    ``has_usable_password()`` alone reports ``""`` as usable.
    """
    return bool(user.password) and user.has_usable_password()


class SetPasswordLinkSentSerializer(serializers.Serializer):  # type: ignore[type-arg]
    """200 body of the set-password-link action: delivery confirmed, nothing else."""

    sent = serializers.BooleanField()


class SetPasswordLinkRefusalSerializer(serializers.Serializer):  # type: ignore[type-arg]
    """409/503 body: a machine-readable ``code`` the client branches on, plus copy."""

    code = serializers.CharField()
    detail = serializers.CharField()
    sent = serializers.BooleanField(required=False)


class WorkspaceMemberSetPasswordLinkView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """POST /api/v1/workspace/members/{user_id}/send-set-password-link/ (#2927).

    The recovery path for a member with **no local credential** — in practice an
    account auto-created on a first SSO sign-in (``resolve_user`` calls
    ``set_unusable_password()``) whose only provider has been removed. The
    self-service reset request deliberately sends such an account nothing (making
    email a second way into an account that has no local credential would be a
    regression, !1988), so before this the only way back was ``manage.py
    changepassword`` from a container shell.

    Trust-boundary decisions, each load-bearing:

    - **The administrator never sees or sets the credential.** The response carries
      no uid/token; the link goes only to the member's own address on record, which
      an administrator cannot edit through any API. Redemption is the existing
      ``/auth/password/reset/confirm/`` view, so the token is the same stateless,
      single-use (it stops validating once the password hash changes), 30-minute
      ``default_token_generator`` token, and on redemption every session, refresh
      token, PAT and durable grant the member holds is revoked.
    - **Stored ADMIN, session only.** ``IsWorkspaceAdminStrict`` (a stored workspace
      role, not the self-grantable project-derived ``IsOrgAdmin``) plus
      ``SessionOnlyWritesMixin`` — a leaked PAT or agent token must not be able to
      mail credential links on anyone's behalf.
    - **Strictly-lower role only, never self, never an operator account.** The same
      peer/higher-role rule as PATCH/DELETE on the member: an Admin cannot target
      another Admin or an Owner. ``is_staff``/``is_superuser`` accounts are refused —
      they reach Django admin, and are recovered with ``manage.py changepassword`` —
      but only after the password check, so the refusal does not single them out.
    - **Only for an account with no local password.** A member who has one can use
      the self-service reset themselves; refusing keeps this action a recovery path
      rather than a way for an administrator to send credential mail to anyone.
    - **Audited and throttled.** Every send attempt writes one ``AuditEvent``
      (including a failed delivery; a 403/409 refusal sends nothing and writes
      none) and the per-admin ``set_password_link`` scope caps it at 10/hour.

    Single-workspace OSS: every account is a member of the one workspace, so the
    member id needs no cross-workspace scoping; a deactivated account is refused.
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdminStrict]
    throttle_classes = [SetPasswordLinkThrottle]
    throttle_scope = "set_password_link"

    @extend_schema(
        summary="Email a member a set-password link",
        description=(
            "Emails a single-use, 30-minute set-password link to the member's own "
            "address. Only for a member with no local password (for example an account "
            "created by single sign-on whose provider was removed). The link is never "
            "returned to the caller. Workspace Admin or Owner, session or JWT only (API "
            "tokens are refused), and only for a member whose workspace role is lower "
            "than the caller's. Rate limited per administrator."
        ),
        request=None,
        responses={
            200: OpenApiResponse(
                response=SetPasswordLinkSentSerializer,
                description="Link emailed to the member.",
            ),
            403: OpenApiResponse(
                description=(
                    "Caller is not an Admin, the member's role is not lower, or the "
                    "member is an operator (staff/superuser) account with no password."
                )
            ),
            404: OpenApiResponse(description="No such member."),
            409: OpenApiResponse(
                response=SetPasswordLinkRefusalSerializer,
                description=(
                    "Not applicable to this member: `member_has_password`, "
                    "`member_inactive`, `member_has_no_email`, or "
                    "`set_password_link_unavailable` (FRONTEND_BASE_URL is unset)."
                ),
            ),
            503: OpenApiResponse(
                response=SetPasswordLinkRefusalSerializer,
                description="`email_delivery_failed` — the attempt is still audited.",
            ),
        },
        tags=["workspace"],
    )
    def post(self, request: Request, user_id: str) -> Response:
        from trueppm_api.core.password_reset import (
            password_reset_links_available,
            send_password_reset_email,
        )

        target = get_object_or_404(User, pk=user_id)
        if target.pk == request.user.pk:
            raise PermissionDenied(
                "Use the sign-in page's password reset to set your own password."
            )
        actor_role = _workspace_membership_role(request)
        target_role = workspace_role_for_user(target)
        # Order matters for what a refusal reveals. A deactivated membership row
        # (``target_role is None``) is already shown by ``GET /workspace/members/``, so
        # it may answer before the role check. ``User.is_active=False`` is NOT shown
        # there, so it answers only AFTER the role check: an Admin probing an Owner or
        # peer Admin gets the same 403 whether or not that account was deactivated at
        # the user level, and only a member the caller could act on learns its state.
        if target_role is None:
            return _conflict("member_inactive", "This member is deactivated.")
        if actor_role is None or target_role >= actor_role:
            raise PermissionDenied(
                "You can only send a set-password link to members with a role lower than your own."
            )
        if not target.is_active:
            return _conflict("member_inactive", "This member is deactivated.")
        # The password check runs BEFORE the operator-account refusal so a staff or
        # superuser account that has a password answers the same 409 as any other
        # member. ``GET /workspace/members/`` exposes ``role_value``, so a refusal
        # that fired on the flag alone would let an Admin list which lower-role
        # members reach Django admin by probing each one. What stays observable: a
        # lower-role operator account with NO local password answers 403 where an
        # ordinary one would be sent a link — that is unavoidable without sending
        # credential mail to an operator account, and probing it costs the prober a
        # real, audited link to every non-operator member they try.
        if _has_local_password(target):
            return _conflict(
                "member_has_password",
                "This member already has a password. They can reset it themselves from "
                "the sign-in page.",
            )
        if target.is_staff or target.is_superuser:
            raise PermissionDenied(
                "This account is recovered on the server with `manage.py changepassword`."
            )
        if not (target.email or "").strip():
            return _conflict(
                "member_has_no_email",
                "This member has no email address on record, so a link cannot be sent.",
            )
        if not password_reset_links_available():
            return _conflict(
                "set_password_link_unavailable",
                "FRONTEND_BASE_URL is not configured, so the email cannot carry a link.",
            )

        delivered = send_password_reset_email(target, issued_by=request.user)
        # One append-only row, written after the send so it carries the real outcome
        # (``AuditEvent`` is never edited in place; Enterprise layers immutability on
        # the ``audit_event_created`` receiver). It is recorded in the same transaction
        # as the send under ATOMIC_REQUESTS, and a failed send returns a Response
        # rather than raising, so a failed delivery is still recorded with
        # ``delivered: false`` — the attempt is the evidence (who tried to issue a
        # credential link for whom). The email itself is not transactional: if the
        # row write (or anything after it) raised, the request would 500 and roll the
        # row back while the message stayed sent. Nothing after the send does any work
        # but this one INSERT and building the response.
        services.record_audit_event(
            event_type=AuditEventType.MEMBER_SET_PASSWORD_LINK_SENT,
            actor=request.user,
            target_type="member",
            target_label=services._actor_label(target),
            metadata={"user_id": target.pk, "delivered": delivered},
        )
        if not delivered:
            return Response(
                {
                    "code": "email_delivery_failed",
                    "detail": "The email could not be sent. Check the workspace mail settings.",
                    "sent": False,
                },
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )
        return Response({"sent": True}, status=status.HTTP_200_OK)


def _conflict(code: str, detail: str) -> Response:
    return Response({"code": code, "detail": detail}, status=status.HTTP_409_CONFLICT)


class WorkspaceInviteListView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """GET/POST /api/v1/workspace/invites/ (#518). Admin only."""

    # #1724: pending invites expose PII (email / role / invited_by). IsWorkspaceAdmin
    # would admit any implicit member on GET — gate reads at ADMIN too.
    permission_classes = [IsAuthenticated, IsWorkspaceAdminStrict]
    # Standard page-number envelope so this bounded admin list returns the same
    # {count,next,previous,results} shape as every other list endpoint — an
    # integrator can't tell paginated from unpaginated when one list returns a
    # bare array (#1355). Set as an attribute (not just instantiated below) so
    # drf-spectacular documents the envelope in the OpenAPI schema too.
    pagination_class = PageNumberPagination

    @extend_schema(
        parameters=[
            OpenApiParameter(
                name="status",
                type=OpenApiTypes.STR,
                location=OpenApiParameter.QUERY,
                required=False,
                enum=[*InviteStatus.values, "all"],
                description=(
                    "Which invites to list. Defaults to `pending` — the working set the "
                    "Members page shows. Pass a terminal status (`accepted`, `revoked`, "
                    "`expired`, `failed`) or `all` to read the invite history, including "
                    "rows the default hides. Unknown value → 400."
                ),
            )
        ],
        responses={200: WorkspaceInviteSerializer(many=True)},
    )
    def get(self, request: Request) -> Response:
        """List workspace invites, defaulting to the pending working set (#518, #2911).

        ``?status=`` exists because the default was previously the *only* view: the
        query was hard-filtered to PENDING, so accepting or revoking an invite erased
        it from the one admin surface that showed it and nothing replaced it — an
        admin could not answer "who was invited last month, and did they join?"
        ``accepted_at`` and ``accepted_user`` were written by the accept path and
        exposed by no endpoint at all.

        The default stays ``pending`` rather than widening to everything: the Members
        page's pending-invite section reads this endpoint, and a silent change to what
        an unparameterized GET returns would put revoked and expired rows into a list
        captioned "Pending invites". Reading the history is an explicit ask.

        ``accepted_user`` joins ``invited_by`` in ``select_related`` because
        ``_invite_dict`` renders initials for both, which needs the user row — without
        it the history page costs one extra query per accepted invite.
        """
        requested = (request.query_params.get("status") or InviteStatus.PENDING).strip().lower()
        if requested != "all" and requested not in InviteStatus.values:
            raise ValidationError(
                {"status": f"Must be one of {', '.join([*InviteStatus.values, 'all'])}."}
            )

        invites = WorkspaceInvite.objects.select_related("invited_by", "accepted_user")
        if requested != "all":
            invites = invites.filter(status=requested)
        # Newest first, so the history reads like a log rather than in insertion order.
        invites = invites.order_by("-created_at")
        # Paginate the queryset first, then build dicts only for the page.
        paginator = self.pagination_class()
        page = paginator.paginate_queryset(invites, request, view=self)
        rows = [_invite_dict(i) for i in (page if page is not None else invites)]
        data = WorkspaceInviteSerializer(rows, many=True).data
        return paginator.get_paginated_response(data)

    @extend_schema(
        request=WorkspaceInviteCreateSerializer, responses={201: WorkspaceInviteSerializer}
    )
    def post(self, request: Request) -> Response:
        serializer = WorkspaceInviteCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        email = serializer.validated_data["email"]

        # Actor-ceiling: an actor may only invite someone to a role STRICTLY
        # BELOW their own — the same ``>=`` rule WorkspaceMemberDetailView.patch
        # enforces on existing members (#1728), applied here so an invite can't
        # be a back-door escalation. ``>`` would let an Admin invite a peer Admin
        # (equal role); the accept path grants the invite's role verbatim, so the
        # peer-Admin hole the PATCH gate closes would stay reachable via invites.
        actor_role = _workspace_membership_role(request)
        if actor_role is not None and serializer.validated_data["role"] >= actor_role:
            raise PermissionDenied(
                "You cannot invite someone to a role equal to or higher than your own."
            )

        # Serialize against a password-reset sweep, which revokes the invites this
        # user sent (#4839).
        lock_and_recheck_credential_cutoff(request)

        # Serialize against the bulk and link-redemption paths before the pending
        # read, so one address cannot get two pending invites.
        services.lock_workspace_for_invites()

        if User.objects.filter(email__iexact=email, is_active=True).exists():
            raise ValidationError({"email": "A member with this email already exists."})
        if WorkspaceInvite.objects.filter(
            email__iexact=email, status=InviteStatus.PENDING
        ).exists():
            raise ValidationError({"email": "An invite for this email is already pending."})

        invite = services.create_invite(
            workspace=Workspace.load(),
            email=email,
            role=serializer.validated_data["role"],
            invited_by=request.user,
        )
        # #2911: an invite grants a role to an address nobody has verified yet, and
        # the row it creates is no longer visible once accepted or revoked. Record
        # the grant at the moment it is made, so "who offered this role, and which
        # role" survives independently of the invite row's lifecycle.
        services.record_audit_event(
            event_type=AuditEventType.INVITE_SENT,
            actor=request.user,
            target_type="invite",
            target_id=invite.pk,
            target_label=invite.email,
            metadata={"role": WorkspaceRole(invite.role).label},
        )
        return Response(_invite_dict(invite), status=status.HTTP_201_CREATED)


class WorkspaceInviteBulkView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """POST /api/v1/workspace/invites/bulk/ — invite up to 20 addresses at once (#1410).

    Admin only, session only (an API token cannot mint invites). Idempotent per
    address: an existing account or pending invite is reported, not re-sent, so the
    first-run "Invite your team" step can be submitted twice without mailing anyone
    twice. The single-invite actor ceiling applies to every row: one row asking for
    a role at or above the caller's refuses the whole request, so a partial batch is
    never left behind.
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdminStrict]

    @extend_schema(
        request=WorkspaceInviteBulkSerializer,
        responses={200: WorkspaceInviteBulkResponseSerializer},
    )
    def post(self, request: Request) -> Response:
        serializer = WorkspaceInviteBulkSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        rows = [(r["email"], r["role"]) for r in serializer.validated_data["invites"]]
        actor_role = _workspace_membership_role(request)
        if actor_role is not None and any(role >= actor_role for _, role in rows):
            raise PermissionDenied(
                "You cannot invite someone to a role equal to or higher than your own."
            )
        lock_and_recheck_credential_cutoff(request)
        results = services.bulk_create_invites(rows=rows, invited_by=request.user)
        payload = [
            {
                "email": email,  # pii-ok: IsWorkspaceAdminStrict, caller-sent address
                "outcome": outcome,
                "invite": _invite_dict(invite) if invite is not None else None,
            }
            for email, outcome, invite in results
        ]
        return Response(WorkspaceInviteBulkResponseSerializer({"results": payload}).data)


def _invite_link_dict(link: Any) -> dict[str, Any]:
    return {
        # Same predicate as redemption, so ``active`` never promises a link a
        # visitor would be refused on.
        "active": services.invite_link_is_redeemable(link),
        "role": WorkspaceRole.MEMBER.label,
        "created_at": link.created_at if link else None,
        "expires_at": link.expires_at if link else None,
        "redemption_count": link.redemption_count if link else 0,
        "max_redemptions": link.max_redemptions if link else 0,
    }


class WorkspaceInviteLinkView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """GET/POST/DELETE /api/v1/workspace/invite-link/ — the shareable join link (#1410).

    Admin only on every method; writes refuse API tokens. POST issues a new link and
    revokes the old one, returning the raw token once; GET never returns a token;
    DELETE revokes. A link only ever yields an emailed Member invite (see
    ``WorkspaceInviteLink``), whoever issues it.
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdminStrict]

    @extend_schema(responses={200: WorkspaceInviteLinkSerializer})
    def get(self, request: Request) -> Response:
        return Response(
            WorkspaceInviteLinkSerializer(_invite_link_dict(services.live_invite_link())).data
        )

    @extend_schema(request=None, responses={201: WorkspaceInviteLinkIssuedSerializer})
    def post(self, request: Request) -> Response:
        lock_and_recheck_credential_cutoff(request)
        link, raw = services.issue_invite_link(created_by=request.user)
        data = {**_invite_link_dict(link), "token": raw}
        return Response(
            WorkspaceInviteLinkIssuedSerializer(data).data, status=status.HTTP_201_CREATED
        )

    @extend_schema(request=None, responses={204: None})
    def delete(self, request: Request) -> Response:
        services.revoke_invite_links(actor=request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)


class InviteLinkRedeemThrottle(AnonRateThrottle):
    """Per-IP cap on link redemption: each success can send one email (#1410)."""

    scope = "invite_link_redeem"
    rate = "10/min"


class InviteLinkRedeemView(IdempotencyMixin, APIView):
    """POST /api/v1/workspace/invites/accept/link/ — request an invite via a shared link.

    Public: the link token in the body is the credential. Mounted under
    ``invites/accept/`` so the edge auth rate limit that covers the accept path
    covers this one too. Success is always the same 202 whether or not an email was
    sent, so a link-holder cannot probe which addresses have accounts. The service
    also does the same synchronous work either way (#5305).

    Residual: timing is equalized, not constant. A rolled-back write is not exactly
    as costly as a committed one, and a registered ``audit_event_created`` receiver
    (none in OSS) runs only when an invite is really created. The per-IP throttle and
    the per-link redemption cap bound the number of samples.
    """

    permission_classes = [AllowAny]
    authentication_classes: list[Any] = []
    throttle_classes = [InviteLinkRedeemThrottle]

    @extend_schema(
        request=InviteLinkRedeemSerializer,
        responses={202: InviteLinkRedeemResponseSerializer},
    )
    def post(self, request: Request) -> Response:
        serializer = InviteLinkRedeemSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            services.redeem_invite_link(
                token=serializer.validated_data["token"],
                email=serializer.validated_data["email"],
            )
        except services.InviteError as exc:
            # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        return Response(
            {
                "queued": True,
                "detail": "If that address can join, an invitation is on its way to it.",
            },
            status=status.HTTP_202_ACCEPTED,
        )


class WorkspaceInviteDetailView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """DELETE /api/v1/workspace/invites/{id}/ — revoke a pending invite (#518)."""

    permission_classes = [IsAuthenticated, IsWorkspaceAdmin]

    def delete(self, request: Request, invite_id: str) -> Response:
        invite = get_object_or_404(WorkspaceInvite, pk=invite_id)
        # Conditional update, not save(): between the read above and this write a
        # durable-grant sweep can revoke the invite, or the invitee can accept it.
        # A save() would write REVOKED over an ACCEPTED row and record a second
        # INVITE_REVOKED event for a revocation that did not happen here.
        if invite.status == InviteStatus.PENDING and WorkspaceInvite.objects.filter(
            pk=invite.pk, status=InviteStatus.PENDING
        ).update(status=InviteStatus.REVOKED, email_pending=False, email_token=""):
            invite.status = InviteStatus.REVOKED
            invite.email_pending = False
            invite.email_token = ""
            # Only on a real state change (#2911). A repeat DELETE of an already
            # revoked or accepted invite is a no-op and must not write a second row
            # claiming a revocation that did not occur — the guard above is what
            # makes the audit count match the number of revocations.
            services.record_audit_event(
                event_type=AuditEventType.INVITE_REVOKED,
                actor=request.user,
                target_type="invite",
                target_id=invite.pk,
                target_label=invite.email,
                metadata={
                    "role": WorkspaceRole(invite.role).label,
                    "invited_by": services._actor_label(invite.invited_by),
                },
            )
        return Response(status=status.HTTP_204_NO_CONTENT)


class InviteAcceptView(IdempotencyMixin, APIView):
    """POST /api/v1/workspace/invites/accept/ — accept an invite (public, token-auth).

    No session required: the one-time token in the body is the credential. Errors
    are generic to avoid token enumeration.
    """

    permission_classes = [AllowAny]
    authentication_classes: list[Any] = []
    throttle_classes = [InviteAcceptThrottle]

    @extend_schema(request=InviteAcceptSerializer, responses={200: InviteAcceptResponseSerializer})
    def post(self, request: Request) -> Response:
        serializer = InviteAcceptSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            user = services.accept_invite(
                token=serializer.validated_data["token"],
                username=serializer.validated_data.get("username", ""),
                password=serializer.validated_data.get("password", ""),
            )
        except services.InviteError as exc:
            # Return the 400 directly rather than raising: DRF's exception handler
            # calls set_rollback(), which would revert the expired-status write
            # accept_invite makes for an overdue token under ATOMIC_REQUESTS.
            # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        return Response({"detail": "Invitation accepted.", "username": user.username})


class InviteResendThrottle(ScopedRateThrottle):
    """Caps invite-resend frequency (ADR-0149) to bound email-bomb abuse.

    Scoped per-admin via ``invite_resend`` (5/min). The bulk resend-all endpoint
    is one request → one bucket hit, so it cannot be looped to exceed the cap.

    ``ScopedRateThrottle`` normally reassigns ``self.scope = getattr(view,
    self.scope_attr, None)`` on every ``allow_request`` and returns ``True`` when
    that is falsy — so a ``scope`` class attribute declared here alone is silently
    overwritten and the throttle becomes a no-op (#3598). Both views below
    therefore also set ``throttle_scope`` (mirrors ``_SsoProviderWriteThrottle``,
    #3552).
    """

    scope = "invite_resend"


class WorkspaceInviteResendView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """POST /api/v1/workspace/invites/{id}/resend/ — re-queue one invite (ADR-0149).

    Admin only. Re-issues a fresh token (the old email link stops working) and puts
    the row back in the outbox for ``drain_invite_emails`` to pick up. Best-effort
    dispatch → 202 ``{"queued": true}``. Only PENDING/FAILED invites are resendable;
    accepted/revoked/expired return 409, as does an invite whose sender no longer holds a role
    above the invited role or is no longer an active workspace Admin (#4589), and a
    FAILED invite whose address already has another pending invite (reviving it
    would leave two pending for one address).
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdmin]
    throttle_classes = [InviteResendThrottle]
    # ScopedRateThrottle reads the scope off the VIEW, not the throttle class — see
    # InviteResendThrottle's docstring (#3598).
    throttle_scope = "invite_resend"

    @extend_schema(
        request=None,
        responses={
            202: OpenApiResponse(
                response=inline_serializer(
                    name="WorkspaceInviteResendAccepted",
                    fields={"queued": serializers.BooleanField()},
                ),
                description="Invite re-queued for sending.",
            ),
            404: OpenApiResponse(description="Invite not found."),
            409: OpenApiResponse(description="Invite is not in a resendable state."),
        },
    )
    def post(self, request: Request, invite_id: str) -> Response:
        if not WorkspaceInvite.objects.filter(pk=invite_id).exists():
            raise Http404("Invite not found.")
        try:
            invite = services.resend_invite(invite_id)
        except services.InviteSenderUnauthorizedError:
            return Response(
                {
                    "detail": (
                        "This invite cannot be resent because its sender no longer holds a "
                        "role above the invited role (or is no longer an active "
                        "workspace Admin). Revoke it and send a new invite instead."
                    )
                },
                status=status.HTTP_409_CONFLICT,
            )
        except services.InviteAlreadyPendingError:
            return Response(
                {
                    "detail": (
                        "This address already has a pending invite. Resend that one "
                        "instead, or revoke it first."
                    )
                },
                status=status.HTTP_409_CONFLICT,
            )
        if invite is None:
            # Exists (checked above) but not resendable → accepted/revoked/expired.
            return Response(
                {"detail": "This invite can no longer be resent."},
                status=status.HTTP_409_CONFLICT,
            )
        transaction.on_commit(services.drain_invite_emails_soon)
        return Response({"queued": True}, status=status.HTTP_202_ACCEPTED)


class WorkspaceInviteResendAllView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """POST /api/v1/workspace/invites/resend-all/ — re-queue every pending invite.

    Admin only. One transaction, one throttle bucket — emails everyone with a
    resendable invite at once. Returns 202 ``{"requeued": n}`` (n excludes invites
    already in flight).
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdmin]
    throttle_classes = [InviteResendThrottle]
    # ScopedRateThrottle reads the scope off the VIEW, not the throttle class — see
    # InviteResendThrottle's docstring (#3598).
    throttle_scope = "invite_resend"

    @extend_schema(
        request=None,
        responses={
            202: OpenApiResponse(
                response=inline_serializer(
                    name="WorkspaceInviteResendAllAccepted",
                    fields={"requeued": serializers.IntegerField()},
                ),
                description="Pending invites re-queued.",
            )
        },
    )
    def post(self, request: Request) -> Response:
        count = services.resend_all_pending(Workspace.load())
        if count:
            transaction.on_commit(services.drain_invite_emails_soon)
        return Response({"requeued": count}, status=status.HTTP_202_ACCEPTED)


# Magic-byte signatures for the raster logo allowlist (ADR-0149). We sniff the
# leading bytes rather than trust the multipart Content-Type, and accept no SVG —
# a publicly-served SVG is a stored-XSS vector.
_LOGO_MAX_BYTES = 2 * 1024 * 1024  # 2 MB
_LOGO_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
_LOGO_MIME_PNG = "image/png"
_LOGO_MIME_WEBP = "image/webp"


def _sniff_logo_mime(head: bytes) -> str | None:
    """Return the canonical MIME for a PNG/WebP byte head, or None if neither."""
    if head.startswith(_LOGO_PNG_MAGIC):
        return _LOGO_MIME_PNG
    # WebP: 'RIFF' <4-byte size> 'WEBP'.
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return _LOGO_MIME_WEBP
    return None


# drf-spectacular's ``auth`` is typed ``Sequence[str]`` but emits each entry
# verbatim as a security requirement, so requirement objects are what is correct.
class LogoUploadErrorSerializer(serializers.Serializer):  # type: ignore[type-arg]
    """Body of a refused logo upload: the message keyed by the ``file`` field."""

    file = serializers.CharField()


_LOGO_WRITE_AUTH: Any = [
    {"personalApiTokenAuth": []},
    {"jwtAuth": []},
    {"cookieAuth": []},
]


class WorkspaceLogoView(IdempotencyMixin, APIView):
    """Workspace logo: POST upload, DELETE clear (admin), GET serve (public).

    GET is ``AllowAny`` — the logo is non-sensitive branding shown on public share
    pages, so serving it without auth avoids a JWT-in-``<img>`` problem. Write paths
    require workspace ADMIN+. Raster only (PNG/WebP); content type is decided by a
    magic-byte sniff, not the client-declared Content-Type (ADR-0149).

    Carries ``IdempotencyMixin`` like every other unsafe workspace view: the mixin
    only intercepts unsafe methods bearing an Idempotency-Key, so the public GET
    surface is unaffected.
    """

    parser_classes = [MultiPartParser, FormParser]

    def get_permissions(self) -> list[Any]:
        if self.request.method == "GET":
            return [AllowAny()]
        return [IsAuthenticated(), IsWorkspaceAdmin()]

    def get_authenticators(self) -> list[Any]:
        # Public GET must not 401 on an absent/invalid token; only the write paths
        # authenticate. Mirrors InviteAcceptView's anonymous surface.
        if getattr(self.request, "method", None) == "GET":
            return []
        return super().get_authenticators()

    @extend_schema(
        responses={
            (200, "image/*"): OpenApiResponse(
                response=OpenApiTypes.BINARY, description="Logo image bytes."
            ),
            404: OpenApiResponse(description="No logo set."),
        },
        description="Serve the workspace logo (public). Returns 404 when unset.",
    )
    def get(self, request: Request) -> FileResponse:
        workspace = Workspace.load()
        if not workspace.logo:
            raise Http404("No workspace logo set.")
        content_type = workspace.logo_mime or _LOGO_MIME_PNG
        response = FileResponse(workspace.logo.open("rb"), content_type=content_type)
        # Branding is non-sensitive but still user-uploaded: force inline rendering,
        # block content-type sniffing, and let caches hold it (busted via ?v= on the
        # serializer URL when the logo changes).
        response["Content-Disposition"] = "inline"
        response["X-Content-Type-Options"] = "nosniff"
        response["Cache-Control"] = "public, max-age=86400"
        return response

    @extend_schema(
        request={
            "multipart/form-data": {
                "type": "object",
                "properties": {"file": {"type": "string", "format": "binary"}},
            }
        },
        responses={
            200: WorkspaceSettingsSerializer,
            401: OpenApiResponse(description="Not authenticated."),
            403: OpenApiResponse(description="Caller is not a workspace admin."),
            413: OpenApiResponse(
                response=LogoUploadErrorSerializer,
                description="Logo is larger than 2 MB.",
            ),
            415: OpenApiResponse(
                response=LogoUploadErrorSerializer,
                description="Logo is not a PNG or WebP image.",
            ),
        },
        # The write methods authenticate, but the view's GET-only anonymous
        # carve-out makes the generator see no authenticators and emit
        # ``security: []``, which would advertise these writes as public.
        auth=_LOGO_WRITE_AUTH,
    )
    def post(self, request: Request) -> Response:
        upload = request.FILES.get("file")
        if upload is None:
            raise ValidationError({"file": "No file was uploaded."})
        if upload.size > _LOGO_MAX_BYTES:
            return Response(
                {"file": "Logo must be 2 MB or smaller."},
                status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            )
        head = upload.read(32)
        upload.seek(0)
        mime = _sniff_logo_mime(head)
        if mime is None:
            return Response(
                {"file": "Logo must be a PNG or WebP image."},
                status=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            )
        workspace = services.set_workspace_logo(file=upload, mime=mime)
        return Response(WorkspaceSettingsSerializer(workspace, context={"request": request}).data)

    @extend_schema(
        responses={
            200: WorkspaceSettingsSerializer,
            401: OpenApiResponse(description="Not authenticated."),
            403: OpenApiResponse(description="Caller is not a workspace admin."),
        },
        auth=_LOGO_WRITE_AUTH,
    )
    def delete(self, request: Request) -> Response:
        workspace = services.clear_workspace_logo()
        return Response(WorkspaceSettingsSerializer(workspace, context={"request": request}).data)


# ---------------------------------------------------------------------------
# #519 — Groups & teams
# ---------------------------------------------------------------------------


class GroupListView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """GET/POST /api/v1/workspace/groups/ (#519). Read and create: admin only."""

    # #1724: group rosters are org structure — IsWorkspaceAdmin would leak them to
    # any implicit member on GET. Gate reads at ADMIN, matching create.
    permission_classes = [IsAuthenticated, IsWorkspaceAdminStrict]
    # Standard page-number envelope so this admin list matches every other list
    # endpoint's {count,next,previous,results} shape (#1355).
    pagination_class = PageNumberPagination

    @extend_schema(responses={200: GroupSerializer(many=True)})
    def get(self, request: Request) -> Response:
        groups = Group.objects.filter(is_deleted=False).select_related("lead")
        # Paginate the queryset first, then build dicts only for the page —
        # _build_group_dicts fans out into membership/project lookups.
        paginator = self.pagination_class()
        page = paginator.paginate_queryset(groups, request, view=self)
        rows = _build_group_dicts(list(page) if page is not None else list(groups))
        data = GroupSerializer(rows, many=True).data
        return paginator.get_paginated_response(data)

    @extend_schema(request=GroupWriteSerializer, responses={201: GroupSerializer})
    def post(self, request: Request) -> Response:
        serializer = GroupWriteSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        group = serializer.save(workspace=Workspace.load())
        return Response(_build_group_dict(group), status=status.HTTP_201_CREATED)


class GroupDetailView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """GET/PATCH/DELETE /api/v1/workspace/groups/{id}/ (#519)."""

    # #1724: a group's roster is org structure — IsWorkspaceAdmin would leak it to
    # any implicit member on GET. Gate reads at ADMIN, matching patch/delete.
    permission_classes = [IsAuthenticated, IsWorkspaceAdminStrict]

    def _get_group_or_404(self, group_id: str) -> Group:
        return get_object_or_404(Group, pk=group_id, is_deleted=False)

    @extend_schema(responses={200: GroupSerializer})
    def get(self, request: Request, group_id: str) -> Response:
        return Response(_build_group_dict(self._get_group_or_404(group_id)))

    @extend_schema(request=GroupWriteSerializer, responses={200: GroupSerializer})
    def patch(self, request: Request, group_id: str) -> Response:
        group = self._get_group_or_404(group_id)
        serializer = GroupWriteSerializer(group, data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return Response(_build_group_dict(group))

    def delete(self, request: Request, group_id: str) -> Response:
        group = self._get_group_or_404(group_id)
        with transaction.atomic():
            group.soft_delete()
            services.reconcile_group_access(group.pk)
        return Response(status=status.HTTP_204_NO_CONTENT)


class GroupMemberView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """POST/DELETE /api/v1/workspace/groups/{id}/members/[{user_id}/] (#519)."""

    permission_classes = [IsAuthenticated, IsWorkspaceAdmin]

    def _get_group_or_404(self, group_id: str) -> Group:
        return get_object_or_404(Group, pk=group_id, is_deleted=False)

    @extend_schema(request=GroupMemberAddSerializer, responses={201: GroupSerializer})
    def post(self, request: Request, group_id: str) -> Response:
        group = self._get_group_or_404(group_id)
        serializer = GroupMemberAddSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        target = get_object_or_404(User, pk=serializer.validated_data["user"])
        with transaction.atomic():
            membership = (
                GroupMembership.objects.select_for_update().filter(group=group, user=target).first()
            )
            if membership is None:
                GroupMembership.objects.create(group=group, user=target)
            elif membership.is_deleted:
                membership.is_deleted = False
                membership.deleted_version = None
                membership.save()
            services.reconcile_group_access(group.pk)
        return Response(_build_group_dict(group), status=status.HTTP_201_CREATED)

    def delete(self, request: Request, group_id: str, user_id: str) -> Response:
        group = self._get_group_or_404(group_id)
        with transaction.atomic():
            membership = (
                GroupMembership.objects.select_for_update()
                .filter(group=group, user_id=user_id, is_deleted=False)
                .first()
            )
            if membership is not None:
                membership.soft_delete()
            services.reconcile_group_access(group.pk)
        return Response(status=status.HTTP_204_NO_CONTENT)


class GroupProjectView(SessionOnlyWritesMixin, IdempotencyMixin, APIView):
    """POST/DELETE /api/v1/workspace/groups/{id}/projects/[{project_id}/] (#519).

    Linking a group to a project confers the chosen role on every group member
    via the cascade (ADR-0087 §5).
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdmin]
    # Exempt from the archived-write invariant (#3414). This is a WORKSPACE surface —
    # mounted under `/workspace/groups/`, gated by `IsWorkspaceAdmin`, and the resource
    # written is the group's access list; the project is a link target. Archiving freezes
    # a plan's contents, not who may read it, and an admin must be able to add or remove
    # an archived project from a group while reorganizing access.
    #
    # Note the asymmetry with `ProjectMembershipViewSet`, which DOES carry
    # `IsProjectNotArchived`: the two surfaces disagree about whether access
    # administration is a project write. Reconciling them is a product decision, not a
    # side effect of this invariant — see the MR for #3414.
    archived_write_exempt = (
        "workspace-level group access administration: the write is the group's access "
        "list and archiving freezes a plan's contents, not who may read it"
    )

    def _get_group_or_404(self, group_id: str) -> Group:
        return get_object_or_404(Group, pk=group_id, is_deleted=False)

    @extend_schema(request=GroupProjectWriteSerializer, responses={201: GroupSerializer})
    def post(self, request: Request, group_id: str) -> Response:
        from trueppm_api.apps.projects.models import Project

        group = self._get_group_or_404(group_id)
        serializer = GroupProjectWriteSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        project = get_object_or_404(
            Project, pk=serializer.validated_data["project"], is_deleted=False
        )
        with transaction.atomic():
            GroupProject.objects.update_or_create(
                group=group,
                project=project,
                defaults={
                    "role": serializer.validated_data["role"],
                    # IsAuthenticated guarantees a concrete User, not AnonymousUser.
                    "added_by": request.user,  # type: ignore[misc]
                },
            )
            services.reconcile_group_access(group.pk)
        return Response(_build_group_dict(group), status=status.HTTP_201_CREATED)

    def delete(self, request: Request, group_id: str, project_id: str) -> Response:
        group = self._get_group_or_404(group_id)
        with transaction.atomic():
            GroupProject.objects.filter(group=group, project_id=project_id).delete()
            services.reconcile_group_access(group.pk)
        return Response(status=status.HTTP_204_NO_CONTENT)


# ---------------------------------------------------------------------------
# #641 — Workspace lifecycle: transfer ownership / export (ADR-0174)
# (Workspace hard-delete is ``WorkspaceSettingsView.delete`` above.)
# ---------------------------------------------------------------------------


# The Add/Remove subclasses narrow the verbs: a bare ``GroupMemberView`` answered both
# verbs on both routes, so ``DELETE .../members/`` and ``POST .../members/{user_id}/``
# died with a ``TypeError`` (500) on the missing/unexpected kwarg. Narrowing makes the
# wrong verb a 405 and keeps the published schema to the operations that exist (as
# ``TaskLabelAttachView`` does). The docstrings below are published as each operation's
# description, so they stay user-facing.
class GroupMemberAddView(GroupMemberView):
    """Add a user to the group."""

    http_method_names = ["post", "options"]


class GroupMemberRemoveView(GroupMemberView):
    """Remove a user from the group."""

    http_method_names = ["delete", "options"]


class GroupProjectAddView(GroupProjectView):
    """Link the group to a project.

    Confers the chosen role on every group member via the cascade (ADR-0087 §5).
    """

    http_method_names = ["post", "options"]


class GroupProjectRemoveView(GroupProjectView):
    """Unlink the group from a project.

    Withdraws the role it conferred on every group member via the cascade (ADR-0087 §5).
    """

    http_method_names = ["delete", "options"]


class TransferOwnershipView(IdempotencyMixin, APIView):
    """POST /api/v1/workspace/transfer-ownership/ — hand the workspace to a member.

    Owner only. The target must already be an active member; the current owner is
    demoted to Admin (#641). Mirrors the project transfer action.
    """

    permission_classes = [IsAuthenticated, IsNotTokenAuthenticated, IsWorkspaceOwner]

    @extend_schema(
        request=TransferOwnershipSerializer,
        responses={
            200: OpenApiResponse(
                response={
                    "type": "object",
                    "properties": {
                        "detail": {"type": "string"},
                        "new_owner_user_id": {"type": "integer"},
                    },
                    "required": ["detail", "new_owner_user_id"],
                },
                description="Ownership transferred.",
            )
        },
    )
    def post(self, request: Request) -> Response:
        serializer = TransferOwnershipSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        new_owner_id = serializer.validated_data["new_owner_user_id"]

        try:
            new_owner = User.objects.get(pk=new_owner_id)
        except User.DoesNotExist:
            # Same status and body as a non-member (#4596): a distinct 404 would
            # let the owner enumerate which integer user ids exist.
            return Response(
                {"detail": services.WORKSPACE_OWNER_NOT_MEMBER_DETAIL},
                status=status.HTTP_400_BAD_REQUEST,
            )

        try:
            services.transfer_workspace_ownership(new_owner=new_owner, actor=request.user)
        except DjangoValidationError as exc:
            detail = exc.messages[0] if exc.messages else str(exc)
            # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
            return Response({"detail": detail}, status=status.HTTP_400_BAD_REQUEST)

        return Response(
            {"detail": "Workspace ownership transferred.", "new_owner_user_id": new_owner_id}
        )


class WorkspaceExportView(IdempotencyMixin, APIView):
    """GET lists recent export jobs; POST queues a new full export (#641). Owner only."""

    permission_classes = [IsAuthenticated, IsNotTokenAuthenticated, IsWorkspaceOwner]
    # Standard page-number envelope so the job list matches every other list
    # endpoint's {count,next,previous,results} shape — the previous bare ``[:20]``
    # slice gave an integrator no way to tell a truncated list from a complete one
    # (#1355). Bounded in practice by the export-retention purge.
    pagination_class = PageNumberPagination

    @extend_schema(responses={200: WorkspaceExportJobSerializer(many=True)})
    def get(self, request: Request) -> Response:
        # Explicit order: pagination over an unordered queryset can repeat/skip rows across pages.
        jobs = WorkspaceExportJob.objects.order_by("-created_at", "-id")
        paginator = self.pagination_class()
        page = paginator.paginate_queryset(jobs, request, view=self)
        data = WorkspaceExportJobSerializer(page if page is not None else jobs, many=True).data
        return paginator.get_paginated_response(data)

    @extend_schema(request=None, responses={202: WorkspaceExportJobSerializer})
    def post(self, request: Request) -> Response:
        job = services.enqueue_workspace_export(requested_by=request.user)
        return Response(WorkspaceExportJobSerializer(job).data, status=status.HTTP_202_ACCEPTED)


class WorkspaceExportDetailView(APIView):
    """GET /api/v1/workspace/export/{job_id}/ — poll an export's status (#641). Owner only."""

    permission_classes = [IsAuthenticated, IsNotTokenAuthenticated, IsWorkspaceOwner]

    @extend_schema(responses={200: WorkspaceExportJobSerializer})
    def get(self, request: Request, job_id: str) -> Response:
        job = get_object_or_404(WorkspaceExportJob, pk=job_id)
        return Response(WorkspaceExportJobSerializer(job).data)


class WorkspaceExportDownloadView(APIView):
    """GET /api/v1/workspace/export/{job_id}/download/ — stream the archive (#641).

    Owner only and authenticated — the archive contains every project's data, so it
    is never served from a raw, unauthenticated storage URL. ``409`` if not ready,
    ``410 Gone`` once the link has expired.
    """

    permission_classes = [IsAuthenticated, IsNotTokenAuthenticated, IsWorkspaceOwner]

    @extend_schema(
        responses={
            (200, "application/gzip"): OpenApiResponse(
                response=OpenApiTypes.BINARY,
                description="The archive bytes (``application/gzip``).",
            ),
            409: OpenApiResponse(description="Export is not ready yet (still queued/running)."),
            410: OpenApiResponse(description="This export has expired. Request a new one."),
        },
    )
    def get(self, request: Request, job_id: str) -> Any:
        job = get_object_or_404(WorkspaceExportJob, pk=job_id)
        return stream_export_job_or_error(
            job,
            success_status=ExportJobStatus.SUCCESS,
            filename=f"workspace-export-{job.id}.tar.gz",
        )


class AuditEventCursorPagination(CursorPagination):
    """Stable, depth-independent pagination for the unbounded audit log (ADR-0157).

    Cursor (not page-number) pagination because the log grows without bound and is
    appended to concurrently — a cursor keyed on ``created_at`` stays correct under
    inserts and is O(1) regardless of how deep the reader scrolls.
    """

    ordering = "-created_at"
    page_size = 50
    page_size_query_param = "page_size"
    max_page_size = 200


def _parse_audit_bound(value: str) -> Any:
    """Parse a ``since``/``until`` filter into an aware datetime, or raise 400.

    Accepts an ISO-8601 datetime or a bare date (interpreted as midnight). A naive
    value is made timezone-aware in the active timezone.
    """
    import datetime as _datetime

    parsed = parse_datetime(value)
    if parsed is None:
        as_date = parse_date(value)
        if as_date is None:
            raise ValidationError({"detail": f"Invalid date/time value: {value!r}."})
        parsed = _datetime.datetime.combine(as_date, _datetime.time.min)
    if timezone.is_naive(parsed):
        parsed = timezone.make_aware(parsed)
    bounded = normalize_instant(parsed)
    if bounded is None:
        raise ValidationError({"detail": f"Date/time value out of range: {value!r}."})
    return bounded


class WorkspaceAuditEventListView(APIView):
    """GET /api/v1/workspace/audit-events/ — operational audit log (ADR-0157, #859).

    Owner/Admin only (``IsWorkspaceAuditViewer``). Cursor-paginated, newest first.
    Optional filters, all ANDed: ``?event_type=`` (an ``AuditEventType`` value),
    ``?actor=`` (user id), ``?since=`` / ``?until=`` (ISO-8601 on ``created_at``).
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAuditViewer]

    @extend_schema(
        parameters=[
            OpenApiParameter(
                "event_type",
                str,
                enum=AuditEventType.values,
                description="Filter to a single AuditEventType value; unknown is a 400.",
            ),
            OpenApiParameter("actor", int, description="Filter by actor user id."),
            OpenApiParameter(
                "since", str, description="Only events at/after this ISO-8601 instant."
            ),
            OpenApiParameter(
                "until", str, description="Only events at/before this ISO-8601 instant."
            ),
            *CURSOR_PAGINATION_PARAMETERS,
        ],
        # The handler paginates (``AuditEventCursorPagination.get_paginated_response``),
        # so the 200 body is a cursor envelope, NOT a bare array. drf-spectacular's
        # auto-wrap only fires for a view with a class-level ``pagination_class``;
        # this is a plain APIView that instantiates its paginator inline, so the
        # heuristic never saw it and ``AuditEventSerializer(many=True)`` published a
        # ``type: array`` no response can satisfy — a generated SDK iterating the
        # result broke on the first call (#2583). Declare the envelope explicitly.
        # Cursor pagination carries no ``count`` (that is the point of a cursor).
        responses={
            200: inline_serializer(
                name="AuditEventCursorPage",
                fields={
                    "next": serializers.URLField(allow_null=True),
                    "previous": serializers.URLField(allow_null=True),
                    "results": AuditEventSerializer(many=True),
                },
            )
        },
        # Pinned: drf-spectacular derives the operationId's `_list`/`_retrieve`
        # suffix from whether the 200 is a ``many=True`` serializer, so replacing
        # the (wrong) array with the envelope silently renamed
        # ``v1_workspace_audit_events_list`` to ``…_retrieve``. operationId is the
        # method name in a generated client, so that rename would break every
        # existing caller — trading the bug this fixes for the same bug in a new
        # place. Also keeps the summary honest: this lists events, it does not
        # retrieve one.
        operation_id="v1_workspace_audit_events_list",
        summary="List workspace audit events",
    )
    def get(self, request: Request) -> Response:
        qs = AuditEvent.objects.select_related("actor").all()

        event_type = request.query_params.get("event_type")
        if event_type:
            if event_type not in AuditEventType.values:
                raise ValidationError({"detail": f"Unknown event_type: {event_type!r}."})
            qs = qs.filter(event_type=event_type)

        actor = request.query_params.get("actor")
        if actor:
            try:
                actor_id = int(actor)
            except (TypeError, ValueError) as exc:
                raise ValidationError({"detail": "actor must be an integer user id."}) from exc
            qs = qs.filter(actor_id=actor_id)

        since = request.query_params.get("since")
        if since:
            qs = qs.filter(created_at__gte=_parse_audit_bound(since))
        until = request.query_params.get("until")
        if until:
            qs = qs.filter(created_at__lte=_parse_audit_bound(until))

        paginator = AuditEventCursorPagination()
        page = paginator.paginate_queryset(qs, request, view=self)
        data = AuditEventSerializer(page, many=True).data
        return paginator.get_paginated_response(data)
