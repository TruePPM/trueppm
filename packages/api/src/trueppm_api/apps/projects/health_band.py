"""The project health band and the program's worst-child rollup of it (ADR-1464).

One rule, read by every surface that prints a band (ADR-1314 owner rule): the P80
forecast measured against the commitment. It replaces the float-count rule, under
which any project with unfinished work had a zero-float chain and so read critical.

Three facts are kept apart, because a reader needs all three to trust the band:

* ``engine_band`` is what the forecast says, always computed;
* ``health_band`` is what the product prints: the project manager's report when one
  is filed, otherwise the engine's;
* ``derivation`` is why, down to the forecast run and the commitment it was measured
  against.

``not_computable`` is a verdict, not a failure: with no commitment or no forecast
there is nothing to measure, and saying so beats guessing a color.
"""

from __future__ import annotations

import datetime
import functools
from collections.abc import Collection, Iterable
from dataclasses import dataclass
from typing import Any

from django.db.models import Q, QuerySet
from drf_spectacular.utils import inline_serializer
from rest_framework import serializers
from rest_framework.exceptions import ValidationError

from trueppm_api.apps.projects.models import Health, Program, Project, TaskStatus

#: Calendar days the P80 may sit past the commitment before the band moves. Constants
#: rather than settings on purpose (ADR-1464 Q5.2): a tunable threshold would make one
#: project's "At risk" mean something different from its neighbor's.
ON_TRACK_MAX_DELTA_DAYS = 0
AT_RISK_MAX_DELTA_DAYS = 5

BAND_NOT_COMPUTABLE = "not_computable"

#: Declared once so drf-spectacular resolves every endpoint to one component. An OPEN
#: enum (ADR-1464 Decision 3): clients treat an unknown value as ``not_computable``.
HEALTH_BAND_CHOICES: list[str] = ["on_track", "at_risk", "critical", BAND_NOT_COMPUTABLE]

#: Which of :func:`compute_health_band`'s two branches decided the band.
#:
#: Two values, not three: ``Health.AUTO`` is "no report filed", which *is* the
#: derived case — a third token would make one field mean two things. ``reported``
#: is the product's own word for the manual report (the Overview header renders
#: "Reported: Critical"), so the API token and the UI word stay one vocabulary.
HEALTH_BAND_SOURCE_CHOICES: list[str] = ["reported", "derived"]

BASIS_P80 = "p80_vs_commitment"
BASIS_FLOAT_COUNTS = "float_counts"
BAND_BASIS_CHOICES: list[str] = [BASIS_P80, BASIS_FLOAT_COUNTS]

#: Why ``engine_band`` is ``not_computable``: the owner metric's own two reasons.
HEALTH_REASON_CHOICES: list[str] = ["no_commitment", "no_forecast"]
#: Why a program's band is ``not_computable``.
PROGRAM_HEALTH_REASON_CHOICES: list[str] = ["no_projects", "no_child_computable"]

#: The manual ``Project.health`` override mapped onto the health-band vocabulary.
#: ``AUTO`` is deliberately absent — it is the "no report" value, not a fourth band.
_HEALTH_OVERRIDE_BAND: dict[str, str] = {
    Health.ON_TRACK.value: "on_track",
    Health.AT_RISK.value: "at_risk",
    Health.CRITICAL.value: "critical",
}


@dataclass(frozen=True)
class HealthVerdict:
    """One project's health, with the report and the engine's own view kept apart."""

    band: str
    source: str
    basis: str
    engine_band: str
    reason: str | None


