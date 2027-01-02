"""OpenAPI / drf-spectacular customizations for SDK-quality schema output (#1333).

Generated clients (openapi-generator, Orval, openapi-typescript) key their method
names, doc comments, and API-class grouping off three schema facets that
drf-spectacular leaves thin by default:

* ``summary`` — the human label a client renders as the method doc comment. Without
  it, tools fall back to the raw ``operationId`` (``v1_calendars_exceptions_create``),
  which produces unreadable SDK docs.
* ``tags`` — the grouping key. drf-spectacular tags every ``/api/v1/`` operation
  ``"v1"`` by default, so a generated client collapses the whole API into a single
  ``V1Api`` class. Meaningful tags split it into ``ProjectsApi``, ``SprintsApi``,
  ``SchedulingApi``, … the way an SDK consumer expects.
* ``security`` — a global default plus explicit ``security: []`` on the public
  endpoints, so a client knows which calls need a credential and which do not.

Rather than hand-annotate ~300 view methods (error-prone, and every *new* endpoint
would silently regress coverage), the mechanical facets are filled by a single
post-processing hook that derives them from the request path — so coverage is
complete today and stays complete as endpoints are added. A view can still override
any facet with an explicit ``@extend_schema(...)``; the hook only fills what is
missing (summary) or still default (the ``"v1"`` tag).

The ``429`` documentation is injected by a custom :class:`AutoSchema` subclass
because throttling is a *view* attribute (``throttle_classes``) that is not visible
in the final schema dict — only the schema generator, which holds the view, can see
it.

The same subclass narrows ``security`` per-method on MCP-readable views (#2659):
``McpReadableViewMixin`` adds ``projectApiTokenAuth`` at the view level, but the
project/program-scoped credentials unique to that scheme are refused on the whole
MCP surface, so the unsafe methods must not advertise it. A ``legacy:full``
personal token *can* write there since #2877 and is described by
``personalApiTokenAuth``, which those operations already carry.
"""

from __future__ import annotations

from copy import deepcopy
from typing import Any, cast

from drf_spectacular.openapi import AutoSchema
from drf_spectacular.utils import OpenApiParameter
from rest_framework.permissions import SAFE_METHODS
from rest_framework.settings import api_settings

from trueppm_api.core.demo_read_only import DEMO_READ_ONLY_CODE
from trueppm_api.core.exception_handlers import (
    INVALID_UUID_CODE,
    PARSE_ERROR_CODE,
    UNPAIRED_SURROGATE_CODE,
)
from trueppm_api.core.middleware import NUL_BYTE_CODE

# ---------------------------------------------------------------------------
# Tag definitions
# ---------------------------------------------------------------------------

# The top-level ``tags`` block (name + description for each tag below) is declared
# in ``SPECTACULAR_SETTINGS["TAGS"]`` in settings/base.py — it is defined there
# rather than imported from here because Django settings must not import
# DRF-dependent app code. The two must stay in lockstep: every tag this module can
# assign is described in that block.

# Top-level path segment -> tag. Anything not listed falls through to the segment
# itself (which will already be a sensible resource name).
_TOP_TAG: dict[str, str] = {
    "acceptance-criteria": "tasks",
    "admin": "meta",
    "auth": "auth",
    "calendars": "calendars",
    "cascade-classification-operations": "projects",
    "dependencies": "tasks",
    "edition": "meta",
    "health": "meta",
    "import-templates": "import-export",
    "readyz": "meta",
    "integrations": "integrations",
    # ADR-1237: project/program key lookups, folded under `projects` rather than
    # minting a top-level tag for two small read-only endpoints.
    "keys": "projects",
    "me": "me",
    "bulk-edit-operations": "projects",
    "paste-many-operations": "projects",
    "poker": "sprints",
    "programs": "programs",
    "project-resources": "resources",
    "project-templates": "projects",
    "projects": "projects",
    "recurrence-rules": "tasks",
    "resource-skills": "resources",
    "resolve": "projects",
    "resources": "resources",
    "retro-items": "sprints",
    "scope-changes": "sprints",
    "share": "share",
    "skills": "resources",
    "slip-conflicts": "scheduling",
    "sprint-task-outcomes": "sprints",
    "sprints": "sprints",
    # ADR-0880 (#2974): the structural undo ledger, folded under `projects` with its
    # ADR-0810 siblings (`paste-many-operations` and the rest)
    # rather than minting a top-level tag for one read-only ledger.
    "structural-operations": "projects",
    "task-resources": "resources",
    "task-runs": "tasks",
    "task-skill-requirements": "resources",
    "tasks": "tasks",
    "teams": "teams",
    "template-applications": "projects",
    "users": "workspace",
    "velocity-suggestions": "sprints",
    "workspace": "workspace",
    "ws": "sync",
}

# Second path segment under /projects/ or /programs/ -> tag, so nested resources
# land in their own SDK class instead of the umbrella Projects/Programs class.
_SUB_TAG: dict[str, str] = {
    "tasks": "tasks",
    "task": "tasks",
    "milestones": "tasks",
    "acceptance-results": "tasks",
    "acceptance-criteria": "tasks",
    "baseline": "scheduling",
    "baselines": "scheduling",
    "schedule": "scheduling",
    "scheduler": "scheduling",
    "monte-carlo": "scheduling",
    "forecast": "scheduling",
    "risk": "scheduling",
    "risks": "scheduling",
    "slip-conflicts": "scheduling",
    "critical-path": "scheduling",
    "sprints": "sprints",
    "sprint": "sprints",
    "sprint-health": "sprints",
    "velocity": "sprints",
    "retrospective": "sprints",
    "standup": "sprints",
    "burn": "sprints",
    "board": "sprints",
    "product-backlog": "sprints",
    "queue": "sprints",
    "ceremonies": "sprints",
    "backlog": "sprints",
    "resources": "resources",
    "resource-allocation": "resources",
    "resource-contention": "resources",
    "utilization": "resources",
    "members": "members",
    "teams": "teams",
    "webhooks": "webhooks",
    "integrations": "integrations",
    "integrations-summary": "integrations",
    "import": "import-export",
    "imports": "import-export",
    "export": "import-export",
    "share-links": "share",
}

# ---------------------------------------------------------------------------
# Security
# ---------------------------------------------------------------------------

# The default requirement advertised at the document root: a caller authenticates
# with either a bearer JWT or the session cookie. Operations that accept a project
# API token additionally list ``projectApiTokenAuth`` on their own operation-level
# ``security`` (emitted by drf-spectacular from the view's authentication classes).
GLOBAL_SECURITY: list[dict[str, list[str]]] = [{"jwtAuth": []}, {"cookieAuth": []}]

# Endpoints that require no credential at all. They must carry an explicit
# ``security: []`` so a generated client does not attach a (non-existent) token.
PUBLIC_PATHS: frozenset[str] = frozenset(
    {
        "/api/v1/auth/logout/",
        "/api/v1/auth/oidc/callback/",
        "/api/v1/auth/oidc/discover/",
        "/api/v1/auth/oidc/login/",
        "/api/v1/auth/token/",
        "/api/v1/auth/token/refresh/",
        "/api/v1/edition/",
        "/api/v1/health/",
        "/api/v1/readyz",
        "/api/v1/integrations/projects/{project_pk}/git-webhook/",
        "/api/v1/workspace/invites/accept/",
    }
)

# Paths where only some methods are public. The workspace logo is served
# anonymously (GET) but uploaded and cleared by an authenticated admin, so
# marking the whole path public advertised the writes as unauthenticated.
PUBLIC_METHODS_BY_PATH: dict[str, frozenset[str]] = {
    "/api/v1/workspace/logo/": frozenset({"get"}),
}

_HTTP_METHODS = ("get", "post", "put", "patch", "delete", "head", "options", "trace")

# Attribute stamped on a viewset ``@action`` handler to opt its list response out
# of drf-spectacular's automatic pagination-envelope wrapping (see
# :func:`suppress_list_pagination` and :meth:`TruePPMAutoSchema._get_paginator`).
_SUPPRESS_PAGINATION_ATTR = "spectacular_suppress_pagination"
_JSON_MEDIA_TYPE = "application/json"


# Declared by hand because the cursor endpoints are plain ``APIView`` handlers (or
# actions on a viewset whose class-level paginator is page-number) that build a
# ``CursorPagination`` inline, so drf-spectacular never sees the paginator and
# publishes neither query parameter (#4611). The page size cap mirrors the
# ``max_page_size`` of the three cursor paginators.
CURSOR_PAGINATION_PARAMETERS: list[OpenApiParameter] = [
    OpenApiParameter(
        "cursor",
        str,
        description=(
            "Opaque continuation token. Pass the `cursor` value taken from the `next` "
            "or `previous` URL of the previous response; omit it for the first page."
        ),
    ),
    OpenApiParameter(
        "page_size",
        int,
        description="Rows per page. Default 50, maximum 200.",
    ),
]


def suppress_list_pagination(view_func: Any) -> Any:
    """Mark a viewset ``@action``'s list response as NON-paginated for the schema.

    drf-spectacular auto-wraps any ``many=True`` response of a view whose
    ``pagination_class`` is set in that paginator's envelope
    (``Paginated…List``). Actions that deliberately return a **bare array** — a
    small, capped, or fixed-size list the client consumes directly — must opt out
    so the generated schema matches the real response body; otherwise the
    committed schema claims a paginated object and every such response fails
    ``response_schema_conformance`` (#2127). Pairs with
    :meth:`TruePPMAutoSchema._get_paginator`.
    """
    setattr(view_func, _SUPPRESS_PAGINATION_ATTR, True)
    return view_func


_IRREGULAR_SINGULAR = {
    "criteria": "criterion",
    "analyses": "analysis",
    "indices": "index",
    "people": "person",
}

# Verbs used for standard CRUD-style detail operations, keyed by HTTP method.
_DETAIL_VERB = {
    "get": "Retrieve",
    "put": "Update",
    "patch": "Partially update",
    "delete": "Delete",
    "post": "Update",
}


def _humanize(segment: str) -> str:
    """``acceptance-results`` -> ``acceptance results`` (lower, space-separated)."""
    return segment.replace("-", " ").replace("_", " ").strip().lower()


def _singularize(phrase: str) -> str:
    """Singularize the last word of a humanized phrase (naive, with irregulars)."""
    if not phrase:
        return phrase
    words = phrase.split()
    last = words[-1]
    if last in _IRREGULAR_SINGULAR:
        singular = _IRREGULAR_SINGULAR[last]
    elif last.endswith("ies") and len(last) > 3:
        singular = last[:-3] + "y"
    elif last.endswith(("ses", "xes", "ches", "shes")):
        singular = last[:-2]
    elif last.endswith("s") and not last.endswith("ss"):
        singular = last[:-1]
    else:
        singular = last
    words[-1] = singular
    return " ".join(words)


def _sentence_case(text: str) -> str:
    return text[:1].upper() + text[1:] if text else text


