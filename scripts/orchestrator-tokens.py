#!/usr/bin/env python3
"""scripts/orchestrator-tokens.py - the orchestrating session's own token usage over a
time window, for the `orchestrator-tokens: <N>` MR ledger line.

Why this exists. The orchestrating session, which re-reads its always-loaded instructions on
every turn, was invisible to the ledger, so it understated per-MR cost. This sums that
session's usage from its transcript between two instants (the implementer's spawn and the MR
go-ahead) and prints one ledger line. It is session spend over the window, not attribution to
the MR. The subagents' own usage is the
`subagent-tokens:` line (scripts/subagent-tokens.py), summed per
response in the same unit, so the two figures are comparable.

Input: a Claude Code session transcript, JSON Lines. Format as observed on 2026-11-02 (it
is not a documented interface, so the parser is defensive): one JSON object per line;
entries with `"type": "assistant"` carry `timestamp` (ISO 8601, UTC `Z`), `isSidechain`,
and `message.id` plus `message.usage` with `input_tokens`, `cache_creation_input_tokens`,
`cache_read_input_tokens`, `output_tokens`. One API response is written as several entries
with the same `message.id` and identical usage, so usage is counted once per id. Subagent
turns were in separate files under `<session-id>/subagents/`, not in this file; an entry
marked `isSidechain: true` is still excluded, so the figure never overlaps `subagent-tokens:`.
The parser lives in scripts/lib/transcript_usage.py, shared with subagent-tokens.py.

The sum is input + cache-write + cache-read + output tokens, per response.

The transcript is untrusted data: a malformed line, an entry with a non-integer usage
field, or an unparseable timestamp is skipped and counted on stderr, never fatal.

Usage:
  python3 scripts/orchestrator-tokens.py [<transcript.jsonl | session-id>]
         [--since <ISO 8601>] [--until <ISO 8601>] [--projects-dir <dir>]
  python3 scripts/orchestrator-tokens.py --self-test

  With no positional argument, the session id is read from $CLAUDE_CODE_SESSION_ID (set in
  the session's shell, observed 2026-11-02). A session id is resolved to exactly one
  `<projects-dir>/*/<id>.jsonl` (default projects dir: $CLAUDE_CONFIG_DIR/projects, else ~/.claude/projects). --since and
  --until are inclusive and must carry a zone (`Z` or `+hh:mm`): a naive time would be read
  in the wrong zone silently. Take them from `date -u +%Y-%m-%dT%H:%M:%SZ`.

  The cost-ledger setting is asked first (`scripts/cost-ledger enabled`):
  when it is off or unreadable this prints nothing and opens no transcript.

Output: `orchestrator-tokens: <N>` on stdout; the breakdown, skip counts and one
        `orchestrator-tokens: model <id> <N>` line per model on stderr.
Exit:   0 measured; a transcript read successfully with no orchestrator message in the window
        prints `orchestrator-tokens: 0` (a measured 0: the orchestrator may genuinely have been idle
        while subagents ran, #4918), with a note on stderr - 1 unused - 2 usage error, unreadable input,
        or a transcript that opened but cannot be measured (#5217): no line that parses as a JSON
        object (zero bytes, whitespace only, only a truncated line), or no usage in the window and
        a line that could be that usage (not JSON, no valid timestamp, or bad usage in the window;
        not a bad sidechain or outside-window entry). That is never the measured 0: exit 2 prints no ledger line, so a
        consumer tells "read and empty" (exit 0, `orchestrator-tokens: 0`) from "unmeasured" (exit 2)
        - 3 the cost ledger is off or its setting is unreadable (nothing read, nothing printed)
"""

import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "lib"))
# The parser is shared with subagent-tokens.py; re-exported under the old names.
from transcript_usage import (  # noqa: E402,F401
    FIELDS,
    default_projects_dir,
    measure_detail,
    parse_time,
    unmeasured,
    usage_of,
)

SESSION_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z_-]{0,127}\Z")


def resolve(arg, projects_dir):
    """A transcript path for a file path or a session id; raises ValueError."""
    if os.path.isfile(arg):
        return arg
    if not SESSION_RE.match(arg):
        raise ValueError("not a readable file or a session id: %r" % arg)
    hits = sorted(
        glob.glob(os.path.join(glob.escape(projects_dir), "*", arg + ".jsonl"))
    )
    if len(hits) != 1:
        raise ValueError(
            "session %s: %d transcripts under %s (need exactly 1)"
            % (arg, len(hits), projects_dir)
        )
    return hits[0]


