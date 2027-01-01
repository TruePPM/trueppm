"""Agent capability scope: the per-agent grant and its per-call intersection (#4814).

A *controlled agent* is an owner-scoped API token that carries ``mcp:read`` and not
the full scope (:func:`is_controlled_agent`). It acts for exactly one person, its
owner (the *principal*). Its capability scope is a grant of one level per
**area**, on the ladder ``none < read < propose < write``:

* ``read`` — the agent may read the area on the MCP surface;
* ``propose`` — shown in the UI as **Dry run**: the grant is stored and capped now, but
  nothing consumes it yet. It takes effect when plan mode (#1813) ships, which will
  let the agent ask what a change would do without changing anything;
* ``write`` — the committing write path. It ships in 0.6, so it is **not grantable** in
  0.5, and that refusal is enforced here on the server, not by the disabled UI cell.

Lives in ``projects`` (beside ``ApiToken``, whose columns hold the grant and the pause
flag) rather than in ``agents`` so the MCP guards in ``access`` can read it without an
upward import (``app-layering.toml``).

Two properties carry the threat model on #4814:

1. **Effective scope = grant ∩ the principal's current permissions, evaluated per
   call.** Nothing here is cached: :func:`effective_scope` reads the principal's live
   memberships every time it runs, so demoting the principal shrinks the agent on the
   next call. For ``read`` the intersection is also structural — the token resolves
   ``request.user`` to its owner, so every view's own RBAC still applies.
2. **An edit can never raise a grant above the principal.** :func:`validate_grant`
   caps every raised area at the principal's ceiling at edit time, whoever makes the
   edit — a workspace admin editing someone else's agent cannot grant above that
   person. A stored level left above the ceiling by a later demotion stays stored (and
   capped by property 1) until someone lowers it.
"""

from __future__ import annotations

import fnmatch
import re
from typing import TYPE_CHECKING, Any, TypeGuard

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import ApiToken

#: Areas of the scope matrix, in display order.
AGENT_AREAS: tuple[str, ...] = ("schedule", "dependencies", "resources", "baselines")

#: Human labels for each area (the API echoes these so the UI never invents them).
AGENT_AREA_LABELS: dict[str, str] = {
    "schedule": "Schedule & tasks",
    "dependencies": "Dependencies",
    "resources": "Resources",
    "baselines": "Baselines",
}

LEVEL_NONE = "none"
LEVEL_READ = "read"
LEVEL_PROPOSE = "propose"
LEVEL_WRITE = "write"

#: The level ladder; a higher level implies every lower one.
AGENT_LEVELS: tuple[str, ...] = (LEVEL_NONE, LEVEL_READ, LEVEL_PROPOSE, LEVEL_WRITE)
_RANK = {level: rank for rank, level in enumerate(AGENT_LEVELS)}

#: Levels a grant may hold in this release. ``write`` is the 0.6 committing path.
GRANTABLE_LEVELS: frozenset[str] = frozenset({LEVEL_NONE, LEVEL_READ, LEVEL_PROPOSE})

#: The grant a token carries when it has never been edited: read on every area. This
#: is exactly what an ``mcp:read`` token could do before scopes existed, so an existing
#: agent keeps working unchanged after the upgrade.
DEFAULT_GRANT: dict[str, str] = dict.fromkeys(AGENT_AREAS, LEVEL_READ)

#: Refusal constraint code for a paused agent. ``RefusalConstraint.AGENT_PAUSED`` in the
#: ``agents`` app is defined from this constant so the two can never disagree; it lives
#: here because the guard that emits it is in ``access``, below ``agents``.
AGENT_PAUSED_CONSTRAINT = "agent_paused"

#: What a paused agent is told. Deliberately generic (threat model on #4814): an agent
#: may relay what it receives to third parties, so it never names the person who paused
#: it. The named detail ("Paused by …") is human UI only.
AGENT_PAUSED_MESSAGE = "This agent is paused. Ask the person it acts for to resume it."

