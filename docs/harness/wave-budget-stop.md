# The /wave budget stop

`/wave` gives every agent a budget in its brief (#4895), and until #5001 nothing stopped an
implementer that ran past it. #5001 ported two backstops from the sibling project blueprint,
where they were designed and probed: a per-run turn ceiling (macrodream/blueprint#344) and a
lifetime tool-call total (macrodream/blueprint#352). This page records the mechanism, what
blueprint's live probes showed, and what stays unknown. The operating steps are in
`.claude/skills/wave/SKILL.md` (*Per-agent budget*, *Handoff at a stop*). File names match
blueprint's, so the two stay diffable.

## The per-run ceiling: `maxTurns`

`.claude/agents/wave-harness-worker.md` sets `maxTurns: 121`. Every `/wave` implementer is
spawned as that type: the Step 4 implementer, a *Handoff at a stop* agent, a Step 6 fix-round
agent and a Fable rescue.

- **What fires.** "Maximum number of agentic turns before the subagent stops. When the subagent
  reaches the limit, Claude Code returns its output marked as partial, and Claude can resume it
  to continue." The marking needs v2.1.246 or later.
  <!-- cc-claim: https://code.claude.com/docs/en/sub-agents checked: 2026-11-02 -->
- **It reaches definitions only.** The Agent tool has no max-turns parameter, and
  `general-purpose` is a built-in with no file. So the implementer moved to a project agent.
  With `tools:` omitted, it "inherits every tool available to subagents", which is what
  `general-purpose` has, so the move changes no tool access.
  <!-- cc-claim: https://code.claude.com/docs/en/sub-agents checked: 2026-11-02 -->
- **The value.** The implementer's expanded budget is 120 (80 plus half), so a run stopped at 121
  has passed it. The extra turn buys a final report only for an agent that has stopped calling
  tools; an agent still calling tools gets none: blueprint's probe stopped on its last tool
  result with no report.
- **What it does not do.** The ceiling is per run, and a resume restarts the count, so on
  strike one's resume route it is 80 + 121, and each fix-round resume gets another 121. It counts
  turns, not tool calls: a turn can carry several tool calls, so an agent that batches passes 120
  tool calls first. It is one number per definition: the first stop at 80 and the expansion stay
  the brief's and the orchestrator's.
  <!-- cc-claim: https://code.claude.com/docs/en/agent-sdk/agent-loop checked: 2026-11-02 -->

Blueprint's probe (Claude Code 2.1.316, 2026-11-02, `maxTurns: 3`, one tool call per message,
resumed once) found: a stop reads as status `completed` with no report, only a NOTE inviting a
`SendMessage` to continue; the worktree and its uncommitted files stay on disk; a resumed agent
gets a fresh count. A stop inside a long-running tool call, the limit at 121, and whether
`SubagentStop` fires at the limit are untested. The record is the comment on
macrodream/blueprint#344.

## A total across runs: the lifetime hook (macrodream/blueprint#352)

`.claude/hooks/pre-tool-agent-budget.sh` runs on `PreToolUse` with matcher `*`. For an event
whose `agent_type` is `wave-harness-worker` (or blueprint's pinned `wave-worker`, which TruePPM
does not define, so that name matches nothing here) it adds one to that agent's count under an
`fcntl` lock, because the calls of one batched turn can fire it concurrently. On the call past
the limit it emits `continue: false` with `permissionDecision: "deny"`, so that call is blocked
and the agent stops. The limit is 120 tool calls; `WAVE_AGENT_TOOL_CAP` overrides it with a
positive integer, and any other value falls back to 120. Main-thread calls (no `agent_id`) and
every other agent type, the gate and `completeness-check` agents included, pass untouched.

What blueprint's probe showed (Claude Code 2.1.318, 2026-11-04, three headless runs with a
throwaway hook; raw table on macrodream/blueprint#352):

| Question | What the probe showed |
|---|---|
| Does the hook see the subagent? | Yes. Every subagent tool call carried `agent_id` and `agent_type`; main-thread calls carried neither. |
| Is `agent_id` stable across a resume? | Yes. The per-agent count ran on across a `SendMessage` resume. A resume after restarting Claude Code is untested. |
| Does `{"continue": false}` stop a subagent or the session? | The subagent only, in headless `-p` runs. An interactive session is untested. |
| Does it block the call it fires on? | No. With `continue: false` alone the call still ran, then the agent stopped. |
| And with a denial in the same output? | `continue: false` plus `permissionDecision: "deny"` blocked the call **and** stopped the agent. |
| What does the parent see? | A normal finish: status `completed`, no `stopReason`, and unlike the `maxTurns` stop, no NOTE. |
| Does `SubagentStop` fire at a hook stop? | Not in those runs. |

<!-- cc-claim: https://code.claude.com/docs/en/hooks checked: 2026-11-04 -->

The decisions blueprint's owner made (2026-11-14), unchanged here:

1. **Which total:** one lifetime total per `agent_id`. An implementer that used 100 calls has 20
   left for a fix round. A fresh agent has a new `agent_id` and so a new count; that is
   intended, since it starts from a short brief.
2. **Which agents:** implementers only. `wave-harness-worker` is spawned only by `/wave`, so the
   count never reaches work outside a wave.
3. **Where the count lives:** `wave-agent-budget/` in the git common dir, shared by every
   worktree, one `<agent_id>.count` per agent, resolved from `CLAUDE_PROJECT_DIR` (the event's
   `cwd` only when that is unset or not a repository), so an agent cannot move its count by
   moving its working directory. Files older than 30 days are removed on each write.
4. **How the orchestrator learns of a stop:** the hook writes `<agent_id>.stopped` once (JSON:
   `agent_id`, `agent_type`, `count`, `limit`, `stopped_at` in UTC), and `/wave` runs
   `python3 scripts/wave-agent-budget.py --stopped <agent_id>` after every implementer result
   (exit 0 stopped, printing the marker; 1 not stopped; 2 usage error or no repository). `--count
   <agent_id>` prints the count so far, which Step 6 reads before resuming an implementer for a
   fix round.

**Fail closed.** A worker event it cannot read, key (an `agent_id` outside `[A-Za-z0-9_-]`) or
count is denied with the reason; so is a count lock held past 4 seconds, which would otherwise
run into the 10-second hook timeout. With no `python3` it exits 2 (deny).

**Accepted risk.** The store sits where an implementer with Bash can write, so an agent can delete
its own count on purpose. The hook still runs before every call, so that is deliberate sabotage
rather than a way around it, and a stopped agent's marker stays for the orchestrator, whose reader
follows no symlink and prints only the marker's parsed fields. An agent an implementer spawns has
its own `agent_id` and type and is not counted.

**Untested live.** The `agent_id` shape the hook accepts rests on the IDs blueprint's probe
recorded (17 lowercase hex characters after an `a`). An ID with any other character would be
denied on every call, so the first wave after this lands is the live check: an implementer whose
first call is denied with the malformed-ID reason means the pattern is wrong. A crossing inside a
batched turn and a resume after restarting Claude Code are untested.

`scripts/tests/pre-tool-agent-budget.test.sh` holds the hook's behavior by calling it directly
with synthetic events, and checks the `settings.json` registration, the skill's `--stopped`
read, the spawn type (the Step 4 sentence and every written `subagent_type:` value in the skill)
and the agent definition (its `name`, `maxTurns: 121`, no `tools:` line); it runs in the
`scripts:test` CI job. It does not run Claude Code.

## TruePPM deltas from blueprint

- Only `wave-harness-worker` was ported. Blueprint's pinned `wave-worker` and its worker hook tier
  (ADR 0010 there) were not, so the pinned handoff steps, `scripts/wave-resume.py`,
  `wt harness-diff` and `scripts/tests/wave-budget-stop.test.sh` have no counterpart here.
- The hook is registered as `bash <path>`, like `pre-mr-followups.sh`, so it runs whatever the
  file mode.
- TruePPM has no `load-bearing.declarations`; the test's wiring check holds the one
  `settings.json` registration instead.
- `completeness-check` passes run as the `completeness-check` agent type with `maxTurns: 61`
  and `tools: Read, Grep, Glob, Bash` (no Write/Edit; Bash stays prompt-bound read-only)
  (#4871, blueprint#345). A stopped pass is recorded `incomplete`, never `0 findings`, and is
  replaced, not expanded. Other gates are skills spawned as `general-purpose` agents with no
  `maxTurns`; their budget is the brief's alone.
- Step 6 also reads `--count` before the go-ahead resume that has an implementer push and open
  the MR (as visiban#2564), and gives those steps to a fresh worker when fewer than about 20
  calls are left.
