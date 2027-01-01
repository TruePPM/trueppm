"""Views for the profiles app (ADR-0129).

Exposes the caller's own app preferences at ``/auth/me/profile/``. There is no
``:id`` in the path and the view only ever touches ``request.user``'s row, so
there is no IDOR surface — a user can read and write only their own profile.
"""

from __future__ import annotations

from dataclasses import asdict
from typing import Any, cast

from django.contrib.auth.models import User
from django.shortcuts import get_object_or_404
from drf_spectacular.utils import OpenApiResponse, extend_schema
from rest_framework.exceptions import NotFound, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsProjectAdmin,
    IsProjectMember,
    IsProjectNotArchived,
    McpReadableViewMixin,
    McpScope,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.profiles import pin_order, services
from trueppm_api.apps.profiles.models import UserPin, UserProfile
from trueppm_api.apps.profiles.serializers import (
    ApplySeedRequestSerializer,
    GettingStartedSerializer,
    PinnedItemSerializer,
    PinReorderSerializer,
    ProjectViewsDefaultSerializer,
    ProjectViewsErrorSerializer,
    ProjectViewSetSerializer,
    ProjectViewsPatchSerializer,
    SeedDiffSerializer,
    UserProfileSerializer,
)
from trueppm_api.apps.projects.models import Project, is_agent_token
from trueppm_api.apps.projects.program_access import program_of
from trueppm_api.core.deprecation import (
    CONTRACT_05_DEPRECATED_AT,
    CONTRACT_05_SUNSET,
    Deprecation,
    mark_deprecated,
)
from trueppm_api.core.openapi import validation_envelope_400

#: ``hidden_views`` deprecation (ADR-1478 §6.2, RFC 9745 / RFC 8594). The field is removed
#: one minor release after 0.5; the Sunset date is that release's planning date.
HIDDEN_VIEWS_DEPRECATION = "@1795478400"  # 2026-11-24T00:00:00Z
HIDDEN_VIEWS_SUNSET = "Thu, 01 Jul 2027 00:00:00 GMT"
HIDDEN_VIEWS_DEPRECATION_LINK = (
    '<https://docs.trueppm.com/features/view-focus/#suggested-views-per-focus>; rel="deprecation"; '
    'type="text/html"'
)


def with_hidden_views_deprecation(response: Response) -> Response:
    """Mark a response that carries the deprecated ``hidden_views`` field."""

    response["Deprecation"] = HIDDEN_VIEWS_DEPRECATION
    response["Sunset"] = HIDDEN_VIEWS_SUNSET
    response["Link"] = HIDDEN_VIEWS_DEPRECATION_LINK
    return response


