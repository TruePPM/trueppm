"""Adversarial workflow backend — a public testing utility (ADR-0080 §E, #653).

:class:`AdversarialBackend` is an in-memory
:class:`~trueppm_api.workflows.interface.WorkflowBackend` that breaks, on purpose,
every assumption the interface does not promise. A workflow that only behaves on
the default outbox backend fails here, which is how it would fail after a backend
swap. Enterprise and plugin authors can run their own definitions against it.

What it does to a workflow:

* **Re-runs completed activities.** Every step runs twice with the same context, as
  after a crash between a side effect and the record of it. The first result wins.
* **Double-fires timers.** A :meth:`~AdversarialBackend.sleep` records two firings;
  the step after it is delivered again (the re-run above).
* **Delays signals.** Signals are held and delivered only when the run has finished.
* **Reorders completions.** Queued runs advance last-in, first-out, so concurrent
  instances interleave in the opposite order they were started.
* **Keeps nothing in memory.** Each step gets a new definition instance, and inputs
  and results cross a JSON round trip.
* **Rolls back at once.** The first exception fails the run, with no retry, and each
  completed step's compensation runs twice, last step first. A compensation that
  raises is recorded and does not stop the others, as on the default backend.

Usage::

    backend = AdversarialBackend()
    workflow_id = backend.start_workflow("my.workflow", {"n": 1})
    backend.drain()
    assert backend.get_workflow_state(workflow_id).status == WorkflowStatus.COMPLETED

then assert that the workflow's *side effects* match a default-backend run. The
status alone does not show a duplicated write.

A workflow whose steps call :mod:`trueppm_api.workflows.services` (``run_activity``,
``sleep``) reaches the *configured* backend, so patch
``trueppm_api.workflows.services.get_backend`` to return this one while draining.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any

from django.utils import timezone

from trueppm_api.workflows.interface import (
    HistoryEvent,
    RetryPolicy,
    WorkflowBackend,
    WorkflowState,
    WorkflowStatus,
)
from trueppm_api.workflows.registry import (
    WORKFLOWS,
    WorkflowDefinition,
    WorkflowRegistry,
    WorkflowStep,
)


def _wire(value: Any) -> Any:
    """A JSON round trip: what survives being persisted by a real engine."""
    return json.loads(json.dumps(value))


@dataclass
class _Run:
    workflow_id: str
    name: str
    input: dict[str, Any]
    status: WorkflowStatus = WorkflowStatus.PENDING
    created_at: datetime = field(default_factory=timezone.now)
    next_step: int = 0
    results: dict[str, Any] = field(default_factory=dict)
    #: ``run_activity`` results by name and input; not part of ``prior`` or the result.
    activities: dict[str, Any] = field(default_factory=dict)
    completed: list[str] = field(default_factory=list)
    signals: list[tuple[str, dict[str, Any]]] = field(default_factory=list)
    history: list[HistoryEvent] = field(default_factory=list)
    error: str = ""


class AdversarialBackend(WorkflowBackend):
    """Hostile in-memory backend; see the module docstring."""

    def __init__(self, registry: WorkflowRegistry = WORKFLOWS) -> None:
        self._registry = registry
        self._runs: dict[str, _Run] = {}
        self._keys: dict[str, str] = {}
        self._queue: list[str] = []
        self._current: _Run | None = None
        #: ``(workflow_id, signal, payload)`` in delivery order.
        self.delivered_signals: list[tuple[str, str, dict[str, Any]]] = []

    def _record(self, run: _Run, event_type: str, payload: dict[str, Any]) -> None:
        run.history.append(HistoryEvent(len(run.history), event_type, payload, timezone.now()))

    def _definition(self, name: str) -> WorkflowDefinition:
        return type(self._registry.get(name))()

    def _steps(self, run: _Run) -> list[WorkflowStep]:
        return self._definition(run.name).build_steps(_wire(run.input))

    def start_workflow(
        self,
        name: str,
        input: dict[str, Any],
        *,
        idempotency_key: str | None = None,
        wait_for_completion: bool = False,
        restart_failed: bool = False,
    ) -> str:
        """Queue a run; :meth:`drain` (or ``wait_for_completion``) executes it."""
        key = idempotency_key or json.dumps([name, input], sort_keys=True)
        if key in self._keys:
            return self._keys[key]
        self._registry.get(name)
        run = _Run(str(uuid.uuid4()), name, _wire(input))
        self._runs[run.workflow_id] = run
        self._keys[key] = run.workflow_id
        self._queue.append(run.workflow_id)
        self._record(run, "workflow_started", {"name": name})
        if wait_for_completion:
            self.drain()
        return run.workflow_id

    def drain(self) -> None:
        """Run every queued workflow to a terminal state, newest first."""
        while self._queue:
            run = self._runs[self._queue.pop()]
            if run.status in (WorkflowStatus.PENDING, WorkflowStatus.RUNNING):
                self._advance(run)

    def _advance(self, run: _Run) -> None:
        run.status = WorkflowStatus.RUNNING
        steps = self._steps(run)
        if run.next_step >= len(steps):
            self._finish(run, WorkflowStatus.COMPLETED)
            return
        step = steps[run.next_step]
        context = {"workflow_input": run.input, "prior": run.results}
        self._current = run
        try:
            result = _wire(step.activity(_wire(context)))
            # Lost acknowledgement: the engine runs the finished activity again.
            self._steps(run)[run.next_step].activity(_wire(context))
        except Exception as exc:
            run.error = f"{type(exc).__name__}: {exc}"
            self._compensate(run)
            self._finish(run, WorkflowStatus.FAILED)
            return
        finally:
            self._current = None
        if result is not None:  # absent from ``prior`` on the default backend too
            run.results[step.name] = result
        run.completed.append(step.name)
        self._record(run, "activity_completed", {"activity": step.name})
        run.next_step += 1
        self._queue.append(run.workflow_id)

    def _compensate(self, run: _Run) -> None:
        by_name = {step.name: step for step in self._steps(run)}
        # Every completed step's result, so a compensation can read its own step's.
        context = {"workflow_input": run.input, "prior": run.results}
        for name in reversed(run.completed):
            compensation = by_name[name].compensate if name in by_name else None
            if compensation is None:
                continue
            try:
                for _delivery in range(2):
                    compensation(_wire(context))
            except Exception as exc:
                self._record(run, "compensation_failed", {"activity": name, "error": repr(exc)})
            else:
                self._record(run, "step_compensated", {"activity": name})

    def _finish(
        self, run: _Run, status: WorkflowStatus, payload: dict[str, Any] | None = None
    ) -> None:
        run.status = status
        self._record(run, f"workflow_{status.value}", payload or {})
        for signal, payload in run.signals:
            self.delivered_signals.append((run.workflow_id, signal, payload))
        run.signals.clear()

    def signal_workflow(self, workflow_id: str, signal: str, payload: dict[str, Any]) -> None:
        self._runs[workflow_id].signals.append((signal, _wire(payload)))

    def query_workflow(self, workflow_id: str, query: str, args: dict[str, Any]) -> Any:
        return self._definition(self._runs[workflow_id].name).on_query(query, args)

    def get_workflow_state(self, workflow_id: str) -> WorkflowState:
        run = self._runs[workflow_id]
        return WorkflowState(
            workflow_id=run.workflow_id,
            name=run.name,
            status=run.status,
            result=run.results,
            error=run.error,
            created_at=run.created_at,
        )

    def cancel_workflow(self, workflow_id: str, reason: str = "") -> None:
        run = self._runs[workflow_id]
        if run.status in (WorkflowStatus.PENDING, WorkflowStatus.RUNNING):
            self._finish(run, WorkflowStatus.CANCELED, {"reason": reason})

    def sleep(self, workflow_id: str, duration: timedelta) -> None:
        run = self._runs[workflow_id]
        for _firing in range(2):
            self._record(run, "timer_fired", {"seconds": duration.total_seconds()})

    def run_activity(
        self, name: str, input: dict[str, Any], retry_policy: RetryPolicy | None = None
    ) -> Any:
        """Run a named step of the current workflow, twice; the first result wins."""
        run = self._current
        if run is None:
            raise RuntimeError("run_activity() is only valid while a step is executing")
        key = f"{name}:{json.dumps(input, sort_keys=True)}"
        if key not in run.activities:
            step = next((s for s in self._steps(run) if s.name == name), None)
            if step is None:
                raise KeyError(f"workflow {run.name!r} has no activity named {name!r}")
            run.activities[key] = _wire(step.activity(_wire(input)))
            step.activity(_wire(input))
        return run.activities[key]

    def get_history(self, workflow_id: str) -> list[HistoryEvent]:
        return list(self._runs[workflow_id].history)
