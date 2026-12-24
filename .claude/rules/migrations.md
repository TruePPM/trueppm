---
paths:
  - "packages/api/**/migrations/**"
  - "packages/api/**/models.py"
  - "packages/api/**/models/**"
  - "packages/api/**/backfill.py"
---

Root `CLAUDE.md` points here. Moved from it verbatim (#4875).

## Migration discipline

Django migrations are cheap to create and cheap to throw away while we are pre-1.0
alpha. The goal is **not** to minimize migration count day-to-day — fighting the
count leads to hand-edited migrations, which are far more dangerous than many clean
ones. The goal is that each migration stays clean and the overall history stays
short enough to be signal. Eight rules:

1. **Batch model edits, then run `makemigrations` once per feature.** The biggest
   source of sprawl is re-running `makemigrations` while iterating on a model in a
   single branch (add field → migrate → rename → migrate → add index → migrate =
   three migrations for one change). Finish the model design first, then generate
   one migration. If a branch still ends up with several WIP migrations, squash them
   to one before the MR: `python manage.py squashmigrations --no-optimize <app> <start> <end>`
   — see rule 6 for why `--no-optimize` is never optional.
2. **Prefer `Meta.indexes` / `Meta.constraints` over `RunSQL`.** Anything declared
   in model `Meta` is regenerated automatically by `makemigrations` and therefore
   survives a squash; raw `RunSQL` lives outside model state and is silently dropped
   when migrations are regenerated. Reach for raw SQL only for what the ORM genuinely
   cannot express (PostgreSQL extensions, ltree GiST indexes, `CREATE INDEX
   CONCURRENTLY`) — and see the non-regenerable-ops list below.
3. **Never import a migration module in a test.** `importlib.import_module(
   "...migrations.0019_backfill_...")` couples the suite to migration *file names*,
   which a squash deletes (this broke five test files in #1286). Assert the *outcome*
   on the model/serializer instead; if a data backfill needs a unit test, test the
   underlying function it calls, not the migration wrapper.
   A migration also never imports live `apps.<app>.services`, `apps.<app>.bundled_templates` or `apps.<app>.sequence` (the sync allocator): copy the callee into the app's `backfill` module (a frozen snapshot, deliberately not kept in sync). `make migration-imports-check` / `api:migration-imports` enforces exactly those three module names; a callee living elsewhere (e.g. `scheduling.views`) is not caught, so freeze it too.
4. **Keep the `api:migration-check` CI gate (`makemigrations --check --dry-run`).**
   It proves the committed migrations fully describe the models — catching a
   hand-edited migration that diverged, a forgotten regenerate after a model change,
   and an unfaithful squash.
5. **Regenerate with the full recipe.** `makemigrations` output is not ruff-clean
   (import order + long `help_text` / `choices` lines). Always follow with
   `ruff check --fix <migrations> && ruff format <migrations>`. `E501` is ignored for
   `*/migrations/*.py` in `pyproject.toml` because a generated long string literal
   cannot be wrapped without hand-editing generated code, which defeats clean
   regeneration.
6. **Squash to a fresh baseline at each minor-version release with `replaces=`.**
   Migrations *should* accumulate between releases — that is their job. At each
   `0.x → 0.(x+1)` boundary, collapse each app's history with Django's
   `squashmigrations --no-optimize`, which generates a `0001_squashed_…` migration
   carrying a `replaces=` list, and put "squash migrations" on the release checklist
   next to changelog assembly. **Always pass `--no-optimize`** — without it the
   optimizer silently drops any `elidable=True` `RunPython`/`RunSQL` operation from
   the migrations being replaced, which is how the 0.4 squashes of access,
   notifications, projects, teams, and webhooks lost real data steps (#4320).
   `packages/api/tests/test_squash_data_op_parity.py` is the automated backstop: it
   walks the migration graph and fails if a squash ever drops a data op again, so a
   skipped `--no-optimize` is caught even if this step is forgotten. This is the
   **non-destructive** approach adopted in #1286: the
   original migrations stay on disk and remain applyable, so fresh installs use the
   collapsed migration while existing local/dev/deployed databases upgrade as a
   **no-op** — no drop, no recreate, no data-migration step. Do **not** hand-write a
   regenerated `0001_initial` to replace the history; that path cannot reproduce the
   non-regenerable operations below and would force every existing database to be
   dropped.
7. **Repair the data before you add a constraint to a populated table.**
   `AddConstraint` (and `AlterField(unique=True)` and a non-empty `AlterUniqueTogether`, which emit the same validating DDL, #4109) builds and *validates* its index against every existing row, and
   migrations run on container start — so one violating row is an upgrade
   crash-loop, not a failed deploy you can roll back at leisure (#3068). Precede it
   with a `RunPython` repair, as `projects.0121` and `projects.0148` do. Where
   existing rows provably cannot violate the constraint, say why in a
   `# safe-constraint: <reason>` comment on the operation. `make pre-push` and the
   `api:migration-constraint-safety` check (in the `api:static` CI job) enforce one or the other, and recognize
   four shapes without a comment: the model is created in the same migration (empty
   table), the migration declares `replaces=` and every migration it replaces is in `scripts/released-migrations.txt` (regenerated with `--update-released`; a squash of unshipped migrations is scanned like any other), the same migration runs
   `AlterUniqueTogether` for that model (a `unique_together` conversion is already
   enforced), or a `RunPython` precedes the constraint. `AddField(unique=True)` is
   not scanned: a new column has no pre-existing duplicate values unless a default is
   supplied — a default-valued unique `AddField` on a populated table must carry a
   repair or be rejected in review.
   On a table too large to validate under lock, add a `CheckConstraint` as `NOT VALID` then `VALIDATE CONSTRAINT` in a separate step, and batch any bulk `UPDATE`. Editing an already-applied migration does nothing for existing installs, so this applies to new migrations only.

   Be honest about what that buys: an opt-out comment is a rubber stamp, exactly like
   `--update-baseline` on the docs gate, and it cannot stop a wrong answer. What it
   removes is the **silence** — before it, `api:migration-check` went green on the
   #3068 migration and that green read as evidence about the migration when it was
   evidence about something else entirely. `makemigrations --check` never opens a
   database, so the class had no gate at all.
8. **"Single-replica install" stops being an available migration-safety argument once
   a shipped values file ships multiple replicas.** A single-release destructive
   change (a `RemoveField` with no `null=True`-then-remove deprecation window, in
   particular) is only rollout-safe if no old pod can serve requests against the new
   schema — and that argument only holds while every reference install genuinely runs
   one API replica. `packages/helm/values-prod.yaml` sets `replicaCount: 2`, and the
   API Deployment carries no explicit `strategy:` block, so Kubernetes' default
   RollingUpdate surges a pod at any replica count >= 1: the population "single-replica
   install" describes does not include the chart's own production reference values
   (#3782). Before writing that argument into a migration docstring, check
   `packages/helm/values-prod.yaml`'s current `replicaCount` and the affected
   Deployment's `strategy:` block — do not assert "every self-hosted deployment we know
   of" from memory. Treat a single-release destructive `RemoveField` as HA-unsafe
   unless one of: (a) a `null=True`-then-remove two-release deprecation window; (b) the
   *old* code's read path already tolerates the missing column — a shim only helps if
   it ships in the same release as, or earlier than, the drop, since it cannot
   retroactively patch a pod already running the old image; or (c) the transient
   window is explicitly accepted and disclosed in that release's upgrade notes
   (`packages/website/src/content/docs/getting-started/upgrade.md`).

**Why `replaces=` and not a regenerated `0001_initial`.** `makemigrations` cannot
reproduce operations that live outside model state, so a hand-regenerated initial
migration would silently lose them — which is exactly why the squash keeps the
originals via `replaces=` instead of starting from scratch. The operations that
cannot be regenerated, and therefore depend on the originals being retained:
- `CREATE EXTENSION ltree` and `CREATE EXTENSION pg_trgm` — `RunSQL`, must run
  *before* any `CreateModel` that uses an ltree field or `gin_trgm_ops`;
- `CREATE EXTENSION btree_gist` — `RunSQL`, must run *before* the
  `(project, wbs_path)` `ExclusionConstraint` on `projects_task`, which needs GiST
  support for `=` on the UUID `project` column (`wbs_path`'s own ltree GiST opclass
  already has it);
- the GiST index on `projects_task.wbs_path` — `RunSQL` (powers ltree subtree /
  ancestor queries);
- the composite `(project_id, history_date)` index on `projects_historicaltask` —
  a raw `CREATE INDEX` operation;
- the IMMUTABLE `wbs_sort_key(ltree)` SQL function (`projects.0171`) — `RunSQL`;
  it must exist before `task_proj_wbs_sort_idx` is built and before any query on
  `Task`'s default ordering, so a regenerated `0001_initial` would break every task
  query. Keep it via `replaces=`;
- the functional index on `UPPER(auth_user.email::text)` (`profiles.0009`) — a raw
  `CREATE INDEX` operation. `auth.User` is a `django.contrib` model we do not own,
  so `Meta.indexes` is unavailable and the index exists **DB-side only**, with no
  `state_operations`. It backs the `email__iexact` lookups on the login fallback,
  password reset, OIDC account linking, workspace invites and inbound Jira
  assignee mapping; Django compiles `iexact` to `UPPER(email::text) = UPPER(%s)`,
  so a plain btree on the column would not be used and cannot substitute for it.
  `revoke_api_tokens` is the one call site it does **not** help — it matches
  `username` OR `email` in a single query, and an OR can only use indexes when
  both sides have one.

Trigram **GIN** indexes are declared in model `Meta` and regenerate automatically;
only the raw `RunSQL` and extension operations rely on the originals being kept.

**A `replaces=` squash does not reset databases.** Because the original migrations
remain applyable, a database whose tables already exist simply records the squashed
migration as applied (Django sees its `replaces=` set is fully applied) and carries
on — there is no `DROP DATABASE`, no recreate, and no data loss. The earlier
destructive delete-and-regenerate approach, which *would* have required every
operator and developer to drop their local DB, was evaluated and **rejected** in
#1286 in favor of `replaces=`.
