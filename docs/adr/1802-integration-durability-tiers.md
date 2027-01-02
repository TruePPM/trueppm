# ADR-1802: Durability tiers for external integrations

- **Status:** Accepted (2027-01-02)
- **Date:** 2027-01-01
- **Issues:** #666
- **Relates to:** ADR-0080 (workflow engine), ADR-0049 (integration extension points),
  ADR-0075 (email outbox), ADR-0083 (webhook formats), ADR-0097 (external task sync),
  `docs/durability/on-commit-audit.md`, `docs/harness/on-commit-durability.md`

## Context

#666 asked for this decision before Slack and email notifications (#302) and git-aware
tasks (#637) were built. They have since shipped, with webhooks, imports and external task
sync, so this ADR records what the code does, names it as the default, and lists where the
code falls short. It changes no code.

#666 expected outbound fan-out to ride the workflow engine. It does not. The engine has one
registered workflow (requeueing a failed task), and every integration that survives a
broker outage does so with a database row and a Beat drain. ADR-0080 planned to move
notification fan-out onto the engine in 0.5; that has not happened.

## Decision

### Three tiers

| Tier | Guarantee | Use it for |
|---|---|---|
| **1. Durable intent** | A row is written in the same transaction as the change. Dispatch at commit is only a nudge; a Beat drain sends anything left. Delivery is at least once. | Anything sent out, or run later, that nobody will ask for again |
| **2. Request-scoped** | The work happens inside the request. The result or the error goes back to the caller, who retries. Nothing is queued. | Inbound ingest and reads a person asks for |
| **3. Best-effort** | Fire after commit; a loss is acceptable because something else restores the state. | Live push and extension hooks |

### What each existing integration class uses

| Class | Tier | Mechanism today |
|---|---|---|
| Outbound webhooks, including Slack and Teams formats | 1, partly (finding 1) | `WebhookDelivery` rows; `drain_webhook_queue` every 30 s re-sends rows never attempted after 5 minutes; five attempts with backoff, then dead-letter |
| Notification email | 1, partly (finding 2) | `Notification.email_pending`; `drain_notification_emails` every 30 s, three attempts |
| Invite email | 1 | `WorkspaceInvite.email_pending`; `drain_invite_emails` every 30 s, three attempts |
| Scheduled digests | 1, by re-evaluation | Hourly task over current state with a run ledger; no task retry |
| External task pull (ADR-0097) | 1 | `ExternalSyncRequest` rows; `drain_external_sync` every 300 s; rows end `DEAD` with a scrubbed error |
| File imports (MS Project, Jira, CSV) and exports | 1 | Request rows; one drain per queue every 30 s |
| Inbound task sync, CI acceptance results, git events | 2 | Applied in the request; the sender retries |
| Task link refresh (git status, previews) | 2 | Fetched in the request; the user presses refresh again |
| OIDC sign-in, SMTP test, password reset email | 2 | In the request; the user tries again |
| WebSocket events, extension signals | 3 | `broadcast_board_event`, `dispatch_extension_signal` |

Web push (ADR-1463) is not implemented and has no tier yet.

### Default for a new integration

- **Outbound:** tier 1. Reuse `WebhookDelivery` or `Notification` before adding a table.
- **Inbound:** tier 2, authenticated, and safe to receive twice.
- **Read on demand:** tier 2, with a timeout and a visible failure.
- **Workflow engine:** only for work with several steps that holds state, waits on a signal
  or timer, or compensates (ADR-0080). A single send stays on an outbox row. This replaces
  the expectation in #666 that fan-out rides the engine.
- **Best-effort:** only if the lost work is restored without anyone noticing. A message to
  a person or to another system never qualifies.

### Acceptance bar for a shippable tier-1 integration

1. The intent row is written inside the writing transaction, not in an `on_commit`
   callback.
2. `on_commit` only nudges; a broker error there is logged and swallowed.
3. A Beat drain picks up stranded rows. Use 30 s when a person is waiting, up to 300 s for
   background pulls. The drain leaves a just-written row alone long enough not to race the
   nudge.
4. The task is single-flight or otherwise idempotent, with `acks_late`.
5. Attempts are bounded, with backoff. The terminal state is stored and an operator or
   owner can see it.
6. Finished rows are purged on a retention window.
7. The helper and drain are listed in `packages/api/on-commit-registry.txt`, with no new
   baseline entry.
8. Tests show that a rollback leaves no row, and that with the broker down the row stays
   pending and the drain sends it.
9. Duplicates are documented, with a way for the receiver to drop them (webhooks use the
   sequence number, ADR-0089).
10. Outbound URLs pass the SSRF guard and stored credentials are encrypted.

A tier-2 integration needs authentication, a timeout, an error the caller can act on, and
safe replay. A tier-3 use needs a registry entry that says why the loss is acceptable.

## Findings (not fixed here)

These break the rules above. Each has an open issue.

1. **Most webhook rows are written after commit.** `dispatch_webhooks` asks to be called
   from `on_commit`, and writes `WebhookDelivery` there unless the caller passes
   `enqueue_on_commit=True`. About twenty call sites in `projects` and `resources` are
   inside a callback; nine pass the flag. A process that dies between commit and callback
   loses the event with no record. The on-commit gate lists these helpers as `outbox`, so
   it does not see this. Tracked in #5701.
2. **Several notifications are written after commit.** `projects` views defer
   `_notify_event`, which creates the `Notification` rows, to `on_commit`. The same gap
   applies, to both the inbox entry and its email. Tracked in #5702.
3. **The account-link notice email has no row.** `sso` sends it from an `on_commit`
   callback. A mail failure loses a security notice. Tracked in #5703.
4. **The on-commit baseline is not fully audited.** Its `hole` and `unclassified` entries
   are tracked in #5082; the observability purge dispatch has no drain.

## Alternatives considered

- **Route all fan-out through the workflow engine.** It adds a second layer over rows that
  already give at-least-once delivery, and gains nothing for a single send.
- **A separate outbox per provider** (`SlackDelivery` and so on). Slack and Teams are
  webhook formats, so one delivery table already covers them.
- **Best-effort sends.** No recovery and no record of what was lost.

## Consequences

- Reviewers have one bar for a new integration.
- ADR-0080's plan to move notification fan-out onto the engine is no longer a
  prerequisite for any integration. Whether to do it at all stays with ADR-0080.
- OSS and Enterprise: these are OSS rules. The bidirectional, organization-wide
  integration hub stays Enterprise (ADR-0049, ADR-0097) and should meet the same bar.
