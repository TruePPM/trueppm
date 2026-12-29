"""DRF permission classes and ProjectScopedViewSet mixin for RBAC."""

from __future__ import annotations

import logging
from collections.abc import Callable, Iterable, Mapping
from enum import StrEnum
from typing import TYPE_CHECKING, Any, ClassVar, TypeVar, cast

from django.db.models import QuerySet
from rest_framework import viewsets
from rest_framework.authentication import BaseAuthentication
from rest_framework.exceptions import NotFound, PermissionDenied
from rest_framework.permissions import SAFE_METHODS, BasePermission
from rest_framework.request import Request
from rest_framework.throttling import BaseThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Program, Project

logger = logging.getLogger(__name__)

#: Shared across every project-token authority check below (python:S1192) — the
#: three raise sites are independent guards, not one call site, so the string
#: must stay byte-identical across them rather than collapse to one raise.
TOKEN_PROJECT_AUTHORITY_ERROR = "Token does not authorize this project."

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _get_project_id_from_obj(obj: Any) -> Any | None:
    """Extract the project PK from a model instance.

    Supports direct Project instances as well as any model with a project_id
    or project attribute (Task, Dependency, etc.).

    Uses isinstance to identify Project to avoid false-positives from future
    models that happen to have a 'memberships' attribute (M3 fix).
    """
    # Import here to avoid a module-level circular import (access → projects).
    from trueppm_api.apps.projects.models import Project

    if isinstance(obj, Project):
        return obj.pk
    if hasattr(obj, "project_id"):
        return obj.project_id
    if hasattr(obj, "project"):
        return obj.project_id
    # NOTE (#3414): a `task_id -> task.project_id` hop was added here and then removed,
    # because it was dead on arrival. Every task-scoped model that reaches this helper —
    # TaskResource, AcceptanceCriterion, TaskRecurrenceRule, SprintTaskOutcome,
    # CrossProjectSlipConflict — already exposes a `project_id` **property** that walks
    # the relation itself, so the branch above returns first and the hop never ran.
    # The only models it did reach (RiskTask, PokerSession, TimeEntry, ActiveTimer,
    # TaskActivityEvent, …) are served by views that never route them through an
    # object-level project check, and resolving them would have flipped twelve
    # fail-closed classes from "deny" to "role-based grant" on those rows — a widening,
    # in the middle of a tightening. If a task-scoped model ever does need this, give it
    # a `project_id` property like its siblings rather than widening the resolver.
    #
    # Dependency — look through predecessor__project_id
    if hasattr(obj, "predecessor_id"):
        predecessor = getattr(obj, "predecessor", None)
        if predecessor is not None:
            return predecessor.project_id
        return None
    return None


#: Attribute names the per-request RBAC role caches live under. Read (never written)
#: by the OTel request-span annotator, which sources ``trueppm.user.role`` from them
#: so it costs no extra query — see ``observability/otel/request_attributes.py``.
RBAC_ROLE_CACHE_ATTR = "_rbac_role_cache"
PROGRAM_RBAC_ROLE_CACHE_ATTR = "_program_rbac_role_cache"


def _cache_host(request: Request) -> Any:
    """Return the object a per-request RBAC cache should be stored on.

    The underlying Django ``HttpRequest`` rather than the DRF ``Request`` wrapper.
    Lifetime and per-request identity are identical either way — DRF builds exactly
    one wrapper per ``HttpRequest`` — but only the Django request survives into
    ``process_response``, which is where OTel's Django ``response_hook`` runs and
    where ``trueppm.user.role`` is read from (#2880). Reads through the DRF wrapper
    keep working: DRF's ``Request.__getattr__`` proxies any unknown attribute to
    ``self._request``.
    """
    return getattr(request, "_request", request)


def _membership_role(request: Request, project_id: Any) -> int | None:
    """Return the requesting user's role ordinal for a project, or None if absent.

    Results are cached on the request object to prevent N+1 queries on list
    endpoints where has_object_permission is called once per row (L1 fix).
    The cache is keyed by str(project_id) and lives only for the request lifetime.

    Only active (non-soft-deleted) memberships are considered (M1 fix).

    **A trashed project confers no role (#4577).** Trashing a project soft-deletes
    the project row but deliberately leaves its memberships live — Restore needs
    them to know who the Owner was, and the Trash list shows each member their own
    role — and the child cascade that tombstones tasks, sprints and the rest runs
    asynchronously (or never, while the broker is down). Without the
    ``project__is_deleted`` floor every gate built on this helper went on admitting
    the trashed project's members to read and write its rows for that whole window.
    The one surface that must still see a role on a trashed project, Restore, reads
    it through :func:`_trashed_project_role` instead, so this floor has no exception.
    """
    if not request.user or not request.user.is_authenticated:
        return None

    # Per-request cache, lazily initialised on the underlying Django request.
    host = _cache_host(request)
    cache: dict[str, int | None] | None = getattr(host, RBAC_ROLE_CACHE_ATTR, None)
    if cache is None:
        cache = {}
        setattr(host, RBAC_ROLE_CACHE_ATTR, cache)

    cache_key = str(project_id)
    if cache_key in cache:
        return cache[cache_key]

    try:
        membership = ProjectMembership.objects.get(
            project_id=project_id,
            user=request.user,
            is_deleted=False,  # M1: exclude soft-deleted memberships
            project__is_deleted=False,  # #4577: a trashed project confers no role
        )
        role: int | None = membership.role
    except ProjectMembership.DoesNotExist:
        role = None

    cache[cache_key] = role
    return role


def _trashed_project_role(request: Request, project_id: Any) -> int | None:
    """The caller's role on a **trashed** project, for the Restore gate only (#4577).

    :func:`_membership_role` floors ``project__is_deleted`` so a trashed project
    confers no role on any ordinary surface. Restore is the one action whose whole
    job is to act on a trashed project, and it must still know who its Owner is —
    so it asks here instead. Live projects answer None: this helper must never
    become a second path to a live project's role, or it would be a way around
    every floor ``_membership_role`` applies. Not cached — Restore resolves exactly
    one project per request.
    """
    if not request.user or not request.user.is_authenticated:
        return None
    return (
        ProjectMembership.objects.filter(
            project_id=project_id,
            user=request.user,
            is_deleted=False,
            project__is_deleted=True,
        )
        .values_list("role", flat=True)
        .first()
    )


def _is_product_owner(request: Request, project_id: Any) -> bool:
    """Request-cached ``is_product_owner`` facet check (ADR-0078).

    ``can_user_edit_task`` is evaluated once per task row on list endpoints, and a
    Product Owner grooming a large EPIC/STORY backlog is exactly the persona who
    loads the biggest such list. The underlying ``has_team_facet`` lookup is a DB
    query, so without this cache the PO path would be N queries for N rows. The
    facet is constant per (user, project) for the request, so memoize it on the
    request object the same way ``_membership_role`` caches the role.
    """
    cache: dict[str, bool] | None = getattr(request, "_rbac_po_facet_cache", None)
    if cache is None:
        cache = {}
        request._rbac_po_facet_cache = cache  # type: ignore[attr-defined]

    cache_key = str(project_id)
    if cache_key in cache:
        return cache[cache_key]

    from trueppm_api.apps.teams.services import has_team_facet

    result = bool(has_team_facet(request.user, project_id, "is_product_owner"))
    cache[cache_key] = result
    return result


def is_task_assignee(user: Any, task: Any) -> bool:
    """The one definition of "this task is mine" for task authorization (#2747).

    A task has two independent assignment axes: the ``Task.assignee`` FK and the
    ``TaskResource`` rows whose ``Resource.user`` is the caller. Which one is set
    depends on the code path that wrote the task (the board's Assignees editor
    and the MS Project importer write ``TaskResource``; ``PATCH /tasks/``, retro
    promotion and the seed importer write a bare ``assignee``). Authorization must
    not depend on that history, so *either* axis makes the caller the assignee, and edit and delete
    both read it from here. Reading only one axis would silently lock out every
    person assigned through the other. A ``TaskResource`` on a deactivated
    resource (``is_deleted``) grants nothing: the rows are retained as history, not
    as rights, so authorization fails closed on them.

    Uses the prefetched ``assignments__resource`` cache when the list endpoint
    loaded it, so the per-row ``can_edit``/``can_delete`` serializer fields stay
    query-free; otherwise a single ``EXISTS``.
    """
    user_id = getattr(user, "pk", None)
    if user_id is None:
        return False
    assignee_id = getattr(task, "assignee_id", None)
    if assignee_id is not None and assignee_id == user_id:
        return True
    prefetched = getattr(task, "_prefetched_objects_cache", {}).get("assignments")
    if prefetched is not None:
        # Re-check is_deleted here: a caller may have prefetched the unfiltered or
        # the ``.active()`` set, and both paths must reach the same verdict.
        return any(a.resource.user_id == user_id and not a.resource.is_deleted for a in prefetched)
    return bool(
        task.assignments.filter(resource__user_id=user_id, resource__is_deleted=False).exists()
    )


def can_user_edit_task(request: Request, task: Any, *, method: str = "PATCH") -> bool:
    """Authoritative "may this user write this task" predicate (ADR-0133).

    This is the single source of truth for task-edit permission. It backs BOTH
    enforcement (``IsProjectMemberWriteOrOwn.has_object_permission``) and the
    declarative ``TaskSerializer.can_edit`` / ``can_delete`` fields, so the
    contract the client gates off can never drift from the contract the server
    enforces. There is one rule; it is called twice.

    ``method`` is the would-be write verb: ``"DELETE"`` excludes the Product
    Owner facet branch (a PO may groom — edit — EPIC/STORY items, but removing
    another member's story stays an Admin/assignee act), so ``can_edit`` and
    ``can_delete`` legitimately differ for a PO.

    Fails closed: any unresolved context (no auth, no membership) yields
    ``False`` — never an exception, never an over-permissive ``True``.
    """
    if not (request.user and request.user.is_authenticated):
        return False

    project_id = getattr(task, "project_id", None)
    if project_id is None:
        return False

    role = _membership_role(request, project_id)
    if role is None:
        return False

    # Project Manager (Role.ADMIN) and Project Admin (Role.OWNER): full write on any task.
    if role >= Role.ADMIN:
        return True

    # Product Owner facet (ADR-0078 / #1095): edits EPIC/STORY work items below
    # Admin and regardless of assignment — but never DELETE (see docstring). The
    # facet lookup is request-cached so a PO grooming a large backlog stays O(1).
    if method != "DELETE":
        from trueppm_api.apps.projects.models import TaskType

        if getattr(task, "type", None) in (
            TaskType.EPIC,
            TaskType.STORY,
        ) and _is_product_owner(request, project_id):
            return True

    # Bands, not identities (ADR-0072), read the way ``role_can_author_plan`` reads
    # them (ADR-0773 §2), so an Enterprise custom role gets the verdict of its band
    # instead of falling through to ``False`` (#2748).
    #
    # Resource-management band (Role.SCHEDULER .. below Role.ADMIN): cannot edit
    # task content (only resource assignment).
    if Role.SCHEDULER <= role < Role.ADMIN:
        return False

    # Contributor band (Role.MEMBER .. below Role.SCHEDULER): may only edit their own
    # assigned tasks.
    if role >= Role.MEMBER:
        return is_task_assignee(request.user, task)

    # Viewer (Role.VIEWER): no writes.
    return False


def can_user_author_plan(request: Request, project: Any) -> bool:
    """Authoritative "may this user author a plan" predicate (ADR-0773 §2).

    Backs BOTH enforcement (:class:`IsProjectPlanAuthor` on the task-authoring
    endpoints) and the declarative ``ProjectSerializer.can_author`` field, so the
    Designer's Read/Author toggle reads the exact rule the server enforces — the
    ADR-0133 "one rule, called twice" pattern.

    The rule is ``role >= Role.MEMBER`` **minus the resource-management band**::

        role >= Role.MEMBER and not (Role.SCHEDULER <= role < Role.ADMIN)

    A plain ``role >= Role.MEMBER`` is wrong here, and the reason is a live defect
    rather than a hypothetical: ``Role.SCHEDULER`` (200) is ordinally *above* Member
    but :func:`can_user_edit_task` refuses it task content outright, while
    :class:`IsProjectMemberWrite` admits it. So a Scheduler can create a task and
    then cannot edit or delete the task they just created. Survivable in a modal —
    one task, one 403 — but in a keyboard-fast row grid it is a trap: the rows
    commit and every subsequent keystroke 403s. Author mode is therefore an explicit
    deny for the whole band, not an emergent property of a ``>=`` comparison.

    The band-range form (``Role.SCHEDULER <= role < Role.ADMIN``) rather than
    ``role == Role.SCHEDULER`` is required by ADR-0072's band contract: an
    Enterprise custom role registered in the 201-299 resource-management band
    inherits the same exclusion, instead of silently gaining authoring rights the
    OSS tier it sits beside does not have.

    This is a *project*-level capability — "may this user enter Author mode at all".
    It does not decide which rows they may touch; that stays with
    :func:`can_user_edit_task`, applied per row (ADR-0773 §3).

    Fails closed: unresolved auth, membership, or project yields ``False``.
    """
    if project is None:
        return False
    project_id = getattr(project, "pk", None)
    if project_id is None:
        return False
    return _can_author_plan_for_project_id(request, project_id)


def role_can_author_plan(role: int | None) -> bool:
    """The plan-authoring rule, as a pure function of the role ordinal (ADR-0773 §2).

    The single implementation. :func:`can_user_author_plan` and
    :class:`IsProjectPlanAuthor` resolve a role and call this; the serializer's
    ``can_author`` field calls it against the viewset's ``_my_role`` annotation so a
    project list does not pay a membership query per row. Mirrors the existing
    :func:`can_manage_backlog` ordinal-predicate shape.
    """
    if role is None:
        return False
    if Role.SCHEDULER <= role < Role.ADMIN:
        return False
    return role >= Role.MEMBER


def _can_author_plan_for_project_id(request: Request, project_id: Any) -> bool:
    """Resolve the caller's role on ``project_id`` and apply the authoring rule.

    Split out from :func:`can_user_author_plan` only so the permission class can
    reach it from a URL kwarg without loading a ``Project`` row it does not
    otherwise need.
    """
    if not (request.user and request.user.is_authenticated):
        return False
    if project_id is None:
        return False
    return role_can_author_plan(_membership_role(request, str(project_id)))


def role_can_subscribe_live(role: int | None) -> bool:
    """May this role hold the project's live-update WebSocket? (#4375)

    The single implementation of the socket's role floor. ``ProjectConsumer``
    refuses a connect (close 4003) when this is ``False``, and
    ``ProjectSerializer.can_subscribe_live`` emits the same verdict so the web
    client never opens a socket — and never starts its 30-second fallback poll —
    for a role the consumer would refuse. Before this was shared, the client had
    no way to know the floor and a Viewer's tab reconnected forever.

    Member+ because the socket carries presence (who has the project open) and
    the full board-event stream that Member+ write surfaces are built around;
    read-only roles get the same data from REST on a relaxed poll. A threshold,
    so an Enterprise custom role in a band at or above Member inherits it
    (ADR-0072). Fails closed: ``None`` (no membership) is ``False``.
    """
    return role is not None and role >= Role.MEMBER


def role_shows_planning_detail(role: int | None) -> bool:
    """Does planning detail open by default for this role? (ADR-1766, #2863)

    Planning detail is the vocabulary a person who runs the plan works in: governance
    class, delivery mode, dependency links, baselines, critical-path consequences. For
    Member and below it starts folded away on shared surfaces, so a contributor who came
    to change one field does not meet it first.

    **Not a permission to do anything.** A caller below the floor keeps every capability
    the server grants them; ``ProjectSerializer.shows_planning_detail`` tells a client
    only which way a disclosure starts. The one read that enforces it is the critical
    downstream summary (:class:`IsPlanningDetailReader`), which exists only to feed that
    detail. A threshold, so an Enterprise custom role at or above Scheduler inherits it
    (ADR-0072). ``None`` (no membership) is ``False``.
    """
    return role is not None and role >= Role.SCHEDULER


def role_can_undo_batch_operation(role: int | None) -> bool:
    """May this role reverse a recorded batch write? (ADR-0810, ADR-0773's undo matrix)

    Admin+, which is a **higher floor than the writes it reverses**: paste-many and
    the classification cascade are both ``IsProjectPlanAuthor`` (Member+ minus the
    resource-management band), so a Member can author a batch they may not undo.
    **Whether that asymmetry is right is OPEN — see #3355.** Do not read the floor
    here as settled, and in particular do not justify it with the sentence this
    docstring used to carry ("undoing removes work other collaborators may already be
    building on top of"). All three batch undos partition their snapshot on
    ``server_version`` via ``task_batch_services._partition_touched`` and write back
    only the untouched rows, reporting the rest as ``kept`` — so a row another
    collaborator has changed is left alone by construction and that hazard is
    unreachable. ADR-0880 §4 reached the same conclusion for structural undo (which
    *refuses* rather than skipping) and implements actor-or-Admin on it; ADR-0810
    says only "mirroring template-apply", and template-apply is symmetric
    (apply Admin+ *and* undo Admin+), so the asymmetry here came from copying half
    of a symmetric rule onto writes whose apply floor is Member+.

    What is settled, and is why this is a *shared* predicate rather than an inline
    comparison at each site: the apply endpoint has to tell the client which of the
    two floors the caller cleared, and a client that re-derives the rule drifts from
    it (#3304).

    A threshold, not a band exclusion, so the ADR-0072 band contract applies: an
    Enterprise custom role registered in the 301-399 project-lead band inherits it.
    Contrast :func:`role_can_author_plan`, whose rule genuinely is a band exclusion —
    which is why *that* one could never be a client-side ``>=`` and this one could.

    Fails closed: ``None`` (unresolved auth, or no membership) is ``False``.
    """
    return role is not None and role >= Role.ADMIN


def can_user_undo_batch_operation(request: Request, project_id: Any) -> bool:
    """Resolve the caller's role on ``project_id`` and apply the undo rule.

    Backs the declarative ``can_undo`` field on the classification cascade's own 200
    response, and — since #3357 — ``ProjectSerializer.can_undo_batch_operations``,
    which answers the same question *before* the act so a surface can disclose the
    asymmetry rather than only withhold the Undo afterwards. Enforcement calls
    :func:`role_can_undo_batch_operation` directly (from
    ``batch_operation_views._require_admin``, which already has the role in hand), so
    all of them share the *predicate* rather than this wrapper — the ADR-0133 "one
    rule, called twice" pattern that ``can_author`` follows. Change the predicate, not
    any caller.

    Two honest limits on that guarantee, so nobody reads it as stronger than it is:

    - **The field is a snapshot, enforcement is live.** ``TaskClassificationView``
      carries ``IdempotencyMixin``, which stores the rendered body and replays it on
      a repeated ``Idempotency-Key`` without re-running the view; the request hash
      covers method, path and body, not the caller's role. So a caller demoted after
      a cascade can be replayed a stale ``can_undo: true`` inside the retention
      window. Harmless — the undo endpoint re-derives the role and still refuses —
      but the client's affordance is advisory, never the gate.
    - **One sibling still disagrees about the floor, deliberately.**
      ``csvimport.views._require_project_admin`` and ``template_views``'s ``undo``
      action inlined this same comparison until #3353; both now call
      :func:`role_can_undo_batch_operation`, so every batch-undo enforcement site is a
      caller rather than a copy. ``structural_operation_services`` remains the
      exception and implements *actor-or-Admin* instead, on the argument that the undo
      skips rows touched since. Whether the batch-undo floor should follow it is a real
      open question, not an oversight here; see #3355.
    """
    if not (request.user and request.user.is_authenticated):
        return False
    if project_id is None:
        return False
    return role_can_undo_batch_operation(_membership_role(request, str(project_id)))


def can_user_write_estimates(request: Request, project: Any) -> bool:
    """Authoritative "may this user write three-point estimates" predicate (ADR-0743).

    Backs BOTH enforcement (``TaskSerializer._validate_estimate_write_permitted``)
    and the declarative ``TaskSerializer.can_edit_estimates`` field, so the contract
    the client gates off cannot drift from the one the server enforces — the
    ADR-0133 "one rule, called twice" pattern.

    Only ``EstimationMode.PM_ONLY`` restricts *who* may write. It requires
    ``Role.ADMIN`` (Project Manager) or above:

    - ``Role.SCHEDULER`` is deliberately **not** admitted. It is labelled "Resource
      Manager" and :func:`can_user_edit_task` already refuses it task content
      outright, so admitting it would be unreachable. The ``PM_ONLY`` docstring
      formerly said "Scheduler-role", which is what made the wrong threshold look
      plausible (#2596).
    - The Product Owner facet (ADR-0078) is **not** admitted either. A PO below
      Admin may groom EPIC/STORY items, but writing a PERT duration is a scheduling
      act, not grooming, and ``PM_ONLY`` exists to reserve estimates to the PM.
    - ``>=`` (not ``==``) is required by ADR-0072's band contract: Enterprise custom
      roles registered at 301-399 are meant to inherit the Admin band's
      capabilities, exactly as :func:`can_user_edit_task` already grants them full
      task write.

    ``OPEN`` and ``SUGGEST_APPROVE`` place no role restriction here — under
    ``SUGGEST_APPROVE`` a Contributor write is *permitted* and lands ``pending``,
    withheld from Monte Carlo until approved (``scheduling/services.py``).

    Fails closed: unresolved auth, membership, or project yields ``False``.
    """
    if not (request.user and request.user.is_authenticated):
        return False
    if project is None:
        return False

    from trueppm_api.apps.projects.models import EstimationMode

    # Membership is resolved FIRST, for every mode: the OPEN / SUGGEST_APPROVE
    # branch used to return True without consulting it, so a non-member was told
    # they may write estimates (#4585). Both current callers sit behind task-level
    # membership gates, which is why this was latent rather than exploitable.
    role = _membership_role(request, str(project.pk))
    if role is None:
        return False

    if getattr(project, "estimation_mode", None) != EstimationMode.PM_ONLY:
        return True

    return role >= Role.ADMIN


