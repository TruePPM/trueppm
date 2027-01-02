"""Extension signals for time tracking: timesheet review and entry changes.

``timesheet_review_changed`` (ADR-1495 §5) fires after every review transition (submit, withdraw,
approve, return). It is an OSS->Enterprise extension point: an Enterprise receiver
may layer org governance on top (payroll export, audit retention), never a second
approver inside OSS. Dispatched with ``dispatch_extension_signal()`` so a receiver
that raises cannot break the OSS write, and its payload is identifiers and scalars
only — receivers must treat them as untrusted.

Payload: ``submission_id``, ``user_id``, ``week_start`` (ISO string),
``from_status``, ``to_status``, ``actor_id``.

``time_entry_changed`` (ADR-1810 §7) fires once for each step written to the edit history:
an edit or a deletion of a logged entry, never its creation. It is sent in the transaction
that wrote the step, except for an entry removed by a cascade, where it is sent after the
commit. Payload: ``change_id``, ``entry_id`` (UUID strings), ``owner_id``. It says nothing
about what changed, and a receiver must not pass that on: the history is private to the
entry's owner and, in part, their reviewer (``changes.change_readers``).
"""

from __future__ import annotations

from contextvars import ContextVar
from typing import Any

import django.dispatch

timesheet_review_changed = django.dispatch.Signal()
time_entry_changed = django.dispatch.Signal()

#: Set while the steps of one cascade are announced, one ``time_entry_changed`` each: a
#: receiver may keep here what it would otherwise look up again for every step. ``None`` at
#: any other time. Not an extension point.
announcement_memo: ContextVar[dict[Any, Any] | None] = ContextVar(
    "time_entry_announcement_memo", default=None
)
