#!/usr/bin/env bash
# scripts/tests/context-nudge.test.sh — the advisory Stop hook
# (.claude/hooks/context-nudge.sh, #4870, from macrodream/blueprint#347). Not a CI gate (a Claude Code
# hook), so it runs from `the lint:repo-static self-test step` like on-stop.test.sh. Each case feeds a
# fabricated Stop event and transcript, and asserts on stdout, exit code and the marker.
# HOOK_UNDER_TEST points the cases at a mutated copy, to watch them fail.
set -uo pipefail
unset TRUEPPM_CONTEXT_NUDGE  # The documented opt-out reaches subprocesses; the cases set their own.

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HOOK="${HOOK_UNDER_TEST:-$REPO/.claude/hooks/context-nudge.sh}"
TMP="$(mktemp -d)"
trap 'chmod -R u+rwx "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT

rc=0
ok()  { echo "SELF-TEST OK: $1"; }
bad() { echo "SELF-TEST FAILED: $1" >&2; rc=1; }

PROJ="$TMP/proj"
mkdir -p "$PROJ"
MARKERS="$PROJ/.claude/state/context-nudge"

record() { # <input> <cache_creation> <cache_read> [is_sidechain] -> one transcript line
  printf '{"type":"assistant","isSidechain":%s,"message":{"role":"assistant","content":[{"type":"text","text":"TOPSECRET"}],"usage":{"input_tokens":%s,"cache_creation_input_tokens":%s,"cache_read_input_tokens":%s,"output_tokens":999999}}}\n' \
    "${4:-false}" "$1" "$2" "$3"
}

event() { # <session> <transcript>
  printf '{"session_id":"%s","transcript_path":"%s","hook_event_name":"Stop","stop_hook_active":false}' "$1" "$2"
}

run() { # <stdin-json> ; sets OUT (stdout) and CODE, and fails any non-zero exit
  OUT="$(CLAUDE_PROJECT_DIR="$PROJ" bash "$HOOK" <<<"$1" 2>"$TMP/stderr")"; CODE=$?
  if [ "$CODE" -ne 0 ]; then bad "exit code $CODE on: ${1:0:80}"; fi
  if [ -s "$TMP/stderr" ]; then bad "wrote to stderr on: ${1:0:80}"; fi
}

expect_silent() { # <label>
  if [ "$CODE" -eq 0 ] && [ -z "$OUT" ]; then ok "$1"; else bad "$1: code=$CODE out=$OUT"; fi
}

expect_nudge() { # <label> <expected token text>
  if [ "$CODE" -eq 0 ] && python3 -I -c '
import json, sys
d = json.loads(sys.argv[1])
assert list(d) == ["systemMessage"], d
m = d["systemMessage"]
assert sys.argv[2] in m and "/clear" in m and "/compact" in m, m
' "$OUT" "$2" 2>/dev/null; then ok "$1"; else bad "$1: code=$CODE out=$OUT"; fi
}

T="$TMP/t.jsonl"

# A crossing nudges through systemMessage alone: never decision or additionalContext. Input and
# both cache fields count (140k + 20k + 2k); output tokens do not (the status line's formula).
record 2000 20000 140000 > "$T"
run "$(event s1 "$T")"
expect_nudge "crossing the threshold nudges once, as systemMessage only" "162k"
if [[ "$OUT" != *TOPSECRET* ]]; then ok "transcript contents are never printed"; else bad "transcript text leaked: $OUT"; fi
if [ -f "$MARKERS/s1" ]; then ok "the crossing writes a marker for the session"; else bad "no marker for s1"; fi

# Not on every turn.
record 2000 20000 150000 >> "$T"
run "$(event s1 "$T")"
expect_silent "a later turn in the same session does not nag"

# Another session has its own crossing, as after /clear.
run "$(event s2 "$T")"
expect_nudge "a new session id nudges on its own" "172k"

# Below the threshold is silent, and output tokens do not push it over.
record 10 0 100 > "$T"
run "$(event s3 "$T")"
expect_silent "below the threshold is silent"
if [ ! -e "$MARKERS/s3" ]; then ok "below the threshold writes no marker"; else bad "marker written below threshold"; fi

# Exactly at the threshold counts as past it.
record 0 0 150000 > "$T"
run "$(event s4 "$T")"
expect_nudge "exactly at the threshold nudges" "150k"

# Falling back under it (as /compact does) re-arms the next crossing.
record 10 0 100 > "$T"
run "$(event s1 "$T")"
expect_silent "falling back under the threshold is silent"
if [ ! -e "$MARKERS/s1" ]; then ok "falling back under the threshold clears the marker"; else bad "marker survived the drop"; fi
record 0 0 200000 >> "$T"
run "$(event s1 "$T")"
expect_nudge "a second crossing after a drop nudges again" "200k"

