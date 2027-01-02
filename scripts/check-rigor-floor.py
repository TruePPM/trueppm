#!/usr/bin/env python3
"""Fail an MR that touches a rigor-floor path without a strict `## Gates` ledger (#4874).

Why: release, security-gate, image-signing and CI-image changes have the highest blast radius
in the repo, and nothing else stopped them shipping through the lightest gate path. The floor is
`.claude/rigor.json`; what strict requires is in docs/harness/rigor.md. Ported from
macrodream/blueprint#234, reduced to one level.

The floor is read from the MR's BASE version of the config (HEAD's only when the base has
none), so an MR that removes an entry is still held to it. The MR description is read only when
the floor is hit. Anything that cannot be decided is exit 2: this check never passes blind.

Usage:  check-rigor-floor.py [--base <rev>] [--file <description.md>]
        check-rigor-floor.py --list [--base <rev>]    floor hits only, no ledger
        check-rigor-floor.py --self-test
Exit:   0 clean or not applicable, 1 ledger below the floor, 2 cannot decide
"""

import contextlib
import email.message
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "lib"))
sys.dont_write_bytecode = True
import forge_http  # noqa: E402
import ledger_lines  # noqa: E402

CONFIG = ".claude/rigor.json"
GATE_RE = re.compile(r"^\s*(?:[-*]\s*)?gate:\s*([A-Za-z0-9_/-]+)\s+[—-]\s*(.+)$")
RIGOR_RE = re.compile(r"^\s*(?:[-*]\s*)?rigor:\s*strict\b", re.I)
MODEL_RE = re.compile(r"opus(?:[ -]?[\d.]+)?")
FIELD_SPLIT = re.compile(r"[;,]")
# Must have run (a user's skip with a reason aside): no diff on the floor is out of their scope.
MUST_RUN = ("completeness-check", "regression-check", "security-review")
# The rest of the pre-MR batch: each needs a line, and n/a with a reason is a normal answer.
BATCH = ("rbac-check", "perf-check", "broadcast-check", "migration-check")


# Repo scripts a tag-pipeline block runs that are deliberately NOT on the floor, with why. The
# self-test fails on any other script a tag block references that no `strict` glob covers.
TAG_SCRIPT_EXEMPT = {
    "scripts/check-mermaid-rendered.sh": "docs build assertion; uploads nothing",
    "scripts/ci/fetch-conformance-inputs.py": "conformance report input; uploads nothing itself",
    "scripts/gen-scheduler-conformance-report.py": "conformance report; uploads nothing itself",
}
SCRIPT_REF_RE = re.compile(r"(?<![\w.-])(scripts/[\w./-]+\.(?:sh|py|json))")


class Undecidable(Exception):
    """No verdict can be reached: exit 2, never a pass."""


def git(cwd, *args):
    r = subprocess.run(
        ["git", *args], cwd=cwd, capture_output=True, text=True, errors="replace"
    )
    if r.returncode:
        raise Undecidable(
            "git %s failed: %s" % (" ".join(args), r.stderr.strip() or r.returncode)
        )
    return r.stdout


def show(cwd, rev, path):
    """The file at a revision, or "" when it does not exist there."""
    r = subprocess.run(
        ["git", "show", "%s:%s" % (rev, path)],
        cwd=cwd,
        capture_output=True,
        text=True,
        errors="replace",
    )
    return r.stdout if r.returncode == 0 else ""


def glob_re(pattern):
    parts = re.split(r"(\*\*/|\*\*|\*|\?)", pattern)
    tokens = {"**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]"}
    return re.compile(
        r"\A" + "".join(tokens.get(p, re.escape(p)) for p in parts) + r"\Z", re.S
    )


