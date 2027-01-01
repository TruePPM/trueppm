"""Dispatch helper for the OSS→Enterprise extension signals.

The Apache 2.0 boundary is one-way: enterprise registers receivers against OSS
extension points, and OSS knows nothing about enterprise. That contract only
holds if a receiver *cannot* affect the OSS write path that fired it — which is
a property of how the signal is sent, not of how it is declared.

``Signal.send()`` propagates a receiver's exception to the sender. On a signal
wired to a model's ``post_save``, that means a bug in enterprise code fails the
OSS save. ``history_record_created`` is fired from the ``post_save`` of the
``Historical*`` models for Project, Task and Dependency, so a raising receiver
there breaks **every task save in the product** — not one feature (#2606).

``send_robust()`` is the correct primitive: it collects each receiver's
exception into its return value instead of raising. But it swallows silently,
and a receiver that has been failing for a week with nothing in the log is its
own kind of defect — one call site's docstring already claimed the failures were
"swallowed-and-logged" when nothing logged them. This helper is the pairing:
robust dispatch, and every receiver failure recorded with enough context to
identify which receiver, on which signal, from which sender.

**The exception is a signal that is deliberately fail-closed.** A veto — a
receiver that raises to *stop* the operation, like the ``agent_action_prune_requested``
legal-hold check — must keep using ``send()``. Making it robust would let the
operation proceed past a hold that failed to register, inverting the safety
property. Those sites are annotated in place; see
``scripts/check-extension-signals.sh``, which enforces this helper everywhere else.

Receivers and the database
--------------------------

A receiver may read and write the database inline. When the dispatch happens
inside a transaction, each **external** receiver — one whose code lives outside
the ``trueppm_api`` package: Enterprise (``trueppm_enterprise``), a third-party
plugin, or a test module — runs in its own savepoint, so its ``DatabaseError``
rolls back only that receiver's work and leaves the OSS transaction usable.
That is the threat #4084 contains: code OSS does not review aborting an OSS
write. The cost is two statements per external receiver per dispatch
(``SAVEPOINT`` + ``RELEASE SAVEPOINT``), paid only when such a receiver is
connected.

**First-party receivers get no savepoint.** A receiver defined in
``trueppm_api.*`` (classified by the module of the underlying callable —
``functools.partial`` and ``__wrapped__`` are unwrapped, and a bound method is
first-party only if both its function and its instance's class are) is our own
reviewed code, and several are connected unconditionally to signals fired on
every task write. Giving each a savepoint added two queries per receiver per
row, which scaled with bulk writes and broke the bounded-query guards. Its
Python exception is still contained and logged exactly as ``send_robust``
would, but a ``DatabaseError`` it raises inside an atomic block aborts the
caller's transaction. That error is **re-raised**: the write is already lost, and
containing the exception would let the request answer as if it had been saved. A
first-party receiver must not issue a query that can fail, or must open its
own savepoint. The helper skips all of this when no receiver is connected.

Extension receivers are **synchronous by contract**. The two paths are
deliberately not symmetric for an ``async def`` receiver: outside a transaction
it goes through ``send_robust`` (Django bridges it to the event loop), while
inside one it is logged and skipped, because it would run on another connection
and this helper does not re-implement Django's bridge. Do not register one.

The ``sender`` convention
-------------------------

**``sender`` is the OSS model class the signal is about, or ``None`` when the
signal is not about a model row. Never a string, never an instance.** (#3777)

Django's dispatcher filters receivers on ``sender`` *identity*, and it has no
notion of a wrong one: a receiver registered against a sender that never
arrives simply does not run. There is no error, no warning, and nothing on the
Enterprise side that could notice. Before this rule was written down, ten sites
passed a model class and six passed a string (``type(task).__name__``,
``task_name``), so ``@receiver(celery_task_started, sender=RecalculateScheduleTask)``
was silently dead code — which is why the form is fixed here rather than left to
each call site.

``None`` is the honest value where no model class exists. The five Celery-bridge
signals are the only such family: they are about a *worker run*, not a row, and
the terminal one (``celery_task_permanently_failed``) is dispatched from the
dead-letter recorder, which has the task's **name** and no task object at all —
so the family could not supply a class uniformly even if one were wanted. Their
discriminator is the ``task_name`` kwarg, present in every one of their
payloads; a receiver connects without a sender filter and branches on it.

The ``**kwargs`` convention
---------------------------

**Identifiers and plain scalars by default. A model instance only on a signal
dispatched inline — never on one dispatched from ``transaction.on_commit()``.**

An id is the looser coupling: Enterprise binds to a UUID rather than to the
shape of an OSS model, and the payload survives an OSS model refactor. But
"always ids" is wrong here, because the two dispatch timings give a receiver
different things to work with, and ``ATOMIC_REQUESTS`` is on:

- **Dispatched from** ``transaction.on_commit()`` — the row is durable, so a
  receiver can fetch exactly the fields it needs by id. Pass identifiers
  (``project_id``, ``milestone_id``, …), stringified UUIDs, and scalars.
  ``milestone_forecast_recomputed``, ``team_signal_consent_changed`` and
  ``team_signal_ceiling_proposal_changed`` are the model.
- **Dispatched inline**, inside the transaction that produced the row — the row
  is *not* durable and may still roll back, and a receiver that re-read it by id
  would be reading uncommitted state through the same connection. Here the
  instance the sender hands over is the only safe form, and it is a **read-only
  snapshot**: a receiver must not save it, and must defer any I/O with
  ``transaction.on_commit()``. ``task_status_changed``, ``risk_changed``,
  ``sprint_scope_changed`` and ``history_record_created`` are the model.

Two signals predate the rule and violate it: ``agent_action_recorded``
(``action=``) and ``audit_event_created`` (``audit_event=``) both fire from
``on_commit`` carrying an instance. Their own declarations pin them as
additive-only (ADR-0112) and "payload schema is STABLE" (ADR-0157), so the
instance kwarg cannot be withdrawn on this side of an Enterprise-coordinated
window. #3807 step 1 shipped: each now also carries the id sibling
(``action_id`` / ``audit_event_id``, a stringified UUID) and the instance kwarg is
deprecated for new receivers. Step 2 (withdrawing the instance) is NOT done and
stays tracked by the still-open #3807; it is a breaking extension-point change
that waits for Enterprise to move off it. Do not copy them.
"""

