# ADR-1722: Read-only project- and program-scoped API tokens (`api:read`)

## Status

Accepted (2026-12-27)

## Context

P3M layer: project and program (OSS). Nothing here crosses the Enterprise boundary: one
team hands one credential to its own dashboard. Organization-wide token policy would be
Enterprise.

A token could be bound to one project, or be read-only, but not both (#3604):

| Token | Bound to one project or program | Read-only |
|---|---|---|
| Personal, `api:full` | no | no |
| Personal, `mcp:read` | no | yes |
| Project or program, `api:full` | yes | no |
| Project or program, `webhooks:manage` (ADR-1536) | yes | no |

So a team that wants a status dashboard for one project hands out either a credential that
can write tasks, or one that reads everything its owner can.

The MCP surface refuses project and program tokens by type (`TokenIsOwnerScoped`, #1712),
because such a token resolves `request.user` to its minter and would otherwise read every
project the minter can. That guard is right and stays as it is.

## Decision

Add the scope `api:read`, mintable on a project or program token only.

1. **Refused by default.** `ProjectApiTokenAuthentication.admits_api_read` is `False`, so a
   view that does not know the scope answers 401. A view opts in with `ApiReadTokenMixin`.
   A ViewSet must also name the actions it admits, so a GET `@action` added later stays
   refused.
2. **Bound to the URL.** `ApiReadTokenAuthentication` compares the token's project or
   program with the URL's before any permission runs. A program token also reads a project
   that is currently in its program, while the minter holds a live membership of that
   program. ADR-1536 does not reach member projects; a read tier that could not would be
   of little use on a program, whose reports are per project.
3. **The minter's authority, evaluated live.** The view's own role check then runs against
   the minter. A minter who is not a member of the project being read is refused (403). A
   program token's minter who leaves the program ends the token (401, the binding in point
   2), and so does a disabled or deleted minter. It does not get the organization-asset
   carve-out of #4334. Deactivation suspends the token (401) and does not set `revoked_at`,
   so reactivating the minter restores it. To end it for good, revoke it where it was
   minted.
4. **GET and HEAD only.** A write on the token's own opted-in route is a 403 with the
   `capability_scope` refusal envelope, as it is for `mcp:read`. Everywhere else a write is
   the generic 401 `token_identity`. A POST used as a read (what-if, previews), the
   WebSocket ticket and the sync endpoints are refused in this version.
5. **Combines with no other scope**, and is a 400 on a personal token. A personal token is
   bound to no project, so it would read nothing; `mcp:read` is the personal read tier.
6. **An expiry is required, at most 365 days**, the `mcp:read` rule. `webhooks:manage`
   needs none because its misuse leaves a webhook to find. A leaked read credential leaves
   nothing, so the expiry is the one event guaranteed to end it.
7. **Existing tokens are unchanged.** On an opted-in view every other token is judged as
   `OwnerScopedApiTokenAuthentication` judged it before.

### What it reads

Project: `attention`, `burn`, `flow-metrics`, `milestones`, `forecast-snapshots`,
`monte-carlo/history` and `export/msproject.xml`. Program: `label-catalog` and
`label-tasks`. `PROJECT_READS` and `PROGRAM_READS` in
`packages/api/tests/apps/projects/test_api_read_tokens.py` pin the list.

Left out on purpose:

- **Everything on the MCP surface**: tasks, projects, sprints, risks and the project
  overview. Admitting this token there would change the #1712 guard. The cost is real:
  there is no JSON task list for this tier, only the MSPDI export.
- **`projects/<pk>/sync/`**, which returns a whole project including team-private notes.
- **`phase-gate-config`**, whose GET creates a row.
- **Program decisions**, whose linked task can sit in a project that left the program.
- **Members, stakeholders, signed file URLs, API tokens and share links**: personal data
  or credentials.

### The refusal is in the authenticator, not a permission class

Many views replace `permission_classes`, so a default permission would silently not run on
them. A view that does not use a token authenticator at all cannot admit the token either.

## Consequences

- Opting a view in is a one-line change that also has to change a pinned test list.
- **The team's agent-read opt-out (ADR-0678) does not stop this token.** That setting
  governs MCP clients, and this credential cannot reach MCP. A project Admin can revoke a
  project token, but a program token is revoked from the program.
- A minter's password reset does not revoke the token, as with bound `webhooks:manage`.
  #5285 tracks the `webhooks:manage` case, and a comment there widens it to `api:read`.
- The token is absent from the Agents page: `AgentControlGuard` does not bind it, so a
  Pause would do nothing. Revocation is the stop lever.

### Threat model (STRIDE, summary)

- **Spoofing / elevation.** The binding is checked from the route's own kwargs before any
  permission class, and authority never exceeds the minter's live role.
- **Tampering.** No unsafe method authenticates. GETs that write are excluded.
- **Information disclosure.** The main risk. Contained by the opt-in list, the binding, the
  required expiry and live membership. A wrong project and an unknown one are the same 401.
- **Repudiation.** Mint and revoke are audited, and a rejected dead token (revoked, expired,
  minter gone) leaves the same row as any other token. Successful reads and refusals of a
  live token are not logged one by one; `last_used_at` shows the token is in use.
- **Denial of service.** Each token has its own rate limit (`mcp_read`), on top of the
  view's throttles, which key on the minter.

## Alternatives considered

- **Let project tokens carry `mcp:read`.** Reopens #1712.
- **Admit every GET on a project route.** One forgotten view would be a leak; an opt-in
  fails closed.
- **A read-only flag on `api:full`.** A second axis every existing full-scope check would
  have to remember.

## References

- #3604: the gap. #1712: `TokenIsOwnerScoped`. #4584: program membership must be live.
- ADR-0112: a token never exceeds its human's role. ADR-0214: `request.user` resolution.
- ADR-1536: the bound `webhooks:manage` precedent.
