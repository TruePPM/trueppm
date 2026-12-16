#!/usr/bin/env bash
# scripts/tests/on-stop.test.sh — the Stop hook .claude/hooks/on-stop.sh (#4870, from
# macrodream/blueprint#99). Each case writes a fabricated transcript, feeds a Stop event on
# stdin and asserts on exit code and stderr. HOOK_UNDER_TEST points the cases at a mutated
# copy, to watch them fail (negative control).
set -uo pipefail
unset TRUEPPM_ON_STOP

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HOOK="${HOOK_UNDER_TEST:-$REPO/.claude/hooks/on-stop.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PROJ="$TMP/proj"; mkdir -p "$PROJ"
T="$TMP/t.jsonl"

rc=0
ok()  { echo "SELF-TEST OK: $1"; }
bad() { echo "SELF-TEST FAILED: $1" >&2; rc=1; }

prompt() { printf '{"type":"user","message":{"role":"user","content":"do the thing"}}\n'; }
toolres() { printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}\n'; }
edit() { # <tool> <path> [sidechain]
  printf '{"type":"assistant","isSidechain":%s,"message":{"content":[{"type":"tool_use","name":"%s","input":{"file_path":"%s"}}]}}\n' "${3:-false}" "$1" "$2"
  toolres
}
bash_() { # <command>
  python3 -I -c 'import json,sys; print(json.dumps({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":sys.argv[1]}}]}}))' "$1"
  toolres
}

run() { # <stdin-json> ; sets OUT (stderr+stdout) and CODE
  OUT="$(CLAUDE_PROJECT_DIR="$PROJ" bash "$HOOK" <<<"$1" 2>&1)"; CODE=$?
}
ev() { printf '{"hook_event_name":"Stop","stop_hook_active":%s,"transcript_path":"%s"%s}' "${1:-false}" "$T" "${2:-}"; }

expect_allow() { run "$(ev "${2:-false}" "${3:-}")"; if [ "$CODE" -eq 0 ] && [ -z "$OUT" ]; then ok "$1"; else bad "$1: code=$CODE out=$OUT"; fi; }
expect_block() { run "$(ev false)"; if [ "$CODE" -eq 2 ] && [[ "$OUT" == *"$2"* ]]; then ok "$1"; else bad "$1: code=$CODE out=$OUT"; fi; }

API="$PROJ/packages/api/src/trueppm_api/apps/x/views.py"

# (a) untested packages/api/src edit blocks and names the file
{ prompt; edit Edit "$API"; } > "$T"
expect_block "(a) untested api/src edit blocks" "packages/api/src/trueppm_api/apps/x/views.py"

# (b) the scoped test after the edit allows the stop, in each real form
for cmd in 'pytest tests/test_x.py -q' 'cd packages/api && PYTHONPATH=src pytest tests/x.py' 'uv run pytest tests/x.py' \
           'python -m pytest tests/x.py' 'cd packages/web && npx vitest run src/a.test.ts' 'npm test -- src/a.test.ts' \
           'npx playwright test e2e/a.spec.ts' 'make pre-push' 'make test' 'source .envrc && cd packages/api && .venv/bin/pytest tests/x.py'; do
  { prompt; edit Edit "$API"; bash_ "$cmd"; } > "$T"
  expect_allow "(b) test run allows: $cmd"
done

# (c) a test run BEFORE the edit does not cover it
{ prompt; bash_ 'pytest tests/x.py'; edit Edit "$API"; } > "$T"
expect_block "(c) test run before the edit still blocks" "views.py"

# (d) non-test commands that merely mention a test runner do not count
for cmd in 'grep pytest Makefile' 'echo vitest' 'git status'; do
  { prompt; edit Write "$API"; bash_ "$cmd"; } > "$T"
  expect_block "(d) not a test run: $cmd" "views.py"
done

# (e) docs-only and test-only edits do not trigger
for f in "$PROJ/docs/harness/x.md" "$PROJ/packages/api/tests/test_x.py" "$PROJ/packages/api/src/trueppm_api/test_y.py" \
         "$PROJ/packages/web/src/a.test.tsx" "$PROJ/packages/web/src/a.stories.tsx" "$PROJ/packages/web/src/__tests__/a.ts" \
         "$PROJ/packages/web/e2e/a.spec.ts" "$PROJ/packages/api/src/x/migrations/0001_a.py" "$PROJ/packages/web/src/x.css" \
         "$PROJ/packages/web/src/__fixtures__/a.ts" "$PROJ/packages/web/src/__mocks__/a.ts" "$PROJ/packages/api/src/x/fixtures/a.py" \
         "$PROJ/scripts/foo.py" "$PROJ/.claude/hooks/lib/x.py" "$PROJ/packages/website/src/content/docs/a.md"; do
  { prompt; edit Edit "$f"; } > "$T"
  expect_allow "(e) not production source: ${f#"$PROJ"/}"