def ledger_enabled():
    """scripts/cost-ledger enabled: 0 on, 1 off, 2 unreadable (anything else counts as unreadable)."""
    try:
        return subprocess.run(
            [sys.executable, os.path.join(HERE, "cost-ledger"), "enabled"],
            capture_output=True,
            timeout=30,
        ).returncode
    except (OSError, subprocess.SubprocessError):
        return 2


def run(argv, out=sys.stdout, err=sys.stderr, enabled=ledger_enabled):
    # Defense in depth: /mr and /wave skip this script when the ledger
    # is off, and it still refuses to open a transcript on its own.
    state = enabled()
    if state != 0:
        print(
            "cost ledger %s: nothing read, nothing recorded (scripts/cost-ledger status)"
            % ("off" if state == 1 else "setting unreadable"),
            file=err,
        )
        return 3
    target, since, until = None, None, None
    projects_dir = default_projects_dir()
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--since", "--until", "--projects-dir"):
            if i + 1 >= len(argv):
                print("usage: %s needs a value" % a, file=err)
                return 2
            v = argv[i + 1]
            if a == "--projects-dir":
                projects_dir = v
            else:
                t = parse_time(v)
                if t is None:
                    print(
                        "usage: %s %r is not ISO 8601 with a zone (use `date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ`)"
                        % (a, v),
                        file=err,
                    )
                    return 2
                if a == "--since":
                    since = t
                else:
                    until = t
            i += 2
            continue
        if a.startswith("-") or target is not None:
            print(
                "usage: orchestrator-tokens.py [<transcript|session-id>] [--since T] [--until T]",
                file=err,
            )
            return 2
        target = a
        i += 1
    if since and until and since > until:
        print("usage: --since is after --until", file=err)
        return 2
    if target is None:
        target = os.environ.get("CLAUDE_CODE_SESSION_ID", "")
        if not target:
            print(
                "usage: no transcript or session id given and $CLAUDE_CODE_SESSION_ID is unset",
                file=err,
            )
            return 2
    try:
        path = resolve(target, projects_dir)
        with open(path, encoding="utf-8", errors="replace") as f:
            totals, stats, per_model = measure_detail(f, since, until)
    except (OSError, ValueError) as e:
        print("ERROR: %s" % e, file=err)
        return 2
    print(
        "orchestrator-tokens: %d messages (input %d, cache-write %d, cache-read %d, output %d); "
        "skipped %d malformed, %d sidechain, %d duplicate message ids, %d outside the window, %d empty"
        % (
            (stats["messages"],)
            + tuple(totals)
            + (
                stats["malformed"],
                stats["sidechain"],
                stats["duplicate"],
                stats["outside"],
                stats["empty"],
            )
        ),
        file=err,
    )
    # Per-model split, read by scripts/cost-table.py --split; the stdout
    # ledger line is unchanged. The model name is sanitized by the shared parser.
    for model in sorted(per_model):
        print(
            "orchestrator-tokens: model %s %d" % (model, sum(per_model[model])),
            file=err,
        )
    if unmeasured(stats):
        # #5217 (visiban#2810): opened but not measured. Exit 2 like an unreadable file, never the
        # measured 0 below: a damaged transcript's "no usage" would make a partial cost read as whole.
        print(
            "ERROR: the orchestrator window could not be measured: the transcript holds no parseable "
            "entry, or it holds no usage in the window and a damaged line that could be that usage",
            file=err,
        )
        return 2
    if stats["messages"] == 0:
        print(
            "note: no orchestrator usage in the window (measured 0); check --since/--until if that is unexpected",
            file=err,
        )
    print("orchestrator-tokens: %d" % sum(totals), file=out)
    return 0


