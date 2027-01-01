# TruePPM — Project Intelligence

## About
Self-hosted open-core Project, Program, and Portfolio Management (P3M) platform. Built with Django 5.2, Django REST Framework, React 19 + TypeScript, and PostgreSQL. Scheduling-first alternative to MS Project and Planview — CPM is the engine, not a bolt-on; agile boards and sprints are an overlay on the schedule rather than the primary workflow. The scheduling engine ships as a standalone Apache 2.0 Python package on PyPI (`trueppm-scheduler`). Features: CPM (all 4 dependency types, lag counted in calendar days with the result snapped forward to a working day, cycle detection), Monte Carlo risk analysis (P50/P80/P95), custom canvas Gantt renderer, Kanban boards and sprint lifecycle (plan/activate/close) layered on the schedule, real-time collaboration via WebSockets, 5-role RBAC per project (Owner/Admin/Scheduler/Member/Viewer), offline sync protocol (WatermelonDB-compatible delta with tombstones), MS Project import/export (MSPDI XML (`.mpp` only where an operator installs MPXJ; the shipped image does not); start-no-earlier-than is the only constraint carried (a Must Start On becomes one, with a warning), other constraint types and baselines are dropped with an import warning, and deadlines round-trip from 0.5), time tracking, baselines, basic single sign-on (OIDC/OAuth login against your own IdP), and production-ready Helm 3 chart for Kubernetes. Community edition is Apache 2.0; Enterprise adds portfolio governance, org identity governance (SAML/SCIM/LDAP directory sync, enforced org-wide SSO), cross-program resource leveling, and approval workflows.

- **Company**: MacroDream, LLC — the umbrella for all MacroDream projects; TruePPM is one of its products | trueppm.com
- **Copyright**: MacroDream, LLC and contributors (see `NOTICE`). `LICENSE` carries the Apache 2.0 text verbatim — never fill in its appendix
- **Publisher**: Kelly Hair personally, not MacroDream, LLC, on the published packages (`trueppm-scheduler`, `trueppm-mcp`, and `trueppm-api` on PyPI: `authors`, owning account) and in the scheduler's citation metadata (`CITATION.cff`, `.zenodo.json`, `paper.md`). There are no org accounts yet — do not add a company affiliation. The one open question is the JOSS paper's affiliation, which is settled at submission (see `packages/scheduler/PUBLISHING.md`)
- **Trademarks**: the TruePPM name and marks belong to MacroDream, LLC (`packages/web/brand/TRADEMARK.md`; canonical copy in `trueppm-web`). MacroDream, LLC's ownership of the code and marks depends on a written IP assignment from Kelly Hair; do not treat "Kelly Hair as publisher" as contradicting it — author, publisher, and owner are separate roles
- **License**: Community edition is Apache 2.0. Enterprise features are proprietary.
- **Repos**: `trueppm/trueppm-suite` (OSS), `trueppm/trueppm-enterprise` (proprietary)

## Path-scoped rules (`.claude/rules/`)

Rules that apply to one tree live in `.claude/rules/*.md` and are loaded by Claude Code only when a matching file is read, written or edited **under the directory the session started in**. A session or subagent started in the main checkout and working in a sibling worktree (`../trueppm-wt/...`, every `/wave` implementer) gets **none** of them automatically, and nor does `grep` or `sed -i` on a matching file. So each pointer below is an instruction: **Read the named file from your own worktree before you touch that tree.** Nested `CLAUDE.md` files do not load there either: also Read `packages/web/CLAUDE.md` for `packages/web/**`, and `packages/api/CLAUDE.md` for `packages/api/**`. Evidence: `docs/harness/claude-rules-loading.md`.

## Architecture

### Monorepo Structure
```
trueppm-suite/
├── packages/
│   ├── scheduler/       # trueppm-scheduler (Python, pip package, Apache 2.0)
│   ├── wasm-scheduler/  # Rust + petgraph CPM engine, compiled to WASM (wasm-pack)
│   │                    #   RETIRING after the 0.5 tag (ADR-1573): add no new features
│   ├── api/             # Django 5.2 REST + Channels backend; also published as
│   │                    #   trueppm-api on PyPI (installable library, v* tags)
│   ├── web/             # React 19 + TypeScript + Vite frontend
│   ├── mobile/          # React Native app scaffold — nav shell + typed boundaries;
│   │                    #   offline layer is #41, no native projects yet (see its README)
│   ├── mcp/             # trueppm-mcp — read-only MCP server (Apache 2.0)
│   ├── helm/            # Helm 3 chart for Kubernetes deployment
│   └── website/         # Docusaurus documentation site
├── docs/                # ADRs (source of record; mirrored into website)
├── .claude/             # Claude Code skills and commands
└── CLAUDE.md            # This file
```

### Tech Stack (do not deviate without explicit approval)
| Layer | Technology | Version |
|-------|-----------|---------|
| API | Django + DRF | 5.2 LTS / 3.15+ |
| Real-time | Django Channels | 4.x |
| Queue | Celery + Valkey (Redis-compatible) | 5.4+ / 8+ |
| Database | PostgreSQL | 16+ |
| Cache | Valkey (Redis-compatible) | 8+ |
| Web UI | React + TypeScript + Vite | 19 / 5.x / 8 |
| Schedule view | Custom canvas renderer (packages/web/src/features/schedule/engine/) | — |
| E2E tests | Playwright | latest |
| Scheduler | Python (numpy + in-package dependency graph) | — |
| WASM scheduler (retiring after 0.5, ADR-1573) | Rust (petgraph) + wasm-pack — gates: `wasm:lint` (clippy `-D warnings`), `wasm:test` (the Python-side fixture check is `scheduler:snapshot-regression`), `wasm:license-check` (cargo-deny `deny.toml`) | 1.85 |
| Auth | django-allauth + simplejwt | — |
| Deploy | Helm 3 on Kubernetes | — |

