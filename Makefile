# TruePPM — universal command interface
# Run `make help` for a list of targets.

.PHONY: help setup doctor lint typecheck test build clean up down logs admin up-prod memory-check \
        migrations-check node-version-check e2e-drift-check e2e-fixture-clock-check migrations-numbering migrations-constraint-safety migration-upgrade-notes-check one-way-migrations-check bulk-create-server-version-check app-layering-check pairings-check upload-generic-package-check api-engine-boundary-check check-evals eval settings-contract-check on-commit-durability-check schema-check openapi-check schema-breaking-check request-body-guards-check web-lint web-knip web-typecheck web-rule-numbers-check web-row-vocabulary-check pre-push pre-push-checks semgrep-freshness-check e2e-schema-guard-check web-types-drift-check dependency-gates-check dead-code-check duplication-check cost-ledger-check api-scheduler-lock-check correctness-ledger-check \
        pre-push-behind-warn pre-push-collision-check pre-push-wasm pre-push-mobile role-route-matrix-check mobile-lint mobile-typecheck \
        mobile-version-check \
        coverage-diff coverage-diff-scheduler coverage-diff-api coverage-diff-web sonar \
        release-smoke screenshots wt-new wt-list wt-remove wt-prune wt-prune-dbs wt-doctor dropdown-scroll-check curl-hardening-check

# Diff-coverage gate config. New code on this branch (vs $(COVERAGE_DIFF_BASE))
# must hit at least $(COVERAGE_DIFF_MIN)% line coverage.
# Staged: 75 pre-beta, 80 at beta, 90 at 1.0.
COVERAGE_DIFF_MIN ?= 75
COVERAGE_DIFF_BASE ?= origin/main

# ─── Help ──────────────────────────────────────────────────────────────────────
help:
	@awk 'BEGIN {FS = ":.*##"; printf "Usage:\n  make <target>\n\nTargets:\n"} \
	     /^[a-zA-Z_-]+:.*?##/ {printf "  %-20s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

# ─── Setup ────────────────────────────────────────────────────────────────────
setup: ## Install git hooks and verify prerequisites
	@bash scripts/setup-hooks.sh
	@echo "Run 'make doctor' to verify all prerequisites."

# ─── Doctor ───────────────────────────────────────────────────────────────────
doctor: ## Verify all development prerequisites
	@bash scripts/doctor.sh

# ─── Worktrees (parallel multi-issue work) ───────────────────────────────────
# Thin Makefile wrappers around scripts/wt so the workflow is discoverable
# via `make help`. Full docs: docs/getting-started/parallel-worktrees.md.

wt-new: ## Create a worktree for an issue (usage: make wt-new ISSUE=600)
	@if [ -z "$(ISSUE)" ]; then \
	  echo "usage: make wt-new ISSUE=<issue-number-or-branch-name>" >&2; \
	  exit 2; \
	fi
	@bash scripts/wt new "$(ISSUE)"

wt-list: ## List active worktrees and current WIP count
	@bash scripts/wt list

wt-remove: ## Remove a worktree (usage: make wt-remove ISSUE=600)
	@if [ -z "$(ISSUE)" ]; then \
	  echo "usage: make wt-remove ISSUE=<issue-number-or-branch-name>" >&2; \
	  exit 2; \
	fi
	@bash scripts/wt remove "$(ISSUE)"

wt-prune: ## Remove worktrees whose branches were merged + deleted on origin
	@bash scripts/wt prune

wt-prune-dbs: ## Drop test databases with no live worktree behind them
	@bash scripts/wt prune-dbs

wt-doctor: ## Verify worktree symlinks + shared Docker stack are healthy
	@bash scripts/wt doctor

# ─── Lint ─────────────────────────────────────────────────────────────────────
lint: lint-scheduler lint-api web-lint design-system-check dropdown-scroll-check ## Lint all packages

lint-scheduler: ## Lint packages/scheduler (ruff)
	cd packages/scheduler && ruff check src/ tests/ && ruff format --check src/ tests/

lint-api: ## Lint packages/api (ruff)
	cd packages/api && ruff check src/ tests/ && ruff format --check src/ tests/

# `lint-web` used to live here, one character from `web-lint` and differing in what it
# enforced: it ran the design-system gate, `web-lint` did not, and `pre-push` called the
# one that did not (#2941). Both halves are now named targets, so there is nothing left
# to pick the wrong one of.

# ─── Type-check ───────────────────────────────────────────────────────────────
# Prefer a package's own venv mypy over whatever `mypy` is first on PATH. A Homebrew
# mypy runs under Homebrew's python, whose site-packages carry typed redis 7.x rather
# than the locked, untyped 6.4, so it fails core/valkey.py on clean main while CI's
# api:type-check stays green (#4227). With no .venv (CI, containers) it falls back to PATH.
mypy_for = $(if $(wildcard $(1)/.venv/bin/mypy),.venv/bin/mypy,mypy)

typecheck: typecheck-scheduler typecheck-api typecheck-web ## Type-check all packages

typecheck-scheduler: ## Type-check packages/scheduler (mypy)
	cd packages/scheduler && $(call mypy_for,packages/scheduler)

typecheck-api: ## Type-check packages/api (mypy)
	cd packages/api && PYTHONPATH="$(CURDIR)/packages/api/src:$(CURDIR)/packages/scheduler/src" $(call mypy_for,packages/api) src/trueppm_api

typecheck-web: ## Type-check packages/web (tsc)
	cd packages/web && npm run typecheck

# ─── Test ─────────────────────────────────────────────────────────────────────
test: test-scheduler test-api test-web ## Run all package test suites

test-scheduler: ## Run packages/scheduler tests (pytest)
	cd packages/scheduler && TRUEPPM_MONOREPO=1 pytest --tb=short -q

test-api: ## Run packages/api tests (pytest — requires running DB + Redis)
	cd packages/api && pytest --tb=short -q

test-web: ## Run packages/web tests (vitest)
	cd packages/web && npm test

# ─── CI gate replicas ─────────────────────────────────────────────────────────
# These targets mirror the CI jobs that gate every MR. Run `make pre-push`
# before `git push` to catch failures locally instead of in CI.

migrations-check: ## Verify no missing Django migrations (local venv, tree sources; never the api container)
	@# Always the symlinked venv, never `docker compose exec api`: the container
	@# bind-mounts the MAIN checkout, so from a worktree it would check
	@# main's models, not the branch's. PYTHONPATH=src forces the *worktree* source
	@# rather than main's editable install. makemigrations --check is a model-vs-files
	@# diff and needs no database, but it still runs check_consistent_history against
	@# any REACHABLE default DB, and the shared dev DB's applied order disagrees with
	@# the #1286 `replaces=` squash graph (InconsistentMigrationHistory, locally only,
	@# which drove routine `git push --no-verify`, #1293). So DATABASE_URL is pinned
	@# to a refused port, ignoring any exported value: Django downgrades the failed
	@# connection to a RuntimeWarning (silenced below) and the diff still runs,
	@# exactly as in CI's DB-free `.api-no-db` api:migration-check.
	@cd packages/api && \
	  PYTHONPATH=src:../scheduler/src \
	  TRUEPPM_ALLOW_DEV_SETTINGS=1 \
	  DATABASE_URL="postgres://trueppm:trueppm@127.0.0.1:1/trueppm_nodb" \
	  .venv/bin/python -W "ignore:Got an error checking a consistent migration history:RuntimeWarning" \
	  manage.py makemigrations --check --dry-run

migrations-numbering: ## Detect cross-branch migration-numbering collisions vs origin/main (no DB)
	@# Closes the gap makemigrations --check misses: it only sees this tree, so two
	@# parallel branches can each create projects/0080_*.py, both pass, and the second
	@# merge leaves main with two leaf migrations. This compares the branch against
	@# origin/main and fails if a new migration reuses a number main already assigns.
	@# Best-effort fetch (mirrors pre-push-behind-warn); the script skips cleanly if
	@# origin/main is unavailable offline — the CI job fetches it explicitly.
	@git fetch origin main --quiet 2>/dev/null || true
	@python3 scripts/check-migration-numbering.py --self-test
	@python3 scripts/check-migration-numbering.py origin/main

migrations-constraint-safety: ## Detect an AddConstraint on a table that may already hold violating rows (no DB)
	@# AddConstraint VALIDATES its index against every existing row, and migrations run
	@# on container start — so a violating row is an upgrade crash-loop, not a failed
	@# deploy (#3068). makemigrations --check never opens a database, so this class had
	@# no gate at all. Pure static analysis: no Django, no DB, no fetch.
	@python3 scripts/check-migration-constraint-safety.py --self-test
	@python3 scripts/check-migration-constraint-safety.py

migration-upgrade-notes-check: ## Fail a new locking or extension migration that upgrade.md does not name (#4126, no DB)
	@python3 scripts/check-migration-upgrade-notes.py --self-test
	@python3 scripts/check-migration-upgrade-notes.py

one-way-migrations-check: ## Fail a migration whose reverse restores nothing and is not classified (#5671, no DB)
	@# The rollback section of administration/deployment.md is what an operator reads
	@# before rolling back. It had a wrong count because nothing tied it to the tree.
	@python3 scripts/check-one-way-migrations.py --self-test
	@python3 scripts/check-one-way-migrations.py

migration-imports-check: ## Fail a migration that imports live app services / bundled_templates (#4603, no DB)
	@# A migration calling live service code changes behavior on a fresh install when
	@# that function is refactored, and pins retained originals past a squash. Copy the
	@# callee into the app's backfill module instead. Pure ast walk, no Django.
	@python3 scripts/check-migration-imports.py --self-test
	@python3 scripts/check-migration-imports.py

