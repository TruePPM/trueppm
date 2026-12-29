"""The resource allocation, contention and utilization tools (#3595)."""

from __future__ import annotations

from typing import Any

import httpx
import pytest
from mcp.server.fastmcp.exceptions import ToolError

from trueppm_mcp.client import DEFAULT_MAX_ROWS, TruePPMClient
from trueppm_mcp.config import Settings
from trueppm_mcp.tools import (
    _get_allocation_check,
    _get_resource_allocation,
    _get_resource_contention,
    _get_resource_utilization,
)

ID = "123e4567-e89b-12d3-a456-426614174000"


def _client(settings: Settings, body: Any, seen: list[httpx.Request]) -> TruePPMClient:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=body)

    return TruePPMClient(settings, transport=httpx.MockTransport(handler))


def _resource(rid: str, spans: int) -> dict[str, Any]:
    return {"id": rid, "name": rid, "tasks": [{"id": str(i)} for i in range(spans)]}


@pytest.mark.parametrize(
    ("tool", "path"),
    [
        (_get_resource_allocation, f"/api/v1/projects/{ID}/resource-allocation/"),
        (_get_resource_contention, f"/api/v1/programs/{ID}/resource-contention/"),
    ],
)
async def test_server_truncation_is_carried(settings: Settings, tool: Any, path: str) -> None:
    seen: list[httpx.Request] = []
    body = {"resources": [_resource("r1", 1)], "resource_count": 7, "truncated": True}
    async with _client(settings, body, seen) as client:
        result = await tool(client, ID, "2026-03-02", None, [ID, ID])

    assert (result["resource_count"], result["truncated"]) == (7, True)
    assert seen[0].url.path == path
    assert seen[0].url.params.get_list("resource") == [ID, ID]
    assert seen[0].url.params["start"] == "2026-03-02"
    assert "end" not in seen[0].url.params


@pytest.mark.parametrize("tool", [_get_resource_allocation, _get_resource_contention])
async def test_capacity_and_its_source_reach_the_client(settings: Settings, tool: Any) -> None:
    """A zero capacity survives compaction: it is an answer, not an empty field."""
    row = {**_resource("r1", 1), "max_units": "0.00", "max_units_source": "project_override"}
    async with _client(settings, {"resources": [row]}, []) as client:
        result = await tool(client, ID)

    kept = result["resources"][0]
    assert (kept["max_units"], kept["max_units_source"]) == ("0.00", "project_override")


@pytest.mark.parametrize(
    "tool", [_get_resource_allocation, _get_resource_contention, _get_resource_utilization]
)
async def test_the_resource_kind_reaches_the_client(settings: Settings, tool: Any) -> None:
    """An agent told apart from a person, or a model counts it as staff."""
    row = {**_resource("r1", 1), "resource_kind": "ai_agent"}
    async with _client(settings, {"resources": [row]}, []) as client:
        result = await tool(client, ID)

    assert result["resources"][0]["resource_kind"] == "ai_agent"


async def test_client_cap_drops_whole_resources_and_says_so(settings: Settings) -> None:
    body = {
        "resources": [_resource("r1", DEFAULT_MAX_ROWS), _resource("r2", 1)],
        "resource_count": 2,
        "truncated": False,
    }
    async with _client(settings, body, []) as client:
        result = await _get_resource_allocation(client, ID)

    assert [r["id"] for r in result["resources"]] == ["r1"]
    assert len(result["resources"][0]["tasks"]) == DEFAULT_MAX_ROWS
    assert (result["resource_count"], result["truncated"]) == (2, True)


async def test_utilization_keeps_only_overallocated_days(settings: Settings) -> None:
    body = {
        "window": {"start": "2026-03-02", "end": "2026-03-03"},
        "resources": [
            {
                "resource_id": "r1",
                "resource_name": "Sam",
                "max_units": "0.50",
                "max_units_source": "project_override",
                "hours_per_day": 8.0,
                "overallocated": True,
                "days": {
                    "2026-03-02": {
                        "load_pct": 160.0,
                        "hours": 6.4,
                        "capacity_hours": 4.0,
                        "tasks": ["t"],
                        "task_qualified_ids": ["PLAT-T-10"],
                        "overallocated": True,
                    },
                    "2026-03-03": {"load_pct": 80.0, "tasks": ["t"], "overallocated": False},
                    # Booked with no capacity: over, at 0%. The flag decides, not the percent.
                    "2026-03-04": {
                        "load_pct": 0.0,
                        "hours": 4.0,
                        "capacity_hours": 0.0,
                        "tasks": ["t"],
                        "overallocated": True,
                    },
                },
            }
        ],
    }
    async with _client(settings, body, []) as client:
        result = await _get_resource_utilization(client, ID)

    assert result["resources"][0]["overallocated_days"] == {
        "2026-03-02": {
            "load_pct": 160.0,
            "hours": 6.4,
            "capacity_hours": 4.0,
            "tasks": ["t"],
            "task_qualified_ids": ["PLAT-T-10"],
        },
        "2026-03-04": {"load_pct": 0.0, "hours": 4.0, "capacity_hours": 0.0, "tasks": ["t"]},
    }
    # The verdict arrives with its denominator and where that came from (#3592).
    row = result["resources"][0]
    assert (row["max_units"], row["max_units_source"], row["hours_per_day"]) == (
        "0.50",
        "project_override",
        8.0,
    )
    assert result["truncated"] is False


@pytest.mark.parametrize(("start", "resource_ids"), [("next week", None), (None, ["../me"])])
async def test_bad_arguments_make_no_request(
    settings: Settings, start: str | None, resource_ids: list[str] | None
) -> None:
    seen: list[httpx.Request] = []
    async with _client(settings, {}, seen) as client:
        with pytest.raises(ToolError):
            await _get_resource_allocation(client, ID, start, None, resource_ids)

    assert seen == []


async def test_allocation_check_is_one_get_and_returns_the_verdict_as_sent(
    settings: Settings,
) -> None:
    """A withheld (null) figure reaches the client: dropping it would read as missing data."""
    verdict = {
        "fits": False,
        "peak_pct": None,
        "peak_reason": "withheld",
        "weeks": [{"week_start": "2026-03-02", "load_pct": None, "reason": "withheld"}],
        "resolutions": {"shorten": {"available": False, "start": None}},
    }
    seen: list[httpx.Request] = []
    async with _client(settings, verdict, seen) as client:
        result = await _get_allocation_check(client, ID, ID, 50, "2026-03-02", "2026-03-06")

    assert result == verdict
    assert [(r.method, r.url.path) for r in seen] == [
        ("GET", f"/api/v1/projects/{ID}/allocation-check/")
    ]
    assert dict(seen[0].url.params) == {
        "resource": ID,
        "share_pct": "50",
        "start": "2026-03-02",
        "end": "2026-03-06",
    }


async def test_allocation_check_refuses_a_bad_date_before_any_request(settings: Settings) -> None:
    seen: list[httpx.Request] = []
    async with _client(settings, {}, seen) as client:
        with pytest.raises(ToolError):
            await _get_allocation_check(client, ID, ID, 50, "Monday", "2026-03-06")

    assert seen == []
