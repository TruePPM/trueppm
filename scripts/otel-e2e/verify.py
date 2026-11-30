#!/usr/bin/env python3
"""Assert what a live OTel collector received from the API (#3944).

Reads the collector's file-exporter output (OTLP JSON, one request per line) and
its Prometheus endpoint dump, and checks the spans, metrics and attribute
contract for each transport that was driven. Stdlib only.

Usage:
    verify.py --dir DIR --run SERVICE_NAME:PROJECT_ID:USER_ID [--run ...]
    verify.py --self-test
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

SPAN_KIND_SERVER = 2
CANARY = "trueppm.telemetry.canary"
# ADR-0223 Phase 2 families the API process must deliver on every transport.
REQUIRED_METRICS = (
    "trueppm.outbox.depth",
    "trueppm.outbox.oldest_age_seconds",
    "trueppm.db.connections",
    "trueppm.broker.queue.depth",
    "trueppm.task.duration_seconds",
)
# Families named by the library instrumentors; matched by prefix.
REQUIRED_METRIC_PREFIXES = ("http.server.", "flower.task.runtime")
REQUIRED_PROMETHEUS = (
    "trueppm_outbox_depth",
    "trueppm_db_connections",
    "trueppm_task_duration_seconds",
)


def _attrs(items: list[dict[str, Any]] | None) -> dict[str, Any]:
    # OTLP JSON wraps each value in a one-key type tag, e.g. {"stringValue": "x"}.
    return {
        i["key"]: next(iter(i.get("value", {}).values()), None) for i in items or []
    }


def _lines(path: Path) -> Iterator[dict[str, Any]]:
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            yield json.loads(line)


def load_spans(path: Path) -> list[dict[str, Any]]:
    spans = []
    for request in _lines(path):
        for block in request.get("resourceSpans", []):
            resource = _attrs(block.get("resource", {}).get("attributes"))
            for scope in block.get("scopeSpans", []):
                for span in scope.get("spans", []):
                    spans.append(
                        {
                            "resource": resource,
                            "scope": scope.get("scope", {}).get("name", ""),
                            "name": span.get("name", ""),
                            "kind": span.get("kind"),
                            "trace_id": span.get("traceId", ""),
                            "span_id": span.get("spanId", ""),
                            "attributes": _attrs(span.get("attributes")),
                        }
                    )
    return spans


def load_metrics(path: Path) -> list[dict[str, Any]]:
    found = []
    for request in _lines(path):
        for block in request.get("resourceMetrics", []):
            resource = _attrs(block.get("resource", {}).get("attributes"))
            for scope in block.get("scopeMetrics", []):
                for metric in scope.get("metrics", []):
                    points: list[Any] = []
                    for kind in ("gauge", "sum", "histogram", "exponentialHistogram"):
                        points += metric.get(kind, {}).get("dataPoints", [])
                    found.append(
                        {
                            "resource": resource,
                            "name": metric.get("name", ""),
                            "points": points,
                        }
                    )
    return found


def check_run(
    spans: list[dict[str, Any]],
    metrics: list[dict[str, Any]],
    service: str,
    project_id: str,
    user_id: str,
) -> list[str]:
    """Return every unmet expectation for one transport's ``service.name``."""
    problems: list[str] = []
    mine = [s for s in spans if s["resource"].get("service.name") == service]
    my_metrics = [m for m in metrics if m["resource"].get("service.name") == service]
    if not mine:
        return [f"{service}: the collector received no spans"]

    def resource_contract(resource: dict[str, Any], what: str) -> None:
        if resource.get("service.namespace") != "trueppm":
            problems.append(
                f"{service}: {what} lacks resource service.namespace=trueppm"
            )
        if resource.get("trueppm.edition") != "community":
            problems.append(
                f"{service}: {what} lacks resource trueppm.edition=community"
            )
        if not resource.get("service.version"):
            problems.append(f"{service}: {what} lacks resource service.version")

    for span in mine:
        if len(span["trace_id"]) == 0 or len(span["span_id"]) == 0:
            problems.append(f"{service}: span {span['name']!r} has no trace/span id")
            break

    http = [
        s
        for s in mine
        if s["kind"] == SPAN_KIND_SERVER
        and s["attributes"].get("trueppm.project.id") == project_id
    ]
    if not http:
        problems.append(
            f"{service}: no HTTP server span with trueppm.project.id={project_id}"
        )
    else:
        got = http[0]["attributes"]
        resource_contract(http[0]["resource"], "the HTTP span")
        if got.get("trueppm.user.id") != user_id:
            problems.append(f"{service}: HTTP span trueppm.user.id != {user_id}")
        if not got.get("trueppm.user.role"):
            problems.append(f"{service}: HTTP span lacks trueppm.user.role")
        if any("@" in str(v) for v in got.values()):
            problems.append(f"{service}: HTTP span carries an email-like value")

    if not any(
        s["scope"].endswith(".celery") and "otel_e2e.noop" in s["name"] for s in mine
    ):
        problems.append(f"{service}: no Celery task span")
    # Same trace as the request: test-database setup also emits DB spans, and
    # those alone would not show that a request's queries are exported with it.
    request_traces = {s["trace_id"] for s in http}
    if not any(
        s["scope"].endswith(".psycopg")
        and s["attributes"].get("db.system") == "postgresql"
        and s["trace_id"] in request_traces
        for s in mine
    ):
        problems.append(f"{service}: no psycopg DB span in the HTTP request's trace")
    canary = [s for s in mine if s["name"] == CANARY]
    if not canary:
        problems.append(f"{service}: canary span {CANARY!r} not received")
    else:
        resource_contract(canary[0]["resource"], "the canary span")
        if canary[0]["attributes"].get("trueppm.telemetry.test") is not True:
            problems.append(f"{service}: canary span lacks trueppm.telemetry.test=true")

    names = {m["name"] for m in my_metrics if m["points"]}
    for name in REQUIRED_METRICS:
        if name not in names:
            problems.append(
                f"{service}: metric {name} not received (or has no data points)"
            )
    for prefix in REQUIRED_METRIC_PREFIXES:
        if not any(n.startswith(prefix) for n in names):
            problems.append(f"{service}: no {prefix}* metric received")
    if my_metrics:
        resource_contract(my_metrics[0]["resource"], "metrics")
    return problems