def can_user_log_time(request: Request, task: Any) -> bool:
    """Authoritative "may this user log time against this task" predicate (ADR-0185 §3).

    The single source of truth for time-log permission — it backs BOTH the
    ``CanLogTime`` permission class (enforcement) and ``TaskSerializer.can_log_time``
    (declaration), so the client's gate can never drift from the server's rule.

    Deliberately diverges from ``can_user_edit_task``: logging time records *where my
    hours went*, so a Team Member may log against **any** task on a project they belong
    to (a meeting, a colleague's task they helped on) — not only their own assigned
    tasks. The entry it gates is owned by the logger (``user`` is server-set to
    ``request.user``), so this is IDOR-safe by construction.

    Rule: ``role >= Role.MEMBER`` on ``task.project``. Viewer (Role.VIEWER) is denied;
    Member, Scheduler, Admin and Owner — and Enterprise custom roles ≥ 100 by the
    band-threshold contract — may log. Fails closed: no auth / no membership / no
    resolvable project yields ``False`` (never an exception, never over-permissive).
    """
    if not (request.user and request.user.is_authenticated):
        return False
    project_id = getattr(task, "project_id", None)
    if project_id is None:
        return False
    role = _membership_role(request, project_id)
    return role is not None and role >= Role.MEMBER


# ---------------------------------------------------------------------------
# Permission classes
# ---------------------------------------------------------------------------


def _mark_policy_refusal(request: Request, constraint: str) -> None:
    """Record why an MCP guard is about to deny, for the response body (#2689).

    The guards keep returning ``False`` rather than raising: they are fail-closed
    by construction and that is not worth trading for a richer body. Marking is
    advisory — an unmarked denial still denies, just with DRF's generic detail,
    which is the pre-existing behavior. The envelope is attached centrally in
    :mod:`trueppm_api.core.exception_handlers`.
    """

    from trueppm_api.apps.agents.models import AgentActionRefusalReason
    from trueppm_api.apps.agents.refusal import mark_refusal

    mark_refusal(request, AgentActionRefusalReason.POLICY, constraint)


def _mark_identity_refusal(request: Request, constraint: str) -> None:
    """As :func:`_mark_policy_refusal`, for a refusal about the credential itself."""

    from trueppm_api.apps.agents.models import AgentActionRefusalReason
    from trueppm_api.apps.agents.refusal import mark_refusal

    mark_refusal(request, AgentActionRefusalReason.IDENTITY, constraint)


#: Detail for the no-live-project refusal. One string for a missing and a trashed id
#: alike, matching the text Django's ``get_object_or_404(Project, ...)`` produces.
_NO_LIVE_PROJECT_DETAIL = "No Project matches the given query."


class ProjectRowState(StrEnum):
    """What a project id names, as far as the permission layer is concerned (#4577)."""

    LIVE = "live"
    #: The row exists but is soft-deleted (in Trash). The resolver refuses it exactly
    #: as it refuses MISSING, and nothing in production branches on the difference
    #: today (Restore finds its row through ``ProjectViewSet._trashed_queryset``, not
    #: through this). It stays a separate value because the two are different facts,
    #: and folding them is what hid the trashed case in the first place.
    TRASHED = "trashed"
    MISSING = "missing"


def _project_row_state(project_pk: Any) -> ProjectRowState:
    """Classify a project id as live, trashed, or missing (#2745, #4577).

    Used to keep an unknown id a **404** rather than a 403. `_membership_role`
    returns None for "no membership" and for "no such project" alike, so a
    permission class enforcing on a resolved kwarg would answer 403 to both — and
    22 endpoints publish a 404 for an unknown project in `docs/api/openapi.json`.
    Turning those into 403s would be an API contract change, made as a side effect
    of an internal permission fix rather than as a decision.

    So when no live project has the id, :func:`_resolve_project_scope` answers the
    404 itself, before any role is consulted.

    **Why the layer answers it, rather than standing down (#4577).** This used to
    filter ``is_deleted=False`` and return a bool, and the resolver stood down on
    False and left the answer to the view's own lookup. That folded "trashed" into
    "unknown": the layer waved a trashed project through on reads and writes, for
    every class, and several view lookups do not floor ``is_deleted`` (#4008), so
    its members kept full access until the async child cascade landed. Standing
    down only for a *missing* id would have closed that, but would leave a missing
    id reaching the view body — which on some routes validates its input or checks
    auth before its lookup (400 / 401) — while a trashed id 404s at the layer: a
    trashed-vs-missing oracle. Refusing both here, with one detail string, makes the
    two indistinguishable on every declared route regardless of what its body does.

    Note what this deliberately does NOT change: an existing project the caller
    cannot see still answers 403 while an unknown id answers 404, so the pair
    remains distinguishable to a prober. That is the behavior on `main` today, it
    is unchanged here, and making it uniform is a separate decision — the two
    conventions already coexist in this codebase (`ProjectViewSet` hides existence
    behind a queryset filter and 404s instead).

    One single-row probe, reading ``is_deleted`` rather than filtering on it, so
    telling the trashed case apart costs no extra query.
    """
    from trueppm_api.apps.projects.models import Project

    is_deleted = Project.objects.filter(pk=project_pk).values_list("is_deleted", flat=True).first()
    if is_deleted is None:
        return ProjectRowState.MISSING
    return ProjectRowState.TRASHED if is_deleted else ProjectRowState.LIVE


#: Default URL kwarg naming the project. A view whose route spells it differently
#: overrides this with :attr:`project_url_kwarg` — see ``_project_pk_from_view``.
DEFAULT_PROJECT_URL_KWARG = "project_pk"


class ScopeResolution(StrEnum):
    """Why a scope lookup did or did not produce an id (#3767).

    A bare ``None`` from the resolvers below used to encode three different
    situations, and every caller had to state one of them as fact — which is
    precisely how fourteen permission classes ended up answering ``True`` to all
    three. Widening the discriminator is what lets the ABSENT case fail closed.
    The third situation — a declared kwarg naming no live project — is no longer a
    state at all: :func:`_resolve_project_scope` answers it with a 404 (#4577).
    """

    #: A project/program id was found. Role resolution proceeds normally.
    RESOLVED = "resolved"
    #: The route names no project/program for this view — a genuinely top-level
    #: route, or one whose scope arrives in the request body. This is the case
    #: that used to fail open and now does not (see :func:`_unresolved_scope_allows`).
    ABSENT = "absent"


#: Attribute a view sets to declare that it resolves project/program scope in its
#: own body, and is therefore allowed to reach that body on an unsafe method that
#: the permission layer cannot scope (#3767). Either a string (the whole view) or a
#: ``{action_or_method: reason}`` mapping when only some of a viewset's actions need
#: it — ``TaskViewSet.create`` does, ``TaskViewSet.partial_update`` does not.
#:
#: It lives ON THE VIEW, not in a list, for the same reason ``archived_write_exempt``
#: does: the reason travels with the code it excuses. The set of views carrying one is
#: pinned by name in ``tests/apps/access/test_route_table_invariants.py`` so adding one
#: is a reviewable diff rather than one more quiet attribute.
SCOPE_IN_BODY_ATTR = "resolves_scope_in_body"


_ViewTarget = TypeVar("_ViewTarget")


def declare_scope_in_body(reason: str) -> Callable[[_ViewTarget], _ViewTarget]:
    """Set :data:`SCOPE_IN_BODY_ATTR` on a view class or an ``@api_view`` function.

    Classes can simply assign the attribute. ``@api_view`` functions cannot: the
    decorator hands back ``WrappedAPIView.as_view()``, a plain function, and the
    generated class is only reachable through its ``cls`` attribute. Applied ABOVE
    ``@api_view`` so it sees that function::

        @declare_scope_in_body("... why ...")
        @api_view(["POST"])
        @permission_classes([IsProjectScheduler])
        def trigger_schedule(request, pk): ...
    """

    def decorate(view: Any) -> Any:
        setattr(getattr(view, "cls", view), SCOPE_IN_BODY_ATTR, reason)
        return view

    return decorate


def _scope_in_body_reason(view: APIView) -> str | None:
    """The stated reason this (view, action) resolves scope in its own body, or None.

    Only a real, non-empty string counts, in both the flat and the mapping form. A
    ``MagicMock`` view synthesizes a truthy non-string for any attribute, and a view
    that set the attribute to a bare ``True`` would be claiming an exemption nobody
    wrote a sentence for — both must read as "no declaration" and therefore deny,
    the same fail-closed reading ``_project_pk_from_view`` already applies to a
    non-string ``project_url_kwarg``.
    """
    declared = getattr(view, SCOPE_IN_BODY_ATTR, None)
    if isinstance(declared, str):
        return declared.strip() or None
    if isinstance(declared, dict):
        # Viewsets key by action; APIViews have no action, so key by lowercased method.
        key = getattr(view, "action", None)
        if not isinstance(key, str):
            key = (getattr(getattr(view, "request", None), "method", "") or "").lower()
        value = declared.get(key)
        if isinstance(value, str):
            return value.strip() or None
    return None


def _object_permission_will_run(view: APIView) -> bool:
    """Whether DRF will reach ``has_object_permission`` for this request.

    True for a ViewSet detail route: ``get_object()`` calls
    ``check_object_permissions`` and every declared class's object check runs on the
    resolved row. That is the same reasoning the route-table invariant already
    encodes as ``ENFORCED_BY_VIEWSET``, kept identical here on purpose so the test
    and the running code cannot disagree about which routes are covered.

    Be honest about its limit: a ``detail=True`` ``@action`` that never calls
    ``get_object()`` is admitted by this and gated by nothing. That is unchanged
    from today rather than introduced here — the fail-open this issue is about is
    the ``detail=False`` half — but it is the residual hole, and it is why this
    returns a narrow "a detail route exists" rather than claiming to prove a check
    ran.
    """
    if not isinstance(view, viewsets.ViewSetMixin):
        return False
    lookup = getattr(view, "lookup_url_kwarg", None) or getattr(view, "lookup_field", "pk")
    if not isinstance(lookup, str):
        return False
    return lookup in (getattr(view, "kwargs", None) or {})


def _unresolved_scope_allows(request: Request, view: APIView, state: ScopeResolution) -> bool:
    """Verdict for a request whose project/program scope did not resolve (#3767).

    This is the single place the family's default lives. It used to be a bare
    ``return True`` repeated in fourteen classes, which made the layer safe only as
    a property of each call site: detail routes are covered by ``get_object()``,
    list routes by ``ProjectScopedViewSet``'s membership-filtered queryset, and the
    remaining ``detail=False`` writes by a hand-written in-body check. Nothing
    stopped a *new* ``detail=False`` write action from silently joining that last
    group without the check — the bug class ``TaskViewSet.delete_untouched_seeded``
    documents in its own docstring.

    Three outcomes, in order. (There used to be a fourth, first: ``UNKNOWN_ID`` —
    a declared kwarg naming no live project — was allowed through so the view
    could 404. The resolver now raises that 404 itself, #4577, so ``state`` only
    ever reaches here as ``ABSENT``; the parameter is kept so the call sites stay
    explicit about why they are here.)

    1. Safe methods — allow. Reads on an unscoped route are narrowed by the
       viewset's membership-filtered queryset and by ``has_object_permission``;
       denying them here would 403 every top-level list in the API.
    2. A ViewSet detail route — allow. ``get_object()`` runs the object check.
    3. Otherwise — **deny**, unless the view declares :data:`SCOPE_IN_BODY_ATTR`
       with a reason. This is the flip: an unsafe write the layer cannot scope is
       refused rather than waved through.
    """
    if request.method in SAFE_METHODS:
        return True
    if _object_permission_will_run(view):
        return True
    return _scope_in_body_reason(view) is not None


def _resolve_project_scope(view: APIView) -> tuple[Any | None, ScopeResolution]:
    """:func:`_project_pk_from_view`, with the reason the id is missing (#3767).

    Same lookup, discriminated return. See :class:`ScopeResolution` for why the
    three cases cannot share one ``None``.

    Raises:
        NotFound: the declared kwarg names no **live** project — missing or trashed
            (#4577). Refused here, before any role is consulted, rather than
            returned as a state: every caller is a permission class, and a project
            that is not live is closed to all of them — Owner included — so there is
            no verdict left for a caller to compute. Raising in the resolver also
            reaches the callers that only want the id (``IsProjectNotArchived``).
            404 rather than 403 because it is what these routes have always
            published for an unknown project (#2745, #3129), what ``ProjectViewSet``
            answers for a trashed one, and one shared answer for both keeps a
            trashed project indistinguishable from a missing one. See
            :func:`_project_row_state`.
    """
    declared = getattr(view, "project_url_kwarg", None)
    kwarg = declared if isinstance(declared, str) else DEFAULT_PROJECT_URL_KWARG
    project_pk = getattr(view, "kwargs", {}).get(kwarg)
    if project_pk is None:
        return None, ScopeResolution.ABSENT
    if isinstance(declared, str):
        state = _project_row_state(project_pk)
        if state is not ProjectRowState.LIVE:
            raise NotFound(_NO_LIVE_PROJECT_DETAIL)
    return project_pk, ScopeResolution.RESOLVED


def _project_pk_from_view(view: APIView) -> Any | None:
    """Extract the project id from a view's URL kwargs.

    Nested routes spell it ``project_pk`` (``/projects/<project_pk>/task-runs/``) and
    resolve with no further ceremony. Routes that spell it differently declare the
    name on the view::

        class ProjectOverviewView(APIView):
            project_url_kwarg = "pk"   # route is projects/<pk>/overview/

    **Why the declaration, rather than also trying ``pk`` (#2745).** ``pk`` names the
    project on ``projects/<pk>/…`` and names something else entirely everywhere else —
    a dependency on ``/dependencies/<pk>/``, a task on ``/tasks/<pk>/``. A blanket
    alias would hand those ids to ``_membership_role``, which would find no membership
    and **deny** every legitimate request on those routes. The failure mode of guessing
    is worse than the fail-open it replaces: a silent no-op becomes a live outage. So
    the kwarg is named by the view that knows, and by nothing else.

    Returns None when the view declares no project kwarg and the route carries none —
    a genuinely top-level route. Callers fall through to per-class handling (e.g.
    ``ProjectViewSet`` retrieves rely on ``ProjectScopedViewSet`` to filter the
    queryset to member projects, and object-level checks run on detail routes).

    **That None is no longer read as "allow" (#3767).** It still cannot tell an
    unresolvable route from an intentionally top-level one — that is a property of
    the URL, not of this function — so the callers now ask
    :func:`_resolve_project_scope` for the *reason* and hand it to
    :func:`_unresolved_scope_allows`, which denies an unsafe method the layer cannot
    scope unless the view declares :data:`SCOPE_IN_BODY_ATTR`. This wrapper is kept
    for the callers that only need the id.

    Only a real string counts as a declaration. ``getattr`` on an object that
    synthesizes attributes (a bare ``MagicMock`` view in a permission test is the
    live example) hands back a truthy non-string, and ``kwargs.get(<that>)`` then
    misses every key and returns None — which every caller used to read as "not
    project-scoped" and fail OPEN. That is #2745's own defect re-entering through
    its fix, so an unusable declaration is treated as no declaration.

    What stops a route from silently rejoining the fail-open set is the route-table
    invariant in ``tests/apps/access/test_route_table_invariants.py`` (#2772, #3767),
    which asserts every project-identifying route enforces membership by *some* path
    and names the ones that do it in the view body.
    """
    return _resolve_project_scope(view)[0]


class IsProjectMember(BasePermission):
    """Allow any project member (Viewer or above) to read; enforce membership on objects.

    Project-nested routes (URL contains ``project_pk``): membership is enforced
    in has_permission so list endpoints are gated before the queryset runs.
    Top-level routes without ``project_pk``: authentication is sufficient at the
    permission layer; per-object membership is enforced in has_object_permission.
    """

    message = "You must be a member of this project."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None:
            return _membership_role(request, project_pk) is not None
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            # Fail closed, like every sibling class (#4581). An object with no
            # project path has no membership to check; granting "authenticated is
            # enough" here would let a viewset added later that lists this class on a
            # project-less model open its detail routes to every signed-in user.
            # Calendar was the original org-level case; since #3600 it declares its
            # own IsAuthenticated / IsWorkspaceAdminStrict and no longer needs this.
            return False
        return _membership_role(request, project_id) is not None


class IsProjectMemberWrite(BasePermission):
    """Allow Team Member (Role.MEMBER) or above to perform write operations.

    On safe methods falls back to IsProjectMember (Viewer+ may read).
    """

    message = "You need at least Team Member role to modify this project."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None:
            role = _membership_role(request, project_pk)
            if role is None:
                return False
            if request.method in ("GET", "HEAD", "OPTIONS"):
                return True
            return role >= Role.MEMBER
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        role = _membership_role(request, project_id)
        if role is None:
            return False

        safe = request.method in ("GET", "HEAD", "OPTIONS")
        if safe:
            return True
        return role >= Role.MEMBER


class IsProjectPlanAuthor(BasePermission):
    """Declarative wrapper on :func:`can_user_author_plan` (ADR-0773 §(b)).

    Sits *alongside* ``IsProjectMemberWrite`` on the task-authoring endpoints rather
    than replacing it, per ADR-0184's additive doctrine: the permission class is
    defense-in-depth and OpenAPI-visible, while the in-body per-row checks
    (``can_user_edit_task``, ``_require_wbs_restructure_permission``) stay
    authoritative for *which rows* a caller may touch.

    Safe methods fall through to the read gate — Read mode is open to every project
    member including Viewer, so only writes consult the authoring predicate.

    Note this class is currently defense-in-depth rather than the load-bearing gate
    on ``<pk>``-routed ``APIView``s: ``_project_pk_from_view`` reads only
    ``project_pk``, so ``has_permission`` cannot resolve the project on a
    ``projects/<pk>/...`` route and falls through (#2745). The in-body
    ``check_object_permissions(request, project)`` call is what actually enforces
    this today, which is why the authoring views call it explicitly.
    """

    message = "Your role on this project cannot author the plan."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        if request.method in ("GET", "HEAD", "OPTIONS"):
            return True
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is None:
            return _unresolved_scope_allows(request, view, scope)
        return _can_author_plan_for_project_id(request, project_pk)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        if request.method in ("GET", "HEAD", "OPTIONS"):
            return _membership_role(request, project_id) is not None
        return _can_author_plan_for_project_id(request, project_id)


class IsProjectMemberWriteOrOwn(BasePermission):
    """Assignee-scoped write permission for TaskViewSet update/destroy actions.

    Role matrix (issue #11; ordinals per ADR-0072, VIEWER moved to 1 in #2489):
      Viewer (1)             — read only
      Team Member (100)      — edit/delete tasks they are assigned (see is_task_assignee)
      Resource Manager (200) — read only (cannot edit task content, only assign)
      Project Manager (300+) — edit any task

    Safe methods (GET/HEAD/OPTIONS) allow any project member (Viewer+).

    Tasks with no assignee (neither ``Task.assignee`` nor a live resource assignment
    for the caller) may only be edited by Project Manager+; a Team Member cannot
    claim or edit a task that is not theirs.
    """

    message = "You do not have permission to edit this task."

    def has_permission(self, request: Request, view: APIView) -> bool:
        return bool(request.user and request.user.is_authenticated)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        if _membership_role(request, project_id) is None:
            return False

        # Safe methods: any project member may read
        if request.method in ("GET", "HEAD", "OPTIONS"):
            return True

        # Delegate the write decision to the shared predicate (ADR-0133) so the
        # rule the serializer's can_edit/can_delete fields declare is the exact
        # rule enforced here — one rule, called twice, can never drift. The PO
        # facet, Scheduler-read-only, Member-own-only, and Admin+ branches all
        # live in can_user_edit_task now.
        #
        # The task-restore actions (#2078, single and batch) are POSTs but must gate like
        # DELETE — un-deleting is a delete-class act, so the PO grooming facet
        # (which may edit but not delete an EPIC/STORY) must NOT grant restore.
        # Pass DELETE semantics so restore parity with destroy is exact.
        restoring = getattr(view, "action", None) in ("restore", "restore_batch")
        method = "DELETE" if restoring else (request.method or "PATCH")
        return can_user_edit_task(request, obj, method=method)


class CanLogTime(BasePermission):
    """Gate time-entry writes: role >= MEMBER on the task's project (ADR-0185 §3).

    Object-level by design. ``has_permission`` only verifies authentication; the
    authoritative role check is ``has_object_permission``, invoked by the view via
    ``check_object_permissions(task)`` **after** the view has resolved the task against
    a membership-scoped queryset. Doing the role check in ``has_permission`` would 403 a
    cross-project task that must instead 404 (the task is resolved member-scoped, so a
    non-member sees a 404 existence-oracle close, not a 403). A Viewer *is* a member, so
    their task resolves and this object check then yields the 403.

    Read methods only require membership (a Viewer may read their own, possibly empty,
    entries); unsafe methods require Member+ via :func:`can_user_log_time`.
    """

    message = "You need at least Team Member role to log time on this task."

    def has_permission(self, request: Request, view: APIView) -> bool:
        return bool(request.user and request.user.is_authenticated)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        # ``obj`` is the resolved Task (the time entry's subject), or an object with a
        # ``task`` FK. Resolve to the task either way.
        task = obj if obj.__class__.__name__ == "Task" else getattr(obj, "task", None)
        if task is None:
            return False
        if request.method in ("GET", "HEAD", "OPTIONS"):
            project_id = getattr(task, "project_id", None)
            return project_id is not None and _membership_role(request, project_id) is not None
        return can_user_log_time(request, task)


