# Security Policy

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitLab issues.**

Report vulnerabilities privately through either channel:

- **Email** — **security@trueppm.com** (preferred).
- **Confidential GitLab issue** — open an issue in [`trueppm/trueppm`](https://gitlab.com/trueppm/trueppm/-/issues/new) and tick **"This issue is confidential"** so it is visible only to project members. Use this if you cannot send email or want the discussion tracked in GitLab.

Include:
- Description of the vulnerability and its potential impact
- Steps to reproduce or a proof-of-concept
- Affected version(s)
- Any suggested mitigations you have identified

### Response timeline

| Stage | Target |
|-------|--------|
| Acknowledgement | 2 business days |
| Initial assessment | 5 business days |
| Status update | Every 7 days until resolved |
| Fix merged to `main` | Within 30 days for Critical/High; 90 days for Medium/Low |
| Fix released | In the next release of the line under development — see [Release cadence](#release-cadence) |

The two are deliberately separate rows. Until maintenance releases begin (see
[Supported Versions](#supported-versions)), a merged fix reaches you when the next
release of the line under development is cut, not on its own clock. If you need the fix
sooner than that, `main` carries it and is buildable — say so in the report thread and
we will tell you the commit.

We will credit reporters in the release notes unless anonymity is requested.

### Safe harbor

We support responsible security research and want to make it safe to report
what you find. We will **not** pursue or support legal action against you for
security research and vulnerability disclosure conducted in good faith and
consistent with this policy — that is, research that:

- respects user privacy and does not access, modify, or destroy data beyond the
  minimum needed to demonstrate the vulnerability;
- does not degrade, disrupt, or deny service to others (no denial-of-service,
  no automated high-volume scanning against shared infrastructure);
- targets only assets in the [Scope](#scope) section below, on infrastructure
  you own or are explicitly authorized to test; and
- gives us a reasonable opportunity to remediate before any public disclosure.

If you are unsure whether a specific test is authorized, ask first at
**security@trueppm.com** and we will clarify. This safe harbor does not extend
to actions that violate applicable law, and it does not waive the rights of
third parties who are not party to this policy.

## Supported Versions

TruePPM is under active development. **Run the latest 0.5.0 alpha** (0.5.0-alpha.3 as
of 2026-12-25), not 0.4.0.

| Version | Security patches |
|---------|-----------------|
| `main` (unreleased) | ✅ Fixes land here first |
| Latest 0.5.0 alpha | ⚠️ Fixed forward — patched by the next release, not by backport |
| 0.4.x | ❌ No patch release by default; considered only on request (see below) |
| Any other earlier tag | ❌ No support |

**Today, "supported" means fixed forward.** A security fix is merged to `main` and ships
in the next release of the line under development. Running the latest tag means running
a build that does not yet carry the fixes merged since it was cut — check
[`docs/maintainers/security-release-cadence.md`](docs/maintainers/security-release-cadence.md)
or `changelog.d/*.security.md` on `main` for what is outstanding, or build from `main`.

**0.4.x.** We do not cut a 0.4.x patch release by default. A 0.4.x patch is considered
only when a user files a bug report and specifically asks for it.

**Maintenance releases.** Starting with 0.5.0, maintenance releases may begin if there is
demand. At the latest, they will begin with 0.8. We will state how many release lines are
maintained, and for how long, when maintenance releases begin. This replaces the earlier
statement that the two most recent minor versions would receive security backports once
`1.0.0` is released.

## Disclosure Policy

TruePPM follows **coordinated disclosure**:

1. Reporter submits privately.
2. We confirm, investigate, and develop a fix.
3. We agree on a disclosure date — typically 90 days from report, sooner if a fix is ready.
4. We publish a GitLab Security Advisory naming the fixing commit. The fix ships in the
   next release of the line under development. By default we do not cut a patch release
   against an older tag (see [Supported Versions](#supported-versions)).
5. Reporter may publish their own write-up after the advisory is public.

## Release cadence

**We cut an out-of-band release when a fix changes the artifact you are running.**

That release belongs to the line under development. A 0.4.x patch is considered only when
a user files a bug report and specifically asks for it. Maintenance releases may begin
with 0.5.0 if there is demand, and will begin with 0.8 at the latest.

Severity is not the trigger, and this catches people out, so it is worth being explicit:

- A HIGH advisory in a **build-toolchain** package — a `devDependency`, a lockfile-only
  transitive under eslint/babel/metro/Astro, anything reached only by the documentation
  site — runs on the machine that compiles the release, never inside it. If you are
  running a released image, you were never exposed. We land the bump and move on; there
  is no release.
- A MODERATE in **shipped runtime code** — `packages/api`, `packages/web`,
  `packages/scheduler`, `packages/mcp`, `packages/mobile`, `packages/helm`, or a
  dependency any of them actually loads — is in the artifact on your cluster. That is
  what a release is for.

If you are unsure which side a given advisory falls on, ask at **security@trueppm.com**
and we will tell you. The maintainer-side rule, the worked edge cases, and the triage of
every pending fix are in
[`docs/maintainers/security-release-cadence.md`](docs/maintainers/security-release-cadence.md).

## Security fixes in 0.5.0-alpha.3

0.5.0-alpha.3 carries these security fixes made since `v0.5.0-alpha.2`. The full text of
each is under "Security" in the `0.5.0-alpha.3` section of [`CHANGELOG.md`](CHANGELOG.md).

- **MCP over HTTP or SSE** authenticates each client with its own `mcp:read` token
  (`--auth per-client`, the new default there), and calls run as that person. A shared
  token is refused on a non-loopback `--host`. **Action needed** if you relied on
  `TRUEPPM_API_TOKEN` on those transports; stdio is unchanged.
- **Project and program exports** refuse every API token. Run them from a signed-in session.
- **Task history and the board activity feed** withhold assignee names from readers below
  project Admin, as the project history does.
- **Retro carry-over pull** applies the sprint-composition guardrails, so an
  Owner-escalated block can no longer be skipped that way.
- **Agent tokens** are served finish causes on the baseline variance read, and
  `input_hash`, only where they can read the data behind them.
- **Simulation run history** shows who started a run only to the audience the
  run-attribution setting allows.
- **Schedule computation on reads** shares one concurrency bound across more endpoints,
  and `monte_carlo(deadline=...)` checks its deadline in more phases.
- **Chart images** for the CloudNativePG operand are pinned by digest.

Dependency advisories cleared: GHSA-6746-99mh-37fc (`axios`), GHSA-rfgr-cjwv-66j6
(`semver`), GHSA-67xj-gfww-g738 (`postcss-selector-parser`), GHSA-xmww-55xg-h3vc
(`sqlparse`), GHSA-mc5p-3gj7-h877 (`es-toolkit`), and, in test or docs-build tooling only,
GHSA-42h4-gpjh-8xhf (`domutils`) and GHSA-wp8c-jm64-5g84 (`parse5`).

**If you run the development stack from source**, update it: `vite` moves from 8.1.6 to 8.4.4
to clear GHSA-p4f5-76q4-ffq7 (critical), remote code execution through a development server
that is reachable from the network. The published web image does not run that server.

## Security fixes in 0.5.0-alpha.2

0.5.0-alpha.2 carries these security fixes made since `v0.5.0-alpha.1`. The numbers are
the `changelog.d/` fragment names.

- **2748** — Role floors on task-creating paths (CSV/Excel import, program backlog pull,
  Enterprise custom roles) now agree with the plan-authoring rule.
- **3784** — API responses send `X-Frame-Options: DENY`, HSTS `preload` can be enabled,
  and `helm install` warns about exposure without an Ingress and without HSTS.
- **4193** — Every successful write made with an API token now appends a row to the
  hash-chained agent-action log.
- **5254** — A write sent after a token refresh is no longer sent as a different user
  when a sibling tab has signed in as someone else. Limits: a token minted on page load
  is not checked unless a 401 was waiting on that refresh, and WebSocket messages are not
  covered.
- **5276** — Task reads by a controlled agent now omit three fields that leaked
  Dependencies or Baselines information it was not granted.
- **5303** — A program export (JSON seed or bundle) includes a member project's
  schedule, time entries, change history and attachments only where the requester holds
  project Admin on that project. Deleted time entries are no longer written to project
  or program bundles.
- **5305** — Invite-link redemption no longer reveals through response time which
  addresses exist.
- **5306** — Template publish preview no longer reaches across programs.
- **5307** — Webhook URLs are reduced to scheme and host for anyone below Admin and for
  `mcp:read` tokens.
- **5308** — `/api/v1/resolve/` and `/api/v1/keys/` now apply the same token checks as
  other token-readable routes.
- **5311** — Program decisions in a project status update are shown only to program
  members.
- **5330** — Django is updated from 5.2.17 to 5.2.20, and the minimum supported version
  is raised to match.

### Django advisories

`v0.4.0` and `v0.5.0-alpha.1` both lock Django 5.2.17. 5.2.20 fixes:

- **GHSA-c7wh-8726-4mmj** (critical, CVE-2026-132092) — SQL injection in `range`/`in`
  lookups whose aliases or key transforms contain `%`.
- **GHSA-fh3p-824r-m74q** (high, CVE-2026-124827) — arbitrary file creation through the
  GIS `RasterField`.

We searched the code of `v0.4.0` and `v0.5.0-alpha.1` and found neither reachable. This is
a code search, not a proof:

- There is no use of `django.contrib.gis` or `RasterField`.
- Every `__in`/`__range` lookup uses a field name or alias that is a fixed literal in
  code. The JSON key lookups used in `range`/`in` filters (in
  `apps/integrations/tasks.py`, and from the 0.5 alpha in
  `apps/workspace/capabilities.py`) use constant keys. No alias or key containing `%`
  comes from user input.

Upgrading is still recommended.

## Scope

In scope: the TruePPM API (`packages/api`), web frontend (`packages/web`), scheduling engine (`packages/scheduler`), Helm chart (`packages/helm`), and the Docker Compose production stack.

Out of scope: the documentation website itself (`packages/website`), third-party dependencies (report those upstream), and findings that require physical access to the host.

## Threat model: the refusal guards and the agent-action chain

This section states what two mechanisms defend against, and what they do not. It
describes the code as it is on `main`; anything not yet shipped is in future tense and
names its issue. It is a model of the mechanisms, not an audit of the product, and it
is not a certification.

### What exists today, and what does not

* **Refusal guards (pause and capability scope ship in 0.5).** An agent is a personal
  API token that carries `mcp:read` and not a full scope. Its calls pass guards that
  refuse with a typed envelope: a paused agent (`agent_paused`), a read outside the
  agent's capability scope (`capability_scope`), and a token that fails identity checks
  (`token_identity`). The pause and per-area scope guards are on `main` and in the
  0.5.0 alpha tags, not in v0.4.0; they ship in 0.5. The scope is a per-area
  grant (schedule, dependencies, resources, baselines); the effective scope is the grant
  intersected with the principal's *current* roles, evaluated on every call and never
  cached (`apps/projects/agent_scope.py`). `write` will not be grantable in 0.5, and
  that refusal is enforced on the server, not by the UI.
* **Scheduling refusals (not shipped).** The constraints that would refuse an
  infeasible *schedule change* (`graph_validation`, `sprint_sovereignty`, `rollup_lock`,
  `engine_referee`) are reserved codes with no producer. They will ship with the gated
  write path in 0.6 (ADR-0362). Until then the engine refuses nothing on an agent's
  behalf, because an agent cannot write.
* **The `AgentAction` chain (shipped).** Each agent read or refusal that the guards
  record is appended as one row. From 0.5.0-alpha.2 (not in earlier tags), each
  successful write made with an API token also appends one row, in the same database
  transaction as the write; a bulk request is one row naming every object it touched.
  Human session writes stay out of the log. Each row stores a gap-free `sequence` and
  `record_hash = sha256(prev_hash || canonical(record))`
  (`apps/agents/canonical.py`, `services.py`). Appends are serialized under a lock on
  a singleton chain head and are fail-closed: if the append fails, the request rolls
  back. Refusal rows are written after the request transaction closes so a refusal's
  rollback does not discard them (`apps/agents/middleware.py`).

### Assets

* The plan of record (tasks, dependencies, baselines, resource data).
* The agent-action chain.
* API tokens: they authenticate agents and are bearer credentials.

### Actors

1. An agent acting within its token's scope.
2. An agent attempting reads outside its scope, or after being paused or revoked.
3. A token holder using a full-scope token through the REST API.
4. An operator with write access to the database.

### What the mechanisms guarantee

| Guarantee | Basis |
|---|---|
| A controlled agent can read only what its principal can read, narrowed by its per-area grant. Demoting the principal shrinks the agent on the next call. | `effective_scope`, `can_read_area`; `tests/apps/agents/test_agent_control_plane.py` |
| A grant cannot be raised above the principal's ceiling, whoever edits it, and `write` cannot be granted. | `validate_grant`; same test file |
| Pause and revoke take effect on the next call. The paused-agent message never names the person who paused it. | same test file |
| A refusal reveals only the caller's own credential state (`DISCLOSABLE_CONSTRAINTS`), never the existence or state of a resource the caller cannot read. | `apps/agents/refusal.py` |
| Humans and agents are refused by the same role checks: an agent token resolves to its owner, so each view's own RBAC applies on top of the scope. | `test_agent_never_exceeds_principal_and_demotion_shrinks_it` in `tests/apps/agents/test_agent_control_plane.py`; `agent_scope.py` module docstring |
| `manage.py audit_verify` *detects* edits to a row, reordering, gaps, and deleted rows, including a prune that left no checkpoint. | `apps/agents/services.py` (`verify_chain`), `management/commands/audit_verify.py` |

### What the mechanisms do not guarantee

* **Tamper-proof against a database writer.** The chain is a local integrity check.
  An operator with database write access can prune history and write a matching
  checkpoint, or recompute every hash after an edit; `audit_verify` cannot tell. The
  checkpoint is an unauthenticated continuity anchor, not a signature. Third-party
  proof that history was not truncated is an Enterprise capability
  (trueppm/trueppm-enterprise#189).
* **Coverage of every credential.** Successful API-token writes are in the chain from
  0.5.0-alpha.2; earlier tags do not record them, and human session writes are never
  recorded. A full-scope personal token (`api:full`, and `legacy:full` on tokens
  minted earlier) acts as its owner with that owner's full permissions, is not governed
  by the capability scope, and is not an agent for the pause control. Mint `mcp:read`
  tokens for agents.
* **Data an agent was legitimately given.** Scope limits what an agent can read; it
  cannot limit what the agent does with it afterwards, such as relaying it to a
  third party.
* **Commitment fields in the forecast reads.** The project forecast, the latest Monte
  Carlo result and the Monte Carlo what-if (`/forecast/`, `/monte-carlo/latest/`,
  `/monte-carlo/whatif/`) are Schedule-area reads that still return
  `commitment_date`, `commitment_source` and the `p80_delta_vs_commitment_*` fields
  to an agent without Baselines read. The commitment date is the active baseline's
  finish when one exists, so these reads disclose it. Withholding them is #5202.

### Out of scope

Compromise of the host or the secrets store, theft of a token from the agent's own
machine, and denial of service by a token holder who is within their rate limits.

### Review

Review this section when the gated write path (0.6) ships its scheduling refusals,
and whenever the chain's canonical fields change.

## Automated security checks

Every merge request and every push to `main` runs a layered set of automated,
merge-blocking checks so security regressions are caught before release:

| Check | Tool | What it catches |
|-------|------|-----------------|
| Secret scanning | gitleaks | Hardcoded credentials, keys, and tokens (also a pre-commit hook) |
| Static analysis (SAST) | bandit, semgrep | Insecure Python/JS/TS/Django patterns |
| Dependency CVEs (SCA) | osv-scanner, cargo-deny | Known-vulnerable Python, npm, and Rust dependencies |
| Container / IaC | trivy | Dockerfile and Helm misconfigurations; image CVEs before push |
| License compliance | pip-licenses, license-checker, cargo-deny | Copyleft licenses incompatible with the Apache-2.0 core |

These are enforcement gates, not advisories: a pipeline that surfaces an
unignored finding blocks the merge. Suppressions are scoped and documented in
the relevant config (`.gitleaks.toml`, `osv-scanner.toml`, `.trivyignore.yaml`,
`deny.toml`) so they stay auditable rather than silently masking findings.

## Supply-chain verification

Every published artifact — the `api`/`web` container images, the Helm chart,
and the `trueppm-scheduler` / `trueppm-mcp` / `trueppm-api` PyPI packages — is
Cosign-signed (or PEP 740-attested, for the PyPI packages) via GitLab OIDC
Trusted Publishing, with no static upload token on any publish path (`#3943`
closed this gap for `trueppm-api`; that release job is unproven until the next
`v*` tag, so `trueppm-api` versions through `0.4.0-beta.3` predate it and carry
no attestation). The images, the Helm chart, and the `trueppm-scheduler` /
`trueppm-mcp` packages also carry a CycloneDX SBOM; `trueppm-api` does not yet.
For the verification commands and a table of exactly where each artifact's
SBOM lives, see
[**Supply-chain verification**](https://docs.trueppm.com/administration/security/#supply-chain-verification)
in the docs.

## Acknowledgements

We gratefully acknowledge all responsible disclosures. A Hall of Fame will be maintained here once contributions are received.