def check(directory: Path, runs: list[tuple[str, str, str]]) -> list[str]:
    spans = load_spans(directory / "traces.jsonl")
    metrics = load_metrics(directory / "metrics.jsonl")
    problems = [] if runs else ["no runs to verify"]
    for service, project_id, user_id in runs:
        problems += check_run(spans, metrics, service, project_id, user_id)
    prom = directory / "prometheus.txt"
    text = prom.read_text(encoding="utf-8") if prom.exists() else ""
    for name in REQUIRED_PROMETHEUS:
        # A sample line, not the "# HELP"/"# TYPE" header.
        if not any(line.startswith(name) for line in text.splitlines()):
            problems.append(f"prometheus endpoint exposes no {name}* sample")
    if not problems:
        print(
            f"collector received {len(spans)} spans and {len(metrics)} metric entries"
        )
    return problems


def _good_fixture(directory: Path) -> None:
    def kv(values: dict[str, Any]) -> list[dict[str, Any]]:
        return [
            {"key": k, "value": {"boolValue" if v is True else "stringValue": v}}
            for k, v in values.items()
        ]

    resource = {
        "attributes": kv(
            {
                "service.name": "svc",
                "service.namespace": "trueppm",
                "service.version": "1",
                "trueppm.edition": "community",
            }
        )
    }

    def scope(
        name: str, span: str, attributes: dict[str, Any], kind: int = 1
    ) -> dict[str, Any]:
        body = {"name": span, "kind": kind, "traceId": "a", "spanId": "b"}
        return {
            "scope": {"name": name},
            "spans": [{**body, "attributes": kv(attributes)}],
        }

    identity = {
        "trueppm.project.id": "p",
        "trueppm.user.id": "7",
        "trueppm.user.role": "OWNER",
    }
    scopes = [
        scope("x.django", "GET", identity, SPAN_KIND_SERVER),
        scope("x.celery", "run/trueppm.otel_e2e.noop", {}),
        scope("x.psycopg", "SELECT", {"db.system": "postgresql"}),
        scope("t", CANARY, {"trueppm.telemetry.test": True}),
    ]
    traces = {"resourceSpans": [{"resource": resource, "scopeSpans": scopes}]}
    names = [*REQUIRED_METRICS, "http.server.duration", "flower.task.runtime.seconds"]
    entries = [{"name": n, "gauge": {"dataPoints": [{"asInt": "1"}]}} for n in names]
    metrics = {
        "resourceMetrics": [
            {"resource": resource, "scopeMetrics": [{"metrics": entries}]}
        ]
    }
    (directory / "traces.jsonl").write_text(json.dumps(traces) + "\n", encoding="utf-8")
    (directory / "metrics.jsonl").write_text(
        json.dumps(metrics) + "\n", encoding="utf-8"
    )
    samples = "".join(f"{n}{{}} 1\n" for n in REQUIRED_PROMETHEUS)
    (directory / "prometheus.txt").write_text(samples, encoding="utf-8")