def self_test():

    def entry(mid, ts, usage, side=False, typ="assistant"):
        return json.dumps(
            {
                "type": typ,
                "isSidechain": side,
                "timestamp": ts,
                "message": {"id": mid, "usage": usage},
            }
        )

    def u(i, cw, cr, o):
        return {
            "input_tokens": i,
            "cache_creation_input_tokens": cw,
            "cache_read_input_tokens": cr,
            "output_tokens": o,
            "service_tier": "standard",
        }

    lines = [
        entry("m1", "2026-11-01T10:00:00.000Z", u(1, 10, 100, 1000)),  # in: 1111
        entry("m1", "2026-11-01T10:00:00.500Z", u(1, 10, 100, 1000)),  # duplicate id
        entry("m2", "2026-11-01T11:00:00Z", u(2, 20, 200, 2000)),  # in: 2222
        entry("m3", "2026-11-01T11:30:00Z", u(5, 5, 5, 5), side=True),  # sidechain
        entry("m4", "2026-11-01T09:59:59Z", u(9, 9, 9, 9)),  # before window
        entry("m5", "2026-11-01T12:00:01Z", u(9, 9, 9, 9)),  # after window
        entry(
            "m11", "2026-11-01T12:00:00Z", u(1, 1, 1, 1)
        ),  # exactly at --until: inclusive, 4
        entry("m6", "2026-11-01T10:30:00Z", u("5", 0, 0, 0)),  # string field
        entry("m7", "not a time", u(1, 1, 1, 1)),  # bad timestamp
        entry("m8", "2026-11-01T10:30:00Z", u(True, 0, 0, 0)),  # bool field
        entry("m9", "2026-11-01T10:30:00Z", u(1, 1, 1, 1), typ="user"),  # not assistant
        json.dumps(
            {
                "type": "assistant",
                "timestamp": "2026-11-01T10:30:00Z",
                "message": {"id": "m10"},
            }
        ),
        "{this is not json",
        "",
        json.dumps(["a", "list"]),
        json.dumps(
            {
                "type": "assistant",
                "timestamp": "2026-11-01T10:31:00+00:00",
                "message": {"usage": {"input_tokens": 3, "output_tokens": 4}},
            }
        ),  # no id, partial: 7
        "x" * 200000,  # long junk line
        "[" * 200000,  # deep nesting
    ]
    fails, ran = [], []

    def check(name, cond, detail=""):
        ran.append(name)
        if not cond:
            fails.append("%s %s" % (name, detail))

    tmp = tempfile.mkdtemp(prefix="orch-tokens-")
    try:
        _self_test_cases(tmp, lines, check)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    if fails:
        for f in fails:
            print("self-test FAIL: " + f, file=sys.stderr)
        return 1
    print("self-test OK (%d checks)" % len(ran))
    return 0