def _path_segments(path: str) -> list[str]:
    """Path parts with the ``api``/``v1`` prefix stripped."""
    return [p for p in path.split("/") if p and p not in ("api", "v1")]


def _derive_tag(path: str) -> str:
    segments = _path_segments(path)
    literals = [p for p in segments if not (p.startswith("{") and p.endswith("}"))]
    if not literals:
        return "meta"
    top = literals[0]
    if top in ("projects", "programs") and len(literals) > 1:
        return _SUB_TAG.get(literals[1], top)
    return _TOP_TAG.get(top, top)


def _derive_summary(path: str, method: str, collection_paths: frozenset[str]) -> str:
    """Build a human ``summary`` from the request path and HTTP method.

    The path structure disambiguates the three shapes an SDK cares about:
    collection (``List``/``Create``), detail-by-id (``Retrieve``/``Update``/…) and
    custom action (``Accept``/``Close``/…). A trailing literal is a *collection*
    when a child ``.../{id}/`` path exists, otherwise it is treated as an action
    (POST) or a singleton sub-resource (GET/PUT/PATCH/DELETE).
    """
    method = method.lower()
    segments = _path_segments(path)
    if not segments:
        return _sentence_case(method)

    last = segments[-1]

    # Detail-by-id: the resource is the collection immediately above the id.
    if last.startswith("{") and last.endswith("}"):
        return _detail_summary(segments, method)

    # Trailing literal that owns a ``.../{id}/`` route -> a collection.
    normalized = path if path.endswith("/") else path + "/"
    if normalized in collection_paths:
        return _collection_summary(last, method)

    # Trailing literal with no child id route: a custom action (POST) or a
    # singleton sub-resource (safe/idempotent methods).
    return _action_summary(segments, method)


def _detail_summary(segments: list[str], method: str) -> str:
    """Summary for a detail-by-id path: ``<verb> <singular resource>``."""
    parent = segments[-2] if len(segments) > 1 else segments[-1]
    resource = _singularize(_humanize(parent))
    return f"{_DETAIL_VERB.get(method, 'Retrieve')} {resource}"


def _collection_summary(last: str, method: str) -> str:
    """Summary for a collection path: ``List``/``Create``/``<verb>`` the resource."""
    human = _humanize(last)
    if method == "get":
        return f"List {human}"
    if method == "post":
        return f"Create {_singularize(human)}"
    return f"{_DETAIL_VERB.get(method, 'Update')} {_singularize(human)}"


def _action_summary(segments: list[str], method: str) -> str:
    """Summary for a custom action (POST) or singleton sub-resource (safe methods)."""
    last = segments[-1]
    preceding_literals = [p for p in segments[:-1] if not (p.startswith("{") and p.endswith("}"))]
    owner_segment = preceding_literals[-1] if preceding_literals else last
    has_parent_id = any(p.startswith("{") and p.endswith("}") for p in segments[:-1])

    if method == "post":
        verb = _sentence_case(_humanize(last))
        owner_human = _humanize(owner_segment)
        owner = _singularize(owner_human) if has_parent_id else owner_human
        if owner_segment == last:
            return verb
        return f"{verb} {owner}"

    return f"{_DETAIL_VERB.get(method, 'Retrieve')} {_singularize(_humanize(last))}"


def _collection_paths(paths: dict[str, Any]) -> frozenset[str]:
    """Paths that own a child ``.../{param}/`` route (i.e. real collections)."""
    collections: set[str] = set()
    for path in paths:
        segments = path.rstrip("/").split("/")
        if not segments:
            continue
        tail = segments[-1]
        if tail.startswith("{") and tail.endswith("}"):
            parent = "/".join(segments[:-1]) + "/"
            collections.add(parent)
    return frozenset(collections)


def postprocess_openapi(
    result: dict[str, Any],
    generator: Any,
    request: Any,
    public: bool,
    **kwargs: Any,
) -> dict[str, Any]:
    """Fill SDK-quality facets the per-view annotations leave thin (#1333).

    * add a derived ``summary`` to every operation that lacks one;
    * replace the default ``"v1"`` tag with a meaningful resource tag;
    * set a document-level ``security`` default and mark public paths ``security: []``.
    * rewrite every bare ``format: "time"`` to a pattern (see ``_rewrite_time_format``).
    * publish the role ordinal as a banded integer, not a closed enum
      (see ``_publish_role_ordinal``, ADR-1291);
    * mark every enum open or exhaustive (see ``_mark_enum_openness``, ADR-1291).

    Explicit ``@extend_schema`` values are never overwritten — a non-default tag is
    kept, and an existing summary is left untouched.
    """
    paths = result.get("paths", {})
    collection_paths = _collection_paths(paths)

    for path, operations in paths.items():
        for method, operation in operations.items():
            if method not in _HTTP_METHODS or not isinstance(operation, dict):
                continue
            is_public = path in PUBLIC_PATHS or method in PUBLIC_METHODS_BY_PATH.get(
                path, frozenset()
            )
            _annotate_operation(operation, path, method, collection_paths, is_public)

    _register_validation_error_detail(result)
    _register_demo_read_only_error(result)
    _register_auth_errors(result)
    _register_idempotency_conflict(result)
    # After the shared 400s are registered, before the enum-openness pass.
    _declare_nul_byte_refusal(result)
    _declare_input_refusals(result)
    _type_uuid_path_params(result)
    _describe_path_params(result)
    _rewrite_time_format(result)
    # Order matters: the role ordinal stops being an enum before the openness pass
    # runs, so it is never marked as one.
    _publish_role_ordinal(result)
    _mark_enum_openness(result)
    _unrequire_role_omitted_fields(result)
    _mark_legacy_enum_values(result)

    # Document-level default so a client knows the baseline auth scheme.
    result["security"] = list(GLOBAL_SECURITY)
    return result


#: Read-only response fields a serializer OMITS (not nulls) below a role floor.
#: drf-spectacular marks every read-only field ``required``, which tells a generated
#: client the key is always present — false for a caller below the floor, who never
#: receives it. Keyed ``(component, field)``; each entry names its gate.
ROLE_OMITTED_RESPONSE_FIELDS: frozenset[tuple[str, str]] = frozenset(
    {
        # ADR-1324 §4, ADR-1462: workspace ADMIN or Rate editor
        # (ResourceSerializer.to_representation).
        ("Resource", "cost_rate"),
        # #3838: HR data, workspace ADMIN or the row's own user (like ``email``).
        ("Resource", "employee_id"),
        # #3588: attached only by ``GET /resources/?task=`` for a member of the task's
        # project (#3571); absent on every other row and every other endpoint.
        ("Resource", "skill_fit"),
        ("Resource", "missing_skills"),
        # #5102: guest roster size, workspace ADMIN only
        # (WorkspaceSettingsSerializer.to_representation).
        ("WorkspaceSettings", "guest_count"),
    }
)


def _unrequire_role_omitted_fields(result: dict[str, Any]) -> None:
    """Drop :data:`ROLE_OMITTED_RESPONSE_FIELDS` from their component's ``required``."""
    schemas = result.get("components", {}).get("schemas", {})
    for component, field in ROLE_OMITTED_RESPONSE_FIELDS:
        required = schemas.get(component, {}).get("required")
        if isinstance(required, list) and field in required:
            required.remove(field)


# RFC 3339 `full-time` (what JSON Schema's `format: "time"` validates against)
# requires a trailing offset (`09:30:00Z` / `09:30:00+00:00`). Every DRF
# ``TimeField`` in this API represents a local wall-clock time-of-day (a daily
# notification slot, a retention run time) rather than a UTC instant, and is
# serialized as bare ``HH:MM:SS`` with no offset — so drf-spectacular's default
# ``format: "time"`` mapping (``OpenApiTypes.TIME``) makes a claim the response
# never satisfies. There is no accurate JSON Schema ``format`` for "local time,
# no offset"; a pattern matching the real serialization is correct instead
# (schemathesis job #16501510109 / #3811).
_TIME_OF_DAY_PATTERN = r"^\d{2}:\d{2}:\d{2}(\.\d{1,6})?$"


def _rewrite_time_format(node: Any) -> None:
    """Replace every ``{"type": "string", "format": "time"}`` schema node in place.

    Walks the whole document (not just ``components.schemas``) because the same
    property can also appear inline in request/response bodies and parameters.
    """
    if isinstance(node, dict):
        if node.get("type") == "string" and node.get("format") == "time":
            del node["format"]
            node["pattern"] = _TIME_OF_DAY_PATTERN
        for value in node.values():
            _rewrite_time_format(value)
    elif isinstance(node, list):
        for item in node:
            _rewrite_time_format(item)


#: Choice descriptions drf-spectacular generates for a value the API still serves but
#: no longer accepts on a write, mapped to the description to publish instead. The
#: value stays in the enum because legacy rows still carry it and a read must be
#: able to describe them; a split read/write enum was judged not worth the churn to
#: every generated client. ``TaskStatus.ON_HOLD``: refused with ``legacy_status`` on
#: a task write since #1781 (re-sending the value a legacy row already holds is
#: allowed), and folded to ``BACKLOG`` everywhere it is displayed.
LEGACY_ENUM_DESCRIPTIONS: dict[str, str] = {
    "* `ON_HOLD` - On hold": (
        "* `ON_HOLD` - On hold (legacy: served on rows that still carry it, refused on"
        " write with `legacy_status`; displayed as `BACKLOG`)"
    ),
}


def _with_legacy_notes(desc: str) -> str:
    """``desc`` with each legacy choice line substituted, at most once."""
    for generated, legacy in LEGACY_ENUM_DESCRIPTIONS.items():
        if generated in desc and legacy not in desc:
            desc = desc.replace(generated, legacy)
    return desc


def _mark_legacy_enum_values(node: Any) -> None:
    """Rewrite each generated choice line in :data:`LEGACY_ENUM_DESCRIPTIONS` in place.

    Runs over every ``description`` string in the document, so the enum component
    and every field that repeats its choices inline say the same thing.
    """
    if isinstance(node, dict):
        desc = node.get("description")
        if isinstance(desc, str):
            node["description"] = _with_legacy_notes(desc)
        for value in node.values():
            _mark_legacy_enum_values(value)
    elif isinstance(node, list):
        for item in node:
            _mark_legacy_enum_values(item)


# ---------------------------------------------------------------------------
# Enum openness (ADR-1291, #4593)
# ---------------------------------------------------------------------------

#: Vendor extension carried by every ``enum`` node in the published document.
#: Namespaced rather than reusing Zalando's ``x-extensible-enum`` on purpose: that
#: convention takes an *array* of values and *replaces* ``enum``, so a tool that
#: knows it would misread a string flag sitting beside ``enum``. See ADR-1291 for
#: why ``enum`` is kept instead of replaced.
ENUM_OPENNESS_KEY = "x-trueppm-enum"
ENUM_OPEN = "open"
ENUM_EXHAUSTIVE = "exhaustive"