from __future__ import annotations

import functools
import logging
import types
from typing import Any

from celery.exceptions import SoftTimeLimitExceeded
from django.db import connection, transaction
from django.dispatch import Signal

from trueppm_api.core.db import transaction_is_aborted

logger = logging.getLogger(__name__)


def dispatch_extension_signal(signal: Signal, *, sender: type[Any] | None, **kwargs: Any) -> None:
    """Fire an OSS→Enterprise extension signal without letting a receiver break OSS.

    Args:
        signal: The extension-point ``Signal`` to fire.
        sender: The OSS model class the signal is about, or ``None`` when the
            signal is not about a model row. Never a string and never an
            instance — see the module docstring for why the form is fixed.
        **kwargs: The signal's declared payload. Identifiers and scalars, except
            on a signal dispatched inline; see the module docstring.

    Note:
        The one exception that propagates is ``SoftTimeLimitExceeded``: it is
        the worker telling the *task* to stop, not a receiver fault, and
        swallowing it leaves the task running to the hard kill (#4421).
        Otherwise this never raises on a receiver's behalf. A receiver that fails is logged at
        ``exception`` level and the remaining receivers still run — that is
        ``send_robust``'s guarantee, and it is what keeps a third-party bug from
        becoming an OSS outage.

        A ``sender`` that breaks the convention is logged and then dispatched
        anyway, deliberately. Raising here would give a dispatch-site bug the
        power to break the OSS write path that fired the signal, which is the
        exact property this helper exists to protect — a contract violation must
        not be more destructive than the receiver failures it guards against.
        The enforcement that actually stops one reaching main is static and runs
        before the code does: ``mypy --strict`` rejects a non-class at the call
        site, and ``scripts/check-extension-signals.sh`` re-checks the *shape* of
        every ``sender=`` expression, catching the ``Any``-typed cases mypy is
        blind to.

        Do **not** use this for a fail-closed veto signal, where a raising
        receiver is the mechanism rather than a fault.
    """
    if sender is not None and not isinstance(sender, type):
        # Logged, not raised: see the Note above. This is unreachable from a
        # tree that passes the static gates, so a line here means one was
        # bypassed — say so loudly enough to be greppable.
        logger.error(
            "Extension-signal sender breaks the convention (#3777): "
            "expected a model class or None, got %r (%s). Receivers registered "
            "against a class will not fire for this dispatch.",
            sender,
            type(sender).__name__,
        )
    if not signal.receivers:
        return
    if not connection.in_atomic_block:
        responses = signal.send_robust(sender=sender, **kwargs)
        _log_failures(sender, responses)
        # send_robust hands the time limit back as a value; put it back on the stack.
        for _receiver, response in responses:
            if isinstance(response, SoftTimeLimitExceeded):
                raise response
        return
    # Inside a transaction (ATOMIC_REQUESTS, or an inline model save) a receiver
    # that hits a DatabaseError leaves PostgreSQL in the aborted state while
    # send_robust only contains the Python exception: the next OSS query would
    # raise InFailedSqlTransaction, or COMMIT would silently become ROLLBACK.
    # A savepoint per *external* receiver rolls back just that receiver's
    # database work. First-party receivers skip it: they are reviewed OSS code
    # on the hot task-write path, and two extra statements per receiver per row
    # is what the bounded-query guards exist to catch (see module docstring).
    sync_receivers, async_receivers = signal._live_receivers(sender)
    results: list[tuple[Any, Any]] = []
    for receiver in sync_receivers:
        try:
            if _is_first_party(receiver):
                response = receiver(signal=signal, sender=sender, **kwargs)
            else:
                with transaction.atomic(savepoint=True):
                    response = receiver(signal=signal, sender=sender, **kwargs)
        except SoftTimeLimitExceeded:
            _log_failures(sender, results)  # do not lose earlier failures
            raise
        except Exception as err:
            results.append((receiver, err))
            if transaction_is_aborted():
                _log_failures(sender, results)
                raise
        else:
            results.append((receiver, response))
    for receiver in async_receivers:
        # Extension receivers are synchronous by contract; an async one would
        # run on another connection and be unable to poison this transaction,
        # but we do not re-implement Django's event-loop bridge for it.
        logger.error("Extension-signal receiver is async and was skipped: %r", receiver)
    _log_failures(sender, results)


