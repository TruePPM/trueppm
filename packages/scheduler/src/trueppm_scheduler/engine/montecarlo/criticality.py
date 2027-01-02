"""Which tasks are on the critical path of each simulated run (#4134).

A task is **critical in a run** when any slip of its work, or of its instant, moves that
run's project finish: its late start is its early start. The project finish is the only
ceiling. A deadline (``Task.planned_finish``, ADR-1763) is not one, because nothing else in
the simulation reads a deadline, so a task with negative float is critical here only if it
also drives the finish.

This is a backward pass over the run chunk the forward pass has just placed. It inverts
the forward pass's own link bounds, day table included, so a calendar-day lag that jumps a
weekend and a hop between two working weeks are read the way they were applied. Following
binding links backward instead would miss a real case: with such a lag, a task whose
successor still has a day of float can have none itself, because one day of its own slip
moves the successor by three.

Two coordinates are used, matching the forward pass:

* **Work** is a pair of late offsets in the task's own working-day space.
* An **instant** (a milestone, or a zero-base task in a run that drew no work) is a point
  on the calendar-day axis: its midnight's ordinal, less the deficit it lies before it.
"""

from __future__ import annotations

import copy
from collections.abc import Callable, Mapping, Sequence
from datetime import date, timedelta

import numpy as np

from trueppm_scheduler.engine.calendar_math import _is_complete
from trueppm_scheduler.engine.cpm import schedule
from trueppm_scheduler.engine.digraph import _DiGraph
from trueppm_scheduler.engine.milestones import _Instant, _milestone_link
from trueppm_scheduler.engine.montecarlo.index import _LAG_DELTA_OVERRUN
from trueppm_scheduler.engine.montecarlo.instants import _InstantColumns
from trueppm_scheduler.models import Dependency, DependencyType, Project, Task

# Late positions are sums and differences of continuous offsets, so one that is a whole
# number of days carries float noise. It is put back on the day, because which day a
# position falls in decides how a calendar-day lag reads it.
_WHOLE_EPS = 1e-6
# Slack at or below this many working days is none.
_CRITICAL_EPS = 1e-5
# Tasks between two calls of the caller's deadline check.
_CHECK_EVERY = 256
_BEYOND = np.iinfo(np.int64).max // 4

_NO_LAG = timedelta(0)


def _whole(x: np.ndarray) -> np.ndarray:
    """``x`` with every value within float noise of a whole number put on it."""
    nearest = np.rint(x)
    return np.where(np.abs(x - nearest) < _WHOLE_EPS, nearest, x)


def _next_day(wd: np.ndarray, ordinals: np.ndarray) -> np.ndarray:
    """First working day at or after each ordinal; the ordinal itself past the index end.

    Late positions are capped at the run's finish, so a value past the end never binds.
    """
    k = np.searchsorted(wd, ordinals, side="left")
    return np.where(k < len(wd), wd[np.minimum(k, len(wd) - 1)], ordinals)


def _start_point(wd: np.ndarray, start: np.ndarray) -> np.ndarray:
    """The point on the calendar-day axis of each start offset."""
    day = np.floor(start)
    slot = np.clip(day.astype(np.int64), 0, len(wd) - 1)
    return np.asarray(wd[slot] + (start - day), dtype=np.float64)


def _end_point(wd: np.ndarray, finish: np.ndarray) -> np.ndarray:
    """The point on the calendar-day axis of each exclusive finish offset."""
    day = np.maximum(np.ceil(finish), 1.0) - 1.0
    slot = np.clip(day.astype(np.int64), 0, len(wd) - 1)
    return np.asarray(wd[slot] + (finish - day), dtype=np.float64)


def _latest_finish_at(wd: np.ndarray, point: np.ndarray) -> np.ndarray:
    """The latest exclusive finish offset whose end is at or before each point."""
    day = np.ceil(point) - 1.0
    k = np.searchsorted(wd, day, side="left")
    works = (k < len(wd)) & (wd[np.minimum(k, len(wd) - 1)] == day)
    return np.asarray(k + np.where(works, point - day, 0.0), dtype=np.float64)


def _by_run(
    at_instant: np.ndarray | None, into_instant: np.ndarray, into_work: np.ndarray | None
) -> np.ndarray:
    """The bound of a link into a task that is an instant in some runs and work in others."""
    if at_instant is None or into_work is None:
        return into_instant
    return np.where(at_instant, into_instant, into_work)


