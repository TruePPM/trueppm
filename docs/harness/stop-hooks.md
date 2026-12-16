# Stop hooks: `on-stop.sh` and `context-nudge.sh`

Two `Stop` hooks registered in `.claude/settings.json`, ported from the sibling project
blueprint (macrodream/blueprint#99 and #347) so the two stay diffable. Both run for the
main agent only; subagents fire `SubagentStop` and each hook also ignores an `agent_id`.
Self-tests: `scripts/tests/on-stop.test.sh`, `scripts/tests/context-nudge.test.sh` (run by
`lint:repo-static`). Both are registered as `bash "$CLAUDE_PROJECT_DIR/.claude/hooks/<name>.sh"`
so no executable bit is needed.

## `on-stop.sh` — untested production edit blocks the end of a turn

Blocks (exit 2, reason on stderr back to Claude) when, in the **current turn**, a production
source file was edited and no test run followed it.

- **Production source** is a file under `packages/<pkg>/src/` ending `.py .ts .tsx .js .jsx .rs`
  (so `packages/api/src`, `packages/scheduler/src`, `packages/web/src`, ...), excluding tests
  (`tests/`, `__tests__/`, `test_*.py`, `conftest.py`, `*_test.py`, `*.test.*`, `*.spec.*`),
  stories, migrations, `fixtures/`, `__fixtures__/`, `__mocks__/`, and non-code files (docs, JSON, CSS). Docs-only and test-only
  edits never trigger it.
- **`scripts/**` and `.claude/hooks/**` are not production source.** They are executable but
  have no pytest/vitest suite; their shell self-tests and the parity/lint gates run in
  `make pre-push`. Widening this is a one-line change to `SRC` in the hook.
- **A test run** is a Bash command whose simple command starts with `pytest` (also via
  `uv run`, `python -m pytest`, `PYTHONPATH=src`, `.venv/bin/pytest`), `vitest` (`npx vitest run`),
  `npx playwright test`, `npm test` / `npm run test`, `cargo test`, or `make pre-push|test`.
  A command that only mentions a runner (`grep pytest`) does not count.
- **What it cannot see:**
  - Edits made through Bash (`sed -i`, `git apply`, `cat >`); only Edit, Write, MultiEdit and
    NotebookEdit calls count.
  - Edits made inside a subagent; sidechain records are skipped and subagents have their own
    transcripts.
  - Dry or no-op runs count as a test run (`pytest --collect-only`, `pytest -h`, `make -n pre-push`).
  - Two edits and a test run in parallel `tool_use` blocks of one message are ordered by block
    position.
  - Whether the run passed (see next item).
- **Not checked:** whether the run passed, whether it covered the edited file, and edits from
  earlier turns. Committed work is not exempt; the transcript, not git, is the record. It is a
  nudge, not a gate, and `touch`-style spoofing (running any test command) defeats it.
- **Fails open** on unparseable input, no `python3`, missing/unreadable transcript, or any error.
- **Never loops:** `stop_hook_active: true` allows the stop, and Claude Code caps consecutive
  blocks itself.

**Opt out:** `TRUEPPM_ON_STOP=off` (also `0`, `false`, `no`), or remove the handler from `Stop`
in `.claude/settings.json`, or `"disableAllHooks": true` in your own settings.

## `context-nudge.sh` — once-per-session context size hint

Advisory. Once per session, when the context passes a threshold (default 150000 tokens), the
user sees a `systemMessage` suggesting `/clear` between issues or `/compact` at a break.
Claude never sees it, the hook always exits 0 and never blocks. It reads the last assistant
`usage` record from the transcript (input + cache tokens), stays silent at a compaction
boundary or on any unfamiliar transcript shape, keeps one marker per session in
`.claude/state/context-nudge/` (gitignored) and clears it when the context falls back under
the threshold.

**Opt out / tune:** `TRUEPPM_CONTEXT_NUDGE=off` (also `0`, `false`, `no`); a positive integer sets
the threshold in tokens.