#: What an agent refused for scope is told. Names the area only, which describes the
#: agent's own grant and nothing about the data it asked for.
AGENT_SCOPE_MESSAGE = "This agent's capability scope does not include reading {area}."

# The lowest project role (``access.models.Role`` ordinal) whose holder could make the
# write a dry run previews, per area. Kept as ordinals so this module needs no import of
# ``access`` at load time. MEMBER=100 edits own tasks, SCHEDULER=200 assigns resources,
# ADMIN=300 edits dependencies and creates baselines.
_PROPOSE_FLOOR: dict[str, int] = {
    "schedule": 100,
    "dependencies": 300,
    "resources": 200,
    "baselines": 300,
}

#: What each area governs on the MCP read surface, in words the Agents page shows next
#: to the matrix. Kept beside the enforcement so the two change together, and pinned
#: against the real URL resolver by ``test_every_area_governs_a_routed_mcp_view``.
#: Each entry names the endpoints the area refuses. Fields a Schedule-area
#: read embeds from another area are withheld from an agent that lacks that area
#: (#5118); the exports need every area (``ALL_AREAS``).
AGENT_AREA_COVERS: dict[str, str] = {
    "schedule": (
        "Projects, programs, tasks, phases, sprints, risks, labels, custom fields, "
        "acceptance criteria, history, the decision log, status updates, forecasts, "
        "Monte Carlo, My Work and search. Fields inside these reads that carry another "
        "area's data are left out without that area: baseline fields on a task, "
        "the project overview's SPI, "
        "schedule band and next-milestone baseline date, the program rollup's baseline "
        "variance, schedule health, program health and project commitment dates, the "
        "baseline count on a program's project list, and the baseline finish and "
        "variance in a status update (Baselines; the program overview's project rows "
        "are then sorted by name, not by slip); a task's predecessor count, the "
        "dependency count on a program's project list, the dependency links of a "
        "program schedule, the rollup's cross-project link count and the unmodeled "
        "dependencies in a sprint reforecast preview (Dependencies); the project "
        "budget, overview utilization, program rollup cost and sprint member hours "
        "(Resources). A task's blocked flag is left out without Dependencies, and its "
        "readiness without Dependencies or Baselines (it derives from both). Not yet "
        "withheld: the forecast and Monte Carlo reads still return the commitment date "
        "and the P80 delta against it without Baselines read."
    ),
    "dependencies": (
        "Dependency links between tasks, the driving chain, and the derivation that "
        "explains a computed date."
    ),
    "resources": (
        "Project cost and rates, the logged time of the person the agent acts for, "
        "utilization, resource allocation, the allocation check, "
        "the resource heat map and summary, program resource contention, the "
        "over-allocated count on the project overview, and the resource assignments and "
        "overallocation flags on each task (left out of task reads without this area)."
    ),
    "baselines": "Baselines, their task snapshots and baseline variance.",
}

#: Task fields that carry resource data. A task read by an agent without ``resources``
#: read drops them (:func:`strip_resource_task_fields`), the way the blocker reason is
#: dropped for an unauthorized reader: the rest of the task is schedule data.
RESOURCE_TASK_FIELDS: tuple[str, ...] = (
    "assignments",
    "assignee_is_overallocated",
    "assignee_load_includes_estimate",
    "assignee_max_units",
    "assignee_max_units_source",
)

#: Task fields that carry Dependencies data: the count of incoming edges is the edge
#: set reduced to a number. A task read by an agent without ``dependencies`` read drops
#: it (:func:`strip_dependency_task_fields`). ``is_blocked`` is an ``Exists`` over
#: unfinished predecessor edges and ``readiness`` reads ``ready`` when the task has a
#: predecessor, so both carry the edge set under a neutral name (#5276). They are
#: stripped, not nulled, like every other field here: a ``false``/``"estimated"``
#: would assert "no link" when the agent was simply not allowed to know.
DEPENDENCY_TASK_FIELDS: tuple[str, ...] = (
    "predecessor_count",
    "is_blocked",
    "readiness",
    # Reads ``has_work_predecessor`` for a milestone's finish reading, so it carries one
    # dependency bit as well as the baseline snapshot: either area missing drops it.
    "schedule_variance_days",
)

