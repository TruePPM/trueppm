# ADR-1749: Server record of the baselined-plan Author confirm

## Status
Accepted

## Context

Accepting **Switch to Author** on a baselined plan (#3748) was remembered in one
browser's `localStorage`. The same person was asked again on a second device, and
nobody else could see that editing against the baseline had started (#3756).

The project changelog (ADR-0201) is the project-wide feed every member, Viewer
included, can already read. It has no write model of its own: it aggregates
`django-simple-history` tables. Baseline decisions (#101, ADR-1477) are
append-only change-control evidence, and the per-edit amend reasons of #3150
record edits, not the moment a person started editing.

## Decision

- A new model, `projects.BaselineAcknowledgment` (project, baseline, user, time),
  unique on `(user, baseline)`, with `HistoricalRecords`.
- It is read in two places: `GET .../baselines/{id}/acknowledgment/` for the
  caller's own gate, and a `baseline_acknowledgment` changelog source for the team.
- `POST` is allowed to whoever may enter Author mode (`IsProjectPlanAuthor`,
  ADR-0773), with a signed-in session, on a non-archived project.
- The changelog names the actor of this source to every member. The Owner/Admin
  redaction of actors (ADR-0201) stays for every other source. `BaselineDecision`
  already names its actor to every member.
- `localStorage` stays as the offline copy. Either answer passes the gate; if
  neither is available the gate asks.

## Alternatives

- **A `BaselineDecision` kind.** Rejected: it would give a read receipt the
  append-only evidence semantics of a change-control decision.
- **A new activity feed or event table.** Rejected: the changelog already exists.
- **A field on the baseline list.** Rejected: that payload is shared, MCP-readable
  and not per user.

## Consequences

One row per person per baseline, so a second confirm adds nothing. The record is
not evidence: no immutability, tamper evidence, retention guarantee, export or
cross-project rollup. Capturing it in an audit trail, and a portfolio view of it,
are Enterprise. No WebSocket event: it changes nothing another client renders
live, and a stale client's worst case is one extra confirm.