#: The enum components that are genuinely closed. Everything else is open: a
#: later release may add a value, and a client must tolerate one it does not know
#: (``stability.md`` § Change classes). Keep this short — every entry is a promise
#: that adding a value is a Breaking change — and give each one a reason.
EXHAUSTIVE_ENUMS: dict[str, str] = {
    # drf-spectacular's structural devices for "blank" and "null" on a nullable /
    # blankable choice field (`oneOf: [{X}, {BlankEnum}, {NullEnum}]`). They are not
    # vocabularies; opening them would make every such `oneOf` accept any value.
    "BlankEnum": "drf-spectacular's empty-string branch of a blankable choice field",
    "NullEnum": "drf-spectacular's null branch of a nullable choice field",
    # The four precedence-diagramming relationships are the whole set by
    # definition, and both scheduling engines hard-code exactly four. A fifth would
    # be a new engine contract, which is Breaking whatever the schema says.
    "DepTypeEnum": "FS/SS/FF/SF is the complete set of CPM dependency types",
    # Python's weekday() integers. There is no eighth day.
    "DigestWeekdayEnum": "the seven weekdays, 0 (Monday) to 6 (Sunday)",
    # Discriminator tags. Each names which `oneOf` variant a response is; a client
    # dispatches on it, and a new chart type or engine pass arrives as a new variant
    # with its own tag rather than as a new value of an existing variant's tag.
    "ProjectBurnCombinedChartTypeEnum": "discriminator tag of the ProjectBurnResponse variant",
    "ProjectBurnSeriesChartTypeEnum": "discriminator tag of the ProjectBurnResponse variant",
    "ScheduleCpmDerivationPassEnum": "tags the CPM variant of ScheduleDerivationResponse",
    "ScheduleMonteCarloDerivationPassEnum": (
        "tags the Monte Carlo variant of ScheduleDerivationResponse"
    ),
}


def _inline_enum_openness(node: dict[str, Any]) -> str:
    """Openness of an enum declared inline (a parameter or an anonymous property).

    A boolean or null constant (``sent: [false]``) has no room to grow, so it is
    exhaustive; any other inline vocabulary follows the open default.
    """
    if node.get("type") == "boolean" or all(v is None for v in node.get("enum", [])):
        return ENUM_EXHAUSTIVE
    return ENUM_OPEN


def _mark_inline_enums(node: Any) -> None:
    if isinstance(node, dict):
        if "enum" in node and ENUM_OPENNESS_KEY not in node:
            node[ENUM_OPENNESS_KEY] = _inline_enum_openness(node)
        for value in node.values():
            _mark_inline_enums(value)
    elif isinstance(node, list):
        for item in node:
            _mark_inline_enums(item)


def _mark_enum_openness(result: dict[str, Any]) -> None:
    """Mark every ``enum`` node in the document ``open`` or ``exhaustive`` (#4593).

    Before this every one of the 143 enum components was published closed, while
    ``stability.md`` called a new enum value an Additive change — so the schema
    told strict generated clients (and the e2e schema guard) to reject exactly the
    change the policy promised was safe. The default is now open; the closed ones
    are named in :data:`EXHAUSTIVE_ENUMS` with a reason each.

    ``enum`` itself is kept rather than replaced, so typed clients still get the
    known values and the reference docs still list them. The marker is what a
    client reads to decide whether an unrecognized value is a bug or a newer
    server; ADR-1291 records the trade-off.
    """
    schemas = result.get("components", {}).get("schemas", {})
    for name, schema in schemas.items():
        if isinstance(schema, dict) and "enum" in schema:
            schema[ENUM_OPENNESS_KEY] = ENUM_EXHAUSTIVE if name in EXHAUSTIVE_ENUMS else ENUM_OPEN
    # Then everything still unmarked: inline property, parameter and response enums.
    _mark_inline_enums(result)


#: The component every role field is published as (ADR-0072 Amendment 2, ADR-1291).
ROLE_ORDINAL = "RoleOrdinal"
_ROLE_ENUM_REF = "#/components/schemas/RoleEnum"
_ROLE_ORDINAL_REF = f"#/components/schemas/{ROLE_ORDINAL}"


def _role_ordinal_schema() -> dict[str, Any]:
    """The banded-integer schema for a role ordinal, derived from ``Role`` itself.

    Derived rather than written out so the published OSS ordinals cannot drift
    from the model's choices.
    """
    from trueppm_api.apps.access.models import Role  # app code: import at call time

    tiers = ", ".join(f"`{member.value}` {member.name}" for member in Role)
    return {
        "type": "integer",
        "minimum": int(min(Role)),
        "maximum": int(max(Role)),
        "description": (
            "A role ordinal (ADR-0072). This is a banded integer, not a closed set. "
            f"The five OSS roles are {tiers}; their display names depend on the "
            "project or program vocabulary. The ordinals between them (2-99, "
            "101-199, 201-299 and 301-399) are reserved for Enterprise custom "
            "roles, and an Enterprise install may return one. A client must accept "
            "any integer in range: compare with `>=` against the OSS ordinal that "
            "opens a band to decide what a role may do, and render an unrecognized "
            "ordinal by the band it falls in. `0` and anything above the owner "
            "ordinal are never assigned. An OSS server accepts only the five OSS "
            "ordinals on write."
        ),
    }


def _rewrite_ref(node: Any, old: str, new: str) -> None:
    if isinstance(node, dict):
        if node.get("$ref") == old:
            node["$ref"] = new
        for value in node.values():
            _rewrite_ref(value, old, new)
    elif isinstance(node, list):
        for item in node:
            _rewrite_ref(item, old, new)


def _publish_role_ordinal(result: dict[str, Any]) -> None:
    """Publish ``role`` / ``default_member_role`` / ``my_role`` as a banded integer.

    drf-spectacular derives a closed ``RoleEnum = [1, 100, 200, 300, 400]`` from
    the ``Role`` choices. That enum is closed over the very ordinals ADR-0072
    reserves for Enterprise custom roles, so an Enterprise install returning a
    role at 250 would violate the published OSS contract by design (#4593). The
    component is replaced by :data:`ROLE_ORDINAL` and every reference repointed.

    Some fields carry a project ``Role`` ordinal as a plain ``integer`` with no
    reference to the role at all: a ``SerializerMethodField`` (``my_role``,
    ``max_project_role``) or a bare ``IntegerField`` whose choices are enforced in
    ``validate`` rather than declared. They are pointed at the same component so
    their bands are documented in the one place every role field reads them from.
    ``my_role`` is matched on every component that declares it; the others are
    named in :data:`_BARE_ROLE_FIELDS`.
    """
    schemas = result.get("components", {}).get("schemas")
    if not schemas or "RoleEnum" not in schemas:
        return
    del schemas["RoleEnum"]
    schemas[ROLE_ORDINAL] = _role_ordinal_schema()
    _rewrite_ref(result, _ROLE_ENUM_REF, _ROLE_ORDINAL_REF)
    for name, schema in schemas.items():
        properties = schema.get("properties", {}) if isinstance(schema, dict) else {}
        for field in ("my_role", *_BARE_ROLE_FIELDS.get(name, ())):
            _point_at_role_ordinal(properties.get(field))
    result["components"]["schemas"] = dict(sorted(schemas.items()))


#: Component -> properties that carry a project ``Role`` ordinal as a bare
#: ``integer``. Workspace-role fields (``workspace_role``, ``role_value``, the
#: workspace member/invite ``role``, SSO ``default_role``) are deliberately absent:
#: they are ``WorkspaceRole`` ordinals, a different scale this component does not
#: describe.
_BARE_ROLE_FIELDS: dict[str, tuple[str, ...]] = {
    "ProjectMembershipWriteRequest": ("role",),
    "PatchedProjectMembershipUpdateRequest": ("role",),
    "GroupProjectLink": ("role",),
    "GroupProjectWriteRequest": ("role",),
    "Me": ("max_project_role",),
}


def _point_at_role_ordinal(prop: Any) -> None:
    """Turn ``{type: integer, ...}`` into ``{allOf: [RoleOrdinal], ...}`` in place."""
    if not isinstance(prop, dict) or prop.get("type") != "integer":
        return
    del prop["type"]
    rest = dict(prop)
    prop.clear()
    prop["allOf"] = [{"$ref": _ROLE_ORDINAL_REF}]
    prop.update(rest)


def _register_validation_error_detail(result: dict[str, Any]) -> None:
    """Register the recursive ``ValidationErrorDetail`` component (#3324).

    It is defined here rather than through drf-spectacular's component registry
    because nothing in the API is serialized by it — it describes DRF's *error*
    output, which has no serializer to introspect. The ``$ref`` that points at it
    is injected per-operation by :class:`TruePPMAutoSchema`, so registering it in
    the finished document is what makes that ``$ref`` resolve.

    Re-sorted afterwards because drf-spectacular emits ``components.schemas``
    alphabetically; appending to the end would make the committed
    ``docs/api/openapi.json`` diff against a fresh regenerate on ordering alone.
    """
    schemas = result.setdefault("components", {}).setdefault("schemas", {})
    schemas[VALIDATION_ERROR_DETAIL] = deepcopy(_VALIDATION_ERROR_DETAIL_SCHEMA)
    result["components"]["schemas"] = dict(sorted(schemas.items()))


DEMO_READ_ONLY_ERROR = "DemoReadOnlyError"


def _register_demo_read_only_error(result: dict[str, Any]) -> None:
    """Register the ``403`` body demo read-only mode returns for every refused write.

    The demo read-only middleware answers before routing, so no operation has a view to
    attach this response to, and stamping a ``403`` onto every write operation would
    describe a response the vast majority of deployments can never return. A single
    named component, which ``api/errors.md`` and the API description point at, is the
    honest shape: any unsafe request may return it, but only when the deployment sets
    ``TRUEPPM_DEMO_READ_ONLY``.

    Re-sorted for the same reason as :func:`_register_validation_error_detail`: the
    committed ``docs/api/openapi.json`` must not diff against a fresh regenerate on
    ordering alone.
    """
    schemas = result.setdefault("components", {}).setdefault("schemas", {})
    schemas[DEMO_READ_ONLY_ERROR] = {
        "type": "object",
        "description": (
            "Returned with HTTP 403 for every `POST`, `PUT`, `PATCH` or `DELETE` under "
            "`/api/` when the deployment runs in demo read-only mode "
            "(`TRUEPPM_DEMO_READ_ONLY=true`), except sign-in, token refresh and sign-out. "
            "Independent of role, permission class and authentication: an Owner and an "
            "anonymous caller are refused identically, and retrying with more permission "
            "never helps. A normal installation never returns it."
        ),
        "properties": {
            "detail": {
                "type": "string",
                "description": "Human-readable explanation. May be reworded; do not match on it.",
            },
            "code": {
                "type": "string",
                "enum": [DEMO_READ_ONLY_CODE],
                "description": "Stable machine-readable refusal code. Branch on this.",
            },
        },
        "required": ["detail", "code"],
        "additionalProperties": False,
    }
    result["components"]["schemas"] = dict(sorted(schemas.items()))


