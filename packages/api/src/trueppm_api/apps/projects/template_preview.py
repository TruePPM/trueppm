"""What applying a template would schedule, computed without writing anything.

The preview answers "when would this finish?" before a project exists. It is only worth
showing if a real apply gives the same dates, so nothing here is a second version of a
rule. The rows come from ``build_structure_rows`` (what ``materialize_structure`` saves),
the network from the converters ``_run_schedule`` uses, and the dates are put on the rows
by the recalculation's own ``_apply_cpm_results``. The project is an unsaved instance, so
the calendar and data-date rules resolve exactly as they would for the real one.

The forecast percentiles use the same inputs too, but a real project draws its own
random sample (its seed covers its task ids), so its P50 or P80 can differ from the
preview by that sampling noise. The preview's own seed is derived from the template and
the inputs: the same request on the same day returns the same percentiles.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import date
from typing import TYPE_CHECKING, Any

from trueppm_api.apps.projects.project_templates import (
    THREE_POINT_FIELDS,
    StructureRows,
    build_structure_rows,
    node_kind,
    parent_paths,
    validate_structure,
    wbs_sort_key,
)

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Calendar, Project, ProjectTemplate

_PERCENTILES = ("p50", "p80", "p95")


@dataclass(frozen=True)
class PreviewInputs:
    """Everything the compute needs, read from the database before it starts."""

    #: Unsaved. It carries the start date and the calendar, nothing else.
    project: Project
    structure: dict[str, Any]
    rows: StructureRows
    #: The rows the CPM schedules: an epic is written by apply but never scheduled.
    committed: list[Any]
    graph: Any
    sched_project: Any
    calendar: dict[str, Any]


def _calendar_facts(project: Project) -> dict[str, Any]:
    """The base calendar the project would schedule on, and which scope supplied it."""
    from trueppm_api.apps.projects.calendar_settings import (
        resolve_calendar_source,
        resolve_effective_base_calendar,
    )

    base = resolve_effective_base_calendar(project)
    return {
        "id": str(base.pk) if base is not None else None,
        "name": base.name if base is not None else None,
        "source": resolve_calendar_source(project),
    }


def build_preview_inputs(
    template: ProjectTemplate, *, start: date, calendar: Calendar | None
) -> PreviewInputs:
    """Build the network a new project seeded from ``template`` would be scheduled as.

    With no ``calendar`` the project inherits the workspace's, then the system default,
    as a project created outside a program does. A program template's program is left
    off: creating a project from it does not put the project in that program, so its
    calendar would preview dates the created project does not get.

    Raises:
        TemplateStructureError: when the stored document is unusable. ``apply`` refuses
            the same document.
        ValueError: when the engine refuses the network's shape.
    """
    from trueppm_scheduler.models import Project as SchedProject

    from trueppm_api.apps.projects.models import EstimationMode, Project
    from trueppm_api.apps.scheduling.calendars import compose_project_calendar
    from trueppm_api.apps.scheduling.project_network import to_sched_dependency
    from trueppm_api.apps.scheduling.services import (
        build_sched_graph,
        build_sched_tasks,
        is_committed_row,
        resolve_cpm_status_date,
    )

    structure = validate_structure(template.structure)
    project = Project(name="", start_date=start, calendar=calendar)
    rows = build_structure_rows(
        structure,
        template=template,
        project=project,
        # Stable, because the simulation's seed covers the task ids.
        row_id_for=lambda ref: uuid.uuid5(template.pk, ref),
    )
    committed = [task for task in rows.tasks if is_committed_row(task)]
    committed_ids = {task.pk for task in committed}
    graph = build_sched_graph(
        committed,
        build_sched_tasks(
            committed,
            suggest_approve=project.estimation_mode == EstimationMode.SUGGEST_APPROVE,
        ),
        [
            to_sched_dependency(dep)
            for dep in rows.dependencies
            if dep.predecessor_id in committed_ids and dep.successor_id in committed_ids
        ],
    )
    return PreviewInputs(
        project=project,
        structure=structure,
        rows=rows,
        committed=committed,
        graph=graph,
        sched_project=SchedProject(
            id=str(template.pk),
            name="",
            start_date=start,
            tasks=graph.tasks,
            dependencies=graph.dependencies,
            calendar=compose_project_calendar(project),
            status_date=resolve_cpm_status_date(project),
        ),
        calendar=_calendar_facts(project),
    )


def schedule_preview(inputs: PreviewInputs) -> tuple[date | None, bool | None]:
    """Run the CPM and put its dates on the unsaved rows.

    Returns the project finish and whether it falls at the start of that day.
    """
    from trueppm_scheduler import schedule

    from trueppm_api.apps.scheduling.finish_reading import schedule_result_finish
    from trueppm_api.apps.scheduling.services import apply_summary_rollups
    from trueppm_api.apps.scheduling.tasks import (
        _apply_cpm_results,
        summary_working_day_durations,
    )

    if not inputs.graph.tasks:
        return None, None
    result = schedule(inputs.sched_project)
    by_id = {str(task.pk): task for task in inputs.committed}
    result_map = {task.id: task for task in result.tasks}
    apply_summary_rollups(result_map, inputs.graph.summary_ids, inputs.graph.children_map, by_id)
    _apply_cpm_results(
        inputs.committed,
        result_map,
        summary_working_day_durations(
            result_map,
            inputs.graph.summary_ids,
            by_id,
            {str(inputs.project.pk): inputs.sched_project.calendar},
        ),
    )
    finish = schedule_result_finish(result)
    return finish if finish is not None else (None, None)


def diagnose_preview(inputs: PreviewInputs, *, deterministic: bool) -> dict[str, Any]:
    """Why the forecast has, or lacks, a range: the run endpoint's own diagnostic.

    ``has_velocity_signal`` is always false. A project that does not exist yet has
    closed no sprint.
    """
    from trueppm_api.apps.projects.models import EstimationMode
    from trueppm_api.apps.scheduling.services import forecast_diagnostic

    return {
        **forecast_diagnostic(
            inputs.graph.leaf_db_tasks,
            suggest_approve=inputs.project.estimation_mode == EstimationMode.SUGGEST_APPROVE,
            has_velocity_signal=False,
            deterministic=deterministic,
        ),
        "external_inputs": None,
    }


def preview_payload(
    template: ProjectTemplate,
    inputs: PreviewInputs,
    *,
    cpm_finish: tuple[date | None, bool | None],
    mc_result: Any | None,
) -> dict[str, Any]:
    """The response body.

    When every simulated run finished on one day, or none was simulated, the percentiles
    are null and ``forecast_diagnostic.reason`` says why. The CPM finish repeated under
    the label "P80" would read as a confidence nobody computed.
    """
    from trueppm_api.apps.scheduling.views import _mc_deltas_vs_cpm

    finish, at_day_start = cpm_finish
    flat = mc_result is None or mc_result.p50 == mc_result.p80 == mc_result.p95
    shown = None if flat else mc_result
    return {
        "template": str(template.pk),
        "template_version": template.version,
        "start": inputs.project.start_date.isoformat(),
        "status_date": inputs.sched_project.status_date.isoformat(),
        "calendar": inputs.calendar,
        "cpm_finish": _iso(finish),
        "cpm_finish_at_day_start": at_day_start,
        **{q: _iso(getattr(shown, q, None)) for q in _PERCENTILES},
        **{f"{q}_at_day_start": getattr(shown, f"{q}_at_day_start", None) for q in _PERCENTILES},
        "delta_vs_cpm": (
            dict.fromkeys(_PERCENTILES)
            if shown is None
            else _mc_deltas_vs_cpm(
                shown, finish, at_day_start, lambda: inputs.sched_project.calendar
            )
        ),
        "n_simulations": mc_result.runs if mc_result is not None else None,
        "forecast_diagnostic": diagnose_preview(inputs, deterministic=flat),
        "tasks": _task_rows(inputs),
        "warnings": inputs.rows.warnings,
    }


def _iso(day: date | None) -> str | None:
    return day.isoformat() if day is not None else None


def _task_rows(inputs: PreviewInputs) -> list[dict[str, Any]]:
    """One entry per row apply would write, in WBS order."""
    nodes = inputs.structure["tasks"]
    parents = parent_paths(nodes)
    entries = []
    for node in sorted(nodes, key=wbs_sort_key):
        row = inputs.rows.ref_to_task[str(node["ref"])]
        path = str(row.wbs_path or "")
        entries.append(
            {
                "id": str(row.pk),
                "name": row.name,
                "kind": node_kind(node, parents),
                "wbs_path": path or None,
                "depth": path.count(".") if path else 0,
                "duration": row.duration,
                **{name: getattr(row, name) for name in THREE_POINT_FIELDS},
                "early_start": _iso(row.early_start),
                "early_finish": _iso(row.early_finish),
                "milestone_at_day_end": row.milestone_at_day_end,
                "total_float": row.total_float,
                "is_critical": row.is_critical,
            }
        )
    return entries
