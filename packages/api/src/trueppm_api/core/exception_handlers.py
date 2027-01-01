"""Project-wide DRF exception handler.

The single custom ``EXCEPTION_HANDLER`` DRF invokes for every unhandled
exception raised inside a view. It translates non-``APIException`` failures that
DRF's stock handler would return as HTTP 500 into the clean 4xx they actually are.

Two families are handled. First, the two failure modes a malformed UUID produces
(#2125):

* ``uuid.UUID("<garbage>")`` raises ``ValueError("badly formed hexadecimal UUID
  string")``; and
* filtering a queryset on a ``UUIDField`` with a non-UUID value raises Django's
  ``django.core.exceptions.ValidationError`` ("... is not a valid UUID").

Neither is a subclass of DRF's ``APIException``, so DRF's default handler returns
``None`` for them and the request bubbles up as a 500. This fired on essentially
every endpoint that reads a UUID from a *nested* path segment (``project_pk`` in
``/projects/<project_pk>/labels/``), a custom action (which uses Django's
``get_object_or_404`` — that shortcut, unlike DRF's, does not catch
``ValidationError``), or a query/filter param (``/tasks/?project=<garbage>``).
Plain DRF detail routes were already safe because ``GenericAPIView.get_object``
routes through DRF's ``get_object_or_404``, which does catch these.

A single handler is the smallest-blast-radius systemic fix: it covers router
routes, hand-registered nested routes, and query params at once, without editing
~20 url modules or risking the non-UUID lookup routes (share tokens, etc.).

Second, ``ProtectedError`` from a delete blocked by an ``on_delete=PROTECT``
foreign key (#2364). The refusal is correct — a live schedule must not lose the
calendar it was computed against — but reporting it as a server error is not; it
is a 409. This is a **net, not the primary guard**: endpoints where the caller can
act on the blocker list catch ``ProtectedError`` themselves and return the richer
``reference_count``/``references`` body from
:mod:`trueppm_api.core.protect_conflict`. The net exists because the same bug was
found three times — a delete path written against the FKs that existed at the
time, silently rotting as new ``PROTECT`` FKs landed. It guarantees the next one
is a 409 rather than a 500 even if nobody remembers to update the view.

Third, a PostgreSQL deadlock abort (SQLSTATE 40P01, #4911) is a retryable 409
``conflict``: the dependency save and the indent/outdent/reparent views lock the same
rows in different orders, so one of two concurrent requests can lose. DRF calls this
handler only for an exception raised inside the view's handler; a deadlock raised later,
above all at the request's COMMIT, is mapped by :mod:`trueppm_api.core.commit_deadlock`.

Fourth, text the database cannot store (#5093): a NUL byte, which PostgreSQL
refuses, or a lone surrogate, which cannot be encoded as UTF-8. Both are 400s.
"""

from __future__ import annotations

import uuid
from typing import Any

from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import DataError
from django.db.models import ProtectedError
from rest_framework.exceptions import APIException, ErrorDetail, NotFound
from rest_framework.exceptions import ValidationError as DRFValidationError
from rest_framework.response import Response
from rest_framework.views import exception_handler as drf_exception_handler

from trueppm_api.core.db import is_deadlock_abort
from trueppm_api.core.middleware import NUL_BYTE_CODE
from trueppm_api.core.protect_conflict import protected_error_response