class MyProfileView(APIView):
    """GET/PATCH ``/api/v1/auth/me/profile/`` — the caller's own app preferences.

    The profile row is created lazily, so a user who has never set a preference
    reads the default (``default_landing="auto"``) without a backfill.
    """

    permission_classes = [IsAuthenticated]

    def _get_profile(self, request: Request) -> UserProfile:
        # IsAuthenticated guarantees a concrete user here; narrow off the
        # User | AnonymousUser union for the FK lookup.
        user = cast(User, request.user)
        profile, _ = UserProfile.objects.get_or_create(user=user)
        return profile

    @extend_schema(responses={200: UserProfileSerializer})
    def get(self, request: Request) -> Response:
        return with_hidden_views_deprecation(
            Response(UserProfileSerializer(self._get_profile(request)).data)
        )

    @extend_schema(request=UserProfileSerializer, responses={200: UserProfileSerializer})
    def patch(self, request: Request) -> Response:
        serializer = UserProfileSerializer(
            self._get_profile(request), data=request.data, partial=True
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return with_hidden_views_deprecation(Response(serializer.data))


class MyPinnedView(APIView):
    """GET ``/api/v1/me/pinned/`` — the caller's own pinned items (#2390).

    Returns projects and programs in one merged list, in the caller's own order
    (ADR-1740), so the rail can render its single flat jump group without two
    round-trips. Pins list only what the caller can open (``pin_order.openable_pins``).

    **Self-scoped by construction.** The queryset filters on ``request.user`` and
    takes no user parameter, so there is no shape of this request that returns
    another person's pins (ADR-0627 §D5). ``pinned_at`` is exposed here and
    *only* here — never on a shared Project/Program payload — because a recency
    timestamp visible to a teammate is precisely what would let a pin be read as
    an engagement metric.
    """

    permission_classes = [IsAuthenticated]

    @extend_schema(
        summary="List the requesting user's pinned projects and programs",
        description=(
            "Returns **only the requesting user's own** pins, in the order they "
            "arranged them. Pins never arranged come after those, most recently "
            "pinned first. Pins list only what the caller can open: a pin whose "
            "project or program they cannot open is left out, and returns to its "
            "place when they can. There is no parameter that selects another user, and "
            "no endpoint anywhere reports who pinned an item or how many users "
            "pinned it. A pin is a private wayfinding preference."
        ),
        responses={200: PinnedItemSerializer(many=True)},
    )
    def get(self, request: Request) -> Response:
        return _pinned_response(request)


class MyPinnedReorderView(IdempotencyMixin, APIView):
    """POST ``/api/v1/me/pinned/reorder/`` — move one of the caller's own pins (ADR-1740).

    The body names a pin and an anchor, never a number: the rank is computed here under
    a lock on the caller's pins, so two tabs moving pins at once cannot interleave.

    **Self-scoped by construction**, like :class:`MyPinnedView`: every id is looked up
    among ``request.user``'s pins. An id that is not one of them is a 404 with the same
    body whether another person pinned it, nobody did, or it does not exist, so the
    endpoint cannot be used to ask who pinned what (ADR-0627 §D5).
    """

    permission_classes = [IsAuthenticated]

    @extend_schema(
        summary="Move one of the requesting user's pins",
        description=(
            "Places the pinned item `id` directly before or after another of the "
            "caller's own pins, or last. Send exactly one of `before_id`, `after_id` "
            "or `to_end: true`. The server computes the order and returns the whole "
            "list, less any pin the caller cannot open. An `id` the caller has not "
            "pinned is a 404; an anchor they have not pinned is a 400. "
            "The order is private to the caller."
        ),
        request=PinReorderSerializer,
        responses={
            200: PinnedItemSerializer(many=True),
            400: validation_envelope_400(
                "Not exactly one anchor, a malformed id, or an anchor the caller has not pinned."
            ),
            404: OpenApiResponse(description="`id` is not one of the caller's pins."),
        },
    )
    def post(self, request: Request) -> Response:
        user = cast(User, request.user)
        body = PinReorderSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        try:
            pin_order.reorder_pin(
                user,
                data["id"],
                before_id=data.get("before_id"),
                after_id=data.get("after_id"),
            )
        except pin_order.PinNotFound as exc:
            raise NotFound("That item is not one of your pins.") from exc
        except pin_order.PinAnchorInvalid as exc:
            raise ValidationError({exc.field: [exc.message]}) from exc
        return _pinned_response(request)


def _pinned_response(request: Request) -> Response:
    """The pins the caller can open, in their own order; the body every pin route returns."""
    items = [
        item for pin in pin_order.openable_pins(request) if (item := _pinned_item(pin)) is not None
    ]
    return Response(PinnedItemSerializer(items, many=True).data)


#: ``/auth/me/pinned/`` was the only per-user collection under ``/auth/me/``; every
#: sibling (``/me/recent-projects/`` and the rest) lives under ``/me/``.
PINNED_ALIAS_DEPRECATION = Deprecation(
    deprecated_at=CONTRACT_05_DEPRECATED_AT,
    sunset=CONTRACT_05_SUNSET,
    replacement="/api/v1/me/pinned/",
)


class LegacyMyPinnedView(MyPinnedView):
    """GET ``/api/v1/auth/me/pinned/`` — deprecated alias of ``/me/pinned/`` (#4289).

    Serves the identical body and adds the deprecation headers, so a client built
    against 0.4 keeps working for the window in `api/stability.md`.
    """

    @extend_schema(
        summary="List the requesting user's pinned items (deprecated alias)",
        description=(
            "Deprecated alias of `GET /api/v1/me/pinned/`, with an identical body. "
            "Responses carry `Deprecation`, `Sunset` and a `Link` to the "
            "replacement. Earliest removal: 0.6."
        ),
        deprecated=True,
        responses={200: PinnedItemSerializer(many=True)},
    )
    def get(self, request: Request) -> Response:
        return mark_deprecated(super().get(request), PINNED_ALIAS_DEPRECATION)


def _pinned_item(pin: UserPin) -> dict[str, Any] | None:
    """Flatten one UserPin row into the merged wire shape.

    Projects carry their parent program's id/name so the rail can render the
    "Program › Project" breadcrumb without a second lookup; programs leave both
    null.

    Returns ``None`` for a row with neither target. The XOR CheckConstraint makes
    that unreachable, but the constraint is invisible to the type checker and a
    silently skipped row is a better failure than a 500 on the whole rail.
    """
    project = pin.project
    if project is not None:
        program = program_of(project)
        return {
            "kind": "project",
            "id": str(project.pk),
            "name": project.name,
            "code": None,
            "program_id": str(program.pk) if program is not None else None,
            "program_name": (
                program.name
                if program is not None and getattr(pin, "program_name_visible", False)
                else None
            ),
            "pinned_at": pin.pinned_at,
            "position": pin.position,
        }
    owning_program = pin.program
    if owning_program is None:
        return None
    return {
        "kind": "program",
        "id": str(owning_program.pk),
        "name": owning_program.name,
        "code": owning_program.code,
        "program_id": None,
        "program_name": None,
        "pinned_at": pin.pinned_at,
        "position": pin.position,
    }


_LAST_PLAN_LAYOUT = OpenApiResponse(
    response=ProjectViewsErrorSerializer,
    description=(
        "`code: last_plan_layout`: the write would leave Plan with no layout. A body "
        "that fails validation returns the standard field-error shape instead."
    ),
)


#: The same refusal on a write that also takes a body, which can be rejected before
#: the layout rule is reached (a parse or field error, ``{"detail"}`` or a field map).
#: ``anyOf`` keeps the typed ``last_plan_layout`` branch beside the standard
#: envelope; the bodyless reset above is what registers the component (#5093).
_LAST_PLAN_LAYOUT_OR_INVALID = OpenApiResponse(
    response={
        "anyOf": [
            {"$ref": "#/components/schemas/ProjectViewsError"},
            validation_envelope_400("The body failed validation.").response,
        ]
    },
    description=(
        "`code: last_plan_layout`: the write would leave Plan with no layout. A body "
        "that fails validation returns the standard field-error shape instead."
    ),
)


def _last_plan_layout_response() -> Response:
    return Response(
        {
            "code": "last_plan_layout",
            "detail": "Plan needs at least one layout. Show another layout first.",
        },
        status=400,
    )


class _ProjectViewsBase(APIView):
    """Shared scope for ``/projects/{id}/views/`` (ADR-1478 §5).

    **Self-scoped by construction.** Every read and write targets the requesting
    user's own ``ProjectViewState`` row; no parameter names another user, so there is
    no IDOR surface. ``IsProjectMember`` gates the route on live membership: any role
    (Viewer and up) may read and change *their own* navigation preference, which is not
    project data and writes nothing another member sees.
    """

    permission_classes = [IsAuthenticated, IsProjectMember]
    project_url_kwarg = "pk"

    #: An archived project is still opened and read, so its tabs must stay
    #: customizable. These writes touch only the caller's own navigation row, never
    #: project data, which is what archiving freezes.
    archived_write_exempt = (
        "Per-user navigation preference on the caller's own row; archiving freezes "
        "project data, not how a member arranges their tabs."
    )

    def _project(self, pk: Any) -> Project:
        return get_object_or_404(
            Project.objects.only("id", "methodology", "default_hidden_views"),
            pk=pk,
            is_deleted=False,
        )


class ProjectViewsView(McpReadableViewMixin, IdempotencyMixin, _ProjectViewsBase):
    """GET/PATCH ``/projects/{id}/views/`` — the caller's resolved view set.

    GET seeds on the first read for this ``(user, project)`` and fails open (ADR-1478
    §4). The web renders the result and never resolves precedence itself. Readable by
    MCP as ``get_project_views``: the "why can't I see Sprints?" fact.
    """

    # ADR-0678: projects/<pk>/views/ declares project_url_kwarg, so PATH scope.
    mcp_scope = McpScope.PATH

    @extend_schema(
        summary="Get my resolved view set for a project",
        responses={200: ProjectViewSetSerializer},
    )
    def get(self, request: Request, pk: Any) -> Response:
        # An agent read never seeds (ai-review): see resolve_project_views(persist=).
        resolved = services.resolve_project_views(
            request.user, self._project(pk), persist=not is_agent_token(request.auth)
        )
        return Response(ProjectViewSetSerializer(asdict(resolved)).data)

    @extend_schema(
        summary="Change my view state for a project",
        request=ProjectViewsPatchSerializer,
        responses={200: ProjectViewSetSerializer, 400: _LAST_PLAN_LAYOUT_OR_INVALID},
    )
    def patch(self, request: Request, pk: Any) -> Response:
        project = self._project(pk)
        body = ProjectViewsPatchSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        data = body.validated_data
        if "key" in data:
            try:
                services.set_view_hidden(request.user, project, data["key"], data["hidden"])
            except services.LastPlanLayoutError:
                return _last_plan_layout_response()
        services.update_view_state_flags(
            request.user,
            project,
            seed_line_dismissed=bool(data.get("seed_line_dismissed")),
            lens_offer_dismissed=data.get("lens_offer_dismissed"),
            last_layouts=data.get("last_layouts"),
            board_prefs=data.get("board_prefs"),
            sprint_card_seen=data.get("sprint_card_seen"),
            clear_seed=bool(data.get("clear_seed")),
            use_project_default=bool(data.get("use_project_default")),
        )
        resolved = services.resolve_project_views(request.user, project)
        return Response(ProjectViewSetSerializer(asdict(resolved)).data)


class ProjectViewsApplySeedView(IdempotencyMixin, _ProjectViewsBase):
    """POST ``/projects/{id}/views/apply-seed/`` — preview or apply a lens's seed (1C).

    Rewrites only ``seed`` entries; the caller's own choices come back as ``kept``.
    ``dry_run`` defaults to true so a bare POST never changes anything.
    """

    @extend_schema(
        summary="Preview or apply a lens's view suggestions",
        request=ApplySeedRequestSerializer,
        responses={200: SeedDiffSerializer, 400: _LAST_PLAN_LAYOUT_OR_INVALID},
    )
    def post(self, request: Request, pk: Any) -> Response:
        project = self._project(pk)
        body = ApplySeedRequestSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        try:
            diff = services.apply_lens_seed(
                request.user,
                project,
                body.validated_data["lens"],
                dry_run=body.validated_data["dry_run"],
            )
        except services.LastPlanLayoutError:
            return _last_plan_layout_response()
        return Response(SeedDiffSerializer(diff).data)


class ProjectViewsResetView(IdempotencyMixin, _ProjectViewsBase):
    """POST ``/projects/{id}/views/reset/`` — restore the current lens's suggestions.

    Rewrites ``seed`` entries only; the caller's own choices are left alone.
    """

    @extend_schema(
        summary="Reset my views to my lens's suggestions",
        request=None,
        responses={200: SeedDiffSerializer, 400: _LAST_PLAN_LAYOUT},
    )
    def post(self, request: Request, pk: Any) -> Response:
        try:
            diff = services.reset_project_views(request.user, self._project(pk))
        except services.LastPlanLayoutError:
            return _last_plan_layout_response()
        return Response(SeedDiffSerializer(diff).data)


class ProjectViewsDefaultView(IdempotencyMixin, APIView):
    """PUT/DELETE ``/projects/{id}/views/default/``: the project's default view set.

    Admin+ only: unlike the rest of ``/views/`` this changes what other members see
    when they have made no choice of their own (ADR-1801). It is navigation, not
    access, and a member's own choice always outranks it. Returns the caller's
    resolved set.
    """

    permission_classes = [IsAuthenticated, IsProjectAdmin, IsProjectNotArchived]
    project_url_kwarg = "pk"

    def _write(self, request: Request, pk: Any, hidden_views: list[str] | None) -> Response:
        # Full row: ``save()`` records history and the sync version from it.
        project = get_object_or_404(Project, pk=pk, is_deleted=False)
        try:
            services.set_project_default_views(project, hidden_views)
        except services.LastPlanLayoutError:
            return _last_plan_layout_response()
        resolved = services.resolve_project_views(request.user, project)
        return Response(ProjectViewSetSerializer(asdict(resolved)).data)

    @extend_schema(
        summary="Set the project's default view set",
        request=ProjectViewsDefaultSerializer,
        responses={200: ProjectViewSetSerializer, 400: _LAST_PLAN_LAYOUT_OR_INVALID},
    )
    def put(self, request: Request, pk: Any) -> Response:
        body = ProjectViewsDefaultSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        return self._write(request, pk, body.validated_data["hidden_views"])

    @extend_schema(
        summary="Clear the project's default view set",
        request=None,
        responses={200: ProjectViewSetSerializer},
    )
    def delete(self, request: Request, pk: Any) -> Response:
        return self._write(request, pk, None)


class MyGettingStartedView(APIView):
    """GET ``/api/v1/auth/me/getting-started/`` — the checklist's workspace facts.

    Read by the shell's getting-started checklist (#1413) so the three items derive
    from live state the server owns (API-first) rather than from list payloads the
    client would have to page through. No rows are serialized. The query count is
    fixed by the caller's state, not by data volume: a project count, the newest
    project, a teammate probe, then (only when there is no teammate) the workspace
    role plus an invite probe for an admin, and (only when the caller is on a
    project) a task probe plus, if it found one, a dependency probe. That is three
    to seven queries, each an aggregate or ``exists`` that can stop at the first
    row, so nothing grows with projects, tasks or dependencies.

    Scope is the caller's own view of the workspace: project facts count only
    projects the caller is a member of, and a pending invite counts only for a
    workspace admin, because invites are ADMIN+-readable everywhere else (#1724). A
    non-admin therefore learns nothing here that their own membership does not
    already show them.
    """

    permission_classes = [IsAuthenticated]

    @extend_schema(responses={200: GettingStartedSerializer})
    def get(self, request: Request) -> Response:
        from django.utils import timezone

        from trueppm_api.apps.access.models import ProjectMembership
        from trueppm_api.apps.projects.metric_provenance import forecast_commitment_facts
        from trueppm_api.apps.projects.models import Dependency, Project, Task
        from trueppm_api.apps.workspace.models import (
            InviteStatus,
            MemberStatus,
            WorkspaceInvite,
            WorkspaceMembership,
        )
        from trueppm_api.apps.workspace.permissions import is_workspace_admin

        user = cast(User, request.user)
        # Project has no creation timestamp; the caller's membership ``joined_at`` is
        # the creation instant for a project they made (perform_create grants OWNER)
        # and the arrival instant for one they were added to, which is the project
        # "Build a schedule" should point a new admin at either way.
        #
        # ``live()`` is the revoked-membership floor: revoking access soft-deletes the
        # row, so without it a project the caller lost still counts and can be chosen as
        # the "Build a schedule" target. The project id breaks a ``joined_at`` tie (a
        # bulk add stamps one instant) so the same project is named on every poll.
        live = ProjectMembership.live().filter(
            user=user, project__is_archived=False, project__is_deleted=False
        )
        project_count = live.values("project_id").distinct().count()
        newest = (
            live.order_by("-joined_at", "-project_id").values_list("project_id", flat=True).first()
        )

        teammate = (
            WorkspaceMembership.objects.filter(status=MemberStatus.ACTIVE, is_deleted=False)
            .exclude(user=user)
            .exists()
        )
        # The invite fact is ADMIN+-only; ask the shared resolver rather than
        # re-deriving the role, so a removed admin row or a bootstrap superuser
        # (implicit OWNER) answers exactly as the invites endpoint does.
        if not teammate and is_workspace_admin(user):
            teammate = WorkspaceInvite.objects.filter(
                status=InviteStatus.PENDING, expires_at__gt=timezone.now()
            ).exists()

        has_items = has_deps = has_commitment = False
        if newest is not None:
            has_items = Task.objects.filter(project_id=newest, is_deleted=False).exists()
            has_deps = (
                has_items
                and Dependency.objects.filter(sync_project_id=newest, is_deleted=False).exists()
            )
            # Asked of the rule the health band uses, so the item cannot read Done on a
            # project whose health still says "no commitment".
            facts = forecast_commitment_facts(
                Project.objects.select_related("program").get(pk=newest),
                p80=None,
                p80_at_day_start=None,
                calendar_for=None,
            )
            has_commitment = facts["commitment_source"] != "none"

        data = {
            "project_count": project_count,
            "teammate_invited": teammate,
            "schedule_project_id": newest,
            "schedule_has_items": has_items,
            "schedule_has_dependencies": has_deps,
            "commitment_set": has_commitment,
        }
        return Response(GettingStartedSerializer(data).data)