def parse_config(text):
    try:
        data = json.loads(text)
        strict, tag_jobs = data["strict"], data.get("tag_jobs", [])
        ci_jobs = data.get("ci_jobs", [])
        content = [
            (glob_re(c["paths"]), re.compile(c["pattern"]))
            for c in data.get("content", [])
        ]
        if not strict or not all(
            isinstance(g, str) and g for g in strict + tag_jobs + ci_jobs
        ):
            raise ValueError(
                "`strict` and `tag_jobs` are lists of globs, `strict` not empty"
            )
    except (ValueError, KeyError, TypeError, re.error) as e:
        raise Undecidable("%s is not valid: %s" % (CONFIG, e))
    unknown = sorted(set(data) - {"_doc", "strict", "tag_jobs", "ci_jobs", "content"})
    if unknown:  # A misspelled key would silently drop its entries.
        raise Undecidable("%s: unknown key(s) %s" % (CONFIG, ", ".join(unknown)))
    return (
        [glob_re(g) for g in strict],
        [glob_re(g) for g in tag_jobs],
        ci_jobs,
        content,
    )


def split_blocks(text):
    """{name: lines} for every top-level CI block, comments and blank lines dropped."""
    blocks = {}
    name = None
    for line in text.splitlines():
        m = re.match(r"([^\s#\-][^#]*?):(?:\s|$)", line)
        if m:
            name = m.group(1)
            blocks[name] = []
        if name and line.strip() and not line.lstrip().startswith("#"):
            blocks[name].append(line)
    return blocks


def named_blocks(text, names):
    """The blocks called `names`: the floor guards its own job like a tag job."""
    blocks = split_blocks(text)
    return {n: blocks.get(n) for n in names}


def tag_blocks(text):
    """{name: block} for every top-level CI block a tag pipeline runs or inherits from."""
    blocks = split_blocks(text)

    def on_tags(lines):
        for i, line in enumerate(lines):
            if re.match(r"\s*-\s*if:.*CI_COMMIT_TAG", line):
                after = lines[i + 1] if i + 1 < len(lines) else ""
                if not re.match(r"\s*when:\s*never", after):
                    return True
        return False

    anchors = {
        m.group(1): n
        for n, b in blocks.items()
        if b and (m := re.search(r":\s+&(\S+)\s*$", b[0]))
    }

    def refs(name):
        """The blocks `name` extends, `!reference`s, or pulls in through a YAML alias."""
        body = "\n".join(blocks[name])
        found = re.findall(r"(?:extends:|!reference)([^\n]*(?:\n\s+-\s[^\n]*)*)", body)
        named = {
            other
            for other in blocks
            if any(
                re.search(r"(?<![\w.:-])%s(?![\w.:-])" % re.escape(other), r)
                for r in found
            )
        }
        aliased = {
            anchors[a]
            for a in re.findall(r"(?:<<:\s*|:\s+|-\s+)\*([\w.-]+)", body)
            if a in anchors
        }
        return (named | aliased) - {name}

    uses = {n: refs(n) for n in blocks}
    wanted = {n for n, b in blocks.items() if on_tags(b)}
    # First the jobs that take their rules from a tag block, then everything any of those
    # inherits from: both are part of what a tag pipeline runs.
    while grown := {n for n in blocks if n not in wanted and uses[n] & wanted}:
        wanted |= grown
    while grown := {o for n in wanted for o in uses[n]} - wanted:
        wanted |= grown
    return {n: blocks[n] for n in wanted}


def changed_lines(cwd, base, path):
    out = git(cwd, "diff", "--no-renames", "--unified=0", base + "...HEAD", "--", path)
    return [
        ln[1:]
        for ln in out.splitlines()
        if ln[:1] in "+-" and not ln.startswith(("+++", "---"))
    ]