bulk-create-server-version-check: ## Detect a VersionedModel bulk_create that leaves server_version = 0 (no DB)
	@# bulk_create skips save(), the only place the INSERT path sets server_version = 1;
	@# a row left at 0 publishes a lock token no client can echo back. Pure static analysis.
	@python3 scripts/check-bulk-create-server-version.py --self-test
	@python3 scripts/check-bulk-create-server-version.py

app-layering-check: ## Fail on a new import between domain apps outside the declared layering (#4887)
	@# Declared layering in packages/api/app-layering.toml; existing violations sit in a
	@# baseline that can only shrink. Pure static analysis: no Django, no DB, ~1s.
	@python3 scripts/check-app-layering.py --self-test
	@python3 scripts/check-app-layering.py

settings-contract-check: ## Fail on an undocumented env var, a doc/code default drift, or a writable field nothing reads (#3248)
	@# Ratcheted against packages/api/settings-contract-baseline.txt; its blind spots are
	@# listed in the script header. Pure static analysis: no Django, no DB, ~1s.
	@python3 scripts/check-settings-contract.py --self-test
	@python3 scripts/check-settings-contract.py

scheduler-conformance-check: ## Fail when the generated block of architecture/scheduler-conformance.md is stale against the scheduler tests (#4685)
	@# The page's matrix, refusal list, budgets and corpus counts are read from the tree;
	@# regenerate with `python3 scripts/gen-scheduler-conformance-report.py --write`.
	@python3 scripts/gen-scheduler-conformance-report.py --self-test
	@python3 scripts/gen-scheduler-conformance-report.py --check

upload-generic-package-check: ## Run the ci:upload-generic-package URL-guard unit test (lint:repo-static)
	@python3 -m unittest scripts/tests/test_upload_generic_package.py

pairings-check: ## Fail on a new aria-modal without useFocusTrap, or "removed next release" prose without a deprecation marker + issue (#4125)
	@# Baseline in scripts/pairings-baseline.txt can only shrink. Pure static analysis.
	@python3 scripts/check-pairings.py --self-test
	@python3 scripts/check-pairings.py

api-engine-boundary-check: ## Fail when the API reimplements engine math outside the allow-list (#4688)
	@python3 scripts/check-api-engine-boundary.py --self-test
	@python3 scripts/check-api-engine-boundary.py

check-evals: ## Lint the behavioral eval suite under evals/; free, no model call (#4876)
	@# Self-tests first, then the lint, then every scaffold in a temp workspace.
	@python3 scripts/check-evals.py --self-test >/dev/null || python3 scripts/check-evals.py --self-test
	@bash scripts/eval-plugin-dir.sh --self-test >/dev/null
	@python3 scripts/check-evals.py --run-scaffolds

# Model ids, cost ceiling and pass mark for the paid run; override on the command line.
EVALS_MODEL ?= claude-sonnet-5-5
EVALS_JUDGE_MODEL ?= claude-opus-5-5
EVALS_MAX_COST_USD ?= 30
EVALS_THRESHOLD ?= 0.8

eval: ## PAID: run the gate-skill evals with claude plugin eval (needs EVALS_CONFIRM=1; never in CI)
	@if [ "$${EVALS_CONFIRM:-}" != "1" ]; then \
		echo "make eval spends real money (the full suite cost USD 4.77 on 2026-12-29)."; \
		echo "Re-run with EVALS_CONFIRM=1; narrow it with EVAL_ARGS='--case <name> --runs 1'. See docs/harness/evals.md."; \
		exit 2; fi
	@plugin="$$(bash scripts/eval-plugin-dir.sh)" && \
	out="$(CURDIR)/evals/results/$$(date -u +%Y%m%dT%H%M%SZ)" && \
	claude plugin eval "$$plugin" --scaffold --trust-plugin --no-publish \
		--model "$(EVALS_MODEL)" --judge-model "$(EVALS_JUDGE_MODEL)" \
		--threshold "$(EVALS_THRESHOLD)" --max-cost-usd "$(EVALS_MAX_COST_USD)" \
		--output-dir "$$out" --report "$$out/report.html" $(EVAL_ARGS)

orphan-route-report: ## Report API routes that no client or doc refers to; not a gate (#3662)
	@python3 scripts/report-orphan-routes.py --self-test
	@python3 scripts/report-orphan-routes.py

on-commit-durability-check: ## Fail on an on_commit callback that dispatches Celery without an outbox row (#2473)
	@python3 scripts/check-on-commit-durability.py --self-test
	@python3 scripts/check-on-commit-durability.py

schema-breaking-check: ## Run the api:schema-breaking CI check (api:static job) locally (#4594): Breaking API changes vs the latest v* tag
	@python3 scripts/check-schema-breaking.py --self-test
	@python3 scripts/check-schema-breaking.py

schema-check: ## Verify docs/api/openapi.json matches the live DRF schema
	bash scripts/export-openapi.sh --check

openapi-check: ## Run the api:openapi-check CI check (api:analyze job) locally (#3958): spectacular --validate, change-gated to packages/api, packages/scheduler, docs/api/openapi.json
	@# schema-check proves the committed JSON matches the live schema; it never
	@# asks whether that schema is VALID OpenAPI 3, which api:openapi-check does
	@# and which used to be discoverable only a CI round-trip after the push.
	@# Mirrors CI's `rules-api` scoping (packages/api, packages/scheduler) plus
	@# the committed schema itself, so a docs-only or web-only push skips it and
	@# stays inside the pre-push budget. Same env as scripts/export-openapi.sh.
	@if ! git diff --name-only origin/main...HEAD 2>/dev/null | grep -qE '^(packages/api/|packages/scheduler/|docs/api/openapi\.json)'; then \
	  echo "→ openapi validity: no api/scheduler/schema changes — skipped"; \
	else \
	  echo "→ openapi validity (spectacular --validate)"; \
	  py="$(CURDIR)/packages/api/.venv/bin/python"; [ -x "$$py" ] || py=python; \
	  cd packages/api && TRUEPPM_ALLOW_DEV_SETTINGS=1 \
	    PYTHONPATH="$(CURDIR)/packages/api/src:$(CURDIR)/packages/scheduler/src$${PYTHONPATH:+:$$PYTHONPATH}" \
	    "$$py" manage.py spectacular --validate --file /dev/null; \
	fi

api-lint: ## Run the api:lint CI job locally (ruff check + format --check)
	cd packages/api && ruff check src/ tests/ && ruff format --check src/ tests/

api-typecheck: ## Run the api:type-check CI check (api:analyze job) locally (mypy)
	cd packages/api && PYTHONPATH="$(CURDIR)/packages/api/src:$(CURDIR)/packages/scheduler/src" $(call mypy_for,packages/api) src/trueppm_api

scheduler-lint: ## Run the scheduler:lint CI job locally (ruff check + format --check)
	cd packages/scheduler && ruff check src/ tests/ && ruff format --check src/ tests/

scheduler-typecheck: ## Run the scheduler:type-check CI check (scheduler:lint job) locally (mypy)
	cd packages/scheduler && $(call mypy_for,packages/scheduler)

web-lint: ## Run the web:lint CI job locally (eslint on packages/web/src + e2e)
	cd packages/web && python3 ../../scripts/heavy-lock.py npm run lint

web-knip: ## Run the web:knip CI check locally (unused files and duplicate exports at error, #3434)
	# `files` is the class a developer reintroduces in one commit (a deleted caller leaves
	# its module behind) and the one worth catching before the push. ~10s.
	cd packages/web && python3 ../../scripts/heavy-lock.py npm run knip:strict

web-typecheck: ## Run both web type-check passes locally (src + e2e projects)
	# `npm run typecheck`, not a bare `tsc --noEmit`: CI checks `src` via
	# `tsc -b` inside `npm run build` (it reports as web:build) and e2e as the
	# web:type-check check; this target runs both, and `e2e/` is a separate
	# tsconfig project (#2997). A bare
	# `tsc --noEmit` here type-checked only `src/`, so a type error in a
	# Playwright spec passed pre-push and failed CI — from a target whose own
	# help text claimed it ran the CI job.
	cd packages/web && python3 ../../scripts/heavy-lock.py npm run typecheck

mobile-lint: ## Run the mobile:lint CI check (mobile:static job) locally (eslint on packages/mobile/src)
	cd packages/mobile && npm run lint

mobile-typecheck: ## Run the mobile:type-check CI check (mobile:static job) locally (tsc --noEmit)
	cd packages/mobile && npx tsc --noEmit

pre-push-mobile: ## Run the mobile:lint + mobile:type-check CI gates locally, change-gated to packages/mobile
	@# Mirrors pre-push-wasm: the CI mobile:lint / mobile:type-check checks (mobile:static job) run only
	@# on the ~few% of MRs that touch packages/mobile. Change-gated against
	@# origin/main and skipped when packages/mobile/node_modules is absent — the
	@# package is self-contained (not part of the shared web node_modules symlink),
	@# so a non-mobile push stays inside the ~60s pre-push budget. Like web:lint,
	@# eslint requires node >=18 (the documented node17 pre-push gotcha applies).
	@if ! git diff --name-only origin/main...HEAD 2>/dev/null | grep -q '^packages/mobile/'; then \
	  echo "→ mobile lint/type-check: no packages/mobile changes — skipped"; \
	elif [ ! -d packages/mobile/node_modules ]; then \
	  echo "→ mobile lint/type-check: packages/mobile/node_modules absent (run npm ci there) — skipped"; \
	else \
	  echo "→ mobile lint/type-check"; \
	  cd packages/mobile && npm run lint && npx tsc --noEmit; \
	fi