def self_test() -> int:
    """Prove the verifier passes good output and fails each broken variant."""
    runs = [("svc", "p", "7")]
    mutations = {
        "no spans": ("traces.jsonl", '"svc"', '"other"'),
        "no project id": ("traces.jsonl", "trueppm.project.id", "x.project.id"),
        "no role": ("traces.jsonl", "trueppm.user.role", "x.role"),
        "email leaked": ("traces.jsonl", '"OWNER"', '"a@b.c"'),
        "no celery span": ("traces.jsonl", "x.celery", "x.other"),
        "no db span": ("traces.jsonl", "x.psycopg", "x.other"),
        "db span in another trace": (
            "traces.jsonl",
            '"SELECT", "kind": 1, "traceId": "a"',
            '"SELECT", "kind": 1, "traceId": "z"',
        ),
        "no canary": ("traces.jsonl", CANARY, "renamed"),
        "wrong edition": ("traces.jsonl", '"community"', '"enterprise"'),
        "missing gauge": ("metrics.jsonl", "trueppm.db.connections", "renamed"),
        "missing http metric": ("metrics.jsonl", "http.server.", "x."),
        "empty points": ("metrics.jsonl", '[{"asInt": "1"}]', "[]"),
        "prometheus empty": ("prometheus.txt", "trueppm_", "# HELP trueppm_"),
    }
    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        _good_fixture(directory)
        if problems := check(directory, runs):
            failures.append(f"good fixture rejected: {problems}")
        if not check(directory, []):
            failures.append("zero runs accepted")
        for label, (name, old, new) in mutations.items():
            _good_fixture(directory)
            path = directory / name
            text = path.read_text(encoding="utf-8")
            if old not in text:
                failures.append(f"{label}: mutation did not apply")
                continue
            path.write_text(text.replace(old, new), encoding="utf-8")
            if not check(directory, runs):
                failures.append(f"{label}: not detected")
    for failure in failures:
        print(f"self-test FAIL: {failure}", file=sys.stderr)
    if not failures:
        print(f"self-test OK: {len(mutations) + 1} broken variants rejected")
    return 1 if failures else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--dir", type=Path)
    parser.add_argument("--run", action="append", default=[])
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    if args.dir is None:
        parser.error("--dir is required")
    problems = check(args.dir, [tuple(r.split(":")) for r in args.run])
    for problem in problems:
        print(f"FAIL: {problem}", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
