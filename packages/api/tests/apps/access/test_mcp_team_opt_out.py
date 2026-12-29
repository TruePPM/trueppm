"""Tests for the team-level MCP opt-out (#2482, ADR-0678).

The control: a team (project) can block agent-token reads of its own data, and no
scope above it can re-enable them. Covered here:

  * **Conformance** — every ``McpReadableViewMixin`` subclass declares an
    ``mcp_scope``, and an undeclared view fails *closed*. This is the test that
    stops a future MCP-readable view from silently joining the surface unfiltered.
  * **PATH guard** — each project-scoped ``APIView`` 403s for an opted-out project.
    These run per-endpoint on purpose: the guard resolves the project from a URL
    kwarg, and only an end-to-end call proves each route's kwarg actually resolves.
  * **Collection filtering** — list endpoints withhold rows rather than 403, and
    the detail route of an opted-out object 404s.
  * **Program aggregates (threat-model T1)** — the five ``ProgramViewSet`` detail
    actions that read *child project* data. This is the bypass a guard-plus-queryset
    design would have left open, so each gets a direct regression test.
  * **Restrictive-only cascade** — a workspace/program "on" can never override a
    project's "off"; ``None`` means no opinion, never yes.
  * **T6 self-re-enable** — a read-only token cannot ``PATCH`` ``mcp_enabled``, so
    the agent cannot lift the control that restrains it.
  * **T7 privilege** — a Scheduler cannot flip the switch; Admin+ can.
  * **Human callers are never affected**, on any of the above.
"""

from __future__ import annotations

import secrets
from collections.abc import Iterator
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIClient, APIRequestFactory

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.permissions import (
    McpProjectEnabled,
    McpReadableViewMixin,
    McpScope,
)
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.mcp_settings import (
    resolve_inherited_mcp_enabled,
    resolve_mcp_enabled,
)
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Program,
    Project,
)
from trueppm_api.apps.workspace.models import Workspace

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures / helpers
# ---------------------------------------------------------------------------


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def owner(db: object) -> Any:
    return User.objects.create_user(username="optout_owner", password="pw")


@pytest.fixture
def program(db: object, owner: Any) -> Program:
    prog = Program.objects.create(name="Prog")
    # Program membership is independent of project membership (ADR-0070); without
    # it ProgramViewSet.get_object() 404s and the aggregate tests would pass
    # vacuously — never reaching the code they exist to exercise.
    ProgramMembership.objects.create(program=prog, user=owner, role=Role.OWNER)
    return prog


@pytest.fixture
def project(calendar: Calendar, owner: Any, program: Program) -> Project:
    """An OWNER-membered project — so a 403 can only come from the opt-out.

    The name is deliberately distinctive: the aggregate-leak tests substring-search
    the whole serialized payload, and a short name like "P" matches inside unrelated
    values ("WORKSPACE"), producing a false failure.
    """
    proj = Project.objects.create(
        name="ZebraOptedOutProj", start_date=date(2026, 4, 1), calendar=calendar, program=program
    )
    ProjectMembership.objects.create(project=proj, user=owner, role=Role.OWNER)
    return proj


@pytest.fixture
def other_project(calendar: Calendar, owner: Any, program: Program) -> Project:
    """A second member project in the same program — the row that must survive."""
    proj = Project.objects.create(
        name="QuokkaOpenProj", start_date=date(2026, 4, 1), calendar=calendar, program=program
    )
    ProjectMembership.objects.create(project=proj, user=owner, role=Role.OWNER)
    return proj


def _mint_personal(owner: Any) -> tuple[ApiToken, str]:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    token = ApiToken.objects.create(
        owner=owner,
        name="personal-token",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=[SCOPE_MCP_READ],
    )
    return token, raw


def _agent(owner: Any) -> APIClient:
    _, raw = _mint_personal(owner)
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def _human(owner: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=owner)
    return client


def _opt_out(project: Project) -> None:
    project.mcp_enabled = False
    project.save(update_fields=["mcp_enabled"])


# ---------------------------------------------------------------------------
# Conformance — no view may silently join the MCP surface undeclared
# ---------------------------------------------------------------------------


def _all_mcp_views() -> list[type]:
    """Every concrete ``McpReadableViewMixin`` subclass, via the URLconf.

    Importing the URLconf guarantees every view module is loaded, so
    ``__subclasses__`` is complete — a subclass in a module nobody imported would
    otherwise be invisible to this test and defeat its purpose.
    """
    import django.urls  # noqa: F401  — force URLconf import so all view modules load
    from django.urls import get_resolver

    # Touch url_patterns to force the URLconf (and therefore every view module)
    # to import; bound to a name because a bare attribute access reads as dead code.
    _loaded = get_resolver().url_patterns
    assert _loaded is not None

    seen: list[type] = []

    def walk(cls: type) -> None:
        for sub in cls.__subclasses__():
            if sub not in seen:
                seen.append(sub)
            walk(sub)

    walk(McpReadableViewMixin)
    return seen


def test_every_mcp_readable_view_declares_a_scope() -> None:
    """ADR-0678: declare-or-deny. An undeclared view is denied at runtime; this
    test makes that surface in CI rather than as a support ticket."""
    undeclared = [v.__name__ for v in _all_mcp_views() if getattr(v, "mcp_scope", None) is None]
    assert not undeclared, (
        "These McpReadableViewMixin subclasses do not declare an mcp_scope, so agent "
        f"reads on them fail closed (ADR-0678): {undeclared}. Pick a McpScope value — "
        "PATH, QUERYSET, AGGREGATE, or NO_PROJECT_DATA — and read the enum docstring "
        "for which mechanism each selects."
    )


def test_declared_scopes_are_valid_members() -> None:
    for view in _all_mcp_views():
        scope = getattr(view, "mcp_scope", None)
        assert isinstance(scope, McpScope), f"{view.__name__} declares {scope!r}"


def test_get_permissions_overrides_still_append_the_mcp_guards() -> None:
    """A view that overrides ``get_permissions`` must re-append ``mcp_token_guards()``.

    The mixin adds the MCP guards *in* ``get_permissions``, so an override that
    returns its own list silently drops every one of them — not just the team
    opt-out, but the scope/owner checks and the instance-wide kill switch
    (ADR-0497) too. ``BoardColumnConfigView`` shipped with exactly this defect and
    was found by this suite; the source-level assertion is what keeps it fixed,
    because the failure mode is a view being *more* permissive than intended and
    therefore invisible to any test that only checks happy paths.
    """
    import inspect

    offenders = []
    for view in _all_mcp_views():
        own = view.__dict__.get("get_permissions")
        if own is None:
            continue  # inherits the mixin's — guards applied by construction
        if "mcp_token_guards" not in inspect.getsource(own):
            offenders.append(view.__name__)
    assert not offenders, (
        "These MCP-readable views override get_permissions without re-appending "
        f"self.mcp_token_guards(), so NO MCP token guard applies to them: {offenders}. "
        "Return [*your_rbac_list, *self.mcp_token_guards()]."
    )


