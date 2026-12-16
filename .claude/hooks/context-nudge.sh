#!/usr/bin/env bash
# .claude/hooks/context-nudge.sh — Stop: tell the user once when the main session's context
# has grown past a threshold (#4870, ported from macrodream/blueprint#347). Every turn
# re-reads the whole context, so a session carried into the next issue pays for the old one on
# every later turn.
#
# Advisory only. It always exits 0 and never returns `decision` or `additionalContext`, so it
# cannot keep a turn going. The one output is `systemMessage`, shown to the person who types
# /clear or /compact; Claude cannot run either, and a line in Claude's context would itself
# add to the cost. It prints the token count and the suggestion, never transcript contents.
#
# Why it reads the transcript: no per-turn hook event carries the context size. Only
# SessionStart on resume or fork, and the model-switch events, get `context_tokens`; the status line
# gets `context_window`, but it is display-only and a project `statusLine` would override
# each person's own. So this reads the last assistant record's `message.usage` near the end
# of `transcript_path`, adding input and cache tokens (the status line's formula).
# cc-claim: https://code.claude.com/docs/en/hooks checked: 2026-11-02
# cc-claim: https://code.claude.com/docs/en/statusline checked: 2026-11-02
#
# That record format is not a contract. Upstream: "The entry format is internal to Claude Code
# and changes between versions, so scripts that parse these files directly can break on any
# release." So a format change should mean silence: a missing, malformed or unfamiliar field is
# "no nudge", the state before this hook existed, and it leaves a held marker alone. A change
# this cannot detect, such as a new token field the sum should count, can misstate the size.
# cc-claim: https://code.claude.com/docs/en/sessions checked: 2026-11-02
#
# The transcript is written asynchronously and may not yet hold the turn's last messages, so a
# read can see the previous turn's size, or on a first turn no size at all. Neither writes a
# marker for a crossing it did not see, so at worst the nudge comes one turn late. A compaction
# boundary reached before any usage record is also silent: the sizes older than it are gone, and
# reading past it would suggest /compact right after one.
# cc-claim: https://code.claude.com/docs/en/hooks checked: 2026-11-02
#
# Not on every turn: one marker per session in .claude/state/context-nudge/ (gitignored) holds
# the nudge until the context falls back under the threshold, as after /compact. /clear starts
# a new session, so it starts clean. The marker is written before the message prints: if it
# cannot be written, stay silent rather than repeat on every turn. Markers older than the
# default 30-day transcript retention are removed when a new one is written.
#
# TRUEPPM_CONTEXT_NUDGE: off, 0, false or no turns it off; a positive integer is the
# threshold in tokens; anything else means the default of 150000 (provisional).
# Documented in docs/harness/stop-hooks.md.

set -uo pipefail

python3 -I -c '
import json, os, re, stat, sys, time

DEFAULT_LIMIT = 150000
MAX_EVENT_BYTES = 8 * 1024 * 1024  # The event carries the whole last_assistant_message.
TAIL_BYTES = 2 * 1024 * 1024  # The last usage record sat at most 258 KB from the end in 183 real files.
MARKER_MAX_AGE = 30 * 86400


def limit_from_env():
    raw = os.environ.get("TRUEPPM_CONTEXT_NUDGE", "").strip().lower()
    if raw in ("off", "false", "no"):
        return None
    if raw.isascii() and raw.isdigit():
        return int(raw) or None
    return DEFAULT_LIMIT


def context_tokens(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)  # NONBLOCK: never hang on a FIFO.
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode):
            return None
        start = max(0, info.st_size - TAIL_BYTES)
        f.seek(start)
        lines = f.read(TAIL_BYTES).split(b"\n")
    if start:
        lines = lines[1:]  # The first line of a tail is usually partial.
    for line in reversed(lines):
        if b"\"usage\"" not in line and b"\"compact_boundary\"" not in line:
            continue
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict) or record.get("isSidechain") is True:
            continue
        if record.get("type") == "system" and record.get("subtype") == "compact_boundary":
            return None
        if record.get("type") != "assistant":
            continue
        message = record.get("message")
        usage = message.get("usage") if isinstance(message, dict) else None
        if not isinstance(usage, dict):
            continue
        total = 0
        for key in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"):
            value = usage.get(key)  # Missing means renamed: summing the rest would misstate the size.
            if type(value) is not int or value < 0:
                return None
            total += value
        if total > 0:  # A synthetic error record reports zeros; it says nothing about the size.
            return total
    return None


def prune(directory):
    cutoff = time.time() - MARKER_MAX_AGE
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                if entry.is_file(follow_symlinks=False) and entry.stat(follow_symlinks=False).st_mtime < cutoff:
                    os.unlink(entry.path)
    except OSError:
        pass


def main():
    limit = limit_from_env()
    if limit is None:
        return
    event = json.loads(sys.stdin.buffer.read(MAX_EVENT_BYTES))
    if not isinstance(event, dict) or event.get("agent_id"):
        return
    session = event.get("session_id")
    path = event.get("transcript_path")
    root = os.environ.get("CLAUDE_PROJECT_DIR", "")
    if not isinstance(session, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", session):
        return  # The id names the marker file: nothing that could leave the directory.
    if not isinstance(path, str) or not path or not root or not os.path.isdir(root):
        return

    tokens = context_tokens(os.path.expanduser(path))
    if tokens is None:
        return

    state = os.path.join(root, ".claude", "state")
    directory = os.path.join(state, "context-nudge")
    if os.path.islink(state) or os.path.islink(directory):
        return
    marker = os.path.join(directory, session)
    if tokens < limit:
        try:
            os.unlink(marker)  # Back under the threshold: the next crossing nudges again.
        except FileNotFoundError:
            pass
        return

    os.makedirs(directory, exist_ok=True)
    try:
        os.close(os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    except FileExistsError:
        return
    prune(directory)
    size = "%dk" % (tokens // 1000) if tokens >= 1000 else str(tokens)  # A low threshold: never "0k".
    print(json.dumps({
        "systemMessage": (
            "Context is about %s tokens, and every turn re-reads all of it. "
            "Between issues, use /clear; at a logical break, use /compact." % size
        )
    }))


try:
    main()
except Exception:
    pass  # Advisory: a failure of any kind is no nudge.
' 2>/dev/null

exit 0
