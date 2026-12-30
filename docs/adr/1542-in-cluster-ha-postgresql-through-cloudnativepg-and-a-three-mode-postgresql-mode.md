# ADR-1542: In-cluster HA PostgreSQL runs through CloudNativePG, selected by a three-value `postgresql.mode`

## Status

Accepted (2026-12-30; proposed 2026-12-02)

> **Implementation status (2026-12-02, #3403):** the values, the render-time guards, the
> `Cluster` template, the connection wiring, the NetworkPolicy and the kind failover drill
> ship on the #3403 branch. The drill has **not run**: it was written where no kind
> cluster was available, and it is advisory (`allow_failure: true`) until it runs green.
> The three extensions are created by the `Cluster`'s own bootstrap SQL, but their
> presence on the CloudNativePG operand image has not been checked against a pulled
> image either; the drill's install is that check. Move this ADR to Accepted when the
> drill runs green.
>
> **Update (2026-12-26):** the drill has since run. `helm:cnpg-failover` passed on
> `main` (job 19321719248): the three extensions were present, a different instance was
> promoted 4 s after the kill, and `/readyz` returned 200 inside the window. The job is
> still `allow_failure: true`. The text above is kept as written on 2026-12-02.
>
> **Accepted (2026-12-30, #3403):** the condition set on 2026-12-02 is met. The drill has
> run green on repeated `main` pipelines (latest checked: job 19418540151).

## Context

P3M layer: none. This is deployment packaging for the OSS Helm chart (Apache 2.0).
Root `CLAUDE.md`'s HA carve-out (epic #3408) puts single-cluster HA in OSS, including
"an in-cluster HA PostgreSQL (operator-managed, streaming replication, automatic
failover)" and "WAL archiving to a bucket through the datastore operator". The
Enterprise line is cross-region or multi-cluster replication, geo failover, and
backup automation with restore-verification evidence. Nothing here crosses it.

The chart had two database paths. **Bundled** (`postgresql.enabled: true`, the
default) is the vendored `charts/postgresql` subchart, one StatefulSet replica, meant
for dev and demo. **External** (`postgresql.enabled: false` plus `env.DATABASE_URL`) is
a managed database the operator runs. A self-hoster without a managed database had no
way to make the system of record survive the loss of a pod.

#3403 asked for a third path backed by a PostgreSQL operator, selected by
`postgresql.mode: bundled | external | operator`, and left open how the app is
connected, how the extensions get installed, and how this interacts with the chart's
own PgBouncer (#2275).

ADR-1532 rejected a `valkey.mode` enum for the Valkey tier. That decision is the
nearest precedent, so this ADR says why PostgreSQL lands the other way.

## Decision

1. **`postgresql.mode` selects the path; `postgresql.enabled` stays and must agree.**
   `enabled` cannot be retired: it is the `Chart.yaml` dependency `condition`, and Helm
   evaluates that boolean before any template runs, so no template can turn the
   subchart off. `mode` therefore defaults to `""`, which means "derive from
   `enabled`": `true` is `bundled`, `false` is `external`. That keeps every existing
   values file rendering byte-identically. An explicit `mode` must agree with `enabled`
   (`bundled` needs `true`; `external` and `operator` need `false`), and the render
   fails naming both keys when they disagree. `operator` therefore takes two lines,
   `mode: operator` and `enabled: false`, and the error says so.

   Why an enum here when ADR-1532 refused one: the Valkey tier already had a third key
   (`valkey.sentinel.enabled`), so an enum made three keys describe one choice. The
   PostgreSQL tier has exactly one existing key and three mutually exclusive paths. The
   enum is the single place the three paths are named, the schema can enumerate it,
   and the one redundant key is forced on us by Helm, not by design.

2. **CloudNativePG is the one supported operator, and the chart does not install it.**
   CNPG is Apache 2.0, CNCF, and gives streaming replication, automatic failover,
   `-rw`/`-ro` Services, and WAL archiving. The operator is cluster-scoped and owns
   CRDs; one install serves every namespace, so a namespaced application chart must not
   bundle it. With `mode: operator` the chart renders one `postgresql.cnpg.io/v1`
   `Cluster` named `<fullname>-pg`, and only when `.Capabilities.APIVersions` has
   `postgresql.cnpg.io/v1/Cluster`. Otherwise the render fails naming CloudNativePG and
   the `--api-versions` flag an offline `helm template` needs. Other operators (Crunchy
   PGO, Zalando, StackGres) are "bring your own": use `mode: external` and point
   `env.DATABASE_URL` at their primary Service.

3. **The app connects to the operator's `-rw` Service through the operator's own app
   Secret, with TLS required.** CNPG generates `<cluster>-app` with a `uri` key. The
   chart reads that key into `TRUEPPM_PG_OPERATOR_URI` and sets
   `DATABASE_URL=$(TRUEPPM_PG_OPERATOR_URI)?sslmode=require` with Kubernetes
   dependent-variable expansion. The credential is never rendered into a manifest and
   never copied into the chart-owned connection Secret, which carries no database key in
   this mode. CNPG serves TLS by default from its own CA, so `settings.prod`'s #1550
   guard stays armed and is satisfied, and `TRUEPPM_ALLOW_UNENCRYPTED_DB` is never
   auto-set. Every consumer of `trueppm.databaseUrlEnv` (API, workers, beat, the migrate
   init container that runs `migrate_locked`, the backup CronJob) gets the same pair, so
   none of them needs to change. A failover moves the `-rw` Service; the app reconnects
   on its next connection.

4. **The extensions are created at bootstrap, as superuser.** The `Cluster` bootstraps
   the database (`postgresql.auth.database`, owner `postgresql.auth.username`) with
   `postInitApplicationSQL` creating `ltree`, `pg_trgm` and `btree_gist`. All three are
   PostgreSQL contrib modules and are marked trusted since PostgreSQL 13, so the owner
   could create them too, but creating them at bootstrap does not depend on that. The
   migrations' own `CREATE EXTENSION IF NOT EXISTS` then finds them present.

5. **Synchronous replication by default.** `instances: 3` with `synchronousReplicas:
   1` (rendered as `minSyncReplicas`/`maxSyncReplicas`), so a commit is acknowledged
   only after one standby has it and failover loses no acknowledged write. `0` turns it
   off; the chart refuses a value at or above `instances`.

6. **A NetworkPolicy, ingress-only.** When `networkPolicy.enabled`, the chart renders a
   policy on `cnpg.io/cluster: <cluster>` pods admitting the same datastore clients the
   bundled policy admits on 5432, peer instances on 5432 and 8000, and the operator's
   namespace (`postgresql.operator.networkPolicy.operatorNamespace`, default
   `cnpg-system`) on 8000, the instance manager's status port. Egress is not restricted:
   the instances reach the Kubernetes API and, with backups on, object storage, and both
   endpoints are deployment-specific.

7. **Backups: barman WAL archiving is opt-in and complements the logical CronJob.**
   `postgresql.operator.backup.enabled` renders `spec.backup.barmanObjectStore`
   (passed through verbatim from values, so the operator's own schema validates it) and
   a `ScheduledBackup` for base backups. That gives point-in-time recovery. The chart's
   `pg_dump` CronJob keeps working unchanged against the `-rw` Service. With archiving
   on it is redundant for recovery and remains useful as a portable, version-independent
   export.

8. **The chart's PgBouncer is refused in operator mode.** The chart's PgBouncer takes a
   literal `upstream.host` and a hand-built `DATABASE_URL`, which would discard the
   operator's Secret wiring in decision 3. CNPG ships its own `Pooler` CRD that follows
   the primary and reads the same credentials. Rendering a `Pooler` is the designed path
   for #2275 in this mode and is left to a follow-up (open question 1).

9. **No chart PDB.** CNPG creates its own PodDisruptionBudgets for the primary and the
   standbys; a second one would fight it.

## Open questions

1. **Render CNPG's `Pooler` in operator mode?** Recommendation: yes, as
   `postgresql.operator.pooler.enabled`, transaction mode, pointing `DATABASE_URL` at
   `<cluster>-pooler-rw` and `DATABASE_DIRECT_URL` at `<cluster>-rw` for migrations.
   Not built here; it needs its own drill.
2. **In-tree `barmanObjectStore` or the Barman Cloud Plugin?** Newer CNPG releases
   deprecate the in-tree `spec.backup.barmanObjectStore` in favor of the plugin.
   Recommendation: keep the in-tree passthrough for 0.5, which every supported CNPG
   release still accepts, and add the plugin path when the in-tree field is scheduled
   for removal.

## Alternatives Considered

| Option | Pros | Cons |
|---|---|---|
| **(a) `postgresql.mode` enum, CNPG `Cluster`, operator Secret wired by env expansion (chosen)** | One named selector for three paths; existing values unchanged; no credential in a manifest or in the chart's Secret; TLS guard stays armed. | `operator` needs `enabled: false` as well. Relies on the `uri` key's shape (no query string). |
| (b) `postgresql.operator.enabled`, as ADR-1532 did for Valkey | Consistent with the Valkey block. | Same two keys, and the three paths are named nowhere. The issue's acceptance criteria name `mode`. |
| (c) Grow the vendored subchart into a replicated StatefulSet | No operator dependency. | Failover, fencing, and `pg_rewind` become shell the chart owns; this is the work operators exist for. #3403 rules it out. |
| (d) Install the operator as a subchart | One `helm install`. | Cluster-scoped CRDs and RBAC from a namespaced app chart; two releases in one cluster would fight over them. |
| (e) Use the `uri` key verbatim with `TRUEPPM_ALLOW_UNENCRYPTED_DB=true` | Simplest wiring. | Disarms the #1550 guard on the one path meant for production; libpq's default `prefer` does not enforce TLS. |
| (f) Copy the operator's password into the chart's connection Secret with `lookup` | Same shape as the bundled path. | `lookup` is empty under `helm template` (#3226), so every GitOps sync would write an empty URL. |

## Consequences

- **Easier.** An operator with CNPG installed gets a three-instance, synchronously
  replicated, automatically failing-over database with `mode: operator` and
  `enabled: false`.
- **Easier.** With barman archiving on, the database can be restored to a point in time,
  which the logical CronJob cannot do.
- **Harder.** The chart now has a runtime dependency on a cluster-scoped operator the
  operator of TruePPM must install and upgrade separately.
- **Harder.** Offline rendering (`helm template`, Argo CD) needs
  `--api-versions postgresql.cnpg.io/v1/Cluster`, or the operator mode refuses.
- **Harder.** The chart's PgBouncer is unavailable in this mode until open question 1 is
  built.
- **Not changed.** The bundled subchart stays single-node for dev and demo, and the
  external path is untouched.
