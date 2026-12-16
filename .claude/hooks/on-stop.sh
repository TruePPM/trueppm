#!/usr/bin/env bash
# .claude/hooks/on-stop.sh — Stop: block the end of a turn (exit 2) when production source
# was edited in this turn after the newest test run (#4870, ported from macrodream/blueprint#99).
# "Run scoped tests before committing" was prose only; this makes an untested edit visible.
#
# A Stop hook CAN block: exit 2 keeps the turn going and feeds stderr back to Claude.
# cc-claim: https://code.claude.com/docs/en/hooks checked: 2026-10-15
# Stop fires for the MAIN agent only (subagents fire SubagentStop), so a /wave worker that
# edits, commits and stops is never checked here; the event's `agent_id` is also honored.
#
# How it decides. Blueprint compares git-dirty files against a marker that `make test-scoped`
# touches. TruePPM has no single test entry point (pytest, vitest, playwright, make), so this
# reads the session transcript (`transcript_path`) backwards over the CURRENT turn, i.e. back
# to the last real user prompt, and finds which comes later:
#   - a test run: a Bash command whose simple command starts with pytest (also `uv run`,
#     `python -m`, `PYTHONPATH=src`, `.venv/bin/`), vitest, `playwright test`, `npm [run] test`,
#     `cargo test` or `make pre-push|test|test-api|test-web|test-scheduler`; or
#   - an Edit / Write / MultiEdit / NotebookEdit of a production source file.
# A test run later than the last edit allows the stop. Whether the run PASSED is not checked
# (the transcript pairs results to calls asynchronously); this is a nudge, not a gate.
#
# Production source = a file under packages/<pkg>/src/ with a .py .ts .tsx .js .jsx .rs
# extension, EXCLUDING tests (tests/ dirs, __tests__, test_*.py, conftest.py, *_test.py,
# *.test.* / *.spec.*), stories, migrations, and anything that is not code (docs, json, css).
# scripts/** and .claude/hooks/** are deliberately NOT production source: they are executable
# but have no pytest/vitest suite; their self-tests are shell scripts and `make pre-push`
# runs the parity and lint gates over them.
#
# Fail open: unparseable input, no python3, a missing or unreadable transcript, or any error
# allows the stop. It never loops: `stop_hook_active` true (Claude Code is already continuing
# because of a Stop hook) allows, and Claude Code caps consecutive blocks on its own.
# cc-claim: https://code.claude.com/docs/en/hooks checked: 2026-10-15
# Committed work is not exempt (the transcript, not git, is the record) and the check is
# spoofable by running a test command; both are accepted for a nudge.
#
# Opt out: TRUEPPM_ON_STOP=off (also 0, false, no), or remove the handler from "Stop" in
# .claude/settings.json. Documented in docs/harness/stop-hooks.md.

set -uo pipefail

case "${TRUEPPM_ON_STOP:-}" in
  [Oo][Ff][Ff]|0|[Ff][Aa][Ll][Ss][Ee]|[Nn][Oo]) exit 0 ;;
esac

command -v python3 >/dev/null 2>&1 || exit 0

msg="$(python3 -I -c '
import json, os, re, shlex, stat, sys

TAIL_BYTES = 16 * 1024 * 1024
MAX_EVENT_BYTES = 8 * 1024 * 1024
EDIT_TOOLS = ("Edit", "Write", "MultiEdit", "NotebookEdit")

SRC = re.compile(r"^packages/[^/]+/src/.+\.(py|ts|tsx|js|jsx|rs)$")
NOT_PROD = re.compile(
    r"(^|/)(tests?|__tests__|__mocks__|__fixtures__|migrations|fixtures|stories)/"
    r"|(^|/)(test_[^/]*\.py|conftest\.py|[^/]*_test\.py)$"
    r"|\.(test|spec|stories)\.[^/]*$"
)
ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
WRAPPERS = {"uv", "run", "npx", "poetry", "time", "exec", "env", "nice"}
SEGMENT_SPLIT = re.compile(r"&&|\|\||;|\||\n")