role-route-matrix-check: ## Run the RBAC role-route-matrix oracle + route-table invariants locally, change-gated to packages/api (#3666)
	@# test_role_route_matrix.py pins every (method, route, action) x 7 principals against
	@# role_route_matrix.txt; before this target it ran only in CI's api:test, so a route that
	@# drifted the authorization surface was found after the push. Change-gated to the files
	@# that can move the matrix (route-surface files, below) so an unrelated push skips it.
	@# It needs a reachable Postgres: pytest-django builds a throwaway test database, named
	@# by the worktree's TRUEPPM_TEST_DB (source .envrc) so parallel worktrees do not collide.
	@# DATABASE_URL defaults to the dev stack's published port; export it when yours differs
	@# (the shared stack's port moves, #3666). Unreachable -> fail with the fix, not a trace.
	@# PYTHONPATH pins this tree's api and scheduler sources over the shared venv's editable
	@# installs, which resolve to the main checkout (a worktree would test main's routes).
	@# Narrowed to route-surface files (urls.py, *views*.py, permissions*.py, *viewsets*, the
	@# access tests, packages/api/pyproject.toml). Fail open: when the base ref cannot be
	@# resolved the changed files are unknowable, so the oracle runs rather than skips; likewise when the
	@# diff itself fails (resolvable ref, no merge-base): a failed diff means "run", #5101.
	@# BASE_REF overrides origin/main (used to test the gate).
	@BASE_REF="$${BASE_REF:-origin/main}"; \
	RUN=1; \
	if ! git rev-parse --verify -q "$$BASE_REF" >/dev/null 2>&1; then \
	  echo "→ role-route-matrix: cannot resolve $$BASE_REF, changed files unknown — running the oracle (fail open)"; \
	elif ! CHANGED="$$(git diff --name-only "$$BASE_REF"...HEAD 2>/dev/null)"; then \
	  echo "→ role-route-matrix: git diff against $$BASE_REF failed (no merge-base?), changed files unknown — running the oracle (fail open)"; \
	elif ! printf '%s\n' "$$CHANGED" | grep -qE '^packages/api/(.*/)?(urls\.py|[^/]*views[^/]*\.py|permissions[^/]*\.py|[^/]*viewsets[^/]*|pyproject\.toml)$$|^packages/api/tests/apps/access/'; then \
	  RUN=0; \
	  echo "→ role-route-matrix: no route-surface changes (urls/views/permissions/viewsets, access tests, api pyproject) — skipped"; \
	fi; \
	if [ "$$RUN" = 1 ]; then \
	  echo "→ role-route-matrix + route-table invariants"; \
	  cd packages/api && \
	  DB_URL="$${DATABASE_URL:-postgres://trueppm:trueppm@127.0.0.1:5432/trueppm}" && \
	  if ! DB_URL="$$DB_URL" .venv/bin/python -c "import os,psycopg; psycopg.connect(os.environ['DB_URL'], connect_timeout=3).close()" 2>/dev/null; then \
	    echo "✗ role-route-matrix: Postgres unreachable at $$DB_URL"; \
	    echo "  Start the dev stack (make up) or export DATABASE_URL=postgres://user:pass@host:port/db, then retry."; \
	    exit 1; \
	  fi && \
	  DATABASE_URL="$$DB_URL" \
	  PYTHONPATH="$(CURDIR)/packages/api/src:$(CURDIR)/packages/scheduler/src" \
	  .venv/bin/python -m pytest tests/apps/access/test_role_route_matrix.py tests/apps/access/test_route_table_invariants.py \
	    -q -p no:cacheprovider --create-db; \
	fi

pre-push-wasm: ## Run the wasm:lint CI gate locally (cargo clippy -D warnings), change-gated to packages/wasm-scheduler
	@# Mirrors the CI wasm:lint check (wasm:check job), which runs `cargo clippy --all-targets -- -D
	@# warnings` and blocks the pipeline on the ~12% of MRs that touch the wasm
	@# package — a failure class make pre-push otherwise leaves to a ~7min CI
	@# round-trip (#912). CI gates clippy ONLY (no cargo fmt --check), so we don't
	@# add a fmt gate here either: pre-push exists to catch what CI fails on, and a
	@# stricter local gate would block pushes CI would accept. Change-gated against
	@# origin/main (mirror of CI rules-wasm) and skipped when cargo is absent, so a
	@# non-wasm push stays inside the ~60s pre-push budget.
	@if ! command -v cargo >/dev/null 2>&1; then \
	  echo "→ wasm clippy: cargo not installed — skipped"; \
	elif ! git diff --name-only origin/main...HEAD 2>/dev/null | grep -q '^packages/wasm-scheduler/'; then \
	  echo "→ wasm clippy: no packages/wasm-scheduler changes — skipped"; \
	else \
	  echo "→ wasm clippy"; \
	  cd packages/wasm-scheduler && cargo clippy --all-targets -- -D warnings; \
	fi

# ─── Diff coverage ────────────────────────────────────────────────────────────
# Enforces ≥ $(COVERAGE_DIFF_MIN)% coverage on lines changed vs $(COVERAGE_DIFF_BASE).
# Each per-package target skips itself if no files in that package changed,
# so a docs-only branch finishes in seconds.

coverage-diff: coverage-diff-scheduler coverage-diff-api coverage-diff-web ## Diff-coverage gate (≥ $(COVERAGE_DIFF_MIN)% on changed lines)

coverage-diff-scheduler: ## Diff coverage for packages/scheduler
	@if git diff --name-only $(COVERAGE_DIFF_BASE)...HEAD | grep -q '^packages/scheduler/'; then \
	  echo "→ scheduler diff coverage"; \
	  cd packages/scheduler && \
	    pytest --cov=trueppm_scheduler --cov-report=xml --tb=short -q && \
	    diff-cover coverage.xml --compare-branch=$(COVERAGE_DIFF_BASE) --fail-under=$(COVERAGE_DIFF_MIN); \
	else \
	  echo "→ scheduler diff coverage: no changes — skipped"; \
	fi

# api tests run inside the api container (testcontainers + Postgres). The
# container mounts only ./packages/api/src, so coverage.xml is extracted with
# `docker compose cp`. diff-cover runs from packages/api so XML paths
# (src/trueppm_api/...) resolve to git-toplevel paths correctly.
coverage-diff-api: ## Diff coverage for packages/api (requires `make up`)
	@if git diff --name-only $(COVERAGE_DIFF_BASE)...HEAD | grep -q '^packages/api/'; then \
	  echo "→ api diff coverage"; \
	  docker compose cp packages/api/tests/. api:/app/tests/; \
	  docker compose cp packages/api/conftest.py api:/app/conftest.py; \
	  docker compose exec -T -u root api pip install -q pytest pytest-django pytest-asyncio pytest-cov diff-cover 2>/dev/null; \
	  docker compose exec -T -w /app -e CI=1 -e COVERAGE_FILE=/tmp/.coverage api \
	    pytest --cov=trueppm_api --cov-report=xml:/tmp/coverage.xml --tb=short -q --reuse-db && \
	  docker compose cp api:/tmp/coverage.xml packages/api/coverage.xml && \
	  cd packages/api && \
	    diff-cover coverage.xml --compare-branch=$(COVERAGE_DIFF_BASE) --fail-under=$(COVERAGE_DIFF_MIN); \
	else \
	  echo "→ api diff coverage: no changes — skipped"; \
	fi

coverage-diff-web: ## Diff coverage for packages/web
	@if git diff --name-only $(COVERAGE_DIFF_BASE)...HEAD | grep -q '^packages/web/'; then \
	  echo "→ web diff coverage"; \
	  out=$$(mktemp); \
	  ( cd packages/web && npm run test:coverage ) > $$out 2>&1; \
	  rc=$$?; \
	  awk '/^Error: AggregateError$$/ { skip=1; next } skip && /^[[:space:]]+at / { next } skip && /^[[:space:]]*$$/ { next } { skip=0; print }' $$out; \
	  rm -f $$out; \
	  if [ $$rc -ne 0 ]; then exit $$rc; fi; \
	  sed 's|^SF:|SF:packages/web/|' packages/web/coverage/lcov.info > packages/web/coverage/lcov.diffcover.info && \
	    diff-cover packages/web/coverage/lcov.diffcover.info --compare-branch=$(COVERAGE_DIFF_BASE) --fail-under=$(COVERAGE_DIFF_MIN); \
	else \
	  echo "→ web diff coverage: no changes — skipped"; \
	fi

sonar: ## Run a local SonarCloud scan with coverage import (needs SONAR_TOKEN; run `make coverage-diff` first)
	scripts/sonar-scan.sh

node-version-check: ## Fail fast with an actionable message when node is older than packages/web's engines floor (#1368)
	@# Runs before the parallel gates so an old shell node reads as "run nvm use",
	@# not as an opaque eslint/vitest ABI crash that invites `--no-verify`.
	@bash scripts/check-node-version.sh --self-test >/dev/null
	@bash scripts/check-node-version.sh

e2e-drift-check: ## Warn when strings, keys, roles or labels removed from packages/web/src are still used in packages/web/e2e/ (#1450)
	@# Static half of the .claude/rules/e2e.md e2e-grep recipe; warning-only, diff-scoped, ~0.1s.
	@bash scripts/check-e2e-drift.sh --self-test >/dev/null
	@bash scripts/check-e2e-drift.sh

