"""Composable working-calendar resolution (#906, ADR-0251).

A project's effective non-working mask for CPM is the overlay (union) of several
applied calendars: a base ``Project.calendar`` plus zero or more
``ProjectCalendarLayer`` overlays. A day is non-working if *any* applied calendar
marks it so — masks AND-composed, exception ranges unioned.

The fold itself lives in ``trueppm_scheduler.models.Calendar.compose`` (the Apache
package). This module is the Django-side seam: it resolves *which* calendars apply
to a project (through a small resolver registry) and converts them to scheduler
dataclasses via the single ``build_sched_calendar`` primitive.

The resolver registry is the one-way (enterprise → core) extension point
(ADR-0251 §6): OSS registers exactly one resolver (base + overlay layers);
enterprise appends more (per-resource, cross-program calendars) against the same
signature. Because composition is AND-of-masks + union-of-exceptions, any added
resolver is always additive and order-independent, so a new source can never be a
breaking change to an existing project's schedule.

Enterprise consumer of the resolver seam: tracked as EE#197.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from typing import TYPE_CHECKING, Any

from trueppm_api.apps.scheduling.services import build_sched_calendar
from trueppm_api.core.extension_providers import invoke_extension_provider

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Calendar, Project

# A resolver maps a project to the ordered Django ``Calendar`` rows it applies.
CalendarLayerResolver = Callable[["Project"], "list[Calendar]"]

_LAYER_RESOLVERS: list[CalendarLayerResolver] = []


def register_calendar_layer_resolver(resolver: CalendarLayerResolver) -> None:
    """Register a resolver that contributes calendars to a project's composed mask.

    Idempotent: registering the same resolver twice is a no-op, so an
    ``AppConfig.ready()`` that runs more than once (or a re-imported test module)
    cannot double-count a source.
    """
    if resolver not in _LAYER_RESOLVERS:
        _LAYER_RESOLVERS.append(resolver)


def oss_project_layers(project: Project) -> list[Calendar]:
    """OSS resolver: the effective base calendar plus its overlay layers, in order.

    The base is resolved through the inheritance chain (ADR-0441): the project's own
    ``calendar`` if set, else its program's, else the workspace default — computed-on-read
    in ``apps.projects.calendar_settings`` so CPM and the serializers can never disagree
    on which calendar a project schedules against. ``None`` up the whole chain means the
    system default, so ``compose`` falls back to Mon-Fri/8h/UTC exactly as before.

    Overlays (``ProjectCalendarLayer``, ADR-0251) still stack on top of the inherited
    base — inheritance only decides the base; it does not change overlay composition.

    Callers must have prefetched ``calendar__exceptions``,
    ``calendar_layers__calendar__exceptions`` and — so the inherited tiers don't N+1 —
    ``program__calendar__exceptions`` when the project may inherit from its program.
    """
    from trueppm_api.apps.projects.calendar_settings import resolve_effective_base_calendar

    calendars: list[Calendar] = []
    # A batch caller (``project_sched_calendars``) loads the workspace singleton once and
    # parks it on each project; without it every project re-read the singleton (#1630).
    base = resolve_effective_base_calendar(
        project, workspace=getattr(project, "_batch_workspace", None)
    )
    if base is not None:
        calendars.append(base)
    # ``sort_order`` can tie, and composed order is part of the engine document
    # (#5329). Sorted here to keep the caller's prefetch.
    for layer in sorted(project.calendar_layers.all(), key=lambda row: (row.sort_order, row.pk)):
        calendars.append(layer.calendar)
    return calendars


# Registered here (module import) rather than in AppConfig.ready() because the
# OSS resolver has no app-loading dependency — importing this module is what wires
# it up. Enterprise registers its extra resolvers from its own AppConfig.ready().
register_calendar_layer_resolver(oss_project_layers)


def _resolver_pairs(
    resolver: CalendarLayerResolver, project: Project
) -> list[tuple[Any, Calendar]]:
    """Run one resolver and read each row's id, so a lazy or malformed result fails here."""
    return [(cal.id, cal) for cal in resolver(project)]


def resolve_applied_calendars(project: Project) -> list[Calendar]:
    """The de-duplicated, ordered list of every ``Calendar`` applied to a project.

    Folds the output of every registered resolver into one ordered list, dropping
    a calendar already contributed by an earlier resolver (the base calendar, for
    instance, must not be counted twice if a later resolver also returns it). The
    first occurrence — the base calendar under the OSS resolver — leads, so its
    scalar ``hours_per_day``/``timezone`` win in :func:`compose_project_calendar`.

    A registered (non-OSS) resolver that raises is logged and its layer skipped
    (#3866): the result is the schedule a community install computes. Refusing to
    schedule instead would let one extension bug stop every CPM and Monte Carlo run
    for every project. The cost is that dates ignore that layer's non-working days
    until the resolver is fixed; the error log is the signal. The OSS resolver is not
    guarded: swallowing its failure would schedule against the wrong base calendar.
    """
    seen: set[Any] = set()
    result: list[Calendar] = []
    for resolver in _LAYER_RESOLVERS:
        if resolver is oss_project_layers:
            pairs = _resolver_pairs(resolver, project)
        else:
            pairs = invoke_extension_provider(
                _resolver_pairs, resolver, project, hook="calendar layer resolver", fallback=[]
            )
        for cal_id, cal in pairs:
            if cal_id not in seen:
                seen.add(cal_id)
                result.append(cal)
    return result