def is_production(rel):
    return bool(SRC.match(rel)) and not NOT_PROD.search(rel)


def is_test_run(command):
    for segment in SEGMENT_SPLIT.split(command):
        try:
            words = shlex.split(segment, comments=False)
        except ValueError:
            words = segment.split()
        words = [w for w in words if not ASSIGN.match(w)] if words and ASSIGN.match(words[0]) else words
        while words and words[0] in WRAPPERS:
            words = words[1:]
            while words and ASSIGN.match(words[0]):
                words = words[1:]
        if not words:
            continue
        head = os.path.basename(words[0])
        rest = words[1:]
        if head in ("python", "python3") and rest[:2] == ["-m", "pytest"]:
            return True
        if head in ("pytest", "py.test", "vitest"):
            return True
        if head == "playwright" and rest[:1] == ["test"]:
            return True
        if head == "npm" and rest and (rest[0] == "test" or rest[:2] == ["run", "test"]):
            return True
        if head == "cargo" and rest[:1] == ["test"]:
            return True
        if head == "make" and any(w in ("pre-push", "test", "test-api", "test-web", "test-scheduler") for w in rest):
            return True
    return False


def tail_lines(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)  # never hang on a FIFO
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode):
            return []
        start = max(0, info.st_size - TAIL_BYTES)
        f.seek(start)
        lines = f.read(TAIL_BYTES).split(b"\n")
    return lines[1:] if start else lines


def is_user_prompt(record):
    if record.get("type") != "user":
        return False
    content = (record.get("message") or {}).get("content")
    if isinstance(content, str):
        return True
    if isinstance(content, list):
        return not any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content)
    return False


def main():
    event = json.loads(sys.stdin.buffer.read(MAX_EVENT_BYTES))
    if not isinstance(event, dict) or event.get("stop_hook_active") is True or event.get("agent_id"):
        return
    path = event.get("transcript_path")
    root = os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
    if not isinstance(path, str) or not path or not os.path.isdir(root):
        return
    root = os.path.realpath(root)
    edited = []
    tested = False
    for line in reversed(tail_lines(os.path.expanduser(path))):
        if b"\"type\"" not in line:
            continue
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict) or record.get("isSidechain") is True:
            continue
        if is_user_prompt(record):
            break  # the turn started here; earlier turns are out of scope
        if record.get("type") != "assistant":
            continue
        content = (record.get("message") or {}).get("content")
        if not isinstance(content, list):
            continue
        for block in reversed(content):
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            name, tool_input = block.get("name"), block.get("input")
            if not isinstance(tool_input, dict):
                continue
            if name == "Bash" and isinstance(tool_input.get("command"), str):
                if is_test_run(tool_input["command"]):
                    tested = True  # edits seen so far are later than this run; earlier ones are covered
                    break
            elif name in EDIT_TOOLS:
                target = tool_input.get("file_path") or tool_input.get("notebook_path")
                if not isinstance(target, str):
                    continue
                rel = os.path.relpath(os.path.realpath(os.path.join(root, target)), root)
                if not rel.startswith("..") and is_production(rel) and rel not in edited:
                    edited.append(rel)
                    # Edits seen so far are LATER than any test run still to be found.
        if tested:
            break
    if not edited:
        return
    shown = " ".join(re.sub(r"[^ -~]", "?", p) for p in edited[:10])
    more = " (+%d more)" % (len(edited) - 10) if len(edited) > 10 else ""
    print("Production source changed and no test run followed in this turn: %s%s\n"
          "Run the scoped tests (pytest <file>, npx vitest run <file>, npx playwright test <spec>) before finishing.\n"
          "If you are only exploring, say so and stop again; the hook will not re-block this turn.\n"
          "Opt out: TRUEPPM_ON_STOP=off (docs/harness/stop-hooks.md)." % (shown, more))


try:
    main()
except Exception:
    pass  # fail open
' 2>/dev/null)" || exit 0

if [ -n "$msg" ]; then
  printf '%s\n' "$msg" >&2
  exit 2
fi
exit 0