#: Task fields computed from the active baseline's snapshot. A task read by an agent
#: without ``baselines`` read drops them (:func:`strip_baseline_task_fields`): the two
#: dates are the snapshot itself, and the variance, SPI and band are the snapshot
#: subtracted from (or divided into) the live plan, so each one discloses it.
BASELINE_TASK_FIELDS: tuple[str, ...] = (
    "baseline_start",
    "baseline_finish",
    "baseline_finish_variance_days",
    # Also in DEPENDENCY_TASK_FIELDS (see there): withheld when either area is missing.
    "schedule_variance_days",
    "spi",
    "spi_band",
    # ``baselined`` is returned when the task is in the active baseline (#5276). Also in
    # DEPENDENCY_TASK_FIELDS: readiness derives from both, so either area missing drops it.
    "readiness",
)

#: Project row fields that carry Resources data (the budget is cost data). A project
#: read by an agent without ``resources`` read drops them (``ProjectSerializer``).
PROJECT_RESOURCE_FIELDS: tuple[str, ...] = ("budget", "show_cost_on_share_links")

#: Fields of the project overview that carry Baselines data: the next milestone's
#: baseline date, and the SPI ratio and the schedule band derived from it (the same
#: snapshot arithmetic as the task-level ``spi``/``spi_band``).
OVERVIEW_BASELINE_FIELDS: tuple[str, ...] = ("spi", "schedule_health")

#: Fields of a status update's frozen forecast that carry Baselines data.
STATUS_FORECAST_BASELINE_FIELDS: tuple[str, ...] = (
    "baseline_finish",
    "baseline_finish_variance_days",
)

#: Fields of a status update's milestone rows that carry Baselines data (the variance
#: is the live finish minus the baseline finish).
STATUS_MILESTONE_BASELINE_FIELDS: tuple[str, ...] = (
    "baseline_finish",
    "baseline_finish_at_day_start",
    "variance_days",
)

#: The same for a status update's phase rows, which also freeze the baseline's start
#: and say why there is no variance ("no baseline" is itself a Baselines fact).
STATUS_PHASE_BASELINE_FIELDS: tuple[str, ...] = (
    "baseline_start",
    *STATUS_MILESTONE_BASELINE_FIELDS,
    "variance_reason",
)

#: Every area: the value an ``agent_action_areas`` entry takes for an action whose one
#: response carries data from all of them (the project and program exports).
ALL_AREAS: tuple[str, ...] = AGENT_AREAS

# A view or viewset whose Schedule-area read embeds another area's fields declares them
# in ``agent_strips``: ``{action_or_None: {area: (path, ...)}}`` (``None`` for a plain
# APIView). The declaration is what the view strips (:func:`apply_agent_strips`), so
# what is declared and what is withheld cannot drift apart, and the classification test
# (``test_every_schedule_view_is_classified``) reads it, so a new Schedule-area view
# cannot ship without declaring its strips or being reviewed onto that test's
# allowlist. A path is :func:`strip_paths` syntax: dotted keys, ``name[]`` for each
# item of a list, ``{glob}`` for every key of a dict matching an ``fnmatch`` glob.

# Model names whose reads belong to an area other than the default ``schedule``. Every
# MCP-readable view resolves to its areas through ``agent_action_areas`` (per viewset
# action, one area or several), ``agent_area`` (per view), or its queryset model; a
# view with none of those falls into ``schedule``, the broadest area, so a new view is
# governed by the scope rather than escaping it.
_MODEL_AREA: dict[str, str] = {
    "Dependency": "dependencies",
    "Resource": "resources",
    "ProjectResource": "resources",
    "TaskResource": "resources",
    "Baseline": "baselines",
    "BaselineTask": "baselines",
}


