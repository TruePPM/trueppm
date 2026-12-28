"""Generated-SDK names in ``docs/api/openapi.json`` are pinned, not derived (#4664).

A client generator turns enum components into type names, schema components into
class names and ``operationId`` values into method names. drf-spectacular derives
all three from Python internals or registration order, so a refactor that never
touches the wire can still rename a generated type or method. ``api:schema-drift``
checks presence of paths and components, not these names.

* An ``operationId`` ending ``_<n>`` was disambiguated by URL registration order; an
  unrelated route reorder renames that SDK method. None may exist.
* An enum component not pinned in ``ENUM_NAME_OVERRIDES`` is named after a field and
  gets hash-renamed the day another serializer adds a same-named field with other
  choices (``Status9bdEnum``). None may exist, no pin may have gone stale, and no
  vocabulary may be published under two names.
* A component starting ``_`` (a private serializer) or ending ``RequestRequest`` leaks
  a class name into the SDK. None may exist.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from django.conf import settings
from django.db.models import Choices
from drf_spectacular.plumbing import deep_import_string

HERE = Path(__file__).resolve().parent
SCHEMA = json.loads((HERE.parents[2] / "docs" / "api" / "openapi.json").read_text())
COMPONENTS: dict[str, dict[str, object]] = SCHEMA["components"]["schemas"]

OVERRIDES: dict[str, object] = settings.SPECTACULAR_SETTINGS["ENUM_NAME_OVERRIDES"]

ORDER_SUFFIX = re.compile(r"_\d+$")


#: Names written literally in code rather than taken from a field, so nothing can rename
#: them: two from drf-spectacular's enum hook, one from the seed-document hook.
LITERAL_ENUM_NAMES = {"BlankEnum", "NullEnum", "SeedDocumentProficiency"}


def order_suffixed_operation_ids(schema: dict[str, object]) -> list[str]:
    paths = schema["paths"]
    assert isinstance(paths, dict)
    return sorted(
        op["operationId"]
        for item in paths.values()
        for op in item.values()
        if isinstance(op, dict) and ORDER_SUFFIX.search(op.get("operationId", ""))
    )


def unpinned_enums(components: dict[str, dict[str, object]], pinned: set[str]) -> set[str]:
    allowed = pinned | LITERAL_ENUM_NAMES
    return {name for name, body in components.items() if "enum" in body and name not in allowed}


def pinned_values(override: object) -> set[object]:
    """The wire values an ``ENUM_NAME_OVERRIDES`` entry claims."""
    choices = deep_import_string(override) if isinstance(override, str) else override
    if isinstance(choices, type) and issubclass(choices, Choices):
        choices = choices.choices
    values = {c if isinstance(c, str) else c[0] for c in choices}  # type: ignore[attr-defined]
    return values - {"", None}


def stale_pins(components: dict[str, dict[str, object]], overrides: dict[str, object]) -> list[str]:
    return sorted(
        name
        for name, override in overrides.items()
        if name in components and pinned_values(override) != set(components[name]["enum"])  # type: ignore[call-overload]
    )


def duplicate_vocabularies(components: dict[str, dict[str, object]]) -> list[list[str]]:
    by_values: dict[str, list[str]] = {}
    for name, body in components.items():
        if "enum" in body:
            by_values.setdefault(json.dumps(body["enum"]), []).append(name)
    return sorted(sorted(names) for names in by_values.values() if len(names) > 1)


def leaking_component_names(components: dict[str, dict[str, object]]) -> set[str]:
    return {n for n in components if n.startswith("_") or n.endswith("RequestRequest")}


def test_no_operation_id_is_disambiguated_by_registration_order() -> None:
    hits = order_suffixed_operation_ids(SCHEMA)
    assert not hits, f"give these an explicit extend_schema(operation_id=...): {hits}"


def test_every_enum_component_is_pinned() -> None:
    hits = unpinned_enums(COMPONENTS, set(OVERRIDES))
    assert not hits, f"pin these in SPECTACULAR_SETTINGS['ENUM_NAME_OVERRIDES']: {sorted(hits)}"


def test_no_enum_pin_is_stale() -> None:
    """A pin whose choices no longer match claims nothing, though the name may survive."""
    hits = stale_pins(COMPONENTS, OVERRIDES)
    assert not hits, f"ENUM_NAME_OVERRIDES no longer matches the published values: {hits}"


def test_no_vocabulary_is_published_under_two_names() -> None:
    hits = duplicate_vocabularies(COMPONENTS)
    assert not hits, f"give these one set of choices, labels included: {hits}"


def test_component_names_do_not_leak_class_names() -> None:
    hits = leaking_component_names(COMPONENTS)
    assert not hits, f"set extend_schema_serializer(component_name=...): {sorted(hits)}"


def test_negative_controls() -> None:
    fake = {"paths": {"/a/": {"get": {"operationId": "v1_a_retrieve_2"}}}}
    assert order_suffixed_operation_ids(fake) == ["v1_a_retrieve_2"]
    assert unpinned_enums({"ScopeEnum": {"enum": ["a"]}, "X": {}}, set()) == {"ScopeEnum"}
    assert unpinned_enums({"ScopeEnum": {"enum": ["a"]}}, {"ScopeEnum"}) == set()
    assert stale_pins({"AEnum": {"enum": ["a", "b"]}}, {"AEnum": ["a"]}) == ["AEnum"]
    assert stale_pins({"AEnum": {"enum": [1]}}, {"AEnum": [(1, "One")]}) == []
    twice: dict[str, dict[str, object]] = {"B": {"enum": ["a"]}, "A": {"enum": ["a"]}}
    assert duplicate_vocabularies(twice) == [["A", "B"]]
    assert leaking_component_names({"_Login": {}, "FooRequestRequest": {}, "Foo": {}}) == {
        "_Login",
        "FooRequestRequest",
    }
