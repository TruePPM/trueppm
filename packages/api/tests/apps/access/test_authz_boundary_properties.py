"""Authorization properties checked over every route, object and role (#4240).

An example test covers the endpoint somebody remembered. These walk the live URLconf, so
a new endpoint is covered the day it is routed: each one is called for real, by a user
from another tenant, by each of the five roles, and by an API token, with every object
named in its URL. The space is finite, so it is enumerated in full rather than sampled.

``test_role_route_matrix`` pins the *entry* gate alone (``has_permission``). This file
runs the whole view, so it also sees object checks, filtered querysets and checks made
in the handler body, and it checks what comes back.

Outside its reach: objects other than Project, Program, Task and Resource (a random id
stands in for them), and field-level visibility inside a response a caller may have.
"""

from __future__ import annotations

import re
import uuid
from collections import Counter
from typing import Any

import pytest
from rest_framework.routers import APIRootView
from rest_framework.views import APIView

from tests.apps.access._authz_world import (
    ROLES,
    Route,
    Tenant,
    call,
    make_tenant,
    mint,
    names_its_own_object,
    object_kwargs,
    routes,
    url_kwargs,
)
from tests.apps.access.test_role_route_matrix import NON_MONOTONIC_ENTRIES, _read_pinned
from trueppm_api.apps.projects.models import SCOPE_API_FULL, SCOPE_API_READ

pytestmark = pytest.mark.django_db

REFUSED = frozenset({401, 403, 404})

#: What another tenant's Owner may get besides a refusal, and why that is not a hole.
CROSS_TENANT_EXCEPTIONS = {
    "GET api/v1/^resources/(?P<pk>[^/.]+)/$::retrieve": (
        200,
        "the resource catalog is workspace-wide; sensitive fields are gated by role",
    ),
    "POST api/v1/projects/<uuid:pk>/sync/::post": (
        400,
        "the batch envelope is validated before the project is looked up; a well-formed "
        "batch is refused in test_a_well_formed_sync_upload_is_refused_across_tenants",
    ),
}

_SCOPED_LOOKUP = "the object lookup is itself membership-scoped, so its existence stays hidden"
_NO_SUCH_CHILD = "the child row is looked up first, and the harness names one that does not exist"
_TOKEN_ONLY = "accepts only a project API token, so a signed-in person is unauthenticated"

#: Nested routes that do not answer the 403 their shape predicts: the status, and why.
STATUS_CONVENTION_EXCEPTIONS = {
    "DELETE api/v1/projects/<project_pk>/tasks/<task_pk>/field-values/<field_id>/::delete": (
        404,
        _SCOPED_LOOKUP,
    ),
    "PUT api/v1/projects/<project_pk>/tasks/<task_pk>/field-values/<field_id>/::put": (
        404,
        _SCOPED_LOOKUP,
    ),
    "DELETE api/v1/projects/<project_pk>/tasks/<task_pk>/labels/<label_id>/::delete": (
        404,
        _SCOPED_LOOKUP,
    ),
    "POST api/v1/projects/<project_pk>/tasks/<task_pk>/labels/::post": (404, _SCOPED_LOOKUP),
    "GET api/v1/projects/<pk>/retrospective/carryover/::retro_carryover": (404, _SCOPED_LOOKUP),
    "POST api/v1/projects/<pk>/commit/::post": (404, _SCOPED_LOOKUP),
    "GET api/v1/tasks/<uuid:task_pk>/time-entries/::get": (404, _SCOPED_LOOKUP),
    "POST api/v1/tasks/<uuid:task_pk>/time-entries/::post": (404, _SCOPED_LOOKUP),
    "POST api/v1/tasks/<pk>/suggestions/<uuid:suggestion_pk>/accept/::accept_suggestion": (
        404,
        _NO_SUCH_CHILD,
    ),
    "POST api/v1/tasks/<pk>/suggestions/<uuid:suggestion_pk>/decline/::decline_suggestion": (
        404,
        _NO_SUCH_CHILD,
    ),
    "POST api/v1/tasks/<pk>/suggestions/<uuid:suggestion_pk>/revoke/::revoke_suggestion": (
        404,
        _NO_SUCH_CHILD,
    ),
    "POST api/v1/integrations/projects/<uuid:project_pk>/git-webhook/::post": (
        404,
        "unauthenticated; every refusal before the signature check is the same bare 404",
    ),
    "POST api/v1/projects/<pk>/acceptance-results/::post": (401, _TOKEN_ONLY),
    "POST api/v1/projects/<pk>/task-sync/::post": (401, _TOKEN_ONLY),
}

