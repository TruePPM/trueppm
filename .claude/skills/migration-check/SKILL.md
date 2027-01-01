---
name: migration-check
model: sonnet
description: >
  Django migration safety audit for TruePPM. Use whenever a models.py file is
  modified to catch missing migrations, destructive operations, and NOT NULL columns
  without defaults before CI or, worse, production.
---

# Migration Check Skill

You are auditing Django migrations for a TruePPM branch before merge.

## Checklist

### Migration Exists
- [ ] Every model change has a corresponding migration (`makemigrations --check` passes)
- [ ] The migration file is committed on the same branch as the model change
- [ ] Migration is in the correct app directory (`apps/<app>/migrations/`)

### Destructive Operations
- [ ] No column removed (`RemoveField`) without a prior deprecation cycle
  - Correct process: deprecate in release N (null=True), remove in release N+1
- [ ] No table renamed or dropped without a data migration preserving existing data
- [ ] No index removed that active queries depend on (check `wbs_path` GiST, all FK indexes)
- [ ] If a single-release destructive `RemoveField`/`RemoveIndex`/etc. is justified in
  its docstring by "single-replica install" (or equivalent — "no install runs multiple
  replicas"), that justification is checked against `packages/helm/values-prod.yaml`'s
  current `replicaCount` and the affected Deployment's `strategy:` block, not asserted
  from memory. `values-prod.yaml` ships `replicaCount: 2` and the API Deployment has no
  `strategy:` overriding Kubernetes' default RollingUpdate — so "single-replica" does
  not describe the chart's own production reference posture, and a docstring resting on
  it is stale the moment a values file ships >1 replica (#3782, `.claude/rules/migrations.md`, Migration
  discipline rule 8). Accept the migration only if the docstring instead shows one of:
  a `null=True`-then-remove deprecation window, a read-path shim shipped in the same or
  an earlier release than the drop (a shim in the *dropping* release cannot help a pod
  already running the old image), or an explicitly disclosed and accepted transient
  window in the release's upgrade notes.

### NOT NULL Safety
- [ ] Every new non-nullable column has a `default=` in the migration
  - If no sensible default exists, the column must be `null=True` until backfilled
- [ ] `server_version` default is `0` or `1` (never null, never missing)
- [ ] UUID primary keys have `default=uuid.uuid4` (Django handles this automatically)

### Reversibility
- [ ] The migration is reversible: `migrate <app> <prev_migration>` succeeds
  - `RunSQL` operations must include a `reverse_sql` argument
  - `RunPython` operations must include a `reverse` function
  - Exception: `CreateExtension` (ltree) is non-reversible but acceptable; document why
- [ ] Data migrations do not assume a fixed data state that may not hold on all envs

### ltree / Custom Fields
- [ ] Any migration adding `wbs_path` (LtreeField) includes `CREATE EXTENSION IF NOT EXISTS ltree`
  as the first operation (idempotent)
- [ ] The GiST index on `wbs_path` is created via `RunSQL`, not `AddIndex` (ltree requires it)
- [ ] New custom field types have `db_type()` returning the correct PostgreSQL type

### Multi-Table / Cross-App
- [ ] ForeignKey additions use `on_delete=PROTECT` (default for TruePPM) unless
  cascade semantics are explicitly intended and documented
- [ ] ForeignKeys across apps use string references (`"projects.Task"`), not direct imports
- [ ] `unique_together` → `UniqueConstraint` (the modern Django form); no new `unique_together`

### Migration Squashing
- [ ] Do not squash migrations that are already applied in any live environment
- [ ] Squash only unapplied migrations on a feature branch, or do a full squash on a
  dedicated `chore/squash-migrations` branch after a major release

- [ ] **A no-op reverse is not a rollback.** For every `RunPython`/`RunSQL` with a no-op or missing reverse, and every `RemoveField` or `DeleteModel`, read what the forward step writes. `make one-way-migrations-check` (`api:one-way-migrations`) fails until the migration has a line in `scripts/one-way-migrations.txt`: `harmless` only if it changes no value that existed before it ran, otherwise `listed`, with a row in the rollback section of `administration/deployment.md`. It cannot judge whether `harmless` is right.
- [ ] **Additive does not mean downtime-free.** For every `AddConstraint`, non-concurrent `AddIndex`, `ExclusionConstraint`, or `RunSQL CREATE EXTENSION` in the release's migration set, check whether it takes a table lock proportional to row count or needs a database privilege. If it does, check that the release's upgrade notes (`getting-started/upgrade.md`) name it. Upgrade notes that list only the destructive ops, and claim "no downtime beyond migrate", are wrong when an additive op locks a large table. `make migration-upgrade-notes-check` (`api:migration-upgrade-notes`) enforces the naming half for unreleased migrations; it cannot judge whether the note is accurate.
- [ ] **Search the whole published docs tree before reporting operator documentation as missing** (`grep -rn "<term>" packages/website/src/content/docs/`), and quote the command in the finding. The upgrade page is not the only place a step can be documented.

## How to Verify Locally

```bash
# Check no missing migrations
cd packages/api
PYTHONPATH=src DJANGO_SETTINGS_MODULE=trueppm_api.settings.dev \
  python manage.py makemigrations --check --dry-run

# Verify forward migration applies
PYTHONPATH=src DJANGO_SETTINGS_MODULE=trueppm_api.settings.dev \
  python manage.py migrate

# Verify reversibility (replace app/0001 with actual target)
PYTHONPATH=src DJANGO_SETTINGS_MODULE=trueppm_api.settings.dev \
  python manage.py migrate <app> <previous_migration_number>
```

## Output Format

State the verdict: **PASS**, **FAIL**, or **NEEDS REVIEW**.

For each issue:
```
### [CRITICAL|HIGH|MEDIUM|LOW] Issue Title
**Migration**: apps/<app>/migrations/<file>.py : line
**Problem**: e.g., "NOT NULL column added without default"
**Risk**: e.g., "Will fail on production deploy if table has existing rows"
**Fix**: Exact change needed
```

If all checks pass: confirm migration name, operations performed, and reversibility status.
