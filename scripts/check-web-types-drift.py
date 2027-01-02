#!/usr/bin/env python3
"""check-web-types-drift.py — hand-maintained web API types agree with the schema.

Why this exists (#2633). ``packages/web/src/api/types.ts`` and
``packages/web/src/types/index.ts`` are written by hand, not generated; nothing
compared ``types.ts`` to ``docs/api/openapi.json``. ``tsc --strict``
passing over it proved only that the interfaces agreed with their own consumers
and with fixtures written from the same assumption. Six user-id fields
(``Program.lead`` / ``created_by`` / ``closed_by``, ``Risk.owner`` /
``created_by``, ``AgentAction.principal``) sat typed ``string`` against integer
``AutoField`` PKs, and every consumer built on them compared a number to a string
— ``risk.owner === currentUserId`` could never be true.

What it checks. For every ``export interface`` in ``src/api/types.ts`` or
``src/types/index.ts`` that maps to an OpenAPI component schema, each field the two sides SHARE must resolve to the same
primitive kind set — ``number`` / ``string`` / ``boolean`` / ``array`` /
``object`` — with ``null`` ignored. Inline object literals (``lead_detail: { id:
number; ... }``) are compared field-by-field against the ``$ref`` they mirror.

What it deliberately does NOT check — read this before citing a green run:

* **Missing or extra fields.** Only shared names are compared. A field the server
  added and the interface never declared is invisible here (so a branch adding a
  serializer field is never blocked by an interface it did not touch).
* **Nullability, optionality, enum membership, string formats.** ``string | null``
  vs a non-null ``string`` passes; ``'a' | 'b'`` vs an enum of ``'a' | 'c'``
  passes. Kind only.
* **Fields whose TS type names another interface** (``foo: Bar``) — skipped, not
  followed. An inline literal is followed; a named reference is not.
* **Unmapped interfaces.** An interface whose name matches no component and has no
  entry in ``ALIASES`` is reported as unmapped and must be listed in ``UNMAPPED``
  with a reason, so coverage cannot shrink silently — but its fields are unchecked.
* **Anything outside those two files, the hook files and ``EXTRA_FILES``.** Non-hook
  feature files (components, pages, stores) and ``lib/`` are not read, so a wire type
  declared there is uncompared even when it names a schema (9 interfaces in 5 files
  at #4484, 0 drift on a manual run). ``features/project/overviewMetrics.ts`` is the
  one non-hook file read.
* **Unmapped hook-local interfaces.** Hook files (``src/**/use*.ts[x]``, tests
  excluded; #4484) declare ~500 interfaces (~410 of them have no schema-name match
  and are NOT compared), most of them query variables, view models
  and props. Only a hook-local interface whose name maps to a component (itself or via
  ``ALIASES``) is compared; the rest are NOT required in ``UNMAPPED`` — a hook-local
  interface that merely has no schema is invisible here, and a wire type under an
  unmatched name must be added to ``ALIASES`` to be covered. A hook-local interface
  that shares a component's name but is a client view model goes in ``UNMAPPED`` +
  ``NAME_COLLISIONS``.

Ratchets. ``WAIVERS`` records known drift the gate found but this change did not
fix. A waiver that no longer matches a mismatch FAILS (it must be deleted), so the
list can only shrink. Same for ``UNMAPPED``: an entry that now maps, or no longer
exists, fails.

Usage:  python3 scripts/check-web-types-drift.py [--self-test]
Exit:   0 no unwaived drift · 1 drift, stale waiver, or unmapped interface
"""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
# Files checked (#4484); add more incrementally. TYPES_TS_OVERRIDE replaces the
# list (``os.pathsep``-separated). Interface names must be unique across them.
DEFAULT_TYPES_FILES = (
    REPO_ROOT / "packages/web/src/api/types.ts",
    REPO_ROOT / "packages/web/src/types/index.ts",
)
HOOKS_ROOT = REPO_ROOT / "packages/web/src"


