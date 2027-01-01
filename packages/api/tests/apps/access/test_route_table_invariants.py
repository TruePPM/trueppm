"""Route-table invariants that pin the write surface before 0.4 tags (#2772).

Read/write agent governance is 0.5 work (#2745, #2749). That scope call is only
defensible if 0.4 ships with the write surface **pinned** — so the set of routes
0.5 has to govern is an asserted list rather than something the next audit
rediscovers.

Two invariants, both driven off ``get_resolver()`` so they see the routes the
application actually serves rather than what a source grep suggests.

**Why this cannot be a coverage target.** Measured on the refusal paths,
``task_bulk.py`` sits at 81% and ``permissions.py`` at 61% — and ``task_bulk.py``
could be at 100% while still recording nothing, because the #2749 defect is an
*absent call*. Coverage counts lines that exist. These are assertions about lines
that do not, which is the only place this class of defect lives.
"""

from __future__ import annotations

import ast
import inspect
import re
import sys
import textwrap
from pathlib import Path
from typing import Any

import pytest
from django.urls import URLPattern, URLResolver, get_resolver
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.request import Request
from rest_framework.test import APIRequestFactory
from rest_framework.views import APIView
from rest_framework.viewsets import ViewSetMixin

from trueppm_api.apps.access import permissions as permissions_module
from trueppm_api.apps.access.permissions import DEFAULT_PROJECT_URL_KWARG
from trueppm_api.apps.projects.authentication import OwnerScopedApiTokenAuthentication
from trueppm_api.core.throttling import _PROBE_EXEMPT_PATHS

UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}

# DRF's format-suffix routes (`…/foo.json`) duplicate every router route and add
# nothing to the surface — same view, same permissions, same methods. Dropping
# them keeps the pinned inventory reviewable instead of doubling it with noise.
_FORMAT_SUFFIX = re.compile(r"\\\.\(\?P<format>[^)]*\)/\?\$?$")

# A path segment that identifies a project: `projects/<x>` in either path() or
# re_path() form. This — not "any route with a project-scoped permission class" —
# is the shape the #2745 defect lives in: the URL names a project, so a reviewer
# reads the route as project-gated, while `_project_pk_from_view` reads only the
# literal kwarg name `project_pk` and returns None for anything else.
_PROJECT_SEGMENT = re.compile(r"projects/(?:<(?:[a-z]+:)?(?P<name>\w+)>|\(\?P<(?P<rname>\w+)>)")

TOKEN_WRITE_SURFACE_FILE = Path(__file__).parent / "token_write_surface.txt"


# ---------------------------------------------------------------------------
# Route-table walking
# ---------------------------------------------------------------------------


def _walk(resolver: Any = None, prefix: str = "") -> list[tuple[str, URLPattern]]:
    resolver = resolver if resolver is not None else get_resolver()
    out: list[tuple[str, URLPattern]] = []
    for entry in resolver.url_patterns:
        path = prefix + str(entry.pattern)
        if isinstance(entry, URLResolver):
            out.extend(_walk(entry, path))
        elif isinstance(entry, URLPattern):
            out.append((path, entry))
    return out


def _view_class(entry: URLPattern) -> type | None:
    """The view class behind a route, for both ``as_view()`` and ``@api_view``."""

    return getattr(entry.callback, "cls", None) or getattr(entry.callback, "view_class", None)


def _view_source(entry: URLPattern) -> str:
    """Source of the code that actually handles the request.

    Reads the class *and* the wrapped function, and concatenates them, because
    neither alone is sufficient:

    - a class-based view's logic is in the class, but ``as_view()`` sets
      ``__wrapped__`` to DRF's own inner ``view`` function (via ``csrf_exempt``'s
      ``functools.wraps``), so preferring ``__wrapped__`` would read DRF's source
      and miss ours entirely;
    - a function view decorated with ``@api_view`` has a generated
      ``WrappedAPIView`` class whose source is DRF's, and whose per-method handler
      is a DRF closure whose source is *also* DRF's. The original function is only
      reachable through that closure's cell — the module attribute of the same name
      is the *decorated* result (``as_view()``'s inner function), not the body.

    Concatenating is correct rather than lazy: this is a "does the gate exist"
    substring check, and DRF's own source contains neither idiom.
    """

    cls = _view_class(entry)
    targets: list[Any] = [cls, *_wrapped_function_views(cls)]

    sources = []
    for target in targets:
        if target is None:
            continue
        try:
            sources.append(inspect.getsource(target))
        except (OSError, TypeError):
            continue
    return "\n".join(sources)


def _wrapped_function_views(cls: type | None) -> list[Any]:
    """The original function(s) behind an ``@api_view``-generated ``WrappedAPIView``.

    ``api_view`` binds a ``handler`` closure onto the class for each HTTP method,
    and closes over the undecorated function. Reading the cell is the only way to
    reach the body; every other handle (the class, the handler, the module
    attribute) resolves to DRF's or Django's own source.
    """

    if cls is None:
        return []
    found = []
    for method in ("get", "post", "put", "patch", "delete"):
        handler = getattr(cls, method, None)
        for cell in getattr(handler, "__closure__", None) or ():
            try:
                contents = cell.cell_contents
            except ValueError:  # empty cell
                continue
            if inspect.isfunction(contents):
                found.append(contents)
    return found


#: Every idiom a permission class can use to reach a project id from the URL. Both
#: names must be listed: #3767 moved the fourteen role/membership classes onto
#: ``_resolve_project_scope`` (which returns the *reason* an id is missing, so the
#: ABSENT case can fail closed) while the lifecycle classes still call the thin
#: ``_project_pk_from_view`` wrapper. A reader matching only one name silently halves
#: the denominator of every invariant in this file — the #2877 failure mode, where a
#: walker that could not see what it guarded reported "no change" for a ~50-route
#: widening. `test_the_scope_family_is_discoverable` guards that directly.
_PROJECT_KWARG_IDIOMS = ("_project_pk_from_view", "_resolve_project_scope")
_PROGRAM_KWARG_IDIOMS = ("_program_pk_from_view", "_resolve_program_scope")


def _permission_classes_matching(*idioms: str) -> set[str]:
    """Permission class names whose own source contains any of ``idioms``."""

    found: set[str] = set()
    for name, obj in vars(permissions_module).items():
        if not (inspect.isclass(obj) and hasattr(obj, "has_permission")):
            continue
        try:
            source = inspect.getsource(obj)
        except (OSError, TypeError):
            continue
        if any(idiom in source for idiom in idioms):
            found.add(name)
    return found


def _project_scoped_permission_classes() -> set[str]:
    """Permission classes whose ``has_permission`` resolves a project from URL kwargs.

    Discovered by source inspection rather than hardcoded, so a *new* class written
    in the same shape is covered the day it is added — the failure mode a frozen
    list would miss.
    """

    return _permission_classes_matching(*_PROJECT_KWARG_IDIOMS)


def _project_identifying_routes() -> list[tuple[str, URLPattern, str, set[str]]]:
    """Routes whose URL names a project AND whose view declares a project-scoped class.

    Returns ``(path, entry, project_kwarg, declared_class_names)``.
    """

    scoped = _project_scoped_permission_classes()
    rows = []
    for path, entry in _walk():
        match = _PROJECT_SEGMENT.search(path)
        if match is None:
            continue
        cls = _view_class(entry)
        if cls is None:
            continue
        declared = {c.__name__ for c in getattr(cls, "permission_classes", [])} & scoped
        if not declared:
            continue
        kwarg = match.group("name") or match.group("rname")
        rows.append((path, entry, kwarg, declared))
    return rows


# ---------------------------------------------------------------------------
# Invariant 1 — every project-identifying route has an enforcement path
# ---------------------------------------------------------------------------

# The three legitimate ways a project-identifying route is enforced.
ENFORCED_BY_KWARG = "project_pk kwarg resolves in has_permission"
ENFORCED_BY_VIEWSET = "ViewSet — get_object() runs check_object_permissions"
ENFORCED_IN_BODY = "explicit object-permission call in the view body"

# Both idioms count. `check_object_permissions` is the DRF-native one; a direct
# `has_object_permission(...)` call is what the two `@api_view` function views use,
# and it is equally load-bearing.
_BODY_CHECK_IDIOMS = ("check_object_permissions", "has_object_permission(")

# Routes known to have NO enforcement path. Empty, and it must stay that way:
# an entry here is a route where a project-scoped permission class is declared,
# reads as gating in review, and enforces nothing. Adding one is a security
# decision that needs a comment naming the compensating control and an issue.
KNOWN_UNENFORCED: frozenset[str] = frozenset()


def _declared_project_kwarg(entry: URLPattern) -> str:
    """The kwarg this view says names the project (#2745).

    Mirrors `_project_pk_from_view`, non-string guard included — if this helper and
    the resolver disagreed about what counts as a declaration, the invariant would
    certify an enforcement path the running code does not take.
    """

    declared = getattr(_view_class(entry), "project_url_kwarg", DEFAULT_PROJECT_URL_KWARG)
    return declared if isinstance(declared, str) else DEFAULT_PROJECT_URL_KWARG


def _enforcement_path(path: str, entry: URLPattern, kwarg: str) -> str | None:
    # Resolved against the view's DECLARED kwarg, not the literal `project_pk`
    # (#2745). A route spelling it `<pk>` whose view declares `project_url_kwarg
    # = "pk"` is enforced in `has_permission` exactly like a nested route — that
    # is the whole point of the declaration, and reading only the literal name
    # here would keep classifying those routes as body-compensated forever.
    if kwarg == _declared_project_kwarg(entry):
        return ENFORCED_BY_KWARG
    cls = _view_class(entry)
    if cls is not None and issubclass(cls, ViewSetMixin):
        return ENFORCED_BY_VIEWSET
    source = _view_source(entry)
    if any(idiom in source for idiom in _BODY_CHECK_IDIOMS):
        return ENFORCED_IN_BODY
    return None


def test_every_project_identifying_route_enforces_membership_somewhere() -> None:
    """A route that names a project must enforce access to it by *some* path.

    `_project_pk_from_view` (`permissions.py:320-329`) reads exactly one kwarg
    name. Every project-scoped class then does `if project_pk is not None: …` and
    otherwise `return True`. So `projects/<pk>/…` — as opposed to
    `projects/<project_pk>/…` — gets no `has_permission` enforcement at all, while
    still reading as gated in review. Three issues share this root cause (#2508,
    #2551, #2745), which makes it a pattern rather than an incident.

    Not exploitable today: every such route compensates in the view body or is a
    ViewSet with an object-permission path. This asserts that compensation exists
    — which a refactor can delete in one line, and which `views.py:7674` currently
    asks a reviewer to protect with nothing but a comment.
    """

    unenforced = [
        (path, getattr(_view_class(entry), "__name__", "?"), sorted(declared))
        for path, entry, kwarg, declared in _project_identifying_routes()
        if _enforcement_path(path, entry, kwarg) is None and path not in KNOWN_UNENFORCED
    ]

    assert unenforced == [], (
        "route(s) declare a project-scoped permission class, name a project in the URL, "
        "and enforce nothing:\n"
        + "\n".join(f"    {p}  view={v}  declares={d}" for p, v, d in sorted(unenforced))
        + "\n\nFix by renaming the URL kwarg to `project_pk` (preferred — it makes "
        "has_permission do the work), or by adding an explicit object-permission call "
        "to the view body."
    )


def test_compensating_object_checks_are_pinned() -> None:
    """The routes relying on an in-body check are an inventory, not an accident.

    This is the half that actually fires. Deleting a `check_object_permissions`
    call from any route below leaves the route serving with no enforcement — the
    first test would then catch it, but only if it were reached; this one names
    the exact route so the failure is diagnosable rather than a bare count.

    Routes may leave this set (by moving to a `project_pk` kwarg — an improvement)
    or join it (a new APIView under `projects/<pk>/…`). Either way, updating the
    literal below is the deliberate step.
    """

    actual = {
        path
        for path, entry, kwarg, _ in _project_identifying_routes()
        if _enforcement_path(path, entry, kwarg) == ENFORCED_IN_BODY
    }

    missing = COMPENSATING_ROUTES - actual
    added = actual - COMPENSATING_ROUTES

    assert not missing, (
        "route(s) no longer carry an in-body object-permission check:\n"
        + "\n".join(f"    {p}" for p in sorted(missing))
        + "\n\nIf the route moved to a `project_pk` kwarg, drop it from "
        "COMPENSATING_ROUTES. If the check was refactored away, that route is now "
        "ungated — restore it."
    )
    assert not added, (
        "new route(s) under `projects/<pk>/…` rely on an in-body object-permission "
        "check:\n"
        + "\n".join(f"    {p}" for p in sorted(added))
        + "\n\nPrefer naming the kwarg `project_pk` so has_permission enforces it. "
        "If the in-body check is deliberate, add the route to COMPENSATING_ROUTES."
    )


# Routes under `projects/<pk>/…` whose enforcement lives in the view body rather
# than in `has_permission`.
#
# This set was 34 routes until #2745. It is now two, and the two are two because
# they are `@api_view` FUNCTION views: there is no class of our own to hang a
# `project_url_kwarg` declaration on, and their gate is a direct
# `IsProjectMember().has_object_permission(...)` call rather than
# `check_object_permissions`. That is a real gate — it is simply not one
# `has_permission` can take over without converting the views first, which is a
# larger change than the resolver fix and is not carried here.
#
# Everything else that used to be in this set now declares the kwarg and is
# enforced in `has_permission`, with the in-body call retained as defense in depth
# and pinned by `test_declared_kwarg_routes_keep_their_in_body_check` below.
#
# `commit/` is the third, and it is here for a different reason than the other two —
# not "the kwarg cannot be declared" but "declaring it would undo a fix" (#3129).
# `ProjectCommitView` is a class and could carry `project_url_kwarg = "pk"`. It must
# not. Doing so resolves the project at `has_permission` time, which answers **403**
# for a real project the caller is not a member of while an unknown id falls through
# `_project_row_state` to a **404** — the membership-scoped existence oracle #3129 closed.
# Its gate is instead a membership-filtered queryset plus an in-body
# `check_object_permissions`, which answers 404 uniformly and matches the sibling
# lifecycle endpoint `/archive/`. Renaming the URL kwarg to `project_pk` would also
# work and would 403 uniformly, but that is a different published contract from
# `/archive/`'s, and two sibling lifecycle endpoints disagreeing about whether a
# project's existence is a secret is the thing being fixed.
COMPENSATING_ROUTES: frozenset[str] = frozenset(
    {
        "api/v1/projects/<pk>/commit/",
        "api/v1/projects/<str:pk>/monte-carlo/",
        "api/v1/projects/<str:pk>/schedule/",
    }
)