def floor_hits(cwd, base):
    sha = git(
        cwd, "rev-parse", "--verify", "--end-of-options", base + "^{commit}"
    ).strip()
    text = show(cwd, sha, CONFIG)
    if not text:  # The MR that adds the floor is judged by the floor it adds.
        try:
            with open(os.path.join(cwd, CONFIG), encoding="utf-8") as f:
                text = f.read()
        except OSError:
            raise Undecidable(
                "%s exists neither at base %s nor in the tree" % (CONFIG, sha[:12])
            )
    strict, tag_files, ci_jobs, content = parse_config(text)
    mb = git(cwd, "merge-base", sha, "HEAD").strip()
    # -z: git otherwise quotes unusual paths, and the quoted form matches no glob.
    changed = [
        p
        for p in git(
            cwd, "diff", "-z", "--name-only", "--no-renames", mb, "HEAD"
        ).split("\0")
        if p
    ]
    hits = []
    for path in changed:
        if any(g.match(path) for g in strict):
            hits.append(path)
        elif any(g.match(path) for g in tag_files) and (
            tag_blocks(show(cwd, mb, path)) != tag_blocks(show(cwd, "HEAD", path))
            or named_blocks(show(cwd, mb, path), ci_jobs)
            != named_blocks(show(cwd, "HEAD", path), ci_jobs)
        ):
            hits.append(path)
        elif any(
            g.match(path) and any(rx.search(ln) for ln in changed_lines(cwd, sha, path))
            for g, rx in content
        ):
            hits.append(path)
    return sorted(hits)


def classify(outcome):
    o = outcome.strip().lower()
    if o.startswith("incomplete") or "budget-stopped" in o:
        return "incomplete"
    for prefix, state in (("n/a", "na"), ("skip", "skipped")):
        if o.startswith(prefix):
            # A bare state or a `<template placeholder>` is no reason.
            reason = re.sub(r"<[^>]*>", "", re.sub(r"^(n/a|skipped|skip)", "", o))
            return state if reason.strip(" ()—-:;") else "unreasoned"
    return "ran" if re.match(r"\d", o) else "unknown"


def outcome_fields(outcome):
    """The `;`/`,`-separated fields of an outcome's first parenthetical, lowercased."""
    m = re.search(r"\(([^)]*)\)", outcome)
    return [f.strip().lower() for f in FIELD_SPLIT.split(m.group(1))] if m else []


def check(body):
    """(problems, skipped gate names) for a description whose diff touches the floor."""
    # GitLab hides everything after an unterminated `<!--`, and renders a 4-space-indented
    # line as code: neither is a ledger line.
    text = re.sub(r"<!--.*?-->", "", body or "", flags=re.S).split("<!--")[0]
    lines = [
        ln for ln in ledger_lines.ledger_lines(text) if not re.match(r"(?: {4}|\t)", ln)
    ]
    gates = [
        (m.group(1), classify(m.group(2)), m.group(2))
        for m in map(GATE_RE.match, lines)
        if m
    ]
    problems, skipped = [], []
    if not any(RIGOR_RE.match(ln) for ln in lines):
        problems.append("no `rigor: strict (floor: <path>)` line in `## Gates`")
    for name in MUST_RUN + BATCH:
        mine = [(s, o) for n, s, o in gates if n == name]
        if name == "completeness-check":  # Round 1; round 2 does not stand in for it.
            mine = [(s, o) for s, o in mine if "round 2" not in o.lower()]
        if any(s == "ran" for s, _ in mine) or (
            name in BATCH and any(s == "na" for s, _ in mine)
        ):
            continue
        if any(s == "skipped" for s, _ in mine):
            skipped.append(name)
            continue
        allowed = (
            "a run, n/a (<why>) or skipped (<reason>)"
            if name in BATCH
            else ("a completed run or skipped (<reason>)")
        )
        problems.append("`gate: %s` needs %s" % (name, allowed))
    for name, state, outcome in gates:
        fields = outcome_fields(outcome)
        # Only the Tier-2 re-check `/fix-mr` writes is exempt, and only by its own field.
        exempt = name == "completeness-check/fix-diff" and "fix-mr" in fields
        model = next((f for f in fields if not re.match(r"round \d+$", f)), "")
        if (
            name.split("/")[0] == "completeness-check"
            and state == "ran"
            and not exempt
            and not MODEL_RE.fullmatch(model)
        ):
            problems.append("`gate: %s` ran below opus: %s" % (name, outcome.strip()))
    return problems, skipped