def hook_files(root: Path) -> tuple[Path, ...]:
    """Non-test ``use*.ts[x]`` files under ``root``, the hook-local response types."""
    return tuple(
        sorted(
            p
            for p in root.rglob("use*.ts*")
            if p.suffix in (".ts", ".tsx")
            and ".test." not in p.name
            and not {"__tests__", "test"} & set(p.relative_to(root).parts)
        )
    )


# Hook-adjacent files read under the hook rule although they are not ``use*``
# files (#4484): the Overview page's metric module sits beside the response type.
EXTRA_FILES: tuple[Path, ...] = (
    REPO_ROOT / "packages/web/src/features/project/overviewMetrics.ts",
)

# TYPES_TS_OVERRIDE (tests/self-test) replaces both lists.
HOOK_FILES: tuple[Path, ...] = (
    () if "TYPES_TS_OVERRIDE" in os.environ else hook_files(HOOKS_ROOT) + EXTRA_FILES
)
TYPES_FILES: tuple[Path, ...] = (
    tuple(Path(p) for p in os.environ["TYPES_TS_OVERRIDE"].split(os.pathsep))
    if "TYPES_TS_OVERRIDE" in os.environ
    else DEFAULT_TYPES_FILES
)
OPENAPI = Path(os.environ.get("OPENAPI_OVERRIDE", REPO_ROOT / "docs/api/openapi.json"))

# Interface name -> component schema name, where the two are not spelled the same.
# An interface whose name IS a component name maps implicitly.
ALIASES: dict[str, str] = {
    "HealthDerivation": "ProjectStatusSummaryHealthDerivation",
    "WorkspaceOnboarding": "Onboarding",
    "ProjectMembership": "ProjectMembershipRead",
    "ProgramMembership": "ProgramMembershipRead",
    "CapacityWhatIfResponse": "CapacityWhatIf",
    "PeopleLoadResponse": "PeopleLoad",
    "AgentRow": "Agent",
    "AgentRecentAction": "AgentActionSummary",
    "WorkspaceInviteBulkRow": "WorkspaceInviteCreateRequest",
    "AddedTimeFacts": "ProjectOverview",
    "ApiSprint": "Sprint",
    "CollabUserMini": "MentionAuthorMini",
    "DecisionsPolicy": "DecisionsPolicyRead",
    "McConfidencePoint": "MonteCarloConfidencePoint",
    "MethodologyProvenanceResponse": "MethodologyProvenance",
    "MilestoneRollup": "MilestoneRollupPayload",
    "ShellStatTask": "ProjectStatusSummaryTask",
    "TaskLabel": "TaskLabelChip",
    # The Today strip's subset of GET /projects/{id}/overview/ (#4484).
    "ProjectScheduleSummary": "ProjectOverview",
}