def _annotate_operation(
    operation: dict[str, Any],
    path: str,
    method: str,
    collection_paths: frozenset[str],
    is_public: bool,
) -> None:
    """Fill a single operation's ``summary``/``tags``/``security`` in place.

    Explicit ``@extend_schema`` values are preserved: an existing summary and a
    non-default tag are left untouched.
    """
    if not operation.get("summary"):
        operation["summary"] = _derive_summary(path, method, collection_paths)

    tags = operation.get("tags")
    if not tags or tags == ["v1"]:
        operation["tags"] = [_derive_tag(path)]

    if is_public:
        operation["security"] = []


# ---------------------------------------------------------------------------
# 429 documentation via a custom AutoSchema
# ---------------------------------------------------------------------------

# The 403 an API-token caller receives on the credential-management surface (#2878) and
# on SSO provider configuration (#3551). Declared on every operation whose view carries
# ``IsNotTokenAuthenticated``, so an integrator scripting against a token learns from the
# contract that this refusal is by design rather than discovering it as an apparent
# permissions bug. Worded for the whole surface rather than the token routes alone: it is
# emitted verbatim on SSO operations too, where a token-management-specific sentence
# would be a confidently wrong diagnosis.
_TOKEN_REFUSED_RESPONSE = {
    "description": (
        "Refused because the caller authenticated with an API token. Managing "
        "credentials, sign-in configuration or exports requires a session or JWT — a token can "
        "neither mint, list or revoke tokens, nor read or reconfigure SSO providers — "
        "so that revoking a leaked credential is actual containment. The ``refusal`` "
        "envelope carries ``reason: policy`` and ``constraint: capability_scope``. A "
        "token that is revoked, expired, or carries the wrong scope for this surface is "
        "rejected earlier, by the authenticator, and receives ``401`` with "
        "``reason: identity`` instead. This status is also returned to a *session* "
        "caller who lacks the required role; that refusal carries ``detail`` alone, "
        "with no ``refusal`` envelope."
    ),
    "content": {
        _JSON_MEDIA_TYPE: {
            "schema": {
                "type": "object",
                "properties": {
                    "detail": {
                        "type": "string",
                        "example": (
                            "API tokens cannot manage credentials, sign-in "
                            "configuration, memberships or exports. Sign in "
                            "to perform this action."
                        ),
                    },
                    "refusal": {
                        "type": "object",
                        "properties": {
                            "verdict": {"type": "string", "example": "refused"},
                            "reason": {"type": "string", "example": "policy"},
                            "constraint": {"type": "string", "example": "capability_scope"},
                        },
                    },
                },
            }
        }
    },
}


def _human_only_refused_response(message: str) -> dict[str, Any]:
    """The 403 of a decision only a person may take, in the guard's own words.

    The refusal is about the credential, so it is marked ``identity`` rather than the
    ``policy`` mark :data:`_TOKEN_REFUSED_RESPONSE` documents, and that sentence about
    managing credentials would misdiagnose it.
    """
    return {
        "description": (
            f"{message} The refusal envelope carries reason identity and constraint "
            "token_identity, and the attempt is recorded in the agent actions log. This "
            "status is also returned to a session caller who lacks the required role; that "
            "refusal carries detail alone, with no refusal envelope."
        ),
        "content": {
            _JSON_MEDIA_TYPE: {
                "schema": {
                    "type": "object",
                    "properties": {
                        "detail": {"type": "string", "example": message},
                        # A role refusal on the same route may add these, as
                        # PermissionDeniedError declares everywhere else.
                        "code": {
                            "type": "string",
                            "description": "Stable refusal code, when present.",
                        },
                        "reason": {
                            "type": "string",
                            "description": "Refusal reason, when present.",
                        },
                        "refusal": {
                            "type": "object",
                            "properties": {
                                "verdict": {"type": "string", "example": "refused"},
                                "reason": {"type": "string", "example": "identity"},
                                "constraint": {"type": "string", "example": "token_identity"},
                            },
                        },
                    },
                }
            }
        },
    }


#: Component name for the recursive validation-error value (#3324).
VALIDATION_ERROR_DETAIL = "ValidationErrorDetail"
_VALIDATION_ERROR_DETAIL_REF = {"$ref": f"#/components/schemas/{VALIDATION_ERROR_DETAIL}"}

#: What one field key in a 400 body can hold (#3324).
#:
#: #3286 declared this as ``array<string>`` and the first nightly ``api:fuzz`` run
#: after it merged failed three operations on ``response_schema_conformance``:
#: ``POST /projects/``, ``POST /programs/`` and ``PATCH /auth/me/profile/`` all
#: returned ``{"0": [...], "1": [...]}`` under a field key, which is not an array.
#: That is not a defect in the response — ``ListField.to_internal_value``
#: accumulates per-item errors into a dict keyed by ITEM INDEX and raises
#: ``ValidationError`` on it, and the index is the part a client needs to point at
#: the offending element. The contract was the thing that was too narrow.
#:
#: Four shapes reach a field key, and only the first was declared:
#:
#:   ``["msg", ...]``                     flat field
#:   ``{"0": ["msg"]}``                   ``ListField`` — keyed by item index
#:   ``{"sub": ["msg"]}``                 nested serializer — keyed by subfield
#:   ``[{}, {"sub": ["msg"]}]``           ``many=True`` — one entry per submitted item
#:   ``{"non_field_errors": ["msg"]}``    a constraint on the list as a whole (#3596)
#:
#: The last one keys on neither an index nor a subfield: a length cap, or a value that
#: is not a list at all, has no failing *item* to point at, so ``ListSerializer`` puts
#: it under ``non_field_errors``. Declaring only "index or subfield name" sent an
#: integrator looking for a ``"0"`` key that is never there.
#:
#: Recursive rather than an enumeration of those four, because nesting composes: a
#: ``ListField`` inside a ``many=True`` serializer nests one level deeper than any
#: of them and would need a fifth branch, then a sixth. The invariant that holds at
#: every depth is the one declared here — **strings at the leaves**. The three
#: branches are disjoint by ``type``, so ``oneOf`` is exact rather than merely
#: permissive: no value matches two of them.
_VALIDATION_ERROR_DETAIL_SCHEMA = {
    "description": (
        "One field's validation errors. A flat field yields a list of messages. A "
        "list field or nested serializer nests one level further, as an object keyed "
        "by item index or by subfield name; a ``many=True`` serializer yields one "
        "entry per submitted item, ``{}`` where that item validated. A constraint on "
        "the list as a whole — its length, or a value that is not a list — has no "
        "failing item to point at and keys on ``non_field_errors`` instead. Nesting is "
        "arbitrarily deep and the leaves are always message strings."
    ),
    "oneOf": [
        {"type": "string"},
        {"type": "array", "items": _VALIDATION_ERROR_DETAIL_REF},
        {"type": "object", "additionalProperties": _VALIDATION_ERROR_DETAIL_REF},
    ],
}

#: The 400 every operation that accepts a request body can return (#3286).
#:
#: Modelled on what the API actually emits rather than on one tidy shape, because
#: ``docs/api/errors.md`` documents two and DRF contributes a third:
#:
#:   ``{"detail": "..."}``                       Shape 1 — a bare refusal
#:   ``{"code": "...", "detail": "..."}``        Shape 2 — ``code`` is the contract
#:   ``{"name": ["This field is required."]}``   DRF's field-keyed serializer errors
#:
#: ``additionalProperties`` carries the third, via the recursive component above so
#: that its nested forms are described too. Declaring only ``detail`` would be the
#: more comfortable lie: a generated client would type the uncommon case and
#: mis-type field validation, which is the majority of real 400s.
#:
#: ``detail`` and ``code`` reference that same component rather than declaring
#: ``string`` (#3347). In JSON Schema ``additionalProperties`` applies only to keys
#: **not** matched by ``properties``, so the widening #3324 made to the field-keyed
#: map never reached the two keys named in the envelope — they stayed pinned to
#: ``string``. That is only sound while each name means one thing, and ``code``
#: means two: the refusal envelope's stable machine code, and the validation errors
#: of the serializer field literally *named* ``code`` — ``Program.code`` and
#: ``Project.code``, reachable on 21 operations. DRF keys the latter by field name
#: and yields a list, so the 2026-09-04 nightly ``api:fuzz`` failed
#: ``POST /programs/`` and ``POST /projects/`` on
#: ``["Ensure this field has no more than 40 characters."] is not of type "string"``.
#: The response was right and the declaration was narrow, exactly as in #3324.
#:
#: ``detail`` is widened with it. No serializer has a writable ``detail`` field
#: today, so that half is latent — but it is the *same* declaration bug, and the
#: one-instance fix is what left this open after #3324.
#:
#: The reference is exact, not merely permissive: ``ValidationErrorDetail``'s first
#: ``oneOf`` branch is ``{"type": "string"}``, so the envelope form still validates
#: against precisely one branch. What a client loses is the guarantee that ``code``
#: is a string — which it never had. It gains the discriminator: a **string**
#: ``code`` is a refusal code from the vocabulary in ``docs/api/errors.md``; a list
#: or object under ``code`` is field validation of the field of that name.
#:
#: ``allOf`` wraps the ``$ref`` because this is OpenAPI 3.0.3, where sibling keys
#: alongside a ``$ref`` are discarded — without it the description and example are
#: silently dropped from the published schema.
_VALIDATION_RESPONSE = {
    "description": (
        "The request was rejected. Either a field failed validation — in which case "
        "the body is keyed by field name with a list of messages — or the request was "
        "refused as a whole, in which case it carries ``detail`` and, when the failure "
        "is one a client is expected to handle rather than merely report, a stable "
        "``code``. Branch on ``code`` **when it is a string**; a list or object under "
        "``code`` or ``detail`` is field validation of the field of that name, not the "
        "envelope. ``detail`` is prose and may be reworded at any time. See the error "
        "reference for the code vocabulary."
    ),
    "content": {
        _JSON_MEDIA_TYPE: {
            "schema": {
                "type": "object",
                "properties": {
                    "detail": {
                        "allOf": [_VALIDATION_ERROR_DETAIL_REF],
                        "description": (
                            "The refusal's human-readable explanation when the request "
                            "was refused as a whole. A list or object here is instead "
                            "the validation errors of a serializer field named "
                            "``detail``."
                        ),
                        "example": "Request body must be a JSON object.",
                    },
                    "code": {
                        "allOf": [_VALIDATION_ERROR_DETAIL_REF],
                        "description": (
                            "The refusal's stable machine code when the request was "
                            "refused as a whole — a string, drawn from the vocabulary "
                            "in the error reference. A list or object here is instead "
                            "the validation errors of the serializer field named "
                            "``code`` (``Program.code``, ``Project.code``)."
                        ),
                        "example": "invalid_body",
                    },
                },
                "additionalProperties": _VALIDATION_ERROR_DETAIL_REF,
            }
        }
    },
}


