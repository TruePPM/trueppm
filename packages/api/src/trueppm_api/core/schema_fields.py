"""Serializer fields that exist only to give drf-spectacular a deliberate schema."""

from __future__ import annotations

from typing import Any

from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers


@extend_schema_field({"type": "object", "additionalProperties": True})
class ArbitraryValueMapField(serializers.DictField):
    """A map keyed by name whose values are arbitrary JSON.

    Declared ``additionalProperties: true`` rather than left bare, so the schema says the
    open value type is deliberate: a field-name -> value map (conflict values, a task
    payload, a free-form summary) has no fixed key set or value type to enumerate.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)


def open_object_field(
    name: str, properties: dict[str, Any], *, help_text: str = ""
) -> type[serializers.DictField]:
    """Build a map field whose known keys are typed and whose remaining keys stay open.

    For a producer that merges a stable set of keys with keys owned by another module
    (the importer's own counts, a pod-health record): the declared properties are all
    optional, so ``{}`` and an unknown extra key both validate, while a wrong type on a
    known key is still caught by the e2e schema guard.
    """
    schema: dict[str, Any] = {
        "type": "object",
        "properties": properties,
        "additionalProperties": True,
    }
    if help_text:
        schema["description"] = help_text
    return extend_schema_field(schema)(type(name, (serializers.DictField,), {}))


#: The schema every decimal published as a JSON string carries. DRF's ``DecimalField``
#: emits it on its own; a hand-built row rendered with ``str(Decimal)`` or an f-string
#: needs it declared, or the schema calls the value free text (#4612).
DECIMAL_STRING_SCHEMA: dict[str, Any] = {"type": "string", "format": "decimal"}


@extend_schema_field(DECIMAL_STRING_SCHEMA)
class DecimalStringField(serializers.CharField):
    """A read-only decimal that a view renders to a string before the serializer sees it.

    Allocation ``units`` / ``max_units`` on the hand-built resource reads are formatted by
    the view, so a ``DecimalField`` would re-quantize a value the view already rounded.
    This keeps the value as the view wrote it and gives the schema ``format: decimal``, the
    same declaration every model-backed decimal on the API carries.
    """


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
class SyncChangesField(serializers.DictField):
    """Per-collection WatermelonDB buckets: ``{collection: {created, updated, deleted}}``.

    The collection names and each row's columns follow the synced model set, so rows stay
    open objects; the bucket envelope is fixed.
    """