class _LinkTable:
    """The forward bound of one ``(type, lag, calendars)`` key, tabulated to invert.

    ``bound[k]`` is the whole-day bound the link puts on the successor when the
    predecessor's anchor falls in day cell ``k``, and is non-decreasing. ``carries[k]``
    is whether a start bound keeps the anchor's fraction there, the landing test of
    :func:`~trueppm_scheduler.engine.montecarlo.index._lagged_constraint`.
    """

    __slots__ = ("bound", "carries")

    def __init__(
        self, dep: Dependency, delta: np.ndarray, wd_pred: np.ndarray, wd_succ: np.ndarray
    ) -> None:
        cells = np.arange(len(delta), dtype=np.int64)
        self.bound = np.where(delta == _LAG_DELTA_OVERRUN, _BEYOND, cells + delta)
        self.carries = np.zeros(len(delta), dtype=bool)
        if dep.dep_type is DependencyType.FS:
            slot, landing = self.bound[1:] - 1, wd_pred[:-1] + dep.lag.days
            self.carries[1:] = self._lands(slot, landing, wd_succ)
        elif dep.dep_type is DependencyType.SS:
            self.carries[:] = self._lands(self.bound, wd_pred + dep.lag.days, wd_succ)

    @staticmethod
    def _lands(slot: np.ndarray, landing: np.ndarray, wd_succ: np.ndarray) -> np.ndarray:
        inside = (slot >= 0) & (slot < len(wd_succ))
        return np.asarray(inside & (wd_succ[np.clip(slot, 0, len(wd_succ) - 1)] == landing))

    def _last_cell(self, day: np.ndarray) -> np.ndarray:
        return np.asarray(np.maximum(np.searchsorted(self.bound, day, side="right") - 1, 0))

    def _reached_cell(self, day: np.ndarray, own: np.ndarray) -> np.ndarray:
        """The cell a slip from ``own`` is in when it first meets a bound of ``day``."""
        return np.asarray(np.maximum(np.searchsorted(self.bound, day, side="left"), own))

    def latest_anchor(
        self,
        dep_type: DependencyType,
        late: np.ndarray,
        early: tuple[np.ndarray, np.ndarray, np.ndarray],
    ) -> np.ndarray:
        """How far the predecessor's anchor can slip before its bound passes ``late``.

        ``late`` is the successor's late start for FS/SS and its late finish for FF/SF.
        ``early`` is the predecessor's ``(start, finish)`` and whether that start is at the
        opening of a day. Such a start slips by whole days, as
        :func:`~trueppm_scheduler.schedule` counts float. Any other may sit anywhere in the
        last day whose whole-day bound is short of ``late``.

        An FF or SF bound carries the part of the day onto the day it lands on. When
        several of the predecessor's days land on one (a lag into days off, or two working
        weeks), the bound rises through each and drops back at the next, so a slip is
        stopped in the first of them it meets, not the last.
        """
        early_start, early_finish, whole_start = early
        if dep_type is DependencyType.FF:
            day = np.ceil(late)
            part = late - (day - 1.0)
            k = self._last_cell(day)
            met = self._reached_cell(day, np.ceil(early_finish).astype(np.int64))
            partial = (self.bound[k] == day) & (part < 1.0)
            return np.asarray(np.where(partial, met - 1.0 + part, k), dtype=np.float64)
        day = np.floor(late)
        part = late - day
        k = self._last_cell(day)
        if dep_type is DependencyType.FS:
            after = np.minimum(k + 1, len(self.bound) - 1)
            spills = (part > 0.0) & (self.bound[after] == day + 1) & self.carries[after]
            return np.asarray(np.where(spills, k + part, k), dtype=np.float64)
        exact = self.bound[k] == day
        if dep_type is DependencyType.SS:
            exact = exact & self.carries[k]
            stop = k + part
        else:
            met = self._reached_cell(day, np.floor(early_start).astype(np.int64))
            stop = np.where(whole_start & (part <= 0.0), k, met + part)
        latest: np.ndarray = np.where(exact, stop, np.where(whole_start, k, k + 1.0))
        return latest


def _latest_start_into_instant(
    dep: Dependency, wd: np.ndarray, late: np.ndarray, whole_start: np.ndarray
) -> np.ndarray:
    """Latest start offset of work whose SS or SF link into an instant stays by ``late``."""
    point = late - dep.lag.days
    day = np.floor(point)
    if dep.dep_type is DependencyType.SF and dep.lag <= _NO_LAG:
        # A whole start proposes the close of the working day before it, a start inside a
        # day its own point (``_mc_work_proposal``).
        k = np.searchsorted(wd, day - 1.0, side="right")
        opening = wd[np.minimum(k, len(wd) - 1)]
        return np.asarray(k + np.where(k < len(wd), np.maximum(point - opening, 0.0), 0.0))
    k = np.searchsorted(wd, day, side="right") - 1
    works = (k >= 0) & (wd[np.maximum(k, 0)] == day)
    latest: np.ndarray = np.where(works, k + (point - day), np.where(whole_start, k, k + 1.0))
    return latest


