#!/usr/bin/env python3
"""Fetch the artifacts ``scheduler:conformance-report`` assembles, by explicit job id (#5331).

A ``scheduler-v*`` tag pipeline does not run ``scheduler:post-test`` or
``scheduler:mutation``; their artifacts belong to earlier pipelines on ``main``. The
previous fetch asked ``jobs/artifacts/main/raw/...?job=<name>``, which resolves against
``main``'s latest successful *pipeline*, with ``CI_JOB_TOKEN``. That failed twice over:

* the job token is not allowed to read another pipeline's artifacts (404 even though
  the artifact exists), and
* ``scheduler:mutation`` runs only on the weekly schedule, so ``main``'s latest
  successful pipeline is normally a push pipeline that never ran it.

This resolves the pipeline explicitly: the newest ``main`` pipeline (any status) whose
successful job list contains the named job with an unexpired artifact (restricted to scheduled pipelines for the
weekly job), then downloads that job's artifact by id. It fails, naming the job and
how far it looked, rather than return a partial set (the report generator's ``--strict``
is the second line of defense). Because success is judged per job, a newest run whose job
*failed* (the weekly mutation job under its score floor) is passed over for the newest one
that succeeded, so a published number can predate the tagged commit; the fetch log names the
job and pipeline it used. An expired artifact (30-day retention) is the same
failure: a stale mutation score must not be published as current.

Credentials: ``CONFORMANCE_API_TOKEN`` or ``ISSUES_API_TOKEN`` (a ``read_api`` token sent
as ``PRIVATE-TOKEN``) when set, else ``CI_JOB_TOKEN``. The job token is the fallback only;
whether it may list pipelines and read their artifacts depends on the instance's job-token
allowlist, which is why a ``read_api`` variable is the supported path.

Usage:
    fetch-conformance-inputs.py OUT_DIR              # fetch every INPUTS file + provenance.json
    fetch-conformance-inputs.py --self-test
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Iterator
from datetime import datetime, timezone
from pathlib import Path

# (job name, artifact path inside the job, output filename, pipeline source or None)
INPUTS: tuple[tuple[str, str, str, str | None], ...] = (
    (
        "scheduler:post-test",
        "packages/scheduler/benchmark.json",
        "benchmark.json",
        None,
    ),
    (
        "scheduler:mutation",
        "packages/scheduler/mutants/mutmut-cicd-stats.json",
        "mutation.json",
        "schedule",
    ),
    (
        "scheduler:mutation",
        "packages/scheduler/mutants/mutmut-engine-stats.json",
        "mutation-engine.json",
        "schedule",
    ),
    # Written by wasm:check only after all its checks, cargo test included, passed.
    # Scheduled pipelines only: a push pipeline runs it just on wasm path changes, so
    # the newest 30 main pipelines can easily hold none. Remove with the crate
    # (ADR-1573), here and in the report generator.
    ("wasm:check", "packages/wasm-scheduler/parity.md", "parity.md", "schedule"),
)
MAX_PIPELINES = (
    30  # newest-first pipelines examined per job before giving up (also the page size)
)

# A paged getter also reports the response's ``X-Next-Page`` ("" when exhausted).
PagedGetter = Callable[[str], tuple[bytes, str]]
MAX_PAGES = 10  # pages followed per listing before giving up (says so in the error)


class FetchError(RuntimeError):
    """An input could not be resolved or downloaded; the message names it."""


_AUTH_HEADERS = frozenset({"private-token", "job-token", "authorization"})


class _SafeRedirect(urllib.request.HTTPRedirectHandler):
    """Follow redirects without leaking credentials or downgrading to plain http.

    GitLab may redirect an artifact download to object storage; urllib re-sends the
    original headers to the redirect target, which would hand the token to that host.
    """

    def redirect_request(  # type: ignore[no-untyped-def]
        self, req, fp, code, msg, headers, newurl
    ):
        target = urllib.parse.urlsplit(newurl)
        if target.scheme != "https":
            raise FetchError(f"refusing redirect to a non-https URL (HTTP {code})")
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None and (
            target.netloc.lower() != urllib.parse.urlsplit(req.full_url).netloc.lower()
        ):
            for store in (new.headers, new.unredirected_hdrs):
                for key in [k for k in store if k.lower() in _AUTH_HEADERS]:
                    del store[key]
        return new


_OPENER = urllib.request.build_opener(_SafeRedirect)


def _open(req: urllib.request.Request, timeout: int) -> tuple[bytes, str]:
    with _OPENER.open(req, timeout=timeout) as resp:  # noqa: S310 (https API)
        return bytes(resp.read()), resp.headers.get("X-Next-Page", "") or ""


def make_getter(base: str, headers: dict[str, str]) -> PagedGetter:
    """Build a GET helper; every failure is a ``FetchError`` that never carries a header."""

    def get(path: str) -> tuple[bytes, str]:
        req = urllib.request.Request(f"{base}{path}", headers=headers)
        where = path.split("?")[0]
        try:
            return _open(req, 60)
        except urllib.error.HTTPError as exc:
            raise FetchError(f"HTTP {exc.code} for {where}") from exc
        except OSError as exc:
            # Name the failure class only: str(exc) of a URLError is safe, but keep the
            # message to the path and type so no request detail can leak.
            raise FetchError(
                f"network error ({type(exc).__name__}) for {where}"
            ) from exc

    return get


def _json_list(raw: bytes, what: str) -> list[dict[str, object]]:
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise FetchError(f"invalid JSON from {what}") from exc
    if not isinstance(data, list):
        raise FetchError(f"unexpected non-list response from {what}")
    return data


def _pages(get: PagedGetter, path: str, what: str) -> Iterator[list[dict[str, object]]]:
    """Yield each page of a listing, following ``X-Next-Page`` up to ``MAX_PAGES``."""
    sep = "&" if "?" in path else "?"
    page = ""
    for _ in range(MAX_PAGES):
        raw, nxt = get(path if not page else f"{path}{sep}page={page}")
        yield _json_list(raw, what)
        if not nxt:
            return
        page = nxt
    raise FetchError(
        f"{what} still had more pages after {MAX_PAGES}; refusing to guess"
    )


def _artifact_live(j: dict[str, object], now: datetime) -> bool:
    """True when the job has an artifact that has not expired (unparseable = not live)."""
    if not j.get("artifacts_file"):
        return False
    expires = j.get("artifacts_expire_at")
    if not expires:
        return True
    try:
        when = datetime.fromisoformat(str(expires).replace("Z", "+00:00"))
    except ValueError:
        return False
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when > now


def find_job_id(
    get: PagedGetter,
    project: str,
    job: str,
    source: str | None,
    now: datetime | None = None,
) -> tuple[int, int, str]:
    """Return ``(pipeline_id, job_id, pipeline_sha)`` of the newest successful ``job`` on ``main``.

    Success is judged on the job, not the pipeline: ``scheduler:mutation`` uploads its
    artifact ``when: always``, so a scheduled pipeline where an unrelated job failed still
    carries a usable one. The artifact must be present and unexpired.

    Walks pipelines newest-first across pages, stopping after ``MAX_PIPELINES`` examined,
    and each pipeline's job list across pages, so a job beyond the first 100 is found.
    """
    query = {
        "ref": "main",
        "order_by": "id",
        "sort": "desc",
        "per_page": str(MAX_PIPELINES),
    }
    if source:
        query["source"] = source
    now = now or datetime.now(timezone.utc)
    examined = 0
    for page in _pages(
        get,
        f"/projects/{project}/pipelines?{urllib.parse.urlencode(query)}",
        "pipeline list",
    ):
        for pipe in page:
            if examined >= MAX_PIPELINES:
                break
            examined += 1
            for jobs in _pages(
                get,
                f"/projects/{project}/pipelines/{pipe['id']}/jobs?scope[]=success&per_page=100",
                f"job list of pipeline {pipe['id']}",
            ):
                for j in jobs:
                    if j.get("name") == job and _artifact_live(j, now):
                        return (
                            int(str(pipe["id"])),
                            int(str(j["id"])),
                            str(pipe.get("sha", "")),
                        )
        if examined >= MAX_PIPELINES:
            break
    scope = f"{source} pipelines" if source else "pipelines"
    raise FetchError(
        f"no successful {job} job with a live artifact in the newest {examined} "
        f"main {scope} (artifacts expire; refusing to publish a partial report)"
    )


def fetch_all(get: PagedGetter, project: str, out_dir: Path) -> list[str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    log: list[str] = []
    sources: list[dict[str, object]] = []
    for job, artifact, filename, source in INPUTS:
        pipeline_id, job_id, sha = find_job_id(get, project, job, source)
        try:
            data, _ = get(f"/projects/{project}/jobs/{job_id}/artifacts/{artifact}")
        except FetchError as exc:
            raise FetchError(f"{artifact} of {job} (job {job_id}): {exc}") from exc
        (out_dir / filename).write_bytes(data)
        log.append(f"{filename}: {job} job {job_id} in main pipeline {pipeline_id}")
        sources.append(
            {
                "file": filename,
                "job": job,
                "job_id": job_id,
                "pipeline_id": pipeline_id,
                "sha": sha,
            }
        )
    (out_dir / "provenance.json").write_text(json.dumps(sources), encoding="utf-8")
    return log


def credentials(env: dict[str, str]) -> tuple[dict[str, str], str]:
    """Pick the request header: CONFORMANCE_API_TOKEN > ISSUES_API_TOKEN > CI_JOB_TOKEN."""
    read_token = env.get("CONFORMANCE_API_TOKEN") or env.get("ISSUES_API_TOKEN")
    if read_token:
        return {"PRIVATE-TOKEN": read_token}, "read_api token"
    job_token = env.get("CI_JOB_TOKEN")
    if not job_token:
        raise FetchError(
            "no credentials: set CONFORMANCE_API_TOKEN, ISSUES_API_TOKEN or CI_JOB_TOKEN"
        )
    return {"JOB-TOKEN": job_token}, "CI_JOB_TOKEN (fallback)"


def _self_test() -> int:
    import tempfile

    failures: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if not cond:
            failures.append(msg)

    def art(i: int, name: str) -> dict[str, object]:
        return {"id": i, "name": name, "artifacts_file": {"filename": "a.zip"}}

    calls: list[str] = []
    pipelines: dict[str, list[dict[str, object]]] = {
        "push": [{"id": 30}, {"id": 20}],
        "schedule": [{"id": 25}, {"id": 10, "sha": "cafe10"}],
    }
    jobs: dict[int, list[dict[str, object]]] = {
        30: [art(301, "scheduler:post-test")],
        20: [art(201, "scheduler:post-test")],
        25: [art(251, "scheduler:test")],
        10: [
            art(101, "scheduler:mutation"),
            {"id": 102, "name": "scheduler:other"},
            art(103, "wasm:check"),
        ],
    }

    def get(path: str) -> tuple[bytes, str]:
        calls.append(path)
        if "/pipelines?" in path:
            return json.dumps(
                pipelines["schedule" if "source=schedule" in path else "push"]
            ).encode(), ""
        for pid, js in jobs.items():
            if f"/pipelines/{pid}/jobs" in path:
                return json.dumps(js).encode(), ""
        if "/jobs/301/artifacts/" in path:
            return b'{"benchmarks": []}', ""
        if "/jobs/101/artifacts/" in path:
            return b'{"killed": 1}', ""
        if "/jobs/103/artifacts/" in path:
            return b"Rust result: passed", ""
        raise FetchError("HTTP 404 for " + path)

    def expect_error(fn: Callable[[], object], needle: str, msg: str) -> None:
        try:
            fn()
        except FetchError as exc:
            check(needle in str(exc), f"{msg}: error lacked {needle!r}: {exc}")
        else:
            check(False, f"{msg}: must raise FetchError")

    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp)
        log = fetch_all(get, "7", out)
        check(
            (out / "benchmark.json").read_bytes() == b'{"benchmarks": []}',
            "benchmark bytes",
        )
        check(
            (out / "mutation.json").read_bytes() == b'{"killed": 1}', "mutation bytes"
        )
        check(
            (out / "mutation-engine.json").is_file() and (out / "parity.md").is_file(),
            "engine stats and Rust parity are fetched too",
        )
        check(
            any("job 101 in main pipeline 10" in line for line in log),
            "mutation must come from the scheduled pipeline that ran it, skipping 25",
        )
        sources = json.loads((out / "provenance.json").read_text())
        check(
            [(r["job_id"], r["pipeline_id"], r["sha"]) for r in sources]
            == [
                (301, 30, ""),
                (101, 10, "cafe10"),
                (101, 10, "cafe10"),
                (103, 10, "cafe10"),
            ],
            f"provenance must name each artifact's job, pipeline and sha: {sources}",
        )
        check(
            any("source=schedule" in c for c in calls)
            and any("source=schedule" not in c for c in calls),
            "mutation lists scheduled pipelines only; benchmark lists all",
        )

        # An expired / missing artifact fails loudly and names the job.
        jobs[10] = [{"id": 101, "name": "scheduler:mutation"}]  # artifacts_file gone
        expect_error(lambda: fetch_all(get, "7", out), "scheduler:mutation", "expired")

        # A download that 404s names artifact, job and id.
        jobs[10] = [art(999, "scheduler:mutation")]
        expect_error(lambda: fetch_all(get, "7", out), "job 999", "download 404")

    # Pagination: the hit is on page 2 of a job list and on page 2 of the pipeline list.
    paged_jobs: dict[str, tuple[list[dict[str, object]], str]] = {
        "1": ([{"id": 1, "name": f"filler-{i}"} for i in range(3)], "2"),
        "2": ([art(777, "scheduler:post-test")], ""),
    }
    paged_pipes: dict[str, tuple[list[dict[str, object]], str]] = {
        "1": ([{"id": 90}], "2"),
        "2": ([{"id": 80}], ""),
    }
    seen: list[str] = []

    def get_paged(path: str) -> tuple[bytes, str]:
        seen.append(path)
        m = re.search(r"[?&]page=(\d+)", path)
        page = m.group(1) if m else "1"
        if "/pipelines?" in path:
            rows, nxt = paged_pipes[page]
            return json.dumps(rows).encode(), nxt
        if "/pipelines/90/jobs" in path:
            return b"[]", ""  # first pipeline has no match, forcing page 2 of pipelines
        if "/pipelines/80/jobs" in path:
            rows, nxt = paged_jobs[page]
            return json.dumps(rows).encode(), nxt
        raise FetchError("HTTP 404 for " + path)

    check(
        find_job_id(get_paged, "7", "scheduler:post-test", None) == (80, 777, ""),
        "a hit on page 2 of the pipeline list and page 2 of its jobs must be found",
    )
    check(
        any("pipelines/80/jobs" in c and "&page=2" in c for c in seen),
        "second jobs page must be requested via page=2",
    )

    def endless(path: str) -> tuple[bytes, str]:
        return b"[]", "2"

    expect_error(
        lambda: find_job_id(endless, "7", "scheduler:post-test", None),
        f"after {MAX_PAGES}",
        "endless pagination",
    )

    # Garbage and network failures become a named FetchError, never a traceback.
    expect_error(
        lambda: find_job_id(lambda p: (b"<html>", ""), "7", "j", None),
        "invalid JSON",
        "bad JSON",
    )

    # make_getter wraps the real urlopen; exercise its translation with a patched opener.
    global _open
    real = _open
    try:

        def fail(*a: object, **k: object) -> object:
            raise urllib.error.URLError("unreachable")

        _open = fail  # type: ignore[assignment]
        net_get = make_getter(
            "http://127.0.0.1:1", {"PRIVATE-TOKEN": "secret-token-xyz"}
        )
        try:
            net_get("/projects/7/pipelines?x=1")
            check(False, "network error must raise FetchError")
        except FetchError as exc:
            check("network error" in str(exc), f"network message: {exc}")
            check(
                "secret-token-xyz" not in str(exc), "token must never appear in errors"
            )
        # main() converts it to exit 1 with no traceback and no token on stderr.
        saved_env = dict(os.environ)
        os.environ.update(
            {
                "CI_API_V4_URL": "http://127.0.0.1:1",
                "CI_PROJECT_ID": "7",
                "CONFORMANCE_API_TOKEN": "secret-token-xyz",
            }
        )
        import contextlib
        import io

        err = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stderr(err):
            rc = main([tmp])
        os.environ.clear()
        os.environ.update(saved_env)
        check(rc == 1, f"main must exit 1 on a network error, got {rc}")
        check("Traceback" not in err.getvalue(), "no raw traceback")
        check("secret-token-xyz" not in err.getvalue(), "no token on stderr")
    finally:
        _open = real

    # Redirects: the token never leaves the original host, and never goes over http.
    handler = _SafeRedirect()
    orig = urllib.request.Request(
        "https://gitlab.example/api/v4/x",
        headers={"PRIVATE-TOKEN": "t", "Accept": "a"},
    )
    orig.add_unredirected_header("JOB-TOKEN", "t")

    def follow(url: str) -> urllib.request.Request | None:
        return handler.redirect_request(orig, None, 302, "Found", {}, url)  # type: ignore[no-untyped-call,no-any-return]

    cross = follow("https://storage.example/obj?sig=1")
    check(cross is not None, "cross-host https redirect is followed")
    if cross is not None:
        names = {k.lower() for k in (*cross.headers, *cross.unredirected_hdrs)}
        check(
            not names & _AUTH_HEADERS,
            f"auth header must be dropped cross-host: {names}",
        )
        check("accept" in names, "non-auth headers survive the redirect")
    same = follow("https://gitlab.example/other")
    check(
        same is not None and "Private-token" in same.headers,
        "same-host redirect keeps the token",
    )
    try:
        follow("http://storage.example/obj")
        check(False, "redirect to http must be refused")
    except FetchError as exc:
        check("non-https" in str(exc), f"http redirect message: {exc}")

    # Job-level success + live artifact, not pipeline status.
    fixed = datetime(2026, 12, 1, tzinfo=timezone.utc)
    live = "2026-12-20T00:00:00.000Z"
    dead = "2026-11-20T00:00:00.000Z"
    pipes = [{"id": 3, "status": "failed"}, {"id": 2, "status": "success"}]
    pjobs: dict[int, list[dict[str, object]]] = {
        3: [{**art(31, "scheduler:mutation"), "artifacts_expire_at": live}],
        2: [{**art(21, "scheduler:mutation"), "artifacts_expire_at": live}],
    }

    def get_status(path: str) -> tuple[bytes, str]:
        if "/pipelines?" in path:
            check("status=" not in path, "pipeline status must not be filtered")
            return json.dumps(pipes).encode(), ""
        for pid, js in pjobs.items():
            if f"/pipelines/{pid}/jobs" in path:
                return json.dumps(js).encode(), ""
        raise FetchError("HTTP 404 for " + path)

    check(
        find_job_id(get_status, "7", "scheduler:mutation", "schedule", fixed)
        == (3, 31, ""),
        "a failed pipeline whose job succeeded with a live artifact is accepted",
    )
    pjobs[3] = [{**art(31, "scheduler:mutation"), "artifacts_expire_at": dead}]
    check(
        find_job_id(get_status, "7", "scheduler:mutation", "schedule", fixed)
        == (2, 21, ""),
        "an expired artifact is skipped for an older valid one",
    )
    pjobs[2] = [{**art(21, "scheduler:mutation"), "artifacts_expire_at": dead}]
    expect_error(
        lambda: find_job_id(get_status, "7", "scheduler:mutation", "schedule", fixed),
        "scheduler:mutation",
        "all artifacts expired",
    )

    # The newest run's job failed (the weekly job under its floor, #5331): the success
    # scope leaves it out and the older successful run is used.
    by_status: dict[int, list[dict[str, object]]] = {
        3: [{**art(31, "scheduler:mutation"), "status": "failed"}],
        2: [{**art(21, "scheduler:mutation"), "status": "success"}],
    }

    def get_scoped(path: str) -> tuple[bytes, str]:
        if "/pipelines?" in path:
            return json.dumps(pipes).encode(), ""
        for pid, js in by_status.items():
            if f"/pipelines/{pid}/jobs" in path:
                if "scope[]=success" in path:
                    js = [j for j in js if j["status"] == "success"]
                return json.dumps(js).encode(), ""
        raise FetchError("HTTP 404 for " + path)

    check(
        find_job_id(get_scoped, "7", "scheduler:mutation", "schedule", fixed)
        == (2, 21, ""),
        "a failed newest job is passed over for the older successful one",
    )

    # Missing credentials: a clean FetchError naming variables.
    expect_error(lambda: credentials({}), "CI_JOB_TOKEN", "no credentials")
    saved_env = dict(os.environ)
    for v in ("CONFORMANCE_API_TOKEN", "ISSUES_API_TOKEN", "CI_JOB_TOKEN"):
        os.environ.pop(v, None)
    os.environ.update({"CI_API_V4_URL": "https://x.example", "CI_PROJECT_ID": "7"})
    import contextlib
    import io

    err2 = io.StringIO()
    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stderr(err2):
        rc2 = main([tmp])
    os.environ.clear()
    os.environ.update(saved_env)
    check(rc2 == 1, f"main must exit 1 with no credentials, got {rc2}")
    check("Traceback" not in err2.getvalue(), "no traceback on missing credentials")
    check("CI_JOB_TOKEN" in err2.getvalue(), "missing variables are named")

    # Token precedence and header choice.
    base = {"CI_JOB_TOKEN": "job"}
    check(
        credentials({**base, "CONFORMANCE_API_TOKEN": "c", "ISSUES_API_TOKEN": "i"})[0]
        == {"PRIVATE-TOKEN": "c"},
        "CONFORMANCE_API_TOKEN beats ISSUES_API_TOKEN",
    )
    check(
        credentials({**base, "ISSUES_API_TOKEN": "i"})[0] == {"PRIVATE-TOKEN": "i"},
        "ISSUES_API_TOKEN beats CI_JOB_TOKEN",
    )
    check(credentials(base)[0] == {"JOB-TOKEN": "job"}, "CI_JOB_TOKEN is the fallback")
    check(
        credentials({**base, "CONFORMANCE_API_TOKEN": ""})[0] == {"JOB-TOKEN": "job"},
        "an empty token variable is not a credential",
    )

    if failures:
        for f in failures:
            print(f"SELF-TEST FAIL: {f}", file=sys.stderr)
        return 1
    print("fetch-conformance-inputs self-test: OK")
    return 0


def main(argv: list[str]) -> int:
    if argv == ["--self-test"]:
        return _self_test()
    if len(argv) != 1:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        missing = [
            v for v in ("CI_API_V4_URL", "CI_PROJECT_ID") if not os.environ.get(v)
        ]
        if missing:
            raise FetchError(f"missing environment variable(s): {', '.join(missing)}")
        base = os.environ["CI_API_V4_URL"]
        project = os.environ["CI_PROJECT_ID"]
        headers, label = credentials(dict(os.environ))
        print(f"credentials: {label}")
        for line in fetch_all(make_getter(base, headers), project, Path(argv[0])):
            print(line)
    except FetchError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"ERROR: could not write inputs ({type(exc).__name__})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
