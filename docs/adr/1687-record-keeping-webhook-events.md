# ADR-1687: Webhook events for time entries, assignments, decisions and backlog items

## Status

Accepted (0.5, #3462).

## Context

The catalog was capped at 27 events and a 28th needs an ADR (ADR-0083, ADR-0206,
ADR-1485). Logged time, resource assignments, decisions and program-backlog status
could only be observed by polling.

## Decision

Add five first-party domain events, raising the cap to 32: `time_entry.logged`,
`resource.assigned`, `resource.unassigned`, `decision.recorded` and
`backlog_item.status_changed`. They use the existing signing, retry and dead-letter
path, with no separate delivery mechanism.

- **Ids only** (plus the two status values on the backlog event). The REST read of a
  time entry is limited to its author (ADR-0185), so the event names neither the
  person nor the duration. A decision event never carries the note body.
- **The backlog event is program-scoped.** A backlog item has no project, so
  `dispatch_webhooks` accepts a program with no project and applies the program
  Admin+ registrant gate. A project webhook cannot subscribe to it.
- The name is `backlog_item.status_changed`: it matches the model and fits the
  30-character event column.
- `decision.recorded` covers the project Decisions log (ADR-0167). The program
  decision register (ADR-1310) is not covered.

## Consequences

Custom or per-customer events remain Enterprise; the cap still applies.
