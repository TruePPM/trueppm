# ADR-1536: Project- and program-bound `webhooks:manage` tokens

## Status

Accepted (2026-12-06)

## Context

P3M layer: project and program (OSS). Nothing here crosses the Enterprise boundary.

#2414 added a narrow `webhooks:manage` token scope so automation that registers,
rotates or tests outbound webhooks does not need a full-access token. The first slice
shipped it on **personal** tokens only: such a token authenticates on the webhook routes
alone, acts as its owner under the owner's own role (ADR-0112), never reads the delivery
log, and revoking it deactivates the webhooks it registered, repointed or re-enabled.
Minting the scope on a project or program token was refused with a `400`.

The refusal existed because a project or program token has no `owner`. The
authenticator resolves `request.user` to the token's `created_by` minter (ADR-0214), so
an unbound project token carrying `webhooks:manage` would have managed webhooks on
**every** project its minter administers: the confused-deputy shape `TokenIsOwnerScoped`
(#1712) guards on the MCP surface. A personal token is the wrong tool for "this CI job
may manage this one project's webhooks", and #2414's scope list asked for exactly that.

The only existing binding check, `IsTokenForProject`, carries a #4334 carve-out that
keeps an `api:full` task-sync token working on the minter's last recorded role, even
after the minter has been removed. That is right for an organization-owned sync
integration and wrong for a credential that can point a webhook, and therefore every
future event payload, at an arbitrary URL.

## Decision

A project- or program-scoped API token may carry `webhooks:manage` as its only scope.
It authenticates solely on the webhook routes of the exact project or program it is
bound to. Binding is enforced in `WebhookManageApiTokenAuthentication` from the URL
kwargs, before any permission runs; any mismatch is a generic 401. A program token never
reaches its member projects' project-level routes. Its authority is
`webhooks:manage ∩ the minter's live role` (ADR-0112 RC5), evaluated per request by the
unchanged webhook permission ladder, and it does not inherit the #4334 org-asset
carve-out: role loss, account disablement or a credential reset of the minter refuses
its writes, and dispatch stops its webhooks. Revoking the token from project or program
settings deactivates every webhook it registered, repointed or re-enabled, in the
revocation transaction. The delivery log stays refused. `api:full` project and program
tokens remain refused on these routes. `TokenIsOwnerScoped` (#1712) is unchanged.

Concretely:

- `WebhookViewSet.get_authenticators` constructs the authenticator with
  `bound_project_pk` / `bound_program_pk` from `self.kwargs`. A non-personal token is
  admitted only when it carries `webhooks:manage` without a full scope and exactly one of
  (its `project_id` equals the URL's `project_pk`, with no `program_pk`) or (its
  `program_id` equals the URL's `program_pk`, with no `project_pk`) holds. A malformed pk
  is a mismatch.
- `ProjectApiTokenAuthentication` extends its disabled-account guard (#2832) from
  personal tokens to `webhooks:manage`-only project and program tokens, and refuses one
  whose minter was deleted (`created_by` is null). Full-access task-sync tokens keep the
  org-asset behavior.
- `ProjectApiTokenViewSet.destroy` (inherited by the program viewset) calls
  `deactivate_webhooks_set_by_token` in the revocation transaction and records the count
  as `webhooks_deactivated` in the audit entry, as the personal revoke already did.
- The mint-time `400` is removed. The combine refusal and the `mcp:read` refusal stay. No
  expiry is required, matching the personal path.

## Consequences

- An Admin can hand a CI job a credential that manages one project's or program's
  webhooks and nothing else, revocable from that project's or program's settings, where
  the token is labeled **Webhooks only**.
- The token is not an organization asset. When its minter loses Admin, is disabled or is
  deleted, it stops working and the minter's webhooks stop dispatching
  (`_drop_webhooks_without_live_member_owner`). Re-minting under another Admin is the
  hand-over path, and the docs say so.
- A password reset refuses the token's create, repoint and re-enable writes through the
  existing credential cutoff, and its sweep deactivates every webhook the minter
  registered or edited. Revoking the token itself on reset is deferred to #5285; until
  then the token keeps its read, delete and test-ping reach.
- Project and program webhooks tokens are absent from the Agents page, like the
  personal one: `AgentControlGuard` does not bind them, so a Pause would do nothing.
  Revocation is the stop lever.

### Threat model (STRIDE, summary)

- **Spoofing / elevation.** The binding is checked before any permission class, from
  the route's own kwargs, so a token cannot borrow its minter's reach on another project,
  program, or a program's member projects. Authority never exceeds the minter's live
  session.
- **Tampering.** Repointing a webhook's URL is the durable-grant write the token exists
  for; revocation and password reset contain it. Minter role loss stops only webhooks the
  minter registered (dispatch filters on `created_by`); a webhook another Admin created
  and the token repointed keeps firing, exactly as it would under the minter's own session.
- **Information disclosure.** The delivery log stays refused (#903).
- **Repudiation.** Writes are attributed to the minter (`created_by`, `WebhookEditor`)
  and to the token (`WebhookTokenEditor`); revocation is audited with the deactivated
  count.
- **Denial of service.** No new endpoint; the existing test-ping and replay throttles
  apply.

## References

- #2414: the scope; !3415 and !3474 shipped the personal slice.
- ADR-0112: a token never exceeds its human's role.
- ADR-0214: token `request.user` resolution.
- #1712: `TokenIsOwnerScoped`.
- #4334: the `IsTokenForProject` last-recorded-role carve-out this deliberately avoids.
- #2832: disabled-account guard.
- #5285: revoking bound tokens on a minter's password reset (follow-up).
- #5286: per-write audit and a written-webhooks inventory (open follow-up).