#: Refusal codes that a raise site attaches with ``code=`` or a class
#: ``default_code`` and that must reach the response body (#2550). DRF keeps such a
#: code as a Python attribute on the
#: ``ErrorDetail`` string and renders only the message, so without this a client
#: could not branch on any of them. Deliberately an allowlist: promoting every code
#: would publish DRF's own field codes (``required``, ``invalid``) as a contract.
#: A new such refusal must be added here and to ``api/errors.md`` unless its body
#: is a dict that already carries ``code``. ``test_wire_refusal_codes.py`` scans
#: ``code=`` keywords and class ``default_code`` values; a code passed positionally
#: or through a local variable is not seen.
WIRE_REFUSAL_CODES = frozenset(
    {
        "actual_date_in_future",
        "actual_date_outside_span",
        "actual_dates_out_of_order",
        "actual_finish_requires_signoff",
        "agent_requires_session",
        "assignee_on_phase",
        "attachment_content_mismatch",
        "attachment_count_cap",
        "attachment_file_xor_url",
        "attachment_image_unreadable",
        "attachment_too_large",
        "attachment_unsupported_mime",
        "attachment_unsupported_scheme",
        "calendar_conflict",
        "capacity_not_restated",
        "child_of_milestone",
        "comment_body_too_long",
        "comment_count_cap",
        "comment_edit_window_closed",
        "comment_reply_depth",
        "commitment_slip_reason_required",
        "concurrency_conflict",
        "concurrency_not_whole",
        "concurrency_required",
        "delivery_not_replayable",
        "field_not_for_kind",
        "invalid_filter_value",
        "invalid_three_point_estimate",
        "legacy_status",
        "mention_resolution_failed",
        "milestone_signal_conflict",
        "milestone_targeted_by_sprint",
        "non_project_category_required",
        "note_body_too_long",
        "note_count_cap",
        "note_edit_window_closed",
        "parse_error",
        "phase_estimate_rollup_locked",
        "phase_in_sprint_forbidden",
        "phase_status_rollup_locked",
        "program_schedule_too_large",
        "range_too_long",
        "reaction_unsupported_emoji",
        "resource_has_current_work",
        "resource_has_rate",
        "resource_is_reviewer",
        "resource_linked_to_user",
        "reviewer_not_a_person",
        "signed_url_backend_unsupported",
        "signed_url_external",
        "signed_url_invalid_ttl",
        "signed_url_ttl_out_of_range",
        "stale_schedule",
        "subtask_on_phase",
        "summary_rollup_locked",
        "summary_start_link",
        "sync_id_collision",
        "task_kind_duplicate",
        "task_kind_empty",
        "time_log_on_phase",
        "unschedulable_change",
        "usage_ceiling_incomplete",
    }
)


#: Codes of the object-shaped 400s this handler writes for input no view refused
#: (#5299), declared in the schema by ``openapi._declare_input_refusals``. ``parse_error``
#: is DRF's own code for an unparseable body, promoted through ``WIRE_REFUSAL_CODES``.
INVALID_UUID_CODE = "invalid_uuid"
UNPAIRED_SURROGATE_CODE = "unpaired_surrogate"
PARSE_ERROR_CODE = "parse_error"
_INVALID_UUID_DETAIL = "A value in the request is not a valid UUID."


def _find_wire_code(detail: Any) -> str | None:
    """Return the first allowlisted ``ErrorDetail.code`` anywhere in *detail*."""
    if isinstance(detail, ErrorDetail):
        return detail.code if detail.code in WIRE_REFUSAL_CODES else None
    if isinstance(detail, dict):
        children: Any = detail.values()
    elif isinstance(detail, list):
        children = detail
    else:
        return None
    for child in children:
        code = _find_wire_code(child)
        if code is not None:
            return code
    return None


def _attach_code(response: Response | None, exc: Exception) -> Response | None:
    """Add a sibling ``code`` key to an object-shaped refusal body (#2550).

    Additive only: the existing keys and messages are untouched and ``code`` is
    appended last, so a client reading the first field error is unaffected. A body
    that already has a ``code`` key (a hand-built envelope, or a field named
    ``code``) is left alone, and a top-level array has nowhere to put one.
    """
    if response is None or not isinstance(exc, APIException):
        return response
    if isinstance(response.data, dict) and "code" not in response.data:
        code = _find_wire_code(exc.detail)
        if code is not None:
            response.data["code"] = code
    return response


#: Generic refusal for a ``PROTECT``-ed delete no view claimed. Deliberately does
#: not name the referencing model — the net fires on paths that have not decided
#: how to describe their blockers, and leaking an internal model name reads as an
#: implementation detail rather than something the caller can act on.
_PROTECTED_DELETE_DETAIL = "This item is still referenced by other records and cannot be deleted."

