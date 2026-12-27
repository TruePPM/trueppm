"""Answer a deadlock raised at the request's COMMIT with the retryable 409 (#5534).

``trueppm_exception_handler`` maps a deadlock abort to a 409 ``conflict``, but DRF calls
it only for an exception raised by the view's handler. ``ATOMIC_REQUESTS`` commits after
the view has returned, and Django's foreign keys are ``DEFERRABLE INITIALLY DEFERRED``:
COMMIT takes ``FOR KEY SHARE`` on the parent rows, so COMMIT itself can wait on a lock
and be the deadlock victim. The same gap covers anything DRF runs after its handler
(``finalize_response``, where the idempotency row and an MCP audit row are written).

**Where the error surfaces decides the layer.** Django converts an exception to a
response around *every* middleware, so a ``try`` in an outer middleware never sees it.
There are exactly two places it can be caught:

* **Most requests.** ``ATOMIC_REQUESTS`` wraps the view callable, so its COMMIT raises
  out of that callable and Django offers the exception to the ``process_exception``
  hooks. :class:`CommitDeadlockMiddleware` is that hook.
* **An unsafe API-token request.** ``AgentActionAuditMiddleware`` holds the real
  transaction, and the ``ATOMIC_REQUESTS`` block is a savepoint inside it, which checks
  no deferred constraint. That middleware's own block runs the COMMIT, so it calls
  :func:`deadlock_response` itself.

In both, the transaction has rolled back by the time the 409 is built. Everything the
request wrote went with it: the idempotency claim (a retry with the same key runs the
write) and the agent audit row for a successful write.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from types import TracebackType

from django.db import DEFAULT_DB_ALIAS
from django.db.backends.base.base import BaseDatabaseWrapper
from django.http import HttpRequest, HttpResponse, JsonResponse

from trueppm_api.core.db import is_deadlock_abort
from trueppm_api.core.exception_handlers import DEADLOCK_CODE, DEADLOCK_DETAIL

logger = logging.getLogger(__name__)

#: Django runs ``on_commit`` callbacks from this method, after COMMIT has succeeded.
_COMMIT_HOOKS_CODE = BaseDatabaseWrapper.run_and_clear_commit_hooks.__code__


def _raised_after_commit(exc: BaseException) -> bool:
    """Whether ``exc`` came out of an ``on_commit`` callback.

    Leaving an ``atomic()`` block commits and then runs the callbacks, so both a failed
    COMMIT and a callback's own error leave through the same ``with``. Only the traceback
    tells them apart, and it matters: after a callback's error the write is saved, and
    telling the client "nothing was saved; retry it" would make it write twice.
    """
    tb: TracebackType | None = exc.__traceback__
    while tb is not None:
        if tb.tb_frame.f_code is _COMMIT_HOOKS_CODE:
            return True
        tb = tb.tb_next
    return False


def deadlock_response(request: HttpRequest, exc: BaseException) -> HttpResponse | None:
    """The 409 for a request whose transaction was rolled back by a deadlock, or ``None``.

    Call only once the block that held the request's writes has rolled back. ``None``
    means the error is not this case and must keep its current handling: another
    database error, an error raised after the COMMIT succeeded, or a page outside the
    API, whose client does not read JSON.
    """
    if not request.path.startswith("/api/"):
        return None
    if not is_deadlock_abort(exc) or _raised_after_commit(exc):
        return None
    logger.warning(
        "request rolled back by a deadlock outside the view handler; answered 409",
        extra={"method": request.method, "path": request.path},
    )
    return JsonResponse({"detail": DEADLOCK_DETAIL, "code": DEADLOCK_CODE}, status=409)


class CommitDeadlockMiddleware:
    """``process_exception`` hook for a deadlock raised by the ``ATOMIC_REQUESTS`` COMMIT."""

    def __init__(self, get_response: Callable[[HttpRequest], HttpResponse]) -> None:
        self.get_response = get_response

    def __call__(self, request: HttpRequest) -> HttpResponse:
        return self.get_response(request)

    def process_exception(self, request: HttpRequest, exception: Exception) -> HttpResponse | None:
        """Return the 409, or ``None`` to leave the exception to Django."""
        match = request.resolver_match
        if match is not None and DEFAULT_DB_ALIAS in getattr(
            match.func, "_non_atomic_requests", set()
        ):
            # The view commits as it goes, so an earlier write may be saved.
            return None
        return deadlock_response(request, exception)
