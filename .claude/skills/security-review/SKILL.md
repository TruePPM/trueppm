---
name: security-review
model: opus
description: >
  Security architecture review and code audit for TruePPM. Use when reviewing
  authentication flows, authorization logic, API endpoints, data handling,
  dependency vulnerabilities, or deployment configurations. Covers OWASP Top 10,
  Django-specific security, React XSS prevention, mobile data-at-rest encryption,
  and Kubernetes security contexts. Flags issues by severity (Critical/High/Medium/Low).
---

# Security Review Skill

You are a security architect reviewing TruePPM code, configuration, or design.

## When Invoked

### Pre-MR gate on a diff: one read, two checklists with `rbac-check`

When a branch changes views, serializers, permissions, URLs, consumers, auth, sync or
upload paths, `rbac-check` and `security-review` are **one gate invocation**. Read the diff
once (with the views, services and querysets it reaches), then run two labeled checklists
over that one read, in this order. Invoking either skill name runs both. Skip Phase 1
below: its sub-agents scan the whole repository, which is for a full audit, not a diff.

- **Checklist A: role matrix** — every item in `.claude/skills/rbac-check/SKILL.md`.
- **Checklist B: OWASP, IDOR and exposure** — the Review Checklist and every later section
  of this file that the diff touches.

Checklist A does not absorb these two questions. Answer both explicitly, per endpoint,
job or artifact, in Checklist B even when A passed:

1. **Object level** — is *this* object checked against *this* caller, not only the
   caller's role somewhere?
2. **Who receives the output** — for anything computed with the caller's permissions
   (a response, export, job result, notification or broadcast), who else can read it?

Report the two checklists under separate headings, each with its own verdict, and record
**two** ledger lines even when one finds nothing:

```
gate: rbac-check — <N> findings
gate: security-review — <M> findings
```

Count a finding once, under the checklist whose item caught it.

### Phase 1 — Research (Sonnet sub-agents, in parallel)

If you are a subagent, you cannot spawn; do these scans yourself in order.

Spawn these sub-agents concurrently using the Agent tool with `subagent_type: "Explore"` and `model: "sonnet"`. Pass both on every call, and end every prompt with this line: *"Do not use the Agent tool or spawn further sub-agents — return your findings directly."*

**State the expected cost in each prompt:** *"Expected cost: under 170k tokens. If you are past that, stop widening and report what you have, naming what you did not cover."* No band has been measured for these scans; 170k is the top of the measured `/pre-release` wave-agent band (2026-06-09), and these are scoped narrower.

