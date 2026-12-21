"""Backend neutrality: the import rule and the adversarial contract test (#653, ADR-0080 §E).

Every registered workflow needs a :class:`_Scenario` here: its input and what it
must have done to the outside world. It runs on the default backend and on
:class:`~trueppm_api.workflows.testing.AdversarialBackend`, and both must reach the
same observation.
"""

from __future__ import annotations

import subprocess
import sys
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest

from trueppm_api.apps.workflow_engine.models import WorkflowOutboxRow, WorkflowOutboxStatus
from trueppm_api.apps.workflow_engine.tasks import _do_advance
from trueppm_api.workflows.backends.default import DefaultWorkflowBackend
from trueppm_api.workflows.interface import WorkflowStatus
from trueppm_api.workflows.registry import WORKFLOWS, WorkflowDefinition, WorkflowStep
from trueppm_api.workflows.testing import AdversarialBackend

API_ROOT = Path(__file__).resolve().parents[3]
CONSUMERS = API_ROOT / "src" / "trueppm_api" / "workflows" / "consumers"
BAD_IMPORTS = Path(__file__).parent / "fixtures" / "bad_consumer_import.py.txt"


# ---------------------------------------------------------------------------
# Layer 2: the lint rule
# ---------------------------------------------------------------------------


def _ruff(source: str, as_path: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            sys.executable,
            "-m",
            "ruff",
            "check",
            "--no-cache",
            "--stdin-filename",
            str(as_path),
            "-",
        ],
        input=source,
        capture_output=True,
        text=True,
        cwd=API_ROOT,
        check=False,
    )


def test_ruff_rejects_engine_imports_in_a_consumer() -> None:
    result = _ruff(BAD_IMPORTS.read_text(), CONSUMERS / "bad_consumer.py")
    assert result.returncode == 1, result.stdout + result.stderr
    for banned in ("celery", "dbos", "temporalio", "trueppm_api.workflows.backends"):
        assert f"`{banned}" in result.stdout, result.stdout
    assert result.stdout.count("TID251") >= 5


def test_the_same_imports_are_allowed_outside_consumers() -> None:
    result = _ruff(BAD_IMPORTS.read_text(), CONSUMERS.parent / "not_a_consumer.py")
    assert "TID251" not in result.stdout, result.stdout


# ---------------------------------------------------------------------------
# Layer 3: the contract test
# ---------------------------------------------------------------------------


@dataclass
class _Scenario:
    workflow_input: dict[str, Any]
    #: Stubs the outside world and yields a callable returning what happened to it.
    world: Callable[[], Any]


@contextmanager
def _requeue_world() -> Iterator[Callable[[], Any]]:
    """Observe *which* task was re-dispatched, not how often.

    Dispatch is at-least-once on any engine (a crash between ``send_task`` and the
    recorded result repeats it); the dispatched task's own idempotency absorbs the
    duplicate. Which task goes out, and that it goes out, must not depend on the
    backend.
    """
    sent: set[str] = set()
    stamped: set[str] = set()
    base = "trueppm_api.apps.scheduling.services."

    def dispatch(**kw: Any) -> str:
        sent.add(repr(sorted(kw.items())))
        return "task-id"

    with (
        patch(base + "failed_task_is_actionable", return_value=True),
        patch(base + "redispatch_dead_lettered_task", side_effect=dispatch),
        patch(base + "mark_failed_task_retried", side_effect=lambda pk, by: stamped.add(pk)),
    ):
        yield lambda: (sorted(sent), sorted(stamped))


SCENARIOS: dict[str, _Scenario] = {
    "scheduling.requeue_failed_task": _Scenario(
        {"failed_task_id": "f1", "task_name": "x.y", "args": [1], "kwargs": {}}, _requeue_world
    ),
}


def _run_default(name: str, workflow_input: dict[str, Any]) -> str:
    backend = DefaultWorkflowBackend()
    with patch("trueppm_api.apps.workflow_engine.tasks.advance_workflow_step.delay"):
        workflow_id = backend.start_workflow(name, workflow_input)
        for _ in range(20):
            row = WorkflowOutboxRow.objects.filter(
                workflow_id=workflow_id, status=WorkflowOutboxStatus.PENDING
            ).first()
            if row is None:
                break
            _do_advance(str(row.id))
    return str(backend.get_workflow_state(workflow_id).status.value)