# Stable substrings emitted by the two malformed-UUID code paths. Matching on the
# message keeps the handler narrowly scoped to genuine UUID-coercion failures, so
# an unrelated ``ValueError``/``ValidationError`` still falls through to the
# default 500 rather than being silently reclassified as client error.
_UUID_ERROR_MARKERS = (
    "is not a valid uuid",  # django.db.models.UUIDField.to_python
    "badly formed hexadecimal uuid",  # uuid.UUID(<garbage>)
)


def _is_malformed_uuid_error(exc: Exception) -> bool:
    """Return True when *exc* is Django/stdlib's malformed-UUID failure."""
    if isinstance(exc, DjangoValidationError):
        message = " ".join(exc.messages)
    elif isinstance(exc, ValueError):
        message = str(exc)
    else:
        return False
    message = message.lower()
    return any(marker in message for marker in _UUID_ERROR_MARKERS)


def _path_has_malformed_uuid(context: dict[str, Any]) -> bool:
    """Return True when a captured URL path kwarg is not a parseable UUID.

    A malformed UUID in the *path* addresses an object that cannot exist, so 404
    is the correct status (parity with DRF's own ``DoesNotExist`` -> 404). A
    malformed UUID that is *not* in the path came from a query/filter param — bad
    client input — and maps to 400. We only reach this check for a genuine
    UUID-coercion error, so a non-UUID path segment (e.g. a share ``token``) never
    trips it: those routes never coerce the segment to a UUID in the first place.
    """
    for value in (context.get("kwargs") or {}).values():
        if not isinstance(value, str):
            continue
        try:
            uuid.UUID(value)
        except (ValueError, AttributeError, TypeError):
            return True
    return False


def _attach_refusal(response: Response | None, context: dict[str, Any]) -> Response | None:
    """Add the refusal taxonomy to a 401/403 answered to an API-token caller (#2689).

    The taxonomy exists, is recorded, and is hash-chained — and never reached the
    caller that triggered it, who saw DRF's constant ``PermissionDenied``
    detail and had to make a second call to ``GET /agent-actions/?constraint=…``
    to learn why. This is the one place it goes on the wire.

    Centralised here rather than at each guard for two reasons: the guards stay
    fail-closed ``return False`` (a richer body is not worth restructuring them
    for), and a guard that forgets to mark still refuses — it just refuses with
    the generic detail, exactly as before.

    Deliberately scoped to token callers. A human JWT/session 403 is untouched, so
    this adds no contract change for the web client; the envelope exists for the
    agent surface, which has no other channel.
    """

    if response is None or response.status_code not in (401, 403):
        return response
    request = context.get("request")
    if request is None:
        return response

    from trueppm_api.apps.agents.refusal import build_refusal_payload, refusal_marks

    # The mark IS the token-caller signal, and it has to be: an identity refusal
    # is raised by the authenticator, so `request.auth` is still None at that
    # point and testing it would silently drop the envelope on exactly the case
    # the issue was filed about. Only token-path code calls `mark_refusal`, so an
    # unmarked failure — a human with an expired JWT, an anonymous 401 — falls
    # through with its body untouched.
    marks = refusal_marks(request)
    if marks is None:
        return response

    if isinstance(response.data, dict):
        response.data["refusal"] = build_refusal_payload(*marks)
    return response


#: psycopg's refusal of a NUL byte in a text value. ``RejectNullBytesMiddleware``
#: covers the query string; a request *body* read without a serializer (whose
#: ``CharField`` would reject it) reaches the database and lands here (#5093).
_NUL_ERROR_MARKER = "cannot contain nul (0x00)"
_NUL_DETAIL = "Text values must not contain NUL (0x00) characters."