# ---------------------------------------------------------------------------
# #3001 — the general @action seam rule (replaces the grep-and-review obligation)
# ---------------------------------------------------------------------------
#
# ADR-0678 T3 records that the conformance test above cannot see `@action` routes
# and calls this "a grep + review obligation". That obligation failed twice:
# eleven SprintViewSet actions (#2995) and three more (#3001). A control that has
# failed twice is not a control, so the obligation is replaced by this rule.
#
# The rule is a POSITIVE one — every GET-capable `@action` on a QUERYSET- or
# AGGREGATE-scoped view must reach its rows through a seam that carries the
# opt-out — rather than a negative "no bare manager" one. A negative rule cannot
# be written accurately: `working_calendars_preview` legitimately re-fetches with
# `Project.objects...get(pk=obj.pk)` *after* `self.get_object()` gated it, and two
# other actions merely name `Project.objects` inside prose warning against it.
# Absence of a seam, by contrast, is unambiguous: it is exactly the shape all
# fourteen drifted sites had.

_MCP_SEAMS = (
    "self.get_object()",
    "self.get_queryset()",
    "super().get_queryset()",
    "self.filter_queryset(",
    "self._mcp_filter_queryset(",
)

# Actions that read no project-scoped rows at all, so no seam applies. Each entry
# is a security decision and must carry its reason — this list is the one place a
# route can leave the rule, so it has to be readable as a claim someone made.
_NO_PROJECT_ROWS: dict[str, str] = {
    "ProgramViewSet.samples": (
        "Reads the bundled seed fixtures shipped in the package directory "
        "(projects.seed.samples), not the database. No project row is touched."
    ),
    "ProgramViewSet.download_sample": (
        "Streams a bundled fixture file's bytes by registry key. Same source as "
        "`samples`; the key never becomes a path and never reaches the ORM."
    ),
}


def _code_without_prose(src: str) -> str:
    """``src`` with comments and docstrings removed.

    Needed because three actions *name* ``Project.objects`` in a comment or
    docstring explaining why they do not use it, and one names a seam it does not
    call. A text rule that reads prose as code gets both directions wrong.
    """
    import io
    import token as token_mod
    import tokenize

    out: list[str] = []
    prev_type = token_mod.INDENT
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(src).readline))
    except (tokenize.TokenError, IndentationError):
        # An action's source is a dedented fragment; if it will not tokenize,
        # fall back to the raw text rather than skipping the check entirely.
        return src
    for tok in tokens:
        if tok.type == tokenize.COMMENT:
            continue
        # A STRING in statement position (after NEWLINE/INDENT/DEDENT) is a
        # docstring, not a value.
        if tok.type == tokenize.STRING and prev_type in (
            tokenize.NEWLINE,
            tokenize.NL,
            token_mod.INDENT,
            token_mod.DEDENT,
        ):
            prev_type = tok.type
            continue
        # Joined without separators so a seam survives the tokenizer intact
        # (``self`` ``.`` ``get_object`` ``(`` ``)`` → ``self.get_object()``), with a
        # newline at each *logical* statement break so two adjacent statements cannot
        # be spliced into a seam neither of them contains. NL — a physical line break
        # inside brackets — is dropped rather than kept, because black wraps
        # ``super().get_queryset()`` across lines and a kept NL would split the seam.
        if tok.type == tokenize.NEWLINE:
            out.append("\n")
        elif tok.type != tokenize.NL:
            out.append(tok.string)
        prev_type = tok.type
    return "".join(out)


def _reaches_a_seam(view: type, func: Any, _depth: int = 1) -> bool:
    """True when ``func`` reaches its rows through an opt-out-carrying seam.

    Resolution is transitive by one level through ``self._helper()`` calls, because
    that is how the two viewsets that got this right actually spell it:
    ``SprintViewSet`` funnels fifteen actions through ``self._sprint_or_404()`` and
    ``TaskViewSet.trash`` re-applies the filter around ``self._trashed_task_queryset()``.
    A rule that only read the action body would fail every one of them and be
    switched off within a week.
    """
    import inspect
    import re as _re

    code = _code_without_prose(inspect.getsource(func))
    if any(seam in code for seam in _MCP_SEAMS):
        return True
    if _depth <= 0:
        return False
    for helper_name in set(_re.findall(r"self\.(_\w+)\s*\(", code)):
        helper = getattr(view, helper_name, None)
        if helper is None or not callable(helper):
            continue
        try:
            if _reaches_a_seam(view, helper, _depth - 1):
                return True
        except (TypeError, OSError):
            continue
    return False


def _get_actions(view: type) -> list[tuple[str, Any]]:
    """Every ``@action``-decorated method on ``view`` that answers GET."""
    found: list[tuple[str, Any]] = []
    for name in dir(view):
        func = getattr(view, name, None)
        mapping = getattr(func, "mapping", None)
        if mapping and "get" in mapping:
            found.append((name, func))
    return found


def test_every_mcp_action_read_reaches_a_filtered_seam() -> None:
    """No GET ``@action`` on a QUERYSET/AGGREGATE view may resolve rows unfiltered.

    For these two scopes ``McpProjectEnabled.has_permission`` returns ``True``
    unconditionally — the queryset is the *only* enforcement point — so an action
    that resolves from a bare manager serves a project that opted out of agent
    reads. That is a consent bypass, not an access-control slip, and
    ``check_object_permissions`` cannot catch it because ``McpProjectEnabled``
    defines no ``has_object_permission``.
    """
    offenders: list[str] = []
    for view in _all_mcp_views():
        if getattr(view, "mcp_scope", None) not in (McpScope.QUERYSET, McpScope.AGGREGATE):
            continue
        for name, func in _get_actions(view):
            route = f"{view.__name__}.{name}"
            if route in _NO_PROJECT_ROWS:
                continue
            if not _reaches_a_seam(view, func):
                offenders.append(route)
    assert not offenders, (
        "These GET @action routes resolve their rows without passing through a seam "
        f"that carries the ADR-0678 agent opt-out: {sorted(offenders)}. Resolve through "
        "self.get_object() / self.get_queryset() / super().get_queryset(), or — when the "
        "action deliberately bypasses get_queryset() to reach rows it hides (trash, "
        "tombstones) — re-apply self._mcp_filter_queryset() explicitly, as "
        "TaskViewSet.trash and ProjectViewSet.trash do. If the action reads no "
        "project-scoped rows at all, add it to _NO_PROJECT_ROWS with the reason."
    )


def test_no_project_rows_allowlist_has_no_stale_entries() -> None:
    """An allowlisted route that no longer exists is a claim nobody is checking."""
    live = {
        f"{view.__name__}.{name}" for view in _all_mcp_views() for name, _ in _get_actions(view)
    }
    stale = sorted(set(_NO_PROJECT_ROWS) - live)
    assert not stale, f"_NO_PROJECT_ROWS names routes that no longer exist: {stale}"


@pytest.mark.django_db
def test_undeclared_view_fails_closed(project: Project, owner: Any) -> None:
    """The property the conformance test protects: forgetting denies, never admits."""
    token, _ = _mint_personal(owner)
    request = APIRequestFactory().get("/")
    request.auth = token  # type: ignore[attr-defined]

    class _Undeclared:
        mcp_scope = None
        kwargs: dict[str, Any] = {}  # noqa: RUF012

    assert McpProjectEnabled().has_permission(request, _Undeclared()) is False  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# PATH guard — one case per project-scoped route
# ---------------------------------------------------------------------------


