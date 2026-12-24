# Path-scoped rules: what loads, and what does not

Root `CLAUDE.md` points at `.claude/rules/*.md` for rules that apply to one tree. This records
the verification behind that split (#4875). Re-run it before relying on a behavior after a
Claude Code upgrade.

## Documentation

From <https://code.claude.com/docs/en/memory>, read 2026-12-24:

> A path-scoped rule loads when Claude uses the Read, Write, or Edit tool on a matching file.
> It also loads when Claude views a matching file with a Bash command that counts as a read,
> such as `cat` or `head` on a single file.

> If Claude changes a matching file with a shell command such as `sed -i`, the path-scoped rule
> doesn't load.

> To have path-scoped rules load for files in a sibling git worktree, start Claude Code in that
> worktree or move the session there with `/cd`.

From <https://code.claude.com/docs/en/sub-agents>, read 2026-12-24: custom and general-purpose
subagents load the same CLAUDE.md hierarchy and project rules as the main conversation; the
built-in Explore, Plan and web-fetch agents, and agents with `omitClaudeMd`, skip them at
startup, but "a subdirectory's `CLAUDE.md` and matching path-scoped rules still load when the
subagent works with files there".

## Reproduction

2026-12-24, Claude Code 2.1.358, `claude -p --model haiku --setting-sources project`, in a
throwaway git repository with a `git worktree` beside it. The rule had `paths: ["src/**/*.txt"]`
and a canary word; a second rule without `paths` was the control; `src/CLAUDE.md` held a third
word. Each run had only the tools its case needs, so the word could not be found by search.

| Case | Session started in | File touched | Path rule | Nested `CLAUDE.md` |
|---|---|---|---|---|
| Read, matching | main checkout | main `src/a.txt` | loaded | loaded |
| Read, not matching | main checkout | main `other/b.txt` | not loaded | not loaded |
| Write without a Read | main checkout | main `src/new.txt` | loaded | not tested |
| `cat` in Bash | main checkout | main `src/a.txt` | loaded | not tested |
| Subagent, Read | main checkout | main `src/a.txt` | loaded | loaded |
| Read | the worktree | worktree `src/a.txt` | loaded | not tested |
| **Read** | **main checkout** | **worktree `src/a.txt`** | **not loaded** | **not loaded** |
| **Subagent, Read** | **main checkout** | **worktree `src/a.txt`** | **not loaded** | not tested |

Edit was not probed separately; the documentation names it beside Read and Write.

A probe run inside a Claude Code session scratchpad loads nothing: the debug log says
`not loading ... .claude/rules: it, or what it links to, is in a session's scratchpad`. Use a
directory outside it, or the result is a false negative.

## What follows from it

- The archived claim that `.claude/rules/` "is loaded by nothing" is wrong.
- `/wave` implementers and completeness auditors are started from the main checkout and work in
  sibling worktrees, so **no path rule loads for them on its own**, and nested `CLAUDE.md` files
  would not either. The root pointers, the `/wave` brief and the two agent definitions tell them
  to Read the matching rules file, plus `packages/web/CLAUDE.md` or `packages/api/CLAUDE.md` for
  files in those trees. That is an instruction, not a guarantee.
- A rule that applies before any matching file is opened (git, claims, never merge, the
  OSS/Enterprise boundary, release labels, pre-push) stays in root `CLAUDE.md`.
