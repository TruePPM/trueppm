"""Which of ``search`` / ``ordering`` a view handler actually honors (#3452, #4480).

Shared by the whole-schema sweep and ``ProgramViewSet``'s own sweep. A handler honors
them in one of two ways, both read from its code rather than from a list of endpoints:

* it calls ``filter_queryset()``, itself or through ``super()``. That honors
  ``ordering``, and ``search`` when the view has ``search_fields``;
* it reads a :class:`~trueppm_api.core.query_alias.QueryAlias` with ``.get()``, itself
  or in a method or same-module function it calls. That honors exactly the alias's
  canonical name and nothing else.

The alias search follows calls, so a read in a ``get_queryset`` gated on the action
counts for every handler that calls it.
"""

from __future__ import annotations

import ast
import inspect
import textwrap
from collections.abc import Callable, Iterator
from typing import Any

from trueppm_api.core.query_alias import QueryAlias

FILTER_PARAMS = {"search", "ordering"}


def handler_for(method: str, view: Any) -> tuple[str, Callable[..., Any] | None]:
    """The name and function that serve ``method`` on ``view``."""
    from rest_framework.mixins import ListModelMixin

    action = getattr(view, "action", None)
    if action is None and method == "GET" and isinstance(view, ListModelMixin):
        # A plain generics.ListAPIView: `get` -> `list`.
        action = "list"
    name = action or method.lower()
    return name, getattr(type(view), name, None)


def _body_calls(func: Callable[..., Any]) -> Iterator[ast.Call]:
    """Calls in the function's body. Decorators are left out, comments never parse."""
    try:
        tree = ast.parse(textwrap.dedent(inspect.getsource(func)))
    except (OSError, TypeError, SyntaxError):
        return
    for definition in tree.body:
        for statement in getattr(definition, "body", []):
            for node in ast.walk(statement):
                if isinstance(node, ast.Call):
                    yield node


def _is_super(node: ast.expr) -> bool:
    return (
        isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "super"
    )


def _defining(classes: tuple[type, ...], name: str) -> tuple[type | None, Any]:
    for cls in classes:
        if name in vars(cls):
            return cls, getattr(vars(cls)[name], "__func__", vars(cls)[name])
    return None, None


def honored_params(method: str, view: Any) -> set[str]:
    """The names in :data:`FILTER_PARAMS` that the handler for ``method`` honors."""
    mro = type(view).__mro__
    name, handler = handler_for(method, view)
    if handler is None:
        return set()
    owner, func = _defining(mro, name)
    filters = False
    honored: set[str] = set()
    # (function, class defining it, whether its filter_queryset() counts). Only the
    # handler and its super() chain count: `self.get_object()` also filters, and that
    # says nothing about the response being filtered.
    queue: list[tuple[Any, type | None, bool]] = [(func, owner, True)]
    seen: set[tuple[Any, bool]] = set()
    while queue:
        func, owner, direct = queue.pop()
        if not inspect.isfunction(func) or (func, direct) in seen:
            continue
        seen.add((func, direct))
        module_names = getattr(inspect.unwrap(func), "__globals__", {})
        for call in _body_calls(func):
            target = call.func
            if isinstance(target, ast.Name):
                helper = module_names.get(target.id)
                if getattr(helper, "__module__", None) == func.__module__:
                    queue.append((helper, None, False))
                continue
            if not isinstance(target, ast.Attribute):
                continue
            if target.attr == "filter_queryset" and direct:
                filters = True
            receiver = target.value
            if _is_super(receiver) and owner in mro:
                parent, parent_func = _defining(mro[mro.index(owner) + 1 :], target.attr)
                queue.append((parent_func, parent, direct))
            elif isinstance(receiver, ast.Name) and receiver.id == "self":
                method_owner, method_func = _defining(mro, target.attr)
                queue.append((method_func, method_owner, False))
            elif isinstance(receiver, ast.Name) and target.attr == "get":
                alias = module_names.get(receiver.id)
                if isinstance(alias, QueryAlias):
                    honored.add(alias.canonical)
    if filters:
        honored.add("ordering")
        if getattr(view, "search_fields", None):
            honored.add("search")
    return honored & FILTER_PARAMS
