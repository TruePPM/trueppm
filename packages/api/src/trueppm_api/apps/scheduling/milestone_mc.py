"""Agile-aware Monte Carlo P50/P80 for one sprint-bound milestone (ADR-0106 §3.2, #953).

The sprint-close reforecast asks the engine one question: with the team's velocity
history, when does this milestone finish? The answer here is ``None`` whenever a
simulation would claim more than it knows, and the caller then keeps the velocity
band (the documented graceful fallback).

The work in question is every unfinished task committed to a sprint that targets the
milestone and is not completed or canceled. Tasks awaiting scope acceptance and epics
are not commitments, and recurring tasks are calendar work that no schedule or
simulation holds (ADR-0090), so none of those count. A story still in BACKLOG status
does count, because sprint planning does not change a story's status.

The simulation is used when all of these hold, and the band otherwise:

- at least one of those tasks has story points;
- :data:`MIN_VELOCITY_SAMPLES` or more closed sprints carry a velocity;
- the milestone is on the schedule and every one of those tasks is linked into it,
  directly or through other scheduled tasks. A story with subtasks never is: the
  schedule holds its subtasks in its place, so its points are never sampled;
- every pointed one has delivery mode Scrum;
- the run is not refused (run, task, cell, slot or wall-clock limit, a cycle, an
  invalid input) and the engine could use the velocity history.

Nothing about velocity leaves this module: it returns dates, never samples (ADR-0104).
"""

from __future__ import annotations

import logging
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date
from typing import Any

from celery.exceptions import SoftTimeLimitExceeded
from django.conf import settings

logger = logging.getLogger(__name__)

# Closed, velocity-eligible sprints needed before a simulated range is trusted
# (ADR-0106 §3.2). One sprint bootstraps to a single value, so it has no spread.
MIN_VELOCITY_SAMPLES = 2


@dataclass(frozen=True)
class MilestoneSimulation:
    """One milestone's simulated finish.

    Attributes:
        p50: Finish date half of the runs met.
        p80: Finish date 80% of the runs met.
        saturated: Some run ran out of simulated sprints, so both dates are lower
            bounds rather than estimates.
    """

    p50: date
    p80: date
    saturated: bool


def _upstream_of(task_id: str, dependencies: list[Any]) -> set[str]:
    """``task_id`` and every task it depends on, directly or through other tasks."""
    predecessors: dict[str, list[str]] = {}
    for dep in dependencies:
        predecessors.setdefault(dep.successor_id, []).append(dep.predecessor_id)
    seen = {task_id}
    stack = [task_id]
    while stack:
        for pred in predecessors.get(stack.pop(), ()):
            if pred not in seen:
                seen.add(pred)
                stack.append(pred)
    return seen


def simulate_milestone_forecast(
    project_id: Any,
    milestone_id: Any,
    remaining_work: Mapping[Any, int | None],
) -> MilestoneSimulation | None:
    """P50/P80 of ``milestone_id`` from the agile-aware Monte Carlo, or ``None``.

    ``remaining_work`` maps each task of that work (the module docstring defines it) to
    its story points. ``None`` means keep the band: one of the module docstring's
    conditions does not hold. The link and delivery mode conditions exist because a
    simulation is only better than the band when it carries the work into the
    milestone and samples it: a milestone promoted from a sprint has no links until
    someone draws them, and would simulate as a certain date.

    Call it outside a transaction that holds row locks: it loads the project's whole
    network and simulates it.
    """
    pointed = {str(task_id) for task_id, points in remaining_work.items() if points}
    if not pointed:
        return None
    try:
        return _simulate(
            project_id,
            str(milestone_id),
            {str(task_id) for task_id in remaining_work},
            pointed,
        )
    except SoftTimeLimitExceeded:
        raise
    except Exception:
        # Includes the engine's own refusals (caps, deadline, cycle). The band is
        # a complete answer, so a simulation problem must never cost the forecast.
        logger.warning(
            "milestone reforecast: Monte Carlo unavailable for milestone %s; using the "
            "velocity band",
            milestone_id,
            exc_info=True,
        )
        return None


def _simulate(
    project_id: Any,
    milestone_id: str,
    remaining_ids: set[str],
    pointed_ids: set[str],
) -> MilestoneSimulation | None:
    from trueppm_scheduler import monte_carlo
    from trueppm_scheduler.models import DeliveryMode as SchedDeliveryMode

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.scheduling.mc_admission import (
        admit_runs,
        mc_deadline_kwargs,
        simulation_slot,
    )
    from trueppm_api.apps.scheduling.telemetry import monte_carlo_span

    # The request path's own seed and lag-table bound, so identical inputs draw
    # identical samples here and on POST /monte-carlo/.
    from trueppm_api.apps.scheduling.views import (
        _build_cpm_sched_inputs,
        _mc_input_seed,
        _mc_lag_delta_kwargs,
    )

    project = Project.objects.select_related("calendar").get(pk=project_id)
    # The network, calendars, data date and velocity inputs the CPM pass and the
    # request-path simulation build, plus the bound work still in BACKLOG status.
    sched_project, network = _build_cpm_sched_inputs(
        project, str(project.pk), include_backlog_ids=remaining_ids
    )
    if len(sched_project.velocity_samples or []) < MIN_VELOCITY_SAMPLES:
        return None

    tasks = {t.id: t for t in sched_project.tasks}
    if milestone_id not in tasks:
        return None
    if not remaining_ids <= _upstream_of(milestone_id, sched_project.dependencies):
        return None
    if any(
        task_id not in tasks or tasks[task_id].delivery_mode != SchedDeliveryMode.SCRUM
        for task_id in pointed_ids
    ):
        return None

    admission = admit_runs(len(network.graph.leaf_db_tasks), None)
    if admission.refusal is not None:
        return None

    with simulation_slot() as admitted:
        if not admitted:
            return None
        with monte_carlo_span(str(project.pk), simulation_count=admission.runs):
            result = monte_carlo(
                sched_project,
                runs=admission.runs,
                seed=_mc_input_seed(sched_project, admission.runs),
                max_runs=settings.MC_SIMULATION_CAP,
                max_tasks=network.task_cap(settings.MC_TASK_CAP),
                **_mc_lag_delta_kwargs(),
                **mc_deadline_kwargs(),
                targets=[milestone_id],
            )

    if result.velocity_fallback_reasons or result.targets is None:
        return None
    target = result.targets[milestone_id]
    return MilestoneSimulation(
        p50=target.p50,
        p80=target.p80,
        saturated=result.velocity_saturated_runs > 0,
    )
