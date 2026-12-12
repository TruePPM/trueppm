"""One audit choke point for token-authenticated writes (#4193, successor to #2749).

Before this module, no *successful* write made with an API token recorded an
``AgentAction`` row: the hash-chained log covered agent reads and refusals only, while
~250 routes (``tests/apps/access/token_write_surface.txt``) accepted a token write.

**Where the row is written, and why there.** The row must exist exactly when the write
committed. Written after the request transaction (the refusal queue's timing, #3017),
a crash or a failed append between the two commits leaves a committed write with no
row. Written inside the view's own ``ATOMIC_REQUESTS`` block, it needs a hook on every
view class, which ~250 routes do not share. So
:class:`~trueppm_api.apps.agents.middleware.AgentActionAuditMiddleware` opens an outer
``transaction.atomic()`` around the view for a token-presented unsafe request. The
``ATOMIC_REQUESTS`` block then runs as a savepoint inside it, and once the view has
returned the middleware appends the row **in the same transaction**:

* view succeeded (status < 400) → row appended → one ``COMMIT`` makes the write and its
  row durable together. If the append raises, the write rolls back with it and the
  request 500s: fail-closed, the same rule the MCP read path applies inline.
* view raised (DRF's ``set_rollback()`` for every ``APIException``, or a 500) → the
  savepoint is already rolled back, no allowed row is appended, and a refusal row, if
  any, still goes through the post-transaction queue.

Human session/JWT writes never enter this path: the outer transaction is opened only
when the ``Authorization`` header carries a ``Bearer tppm_`` credential, and a row is
written only when DRF actually resolved ``request.auth`` to an ``ApiToken``.

**One row per request, not per object.** A 500-row bulk write is one chain append (one
acquisition of the chain-head lock) whose hashed ``summary`` names the affected ids. A
producer that already appended this request's row inline marks the request
(``mark_request_audited``) and the choke point adds nothing. A control-plane row about a
*different* token than the one that made the request does not mark it: that row names
the target agent, and this one is the only record of which credential acted.

**Locking (ADR-0902, #4193 addendum).** Because the append happens inside the write's
transaction, the chain-head ``FOR UPDATE`` lock is held until that transaction commits,
so token-write commits serialize instance-wide. The order is **every row lock first,
chain head last**, in three steps, and the append is the last thing the transaction
does:

1. :func:`record_token_write` settles the transaction's deferred constraint checks
   (``settle_deferred_constraints``). The view's own inserts have deferred foreign
   keys, whose ``FOR KEY SHARE`` on the parent row (the task a new dependency, comment
   or time entry points at) would otherwise be taken at ``COMMIT``, with the head held.
2. ``record_agent_action`` takes ``FOR KEY SHARE`` on the rows the new chain row
   itself references (``lock_chain_references``).
3. Only then does it lock the chain head.

So a token write waits for a row another transaction holds ``FOR UPDATE`` *before* it
holds the head, never after. Step 1 belongs here and not in ``record_agent_action``
because it is only correct where nothing but the append follows; see
``settle_deferred_constraints``. A caller that appends more than one row per
transaction locks every row's references before its first append (step 2's function,
called once with all the ids).

This module is one of several head-takers, and each appends as the tail of its
transaction (the full list is in the ADR-0902 addendum). The one that shares this
module's job is the MCP mixin's write path (``McpReadableViewMixin``): a token write
that left a pending commitment slip, a placement batch, or an agent token's allowed
write is appended there, inline, and the request is marked audited, so
:func:`record_token_write` returns before its own step 1. That path therefore runs
step 1 itself on an unsafe request. The account-wide token sweep
(``revoke_all_personal_access_tokens``) is run last by each of its callers (password
reset, off-boarding, the bootstrap admin's promotion, ``revoke_api_tokens --user``),
after their other row writes.
"""

from __future__ import annotations

import logging
import uuid
from typing import Any

from django.http import HttpRequest, HttpResponse

from trueppm_api.apps.agents.deferred import AUDITED_ATTR, mark_request_audited

logger = logging.getLogger(__name__)

__all__ = ["AUDITED_ATTR", "mark_request_audited", "record_token_write"]

#: Ids named in a batch row's hashed summary. Past this the summary records the count
#: and how many ids were left out, so a pathological batch cannot bloat the chain row.
MAX_SUMMARY_IDS = 200

_UNSAFE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

