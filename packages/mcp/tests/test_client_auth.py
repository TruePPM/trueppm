"""Per-client authentication on the network transports (ADR-1656, #3464).

Each HTTP/SSE client presents its own ``mcp:read`` token; the server holds none.
These tests pin the three properties the design rests on: an unauthenticated or
non-agent caller is refused before any MCP message is handled, every tool call
reaches the API under the token of the client that sent it (never a shared one),
and with no caller token bound the client refuses to send anything at all.

Streamable HTTP is exercised stateless and stateful (ADR-1656 decision 5: the token
is bound per message, not per session). The positive SSE test runs the server under
a real uvicorn on a loopback port, because ``httpx.ASGITransport`` buffers the whole
response and so cannot hold the long-lived ``GET /sse`` stream open in-process.
"""

from __future__ import annotations

import asyncio
import socket
from collections.abc import Callable
from typing import Any

import httpx
import pytest
import uvicorn

from tests.conftest import SAMPLE_API_URL
from trueppm_mcp import cli
from trueppm_mcp.client import AuthError, TruePPMClient, caller_token
from trueppm_mcp.config import ConfigError, Settings
from trueppm_mcp.server import ClientTokenVerifier, build_server

TOKEN_ALICE = "tppm_" + "a" * 64
TOKEN_BOB = "tppm_" + "b" * 64
TOKEN_ALICE_2 = "tppm_" + "c" * 64  # a second token of Alice's
TOKEN_FULL = "tppm_" + "f" * 64  # authenticates, but is a full-access personal token
TOKEN_REVOKED = "tppm_" + "9" * 64

_IDENTITIES = {TOKEN_ALICE: 1, TOKEN_ALICE_2: 1, TOKEN_BOB: 2}