pre-push-collision-check: ## Block the push if this branch's issue already has an open MR from another branch (#2000)
	@# Fail-fast duplicate-work guard: runs BEFORE the parallel code gates so a
	@# duplicate MR aborts the push in ~1 glab call rather than after ~60s of
	@# lint/typecheck. Catches the `git checkout -b` path that bypasses the
	@# `scripts/wt` claim lock. Best-effort (passes when glab is unavailable);
	@# override with TRUEPPM_ALLOW_DUP_MR=1 for legitimate stacked MRs.
	@bash scripts/check-issue-collision.sh

pre-push-behind-warn: ## Warn (non-blocking) if HEAD is behind origin/main — catches schema/migration drift
	@# Best-effort: silent on network failure, only prints when a refetched
	@# origin/main is genuinely ahead of HEAD. CLAUDE.md "Always merge
	@# origin/main before regenerating openapi.json" is enforced by discipline;
	@# this is the warning that makes that discipline noticeable.
	@if git fetch origin main --quiet 2>/dev/null; then \
	  if ! git merge-base --is-ancestor origin/main HEAD 2>/dev/null; then \
	    echo "⚠️  Branch is behind origin/main — rebase before push (avoids schema/migration drift on merge)"; \
	  fi; \
	fi

sonar-exclusions-check: ## Fail if a sonar-project.properties exclusion has gone dead or drifted (#2520)
	@# Offline path matching against `git ls-files` — milliseconds, no SONAR_TOKEN.
	@# Catches a criterion whose glob matches nothing (the code it excused was
	@# renamed/deleted) and the `*.ts`-in-a-.tsx-directory shape that silently
	@# under-matches, which is how #2517 dropped the reliability rating A → D.
	@bash scripts/check-sonar-exclusions.sh

curl-hardening-check: ## Fail on a redirect-following curl without --proto-redir '=https' (#2990)
	@# Pure text matching over tracked *.sh files: sub-second, no network. Closes the
	@# gap where the only detector was the scheduled sonar:scan (shell:S6506).
	@bash scripts/check-curl-hardening.sh --self-test >/dev/null
	@bash scripts/check-curl-hardening.sh

dropdown-scroll-check: ## Fail if a role="menu"/role="listbox" panel has no scroll guard (web-rule 351, #3109)
	@# A panel taller than the viewport with no overflow-y-auto + height guard
	@# spills off-screen with nothing to scroll it into view (the Schedule
	@# Display menu bug). Ratchet with named, reviewed exclusions for panels
	@# that are genuinely safe by construction — see the script header.
	@bash scripts/check-dropdown-scroll.sh

loading-skeleton-role-check: ## Fail if aria-label="Loading…" sits on a role-less element (#4618)
	@python3 scripts/check-loading-skeleton-role.py --self-test
	@python3 scripts/check-loading-skeleton-role.py

dark-text-white-check: ## Fail if a filled semantic/brand surface sets text-white with no dark:text-* override (web-rule 456, #4669)
	@python3 scripts/check-dark-text-white.py --self-test
	@python3 scripts/check-dark-text-white.py

hover-reveal-focus-check: ## Fail if opacity-0 + hover:opacity-100 has no focus counterpart (web-rule 417, #3619)
	@# A control revealed only on :hover, with no focus:/focus-within:/
	@# focus-visible:/group-focus-within: counterpart, is unreachable by keyboard
	@# — Tab lands on it and it never becomes visible. Point-fixed three times
	@# (#1029, #1802, #3619) before this gate. Grep + window scan, ~1s.
	@bash scripts/check-hover-reveal-focus.sh

anchored-popover-check: ## Fail if hand-rolled absolute-anchored panels exceed the ratchet baseline (web rule 260, #3664)
	@# An in-flow `absolute` panel inherits any overflow-clipping ancestor's clip
	@# and z-index cannot rescue it — only useAnchoredPopover's portal can. A
	@# non-increasing population count, not a static rule: whether a panel is
	@# clipped is a DOM question a grep cannot answer without guessing.
	@bash scripts/check-anchored-popover-population.sh --self-test
	@bash scripts/check-anchored-popover-population.sh

focus-trap-focuskey-check: ## Fail if a dialog disables its own controls mid-request without a focusKey (web rule 362, #3352)
	@# `useFocusTrap`'s FOCUSABLE_SELECTOR is `button:not([disabled])`, so an
	@# in-flight flag that disables the dialog's controls empties the trap, the
	@# browser drops focus to <body>, and Tab walks out of an aria-modal surface.
	@# Rule 362 was prose-only for 17 issues and 26 dialogs; this is its gate.
	@bash scripts/check-focus-trap-focuskey.sh --self-test
	@bash scripts/check-focus-trap-focuskey.sh

aria-modal-focus-trap-check: ## Fail if aria-modal="true"/{true} has no focus trap pairing (#4085, #2193 class, #4125)
	@# A dialog that declares aria-modal="true" with no useFocusTrap import, no
	@# `// focus-trap: <reason>` waiver, and no <BottomSheet> shell lets Tab leak
	@# behind the scrim (WCAG 2.4.3 / 2.1.2). #2193 found ~17 instances by hand;
	@# #4085 found 14 more with no gate to catch the next one.
	@bash scripts/check-aria-modal-focus-trap.sh --self-test
	@bash scripts/check-aria-modal-focus-trap.sh

summary-duration-units-check: ## Fail if a CPM write-back assigns a summary duration from a day count (#3530)
	@# A calendar-day span written into a field every consumer reads as working
	@# days — a ~1.4x inflation on every recompute, 49 of 50 summary rows in dev.
	@# Assignment-shaped, not `.days`-shaped: `.days` is correct for the float and
	@# drift columns in the same modules. Grep, ~1s.
	@bash scripts/check-summary-duration-units.sh --self-test
	@bash scripts/check-summary-duration-units.sh

request-body-guards-check: ## Fail if a `request.data` read is not narrowed first (#3280)
	@# A top-level JSON array is a legal body, so an unguarded `.get`/`[...]`/`in`
	@# on it is a 500 where the caller is owed a 400. Repaired four times
	@# (#2126, #2213, #2795, #3278) before anyone mechanized it. AST walk, ~1s.
	@bash scripts/check-request-body-guards.sh --self-test
	@bash scripts/check-request-body-guards.sh

extension-signals-check: ## Fail if an OSS→Enterprise extension signal uses plain .send() (#2606)
	@# A receiver's exception propagates through .send(), so a bug in enterprise
	@# code breaks the OSS write path that fired the signal. Grep + sed, ~1s.
	@bash scripts/check-extension-signals.sh --self-test
	@bash scripts/check-extension-signals.sh

extension-points-check: ## Fail on an unowned extension point or a bare provider call (#3199, #3866)
	@# A seam nobody consumes is green in both repos, and a provider called
	@# directly lets Enterprise code break an OSS request. AST walk, ~1s.
	@python3 scripts/check-extension-points.py --self-test
	@python3 scripts/check-extension-points.py

pypi-id-tokens-check: ## Fail if a job outside the known publish jobs can mint a PyPI OIDC token (#3993)
	@# id_tokens: is issued to ANY job on ANY ref — unlike a Masked+Protected
	@# variable, branch protection does not gate it. A new job copying
	@# `id_tokens: PYPI_ID_TOKEN` is a new, silent path to a live upload token.
	@bash scripts/check-pypi-id-tokens.sh --self-test
	@bash scripts/check-pypi-id-tokens.sh
	@python3 scripts/check-pypi-token-project.py --self-test

build-system-pins-check: ## Fail if [build-system].requires is unpinned or the PyPI build/upload toolchain is not hash-verified (#4717)
	@# Unpinned hatchling/build/twine run at tag time next to a minted OIDC
	@# identity. Parse + compare, no network, <1s.
	@bash scripts/check-build-system-pins.sh --self-test
	@bash scripts/check-build-system-pins.sh

publish-artifact-installs-check: ## Fail if a job that feeds a PyPI upload installs something unhashed
	@python3 scripts/check-publish-artifact-installs.py --self-test
	@python3 scripts/check-publish-artifact-installs.py

artifact-assertions-check: ## Fail if a tag publish job's declared artifacts:paths are not asserted non-empty (#4062)
	@bash scripts/check-artifact-assertions.sh --self-test
	@bash scripts/check-artifact-assertions.sh

dependency-soft-delete-check: ## Fail if a scheduler input reads Dependency.objects (#3532)
	@# A soft-deleted edge read through the unfiltered manager keeps constraining
	@# CPM, Monte Carlo, what-if and the derivation endpoint. Grep, ~1s.
	@bash scripts/check-dependency-soft-delete.sh --self-test
	@bash scripts/check-dependency-soft-delete.sh

membership-live-floor-check: ## Fail if an API module reads *Membership.objects unfloored (#3458)
	@# Revoking soft-deletes the row and the (scope, user) uniqueness constraint is
	@# unconditional, so an unfloored lookup resolves a REVOKED member with their old
	@# role. Fixed five times as five issues. Pure AST, no Django, no DB, ~1s.
	@python3 scripts/check-membership-live-floor.py --self-test
	@python3 scripts/check-membership-live-floor.py

pii-exposure-check: ## Fail on a new email-in-a-hand-rolled-dict or unnarrowed User FK write field (#3640)
	@# Two PII classes closed by hand ten times (#891 #815 #3599 #3641 ...). AST, ~1s.
	@python3 scripts/check-pii-exposure.py --self-test
	@python3 scripts/check-pii-exposure.py

time-bound-comments-check: ## Fail on an unanchored UNRELEASED/Stub/future-viewset/as-of-this-writing comment (#4399)
	@# Comments asserting a time-bound fact outlive the fact. Phrase grep, ~1s.
	@python3 scripts/check-time-bound-comments.py --self-test
	@python3 scripts/check-time-bound-comments.py

