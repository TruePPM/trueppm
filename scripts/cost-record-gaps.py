#!/usr/bin/env python3
"""scripts/cost-record-gaps.py - list MRs that have no `## Cost of this MR` record (trueppm/trueppm#5352, ported from macrodream/blueprint#500).

Why this exists. Record 1 is posted by the PostToolUse hook in the session that ran `glab mr create`, and
by `post-mr-cost.py --sweep` on any machine that holds the creating session's transcript. CI holds no
transcripts and cannot post a record, so this report only names the gaps: one line per MR older than
two hours with no record, with its state and the `Claude-Host` ids from its commits' trailers, so the
owner knows which machine has to run `scripts/cost-ledger sweep`. It turns "someone noticed and asked"
into a scheduled report. It never blocks: the `cost-record-gaps` CI job is scheduled and allow_failure.

Skipped: MRs whose description carries `cost-ledger: off`, MRs younger than --min-age-hours (default 2;
the hook or a session-end sweep may still be on its way), and MRs created before --since (default 14 days).

Usage:
  python3 scripts/cost-record-gaps.py [--since 14d] [--min-age-hours 2]
      reads $CI_API_V4_URL, $CI_PROJECT_ID and a read token in $ISSUES_API_TOKEN (or $GITLAB_TOKEN)
  python3 scripts/cost-record-gaps.py --self-test      the fixture in scripts/tests/cost-record-gaps/

Exit: 0 report printed (gaps or none) - 2 the forge could not be read, or a usage error.
"""

import datetime
import json
import os
import re
import sys
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "lib"))
import forge_http  # noqa: E402

FIXTURE = os.path.join(HERE, "tests", "cost-record-gaps", "fixture.json")
HEADING = "## Cost of this MR"
OFF_RE = re.compile(r"^\s*(?:[-*]\s*)?cost-ledger:\s*off\s*$", re.I | re.M)
HOST_RE = re.compile(r"^Claude-Host:[ \t]*([0-9a-f]{8})[ \t]*$", re.M)
PAGES = 20


def ts(v):
    try:
        d = datetime.datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    except ValueError:
        return None
    return d if d.tzinfo else None


def gaps(mrs, notes, commits, now, min_age_hours=2):
    """The report lines for `mrs` (GitLab MR objects), given each MR's notes and commits by iid string.
    An MR whose notes or commits are None (unreadable) is reported as unknown, never as a gap or as fine."""
    out = []
    for mr in sorted(mrs, key=lambda m: m.get("iid", 0)):
        iid, created = mr.get("iid"), ts(mr.get("created_at"))
        if not isinstance(iid, int) or OFF_RE.search(str(mr.get("description") or "")):
            continue
        if created is None:
            out.append(
                "!%d %s: created_at unreadable, record unknown" % (iid, mr.get("state"))
            )
            continue
        if now - created < datetime.timedelta(hours=min_age_hours):
            continue
        n = notes.get(str(iid))
        if n is None:
            out.append(
                "!%d %s: notes unreadable, record unknown" % (iid, mr.get("state"))
            )
            continue
        # Only the MR author's note counts (the hook and the sweep post as whoever opened it): anyone who can
        # comment could otherwise post the heading and hide the gap.
        author = (
            (mr.get("author") or {}).get("id")
            if isinstance(mr.get("author"), dict)
            else None
        )
        if any(
            isinstance(x, dict)
            and str(x.get("body", "")).lstrip().startswith(HEADING)
            and isinstance(x.get("author"), dict)
            and author is not None
            and x["author"].get("id") == author
            for x in n
        ):
            continue
        c = commits.get(str(iid))
        hosts = []
        for x in c or []:
            for h in HOST_RE.findall(
                str(x.get("message", "")) if isinstance(x, dict) else ""
            ):
                if h not in hosts:
                    hosts.append(h)
        out.append(
            "!%d %s: no cost record; Claude-Host: %s"
            % (
                iid,
                mr.get("state"),
                ", ".join(hosts) if hosts else ("unreadable" if c is None else "none"),
            )
        )
    return out