#: Response keys that hold a list of affected objects (``tasks/bulk/`` reports
#: ``applied``; collection-shaped writes return ``results``).
_ID_LIST_KEYS = ("applied", "results", "created", "updated", "deleted")


def presents_api_token(request: HttpRequest) -> bool:
    """Whether an unsafe request carries a ``Bearer tppm_`` credential.

    Decided from the header, before the view runs, because the outer transaction has to
    be open before the view's ``ATOMIC_REQUESTS`` block starts. It only decides whether
    the transaction is opened; whether a row is written is decided afterwards from the
    authenticated ``request.auth``, so a forged header that fails authentication writes
    nothing here.
    """
    from trueppm_api.apps.projects.authentication import TOKEN_PREFIX

    if request.method not in _UNSAFE_METHODS:
        return False
    parts = (request.META.get("HTTP_AUTHORIZATION") or "").split()
    return len(parts) == 2 and parts[0].lower() == "bearer" and parts[1].startswith(TOKEN_PREFIX)


def resolves_to_non_atomic_view(request: HttpRequest) -> bool:
    """Whether the request routes to a view that opted out of ``ATOMIC_REQUESTS``.

    Such a view chose to commit as it goes; wrapping it in a transaction would undo
    that choice. Its write is audited after the fact instead (best-effort, not
    fail-closed), and ``test_token_writes_pass_the_audit_choke_point`` requires any
    token-writable route of that kind to be listed in ``token_write_audit_allowlist.txt``.
    """
    from django.db import DEFAULT_DB_ALIAS
    from django.urls import Resolver404, resolve

    try:
        match = resolve(request.path_info, urlconf=getattr(request, "urlconf", None))
    except Resolver404:
        return False
    return DEFAULT_DB_ALIAS in getattr(match.func, "_non_atomic_requests", set())


def prime_request_body(request: HttpRequest) -> None:
    """Read and cache the body before DRF consumes the stream.

    ``hash_request_payload`` hashes ``request.body``; after a DRF parser has read the
    stream that raises and the hash records the body as ``unavailable``. For a write the
    body *is* the evidence of what was asked for, so it is cached here first. Django's
    size ceiling is checked before anything is read, so an oversized body leaves the
    stream untouched for the parser and is simply hashed as unavailable.
    """
    try:
        request.body  # noqa: B018 - the read caches ``_body`` for the later hash
    except Exception:
        logger.debug("token write body not cacheable for the audit hash", exc_info=True)


def needs_token_write_row(request: HttpRequest, response: HttpResponse) -> bool:
    """Whether this finished request is a successful token write with no row yet."""
    from trueppm_api.apps.projects.models import ApiToken

    if request.method not in _UNSAFE_METHODS:
        return False
    if getattr(request, AUDITED_ATTR, False):
        return False
    if not isinstance(getattr(request, "auth", None), ApiToken):
        return False
    return int(getattr(response, "status_code", 500)) < 400


def _affected_ids(data: Any) -> list[str]:
    """Best-effort ids of the objects a write returned. Never raises."""
    if isinstance(data, dict):
        if data.get("id") is not None:
            return [str(data["id"])]
        for key in _ID_LIST_KEYS:
            if isinstance(data.get(key), list):
                return _affected_ids(data[key])
        return []
    if isinstance(data, list):
        return [str(item["id"]) for item in data if isinstance(item, dict) and item.get("id")]
    return []


def _as_uuid(value: Any) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(value))
    except (TypeError, ValueError, AttributeError):
        return None


