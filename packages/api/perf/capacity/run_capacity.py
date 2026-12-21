"""Capacity harness for the published scale envelope (issue #2391).

Distinct from ``perf/load.js``, which is a *relative-regression* tripwire run in
CI against a shared runner. This one answers a different question — "what has
this been tested to hold?" — so it runs off-CI against a dedicated stack
(``perf/capacity/docker-compose.capacity.yml``) and steps load up until a
sustained breach rather than driving a fixed profile.

Deliberately written against ``requests`` + ``websockets``, both already in the
API's environment, so the harness adds no host tooling (k6) and no project
dependency, and anyone with the venv can reproduce a published number.

Usage::

    export TRUEPPM_CAPACITY_PASSWORD=...   # required; see owner_password()
    export CAPACITY_INTEGRATION_KEY=...    # required; see README step 0
    export CAPACITY_DB_PASSWORD=...        # required, 12+ chars; see README step 0
    python packages/api/perf/capacity/run_capacity.py --dimension tasks
    python packages/api/perf/capacity/run_capacity.py --dimension concurrency
    python packages/api/perf/capacity/run_capacity.py --dimension all --out results/

Every measurement reports the *breach point* — the first step at which the
gate below is exceeded on a sustained basis — never a single-sample peak.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import statistics
import subprocess
import sys
import time
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from datetime import timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import requests

BASE_URL = "http://127.0.0.1:28000"
#: Which whole-project read `full_project_load` measures: `keyset` (the Schedule's
#: full-row walk since #3381), `offset` (page-number, for comparison with older
#: results) or `bootstrap` (the one-request slim projection the Schedule paints its
#: first frame from, `GET /schedule-tasks/`, #3382). A cold Schedule load issues the
#: bootstrap AND the keyset walk, so its server cost is the two figures added.
FULL_LOAD_PAGINATION_ENV = "CAPACITY_FULL_LOAD_PAGINATION"
FULL_LOAD_MODES = ("keyset", "offset", "bootstrap")
FULL_LOAD_PAGINATION = os.environ.get(FULL_LOAD_PAGINATION_ENV, "keyset")
OWNER_EMAIL = "capacity@trueppm.local"

# Supplied from the environment, never committed. `seed_capacity` reads the same
# variable to create the account, so the two sides agree without a shared
# constant in the tree — which is what this replaces (#2457).
OWNER_PASSWORD_ENV = "TRUEPPM_CAPACITY_PASSWORD"

INTEGRATION_KEY_ENV = "CAPACITY_INTEGRATION_KEY"
DB_PASSWORD_ENV = "CAPACITY_DB_PASSWORD"
# Mirrors core.security_checks.MIN_SERVICE_PASSWORD_LENGTH; the harness is a
# standalone script and cannot import the API package.
MIN_DB_PASSWORD_LENGTH = 12

COMPOSE_FILE = Path(__file__).parent / "docker-compose.capacity.yml"

# Breach gates. These are the thresholds the published envelope is measured to;
# they are stated in the results file so a reader can re-derive any number.
#
# p95 2000 ms is the "still usable" line for a schedule open — past it the Gantt
# feels broken rather than slow. The error gate is deliberately near-zero: a
# capacity ceiling that returns 500s is a different (worse) failure than one that
# merely gets slow, and the envelope must not conflate them.
P95_GATE_MS = 2000.0
ERROR_RATE_GATE = 0.01

# Host-noise control.
#
# This harness runs on a developer machine that is not otherwise idle. A step
# measured while the host is saturated reports the host's contention, not the
# API's capacity — during development of this harness the same 2,000-task read
# measured 253 ms on a quiet host and 4,147 ms at load average 14, a 16x swing
# with identical data. Publishing either number without qualification would be
# meaningless.
#
# So every step also measures `CONTROL_PATH` (below), whose latency is a proxy
# for what the host is doing to us. If the control is above this gate the step
# is retried, and if it stays high the step is marked `contaminated` and
# excluded from the published envelope.
#
# `CONTROL_PATH` used to be the unauthenticated `/api/v1/health/`, measured at
# ~6.7 ms. #3828: a >15-minute sweep let its cached JWT expire mid-run, and the
# health-based control stayed green throughout because it needs no token at
# all — it was structurally incapable of seeing the failure it existed to
# catch. `CONTROL_PATH` now points at an authenticated, constant-cost endpoint
# instead (see its definition below), so the control also doubles as an
# auth-health check. That endpoint has not been re-benchmarked live against
# this gate (this fix was written without bringing up the capacity stack, per
# the #3828 harness-only scope) — it does one indexed `auth.User` primary-key
# lookup plus a serializer call, the same shape of work `/health/`'s old ~6.7 ms
# baseline was built on, so 150 ms (~22x that baseline) is kept as a
# conservative gate rather than a re-measured one. Re-tighten it once a live
# sweep records the new probe's real p95.
CONTROL_P95_GATE_MS = 150.0
MAX_STEP_ATTEMPTS = 3

# Discarded requests before the first measured sample of a step.
WARMUP_REQUESTS = 5

# `full_load` carries the headline published number, and each sample is a whole
# serial page walk (seconds at the larger sizes), so the count is a runtime
# trade. `p95_of` indexes `int(n * 0.95)`, which selects the slowest sample for
# every n up to 20 (n=7, 15 and 20 all land on the maximum) and the
# second-slowest first at n=21. 21 is therefore the smallest count at which p95
# is no longer simply the worst sample, so one outlier cannot set it alone.
# `p50_ms` is still reported beside it. A test pins this reason.
FULL_LOAD_SAMPLES = 21

# Refresh margin for the cached bearer token (#3828).
#
# `ACCESS_TOKEN_LIFETIME` is 15 minutes
# (packages/api/src/trueppm_api/settings/base.py). A single sweep *step* —
# not just the whole sweep — can itself run for minutes at the largest sizes,
# so the token is re-checked at every attempt and before every `full_load`
# walk rather than once per sweep. Refreshing at 10 minutes rather than at the
# 15-minute deadline leaves a token just under the margin about 5 minutes of
# life, which covers a walk or an ordinary attempt but not an attempt that
# itself runs longer than that (a very slow step can still outlast it).
# Before this fix the token was cached for the life of the process with no
# refresh at all: a 17m51s `tasks` sweep spent its final (16,000-task) step
# entirely on 401s from an expired token, at the ~4.8 ms speed of an auth
# rejection rather than a database read — and nothing detected it, because the
# control sample of the time (`/api/v1/health/`) is unauthenticated and cannot
# see a 401.
TOKEN_REFRESH_AFTER = timedelta(minutes=10)


class InstrumentFault(RuntimeError):
    """The harness, not the API, is what failed — abort, never record a ceiling.

    Raised when every failure in a step is a 401/403. An API that is out of
    capacity returns 5xx, timeouts or slow 200s; it does not selectively reject
    credentials. A step like that measured the harness's own login, and recording
    it as a ceiling publishes a plausible-looking wrong number.
    """


AUTH_REJECTION_STATUSES = frozenset({401, 403})


@dataclass
class Sample:
    """One HTTP call."""

    ms: float
    status: int
    ok: bool


@dataclass
class StepResult:
    """Aggregate for one step of a dimension sweep."""

    step: int | str
    label: str
    n: int
    p50_ms: float
    p95_ms: float
    p99_ms: float
    max_ms: float
    error_rate: float
    breached: bool
    # Per-status-code counts across the step's samples, e.g. {"200": 29, "401": 1}.
    # `error_rate` alone cannot distinguish a wall of 401s (an expired token,
    # #3828) from a wall of 500s or timeouts — this is the breakdown that makes
    # that distinguishable after the fact, straight from the results JSON.
    status_histogram: dict[str, int] = field(default_factory=dict)
    # Host-noise control — see `control_sample()`. `control_p95_ms` is the same
    # measurement taken against a constant-work endpoint at the same moment, and
    # `load_avg` is the 1-minute host load. A step whose control is elevated was
    # measured on a busy machine and its number describes the host, not the API.
    control_p95_ms: float = 0.0
    load_avg: float = 0.0
    contaminated: bool = False
    attempts: int = 1
    notes: str = ""


@dataclass
class DimensionResult:
    dimension: str
    description: str
    steps: list[StepResult] = field(default_factory=list)
    ceiling: str | int | None = None
    constraint: str = ""


def p95_of(samples: list[Sample]) -> float:
    times = sorted(s.ms for s in samples)
    if not times:
        return 0.0
    return round(times[min(len(times) - 1, int(len(times) * 0.95))], 1)


def assert_no_auth_fault(label: str, samples: list[Sample], *, source: str) -> None:
    """Raise `InstrumentFault` when every failed sample was a 401/403.

    A sample set with no failures, or with any non-auth failure (5xx, timeout =
    status 0), is left to the normal breach logic: that is the API misbehaving.
    """
    failures = [s for s in samples if not s.ok]
    if failures and all(s.status in AUTH_REJECTION_STATUSES for s in failures):
        histogram = _status_histogram(samples)
        raise InstrumentFault(
            f"{label}: every failed {source} request was an auth rejection "
            f"(status histogram {histogram}). The harness lost its credentials; "
            "this is an instrument fault, not a capacity result. Nothing recorded."
        )


def measure_step(
    client: Client,
    *,
    step: int | str,
    label: str,
    take: Callable[[], list[Sample]],
    notes: str = "",
) -> StepResult:
    """Run one step, re-running it while the host-noise control says it is dirty.

    Returns the cleanest attempt. A step that never comes back clean is still
    returned, flagged `contaminated`, so the reader sees that it was attempted
    and why its number was not published — silently dropping it would misreport
    the sweep as having covered ground it did not.
    """
    best: StepResult | None = None
    for attempt in range(1, MAX_STEP_ATTEMPTS + 1):
        # Once per attempt, not per request (see `ensure_fresh_token`). A step
        # can retry for minutes (each retry sleeps and re-measures), so a token
        # fresh at the first attempt may be near expiry by the third.
        try:
            client.ensure_fresh_token()
        except requests.RequestException as exc:
            # The token endpoint is unreachable or hung: the API is not
            # answering, which is not an auth rejection. Record a failed,
            # contaminated attempt (never a published ceiling) and retry.
            failed = summarize(
                step, label, [Sample(ms=0.0, status=0, ok=False)], f"token refresh failed: {exc}"
            )
            failed.contaminated = True
            failed.attempts = attempt
            if best is None:
                best = failed
            print(f"    [token refresh failed: {exc}] retrying…", flush=True)
            time.sleep(15)
            continue
        control_a = control_sample(client)
        samples = take()
        control_b = control_sample(client)
        # Checked before anything is summarized, so a fault can never reach
        # `result.ceiling`: the control proves the credential, the step proves
        # the endpoint under test.
        assert_no_auth_fault(label, control_a + control_b, source="control")
        assert_no_auth_fault(label, samples, source="measured")
        control = max(p95_of(control_a), p95_of(control_b))
        load = os.getloadavg()[0]

        result = summarize(step, label, samples, notes)
        result.control_p95_ms = control
        result.load_avg = round(load, 2)
        result.attempts = attempt
        result.contaminated = control > CONTROL_P95_GATE_MS

        if best is None or control < best.control_p95_ms:
            best = result
        if not result.contaminated:
            return result
        print(
            f"    [noisy host: control p95={control}ms, load={load:.1f}] retrying…",
            flush=True,
        )
        time.sleep(15)
    assert best is not None
    return best


# Constant-cost authenticated probe used as the host-noise / auth-health
# control — see `control_sample()` and the `CONTROL_P95_GATE_MS` comment above
# for why this replaced `/api/v1/health/`. `MeView` (auth/me/) does one indexed
# `auth.User` primary-key lookup plus a `MeSerializer` call on `request.user` —
# no project- or task-scoped query, so its cost does not grow with however much
# data the capacity stack has been seeded with, which is what a noise control
# requires: it must measure the host/auth path, never the size under test.
CONTROL_PATH = "/api/v1/auth/me/"


def control_sample(client: Client, n: int = 12) -> list[Sample]:
    """Latency of a constant-work, authenticated endpoint — host-contention AND
    auth-health proxy. See `CONTROL_PATH`.
    """
    return [client.timed(CONTROL_PATH) for _ in range(n)]


def _status_histogram(samples: list[Sample]) -> dict[str, int]:
    """Per-status-code counts, e.g. `{"200": 29, "401": 1}` — see `StepResult`."""
    histogram: dict[str, int] = {}
    for s in samples:
        key = str(s.status)
        histogram[key] = histogram.get(key, 0) + 1
    return histogram


def summarize(step: int | str, label: str, samples: list[Sample], notes: str = "") -> StepResult:
    times = sorted(s.ms for s in samples)
    errors = sum(1 for s in samples if not s.ok)
    rate = errors / len(samples) if samples else 1.0

    def pct(p: float) -> float:
        if not times:
            return 0.0
        idx = min(len(times) - 1, int(len(times) * p))
        return round(times[idx], 1)

    p95 = pct(0.95)
    return StepResult(
        step=step,
        label=label,
        n=len(samples),
        p50_ms=round(statistics.median(times), 1) if times else 0.0,
        p95_ms=p95,
        p99_ms=pct(0.99),
        max_ms=round(max(times), 1) if times else 0.0,
        error_rate=round(rate, 4),
        breached=p95 > P95_GATE_MS or rate > ERROR_RATE_GATE,
        status_histogram=_status_histogram(samples),
        notes=notes,
    )


# The token endpoint carries a deliberately tight anti-credential-stuffing
# throttle. Re-authenticating on every REQUEST would trip it and measure the
# throttle instead of the API — so the token is still minted once and shared
# across the harness, but now on a schedule (`TOKEN_REFRESH_AFTER`) rather than
# cached for the life of the process. See that constant's comment for why an
# indefinite cache was the #3828 root cause.
@dataclass
class _CachedToken:
    """A minted bearer token plus when it was minted (`time.monotonic()`)."""

    token: str
    minted_at: float


_TOKEN_CACHE: dict[str, _CachedToken] = {}


def _token_is_fresh(cached: _CachedToken, *, now: float) -> bool:
    """True while `cached` is still inside the refresh margin.

    A standalone function so the refresh boundary is unit-testable without a
    live token endpoint — see `tests/perf/test_capacity_harness.py`.
    """
    return (now - cached.minted_at) < TOKEN_REFRESH_AFTER.total_seconds()


def preflight_secrets() -> None:
    """Fail in a second if any of the three stack secrets is missing or too short.

    `seed()` captures docker output, so a missing `CAPACITY_DB_PASSWORD` would
    otherwise surface at the first seed as a bare `CalledProcessError` with no
    explanation.
    """
    owner_password()
    problems = []
    if not os.environ.get(INTEGRATION_KEY_ENV, "").strip():
        problems.append(f"{INTEGRATION_KEY_ENV} is not set (see README step 0a)")
    db_password = os.environ.get(DB_PASSWORD_ENV, "").strip()
    if len(db_password) < MIN_DB_PASSWORD_LENGTH:
        problems.append(
            f"{DB_PASSWORD_ENV} must be set to at least {MIN_DB_PASSWORD_LENGTH} "
            "characters — settings.prod refuses to boot on a shorter service "
            "password (README step 0c)"
        )
    if problems:
        raise SystemExit("Capacity stack secrets missing:\n  " + "\n  ".join(problems))


def owner_password() -> str:
    """The load driver's password, or a hard stop explaining how to mint one.

    Also called once from `main()` rather than only lazily at first login: the
    failure has to land before the sweep seeds anything, not at the first login
    after the first seed.
    """
    password = os.environ.get(OWNER_PASSWORD_ENV, "").strip()
    if not password:
        raise SystemExit(
            f"{OWNER_PASSWORD_ENV} is not set — the capacity owner's password is "
            "supplied from the environment, never committed. Mint a throwaway one:\n"
            f"  export {OWNER_PASSWORD_ENV}=$(python3 -c "
            "'import secrets; print(secrets.token_urlsafe(16))')\n"
            "See packages/api/perf/capacity/README.md."
        )
    return password


class Client:
    """Thin authenticated API client."""

    def __init__(self, base_url: str = BASE_URL) -> None:
        self.base_url = base_url
        self.token = self._login()

    def _login(self) -> str:
        cached = _TOKEN_CACHE.get(self.base_url)
        if cached is not None and _token_is_fresh(cached, now=time.monotonic()):
            return cached.token
        # Back off through the auth throttle rather than failing the sweep.
        last: requests.Response | None = None
        for attempt in range(6):
            r = requests.post(
                f"{self.base_url}/api/v1/auth/token/",
                json={"username": OWNER_EMAIL, "password": owner_password()},
                timeout=30,
            )
            if r.status_code == 200:
                token = str(r.json()["access"])
                _TOKEN_CACHE[self.base_url] = _CachedToken(token=token, minted_at=time.monotonic())
                return token
            last = r
            if r.status_code != 429:
                break
            time.sleep(2**attempt)
        if last is not None:
            last.raise_for_status()
        raise RuntimeError("Could not authenticate against the capacity stack.")

    def ensure_fresh_token(self) -> None:
        """Re-mint the bearer token if it has passed `TOKEN_REFRESH_AFTER`.

        Called once per `measure_step` attempt and before each `full_load`
        walk, not per request: the cache lookup is cheap, but the token only
        needs to change on a ~10-minute cadence, so checking per request buys
        nothing. A token just under the margin still has about 5 minutes of
        life, enough for a walk or an ordinary attempt. Raises
        `requests.RequestException` when the token endpoint is unreachable;
        callers record that as a failed sample or attempt, not an auth fault.
        """
        self.token = self._login()

    @property
    def headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}

    def timed(self, path: str, session: requests.Session | None = None) -> Sample:
        sess = session or requests
        start = time.perf_counter()
        try:
            r = sess.get(f"{self.base_url}{path}", headers=self.headers, timeout=120)
            ms = (time.perf_counter() - start) * 1000
            return Sample(ms=ms, status=r.status_code, ok=r.status_code < 400)
        except requests.RequestException:
            ms = (time.perf_counter() - start) * 1000
            return Sample(ms=ms, status=0, ok=False)

    def first_project_id(self) -> str:
        r = requests.get(
            f"{self.base_url}/api/v1/projects/?page_size=1", headers=self.headers, timeout=60
        )
        r.raise_for_status()
        results = r.json()["results"]
        if not results:
            raise RuntimeError("No projects — seed the capacity program first.")
        return str(results[0]["id"])


def seed(*, projects: int, tasks: int, edge_ratio: float = 1.0) -> None:
    """Re-seed the capacity stack at a given size (blocks until complete)."""
    cmd = [
        "docker",
        "compose",
        "-f",
        str(COMPOSE_FILE),
        "run",
        "--rm",
        "seeder",
        "python",
        "manage.py",
        "seed_capacity",
        "--projects",
        str(projects),
        "--tasks",
        str(tasks),
        "--edge-ratio",
        str(edge_ratio),
        "--reset",
    ]
    subprocess.run(cmd, check=True, capture_output=True, text=True)
    analyze()


def analyze() -> None:
    """Refresh planner statistics after a seed.

    `seed_capacity` bulk-loads and `--reset` rewrites the tables, so until
    autovacuum catches up the planner works from stale or absent statistics.
    A step then measures whichever plan that produces, and autovacuum landing
    mid-step changes the answer part-way through a sweep.
    """
    subprocess.run(
        [
            "docker", "compose", "-f", str(COMPOSE_FILE),
            "exec", "-T", "db", "psql", "-U", "trueppm", "-d", "trueppm", "-c", "ANALYZE",
        ],
        check=True,
        capture_output=True,
        text=True,
    )  # fmt: skip


def repeat(fn: Callable[[], Sample], n: int) -> list[Sample]:
    return [fn() for _ in range(n)]


def concurrent(
    fn: Callable[[requests.Session], Sample], *, workers: int, per_worker: int
) -> list[Sample]:
    """Drive `workers` threads, each issuing `per_worker` sequential calls.

    Each worker owns its own Session: sharing one across threads would measure
    contention in the client's connection pool rather than capacity in the server.
    """

    def run_one(_: int) -> list[Sample]:
        with requests.Session() as session:
            return [fn(session) for _ in range(per_worker)]

    with ThreadPoolExecutor(max_workers=workers) as pool:
        batches = list(pool.map(run_one, range(workers)))
    return [s for batch in batches for s in batch]


# ──────────────────────────────────────────────────────────────────────────
# Dimensions
# ──────────────────────────────────────────────────────────────────────────


def dimension_tasks(steps: Iterable[int]) -> DimensionResult:
    """Tasks per project — the number everyone asks about."""
    result = DimensionResult(
        dimension="tasks_per_project",
        description=(
            "Single project re-seeded at each size. Measures the schedule-open read "
            "path (paginated task list), which is what the Gantt fetches on open."
        ),
        constraint=(
            "#2277 — the Schedule loads the whole project into memory via fetchAllPagesParallel"
        ),
    )
    for size in steps:
        print(f"  seeding {size} tasks…", flush=True)
        seed(projects=1, tasks=size)
        client = Client()
        pid = client.first_project_id()
        path = f"/api/v1/tasks/?project={pid}&page_size=100"
        repeat(lambda c=client, u=path: c.timed(u), WARMUP_REQUESTS)  # warm caches/connection
        step = measure_step(
            client,
            step=size,
            label=f"{size} tasks — first page",
            take=lambda c=client, u=path: repeat(lambda: c.timed(u), 30),
        )
        report(step)
        result.steps.append(step)
        if step.breached and not step.contaminated:
            result.ceiling = size
            break
    return result


def report(step: StepResult) -> None:
    flag = " CONTAMINATED" if step.contaminated else ""
    print(
        f"    p50={step.p50_ms}ms p95={step.p95_ms}ms err={step.error_rate} "
        f"status={step.status_histogram} "
        f"control={step.control_p95_ms}ms load={step.load_avg} "
        f"breached={step.breached}{flag}",
        flush=True,
    )


def _bootstrap_read(pid: str, client: Client, start: float) -> Sample:
    """One `GET /schedule-tasks/` — the Schedule's slim first-paint read (#3382).

    Unpaginated by design: it answers the whole project or refuses. A project above
    the route's ceiling answers `400 schedule_too_large`, which is recorded as a
    failed 400 sample so the step's `status_histogram` names the refusal instead of
    reporting it as a latency. That breach is the route's configured ceiling, not a
    measured capacity limit, and must not be published as one.
    """
    try:
        r = requests.get(
            f"{BASE_URL}/api/v1/schedule-tasks/?project={pid}",
            headers=client.headers,
            timeout=180,
        )
    except requests.RequestException:
        # Same convention as `Client.timed`: a timeout is status 0.
        return Sample(ms=(time.perf_counter() - start) * 1000, status=0, ok=False)
    return Sample(
        ms=(time.perf_counter() - start) * 1000,
        status=r.status_code,
        ok=r.status_code < 400,
    )


def dimension_full_load(steps: Iterable[int]) -> DimensionResult:
    """The whole-project read the Schedule actually performs (#2277)."""
    # What each mode's number means for the Schedule. Since #3382 the first bar comes
    # from the bootstrap read; the full-row walk runs after it, so it is not what the
    # first bar waits for (the first bar also waits for the dependency walk, which
    # this harness does not time).
    _FULL_LOAD_MEANING = {
        "bootstrap": (
            "This is a lower bound on the server cost of the first bar, which also "
            "waits for every dependency."
        ),
        "keyset": (
            "This is the full-row read the Schedule issues after the bootstrap, so it "
            "is not what the first bar waits for."
        ),
        "offset": (
            "This is the full-row read the Schedule issues after the bootstrap, so it "
            "is not what the first bar waits for."
        ),
    }
    if FULL_LOAD_PAGINATION not in FULL_LOAD_MODES:
        # A typo used to fall through to the page-number walk and publish it under
        # the wrong label; refuse instead.
        raise ValueError(
            f"{FULL_LOAD_PAGINATION_ENV}={FULL_LOAD_PAGINATION!r}: expected one of "
            f"{', '.join(FULL_LOAD_MODES)}"
        )
    result = DimensionResult(
        dimension="full_project_load",
        description=(
            "Every page of the task list for one project, fetched serially. "
            f"{_FULL_LOAD_MEANING[FULL_LOAD_PAGINATION]} Measures "
            f"the {FULL_LOAD_PAGINATION} read ({FULL_LOAD_PAGINATION_ENV}); "
            "`bootstrap` is one unpaginated request, not a walk."
        ),
        constraint="#2277 — no windowing; the client holds the entire task set",
    )
    for size in steps:
        print(f"  seeding {size} tasks…", flush=True)
        seed(projects=1, tasks=size)
        client = Client()
        pid = client.first_project_id()

        def full_load(pid: str = pid, client: Client = client) -> Sample:
            # A regressed build can take ~40 s per walk, so 21 samples outlast
            # the token margin; check before each walk, not just per step.
            try:
                client.ensure_fresh_token()
            except requests.RequestException:
                # Untimed: no request was made to the endpoint under test.
                return Sample(ms=0.0, status=0, ok=False)
            start = time.perf_counter()
            if FULL_LOAD_PAGINATION == "bootstrap":
                return _bootstrap_read(pid, client, start)
            page = 1
            ok = True
            status = 200
            # `keyset` is what the Schedule reads since #3381 (500-row pages,
            # following the `next` cursor); `offset` is the page-number walk the
            # 2026-09-16 numbers in sizing.md were measured against.
            url = (
                f"{BASE_URL}/api/v1/tasks/?project={pid}&page_size=500&pagination=keyset"
                if FULL_LOAD_PAGINATION == "keyset"
                else None
            )
            while True:
                try:
                    r = requests.get(
                        url or f"{BASE_URL}/api/v1/tasks/?project={pid}&page_size=200&page={page}",
                        headers=client.headers,
                        timeout=180,
                    )
                except requests.RequestException:
                    # Same convention as `Client.timed`: a timeout is status 0.
                    status = 0
                    ok = False
                    break
                status = r.status_code
                if r.status_code >= 400:
                    ok = False
                    break
                next_url = r.json().get("next")
                if not next_url:
                    break
                if url is not None:
                    # Rebuilt against BASE_URL, as the web client does, so a
                    # proxy-facing absolute `next` cannot redirect the walk.
                    url = f"{BASE_URL}/api/v1/tasks/?{urlsplit(next_url).query}"
                page += 1
            return Sample(ms=(time.perf_counter() - start) * 1000, status=status, ok=ok)

        # Same warm-up as `dimension_tasks`. Without it the first measured
        # sample of every step is the cold read straight after a re-seed.
        repeat(full_load, WARMUP_REQUESTS)
        step = measure_step(
            client,
            step=size,
            label=f"{size} tasks — full load",
            # Bind the loop's closure by default-arg, matching the idiom used by the
            # other steps in this file — `full_load` is rebound each iteration (S1515).
            take=lambda f=full_load: repeat(f, FULL_LOAD_SAMPLES),
        )
        report(step)
        result.steps.append(step)
        if step.breached and not step.contaminated:
            result.ceiling = size
            break
    return result


def dimension_concurrency(task_size: int, steps: Iterable[int]) -> DimensionResult:
    """Concurrent authenticated readers against a fixed project size."""
    result = DimensionResult(
        dimension="concurrent_users",
        description=(
            f"Fixed {task_size}-task project; concurrent authenticated clients each "
            "reading the task list in a loop."
        ),
        constraint=(
            "The shipped image runs a SINGLE uvicorn process (Dockerfile CMD, no "
            "--workers), and settings.prod sets ATOMIC_REQUESTS with no pooler (#2275)"
        ),
    )
    print(f"  seeding {task_size} tasks…", flush=True)
    seed(projects=1, tasks=task_size)
    client = Client()
    pid = client.first_project_id()
    path = f"/api/v1/tasks/?project={pid}&page_size=100"

    # Warm before the first step. Without this the very first sample is a cold
    # read taken moments after a re-seed, and because each step takes relatively
    # few samples, p95 is close to the worst sample — so the cold call alone set
    # the "ceiling" at 1 concurrent user, which is nonsense.
    repeat(lambda: client.timed(path), 10)

    for workers in steps:
        step = measure_step(
            client,
            step=workers,
            label=f"{workers} concurrent readers",
            take=lambda w=workers: concurrent(
                lambda session: client.timed(path, session), workers=w, per_worker=25
            ),
        )
        report(step)
        result.steps.append(step)
        if step.breached and not step.contaminated:
            result.ceiling = workers
            break
    return result


def dimension_edges(task_size: int, ratios: Iterable[float]) -> DimensionResult:
    """Dependency-edge density — CPM cost is edge-driven, not task-driven."""
    result = DimensionResult(
        dimension="dependency_edges",
        description=(
            f"Fixed {task_size}-task project re-seeded at rising edge:task ratios. "
            "Measures the dependency list read at each density."
        ),
        constraint="CPM is O(V+E); edge count drives recompute more than task count",
    )
    for ratio in ratios:
        edges = int(task_size * ratio)
        print(f"  seeding {task_size} tasks / ~{edges} edges…", flush=True)
        seed(projects=1, tasks=task_size, edge_ratio=ratio)
        client = Client()
        pid = client.first_project_id()
        path = f"/api/v1/dependencies/?project={pid}&page_size=200"
        repeat(lambda c=client, u=path: c.timed(u), 5)
        step = measure_step(
            client,
            step=f"{ratio}x",
            label=f"~{edges} edges ({ratio}x)",
            take=lambda c=client, u=path: repeat(lambda: c.timed(u), 25),
        )
        report(step)
        result.steps.append(step)
        if step.breached and not step.contaminated:
            result.ceiling = f"{ratio}x ({edges} edges)"
            break
    return result


def dimension_workspace(steps: Iterable[tuple[int, int]]) -> DimensionResult:
    """Projects per workspace, and total tasks across them."""
    result = DimensionResult(
        dimension="workspace_totals",
        description="Many projects in one program; measures the project-list read.",
        constraint="#1482 — the project list is the known N+1 path",
    )
    for projects, tasks in steps:
        total = projects * tasks
        print(f"  seeding {projects} projects x {tasks} tasks = {total}…", flush=True)
        seed(projects=projects, tasks=tasks)
        client = Client()
        path = "/api/v1/projects/?page_size=100"
        repeat(lambda c=client, u=path: c.timed(u), 5)
        step = measure_step(
            client,
            step=f"{projects}x{tasks}",
            label=f"{projects} projects / {total} tasks",
            take=lambda c=client, u=path: repeat(lambda: c.timed(u), 25),
        )
        report(step)
        result.steps.append(step)
        if step.breached and not step.contaminated:
            result.ceiling = f"{projects} projects / {total} tasks"
            break
    return result


DIMENSIONS: dict[str, Callable[[], DimensionResult]] = {
    "tasks": lambda: dimension_tasks([500, 1000, 2000, 4000, 8000, 16000]),
    "full_load": lambda: dimension_full_load([100, 250, 500, 1000, 2000, 4000]),
    "concurrency": lambda: dimension_concurrency(4000, [1, 2, 5, 10, 20, 40, 80]),
    "edges": lambda: dimension_edges(4000, [1.0, 1.5, 2.0, 3.0]),
    "workspace": lambda: dimension_workspace([(5, 500), (10, 1000), (25, 1000), (50, 1000)]),
}


def _run_text(cmd: list[str]) -> str | None:
    """Best-effort command output; `None` when the tool is absent or fails."""
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=30)
    except (subprocess.SubprocessError, FileNotFoundError, OSError):
        return None
    return out.stdout.strip() or None