class IsProjectScheduler(BasePermission):
    """Allow Resource Manager (Role.SCHEDULER) or above.

    Used on: dependency creation/edit.
    """

    message = "You need at least Resource Manager role for this action."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None:
            role = _membership_role(request, project_pk)
            return role is not None and role >= Role.SCHEDULER
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        role = _membership_role(request, project_id)
        return role is not None and role >= Role.SCHEDULER


class IsPlanningDetailReader(BasePermission):
    """Allow roles that planning detail opens for by default (ADR-1766).

    For reads that exist only to feed planning detail. Calls the same
    :func:`role_shows_planning_detail` that ``Project.shows_planning_detail`` emits, so a
    client that asks only when that field is true is never refused.
    """

    message = "You need at least Resource Manager role to read planning detail."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None:
            return role_shows_planning_detail(_membership_role(request, project_pk))
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        return project_id is not None and role_shows_planning_detail(
            _membership_role(request, project_id)
        )


class IsProjectAdmin(BasePermission):
    """Allow Project Manager (Role.ADMIN) or above."""

    message = "You need at least Project Manager role for this action."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None:
            role = _membership_role(request, project_pk)
            return role is not None and role >= Role.ADMIN
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        role = _membership_role(request, project_id)
        return role is not None and role >= Role.ADMIN


def can_manage_backlog(role: int | None) -> bool:
    """Whether ``role`` may perform structural product-backlog actions (ADR-0105).

    Structural = auto-rank, scoring-model / auto-rank toggle, epic create/delete,
    priority reorder. Maps to Admin+ today. This is the role half of the gate;
    the facet half lives in :func:`can_manage_backlog_with_facet`. Story-field
    grooming (AC, dor, points, scoring inputs on a story) is NOT gated here — that
    rides the normal Member+ task-write permission so contributors can refine their
    own stories.
    """
    return role is not None and role >= Role.ADMIN


def can_manage_backlog_with_facet(user: Any, project_id: Any, role: int | None) -> bool:
    """Whether ``user`` may perform structural product-backlog actions (ADR-0078/#1095).

    Admin+ OR the Product Owner facet. The PO facet (ADR-0078 two-axis RBAC, #927)
    grants backlog management without requiring an Admin role bump, so a Product
    Owner who is a project Member can still reorder + auto-rank the backlog. The
    facet lookup is imported lazily to avoid an access ↔ teams import cycle
    (teams.permissions already imports from access.permissions).

    The facet arm is a *widening* of the role arm, never a substitute for project
    access: ``has_team_facet`` carries a live-``ProjectMembership`` floor (#3386),
    so a revoked member's residual mirrored ``TeamMembership`` — which the
    create-only ADR-0078 §F mirror leaves behind with its flags intact — cannot
    become their only credential on the branch that runs precisely when ``role``
    is ``None``.
    """
    if can_manage_backlog(role):
        return True
    from trueppm_api.apps.teams.services import has_team_facet

    return has_team_facet(user, project_id, "is_product_owner")


class IsProjectBacklogManager(BasePermission):
    """Gate structural product-backlog actions (ADR-0105).

    Admin+ OR Product Owner facet (ADR-0078/#1095) — see
    :func:`can_manage_backlog_with_facet`.
    """

    message = (
        "You need at least Project Manager role or the Product Owner facet "
        "to manage the product backlog."
    )

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None:
            return can_manage_backlog_with_facet(
                request.user, project_pk, _membership_role(request, project_pk)
            )
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        return can_manage_backlog_with_facet(
            request.user, project_id, _membership_role(request, project_id)
        )


def can_manage_scope_with_facet(user: Any, project_id: Any, role: int | None) -> bool:
    """Whether ``user`` may accept/reject sprint scope injections (ADR-0102 §3, ADR-0123 §3).

    Admin+ OR the Scrum Master / Product Owner facet (ADR-0078, #1140). The PO owns
    sprint scope and the SM facilitates the ceremony, so each facet grants the
    accept/reject gate without an Admin role bump — mirroring how the Product Owner
    facet widens the backlog gate (:func:`can_manage_backlog_with_facet`), but
    honoring **both** facets here because both run the sprint ceremony.

    The facet lookup resolves to a real, non-soft-deleted default-team
    ``TeamMembership`` row **whose user still holds a live ``ProjectMembership``**
    (#3386) — preserving the ADR-0102 §3 back-door close: an org/PMO principal has
    neither an Admin ``ProjectMembership`` nor a team facet and is denied regardless
    of any role ordinal, and a member whose project access was revoked loses the
    facet arm with it rather than keeping a residual mirrored team row as their only
    credential. Imported lazily to avoid the access ↔ teams import cycle.
    """
    if role is not None and role >= Role.ADMIN:
        return True
    from trueppm_api.apps.teams.services import user_facets

    facets = user_facets(user, project_id)
    return facets["is_scrum_master"] or facets["is_product_owner"]


class IsProjectScopeManager(BasePermission):
    """Gate sprint scope-injection accept/reject (ADR-0102 §3, widened by ADR-0123 §3).

    Admin+ OR the Scrum Master / Product Owner facet (ADR-0078, #1140) — see
    :func:`can_manage_scope_with_facet`. The matching service-layer gate
    (``assert_scope_gate_for_project``) re-enforces the same rule so the boundary
    holds even if a view forgets this class.
    """

    message = (
        "You need at least Project Manager role or the Scrum Master / "
        "Product Owner facet to accept or reject sprint scope changes."
    )

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None:
            return can_manage_scope_with_facet(
                request.user, project_pk, _membership_role(request, project_pk)
            )
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        return can_manage_scope_with_facet(
            request.user, project_id, _membership_role(request, project_id)
        )


class IsTaskScopeManager(BasePermission):
    """Scope-manager gate for objects reached through a ``task`` FK (#1351).

    Mirrors :class:`IsProjectScopeManager` (Admin+ OR the Scrum Master / Product
    Owner facet, ADR-0102 §3) but resolves the project through ``obj.task`` rather
    than ``obj.project`` — :func:`_get_project_id_from_obj` cannot follow a ``task``
    hop, so a generic scope-manager class would deny everyone on these objects.
    Used by ``CrossProjectSlipConflictViewSet.acknowledge`` as the permission-layer
    expression of its in-body gate; the in-body check stays for defense-in-depth,
    so the boundary holds even if a view forgets this class. Read methods are not
    this class's concern — it is only attached to the unsafe acknowledge action.
    """

    message = (
        "You need Admin or the Scrum Master / Product Owner facet on this "
        "project to perform this action."
    )

    def has_permission(self, request: Request, view: APIView) -> bool:
        # No project_pk in the top-level slip-conflict route; authorization is an
        # object-level decision resolved once get_object() runs.
        return bool(request.user and request.user.is_authenticated)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        task = getattr(obj, "task", None)
        project_id = getattr(task, "project_id", None)
        if project_id is None:
            return False
        return can_manage_scope_with_facet(
            request.user, project_id, _membership_role(request, project_id)
        )


class IsProjectOwner(BasePermission):
    """Allow only Project Admin (Role.OWNER).

    Used for: ProjectViewSet.destroy (only Project Admin may delete a project).
    """

    message = "Only the Project Admin can perform this action."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None:
            role = _membership_role(request, project_pk)
            return role == Role.OWNER
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        role = _membership_role(request, project_id)
        return role == Role.OWNER


class IsTrashedProjectOwner(BasePermission):
    """Allow only the Owner of a **trashed** project — the Restore gate (#4577).

    :class:`IsProjectOwner` cannot gate Restore any more: it reads the role through
    :func:`_membership_role`, which a trashed project no longer confers. This is the
    same Owner-only rule, read through :func:`_trashed_project_role`, and it answers
    False for a live project so it can never stand in for ``IsProjectOwner`` on one.

    ``has_permission`` admits only a ViewSet detail route — Restore resolves its
    project from ``ProjectViewSet``'s ``<pk>``, which names no ``project_pk``, so the
    real decision is the object check ``restore`` runs on the row it fetched from the
    trashed queryset. Anything else fails closed.
    """

    message = IsProjectOwner.message

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        return _object_permission_will_run(view)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        return _trashed_project_role(request, project_id) == Role.OWNER


# ---------------------------------------------------------------------------
# Program permission helpers (ADR-0070)
# ---------------------------------------------------------------------------


def _program_pk_from_view(view: APIView) -> Any | None:
    """Extract ``program_pk`` from a view's URL kwargs (nested program routes).

    Program-nested routes use ``program_pk`` (e.g. /programs/<program_pk>/members/).
    Top-level program routes use ``pk``; that case is handled by individual
    permission classes that fall through to per-object checks — see
    :func:`_unresolved_scope_allows` for what "fall through" now means on a write.
    """
    return _resolve_program_scope(view)[0]


def _resolve_program_scope(view: APIView) -> tuple[Any | None, ScopeResolution]:
    """:func:`_program_pk_from_view`, with the reason the id is missing (#3767).

    There is no row-state probe here, and that asymmetry with
    :func:`_resolve_project_scope` is deliberate rather than an omission. The
    project resolver 404s an unknown or trashed id because #2745 gave ``<pk>``-routed
    project views a ``project_url_kwarg`` declaration and had to keep their existing
    404 (#3129); no program route declares an alias, so a program id either arrives
    as ``program_pk`` and is checked, or the route names no program at all. A deleted
    program confers no role because :func:`_program_membership_role` ignores
    memberships on a soft-deleted program; the membership rows themselves stay live
    on purpose (offline sync needs them to deliver the program tombstone).
    """
    program_pk = getattr(view, "kwargs", {}).get("program_pk")
    if program_pk is None:
        return None, ScopeResolution.ABSENT
    return program_pk, ScopeResolution.RESOLVED


def _program_membership_role(request: Request, program_id: Any) -> int | None:
    """Return the requesting user's role ordinal for a program, or None if absent.

    Mirrors :func:`_membership_role` for ``ProgramMembership``. Per-request cache
    is keyed separately (``_program_rbac_role_cache``) so program and project
    membership lookups don't collide.
    """
    # Import here to avoid the module-level circular import (access ↔ access).
    from trueppm_api.apps.access.models import ProgramMembership

    if not request.user or not request.user.is_authenticated:
        return None

    host = _cache_host(request)
    cache: dict[str, int | None] | None = getattr(host, PROGRAM_RBAC_ROLE_CACHE_ATTR, None)
    if cache is None:
        cache = {}
        setattr(host, PROGRAM_RBAC_ROLE_CACHE_ATTR, cache)

    cache_key = str(program_id)
    if cache_key in cache:
        return cache[cache_key]

    try:
        # ``program__is_deleted=False``: soft-deleting a program leaves its
        # memberships live (the sync tombstone depends on it), so the program row
        # state is the only thing that stops a former member holding a role on it.
        membership = ProgramMembership.live().get(
            program_id=program_id,
            program__is_deleted=False,
            user=request.user,
        )
        role: int | None = membership.role
    except ProgramMembership.DoesNotExist:
        role = None

    cache[cache_key] = role
    return role


def effective_project_role(request: Request, project_id: Any) -> int | None:
    """Public, request-cached lookup of the caller's role ordinal on a project.

    Thin wrapper over the internal :func:`_membership_role` so callers outside
    this module (e.g. the cross-project dependency consent gate in ADR-0120 D2)
    have a documented surface for "what role does the requester hold on project
    X" without importing a private helper. Returns ``None`` when the user has no
    active membership. Compare against :class:`~trueppm_api.apps.access.models.Role`
    ordinals (``>= Role.SCHEDULER`` for schedule authority).
    """
    return _membership_role(request, project_id)


def effective_project_roles(request: Request, project_ids: Iterable[Any]) -> dict[str, int | None]:
    """:func:`effective_project_role` for several projects, in at most one query.

    Same floors and same per-request cache, so a later single lookup of any of these
    projects is free, and a project already looked up is not read again. Keyed by
    ``str(project_id)``.
    """
    ids = [str(pid) for pid in project_ids]
    if not ids or not request.user or not request.user.is_authenticated:
        return dict.fromkeys(ids)

    host = _cache_host(request)
    cache: dict[str, int | None] | None = getattr(host, RBAC_ROLE_CACHE_ATTR, None)
    if cache is None:
        cache = {}
        setattr(host, RBAC_ROLE_CACHE_ATTR, cache)
    missing = [pid for pid in ids if pid not in cache]
    if missing:
        found = {
            str(project_id): role
            for project_id, role in ProjectMembership.objects.filter(
                project_id__in=missing,
                user=request.user,
                is_deleted=False,
                project__is_deleted=False,
            ).values_list("project_id", "role")
        }
        for pid in missing:
            cache[pid] = found.get(pid)
    return {pid: cache[pid] for pid in ids}


def live_member_project_ids(
    user: Any, project_ids: list[Any], *, min_role: int | None = None
) -> set[Any]:
    """Return the subset of ``project_ids`` on which ``user`` holds live project membership.

    The non-request twin of :func:`_membership_role`, for code that builds project
    content outside a view: the async program export bundle and the program-webhook
    dispatch fan-out (#4310). Project read authority is ``ProjectMembership`` and
    nothing else — a Program Admin's program membership does not reach a member
    project's content, so the program-side grant must not be used here.

    Mirrors ``_membership_role`` exactly: the membership floor is
    :meth:`ProjectMembership.live`. There is no superuser or *implicit*
    workspace-admin bypass: a workspace Admin who is not a member reads nothing.
    But a workspace Admin can confer themselves a ``ProjectMembership`` on any
    project (up to project Admin, never Owner) by adding themselves to a group and
    linking the group to that project (``GroupMemberView`` / ``GroupProjectView``,
    gated only by ``IsWorkspaceAdmin``), so "workspace Admin implies effective
    project Admin everywhere" holds through the group cascade, and this function
    then counts that membership like any other. A ``None``, anonymous, or deactivated user
    yields an empty set — fail closed, never an over-permissive result. The check
    is evaluated on each call, so a membership revoked after a request was made
    stops counting once the work that depends on it actually runs.

    ``min_role`` raises the floor from membership to a role ordinal, for content a
    project itself gates above Viewer (program exports need ``Role.ADMIN``, #5303).
    """
    if not project_ids or user is None or not getattr(user, "is_active", False):
        return set()
    memberships = ProjectMembership.live().filter(
        # #4577: same trashed-project floor as `_membership_role`.
        user=user,
        project_id__in=project_ids,
        project__is_deleted=False,
    )
    if min_role is not None:
        memberships = memberships.filter(role__gte=min_role)
    return set(memberships.values_list("project_id", flat=True))


def effective_program_role(request: Request, program_id: Any) -> int | None:
    """Public, request-cached lookup of the caller's role ordinal on a program.

    Wrapper over :func:`_program_membership_role`. Used by the ADR-0120 minimal
    visibility card / consent gate to grant *read* access to a cross-edge
    counterpart task: a ``ProgramMembership`` holder may read either member
    project's task card even without a direct ``ProjectMembership``.
    """
    return _program_membership_role(request, program_id)


def _get_program_id_from_obj(obj: Any) -> Any | None:
    """Extract a program PK from a model instance for has_object_permission checks.

    Supports direct Program instances and any model with a ``program_id``
    attribute (Project — via the new FK — and ProgramMembership).
    """
    from trueppm_api.apps.projects.models import Program

    if isinstance(obj, Program):
        return obj.pk
    if hasattr(obj, "program_id"):
        return obj.program_id
    if hasattr(obj, "program"):
        return obj.program_id
    return None


WORKSPACE_VISIBILITY_CACHE_ATTR = "_workspace_visibility_eligible"


def workspace_visibility_eligible(request: Request) -> bool:
    """Whether ``WORKSPACE``-visible projects and programs are readable by this caller.

    ADR-1434: ``visibility=WORKSPACE`` opens the project/program *record* (list +
    retrieve) to every workspace member, read-only. "Workspace member" means an
    authenticated user whose workspace membership is ``ACTIVE`` — a user with no
    membership row is an implicit active MEMBER (``workspace_role_for_user``).

    A **guest** is excluded on purpose: the workspace model defines a guest as an
    external collaborator limited to what they are invited to, so letting a guest
    browse every WORKSPACE project would turn "invited to one project" into "can
    enumerate the workspace". A deactivated row is excluded for the obvious reason.

    Cached on the request so a list resolves it once, not once per row.
    """
    user = getattr(request, "user", None)
    if not (user and user.is_authenticated):
        return False
    host = _cache_host(request)
    cached = getattr(host, WORKSPACE_VISIBILITY_CACHE_ATTR, None)
    if cached is not None:
        return bool(cached)
    from trueppm_api.apps.workspace.models import MemberStatus, WorkspaceMembership

    status = (
        WorkspaceMembership.objects.filter(user=user, is_deleted=False)
        .values_list("status", flat=True)
        .first()
    )
    eligible = status is None or status == MemberStatus.ACTIVE
    setattr(host, WORKSPACE_VISIBILITY_CACHE_ATTR, eligible)
    return eligible


def project_record_q(request: Request) -> Any:
    """The projects whose record this caller may read, as one ``Q`` on ``Project``.

    Live membership, plus a non-draft ``WORKSPACE`` project for an eligible workspace
    member (ADR-1434). Project ``list`` and ``retrieve`` filter on this; anything that
    offers a project to open should use it too, so the two cannot disagree. The caller
    must be authenticated.
    """
    from django.db.models import Q

    member_project_ids = ProjectMembership.objects.filter(
        user=cast("Any", request.user), is_deleted=False, project__is_deleted=False
    ).values_list("project_id", flat=True)
    readable = (
        ProjectScopedViewSet._workspace_visible_project_q(member_project_ids)
        if workspace_visibility_eligible(request)
        else Q(pk__in=member_project_ids)
    )
    return readable & Q(is_deleted=False)


def _workspace_visible_read(request: Request, obj: Any) -> bool:
    """A safe-method read of a ``WORKSPACE`` record by an eligible workspace member.

    Grants nothing on an unsafe method, so a non-member can never write a
    WORKSPACE project or program through a gate that uses this (ADR-1434).
    """
    from trueppm_api.apps.projects.models import Visibility

    if request.method not in SAFE_METHODS:
        return False
    if getattr(obj, "visibility", None) != Visibility.WORKSPACE:
        return False
    return workspace_visibility_eligible(request)


class IsProjectMemberOrWorkspaceVisible(IsProjectMember):
    """``IsProjectMember``, widened to a read of a ``WORKSPACE`` project (ADR-1434).

    Used only on ``ProjectViewSet`` ``list`` / ``retrieve`` — the project record.
    Every child route (tasks, board, schedule, the board WebSocket) keeps the plain
    membership gate, so a non-member reads the record and nothing under it.
    """

    def has_permission(self, request: Request, view: APIView) -> bool:
        # Identical to IsProjectMember on purpose: on a project-nested route
        # (``_resolve_project_scope`` finds a project) membership is still required —
        # visibility widens only the top-level record read, decided per object below.
        if not (request.user and request.user.is_authenticated):
            return False
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None:
            return _membership_role(request, project_pk) is not None
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        if super().has_object_permission(request, view, obj):
            return True
        return _workspace_visible_read(request, obj)


class IsProgramMember(BasePermission):
    """Allow any program member (Viewer+) to read; enforce membership on objects.

    Program-nested routes (URL contains ``program_pk``): membership is enforced
    in ``has_permission`` so list endpoints are gated before the queryset runs.
    Top-level routes without ``program_pk`` rely on per-object checks.
    """

    message = "You must be a member of this program."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        program_pk, scope = _resolve_program_scope(view)
        if program_pk is not None:
            return _program_membership_role(request, program_pk) is not None
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        program_id = _get_program_id_from_obj(obj)
        if program_id is None:
            return False
        return _program_membership_role(request, program_id) is not None


class IsProgramMemberOrWorkspaceVisible(IsProgramMember):
    """``IsProgramMember``, widened to a read of a ``WORKSPACE`` program (ADR-1434).

    Used only on ``ProgramViewSet`` ``retrieve``. The program's detail actions that
    read child-project data (schedule, rollup, projects, …) keep ``IsProgramMember``.
    """

    def has_permission(self, request: Request, view: APIView) -> bool:
        # Identical to IsProgramMember on purpose: a program-nested route still
        # requires membership; visibility widens only the record read, per object.
        if not (request.user and request.user.is_authenticated):
            return False
        program_pk, scope = _resolve_program_scope(view)
        if program_pk is not None:
            return _program_membership_role(request, program_pk) is not None
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        if super().has_object_permission(request, view, obj):
            return True
        return _workspace_visible_read(request, obj)


class IsProgramScheduler(BasePermission):
    """Require Scheduler (Role.SCHEDULER) or above on a program — for **reads** as well as writes.

    The program counterpart to ``IsProjectScheduler``. Resource allocation /
    contention data is Scheduler+ even on GET (web-rule 94 / the per-project
    ``resource-allocation`` gate), so unlike ``IsProgramEditor`` this does **not**
    open GET to every member — a Viewer or plain Member is denied 403.
    """

    # "Resource Manager" is the label for ``Role.SCHEDULER`` in both vocabularies;
    # "Scheduler" is the code name and appears on no surface, so a refusal naming
    # it sends the reader looking for a role that does not exist (#3503). Matches
    # ``IsProjectScheduler.message``, which already says Resource Manager.
    message = "You need at least Resource Manager role on this program."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        program_pk, scope = _resolve_program_scope(view)
        if program_pk is not None:
            role = _program_membership_role(request, program_pk)
            return role is not None and role >= Role.SCHEDULER
        # Top-level routes (e.g. /programs/{pk}/…) carry no program_pk kwarg;
        # defer to the per-object check, which get_object() triggers.
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        program_id = _get_program_id_from_obj(obj)
        if program_id is None:
            return False
        role = _program_membership_role(request, program_id)
        return role is not None and role >= Role.SCHEDULER


