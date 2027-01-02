"""Contract: what an MCP tool sends and promises must match the API (#4637).

``GET /api/v1/tasks/`` silently ignores unknown query params, so a tool that
advertises a filter the server never reads returns the unfiltered list and no
test on the MCP side notices (the client tests only assert forwarding). These
tests bind every query param a tool sends, and every enum value its docstring
quotes, to ``docs/api/openapi.json``.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import httpx

from trueppm_mcp.client import TruePPMClient
from trueppm_mcp.config import Settings
from trueppm_mcp.server import build_server

OPENAPI = Path(__file__).resolve().parents[3] / "docs" / "api" / "openapi.json"
API_PREFIX = "/api/v1"

# Query params the client/pagination layer adds itself, not a tool filter.
_TRANSPORT_PARAMS = {"page", "page_size"}

# One value per argument name; enough to make every tool send every param it can.
_ARG_VALUES: dict[str, Any] = {
    "project_id": "123e4567-e89b-12d3-a456-426614174001",
    "mode": "evaluate",
    "moves": [
        {
            "task_id": "123e4567-e89b-12d3-a456-426614174002",
            "start": "2026-03-02",
            "finish": "2026-03-06",
        }
    ],
    "task_id": "123e4567-e89b-12d3-a456-426614174002",
    "sprint_id": "123e4567-e89b-12d3-a456-426614174003",
    "program_id": "123e4567-e89b-12d3-a456-426614174004",
    "baseline_id": "123e4567-e89b-12d3-a456-426614174005",
    "min_days": 1,
    "page": 1,
    "limit": 3,
    "status": "IN_PROGRESS",
    "sprint": "s-1",
    "is_critical": True,
    "type": "task",
    "q": "pour",
    "owner": "me",
    "label": "123e4567-e89b-12d3-a456-426614174007",
    "governance_class": "hybrid",
    "due": "overdue",
    "epic": "123e4567-e89b-12d3-a456-426614174008",
    "critical": True,
    "blocked": True,
    "assignee": "1",
    "updated_after": "2026-06-01T00:00:00Z",
    "since": "2026-06-01T00:00:00Z",
    "duration_delta": 1,
    "new_duration": 2,
    "n_simulations": 100,
    "explain": True,
    "start": "2026-03-02",
    "end": "2026-03-06",
    "resource_id": "123e4567-e89b-12d3-a456-426614174006",
    "share_pct": 50,
    "from_baseline_id": "123e4567-e89b-12d3-a456-426614174007",
    "to_baseline_id": "123e4567-e89b-12d3-a456-426614174008",
    "resource_ids": ["123e4567-e89b-12d3-a456-426614174006"],
    "depth": 5,
    "quantity": "early_start",
    "ref": "PLAT-T-10",
    "kind": "project",
    "provider": "github",
    "cursor": "opaque",
    "page_size": 10,
}

#: A name that means something else on one tool.
_TOOL_ARG_VALUES: dict[str, dict[str, Any]] = {
    "list_my_assets": {"kind": "link"},
    # Takes an entry or a date range, never both: the range here, the entry below.
    "list_my_time_entry_changes": {"entry": None},
}

#: Further calls, for arguments that cannot be sent with the rest.
_EXTRA_CALLS: list[tuple[str, dict[str, Any]]] = [
    ("list_my_time_entry_changes", {"entry": "123e4567-e89b-12d3-a456-426614174009"}),
]


def _spec() -> dict[str, Any]:
    spec: dict[str, Any] = json.loads(OPENAPI.read_text(encoding="utf-8"))
    return spec


def _operation_params(spec: dict[str, Any], rel_path: str, method: str = "get") -> set[str] | None:
    """Declared query params of the ``method`` operation matching ``rel_path``, or None.

    ``post`` is the read-only POST a tool may send (the schedule what-if, ADR-1485 D2).
    """
    for template, item in spec["paths"].items():
        pattern = "/".join(
            "[^/]+" if seg.startswith("{") else re.escape(seg) for seg in template.split("/")
        )
        if re.fullmatch(pattern, f"{API_PREFIX}/{rel_path}") and method in item:
            return {p["name"] for p in item[method].get("parameters", []) if p["in"] == "query"}
    return None


async def _sent_requests(
    settings: Settings,
) -> tuple[list[tuple[str, set[str], str]], list[str]]:
    seen: list[tuple[str, set[str], str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(
            (
                request.url.path[len(API_PREFIX) + 1 :],
                set(request.url.params),
                request.method.lower(),
            )
        )
        return httpx.Response(200, json={"count": 0, "next": None, "previous": None, "results": []})

    client = TruePPMClient(settings, transport=httpx.MockTransport(handler))
    names: list[str] = []
    try:
        server = build_server(client)
        for tool in await server.list_tools():
            names.append(tool.name)
            registered = server._tool_manager.get_tool(tool.name)
            assert registered is not None
            values = {**_ARG_VALUES, **_TOOL_ARG_VALUES.get(tool.name, {})}
            kwargs = {k: values[k] for k in registered.parameters["properties"]}
            await registered.fn(**kwargs)
        for name, kwargs in _EXTRA_CALLS:
            extra = server._tool_manager.get_tool(name)
            assert extra is not None
            await extra.fn(**kwargs)
    finally:
        await client.aclose()
    return seen, names


async def test_every_query_param_a_tool_sends_is_declared_by_the_api(settings: Settings) -> None:
    spec = _spec()
    seen, names = await _sent_requests(settings)
    assert names, "no tools registered"
    assert seen, "no requests captured"
    offenders = []
    for rel_path, params, method in seen:
        declared = _operation_params(spec, rel_path, method)
        assert declared is not None, f"no {method.upper()} operation in openapi.json for {rel_path}"
        undeclared = params - declared - _TRANSPORT_PARAMS
        if undeclared:
            offenders.append((rel_path, sorted(undeclared)))
    assert not offenders, f"tools send query params the API does not declare: {offenders}"


async def test_list_tasks_docstring_enum_examples_are_real_enum_members(
    settings: Settings,
) -> None:
    schemas = _spec()["components"]["schemas"]
    client = TruePPMClient(settings)
    try:
        tools = {t.name: t for t in await build_server(client).list_tools()}
        doc = tools["list_tasks"].description or ""
    finally:
        await client.aclose()

    for arg, enum_name in (("status", "TaskStatusEnum"), ("type", "TaskTypeEnum")):
        line = re.search(rf"{arg}: (.*?)(?:\n\s+\w+: |\Z)", doc, re.S)
        assert line is not None, f"docstring no longer documents {arg}"
        quoted = set(re.findall(r"``([^`]+)``", line.group(1)))
        assert quoted, f"{arg} docstring quotes no values"
        assert quoted == set(schemas[enum_name]["enum"]), (arg, quoted)