_PATH_ROUTES = [
    "overview/",
    "board-config/",
    "sprint-health/",
    "forecast/",
    "sprint-forecast/",
    "velocity/",
    "monte-carlo/latest/",
    "schedule/derivation/",
    "schedule/driving-chain/",
    "schedule/feasibility/",
    "critical-downstream/",
    "allocation-check/",
]


@pytest.mark.django_db
@pytest.mark.parametrize("suffix", _PATH_ROUTES)
def test_path_scoped_route_refused_when_opted_out(
    project: Project, owner: Any, suffix: str
) -> None:
    """Each PATH view resolves its project from a URL kwarg; only an end-to-end call
    proves the kwarg actually resolves (a mis-declared kwarg would 403 everything,
    or — worse before the fix — nothing)."""
    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/projects/{project.pk}/{suffix}")
    assert resp.status_code == 403, f"{suffix} -> {resp.status_code}"


@pytest.mark.django_db
@pytest.mark.parametrize("suffix", _PATH_ROUTES)
def test_path_scoped_route_allowed_when_opted_in(project: Project, owner: Any, suffix: str) -> None:
    """The mirror case — proves the 403 above comes from the opt-out and not from a
    kwarg the guard simply failed to resolve (which would fail closed on every call
    and make the refusal test vacuously green)."""
    resp = _agent(owner).get(f"/api/v1/projects/{project.pk}/{suffix}")
    assert resp.status_code != 403, f"{suffix} -> {resp.status_code}"


@pytest.mark.django_db
@pytest.mark.parametrize("suffix", _PATH_ROUTES)
def test_path_scoped_route_unaffected_for_humans(project: Project, owner: Any, suffix: str) -> None:
    _opt_out(project)
    resp = _human(owner).get(f"/api/v1/projects/{project.pk}/{suffix}")
    assert resp.status_code != 403, f"{suffix} -> {resp.status_code}"


# ---------------------------------------------------------------------------
# Collection filtering — the hole a guard-only design leaves open
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_project_list_withholds_opted_out_row(
    project: Project, other_project: Project, owner: Any
) -> None:
    _opt_out(project)
    resp = _agent(owner).get("/api/v1/projects/")
    assert resp.status_code == 200, resp.data
    ids = {row["id"] for row in resp.data["results"]}
    assert str(project.pk) not in ids
    assert str(other_project.pk) in ids, "the opted-in sibling must survive"


@pytest.mark.django_db
def test_task_collection_query_param_cannot_bypass(
    project: Project, owner: Any, calendar: Calendar
) -> None:
    """The #1712-shaped bypass: the project rides in as a QUERY PARAM, where a
    permission class cannot see it. Row filtering is what closes this."""
    from trueppm_api.apps.projects.models import Task

    Task.objects.create(project=project, name="secret", duration=1)
    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/tasks/?project={project.pk}")
    assert resp.status_code == 200, resp.data
    assert resp.data["results"] == []


@pytest.mark.django_db
def test_task_trash_collection_cannot_bypass(
    project: Project, owner: Any, calendar: Calendar
) -> None:
    """`/tasks/trash/` builds its queryset by hand — re-apply the filter (#2494).

    The trash list deliberately bypasses ``get_queryset``/``filter_queryset`` to reach
    tombstoned rows, which is exactly where both opt-out hooks live. Without an
    explicit re-application it would fail *open*: an opted-out team's deleted task
    names would be readable through the recovery surface.
    """
    from trueppm_api.apps.projects.models import Task

    task = Task.objects.create(project=project, name="secret-deleted", duration=1)
    task.soft_delete()
    _opt_out(project)

    resp = _agent(owner).get(f"/api/v1/tasks/trash/?project={project.pk}")
    assert resp.status_code == 200, resp.data
    assert resp.data["results"] == []

    # The human path is untouched — the control governs agent reads, not the team's own.
    human = _human(owner).get(f"/api/v1/tasks/trash/?project={project.pk}")
    assert [r["name"] for r in human.data["results"]] == ["secret-deleted"]


@pytest.mark.django_db
def test_detail_route_of_opted_out_object_is_not_found(project: Project, owner: Any) -> None:
    """A filtered queryset resolves the object, so an opted-out detail read 404s
    rather than leaking through a path the guard does not cover."""
    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/projects/{project.pk}/")
    assert resp.status_code in (403, 404), resp.status_code


@pytest.mark.django_db
def test_template_divergence_respects_the_opt_out(project: Project, owner: Any) -> None:
    """The divergence digest (#2971) resolves through the filtered queryset like its siblings.

    Added with the endpoint rather than after it: this is exactly the shape #3001 /
    #2995 found repeatedly — a project-detail ``@action`` whose body is correct for
    humans and invisible to the agent opt-out because it looked the project up itself
    instead of through ``get_object()``.
    """
    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/projects/{project.pk}/template-divergence/")
    assert resp.status_code in (403, 404), resp.status_code


@pytest.mark.django_db
def test_template_divergence_unaffected_for_humans(project: Project, owner: Any) -> None:
    """The opt-out governs agents. The team's own read of their own report stays open."""
    _opt_out(project)
    resp = _human(owner).get(f"/api/v1/projects/{project.pk}/template-divergence/")
    assert resp.status_code == 200, resp.status_code


@pytest.mark.django_db
def test_human_list_is_unfiltered(project: Project, other_project: Project, owner: Any) -> None:
    _opt_out(project)
    resp = _human(owner).get("/api/v1/projects/")
    assert resp.status_code == 200, resp.data
    ids = {row["id"] for row in resp.data["results"]}
    assert {str(project.pk), str(other_project.pk)} <= ids


# ---------------------------------------------------------------------------
# Threat-model T1 — program aggregates read CHILD PROJECT data
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize(
    "suffix",
    ["projects/", "rollup/", "schedule/", "task-search/?q=a", "resource-contention/"],
)
def test_program_aggregate_does_not_leak_opted_out_child(
    project: Project, other_project: Project, program: Program, owner: Any, suffix: str
) -> None:
    """ADR-0678 T1: these read the program's CHILD PROJECTS, which the mixin's
    Program-row filter does not reach. The opted-out project's name must not appear
    anywhere in the payload, and the sibling must still be represented."""
    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/programs/{program.pk}/{suffix}")
    assert resp.status_code in (200, 409), f"{suffix} -> {resp.status_code}"
    if resp.status_code != 200:
        return  # contention returns 409 with no schedulable window; nothing to leak
    body = str(resp.data)
    assert str(project.pk) not in body, f"{suffix} leaked the opted-out project id"
    assert project.name not in body, f"{suffix} leaked the opted-out project name"


