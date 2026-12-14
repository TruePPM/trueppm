"""The server-version check and the caveat it adds to tool results (#4615)."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from trueppm_mcp.client import MIN_SERVER_VERSION, TruePPMClient, server_version_warning
from trueppm_mcp.config import Settings
from trueppm_mcp.server import build_server


def _transport(edition: httpx.Response, seen: list[httpx.Request]) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path.endswith("/edition/"):
            return edition
        return httpx.Response(200, json={"username": "pm"})

    return httpx.MockTransport(handler)


async def _whoami(settings: Settings, edition: httpx.Response) -> dict[str, Any]:
    seen: list[httpx.Request] = []
    client = TruePPMClient(settings, transport=_transport(edition, seen))
    try:
        await client.check_server_version()
        # The edition endpoint is public: the token must not be sent to it.
        assert "Authorization" not in seen[0].headers
        content = await build_server(client).call_tool("whoami", {})
    finally:
        await client.aclose()
    blocks = content[0] if isinstance(content, tuple) else content
    result: dict[str, Any] = json.loads(blocks[0].text)
    return result


async def test_older_server_adds_the_caveat_to_tool_results(settings: Settings) -> None:
    result = await _whoami(settings, httpx.Response(200, json={"version": "0.4.0"}))

    assert "0.4.0" in result["server_version_warning"]
    assert MIN_SERVER_VERSION in result["server_version_warning"]
    assert result["username"] == "pm"


@pytest.mark.parametrize("version", [MIN_SERVER_VERSION, "0.5.0a1", "1.2.3", "0.0.0+unknown"])
async def test_current_server_adds_no_caveat(settings: Settings, version: str) -> None:
    result = await _whoami(settings, httpx.Response(200, json={"version": version}))

    assert "server_version_warning" not in result


@pytest.mark.parametrize(
    "edition", [httpx.Response(503), httpx.Response(200, text="<html>not json</html>")]
)
async def test_unreadable_edition_does_not_fail_or_caveat(
    settings: Settings, edition: httpx.Response
) -> None:
    result = await _whoami(settings, edition)

    assert "server_version_warning" not in result


def test_missing_version_key_is_caveated() -> None:
    warning = server_version_warning(None)

    assert warning is not None
    assert "did not report its version" in warning
