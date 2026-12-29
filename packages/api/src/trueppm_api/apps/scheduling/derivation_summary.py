"""The server's one-line "cause" of a task's current finish (ADR-1485 D10, #5129).

A sentence composed from the engine's own derivation
(:func:`trueppm_scheduler.derive_value`), so a client prints it and an agent
quotes it without composing schedule reasoning of its own. Nothing here computes
a date or a duration: every value in the sentence is read off the derivation.
``derivation_ref`` points at the full contribution chain behind it.
"""

from __future__ import annotations

from collections.abc import Collection
from datetime import date
from typing import Any

#: The quantity every cause explains: the task's current finish.
DERIVATION_QUANTITY = "early_finish"

SUMMARY_CAUSE = "Rolled up from its subtasks."

#: Dependency types in words: the sentence is read by people who may not know the codes.
_LINK_NAMES = {
    "FS": "finish-to-start",
    "SS": "start-to-start",
    "FF": "finish-to-finish",
    "SF": "start-to-finish",
}


def _lag_text(lag: int) -> str:
    """The lag clause of a link: calendar days; a negative lag is a lead; zero says nothing."""
    if not lag:
        return ""
    unit = "day" if abs(lag) == 1 else "days"
    return f", {abs(lag)} calendar {unit} of {'lag' if lag > 0 else 'lead'}"


def _day(value: date | None) -> str:
    return value.isoformat() if value else "an unrecorded date"


def _constraint_sentence(contribution: Any, task: Any, external: Collection[str] = ()) -> str:
    """One sentence for the constraint that bound a date of ``task``.

    ``task`` is the scheduled engine task the contribution belongs to. It decides two
    readings the kind alone cannot: whether an actual was really recorded (a scheduler
    release before the #5443 fix cites one for a date it computed), and whether a
    data-date bound is the start of remaining work or the cap on finished work.

    A source in ``external`` is a task in another project. The sentence says so without
    naming it: it is written with no request to check, and one reader may be an agent
    token that other project has closed itself to. The derivation names it.

    A kind this module does not know still gets a true sentence: the engine's
    vocabulary is open, and a later release may add to it.
    """
    kind = str(contribution.kind)
    when = _day(contribution.imposed_date)
    if external and contribution.source_task_id in external:
        return f"Held by an accepted dependency from another project: {when}."
    computed = f"Worked out from its duration: {when}."
    if kind in ("actual_start", "actual_finish") and (
        getattr(task, kind, None) != contribution.imposed_date
    ):
        return computed
    complete = task.actual_finish is not None or (task.percent_complete or 0) >= 100
    if kind.startswith("predecessor_"):
        code = contribution.dep_type or kind.removeprefix("predecessor_").upper()
        link = _LINK_NAMES.get(code, code)
        lag_text = _lag_text(contribution.lag_days or 0)
        return f"Driven by '{contribution.source_task_name}' ({link} link{lag_text}): {when}."
    sentences = {
        "actual_finish": f"Finished {when} (recorded actual finish).",
        "actual_start": f"Started {when} (recorded actual start).",
        "planned_start_snet": f"Held to a start no earlier than {when}.",
        "project_start": f"Starts at the project start, {when}.",
        "data_date": (
            f"Complete with no recorded finish, so held to the data date: {when}."
            if complete
            else f"Remaining work is scheduled from the data date, {when}."
        ),
        # The scheduler before #5443 used this kind for a computed finish.
        "early_start": computed,
        "duration_from_early_start": computed,
        "full_duration_backoff": computed,
    }
    return sentences.get(kind, f"Set to {when} by the scheduling rule '{kind}'.")


def finish_causes(
    project: Any, expected: dict[str, date | None]
) -> dict[str, dict[str, Any]] | None:
    """``{task_id: {"cause", "derivation_ref"}}`` for the given tasks.

    Runs **one** CPM pass for the whole batch and derives each task from it, so a
    page costs one pass, not one per row. Every row passes the same project and result
    objects, because the scheduler keeps its lookup maps on that result and builds them
    once for the batch (releases before #5457 rebuild them per row, with the same
    answers). ``expected`` maps each task id to the
    finish the caller is about to show; when the fresh pass disagrees (a
    recalculation is still pending) the cause is ``None`` rather than a sentence
    explaining a different date.

    The pass runs under a :func:`~.cpm_admission.cpm_slot`, so the caller must not
    hold one already. Returns ``None`` when none came free: the read serves its rows
    without causes and says so, rather than failing.

    A summary task reads :data:`SUMMARY_CAUSE` with no ref (its dates are rolled
    up, never produced by a pass). A task outside the scheduled network, or a
    graph the engine refuses, yields ``None`` for both.
    """
    from .cpm_admission import cpm_slot

    out: dict[str, dict[str, Any]] = {
        task_id: {"cause": None, "derivation_ref": None} for task_id in expected
    }
    if not expected:
        return out
    with cpm_slot() as admitted:
        if not admitted:
            return None
        _fill_causes(project, expected, out)
    return out


def _fill_causes(
    project: Any, expected: dict[str, date | None], out: dict[str, dict[str, Any]]
) -> None:
    """Run the pass and write into ``out`` whatever causes it supports."""
    from trueppm_scheduler.derive import UnknownTaskError
    from trueppm_scheduler.engine import SchedulerError, schedule

    from .views import _build_cpm_sched_inputs

    try:
        sched_project, network = _build_cpm_sched_inputs(project, str(project.pk))
        for task_id in expected:
            if task_id in network.graph.children_map:
                out[task_id]["cause"] = SUMMARY_CAUSE
        if not sched_project.tasks:
            return
        result = schedule(sched_project)
    except (SchedulerError, ValueError, OverflowError):
        return

    scheduled = {t.id: t for t in result.tasks}
    for task_id, shown in expected.items():
        task = scheduled.get(task_id)
        if task is None:
            continue
        out[task_id]["derivation_ref"] = {"task_id": task_id, "quantity": DERIVATION_QUANTITY}
        try:
            derivation = network.derive(sched_project, task_id, DERIVATION_QUANTITY, result)
            if shown is None or derivation.value != shown.isoformat():
                continue
            binding = derivation.binding
            if binding is None:
                continue
            if binding.kind == "duration_from_early_start":
                # The finish is its own work; what holds the *start* is the cause.
                start = network.derive(sched_project, task_id, "early_start", result)
                held = (
                    _constraint_sentence(start.binding, task, network.external_tasks)
                    if start.binding
                    else None
                )
                work = f"{binding.slack_days} working day(s) of work from its start."
                out[task_id]["cause"] = f"{held} Then {work}" if held else work.capitalize()
            else:
                out[task_id]["cause"] = _constraint_sentence(binding, task, network.external_tasks)
        except (UnknownTaskError, SchedulerError, ValueError, OverflowError):
            continue