_FIRST_PARTY_PREFIX = "trueppm_api."


def _module_is_first_party(module: object) -> bool:
    return isinstance(module, str) and module.startswith(_FIRST_PARTY_PREFIX)


def _is_first_party(receiver: Any) -> bool:
    """Whether ``receiver`` is OSS code from the ``trueppm_api`` package.

    Fails toward *external* (and therefore toward the savepoint): anything it
    cannot attribute to ``trueppm_api.*`` is treated as code OSS did not write.
    ``receiver`` is already dereferenced — Django's ``_live_receivers`` resolves
    ``weak=True`` references (``weakref.ref`` / ``WeakMethod``) before returning.
    """
    seen: set[int] = set()
    target = receiver
    while id(target) not in seen:
        seen.add(id(target))
        if isinstance(target, functools.partial):
            target = target.func
            continue
        wrapped = getattr(target, "__wrapped__", None)
        if wrapped is not None:
            target = wrapped
            continue
        break
    if isinstance(target, types.MethodType):
        # Both halves must be ours: an Enterprise subclass inheriting an OSS
        # method still runs Enterprise state through it.
        owner = target.__self__
        owner_module = owner.__module__ if isinstance(owner, type) else type(owner).__module__
        return _module_is_first_party(owner_module) and _is_first_party(target.__func__)
    if isinstance(target, (types.FunctionType, types.BuiltinFunctionType)):
        return _module_is_first_party(getattr(target, "__module__", None))
    # A callable instance: attribute it to its class.
    return _module_is_first_party(type(target).__module__)


def _log_failures(sender: type[Any] | None, results: Any) -> None:
    for receiver, response in results:
        if isinstance(response, Exception):
            # exc_info explicitly: the exception object is handed back rather
            # than re-raised, so there is no active exception to pick up.
            logger.error(
                "Extension-signal receiver failed: receiver=%s sender=%s",
                getattr(receiver, "__qualname__", repr(receiver)),
                getattr(sender, "__name__", repr(sender)),
                exc_info=response,
            )