demo-readonly-check: ## Fail if a demo manifest enables persona logins (#2773)
	@# The hosted demo's read-only posture is what makes publishing it safe, and
	@# it is enforced by the absence of one flag in two YAML files. Grep, ~1s.
	@bash scripts/check-demo-readonly.sh
	@bash scripts/check-demo-compose-secrets.sh

enterprise-boundary-check: ## Fail if OSS source imports from trueppm-enterprise (#2603)
	@# The Apache 2.0 boundary's one hard rule, which until #2603 was enforced by
	@# no gate at all. A grep over packages/ — milliseconds, no network — so it
	@# costs nothing to run on every push and catches the one class of mistake
	@# that is a licensing defect rather than a bug.
	@bash scripts/check-enterprise-imports.sh

boundary-doc-check: ## Fail if a doc instructs the stale naive boundary grep (#2859)
	@# #2603 replaced the naive grep with an import-syntax gate but did not update
	@# the docs telling people to run it, so CONTRIBUTING.md and four other
	@# surfaces handed a contributor a command that reports the project's sacred
	@# invariant as violated on a clean tree. Grep over five doc roots, ~1s.
	@bash scripts/check-boundary-doc-command.sh --self-test
	@bash scripts/check-boundary-doc-command.sh

release-labels-check: ## Self-test the release-commitment label gate (#3444)
	@# Offline fixtures only. The live run reads tracker state that changes outside
	@# the diff and runs as tracker:release-labels on main + schedule, so it cannot
	@# be a push gate; the logic it applies can, and that is what this proves.
	@bash scripts/check-release-labels.sh --self-test

web-rule-numbers-check: ## Fail if two packages/web/CLAUDE.md rules share a number (#2933)
	@# Rule numbers are the file's addressing scheme — code comments, ADRs and MR
	@# descriptions cite "rule NNN" and expect one answer. A duplicate exists only
	@# on the MERGED tree (each branch picked the next free number and was locally
	@# right), so neither branch's own pipeline can see it. 295 meant two different
	@# things for months as a result.
	@bash scripts/check-web-rule-numbers.sh --self-test
	@bash scripts/check-web-rule-numbers.sh

web-row-vocabulary-check: ## Fail if the outline's governed vocabulary is written outside its module (#3031)
	@# A row may be a task, a phase, a milestone or a subtask, and its type is
	@# DECLARED, not assumed. So the surfaces that exist before the type does —
	@# headers, create affordances, placeholders, and the name a create path
	@# mints — must say "item". The rule was swept by hand twice (#2952, #3027)
	@# and the second sweep found `+ Item` creating a row named "New task": a
	@# row's own name is a stronger type claim than any button label.
	@bash scripts/check-row-vocabulary.sh --self-test
	@bash scripts/check-row-vocabulary.sh

mobile-version-check: ## Fail if packages/mobile carries a release version it cannot back (#3367)
	@# packages/mobile is a scaffold — no native projects, no test suite, nothing
	@# published — so any version on it is a claim it cannot back. It read
	@# 0.4.0-beta.1 for seven weeks after a HAND-RUN manifest bump swept it in
	@# beside api/web; release.sh has never bumped it, so a comment there could
	@# not have stopped it. Parse + compare, no network, <1s.
	@bash scripts/check-mobile-version.sh

playwright-pins-check: ## Fail if a Playwright npm pin drifts from the CI image tag (#2797)
	@# A version mismatch means the browsers baked into the image are at a path
	@# the npm package never looks in, so the launch fails outright. In web:e2e
	@# that is loud; in website:build Astro swallows it, drops the whole page
	@# body, and still exits 0 — three docs pages published blank for 19 days on
	@# green pipelines. Four pins with no automatic relationship; parse + compare,
	@# ~1s, no network.
	@bash scripts/check-playwright-pins.sh

nginx-location-parity-check: ## Fail if one SPA nginx surface lacks a location the others have (#4392)
	@# #4359 added `location = /asset-manifest.json` to the Helm blocks only, so a
	@# non-Helm deployment of a build with no manifest answered 200 with index.html.
	@# Compares top-level locations across the baked nginx.conf, the three Compose
	@# templates and the Helm configmap. Static parse, no network.
	@bash scripts/check-nginx-location-parity.sh --self-test
	@bash scripts/check-nginx-location-parity.sh

image-digest-parity-check: ## Fail if one name:tag image is pinned to different digests across CI files and Dockerfiles (#4623)
	@# Renovate bumped the web Dockerfile's node digest but not the CI `image:` pins,
	@# so CI tested on a different base layer than shipped. Pure grep, no network.
	@bash scripts/check-image-digest-parity.sh

api-scheduler-lock-check: ## Fail if api/uv.lock pins an older scheduler release line than the tree (#4080)
	@# `uv lock --check` only proves the lock satisfies pyproject.toml; a stale floor
	@# let it sit at 0.2.0a1, which cannot import the app. Static parse, <1s.
	@bash scripts/check-api-scheduler-lock.sh

nul-bytes-check: ## Fail if a tracked text=set file contains a literal NUL byte (#3601)
	@# A NUL byte in a `buildSubgraph.ts` template literal made git classify the
	@# whole file as binary regardless of .gitattributes — `git diff` printed
	@# "Binary files ... differ" instead of a line, `git grep` found nothing
	@# inside it, and a plain `grep` sweep across the tree returned a false
	@# clean rather than an error. Enumerates from the git index, not a
	@# filesystem walk; python3 does the byte scan. ~1s, no network.
	@bash scripts/check-nul-bytes.sh

ci-script-continuations-check: ## Run the lint:ci-script-continuations check (in the lint:repo-static CI job) locally (#5258)
	@# A `&&`/`||` line after a complete line, once YAML has folded the scalar, is a
	@# shell syntax error that glab ci lint does not see (web:schedule-bench).
	@# Needs PyYAML: the api venv has it, the CI job installs py3-yaml.
	@PY=$$([ -x packages/api/.venv/bin/python ] && echo packages/api/.venv/bin/python || echo python3); \
	  $$PY scripts/check-ci-script-continuations.py --self-test >/dev/null && $$PY scripts/check-ci-script-continuations.py

main-merge-skip-check: ## Run the lint:main-merge-skip check (in the lint:repo-static CI job) locally (#5086)
	@# Every job that runs on a main push carries .skip-on-main-merge or is on the
	@# keep-list; a skip whose MR arm does not cover its main arm fails. Needs PyYAML.
	@PY=$$([ -x packages/api/.venv/bin/python ] && echo packages/api/.venv/bin/python || echo python3); \
	  $$PY scripts/check-main-merge-skip.py --self-test >/dev/null && $$PY scripts/check-main-merge-skip.py

merge-provenance-check: ## Self-test main:merge-provenance (lint:merge-provenance in lint:repo-static) locally (#5086)
	@# The job itself runs only on main merge pushes; this proves its five assertions
	@# and its fail-closed API handling against a throwaway git repo and a stubbed API.
	@python3 scripts/check-merge-provenance.py --self-test >/dev/null 2>&1 || python3 scripts/check-merge-provenance.py --self-test

fuzz-deep-run-check: ## Self-test scheduler:fuzz-deep's timeout-to-failure mapping (in lint:repo-static) locally (#5258)
	@# Needs GNU timeout (coreutils); prints SKIP without it, CI always runs it.
	@sh scripts/fuzz-deep-run.sh --self-test

ci-api-tag-check: ## Fail if CI_API_TAG / CI_SCHEDULER_TAG no longer match their image inputs (#3275, #4791)
	@# A fixed image tag whose contents change is invisible to every runner that
	@# already cached it — three digests ran one commit and api:type-check
	@# disagreed with itself. The tag is stamped with a digest of the Dockerfile
	@# plus the three baked pyproject.toml files; this recomputes it. No network.
	@bash scripts/check-ci-api-tag.sh
	@bash scripts/check-ci-api-tag.sh --image scheduler

image-pip-check: ## Self-test the image pip-floor assertion (the real check runs in api:image-lock-check, #4642)
	@python3 scripts/check-image-pip.py --self-test

helm-metric-names-check: ## Fail if the Helm chart's PromQL names a series the app never emits (#2805)
	@# A PromQL name with no matching series is not an error anywhere in the
	@# stack: the alert silently never fires and the panel is silently blank.
	@# `helm lint` proves the template renders and cannot know what the app
	@# publishes. Stdlib Python over two chart files, milliseconds.
	@python3 scripts/check-helm-metric-names.py .

design-system-check: ## Run the lint:design-system-v2 check (in the lint:repo-static CI job) locally (#2941)
	@# The gate that polices hardcoded hex against the DS-v2 token ratchet. It was
	@# the one bespoke CI check with no pre-push mirror, so a breach passed locally
	@# and failed the pipeline — the exact round trip pre-push exists to prevent.
	@bash scripts/check-design-system-v2.sh --self-test
	@bash scripts/check-design-system-v2.sh

sync-roadmap: ## Regenerate the roadmap's collapsed issue lists from the public tracker (#872)
	@python3 scripts/sync-roadmap-issues.py

roadmap-sync-check: ## Run the docs:roadmap-sync self-test (in the docs:static CI job) locally
	@python3 scripts/sync-roadmap-issues.py --self-test
	@bash scripts/ci/roadmap-sync-mr.sh --self-test

zap-suppressions-check: ## Run the lint:zap-suppressions check (in the lint:repo-static CI job) locally (#4241)
	@bash scripts/check-zap-suppressions.sh --self-test
	@bash scripts/check-zap-suppressions.sh