#: Unsafe requests a Viewer may make. All are the Viewer's own state or a computation
#: that changes no project row.
VIEWER_UNSAFE = {
    "DELETE api/v1/^programs/(?P<pk>[^/.]+)/pin/$::pin": "own pin",
    "POST api/v1/^programs/(?P<pk>[^/.]+)/pin/$::pin": "own pin",
    "DELETE api/v1/^projects/(?P<pk>[^/.]+)/pin/$::pin": "own pin",
    "POST api/v1/^projects/(?P<pk>[^/.]+)/pin/$::pin": "own pin",
    "POST api/v1/^projects/(?P<pk>[^/.]+)/visit/$::visit": "own recent-projects list",
    "PATCH api/v1/projects/<uuid:pk>/notification-preferences/::patch": "own preferences",
    "PATCH api/v1/projects/<pk>/views/::patch": "own view settings",
    "POST api/v1/projects/<pk>/dependencies/dry-run/::post": "a read whose input is a body",
    "POST api/v1/projects/<pk>/views/apply-seed/::post": "own view settings",
    "POST api/v1/projects/<pk>/views/reset/::post": "own view settings",
    "POST api/v1/projects/<str:pk>/monte-carlo/::post": "a simulation, throttled per member",
    "POST api/v1/projects/<str:pk>/schedule/whatif/::post": "a read whose input is a body",
    "POST api/v1/projects/<uuid:pk>/sync/::post": "each uploaded row is checked on its own",
}


@pytest.fixture(autouse=True)
def _no_throttle(monkeypatch: pytest.MonkeyPatch) -> None:
    """One caller makes hundreds of requests here; a 429 would read as a refusal."""
    monkeypatch.setattr(APIView, "check_throttles", lambda self, request: None)


@pytest.fixture
def ours() -> Tenant:
    return make_tenant("ours")


@pytest.fixture
def theirs() -> Tenant:
    return make_tenant("theirs")


def _object_routes() -> list[Route]:
    return [route for route in routes() if object_kwargs(route)]


def _report(problems: list[str]) -> str:
    return "\n" + "\n".join(f"    {problem}" for problem in problems)


# ---------------------------------------------------------------------------
# Across tenants
# ---------------------------------------------------------------------------


def test_no_route_serves_another_tenants_object(ours: Tenant, theirs: Tenant) -> None:
    """The caller is an Owner in their own tenant, so only the object can refuse them."""
    outsider = theirs.users["owner"]
    problems, excepted = [], set()
    for route in _object_routes():
        status = call(route, url_kwargs(route, ours), user=outsider).status_code
        if status in REFUSED:
            continue
        if CROSS_TENANT_EXCEPTIONS.get(route.key, (None,))[0] == status:
            excepted.add(route.key)
        else:
            problems.append(f"{status}  {route.key}")
    assert not problems, _report(problems)
    assert excepted == set(CROSS_TENANT_EXCEPTIONS), "a stale exception hides a route"


def test_a_well_formed_sync_upload_is_refused_across_tenants(ours: Tenant, theirs: Tenant) -> None:
    (route,) = [r for r in routes() if r.key == "POST api/v1/projects/<uuid:pk>/sync/::post"]
    response = call(
        route,
        url_kwargs(route, ours),
        user=theirs.users["owner"],
        data={"client_batch_id": str(uuid.uuid4()), "last_pulled_at": 0, "changes": {}},
    )
    assert response.status_code in REFUSED, response.data


def test_a_refusal_is_404_for_the_object_itself_and_403_inside_a_container(
    ours: Tenant, theirs: Tenant
) -> None:
    """The two refusals mean different things, per ``architecture/rbac.md``.

    A viewset's own object comes from a membership-filtered queryset, so another
    tenant's row "does not exist" (404). A route nested under a project or program
    checks membership of that container first, and says so (403).
    """
    outsider = theirs.users["owner"]
    problems, seen = [], Counter[int]()
    for route in _object_routes():
        if route.key in CROSS_TENANT_EXCEPTIONS or "resource" in object_kwargs(route).values():
            continue
        status = call(route, url_kwargs(route, ours), user=outsider).status_code
        seen[status] += 1
        by_shape = 404 if names_its_own_object(route) else 403
        expected = STATUS_CONVENTION_EXCEPTIONS.get(route.key, (by_shape,))[0]
        if status != expected:
            problems.append(f"{status}, expected {expected}  {route.key}")
    assert not problems, _report(problems)
    assert seen[403] > 100 and seen[404] > 50, seen
    assert set(STATUS_CONVENTION_EXCEPTIONS) <= {route.key for route in _object_routes()}


#: A server timestamp, which differs between two otherwise equal responses.
_CLOCK = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?")


