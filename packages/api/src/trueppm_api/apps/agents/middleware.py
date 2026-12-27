"""Agent-action audit middleware: token-write choke point and refusal drain.

Two jobs, both about *when* an audit row is written relative to the request
transaction:

* a successful token-authenticated write gets its row **inside** the transaction that
  holds the write (#4193, :mod:`trueppm_api.apps.agents.write_audit`), so the two
  commit or roll back together;
* a refusal gets its row **after** the request transaction (#3017,
  :mod:`trueppm_api.apps.agents.deferred`), so DRF's ``set_rollback()`` cannot discard
  it.
"""

from __future__ import annotations

import logging
from collections.abc import Callable

from django.db import OperationalError, transaction
from django.http import HttpRequest, HttpResponse

from trueppm_api.apps.agents.deferred import drain_agent_actions, queue_agent_action
from trueppm_api.apps.agents.write_audit import (
    needs_token_write_row,
    presents_api_token,
    prime_request_body,
    record_token_write,
    resolves_to_non_atomic_view,
    token_write_audit_kwargs,
)
from trueppm_api.core.commit_deadlock import deadlock_response

logger = logging.getLogger(__name__)


class AgentActionAuditMiddleware:
    """Audit token writes atomically, then write queued refusal rows.

    **Token writes (#4193).** For an unsafe request presenting a ``Bearer tppm_``
    credential, the view runs inside an outer ``transaction.atomic()`` opened here, so
    ``ATOMIC_REQUESTS``'s own block becomes a savepoint within it. After the view
    returns — still inside the outer transaction — a successful write
    (``request.auth`` is an ``ApiToken``, status < 400) appends its hash-chained row.
    The single ``COMMIT`` on leaving the block makes the write and its row durable
    together; an append that raises rolls the write back and the request 500s. A
    deadlock in the append or at that COMMIT rolls both back too and answers the
    retryable 409 (#5534): this block is the request's real transaction, so no other
    layer sees the error. A view that raised has already rolled its savepoint back, so
    no success is recorded for a write that did not happen. Human session/JWT writes
    never open the outer block.

    A view that opted out of ``ATOMIC_REQUESTS`` is not wrapped (it chose to commit as
    it goes), and a token write that reached a view without presenting the header is
    not either; both are audited after the response instead, best-effort, and the
    second is logged because the header check is meant to make it impossible.

    **Refusals (#3017).** ``ATOMIC_REQUESTS`` wraps only the view callable, so once
    the outer block (if any) has closed, the connection is back in autocommit and
    ``record_agent_action``'s own ``transaction.atomic()`` commits independently of the
    request. That is how a refusal row survives the ``set_rollback()`` DRF performs for
    every ``APIException``.

    Placed **last** in ``MIDDLEWARE`` so its response half runs first on the way out —
    as close to the view as a middleware can get, which keeps ``occurred_at`` honest
    and writes while the request's DB connection is certainly still open. The drain is
    in a ``finally`` so a middleware below raising cannot strand the queue. It is
    deliberately **not** ``async_capable``: ``record_agent_action`` does blocking ORM
    work.
    """

    def __init__(self, get_response: Callable[[HttpRequest], HttpResponse]) -> None:
        self.get_response = get_response

    def __call__(self, request: HttpRequest) -> HttpResponse:
        try:
            if presents_api_token(request) and not resolves_to_non_atomic_view(request):
                return self._atomic_token_write(request)
            response = self.get_response(request)
            if needs_token_write_row(request, response):
                self._audit_after_the_fact(request, response)
            return response
        finally:
            drain_agent_actions(request)

    def _atomic_token_write(self, request: HttpRequest) -> HttpResponse:
        prime_request_body(request)
        try:
            with transaction.atomic():
                response = self.get_response(request)
                # Fail-closed: a raise here leaves the block with an exception, so the
                # write rolls back with the row it could not get.
                record_token_write(request, response)
        except OperationalError as exc:
            # Caught outside the block, so the write and its row are already undone.
            conflict = deadlock_response(request, exc)
            if conflict is None:
                raise
            return conflict
        return response

    def _audit_after_the_fact(self, request: HttpRequest, response: HttpResponse) -> None:
        if not presents_api_token(request):
            logger.warning(
                "token write authenticated without a Bearer tppm_ header; audited after "
                "commit instead of atomically (path=%s)",
                request.path,
            )
        try:
            queue_agent_action(request, **token_write_audit_kwargs(request, response))
        except Exception:
            logger.warning("token write audit could not be queued", exc_info=True)
