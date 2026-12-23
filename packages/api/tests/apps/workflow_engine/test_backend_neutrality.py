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
from trueppm_api.workflows import services
from trueppm_api.workflows.backends.default import DefaultWorkflowBackend
from trueppm_api.workflows.interface import NonRetryableError, WorkflowStatus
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
    with patch("trueppm_api.workflows.services.get_backend", return_value=backend):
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


# ---------------------------------------------------------------------------
# Failure, compensation, run_activity, query and cancel
# ---------------------------------------------------------------------------


class _RollsBack(WorkflowDefinition):
    """Well-behaved: two steps to undo, a ``run_activity`` call, then a failure."""

    name = "test.rolls_back"

    def build_steps(self, workflow_input: dict[str, Any]) -> list[WorkflowStep]:
        def reserve(ctx: dict[str, Any]) -> dict[str, Any]:
            _LEDGER.append("reserve")
            return {"id": f"r-{ctx['workflow_input']['order']}"}

        def release(ctx: dict[str, Any]) -> None:
            _LEDGER.append(f"release {ctx['prior']['reserve']['id']}")

        def label(ctx: dict[str, Any]) -> dict[str, Any]:
            carrier = ctx.get("carrier", "default")
            _LEDGER.append(f"label {carrier}")
            return {"label": f"L-{carrier}"}

        def ship(ctx: dict[str, Any]) -> dict[str, Any]:
            printed = services.run_activity("label", {"carrier": "air"})
            _LEDGER.append(f"ship {printed['label']}")
            return {"tracking": "t1"}

        def recall(ctx: dict[str, Any]) -> None:
            _LEDGER.append(f"recall {ctx['prior']['ship']['tracking']}")
            if ctx["workflow_input"].get("recall_fails"):
                raise RuntimeError("carrier is down")

        def charge(ctx: dict[str, Any]) -> None:
            _LEDGER.append("charge")
            raise NonRetryableError("card declined")

        return [
            WorkflowStep("reserve", reserve, release),
            WorkflowStep("label", label),
            WorkflowStep("ship", ship, recall),
            WorkflowStep("charge", charge),
        ]

    def on_query(self, query: str, args: dict[str, Any]) -> Any:
        return {"query": query, **args}


@pytest.fixture
def rolls_back() -> Iterator[None]:
    _LEDGER.clear()
    WORKFLOWS.register(_RollsBack())
    yield
    WORKFLOWS._registry.pop(_RollsBack.name, None)


@contextmanager
def _distinct_effects_world() -> Iterator[Callable[[], Any]]:
    """Effects in first-seen order: each one here is idempotent, so a repeat is harmless."""
    _LEDGER.clear()
    yield lambda: list(dict.fromkeys(_LEDGER))


@pytest.mark.django_db
@pytest.mark.parametrize("recall_fails", [False, True])
def test_a_failing_workflow_rolls_back_the_same_on_both_backends(
    rolls_back: None, recall_fails: bool
) -> None:
    scenario = _Scenario({"order": "o1", "recall_fails": recall_fails}, _distinct_effects_world)
    default = _observe("default", _RollsBack.name, scenario)
    assert default == (
        WorkflowStatus.FAILED.value,
        [
            "reserve",
            "label default",
            "label air",
            "ship L-air",
            "charge",
            "recall t1",
            "release r-o1",
        ],
    )
    assert _observe("adversarial", _RollsBack.name, scenario) == default


def _drain_rolls_back(workflow_input: dict[str, Any]) -> tuple[AdversarialBackend, str]:
    backend = AdversarialBackend()
    with patch("trueppm_api.workflows.services.get_backend", return_value=backend):
        workflow_id = backend.start_workflow(
            _RollsBack.name, workflow_input, wait_for_completion=True
        )
    return backend, workflow_id


def test_adversarial_failure_compensates_each_completed_step_twice_in_reverse(
    rolls_back: None,
) -> None:
    backend, workflow_id = _drain_rolls_back({"order": "o1"})

    state = backend.get_workflow_state(workflow_id)
    assert state.status == WorkflowStatus.FAILED
    assert "card declined" in state.error
    # The failed step is not compensated; the finished ones are, last first.
    failed_at = _LEDGER.index("charge")
    assert _LEDGER[failed_at + 1 :] == ["recall t1"] * 2 + ["release r-o1"] * 2
    # run_activity: two executions, one recorded result, however often it is called.
    assert _LEDGER.count("label air") == 2
    assert set(state.result or {}) == {"reserve", "label", "ship"}
    assert [e.event_type for e in backend.get_history(workflow_id)][-3:] == [
        "step_compensated",
        "step_compensated",
        "workflow_failed",
    ]


def test_adversarial_compensation_that_raises_does_not_stop_the_rollback(
    rolls_back: None,
) -> None:
    backend, workflow_id = _drain_rolls_back({"order": "o1", "recall_fails": True})
    assert backend.get_workflow_state(workflow_id).status == WorkflowStatus.FAILED
    assert _LEDGER[-2:] == ["release r-o1"] * 2
    assert "compensation_failed" in [e.event_type for e in backend.get_history(workflow_id)]


def test_adversarial_run_activity_needs_a_step_and_a_known_name(rolls_back: None) -> None:
    backend = AdversarialBackend()
    with pytest.raises(RuntimeError, match="while a step is executing"):
        backend.run_activity("label", {})

    class _CallsAnUnknownActivity(WorkflowDefinition):
        name = "test.unknown_activity"

        def build_steps(self, workflow_input: dict[str, Any]) -> list[WorkflowStep]:
            return [WorkflowStep("s", lambda ctx: backend.run_activity("nope", {}))]

    WORKFLOWS.register(_CallsAnUnknownActivity())
    try:
        workflow_id = backend.start_workflow(
            _CallsAnUnknownActivity.name, {}, wait_for_completion=True
        )
    finally:
        WORKFLOWS._registry.pop(_CallsAnUnknownActivity.name, None)
    state = backend.get_workflow_state(workflow_id)
    assert state.status == WorkflowStatus.FAILED
    assert "no activity named 'nope'" in state.error


def test_adversarial_query_reaches_the_definition(rolls_back: None) -> None:
    backend = AdversarialBackend()
    workflow_id = backend.start_workflow(_RollsBack.name, {"order": "o1"})
    assert backend.query_workflow(workflow_id, "eta", {"unit": "days"}) == {
        "query": "eta",
        "unit": "days",
    }


def test_adversarial_cancel_stops_a_queued_run_and_leaves_a_finished_one(
    rolls_back: None,
) -> None:
    backend = AdversarialBackend()
    workflow_id = backend.start_workflow(_RollsBack.name, {"order": "o1"})
    backend.signal_workflow(workflow_id, "go", {})
    backend.cancel_workflow(workflow_id, "operator")
    backend.drain()
    assert _LEDGER == []
    assert backend.get_workflow_state(workflow_id).status == WorkflowStatus.CANCELED
    assert backend.get_history(workflow_id)[-1].payload == {"reason": "operator"}
    assert [signal for _, signal, _ in backend.delivered_signals] == ["go"]

    finished, finished_id = _drain_rolls_back({"order": "o2"})
    finished.cancel_workflow(finished_id, "too late")
    assert finished.get_workflow_state(finished_id).status == WorkflowStatus.FAILED
