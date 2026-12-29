"""Serializers for the object change history API."""

from __future__ import annotations

from typing import Any

from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers


class HistoryUserSerializer(serializers.Serializer[Any]):
    """Minimal user representation in a history record."""

    # The value is ``str(auth.User.pk)`` — a decimal integer PK, not a UUID — so the
    # declaration is a plain string (the client compares it with ``isSameUser``).
    id = serializers.CharField()
    display_name = serializers.SerializerMethodField()

    def get_display_name(self, obj: Any) -> str:
        full = f"{obj.first_name} {obj.last_name}".strip()
        return full or obj.username


class FieldDiffSerializer(serializers.Serializer[Any]):
    """A single field change within a history record.

    ``field`` is the model **field name** (``assignee``, ``sprint``), never the
    database column (``assignee_id``) — the same key the per-task history endpoint
    emits, so one client label map serves every history surface.
    """

    field = serializers.CharField()
    old = serializers.JSONField(allow_null=True)
    new = serializers.JSONField(allow_null=True)
    old_display = serializers.CharField(
        required=False,
        help_text=(
            'Human label of ``old`` for a choice field, or "Hidden" when a relation '
            "value is withheld from a reader below Admin, or when a dependency change "
            "points at a task in a project the reader has no access to; absent otherwise."
        ),
    )
    new_display = serializers.CharField(
        required=False,
        help_text=(
            'Human label of ``new`` for a choice field, or "Hidden" when a relation '
            "value is withheld from a reader below Admin, or when a dependency change "
            "points at a task in a project the reader has no access to; absent otherwise."
        ),
    )


class HistoryRecordSerializer(serializers.Serializer[Any]):
    """One change record: when it happened, what changed, and (for Admins) by whom.

    ``history_user`` is null for callers below Admin, so a client must treat it as
    optional rather than assume the actor is always present.
    """

    # This docstring is published as the ``HistoryRecord`` component description in
    # docs/api/openapi.json, so it is integrator-facing copy — keep it about the
    # contract, not the mechanism. The mechanism: the view sets ``hide_user=True``
    # on the serializer context for callers below ``Role.ADMIN`` (redaction, not
    # omission — the key is always present), and computes ``diff`` via a
    # ``prev_record`` comparison injected through context so this serializer needs
    # no ORM access.

    id = serializers.SerializerMethodField()
    history_date = serializers.DateTimeField()
    history_type = serializers.CharField()
    history_change_reason = serializers.CharField(allow_null=True)
    history_user = serializers.SerializerMethodField()
    diff = serializers.SerializerMethodField()

    def get_id(self, obj: Any) -> str:
        return str(obj.history_id)

    @extend_schema_field(HistoryUserSerializer(allow_null=True))
    def get_history_user(self, obj: Any) -> dict[str, Any] | None:
        if self.context.get("hide_user"):
            return None
        user = obj.history_user
        if user is None:
            return None
        return HistoryUserSerializer(user).data

    @extend_schema_field(FieldDiffSerializer(many=True))
    def get_diff(self, obj: Any) -> list[dict[str, Any]]:
        diffs: dict[int, list[dict[str, Any]]] = self.context.get("diffs", {})
        return diffs.get(obj.history_id, [])


class ChangelogEntrySerializer(serializers.Serializer[Any]):
    """One row in the unified project changelog (ADR-0201).

    The instance is a plain dict from ``changelog.build_project_changelog`` — the
    aggregator already merged, ordered, and diffed across the historical tables,
    so the serializer only renders. ``user`` is exposed only to Owner/Admin
    callers (``hide_user=True`` in context returns null), reusing the same gate as
    :class:`HistoryRecordSerializer`; a ``baseline_acknowledgment`` entry names its
    actor to every member (ADR-1749).
    """

    id = serializers.CharField()
    object_type = serializers.CharField()
    object_kind = serializers.CharField(
        help_text=(
            "What the object is to a reader, finer than object_type. A task row is "
            "milestone, mitigation (linked to a risk), epic, story, bug, spike, "
            "tech_debt, or task; every other source repeats its object_type."
        )
    )
    object_kind_label = serializers.CharField(
        help_text="Display label for object_kind, e.g. Milestone, Mitigation, Story."
    )
    object_id = serializers.CharField()
    object_label = serializers.CharField()
    change_type = serializers.ChoiceField(choices=["created", "updated", "deleted"])
    history_date = serializers.DateTimeField()
    user = serializers.SerializerMethodField()
    changes = FieldDiffSerializer(many=True)

    @extend_schema_field(HistoryUserSerializer(allow_null=True))
    def get_user(self, obj: dict[str, Any]) -> dict[str, Any] | None:
        if self.context.get("hide_user") and not obj.get("actor_public"):
            return None
        user = obj.get("history_user")
        if user is None:
            return None
        return HistoryUserSerializer(user).data


class ChangelogResponseSerializer(serializers.Serializer[Any]):
    """Response envelope for the unified project changelog (ADR-0201)."""

    results = ChangelogEntrySerializer(many=True)
    next_cursor = serializers.CharField(allow_null=True)
