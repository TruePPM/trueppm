# ADR-0902: Refusal audit rows are written after the request transaction, not inside it

## Status
Accepted

## Context

Issue #3017. The agent-action audit log — the answer to *"what did this agent try?"* —
contained **only successes**. Measured against `main`:

| Request | Status | `AgentAction` rows |
|---|---|---|
| `GET /projects/{id}/overview/`, project opted out (`McpProjectEnabled`) | 403 | **0** |
| `GET /programs/{id}/export/`, child opted out (`McpProgramExportConsent`) | 403 | **0** |
| `GET /projects/{id}/overview/` with a **revoked** token | 401 | **0** |
| `GET /me/work/` (allowed) | 200 | 1 |

The third row is not in the issue — it was found while fixing it, and it matters because
`_audit_identity_refusal`'s docstring asserted the opposite: *"DRF turns that into a 401
response, so the transaction still commits and the audit log row survives."* It does not.
Both refusal producers were broken, by one mechanism.

**The mechanism.** `DATABASES["default"]["ATOMIC_REQUESTS"] = True` wraps every view in a
transaction, and DRF's `exception_handler` calls `set_rollback()` for **every**
`APIException`. Both producers run inside that block — `finalize_response` for a policy
denial, the authenticator for an identity denial — so each executed its `INSERT` and then
had it discarded when the request unwound. Nothing failed, nothing logged: the write
simply did not survive.

**What this falsified.** Three documented properties, each stated somewhere a reader would
trust:

- **ADR-0112 RC1** — "an `allowed` read and a `policy` refusal are both audited exactly once".
- **ADR-0678 T8** — the consent-scoped / refusal audit trail.
- **ADR-0809 (#2689)** — the refusal *taxonomy*. Its caller-facing half works: the 403 body
  carries `{"refusal": {"verdict": "refused", "reason": "policy", "constraint":
  "capability_scope"}}`, so the agent is told why. Only the durable operator-side record
  was lost — the half an auditor reads.

An operator reviewing the log saw a clean record of permitted reads and no evidence
whatsoever that an agent had repeatedly probed projects which had closed themselves to it,
which is precisely the behavior the log exists to make visible.

**P3M layer:** cross-cutting audit substrate — OSS. The Enterprise counterpart is the
notarized/signed archive (#146), which is unaffected by this and would have notarized an
incomplete log.

### The constraint that rules out the obvious fixes

`AgentAction` is **hash-chained**: each row carries `prev_hash` and a `record_hash`
computed over its predecessor's hash and its own canonical body, and `audit_verify` walks
the chain asserting the sequence is gap-free and every link recomputes. Two writers racing
on that chain is a correctness problem, not a contention one.

`record_agent_action` is the single writer, and it stays single by taking
`select_for_update()` on a singleton `AgentActionChainHead` row for the duration of each
append. Any fix must not add a second writer, and must not weaken that lock.

## Decision

**Defer the refusal write to after the request transaction closes; keep the allowed write
inline.**

`queue_agent_action(request, **kwargs)` (`apps/agents/deferred.py`) stashes the
fully-resolved kwargs on the underlying Django `HttpRequest`.
`AgentActionAuditMiddleware` (`apps/agents/middleware.py`), placed **last** in
`MIDDLEWARE`, drains the queue on the way out.

This works because **`ATOMIC_REQUESTS` wraps only the view callable** — Django's
`BaseHandler._get_response` applies `transaction.atomic()` to the callback, not to the
middleware chain. By the time a middleware processes the response, the request transaction
has already committed or rolled back and the connection is back in autocommit, so
`record_agent_action`'s own `transaction.atomic()` opens a fresh transaction that commits
independently of whatever the request did.

Three properties this preserves deliberately:

1. **One writer, one lock.** `record_agent_action` is still the only writer and still
   serializes on the chain head. Deferring changes *which transaction* the append runs in,
   not *what orders* it. Two requests draining concurrently interleave exactly as two
   inline appends would.
2. **Allowed reads stay fail-closed.** An allowed read is written inline, inside the read's
   own transaction: if the audit cannot persist the exception propagates and the request
   500s, because an audit substrate must never serve a read it could not record.
3. **Refusals stay best-effort.** A refusal is already the safe outcome; a failed audit
   write must never convert a 401/403 into a 500. Failures are logged and swallowed.

**The asymmetry between 2 and 3 is forced, not stylistic.** An allowed read has something
to be atomic *with* — the data it served. A refusal served nothing, so there is nothing
for its audit row to be atomic with, and the only transaction it could join is the one
guaranteed to roll back.

## Alternatives considered

**A second database connection in autocommit.** Add a `DATABASES` alias pointing at the
same database and write the audit row through it, so the request rollback cannot reach it.
Rejected: it introduces a second writer to a hash-chained table. The row-level
`select_for_update` would still serialize the two connections at the database level, so it
is not *unsound* — but it doubles the connection pool for every request that refuses, and
it makes the "single writer" property an emergent consequence of Postgres locking rather
than something readable in the code. It also needs a `TEST: {"MIRROR": ...}` alias whose
behavior under `TestCase`'s transaction wrapping is a standing trap.

**A durable outbox drained by Celery.** Rejected outright: the outbox row would be written
in the same request transaction and rolled back with it. The pattern solves *delivery*
after commit; here there is no commit. Making it work needs an out-of-transaction write
first — which is this ADR, at which point the worker adds latency and a broker dependency
to an audit substrate for no gain.

**Suppress `set_rollback` for these paths.** Rejected: it is DRF-wide behavior reached
through the exception handler, and unwinding a refused request's writes is correct. The
audit row is the exception, not the rule.

## Consequences

- A refused agent call now leaves a durable, hash-chained row with its reason and
  constraint, so `GET /agent-actions/?constraint=…` and the Agents panel show refusals for
  the first time. The three ADR properties above become true rather than aspirational.
- Refusal rows land a few milliseconds after the response is generated (still within the
  same request). `occurred_at` is stamped by `record_agent_action` at write time; the
  middleware sits last in `MIDDLEWARE` so its response half runs first, keeping that gap
  as small as a middleware can.
- **A refusal audit is not durable across a process kill** between the response and the
  drain. This is a real narrowing versus a true outbox and is accepted: the alternative
  costs a broker round-trip on the refusal path, and the window is sub-millisecond.
- The identity-refusal DoS bounds (unknown hash → no write; a known dead token audited at
  most once ever via an indexed `exists()`) are unchanged — they gate *queueing*, and the
  gate reads committed state, which the deferred write still produces.
- `_audit_identity_refusal`'s docstring and `finalize_response`'s docstring both asserted
  the old, false behavior. Both are corrected in the same change; a docstring that
  confidently describes a property the code does not have is how this survived.

## Addendum (#4193): token writes hold the chain head through COMMIT

#4193 made every successful token-authenticated write append an `AgentAction` row. Unlike
the refusal rows above, that row is written **inside** the write's transaction: the
`AgentActionAuditMiddleware` wraps a `Bearer tppm_` unsafe request in an outer
`transaction.atomic()` (`apps/agents/write_audit.py`), so the write and its row commit
together or not at all. Two consequences follow, and both are load-bearing.

**The chain-head lock is held until COMMIT.** `record_agent_action` takes the singleton
`AgentActionChainHead` row `FOR UPDATE`. Inside a token write that lock lives as long as
the request's transaction, not just the append. Token-write commits therefore serialize
instance-wide: two token writes on unrelated projects still take turns at commit. The
cost is one short critical section per write request (one row per request, not per
object, so a bulk write is one acquisition). It is the price of a gap-free, totally
ordered chain; sharding the head would break the single `prev_hash` link that
`audit_verify` checks.

**Lock order: every row lock first, chain head last.** A transaction that holds the
chain head must not then wait for a row lock, because another transaction may hold that
row `FOR UPDATE` and be waiting on the head for its own append. Foreign keys make this
easy to get wrong. Django creates them `DEFERRABLE INITIALLY DEFERRED`, so PostgreSQL
checks them, taking `FOR KEY SHARE` on the referenced row, only at COMMIT, which for a
token write comes after the append. Two sets of rows are involved, and a token write
locks both before the head:

1. **Rows the write's own inserts reference.** A token write that adds a dependency, a
   comment or a time entry to task T has a deferred check on T. `record_token_write`
   runs the transaction's pending deferred checks before the append
   (`settle_deferred_constraints`: `SET CONSTRAINTS ALL IMMEDIATE`, then `ALL
   DEFERRED`), so the write waits for T while it holds nothing another appender needs.
   Left to COMMIT, that check deadlocked against a structural operation or a regroup
   that held T `FOR UPDATE` and was waiting to append (reproduced against PostgreSQL),
   and a long transaction holding T would park the write at COMMIT with the head in
   hand. The settle sits in the choke point and not in `record_agent_action`
   because it is only correct where the append is the last thing the transaction does.
   An appender in the middle of a transaction may be passing through a state its
   deferred constraints exist to allow (the WBS renumbering is one), and settling there
   would fail a write that is consistent by COMMIT. At the end of the request, a
   violation the settle raises is the one COMMIT would have raised, and it rolls the
   write back the same way.
   *Amended by #5520:* `Task` querysets now lock `FOR NO KEY UPDATE` by default, which
   does not conflict with `FOR KEY SHARE`, so a structural operation no longer closes
   this cycle. The settle stays: a delete, an explicit `no_key=False` lock and the
   lockers of other parent rows still take a conflicting lock.
2. **Rows the chain row itself references** (`project`, `actor_token`, `principal`).
   `record_agent_action` takes `FOR KEY SHARE` on each non-null one before it locks the
   head (`lock_chain_references`). Without it a project or token held `FOR UPDATE`
   (baseline capture, sprint cadence, membership changes, the Agents-page revoke) by a
   transaction waiting to append deadlocked the same way.

*Amended 2026-12-26 by #5534:* a deadlock that still happens in the settle, the append or
the COMMIT no longer answers a 500. The choke point's block is the request's real
transaction, so it answers the retryable 409 itself (`core/commit_deadlock.py`), and the
write and its success row are rolled back together.

`record_agent_action` can keep that order only for the first row a transaction appends:
by the second, the head is already held. A caller that appends several rows therefore
locks every row's references once, before its first append. The account-wide token
sweep behind password reset and off-boarding and the `revoke_api_tokens` command do so
through `lock_token_revoke_references`; the command, whose appends are the tail of its
transaction, settles its deferred checks there as well. The seed importer also appends
several rows, and needs no such call: the projects its rows name are created in the same
transaction, so no other transaction can hold one.

The token-write choke point is not the only code that takes the chain head. The full
list, and where each one's head acquisition sits in its transaction:

- **The token-write choke point** (`record_token_write`): settles, then appends, as the
  last thing the request's transaction does.
- **The MCP mixin's write path** (`McpReadableViewMixin._record_mcp_agent_action`). It
  appends inline from `finalize_response`, not only for MCP reads but for the token
  writes it records itself: one that left a pending commitment slip (a 409 or 207), a
  placement batch, and an agent token's allowed write. It then marks the request
  audited, so the choke point appends nothing and does not settle. On an unsafe request
  this path therefore settles the deferred checks itself before its append, which is
  the last write of the view.
- **The refusal drain** (`AgentActionAuditMiddleware`): each queued row is appended in
  its own transaction, after the request transaction has closed, so nothing follows it.
- **The agent control plane** (pause, resume, scope edit, revoke) and the
  token-settings revokes (`ProjectApiTokenViewSet`, its program subclass and
  `MyApiTokenViewSet` destroy): the
  token lock, the token update and its `ApiTokenAuditEntry` come first, and the chain
  row is appended last.
- **The account-wide token sweep** (`revoke_all_personal_access_tokens`) behind password
  reset, off-boarding (workspace member deactivate and remove) and the bootstrap
  admin's promotion. Each caller runs it as the tail of its transaction: after the
  refresh-token revoke, the durable-grant sweep and, for off-boarding, the membership
  save and the workspace audit row.
- **The `revoke_api_tokens` command**: its chain rows, and for `--user` the sweep above,
  are the tail of its transaction, after the refresh-token and durable-grant sweeps.
- **The seed importer**: its sample rows are the import's last chain-relevant write.
  The recompute requests written after them name only projects created in the same
  transaction, which no other transaction can hold.
- **The chain-aware prune** (ADR-0361): it locks the acting user, then the head, then
  deletes chain rows and writes its checkpoint. Those touch only chain tables, whose
  writers all take the head first.

So each head-taker appends as the tail of its transaction, and the two that write after
the head (the seed importer and the prune) write only rows no other transaction can be
holding. The rule for any new appender: take every row lock the transaction needs, then
the head, and append last. `test_token_write_audit.py` pins five races with two real
connections, each with a control that takes the fix out and reproduces the deadlock: a
project lock and a same-token revoke against a token write, a task lock against a token
write that inserted a child of that task, the same against a token write that left a
pending commitment slip (the MCP mixin's path), and a project lock against a multi-row
sweep.

## Related

- ADR-0112 (agent-action audit, hash chain), ADR-0361 (chain-aware prune), ADR-0421
  (refusal detail side-car), ADR-0678 T8 (consent-scoped audit), ADR-0809 (refusal taxonomy)
- #3014 — where the defect was found; its test asserts the disclosure envelope rather than
  the audit row, with a pointer to #3017
- #3001, #2995 — the opt-out bypasses whose refusals this log was supposed to record
