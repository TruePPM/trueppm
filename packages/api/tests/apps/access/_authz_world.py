"""Shared world and dispatcher for the authorization property tests (#4240, ADR-1722).

Route enumeration is not repeated here: it comes from ``test_role_route_matrix``, so a
route the matrix sees is a route these tests see.
"""

from __future__ import annotations

import datetime
import re
import secrets
import uuid
from dataclasses import dataclass, field
from typing import Any

from django.contrib.auth import get_user_model
from django.db import transaction
from django.utils import timezone
from rest_framework.test import APIRequestFactory, force_authenticate

from tests.apps.access.test_role_route_matrix import (
    _FORMAT_SUFFIX,
    _KWARG,
    _entry_key,
    _method_action_pairs,
    _view_class,
    _walk,
)
from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import ApiToken, Program, Project, Task
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource

#: The five roles, lowest authority first.
ROLES: dict[str, int] = {
    "viewer": Role.VIEWER,
    "member": Role.MEMBER,
    "scheduler": Role.SCHEDULER,
    "admin": Role.ADMIN,
    "owner": Role.OWNER,
}


@dataclass
class Tenant:
    """One program holding one project, with a task, a resource and five members."""

    program: Program
    project: Project
    task: Task
    resource: Resource
    roster: ProjectResource
    assignment: TaskResource
    users: dict[str, Any] = field(default_factory=dict)


def make_tenant(name: str) -> Tenant:
    """Build a tenant whose rows share nothing with any other tenant."""
    user_model = get_user_model()
    program = Program.objects.create(name=f"{name} program")
    project = Project.objects.create(
        name=f"{name} project", start_date=datetime.date(2026, 1, 5), program=program
    )
    users = {}
    for role_name, role in ROLES.items():
        user = user_model.objects.create_user(
            username=f"{name}-{role_name}-{uuid.uuid4().hex[:8]}", password=uuid.uuid4().hex
        )
        ProjectMembership.objects.create(project=project, user=user, role=role)
        ProgramMembership.objects.create(program=program, user=user, role=role)
        users[role_name] = user
    task = Task.objects.create(project=project, name=f"{name} task", duration=2, wbs_path="1")
    resource = Resource.objects.create(name=f"{name} resource")
    roster = ProjectResource.objects.create(project=project, resource=resource)
    assignment = TaskResource.objects.create(task=task, resource=resource, units=1)
    return Tenant(program, project, task, resource, roster, assignment, users)


def mint(minter: Any, scopes: list[str], **target: Any) -> tuple[ApiToken, str]:
    """Create a token row directly; returns it with the raw bearer value."""
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    token = ApiToken.objects.create(
        name=f"token-{scopes[0]}",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=minter,
        scopes=scopes,
        expires_at=timezone.now() + datetime.timedelta(days=30),
        **target,
    )
    return token, raw


@dataclass(frozen=True)
class Route:
    """One enumerated (method, route, action)."""

    key: str
    path: str
    method: str
    action: str | None
    view_class: type
    callback: Any
    kwarg_names: tuple[str, ...]


def routes() -> list[Route]:
    """Every distinct ``api/v1`` (method, route, action), from the live URLconf."""
    seen: dict[str, Route] = {}
    for path, entry in _walk():
        if not path.startswith("api/v1/") or _FORMAT_SUFFIX.search(path):
            continue
        view_class = _view_class(entry)
        if view_class is None:
            continue
        names = tuple(m.group(1) or m.group(2) for m in _KWARG.finditer(path))
        for method, action in _method_action_pairs(entry, view_class):
            key = _entry_key(method, path, action)
            seen.setdefault(
                key, Route(key, path, method, action, view_class, entry.callback, names)
            )
    return sorted(seen.values(), key=lambda r: r.key)


#: The object a kwarg names, read off the URL text in front of it. ``pk`` means a
#: different model on every router, so the segment decides and the kwarg name does not.
_SEGMENT_TO_OBJECT = {
    "projects": "project",
    "programs": "program",
    "tasks": "task",
    "resources": "resource",
    "project-resources": "roster",
    "task-resources": "assignment",
}


def object_kwargs(route: Route) -> dict[str, str]:
    """``{kwarg: attribute of Tenant}`` for every kwarg that names a modeled object."""
    out: dict[str, str] = {}
    for match in _KWARG.finditer(route.path):
        prefix = route.path[: match.start()].replace("(?P", "").rstrip("(").rstrip("/")
        segment = prefix.rsplit("/", 1)[-1].lstrip("^")
        attribute = _SEGMENT_TO_OBJECT.get(segment)
        if attribute is not None:
            out[match.group(1) or match.group(2)] = attribute
    return out


def names_its_own_object(route: Route) -> bool:
    """Whether the URL's object is the one the viewset itself serves.

    ``tasks/<pk>/`` on the task viewset, as opposed to ``projects/<pk>/burn/``, where
    the project is only the container of what is returned.
    """
    return route.action is not None and bool(
        re.match(r"api/v1/\^[a-z-]+/\(\?P<pk>", route.path) and "pk" in object_kwargs(route)
    )


def url_kwargs(route: Route, tenant: Tenant) -> dict[str, str]:
    """Kwargs naming ``tenant``'s own rows, and an id that matches nothing for the rest."""
    named = object_kwargs(route)

    def value(name: str) -> str:
        if name in named:
            return str(getattr(tenant, named[name]).pk)
        # An ``<int:...>`` route would 404 in the URLconf on a UUID, before the view.
        return "2000000000" if f"<int:{name}>" in route.path else str(uuid.uuid4())

    return {name: value(name) for name in route.kwarg_names}


def call(
    route: Route,
    kwargs: dict[str, str],
    *,
    user: Any = None,
    bearer: str | None = None,
    data: dict[str, Any] | None = None,
) -> Any:
    """Dispatch through the real view and return the response, keeping no write.

    Runs the view callback, so authentication, throttling, permissions, object lookups
    and the handler are the ones production runs. Everything it writes is rolled back,
    so the order of the sweep cannot matter. ``data`` is the query string of a GET and
    the JSON body of anything else.
    """
    headers = {"HTTP_AUTHORIZATION": f"Bearer {bearer}"} if bearer else {}
    factory = APIRequestFactory()
    if route.method == "GET":
        request = factory.get("/", data or {}, **headers)
    else:
        send = getattr(factory, route.method.lower())
        request = send("/", data or {}, format="json", **headers)
    if user is not None:
        force_authenticate(request, user=user)
    with transaction.atomic():
        try:
            response = route.callback(request, **kwargs)
            if hasattr(response, "render"):
                response.render()
            return response
        finally:
            transaction.set_rollback(True)
