---
name: kaizen
model: sonnet
description: Audit the TruePPM development harness (CI, agent gates, pre-push, MR flow) for friction and propose a small, ranked list of speed wins. Distinct from /pre-release (which audits the codebase) — kaizen audits the *process*. Run on demand or as the pre-flight step of /pre-release full.
argument-hint: "[--silent | --no-file]"
---

# Kaizen — Continuous Harness Improvement

You are running a kaizen review of the TruePPM **development harness** — the agent gate chain, CI pipeline, `make pre-push` gates, MR flow, and the rules in `~/.claude/CLAUDE.md` and `CLAUDE.md` that govern how change moves from idea to shipped commit.

**Scope discipline.** Kaizen audits the *process*, not the *codebase*. Findings about insecure code, slow endpoints, missing tests, or stale docs belong in `/pre-release` and the day-to-day agents. Findings here are limited to:

- Agent gate mandates that are routinely skipped (signal: the rule is ceremonial)
- Agent gate mandates that catch nothing in practice — **measured, not guessed** (signal 1g: the rule is redundant)
- Gates whose findings are rule-shaped enough to belong in CI instead of an agent read
- CI jobs whose duration dominates pipeline time
- `make pre-push` jobs that have crept past their budget
- MR cycle-time anomalies (retries, long sit times, frequent rebases)
- Flow-metric drift: WIP above the documented cap, worktrees aging without a push
- Documentation drift between `~/.claude/CLAUDE.md` rules and actual workflow
- A stated policy that practice has abandoned — including one kaizen itself declared
- Missing escape hatches (rules that have no documented "skip" path for low-risk changes)
- Stale process-validation loops: a calibration or review ledger that has gone unwritten for a full cycle

If a finding does not fit one of those buckets, drop it. Kaizen with a wide aperture becomes a whack-a-mole loop and stops being useful.

## When to run

- **Standalone**, ad-hoc, when you sense the dev loop is getting heavier
- **Standalone**, on a monthly cadence
- **Automatically**, as Step 0.7 of `/pre-release full` (release time is a natural reflection point — but kaizen findings target the *next* cycle, not the current release)

Do **not** run kaizen inside the iterative "fix findings, re-audit" loop that `/pre-release` already avoids. Kaizen is one pass per invocation.

---

## Arguments

- `--silent` — gather and report only; do not offer to file issues. Useful when invoked from `/pre-release`.
- `--no-file` — same as `--silent` for the issue-creation step but still output the full report.

Default: full report + offer to file issues.

---

## Step 0 — Determine target milestone

Kaizen findings target the **next open minor milestone** (not the current working release). The current release is already in motion; harness improvements landing late in a release cycle add risk without benefit.

```bash
glab api "projects/trueppm%2Ftrueppm/milestones?state=active" 2>/dev/null \
  | python3 -c "import json,sys; ms=json.load(sys.stdin); print('\n'.join(m['title'] for m in sorted(ms, key=lambda m: [int(x) for x in m['title'].split('.') if x.isdigit()] or [0])))"
```

Pick the smallest open minor milestone strictly greater than the current working release. Export as `$KAIZEN_MILESTONE`. If there is no next minor open, ask the user where to file findings.

---

## Step 1 — Gather signals

Run these queries in parallel. Do not interpret yet — collect data first, reason later.

### 1a. MR cycle-time signals (last 30 merged MRs)

```bash
glab mr list -R trueppm/trueppm -M -P 30 -F json 2>/dev/null \
  | python3 -c "
import json, sys
from datetime import datetime
mrs = json.load(sys.stdin)
for mr in mrs:
    created = datetime.fromisoformat(mr['created_at'].replace('Z','+00:00'))
    merged  = datetime.fromisoformat(mr['merged_at'].replace('Z','+00:00')) if mr.get('merged_at') else None
    if not merged: continue
    hours = (merged - created).total_seconds() / 3600
    print(f\"!{mr['iid']:>4} {hours:>6.1f}h  {mr['title'][:80]}\")
"
```

Flag any MR > 48 hours from open to merge. Most TruePPM MRs are solo-author with no review wait, so a long sit time means pipeline retries or a stuck check.

### 1b. CI wall-clock — run time, the stage tail, and variance (last ~20 pipelines on main)