### Key Design Principles
1. **API-First**: Every feature is a REST or WebSocket endpoint first. Web and mobile are API consumers with no privileged access. If it's not in the API, it doesn't exist. **Boundary (ADR-0599):** this governs *authoritative* state — the real value of any persisted fact, including every scheduled date and forecast, is computed server-side and reached over the API. Three narrow paths run outside the API on purpose: the interactive Gantt drag/keyboard **preview** (recomputes locally for 60fps, never persisted, server reconciles on commit), **offline on-device recompute** (no network → no API; the Rust/WASM engine is kept in CI conformance with the Python engine until it is removed after the 0.5 tag per ADR-1573, which ends this path; do not build on it), and the **engine-as-library** (`trueppm-scheduler`). The invariant that keeps them safe: the server always has the last word — client compute is preview or offline stand-in, never source of truth. Do not read the slogan as forbidding these.
2. **Mobile-First**: Design from mobile constraints upward. Offline works. Touch is primary. Bandwidth is limited.
3. **Apache 2.0 boundary is sacred**: The community edition NEVER imports from `trueppm-enterprise`. The dependency is one-way: enterprise → core. Verify with `make enterprise-boundary-check` (also `boundary:imports` in CI, and part of `make pre-push`). A plain `grep -r "trueppm_enterprise" packages/` is **not** the check — the tree legitimately carries prose that names the package in extension-point docstrings and ADR pointers; the gate matches import syntax and quoted module paths and ignores comments (#2603).
4. **Domain apps import downward only**: `packages/api/app-layering.toml` assigns each app under `apps/` to a layer, lowest first: foundation (`idempotency`, `taskruns`) → core, lateral (`access`, `profiles`, `teams`, `workspace`, `projects`, `notifications`, `scheduling`, `resources`, `timetracking`, `sync`) → satellite, lateral (importers, `integrations`, `webhooks`, `agents`, `sso`, `history`, `workflow_engine`) → reporting (`observability`). An app may import its own layer if lateral, a lower layer, and `platform` (`core`, `fields`, `permissions`, `workflows`); never a higher layer, and `platform` imports no app. The baseline (`packages/api/app-layering-baseline.txt`, ~88 sites) holds the existing violations, mostly upward leaks (`access`→`agents`, `projects`→`integrations`/`agents`/`webhooks`/importers, `platform`→apps, X→`observability`); it is a count-based ceiling that can only shrink: `--update-baseline` refuses to raise it, and the gate fails if a count rose against the merge base unless the edge carries a new `# raise-ok: <reason>` on the line above it in the baseline file (honored only while new relative to the base copy; it is a self-grant in the file it guards, a rubber stamp that removes the silence, like `# layering-ok:`). New edges always fail; within an edge, a fixed site that was not locked in (`--update-baseline`) can be reused by a new violation, so lock fixes in. Verify with `make app-layering-check` (also `api:app-layering` in CI and part of `make pre-push`); opt a deliberate site out with `# layering-ok: <reason>` (required reason; blank line ends the comment block). A new app directory must be assigned a layer or the gate fails (#4887).
5. **The API never reimplements engine math**: sampled, scheduled or derived values are `trueppm_scheduler` calls; `make api-engine-boundary-check` (CI `lint:api-engine-boundary`, in `make pre-push`) fails a new `np.random`/`random.`/percentile/`timedelta(days=` outside the ratcheted `packages/api/api-engine-boundary-allowlist.txt`. See `docs/harness/api-engine-boundary.md` (#4688).
6. **`transaction.on_commit` never dispatches Celery without an outbox row**: `make on-commit-durability-check` (CI `lint:on-commit-durability`, in `make pre-push`) classifies every callback against `packages/api/on-commit-registry.txt` (outbox helpers, best-effort primitives) and fails a new `hole`/`unclassified` callsite beyond `packages/api/on-commit-baseline.txt`, whose counts are ratcheted: the file is compared with its merge-base copy and a raised count or new entry fails unless marked `# raise-ok: <reason>` (a self-grant a reviewer must read in the diff). A baselined entry is *not* an audited-safe one, and cross-file callees are not expanded. See `docs/harness/on-commit-durability.md` (#2473).

## Code Conventions

### Python (scheduler, packages/api)
- Python 3.11+
- Formatter: ruff format
- Linter: ruff check
- Type checker: mypy --strict
- Tests: pytest with pytest-django for API, plain pytest for scheduler
- Imports: isort compatible (ruff handles this)
- Docstrings: Google style
- All models use UUID primary keys
- All synced models include `server_version = models.BigIntegerField()`
- `bulk_create` skips `save()`, so a `VersionedModel` inserted that way publishes `server_version = 0` unless you set `server_version=1` yourself (and `sync_seq`, ADR-0686). `make bulk-create-server-version-check` / `api:bulk-create-server-version` fails the push otherwise; opt out with `# safe-bulk-create: <reason>`. It cannot see a receiver held in a variable (`model.objects`) — it prints that count
- Django apps: one app per domain (projects, resources, scheduling, sync, auth)

### TypeScript (packages/web)
- Strict mode enabled
- Formatter: prettier
- Linter: eslint with typescript-eslint
- Unit tests: vitest (`packages/web/src/**/*.test.ts`)
- E2E tests: Playwright (`packages/web/e2e/**/*.spec.ts`) — run via `web:e2e` CI job
- Components: functional only, no class components
- State: Zustand for client state, TanStack Query for server state
- Styling: Tailwind CSS with Design System v2 tokens (shell v2, the `p1` family). The `brand` skill (`.claude/skills/brand/SKILL.md`) is the one description; it points to the source of each value
- No `any` types. Use `unknown` and narrow.
- Shared types: `packages/web/src/api/types.ts` is **hand-maintained**, not generated (#2609). The `generate:types` script exists but emits a different (paths/components) shape that breaks the build — do not run it blindly. When the API schema changes, update the affected interfaces by hand and check them against `docs/api/openapi.json`. **`types.ts` has a narrow drift gate (#2633)**: `scripts/check-web-types-drift.py` (`lint:web-types-drift`, `make web-types-drift-check`) fails when a field that both an interface and its mapped component schema declare disagrees on primitive kind (number/string/boolean/array/object). It reads `src/api/types.ts`, `src/types/index.ts`, every non-test `use*.ts[x]` hook file and `features/project/overviewMetrics.ts` (#4484), but in those only an interface whose name maps to a component (or an `ALIASES` entry) is compared: ~410 hook-local interfaces with no schema-name match are not compared or listed, and non-hook feature files and `lib/` are not read at all (9 schema-named interfaces in 5 files sit outside it). It does not check missing/extra fields, nullability, enums or formats, so a green run is not "types.ts matches the server" — see the file's own header. User ids are integer PKs everywhere except `/auth/me/`'s `id` and the comment/mention author payloads, which carry the same PK as a decimal string: compare across them with `isSameUser` (`src/lib/userId.ts`), never `===`
- Read [`.claude/rules/e2e.md`](.claude/rules/e2e.md) before writing a Playwright mock or spec, or changing an API response shape that one fulfills. The e2e mocks are validated against `docs/api/openapi.json` at test time: decide whether the mock or the schema is wrong before editing either.

### Git
- Branch naming: `feat/`, `fix/`, `docs/`, `chore/` prefix + short description (e.g. `feat/cpm-engine`, `fix/sync-conflict`)
- Commit format: conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `refactor:`, `perf:`, `ci:`)
- Scopes: `scheduler`, `api`, `web`, `helm`, `sync`, `docs`, `ci`
- MR template: description, testing done, screenshots if UI, issue link
- All MRs require: passing CI, no type errors, no lint errors, test coverage ≥ 80%
- Test coverage by layer — all three apply to any feature that touches that layer:
  - **API** (pytest): new endpoints, serializers, permission gates, edge cases
  - **Web units** (vitest): new hooks, utility functions, client-side logic
  - **E2E** (Playwright, `packages/web/e2e/`): golden path + one error/empty state for every new user-visible flow or API-backed component
- MR descriptions and multi-line commit bodies use heredoc syntax — never inline `\n` literals

## Build & Run

```bash
# First-time setup
make setup    # installs git hooks via pre-commit
make doctor   # verifies all prerequisites

# Development (Docker Compose)
make up       # docker compose up -d
# Web UI: http://localhost:5173
# API:    http://localhost:8000
# PostgreSQL: localhost:5432
# Valkey:     localhost:6379  (Redis-compatible; container is named `valkey`)

# Common tasks (Makefile wraps per-package commands)
make lint         # ruff + eslint across all packages (incl. ruff format --check)
make typecheck    # mypy + tsc across all packages
make test         # pytest + vitest across all packages
make build        # web bundle

# Pre-push gate — run before every `git push`. Mirrors the CI jobs that
# block MR pipelines (lint, typecheck, makemigrations --check, openapi
# schema drift). Catches the failures CI catches, but locally and in
# seconds rather than minutes.
make pre-push     # lint + typecheck + migrations-check + schema-check + role-route-matrix (only on route-surface changes or an unresolvable origin/main; needs the dev Postgres)

# Or run per-package directly:
cd packages/scheduler && pytest     # scheduler
cd packages/api && pytest           # API
cd packages/web && npm test         # web (vitest)
```

## General Conventions

- **Never commit or push directly to `main`** — all changes go through a feature branch and MR, including docs, chores, and hotfixes. The single exception is the release commit: `scripts/release.sh` commits the version bump on `main`, and `/release` pushes it directly (see below)
- **Never merge an MR with a failing pipeline** — GitLab's "Pipelines must succeed" (`only_allow_merge_if_pipeline_succeeds = true`) is **required** and must be on, with the merge method "Merge commit with semi-linear history" (`merge_method = rebase_merge`). Do not attempt to work around either. Check both before relying on them: `glab api projects/trueppm%2Ftrueppm` (the API returned `false` / `merge` when #5086 was filed). Together they are what lets a main merge push skip the suites the MR pipeline already ran (`docs/harness/reduced-main-pipeline.md`). Fix the root cause on the branch and let CI re-run.
- **Always run `make pre-push` before `git push`** — this runs the fast CI gates locally (lint with `ruff format --check`, typecheck, `makemigrations --check`, openapi schema drift, and the RBAC role-route-matrix oracle via `make role-route-matrix-check` — change-gated to route-surface files (`urls.py`, `*views*.py`, `permissions*.py`, `*viewsets*`, `packages/api/tests/apps/access/`, `packages/api/pyproject.toml`), ~90 s when it runs, and it runs rather than skips when `origin/main` cannot be resolved (it never skips on an unknown base), needs a reachable Postgres: it fails with the fix if `DATABASE_URL` is unreachable, and uses the worktree's `TRUEPPM_TEST_DB` so source `.envrc` first; #3666). Pre-commit installs a pre-push hook that runs this automatically; if you have not run `make setup`, run `make pre-push` manually. Pushing without it leaks lint/migration/schema failures into CI and burns review cycles. Diff-coverage is deliberately **not** part of `make pre-push` (it was too slow at ~7 minutes per push); CI still enforces the coverage gate, and you can run `make coverage-diff` locally on demand if you want to check before pushing.
- **Run new or modified Playwright specs locally before pushing** — `cd packages/web && npx playwright test e2e/<spec>.spec.ts`. E2E specs cannot be type-checked into correctness: wrong locator roles (`role="switch"` vs `"checkbox"`), strict-mode text collisions, and stateless mocks all pass `tsc` silently and only surface at CI runtime. Running locally catches these in seconds. If the full suite is too slow, run only the affected spec file.
- Read [`.claude/rules/e2e.md`](.claude/rules/e2e.md) before touching `packages/web/e2e/` or any user-visible UI surface in `packages/web/src/`. Grep `packages/web/e2e/` for the old text, role or key BEFORE you commit a UI change, mock every endpoint a page reads with its real shape (never lean on the catch-all), and `await` every Playwright call.
- **Static-analysis parity — CodeQL "Code Quality" mirror-scans `main` post-hoc; keep the local gates ahead of it.** GitHub's `security-and-quality` CodeQL suite runs on the GitHub mirror only (it is **not** part of the GitLab pre-merge gate), so its maintainability findings surface *after* merge on `main`. Two rules keep it green at the source; do not remove them: (1) **TS dead initializers** — `let x = init` where `init` is overwritten before any read — are caught by core **`no-useless-assignment`** in `packages/web/eslint.config.js` (`no-unused-vars` misses them because the var *is* read later); (2) Python has **no clean local analog** — ruff/pyflakes' `F841` is function-local and both it and `RUF059` honor the `_`-prefixed/`dummy-variable` throwaway convention that CodeQL ignores, and neither flags unused *module-level* names. So for the Python classes (unused module globals, `_`-prefixed unused test locals, imports used only inside `cast("Name", …)` string annotations) **CodeQL stays the authority — remediate reactively**: delete genuinely dead code, add `__all__` to intentional re-export shims, move type-only imports under `if TYPE_CHECKING:`, and dismiss verified false positives in the Code Quality UI. **Most CodeQL "unused" hits on this codebase are false positives** (cross-module use, `choices=` constants, `cast("…")` forward-refs under `from __future__ import annotations`, and idempotency guards read via an `if _flag: return` at the top of the function) — always grep the whole tree and confirm a symbol is truly unreferenced before deleting it (#2067).
- **`# codeql[rule-id]` / `// codeql[rule-id]` comments suppress nothing — they are greppable human notes.** Roughly thirty of them sit in the tree, and the findings they annotate are all still listed as open on `/security/quality`. GitHub code scanning does not honor inline CodeQL suppression comments, and our CodeQL runs under **default setup** (analysis key `dynamic/github-code-scanning/codeql`; there is no `.github/workflows/codeql.yml`), so there is no `query-filters` config lever either. Keep writing the comments if they help the next reader — but **the only mechanism that actually clears a false positive is Dismiss in the Code Quality UI**, and a dismissal has to be redone if a re-scan reopens the alert. Do not "fix" real code to appease a rule you have already verified is wrong. If a rule becomes a recurring tax, the escalation is migrating to CodeQL **advanced setup** with a `codeql-config.yml` `query-filters` block that excludes it (#2475).
- Read [`.claude/rules/docs.md`](.claude/rules/docs.md) before editing anything under `packages/website/` or a Playwright version pin. `astro build` exits 0 with a page body missing; the four Playwright pins move together.
- **Use `scripts/wt new <issue>` for any new-issue work** when another branch is in flight (uncommitted changes, unpushed commits, or any parallel agent session). The script creates a per-issue git worktree at `../trueppm-wt/<branch-leaf>/` with symlinked `packages/api/.venv` and `packages/web/node_modules` and an `.envrc` that exports `COMPOSE_PROJECT_NAME=trueppm-dev` (the `name:` pin in `docker-compose.yml`; prod pins `trueppm`, demo `trueppm-demo` — #3928) so `make pre-push` finds the shared Docker stack. The env var **overrides** a compose `name:` pin, so it must match the dev pin exactly. This is the default workflow for multi-issue and multi-agent work because it prevents the branch-flip problem (one agent's `git checkout` swapping the working tree under another agent). For single-focus sessions on a clean main, `git checkout -b` is still fine — the pre-push collision gate (below) backstops it, so a raw-git branch that unknowingly duplicates an in-flight issue is caught at push time before it can open a second MR. WIP cap is 10 active worktrees; clean up with `scripts/wt remove <issue>`. `packages/api/.venv` is the main checkout's venv, so never run `uv sync`/`pip install` from a worktree; `scripts/wt doctor` flags a damaged one (see "Never install dependencies through the symlinks" in `docs/getting-started/parallel-worktrees.md`). Full reference: `docs/getting-started/parallel-worktrees.md`.
  - **Parallel agents may self-serve `wt new`/`wt remove` — the workflow is safe by construction, not by coordination.** Three structural guards make a parallel `wt prune` (or another session's churn) unable to reap your worktree out from under you: (1) `wt new` creates branches with `--no-track` so a fresh, unpushed worktree is never confused with a merged-and-deleted branch (the old false-prune bug); (2) each worktree carries a `.wt-owner` marker and `wt prune` honors a **freshness grace window** (`TRUEPPM_WT_GRACE_MIN`, default 30 min) — younger worktrees are skipped unless `--force`; (3) each worktree's `.envrc` exports a unique `TRUEPPM_TEST_DB=test_trueppm_wt_<slug>`, so parallel `pytest` runs get isolated Postgres test DBs and **no external flock mutex is needed** (honored by `packages/api/src/trueppm_api/settings/dev.py`; source `.envrc` before running pytest so it takes effect). **(4) `git stash` is NOT worktree-scoped — use `scripts/wt stash`.** `refs/stash` lives in the git *common* dir, so every worktree shares one stack: A pushes, B pushes, A pops, and A gets **B's** work — and because `pop` drops what it applies cleanly, B's uncommitted work is gone from the stash and sitting in A's tree, with nothing in either session's output naming it. (A *conflicting* apply keeps the entry; that is the lucky branch of the same bug.) There is no `pre-stash` hook, so nothing can catch it where it happens. `wt stash` / `stash pop|list|apply|drop|show` keep entries under `refs/wt-stash/<worktree>` and never touch `refs/stash`; `wt doctor` warns when `refs/stash` is non-empty while several worktrees are active. Untracked files are not captured (`git stash create` cannot), and `wt stash` says so rather than letting you assume otherwise. For a one-file detour, `cp` aside and back is still simplest (#3110). The `status::wip` GitLab label is a **checked** claim signal, not decoration: `wt new`/`wt claim` set it and refuse an already-claimed issue. Because that in-`wt` guard is bypassed entirely by a plain `git checkout -b feat/<issue>-…`, the **`pre-push-collision-check`** gate (`scripts/check-issue-collision.sh`, wired into `make pre-push` so it runs before the code gates on every push regardless of how the branch was created) re-enforces the claim at the one universal chokepoint: it **blocks the push** when the branch's issue number already has an **open MR from another branch** (the strong, authoritative duplicate signal — override with `TRUEPPM_ALLOW_DUP_MR=1` for legitimate stacked / multi-MR-per-issue work) and **warns** when the issue carries `status::wip` claimed by another worktree that has not opened an MR yet. This is the guard that would have caught the #1985 duplicate (!1352/!1353): the second session's `git checkout -b` bypassed the `wt` lock, and nothing re-checked before it opened a second MR. `wt list` shows issue · age · pushed? per worktree so you can see whose is whose.
- **A `PreToolUse` Bash hook denies what this file forbids agents — force-push (`--force-with-lease` is allowed), `--no-verify`, bare `git stash`, `glab mr merge` (#4868).** `.claude/hooks/pre-bash-deny.sh` tokenizes the command, so `git push origin +main`, `git -C . push -uf` and `glab api -X PUT .../merge` are caught where `permissions.deny` prefix rules are not. **It does NOT enforce the no-push-to-`main` rule**: a plain `git push origin main` / `HEAD:main` (the `/release` commit) is deliberately allowed, so `/release` needs no opt-out, and GitLab branch protection plus the pre-push gate are what stop an unauthorized push. The user-only skills `/mass_merge` and `/release` unlock their few denied commands (`glab mr merge`, `git push --no-verify`, `git reset --hard origin/main`) in the main session through a session-scoped marker that a `UserPromptExpansion` hook writes when the user types the command; that is a guard against mistakes, not proof of a human (the docs do not say whether `/loop` or cross-session slash commands also fire that event) and not a boundary — the sandbox is. If it blocks you, use the sanctioned spelling (`scripts/wt stash`) or ask the user to run it with `! <command>`; never route around it. Reference and decisions: `docs/harness/pre-bash-deny.md`; cases: `scripts/tests/pre-bash-deny.test.sh`.
- **Two `Stop` hooks (`.claude/hooks/on-stop.sh`, `context-nudge.sh`) run at the end of a turn.** `on-stop.sh` can block the turn from ending (exit 2) when production source under `packages/*/src/` was edited after the newest test run in that turn; `context-nudge.sh` only prints a once-per-session context-size hint. Both fail open. Opt out with `TRUEPPM_ON_STOP=off` and `TRUEPPM_CONTEXT_NUDGE=off|N`. Reference: `docs/harness/stop-hooks.md`.
- Workflow for every change:
  1. **Parallel work in progress**: `scripts/wt new <issue>` (creates branch + worktree off latest `origin/main` automatically), then `cd ../trueppm-wt/<branch-leaf> && source .envrc`
  2. **Single-focus work on clean main**: `git checkout main && git pull origin main && git checkout -b <prefix>/<short-description>`
  3. Make changes, commit, push branch
  4. Open the MR targeting `main` — the user runs `/mr`, or an agent runs `glab mr create` directly in the `/mr` skill's format (the `/mr`, `/fix-mr`, and `/release` skills are `disable-model-invocation`, so an agent reproduces their behavior rather than invoking them). Then wait for a **green pipeline** and merge.
  5. After merge: in the main checkout, `scripts/wt prune` (reaps every worktree whose MR merged, then removes `status::wip` from every closed issue still carrying it, worktree or not) or `scripts/wt remove <issue>`. Nothing does this automatically after a GitLab merge; `make pre-push`'s sweep runs only before a push
- **Release commits are the one direct push to `main`.** `scripts/release.sh` refuses to run off `main`. It commits `chore(release): bump version to X.Y.Z` there and creates the three tags locally. `/release` then pushes `main`, waits for that commit's `main` pipeline to go green, and only then pushes the tags. Tag-triggered publish jobs refuse to run until that pipeline is green (`tag:wait-for-main`). Only a user invoking `/release` authorizes this push; it is not a pattern for anything else
- **Most static lint/docs gates are CHECKS inside aggregate CI jobs, not jobs of their own (#5090 delivered this).** GitLab caps the jobs active across concurrent pipelines; #5090 folded ~45 single-script gates into `lint:repo-static` and `docs:static`; #5097 added per-package aggregates (`api:static`, `api:analyze`, `scheduler:lint`, `scheduler:post-test`, `wasm:check`, `mobile:static`, `web:static`, `security:static`, `helm:template`, `mcp:test`) so MR pipelines stay under that cap; #5097 added `ci:static` (the four path-scoped CI-config gates), `lock:check` (every `uv lock --check` plus the scheduler sdist check), `security:bandit` and folded `web:type-check` into `web:build` and `scheduler:sbom` into `scheduler:post-test`. A gate name cited anywhere in this repo (`lint:web-types-drift`, `docs:version-accuracy`, `boundary:imports`, ...) is now the **check name**: find it as `=== CHECK <name>` / `=== FAIL <name>` in the aggregate's log, which keeps running past a failure and lists every failed check at the end (`scripts/ci/step.sh`, self-tested by `scripts/tests/ci-step.test.sh`). Add a new gate by appending `bash scripts/ci/step.sh <name> <command>` lines (self-test first) to the aggregate with the same rules and tooling; a gate that reads the tracker API (it must fail closed, #4400), uses another image, or is scoped by `changes:` stays out of the always-on aggregates (a path-scoped gate folds only into an aggregate whose `rules:`/`changes:` is the same as its own, or the exact union of the `changes:` of every gate folded into it, as `ci:static` and `lock:check` are: a check may then run on a change that would previously have skipped it, and no job appears where none did) and is a standalone job otherwise. `make pre-push` targets are unchanged.
- **Changelog entries use fragment files** — create `changelog.d/<slug>.<type>.md` instead of editing `CHANGELOG.md` directly. Valid types: `added`, `changed`, `fixed`, `security`. Fragments are assembled at release time by `scripts/assemble-changelog.sh`. See `changelog.d/README.md` for the naming convention. **Never edit `CHANGELOG.md` directly** — the CI `changelog:check` job looks for fragment files and will block the pipeline if none are present.
- **Every new or modified feature must include test cases and documentation updates in the same MR** — do not ship a feature without both
- Use **US English** in all code, comments, documentation, commit messages, MR descriptions, and UI copy (e.g. "color" not "colour", "canceled" not "cancelled")
- For complex business logic (model methods, serializer behaviour, transaction sequences, permission checks), add a docstring or inline comment explaining **why** — the intent or constraint, not what the code does
- **No `STUB:` or `WIP:` markers in shipped code** — these never merge. For tracked follow-up work use `TODO(#NNN)` linked to an open issue; the CI `lint:todo-grep` job fails on `STUB:`/`WIP:`, on a `TODO(#NNN)` the change adds that points at a closed issue, and on any `TODO(#NNN)` whose issue the change closes; a pre-existing reference whose issue was closed elsewhere goes to the nightly `tracker:drift-report` tracking issue instead of failing pipelines (`docs/harness/tracker-gates.md`). Bare `TODO` (no issue reference) is warning-only.
- Follow **semantic versioning** for all releases

## Two-Repo Rule

**Before writing any code, determine if it belongs in the OSS repo or the Enterprise repo.**

### OSS (trueppm-suite) — Apache 2.0
Everything a PM, PO, Scrum Master, or team member needs to run a program successfully: scheduling engine, CPM, Monte Carlo, schedule view, offline sync, real-time collaboration, 5-role RBAC, REST/WS API, time tracking, baselines, Helm chart, MS Project import/export, **program entity** (grouping of related projects for one PM/team), **program backlog** (intake pool for a program), agile/hybrid workflows (sprints, boards, velocity, retros), **basic single sign-on** (self-service OIDC/OAuth login against the self-hoster's own identity provider), **basic high availability** (redundant API/worker tiers, in-cluster HA PostgreSQL and Valkey, logical backup, WAL archiving through the datastore operator).

### Enterprise (trueppm-enterprise) — Proprietary
Everything an organization needs to govern multiple programs: portfolio dashboard and health scores, demand intake, prioritization workspace, **cross-program** resource leveling, resource heat map (cross-portfolio), schedule forensics (narrative), org identity governance (SAML 2.0 federation, SCIM provisioning, LDAP/AD directory sync, enforced org-wide SSO), immutable audit trail, custom roles, approval workflows, integration hub (org-wide, admin-configured, bidirectional Jira/GitLab/ServiceNow connectors), AI scheduling, scenario modeling, portfolio Monte Carlo, multi-tenancy, advanced HA and disaster recovery (cross-region replication, geo failover, active-active, SLA-grade failover targets, managed backup verification).

> **Integration carve-out (ADR-0097):** the *bidirectional, org-wide* Integration Hub is Enterprise. A **user-scoped, one-way, read-only** external task source — a contributor connecting their *own* account (e.g. personal Jira) to mirror their assigned items into "My Work", with no writeback — is **OSS**, registered against the OSS `EXTERNAL_TASK_SOURCES` extension point. The line: org connector + OAuth app + broad multi-provider webhook ingest + conflict resolution → Enterprise; personal read-only pull → OSS. Narrow, single-purpose, token/HMAC-authenticated, one-way inbound ingest (project-token task push, CI acceptance results, the git-event receiver) is also **OSS** (ADR-0068, ADR-0148, ADR-0158); the multi-provider bidirectional hub is Enterprise.

> **Auth carve-out (basic SSO is OSS):** **self-service OIDC/OAuth2 single sign-on** — an admin points TruePPM at their *own* identity provider (Keycloak, Authentik, Authelia, Zitadel, Google, GitHub, GitLab) and users log in through it — is **OSS**. Self-hosters run their own IdP and expect login federation as table stakes; gating it is the "SSO tax" that kills adoption before a prospect feels value. The Enterprise line is **org identity *governance***: SAML 2.0 federation, SCIM provisioning/deprovisioning, LDAP/AD directory sync, enforced org-wide SSO (disable local accounts), and group→role mapping with an auth-event audit trail. The split: **log in via your own IdP → OSS; provision, deprovision, and govern accounts from a directory → Enterprise.**

> **HA carve-out (basic HA is OSS, ruled 2026-09-04, epic #3408):** **single-cluster high availability** — redundant API and worker tiers (HPA, PDB, topology spread), an in-cluster HA PostgreSQL (operator-managed, streaming replication, automatic failover) and a replicated Valkey with Sentinel, logical backup, and WAL archiving to a bucket through the datastore operator — is **OSS**. The chart may *stand up* redundant datastores, not merely *talk to* them: a self-hoster with no managed database must still be able to make the system of record survive a pod loss, and gating that is the same tax as gating SSO. It also matches the precedent (GitLab CE ships Patroni and PgBouncer; Geo is paid). The Enterprise line is **advanced HA and disaster recovery**: cross-region or multi-cluster replication, geo failover and DR runbooks, active-active with leader-elected singletons, SLA-grade failover targets with evidence, managed backup automation with scheduled restore verification and retention evidence, and multi-tenant HA. The split: **survive a pod or node loss inside one cluster → OSS; survive the loss of the cluster or the region, or prove it to an auditor → Enterprise.** WAL archiving is *not* the line — it is a configuration knob on an Apache 2.0 operator, and disabling a checkbox in a third-party CRD we render is the SSO-tax pattern this carve-out exists to prevent. Until the datastore issues in #3408 ship, the docs must keep saying that the chart has no PITR and no in-cluster HA *today*, in future tense for 0.5.

### The boundary: adoption vs. governance
TruePPM's go-to-market is adoption-first (GitLab model). A PM and their team must be fully functional in OSS — if they cannot succeed without Enterprise, the adoption flywheel never starts and Enterprise never sells.

- **OSS** = everything one PM/team/program needs to get work done
- **Enterprise** = governance, compliance, and portfolio coordination that organizations add *on top of* an already-running practice

The classification test: "Would a PM or program manager need this to run their program?" → OSS. "Is this cross-program coordination, org-level policy, or compliance evidence?" → Enterprise.

**`Program` is an OSS entity.** A program is a set of related projects managed by one PM or program manager. Portfolio (multiple programs under PMO governance) is Enterprise.

### OSS / Enterprise boundary rules
- The OSS core must remain fully functional without the enterprise repo — no hard dependencies on enterprise hooks, signals, or settings
- Extension points must remain stable — enterprise code attaches to them; changing their shape is a breaking change for enterprise customers. The real seams are extension signals, `register_*` provider hooks and `ProviderRegistry` instances, and frontend slots; the catalog is `packages/website/src/content/docs/architecture/extension-points.md`. There is **no** settings-include, `EXTRA_APPS` or URL-include hook: enterprise wraps `trueppm_api.settings.*` and extends `trueppm_api.urls.urlpatterns`, and `packages/api/tests/test_enterprise_composition_contract.py` pins those names (#4105)
- **Dispatch every extension signal with `dispatch_extension_signal()`** (`trueppm_api.core.extension_signals`), never a bare `Signal.send()`. `send()` propagates a receiver's exception to the sender, so a bug in enterprise code breaks the OSS write path that fired it — the exact inverse of the one-way dependency. Enforced by `make extension-signals-check` and the `api:extension-signals` CI job (#2606). The single exception is a **fail-closed veto**, where a receiver raising is the mechanism rather than a fault (`agent_action_prune_requested`, the legal-hold check on agent-action pruning): keep `send()` and write a `FAIL-CLOSED` comment above the call saying why, which the gate honors
- Verify with: `make enterprise-boundary-check` — zero imports of `trueppm_enterprise` in OSS code. Enforced in CI by `boundary:imports` (a check inside `lint:repo-static`) on every MR and on main. Naming the package in prose is fine; importing it is not

### Issues are part of the boundary
- An issue describing enterprise functionality (cross-program/portfolio coordination, org identity governance — SAML/SCIM/LDAP directory sync, enforced org-wide SSO — audit trail, approval workflows, multi-tenancy, cross-region HA/DR, AI scheduling) must be filed in `trueppm-enterprise` from the start — not in the OSS tracker. **Basic OIDC/OAuth login is OSS** (see the Auth carve-out above) — do not bounce it to enterprise
- Cross-project coordination **within a single program** belongs in OSS — only cross-program and portfolio-level governance belongs in `trueppm-enterprise`
- **The `enterprise` and `portfolio` labels are not valid on any *open* OSS issue — use `enterprise-extension-point` for OSS-side extension-point work.** `boundary:check` fails the **scheduled** pipeline on those two labels unconditionally: it matches the label alone and reads nothing else — not the title, not the body, not the milestone. So there is no way to hold one on an open issue, including a triage issue filed *to ask* whether something is enterprise. That is the trap: labeling the question with its own subject turns the nightly schedule red (and lands in the tracker-drift report). Since #3954 the job no longer runs on `main` pushes or MR pipelines, so a label edit can no longer red a code pipeline; before that it did, and the red landed on whoever pushed next, in a job log they had no reason to read. OSS-side extension-point work that enterprise registers against (slot registration per ADR-0029, edition-based routing per ADR-0030) carries **`enterprise-extension-point`**, which the gate does not match — see #2064, #2219, #1175. This line previously claimed the opposite, that `enterprise`/`portfolio` were "reserved" for exactly that work; following it as written is what kept `main` red for 6.5 hours on 2026-08-18 (#2977), the incident that led to moving the job off push pipelines (#3954)
- Before opening an OSS issue with cross-program, portfolio, SAML/SCIM/LDAP identity-governance, audit-trail, approval-workflow, or cross-region HA/DR scope, run the `enterprise-check` skill (basic OIDC/OAuth login and single-cluster HA do not need this gate — they are OSS)
- Enforced by CI: `boundary:check` runs on the **scheduled** pipeline only (it was moved off push and MR pipelines because it reads the live tracker, where its verdict was one no commit could change); it fails that pipeline if any open OSS issue carries the `enterprise` or `portfolio` label, and the nightly tracker-drift report lists it too. It fails closed on an unreadable tracker (exit 3). See `scripts/check-issue-boundary.sh`

### Milestone commitment — every issue in a dated milestone carries one `release::` label

A milestone with a date is a promise, and 474 issues against one date is not a plan
(#3120). The tracker states the shape of that promise with one **scoped** label per
issue — scoped labels (`key::value`) are mutually exclusive in GitLab, so an issue can
hold exactly one of these and the tracker enforces it:

| Label | Meaning |
|---|---|
| `release::committed` | Ships or the release slips. The **only** issues that appear as bullets in the roadmap's section for that milestone. |
| `release::reserve` | A slot in the milestone's stated beta-inbound reserve. Fixed when a real user hits it. The reserve is a number written on the milestone, not a sentiment. |
| `release::stretch` | Stays in the milestone and ships if there is time. Moves to the next milestone at feature freeze without discussion (`milestone=0.X label=release::stretch`, bulk move). Never a roadmap bullet. |

- **When an issue moves into the current dated milestone — whether you file it there,
  re-milestone it, or a script or `scripts/wt` places it — stop and ask the user which of
  the three applies. Never infer it.** The commitment state is the user's call every
  time; a guessed `release::committed` is a promise nobody made, and a guessed
  `release::stretch` quietly drops work the user meant to ship. If the user's own
  instruction already names the label, apply it without asking. If the user does not
  answer, leave the issue unlabeled and say so — an unlabeled issue in a dated milestone
  is a visible gap, a guessed label is an invisible one.
- `tracker:release-labels` (`scripts/check-release-labels.sh`, main + schedule) fails when a dated-milestone issue lacks exactly one of the three, or when an audit-batch-labeled issue (`voc-audit`, `ux-audit-*`, `*-audit-YYYYMMDD`, …) has no milestone at all; it only reports, the fix is `glab issue update`.
- Changing an issue's commitment is applying the new value; the scoped key drops the old
  one. Do not stack them.
- `direction` remains the label for intended-but-unmilestoned work; it is not a fourth
  value of this axis. `0.5-hardening` is a *reason* tag and coexists with any of the three.
- The bucket rule that seeded the axis on 2026-09-05 (charter and hardening →
  committed, other bugs → reserve, polish/hygiene/design/unclaimed features → stretch) is
  a rule for a first pass, not a substitute for asking on each subsequent move.

## Migration discipline

Read [`.claude/rules/migrations.md`](.claude/rules/migrations.md) before changing a `models.py` or writing a migration (rules 1-8, numbering unchanged). Never import a migration module in a test (rule 3); squash only with `--no-optimize` and `replaces=` (rule 6); repair data before adding a constraint to a populated table (rule 7).

## Upgrade compatibility

Read [`.claude/rules/upgrade.md`](.claude/rules/upgrade.md) before touching release publishing, the web image, the Helm chart or upgrade docs. From GA, each one-minor upgrade must not blank-screen a client still holding the previous minor's web assets (ADR-1249).

## Documentation Discipline

### Code documentation

**Complex business logic must have a docstring or inline comment explaining *why*:**
- Model methods with non-trivial invariants (e.g. `server_version` bumps, summary task rollups, WBS reparenting rules)
- Serializer `create`/`update`/`validate_*` methods that enforce permission boundaries or transactional sequencing
- Permission classes and RBAC checks (the *why* behind the role matrix decision)
- Transaction sequences using `transaction.on_commit()` / outbox dispatch
- WebSocket broadcast points (what triggers, what consumers expect)
- Scheduling engine: CPM pass direction, Monte Carlo sampling assumptions, float calculations
- Frontend: non-obvious Zustand store invariants, TanStack Query cache keys, optimistic update rollback logic

**Public API surface must have Google-style docstrings:**
- Every exported function/class in `packages/scheduler` (it's a pip package)
- Every DRF ViewSet and Serializer class in `packages/api`
- Every exported hook and utility in `packages/web/src/hooks` and `packages/web/src/lib`

**Do NOT add:**
- Comments that narrate *what* the code does when the identifiers already say it
- References to issues, tasks, or callers ("used by X", "added for #123") — these belong in commit messages
- Multi-paragraph docstrings on trivial CRUD views
- `// removed` / `# removed` tombstones

### OpenAPI schema regeneration

Read [`.claude/rules/openapi.md`](.claude/rules/openapi.md) before regenerating `docs/api/openapi.json`. **Always `git merge origin/main` before `scripts/export-openapi.sh`.**

### Before marking any feature complete

1. Grep changed files for new public functions/classes missing docstrings
2. Verify new user-visible behavior is reflected in `docs/features/` or `docs/getting-started/`
3. Verify new admin-visible behavior (settings, env vars, Helm values, management commands) is reflected in `packages/website/src/content/docs/administration/`
4. Verify new or modified endpoints are reflected in `docs/api/`
5. Update any screenshots in `docs/` invalidated by UI changes — stale screenshots block the MR
6. Verify all three test layers are covered: pytest (API), vitest (web units), Playwright E2E (`packages/web/e2e/`)
   - New UI flow or API-backed component → Playwright spec required in the same MR
   - New API endpoint → pytest covering permissions, happy path, and key error cases
   - New hook or utility function → vitest unit tests

### Every MR that adds user-visible behavior must include a docs diff in the same MR — not a follow-up issue.

### Version-status tense

Read [`.claude/rules/docs.md`](.claude/rules/docs.md) before editing `packages/website/` or `README.md`, or before changing `routing.py` or the WebSocket event taxonomy (never advertise an event no client can reach). Behavior not in the latest tag is written in future tense and declares `documentedFor: "0.X"` with a `Ships in 0.X` callout; never promote a version to `## Shipped` on an alpha.

### Mandatory skills for docs work
- **`docs-writer`** for any change touching `packages/website/src/content/docs/features/`, `packages/website/src/content/docs/getting-started/`, `packages/website/src/content/docs/architecture/`, or `packages/website/src/content/docs/administration/` — the **published, gated** tree. `docs/` holds ADRs, specs and design records; it is not a second copy of the product docs, and `docs:tree-split` fails if it becomes one (#2928)
- **`api-docs`** for any endpoint, serializer field, or permission rule change

### Mandatory design-stage gates

These run **after `/architect` and before implementation** — not in the pre-MR gate
batch. By pre-MR time the code exists, and both gates produce design changes that would
arrive too late to act on. Each is scoped; outside its scope record `n/a` and do not run
it, or the gate becomes the habitual ceremony the fast-path table exists to strip out.

- **`ai-review`** — for any change that adds or alters a **server-computed value or a
  mutation**. Run paired with `enterprise-check`, whose AI boundary it extends. Not for
  styling, copy, dependency bumps, CI config, or docs-only changes.
- **`threat-model`** — for any feature that **crosses a trust boundary**: a new
  authentication path, a changed authorization boundary, external data ingress, a
  sync-protocol change, or a new OSS↔Enterprise extension point.

Record both in the MR's `## Gates` section under their exact skill names — the ledger
parser matches on them (`.claude/skills/mr/SKILL.md`). `accessibility` is deliberately
**not** a ledger gate: it is a reference rule set, and WCAG findings against a UI diff
are recorded under `ux-review`, which checks WCAG 2.2 AA by definition.

## Available Skills

Run `/skills`, or read the skill roster the harness injects into context — every skill in
`.claude/skills/` is listed there with its own `description:` frontmatter, which is the
single source of truth for when to reach for it. A hand-maintained copy of that roster in
this file can only drift out of date, so there isn't one.

Two skills are **not** in the injected roster, because they are `disable-model-invocation`
and can only be started by the user typing them. Their contract has to live here:

- `/mr` — Open a GitLab MR for the current branch (pre-flight checks, structured description, creates via glab). **User-invoked only** — an agent can't call it through the Skill tool; it reproduces the skill's `glab mr create` format directly instead. `.claude/skills/mr/SKILL.md` is the canonical format for both paths.
- `/fix-mr` — Watch and fix a failing MR pipeline until green. **User-invoked only** — an agent runs the equivalent `glab pipeline` / log-reading loop directly.

The same applies to `/release` and `/mass_merge`.

`/memory-audit [--report-only]` (also user-invoked only) sweeps this project's Claude Code memory store for files that cannot be recalled (no `description:`, several facts, bare-pointer index lines, dead links and claims) and applies safe repairs on confirmation; it never deletes a memory to save space. `/pre-release` names it.