def validation_envelope_400(
    description: str, *, extra_properties: dict[str, Any] | None = None
) -> Any:
    """Declare a 400 with a site-specific description and the shared error envelope.

    The #3286 injection uses ``setdefault``, so an operation that declares its own 400
    with a description only *replaces* the envelope body rather than refining it,
    silently dropping the ``application/json`` schema every other 400 carries. Use this
    where an endpoint wants its own wording but the standard ``detail``/``code``/
    field-keyed body.

    ``extra_properties`` names further envelope keys a refusal of this endpoint adds
    (e.g. ``blocking_dependencies``, #4830). Without it such a key would fall to
    ``additionalProperties`` and be read as field validation of a field of that name.
    """
    from drf_spectacular.utils import OpenApiResponse

    schema = deepcopy(
        cast("dict[str, Any]", _VALIDATION_RESPONSE["content"])[_JSON_MEDIA_TYPE]["schema"]
    )
    if extra_properties:
        schema["properties"].update(deepcopy(extra_properties))
    return OpenApiResponse(response=schema, description=description)


# ---------------------------------------------------------------------------
# #3319 — the 400 a BODYLESS write returns when it refuses on state
# ---------------------------------------------------------------------------

#: The three wire shapes a bodyless write's refusal actually takes.
#:
#: Which one an endpoint emits is decided by *how* it raises, not by intent, and
#: the three are not interchangeable — a client that types the wrong one mis-reads
#: every refusal that endpoint produces:
#:
#:   ``detail``    ``Response({"detail": ...}, status=400)`` or
#:                 ``ValidationError({"detail": ...})`` — a JSON **object**.
#:   ``messages``  ``ValidationError("a bare string")`` — DRF wraps a string detail
#:                 in a list, so the body is a top-level JSON **array**, not an
#:                 object. Easy to declare wrongly; verified per site.
#:   ``fields``    ``ValidationError({"field": "..."})`` — DRF's field-keyed object,
#:                 described by the recursive ``ValidationErrorDetail`` component.
_STATE_REFUSAL_SHAPES: dict[str, dict[str, Any]] = {
    "detail": {
        "type": "object",
        "properties": {"detail": {"type": "string"}},
    },
    "messages": {"type": "array", "items": {"type": "string"}},
    "fields": {
        "type": "object",
        "additionalProperties": _VALIDATION_ERROR_DETAIL_REF,
    },
}


def state_refusal_400(
    description: str,
    *,
    shape: str = "detail",
    codes: tuple[str, ...] = (),
    extra_properties: dict[str, Any] | None = None,
) -> Any:
    """Declare the 400 a **bodyless** write returns when it refuses on state (#3319).

    #3286 injects a 400 wherever an operation has a ``requestBody``, because
    ``requestBody`` present is precisely the condition under which DRF can raise
    ``ValidationError`` — a real equivalence the generator already computed. A
    write that takes no body has no equivalent signal, and blanket-declaring a 400
    across all of them would advertise a refusal most cannot produce: the same
    defect as omitting one, pointing the other way. So every site opts in by hand,
    having been checked against what the handler actually returns.

    Args:
        description: The state that makes *this* endpoint refuse. Site-specific by
            design — a generic string would make the declaration decoration rather
            than contract, which is the thing this issue exists to avoid.
        shape: Which of :data:`_STATE_REFUSAL_SHAPES` reaches the wire. Read it off
            the ``raise``/``Response`` in the handler, not off the neighbours.
        codes: Stable ``code`` values the refusal really puts in the response
            **body**. Pass one only where the handler writes it into a literal
            response dict, or lists it in ``WIRE_REFUSAL_CODES`` — any other
            ``ValidationError(..., code=...)`` keyword never reaches the client
            (#2550), so declaring that would invert this fix.
        extra_properties: Further keys some refusal of this endpoint adds to the
            object body (e.g. ``blocking_dependencies`` on the ADR-0370 summary
            refusal, #4830). Optional keys — declared so a client can read them, not
            required, because the endpoint's other refusals omit them.

    Returns:
        The ``OpenApiResponse`` to hang off ``responses={400: ...}``.
    """
    from drf_spectacular.utils import OpenApiResponse

    schema = deepcopy(_STATE_REFUSAL_SHAPES[shape])
    if codes:
        # Only reachable on the object shapes; a list body has nowhere to carry it.
        schema.setdefault("properties", {})["code"] = {
            "type": "string",
            "enum": list(codes),
            "description": "Stable refusal code — branch on this, not on ``detail``.",
        }
    if extra_properties:
        schema.setdefault("properties", {}).update(deepcopy(extra_properties))
    return OpenApiResponse(response=schema, description=description)


def ownership_refusal_403(description: str, *, codes: tuple[str, ...] = ()) -> Any:
    """Declare the 403 an object-ownership guard returns (#3365).

    Six guards used to refuse with ``ValidationError`` and so answered ``400`` for
    what is an authorization decision — "you are not the author / uploader / a
    role above the target", not "the thing you sent is malformed". A client
    branching on status could not tell the two apart, and retrying with a
    corrected body could never succeed because the body was never the problem.
    They now raise ``PermissionDenied``, and this declares what reaches the wire
    so a generated client has a typed branch for it.

    Args:
        description: Who is refused and why, for *this* endpoint. Site-specific
            for the same reason :func:`state_refusal_400` insists on it — a
            generic string is decoration, not contract.
        codes: Stable ``code`` values the refusal really puts in the response
            body. A guard emits one only by raising ``PermissionDenied`` with a
            **dict** detail (``{"detail": ..., "code": ...}``) — DRF serializes a
            dict detail key-for-key, whereas a ``code=`` keyword outside
            ``WIRE_REFUSAL_CODES`` never leaves the ``ErrorDetail`` object (#2550).

    Returns:
        The ``OpenApiResponse`` to hang off ``responses={403: ...}``.
    """
    from drf_spectacular.utils import OpenApiResponse

    schema: dict[str, Any] = {
        "type": "object",
        "properties": {"detail": {"type": "string"}},
        "required": ["detail"],
    }
    if codes:
        # Not ``required``: the same 403 status is also answered by the role and
        # membership permission classes, which run before the ownership guard and
        # write a bare ``{"detail"}`` (the 2026-11-27 nightly ``api:fuzz`` failed six
        # comment/note/attachment/reaction operations on exactly that, #5093). A
        # present ``code`` means the ownership guard refused; an absent one means the
        # caller's role did.
        schema["properties"]["code"] = {
            "type": "string",
            "enum": list(codes),
            "description": (
                "Stable refusal code — branch on this, not on ``detail``. Present when "
                "the ownership guard refused; absent when the caller's project role "
                "refused first."
            ),
        }
    return OpenApiResponse(response=schema, description=description)


AUTH_REQUIRED_ERROR = "AuthRequiredError"
PERMISSION_DENIED_ERROR = "PermissionDeniedError"
_UNAUTHENTICATED_TEXT = (
    "No credential, or an invalid, expired or revoked one. Sign in again or send a "
    "valid token. The body is DRF's ``detail`` envelope."
)
_FORBIDDEN_TEXT = (
    "Authenticated, but refused: the caller's role or a permission class does not allow "
    "this action, or a cookie-authenticated write failed its CSRF check. The body is "
    "DRF's ``detail`` envelope; a refusal may add a stable ``code``."
)


def _auth_response(component: str, description: str) -> dict[str, Any]:
    """A ``401``/``403`` response pointing at a shared error component (#4616)."""
    return {
        "description": description,
        "content": {_JSON_MEDIA_TYPE: {"schema": {"$ref": f"#/components/schemas/{component}"}}},
    }


def _register_auth_errors(result: dict[str, Any]) -> None:
    """Register the ``401``/``403`` body components every authenticated op references.

    Both are DRF's stock ``{"detail": ...}`` envelope; ``code`` is optional because only
    some refusals add it. Neither is ``required``-strict about extra keys, so a refusal
    that carries a ``refusal`` envelope or ``reason`` (token refusals) still validates.
    """
    schemas = result.setdefault("components", {}).setdefault("schemas", {})
    detail = {"type": "string", "description": "Human-readable explanation; do not match on it."}
    for name, text in (
        (AUTH_REQUIRED_ERROR, _UNAUTHENTICATED_TEXT),
        (PERMISSION_DENIED_ERROR, _FORBIDDEN_TEXT),
    ):
        schemas[name] = {
            "type": "object",
            "description": text,
            "properties": {
                "detail": detail,
                "code": {"type": "string", "description": "Stable refusal code, when present."},
                "reason": {"type": "string", "description": "Refusal reason, when present."},
                "refusal": {
                    "type": "object",
                    "description": "Structured refusal envelope, when present.",
                    "additionalProperties": True,
                },
            },
        }
    result["components"]["schemas"] = dict(sorted(schemas.items()))


_THROTTLE_RESPONSE = {
    "description": (
        "Rate limit exceeded. The client is issuing requests faster than the "
        "endpoint's throttle allows; retry after the interval in the "
        "``Retry-After`` response header."
    ),
    "content": {
        _JSON_MEDIA_TYPE: {
            "schema": {
                "type": "object",
                "properties": {
                    "detail": {
                        "type": "string",
                        "example": "Request was throttled. Expected available in 42 seconds.",
                    }
                },
            }
        }
    },
}


#: Methods ``IdempotencyMixin`` acts on (mirrors ``idempotency.mixins.UNSAFE_METHODS``).
_IDEMPOTENT_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

#: Component name for the key-reuse conflict response (#4665).
IDEMPOTENCY_CONFLICT = "IdempotencyKeyConflict"

#: Component names for the oversized-key 400 response and the body both refusals share.
IDEMPOTENCY_KEY_TOO_LONG = "IdempotencyKeyTooLong"
IDEMPOTENCY_KEY_ERROR = "IdempotencyKeyError"