def health_count_filters() -> tuple[Q, Q]:
    """The at-risk and critical leaf-task filters behind the two task counts.

    Returns ``(at_risk, critical)`` for a ``Count("id", filter=...)`` over a task
    queryset annotated with ``_is_phase=task_is_cpm_rollup_expr()``: incomplete leaf
    tasks with 5 or fewer working days of total float, and incomplete leaf tasks on the
    critical path. A row the CPM rolled up from its children is excluded because its
    float and criticality are not its own (#4250), and so is a drawer subtask, whose
    value the CPM already rolled into its parent leaf (#4277). The counts still ship
    as figures of their own; they decide a band only under ``float_counts``.
    """
    incomplete_leaf = ~Q(status=TaskStatus.COMPLETE) & Q(_is_phase=False) & Q(is_subtask=False)
    at_risk = incomplete_leaf & Q(total_float__isnull=False) & Q(total_float__lte=5)
    critical = incomplete_leaf & Q(is_critical=True)
    return at_risk, critical


def compute_health_band(
    health: str,
    *,
    delta_days: int | None = None,
    delta_reason: str | None = None,
    basis: str = BASIS_P80,
    at_risk_count: int = 0,
    critical_count: int = 0,
) -> HealthVerdict:
    """The project health band, which branch decided it, and what the engine says.

    The override wins because it is a PM's deliberate report: a PM who marks a clean
    plan Critical knows something the forecast does not, and a surface that silently
    recomputes "On track" over that report contradicts the person who filed it (#3501).
    The engine's band is returned beside it rather than discarded, so the disagreement
    is visible instead of hidden (ADR-1464 Decision 2).

    Source, basis and reason come from this one call rather than from sibling helpers:
    a client cannot infer any of them (a report that agrees with the forecast looks
    exactly like no report), and a second function would be a second copy of the branch
    this one already takes (#3525).

    Args:
        health: The raw ``Project.health`` value. ``AUTO`` means "no report".
        delta_days: ``p80_delta_vs_commitment_days`` from the forecast owner.
        delta_reason: ``p80_delta_vs_commitment_reason``, set when the delta is null.
        basis: ``p80_vs_commitment``, or ``float_counts`` for the deprecated rule.
        at_risk_count: Incomplete leaves with <= 5 days of float; ``float_counts`` only.
        critical_count: Incomplete critical-path leaves; ``float_counts`` only.

    Returns:
        A :class:`HealthVerdict`. ``reason`` explains ``engine_band``, so it is set even
        when a report decided ``band``.
    """
    reason: str | None = None
    if basis == BASIS_FLOAT_COUNTS:
        engine = (
            "critical" if critical_count > 0 else "at_risk" if at_risk_count > 0 else "on_track"
        )
    elif delta_days is None:
        engine, reason = BAND_NOT_COMPUTABLE, delta_reason or "no_forecast"
    elif delta_days <= ON_TRACK_MAX_DELTA_DAYS:
        engine = "on_track"
    elif delta_days <= AT_RISK_MAX_DELTA_DAYS:
        engine = "at_risk"
    else:
        engine = "critical"

    reported = _HEALTH_OVERRIDE_BAND.get(health)  # None when AUTO
    if reported is not None:
        return HealthVerdict(reported, "reported", basis, engine, reason)
    return HealthVerdict(engine, "derived", basis, engine, reason)


def _run_ids(forecasts: dict[str, dict[str, Any]]) -> dict[str, str]:
    """The saved run behind each forecast, so a band can cite the run it rests on.

    A cache entry is written before its run row and carries no id, so it is matched on
    the run time the two share. One that matches nothing was never recorded: it has no
    id to cite, and none is invented.
    """
    from trueppm_api.apps.scheduling.models import MonteCarloRun

    out = {pid: row["run_id"] for pid, row in forecasts.items() if row["run_id"]}
    unmatched = {
        pid: datetime.datetime.fromisoformat(row["last_run_at"])
        for pid, row in forecasts.items()
        if not row["run_id"]
    }
    if unmatched:
        for pk, project_id, taken_at in MonteCarloRun.objects.filter(
            project_id__in=list(unmatched), taken_at__in=set(unmatched.values())
        ).values_list("pk", "project_id", "taken_at"):
            if unmatched[str(project_id)] == taken_at:
                out[str(project_id)] = str(pk)
    return out