retired-ds-v1-check: ## Run the lint:retired-ds-v1 check (in the lint:repo-static CI job) locally (#2239)
	@bash scripts/check-retired-ds-v1.sh --self-test
	@bash scripts/check-retired-ds-v1.sh

adr-status-check: ## Run the docs:adr-status check (in the docs:static CI job) locally (#2941)
	@# An ADR cited from shipped source must not say "Proposed", and the ADR index
	@# statistics on the website must match the tree. Adding any ADR breaks four
	@# hard-coded figures in architecture/decisions.md, which is a guaranteed red
	@# pipeline on every branch that writes one. ~3s, no network.
	@bash scripts/check-adr-status.sh --self-test
	@bash scripts/check-adr-status.sh

adr-module-paths-check: ## Run the docs:adr-module-paths check (in the docs:static CI job) locally (#2642)
	@python3 scripts/check-adr-module-paths.py --self-test
	@python3 scripts/check-adr-module-paths.py

version-status-check: ## Run the docs:version-accuracy check (in the docs:static CI job) locally (#2941)
	@# Past/present-tense claims about unshipped versions, plus the
	@# declaration-coverage ratchet over features/, administration/ and
	@# getting-started/. Editing a non-declaring page breaks its baseline hash, so
	@# any docs branch can trip this. Scope includes README.md since #3996 — the
	@# CLAUDE.md rule always named it, the scan never walked it. ~3s, no network.
	@bash scripts/check-version-status.sh
	@# The fixtures run in the same CI job; the forward-modal rules (#4727) and
	@# their negative controls are only exercised here.
	@bash scripts/check-version-status.sh --self-test
	@# The early-promotion guard (#2824) refuses an alpha cut against a version
	@# already promoted to the roadmap's "## Shipped" section while its "Ships in
	@# 0.X" callouts are still live — the edit that licenses release.sh to delete
	@# all 131 of them. It only ever executes at release time, so this self-test is
	@# the only signal that it still works. Same CI job. ~1s, no network.
	@bash scripts/check-early-promotion.sh --self-test

config-doc-links-check: ## Run the docs:config-links check (in the docs:static CI job) locally (#3190)
	@# Every https://docs.trueppm.com link in packages/helm/values.yaml and
	@# .env.example must resolve to a page and anchor that exist. Those two files
	@# had zero links between them; now that they have forty, a link that 404s is
	@# worse than none, because it reads as authoritative. <1s, no network.
	@bash scripts/check-config-doc-links.sh

docs-tree-split-check: ## Run the docs:tree-split check (in the docs:static CI job) locally (#2928)
	@# No *.md basename may exist in both docs/ and the published website tree,
	@# and no source pointer may name a docs/<published-tree>/ page that is not
	@# there. `docs/administration/` was a second, ungated copy of eight pages for
	@# months while `backup.sh --help` sent operators to the stale half. ~1s.
	@bash scripts/check-docs-tree-split.sh

ws-event-reachability-check: ## Run the docs:ws-event-reachability check (in the docs:static CI job) locally (#2941)
	@# Every WS event named in the published taxonomy must be deliverable to a
	@# client, or carry a `not deliverable` marker. 50ms.
	@bash scripts/check-ws-event-reachability.sh

ws-handler-conformance-check: ## Run the lint:ws-handler-conformance check (in the lint:repo-static CI job) locally (#3775)
	@# Every event broadcast_board_event() emits must have an on(...) handler in
	@# useProjectWebSocket.ts, or a waiver naming the issue that removes it — and
	@# the reverse, since a handler nothing emits is dead code. Three audits each
	@# found a different slice of this class (#2847, #3245, the 0.4 pre-release
	@# pass) because the only mechanism was convention plus review. ~1s.
	@bash scripts/check-ws-handler-conformance.sh --self-test
	@bash scripts/check-ws-handler-conformance.sh

docs-internal-links-check: ## Run the docs:internal-links check (in the docs:static CI job) locally (#2869)
	@# Every internal docs link must reach a page, heading anchor, asset or repo
	@# source file that exists. Reads the Markdown source, not dist/, so a
	@# starlight-versions snapshot cannot trip it. ~1s, no build, no network.
	@python3 scripts/check-docs-internal-links.py --self-test
	@python3 scripts/check-docs-internal-links.py

docs-frozen-versions-check: ## Run the docs:frozen-versions check (in the docs:static CI job) locally
	@# Every frozen docs version (content/docs/X.Y/) must still equal its tag. The
	@# freshness gates skip those pages, so nothing else notices an edit to one.
	@# Needs the version tags in this clone and node; ~2s, no build, no network.
	@node scripts/cut-docs-version.mjs --self-test
	@node scripts/cut-docs-version.mjs --check

docs-api-routes-check: ## Run the docs:api-routes check (in the docs:static CI job) locally (#3753)
	@# Every `METHOD /api/v1/…` the docs name must exist in docs/api/openapi.json,
	@# and schema operations missing from the API reference are a shrink-only
	@# ratchet (scripts/docs-api-reference-unlisted.txt). ~1s, no network.
	@python3 scripts/check-docs-api-routes.py --self-test
	@python3 scripts/check-docs-api-routes.py

error-codes-documented-check: ## Run the docs:error-codes check (in the docs:static CI job) locally (#4376)
	@# Every `code` string literal a Response({...})/warnings[] dict, an
	@# APIException.default_code, or a `code=` keyword emits under
	@# packages/api/src must be on errors.md or in the internal allowlist
	@# (scripts/error-code-internal-allowlist.txt); a documented code with no
	@# emission site left anywhere also fails. ~1s, no network.
	@python3 scripts/check-error-codes-documented.py --self-test
	@python3 scripts/check-error-codes-documented.py

helm-walkthrough-drift-check: ## Run the docs:helm-walkthrough-drift check (in the docs:static CI job) locally (#4027)
	@# scripts/helm-install-drill.sh's walkthrough leg must keep running the SAME
	@# namespace/Secret/my-values.yaml commands deployment.md documents — see
	@# scripts/check-helm-walkthrough-drift.py's own docstring for the two bugs
	@# (#4025) this catches a recurrence of. ~1s, no cluster, no network.
	@python3 scripts/check-helm-walkthrough-drift.py --self-test
	@python3 scripts/check-helm-walkthrough-drift.py

correctness-ledger-check: ## Run the docs:correctness-ledger check (in the docs:static CI job) locally (#5268)
	@# Every scheduler correctness ledger row cites evidence that exists. <1s, no network.
	@python3 scripts/check-correctness-ledger.py --self-test
	@python3 scripts/check-correctness-ledger.py

e2e-fixture-clock-check: ## Run the lint:e2e-fixture-clock check (in the lint:repo-static CI job) locally (#5120)
	@bash scripts/check-e2e-fixture-clock.sh --self-test
	@bash scripts/check-e2e-fixture-clock.sh

e2e-catchall-check: ## Run the lint:e2e-catchall check (in the lint:repo-static CI job) locally (#2941)
	@bash scripts/check-e2e-catchall.sh --self-test
	@bash scripts/check-e2e-catchall.sh

.PHONY: negated-closing-keywords-check env-example-version-check init-prod-check loading-skeleton-role-check otel-collector-e2e release-github-check
negated-closing-keywords-check: ## Run the lint:negated-closing-keywords check (in the lint:repo-static CI job) locally (#4926; commit messages only, no MR description before the MR exists)
	@bash scripts/check-negated-closing-keywords.sh --self-test
	@bash scripts/check-negated-closing-keywords.sh --commits

cost-ledger-check: ## Run the lint:cost-ledger check (in the lint:repo-static CI job) locally (the cost-ledger scripts' --self-test runs)
	@python3 scripts/cost-ledger --self-test
	@python3 scripts/subagent-tokens.py --self-test
	@python3 scripts/orchestrator-tokens.py --self-test
	@python3 scripts/est-cost.py --self-test
	@python3 scripts/cost-table.py --self-test
	@python3 scripts/post-mr-cost.py --self-test
	@python3 scripts/mr-cost-means.py --self-test
	@python3 scripts/lib/ledger_lines.py --self-test
	@bash scripts/tests/prepare-commit-msg.test.sh
	@bash scripts/tests/prepare-commit-msg.test.sh --mutate
	@bash scripts/tests/setup-hooks.test.sh
	@bash scripts/tests/cost-sweep-hook.test.sh
	@python3 scripts/lib/forge_http.py --self-test
	@python3 scripts/cost-record-gaps.py --self-test

dependency-gates-check: ## Run the lint:dependency-gates check (in the lint:repo-static CI job) locally (#3196)
	@bash scripts/check-dependency-gates.sh --self-test
	@bash scripts/check-dependency-gates.sh

web-types-drift-check: ## Run the lint:web-types-drift check (in the lint:repo-static CI job) locally (#2633)
	@# packages/web/src/api/types.ts and src/types/index.ts are hand-maintained. This fails
	@# when a field an interface in either shares with its mapped schema in docs/api/openapi.json disagrees on
	@# primitive kind — six user-id FKs sat typed `string` against integer PKs with
	@# nothing noticing. Kind only; see the script's docstring for what it skips. ~50ms.
	@python3 scripts/check-web-types-drift.py --self-test
	@python3 scripts/check-web-types-drift.py

semgrep-freshness-check: ## Run the lint:semgrep-freshness check (in the lint:repo-static CI job) locally (#3103)
	@# Exit 77 (a warning in CI) is not a failure of the push, so it is tolerated here.
	@bash scripts/check-semgrep-freshness.sh --self-test
	@bash scripts/refresh-semgrep-rules-mr.sh --self-test
	@bash scripts/update-semgrep-rules.sh --self-test
	@bash scripts/check-semgrep-freshness.sh || [ $$? -eq 77 ]

