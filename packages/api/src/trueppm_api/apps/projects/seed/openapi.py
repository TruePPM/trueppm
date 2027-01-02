"""Publish the seed JSON Schema as OpenAPI components for the export responses (#3706).

``GET .../export/`` returns a seed document. Its shape is already specified in
``schemas/seed_v2.json``, which is what validates an import, so the response schema is
derived from that file instead of being written out a second time. The file is JSON
Schema draft 2020-12 and the published document is OpenAPI 3.0, so the few constructs
3.0 lacks are translated here.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from trueppm_api.apps.projects.methodology_advisory import METHODOLOGY_ADVISORY_NOTE
from trueppm_api.apps.projects.models import GOVERNANCE_CLASS_HELP

#: The component the export operations reference.
SEED_DOCUMENT_COMPONENT = "SeedDocument"

#: Pass as ``OpenApiResponse(response=...)`` on an endpoint that returns a seed document.
SEED_DOCUMENT_REF: dict[str, str] = {"$ref": f"#/components/schemas/{SEED_DOCUMENT_COMPONENT}"}

_SCHEMA_PATH = Path(__file__).resolve().parent.parent / "schemas" / "seed_v2.json"


def _component_name(definition: str) -> str:
    return f"{SEED_DOCUMENT_COMPONENT}{definition[0].upper()}{definition[1:]}"


def _to_oas30(node: Any) -> Any:
    """Translate one draft 2020-12 node into its OpenAPI 3.0 spelling."""
    if isinstance(node, list):
        return [_to_oas30(item) for item in node]
    if not isinstance(node, dict):
        return node
    out: dict[str, Any] = {}
    for key, value in node.items():
        if key in ("$schema", "$id", "$defs", "$comment"):
            continue
        if key == "properties":
            # Keys here are field names, not schema keywords: translate only values.
            out[key] = {name: _to_oas30(sub) for name, sub in value.items()}
        elif key == "$ref":
            out[key] = f"#/components/schemas/{_component_name(value.rpartition('/')[2])}"
        elif key == "type" and isinstance(value, list):
            # Only the ``[<type>, "null"]`` form is used; anything else must fail
            # schema generation rather than publish something half translated.
            (only,) = [t for t in value if t != "null"]
            out["type"] = only
            out["nullable"] = True
        elif key in ("exclusiveMinimum", "exclusiveMaximum") and not isinstance(value, bool):
            out["minimum" if key == "exclusiveMinimum" else "maximum"] = value
            out[key] = True
        else:
            out[key] = _to_oas30(value)
    return out


def seed_components() -> dict[str, Any]:
    """The ``SeedDocument`` component and one component per ``$defs`` entry."""
    source = json.loads(_SCHEMA_PATH.read_text(encoding="utf-8"))
    document = _to_oas30(source)
    # The exporter writes "1.0" for a final-state document, which the v2 file does
    # not list because an import of one is validated against ``seed_v1.json``. v2 is
    # otherwise a superset of v1.
    version = document["properties"]["schema_version"]
    version["enum"] = ["1.0", *version["enum"]]
    # A program export lists only the member projects the caller can read, which may
    # be none of them (#4310); the import rule that requires one does not apply.
    del document["properties"]["projects"]["minItems"]
    document["description"] = (
        "A canonical TruePPM seed document (ADR-0109). `resources[].email` and "
        "`accounts[].email` are omitted unless the caller holds workspace Admin+."
    )
    components = {SEED_DOCUMENT_COMPONENT: document}
    for name, definition in source["$defs"].items():
        components[_component_name(name)] = _to_oas30(definition)
    # The seed file is shared with the importer, so the advisory wording is added to the
    # published components only (#2620).
    for component in ("SeedDocumentProject", "SeedDocumentProgram"):
        methodology = components[component]["properties"]["methodology"]
        methodology["description"] = "Planning methodology preset. " + METHODOLOGY_ADVISORY_NOTE
    # Likewise the note every other ``governance_class`` field publishes (ADR-1794).
    task = components["SeedDocumentTask"]["properties"]["governance_class"]
    task["description"] = GOVERNANCE_CLASS_HELP
    return components


def postprocess_seed_document(result: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
    """drf-spectacular post-processing hook that registers :func:`seed_components`."""
    result.setdefault("components", {}).setdefault("schemas", {}).update(seed_components())
    return result
