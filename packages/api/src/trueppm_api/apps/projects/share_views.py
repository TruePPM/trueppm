"""API views for public read-only board share links (#283, ADR-0245).

Three authenticated management routes (Admin+, project-scoped) plus one public,
unauthenticated, read-only board endpoint. The public view mirrors
``InviteAcceptView``: ``AllowAny`` + no authentication + a dedicated anon throttle
+ enumeration-safe generic errors.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from typing import Any

from django.shortcuts import get_object_or_404
from drf_spectacular.utils import OpenApiResponse, extend_schema, inline_serializer
from rest_framework import serializers, status
from rest_framework.permissions import AllowAny, BasePermission, IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import AnonRateThrottle, BaseThrottle, UserRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsNotTokenAuthenticated,
    IsProjectAdmin,
    IsProjectNotArchived,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects import share_services, status_update_services
from trueppm_api.apps.projects.models import Project, ShareContentKind, ShareLink, StatusUpdateRag
from trueppm_api.apps.projects.share_serializers import (
    ShareLinkCreateResponseSerializer,
    ShareLinkCreateSerializer,
    ShareLinkSerializer,
)
from trueppm_api.apps.projects.sharing_settings import public_sharing_instance_enabled
from trueppm_api.core.credential_cutoff import lock_and_recheck_credential_cutoff
from trueppm_api.core.schema_fields import DecimalStringField

# Uniform 404 detail — the kill switch, an unknown token, and a policy-disabled
# link must all be indistinguishable to the recipient.
_LINK_UNAVAILABLE_DETAIL = "This share link isn't available."


class ShareLinkMintThrottle(UserRateThrottle):
    """Caps how fast one account can mint share links (bounds link-spraying)."""

    scope = "share_mint"


class ShareLinkAccessThrottle(AnonRateThrottle):
    """Defense-in-depth rate limit on the unauthenticated public board endpoint.

    The 256-bit token is already non-enumerable; this bounds scraping/abuse of a
    legitimately-shared (or leaked) link so it can't become an unauthenticated,
    unthrottled load source on a self-hosted box (Omar's VoC concern).
    """

    scope = "share_access"


def _sharing_enabled() -> bool:
    """Instance kill switch (ADR-0245). Operators disable public sharing org-wide."""
    return public_sharing_instance_enabled()


def _public_sharing_allowed(project: Project) -> bool:
    """View-side alias of ``share_services.public_sharing_allowed`` (ADR-0135).

    The view keeps its own pre-check to return the specific 403 body; the service
    enforces the same policy again at mint time as the backstop.
    """
    return share_services.public_sharing_allowed(project)


class ProjectShareLinkListCreateView(IdempotencyMixin, APIView):
    """GET/POST ``/api/v1/projects/{project_pk}/share-links/`` — Admin+ only.

    GET lists the project's *active* links (revoked links drop out). POST mints a
    new link and returns the raw token exactly once. Not idempotent-cached: caching the
    response would store the raw token (see ``idempotency_exempt``).
    """

    permission_classes = [IsAuthenticated, IsProjectAdmin]  # noqa: RUF012
    # POST returns the raw token exactly once; a cached Idempotency-Key replay would
    # re-serve it from IdempotencyKey.response_body for the retention window (#4531).
    # Same opt-out as the other one-time-secret mint paths.
    idempotency_exempt = True
    # Read by the OpenAPI hook (``get_permissions`` is invisible to schema
    # generation): POST refuses API tokens, so it must not advertise their schemes.
    token_refused_methods = frozenset({"POST"})

    def get_permissions(self) -> list[BasePermission]:
        # Minting a new public link is a write, so block it on an archived
        # (hard read-only) project — matching the ProjectApiToken convention.
        # Listing stays allowed on an archived project (it is a read).
        perms: list[BasePermission] = [IsAuthenticated(), IsProjectAdmin()]
        if self.request.method in self.token_refused_methods:
            perms.append(IsProjectNotArchived())
            # IsNotTokenAuthenticated (#2939): minting a share link is minting a
            # durable public-access grant, same shape as #2878's PAT-manages-PAT
            # rule. Scoped to POST — GET only returns the ShareLinkSerializer's
            # metadata (never the raw token), so listing isn't a reconnaissance
            # step the way /me/api-tokens/'s GET is.
            perms.append(IsNotTokenAuthenticated())
        return perms

    def get_throttles(self) -> list[BaseThrottle]:
        # Only the mint (POST) is rate-limited; listing rides the default user rate.
        if self.request.method == "POST":
            return [ShareLinkMintThrottle()]
        return super().get_throttles()

    @extend_schema(
        summary="List active board share links for a project",
        responses={200: ShareLinkSerializer(many=True)},
    )
    def get(self, request: Request, project_pk: str) -> Response:
        project = get_object_or_404(Project, pk=project_pk, is_deleted=False)
        self.check_object_permissions(request, project)
        # select_related: ``created_by_name`` and ``status_update_seq`` read a row each.
        links = project.share_links.filter(revoked_at__isnull=True).select_related(
            "created_by", "status_update"
        )
        return Response(ShareLinkSerializer(links, many=True).data)

    @extend_schema(
        summary="Create a board share link (returns the raw token once)",
        request=ShareLinkCreateSerializer,
        responses={
            201: ShareLinkCreateResponseSerializer,
            403: OpenApiResponse(description="Public board sharing is disabled on this instance."),
        },
    )
    def post(self, request: Request, project_pk: str) -> Response:
        project = get_object_or_404(Project, pk=project_pk, is_deleted=False)
        self.check_object_permissions(request, project)
        # First lock taken: serializes the mint against a password-reset sweep (#4839).
        lock_and_recheck_credential_cutoff(request)
        if not _sharing_enabled():
            return Response(
                {"detail": "Public board sharing is disabled on this instance."},
                status=status.HTTP_403_FORBIDDEN,
            )
        if not _public_sharing_allowed(project):
            # The admin-level "Public sharing" policy (ADR-0135) is off for this
            # project (or an ancestor / an Enterprise org-wide lock) — respect it.
            return Response(
                {"detail": "Public sharing is turned off for this project."},
                status=status.HTTP_403_FORBIDDEN,
            )
        write = ShareLinkCreateSerializer(
            data=request.data, context={"project": project, "user": request.user}
        )
        write.is_valid(raise_exception=True)
        try:
            link, raw = share_services.mint_share_link(
                project,
                request.user,
                label=write.validated_data["label"],
                show_assignees=write.validated_data["show_assignees"],
                show_milestone_dates=write.validated_data["show_milestone_dates"],
                content_kind=write.validated_data["content_kind"],
                expires_at=write.validated_data["expires_at"],
                status_update=write.validated_data["status_update"],
                show_risks=write.validated_data["show_risks"],
                show_decisions=write.validated_data["show_decisions"],
                show_phases=write.validated_data["show_phases"],
            )
        except share_services.PublicSharingDisabledError:
            # Policy flipped off between the pre-check above and the mint; the
            # service refused. Same body as the pre-check, never a 500.
            return Response(
                {"detail": "Public sharing is turned off for this project."},
                status=status.HTTP_403_FORBIDDEN,
            )
        data: dict[str, Any] = dict(ShareLinkSerializer(link).data)
        # One-time reveal: the raw token and its relative path exist only here. The
        # web client composes the absolute URL from its own origin. The path segment
        # mirrors content_kind (/share/board/… or /share/schedule/…), but the token's
        # authority is bound to the (hash, content_kind) tuple, not the route.
        data["token"] = raw
        data["share_path"] = f"/share/{link.content_kind.replace('_', '-')}/{raw}"
        return Response(data, status=status.HTTP_201_CREATED)


class ProjectShareLinkRevokeView(IdempotencyMixin, APIView):
    """POST ``/api/v1/projects/{project_pk}/share-links/{link_id}/revoke/`` — Admin+.

    Idempotent soft-revoke. Works regardless of the instance kill switch (an
    operator disabling sharing should not strand an Admin from revoking an old link).
    Also carries the Idempotency-Key mixin (ADR-0170) like every other unsafe-method
    TruePPM view — mirrors ``ProjectApiTokenViewSet.destroy``, which is naturally
    idempotent too but still opts in rather than claiming ``idempotency_exempt``.
    """

    permission_classes = [IsAuthenticated, IsProjectAdmin]  # noqa: RUF012
    # Exempt from the archived-write invariant (#3414), for the same reason the kill
    # switch does not block it: revocation REMOVES access, and an archived project's
    # share links keep serving. `_serve_public_share` 410s a link whose project is in
    # Trash, not one whose project is archived — so gating revoke would leave an Admin
    # watching a live public link on a frozen plan with no way to kill it short of
    # unarchiving. Minting a link IS gated: `ProjectShareLinkListCreateView` carries
    # `IsProjectNotArchived`.
    archived_write_exempt = (
        "revocation only removes access; an archived project's links keep serving, so "
        "blocking revoke would strand an Admin with a live public link"
    )

    @extend_schema(
        summary="Revoke a board share link",
        request=None,
        responses={
            200: ShareLinkSerializer,
            404: OpenApiResponse(description="No such share link on this project."),
        },
    )
    def post(self, request: Request, project_pk: str, link_id: str) -> Response:
        project = get_object_or_404(Project, pk=project_pk, is_deleted=False)
        self.check_object_permissions(request, project)
        link = get_object_or_404(ShareLink, pk=link_id, project=project)
        share_services.revoke_share_link(link, request.user)
        link.refresh_from_db()
        return Response(ShareLinkSerializer(link).data)


def _serve_public_share(
    request: Request,
    token: str,
    content_kind: str,
    serialize: Callable[[ShareLink], dict[str, Any]],
    *,
    uniform_unavailable: bool = False,
    servable: Callable[[ShareLink], bool] | None = None,
) -> Response:
    """Shared serve path for a public read-only share token (#283, #1486).

    Board and schedule expose different projections but share an identical security
    envelope: instance kill switch → uniform ``404``; unknown/wrong-kind token →
    ``404``; revoked / expired / project in Trash → ``410``; ADR-0135 policy off
    → ``404``; otherwise a weak
    ``ETag`` + ``private, max-age=30`` so embeds re-poll cheaply. The wrong-kind
    firewall is the ``content_kind`` filter inside ``resolve_share_link``: a board
    token resolved here as ``SCHEDULE`` (or vice-versa) returns ``None`` → ``404``.

    ``uniform_unavailable`` (status-update links, #4803) folds every "gone" branch
    into the same 404 body as an unknown token, so the response cannot tell a holder
    of a revoked link from a guesser. ``servable`` is a last kind-specific check
    (the bound update exists and its snapshot still hashes to its digest); False is
    that same 404.
    """
    resp = _serve_public_share_inner(request, token, content_kind, serialize, servable)
    if uniform_unavailable and resp.status_code == status.HTTP_410_GONE:
        resp = Response(
            {"detail": _LINK_UNAVAILABLE_DETAIL},
            status=status.HTTP_404_NOT_FOUND,
        )
    if uniform_unavailable and "Cache-Control" not in resp:
        # Every response the envelope builds is private, the 404 included, so a
        # shared cache never holds one and the unavailable outcomes stay
        # byte-identical. The 429 and 405 DRF raises before ``get()`` runs get the
        # same headers from ``PublicStatusUpdateShareView.finalize_response``.
        resp["Cache-Control"] = "private, no-store"
    # A capability URL's page must never be indexed, whatever the outcome.
    resp["X-Robots-Tag"] = "noindex, nofollow"
    if "Referrer-Policy" not in resp:
        resp["Referrer-Policy"] = "no-referrer"
    return resp


def _serve_public_share_inner(
    request: Request,
    token: str,
    content_kind: str,
    serialize: Callable[[ShareLink], dict[str, Any]],
    servable: Callable[[ShareLink], bool] | None,
) -> Response:
    """The envelope's branches; see :func:`_serve_public_share`."""
    # Kill switch → uniform 404 (do not reveal the feature exists, and
    # retroactively disable every existing link while off).
    if not _sharing_enabled():
        return Response(
            {"detail": _LINK_UNAVAILABLE_DETAIL},
            status=status.HTTP_404_NOT_FOUND,
        )

    link = share_services.resolve_share_link(token, content_kind)
    if link is None:
        return Response(
            {"detail": _LINK_UNAVAILABLE_DETAIL},
            status=status.HTTP_404_NOT_FOUND,
        )
    if link.revoked_at is not None:
        return Response(
            {"detail": "This share link has been revoked."},
            status=status.HTTP_410_GONE,
        )
    if link.created_by is not None and not link.created_by.is_active:
        # Deactivation is a termination signal exactly like revocation (#4006):
        # `_revoke_offboarded_credentials` already revokes a link *row* when a
        # member is off-boarded through the app, but a deactivation that happens
        # any other way — Django admin, a shell, a future SCIM deprovision — never
        # calls it, and this view never re-checked the creator afterward. A link
        # minted by an account that is not active keeps serving forever unless
        # something remembers to revoke the row too. Checked at serve time (like
        # `link.project.is_deleted` below) rather than by revoking on deactivation,
        # so no code path has to remember to do it. `created_by` is nullable
        # (`on_delete=SET_NULL`) — a link whose creator was hard-deleted has no
        # creator left to have been deactivated, so it is not covered here.
        #
        # 410, not 404: same "intentionally gone" family as revocation — the
        # recipient already held a valid link and gets the same signal a revoke
        # would have produced.
        return Response(
            {"detail": "This share link has been revoked."},
            status=status.HTTP_410_GONE,
        )
    if link.is_expired:
        # Expiry and revocation are both "intentionally gone" → 410 (not 404), so
        # the recipient knows the link was real and asks the owner for a new one.
        return Response(
            {"detail": "This share link has expired."},
            status=status.HTTP_410_GONE,
        )
    if link.project.is_deleted:
        # Trash means gone, publicly too (#2607). Moving a project to Trash used
        # to leave its public links serving, so an owner who "removed" a project
        # was still publishing it to anyone holding a link.
        #
        # 410 rather than 404: this is the same "intentionally gone" family as
        # revocation and expiry, and it reveals nothing — the recipient already
        # held a valid link to this project.
        #
        # Checked at read time rather than by revoking the links on delete, so
        # restoring from Trash restores exactly the link state the project had
        # (a revoked link stays revoked, an active one resumes). A revoke-on-
        # delete would have to remember which links it revoked in order to undo
        # itself, and would get that wrong the first time someone revoked a link
        # by hand while the project sat in Trash.
        return Response(
            {"detail": "This project has been moved to Trash."},
            status=status.HTTP_410_GONE,
        )
    if not _public_sharing_allowed(link.project):
        # The "Public sharing" policy (ADR-0135) was turned off for this project
        # (or an ancestor) after the link was minted — stop resolving it.
        #
        # 410, not 404 (#2697): this is the same "intentionally gone" family as
        # revocation, expiry and Trash above — the link was real and an admin
        # deliberately withdrew it. 404 would tell the recipient "no such thing",
        # which is the wrong thing to tell someone holding a link that worked
        # yesterday, and it contradicted the workspace toggle's own help copy.
        #
        # It reveals nothing the sibling branches do not: reaching this line
        # means the token already resolved, so the recipient demonstrably held a
        # valid link to this project. The instance kill switch above stays 404
        # because it answers *before* resolution and cannot distinguish a real
        # token from a forged one.
        return Response(
            {"detail": "Public sharing has been turned off for this project."},
            status=status.HTTP_410_GONE,
        )

    if servable is not None and not servable(link):
        return Response(
            {"detail": _LINK_UNAVAILABLE_DETAIL},
            status=status.HTTP_404_NOT_FOUND,
        )

    payload = share_services.get_cached_public_payload(link, serialize)
    body = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    etag = 'W/"' + hashlib.sha256(body.encode()).hexdigest()[:32] + '"'

    if request.headers.get("If-None-Match") == etag:
        resp = Response(status=status.HTTP_304_NOT_MODIFIED)
    else:
        resp = Response(payload)
        # Count a fresh delivery only; 304 re-polls of unchanged content don't
        # inflate the "viewed N times" meter.
        share_services.record_access(link)
    resp["ETag"] = etag
    # `private` (not `public`): a revoked link must stop resolving promptly, so a
    # shared/CDN cache must never serve a since-revoked snapshot to another viewer.
    # The per-viewer browser cache + ETag still make re-polls cheap.
    #
    # A response carrying cost (#4810) is not stored at all: the browser must ask again
    # each time, so turning the setting off applies to the next request, not 30 s later.
    carries_cost = share_services.published_cost(link) is not None
    resp["Cache-Control"] = "private, no-store" if carries_cost else "private, max-age=30"
    # The token is a capability URL; keep it out of any Referer sent from the
    # public page's subresource/outbound requests (defense-in-depth alongside the
    # page's own <meta name="referrer">).
    resp["Referrer-Policy"] = "no-referrer"
    return resp


class PublicBoardShareView(APIView):
    """GET ``/api/v1/share/board/{token}/`` — public, unauthenticated, read-only.

    Returns a minimized board snapshot. ``410`` for a revoked or expired link or a
    Trashed project, ``404`` for an
    unknown/invalid token or when the instance kill switch is off (uniform 404 hides
    whether the feature or a given link exists). A weak ``ETag`` + short
    ``Cache-Control`` lets embeds re-poll cheaply.
    """

    permission_classes = [AllowAny]  # noqa: RUF012
    authentication_classes: list[Any] = []  # noqa: RUF012
    throttle_classes = [ShareLinkAccessThrottle]  # noqa: RUF012
    http_method_names = ["get"]  # noqa: RUF012

    @extend_schema(
        summary="Public read-only board snapshot for a share token",
        responses={
            200: OpenApiResponse(
                response={
                    "type": "object",
                    "properties": {
                        "content_kind": {"type": "string"},
                        "project": {
                            "type": "object",
                            "properties": {
                                "name": {"type": "string"},
                                "short_id": {"type": "string"},
                            },
                        },
                        "columns": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "key": {"type": "string"},
                                    "label": {"type": "string"},
                                    "cards": {"type": "array", "items": {}},
                                },
                            },
                        },
                        "show_assignees": {"type": "boolean"},
                        "truncated": {"type": "boolean"},
                    },
                },
                description="Minimized board snapshot (columns + whitelisted cards).",
            ),
            404: OpenApiResponse(description="Unknown/invalid token, or sharing disabled."),
            410: OpenApiResponse(
                description="This share link has been revoked or has expired, "
                "or the project was moved to Trash."
            ),
        },
    )
    def get(self, request: Request, token: str) -> Response:
        return _serve_public_share(
            request, token, ShareContentKind.BOARD, share_services.serialize_public_board
        )