#: The body ``IdempotencyMixin`` writes for both of its own refusals.
#:
#: The mixin runs in ``initial()``, before the view, so its refusal reaches the wire on
#: an operation whose declared ``400`` / ``422`` describes only what the *view* refuses
#: (a ``{"detail", "code"}`` envelope with a closed code, a bare array, a field map).
#: The 2026-11-27 nightly ``api:fuzz`` failed ten operations on exactly that: a
#: 256-character key answered ``{"Idempotency-Key": "..."}`` against a schema with no
#: such key, and a reused key answered a codeless ``{"detail"}`` against a 422 that
#: requires ``code`` (#5093). ``_declare_idempotency`` therefore adds this body as an
#: ``anyOf`` branch to whatever the view already declares, rather than ``setdefault``,
#: which kept the view's declaration and silently dropped the mixin's.
_IDEMPOTENCY_KEY_ERROR_SCHEMA: dict[str, Any] = {
    "type": "object",
    "description": (
        "A refusal from the ``Idempotency-Key`` layer, which runs before the endpoint "
        "itself: the key is longer than 255 characters (``400``), or it was already "
        "used for a different request (``422``)."
    ),
    "properties": {
        "detail": {"type": "string"},
        "code": {
            "type": "string",
            "enum": ["idempotency_key_too_long", "idempotency_key_conflict"],
            "description": "Stable refusal code — branch on this, not on ``detail``.",
        },
    },
    "required": ["detail", "code"],
}
_IDEMPOTENCY_KEY_ERROR_REF: dict[str, Any] = {
    "$ref": f"#/components/schemas/{IDEMPOTENCY_KEY_ERROR}"
}

_IDEMPOTENCY_KEY_PARAMETER: dict[str, Any] = {
    "in": "header",
    "name": "Idempotency-Key",
    "required": False,
    "schema": {"type": "string", "maxLength": 255},
    "description": (
        "Optional client-generated key (a UUIDv4 is recommended) that makes a retry of "
        "this request safe: a retry with the same key and a byte-identical request "
        "replays the stored response instead of repeating the write. Scoped per "
        "authenticated user. Reusing a key for a different request is refused with "
        "``422``. See the Idempotency guide."
    ),
}

_IDEMPOTENT_REPLAY_HEADER: dict[str, Any] = {
    "description": (
        "``true`` when this response is a replay of the stored response for the "
        "request's ``Idempotency-Key``; absent on a first execution."
    ),
    "schema": {"type": "string", "example": "true"},
}

_IDEMPOTENCY_CONFLICT_RESPONSE: dict[str, Any] = {
    "description": (
        "The ``Idempotency-Key`` was already used for a different request (method, "
        "path, query string or body differ). Send a new key for a new operation."
    ),
    "content": {_JSON_MEDIA_TYPE: {"schema": _IDEMPOTENCY_KEY_ERROR_REF}},
}

_IDEMPOTENCY_KEY_TOO_LONG_RESPONSE: dict[str, Any] = {
    "description": (
        "The ``Idempotency-Key`` header is longer than 255 characters. Send a shorter "
        "key (a UUIDv4 is recommended)."
    ),
    "content": {_JSON_MEDIA_TYPE: {"schema": _IDEMPOTENCY_KEY_ERROR_REF}},
}


def _also_accept_idempotency_error(responses: dict[str, Any], status: str, component: str) -> None:
    """Make ``responses[status]`` admit the idempotency layer's refusal body.

    With no declaration for ``status`` the shared component response is referenced.
    With one, its JSON schema becomes ``anyOf: [declared, IdempotencyKeyError]`` —
    the view's own refusals keep their exact shape and the mixin's is admitted beside
    them. ``anyOf`` rather than ``oneOf``: a permissive declared schema (the generic
    validation envelope) can match the mixin's body too, and ``oneOf`` would then
    reject it for matching twice.
    """
    existing = responses.get(status)
    if existing is None:
        responses[status] = {"$ref": f"#/components/responses/{component}"}
        return
    if not isinstance(existing, dict) or "$ref" in existing:
        return
    media = existing.get("content", {}).get(_JSON_MEDIA_TYPE)
    if not isinstance(media, dict) or "schema" not in media:
        return
    if existing.get("content") is _VALIDATION_RESPONSE["content"]:
        # The generic envelope already admits a string ``detail`` and ``code``.
        return
    declared = media["schema"]
    if isinstance(declared, dict) and _IDEMPOTENCY_KEY_ERROR_REF in declared.get("anyOf", []):
        return
    existing["content"] = {
        **existing["content"],
        _JSON_MEDIA_TYPE: {**media, "schema": {"anyOf": [declared, _IDEMPOTENCY_KEY_ERROR_REF]}},
    }


def _is_pk_param_name(name: str) -> bool:
    return name == "id" or name.endswith("_pk")


def _type_uuid_path_params(result: dict[str, Any]) -> None:
    """Declare ``format: uuid`` on path parameters drf-spectacular left as bare strings (#4093).

    Every model PK is a UUID, but spectacular only learns that from a model field or a
    ``<uuid:...>`` converter. Nested-router kwargs (``project_pk``) and ``APIView``
    routes carry neither, so ~130 parameters published as free-form strings, which a
    generated client types as ``string`` and a fuzzer feeds arbitrary text. A parameter
    that is a bare string and named ``id``/``*_pk`` is, by the all-UUID-PK convention,
    a UUID; integer-keyed routes already publish ``type: integer`` and are untouched,
    and any string param that declares its own format, pattern or enum is left alone.
    ``tests/test_openapi_contract_hygiene.py`` fails if a new bare one appears.
    """
    for path_item in result.get("paths", {}).values():
        groups = [path_item.get("parameters", [])]
        groups.extend(
            op.get("parameters", [])
            for method, op in path_item.items()
            if method in _HTTP_METHODS and isinstance(op, dict)
        )
        for params in groups:
            for param in params:
                if param.get("in") != "path" or not _is_pk_param_name(param.get("name", "")):
                    continue
                schema = param.get("schema")
                if (
                    isinstance(schema, dict)
                    and schema.get("type") == "string"
                    and not ({"format", "pattern", "enum"} & schema.keys())
                ):
                    schema["format"] = "uuid"


def _path_param_description(name: str, path: str) -> str | None:
    """A sentence for a path parameter, from its name and the path segment before it.

    ``{project_pk}`` -> the project; ``{id}`` -> the resource named by the literal
    segment it follows (``/sprints/{id}/`` -> "sprint"). Returns ``None`` when the
    noun cannot be derived, so a parameter is left undescribed rather than mis-described.
    """
    noun: str | None = None
    if name.endswith("_pk") and name != "pk":
        noun = _humanize(name[: -len("_pk")])
    elif name.endswith("_id") and name != "id":
        noun = _humanize(name[: -len("_id")])
    elif name in ("id", "pk"):
        parts = path.split("{" + name + "}")[0].split("/")
        literal = [p for p in parts if p and not p.startswith("{") and p not in ("api", "v1")]
        noun = _singularize(_humanize(literal[-1])) if literal else None
    if not noun:
        return None
    return f"Unique identifier of the {noun}."


def _describe_path_params(result: dict[str, Any]) -> None:
    """Give identifier path parameters a description (#4616).

    drf-spectacular emits ``{project_pk}`` and ``{id}`` with no text, which is roughly
    700 of the parameters a generated client documents as blank. The noun is derived
    from the parameter name or the path segment it follows; an explicit description is
    never overwritten. ``tests/test_openapi_response_declarations.py`` ratchets what is
    still undescribed.
    """
    for path, path_item in result.get("paths", {}).items():
        groups = [path_item.get("parameters", [])]
        groups.extend(
            op.get("parameters", [])
            for method, op in path_item.items()
            if method in _HTTP_METHODS and isinstance(op, dict)
        )
        for params in groups:
            for param in params:
                if param.get("in") != "path" or param.get("description"):
                    continue
                text = _path_param_description(param.get("name", ""), path)
                if text:
                    param["description"] = text


def _register_idempotency_conflict(result: dict[str, Any]) -> None:
    """Register the shared 400/422 responses once instead of inlining them ~340 times."""
    components = result.setdefault("components", {})
    responses = components.setdefault("responses", {})
    responses[IDEMPOTENCY_CONFLICT] = dict(_IDEMPOTENCY_CONFLICT_RESPONSE)
    responses[IDEMPOTENCY_KEY_TOO_LONG] = dict(_IDEMPOTENCY_KEY_TOO_LONG_RESPONSE)
    components.setdefault("schemas", {})[IDEMPOTENCY_KEY_ERROR] = dict(
        _IDEMPOTENCY_KEY_ERROR_SCHEMA
    )


#: Component name for the body both NUL-byte refusals write (#5294).
NUL_BYTE_ERROR = "NulByteError"
_NUL_BYTE_ERROR_REF: dict[str, Any] = {"$ref": f"#/components/schemas/{NUL_BYTE_ERROR}"}

_NUL_BYTE_ERROR_SCHEMA: dict[str, Any] = {
    "type": "object",
    "description": (
        "A refusal of a NUL (0x00) byte, which the database cannot store or compare: "
        "in the query string (refused before the endpoint runs) or in a text value "
        "the request carried."
    ),
    "properties": {
        "detail": {"type": "string"},
        "code": {
            "type": "string",
            "enum": [NUL_BYTE_CODE],
            "description": "Stable refusal code — branch on this, not on ``detail``.",
        },
    },
    "required": ["detail", "code"],
}


#: Component name for the 400s the exception handler writes for input no view refused (#5299).
INPUT_REFUSAL_ERROR = "InputRefusalError"
_INPUT_REFUSAL_ERROR_REF: dict[str, Any] = {"$ref": f"#/components/schemas/{INPUT_REFUSAL_ERROR}"}

_INPUT_REFUSAL_ERROR_SCHEMA: dict[str, Any] = {
    "type": "object",
    "description": (
        "A refusal of input no endpoint validated itself: a malformed UUID in a query "
        "filter, a lone surrogate in a text value, or a request body that is not "
        "parseable JSON."
    ),
    "properties": {
        "detail": {"type": "string"},
        "code": {
            "type": "string",
            "enum": [INVALID_UUID_CODE, UNPAIRED_SURROGATE_CODE, PARSE_ERROR_CODE],
            "description": "Stable refusal code — branch on this, not on ``detail``.",
        },
    },
    "required": ["detail", "code"],
}


def _admits_nul_byte_error(schema: dict[str, Any]) -> bool:
    """Whether a declared 400 schema already accepts ``{"detail", "code": "nul_byte"}``.

    Deliberately conservative: an open object that requires nothing and leaves ``code``
    free. Anything it does not recognize (a ``$ref``, an array, a closed ``code``)
    gets the explicit branch, which is redundant at worst and never wrong.
    """
    if "anyOf" in schema:
        return any(_admits_nul_byte_error(branch) for branch in schema["anyOf"])
    if schema.get("type") != "object" or "required" in schema:
        return False
    if schema.get("additionalProperties", {}) not in ({}, _VALIDATION_ERROR_DETAIL_REF):
        return False
    code = schema.get("properties", {}).get("code")
    return code is None or code.get("allOf") == [_VALIDATION_ERROR_DETAIL_REF]


def _admit_nul_byte_error(
    response: dict[str, Any], ref: dict[str, Any] = _NUL_BYTE_ERROR_REF
) -> None:
    """Make one 400 response also admit the error component *ref* points at.

    ``content`` and the media dict are rebuilt rather than mutated: several operations
    share the module-level response constants by reference.
    """
    media = response.get("content", {}).get(_JSON_MEDIA_TYPE)
    if not isinstance(media, dict) or "schema" not in media:
        return
    declared = media["schema"]
    branches = declared.get("anyOf", [declared])
    if _admits_nul_byte_error(declared) or ref in branches:
        return
    response["content"] = {
        **response["content"],
        _JSON_MEDIA_TYPE: {**media, "schema": {"anyOf": [*branches, ref]}},
    }


