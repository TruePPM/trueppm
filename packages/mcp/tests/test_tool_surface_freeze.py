"""Freeze the MCP tool surface: tool names, parameter names, which are optional (#4387).

Operators allowlist MCP tools by name and agent prompts call them with named
arguments. Renaming a tool or a parameter breaks both, and before this test nothing
in CI noticed: ``test_docs_drift.py`` checks only the count. A deliberate change is
made by editing ``FROZEN_MCP_TOOLS`` in the same diff and naming it in the changelog,
so the break is visible to a reviewer instead of silent.

Naming note: ``whatif`` and ``whoami`` do not follow the ``get_*``/``list_*`` convention.
The maintainer decided on 2026-12-21 to keep ``whatif`` as it is (#4387). Any later rename
of either should keep the old name as an alias for at least one minor release.

The API-side surfaces (extension signals, ``register_*`` seams, consumer-originated
WebSocket frames) are frozen in ``packages/api/tests/test_public_contract_surfaces.py``.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from trueppm_mcp.client import TruePPMClient
from trueppm_mcp.config import Settings
from trueppm_mcp.server import build_server

#: ``tool name -> its input parameter names``; a trailing ``=`` marks a parameter the
#: caller may omit (not in the schema's ``required``).
FROZEN_MCP_TOOLS: dict[str, frozenset[str]] = {
    "get_allocation_check": frozenset({"end", "project_id", "resource_id", "share_pct", "start"}),
    "get_baseline_comparison": frozenset(
        {"from_baseline_id", "min_days=", "page=", "project_id", "to_baseline_id"}
    ),
    "get_baseline_variance": frozenset({"baseline_id", "min_days=", "page=", "project_id"}),
    "get_board_state": frozenset({"project_id"}),
    "get_changeset": frozenset({"project_id"}),
    "get_monte_carlo_forecast": frozenset({"project_id"}),
    "get_program_health": frozenset({"program_id"}),
    "get_project": frozenset({"project_id"}),
    "get_project_cost": frozenset({"explain=", "project_id"}),
    "get_project_history": frozenset({"project_id"}),
    "get_project_views": frozenset({"project_id"}),
    "get_release_forecast": frozenset({"project_id"}),
    "get_resource_allocation": frozenset({"end=", "project_id", "resource_ids=", "start="}),
    "get_resource_contention": frozenset({"end=", "program_id", "resource_ids=", "start="}),
    "get_resource_utilization": frozenset({"end=", "project_id", "start="}),
    "get_schedule_derivation": frozenset({"project_id", "quantity", "task_id="}),
    "get_schedule_driving_chain": frozenset({"depth=", "project_id", "task_id"}),
    "get_schedule_summary": frozenset({"project_id"}),
    "get_schedule_whatif": frozenset({"mode=", "moves", "project_id"}),
    "get_sprint": frozenset({"sprint_id"}),
    "get_sprint_burndown": frozenset({"sprint_id"}),
    "get_sprint_close_request": frozenset({"sprint_id"}),
    "get_sprint_commitment_status": frozenset({"sprint_id"}),
    "get_sprint_scope_changes": frozenset({"sprint_id"}),
    "get_sprint_velocity": frozenset({"project_id"}),
    "get_task": frozenset({"task_id"}),
    "get_task_classification": frozenset({"project_id", "task_id"}),
    "get_unscheduled": frozenset({"project_id"}),
    "get_workspace_capabilities": frozenset(),
    "list_baseline_decisions": frozenset({"project_id"}),
    "list_project_decisions": frozenset({"project_id", "sprint_id=", "limit="}),
    "list_baselines": frozenset({"project_id"}),
    "list_calendars": frozenset(),
    "list_dependencies": frozenset({"project_id"}),
    "list_my_assets": frozenset(
        {"cursor=", "kind=", "label=", "page_size=", "program_id=", "provider=", "q="}
    ),
    "list_my_time_entries": frozenset({"end=", "start="}),
    "list_my_time_entry_changes": frozenset({"end=", "entry=", "start="}),
    "list_my_work": frozenset(),
    "list_phases": frozenset({"project_id"}),
    "list_program_backlog": frozenset({"program_id"}),
    "list_program_status_updates": frozenset({"program_id"}),
    "list_programs": frozenset(),
    "list_projects": frozenset(),
    "list_risks": frozenset({"project_id"}),
    "list_sprints": frozenset({"project_id"}),
    "list_status_updates": frozenset({"limit=", "project_id"}),
    "list_tasks": frozenset(
        {
            "blocked=",
            "critical=",
            "due=",
            "epic=",
            "governance_class=",
            "is_critical=",
            "label=",
            "owner=",
            "project_id",
            "q=",
            "sprint=",
            "status=",
            "type=",
        }
    ),
    "resolve_reference": frozenset({"kind=", "ref"}),
    "whatif": frozenset(
        {"duration_delta=", "n_simulations=", "new_duration=", "project_id", "task_id"}
    ),
    "whoami": frozenset(),
}


async def _live_surface(settings: Settings) -> dict[str, frozenset[str]]:
    client = TruePPMClient(settings)
    try:
        tools = await build_server(client).list_tools()
    finally:
        await client.aclose()
    return {t.name: _params(t.inputSchema) for t in tools}


def _params(schema: Mapping[str, Any]) -> frozenset[str]:
    required = schema.get("required", [])
    return frozenset(n if n in required else f"{n}=" for n in schema.get("properties", {}))


def surface_drift(
    frozen: Mapping[str, frozenset[str]], live: Mapping[str, frozenset[str]]
) -> list[str]:
    """Every difference between the frozen manifest and the live surface."""
    out = [f"removed or renamed tool: {n}" for n in sorted(frozen.keys() - live.keys())]
    out += [f"added tool: {n} {sorted(live[n])}" for n in sorted(live.keys() - frozen.keys())]
    out += [
        f"{n}: params frozen {sorted(frozen[n])}, live {sorted(live[n])}"
        for n in sorted(frozen.keys() & live.keys())
        if frozen[n] != live[n]
    ]
    return out


async def test_tool_names_and_parameters_are_frozen(settings: Settings) -> None:
    drift = surface_drift(FROZEN_MCP_TOOLS, await _live_surface(settings))
    assert not drift, (
        "\n".join(drift) + "\nThe MCP tool surface is a public contract (operator "
        "allowlists, agent prompts). If this is deliberate, update FROZEN_MCP_TOOLS in "
        "tests/test_tool_surface_freeze.py and add a changelog fragment."
    )


async def test_negative_control_tool_rename_is_seen(settings: Settings) -> None:
    live = await _live_surface(settings)
    live["what_if"] = live.pop("whatif")
    assert surface_drift(FROZEN_MCP_TOOLS, live) == [
        "removed or renamed tool: whatif",
        f"added tool: what_if {sorted(FROZEN_MCP_TOOLS['whatif'])}",
    ]


async def test_negative_control_parameter_rename_is_seen(settings: Settings) -> None:
    live = await _live_surface(settings)
    live["get_task"] = frozenset({"id"})
    assert surface_drift(FROZEN_MCP_TOOLS, live) == [
        "get_task: params frozen ['task_id'], live ['id']"
    ]


def test_negative_control_parameter_becoming_required_is_seen() -> None:
    schema: dict[str, Any] = {"properties": {"depth": {}}}
    before = {"t": _params(schema)}
    after = {"t": _params({**schema, "required": ["depth"]})}
    assert surface_drift(before, after) == ["t: params frozen ['depth='], live ['depth']"]