def _run_adversarial(name: str, workflow_input: dict[str, Any]) -> str:
    backend = AdversarialBackend()
    workflow_id = backend.start_workflow(name, workflow_input, wait_for_completion=True)
    return str(backend.get_workflow_state(workflow_id).status.value)


BACKENDS = {"default": _run_default, "adversarial": _run_adversarial}


def _observe(backend: str, name: str, scenario: _Scenario) -> tuple[str, Any]:
    with scenario.world() as observe:
        status = BACKENDS[backend](name, scenario.workflow_input)
        return status, observe()


def test_every_registered_workflow_has_a_scenario() -> None:
    assert set(WORKFLOWS.all()) == set(SCENARIOS)


@pytest.mark.django_db
@pytest.mark.parametrize("name", sorted(SCENARIOS))
def test_registered_workflow_behaves_the_same_on_both_backends(name: str) -> None:
    default = _observe("default", name, SCENARIOS[name])
    adversarial = _observe("adversarial", name, SCENARIOS[name])
    assert default[0] == WorkflowStatus.COMPLETED.value
    assert default[1][0], "the scenario observed no effect, so it proves nothing"
    assert adversarial == default


# ---------------------------------------------------------------------------
# The contract test has teeth: deliberately bad workflows fail it
# ---------------------------------------------------------------------------

_LEDGER: list[str] = []


class _AppendsOnEveryExecution(WorkflowDefinition):
    """Bad: the activity is not idempotent, so a re-run writes a second row."""

    name = "test.bad.not_idempotent"

    def build_steps(self, workflow_input: dict[str, Any]) -> list[WorkflowStep]:
        return [WorkflowStep("charge", lambda ctx: _LEDGER.append("charge"))]


class _KeepsStateInMemory(WorkflowDefinition):
    """Bad: step two depends on an attribute step one set on the definition."""

    name = "test.bad.in_memory_state"

    def build_steps(self, workflow_input: dict[str, Any]) -> list[WorkflowStep]:
        def first(ctx: dict[str, Any]) -> None:
            self.token = "t"

        def second(ctx: dict[str, Any]) -> None:
            _LEDGER.append(self.token)

        return [WorkflowStep("first", first), WorkflowStep("second", second)]


@contextmanager
def _ledger_world() -> Iterator[Callable[[], Any]]:
    _LEDGER.clear()
    yield lambda: list(_LEDGER)


@pytest.fixture
def bad_workflows() -> Iterator[None]:
    for definition in (_AppendsOnEveryExecution(), _KeepsStateInMemory()):
        WORKFLOWS.register(definition)
    yield
    for name in (_AppendsOnEveryExecution.name, _KeepsStateInMemory.name):
        WORKFLOWS._registry.pop(name, None)


@pytest.mark.django_db
@pytest.mark.parametrize("bad", [_AppendsOnEveryExecution, _KeepsStateInMemory])
def test_a_bad_workflow_passes_on_default_and_fails_adversarially(
    bad_workflows: None, bad: type[WorkflowDefinition]
) -> None:
    scenario = _Scenario({}, _ledger_world)
    default = _observe("default", bad.name, scenario)
    adversarial = _observe("adversarial", bad.name, scenario)
    assert default[0] == WorkflowStatus.COMPLETED.value
    assert adversarial != default


def test_adversarial_backend_double_fires_timers_and_delays_signals() -> None:
    order: list[str] = []
    backend = AdversarialBackend()

    class _Ordered(WorkflowDefinition):
        name = "test.ordered"

        def build_steps(self, workflow_input: dict[str, Any]) -> list[WorkflowStep]:
            return [WorkflowStep("s", lambda ctx: order.append(ctx["workflow_input"]["id"]))]

    WORKFLOWS.register(_Ordered())
    try:
        first = backend.start_workflow(_Ordered.name, {"id": "a"})
        backend.start_workflow(_Ordered.name, {"id": "b"})
        backend.signal_workflow(first, "go", {})
        backend.sleep(first, timedelta(seconds=5))
        assert backend.delivered_signals == []
        backend.drain()
    finally:
        WORKFLOWS._registry.pop(_Ordered.name, None)

    assert order == ["b", "b", "a", "a"]
    assert [s for _, s, _ in backend.delivered_signals] == ["go"]
    assert [e.event_type for e in backend.get_history(first)].count("timer_fired") == 2