class PublicScheduleShareView(APIView):
    """GET ``/api/v1/share/schedule/{token}/`` — public, unauthenticated, read-only.

    Sibling of :class:`PublicBoardShareView` for the schedule/Gantt projection
    (#1486, ADR-0265). Same security envelope; only the resolved ``content_kind``
    and the projection differ. A board token can never resolve here — the
    ``content_kind`` discriminator in ``resolve_share_link`` returns ``None`` → 404.
    """

    permission_classes = [AllowAny]  # noqa: RUF012
    authentication_classes: list[Any] = []  # noqa: RUF012
    throttle_classes = [ShareLinkAccessThrottle]  # noqa: RUF012
    http_method_names = ["get"]  # noqa: RUF012

    @extend_schema(
        summary="Public read-only schedule snapshot for a share token",
        responses={
            200: OpenApiResponse(
                response={
                    "type": "object",
                    "description": "Tasks and dependency edges, minimized for anonymous readers.",
                    "properties": {
                        "content_kind": {"type": "string"},
                        "project": {
                            "type": "object",
                            "properties": {
                                "name": {"type": "string"},
                                "short_id": {"type": "string"},
                            },
                        },
                        "tasks": {"type": "array", "items": {}},
                        "dependencies": {"type": "array", "items": {}},
                        "show_assignees": {"type": "boolean"},
                        "show_milestone_dates": {"type": "boolean"},
                        "truncated": {"type": "boolean"},
                    },
                },
                description="Minimized schedule snapshot (tasks + dependency edges).",
            ),
            404: OpenApiResponse(description="Unknown/invalid token, or sharing disabled."),
            410: OpenApiResponse(
                description="This share link has been revoked or has expired, "
                "or the project was moved to Trash."
            ),
        },
    )
    def get(self, request: Request, token: str) -> Response:
        return _serve_public_share(
            request, token, ShareContentKind.SCHEDULE, share_services.serialize_public_schedule
        )