@pytest.mark.django_db
def test_program_mention_reach_excludes_opted_out_child(
    project: Project, other_project: Project, program: Program, owner: Any
) -> None:
    """ADR-0678 T1 for the sixth program aggregate (#2529, ADR-0697).

    The reach endpoint returns counts only, so the name/id substring assertion the
    parametrized guard above uses cannot detect a leak here — the number itself is
    the payload. A Viewer who exists only inside an opted-out project must not be
    counted for an agent token, while the human read on the same program still sees
    them. The external arm is program-owned with no project FK, so a project-level
    opt-out must leave it untouched.
    """
    from django.contrib.auth import get_user_model

    from trueppm_api.apps.access.models import ExternalStakeholder, ProjectMembership, Role

    user_model = get_user_model()
    hidden_viewer = user_model.objects.create_user(username="mcp_reach_viewer", password="pw")
    ProjectMembership.objects.create(project=project, user=hidden_viewer, role=Role.VIEWER)
    ExternalStakeholder.objects.create(program=program, name="Dana", email="dana@client.com")
    _opt_out(project)

    agent = _agent(owner).get(f"/api/v1/programs/{program.pk}/mention-reach/")
    human = _human(owner).get(f"/api/v1/programs/{program.pk}/mention-reach/")

    assert agent.status_code == 200, agent.data
    assert human.status_code == 200, human.data
    assert human.data["viewer_member_count"] == 1
    assert agent.data["viewer_member_count"] == 0, "opted-out project's Viewer was counted"
    # Program-owned rows are governed by the program's own denial, not a child's.
    assert agent.data["external_stakeholder_count"] == 1


@pytest.mark.django_db
def test_program_schedule_drops_rather_than_redacts(
    project: Project, program: Program, owner: Any
) -> None:
    """The redaction path (ExternalTaskCard) still exposes task titles and CPM
    dates — the right answer for a project the caller merely cannot read, and the
    WRONG answer for one that explicitly withheld consent."""
    from trueppm_api.apps.projects.models import Task

    Task.objects.create(project=project, name="confidential-milestone", duration=1)
    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 200, resp.data
    assert "confidential-milestone" not in str(resp.data)


# ---------------------------------------------------------------------------
# Aggregators filter silently rather than refusing wholesale
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_me_search_filters_rather_than_refuses(
    project: Project, other_project: Project, owner: Any
) -> None:
    """One team's opt-out must not blank a contributor's whole cross-project search."""
    from trueppm_api.apps.projects.models import Task

    Task.objects.create(project=project, name="findme-secret", duration=1)
    Task.objects.create(project=other_project, name="findme-open", duration=1)
    _opt_out(project)
    resp = _agent(owner).get("/api/v1/me/search/?q=findme")
    assert resp.status_code == 200, resp.data
    names = {r.get("name") or r.get("title") for r in resp.data["results"]}
    assert "findme-secret" not in names
    assert "findme-open" in names, "the opted-in project's row must still be returned"


@pytest.mark.django_db
def test_me_work_excludes_opted_out_rows(
    project: Project, other_project: Project, owner: Any
) -> None:
    from trueppm_api.apps.projects.models import Task, TaskStatus

    Task.objects.create(
        project=project,
        name="mine-secret",
        duration=1,
        assignee=owner,
        status=TaskStatus.NOT_STARTED,
    )
    Task.objects.create(
        project=other_project,
        name="mine-open",
        duration=1,
        assignee=owner,
        status=TaskStatus.NOT_STARTED,
    )
    _opt_out(project)
    resp = _agent(owner).get("/api/v1/me/work/")
    assert resp.status_code == 200, resp.data
    names = {r["name"] for r in resp.data["results"]}
    assert "mine-secret" not in names
    assert "mine-open" in names


# ---------------------------------------------------------------------------
# #3001 — the three routes the T3 grep-and-review obligation missed
# ---------------------------------------------------------------------------


def _retro_action_item(project: Project, owner: Any, text: str) -> Any:
    """A COMPLETED sprint carrying a retro with one unresolved action item.

    Built through the real models rather than a factory so the shape the two
    endpoints under test actually read (``retro__sprint__project``) is the shape
    the assertions exercise.
    """
    from trueppm_api.apps.projects.models import (
        RetroActionItem,
        Sprint,
        SprintRetro,
        SprintState,
    )

    sprint = Sprint.objects.create(
        project=project,
        name="S-done",
        start_date=date(2026, 3, 1),
        finish_date=date(2026, 3, 14),
        state=SprintState.COMPLETED,
    )
    retro = SprintRetro.objects.create(sprint=sprint, created_by=owner)
    return RetroActionItem.objects.create(retro=retro, text=text)


def _suggest(task: Any, user: Any) -> Any:
    """A PENDING retro suggestion for ``user`` on ``task``.

    Exercises ``_retro_suggested_rows`` — the *other* of the two row sources the
    payload merges. Both needed their own exclusion: the suggested pass resolves
    the project through ``task__project``, the owned pass through
    ``retro__sprint__project``, so one filter could never have covered both.
    """
    from trueppm_api.apps.projects.models import SuggestionState, TaskSuggestedAssignee

    return TaskSuggestedAssignee.objects.create(
        task=task,
        suggested_user=user,
        suggested_by=user,
        state=SuggestionState.PENDING,
    )


@pytest.mark.django_db
def test_retro_carryover_respects_the_opt_out(project: Project, owner: Any) -> None:
    """``retrospective/carryover`` resolved with the bare manager until #3001.

    It was the last ``get_object_or_404(<own model>, ...)`` on a GET across any
    QUERYSET-scoped viewset — every sibling read already used ``self.get_object()``,
    which is precisely what made it easy to miss by eye.
    """
    _retro_action_item(project, owner, "carryover-secret")
    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/projects/{project.pk}/retrospective/carryover/")
    assert resp.status_code == 404, resp.status_code
    assert "carryover-secret" not in str(resp.data)


@pytest.mark.django_db
def test_retro_carryover_unaffected_for_humans(project: Project, owner: Any) -> None:
    """The opt-out governs agents. A human reading their own project still sees it."""
    _retro_action_item(project, owner, "carryover-secret")
    _opt_out(project)
    type(project).objects.filter(pk=project.pk).update(code="PLAT")
    resp = _human(owner).get(f"/api/v1/projects/{project.pk}/retrospective/carryover/")
    assert resp.status_code == 200, resp.data
    assert [i["text"] for i in resp.data["items"]] == ["carryover-secret"]
    # #3888: the source sprint is cited by its qualified id on the lane.
    assert resp.data["items"][0]["from_sprint_qualified_id"].startswith("PLAT-SP-")


@pytest.mark.django_db
def test_project_trash_collection_cannot_bypass(project: Project, owner: Any) -> None:
    """``/projects/trash/`` is the peer of ``/tasks/trash/`` and had the same hole.

    ``_trashed_queryset`` bypasses ``get_queryset()`` on purpose to reach tombstoned
    rows — and so bypassed both opt-out hooks. The recovery surface would otherwise
    report an opted-out team's project name, code and who deleted it.
    """
    project.name = "trashed-secret"
    project.save(update_fields=["name"])
    project.soft_delete()
    _opt_out(project)

    resp = _agent(owner).get("/api/v1/projects/trash/")
    assert resp.status_code == 200, resp.data
    assert resp.data == []

    human = _human(owner).get("/api/v1/projects/trash/")
    assert [r["name"] for r in human.data] == ["trashed-secret"]


