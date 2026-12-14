"""The resource allocation, contention and utilization tools (#3595)."""

from __future__ import annotations

from typing import Any

import httpx
import pytest
from mcp.server.fastmcp.exceptions import ToolError

from trueppm_mcp.client import DEFAULT_MAX_ROWS, TruePPMClient
from trueppm_mcp.config import Settings
from trueppm_mcp.tools import (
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
                "overallocated": True,
                "days": {
                    "2026-03-02": {"load_pct": 160.0, "tasks": ["t"], "overallocated": True},
                    "2026-03-03": {"load_pct": 80.0, "tasks": ["t"], "overallocated": False},
                },
            }
        ],
    }
    async with _client(settings, body, []) as client:
        result = await _get_resource_utilization(client, ID)

    assert result["resources"][0]["overallocated_days"] == {
        "2026-03-02": {"load_pct": 160.0, "tasks": ["t"]}
    }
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
