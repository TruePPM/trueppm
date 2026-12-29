"""Serializers for board share-link management (#283, ADR-0245).

The public board snapshot is built as a plain dict by
``share_services.serialize_public_board`` (a minimized, whitelisted shape), so it
has no serializer here — these cover only the authenticated management surface.
``token_hash`` is never exposed; only the non-revealing ``token_prefix`` is.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from django.utils import timezone
from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from trueppm_api.apps.projects.models import ShareContentKind, ShareLink, StatusUpdate
from trueppm_api.apps.projects.share_services import published_cost
from trueppm_api.apps.projects.sharing_settings import (
    default_share_link_expiry_days,
)
from trueppm_api.apps.projects.status_update_services import decision_visibility
from trueppm_api.apps.workspace.serializers import display_name_for


class ShareLinkSerializer(serializers.ModelSerializer[ShareLink]):
    """Read serializer for a share link in the management list.

    Deliberately omits ``token_hash`` (secret) — the raw token is only ever
    returned once, in the create response, via ``ShareLinkCreateResponseSerializer``.
    """

    # ``created_by`` is the creator's integer user PK — the same wire meaning it has
    # on every other schema — and ``created_by_name`` carries the display name, per
    # the ``*_name`` convention. Both are null once the creator is deleted
    # (``on_delete=SET_NULL``).
    created_by: serializers.PrimaryKeyRelatedField[Any] = serializers.PrimaryKeyRelatedField(
        read_only=True, allow_null=True
    )
    created_by_name = serializers.SerializerMethodField()
    # The bound update's number, so the management list can say which update a
    # status-update link publishes without a second read. Null on other kinds.
    status_update_seq = serializers.SerializerMethodField()
    is_active = serializers.BooleanField(read_only=True)
    show_cost = serializers.SerializerMethodField(
        help_text="Whether the link's page shows project cost totals right now."
    )

    class Meta:
        model = ShareLink
        fields = [  # noqa: RUF012
            "id",
            "content_kind",
            "token_prefix",
            "label",
            "show_assignees",
            "show_milestone_dates",
            "status_update",
            "status_update_seq",
            "show_risks",
            "show_decisions",
            "show_phases",
            "show_cost",
            "created_by",
            "created_by_name",
            "created_at",
            "expires_at",
            "revoked_at",
            "access_count",
            "last_accessed_at",
            "is_active",
            "is_expired",
        ]
        read_only_fields = fields

    def get_show_cost(self, obj: ShareLink) -> bool:
        """The fact only, never the amounts, which stay on the cost endpoint and the page."""
        return published_cost(obj) is not None

    @extend_schema_field(serializers.IntegerField(allow_null=True))
    def get_status_update_seq(self, obj: ShareLink) -> int | None:
        update = obj.status_update
        return None if update is None else update.seq

    @extend_schema_field(serializers.CharField(allow_null=True))
    def get_created_by_name(self, obj: ShareLink) -> str | None:
        user = obj.created_by
        if user is None:
            return None
        return display_name_for(user.first_name, user.last_name, user.username)


class ShareLinkCreateSerializer(serializers.Serializer[Any]):
    """Write serializer for minting a link. All fields optional; safe defaults."""

    # ``label`` shadows DRF's ``Field.label`` attribute; the stub flags the
    # assignment though it is valid at runtime (same pattern as observability).
    label = serializers.CharField(  # type: ignore[assignment]
        max_length=120, required=False, allow_blank=True, default=""
    )
    show_assignees = serializers.BooleanField(required=False, default=False)
    # Schedule links only (#2532). Defaults TRUE — omitting it must mint exactly the
    # link a pre-#2532 client minted, so this is an opt-out, not an opt-in.
    show_milestone_dates = serializers.BooleanField(required=False, default=True)
    # Status-update links only (#4803): the ONE posted update the link is bound to,
    # and the three opt-in reveals for its internal names. Normalized away on every
    # other kind in ``validate()``.
    status_update = serializers.UUIDField(required=False, allow_null=True, default=None)
    show_risks = serializers.BooleanField(required=False, default=False)
    show_decisions = serializers.BooleanField(required=False, default=False)
    show_phases = serializers.BooleanField(required=False, default=False)
    # Which view the link exposes; defaults to board for backward compatibility
    # with pre-#1486 clients that never sent the field.
    content_kind = serializers.ChoiceField(
        choices=ShareContentKind.choices,
        default=ShareContentKind.BOARD,
    )
    # Optional auto-expiry (#1486, #3177). An explicit ``null`` means never expires;
    # OMITTING the field now means "the instance default" (90 days out of the box).
    #
    # No ``default=`` on purpose — that is what makes the two distinguishable. With a
    # default, DRF materializes the key in ``validated_data`` whether the caller sent
    # it or not, and "absent" and "explicit null" collapse into the same value. Absent
    # is filled in ``validate()`` instead.
    expires_at = serializers.DateTimeField(required=False, allow_null=True)

    def validate_expires_at(self, value: Any) -> Any:
        """Reject an expiry in the past — a link that is born already-gone is a
        client bug, not a valid state, and would confusingly mint then 410."""
        if value is not None and value <= timezone.now():
            raise serializers.ValidationError("Expiry must be in the future.")
        return value

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Force ``show_milestone_dates`` back to True on a non-schedule link (#2532).

        The board projection publishes milestone cards *with their due dates* and has
        no notion of this flag, so persisting a client's ``false`` would store — and
        echo back through the read serializer — a restriction the public board
        endpoint does not apply. Rather than 400 on a field that is merely
        inapplicable, normalize it, so the stored row can never claim a guarantee the
        server is not keeping.
        """
        kind = attrs.get("content_kind")
        if kind not in (ShareContentKind.SCHEDULE, ShareContentKind.STATUS_UPDATE):
            attrs["show_milestone_dates"] = True

        # A status-update link is bound to one update of THIS project (#4803); the
        # project comes from the view's context, so an id from another project reads
        # exactly like an unknown one. Other kinds never carry the binding or its
        # reveals, so the stored row cannot claim a projection nothing applies.
        if kind == ShareContentKind.STATUS_UPDATE:
            update_id = attrs.get("status_update")
            project = self.context.get("project")
            update = (
                StatusUpdate.objects.filter(pk=update_id, project=project).first()
                if update_id is not None and project is not None
                else None
            )
            if update is None:
                raise serializers.ValidationError(
                    {"status_update": "A status-update link needs a status update of this project."}
                )
            attrs["status_update"] = update
            # The snapshot's decisions are program records (ADR-1310): only a member of
            # their program may publish them (#5311). The serve path checks again.
            if (
                attrs.get("show_decisions")
                and not decision_visibility(self.context.get("user"), [update.snapshot or {}])[0]
            ):
                raise serializers.ValidationError(
                    {
                        "show_decisions": "Only a member of the program these decisions "
                        "belong to can share them on a link."
                    }
                )
        else:
            attrs["status_update"] = None
            attrs["show_risks"] = False
            attrs["show_decisions"] = False
            attrs["show_phases"] = False

        # Absent (not null) → the instance default window (#3177). The web dialog always
        # sends a value, so this is the path taken by every non-dialog caller: agent
        # tokens, MCP clients, integrators, scripts. Those previously minted a permanent
        # link by saying nothing, which is the one default a sharing feature should not
        # have. An explicit null is left alone and still means never.
        if "expires_at" not in attrs:
            days = default_share_link_expiry_days()
            attrs["expires_at"] = timezone.now() + timedelta(days=days) if days > 0 else None
        return attrs


class ShareLinkCreateResponseSerializer(ShareLinkSerializer):
    """Create response: the full row plus the one-time raw token and its relative path.

    ``token`` and ``share_path`` are present ONLY on this response and never again —
    the web client composes the absolute URL from ``window.location.origin`` so the
    API stays decoupled from the frontend origin.
    """

    token = serializers.CharField(read_only=True)
    share_path = serializers.CharField(read_only=True)

    class Meta(ShareLinkSerializer.Meta):
        fields = [*ShareLinkSerializer.Meta.fields, "token", "share_path"]  # noqa: RUF012
        read_only_fields = fields