@pytest.mark.django_db
def test_me_work_retro_action_items_exclude_opted_out_project(
    project: Project, other_project: Project, owner: Any
) -> None:
    """``AGGREGATE`` scope gets no automatic row filter — the view must scope by hand.

    ``MeWorkView`` already scoped its paginated rows, ``active_sprints`` and
    ``due_today_count``, but handed ``_me_work_retro_action_items`` only the user, so
    the retro block stayed unfiltered next to three filtered siblings.
    """
    from trueppm_api.apps.projects.models import Task, TaskStatus

    for proj, text in ((project, "retro-secret"), (other_project, "retro-open")):
        item = _retro_action_item(proj, owner, text)
        task = Task.objects.create(
            project=proj,
            name=f"promoted-{text}",
            duration=1,
            assignee=owner,
            status=TaskStatus.NOT_STARTED,
        )
        # `promoted_task_id` is a bare UUIDField, not a FK (no `promoted_task`
        # descriptor exists), so the pk is assigned directly.
        item.promoted_task_id = task.pk
        item.save(update_fields=["promoted_task_id"])
        _suggest(task, owner)

    _opt_out(project)
    resp = _agent(owner).get("/api/v1/me/work/")
    assert resp.status_code == 200, resp.data
    texts = {r["text"] for r in resp.data["retro_action_items"]}
    assert "retro-secret" not in texts, "opted-out project's retro text reached an agent token"
    assert "retro-open" in texts, "the opt-out withheld a project that never opted out"


@pytest.mark.django_db
def test_me_work_signals_exclude_opted_out_project(
    project: Project, other_project: Project, owner: Any
) -> None:
    """``signals.forecast`` reduces over membership, not over the scoped sprint list.

    Found by the `security-review` gate on the #3001 diff, in the same view as the
    retro block. ``MeWorkView`` scoped its rows, ``active_sprints`` and
    ``due_today_count``, and a comment asserted the signals aggregates were scoped
    too "because they derive from active_sprints_list". Two of the four do —
    ``sprint_burndown`` and ``utilization`` take the lead sprint. ``schedule_health``
    and ``forecast`` build their own membership set and never see that list.

    This is not merely an aggregate leak: ``_forecast_signal`` returns the winning
    run's ``project_id`` and ``project_name`` verbatim, so an opted-out project's
    name reached an ``mcp:read`` token whenever its P80 was the latest.
    """
    from trueppm_api.apps.scheduling.models import MonteCarloRun

    MonteCarloRun.objects.create(project=project, n_simulations=100, p80=date(2027, 6, 30))
    MonteCarloRun.objects.create(project=other_project, n_simulations=100, p80=date(2026, 2, 28))

    # Before the opt-out, the agent legitimately sees the later (opted-out) project.
    baseline = _agent(owner).get("/api/v1/me/work/")
    assert baseline.status_code == 200, baseline.data
    assert baseline.data["signals"]["forecast"]["project_name"] == "ZebraOptedOutProj"

    _opt_out(project)
    resp = _agent(owner).get("/api/v1/me/work/")
    assert resp.status_code == 200, resp.data
    forecast = resp.data["signals"].get("forecast")
    assert forecast is not None, "the opt-out blanked a project that never opted out"
    assert forecast["project_name"] == "QuokkaOpenProj", (
        "an opted-out project's name and Monte Carlo P80 reached an agent token"
    )
    assert "ZebraOptedOutProj" not in str(resp.data["signals"])

    # Humans are untouched, as everywhere else in this control.
    human = _human(owner).get("/api/v1/me/work/")
    assert human.data["signals"]["forecast"]["project_name"] == "ZebraOptedOutProj"


@pytest.mark.django_db
def test_me_work_retro_action_items_unaffected_for_humans(project: Project, owner: Any) -> None:
    """The same block stays whole for the human whose token it is."""
    from trueppm_api.apps.projects.models import Task, TaskStatus

    item = _retro_action_item(project, owner, "retro-secret")
    task = Task.objects.create(
        project=project,
        name="promoted",
        duration=1,
        assignee=owner,
        status=TaskStatus.NOT_STARTED,
    )
    item.promoted_task_id = task.pk
    item.save(update_fields=["promoted_task_id"])

    _opt_out(project)
    resp = _human(owner).get("/api/v1/me/work/")
    assert resp.status_code == 200, resp.data
    assert "retro-secret" in {r["text"] for r in resp.data["retro_action_items"]}


# ---------------------------------------------------------------------------
# #3014 — program bulk exports and a child project's opt-out
# ---------------------------------------------------------------------------
#
# ProgramViewSet is AGGREGATE-scoped, so McpProjectEnabled passes unconditionally
# and the mixin's Program branch governs only `program.mcp_enabled`. Both program
# BULK EXPORTS carry every member project's rows verbatim, so an mcp:read token
# could read through the parent exactly what a child team had closed to agents.
#
# #3001 recorded this and deliberately did not decide it. #3014 makes it an
# operator setting: `withhold` (default) refuses the agent, `allow` keeps the old
# program-level-artifact behavior. The sync JSON seed is covered as well as the
# async bundle — the issue named only the bundle, and the seed has the same hole.

_SEED_EXPORT = "export/"
_PROGRAM_EXPORTS = [_SEED_EXPORT, "export/jobs/", "export/jobs/{job_id}/"]


@pytest.fixture
def _export_job(program: Program, owner: Any) -> Iterator[Any]:
    """A SUCCESS export job with a real file behind it, so download reaches its body.

    Built through the model rather than by running the export task: the assertions
    are about who may reach the bytes, and a job stuck in PENDING would 409 before
    the consent guard's outcome could be observed — passing vacuously.
    """
    from django.core.files.base import ContentFile
    from django.core.files.storage import default_storage

    from trueppm_api.apps.projects.models import ExportJobStatus, ProgramExportJob

    # Written under the gitignored `program-exports/` prefix the real export task
    # uses, and deleted on teardown: with the default local storage backend these
    # are real files in the working tree, and a fixture that only creates them
    # leaves one behind per test run.
    path = default_storage.save(
        f"program-exports/{program.pk}.tar.gz", ContentFile(b"archive-bytes")
    )
    job = ProgramExportJob.objects.create(
        program=program,
        requested_by=owner,
        status=ExportJobStatus.SUCCESS,
        file_path=path,
        expires_at=timezone.now() + timedelta(days=1),
    )
    yield job
    default_storage.delete(path)


def _download_url(program: Program, job: Any) -> str:
    return f"/api/v1/programs/{program.pk}/export/jobs/{job.pk}/download/"


@pytest.mark.django_db
def test_program_seed_export_withheld_when_a_child_opted_out(
    project: Project, program: Program, owner: Any
) -> None:
    """The surface #3014's issue did not name: the SYNCHRONOUS JSON seed.

    ``GET /programs/{id}/export/`` dumps the seed across every member project with
    no opt-out consideration at all. It is a GET on an MCP-readable viewset, so it
    was reachable by an ``mcp:read`` token whose owner is program Admin+ — the same
    hole as the bundle, one action over.
    """
    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/programs/{program.pk}/{_SEED_EXPORT}")
    assert resp.status_code == 403, resp.status_code
    assert project.name not in resp.content.decode(errors="ignore")


@pytest.mark.django_db
def test_program_bundle_download_withheld_when_a_child_opted_out(
    project: Project, program: Program, owner: Any, _export_job: Any
) -> None:
    """The surface the issue did name: the pre-built .tar.gz."""
    _opt_out(project)
    resp = _agent(owner).get(_download_url(program, _export_job))
    assert resp.status_code == 403, resp.status_code