def _self_test_cases(tmp, lines, check):
    import io

    proj = os.path.join(tmp, "projects", "-some-repo")
    os.makedirs(proj)
    sid = "0f0e0d0c-1111-2222-3333-444455556666"
    path = os.path.join(proj, sid + ".jsonl")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")

    def call(*args, env_sid=None, enabled=lambda: 0):
        o, e = io.StringIO(), io.StringIO()
        old = os.environ.get("CLAUDE_CODE_SESSION_ID")
        if env_sid is None:
            os.environ.pop("CLAUDE_CODE_SESSION_ID", None)
        else:
            os.environ["CLAUDE_CODE_SESSION_ID"] = env_sid
        try:
            rc = run(list(args), o, e, enabled=enabled)
        finally:
            if old is None:
                os.environ.pop("CLAUDE_CODE_SESSION_ID", None)
            else:
                os.environ["CLAUDE_CODE_SESSION_ID"] = old
        return rc, o.getvalue(), e.getvalue()

    win = ("--since", "2026-11-01T10:00:00Z", "--until", "2026-11-01T12:00:00Z")
    rc, out, err = call(path, *win)
    check(
        "windowed sum",
        rc == 0 and out.strip() == "orchestrator-tokens: 3344",
        repr((rc, out, err)),
    )
    check(
        "skip counts reported",
        "skipped 6 malformed, 1 sidechain, 1 duplicate message ids, 2 outside" in err,
        err,
    )
    check(
        "per-model split on stderr, stdout unchanged",
        "orchestrator-tokens: model unknown 3344\n" in err and out.count("\n") == 1,
        repr((out, err)),
    )
    rc, out, _ = call(path)
    check(
        "no window counts everything but sidechain and malformed",
        rc == 0 and out.strip() == "orchestrator-tokens: %d" % (3344 + 36 + 36),
        repr(out),
    )
    rc, out, _ = call(sid, "--projects-dir", os.path.join(tmp, "projects"), *win)
    check(
        "session id resolves under --projects-dir",
        rc == 0 and out.strip().endswith(" 3344"),
        repr(out),
    )
    rc, out, _ = call(
        "--projects-dir", os.path.join(tmp, "projects"), *win, env_sid=sid
    )
    check(
        "session id from $CLAUDE_CODE_SESSION_ID",
        rc == 0 and out.strip().endswith(" 3344"),
        repr(out),
    )
    # The fixture holds malformed lines, so an empty window of IT is unmeasured (#5217); a clean
    # transcript's empty window is the measured 0 of #4918.
    clean = os.path.join(tmp, "clean.jsonl")
    with open(clean, "w", encoding="utf-8") as f:
        f.write(lines[0] + "\n")
    rc, out, err = call(clean, "--since", "2027-01-01T00:00:00Z")
    check(
        "empty window is a measured 0 (exit 0, orchestrator-tokens: 0), never a missing line",
        rc == 0 and out == "orchestrator-tokens: 0\n" and "measured 0" in err,
        repr((rc, out)),
    )
    rc, out, err = call(path, "--since", "2027-01-01T00:00:00Z")
    check(
        "#5217: no usage in the window plus a malformed line is unmeasured (exit 2), not a measured 0",
        rc == 2
        and out == ""
        and "could not be measured" in err
        and "measured 0" not in err,
        repr((rc, out, err)),
    )
    for label, text in (
        ("a transcript of only a truncated line", '{"type": "assistant", "timest'),
        ("a zero-byte transcript", ""),
        ("a whitespace-only transcript", " \n\n\t\n"),
        ("a transcript of only non-object JSON lines", '[1, 2]\n"text"\n'),
    ):
        bad = os.path.join(tmp, "unmeasured-5217.jsonl")
        with open(bad, "w", encoding="utf-8") as f:
            f.write(text)
        rc, out, err = call(bad, *win)
        check(
            "#5217: %s is unmeasured (exit 2): no ledger line, never a measured 0"
            % label,
            rc == 2
            and out == ""
            and "could not be measured" in err
            and "measured 0" not in err,
            repr((rc, out, err)),
        )
    for name, args in [
        ("unreadable file", (os.path.join(tmp, "missing.jsonl"),)),
        (
            "unknown session id",
            ("deadbeef", "--projects-dir", os.path.join(tmp, "projects")),
        ),
        (
            "path-like session id",
            ("../-some-repo/" + sid, "--projects-dir", os.path.join(tmp, "projects")),
        ),
        ("naive --since", (path, "--since", "2026-11-01T10:00:00")),
        ("garbage --until", (path, "--until", "yesterday")),
        (
            "--since after --until",
            (
                path,
                "--since",
                "2026-11-02T00:00:00Z",
                "--until",
                "2026-11-01T00:00:00Z",
            ),
        ),
        ("missing value", (path, "--since")),
        ("unknown flag", (path, "--bogus")),
        ("no target, no env", ("--projects-dir", os.path.join(tmp, "projects"))),
    ]:
        rc, out, _ = call(*args)
        check("exit 2: " + name, rc == 2 and out == "", repr((rc, out)))
    # A directory named like a transcript is unreadable, not a crash.
    os.makedirs(os.path.join(tmp, "dir.jsonl"))
    rc, out, _ = call(os.path.join(tmp, "dir.jsonl"))
    check("exit 2: directory", rc == 2 and out == "", repr((rc, out)))
    # Negative control: the same unreadable input exits 2 with the
    # ledger on, so a 3 with it off proves the read was never attempted.
    missing = os.path.join(tmp, "missing.jsonl")
    rc, out, _ = call(missing, enabled=lambda: 0)
    check(
        "ledger on: an unreadable path is read and fails (exit 2)",
        rc == 2 and out == "",
        repr((rc, out)),
    )
    for state, word in ((1, "off"), (2, "unreadable")):
        rc, out, err = call(missing, enabled=lambda s=state: s)
        check(
            "ledger %s: exit 3, empty stdout, nothing opened" % word,
            rc == 3 and out == "" and "nothing read" in err,
            repr((rc, out, err)),
        )
        rc, out, _ = call(path, *win, enabled=lambda s=state: s)
        check(
            "ledger %s: a readable transcript is not read either" % word,
            rc == 3 and out == "",
            repr((rc, out)),
        )
    check("the default gate asks scripts/cost-ledger", ledger_enabled() in (0, 1, 2))

    # Only a line that could be this window's usage makes an idle window unmeasured (#5217).
    def entry(mid, ts, usage, side=False):
        return json.dumps(
            {
                "type": "assistant",
                "isSidechain": side,
                "timestamp": ts,
                "message": {"id": mid, "usage": usage},
            }
        )

    def u(i, cw, cr, o):
        return {
            "input_tokens": i,
            "cache_creation_input_tokens": cw,
            "cache_read_input_tokens": cr,
            "output_tokens": o,
        }

    idle = entry(
        "k1", "2026-11-01T09:00:00Z", u(1, 1, 1, 1)
    )  # clean, before the window
    for label, extra, want in (
        (
            "bad usage before the window",
            u("5", 0, 0, 0),
            ("2026-11-01T09:30:00Z", False),
        ),
        (
            "bad usage after the window",
            u("5", 0, 0, 0),
            ("2026-11-01T13:00:00Z", False),
        ),
        (
            "bad sidechain usage in the window",
            u("5", 0, 0, 0),
            ("2026-11-01T10:30:00Z", True),
        ),
        ("a sidechain entry with no valid time", u(1, 1, 1, 1), ("not a time", True)),
        ("bad usage in the window", u("5", 0, 0, 0), ("2026-11-01T10:30:00Z", False)),
        ("bad usage with no valid time", u("5", 0, 0, 0), ("not a time", False)),
        ("an entry with no valid time", u(1, 1, 1, 1), ("not a time", False)),
    ):
        mixed = os.path.join(tmp, "placed-5217.jsonl")
        with open(mixed, "w", encoding="utf-8") as f:
            f.write(idle + "\n" + entry("k2", want[0], extra, side=want[1]) + "\n")
        rc, out, err = call(mixed, *win)
        measured = "before" in label or "after" in label or "sidechain" in label
        check(
            "#5217: no usage plus %s is %s"
            % (label, "a measured 0" if measured else "unmeasured"),
            (rc == 0 and out == "orchestrator-tokens: 0\n" and "1 " in err)
            if measured
            else (rc == 2 and out == "" and "could not be measured" in err),
            repr((rc, out, err)),
        )

    # An in-window entry whose `message` is not an object may be the window's usage (#5217).
    mpath = os.path.join(tmp, "message-5217.jsonl")
    with open(mpath, "w", encoding="utf-8") as f:
        bad = {
            "type": "assistant",
            "isSidechain": False,
            "timestamp": "2026-11-01T10:30:00Z",
            "message": "x",
        }
        f.write(idle + "\n" + json.dumps(bad) + "\n")
    rc, out, err = call(mpath, *win)
    check(
        "#5217: no usage plus a non-object message in the window is unmeasured",
        rc == 2 and out == "" and "could not be measured" in err,
        repr((rc, out, err)),
    )

    # An all-zero `<synthetic>` response (written on an interrupt or error) is dropped, so it can
    # not become a phantom `model unknown 0` line in the split (macrodream/blueprint#387).
    def with_model(mid, ts, usage, model):
        return json.dumps(
            {
                "type": "assistant",
                "isSidechain": False,
                "timestamp": ts,
                "message": {"id": mid, "model": model, "usage": usage},
            }
        )

    zpath = os.path.join(tmp, "zero.jsonl")
    zero = {
        "input_tokens": 0,
        "cache_creation_input_tokens": 0,
        "cache_read_input_tokens": 0,
        "output_tokens": 0,
    }
    with open(zpath, "w", encoding="utf-8") as f:
        f.write(
            "\n".join(
                [
                    with_model(
                        "a1",
                        "2026-11-01T10:00:00Z",
                        {"input_tokens": 5, "output_tokens": 5},
                        "claude-opus-5-5",
                    ),
                    with_model("z1", "2026-11-01T10:01:00Z", zero, "<synthetic>"),
                ]
            )
            + "\n"
        )
    rc, out, err = call(zpath)
    check(
        "an all-zero <synthetic> response adds no model line and is counted as empty",
        rc == 0
        and out == "orchestrator-tokens: 10\n"
        and "model unknown" not in err
        and "orchestrator-tokens: model claude-opus-5-5 10\n" in err
        and "1 empty" in err,
        repr((out, err)),
    )
    with open(zpath, "w", encoding="utf-8") as f:
        f.write(with_model("z1", "2026-11-01T10:01:00Z", zero, "<synthetic>") + "\n")
    rc, out, err = call(zpath)
    check(
        "a window holding only empty responses is a measured 0",
        rc == 0 and out == "orchestrator-tokens: 0\n",
        repr((rc, out)),
    )


def main(argv):
    if argv[:1] == ["--self-test"]:
        return self_test()
    return run(argv)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