# The five task-authoring routes #2745 was filed about, plus the #2955 grouping
# primitives that inherited the same shape. `views.py` carries a comment asking that
# their in-body object check not be refactored away; before #2745 that check was the
# ONLY gate. It is now the second of two, and it stays: ADR-0184's additive doctrine
# is that a redundant check is the point, not the smell. Naming them here means
# deleting one is a failing test rather than a silent downgrade to single-gated.
DEFENSE_IN_DEPTH_ROUTES: frozenset[str] = frozenset(
    {
        "api/v1/projects/<pk>/tasks/<task_id>/indent/",
        "api/v1/projects/<pk>/tasks/<task_id>/outdent/",
        "api/v1/projects/<pk>/tasks/<task_id>/reparent/",
        "api/v1/projects/<pk>/tasks/bulk/",
        "api/v1/projects/<pk>/tasks/classification/",
        "api/v1/projects/<pk>/tasks/group/",
        "api/v1/projects/<pk>/tasks/reorder/",
        "api/v1/projects/<pk>/tasks/ungroup/",
    }
)


def test_declared_kwarg_routes_keep_their_in_body_check() -> None:
    """A route that gained `has_permission` enforcement must not lose its body check.

    #2745 moved these routes from "the in-body call is the only gate" to "the
    declared kwarg gates them too". The hazard that creates is a reviewer reading
    the new declaration and deleting the now-redundant in-body call as cleanup —
    which would leave the route single-gated again, this time with nothing naming
    what was lost. `_enforcement_path` reports the FIRST path it finds, so it can
    no longer see these calls; this asserts the source directly.
    """

    by_path = {path: entry for path, entry, _, _ in _project_identifying_routes()}
    missing = sorted(
        path
        for path in DEFENSE_IN_DEPTH_ROUTES
        if path in by_path
        and not any(idiom in _view_source(by_path[path]) for idiom in _BODY_CHECK_IDIOMS)
    )

    assert missing == [], (
        "route(s) lost the in-body object-permission check they are pinned to keep:\n"
        + "\n".join(f"    {p}" for p in missing)
        + "\n\nSince #2745 these are gated twice on purpose (ADR-0184). If removing the "
        "second gate is genuinely intended, drop the route from DEFENSE_IN_DEPTH_ROUTES "
        "in the same commit so the change is on the record."
    )

    unresolved = sorted(DEFENSE_IN_DEPTH_ROUTES - set(by_path))
    assert unresolved == [], (
        "DEFENSE_IN_DEPTH_ROUTES names route(s) that no longer exist:\n"
        + "\n".join(f"    {p}" for p in unresolved)
        + "\n\nA stale entry makes this test vacuous for that route — remove or rename it."
    )


# ---------------------------------------------------------------------------
# Invariant 2 — the token-reachable write surface is pinned
# ---------------------------------------------------------------------------


def _token_reachable_write_routes() -> set[str]:
    """Every write route a full-scope personal access token can reach.

    ``OwnerScopedApiTokenAuthentication`` is first in
    ``DEFAULT_AUTHENTICATION_CLASSES`` and admits any full-scope token —
    ``api:full`` (the **default** for a newly minted one since #4388,
    ``_default_api_token_scopes``) or its original name ``legacy:full``. The
    scope taxonomy that would let a write be withheld is 0.6 work (#2661). So a
    route is reachable unless it opts
    out of that authenticator or carries ``IsNotTokenAuthenticated``.

    **The exclusion used to be ``TokenReadOnlyMethods``, and that was wrong in a way
    worth recording, because it is the failure mode this whole file exists to catch.**
    That guard is contributed at *runtime* by ``McpReadableViewMixin.get_permissions``,
    never listed in a class-level ``permission_classes``, so a walker reading only the
    static declaration never excluded a single view on account of it. Every unsafe
    route on the eight MCP-wrapped viewsets (tasks, projects, risks, labels, sprints,
    programs, backlog-items, board-config) was therefore pinned in the inventory as
    token-writable while it in fact 403'd — the inventory was *wrong in the safe
    direction*, and #2877 made it right without producing a diff. A tripwire that
    cannot see the thing it guards reports "no change" for a ~50-route widening.

    **#4461 hit the same blind spot from the other side.** ``WebhookViewSet``/
    ``ProgramWebhookViewSet`` add ``IsNotTokenAuthenticated`` to ``create``/``update``/
    ``partial_update`` only through a hand-rolled ``get_permissions`` — no class-level
    ``permission_classes`` at all — so the two webhook routes stayed pinned as
    token-writable (correctly, for ``destroy``) while the actual guard went unseen on
    the methods it covers. This check now calls ``_effective_permission_names`` (the
    same ``get_permissions()``-driven read ``test_action_permission_chain`` uses) per
    unsafe ``(method, action)`` pair, instead of reading ``permission_classes`` once for
    the whole class, so an action-scoped guard — present or absent — is seen instead of
    trusted to have been declared statically.
    """

    routes: set[str] = set()
    for path, entry in _walk():
        if _FORMAT_SUFFIX.search(path):
            continue
        cls = _view_class(entry)
        if cls is None:
            continue
        auth_names = {a.__name__ for a in getattr(cls, "authentication_classes", [])}
        if OwnerScopedApiTokenAuthentication.__name__ not in auth_names:
            continue

        pairs = _unsafe_pairs(entry, cls)
        if not pairs:
            continue
        # Reachable if ANY unsafe (method, action) lacks IsNotTokenAuthenticated in
        # what get_permissions() really returns for it — not what permission_classes
        # declares, which a per-action override (like the webhook viewsets' above)
        # makes an unsound read.
        if any(
            "IsNotTokenAuthenticated" not in _effective_permission_names(cls, action, method)
            for method, action in pairs
        ):
            routes.add(path)
    return routes


def _read_pinned_surface() -> set[str]:
    lines = TOKEN_WRITE_SURFACE_FILE.read_text().splitlines()
    return {ln.strip() for ln in lines if ln.strip() and not ln.lstrip().startswith("#")}


def test_token_reachable_write_surface_matches_the_inventory() -> None:
    """The set of token-writable routes is checked in, so growth is deliberate.

    0.5 (#2745, #2749) gets a literal checklist of what to govern. 0.4 gets a
    tripwire that fires if the surface grows between now and then — which, with
    agent-write work landing in the same window, it plausibly will.

    A route entering the set is the interesting direction: it means a new endpoint
    is writable by any personal access token, with attribution that resolves to the
    token's human owner; its writes are audited by the #4193 choke point (see
    ``test_token_writes_pass_the_audit_choke_point``).
    """

    actual = _token_reachable_write_routes()
    pinned = _read_pinned_surface()

    added = sorted(actual - pinned)
    removed = sorted(pinned - actual)

    assert not added, (
        f"{len(added)} route(s) became token-writable and are not in the inventory:\n"
        + "\n".join(f"    {r}" for r in added)
        + f"\n\nIf that is intended, add them to {TOKEN_WRITE_SURFACE_FILE.name} in the "
        "same MR and say so in the description — a token-writable route is one 0.5 has "
        "to govern (#2745)."
    )
    assert not removed, (
        f"{len(removed)} route(s) left the token-writable set:\n"
        + "\n".join(f"    {r}" for r in removed)
        + f"\n\nThat is usually good news. Remove them from {TOKEN_WRITE_SURFACE_FILE.name}."
    )


def test_the_inventory_is_not_vacuous() -> None:
    """Guard the guard.

    A bug in `_token_reachable_write_routes` that returned an empty set would make
    the invariant above pass against an empty file and report nothing forever.
    """

    pinned = _read_pinned_surface()
    assert len(pinned) > 100, (
        f"the pinned write surface has only {len(pinned)} entries — the walker is "
        "probably broken rather than the surface having shrunk that far"
    )
    assert "api/v1/projects/<pk>/tasks/bulk/" in pinned, (
        "the endpoint #2749 is specifically about is missing from the inventory — "
        "the walker is not seeing what it should"
    )


# ---------------------------------------------------------------------------
# Every token write passes the audit choke point (#4193)
# ---------------------------------------------------------------------------

TOKEN_WRITE_AUDIT_ALLOWLIST_FILE = Path(__file__).parent / "token_write_audit_allowlist.txt"

#: Authenticators on token-writable routes that can never yield an ``ApiToken`` as
#: ``request.auth``. Anything else must be a ``ProjectApiTokenAuthentication`` subclass,
#: whose ``Bearer tppm_`` header check is what makes the middleware open its
#: transaction before the view runs.
_NON_TOKEN_AUTHENTICATORS = {
    "CredentialCutoffJWTAuthentication",
    "JWTAuthentication",
    "SessionAuthentication",
    "CsrfExemptSessionAuthentication",
}


def _read_audit_allowlist() -> set[str]:
    lines = TOKEN_WRITE_AUDIT_ALLOWLIST_FILE.read_text().splitlines()
    return {ln.strip() for ln in lines if ln.strip() and not ln.lstrip().startswith("#")}


def _choke_point_bypasses() -> set[str]:
    """Token-writable routes whose view the middleware's outer transaction cannot wrap."""

    from django.db import DEFAULT_DB_ALIAS

    surface = _token_reachable_write_routes()
    return {
        path
        for path, entry in _walk()
        if path in surface
        and DEFAULT_DB_ALIAS in getattr(entry.callback, "_non_atomic_requests", set())
    }


def test_token_writes_pass_the_audit_choke_point() -> None:
    """A token-writable route is audited atomically or listed — and the list only shrinks.

    The choke point is ``AgentActionAuditMiddleware``: it wraps a token-presented unsafe
    request in a transaction and appends the chain row before the one ``COMMIT``. A view
    that opted out of ``ATOMIC_REQUESTS`` is not wrapped and is audited only after the
    fact, so it has to be named in ``token_write_audit_allowlist.txt``.
    """

    bypasses = _choke_point_bypasses()
    allowlist = _read_audit_allowlist()

    unlisted = sorted(bypasses - allowlist)
    stale = sorted(allowlist - bypasses)
    assert not unlisted, (
        f"{len(unlisted)} token-writable route(s) bypass the atomic audit choke point:\n"
        + "\n".join(f"    {r}" for r in unlisted)
        + "\n\nDrop transaction.non_atomic_requests from the view, or add the route to "
        f"{TOKEN_WRITE_AUDIT_ALLOWLIST_FILE.name} with a reason and say so in the docs."
    )
    assert not stale, (
        f"{len(stale)} allowlisted route(s) now pass the choke point:\n"
        + "\n".join(f"    {r}" for r in stale)
        + f"\n\nRemove them from {TOKEN_WRITE_AUDIT_ALLOWLIST_FILE.name} — it may only shrink."
    )


def test_every_token_write_authenticator_is_header_gated() -> None:
    """A new way to authenticate a token write cannot slip past the header check.

    The middleware decides to open its transaction from the ``Bearer tppm_`` header,
    because it must decide before the view runs. That is sound only while every
    authenticator able to yield an ``ApiToken`` is a ``ProjectApiTokenAuthentication``
    subclass, which accepts nothing else.
    """

    from trueppm_api.apps.projects.authentication import ProjectApiTokenAuthentication

    surface = _token_reachable_write_routes()
    unclassified: set[str] = set()
    for path, entry in _walk():
        if path not in surface:
            continue
        cls = _view_class(entry)
        for auth in getattr(cls, "authentication_classes", []):
            if issubclass(auth, ProjectApiTokenAuthentication):
                continue
            if auth.__name__ not in _NON_TOKEN_AUTHENTICATORS:
                unclassified.add(f"{auth.__module__}.{auth.__name__}")
    assert not unclassified, (
        "authenticator(s) on token-writable routes are neither header-gated token "
        f"authenticators nor known non-token ones: {sorted(unclassified)}. If one can "
        "yield an ApiToken, AgentActionAuditMiddleware must learn its credential shape."
    )


def test_the_audit_choke_point_is_installed_last() -> None:
    """Guard the guard: the middleware has to be innermost to wrap the view's block."""

    from django.conf import settings

    assert settings.MIDDLEWARE[-1] == (
        "trueppm_api.apps.agents.middleware.AgentActionAuditMiddleware"
    )


# ---------------------------------------------------------------------------
# The archive bypass stays scoped to ProjectViewSet (#3354)
# ---------------------------------------------------------------------------


