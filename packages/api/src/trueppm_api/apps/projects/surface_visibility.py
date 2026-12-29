"""Independent leaf-surface visibility resolution (ADR-0193, issue 956).

A project ADMIN can independently hide four *leaf* surfaces — reporting,
time-tracking, baselines, and the Monte-Carlo surface — from their team's project
workspace, separately from the methodology preset (which already hides the heavy
chrome: Gantt/WBS/Sprints/Calendar, ADR-0041/ADR-0107).

**Hide-only (ADR-0041):** turning a surface off never disables its endpoint or
gates its route — the data is always computed and reachable by direct URL. These
toggles hide chrome; they are a preference, not a permission.

**Seeded by methodology, not by parent scope.** Unlike sharing/attachment
inheritance (project → program → workspace, see ``sharing_settings``), the *default*
for each surface comes from the project's ``effective_methodology`` via
``METHODOLOGY_SURFACE_DEFAULTS``. Resolution is therefore two-level and
computed-on-read (ADR-0108 — no denormalized column):

    effective(surface) = project.show_<surface>              # explicit override
                         if project.show_<surface> is not None
                         else METHODOLOGY_SURFACE_DEFAULTS[effective_methodology][surface]

Clients (web, mobile, MCP) read the serializer's ``effective_surface_visibility``;
they never re-implement this map. There is no ENFORCE/lock seam — this is a
per-project preference, not a cross-scope policy, so nothing degrades to SUGGEST
and no enterprise provider registers against it.

**One default also reads project data** (#3339): under AGILE, ``monte_carlo``
defaults on once the project has a completed sprint, because the velocity-sampled
forecast then has history to draw from. An explicit override still wins.

**Three of the four keys have a reader; ``time_tracking`` has none** (#3376). That
sentence above is true for ``reporting`` (the tab filter), ``baselines`` (the task
drawer's comparison section) and ``monte_carlo`` (the Schedule forecast bar), and
false for ``time_tracking`` on every client — web and mobile alike. This module
still resolves all four, and the serializer still serves all four, because the
column, the methodology default and the API contract are unchanged; what is
missing is a consumer. An integrator reading ``effective_surface_visibility``
should treat ``time_tracking`` as a stored preference, not as a statement about
what any surface will render. :data:`SURFACE_CONSUMERS` records that fact and the
serializer serves it as ``surface_consumers``, so an API or MCP client can tell an
inert key from a wired one without reading this docstring (#3400).
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.db.models import Exists, OuterRef

from trueppm_api.apps.projects.models import Methodology, Sprint, SprintState

if TYPE_CHECKING:
    from django.db.models import QuerySet

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.workspace.models import Workspace

#: The four independently-toggleable leaf surfaces. The key is the API/serializer
#: name; the backing column is ``show_<key>`` on ``Project``.
SURFACE_KEYS: tuple[str, ...] = ("reporting", "time_tracking", "baselines", "monte_carlo")

#: Whether any client acts on each stored view preference: ``True`` when some
#: surface behaves differently because of the value, ``False`` when no client acts on
#: it (it is saved and returned, and at most displayed back). Served as
#: ``surface_consumers`` and the single
#: source for it: the settings page derives its inert rows from the served map and
#: ``config_notice`` derives the surfaces it may speak about, so wiring a surface up
#: means flipping one value here.
#:
#: It describes *readers*, not permission. These preferences are hide-only
#: (ADR-0041), so ``True`` never means the server restricts anything.
#:
#: - ``time_tracking``: every time-logging surface is personal and spans projects,
#:   so there is no per-project chrome to hide.
#: - ``default_view``: not a leaf surface, but the same kind of claim. Opening a
#:   project follows the viewer's own role-context lens (ADR-0162). The empty
#:   schedule prints the value back as a stated fact, and displaying a setting is
#:   not acting on it.
SURFACE_CONSUMERS: dict[str, bool] = {
    "reporting": True,
    "time_tracking": False,
    "baselines": True,
    "monte_carlo": True,
    "default_view": False,
}

#: The :data:`SURFACE_KEYS` a client acts on.
CONSUMED_SURFACE_KEYS: frozenset[str] = frozenset(
    key for key in SURFACE_KEYS if SURFACE_CONSUMERS[key]
)

#: Default visibility when a project leaves ``show_<surface>`` NULL (inherit). These
#: are *floors seeded from the methodology preset*, fully overridable per project
#: (OSS never clamps — ADR-0135 §5). Baselines and Monte-Carlo default off under
#: AGILE (CPM/schedule artifacts an agile team rarely surfaces — the issue's own
#: example); reporting and time-tracking default on everywhere (universally useful).
#: :func:`_project_defaults` turns AGILE ``monte_carlo`` on once a sprint completes.
METHODOLOGY_SURFACE_DEFAULTS: dict[str, dict[str, bool]] = {
    Methodology.WATERFALL: {
        "reporting": True,
        "time_tracking": True,
        "baselines": True,
        "monte_carlo": True,
    },
    Methodology.AGILE: {
        "reporting": True,
        "time_tracking": True,
        "baselines": False,
        "monte_carlo": False,
    },
    Methodology.HYBRID: {
        "reporting": True,
        "time_tracking": True,
        "baselines": True,
        "monte_carlo": True,
    },
}


def methodology_surface_defaults(effective_methodology: str) -> dict[str, bool]:
    """Default visibility map for a resolved methodology.

    Falls back to the HYBRID (all-on, lossless) defaults for any unknown value, so
    a future methodology never accidentally hides a surface.
    """
    return dict(
        METHODOLOGY_SURFACE_DEFAULTS.get(
            effective_methodology, METHODOLOGY_SURFACE_DEFAULTS[Methodology.HYBRID]
        )
    )


def with_completed_sprint(queryset: QuerySet[Project]) -> QuerySet[Project]:
    """Annotate what :func:`_has_completed_sprint` reads, for callers resolving a list."""
    return queryset.annotate(
        _has_completed_sprint=Exists(
            Sprint.objects.filter(
                project=OuterRef("pk"), state=SprintState.COMPLETED, is_deleted=False
            )
        )
    )


def _has_completed_sprint(project: Project) -> bool:
    """Whether ``project`` has a completed sprint, i.e. velocity to forecast from.

    Reads the ``_has_completed_sprint`` annotation when the queryset supplied one
    (:func:`with_completed_sprint`, so a list costs no per-row query) and queries
    otherwise. A cancelled sprint is not history and does not count.
    """
    annotated = getattr(project, "_has_completed_sprint", None)
    if annotated is not None:
        return bool(annotated)
    return Sprint.objects.filter(
        project_id=project.pk, state=SprintState.COMPLETED, is_deleted=False
    ).exists()


def _project_defaults(project: Project, *, workspace: Workspace | None) -> dict[str, bool]:
    """The methodology defaults for ``project``, adjusted by its own history."""
    from trueppm_api.apps.projects.methodology import resolve_effective_methodology

    effective_methodology = resolve_effective_methodology(project, workspace=workspace)
    defaults = methodology_surface_defaults(effective_methodology)
    if effective_methodology == Methodology.AGILE and _has_completed_sprint(project):
        defaults["monte_carlo"] = True
    return defaults


def resolve_effective_visibility(
    project: Project, *, workspace: Workspace | None = None
) -> dict[str, bool]:
    """Resolve the effective visibility of every leaf surface for ``project``.

    Each surface uses the project's explicit override when set, otherwise the
    project's default. ``workspace`` may be passed to avoid re-loading the
    singleton when resolving a list (the serializer caches it once).
    """
    defaults = _project_defaults(project, workspace=workspace)

    resolved: dict[str, bool] = {}
    for surface in SURFACE_KEYS:
        override = getattr(project, f"show_{surface}")
        resolved[surface] = bool(override) if override is not None else defaults[surface]
    return resolved


def resolve_inherited_visibility(
    project: Project, *, workspace: Workspace | None = None
) -> dict[str, bool]:
    """Visibility ``project`` would show if every override were cleared.

    This is the methodology-default map for the project's effective methodology,
    including the completed-sprint adjustment. It drives the settings
    "Inherit (On/Off)" affordance, letting the
    UI show what each toggle falls back to when returned to *inherit*.
    """
    return _project_defaults(project, workspace=workspace)
