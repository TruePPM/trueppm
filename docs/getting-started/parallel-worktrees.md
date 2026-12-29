# Parallel worktrees

Working on multiple issues at once is friction-heavy in a single working tree —
`git checkout` swaps thousands of files, file watchers thrash, and parallel
agent sessions step on each other's branches. The `scripts/wt` helper sets up
a per-issue git worktree so each ticket lives in its own directory with shared
dev dependencies.

## Safe by construction

Parallel agents can self-serve `wt new` / `wt remove` without a human
coordinating who owns which checkout. Five **structural** guards — not process
discipline — stop one session from stomping another's worktree:

1. **Fresh branches don't track `origin/main`.** `wt new` creates the branch
   with `--no-track`, so a just-created, uncommitted, unpushed worktree is never
   mistaken for a merged-and-deleted branch. (That confusion was the original
   bug: both look like a 0-commit ancestor of `origin/main` with no
   `origin/<branch>`, so `wt prune` reaped the fresh one out from under a running
   agent.) The branch gets its real upstream on its first `git push -u`.
2. **A freshness grace window.** Each worktree is stamped with a `.wt-owner`
   marker at creation. `wt prune` refuses to reap any worktree younger than
   `TRUEPPM_WT_GRACE_MIN` minutes (default **30**) unless you pass `--force`, so
   an agent mid-startup is protected even before it commits anything. A worktree
   whose age cannot be read counts as fresh. After the window, a worktree with no
   commit made in it since it was created is still kept, also with `--force`: a
   reused branch starts on a tip that already landed, and a new one may only have
   been moved onto another branch's commits.