def is_controlled_agent(auth: object) -> TypeGuard[ApiToken]:
    """Whether ``auth`` is an agent the pause and capability scope govern.

    Narrower than :func:`~trueppm_api.apps.projects.models.is_agent_token`, which fails
    closed on *any* non-full token for the MCP read-only guards: an owner-scoped
    ``webhooks:manage`` token is an "agent" there, but nothing here can bind it — it
    never reaches the MCP read surface — so listing it with a Pause control would show
    a control that does nothing. The same holds for a project- or program-scoped
    ``webhooks:manage`` token (ADR-1536), which ``auth.owner_id`` excludes on purpose:
    revoking it from project or program settings is its stop lever, not a Pause. An
    ``api:read`` token (ADR-1722) is always project- or program-scoped, so it falls out
    the same way.
    This is the one predicate the Agents list
    (``control.agent_tokens``), ``AgentControlGuard`` and the refusal Inbox item share.
    """
    from trueppm_api.apps.projects.models import SCOPE_MCP_READ, is_agent_token

    if not is_agent_token(auth):
        return False
    return auth.owner_id is not None and SCOPE_MCP_READ in (auth.scopes or [])


def level_rank(level: str) -> int:
    """Ordinal of ``level`` on the ladder; an unknown value ranks as ``none``."""
    return _RANK.get(level, 0)


def grant_of(token: ApiToken) -> dict[str, str]:
    """Return the token's stored grant, normalized to one known level per area."""
    stored = token.agent_scope if isinstance(token.agent_scope, dict) else None
    if stored is None:
        return dict(DEFAULT_GRANT)
    grant: dict[str, str] = {}
    for area in AGENT_AREAS:
        level = stored.get(area)
        grant[area] = level if isinstance(level, str) and level in _RANK else LEVEL_NONE
    return grant


def principal_ceiling(user: Any) -> dict[str, str]:
    """The highest level the principal could grant per area, from their live roles.

    ``read`` needs only an active account (the views' own RBAC narrows each read to
    the principal's projects). ``propose`` needs a live project role at or above the
    area's floor on at least one live project. ``write`` is never in the ceiling in 0.5.

    This ceiling is workspace-wide (the principal's *highest* role on any project), which
    is enough to cap an edit. It is not enough to authorize a dry run: when plan mode
    (#1813) starts consuming ``propose``, it must intersect the grant with the
    principal's role on the *project the dry run targets*, so an Admin on project A
    cannot preview Admin-only changes on project B where they are a Member (ADR-1522,
    Decision 5).
    """
    if user is None or not getattr(user, "is_active", False):
        return dict.fromkeys(AGENT_AREAS, LEVEL_NONE)

    from django.db.models import Max

    from trueppm_api.apps.access.models import ProjectMembership

    top = ProjectMembership.objects.filter(
        user=user, is_deleted=False, project__is_deleted=False
    ).aggregate(top=Max("role"))["top"]
    top_role = int(top) if top is not None else 0
    return {
        area: LEVEL_PROPOSE if top_role >= _PROPOSE_FLOOR[area] else LEVEL_READ
        for area in AGENT_AREAS
    }


def principal_ceilings(users: list[Any]) -> dict[Any, dict[str, str]]:
    """:func:`principal_ceiling` for many principals in one query (list endpoints)."""
    from django.db.models import Max

    from trueppm_api.apps.access.models import ProjectMembership

    active = [u for u in users if u is not None and getattr(u, "is_active", False)]
    tops = dict(
        ProjectMembership.objects.filter(
            user__in=active, is_deleted=False, project__is_deleted=False
        )
        .values("user_id")
        .annotate(top=Max("role"))
        .values_list("user_id", "top")
    )
    out: dict[Any, dict[str, str]] = {}
    for user in users:
        if user is None:
            continue
        if not getattr(user, "is_active", False):
            out[user.pk] = dict.fromkeys(AGENT_AREAS, LEVEL_NONE)
            continue
        top_role = int(tops.get(user.pk) or 0)
        out[user.pk] = {
            area: LEVEL_PROPOSE if top_role >= _PROPOSE_FLOOR[area] else LEVEL_READ
            for area in AGENT_AREAS
        }
    return out