class FakeApi:
    """In-process TruePPM API that records which bearer each request carried."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str | None]] = []
        self.status_override: int | None = None

    def __call__(self, request: httpx.Request) -> httpx.Response:
        auth = request.headers.get("Authorization")
        path = request.url.path.removeprefix("/api/v1/")
        self.calls.append((path, auth))
        if path == "edition/":
            return httpx.Response(200, json={"version": "0.5.0"})
        token = (auth or "").removeprefix("Bearer ")
        if self.status_override is not None:
            return httpx.Response(self.status_override, json={"detail": "busy"})
        if token == TOKEN_FULL:
            return httpx.Response(200, json={"id": 3, "token": {"is_agent": False}})
        if token not in _IDENTITIES:
            return httpx.Response(401, json={"detail": "Invalid token."})
        if path == "auth/me/":
            return httpx.Response(200, json={"id": _IDENTITIES[token], "token": {"is_agent": True}})
        return httpx.Response(200, json={"count": 0, "next": None, "results": []})

    def auth_me_calls(self) -> int:
        return sum(1 for path, _ in self.calls if path == "auth/me/")


def _per_client_settings() -> Settings:
    return Settings.from_env({"TRUEPPM_API_URL": SAMPLE_API_URL}, server_token=False)


@pytest.fixture
def api() -> FakeApi:
    return FakeApi()


@pytest.fixture
def per_client(api: FakeApi) -> TruePPMClient:
    return TruePPMClient(_per_client_settings(), transport=httpx.MockTransport(api))


# --- ClientTokenVerifier -------------------------------------------------------


async def test_verifier_accepts_agent_token_with_its_own_identity(
    per_client: TruePPMClient,
) -> None:
    access = await ClientTokenVerifier(per_client).verify_token(TOKEN_ALICE)
    assert access is not None
    assert access.subject == "1"
    assert access.scopes == ["mcp:read"]
    assert access.token == TOKEN_ALICE


@pytest.mark.parametrize("token", [TOKEN_REVOKED, TOKEN_FULL])
async def test_verifier_refuses_bad_and_full_access_tokens(
    per_client: TruePPMClient, api: FakeApi, token: str
) -> None:
    verifier = ClientTokenVerifier(per_client)
    assert await verifier.verify_token(token) is None
    # The verdict is about the token, so it is cached: no second upstream call.
    assert await verifier.verify_token(token) is None
    assert api.auth_me_calls() == 1


@pytest.mark.parametrize("junk", ["", "Bearer", "tppm_short", "x" * 69, "tppm_" + "g" * 64])
async def test_verifier_rejects_malformed_tokens_without_calling_the_api(
    per_client: TruePPMClient, api: FakeApi, junk: str
) -> None:
    assert await ClientTokenVerifier(per_client).verify_token(junk) is None
    assert api.calls == []


async def test_verifier_does_not_cache_transient_failures(
    per_client: TruePPMClient, api: FakeApi
) -> None:
    verifier = ClientTokenVerifier(per_client)
    api.status_override = 503
    assert await verifier.verify_token(TOKEN_ALICE) is None
    api.status_override = None
    assert await verifier.verify_token(TOKEN_ALICE) is not None


async def test_verifier_reverifies_after_ttl(per_client: TruePPMClient, api: FakeApi) -> None:
    verifier = ClientTokenVerifier(per_client, ttl=0.0)
    await verifier.verify_token(TOKEN_ALICE)
    await verifier.verify_token(TOKEN_ALICE)
    assert api.auth_me_calls() == 2


async def test_verifier_cache_is_bounded(per_client: TruePPMClient) -> None:
    verifier = ClientTokenVerifier(per_client, max_entries=1)
    await verifier.verify_token(TOKEN_ALICE)
    await verifier.verify_token(TOKEN_BOB)
    assert len(verifier._cache) == 1


# --- caller_token / no fallback ------------------------------------------------


async def test_no_caller_token_and_no_server_token_sends_nothing(
    per_client: TruePPMClient, api: FakeApi
) -> None:
    with pytest.raises(AuthError, match="per-client"):
        await per_client.get("projects/")
    assert api.calls == []


async def test_caller_token_overrides_configured_token(api: FakeApi) -> None:
    shared = TruePPMClient(
        Settings.from_env({"TRUEPPM_API_URL": SAMPLE_API_URL, "TRUEPPM_API_TOKEN": TOKEN_BOB}),
        transport=httpx.MockTransport(api),
    )
    with caller_token(TOKEN_ALICE):
        await shared.get("projects/")
    await shared.get("projects/")
    assert [auth for _, auth in api.calls] == [f"Bearer {TOKEN_ALICE}", f"Bearer {TOKEN_BOB}"]


async def test_edition_check_never_sends_a_token(api: FakeApi) -> None:
    shared = TruePPMClient(
        Settings.from_env({"TRUEPPM_API_URL": SAMPLE_API_URL, "TRUEPPM_API_TOKEN": TOKEN_BOB}),
        transport=httpx.MockTransport(api),
    )
    await shared.check_server_version()
    assert api.calls == [("edition/", None)]


# --- the HTTP transport, end to end ---------------------------------------------

_INIT = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
        "protocolVersion": "2025-06-18",
        "capabilities": {},
        "clientInfo": {"name": "test", "version": "0"},
    },
}
_CALL = {
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": {"name": "list_projects", "arguments": {}},
}
_HEADERS = {"accept": "application/json, text/event-stream", "content-type": "application/json"}


async def _post(
    app: Any, body: dict[str, Any], token: str | None, extra: dict[str, str] | None = None
) -> httpx.Response:
    headers = {**_HEADERS, **(extra or {})}
    if token is not None:
        headers["authorization"] = f"Bearer {token}"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8000"
    ) as http:
        return await http.post("/mcp", json=body, headers=headers)


def _per_client_app(client: TruePPMClient) -> tuple[Any, Callable[[], Any]]:
    server = build_server(client, auth="per-client", issuer_url=SAMPLE_API_URL, close_client=False)
    server.settings.stateless_http = True
    server.settings.json_response = True
    app = server.streamable_http_app()
    return app, server.session_manager.run


async def test_stateful_http_binds_the_token_per_message_not_per_session(
    per_client: TruePPMClient, api: FakeApi
) -> None:
    server = build_server(
        per_client, auth="per-client", issuer_url=SAMPLE_API_URL, close_client=False
    )
    server.settings.json_response = True  # stateful: stateless_http stays False
    app = server.streamable_http_app()
    async with server.session_manager.run():
        opened = await _post(app, _INIT, TOKEN_ALICE)
        assert opened.status_code == 200, opened.text
        session = {"mcp-session-id": opened.headers["mcp-session-id"]}
        initialized = {"jsonrpc": "2.0", "method": "notifications/initialized"}
        assert (await _post(app, initialized, TOKEN_ALICE, session)).status_code == 202

        # Same session, a different token of the same user: the call runs under it.
        again = await _post(app, _CALL, TOKEN_ALICE_2, session)
        assert again.status_code == 200, again.text
        assert "error" not in again.json()
        tool_calls = [auth for path, auth in api.calls if path == "projects/"]
        assert tool_calls == [f"Bearer {TOKEN_ALICE_2}"]

        # Another user's token cannot ride Alice's session id.
        stolen = await _post(app, _CALL, TOKEN_BOB, session)
        assert stolen.status_code == 404
    assert [auth for path, auth in api.calls if path == "projects/"] == [f"Bearer {TOKEN_ALICE_2}"]


async def test_sse_tool_call_runs_under_the_posting_clients_token(
    per_client: TruePPMClient, api: FakeApi
) -> None:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    server = build_server(
        per_client,
        port=port,
        auth="per-client",
        issuer_url=SAMPLE_API_URL,
        close_client=False,
    )
    uv = uvicorn.Server(
        uvicorn.Config(server.sse_app(), host="127.0.0.1", port=port, log_level="warning")
    )
    task = asyncio.create_task(uv.serve())
    try:
        for _ in range(100):
            if uv.started:
                break
            await asyncio.sleep(0.05)
        assert uv.started
        base = f"http://127.0.0.1:{port}"
        auth = {"authorization": f"Bearer {TOKEN_ALICE}"}
        async with (
            httpx.AsyncClient(base_url=base, timeout=10) as http,
            http.stream("GET", "/sse", headers=auth) as stream,
        ):
            assert stream.status_code == 200
            lines = stream.aiter_lines()
            endpoint = ""
            async for line in lines:
                if line.startswith("data: /messages/"):
                    endpoint = line.removeprefix("data: ")
                    break
            assert endpoint

            def post(body: dict[str, Any], token: str) -> Any:
                return http.post(endpoint, json=body, headers={"authorization": f"Bearer {token}"})

            assert (await post(_INIT, TOKEN_ALICE)).status_code == 202
            await post({"jsonrpc": "2.0", "method": "notifications/initialized"}, TOKEN_ALICE)
            # The tool call is posted under a second token, not the one that opened the stream.
            assert (await post(_CALL, TOKEN_ALICE_2)).status_code == 202
            async for line in lines:
                if line.startswith("data: ") and '"id":2' in line.replace(" ", ""):
                    assert '"error"' not in line
                    break
    finally:
        uv.should_exit = True
        await task
    assert [a for path, a in api.calls if path == "projects/"] == [f"Bearer {TOKEN_ALICE_2}"]


@pytest.mark.parametrize("token", [None, "not-a-token", TOKEN_REVOKED, TOKEN_FULL])
async def test_http_refuses_unauthenticated_clients_before_mcp(
    per_client: TruePPMClient, token: str | None
) -> None:
    app, run = _per_client_app(per_client)
    async with run():
        response = await _post(app, _INIT, token)
    assert response.status_code == 401
    assert response.headers["www-authenticate"].startswith("Bearer")


async def test_each_client_reaches_the_api_as_itself(
    per_client: TruePPMClient, api: FakeApi
) -> None:
    app, run = _per_client_app(per_client)
    async with run():
        for token in (TOKEN_ALICE, TOKEN_BOB, TOKEN_ALICE):
            response = await _post(app, _CALL, token)
            assert response.status_code == 200, response.text
            assert "error" not in response.json()
    tool_calls = [auth for path, auth in api.calls if path == "projects/"]
    assert tool_calls == [f"Bearer {TOKEN_ALICE}", f"Bearer {TOKEN_BOB}", f"Bearer {TOKEN_ALICE}"]


async def test_shared_mode_is_unchanged_and_needs_no_client_token(api: FakeApi) -> None:
    shared = TruePPMClient(
        Settings.from_env({"TRUEPPM_API_URL": SAMPLE_API_URL, "TRUEPPM_API_TOKEN": TOKEN_BOB}),
        transport=httpx.MockTransport(api),
    )
    server = build_server(shared, close_client=False)
    server.settings.stateless_http = True
    server.settings.json_response = True
    app = server.streamable_http_app()
    async with server.session_manager.run():
        # Two sessions: the first one ending must not close the pool the second uses.
        for _ in range(2):
            response = await _post(app, _CALL, None)
            assert response.status_code == 200
            assert "error" not in response.json()
    assert [auth for path, auth in api.calls if path == "projects/"] == [f"Bearer {TOKEN_BOB}"] * 2


def test_per_client_requires_an_issuer(per_client: TruePPMClient) -> None:
    with pytest.raises(ValueError, match="issuing"):
        build_server(per_client, auth="per-client")


# --- CLI mode resolution --------------------------------------------------------


class _Fake:
    def run(self, transport: str) -> None:
        pass


@pytest.fixture
def captured(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    seen: dict[str, Any] = {}

    def _capture(client: TruePPMClient, **kwargs: Any) -> _Fake:
        seen.update(kwargs, has_server_token=client.has_server_token)
        return _Fake()

    monkeypatch.setattr(cli, "build_server", _capture)
    monkeypatch.setenv("TRUEPPM_API_URL", SAMPLE_API_URL)
    monkeypatch.delenv("TRUEPPM_API_TOKEN", raising=False)
    return seen


@pytest.mark.parametrize("transport", ["http", "sse"])
def test_network_transports_default_to_per_client_without_a_server_token(
    captured: dict[str, Any], transport: str
) -> None:
    assert cli.main(["--transport", transport, "--host", "0.0.0.0"]) == 0  # noqa: S104
    assert captured["auth"] == "per-client"
    assert captured["issuer_url"] == SAMPLE_API_URL
    assert captured["has_server_token"] is False
    assert captured["close_client"] is False


def test_per_client_ignores_a_configured_token(
    captured: dict[str, Any], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("TRUEPPM_API_TOKEN", TOKEN_BOB)
    assert cli.main(["--transport", "http"]) == 0
    assert captured["has_server_token"] is False
    assert "ignored in per-client mode" in capsys.readouterr().err


def test_stdio_stays_shared(captured: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TRUEPPM_API_TOKEN", TOKEN_BOB)
    assert cli.main([]) == 0
    assert captured["auth"] == "shared"
    assert captured["has_server_token"] is True
    assert captured["close_client"] is True


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost", "::1", "[::1]"])
def test_shared_network_mode_allowed_on_loopback(
    captured: dict[str, Any], monkeypatch: pytest.MonkeyPatch, host: str
) -> None:
    monkeypatch.setenv("TRUEPPM_API_TOKEN", TOKEN_BOB)
    assert cli.main(["--transport", "http", "--auth", "shared", "--host", host]) == 0
    assert captured["auth"] == "shared"


@pytest.mark.parametrize(
    "argv",
    [
        ["--transport", "http", "--auth", "shared", "--host", "0.0.0.0"],  # noqa: S104
        ["--transport", "sse", "--auth", "shared", "--host", "10.0.0.5"],
        ["--auth", "per-client"],
    ],
)
def test_unsafe_or_impossible_modes_are_config_errors(
    captured: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    argv: list[str],
) -> None:
    monkeypatch.setenv("TRUEPPM_API_TOKEN", TOKEN_BOB)
    assert cli.main(argv) == 2
    assert "Configuration error" in capsys.readouterr().err
    assert captured == {}


def test_per_client_settings_never_read_the_token() -> None:
    settings = Settings.from_env(
        {"TRUEPPM_API_URL": SAMPLE_API_URL, "TRUEPPM_API_TOKEN": TOKEN_BOB}, server_token=False
    )
    assert settings.token == ""
    with pytest.raises(ConfigError):
        Settings.from_env({"TRUEPPM_API_URL": SAMPLE_API_URL})


async def test_sse_refuses_unauthenticated_stream_and_messages(per_client: TruePPMClient) -> None:
    server = build_server(
        per_client, auth="per-client", issuer_url=SAMPLE_API_URL, close_client=False
    )
    app = server.sse_app()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:8000"
    ) as http:
        stream = await http.get("/sse")
        post = await http.post("/messages/?session_id=" + "0" * 32, json=_CALL, headers=_HEADERS)
        bad = await http.get("/sse", headers={"authorization": f"Bearer {TOKEN_FULL}"})
    assert stream.status_code == post.status_code == bad.status_code == 401