def health_facts_by_project(
    projects: Iterable[Project],
    *,
    persisted_only: bool = False,
    basis: str = BASIS_P80,
    counts: dict[Any, tuple[int, int]] | None = None,
) -> dict[str, dict[str, Any]]:
    """The published health fields for many projects, keyed by ``str(project_id)``.

    The only place the band's inputs are assembled, so a list row, the project page and
    the program rollup cannot disagree. Every read is batched: a fixed number of
    queries however many projects are passed. ``projects`` should have ``program``
    selected, or each program costs a query.

    ``persisted_only`` reads saved forecast runs and skips the cache entry, for a
    caller that freezes or officially reports the figure (#5196).

    ``counts`` is ``{project_id: (at_risk, critical)}``, needed only by ``float_counts``.
    """
    from trueppm_api.apps.projects.metric_provenance import (
        active_baseline_commitments,
        forecast_commitment_facts,
        latest_forecast_by_project,
    )
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars

    rows = list(projects)
    ids = [p.pk for p in rows]
    forecasts = latest_forecast_by_project(ids, persisted_only=persisted_only)
    run_ids = _run_ids(forecasts)
    baselines = active_baseline_commitments(ids)
    calendars: dict[str, Any] | None = None

    def calendar_for(project_id: Any) -> Any:
        # Composed once for the whole page, and only if some finish needs it.
        nonlocal calendars
        if calendars is None:
            calendars = project_sched_calendars(ids)
        return calendars.get(str(project_id))

    out: dict[str, dict[str, Any]] = {}
    for project in rows:
        pid = str(project.pk)
        forecast = forecasts.get(pid)
        facts = forecast_commitment_facts(
            project,
            p80=forecast["p80"] if forecast else None,
            p80_at_day_start=forecast["p80_at_day_start"] if forecast else None,
            calendar_for=functools.partial(calendar_for, project.pk),
            baseline_commitment=baselines.get(pid),
        )
        at_risk, critical = (counts or {}).get(project.pk, (0, 0))
        verdict = compute_health_band(
            project.health,
            delta_days=facts["p80_delta_vs_commitment_days"],
            delta_reason=facts["p80_delta_vs_commitment_reason"],
            basis=basis,
            at_risk_count=at_risk,
            critical_count=critical,
        )
        reported = verdict.source == "reported"
        out[pid] = {
            "health_band": verdict.band,
            "health_band_source": verdict.source,
            "band_basis": verdict.basis,
            "engine_band": verdict.engine_band,
            "health_reason": verdict.reason,
            "health_reported_at": project.health_reported_at if reported else None,
            "health_report_note": project.health_report_note if reported else "",
            "derivation": {
                "basis": verdict.basis,
                "p80": forecast["p80"].isoformat() if forecast else None,
                "commitment_date": facts["commitment_date"],
                "commitment_source": facts["commitment_source"],
                "delta": facts["p80_delta_vs_commitment_days"],
                "mc_run_id": run_ids.get(pid),
                "as_of": forecast["last_run_at"] if forecast else None,
            },
        }
    return out


#: Worst first. ``not_computable`` has no rank: a project nobody can measure must not
#: drag a program down, nor hide in it, so it is left out and counted instead.
_BAND_RANK = {"critical": 0, "at_risk": 1, "on_track": 2}


def program_health_projects(
    program_ids: Collection[Any], *, exclude_project_ids: Any = None
) -> QuerySet[Project]:
    """The projects whose bands decide these programs' bands.

    One definition for the program page and the program list, so neither can count a
    project the other leaves out: live, and past draft. ``exclude_project_ids`` drops the
    projects an agent token may not read (``mcp_excluded_project_ids``).
    """
    from trueppm_api.apps.projects.lifecycle import visible_projects

    projects = visible_projects(
        Project.objects.filter(program__in=program_ids, is_deleted=False)
    ).select_related("program")
    if exclude_project_ids is not None:
        projects = projects.exclude(pk__in=exclude_project_ids)
    return projects


