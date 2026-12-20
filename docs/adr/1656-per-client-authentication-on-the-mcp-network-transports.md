# ADR-1656: Per-client authentication on the MCP network transports

## Status

Accepted (2026-12-20), #3464. Refs #1811.

## Context

`trueppm-mcp` (ADR-0186) is a pure HTTP client of the TruePPM REST API. Its
stdio transport is spawned by one person's AI client and uses that person's
`TRUEPPM_API_TOKEN`. The HTTP and SSE transports reused the same model: one token,
configured on the server, used for every call. The MCP session carried no client
credential, so anyone who could reach the port acted as the token's owner. A team
that wanted one shared MCP endpoint had to either share one identity or run one
server per person.

Most of the identity machinery this needs already exists on the API side:

- An **agent** is an owner-scoped `ApiToken` that carries `mcp:read` and not the
  full scope (`agent_scope.is_controlled_agent`). Its owner is the principal
  (ADR-1522).
- The scope used on each agent call is the stored grant intersected with the
  principal's current ceiling (`agent_scope.effective_scope`). An agent never
  exceeds the person it acts for.
- A refused agent call is recorded on the `AgentAction` chain with an
  `identity` or `policy` reason and returned to the caller as a refusal envelope
  (ADR-0809).
- A token whose owner is deactivated stops authenticating
  (`projects/authentication.py`).

What was missing is on the MCP side: the network transports never passed a
client's own token through, so none of that applied per caller.

P3M layer: Programs and Projects. One team's MCP endpoint, used under each
member's own role.

## Decision

1. **Two modes, chosen by transport.** `--auth per-client` is the default for
   `--transport http` and `sse`. `--auth shared` (the old behavior) is the only
   mode for stdio. stdio is unchanged and stays the recommended single-user path.

2. **Per-client mode holds no credential.** The server does not read
   `TRUEPPM_API_TOKEN`. Each MCP client sends its own `mcp:read` token as
   `Authorization: Bearer`. The httpx auth hook that adds the header refuses a
   request with no caller token bound, so there is no shared token to fall back
   to, by accident or otherwise.

3. **The MCP SDK's resource-server middleware is the gate.** The server is built
   with the SDK's `AuthSettings` and a `TokenVerifier`
   (`server.ClientTokenVerifier`). `BearerAuthBackend` and `RequireAuthMiddleware`
   refuse a request with `401` and `WWW-Authenticate: Bearer` before any MCP
   message is parsed. This is the same seam a later OAuth 2.1 flow (#604) would
   use, so that work replaces the verifier, not the transport.

4. **A token is accepted only if it is an agent token.** The verifier calls
   `GET /auth/me/` with the client's token and requires `token.is_agent`, the
   same check the stdio boot makes (#2938). A full-access personal token is
   refused, because the kill switch and the team opt-out do not govern it. The
   token shape (`tppm_` + 64 hex) is checked first, so a junk header costs no
   upstream call.

5. **Every tool call runs under the token of the message that carried it.**
   `call_tool` reads the token from the HTTP request the SDK attaches to the
   request context (per message, not per session) and binds it with a context
   variable for that call. The API then applies that client's role, its agent's
   effective scope, the kill switch, the team opt-out and the refusal taxonomy,
   and records the call against that principal. The intersection rule therefore
   holds per client with no new rule on the MCP side.

6. **Verdicts are cached for 60 seconds, keyed by the token's SHA-256.** A bad or
   non-agent verdict is cached as well, so a repeated bad token costs one upstream
   call per minute. A transient failure (429, 5xx, network) is refused and not
   cached. The cache is bounded (1,024 entries, oldest evicted). A revoked token
   can pass the MCP gate for at most the cache lifetime, but the API refuses it on
   the very next tool call, because every call carries it.

7. **`--auth shared` is refused on a non-loopback bind.** A shared token on
   `0.0.0.0` is exactly the gap this ADR closes. Behind a proxy on the same host,
   bind `127.0.0.1`.

8. **The connection pool outlives sessions on the network transports.** The SDK
   enters the server lifespan once per session. On stdio that is once per
   process. On HTTP/SSE every connection is a session, and the old lifespan
   closed the shared httpx client when the first session ended, which broke every
   later client. The lifespan now closes the client only on stdio.

## Alternatives Considered

| Option | Pros | Cons |
|--------|------|------|
| Per-client pass-through of TruePPM tokens (chosen) | Reuses the API's identity, scope, intersection and audit as they are. No new credential store. Each call is attributed to a person. | Clients must be able to send a static bearer header. No login redirect. |
| MCP-server-local client keys mapped to one upstream token | Clients get short keys. | Every caller is still one identity upstream: the audit and the intersection rule see the server, not the person. Adds a credential store to a stateless package. |
| Full OAuth 2.1 + PKCE with TruePPM as authorization server | The direction the MCP ecosystem is taking. Login redirect, no copy-pasted tokens. | TruePPM has no authorization-server endpoints today. That is #604's scope, and decision 3 keeps the seam for it. |
| Keep shared mode as the network default and add per-client as opt-in | No change for existing deployments. | The unsafe mode stays the default for the deployment shape it is unsafe for. |

## Consequences

- Easier: one MCP endpoint can serve a team, and every call reaches TruePPM
  attributed to the person whose token it carries.
- Easier: #604's OAuth work replaces `ClientTokenVerifier` and keeps everything
  else.
- Harder: existing HTTP/SSE deployments that relied on the server token must give
  each client its own token, or bind loopback and pass `--auth shared`. The 0.5
  upgrade notes say so.
- Risk: each distinct well-formed token costs one `/auth/me/` call per cache
  lifetime, so a flood of invented tokens is forwarded to the API at a 1:1 rate,
  and the API's throttle could then slow verification for real clients. Put a
  non-loopback endpoint behind an ingress that rate-limits.

## Implementation Notes

- P3M layer: Programs and Projects (OSS).
- Affected packages: `mcp` (`server.py`, `client.py`, `config.py`, `cli.py`).
- Migration required: no. API changes: no. The API already authenticates every
  token per call. No new endpoint, so no role-route-matrix change.
- OSS or Enterprise: OSS (`trueppm-suite`). Org-wide agent policy, IdP-provisioned
  agent identities and centralized key rotation remain Enterprise, per #1811's
  boundary.
- #1811 status: this ADR delivers the transport half of #1811's exit criterion
  ("trueppm-mcp calls carry ... identity; audit records show human-principal
  attribution end to end") for the network transports, on the existing agent
  token. #1811's short-lived, audience-scoped delegation tokens with an
  on-behalf-of claim are not built here and stay open on #1811.

### Durable Execution

1. Broker-down behavior: N/A. No Celery dispatch; every verification and tool
   call is a synchronous HTTP request to the API.
2. Drain task: N/A.
3. Orphan window: N/A.
4. Service layer: `trueppm_mcp.server.ClientTokenVerifier`,
   `trueppm_mcp.client.caller_token`.
5. API response on best-effort dispatch: synchronous.
6. Outbox cleanup: N/A.
7. Idempotency: verification is a read. A cached verdict is reused within its
   lifetime.
8. Dead-letter / failure handling: a transient upstream failure refuses the
   request with `401` and is not cached, so the client's next request retries.