# Interfaces with no response schema to compare against, each with the reason.
UNMAPPED: dict[str, str] = {
    "StatusUpdateSnapshot": "the status-update snapshot (#4803), which the schema declares free-form (StatusUpdate.snapshot / live_diff)",
    "StatusUpdateMetric": "the status-update snapshot (#4803), which the schema declares free-form (StatusUpdate.snapshot / live_diff)",
    "StatusUpdateMilestone": "the status-update snapshot (#4803), which the schema declares free-form (StatusUpdate.snapshot / live_diff)",
    "StatusUpdateRisk": "the status-update snapshot (#4803), which the schema declares free-form (StatusUpdate.snapshot / live_diff)",
    "StatusUpdatePhase": "the status-update snapshot (#4803), which the schema declares free-form (StatusUpdate.snapshot / live_diff)",
    "StatusUpdateLiveDiffEntry": "the status-update snapshot (#4803), which the schema declares free-form (StatusUpdate.snapshot / live_diff)",
    "TimeEntryProvenance": "the fields TimeEntry and TimeEntryWeekly share (ADR-1810); neither schema has a component for them alone",
    "PaginatedResponse": "generic DRF envelope; each concrete list has its own Paginated*List",
    "KeysetPaginatedResponse": "generic keyset envelope (#3381); the concrete schema is the Paginated*List with optional count",
    "PendingInvite": "client view model mapped from WorkspaceInvite (camelCase), not a wire shape",
    "WorkspaceGroup": "client view model mapped from the groups payload, not a wire shape",
    "WorkspaceGroupMember": "client view model nested in WorkspaceGroup, not a wire shape",
    "WorkspaceGroupProject": "client view model nested in WorkspaceGroup, not a wire shape",
    "TaskAssignment": "client view model mapped from TaskResource; the same-named component is a different request shape",
    "DragCascadeSummary": "client-only result of the in-browser drag preview",
    "DragPreviewResult": "client-only result of the in-browser drag preview",
    "ExternalLinkAnchor": "client view model mapped from Dependency.predecessor_card (camelCase), not a wire shape",
    "ForecastDiagnostic": "client view model (camelCase), not a wire shape",
    "McBucket": "client view model (camelCase), not a wire shape",
    "McDeltaVsCpm": "client view model (camelCase), not a wire shape",
    "McCriticality": "client view model (camelCase), not a wire shape",
    "McSensitivity": "client view model (camelCase), not a wire shape",
    "MonteCarloResult": "client view model (camelCase), not a wire shape",
    "RelationCard": "client view model (camelCase), not a wire shape",
    "ResourceDetail": "client view model (camelCase), not a wire shape",
    "ShellStats": "client view model (camelCase), not a wire shape",
    "TaskAssignee": "client view model (camelCase), not a wire shape",
    "WorstMilestone": "client view model (camelCase), not a wire shape",
    "ResourceWithSkillFit": "skill-fit extension of ResourceDetail, a client view model",
    "CustomFieldPersonValue": "nested payload with no named component schema",
    "PokerRevealedVote": "nested payload with no named component schema",
    "SprintTargetMilestone": "nested payload with no named component schema",
    "ResourceAssignment": "client view model (camelCase) mapped from ApiResourceAssignment; the same-named component is the wire shape",
}

# UNMAPPED entries that share their name with a component of a DIFFERENT shape.
# Every other UNMAPPED entry whose name maps to a component is stale.
NAME_COLLISIONS: frozenset[str] = frozenset({"TaskAssignment", "ResourceAssignment"})

# Known drift left for a follow-up. "Interface.path.to.field" -> reason (with issue).
# A waiver that stops matching fails the gate — delete it; never add one to get a
# change past review without naming the issue that will remove it.
WAIVERS: dict[str, str] = {}

# ---------------------------------------------------------------------------
# TypeScript side
# ---------------------------------------------------------------------------


def _strip_comments(src: str) -> str:
    src = re.sub(r"/\*.*?\*/", lambda m: " " * len(m.group(0)), src, flags=re.S)
    # Line comments, but not `//` inside a string literal (URLs in quoted types).
    out = []
    for line in src.split("\n"):
        in_str: str | None = None
        cut = len(line)
        for i, ch in enumerate(line):
            if in_str:
                if ch == in_str and line[i - 1] != "\\":
                    in_str = None
            elif ch in "'\"`":
                in_str = ch
            elif ch == "/" and line[i : i + 2] == "//":
                cut = i
                break
        out.append(line[:cut])
    return "\n".join(out)


def _split_top(s: str, sep: str) -> list[str]:
    """Split on ``sep`` at nesting depth 0 (``{}``, ``()``, ``<>``, ``[]``, strings)."""
    parts, depth, cur, in_str = [], 0, [], None
    for ch in s:
        if in_str:
            cur.append(ch)
            if ch == in_str:
                in_str = None
            continue
        if ch in "'\"`":
            in_str = ch
        elif ch in "{(<[":
            depth += 1
        elif ch in "})>]":
            depth -= 1
        if ch == sep and depth == 0:
            parts.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
    parts.append("".join(cur))
    return parts


