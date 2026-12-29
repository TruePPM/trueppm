"""Shared paginators for catalog-style list endpoints."""

from __future__ import annotations

from typing import Any

from django.db.models import QuerySet
from rest_framework.pagination import PageNumberPagination


class CatalogPagination(PageNumberPagination):
    """Page-number pagination whose ``page_size`` the client may raise to 200.

    The global default (``PAGE_SIZE`` 50, no ``page_size_query_param``) silently
    ignores a client-sent ``page_size``, which truncated the Resources catalog and
    the program backlog at 50 rows while the web asked for 200. The default stays
    50, so a caller that sends nothing sees no change; ``max_page_size`` bounds the
    work one request can demand.
    """

    page_size = 50
    page_size_query_param = "page_size"
    max_page_size = 200


def total_order(queryset: QuerySet[Any, Any]) -> QuerySet[Any, Any]:
    """``queryset`` in its own order, with ties broken by primary key.

    Offset pages are only disjoint over a total order: PostgreSQL may return tied
    rows in a different order for each ``LIMIT``/``OFFSET``, so a client following
    every page sees some rows twice and others never. The queryset's explicit
    ordering wins, then ``Meta.ordering``, which an aggregate query would drop.
    """
    ordering = queryset.query.order_by or queryset.model._meta.ordering or ()
    return queryset.order_by(*ordering, "pk")


class TotalOrderPageMixin:
    """View mixin applying :func:`total_order` to what is paginated, and only that.

    Ordering at pagination time leaves ``get_queryset()`` callers that aggregate
    alone (an ``order_by`` there would join their ``GROUP BY``).
    """

    def paginate_queryset(self, queryset: Any) -> Any:
        if isinstance(queryset, QuerySet):
            queryset = total_order(queryset)
        return super().paginate_queryset(queryset)  # type: ignore[misc]