def intersect(grant: dict[str, str], ceiling: dict[str, str]) -> dict[str, str]:
    """Per area, the lower of the two levels."""
    return {
        area: min(grant.get(area, LEVEL_NONE), ceiling.get(area, LEVEL_NONE), key=level_rank)
        for area in AGENT_AREAS
    }


def effective_scope(token: ApiToken) -> dict[str, str]:
    """The grant intersected with the principal's permissions *now* (never cached)."""
    return intersect(grant_of(token), principal_ceiling(token.owner))


def can_read_area(token: ApiToken, area: str) -> bool:
    """Whether the agent's effective scope includes ``read`` on ``area`` for this call.

    The read slice of :func:`effective_scope` without its membership query: the
    principal's read ceiling is "account active", and the view's own RBAC (the token
    acts as its owner) narrows the read to the principal's current projects.
    """
    owner = token.owner
    if owner is None or not owner.is_active:
        return False
    return level_rank(grant_of(token)[area]) >= level_rank(LEVEL_READ)


def _declared_areas(value: object) -> tuple[str, ...] | None:
    """``value`` as a tuple of known areas, or ``None`` when it names an unknown one.

    A string is one area; a tuple or list is several and must be non-empty. Anything
    else, or any unknown area in it, is invalid: a typo must never fall through to a
    narrower default (``("schedule", "baseline")`` reading as ``("schedule",)``).
    """
    if isinstance(value, str):
        areas: tuple[object, ...] = (value,)
    elif isinstance(value, (tuple, list)):
        areas = tuple(value)
    else:
        return None
    if not areas or not all(isinstance(a, str) and a in AGENT_AREAS for a in areas):
        return None
    return tuple(str(a) for a in areas)


def areas_for_view(view: Any) -> tuple[str, ...] | None:
    """The scope areas a view's reads fall in, or ``None`` when it reads no project data.

    A controlled agent needs ``read`` on **every** returned area. Most views resolve to
    one. A viewset may map individual actions with ``agent_action_areas`` to one area
    (``ProjectViewSet``'s utilization and resource actions are resource reads on a
    project route) or to several, :data:`ALL_AREAS` for the project and program exports,
    whose single response carries resources, dependencies, baselines and task
    assignments together: refusing a ``resources=none`` agent the resource endpoints
    while serving the same rows in an export would make the toggle a suggestion. A view
    may also declare ``agent_area`` (one area, or a tuple of them). Otherwise a view
    declaring ``McpScope.NO_PROJECT_DATA`` (the identity echo, the calendar library) has
    no area; anything else resolves through its queryset model, defaulting to
    ``schedule``.

    A declaration naming an unknown area fails **closed** to :data:`ALL_AREAS`.
    :func:`validate_view_declarations` already refuses one when an MCP-readable view
    class is defined, so this is the backstop for a class that bypasses it.
    """
    by_action = getattr(view, "agent_action_areas", None)
    action = getattr(view, "action", None)
    if isinstance(by_action, dict) and action in by_action:
        return _declared_areas(by_action[action]) or ALL_AREAS
    declared = getattr(view, "agent_area", None)
    if declared is not None:
        return _declared_areas(declared) or ALL_AREAS
    if str(getattr(view, "mcp_scope", "") or "") == "none":
        return None
    queryset = getattr(view, "queryset", None)
    model = getattr(queryset, "model", None)
    if model is not None and model.__name__ in _MODEL_AREA:
        return (_MODEL_AREA[model.__name__],)
    return ("schedule",)


_PATH_TOKEN = re.compile(r"\{[^}]*\}|[^.{}]+")


def _path_tokens(path: str) -> list[str]:
    tokens = _PATH_TOKEN.findall(path)
    if not tokens or ".".join(tokens) != path:
        raise ValueError(f"malformed agent_strips path: {path!r}")
    return tokens