def test_no_collection_returns_another_tenants_ids(ours: Tenant, theirs: Tenant) -> None:
    """Routes that name no object: pass ours as filters and body references instead.

    A success that carries one of our names, or an id the caller did not send, read or
    wrote across the boundary. An id the caller did send may be a plain echo, so the call is
    repeated with ids that exist nowhere: an echo answers the same, and a difference means
    the route told an outsider something about our row. Resources are left out: the catalog is
    workspace-wide.
    """
    refs = {
        "project": str(ours.project.pk),
        "program": str(ours.program.pk),
        "task": str(ours.task.pk),
        "predecessor": str(ours.task.pk),
        "successor": str(ours.task.pk),
    }
    body = {**refs, "resource": str(ours.resource.pk), "name": "x", "title": "x", "duration": 1}
    secret_ids = {refs["project"], refs["program"], refs["task"]}
    names = {ours.project.name, ours.program.name, ours.task.name}
    ghosts = {value: str(uuid.uuid4()) for value in secret_ids}
    problems, succeeded = [], 0
    for route in routes():
        # A router's index of links needs a resolved URL, and holds no rows.
        if object_kwargs(route) or issubclass(route.view_class, APIRootView):
            continue
        for data in ({}, refs) if route.method == "GET" else (body,):
            response = call(route, url_kwargs(route, ours), user=theirs.users["owner"], data=data)
            if response.status_code >= 300 or not hasattr(response, "content"):
                continue
            succeeded += 1
            text = response.content.decode("utf-8", "replace")
            unsent = secret_ids - set(map(str, data.values()))
            if any(value in text for value in names | unsent):
                problems.append(f"{response.status_code}  {route.key}")
            elif any(value in text for value in secret_ids):
                ghost_data = {key: ghosts.get(str(v), v) for key, v in data.items()}
                echo = call(
                    route, url_kwargs(route, ours), user=theirs.users["owner"], data=ghost_data
                )
                ghost_text = echo.content.decode("utf-8", "replace")
                for value, ghost in ghosts.items():
                    ghost_text = ghost_text.replace(ghost, value)
                if _CLOCK.sub("", ghost_text) != _CLOCK.sub("", text):
                    problems.append(f"{response.status_code}  not an echo  {route.key}")
    assert not problems, _report(problems)
    assert succeeded > 60, f"only {succeeded} collection calls succeeded; the sweep is hollow"


# ---------------------------------------------------------------------------
# Inside the tenant, by role
# ---------------------------------------------------------------------------


def test_every_role_is_held_to_its_boundary(ours: Tenant) -> None:
    """For each route and role: the checked-in matrix is obeyed, and authority nests.

    * a role ``role_route_matrix.txt`` refuses is refused by the running view;
    * a Viewer changes nothing outside ``VIEWER_UNSAFE``;
    * what a lower role may do, every higher role may do, outside the matrix's own pins.
    """
    masks = _read_pinned()
    problems, viewer_unsafe = [], set()
    for route in _object_routes():
        kwargs = url_kwargs(route, ours)
        past = {}
        for role in ROLES:
            status = call(route, kwargs, user=ours.users[role]).status_code
            past[role] = status not in REFUSED | {405}
        # Mask order is anon, non-member, then the five roles.
        for role, verdict in zip(ROLES, masks[route.key][2:], strict=True):
            if verdict == "-" and past[role]:
                problems.append(f"{role} got past a gate the matrix closes  {route.key}")
        if route.method != "GET" and past["viewer"]:
            viewer_unsafe.add(route.key)
        if list(past.values()) != sorted(past.values()) and route.key not in NON_MONOTONIC_ENTRIES:
            problems.append(f"a higher role is refused what a lower one may do  {route.key}")
    problems += [f"a Viewer may write  {key}" for key in sorted(viewer_unsafe - set(VIEWER_UNSAFE))]
    assert not problems, _report(problems)
    assert viewer_unsafe == set(VIEWER_UNSAFE), "a stale pin hides a route"


# ---------------------------------------------------------------------------
# API tokens bound to one project or program
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("scope", [SCOPE_API_READ, SCOPE_API_FULL])
@pytest.mark.parametrize("kind", ["project", "program"])
def test_a_bound_token_never_reaches_its_minters_other_tenant(
    ours: Tenant, theirs: Tenant, scope: str, kind: str
) -> None:
    """The minter owns both tenants. The token is bound to one, so it reaches one."""
    from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role

    minter: Any = ours.users["owner"]
    ProjectMembership.objects.create(project=theirs.project, user=minter, role=Role.OWNER)
    ProgramMembership.objects.create(program=theirs.program, user=minter, role=Role.OWNER)
    _, raw = mint(minter, [scope], **{kind: getattr(ours, kind)})
    problems = []
    for route in _object_routes():
        status = call(route, url_kwargs(route, theirs), bearer=raw).status_code
        if status not in REFUSED:
            problems.append(f"{status}  {route.key}")
    assert not problems, _report(problems)


def test_the_enumeration_is_not_vacuous() -> None:
    """Every property above ranges over these sets; an empty one passes silently."""
    named = Counter(
        attribute for route in _object_routes() for attribute in object_kwargs(route).values()
    )
    assert named["project"] > 200
    assert named["program"] > 60
    assert named["task"] > 40
    assert named["resource"] >= 8
    assert {route.method for route in _object_routes()} == {"GET", "POST", "PUT", "PATCH", "DELETE"}
