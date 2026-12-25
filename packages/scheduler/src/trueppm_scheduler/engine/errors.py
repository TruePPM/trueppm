"""Exceptions raised by the scheduler engine."""

from __future__ import annotations

from datetime import (
    date,
)

from trueppm_scheduler.models import (
    Task,
    _short_repr,
)

# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class SchedulerError(ValueError):
    """Common base class for every exception the scheduler engine raises.

    Subclasses :class:`ValueError` so existing ``except ValueError`` callers keep
    working, while giving consumers of the public ``trueppm-scheduler`` package a
    single type to catch (``except SchedulerError``) for any scheduler-originated
    failure. Introduced ahead of the 1.0 public-surface freeze: interposing a
    common base is backward compatible to add now (the concrete exceptions remain
    :class:`ValueError` subclasses) but would be a breaking change to add later.
    """


_CYCLE_MSG_MAX_IDS = 10


_CYCLE_MSG_ID_CHARS = 80


class CyclicDependencyError(SchedulerError):
    """Raised when the dependency graph contains a cycle.

    The offending cycle is provided so callers can surface it to users
    without parsing an exception message. ``cycle`` is the full, canonical
    path (first id repeated at the end); the message is a bounded, escaped
    rendering of it: each id is ``repr()``-formatted (control characters cannot
    forge log lines), ids longer than ``_CYCLE_MSG_ID_CHARS`` are cut, and
    only the first ``_CYCLE_MSG_MAX_IDS`` ids are listed, followed by
    ``… (+M more)``.
    """

    def __init__(self, cycle: list[str]) -> None:
        """Build the error from the offending cycle.

        Args:
            cycle: The full, canonical cycle path (first id repeated at the end).
                Kept verbatim on :attr:`cycle`; the message is a bounded, escaped
                rendering of it.
        """
        self.cycle = cycle
        shown = [_short_repr(c, _CYCLE_MSG_ID_CHARS) for c in cycle[:_CYCLE_MSG_MAX_IDS]]
        ids = " → ".join(shown)
        if len(cycle) > _CYCLE_MSG_MAX_IDS:
            ids += f" … (+{len(cycle) - _CYCLE_MSG_MAX_IDS} more)"
        super().__init__(f"Cyclic dependency detected: {ids}")


class SimulationCapExceeded(SchedulerError):
    """Raised when a Monte Carlo call exceeds a size cap.

    The causes: ``runs`` over ``max_runs``; more tasks than ``max_tasks``;
    ``return_samples=True`` with more than 50,000,000 ``runs x tasks`` cells; a
    ``runs x tasks`` product over the hard ceiling on sampled durations; a velocity
    team capacity that runs past the representable date range; the working-day
    indices over ``max_index_cells``; and, through the subclass
    :class:`SimulationTimeExceeded`, a passed ``deadline``.

    The message is user-facing and suitable for inclusion in an API response
    body without further processing.
    """


class SimulationTimeExceeded(SimulationCapExceeded):
    """Raised when a Monte Carlo run passes the caller's ``deadline``.

    A subclass of :class:`SimulationCapExceeded`, so a handler written for the
    size caps still catches it. The size caps bound cost indirectly; this bounds
    wall time directly, for the overruns the cell count does not capture, such as
    a slow host or a pathological calendar. The message is user-facing.
    """


class InvalidScheduleInput(SchedulerError):
    """Raised when a project's input is structurally valid but out of range.

    Covers the degenerate inputs that would otherwise fail late, with a long
    calendar scan or an uncaught ``OverflowError`` (a calendar with no working
    day, an absurd duration or lag), plus malformed ``children_map`` cycles.
    Subclasses :class:`SchedulerError` (and thus :class:`ValueError`) so existing
    ``except ValueError`` callers keep working; raised eagerly at the public entry
    points so a single hostile project can never tie up a worker. The message is
    user-facing.
    """


class UnknownTaskError(SchedulerError):
    """Raised when ``task_id`` names no task in the project.

    Also raised by :func:`~trueppm_scheduler.derive.derive_value` when the supplied
    ``result`` has no row for a task the derivation has to read.

    Subclasses :class:`SchedulerError` (which is itself
    a :class:`ValueError`) so a single ``except SchedulerError`` catches every
    scheduler-originated failure — including this one from the exported
    :func:`derive_value` — while existing ``except ValueError`` callers keep
    working. Reparented from a bare ``ValueError`` ahead of the 1.0 public-surface
    freeze: interposing the common base is backward compatible to add now but
    would be a breaking change to add later. The API maps it to a ``404``.
    """


def _result_date(row: Task, name: str) -> date:
    """``row.<name>`` from a supplied result, refusing a row that was never scheduled.

    Only a caller-built or partial ``result`` can hold ``None`` here:
    :func:`~trueppm_scheduler.engine.schedule` dates every row it returns.
    """
    value: date | None = getattr(row, name)
    if value is None:
        raise InvalidScheduleInput(
            f"Task {_short_repr(row.id)} has no {name} in the supplied result."
        )
    return value