def health_facts_by_program(
    program_ids: Collection[Any],
    projects: Iterable[Project],
    *,
    accessible_project_ids: Collection[Any],
) -> dict[Any, dict[str, Any]]:
    """Each program's own :func:`program_health_facts`, keyed by program id.

    The projects' facts are read in one batch, so the query count does not depend on how
    many programs or projects are passed. Each program is then reduced by itself: the
    results sit side by side and nothing is computed across them (ADR-1464 Decision 5).
    A program with no project in ``projects`` still gets its ``no_projects`` verdict.
    """
    children: dict[Any, list[Project]] = {pk: [] for pk in program_ids}
    for project in projects:
        children[project.program_id].append(project)
    facts = health_facts_by_project(
        [p for members in children.values() for p in members], persisted_only=True
    )
    return {
        pk: _reduce_program_health(facts, members, accessible_project_ids)
        for pk, members in children.items()
    }


def program_health_facts(
    projects: Collection[Project], *, accessible_project_ids: Collection[Any]
) -> dict[str, Any]:
    """A program's health: its worst child's band, unweighted (ADR-1464 Decision 4).

    A child counts with the band it prints, so a project manager's report reaches the
    program; ``derivation.reported`` says how many children that is. Children with no
    computable band are left out and disclosed through ``total`` and ``computable``.

    ``driver_project`` names the child that set the band, with that project's own
    derivation. Program roles do not grant a project's figures (ADR-1324 §4), so only a
    project in ``accessible_project_ids`` is named; ``driver_restricted`` says when the
    band came from one the caller cannot open, rather than leaving the null unexplained.

    ``as_of`` is the OLDEST forecast read: the band is only as current as its stalest
    input. Never call this across programs: a band or count over more than one program
    is a portfolio figure, which is not part of this edition (ADR-1464 Decision 5). For
    many programs, each with its own band, use :func:`health_facts_by_program`.
    """
    facts = health_facts_by_project(projects, persisted_only=True)
    return _reduce_program_health(facts, projects, accessible_project_ids)


def _reduce_program_health(
    project_facts: dict[str, dict[str, Any]],
    projects: Collection[Project],
    accessible_project_ids: Collection[Any],
) -> dict[str, Any]:
    """One program's worst-child reduction over facts already read for ``projects``."""
    names = {str(p.pk): p.name for p in projects}
    facts = {pid: project_facts[pid] for pid in names}
    accessible = {str(pid) for pid in accessible_project_ids}
    ranked = sorted(
        (pid for pid, row in facts.items() if row["health_band"] in _BAND_RANK),
        key=lambda pid: (
            _BAND_RANK[facts[pid]["health_band"]],
            -(facts[pid]["derivation"]["delta"] or 0),
            names[pid].lower(),
            pid,
        ),
    )
    band = facts[ranked[0]]["health_band"] if ranked else BAND_NOT_COMPUTABLE
    worst = [pid for pid in ranked if facts[pid]["health_band"] == band]
    driver = next((pid for pid in worst if pid in accessible), None)
    as_ofs = [row["derivation"]["as_of"] for row in facts.values() if row["derivation"]["as_of"]]
    reason = None
    if not ranked:
        reason = "no_child_computable" if facts else "no_projects"
    return {
        "health_band": band,
        "band_basis": BASIS_P80,
        "health_reason": reason,
        "health_as_of": min(as_ofs, key=datetime.datetime.fromisoformat) if as_ofs else None,
        "derivation": {
            "rule": "worst",
            "driver_project": (
                {
                    "id": driver,
                    "name": names[driver],
                    "health_band_source": facts[driver]["health_band_source"],
                    "derivation": facts[driver]["derivation"],
                }
                if driver is not None
                else None
            ),
            "driver_restricted": bool(worst) and driver is None,
            "total": len(facts),
            "computable": len(ranked),
            "reported": sum(1 for row in facts.values() if row["health_band_source"] == "reported"),
        },
    }