# The newest record decides, not the largest.
{ record 0 0 400000; record 0 0 100; } > "$T"
run "$(event s5 "$T")"
expect_silent "the newest assistant record decides"

# A subagent record says nothing about the main session.
{ record 0 0 100; record 0 0 400000 true; } > "$T"
run "$(event s6 "$T")"
expect_silent "a sidechain record is ignored"

# A synthetic error record reports zeros: keep looking, and do not re-arm on it.
{ record 0 0 300000; record 0 0 0; } > "$T"
run "$(event s7 "$T")"
expect_nudge "a zero-usage record is skipped" "300k"

# A record of another type that happens to carry usage is not the context size.
{ record 0 0 100; printf '{"type":"api-request","message":{"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":900000}}}\n'; } > "$T"
run "$(event s8 "$T")"
expect_silent "a non-assistant record is ignored"

# At Stop the transcript may not yet hold this turn's records, as on a real first turn. Nothing
# is claimed for the crossing it did not see, so the next Stop still nudges.
printf '{"type":"user","message":{"content":"hi"}}\n' > "$T"
run "$(event s44 "$T")"
expect_silent "a transcript with no usage record yet is silent"
if [ ! -e "$MARKERS/s44" ]; then ok "a lagging transcript writes no marker"; else bad "a lagging transcript wrote a marker"; fi
record 0 0 200000 >> "$T"
run "$(event s44 "$T")"
expect_nudge "the next Stop nudges after a lagging transcript" "200k"

# A compaction discards what came before it: a size older than the boundary is not the context.
boundary() { printf '{"type":"system","subtype":"compact_boundary","isSidechain":%s}\n' "${1:-false}"; }
{ record 0 0 400000; boundary; } > "$T"
run "$(event s45 "$T")"
expect_silent "a compaction boundary as the newest record is silent"
if [ ! -e "$MARKERS/s45" ]; then ok "a compaction boundary writes no marker"; else bad "a compaction boundary wrote a marker"; fi
record 0 0 0 >> "$T"
run "$(event s46 "$T")"
expect_silent "a zero-usage record after a compaction boundary is silent"
{ record 0 0 400000; boundary; record 0 0 200000; } > "$T"
run "$(event s47 "$T")"
expect_nudge "a size after the boundary still counts" "200k"
boundary >> "$T"
run "$(event s47 "$T")"
expect_silent "a boundary after a nudge is silent"
if [ -e "$MARKERS/s47" ]; then ok "a boundary alone leaves a held marker for the next real size"; else bad "a boundary alone cleared the marker"; fi
{ record 0 0 400000; boundary true; } > "$T"
run "$(event s48 "$T")"
expect_nudge "a subagent's boundary says nothing about the main session" "400k"
{ record 0 0 400000; printf '{"type":"user","message":{"content":"compact_boundary"}}\n'; } > "$T"
run "$(event s49 "$T")"
expect_nudge "the word in a message is not a boundary" "400k"
{ record 0 0 400000; printf '{"type":"system","subtype":"turn_duration","usage":{}}\n'; } > "$T"
run "$(event s49b "$T")"
expect_nudge "a system record that is not a boundary is not one" "400k"
{ record 0 0 400000; printf '{"type":"user","subtype":"compact_boundary"}\n'; } > "$T"
run "$(event s49c "$T")"
expect_nudge "a boundary subtype on a non-system record is not a boundary" "400k"

# A long final response in the event must not break the read. The event carries it whole.
record 0 0 160000 > "$T"
long="$(python3 -I -c 'print("x" * 200000)')"
run "$(printf '{"session_id":"s9","transcript_path":"%s","last_assistant_message":"%s"}' "$T" "$long")"
expect_nudge "a long last_assistant_message still nudges" "160k"

# A transcript bigger than the tail: the partial first line is dropped, and a record older
# than the tail is out of scope (silent).
python3 -I - "$T" <<'PY'
import sys
pad = '{"type":"user","message":{"content":"' + "y" * 1024 + '"}}\n'
with open(sys.argv[1], "w") as f:
    f.write(pad * 3000)
    f.write('{"type":"assistant","message":{"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":170000}}}\n')
    f.write(pad * 10)
PY
run "$(event s10 "$T")"
expect_nudge "the last record is found in the tail of a large transcript" "170k"
python3 -I - "$T" <<'PY'
import sys
pad = '{"type":"user","message":{"content":"' + "y" * 1024 + '"}}\n'
with open(sys.argv[1], "w") as f:
    f.write('{"type":"assistant","message":{"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":170000}}}\n')
    f.write(pad * 3000)
PY
run "$(event s11 "$T")"
expect_silent "a record older than the tail is silent"