Wall-clock is set by the **critical path** (the longest chain of `needs`-gated
stages), not by the sum of job durations. Three traps make naïve "top 3 longest
jobs" reads wrong; profile against all three:

**Trap 1 — queue contention masquerading as slowness.** `updated_at - created_at`
includes time a pipeline sat waiting for a free runner. Batch-merge pileups (many
pipelines launched in the same second) produce 20–49 min outliers that are *pure
queue*, not work. Use GitLab's own `duration` field (active run time) and discard
the congestion outliers before reasoning about the trend.

```bash
# Pull run-time (duration) for the last 20 successful main pipelines — the clean signal.
glab api "projects/trueppm%2Ftrueppm/pipelines?ref=main&status=success&per_page=20" 2>/dev/null \
  | python3 -c "
import json, sys, subprocess
for p in json.load(sys.stdin):
    d = json.loads(subprocess.check_output(['glab','api',f\"projects/trueppm%2Ftrueppm/pipelines/{p['id']}\"]))
    print(f\"{p['iid']:>6}  {(d.get('duration') or 0)/60:>5.1f} min  {d['created_at'][:16]}\")
"
```

Read the **distribution**, not one number: floor (best case), median, and tail.
A creep from "5 to 7 min" is usually floor→median→tail of a noisy band, not one
heavy job that landed — say so explicitly rather than hunting for a culprit that
isn't there.

**Trap 2 — the tail job is not the longest job.** The last job to *finish* in the
critical stage sets the wall-clock, even if a parallel job ran longer. Reconstruct
the stage timeline from `started_at`/`finished_at` and find what ends last:

```bash
glab api "projects/trueppm%2Ftrueppm/pipelines/<id>/jobs?per_page=100" 2>/dev/null \
  | python3 -c "
import json, sys
from datetime import datetime
def t(x): return datetime.fromisoformat(x.replace('Z','+00:00')) if x else None
jobs=[j for j in json.load(sys.stdin) if j.get('started_at') and j.get('finished_at')]
t0=min(t(j['started_at']) for j in jobs)
jobs.sort(key=lambda j:-(t(j['finished_at'])-t0).total_seconds())
for j in jobs[:6]:
    print(f\"ends {(t(j['finished_at'])-t0).total_seconds():>5.0f}s  {j['duration'] or 0:>5.0f}s  {j['stage']:<10} {j['name']}\")
"
```

