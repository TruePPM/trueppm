"""Shared paginators for catalog-style list endpoints."""

from __future__ import annotations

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