# Malformed or unreadable input is "no nudge": always exit 0, nothing printed, no marker.
record 0 0 500000 > "$T"
run ''
expect_silent "empty stdin is silent"
run 'not json {'
expect_silent "garbage stdin is silent"
run '[1,2,3]'
expect_silent "a non-object event is silent"
run '{"transcript_path":"'"$T"'"}'
expect_silent "a missing session_id is silent"
run '{"session_id":"s20"}'
expect_silent "a missing transcript_path is silent"
run '{"session_id":"s20","transcript_path":42}'
expect_silent "a non-string transcript_path is silent"
run "$(event s21 "$TMP/nope.jsonl")"
expect_silent "a missing transcript is silent"
run "$(event s22 "$TMP")"
expect_silent "a directory as the transcript is silent"
mkfifo "$TMP/fifo"
run "$(event s23 "$TMP/fifo")"
expect_silent "a FIFO as the transcript does not hang"

# A format change the hook can see is silence, not a wrong number or a crash.
drift() { # <label> <session> <transcript body>
  printf '%s\n' "$3" > "$T"
  run "$(event "$2" "$T")"
  expect_silent "format drift: $1"
}
drift "record is not an object" s30 '["usage"]'
drift "truncated record" s31 '{"type":"assistant","message":{"usage":{"input_tokens":900'
drift "no message" s32 '{"type":"assistant","usage":{"input_tokens":900000}}'
drift "message is a string" s33 '{"type":"assistant","message":"usage"}'
drift "usage is a list" s34 '{"type":"assistant","message":{"usage":[900000]}}'
drift "renamed token fields" s35 '{"type":"assistant","message":{"usage":{"prompt_tokens":900000}}}'
# Each bad field sits beside a good one that is over the threshold, so skipping or summing the
# bad one would nudge: one unfamiliar count voids the whole record.
drift "token count is a string" s36 '{"type":"assistant","message":{"usage":{"input_tokens":"9","cache_creation_input_tokens":0,"cache_read_input_tokens":500000}}}'
drift "token count is a bool" s37 '{"type":"assistant","message":{"usage":{"input_tokens":true,"cache_creation_input_tokens":0,"cache_read_input_tokens":500000}}}'
drift "token count is a float" s38 '{"type":"assistant","message":{"usage":{"input_tokens":9.5,"cache_creation_input_tokens":0,"cache_read_input_tokens":500000}}}'
drift "token count is negative" s39 '{"type":"assistant","message":{"usage":{"input_tokens":-1,"cache_creation_input_tokens":0,"cache_read_input_tokens":500000}}}'
# One renamed field beside two known ones. What is left is past the threshold, so summing it
# would print a wrong "about 200k".
drift "one token field renamed, the rest past the threshold" s42 '{"type":"assistant","message":{"usage":{"input_tokens":1,"cache_creation_input_tokens":200000,"cache_hit_tokens":500000}}}'
# What is left is under it, so summing it would clear a held marker and nudge again later.
record 0 0 200000 > "$T"
run "$(event s43 "$T")"
expect_nudge "a crossing before the rename" "200k"
drift "one token field renamed, the rest under the threshold" s43 '{"type":"assistant","message":{"usage":{"input_tokens":1,"cache_creation_input_tokens":1,"cache_hit_tokens":900000}}}'
if [ -e "$MARKERS/s43" ]; then ok "a renamed field leaves a held marker alone"; else bad "a renamed field cleared the marker"; fi
printf '\xff\xfe"usage"\x00\x01\n' > "$T"
run "$(event s40 "$T")"
expect_silent "format drift: binary garbage"

# The session id names a file: nothing that could leave the marker directory.
record 0 0 500000 > "$T"
run "$(event '../../../escape' "$T")"
expect_silent "a path-shaped session id is silent"
if [ ! -e "$PROJ/escape" ] && [ ! -e "$PROJ/.claude/escape" ]; then ok "a path-shaped id writes nothing"; else bad "marker escaped the directory"; fi

# A subagent's event is not the main session's.
run '{"session_id":"s41","transcript_path":"'"$T"'","agent_id":"a1","agent_type":"Explore"}'
expect_silent "an event with agent_id is silent"

# The off switch and the threshold.
for off in off OFF false no 0; do
  OUT="$(TRUEPPM_CONTEXT_NUDGE="$off" CLAUDE_PROJECT_DIR="$PROJ" bash "$HOOK" <<<"$(event "s50$off" "$T")" 2>&1)"; CODE=$?
  expect_silent "TRUEPPM_CONTEXT_NUDGE=$off is off"