def _write_target(request: HttpRequest, response: HttpResponse) -> dict[str, Any]:
    """``action``/``object_type``/``object_id``/``project_id``/ids for the row.

    Total by construction — a metadata edge case must not 500 a committed write; only
    the chain append itself is fail-closed.
    """
    from trueppm_api.apps.projects.models import Project

    match = getattr(request, "resolver_match", None)
    kwargs = dict(getattr(match, "kwargs", {}) or {})
    func = getattr(match, "func", None)
    cls = getattr(func, "cls", None)
    actions = getattr(func, "actions", None) or {}
    method = (request.method or "").lower()

    view_name = (getattr(match, "view_name", "") or "") if match is not None else ""
    handler = actions.get(method, method)
    action = f"{view_name or getattr(cls, '__name__', 'view')}:{handler}"[:128]

    model = getattr(getattr(cls, "queryset", None), "model", None)
    object_type = model.__name__ if model is not None else ""

    ids = _affected_ids(getattr(response, "data", None))
    object_id = str(kwargs.get("pk") or (ids[0] if len(ids) == 1 else ""))

    route = str(getattr(match, "route", "") or "")
    candidate = kwargs.get("project_pk") or kwargs.get("project_id")
    if candidate is None and (object_type == "Project" or route.startswith("api/v1/projects/<")):
        candidate = kwargs.get("pk")
    data = getattr(response, "data", None)
    if candidate is None and isinstance(data, dict):
        candidate = data.get("project")
    project_uuid = _as_uuid(candidate)
    # The FK is checked at COMMIT (deferred), so naming a project that is not there —
    # one this very request deleted — would fail the commit and roll back a legitimate
    # write. One indexed lookup, in the same transaction, sees the deletion.
    # ``_base_manager``: a trashed project still exists, and its log still owns the row.
    if project_uuid is not None and not Project._base_manager.filter(pk=project_uuid).exists():
        project_uuid = None

    return {
        "action": action,
        "object_type": object_type[:64],
        "object_id": object_id[:64],
        "project_id": project_uuid,
        "ids": ids,
    }


def _summary(
    request: HttpRequest, action: str, status: int, ids: list[str], *, replay: bool = False
) -> str:
    summary = f"{request.method} {action} via API token — HTTP {status}"
    if replay:
        # An Idempotency-Key replay served a stored response and wrote nothing; the
        # row records the request, and must not read as a second write.
        summary += " — idempotent replay, no new write"
    if len(ids) > 1:
        shown = ", ".join(ids[:MAX_SUMMARY_IDS])
        more = len(ids) - MAX_SUMMARY_IDS
        summary += f" — {len(ids)} objects: {shown}"
        if more > 0:
            summary += f" (+{more} more)"
    return summary


def _is_idempotent_replay(response: HttpResponse) -> bool:
    try:
        return response.get("Idempotent-Replay") == "true"
    except Exception:
        return False


def token_write_audit_kwargs(request: HttpRequest, response: HttpResponse) -> dict[str, Any]:
    """Resolve every ``record_agent_action`` kwarg for a successful token write."""
    from trueppm_api.apps.agents.models import AgentActionVerdict, AgentActorKind
    from trueppm_api.apps.agents.services import hash_request_payload
    from trueppm_api.apps.projects.models import normalize_token_scopes
    from trueppm_api.core.throttling import resolve_client_ip

    token: Any = request.auth  # type: ignore[attr-defined]
    target = _write_target(request, response)
    status = int(getattr(response, "status_code", 200))
    user = getattr(request, "user", None)
    return {
        # The token kind the chain already uses for every API-token row; the scope that
        # authorized the write goes in ``capability_used`` and tells a person's own CI
        # token (``api:full``) from an agent's apart.
        "actor_kind": AgentActorKind.MCP_TOKEN,
        "actor_token": token,
        # The human the write is attributed to: the owner of a personal token, the
        # minter of a project/program token (what ``request.user`` resolves to, #2661).
        "principal": user if getattr(user, "pk", None) else None,
        "action": target["action"],
        "method": request.method or "",
        "capability_used": ",".join(sorted(normalize_token_scopes(token.scopes)))[:64],
        "verdict": AgentActionVerdict.ALLOWED,
        "object_type": target["object_type"],
        "object_id": target["object_id"],
        "project_id": target["project_id"],
        "payload_hash": hash_request_payload(request),  # type: ignore[arg-type]
        "summary": _summary(
            request,
            target["action"],
            status,
            target["ids"],
            replay=_is_idempotent_replay(response),
        ),
        "source_ip": resolve_client_ip(request),
    }


def record_token_write(request: HttpRequest, response: HttpResponse) -> bool:
    """Append the chain row for a successful token write, inline. Raises on failure.

    Must run inside the transaction that holds the write (the middleware's outer
    ``atomic``): a raise here is what rolls the write back.
    """
    if not needs_token_write_row(request, response):
        return False
    from trueppm_api.apps.agents.services import (
        record_agent_action,
        settle_deferred_constraints,
    )

    kwargs = token_write_audit_kwargs(request, response)
    # The view is done and only the append follows, so every deferred check the write
    # queued is run now: its row locks are taken before the chain head, not at COMMIT
    # while holding it. A violation raised here is the one COMMIT would have raised,
    # and rolls the write back the same way.
    settle_deferred_constraints()
    record_agent_action(**kwargs)
    mark_request_audited(request)
    return True