def _status_update_servable(link: ShareLink) -> bool:
    """The link is bound to an update and that update's snapshot is intact."""
    from trueppm_api.apps.projects.status_update_services import snapshot_verified

    update = link.status_update
    return update is not None and snapshot_verified(update)


def _public_status_metric_schema(name: str, value: serializers.Field[Any, Any, Any, Any]) -> Any:
    """OpenAPI shape of one metric an anonymous status-update share forwards."""
    return inline_serializer(
        name=name,
        required=False,
        fields={
            "value": value,
            "as_of": serializers.CharField(allow_null=True),
            "definition": serializers.CharField(),
            "reason": serializers.CharField(required=False, allow_null=True),
        },
    )


def _public_status_counts_schema() -> serializers.Serializer[Any]:
    """OpenAPI shape of the share's ``counts`` block (#5304).

    Mirrors the allowlist in ``status_update_services._public_counts``.
    """
    metric = _public_status_metric_schema
    return inline_serializer(
        name="PublicStatusCounts",
        fields={
            "completed_since_previous": metric(
                "PublicStatusCompletedMetric", serializers.IntegerField(allow_null=True)
            ),
            "slipped_since_previous": metric(
                "PublicStatusSlippedMetric", serializers.IntegerField(allow_null=True)
            ),
        },
    )