def health_derivation_schema(name: str) -> Any:
    """The typed schema of a project band's ``derivation``."""
    from trueppm_api.apps.projects.metric_provenance import COMMITMENT_SOURCE_CHOICES

    return inline_serializer(
        name=name,
        help_text="What engine_band was computed from (ADR-1464), so a reader can cite it.",
        fields={
            "basis": serializers.ChoiceField(choices=BAND_BASIS_CHOICES),
            "p80": serializers.DateField(allow_null=True),
            "commitment_date": serializers.DateField(allow_null=True),
            "commitment_source": serializers.ChoiceField(choices=COMMITMENT_SOURCE_CHOICES),
            "delta": serializers.IntegerField(
                allow_null=True,
                help_text=(
                    "p80_delta_vs_commitment_days: positive when the P80 is later than the "
                    "commitment. Null when either date is missing."
                ),
            ),
            "mc_run_id": serializers.UUIDField(
                allow_null=True, help_text="The saved forecast run the P80 came from."
            ),
            "as_of": serializers.DateTimeField(
                allow_null=True, help_text="When that forecast ran."
            ),
        },
    )


def parse_health_basis(raw: str | None) -> str:
    """The ``?health_basis=`` value, or the current rule when it is absent.

    An unknown value is refused rather than ignored: a client that asked for one rule
    and silently got the other would misread every band on the response.
    """
    if raw is None or raw == "":
        return BASIS_P80
    if raw not in BAND_BASIS_CHOICES:
        raise ValidationError({"health_basis": f"Must be one of: {', '.join(BAND_BASIS_CHOICES)}."})
    return raw


#: RFC 9745 (a structured-field date) and RFC 8594 (an HTTP date) for the deprecated
#: derivation. It was deprecated on acceptance of ADR-1464 and leaves with 0.6; the
#: Sunset is the earliest date it may go, so an operator has a date to plan against.
FLOAT_COUNTS_REMOVED_IN = "0.6"
_DEPRECATED_ON = datetime.datetime(2026, 12, 27, tzinfo=datetime.UTC)
_SUNSET_ON = datetime.datetime(2027, 6, 30, tzinfo=datetime.UTC)


def basis_headers(basis: str) -> dict[str, str]:
    """Deprecation headers for a response served under ``float_counts``, else none."""
    if basis != BASIS_FLOAT_COUNTS:
        return {}
    return {
        "Deprecation": f"@{int(_DEPRECATED_ON.timestamp())}",
        "Sunset": _SUNSET_ON.strftime("%a, %d %b %Y %H:%M:%S GMT"),
    }


def projects_measured_against_program_date(projects: Iterable[Project]) -> list[Project]:
    """The projects whose commitment falls through to their program's target date.

    True of a project with no active dated baseline and no stated commitment of its own,
    whether or not a program date currently exists: moving such a project between
    programs, or deleting, splitting or restoring its program, moves its commitment as
    surely as editing the date does. A trashed project counts: detaching it from its
    program while it is in Trash and restoring it afterwards would move its commitment
    in three steps instead of one.
    """
    from trueppm_api.apps.projects.metric_provenance import active_baseline_commitments

    unstated = [p for p in projects if p.commitment_date is None]
    baselined = active_baseline_commitments([p.pk for p in unstated]) if unstated else {}
    return [p for p in unstated if str(p.pk) not in baselined]


def program_holds_commitment(program: Program, *, lock: bool = False) -> bool:
    """Whether ``program`` or a live project under it holds a commitment of any source.

    For a write that rebuilds the whole subtree (a seed import with ``replace``). Such a
    write does not move one date: it swaps every project for a rebuild that carries
    only what the incoming document states, so a commitment from any of the three
    sources is lost (ADR-1464). The program's own target date counts with no project
    under it, since the rebuilt program starts without one.

    An active baseline counts whether or not it has CPM dates, the rule the import
    applies to a document that declares one. A trashed project is not counted: a
    replace leaves it in Trash with its own baseline and date, and what it could lose
    is the program's date, which the first test covers.

    ``lock=True`` takes the program row and then its project rows ``FOR UPDATE`` (the
    order ``soft_delete_program_subtree`` uses) and reads the date from the locked row,
    so a commitment a person files while the caller is deciding is either seen here or
    lands after the caller's write. The caller holds the transaction.
    """
    target_date = program.target_date
    live = Project.objects.filter(program_id=program.pk, is_deleted=False)
    if lock:
        target_date = (
            Program.objects.select_for_update()
            .filter(pk=program.pk)
            .values_list("target_date", flat=True)
            .first()
        )
        live = live.select_for_update()
    return target_date is not None or _any_commitment(live)