class IsProgramEditor(BasePermission):
    """Allow Team Member (Role.MEMBER) or above on a program.

    Used for BacklogItem create/edit endpoints (#501) and any other program-
    level write that is not Admin-gated. For #502 the only Editor-gated action
    is project add/remove on the program — that's gated by IsProgramAdmin
    because it changes program membership-adjacent state. Editor is exposed
    here for #501 to reuse.
    """

    message = "You need at least Team Member role on this program."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        program_pk, scope = _resolve_program_scope(view)
        if program_pk is not None:
            role = _program_membership_role(request, program_pk)
            if role is None:
                return False
            if request.method in ("GET", "HEAD", "OPTIONS"):
                return True
            return role >= Role.MEMBER
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        program_id = _get_program_id_from_obj(obj)
        if program_id is None:
            return False
        role = _program_membership_role(request, program_id)
        if role is None:
            return False
        if request.method in ("GET", "HEAD", "OPTIONS"):
            return True
        return role >= Role.MEMBER


class IsProgramAdmin(BasePermission):
    """Allow Program Manager (``Role.ADMIN``, 300) or above on a program.

    Used for: updating program metadata, adding/removing projects from the
    program, managing membership.

    The tier is named in **program** vocabulary because this class only ever
    refuses on a program surface, and a refusal that names a role the surface
    does not offer is unactionable (#3503). It is the same ordinal a project
    calls "Project Manager".
    """

    message = "You need at least Program Manager role on this program."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        program_pk, scope = _resolve_program_scope(view)
        if program_pk is not None:
            role = _program_membership_role(request, program_pk)
            return role is not None and role >= Role.ADMIN
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        program_id = _get_program_id_from_obj(obj)
        if program_id is None:
            return False
        role = _program_membership_role(request, program_id)
        return role is not None and role >= Role.ADMIN


class IsProgramOwner(BasePermission):
    """Allow only Program Admin (``Role.OWNER``, 400). Used for: program delete.

    "Program Admin" is the program label for the ordinal ``OWNER``; "Owner" is
    the code name, not a role a user is shown anywhere (#3503).
    """

    message = "Only the Program Admin can perform this action."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        program_pk, scope = _resolve_program_scope(view)
        if program_pk is not None:
            role = _program_membership_role(request, program_pk)
            return role == Role.OWNER
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        program_id = _get_program_id_from_obj(obj)
        if program_id is None:
            return False
        role = _program_membership_role(request, program_id)
        return role == Role.OWNER


class IsTrashedProgramOwner(BasePermission):
    """Allow only the Program Admin of a **trashed** program — the Restore gate (#2587).

    The program sibling of :class:`IsTrashedProjectOwner`. :class:`IsProgramOwner`
    cannot gate Restore: :func:`_program_membership_role` floors
    ``program__is_deleted`` so a trashed program confers no role. The membership row
    itself survives the delete (``delete_program_cascade`` leaves it live), so this
    reads it directly — and only for a trashed program, so it can never become a
    second path to a live program's role.

    ``has_permission`` admits only a ViewSet detail route; the real decision is the
    object check ``restore`` runs on the row it fetched from the trashed queryset.
    """

    message = IsProgramOwner.message

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        return _object_permission_will_run(view)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        from trueppm_api.apps.access.models import ProgramMembership

        program_id = _get_program_id_from_obj(obj)
        if program_id is None or not request.user or not request.user.is_authenticated:
            return False
        role = (
            ProgramMembership.live()
            .filter(program_id=program_id, user=request.user, program__is_deleted=True)
            .values_list("role", flat=True)
            .first()
        )
        return role == Role.OWNER


def _is_project_archived(request: Request, project_id: Any) -> bool:
    """Per-request cache for ``Project.is_archived`` lookups (#530).

    Mirrors the cache pattern used by :func:`_membership_role` (L1 fix). Nested
    write requests (bulk task update, dependency create-many, etc.) trigger
    has_permission + has_object_permission per object — without a cache the
    archived-state .exists() query would run N+1 times per request.
    """
    from trueppm_api.apps.projects.models import Project

    cache: dict[str, bool] | None = getattr(request, "_project_archive_cache", None)
    if cache is None:
        cache = {}
        request._project_archive_cache = cache  # type: ignore[attr-defined]
    key = str(project_id)
    if key not in cache:
        cache[key] = Project.objects.filter(pk=project_id, is_archived=True).exists()
    return cache[key]


def _is_program_closed(request: Request, program_id: Any) -> bool:
    """Per-request cache for ``Program.is_closed`` lookups (#530)."""
    from trueppm_api.apps.projects.models import Program

    cache: dict[str, bool] | None = getattr(request, "_program_close_cache", None)
    if cache is None:
        cache = {}
        request._program_close_cache = cache  # type: ignore[attr-defined]
    key = str(program_id)
    if key not in cache:
        cache[key] = Program.objects.filter(pk=program_id, is_closed=True).exists()
    return cache[key]


class IsProjectNotArchived(BasePermission):
    """Block writes to projects flagged ``is_archived=True`` (#530).

    Archived projects are hard read-only — every write across tasks, deps,
    members, settings, and nested resources must fail. Reads (SAFE_METHODS)
    always pass; the ``POST /projects/<pk>/unarchive/`` action is the explicit
    exception so an Owner can restore writes without first un-archiving via
    a back-channel.

    Apply alongside the existing role permission (``IsProjectMemberWrite``,
    ``IsProjectAdmin``, etc.) on every write-capable viewset — this class
    enforces lifecycle state, not authority.
    """

    message = "This project is archived and cannot be modified. Unarchive it first."

    # Action names that must bypass the archived check on the PROJECT ROW ITSELF —
    # otherwise an Owner could never unarchive (catch-22), delete, or restore it.
    #
    # **Scoped by viewset class, not by action name alone (#3414).** It used to match
    # the name only, with a comment saying to scope it "before" a second viewset named
    # one of these actions. That moment had already passed: `destroy` is a router-minted
    # action on every ModelViewSet, and by 0.4 twenty project-scoped viewsets carried
    # this class AND exposed `destroy` — tasks, risks, dependencies, comments,
    # attachments, notes, links, labels, phases, baselines, memberships, custom fields,
    # api-tokens, project/task resources, mention groups, sprints, retro items — plus
    # `TaskViewSet.restore`. Every one of those DELETEs answered 204 on an archived
    # project, because the bypass fires in `has_permission` AND `has_object_permission`,
    # so nothing downstream re-checked. The invariant that was supposed to catch this
    # (`test_no_viewset_but_projectviewset_exposes_an_archive_bypass_action`) read the
    # action map off `initkwargs`, where DRF never puts it — it had been asserting over
    # an empty set since the day it was written.
    #
    # `_bypasses_archive_check` therefore requires the view to BE the project viewset.
    # Anything else — a `destroy` on a task, a `restore` on a resource — goes through
    # the archived check like any other write.
    _ARCHIVE_BYPASS_ACTIONS: frozenset[str] = frozenset(
        {"unarchive", "destroy", "archive", "restore"}
    )

    @staticmethod
    def _bypasses_archive_check(view: APIView) -> bool:
        """Is this the project-lifecycle escape hatch, rather than a same-named action?

        Tested against the imported class object, not against ``__name__`` — a future
        ``ProjectViewSet`` in another app cannot inherit the exemption by naming
        collision. ``isinstance`` rather than ``type(view) is``, deliberately: a subclass
        of this viewset still serves ``Project`` rows, which is the only thing the
        exemption is about, and an edition-specific subclass registered against the
        ADR-0030 routing hook would otherwise lose the ability to unarchive.

        Imported inside the function because ``projects.views`` imports this module — a
        module-level import would be a cycle. The action-name test runs first, so the
        import is reached only on the four lifecycle actions, and after the first call
        it is a ``sys.modules`` dict hit.
        """
        if getattr(view, "action", None) not in IsProjectNotArchived._ARCHIVE_BYPASS_ACTIONS:
            return False
        from trueppm_api.apps.projects.views import ProjectViewSet

        return isinstance(view, ProjectViewSet)

    def has_permission(self, request: Request, view: APIView) -> bool:
        if request.method in ("GET", "HEAD", "OPTIONS"):
            return True
        if self._bypasses_archive_check(view):
            return True
        project_pk = _project_pk_from_view(view)
        if project_pk is None:
            # Top-level routes (ProjectViewSet) defer to has_object_permission.
            # DRF does not call has_object_permission on list/create, so a list
            # request never reaches the archived check — that's correct (listing
            # archived projects is read-only) and a create has no project yet.
            return True
        return not _is_project_archived(request, project_pk)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        if request.method in ("GET", "HEAD", "OPTIONS"):
            return True
        if self._bypasses_archive_check(view):
            return True
        from trueppm_api.apps.projects.models import Project

        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            # Fail CLOSED (#3587), matching the other callers of
            # _get_project_id_from_obj (all twelve now fail closed). This class used
            # to `return True` here — the one fail-open shape #2745/#3414/#3570 kept
            # recurring in, because
            # "declare the permission class" reads as a fix in review while this
            # branch quietly waves every unresolvable object through. The route-table
            # invariant (`test_residual_object_hop_resolves_or_never_fires` in
            # `test_route_table_invariants.py`) pins the denominator of routes where
            # this matters: every model that reaches this branch today either
            # resolves (via a direct `project`/`project_id` FK or a `project_id`
            # property) or never actually reaches
            # `has_object_permission` at all (gated at `has_permission` via a URL
            # kwarg, or a function view DRF never calls object permissions on). A
            # model that genuinely cannot resolve a project should not widen
            # `_get_project_id_from_obj` (#3414) — give it a `project_id` property
            # instead, as `TaskAttachment`/`TaskComment`/`TaskSkillRequirement` do.
            return False
        # Direct Project object: read the in-memory flag rather than re-querying.
        if isinstance(obj, Project):
            return not obj.is_archived
        return not _is_project_archived(request, project_id)


def assert_project_not_archived(project: Any) -> None:
    """Refuse a write to an archived project from a service, with no request in hand.

    **Why this exists as well as :class:`IsProjectNotArchived` (#3354).** The archived
    flag is *lifecycle state, not authority* — a property of the plan rather than of the
    caller — so unlike a role check it does not belong exclusively to the view layer.
    ``IsProjectNotArchived`` can only run where DRF runs it: on a request, against a
    project it can resolve from a URL kwarg or the fetched object. Every batch/undo
    service in this family is reachable from a Celery task, a management command or a
    future endpoint that resolves its project from the request *body*, none of which the
    permission class sees. #3354 was exactly that shape: two undo viewsets shipped
    without the class and nothing underneath them noticed, so an Admin could hard-delete
    rows in an archived project through the undo route.

    Raises ``PermissionDenied`` rather than returning a bool so a caller cannot ignore
    it, and reuses ``IsProjectNotArchived.message`` verbatim so the API contract is
    identical whichever layer refuses.

    **Fail-closed on anything it cannot resolve.** A missing or unparseable id raises
    rather than passing. That matters because ``Project.objects.filter(pk=None)``
    compiles to ``id IS NULL``, which matches nothing and would read as "not archived"
    — a silent fail-open in a function whose entire value is being unbypassable — and
    because an unparseable id reaches ``UUIDField.to_python``, which raises Django's
    ``ValidationError``: not something DRF converts, so it surfaces as a 500 instead of
    a refusal (the #2785 class).

    **It always re-reads the flag, and deliberately takes an id rather than a
    ``Project``.** The in-memory short-circuit
    ``IsProjectNotArchived.has_object_permission`` makes just above is safe there
    because DRF fetched that row within the same request; a service can be handed an
    instance of any age, and ``enqueue_template_apply`` takes one by signature, so it
    could not opt out even if its caller wanted to. Reading a stale ``is_archived``
    off a long-lived instance is a fail-open in the one function that must not have
    one. This costs one indexed single-row probe per call and was measured against
    that trade deliberately — do not "optimize" it back into an instance fast path.
    """
    import uuid as _uuid

    from trueppm_api.apps.projects.models import Project

    project_id = project.pk if isinstance(project, Project) else project
    if project_id is None:
        raise PermissionDenied(IsProjectNotArchived.message)
    if not isinstance(project_id, _uuid.UUID):
        try:
            project_id = _uuid.UUID(str(project_id))
        except (ValueError, AttributeError, TypeError) as exc:
            raise PermissionDenied(IsProjectNotArchived.message) from exc
    if Project.objects.filter(pk=project_id, is_archived=True).exists():
        raise PermissionDenied(IsProjectNotArchived.message)


class IsProgramNotClosed(BasePermission):
    """Block writes to programs flagged ``is_closed=True`` (#530).

    Closed programs are read-only at the program shell (memberships, settings,
    ceremonies). Child projects are intentionally not gated by this check —
    they retain their own lifecycle and continue to accept writes.

    The ``POST /programs/<pk>/reopen/`` action bypasses the check; ``destroy``
    also bypasses (an Owner can delete a closed program directly). The bypass is
    scoped to ``ProgramViewSet`` by class, not by action name alone (#4014): every
    ModelViewSet mints a ``destroy``, so a name-only match let backlog items,
    ceremony templates, memberships, mention groups and stakeholders be deleted
    from a closed program.
    """

    message = "This program is closed and cannot be modified. Reopen it first."

    _CLOSE_BYPASS_ACTIONS: frozenset[str] = frozenset(
        {"reopen", "destroy", "close", "remove_sample"}
    )

    @staticmethod
    def _bypasses_close_check(view: APIView) -> bool:
        """Is this the program-lifecycle escape hatch, rather than a same-named action?

        ``isinstance`` (not ``type(view) is``) so an edition-specific subclass of
        ``ProgramViewSet`` keeps the ability to reopen/delete a closed program.
        Imported inside the function because ``projects.program_views`` imports this
        module; the action-name test runs first so the import is reached only on
        the four lifecycle actions.
        """
        if getattr(view, "action", None) not in IsProgramNotClosed._CLOSE_BYPASS_ACTIONS:
            return False
        from trueppm_api.apps.projects.program_views import ProgramViewSet

        return isinstance(view, ProgramViewSet)

    def has_permission(self, request: Request, view: APIView) -> bool:
        if request.method in ("GET", "HEAD", "OPTIONS"):
            return True
        if self._bypasses_close_check(view):
            return True
        program_pk = _program_pk_from_view(view)
        if program_pk is None:
            return True
        return not _is_program_closed(request, program_pk)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        if request.method in ("GET", "HEAD", "OPTIONS"):
            return True
        if self._bypasses_close_check(view):
            return True
        from trueppm_api.apps.projects.models import Program

        program_id = _get_program_id_from_obj(obj)
        if program_id is None:
            # Fail CLOSED (#4498), mirroring #3587's flip of this branch on the
            # project-lifecycle sibling (`IsProjectNotArchived`). This class used to
            # `return True` here — the same undocumented fail-open shape #3587 closed,
            # now recurring on the program side for the same reason: declaring the
            # permission class reads as a fix in review while this branch quietly waves
            # every unresolvable object through. Audited every (route, action) pair
            # where `IsProgramNotClosed` is effective and the view carries no
            # class-level `queryset` (#4498): each one either never actually reaches
            # `has_object_permission` with this class (no explicit object check exists
            # for `create`, which DRF's `CreateModelMixin` never hands an existing
            # object), or calls `check_object_permissions` against an object that
            # already resolves — a direct `Program`, a non-nullable `program`/
            # `program_id` FK, or `WebhookViewSet._scope_object()`'s resolved `Program`.
            # A model that genuinely cannot resolve a program should not widen
            # `_get_program_id_from_obj` — give it a `program_id` property instead, as
            # #3414 established on the project side.
            return False
        if isinstance(obj, Program):
            return not obj.is_closed
        return not _is_program_closed(request, program_id)


def recheck_lifecycle_gate(request: Request, view: APIView, locked: Project | Program) -> None:
    """Refuse a write on a project archived, or a program closed, since the gate ran.

    The permission check reads the row before the write locks it. This asks the same
    permission instance the view declared, on the locked row, so an action the gate
    exempts or never declared stays allowed and the refusal is the same 403.
    """
    from trueppm_api.apps.projects.models import Project

    gate: type[BasePermission]
    # Each verdict is cached on the request, and the cached one is what went stale.
    if isinstance(locked, Project):
        gate = IsProjectNotArchived
        request._project_archive_cache = {str(locked.pk): locked.is_archived}  # type: ignore[attr-defined]
    else:
        gate = IsProgramNotClosed
        request._program_close_cache = {str(locked.pk): locked.is_closed}  # type: ignore[attr-defined]
    for permission in view.get_permissions():
        if isinstance(permission, gate) and not permission.has_object_permission(
            request, view, locked
        ):
            view.permission_denied(request, message=getattr(permission, "message", None))


def is_workspace_operator(user: Any) -> bool:
    """Return True when ``user`` is the install operator — a Django superuser (#3569).

    The single definition behind :class:`IsWorkspaceOperator`. It gates the
    install-global *infrastructure* config — mail transport (ADR-0213 C1), the
    notification transport views, and, as of #4009, the dead-letter queue
    (``FailedTaskViewSet``) and the observability endpoints (System Health,
    Prometheus metrics, retention policy, telemetry export). #4009 moved those two
    surfaces off Django ``is_staff`` (``IsAdminUser``), an undocumented second admin
    axis that ``WorkspaceRole`` never governed, onto this stored principal —
    narrowing the population to superusers, since ``is_staff`` alone no longer
    passes.

    An earlier revision of this branch also routed the resource catalog's email
    exposure and deactivated pool through here. Those moved to
    :func:`~trueppm_api.apps.workspace.permissions.is_workspace_admin` when #3569 was
    re-gated onto the **stored** ``WorkspaceRole.ADMIN``: the defect being fixed is
    that org authority was *self-grantable*, not that it was insufficiently powerful,
    and a stored role answers that while remaining grantable in-app. Superuser stays
    the right floor for set-once infrastructure, which is what is left here.
    """
    return bool(user is not None and getattr(user, "is_authenticated", False) and user.is_superuser)


class IsWorkspaceOperator(BasePermission):
    """Install-operator gate for workspace-global infrastructure config (#712).

    Stricter than the workspace-Admin gate. Some workspace settings — the outbound
    mail transport being the first — govern the *entire installation*, not one
    project. A project's ADMIN role (self-grantable by creating a project)
    would otherwise suffice, which would let a low-trust project admin repoint every outbound
    message (including reset/invite mail) at an attacker relay (ADR-0213 C1).
    Mail-transport writes therefore require the install operator: a Django
    superuser. In OSS there is no separate org-operator entity, so superuser is
    the correct and only such principal; Enterprise may widen this via a
    registered override without changing the OSS baseline.

    **Scope: this gate does NOT cover the resource catalog.** An intermediate
    revision of #3569 routed the catalog's deactivation lifecycle, ``email``
    exposure and the cross-project assignments view here; they were re-gated onto
    :class:`~trueppm_api.apps.workspace.permissions.IsWorkspaceAdminStrict` before
    merge.

    **"Set-once infrastructure only" is stale as of #4009 — corrected here rather
    than silently rewritten.** At #712 the only caller was mail transport, genuinely
    set-once. #4009 added the dead-letter queue and the observability endpoints,
    which are routine *operational* surfaces (an operator requeues/drops dead
    letters and tunes retention regularly, not once) rather than infrastructure
    configured once at install time. The unifying property that actually governs
    which gate a surface takes is not "how often", it is "who is allowed to do
    it at all": mail transport, dead-letter recovery, and observability internals
    all belong to the install operator specifically (traceback/args/kwargs
    disclosure, arbitrary re-enqueue, retention/telemetry config), with no in-app
    delegation path for any of them — unlike
    :class:`~trueppm_api.apps.workspace.permissions.IsWorkspaceAdminStrict` surfaces,
    which a workspace owner can hand out. The live callers of this class
    are the notification transport views, ``FailedTaskViewSet`` (dead-letter
    requeue/drop, #4009), and the observability app's System Health, Prometheus
    metrics, retention policy, and telemetry-export views (#4009).

    The reason that split is the right one, and the rule for choosing next time: the
    defect #3569 fixed was that org authority came from a *self-grantable* project
    role, **not** that it was insufficiently powerful. Any stored principal answers
    that. So pick by how often the work happens, not by how bad it would be —
    deactivating a departed employee is routine and belongs on a role an owner can
    grant in-app (workspace ADMIN); repointing outbound mail is set-once and belongs
    on the install operator, because there is no in-app grant path for a superuser
    and there should not need to be one.

    **One claim above is stale; it is kept because it is load-bearing for why this
    class exists, and corrected here rather than silently rewritten.** "In OSS there
    is no separate org-operator entity" was true for #712 and is false now:
    ``workspace.models.WorkspaceRole`` / ``WorkspaceMembership`` is a **stored**
    workspace tier (MEMBER/ADMIN/OWNER), granted only by an existing workspace admin
    or by SSO provisioning, and therefore not self-grantable. Do not cite this
    docstring as evidence that no stored workspace principal exists — that reading is
    what sent #3569's first pass to superuser.
    A second stale claim: "Enterprise may widen this via a registered override"
    describes no seam that exists — there is no registration hook for this class
    anywhere in the tree. (The since-removed ``IsOrgAdmin`` carried the same false-seam
    claim, recorded under #2609.) Treat the superuser test as the whole story until such a
    seam is actually built.
    """

    message = "Only a workspace operator (superuser) may change this setting."

    def has_permission(self, request: Request, view: APIView) -> bool:
        return is_workspace_operator(request.user)


