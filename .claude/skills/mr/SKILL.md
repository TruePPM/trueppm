---
name: mr
model: sonnet
disable-model-invocation: true
description: >
  Open a GitLab merge request for the current branch targeting main. Runs
  pre-flight checks (clean branch, green local checks, changelog fragment present),
  writes a structured MR description, and creates the MR via glab. Use this
  whenever the user asks to open, create, or submit an MR.
---

# MR Skill

Create a GitLab merge request for the current branch.

## Invocation

```
/mr
```

No arguments. Always targets `main`. Always uses `glab mr create`.

### Who invokes this — user vs. agent

`/mr` is **user-invoked only**: its frontmatter sets `disable-model-invocation: true`
because opening an MR is a merge-adjacent side effect the user should trigger
deliberately (the agent must never auto-merge — see the git-workflow rules). The
agent therefore *cannot* call `/mr` through the Skill tool, and should not try.

When an agent needs to open an MR as part of automated work (the "open an MR"
workflow step), it **reproduces Steps 2–4 below directly** with `glab mr create` —
same description structure, same heredoc, same `Closes #NNN` rule. Guidance
elsewhere that says "always use `/mr`" means *produce the MR the `/mr` way*, not
*call the skill*. This file is the canonical format for **both** paths, so the two
stay identical. The same split applies to `/fix-mr` and `/release`.

---

## Step 1 — Gather context & pre-flight (Sonnet sub-agents, in parallel)

If you are a subagent, you cannot spawn; do these scans yourself in order.

Spawn these sub-agents concurrently using the Agent tool with `subagent_type: "Explore"` and `model: "sonnet"`. Pass both on every call, and end every prompt with this line: *"Do not use the Agent tool or spawn further sub-agents — return your findings directly."*

**State the expected cost in each prompt:** *"Expected cost: under 170k tokens. If you are past that, stop widening and report what you have, naming what you did not cover."* No band has been measured for these scans; 170k is the top of the measured `/pre-release` wave-agent band (2026-06-09), and these are scoped narrower.

