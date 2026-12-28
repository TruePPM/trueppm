"""ViewSets for the per-user notification inbox + preferences (ADR-0075)."""

from __future__ import annotations

import datetime
import logging
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

from django.conf import settings
from django.db import transaction
from django.db.models import Q
from django.shortcuts import get_object_or_404
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
    extend_schema_view,
    inline_serializer,
)
from rest_framework import mixins, serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import PermissionDenied
from rest_framework.pagination import PageNumberPagination
from rest_framework.permissions import BasePermission, IsAuthenticated
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsProjectMember,
    IsWorkspaceOperator,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.models import Project
from trueppm_api.apps.projects.schema_migrations import migrate_payload
from trueppm_api.apps.workspace.permissions import IsWorkspaceAdminStrict
from trueppm_api.core.dateparse import parse_datetime
from trueppm_api.core.deprecation import (
    CONTRACT_05_DEPRECATED_AT,
    CONTRACT_05_SUNSET,
    Deprecation,
    mark_deprecated,
)
from trueppm_api.core.openapi import UNDECLARE_FILTER_PARAMS
from trueppm_api.core.query_params import normalize_instant
from trueppm_api.core.request_body import object_body

from .categories import CATEGORIES, CATEGORY_MENTIONS, event_types_for_category
from .channels import valid_matrix_channels
from .models import (
    DEFAULT_PREFERENCES,
    PROJECT_NOTIFICATION_DEFAULT_MATRIX,
    SIGNAL_ONLY_EVENTS,
    UNMUTABLE_IN_APP_EVENTS,
    EmailTransportMode,
    Notification,
    NotificationChannel,
    NotificationPreference,
    ProjectNotificationEventType,
    ProjectNotificationPreference,
    WorkspaceEmailSettings,
    project_notification_channel_delivery,
    project_notification_event_delivery,
)
from .schema_migrations import SURFACE_PROJECT_NOTIFICATION_MATRIX
from .serializers import (
    NotificationPreferenceSerializer,
    NotificationSerializer,
    ProjectNotificationPreferenceDocumentSerializer,
    ProjectNotificationPreferenceSerializer,
    UserNotificationSettingsSerializer,
    WorkspaceEmailHealthSerializer,
    WorkspaceEmailSettingsDocumentSerializer,
    WorkspaceEmailSettingsSerializer,
)
from .services import get_or_create_default_preferences, get_or_create_notification_settings

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from django.db.models import QuerySet
    from rest_framework.request import Request


# Snooze presets (ADR-0216 §1). The client may send a preset key OR an explicit
# `until` ISO datetime; presets are resolved server-side so the "tomorrow 9am"
# anchor stays consistent and testable.
SNOOZE_PRESETS: tuple[str, ...] = ("1h", "3h", "tomorrow")


def _resolve_snooze_preset(preset: str, now: datetime.datetime) -> datetime.datetime | None:
    """Resolve a snooze preset key to an absolute datetime, or None if unknown.

    ``1h`` / ``3h`` are relative to ``now``; ``tomorrow`` is the next day at 09:00
    in the **server** timezone (``settings.TIME_ZONE``), returned as an aware UTC
    datetime.

    Deliberately *not* the admin-set ``Workspace.timezone`` and *not* the snoozing
    user's ``profiles.Profile.timezone``. The profile value defaults to ``"auto"``
    (resolved in the browser) and is scoped display-only by ADR-0410, so it is not
    a server-resolvable anchor; widening this preset to either is a behavior change
    with its own UX question, not a wording fix. ``Workspace.timezone`` has exactly
    one reader — ``services._project_timezone``, the quiet-hours anchor (#3377).
    """
    if preset == "1h":
        return now + datetime.timedelta(hours=1)
    if preset == "3h":
        return now + datetime.timedelta(hours=3)
    if preset == "tomorrow":
        try:
            tz = datetime.UTC if not settings.TIME_ZONE else ZoneInfo(settings.TIME_ZONE)
        except Exception:
            tz = datetime.UTC
        # engine-boundary-ok: calendar bookkeeping, not schedule math
        local_tomorrow = (now.astimezone(tz) + datetime.timedelta(days=1)).replace(
            hour=9, minute=0, second=0, microsecond=0
        )
        return local_tomorrow.astimezone(datetime.UTC)
    return None


