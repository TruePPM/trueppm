"""ViewSets for the integrations API (ADR-0049 §3).

Two surfaces live here:

- ``IntegrationCredentialViewSet`` — the per-user credentials store. Exposes
  list, upsert (connect/rotate), and delete (revoke); read-of-the-secret is
  intentionally absent and every action auto-scopes to ``request.user``.
- ``TaskLinkViewSet`` (#637) — git/PM links on a task, nested under
  ``/projects/{project_pk}/tasks/{task_pk}/links/`` with a synchronous refresh
  action. Scoped to project membership; write follows task-edit, read follows
  task-read.

Credentials URL contract:
    GET    /api/v1/me/credentials/
    POST   /api/v1/me/credentials/<provider>/
    DELETE /api/v1/me/credentials/<provider>/
"""

from __future__ import annotations

import logging
import secrets
from typing import TYPE_CHECKING, Any, cast

from django.core.exceptions import ImproperlyConfigured
from django.db import transaction
from django.db.models import F
from django.http import Http404
from django.shortcuts import get_object_or_404
from django.utils import timezone
from drf_spectacular.utils import OpenApiResponse, extend_schema, extend_schema_view
from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError
from rest_framework.permissions import AllowAny, BasePermission, IsAuthenticated
from rest_framework.response import Response
from rest_framework.throttling import BaseThrottle, ScopedRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.permissions import (
    IsNotTokenAuthenticated,
    IsProjectAdmin,
    IsProjectMember,
    IsProjectMemberWrite,
    IsProjectNotArchived,
    ProjectScopedViewSet,
    effective_project_role,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.models import Project, Task
from trueppm_api.core.credential_cutoff import lock_and_recheck_credential_cutoff
from trueppm_api.core.openapi import (
    UNDECLARE_FILTER_PARAMS,
    state_refusal_400,
    suppress_list_pagination,
)

from . import git_webhook_auth, providers
from .encryption import CredentialEncryptionError, decrypt_secret
from .git_automation_services import apply_git_event_to_card
from .models import (
    TASK_LINK_MAX,
    BoardAutomation,
    CredentialKind,
    IntegrationCredential,
    TaskLink,
)
from .registry import LINK_STATUS_UNKNOWN, TASK_LINK_PROVIDERS
from .serializers import (
    GIT_WEBHOOK_PAYLOAD_SCHEMA,
    GIT_WEBHOOK_RESULT_SCHEMA,
    CredentialSummarySerializer,
    CredentialUpsertSerializer,
    CredentialVerificationErrorSerializer,
    GitAutomationConfigSerializer,
    GitAutomationSecretSerializer,
    GitAutomationUpdateSerializer,
    TaskLinkCredentialRequiredSerializer,
    TaskLinkSerializer,
    serialize_credential_summaries,
)

if TYPE_CHECKING:
    from django.db.models import QuerySet
    from rest_framework.request import Request
    from rest_framework.serializers import BaseSerializer

    # Used only in ``cast("type[TaskLinkProvider]", ...)`` string annotations, so
    # it needs no runtime import (keeps ruff and CodeQL in agreement).
    from .registry import TaskLinkProvider


# Human-readable detail per ``VerifyResult.reason`` for the 422 body. The
# machine-readable ``reason`` is returned alongside so the client can branch
# without string-matching the prose.
_VERIFY_FAILURE_DETAIL: dict[str | None, str] = {
    "invalid_token": (
        "The provider rejected this token. Check it is valid, unexpired, and "
        "issued for the correct host."
    ),
    "provider_unreachable": (
        "Could not reach the provider to verify this token. Check the host URL and try again."
    ),
    "provider_timeout": "Verifying this token with the provider timed out. Try again.",
    "blocked_host": ("The host URL is not allowed — it resolves to a private or internal address."),
}

logger = logging.getLogger(__name__)

# ── Inbound Git-webhook delivery outcomes (#2882) ────────────────────────────
# The vocabulary written to ``BoardAutomation.last_delivery_outcome`` and logged by
# the receiver. Pre-verification outcomes are what an operator cannot otherwise see
# at all: every one of them returns the same opaque 404 to the caller (#2881), so
# this record and the receiver log are the *only* places the reason survives.
# Post-verification outcomes duplicate the ``reason`` already in the 200 body, which
# only the provider's delivery log shows — the record is what puts them in front of
# the admin who is asking "why didn't my card move?".
GIT_DELIVERY_DISABLED = "automation_disabled"
GIT_DELIVERY_NO_SECRET = "no_secret"
GIT_DELIVERY_UNKNOWN_PROVIDER = "unknown_provider"
GIT_DELIVERY_SECRET_UNREADABLE = "secret_unreadable"
GIT_DELIVERY_BAD_SIGNATURE = "bad_signature"
#: The project is archived, so the receiver refuses to move its cards (#3414).
#: A *refusal*, not a delivery outcome: it is decided before the signature is
#: verified, so it answers the same bare 404 as every other pre-verification
#: refusal and cannot tell an unauthenticated caller that the project exists,
#: is configured, or is archived.
GIT_DELIVERY_PROJECT_ARCHIVED = "project_archived"
GIT_DELIVERY_MALFORMED = "malformed_payload"
GIT_DELIVERY_IGNORED = "ignored"
GIT_DELIVERY_DUPLICATE = "duplicate"

# Body cap for the inbound Git webhook, enforced *before* the body is buffered.
# Without it the only bound was the global 100 MB ``DATA_UPLOAD_MAX_MEMORY_SIZE``,
# so an anonymous caller could push 20 MB at a project UUID that has no automation
# at all and have it fully accepted before the 404 (#2881). A ``pull_request`` /
# ``merge_request` payload is tens of kilobytes; GitHub itself caps a delivery at
# 25 MB. 1 MB leaves two orders of magnitude of headroom over real traffic while
# taking the amplification factor from 100 MB to 1 MB. Not operator-tunable on
# purpose — an operator has no legitimate reason to widen it, and every knob on an
# unauthenticated path is a knob that can be widened by mistake.
_WEBHOOK_MAX_BODY_BYTES = 1 * 1024 * 1024


@extend_schema(tags=["me"])
class IntegrationCredentialViewSet(
    IdempotencyMixin, viewsets.GenericViewSet[IntegrationCredential]
):
    """Per-user integration credentials.

    Lookup is by ``provider`` key rather than the row PK so the URL is
    stable across rotations (rotating creates a new ciphertext but does
    not change the row identity from the client's perspective).
    """

    serializer_class = CredentialSummarySerializer
    # Session/JWT only (#2878), same rule as the API-token surface: a credential store
    # is not something a credential may rewrite. A leaked personal access token could
    # otherwise overwrite or delete the owner's connected-account credential — swapping
    # in the attacker's own Jira so it feeds the owner's "My Work", or simply breaking
    # the link. There is no exfiltration risk (the ciphertext is never serialized), but
    # "my script manages my credentials" is not an automation story worth leaving open
    # to a bearer the owner did not knowingly hand it to.
    permission_classes: list[type[BasePermission]] = [IsAuthenticated, IsNotTokenAuthenticated]
    lookup_field = "provider"
    lookup_url_kwarg = "provider"
    # Rate-limit the whole viewset under one per-user scope (#1551). connect/rotate
    # mint a fresh ciphertext and revoke/read/list all touch the credential store;
    # a shared 10/min bucket bounds credential-store abuse without a per-action idiom.
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "credential_rotate"

    def get_queryset(self) -> QuerySet[IntegrationCredential]:
        """Restrict to the authenticated user's task-link rows only.

        External-source rows share the table but are managed through
        ``/me/connections/`` (#1651). The queryset is the single permission
        boundary — list, retrieve, upsert, and delete all read through it, so
        cross-user access is impossible by construction.
        """
        user = self.request.user
        if not user.is_authenticated:
            return IntegrationCredential.objects.none()
        return IntegrationCredential.objects.filter(user=user, kind=CredentialKind.TASK_LINK)

    @extend_schema(responses={200: CredentialSummarySerializer(many=True)})
    @suppress_list_pagination
    @extend_schema(parameters=UNDECLARE_FILTER_PARAMS)
    def list(self, request: Request) -> Response:
        """Return one summary row per registered provider.

        Providers without a stored credential still appear (``exists=False``)
        so the page can render the "Not connected" state without two round-
        trips. The encrypted secret is never serialized.
        """
        queryset = list(self.get_queryset())
        payload = serialize_credential_summaries(request.user, queryset)
        return Response(CredentialSummarySerializer(payload, many=True).data)

    @extend_schema(
        request=CredentialUpsertSerializer,
        responses={
            200: CredentialSummarySerializer(many=True),
            422: CredentialVerificationErrorSerializer,
        },
    )
    @suppress_list_pagination
    @extend_schema(parameters=UNDECLARE_FILTER_PARAMS)
    def create(self, request: Request, provider: str | None = None) -> Response:
        """Connect or rotate the credential for ``provider``.

        ``create`` is a deliberate misnomer here: connect-and-rotate are
        the same upsert. The viewset uses ``create`` so the standard DRF
        action set names the route ``POST /<provider>/`` rather than
        ``POST /<provider>/rotate/``, which is what ADR-0049 §3 spells out.

        Before persisting, the PAT is verified against the provider (#677):
        we ping the provider's ``/user`` endpoint with the token so a wrong,
        expired, wrong-scope, or wrong-host token is rejected here with 422
        rather than silently accepted and discovered later by #637's status
        fetch. The plaintext is never written to the DB on a failed verify —
        ``upsert`` (and therefore encryption) is not reached.
        """
        provider_cls = TASK_LINK_PROVIDERS.get(provider) if provider is not None else None
        if provider is None or provider_cls is None:
            return Response(
                {"detail": f"Unknown provider {provider!r}."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        serializer = CredentialUpsertSerializer(data=request.data, context={"provider": provider})
        serializer.is_valid(raise_exception=True)
        secret = serializer.validated_data["secret"]
        base_url = serializer.validated_data.get("base_url", "")

        # Gate the host BEFORE verify_token: verify ships the PAT to base_url, so
        # an attacker-controlled host must be rejected before the token is on the
        # wire (#902), not merely have its 422 surfaced after exfiltration.
        try:
            providers.assert_base_url_allowed(provider, base_url)
        except providers.BaseUrlNotAllowed as exc:
            return Response(
                # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
                {"detail": str(exc), "code": "base_url_not_allowed"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        provider_handler = cast("type[TaskLinkProvider]", provider_cls)
        result = provider_handler.verify_token(secret, base_url=base_url or None)
        if not result.ok:
            return Response(
                {
                    "detail": _VERIFY_FAILURE_DETAIL.get(
                        result.reason,
                        f"Could not verify the credential with {provider}.",
                    ),
                    "code": "provider_verification_failed",
                    "reason": result.reason,
                },
                status=status.HTTP_422_UNPROCESSABLE_ENTITY,
            )

        IntegrationCredential.upsert(
            user=request.user,
            provider=provider,
            secret=secret,
            base_url=base_url,
            expires_at=serializer.validated_data.get("expires_at"),
        )
        # Re-render the summary list so the client doesn't need a second
        # request to refresh after a connect / rotate.
        queryset = list(self.get_queryset())
        payload = serialize_credential_summaries(request.user, queryset)
        return Response(
            CredentialSummarySerializer(payload, many=True).data,
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        responses={
            204: None,
            400: state_refusal_400(
                "``provider`` does not name a registered task-link provider. The "
                "path segment is free text, so an unregistered value reaches the "
                "handler and is refused here rather than 404ing (#3319)."
            ),
        }
    )
    def destroy(self, request: Request, provider: str | None = None) -> Response:
        """Revoke (delete) the credential for ``provider``.

        Returns 204 even if no row exists — DELETE is idempotent. Clients
        polling the list after a revoke see ``exists=False`` either way.
        """
        if provider is None or TASK_LINK_PROVIDERS.get(provider) is None:
            return Response(
                {"detail": f"Unknown provider {provider!r}."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # filter().delete() rather than get()+delete() so DELETE on a
        # never-connected provider is a 204 no-op rather than a 404.
        self.get_queryset().filter(provider=provider).delete()
        return Response(status=status.HTTP_204_NO_CONTENT)

    @extend_schema(responses={200: CredentialSummarySerializer})
    def retrieve(self, request: Request, provider: str | None = None) -> Response:
        """Return the single-provider summary row.

        Convenience endpoint for the deep-link case (``#github`` anchor on
        the page) when the client wants a single row's freshness rather
        than the full list.
        """
        if provider is None or TASK_LINK_PROVIDERS.get(provider) is None:
            return Response(
                {"detail": f"Unknown provider {provider!r}."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        queryset = list(self.get_queryset().filter(provider=provider))
        payload = serialize_credential_summaries(request.user, queryset)
        match = next((row for row in payload if row["provider"] == provider), None)
        if match is None:  # pragma: no cover — provider validated above
            raise Http404
        return Response(CredentialSummarySerializer(match).data)


@extend_schema(tags=["tasks"])
@extend_schema_view(
    create=extend_schema(
        description=(
            "Add a link to a task. Returns 400 when the task already has 100 links "
            "(``TASK_LINK_MAX``)."
        ),
    ),
)
class TaskLinkViewSet(
    ProjectScopedViewSet,
    mixins.ListModelMixin,
    mixins.CreateModelMixin,
    mixins.RetrieveModelMixin,
    mixins.UpdateModelMixin,
    mixins.DestroyModelMixin,
    viewsets.GenericViewSet[TaskLink],
):
    """Git/PM links on a task (ADR-0049 §3, #637; redesign #970).

    Routes (relative to ``/projects/{project_pk}/tasks/{task_pk}/``):
        GET    links/
        POST   links/         (body ``{url, custom_title?, labels?}``; provider detected)
        GET    links/{pk}/
        PATCH  links/{pk}/             (edit custom_title / labels / url / display_order)
        DELETE links/{pk}/             (soft-delete)
        POST   links/{pk}/refresh/     (synchronous, 5s; refresh cached status)

    Permissions: create/update/destroy follow task-edit (Member+, ``IsProjectMemberWrite``);
    list/retrieve/refresh follow task-read (Viewer+, ``IsProjectMember``), but a
    refresh is saved only for Member+ (#5310). The
    queryset is the IDOR boundary — it scopes to the caller's project membership
    and the task in the URL, so a link id from another project is a 404.

    Limit: a task holds at most ``TASK_LINK_MAX`` (100) live links; ``POST links/``
    returns 400 beyond that. The list is a bare array, so the cap is what bounds it.
    """

    serializer_class = TaskLinkSerializer
    # A task carries a handful of links — return the bare array (matching the
    # client contract and the credentials viewset) rather than a paged envelope.
    pagination_class = None
    # PATCH-only edits (custom_title/labels/url). A full PUT replace of the
    # server-owned status/provider/title fields is meaningless, so drop it.
    http_method_names = ["get", "post", "patch", "delete", "head", "options"]

    def get_queryset(self) -> QuerySet[TaskLink]:
        """Scope to the caller's project membership + the task in the URL.

        Explicit membership check (rather than ``ProjectScopedViewSet``'s
        ``project``/``predecessor`` auto-filter) because ``TaskLink`` reaches
        the project via ``task__project`` — the same pattern as
        ``TaskAttachmentViewSet``.
        """
        user = self.request.user
        if not user.is_authenticated:
            return TaskLink.objects.none()
        project_pk = self.kwargs["project_pk"]
        task_pk = self.kwargs["task_pk"]
        if not ProjectMembership.objects.filter(
            user=user, project_id=project_pk, project__is_deleted=False, is_deleted=False
        ).exists():
            return TaskLink.objects.none()
        return TaskLink.objects.filter(
            task__project_id=project_pk,
            task_id=task_pk,
            task__is_deleted=False,
            is_deleted=False,
        ).select_related("task")

    def get_permissions(self) -> list[BasePermission]:
        if self.action in ("create", "update", "partial_update", "destroy"):
            return [IsAuthenticated(), IsProjectMemberWrite(), IsProjectNotArchived()]
        return [IsAuthenticated(), IsProjectMember(), IsProjectNotArchived()]

    def get_throttles(self) -> list[BaseThrottle]:
        """Rate-limit only the refresh action — it makes an outbound fetch (#571).

        The cloud-file unfurl is an anonymous outbound GET, so refresh is a
        potential egress amplifier; the per-user throttle caps the call rate on
        top of the SSRF guard. CRUD reads/writes touch only the DB and stay
        un-throttled.
        """
        if self.action == "refresh":
            from .throttles import TaskLinkRefreshThrottle

            return [TaskLinkRefreshThrottle()]
        return super().get_throttles()

    def _get_task(self) -> Task:
        return get_object_or_404(
            Task,
            pk=self.kwargs["task_pk"],
            project_id=self.kwargs["project_pk"],
            is_deleted=False,
        )

    def perform_create(self, serializer: BaseSerializer[TaskLink]) -> None:
        """Create a link, resolving its provider server-side from the URL.

        ``provider`` is never trusted from the client — it is resolved against
        the SaaS hosts and the caller's connected self-hosted ``base_url`` hosts.
        Status starts ``unknown`` (no fetch on add, per ADR-0049 §3).
        """
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        task = self._get_task()
        self.check_object_permissions(self.request, task)
        # The list endpoint is unpaginated by contract, so cap what can accumulate.
        # Lock the task row so two concurrent creates cannot both pass the count.
        Task.objects.select_for_update().filter(pk=task.pk).first()
        if TaskLink.objects.filter(task=task, is_deleted=False).count() >= TASK_LINK_MAX:
            raise ValidationError({"detail": f"A task can have at most {TASK_LINK_MAX} links."})
        url = serializer.validated_data["url"]
        provider = providers.resolve_provider_key(url, user=self.request.user)
        # created_by records whose authority may later persist provider-fetched
        # metadata onto this shared row (see ``refresh``, #4081).
        instance = serializer.save(task=task, provider=provider, created_by=self.request.user)
        link_id = str(instance.pk)
        task_id = str(task.pk)
        project_id = str(task.project_id)
        transaction.on_commit(
            lambda: broadcast_board_event(
                project_id, "task_link_created", {"id": link_id, "task_id": task_id}
            )
        )

    def perform_update(self, serializer: BaseSerializer[TaskLink]) -> None:
        """Edit a link's user fields (custom_title / labels / url) (#970).

        If the ``url`` itself changes the provider is re-resolved server-side
        (same rule as create — never trusted from the client). Editing only
        ``custom_title`` / ``labels`` / ``display_order`` leaves the cached
        fetch fields and ``created_by`` untouched. Broadcasts
        ``task_link_updated`` on commit so other board viewers see the edit live.

        A changed ``url`` makes the editor the link's owner and drops the cached
        fetch (#4081). ``created_by`` is whose refresh may persist
        credential-fetched metadata onto this shared row; the creator chose the
        *old* URL, not this one. Keeping them as owner would let any Member
        repoint a colleague's link and have the colleague's next Refresh fetch
        the attacker's URL with the colleague's token and broadcast the result
        to the project. The cached title/status/preview described the old URL,
        so they are cleared rather than shown against the new one.
        """
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        update_kwargs: dict[str, object] = {}
        new_url = serializer.validated_data.get("url")
        instance = serializer.instance
        if new_url is not None and (instance is None or new_url != instance.url):
            update_kwargs.update(
                provider=providers.resolve_provider_key(new_url, user=self.request.user),
                created_by=self.request.user,
                status=LINK_STATUS_UNKNOWN,
                title="",
                description="",
                thumbnail_url="",
                preview_type="",
                fetched_at=None,
            )
        link = serializer.save(**update_kwargs)
        link_id = str(link.pk)
        task_id = str(link.task_id)
        project_id = str(link.task.project_id)
        transaction.on_commit(
            lambda: broadcast_board_event(
                project_id, "task_link_updated", {"id": link_id, "task_id": task_id}
            )
        )

    def perform_destroy(self, instance: TaskLink) -> None:
        """Soft-delete so the removal reaches mobile as a sync tombstone."""
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        instance.soft_delete()
        link_id = str(instance.pk)
        # instance.task is select_related-loaded by get_queryset, so .pk is free
        # and avoids the django-stubs task_id descriptor gap.
        task_id = str(instance.task.pk)
        project_id = str(instance.task.project_id)
        transaction.on_commit(
            lambda: broadcast_board_event(
                project_id, "task_link_deleted", {"id": link_id, "task_id": task_id}
            )
        )

    @extend_schema(
        request=None,
        responses={200: TaskLinkSerializer, 422: TaskLinkCredentialRequiredSerializer},
    )
    @action(detail=True, methods=["post"])
    def refresh(
        self,
        request: Request,
        project_pk: str | None = None,
        task_pk: str | None = None,
        pk: str | None = None,
    ) -> Response:
        """Refresh the cached status/title from the provider (synchronous, 5s).

        Read-permission action (a Viewer can refresh), but the result is persisted
        and broadcast only for a Team Member or above (#5310); anyone else gets it
        in the response body alone. If the provider needs a
        PAT and the caller has not connected one, returns 422 ``credential_required``
        so the UI can prompt a connect rather than silently leaving the link
        ``unknown``. Transport/parse failures degrade the status to ``unknown``
        — ``fetch_metadata`` does not raise for an unreachable provider.
        """
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        user = request.user
        if not user.is_authenticated:
            return Response(status=status.HTTP_403_FORBIDDEN)

        link = self.get_object()
        handler_cls = TASK_LINK_PROVIDERS.get(link.provider)
        if handler_cls is None:
            # Provider un-registered (Enterprise downgraded / plugin removed) —
            # nothing to fetch; return the row unchanged rather than 500ing.
            return Response(TaskLinkSerializer(link).data)

        requires_credential = getattr(handler_cls, "requires_credential", True)
        credential = IntegrationCredential.objects.filter(
            user=user, kind=CredentialKind.TASK_LINK, provider=link.provider
        ).first()
        if requires_credential and credential is None:
            return Response(
                {
                    "detail": f"Connect your {link.provider} account to refresh this link.",
                    "code": "credential_required",
                    "provider": link.provider,
                    "requires_credential": True,
                },
                status=status.HTTP_422_UNPROCESSABLE_ENTITY,
            )

        handler = cast("type[TaskLinkProvider]", handler_cls)()
        metadata = handler.fetch_metadata(link.url, credential)
        # Confused-deputy guard (#4081): metadata fetched with a credential is
        # authorized by *this caller's* token but the row is shared with the whole
        # project. Persist (and broadcast) only when the caller is the link's
        # creator — who chose the URL — or the provider needs no credential
        # (public metadata). Anyone else gets the fetched values in the response
        # body only, so a Member cannot plant a URL and harvest a victim's
        # private title/status by waiting for them to click Refresh.
        # Role floor (#5310): refresh is reachable on read permission, so a Viewer
        # (including a demoted creator) must not change the shared row through it.
        role = effective_project_role(request, link.task.project_id)
        persist = (role is not None and role >= Role.MEMBER) and (
            not requires_credential
            or (link.created_by_id is not None and link.created_by_id == user.pk)
        )
        link.status = metadata.status
        if metadata.title:
            link.title = metadata.title
        # Cloud-file preview cache (#571, ADR-0163). A file provider returns these;
        # git/generic providers leave them None and the row's empty defaults stand.
        # Coalesce None → "" so the column type (CharField/URLField) is satisfied
        # and a provider that returns no preview clears any stale one.
        link.description = metadata.description or ""
        link.thumbnail_url = metadata.thumbnail_url or ""
        link.preview_type = metadata.preview_type or ""
        link.fetched_at = timezone.now()

        if credential is not None:
            credential.last_used_at = timezone.now()
            credential.save(update_fields=["last_used_at"])

        if not persist:
            # Transient view: the in-memory row is serialized but never saved.
            return Response(TaskLinkSerializer(link).data)

        with transaction.atomic():
            # The fetch above can take seconds. If another member repointed the
            # link meanwhile, its url and owner moved on; writing this result
            # would stamp the old target's metadata onto the new URL and broadcast
            # it. Re-check under a row lock and fall back to the transient view.
            current = (
                TaskLink.objects.select_for_update()
                .filter(pk=link.pk)
                .values("url", "created_by_id")
                .first()
            )
            if (
                current is None
                or current["url"] != link.url
                or current["created_by_id"] != link.created_by_id
            ):
                return Response(TaskLinkSerializer(link).data)
            # VersionedModel.save() bumps server_version atomically; we pass the
            # changed fields only and let it handle the version bump + sync delta.
            link.save(
                update_fields=[
                    "status",
                    "title",
                    "description",
                    "thumbnail_url",
                    "preview_type",
                    "fetched_at",
                ]
            )

        link_id = str(link.pk)
        task_id = str(link.task_id)
        project_id = str(link.task.project_id)
        transaction.on_commit(
            lambda: broadcast_board_event(
                project_id, "task_link_updated", {"id": link_id, "task_id": task_id}
            )
        )
        return Response(TaskLinkSerializer(link).data)


def _git_webhook_url(request: Request, project_pk: Any) -> str:
    """Absolute URL of a project's inbound Git-webhook receiver (admin pastes this).

    Prefers the explicit ``TRUEPPM_PUBLIC_API_BASE_URL`` for the same reason
    ``sso.views._derive_redirect_uri`` does (#3515): this value leaves the system
    — an admin copies it into GitHub/GitLab — so it must be the origin the
    operator chose, not the ``Host`` header of whoever happened to ask. Behind a
    proxy that rewrites ``Host`` the request-derived form yields an unreachable
    internal name and fails silently forever, since the wrong URL only shows up
    as webhooks that never arrive. Falls back to the request's absolute URI for
    zero-config single-origin dev, where the two agree.
    """
    from django.conf import settings
    from django.urls import reverse

    path = reverse("git-webhook", kwargs={"project_pk": str(project_pk)})
    base = (getattr(settings, "TRUEPPM_PUBLIC_API_BASE_URL", "") or "").rstrip("/")
    if base:
        return f"{base}{path}"
    return request.build_absolute_uri(path)


class _WebhookRefusal(Exception):
    """A pre-verification refusal and the reason for it (#2881).

    Internal control flow, never surfaced: the receiver catches it and answers with
    the one uniform 404 that every refusal shares, after recording ``outcome`` where
    only a project admin can read it.
    """

    def __init__(
        self, outcome: str, automation_id: Any = None, provider: str | None = None
    ) -> None:
        super().__init__(outcome)
        self.outcome = outcome
        # ``None`` when there is no row to record against (no project, or automation
        # never configured at all) — then the receiver log is the only record.
        self.automation_id = automation_id
        self.provider = provider


def _record_git_delivery(automation_id: Any, provider: str | None, outcome: str) -> None:
    """Stamp the last **verified** delivery on a ``BoardAutomation`` row (#2882).

    Only reached once the signature has verified, which is the whole point — see
    :func:`_record_git_refusal` for why the two are separate columns.

    A queryset ``.update()`` rather than ``instance.save()`` on purpose: ``save()``
    would fire ``auto_now`` on ``updated_at``, and that field means "an admin last
    changed this config" — a webhook arriving must not look like a config change on
    the settings card. One UPDATE, no model state reload, no signals.
    """
    BoardAutomation.objects.filter(pk=automation_id).update(
        last_delivery_at=timezone.now(),
        last_delivery_outcome=outcome[:32],
        last_delivery_provider=(provider or "")[:16],
    )


def _record_git_refusal(automation_id: Any, provider: str | None, outcome: str) -> None:
    """Stamp the last **refused** delivery, in its own columns (#2882).

    Deliberately not the same columns as :func:`_record_git_delivery`, and the reason
    is not tidiness. A refusal is recorded *before* the signature is checked, so
    anyone who knows the project's UUID — which is not a secret; every project Viewer
    reads it out of the SPA URL, and that is #2881's own premise — can force one at
    will with two forged headers. Sharing one column would hand that caller two
    things: the power to erase the genuine ``no_link`` outcome an admin is in the
    middle of diagnosing, and a UI that then tells the admin their secret is wrong and
    to rotate it — taking down a working integration on an unauthenticated party's
    say-so. Split, a hostile caller can only ever write to the row that is already
    labeled "unauthenticated, may not be your provider".
    """
    BoardAutomation.objects.filter(pk=automation_id).update(
        last_refusal_at=timezone.now(),
        last_refusal_outcome=outcome[:32],
        last_refusal_provider=(provider or "")[:16],
    )


def _client_ident(request: Request) -> str:
    """Client identity for the receiver log, resolved the way the throttle resolves it.

    Reuses ``BaseThrottle.get_ident`` so the logged address is the same
    ``NUM_PROXIES``-aware value the per-IP bucket keys on — logging a raw
    ``REMOTE_ADDR`` would name the ingress on every line, and logging a raw
    ``X-Forwarded-For`` would name whatever the caller put there.
    """
    from .throttles import GitWebhookIpThrottle

    try:
        return str(GitWebhookIpThrottle().get_ident(request) or "-")
    except Exception:  # pragma: no cover - diagnostics must never break the response
        return "-"


def _provider_delivery_id(request: Request) -> str:
    """The provider's own delivery id, so a log line can be matched to their UI.

    GitHub stamps ``X-GitHub-Delivery``; GitLab stamps ``X-Gitlab-Event-UUID``.
    Truncated because it is attacker-controlled on a refusal — it is a correlation
    hint, not evidence.
    """
    raw = request.headers.get("X-GitHub-Delivery") or request.headers.get("X-Gitlab-Event-UUID")
    return str(raw)[:64] if raw else ""


def _webhook_body_within_cap(request: Request) -> bool:
    """Whether the request body is inside :data:`_WEBHOOK_MAX_BODY_BYTES`.

    Checks the declared ``Content-Length`` **first**, so an oversized delivery is
    refused before this process copies it anywhere — the old code read ``request.body``
    as its first statement and materialized up to the global 100 MB cap before it even
    knew whether the project had automation.

    Be precise about what this does and does not buy, because the obvious reading is
    too strong. Under ASGI, Django assembles the request body into a spooled temporary
    file during request setup, before any middleware, throttle, or view code runs — so
    the bytes have already arrived by the time this executes, and no view-level check
    can prevent that. What the cap removes is the *second*, in-memory copy and every
    allocation downstream of it (HMAC over the full body, JSON parse, envelope). The
    wire-level ceiling is the ingress ``proxy-body-size``, and bounding an oversized
    delivery before it reaches the pod is an edge-config job, tracked separately.

    Both providers always send ``Content-Length``. The ``request.body`` length check
    behind it is the net for a chunked or header-less caller, where measuring the bytes
    that actually arrived is the only option available (same trade-off as the
    seed-import reader) — that path does take the in-memory copy before refusing.
    """
    try:
        declared = int(request.META.get("CONTENT_LENGTH") or 0)
    except (TypeError, ValueError):
        declared = 0
    if declared > _WEBHOOK_MAX_BODY_BYTES:
        return False
    return len(request.body) <= _WEBHOOK_MAX_BODY_BYTES


@extend_schema(
    tags=["integrations"],
    # Not ``None`` (#3364). ``request=None`` published "this endpoint accepts no
    # body" while ``post`` reads ``request.data`` and refuses a non-object — a
    # generated client had no parameter to send the provider payload through at all.
    # See GIT_WEBHOOK_PAYLOAD_SCHEMA for why this is an open object rather than a
    # serializer: the shape belongs to GitHub/GitLab, not to us.
    #
    # Keyed by media type, NOT passed bare. ``responses=`` accepts a raw schema dict
    # (which is why the sibling GIT_WEBHOOK_RESULT_SCHEMA below is written that way),
    # but ``request=`` does not: handed a bare dict it reads the dict's own top-level
    # keys as media types, so ``type``/``additionalProperties``/``description`` became
    # three bogus content entries and the real schema was replaced by drf-spectacular's
    # "Unspecified request body" placeholder. It fails silently — the operation still
    # has a ``requestBody``, so it looks declared from every angle except reading the
    # generated document.
    request={"application/json": GIT_WEBHOOK_PAYLOAD_SCHEMA},
    responses={
        200: GIT_WEBHOOK_RESULT_SCHEMA,
        400: OpenApiResponse(description="Malformed webhook payload (signature verified)."),
        404: OpenApiResponse(
            description=(
                "The uniform refusal for every pre-verification failure — no automation, "
                "an archived project, disabled, no secret set, unrecognized provider, or "
                "an invalid signature. "
                "Deliberately indistinguishable so the endpoint cannot be used to discover "
                "which projects have automation configured."
            )
        ),
        413: OpenApiResponse(description="Payload above the 1 MB webhook body cap."),
    },
)
class GitWebhookIngestView(IdempotencyMixin, APIView):
    """Inbound Git-event receiver — ``POST .../{project_pk}/git-webhook/`` (#329, ADR-0158).

    The OSS Git-event board-card auto-move receiver. **The signature is the gate** —
    this endpoint is unauthenticated-by-session (``AllowAny``); a GitHub
    ``X-Hub-Signature-256`` HMAC or a GitLab ``X-Gitlab-Token`` over the project's
    secret is what authorizes the call.

    **Every pre-verification refusal is the same bare 404** — no automation row, a
    disabled toggle, no secret set, an unrecognized provider, an undecryptable
    secret, and a bad or missing signature are byte-for-byte indistinguishable to the
    caller. This is stricter than the original design, which used 404 for
    "not configured" and 401 for "bad signature" and so published exactly the fact
    the 404 existed to hide: with a project UUID (which every project Viewer has,
    straight out of the SPA URL) a 401 meant *automation is enabled and a secret is
    set*, admin-only state that ``GitAutomationConfigView`` gates at Owner/Admin. A
    non-ASCII byte in the signature header made it worse still by raising an
    unhandled ``TypeError``, so a 500 read as the same disclosure (#2881).

    The refusal *reason* is not thrown away — it goes to the structured receiver log
    and to ``BoardAutomation.last_delivery_*``, which the admin-only config GET
    returns and the settings card renders. Both require the reader to already be an
    Owner/Admin of that project, which is the difference that matters.

    Two refusals stay distinct on purpose, because neither depends on project state
    and so neither can leak it: **413** for a body over
    :data:`_WEBHOOK_MAX_BODY_BYTES` (checked before the body is buffered at all) and
    **429** from the throttles. Post-verification responses are informative too — the
    caller has already proven it holds the secret, so there is nothing left to hide.

    OSS boundary (ADR-0097 carve-out, mirroring ADR-0148): a single project-scoped,
    off-by-default, one-way Git→card receiver. No org connector, no OAuth, no
    bidirectional sync, no conflict resolution, no reconciliation loop. The general
    multi-provider bidirectional Integration Hub remains Enterprise.
    """

    from .throttles import GitWebhookIpThrottle, GitWebhookThrottle

    # Exempt from the HTTP idempotency model: an inbound webhook carries no JWT user
    # to key the Idempotency-Key store on. Replay safety comes from two purpose-built
    # layers instead — the Redis SET NX EX delivery claim and the forward-only status
    # guard (a redelivered move is a no-op even if Redis is unavailable).
    idempotency_exempt = True
    authentication_classes: list[type] = []
    permission_classes = [AllowAny]

    # There is no principal on this route to hold a membership, so the role x route
    # matrix (#3441) cannot judge it the way it judges every other project-scoped URL.
    # The constant-time HMAC comparison over the raw body against the project's own
    # stored secret is what stands in for membership: possession of that secret is the
    # authorization, and it is scoped to exactly the one project the URL names.
    role_gate_exempt = (
        "Unauthenticated by design: the per-project HMAC signature over the raw body "
        "is the gate, and it authorizes exactly the project the URL names. No "
        "principal exists on this request to hold a membership (ADR-0158, #2881)."
    )
    # STACKED, and both are needed. The per-project bucket keys on a ``project_pk``
    # the caller picks out of the URL, so rotating it defeated the limit entirely;
    # the per-IP bucket closes that. Declaring ``throttle_classes`` here also
    # replaces ``DEFAULT_THROTTLE_CLASSES``, which is why the global anon throttle
    # never applied and the per-IP class has to be named explicitly (#2881).
    throttle_classes = [GitWebhookThrottle, GitWebhookIpThrottle]

    def _authorize(
        self, request: Request, project_pk: str, raw_body: bytes
    ) -> tuple[BoardAutomation, str, str]:
        """Resolve the automation row, provider, and secret, or raise ``_WebhookRefusal``.

        Every failure funnels through one exception type carrying its own outcome
        token, which is what makes the indistinguishability property hold by
        construction: there is a single ``Response`` literal for all six refusals
        instead of six that have to stay in sync with each other.
        """
        # Fetch the row regardless of ``enabled`` so a disabled toggle and a missing
        # secret can be *recorded* (they are the two most common "I followed every
        # step and nothing moves" causes) even though both still answer 404. Scope
        # out soft-deleted projects.
        automation = (
            BoardAutomation.objects.filter(
                project_id=project_pk,
                project__is_deleted=False,
            )
            # The archived flag rides the join the ``project__is_deleted`` filter
            # already forces, so this costs one extra column and no extra query — it
            # deliberately does NOT ``select_related("project")``, for the 51-unused-
            # columns reason recorded just below (#3414).
            .annotate(project_is_archived=F("project__is_archived"))
            # ``configured_by`` — not ``project``. ``project`` is never dereferenced
            # on this path (the filter needs the join, not the columns) and pulling it
            # cost 51 unused columns on every anonymous POST, including the ones that
            # go on to 404. ``configured_by`` IS dereferenced, on every successful
            # move, and was the lazy one.
            .select_related("configured_by")
            .first()
        )
        provider = git_webhook_auth.detect_provider(request.headers)

        if automation is None:
            # Nothing to record against — no project, or automation never touched.
            raise _WebhookRefusal("no_automation", provider=provider)
        if automation.project_is_archived:
            # Archived projects are hard read-only (#530), and moving a board card is a
            # write. The receiver cannot be gated with ``IsProjectNotArchived``: this
            # endpoint is ``AllowAny`` and a permission-class 403 would publish archived
            # state — admin-only state — to anyone holding the project UUID, re-opening
            # the disclosure #2881 closed. Refusing through the same funnel keeps the
            # response byte-identical to every other refusal while still recording the
            # reason where an Owner/Admin can read it.
            raise _WebhookRefusal(GIT_DELIVERY_PROJECT_ARCHIVED, automation.pk, provider)
        if not automation.enabled:
            raise _WebhookRefusal(GIT_DELIVERY_DISABLED, automation.pk, provider)
        if not automation.has_secret:
            raise _WebhookRefusal(GIT_DELIVERY_NO_SECRET, automation.pk, provider)
        if provider is None:
            raise _WebhookRefusal(GIT_DELIVERY_UNKNOWN_PROVIDER, automation.pk, provider)

        try:
            secret = decrypt_secret(automation.secret_ciphertext)
        except (CredentialEncryptionError, ImproperlyConfigured, ValueError) as exc:
            # Every way the stored secret can fail to come back, not just one. The
            # obvious arm is CredentialEncryptionError (key rotated without
            # re-encrypt), but ``decrypt_secret`` also raises ImproperlyConfigured
            # when INTEGRATION_ENCRYPTION_KEY is unset and ValueError when it is
            # malformed — the *same* operator scenario, and both would have escaped
            # this funnel as an unhandled 500. That matters beyond the crash: a 500 is
            # only reachable on a project that has automation with a secret set, which
            # is precisely the disclosure #2881 exists to remove. Leaving two
            # exception types out would have re-opened it one type over.
            raise _WebhookRefusal(GIT_DELIVERY_SECRET_UNREADABLE, automation.pk, provider) from exc

        try:
            git_webhook_auth.verify_signature(provider, secret, raw_body, request.headers)
        except git_webhook_auth.WebhookSignatureError as exc:
            raise _WebhookRefusal(GIT_DELIVERY_BAD_SIGNATURE, automation.pk, provider) from exc

        return automation, provider, secret

    def post(self, request: Request, project_pk: str) -> Response:
        from .throttles import claim_webhook_delivery

        # Bound the body BEFORE anything reads or allocates it.
        if not _webhook_body_within_cap(request):
            logger.warning("git webhook refused: project=%s reason=payload_too_large", project_pk)
            return Response(
                {"detail": "Webhook payload too large."},
                status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            )

        # Read the raw body BEFORE touching request.data — the HMAC must be checked
        # against the exact bytes the provider signed, and accessing request.data
        # consumes the stream.
        raw_body = request.body

        try:
            automation, provider, _secret = self._authorize(request, project_pk, raw_body)
        except _WebhookRefusal as refusal:
            if refusal.automation_id is not None:
                _record_git_refusal(refusal.automation_id, refusal.provider, refusal.outcome)
            # Carry the client identity and the provider's own delivery id. Without
            # them neither surface answers "who sent this?", so an admin staring at
            # "Signature rejected" cannot tell a misconfigured provider from someone
            # poking a public endpoint — and the two call for opposite actions.
            logger.warning(
                "git webhook refused: project=%s provider=%s reason=%s client=%s delivery=%s",
                project_pk,
                refusal.provider or "unknown",
                refusal.outcome,
                _client_ident(request),
                _provider_delivery_id(request) or "-",
            )
            # Returned, NOT ``raise Http404``. DRF's exception handler calls
            # ``set_rollback()`` for every APIException, and ``ATOMIC_REQUESTS`` is on
            # — so raising here would roll the delivery record back out of existence
            # and the whole diagnostic surface would silently record nothing. The body
            # is byte-identical to what DRF's ``NotFound`` renders.
            return Response({"detail": "Not found."}, status=status.HTTP_404_NOT_FOUND)

        # --- Past the gate: the caller holds the secret, so be informative. -------
        payload = request.data
        if not isinstance(payload, dict):
            _record_git_delivery(automation.pk, provider, GIT_DELIVERY_MALFORMED)
            logger.warning(
                "git webhook malformed payload: project=%s provider=%s", project_pk, provider
            )
            return Response(
                {"detail": "Malformed webhook payload."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        envelope = git_webhook_auth.parse_envelope(provider, request.headers, payload)
        if envelope.event is None:
            # A configured-but-irrelevant event (push, comment, close) or a draft/WIP
            # open, which deliberately does not promote the card. Not an error —
            # return 2xx so the provider does not retry. ``reason`` distinguishes the
            # two, because "I opened a draft and nothing happened" is a question
            # someone will ask and the answer should not require reading Python.
            outcome = envelope.ignored_reason or GIT_DELIVERY_IGNORED
            _record_git_delivery(automation.pk, provider, outcome)
            body: dict[str, Any] = {
                "matched": False,
                "moved": False,
                "ignored": envelope.raw_event_name,
            }
            if envelope.ignored_reason:
                body["reason"] = envelope.ignored_reason
            return Response(body, status=status.HTTP_200_OK)

        # Idempotency: a provider redelivery of the same event is a no-op. The
        # forward-only guard in the service is a second, Redis-independent layer.
        if not claim_webhook_delivery(project_pk, envelope.delivery_key):
            _record_git_delivery(automation.pk, provider, GIT_DELIVERY_DUPLICATE)
            return Response(
                {"matched": False, "moved": False, "reason": "duplicate"},
                status=status.HTTP_200_OK,
            )

        result = apply_git_event_to_card(
            automation, provider, envelope.event, envelope.pr_url, envelope.occurred_at
        )
        _record_git_delivery(automation.pk, provider, result.reason)
        if not result.matched:
            # ``no_url`` / ``no_link``: the delivery verified but matched nothing.
            # This is THE silent failure of the feature — the provider shows a green
            # check and no card moves, because matching needs a TaskLink on the task
            # pointing at the exact PR/MR URL and nobody created one.
            logger.warning(
                "git webhook matched no task: project=%s provider=%s event=%s reason=%s",
                project_pk,
                provider,
                envelope.event,
                result.reason,
            )
        return Response(
            {
                "matched": result.matched,
                "moved": result.moved,
                "task": result.task_id,
                "from": result.from_status,
                "to": result.to_status,
                "reason": result.reason,
            },
            status=status.HTTP_200_OK,
        )


@extend_schema(tags=["integrations"], responses={200: GitAutomationConfigSerializer})
class GitAutomationConfigView(IdempotencyMixin, APIView):
    """``GET|PUT /api/v1/integrations/projects/{project_pk}/git-automation/`` — config (#329).

    Project-admin only (Owner/Admin). Reads/sets the off-by-default toggle and
    surfaces the webhook URL and whether a secret is set. The secret itself is
    minted/rotated through :class:`GitAutomationRotateSecretView` and returned once.
    """

    # The PUT sets ``enabled`` to an explicit value on the per-project singleton, so a
    # replay converges to the same state (naturally idempotent — no replayable resource).
    idempotency_exempt = True
    # IsProjectNotArchived gates the PUT only — the class returns True for GET/HEAD, so
    # an admin can still read an archived project's automation config. It fires in
    # `has_permission` because the route names `project_pk` (#3414).
    permission_classes = [IsAuthenticated, IsProjectAdmin, IsProjectNotArchived]
    # Reveals whether a webhook secret is set / lets an admin flip the toggle; scope it
    # under the shared credential bucket (#1551) so config-probing is rate-bounded.
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "credential_rotate"

    def _config_payload(self, request: Request, automation: BoardAutomation) -> dict[str, Any]:
        return {
            "enabled": automation.enabled,
            "secret_set": automation.has_secret,
            "webhook_url": _git_webhook_url(request, automation.project_id),
            "configured_by": automation.configured_by_id,
            "secret_set_at": automation.secret_set_at,
            "updated_at": automation.updated_at,
            "last_delivery_at": automation.last_delivery_at,
            "last_delivery_outcome": automation.last_delivery_outcome,
            "last_delivery_provider": automation.last_delivery_provider,
            "last_refusal_at": automation.last_refusal_at,
            "last_refusal_outcome": automation.last_refusal_outcome,
            "last_refusal_provider": automation.last_refusal_provider,
        }

    def _get_or_init(self, project_pk: str) -> BoardAutomation:
        project = get_object_or_404(Project, pk=project_pk, is_deleted=False)
        automation, _ = BoardAutomation.objects.get_or_create(project=project)
        return automation

    def get(self, request: Request, project_pk: str) -> Response:
        automation = self._get_or_init(project_pk)
        data = GitAutomationConfigSerializer(self._config_payload(request, automation)).data
        return Response(data)

    # The class-level ``@extend_schema`` covers GET and PUT alike and names no
    # request, so PUT published no ``requestBody`` while requiring ``enabled``
    # (#3364). Declared on the method, not the class, because GET must keep taking
    # no body. This is a plain ``APIView``: there is no ``serializer_class`` for
    # drf-spectacular to infer a writable shape from, so nothing supplies this but
    # the annotation.
    @extend_schema(
        request=GitAutomationUpdateSerializer,
        responses={
            200: GitAutomationConfigSerializer,
            403: OpenApiResponse(
                description=(
                    "Caller is not a project Admin, or the project is archived (#3414). "
                    "Declared on the method, not the class: the class-level annotation "
                    "covers GET too, and GET stays available while archived."
                )
            ),
        },
    )
    def put(self, request: Request, project_pk: str) -> Response:
        serializer = GitAutomationUpdateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        automation = self._get_or_init(project_pk)
        automation.enabled = serializer.validated_data["enabled"]
        # request.user is a real User here (IsAuthenticated gates this view); the
        # cast narrows away the AnonymousUser arm the field FK does not accept.
        automation.configured_by = cast("Any", request.user)
        automation.save(update_fields=["enabled", "configured_by", "updated_at"])
        data = GitAutomationConfigSerializer(self._config_payload(request, automation)).data
        return Response(data)


@extend_schema(
    tags=["integrations"],
    request=None,
    responses={
        201: GitAutomationSecretSerializer,
        403: OpenApiResponse(
            description=(
                "Caller is not a project Admin, or the project is archived (#3414) — "
                "minting a credential is a write. Nothing is stranded by the refusal: "
                "the receiver refuses an archived project's deliveries outright."
            )
        ),
    },
)
class GitAutomationRotateSecretView(IdempotencyMixin, APIView):
    """``POST .../git-automation/rotate-secret/`` — mint a new webhook secret (#329).

    Project-admin only. Generates a fresh URL-safe secret, stores it Fernet-encrypted,
    and returns the plaintext **once** in the response — it is never retrievable again
    (the GET endpoint only reports whether a secret is set).
    """

    # Exempt: the secret lives in a single column on the per-project singleton, so a
    # double rotation is last-write-wins — only one secret is ever active and a replay
    # cannot mint a parallel credential. This is a deliberate admin action, not a
    # retry-prone client mutation.
    idempotency_exempt = True
    # Minting a credential on an archived project is a write (#3414). Nothing is
    # stranded by refusing it: the receiver now refuses an archived project's
    # deliveries outright, so there is no live webhook left to rotate away from.
    # IsNotTokenAuthenticated (#2939): this mints a durable, plaintext-once
    # credential a leaked PAT should not be able to extend itself with — the
    # same rule #2878 applied to /me/api-tokens/.
    permission_classes = [
        IsAuthenticated,
        IsProjectAdmin,
        IsProjectNotArchived,
        IsNotTokenAuthenticated,
    ]
    # Mints and returns a fresh plaintext webhook secret; scope it under the shared
    # credential bucket (#1551) so secret rotation cannot be hammered.
    throttle_classes = [ScopedRateThrottle]
    throttle_scope = "credential_rotate"

    def post(self, request: Request, project_pk: str) -> Response:
        project = get_object_or_404(Project, pk=project_pk, is_deleted=False)
        # First lock taken: serializes the rotation against a password-reset sweep
        # (#4839), which clears this user's automation secrets.
        lock_and_recheck_credential_cutoff(request)
        # 256 bits of entropy, URL-safe so it pastes cleanly into a provider's
        # webhook secret field.
        plaintext = secrets.token_urlsafe(32)
        with transaction.atomic():
            automation, _ = BoardAutomation.objects.get_or_create(project=project)
            automation.set_secret(plaintext)
            automation.configured_by = cast("Any", request.user)
            automation.save(
                update_fields=[
                    "secret_ciphertext",
                    "secret_set_at",
                    "configured_by",
                    "updated_at",
                ]
            )
        return Response(
            {
                "secret": plaintext,
                "webhook_url": _git_webhook_url(request, project.pk),
                "secret_set_at": automation.secret_set_at,
            },
            status=status.HTTP_201_CREATED,
        )
