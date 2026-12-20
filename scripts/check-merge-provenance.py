#!/usr/bin/env python3
"""Assert that an MR merge push on main landed the tree its MR pipeline tested.

The reduced main pipeline (#5086, ADR-1600, docs/harness/reduced-main-pipeline.md)
skips every job the MR pipeline already ran when a push to main carries GitLab's
"See merge request trueppm/trueppm!N" message. That is only sound if the merge
commit's tree is the exact tree a green MR pipeline tested. The commit message
is a heuristic, so this script, run as `main:merge-provenance` on every such
push, checks the claim instead of trusting it:

  1. HEAD has exactly 2 parents (an MR merge commit, not a direct push whose
     message happens to carry the string).
  2. HEAD^1 == CI_COMMIT_BEFORE_SHA (the merge sits directly on the previous
     tip of main; nothing else landed in the same push).
  3. HEAD^1 is an ancestor of HEAD^2 (the MR contained the tip of main when it
     merged; under semi-linear history GitLab enforces this, so a failure means
     the merge method was changed back).
  4. `git diff --quiet HEAD^2 HEAD` (the merged tree is byte-identical to the
     MR head).
  5. The MR named in the message has a `merge_request_event` pipeline with
     `sha == HEAD^2`, `status == success` and `project_id == CI_PROJECT_ID`
     (the head was really tested by this project's MR suite; not a
     variable-gated branch probe, not a skip-CI rebase, and not a pipeline that
     ran in a fork under the fork's own CI configuration and runners).
     CI_PROJECT_ID unset fails closed.

Any failure exits 1 with the remedy: `glab ci run -b main` runs the full job
set on main (a web/API-triggered run does not set MAIN_MERGE_PUSH).

API access fails closed. Transient errors (429, 5xx, network, timeout) are
retried a bounded number of times, honoring Retry-After; anything else, or a
transient error that outlasts the retries, fails the job. Credential:
MERGE_PROVENANCE_TOKEN, else ISSUES_API_TOKEN (the shared read_api project
access token), sent as PRIVATE-TOKEN; with neither, the request is anonymous,
which works while the project and its pipelines are public (verified against
!3815 on 2026-12-14). A 401/403 with a token retries once anonymously, the
same degradation scripts/lib/gitlab-issues.sh uses. CI_JOB_TOKEN is never sent:
whether it authorizes the merge-request pipelines endpoint is unverified, and
#3043 showed that a JOB-TOKEN header on an endpoint it does not cover turns an
anonymous 200 into a 401.

Squash merges are not supported: HEAD^2 would be the squash commit, which no
MR pipeline ran on, so check 5 fails loudly (the safe direction). No MR in the
100 most recent merges used squash (2026-12-14).

Usage: check-merge-provenance.py [--self-test] [--repo DIR]
Env:   CI_COMMIT_SHA (default HEAD), CI_COMMIT_BEFORE_SHA, CI_COMMIT_MESSAGE,
       CI_API_V4_URL, CI_PROJECT_ID (required for check 5), CI_PROJECT_PATH
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from typing import Any

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
import forge_http  # noqa: E402  (scripts/lib: the shared hardened opener for token-bearing calls)

REMEDY = (
    "Remedy: run the full job set on main with `glab ci run -b main` "
    "(a web/API-triggered pipeline does not set MAIN_MERGE_PUSH), and find out "
    "why the merge bypassed the MR pipeline (docs/harness/reduced-main-pipeline.md)."
)
ATTEMPTS = 5
MAX_BACKOFF = 30.0
MAX_PAGES = 10
ZERO_SHA = "0" * 40

# (status, headers, body); status 0 means a network-level failure.
HttpGet = Callable[[str, dict[str, str]], tuple[int, dict[str, str], bytes]]


class ProvenanceError(Exception):
    """The API could not be read; the job fails closed."""


def _git(repo: str, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", repo, *args], capture_output=True, text=True, check=False
    )


def check_git(repo: str, head: str, before: str) -> tuple[list[str], str | None]:
    """Run checks 1-4. Returns (failures, HEAD^2 or None)."""
    out = _git(repo, "rev-list", "--parents", "-n", "1", head)
    if out.returncode != 0:
        return [f"git rev-list {head} failed: {out.stderr.strip()}"], None
    shas = out.stdout.split()
    parents = shas[1:]
    if len(parents) != 2:
        return [
            f"[1] HEAD has {len(parents)} parent(s), expected 2: this is not an MR "
            "merge commit, so a message carrying 'See merge request' is spoofed or "
            "the merge method is fast-forward"
        ], None
    p1, p2 = parents
    failures: list[str] = []
    if not before or before == ZERO_SHA or p1 != before:
        failures.append(
            f"[2] HEAD^1 is {p1[:12]} but CI_COMMIT_BEFORE_SHA is {before[:12] or '(empty)'}: "
            "the merge does not sit directly on the previous tip of main"
        )
    anc = _git(repo, "merge-base", "--is-ancestor", p1, p2)
    if anc.returncode == 1:
        failures.append(
            f"[3] HEAD^1 ({p1[:12]}) is not an ancestor of HEAD^2 ({p2[:12]}): the MR "
            "was behind main when it merged, so the landed tree was never tested "
            "(is the merge method still 'Merge commit with semi-linear history'?)"
        )
    elif anc.returncode != 0:
        failures.append(
            f"[3] git merge-base --is-ancestor failed ({anc.stderr.strip()}); the job "
            "needs GIT_DEPTH 0"
        )
    diff = _git(repo, "diff", "--quiet", p2, head)
    if diff.returncode == 1:
        failures.append(
            f"[4] the merged tree differs from the MR head ({p2[:12]}): the landed "
            "tree is not the one the MR pipeline tested"
        )
    elif diff.returncode != 0:
        failures.append(f"[4] git diff failed: {diff.stderr.strip()}")
    return failures, p2


def _urllib_get(url: str, headers: dict[str, str]) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, headers=headers)
    try:
        # forge_http's opener follows no redirect (urllib would resend PRIVATE-TOKEN to the new
        # host), ignores proxy and CA variables, and verifies TLS against the system store.
        with forge_http.open_url(req, timeout=20) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in (e.headers or {}).items()}, b""
    except (urllib.error.URLError, TimeoutError, OSError):
        return 0, {}, b""


def _get(
    url: str,
    token: str,
    http_get: HttpGet,
    sleep: Callable[[float], None],
) -> tuple[dict[str, str], Any]:
    """GET with bounded retries; raises ProvenanceError when it cannot read."""
    use_token = token
    last = ""
    for attempt in range(ATTEMPTS):
        headers = {"PRIVATE-TOKEN": use_token} if use_token else {}
        status, hdrs, body = http_get(url, headers)
        if status == 200:
            try:
                return hdrs, json.loads(body)
            except ValueError as exc:
                raise ProvenanceError(f"unparseable JSON from {url}") from exc
        if status in (401, 403) and use_token:
            print(
                f"WARN: HTTP {status} with the API token; retrying anonymously "
                "(rotate MERGE_PROVENANCE_TOKEN / ISSUES_API_TOKEN)",
                file=sys.stderr,
            )
            use_token = ""
            continue
        if status == 0 or status == 429 or status >= 500:
            last = "network error or timeout" if status == 0 else f"HTTP {status}"
            if attempt + 1 < ATTEMPTS:
                try:
                    wait = float(hdrs.get("retry-after", ""))
                except ValueError:
                    wait = float(2**attempt)
                sleep(min(max(wait, 0.0), MAX_BACKOFF))
            continue
        raise ProvenanceError(
            f"HTTP {status} from {url}. If the project or its pipelines are no "
            "longer public, create a project access token with the read_api scope "
            "and store it as the masked CI/CD variable MERGE_PROVENANCE_TOKEN (or "
            "ISSUES_API_TOKEN)"
        )
    raise ProvenanceError(f"{last} on all {ATTEMPTS} attempts for {url}")


def fetch_mr_pipelines(
    api: str,
    project: str,
    iid: str,
    token: str,
    http_get: HttpGet = _urllib_get,
    sleep: Callable[[float], None] | None = None,
) -> list[dict[str, Any]]:
    import time

    pause = sleep or time.sleep
    pid = urllib.parse.quote(project, safe="")
    rows: list[dict[str, Any]] = []
    page = "1"
    for _ in range(MAX_PAGES):
        url = f"{api}/projects/{pid}/merge_requests/{iid}/pipelines?per_page=100&page={page}"
        hdrs, body = _get(url, token, http_get, pause)
        if not isinstance(body, list):
            raise ProvenanceError(f"expected a JSON list from {url}")
        rows.extend(r for r in body if isinstance(r, dict))
        page = hdrs.get("x-next-page", "")
        if not page:
            break
    return rows


def check_pipeline(
    rows: list[dict[str, Any]], p2: str, iid: str, project_id: str
) -> list[str]:
    """Check 5.

    The project_id match matters because an MR from a fork can run its MR
    pipeline in the fork, under the fork's own CI configuration and runners; a
    green row there says nothing about this project's suite.
    """
    for r in rows:
        if (
            r.get("sha") == p2
            and r.get("source") == "merge_request_event"
            and r.get("status") == "success"
            and str(r.get("project_id")) == project_id
        ):
            print(f"ok   [5] !{iid} pipeline {r.get('id')} tested HEAD^2 and succeeded")
            return []
    seen = [
        f"{r.get('id')}:{r.get('source')}:{r.get('status')}"
        + (
            ""
            if str(r.get("project_id")) == project_id
            else f":fork-project-{r.get('project_id')}"
        )
        for r in rows
        if r.get("sha") == p2
    ]
    return [
        f"[5] !{iid} has no successful merge_request_event pipeline in project "
        f"{project_id} on HEAD^2 ({p2[:12]}); pipelines on that sha: "
        f"{seen or 'none'} (a branch probe, a skip-CI rebase, a failed run or a "
        "pipeline run in a fork cannot vouch for the merge)"
    ]


def mr_iid(message: str, project_path: str) -> str | None:
    hits = re.findall(
        r"See merge request " + re.escape(project_path) + r"!(\d+)", message
    )
    return hits[-1] if hits else None


def run(
    repo: str,
    env: dict[str, str],
    http_get: HttpGet = _urllib_get,
    sleep: Callable[[float], None] | None = None,
) -> list[str]:
    head = env.get("CI_COMMIT_SHA") or "HEAD"
    before = env.get("CI_COMMIT_BEFORE_SHA", "")
    path = env.get("CI_PROJECT_PATH", "trueppm/trueppm")
    failures, p2 = check_git(repo, head, before)
    if p2 is None:
        return failures
    if not failures:
        print(
            "ok   [1-4] two parents, HEAD^1 == before, HEAD^1 in HEAD^2, tree == HEAD^2"
        )
    iid = mr_iid(env.get("CI_COMMIT_MESSAGE", ""), path)
    if iid is None:
        return [
            *failures,
            f"[5] the commit message names no 'See merge request {path}!N'",
        ]
    api = env.get("CI_API_V4_URL", "")
    project = env.get("CI_PROJECT_ID", "")
    if not api:
        return [*failures, "[5] CI_API_V4_URL is not set"]
    if not project:
        # Fails closed: without it a fork's pipeline cannot be told apart.
        return [*failures, "[5] CI_PROJECT_ID is not set"]
    token = env.get("MERGE_PROVENANCE_TOKEN") or env.get("ISSUES_API_TOKEN") or ""
    if http_get is _urllib_get:
        # The shared check every script that sends PRIVATE-TOKEN runs first: https on
        # CI_SERVER_HOST, no proxy/CA override, a header-safe token. Fails closed.
        api, why = forge_http.checked_api(env, "main:merge-provenance")
        why = why or forge_http.token_problem(
            "MERGE_PROVENANCE_TOKEN/ISSUES_API_TOKEN", token
        )
        if why:
            return [*failures, f"[5] not reading the forge (fails closed): {why}"]
    try:
        rows = fetch_mr_pipelines(api, project, iid, token, http_get, sleep)
    except ProvenanceError as exc:
        return [
            *failures,
            f"[5] could not read !{iid}'s pipelines (fails closed): {exc}",
        ]
    return [*failures, *check_pipeline(rows, p2, iid, project)]


# --------------------------------------------------------------------------- self-test


def _mkrepo(tmp: str) -> dict[str, str]:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@example.invalid",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@example.invalid",
    }

    def g(*args: str, stdin: str | None = None) -> str:
        return subprocess.run(
            ["git", "-C", tmp, *args],
            capture_output=True,
            text=True,
            check=True,
            env=env,
            input=stdin,
        ).stdout.strip()

    g("init", "-q")
    trees = {}
    for n in ("1", "2", "3"):
        blob = g("hash-object", "-w", "--stdin", stdin=n)
        trees[n] = g("mktree", stdin=f"100644 blob {blob}\ta\n")
    a = g("commit-tree", trees["1"], "-m", "A")
    b = g("commit-tree", trees["2"], "-p", a, "-m", "B")  # MR head, contains A
    c = g("commit-tree", trees["3"], "-p", a, "-m", "C")  # main moved on
    return {
        "A": a,
        "B": b,
        "good": g("commit-tree", trees["2"], "-p", a, "-p", b, "-m", "M"),
        "single": g("commit-tree", trees["2"], "-p", a, "-m", "S"),
        "stale": g("commit-tree", trees["2"], "-p", c, "-p", b, "-m", "M2"),
        "C": c,
        "drift": g("commit-tree", trees["3"], "-p", a, "-p", b, "-m", "M3"),
    }


def self_test() -> int:
    # A git hook in a linked worktree exports GIT_DIR, which overrides `git -C tmp`:
    # the fixture's `git init` would set core.bare=true on the real repo (#5198).
    listed = subprocess.run(
        ["git", "rev-parse", "--local-env-vars"],
        capture_output=True,
        text=True,
        check=True,
    )
    for name in listed.stdout.split():
        os.environ.pop(name, None)
    tmp_dir = tempfile.TemporaryDirectory()
    tmp = tmp_dir.name
    r = _mkrepo(tmp)
    msg = "Merge branch 'x' into 'main'\n\nSee merge request trueppm/trueppm!42"
    ok_row = {
        "id": 1,
        "sha": r["B"],
        "source": "merge_request_event",
        "status": "success",
        "project_id": 7,
    }

    def api(*responses: tuple[int, dict[str, str], Any]) -> tuple[HttpGet, list[Any]]:
        calls: list[Any] = []
        queue = list(responses)

        def get(url: str, headers: dict[str, str]) -> tuple[int, dict[str, str], bytes]:
            calls.append((url, dict(headers)))
            st, h, body = queue.pop(0) if len(queue) > 1 else queue[0]
            return (
                st,
                h,
                json.dumps(body).encode() if not isinstance(body, bytes) else body,
            )

        return get, calls

    def env(head: str, before: str, **extra: str) -> dict[str, str]:
        return {
            "CI_COMMIT_SHA": head,
            "CI_COMMIT_BEFORE_SHA": before,
            "CI_COMMIT_MESSAGE": msg,
            "CI_API_V4_URL": "https://gitlab.invalid/api/v4",
            "CI_PROJECT_ID": "7",
            **extra,
        }

    good: tuple[int, dict[str, str], Any] = (200, {}, [ok_row])
    sleeps: list[float] = []
    cases: list[tuple[str, dict[str, str], tuple[Any, ...], str | None]] = [
        ("good merge passes all five", env(r["good"], r["A"]), (good,), None),
        (
            "[1] single-parent push with the message",
            env(r["single"], r["A"]),
            (good,),
            "[1]",
        ),
        ("[2] before sha is not HEAD^1", env(r["good"], r["B"]), (good,), "[2]"),
        ("[2] empty before sha", env(r["good"], ""), (good,), "[2]"),
        ("[3] MR behind main (stale merge)", env(r["stale"], r["C"]), (good,), "[3]"),
        (
            "[4] merged tree differs from MR head",
            env(r["drift"], r["A"]),
            (good,),
            "[4]",
        ),
        (
            "[5] pipeline on another sha",
            env(r["good"], r["A"]),
            ((200, {}, [{**ok_row, "sha": r["A"]}]),),
            "[5]",
        ),
        (
            "[5] failed pipeline on HEAD^2",
            env(r["good"], r["A"]),
            ((200, {}, [{**ok_row, "status": "failed"}]),),
            "[5]",
        ),
        (
            "[5] branch-probe (push) pipeline only",
            env(r["good"], r["A"]),
            ((200, {}, [{**ok_row, "source": "push"}]),),
            "[5]",
        ),
        (
            "[5] green pipeline that ran in a fork",
            env(r["good"], r["A"]),
            ((200, {}, [{**ok_row, "project_id": 999}]),),
            "fork-project-999",
        ),
        (
            "[5] CI_PROJECT_ID unset fails closed",
            {k: v for k, v in env(r["good"], r["A"]).items() if k != "CI_PROJECT_ID"},
            (good,),
            "CI_PROJECT_ID is not set",
        ),
        (
            "[5] no MR reference in the message",
            {**env(r["good"], r["A"]), "CI_COMMIT_MESSAGE": "chore: x"},
            (good,),
            "names no",
        ),
        (
            "[5] success found on the second page",
            env(r["good"], r["A"]),
            ((200, {"x-next-page": "2"}, [{**ok_row, "sha": r["A"]}]), good),
            None,
        ),
        (
            "API 503 twice then 200 passes",
            env(r["good"], r["A"]),
            ((503, {}, b""), (503, {}, b""), good),
            None,
        ),
        (
            "API 429 forever fails closed",
            env(r["good"], r["A"]),
            ((429, {"retry-after": "999"}, b""),),
            "fails closed",
        ),
        (
            "network error forever fails closed",
            env(r["good"], r["A"]),
            ((0, {}, b""),),
            "fails closed",
        ),
        ("API 404 fails closed", env(r["good"], r["A"]), ((404, {}, b""),), "read_api"),
        (
            "API non-JSON fails closed",
            env(r["good"], r["A"]),
            ((200, {}, b"<html>"),),
            "unparseable",
        ),
        (
            "401 with a token falls back to anonymous",
            env(r["good"], r["A"], ISSUES_API_TOKEN="x"),
            ((401, {}, b""), good),
            None,
        ),
    ]
    failed = 0
    for label, e, responses, expect in cases:
        get, calls = api(*responses)
        errs = run(tmp, e, get, sleeps.append)
        ok = (not errs) if expect is None else any(expect in x for x in errs)
        # A "[n]" case must fail only that check, so each one isolates its assertion.
        if ok and expect and expect.startswith("[") and expect[1].isdigit():
            ok = all(x.startswith(expect) for x in errs)
        if label.startswith("401"):
            ok = ok and calls[0][1] == {"PRIVATE-TOKEN": "x"} and calls[-1][1] == {}
        if label.startswith("API 429"):
            ok = ok and len(calls) == ATTEMPTS and max(sleeps) == MAX_BACKOFF
        if label.startswith("API 404"):
            ok = ok and len(calls) == 1
        if label.startswith("[2] before") or label.startswith("good"):
            ok = ok and all("JOB-TOKEN" not in h for _, h in calls)
        failed += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {label}" + ("" if ok else f": got {errs}"))
    # The real transport must refuse a non-https API URL before any request (token safety).
    # The env is explicit (no proxy or CA variables), so a developer's own HTTPS_PROXY cannot
    # satisfy these cases; each asserts the specific refusal reason, not just the prefix.
    refusals = [
        (
            "non-https API URL refused before any request",
            "http://gitlab.example/api/v4",
            "gitlab.example",
            "is not https",
        ),
        (
            "https API URL on a foreign host refused before any request",
            "https://evil.example/api/v4",
            "gitlab.example",
            "is not CI_SERVER_HOST",
        ),
    ]
    for label, api_url, host, reason in refusals:
        bad = env(r["good"], r["A"], ISSUES_API_TOKEN="x")
        bad["CI_API_V4_URL"] = api_url
        bad["CI_SERVER_HOST"] = host
        errs = run(tmp, bad)
        ok = any("not reading the forge" in x and reason in x for x in errs)
        failed += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {label}" + ("" if ok else f": got {errs}"))
    # The default transport must go through forge_http.open_url (no redirect following, no
    # proxy or CA variables); a bare urllib.request.urlopen would resend the token on a 302.
    seen: list[str] = []
    real_open = forge_http.open_url

    def recorder(req: Any, timeout: float) -> Any:
        seen.append(req.full_url)
        raise urllib.error.HTTPError(
            req.full_url, 302, "Found", {"Location": "https://evil/"}, None
        )  # type: ignore[arg-type]

    forge_http.open_url = recorder
    try:
        status = _urllib_get("https://gitlab.invalid/api/v4/x", {"PRIVATE-TOKEN": "t"})[
            0
        ]
        ok = seen == ["https://gitlab.invalid/api/v4/x"] and status == 302
        failed += not ok
        print(
            f"{'ok  ' if ok else 'FAIL'} default transport goes through forge_http.open_url"
        )
        seen.clear()
        try:
            _get("https://gitlab.invalid/api/v4/x", "t", _urllib_get, lambda s: None)
            ok = False
        except ProvenanceError:
            ok = len(seen) == 1
        failed += not ok
        print(
            f"{'ok  ' if ok else 'FAIL'} a redirect is refused after exactly one request"
        )
    finally:
        forge_http.open_url = real_open
    total = len(cases) + 4
    tmp_dir.cleanup()
    print(f"self-test: {total - failed}/{total} passed")
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--repo", default=".")
    a = ap.parse_args()
    if a.self_test:
        return self_test()
    failures = run(a.repo, dict(os.environ))
    if not failures:
        print("merge-provenance: OK, the merged tree is the one its MR pipeline tested")
        return 0
    print("=" * 72, file=sys.stderr)
    print(
        "merge-provenance FAILED: this main pipeline ran only the reduced job",
        file=sys.stderr,
    )
    print(
        "set, and the merged tree has NOT been shown to be MR-tested.", file=sys.stderr
    )
    for f in failures:
        print(f"  FAIL {f}", file=sys.stderr)
    print(REMEDY, file=sys.stderr)
    print("=" * 72, file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