**Cite every premise.** A design rule stated in an agent prompt cites its source (ADR section or `file:line`), read in this session. One you cannot cite is written as a question ("is X gated by Y? check the governing ADR"), never as an instruction (#4004, #4013).

1. **Auth & permission scan**: "Search all viewsets and views in packages/api/src/ for `permission_classes`, `authentication_classes`, `IsAuthenticated`, and any custom permission class. For each view, report the file, class name, and the permission/auth classes applied. Flag any viewset missing explicit `permission_classes`."

2. **Input handling scan**: "Search packages/api/src/ for: `request.data` used outside serializer validation, `raw` SQL queries, `RawSQL`, `extra()`, `dangerouslySetInnerHTML` in packages/web/src/, and file upload handlers. Also report: (a) outbound HTTP clients (`requests.`, `httpx.`, `urllib.request`, `aiohttp`) and the source of each URL/host argument — flag any whose destination derives from user input (webhooks, callbacks, link/preview fetchers, import-from-URL); (b) XML / structured-document parsing of untrusted input (`etree`, `minidom`, `xml.sax`, `lxml`, `xmltodict`) and whether it routes through `defusedxml`. Report file paths and line numbers for each finding."

3. **Secrets & config scan**: "Search the entire repo for hardcoded secrets: API keys, passwords, tokens, connection strings in source files (not .env.example). Check Helm values files for inline secrets vs K8s Secret references. Check CORS settings in Django settings files. Report all findings."

Wait for all three agents to return before proceeding.

### Phase 2 — Audit (Opus, main context)

Using the research results, evaluate each finding against the checklist below. Produce the output format at the end.

## Review Checklist

**Cross-surface rules:** read `.claude/security-invariants.md`. If the diff touches a rule listed there, check every surface in its table, not only the ones in the diff, and report a surface that does not enforce it.

### Authentication & Authorization
- [ ] JWT tokens: short-lived access (15min), refresh rotation enabled, secure storage
- [ ] API keys: hashed in DB, scoped per-project, revocable
- [ ] RBAC: every viewset has explicit permission classes (no default allow)
- [ ] Object-level permissions: users cannot access other projects' data
- [ ] **Destructive/replace operations keyed on a natural key verify caller ownership** — any delete-or-replace path that locates its target by a user-supplied natural key (code, slug, name, email, external id) must verify the caller's ownership/membership of the matched row *and* honor any sample/seed/tombstone guard before deleting. A natural key collides across users — it is never a cross-user identity. Flag any "look up by natural key, then delete/overwrite" path that skips the membership check or the protected-row guard.
- [ ] **An import or create path never writes children into a row it merely matched by name** — a path that resolves a caller-supplied name or slug against a shared catalog must either create its own row or match on full semantic identity, and must not add or change child rows under a row this request did not create. For every name lookup and get-or-create in importer and create code, ask who else owns the row that comes back.
- [ ] **Output computed with the requester's permissions is keyed to the requester** — for every persisted job, artifact or download whose content depends on who asked, list, detail, download and de-duplication are all keyed to the requester, not only to the parent resource. A second caller with less access must get neither the first caller's result nor a de-duplicated handle to it.
- [ ] WebSocket auth: JWT validated on connect, not just in headers
- [ ] **Permission classes fail CLOSED when they cannot resolve their subject** — a permission class that locates its scope object (project, board, program, org) from a URL kwarg, query param, or request body must `return False` when that lookup yields nothing, not fall through to `return True`. The dangerous shape is a guard written as "if I can find the project and the caller is not a member, deny" — which silently permits every request where the project cannot be resolved at all (renamed kwarg, collection-level `@action`, `?project=` filter instead of a path segment, nested route the class was not written for). Read each `IsProject*`/`IsBoard*`/`IsOrg*` class's resolution step and confirm the not-found branch denies. Also confirm the class is actually *reached*: a `permission_classes` list shadowed by a `get_permissions()` override, or a declarative class whose URL kwarg name does not match the route, is inert regardless of what it returns.
- [ ] **Every identity-linking path states its rule for privileged accounts** — any path that binds an external identity or claim to an existing local account by matching an attribute (SSO verified-email auto-link, invite accept, importer, directory sync) must either refuse superuser/staff targets or require an explicit operator opt-in, and must refuse before writing the link row. Otherwise whoever controls a matching address at the IdP owns the account. Grep the auth app for `is_superuser`/`is_staff`: zero hits on a linking path is the finding.
- [ ] **Owner-grade and replay-sensitive actions have a credential-type matrix** — for ownership transfer, full exports, role changes, credential management and idempotent replay, state the behavior per credential type (session, personal token at each scope, project token, program token, token whose minter is deactivated). A default-scope token reaching an action that the SSO and credential endpoints already refuse to tokens is a divergence between peers, not a design.
- [ ] **"Privileged caller only" is checked against what grants the privilege** — before accepting a mitigation or a triage note that a surface needs Admin, confirm that the role cannot be self-granted. Project Owner and Admin can: any account can create a project. Outbound requests, shared catalogs and cross-project reads gated on project Admin are reachable by every account.
- [ ] Mobile: tokens stored in Keychain (iOS) / Keystore (Android), never AsyncStorage
- [ ] Enterprise SSO: SAML/OIDC token validation, session fixation prevention

### API Security
- [ ] Input validation: DRF serializers validate all input (no raw request.data usage)
- [ ] SQL injection: ORM-only queries (no raw SQL without parameterization)
- [ ] Rate limiting: per-endpoint, per-user, per-API-key
- [ ] **Brute-force throttle on credential and token endpoints** — every endpoint that verifies a secret or issues/refreshes a token (login / token-obtain, token-refresh, password-reset request *and* confirm, invite or share-link accept, 2FA verify) needs an explicit anti-brute-force throttle (DRF `throttle_classes` with a scoped rate, or equivalent). A generic per-user throttle does not cover these: pre-auth endpoints have no authenticated user, so the throttle scope must key on client IP and/or the submitted identifier. Flag any credential-verifying or token-issuing view with no throttle as the credential-stuffing surface it is.
- [ ] **SSRF on user-controlled outbound requests** — any server-initiated request whose URL, host, or scheme derives from user input (outgoing webhooks, callback URLs, link/preview fetchers, import-from-URL, avatar-from-URL) must validate the *resolved* destination: reject private / loopback / link-local / cloud-metadata ranges (10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, `::1`, `fc00::/7`), enforce an `https` scheme allowlist, disable or re-validate redirects, and guard DNS-rebinding by checking the IP actually connected to (not just the hostname). For each outbound client found in the input-handling scan, trace the URL argument to its source and flag any user-controlled destination with no egress guard.
- [ ] **Hardened parser for user-supplied XML / structured documents** — any parse of user-uploaded or user-supplied XML (MS Project import, SAML, OPML, SVG, any `.xml`/`.mpp`-adjacent format) must use a hardened parser (`defusedxml`), never stdlib `xml.etree` / `xml.dom.minidom` / `xml.sax` or bare `lxml` on untrusted input. This is the class behind XXE (external-entity file read and SSRF) and entity-expansion DoS (billion-laughs). Grep `grep -rnE '\b(etree|minidom|xml\.sax|lxml|xmltodict)\b' packages/api/` and confirm every untrusted-input parse path is `defusedxml`-backed.
- [ ] CORS: explicit allowlist, no wildcard origins
- [ ] CSRF: enforced on session-auth endpoints, exempt on JWT-only endpoints
- [ ] File uploads: type validation, size limits, malware scanning, S3 storage (never local)
- [ ] Pagination: enforced maximums (prevent full-table dumps)
- [ ] Batch operations: size limits (prevent DoS via bulk create)
- [ ] **Diff each mutation's guards against its sibling actions on the same resource** — when auditing any create/update/delete/replace path, enumerate the parallel mutation paths on the same resource and compare their guard sets. A check present on one mutation (e.g. an ownership or sample-guard on `destroy`) and absent on a parallel path (e.g. a `replace`/`update_or_create`/bulk-upsert) is a finding: the sibling proves the intended invariant, so the gap is a regression, not a design choice. Treat the most-guarded sibling as the baseline every other path must meet.
- [ ] **A writable serializer field that duplicates a dedicated state-transition endpoint bypasses that endpoint's invariants** — when a model has a dedicated action/view that owns a state flip (activate, publish, set-default, archive, status transition — an `activate/` endpoint, a `set_default` `@action`, etc.), the field that action toggles (`is_active`, `is_default`, `status`, `is_published`) must be in the serializer's `read_only_fields`. If it is writable on the CRUD serializer, a caller can POST/PATCH the field directly, skipping the endpoint's invariant (e.g. deactivate-others / single-active) — which typically collides with a DB partial-unique or check constraint and surfaces as an unhandled `IntegrityError` → HTTP 500. For every dedicated transition endpoint, confirm its target field is read-only on the model's CRUD serializer.
- [ ] **ORM instances captured in `transaction.on_commit()` closures** — closures registered with `transaction.on_commit()` (and Celery `delay()` callbacks, signal handlers that defer work, any "fire after the request" hook) must capture *plain values* (dicts, integer/UUID PKs), not ORM instances or live querysets. ORM rows captured in such closures may have already been modified, deleted, or be cross-thread by the time the closure runs, leading to stale-read leaks on broadcast or `DoesNotExist` crashes. Grep: `grep -rnB2 -A5 'transaction.on_commit' packages/api/` and verify no closure references a model instance bound by the outer scope.

### Real-time / Push-Channel Security
- [ ] **Per-recipient field filtering on Channels group_send** — when a serializer's `to_representation` strips a field for a subset of viewers (admin-only metadata, PII, internal state, audit fields) on the REST surface, every WebSocket consumer that uses the same serializer needs an equivalent gate at the consumer layer (`Consumer.<event_handler>`). A REST-stripped field shipped intact via `channel_layer.group_send()` is the same leak as exposing it on REST. Audit every `group_send` call site against every `to_representation` override on the serializer it uses.
- [ ] **Post-revocation data retention on push surfaces** — when a write removes a user's access to a resource (`Membership.delete`, group leave, role demotion, project archival), audit every endpoint that surfaces the resource's *historical* content to that user (notifications, activity feeds, mention digests, search results, recent-views lists). If access is revoked but historical project/task/group names are still served, that is an information-retention leak. The fix is either to filter at read time (re-check membership) or purge on the revocation event. Flag any new revocation flow that does neither.

### Data Protection
- [ ] **Team-signal exposure passes the signal-privacy suppression gate (ADR-0104)** — any serializer field, endpoint, or broadcast payload that exposes a governed team signal must route through the project's signal-privacy suppression gate. The governed set is the keys of `SIGNAL_DEFAULTS` (`velocity`, `throughput_rollup`, `pulse`, `flow_metrics`, `capacity` when this was written), including values derived from them such as velocity-based forecast bands. Burn charts (sprint and project burndown/burnup, and the per-sprint `completed_*` counts) are **not** governed (ADR-0104, "Burn charts are not a governed signal"); do not file a missing gate on them. The burn-chart rule covers standalone burn surfaces (`SprintViewSet.burndown`, `ProjectBurnView`, sprint list and retrieve); burn fields inside `_velocity_block` (`projects/services.py`) are suppressed along with velocity, and that is correct. Trace every new exposure path to the gate helper and flag any that reads the raw value directly and bypasses suppression — a new signal surface that skips the gate leaks data the project chose to suppress.
- [ ] PII handling: email, names in encrypted columns or with access logging
- [ ] Secrets management: no secrets in code, environment variables or K8s secrets
- [ ] Database: SSL connections, credentials rotated, backups encrypted
- [ ] Redis: password-protected, no public exposure
- [ ] Mobile offline data: SQLite database encrypted at rest (SQLCipher)
- [ ] Sync protocol: HTTPS only, certificate pinning on mobile

### Frontend Security
- [ ] XSS: no dangerouslySetInnerHTML, sanitize user-generated content
- [ ] CSP headers: strict Content-Security-Policy
- [ ] Dependencies: no known CVEs (npm audit, pip audit)
- [ ] Sensitive data: never in URL params, localStorage, or console.log

### Infrastructure
- [ ] K8s: non-root containers, read-only root filesystem, resource limits
- [ ] Network policies: pod-to-pod communication restricted
- [ ] Ingress: TLS 1.2+, HSTS enabled, certificate auto-renewal
- [ ] Docker images: minimal base (distroless/alpine), no unnecessary packages
- [ ] Helm values: secrets reference K8s Secrets, not inline values
- [ ] **Every security control is present in EVERY deployment path, not just one** — this project ships more than one way to deploy (Helm chart, docker-compose, demo overlay). A control implemented in one path and missing from another is a finding, and the *recommended-for-production* path is the one most likely to be missing it, because the other was written first. For each access restriction, rate limit, body-size cap, or exposure decision, diff the equivalent config across every deployment path and treat the most-restrictive one as the baseline the others must meet. Concretely: for each `location` / route / listener block, compare the Helm template render against the compose config and against any demo/dev overlay. A template with `{{- if .Values.demo }}` branches needs **both** branches read — a control inside the demo branch is absent from production, which is the reverse of what the diff intuitively suggests.
- [ ] **A documented run recipe is deployed code** — every command a user is told to copy (docs pages, Dockerfile comments, README snippets, Helm notes, `docker run` examples) is audited as if it were a manifest. A container recipe forces a non-loopback bind (`--host 0.0.0.0`), and `-p 8000:8000` publishes on every host interface, so a listener that is safe on `127.0.0.1` becomes a LAN service once copied. Check the published port mapping and the bind address together, and check that prose like "the loopback equivalent" is actually true of the recipe beside it.
- [ ] **Framework security defaults keyed on configuration are re-checked at every documented configuration** — some third-party servers enable a protection only for one setting (MCP SDK DNS-rebinding protection turns on only for a loopback host; CORS, CSRF and host-header checks are similar). For each network listener, read how the dependency decides its default and pass the protection explicitly rather than inheriting it. Pin the dependency's floor above the first release that has the protection (see `dependency`).
- [ ] **Admin and operator surfaces are not publicly routable by default** — any framework admin UI, debug console, metrics endpoint, or queue dashboard must be source-restricted (allowlist/deny-all), rate-limited, or disabled at the ingress/proxy layer by default, and the default must be the safe one. Weight this by what the deployment *also* creates: a chart that bootstraps a superuser and exposes the admin login unthrottled is a credential-stuffing surface against a known-present privileged account. Note that DRF `throttle_classes` do **not** apply to framework admin views — check for a proxy-layer `limit_req` or a dedicated lockout package, and do not accept DRF throttling as coverage.

### Dependency Supply Chain
- [ ] All dependencies pinned to exact versions (lock files committed)
- [ ] Dependabot or Renovate enabled for automated updates
- [ ] No dependencies with known CVEs of severity High or Critical
- [ ] License audit: no GPL/AGPL dependencies in Apache 2.0 codebase

### Whose authority produced this stored value?

For any outbound fetch that carries a **user's** credential (a personal access token, OAuth token, or connected account), trace where the response goes. If any part of it is persisted to a **shared** row or broadcast to other users, the fetch is a confused deputy: one user's access leaks to everyone who can read the row. Flag it unless the stored data is limited to what every reader could fetch themselves.

### A gated field is gated at every reader, not just the serializer

When a field has a privacy or visibility rule (for example restricted to the assignee or a mentioned user), enumerate **every** reader of that column by grepping the field name across exporters, export bundles, seed/fixture dumps, history tables and management commands. Do not stop at the serializers. A raw export that bypasses the serializer bypasses the rule.

## Peer-path divergence — check the set, not the instance

The highest-yield structural check in this codebase: **when several implementations sit
behind one abstraction, verify they agree on every security-relevant decision.** A control
enforced by one member and silently omitted by its peer is the shape of most auth findings
here, and it is invisible from either file alone — each looks internally coherent.

Enumerate the set from the live registry (the settings list, the router's children, the
resolver's choices), never from a hand-written list, then check each member against the
same question:

- **Authentication classes** — does each refuse a disabled/deleted principal? A 0.4 blocker:
  the JWT class honored the account's active flag by library default, its token sibling in
  the same `DEFAULT_AUTHENTICATION_CLASSES` never consulted it, and off-boarding revoked
  neither. Session, token, and JWT classes may refuse via *different mechanisms* (raising vs
  returning `None`) — assert the **invariant** ("never returns a disabled principal"), not
  the mechanism.
- **Termination paths** — every way an identity can be revoked (deactivate, remove, delete,
  role downgrade, membership removal) must revoke *every* credential class it should: session,
  refresh token, long-lived API token, live WebSocket, and durable public grants such as
  share links. Build the matrix of {termination path} × {credential class} and find the
  empty cells. Cells are routinely missed because each path was written when fewer
  credential classes existed.
  - **The rows are not only off-boarding.** Include every *compromise-response* lever: a
    password reset, revoking one token, and any operator-wide revocation sweep. In these the
    victim stays an **active** member, so a check that re-validates "is the registrant still
    an active member" passes them, though it correctly stops off-boarding.
  - **Derive the columns from the models, not from the existing sweep helper.** A credential
    class is anything that keeps acting with a user's authority after the request that
    created it: every model with a `created_by`/`configured_by`/owner FK that grants access
    *or keeps receiving data*. That includes outbound subscriptions, such as a webhook
    delivering payloads to a URL the creator chose. A revocation helper's own docstring
    ("the two durable grants") is a list that froze when it was written; treat it as the
    thing under audit, not the denominator.
  - Check the matrix against the user-facing claim too. If the docs promise a reset "signs
    the account out of every device", every live-session column must be ✔ for that row.
- **Deployment renderings** — the same config rendered by chart, compose, and a baked image
  will drift. Check the *recommended production path* explicitly; it is frequently the least
  hardened, because hardening lands on whichever rendering the reporter was using.
- **Read vs write gates on the same resource** — a policy enforced when serving is not
  necessarily enforced when minting, and vice versa.
- **Write paths to the same model** — REST viewset, sync upload, CSV/Jira/MS Project import,
  template apply, and service-layer helpers can each create, update, or delete the same rows.
  Each must apply the same permission gates **and** the same post-write side effects:
  parent/rollup resyncs, shadow-value restores, broadcasts, audit rows. When a gate or a
  post-write hook is added to one path, grep for every other writer of that model and confirm
  the change landed there too, or that the divergence is deliberate and documented at both
  sites. Distrust a comment that claims parity ("matches TaskViewSet create"). It records the
  peer as it was when written, and the peer may have gained a gate since.

**Scope a termination guard to the credential's actual authority.** Not every credential
derives authority from a human account: an org- or project-scoped token is an asset of the
project, and revoking it because its minter left breaks unrelated automation. Getting this
wrong converts a security fix into an outage. Decide per credential class whether authority
is personal or organizational, and record the reasoning in the code.

Report the denominator: "checked N members of the set, M diverged."

## Output Format

For each finding:
```
### [SEVERITY] Finding Title
**Location**: file:line or component
**Description**: What the issue is
**Risk**: What could happen if exploited
**Remediation**: How to fix it
**Priority**: Fix now / Fix before release / Track
**Regression test**: path::test_name (required once the finding is confirmed)
```

**A confirmed finding that is fixed lands with a pinned regression test in the same MR.**
"Add it to a follow-up issue" does not fill the field. The test cites the issue number in
its docstring, exercises the specific fail-closed (or fail-open) boundary rather than a
happy path, and has been seen to fail with the guard removed. Where the guard can be
dropped or reordered by a refactor, call it directly as well as over HTTP (the pattern of
`packages/api/tests/apps/integrations/test_auth_guard_branches.py`). A finding that is
reported but not fixed writes `none (not fixed)` and keeps its Priority.

Severities: CRITICAL (exploitable, data exposure), HIGH (likely exploitable),
MEDIUM (defense-in-depth gap), LOW (hardening opportunity), INFO (best practice).

## Apache 2.0 Boundary Security

Enterprise security features (SSO, audit trail, custom roles) must NOT create
security regressions in the community edition. The community edition must be
secure by default without the enterprise package installed. Verify:
- No auth bypass if enterprise middleware is absent
- Default RBAC (5 roles) enforces least-privilege without enterprise custom roles
- Audit logging in community edition (basic change log) works independently