def compose_project_calendar(project: Project, *, skip_malformed: bool = False) -> Any:
    """Fold a project's applied calendars into one scheduler ``Calendar`` (#906).

    ``working_days`` = bitwise-AND of every applied mask; ``exceptions`` = union of
    every applied calendar's ``CalendarException`` ranges; ``hours_per_day`` /
    ``timezone`` from the base (first) calendar. Compute-on-read (ADR-0251 §3): the
    fold is O(layers) and the expensive per-day lookup is already indexed inside
    the scheduler ``Calendar``. A project with no applied calendars falls back to
    the Mon-Fri/8h/UTC default, identical to ``build_sched_calendar(None)``.

    Every scheduling call site (CPM pass, Monte Carlo, program schedule) routes
    through this one helper so composition can never drift between engines. Callers
    must prefetch ``calendar__exceptions`` and
    ``calendar_layers__calendar__exceptions``.
    """
    from trueppm_scheduler.models import Calendar as SchedCalendar

    applied = resolve_applied_calendars(project)
    return SchedCalendar.compose(
        [build_sched_calendar(c, skip_malformed=skip_malformed) for c in applied]
    )


def scheduling_calendar_payload(project: Project) -> dict[str, Any]:
    """The composed calendar a project schedules with, as the drag preview needs it (#4170).

    The web drag/resize/keyboard preview (``packages/web/src/workers/cpmEngine.ts``)
    is a non-authoritative client recompute (ADR-0599). It used to step dates on a
    fixed Mon-Fri week because the browser was never sent the real calendar, so on
    any project with a holiday inside the dragged span the preview showed a date the
    server contradicted on commit. This payload closes that gap with the SAME value
    every CPM call site schedules with — :func:`compose_project_calendar` — rather
    than the raw ``Calendar`` rows, so layers (ADR-0251), inheritance (ADR-0441) and
    any enterprise-registered resolver are all already folded in and the client
    never re-derives which calendars apply.

    Exception ranges are emitted as the composed calendar holds them (the union of
    every applied calendar's rows), sorted, with exact duplicates dropped. Interval
    coalescing is deliberately left to the reader: it is a lookup-index detail of
    ``Calendar._exception_intervals`` (private, and its shape has changed twice),
    and dropping a duplicate pair changes no day's working status.

    ``hours_per_day``/``timezone`` are omitted: the engine schedules in whole days
    and does not consume them (#826), so a preview has nothing to do with them.

    Callers must have prefetched what :func:`compose_project_calendar` documents.

    A malformed exception row (end before start) is skipped with a warning rather
    than raised (``skip_malformed``): this is on every project-detail GET, and one
    bad row on a shared calendar must not take down the shell of every project bound
    to it. The CPM path does not skip — it should fail loudly on the same row.
    """
    cal = compose_project_calendar(project, skip_malformed=True)
    ranges = sorted({(e.start, e.end) for e in cal.exceptions})
    return {
        "working_days": cal.working_days,
        "exceptions": [{"start": s.isoformat(), "end": e.isoformat()} for s, e in ranges],
    }


def project_sched_calendars(project_ids: Iterable[Any]) -> dict[str, Any]:
    """Composed scheduler ``Calendar`` per project, keyed by ``str(project_id)`` (#4197).

    One project query plus a fixed set of prefetches for any number of projects,
    so a read that compares finishes across a page of projects or milestones in
    working time (:mod:`.finish_reading`) composes each calendar once instead of
    once per row. A project that no longer exists is absent from the map.
    """
    from trueppm_api.apps.projects.models import Project

    ids = {pid for pid in project_ids if pid is not None}
    if not ids:
        return {}
    projects = (
        Project.objects.filter(pk__in=ids)
        .select_related("calendar", "program__calendar")
        .prefetch_related(
            "calendar__exceptions",
            "calendar_layers__calendar__exceptions",
            "program__calendar__exceptions",
        )
    )
    from trueppm_api.apps.workspace.models import Workspace

    workspace = Workspace.load()
    result: dict[str, Any] = {}
    for p in projects:
        # Read by ``oss_project_layers`` so N projects cost one singleton read, not N.
        p._batch_workspace = workspace  # type: ignore[attr-defined]
        result[str(p.pk)] = compose_project_calendar(p)
    return result