def validate_view_declarations(cls: type) -> None:
    """Refuse a view class whose ``agent_area``/``agent_action_areas``/``agent_strips``
    names an unknown area or a malformed path (called when the class is defined).

    Raises:
        ImproperlyConfigured: on the first invalid declaration.
    """
    from django.core.exceptions import ImproperlyConfigured

    name = cls.__name__
    declared = cls.__dict__.get("agent_area")
    if declared is not None and _declared_areas(declared) is None:
        raise ImproperlyConfigured(f"{name}.agent_area names an unknown area: {declared!r}")
    for action, mapped in (cls.__dict__.get("agent_action_areas") or {}).items():
        if _declared_areas(mapped) is None:
            raise ImproperlyConfigured(
                f"{name}.agent_action_areas[{action!r}] names an unknown area: {mapped!r}"
            )
    for action, by_area in (cls.__dict__.get("agent_strips") or {}).items():
        if not by_area:
            raise ImproperlyConfigured(f"{name}.agent_strips[{action!r}] is empty")
        for area, paths in by_area.items():
            if area not in AGENT_AREAS or area == "schedule":
                raise ImproperlyConfigured(
                    f"{name}.agent_strips[{action!r}] names a non-strippable area: {area!r}"
                )
            if not paths or isinstance(paths, str):
                raise ImproperlyConfigured(
                    f"{name}.agent_strips[{action!r}][{area!r}] must be a non-empty tuple"
                )
            for path in paths:
                try:
                    _path_tokens(path)
                except (TypeError, ValueError) as exc:
                    raise ImproperlyConfigured(f"{name}.agent_strips: {exc}") from exc


def _walk(node: Any, tokens: list[str]) -> list[tuple[dict[str, Any], str]]:
    """Every ``(parent dict, key)`` the path reaches in ``node`` (keys that exist)."""
    if not tokens:
        return []
    head, rest = tokens[0], tokens[1:]
    if not isinstance(node, dict):
        return []
    if head.startswith("{"):
        keys = [k for k in node if isinstance(k, str) and fnmatch.fnmatchcase(k, head[1:-1])]
    else:
        list_item = head.endswith("[]")
        key = head[:-2] if list_item else head
        if key not in node:
            return []
        if list_item:
            items = node[key] if isinstance(node[key], list) else []
            out: list[tuple[dict[str, Any], str]] = []
            for item in items:
                out.extend(_walk(item, rest))
            return out
        keys = [key]
    if not rest:
        return [(node, k) for k in keys]
    found: list[tuple[dict[str, Any], str]] = []
    for k in keys:
        found.extend(_walk(node[k], rest))
    return found


def find_paths(data: Any, path: str) -> list[tuple[dict[str, Any], str]]:
    """Where ``path`` (``agent_strips`` syntax) is present in ``data``.

    A ``name[]`` token must be followed by more path: it walks into each list item.
    """
    return _walk(data, _path_tokens(path))


def strip_paths(data: Any, paths: tuple[str, ...]) -> Any:
    """Drop every key ``paths`` reaches in ``data``, in place, and return ``data``."""
    for path in paths:
        for parent, key in find_paths(data, path):
            parent.pop(key, None)
    return data


def apply_agent_strips(data: Any, request: Any, strips: dict[str, tuple[str, ...]]) -> Any:
    """Drop each area's declared paths from ``data`` for an agent without that area.

    ``strips`` is one action's entry of a view's ``agent_strips``. Keys are dropped, not
    nulled, so a withheld value is never mistaken for "no data". A person, or a token
    the capability scope does not govern, is never affected.
    """
    for area, paths in strips.items():
        if agent_lacks_read(request, area):
            strip_paths(data, paths)
    return data


def first_unreadable_area(token: ApiToken, areas: tuple[str, ...]) -> str | None:
    """The first of ``areas`` the agent cannot read, or ``None`` when it reads them all."""
    return next((area for area in areas if not can_read_area(token, area)), None)