def _latest_instant_into_work(
    dep: Dependency, wd_own: np.ndarray, wd_succ: np.ndarray, late: tuple[np.ndarray, np.ndarray]
) -> np.ndarray:
    """Latest point of an instant whose link into work holds its ``(late start, late finish)``."""
    late_start, late_finish = late
    if dep.dep_type in (DependencyType.FS, DependencyType.SS):
        return _start_point(wd_succ, late_start) - dep.lag.days
    if dep.lag > _NO_LAG:
        return _end_point(wd_succ, late_finish) - dep.lag.days
    # The anchor is read back to the successor's last working day, so every midnight up to
    # the next one it works is the same anchor (``_milestone_latest``).
    day = np.maximum(np.ceil(late_finish), 1.0) - 1.0
    ordinal = wd_succ[np.clip(day.astype(np.int64), 0, len(wd_succ) - 1)]
    latest = _next_day(wd_succ, ordinal - dep.lag.days + 1)
    if dep.dep_type is DependencyType.SF:
        latest = _next_day(wd_own, latest)
    return np.asarray(latest - (1.0 - (late_finish - day)), dtype=np.float64)


def _latest_instant_into_instant(
    dep: Dependency, wd_own: np.ndarray, late: np.ndarray
) -> np.ndarray:
    """Latest point of an instant whose link into another instant stays by ``late``."""
    point = late - dep.lag.days
    if dep.dep_type is DependencyType.SF and dep.lag <= _NO_LAG:
        return np.where(point == np.floor(point), _next_day(wd_own, point), point)
    return np.asarray(point, dtype=np.float64)


_Late = tuple["tuple[np.ndarray, np.ndarray] | None", "np.ndarray | None", "np.ndarray | None"]
"""``(work (late start, late finish), instant's late point, runs that are the instant)``."""