def _declare_nul_byte_refusal(result: dict[str, Any]) -> None:
    """Make every declared 400 admit the NUL-byte refusal (#5294).

    The refusal is written by middleware and the exception handler, not by any view, so
    it reaches the wire on operations whose 400 describes only the view's own refusals
    (a required closed ``code``, a bare array). The nightly ``api:fuzz`` failed on
    exactly that. Done here, over the finished document, so no operation can be missed
    and the shared ``$ref`` responses are covered too. Operations that declare no 400
    gain none.
    """
    components = result.setdefault("components", {})
    components.setdefault("schemas", {})[NUL_BYTE_ERROR] = deepcopy(_NUL_BYTE_ERROR_SCHEMA)
    # Of the shared component responses, only this one is referenced as a 400. Select
    # it by name: the 422 conflict response has identical content.
    too_long = components.get("responses", {}).get(IDEMPOTENCY_KEY_TOO_LONG)
    if too_long is not None:
        _admit_nul_byte_error(too_long)
    for path_item in result.get("paths", {}).values():
        for method, operation in path_item.items():
            if method not in _HTTP_METHODS or not isinstance(operation, dict):
                continue
            response = operation.get("responses", {}).get("400")
            if isinstance(response, dict):
                _admit_nul_byte_error(response)


def _declare_input_refusals(result: dict[str, Any]) -> None:
    """Make every declared 400 admit the handler's input refusals (#5299).

    Same reasoning as :func:`_declare_nul_byte_refusal`: the malformed-UUID filter,
    lone-surrogate and unparseable-body refusals are written by the exception handler,
    not by any view, and the first used to render a bare array no declared object 400
    accepts.
    """
    components = result.setdefault("components", {})
    components.setdefault("schemas", {})[INPUT_REFUSAL_ERROR] = deepcopy(
        _INPUT_REFUSAL_ERROR_SCHEMA
    )
    too_long = components.get("responses", {}).get(IDEMPOTENCY_KEY_TOO_LONG)
    if too_long is not None:
        _admit_nul_byte_error(too_long, _INPUT_REFUSAL_ERROR_REF)
    for path_item in result.get("paths", {}).values():
        for method, operation in path_item.items():
            if method not in _HTTP_METHODS or not isinstance(operation, dict):
                continue
            response = operation.get("responses", {}).get("400")
            if isinstance(response, dict):
                _admit_nul_byte_error(response, _INPUT_REFUSAL_ERROR_REF)