class CanAssignResource(BasePermission):
    """Allow Resource Manager (Role.SCHEDULER) or above to assign resources to tasks.

    Live, not a stub: gates ``ProjectResourceViewSet`` and ``TaskResourceViewSet`` in
    ``resources/views.py``. Removing it would open resource assignment to any Member.
    """

    message = "You need at least Resource Manager role to assign resources."

    def has_permission(self, request: Request, view: APIView) -> bool:
        if not (request.user and request.user.is_authenticated):
            return False
        # Nested/object routes expose ``project_pk``: enforce the SCHEDULER floor
        # declaratively (mirrors IsProjectScheduler) so the gate is visible to
        # DRF-level audits and OpenAPI security generation. List-level creates
        # carry the project in the request body, which is not resolvable here —
        # ProjectResourceViewSet.perform_create enforces the same floor on that
        # path, and has_object_permission below covers detail mutations.
        project_pk, scope = _resolve_project_scope(view)
        if project_pk is not None and request.method not in ("GET", "HEAD", "OPTIONS"):
            role = _membership_role(request, project_pk)
            return role is not None and role >= Role.SCHEDULER
        return _unresolved_scope_allows(request, view, scope)

    def has_object_permission(self, request: Request, view: APIView, obj: Any) -> bool:
        project_id = _get_project_id_from_obj(obj)
        if project_id is None:
            return False
        role = _membership_role(request, project_id)
        return role is not None and role >= Role.SCHEDULER


class IsTokenForProject(BasePermission):
    """Verify that request.auth (an ApiToken) is authorized for the URL project.

    A project-scoped token (``token.project_id`` set) authorizes writes only to
    its bound project, narrowed by a request-time floor on its minter's
    last recorded role there (#4334) — see below. A program-scoped token
    (``token.program_id`` set) authorizes
    writes to a project within that program only when ALL of the following hold:
      1. the project is a live member of the token's program
         (``projects.filter(pk=...).exists()``),
      2. the token's minter (``token.created_by``) holds a live
         ``ProjectMembership`` on that same project (#4324), and
      3. that live membership's role is Member (``Role.MEMBER``) or above (#4331), and
      4. the minter still holds a live ``ProgramMembership`` on the token's program
         at Member or above (#4584) — removal from, or demotion within, the
         program revokes the token on the next request.

    Before #4324, (1) alone was sufficient: a program-scoped token admitted any
    project in its program regardless of whether the human who minted it could
    ever read or write that project. A Program Admin mints a program-scoped
    token by virtue of program-level authority, which says nothing about
    project-level membership — so that token let its minter write into (and
    flip acceptance criteria on) a sibling project they were never added to, the
    same write-path ProjectMembership bypass #4310 closed on the read side. (2)
    reused the #4310 ``task_search`` predicate: a plain ``ProjectMembership``
    existence check, any role, ``is_deleted=False`` — which closed the "never a
    member at all" gap but left a narrower one open: a Program Admin who holds a
    live but Viewer-only ProjectMembership on the target project (a real member,
    just not write-capable in the UI) could still mint a program token and push
    writes a Viewer can never make through the UI. (3) closes that: writes behind
    this class additionally require the minter's role to clear the same
    ``role >= Role.MEMBER`` floor every other write gate in this module applies
    (e.g. ``can_user_log_time``, ``IsProgramEditor``) — a role high enough to read
    is not high enough to write, by the same contract as every UI-reachable write
    path.

    The membership and role checks both run at REQUEST time, not mint time, so
    revoking — or demoting below Member — the minter's ProjectMembership on a
    project takes an already-minted token's authority over that project away
    immediately — the same "live, not historical" rule #4310 established for
    reads.

    A project-scoped token (bound to exactly one project by its own FK) gets a
    different recheck (#4334) with an **org-asset carve-out**: while the minter
    (``created_by``) is non-null, the class reads the minter's most recent
    ``ProjectMembership`` row on the token's own project *whether or not it is
    soft-deleted* and applies the same ``role >= Role.MEMBER`` floor to that
    row's role. Removal soft-deletes the row and leaves ``role`` intact, so:

      * a live minter demoted to Viewer loses write authority on the very next
        request, same as the program-scoped case above;
      * a minter **removed** from the project while still Member+ keeps a
        working token — the org-asset, survives-off-boarding contract
        ``workspace-settings.md`` documents;
      * a minter demoted below Member and **then** removed (including by
        self-removal, which any member may do) stays refused — removal cannot
        undo a demotion, because the floor reads the last recorded role, not
        merely whether a live row exists;
      * no row at all (inconsistent data) is refused: no record, no authority.

    A minter whose account is **deleted** (``created_by`` goes NULL on
    ``SET_NULL``) is a separate, pre-existing case this class does not decide:
    it has nothing to check and returns True, but the token is still refused
    end-to-end, because ``ProjectApiTokenAuthentication`` resolves
    ``request.user`` to ``AnonymousUser`` and both token views list
    ``IsAuthenticated`` before this class. (A project-scoped token's own
    minter must already hold Admin+ to mint it — enforced by
    ``IsProjectAdmin`` on ``ProjectApiTokenViewSet.create`` — but that is a
    mint-time check only; this recheck is what keeps a later demotion from
    being ignored.)

    Raises AuthenticationFailed (401, not PermissionDenied/403) on mismatch
    so callers cannot enumerate whether the URL project exists — a project_id
    not covered by the token is indistinguishable from a project_id that does
    not exist at all.

    Returns True unconditionally when request.auth is not an ApiToken
    (i.e. JWT/Session requests) so the class is safely composable without
    side-effects on non-token views.

    Used on: TaskSyncView, AcceptanceResultIngestView (token-authenticated
    inbound write endpoints).
    """

    def has_permission(self, request: Request, view: APIView) -> bool:
        import uuid

        from rest_framework.exceptions import AuthenticationFailed

        from trueppm_api.apps.projects.models import ApiToken

        token = request.auth
        if not isinstance(token, ApiToken):
            return True  # Non-token auth path; other classes handle it.

        pk = view.kwargs.get("pk") or view.kwargs.get("project_pk")
        try:
            url_project_id = uuid.UUID(str(pk))
        except (TypeError, ValueError, AttributeError):
            raise AuthenticationFailed("Invalid project id.") from None

        # Project-scoped: direct FK match, plus a minter-role floor on the
        # minter's MOST RECENT ProjectMembership row for this project,
        # deliberately read WITHOUT an ``is_deleted`` filter (#4334).
        if token.project_id is not None:
            from trueppm_api.apps.access.minter_role import last_recorded_project_role

            if token.project_id != url_project_id:
                raise AuthenticationFailed("Token does not belong to this project.")
            minter_id = token.created_by_id
            if minter_id is not None:
                # Why the soft-deleted row is read too: removal is a soft
                # delete that keeps ``role`` intact, so the row still records
                # the minter's last role. Floor THAT role, live or revoked.
                # Reading only live rows (the first #4334 cut) made removal an
                # unconditional pass, so a minter demoted to Viewer could
                # self-remove (DELETE .../members/<own pk>/, allowed to any
                # member) and get the token's write authority back. With the
                # last role floored, a minter removed in good standing
                # (Member+) keeps a working token — the org-asset,
                # survives-off-boarding contract — while a demoted minter
                # stays refused whether or not they are later removed. The
                # unfloored read lives in its own module so the live-floor
                # gate's module allowlist covers only it.
                minter_role = last_recorded_project_role(url_project_id, minter_id)
                # No row at all: minting requires a live Admin+ membership
                # (IsProjectAdmin), and memberships are only hard-deleted by
                # the user CASCADE (which also nulls created_by) or by the
                # seed/reset tooling — so this is inconsistent data. Fail
                # closed: no record of a role is no authority.
                if minter_role is None or minter_role < Role.MEMBER:
                    raise AuthenticationFailed(TOKEN_PROJECT_AUTHORITY_ERROR)
            # created_by NULL (minter's account deleted, SET_NULL): nothing to
            # check here. That token is NOT usable on the write endpoints,
            # though — ProjectApiTokenAuthentication resolves request.user to
            # AnonymousUser and the IsAuthenticated listed before this class
            # refuses it (pre-existing behavior, not part of #4334).
            return True

        # Program-scoped: project must be a member of the token's program.
        # The membership check runs against the live Project.program FK
        # (and not the soft-deleted projects) so a program-scoped token never
        # authorizes writes into a project that has been removed from the
        # program after the token was minted.
        if token.program_id is not None:
            from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership
            from trueppm_api.apps.projects.models import Project

            if not Project.objects.filter(
                pk=url_project_id,
                program_id=token.program_id,
                is_deleted=False,
            ).exists():
                raise AuthenticationFailed(TOKEN_PROJECT_AUTHORITY_ERROR)

            # #4324: program-level authority (being able to mint a program token
            # at all) is not project-level authority. Intersect with the
            # minter's own, LIVE ProjectMembership on this specific project —
            # the same existence predicate #4310 applies to reads — so a
            # Program Admin with no membership on this project cannot use a
            # program-scoped token to write into it, and a membership revoked
            # after mint stops authorizing writes on the very next request.
            # ``created_by`` is SET_NULL on minter deletion; a null minter has
            # no membership to check and is correctly refused here too (in
            # practice IsAuthenticated already blocks that case first, since
            # ProjectApiTokenAuthentication resolves request.user to
            # AnonymousUser when both owner and created_by are null).
            #
            # #4331: existence alone is not enough — it admits a Viewer-only
            # minter, who is a live member but not write-capable in the UI.
            # Fetch the role (rather than ``.exists()``) and additionally
            # require ``role >= Role.MEMBER``, the same write floor
            # ``can_user_log_time``/``IsProgramEditor`` apply elsewhere in this
            # module. This endpoint class only ever guards write actions
            # (TaskSyncView.post, AcceptanceResultIngestView.post — see the
            # class docstring); there is no read path to preserve here, but
            # the check is still written as "refuse below Member", not "require
            # above Viewer", so it reads as a floor on write authority rather
            # than a ban on a specific role.
            minter_id = token.created_by_id
            minter_role = (
                None
                if minter_id is None
                else ProjectMembership.objects.filter(
                    project_id=url_project_id,
                    user_id=minter_id,
                    is_deleted=False,
                )
                .values_list("role", flat=True)
                .first()
            )
            if minter_role is None or minter_role < Role.MEMBER:
                raise AuthenticationFailed(TOKEN_PROJECT_AUTHORITY_ERROR)

            # #4584: the project-level floor above says nothing about the
            # authority the token was minted under. A program token exists
            # because its minter held program-level authority; if that
            # ProgramMembership is removed, or demoted below Member, the token
            # must stop working even where the minter still independently holds
            # Member+ on the project (e.g. a Program Admin dropped from the
            # program but left on a project). Unlike the project-scoped
            # org-asset carve-out (#4334), a program token has no
            # survives-off-boarding contract, so this reads LIVE rows only:
            # removal is a refusal. Member+ (not mere existence) mirrors the
            # project floor so a Viewer-demoted minter is refused too.
            # ``Role`` is shared by ProgramMembership and ProjectMembership.
            program_role = (
                None
                if minter_id is None
                else ProgramMembership.live()
                .filter(
                    program_id=token.program_id,
                    program__is_deleted=False,
                    user_id=minter_id,
                )
                .values_list("role", flat=True)
                .first()
            )
            if program_role is None or program_role < Role.MEMBER:
                raise AuthenticationFailed(TOKEN_PROJECT_AUTHORITY_ERROR)
            return True

        # Defense in depth: the DB CheckConstraint guarantees at least one of
        # project_id / program_id is non-null. If we get here, the row is
        # corrupt; reject the token rather than fail open.
        raise AuthenticationFailed("Token has no scope.")


# ---------------------------------------------------------------------------
# API-token scopes (ADR-0186 §E — read-only MCP slice, issue #601)
# ---------------------------------------------------------------------------


def TokenHasScope(required_scope: str) -> type[BasePermission]:
    """Build a permission requiring an API token to carry ``required_scope``.

    A composable factory so the same rule works in a static ``permission_classes``
    list (``TokenHasScope("mcp:read")``) and inside ``get_permissions()``.

    Semantics:
      * If ``request.auth`` is not one of our API tokens (human JWT/Session
        request), the permission PASSES — scope enforcement only constrains
        token-authenticated callers; RBAC classes still gate the human path.
      * The full scope (``api:full``, or its original name ``legacy:full``) is
        a superset: a token carrying it satisfies any read scope, preserving
        pre-scopes behavior for every backfilled token.
      * When the full scope is itself required, either spelling satisfies it
        (#4388) — both names are compared after normalization.
      * Otherwise the token must list ``required_scope`` explicitly.
    """

    class _TokenHasScope(BasePermission):
        def has_permission(self, request: Request, view: APIView) -> bool:
            from trueppm_api.apps.projects.models import (
                SCOPE_API_FULL,
                ApiToken,
                normalize_token_scopes,
            )

            token = getattr(request, "auth", None)
            if not isinstance(token, ApiToken):
                return True  # Non-token auth path; RBAC classes handle it.

            token_scopes = normalize_token_scopes(token.scopes)
            required = next(iter(normalize_token_scopes([required_scope])))
            if required in token_scopes:
                return True
            # The full scope is the unrestricted superset — it satisfies any read
            # scope. When it is itself required, the membership test above is the
            # whole answer.
            return required != SCOPE_API_FULL and SCOPE_API_FULL in token_scopes

    _TokenHasScope.__name__ = f"TokenHasScope[{required_scope}]"
    _TokenHasScope.__qualname__ = _TokenHasScope.__name__
    return _TokenHasScope


class TokenReadOnlyMethods(BasePermission):
    """Restrict *agent* API-token callers to safe (read-only) HTTP methods.

    Additively mixing token auth onto a ModelViewSet would otherwise expose its
    write actions to an agent token. This class closes that hole: an ``mcp:read``
    token may only issue GET/HEAD/OPTIONS on the views the MCP wraps, which is the
    published product promise for that scope and must not be weakened.

    Scoped to agent tokens, not to *all* tokens (#2877). A ``legacy:full`` personal
    access token is the owner's own credential on the general API surface (#2547),
    not an agent — refusing its writes 403'd every write to Task, Project, Risk,
    Sprint, Label, Program and Backlog while the docs and UI promised "reads and
    writes everything your account can." It passes here and is then governed by
    the view's ordinary RBAC classes against ``request.user = token.owner``, so it
    can never exceed its owner's own session. Human JWT/Session callers pass
    trivially. See :func:`~trueppm_api.apps.projects.models.is_agent_token` for why
    the predicate is "lacks ``legacy:full``" rather than "carries ``mcp:read``".
    """

    def has_permission(self, request: Request, view: APIView) -> bool:
        from trueppm_api.apps.agents.models import RefusalConstraint
        from trueppm_api.apps.projects.models import is_agent_token

        if not is_agent_token(getattr(request, "auth", None)):
            return True
        if request.method in SAFE_METHODS:
            return True
        # A read whose input does not fit a query string (the schedule what-if's move
        # list, ADR-1485 D2) is a POST that writes no domain row and no outbox entry;
        # the standard agent-read audit row (AgentAction) is still written, as for any
        # token read. The flag is read off the view class, so on a ViewSet it would
        # admit every POST action, writes included: only a plain APIView may set it,
        # which test_route_table_invariants pins (one route today). The opt-in is the
        # view's promise, and that view's tests assert the no-write half on both the
        # session and the token path.
        if request.method == "POST" and getattr(view, "token_read_only_post", False) is True:
            return True
        # "I minted a read-only token and pointed my write script at it" is the most
        # likely first-hour integration mistake, and a bare 403 is the least
        # diagnosable answer to it (#2878). capability_scope is disclosable: it
        # describes the caller's own credential, not any resource.
        _mark_policy_refusal(request, RefusalConstraint.CAPABILITY_SCOPE)
        return False


class IsNotTokenAuthenticated(BasePermission):
    """Refuse API-token callers on the credential-management surface (#2878).

    A leaked personal access token must not be able to *extend itself*. Without this
    guard a bearer-only caller reached ``/me/api-tokens/`` through the default
    authentication stack and could ``POST`` fresh siblings up to the 10-token cap,
    ``GET`` the owner's whole token inventory, and ``DELETE`` the owner's legitimate
    tokens to break their automations. Revoking the leaked token was therefore not
    containment — the attacker already held credentials the owner had never seen, and
    ``features/personal-access-tokens.md#revoking-a-token`` promises the opposite.
    GitHub blocks PAT-manages-PAT for the same reason.

    Applied to the whole surface rather than only its writes: the ``GET`` is the
    reconnaissance step (it names every sibling token, its scopes and its expiry),
    and there is no automation story for "my script enumerates my own credentials"
    that justifies leaving it open. Managing credentials requires being present —
    a session or a JWT.

    **What this covers, precisely.** API tokens (personal, project, program) and their
    audit logs, the per-user connected-account credential store, and — since #3551 — the
    SSO provider admin surface (``/workspace/sso/providers/``). The SSO routes are here
    because they mint a durable grant *indirectly*: an admin's leaked token could widen
    ``allowed_email_domains`` and set ``auto_create_members`` with an ADMIN
    ``default_role``, and one SSO login at the widened domain then produces a real
    ADMIN session that revoking the token does not touch.

    Since #2939, it also covers two other routes that mint a durable grant of some
    kind: ``GitAutomationRotateSecretView`` (rotates a project's git-automation
    webhook secret) and the POST branch of ``ProjectShareLinkListCreateView`` (mints
    a public share link). Since #4461, it also covers ``create``/``update``/
    ``partial_update`` on ``WebhookViewSet``/``ProgramWebhookViewSet`` (mints an
    outgoing webhook's signing secret, or repoints its delivery URL / rotates that
    secret). All three grants are also now swept by password reset, off-boarding,
    and ``revoke_api_tokens --user``/``--all-personal``/``--all``
    (``revoke_personal_durable_grants``), closing the gap where a leaked PAT
    belonging to a project Admin could mint one and outlive every revocation
    lever.

    Since #4532, it also covers ``ExternalConnectionView`` (``/me/connections/{source}/``);
    the read-only ``ExternalConnectionSyncView`` (``/sync/``) deliberately stays reachable.

    Since #4462, it also covers ``WebSocketTicketView`` (``POST /ws/ticket/``). A
    minted ticket opens a live socket that the consumer authenticates exactly once,
    at connect — so a ticket minted by a PAT would have no termination path of its
    own once the socket was open, unlike every other grant on this list, which a
    later revocation sweep can still reach.

    Since #4928, it also covers the project and program seed and bundle exports
    (``export``, ``export/jobs``, ``export/jobs/{id}`` and its ``download``): the same
    whole-tree, un-field-gated copy the workspace export hands over (#3847), which a
    revoked token cannot recall. The refusal covers every token kind, personal,
    project-scoped and program-scoped, because this class refuses any ``ApiToken``.
    Narrower exports (risk-register CSV, MSPDI, bug-report export, status-update PDF)
    stay token-readable.

    Since #4803, it also covers the POST branch of
    ``ProjectStatusUpdateListCreateView`` (``/projects/{id}/status-updates/``), with
    an instance ``message`` naming that route's reason (the class message below would
    misdiagnose a post as credential management). A posted status update is
    immutable, shareable history signed as the Project Manager's own call, so no
    token may post one, an agent's included, even one acting for the PM. The history
    reads stay ``mcp:read``-reachable.

    Since #3847, it also covers the membership family, because a grant minted by a
    leaked token outlives the token: workspace invites (create, delete, resend), member
    role change and removal, group membership and group→project grants,
    ``transfer-ownership`` (which hands OWNER away, and is therefore *above* the
    escalation #3551 closed), and the create/update actions of the project and program
    membership viewsets in ``apps/access/views.py``, plus the two ownership hand-offs
    ``POST /projects/{id}/transfer/`` and ``POST /programs/{id}/transfer-sponsorship/``
    (each promotes a member to OWNER). On the views that also serve
    reads (invite and group lists, the membership viewsets) only the unsafe methods are
    refused, so a token can still *read* them. The three workspace export routes
    (``WorkspaceExportView`` create/list, ``WorkspaceExportDetailView``,
    ``WorkspaceExportDownloadView``) are refused outright: a completed export is
    exfiltration that revoking the token cannot undo. A token therefore cannot automate
    a workspace export; that is a deliberate fail-closed ruling, not an oversight.
    The project and program exports are refused too (#4928, see above); the area guard
    (``AgentControlGuard``, #4814) behind them is defense in depth.
    ``destroy`` on the project/program membership viewsets stays token-reachable —
    removing access is the containment direction. ``tests/apps/access/
    token_write_surface.txt`` is the inventory of what remains reachable and this
    docstring is not a second copy of it.

    **The predicate is ``request.auth``, and that is only sound because it runs as a
    permission.** An identity refusal is raised by the *authenticator*, so on that
    path ``request.auth`` is still ``None`` and this class never executes at all —
    DRF has already answered 401 before permissions are consulted. The 401 case is
    therefore covered by the authenticator, not here, and a test suite that only
    exercises live tokens (403) would prove nothing about it. Both paths are pinned
    in ``tests/apps/projects/test_token_management_is_session_only.py``.
    """

    # Phrased for the whole surface, not just the token routes (#3551). It is now also
    # the message an admin sees when a script tries to configure SSO, and "API tokens
    # cannot manage API tokens" would be a confidently wrong diagnosis there.
    message = (
        "API tokens cannot manage credentials, sign-in configuration, memberships or "
        "exports. Sign in to perform this action."
    )

    def has_permission(self, request: Request, view: APIView) -> bool:
        from trueppm_api.apps.agents.models import RefusalConstraint
        from trueppm_api.apps.projects.models import ApiToken

        if not isinstance(getattr(request, "auth", None), ApiToken):
            return True
        # Scope-blind on purpose, unlike the MCP guards (#2877): this is not an agent
        # control. *No* token of any scope may manage credentials, so asking about the
        # scope would only create a way to get the answer wrong.
        _mark_policy_refusal(request, RefusalConstraint.CAPABILITY_SCOPE)
        return False


