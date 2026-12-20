"""Command-line entry point for the TruePPM MCP server.

``trueppm-mcp`` (or ``python -m trueppm_mcp``) boots the server. stdio is the
primary transport — an AI client spawns this process and speaks MCP over the
pipe. ``--transport http`` (or ``sse``) runs a network transport for web-based
assistants; it defaults to per-client authentication (ADR-1656, #3464), where
each connecting client presents its own ``mcp:read`` token.
"""

from __future__ import annotations

import argparse
import os
import sys
from typing import Literal

from trueppm_mcp.client import TruePPMClient
from trueppm_mcp.config import (
    DEFAULT_API_PATH,
    ENV_API_TOKEN,
    ConfigError,
    Settings,
    _is_loopback_host,
)
from trueppm_mcp.server import (
    ENV_ALLOWED_HOSTS,
    AuthMode,
    build_server,
    normalize_allowed_host,
    parse_allowed_hosts,
)

#: Map our CLI transport names onto FastMCP's literal transport identifiers.
_TRANSPORTS: dict[str, Literal["stdio", "sse", "streamable-http"]] = {
    "stdio": "stdio",
    "sse": "sse",
    "http": "streamable-http",
}


def _allowed_host_arg(value: str) -> str:
    try:
        return normalize_allowed_host(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="trueppm-mcp",
        description="Read-only MCP server for self-hosted TruePPM.",
    )
    parser.add_argument(
        "--transport",
        choices=sorted(_TRANSPORTS),
        default="stdio",
        help="MCP transport to serve (default: stdio).",
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Bind host for the http/sse transports (default: 127.0.0.1).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=8000,
        help="Bind port for the http/sse transports (default: 8000).",
    )
    parser.add_argument(
        "--allowed-host",
        action="append",
        type=_allowed_host_arg,
        default=[],
        metavar="HOST",
        help=(
            "Extra Host name to accept on the http/sse transports, e.g. a "
            "reverse-proxy hostname (repeatable). Also read, comma-separated, from "
            f"{ENV_ALLOWED_HOSTS}. Loopback names are always accepted."
        ),
    )
    parser.add_argument(
        "--auth",
        choices=["per-client", "shared"],
        default=None,
        help=(
            "How callers authenticate. per-client (default for http/sse): each MCP "
            "client sends its own mcp:read token as 'Authorization: Bearer'; the "
            f"server holds none and ignores {ENV_API_TOKEN}. shared (the only mode "
            f"for stdio): every call uses {ENV_API_TOKEN}; on http/sse it is "
            "refused unless --host is a loopback address."
        ),
    )
    return parser


def _resolve_auth(transport: str, requested: str | None, host: str) -> AuthMode:
    """Pick the auth mode, refusing the combinations that would share a credential.

    Raises:
        ConfigError: per-client on stdio (no HTTP request carries a client token),
            or shared on a network transport bound beyond loopback — anyone who
            can reach that port would act as the token owner (#3464).
    """
    if transport == "stdio":
        if requested == "per-client":
            raise ConfigError("--auth per-client needs --transport http or sse.")
        return "shared"
    if requested == "shared":
        if not _is_loopback_host(host.strip("[]")):
            raise ConfigError(
                f"--auth shared with --host {host} would let anyone who can reach the "
                f"port act as the owner of {ENV_API_TOKEN}. Bind to 127.0.0.1, or use "
                "--auth per-client so each client authenticates with its own token."
            )
        return "shared"
    return "per-client"


def main(argv: list[str] | None = None) -> int:
    """Parse arguments, build the server, and run the chosen transport.

    Returns a process exit code: ``0`` on a clean shutdown, ``2`` on a
    configuration error (so a misconfigured client gets an actionable message on
    stderr rather than a traceback). Authentication is verified by the server
    lifespan at startup.
    """
    args = _build_parser().parse_args(argv)

    try:
        auth = _resolve_auth(args.transport, args.auth, args.host)
        settings = Settings.from_env(server_token=auth == "shared")
    except ConfigError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return 2
    if auth == "per-client" and (os.environ.get(ENV_API_TOKEN) or "").strip():
        print(
            f"Note: {ENV_API_TOKEN} is ignored in per-client mode; each client "
            "authenticates with its own token.",
            file=sys.stderr,
        )

    try:
        env_hosts = parse_allowed_hosts(os.environ.get(ENV_ALLOWED_HOSTS))
    except ValueError as exc:
        print(f"Configuration error: {ENV_ALLOWED_HOSTS}: {exc}", file=sys.stderr)
        return 2
    # dict.fromkeys: de-duplicate while keeping env-then-flag order.
    allowed_hosts = list(dict.fromkeys([*env_hosts, *args.allowed_host]))
    client = TruePPMClient(settings)
    server = build_server(
        client,
        host=args.host,
        port=args.port,
        allowed_hosts=allowed_hosts,
        auth=auth,
        issuer_url=settings.api_base_url.removesuffix(DEFAULT_API_PATH),
        # Each HTTP/SSE connection is its own session; only stdio's ends the process.
        close_client=args.transport == "stdio",
    )
    server.run(transport=_TRANSPORTS[args.transport])
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