done

# (f) other production trees block: web, scheduler; MultiEdit and a NotebookEdit-less Write too
for f in "$PROJ/packages/web/src/features/a.tsx" "$PROJ/packages/scheduler/src/trueppm_scheduler/cpm.py"; do
  { prompt; edit MultiEdit "$f"; } > "$T"
  expect_block "(f) production edit blocks: ${f#"$PROJ"/}" "${f#"$PROJ"/}"
done

# (g) stop_hook_active true allows even with an untested edit (no loop)
{ prompt; edit Edit "$API"; } > "$T"
expect_allow "(g) stop_hook_active allows" true

# (h) a subagent event (agent_id) is never checked
expect_allow "(h) agent_id allows" false ',"agent_id":"a1"'

# (i) an untested edit from a PREVIOUS turn is not this turn's business
{ prompt; edit Edit "$API"; prompt; } > "$T"
expect_allow "(i) edit in an earlier turn allows"

# (j) sidechain (subagent) records are ignored
{ prompt; edit Edit "$API" true; } > "$T"
expect_allow "(j) sidechain edit ignored"

# (k) path outside the project is ignored
{ prompt; edit Edit "/elsewhere/packages/api/src/a.py"; } > "$T"
expect_allow "(k) edit outside the project allows"

# (l) fail open: bad input, missing/unreadable/dir transcript, wrong types
for in in '' 'not json {' '[1]' '{}' '{"transcript_path":42}'; do
  run "$in"; if [ "$CODE" -eq 0 ] && [ -z "$OUT" ]; then ok "(l) fail open on input: ${in:-empty}"; else bad "(l) input ${in:-empty}: code=$CODE out=$OUT"; fi
done
run '{"transcript_path":"'"$TMP"'/nope.jsonl"}'; if [ "$CODE" -eq 0 ]; then ok "(l) missing transcript allows"; else bad "(l) missing transcript code=$CODE"; fi
run '{"transcript_path":"'"$TMP"'"}'; if [ "$CODE" -eq 0 ]; then ok "(l) directory transcript allows"; else bad "(l) dir transcript code=$CODE"; fi
{ prompt; edit Edit "$API"; echo 'garbage {{'; } > "$T"
expect_block "(l) a garbage transcript line is skipped, not fatal" "views.py"

# (m) no python3: fail open (bash by full path, empty PATH)
mkdir -p "$TMP/empty"; { prompt; edit Edit "$API"; } > "$T"
OUT="$(PATH="$TMP/empty" CLAUDE_PROJECT_DIR="$PROJ" "$(command -v bash)" "$HOOK" <<<"$(ev)" 2>&1)"; CODE=$?
if [ "$CODE" -eq 0 ] && [ -z "$OUT" ]; then ok "(m) no python3 allows"; else bad "(m) code=$CODE out=$OUT"; fi

# (n) opt-out env var
OUT="$(TRUEPPM_ON_STOP=off CLAUDE_PROJECT_DIR="$PROJ" bash "$HOOK" <<<"$(ev)" 2>&1)"; CODE=$?
if [ "$CODE" -eq 0 ] && [ -z "$OUT" ]; then ok "(n) TRUEPPM_ON_STOP=off allows"; else bad "(n) code=$CODE out=$OUT"; fi

# (o) the list is capped at 10 names
{ prompt; for i in $(seq 1 12); do edit Edit "$PROJ/packages/api/src/f$i.py"; done; } > "$T"
expect_block "(o) capped list" "+2 more"

# Wiring: tests call the script directly, so deleting the registration would leave them green.
if python3 -I - "$REPO/.claude/settings.json" <<'PY'
import json, sys
stop = json.load(open(sys.argv[1]))["hooks"]["Stop"]
hooks = [h for entry in stop for h in entry["hooks"]]
match = [h for h in hooks if h["command"].endswith('.claude/hooks/on-stop.sh"')]
assert len(match) == 1 and match[0]["type"] == "command" and match[0].get("timeout"), match
PY
then ok "settings.json registers on-stop on Stop, with a timeout"; else bad "the Stop registration is missing or wrong"; fi

exit "$rc"
