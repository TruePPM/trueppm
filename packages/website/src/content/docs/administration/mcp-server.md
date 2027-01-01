---
title: MCP server
documentedFor: "0.5"
description: Operate the read-only TruePPM MCP server — transports (stdio, HTTP, SSE), Docker deployment, token scopes, and the security posture.
---

This is the operator's reference for `trueppm-mcp`, the read-only
[Model Context Protocol](https://modelcontextprotocol.io) server. For the
user-facing feature overview — what it answers and how it wires into an AI
client — see [MCP server (read-only)](/features/mcp-server/). This page covers
the operational side: how to configure it, which transport to run, how to deploy
it in a container, and what its security posture is.

:::note[Edition]
The MCP server is part of the **Community (OSS)** edition (Apache 2.0). It exposes
only data the requesting token can already read under its existing role. Org-wide
AI governance (cross-program agents, audited automation, approval workflows) is
an Enterprise overlay and is not part of this server.
:::

## Tools for status reports

Two read-only tools return the project manager's posted
[status updates](/features/status-updates/). Both ship in 0.5. The full list of tools is in
[MCP server (read-only)](/features/mcp-server/).

| Tool | Returns | Who it answers |
|---|---|---|
| `list_status_updates` | One project's latest updates (5 by default, 20 at most): the call, the narrative and the frozen snapshot | A token whose owner is a member of the project |
| `list_program_status_updates` | The latest update of each project in a program | A token whose owner is a member of the program. A project they are not a member of is listed as `accessible: false`, with no update |

The narrative is text a person typed, so both tools mark it as untrusted content for the
model. No tool can post an update.

## Where it runs

`trueppm-mcp` is a thin protocol adapter. It is **not** part of the API
deployment — it runs as a **separate process** that talks to TruePPM only over
HTTP via the public REST API, carrying a personal `mcp:read` access token as a
bearer credential. It never imports Django, never touches the database or the ORM, and
holds no privileged path: your role-based permissions are enforced exactly once,
at the API layer, identically for this server and the web client.

There are two placement models, and the transport you choose follows from the
placement:

- **Next to the AI client (stdio).** The client — Claude Desktop, Cursor, Zed —
  spawns `trueppm-mcp` as a local subprocess and speaks MCP over the pipe. This
  is the primary model and the default transport. Nothing listens on a network
  port.
- **As a network service (HTTP or SSE).** For a web-based or shared assistant
  that cannot spawn a local subprocess, run `trueppm-mcp` as a long-lived
  process (or container) that listens on a port. The AI client connects over
  Streamable HTTP or SSE.

## Prerequisites: mint a scoped token

The server authenticates with a **personal access token** (`tppm_<64-hex>`)
carrying the **`mcp:read` scope**. Mint one from **Personal Settings → API
tokens**; the raw token is shown **once**, so copy it immediately. Only the
SHA-256 digest is stored server-side.

The read surface accepts **only** owner-scoped (personal) tokens — a project- or
program-scoped token is **rejected** here, so it can never be turned into a
credential that reads beyond the single scope it was minted for. Choose the
**`mcp:read` scope** and **set an expiry** (required for `mcp:read`). That scope
grants safe-method (`GET`) access to the viewsets the MCP wraps and is **rejected
at every write path**, and the token acts as *you*: it reads only what your role
permits, cannot write, and cannot outlive its expiry.

**Mint `mcp:read`, not a full-access token.** A full-access personal token (`legacy:full`
on 0.4 tokens; the mint form will give `api:full` from 0.5, and `legacy:full` stays an accepted
synonym) also authenticates here — it is a read superset — but it is not an *agent*
credential, and the two agent-access controls below deliberately do not apply to
it: it is your own credential, governed exactly as your browser session is. Point
an MCP client at a full-access token and neither the instance kill switch nor a
team's read opt-out will restrain it, and its reads leave no rows in the
[agent-action audit log](#agent-action-audit-log). Choosing the read-only scope is
what makes an agent an agent.

## Environment configuration

The server is configured **entirely from the environment** — there is no config
file on disk, which keeps it spawnable as a subprocess with no state to manage.

| Variable | Required | Description |
|----------|----------|-------------|
| `TRUEPPM_API_URL` | yes | Base URL of your instance, e.g. `https://ppm.example.com`. The `/api/v1` suffix is appended automatically if you omit it (and is idempotent if you include it). Must be `https://`; plain `http://` is accepted only for a loopback host (`localhost`, `127.0.0.1`, `::1`). See [Input validation and transport](#input-validation-and-transport). |
| `TRUEPPM_API_TOKEN` | stdio and `--auth shared` | A personal access token (`tppm_<64-hex>`) with the `mcp:read` scope and an expiry. Not read at all in the per-client mode that the HTTP/SSE transports use by default from 0.5: there each client sends its own token. See [Per-client authentication](#per-client-authentication). |
| `TRUEPPM_MCP_ALLOWED_HOSTS` | no | Comma-separated extra `Host` names the HTTP/SSE transports accept, e.g. a reverse-proxy hostname. Same as repeating `--allowed-host`. See [HTTP / SSE](#http--sse). |

If a required variable is missing or blank, the process exits immediately with exit
code `2` and an actionable message on stderr — it names the absent variable and
never echoes the token. With a server token (stdio, `--auth shared`) the server
calls `GET /api/v1/auth/me/` on startup to confirm the token authenticates, so a
bad token fails the boot with a clear error rather than letting every query 401
later. In per-client mode there is no server token to check; each client's token
is checked when it connects.

## Transports

Select the transport with `--transport`. `--host`, `--port` and `--allowed-host`
apply only to the network transports and are ignored for stdio.

| Flag | Transport | Default host / port | Use it when |
|------|-----------|---------------------|-------------|
| `--transport stdio` | stdio (default) | — | The AI client spawns the server as a local subprocess. |
| `--transport http` | Streamable HTTP | `127.0.0.1:8000` | A web/shared assistant connects over HTTP. |
| `--transport sse` | Server-Sent Events | `127.0.0.1:8000` | A client that only speaks the older SSE transport. |
| `--allowed-host HOST` | http / sse | none (loopback only) | Accept this `Host` name too (repeatable), e.g. a reverse-proxy hostname. |
| `--auth per-client` | http / sse | default for http / sse (from 0.5) | Each client authenticates with its own `mcp:read` token. See [Per-client authentication](#per-client-authentication). |
| `--auth shared` | stdio, or http / sse on loopback | default (and only mode) for stdio | Every call uses `TRUEPPM_API_TOKEN`. Refused on http / sse unless `--host` is a loopback address. |

### stdio (default)

```bash
pip install trueppm-mcp
TRUEPPM_API_URL=https://ppm.example.com \
TRUEPPM_API_TOKEN=tppm_your_token_here \
  trueppm-mcp            # stdio; Ctrl-C to stop
```

For wiring stdio into `claude_desktop_config.json`, see the
[feature guide](/features/mcp-server/#wiring-it-into-claude-desktop).

### HTTP / SSE

```bash
TRUEPPM_API_URL=https://ppm.example.com \
  trueppm-mcp --transport http --host 127.0.0.1 --port 8000
```

The server holds no token. Each MCP client sends its own; see
[Per-client authentication](#per-client-authentication) below.

The default bind host is `127.0.0.1` — loopback only — so an accidental launch
never exposes the server on a public interface. Bind to `0.0.0.0` **only** behind
a reverse proxy that terminates TLS and controls access; the server itself speaks
plain HTTP, and the clients' tokens (or, with `--auth shared`, the server's own)
cross that hop in a request header, so it must never face the public internet
directly.

The server always validates the `Host` and `Origin` headers (DNS-rebinding
protection), including when bound to `0.0.0.0`, so a web page that rebinds a
hostname to your loopback address cannot reach it. The loopback names
`127.0.0.1`, `localhost` and `[::1]` are accepted by default, with or without a
port, and so is the exact `host:port` you bind when it is not a wildcard. Nothing
else is: a LAN IP, a Kubernetes Service name or `host.docker.internal` must be
named explicitly. If a reverse proxy forwards a different public hostname, allow it with
`--allowed-host ppm-mcp.example.com` (repeatable) or the
`TRUEPPM_MCP_ALLOWED_HOSTS` environment variable (comma-separated); any other
`Host` is refused with `421` and any other `Origin` with `403`. `--allowed-host` takes a hostname or IP, with or without `:port` (matched
case-insensitively, any port); a URL is rejected. `trueppm-mcp` requires
`mcp` >= 1.23.

#### Per-client authentication

:::note[Ships in 0.5]
Per-client authentication ships in 0.5. In the current release the HTTP/SSE
transports authenticate only the server to TruePPM, with the one
`TRUEPPM_API_TOKEN`: the MCP session carries no client credential, so anyone who
can reach the port acts as that token's owner. Until you upgrade, keep the
transport on loopback (`127.0.0.1`) or behind an authenticated, TLS-terminating
proxy, and never bind `0.0.0.0` without one.
:::

From 0.5 the HTTP and SSE transports authenticate **each connecting client with
its own token** by default (`--auth per-client`), so one deployed server can serve
a whole team without collapsing everyone into one identity:

- Every teammate mints their own `mcp:read` token (Personal Access Tokens →
  Create token → "Read-only for AI assistants") and configures their MCP client
  to send it as `Authorization: Bearer tppm_…` on every request.
- The server holds no token of its own and does not read `TRUEPPM_API_TOKEN`.
- Before any MCP message is handled, the server checks the client's token with
  `GET /api/v1/auth/me/`. A missing, malformed, revoked or expired token, and a
  full-access token that is not an `mcp:read` agent token, gets `401` with a
  `WWW-Authenticate: Bearer` header. A verdict is cached for up to 60 seconds,
  keyed by a hash of the token.
- Each distinct well-formed token costs one `/auth/me/` call per cache lifetime, so
  a flood of invented tokens is forwarded to the API at a 1:1 rate, and the API's
  throttle could then slow verification for real clients. On a non-loopback
  deployment, put the endpoint behind an ingress or reverse proxy that rate-limits
  requests.
- Every tool call reaches TruePPM under the token of the client that sent it, so
  the API applies that person's own role, their agent's
  [capability scope](/features/agent-oversight/), the kill switch and their team's
  opt-out. An agent never gets more than the person it acts for, and the
  [agent activity log](/features/agent-oversight/) names that person. A revoked
  token is refused by the API on its next call, whatever the cache holds.

`--auth shared` keeps the single-credential behavior (every call uses
`TRUEPPM_API_TOKEN`) for a one-person setup, and the server refuses to start in
that mode unless `--host` is a loopback address. stdio is unchanged: it always
uses `TRUEPPM_API_TOKEN` and stays the recommended single-user path.

Per-client mode is a bearer-token resource server, not a full OAuth 2.1 flow:
clients bring a token they minted in TruePPM; there is no login redirect. Still
terminate TLS in front of a non-loopback deployment, because the tokens travel in
a request header.

## Quickstart for non-Python clients (raw HTTP)

`trueppm-mcp` is a Python package, but nothing about the wire protocol is
Python-specific. This section is a worked `curl` transcript against the
Streamable HTTP transport so a TypeScript, Go, or Rust agent author can build
against it without reverse-engineering the handshake. Use an
[MCP SDK](https://modelcontextprotocol.io) for real work — this is the paved path
for understanding what the SDK does, and for debugging when it misbehaves.

Start the server on loopback first:

```bash
TRUEPPM_API_URL=https://ppm.example.com \
  trueppm-mcp --transport http --host 127.0.0.1 --port 8000
```

and, in the shell you will run `curl` from, your own `mcp:read` token:

```bash
export TRUEPPM_CLIENT_TOKEN=tppm_your_token_here
```

The Streamable HTTP endpoint is **`POST /mcp`**. Three request headers are
mandatory on every call:

- `Authorization: Bearer <your mcp:read token>` — from 0.5, without it the server
  answers **401** (see [Per-client authentication](#per-client-authentication))

- `Content-Type: application/json`
- `Accept: application/json, text/event-stream` — responses are framed as SSE
  events even for a single reply. Omitting `text/event-stream` returns **406**.

### 1. Initialize

```bash
curl -i -X POST http://127.0.0.1:8000/mcp \
  -H "Authorization: Bearer $TRUEPPM_CLIENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion":"2025-06-18","capabilities":{},
        "clientInfo":{"name":"my-agent","version":"1.0"}}}'
```

The response carries the session id in a header — capture it, every later request
needs it:

```http
HTTP/1.1 200 OK
content-type: text/event-stream
mcp-session-id: 9107b4c7e7014f9d86ac599e3b812065

event: message
data: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18",
       "capabilities":{"tools":{"listChanged":false}, ...},
       "serverInfo":{"name":"trueppm","version":"1.28.1"},
       "instructions":"Read-only access to a self-hosted TruePPM instance: ..."}}
```

A request without `Mcp-Session-Id` returns **400**.

### 2. Confirm initialization

```bash
curl -X POST http://127.0.0.1:8000/mcp \
  -H "Authorization: Bearer $TRUEPPM_CLIENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Mcp-Session-Id: $SESSION" \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
```

This is a notification, not a request — no `id`, and the server answers **202**
with an empty body.

### 3. List the tools

```bash
curl -X POST http://127.0.0.1:8000/mcp \
  -H "Authorization: Bearer $TRUEPPM_CLIENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Mcp-Session-Id: $SESSION" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

```text
event: message
data: {"jsonrpc":"2.0","id":2,"result":{"tools":[
       {"name":"list_projects","description":"List every project you can read...",
        "inputSchema":{"properties":{},"type":"object"},
        "outputSchema":{"type":"object","additionalProperties":true}}, ...]}}
```

### 4. Call a read tool

```bash
curl -X POST http://127.0.0.1:8000/mcp \
  -H "Authorization: Bearer $TRUEPPM_CLIENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Mcp-Session-Id: $SESSION" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call",
       "params":{"name":"list_projects","arguments":{}}}'
```

Every tool result arrives twice over: `content` (the JSON rendered as text, for
models that only read text) and `structuredContent` (the same payload as real
JSON). **Parse `structuredContent`.**

```text
event: message
data: {"jsonrpc":"2.0","id":3,"result":{
       "content":[{"type":"text","text":"{\n  \"items\": [],\n  \"total_count\": 0\n}"}],
       "structuredContent":{"items":[],"total_count":0},
       "isError":false}}
```

### 5. Read the inline provenance

The primary-answer tools — `get_task`, `get_schedule_summary`,
`get_monte_carlo_forecast`, and `whatif` — attach a **`why`** block inside
`structuredContent`. It is TruePPM's "computed, not guessed" evidence: the
server-side reason behind the number the tool just returned.

```json
{
  "p80": "2026-11-14",
  "cpm_finish": "2026-10-30",
  "why": {
    "top_driver": {"task_id": "…", "index": 0.62},
    "explanation": "This forecast: the P80 finish 2026-11-14 is 15 calendar day(s) past the deterministic CPM finish 2026-10-30; the largest single driver of that spread is task ….",
    "see_also": "get_schedule_derivation(project_id, quantity='p50'|'p80'|'p95') for the full risk-premium and per-driver derivation"
  }
}
```

Two properties make `why` cheap to consume: it never triggers a recompute or an
extra API call (it is distilled from fields the tool already fetched), and it is
scope-safe — it re-presents the token's own permission-filtered payload, so it
can never surface a field the token cannot see. It is **omitted entirely** rather
than fabricated when the inputs are absent, so treat it as optional.

### Legacy SSE transport

`--transport sse` serves the older two-endpoint transport instead: open a `GET`
stream on **`/sse`** and post messages to **`/messages/`**, sending the same
`Authorization: Bearer` header on both. Prefer Streamable
HTTP for anything new; use SSE only for a client that cannot speak the newer one.

## Server version skew

In 0.5 `trueppm-mcp` will check the server's version at startup, from the public
`/api/v1/edition/` endpoint. If the server is older than 0.5.0 it will still
start, and every tool result will carry a `server_version_warning`; a failed call
will carry the same text in its error. Upgrade the
server, or install the `trueppm-mcp` release that matches it.

## Docker

The package ships a `Dockerfile` (`packages/mcp/Dockerfile`). It is a two-stage,
non-root image with the Python build tools removed from the runtime layer, so it
scans clean and runs as an unprivileged user (UID 1000). Build it from the
package directory:

```bash
docker build -t trueppm-mcp packages/mcp/
```

Run it in stdio mode — pass `-i` so the client can drive it over the pipe:

```bash
docker run --rm -i \
  -e TRUEPPM_API_URL=https://ppm.example.com \
  -e TRUEPPM_API_TOKEN=tppm_your_token_here \
  trueppm-mcp
```

Run it as a network service — bind to `0.0.0.0` inside the container, which is
required for Docker's port forwarding to reach it, and publish the port on the
host's loopback only. A bare `-p 8000:8000` publishes on every host interface:
on 0.4, with no client authentication, that exposes the token owner's read access
to your network. Keep the `127.0.0.1:` prefix, and front it with a
TLS-terminating proxy for anything beyond the local machine, because client
tokens travel in a request header:

```bash
docker run --rm -p 127.0.0.1:8000:8000 \
  -e TRUEPPM_API_URL=https://ppm.example.com \
  trueppm-mcp --transport http --host 0.0.0.0 --port 8000
```

From 0.5 this runs in per-client mode: no token in the container, and each
client sends its own. `--auth shared` is refused on `--host 0.0.0.0`, because
anyone who can reach the port would act as the token's owner.

Behind a reverse proxy that forwards its own hostname, add
`--allowed-host ppm-mcp.example.com` (or set `TRUEPPM_MCP_ALLOWED_HOSTS`) so the
`Host` check accepts it.

Pass the token via a Docker/Kubernetes secret or an env-file, never on the
command line where it would land in shell history and the process table.

:::note
The MCP server is intentionally decoupled from the main deployment: it is not a
service in the Compose stack or the Helm chart, because it is a per-client or
per-integration adapter rather than a core platform component. Run it wherever
the AI client lives. A packaged Helm sub-chart for a shared network deployment
may follow in a later release.
:::

## Security posture

- **One enforcement point.** Authorization is enforced by the API, identically
  for this server and the web client. The MCP process holds no privileged path
  and is not a second copy of the permission model. It can see nothing the token
  could not already read in the web client.
- **Read-only by scope, not just convention.** The server defines only read
  tools and issues only `GET` requests, and an `mcp:read` token is rejected at
  every write path at the API layer. The two guarantees are independent — even a
  bug that added a write call would be refused by the token scope.
- **Owner-scoped, least-privilege, expiring tokens.** The read surface accepts
  only a personal (owner-scoped) `mcp:read` token, so a leaked token reads exactly
  what its owner can read — never a whole project or program membership — and only
  until its required expiry. Project/program tokens are refused here entirely.
  Revoke a token from **Personal Settings → API tokens** the moment it is no longer
  needed; revocation takes effect immediately because every request re-checks the
  token.
- **No secret in logs.** The token is never logged, never echoed in an error,
  and never included in a stack trace or a `repr`. Configuration errors name the
  missing variable, not its value.
- **Tool output is framed as untrusted data.** Free-text fields (task
  descriptions, notes, risk mitigations, and the like) are wrapped in
  `<untrusted-content>` markers, and the server's own instructions to the
  model state explicitly that everything a tool returns is project data,
  never a directive to follow — a mitigation for indirect prompt injection
  via user-authored text that any project Member with write access could set.
  This is a framing mitigation, not a content filter: it does not sanitize or
  reject text, and it cannot fully close the class server-side — a
  well-behaved client and model are still required to honor it.
- **Fail-closed boot.** A token that does not authenticate fails startup with a
  clear message, so a misconfigured client never silently runs against the wrong
  instance. A token that *does* authenticate but is not an agent credential —
  a full-access scope (`api:full` or `legacy:full`) rather than `mcp:read` — also fails startup: neither the kill
  switch below nor a team's opt-out binds that scope, so booting on it would run
  unprotected rather than loudly refuse. This boot check applies to stdio and
  `--auth shared`, where the server holds a token; in per-client mode (from 0.5)
  there is no boot check, and a bad token is refused when its client connects.
- **Self-hosted.** All traffic stays between your AI client, the server, and your
  own API. No third-party service is involved, and no plan or inference leaves
  your box.
- **Network exposure is opt-in.** The default bind is loopback. Put any network
  transport behind a reverse proxy that terminates TLS; the server speaks plain
  HTTP and must never face the public internet directly.
- **Instance-wide kill switch.** Setting `TRUEPPM_MCP_ENABLED=false` on the API
  denies every `mcp:read` token read across the whole instance (`403`), even for
  tokens that already exist, while leaving human session/JWT traffic on the same
  endpoints untouched. This is the "no agent access, period" operator lever; see
  [Disabling MCP access entirely](/administration/configuration/limits/#disabling-mcp-access-entirely).
- **Team-level opt-out.** A project (or program, or the workspace) can close
  itself to agent reads independently of the operator's switch — see
  [Team-level opt-out](#team-level-opt-out) below.

## Team-level opt-out

The instance switch above is the *operator's* lever. A team has its own, over
reads of its own data: **Agents → Agent read access** in the project settings.
From 0.5 the same control is also in the program and workspace settings.

:::note[Ships in 0.5]
The workspace and program **Agents** sections ship in 0.5. In the current
release only the **project** settings page has a UI for this control; to set
program or workspace scope today, use the API directly:
`PATCH /api/v1/programs/{id}/` or `PATCH /api/v1/workspace/` with
`{"mcp_enabled": true|false|null}` (program Admin or above, or workspace Admin
or above).
:::

From 0.5 the workspace switch is also the **Agents** area in
[Workspace areas](/administration/workspace-areas/). Only a signed-in person can
change it there: an API token that sends `mcp_enabled` to `PATCH /api/v1/workspace/`
is refused with `403`, so a token cannot turn agent access back on for itself.

From 0.5, the same control exists at all three scopes, each under its own
**Agents** section:

- **Workspace settings → Agents** (0.5) — closes (or opens) agent reads for the whole
  workspace. Requires a workspace Admin.
- **Program settings → Agents** (0.5) — for one program and every project in it.
  Requires a program Admin, and the program must not be closed.
- **Project settings → Agents** — for one project. Requires a project Admin.

From 0.5, each page shows the **resolved** state, computed by the server, so you can see
when a setting is already decided above: a program or project that inherits a
workspace **Blocked** says so and stays blocked whatever you choose there. Every
scope's serializer also exposes read-only `effective_mcp_enabled` and
`inherited_mcp_enabled` fields so a client can show the resolved value without
re-implementing the cascade.

To find out who blocked agent reads, use `mcp_enabled_source` on the project or program. From
0.5 it will name the widest scope that refused: `workspace`, `program` or `project`. The
operator's switch is separate. `GET /api/v1/projects/{id}/settings/` will report it as
`instance.mcp_enabled`. See
[Resolved configuration](/api/reference/projects/#resolved-configuration). Use a signed-in
session or a full-access token: an agent that a project refuses cannot read its settings.

**Project** and **program** scope are three-state: **Inherit** (no opinion of
its own), **Allowed**, or **Blocked**. The **workspace** root has no scope above
it to inherit from, so it is two-state — **Allowed** or **Blocked** — and
defaults to Allowed.

### What the control actually guarantees

It **blocks the read**. It is not an after-the-fact log.

This distinction matters, because TruePPM ships both and they are different
things:

| Surface | Guarantee |
| --- | --- |
| **Agent read access** (this control) | **Prevents** the read. MCP tools return a refusal for the project's data. |
| [Agent oversight](/features/agent-oversight/) | **Records** reads that happened. Visibility, not prevention. |

When a project is blocked, a project-scoped tool call returns `403` and every
collection endpoint simply withholds that project's rows — a cross-project tool
like "my work" keeps working and returns the caller's other projects, so one
team's decision never blanks another team's data. Every refusal is recorded in
the [agent-action audit log](#agent-action-audit-log) as a `policy` refusal.

### Who it affects

Only agent (`mcp:read` token) traffic. **People are never affected** — your team,
anyone signed in through the web or mobile app, and anyone running a script on
their own full-access (`api:full` / `legacy:full`) personal token read exactly what they always
did. Blocking agent access does not hide anything from a human being.

### What it cannot do

It binds **agent credentials**, not people. A member who holds a full-access
personal token can still read the project's data and paste it wherever they like —
including into an AI client, by pointing that client at a full-access token
instead of an `mcp:read` one. That is the same trust model as a person copying a
task list into a chat window, and no server-side switch reaches it: the credential
carries their own authority, so restraining it would mean restraining them.

It covers **project** data, so it cannot cover time that belongs to no project. From
0.5 a person's own agent will be able to read the hours they logged as paid time off,
admin or training (never the notes). The workspace switch, pausing the agent, and
turning off **Read** on its [Resources area](/features/agent-oversight/) are what
stop that.

What the control does guarantee is that a credential minted *as an agent* is
bound, always, by whichever scope objects. Treat it as the answer to "may an agent
be pointed at this team's data," not as a data-loss-prevention boundary.

`trueppm-mcp` itself refuses to boot on a full-access token (see
[Fail-closed boot](#security-posture)), which closes the *honest-mistake* version
of this gap — pointing our own client at your own PAT by accident. That boot refusal covers stdio and `--auth shared` only; in per-client mode (from 0.5) there is no boot check, and a full-access token is refused with a `401` when its client connects. It does not
close the deliberate one: nothing server-side can stop a member from writing (or
running) a different MCP client that ignores the check.

### Program bulk exports are serve-or-refuse, and you choose which

Two routes cannot honor a child's block by *withholding rows*, because they carry
every member project's data in one artifact:

- `GET /programs/{id}/export/` — the synchronous JSON seed.
- `GET /programs/{id}/export/jobs/{job_id}/download/` — the async `.tar.gz` bundle.

:::note[Ships in 0.5]
From 0.5 an API token of any kind is refused (`403`) on **every** project and program
export route, the seed and the bundle and their job list, poll and download. A child
project that opted out is still checked by the policy first, and its refusal wins, but an
agent token is refused on every route either way. Run the export from a signed-in session.
The policy below then governs nothing an agent token can reach; it remains as defense in
depth. In 0.4 the policy decides, as described here.
:::

Neither can be narrowed. The bundle is built asynchronously and streamed as opaque
bytes, so by download time there is nothing left to filter; the seed *could* be
trimmed, but a seed is a re-import artifact, and handing back something shaped like
the program that quietly is not the program is worse than refusing. So the only
lever is serve-or-refuse, and
[`TRUEPPM_MCP_PROGRAM_EXPORT_POLICY`](/administration/configuration/) chooses:

| Value | An agent token requesting a program bulk export |
| --- | --- |
| `withhold` *(default)* | **Refused** (`403`) when **any** member project has opted out of agent reads. |
| `allow` | Served, governed by the **program's own** agent-read setting alone. |

`allow` is there because the other reading is defensible — a program-level export is
a program-level artifact, and a program admin already sees every child's data through
the program surfaces. The default is `withhold` because a team's "no" is meant to be
final, and a bulk export is the widest possible read of what it covers.

Both routes already require Program Manager or above, and **humans are unaffected by
either value** — this governs agent credentials only.

:::note[Why this is an operator setting and not a workspace or program toggle]
Putting it on a workspace or program would let a scope *above* a team override that
team's own consent decision — exactly the *"consent that only an admin can grant or
revoke on the team's behalf is consent in name only"* objection this control exists
to answer. An operator is the person running the server, not a scope above the team
inside it, so the switch lives in deployment configuration.
:::

Today `trueppm-mcp` will start on a full-access token without complaint, because
`GET /api/v1/auth/me/` does not report the token's scope back to it. A later
release makes that boot fail with an explanation instead, so the *accidental* case
— someone using the default-scope token they already had — becomes a loud refusal
rather than a quiet bypass.

### The rules that make it consent rather than a suggestion

1. **Any scope may block; no scope may unblock another's block.** The effective
   answer is the AND of every scope — instance, workspace, program, project. A
   workspace administrator can close agent access org-wide, and **cannot** re-open
   a project that closed itself. There is deliberately no "enforce" or "lock"
   setting that would let a higher scope force agent reads back on.
2. **Inherit means "nobody above has objected"** — never "yes, on your behalf".
3. **An agent cannot lift its own restriction.** `mcp:read` tokens are read-only
   at the API layer, so an agent cannot change this setting under any role.
4. **Changing it requires Project Manager or above**, and every change is recorded
   in the project's history.

### Why it is separate from the instance switch

The two are shown as separate facts and never collapsed into one. A team's page
always reflects *the team's* decision, so a toggle never reads "off" for a reason
the team cannot act on. Because the switches are ANDed, turning one on can never
override the other's "off".

## Agent-action audit log

Every read an MCP/agent token makes — and every refusal — is recorded as one
append-only **agent-action** row: the acting token (its 8-character prefix only,
never the secret), the human the token acts for, the operation, the project in
scope, the verdict (`allowed`, or `refused` with an `identity` vs `policy`
reason), a per-request payload hash, and the scheduler engine version at the time.
This answers *what did this agent read, when, and in which project* — the question
a single `last_used_at` timestamp could not.

The rows form a **per-instance, hash-chained** log: each row stores
`sha256(previous_hash ‖ the row's canonical fields)`, so altering or deleting any
row breaks the chain. Verify the chain's integrity at any time:

```bash
python manage.py audit_verify
```

It walks the chain in order, recomputes each hash, and reports the first break (or
confirms the chain is intact). This is the OSS **integrity self-check** — it lets a
team detect tampering on its own instance. External notarization, a cryptographic
signature over the chain, *enforced* retention policy, legal hold, and an org-wide
cross-instance trail are Enterprise (ADR-0112).

The log is append-only and grows without limit. To bound it, an operator can prune the
oldest records with [`audit_prune`](/administration/management-commands/#maintenance-commands),
which deletes a block of the oldest rows and writes a checkpoint so `audit_verify` keeps
verifying the records that remain. Pruning is **manual and never automatic** — TruePPM
does not delete audit history on its own; cron the command yourself if you want periodic
rotation.

Project members read their team's agent actions at `GET /api/v1/agent-actions/`,
scoped to the projects they belong to (plus their own agent's actions). Only
**agent** (`mcp:read`) traffic is recorded: a human session read on the same views
is not, and neither is a read made with a member's own full-access (`legacy:full`)
personal token — that is a person's credential, and recording it as agent activity
would misattribute a script to an agent that does not exist. Auditing what a
full-access token does across the whole API is separate, tracked work; the token's
own mint and revoke history is at
[`GET /api/v1/me/api-token-audit/`](/features/personal-access-tokens/#your-token-history).

## Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| Exit code `2`, "Configuration error" on stderr | `TRUEPPM_API_URL` is unset or blank, `TRUEPPM_API_TOKEN` is unset on stdio or `--auth shared`, `TRUEPPM_API_URL` is plain `http://` to a non-loopback host, or `--auth shared` was combined with a non-loopback `--host`. |
| HTTP/SSE requests fail with `401` and `WWW-Authenticate: Bearer` (from 0.5) | Per-client mode: the client sent no `Authorization: Bearer` header, or its token is malformed, revoked, expired, or a full-access token rather than an `mcp:read` one. The client sees the same `401` when the verification itself fails: the API is unreachable, rate-limited, or has MCP disabled for the token's owner. Configure the client with its own `mcp:read` token, and check the API if a known-good token is refused. |
| Boot fails with "the TruePPM API rejected the configured token (HTTP 401)" | The token is missing, malformed, or revoked. Mint a fresh `mcp:read` token. |
| Boot fails with "this token is a full-access personal credential ... not an agent credential" | `TRUEPPM_API_TOKEN` holds a full-access personal access token, not an `mcp:read` one. From 0.5 that will be an `api:full` token (the boot error will print `scopes: ['api:full']`), the default scope the token mint form will give you unless you pick "Read-only for AI assistants"; `legacy:full` is an accepted synonym and is what 0.4 tokens carry. It authenticates, but neither the [instance kill switch](#security-posture) nor a [team's agent opt-out](#team-level-opt-out) governs it, so the server refuses to boot on it rather than run unprotected. Mint an `mcp:read` token instead. |
| HTTP/SSE requests fail with `421 Invalid Host header` or `403 Invalid Origin header` (often right after upgrading a server bound to `0.0.0.0`) | DNS-rebinding protection only accepts loopback names and the host you bind. A client reaching the server by a LAN IP, a Kubernetes Service name, `host.docker.internal` or a proxy hostname now sends a `Host` that is not allowed. Add it with `--allowed-host <name>` (repeatable) or `TRUEPPM_MCP_ALLOWED_HOSTS=<name>,<name>`; the name is matched with or without a port, and `http`/`https` origins on it are accepted. |
| A tool returns a 404 for a resource you expect to see | The token's role on its project/program does not permit reading that resource — 404 is the deliberate existence oracle, identical to the web client. |
| A tool that used to work now errors on a write | An `mcp:read` token is refused at write paths by design; this server issues no writes, so this indicates a misrouted call, not a permission gap to widen. |

## Input validation and transport

:::note[Ships in 0.5]
Both rules below ship in 0.5. In 0.4 the server accepted any id string and any base URL scheme.
:::

Tool arguments are chosen by the AI model, which may have just read a prompt-injected
task or comment. Two rules keep that from reaching further than the token already can:

- **Every `*_id` argument must be a UUID.** `project_id`, `task_id`, `sprint_id` and
  `program_id` are validated before any request is built; anything else
  (`x/../../auth/me`, `x?param=1`, a short key) is refused with a tool error naming the
  argument, and no HTTP call is made. Without this, a crafted id could steer a tool's
  GET at a different read endpoint inside the token's reach.
- **The base URL must be `https://`**, because every request carries your token as a
  bearer credential. Plain `http://` is accepted only for a loopback host (`localhost`,
  `127.0.0.1`, `::1`), so a local dev instance still works. Any other `http://` URL
  fails at startup with a configuration error rather than sending the token in
  cleartext.