@pytest.mark.django_db
def test_program_exports_served_when_no_child_opted_out(
    project: Project, program: Program, owner: Any, _export_job: Any
) -> None:
    """A *person* still gets the export when no team opted out. Since #4928 an agent
    token is refused on every program export route outright (the maintainer ruling),
    so the consent gate is now defense in depth behind that refusal; this proves the
    consent gate does not deny a session unconditionally."""
    human = _human(owner)
    assert human.get(f"/api/v1/programs/{program.pk}/{_SEED_EXPORT}").status_code == 200
    assert human.get(_download_url(program, _export_job)).status_code == 200
    agent = _agent(owner)
    assert agent.get(f"/api/v1/programs/{program.pk}/{_SEED_EXPORT}").status_code == 403
    assert agent.get(_download_url(program, _export_job)).status_code == 403


@pytest.mark.django_db
@override_settings(TRUEPPM_MCP_PROGRAM_EXPORT_POLICY="allow")
def test_allow_policy_restores_the_program_level_artifact_behavior(
    project: Project, program: Program, owner: Any, _export_job: Any
) -> None:
    """The escape hatch: an operator who treats the export as a program-level artifact.

    This is the whole point of making it a setting rather than a ruling — the
    argument for `allow` (a program admin already sees every child's data through
    the program surfaces) is defensible, and ADR-0678 never settled it.
    """
    _opt_out(project)
    # #4928: the policy only widens what the consent gate admits; an agent token is
    # refused before it by the session-only guard, so `allow` no longer reaches an agent.
    agent = _agent(owner)
    assert agent.get(f"/api/v1/programs/{program.pk}/{_SEED_EXPORT}").status_code == 403
    assert agent.get(_download_url(program, _export_job)).status_code == 403
    human = _human(owner)
    assert human.get(f"/api/v1/programs/{program.pk}/{_SEED_EXPORT}").status_code == 200


@pytest.mark.django_db
@pytest.mark.parametrize("policy", ["withhold", "allow"])
def test_program_exports_unaffected_for_humans_under_either_policy(
    project: Project, program: Program, owner: Any, _export_job: Any, policy: str
) -> None:
    """ADR-0678 governs agents, not people. A fix that locked out the program's own
    Admin would be an outage, not a control — and it must hold for BOTH values, since
    the guard is what humans now pass through."""
    _opt_out(project)
    with override_settings(TRUEPPM_MCP_PROGRAM_EXPORT_POLICY=policy):
        human = _human(owner)
        assert human.get(f"/api/v1/programs/{program.pk}/{_SEED_EXPORT}").status_code == 200
        assert human.get(_download_url(program, _export_job)).status_code == 200


@pytest.mark.django_db
def test_job_status_polling_is_not_withheld(
    project: Project, program: Program, owner: Any, _export_job: Any
) -> None:
    """The consent gate withholds only the download; the job list and poll are not behind it.

    The consent gate is not what refuses an agent here any more: since #4928 every
    program export route refuses a token. This pins that a *session* still polls a
    job when a child opted out, which the consent gate must never take away.
    """
    _opt_out(project)
    human = _human(owner)
    assert human.get(f"/api/v1/programs/{program.pk}/export/jobs/").status_code == 200
    assert (
        human.get(f"/api/v1/programs/{program.pk}/export/jobs/{_export_job.pk}/").status_code == 200
    )


@pytest.mark.django_db
def test_withheld_export_discloses_why_to_the_agent(
    project: Project, program: Program, owner: Any
) -> None:
    """A refusal an agent cannot explain gets retried forever.

    The guard marks reason=policy / constraint=capability_scope, and
    ``capability_scope`` is on the ADR-0809 disclosure allow-list, so the caller is
    told which guard fired instead of getting DRF's constant ``default_detail``.

    **The durable operator-side half is now asserted present.** This assertion used to
    read ``not AgentAction.objects.exists()`` — pinning, honestly, that
    ``finalize_response``'s claim to audit refusals was false: under ``ATOMIC_REQUESTS``
    DRF's ``set_rollback()`` discarded the write for every ``APIException``, so no
    refusal from any guard reached the log. #3017 moved the refusal write to after the
    request transaction closes (ADR-0902), and this is the flip that test asked for.
    """
    from trueppm_api.apps.agents.models import (
        AgentAction,
        AgentActionRefusalReason,
        AgentActionVerdict,
        RefusalConstraint,
    )

    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/programs/{program.pk}/{_SEED_EXPORT}")
    assert resp.status_code == 403

    refusal = resp.data.get("refusal") or {}
    assert refusal.get("reason") == "policy"
    assert refusal.get("constraint") == RefusalConstraint.CAPABILITY_SCOPE

    # The wire envelope and the durable row must agree about why the call was refused —
    # they are built from the same marks, and a disagreement between them is the failure
    # mode the taxonomy exists to prevent.
    row = AgentAction.objects.get()
    assert row.verdict == AgentActionVerdict.REFUSED
    assert row.refusal_reason == AgentActionRefusalReason.POLICY
    assert row.refusal_detail.constraint == RefusalConstraint.CAPABILITY_SCOPE


@pytest.mark.django_db
def test_program_own_denial_still_governs_under_allow(
    project: Project, program: Program, owner: Any, _export_job: Any
) -> None:
    """`allow` relaxes only the CHILD question, never the program's own switch.

    Worth pinning: `allow` is the permissive value, and a guard that short-circuits
    before the program's own ``mcp_enabled`` would turn it into a blanket bypass of
    the cascade rather than an answer to one unsettled question.

    The ``project`` fixture keeps this test focused on the ``allow``-policy property
    alone. Before #3022 was fixed, a program with **zero** member projects was not
    withheld at all — the mixin's filter fast-pathed on "has any *project* opted
    out?" and skipped its own ``Program`` branch when the answer was no — so mixing
    that gap into this test would have asserted a different bug than the one
    property this test is responsible for. The zero-member-project case now has its
    own direct regression, ``test_empty_program_denial_is_enforced_for_an_agent``.
    """
    program.mcp_enabled = False
    program.save(update_fields=["mcp_enabled"])
    with override_settings(TRUEPPM_MCP_PROGRAM_EXPORT_POLICY="allow"):
        agent = _agent(owner)
        assert agent.get(f"/api/v1/programs/{program.pk}/{_SEED_EXPORT}").status_code in (403, 404)
        assert agent.get(_download_url(program, _export_job)).status_code in (403, 404)