class _CriticalityCollector:
    """Per-run critical-path membership of every task over the leading ``rows`` runs.

    ``matrix`` is ``rows x n_tasks`` **booleans**, one byte a cell, and ``rows`` is at most
    ``MC_SENSITIVITY_SUBSAMPLE``. The late positions behind it are not a matrix: each task's
    are dropped once its last predecessor has read them, so only the frontier of the
    network is held, for one forward chunk at a time (#3824).
    """

    def __init__(
        self,
        rows: int,
        topo_order: list[str],
        g: _DiGraph,
        task_map: Mapping[str, Task],
        wd_ord_of_col: Sequence[np.ndarray],
        edge_lag_delta: Mapping[tuple[str, str], np.ndarray | None],
        fixed_edges: Mapping[tuple[str, str], object],
        milestone_ids: frozenset[str],
        completed_dates: Mapping[str, tuple[date, date]],
        completed_instants: Mapping[str, _Instant],
        check: Callable[[], None] = lambda: None,
    ) -> None:
        self.rows = rows
        self.matrix = np.zeros((rows, len(topo_order)), dtype=bool)
        #: Filled by the forward pass with the chunk's link instants (``instants_out``).
        self.instants: list[_InstantColumns] = []
        self._topo = topo_order
        self._idx = {tid: col for col, tid in enumerate(topo_order)}
        self._g = g
        self._live = {tid for tid in topo_order if not _is_complete(task_map[tid])}
        self._wd = wd_ord_of_col
        self._delta = edge_lag_delta
        self._fixed = fixed_edges
        self._milestones = milestone_ids
        self._check = check
        self._tables: dict[tuple[DependencyType, timedelta, int, int], _LinkTable] = {}
        # Completed work bounds the finish from its recorded dates, which the offset
        # columns cannot hold when they are not working days.
        self._closed_point = max(
            (
                finish.toordinal()
                + (0.0 if _closed_at_day_start(completed_instants.get(tid), finish) else 1.0)
                for tid, (_start, finish) in completed_dates.items()
            ),
            default=-np.inf,
        )

    def add(
        self,
        lo: int,
        es_mat: np.ndarray,
        ef_mat: np.ndarray,
        instant_runs: Mapping[str, np.ndarray],
        verbatim: Mapping[int, tuple[np.ndarray, int, bool, bool]],
    ) -> None:
        """Mark the critical tasks of the runs from ``lo`` the forward pass just placed."""
        instants = self.instants.pop()
        rows = min(self.rows - lo, es_mat.shape[0])
        if rows <= 0:
            return
        es, ef = es_mat[:rows], ef_mat[:rows]
        flags = {tid: runs[:rows] for tid, runs in instant_runs.items()}
        finish = self._finish_point(es, ef, flags, verbatim, rows)
        caps: dict[int, np.ndarray] = {}
        waiting = {
            tid: sum(1 for p in self._g.predecessors(tid) if p in self._live)
            for tid in self._topo
            if tid in self._live
        }
        late: dict[str, _Late] = {}
        for done, tid in enumerate(reversed(self._topo)):
            if done % _CHECK_EVERY == 0:
                self._check()
            if tid not in self._live:
                continue
            col = self._idx[tid]
            wd = self._wd[col]
            if id(wd) not in caps:
                caps[id(wd)] = _whole(_latest_finish_at(wd, finish))
            links = [
                (self._idx[s], self._g[tid][s]["dep"], self._delta.get((tid, s)), late[s])
                for s in self._g.successors(tid)
                if s in self._live and (tid, s) not in self._fixed
            ]
            work = point = None
            at_instant = None if tid in self._milestones else flags.get(tid)
            critical = np.zeros(rows, dtype=bool)
            if tid not in self._milestones:
                work, critical = self._work(col, es[:, col], ef[:, col], caps[id(wd)], links)
            if tid in self._milestones or at_instant is not None:
                own = instants.ordinal_of(col)[:rows] - instants.deficit_of(col)[:rows]
                point, instant_critical = self._instant(col, es[:, col], own, finish, links)
                critical = (
                    instant_critical
                    if at_instant is None
                    else np.where(at_instant, instant_critical, critical)
                )
            self.matrix[lo : lo + rows, col] = critical
            if waiting[tid]:
                late[tid] = (work, point, at_instant)
            for s in self._g.successors(tid):
                if s in self._live:
                    waiting[s] -= 1
                    if not waiting[s]:
                        del late[s]

    def _finish_point(
        self,
        es: np.ndarray,
        ef: np.ndarray,
        flags: Mapping[str, np.ndarray],
        verbatim: Mapping[int, tuple[np.ndarray, int, bool, bool]],
        rows: int,
    ) -> np.ndarray:
        """Each run's finish as a point on the calendar-day axis.

        The latest end of any work, or the instant of a milestone: the opening of the day
        it is shown on when it reads as the start of a day, the close of it otherwise.
        """
        finish = np.full(rows, self._closed_point, dtype=np.float64)
        # Offsets of one calendar compare directly, so work needs one conversion each.
        latest: dict[int, tuple[np.ndarray, np.ndarray]] = {}
        for col, tid in enumerate(self._topo):
            if tid not in self._live:
                continue
            wd = self._wd[col]
            is_instant = np.ones(rows, dtype=bool) if tid in self._milestones else flags.get(tid)
            if is_instant is None:
                if id(wd) not in latest:
                    latest[id(wd)] = (wd, np.zeros(rows, dtype=np.float64))
                np.maximum(latest[id(wd)][1], ef[:, col], out=latest[id(wd)][1])
                continue
            position = _whole(es[:, col])
            opens = is_instant & (ef[:, col] - es[:, col] > 0.5)
            ends = np.where(is_instant, position, _whole(ef[:, col]))
            end = np.where(opens, _start_point(wd, position), _end_point(wd, ends))
            shown = verbatim.get(col)
            if shown is not None and shown[2]:
                # Shown on its recorded non-working start, a day the offsets cannot hold.
                end = np.where(is_instant, float(shown[1]), end)
            np.maximum(finish, end, out=finish)
        for wd, offsets in latest.values():
            np.maximum(finish, _end_point(wd, _whole(offsets)), out=finish)
        return _whole(finish)

    def _table(self, dep: Dependency, delta: np.ndarray, col: int, succ: int) -> _LinkTable:
        wd_pred, wd_succ = self._wd[col], self._wd[succ]
        key = (dep.dep_type, dep.lag, id(wd_pred), id(wd_succ))
        if key not in self._tables:
            self._tables[key] = _LinkTable(dep, delta, wd_pred, wd_succ)
        return self._tables[key]

    def _work(
        self,
        col: int,
        early_start: np.ndarray,
        early_finish: np.ndarray,
        cap: np.ndarray,
        links: list[tuple[int, Dependency, np.ndarray | None, _Late]],
    ) -> tuple[tuple[np.ndarray, np.ndarray], np.ndarray]:
        """Late ``(start, finish)`` of one task's work in every run, and where it is critical."""
        duration = early_finish - early_start
        at = _whole(early_start)
        whole_start = at == np.floor(at)
        early = (at, _whole(early_finish), whole_start)
        finish = cap
        start: np.ndarray | None = None
        for succ, dep, delta, (work, point, at_instant) in links:
            from_finish = dep.dep_type in (DependencyType.FS, DependencyType.FF)
            bound: np.ndarray | None = None
            if work is not None:
                target = work[0 if dep.dep_type in (DependencyType.FS, DependencyType.SS) else 1]
                bound = (
                    target
                    if delta is None
                    else self._table(dep, delta, col, succ).latest_anchor(
                        dep.dep_type, target, early
                    )
                )
            if point is not None:
                into = (
                    _latest_finish_at(self._wd[col], point - dep.lag.days)
                    if from_finish
                    else _latest_start_into_instant(dep, self._wd[col], point, whole_start)
                )
                bound = _by_run(at_instant, into, bound)
            assert bound is not None
            if from_finish:
                finish = np.minimum(finish, bound)
            else:
                start = bound if start is None else np.minimum(start, bound)
        late_start = finish - duration
        if start is not None:
            late_start = np.minimum(late_start, start)
        critical = late_start - early_start <= _CRITICAL_EPS
        # Never before the early window: the floor the deterministic pass applies (#3963).
        late_finish = np.minimum(finish, late_start + duration)
        return (
            _whole(np.maximum(late_start, early_start)),
            _whole(np.maximum(late_finish, early_finish)),
        ), critical

    def _instant(
        self,
        col: int,
        early_position: np.ndarray,
        link_point: np.ndarray,
        cap: np.ndarray,
        links: list[tuple[int, Dependency, np.ndarray | None, _Late]],
    ) -> tuple[np.ndarray, np.ndarray]:
        """Late point of one instant in every run, and where it is critical.

        Floored at ``link_point``, the instant its successors measure from (#4225). Its
        slack is counted in working time from the position it is shown at.
        """
        wd = self._wd[col]
        late = cap
        for succ, dep, _delta, (work, point, at_instant) in links:
            bound: np.ndarray | None = None
            if work is not None:
                bound = _latest_instant_into_work(dep, wd, self._wd[succ], work)
            if point is not None:
                into = _latest_instant_into_instant(_milestone_link(dep), wd, point)
                bound = _by_run(at_instant, into, bound)
            assert bound is not None
            late = np.minimum(late, bound)
        late = _whole(np.maximum(late, link_point))
        return late, _latest_finish_at(wd, late) - early_position <= _CRITICAL_EPS

    def index(self) -> dict[str, float]:
        """Share of the runs each live task is critical in, in topological order."""
        share = np.count_nonzero(self.matrix, axis=0) / self.rows
        return {tid: float(share[col]) for col, tid in enumerate(self._topo) if tid in self._live}