**Trap 3 — variance, not mean, is the fixable friction.** A job whose run-to-run
duration swings by >~30s (e.g. 34s→113s) is a tail-variance problem even if its
median is modest. The usual root cause is a **network fetch on the hot path** — a
live registry / remote-config pull inside a job whose engine is otherwise pinned.
The fix pattern is to **vendor/pin it offline** (as `.semgrep/` did for the SAST
rule packs in #1639): pin the input into the repo, drop the network from the job.
This both kills the variance and closes a reproducibility hole (a remote change
failing an otherwise-green MR). This matches the repo's existing ethos — pinned
image digests, `uv.lock`, cargo-deny `deny.toml`.

Flag: any job consistently > 5 min; the **top 3** duration leaders; the **stage
tail** even if it's not a duration leader; and any job with a **>30s run-to-run
swing**. These are the levers.

### 1c. Override and skip signals (last 50 commits + recent MR descriptions)

```bash
git log origin/main -50 --pretty=format:'%h %s%n%b' \
  | grep -iE 'skip (the )?(architect|voc|ux[- ]design|ux[- ]review|security[- ]review|regression[- ]check|migration[- ]check|perf[- ]check|rbac[- ]check|broadcast[- ]check|changelog)' \
  || echo "(none)"
```

Also check the last 20 merged MR descriptions for "skipped X inline" patterns:

```bash
glab mr list -R trueppm/trueppm -M -P 20 -F json 2>/dev/null \
  | python3 -c "
import json, sys
for mr in json.load(sys.stdin):
    desc = (mr.get('description') or '')
    if 'skip' in desc.lower() and any(g in desc.lower() for g in ['architect','voc','ux-design','ux-review','security-review','regression-check']):
        print(f\"!{mr['iid']}: {mr['title'][:80]}\")
"
```

A gate that is skipped in > 20% of MRs in its applicable scope is **ceremonial** and should either become opt-in or have a clearer fast-path exemption.

### 1d. `make pre-push` runtime

```bash
# If a pre-push timing log exists:
test -f .git/hooks/pre-push.log && tail -20 .git/hooks/pre-push.log

# Otherwise time the current run if the user agrees:
# (do not auto-run — pre-push touches the working tree)
```

Budget: under 60 seconds. Anything past that erodes the "always run it" muscle.

### 1e. Mandate vs reality

For each "always use the X agent" rule in `~/.claude/CLAUDE.md`, look for evidence of recent invocation in conversation history. If a rule names a mandatory agent that you cannot find evidence of being invoked in the last N MRs that should have triggered it, that's a **silent skip** — either the rule is dead, the agent is too heavy to bother with, or the user has built an unwritten workaround. All three are friction.

(This step is heuristic — you will not have full history. Note the limitation in the report.)

### 1f. Documentation drift

Diff `~/.claude/CLAUDE.md`, `CLAUDE.md` and `.claude/rules/*.md` against actual recent practice surfaced in 1c–1e. Flag any mandate that practice has clearly abandoned.

The harness's own text degrades too. Before using it, verify every issue-number claim in `CLAUDE.md` and `.claude/rules/*.md` against the tracker's current state, and every root cause recalled from memory against the job logs. A claim you could not verify is reported as unverified, not as fact.

### 1g. Gate yield — find-rate, not just skip-rate

1c measures how often a gate is **skipped**. This measures how often a gate that ran
**found anything**. The two catch opposite failure modes, and only this one catches the
worse of the pair: a gate that runs on every applicable MR, always reports clean, and
therefore looks maximally compliant while contributing nothing. Skip-rate is blind to it
by construction — the gate is never skipped.

The `/mr` skill emits a machine-readable `## Gates` section (one `- gate: <name> — <N>
findings` bullet per gate run; the regex below still accepts an unbulleted line, because 8 of 45 MRs were written that way before the template was pinned, #4118). Parse it across recent MRs:

```bash
glab mr list -R trueppm/trueppm -M -P 50 -F json 2>/dev/null \
  | python3 -c "
import json, os, re, sys
from collections import defaultdict
audit = '.claude/audit-yield.md'  # /pre-release Step 3.5, same line format
runs = json.load(sys.stdin) + ([{'description': open(audit).read()}] if os.path.exists(audit) else [])
stats = defaultdict(lambda: {'ran': 0, 'found': 0, 'findings': 0, 'na': 0, 'skipped': 0, 'inc': 0})
for mr in runs:
    for name, outcome in re.findall(r'^\s*(?:[-*]\s*)?gate:\s*([a-zA-Z0-9_/-]+)\s+[—-]\s*(.+)$',
                                    mr.get('description') or '', re.M):
        o = outcome.strip().lower()
        if name == 'completeness-check' and 'round 2' in o:
            name = 'completeness-check:r2'
        s = stats[name]
        if o.startswith('n/a'):     s['na'] += 1
        elif o.startswith('skip'):  s['skipped'] += 1
        elif o.startswith('incomplete') or 'budget-stopped' in o: s['inc'] += 1
        else:
            n = int(m.group(1)) if (m := re.match(r'(\d+)', o)) else 0
            s['ran'] += 1; s['findings'] += n; s['found'] += 1 if n else 0
print(f\"{'gate':<24}{'ran':>5}{'found>0':>9}{'yield':>8}{'total':>7}{'n/a':>6}{'skip':>6}{'inc':>6}\")
for name, s in sorted(stats.items(), key=lambda kv: -kv[1]['ran']):
    y = f\"{100*s['found']/s['ran']:.0f}%\" if s['ran'] else '—'
    print(f\"{name:<24}{s['ran']:>5}{s['found']:>9}{y:>8}{s['findings']:>7}{s['na']:>6}{s['skipped']:>6}{s['inc']:>6}\")
"
```

An `incomplete` line (a gate stopped at its budget) is not a run: it counts under `inc` and
never as a zero-finding run.

`regression-check` is the full read, run only where
`.claude/skills/regression-check/SKILL.md` § When the full read runs says; the
`regression-check/stale-mocks` row is the mechanical check on the other branches. Judge them
apart, and do not read the full gate's lower run count as skipping.

Rows named `audit/<agent>` are `/pre-release` agents, read from `.claude/audit-yield.md`. The
thresholds below do not apply to them; report them against the prune rule in
`.claude/skills/pre-release/SKILL.md` § Step 3.5 (four complete runs, maintainer decides).

Read it against these thresholds, applied only to gates with **≥ 10 runs** (below that
the sample says nothing and the correct finding is "not enough data yet"):

- **0% yield over ≥ 10 runs** → strong fast-path candidate. The gate has never changed an
  MR. Propose a fast-path row that exempts the change class it keeps clearing, not
  deletion of the gate — the goal is narrowing scope to where it still bites.
- **< 10% yield** → candidate for demotion to opt-in, or for folding into a neighboring
  gate that already reads the same diff.
- **High yield (> 50%)** → the opposite finding, and worth stating explicitly in the
  report: this gate is load-bearing, and any proposal to trim it elsewhere should be
  resisted. Kaizen exists to remove friction, not protection.
- **High yield *and* rule-shaped findings** → see the CI-migration test in Step 2.

Two `completeness-check` readings go beyond yield (see that skill's § Recording it):

- **`completeness-check:r2`** is the conditional round-2 full audit. Its `total` counts
  only what round 1 missed, so its yield is the direct measure of whether the second
  pass earns its agent. Near-0% over ≥ 10 runs → tighten its trigger; also read the
  `overlap k/N` notes — consistently high overlap means the two audits converge and
  round 2 adds little.
- **The `causes:` tally** answers whether upstream requirement clarification would pay.
  Sum the tags across both rounds. If `requirement-unclear` is a real share of findings,
  propose an acceptance-criteria check in `/wave` Step 2; if it stays near zero, the
  findings are discovered by reading the code, and no up-front question would have
  prevented them.

**Caveats to state in the report, every time:**

- The ledger is self-reported by the agent that ran the gate. It is honest-effort data,
  not instrumentation, and it cannot detect a gate whose findings were real but recorded
  as 0.
- Yield is only meaningful within a gate's applicable scope. A gate correctly marked
  `n/a` on most MRs is not low-yield; those runs are excluded above by design.
- A 0%-yield gate may be doing its job as a **deterrent** — the code was written
  correctly *because* the author knew the gate would run. This is not measurable here,
  and it is a reason to narrow scope rather than delete.

If most MRs have no `## Gates` section, that is itself the finding — report the adoption
gap and stop, rather than drawing conclusions from a handful of MRs.

**Hook misses.** A `## Cost of this MR` record whose footer carries `- Posted by: sweep (host <id>).`
was posted by `post-mr-cost.py --sweep`, not by the PostToolUse hook (#5352): count them to see how
often the hook missed: `scripts/mr-cost-means.py` prints it as `N of M MRs with a record got it from the sweep (hook missed)`. The scheduled `cost-record-gaps` job lists MRs (open, merged or closed) older than 2 hours that still have none.

**Cost beside yield.** The same `## Gates` section carries the cost-ledger lines
(`subagent-tokens:`, `orchestrator-tokens:`, `est-cost-usd:`, or the single marker
`cost-ledger: off`; `docs/harness/cost-ledger.md`). The yield parser above ignores them (it
matches `gate:` lines only). The lines are read with `scripts/lib/ledger_lines.py`, never a
second regex, and the whole report is one tested script. **Per-MR cost does not come from
`## Gates`**: its `est-cost-usd:` and `orchestrator-tokens:` are go-ahead snapshots whose
orchestrator share overlaps every other MR of the same wave (and a legacy `Window end:`-only
record is cumulative from the session start), so a mean of them is inflated and later MRs in a
session look the most expensive. The script instead sums each MR's non-overlapping
`## Cost of this MR` records (`Window: S to U`), read from the MR notes with `cost-table.py`'s
parser; `subagent-tokens:` (per-branch) still comes from the description.

```bash
glab mr list -R trueppm/trueppm -M -P 50 -F json 2>/dev/null \
  | python3 scripts/mr-cost-means.py --project trueppm/trueppm
```

- MR notes are untrusted: the script parses them with fixed regexes, reads only notes by the
  token's own user or the MR's author (so a different maintainer running /kaizen still reads the
  hook's records), and echoes none of the text. It makes one notes read per live MR, whether or
  not its description carries cost lines (the hook posts records regardless), at most 100.
- An MR is **excluded** if it has no records, a record that did not parse, any legacy
  (`Window end:`-only) record (even beside windowed ones: the sum would be partial), a duplicate
  record number or an identical window, record numbers that are not exactly 1..n, a note by
  anyone else (neither the token user nor the MR author; never read, so the rest would sum low), a record whose cost is `n/a` or partial (`N+`, a model with no price row: the sum would read low), or unreadable
  notes. Partially overlapping windows are summed (different sessions overlap in time, not tokens). Excluded MRs are left out of the cost mean, never counted as 0; the script
  prints the excluded count and the reasons, plus an accounting line (costed + excluded + not read
  by the 100-MR cap + ledger off = MRs read). Report those, do not repair them.
- An MR with `cost-ledger: off` recorded nothing **by choice**: report the count as
  disabled, never as 0, and draw no cost finding from a window of them.
- A record whose cost reads `n/a` (excluded above) usually means the price table
  aged out (`checked` in `.claude/model-prices.json` is over 90 days old) or a model has no
  row (a family with no priced model reads `n/a`; one with a priced sibling reads `N+`, also
  excluded); re-copy the table from its `source`.
- `orchestrator-tokens:` is session spend over a window that several branches of one wave
  can share, because the `## Gates` lines are `--measure` snapshots: never sum those lines across
  MRs, and never add it to `subagent-tokens:` as an MR's cost. The `## Cost of this MR` records
  are the non-overlapping source; only the snapshots are shared.
- Fewer than 5 MRs with the line is "not enough data yet", the same rule as yield.

### 1h. Flow metrics — WIP level and worktree age

Cycle time (1a) measures MRs that finished. This measures work that hasn't.

```bash
scripts/wt list
```

Read three things:

- **WIP vs the documented cap.** `scripts/wt` documents a cap (default 10, override
  `TRUEPPM_WT_CAP`). If the live count exceeds it, the cap is being routinely overridden
  and the *stated* policy no longer describes practice. Report the gap and the trend
  across runs. Do not propose raising the cap to match reality by default — a cap that
  is redefined whenever it binds is a description, not a limit. Propose it only if the
  user has said the higher number is the real intent.
- **Worktree age without a push.** A worktree several days old with `pushed=no` is
  aged WIP: work that is neither finished nor abandoned, holding a `status::wip` claim
  that blocks anyone else from picking the issue up. List the oldest three.
- **Aging trend.** If median worktree age is climbing run over run, work is being started
  faster than it is being finished — the standard signal to pull the intake rate down
  rather than push throughput up.

### 1i. Process-validation freshness

Some loops in this harness validate the harness itself and are only worth anything if
they actually run. Check that each has been written in the last cycle:

- `.claude/persona-calibration.md` — does it have an entry for the most recent release
  that reached real users? If a release shipped to users and no calibration entry
  followed, the VoC panel is running unchecked against reality. That is a finding, and
  it belongs in the report even though it is not a speed win — an unvalidated model
  steering the backlog costs more than a slow CI job.
- Prior kaizen findings — were the issues filed last run acted on, closed, or silently
  dropped? A kaizen that files issues nobody works is itself ceremony, and kaizen must be
  willing to report that about itself.

---

## Step 2 — Rank by cycle-time impact

For each candidate finding, estimate **minutes saved per MR** if fixed. Order the report by that estimate, not by severity. Speed wins compound — a 2-minute saving across 50 MRs/year is bigger than a 30-minute one-off.

**Two finding classes rank outside the minutes-saved ordering** and go at the top of the
report regardless of their speed impact, because they concern whether the harness is
telling the truth about itself:

- A **stated policy that practice has abandoned** (1f, 1h) — a documented cap, budget, or
  mandate that no longer describes what happens. Costs nothing per MR and undermines
  every other claim the harness makes.
- A **stale process-validation loop** (1i) — a calibration or review ledger that stopped
  being written. An unvalidated model steering decisions is a correctness problem, not a
  speed one.

Both are cheap to fix and are exactly what an outside evaluator finds first.

### The CI-migration test

For every gate finding, ask: **could this gate's checks be a deterministic CI job instead
of an agent read?** A check that is rule-shaped — a grep, an AST query, a schema
comparison, a permission-matrix assertion — is cheaper, faster, and more reliable in the
pipeline than as a judgment call at author time, and it cannot be skipped under deadline
pressure.

Split the gate rather than moving it wholesale. Most gates are a mix: `rbac-check` asking
"does every viewset declare a permission class" is mechanizable; `rbac-check` asking
"is this the *right* role for this action" is not. Propose migrating the mechanical half
into CI and leaving the judgment half as an agent read with a narrower brief. A gate that
loses its mechanical half usually drops far enough in cost to stop being friction at all.

Do not propose this for a gate whose findings are consistently judgment calls — moving
those to CI produces a check that is either trivially satisfiable or constantly wrong,
and the false-positive tax exceeds the gate it replaced.

Cap the report at the **top 5 findings**. Below 5 is fine; above 5 is noise. If the audit surfaces more, list the rest under "Other observations (not ranked)" without proposed fixes.

For each ranked finding, produce:

```
### Finding N: <one-line title>

**Estimated impact**: ~X min/MR saved · applies to ~Y% of MRs
**Signal**: <which Step 1 query surfaced this and what it showed>
**Root cause**: <what makes this slow / ceremonial / redundant>
**Proposed fix**: <concrete change to a specific file or rule>
**Risk of fix**: <what could go wrong, what protection we lose>
**Issue draft**:
  Title: chore(harness): <slug>
  Milestone: $KAIZEN_MILESTONE
  Labels: chore, tooling, dx
  Body: <2-paragraph description suitable for direct glab issue create>
```

---

## Step 3 — Consolidated report

Print this format to the user:

```
## Kaizen Report — <date> — targeting milestone $KAIZEN_MILESTONE

### Inputs reviewed
- Last N merged MRs
- Last M main-branch pipelines
- Last K commit messages and MR descriptions
- `make pre-push` runtime: <Xs> (budget: 60s) <ok|over>
- Gate ledger coverage: <X of N merged MRs carried a `## Gates` section>

### Gate yield (1g)
<the find-rate table; mark any gate with <10 runs as "insufficient data">
<one line naming any gate at 0% over ≥10 runs, and any gate above 50% — the second is
as important to report as the first>
<cost beside yield: MRs with `subagent-tokens:` and with windowed cost records, the excluded count with reasons, the cost-ledger-off count
(disabled, never 0), median tokens and outliers, or "not enough data yet">

### Flow (1a, 1h)
- Median MR cycle time: <Xh> · MRs over 48h: <N>
- WIP: <N>/<cap> active worktrees <ok | over cap by N>
- Oldest unpushed worktree: <branch, age>
- Trend vs last run: <rising | flat | falling | first run>

### Truthfulness findings (unranked — report first)
<stated policies that practice has abandoned; stale validation loops. Empty is a good
result and should be stated as "none" rather than omitted.>

### Top findings (ranked by min/MR saved)
<5 ranked findings as above>

### Other observations
<unranked items, one-liners>

### Recommended next step
<one sentence: "File the top 3 as issues against $KAIZEN_MILESTONE" or "Defer — current cycle is too far along">
```

---

## Step 4 — File issues (skip if `--silent` or `--no-file`)

For each ranked finding the user approves, run:

```bash
glab issue create --repo trueppm/trueppm \
  --milestone "$KAIZEN_MILESTONE" \
  --label "chore,tooling,dx" \
  --title "<finding title>" \
  --description "<finding body, heredoc>"
```

Cross-link related issues if more than one finding touches the same surface (e.g. two findings about `.gitlab-ci.yml` should reference each other).

If invoked from `/pre-release` (`--silent`), skip this step. The pre-release report will include the kaizen findings as a separate section.

---

## What kaizen does **not** do

- Run the day-to-day agent gates (use those skills directly)
- Audit the codebase for bugs (use `/pre-release` or per-domain agents)
- Modify CI config, CLAUDE.md, or skill files directly — kaizen only **proposes**; the user lands the changes through a normal feature branch and MR
- Loop. One invocation = one pass. To check progress, run it again next month.

## Anti-patterns to refuse

- Filing more than 5 issues from one run — caps prevent dilution
- Proposing fixes that move work from the harness into a new bespoke script — speed-up by complexity is debt
- Auto-closing or auto-modifying existing "mandatory" rules without the user's explicit approval
- Re-flagging the same finding across runs if the user has already declined to act on it (track declined findings in the report as `(declined <date>)` if you can see prior kaizen issues, and demote them to "Other observations")