@pytest.mark.django_db
def test_program_detail_routes_honor_the_program_denial_for_an_agent(
    project: Project, program: Program, owner: Any
) -> None:
    """A denied program is withheld from an agent on its ORDINARY detail routes.

    Not the export routes — those are governed by ``McpProgramExportConsent``, a
    permission class, and are already covered above. This pins the *other* mechanism:
    ``McpReadableViewMixin.filter_queryset`` narrowing the ``Program`` queryset via
    ``exclude(mcp_enabled=False)``, which is what ``retrieve``, ``projects`` and the
    other eighteen detail actions resolve through.

    **Why it exists.** ``ProgramViewSet`` is one of the three MCP-readable viewsets that
    build their queryset from scratch instead of chaining to ``super().get_queryset()``,
    so the mixin's ``get_queryset`` hook is dead code there and ``filter_queryset()`` is
    the *only* seam holding this. ``DetailLookupIgnoresSearchMixin.get_object()``
    (``core/detail_lookup.py``) overrides DRF's resolution to drop the
    search/ordering backends (#3420, #3451); it does so by removing
    those two backends by name rather than bypassing ``filter_queryset()``, precisely so
    this narrowing survives. Nothing pinned that before — the existing opt-out detail
    test covers ``ProjectViewSet``, which chains to super and would stay safe either
    way. Rewrite the mixin's ``get_object()`` as ``get_object_or_404(self.get_queryset(), …)`` and
    this test is what fails.

    The ``project`` fixture pins this alongside a real member project, so it stays
    a regression test for the ``get_object()`` seam specifically rather than for
    the zero-member-project fast-path gap #3022 fixed — that case now has its own
    direct regression, ``test_empty_program_denial_is_enforced_for_an_agent``.
    """
    program.mcp_enabled = False
    program.save(update_fields=["mcp_enabled"])
    agent = _agent(owner)

    assert agent.get(f"/api/v1/programs/{program.pk}/").status_code in (403, 404)
    assert agent.get(f"/api/v1/programs/{program.pk}/projects/").status_code in (403, 404)

    # A human with the same membership is unaffected — ADR-0678 governs agents.
    assert _human(owner).get(f"/api/v1/programs/{program.pk}/").status_code == 200


@pytest.mark.django_db
def test_empty_program_denial_is_enforced_for_an_agent(program: Program, owner: Any) -> None:
    """A denying program with ZERO member projects is still withheld (#3022, fixed).

    ``_mcp_filter_queryset`` used to reach its ``Program`` branch only after
    ``mcp_visible_project_ids`` reported at least one *project* opted out anywhere
    on the instance — a question a program with no member projects can never
    answer yes to, since ``mcp_opted_out_project_ids()`` is a ``Project`` query.
    So a program that denies agent reads for itself, with no children to trip that
    fast path, was served in full: present in ``GET /programs/`` and readable at
    ``GET /programs/{id}/``. ADR-0678's first rule — "any scope may deny for itself
    and everything beneath it" — was not enforced for the empty case.

    Deliberately uses the bare ``program`` fixture (no ``project``/``other_project``)
    so the fast path this bug lived in cannot be sidestepped by an incidental
    membership. Table from the issue, all three rows in one place:

      * ``mcp_enabled=False``, zero member projects → 404 (this test's positive case)
      * ``mcp_enabled=False``, >=1 member project    → 404 (already pinned by
        ``test_program_detail_routes_honor_the_program_denial_for_an_agent``)
      * ``mcp_enabled=True``                          → 200 (this test's negative case)
    """
    program.mcp_enabled = False
    program.save(update_fields=["mcp_enabled"])
    agent = _agent(owner)

    detail = agent.get(f"/api/v1/programs/{program.pk}/")
    assert detail.status_code in (403, 404), detail.status_code

    listing = agent.get("/api/v1/programs/")
    assert listing.status_code == 200, listing.data
    ids = {row["id"] for row in listing.data["results"]}
    assert str(program.pk) not in ids

    # A human with the same membership is unaffected — ADR-0678 governs agents.
    assert _human(owner).get(f"/api/v1/programs/{program.pk}/").status_code == 200

    # Negative control: an `mcp_enabled=True` (still opted-in) empty program must
    # keep being served — this pins the fix to the denial, not to "empty program".
    program.mcp_enabled = True
    program.save(update_fields=["mcp_enabled"])
    agent2 = _agent(owner)
    assert agent2.get(f"/api/v1/programs/{program.pk}/").status_code == 200
    listing2 = agent2.get("/api/v1/programs/")
    assert listing2.status_code == 200, listing2.data
    assert str(program.pk) in {row["id"] for row in listing2.data["results"]}


@pytest.mark.django_db
@override_settings(TRUEPPM_MCP_PROGRAM_EXPORT_POLICY="allwo")
def test_an_unrecognized_policy_falls_back_to_withhold(
    project: Project, program: Program, owner: Any
) -> None:
    """A typo must fail safe, not pick the permissive branch.

    `check_mcp_program_export_policy` makes the typo loud at deploy time; this pins
    what the running instance does in the meantime.
    """
    _opt_out(project)
    assert _agent(owner).get(f"/api/v1/programs/{program.pk}/{_SEED_EXPORT}").status_code == 403


def test_the_policy_check_rejects_an_unrecognized_value() -> None:
    """The boot-time half — an Error, not a Warning: a security policy that is not
    the one the operator wrote is not advisory."""
    from trueppm_api.core.security_checks import validate_mcp_program_export_policy

    assert validate_mcp_program_export_policy("withhold") == []
    assert validate_mcp_program_export_policy("ALLOW") == []  # normalized
    errors = validate_mcp_program_export_policy("allwo")
    assert [e.id for e in errors] == ["trueppm.E009"]
    assert "withhold" in (errors[0].hint or "")


# ---------------------------------------------------------------------------
# The restrictive-only cascade
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_workspace_on_cannot_override_project_off(project: Project) -> None:
    """The core consent property: no scope grants over another's denial."""
    ws = Workspace.load()
    ws.mcp_enabled = True
    ws.save(update_fields=["mcp_enabled"])
    _opt_out(project)
    assert resolve_mcp_enabled(project) is False


@pytest.mark.django_db
def test_program_on_cannot_override_project_off(project: Project, program: Program) -> None:
    program.mcp_enabled = True
    program.save(update_fields=["mcp_enabled"])
    _opt_out(project)
    assert resolve_mcp_enabled(project) is False


@pytest.mark.django_db
def test_program_off_closes_its_projects(project: Project, program: Program) -> None:
    program.mcp_enabled = False
    program.save(update_fields=["mcp_enabled"])
    assert project.mcp_enabled is None  # no opinion of its own
    assert resolve_mcp_enabled(project) is False


@pytest.mark.django_db
def test_none_means_no_opinion_not_denial(project: Project) -> None:
    assert project.mcp_enabled is None
    assert resolve_mcp_enabled(project) is True


@pytest.mark.django_db
def test_workspace_off_closes_everything(project: Project) -> None:
    ws = Workspace.load()
    ws.mcp_enabled = False
    ws.save(update_fields=["mcp_enabled"])
    assert resolve_mcp_enabled(project) is False


@pytest.mark.django_db
@override_settings(TRUEPPM_MCP_ENABLED=False)
def test_instance_switch_composes_with_team_switch(project: Project) -> None:
    """ADR-0497 and ADR-0678 are ANDed — neither overrides the other permissively."""
    assert resolve_mcp_enabled(project) is False
    # ...and the team's own decision is still legible on its own when asked for.
    assert resolve_mcp_enabled(project, include_instance=False) is True


@pytest.mark.django_db
def test_inherited_ignores_own_value(project: Project, program: Program) -> None:
    """Drives the settings 'Inherit (On/Off)' affordance."""
    _opt_out(project)
    assert resolve_inherited_mcp_enabled(project) is True
    program.mcp_enabled = False
    program.save(update_fields=["mcp_enabled"])
    assert resolve_inherited_mcp_enabled(project) is False


