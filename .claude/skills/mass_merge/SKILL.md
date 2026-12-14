---
name: mass_merge
model: sonnet
disable-model-invocation: true
description: >
  Safely land a batch of already-green GitLab MRs onto main, one at a time,
  without breaking the post-merge main pipeline. Emulates a merge train
  client-side: stacks the MRs on a local integration branch, re-runs the
  repo-wide aggregate/ratchet gates after each, and merges only the safe
  prefix serially — bringing every MR up to the latest main first. Use when
  landing several related MRs in one sitting.
---

# Mass Merge Skill

Land a list of merge requests onto `main` safely, in sequence, so that
individually-green MRs cannot combine into a red main.

## Invocation

```
/mass_merge !123 !124 !125
/mass_merge 123,124,125
/mass_merge !123 !124 --dry-run
```

Arguments: a list of MR IIDs, in the order you want them landed. Accepts
`!123`, `123`, space- or comma-separated. Flags:

- `--dry-run` — run Phase A (the simulation) only; never push or merge. Use
  this first when you are unsure the batch is composable.

**Batch size: land when ~5 MRs are ready; do not wait for the WIP cap.**
Conflicts scale with *pairs* of unmerged MRs (5 MRs = 10 pairs, 10 = 45, 15 =
105), not with their count, and Phase B is serial by construction, so a larger
batch only buys more hand-resolved conflicts. Total merge work is unchanged by
splitting. The `scripts/wt` WIP cap stays at 10 (it measures work in flight, not
batch size). These numbers come from a 2026-09-13 audit; once the structural
hotspots are gone (generated-file regeneration below, the `pre-push-checks`
Makefile split, the `packages/web/CLAUDE.md` restructure), re-measure against
observed conflict counts before changing either number.

### Who invokes this — user only

`/mass_merge` is **user-invoked only** (`disable-model-invocation: true`). It
**merges to `main`**, which the git-workflow rules say an agent must never do on
its own initiative. This skill is the *sanctioned, user-triggered* batch-merge
path — the one place where merging is the explicit, deliberate ask. The agent
cannot call it through the Skill tool and must not reproduce Phase B (the merge
loop) as part of unattended work. It may reproduce **Phase A (simulation)** at
any time to *report* whether a batch is safe, but stops before pushing or
merging.

---

## Why this skill exists

Under parallel-worktree batches, main pipelines go red **after** merge even
though every MR's own pipeline was green. Two causes, neither of which is a code
quality problem:

1. **Aggregate / ratchet gates do not compose.** `lint:design-system-v2` counts
   raw hex literals across the *whole tree* against a committed baseline.
   `lint:adr-collisions` and `api:migration-check` count numbers across the whole
   tree. MR A adds 2 (under ceiling on A's tree), MR B adds 3 (under ceiling on
   B's tree); each MR pipeline sees only its own tree and passes. Merge both and
   the combined tree is over ceiling — and that only shows up on the post-merge
   `ref: main` pipeline.
2. **Stale merge base.** GitLab gates each MR against the main it *branched from*,
   not current main (no merged-results pipelines / merge trains are configured —
   `.gitlab-ci.yml` uses plain `merge_request_event`). Auto-merges on shared
   files (`docs/api/openapi.json`, `router.tsx`, `changelog.d/`, e2e specs) apply
   cleanly as text but break semantically.

This skill fixes both **before** merge by (A) stacking the MRs on a local
integration branch and re-running every aggregate gate after each add, then
(B) landing only the safe prefix serially, bringing each MR up to the
latest main and waiting for a green pipeline before the next.

> **The durable fix is server-side merge trains.** This skill is a client-side
> emulation. Once merged-results pipelines / merge trains are enabled in the
> GitLab project settings, GitLab does phase A+B for you and this skill becomes
> a convenience. Until then, use it for every multi-MR landing. Mention this to
> the user if they run `/mass_merge` on a large batch repeatedly.

---

## Step 0 — Pre-flight

```bash
glab auth status                     # must be authenticated
git -C . rev-parse --abbrev-ref HEAD # note current branch to restore later
git status --porcelain               # working tree MUST be clean
git fetch origin --prune
```

Stop and tell the user if:

- `glab` is not authenticated → `glab auth login`.
- The working tree is dirty → this skill flips checkouts and force-pushes
  branches; it must run from a **clean** checkout with **no other in-flight
  work** (another agent's uncommitted changes or unpushed commits will be
  clobbered). Prefer a dedicated worktree — `scripts/wt new <any-issue>` — if
  parallel sessions are active.

> **The batch's own branches being checked out in worktrees is normal, not a
> blocker.** Under the parallel-worktree workflow, each MR you are landing was
> built in its own worktree, so `git worktree list` will show them — that is
> expected and Phase B handles it (it drives each branch via `git -C "$WT"`
> instead of `glab mr checkout`; see Step 3). What must be clean is *your own*
> checkout and any worktree you are about to update. Before updating a
> worktree-held branch, confirm `git -C "$WT" status --porcelain` is empty and
> its `HEAD` equals `origin/<branch>` (pushed) — an unpushed or dirty worktree
> means a session is still working that branch; skip it and tell the user.

Then validate every MR in the list, in parallel is fine:

```bash
glab mr view <iid> --output json
```

For each MR record: `source_branch`, `target_branch`, `state`, `draft`,
`detailed_merge_status` (or `merge_status`), and the head pipeline status. Stop
and report if any MR is:

- not `opened`, or is `draft`/WIP;
- targeting a branch other than `main` (unless the user said otherwise);
- has unresolved threads or is not approved, if the project requires it;
- whose own latest pipeline is **not** green — fix that MR first (`/fix-mr !<iid>`),
  it is not a mass-merge candidate yet.

Print the validated, ordered list back to the user before doing anything else.

### A competing session can land the whole batch out from under you

**Validation in Step 0 is a snapshot, not a lock.** Nothing in GitLab or in this
skill reserves the MRs, so another local Claude session — or a human in the UI —
can merge them while Phase A is still running. On 2026-08-23 that is exactly what
happened: a second session merged **eight** MRs (!2058–!2065) back-to-back in ~90
seconds during Phase A, and this run only discovered it when `wt prune` reported
their worktrees as "merged to main, remote gone." Every Phase B safeguard —
serialized merges, the post-merge main gate — was bypassed, because Phase B never
got to run.

Check for other live sessions before starting, and say so in the opening report:

```bash
ps aux | grep -c "[c]laude"          # >1 means another session may be active
git worktree list                    # worktrees you did not create
git reflog -5                        # a checkout/pull you did not issue = someone else drives this checkout
```

The tells that a competing session is acting on **your** batch, and what each means:

- `git reflog` shows a `checkout:` or `pull` you did not issue → another session
  is driving the shared main checkout. Your sim branch can be yanked mid-gate-run
  (see Step 2 — run Phase A in its own worktree, which makes this harmless).
- A batch branch's local ref moved without you updating it → someone pushed to it.
- `wt prune` reports a batch branch as "merged to main, remote gone" → **that MR
  has already been merged by someone else.** This is authoritative, not a false
  prune: verify with `glab mr view <iid>`, and do not confuse it with the
  rebase/squash false-unmerged case in `feedback_wt_prune_false_unmerged_gitlab_rebase`.

**Re-verify state immediately before each act, never trust Step 0's snapshot.**
Before updating/pushing an MR and again before merging it, re-read its state; if
it is no longer `opened`, skip it and re-plan the remainder of the batch:

```bash
ST=$(glab mr view <iid> --output json | python3 -c 'import sys,json;print(json.load(sys.stdin)["state"])')
[ "$ST" = opened ] || { echo "!<iid> is now $ST — merged elsewhere; skip and re-plan"; }
```

If a competing session lands part of the batch, **stop and report** rather than
racing it. Re-run Phase A from the new `origin/main` over whatever is genuinely
still open — the old simulation is void, because it was computed against a base
that no longer exists.

---

## Step 1 — Detect shared-file hotspots (ordering hint)

```bash
for iid in <order>; do
  echo "== !$iid =="
  git diff --name-only origin/main...origin/<source_branch>
done
```

Cross-reference the file lists. Call out any file touched by **two or more** MRs
in the batch — these are where the stale-base semantic conflicts land. Known
hotspots: `docs/api/openapi.json`, `packages/web/src/router.tsx`,
`changelog.d/*`, `docs/adr/*`, `packages/api/**/migrations/*`,
`packages/web/e2e/*.spec.ts`, `CLAUDE.md`. Serial landing (Phase A/B) handles
these correctly by construction, but tell the user which MRs collide so the
ordering is deliberate.

**Where a hotspot conflict is a `path:line` registry that one MR *deletes*, land
that MR first.** Reordering dissolves the whole conflict class instead of
resolving it once per branch — when #3117 migrated `check-dropdown-scroll.sh`
from `path:LINE` pairs to in-source `// dropdown-scroll-ok:` markers, landing it
first meant every later branch's markers rode along with their own lines and
needed zero renumbering. Phase A is how you prove the reorder is safe before
doing it.

### Screen each branch's update strategy now, not in Phase B

Phase B brings each branch up to the latest main. Record per branch which way,
so Phase B never has to decide under time pressure:

```bash
for iid in <order>; do
  BR=$(glab mr view "$iid" --output json | python3 -c 'import sys,json;print(json.load(sys.stdin)["source_branch"])')
  git fetch origin "$BR" --quiet
  if git merge-base --is-ancestor origin/main "origin/$BR"; then
    echo "!$iid $BR  → UP-TO-DATE (no update, no push, reuse its green pipeline)"
  elif [ "$(git log --merges --oneline "origin/main..origin/$BR" | wc -l)" -gt 0 ]; then
    echo "!$iid $BR  → MERGE ONLY (carries a merge commit; rebase conflicts spuriously)"
  else
    echo "!$iid $BR  → merge (default) — rebase only on request"
  fi
done
```

---

## Step 2 — Phase A: simulate the merge train (always runs)

Build a local integration branch off current main and stack the MRs onto it in
order, running the **aggregate gate suite** after each add. This reproduces the
exact combined tree that would land on main — the thing each MR's own pipeline
never sees.

**Run Phase A in a dedicated throwaway worktree, never in the shared main
checkout.** Two independent failures make the shared checkout the wrong place,
both observed on 2026-08-23:

1. **Another session's `git checkout main` yanks your sim branch mid-gate-run.**
   The branch survives (the gates just start running against `main` instead), so
   this fails *silently* — gates report PASS against the wrong tree, and a
   newly-added script from an unmerged MR reads as `MISSING`. Verify
   `git rev-parse --short HEAD` after every gate batch if you ignore this advice.
2. **`make pre-push` runs `wt prune` as a side effect, which deletes other
   sessions' worktrees.** In the shared checkout that reaped seven worktrees in
   one go. A dedicated worktree does not prevent the prune, but it does keep the
   sim itself off the chopping block (fresh worktrees get the 30-minute grace).

```bash
SIM=../trueppm-wt/_mmsim
git branch -f _mass_merge_sim origin/main
git worktree add "$SIM" _mass_merge_sim
# symlink the shared deps — wt new does this; a bare `worktree add` does not, and
# without them tsc/eslint/astro all die (website node_modules included — see
# feedback_worktree_website_node_modules_and_pipefail)
ln -sfn "$PWD/packages/api/.venv"            "$SIM/packages/api/.venv"
ln -sfn "$PWD/packages/web/node_modules"     "$SIM/packages/web/node_modules"
ln -sfn "$PWD/packages/website/node_modules" "$SIM/packages/website/node_modules"
cd "$SIM"
```

For each `iid` in order (let `B` = its `source_branch`):

```bash
git fetch origin "$B"
# Rebase the MR's commits onto the current sim tip, then land them.
# Use merge --no-ff to mirror how GitLab lands the branch:
if ! git merge --no-ff --no-edit "origin/$B"; then
  UNMERGED=$(git diff --name-only --diff-filter=U)
  if [ -n "$UNMERGED" ] && ! echo "$UNMERGED" | grep -qvxE 'docs/api/openapi\.json|packages/website/docs-declaration-baseline\.txt'; then
    # Generated-file-only conflict: non-blocking. Phase B regenerates it the same way.
    echo "!$iid: generated-file-only conflict, will regenerate in Phase B"
    echo "$UNMERGED" | xargs git checkout --ours --
    scripts/export-openapi.sh
    bash scripts/check-version-status.sh --update-baseline
    echo "$UNMERGED" | xargs git add --
    git commit --no-edit
  else
    git merge --abort
    echo "CONFLICT: !$iid does not merge cleanly onto the stack → STOP"
    # record as blocker; do not continue past this MR
  fi
fi
```

Any conflicted path outside those two generated files still stops the run.

Then run the aggregate gate suite **on the sim tree** (fast, seconds, no CI):

```bash
make pre-push                                   # lint + typecheck + migrations-check + schema drift
bash   scripts/check-design-system-v2.sh        # hex/color ratchet vs baseline (the #1 offender)
bash   scripts/check-adr-collisions.sh          # duplicate ADR numbers
python3 scripts/check-migration-numbering.py origin/main   # duplicate migration numbers
bash   scripts/check-issue-boundary.sh || true  # OSS/enterprise label boundary (network-dependent; advisory here)
bash   scripts/check-version-status.sh          # version-tense vs roadmap
CI_PROJECT_ID=trueppm%2Ftrueppm TRACKER_GATE_MODE=drift \
       bash scripts/check-todo-grep.sh          # STUB/WIP + whole-tree closed-issue TODOs (see note)
bash   scripts/check-extension-signals.sh       # bare Signal.send() on extension points
bash   scripts/check-enterprise-imports.sh      # OSS↔Enterprise boundary
bash   scripts/check-ws-event-reachability.sh   # advertised-but-undeliverable WS events
bash   scripts/check-e2e-catchall.sh
bash   scripts/check-playwright-pins.sh
bash   scripts/check-web-rule-numbers.sh       # duplicate packages/web/CLAUDE.md rule numbers
```

`check-todo-grep.sh` runs in **drift** mode here on purpose. In its default diff
mode it learns the closing set only from commit-message keywords, and the sim
tree's `merge --no-edit` commits carry none of the MRs' `Closes` lines, so it
would check almost nothing. Drift mode checks every `TODO(#N)` in the tree
against the tracker as it is now. It still cannot see a TODO that points at an
issue one of the batched MRs is *about to* close, because that issue is still
open until the merge. `CI_PROJECT_ID` must be set, or the script skips the
lookup with a warning (#4925).

`check-web-rule-numbers.sh` is the one that guards the hotspot Step 1 names most
often: `packages/web/CLAUDE.md` collects a numbered rule per UI branch, so a batch
routinely has two or three MRs appending to it. A duplicate number exists **only**
on the merged tree — each branch is self-consistent — which is exactly the class
Phase A is for.

**If a batch MR adds a new gate script, run that too** — it applies to the whole
combined tree the moment it lands. Sweep for them rather than hardcoding the list:

```bash
for s in scripts/check-*.sh; do [ -x "$s" ] || true; done   # new ones appear here
```

**Then run the unit suites on the stacked tree when the batch touches them.**
The gate scripts above cover lint, typecheck, migrations and schema drift — they
never run `vitest` or `pytest`, so an aggregate conflict that is only expressible
as a *test* passes Phase A cleanly and detonates in Phase B after earlier MRs have
landed:

```bash
cd packages/web && npx vitest run          # if the batch touches packages/web/src (~2 min)
cd packages/api && PYTHONPATH=src .venv/bin/pytest -q -n 8   # if it touches packages/api/src
```

The bug class is **MR A adds a coverage test over a registry; MR B adds a registry
entry**. Neither fails alone; stacked they fail — and because the two MRs touch
*different files*, the Step 1 hotspot scan is structurally blind to it (the
coupling is a registry invariant, not a text overlap). Run 1742–1751: !1745 added
a `SETTINGS_DOCS` coverage test, !1747 added a `demo-data` nav section with no
entry; combined → `web:test` red, 8 MRs already merged.

Two things to know about running `pytest` here: use **`-n 8`** (a serial run
deadlocks — CI never runs it serially, so that path is untested), and **6 tests
always fail locally** (`test_auth_cookie.py::test_flush_expired_blacklisted_tokens_task_runs`,
the four `test_history.py::TestPurgeTask::*`, `test_milestone_reforecast.py::test_close_sprint_writes_forecast_snapshot_as_range`)
because docker-compose does not publish Valkey to the host. Environment, not code
— do not chase them as regressions.

**Phase A still runs no Playwright e2e, and adding the unit suites does not close
that.** Run !1898–!1901 added both vitest (4835 passed) and pytest to the stacked
suite; the only Phase B failures were still e2e-only. The full e2e suite is too
slow to run per stack add, so the honest rule is: **e2e is the residual risk Phase
A cannot certify** — budget Phase B triage time for it rather than reading a red
`web:e2e` as proof the batch is uncomposable.

Two practical notes on running the suite:

- **`check-adr-status.sh` and `check-issue-boundary.sh` hit the network and can
  hang indefinitely.** Bound them. macOS has no `timeout` — use `gtimeout`
  (coreutils) or skip them; they are advisory in Phase A either way.
- Wrap each gate so one failure does not abort the sweep, and print PASS/FAIL per
  gate rather than relying on the exit code of the last command.

Record, per MR, which gates passed on the cumulative tree. **The first MR whose
add turns a gate red is the one that breaks main** when combined with the MRs
before it — even though its own pipeline is green in isolation.

**Be precise about what a clean Phase A proves.** It answers "does this combined
tree pass the gates" — it does **not** answer "will Phase B update each branch
cleanly." Phase A merges the *original* branch tips in one shot; Phase B updates
each branch against a main that now contains the batch's earlier MRs. Since Phase
B's default is now also a merge, the two are far closer than they were, but they
are still not the same operation on the same base. A `--dry-run` table showing
zero conflicts still means editing contributors' branches, so get explicit
approval for that up front rather than presenting the batch as hands-off.

Clean up (from the main checkout, once Phase A is done):

```bash
cd <main-checkout>
git worktree remove ../trueppm-wt/_mmsim --force
git branch -D _mass_merge_sim
```

**Report the simulation as a table** — for each MR: merges-clean? and gate
status on the cumulative tree. Classify each MR:

- ✅ **safe** — merges clean, all aggregate gates green on the cumulative tree.
- 🔴 **breaks the batch** — first MR to fail a gate or conflict. Name the exact
  gate and what overflowed (e.g. "adds 3 hex literals; DS-v2 ratchet ceiling
  exceeded once stacked on !123's 2").
- ⏸️ **blocked-behind** — MRs after the first 🔴; not evaluated on a valid tree.

If `--dry-run`, **stop here** and hand the user the table plus the fix needed for
each 🔴 (the fix goes on that MR's branch — e.g. inline the hex as a v2 token,
renumber the ADR/migration, regenerate openapi after merging main).

---

## Step 3 — Phase B: land the safe prefix serially

Only the **contiguous ✅ prefix** from Phase A is landable. If MR #3 is 🔴, land
#1 and #2, then stop and report that #3 (and everything after) needs a fix
first. Never skip a 🔴 to land a later MR — that reorders the stack Phase A
validated.

For each MR in the safe prefix, **merged one at a time** — but the *update+push*
of the next MR may overlap the current merge's main-pipeline wait (see below).

> **Pipeline the updates to cut wall-clock.** A push lands nothing on main, so
> the moment MR N is merged and `origin/main` re-fetched, immediately update MR
> N+1 onto that new `origin/main` and push it — its MR pipeline then runs *in
> parallel* with the main(N) pipeline instead of waiting for it. When both the
> main(N) pipeline and the MR(N+1) pipeline are green, merge N+1. The only strict
> serialization is the **merge**: N+1 must not be merged until main(N) is green
> (at most one merge on a possibly-red main). If main(N) goes red, the pushed
> N+1 is simply not merged — the push cost nothing. In series each MR waits
> `main(N) + MR(N+1)`; overlapped it waits `max(main(N), MR(N+1))`.

> **Under the reduced main pipeline (#5086), MR(N+1) green is the test-suite
> gate; main(N) no longer has to finish first.** Once the project merges with
> "Merge commit with semi-linear history" and "Pipelines must succeed"
> (`glab api projects/trueppm%2Ftrueppm` shows `merge_method: rebase_merge` and
> `only_allow_merge_if_pipeline_succeeds: true`), MR(N+1) cannot merge until it
> contains main(N), so its own pipeline already tested the tree that will land,
> and main(N)'s merge-push pipeline runs only the kept set (deploy drills,
> `pages`, registry feeders, tracker gates, and `main:merge-provenance`, which
> reds main(N) if the merge bypassed a green MR pipeline; see
> `docs/harness/reduced-main-pipeline.md`), not the suites. So merge N+1 as soon
> as MR(N+1) is green **and main(N) has not failed**: a main(N) still running is
> fine, a red one is still the hard stop below, because what it can red on now
> (`helm:demo-upgrade`, a drill, a tracker gate) is real signal the MR pipeline
> never ran. Before the final report, poll every batch main pipeline to a
> terminal state. If the settings are not on, or main(N) ran the full suite
> (a direct push, or a merge commit whose message lost "See merge request"),
> keep the strict main(N)-green rule above.

**First, locate the source branch's working copy.** A batch MR's source branch
is very often already checked out in a **parallel worktree** (that is how the
work was done). `glab mr checkout <iid>` then fails with `git: exit status 128`
("branch is already checked out at …") and silently leaves you on your current
branch — you update and push the *wrong* branch. So resolve the working copy
first and drive git there with `git -C "$WT"`:

```bash
BR=$(glab mr view <iid> --output json | python3 -c 'import sys,json;print(json.load(sys.stdin)["source_branch"])')
WT=$(git worktree list --porcelain | awk -v b="refs/heads/$BR" '
  /^worktree /{p=$2} $0=="branch "b{print p}')   # empty if not in a worktree
if [ -z "$WT" ]; then
  glab mr checkout <iid>; WT=.                     # not worktree-held → check out here
fi
test -z "$(git -C "$WT" status --porcelain)" || { echo "DIRTY $BR → STOP"; exit 1; }
```

Then bring that working copy up to the latest main and push.

**Merge is the default; rebase is the exception.** The project's
`merge_method` is `merge` — GitLab lands every one of these branches with a
merge commit, and Phase A already simulates exactly that with `merge --no-ff`
(Step 2). A Phase B rebase is the only step in this whole flow that performs an
operation GitLab never performs, and it costs on both ends:

- **A rebase replays each commit individually against a base that has moved**, so
  it conflicts once *per commit* where a merge resolves once, three-way, against a
  single common ancestor. Landing !2162/!2152/!2157/!2151/!2163 on 2026-08-28,
  Phase A predicted **one** conflict and the Phase B rebases produced **three
  more** — none of them a real semantic clash between the batch's MRs.
- **A branch that already contains a merge from `main` conflicts *spuriously* on
  rebase**, because the replayed pre-merge commits hit content they have already
  been reconciled to. 2 of 13 branches in the !1817–!1838 run; both merged
  cleanly. The tell is a branch whose MR is `mergeable` on GitLab and whose Phase A
  `merge --no-ff` succeeded, yet `git rebase origin/main` conflicts — usually in a
  generated file (`docs/api/openapi.json`) plus one source file.

Merging also means **no force-push**, which removes an entire class of push
failure (see the lease note below) and never rewrites a contributor's branch. The
only cost is a merge commit on a branch that `remove_source_branch_after_merge`
deletes seconds later.

<!-- pre-bash-deny hook: this `--no-verify` push is allowed for agents only in the main session after the user typed `/mass_merge` (marker written by user-skill-unlock.sh; docs/harness/pre-bash-deny.md). -->
```bash
git -C "$WT" fetch origin

# 0. No-op guard: if the branch already contains origin/main there is nothing to
#    do. Skipping matters — an unnecessary push prints "Everything up-to-date",
#    creates NO new pipeline, and the Step 3 poller then waits forever on a sha
#    whose pipeline will never exist.
if git -C "$WT" merge-base --is-ancestor origin/main "$BR"; then
  echo "!$iid already contains origin/main — no update, no push; reuse its green pipeline"
  SHA=$(git -C "$WT" rev-parse HEAD)      # its existing MR pipeline for this sha is the gate
else
  git -C "$WT" merge --no-edit origin/main   # lands the tree Phase A validated
  # conflict → see "Generated-file-only conflicts" below; otherwise
  #   git -C "$WT" merge --abort, stop, report: needs a manual resolution
  SHA=$(git -C "$WT" rev-parse HEAD)      # the EXACT sha we are about to push — poll on this, not the branch tip
  git -C "$WT" push --no-verify origin "$BR"     # fast-forward; no force needed
fi
```

- **Generated-file-only conflicts are resolved by regenerating, never by merging
  text.** A textual conflict in a generated file carries no information (these two
  files are touched by 21% and 9% of merges). If `git -C "$WT" diff --name-only
  --diff-filter=U` lists *only* these paths, take either side, regenerate from the
  merged tree, stage, and complete the merge:
  - `docs/api/openapi.json` → `(cd "$WT" && scripts/export-openapi.sh)`
  - `packages/website/docs-declaration-baseline.txt` →
    `(cd "$WT" && bash scripts/check-version-status.sh --update-baseline)`

    Warning: `--update-baseline` rubber-stamps the current hash of every
    non-declaring page, including any the MR itself edited, so use it only to
    resolve the baseline file's own merge conflict.

  ```bash
  git -C "$WT" checkout --ours -- <generated paths>   # either side; it is overwritten
  # ...run the regenerator(s) above, then:
  git -C "$WT" add <generated paths>
  test -z "$(git -C "$WT" diff --name-only --diff-filter=U)" || { echo "UNRESOLVED → STOP"; exit 1; }
  git -C "$WT" commit --no-edit
  ```

  If **any** conflicted path is not in that list, the whole conflict stays
  manual: abort and report. Always assert the unmerged set is empty before
  continuing; a piped `rebase | tail` prints OK on a conflict.
- `--no-verify` skips the local pre-push hook: Phase A already ran the full gate
  suite on the combined tree, so re-running `make pre-push` on every push is pure
  latency, and the hook is what stalls on a VS Code/askpass credential prompt.
- **A merge push is a fast-forward — no `--force-with-lease` at all.** That is the
  point: the lease is only needed because a rebase rewrites history.

**If you do rebase anyway** (the user wants linear history, and
`git log --merges --oneline origin/main..origin/$BR` comes back empty so the
spurious-conflict case above cannot apply), the push needs a lease — and the form
this skill used to prescribe is broken:

<!-- pre-bash-deny hook: this `--no-verify` push is allowed for agents only in the main session after the user typed `/mass_merge` (marker written by user-skill-unlock.sh; docs/harness/pre-bash-deny.md). -->
```bash
git -C "$WT" fetch origin
git -C "$WT" rev-parse "origin/$BR"     # assert BY HAND this is the sha you expect
git -C "$WT" rebase origin/main
git -C "$WT" push --no-verify --force-with-lease origin "$BR"   # BARE form only
```

- **Never `--force-with-lease="$BR:<sha>"`.** On git 2.50.1 (Apple Git-155) the
  explicit `<shortref>:<sha>` form silently fails to register the lease and the
  push degrades to a plain, *non-forced* push — which is then rejected as
  non-fast-forward. There is no "stale info" message; that absence is the tell.
  It does not fail safe, it fails **closed**, and it is not even consistent: it
  worked for 7 branches in one run and rejected the 8th. Hand-verifying
  `origin/$BR` before a **bare** `--force-with-lease` gives the same guarantee the
  explicit form was meant to provide.
- Never fall back to plain `--force`.

Then wait for the freshly-pushed pipeline **for that exact sha** to go green, and
only then merge. **Poll by MR ref and match the full sha** — do not use the
`?sha=<short>` filter (GitLab's sha filter only matches the full 40-char sha and
returns `[]` for a short one, so a short-sha poll loops forever), and do not
trust the MR's `head_pipeline` (it goes stale right after a force-push):

```bash
# poll: the pipeline whose sha == $SHA on this MR's ref must reach `success`.
# Run this under Monitor / run_in_background — foreground `sleep` is blocked.
# NB: match on sha ALONE here. Pipelines on an MR ref carry
# source == 'merge_request_event', so the source=='push' filter used by the
# ref=main gate below would match NOTHING here and time out after an hour.
# NB: this loop is deliberately SILENT while waiting — do not add a per-
# iteration echo (see the note under "Run both polls under Monitor" below).
for i in $(seq 1 120); do                                   # bounded: 120 × 30s = 60 min
  ST=$(glab api "projects/:id/pipelines?ref=refs/merge-requests/<iid>/head&per_page=20" \
        | python3 -c "import sys,json;m=[p for p in json.load(sys.stdin) if p['sha']=='$SHA'];print(m[0]['status'] if m else 'none')")
  case "$ST" in
    success)                 echo "MR(<iid>) SUCCESS"; exit 0 ;;   # green → merge
    failed|canceled)         echo "PIPELINE $ST → STOP"; exit 1 ;;
    *)                       sleep 30 ;;                    # keep waiting (incl. 'none' = not created yet)
  esac
done
echo "MR(<iid>) TIMEOUT after 60m"; exit 1
```

If the no-op guard above skipped the push, `$SHA` is the branch's existing head
and this poll simply finds its already-green pipeline — no waiting, nothing new to
run. That is the whole point of the guard: without it you push nothing, GitLab
creates no pipeline, and the poll times out after an hour on a pipeline that was
never going to exist.

Once green, run `scripts/mr-pipeline-status.sh <iid>` and carry every `WARNING:` line
(a failed `allow_failure` job the green status absorbed, #3952) into the run report. Exit 3
right after a force-push means `head_pipeline` still names the old sha, so no jobs were read:
re-run the script until it exits something other than 3 before merging, or failed
`allow_failure` jobs go unreported. The sha-matched poll above stays the gate.

Then merge and pull the result forward:

<!-- pre-bash-deny hook: `glab mr merge` is allowed for agents only in the main session after the user typed `/mass_merge` (marker written by user-skill-unlock.sh; docs/harness/pre-bash-deny.md). -->
```bash
glab mr merge <iid> --yes
git fetch origin                        # pull the new main so the NEXT MR updates on top of this one
```

**After the merge, gate on the resulting `ref: main` pipeline before *merging* the
next MR — this is mandatory, not optional.** (You may already have updated+pushed
the next MR to run its pipeline in parallel — that overlap is fine; it is the next
*merge* that this gate blocks.) An MR-ref pipeline is green *against
the main it branched from*; it does not prove the merge *commit* on main is green.
A merge can turn main red in ways the MR pipeline never saw — an aggregate/ratchet
gate that only overflows once combined, a `ref: main`-only job that never runs on
`merge_request_event` (e.g. `security:osv`, `boundary:check`, CodeQL mirror), or a
newly-published advisory the scanner picks up mid-run. If you skip this gate and
keep merging, every subsequent MR lands on an already-red main and you discover it
seven merges too late. **The invariant: at most ONE merge may land on a newly-red
main — the first red `ref: main` pipeline halts the entire run.**

**On `ref=main`, match `source == 'push'`, not the sha alone.** (This filter is
specific to the main gate — the MR-ref poll above must *not* use it, since its
pipelines are `merge_request_event`.) The API returns *every* pipeline on the ref,
and a nightly/cron pipeline can be running on the identical merge sha — during `/mass_merge 1724-1728` sha `a3e395aaa` had two, a **success**
push pipeline and a **running** scheduled one. A poller that takes `m[0]`
(newest first) picks the scheduled one and either waits on a nightly that has
nothing to do with the merge or reports the batch red when one of its jobs (fuzz,
k6, Keycloak smoke) fails. A red *scheduled* pipeline on the merge sha is **not**
a reason to hold or fail the batch — report it separately.

```bash
git fetch origin main                                  # after the merge above
MAINSHA=$(git rev-parse origin/main)                   # the merge commit now on main
# NB: this loop is deliberately SILENT while waiting — do not add a per-
# iteration echo (see the note under "Run both polls under Monitor" below).
for i in $(seq 1 120); do                              # bounded: 120 × 30s = 60 min
  ST=$(glab api "projects/:id/pipelines?ref=main&per_page=20" \
        | python3 -c "import sys,json;m=[p for p in json.load(sys.stdin) if p['sha']=='$MAINSHA' and p.get('source')=='push'];print(m[0]['status'] if m else 'none')")
  case "$ST" in
    success)                 echo "MAIN($MAINSHA) SUCCESS"; exit 0 ;;   # green → proceed (then run the allow_failure walk below)
    failed|canceled)         echo "MAIN PIPELINE $ST for $MAINSHA → STOP THE RUN"; exit 1 ;;
    *)                       sleep 30 ;;               # incl. 'none' = not created yet
  esac
done
echo "MAIN($MAINSHA) TIMEOUT after 60m"; exit 1
```

A `success` can hide a failed `allow_failure` job (#3952). Once main is `success`, walk its jobs and report every WARNING line in the batch summary (report only, it does not stop the run):

```bash
PID=$(glab api "projects/:id/pipelines?ref=main&per_page=20" \
      | python3 -c "import sys,json;m=[p for p in json.load(sys.stdin) if p['sha']=='$MAINSHA' and p.get('source')=='push'];print(m[0]['id'] if m else '')")
glab api --paginate "projects/:id/pipelines/$PID/jobs?per_page=100" | bash scripts/lib/pipeline-job-warnings.sh
```

> **Run both polls under `Monitor` (or `run_in_background`), never as foreground
> Bash.** The agent harness **blocks foreground `sleep`**, so the `while :; …
> sleep 30; done` shape this skill used to prescribe errors out immediately, and
> chaining shorter sleeps is blocked too. Wrap each poll as a bounded `for` loop
> that `exit 0`s on `success` and `exit 1`s on `failed|canceled`, and emit one
> self-describing line (`MAIN(1736) SUCCESS`) so the notification stands alone.
> Sleeping *inside* a Monitor/background command is fine. When you overlap the
> gates (main(N) and the pushed MR(N+1)), prefer **one combined poller** that
> exits on `BOTH_GREEN` or either terminal state over two background tasks —
> long-lived pollers have been silently killed by the harness mid-flight, and
> fewer of them means less to lose. If one vanishes, re-query the API live rather
> than trusting its last printed line.
>
> **Do not add a per-iteration status echo when you instantiate these loops
> for Monitor — the templates above are deliberately silent while waiting.**
> On 2026-09-09, landing !2442–!2445 produced 150+ near-duplicate
> `poll N: status=running` notifications — one per conversation turn — because
> the agent added `echo "poll $i: ...$ST"` before the `case` statement in every
> Monitor script it wrote, which is *not* in the templates above. The templates
> only `echo` at the terminal branches (`success` / `failed`/`canceled`) or on
> final timeout; the `*)` branch is a bare `sleep 30` with no output. Copy that
> shape exactly. If mid-wait visibility is genuinely useful for a long pipeline,
> gate a heartbeat behind a modulus (`[ $((i % 10)) -eq 0 ] && echo "..."`, i.e.
> once per ~5 min) — never an unconditional echo every 30s.
>
> **Do not manufacture filler tool calls while a Monitor task is pending.**
> A bare placeholder call (e.g. `Bash({command: "true"})`) issued once per turn
> while waiting for a notification produces a new conversation turn with zero
> information and no gating delay between calls — this is what actually
> multiplied the 150+ notifications above into a much larger number of wasted
> turns. Once a Monitor poll is running, stop calling tools until its
> notification arrives; do not loop on a no-op to "do something" between events.

When the post-merge main pipeline goes red, apply the **same triage as the MR-ref
poll** (below): if it is a known e2e flake, retry that one job once and keep
polling *this main pipeline*; anything else — including a `ref: main`-only gate
like `security:osv` — is a **hard stop**. Do NOT push or merge the next MR. Report
which merge's main pipeline failed and which job, so the user can decide whether to
revert it or fix forward. A red `ref: main`-only gate that predates the batch (an
externally-published advisory, a pre-existing main failure) is still a stop: the
batch cannot certify a green main on top of it, and stacking more merges only
buries the signal. Confirm whether the last-good main *before* the batch was green
(Step 0 should have recorded this) so you can tell the user whether the batch
caused the red or merely inherited it.

Cap the poll (e.g. 120 iterations × 30s = 60 min) and stop with a clear message
rather than looping forever if CI hangs. Terminal-failure states (`failed`,
`canceled`) stop the whole run — do not merge a red pipeline, and do not silently
wait through a crash.

**First, rule out a zero-job pipeline — a `failed` with no jobs never tested
anything.** Before reading any trace, check whether the pipeline actually ran.
A pipeline that reports `failed` with `jobs: 0`, `started_at: null`, and
`finished_at == created_at` (instant) **failed at creation** — it is not a code
failure, and treating it as one will halt a run over nothing:

```bash
glab api "projects/:id/pipelines/$PID" \
  | python3 -c "import sys,json;d=json.load(sys.stdin);print('status',d['status'],'| started',d['started_at'],'| yaml_errors',d['yaml_errors'])"
glab api "projects/:id/pipelines/$PID/jobs?per_page=100" \
  | python3 -c "import sys,json;print('jobs:',len(json.load(sys.stdin)))"
```

With `jobs: 0` and `yaml_errors: null`, the cause is capacity, not code. Confirm
it by asking GitLab to create one more pipeline — the API returns the real reason
where the pipeline record does not:

```bash
glab ci run -b main
# 400 {message: {base: [Project exceeded the allowed number of jobs in active pipelines. Retry later.]}}
```

**This is the failure mode a fast batch creates for itself.** Each main pipeline
here is 82–91 jobs, and the project has a cap on jobs across *active* pipelines.
On 2026-08-23 eight merges in ~90 seconds put four consecutive `ref: main`
pipelines over that cap; all four showed `failed` in the pipeline list while
never running a single job, so **the merged tip was never actually tested** — the
red was pure capacity, and the genuine verdict on main was simply unknown. Two
consequences for this skill:

- **Pace the merges.** The one-merge-at-a-time rule already spaces them out
  naturally; do not batch-merge to "catch up" after a slow stretch. If the
  post-merge poll reports `none` or a zero-job `failed`, treat it as *capacity
  backpressure* — wait for the active pipelines to drain, then re-trigger.
- **Re-trigger, don't conclude.** A zero-job failure is never evidence about the
  code. Wait for capacity, run `glab ci run -b main` against the current tip, and
  gate on *that* pipeline. Only a pipeline that actually ran jobs can certify main
  green or red.

**Then, if the pipeline did run jobs, triage the failing job — a known
flake is retried once, not a stop.** A freshly-pushed branch re-runs the full suite,
which includes the flaky `web:e2e` specs (`task-collaboration.spec.ts` `?task=`
deep-link, `board-space-pan.spec.ts`, `schedule` dep-milestone row — see the
`feedback_flaky_e2e_*` memories). Pull the failed jobs and read the trace:

```bash
PID=<pipeline id for $SHA>
glab api "projects/:id/pipelines/$PID/jobs?per_page=100" \
  | python3 -c "import sys,json;[print(j['status'],j['name'],j['id']) for j in json.load(sys.stdin) if j['status']=='failed' and not j['allow_failure']]"
glab api "projects/:id/jobs/<job-id>/trace" | grep -iE "failed|✘|\.spec\.ts|Error:" | tail -40
```

- If the only failures are **known-flaky e2e specs** (assertion on a deep-link
  URL / pan / timing race, hundreds passed, unrelated to this MR's diff), retry
  that job **once** and keep polling the same pipeline:
  `glab api -X POST "projects/:id/jobs/<job-id>/retry"`. If the retry also fails,
  treat it as a real stop.
- If the failure is a **real test/lint/type/build error**, or touches this MR's
  own changed surface, stop the run and hand it to the user — the update onto the
  MRs already landed this batch may have introduced a genuine semantic conflict
  (exactly the stale-base class this skill exists to catch).

Never blanket-retry a red pipeline to make it green — retry only a job you have
positively identified as a known flake.

Rules for Phase B:

- **Merges are serial; the next update+push may overlap.** Serializing the
  *merges* is the fix — never merge two MRs concurrently. But **updating and
  pushing the next MR (and letting its MR pipeline run) while the current merge's
  `ref: main` pipeline is still going is not only allowed, it is the intended
  optimization**: a push lands nothing on main, so it cannot make main red — only
  a merge can. Kick off MR N+1's update+push against the just-fetched
  `origin/main` (the exact sha the main pipeline is testing) as soon as MR N is
  merged, so its pipeline runs in parallel with the main(N) pipeline instead of
  after it. This roughly halves the batch wall-clock (each MR then waits on
  `max(main(N), MR(N+1))` instead of `main(N) + MR(N+1)` in series). If main(N)
  turns red, you simply do **not** merge the already-pushed N+1 — its push was
  free CI, nothing landed. The merge gate below is what stays strict.
- **Never merge N+1 until BOTH gates are green.** Before `glab mr merge <N+1>`,
  confirm (a) MR N+1's own freshly-pushed pipeline is `success` for its exact sha, AND
  (b) the previous merge's `ref: main` pipeline is `success`. Overlapping the
  *pushes* is safe; overlapping the *merge* past a not-yet-green main is the
  bug this skill exists to prevent. So the next update+push may fire early, but
  the next merge still blocks on the prior main pipeline.
- **Poll to green, then merge** — do not fire `--when-pipeline-succeeds` across
  the whole batch at once. Batch MWPS races each other and reintroduces exactly
  the parallel-merge problem this skill removes (and the known glab batch-merge
  MWPS gotcha). One MR's pipeline must be confirmed green before its merge, and
  the prior merge's main pipeline green before that merge — but the next MR's
  update+push may already be in flight (see the overlap rule above).
- **Gate on the post-merge `ref: main` pipeline after EVERY merge — at most one
  merge may land on a red main.** The MR-ref pipeline being green does not prove
  the merge commit on main is green: `ref: main`-only jobs (`security:osv`,
  `boundary:check`, CodeQL mirror), aggregate/ratchet gates that overflow only when
  combined, and externally-published advisories all surface *only* on the main
  pipeline the merge triggers. After `glab mr merge`, fetch main, capture the new
  `origin/main` sha, and poll `pipelines?ref=main` for that exact sha to reach
  `success` before you *merge* the next MR (the next update+push may overlap this
  wait — see the overlap rule above). A `failed`/`canceled` main
  pipeline is a **hard stop for the whole run** (same flake-triage exception as the
  MR-ref poll). This is the guard whose absence let seven MRs land on a main that
  went red on the first merge — the entire point of the skill is a green main, and
  only the main pipeline proves it.
- **Merge, don't rebase — and skip the update entirely when it is a no-op.**
  `merge_method` is `merge`, so a merge produces exactly the tree GitLab will land
  and exactly the tree Phase A validated, resolves once instead of once per commit,
  and needs no force-push. Rebase only on request and only after
  `git log --merges origin/main..origin/$BR` comes back empty. Check
  `git merge-base --is-ancestor origin/main "$BR"` first: if the branch already
  contains main, do nothing — pushing creates no pipeline and the poll would hang.
- **Never `--force-with-lease="$BR:<sha>"`; use the bare form after verifying the
  sha by hand.** On git 2.50.1 the explicit `<shortref>:<sha>` form silently drops
  the lease and degrades to a non-forced push that is then rejected — no "stale
  info" message, and inconsistent enough to work for 7 branches and reject the 8th.
  It fails closed, not safe. Never plain `--force`.
- **Drive the branch where it actually lives.** If the source branch is checked
  out in a worktree, `glab mr checkout` fails (git 128) and dumps you on the
  wrong branch — resolve `$WT` from `git worktree list` and run every git command
  with `git -C "$WT"`. Verify `$WT` is clean before updating so you never clobber
  a parallel session's uncommitted work.
- **Poll the exact pushed sha, by MR ref.** Capture `SHA=$(git rev-parse HEAD)`
  before the merge and poll `pipelines?ref=refs/merge-requests/<iid>/head`,
  matching that full sha. The `?sha=<short>` filter returns `[]` (needs the full
  40-char sha) and loops forever; `head_pipeline` goes stale after a force-push.
  Treat `failed`/`canceled` as a hard stop and `none` (pipeline not yet created)
  as keep-waiting.
- **A merge conflict in Phase B stops the run**, unless the generated-file-only
  rule applies (conflicted paths limited to `docs/api/openapi.json` and
  `packages/website/docs-declaration-baseline.txt`; regenerate, see Phase B). Phase A combined the *original*
  branch tips; a Phase B merge can still conflict once an earlier MR from this
  batch has actually landed. That is a real semantic conflict — hand it to the
  user, do not guess a resolution. Two shapes recur and are worth naming when you
  report: a defaults object where main and the MR changed **adjacent lines with
  disjoint keys** (taking either side whole silently reverts a shipped feature or
  nullifies the MR — the correct resolution keeps both), and a doc table where
  main *enriched* rows the MR also extended (neither side is a superset).
- **After any update to a branch touching `packages/api/src/`, re-run
  `bash scripts/export-openapi.sh` and confirm `docs/api/openapi.json` comes back
  unchanged.** That is what proves the auto-merge of the generated schema was
  semantically right and not merely textually clean.
- **Re-run the aggregate gate suite (Step 2 commands) on the updated branch
  before pushing** if the batch had 🔴s that were fixed mid-run, or if more than
  a few minutes passed and other MRs may have landed on main from another
  session. Cheap insurance against a moved baseline.

---

## Step 3b — Clean up landed worktrees

Each merged MR's source branch is very often a `scripts/wt`-managed worktree — that is
the default parallel-work pattern this project uses (see Step 3's `$WT` resolution).
Once an MR merges, GitLab deletes its remote branch
(`remove_source_branch_after_merge`), and the local worktree is left behind on a dead
branch — pure debris. Left alone across repeated `/mass_merge` runs these pile up
silently, and CLAUDE.md's `wt` workflow caps active worktrees at 10 — a batch that never
cleans up after itself is the surest way to hit that ceiling mid-sprint. This step was
missing from the original skill and was only caught because the user asked for it
after a run left four dead worktrees behind (2026-09-13).

**Run this immediately after each MR merges, not batched at the end** — cheap, and it
means a run that stops partway through (a later 🔴, a red main pipeline) still cleans
up everything it actually landed rather than leaving the whole batch's worktrees for a
final step that never runs:

```bash
scripts/wt remove <issue-number>
```

`wt remove` is safe to call unconditionally on every merged MR's issue number: it is a
no-op (with a clear message) if the branch was never a worktree (checked out via
`glab mr checkout` instead — see Step 3's `$WT` resolution), and it will not remove a
worktree that still has unpushed or uncommitted work — which cannot be true here since
the branch was just merged from a pushed, clean state.

**Do not remove a worktree for an MR that did not merge.** A 🔴-blocked or still-open
MR's worktree holds live work — leave it for its owner to fix and re-run.

---

## Step 4 — Report

Emit a final summary:

```
Mass merge of !123 !124 !125 → main

  ✅ !123  merged   (merged main in, pipeline #NNN green, worktree removed)
  ✅ !124  merged   (already up to date, reused pipeline #NNN, worktree removed)
  🔴 !125  BLOCKED  — lint:design-system-v2: +3 hex literals over ratchet
                      once stacked on !123/!124. Fix on the branch:
                      replace #1f2937 with the `surface-raised` token, then
                      re-run /mass_merge !125. Worktree left in place.

Landed 2 of 3. main pipeline: <URL of latest main pipeline — confirm green>.
```

Confirm the post-merge main pipeline is green after *every* merge, not just at the
end (see the Phase B post-merge gate) — that is the whole point of the skill. If it
is red despite Phase A being clean, a gate exists that Phase A does not reproduce
(a `ref: main`-only job, or an externally-published advisory): stop, report which
job failed and whether the pre-batch main was already green, and — if it is a gate
Phase A *could* reproduce — add it to the Step 2 suite so the next run catches it
before merging rather than after.

---

## Rules

- **User-invoked only.** Never run Phase B as part of unattended agent work.
- **Clean tree, no parallel in-flight work** before starting — it flips checkouts
  and force-pushes branches. Use a dedicated worktree if other sessions are live.
- **Only the contiguous safe prefix lands.** A 🔴 stops the run; do not reorder
  to land later MRs.
- **Bring every MR up to the latest main immediately before pushing** — this is
  the CLAUDE.md batched-MR rule, enforced automatically. **Do it with
  `git merge --no-edit origin/main`, not a rebase**: `merge_method` is `merge`, so
  the merge yields the exact tree GitLab lands and Phase A validated, resolves once
  instead of once per replayed commit, and needs no force-push. Rebase only on
  request, and never on a branch where `git log --merges origin/main..origin/$BR`
  is non-empty — those conflict spuriously. Skip the update entirely when
  `git merge-base --is-ancestor origin/main "$BR"` already holds.
- **Poll-to-green then merge; merges serial, next update+push may overlap.** No
  batch MWPS, no parallel *merges*. But the next MR's update+push (and its MR
  pipeline) may run in parallel with the current merge's main pipeline — a push
  lands nothing on main, so it can't turn main red; only the merge can. Merge N+1
  only once **both** MR(N+1)'s pipeline and the main(N) pipeline are green.
- **Gate on the `ref: main` pipeline after every merge — at most one merge lands
  on a red main.** The MR-ref pipeline proves the branch against its old base, not
  the merge commit on main; `ref: main`-only jobs (`security:osv`, `boundary:check`,
  CodeQL), combined-tree ratchet overflows, and fresh advisories show up only on
  the main pipeline. Poll it for the new `origin/main` sha to `success` before
  *merging* the next MR (the next push may already be in flight); the first red
  main pipeline is a hard stop for the whole run.
- **Poll the exact pushed full sha by MR ref** — never the `?sha=<short>` filter
  (returns `[]`, loops forever) and never `head_pipeline` (stale after a
  force-push). Cap the wait so CI hangs don't loop forever.
- **Triage a `failed` before stopping.** A freshly-pushed branch re-runs the flaky
  `web:e2e` specs. If the only failures are known flakes (see `feedback_flaky_e2e_*`
  memories) and hundreds passed, retry that job once and keep polling. A real
  test/type/lint/build failure — or one on this MR's own diff — is a hard stop.
  Never blanket-retry to force green.
- **Drive worktree-held branches with `git -C "$WT"`** — `glab mr checkout` fails
  (git 128) on a branch already checked out in a worktree and silently leaves you
  on the wrong branch. The batch's own branches being in worktrees is expected.
- *(allowed by the pre-bash-deny hook only in the main session after the user typed `/mass_merge`)* **Push updated branches with `--no-verify`** — Phase A already ran the full gate
  suite on the combined tree; the pre-push hook is redundant latency here and is
  what stalls on an askpass credential prompt.
- **Never `--force`. If a rebase forced you into a lease, use the BARE
  `--force-with-lease`** after asserting `git rev-parse origin/$BR` by hand. The
  explicit `--force-with-lease="$BR:<sha>"` form this skill used to prescribe
  silently drops the lease on git 2.50.1 and degrades to a non-forced push that is
  then rejected — it fails closed, with no "stale info" tell, and inconsistently.
- **Poll under `Monitor` or `run_in_background`, never foreground.** The harness
  blocks foreground `sleep`, so a `while :; … sleep 30; done` poll errors out
  immediately and chaining shorter sleeps is blocked too. Use a bounded `for` loop
  that exits 0 on `success` and 1 on `failed|canceled`, and print one
  self-describing line. Prefer one combined poller for the overlapped gates —
  long-lived pollers get killed mid-flight, and on recovery you re-query the API
  live rather than trusting a dead poller's last line.
- **Poll output stays silent except at transitions — never echo every tick, and
  never fill the wait with placeholder tool calls.** The poll templates in
  Step 3 emit nothing during `sleep 30`; they only `echo` at `success`,
  `failed`/`canceled`, or final timeout. Adding an unconditional per-iteration
  echo (or a `heartbeat` — gate one behind `i % 10` if you want mid-wait
  visibility) turned a 4-MR landing into 150+ near-duplicate `status=running`
  notifications on 2026-09-09. Compounding that, issuing a filler tool call
  (e.g. a bare `Bash true`) once per conversation turn while a Monitor task is
  pending multiplies those notifications into many more wasted turns — once a
  poll is running, wait for its notification and call nothing in between.
- **Match `source == 'push'` in the `ref=main` poll, not the sha alone.** A
  scheduled nightly can be running on the identical merge sha; `m[0]` then picks
  the nightly and either waits on it or reds the batch over a fuzz/k6 job that has
  nothing to do with the merge. **Do not carry that filter to the MR-ref poll** —
  pipelines there are `source: merge_request_event`, so it would match nothing and
  hang the full 60 minutes.
- **Run `vitest`/`pytest` on the stacked tree in Phase A** when the batch touches
  `packages/web/src` / `packages/api/src`. The gate scripts never do, so a
  registry-vs-coverage-test conflict passes simulation and detonates mid-batch.
  Playwright e2e stays the residual risk Phase A cannot certify — budget triage
  time for it instead of reading a red `web:e2e` as an uncomposable batch.
- **Never resolve a merge/rebase conflict by guessing** — stop and hand it back, unless the generated-file-only rule applies (conflicted paths limited to `docs/api/openapi.json` and `packages/website/docs-declaration-baseline.txt`), which is regenerated rather than guessed.
- **A zero-job `failed` pipeline is capacity, not code — never conclude from it.**
  `jobs: 0` + `started_at: null` + instant finish + `yaml_errors: null` means the
  pipeline failed at *creation*, most often "Project exceeded the allowed number
  of jobs in active pipelines" (each main pipeline here is 82–91 jobs). It tested
  nothing. Wait for the active pipelines to drain, re-trigger with
  `glab ci run -b main`, and gate on the pipeline that actually runs jobs. Merging
  fast is what causes this, so never batch-merge to catch up.
- **Step 0's validation is a snapshot, not a lock — re-verify before every act.**
  Another session (or a human) can merge the batch mid-run; on 2026-08-23 eight
  MRs were landed by a competing session during Phase A, bypassing every Phase B
  safeguard. Re-read `glab mr view <iid>` state immediately before updating and
  again before merging; if it is no longer `opened`, skip it and re-plan. If a
  competing session lands part of the batch, stop and report — the simulation is
  void, because its base no longer exists.
- **Run Phase A in a dedicated worktree, never the shared main checkout.** Another
  session's `git checkout main` silently yanks the sim branch (gates then pass
  against the wrong tree), and `make pre-push` runs `wt prune`, which deletes
  other sessions' worktrees. Symlink `.venv` and both `node_modules` into the
  worktree — a bare `git worktree add` does not, and the toolchain dies without them.
- **Restore the user's original branch** (Step 0) when the run ends, on success
  or failure.
- **Remove each MR's worktree (`scripts/wt remove <issue>`) right after it merges,
  not batched at the end.** A merged branch's worktree is immediately debris —
  GitLab deletes the remote branch on merge, and the local worktree just sits on
  a dead ref. Skipping this is how worktrees pile up across repeated batches and
  hit the 10-worktree WIP cap. Never remove a worktree for an MR that is still
  open or 🔴-blocked — that one holds live, unmerged work.
- If merged-results pipelines / merge trains get enabled in the project, tell the
  user this skill is now mostly redundant with the server doing it.