def _public_status_forecast_schema() -> serializers.Serializer[Any]:
    """OpenAPI shape of the share's ``forecast`` block (#5304).

    Mirrors the allowlist in ``status_update_services._public_forecast``. Every key is
    optional because an older snapshot may not carry it.
    """
    metric = _public_status_metric_schema
    return inline_serializer(
        name="PublicStatusForecast",
        fields={
            "p50": metric("PublicStatusP50Metric", serializers.CharField(allow_null=True)),
            "p80": metric("PublicStatusP80Metric", serializers.CharField(allow_null=True)),
            "cpm_finish": metric(
                "PublicStatusCpmFinishMetric", serializers.CharField(allow_null=True)
            ),
            "baseline_finish": serializers.CharField(required=False, allow_null=True),
            "baseline_finish_variance_days": metric(
                "PublicStatusVarianceMetric", serializers.IntegerField(allow_null=True)
            ),
        },
    )


def _public_status_phases_schema() -> serializers.Serializer[Any]:
    """Schema of the shared ``phases`` section (ADR-1756 A5): null unless opted in."""
    date_help = "Null when the {} has no such date."
    return inline_serializer(
        name="PublicStatusUpdatePhases",
        fields={
            "state": serializers.ChoiceField(
                choices=status_update_services.PHASE_STATES,
                help_text="`captured`: the update recorded its phases, and an empty "
                "`items` means the plan had none. `not_captured`: the update was posted "
                "before phases were recorded.",
            ),
            "truncated": serializers.BooleanField(
                help_text="True when the plan had more phases than the update records."
            ),
            "items": inline_serializer(
                name="PublicStatusUpdatePhase",
                fields={
                    "name": serializers.CharField(),
                    "cpm_start": serializers.DateField(
                        allow_null=True, help_text=date_help.format("plan")
                    ),
                    "cpm_finish": serializers.DateField(
                        allow_null=True, help_text=date_help.format("plan")
                    ),
                    "baseline_start": serializers.DateField(
                        allow_null=True, help_text=date_help.format("commitment")
                    ),
                    "baseline_finish": serializers.DateField(
                        allow_null=True, help_text=date_help.format("commitment")
                    ),
                    "variance_days": serializers.IntegerField(
                        allow_null=True,
                        help_text="Signed working days from the commitment's finish to "
                        "the plan's; positive means later than the commitment. Null when "
                        "the two cannot be compared; `variance_reason` says why.",
                    ),
                    "variance_reason": serializers.ChoiceField(
                        choices=status_update_services.PHASE_VARIANCE_REASONS,
                        allow_null=True,
                        help_text="Why `variance_days` is null; null when it is not.",
                    ),
                },
                many=True,
            ),
        },
        allow_null=True,
        help_text="The plan's phases in outline order, frozen with the update. Null "
        "unless the link shows phases.",
    )