e2e-schema-guard-check: ## Run the lint:e2e-schema-guard check (in the lint:repo-static CI job) locally (#3440)
	@# The e2e mock layer is bound to docs/api/openapi.json by ONE line inside
	@# setupCatchAll. Delete it and 290 specs go back to asserting the front end
	@# against their own fixtures — with the whole suite still green, which is the
	@# same silence the binding was written to remove. This checks the wire is
	@# there, that CI is not disabling it, and that the drift ledger has not grown.
	@# ~50ms.
	@bash scripts/check-e2e-schema-guard.sh --self-test
	@bash scripts/check-e2e-schema-guard.sh

demo-nginx-allowlist-check: ## Run the demo nginx allowlist CI job locally (#2941)
	@bash scripts/check-demo-nginx-allowlist.sh

chart-registry-check: ## Prove the chart-registry gate can still fail — self-test only, no network (#3914)
	@# The live check reads GHCR and the GitLab registry, which no working tree
	@# controls, so only the self-test can run pre-push. It is the part that proves
	@# the publish guard and the default-resolution check still detect a chart that
	@# outranks its own pre-releases; the live read runs nightly in CI.
	@bash scripts/check-chart-registry.sh --self-test

gate-selftest-parity-check: ## Fail if a CI gate never proves it can fail, in its own job (#3194)
	@# boundary:imports passed a real Apache-2.0 violation for the whole life of the
	@# gate (#3172) while carrying a test suite that ran in a DIFFERENT image, so the
	@# suite was evidence about that image and nothing else. Same job is the only way
	@# to say same image, which is why this matches per job rather than per repo.
	@bash scripts/check-gate-selftest-parity.sh --self-test
	@bash scripts/check-gate-selftest-parity.sh

package-licenses-check: ## Run the lint:package-licenses check (in the lint:repo-static CI job) locally (#3217)
	@# Every separately-distributed package ships its own license text (#2632).
	@# Apache-2.0 §4(a) obliges a recipient of a distribution to receive the
	@# license, and the root LICENSE does not travel with a PyPI wheel, a
	@# crates.io sdist, or a packaged Helm chart.
	@#
	@# This was opted OUT of pre-push for five months under "requires installed
	@# dependency trees for five packages" — a reason written about the
	@# license:check:* DEPENDENCY jobs, not this one (#3217). It reads LICENSE and
	@# packages/*/LICENSE and diffs them: no network, no toolchain, 0.03s for the
	@# scan and 0.24s for the self-test.
	@bash scripts/check-package-licenses.sh --self-test
	@bash scripts/check-package-licenses.sh

scheduler-sdist-check: ## Run the scheduler:sdist-check CI check locally (lock:check job) (#4520)
	@# Builds the trueppm-scheduler sdist from a copy of the package with dev
	@# artifacts planted in it, and fails if any leak or a required file is missing.
	@bash scripts/check-scheduler-sdist.sh --self-test
	@bash scripts/check-scheduler-sdist.sh

prepush-parity-check: ## Fail if a CI check script has no pre-push mirror and no opt-out (#2941)
	@# The durable half of #2941. The pre-push list was a historical accretion —
	@# each gate added by hand as it was written, and nothing checking the list
	@# stayed complete. This derives the CI set instead of restating it.
	@bash scripts/check-prepush-parity.sh --self-test
	@bash scripts/check-prepush-parity.sh

nginx-headers-check: ## Fail if the five nginx configs disagree on the hardening baseline (#2849)
	@# The SPA is served from five separate nginx configs across three trees, and
	@# nothing compared them until #2849: the Helm production branch — the path
	@# the docs recommend — rendered the SPA with no security headers at all
	@# while both compose paths set four, and the image-baked config still
	@# proxied /admin/ unthrottled after #2569 hardened the rendered siblings.
	@# bash + awk over four files plus two helm renders; seconds. The helm halves
	@# are skipped (loudly) when helm is not on PATH — CI always has it.
	@bash scripts/check-nginx-security-headers.sh

otel-collector-e2e: ## Run the otel:collector-e2e CI job locally (#3944): real OTLP collector; needs Docker, Postgres, Valkey
	@# Not part of pre-push: it needs a Docker daemon and live datastores.
	@bash scripts/otel-collector-e2e.sh --self-test
	@bash scripts/otel-collector-e2e.sh

nginx-syntax-check: ## Run the nginx:syntax CI job locally (#4356)
	@# nginx:headers and security:demo-nginx-allowlist both parse the rendered
	@# chart ConfigMap's nginx TEXT; neither proves it parses as nginx. This runs
	@# the pinned nginx-unprivileged image's own `nginx -t` against all three
	@# rendered variants (production, demo share-link, demo interactive). Needs
	@# docker, helm and yq; skipped (loudly) when any is unavailable — CI always
	@# has all three. A few seconds of container startup plus three `nginx -t`
	@# calls (~1s each, measured locally).
	@bash scripts/check-helm-nginx-syntax.sh

sigpipe-readers-check: ## Fail if a shell script pipes into an early-exit reader (grep -q / head) (#3942)
	@# Under `set -o pipefail` an early-exiting reader SIGPIPEs the writer and a
	@# present match reads as missing — release.sh's `git tag | grep -qxF "$$TAG"`
	@# guard was one. Walks every script under scripts/, not a hand-listed few.
	@bash scripts/check-sigpipe-readers.sh --self-test
	@bash scripts/check-sigpipe-readers.sh

served-assets-check: ## Self-test the served-asset checker the web image publish runs (#4338)
	@# The real check needs a booted web image, which pre-push does not build; it
	@# runs in web:publish and ci:build-deploy-images. This is the repo-only half:
	@# prove the checker still rejects a chunk served as the SPA index.html fallback.
	@sh scripts/check-served-assets.sh --self-test

release-github-check: ## Self-test the scripts release:github runs on a v* tag (#5371)
	@# The job itself needs a tag, the GitHub mirror and GHCR; this is the repo-only half.
	@bash scripts/classify-release-tag.sh --self-test
	@bash scripts/check-image-platforms.sh --self-test
	@sh scripts/github-release-notes.sh --self-test
	@bash scripts/wait-github-tag.sh --self-test

compose-image-pins-check: ## Fail if a third-party image in a shipped compose file has no version tag (#3228)
	@# `certbot/certbot` shipped untagged in docker-compose.prod.yml — the only
	@# unpinned image in the production stack, and the one component that owns TLS
	@# issuance and renewal. Docker resolved it to `latest`, so the version moved
	@# under a running install with no diff and no pipeline event. It survived a
	@# deliberate hardening pass (#3189) because an `image:` line with no tag reads
	@# as one with a tag unless you look for the colon.
	@# First-party `${APP_VERSION:-latest}` refs are out of scope on purpose.
	@# grep + sed over four files; well under a second.
	@bash scripts/check-compose-image-pins.sh

compose-project-names-check: ## Fail if a standalone compose file has no `name:` pin or shares one (#3928)
	@# docker-compose.yml and docker-compose.demo.yml pinned no project name, so on
	@# a default clone (directory `trueppm`) they resolved to prod's `trueppm` pin:
	@# dev and prod shared `trueppm_postgres_data`, and demo recreated prod's
	@# db/api/nginx containers in place. Pure grep/sed over four files; well under
	@# a second, and needs no docker daemon.
	@bash scripts/check-compose-project-names.sh

compose-nginx-shutdown-check: ## Fail if prod compose nginx lacks worker_shutdown_timeout or a longer stop_grace_period (#4366)
	@bash scripts/check-compose-nginx-shutdown.sh

tracker-refs-check: ## Fail if this branch adds a reference to a closed issue, keeps one to an issue it closes, or drops a required one (#4925)
	@# The MR-caused half of the five tracker-reading CI gates (TRACKER_GATE_MODE=diff),
	@# measured against `git merge-base origin/main HEAD`, with the branch's commit
	@# messages as the closing-keyword source (no MR exists yet). Makes no tracker
	@# call when the branch adds and closes nothing; fails closed when it must and
	@# cannot (offline: set the gate's *_ALLOW_UNRESOLVED=1 to push anyway).
	@# Tracker drift (an issue closed elsewhere) is NOT checked here; it goes to
	@# the nightly tracker:drift-report. Output is shown only on failure.
	@export CI_PROJECT_ID="$${CI_PROJECT_ID:-trueppm%2Ftrueppm}" TRACKER_GATE_MODE=diff; \
	for g in scripts/check-scheduler-readme-limitations.sh scripts/check-todo-grep.sh \
	  scripts/check-known-issues-freshness.sh scripts/check-suppression-issues.sh \
	  scripts/check-claude-md-stale-issues.sh; do \
	  out=$$(bash $$g 2>&1) || { printf '%s\n' "$$out" | grep -vE '^(WARNING|  )' >&2; echo "tracker-refs-check: $$g failed" >&2; exit 1; }; \
	done

dead-code-check: ## Run the api:dead-code CI check locally (report-only vulture, #1309)
	@python3 scripts/check-dead-code.py --self-test --allow-missing-tool
	@python3 scripts/check-dead-code.py --allow-missing-tool

duplication-check: ## Run the lint:duplication CI check locally (report-only jscpd, #1309)
	@python3 scripts/check-duplication.py --self-test --allow-missing-tool
	@python3 scripts/check-duplication.py --allow-missing-tool

env-example-version-check: ## Fail if .env.example does not pin the latest stable release
	@bash scripts/check-env-example-version.sh --self-test
	@bash scripts/check-env-example-version.sh