def api_get(base, token, path):
    """GET base/path as JSON, through forge_http's opener (scripts/lib/forge_http.py)."""
    req = urllib.request.Request(
        base.rstrip("/") + "/" + path, headers={"PRIVATE-TOKEN": token}
    )
    with forge_http.open_url(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def pages(base, token, path, get=None):
    get = get or api_get
    out = []
    sep = "&" if "?" in path else "?"
    for p in range(1, PAGES + 1):
        items = get(base, token, "%s%sper_page=100&page=%d" % (path, sep, p))
        if not isinstance(items, list):
            raise ValueError("not a list")
        out += items
        if len(items) < 100:
            return out
    raise ValueError("too many pages")


def live(since_days, min_age, env=None, get=None):
    """`env` and `get` are seams for the self-test; the job passes neither."""
    env = os.environ if env is None else env
    pid = env.get("CI_PROJECT_ID")
    name = "ISSUES_API_TOKEN" if env.get("ISSUES_API_TOKEN") else "GITLAB_TOKEN"
    token = env.get(name)
    if not (env.get("CI_API_V4_URL") and pid and token):
        print(
            "cost-record-gaps: needs CI_API_V4_URL, CI_PROJECT_ID and ISSUES_API_TOKEN (or GITLAB_TOKEN)",
            file=sys.stderr,
        )
        return 2
    # The shared check every script that sends PRIVATE-TOKEN runs first (scripts/lib/forge_http.py).
    base, why = forge_http.checked_api(env, "cost-record-gaps")
    why = why or forge_http.token_problem(name, token)
    if why:
        print(
            "cost-record-gaps: not reading the forge (%s); no request was made" % why,
            file=sys.stderr,
        )
        return 2
    get = get or api_get
    now = datetime.datetime.now(datetime.timezone.utc)
    since = (now - datetime.timedelta(days=since_days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    proj = "projects/%s" % urllib.parse.quote(pid, safe="")
    try:
        mrs = pages(
            base,
            token,
            "%s/merge_requests?state=all&created_after=%s" % (proj, since),
            get,
        )
    except (OSError, ValueError) as e:
        print(
            "cost-record-gaps: could not list merge requests (%s)" % type(e).__name__,
            file=sys.stderr,
        )
        return 2
    notes, commits = {}, {}
    for mr in mrs:
        iid = mr.get("iid")
        if not isinstance(iid, int):
            continue
        for key, sub, store in (
            ("notes", "notes", notes),
            ("commits", "commits", commits),
        ):
            try:
                store[str(iid)] = pages(
                    base, token, "%s/merge_requests/%d/%s" % (proj, iid, sub), get
                )
            except (OSError, ValueError):
                store[str(iid)] = None
    lines = gaps(mrs, notes, commits, now, min_age)
    print(
        "cost-record-gaps: %d MR(s) older than %dh with no cost record (last %d days)"
        % (sum(1 for ln in lines if "no cost record" in ln), min_age, since_days)
    )
    for ln in lines:
        print("  " + ln)
    if lines:
        print(
            "Run `scripts/cost-ledger sweep` on the machine whose `scripts/cost-ledger host-id` is listed "
            "(docs/harness/cost-ledger.md)."
        )
    return 0


def forge_self_test():
    """The forge-routing cases: a refused environment exits 2 and makes no request."""
    fails, calls = [], []

    def get(base, token, path):
        calls.append(path)
        return []

    good = {
        "CI_SERVER_HOST": "forge.example",
        "CI_API_V4_URL": "https://forge.example/api/v4",
        "CI_PROJECT_ID": "9",
        "ISSUES_API_TOKEN": "tok",
    }
    cases = (
        ("http CI_API_V4_URL", dict(good, CI_API_V4_URL="http://forge.example/api/v4")),
        ("HTTPS_PROXY set", dict(good, HTTPS_PROXY="http://127.0.0.1:9")),
        (
            "host is not CI_SERVER_HOST",
            dict(good, CI_API_V4_URL="https://other.example/api/v4"),
        ),
    )
    import contextlib
    import io

    for label, env in cases:
        del calls[:]
        with (
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            rc = live(14, 2, env=env, get=get)
        if rc != 2 or calls:
            fails.append(
                "%s: exit %r, %d request(s) made (want exit 2, none)"
                % (label, rc, len(calls))
            )
    del calls[:]
    with (
        contextlib.redirect_stdout(io.StringIO()),
        contextlib.redirect_stderr(io.StringIO()),
    ):
        rc = live(14, 2, env=good, get=get)
    # On an image with no CA store checked_api refuses every environment, rightly; the case needs one.
    if (
        rc != 0
        and not forge_http.ca_store_problem(*forge_http.ca_locations())
        or rc == 0
        and not calls
    ):
        fails.append(
            "an accepted environment: exit %r, %d request(s) (want exit 0, at least one)"
            % (rc, len(calls))
        )
    followed, leaked = forge_http.redirect_probe(
        lambda url, token: api_get(url, token, "projects")
    )
    if followed or leaked:
        fails.append("the API read followed a redirect")
    return fails


def self_test():
    with open(FIXTURE, encoding="utf-8") as f:
        fx = json.load(f)
    now = ts(fx["now"])
    got = gaps(fx["mrs"], fx["notes"], fx["commits"], now)
    fails = []
    if got != fx["expected"]:
        fails.append(
            "fixture report:\n  got      %r\n  expected %r" % (got, fx["expected"])
        )
    # It can fail: a record on the gap MR must take it off the list, and a young MR must stay off.
    notes = dict(
        fx["notes"], **{"1": [{"body": HEADING + "\n...", "author": {"id": 7}}]}
    )
    if any(ln.startswith("!1 ") for ln in gaps(fx["mrs"], notes, fx["commits"], now)):
        fails.append("an MR with a record is still listed")
    if any(
        ln.startswith("!1 ")
        for ln in gaps(
            fx["mrs"], fx["notes"], fx["commits"], now, min_age_hours=24 * 365
        )
    ):
        fails.append("an MR younger than the minimum age is listed")
    fails += forge_self_test()
    for f in fails:
        print("self-test FAIL: " + f, file=sys.stderr)
    if fails:
        return 1
    print("cost-record-gaps self-test OK (%d lines)" % len(got))
    return 0


def main(argv):
    if argv == ["--self-test"]:
        return self_test()
    since, age, i = 14, 2, 0
    while i < len(argv):
        if (
            argv[i] == "--since"
            and i + 1 < len(argv)
            and re.match(r"^\d{1,4}d\Z", argv[i + 1])
        ):
            since, i = int(argv[i + 1][:-1]), i + 2
        elif (
            argv[i] == "--min-age-hours" and i + 1 < len(argv) and argv[i + 1].isdigit()
        ):
            age, i = int(argv[i + 1]), i + 2
        else:
            print(__doc__.split("Usage:")[1].split("Exit:")[0], file=sys.stderr)
            return 2
    return live(since, age)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
