"""The shared task-filter vocabulary: one definition of every key (ADR-1697).

``GET /tasks/`` rows, its ``ids_only`` match set (what the Grid, Board and Schedule read)
and the MCP ``list_tasks`` tool all resolve these keys through
:func:`apply_shared_filters`, so "overdue" or "blocked" cannot mean two things on two
surfaces.

Rules every key follows:

* **A key only narrows.** Each filter composes on the membership-scoped queryset, so it
  can never add a row. An id the caller cannot see, or that does not exist, matches
  nothing and is not an error: the answer must not tell the two apart.
* **A malformed value is a 400 naming the parameter**, never an ignored filter. Rows
  returned under a filter that was silently dropped read as an answer to the question.
* **Values OR within a key, keys AND with each other.**
* **No annotations and no joins**, only plain predicates and ``Exists``. The pagination
  count and the id set run on the unannotated queryset, and a join would need a
  ``.distinct()`` that ``Task.Meta.ordering`` silently defeats.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Callable
from typing import Any, NoReturn

from django.db.models import Exists, OuterRef, Q, QuerySet
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter
from rest_framework import serializers
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.filters import search_smart_split
from rest_framework.request import Request

from trueppm_api.apps.projects.models import (
    Dependency,
    GovernanceClass,
    Project,
    Task,
    TaskLabel,
    TaskStatus,
)

INVALID_FILTER_VALUE_CODE = "invalid_filter_value"

OTHER_USER_OWNER_MESSAGE = (
    "Only a workspace Admin can filter by another person's user id. Use `me`, or the "
    "`resource_id` from the task's `assignments`."
)

#: Longest accepted ``q``. Every whitespace-separated term is its own ``ILIKE``, so an
#: unbounded string is an unbounded number of scans.
MAX_TEXT_LENGTH = 200

#: Spellings that predate the shared vocabulary. They also narrow the detail routes,
#: which the canonical spellings deliberately do not: a view's ``?q=`` copied onto
#: ``/tasks/{id}/`` must not turn an existing task into a 404.
_PRE_CANONICAL_KEYS = ("status", "sprint", "is_critical", "mine", "labels")

_TRUE_TOKENS = ("1", "true")
_FALSE_TOKENS = ("0", "false")

# A user primary key. Bounded so an over-long number is refused here rather than
# overflowing the integer comparison in the database.
_USER_ID = re.compile(r"[0-9]{1,18}")

# A task reference as every screen prints it: ``T-10``, or ``PLAT-T-10`` with the
# project key. Nine digits, as ``GET /resolve/`` bounds it.
_TASK_REF = re.compile(r"(?:(?P<key>.+)-)?T-(?P<n>[0-9]{1,9})", re.IGNORECASE)


def _refuse(name: str, message: str) -> NoReturn:
    raise ValidationError({name: message}, code=INVALID_FILTER_VALUE_CODE)


def _raw_values(params: Any, name: str) -> list[str]:
    """Every non-blank occurrence of ``name``, trimmed. A blank value means "not given"."""
    getlist = getattr(params, "getlist", None)
    raw = getlist(name) if getlist is not None else [params.get(name) or ""]
    return [value.strip() for value in raw if value.strip()]


def _single(params: Any, name: str) -> str | None:
    """The value of a key that takes one, refusing two different values for it.

    Django would keep the last and drop the rest without a word.
    """
    values = list(dict.fromkeys(_raw_values(params, name)))
    if len(values) > 1:
        _refuse(name, "Give this parameter one value.")
    return values[0] if values else None


def _multi(params: Any, name: str) -> list[str]:
    """The values of a multi-value key, comma-separated, repeated, or both."""
    raw = _raw_values(params, name)
    values = [part.strip() for chunk in raw for part in chunk.split(",") if part.strip()]
    if raw and not values:
        _refuse(name, "Give at least one value.")
    return list(dict.fromkeys(values))


def _uuid(name: str, value: str, message: str) -> uuid.UUID:
    try:
        return uuid.UUID(value)
    except ValueError:
        _refuse(name, message)


def flag_is_on(params: Any, name: str) -> bool:
    """Whether an on/off request option is on. Off, blank and absent are all ``False``."""
    value = (_single(params, name) or "").lower()
    if value and value not in _TRUE_TOKENS + _FALSE_TOKENS:
        _refuse(name, "Unknown value. Valid values: 1, true, 0, false.")
    return value in _TRUE_TOKENS


def _set_filter(params: Any, name: str) -> bool:
    """Whether a present-or-absent filter (``critical=1``) is set.

    ``0`` is refused rather than read as "off": it could equally mean "only the rows
    that are not", and either guess returns a confident wrong set.
    """
    value = _single(params, name)
    if value is None:
        return False
    if value.lower() not in _TRUE_TOKENS:
        _refuse(name, "Unknown value. Valid values: 1, true. Leave it out to turn the filter off.")
    return True


def _require_agent_area(request: Request, area: str) -> None:
    """Refuse an agent a filter on data its capability scope withholds from the rows.

    The task serializer drops these fields for such an agent; filtering on them would
    hand back the same fact one bit per request.
    """
    from trueppm_api.apps.access.permissions import _mark_policy_refusal
    from trueppm_api.apps.projects.agent_scope import (
        AGENT_AREA_LABELS,
        AGENT_SCOPE_MESSAGE,
        agent_lacks_read,
    )

    if agent_lacks_read(request, area):
        _mark_policy_refusal(request, "capability_scope")
        raise PermissionDenied(AGENT_SCOPE_MESSAGE.format(area=AGENT_AREA_LABELS[area].lower()))


def task_is_blocked_expr() -> Exists:
    """True when any live predecessor is not COMPLETE: the serialized ``is_blocked``."""
    return Exists(
        Dependency.objects.filter(successor=OuterRef("pk"), is_deleted=False).exclude(
            predecessor__status=TaskStatus.COMPLETE
        )
    )


def _text_term(term: str) -> Q:
    """One ``q`` term: in the task name, or the task's own printed reference.

    A reference matches whole. ``T-1`` is one task, not every task from T-10 to T-19, and
    a bare ``10`` stays a name search because a number in a name is the likelier meaning.
    """
    named = Q(name__icontains=term)
    ref = _TASK_REF.fullmatch(term)
    if ref is None:
        return named
    # Stored as zero-padded hex of the sequence number the reference shows in decimal.
    is_task = Q(short_id=f"{int(ref['n']):08X}")
    if ref["key"]:
        is_task &= Q(project__in=Project.objects.filter(code__iexact=ref["key"]))
    return named | is_task


def _by_text(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    """``q``: every term matches the task (:func:`_text_term`), split as ``search`` splits."""
    text = _single(params, "q")
    if text is None:
        return qs
    if len(text) > MAX_TEXT_LENGTH:
        _refuse("q", f"Must be at most {MAX_TEXT_LENGTH} characters.")
    for term in search_smart_split(text):  # type: ignore[arg-type]  # stub says list[str]
        qs = qs.filter(_text_term(term))
    return qs


def _by_owner(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    """``owner`` (and ``mine=true``): the task has an assignment held by any given person.

    ``Resource.user`` is the only identity test: a resource with no linked user never
    matches a user, even on an equal email, because email is mutable and not an identity.
    Such a resource is still a real owner on the plan, so it can be named by its own
    resource id, which is also the only owner id a task row carries.
    """
    from trueppm_api.apps.resources.models import TaskResource
    from trueppm_api.apps.workspace.permissions import is_workspace_admin

    held = TaskResource.objects.filter(task=OuterRef("pk"))
    mine = params.get("mine")
    if mine and mine.lower() in _TRUE_TOKENS:
        qs = qs.filter(Exists(held.filter(resource__user_id__in=[request.user.pk])))

    owners = _multi(params, "owner")
    if not owners:
        return qs
    user_ids: set[Any] = set()
    resource_ids: set[uuid.UUID] = set()
    for value in owners:
        if value == "me":
            user_ids.add(request.user.pk)
        elif _USER_ID.fullmatch(value):
            user_ids.add(int(value))
        else:
            resource_ids.add(
                _uuid("owner", value, "Each owner must be `me`, a user id or a resource UUID.")
            )
    if resource_ids or user_ids != {request.user.pk}:
        # The caller's own assignments are Schedule data (My Work serves them); anyone
        # else's are what the row's `assignments` field withholds.
        _require_agent_area(request, "resources")
    if user_ids - {request.user.pk} and not is_workspace_admin(request.user):
        # Which account a resource is linked to is readable by workspace Admins only.
        # Every other user id gets this answer, existing or not.
        raise PermissionDenied(OTHER_USER_OWNER_MESSAGE)
    return qs.filter(
        Exists(held.filter(Q(resource__user_id__in=user_ids) | Q(resource_id__in=resource_ids)))
    )


def _by_status(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    statuses = _multi(params, "status")
    if not statuses:
        return qs
    if not set(statuses) <= set(TaskStatus.values):
        _refuse("status", f"Unknown value. Valid values: {', '.join(TaskStatus.values)}.")
    return qs.filter(status__in=statuses)


def _by_governance_class(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    """``governance_class``: the stored label (ADR-1794), so ``hybrid`` rows can be found."""
    values = _multi(params, "governance_class")
    if not values:
        return qs
    if not set(values) <= set(GovernanceClass.values):
        _refuse(
            "governance_class",
            f"Unknown value. Valid values: {', '.join(GovernanceClass.values)}.",
        )
    return qs.filter(governance_class__in=values)


def _by_label(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    """``label`` (alias ``labels``): the task carries any of the given live labels.

    A deleted label is not on the row the caller reads, so it matches nothing.
    """
    for name in ("label", "labels"):
        label_ids = [
            _uuid(name, value, "Each label must be a valid UUID.") for value in _multi(params, name)
        ]
        if label_ids:
            qs = qs.filter(
                Exists(
                    TaskLabel.objects.filter(
                        task=OuterRef("pk"), label_id__in=label_ids, label__is_deleted=False
                    )
                )
            )
    return qs


def _by_due(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    """``due=overdue``: judged on each row's own project's clock."""
    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.scheduling.services import overdue_q, project_todays

    due = _single(params, "due")
    if due is None:
        return qs
    if due != "overdue":
        _refuse("due", "Unknown value. Valid values: overdue.")
    # The projects come from the request, never from ``qs`` as a subquery: ``is_phase`` and
    # ``is_cpm_rollup`` put raw SQL in it that names its own table, which a subquery
    # renames. ``qs`` is already membership-scoped, so this only picks the clocks to read.
    project = params.get("project")
    project_ids: Any = (
        [project]
        if project
        else ProjectMembership.objects.filter(
            user_id__in=[request.user.pk], is_deleted=False, project__is_deleted=False
        ).values("project_id")
    )
    return qs.filter(overdue_q(project_todays(project_ids)))


def _by_sprint(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    """``sprint``: one sprint's tasks, or ``none`` for tasks in no sprint (ADR-0037)."""
    sprint = _single(params, "sprint")
    if sprint is None:
        return qs
    if sprint == "none":
        return qs.filter(sprint__isnull=True)
    return qs.filter(sprint_id=_uuid("sprint", sprint, "Must be a sprint UUID or `none`."))