def _parse_members(body: str) -> dict[str, str]:
    """``{ a: T; b?: U }`` body -> ``{a: "T", b: "U"}``. Index signatures are skipped."""
    members: dict[str, str] = {}
    for raw in _split_top(body.replace(",\n", ";\n"), ";"):
        part = raw.strip()
        if not part or part.startswith("["):
            continue
        m = re.match(
            r"(?:readonly\s+)?['\"]?([A-Za-z_$][\w$]*)['\"]?\??\s*:(.+)$", part, re.S
        )
        if m:
            members[m.group(1)] = " ".join(m.group(2).split())
    return members


def parse_types_ts(src: str) -> tuple[dict[str, dict[str, str]], dict[str, str]]:
    """Return ``(interfaces, aliases)`` for every exported interface / type alias."""
    src = _strip_comments(src)
    interfaces: dict[str, dict[str, str]] = {}
    # Possessive quantifiers (3.11+): a header with no ``{`` fails in one pass
    # instead of backtracking through the identifier or the ``extends`` run (S8786).
    for m in re.finditer(
        r"export interface (\w++)(?:<[^>]*+>)?\s*+(?:extends[^{]*+)?\{", src
    ):
        depth, i = 1, m.end()
        while depth:
            depth += {"{": 1, "}": -1}.get(src[i], 0)
            i += 1
        interfaces[m.group(1)] = _parse_members(src[m.end() : i - 1])
    aliases = {
        m.group(1): " ".join(m.group(2).split())
        for m in re.finditer(r"export type (\w+)\s*=([^;]+);", src)
    }
    return interfaces, aliases


@dataclass
class TsKind:
    """The primitive kinds a TS type can take, plus the inline members if it is a literal."""

    kinds: set[str] | None  # None = unresolvable (named reference) -> skip
    members: dict[str, str] | None = None
    items: TsKind | None = None


def ts_kind(
    t: str, aliases: dict[str, str], _seen: frozenset[str] = frozenset()
) -> TsKind:
    t = t.strip()
    alts = [a.strip() for a in _split_top(t, "|") if a.strip()]
    if len(alts) > 1:
        kinds: set[str] = set()
        members = items = None
        for alt in alts:
            k = ts_kind(alt, aliases, _seen)
            if k.kinds is None:
                return TsKind(None)
            kinds |= k.kinds
            members = members or k.members
            items = items or k.items
        return TsKind(kinds, members, items)
    if t.startswith("(") and t.endswith(")"):
        return ts_kind(t[1:-1], aliases, _seen)
    if t in ("null", "undefined"):
        return TsKind(set())
    if t in ("number", "string", "boolean"):
        return TsKind({t})
    if re.fullmatch(r"-?\d+(\.\d+)?", t):
        return TsKind({"number"})
    if re.fullmatch(r"'[^']*'|\"[^\"]*\"|`[^`]*`", t):
        return TsKind({"string"})
    if t in ("true", "false"):
        return TsKind({"boolean"})
    if t.endswith("[]"):
        return TsKind({"array"}, items=ts_kind(t[:-2], aliases, _seen))
    m = re.fullmatch(r"(?:Readonly)?Array<(.+)>", t)
    if m:
        return TsKind({"array"}, items=ts_kind(m.group(1), aliases, _seen))
    if t.startswith("{") and t.endswith("}"):
        return TsKind({"object"}, members=_parse_members(t[1:-1]))
    if t.startswith("Record<"):
        return TsKind({"object"})
    if t in aliases and t not in _seen:
        return ts_kind(aliases[t], aliases, _seen | {t})
    return TsKind(None)


# ---------------------------------------------------------------------------
# OpenAPI side
# ---------------------------------------------------------------------------


@dataclass
class ApiKind:
    kinds: set[str] | None
    ref: str | None = None
    items: ApiKind | None = None