def test_the_archive_bypass_is_scoped_to_the_project_viewset() -> None:
    """`_ARCHIVE_BYPASS_ACTIONS` must only exempt ProjectViewSet's own lifecycle actions.

    **This test used to be vacuous, and the way it was is the finding (#3414.)** It read
    the action map off ``entry.callback.initkwargs``. DRF's ``ViewSetMixin.as_view``
    assigns the map to ``view.actions`` and passes only the *remaining* kwargs to
    ``view.initkwargs``, so ``initkwargs["actions"]`` does not exist on any route in this
    project: the walk built an empty set and the assertion held over nothing from the day
    it was written. Meanwhile the premise it was defending had already failed — ``destroy``
    is router-minted on every ``ModelViewSet``, and twenty project-scoped viewsets carried
    ``IsProjectNotArchived`` while exposing it, so ``DELETE`` on a task, risk, dependency,
    comment, attachment, label, phase, baseline, membership or assignment answered 204 on
    an archived project.

    The bypass is now decided by ``_bypasses_archive_check``, which requires the view to
    be a ``ProjectViewSet`` instance. This asserts that property directly against a real
    view rather than re-deriving it from the route table, so it cannot be defeated the
    same way twice.
    """
    from trueppm_api.apps.access.permissions import IsProjectNotArchived

    class _NotTheProjectViewSet:
        action = "destroy"

    class _AlsoNotIt:
        action = "restore"

    for view in (_NotTheProjectViewSet(), _AlsoNotIt()):
        assert not IsProjectNotArchived._bypasses_archive_check(view), (  # type: ignore[arg-type]
            f"{type(view).__name__}.{view.action} still bypasses the archived check by "
            "action name. The bypass must be scoped to ProjectViewSet — every other "
            "viewset's destroy/restore is an ordinary write on a frozen plan."
        )

    from trueppm_api.apps.projects.views import ProjectViewSet

    lifecycle = ProjectViewSet()
    for action in sorted(IsProjectNotArchived._ARCHIVE_BYPASS_ACTIONS):
        lifecycle.action = action
        assert IsProjectNotArchived._bypasses_archive_check(lifecycle), (
            f"ProjectViewSet.{action} no longer bypasses the archived check — an Owner "
            "can no longer unarchive, delete or restore an archived project, which is "
            "the catch-22 the bypass exists to prevent."
        )
    lifecycle.action = "partial_update"
    assert not IsProjectNotArchived._bypasses_archive_check(lifecycle), (
        "ProjectViewSet.partial_update is an ordinary write and must not bypass"
    )

    # Guard the guard: the route table must still contain viewsets in the shape the
    # bypass used to leak through, or a later refactor could make this test theoretical.
    exposed: set[str] = set()
    for _path, entry in _walk():
        cls = _view_class(entry)
        if cls is None or not issubclass(cls, ViewSetMixin):
            continue
        if not any(
            p is IsProjectNotArchived for p in (getattr(cls, "permission_classes", []) or [])
        ):
            continue
        actions = set((getattr(entry.callback, "actions", None) or {}).values())
        if (
            actions & IsProjectNotArchived._ARCHIVE_BYPASS_ACTIONS
            and cls.__name__ != "ProjectViewSet"
        ):
            exposed.add(cls.__name__)
    assert len(exposed) >= 10, (
        f"expected many non-ProjectViewSet viewsets to expose a bypass-named action "
        f"(they are why the scoping exists), found {sorted(exposed)} — the walker is "
        "probably reading the wrong attribute again."
    )


# ---------------------------------------------------------------------------
# Invariant 3 — every project-scoped WRITE route enforces archived state (#3414)
# ---------------------------------------------------------------------------
#
# The membership invariant above is scoped to routes whose URL NAMES a project. That is
# the right scope for #2745 and the wrong one for archived enforcement: the routes that
# skip the archived gate are overwhelmingly top-level — `poker/<pk>/vote/`,
# `slip-conflicts/<pk>/acknowledge/`, `project-resources/` — so the suite was green while
# the class was unprotected. !2318 censused 168 `permission_classes` declarations by
# hand, narrowed to one family, and said in as many words that a route-table invariant
# was the durable fix. This is it.
#
# Four things make it more than a second frozen list:
#
# 1. **It resolves what the view REALLY applies.** `get_permissions()` is called on an
#    instantiated view with the action bound, exactly as `test_action_permission_chain`
#    does — because 38 viewsets hand-roll `get_permissions` and a class-level
#    `permission_classes` read reports the wrong answer on all of them (`CalendarViewSet`
#    declares three project classes and applies `IsOrgAdmin`).
#
# 2. **The unit is a (route, action) pair, not a route.** One router route serves several
#    actions with different permission chains — `members/<pk>/` gates `partial_update`
#    and exempts `destroy`, `webhooks/<pk>/` gates the writes and leaves `deliveries`
#    a plain read. Unioning a route's permissions would let one gated action vouch for
#    an ungated sibling, which is the exact masking this file exists to prevent.
#
# 3. **A declared class does not count unless it can FIRE.** This is the whole point.
#    `IsProjectNotArchived` on a route whose kwarg is `pk` with no `project_url_kwarg`
#    resolves nothing and returns True in `has_permission` (#2745); on a viewset whose
#    model has no route to a project, `has_object_permission` resolves nothing — before
#    #3587 that also returned True (fail open); now it returns False (fail closed, see
#    Invariant 5 below, which audits every route that shape could 403 a legitimate
#    write on instead); on a top-level `create`, DRF never calls `has_object_permission`
#    at all. All three shapes shipped in this codebase with the class declared, which is
#    why "add the permission class" is a review-proof false fix.
#
# 4. **The denominator is pinned**, so the scan cannot go green by enumerating nothing.

ARCHIVED_BY_KWARG = "IsProjectNotArchived resolves the project in has_permission"
ARCHIVED_BY_OBJECT = "object-level check — has_object_permission resolves the project"
ARCHIVED_IN_BODY = "explicit archived check in the view body"
ARCHIVED_EXEMPT = "declared archived_write_exempt on the view"

#: Idioms that count as an in-body archived check. Deliberately broad — `is_archived`
#: matches a `filter(is_archived=False)` and even a comment — and therefore paired with
#: `ARCHIVED_BODY_ENTRIES` below: a match only counts for an entry that is *also* pinned
#: there by name. A substring scan can show that a mention exists; only the pinned list
#: says a human decided it was a check.
_ARCHIVED_BODY_IDIOMS = (
    "assert_project_not_archived(",
    "_is_project_archived(",
    "IsProjectNotArchived(",
    "is_archived",
)

#: The minimum size of the enumerated write surface. A refactor that renames
#: `get_permissions`, moves the URLconf, or breaks `_walk` would otherwise empty the scan
#: and pass over nothing — the failure mode #2877 recorded on the token inventory, where
#: a walker that could not see its own guard reported "no change" for a ~50-route
#: widening. Raise this when the surface genuinely grows; never lower it to get green.
_MIN_PROJECT_SCOPED_WRITE_ENTRIES = 180

#: Attribute a view sets to opt out. Either a string (the whole view is exempt) or a
#: ``{action: reason}`` mapping when only some of a viewset's actions are — revoking a
#: project API token is exempt while minting one is not, and they share a class.
#:
#: It lives ON THE VIEW rather than in a list here so it travels with the code it
#: excuses — the same reason `data-clip-ok` lives on the element. A list in this file
#: would keep passing after the view it names was rewritten into something the reason no
#: longer describes.
ARCHIVED_EXEMPT_ATTR = "archived_write_exempt"


def _archived_kwargs_in(path: str) -> set[str]:
    """Every URL kwarg name a route captures, in `path()` and `re_path()` form."""
    pattern = re.compile(r"<(?:[a-z]+:)?(\w+)>|\(\?P<(\w+)>")
    return {m.group(1) or m.group(2) for m in pattern.finditer(path)}


def _effective_permission_names(cls: type, action: str | None, method: str) -> set[str]:
    """The permission classes `get_permissions()` really returns for this (route, action).

    Runtime, not AST, and for the same reason `test_action_permission_chain` is: a
    hand-rolled `get_permissions` chain can name an action with `==`, `in`, a dict, or a
    helper, and a static reader that missed one form would silently stop covering that
    viewset instead of failing.
    """
    view = cls()
    view.action = action
    view.format_kwarg = None
    view.kwargs = {}
    view.request = Request(APIRequestFactory().generic(method, "/"))
    # DRF applies an `@action(permission_classes=[...])` override as an init kwarg on the
    # instance, so a bare `cls()` would report the CLASS default and miss it (#3642).
    handler = getattr(cls, action, None) if action else None
    override = getattr(handler, "kwargs", {}).get("permission_classes")
    if override is not None:
        view.permission_classes = override
    names = {type(permission).__name__ for permission in view.get_permissions()}
    # ADR-1485 D1: ``IsNotTokenForScopeDecision`` refuses every token exactly as
    # ``IsNotTokenAuthenticated`` does (it only changes the audit mark), so it
    # reads as that class here. ``IsNotFullTokenAuthenticated`` deliberately does not.
    if names & {"IsNotTokenForScopeDecision", "IsNotTokenForTimesheetReview"}:
        names.add("IsNotTokenAuthenticated")
    return names


def _unsafe_pairs(entry: URLPattern, cls: type) -> list[tuple[str, str | None]]:
    """`(method, action)` for each unsafe method this route serves.

    Reads `entry.callback.actions`, **not** `initkwargs["actions"]`. DRF's
    `ViewSetMixin.as_view` assigns the action map to `view.actions` and passes only the
    remaining kwargs to `view.initkwargs`, so the latter never contains an `actions`
    key — a reader of `initkwargs` enumerates an empty map for every router route in the
    project and reports no findings forever. That is exactly what
    `test_no_viewset_but_projectviewset_exposes_an_archive_bypass_action` did before
    #3414.
    """
    actions = getattr(entry.callback, "actions", None) or {}
    if actions:
        return [(m.upper(), a) for m, a in actions.items() if m.upper() in UNSAFE_METHODS]
    return [
        (m.upper(), None)
        for m in getattr(cls, "http_method_names", [])
        if m.upper() in UNSAFE_METHODS and hasattr(cls, m)
    ]


def _own_source(cls: type | None) -> str:
    """Source of every class in the MRO that we wrote, plus any `@api_view` body.

    The MRO walk matters: `_PokerBase` holds the `check_object_permissions` call that
    gates all six poker routes, and reading only the leaf class would report six ungated
    write routes that are in fact gated. It is filtered to `trueppm_api` modules because
    DRF's own `APIView` source contains the *definition* of `check_object_permissions`,
    which would make every view in the project match.
    """
    if cls is None:
        return ""
    targets: list[Any] = [
        k
        for k in getattr(cls, "__mro__", [cls])
        if getattr(k, "__module__", "").startswith("trueppm_api")
    ]
    targets += _wrapped_function_views(cls)
    out = []
    for target in targets:
        try:
            out.append(inspect.getsource(target))
        except (OSError, TypeError):
            continue
    return "\n".join(out)


def _object_hop_resolves(cls: type) -> bool:
    """Can `_get_project_id_from_obj` reach a project from this viewset's model?

    Before #3587, `has_object_permission` returned True when it could not resolve a
    project id — a fail-open — so a detail route on a model with no route to a
    project was not gated by a declared `IsProjectNotArchived`, however it read.
    #3587 flipped that branch to fail CLOSED instead: an unresolvable object is now
    refused, which is strictly safer for a route this function judges correctly, but
    makes a route it judges *wrong* (the "nothing to judge" shortcut below, in
    particular) a correctness bug in the other direction — see Invariant 5 further
    down in this file, which audits every route that shortcut reaches.

    Two details, both load-bearing:

    - checked with `hasattr` on the model CLASS, because the resolver uses `hasattr`
      too and several models expose `project_id` as a *property* rather than a column
      (`RetroBoardItem.project_id` walks retro → sprint → project, `TaskResource`'s
      walks task → project). A `_meta.get_fields()` check would report those as
      unresolvable and demand exemptions for routes that are correctly gated.
    - a NULLABLE concrete FK does not count. Django installs the descriptor on the
      class either way, so `hasattr` is True while `obj.project_id` is `None` at
      runtime — and `None` now fails CLOSED (#3587; it used to fail open). A property
      cannot be inspected for nullability, so it is taken at its word; a concrete
      field is checked.
    """
    queryset = getattr(cls, "queryset", None)
    if queryset is None:
        return True  # APIView, or a get_queryset-only viewset — nothing to judge.
    model = queryset.model
    if model.__name__ == "Project":
        return True
    for attr in ("project_id", "predecessor_id"):
        if not hasattr(model, attr):
            continue
        try:
            field = model._meta.get_field(attr.removesuffix("_id"))
        except Exception:
            return True
        if not getattr(field, "null", False):
            return True
    return False


def _project_resolving_permission_classes() -> set[str]:
    """Permission classes that resolve a project from EITHER a URL kwarg or an object.

    Wider than `_project_scoped_permission_classes` above, which the membership
    invariant uses: that one keys on `_project_pk_from_view` alone, because #2745 is a
    URL-kwarg defect. Archived enforcement also runs object-level, so a class that only
    resolves through `_get_project_id_from_obj` — `IsTaskScopeManager` is the live
    example, and it is the only thing marking `slip-conflicts/<pk>/acknowledge/` as
    project-scoped — has to count here or that route leaves the denominator entirely.
    """
    return {"IsProjectNotArchived"} | _permission_classes_matching(
        *_PROJECT_KWARG_IDIOMS, "_get_project_id_from_obj"
    )


def _entry_key(path: str, action: str | None, method: str) -> str:
    """Stable name for one (route, action) pair — what the pinned sets are keyed by."""
    return f"{path}::{action or method.lower()}"


def _model_resolves_project(cls: type, *, max_depth: int = 3) -> bool:
    """Does the view's queryset model have a forward-FK path to ``projects.Project``?

    A fact about the data model, not a human decision: a route cannot un-declare it by
    editing a set or dropping a permission class (#3642). It is the discovery signal for
    a route whose project-scope is carried only by an in-body check — pinning such a
    route in ``ARCHIVED_BODY_ENTRIES`` used to be its *own* discovery signal, which made
    the pin circular (removing it removed the route from the surface it was checked
    against, and with it all archived coverage, silently).

    Walks concrete NON-NULL forward FKs (and one-to-ones) breadth-first to ``max_depth`` hops. A
    viewset without a class-level ``queryset`` yields False and must carry another
    signal.
    """
    queryset = getattr(cls, "queryset", None)
    if queryset is None:
        return False
    seen: set[type] = set()
    frontier = [queryset.model]
    for _ in range(max_depth):
        nxt: list[type] = []
        for model in frontier:
            if model in seen:
                continue
            seen.add(model)
            for field in model._meta.get_fields():
                if not (field.many_to_one or field.one_to_one) or not field.concrete:
                    continue
                if field.null:
                    # A nullable hop can be NULL at runtime, so it cannot be relied on
                    # to name a project (`FailedTask.project` is the live example: an
                    # operator row that survives the project's deletion).
                    continue
                target = field.related_model
                if target is None or isinstance(target, str):
                    continue
                if target.__name__ == "Project" and target._meta.app_label == "projects":
                    return True
                nxt.append(target)
        frontier = nxt
    return False