def _closed_at_day_start(instant: _Instant | None, finish: date) -> bool:
    """Whether a completed task is a milestone shown at the start of its recorded day (#4601)."""
    return instant is not None and instant[1] and instant[0] <= finish


def _single_outcome_criticality(
    project: Project,
    topo_order: list[str],
    task_map: Mapping[str, Task],
    column: Callable[[int], np.ndarray],
) -> dict[str, float] | None:
    """``is_critical`` as 0 or 1 when every run is the plan itself, else ``None``.

    With no sampled duration that differs from the plan there is one outcome, and
    :func:`~trueppm_scheduler.schedule` has already defined which tasks are critical in
    it, reading rules for milestones shown on a day edge included. So it is asked, with
    the deadlines removed, rather than reproduced. ``column`` gives a task's sampled
    durations; the first task that varies ends the check.
    """
    live = [(col, tid) for col, tid in enumerate(topo_order) if not _is_complete(task_map[tid])]
    for col, tid in live:
        task = task_map[tid]
        planned = 0 if task.zero_remaining else task.duration.days
        if not (column(col) == planned).all():
            return None
    plan = copy.copy(project)
    plan.tasks = []
    for task in project.tasks:
        undated = copy.copy(task)
        undated.planned_finish = None
        plan.tasks.append(undated)
    critical = set(schedule(plan).critical_path)
    return {tid: float(tid in critical) for _col, tid in live}