**Cite every premise.** A design rule stated in an agent prompt cites its source (ADR section or `file:line`), read in this session. One you cannot cite is written as a question ("is X gated by Y? check the governing ADR"), never as an instruction (#4004, #4013).

1. **Branch & diff analysis**: "Run `git branch --show-current`, `git status --short`, `git log main..HEAD --oneline`, `git diff main...HEAD --stat`, and `git status --porcelain`. Return all output verbatim. If there are uncommitted changes (porcelain output is non-empty), flag it prominently."

2. **Pre-flight checks**: "Run these checks and report results:
   (a) Changelog fragment: run `git diff --name-only origin/main...HEAD | grep -E '^changelog\\.d/[^/]+\\.(added|changed|fixed|security)\\.md$'` and report whether a fragment file is present. Also run `ls changelog.d/` to show existing fragments.
   (b) Branch naming: run `git branch --show-current` and verify it follows `feat/`, `fix/`, `docs/`, `chore/`, `test/`, `refactor/`, `perf/`, `ci/` prefix convention.
   (c) Existing MR: run `glab mr list --source-branch $(git branch --show-current) 2>/dev/null` and report any existing MRs with their titles and URLs."

Wait for both agents to return. Then evaluate:

- If there are uncommitted changes, **stop and tell the user**.
- If no changelog fragment is present and the branch is **not** exempt, run the `/changelog` skill to create one before proceeding.
- If an existing MR exists, verify it belongs to the current work:
  - If the title matches the current commits, report the URL and stop.
  - If the title does **not** match, **stop and tell the user** with a clear conflict description.

**Exempt from changelog fragment**: `chore/*`, `ci/*`, `docs/*`, `test/*` branches; dependency bumps; test-only changes with no behavior change.

---

## Step 2 — Write the MR description

Using the research results from Step 1, analyse the commits and diff to produce:

**Title** (≤70 chars): Use conventional commit style — `feat(scope): short description`. Derive from the most significant commit or the branch name.

**Body sections**:

```markdown
## Summary
- <bullet: what changed and why, 1–4 bullets>

## Changes
- <bullet per logical change group: component/file → what it does now>

## Requirements
| Requirement (quoted from the issue, its comments, or its test plan) | Status |
|---|---|
| <criterion> | MET: <file:line or test name> |
| <criterion> | DEFERRED: #<open issue, not one this MR closes> |

## Test plan
- [ ] <specific thing to verify manually>
- [ ] <another verification step>
- [ ] Confirm CI pipeline is green

## Gates
<!-- machine-readable; one bulleted line per gate, exactly `- gate: <name> — <outcome>`; no unbulleted form -->
- gate: <name> — <N> findings
- gate: <name> — 0 findings
- gate: <name> — n/a (<why this gate does not apply to this diff>)
- gate: <name> — incomplete (<model>; budget-stopped; <k>)
- gate: <name> — skipped (<user's reason>)

## Notes
<optional: migration steps, feature flags, known limitations, follow-up issues>
```

Rules for the description:
- Be specific about *what* changed, not just *that* it changed
- **`## Requirements` lists every acceptance criterion and test-plan line of each closed
  issue** — including scope changes made in the issue's comments — as MET with evidence
  or DEFERRED to an open issue. It comes from the `completeness-check` gate, which runs
  before the push. A line the MR silently leaves out is the failure this table exists to
  expose (#4159). Omit the section only for chores with no issue.
- **Any follow-up, deferral, or "left open" sentence names an open issue on the same
  line.** `lint:mr-followups` fails the pipeline otherwise; mark a line that owes nothing
  with `followup-ok` (e.g. `<!-- followup-ok -->`)
- **Never write "follow-up commit" (or "deferred"/"left open"/"out of scope") to describe
  a second commit that is already on *this* branch** — e.g. a `completeness-check` or
  `completeness-check/fix-diff` round that landed its fix in a later commit of the same
  MR. The gate's regex has no concept of "already done here"; its only backward-looking
  carve-out is a literal `follow-up to !N` / `follows up #N` reference to a *different*
  MR or issue, so plain prose like "a follow-up commit fixes the gap" is read as an
  untracked, forward-looking deferral and fails the job even though nothing is owed.
  Say what actually happened instead — "commit `<sha>`, on this branch, fixed …" — rather
  than reaching for `followup-ok` on a sentence that was never a deferral. Recurred twice
  (!2841/#4186, then MR !3025/#4426) before this line was added, and a third time after
  it (!3557, a completeness-check ledger line); see
  `scripts/check-mr-followups.sh`'s own header for the regex and its carve-out.
- **The PreToolUse hook `.claude/hooks/pre-mr-followups.sh` runs that check before the
  description leaves the session** (#5108). It blocks `glab mr create` / `glab mr update`
  with a description, and `glab api` writes to a merge request's `description`, when
  `scripts/check-mr-followups.sh --file` fails, and prints the flagged line. Fix the
  wording and retry; do not route around it. It checks offline — that a reference is
  present, not that the issue is open — so `lint:mr-followups` in CI still has the last
  word. Before editing a live MR's description some other way, run
  `scripts/check-mr-followups.sh --file <draft>` by hand.
- Link closing issues with `Closes #N` on a line after the Notes section if applicable — **one `Closes #N` line per issue this diff actually resolves**. GitLab closes every issue number that follows a closing keyword (close, closes, closing, fix, fixes, resolve, …) **anywhere in the description**, in prose and table cells as well as on the `Closes` line, and it ignores negation. A requirements row reading "Do not fix #4293 here" closed #4293 (!3068), and the sentence "closing #604 does not close #3464" closed both (!2499). Nothing signals it at merge. So the only closing keyword in the body is on the intended `Closes` lines; write any other mention as `#N` with no keyword in front of it ("#4293 is out of scope", "Related: #N"). Before creating the MR, grep the drafted body with `grep -oPi '(clos|fix|resolv)\w*[^#]{0,40}#[0-9]+'` (`-P`, because `-E` reads `\n` inside a bracket as a backslash and the letter n, and `clos` so that "closing" matches) and confirm every hit is an issue this diff resolves `scripts/check-negated-closing-keywords.sh` (CI job `lint:negated-closing-keywords`, and `make pre-push` for commit messages) fails a negated keyword (`does not fix #N`) in the description or any branch commit, and names the issue; the safe spellings are `Refs #N` or `#N is out of scope` (#4926).
- If it's a UI change, add a Screenshots section placeholder: `## Screenshots\n<!-- attach before/after -->`
- If it's a UI change, add a Screenshots section placeholder: `## Screenshots\n<!-- attach before/after -->`
- Do not pad with filler text

### The pre-MR security gate hook

`.claude/hooks/pre-mr-security-gate.sh` is a PreToolUse hook on the Bash tool. It **blocks
`glab mr create`** (and `git push -o merge_request.create`, `glab api -X POST .../merge_requests`)
until the gates the diff needs have run:

- `rbac-check` + `security-review` (one shared-diff read, two labeled checklists, two ledger
  lines) when `packages/api/src` views, serializers, permissions, urls,
  consumers/routing, auth, sync, or upload paths changed;
- `broadcast-check` when `packages/api/src` code that can be a write path changed (views,
  serializers, models, services, signals, tasks, consumers). The hook cannot tell whether the
  resource is board-scoped; you decide.

Web-, scheduler-, mcp-, test-, docs-, and CI-only diffs are not blocked. After the gates run
against the current HEAD, record it and retry the same command:

- `.claude/hooks/pre-mr-security-gate.sh record ran` — write the findings count per gate.
- `.claude/hooks/pre-mr-security-gate.sh record na` — the gate does not apply (e.g. the resource is
  not board-scoped); write `- gate: <name> — n/a (<why>)`.
- `.claude/hooks/pre-mr-security-gate.sh record skipped` — the gate applied and the user said to
  skip it; write `- gate: <name> — skipped (<reason>)`.

Never write `skipped` for a gate that does not apply. Committing or editing after the record
invalidates it.

### The Gates section

Every MR that ran any agent gate carries this section. It costs nothing to author — the
gates already ran, and their outcomes are already known — and it is the **only** record
of gate *yield*. Without it, a gate that runs on every MR and never finds anything is
indistinguishable from a gate that catches real defects: both look like compliance.
`/kaizen` parses these lines across recent MRs to identify gates that have earned a
fast-path exemption (see its gate-yield signal).

Rules:

- **`regression-check` is conditional.** When the full read is not triggered, write
  `- gate: regression-check/stale-mocks — <N> findings` for the mechanical check instead
  (`.claude/skills/regression-check/SKILL.md` § When the full read runs).
- **One line per gate that ran**, using the gate's skill name exactly (`regression-check`,
  `security-review`, `rbac-check`, `perf-check`, `broadcast-check`, `migration-check`,
  `architect`, `ux-design`, `ux-review`, `voc`, `test-scaffold`, `enterprise-check`,
  `ai-review`, `threat-model`, `api-docs`, `dependency`, `completeness-check`). Exact names matter — the
  parser matches on them. Every name above resolves to a skill in `.claude/skills/`
  with one deliberate exception: `voc` is the established shorthand for the
  `voice-of-customer` skill, and is the form both CLAUDE.md files and `/kaizen`'s yield
  query already use — keep writing `voc`. A name in this list that resolves to
  *nothing* is a phantom gate: the ledger will tally it as covered while it can never
  run, which is worse than no gate at all (#2612). Before adding a name here, confirm
  the skill exists.
- **Design-stage gates belong on the ledger too, and carry their own scope conditions.**
  `architect`, `ux-design`, `voc`, and `enterprise-check` already run before any code
  exists; `ai-review` and `threat-model` are the same shape and record the same way.
  Their `<N>` is the count of findings that **changed the design** — a GAP closed before
  coding, a risk mitigated or consciously accepted — never the number of rows in the
  skill's output template. `threat-model`'s "top 3 risks" is a fixed-size ranking;
  writing `3 findings` because the template has three slots is exactly the inflation the
  rules below forbid. Scope:
  - `ai-review` — `n/a` unless the change adds or alters a **server-computed value or a
    mutation**. Its own "when NOT to use" is the boundary: styling, copy, dependency
    bumps, CI config, docs-only. It runs paired with `enterprise-check`; if one is on the
    ledger and the other is silently absent, the pair is half-measured.
  - `threat-model` — `n/a` unless the feature **crosses a trust boundary**: a new
    authentication path, a changed authorization boundary, external data ingress, a
    sync-protocol change, or a new OSS↔Enterprise extension point.
- **Some mandated skills are deliberately absent from the list — do not "fix" them in.**
  `changelog` and `docs-writer` produce a **deliverable** (a fragment, a docs page), and
  `0 findings` is meaningless for a step whose only outcome is that the artifact exists.
  `accessibility` and `brand` are **reference** skills — rule sets a reviewer reads, with
  no verdict format of their own; on a UI diff their findings are already recorded under
  `ux-review`, which checks WCAG 2.2 AA by definition, and giving them a second name
  would split one diff's findings across two counters and corrupt both yields. Absence
  from this list means "not a findings gate", not "forgotten" (#2616).
- **Cost lines — ask the cost-ledger setting first** (`docs/harness/cost-ledger.md`): run
  `scripts/cost-ledger enabled` on its own line, with no command before it that can fail, and act
  on the word it **prints** (`on`, `off`, `unreadable`), never on a bare `$?`: a failed `cd`
  earlier in the command leaves 1, which looks like "off" (#4918). No word printed means the
  script did not run: fix the command and ask again. `on` (exit 0): write the lines below when you
  hold their figures. `off` (exit 1): write the one line `cost-ledger: off` under the last `gate:` line, and no
  `subagent-tokens:`, `orchestrator-tokens:` or `est-cost-usd:` line; do not run
  `scripts/post-mr-cost.py`, and post no cost comment. `unreadable` (exit 2): the same, plus the `## Notes` line "cost ledger
  setting unreadable; nothing recorded". The marker never names the layer that turned it off.
  `budget-exceeded:` is not a cost line and is written either way. The three lines are **not in
  the template**: a template slot only invites an estimate. `/wave` is the writer that holds real
  figures and sends them in its go-ahead message; paste them under the gates, unchanged.
  - `subagent-tokens: <N>`: digits only. The cumulative usage of the agents the orchestrator
    spawned or resumed for the branch and of any descendants,
    summed per response (input + cache-write + cache-read + output), the `subagent-tokens:` line
    `python3 scripts/post-mr-cost.py --measure` prints (trueppm#4865; it posts nothing, and you
    never run the three measuring scripts by hand). State its scope
    once under `## Notes`: "subagent-tokens: agents the orchestrator named and their descendants,
    up to the go-ahead".
  - `orchestrator-tokens: <N>`: digits only. The orchestrating session's own usage over the
    branch, the `orchestrator-tokens:` line `python3 scripts/post-mr-cost.py --measure` prints.
    Same unit as `subagent-tokens:`, but session spend over the window, not attribution to the MR:
    neither line contains the other, so never sum them as the MR's cost. The window is what this
    session has not yet claimed in an earlier cost record, so a snapshot line can still cover a
    stretch another MR's snapshot covers; the `## Cost of this MR` comments (posted by the hook
    and `post-mr-cost.py --round`, never typed by hand) are the non-overlapping record. It covers
    the current session only; on a branch
    resumed from another session, omit it or write "orchestrator-tokens: current session only"
    under `## Notes`.
  - `est-cost-usd: <N.NN> (prices YYYY-MM-DD)`: the one estimate, the line
    `python3 scripts/post-mr-cost.py --measure` prints,
    priced per response at list prices from `.claude/model-prices.json`. Paste it unchanged, including a partial form
    (`N.NN+ (prices YYYY-MM-DD, excludes <model>)`, a model with no price row left out). It is
    a list-price equivalent, not what a subscription charged, and never a measured figure.
  - Which top-level agents `--measure` counts is decided first by where each agent acts, read from
    its own transcript (the git worktree, and so the branch, its Edit/Write calls land in, else the
    one its `cd` / `git -C` calls target), and only when that is unknown by its brief (the first
    message it was sent): a brief that names this branch or its worktree leaf is counted, one that
    names another `feat|fix|docs|chore/<N>-` branch or worktree path is left for that branch, and an
    unnamed gate is counted when it has usage in the window. Name an agent explicitly with `--agent <id>`, and add
    `--pin` (in the branch's own worktree) to record it for this branch so the hook and `--round`
    attribute it the same way. `--measure` and the cost records also count another session's
    subagent whose home (as above) is this MR's source branch, claimed by home only, never by brief;
    that session's orchestrator spend is not attributed to this MR (the comment gets a line giving
    the counts and the unclaimed orchestrator tokens; trueppm#4885). Outside `/wave`, run `python3 scripts/post-mr-cost.py --measure` in
    the branch's worktree: the window is what this session has not yet claimed, so no `--since`
    is needed.
  - One line each per MR. **Omit a line `--measure` did not print** (an agent id with no
    transcript, an unresolved session directory, a stale price table) and put the `note:` or the
    reason it printed on stderr under `## Notes`. A missing or malformed figure is never written as 0.
    Refresh `.claude/model-prices.json` from its `source` URL when `checked` ages out.
  - **The comment posts automatically.** A PostToolUse hook (`.claude/hooks/post-mr-cost.sh`)
    posts record 1 after `glab mr create` unless `scripts/cost-ledger enabled` is not 0, the
    description carries `cost-ledger: off`, or a cost comment already exists, so do not post a
    second one by hand. A record the hook missed (another machine, a hook that never fired) is
    posted by the next session's sweep on the machine that holds the transcript
    (`scripts/cost-ledger sweep`; `docs/harness/cost-ledger.md` § *Records the hook missed*).
    Later work on the open MR gets
    `python3 scripts/post-mr-cost.py --round --mr <N>` (`docs/harness/cost-ledger.md` § *The
    records post themselves*).
  - The description carries no `## Cost` table. With the ledger on, the readable table is the
    `## Cost of this MR` comment posted after the MR exists (Step 4).
- **`0 findings` is a real and expected outcome — record it.** The temptation is to omit
  a gate that found nothing because the line looks like noise. That omission is precisely
  what destroys the metric: zeros are the signal that a gate has stopped earning its
  slot. Never drop a zero.
- **A finding is something that changed the branch or was consciously accepted** — a bug
  fixed, a permission tightened, a query batched, a risk documented. Restating what the
  diff already does is not a finding; count it as 0.
- **`completeness-check` may carry two lines — the one sanctioned exception to "one line
  per gate".** When its round-2 full audit ran, round 2 gets its own line under the same
  gate name with `round 2` first in the parenthetical:
  `- gate: completeness-check — 2 findings (round 2; opus; causes: class-missed 2; overlap 1/3)`.
  Do not invent a `completeness-check-r2` name — it resolves to no skill and would be a
  phantom gate. `/kaizen` splits the two rounds by the marker. Format and counting rules
  live in `.claude/skills/completeness-check/SKILL.md` § Recording it.
- **A gate's named sub-mode goes in the gate name itself, as `<gate>/<mode>`, never a
  parenthetical.** The fix-diff re-check (`.claude/skills/completeness-check/SKILL.md`
  § Fix-diff re-check) is the current example:
  `- gate: completeness-check/fix-diff — <N> findings`. On a rigor-floor MR (`python3
  scripts/check-rigor-floor.py --list` names the floor paths the branch touches) the line must
  carry the model, `- gate: completeness-check/fix-diff — <N> findings (opus)`: the check
  cannot infer Opus from a bare line and reports it as "ran below opus". `/kaizen`'s `gate:` regex
  (`.claude/skills/kaizen/SKILL.md`) accepts `/`, `_` and `-` inside the name and an optional bullet, but still requires whitespace before the dash (without it `completeness-check (fix-diff) — 9` parses as a phantom gate named `completeness`); a label written as
  `completeness-check (fix-diff) — 9 findings` does not parse as a second gate at all —
  the parenthesis breaks the match on the internal hyphen of "completeness-check" and the
  whole line is silently dropped from the yield table. Always use `/<mode>`, never
  `(<mode>)`. Round 2 and the fix-diff re-check are mutually exclusive per that skill's
  § After round 1 — a branch carries at most one of the two extra lines beyond round 1's.
- **A gate that stopped at its budget or turn limit is `incomplete`**, never a count and
  above all never `0 findings`:
  `- gate: <name> — incomplete (<model>; budget-stopped; <k>)`.
  `<k>` is what it confirmed, or `no report`. `/kaizen` counts these apart from completed runs.
  Each such agent also counts in the `budget-exceeded:` line (`.claude/skills/wave/SKILL.md`
  § Per-agent budget).
- **Rigor floor.** If `python3 scripts/check-rigor-floor.py --list` reports a floor path, add
  `rigor: strict (floor: <path>)` and the strict gate lines (`docs/harness/rigor.md`), even on
  a chore MR; `lint:rigor-floor` fails the MR otherwise.
- **`n/a` and `skipped` are different.** `n/a` means the fast-path table or the gate's own
  scope excludes this diff (no models changed → `migration-check — n/a`). `skipped` means
  the gate applied and was deliberately not run — only ever at the user's request, and
  the reason is theirs, quoted. Do not use `skipped` to mean `n/a`.
  On a rigor-floor MR, `security-review` and `regression-check` can never be `n/a` (only the
  four batch gates `rbac-check`, `perf-check`, `broadcast-check`, `migration-check` may).
- **Never inflate a count.** This section exists to let gates be *removed* when they stop
  paying for themselves. Padding it defeats its only purpose and quietly re-imposes
  ceremony the fast-path table was written to strip out.
- Omit the whole section only for MRs where no gate applied at all (a pure chore or CI
  config branch). The cost lines (or `cost-ledger: off`) are the exception: they still
  apply to a chore MR, so a chore MR keeps the section for them.

---

## Step 3 — Create the MR

```bash
glab mr create \
  --title "<title>" \
  --target-branch main \
  --description "$(cat <<'EOF'
<body>

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

**Always use a heredoc for the body** — never inline `\n` literals. This is required for correct multiline rendering.

Do not pass `--web` (opens browser unnecessarily). Do not pass `--squash` or `--remove-source-branch` unless the user explicitly asked.

---

## Step 4 — Confirm and report

After creation, parse the MR number (the `!NNN`) from the `glab mr create` output URL and output:
```
MR created: <URL>

CI runs automatically on push. To watch the pipeline and auto-fix failures to green:
  /fix-mr !<NNN>

After it merges, reap the worktree from the main checkout:
  scripts/wt prune
```

Always emit the `/fix-mr !<NNN>` follow-up line — it is a one-keystroke handoff to the
pipeline-watch loop. Do **not** invoke `/fix-mr` yourself; both skills are user-invoked
by design (`disable-model-invocation`), and the user decides whether to babysit this MR
or batch it with others. If the pipeline hasn't started yet, note that CI will run
automatically on push.

**Cost comment.** With `scripts/cost-ledger enabled` exit 0, the hook posts record 1 when
`glab mr create` returns (see the cost lines above). Check its result: the `additionalContext`
line, or `mr-cost-hook.log` in `git rev-parse --git-common-dir`. If it skipped or failed, run the
command its message prints (`python3 scripts/post-mr-cost.py --retry --mr <iid> --session <sid>`)
and report it; do not run `scripts/cost-table.py` or the measuring scripts by hand, which would
post a record that does not advance the session state. The format and the later-record rules are in
`docs/harness/cost-ledger.md` § *The cost records* and § *Non-overlap*.

Emit the `scripts/wt prune` line whenever the branch lives in a worktree (its path is
under `../trueppm-wt/`); omit it for a branch checked out in the main checkout. **Nothing
reaps a worktree after a GitLab merge.** `make pre-push` runs a silent `wt prune`, but
only before a push, so an MR that merges after the last push anywhere leaves its
worktree on disk until someone runs prune by hand. Each one counts against the
10-worktree WIP cap. Do not run the prune yourself at this step: the MR has not merged
yet, so it would keep this worktree anyway, and waiting for the merge is off-limits.

---

## Rules

- **Never force-push** to prepare for an MR — if the branch is behind main, tell the user and let them decide whether to rebase
- **Before any force-push to a remote branch**, check whether an open MR exists against that branch (`glab mr list --source-branch <branch>`). If one exists and belongs to different work, stop and tell the user — force-pushing will silently replace the MR's diff with unrelated commits
- **Never open an MR to a branch other than main** without explicit user instruction
- **Never create duplicate MRs** — check first
- **Heredoc syntax is mandatory** for multi-line MR bodies — never use inline `\n`
- **Create a changelog fragment** (via `/changelog`) if none is present and the branch is not exempt — do not open the MR without it
- If `glab` is not authenticated, tell the user to run `glab auth login` and stop