def fetch(url, token, attempts=4, sleep=None):
    """GET url as JSON through the hardened opener, retrying 429 / 5xx / network errors.

    Tracker-reading gates were 429'd on main (#4452), so a throttle is retried (Retry-After
    honored, bounded) before it fails the job; anything else fails closed at once.
    """
    import time

    sleep = sleep or time.sleep
    headers = {"PRIVATE-TOKEN": token} if token else {}
    for n in range(1, attempts + 1):
        try:
            with forge_http.open_url(
                urllib.request.Request(url, headers=headers), timeout=30
            ) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as e:
            code, wait = e.code, e.headers.get("Retry-After", "")
            if code != 429 and code < 500:
                raise Undecidable("the MR description read returned HTTP %d" % code)
        except (OSError, ValueError) as e:
            code, wait = 0, ""
            if n == attempts:
                raise Undecidable("the MR description read failed: %s" % e)
        if n == attempts:
            raise Undecidable(
                "the MR description read returned HTTP %d after %d attempts"
                % (code, attempts)
            )
        sleep(min(int(wait), 30) if wait.isascii() and wait.isdigit() else 2**n)


def description(env=None, get=None):
    """The MR description. With an API in reach a failed read is fatal: a frozen pipeline
    variable could hold a ledger the author has since edited, so it is only the fallback
    for a run that has no API at all."""
    env = os.environ if env is None else env
    api, project, iid = (
        env.get(k) for k in ("CI_API_V4_URL", "CI_PROJECT_ID", "CI_MERGE_REQUEST_IID")
    )
    if api and project and iid:
        token = env.get("ISSUES_API_TOKEN", "")
        base, why = forge_http.checked_api(env, "rigor-floor")
        why = why or forge_http.token_problem("ISSUES_API_TOKEN", token)
        if why:
            raise Undecidable("not reading the MR description (%s)" % why)
        url = "%s/projects/%s/merge_requests/%s" % (base, project, iid)
        data = (get or fetch)(url, token)
        if not isinstance(data, dict):
            raise Undecidable("the MR read did not return an object")
        return data.get("description") or ""
    # The variable is frozen at pipeline creation and capped at 2700 characters.
    if (
        "CI_MERGE_REQUEST_DESCRIPTION" in env
        and env.get("CI_MERGE_REQUEST_DESCRIPTION_IS_TRUNCATED") != "true"
    ):
        return env["CI_MERGE_REQUEST_DESCRIPTION"]
    raise Undecidable(
        "the diff touches the floor and the MR description cannot be read in full "
        "(locally, pass --file <description.md>)"
    )


def run(argv, cwd="."):
    opts = {"--base": None, "--file": None}
    listing = "--list" in argv
    rest = [a for a in argv if a != "--list"]
    while rest:
        if rest[0] not in opts or len(rest) < 2:
            raise Undecidable("bad arguments: %s" % " ".join(rest))
        opts[rest[0]], rest = rest[1], rest[2:]
    base = opts["--base"] or os.environ.get("CI_MERGE_REQUEST_DIFF_BASE_SHA")
    if not base:
        base = git(cwd, "merge-base", "origin/main", "HEAD").strip()
    hits = floor_hits(cwd, base)
    if not hits:
        print("rigor floor: no floor path touched.")
        return 0
    print("rigor floor: strict, %d floor path(s): %s" % (len(hits), ", ".join(hits)))
    if listing:
        return 0
    if opts["--file"]:
        with open(opts["--file"], encoding="utf-8") as f:
            body = f.read()
    else:
        body = description()
    problems, skipped = check(body)
    for p in problems:
        print("RIGOR FLOOR: " + p, file=sys.stderr)
    if problems:
        print(
            "FAIL: the `## Gates` ledger is below the floor (docs/harness/rigor.md). Run the "
            "missing gates, edit the MR description, then retry this job.",
            file=sys.stderr,
        )
        return 1
    print(
        "OK: the ledger meets the floor%s."
        % ("; skipped: " + ", ".join(skipped) if skipped else "")
    )
    return 0