def agent_lacks_read(request: Any, area: str) -> bool:
    """Whether ``request`` is a controlled agent whose scope excludes reading ``area``.

    For field-level withholding inside a view that is itself in another area (the
    resource fields on a task read). Always ``False`` for a person or any token the
    capability scope does not govern.
    """
    token = getattr(request, "auth", None) if request is not None else None
    return is_controlled_agent(token) and not can_read_area(token, area)


def strip_resource_task_fields(data: dict[str, Any], request: Any) -> dict[str, Any]:
    """Drop :data:`RESOURCE_TASK_FIELDS` from a task payload for an agent without them."""
    if agent_lacks_read(request, "resources"):
        for field in RESOURCE_TASK_FIELDS:
            data.pop(field, None)
    return data


def strip_dependency_task_fields(data: dict[str, Any], request: Any) -> dict[str, Any]:
    """Drop :data:`DEPENDENCY_TASK_FIELDS` from a task payload for an agent without them."""
    if agent_lacks_read(request, "dependencies"):
        for field in DEPENDENCY_TASK_FIELDS:
            data.pop(field, None)
    return data


def strip_baseline_task_fields(data: dict[str, Any], request: Any) -> dict[str, Any]:
    """Drop :data:`BASELINE_TASK_FIELDS` from a task payload for an agent without them."""
    if agent_lacks_read(request, "baselines"):
        for field in BASELINE_TASK_FIELDS:
            data.pop(field, None)
    return data


class ScopeGrantError(ValueError):
    """A requested grant is malformed, above the principal, or not grantable yet."""

    def __init__(self, message: str, *, code: str) -> None:
        super().__init__(message)
        self.code = code


def validate_grant(
    requested: object, principal: Any, current: dict[str, str] | None = None
) -> dict[str, str]:
    """Validate a requested grant and return it normalized over every area.

    Areas left out keep no implicit level: the caller merges the request over the
    current grant before calling this, so a missing key here means ``none``.

    ``current`` is the stored grant being edited. Only an area the request **raises**
    above the principal's ceiling is refused: after the principal is demoted, the
    stored grant can sit above the ceiling (the effective scope is capped per call
    anyway), and refusing every edit then would block the person from narrowing the
    agent, which is the edit a demotion calls for. An area kept at, or lowered from, a
    stored level above the ceiling is accepted as is.

    Raises:
        ScopeGrantError: ``code="invalid_scope"`` for an unknown area or level,
            ``code="write_not_grantable"`` for any ``write`` (the 0.6 path), and
            ``code="above_principal"`` when a level exceeds the principal's ceiling.
    """
    if not isinstance(requested, dict):
        raise ScopeGrantError("scope must be an object of area → level.", code="invalid_scope")
    unknown = sorted(str(k) for k in requested if k not in AGENT_AREAS)
    if unknown:
        raise ScopeGrantError(f"Unknown scope area: {', '.join(unknown)}.", code="invalid_scope")
    grant: dict[str, str] = {}
    for area in AGENT_AREAS:
        level = requested.get(area, LEVEL_NONE)
        if not isinstance(level, str) or level not in _RANK:
            raise ScopeGrantError(
                f"Unknown level for {area}: expected one of {', '.join(AGENT_LEVELS)}.",
                code="invalid_scope",
            )
        if level == LEVEL_WRITE:
            raise ScopeGrantError(
                "Write is not grantable: the committing write path ships in 0.6.",
                code="write_not_grantable",
            )
        grant[area] = level
    ceiling = principal_ceiling(principal)
    over = [
        a
        for a in AGENT_AREAS
        if level_rank(grant[a]) > level_rank(ceiling[a])
        and (current is None or level_rank(grant[a]) > level_rank(current.get(a, LEVEL_NONE)))
    ]
    if over:
        labels = ", ".join(AGENT_AREA_LABELS[a] for a in over)
        raise ScopeGrantError(
            f"An agent cannot be granted more than the person it acts for ({labels}).",
            code="above_principal",
        )
    return grant