def api_kind(
    schema: dict[str, Any], components: dict[str, Any], _depth: int = 0
) -> ApiKind:
    if _depth > 8:
        return ApiKind(None)
    if "$ref" in schema:
        name = schema["$ref"].rsplit("/", 1)[-1]
        target = components.get(name, {})
        k = api_kind(target, components, _depth + 1)
        if k.kinds == {"object"} and k.ref is None:
            k.ref = name
        return k
    for key in ("allOf", "oneOf", "anyOf"):
        if key in schema:
            kinds: set[str] = set()
            ref = items = None
            for sub in schema[key]:
                k = api_kind(sub, components, _depth + 1)
                if k.kinds is None:
                    return ApiKind(None)
                kinds |= k.kinds
                ref = ref or k.ref
                items = items or k.items
            return ApiKind(kinds, ref, items)
    typ = schema.get("type")
    types = typ if isinstance(typ, list) else [typ] if typ else []
    kinds = set()
    for t in types:
        if t in ("integer", "number"):
            kinds.add("number")
        elif t in ("string", "boolean", "array", "object"):
            kinds.add(t)
    if not types:
        if "enum" in schema:
            vals = [v for v in schema["enum"] if v is not None]
            if all(isinstance(v, str) for v in vals):
                return ApiKind({"string"} if vals else set())
            return ApiKind(None)
        if "properties" in schema:
            return ApiKind({"object"})
        return ApiKind(None)  # free-form / any
    items = (
        api_kind(schema["items"], components, _depth + 1) if "items" in schema else None
    )
    return ApiKind(kinds, None, items)


# ---------------------------------------------------------------------------
# Comparison
# ---------------------------------------------------------------------------


def _compare(
    path: str,
    ts: TsKind,
    api: ApiKind,
    components: dict[str, Any],
    aliases: dict[str, str],
    out: dict[str, str],
) -> None:
    if ts.kinds is None or api.kinds is None:
        return
    if not ts.kinds or not api.kinds:
        return  # a bare null on either side says nothing about kind
    if ts.kinds != api.kinds:
        out[path] = (
            f"TS {'|'.join(sorted(ts.kinds))} vs schema {'|'.join(sorted(api.kinds))}"
        )
        return
    if ts.members is not None and api.ref:
        _compare_members(path, ts.members, api.ref, components, aliases, out)
    if ts.items is not None and api.items is not None:
        _compare(f"{path}[]", ts.items, api.items, components, aliases, out)


def _compare_members(
    prefix: str,
    members: dict[str, str],
    schema_name: str,
    components: dict[str, Any],
    aliases: dict[str, str],
    out: dict[str, str],
) -> None:
    props = components.get(schema_name, {}).get("properties", {})
    for name, t in members.items():
        if name in props:
            _compare(
                f"{prefix}.{name}",
                ts_kind(t, aliases),
                api_kind(props[name], components),
                components,
                aliases,
                out,
            )


def find_drift(
    types_src: str, openapi: dict[str, Any]
) -> tuple[dict[str, str], list[str], int]:
    """Return ``(mismatches, unmapped_interfaces, mapped_count)``."""
    components = openapi.get("components", {}).get("schemas", {})
    interfaces, aliases = parse_types_ts(types_src)
    mismatches: dict[str, str] = {}
    unmapped: list[str] = []
    mapped = 0
    for iface, members in interfaces.items():
        schema = ALIASES.get(iface, iface)
        collides = iface in NAME_COLLISIONS and iface in UNMAPPED
        if collides or schema not in components:
            unmapped.append(iface)
            continue
        mapped += 1
        _compare_members(iface, members, schema, components, aliases, mismatches)
    return mismatches, unmapped, mapped


def _check_file(
    path: Path, openapi: dict[str, Any], mismatches: dict[str, str]
) -> tuple[str, list[str]]:
    """Record one file's drift into ``mismatches``; return its source and unmapped names."""
    src = path.read_text()
    found, missing, _ = find_drift(src, openapi)
    shown = path.relative_to(REPO_ROOT) if path.is_relative_to(REPO_ROOT) else path
    mismatches.update({k: f"{why} (in {shown})" for k, why in found.items()})
    return src, missing


def _duplicate_error(iface: str) -> str:
    return f"DUPLICATE interface {iface} is exported by two checked files"