class TruePPMAutoSchema(AutoSchema):
    """AutoSchema that documents a ``429`` response on rate-limited operations, and
    keeps the ``projectApiTokenAuth`` security scheme honest on MCP-readable views.

    Throttling is a view attribute (``throttle_classes``) invisible to the final
    schema dict, so 429 documentation has to happen here — where the generated
    operation and its view are both in hand — rather than in a post-processing hook.
    Only statically-declared ``throttle_classes`` are considered; that covers every
    scoped/dedicated throttle in the codebase (login, refresh, ws-ticket,
    user-search, credential rotation, Monte Carlo what-if, invite accept/resend,
    resource catalog, Git webhook, inbound task-sync and acceptance-result reporting).
    """

    def _get_filter_parameters(self) -> list[dict[str, Any]]:
        """Do not publish ``search`` on a view that declares no ``search_fields`` (#3452).

        ``SearchFilter`` is a default backend, so drf-spectacular emits ``search`` on
        every list-shaped operation; but with no ``search_fields`` the backend returns
        the queryset untouched, so the parameter is accepted, documented and ignored.
        That is a fact about the view's attributes, so it is derived here once rather
        than excluded by hand on ~30 viewsets that would each have to remember it.
        Operations whose handler never calls ``filter_queryset()`` are a different
        failure and undeclare explicitly (``UNDECLARE_FILTER_PARAMS``).
        """
        # drf-spectacular ships this method untyped.
        params: list[dict[str, Any]] = super()._get_filter_parameters()  # type: ignore[no-untyped-call]
        if getattr(self.view, "search_fields", None):
            return params
        return [
            p
            for p in params
            if not (p.get("in") == "query" and p.get("name") == api_settings.SEARCH_PARAM)
        ]

    def get_auth(self) -> list[dict[str, Any]]:
        """Drop ``projectApiTokenAuth`` from unsafe operations on MCP-readable views (#2659).

        ``McpReadableViewMixin.get_authenticators`` prepends
        ``ProjectApiTokenAuthentication`` at the *view* level (so a token is
        recognized on every action), but drf-spectacular's default ``get_auth()``
        reads ``view.get_authenticators()`` with no awareness of *which* method is
        being documented — so it attached ``projectApiTokenAuth`` to every method on
        the view, including the unsafe ones no credential unique to that scheme can
        reach. That made the schema advertise 82 write operations
        (POST/PUT/PATCH/DELETE) as project/program-token-writable when they are not.

        The rule the filter describes changed shape in #2877 but not in outcome.
        Before: ``TokenReadOnlyMethods`` refused *every* token an unsafe method on
        these views. Now a ``legacy:full`` personal access token may write here — but
        that credential is described by the **``personalApiTokenAuth``** scheme,
        which these operations already advertise through the default authentication
        stack. The credentials unique to ``projectApiTokenAuth`` are the project- and
        program-scoped tokens, and those are still refused on this whole surface by
        ``TokenIsOwnerScoped`` (401), so the scheme remains unreachable for an unsafe
        method and must not be advertised. Both schemes are ``http bearer`` with the
        same ``tppm_<64-hex>`` format, so a client reading the schema is told exactly
        the header it needs.

        This method and its view are the one place drf-spectacular hands both to the
        same call, so the filter belongs here rather than in the mixin (which has no
        reason to know about schema generation) or in a blanket post-processing hook
        (which would also strip the scheme from ``TaskSyncView`` /
        ``AcceptanceResultIngestView`` — two views that reference
        ``ProjectApiTokenAuthentication`` directly to *accept* a token write, and
        must keep advertising it).
        """
        auth = super().get_auth()
        if self._mcp_scoped_token_write_unreachable():
            auth = [entry for entry in auth if "projectApiTokenAuth" not in entry]
        if self._token_callers_refused():
            auth = [
                entry
                for entry in auth
                if "projectApiTokenAuth" not in entry and "personalApiTokenAuth" not in entry
            ]
        # The webhook viewsets (#2414) admit one extra scheme, `webhooksManageTokenAuth`,
        # and read two declarations to place it per operation: a full-access token is
        # refused on `full_token_refused_actions` (a webhook's signing secret outlives
        # the token that set it, #4461), and a narrow token is refused on
        # `narrow_token_refused_actions` (the delivery log). Neither is visible to
        # schema generation through `get_permissions()`.
        action = getattr(self.view, "action", None)
        if self._full_token_refused():
            auth = [
                entry
                for entry in auth
                if "projectApiTokenAuth" not in entry and "personalApiTokenAuth" not in entry
            ]
        if action is not None and action in getattr(self.view, "narrow_token_refused_actions", ()):
            auth = [entry for entry in auth if "webhooksManageTokenAuth" not in entry]
        return auth

    def _full_token_refused(self) -> bool:
        """Whether this operation refuses a full-access API token (#4461, #2414).

        Read from a viewset's ``full_token_refused_actions``, the set its
        ``get_permissions`` consults for the same ``action``. Distinct from
        :meth:`_token_callers_refused` because a narrow ``webhooks:manage`` token is
        still admitted on these operations, so only the full-access schemes are
        stripped — but the 403 a full-access caller receives is declared all the same.
        """
        action = getattr(self.view, "action", None)
        return action is not None and action in getattr(self.view, "full_token_refused_actions", ())

    def _token_refused_response(self) -> dict[str, Any]:
        """The token refusal this operation documents: its human-only guard's, if it has one.

        A view that adds the guard in ``get_permissions()`` names it in
        ``token_refusal_guard``, for the reason :meth:`_token_callers_refused` gives.
        Recognized by the guard's ``refuses_as_identity`` mark, so this module does not
        import the class.
        """
        for cls in [
            getattr(self.view, "token_refusal_guard", None),
            *(getattr(self.view, "permission_classes", None) or []),
        ]:
            if getattr(cls, "refuses_as_identity", False):
                return _human_only_refused_response(str(getattr(cls, "message", "")))
        return dict(_TOKEN_REFUSED_RESPONSE)

    def _token_callers_refused(self) -> bool:
        """Whether this view refuses every API token outright (``IsNotTokenAuthenticated``).

        The credential-management surface is session/JWT only since #2878, and SSO
        provider configuration since #3551, so neither token scheme is reachable on any
        of their operations and the schema must not advertise them — an integrator
        reading it would otherwise write a script that cannot possibly work, against the
        surfaces where the failure looks like a permissions bug rather than a deliberate
        refusal.

        Schema generation has no request to resolve ``get_permissions()`` against, so
        the refusal is read from four declarations instead, each the single source the
        runtime guard also reads: a static ``permission_classes`` entry; the
        ``SessionOnlyWritesMixin`` (refuses every unsafe method, so this operation's
        method decides); a viewset's ``token_refused_actions`` set, which its
        ``get_permissions`` consults for the same ``action`` (#3847); and an
        ``APIView``'s ``token_refused_methods`` set. The webhook viewsets' narrower
        ``full_token_refused_actions`` is read by :meth:`_full_token_refused` instead,
        since a ``webhooks:manage`` token stays admitted there (#2414). A guard added in
        ``get_permissions()`` WITHOUT one of these is invisible here (the original
        "every view declares it statically" premise was false for the webhook and
        share-link writes, #4665) and can drift from the schema; the route-table
        tripwire in ``tests/apps/access/test_route_table_invariants.py`` joins runtime
        reachability to the schema for unsafe writes (``test_every_token_refusing_write_is_
        withheld_from_the_schema_security``); a structural check covering the remaining
        operations is tracked in #4929.
        """
        from trueppm_api.apps.access.permissions import (
            IsNotTokenAuthenticated,
            IsNotTokenForScopeDecision,
            SessionOnlyWritesMixin,
        )

        classes = getattr(self.view, "permission_classes", []) or []
        # Exact classes, not subclasses: IsNotFullTokenAuthenticated admits a
        # webhooks:manage token. IsNotTokenForScopeDecision refuses every token.
        refusing = (IsNotTokenAuthenticated, IsNotTokenForScopeDecision)
        # issubclass, so IsNotTokenForTimesheetReview (a scope-decision subclass) counts.
        if any(isinstance(cls, type) and issubclass(cls, refusing) for cls in classes):
            return True
        if isinstance(self.view, SessionOnlyWritesMixin) and self.method not in SAFE_METHODS:
            return True
        if self.method in getattr(self.view, "token_refused_methods", ()):
            return True
        action = getattr(self.view, "action", None)
        return action is not None and action in getattr(self.view, "token_refused_actions", ())

    def _mcp_scoped_token_write_unreachable(self) -> bool:
        """Whether this operation is an unsafe method on an ``McpReadableViewMixin`` view.

        On such an operation the project/program-scoped credentials that
        ``projectApiTokenAuth`` uniquely describes are refused by
        ``TokenIsOwnerScoped``, which applies to every ``ApiToken`` on the MCP
        surface regardless of scope and regardless of method — so the predicate
        stays a plain "unsafe method on the mixin" and does not need to restate the
        scope logic (#2877).
        """
        from trueppm_api.apps.access.permissions import McpReadableViewMixin

        return isinstance(self.view, McpReadableViewMixin) and self.method not in SAFE_METHODS

    def get_operation(
        self,
        path: str,
        path_regex: str,
        path_prefix: str,
        method: str,
        registry: Any,
    ) -> dict[str, Any] | None:
        operation = super().get_operation(path, path_regex, path_prefix, method, registry)
        if operation is None:
            return operation

        throttle_classes = getattr(self.view, "throttle_classes", None)
        if throttle_classes:
            responses = operation.setdefault("responses", {})
            responses.setdefault("429", dict(_THROTTLE_RESPONSE))
        # A 400 is declarable exactly where there is a body to reject (#3286). The
        # predicate is READ OFF the operation drf-spectacular just built rather than
        # guessed from the view: `requestBody` is present precisely when the
        # generator resolved a serializer or a raw-body declaration for this method,
        # which is the same condition under which DRF can raise ValidationError. An
        # unsafe method with no body — a POST action that works from the URL alone —
        # gets nothing, because advertising a refusal an endpoint cannot produce is
        # the same defect as omitting one it can, pointing the other way.
        #
        # `setdefault`, so an operation declaring its own richer 400 (the
        # refusal-code enums in `refusal_codes.py`, say) keeps it.
        if method not in SAFE_METHODS and "requestBody" in operation:
            responses = operation.setdefault("responses", {})
            responses.setdefault("400", dict(_VALIDATION_RESPONSE))
        self._declare_idempotency(operation, method)
        if self._token_callers_refused() or self._full_token_refused():
            # Declared here rather than by decorating each view for the same reason as
            # the 429 above: the fact lives in a view attribute the schema dict cannot
            # see, and one injection point cannot drift from the permission class the
            # way fifteen hand-written `@extend_schema` blocks would (#2878).
            responses = operation.setdefault("responses", {})
            responses.setdefault("403", self._token_refused_response())
        self._declare_auth_outcomes(operation, method)
        return operation

    def _is_anonymous(self) -> bool:
        """Whether every permission class on this operation is ``AllowAny``.

        Read from ``get_permissions()`` (spectacular points the view at this
        operation's method/action first) so a view that is anonymous on one method and
        authenticated on another, like the workspace logo, is classified per operation.
        A view whose ``get_permissions`` cannot run without a real request is treated as
        authenticated: the safe error is a missing ``security: []``, never a missing 401.
        """
        from rest_framework.permissions import AllowAny

        try:
            perms = self.view.get_permissions()
        except Exception:
            return False
        return bool(perms) and all(isinstance(p, AllowAny) for p in perms)

    def _declare_auth_outcomes(self, operation: dict[str, Any], method: str) -> None:
        """Declare ``security: []`` on anonymous ops, ``401``/``403`` on authenticated ones (#4616).

        The global security requirement is the default, so an anonymous view that no
        one remembered to list in ``PUBLIC_PATHS`` told generated clients to attach a
        credential to a call that has none (password reset, #4616). Reading the
        permission classes closes that class instead of listing it.

        An authenticated operation can always answer ``401`` (no or invalid
        credential). It can answer ``403`` on any unsafe method — cookie auth enforces
        CSRF, and every unsafe route checks a role — and on a safe method when a
        permission class beyond ``IsAuthenticated`` can refuse. ``setdefault`` keeps an
        operation's own richer ``401``/``403`` (the refusal-code enums, the token-refusal
        body, the login envelope).
        """
        security = operation.get("security")
        if self._is_anonymous():
            if security is None or security == [] or {} not in security:
                operation["security"] = []
            return
        if security == [] or (security and {} in security):
            return  # explicitly public or optional-auth: no credential to be refused
        responses = operation.setdefault("responses", {})
        responses.setdefault("401", _auth_response(AUTH_REQUIRED_ERROR, _UNAUTHENTICATED_TEXT))
        if method not in SAFE_METHODS or self._role_gated():
            responses.setdefault("403", _auth_response(PERMISSION_DENIED_ERROR, _FORBIDDEN_TEXT))

    def _role_gated(self) -> bool:
        """Whether a permission class beyond bare ``IsAuthenticated`` can refuse a read."""
        from rest_framework.permissions import AllowAny, IsAuthenticated

        try:
            perms = self.view.get_permissions()
        except Exception:
            perms = [cls() for cls in getattr(self.view, "permission_classes", [])]
        return any(not isinstance(p, (AllowAny, IsAuthenticated)) for p in perms)

    def _map_basic_serializer(self, serializer: Any, direction: Any) -> dict[str, Any]:
        """Honor an explicit ``required=False`` on a read-only response field.

        drf-spectacular marks every ``readOnly`` field ``required``, and DRF gives
        every read-only field ``required=False`` by default, so the two cannot be told
        apart on ``field.required``. A serializer that *says* ``required=False`` on a
        read-only field is declaring a key the response can omit (a gated
        ``pulse-trend`` body, the accept/reject halves of the bulk scope-change
        result); publishing it as required made the nightly ``api:fuzz`` fail the
        responses those serializers describe (#5093). The init kwargs are the only
        place the explicit choice survives.
        """
        result: dict[str, Any] = super()._map_basic_serializer(serializer, direction)  # type: ignore[no-untyped-call]
        required = result.get("required")
        if not required:
            return result
        from drf_spectacular.plumbing import force_instance

        fields = getattr(force_instance(serializer), "fields", None)  # type: ignore[no-untyped-call]
        if fields is None:
            return result
        optional = {
            name
            for name, field in fields.items()
            if field.read_only and getattr(field, "_kwargs", {}).get("required") is False
        }
        kept = [name for name in required if name not in optional]
        if kept:
            result["required"] = kept
        else:
            result.pop("required")
        return result

    def _declare_idempotency(self, operation: dict[str, Any], method: str) -> None:
        """Publish the ``Idempotency-Key`` contract on idempotent mutating operations (#4665).

        The behavior lives in ``IdempotencyMixin`` (a dispatch-layer hook), so the
        schema learns of it the same way it learns of throttles: from the view in hand.
        Declared only where the mixin is present, not opted out via
        ``idempotency_exempt`` (one-time-secret mints, own-dedupe uploads), and the
        method is one the mixin acts on — advertising the header on an exempt view
        would promise retry safety the server does not give.
        """
        # Duck-typed on the mixin's ``idempotency_exempt`` flag (False on an opted-in view,
        # True on an exempt one, absent elsewhere): ``platform`` may not import the
        # ``idempotency`` app, and the flag is exactly what the mixin itself branches on.
        if (
            getattr(self.view, "idempotency_exempt", True) is not False
            or method.upper() not in _IDEMPOTENT_METHODS
        ):
            return
        params = operation.setdefault("parameters", [])
        if not any(p.get("name") == "Idempotency-Key" and p.get("in") == "header" for p in params):
            params.append(dict(_IDEMPOTENCY_KEY_PARAMETER))
        responses = operation.setdefault("responses", {})
        for status, response in responses.items():
            if str(status).startswith("2") and isinstance(response, dict):
                response.setdefault("headers", {})["Idempotent-Replay"] = dict(
                    _IDEMPOTENT_REPLAY_HEADER
                )
        _also_accept_idempotency_error(responses, "422", IDEMPOTENCY_CONFLICT)
        _also_accept_idempotency_error(responses, "400", IDEMPOTENCY_KEY_TOO_LONG)

    def _get_paginator(self) -> Any:
        """Return ``None`` for actions marked with :func:`suppress_list_pagination`.

        drf-spectacular paginates a ``many=True`` response whenever the view has a
        ``pagination_class``. An ``@action`` that returns a bare array opts out via
        the marker so its schema is a plain array, not a pagination envelope
        (#2127). Every other action falls through to the default behaviour.
        """
        action = getattr(self.view, "action", None)
        if action:
            handler = getattr(self.view, action, None)
            if handler is not None and getattr(handler, _SUPPRESS_PAGINATION_ATTR, False):
                return None
        # drf-spectacular's AutoSchema is untyped; the base return is a paginator or None.
        return super()._get_paginator()  # type: ignore[no-untyped-call]


def undo_summary_schema(description: str, **counts: str) -> dict[str, Any]:
    """Raw OpenAPI schema for the ``undo`` key a batch-undo action adds to its 200 (#3416).

    All four undo actions build their body as ``data = serializer.data`` followed by
    ``data["undo"] = summary``. Declaring the bare serializer as the ``200`` therefore
    publishes a document missing the one value the endpoint exists to report — a
    generated SDK has no ``undo`` field at all, so a typed client cannot read the
    outcome of the call it just made. That is the #3399 trap pointed at a different
    surface: the declaration is self-consistent, ``api:schema-drift`` passes on it,
    and it is still false.

    The counts differ per action (``deleted``/``kept`` for the two that remove rows,
    ``reverted``/``kept`` for the cascade, five keys for the structural undo), so each
    site passes its own. They are spelled out rather than left as an open
    ``additionalProperties: {type: integer}`` map because the key set is closed and a
    client branches on the individual names.

    Args:
        description: What this action's summary counts, in its own vocabulary.
        **counts: ``field_name="what it counts"`` for every key the summary carries.

    Returns:
        A schema dict to hang off ``@extend_schema_field`` on the wrapper's field.
    """
    return {
        "type": "object",
        "description": description,
        "properties": {
            name: {"type": "integer", "minimum": 0, "description": text}
            for name, text in counts.items()
        },
        "required": list(counts),
        "additionalProperties": False,
    }


# `search` / `ordering` are published by the default filter backends on every list-shaped
# operation, but a custom `@action` (or a hand-written `list`/`create`) builds its own
# queryset and never calls `filter_queryset()`, so the caller's value is accepted,
# documented and dropped (#3452). Such an operation either honors them or stacks this on
# its handler. `exclude=True` is the only form that removes an auto-generated parameter:
# `parameters=[]` reads to drf-spectacular as "no overrides".
UNDECLARE_FILTER_PARAMS = [
    OpenApiParameter("search", exclude=True),
    OpenApiParameter("ordering", exclude=True),
]