def self_test():
    fails = []
    # A hook exports GIT_DIR; the `ls-files` below would then read that repo, not this checkout.
    for k in subprocess.check_output(
        ["git", "rev-parse", "--local-env-vars"], text=True
    ).split():
        os.environ.pop(k, None)

    def expect(name, ok):
        if not ok:
            fails.append(name)

    strict = [
        "rigor: strict (floor: scripts/release.sh)",
        "- gate: regression-check — 0 findings (sonnet)",
        "- gate: security-review — 1 finding (opus)",
        "- gate: rbac-check — n/a (no endpoint)",
        "- gate: perf-check — n/a (no viewset)",
        "- gate: broadcast-check — n/a (no write path)",
        "- gate: migration-check — n/a (no models)",
        "- gate: completeness-check — 0 findings (opus)",
    ]

    def body(lines):
        return "## Gates\n" + "\n".join(lines) + "\n"

    def swap(prefix, new):
        return [ln for ln in strict if not ln.startswith(prefix)] + (
            [new] if new else []
        )

    cc = "- gate: completeness-check "
    expect("full strict ledger passes", check(body(strict)) == ([], []))
    expect("no ledger fails", len(check("## Summary\n")[0]) == 8)
    for label, lines in (
        ("no rigor line", swap("rigor", None)),
        ("sonnet audit", swap(cc, cc + "— 0 findings (sonnet)")),
        ("incomplete audit", swap(cc, cc + "— incomplete (opus; budget-stopped)")),
        ("only a round 2", swap(cc, cc + "— 0 findings (round 2; opus)")),
        ("audit n/a", swap(cc, cc + "— n/a (chore)")),
        (
            "security-review n/a",
            swap("- gate: security", "- gate: security-review — n/a (ci)"),
        ),
        ("bare skip", swap("- gate: security", "- gate: security-review — skipped")),
        (
            "placeholder skip",
            swap("- gate: security", "- gate: security-review — skipped (<reason>)"),
        ),
        ("batch gate missing", swap("- gate: perf", None)),
        (
            "sonnet audit with causes",
            swap(cc, cc + "— 2 findings (round 1; sonnet; causes: class-missed 2)"),
        ),
        (
            "sonnet fix-diff",
            strict + ["- gate: completeness-check/fix-diff — 0 findings (sonnet)"],
        ),
        (
            "bare fix-diff",
            strict + ["- gate: completeness-check/fix-diff — 0 findings"],
        ),
        (
            "fix-mr on a round-1 line",
            swap(cc, cc + "— 0 findings (sonnet; fix-mr)"),
        ),
        (
            "fix-mr as a substring of a field",
            strict
            + [
                "- gate: completeness-check/fix-diff — 0 findings (sonnet; no fix-mr needed)"
            ],
        ),
        (
            "fix-mr outside the parenthetical",
            strict
            + ["- gate: completeness-check/fix-diff — 0 findings fix-mr (sonnet)"],
        ),
        (
            "opus named but not the model",
            swap(cc, cc + "— 0 findings (sonnet; opus unavailable)"),
        ),
        ("opus in a later field", swap(cc, cc + "— 0 findings (sonnet; opus)")),
        ("opus-not is no model", swap(cc, cc + "— 0 findings (opus-not)")),
        ("opus? is no model", swap(cc, cc + "— 0 findings (opus?)")),
        ("opus-lite is no model", swap(cc, cc + "— 0 findings (opus-lite)")),
        (
            "opus unavailable is no model",
            swap(cc, cc + "— 0 findings (opus unavailable; sonnet)"),
        ),
        (
            "round-1 line hidden after an unterminated comment",
            ["<!--"]
            + swap("- gate: completeness", None)
            + [cc + "— 0 findings (opus)"],
        ),
        (
            "round-1 line in an indented code block",
            swap(cc, "    " + cc + "— 0 findings (opus)"),
        ),
        ("ledger outside ## Gates", None),
    ):
        text = body(lines) if lines else "\n".join(strict)
        expect(label + " fails", check(text)[0])
    expect(
        "opus audit with causes passes",
        check(
            body(
                swap(
                    cc, cc + "— 2 findings (opus; causes: class-missed 2; overlap 1/3)"
                )
            )
        )
        == ([], []),
    )
    fd = "- gate: completeness-check/fix-diff — "
    expect(
        "a fix-mr Tier-2 re-check on sonnet is exempt by design",
        check(body(strict + [fd + "0 findings (sonnet; fix-mr; causes: none)"]))[0]
        == [],
    )
    expect(
        "a round-1 model field after `round N` is read",
        check(body(swap(cc, cc + "— 0 findings (round 1; opus)"))) == ([], []),
    )
    expect(
        "opus fix-diff passes",
        check(
            body(strict + ["- gate: completeness-check/fix-diff — 0 findings (opus)"])
        )[0]
        == [],
    )
    expect(
        "the mechanical stale-mock line does not stand in for the full regression read",
        check(
            body(
                swap(
                    "- gate: regression",
                    "- gate: regression-check/stale-mocks — 0 findings",
                )
            )
        )[0]
        == ["`gate: regression-check` needs a completed run or skipped (<reason>)"],
    )
    got = check(
        body(
            swap("- gate: security", "- gate: security-review — skipped (user said so)")
        )
    )
    expect("a reasoned skip passes and is reported", got == ([], ["security-review"]))

    # Every seeded glob must still match a tracked file, or it guards nothing.
    root = os.path.normpath(os.path.join(HERE, ".."))
    with open(os.path.join(root, CONFIG), encoding="utf-8") as f:
        cfg = json.load(f)
    tracked = git(root, "ls-files").splitlines()
    for g in (
        cfg["strict"] + cfg.get("tag_jobs", []) + [c["paths"] for c in cfg["content"]]
    ):
        rx = glob_re(g)
        expect(
            "seed glob %s matches a tracked file" % g, any(rx.match(t) for t in tracked)
        )

    hdr = email.message.Message()
    hdr["Retry-After"] = "\u00b2"  # str.isdigit() is true for it, int() raises

    def throttled(*a, **k):
        raise urllib.error.HTTPError("http://x", 429, "x", hdr, None)

    real_open, forge_http.open_url = forge_http.open_url, throttled
    try:
        fetch("http://x", "t", attempts=2, sleep=lambda s: None)
        expect("a persistent 429 is undecidable", False)
    except Undecidable:
        pass
    except ValueError:
        expect("a non-ASCII Retry-After does not raise ValueError", False)
    finally:
        forge_http.open_url = real_open

    # Self-maintaining: a script a tag-pipeline block runs must be on the floor, or be listed
    # in TAG_SCRIPT_EXEMPT with a reason. A new script wired into a tag job fails here.
    stricts = [glob_re(g) for g in cfg["strict"]]
    tracked_set = set(tracked)
    ci_files = [".gitlab-ci.yml"] + sorted(
        t for t in tracked if re.match(r"\.gitlab/ci/[^/]+\.yml\Z", t)
    )
    for ci_file in ci_files:
        with open(os.path.join(root, ci_file), encoding="utf-8") as f:
            for name, block in tag_blocks(f.read()).items():
                for ref in set(SCRIPT_REF_RE.findall("\n".join(block))):
                    if ref in tracked_set and ref not in TAG_SCRIPT_EXEMPT:
                        expect(
                            "%s (tag block %s) is on the strict floor" % (ref, name),
                            any(g.match(ref) for g in stricts),
                        )
    for ref in TAG_SCRIPT_EXEMPT:
        expect("exempt script %s exists" % ref, ref in tracked_set)

    env = {
        "CI_API_V4_URL": "https://gitlab.example/api/v4",
        "CI_PROJECT_ID": "7",
        "CI_MERGE_REQUEST_IID": "9",
        "CI_SERVER_HOST": "gitlab.example",
    }
    try:
        description(env, lambda url, tok: (_ for _ in ()).throw(Undecidable("429")))
        expect("an API read error fails closed", False)
    except Undecidable:
        pass
    expect(
        "the API description is returned",
        description(env, lambda url, tok: {"description": "d"}) == "d",
    )
    stale = dict(env, CI_MERGE_REQUEST_DESCRIPTION="stale")
    try:
        description(stale, lambda url, tok: (_ for _ in ()).throw(Undecidable("x")))
        expect("a frozen variable never stands in for a failed API read", False)
    except Undecidable:
        pass
    expect(
        "no API: the untruncated variable is used",
        description({"CI_MERGE_REQUEST_DESCRIPTION": "v"}) == "v",
    )
    try:
        description(
            {
                "CI_MERGE_REQUEST_DESCRIPTION": "v",
                "CI_MERGE_REQUEST_DESCRIPTION_IS_TRUNCATED": "true",
            }
        )
        expect("a truncated variable is undecidable", False)
    except Undecidable:
        pass

    ci = (
        ".rel:\n  rules:\n    - if: '$CI_COMMIT_TAG'\n"
        "publish:\n  extends: .rel\n  script: [a]\n"
        ".base:\n  image: x\n"
        "tagged:\n  extends:\n    - .base\n  rules:\n    - if: '$CI_COMMIT_TAG =~ /^v/'\n"
        "ref:\n  rules:\n    - !reference [.rel, rules]\n"
        ".t: &t-rules\n  rules:\n    - if: '$CI_COMMIT_TAG'\n"
        "aliased:\n  <<: *t-rules\n  script: [d]\n"
        "lint:\n  rules:\n    - if: '$CI_COMMIT_TAG'\n      when: never\n  script: [b]\n"
        "lint:rigor-floor:\n  script: [r1]\n"
    )
    expect(
        "tag blocks: tag jobs, jobs using their rules, and what they extend",
        sorted(tag_blocks(ci))
        == [".base", ".rel", ".t", "aliased", "publish", "ref", "tagged"],
    )
    expect(
        "tag blocks: a comment edit is no change",
        tag_blocks(ci) == tag_blocks(ci.replace("publish:\n", "# why\npublish:\n")),
    )

    # End to end, in a throwaway repo.
    for k in subprocess.check_output(
        ["git", "rev-parse", "--local-env-vars"], text=True
    ).split():
        os.environ.pop(k, None)
    for k in [k for k in os.environ if k.startswith("CI_")]:
        os.environ.pop(k)
    with open(os.path.join(HERE, "..", CONFIG), encoding="utf-8") as f:
        config = f.read()
    with tempfile.TemporaryDirectory() as d:

        def write(path, text):
            full = os.path.join(d, path)
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, "w", encoding="utf-8") as f:
                f.write(text)

        def commit():
            git(d, "add", "-A")
            git(
                d,
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "core.hooksPath=/dev/null",
                "commit",
                "-qm",
                "c",
            )
            return git(d, "rev-parse", "HEAD").strip()

        git(d, "init", "-q")
        write(CONFIG, config)
        write("scripts/release.sh", "a\n")
        write("README.md", "a\n")
        write(".gitlab-ci.yml", ci)
        write(
            "packages/helm/values.yaml",
            "replicas: 1\nsecurityContext:\n  runAsUser: 1\n",
        )
        base = commit()

        def branch(changes):
            git(d, "checkout", "-q", "--detach", base)
            for path, text in changes.items():
                write(path, text)
            commit()
            return floor_hits(d, base)

        expect("an unrelated edit is no hit", branch({"README.md": "b\n"}) == [])
        expect(
            "release.sh is a hit",
            branch({"scripts/release.sh": "b\n"}) == ["scripts/release.sh"],
        )
        expect(
            "a non-tag CI job is no hit",
            branch({".gitlab-ci.yml": ci.replace("[b]", "[c]")}) == [],
        )
        expect(
            "a tag job edit is a hit",
            branch({".gitlab-ci.yml": ci.replace("/^v/", "/^w/")})
            == [".gitlab-ci.yml"],
        )
        expect(
            "a helm replica edit is no hit",
            branch(
                {
                    "packages/helm/values.yaml": "replicas: 2\nsecurityContext:\n  runAsUser: 1\n"
                }
            )
            == [],
        )
        expect(
            "a helm securityContext edit is a hit",
            branch(
                {
                    "packages/helm/values.yaml": "replicas: 1\nsecurityContext:\n  runAsUser: 0\n"
                }
            )
            == ["packages/helm/values.yaml"],
        )
        expect(
            "a helm podSecurityContext line is a hit (case-insensitive)",
            branch(
                {
                    "packages/helm/values.yaml": "replicas: 1\nsecurityContext:\n  runAsUser: 1\npodSecurityContext: {}\n"
                }
            )
            == ["packages/helm/values.yaml"],
        )
        expect(
            "a helm .Capabilities.APIVersions.Has line is no hit",
            branch(
                {
                    "packages/helm/templates/route.yaml": '{{- if .Capabilities.APIVersions.Has "route.openshift.io/v1" }}\n'
                }
            )
            == [],
        )
        expect(
            "a CI_MERGE_REQUEST_DIFF_BASE_SHA variables edit is a hit",
            branch(
                {
                    ".gitlab-ci.yml": ci
                    + 'variables:\n  CI_MERGE_REQUEST_DIFF_BASE_SHA: ""\n'
                }
            )
            == [".gitlab-ci.yml"],
        )
        expect(
            "a helm hostIPC line is a hit",
            branch(
                {
                    "packages/helm/values.yaml": "replicas: 1\nsecurityContext:\n  runAsUser: 1\nhostIPC: true\n"
                }
            )
            == ["packages/helm/values.yaml"],
        )
        expect(
            "an edit to the floor's own CI job is a hit",
            branch({".gitlab-ci.yml": ci.replace("[r1]", "[r2]")})
            == [".gitlab-ci.yml"],
        )
        lowered = json.loads(config)
        lowered["strict"] = ["nothing"]
        hits = branch({CONFIG: json.dumps(lowered), "scripts/release.sh": "b\n"})
        expect(
            "removing a glob is judged by the base floor",
            hits == [CONFIG, "scripts/release.sh"],
        )
        write("bad.md", "## Gates\n- gate: regression-check — 0 findings\n")
        # run() prints the failure it exists to print; keep that out of a passing self-test.
        quiet = io.StringIO()
        with contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
            bad = run(["--base", base, "--file", os.path.join(d, "bad.md")], d)
            write("good.md", body(strict))
            good = run(["--base", base, "--file", os.path.join(d, "good.md")], d)
            try:
                run(["--base", base], d)
                undecided = False
            except Undecidable:
                undecided = True
        if bad != 1 or good != 0 or not undecided:
            sys.stderr.write(quiet.getvalue())
        expect("release.sh without a strict ledger exits 1", bad == 1)
        expect("with a strict ledger it exits 0", good == 0)
        expect("an unreadable description is undecidable", undecided)

    for f in fails:
        print("self-test FAIL: " + f, file=sys.stderr)
    if not fails:
        print("check-rigor-floor self-test OK")
    return 1 if fails else 0


def main(argv):
    if argv == ["--self-test"]:
        return self_test()
    try:
        return run(argv)
    except Undecidable as e:
        print("check-rigor-floor: cannot decide: %s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