3. **Per-worktree test database.** `.envrc` exports a unique
   `TRUEPPM_TEST_DB=test_trueppm_wt_<slug>`, so N worktrees each get their **own**
   Postgres test DB. Parallel `pytest` runs no longer collide on a shared
   `test_trueppm`, which removes the need for an external run lock (and
   `flock(1)` isn't available on macOS anyway). `wt remove` and `wt prune` drop
   that database when they tear the worktree down: pytest-django drops it only on
   a **clean** exit, so an interrupted run — Ctrl-C, a timeout, a killed agent
   session — would otherwise strand it forever, and under `pytest-xdist` strand
   the whole `_gw0…gwN` worker family with it. See
   [Test databases](#test-databases).
4. **A worktree-private stash.** `git stash` is *not* worktree-scoped — see
   [Stashing](#stashing) below. `wt stash` keeps entries under
   `refs/wt-stash/<worktree>` so one session cannot consume another's.
5. **Per-worktree Playwright ports.** `.envrc` exports
   `TRUEPPM_E2E_PORT` and `TRUEPPM_E2E_DEV_PORT`, so two worktrees can run
   `npx playwright test` at the same time and each provably serves its **own**
   build. Without them Playwright's `reuseExistingServer` — which identifies a
   running server by port alone — silently adopts whichever worktree started
   the shared `:4173` preview, so a local run asserts against another branch's
   bundle, *including in the direction that passes*. See
   [Playwright ports](#playwright-ports).

Those local guards stop two *worktrees* from editing the same files. A second,
distinct hazard is two *agents* independently implementing the **same issue** and
opening duplicate MRs (this happened with #1985 → !1352 + !1353). The GitLab
`status::wip` label (below) is the checked claim signal against that, and the
[pre-push duplicate-MR gate](#pre-push-duplicate-mr-gate) re-enforces it at push
time for **every** branch — including one created with a plain `git checkout -b`,
which bypasses the in-`wt` lock entirely.

## Quick start

```bash
# Create a worktree for issue #600 (slug derived from glab issue title)
scripts/wt new 600

# List active worktrees and current WIP count
scripts/wt list

# Move into the worktree
cd ../trueppm-wt/600-crud-ui-for-project-program-integrations
source .envrc                          # exports COMPOSE_PROJECT_NAME=trueppm-dev
# … work, commit, push, open MR …

# Remove when done (refuses if there's uncommitted work; releases the check-out)
scripts/wt remove 600
```

## Issue check-out lock

When several agents (or people) work the backlog in parallel, they share one
GitLab identity — so assigning yourself an issue or leaving a "taking this"
comment does **not** stop another agent from grabbing the same one. The result
is two worktrees editing the same files, which is exactly the collision the
worktree workflow is meant to prevent.

`wt new` closes that gap by **checking out** the issue on GitLab: it applies a
`status::wip` scoped label and posts a check-out comment recording the branch
and worktree path. Before creating the worktree it first checks whether the
issue is *already* checked out and refuses if so:

```bash
$ scripts/wt new 600
wt: issue #600 is already checked out (label 'status::wip').
  🔒 checked out 2026-07-01T11:24:54Z · branch `feat/600-crud-ui` · worktree `…/trueppm-wt/600-crud-ui`
wt: another agent/worktree is likely on it. Re-run with --force to take it over.
```

- **Take over a stale claim** — if the previous session crashed or abandoned the
  issue, re-run with `--force`: `scripts/wt new 600 --force`. The takeover is
  recorded as a new check-out comment.
- **Claim before you start** — if you've picked an issue up but aren't ready to
  create the worktree yet, `scripts/wt claim 600` applies the same lock with no
  worktree, so a parallel agent sees the claim immediately. Turn it into a
  worktree later with `wt new` (no `--force` needed — you already hold it).
- **Release** — `wt remove` clears the label when it tears the worktree down and
  the issue is closed, and `wt prune` clears it for each pruned branch that had
  been pushed. For a never-pushed branch, prune leaves the label alone: the branch
  had no MR of its own, so its issue may still be open. If the label cannot be removed (an auth failure or 403),
  `wt release` exits non-zero, and `wt remove`/`wt prune` warn with the
  `scripts/wt release N` retry command and do not claim a release. To release a `claim` you never turned into a worktree
  (or clear a lock by hand), run `scripts/wt release 600`.
- **Sweep** — `wt prune` also ends by removing the label from every **closed**
  issue that still carries it, whether or not that issue ever had a worktree (a
  bare `wt claim`, one branch that closed several issues, a worktree removed by
  hand). It posts no comment on those issues, and it never touches an open issue:
  a stale claim on an open issue is for a person to decide (`wt release <issue>`).
  If the listing fails, prune says "sweep skipped" and still exits 0. A release
  that fails (for example a 403) is named by issue number with the retry command,
  and the summary counts only releases that worked (`Locks released on closed
  issues: N`). The first prune after upgrading makes one GitLab call per closed
  labeled issue, so on a large backlog it can take a few minutes; `make pre-push`
  discards prune's warnings (stderr), so run `scripts/wt prune` once by hand to see
  any warnings. The nightly `chore:release-stale-wip-labels` job is the
  unattended backstop; it only writes when `WIP_SWEEP_TOKEN` (api scope) is set in
  CI/CD variables, and otherwise just reports.

The lock is **best-effort visibility**: if `glab` isn't installed or a call
fails, `wt` warns and still creates the worktree — it never blocks worktree
management on a network blip, because the [structural guards](#safe-by-construction)
(no-track branches + the prune grace window) are what actually prevent a
collision. The label name is overridable with `TRUEPPM_WT_LOCK_LABEL`.

Only issue-numbered branches are locked. A branch with no leading issue number
(`chore/some-slug`, `docs/0.4-release-notes`) is created without a check-out.

**This lock only guards the `wt` code path.** A branch created with a plain
`git checkout -b feat/<issue>-…` never calls it, so on its own the lock cannot
stop a raw-git session from duplicating an issue `wt` already claimed. The
pre-push gate below closes that hole.

## Pre-push duplicate-MR gate

`scripts/check-issue-collision.sh` runs as the first step of `make pre-push`
(and therefore of the `git push` pre-push hook), *before* the code gates, so a
duplicate aborts the push in one `glab` call rather than after ~60s of
lint/typecheck. It is the **path-independent** backstop: every branch is pushed,
however it was created, so this is the one chokepoint that catches the
`git checkout -b` bypass.

For a branch whose name starts with an issue number it checks GitLab for merge
requests referencing that issue and:

- **Blocks the push** if an **open MR already exists from a different branch** —
  the strong, authoritative duplicate signal. (Had this gate existed, the #1985
  second session would have been stopped: its push found `!1352` open on another
  branch before it could open `!1353`.)
- **Warns only** if the issue carries `status::wip` claimed by another worktree
  but no MR is open yet — the label/comment can be stale, so it is not
  authoritative enough to block.
- **Passes** for a branch with no issue number, for the branch that owns the
  existing MR (re-pushing your own branch is fine), and — best-effort, mirroring
  the `wt` lock — when `glab` is missing or offline.

Legitimate stacked or multi-MR-per-issue work overrides the block:

```bash
TRUEPPM_ALLOW_DUP_MR=1 git push        # or: TRUEPPM_ALLOW_DUP_MR=1 make pre-push
```

## Reserving ADR and migration numbers

Parallel feature agents hit a subtler collision than shared files: they pick the
**same next number** for an ADR or a migration. Each agent independently computes
"next ADR = highest on `main` + 1", so three parallel branches all write
`docs/adr/0211-*.md`, and the CI `lint:adr-collisions` gate has to bounce the second
and third MR to renumber at merge time. Migrations collide the same way, per app.

`wt` removes that race by **reserving** numbers atomically. Reservations live in a
shared ledger in the repo's git *common* directory (so every worktree sees the same
file), guarded by a lock, and the next number is one past the highest seen across
the working tree, `origin/main`, **and** outstanding reservations:

```bash
# Reserve the next free ADR number — prints it, and records the claim so a
# parallel worktree can't pick the same one.
$ scripts/wt reserve adr
wt: reserved ADR-0217 for feat/600-crud-ui — create docs/adr/0217-<slug>.md
0217

# Reserve the next migration number for a specific Django app.
$ scripts/wt reserve migration notifications
0008
```

The bare number goes to **stdout** and the human note to **stderr**, so it
composes: `NUM="$(scripts/wt reserve adr)"`.

**Feature branches reserve an ADR automatically.** Because the architect step of a
new feature almost always produces an ADR, `wt new` reserves one up front for any
`feat/*` branch and records it in the worktree's `.wt-reservation` marker:

```bash
$ scripts/wt new 600
…
wt: reserved ADR-0217 for this worktree (use it for docs/adr/0217-<slug>.md)
```

Pass `--no-adr` to skip it (a feature branch that adds no ADR), or `--adr` to force
a reservation on a `fix/`, `chore/`, or `docs/` branch that does need one.

Reservations are released automatically when the worktree is removed or pruned, so
a number claimed but never used is freed for reuse. `wt list` shows every
outstanding reservation.

**The ledger is the local first line, not the whole defense.** It only sees the
worktrees on *this* machine, so a collision with an open MR from another machine
still falls to the CI `lint:adr-collisions` gate — the ledger just makes the common
case (parallel agents on one host) collision-free before the push.

## What it sets up

For each `wt new`:

- **Branch** — `feat/<issue>-<slug>` off `origin/main` (or your full branch
  name if you pass one explicitly)
- **Worktree path** — `<repo-parent>/trueppm-wt/<branch-leaf>/`
- **Symlinks** — `packages/api/.venv` and `packages/web/node_modules` point
  back to the main checkout. No duplicated dependencies; no per-worktree
  `npm ci` or venv creation.
- **`.envrc`** — exports `COMPOSE_PROJECT_NAME=trueppm-dev` so the worktree reuses
  the Docker stack you brought up in the main checkout (`make pre-push`
  inside a worktree needs to find the running `trueppm-dev-api-1` container;
  the value must equal the `name:` pin in `docker-compose.yml`, because the
  environment variable overrides the pin), and
  `TRUEPPM_TEST_DB=test_trueppm_wt_<slug>` so this worktree's `pytest` uses an
  isolated test database, and `TRUEPPM_E2E_PORT` / `TRUEPPM_E2E_DEV_PORT` so its
  Playwright runs get their own servers (see
  [Safe by construction](#safe-by-construction) and
  [Playwright ports](#playwright-ports)).
- **`.wt-owner`** — a marker recording who created the worktree and when. It
  powers the `wt prune` grace window and the `AGE` column in `wt list`. Like
  `.envrc` and the symlinks, it's excluded from the `wt remove`/`wt prune`
  dirty-checks, so it never counts as "uncommitted work."
- **`.wt-reservation`** — for `feat/*` branches (and any `--adr` run), the ADR
  number reserved for this worktree (plus any migration numbers you reserve). Also
  excluded from the dirty-checks. See [Reserving ADR and migration
  numbers](#reserving-adr-and-migration-numbers).

If you use [direnv](https://direnv.net/), `cd` into the worktree and run
`direnv allow` once. Without direnv, run `source .envrc` after each `cd`.

## The WIP cap

The helper warns at **8 active worktrees** and refuses at **10**. The cap is
deliberate — beyond ~10 concurrent issues, you'll forget which one has the
auth fix, MRs sit unreviewed, and the gains from parallelism evaporate. If you
truly need more, override with `TRUEPPM_WT_CAP=15 scripts/wt new …`, but ask
yourself first whether finishing what you started would be cheaper.

## Verifying health

`scripts/wt doctor` checks (run from a worktree):

- Both symlinks resolve to existing targets
- `COMPOSE_PROJECT_NAME` is set in the current shell
- The shared API venv still has `pytest`, `ruff` and `mypy` and its editable `trueppm_api` install points at the main checkout (a `uv sync` run from a worktree breaks both, #2981)
- The shared `trueppm-dev-api-1` Docker container is running
- No orphaned test databases (see [Test databases](#test-databases))

If anything is amber, the message tells you what to fix.

## Test databases

Each worktree's `pytest` runs against its own database, named by
`TRUEPPM_TEST_DB` in `.envrc`. Under `pytest-xdist` the name is suffixed per
worker, so one worktree can own `test_trueppm_wt_<slug>` **and**
`test_trueppm_wt_<slug>_gw0…_gwN`.

`wt remove` and `wt prune` drop that whole family as their last step. Two things
they deliberately will not do:

- **Drop a database something is still connected to.** A live `pytest` in another
  session holds connections; dropping underneath it turns a disk-hygiene chore
  into a failed test run someone else has to debug. The database is left in place
  with a warning.
- **Fail the teardown.** With Docker absent or the stack down there is nothing to
  drop, and removing the worktree still succeeds.

Anything stranded some other way — an interrupted run whose worktree is still
live, or a worktree removed before this behavior existed — shows up in
`wt doctor` as an orphan: a `test_trueppm_wt*` database with no live worktree
behind it. Reclaim them with:

```bash
scripts/wt prune-dbs          # lists them with total size, then asks
scripts/wt prune-dbs --yes    # no prompt
make wt-prune-dbs             # same as the first form
```

`prune-dbs` only ever matches the `test_trueppm_wt` prefix, so the shared
`test_trueppm` and the dev `trueppm` database are unreachable from it, and it
skips anything with an open connection. It is separate from `wt prune` on
purpose — `wt prune` reaps worktrees, and should not also delete databases you
did not ask it about.

It reconciles its own totals: every orphan it listed must end up either dropped
or explicitly kept, and if the two do not add up it says so and **exits 1**
rather than printing a total that is short. That check exists because the
failure it catches is otherwise invisible — `db_query` used to run
`docker exec -i`, psql inherited the sweep loop's stdin and ate the rest of the
list, and the command dropped one database per run while reporting success
(#3417). The individual counts were honest; only their sum knew.

Two things `prune-dbs` deliberately does **not** cover. It is anchored on the
`test_trueppm_wt` prefix, so a database minted by hand under some other name
(`test_trueppm_regcheck…`, `test_trueppm_audit_…`) is invisible to it and to
`wt doctor` — use the `TRUEPPM_TEST_DB` your worktree's `.envrc` already exports
rather than inventing a name. And it will not touch a database with an open
connection, so a sweep run while another session is mid-`pytest` legitimately
reports fewer drops than orphans; that case is counted as *kept*, not missing,
and does not trip the reconciliation.

## Playwright ports

Each worktree's `.envrc` exports two ports:

```bash
export TRUEPPM_E2E_PORT=43822        # vite preview  — playwright.config.ts
export TRUEPPM_E2E_DEV_PORT=44822    # vite dev      — playwright.integration.config.ts
```

`playwright.marketing.config.ts` deliberately does **not** read either. It has no
`webServer` block, so it cannot silently adopt a server the way
`reuseExistingServer` does, and the thing it targets is the shared `make up`
docker stack — one service on `:5173` by design, not a per-worktree process.
Pointing it at a worktree port would break the documented `make screenshots`
flow to fix a collision it cannot have. The caveat that remains is real and
belongs to the shared stack: run `make screenshots` from a worktree and you
capture whatever tree that stack is serving.

`packages/web/e2e/ports.ts` is the single reader. `playwright.config.ts` feeds
`TRUEPPM_E2E_PORT` to **`baseURL`, `webServer.url` and the `--port` handed to
`npm run preview`** together — a preview served on one port while the run
asserts against another is the same failure in a new coat. `--strictPort` is
part of that: without it vite quietly increments off a busy port and the config
then probes a server it did not start.

That preview server is also started with `API_URL` set to an address nothing
answers on, so a request a spec does not mock never reaches a backend on
`localhost:8000`, whatever your shell exports. A preview server that is already
running keeps its old proxy target, because the run reuses it; stop yours if it
was started without the override.

**Why this exists.** Playwright's `reuseExistingServer: !process.env.CI` is
right in intent — a local iteration loop should not pay a rebuild per run — but
"an existing server" is identified by **port alone**, and the port used to be a
constant every checkout on the machine shared. So a run in one worktree
routinely asserted against a *sibling worktree's* bundle, with no warning
anywhere in the output. Three of six branches in the 2026-09-06 parallel batch
hit it (#3467, #3470, #3471, #3472, #3476); one produced a convincing false
failure twice, because the sibling bundle is a real build of the same app and
its failures name real selectors. The direction that matters more is the one
that **passes**: a green assertion against another branch's build proves
nothing, and nothing in the output tells the two cases apart.

**How the port is chosen.** `wt new` derives an offset from a CRC-32 of the same
slug that names the worktree's test database, so a branch lands on the same
ports every time it is recreated, then linear-probes forward until both derived
ports are unclaimed by any sibling worktree's `.envrc` *and* unbound by any live
process. The probe is what makes a collision structurally impossible rather than
merely unlikely — a bare hash over 800 slots is a birthday problem, and at ~25
concurrent worktrees the chance of some pair colliding is around one in four.

| Range | Used for |
| --- | --- |
| `43100`–`43899` | `vite preview` (`TRUEPPM_E2E_PORT`) |
| `44100`–`44899` | `vite dev` (`TRUEPPM_E2E_DEV_PORT`) |

The band sits below macOS's ephemeral range (`net.inet.ip.portrange.first` =
49152, so nothing outbound can transiently claim one) and above the crowded
3000–9000 development band; it collides with nothing this repo runs (4173,
5173, 8000, 5432, 6379, 8080). Override the bases with
`TRUEPPM_WT_PREVIEW_PORT_BASE` / `TRUEPPM_WT_DEV_PORT_BASE` and the span with
`TRUEPPM_WT_PORT_SPAN` if a machine needs a different neighbourhood.

**Unset, nothing changes.** The main checkout and every CI job leave both
variables unset and get `:4173` / `:5173` with the same reuse semantics as
before, which is why this is invisible to `web:e2e` and `web:integration`.

**Worktrees created before this landed** carry no port exports and therefore
share the defaults. Either add the two lines to `.envrc` by hand, or recreate
the worktree.

**Freeing a stuck port.** A preview server orphaned by a killed run holds its
port. Do **not** reach for `lsof -ti :4173 | xargs -r kill` — BSD `xargs` (which
is what macOS ships) has no `-r`, so on a developer machine that pipeline is a
silent no-op that reports success. Two forms that work on both platforms:

```bash
# By port, guarded on a non-empty match rather than on xargs -r:
pids=$(lsof -ti tcp:"$TRUEPPM_E2E_PORT" -sTCP:LISTEN) && [ -n "$pids" ] && kill $pids

# Or by command line, which needs no guard at all:
pkill -f "vite preview .* --port $TRUEPPM_E2E_PORT"
```

Kill only your own worktree's port. Another worktree's preview server belongs to
another session's run.

## Stashing

**Do not run `git stash` in a worktree while other worktrees are active.** Use
`scripts/wt stash`.

`git stash` stores to `refs/stash`, which lives in the git *common* directory —
the one thing every worktree of a repo shares. So there is a single stash stack
across all of them:

```
worktree A:  git stash push     # stash@{0} is A's
worktree B:  git stash push     # stash@{0} is now B's; A's is stash@{1}
worktree A:  git stash pop      # applies B's work into A's tree
```

Neither session did anything unusual, and neither can see the other's push. The
outcome is worse than a wrong file landing in the wrong tree: because `pop`
drops the entry it successfully applies, **B's uncommitted work is now gone from
the stash and sitting in A's working tree**, with nothing in either session's
output naming what happened. (If the apply *conflicts*, git keeps the entry —
which is the lucky branch of the same bug.) There is no `pre-stash` hook, so
this cannot be caught where it happens; it has to be replaced.

```bash
scripts/wt stash                  # stash this worktree's changes, privately
scripts/wt stash "wip: probe"     # ... with a message
scripts/wt stash list             # only this worktree's entries
scripts/wt stash pop              # restore the newest; keeps it if the apply fails
scripts/wt stash apply            # restore without removing the entry
scripts/wt stash show             # diff of the newest entry
scripts/wt stash drop             # discard the newest entry
```

Entries live under `refs/wt-stash/<worktree>`; `refs/stash` is never read or
written. `git stash create` builds the stash commit without touching any ref,
which is the primitive that makes this possible, and `git stash apply` accepts
the result — so this is ordinary git plumbing, not a parallel implementation of
stashing.

Two things to know:

- **Untracked files are not stashed.** `git stash create` does not capture them
  (there is no `--include-untracked` equivalent). `wt stash` warns when it
  leaves untracked files behind rather than letting you assume otherwise.
- **`wt doctor` reports a non-empty `refs/stash`** when more than one worktree is
  active, listing the branch each entry was made on — so an entry belonging to
  another session is visible *before* somebody pops it.

For a one-file, one-minute detour, copying the file aside and back is still the
simplest thing that cannot go wrong.

## Shared infrastructure ground rules

One Docker stack, one dev database, multiple worktrees:

- **Migrations apply once.** Each branch may have new migrations; the active
  branch's set of migrations is what's applied to the dev DB. Switching
  worktrees doesn't roll back migrations. The rule: only one branch at a time
  should run `makemigrations`/`migrate` against the dev DB. If a teammate's
  branch has a migration you don't, `migrate` it and remember to `migrate
  --plan` before testing your own branch.
- **Never install dependencies through the symlinks.** `uv sync`, `uv add`,
  `uv remove`, `uv run` (it syncs first), `npm ci` and `npm install` run inside
  a worktree write to the **main checkout's** `.venv` / `node_modules`, which
  every other worktree is using. A `uv sync` without `--extra dev` removes
  `pytest`, `ruff` and `mypy` for all of them, and the failure shows up in a
  session that did not run the command. Run the tools directly,
  from `packages/api`, with `PYTHONPATH=src`
  (`PYTHONPATH=src .venv/bin/python -m pytest ...`): the shared venv's editable
  install imports the main checkout's `trueppm_api`, so without it the tests run
  against main, not your branch. To verify a dependency bump, either do it
  in the main checkout or let CI do it, or give this one worktree its own
  install by removing the symlink first (`rm` on the link leaves the target
  alone; no trailing slash):

  ```bash
  rm packages/api/.venv && (cd packages/api && uv sync --extra dev)
  rm packages/web/node_modules && (cd packages/web && npm ci)
  ```

  If the shared venv has already been pruned, run `uv sync --extra dev` in
  `packages/api` of the main checkout.
- **Memory-hungry gates queue.** `web-lint` and `web-typecheck` run one at a
  time across all worktrees, and a waiting run says so. Only those two are
  serialized; every other step still runs in parallel, and three or more
  concurrent pre-push runs have not been verified against running out of memory. `make pre-push PREPUSH_JOBS=2` lowers the fan-out
  further. The full output of the last run is in
  `$(git rev-parse --git-dir)/pre-push-output.log`.
- **The docker stack lives in the main checkout.** Run `make up` /
  `make down` there. Worktrees just point at the running containers via
  `COMPOSE_PROJECT_NAME=trueppm-dev`.

## Upgrading from the `trueppm` project name (#3928)

`docker-compose.yml` now pins `name: trueppm-dev`; before that the dev stack
took its project name from the checkout directory (`trueppm` on a default
clone, which is also what `docker-compose.prod.yml` pins). Every dev container
and volume is therefore renamed (`trueppm-db-1` → `trueppm-dev-db-1`,
`trueppm_postgres_data` → `trueppm-dev_postgres_data`), and the first `make up`
after pulling comes up against an **empty database**.

Two things to do once:

1. **Existing worktrees** carry `export COMPOSE_PROJECT_NAME=trueppm` in their
   `.envrc`. An environment variable overrides the compose `name:` pin, so
   change it to `trueppm-dev` (or recreate the worktree) and `source .envrc`.
   `scripts/wt doctor` warns when it still says `trueppm`.
2. **To keep your dev data**, stop the old stack and copy the volume before the
   first new `make up`:

```bash
COMPOSE_PROJECT_NAME=trueppm docker compose -f docker-compose.yml down   # keeps volumes
docker volume create trueppm-dev_postgres_data
docker run --rm -v trueppm_postgres_data:/from -v trueppm-dev_postgres_data:/to \
  alpine:3.20 sh -c 'cp -a /from/. /to/'
make up
```

Leave `trueppm_postgres_data` in place until you have checked the data, then
`docker volume rm trueppm_postgres_data`. Do **not** do that on a host where
`docker-compose.prod.yml` runs — prod still owns the `trueppm_` volumes.

## Troubleshooting: `column … already exists` on startup

**Symptom.** The `trueppm-dev-api-1` container loops on boot and never goes
healthy; the web app shows `ECONNREFUSED`. Its logs show `migrate` failing
with, e.g.:

```
django.db.utils.ProgrammingError: column "is_archived" of relation
"projects_project" already exists
  Applying projects.0044_project_archive_program_close...
```

**Cause.** A merged branch *renamed or renumbered* one of its migrations at
merge time (common when a merge migration reorders the graph). Your shared dev
DB already applied that migration under its **old** name, so the column exists —
but `django_migrations` has no record under the **new** name on `main`, so
Django re-runs it and collides. This is a shared-DB-across-worktrees artifact,
not a code bug: the migration on `main` is correct, and a *fresh* DB migrates
cleanly.

**Confirm it's a rename** — the recorded name has no file, the file has no
record (substitute the app from the traceback):

```bash
# what the DB thinks is applied
docker exec trueppm-dev-db-1 psql -U trueppm -d trueppm -tAc \
  "SELECT name FROM django_migrations WHERE app='projects' ORDER BY name;"
# what the merged code actually ships
ls packages/api/src/trueppm_api/apps/projects/migrations/
```

If you see the *same* migration under two numbers (one recorded, one on disk),
it's a rename.

**Fix (preserves dev data)** — correct the recorded name to match the file,
then restart:

```bash
docker exec trueppm-dev-db-1 psql -U trueppm -d trueppm -c \
  "UPDATE django_migrations SET name='<new-name>' \
   WHERE app='<app>' AND name='<old-name>';"
docker restart trueppm-dev-api-1
```

Prefer the `UPDATE` over `migrate <app> <migration> --fake`: faking adds a
*second* record and leaves the old, file-less one orphaned.

**Fix (nuclear)** — if the divergence is tangled or you don't care about local
data, reset the dev DB from the main checkout:

```bash
docker compose down -v && make up   # destroys all local dev data
```

## When to skip the helper

- Read-only browsing of someone else's branch — just `git checkout` for a
  minute and back; not worth a worktree.
- Hotfixes that take 5 minutes total — by the time you `cd`, the fix is
  almost merged.
- Single-issue focused work — worktrees are for *parallel* work.

## Cleanup

**Per-worktree:** `scripts/wt remove <issue>` (or `make wt-remove ISSUE=N`)
is the canonical path. It refuses if your tree has uncommitted tracked
changes or untracked files beyond the auto-created set (the two symlinks,
`.envrc`, `.wt-owner`, and `.wt-reservation`). If you really do want to discard
work, pass `--force` as the second argument. If `git status` fails there (a corrupt
index, say), `wt remove` refuses even with `--force`: run the `git worktree remove
--force` command the message prints, then release the leftovers by hand with
`scripts/wt release <issue>` (the `status::wip` label), `scripts/wt prune-dbs` (the
test database) and `scripts/wt release-reservation <branch>` (reserved numbers; it
refuses until the branch is deleted). Removing a worktree also releases
its issue check-out (see [Issue check-out lock](#issue-check-out-lock)), frees
any ADR/migration numbers it reserved, and drops its Postgres test database (see
[Test databases](#test-databases)).

**Bulk cleanup after merges:** `scripts/wt prune` (or `make wt-prune`)
sweeps every worktree whose branch has been merged to `main` and deleted
on `origin`, plus never-pushed branches whose work already landed through
another MR. Detection works like this:

1. `git fetch --prune` drops local tracking refs for branches deleted upstream
2. **Skip anything inside the freshness grace window** — a worktree younger than
   `TRUEPPM_WT_GRACE_MIN` minutes (default 30) is never reaped, so an agent
   mid-startup is safe (override with `--force`)
3. For each remaining worktree whose branch had an upstream, check that it (a) no
   longer has one on `origin` and (b) has its work in `origin/main`. Any one of
   these proves (b):
   - the local tip is an ancestor of `origin/main` (a merge-commit merge)
   - the local tip was rewritten after its last push (an amend, a local rebase,
     a GitLab server-side rebase), but `git cherry` finds every one of the
     branch's patches already in `origin/main`
   - GitLab has a merged MR from the branch whose head SHA is exactly the local
     tip (a squash merge; needs `glab`)
   - the local tip was the head of an earlier version of a merged MR from the
     branch (the MR was rebased before it merged, and a commit's patch changed;
     needs `glab`)

   If none holds, prune warns `local commits NOT in origin/main` and keeps the
   worktree, so check it before forcing.

   A branch with no upstream (never pushed) is removed only when it has at least
   one commit of its own, `git cherry` finds every one of them already in
   `origin/main` (they were cherry-picked into another MR), it has no merge
   commits and no commit without changes, and no branch of that name is on
   `origin`. A fresh `wt new` with no commits is always kept.

   Whichever way the work landed, a worktree with no commit made in it since it
   was created is kept, also with `--force`, and reported as `no commit since this
   worktree was created`. This protects a session that has not committed yet. On a
   reopened issue, `wt new` reuses the branch that prune kept, and its tip already
   counts as landed. A new worktree moved onto another branch's commits
   (`merge --ff-only`, `reset --hard`, `rebase`) counts as landed once those
   commits do. Prune reads this from the worktree's own `HEAD` reflog, so it also
   keeps a finished worktree whose commits were all made elsewhere, or where a
   `git reset` to another commit or a branch switch came after the last commit.
   It also keeps a worktree whose branch was renamed after its last commit, or
   with an aborted `git am` after it, and every worktree in a repository that uses
   the reftable ref format. To drop one of these, use `scripts/wt remove <issue>`.

   One case is not protected: any rebase that drops all of your own commits (an
   interactive rebase, `git rebase --skip`, or a plain rebase onto a branch that
   already has them), including `git rebase <upstream> <other-branch>`, which
   switches the worktree to that branch. If what is left has landed, prune removes
   the worktree, so lock it until you commit again.

   Two landed cases cannot be proven and are kept: a branch rebased locally
   before its first push and then changed by a conflict, and a bundled commit
   whose patch changed on the way in. Compare them with `git range-diff`.

   A match shows that the work was in the MR, not that all of it landed: a commit
   dropped from the MR before it merged stays only on the local branch. `git
   cherry` also ignores whitespace-only differences. Prune never deletes the local
   branch, so the commits can be recovered; ignored files in a removed worktree
   cannot.
4. Apply the same safety guards as `wt remove` — refuse to drop worktrees
   with uncommitted local work (override with `--force` if you really mean it).
   A tracked `.envrc`, `.wt-owner`, or `.wt-reservation` does not count as work.
   A locked worktree (`git worktree lock`) is always kept, also with `--force`:
   unlock it first if nobody is using it. A worktree whose `git status` fails (a
   corrupt index, for example) is kept too, also with `--force`, and reported as
   `could not read the worktree status`.

   If git cannot remove a worktree for any other reason, prune leaves its test
   database, reservations and check-out in place, counts it as kept, and goes on
   with the rest. The message says which of two things happened:
   - `could not remove the worktree`: it is still registered, and the next prune
     tries again.
   - `only partly removed; git no longer tracks it`: git deleted some of its files,
     then failed (on a read-only directory, for example). No later prune sees it, so
     delete the directory by hand. Then `scripts/wt release <issue>`,
     `scripts/wt prune-dbs` and `scripts/wt release-reservation <branch>` clear what
     it left; the last one works only once the local branch is deleted.
5. Drop each pruned worktree's test database, subject to the same guards as
   `wt remove` (see [Test databases](#test-databases))
6. Report what got pruned, what was skipped, and what was kept

Run `make wt-prune` periodically — after a merge train, end of day, or
whenever your `wt list` looks bloated. It's idempotent (running twice is
free) and conservative (never drops work).

If the worktree directory got nuked manually (`rm -rf`'d outside the
helper), clean up the orphaned reference with `git worktree prune` in the
main checkout — that's git's built-in, distinct from our `wt prune`.

## Why not one Docker stack per worktree?

You'd have to remap ports 5432 / 5173 / 8000 in each worktree's compose file,
and end up with multiple PostgreSQL instances duplicating dev data. The
single-stack discipline is fine in practice — the dev DB is throwaway and
migrations are sequential by nature.
