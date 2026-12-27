"""Opt-in wiring for the ``api:read`` token tier (ADR-1722).

An ``api:read`` token is a project- or program-scoped token that may only read. It
authenticates on a view that opted in here and nowhere else:
``ProjectApiTokenAuthentication`` refuses it by default, so a view nobody thought about
answers 401 rather than serving the token.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, ClassVar, Literal

from rest_framework.views import APIView

if TYPE_CHECKING:
    from rest_framework.authentication import BaseAuthentication
    from rest_framework.throttling import BaseThrottle

    _ViewBase = APIView
else:
    _ViewBase = object


class ApiReadTokenMixin(_ViewBase):
    """Admit an ``api:read`` token on this view, bound to the URL's project or program.

    Mix in *before* the concrete view class. Only add it to a view whose GET:

    * returns nothing from outside the project or program in the URL;
    * writes nothing (a lazy ``get_or_create`` counts as a write);
    * returns no credential, signed URL or token inventory;
    * already checks the caller's live membership, because the token acts as its minter;
    * is not an ``McpReadableViewMixin`` view (that surface takes personal tokens only).

    ``tests/apps/projects/test_api_read_tokens.py`` pins the resulting route list, so
    opting a view in is a visible change to that file.
    """

    #: URL kwarg that names the project or program, and which of the two it names.
    api_read_kwarg: ClassVar[str] = ""
    api_read_kind: ClassVar[Literal["project", "program"]] = "project"
    #: ViewSet actions that are admitted. A ViewSet with none declared admits nothing,
    #: so a GET ``@action`` added later stays refused until someone names it.
    api_read_actions: ClassVar[frozenset[str]] = frozenset()

    def _api_read_admits_method(self) -> bool:
        """Whether this request's method maps to an admitted read."""
        # ``self.action`` is not set yet: DRF resolves authenticators while it builds
        # the request, before ``ViewSetMixin.initialize_request`` assigns the action.
        method = (getattr(getattr(self, "request", None), "method", None) or "").lower()
        if method not in ("get", "head"):
            return False
        action_map = getattr(self, "action_map", None)
        if action_map is None:
            return True
        return action_map.get(method) in self.api_read_actions

    def get_authenticators(self) -> list[BaseAuthentication]:
        from trueppm_api.apps.projects.authentication import ApiReadTokenAuthentication

        kwargs = getattr(self, "kwargs", None) or {}
        bound = kwargs.get(self.api_read_kwarg) if self.api_read_kwarg else None
        return [
            ApiReadTokenAuthentication(
                bound_project_pk=bound if self.api_read_kind == "project" else None,
                bound_program_pk=bound if self.api_read_kind == "program" else None,
                read_admitted=self._api_read_admits_method(),
            ),
            *super().get_authenticators(),
        ]

    def get_throttles(self) -> list[BaseThrottle]:
        """Bound each ``api:read`` token by itself, on top of the view's own throttles.

        The view's own throttles key on ``request.user``, which for these tokens is the
        minter. The added one keys on the token and skips every other caller here: the
        only non-full-scope token this view authenticates is an ``api:read`` one.
        """
        from trueppm_api.apps.access.throttles import McpTokenReadThrottle

        return [*super().get_throttles(), McpTokenReadThrottle()]