init-prod-check: ## Run init-prod.sh against a stub docker in a throwaway directory
	@bash scripts/tests/init-prod.test.sh

compose-ports-check: ## Fail if docker-compose.yml publishes a port on a non-loopback interface (#4648)
	@# The dev stack runs DEBUG + AllowAny + a per-install generated SECRET_KEY (#4672); #3189 loopback-bound
	@# db/mailpit but left api/web on 0.0.0.0. Pure text scan; no docker daemon.
	@bash scripts/check-compose-ports.sh

# ONE PREREQUISITE PER LINE (#3743). Make accumulates prerequisites across
# repeated recipe-less rule lines, so this is the same target as one long line.
# It is split because every new gate used to append to that one line, so any two
# branches that each added a gate conflicted on it. Add a gate as its own
# `pre-push-checks: <target>` line; only the first line carries the `##` help text.
pre-push-checks: ## Run pre-push gate subtargets (use via `pre-push`, not directly)
pre-push-checks: scheduler-lint
pre-push-checks: scheduler-typecheck
pre-push-checks: api-lint
pre-push-checks: api-typecheck
pre-push-checks: web-lint
pre-push-checks: web-typecheck
pre-push-checks: web-knip
pre-push-checks: migrations-check
pre-push-checks: migrations-numbering
pre-push-checks: migrations-constraint-safety
pre-push-checks: migration-upgrade-notes-check
pre-push-checks: one-way-migrations-check
pre-push-checks: bulk-create-server-version-check
pre-push-checks: app-layering-check
pre-push-checks: settings-contract-check
pre-push-checks: pairings-check
pre-push-checks: upload-generic-package-check
pre-push-checks: api-engine-boundary-check
pre-push-checks: check-evals
pre-push-checks: on-commit-durability-check
pre-push-checks: schema-check
pre-push-checks: openapi-check
pre-push-checks: schema-breaking-check
pre-push-checks: sonar-exclusions-check
pre-push-checks: curl-hardening-check
pre-push-checks: request-body-guards-check
pre-push-checks: summary-duration-units-check
pre-push-checks: extension-signals-check
pre-push-checks: extension-points-check
pre-push-checks: migration-imports-check
pre-push-checks: pypi-id-tokens-check
pre-push-checks: artifact-assertions-check
pre-push-checks: build-system-pins-check
pre-push-checks: publish-artifact-installs-check
pre-push-checks: dependency-soft-delete-check
pre-push-checks: membership-live-floor-check
pre-push-checks: pii-exposure-check
pre-push-checks: time-bound-comments-check
pre-push-checks: enterprise-boundary-check
pre-push-checks: boundary-doc-check
pre-push-checks: release-labels-check
pre-push-checks: demo-readonly-check
pre-push-checks: helm-metric-names-check
pre-push-checks: nginx-headers-check
pre-push-checks: nginx-syntax-check
pre-push-checks: compose-image-pins-check
pre-push-checks: sigpipe-readers-check
pre-push-checks: release-github-check
pre-push-checks: served-assets-check
pre-push-checks: compose-project-names-check
pre-push-checks: compose-nginx-shutdown-check
pre-push-checks: compose-ports-check
pre-push-checks: playwright-pins-check
pre-push-checks: image-digest-parity-check
pre-push-checks: nginx-location-parity-check
pre-push-checks: nul-bytes-check
pre-push-checks: ci-script-continuations-check fuzz-deep-run-check main-merge-skip-check
pre-push-checks: merge-provenance-check
pre-push-checks: api-scheduler-lock-check
pre-push-checks: ci-api-tag-check
pre-push-checks: image-pip-check
pre-push-checks: web-rule-numbers-check
pre-push-checks: web-row-vocabulary-check
pre-push-checks: design-system-check
pre-push-checks: retired-ds-v1-check
pre-push-checks: zap-suppressions-check
pre-push-checks: roadmap-sync-check
pre-push-checks: dropdown-scroll-check
pre-push-checks: hover-reveal-focus-check
pre-push-checks: dark-text-white-check
pre-push-checks: loading-skeleton-role-check
pre-push-checks: anchored-popover-check
pre-push-checks: focus-trap-focuskey-check
pre-push-checks: aria-modal-focus-trap-check
pre-push-checks: adr-status-check
pre-push-checks: adr-module-paths-check
pre-push-checks: version-status-check
pre-push-checks: tracker-refs-check
pre-push-checks: config-doc-links-check
pre-push-checks: scheduler-conformance-check
pre-push-checks: docs-tree-split-check
pre-push-checks: ws-event-reachability-check
pre-push-checks: ws-handler-conformance-check
pre-push-checks: docs-internal-links-check
pre-push-checks: docs-frozen-versions-check
pre-push-checks: docs-api-routes-check
pre-push-checks: error-codes-documented-check
pre-push-checks: helm-walkthrough-drift-check
pre-push-checks: correctness-ledger-check
pre-push-checks: e2e-catchall-check
pre-push-checks: e2e-fixture-clock-check
pre-push-checks: demo-nginx-allowlist-check
pre-push-checks: chart-registry-check
pre-push-checks: package-licenses-check
pre-push-checks: scheduler-sdist-check
pre-push-checks: mobile-version-check
pre-push-checks: env-example-version-check
pre-push-checks: init-prod-check
pre-push-checks: dead-code-check
pre-push-checks: duplication-check
pre-push-checks: prepush-parity-check
pre-push-checks: gate-selftest-parity-check
pre-push-checks: pre-push-wasm
pre-push-checks: pre-push-mobile
pre-push-checks: role-route-matrix-check
pre-push-checks: e2e-schema-guard-check
pre-push-checks: web-types-drift-check
pre-push-checks: dependency-gates-check
pre-push-checks: semgrep-freshness-check
pre-push-checks: cost-ledger-check
pre-push-checks: negated-closing-keywords-check
pre-push-checks: e2e-drift-check

# Lower this (`make pre-push PREPUSH_JOBS=2`) on a machine short of memory.
PREPUSH_JOBS ?= 4

pre-push: node-version-check pre-push-collision-check pre-push-behind-warn ## Run pre-push CI gates in parallel (lint+typecheck, migrations, schema). Diff-coverage runs in CI only — run `make coverage-diff` to check locally.
	@# Re-invoke ourselves with -j to fan out the independent lint/typecheck/
	@# migration/schema jobs across cores. Output may interleave on failure;
	@# each subtarget prefixes its own output so attribution is still readable.
	@# The whole output also goes to a per-worktree log, so a failing step's
	@# diagnostic survives an interleaved or truncated terminal (#3959).
	@# Memory-hungry steps additionally queue across worktrees (scripts/heavy-lock.py).
	@log="$$(git rev-parse --git-dir)/pre-push-output.log"; \
	bash -c 'set -o pipefail; "$$1" -j "$$2" pre-push-checks 2>&1 | tee "$$3"' _ "$(MAKE)" "$(PREPUSH_JOBS)" "$$log" \
	  || { echo "✗ Pre-push checks failed. Full output: $$log"; exit 1; }
	@echo ""
	@echo "✅ Pre-push checks passed. Safe to git push."
	@# Best-effort sweep of merged worktrees after a successful gate run. Allowed
	@# to fail (e.g. offline) without blocking the push — pre-push's job is to
	@# validate the code, not the worktree state.
	@bash scripts/wt prune 2>/dev/null || true

# ─── Build ────────────────────────────────────────────────────────────────────
build: ## Build the web bundle
	cd packages/web && npm run build

# ─── Marketing screenshots ────────────────────────────────────────────────────
screenshots: ## Regenerate the marketing product shots to ~/Downloads (needs `npm run dev` on :5173)
	@# Deterministic mocked/clock-pinned shots for the marketing site + deck (#380).
	@# NOT part of `web:e2e` — runs via its own Playwright config. The web dev
	@# server must already be serving on :5173 (make up, or `npm run dev`).
	@# Full procedure: packages/web/e2e/README.md.
	cd packages/web && npm run screenshots

# ─── Dev ──────────────────────────────────────────────────────────────────────
up: ## Start the dev stack — web HMR :5173, API :8000, DB :5432
	docker compose up -d

down: ## Stop the dev stack
	docker compose down

logs: ## Tail dev stack logs
	docker compose logs -f

admin: ## Print the bootstrapped admin password (created on first `make up`)
	@docker compose exec api cat /tmp/trueppm_admin_password 2>/dev/null \
	  || echo "Password file not found — run 'make up' first, then retry."

# ─── Production ───────────────────────────────────────────────────────────────
up-prod: ## Start the production stack (requires .env — run init-prod.sh first)
	docker compose -f docker-compose.prod.yml up -d

release-smoke: ## Boot the dev stack, seed demo data, and curl every shipped endpoint
	@bash scripts/smoke-test.sh

# ─── Claude harness ───────────────────────────────────────────────────────────
# Deliberately NOT part of `pre-push` or CI: the memory store is a per-user,
# per-machine directory outside the repo, so it can never be a shared gate. Run
# at dot-release close beside changelog assembly and migration squashing (#3577).
memory-check: ## Check the Claude memory index for size and dangling links
	@bash scripts/check-memory-index.sh

# ─── Clean ────────────────────────────────────────────────────────────────────
clean: ## Remove generated files and caches
	rm -rf dist/ build/ \
	       packages/web/dist/ \
	       packages/scheduler/dist/ packages/scheduler/build/ \
	       packages/api/dist/ packages/api/build/ \
	       .coverage htmlcov/ coverage/ \
	       .mypy_cache/ .ruff_cache/ .pytest_cache/
	find . -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
	find . -type d -name "*.egg-info" -exec rm -rf {} + 2>/dev/null || true