#: PostgreSQL's refusal of a NUL inside a ``jsonb`` value (#5257). The text check
#: above never sees it: Django serializes a JSONField with ``json.dumps``, which
#: escapes the byte as ``\\u0000``, so the driver sends valid text and the server
#: refuses it while parsing the JSON, as ``untranslatable_character`` (SQLSTATE
#: 22P05) with this detail. The match is on that SQLSTATE plus that detail, not
#: on ``DataError`` at large: any other data error is still a 500 worth seeing.
_JSONB_NUL_SQLSTATE = "22P05"
_JSONB_NUL_DETAIL_PREFIX = "\\u0000 cannot be converted to text"


def _is_jsonb_nul_error(exc: Exception) -> bool:
    """Whether ``exc`` is PostgreSQL refusing a ``\\u0000`` escape in a jsonb value."""
    if not isinstance(exc, DataError):
        return False
    cause = exc.__cause__
    if getattr(cause, "sqlstate", None) != _JSONB_NUL_SQLSTATE:
        return False
    detail = getattr(getattr(cause, "diag", None), "message_detail", None) or ""
    return detail.startswith(_JSONB_NUL_DETAIL_PREFIX)


#: ``UnicodeEncodeError.reason`` for a lone surrogate. JSON's ``\\ud800`` escape
#: decodes to one, and it fails only when the driver encodes it for the database.
_SURROGATE_REASON = "surrogates not allowed"
_SURROGATE_DETAIL = "Text values must not contain unpaired surrogate characters."


#: The server aborts exactly one of the lock-cycle participants, and the request
#: transaction (ATOMIC_REQUESTS) rolls back, so the request is safe to repeat (#4911).
#: The only view opted out of ATOMIC_REQUESTS, ``MonteCarloWhatIfView``, writes nothing,
#: so "nothing was saved" holds there too. The handler is global, so the sentence names
#: no resource.
DEADLOCK_DETAIL = (
    "This request was stopped by a database deadlock with a concurrent change and "
    "was rolled back. Nothing was saved; retry it."
)
DEADLOCK_CODE = "conflict"


class DeadlockConflict(APIException):
    """A retryable 409 for a deadlock abort, with the same ``conflict`` code ``tasks/bulk`` uses."""

    status_code = 409
    default_code = DEADLOCK_CODE
    default_detail = DEADLOCK_DETAIL


def trueppm_exception_handler(exc: Exception, context: dict[str, Any]) -> Response | None:
    """Map malformed-UUID failures to 404/400 and PROTECT-ed deletes to 409.

    Also attaches the agent refusal taxonomy to a token caller's 401/403 (#2689).
    Promotes an allowlisted refusal ``code`` into the body (#2550). Otherwise
    delegates to DRF's default handler.
    """
    if _is_malformed_uuid_error(exc):
        # A bare ``DRFValidationError()`` renders ``["Invalid input."]``, which no declared
        # object 400 accepts (#5299).
        exc = (
            NotFound()
            if _path_has_malformed_uuid(context)
            else DRFValidationError({"detail": _INVALID_UUID_DETAIL, "code": INVALID_UUID_CODE})
        )
    elif (
        isinstance(exc, DataError) and _NUL_ERROR_MARKER in str(exc).lower()
    ) or _is_jsonb_nul_error(exc):
        # As a DRF exception it also marks the request's transaction for rollback.
        exc = DRFValidationError({"detail": _NUL_DETAIL, "code": NUL_BYTE_CODE})
    elif is_deadlock_abort(exc):
        # As a DRF exception it also marks the request's transaction for rollback,
        # which the aborted PostgreSQL transaction needs before the request closes.
        exc = DeadlockConflict({"detail": DEADLOCK_DETAIL, "code": DEADLOCK_CODE})
    elif isinstance(exc, UnicodeEncodeError) and exc.reason == _SURROGATE_REASON:
        exc = DRFValidationError({"detail": _SURROGATE_DETAIL, "code": UNPAIRED_SURROGATE_CODE})
    elif isinstance(exc, ProtectedError):
        return protected_error_response(
            exc.protected_objects,
            detail=_PROTECTED_DELETE_DETAIL,
            code="protected_reference",
        )
    response = _attach_code(drf_exception_handler(exc, context), exc)
    return _attach_refusal(response, context)