def _int_or_none(value: str | None) -> int | None:
    return int(value) if value and value.isdigit() else None


def parse_meminfo(text: str) -> dict[str, int]:
    """`/proc/meminfo` text to `{"mem_total_mib": .., "swap_total_mib": ..}`."""
    names = {"MemTotal": "mem_total_mib", "SwapTotal": "swap_total_mib"}
    found: dict[str, int] = {}
    for line in text.splitlines():
        key, _, rest = line.partition(":")
        parts = rest.split()
        if key in names and parts and parts[0].isdigit():
            found[names[key]] = int(parts[0]) // 1024
    return found


def collect_host_metadata() -> dict[str, Any]:
    """What the numbers were measured on.

    `os.cpu_count()` alone reports the same count for differently-binned chips
    with another performance/efficiency split, and two machines were published
    as one. Docker's allocation matters as much as the host's: the database and
    API run inside the VM. Every field is best-effort (`None` when unavailable,
    e.g. the chip fields off macOS, or the Docker fields with the stack down) so
    a missing tool never aborts a sweep.
    """
    host: dict[str, Any] = {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpu_count": os.cpu_count(),
        "chip_model": None,
        "performance_cores": None,
        "efficiency_cores": None,
        "load_avg_at_finish": [round(v, 2) for v in os.getloadavg()],
    }
    if sys.platform == "darwin":
        host["chip_model"] = _run_text(["sysctl", "-n", "machdep.cpu.brand_string"])
        # perflevel0 is the performance cluster, perflevel1 the efficiency one.
        host["performance_cores"] = _int_or_none(
            _run_text(["sysctl", "-n", "hw.perflevel0.logicalcpu"])
        )
        host["efficiency_cores"] = _int_or_none(
            _run_text(["sysctl", "-n", "hw.perflevel1.logicalcpu"])
        )

    docker: dict[str, Any] = {
        "cpus": _int_or_none(_run_text(["docker", "info", "--format", "{{.NCPU}}"])),
        "mem_total_mib": None,
        "swap_total_mib": None,
    }
    # Read from inside the VM: `docker info` has no swap figure.
    meminfo = _run_text(
        ["docker", "compose", "-f", str(COMPOSE_FILE), "exec", "-T", "db", "cat", "/proc/meminfo"]
    )
    if meminfo:
        docker.update(parse_meminfo(meminfo))
    host["docker"] = docker
    host["note"] = (
        "Shared developer workstation, not an idle host. Every step carries "
        "its own control measurement and load average; steps flagged "
        "`contaminated` were measured while the host was busy and must not "
        "be published as capacity numbers."
    )
    return host


