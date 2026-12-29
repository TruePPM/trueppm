# ADR-1762: Which scope decided a setting, and one read of a project's configuration

- **Status:** Accepted
- **Date:** 2026-12-29
- **Issues:** #2660, #3717
- **Relates to:** ADR-0108 (computed on read), ADR-0441 (`calendar_source`), ADR-0678
  (agent-read opt-out), ADR-0193 (surface visibility), ADR-1721 (methodology provenance)

## Context

About 20 settings cascade Workspace → Program → Project. The project record serves each as an
`effective_*` / `inherited_*` pair, which gives the value and not the scope that supplied it.
`effective_mcp_enabled: false` says agent reads are blocked, not who blocked them. Only the
calendar said more, through `calendar_source`.

The rest of a project's configuration is spread over a dozen endpoints. Comparing two
environments means a hand-kept list of requests that silently misses the next section to ship.

## Decision

### 1. A `<setting>_source` field beside every `effective_<setting>`

On projects and programs. One of `workspace`, `program`, `project`, `default`. One registry
(`settings_provenance.INHERITED_SETTINGS`) feeds the fields and the composed read, and a test
fails when an `effective_*` field has no source.

- `workspace` means *the value stored on the workspace*. Those columns are never null, so the
  server cannot tell an untouched value from a chosen one, and the name must not claim it can.
- Methodology is stored on every scope, so its source is `project` unless a workspace policy
  locks it. Whether anyone chose it is ADR-1721's question, not this field's.
- `default` is used only where no scope stores a value: a blank iteration label, no calendar,
  or a surface toggle left to the methodology's default.
- `mcp_enabled` is an AND, so the source is the *widest* scope that refused. Clearing a
  narrower refusal would change nothing. When nobody refused, it is `workspace`.
- `surface_visibility_source` is a map, because its value is.
- When an enforcement provider raises, the resolvers return the stricter of two values. The
  source then names whichever scope that value came from.

`calendar_source` shipped with `system_default` for "nothing set". It keeps that word. The
composed read says `default` for every setting, calendars included.

### 2. The operator's switches are separate facts with the source `instance`

`effective_mcp_enabled` leaves out the deployment-wide switch on purpose (ADR-0678), so
`mcp_enabled_source` never says `instance`: it would then contradict the value beside it. The
composed read reports `instance.mcp_enabled` and `instance.public_sharing_enabled` as rows of
their own.

### 3. `GET /projects/{id}/settings/`

Any project member, and MCP-readable tokens. Read-only. Per setting: `value`,
`inherited_value`, `source`, `overridable`, `locked_by`, `has_consumer`.

- `overridable` is about the setting, never the caller's role. It is computed from
  `locked_by`, so the two cannot disagree.
- `has_consumer: false` marks a value nothing acts on. That is `time_tracking` (#3400) and
  `allow_guests`, which no access check reads.

### 4. A section is its own endpoint's answer

`sections` holds labels, custom fields, calendars, board columns, guardrails, decisions
policy, signal privacy, mention groups, the caller's notification preferences, webhooks and
members. For each, the server runs the routed view for that resource against the same caller,
with that view's own authentication, permissions, queryset and serializer. A refusal becomes
`status: "withheld"`.

Permission and redaction rules therefore have one home. Two details matter:

- **Authentication runs again per section.** Some views refuse an agent token in their
  authenticator. Reusing the outer request's identity would walk past that refusal.
- **`dispatch()` is not used.** Its exception handler marks the request's transaction for
  rollback, and every query after the first withheld section would fail.

Sections are found by URL, so `projects` does not import from the layers above it.

### 5. Credentials are named, not served

API tokens, share links and git automation are left out for every caller. `not_composed` lists
them with the URL that manages them, so their absence is stated. A test walks the URL
configuration and fails when a new `projects/<id>/<name>/` read is neither composed, nor listed
there, nor recorded as not being configuration.

## Alternatives considered

- **Re-query each section in the composing code.** Fewer queries, and a second copy of every
  permission rule, which drifts the first time one changes.
- **Refuse the whole read when one section is refused.** A Viewer or an agent would get
  nothing for want of one section.
- **Put `instance` into `mcp_enabled_source`.** Rejected in section 2.
- **An MCP tool of its own.** Not added. `get_project` returns the project record, so the
  source fields already reach an agent. An agent refused by a project cannot read that
  project's settings either, so a tool would not diagnose the refusal it is for.
- **Export and import of configuration.** Out of scope for this change.

## Consequences

- The full read costs a fixed number of queries (36 when measured), whatever the number of labels, members or
  webhooks. `?sections=none` returns the inherited settings alone in about a dozen.
- Each section counts against the caller's throttles, as its own request would. A throttled
  section fails the whole read with a 429 and is not reported as withheld.
- A section is that endpoint's first answer: the first page, or a bare array that stops at its row ceiling. `truncated` says when there is more.
- Four policy endpoints create their default row on first read, so this read can too.
- `calendar_source` and the other source fields use different words for "nothing set".