class IsNotTokenForScopeDecision(IsNotTokenAuthenticated):
    """Refuse ``ApiToken`` callers of any scope on scope accept/reject (ADR-1485 D1).

    Deciding sprint scope (an injection or a commitment slip) is human-only: tokens
    and agents may *cause* PENDING rows and read them, never decide them. ADR-0102
    forbade an auto-accept path but left tokens able to accept; this closes it.

    The refusal is about *what the credential is*, so it is marked ``identity``
    (D10), not the class's default policy mark. A view with the MCP audit mixin
    records it from that mark; a view without it (the flat
    ``scope-changes/{id}/`` routes) gets the ``refused`` row queued here, drained
    after the request transaction so ``set_rollback()`` cannot discard it.
    """

    message = "Accepting or rejecting sprint scope changes requires a person, not an API token."
    #: Read by the OpenAPI schema, so the documented 403 carries this class's reason.
    refuses_as_identity = True
    #: What the queued row says the token went after, on a view without the audit mixin.
    audit_object_type = "SprintScopeChange"
    audit_why = "token cannot decide scope"

    def has_permission(self, request: Request, view: APIView) -> bool:
        # layering-ok: token-refusal audit (ADR-1485 D10), same edge as the MCP mixin
        from trueppm_api.apps.agents.models import RefusalConstraint
        from trueppm_api.apps.projects.models import ApiToken

        token = getattr(request, "auth", None)
        if not isinstance(token, ApiToken):
            return True
        _mark_identity_refusal(request, RefusalConstraint.TOKEN_IDENTITY)
        if not hasattr(view, "_record_mcp_agent_action"):
            _queue_scope_decision_refusal(
                request, view, token, object_type=self.audit_object_type, why=self.audit_why
            )
        return False


class IsNotTokenForTimesheetReview(IsNotTokenForScopeDecision):
    """Refuse ``ApiToken`` callers on timesheet approve/return (ADR-1495 §5).

    Approving or returning someone's time is a person's attestation, the same
    human-only rule as a sprint scope decision: an agent may read the queue through a
    session it was granted, never decide it. Inherits the identity-refusal mark and
    the queued ``refused`` agent-action row, so the refusal is audited and explained.
    """

    message = "Approving or returning a timesheet requires a person, not an API token."


class IsNotTokenForHealthReport(IsNotTokenForScopeDecision):
    """Refuse ``ApiToken`` callers who file a health report or a commitment (ADR-1464).

    ``Project.health`` is a project manager putting their name to a judgment, and the
    commitment is the date they answer for. An agent that could write either could turn
    a project green by moving the line it is measured against, so both take a person.

    Asked of the request body on the project's own create and update, where a token may
    still change every other field its role allows; :class:`ProjectViewSet` applies it
    whole to the reconfirm action. A field that is present is refused even when its
    value is unchanged: a token re-asserting the report is still the token asserting it.
    Inherits the identity mark, so the attempt becomes a ``refused`` agent action that
    outlives the 403's rollback.
    """

    message = (
        "Setting a project's health report or commitment date requires a person, not an API token."
    )
    human_only_fields = frozenset({"health", "health_report_note", "commitment_date"})
    audit_object_type = "Project"
    audit_why = "token cannot set a health report or move a commitment"

    def has_permission(self, request: Request, view: APIView) -> bool:
        from trueppm_api.apps.projects.models import ApiToken

        # The credential first: reading ``request.data`` parses the body, which a
        # person's request must not pay for (or fail on) inside a permission check.
        if not isinstance(getattr(request, "auth", None), ApiToken):
            return True
        if getattr(view, "action", None) in ("create", "update", "partial_update"):
            body = request.data
            if not isinstance(body, Mapping) or not self.human_only_fields.intersection(body):
                return True
        return super().has_permission(request, view)


class IsNotTokenForCommitment(IsNotTokenForHealthReport):
    """Refuse ``ApiToken`` callers who move the date a project's health is measured against.

    The commitment is read from three places (ADR-1464): the active baseline's finish,
    then ``Project.commitment_date``, then ``Program.target_date``. Guarding only the
    middle one left the other two open, and a token that moved a program's target date
    turned a critical project green. So committing a plan, activating a baseline and
    taking a baseline decision refuse a token whole, and a program create or update
    refuses one whose body carries ``target_date``; every other program field stays open.

    A write that is refused only in some states (deleting the active baseline, or
    deleting, archiving or moving a project that holds a commitment) cannot be judged
    from the route, so its handler calls :func:`refuse_token_commitment_move` or one of
    the ``refuse_token_committed_*`` functions.
    """

    message = (
        "Moving the date a project's health is measured against (committing the plan, "
        "changing its active baseline, or changing a program target date) requires a "
        "person, not an API token."
    )
    human_only_fields = frozenset({"target_date"})


class IsNotTokenForCommittedDelete(IsNotTokenForCommitment):
    """The same refusal, worded for a delete that takes a commitment with it (ADR-1464)."""

    message = (
        "Deleting a project that holds a commitment (an active baseline, a commitment "
        "date, or its program's target date) requires a person, not an API token."
    )
    audit_why = "token cannot delete a project that holds a commitment"


class IsNotTokenForCommittedMove(IsNotTokenForCommitment):
    """The same refusal, worded for taking a committed project out of its program (ADR-1464)."""

    message = (
        "Moving a project that holds a commitment (an active baseline, a commitment "
        "date, or its program's target date) out of its program requires a person, not "
        "an API token."
    )
    audit_why = "token cannot move a project that holds a commitment out of its program"


class IsNotTokenForCommittedArchive(IsNotTokenForCommitment):
    """The same refusal, worded for archiving a committed project (ADR-1464)."""

    message = (
        "Archiving a project that holds a commitment (an active baseline, a commitment "
        "date, or its program's target date) requires a person, not an API token."
    )
    audit_why = "token cannot archive a project that holds a commitment"


def refuse_token_commitment_move(request: Request, view: APIView) -> None:
    """Raise the :class:`IsNotTokenForCommitment` refusal if the caller is an API token.

    For a handler that learns only from the row that its write moves a commitment. Skips
    the class's body-field check, which reads the route's action and would let these
    through. A person passes untouched.
    """
    _raise_if_token(IsNotTokenForCommitment(), request, view)


def refuse_token_committed_delete(request: Request, view: APIView, projects: QuerySet[Any]) -> None:
    """Refuse a token about to delete ``projects`` when one of them holds a commitment.

    Without this, a token could trash a critical project and create a replacement that
    is measured against its program's later date, and so reads on track (ADR-1464).
    Call it in the transaction that deletes: it locks the rows it judges, so a
    commitment filed meanwhile cannot slip in between. A person passes untouched and
    costs no query.
    """
    _refuse_token_if_committed(IsNotTokenForCommittedDelete(), request, view, projects)


def refuse_token_committed_move(request: Request, view: APIView, projects: QuerySet[Any]) -> None:
    """Refuse a token about to take ``projects`` out of their program if one is committed.

    The moved project keeps its date and its band, but the program it leaves no longer
    counts it, so the program's worst-child band could read on track with the late
    project gone (ADR-1464). Same locks and same caller duty as
    :func:`refuse_token_committed_delete`.
    """
    _refuse_token_if_committed(IsNotTokenForCommittedMove(), request, view, projects)


def refuse_token_committed_archive(
    request: Request, view: APIView, projects: QuerySet[Any]
) -> None:
    """Refuse a token about to archive ``projects`` when one of them is committed.

    No band changes, but an archived project leaves its members' My Work health list,
    so a critical one would drop out of sight (ADR-1464). Same locks and same caller
    duty as :func:`refuse_token_committed_delete`.
    """
    _refuse_token_if_committed(IsNotTokenForCommittedArchive(), request, view, projects)


def _refuse_token_if_committed(
    guard: IsNotTokenForCommitment, request: Request, view: APIView, projects: QuerySet[Any]
) -> None:
    """Raise ``guard`` when a token's write reaches a committed project, judged locked."""
    from trueppm_api.apps.projects.health_band import projects_hold_commitment
    from trueppm_api.apps.projects.models import ApiToken

    if isinstance(getattr(request, "auth", None), ApiToken) and projects_hold_commitment(
        projects, lock=True
    ):
        _raise_if_token(guard, request, view)


def _raise_if_token(guard: IsNotTokenForCommitment, request: Request, view: APIView) -> None:
    """Raise ``guard``'s refusal for a token caller, skipping its body-field check."""
    if not IsNotTokenForScopeDecision.has_permission(guard, request, view):
        raise PermissionDenied(guard.message)


def refuse_token_capability_change(request: Request, view: APIView) -> bool:
    """Whether a token is trying to change a workspace capability switch (ADR-1460).

    Called by ``WorkspaceSettingsView.patch`` only when the body touches a capability
    field, so a token can still change the workspace's other settings. Returns
    ``True`` when the caller must be refused: any ``ApiToken``, of any scope. A token
    that could turn Agents back on would unlock itself, so the switch needs a person.
    The refusal is marked ``policy``/``capability_scope`` and queues a ``refused``
    agent-action row, like the other human-only decisions.
    """
    # layering-ok: token-refusal audit (ADR-1485 D10), same edge as the MCP mixin
    from trueppm_api.apps.agents.models import RefusalConstraint
    from trueppm_api.apps.projects.models import ApiToken

    token = getattr(request, "auth", None)
    if not isinstance(token, ApiToken):
        return False
    _mark_policy_refusal(request, RefusalConstraint.CAPABILITY_SCOPE)
    _queue_scope_decision_refusal(
        request,
        view,
        token,
        object_type="WorkspaceCapability",
        refusal="policy",
        why="a token cannot change a workspace area switch",
    )
    return True


def _queue_scope_decision_refusal(
    request: Request,
    view: APIView,
    token: Any,
    *,
    object_type: str = "SprintScopeChange",
    refusal: str = "identity",
    why: str = "token cannot decide scope",
) -> None:
    """Queue the ``refused`` agent-action row for a human-only decision a token attempted.

    ``refusal`` picks the taxonomy: ``identity`` (the credential is the problem, the
    ADR-1485 default) or ``policy`` (a workspace policy refuses every token, as the
    capability switch does, ADR-1460).
    """
    # layering-ok: token-refusal audit (ADR-1485 D10), same edge as the MCP mixin
    from trueppm_api.apps.agents.deferred import queue_agent_action

    # layering-ok: token-refusal audit (ADR-1485 D10), same edge as the MCP mixin
    from trueppm_api.apps.agents.models import (
        AgentActionRefusalReason,
        AgentActionVerdict,
        AgentActorKind,
        RefusalConstraint,
    )

    # layering-ok: token-refusal audit (ADR-1485 D10), same edge as the MCP mixin
    from trueppm_api.apps.agents.services import hash_request_payload

    match = getattr(request, "resolver_match", None)
    action = (match.view_name if match is not None else "") or type(view).__name__
    queue_agent_action(
        request,
        actor_kind=AgentActorKind.MCP_TOKEN,
        actor_token=token,
        principal=getattr(token, "owner", None),
        action=action,
        method=request.method or "",
        capability_used="",
        verdict=AgentActionVerdict.REFUSED,
        refusal_reason=(
            AgentActionRefusalReason.POLICY
            if refusal == "policy"
            else AgentActionRefusalReason.IDENTITY
        ),
        refusal_constraint=(
            RefusalConstraint.CAPABILITY_SCOPE
            if refusal == "policy"
            else RefusalConstraint.TOKEN_IDENTITY
        ),
        object_type=object_type,
        object_id=str((getattr(view, "kwargs", {}) or {}).get("pk") or ""),
        project_id=None,
        payload_hash=hash_request_payload(request),
        summary=f"{request.method} {action} — refused ({why})",
        source_ip=_mcp_client_ip(request),
    )


class IsNotFullTokenAuthenticated(IsNotTokenAuthenticated):
    """Refuse API-token callers, except a ``webhooks:manage`` token (#2414, #4461).

    Same durable-grant reasoning as :class:`IsNotTokenAuthenticated`: a webhook's
    signing secret and delivery URL outlive the credential that set them, so a
    *full-access* token (a person's whole account, one leak from a bot) stays
    refused. A ``webhooks:manage`` token is the deliberate exception: it exists so
    automation can register webhooks without holding a full-access credential, it
    authenticates nowhere else (``WebhookManageApiTokenAuthentication``), and it
    still acts under its owner's Admin role. The scope must be held *without* the
    full scope: a row carrying both resolves to full authority and is refused.
    """

    def has_permission(self, request: Request, view: APIView) -> bool:
        from trueppm_api.apps.projects.models import (
            SCOPE_WEBHOOKS_MANAGE,
            ApiToken,
            has_full_scope,
            normalize_token_scopes,
        )

        token = getattr(request, "auth", None)
        if (
            isinstance(token, ApiToken)
            and SCOPE_WEBHOOKS_MANAGE in normalize_token_scopes(token.scopes)
            and not has_full_scope(token.scopes)
        ):
            return True
        return super().has_permission(request, view)


class SessionOnlyWritesMixin:
    """Refuse API-token callers on every unsafe method of a membership-shaped view (#3847).

    A workspace invite, a member role change, a group grant and an ownership transfer
    each mint authority that outlives the credential used to mint it: revoking the
    leaked token, resetting the password, or off-boarding the owner leaves the new
    account, the promoted member or the transferred workspace in place. That is the
    shape ``IsNotTokenAuthenticated`` exists to close, so the writes require a session
    or JWT. Reads stay token-reachable (a script may audit invites and groups); only
    the unsafe methods are refused. Implemented through ``get_permissions`` so one view
    can serve a token-readable GET and a session-only POST.
    """

    def get_permissions(self) -> list[BasePermission]:
        perms: list[BasePermission] = super().get_permissions()  # type: ignore[misc]
        if self.request.method not in SAFE_METHODS:  # type: ignore[attr-defined]
            perms.append(IsNotTokenAuthenticated())
        return perms


class McpInstanceEnabled(BasePermission):
    """Instance-wide MCP kill switch (#2021, ADR-0497).

    When an operator sets ``TRUEPPM_MCP_ENABLED = False`` (env
    ``TRUEPPM_MCP_ENABLED``), every MCP-token read is denied at this single
    chokepoint — even though the token exists and carries ``mcp:read``. It is the
    "no agent access on this instance, period" lever a self-hosting operator
    (Persona 10) reaches for, mirroring the public-board-sharing kill switch
    (ADR-0245) but enforced at the mixin's one guard chokepoint rather than per
    view.

    Agent-scoped and fail-closed. A non-token (human JWT/Session) request PASSES
    unconditionally, so the switch never affects normal user auth on the same
    viewset; an agent token is DENIED (``False`` → 403) whenever the switch
    is off. Placed ahead of the scope checks so a disabled instance short-circuits
    them (only the credential-identity guard ``TokenIsOwnerScoped`` precedes it — see
    ``mcp_token_guards``). A denied read is still recorded as a ``POLICY`` refusal
    by the mixin's existing agent-action audit.

    A ``legacy:full`` personal access token also passes unconditionally (#2877).
    This switch is the operator's "no *agent* access on this instance" lever, and
    ``administration/mcp-server.md`` promises it affects "only agent (MCP token)
    traffic. People are never affected." A ``legacy:full`` PAT is a person's own CI
    script; blanking its reads made that sentence false and did so *silently* — a
    filtered collection returns ``count: 0``, indistinguishable from "no rows", so
    a nightly export wrote an empty file on a 200.
    """

    def has_permission(self, request: Request, view: APIView) -> bool:
        from django.conf import settings

        from trueppm_api.apps.agents.models import RefusalConstraint
        from trueppm_api.apps.projects.models import is_agent_token

        if not is_agent_token(getattr(request, "auth", None)):
            return True  # Human JWT/Session or the owner's own full-access PAT.
        # why: single operator chokepoint. When MCP is disabled instance-wide the
        # token still exists (and may carry mcp:read), but it must not grant agent
        # access. Denying here — before the scope/owner guards — fails closed for
        # the agent path only, leaving human auth on the same viewset untouched.
        if not bool(getattr(settings, "TRUEPPM_MCP_ENABLED", True)):
            _mark_policy_refusal(request, RefusalConstraint.CAPABILITY_SCOPE)
            return False
        return True


class AgentControlGuard(BasePermission):
    """Per-agent pause and capability scope, evaluated on every agent call (#4814).

    Two refusals, both ``policy`` and both decided on the server — the Agents page
    only shows what this guard enforces:

    * **Paused** (``agent_paused``): every call by a paused agent is refused. The
      message is generic on purpose; who paused it is human UI only, because an agent
      may relay what it receives to third parties.
    * **Out of scope** (``capability_scope``): one of the view's areas
      (:func:`~trueppm_api.apps.projects.agent_scope.areas_for_view`; the project and
      program exports need all four) is not readable
      under the agent's *effective* scope — its grant intersected with what its
      principal can do right now. Read per call from the token row the authenticator
      loaded on this request, so there is no cache for a pause, scope edit or revoke
      to outlive.

    Passes for every caller that is not a controlled agent
    (:func:`~trueppm_api.apps.projects.agent_scope.is_controlled_agent`): a person's JWT,
    a ``legacy:full`` personal token (#2877), which is the person's own credential, a
    project/program token, which has no principal to pause it, and a personal token
    without ``mcp:read`` (``webhooks:manage``), which the Agents page does not list and
    so could never pause. The guard binds exactly the set the page shows a control for.
    """

    message = "This agent's call was refused."

    def has_permission(self, request: Request, view: APIView) -> bool:
        from trueppm_api.apps.projects.agent_scope import (
            AGENT_AREA_LABELS,
            AGENT_PAUSED_CONSTRAINT,
            AGENT_PAUSED_MESSAGE,
            AGENT_SCOPE_MESSAGE,
            first_unreadable_area,
            is_controlled_agent,
        )
        from trueppm_api.apps.projects.agent_scope import areas_for_view as _areas_for_view

        token = getattr(request, "auth", None)
        if not is_controlled_agent(token):
            return True
        if token.agent_paused_at is not None:
            self.message = AGENT_PAUSED_MESSAGE
            _mark_policy_refusal(request, AGENT_PAUSED_CONSTRAINT)
            return False
        areas = _areas_for_view(view)
        if areas is None:
            return True
        # An export carries every area in one response, so it needs all of them; the
        # refusal names the first one missing.
        area = first_unreadable_area(token, areas)
        if area is not None:
            self.message = AGENT_SCOPE_MESSAGE.format(area=AGENT_AREA_LABELS[area].lower())
            # The literal is RefusalConstraint.CAPABILITY_SCOPE; spelled out so this
            # guard adds no access -> agents import site (app-layering baseline).
            _mark_policy_refusal(request, "capability_scope")
            return False
        return True


class TokenIsOwnerScoped(BasePermission):
    """Confine the MCP read surface to owner-scoped (personal) API tokens (#1712).

    Confused-deputy / blast-radius guard. A project- or program-scoped token is
    confined to its bound scope on the *write* path by ``IsTokenForProject`` (the
    URL project pk is checked against the token's project/program). That check has
    no analogue on the MCP *read* surface: the collection tools (``list_projects``,
    ``list_programs``, ``list_tasks``, ``/me/work/``) carry no project pk, so there
    is nothing to check the token against. Because a project/program token
    authenticates *as its human minter*, those tools would then return every
    project or program the minter can see — not just the one the token is bound to.
    A token minted to read a single project becomes a credential that reads the
    minter's entire membership: exactly the over-broad, hard-to-reason-about blast
    radius a scoped token is meant to prevent.

    The simplest correct policy (per #1712) is to accept ONLY owner-scoped
    (personal) tokens here and reject project/program tokens with a 401. A personal
    token *is* its owner, so DRF's own object-level RBAC already confines its reads
    to exactly what that user may see — there is no over-return to defend against.
    Project/program tokens keep their designed write/sync surface unchanged.

    **This guard deliberately stays keyed on the token's *type*, not its scope**,
    while the four guards around it became scope-aware in #2877. It is load-bearing
    that it did not follow them: project and program tokens carry ``legacy:full`` by
    *default* (``_default_api_token_scopes``), so a scope-aware version of this check
    would pass every one of them and re-open the exact #1712 confused-deputy hole —
    a token minted to read one project becoming a credential that reads its minter's
    entire membership, now with writes attached. The question this guard asks ("is
    this credential the human it acts as?") is orthogonal to the question
    :func:`~trueppm_api.apps.projects.models.is_agent_token` asks ("is this
    credential an agent?"), and conflating them fails open.

    Rejects with ``AuthenticationFailed`` (401, not 403) to match the rest of the
    token surface — a caller cannot distinguish "wrong token type" from "no such
    resource", preventing enumeration. Non-token callers (human JWT/Session) pass
    unconditionally; their access is governed by the view's RBAC classes.
    """

    def has_permission(self, request: Request, view: APIView) -> bool:
        from rest_framework.exceptions import AuthenticationFailed

        from trueppm_api.apps.agents.models import RefusalConstraint
        from trueppm_api.apps.projects.models import ApiToken

        token = getattr(request, "auth", None)
        if not isinstance(token, ApiToken):
            return True  # Non-token auth path; RBAC classes handle it.
        if token.owner_id is not None:
            return True
        # A project/program token on the read surface is refused for *what the
        # token is*, not for what it asked — token_identity, not capability_scope
        # (#2689). Both are disclosable: they describe the credential the caller
        # already holds.
        _mark_identity_refusal(request, RefusalConstraint.TOKEN_IDENTITY)
        raise AuthenticationFailed("Token is not authorized for the MCP read surface.")