def _by_epic(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    epic = _single(params, "epic")
    if epic is None:
        return qs
    return qs.filter(parent_epic_id=_uuid("epic", epic, "Must be an epic's task UUID."))


def _by_critical(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    is_critical = params.get("is_critical")
    if is_critical is not None:
        qs = qs.filter(is_critical=is_critical.lower() in _TRUE_TOKENS)
    return qs.filter(is_critical=True) if _set_filter(params, "critical") else qs


def _by_blocked(qs: QuerySet[Task], params: Any, request: Request) -> QuerySet[Task]:
    """``blocked=1``: waiting on an unfinished predecessor, or flagged blocked by a person.

    Reads whether a reason exists, never its text. That the flag is up is the shared
    triage signal every member sees; the words are private to the assignee.
    """
    if not _set_filter(params, "blocked"):
        return qs
    _require_agent_area(request, "dependencies")
    return qs.filter(Q(task_is_blocked_expr()) | ~Q(blocked_reason=""))


_Filter = Callable[[QuerySet[Task], Any, Request], QuerySet[Task]]

#: Canonical key -> its one implementation.
SHARED_FILTERS: dict[str, _Filter] = {
    "q": _by_text,
    "owner": _by_owner,
    "status": _by_status,
    "label": _by_label,
    "governance_class": _by_governance_class,
    "due": _by_due,
    "sprint": _by_sprint,
    "epic": _by_epic,
    "critical": _by_critical,
    "blocked": _by_blocked,
}


def apply_shared_filters(
    qs: QuerySet[Task], request: Request, *, canonical: bool = True
) -> QuerySet[Task]:
    """Narrow ``qs`` by every shared filter key on the request.

    Args:
        qs: A queryset already scoped to what the caller may read.
        request: The request whose query string carries the keys.
        canonical: Pass ``False`` off the list route to honor only the spellings that
            predate the vocabulary (see ``_PRE_CANONICAL_KEYS``).

    Raises:
        ValidationError: A value is malformed; the body names the parameter.
        PermissionDenied: An agent filtered on data its scope withholds.
    """
    params: Any = request.query_params
    if not canonical:
        params = {key: params[key] for key in _PRE_CANONICAL_KEYS if key in params}
    for narrow in SHARED_FILTERS.values():
        qs = narrow(qs, params, request)
    return qs


class TaskMatchIdsSerializer(serializers.Serializer[Any]):
    """The ``ids_only=1`` answer: which of a project's tasks match, and how many."""

    count = serializers.IntegerField(help_text="How many tasks match; always the length of `ids`.")
    ids = serializers.ListField(
        child=serializers.UUIDField(),
        help_text="Every matching task id, unpaginated, in the list's default (WBS) order.",
    )


def _parameter(name: str, description: str, **kwargs: Any) -> OpenApiParameter:
    kwargs.setdefault("type", OpenApiTypes.STR)
    return OpenApiParameter(
        name=name,
        location=OpenApiParameter.QUERY,
        required=False,
        description=description,
        **kwargs,
    )


#: The published declaration of every shared key and its older spelling.
SHARED_FILTER_PARAMETERS: list[OpenApiParameter] = [
    _parameter(
        "q",
        "Text filter. Every word must appear in the task name (case-insensitive; quote a "
        "phrase to keep it together) or be the task's own reference, `T-10` or `PLAT-T-10`, "
        f"which matches whole. At most {MAX_TEXT_LENGTH} characters.",
    ),
    _parameter(
        "owner",
        "Comma-separated owners; returns tasks assigned to ANY of them. Each is `me` (the "
        "caller), a resource UUID (the `resource_id` on a task's `assignments`), or a user "
        "id. An unknown resource matches nothing; a malformed value is a 400. Another "
        "person's user id needs a workspace Admin and is a 403 for everyone else, because "
        "which account a resource is linked to is not readable by other members. An agent "
        "without Resources read gets a 403 for anyone but `me`.",
    ),
    _parameter(
        "status",
        "Comma-separated task statuses; returns tasks in ANY of them. Exact and "
        f"case-sensitive, from: {', '.join(f'`{value}`' for value in TaskStatus.values)}. "
        "An unknown value is a 400.",
    ),
    _parameter(
        "label",
        "Comma-separated label UUIDs; returns tasks carrying ANY of them. A malformed "
        "UUID is a 400.",
    ),
    _parameter(
        "governance_class",
        "Comma-separated governance labels; returns tasks holding ANY of them. Exact and "
        "case-sensitive, from: `flow`, `gated`, `hybrid`. An unknown value is a 400. "
        "`hybrid` is deprecated as a value to set (use `flow` or `gated`); filter by it "
        "to find the tasks that still hold it.",
    ),
    _parameter(
        "due",
        "`overdue` returns tasks whose computed finish (`early_finish`) is before today on "
        "the project's own clock and whose status is not `COMPLETE`. Phases and drawer "
        "subtasks are judged like any row; add `is_cpm_rollup=false&is_subtask=false` to "
        "get the set the project overview's late count uses.",
        enum=["overdue"],
    ),
    _parameter(
        "sprint",
        "A sprint UUID returns only tasks in that sprint; the literal `none` returns only "
        "tasks in no sprint. Anything else is a 400.",
    ),
    _parameter(
        "epic",
        "An epic's task UUID; returns the tasks whose `parent_epic` it is.",
        type=OpenApiTypes.UUID,
    ),
    _parameter(
        "critical",
        "`1` or `true` returns only tasks whose `is_critical` is true. Any other value is "
        "a 400; leave it out to turn the filter off.",
        enum=["1", "true"],
    ),
    _parameter(
        "blocked",
        "`1` or `true` returns only blocked tasks: `is_blocked` is true (an unfinished "
        "predecessor), or a person has flagged the task blocked. Any other value is a "
        "400. An agent without Dependencies read gets a 403.",
        enum=["1", "true"],
    ),
    _parameter(
        "ids_only",
        "`1` or `true` answers `{count, ids}` instead of rows: every matching task id in "
        "one unpaginated response. Requires `project`. Paging and ordering parameters are "
        "ignored.",
        type=OpenApiTypes.BOOL,
    ),
    _parameter(
        "is_critical",
        "Filter to critical-path tasks when true (true/1). `critical=1` is the shared "
        "filter key; use this one with `false` for the tasks that are not critical.",
        type=OpenApiTypes.BOOL,
    ),
    _parameter(
        "mine",
        "When true (true/1), return only tasks the requesting user is assigned to (via "
        "Resource.user; an unlinked resource never matches). Same as `owner=me`.",
        type=OpenApiTypes.BOOL,
    ),
    _parameter(
        "labels",
        "Older spelling of `label`, still accepted. Comma-separated label UUIDs. Returns "
        "tasks carrying ANY of the given labels (OR), mirroring the board's label facet. "
        "Labels are project-scoped, so matches stay within projects you can see. A "
        "malformed UUID returns 400.",
    ),
]