def _project_scoped_write_entries() -> list[
    tuple[str, str, URLPattern, str | None, set[str], list[str]]
]:
    """Every (write route, action) pair that touches a single project.

    Discovery is a union of runtime signals rather than one, because no single one
    covers the surface: `slip-conflicts/<pk>/acknowledge/` names no project and applies
    no project-scoped class (its gate is in the body), while `project-resources/` names
    no project but applies four.

    The signals are: the URL names a project; the view declares `project_url_kwarg`; a
    project-resolving permission class is applied; one is inherited but dropped for this
    action; the view's queryset model has an FK path to `Project`
    (`_model_resolves_project`). Membership in `ARCHIVED_BODY_ENTRIES` is deliberately
    NOT a signal (#3642).

    Returns `(key, path, entry, action, effective_permission_names, why_project_scoped)`.
    """
    scoped = _project_resolving_permission_classes()
    rows = []
    for path, entry in _walk():
        if _FORMAT_SUFFIX.search(path) or path.startswith("admin/"):
            continue
        cls = _view_class(entry)
        if cls is None:
            continue
        inherited: set[str] = set()
        for klass in getattr(cls, "__mro__", []):
            declared = klass.__dict__.get("permission_classes") or []
            inherited |= {p.__name__ for p in declared}
        kwargs = _archived_kwargs_in(path)
        for method, action in _unsafe_pairs(entry, cls):
            key = _entry_key(path, action, method)
            effective = _effective_permission_names(cls, action, method)
            why: list[str] = []
            if _PROJECT_SEGMENT.search(path) or DEFAULT_PROJECT_URL_KWARG in kwargs:
                why.append("url names a project")
            if isinstance(getattr(cls, "project_url_kwarg", None), str):
                why.append("view declares project_url_kwarg")
            if effective & scoped:
                why.append(f"applies {sorted(effective & scoped)}")
            elif inherited & scoped:
                # A viewset whose chain drops the project classes for THIS action still
                # belongs to the surface — `DependencyViewSet.accept` swaps them for a
                # body check, and dropping it from the denominator would excuse exactly
                # the actions most likely to have lost the gate by accident.
                why.append(f"inherits {sorted(inherited & scoped)}")
            if _model_resolves_project(cls):
                # Structural, so a route held only by an in-body check (#3569 dropped
                # `TaskSkillRequirementViewSet`'s declared-but-inert class) is still found.
                # Deliberately NOT "is pinned in ARCHIVED_BODY_ENTRIES": that made discovery
                # circular — removing the pin removed the route from the surface (#3642).
                why.append("model resolves a project")
            if why:
                rows.append((key, path, entry, action, effective, why))
    return rows


def _archived_exemption_reason(cls: type, action: str | None) -> str | None:
    """The stated reason this (view, action) is exempt, or None.

    A plain string exempts the whole view. A mapping exempts only the actions it names,
    which is what lets `ProjectApiTokenViewSet` refuse token *minting* on an archived
    project while still allowing token *revocation* — two actions, one class.
    """
    declared = getattr(cls, ARCHIVED_EXEMPT_ATTR, None)
    if isinstance(declared, str):
        return declared
    if isinstance(declared, dict) and action is not None:
        value = declared.get(action)
        return value if isinstance(value, str) else None
    return None


def _archived_enforcement_path(
    key: str, path: str, entry: URLPattern, action: str | None, effective: set[str]
) -> str | None:
    """How this (route, action)'s archived check actually fires — or None if it does not."""
    cls = _view_class(entry)
    assert cls is not None
    reason = _archived_exemption_reason(cls, action)
    if reason is not None and reason.strip():
        return ARCHIVED_EXEMPT

    source = _own_source(cls)
    if "IsProjectNotArchived" in effective:
        if _declared_project_kwarg(entry) in _archived_kwargs_in(path):
            return ARCHIVED_BY_KWARG
        if (
            issubclass(cls, ViewSetMixin)
            and "pk" in _archived_kwargs_in(path)
            and _object_hop_resolves(cls)
        ):
            return ARCHIVED_BY_OBJECT
        if "check_object_permissions(" in source:
            # The view hands DRF an object itself — `_PokerBase._session` resolves the
            # round's Project and checks against that, `ProjectCommitView` against the
            # project it just fetched. Every declared class's `has_object_permission`
            # runs on it, `IsProjectNotArchived` included, so the gate does fire even
            # though neither the kwarg nor the viewset path above can see it.
            return ARCHIVED_BY_OBJECT
    if key in ARCHIVED_BODY_ENTRIES and any(idiom in source for idiom in _ARCHIVED_BODY_IDIOMS):
        return ARCHIVED_IN_BODY
    return None


#: (route, action) pairs whose archived enforcement lives in the view body rather than in
#: a permission class that can fire on its own. Pinned by name so deleting one of those
#: calls is a failing test with a route in the message, not a silent return to fail-open
#: — and so the deliberately loose `is_archived` idiom above cannot certify a route
#: nobody decided about.
#:
#: Every entry is here for one of the structural reasons the permission class cannot
#: cover: the project arrives in the request BODY, the route is an `@api_view` function
#: whose generated class carries no `project_url_kwarg`, or the object handed to
#: `has_object_permission` has no relation the resolver walks.
ARCHIVED_BODY_ENTRIES: frozenset[str] = frozenset(
    {
        "api/v1/allocations/::post",
        "api/v1/^project-resources/$::create",
        "api/v1/^task-resources/$::create",
        # ADR-1464: many projects in one body, each judged alone. An archived one is
        # reported as `archived` and left unwritten; it does not fail the others.
        "api/v1/^projects/reconfirm-health/$::reconfirm_health",
        "api/v1/^task-skill-requirements/$::create",
        "api/v1/^task-skill-requirements/(?P<pk>[^/.]+)/$::update",
        "api/v1/^task-skill-requirements/(?P<pk>[^/.]+)/$::partial_update",
        "api/v1/^task-skill-requirements/(?P<pk>[^/.]+)/$::destroy",
        "api/v1/^slip-conflicts/(?P<pk>[^/.]+)/acknowledge/$::acknowledge",
        "api/v1/integrations/projects/<uuid:project_pk>/git-webhook/::post",
        "api/v1/projects/<str:pk>/monte-carlo/::post",
        "api/v1/projects/<str:pk>/schedule/::post",
        "api/v1/projects/<uuid:pk>/sync/::post",
        "api/v1/^acceptance-criteria/$::create",
        # ADR-0120 D2/C2: `accept`/`reject` deliberately swap the project-scoped classes
        # for a body check, because authority over a pending cross-project edge belongs
        # to the DOWNSTREAM project and the generic classes resolve the predecessor's.
        # The archived check follows the same successor project.
        "api/v1/^dependencies/(?P<pk>[^/.]+)/accept/$::accept",
        "api/v1/^dependencies/(?P<pk>[^/.]+)/reject/$::reject",
        # Flat routes with no project in the URL; `_act` resolves the scope change's
        # task project and refuses an archived one before the role gate (#4650).
        "api/v1/scope-changes/<pk>/accept/::accept",
        "api/v1/scope-changes/<pk>/reject/::reject",
    }
)


# Walks every route and reads its source: 88-155s under coverage in CI, against the
# 180s ceiling in pyproject.toml, which kills the xdist worker without naming itself.
@pytest.mark.timeout(600)
def test_every_project_scoped_write_route_enforces_archived_state() -> None:
    """A write that touches one project must be refusable when that project is archived.

    Archived is a hard read-only contract (#530), and it is *lifecycle state, not
    authority* — which is why it cannot be left to the role classes and why a route that
    omits it does not look wrong in review. The four accepted enforcement paths are the
    four ways it can actually run; anything else is a route where the contract is
    documented and not kept.
    """
    unenforced = [
        (key, getattr(_view_class(entry), "__name__", "?"), why)
        for key, path, entry, action, effective, why in _project_scoped_write_entries()
        if _archived_enforcement_path(key, path, entry, action, effective) is None
    ]

    assert unenforced == [], (
        "project-scoped write route(s) with no archived enforcement on any path:\n"
        + "\n".join(f"    {k}  view={v}  ({'; '.join(w)})" for k, v, w in sorted(unenforced))
        + "\n\nFix by (a) adding IsProjectNotArchived where the route names the project "
        "in a kwarg the view declares, (b) calling assert_project_not_archived(...) in "
        "the body where the project comes from the request body or a relation the "
        "permission class cannot walk — and adding the entry to ARCHIVED_BODY_ENTRIES — "
        'or (c) setting `archived_write_exempt = "<reason>"` (or `{"<action>": '
        '"<reason>"}`) on the view if the write genuinely must survive archiving. '
        "Appending the permission class WITHOUT a resolvable kwarg is the false fix this "
        "test exists to catch (#2745, #3414)."
    )


# Walks every route and reads its source: 88-155s under coverage in CI, against the
# 180s ceiling in pyproject.toml, which kills the xdist worker without naming itself.
@pytest.mark.timeout(600)
def test_body_enforced_archived_entries_keep_their_check() -> None:
    """The entries that can only be gated in the body are an inventory, not an accident.

    `_archived_enforcement_path` reports the FIRST path it finds, so an entry that later
    gains a resolvable kwarg legitimately leaves this set — but one that leaves it
    because someone deleted the call is a live fail-open, and the first test would only
    catch it if nothing else on the class happened to match an idiom.
    """
    actual = {
        key
        for key, path, entry, action, effective, _ in _project_scoped_write_entries()
        if _archived_enforcement_path(key, path, entry, action, effective) == ARCHIVED_IN_BODY
    }
    missing = sorted(ARCHIVED_BODY_ENTRIES - actual)
    assert missing == [], (
        "entry/entries no longer carry an in-body archived check:\n"
        + "\n".join(f"    {p}" for p in missing)
        + "\n\nIf the route moved to a permission class that really fires, drop it from "
        "ARCHIVED_BODY_ENTRIES. If the call was refactored away, that route now accepts "
        "writes to archived projects — restore it."
    )


def test_archived_write_exemptions_state_a_reason() -> None:
    """Every opt-out names itself and says why, and the set of them is pinned.

    An exemption is a decision that archived does not apply to a particular write. It is
    allowed — revoking a share link, revoking a leaked API token, removing yourself from
    a project and cancelling an in-flight run all have to survive archiving — but it must
    be a sentence somebody wrote, on the view, and adding one must show up as a diff in
    this file rather than as one more quiet attribute.
    """
    exempt: dict[str, str] = {}
    for key, _path, entry, action, _effective, _why in _project_scoped_write_entries():
        cls = _view_class(entry)
        assert cls is not None
        reason = _archived_exemption_reason(cls, action)
        if reason is not None:
            assert len(reason.strip()) >= 40, (
                f"{cls.__name__}.{action} sets {ARCHIVED_EXEMPT_ATTR} to {reason!r} — it "
                "must be a sentence saying why this write survives archiving, not a flag."
            )
            exempt[key] = reason

    added = sorted(set(exempt) - ARCHIVED_EXEMPT_ENTRIES)
    removed = sorted(ARCHIVED_EXEMPT_ENTRIES - set(exempt))
    assert not added, (
        "new archived-write exemption(s) not recorded in ARCHIVED_EXEMPT_ENTRIES:\n"
        + "\n".join(f"    {p}\n        {exempt[p]}" for p in added)
        + "\n\nAdd them here in the same MR so the opt-out is reviewed rather than "
        "merged as an attribute nobody read."
    )
    assert not removed, (
        "ARCHIVED_EXEMPT_ENTRIES names entry/entries that no longer claim an exemption:\n"
        + "\n".join(f"    {p}" for p in removed)
        + "\n\nA stale entry makes this test vacuous for that route — remove it."
    )


#: The (route, action) pairs that deliberately keep working on an archived project. Each
#: one's reason lives on its view; this set exists so adding one is a reviewable diff.
#:
#: Three of the six are *revocation* — a share link, a project API token, a membership.
#: They share one argument: archiving freezes a plan, it does not stop an already-issued
#: credential or an already-granted seat from working, so closing the only route that
#: takes one away would strand an admin holding a live grant on a frozen project.
ARCHIVED_EXEMPT_ENTRIES: frozenset[str] = frozenset(
    {
        # ADR-1478: the caller's own per-project navigation row, not project data.
        "api/v1/projects/<pk>/views/::patch",
        "api/v1/projects/<pk>/views/apply-seed/::post",
        "api/v1/projects/<pk>/views/reset/::post",
        "api/v1/^calendars/$::create",
        "api/v1/^calendars/(?P<pk>[^/.]+)/$::destroy",
        "api/v1/^calendars/(?P<pk>[^/.]+)/$::partial_update",
        "api/v1/^calendars/(?P<pk>[^/.]+)/$::update",
        "api/v1/programs/<program_pk>/api-tokens/::create",
        "api/v1/programs/<program_pk>/api-tokens/<pk>/::destroy",
        "api/v1/^projects/(?P<pk>[^/.]+)/export/$::export",
        "api/v1/^projects/(?P<pk>[^/.]+)/visit/$::visit",
        "api/v1/projects/<project_pk>/api-tokens/<pk>/::destroy",
        "api/v1/projects/<uuid:project_pk>/members/<uuid:pk>/::destroy",
        "api/v1/projects/<project_pk>/share-links/<link_id>/revoke/::post",
        "api/v1/projects/<project_pk>/task-runs/<pk>/cancel/::cancel",
        "api/v1/projects/<uuid:pk>/notification-preferences/::patch",
        "api/v1/workspace/groups/<uuid:group_id>/projects/<uuid:project_id>/::delete",
        # Replaying a dead letter writes the delivery row only (#5121).
        "api/v1/^projects/(?P<project_pk>[^/.]+)/webhooks/(?P<pk>[^/.]+)/deliveries/"
        "(?P<delivery_id>[0-9a-fA-F-]{32,36})/replay/$::replay",
    }
)


