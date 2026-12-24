"""Rate editor grants: who may set resource rates without workspace Admin (ADR-1462).

``GET/POST /api/v1/grants/rate-editor/`` lists and gives grants;
``DELETE /api/v1/grants/rate-editor/{id}/`` takes one away. Only a workspace Admin, in
a signed-in session, may do either, and each change writes an ``AuditEvent``
(``rate_editor_granted`` / ``rate_editor_revoked``).

A grant lets its holder preview and save rates through ``POST /resources/{id}/rate/``,
read ``cost_rate`` on the resource catalog, and read the workspace-wide hours and counts
of ``GET /resources/rate-coverage/``. Nothing else: no budget, expense or
project-admin access, and nothing through an API or agent token.
"""

from __future__ import annotations

from typing import Any

from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import QuerySet
from rest_framework import serializers, viewsets
from rest_framework.permissions import BasePermission, IsAuthenticated

from trueppm_api.apps.access.models import RateEditorGrant
from trueppm_api.apps.access.permissions import IsNotTokenAuthenticated
from trueppm_api.apps.access.serializers import _user_display_name as user_display_name
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.workspace.models import MemberStatus, WorkspaceMembership
from trueppm_api.apps.workspace.permissions import IsWorkspaceAdminStrict


class RateEditorGrantSerializer(serializers.ModelSerializer[RateEditorGrant]):
    """One Rate editor grant. ``scope_all`` is always true until capacity pools exist."""

    user = serializers.PrimaryKeyRelatedField(queryset=get_user_model().objects.all())
    username = serializers.CharField(source="user.username", read_only=True)
    user_name = serializers.SerializerMethodField()
    granted_by_name = serializers.SerializerMethodField()
    granted_by: serializers.PrimaryKeyRelatedField[Any] = serializers.PrimaryKeyRelatedField(
        read_only=True
    )

    class Meta:
        model = RateEditorGrant
        fields = [  # noqa: RUF012
            "id",
            "user",
            "username",
            "user_name",
            "scope_all",
            "granted_by",
            "granted_by_name",
            "granted_at",
        ]
        read_only_fields = ["id", "scope_all", "granted_by", "granted_at"]  # noqa: RUF012

    def get_user_name(self, obj: RateEditorGrant) -> str:
        return user_display_name(obj.user)

    def get_granted_by_name(self, obj: RateEditorGrant) -> str | None:
        return user_display_name(obj.granted_by) if obj.granted_by else None

    def validate_user(self, user: Any) -> Any:
        if RateEditorGrant.objects.filter(user=user).exists():
            raise serializers.ValidationError("This user already holds the Rate editor grant.")
        if not user.is_active:
            raise serializers.ValidationError("This user is deactivated.")
        # Guest is a membership status, not a role tier.
        if WorkspaceMembership.objects.filter(
            user=user, status=MemberStatus.GUEST, is_deleted=False
        ).exists():
            raise serializers.ValidationError("A guest cannot hold the Rate editor grant.")
        return user


class RateEditorGrantViewSet(IdempotencyMixin, viewsets.ModelViewSet[RateEditorGrant]):
    """List, give and take away Rate editor grants. Workspace Admin, session only."""

    serializer_class = RateEditorGrantSerializer
    http_method_names = ["get", "post", "delete", "head", "options"]  # noqa: RUF012

    #: Grant writes are human-only (ADR-1462 AI-review): a token is refused.
    token_refused_actions: frozenset[str] = frozenset({"create", "destroy"})

    def get_permissions(self) -> list[BasePermission]:
        if self.action not in self.token_refused_actions:
            return [IsAuthenticated(), IsWorkspaceAdminStrict()]
        return [IsAuthenticated(), IsNotTokenAuthenticated(), IsWorkspaceAdminStrict()]

    def get_queryset(self) -> QuerySet[RateEditorGrant]:
        return RateEditorGrant.objects.select_related("user", "granted_by").order_by(
            "granted_at", "id"
        )

    def perform_create(self, serializer: serializers.BaseSerializer[RateEditorGrant]) -> None:
        from trueppm_api.apps.workspace.models import AuditEventType
        from trueppm_api.apps.workspace.services import record_audit_event

        with transaction.atomic():
            grant = serializer.save(granted_by=self.request.user)
            record_audit_event(
                event_type=AuditEventType.RATE_EDITOR_GRANTED,
                actor=self.request.user,
                target_type="rate_editor_grant",
                target_id=grant.pk,
                target_label=grant.user.username,
                metadata={"user_id": grant.user_id, "scope_all": grant.scope_all},
            )

    def perform_destroy(self, instance: RateEditorGrant) -> None:
        from trueppm_api.apps.workspace.models import AuditEventType
        from trueppm_api.apps.workspace.services import record_audit_event

        with transaction.atomic():
            grant_id, user_id, label = instance.pk, instance.user_id, instance.user.username
            instance.delete()
            record_audit_event(
                event_type=AuditEventType.RATE_EDITOR_REVOKED,
                actor=self.request.user,
                target_type="rate_editor_grant",
                target_id=grant_id,
                target_label=label,
                metadata={"user_id": user_id},
            )
