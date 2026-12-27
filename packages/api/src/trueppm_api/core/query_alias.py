"""Deprecated spellings of a query parameter (#4480).

``api/stability.md`` fixes one name per query concept. An endpoint that shipped with
another name reads both for the deprecation window: the canonical name wins when it is
sent, and a request that relied on the old one is answered with the ``Deprecation`` and
``Sunset`` headers. :class:`QueryAlias` holds the pair, so reading the value, declaring
both parameters in the schema and flagging the response cannot disagree.
"""

from __future__ import annotations

import functools
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiParameter
from rest_framework.request import Request
from rest_framework.response import Response

from trueppm_api.core.deprecation import (
    CONTRACT_05_DEPRECATED_AT,
    CONTRACT_05_SUNSET,
    Deprecation,
    mark_deprecated,
)


@dataclass(frozen=True)
class QueryAlias:
    """A canonical query parameter and the deprecated name that means the same.

    Attributes:
        canonical: The name from the query-parameter vocabulary.
        legacy: The name it replaces.
        deprecation: The header values sent when only ``legacy`` is used.
    """

    canonical: str
    legacy: str
    deprecation: Deprecation

    def get(self, request: Request) -> str | None:
        """The raw value: ``canonical`` when it is present, even blank, else ``legacy``."""
        params = request.query_params
        return params.get(self.canonical if self.canonical in params else self.legacy)

    def used_legacy(self, request: Request) -> bool:
        """Whether the request relied on the deprecated name."""
        params = request.query_params
        return self.legacy in params and self.canonical not in params

    def parameters(self, description: str) -> list[OpenApiParameter]:
        """Both schema parameters, the old one marked ``deprecated``.

        Neither is ``required``, even where a request without a term is pointless:
        requiring the new name would break a client that still sends the old one.
        """
        return [
            OpenApiParameter(
                self.canonical,
                OpenApiTypes.STR,
                OpenApiParameter.QUERY,
                required=False,
                description=description,
            ),
            OpenApiParameter(
                self.legacy,
                OpenApiTypes.STR,
                OpenApiParameter.QUERY,
                required=False,
                deprecated=True,
                description=(
                    f"Deprecated alias of `{self.canonical}` (#4480), read only when "
                    f"`{self.canonical}` is absent; earliest removal 0.6."
                ),
            ),
        ]

    def flag(self, handler: Callable[..., Response]) -> Callable[..., Response]:
        """Decorate a view handler so a request using ``legacy`` is answered flagged.

        Applied to the handler rather than at each ``return`` because a search view
        returns early for a blank term, and a missed branch would be a silent gap.
        """

        @functools.wraps(handler)
        def wrapper(view: Any, request: Request, *args: Any, **kwargs: Any) -> Response:
            response = handler(view, request, *args, **kwargs)
            if self.used_legacy(request):
                mark_deprecated(response, self.deprecation)
            return response

        return wrapper


_DEPRECATION = Deprecation(deprecated_at=CONTRACT_05_DEPRECATED_AT, sunset=CONTRACT_05_SUNSET)

#: Free-text search. ``GET /tasks/`` is not aliased: there ``search`` (a substring of the
#: name) and ``q`` (the shared filter: every word, or a task reference) are two filters.
SEARCH = QueryAlias("search", "q", _DEPRECATION)

#: Opting in to related data on a read.
INCLUDE = QueryAlias("include", "expand", _DEPRECATION)
