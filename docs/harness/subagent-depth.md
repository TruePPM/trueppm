# Subagent nesting is off (#4004)

Set 2026-12-29 in the `env` block of `.claude/settings.json`:
`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` = `1`.

## What `1` means

The value is the number of subagent layers allowed below the main conversation. At `1` the
main session can spawn agents and a subagent cannot spawn any. The variable requires Claude
Code 2.1.217 or later. Without it, current releases allow three layers.

<!-- cc-claim: https://code.claude.com/docs/en/env-vars checked: 2026-12-29 -->

## Why

On 2026-09-22 a `/pre-release security` run launched the 2 agents the skill names, and they
spawned 14 more within about four minutes (#4004). Each child re-read the same material, and
a child that sees one app cannot follow a finding that crosses apps. Prompts that say "do not
spawn" depend on the author remembering the line; the setting does not.

## What it changes for a skill

- A skill that fans out (`architect`, `mr`, `regression-check`, `security-review`,
  `voice-of-customer`, `sunset-check`, `voc-audit`) does so from the main session. A subagent
  running one does the scans itself, in order. A persona panel run that way is not
  independent, and the verdict should say so.
- `completeness-check` needs an agent that did not write the branch, so a subagent that wrote
  it hands back to its caller, which spawns the audit.
- `/wave` implementers run their gates inline.

## Undo

Remove the `env` entry from `.claude/settings.json`, or raise the value, in an MR. To lift it
in one checkout only, set the variable in the `env` block of `.claude/settings.local.json`,
which overrides the project file. Then start a new session.
