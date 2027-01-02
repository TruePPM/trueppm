"""Metric provenance: one definition per metric, and the forecast commitment (ADR-1314).

The same project metric used to read differently on different screens because each
surface computed or formatted its own number, with nothing saying what the number
meant or when it was true (#4760). ADR-1314 names exactly one owning endpoint per
metric; this module holds the two things those endpoints share:

* :data:`METRIC_DEFINITIONS` — the one sentence that defines each metric. Every
  owning endpoint returns the sentences for the figures it carries in an additive
  ``definitions`` map, and the published metric-vocabulary page states the same
  sentences (``tests/apps/projects/test_metric_provenance.py`` keeps the two in
  step). A client renders the sentence it is handed; it never writes its own, so
  a tooltip cannot describe a number differently from the server that computed it.
* :func:`forecast_commitment_facts` — the P80-versus-commitment figure the Monte
  Carlo result owns. The commitment is a rule the client cannot reproduce (it
  needs the active baseline and the parent program), so it is a server fact.

Kept free of view imports so both ``projects`` and ``scheduling`` can read it.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from datetime import date
from types import EllipsisType
from typing import TYPE_CHECKING, Any

from drf_spectacular.utils import inline_serializer
from rest_framework import serializers

if TYPE_CHECKING:
    from django.db.models import QuerySet

# One sentence per metric. The key is the payload field the sentence defines. Edit a
# sentence here and in
# packages/website/src/content/docs/features/metric-vocabulary.md together — the sync
# test fails until both say the same thing.
METRIC_DEFINITIONS: dict[str, str] = {
    # ── status-summary ────────────────────────────────────────────────────
    "health_band": (
        "The project's health: the project manager's own report when one is filed, "
        "otherwise the P80 finish measured against the commitment: on track when it is on "
        "or before the commitment, at risk when it is 1 to 5 days later, critical when it "
        "is more than 5 days later, and not computable when there is no commitment or no "
        "forecast."
    ),
    # The deprecated derivation, served only for ?health_basis=float_counts.
    "health_band.float_counts": (
        "The project's health: the project manager's own report when one is filed, "
        "otherwise critical when any incomplete leaf task is on the critical path, at "
        "risk when any incomplete leaf task has 5 or fewer working days of total float, "
        "and on track when neither holds."
    ),
    "at_risk_count": (
        "Incomplete leaf tasks with 5 or fewer working days of total float. From 0.5 that "
        "includes negative float, the working days a task is behind a deadline. Drawer "
        "subtasks are excluded, and a task whose only children are epics or recurring tasks "
        "counts as a leaf."
    ),
    "critical_count": (
        "Incomplete leaf tasks on the critical path. Drawer subtasks are excluded, and a "
        "task whose only children are epics or recurring tasks counts as a leaf."
    ),
    "blocked_count": (
        "Live tasks flagged blocked (a blocked reason is recorded): the rule the blocked "
        "list uses, counted in full rather than capped at the list's row limit."
    ),
    # ── monte-carlo/latest ────────────────────────────────────────────────
    "p50": (
        "The finish date half of the simulated schedules finish on or before. "
        "The risk register is not included."
    ),
    "p80": (
        "The finish date 80% of the simulated schedules finish on or before. "
        "The risk register is not included."
    ),
    "p95": (
        "The finish date 95% of the simulated schedules finish on or before. "
        "The risk register is not included."
    ),
    "p80_delta_vs_commitment_days": (
        "The P80 finish minus the commitment date, in calendar days measured in "
        "working time; positive means the forecast is later than the commitment."
    ),
    # The commitment definition states WHICH rule supplied the date (#4760), so it is
    # keyed by source and the payload carries the one that applied.
    "commitment_date.baseline": (
        "The commitment is the active baseline's finish: the latest baselined finish "
        "date of any task."
    ),
    "commitment_date.project_target": (
        "The commitment is the date set on the project, because the project has no "
        "active baseline with dates."
    ),
    "commitment_date.program_target": (
        "The commitment is the parent program's target date, because the project has "
        "no active baseline with dates and no commitment date of its own."
    ),
    "commitment_date.none": (
        "There is no commitment: the project has no active baseline with dates, no "
        "commitment date of its own and no program target date."
    ),
    # ── projects/{id}/utilization ─────────────────────────────────────────
    "load_pct": (
        "A person's assigned hours on a working day divided by their capacity that day "
        "(hours per day times their units on this project, or their workspace "
        "availability baseline where that is lower), as a percentage; "
        "non-working days and calendar time off carry no capacity and are omitted. "
        "An open task whose assignee holds no resource assignment on it counts as a "
        "full-time estimate on the resource linked to that person, and a day it "
        "reaches is marked as including an estimate. Bookings are not counted."
    ),
    # ── projects/{id}/overview ────────────────────────────────────────────
    "open_risk_count": "Risks in the register whose status is open or mitigating.",
    # ── projects/{id}/overview (#5103) ────────────────────────────────────
    "critical_task_count": (
        "Committed leaf tasks the last schedule calculation placed on the critical "
        "path, complete or not. Phase rows are left out."
    ),
    "complete_tasks": (
        "Committed leaf tasks whose status is Complete, counted against all committed "
        "leaf tasks. A count of tasks, not earned hours or a percent of effort."
    ),
    "tasks_with_duration_count": (
        "Committed leaf tasks with a planned duration above zero days, counted against "
        "all committed leaf tasks. A forecast needs durations to sample."
    ),
    "next_milestone_baseline_date": (
        "The next milestone's finish in the active baseline, or null when no active "
        "baseline with dates holds it."
    ),
    "milestone_confidence": (
        "How steady the forecast behind a milestone's P50 and P80 dates is. High when the "
        "team's completed work changes little from sprint to sprint, medium when it changes "
        "somewhat, low when it changes a lot. Always low when the milestone waits on work "
        "no bound sprint holds, when a bound sprint's scope changed after it was bound, "
        "or when some simulated runs ran out of sprints before finishing the work, which "
        "makes P50 and P80 the earliest the dates could be. "
        "It is not the probability of meeting the date. P50 and P80 are the finish dates with "
        "even odds and with some slow sprints allowed for; under the basis velocity_band "
        "they are estimated from recent sprints, not simulated. The risk register is not "
        "included."
    ),
    "next_milestone_total_float": (
        "Working days the next milestone can slip before it moves the project finish or "
        "misses a deadline, from the last schedule calculation."
    ),
    "team_utilization_pct": (
        "Assigned hours across the project roster this week divided by the roster's "
        "working-time capacity this week, as a percentage. Bookings are not counted."
    ),
    "schedule_health": (
        "The schedule performance band from the SPI proxy (completed planned work "
        "divided by work planned by today); unknown when nothing is planned yet. "
        "Not the project health band."
    ),
    # ── projects/{id}/burn ────────────────────────────────────────────────
    "burn_series": (
        "Per day, the remaining (burndown) or completed (burnup) task count or story "
        "points, replayed from task history."
    ),
    # ── projects/{id}/status-updates (#4803), frozen at posted_at ─────────
    "status_update.cpm_finish": (
        "The project's deterministic CPM finish at post time: the latest early finish "
        "of any committed task, from the last recalculation."
    ),
    "status_update.baseline_finish_variance_days": (
        "The CPM finish at post time minus the active baseline's finish, in working "
        "days on the project calendar; positive means late."
    ),
    "status_update.completed_since_previous": (
        "Leaf tasks complete at post time whose actual finish falls on or after the "
        "day the previous status update was posted."
    ),
    "status_update.slipped_since_previous": (
        "Milestones present in both this status update and the previous one whose CPM "
        "finish moved later in working time between the two."
    ),
    # ── task rows (slip) ──────────────────────────────────────────────────
    "baseline_finish_variance_days": (
        "A task's slip: its forecast finish minus its active-baseline finish, in "
        "calendar days measured in working time; positive means late."
    ),
    # ── sprints/{id}/burndown (ADR-1314 amendment, #4778) ─────────────────
    "sprint_burn_series": (
        "Per day of the sprint, the story points of its committed tasks that are not "
        "complete (a task's remaining points when set, else its story points), as "
        "recorded in that day's burn snapshot; pending mid-sprint additions count "
        "for nothing until accepted."
    ),
    "committed_points": (
        "The story points the sprint committed to, snapshotted when it was activated "
        "and never recomputed."
    ),
    "burn_status": (
        "The sprint's burn pace: ahead or behind when the latest snapshot's remaining "
        "points are more than 10% of the committed points (at least 1 point) below or "
        "above the straight ideal line from the committed points to zero, on track "
        "otherwise, and no data when nothing was committed or no snapshot exists yet."
    ),
    "trend_points": (
        "The ideal line's remaining points for today minus the latest snapshot's "
        "remaining points; positive means ahead of the ideal line."
    ),
    "projected_finish_date": (
        "Today plus the remaining points divided by the points burned per elapsed "
        "sprint day so far; null when nothing has burned yet or nothing remains."
    ),
    # ── /me/work signals.forecast (ADR-1314 amendment, #4778) ─────────────
    "my_work_p80_finish": (
        "The latest P80 finish among your member projects that are not drafts, each "
        "read from that project's latest Monte Carlo result: the same date its "
        "forecast endpoint serves. The risk register is not included."
    ),
    # ── programs/{id}/rollup (#4779) ──────────────────────────────────────
    # The payload keys these by KPI name; the "rollup." prefix only keeps them apart
    # from the project-level sentences above (schedule_health is both).
    "program_health": (
        "Each contributing project's schedule performance band (the SPI proxy: "
        "completed planned work divided by work planned by today) combined under the "
        "program's aggregation policy, leaving out projects with nothing planned yet; "
        "unknown when none has. Not the project health band."
    ),
    "rollup.health_band": (
        "The program's health: the worst health band among its projects, each weighted "
        "the same. Projects with no computable band are left out and counted."
    ),
    "rollup.schedule_health": (
        "Each contributing project's schedule performance band (the SPI proxy) "
        "combined under the program's aggregation policy, leaving out projects with "
        "nothing planned yet. The same value as program health."
    ),
    "rollup.milestone_health": (
        "Each contributing project's milestone band, combined under the program's "
        "aggregation policy: critical when an incomplete milestone's forecast finish "
        "has passed, at risk when one is due within 7 calendar days, on track "
        "otherwise; projects with no milestones are left out. Not the program health "
        "band."
    ),
    "rollup.critical_tasks": (
        "Incomplete leaf tasks on the critical path, summed across the contributing projects."
    ),
    "rollup.at_risk_tasks": (
        "Incomplete leaf tasks with 5 or fewer working days of total float, summed "
        "across the contributing projects."
    ),
    "rollup.open_risks": (
        "Open or mitigating risks, counted across the contributing projects, including "
        "projects you are not a member of. Unowned: no owner. Overdue: mitigating, with "
        "a mitigation due date before the project's today."
    ),
    "rollup.risk_score": (
        "Probability times impact of every open or mitigating risk, summed across the "
        "contributing projects."
    ),
    "rollup.baseline_variance": (
        "Each contributing project's forecast finish minus its active-baseline finish, "
        "in calendar days measured in working time, combined under the program's "
        "aggregation policy; positive means later than the baseline."
    ),
    "rollup.schedule_variance": (
        "Each contributing project's mean lateness of completed baselined tasks (actual "
        "finish minus baselined finish, in calendar days measured in working time), "
        "combined under the program's aggregation policy; positive means late."
    ),
    "rollup.cost_variance": (
        "Earned value (budget times the duration-weighted percent complete of the leaf "
        "tasks) minus actual cost, summed across the contributing projects, in the "
        "workspace currency; negative means over budget."
    ),
    "rollup.budget_utilization": (
        "Actual cost across the contributing projects divided by their total budget; "
        "1.0 means the whole budget is spent. "
        "It is spend against budget, not a cost performance index."
    ),
    "rollup.p80_completion": (
        "The latest P80 finish among the contributing projects' own Monte Carlo "
        "forecasts. Not a joint simulation of the program, whose P80 would be this "
        "date or later, unless projects_ignoring_external_links is above zero. "
        "The risk register is not included."
    ),
    "rollup.p50_completion": (
        "The latest P50 finish among the contributing projects' own Monte Carlo "
        "forecasts, read from the same runs as the program P80. Each project's P50 is "
        "its own; the latest of them is not a joint probability, so the program's P50 "
        "would be this date or later, unless projects_ignoring_external_links is above "
        "zero. The risk register is not included."
    ),
    "rollup.p95_completion": (
        "The latest P95 finish among the contributing projects' own Monte Carlo "
        "forecasts, read from the same runs as the program P80. Each project's P95 is "
        "its own; the latest of them is not a joint probability, so the program's P95 "
        "would be this date or later, unless projects_ignoring_external_links is above "
        "zero. The risk register is not included."
    ),
    # ── me/people-load (#4777): a person's load across projects ─────────
    "people_load.load_pct": (
        "Load = days counted ÷ capacity, time off removed: a person's days counted in a week, "
        "summed over the projects where you hold the Scheduler role or above and the "
        "project's team has shared its capacity signal with your role band, divided "
        "by their default units, or their workspace availability baseline where that is "
        "lower, on each working day of their own calendar (Monday to "
        "Friday when they have none), as a percentage. Each project counts the larger of "
        "their booked share and their assigned task units each day, so tasks use up a "
        "booking and do not add to it. Load on other projects is "
        "not counted. An open task whose assignee holds no resource assignment on it "
        "counts as a full-time estimate, and a week it reaches is marked as including one."
    ),
    "people_load.over_allocated_count": (
        "Resources (people, and any AI agent, machine or crew) whose load is over 100% in "
        "at least one week of the range, or that have work in a week with no capacity."
    ),
    # ── me/capacity-what-if: one modeled hire over 13 weeks ─────────────
    "capacity_whatif.over_person_weeks": (
        "Person-weeks over 100%: each week in which one person with this role has load "
        "past their capacity counts once, bookings included. Before is the load today. "
        "After moves only "
        "the work above 100% on the chosen projects to the modeled hire, from their first "
        "whole week, as far as their weekly capacity and ramp allow."
    ),
    "capacity_whatif.peak_after_start_pct": (
        "The highest weekly load of any one person with this role from the hire's first "
        "whole week on. The hire's own load is not counted."
    ),
    # ── allocation check (#4806) ───────────────────────────────────────
    "allocation.load_pct": (
        "Weekly load = one working day's bookings plus time off, as a percent of full "
        "time: the day of the week, inside the window judged, that is furthest over "
        "the person's ceiling that day, or closest to it. That is the busiest day unless "
        "their workspace availability changes during the week. Each "
        "project counts the larger of its booked share and its assigned task units "
        "that day, across every non-draft project the person is on (archived ones "
        "included). A task held only by an assignee, with no resource assignment, adds "
        "nothing here. Time off is the share of those days off, applied to the person's "
        "own ceiling. A week is over when load exceeds that ceiling, and breaks when "
        "it is over and higher than without the change. People load counts bookings the "
        "same way but averages the week, and marks a week whose busiest day is over. "
        "Project utilization and sprint capacity do not count bookings. Load on a project "
        "whose per-person load you may not read is counted but not shown, so a "
        "figure that includes it is null."
    ),
    # ── sprint-scoped capacity (#4777): named so it is not read as load ──
    "sprint_capacity.ratio": (
        "Sprint capacity: committed hours on the sprint's tasks divided by available "
        "hours in the sprint window (units on this project times the sprint's working "
        "days times hours per day, on the person's own calendar or else the project's). "
        "One sprint on one project; not a person's load across projects. Bookings are not "
        "counted."
    ),
    "my_work_utilization.ratio": (
        "Your committed hours on your soonest-ending active sprint divided by your "
        "available hours in it, computed as the sprint capacity panel does. One sprint "
        "on one project; not your load across projects. Bookings are not counted."
    ),
    "rollup.project_row": (
        "One contributing project: its own latest forecast (P50 and P80) and the P80's "
        "working-day delta against its commitment, its schedule band, and its project "
        "manager's latest posted status update. Projects the caller is not a member of "
        "carry only their name."
    ),
    "rollup.projects_on_track": (
        "Projects whose schedule health band is on track, out of the projects in this "
        "program that you are a member of. Projects you cannot open are not counted."
    ),
    "rollup.open_risk_count": (
        "Risks with status open or mitigating (not resolved, closed, accepted or deleted) "
        "on the projects in this program that you are a member of."
    ),
    "rollup.cross_project_link_count": (
        "Accepted dependencies, counted once per link, whose predecessor and successor "
        "sit in two different projects of this program that you are a member of. "
        "Pending proposals and links that leave the program are not counted."
    ),
    "rollup.slipping_cross_project_link_count": (
        "Of the accepted cross-project links between projects you are a member of, those "
        "whose unfinished predecessor is forecast to finish later than its active "
        "baseline by at least the program's slip threshold, and whose successor is not "
        "done. Null when the program's slip policy is No action."
    ),
    "rollup.critical_project": (
        "The project in this program, of those you are a member of, with the worst "
        "schedule health band (critical, then at risk, then on track), ties broken by "
        "more incomplete critical-path leaf tasks, then by name. Null when none of them "
        "has a band yet. It is named even when its band is on track."
    ),
    "rollup.next_milestone": (
        "The soonest milestone whose forecast finish is today or later, across the "
        "projects in this program that you are a member of: the earliest of the next "
        "milestones those projects' Overviews show. Null when none has one."
    ),
    # ── project Overview supporting facts (#5103) ──────────────────────
    "over_allocated_count": (
        "Resources on this project (people, and any AI agent, machine or crew) whose load "
        "on it is over 100% in at least "
        "one week of the next 8 weeks, starting this Monday, time off removed: their "
        "days counted on this project, each day the larger of their booked share and their "
        "assigned task units, divided by their default units, or their workspace "
        "availability baseline where that is lower, on each of their own working days. "
        "A week with work and no capacity counts too. "
        "Shown to Scheduler and above. Load on other projects is not counted, so this is not "
        "this week's team utilization. It can differ from the Resources page's "
        "over-allocated count, which leaves bookings out and applies the project "
        "roster's units override and "
        "the project calendar instead of each person's default units and own calendar, and "
        "which is not served until the schedule has been computed."
    ),
    "changes_since": (
        "The start of this week (Monday 00:00, project time zone). The Overview's change "
        "feed is the project changelog from this moment, newest first."
    ),
    # ── baseline comparison (ADR-1756) ────────────────────────────────────
    "comparison.start_delta_working_days": (
        "Working days from a task's start in the first baseline to its start in the "
        "second; positive means later in the second."
    ),
    "comparison.finish_delta_working_days": (
        "Working days from a task's finish in the first baseline to its finish in the "
        "second; positive means later in the second."
    ),
    "comparison.tasks_compared": ("Tasks in both baselines, summary tasks left out."),
    "comparison.tasks_moved": (
        "Compared tasks whose start or finish moved by at least the listing threshold, "
        "never less than 1 working day."
    ),
    "comparison.tasks_finishing_later": (
        "Compared tasks whose finish is later in the second baseline by at least the "
        "listing threshold, never less than 1 working day."
    ),
    "comparison.tasks_finishing_earlier": (
        "Compared tasks whose finish is earlier in the second baseline by at least the "
        "listing threshold, never less than 1 working day."
    ),
    "comparison.finish_slip_working_days_total": (
        "The finish deltas of the compared tasks that finish later, added together, in "
        "working days."
    ),
    "comparison.top_slip": ("The compared task whose finish is later by the most working days."),
    "comparison.project_finish": (
        "The latest task finish in each baseline and the working days between them; "
        "positive means later in the second."
    ),
    "comparison.only_in_from": ("Tasks in the first baseline and not the second."),
    "comparison.only_in_to": ("Tasks in the second baseline and not the first."),
    "comparison.calendar_matches_capture": (
        "Whether the project's own calendar still has the id and working week recorded at "
        "capture; holidays and calendar layers are not checked."
    ),
}

#: The figures each owning endpoint defines in its ``definitions`` map (ADR-1314).
STATUS_SUMMARY_DEFINED: list[str] = [
    "health_band",
    "at_risk_count",
    "critical_count",
    "blocked_count",
]
OVERVIEW_DEFINED: list[str] = [
    "schedule_health",
    "open_risk_count",
    "team_utilization_pct",
    "critical_task_count",
    "complete_tasks",
    "tasks_with_duration_count",
    "next_milestone_baseline_date",
    "next_milestone_total_float",
    "over_allocated_count",
    "changes_since",
]
#: How many weeks ahead the Overview over-allocation figures look (#5103).
OVER_ALLOCATION_WEEKS = 8
UTILIZATION_DEFINED: list[str] = ["load_pct"]
PEOPLE_LOAD_DEFINED: dict[str, str] = {
    "load_pct": "people_load.load_pct",
    "over_allocated_count": "people_load.over_allocated_count",
}
PEOPLE_LOAD_WEEK_DEFINED: dict[str, str] = {"load_pct": "people_load.load_pct"}
CAPACITY_WHATIF_DEFINED: dict[str, str] = {
    "load_pct": "people_load.load_pct",
    "over_person_weeks": "capacity_whatif.over_person_weeks",
    "peak_after_start_pct": "capacity_whatif.peak_after_start_pct",
}
SPRINT_CAPACITY_DEFINED: dict[str, str] = {"ratio": "sprint_capacity.ratio"}
MY_WORK_UTILIZATION_DEFINED: dict[str, str] = {"ratio": "my_work_utilization.ratio"}
BURN_DEFINED: list[str] = ["burn_series"]
BURN_COMBINED_DEFINED: list[str] = ["burn_series"]
FORECAST_DEFINED: list[str] = [
    "p50",
    "p80",
    "p95",
    "p80_delta_vs_commitment_days",
    "commitment_date",
]

COMMITMENT_SOURCE_CHOICES = ["baseline", "project_target", "program_target", "none"]
COMMITMENT_REASON_CHOICES = ["no_commitment", "no_forecast"]

#: Why a sprint's ``burn_status`` is ``no_data`` (rule 119, #4778). ``no_data`` alone
#: conflated "the sprint committed nothing" with "no snapshot has been written yet",
#: and a reader cannot tell which to fix.
BURN_STATUS_REASON_CHOICES = ["no_commitment", "no_snapshots"]

#: Sprint burn figures (ADR-1314 amendment, #4778), keyed by the PAYLOAD field. The
#: owner (``/sprints/{id}/burndown/``) names the series ``snapshots``; the My Work
#: echo names the same series ``series``. One sentence, two field names — the same
#: arrangement as :func:`task_slip_definitions`.
_SPRINT_BURN_FIGURES: dict[str, str] = {
    "committed_points": "committed_points",
    "burn_status": "burn_status",
    "trend_points": "trend_points",
    "projected_finish_date": "projected_finish_date",
}
SPRINT_BURNDOWN_DEFINED: dict[str, str] = {
    "snapshots": "sprint_burn_series",
    **_SPRINT_BURN_FIGURES,
}
MY_WORK_SPRINT_BURN_DEFINED: dict[str, str] = {
    "series": "sprint_burn_series",
    **_SPRINT_BURN_FIGURES,
}
MY_WORK_FORECAST_DEFINED: dict[str, str] = {"p80_finish": "my_work_p80_finish"}


def definitions_for(keys: Iterable[str]) -> dict[str, str]:
    """The ``definitions`` map for a payload carrying ``keys``."""
    return {k: METRIC_DEFINITIONS[k] for k in keys}


def definitions_by_field(fields: dict[str, str]) -> dict[str, str]:
    """The ``definitions`` map for a payload whose field names differ from the metric keys.

    ``fields`` maps the payload field to the :data:`METRIC_DEFINITIONS` key.
    """
    return {field: METRIC_DEFINITIONS[key] for field, key in fields.items()}


def definitions_field_by_field(name: str, fields: dict[str, str]) -> Any:
    """:func:`definitions_field` for a payload whose field names differ from the metric keys."""
    return inline_serializer(
        name=name,
        fields={
            field: serializers.CharField(help_text=METRIC_DEFINITIONS[key])
            for field, key in fields.items()
        },
        help_text=(
            "One sentence per figure on this payload saying what it measures (ADR-1314). "
            "Render it verbatim; never substitute a client-written definition."
        ),
    )


def latest_forecast_result(
    project_id: Any, runs: QuerySet[Any] | None = None, *, persisted_only: bool = False
) -> tuple[dict[str, Any] | None, Any | None]:
    """A project's latest Monte Carlo result: ``(cache_entry, None)`` or ``(None, run)``.

    The per-project reader of "the latest forecast" (ADR-1314, #4778). The owner
    (``monte-carlo/latest/``) and its echoes (status-summary's ``monte_carlo_p80``,
    the overview's forecast fields) all call it, so none of them can read in a
    different order. The order: the cache entry first, then the newest persisted
    ``MonteCarloRun`` once the 24-hour entry has expired. Only a Scheduler+ run of at
    least the minimum writes either (#5181); a lower role's result is returned to its
    caller and never stored. A reader that skips the cache serves a different forecast
    than the owner until the entry expires.

    ``runs`` narrows the fallback query (``.only(...)``) for a caller that needs a
    few columns; the run is the newest by ``taken_at`` whatever its P80. The run is
    ``None`` when there is a cache entry (not queried) or no run at all. Batched
    over many projects, :func:`latest_forecast_p80_by_project` applies the same order.

    ``persisted_only`` skips the cache entry and reads the newest persisted run alone
    (#5196), for a caller that freezes or compares an official figure. Member and
    Viewer runs already never write the cache entry (#5181); this is defense in depth
    for the case where a Scheduler run cached a result but its row was not recorded
    (a swallowed ``record_monte_carlo_run`` failure), so the figure reads the saved
    record, not a cache-only value. The interactive owner and its echoes keep the
    default.
    """
    from django.core.cache import cache

    from trueppm_api.apps.scheduling.models import MonteCarloRun

    # Lazy: scheduling.views imports this module at load time.
    from trueppm_api.apps.scheduling.views import mc_latest_cache_key, mc_latest_read_floor

    entry = None if persisted_only else cache.get(mc_latest_cache_key(project_id))
    if entry is not None:
        return entry, None
    qs = runs if runs is not None else MonteCarloRun.objects.all()
    # Only a run large enough to have been storable as the shared latest (#5181):
    # a smaller one is a caller's private result, never the project's forecast.
    qs = qs.filter(n_simulations__gte=mc_latest_read_floor())
    return None, qs.filter(project_id=project_id).order_by("-taken_at").first()


def _forecast_day(value: Any) -> date | None:
    """A cached forecast date: the cache holds ISO strings, a row holds dates."""
    return date.fromisoformat(value) if isinstance(value, str) else value


def _forecast_from_cache_entry(entry: dict[str, Any]) -> dict[str, Any] | None:
    """One :func:`latest_forecast_by_project` row from a cache entry.

    ``None`` when the entry has no P80 or run time, so the project is left out.
    """
    p80 = entry.get("p80")
    if p80 is None or not entry.get("last_run_at"):
        return None
    return {
        "p50": _forecast_day(entry.get("p50")),
        "p80": _forecast_day(p80),
        "p95": _forecast_day(entry.get("p95")),
        "last_run_at": entry["last_run_at"],
        "p80_at_day_start": entry.get("p80_at_day_start"),
        "plan_version": entry.get("plan_version"),
        "engine_epoch": entry.get("engine_epoch"),
        "run_id": entry.get("run_id"),
    }


def latest_forecast_by_project(
    project_ids: Iterable[Any], *, persisted_only: bool = False
) -> dict[str, dict[str, Any]]:
    """Each project's P50, P80, P95 and ``last_run_at`` from the forecast owner's latest result.

    The batched form of :func:`latest_forecast_result`, for the My Work signal
    (#4778) and the program overview rows (#4799): the same order (cache entry
    first, then the newest persisted run) over many projects in one cache round trip
    and one DISTINCT ON query. My Work used to read the persisted row alone, the
    disagreement #4760 fixed in status-summary.

    The persisted fallback takes each project's NEWEST run, whatever its P80, as the
    owner does. A newest run with no P80 means the owner has no P80 to show, so the
    project is left out; an older run's date is not substituted for it.

    ``plan_version`` and ``engine_epoch`` are the run-time observations
    :func:`~trueppm_api.apps.scheduling.forecast_staleness.forecast_staleness_facts`
    needs to say whether a forecast still describes its plan (#3140). Both ride the
    cache entry and the persisted row; ``None`` for a run recorded before they existed.

    ``p50`` / ``p95`` are ``None`` when the result carries none (a persisted run's
    columns are nullable, and a cache entry written without the key reads as absent).
    The P80 decides whether a project is in the map; a missing P50 or P95 is left
    ``None`` rather than borrowed from an older run, so a caller reducing over them
    must count it as missing (the program rollup names such projects, #2408).

    ``persisted_only`` skips the cache entry and reads the newest persisted run alone
    (#5196). Member and Viewer runs already never write the cache entry (#5181), so
    this is defense in depth: it matters only when the cache write and the
    ``MonteCarloRun`` row part ways (recording failed and the error was swallowed),
    where the cache holds a value with no record behind it. The program rollup and
    overview rows read the saved record so official figures share one source of
    truth. My Work keeps the default, because it echoes the project's own
    interactive forecast.

    Returns ``{str(project_id): {"p50": date|None, "p80": date, "p95": date|None,
    "last_run_at": iso, "p80_at_day_start": bool|None, "plan_version": int|None,
    "engine_epoch": int|None, "run_id": str|None}}`` for the projects that have a P80.
    ``run_id`` is ``None`` for a cache entry whose run was not recorded.
    """
    from django.core.cache import cache

    from trueppm_api.apps.scheduling.models import MonteCarloRun

    # Lazy: scheduling.views imports this module at load time.
    from trueppm_api.apps.scheduling.views import mc_latest_cache_key, mc_latest_read_floor

    ids = [str(pid) for pid in project_ids]
    if not ids:
        return {}
    keys = {mc_latest_cache_key(pid): pid for pid in ids}
    cached = {} if persisted_only else cache.get_many(list(keys))
    out: dict[str, dict[str, Any]] = {}
    uncached: list[str] = []
    for key, pid in keys.items():
        entry = cached.get(key)
        if entry is None:
            uncached.append(pid)
            continue
        row = _forecast_from_cache_entry(entry)
        if row is not None:
            out[pid] = row
    if uncached:
        newest = (
            MonteCarloRun.objects.filter(
                project_id__in=uncached, n_simulations__gte=mc_latest_read_floor()
            )
            .order_by("project_id", "-taken_at")
            .distinct("project_id")
            .values(
                "project_id",
                "pk",
                "p50",
                "p80",
                "p95",
                "taken_at",
                "p80_at_day_start",
                "plan_version",
                "engine_epoch",
            )
        )
        for run in newest:
            if run["p80"] is not None:
                out[str(run["project_id"])] = {
                    "p50": run["p50"],
                    "p80": run["p80"],
                    "p95": run["p95"],
                    "last_run_at": run["taken_at"].isoformat(),
                    "p80_at_day_start": run["p80_at_day_start"],
                    "plan_version": run["plan_version"],
                    "engine_epoch": run["engine_epoch"],
                    "run_id": str(run["pk"]),
                }
    return out


def latest_forecast_p80_by_project(project_ids: Iterable[Any]) -> dict[str, tuple[date, str]]:
    """``{str(project_id): (p80, last_run_at_iso)}``: :func:`latest_forecast_by_project`'s P80.

    One cache round trip, plus at most one query (DISTINCT ON) for the projects with
    no cache entry.
    """
    return {
        pid: (row["p80"], row["last_run_at"])
        for pid, row in latest_forecast_by_project(project_ids).items()
    }


def task_slip_definitions() -> dict[str, str]:
    """The ``definitions`` map for the single-task baseline comparison (ADR-1314).

    That response names the slip ``finish_delta_days``; task rows name the same
    computation ``baseline_finish_variance_days``. One sentence, two field names —
    the sentence is keyed by the field the payload actually carries.
    """
    return {"finish_delta_days": METRIC_DEFINITIONS["baseline_finish_variance_days"]}


def definitions_field(name: str, keys: Iterable[str]) -> Any:
    """A typed ``definitions`` schema field: one string per key, documented by its sentence.

    Typed per endpoint (not a free-form ``{type: object}``) so a generated client and
    the e2e schema guard both know exactly which figures an endpoint defines.
    """
    key_list = list(keys)
    return inline_serializer(
        name=name,
        fields={
            k: serializers.CharField(
                help_text=METRIC_DEFINITIONS.get(
                    k,
                    # The commitment sentence varies with the rule that supplied the
                    # date; the payload carries the one that applied.
                    "Which commitment rule applied: the active baseline's finish, the "
                    "project's own commitment date, the parent program's target date, or "
                    "none.",
                )
            )
            for k in key_list
        },
        help_text=(
            "One sentence per figure on this payload saying what it measures (ADR-1314). "
            "Render it verbatim; never substitute a client-written definition."
        ),
    )


def active_baseline_commitments(
    project_ids: Iterable[Any],
) -> dict[str, tuple[date, bool | None]]:
    """Each project's active-baseline finish and the edge of the day it sits on.

    Keyed by ``str(project_id)``; a project with no active dated baseline is absent. A
    fixed number of queries for any number of projects, so a project list can carry a
    band per row.

    ``has_cpm_dates=True`` only, for the reason ``program_rollup`` gives (#4242): a
    baseline snapshotted before CPM first ran has mostly-null finishes, so its max
    is not the plan's committed end. The reading is the start of the day only when
    every baselined row on that day finishes at its start; an unknown reading on
    any row makes the whole reading unknown, which ``finish_shift_days`` handles.
    """
    from django.db.models import Max

    from trueppm_api.apps.projects.models import Baseline, BaselineTask

    project_of = {
        baseline_id: str(project_id)
        for baseline_id, project_id in Baseline.objects.filter(
            project_id__in=list(project_ids), is_active=True, is_deleted=False, has_cpm_dates=True
        ).values_list("id", "project_id")
    }
    if not project_of:
        return {}
    rows = BaselineTask.objects.filter(baseline_id__in=list(project_of), finish__isnull=False)
    # order_by() clears Meta.ordering, which would otherwise join the GROUP BY.
    ends = dict(
        rows.order_by()
        .values("baseline_id")
        .annotate(end=Max("finish"))
        .values_list("baseline_id", "end")
    )
    on_end: dict[Any, dict[Any, bool | None]] = {baseline_id: {} for baseline_id in ends}
    for baseline_id, task_id, finish, at_start in rows.filter(
        finish__in=set(ends.values())
    ).values_list("baseline_id", "task_id", "finish", "finish_at_day_start"):
        # The filter admits another baseline's last day too; keep only a row's own.
        if ends[baseline_id] == finish:
            on_end[baseline_id][task_id] = at_start

    mixed = [b for b, r in on_end.items() if True in r.values() and False in r.values()]
    if mixed:
        # A phase captured before its edge was known is stored as end of day even when
        # the milestone closing it is not (#5442).
        from trueppm_api.apps.scheduling.finish_reading import baselines_summaries_at_day_start

        for baseline_id, at_start_ids in baselines_summaries_at_day_start(mixed).items():
            readings = on_end[baseline_id]
            readings.update(dict.fromkeys(readings.keys() & at_start_ids, True))

    out: dict[str, tuple[date, bool | None]] = {}
    for baseline_id, by_task in on_end.items():
        edges = list(by_task.values())
        out[project_of[baseline_id]] = (
            ends[baseline_id],
            None if any(e is None for e in edges) else all(edges),
        )
    return out


def _active_baseline_commitment(project_id: Any) -> tuple[date, bool | None] | None:
    """One project's :func:`active_baseline_commitments` entry, or None."""
    return active_baseline_commitments([project_id]).get(str(project_id))


def forecast_commitment_facts(
    project: Any,
    *,
    p80: date | str | None,
    p80_at_day_start: bool | None,
    calendar_for: Callable[[], Any] | None,
    baseline_commitment: tuple[date, bool | None] | EllipsisType | None = ...,
) -> dict[str, Any]:
    """The commitment, the P80 delta against it, and the definitions for the forecast.

    Commitment rule (ADR-1314, amended by ADR-1464): the active baseline's finish;
    else ``Project.commitment_date``; else, for a project in a program,
    ``Program.target_date``; else none. The baseline comes first because it is what
    was agreed with its dates; a stated date is the fallback, not an override.

    The delta is measured in working time like every other finish comparison (#4197)
    and is null with a machine-readable reason when it cannot be computed, never
    omitted (rule 119): ``no_commitment`` when no rule supplied a date,
    ``no_forecast`` when the run has no P80 to measure.

    Derived per response, never cached with the run: a baseline activated or a
    program date moved after the simulation changes the commitment without
    changing the forecast.

    ``baseline_commitment`` is this project's :func:`active_baseline_commitments` entry
    when the caller read many at once; left out, it is read here.
    """
    from trueppm_api.apps.scheduling.finish_reading import lazy_finish_shift_days

    commitment: tuple[date, bool | None] | None = (
        _active_baseline_commitment(project.pk)
        if baseline_commitment is ...
        else baseline_commitment
    )
    source = "baseline" if commitment is not None else "none"
    if commitment is None and project.commitment_date is not None:
        # Like a target date, a day the project is due BY, read as its end.
        commitment, source = (project.commitment_date, False), "project_target"
    if commitment is None and project.program_id is not None:
        program = getattr(project, "program", None)
        target = getattr(program, "target_date", None) if program is not None else None
        if target is not None and not getattr(program, "is_deleted", False):
            # A target date is a calendar day the program is due BY, read as its end.
            commitment, source = (target, False), "program_target"

    p80_day = date.fromisoformat(p80) if isinstance(p80, str) else p80
    delta: int | None = None
    reason: str | None = None
    if commitment is None:
        reason = "no_commitment"
    elif p80_day is None:
        reason = "no_forecast"
    else:
        delta = lazy_finish_shift_days(commitment, (p80_day, p80_at_day_start), calendar_for)

    defs = definitions_for(["p50", "p80", "p95", "p80_delta_vs_commitment_days"])
    defs["commitment_date"] = METRIC_DEFINITIONS[f"commitment_date.{source}"]
    return {
        "commitment_date": commitment[0].isoformat() if commitment is not None else None,
        "commitment_source": source,
        "p80_delta_vs_commitment_days": delta,
        "p80_delta_vs_commitment_reason": reason,
        "definitions": defs,
    }
