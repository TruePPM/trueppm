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
  choices (``Status9bdEnum``). The existing ones are a ratchet that may only shrink.
* A component starting ``_`` (a private serializer) or ending ``RequestRequest`` leaks
  a class name into the SDK. Same ratchet.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from django.conf import settings

HERE = Path(__file__).resolve().parent
SCHEMA = json.loads((HERE.parents[2] / "docs" / "api" / "openapi.json").read_text())
COMPONENTS: dict[str, dict[str, object]] = SCHEMA["components"]["schemas"]

ORDER_SUFFIX = re.compile(r"_\d+$")


def _baseline(name: str) -> set[str]:
    lines = (HERE / name).read_text().splitlines()
    return {ln.strip() for ln in lines if ln.strip() and not ln.startswith("#")}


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
    return {name for name, body in components.items() if "enum" in body and name not in pinned}


def leaking_component_names(components: dict[str, dict[str, object]]) -> set[str]:
    return {n for n in components if n.startswith("_") or n.endswith("RequestRequest")}


def _ratchet(live: set[str], baseline: set[str], file: str) -> list[str]:
    out = [f"new: {n} (fix it; do not add it to {file})" for n in sorted(live - baseline)]
    out += [f"fixed, remove from {file}: {n}" for n in sorted(baseline - live)]
    return out


def test_no_operation_id_is_disambiguated_by_registration_order() -> None:
    hits = order_suffixed_operation_ids(SCHEMA)
    assert not hits, f"give these an explicit extend_schema(operation_id=...): {hits}"


def test_enum_components_are_pinned_or_baselined() -> None:
    pinned = set(settings.SPECTACULAR_SETTINGS["ENUM_NAME_OVERRIDES"])
    file = "openapi_unpinned_enums_baseline.txt"
    drift = _ratchet(unpinned_enums(COMPONENTS, pinned), _baseline(file), file)
    assert not drift, "\n".join(drift)


def test_component_names_do_not_leak_class_names() -> None:
    file = "openapi_component_names_baseline.txt"
    drift = _ratchet(leaking_component_names(COMPONENTS), _baseline(file), file)
    assert not drift, "\n".join(drift)


def test_negative_controls() -> None:
    fake = {"paths": {"/a/": {"get": {"operationId": "v1_a_retrieve_2"}}}}
    assert order_suffixed_operation_ids(fake) == ["v1_a_retrieve_2"]
    assert unpinned_enums({"ScopeEnum": {"enum": ["a"]}, "X": {}}, set()) == {"ScopeEnum"}
    assert unpinned_enums({"ScopeEnum": {"enum": ["a"]}}, {"ScopeEnum"}) == set()
    assert leaking_component_names({"_Login": {}, "FooRequestRequest": {}, "Foo": {}}) == {
        "_Login",
        "FooRequestRequest",
    }
    assert _ratchet({"A", "B"}, {"B", "C"}, "f") == [
        "new: A (fix it; do not add it to f)",
        "fixed, remove from f: C",
    ]
