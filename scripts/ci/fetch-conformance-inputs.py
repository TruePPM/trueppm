#!/usr/bin/env python3
"""Fetch the artifacts ``scheduler:conformance-report`` assembles, by explicit job id (#5331).

A ``scheduler-v*`` tag pipeline does not run ``scheduler:post-test`` or
``scheduler:mutation``; their artifacts belong to earlier pipelines on ``main``. The
previous fetch asked ``jobs/artifacts/main/raw/...?job=<name>``, which resolves against
``main``'s latest successful *pipeline*, with ``CI_JOB_TOKEN``. That failed twice over:

* the job token is not allowed to read another pipeline's artifacts (404 even though
  the artifact exists), and
* ``scheduler:mutation`` runs only on the nightly schedule, so ``main``'s latest
  successful pipeline is normally a push pipeline that never ran it.

This resolves the pipeline explicitly: the newest successful ``main`` pipeline whose
successful job list contains the named job (restricted to scheduled pipelines for the
nightly-only job), then downloads that job's artifact by id. It fails, naming the job and
how far it looked, rather than return a partial set (the report generator's ``--strict``
is the second line of defense). An expired artifact (30-day retention) is the same
failure: a stale mutation score must not be published as current.

Credentials: ``CONFORMANCE_API_TOKEN`` or ``ISSUES_API_TOKEN`` (a ``read_api`` token sent
as ``PRIVATE-TOKEN``) when set, else ``CI_JOB_TOKEN``. The job token is the fallback only;
whether it may list pipelines and read their artifacts depends on the instance's job-token
allowlist, which is why a ``read_api`` variable is the supported path.

Usage:
    fetch-conformance-inputs.py OUT_DIR              # fetch benchmark.json + mutation.json
    fetch-conformance-inputs.py --self-test
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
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
)
MAX_PIPELINES = 30  # newest-first pipelines examined per job before giving up

Getter = Callable[[str], bytes]


class FetchError(RuntimeError):
    """An input could not be resolved or downloaded; the message names it."""


def make_getter(base: str, headers: dict[str, str]) -> Getter:
    def get(path: str) -> bytes:
        req = urllib.request.Request(f"{base}{path}", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310 (https API)
                return bytes(resp.read())
        except urllib.error.HTTPError as exc:
            raise FetchError(f"HTTP {exc.code} for {path.split('?')[0]}") from exc

    return get


def find_job_id(
    get: Getter, project: str, job: str, source: str | None
) -> tuple[int, int]:
    """Return ``(pipeline_id, job_id)`` of the newest successful ``job`` on ``main``."""
    query = {
        "ref": "main",
        "status": "success",
        "order_by": "id",
        "sort": "desc",
        "per_page": str(MAX_PIPELINES),
    }
    if source:
        query["source"] = source
    pipelines = json.loads(
        get(f"/projects/{project}/pipelines?{urllib.parse.urlencode(query)}")
    )
    for pipe in pipelines:
        jobs = json.loads(
            get(
                f"/projects/{project}/pipelines/{pipe['id']}/jobs"
                "?scope[]=success&per_page=100"
            )
        )
        for j in jobs:
            if j.get("name") == job and j.get("artifacts_file"):
                return int(pipe["id"]), int(j["id"])
    scope = f"{source} pipelines" if source else "pipelines"
    raise FetchError(
        f"no successful {job} job with a live artifact in the newest {len(pipelines)} "
        f"successful main {scope} (artifacts expire; refusing to publish a partial report)"
    )


def fetch_all(get: Getter, project: str, out_dir: Path) -> list[str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    log: list[str] = []
    for job, artifact, filename, source in INPUTS:
        pipeline_id, job_id = find_job_id(get, project, job, source)
        try:
            data = get(f"/projects/{project}/jobs/{job_id}/artifacts/{artifact}")
        except FetchError as exc:
            raise FetchError(f"{artifact} of {job} (job {job_id}): {exc}") from exc
        (out_dir / filename).write_bytes(data)
        log.append(f"{filename}: {job} job {job_id} in main pipeline {pipeline_id}")
    return log


def _self_test() -> int:
    failures: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if not cond:
            failures.append(msg)

    calls: list[str] = []
    pipelines = {
        "push": [{"id": 30}, {"id": 20}],
        "schedule": [{"id": 25}, {"id": 10}],
    }
    jobs = {
        30: [
            {
                "id": 301,
                "name": "scheduler:post-test",
                "artifacts_file": {"filename": "a.zip"},
            }
        ],
        20: [
            {
                "id": 201,
                "name": "scheduler:post-test",
                "artifacts_file": {"filename": "a.zip"},
            }
        ],
        25: [
            {
                "id": 251,
                "name": "scheduler:test",
                "artifacts_file": {"filename": "a.zip"},
            }
        ],
        10: [
            {
                "id": 101,
                "name": "scheduler:mutation",
                "artifacts_file": {"filename": "a.zip"},
            },
            {"id": 102, "name": "scheduler:other"},
        ],
    }

    def get(path: str) -> bytes:
        calls.append(path)
        if "/pipelines?" in path:
            return json.dumps(
                pipelines["schedule" if "source=schedule" in path else "push"]
            ).encode()
        for pid, js in jobs.items():
            if f"/pipelines/{pid}/jobs" in path:
                return json.dumps(js).encode()
        if "/jobs/301/artifacts/" in path:
            return b'{"benchmarks": []}'
        if "/jobs/101/artifacts/" in path:
            return b'{"killed": 1}'
        raise FetchError("HTTP 404 for " + path)

    import tempfile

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
            any("job 101 in main pipeline 10" in line for line in log),
            "mutation must come from the scheduled pipeline that ran it, skipping 25",
        )
        check(
            any("source=schedule" in c for c in calls)
            and any("source=schedule" not in c for c in calls),
            "mutation lists scheduled pipelines only; benchmark lists all",
        )

        # An expired / missing artifact fails loudly and names the job.
        jobs[10] = [{"id": 101, "name": "scheduler:mutation"}]  # artifacts_file gone
        try:
            fetch_all(get, "7", out)
            check(False, "missing mutation artifact must raise")
        except FetchError as exc:
            check("scheduler:mutation" in str(exc), f"error must name the job: {exc}")

        # A download that 404s names artifact, job and id.
        jobs[10] = [
            {
                "id": 999,
                "name": "scheduler:mutation",
                "artifacts_file": {"filename": "a"},
            }
        ]
        try:
            fetch_all(get, "7", out)
            check(False, "download 404 must raise")
        except FetchError as exc:
            check("job 999" in str(exc), f"error must name the job id: {exc}")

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
    base = os.environ["CI_API_V4_URL"]
    project = os.environ["CI_PROJECT_ID"]
    read_token = os.environ.get("CONFORMANCE_API_TOKEN") or os.environ.get(
        "ISSUES_API_TOKEN"
    )
    headers = (
        {"PRIVATE-TOKEN": read_token}
        if read_token
        else {"JOB-TOKEN": os.environ["CI_JOB_TOKEN"]}
    )
    print(
        f"credentials: {'read_api token' if read_token else 'CI_JOB_TOKEN (fallback)'}"
    )
    try:
        for line in fetch_all(make_getter(base, headers), project, Path(argv[0])):
            print(line)
    except FetchError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