def test_dropping_a_body_pin_is_not_a_silent_loss_of_archived_coverage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Removing a pin must leave the route in the surface AND failing (#3642).

    `task-skill-requirements/$::create` is held only by an in-body check, so it is the
    pin-only route. Its discovery must come from the model's FK path to Project, not from
    the pin: with the pin removed the route must still be enumerated, and with nothing
    to certify its in-body check it must be reported unenforced.
    """
    key = "api/v1/^task-skill-requirements/$::create"
    assert key in ARCHIVED_BODY_ENTRIES
    monkeypatch.setattr(
        sys.modules[__name__], "ARCHIVED_BODY_ENTRIES", ARCHIVED_BODY_ENTRIES - {key}
    )
    rows = {row[0]: row for row in _project_scoped_write_entries()}
    assert key in rows, "route left the surface when its pin was removed"
    k, path, entry, action, effective, why = rows[key]
    assert "model resolves a project" in why
    assert _archived_enforcement_path(k, path, entry, action, effective) is None


def test_every_body_pin_is_discovered_without_the_pin() -> None:
    """No pinned entry may depend on being pinned to be enumerated (#3642)."""
    found = {row[0]: row[5] for row in _project_scoped_write_entries()}
    for key in ARCHIVED_BODY_ENTRIES:
        assert found.get(key), f"{key} is enumerated only because it is pinned (or not at all)"


def test_the_archived_scan_is_not_vacuous() -> None:
    """Guard the guard.

    Every assertion above is over a set this walker builds. If the walker breaks — a
    URLconf move, a `get_permissions` rename, a `_walk` regression — the set empties and
    all three tests pass while covering nothing. That is not hypothetical: the archive
    bypass test in this file read the action map off `initkwargs`, where DRF never puts
    it, and asserted over an empty set from the day it was written until #3414.
    """
    entries = _project_scoped_write_entries()
    assert len(entries) >= _MIN_PROJECT_SCOPED_WRITE_ENTRIES, (
        f"only {len(entries)} project-scoped write entries enumerated (expected >= "
        f"{_MIN_PROJECT_SCOPED_WRITE_ENTRIES}). The walker has stopped seeing them — fix "
        "the discovery rather than lowering the floor."
    )

    keys = {key for key, *_ in entries}
    # Three entries that must stay in the denominator, one per discovery signal, so a
    # narrowing of any single signal fails loudly instead of shrinking the surface.
    for probe in (
        "api/v1/projects/<pk>/tasks/bulk/::post",  # url names a project
        "api/v1/^task-resources/$::create",  # top-level; found via its permission classes
        "api/v1/^slip-conflicts/(?P<pk>[^/.]+)/acknowledge/$::acknowledge",  # via inheritance
    ):
        assert probe in keys, f"{probe} dropped out of the project-scoped write surface"

    # Discovery must not depend on the pin (#3642): a pinned entry that is only found
    # because it is pinned is circular, and removing the pin would silently drop all its
    # archived coverage. Pins are discovered above without consulting the set, so this
    # also catches a stale pin for a route that was renamed or deleted.
    assert keys >= ARCHIVED_BODY_ENTRIES, (
        "ARCHIVED_BODY_ENTRIES names entry/entries outside the enumerated surface: "
        f"{sorted(ARCHIVED_BODY_ENTRIES - keys)}"
    )
    assert keys >= ARCHIVED_EXEMPT_ENTRIES, (
        "ARCHIVED_EXEMPT_ENTRIES names entry/entries outside the enumerated surface: "
        f"{sorted(ARCHIVED_EXEMPT_ENTRIES - keys)}"
    )


# ---------------------------------------------------------------------------
# Invariant 4 — no unsafe route fails OPEN on unresolvable scope (#3767)
# ---------------------------------------------------------------------------
#
# Invariant 1 above asks "does a route that NAMES a project enforce it somewhere". That
# is the #2745 shape and it is the wrong scope for this one: the routes that fail open
# here overwhelmingly name no project at all — `/api/v1/tasks/` create, `/poker/<pk>/
# vote/`, `/project-resources/`. Until #3767 the fourteen role/membership classes ended
# `has_permission` with a bare `return True` whenever the URL kwarg did not resolve, so
# the layer was safe only as a property of each call site. This asserts the property is
# now the layer's.
#
# Three things make it more than a third frozen list:
#
# 1. **It runs the real decision function.** `permissions._unresolved_scope_allows` is
#    the single place the default lives, and this calls it against a view instance
#    carrying the route's own kwargs. A test that re-derived the rule could certify a
#    verdict the running code does not reach — which is exactly what
#    `_declared_project_kwarg` exists to prevent for invariant 1.
#
# 2. **An unknown project id is out of scope by construction, not by omission.** It
#    needs a DECLARED kwarg that IS present in the URL, which is structurally resolvable
#    and therefore never reaches this scan. The resolver's 404 for an unknown or trashed
#    id (#3129's 404, not a 403 existence oracle; #4577) is tested at the unit level in
#    `test_unresolvable_scope_fails_closed.py`, where a DB is available.
#
# 3. **The denominator is pinned**, so a refactor that stops the walker seeing these
#    routes fails loudly rather than passing over nothing.

SCOPE_ALLOWED_BY_OBJECT_CHECK = "ViewSet detail route — get_object() runs the object check"
SCOPE_ALLOWED_BY_DECLARATION = "view declares resolves_scope_in_body"
SCOPE_DENIED = "denied — the layer refuses an unsafe write it cannot scope"

#: The minimum number of (route, action) pairs that must land in this scan. See
#: `_MIN_PROJECT_SCOPED_WRITE_ENTRIES` for why a floor is here at all.
_MIN_UNRESOLVABLE_SCOPE_ENTRIES = 80


def _scope_family_classes() -> tuple[set[str], set[str]]:
    """The project-side and program-side halves of the #3767 family, by source.

    Discovered rather than listed, so a fifteenth class written in the same shape is
    covered the day it is added. Deliberately keyed on the DISCRIMINATED resolvers
    only: `IsProjectNotArchived` and `IsProgramNotClosed` still call the thin
    `_project_pk_from_view` wrapper and are #3587's subject, not this one's — the two
    issues must not be closed against each other.
    """
    return (
        _permission_classes_matching("_resolve_project_scope"),
        _permission_classes_matching("_resolve_program_scope"),
    )


def _synthetic_view(cls: type, path: str, action: str | None, method: str) -> Any:
    """An instance of ``cls`` populated as DRF would populate it for this route."""
    view = cls()
    view.action = action
    view.format_kwarg = None
    # A probe value per captured kwarg. The VALUE is irrelevant — `_object_permission_
    # will_run` and `_scope_in_body_reason` read only which keys are present and what
    # the view declares — but the KEYS have to be the route's real ones or a detail
    # route would be misread as a list route.
    view.kwargs = {
        name: "00000000-0000-0000-0000-000000000000" for name in _archived_kwargs_in(path)
    }
    view.request = Request(APIRequestFactory().generic(method, "/"))
    return view


def _unresolvable_scope_write_entries() -> list[tuple[str, str, URLPattern, str | None, Any]]:
    """Every unsafe (route, action) whose scope the permission layer cannot resolve.

    Returns ``(key, path, entry, action, view)`` — the view instance so the caller can
    ask the real decision function rather than re-deriving it.
    """
    project_classes, program_classes = _scope_family_classes()
    rows = []
    for path, entry in _walk():
        if _FORMAT_SUFFIX.search(path) or path.startswith("admin/"):
            continue
        cls = _view_class(entry)
        if cls is None:
            continue
        kwargs = _archived_kwargs_in(path)
        project_resolvable = _declared_project_kwarg(entry) in kwargs
        program_resolvable = "program_pk" in kwargs
        for method, action in _unsafe_pairs(entry, cls):
            effective = _effective_permission_names(cls, action, method)
            unresolvable = (effective & project_classes and not project_resolvable) or (
                effective & program_classes and not program_resolvable
            )
            if not unresolvable:
                continue
            rows.append(
                (
                    _entry_key(path, action, method),
                    path,
                    entry,
                    action,
                    _synthetic_view(cls, path, action, method),
                )
            )
    return rows


def _scope_verdict(view: Any) -> str:
    """How the RUNNING permission layer answers an unresolvable scope for this view."""
    if not permissions_module._unresolved_scope_allows(
        view.request, view, permissions_module.ScopeResolution.ABSENT
    ):
        return SCOPE_DENIED
    if permissions_module._object_permission_will_run(view):
        return SCOPE_ALLOWED_BY_OBJECT_CHECK
    return SCOPE_ALLOWED_BY_DECLARATION


def test_no_unsafe_route_fails_open_on_unresolvable_scope() -> None:
    """An unsafe write the permission layer cannot scope must be refused or declared.

    This is the invariant #3767 exists to create. Before it, a new `detail=False` write
    action on a flat route inherited `return True` from every project- and program-scoped
    class it declared and was gated by nothing but whatever its author remembered to
    write in the body — the bug class `TaskViewSet.delete_untouched_seeded` documents in
    its own docstring, and the reason that docstring had to exist.

    A route reaching this test un-denied and un-declared is not a style issue: it is an
    authenticated caller reaching a project write with no membership check at all.
    """
    failing = [
        (key, getattr(_view_class(entry), "__name__", "?"))
        for key, _path, entry, _action, view in _unresolvable_scope_write_entries()
        if _scope_verdict(view) == SCOPE_ALLOWED_BY_DECLARATION
        and permissions_module._scope_in_body_reason(view) is None
    ]
    assert failing == [], (
        "route(s) reach an unsafe write with a scope the permission layer cannot "
        "resolve, and are neither denied nor declared:\n"
        + "\n".join(f"    {k}  view={v}" for k, v in sorted(failing))
    )


#: The (route, action) pairs whose project/program scope arrives somewhere the permission
#: layer cannot see it, and which therefore carry a `resolves_scope_in_body` declaration.
#: Pinned by name for the same reason `ARCHIVED_BODY_ENTRIES` is: the declaration is an
#: opt-out of the layer's default, and adding one must be a reviewable diff in this file
#: rather than one more quiet attribute on a view.
#:
#: Every entry is here for one of three structural reasons — the project arrives in the
#: request BODY (the `create`s), the route is keyed by a sibling id rather than a project
#: id (poker), or declaring `project_url_kwarg` would itself be wrong (`commit/`, whose
#: 403-vs-404 discrimination #3129 closed).
SCOPE_IN_BODY_ENTRIES: frozenset[str] = frozenset(
    {
        "api/v1/^acceptance-criteria/$::create",
        "api/v1/^dependencies/$::create",
        "api/v1/^project-resources/$::create",
        "api/v1/^projects/$::create",
        "api/v1/^recurrence-rules/$::create",
        "api/v1/^task-resources/$::create",
        "api/v1/^tasks/$::create",
        "api/v1/^tasks/delete-untouched-seeded/$::delete_untouched_seeded",
        "api/v1/allocations/::post",
        "api/v1/poker/<pk>/cancel/::post",
        "api/v1/poker/<pk>/commit/::post",
        "api/v1/poker/<pk>/reopen/::post",
        "api/v1/poker/<pk>/reveal/::post",
        "api/v1/poker/<pk>/vote/::post",
        "api/v1/projects/<pk>/board-config/::put",
        "api/v1/projects/<pk>/commit/::post",
        "api/v1/projects/<str:pk>/monte-carlo/::post",
        "api/v1/projects/<str:pk>/schedule/::post",
        "api/v1/sprints/<sprint_pk>/poker/::post",
    }
)


def test_scope_in_body_declarations_are_pinned_and_state_a_reason() -> None:
    """Every opt-out names itself, says why, and shows up as a diff here.

    A `resolves_scope_in_body` declaration restores the pre-#3767 fail-open for exactly
    one (view, action). That is legitimate — a project that does not exist yet cannot be
    scoped, and neither can one that arrives in the body — but it is a security decision,
    so it must be a sentence somebody wrote, on the view, and visible in this file.
    """
    declared: dict[str, str] = {}
    for key, _path, _entry, _action, view in _unresolvable_scope_write_entries():
        reason = permissions_module._scope_in_body_reason(view)
        if reason is not None:
            assert len(reason) >= 60, (
                f"{type(view).__name__}.{view.action} declares "
                f"{permissions_module.SCOPE_IN_BODY_ATTR} as {reason!r} — it must say "
                "which in-body call gates the write, not merely claim an exemption."
            )
            declared[key] = reason

    added = sorted(set(declared) - SCOPE_IN_BODY_ENTRIES)
    removed = sorted(SCOPE_IN_BODY_ENTRIES - set(declared))
    assert not added, (
        "new scope-in-body declaration(s) not recorded in SCOPE_IN_BODY_ENTRIES:\n"
        + "\n".join(f"    {k}\n        {declared[k]}" for k in added)
        + "\n\nAdd them here in the same MR. Prefer removing the need for one: naming "
        "the project in the URL and declaring `project_url_kwarg` lets has_permission "
        "do the work instead."
    )
    assert not removed, (
        "SCOPE_IN_BODY_ENTRIES names entry/entries that no longer declare one:\n"
        + "\n".join(f"    {k}" for k in removed)
        + "\n\nIf the route gained a resolvable kwarg, drop it from the set. If the "
        "declaration was deleted, that route is now DENIED — which is safe, but it is "
        "also a 403 on a working endpoint, so it is probably not what was intended."
    )


def test_the_scope_family_is_discoverable() -> None:
    """Guard the guard: the fourteen classes must still be found by source inspection.

    Every set in this file is built by grepping permission-class source for a resolver
    name. Rename the resolver without updating `_PROJECT_KWARG_IDIOMS` and the family
    empties, the scan covers nothing, and all three assertions above pass forever.
    """
    project_classes, program_classes = _scope_family_classes()
    assert len(project_classes) >= 9, (
        f"only {sorted(project_classes)} discovered on the project side — expected the "
        "nine #3767 classes. The resolver was probably renamed."
    )
    assert len(program_classes) >= 5, (
        f"only {sorted(program_classes)} discovered on the program side — expected five."
    )
    # #3587's lifecycle classes are a DIFFERENT issue and must not drift into this one's
    # family: their has_permission is about archived/closed state, not authority.
    assert "IsProjectNotArchived" not in project_classes
    assert "IsProgramNotClosed" not in program_classes
    # And the #2772 denominator must still see both idioms.
    assert {"IsProjectMember", "IsProjectNotArchived"} <= _project_scoped_permission_classes()


def test_the_unresolvable_scope_scan_is_not_vacuous() -> None:
    """Guard the guard, part two — the walker must still enumerate the surface."""
    entries = _unresolvable_scope_write_entries()
    assert len(entries) >= _MIN_UNRESOLVABLE_SCOPE_ENTRIES, (
        f"only {len(entries)} unresolvable-scope write entries enumerated (expected >= "
        f"{_MIN_UNRESOLVABLE_SCOPE_ENTRIES}). Fix the discovery rather than the floor."
    )
    keys = {key for key, *_ in entries}
    assert keys >= SCOPE_IN_BODY_ENTRIES, (
        "SCOPE_IN_BODY_ENTRIES names entry/entries outside the enumerated surface: "
        f"{sorted(SCOPE_IN_BODY_ENTRIES - keys)}"
    )
    # One probe per verdict, so a narrowing of any single arm fails loudly.
    by_key = {key: view for key, _p, _e, _a, view in entries}
    assert _scope_verdict(by_key["api/v1/^tasks/$::create"]) == SCOPE_ALLOWED_BY_DECLARATION
    assert (
        _scope_verdict(by_key["api/v1/sprints/<pk>/pulse/::pulse"]) == SCOPE_ALLOWED_BY_OBJECT_CHECK
    )


# ---------------------------------------------------------------------------
# Invariant 4b — auth-only permission classes are invisible to the scan above (#4582)
# ---------------------------------------------------------------------------
#
# `_scope_family_classes` finds classes by the resolver they CALL. Three classes —
# `IsProjectMemberWriteOrOwn`, `CanLogTime`, `IsTaskScopeManager` — decide nothing in
# `has_permission` (it returns `is_authenticated`) and put the whole membership check in
# `has_object_permission`, which DRF runs only on a ViewSet detail route or an explicit
# `check_object_permissions` call. A new `detail=False` action declaring one of them and
# forgetting that call reached the write with NO membership check while invariant 4 stayed
# green.
#
# Discovery is by EXCLUSION, not by recognizing a spelling of "return is_authenticated":
# every class under `trueppm_api/**/permissions.py` that defines `has_object_permission`
# must be (a) in the scope family, (b) pinned below as deciding something real in
# `has_permission`, or else (c) it is treated as auth-only. A shape matcher misses
# `if not authed: return False; return True`, `return _helper(request)` and `return True`;
# exclusion cannot, and a new class defaults to the STRICT bucket.
#
# Whether the object check runs is deliberately NOT inferred from view source: a
# substring match passes on a docstring, on a sibling method, or on a subclass of a
# viewset whose base already mentions the call (the very scenario this issue is about).
# A route passes only if DRF itself runs the object check (ViewSet detail route) or it is
# pinned by key below with the place its check is called. `resolves_scope_in_body` does
# not excuse a route here — it is inheritable and action-blanket.

#: Classes that define `has_object_permission` and DECIDE something in `has_permission`
#: (so they are neither scope-family nor auth-only). Adding a class here is a claim that
#: its `has_permission` is not merely `is_authenticated`.
HAS_PERMISSION_DECIDES: dict[str, str] = {
    "IsTrashedProjectOwner": "has_permission refuses unless the object check will run",
    "IsTrashedProgramOwner": "has_permission refuses unless the object check will run",
    "IsProjectNotArchived": "lifecycle gate: archived state decided in has_permission (#3587)",
    "IsProgramNotClosed": "lifecycle gate: closed state decided in has_permission (#3587)",
    "IsTeamMember": "teams: route project membership in has_permission, fails closed",
    "IsTeamFacetEditor": "teams: membership plus facet-edit role in has_permission",
    "IsWorkspaceAdmin": "workspace role decided in has_permission",
    "IsWorkspaceOwner": "workspace role decided in has_permission",
    "IsWorkspaceAuditViewer": "workspace role decided in has_permission",
    "IsWorkspaceAdminStrict": "workspace role decided in has_permission",
    "IsWorkspaceAdminOrRateEditor": "workspace role or Rate editor grant, in has_permission",
}

#: The classes the exclusion rule is expected to yield today. Pinned so a fourth is a
#: reviewable diff in this file, not a silent widening.
AUTH_ONLY_PERMISSION_CLASSES: frozenset[str] = frozenset(
    {"CanLogTime", "IsProjectMemberWriteOrOwn", "IsTaskScopeManager"}
)

#: Non-detail (route, action) pairs under an auth-only class whose membership check is an
#: explicit `check_object_permissions` call in the view body. Pinned by key with where the
#: call lives, mirroring SCOPE_IN_BODY_ENTRIES: a new pair or a stale one both fail.
_P = "api/v1/projects/<project_pk>/tasks/<task_pk>"
AUTH_ONLY_BODY_CHECK_ENTRIES: dict[str, str] = {
    "api/v1/^task-relations/$::create": "TaskRelationViewSet.perform_create: source",
    "api/v1/^tasks/restore/$::restore_batch": "TaskViewSet.restore_batch: each trashed task",
    f"{_P}/labels/::post": "TaskLabelAttachView/TaskLabelDetachView: resolved task",
    f"{_P}/labels/<label_id>/::delete": "TaskLabelAttachView/TaskLabelDetachView: resolved task",
    f"{_P}/field-values/<field_id>/::put": "TaskCustomFieldValueView: resolved task",
    f"{_P}/field-values/<field_id>/::delete": "TaskCustomFieldValueView: resolved task",
    "api/v1/tasks/<uuid:task_pk>/time-entries/::post": "timetracking TaskTimeEntryView: task",
    "api/v1/me/time-entries/<uuid:pk>/::patch": "timetracking MeTimeEntryDetailView: entry.task",
    "api/v1/me/time-entries/<uuid:pk>/::delete": "timetracking MeTimeEntryDetailView: entry.task",
    "api/v1/^me/timer/start/?$::post": "timetracking MeTimerStartView: task",
}


def _permission_modules() -> list[Any]:
    """Every ``permissions.py`` under ``trueppm_api`` (access, teams, workspace, ...)."""
    import importlib

    root = Path(permissions_module.__file__).resolve().parents[2]  # .../trueppm_api
    return [
        importlib.import_module(
            "trueppm_api." + ".".join(f.relative_to(root).with_suffix("").parts)
        )
        for f in sorted(root.rglob("permissions.py"))
    ]


def _object_check_classes() -> set[str]:
    """Names of permission classes (defined in their own module) with ``has_object_permission``."""
    return {
        name
        for mod in _permission_modules()
        for name, obj in vars(mod).items()
        if inspect.isclass(obj)
        and obj.__module__ == mod.__name__
        and "has_object_permission" in vars(obj)
    }


def _auth_only_permission_classes() -> set[str]:
    project_classes, program_classes = _scope_family_classes()
    return _object_check_classes() - project_classes - program_classes - set(HAS_PERMISSION_DECIDES)


def _auth_only_unguarded(view: Any) -> bool:
    """True when an unsafe write under an auth-only class has no DRF-run object check.

    Only DRF running the check (ViewSet detail route) counts; the pinned body-check table
    is applied by the caller by key. ``resolves_scope_in_body`` is deliberately NOT an
    arm: it is read with ``getattr`` (so inherited from a parent), a plain string covers
    every action including new ones, and it has no minimum length here.
    """
    return not permissions_module._object_permission_will_run(view)


def _auth_only_write_entries() -> list[tuple[str, Any]]:
    auth_only = _auth_only_permission_classes()
    rows = []
    for path, entry in _walk():
        if _FORMAT_SUFFIX.search(path) or path.startswith("admin/"):
            continue
        cls = _view_class(entry)
        if cls is None:
            continue
        for method, action in _unsafe_pairs(entry, cls):
            if _effective_permission_names(cls, action, method) & auth_only:
                rows.append(
                    (_entry_key(path, action, method), _synthetic_view(cls, path, action, method))
                )
    return rows


def test_every_object_checking_permission_class_is_classified() -> None:
    """Scope family, auth-only, or pinned as deciding in has_permission — exactly one."""
    project_classes, program_classes = _scope_family_classes()
    scope = project_classes | program_classes
    everything = _object_check_classes()
    assert set(HAS_PERMISSION_DECIDES) <= everything, (
        f"stale HAS_PERMISSION_DECIDES: {sorted(set(HAS_PERMISSION_DECIDES) - everything)}"
    )
    assert not (set(HAS_PERMISSION_DECIDES) & scope), "a class is pinned AND in the scope family"
    assert _auth_only_permission_classes() == AUTH_ONLY_PERMISSION_CLASSES, (
        "the auth-only set changed — a new object-checking permission class must be "
        "added to HAS_PERMISSION_DECIDES (with a reason) or AUTH_ONLY_PERMISSION_CLASSES: "
        f"{sorted(_auth_only_permission_classes() ^ AUTH_ONLY_PERMISSION_CLASSES)}"
    )
    assert len(everything) >= 25, "permission-module discovery looks vacuous"


def test_auth_only_writes_are_object_checked_or_pinned() -> None:
    """Each unsafe write under an auth-only class has a DRF-run check or a pinned entry."""
    entries = _auth_only_write_entries()
    assert len(entries) >= 15, f"only {len(entries)} auth-only write entries enumerated"
    unguarded = {key for key, view in entries if _auth_only_unguarded(view)}
    added = sorted(unguarded - set(AUTH_ONLY_BODY_CHECK_ENTRIES))
    removed = sorted(set(AUTH_ONLY_BODY_CHECK_ENTRIES) - unguarded)
    assert not added, (
        "route(s) use an auth-only permission class (membership lives only in "
        "has_object_permission) and nothing makes DRF run it. Call "
        "check_object_permissions in the view and pin the route in "
        "AUTH_ONLY_BODY_CHECK_ENTRIES, or fix the route:\n" + "\n".join(f"    {k}" for k in added)
    )
    assert not removed, f"stale AUTH_ONLY_BODY_CHECK_ENTRIES: {removed}"


def test_auth_only_scan_flags_a_detail_false_action_on_a_task_viewset_subclass() -> None:
    """Regression (#4582): the issue's scenario fails even though the base source
    mentions ``check_object_permissions`` many times."""
    from rest_framework.decorators import action
    from rest_framework.permissions import IsAuthenticated

    from trueppm_api.apps.projects.views import TaskViewSet

    class ForgetfulTaskViewSet(TaskViewSet):
        permission_classes = (IsAuthenticated, permissions_module.IsProjectMemberWriteOrOwn)

        @action(detail=False, methods=["post"])
        def bulk_thing(self, request: Any) -> None:  # pragma: no cover - never dispatched
            return None

    view = ForgetfulTaskViewSet()
    view.action = "bulk_thing"
    view.format_kwarg = None
    view.kwargs = {}
    view.request = Request(APIRequestFactory().generic("POST", "/"))
    assert "check_object_permissions(" in inspect.getsource(TaskViewSet)
    assert _auth_only_unguarded(view)
    # An inherited blanket `resolves_scope_in_body` must not excuse the new action.
    ForgetfulTaskViewSet.resolves_scope_in_body = "ok"
    assert permissions_module._scope_in_body_reason(view) is not None
    assert _auth_only_unguarded(view)
    # ...while the same viewset's real detail route is covered by get_object().
    view.action = "restore"
    view.kwargs = {"pk": "x"}
    assert not _auth_only_unguarded(view)


# ---------------------------------------------------------------------------
# Invariant 5 — IsProjectNotArchived's object hop resolves wherever it can fire
# on a no-class-queryset route (#3587)
# ---------------------------------------------------------------------------
#
# #3587 flipped `IsProjectNotArchived.has_object_permission`'s unresolvable branch
# from `return True` (fail OPEN — the one survivor of the #2745/#3414/#3570 shape,
# the other eleven `_get_project_id_from_obj` callers already fail closed) to
# `return False` (fail CLOSED). That is strictly safer for a route the resolver
# cannot reach — but it makes a route where the resolver *should* reach an object
# and cannot into a correctness bug in the OTHER direction: a legitimate, properly
# authorized write now 403s instead of silently succeeding.
#
# Invariant 3's `_object_hop_resolves` answers "nothing to judge" (True) for any
# route with no class-level `queryset` — a plain APIView, or a ViewSet whose model
# `_archived_enforcement_path` cannot see statically. That shortcut was adequate
# while the branch it fed into was fail-open (an enforcement question — "was this
# gated" — stayed correct even when the judgment was "I can't tell, assume yes").
# It is not adequate for a fail-closed branch: the question is now "will this
# route actually keep working", and "nothing to judge" cannot answer that.
#
# This invariant is the audited answer, pinned by (route, action) key so a new
# no-class-queryset route carrying `IsProjectNotArchived` has to be triaged in this
# file rather than silently inheriting a verdict nobody checked.

#: `check_object_permissions(request, <expr>)` / `check_object_permissions(self.request,
#: <expr>)` argument expressions, audited by hand against the model each resolves
#: to, that `_get_project_id_from_obj` is confirmed to resolve a project id from:
#:
#: - `project` — a direct `Project` instance (`isinstance` branch).
#: - `task` / `entry.task` — `Task.project` is a non-nullable FK.
#: - `comment` — `TaskComment.project_id` is a property walking `task.project_id`.
#: - `risk` — `Risk.project` is a non-nullable FK.
#: - `sprint.project` / `session.sprint.project` — `Sprint.project` is a non-nullable
#:   FK (the poker family: `PokerSession.sprint` -> `Sprint.project`).
#: - `self._scope_object(obj)` — `WebhookViewSet._scope_object` returns the webhook's
#:   `.project` (never `.program`: every route carrying `IsProjectNotArchived` is
#:   served by `WebhookViewSet` itself, whose `get_queryset`/`perform_create` only
#:   ever produce project-scoped rows — `ProgramWebhookViewSet` overrides
#:   `get_permissions` to swap in `IsProgramNotClosed` and never carries this class).
#: - `getattr(obj, self._scope_field)` — `ProjectApiTokenViewSet.get_object()`
#:   (resolves to `obj.project`; `self._scope_field = "project"` on this class).
#:   The call lives in `get_object()`, which `create` never reaches — DRF's
#:   `CreateModelMixin` builds no existing object — so for the one action this
#:   class carries `IsProjectNotArchived` on (`create`), the check never fires at
#:   all; it is audited here anyway because `_own_source` reads the whole class
#:   body, not per-action. The program-scoped sibling sets `_scope_field =
#:   "program"` but is a different view with `IsProgramNotClosed`, not this class.
#:
#: Models with no direct FK that still resolve do so via a `project_id` **property**
#: — `TaskAttachment`, `TaskNote`, `TaskLink`, `CommentReaction` — which is the
#: established remedy (#3414) for a task-scoped model this resolver would otherwise
#: miss; their viewsets pass `task`/`comment` to the object check directly rather
#: than the attachment/note/link/reaction row, so those property definitions are not
#: separately exercised through this expression list, but the models they live on
#: are exactly the precedent a *new* unresolvable model should follow.
_RESIDUAL_OBJECT_HOP_SAFE_ARGS: frozenset[str] = frozenset(
    {
        "project",
        "task",
        "entry.task",
        "comment",
        "risk",
        "sprint.project",
        "session.sprint.project",
        "self._scope_object(obj)",
        "getattr(obj, self._scope_field)",
    }
)

#: View classes whose `get_object` resolves to DRF's own `GenericAPIView.get_object`
#: — never overridden anywhere in our code (#3587 follow-up, completeness-check
#: GAP 1). That matters because `GenericAPIView.get_object()` calls
#: `self.check_object_permissions(self.request, obj)` **inside
#: `rest_framework.generics`**, so no scan of our own source — `_own_source`,
#: `_object_hop_call_args` below, or the regex this file used before — can ever see
#: that call. A `destroy`/`update`/`partial_update` action DRF dispatches straight to
#: its own `DestroyModelMixin`/`UpdateModelMixin` implementation (never overridden)
#: reaches this silently; so does a custom `@action(detail=True)` that calls
#: `self.get_object()` without any override of `get_object` itself. Audited by hand
#: against the model `get_queryset()` returns:
#:
#: - `ProjectMembershipViewSet` -> `ProjectMembership.project` is a non-nullable FK.
#: - `UserDefinedMentionGroupViewSet` -> `UserDefinedMentionGroup.project` is a
#:   non-nullable FK (`destroy`/`partial_update`/`add_member`/`remove_member`/
#:   `mute`/`unmute` all call `self.get_object()` with no override).
#: - `CascadeClassificationOperationViewSet` -> the model's own `project` field is a
#:   non-nullable FK (the `undo` action's `self.get_object()` is this viewset's
#:   *only* lifecycle gate — no `project_pk` kwarg is in the URL at all).
#: - `PasteManyOperationViewSet` -> same shape, `PasteManyOperation.project`.
#: - `BulkEditOperationViewSet` -> same shape, `BulkEditOperation.project`.
#: - `TemplateApplicationViewSet` -> same shape, `TemplateApplication.project`.
#: - `TaskAttachmentViewSet` -> `TaskAttachment.project_id` is a property
#:   (`task.project_id`) — `destroy` has no override and reaches it via
#:   `DestroyModelMixin.destroy`'s own `self.get_object()`.
#: - `TaskCommentViewSet` -> `TaskComment.project_id` is a property, same shape for
#:   `destroy`/`partial_update` (its only override, `perform_create`, is a
#:   *different* action and already covered by the `task` expression above).
#: - `TaskNoteViewSet` -> `TaskNote.project_id` is a property, same shape.
#: - `TaskLinkViewSet` -> `TaskLink.project_id` is a property, same shape for
#:   `destroy`/`partial_update` (`refresh` is a custom detail action with the same
#:   unoverridden `get_object()`).
#: - `CommentReactionViewSet` -> `CommentReaction.project_id` is a property, same
#:   shape for `destroy`.
#: - `StructuralOperationViewSet` -> `StructuralOperation.project` is a
#:   non-nullable FK. Its `undo` action calls `self.get_object()` (unoverridden,
#:   hitting this class) **and then** an explicit
#:   `self.check_object_permissions(request, project)` against the project it
#:   separately resolves — both fire, so this class is in both this set and
#:   `_RESIDUAL_OBJECT_HOP_SAFE_ARGS` by way of the `project` expression; neither
#:   alone would be the whole story.
#: - `RiskCommentViewSet` -> flagged here purely because `cls.get_object` is
#:   DRF's default — the only action this class carries `IsProjectNotArchived`
#:   on is `create`, whose `CreateModelMixin.create` never calls `get_object()`
#:   at all, so the pseudo-arg can never actually fire for the one entry that
#:   reaches this scan. Listed anyway because the check is class-level, not
#:   action-level (`cls.get_object` is one function for every action), and
#:   `Risk.project` is a non-nullable FK regardless, so the entry is doubly
#:   safe: unreachable by this path, and would resolve even if it were not.
_GET_OBJECT_AUDITED_CLASSES: frozenset[str] = frozenset(
    {
        # Expense.project is a non-nullable FK to Project (ADR-1462).
        "ExpenseViewSet",
        "ProjectMembershipViewSet",
        "UserDefinedMentionGroupViewSet",
        "CascadeClassificationOperationViewSet",
        "PasteManyOperationViewSet",
        "BulkEditOperationViewSet",
        "TemplateApplicationViewSet",
        "TaskAttachmentViewSet",
        "TaskCommentViewSet",
        "TaskNoteViewSet",
        "TaskLinkViewSet",
        "CommentReactionViewSet",
        "StructuralOperationViewSet",
        "RiskCommentViewSet",
    }
)

#: Pseudo-argument standing in for "this (view, action) reaches DRF's own
#: `get_object()`" — see `_GET_OBJECT_AUDITED_CLASSES`. Never a real expression
#: `ast.unparse` could produce, so it can never collide with one.
_GET_OBJECT_PSEUDO_ARG = "<get_object>"

#: The minimum number of (route, action) pairs this scan must enumerate. Measured at
#: 87 on 2026-10-17; see `_MIN_PROJECT_SCOPED_WRITE_ENTRIES` for why a floor is here
#: at all — a walker regression must fail loudly, not pass over nothing.
_MIN_RESIDUAL_OBJECT_HOP_ENTRIES = 80


def _residual_no_queryset_entries() -> list[tuple[str, type, str | None]]:
    """`(key, view class, action)` for every entry `_object_hop_resolves` cannot judge.

    Mirrors `_object_hop_resolves`'s own "nothing to judge" branch: a class-level
    `queryset` of `None` is exactly the shape that function returns `True` for
    without inspecting anything. This is every (route, action) where that shortcut
    is reached while `IsProjectNotArchived` is effective. `action` is carried
    alongside the class because `_class_uses_drf_default_get_object` below answers a
    class-level question (is `get_object` overridden at all), but a stale-arg check
    still needs to know which action produced which call site.
    """
    seen: dict[str, tuple[type, str | None]] = {}
    for key, _path, entry, action, effective, _why in _project_scoped_write_entries():
        if "IsProjectNotArchived" not in effective:
            continue
        cls = _view_class(entry)
        if cls is None or getattr(cls, "queryset", None) is not None:
            continue
        seen[key] = (cls, action)
    return [(key, cls, action) for key, (cls, action) in seen.items()]


def _class_uses_drf_default_get_object(cls: type) -> bool:
    """True when `cls.get_object` is DRF's own, never overridden by our code.

    `getattr(cls, "get_object", None)` resolves through the full MRO exactly as
    Python attribute lookup does at runtime, so this is the same function any
    action on this view would actually call — not a re-derivation of DRF's dispatch.
    A module outside `trueppm_api` means nothing in our codebase intercepts the
    call, so `rest_framework.generics.GenericAPIView.get_object`'s own
    `self.check_object_permissions(self.request, obj)` is what runs, invisible to
    any scan of our own source.
    """
    get_object = getattr(cls, "get_object", None)
    module = getattr(get_object, "__module__", "")
    return bool(module) and not module.startswith("trueppm_api")


def _check_object_permissions_call_args(cls: type) -> tuple[set[str], int]:
    """AST-exact scan for every `check_object_permissions(...)` call in `cls`'s own
    MRO source (see `_own_source`), replacing an earlier regex-based reader that
    silently skipped any call shape it did not anticipate (#3587 follow-up,
    completeness-check GAP 2) — non-canonical argument names, keyword arguments, a
    second level of nested parens, or a call outside the view's own class entirely
    (e.g. a serializer-side `view.check_object_permissions(...)`, which is out of
    `_own_source`'s reach regardless of how the argument is parsed).

    Returns `(non-request argument expressions, total call-node count)`. The count
    lets a caller prove every call it found was also captured by the argument set —
    an `ast.Call` node is a parse-exact match, so a count mismatch can only mean a
    target failed to parse at all (caught separately, not silently dropped), never
    a shape the walk declined to recognize.

    Each MRO target is parsed on its own — `_own_source` concatenates several
    classes' source, and the result as a whole is not valid Python (two sibling
    `class` bodies back to back with no blank-line separation can still parse by
    accident, but nothing guarantees it) — so parsing per-target is both correct
    and the only way to blame a specific class if a parse ever fails.
    """
    targets: list[Any] = [
        k
        for k in getattr(cls, "__mro__", [cls])
        if getattr(k, "__module__", "").startswith("trueppm_api")
    ]
    targets += _wrapped_function_views(cls)
    args: set[str] = set()
    call_count = 0
    for target in targets:
        try:
            src = inspect.getsource(target)
        except (OSError, TypeError):
            continue
        try:
            tree = ast.parse(textwrap.dedent(src))
        except SyntaxError:
            # A decorator or nested-class indentation quirk can make a single
            # extracted target un-parseable standalone. Recorded, not swallowed:
            # `test_residual_object_hop_scan_is_not_vacuous` asserts this never
            # happens across the real residual set, so a future occurrence fails
            # loudly there rather than silently undercounting here.
            continue
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            name = (
                func.attr
                if isinstance(func, ast.Attribute)
                else (func.id if isinstance(func, ast.Name) else None)
            )
            if name != "check_object_permissions":
                continue
            call_count += 1
            for arg_node in (*node.args, *(kw.value for kw in node.keywords)):
                text = ast.unparse(arg_node)
                if text in ("request", "self.request"):
                    continue
                args.add(text)
    return args, call_count


def _residual_verdict(cls: type, action: str | None) -> tuple[set[str], int]:
    """The audited-argument view of `(cls, action)`, folding in the `get_object()`
    pseudo-arg when `cls` never overrides it (see `_GET_OBJECT_AUDITED_CLASSES`).

    Returns `(args, call_count)` exactly like `_check_object_permissions_call_args`,
    except `args` gains `_GET_OBJECT_PSEUDO_ARG` — which only
    `_GET_OBJECT_AUDITED_CLASSES` can satisfy — whenever `cls.get_object` is DRF's
    own. `action` is accepted for symmetry with the per-entry callers even though
    the pseudo-arg is a class-level fact: `cls.get_object` is one function for every
    action on the view, so there is nothing more specific to key it by.
    """
    args, call_count = _check_object_permissions_call_args(cls)
    if _class_uses_drf_default_get_object(cls):
        args = args | {_GET_OBJECT_PSEUDO_ARG}
    return args, call_count


def test_residual_object_hop_scan_is_not_vacuous() -> None:
    """Guard the guard: the walker must still enumerate the no-class-queryset surface."""
    entries = _residual_no_queryset_entries()
    assert len(entries) >= _MIN_RESIDUAL_OBJECT_HOP_ENTRIES, (
        f"only {len(entries)} no-class-queryset IsProjectNotArchived entries "
        f"enumerated (expected >= {_MIN_RESIDUAL_OBJECT_HOP_ENTRIES}). The walker has "
        "stopped seeing them — fix the discovery rather than lowering the floor."
    )
    # One probe per discovery signal, so a narrowing of any of them fails loudly: a
    # plain APIView gated at has_permission (no object check at all), a ViewSetMixin
    # whose own get_object() override checks an explicit expression, and a
    # ViewSetMixin that never overrides get_object() at all.
    keys = {key for key, _cls, _action in entries}
    assert "api/v1/projects/<pk>/tasks/bulk/::post" in keys
    assert "api/v1/projects/<project_pk>/tasks/<task_pk>/comments/<pk>/::destroy" in keys
    by_key = {key: cls for key, cls, _action in entries}
    assert (
        by_key["api/v1/projects/<project_pk>/tasks/<task_pk>/comments/<pk>/::destroy"].__name__
        == "TaskCommentViewSet"
    )
    assert _class_uses_drf_default_get_object(
        by_key["api/v1/projects/<project_pk>/tasks/<task_pk>/comments/<pk>/::destroy"]
    )
    # No target this scan reaches should ever fail to parse on its own — a parse
    # failure inside `_check_object_permissions_call_args` is swallowed there (so
    # one bad target cannot sink every other class's audit) but must be loud here.
    unparseable = []
    for _key, cls, _action in entries:
        targets: list[Any] = [
            k
            for k in getattr(cls, "__mro__", [cls])
            if getattr(k, "__module__", "").startswith("trueppm_api")
        ]
        for target in targets:
            try:
                src = inspect.getsource(target)
            except (OSError, TypeError):
                continue
            try:
                ast.parse(textwrap.dedent(src))
            except SyntaxError:
                unparseable.append((cls.__name__, getattr(target, "__qualname__", target)))
    assert unparseable == [], f"target(s) failed to parse standalone: {unparseable}"


def test_residual_object_hop_resolves_or_never_fires() -> None:
    """Every no-class-queryset `IsProjectNotArchived` route is reachable or inert.

    `has_object_permission`'s unresolvable branch is fail-CLOSED (#3587): a route
    where the object handed to it cannot resolve a project now 403s a legitimate
    write. For each such route this asserts one of three things —

    - `check_object_permissions` is never called against the view's own object (the
      archived check runs at `has_permission` via a resolvable kwarg, or in the body
      via `assert_project_not_archived`/the class's own explicit lifecycle guard),
      so the fail-closed branch is never reached with an unresolvable object; or
    - every expression it IS called with, in OUR code, is in
      `_RESIDUAL_OBJECT_HOP_SAFE_ARGS`, audited to resolve a project id; or
    - the view's `get_object` is DRF's own (`_class_uses_drf_default_get_object`),
      and the class is listed in `_GET_OBJECT_AUDITED_CLASSES` — audited to resolve
      through `get_queryset()`'s model instead.

    An expression outside the safe set, or a DRF-default `get_object()` on a class
    not in the audited set, is unaudited — it might resolve, or #3587's flip might
    have just turned a working endpoint into a permanent 403. Either way, this must
    fail until a human looks: add the expression (or the class) with the model fact
    that makes it safe, or add a `project_id` property to the model it resolves to
    (#3414's remedy) and then add it.
    """
    unaudited = []
    for key, cls, _action in _residual_no_queryset_entries():
        args, _call_count = _residual_verdict(cls, _action)
        if _GET_OBJECT_PSEUDO_ARG in args and cls.__name__ not in _GET_OBJECT_AUDITED_CLASSES:
            unaudited.append((key, cls.__name__, [_GET_OBJECT_PSEUDO_ARG]))
            continue
        unknown = args - _RESIDUAL_OBJECT_HOP_SAFE_ARGS - {_GET_OBJECT_PSEUDO_ARG}
        if unknown:
            unaudited.append((key, cls.__name__, sorted(unknown)))
    assert unaudited == [], (
        "route(s) call check_object_permissions with an expression not audited as "
        "resolving a project id — IsProjectNotArchived.has_object_permission's "
        "fail-closed branch may now 403 a legitimate write on these:\n"
        + "\n".join(f"    {k}  view={v}  expr={e}" for k, v, e in sorted(unaudited))
        + "\n\nAudit the model each expression resolves to against "
        "_get_project_id_from_obj (direct Project, a non-nullable project/project_id "
        "FK, or a project_id property), then add the expression to "
        "_RESIDUAL_OBJECT_HOP_SAFE_ARGS (or the class to "
        "_GET_OBJECT_AUDITED_CLASSES, for the <get_object> pseudo-arg) with a comment "
        "naming the model fact — or add a project_id property to the model if it "
        "does not resolve (#3414's remedy; never widen _get_project_id_from_obj "
        "itself)."
    )


def test_residual_object_hop_safe_args_are_all_used() -> None:
    """A stale entry in `_RESIDUAL_OBJECT_HOP_SAFE_ARGS` or
    `_GET_OBJECT_AUDITED_CLASSES` would make this scan vacuous for whichever route
    it was added to audit — if the route changed its expression, stopped relying on
    DRF's default `get_object()`, or disappeared, the audited fact no longer guards
    anything real.
    """
    observed_args: set[str] = set()
    observed_get_object_classes: set[str] = set()
    for _key, cls, _action in _residual_no_queryset_entries():
        args, _call_count = _residual_verdict(cls, _action)
        observed_args |= args - {_GET_OBJECT_PSEUDO_ARG}
        if _GET_OBJECT_PSEUDO_ARG in args:
            observed_get_object_classes.add(cls.__name__)
    stale_args = sorted(_RESIDUAL_OBJECT_HOP_SAFE_ARGS - observed_args)
    stale_classes = sorted(_GET_OBJECT_AUDITED_CLASSES - observed_get_object_classes)
    assert stale_args == [], (
        "_RESIDUAL_OBJECT_HOP_SAFE_ARGS names expression(s) no route calls "
        f"check_object_permissions with any more: {stale_args}\n\nRemove them — a "
        "stale entry audits nothing."
    )
    assert stale_classes == [], (
        "_GET_OBJECT_AUDITED_CLASSES names class(es) that no longer use DRF's "
        f"default get_object(): {stale_classes}\n\nRemove them — a stale entry "
        "audits nothing."
    )


def test_residual_object_hop_call_count_is_fully_parsed() -> None:
    """Guard `_check_object_permissions_call_args` itself: every call-node AST found
    must show up in the argument set it returns, one-for-one modulo de-duplication
    (two call sites invoking `check_object_permissions(request, project)` collapse
    to one entry in the set, which is correct — the set is "what expressions were
    seen", not "how many times"). What this catches is the shape AST parsing cannot
    produce: a call node where every one of its arguments happened to equal
    `request`/`self.request` and therefore contributed nothing to the set. That is
    exactly the "called with nothing but the request" bug this file exists to make
    impossible to reintroduce unnoticed.
    """
    starved = []
    for _key, cls, _action in _residual_no_queryset_entries():
        args, call_count = _check_object_permissions_call_args(cls)
        if call_count > 0 and not args:
            starved.append(cls.__name__)
    assert starved == [], (
        "check_object_permissions is called with no non-request argument at all on: "
        f"{sorted(set(starved))} — that call can never resolve a project id."
    )


def test_every_token_refusing_write_is_withheld_from_the_schema_security() -> None:
    """A guard added in ``get_permissions()`` must also reach the OpenAPI auth list (#4665).

    ``TruePPMAutoSchema._token_callers_refused`` has no request to resolve permissions
    against, so it reads declarations (``permission_classes``, ``token_refused_actions``,
    ``token_refused_methods``). The runtime tripwire above reads ``get_permissions()``;
    this one joins the two: any unsafe ``(route, method, action)`` whose runtime chain
    carries ``IsNotTokenAuthenticated`` must be seen as refusing by the schema hook, or
    the contract advertises a credential the server turns away (the webhook and
    share-link writes did exactly that until #4665).
    """
    from trueppm_api.core.openapi import TruePPMAutoSchema

    checked = 0
    missing: list[str] = []
    for path, entry in _walk():
        if _FORMAT_SUFFIX.search(path):
            continue
        cls = _view_class(entry)
        if cls is None:
            continue
        for method, action in _unsafe_pairs(entry, cls):
            try:
                names = _effective_permission_names(cls, action, method)
            except Exception:
                continue
            if "IsNotTokenAuthenticated" not in names:
                continue
            checked += 1
            view = cls()
            view.action = action
            schema = TruePPMAutoSchema()
            schema.view = view
            schema.method = method
            if not schema._token_callers_refused():
                missing.append(f"{method} {path} (action={action}) view={cls.__name__}")
    assert checked > 10, "the walk found almost no token-refusing writes; the check is vacuous"
    assert not missing, (
        "These operations refuse API tokens at runtime but the schema still advertises "
        "token auth for them. Declare `token_refused_actions` / `token_refused_methods` "
        "on the view and read it in get_permissions():\n    " + "\n    ".join(missing)
    )


def test_token_read_only_post_is_one_apiview_route() -> None:
    """``token_read_only_post`` opens POST to ``mcp:read`` tokens, so it must stay narrow.

    ``TokenReadOnlyMethods`` reads the flag off the view class. On a ViewSet it would
    admit every POST action the set routes, writes included, so only a plain APIView
    may carry it, and today exactly one route does (the schedule what-if, ADR-1485 D2).
    Adding another is a deliberate decision: update the expected set here with it.
    """
    flagged = sorted(
        (
            (path, cls)
            for path, entry in _walk()
            if (cls := _view_class(entry)) is not None
            and getattr(cls, "token_read_only_post", False) is True
        ),
        key=lambda pair: pair[0],
    )
    viewsets = [path for path, cls in flagged if issubclass(cls, ViewSetMixin)]
    assert viewsets == []
    assert [cls.__name__ for _, cls in flagged] == ["ScheduleWhatIfView"], flagged


# ---------------------------------------------------------------------------
# /health/ namespace — which paths an external probe may reach anonymously (#4485)
# ---------------------------------------------------------------------------


def test_only_the_liveness_probe_is_anonymous_under_health() -> None:
    """``api/v1/health/`` is the one anonymous path in its namespace.

    The namespace also hosts operator-only reads and writes (retention, telemetry,
    beat, email). An operator reading the ingress docs assumes a ``/health/*`` route
    is probe-safe, so a new anonymous route there must be a deliberate edit here and
    in ``administration/networking.md``, not an accident of a permission default.
    """
    from rest_framework.permissions import AllowAny

    anonymous: set[str] = set()
    seen = 0
    for path, entry in _walk():
        if not path.startswith("api/v1/health/"):
            continue
        cls = _view_class(entry)
        assert cls is not None, path
        seen += 1
        classes = getattr(cls, "permission_classes", [])
        # An empty list is anonymous too: it opts the view out of the default gate.
        if not classes or any(isinstance(p, type) and issubclass(p, AllowAny) for p in classes):
            anonymous.add(path)
    assert seen > 1  # the operator routes were walked, not skipped
    assert anonymous == {"api/v1/health/"}


# ---------------------------------------------------------------------------
# Every anonymous route is classified
# ---------------------------------------------------------------------------

ANONYMOUS_SURFACE_FILE = Path(__file__).parents[5] / "docs/maintainers/anonymous-surface.md"

_ANONYMOUS_KINDS = {"read", "write", "email"}

# Throttles with no ``scope`` of their own to name in the table.
_THROTTLE_LABELS = {
    "GitWebhookThrottle": "git webhook per project",
    "GitWebhookIpThrottle": "git webhook per IP",
}

# Charged inside the view body, so the view's ``throttle_classes`` cannot show it.
_IN_BODY_THROTTLES = {
    "PasswordResetRequestView": ["password_reset_account"],
}


def _throttle_label(cls: type, path: str) -> str:
    """The view's throttles as the classification table writes them.

    ``ScopedRateThrottle`` takes its scope from the view. The ``user`` half of the default
    pair never counts an anonymous caller, so it is left out.
    """
    labels = []
    for throttle in cls.throttle_classes:
        scope = getattr(throttle, "scope", None) or getattr(cls, "throttle_scope", None)
        label = _THROTTLE_LABELS.get(throttle.__name__, scope)
        if label == "user":
            continue
        if label == "anon" and f"/{path}".rstrip("/") in _PROBE_EXEMPT_PATHS:
            label = "anon (exempt)"
        labels.append(label)
    return ", ".join([*labels, *_IN_BODY_THROTTLES.get(cls.__name__, [])])


def _anonymous_surface(monkeypatch: pytest.MonkeyPatch) -> dict[tuple[str, str], str]:
    """``{(method, route): throttles}`` for each DRF route whose chain is all ``AllowAny``.

    The dev settings make ``AllowAny`` the default permission, which would report every
    view that declares nothing. Production's default is ``IsAuthenticated``, so that is
    put back on ``APIView`` for the walk. Permissions are resolved per action through
    ``get_permissions``, because several views open only one method.
    """
    monkeypatch.setattr(APIView, "permission_classes", [IsAuthenticated])
    factory = APIRequestFactory()
    found: dict[tuple[str, str], str] = {}
    for path, entry in _walk():
        cls = _view_class(entry)
        if _FORMAT_SUFFIX.search(path) or cls is None or not issubclass(cls, APIView):
            continue
        actions = getattr(entry.callback, "actions", None) or {
            m: None for m in ("get", "post", "put", "patch", "delete") if hasattr(cls, m)
        }
        for method, action in actions.items():
            view = cls(**getattr(entry.callback, "initkwargs", {}))
            view.action_map, view.action = actions, action
            view.args, view.kwargs, view.format_kwarg = (), {}, None
            view.request = getattr(factory, method)(f"/{path}")
            view.request = view.initialize_request(view.request)
            if all(isinstance(p, AllowAny) for p in view.get_permissions()):
                found[(method.upper(), path)] = _throttle_label(cls, path)
    return found


def _classified_surface() -> dict[tuple[str, str], tuple[str, str]]:
    rows: dict[tuple[str, str], tuple[str, str]] = {}
    for line in ANONYMOUS_SURFACE_FILE.read_text().splitlines():
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if len(cells) == 5 and cells[0] in {"GET", *UNSAFE_METHODS}:
            method, route, kind, throttle, _notes = cells
            rows[(method, route.strip("`"))] = (kind, throttle)
    return rows


def test_every_anonymous_route_is_classified(monkeypatch: pytest.MonkeyPatch) -> None:
    """A route open to signed-out callers needs a row saying what it lets them do.

    The role matrix already reports that a route became anonymous. It cannot say whether
    the route reads, writes or sends mail, which is what decides how it must be limited.
    """
    served = _anonymous_surface(monkeypatch)
    classified = _classified_surface()
    where = f"Edit {ANONYMOUS_SURFACE_FILE.name} in docs/maintainers/."

    assert len(served) > 15, "the walk found too few anonymous routes to be believed"
    assert not served.keys() - classified.keys(), (
        f"unclassified anonymous route(s): {sorted(served.keys() - classified.keys())}. {where}"
    )
    assert not classified.keys() - served.keys(), (
        f"row(s) for a route that is gone or no longer anonymous: "
        f"{sorted(classified.keys() - served.keys())}. {where}"
    )
    assert {key: row[1] for key, row in classified.items()} == served, where
    assert {row[0] for row in classified.values()} <= _ANONYMOUS_KINDS
    reads_by_unsafe_method = [
        key for key, row in classified.items() if row[0] == "read" and key[0] in UNSAFE_METHODS
    ]
    assert not reads_by_unsafe_method, f"{reads_by_unsafe_method} cannot be a plain read. {where}"


def test_allauth_urls_are_not_mounted() -> None:
    """allauth's signup and reset forms are anonymous, and nothing above would see them."""
    mounted = [p for p, e in _walk() if (e.callback.__module__ or "").startswith("allauth.")]
    assert mounted == []