done
record 0 0 1500 > "$T"
OUT="$(TRUEPPM_CONTEXT_NUDGE=1000 CLAUDE_PROJECT_DIR="$PROJ" bash "$HOOK" <<<"$(event s51 "$T")" 2>&1)"; CODE=$?
expect_nudge "TRUEPPM_CONTEXT_NUDGE=1000 lowers the threshold" "1k"
record 0 0 999 > "$T"
OUT="$(TRUEPPM_CONTEXT_NUDGE=500 CLAUDE_PROJECT_DIR="$PROJ" bash "$HOOK" <<<"$(event s53 "$T")" 2>&1)"; CODE=$?
expect_nudge "under 1000 tokens prints the count, not 0k" "about 999 tokens"
record 0 0 200000 > "$T"
OUT="$(TRUEPPM_CONTEXT_NUDGE=lots CLAUDE_PROJECT_DIR="$PROJ" bash "$HOOK" <<<"$(event s52 "$T")" 2>&1)"; CODE=$?
expect_nudge "a non-numeric threshold falls back to the default, not to off" "200k"

# Upstream's Stop example shows a ~/ transcript path.
mkdir -p "$TMP/home"
record 0 0 200000 > "$TMP/home/t.jsonl"
# shellcheck disable=SC2088  # The literal tilde is the case: the hook must expand it, not the shell.
OUT="$(HOME="$TMP/home" CLAUDE_PROJECT_DIR="$PROJ" bash "$HOOK" <<<"$(event s54 '~/t.jsonl')" 2>&1)"; CODE=$?
expect_nudge "a ~/ transcript path is expanded" "200k"

# No project dir, or a state dir that cannot take the marker: silent, not a nudge on every turn.
record 0 0 500000 > "$T"
OUT="$(env -u CLAUDE_PROJECT_DIR bash "$HOOK" <<<"$(event s60 "$T")" 2>&1)"; CODE=$?
expect_silent "no CLAUDE_PROJECT_DIR is silent"
P2="$TMP/proj2"; mkdir -p "$P2/.claude"; ln -s "$TMP/elsewhere" "$P2/.claude/state"; mkdir -p "$TMP/elsewhere"
OUT="$(CLAUDE_PROJECT_DIR="$P2" bash "$HOOK" <<<"$(event s61 "$T")" 2>&1)"; CODE=$?
expect_silent "a symlinked state directory is silent"
if [ -z "$(ls -A "$TMP/elsewhere")" ]; then ok "a symlinked state directory is not written through"; else bad "wrote through the symlink"; fi
if [ "$(id -u)" -ne 0 ]; then  # root ignores the mode bits, so CI as root cannot exercise it.
  P3="$TMP/proj3"; mkdir -p "$P3/.claude/state"; chmod 555 "$P3/.claude/state"
  OUT="$(CLAUDE_PROJECT_DIR="$P3" bash "$HOOK" <<<"$(event s62 "$T")" 2>&1)"; CODE=$?
  expect_silent "an unwritable state directory is silent"
  chmod 755 "$P3/.claude/state"
fi

# No python3: the hook still exits 0 silently. bash is called by its full path; PATH is empty.
BASH_BIN="$(command -v bash)"
OUT="$(PATH="$TMP/empty" CLAUDE_PROJECT_DIR="$PROJ" "$BASH_BIN" "$HOOK" <<<"$(event s63 "$T")" 2>&1)"; CODE=$?
expect_silent "no python3 is silent"

# A new marker removes those past the transcript retention, and keeps the rest.
mkdir -p "$MARKERS"
touch -t 200001010000 "$MARKERS/ancient"
touch "$MARKERS/recent"
run "$(event s70 "$T")"
expect_nudge "a nudge while old markers exist" "500k"
if [ ! -e "$MARKERS/ancient" ]; then ok "a marker past the retention is removed"; else bad "ancient marker kept"; fi
if [ -e "$MARKERS/recent" ]; then ok "a recent marker is kept"; else bad "recent marker removed"; fi

# Wiring: tests call the script directly, so deleting the registration would leave them green.
if python3 -I - "$REPO/.claude/settings.json" <<'PY'
import json, sys
stop = json.load(open(sys.argv[1]))["hooks"]["Stop"]
hooks = [h for entry in stop for h in entry["hooks"]]
match = [h for h in hooks if h["command"].endswith('.claude/hooks/context-nudge.sh"')]
assert len(match) == 1 and match[0]["type"] == "command" and match[0].get("timeout"), match
PY
then ok "settings.json registers the hook on Stop, with a timeout"; else bad "the Stop registration is missing or wrong"; fi
if [ -f "$REPO/.claude/hooks/context-nudge.sh" ]; then ok "the hook file exists (registered via bash, no exec bit needed)"; else bad "the hook file is missing"; fi

if [ "$rc" -eq 0 ]; then echo "context-nudge.test.sh: all passed"; else echo "context-nudge.test.sh: FAILED" >&2; fi
exit "$rc"