def _ratchet_errors(
    mismatches: dict[str, str], unmapped: list[str], interfaces: set[str]
) -> list[str]:
    """Judge the drift and unmapped names of all files against the ratchets."""
    errors: list[str] = []
    for path, why in sorted(mismatches.items()):
        if path not in WAIVERS:
            errors.append(f"DRIFT     {path}: {why}")
    for path in sorted(set(WAIVERS) - set(mismatches)):
        errors.append(
            f"STALE     waiver {path} no longer drifts — delete it from WAIVERS"
        )
    for iface in sorted(set(unmapped) - set(UNMAPPED)):
        errors.append(
            f"UNMAPPED  interface {iface} matches no component schema — add it to ALIASES "
            "or to UNMAPPED with a reason"
        )
    for iface in sorted(set(ALIASES) - set(interfaces)):
        errors.append(
            f"STALE     ALIASES entry {iface} names no interface in the checked files — delete it"
        )
    for iface in sorted(set(UNMAPPED) - set(unmapped)):
        state = "now maps" if iface in interfaces else "no longer exists"
        errors.append(f"STALE     UNMAPPED entry {iface} {state} — delete it")
    return errors


def run(
    types_paths: tuple[Path, ...],
    openapi_path: Path,
    hook_paths: tuple[Path, ...] = (),
) -> list[str]:
    """All failures for the given inputs, empty when clean.

    Each file is parsed alone (type aliases are file-local); the ratchets are
    judged against the union, so an entry is stale only if no file has it.
    """
    openapi = json.loads(openapi_path.read_text())
    mismatches: dict[str, str] = {}
    unmapped: list[str] = []
    interfaces: set[str] = set()
    errors: list[str] = []
    for types_path in types_paths:
        src, missing = _check_file(types_path, openapi, mismatches)
        unmapped += missing
        names = set(parse_types_ts(src)[0])
        errors += [_duplicate_error(iface) for iface in sorted(interfaces & names)]
        interfaces |= names
    hook_mapped: set[str] = set()
    for hook_path in hook_paths:
        src, missing = _check_file(hook_path, openapi, mismatches)
        # Unmapped hook-local interfaces are deliberately not reported (see header),
        # but a UNMAPPED entry naming one is still judged by the ratchet below.
        unmapped += [m for m in missing if m in UNMAPPED]
        for iface in parse_types_ts(src)[0]:
            if iface not in missing:
                if iface in interfaces | hook_mapped:
                    errors.append(_duplicate_error(iface))
                hook_mapped.add(iface)
            elif iface in UNMAPPED:
                interfaces.add(iface)
    interfaces |= hook_mapped
    return errors + _ratchet_errors(mismatches, unmapped, interfaces)


# ---------------------------------------------------------------------------
# Self-test
# ---------------------------------------------------------------------------

_TYPES_FILE = "types.ts"
_OPENAPI_FILE = "openapi.json"

_FIXTURE_TS = """
export type Health = 'OK' | 'BAD';
export type HealthAlias = Health;
export interface Thing {
  id: string;
  /** a comment: with a colon */
  owner: %(owner)s;
  health: HealthAlias;
  tags: string[];
  lead_detail: { id: %(lead_id)s; name: string } | null;
  other: Unknown;
  ts_only: number;
}
"""

_FIXTURE_API: dict[str, Any] = {
    "components": {
        "schemas": {
            "Thing": {
                "properties": {
                    "id": {"type": "string", "format": "uuid"},
                    "owner": {"type": "integer", "nullable": True},
                    "health": {"$ref": "#/components/schemas/HealthEnum"},
                    "tags": {"type": "array", "items": {"type": "string"}},
                    "lead_detail": {
                        "allOf": [{"$ref": "#/components/schemas/Summary"}],
                        "nullable": True,
                    },
                    "other": {"type": "string"},
                    "api_only": {"type": "integer"},
                }
            },
            "HealthEnum": {"enum": ["OK", "BAD"], "type": "string"},
            "Summary": {
                "type": "object",
                "properties": {"id": {"type": "integer"}, "name": {"type": "string"}},
            },
        }
    }
}


