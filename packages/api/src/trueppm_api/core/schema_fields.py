"""Serializer fields that exist only to give drf-spectacular a deliberate schema."""

from __future__ import annotations

from typing import Any

from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers


@extend_schema_field({"type": "object", "additionalProperties": True})
class ArbitraryValueMapField(serializers.DictField):  # type: ignore[type-arg]
    """A map keyed by name whose values are arbitrary JSON.

    Declared ``additionalProperties: true`` rather than left bare, so the schema says the
    open value type is deliberate: a field-name -> value map (conflict values, a task
    payload, a free-form summary) has no fixed key set or value type to enumerate.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)


_ROW = {"type": "object", "additionalProperties": True}


@extend_schema_field(
    {
        "type": "object",
        "additionalProperties": {
            "type": "object",
            "properties": {
                "created": {"type": "array", "items": _ROW},
                "updated": {"type": "array", "items": _ROW},
                "deleted": {"type": "array", "items": {"type": "string"}},
            },
        },
    }
)
class SyncChangesField(serializers.DictField):  # type: ignore[type-arg]
    """Per-collection WatermelonDB buckets: ``{collection: {created, updated, deleted}}``.

    The collection names and each row's columns follow the synced model set, so rows stay
    open objects; the bucket envelope is fixed.
    """