class McpScope(StrEnum):
    """How an :class:`McpReadableViewMixin` subclass is scoped to a project (ADR-0678).

    Every subclass MUST declare one. The declaration is not documentation — it
    selects which enforcement mechanism carries the team-level MCP opt-out (#2482)
    for that view, and a subclass that declares nothing is **denied** to token
    callers by :class:`McpProjectEnabled`. A future MCP-readable view that forgets
    therefore fails *closed* rather than silently joining the agent-readable
    surface unfiltered.
    """

    PATH = "path"
    """Project is resolvable from the URL (``project_pk``/``project_id``, or a
    ``Project`` detail pk). :class:`McpProjectEnabled` denies 403 directly."""

    QUERYSET = "queryset"
    """Rows carry a project FK; the mixin's ``get_queryset`` excludes rows whose
    project has opted out. Detail routes resolve through the same filtered
    queryset, so an opted-out object 404s rather than leaking."""

    AGGREGATE = "aggregate"
    """The view spans projects and assembles its response by hand. The mixin still
    filters any queryset it has, but the view MUST additionally intersect its own
    reads with :func:`~trueppm_api.apps.projects.mcp_settings.mcp_visible_project_ids`.
    Weaker than the other three — the conformance test can only assert the helper
    is called, not that it is called correctly, so these views need direct tests."""

    NO_PROJECT_DATA = "none"
    """The response carries no project-scoped data at all (identity echo). Only
    ``MeView`` and the workspace calendar library (``CalendarViewSet`` /
    ``CalendarExceptionViewSet`` — an org-level resource with no project FK, readable
    by every authenticated user) qualify; adding a member here is a security
    decision."""


class McpProjectEnabled(BasePermission):
    """Team-level MCP opt-out enforcement point (ADR-0678, #2482).

    The consent counterpart to :class:`McpInstanceEnabled`: where that is the
    *operator's* instance-wide lever, this is the *team's* lever over reads of its
    own data — the answer to *"consent that only an admin can grant or revoke on
    the team's behalf is consent in name only"* (#2415).

    Agent-scoped and fail-closed, like every other guard here: a non-token (human
    JWT/Session) request — and a ``legacy:full`` personal access token, which is a
    person's own credential rather than an agent (#2877) — passes unconditionally,
    so nothing about normal user auth on the shared viewsets changes. For an agent
    token it denies when:

      * a scope above every project denies (workspace switch off — the instance
        switch is already short-circuited by :class:`McpInstanceEnabled` first), or
      * the view declares no :class:`McpScope` (declare-or-deny), or
      * the view is :attr:`McpScope.PATH` and its URL-resolved project has opted
        out — including the case where the project cannot be resolved at all,
        which is treated as a denial rather than a pass.

    ``QUERYSET`` / ``AGGREGATE`` / ``NO_PROJECT_DATA`` views pass here; their
    enforcement is row-level (see ``McpReadableViewMixin.get_queryset``) or
    explicit in the view. Because all guards are ANDed, this composes with the
    instance switch such that neither can override the other in the permissive
    direction — by construction, with no precedence logic to get wrong.
    """

    def has_permission(self, request: Request, view: APIView) -> bool:
        from trueppm_api.apps.agents.models import RefusalConstraint
        from trueppm_api.apps.projects.mcp_settings import (
            mcp_reads_globally_disabled,
            resolve_mcp_enabled,
        )
        from trueppm_api.apps.projects.models import Project, is_agent_token

        if not is_agent_token(getattr(request, "auth", None)):
            return True  # Human JWT/Session or the owner's own full-access PAT.

        if mcp_reads_globally_disabled():
            _mark_policy_refusal(request, RefusalConstraint.CAPABILITY_SCOPE)
            return False

        scope = getattr(view, "mcp_scope", None)
        if scope is None:
            # Declare-or-deny: an MCP-readable view that never declared how it is
            # project-scoped is denied outright. A forgotten view fails closed.
            _mark_policy_refusal(request, RefusalConstraint.CAPABILITY_SCOPE)
            return False
        if scope != McpScope.PATH:
            # Row-level (QUERYSET) or view-explicit (AGGREGATE) enforcement; a
            # NO_PROJECT_DATA view exposes nothing to scope.
            return True

        view_kwargs = getattr(view, "kwargs", {}) or {}
        # Resolution order: the two nested-router conventions, then the view's
        # declared kwarg (default ``pk`` — the project-scoped APIViews are all
        # routed as ``projects/<pk>/...``). A PATH view whose ``pk`` is NOT a
        # project must override ``mcp_project_kwarg``; the per-view 403 tests are
        # what prove each one resolves correctly.
        project_kwarg = getattr(view, "mcp_project_kwarg", "pk")
        project_id = (
            view_kwargs.get("project_pk")
            or view_kwargs.get("project_id")
            or view_kwargs.get(project_kwarg)
        )
        if project_id is None:
            # A PATH view whose project could not be resolved is a declaration bug,
            # not a public read. Fail closed rather than admit an unscoped token.
            _mark_policy_refusal(request, RefusalConstraint.CAPABILITY_SCOPE)
            return False

        project = Project.objects.filter(pk=project_id).only("mcp_enabled", "program_id").first()
        if project is None:
            # Nonexistent/soft-deleted project — let the view's own 404 path answer;
            # there is no project data to protect.
            return True
        if not resolve_mcp_enabled(project):
            _mark_policy_refusal(request, RefusalConstraint.CAPABILITY_SCOPE)
            return False
        return True


class McpProgramExportConsent(BasePermission):
    """Refuse an agent a program bulk export when a member project opted out (#3014).

    The gap this closes: ``ProgramViewSet`` declares :attr:`McpScope.AGGREGATE`, so
    :class:`McpProjectEnabled` passes unconditionally, and the mixin's ``Program``
    branch in ``_mcp_filter_queryset`` governs only ``program.mcp_enabled``. Both
    program bulk exports — the synchronous JSON seed and the async ``.tar.gz``
    bundle — carry **every member project's rows verbatim**, so an ``mcp:read`` token
    could read through the parent exactly the data a child team had explicitly closed
    to agents. Read via the child's own endpoints, those rows are withheld; the
    export was the way around that.

    Applied to the two export reads only, and to **token callers only** — a human
    Admin's export is untouched under either policy, because ADR-0678 governs agents,
    not people. It is composed into ``ProgramViewSet._rbac_permissions()`` rather than
    into ``mcp_token_guards()``: the guards there apply to every action on the
    viewset, and this question is meaningful for exactly two of them.

    The behavior is chosen by ``TRUEPPM_MCP_PROGRAM_EXPORT_POLICY``, an operator
    setting — see :func:`~trueppm_api.apps.projects.mcp_settings.program_export_policy`
    for why it is deliberately not a workspace or program field.

    Marks the refusal as ``policy``/``capability_scope``, which reaches the caller
    through the ADR-0809 refusal envelope — an agent that cannot tell *why* it was
    refused makes the same call again.

    It does **not** currently reach the agent-action audit log, and that is a
    pre-existing defect of the substrate rather than of this guard: under
    ``ATOMIC_REQUESTS`` DRF's ``exception_handler`` calls ``set_rollback()`` for every
    ``APIException``, so the row ``finalize_response`` writes on a refusal path is
    discarded. **No** refusal from any guard is recorded today — measured, see #3017.
    Do not read ``finalize_response``'s docstring claim that it "commits" as fact.
    """

    def has_permission(self, request: Request, view: APIView) -> bool:
        from trueppm_api.apps.agents.models import RefusalConstraint
        from trueppm_api.apps.projects.mcp_settings import program_export_withheld_from_agents
        from trueppm_api.apps.projects.models import Program, is_agent_token

        if not is_agent_token(getattr(request, "auth", None)):
            return True  # Human JWT/Session, or the owner's own full-access PAT.

        # The program is the detail pk on every route this guards. An unresolvable
        # id is left to the view's own 404 — there is no export to protect, and
        # answering 403 here would turn a nonexistent program into a distinguishable
        # one.
        view_kwargs = getattr(view, "kwargs", {}) or {}
        program_id = view_kwargs.get("pk")
        if program_id is None:
            return True
        program = Program.objects.filter(pk=program_id).only("pk").first()
        if program is None:
            return True

        if program_export_withheld_from_agents(program):
            _mark_policy_refusal(request, RefusalConstraint.CAPABILITY_SCOPE)
            return False
        return True


if TYPE_CHECKING:
    _McpViewBase = APIView
else:
    _McpViewBase = object


class McpReadableViewMixin(_McpViewBase):
    """Additively expose a read view to ``mcp:read`` API tokens (ADR-0186 §E).

    Mixed in *before* the concrete view class so ``super()`` resolves to the real
    ``APIView``/``ViewSet``. It leaves the existing authentication and RBAC
    permission classes intact and only *adds*:

      * ``ProjectApiTokenAuthentication`` (prepended, so a ``tppm_`` bearer is
        recognized before JWT — which the auth class defers to for non-``tppm_``
        bearers), and
      * ``TokenReadOnlyMethods`` + ``TokenHasScope("mcp:read")`` (appended, so a
        token caller is confined to safe methods and must carry the read scope;
        human callers pass both trivially).

    The base type is ``APIView`` only under ``TYPE_CHECKING`` (``object`` at
    runtime) so mypy resolves ``super().get_authenticators()`` /
    ``get_permissions()`` without the mixin claiming to be a standalone view.
    """

    def __init_subclass__(cls, **kwargs: Any) -> None:
        """Refuse an unknown capability-scope area at class definition (#5118).

        A typo in ``agent_area``, ``agent_action_areas`` or ``agent_strips`` would
        otherwise resolve to a narrower area than intended, which fails open. Raising
        here turns it into an import error the test suite and every process start see.
        """
        super().__init_subclass__(**kwargs)
        from trueppm_api.apps.projects.agent_scope import validate_view_declarations

        validate_view_declarations(cls)

    mcp_scope: ClassVar[McpScope | None] = None
    """How this view is scoped to a project for the team MCP opt-out (ADR-0678).

    **Required on every subclass.** ``None`` means "undeclared", and
    :class:`McpProjectEnabled` denies token reads on an undeclared view — so
    forgetting this fails closed rather than exposing the view unfiltered. See
    :class:`McpScope` for which value to pick.
    """

    mcp_project_lookups: ClassVar[tuple[str, ...]] = ()
    """ORM lookups reaching a project id, for QUERYSET views whose model has no ``project`` FK.

    Every lookup must land in the agent-visible project set (ANDed), which is what a
    row spanning two projects needs: a cross-project ``Dependency`` carries a project
    on each endpoint, and filtering only the predecessor side would serve an edge to
    a successor in a project that opted out. Empty means "use the model-shape
    fallbacks in :meth:`_mcp_filter_queryset`".
    """

    mcp_project_kwarg: ClassVar[str] = "pk"
    """URL kwarg holding the project id, for :attr:`McpScope.PATH` views.

    ``project_pk`` and ``project_id`` are always tried first (the nested-router
    conventions). The default ``pk`` covers the project-scoped ``APIView``s, which
    are all routed as ``projects/<pk>/...``. Override on a PATH view whose ``pk``
    is some other entity — otherwise its opt-out check would read the wrong id.
    """

    mcp_compute_heavy: bool = False
    """Set ``True`` on a subclass whose read triggers a CPM/Monte Carlo recompute.

    Adds the tighter :class:`~trueppm_api.apps.access.throttles.McpTokenComputeThrottle`
    bucket on top of the baseline per-token read throttle for the compute-heavy
    reads — ``whatif``, ``monte-carlo/latest``, ``forecast``, ``sprint-forecast``
    (#1808 finding F4) and ``schedule/derivation`` (#2839). The
    ``test_inline_compute_throttle_coverage`` conformance test fails any view that
    runs the engine inline without it. Leave ``False`` for the cheap metadata reads.
    """

    mcp_compute_heavy_actions: ClassVar[frozenset[str]] = frozenset()
    """ViewSet actions that are compute-heavy when the viewset as a whole is not.

    :attr:`mcp_compute_heavy` is class-wide, which is wrong for a viewset whose
    cheap list/retrieve reads share a class with one action that runs a CPM pass
    (``ProgramViewSet.schedule``, #2839): marking the class would put every program
    read on the compute bucket. Naming the action here stacks the compute throttle
    on that action alone.
    """

    def get_authenticators(self) -> list[BaseAuthentication]:
        from trueppm_api.apps.projects.authentication import (
            ProjectApiTokenAuthentication,
        )

        return [ProjectApiTokenAuthentication(), *super().get_authenticators()]

    def get_throttles(self) -> list[BaseThrottle]:
        """Add per-token MCP throttles without disturbing the view's own throttles.

        Token-authenticated reads on the MCP surface were unbounded (#1808 F4). The
        baseline :class:`McpTokenReadThrottle` bounds every MCP-readable view per
        token; compute-heavy views additionally stack
        :class:`McpTokenComputeThrottle`. Both are no-ops for human JWT/Session
        callers (their ``get_cache_key`` returns ``None``), so a view's existing
        throttles and the default ``user`` throttle keep governing human traffic.
        """
        from trueppm_api.apps.access.throttles import (
            McpTokenComputeThrottle,
            McpTokenReadThrottle,
        )

        throttles = list(super().get_throttles())
        throttles.append(McpTokenReadThrottle())
        if (
            self.mcp_compute_heavy
            or getattr(self, "action", None) in self.mcp_compute_heavy_actions
        ):
            throttles.append(McpTokenComputeThrottle())
        return throttles

    def mcp_token_guards(self) -> list[BasePermission]:
        """MCP agent-token guards to append to a view's RBAC permission list.

        All five pass unconditionally for human JWT/Session auth, so they are safe
        to append to *every* action's list. For an **agent** token they confine it
        to: the instance MCP switch being on (``McpInstanceEnabled``, placed first
        so a disabled instance short-circuits everything else), the team's consent
        (``McpProjectEnabled``), safe methods (``TokenReadOnlyMethods``), and the
        ``mcp:read`` scope (``TokenHasScope``). ViewSets that override
        ``get_permissions`` with per-action lists call this from their wrapper so no
        branch — including write branches — can leak a token past the guards.

        Two of the five have a wider reach than "agent", on purpose:

        * ``TokenHasScope("mcp:read")`` is satisfied by ``legacy:full`` as a read
          superset, so a full-access PAT is not stopped by it;
        * ``TokenIsOwnerScoped`` applies to **every** ``ApiToken`` regardless of
          scope, and must — it closes the confused-deputy hole (#1712) that
          project/program tokens (which default to ``legacy:full``) would otherwise
          walk straight through.

        ``TokenIsOwnerScoped`` is **first** since #2877. Before, it was
        defense-in-depth *behind* ``TokenReadOnlyMethods``, which refused every token
        an unsafe method; now that ``TokenReadOnlyMethods`` passes ``legacy:full``, it
        is the sole barrier between a project/program token and a write here. Ordering
        it first makes that structural: the question "is this credential the human it
        acts as?" is answered before any capability question, the way
        ``McpInstanceEnabled`` used to be first for the operator's question. Outcomes
        are unchanged — DRF ANDs the list — but a project/program token now gets its
        401 from the guard that is actually deciding, rather than a 403 from whichever
        capability check happened to be consulted first.
        """
        from trueppm_api.apps.projects.models import SCOPE_MCP_READ

        return [
            TokenIsOwnerScoped(),
            McpInstanceEnabled(),
            # Pause and capability scope (#4814): after the operator switch, before the
            # team opt-out, so a paused agent is told it is paused rather than which
            # project withheld it.
            AgentControlGuard(),
            McpProjectEnabled(),
            TokenReadOnlyMethods(),
            TokenHasScope(SCOPE_MCP_READ)(),
        ]

    def get_permissions(self) -> list[BasePermission]:
        # DRF instantiates each permission_class, so these are BasePermission
        # instances at runtime; the stub types them via a Protocol, hence the cast.
        existing = cast("list[BasePermission]", list(super().get_permissions()))
        return [*existing, *self.mcp_token_guards()]

    def filter_queryset(self, queryset: QuerySet[Any]) -> QuerySet[Any]:
        """Primary collection-level enforcement point for the MCP opt-out (ADR-0678).

        why here and not only in ``get_queryset``: **three of the eight
        queryset-backed MCP viewsets build their queryset from scratch rather than
        calling ``super().get_queryset()``** (``ProgramViewSet``,
        ``BacklogItemViewSet``, ``MeWorkView``). For those, a ``get_queryset``
        override on this mixin is never reached — the filter would silently fail
        *open* on exactly the collections that need it most. DRF calls
        ``filter_queryset()`` from both ``ListModelMixin.list()`` and
        ``GenericAPIView.get_object()`` regardless of how the queryset was built, and
        no MCP-readable view overrides it, so this is the one hook every list and
        detail read passes through.

        ``get_queryset`` below *also* filters, for the five viewsets that do chain to
        super and for actions that read ``self.get_queryset()`` directly without
        going through ``filter_queryset`` (e.g. ``ProjectViewSet.health_summary``).
        Double-filtering is harmless — the narrowing is idempotent.
        """
        qs = cast("QuerySet[Any]", super().filter_queryset(queryset))  # type: ignore[misc]
        if self.mcp_scope in (None, McpScope.NO_PROJECT_DATA):
            return qs
        return self._mcp_filter_queryset(qs)

    def get_queryset(self) -> QuerySet[Any]:
        """Exclude rows whose project has opted out of agent reads (ADR-0678, #2482).

        This is the collection-level half of the enforcement point. The guard
        (:class:`McpProjectEnabled`) can only see a project that appears in the URL,
        which is ``None`` for every list endpoint — so a guard-only opt-out would be
        bypassed by any collection carrying the project as a query param
        (``/tasks/?project=X``), the same confused-deputy shape #1712 closed. Row
        filtering here closes it for all eleven queryset-backed MCP views at once.

        Applies to token callers only, so human JWT/Session reads on the same
        viewset are untouched. Runs *after* ``super().get_queryset()`` — which for a
        ``ProjectScopedViewSet`` is the membership filter — so MCP consent narrows
        an already-membership-scoped queryset and can never widen it. Detail routes
        resolve through this same queryset, so an opted-out object 404s.
        """
        qs = cast("QuerySet[Any]", super().get_queryset())  # type: ignore[misc]
        if self.mcp_scope in (None, McpScope.NO_PROJECT_DATA):
            return qs
        return self._mcp_filter_queryset(qs)

    def _mcp_filter_queryset(self, qs: QuerySet[Any]) -> QuerySet[Any]:
        """Narrow ``qs`` to projects readable by this agent token, or return it as-is.

        Resolves the project relation the same way ``ProjectScopedViewSet`` does
        (``project`` FK → ``predecessor__project`` → the ``Project`` row itself), so
        the two stay consistent and a model with an unusual shape is handled in one
        place. A model with no reachable project relation fails closed (``qs.none()``):
        once a project has opted out, a row whose project cannot be resolved cannot
        be shown to belong to a visible one, and returning it would leak exactly the
        data the opt-out withholds (the same fail-open shape #4007 closed in
        ``ProjectScopedViewSet.get_queryset``). The branch runs for every scope that
        reaches ``filter_queryset`` (all except ``NONE`` and ``NO_PROJECT_DATA``),
        ``PATH`` and ``AGGREGATE`` generic views included, not only ``QUERYSET``
        subclasses. Unlike ``ProjectScopedViewSet`` there is no opt-in. No current
        view reaches it: each has a direct project path.
        """
        from trueppm_api.apps.projects.models import is_agent_token

        request = getattr(self, "request", None)
        if request is None:
            return qs

        model = qs.model

        if model.__name__ == "Program":
            # A program is withheld only when the program itself denied; its
            # projects are filtered on their own endpoints. Reading the program row
            # is not reading a project's data.
            #
            # Handled before ``mcp_visible_project_ids`` is even consulted (#3022):
            # that helper fast-paths on whether any *project* has opted out, so a
            # denying program with zero member projects contributed no rows to that
            # set and this branch was never reached — the program's own denial went
            # unenforced. `qs.exclude(mcp_enabled=False)` reads only the program's
            # own column and needs no project-id set at all, so it does not depend
            # on that fast path — only on whether this is an agent token at all,
            # the same gate every other branch below applies via `visible is None`.
            #
            # The reasoning does not hold for the two program BULK EXPORTS
            # (``ProgramViewSet.export`` and ``export_job_download``), which carry
            # every member project's rows verbatim in one artifact this branch
            # cannot narrow. Those are governed separately by
            # ``McpProgramExportConsent`` (#3014); this branch is not their ruling.
            if not is_agent_token(getattr(request, "auth", None)):
                return qs
            filtered = qs.exclude(mcp_enabled=False)
            request._mcp_scope_filtered = True
            return filtered

        from trueppm_api.apps.projects.mcp_settings import mcp_visible_project_ids

        visible = mcp_visible_project_ids(request)
        if visible is None:
            # Not a token caller, or no project on the instance has opted out.
            return qs

        field_names = {f.name for f in model._meta.get_fields()}
        if self.mcp_project_lookups:
            filtered = qs
            for lookup in self.mcp_project_lookups:
                filtered = filtered.filter(**{f"{lookup}__in": visible})
        elif "project" in field_names:
            filtered = qs.filter(project_id__in=visible)
        elif "predecessor" in field_names:
            filtered = qs.filter(predecessor__project_id__in=visible)
        elif model.__name__ == "Project":
            filtered = qs.filter(pk__in=visible)
        elif "program" in field_names:
            # Program-owned rows with no project FK (the program backlog pool).
            # Governed by the program's own denial — a child project's opt-out does
            # not withhold program-level intake data it does not own.
            filtered = qs.exclude(program__mcp_enabled=False)
        else:
            return qs.none()

        # Record that something was withheld so the audit row is not an unqualified
        # "allowed" (ADR-0678 T8). Set as a flag, not a count: counting would cost a
        # second aggregate query on every filtered read.
        request._mcp_scope_filtered = True
        return filtered

    def finalize_response(self, request: Request, response: Any, *args: Any, **kwargs: Any) -> Any:
        """Record the per-action agent audit for a token-authenticated MCP read (#1805).

        ``finalize_response`` runs exactly once per request for **both** a successful
        read and a DRF-handled refusal (auth/permission exceptions are turned into
        responses, so this still runs). It is therefore the single point where an
        ``allowed`` read and a ``policy`` refusal are both audited exactly once
        (ADR-0112 RC1).

        The two halves reach the database by different routes, and must (#3017,
        ADR-0902):

        * an **allowed** read is written inline and fail-closed — if
          ``record_agent_action`` cannot persist, the exception propagates and the
          request rolls back, because an audit substrate must never serve an un-audited
          read;
        * a **refusal** is *queued*, not written. This method runs inside the
          ATOMIC_REQUESTS transaction, and DRF's ``exception_handler`` has already
          called ``set_rollback()`` for the exception that produced the 4xx — so an
          INSERT issued here would execute and then be discarded. It is drained by
          ``AgentActionAuditMiddleware`` once that transaction has closed.

        Until #3017 this docstring claimed the refusal path "commits". It did not, and
        the log held zero refusals of any kind as a result.
        """

        response = super().finalize_response(request, response, *args, **kwargs)
        self._record_mcp_agent_action(request, response)
        return response

    def _record_mcp_agent_action(self, request: Request, response: Any) -> None:
        from trueppm_api.apps.projects.models import ProjectApiToken, is_agent_token

        # Only an *agent*-token call is an agent action. A human JWT/session read on
        # the same view is not audited. ``successful_authenticator is None`` covers
        # both "auth failed" and "anonymous"; guarding on it also means we never touch
        # ``request.auth`` in a way that could re-trigger (and re-raise) a failed
        # authentication inside finalize_response. (Identity refusals — a revoked/expired
        # token — are audited in the authenticator, which still has the token context.)
        #
        # ``successful_authenticator`` is a *lazy* DRF property: if authentication was
        # never attempted this request, reading it runs ``_authenticate()`` for the
        # first time right here. That happens when an exception is raised in
        # ``initial()`` *before* ``perform_authentication()`` — e.g. an unsupported URL
        # format suffix (``/projects/0.5/`` parses as pk="0", format="5") fails content
        # negotiation first. DRF's exception_handler has already called
        # ``set_rollback()`` for that exception by the time we get here, so triggering
        # authentication's own DB lookup (``JWTAuthentication.get_user()``) now raises
        # ``TransactionManagementError`` instead of returning cleanly (#2989). Check
        # ``_authenticator`` first — DRF sets it (to an authenticator or ``None``)
        # on every *attempted* authentication, so its absence means one never ran, and
        # a request that was never authenticated is not an authenticated agent-token
        # call either way.
        if not hasattr(request, "_authenticator"):
            return
        if getattr(request, "successful_authenticator", None) is None:
            return
        token = getattr(request, "auth", None)
        if not isinstance(token, ProjectApiToken):
            return

        status_code = getattr(response, "status_code", 200)
        # A non-agent token's *successful* read is not agent activity and is not recorded
        # (#2877). The row would say otherwise on three fields at once —
        # ``actor_kind=MCP_TOKEN``, ``capability_used=mcp:read``, and a summary reading
        # "MCP POST …" — so logging a person's CI script there is the same inverted trail
        # #2878 filed against the revocation log. A non-agent token's successful *write*
        # is still recorded, just not here: AgentActionAuditMiddleware appends one row for
        # every token write on every route (#4193), stamped with the token's real scope.
        #
        # A **refusal** is not scope-filtered, and the asymmetry is deliberate even
        # though it is inert today. Project and program tokens carry ``legacy:full`` by
        # default, so a scope-only test here would exclude exactly the event most worth
        # keeping: a scoped integration credential walked against the collection tools
        # (``/me/work/``, ``/me/search``, ``/workspace/assets``) to turn a one-project
        # token into a read of its minter's whole membership — the #1712 confused-deputy
        # attempt.
        #
        # This predicate was written while the branch below it was inert: every
        # permission-layer refusal reached a write whose INSERT ``set_rollback()`` then
        # discarded, so no refusal row survived and the asymmetry could not be observed.
        # #3017 supplied the out-of-transaction write the earlier note anticipated (the
        # refusal is queued and drained by ``AgentActionAuditMiddleware``), so the
        # predicate is now load-bearing rather than aspirational — a scoped token walked
        # against the collection tools is recorded.
        allowed = status_code < 400
        # ADR-1485 D10: a token write that produced a PENDING commitment slip is
        # neither allowed nor refused — it waits on a person. Recorded for every
        # token (not only agent tokens), on a 409 and on a 207 bulk/sync alike.
        from trueppm_api.apps.projects.services import SLIP_PENDING_ATTR
        from trueppm_api.apps.projects.task_placement import PLACEMENT_AUDIT_ATTR

        slip_pending = bool(
            getattr(getattr(request, "_request", request), SLIP_PENDING_ATTR, False)
        )
        # ADR-1485 D10.3: a token placement is one audited entry per batch, with
        # per-task outcomes, for every token (not only agent tokens), like a slip.
        placement_audit: dict[str, Any] | None = getattr(
            getattr(request, "_request", request), PLACEMENT_AUDIT_ATTR, None
        )
        if placement_audit is not None and allowed:
            slip_pending = slip_pending or bool(placement_audit.get("pending"))
        if allowed and not slip_pending and placement_audit is None and not is_agent_token(token):
            return

        from trueppm_api.apps.agents.deferred import mark_request_audited, queue_agent_action
        from trueppm_api.apps.agents.models import AgentActionVerdict, AgentActorKind
        from trueppm_api.apps.agents.services import (
            hash_request_payload,
            record_agent_action,
            settle_deferred_constraints,
        )
        from trueppm_api.apps.projects.models import SCOPE_MCP_READ

        status = status_code
        if status >= 500:
            # A server error is not a refusal. The taxonomy has no ERROR verdict, so the
            # only row this code could write says refused/policy/capability_scope — i.e.
            # "a guard denied you", about a request no guard ever ruled on. That was
            # latent while every refusal row was rolled back (#3017); now that they
            # persist, writing it would put a false denial in the operator's log and
            # inflate the exact signal the log exists to carry. Recorded as nothing
            # until the enum grows an error member.
            return
        # The three `# NOSONAR` markers below silence pythonbugs:S2583 (#4056). Sonar
        # evaluates `is_agent_token(token)` as constant False and so reads `allowed` as
        # always False past the early return. It is not: an allowed agent read falls
        # through with allowed=True and is audited inline
        # (test_mcp_read_records_allowed_action). Restructuring did not clear it (96e7ea9d2).
        verdict = AgentActionVerdict.ALLOWED if allowed else AgentActionVerdict.REFUSED  # NOSONAR
        refusal_reason, refusal_constraint = self._mcp_refusal_classification(request, allowed)
        if slip_pending:
            verdict = AgentActionVerdict.REQUIRES_APPROVAL
            refusal_reason, refusal_constraint = "", ""

        action, object_type, object_id, project_id = self._mcp_audit_target(request)
        summary = f"MCP {request.method} {action}"
        capability_used = SCOPE_MCP_READ
        if placement_audit is not None and allowed:
            from trueppm_api.apps.projects.models import SCOPE_API_FULL

            # A placement is a write: it needed api:full (or its legacy alias), so the
            # row must not claim the read capability. The bulk route's `pk` is the
            # project, so the target is the project.
            capability_used = SCOPE_API_FULL
            object_type, object_id = "Project", str(getattr(self, "kwargs", {}).get("pk") or "")
            project_id = project_id or object_id or None
            summary += " — " + str(placement_audit.get("summary", ""))
            if slip_pending:
                summary += " — commitment slip awaiting acceptance"
        elif slip_pending:
            summary += " — commitment slip awaiting acceptance"
        elif not allowed:  # NOSONAR
            summary += f" — refused ({status})"
        elif getattr(request, "_mcp_scope_filtered", False):
            # ADR-0678 T8: a collection read that had opted-out projects filtered out
            # returns 200, so it would otherwise be recorded as an unqualified
            # "allowed". Mark it so the Agents panel (#2481) shows a scoped read for
            # what it is. Verdict stays ALLOWED deliberately — adding a PARTIAL member
            # to AgentActionVerdict is a breaking enum change consumed by the shipped
            # web client (tracked as follow-up, not smuggled into 0.4).
            summary += " — consent-scoped (opted-out projects withheld)"

        audit_kwargs: dict[str, Any] = {
            "actor_kind": AgentActorKind.MCP_TOKEN,
            "actor_token": token,
            "principal": token.owner,
            "action": action,
            "method": request.method or "",
            "capability_used": capability_used,
            "verdict": verdict,
            "refusal_reason": refusal_reason,
            "refusal_constraint": refusal_constraint,
            "object_type": object_type,
            "object_id": object_id,
            "project_id": project_id,
            "payload_hash": hash_request_payload(request),
            "summary": summary,
            "source_ip": _mcp_client_ip(request),
        }
        # Stamped now either way: the span is the *current* request's, and on the
        # deferred path it may well have ended by the time the queue drains.
        _set_agent_span_attributes(token, str(verdict))

        if allowed or slip_pending:  # NOSONAR
            # Fail-closed, and inline for that reason: a successful read that we could
            # not audit must not be served, so the write shares the read's transaction —
            # it raises, ATOMIC_REQUESTS rolls back, and the request 500s. This is the
            # one case where being inside the request transaction is the point.
            if (request.method or "").upper() not in SAFE_METHODS:
                # A token write (a pending commitment slip, a placement batch, an
                # agent-token write) appends its chain row here, and the mark below
                # makes the choke point's ``record_token_write`` skip its own settle.
                # So the view's deferred foreign-key checks (the slip or placement
                # row's parents) run now, before the chain head is taken, not at
                # COMMIT while holding it (ADR-0902, #4193 addendum).
                settle_deferred_constraints()
            record_agent_action(**audit_kwargs)
            # This request's write (if it was one) now has its row, so the token-write
            # choke point in AgentActionAuditMiddleware must not append a second (#4193).
            mark_request_audited(request)
            return

        # A refusal cannot be written here at all. DRF's exception_handler has already
        # called set_rollback() for the APIException that produced this 4xx, so an INSERT
        # issued now executes and is then discarded when the request transaction unwinds —
        # which is exactly why this log contained only successes (#3017). Queue it for
        # AgentActionAuditMiddleware, which runs after ATOMIC_REQUESTS has closed.
        queue_agent_action(request, **audit_kwargs)

    def _mcp_refusal_classification(self, request: Request, allowed: bool) -> tuple[str, str]:
        """Return the ``(refusal_reason, refusal_constraint)`` for an MCP audit row.

        Both are empty for an allowed read.
        """
        from trueppm_api.apps.agents.models import AgentActionRefusalReason, RefusalConstraint

        if allowed:
            return "", ""
        # An authenticated token rejected by an MCP guard is a *policy* refusal (the
        # actor is known; a capability/scope check denied it). The finer constraint
        # (ADR-0421, #1850) is capability_scope — an MCP-scope denial carries no schedule
        # projected impact, so its side-car impact stays empty.
        refusal_reason: str = AgentActionRefusalReason.POLICY
        refusal_constraint: str = RefusalConstraint.CAPABILITY_SCOPE
        # Prefer what the guard that actually denied recorded (#2689). The
        # response body is built from the same marks, so the wire and the
        # audit row can never disagree about why a call was refused — which
        # they would if this kept assuming capability_scope while the caller
        # was told token_identity.
        from trueppm_api.apps.agents.refusal import refusal_marks

        marks = refusal_marks(request)
        if marks is not None:
            marked_reason, marked_constraint = marks
            refusal_reason = marked_reason or refusal_reason
            refusal_constraint = marked_constraint or refusal_constraint
        return refusal_reason, refusal_constraint

    def _mcp_audit_target(self, request: Request) -> tuple[str, str, str, Any | None]:
        """Best-effort ``(action, object_type, object_id, project_id)`` for the audit row.

        Total by construction — never raises, so a metadata edge case cannot 500 a read
        (only the DB write itself is fail-closed).
        """

        match = getattr(request, "resolver_match", None)
        action = ""
        if match is not None:
            action = match.view_name or match.url_name or ""
        action = action or type(self).__name__

        view_kwargs = getattr(self, "kwargs", {}) or {}
        object_id = str(view_kwargs.get("pk") or "")
        project_id = view_kwargs.get("project_pk") or view_kwargs.get("project_id") or None

        object_type = ""
        queryset = getattr(self, "queryset", None)
        model = getattr(queryset, "model", None)
        if model is not None:
            object_type = model.__name__
            # A retrieve on the Project view: the object *is* the project.
            if project_id is None and object_type == "Project" and object_id:
                project_id = object_id

        return action, object_type, object_id, project_id


