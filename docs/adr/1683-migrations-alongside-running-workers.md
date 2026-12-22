# ADR-1683: Migrations alongside running Celery workers

## Status

Accepted (2026-12-21), #5428. Builds on #5426 (first-start ordering) and #3188
(`migrate_locked`).

## Context

#5426 ordered first start: on a fresh install `celery-beat` (Helm init container
`wait-for-migrations`) and the dev Compose `celery`/`celery-beat` (`depends_on: api:
service_healthy`) wait until migrations have run. Two paths still migrate while
workers are executing tasks:

1. **`helm upgrade`.** The new api pods run `migrate_locked` in their `migrate` init
   container. At the same moment the previous release's `celery-worker`,
   `celery-worker-heavy` and (until its `Recreate` replacement starts) `celery-beat`
   pods keep running tasks. A RollingUpdate keeps an old pod until its replacement is
   Ready, so the overlap is structural, not a race.
2. **Dev Compose restart.** `depends_on` applies only when Compose starts a
   container, so `docker compose restart api` or `up -d --build api` with new
   migrations ran `migrate` while `celery` and `celery-beat` kept going.

The hazard in both is **lock contention**. A migration that needs ACCESS EXCLUSIVE
(`ALTER TABLE`, `AddConstraint`, a non-concurrent index) queues behind any worker
transaction that touched the table, and every later query on that table queues behind
the migration. The application stalls for as long as the worker holds its lock, or the
two deadlock (the #5426 symptom). `values-prod.yaml` runs `replicaCount: 2`, so
"single replica" is not an available argument (CLAUDE.md migration rule 8).

A second, separate hazard is **version skew**: old worker code running against the
new schema (a dropped or renamed column). This ADR does not solve it; see
"What this does not cover".

## Options considered for the Helm upgrade path

**A. `pre-upgrade` hook Job that scales the workers to zero, migrates, and lets the
upgrade scale them back.** Gives true ordering, but:
- the Job needs a ServiceAccount with `patch` on `deployments/scale` in the release
  namespace, a new write privilege on every install, where the chart today mounts no
  token in any pod (`automountServiceAccountToken: false`);
- replicas owned by an HPA or KEDA (`autoscaling.worker`, `scaledobject-heavy`) are
  not restored by `helm upgrade`, which renders no `replicas:` for them, so a scale to
  zero can stick;
- `helm template | kubectl apply` drops hooks entirely; Argo CD maps `pre-upgrade` to
  `PreSync` but runs it on *every* sync, including the first, where (as on any
  `helm install`) hooks run before the release's Secrets and ConfigMaps exist;
- background work stops for the length of every migration, even an empty one.

**B. Worker Deployments with `strategy: Recreate` plus the init-container gate.**
Recreate terminates old pods and starts new ones in parallel with the api rollout, so
the old workers' warm shutdown (up to `terminationGracePeriodSeconds`) still overlaps
the migration. It narrows the window without ordering it, and adds a worker outage to
every upgrade.

**C. Bound every migration's lock wait and retry (chosen), plus gate new worker
pods.** No new privilege, no hook, works identically under `helm upgrade`, Argo,
Flux and `helm template`.

## Decision

1. **`migrate_locked` bounds table-lock waits.** Every schema statement a migration
   runs inside its transaction (one starting `ALTER`, `CREATE`, `DROP`, `LOCK`,
   `TRUNCATE`, `COMMENT`, `REINDEX`, `CLUSTER`, `REFRESH`, `GRANT`, `REVOKE` or `DO`,
   `RunSQL` included) is preceded by `SET LOCAL lock_timeout = '<n>s'`
   (`--ddl-lock-timeout`, default 5 s) and followed by `SET LOCAL lock_timeout TO
   DEFAULT`, installed with a Django execute wrapper that sends both on the raw
   psycopg connection (the wrapped cursor is a server-side cursor under
   `QuerySet.iterator()`, where a `SET` is a syntax error). Data statements (a
   `RunPython` backfill's `SELECT`/`UPDATE`) stay unbounded: a row-lock wait does not
   queue other queries behind an ACCESS EXCLUSIVE request, and bounding it would turn
   a backfill that waits a few seconds for a worker's row into a rollback and a full
   redo. A migration that cannot get its table lock within 5 s fails with
   `LockNotAvailable`, its
   transaction rolls back (Django applies each PostgreSQL migration atomically), and
   the command re-runs `migrate` after 2 s. A deadlock PostgreSQL resolves by
   cancelling the migration is retried the same way. Retries share the existing
   `--lock-timeout` budget (600 s), so the demo seed Job's `activeDeadlineSeconds`
   arithmetic (#4355, #5314) is unchanged. Any other database error is raised at once.
   The result: a worker transaction can delay the migration, but can no longer stall
   every query on a table for longer than 5 s at a time, and a deadlock is a logged
   retry rather than a crash-looping init container.
2. **Every `celery-worker` Deployment gets the `wait-for-migrations` init container**
   beat already had (`trueppm.waitForMigrationsInit` in `_helpers.tpl`). A new-image
   worker pod no longer runs tasks against the old schema, or queries the tables the
   running migration locks, while the new api pods migrate. It cannot hold back the
   previous release's pods; point 1 is what bounds their overlap.
3. **Dev Compose orders the restart.** The `api` command runs
   `migrate_locked --drain-workers 120`: with migrations pending it waits until no
   Celery worker answers a broadcast ping. The `celery` worker sets
   `TRUEPPM_CELERY_WORKER_SCHEMA_GUARD=1`, so a daemon thread
   (`trueppm_api.core.worker_schema_guard`) checks the migration plan every 5 s and,
   once the bind-mounted source carries a migration the database lacks, sends the
   worker SIGTERM (warm shutdown: in-flight tasks finish). `restart: unless-stopped`
   restarts it, and its entrypoint waits for `manage.py migrate --check` before
   starting Celery. The guard is dev-only because only there does a migration file
   reach a running worker; a built image's migrations change only with the image.

## What this does not cover

- **Version skew.** Old worker code against a new schema is not fixed by any of this.
  It stays governed by migration rule 8: destructive changes need a two-release
  deprecation window, a read path that tolerates the missing column, or a disclosed
  window in the upgrade notes.
- **Ordering on Helm.** Old workers still run during an upgrade's migration; the
  bound limits what their locks can do, it does not stop their queries.
- **`atomic = False` migrations** (`CREATE INDEX CONCURRENTLY`, the sync-index
  rebuilds) run in autocommit and get no lock bound. `CONCURRENTLY` does not take
  ACCESS EXCLUSIVE, which is why those migrations are non-atomic in the first place.
- **A worker that holds a lock for longer than the whole budget.** The migration
  then fails after 600 s with a message naming the lock, which is visible, rather
  than stalling. The likeliest holder is not a worker but the backup CronJob's
  `pg_dump`, which holds ACCESS SHARE on every table for the length of the dump:
  do not schedule an upgrade across a backup window.
- **Other database clients.** The previous release's api pods serve requests
  during the same window and are in exactly the workers' position; the bound
  covers them the same way, and orders them no more than it orders the workers.
- **A migration that blocks the workers.** A long data migration holding row locks
  makes worker tasks wait for it; that is the migration's own cost, unchanged here.
- **The redo cost of a retry.** A retry re-runs the whole migration that timed out,
  so a migration that runs a long backfill and then a schema statement on a busy
  table repeats the backfill on every attempt. The budget is 600 s counted from when
  the database first answers (the `--db-wait` before that is not counted; the
  advisory-lock wait is), so a migration whose single attempt
  takes most of that budget gets one try in practice and then fails with the lock
  message. Data statements' row-lock waits are not bounded (Decision 1), so a
  backfill waiting for a worker's row waits, as it did before.
- **A schema change the classifier cannot see.** DDL reached through a function call
  in a data statement (`SELECT some_function()` that alters a table) does not start
  with a schema keyword and waits unbounded, as before this ADR.
- **The production Compose upgrade** (`docker compose -f docker-compose.prod.yml pull
  && up -d`). `api-init` runs `migrate_locked`, so the bound applies. `celery` and
  `celery-beat` declare `depends_on: api-init: condition: service_completed_successfully`;
  in a probe on Docker Compose v5.8.1, `up -d` stopped the running dependent
  container before it started the new `api-init` and started the new dependent after
  `api-init` exited, so migrations did not overlap the previous worker. The old
  worker gets Compose's default 10 s stop grace (no `stop_grace_period` is set on
  `celery`) to finish its tasks. That ordering is Compose's convergence behavior, not
  something this ADR adds, and it is unverified on other Compose versions.
- **Manual `manage.py migrate`** keeps Django's semantics, with no bound (the reason
  `migrate_locked` is a separate command, #3188).
- **Beat** is not stopped on Compose: it only enqueues, so its ticks wait in Valkey
  until the worker is back.

## Consequences

- **First install vs upgrade.** First install behaves as before; the worker gate
  passes as soon as the api's migrate finishes. On upgrade, new worker pods sit in
  `Init:0/1` until the new migrations are applied.
- **Rollback.** `helm rollback` to an older image: `migrate --check` passes when the
  schema is *ahead* of the image, so rolled-back workers start at once. No
  migration runs on rollback.
- **GitOps.** Nothing depends on Helm hooks, so Argo CD, Flux and
  `helm template | kubectl apply` get the same behavior.
- **External vs in-chart database, PgBouncer.** `SET LOCAL` is transaction-scoped, the
  one thing a transaction pooler keeps on one server connection, so the bound works
  through the chart's PgBouncer and any external pooler; a session `SET` would leak
  to other clients. The advisory lock still uses `DATABASE_DIRECT_URL` (#3188).
- **Memory.** The worker init container is a full Django import (about 175 MiB RSS)
  with no resources set, like beat's and the api's migrate container. Init containers
  run before the main container, so the pod's peak is the larger of the two; the
  demo worker's 512Mi limit is not exceeded. The dev worker's entrypoint check adds
  the same import once per start.
- **No downtime, no required operator step, no values change.** A slow migration
  against a busy table may take several retries; the log says why.
- **Checks.** `helm-structure-check.sh` asserts every worker Deployment (default,
  demo, heavy) carries the gate; `test_dev_compose_migration_order.py` asserts the
  three pieces of Compose wiring; `test_migrate_locked_running_workers.py` proves a
  real lock conflict times out and is retried, that a data statement's row-lock wait
  is not bounded, and that real migrations whose `RunPython` uses `.iterator()`
  (server-side cursors) apply under the wrapper.