class PublicStatusUpdateShareView(APIView):
    """GET ``/api/v1/share/status-update/{token}/`` — public, unauthenticated, read-only.

    Sibling of :class:`PublicBoardShareView` for one posted status update's frozen
    snapshot (#4803). Same envelope, with two differences: every unavailable outcome
    (unknown, wrong-kind, revoked, expired, Trashed, policy off) is the same ``404``,
    and the payload is the projection of the bound update's snapshot alone, never
    the live plan, so it cannot carry data newer than that update.
    """

    permission_classes = [AllowAny]  # noqa: RUF012
    authentication_classes: list[Any] = []  # noqa: RUF012
    throttle_classes = [ShareLinkAccessThrottle]  # noqa: RUF012
    http_method_names = ["get"]  # noqa: RUF012

    def finalize_response(
        self, request: Request, response: Response, *args: Any, **kwargs: Any
    ) -> Response:
        """Give every response on the route the capability-URL headers.

        ``_serve_public_share`` sets them on what ``get()`` returns, but a throttle
        ``429`` and a ``405`` are raised before ``get()`` runs and reach the client
        through DRF's exception handling, which ends here. Each header is set only
        when absent, so the envelope's own values stand.
        """
        response = super().finalize_response(request, response, *args, **kwargs)
        if "Cache-Control" not in response:
            response["Cache-Control"] = "private, no-store"
        if "X-Robots-Tag" not in response:
            response["X-Robots-Tag"] = "noindex, nofollow"
        if "Referrer-Policy" not in response:
            response["Referrer-Policy"] = "no-referrer"
        return response

    @extend_schema(
        summary="Public read-only status update snapshot for a share token",
        responses={
            200: OpenApiResponse(
                response=inline_serializer(
                    name="PublicStatusUpdateShare",
                    fields={
                        "content_kind": serializers.CharField(),
                        "project": inline_serializer(
                            name="PublicStatusUpdateProject",
                            fields={
                                "name": serializers.CharField(),
                                "short_id": serializers.CharField(allow_blank=True),
                            },
                        ),
                        "seq": serializers.IntegerField(),
                        "rag": serializers.ChoiceField(choices=StatusUpdateRag.choices),
                        "narrative": serializers.CharField(),
                        "posted_at": serializers.DateTimeField(),
                        "author": serializers.CharField(allow_null=True),
                        "computed_health": serializers.CharField(),
                        "as_of": serializers.CharField(),
                        "slip_unit": serializers.ChoiceField(
                            choices=status_update_services.SLIP_UNITS,
                            help_text=(
                                "Unit of the headline and milestone variance. An update "
                                "posted before working days were recorded reads "
                                "`calendar_days`. Phase `variance_days` is always working days."
                            ),
                        ),
                        "forecast": _public_status_forecast_schema(),
                        "counts": _public_status_counts_schema(),
                        "milestones": inline_serializer(
                            name="PublicStatusUpdateMilestone",
                            fields={
                                "name": serializers.CharField(),
                                "cpm_finish": serializers.CharField(allow_null=True),
                                "baseline_finish": serializers.CharField(allow_null=True),
                                "variance_days": serializers.IntegerField(allow_null=True),
                            },
                            many=True,
                            allow_null=True,
                        ),
                        "phases": _public_status_phases_schema(),
                        "risks": inline_serializer(
                            name="PublicStatusUpdateRisk",
                            fields={
                                "title": serializers.CharField(),
                                "probability": serializers.IntegerField(),
                                "impact": serializers.IntegerField(),
                                "severity": serializers.IntegerField(),
                                "owner": serializers.CharField(allow_null=True),
                            },
                            many=True,
                            allow_null=True,
                        ),
                        "decisions": inline_serializer(
                            name="PublicStatusUpdateDecision",
                            fields={
                                "title": serializers.CharField(),
                                "due_date": serializers.CharField(allow_null=True),
                                "owner": serializers.CharField(allow_null=True),
                            },
                            many=True,
                            allow_null=True,
                        ),
                        "cost": inline_serializer(
                            name="PublicStatusUpdateCost",
                            fields={
                                "currency": serializers.CharField(),
                                "as_of": serializers.DateTimeField(),
                                "budget": DecimalStringField(allow_null=True),
                                "actual_cost": DecimalStringField(),
                                "p80_cost": DecimalStringField(allow_null=True),
                                "p80_as_of": serializers.DateTimeField(allow_null=True),
                            },
                            allow_null=True,
                            help_text="Project totals frozen when the link was made. Null "
                            "unless the project shows cost on share links. actual_cost "
                            "and p80_cost are rounded to two significant digits.",
                        ),
                        "show_assignees": serializers.BooleanField(),
                        "show_milestone_dates": serializers.BooleanField(),
                        "show_risks": serializers.BooleanField(),
                        "show_decisions": serializers.BooleanField(),
                        "show_phases": serializers.BooleanField(),
                    },
                ),
                description="One status update's frozen snapshot, projected by the "
                "link's reveal controls. No live values, no ids.",
            ),
            404: OpenApiResponse(
                description="Unknown, revoked or expired token, or sharing disabled. "
                "Every unavailable outcome is this same response."
            ),
        },
    )
    def get(self, request: Request, token: str) -> Response:
        from trueppm_api.apps.projects.status_update_services import (
            serialize_public_status_update,
        )

        return _serve_public_share(
            request,
            token,
            ShareContentKind.STATUS_UPDATE,
            serialize_public_status_update,
            uniform_unavailable=True,
            servable=_status_update_servable,
        )