def _git_sha() -> str:
    """The commit the measured image was built from — a number without one is unrepeatable."""
    try:
        out = subprocess.run(
            ["git", "rev-parse", "HEAD"], capture_output=True, text=True, check=True
        )
        return out.stdout.strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        return "unknown"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--dimension",
        default="all",
        choices=[*DIMENSIONS.keys(), "all"],
        help="Which dimension to sweep.",
    )
    parser.add_argument("--out", type=Path, help="Directory to write the JSON result into.")
    args = parser.parse_args()

    # Before any stack work: a missing credential should cost a second, not the
    # several minutes it takes to seed the first step and then fail to log in.
    preflight_secrets()

    names = list(DIMENSIONS) if args.dimension == "all" else [args.dimension]
    results: list[dict[str, Any]] = []
    for name in names:
        print(f"\n=== {name} ===", flush=True)
        try:
            result = DIMENSIONS[name]()
        except InstrumentFault as fault:
            # No result file: a sweep that hit an instrument fault has no
            # trustworthy ceiling to record.
            print(f"\nINSTRUMENT FAULT — aborting, nothing written.\n{fault}", file=sys.stderr)
            return 2
        results.append(asdict(result))

    payload = {
        "gates": {
            "p95_ms": P95_GATE_MS,
            "error_rate": ERROR_RATE_GATE,
            "control_p95_ms": CONTROL_P95_GATE_MS,
        },
        "host": collect_host_metadata(),
        "git_sha": _git_sha(),
        "base_url": BASE_URL,
        "dimensions": results,
    }
    text = json.dumps(payload, indent=2)
    if args.out:
        args.out.mkdir(parents=True, exist_ok=True)
        target = args.out / f"capacity-{args.dimension}.json"
        target.write_text(text)
        print(f"\nwrote {target}")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
