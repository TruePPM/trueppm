---
title: Management Commands
description: Django management commands for bootstrapping an admin account and seeding demo data, plus the maintenance commands that ship with TruePPM.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The `reencrypt_integration_secrets`, `strip_image_metadata`, `diagnostics`,
`dump_workspace_config` and `load_workspace_config` commands and the starter
refresh in migration `projects.0216` ship
in 0.5. Every other command on this page is in 0.4.
:::

TruePPM ships a small set of **Django management commands** — one-off scripts you
run from a shell inside the API container, for tasks that don't belong behind a
button in the UI: bootstrapping the first admin account, loading a demo program,
importing or exporting data in bulk, and the breach-recovery and audit-log
maintenance commands under [Maintenance commands](#maintenance-commands) below. Run
one with `python manage.py <command>` inside the API container. On a production install (`docker-compose.prod.yml`), add `-f docker-compose.prod.yml` after `docker compose` in every example on this page; a bare `docker compose` reads the development file and finds no running stack. For example:

```bash
docker compose exec api python manage.py load_sample_project --with-personas
```

## `create_admin`

Bootstraps the first Django superuser. This runs **automatically** on container
startup, so most operators never invoke it directly. It is **idempotent** — if a
superuser already exists, it exits without changing anything (it never resets an
existing password).

Configured entirely through environment variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `DJANGO_SUPERUSER_EMAIL` | `admin@example.com` | Admin email. The default is a reserved domain and cannot receive mail — set it to an address you control. |
| `DJANGO_SUPERUSER_USERNAME` | local part of the email | Admin username |
| `DJANGO_SUPERUSER_PASSWORD` | secure random | Explicit password; if unset, a random one is generated |
| `TRUEPPM_ADMIN_PROMOTE_EXISTING` | unset | Set to `true` to let the bootstrap promote an existing non-superuser account that holds `DJANGO_SUPERUSER_EMAIL`. See below. |
| `TRUEPPM_ADMIN_PASSWORD_FILE` | `/tmp/trueppm_admin_password` | Where the generated password is written (mode `0600`) |

If no superuser exists and an ordinary account already holds `DJANGO_SUPERUSER_EMAIL`
(matched case-insensitively), `create_admin` **refuses** to promote it unless
`TRUEPPM_ADMIN_PROMOTE_EXISTING=true` is set (Helm: `admin.promoteExisting`). With the
opt-in, promotion resets the password and revokes the account's personal access
tokens, refresh tokens, share links, git-automation secrets, outgoing webhooks,
pending workspace invites, and live project sockets, and unlinks its SSO identities.
Unlinking forces a re-link, and that re-link is refused for the promoted account: SSO
never binds an identity to a superuser or staff account by verified email (see
[Single sign-on](/administration/single-sign-on/)). The command also refuses, rather than picking
one, when several accounts share the email or when the target username already belongs
to a different account. Every refusal is printed to stderr and logged, and the command
still exits 0, so a misconfigured address cannot keep the API pod from starting; check
the `bootstrap` init container logs if no admin was created.

When a password is generated rather than supplied, it is written to the password file
(not the logs). See [Admin Password](/administration/admin-password/) for how to
retrieve it on first boot.

## `load_sample_project`

Loads one of the bundled sample programs from its JSON fixture and flags every
project it creates as sample data. This replaced the two Python seeders
(`seed_demo_project`, `seed_ga_launch_program`): because a sample is now a
declared document rather than procedural code, it can be downloaded, hashed,
inspected, round-tripped through export/import, and loaded from **Settings →
System → Demo data** — none of which was possible while the story lived in Python.

| Flag | Effect |
|------|--------|
| `--sample <key>` | Which sample to load. Default: `atlas-platform-launch`. See [sample projects](/getting-started/sample-projects/) for the full catalog |
| `--owner <username>` | Who owns the loaded program. Defaults to the first superuser; failing that, the sample's own OWNER persona (created with an unusable password) |
| `--with-personas` | Gives the sample's persona accounts the resolved demo password so they are loginable, and prints their namespaced usernames (e.g. `atlas-alex`) |

The persona password is resolved so a fixed weak password never reaches a public
instance: `TRUEPPM_DEMO_PASSWORD` env var if set, otherwise `demo` under
`DEBUG=True`, otherwise a random token printed once at load time. A value supplied
via `TRUEPPM_DEMO_PASSWORD` is not echoed back to stdout — only the generated
random token (or the dev `demo` default) is printed.

Without `--with-personas` the persona accounts still exist — task assignees, risk
owners and the per-project RBAC matrix all reference them — but they carry unusable
passwords and cannot be logged into. That is the property the [hosted demo's
read-only posture](/getting-started/try-it/) rests on.

The command is **idempotent** — re-running replaces the prior copy of that sample
and re-seeds it, so it is safe to run repeatedly while exploring. The replace is
scoped by the internal `is_sample` flag the importer sets, so a real project that
happens to share a name with a sample project is never touched.

Because it is idempotent, adding `--with-personas` to a **later** run is the normal
way to turn persona logins on after the fact: the flag applies to the persona
accounts an earlier run already created, not only to accounts the current run
mints. Two accounts it will not take over:

- one that already has a **usable password of its own** — a real person may hold a
  username that collides with a namespaced persona slug, and the loader never
  overwrites a password it did not set;
- any **staff or superuser** account, even one with an unusable password.

Those are listed back to you by name, with the reason, under a `left untouched`
heading — the command reports only the accounts the printed password verifiably
opens, so the list you see is the list that works. To take one of them over
deliberately, set its password yourself with the
[administrator fallback](/administration/admin-password/#administrator-fallback)
(on a production install, add `-f docker-compose.prod.yml` after `docker compose`):

```bash
docker compose exec api python manage.py changepassword atlas-mei
```

### The demo landing overlay

:::note[Ships in 0.5]
The overlay described here lands in 0.5. On 0.4 `load_sample_project` loads the
fixture and stops, so the interactive demo's landing project reads **At risk**
with an unconfirmed milestone and a forecast past its commitment.
:::

On a deployment with `TRUEPPM_DEMO_READ_ONLY=true` — and only there — the command
applies a small **demo-only overlay** to the landing project after loading the
default `atlas-platform-launch` sample. The fixture deliberately ships Migration
Tooling under pressure, which is right for a PM exploring a plan and wrong as the
first thing an evaluator ever sees:

| Fixture | On a read-only demo |
|---|---|
| Health overridden to `AT_RISK` | Override cleared, so the chip reads **On track** |
| P80 past the commitment date | The plan is simulated, and the **commitment date is changed** to 4 days after the P80 it gives |
| "Edited since this run" | Monte Carlo runs **last**, so the run outlives every edit |
| "Migration complete" unconfirmed | Confirmed |
| Dry-run migration slipping | 100% and complete |
| A pile of unscheduled rows | Trimmed to at most two |
| — | **Performance tuning stays ~10 points behind plan**, on purpose |

That last row is the point: a plan with nothing wrong on it demonstrates nothing.
One realistic signal remains, on the critical path, with float absorbing it.

Three properties are worth knowing before you run it:

- **`atlas-platform-launch.json` is not modified.** The overlay runs against the
  imported rows, so the downloadable fixture, the local demo compose stack and a
  self-hosted `load_sample_project` all still load the project exactly as authored.
- **It never runs outside a demo.** Without `TRUEPPM_DEMO_READ_ONLY` it is not
  invoked at all; called directly it refuses. It clears a health override,
  completes tasks and soft-deletes rows, none of which may happen to a deployment
  people work in.
- **A fixture mismatch fails the command.** If a row it is written against has been
  renamed, `load_sample_project` exits non-zero rather than publishing a demo that
  is half-fixed. On a Helm install the seed Job's exit status is the release's, so
  this surfaces as a failed install rather than as a quiet oddity on the landing
  screen.

It is idempotent across the scheduled reset (once a day by default — see
[`demo.reset.schedule`](/administration/helm-values/#public-read-only-demo-mode)):
a second run finds every indicator already dealt with and re-records only the
forecast, which has to stay newer than anything that run wrote.

The published demo account lands on this overlay's project. The account
holds a Member role, which the ordinary role policy sends to My Work — the same
screen a real team member with no deadlines lands on, and empty of the schedule
this overlay just spent a seed pass making healthy. `resolve_landing` special-cases
that one published account: while `TRUEPPM_DEMO_READ_ONLY` is on, it lands on this
overlay's project's **Schedule** instead, and only when that project still exists,
is not archived or soft-deleted, and is readable by the account — otherwise it
falls through to the ordinary policy, exactly as it would for any other user. An
explicit `default_landing` preference still wins over this, as it does over every
other landing rule.

## `create_demo_share_link`

Mints (or pins) the public read-only **share links** used by the hosted demo
(`try.trueppm.com`) and prints their URLs. The demo dogfoods the product's own
tokenized, read-only share links (#283 / #1486) rather than a bespoke read-only
mode — no login, no write path, near-zero abuse surface. Run it after
`load_sample_project`; the [demo compose stack](/getting-started/try-it/) runs both
automatically.

| Flag | Effect |
|------|--------|
| `--project <name>` | Demo project to share (default: `Platform Core`, from the Atlas sample) |
| `--token <token>` | Pin a fixed raw token for a stable, reprintable **schedule** URL (falls back to the `TRUEPPM_DEMO_SHARE_TOKEN` env var). Omit to mint a random token once |
| `--token-board <token>` | Pin a fixed raw token for a **board** URL (falls back to `TRUEPPM_DEMO_SHARE_TOKEN_BOARD`). Omit and no board link is minted |
| `--base-url <url>` | Public base URL of the demo host (falls back to `TRUEPPM_DEMO_BASE_URL`, else `http://localhost`) |

A schedule link is always minted. A **board** link is minted only when you supply a
board token, so an existing invocation that passes only the schedule token keeps its
previous single-link behavior. The two tokens must differ: share-link hashes are
globally unique, so one token cannot back both links, and reusing a token already
bound to the other kind is refused rather than silently reusing the wrong row.
There is no generated-token mode for the board link — a board link is only worth
having if its URL is stable.

The base URL only decides what host the *printed* URL names; it does not affect
the link itself. It defaults to `http://localhost` — correct for the local
[demo compose stack](/getting-started/try-it/), which publishes there — so set
`TRUEPPM_DEMO_BASE_URL` (or `--base-url`) whenever you serve the demo on a public
origin, or the logs will advertise a loopback address to your visitors. The Helm
demo path requires `demo.baseUrl` and fails its render if it is empty, so it
never falls back.

With a pinned token the command is **idempotent and reprintable** — it upserts a
link whose hash matches the token and prints the same stable URL on every run, so
the demo has one deep-linkable address that survives restarts. Without a token, a
random link is minted once; because the raw token is stored only as a hash it
cannot be reprinted, so re-running reuses the existing link and prompts you to pin
a token. This command never creates persona logins and never touches the
`TRUEPPM_DEMO_PASSWORD` path.

:::caution[Pinning is mandatory under Helm]
The [chart's demo mode](/administration/helm-values/#public-read-only-demo-mode)
re-runs `load_sample_project` on every upgrade, and that load is destructive — share
links cascade away with their project. Pinned tokens recreate the same URLs; unpinned
ones would silently change the public URL on every upgrade, so the chart refuses to
render without them.
:::

### It turns public sharing on for the demo project

A link resolves only when the
["Public sharing" policy](/features/board-sharing/) is on for the project, and the
workspace default is **off** — so the command enables it on the demo project as part of
minting, or it would print URLs that answer `410 Gone`.

The override is written on the **demo project only**, never on the workspace. Every other
project on the instance keeps inheriting the workspace default, so seeding the sample onto
a real install does not loosen your sharing posture. The command picks its project by the
importer's internal `is_sample` flag, so it cannot touch a real project of the same name.

Two things still outrank it, and the command reports either one instead of printing a URL
it knows will not work. **Ships in 0.5:** minting itself also refuses while the policy is
off, so under an Enforce lock the command mints nothing on a fresh run and prints
"Not minting…"; in 0.4 it mints and warns.


- `TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED=false` — the instance-wide kill switch. Share URLs
  return `404`. Set it to `true` to run a public demo.
- A workspace **Enforce** sharing policy with public sharing off (Enterprise). In 0.4 the
  URLs return `410` (in 0.5 a fresh run mints no link; a reused pinned link returns `410`)
  until a workspace admin turns it on or relaxes the override policy.

## The "1.0 GA Launch" sample

The **"1.0 GA Launch"** program — four workstream projects (Platform Hardening &
Scale, SOC 2 Type II Readiness, Security Pen-Test & Remediation, GA Marketing &
Launch) shipping a single outcome — used to have its own `seed_ga_launch_program`
command. It is now a bundled sample like every other:

```bash
python manage.py load_sample_project --sample ga-launch
```

It demonstrates what only a program can: **cross-project dependencies** forming a
critical path that runs *across* projects, and **shared people who over-allocate in
overlapping windows**. The critical path is genuinely computed by the
program-scoped CPM pass, so it stays correct when a task is dragged rather than
being hard-coded. It also carries the per-project **5-role RBAC matrix**
(Project Admin / Project Manager / Resource Manager / Team Member / Viewer), a WIP-limited Kanban board on the Security
workstream, four sprints on the Marketing workstream, and a shared calendar with a
company holiday.

## `seed_capacity`

Generates a **synthetic** program at a chosen scale, for capacity testing rather than
demonstration. Where `load_sample_project` loads a *fixed-size* curated fixture,
`seed_capacity` builds an
arbitrarily large, structurally realistic program so the [published scale
envelope](/administration/sizing/#tested-envelope) can be measured to its first sustained
breach rather than against a fixed load. It is the seeder the [capacity
harness](/administration/sizing/#re-running-this) drives on every step.

```bash
export TRUEPPM_CAPACITY_PASSWORD=$(python3 -c \
  'import secrets; print(secrets.token_urlsafe(16))')
python manage.py seed_capacity --projects 1 --tasks 4000 --edge-ratio 1.2
python manage.py seed_capacity --reset
```

| Flag | Effect |
|------|--------|
| `--projects <N>` | Projects to create under the seeded `CAPACITY` program (default `1`) |
| `--tasks <N>` | Tasks per project, not the total across all projects (default `1000`) |
| `--edge-ratio <F>` | Dependency edges per task. `1.0` is a single forward chain; above `1.0` adds forward cross-links. CPM recompute cost is edge-driven, so this is the dimension that moves recompute time (default `1.0`) |
| `--breadth <N>` | Children per WBS summary row, setting how deep the task hierarchy runs (default `12`) |
| `--reset` | Delete the existing capacity program's projects first, leaving all other data alone |
| `--member-email <EMAIL>` | Also grant an **existing** user `Owner` on the capacity program and every created project, so a harness that authenticates as some other seeded account can read the fixture. Fails if no such user exists — it never creates one |

Every seeded task carries a `planned_start` equal to its project's start date (a
start-no-earlier-than floor, so the Schedule draws bars and CPM still places each task),
and a repeated predecessor/successor pair is skipped rather than emitted twice. Capacity
results recorded before this change used the earlier fixture, which set no start on any
task and could contain repeated pairs.

From 0.5, the command will finish by running `ANALYZE` on the database. A bulk load leaves
PostgreSQL without planner statistics until autovacuum runs, so anything measured in the
first minute or so would time badly chosen plans rather than the endpoint.

Reach for `--member-email` when the thing measuring the fixture signs in as somebody
other than `capacity@trueppm.local`. Project and program reads are both
membership-scoped, so without a membership row the caller gets a `200` with an empty page
and silently measures nothing.
The nightly `perf:load` job uses it for exactly this reason: it authenticates as the
account `seed_integration_fixtures` created, then seeds the capacity project alongside it.

`TRUEPPM_CAPACITY_PASSWORD` is **required** and has no default — the command creates (or
resets the password on) a real, loginable `capacity@trueppm.local` account the load driver
authenticates as, and a fixed committed password for a real account is a secret-scanner
finding regardless of how disposable the stack it runs against is. The supplied value is
still checked against the configured password validators.

**Not a demo seed — rows are synthetic filler.** Two fidelity caveats are worth knowing
before reading capacity numbers off it: rows are written with `bulk_create()`, so they
carry no `django-simple-history` rows and leave `server_version` at `0` (a schedule read
touches neither, so read-latency measurements are unaffected, but on-disk size and any
sync-delta timing would understate an organically grown database); and generated
dependencies are strictly forward-linked (a lower task index always precedes a higher
one), which is acyclic by construction but tidier than a real plan's topology.

This command must never be pointed at a real deployment — it is intended only for the
disposable local capacity stack described in `packages/api/perf/capacity/README.md`.

## Sample data & JSON seed

Three commands cover bundled sample projects and the canonical JSON seed format
(ADR-0109). See [Sample projects](/getting-started/sample-projects/) for the
user-facing guide.

- **`load_sample_project [--sample <key>] [--owner <username>] [--with-personas]`** —
  imports a bundled sample seed (default: the Atlas hybrid-large launch demo) and
  flags its projects as sample data. Idempotent — re-running replaces the sample. The
  owner defaults to the first superuser. `--with-personas` gives the sample's persona
  accounts the resolved demo password so they are loginable and prints their real,
  namespaced usernames (e.g. `atlas-alex`) — same resolution as `load_sample_project`
  (`TRUEPPM_DEMO_PASSWORD` if set, else `demo` under `DEBUG=True`, else a random token
  printed once). It works on a re-run too, so it is the way to enable persona logins
  for a sample that was already loaded without the flag; accounts holding a password
  of their own, and staff/superuser accounts, are reported as left untouched rather
  than taken over. Without it the personas exist but carry unusable passwords.
- **`import_seed <path> [--owner <username>] [--create-users] [--no-replace]`** —
  imports a TruePPM JSON seed file into the database. Re-running with the same file
  rebuilds the program subtree idempotently on the program slug. `--create-users`
  mints any accounts the seed references that do not yet exist (intended for local
  demos, not production).

  A file carrying `program.agent_actions` or `projects[].share_links` is rejected,
  here and by `--check`: those sections write audit history and public share links,
  and only `load_sample_project` (the bundled samples) may carry them. To import a
  downloaded sample file with this command, delete those two keys first.

  The command **defaults to replacing** a live program of the owner's that already
  uses the seed's slug — re-running `make seed` in place is what it is for, and an
  operator at a shell has `--check` (below) available to look first. `--no-replace`
  inverts that: the command reports the collision and exits with an error instead of
  overwriting. The REST endpoint defaults the opposite way and refuses until the
  caller confirms.

  The replaced program's projects move to project Trash, where each can be restored
  individually as a standalone project — the program shell itself is **not**
  recoverable, and a restored project does not return to it. `load_sample_project`
  is the exception: it still deletes the previous sample copy outright, because
  demo data is disposable.
- **`import_seed <path> --check`** — validates the file and reports every problem
  **without importing it**. Writes nothing, exits `0` when the document is valid
  and `1` when it is not, so it can gate a CI job. Because a real import replaces
  a matching program rather than merging into it, this is how you answer *"will
  this be accepted?"* before pointing a destructive operation at a live program.
  Output
  leads with what the file claims to be — schema version, program name and slug,
  and the project / task / resource counts — then lists each diagnostic anchored
  to its JSON path:

  ```bash
  python manage.py import_seed atlas.json --check
  ```

  ```text
  Checked atlas.json
    schema_version: 2.0
    program:        Atlas Platform Launch
    slug:           atlas
    contents:       3 project(s), 214 task(s), 9 resource(s)

    $.projects[0].tasks[2].predecessors[0]: unknown task ref 'design'
  CommandError: Invalid seed document: 1 problem found.
  ```

  Needs no superuser, so it works on a fresh instance before the first import.
  The same check is available over the API as
  `POST /api/v1/programs/import/validate/`.
- **`export_program <slug> [--out <path>]`** — exports a program (matched by
  `Program.code`) to the canonical JSON seed format, to `--out` or stdout. The
  output round-trips: re-importing it reproduces the program.

## Bundled starter templates (`projects.0145`)

A fresh install ships with three starter project templates so the **Template** way in
is never empty. They are written by a data migration, not a command, so there is
nothing to run: `migrate` seeds them. Operators reviewing what an upgrade does to the
database should know exactly what it touches. In 0.4, only `projects.0145` writes these
rows, and the table and the create-only rules below describe that migration.

| | |
|---|---|
| Migration | `projects.0145_seed_bundled_templates`. Fresh installs reach it through the 0.4 squash, `projects.0106_squashed_0158_release_0_4`, which replays the same operation. |
| Table | `projects_project_template` (the `ProjectTemplate` model) |
| Rows | Three, matched by `name`: **Scrum product team**, **Stage-gate delivery** and **Regulated release** |
| Values | `source_kind = 'community'` (shown as **Bundled** in the gallery), `is_published = true`, no `owner`, no `published_by`, no `program` (workspace-wide), and the starter's task structure in `structure` |

The user-facing description of each starter is on [Project templates](/features/project-templates/#what-ships-with-the-install).

### Upgrade semantics of `projects.0145`: create-only

The `0145` migration uses `get_or_create` on `name`, with the starter's content as `defaults`.
That has four consequences:

- **It never updates an existing row.** Only a later migration can change a row that is
  already there. Without one, an instance that has the old row keeps the old content
  after upgrading.
- **The migration runs once.** Django records it as applied, so a later `migrate` does
  not re-seed. The seed content is also a frozen copy inside the migration, deliberately
  not kept in sync with the application code, so editing a starter in a later release does
  not change what this migration writes.
- **A starter whose name is taken is skipped silently.** If a template with that name
  already exists when the migration runs, that starter is not created and nothing reports it.
- **A row you removed does not come back**, because the migration has already run. A
  row you renamed or edited is left as you made it. Matching is by name only, whether or
  not the row is published.

There is no command that re-seeds the bundled rows.

### The 0.5 refresh (`projects.0216`)

:::note[Ships in 0.5]
Migration `projects.0216_bundled_template_estimates` will add three-point estimates to the
starters, so their preview shows a P80. No planned date changes. Unlike `0145`, it will
update existing rows, on fresh installs and upgrades alike.

It will touch a starter only if the row still matches what was shipped: same name,
Bundled, workspace-wide, version 1, published, not retired, not replaced by a newer
version, and with the same task structure.

- **Never applied to a project:** the row will be rewritten in place (`structure`,
  `carries` and `updated_at`).
- **Applied to at least one project:** the row will be left as it is, and a version 2 row
  with the estimates and the shipped description will be added. The gallery will offer
  version 2. The removal snippet below would delete an unapplied version 2 and leave the
  applied version 1, which the gallery would then list again, so retire it instead.
- **Retired, unpublished, replaced, renamed, or with an edited task structure:** left
  alone.

Reversing the migration will do nothing: the refreshed content and any version 2 rows
stay.
:::

### Removing the starters

:::note[Ships in 0.5]
A workspace admin will be able to take a starter out of the gallery without touching the
database: `POST /api/v1/project-templates/{id}/retire/`. The row stays, so projects created
from it keep their record. Prefer that to deleting the row.
:::

No API or screen deletes a template, so removal is a database operation. Delete only starters that no project was created from. A template
that seeded a project is the target of a `TemplateApplication` adoption record, and
deleting it would leave that record with a null template pointer (the record keeps the
template name). On a production install, add `-f docker-compose.prod.yml` after `docker compose`.

```bash
docker compose exec -T api python manage.py shell <<'EOF'
from trueppm_api.apps.projects.models import ProjectTemplate

untouched = ProjectTemplate.objects.filter(
    name__in=["Scrum product team", "Stage-gate delivery", "Regulated release"],
    source_kind="community",
    applications__isnull=True,
)
print(untouched.count(), "rows")
untouched.delete()
EOF
```

The `0145` migration's own reverse step does the same thing (it deletes only starters with no
adoption record), but reversing it also reverses every later `projects` migration, so use
the snippet above rather than a reverse migrate.

## Maintenance commands

These exist for specific operational situations and are not part of routine use:

- **`backfill_in_progress_status`** — a one-time data-correction command that
  transitions `NOT_STARTED` tasks whose planned start is in the past to `IN_PROGRESS`
  (pinning their actual start to the planned date). Run it once after upgrading from a
  version that predated automatic in-progress transitions. Pass `--dry-run` to preview
  the affected rows without writing. It is idempotent and transaction-safe.
- **`reencrypt_integration_secrets`** — rewrites every secret encrypted with
  `INTEGRATION_ENCRYPTION_KEY` (SSO client secret, Jira credentials, webhook and
  board-automation secrets, the SMTP password) under the current primary key, so an
  old key in `TRUEPPM_INTEGRATION_ENCRYPTION_KEY_FALLBACKS` can be retired. Run it after
  the phase-2 rollout has finished (see the rotation runbook); see
  [Rotating secrets without downtime](/administration/security/#rotating-secrets-without-downtime).
  Pass `--dry-run` to count without writing and `--batch-size N` (default 500) to
  size each transaction. It is idempotent, skips rows already on the primary key,
  and exits non-zero if any value cannot be decrypted by any configured key.
- **`strip_image_metadata`** (ships in 0.5) — applies the
  [image metadata rules](/administration/attachment-policy/#image-metadata) for new uploads to
  the image attachments and workspace logo that are already in storage, including deleted
  attachments. It is a **dry run by default**: it reads every stored image and prints how
  many it would rewrite. Pass `--commit` to rewrite them, after stopping the Celery workers
  and beat: recurring-task generation reuses a template's stored file, and should not run at
  the same time. Each cleaned file is saved under a new storage key before the original is
  deleted (a storage backend that overwrites in place keeps the key), the file name shown in
  the app does not change, and the command can be stopped and run again. Files it cannot read
  are named on stderr and left as they are. If an original cannot be deleted, its key is
  printed on stderr, the remaining files are still processed and the command exits non-zero;
  remove that object from storage by hand. A hard kill (`SIGKILL`, out of memory) can leave
  one original in storage that nothing refers to, and a second run will not report it.
  Deleting an original is irreversible, so take a
  [backup](/administration/backup-restore/) first. Backups, bucket versions and export
  archives made earlier are not changed.
- **`diagnostics dump`** (ships in 0.5) — prints a [diagnostics file](/administration/diagnostics/)
  for a bug report. It will hold no names, addresses, URLs or secrets, and will not be sent
  anywhere. Pass `--output PATH` to write it to a new file after you have seen it.
- **`dump_workspace_config`** and **`load_workspace_config`** (ship in 0.5) — write the
  workspace settings to a JSON file you can keep in version control, and compare or load one.
  The load will be a **dry run by default** and will save only with `--apply`. See
  [Configuration as a file](/administration/configuration-file/).
- **`prune_forecast_snapshots`** — applies the tiered retention curve to project
  forecast snapshots (added in 0.3): keeps every snapshot younger than `daily_days`,
  one-per-ISO-week up to `weekly_days`, and one-per-calendar-month beyond that. TruePPM
  runs this automatically via the `scheduling.prune_forecast_snapshots` Celery Beat job
  (nightly, 04:15 UTC); run it manually only to reclaim space on demand or if you operate
  the API without Beat. Pass `--dry-run` to report the current snapshot count without
  deleting. The windows come from the `FORECAST_SNAPSHOT_RETENTION` setting — see
  [Outbox & Record Retention → Forecast snapshots](/administration/retention/#forecast-snapshots).
- **`audit_verify`** — verifies the integrity of the append-only, hash-chained
  [agent-action audit log](/administration/mcp-server/#agent-action-audit-log). It walks
  the chain in `sequence` order, recomputes each row's `record_hash` from its predecessor,
  and exits non-zero on the first break (a tampered field, a deleted/reordered row, or a
  broken link); an intact or empty chain exits `0`. If the oldest rows have been pruned
  with `audit_prune`, the walk re-anchors from the latest prune checkpoint instead of the
  chain genesis, so the surviving records still verify. Pass `--quiet` to suppress the
  summary on success — handy for a cron/CI integrity check. It only reads, so it is always
  safe to run.
- **`audit_prune`** — bounds the size of the append-only
  [agent-action audit log](/administration/mcp-server/#agent-action-audit-log), which
  otherwise grows without limit. It deletes a contiguous block of the **oldest** records
  and writes an immutable checkpoint so `audit_verify` still verifies the records that
  remain — a plain `DELETE` would break the chain. Choose exactly one window: `--before
  <ISO-8601>`, `--keep-days <N>`, or `--keep-last <K>` (keep the newest K records). It is a
  **dry-run by default** — it prints what would be removed and changes nothing; pass
  `--commit` to actually delete (add `--yes` to skip the confirmation prompt). Deletion is
  irreversible, so review the dry-run first. This is a manual, operator-initiated command:
  TruePPM never prunes the audit log automatically, and there is no default schedule — if
  you want periodic rotation, run it from your own cron. Enforced retention, legal hold,
  and off-server archival are part of TruePPM Enterprise.
- **`revoke_api_tokens`** — the breach-recovery and off-boarding lever for
  [API tokens](/features/personal-access-tokens/) and the other credentials a
  leaked token or hijacked session can hold. Rotating `JWT_SIGNING_KEY` signs
  every *session* out, but an API token carries no signature — it is resolved by a
  SHA-256 hash lookup — so key rotation leaves every leaked token live. This command
  is the other half of that procedure. Choose exactly one scope: `--user
  <username-or-email>` — the off-boarding or stolen-laptop case — revokes that one
  account's personal tokens, refresh tokens, share links, git-automation webhook
  secret, outgoing webhooks, and pending workspace invitations it sent, and closes its live project WebSocket connections,
  whether or not the account currently owns a personal token.
  `--user` does not revoke project or program tokens that user minted. `--all-personal`
  revokes every personal token on the instance plus that same sweep for each
  account that owns one of those tokens, leaving team integration tokens (and
  accounts with no personal token) alone; or `--all` (**every** token including
  project- and program-scoped ones, which breaks all inbound sync until an admin
  re-mints, plus every share link, git-automation secret, outgoing webhook, and
  pending workspace invitation instance-wide). It is a **dry-run by default**: it lists what it would revoke
  and changes nothing until you pass `--commit` (add `--yes` to skip the
  confirmation prompt). Revocation is one-way — nothing un-revokes a token or
  re-enables a webhook — so review the dry run first. Every revoked token gets an
  audit row tagged `operator_bulk_revoke`, so an incident timeline can tell a
  containment sweep apart from a user's routine rotation. See
  [Security → forcing a global sign-out](/administration/security/#separating-the-jwt-signing-key-and-forcing-a-global-sign-out).
:::note[Ships in 0.5]
`revoke_api_tokens --commit` re-checks each token under a row lock before revoking it:
a token revoked by someone else between the dry run and the commit keeps its original
revocation time and is not audited a second time, and an already-expired token is
neither counted nor audited as revoked (it already fails authentication). Tokens minted while the confirmation prompt is open are also revoked. Under
`--all-personal`, an account that mints its first personal token while the prompt
is open is swept for its other credentials too, and the output lists it under
"Accounts added since the dry run". If a password reset of one of those accounts
runs at the same moment, PostgreSQL can stop one of the two to break a deadlock.
When it stops the command, the command exits non-zero with a message that nothing
was revoked; run it again. When it stops the reset, the user's reset fails and
they request it again, and the command finishes. Accounts
that own only an expired token are still swept for their other credentials. On 0.4
the commit re-dates concurrently revoked tokens and audits expired ones.

`--user` and `--all-personal` will also refuse each swept account's existing
access tokens, not only its refresh tokens, so those accounts are signed out
everywhere immediately rather than when their access tokens expire (at most 15
minutes). `--user` will do this even for an account that has nothing else left to
revoke, such as one with no personal token whose refresh token was already
revoked by signing out. The closing message will say so. `--all` does not sweep
any account's sessions, so it will keep pointing at `JWT_SIGNING_KEY` rotation.

Each revoked agent token (any token without full API access) will also get a row in
the agent action chain that `audit_verify` checks, naming a server operator as the
actor and `operator_bulk_revoke` as the reason, so the chain shows the agent being
stopped and not only falling silent.
:::

- **`seed_integration_fixtures`** — seeds stable fixtures for the integration-test CI
  job. It is intended for CI and local test runs, not production.
- **`seed_sso_keycloak`** — provisions a `keycloak` OIDC provider (an allauth
  `SocialApp` plus its `SsoProviderPolicy`) pointing at a live Keycloak instance, plus a
  workspace-admin account, for the `sso:integration` nightly CI job. Idempotent —
  re-running updates the existing rows rather than duplicating them. Configured entirely
  through environment variables (`SSO_KEYCLOAK_ISSUER`, `SSO_KEYCLOAK_CLIENT_ID`,
  `SSO_KEYCLOAK_CLIENT_SECRET`, `SSO_KEYCLOAK_ALLOWED_DOMAIN`, `SSO_ADMIN_EMAIL`,
  `INTEGRATION_USER_PASSWORD`), all with CI-friendly defaults; the CI job sets them
  explicitly so the values match the baked realm export. Like
  `seed_integration_fixtures`, it is intended for CI and local test runs, not
  production — the issuer host must also be present in the SSRF egress
  allow-list ([`TRUEPPM_EGRESS_ALLOWLISTED_HOSTS`](/administration/single-sign-on/),
  ADR-0590), which the CI job sets alongside it.
- **`flushexpiredtokens`** — deletes expired `OutstandingToken`/`BlacklistedToken`
  rows created by JWT refresh-token rotation and logout (provided by the
  `token_blacklist` app). TruePPM runs this automatically via the
  `access.flush_expired_blacklisted_tokens` Celery Beat job (nightly, 04:30 UTC);
  run it manually only if you operate the API without Beat. See
  [Security → Blacklist tables and cleanup](/administration/security/#blacklist-tables-and-cleanup).