def _resolve_snooze_until(
    data: Any, now: datetime.datetime
) -> tuple[datetime.datetime | None, Response | None]:
    """Resolve the target ``snoozed_until`` from a snooze request body.

    Returns ``(until, None)`` on success — ``until`` is ``None`` for an explicit
    un-snooze — or ``(None, error_response)`` with a ready-to-return 400 when the
    body is malformed. Extracted from :meth:`NotificationViewSet.snooze` so the
    action body stays a flat resolve-then-persist sequence; the preset/until/error
    branching lives here.
    """
    preset = data.get("preset")
    if preset:
        until = _resolve_snooze_preset(preset, now)
        if until is None:
            return None, Response(
                {"detail": f"preset must be one of {list(SNOOZE_PRESETS)}."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        return until, None
    if "until" not in data:
        return None, Response(
            {"detail": "Provide a 'preset' or an 'until' datetime (null to un-snooze)."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    raw = data.get("until")
    if raw in (None, ""):
        return None, None  # explicit un-snooze
    parsed = _parse_snooze_instant(raw)
    if parsed is None:
        return None, Response(
            {"detail": "until must be an ISO 8601 datetime or null."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    return parsed, None


def _parse_snooze_instant(raw: Any) -> datetime.datetime | None:
    """Parse a client ``until`` value into an aware datetime, or ``None`` if unusable."""
    parsed = parse_datetime(raw) if isinstance(raw, str) else None
    if parsed is None:
        return None
    bounded = normalize_instant(parsed)
    if bounded is None:
        return None
    if not timezone.is_naive(parsed):
        parsed = bounded
    # Anchor a naive timestamp to the current timezone rather than letting
    # Django emit a naive-datetime warning / compare wrong.
    if timezone.is_naive(parsed):
        parsed = timezone.make_aware(parsed, timezone.get_current_timezone())
    return parsed


class _PreferenceMatrixPagination(PageNumberPagination):
    """One page that holds the whole (event type x channel) matrix."""

    page_size = 500
    max_page_size = 500


@extend_schema_view(
    list=extend_schema(
        parameters=[
            OpenApiParameter(
                name="unread_only",
                type=OpenApiTypes.BOOL,
                location=OpenApiParameter.QUERY,
                required=False,
                description=(
                    "When `true` (or `1`), return only unread, non-archived "
                    "notifications. Mutually exclusive with `archived`."
                ),
            ),
            OpenApiParameter(
                name="archived",
                type=OpenApiTypes.BOOL,
                location=OpenApiParameter.QUERY,
                required=False,
                description=(
                    "When `true` (or `1`), return only archived notifications. "
                    "The default list (neither param set) excludes archived rows."
                ),
            ),
            OpenApiParameter(
                name="snoozed",
                type=OpenApiTypes.BOOL,
                location=OpenApiParameter.QUERY,
                required=False,
                description=(
                    "When `true` (or `1`), return only currently-snoozed rows "
                    "(`snoozed_until` in the future). Every other view EXCLUDES "
                    "currently-snoozed rows — including the unread-count query — "
                    "so a deferred notification does not increment the bell badge."
                ),
            ),
            OpenApiParameter(
                name="category",
                type=OpenApiTypes.STR,
                location=OpenApiParameter.QUERY,
                required=False,
                enum=list(CATEGORIES),
                description=(
                    "Filter to one derived category: `mentions`, `tasks`, "
                    "`signals`, or `project`. Orthogonal to the read-state "
                    "filters. `mentions` also matches mention-sourced rows."
                ),
            ),
        ],
    ),
)
class NotificationViewSet(
    IdempotencyMixin,
    mixins.ListModelMixin,
    mixins.RetrieveModelMixin,
    mixins.UpdateModelMixin,
    viewsets.GenericViewSet[Notification],
):
    """Per-user notification inbox.

    GET    /me/notifications/            ?unread_only=true&archived=true&snoozed=true&category=tasks
    GET    /me/notifications/{id}/
    PATCH  /me/notifications/{id}/                { is_read: bool, is_archived: bool }
    POST   /me/notifications/{id}/snooze/         { until: iso } | { preset: 1h|3h|tomorrow }
    POST   /me/notifications/mark-all-read/

    All reads/writes are auto-scoped to the authenticated user — no cross-user
    access possible by construction (queryset filters by recipient=request.user).
    """

    serializer_class = NotificationSerializer
    permission_classes: list[type[BasePermission]] = [IsAuthenticated]
    lookup_field = "pk"
    # Opted out of Idempotency-Key replay (#3510, security review). An
    # ``IdempotencyMixin`` replay returns the ORIGINAL response body verbatim
    # (IdempotencyKey.response_body), bypassing ``NotificationSerializer.
    # to_representation`` — and with it, the #3510 subject/body/project
    # redaction — entirely. A member could PATCH or snooze a notification
    # while still current (capturing the unredacted row under a self-chosen
    # key), then replay that same key after being removed from the project to
    # read the cached, unredacted content back out — a complete, self-service
    # defeat of the read-time redaction this viewset exists to enforce. Both
    # mutations this viewset exposes are already naturally idempotent at the
    # application level without the header (PATCH is_read/is_archived is a
    # no-op on repeat, and snooze is explicitly documented as idempotent — it
    # just overwrites the timestamp), so the header buys no real double-submit
    # protection here to weigh against that risk.
    idempotency_exempt = True

    def get_serializer_context(self) -> dict[str, Any]:
        """Precompute the recipient's member-project set once per response.

        Backs ``NotificationSerializer._recipient_can_see_project``, which redacts
        ``snippet`` (#514 — program mentions can reach sibling-project members),
        ``subject``/``body``/``project`` (#3510), and the two raw object
        references ``task_id`` / ``mention.task_comment`` (#3674), for a
        recipient who is not a current member of the notification's project —
        including one who has since been removed from it. Resolving the
        membership set here keeps the inbox list at one query instead of one per
        row: every one of those fields reads the same memoized set, so widening
        the redaction added no per-row membership query.
        """
        context: dict[str, Any] = dict(super().get_serializer_context())
        user = self.request.user
        if user.is_authenticated:
            from .serializers import recipient_member_project_sets

            live, incl_trashed = recipient_member_project_sets(user)
            context["member_project_ids"] = live
            # Only the `project.deleted` notice reads this set — see
            # `NotificationSerializer._recipient_can_see_project`.
            context["member_project_ids_incl_trashed"] = incl_trashed
        return context

    def get_queryset(self) -> QuerySet[Notification]:
        user = self.request.user
        if not user.is_authenticated:
            return Notification.objects.none()
        qs = Notification.objects.filter(recipient=user).select_related(
            "mention",
            "mention__task_comment",
            "mention__task_comment__task",
            "mention__mentioner",
            "mention__mentioned_user",
            "project",
        )
        params = self.request.query_params
        now = timezone.now()
        snoozed_only = params.get("snoozed", "").lower() in ("1", "true")
        unread_only = params.get("unread_only", "").lower() in ("1", "true")
        archived_only = params.get("archived", "").lower() in ("1", "true")

        if snoozed_only:
            # The "Snoozed" chip: rows deferred to the future, still active.
            qs = qs.filter(snoozed_until__gt=now, is_archived=False)
        else:
            # Every non-snoozed view hides rows still inside their snooze window;
            # they reappear automatically once snoozed_until passes (pure query-
            # time filter, ADR-0216 §1). Applied BEFORE the read-state branch so
            # the unread-count path (unread_only=true) also excludes snoozed rows
            # — otherwise a deferred notification would still light the bell badge.
            qs = qs.filter(Q(snoozed_until__isnull=True) | Q(snoozed_until__lte=now))
            if unread_only:
                qs = qs.filter(is_read=False, is_archived=False)
            elif archived_only:
                qs = qs.filter(is_archived=True)
            else:
                # Default list excludes archived
                qs = qs.filter(is_archived=False)

        # Derived category filter (ADR-0216 §3). The mapping lives in
        # categories.py so this filter and the serializer's category field share
        # one source of truth. `mentions` additionally matches mention-sourced
        # rows (blank event_type + mention FK). An unknown category maps to an
        # empty event-type set → matches nothing.
        category = params.get("category", "").strip().lower()
        if category:
            event_types = event_types_for_category(category)
            category_q = Q(event_type__in=event_types)
            if category == CATEGORY_MENTIONS:
                category_q |= Q(mention__isnull=False)
            qs = qs.filter(category_q)

        return qs.order_by("-created_at")

    @extend_schema(
        request={
            "application/json": {
                "type": "object",
                "properties": {
                    "preset": {"type": "string", "enum": list(SNOOZE_PRESETS)},
                    "until": {
                        "type": "string",
                        "format": "date-time",
                        "nullable": True,
                    },
                },
            }
        },
        responses=NotificationSerializer,
    )
    @action(detail=True, methods=["post"], url_path="snooze")
    def snooze(self, request: Request, pk: str | None = None) -> Response:
        """Snooze (or un-snooze) a single notification (ADR-0216 §1).

        Body accepts EITHER ``{"preset": "1h"|"3h"|"tomorrow"}`` OR
        ``{"until": "<iso datetime>"}``. Pass ``{"until": null}`` (or an empty
        body) to un-snooze — clearing ``snoozed_until`` returns the row to the
        inbox immediately. Idempotent: re-snoozing overwrites the timestamp.

        Looks the row up recipient-scoped directly (not via the filtered
        get_queryset) so a currently-snoozed row can still be re-snoozed or
        un-snoozed — the default queryset hides snoozed rows.
        """
        user = request.user
        notification = get_object_or_404(Notification, pk=pk, recipient=user)
        now = timezone.now()

        until, error = _resolve_snooze_until(object_body(request), now)
        if error is not None:
            return error

        notification.snoozed_until = until
        notification.save(update_fields=["snoozed_until"])
        serializer = self.get_serializer(notification)
        return Response(serializer.data, status=status.HTTP_200_OK)

    def perform_update(self, serializer: Any) -> None:
        instance: Notification = serializer.instance
        was_read = instance.is_read
        updated = serializer.save()
        # Stamp read_at on transition unread → read; never reset to None.
        if updated.is_read and not was_read:
            updated.read_at = timezone.now()
            updated.save(update_fields=["read_at"])

    @extend_schema(
        summary="Mark all unread notifications read",
        request=None,
        # Without this, drf-spectacular infers the viewset's NotificationSerializer;
        # the action returns a small ``{updated: N}`` counter instead (#2127).
        responses={
            200: inline_serializer(
                name="MarkAllReadResult",
                fields={"updated": serializers.IntegerField()},
            )
        },
    )
    @action(detail=False, methods=["post"], url_path="mark-all-read")
    def mark_all_read(self, request: Request) -> Response:
        """Mark every unread notification for this user as read in one update."""
        user = request.user
        if not user.is_authenticated:
            return Response({"updated": 0}, status=status.HTTP_200_OK)
        now = timezone.now()
        updated = Notification.objects.filter(
            recipient=user, is_read=False, is_archived=False
        ).update(is_read=True, read_at=now)
        return Response({"updated": updated}, status=status.HTTP_200_OK)


class NotificationPreferenceViewSet(
    IdempotencyMixin,
    mixins.ListModelMixin,
    mixins.UpdateModelMixin,
    viewsets.GenericViewSet[NotificationPreference],
):
    """Per-user (event_type, channel) toggle matrix.

    GET    /me/notification-preferences/
    PATCH  /me/notification-preferences/{id}/     { enabled: bool }

    First GET backfills DEFAULT_PREFERENCES (Priya's email-OFF flip from V2 VoC)
    if the user has no rows yet — lazy initialization so user-create doesn't
    have to know about this table.
    """

    serializer_class = NotificationPreferenceSerializer
    permission_classes: list[type[BasePermission]] = [IsAuthenticated]
    # The whole matrix is one document (the web hook reads page 1 only). It reached
    # the default PAGE_SIZE of 50 exactly, and the next event type would have
    # silently dropped its rows off the end of the page, so the page is sized well
    # past the matrix rather than at the global default.
    pagination_class = _PreferenceMatrixPagination

    def get_queryset(self) -> QuerySet[NotificationPreference]:
        user = self.request.user
        if not user.is_authenticated:
            return NotificationPreference.objects.none()
        return NotificationPreference.objects.filter(user=user).order_by("event_type", "channel")

    @extend_schema(parameters=UNDECLARE_FILTER_PARAMS)
    def list(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        if request.user.is_authenticated:
            get_or_create_default_preferences(request.user)
        return super().list(request, *args, **kwargs)

    def perform_update(self, serializer: Any) -> None:
        """Disallow channel / event_type / user changes — only enabled toggle.

        In practice unreachable (get_queryset already restricts to user=request.user
        so cross-user PATCH 404s), but the guard is defense-in-depth.
        """
        instance: NotificationPreference = serializer.instance
        if instance.user_id != self.request.user.pk:
            # DRF's PermissionDenied → 403; bare PermissionError raises 500.
            raise PermissionDenied("Cannot modify another user's preferences.")
        serializer.save()

    @extend_schema(
        parameters=UNDECLARE_FILTER_PARAMS,
        summary="Apply a notification preference preset",
        # Every field of the inferred contract was wrong (#2840). Without this,
        # drf-spectacular fell back to the viewset's NotificationPreferenceSerializer
        # for BOTH sides: it declared a request of {event_type, channel, enabled}
        # (the body is {"preset": …}) and a single-object 200 (the handler returns
        # the whole matrix, many=True — a JSON array).
        request=inline_serializer(
            name="NotificationPreferencePresetRequest",
            fields={"preset": serializers.ChoiceField(choices=["signal_only", "everything"])},
        ),
        responses={200: NotificationPreferenceSerializer(many=True)},
    )
    # The bare-array response also needs the view's paginator cleared, or
    # drf-spectacular re-wraps this many=True declaration into the list route's
    # envelope. That is done at the as_view() call in urls.py — this app routes by
    # hand, so @action initkwargs are never applied. See the note there.
    @action(detail=False, methods=["post"], url_path="apply-preset")
    def apply_preset(self, request: Request) -> Response:
        """Apply a wholesale preference preset (#855) and return the new matrix.

        Body: ``{"preset": "signal_only" | "everything"}``.

        - ``signal_only`` — the contributor profile: in-app ON for the two
          attention-worthy events (task.blocked, task.due_date_changed), every
          other (event, channel) row OFF. This is Priya's escape from a noisy
          default without auditing the full grid cell-by-cell.
        - ``everything`` — restore the enabled state from DEFAULT_PREFERENCES.

        Implemented as a bulk write over the existing per-(event, channel) rows
        rather than a new "profile" model, so the matrix stays the single source
        of truth and the data-driven settings page (ADR-0085) needs no special
        casing. Scoped to ``request.user`` by construction.
        """
        user = request.user
        if not user.is_authenticated:
            raise PermissionDenied("Authentication required.")
        # Guard the top-level body shape: a non-object JSON body (list/str/scalar)
        # has no ``.get``, so an unguarded access would raise AttributeError → 500.
        # Treat any non-object body as a missing preset → the existing 400 (#2126).
        preset = request.data.get("preset") if isinstance(request.data, dict) else None
        if preset not in ("signal_only", "everything"):
            return Response(
                {"detail": "preset must be 'signal_only' or 'everything'."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Wrap get_or_create → read → bulk_update in a single atomic block so a
        # concurrent second apply_preset on the same user (e.g. rapid double-click)
        # cannot interleave a partial write — either the full preset lands or none
        # of it does (#1317 atomicity finding).
        with transaction.atomic():
            # Ensure the full row set exists before we toggle (a brand-new user may
            # have no rows yet — same lazy backfill the list view performs).
            get_or_create_default_preferences(user)
            prefs = list(NotificationPreference.objects.filter(user=user))
            if preset == "signal_only":
                for p in prefs:
                    p.enabled = (
                        p.channel == NotificationChannel.IN_APP
                        and p.event_type in SIGNAL_ONLY_EVENTS
                    ) or (
                        # The in-app row of these is written whatever the cell says
                        # (ADR-1485 D8), so the stored cell must not read as muted.
                        p.channel == NotificationChannel.IN_APP
                        and p.event_type in UNMUTABLE_IN_APP_EVENTS
                    )
            else:  # everything
                default_map = {(e, c): enabled for (e, c, enabled) in DEFAULT_PREFERENCES}
                for p in prefs:
                    p.enabled = default_map.get((p.event_type, p.channel), p.enabled)
            NotificationPreference.objects.bulk_update(prefs, ["enabled"])
        serializer = self.get_serializer(self.get_queryset(), many=True)
        return Response(serializer.data, status=status.HTTP_200_OK)


# ---------------------------------------------------------------------------
# Project-scoped notification preferences (#522)
# ---------------------------------------------------------------------------


_VALID_EVENT_TYPES = {choice.value for choice in ProjectNotificationEventType}


def _merge_matrix(
    stored: dict[str, dict[str, bool]],
    incoming: dict[str, dict[str, bool]],
) -> dict[str, dict[str, bool]]:
    """Merge `incoming` into a copy of `stored`, preferring incoming values.

    The PATCH semantics are partial: a client toggling a single cell should
    not have to repost the full 36-cell grid. The defaults dict is also
    overlaid on the response so a freshly added event type is populated for
    a user whose row predates the event.

    Unknown event-type / channel keys, and non-bool leaves, are dropped (#675):
    the serializer now rejects them on write, but a row persisted before that
    validation shipped could still carry garbage. Filtering here keeps it out of
    the GET response and the dispatcher's view even on an un-migrated row, and
    matches the dispatcher's `_matrix_cell` so the echo and the effective value
    agree — defense-in-depth on top of the one-shot cleanup migration.
    """
    merged: dict[str, dict[str, bool]] = {
        evt: dict(chans) for evt, chans in PROJECT_NOTIFICATION_DEFAULT_MATRIX.items()
    }
    # A stored channel that is no longer registered is omitted, not an error.
    valid_channels = valid_matrix_channels()
    for source in (stored, incoming):
        for evt, chans in source.items():
            if evt not in _VALID_EVENT_TYPES or not isinstance(chans, dict):
                continue
            row = merged.setdefault(evt, {})
            for ch, enabled in chans.items():
                if ch in valid_channels and isinstance(enabled, bool):
                    row[ch] = enabled
    return merged


class ProjectNotificationPreferenceView(IdempotencyMixin, APIView):
    """GET/PATCH per-project notification preferences for the current user.

    Mounted at ``/api/v1/projects/<pk>/notification-preferences/``. Any project
    member may read and update their own preferences — there is no admin
    surface to edit another member's routing (the design intentionally keeps
    this user-controlled per ADR-0075's "each user owns their notification
    contract" rule).

    GET returns a defaults-overlaid view so a new event type added on the
    server is populated even for a user whose row pre-dates the addition.
    PATCH accepts a partial matrix and merges it onto the stored document.
    """

    # Route is `projects/<pk>/…`, so `pk` names the PROJECT here (#2745). Without
    # this the project-scoped classes below resolve nothing and `has_permission`
    # returns True for everyone — the gate reads as live in review and enforces
    # nothing. Declared per view because `pk` means something else on other routes.
    project_url_kwarg = "pk"
    permission_classes = [IsAuthenticated, IsProjectMember]
    # Exempt from the archived-write invariant (#3414). The PATCH writes the CALLER'S
    # OWN `ProjectNotificationPreference` row, not project state — ADR-0075's "each user
    # owns their notification contract" rule. An archived project still emits
    # notifications (mentions on its comments, digests), so a member must be able to
    # silence it; gating this would freeze every member's routing at whatever it
    # happened to be when the project was archived.
    archived_write_exempt = (
        "writes the caller's own per-project notification preference, not project "
        "state; a member must still be able to silence an archived project"
    )

    def _get_project(self, request: Request, pk: str) -> Project:
        project = get_object_or_404(Project, pk=pk, is_deleted=False)
        self.check_object_permissions(request, project)
        return project

    def _get_or_create_pref(self, project: Project, user: Any) -> ProjectNotificationPreference:
        pref, _ = ProjectNotificationPreference.objects.get_or_create(project=project, user=user)
        # Prime the FK cache. get_or_create only populates it on the *create* branch
        # (the get branch is a plain manager .get(), which never sets fields_cache), so
        # on the common existing-row path `pref.project` would otherwise be a cold
        # lazy load — and the quiet-hours timezone serializer field reads it (#3377).
        pref.project = project
        return pref

    @extend_schema(responses={200: ProjectNotificationPreferenceDocumentSerializer})
    def get(self, request: Request, pk: str) -> Response:
        project = self._get_project(request, pk)
        pref = self._get_or_create_pref(project, request.user)
        # The document serializer, not the plain one: it carries `event_delivery` and
        # `channel_delivery`, which are not model fields, and reading them from the
        # same class the schema publishes is what keeps the two from drifting (#3396,
        # #3399). See its docstring for why
        # `responses={200: ProjectNotificationPreferenceSerializer}` would have been a
        # self-consistent lie rather than a fix.
        #
        # `event_delivery` says which rows are actually wired to a dispatcher (#2904).
        # Eight of the nine were not before #3016, and seven still are not: the
        # matrix rendered them, they defaulted ON across in-app, email and Slack,
        # and toggling one had no effect in either direction. Reporting it as a
        # server fact lets a client label those rows instead of implying a
        # delivery that never happens — the alternative is every client
        # hard-coding the same list and drifting from it (TODO(#3016)).
        #
        # `channel_delivery` is the same fact one axis over (#3378): two of the four
        # columns have no delivery path at all. The web client was hard-coding
        # exactly that list, with a comment saying it should not survive — which is
        # the drift this endpoint exists to prevent.
        payload = ProjectNotificationPreferenceDocumentSerializer(pref).data
        # Overlay defaults so a newly added event type renders even when the stored
        # matrix predates it. Built from the serializer's matrix, which is already
        # upgraded through the forward-migration chain, so the page shows the grid
        # the dispatcher gates on (#3016) rather than the raw stored payload.
        payload["matrix"] = _merge_matrix(payload.get("matrix") or {}, {})
        return Response(payload, status=status.HTTP_200_OK)

    # Declared, or the operation publishes no ``requestBody`` and a generated client
    # has no parameter to send the matrix through (#3364). A plain ``APIView`` has no
    # ``serializer_class`` for drf-spectacular to infer a writable shape from, so
    # nothing supplies this but the annotation — which is why the account-wide
    # sibling below (``MyNotificationSettingsView.patch``) was declared and this one,
    # the same shape one class up, was not.
    @extend_schema(
        request=ProjectNotificationPreferenceSerializer,
        responses={200: ProjectNotificationPreferenceDocumentSerializer},
    )
    def patch(self, request: Request, pk: str) -> Response:
        project = self._get_project(request, pk)
        pref = self._get_or_create_pref(project, request.user)
        serializer = ProjectNotificationPreferenceSerializer(pref, data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)

        validated = serializer.validated_data
        if "matrix" in validated:
            # Upgrade the stored grid to the current shape before merging, and stamp
            # the version, so the cells this request did not touch are the ones the
            # page showed (GET upgrades on read) and a later forward migration does
            # not rewrite a choice made against the current shape (#3016: v1 -> v2
            # resets an all-off or in-app-off task_assigned row, which must only ever
            # hit the #2904 seed, never a deliberate post-#3016 opt-out).
            stored, version = migrate_payload(
                SURFACE_PROJECT_NOTIFICATION_MATRIX,
                pref.matrix if isinstance(pref.matrix, dict) else {},
                from_version=pref.schema_version,
            )
            stored.pop("schema_version", None)
            # Merge so a partial cell update doesn't drop the rest of the grid.
            pref.matrix = _merge_matrix(stored, validated["matrix"])
            pref.schema_version = version

        for field in ("paused", "quiet_hours_enabled", "quiet_hours_from", "quiet_hours_until"):
            if field in validated:
                setattr(pref, field, validated[field])
        pref.save()

        # Built from the *bound* write serializer rather than re-reading through the
        # document serializer, so the echo reflects what this request wrote. That is
        # why `event_delivery` is added by hand here and not on GET — the two paths
        # assemble differently but must publish the same document, which is what the
        # response-conformance tests assert against the one declared component.
        payload = serializer.data
        # From the serializer, like GET, and not ``pref.matrix``: a request that does not
        # touch the matrix leaves an older row stored as it was, and echoing the raw
        # cells would show a grid that neither GET nor the dispatcher uses.
        payload["matrix"] = _merge_matrix(payload.get("matrix") or {}, {})
        # Same shape as GET. The web hook maps the PATCH response through the same
        # deserializer and writes it to the query cache, so omitting either here would
        # drop the "not delivered yet" labels the moment a user toggled anything.
        payload["event_delivery"] = project_notification_event_delivery()
        payload["channel_delivery"] = project_notification_channel_delivery()
        return Response(payload, status=status.HTTP_200_OK)


class MyNotificationSettingsView(IdempotencyMixin, APIView):
    """GET/PATCH the authenticated user's account-wide notification settings.

    Mounted at ``/api/v1/me/notification-settings/`` — the authoritative read/write
    surface for the Do-Not-Disturb switch (#1707, ADR-0292). The same
    ``dnd_enabled`` value is projected read-only onto ``/auth/me`` so the web
    current-user query carries it without a second request.

    Self-scoped by construction: the row is always ``request.user``'s own
    (``get_or_create`` on the caller), there is no object id in the path, and there
    is no way to address another user's settings — so there is no IDOR surface and
    no admin edit path, mirroring ADR-0075's "each user owns their notification
    contract" rule.
    """

    permission_classes = [IsAuthenticated]

    @extend_schema(responses={200: UserNotificationSettingsSerializer})
    def get(self, request: Request) -> Response:
        settings_row = get_or_create_notification_settings(request.user)
        return Response(
            UserNotificationSettingsSerializer(settings_row).data,
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        request=UserNotificationSettingsSerializer,
        responses={200: UserNotificationSettingsSerializer},
    )
    def patch(self, request: Request) -> Response:
        settings_row = get_or_create_notification_settings(request.user)
        serializer = UserNotificationSettingsSerializer(
            settings_row, data=request.data, partial=True
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return Response(serializer.data, status=status.HTTP_200_OK)


def _email_settings_payload(obj: WorkspaceEmailSettings, *, can_edit: bool) -> dict[str, Any]:
    """Serialize the singleton for the client, adding the read-only status flags.

    The password is never included (write-only serializer field); the response
    carries only ``password_is_set``. ``configured_via`` and ``host_configured``
    preserve back-compat with the #639 read-only status hook.

    ``frontend_base_url`` surfaces the install's public origin (env-only,
    ``TRUEPPM_FRONTEND_BASE_URL``) so the Email settings page can show it read-only
    and warn when it is unset — when empty, every emailed invite/reset deep-link
    renders as a bare origin-less path and silently breaks (#2015). The value is
    infra config an admin can already see elsewhere, not a secret; it is not
    writable from the UI (domain changes stay a deploy concern).
    """
    data: dict[str, Any] = dict(WorkspaceEmailSettingsSerializer(obj).data)
    data["can_edit"] = can_edit
    data["configured_via"] = (
        "database" if obj.transport_mode != EmailTransportMode.CLOUD else "environment"
    )
    data["host_configured"] = bool(obj.host)
    frontend_base_url = settings.FRONTEND_BASE_URL.rstrip("/")
    data["frontend_base_url"] = frontend_base_url
    data["frontend_base_url_configured"] = bool(frontend_base_url)
    return data


class WorkspaceEmailSettingsView(IdempotencyMixin, APIView):
    """``/api/v1/workspace/email-settings/`` — writable workspace SMTP config.

    Upgrades the #639 read-only status page to the writable surface (#712,
    ADR-0213). ``GET`` is gated ``IsWorkspaceAdminStrict`` — a *workspace* ADMIN,
    not merely someone with ADMIN on one project — because the payload discloses
    installation mail-transport posture (SMTP host, from-domain, delivery
    limits), the same class of org-topology disclosure the SSO config
    read is gated against (#2016; mirrors ``sso.views`` / ADR-0087 §6). **Writes**
    (``PUT``/``PATCH``) still require the install operator (superuser) because the
    transport is installation-global — a single-project admin must not be able to
    repoint all outbound mail at an attacker relay (security review C1). The
    password is write-only and never echoed. A save is rejected (400) if the
    candidate transport can't be opened, so a bad config can't lock the workspace
    out of mail (validate-before-persist, ADR-0213 §3).
    """

    permission_classes = [IsAuthenticated, IsWorkspaceAdminStrict]

    def get_permissions(self) -> list[BasePermission]:
        if self.request.method in ("PUT", "PATCH"):
            return [IsAuthenticated(), IsWorkspaceOperator()]
        return [IsAuthenticated(), IsWorkspaceAdminStrict()]

    def get_throttles(self) -> list[Any]:
        # Throttle only the write path (each write re-opens a candidate SMTP
        # connection); GET is a cheap read the settings page polls.
        if self.request.method in ("PUT", "PATCH"):
            throttle = ScopedRateThrottle()
            throttle.scope = "email_settings"
            return [throttle]
        return super().get_throttles()

    @extend_schema(responses={200: WorkspaceEmailSettingsDocumentSerializer})
    def get(self, request: Request) -> Response:
        obj = WorkspaceEmailSettings.load()
        return Response(_email_settings_payload(obj, can_edit=bool(request.user.is_superuser)))

    # Both writes published no ``requestBody`` while ``_update`` reads one, so the
    # settings page's own save had no documented shape (#3364). Declared per method
    # rather than on the class so GET keeps taking no body. These two are the
    # instances the first draft of the #3364 sweep could not see: the read is one
    # frame down in ``_update``, and a handler-local search finds only a delegating
    # one-liner — which is why that sweep now follows ``self._helper()`` calls.
    @extend_schema(
        request=WorkspaceEmailSettingsSerializer,
        responses={200: WorkspaceEmailSettingsDocumentSerializer},
    )
    def put(self, request: Request) -> Response:
        return self._update(request, partial=False)

    @extend_schema(
        request=WorkspaceEmailSettingsSerializer,
        responses={200: WorkspaceEmailSettingsDocumentSerializer},
    )
    def patch(self, request: Request) -> Response:
        return self._update(request, partial=True)

    def _update(self, request: Request, *, partial: bool) -> Response:
        obj = WorkspaceEmailSettings.load()
        serializer = WorkspaceEmailSettingsSerializer(
            obj, data=request.data, partial=partial, context={"request": request}
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()
        obj.refresh_from_db()
        return Response(_email_settings_payload(obj, can_edit=True))


class WorkspaceEmailTestView(IdempotencyMixin, APIView):
    """``POST /api/v1/workspace/email-settings/send-test/`` — send a test email.

    Sends a fixed test message to the **requesting operator's own address only**
    (server-derived — never a recipient from the request body, which would make
    this an authenticated open relay, security review M5) through the resolved
    transport. Synchronous so the admin gets immediate pass/fail feedback; a
    real transport failure returns 502 with a generic message, and a host
    rejected by the SSRF egress guard returns 502 with the same curated,
    already-safe-to-surface message the save path uses (#4189).
    """

    permission_classes = [IsAuthenticated, IsWorkspaceOperator]
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "email_settings_probe"

    @extend_schema(
        request=None,
        responses={
            200: OpenApiResponse(
                response=inline_serializer(
                    name="WorkspaceEmailTestResult",
                    fields={
                        "sent": serializers.BooleanField(),
                        "recipient": serializers.EmailField(),
                    },
                ),
                description="Test message sent to the requesting operator's own address.",
            ),
            400: OpenApiResponse(
                # NOT the standard ``{"detail"}`` refusal envelope: this endpoint
                # answers with its own ``{"sent", "error"}`` pair on both the 400
                # and the 502 so a client renders one banner either way. Declared
                # as it is actually emitted rather than as the house shape, which
                # is the whole point of checking each site (#3319).
                response={
                    "type": "object",
                    "properties": {
                        "sent": {"type": "boolean", "enum": [False]},
                        "error": {"type": "string"},
                    },
                },
                description=(
                    "The requesting operator's account has no email address on file, "
                    "so there is no server-derived recipient to send to. The recipient "
                    "is never read from the request body."
                ),
            ),
            502: OpenApiResponse(
                response={
                    "type": "object",
                    "properties": {
                        "sent": {"type": "boolean", "enum": [False]},
                        "error": {"type": "string"},
                    },
                },
                description=(
                    "The configured transport refused or failed. The underlying "
                    "exception is deliberately not surfaced — it can echo credentials."
                ),
            ),
        },
    )
    def post(self, request: Request) -> Response:
        from django.core.mail import EmailMessage

        from .email_backend import (
            EmailHostNotAllowedError,
            resolve_email_connection,
            resolve_from_email,
            resolve_reply_to,
        )

        recipient = (getattr(request.user, "email", "") or "").strip()
        if not recipient:
            return Response(
                {"sent": False, "error": "Your account has no email address on file."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        obj = WorkspaceEmailSettings.load()
        try:
            connection = resolve_email_connection(obj)
            EmailMessage(
                subject="TruePPM test email",
                body=(
                    "This is a test message from your TruePPM workspace email "
                    "configuration. If you received it, outbound mail is working."
                ),
                from_email=resolve_from_email(obj),
                to=[recipient],
                reply_to=resolve_reply_to(obj) or None,
                connection=connection,
            ).send(fail_silently=False)
        except EmailHostNotAllowedError as exc:
            # Distinct from a real transport failure (#4189): the egress guard
            # blocked the host outright, and the generic "check the transport
            # configuration" message below sends an operator whose transport is
            # correctly configured looking in the wrong place. The message is
            # curated by email_backend._assert_host_public and is safe to
            # surface verbatim — it never echoes the DNS-resolved address.
            logger.info("send-test: blocked by egress guard for %s", obj.transport_mode)
            return Response(
                {"sent": False, "error": str(exc)},
                status=status.HTTP_502_BAD_GATEWAY,
            )
        except Exception:
            # Never surface the underlying transport exception (may echo creds).
            logger.warning("send-test: transport failed for %s", obj.transport_mode)
            return Response(
                {
                    "sent": False,
                    "error": "Could not send the test email. Check the transport configuration.",
                },
                status=status.HTTP_502_BAD_GATEWAY,
            )
        return Response({"sent": True, "recipient": recipient})


class WorkspaceEmailHealthView(APIView):
    """``GET /api/v1/health/email/deliverability/`` — SPF/DKIM/DMARC posture.

    Live, bounded DNS TXT lookups on the persisted From-address domain (never a
    domain from request input). Operator-gated and tightly throttled — the
    lookups are an egress surface (ADR-0213 §4, security review M4/H3).
    """

    permission_classes = [IsAuthenticated, IsWorkspaceOperator]
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "email_settings_probe"

    @extend_schema(
        summary="Email deliverability (SPF, DKIM, DMARC)",
        responses={200: WorkspaceEmailHealthSerializer},
    )
    def get(self, request: Request) -> Response:
        from .email_health import check_deliverability

        obj = WorkspaceEmailSettings.load()
        return Response(check_deliverability(obj.from_email, obj.dkim_selector))


#: Email health shipped in 0.4 under two paths. ``/health/email/`` is the one home
#: (#4485): it carries the Prometheus gauges a scrape job already points at, so the
#: DNS posture read, which only the web client consumes, is the one that moves.
EMAIL_HEALTH_ALIAS_DEPRECATION = Deprecation(
    deprecated_at=CONTRACT_05_DEPRECATED_AT,
    sunset=CONTRACT_05_SUNSET,
    replacement="/api/v1/health/email/deliverability/",
)


class LegacyWorkspaceEmailHealthView(WorkspaceEmailHealthView):
    """GET ``/api/v1/workspace/email-settings/health/`` — deprecated alias (#4485).

    Subclasses the canonical view so the permission classes, the throttle scope (and
    so the shared per-user bucket) and the body cannot drift; only the headers differ.
    """

    @extend_schema(
        summary="Email deliverability (deprecated alias)",
        description=(
            "Deprecated alias of `GET /api/v1/health/email/deliverability/`, with an "
            "identical body. Responses carry `Deprecation`, `Sunset` and a `Link` to "
            "the replacement. Earliest removal: 0.6."
        ),
        deprecated=True,
        responses={200: WorkspaceEmailHealthSerializer},
    )
    def get(self, request: Request) -> Response:
        return mark_deprecated(super().get(request), EMAIL_HEALTH_ALIAS_DEPRECATION)