def _mcp_client_ip(request: Request) -> str | None:
    """Client IP for the audit row — the address the per-IP throttles key on."""
    from trueppm_api.core.throttling import resolve_client_ip

    return resolve_client_ip(request)


class AgentControlRefusalAuditMixin(APIView):
    """Record an :class:`AgentControlGuard` refusal on a view outside the MCP mixin (#4814).

    For token-reachable views that carry ``AgentControlGuard`` but not
    :class:`McpReadableViewMixin` (the key resolver and key suggestion), so a paused or
    out-of-scope agent's refusal there lands in the same hash chain — and reaches its
    principal's Inbox — exactly as it does on the MCP read surface. It reuses that
    mixin's recorder rather than a second one, so the row shape cannot drift.

    Only a ``403`` is recorded. On these views no other permission class answers 403 to
    an authenticated caller (a not-found is ``404``, a throttle ``429``, an identity
    refusal ``401`` that the authenticator audits itself), so a 403 is the guard's.
    Allowed calls stay unaudited, as those views' own contracts say.
    """

    # The recorder calls these two on ``self``; borrowed so it finds them here.
    _mcp_refusal_classification = McpReadableViewMixin._mcp_refusal_classification
    _mcp_audit_target = McpReadableViewMixin._mcp_audit_target

    def finalize_response(self, request: Request, response: Any, *args: Any, **kwargs: Any) -> Any:
        response = super().finalize_response(request, response, *args, **kwargs)
        if getattr(response, "status_code", 200) == 403:
            McpReadableViewMixin._record_mcp_agent_action(
                cast("McpReadableViewMixin", self), request, response
            )
        return response


class CommitmentSlipAuditMixin(APIView):
    """Audit a token write that produced a PENDING commitment slip (ADR-1485 D10).

    For the batch write views that do not carry :class:`McpReadableViewMixin`
    (``tasks/bulk/`` and the sync upload), whose answer to a slip is a 200/207 with a
    per-row refusal rather than a 409. Records only when the request was marked by
    ``record_commitment_slip``; every other call on these views stays unaudited, as
    their own contracts say. The recorder turns the mark into ``requires_approval``.
    """

    _mcp_refusal_classification = McpReadableViewMixin._mcp_refusal_classification
    _mcp_audit_target = McpReadableViewMixin._mcp_audit_target

    def finalize_response(self, request: Request, response: Any, *args: Any, **kwargs: Any) -> Any:
        from trueppm_api.apps.projects.services import SLIP_PENDING_ATTR
        from trueppm_api.apps.projects.task_placement import PLACEMENT_AUDIT_ATTR

        response = super().finalize_response(request, response, *args, **kwargs)
        host = getattr(request, "_request", request)
        # A placement (ADR-1485 D10.3) records one entry per batch whether or not it
        # produced a slip; finalize_response runs once per request, so once per batch.
        if getattr(host, SLIP_PENDING_ATTR, False) or getattr(host, PLACEMENT_AUDIT_ATTR, None):
            McpReadableViewMixin._record_mcp_agent_action(
                cast("McpReadableViewMixin", self), request, response
            )
        return response


def _set_agent_span_attributes(token: Any, verdict: str) -> None:
    """Attach agent attributes to the current span — best-effort (never breaks a read)."""

    try:
        from opentelemetry import trace

        from trueppm_api.apps.observability.otel import attributes as attrs

        span = trace.get_current_span()
        if span is None:
            return
        span.set_attribute(attrs.AGENT_TOKEN_PREFIX, token.token_prefix)
        span.set_attribute(attrs.AGENT_CAPABILITY, "mcp:read")
        span.set_attribute(attrs.AGENT_ACTOR_KIND, "mcp_token")
        span.set_attribute(attrs.AGENT_VERDICT, verdict)
    except Exception:
        # Telemetry is best-effort; a span/exporter hiccup must not fail an audited read.
        pass


# ---------------------------------------------------------------------------
# ProjectScopedViewSet mixin
# ---------------------------------------------------------------------------


class ProjectScopedViewSet(IdempotencyMixin, viewsets.GenericViewSet):  # type: ignore[type-arg]
    """Mixin that restricts every queryset to projects the user is a member of.

    Prevents IDOR: an unauthenticated or non-member request will receive an
    empty queryset rather than all objects in the database.

    Only active (non-soft-deleted) memberships grant queryset access (M1 fix).

    Subclasses should call super().get_queryset() and then apply additional
    filters on top of the membership-scoped queryset.

    Inherits IdempotencyMixin (ADR-0170) so every project-scoped mutation honors the
    Idempotency-Key header. The mixin precedes GenericViewSet in the MRO so its
    initial()/finalize_response()/handle_exception() overrides run inside the
    ATOMIC_REQUESTS transaction. Opt out with ``idempotency_exempt = True``.

    Fails closed: a model with no ``project`` / ``predecessor`` FK (and that is not
    ``Project``) gets ``qs.none()`` from this base. A new task-scoped subclass that
    calls ``super().get_queryset()`` would otherwise be silently unscoped, a
    cross-project IDOR with no warning. A viewset whose model is deliberately not
    project-scoped (an org-level shared resource such as ``Calendar``) must opt in
    with ``unscoped_queryset = True``; a subclass that reaches its project through a
    longer path must apply its own membership filter on top of an opted-in base.
    Enterprise subclasses inherit the same default and must opt in explicitly.
    """

    #: Opt-in for models that are intentionally not project-scoped. Default False so
    #: the base fails closed rather than open.
    unscoped_queryset: bool = False

    #: Actions whose Project queryset also admits ``WORKSPACE``-visible projects for an
    #: eligible workspace member (ADR-1434). Empty by default — fail closed; only
    #: ``ProjectViewSet`` opts ``list`` / ``retrieve`` in. Has no effect on a child
    #: model's queryset, which always stays membership-scoped.
    workspace_visible_actions: ClassVar[frozenset[str]] = frozenset()

    def action_reads_workspace_visible(self) -> bool:
        return getattr(self, "action", None) in self.workspace_visible_actions

    @staticmethod
    def _workspace_visible_project_q(member_project_ids: QuerySet[Any]) -> Any:
        """Membership OR a non-draft ``WORKSPACE`` project, as one ``Q``.

        Both arms are predicates on the Project row itself (a ``pk IN (subquery)``
        and two column tests), not a join, so the OR cannot fan rows out and the
        list needs no ``.distinct()`` — which ``Meta.ordering`` would defeat anyway.
        A draft stays member-only: it is uncommitted, and browsing it is not what
        WORKSPACE promises.
        """
        from django.db.models import Q

        from trueppm_api.apps.projects.lifecycle import not_draft_q
        from trueppm_api.apps.projects.models import Visibility

        return Q(pk__in=member_project_ids) | (Q(visibility=Visibility.WORKSPACE) & not_draft_q())

    def get_queryset(self) -> QuerySet[Any]:
        qs = super().get_queryset()
        user = getattr(self.request, "user", None)
        if user is None or not user.is_authenticated:
            return qs.none()

        # The project floor (#4577) matters for the child branches below, not the
        # Project one (which filters its own is_deleted): a trashed project's tasks,
        # columns and sprints stay is_deleted=False until the async cascade reaches
        # them, so without it they kept serving to the project's members.
        member_project_ids = ProjectMembership.objects.filter(
            user=user,
            is_deleted=False,  # M1: exclude soft-deleted memberships
            project__is_deleted=False,  # #4577: a trashed project confers no access
        ).values_list("project_id", flat=True)

        # Determine the project FK path. Projects are their own primary key.
        # Tasks, Dependencies, and other models have project_id or
        # predecessor__project_id.
        model = qs.model
        field_names = {f.name for f in model._meta.get_fields()}

        if "project" in field_names:
            return qs.filter(project_id__in=member_project_ids)
        if "predecessor" in field_names:
            # Dependency: filter through predecessor's project
            return qs.filter(predecessor__project_id__in=member_project_ids)
        # Project itself — filter by PK membership, excluding soft-deleted
        # projects. Without is_deleted=False a soft-deleted project still
        # resolves on retrieve/list/update/destroy (the membership row survives
        # the project's soft-delete), leaving a "zombie" project reachable at its
        # old URL — the same defect the explicit is_deleted=False guard prevents
        # on every other project lookup (#1111).
        if model.__name__ == "Project":
            if self.action_reads_workspace_visible():
                return qs.filter(project_record_q(self.request))
            return qs.filter(pk__in=member_project_ids, is_deleted=False)
        # No recognizable project path. Fail closed unless the viewset explicitly
        # declared the model non-project-scoped (Calendars are org-level shared
        # resources; M2 decision: accept for the OSS single-tenant model).
        if self.unscoped_queryset:
            return qs
        return qs.none()