def projects_hold_commitment(projects: QuerySet[Project], *, lock: bool = False) -> bool:
    """Whether any of ``projects`` holds a commitment, for a write that takes them away.

    Deleting a committed project, or moving it out, and creating another in the same
    program is a way to move the line: the new project is measured against the program's
    target date, which may be later than the date the first one answered for. Archiving
    one hides it from My Work (ADR-1464).

    ``lock=True`` takes the programs' rows and then the project rows ``FOR UPDATE`` (the
    order :func:`program_holds_commitment` uses), so a plan committed or a date filed
    while the caller is deciding is either seen here or lands after the write. The
    caller holds the transaction, and the write must be in the same one.
    """
    if lock:
        # A project moved to another program before its own row is locked is still
        # judged by the program it ends up in; only that program's row is unlocked.
        program_ids = [pk for pk in projects.values_list("program_id", flat=True) if pk]
        # ``no_key``: enough to hold off a target-date write, without blocking the
        # foreign-key check of a writer that already holds one of the project rows.
        list(
            Program.objects.select_for_update(no_key=True)
            .filter(pk__in=program_ids)
            .order_by("pk")
            .values_list("pk", flat=True)
        )
        projects = projects.order_by("pk").select_for_update()
    return _any_commitment(projects)


def _any_commitment(projects: QuerySet[Project]) -> bool:
    """Whether a commitment from any of the three sources reaches one of ``projects``.

    An active baseline counts whether or not it has CPM dates. One that was tombstoned
    with its project counts too, because a restore brings both back.
    """
    from trueppm_api.apps.projects.models import Baseline

    rows = list(projects.values_list("pk", "program_id", "commitment_date"))
    if any(commitment is not None for _pk, _program, commitment in rows):
        return True
    program_ids = {program_id for _pk, program_id, _commitment in rows if program_id}
    if Program.objects.filter(
        pk__in=program_ids, target_date__isnull=False, is_deleted=False
    ).exists():
        return True
    return Baseline.objects.filter(
        Q(is_deleted=False) | Q(project__is_deleted=True),
        project_id__in=[pk for pk, _program, _commitment in rows],
        is_active=True,
    ).exists()


def health_report_changes(
    instance: Project | None, attrs: dict[str, Any], *, now: datetime.datetime
) -> dict[str, Any]:
    """The bookkeeping fields a write to ``Project.health`` implies.

    The report's age is what makes a stale one visible, so it is stamped by the server
    when a report is filed or changed and never accepted from a client. Returning to
    AUTO withdraws the report, which takes its age and its note with it: a note left
    behind would explain a judgment nobody is making any more.

    Raises:
        ValidationError: a note was sent for a project whose health stays or becomes
            AUTO. Storing it would leave a reason with no report to explain, and
            dropping it silently would tell the client it was saved.
    """
    before = instance.health if instance is not None else Health.AUTO.value
    if attrs.get("health_report_note") and attrs.get("health", before) == Health.AUTO.value:
        raise ValidationError(
            {"health_report_note": ["Report a health value to add a note. Auto has no report."]}
        )
    if "health" not in attrs:
        return {}
    after = attrs["health"]
    if after == before:
        return {}
    if after == Health.AUTO.value:
        return {"health_reported_at": None, "health_report_note": ""}
    changes: dict[str, Any] = {"health_reported_at": now}
    if "health_report_note" not in attrs:
        # The old note argued for the old report.
        changes["health_report_note"] = ""
    return changes