# ---------------------------------------------------------------------------
# T6 — the restrained agent cannot lift its own restraint
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_token_cannot_re_enable_mcp(project: Project, owner: Any) -> None:
    """This is what makes the switch a consent control rather than a suggestion.

    It rests on a *pre-existing* guard (``TokenReadOnlyMethods``), so it is asserted
    explicitly here: a future reordering of the guard list would otherwise break the
    property silently.
    """
    _opt_out(project)
    resp = _agent(owner).patch(f"/api/v1/projects/{project.pk}/", {"mcp_enabled": True})
    assert resp.status_code in (403, 404, 405), resp.status_code
    project.refresh_from_db()
    assert project.mcp_enabled is False


# ---------------------------------------------------------------------------
# T7 — who may flip the switch
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_scheduler_cannot_flip_the_switch(project: Project, calendar: Calendar) -> None:
    """A Scheduler must not re-enable agent reads over the team's Admin decision.
    ``ProjectViewSet.update`` gates only at Scheduler, so the field-level allowlist
    is the thing standing between a Scheduler and this field."""
    scheduler = User.objects.create_user(username="sched", password="pw")
    ProjectMembership.objects.create(project=project, user=scheduler, role=Role.SCHEDULER)
    _opt_out(project)
    resp = _human(scheduler).patch(f"/api/v1/projects/{project.pk}/", {"mcp_enabled": True})
    assert resp.status_code == 400, resp.data
    project.refresh_from_db()
    assert project.mcp_enabled is False


@pytest.mark.django_db
def test_admin_can_flip_the_switch(project: Project, owner: Any) -> None:
    resp = _human(owner).patch(f"/api/v1/projects/{project.pk}/", {"mcp_enabled": False})
    assert resp.status_code == 200, resp.data
    project.refresh_from_db()
    assert project.mcp_enabled is False


# --- #2700/#2716: the workspace and program Agents sections write these -------


@pytest.mark.django_db
def test_workspace_admin_can_flip_mcp_enabled_and_member_cannot() -> None:
    """The workspace Agents section PATCHes /workspace/; only a workspace admin may."""
    admin = User.objects.create_user(username="ws_admin_mcp", password="pw", is_superuser=True)
    member = User.objects.create_user(username="ws_member_mcp", password="pw")
    Workspace.load()
    denied = _human(member).patch("/api/v1/workspace/", {"mcp_enabled": False}, format="json")
    assert denied.status_code == 403, denied.data
    assert Workspace.load().mcp_enabled is True
    ok = _human(admin).patch("/api/v1/workspace/", {"mcp_enabled": False}, format="json")
    assert ok.status_code == 200, ok.data
    assert ok.data["mcp_enabled"] is False
    assert Workspace.load().mcp_enabled is False


@pytest.mark.django_db
def test_program_scheduler_cannot_flip_but_admin_can(program: Program) -> None:
    """A program Scheduler must not re-enable agent reads over an Admin's decision."""
    scheduler = User.objects.create_user(username="prog_sched_mcp", password="pw")
    ProgramMembership.objects.create(program=program, user=scheduler, role=Role.SCHEDULER)
    admin = User.objects.create_user(username="prog_admin_mcp", password="pw")
    ProgramMembership.objects.create(program=program, user=admin, role=Role.ADMIN)
    program.mcp_enabled = False
    program.save(update_fields=["mcp_enabled"])
    url = f"/api/v1/programs/{program.pk}/"
    denied = _human(scheduler).patch(url, {"mcp_enabled": True}, format="json")
    assert denied.status_code in (400, 403), denied.data
    program.refresh_from_db()
    assert program.mcp_enabled is False
    ok = _human(admin).patch(url, {"mcp_enabled": None}, format="json")
    assert ok.status_code == 200, ok.data
    assert ok.data["mcp_enabled"] is None
    assert ok.data["effective_mcp_enabled"] is True
    assert ok.data["inherited_mcp_enabled"] is True


@pytest.mark.django_db
def test_serializer_exposes_effective_and_inherited(project: Project, owner: Any) -> None:
    resp = _human(owner).get(f"/api/v1/projects/{project.pk}/")
    assert resp.status_code == 200, resp.data
    assert resp.data["mcp_enabled"] is None
    assert resp.data["effective_mcp_enabled"] is True
    assert resp.data["inherited_mcp_enabled"] is True


# ---------------------------------------------------------------------------
# #2995 — @action detail reads on a QUERYSET-scoped viewset
# ---------------------------------------------------------------------------
#
# ADR-0678 T3 records that the conformance test cannot see `@action` routes and
# calls this "a grep + review obligation". Eleven actions on SprintViewSet drifted
# under that obligation: each resolved its object with `get_object_or_404(Sprint,
# ...)` — the bare manager — which never touches `get_queryset()`. Because
# `mcp_scope` is QUERYSET, `McpProjectEnabled.has_permission` returns True
# unconditionally and the queryset is the ONLY enforcement point, so every one of
# them served an opted-out project to an `mcp:read` token.
#
# Parametrized rather than written per endpoint on purpose: a per-endpoint test is
# exactly what eleven sites drifted past.

_SPRINT_ACTION_READS = [
    "burndown/",
    "outcome/",
    "capacity/",
    "daily-delta/",
    "scope-changes/",
    "commitment-status/",
    "incoming_carryover/",
    "close-request/",
    # reforecast-preview was the one GET this fix originally MISSED — its
    # `.filter(pk=pk).first()` shape reads nothing like its get_object_or_404
    # siblings, so a regex sweep passed straight over it. Listed first among the
    # late additions for that reason.
    "reforecast-preview/",
    "duration-events/",
    "blocked/",
    "retro/",
    "retro-board/",
    "pulse/",
    "pulse-trend/",
    "retrospective/prior/",
]


@pytest.fixture
def _sprint(project: Project) -> Any:
    from datetime import date as _date

    from trueppm_api.apps.projects.models import Sprint, SprintState

    return Sprint.objects.create(
        project=project,
        name="S1",
        start_date=_date(2026, 4, 1),
        finish_date=_date(2026, 4, 14),
        state=SprintState.ACTIVE,
    )


@pytest.mark.django_db
@pytest.mark.parametrize("suffix", _SPRINT_ACTION_READS)
def test_sprint_action_reads_respect_the_opt_out(
    project: Project, owner: Any, _sprint: Any, suffix: str
) -> None:
    """An agent token gets nothing from a project that opted out of agent reads."""
    _opt_out(project)
    resp = _agent(owner).get(f"/api/v1/sprints/{_sprint.pk}/{suffix}")
    assert resp.status_code == 404, f"{suffix} leaked an opted-out project: {resp.status_code}"


@pytest.mark.django_db
@pytest.mark.parametrize("suffix", _SPRINT_ACTION_READS)
def test_sprint_action_reads_unaffected_for_humans(
    project: Project, owner: Any, _sprint: Any, suffix: str
) -> None:
    """The opt-out governs *agents*. The same routes stay open to the human who
    owns the token — otherwise this fix would be an outage, not a control.

    404 is tolerated per-endpoint here (some of these need data the fixture does
    not create); what must never appear is 403, which would mean the human was
    denied by the agent gate.
    """
    _opt_out(project)
    resp = _human(owner).get(f"/api/v1/sprints/{_sprint.pk}/{suffix}")
    assert resp.status_code != 403, f"{suffix} denied a human via the agent opt-out"