def self_test() -> int:
    global WAIVERS, UNMAPPED, ALIASES
    saved = (WAIVERS, UNMAPPED, ALIASES)
    failures: list[str] = []
    # Baseline "owner" fixture type for every case below that isn't itself
    # testing an owner-field drift (python:S1192: one spelling, not eight).
    _OWNER_TYPE = "number | null"

    def case(
        name: str, owner: str, lead_id: str, extra_ts: str, expect: list[str]
    ) -> None:
        with tempfile.TemporaryDirectory() as d:
            tp, ap = Path(d, _TYPES_FILE), Path(d, _OPENAPI_FILE)
            tp.write_text(_FIXTURE_TS % {"owner": owner, "lead_id": lead_id} + extra_ts)
            ap.write_text(json.dumps(_FIXTURE_API))
            got = run((tp,), ap)
        # Normalize each failure to its first two tokens ("DRIFT Thing.owner").
        seen = sorted(" ".join(e.split()[:2]).rstrip(":") for e in got)
        if seen != sorted(expect):
            failures.append(f"{name}: expected {sorted(expect)}, got {got}")

    try:
        WAIVERS, UNMAPPED, ALIASES = {}, {}, {}
        case("clean", _OWNER_TYPE, "number", "", [])
        case("top-level drift", "string | null", "number", "", ["DRIFT Thing.owner"])
        case(
            "nested drift",
            _OWNER_TYPE,
            "string",
            "",
            ["DRIFT Thing.lead_detail.id"],
        )
        case(
            "unmapped interface",
            _OWNER_TYPE,
            "number",
            "export interface Orphan { a: string }\n",
            ["UNMAPPED interface"],
        )
        WAIVERS = {"Thing.owner": "fixture"}
        case("waiver silences drift", "string | null", "number", "", [])
        case("stale waiver fails", _OWNER_TYPE, "number", "", ["STALE waiver"])
        WAIVERS, UNMAPPED = {}, {"Orphan": "fixture"}
        case(
            "unmapped entry silences",
            _OWNER_TYPE,
            "number",
            "export interface Orphan { a: string }\n",
            [],
        )
        case("stale unmapped fails", _OWNER_TYPE, "number", "", ["STALE UNMAPPED"])
        WAIVERS, UNMAPPED, ALIASES = {}, {}, {"Gone": "Thing"}
        case("stale alias fails", _OWNER_TYPE, "number", "", ["STALE ALIASES"])
        ALIASES = {"Renamed": "Thing"}
        case(
            "alias maps a differently-named interface",
            _OWNER_TYPE,
            "number",
            "export interface Renamed { owner: string }\n",
            ["DRIFT Renamed.owner"],
        )
    finally:
        WAIVERS, UNMAPPED, ALIASES = saved

    # A second file is checked too (#4484), and the ratchets span both.
    with tempfile.TemporaryDirectory() as d:
        first, second = Path(d, _TYPES_FILE), Path(d, "index.ts")
        ap = Path(d, _OPENAPI_FILE)
        first.write_text(_FIXTURE_TS % {"owner": _OWNER_TYPE, "lead_id": "number"})
        second.write_text("export interface Summary { id: string }\n")
        ap.write_text(json.dumps(_FIXTURE_API))
        WAIVERS, UNMAPPED, ALIASES = {}, {}, {}
        got = run((first, second), ap)
        WAIVERS, UNMAPPED, ALIASES = saved
    if [e.split()[:2] for e in got] != [["DRIFT", "Summary.id:"]]:
        failures.append(f"second file: expected Summary.id drift, got {got}")

    # Hook-local files (#4484): a mapped interface is compared, an unmapped one is
    # not required in UNMAPPED, and a name mapped in two files is a DUPLICATE.
    with tempfile.TemporaryDirectory() as d:
        core, hook, hook2 = Path(d, _TYPES_FILE), Path(d, "useA.ts"), Path(d, "useB.ts")
        ap = Path(d, _OPENAPI_FILE)
        core.write_text(_FIXTURE_TS % {"owner": _OWNER_TYPE, "lead_id": "number"})
        hook.write_text(
            "export interface Summary { id: string }\n"
            "export interface LocalVars { a: string }\n"
        )
        hook2.write_text("export interface Summary { id: number }\n")
        ap.write_text(json.dumps(_FIXTURE_API))
        WAIVERS, UNMAPPED, ALIASES = {}, {}, {}
        got = run((core,), ap, (hook,))
        got_dup = run((core,), ap, (hook2, hook2))
        # Alias path + non-use* extra file: an aliased hook-local wire type is
        # compared, and the file list the gate reads includes overviewMetrics.ts.
        extra = Path(d, "overviewMetrics.ts")
        extra.write_text("export interface Wire { id: string }\n")
        ALIASES = {"Wire": "Summary"}
        got_alias = run((core,), ap, (extra,))
        WAIVERS, UNMAPPED, ALIASES = saved
    if [e.split()[:2] for e in got_alias] != [["DRIFT", "Wire.id:"]]:
        failures.append(f"alias on extra file: expected Wire.id drift, got {got_alias}")
    if EXTRA_FILES[0] not in HOOK_FILES and "TYPES_TS_OVERRIDE" not in os.environ:
        failures.append("overviewMetrics.ts is not read by the gate")
    if "ProjectScheduleSummary" not in ALIASES:
        failures.append("ProjectScheduleSummary alias missing")
    if [e.split()[:2] for e in got] != [["DRIFT", "Summary.id:"]]:
        failures.append(f"hook file: expected only Summary.id drift, got {got}")
    if [e.split()[:2] for e in got_dup] != [["DUPLICATE", "interface"]]:
        failures.append(f"hook duplicate: expected DUPLICATE, got {got_dup}")

    # The possessive-quantifier header regex in parse_types_ts (#4070) must match
    # exactly the headers the original backtracking pattern did.
    header_src = (
        "export interface Plain { a: string }\n"
        "export interface Generic<T, U extends string> { b: T }\n"
        "export interface Child extends Base { c: number }\n"
        "export interface Multi<T> extends A, B<T> { d: boolean }\n"
        "export interface Tight{e:string}\n"
        "export interface NoBrace\n"
        "export type NotAnInterface = string;\n"
    )
    parsed, _ = parse_types_ts(header_src)
    want_headers = {
        "Plain": {"a"},
        "Generic": {"b"},
        "Child": {"c"},
        "Multi": {"d"},
        "Tight": {"e"},
    }
    got_headers = {k: set(v) for k, v in parsed.items()}
    if got_headers != want_headers:
        failures.append(
            f"interface headers: expected {want_headers}, got {got_headers}"
        )

    if failures:
        print("check-web-types-drift self-test FAILED:", *failures, sep="\n  ")
        return 1
    print(
        "check-web-types-drift self-test: 17 cases OK (detects top-level + nested drift, second file, hook files, ratchets, interface headers)"
    )
    return 0


def main() -> int:
    if "--self-test" in sys.argv[1:]:
        return self_test()
    errors = run(TYPES_FILES, OPENAPI, HOOK_FILES)
    spec = json.loads(OPENAPI.read_text())
    mapped = sum(find_drift(p.read_text(), spec)[2] for p in TYPES_FILES)
    hook_mapped = sum(find_drift(p.read_text(), spec)[2] for p in HOOK_FILES)
    if errors:
        print(
            f"web API type drift vs {OPENAPI.relative_to(REPO_ROOT) if OPENAPI.is_relative_to(REPO_ROOT) else OPENAPI}:"
        )
        for e in errors:
            print(f"  {e}")
        print(
            "\nFix the interface in packages/web/src/api/types.ts or src/types/index.ts (and the consumers tsc then names)."
            "\nIf the SCHEMA is the wrong artifact, fix the serializer and regenerate it."
            "\nSee scripts/check-web-types-drift.py's docstring for what this gate does not check."
        )
        return 1
    print(
        f"web API type drift: {mapped} interfaces ({hook_mapped} more hook-local) compared against the schema on shared fields, "
        f"{len(WAIVERS)} waived field(s), {len(UNMAPPED)} unmapped interface(s) — OK"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
