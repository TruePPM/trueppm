"""Monte Carlo percentiles and the public :func:`monte_carlo` entry point."""

from __future__ import annotations

import functools
import math
import time
from collections.abc import (
    Callable,
    Sequence,
)
from datetime import (
    date,
    timedelta,
)

import numpy as np

from trueppm_scheduler.engine.calendar_math import (
    _is_complete,
    _next_working_day,
    _nth_working_day,
    _prev_working_day,
    _safe_offset,
)
from trueppm_scheduler.engine.cpm import (
    _require_project,
)
from trueppm_scheduler.engine.digraph import (
    _GraphHasCycle,
    _topological_order,
)
from trueppm_scheduler.engine.errors import (
    InvalidScheduleInput,
    SimulationCapExceeded,
    SimulationTimeExceeded,
)
from trueppm_scheduler.engine.graph import (
    _build_graph,
    _raise_cycle_error,
    _resolve_task_calendars,
)
from trueppm_scheduler.engine.limits import (
    MAX_INDEX_CELLS,
    MAX_LAG_DELTA_CELLS,
    MC_SENSITIVITY_CAP,
    MC_SENSITIVITY_SUBSAMPLE,
)
from trueppm_scheduler.engine.milestones import (
    _ONE_DAY,
)
from trueppm_scheduler.engine.montecarlo.capacity import (
    _CAPACITY_BLOCK_RUNS,
    _VelocityCapacity,
)
from trueppm_scheduler.engine.montecarlo.cost import (
    CostModel,
    _cost_collector,
    _cost_result,
    _CostCollector,
    _validate_cost,
)
from trueppm_scheduler.engine.montecarlo.forward import (
    _completed_edge_constraints,
    _index_offset,
    _mc_forward_pass,
    _mc_milestone_floors,
    _mc_progress_state,
    _mc_verbatim_actuals,
    _McIndex,
    _VerbatimChunk,
)
from trueppm_scheduler.engine.montecarlo.index import (
    _MC_DAY_EPS,
    _build_lag_delta_table,
    _count_working_days,
    _finish_day_key,
    _mc_horizon,
    _mc_index_size,
    _mc_pre_start_pad_days,
    _raise_mc_index_overrun,
)
from trueppm_scheduler.engine.montecarlo.samples import (
    _sample_collector,
    _SampleCollector,
)
from trueppm_scheduler.engine.montecarlo.sampling import (
    _MAX_SAMPLE_CELLS,
    _VELOCITY_CHUNK_CELLS,
    _build_working_day_index,
    _draw_velocity_capacity_seeds,
    _duration_sensitivity,
    _OffsetLookup,
    _sample_duration_matrix,
    _SampledDurations,
    _validate_monte_carlo_args,
    _velocity_capacity_horizon,
    _velocity_fallback_reasons,
    _velocity_points,
    _WorkingDayIndex,
)
from trueppm_scheduler.engine.montecarlo.targets import (
    _TargetCollector,
    _validate_targets,
)
from trueppm_scheduler.engine.results import (
    MonteCarloResult,
)
from trueppm_scheduler.engine.summary import (
    _leaf_project,
)
from trueppm_scheduler.engine.validate import (
    _validate_project,
    _velocity_observations,
)
from trueppm_scheduler.models import (
    Calendar,
    DateRange,
    Project,
    _short_repr,
)

# Cells per row block when gathering a calendar's columns onto the reference ruler.
_MC_REFERENCE_BLOCK_CELLS = 65_536

# Cells (runs x tasks) per forward-pass chunk (#3824). The forward pass kept five
# runs x tasks matrices live (ES, EF and the instant deficit in float64, the instant
# ordinal in int32, its display flag in bool: 29 bytes a cell) plus a working-time
# copy, so running it over every run at once peaked at ~2.1 GB (2,088 MB) for 50k tasks x
# 1,000 runs. Each run is an independent row of that pass, so it runs over row
# chunks instead and keeps only each run's finish. The forward pass walks the tasks
# in a Python loop that issues ~10 small numpy calls per task per chunk, so its cost
# is (chunks x tasks) of fixed call overhead and shrinking a chunk buys memory at the
# price of time (#4955; profiled at 50,000 x 1,000, 650,000 `_mc_edge_constraints`
# calls at 4M cells). Measured on the mixed ~2 edges/task network at 50,000 tasks x
# 1,000 runs: 4M cells 6.5 s / 790 MB RSS, 8M 5.9 s / 918 MB, 16M 5.3 s / 1,142 MB,
# unchunked 4.9 s / 2,088 MB. 8M cells (~232 MB of forward matrices, 7 chunks at that
# size) recovers about 0.6 s for ~130 MB; going further buys memory back faster than
# it buys time. 10,000 tasks x 1,000 runs was never slower (2 chunks). A project of up
# to 800 tasks still runs 10,000 runs in one chunk, so the common case pays no
# per-chunk loop overhead at all. Those figures predate :class:`_InstantColumns`: the
# instant ordinal, display flag and deficit are now held for milestone and zero-base
# columns only, so a cell is 16 bytes plus 13 per instant column, and the same 8M-cell
# chunk holds ~128 MB of ES/EF (50,000 x 1,000 replayed: ~590 MB -> ~475 MB RSS).
_MC_FORWARD_CHUNK_CELLS = 8_000_000

# Cells (runs x tasks) above which the sampled-duration matrix is replayed a row block
# at a time instead of held (#3824, :class:`_SampledDurations`). Replaying draws every
# varying column three times instead of once, and the draws are most of the sampler's
# cost: at 10,000 PERT tasks x 1,000 runs replaying took 1.03 s to 1.53 s to save the
# 80 MB matrix. 32M cells (a 256 MB matrix, four forward chunks) is where the matrix
# outgrows the forward chunk's own footprint and saving it is worth that time;
# measured at 50,000 tasks x 1,000 runs, peak RSS 893 MB -> 589 MB, 6.2 s -> 9.3 s.
# Every project the API's default caps admit (5,000 tasks x 1,000 runs) stays below it.
_MC_SAMPLED_MATRIX_CELLS = 32_000_000

# Largest ``runs x tasks`` for ``return_samples=True`` (#4166): the two returned
# float32/int32 matrices are 8 bytes a cell, 400 MB at this size, held whole on top of
# the run itself, so chunking cannot bound them.
_MC_MAX_RETURNED_SAMPLE_CELLS = 50_000_000

# With a ``deadline``, the forward pass is split into about this many chunks of
# ``ceil(runs / 8)`` runs each (#4496): exactly eight from about 50 runs up, fewer for
# small run counts (9 runs make 5 chunks), and one run per chunk below 8 runs. The
# deadline is checked between chunks only, and the cell budget above exceeds the API's
# ``MC_CELL_CAP`` (2.5M), so without this an API run would be one chunk and an overrun
# in the pass -- the costliest phase -- would run to the end before the next check.
# Eight bounds the overshoot to about an eighth of the pass. It is not free: each
# chunk loops over every column in Python, and on API-cap-sized projects the pass
# measured about 2x slower (2,500 tasks x 1,000 runs: 0.35-0.38 s -> 0.58-0.65 s;
# 5,000 x 500: 0.45-0.49 s -> 0.89-0.94 s), still far inside the 15 s API default. A
# what-if pays it twice. Chunking is exact, so the result does not change.
_MC_DEADLINE_MIN_CHUNKS = 8


def _mc_forward_chunk_rows(runs: int, n_tasks: int, *, interruptible: bool = False) -> int:
    """Runs per forward-pass chunk: a cell budget's worth.

    Chunking is exact, not an approximation: every row of the forward pass is one run,
    computed from that run's sampled durations alone, and the durations are sampled
    for every run before the pass starts, so the seeded RNG stream is consumed in the
    same order whatever the chunk size. The one place the result reads *across* runs
    is a milestone or zero-base task on a non-working ``actual_start``, which is shown
    on that day only when every run shows it there. The pass leaves that column
    undecided and :func:`_mc_chunked_finishes` reads it once every chunk has run
    (#5269), so such a project is chunked like any other.

    ``interruptible`` (a deadline is set) further caps a chunk at
    ``ceil(runs / _MC_DEADLINE_MIN_CHUNKS)`` rows, so the deadline is checked inside
    the pass and not only around it.
    """
    rows = max(1, min(runs, _MC_FORWARD_CHUNK_CELLS // max(1, n_tasks)))
    if interruptible:
        rows = min(rows, max(1, -(-runs // _MC_DEADLINE_MIN_CHUNKS)))
    return rows


def _check_return_samples(return_samples: object, runs: int, n_tasks: int) -> None:
    """Reject a non-bool flag, and a ``True`` call whose matrices would be too large."""
    if not isinstance(return_samples, bool):
        raise InvalidScheduleInput(
            f"return_samples must be a bool, got {_short_repr(return_samples)}."
        )
    if return_samples and runs * n_tasks > _MC_MAX_RETURNED_SAMPLE_CELLS:
        raise SimulationCapExceeded(
            f"return_samples=True would exceed {_MC_MAX_RETURNED_SAMPLE_CELLS:,} cells: "
            f"{runs:,} runs x {n_tasks:,} tasks. Reduce runs or drop return_samples."
        )


_ForwardChunk = tuple[np.ndarray, np.ndarray, dict[str, np.ndarray], dict[int, _VerbatimChunk]]
"""``(es_mat, ef_mat, instant_runs, verbatim)`` of one row chunk of the forward pass."""


def _forward_chunks(
    forward_pass: Callable[..., tuple[np.ndarray, np.ndarray, dict[str, np.ndarray]]],
    velocity: _VelocityCapacity | None,
) -> Callable[[int, int, np.ndarray], _ForwardChunk]:
    """``forward(lo, hi, block)``: the forward pass over runs ``[lo, hi)``, durations ``block``.

    ``forward_pass`` is :func:`_mc_forward_pass` with its run-invariant arguments
    bound. Each chunk gets its own ``verbatim`` record of the columns shown on a
    non-working actual, returned beside the matrices (#5269).
    """

    def forward(lo: int, hi: int, block: np.ndarray) -> _ForwardChunk:
        verbatim: dict[int, _VerbatimChunk] = {}
        es_mat, ef_mat, instant_runs = forward_pass(
            runs=hi - lo,
            dur_matrix=block,
            velocity=None if velocity is None else velocity.rows(lo, hi),
            verbatim=verbatim,
        )
        return es_mat, ef_mat, instant_runs, verbatim

    return forward


def _apply_verbatim_days(
    decided: dict[int, int],
    samples: _SampleCollector | None,
    targets: _TargetCollector | None,
) -> None:
    """Hand the columns shown on their non-working actual day to both collectors (#5269).

    The working-day index cannot hold that date, so each reader applies it, and only
    once every chunk has run is it known which columns are shown there.
    """
    if samples is not None:
        samples.apply_verbatim(decided)
    if targets is not None:
        targets.note_verbatim(decided)


def _replayed_chunks(
    durations: _SampledDurations,
    forward: Callable[[int, int, np.ndarray], _ForwardChunk],
    collector: _SampleCollector | None = None,
    pricer: _CostCollector | None = None,
) -> Callable[[int, int], _ForwardChunk]:
    """``forward(lo, hi, block)`` over runs ``[lo, hi)`` of ``durations``, one block at a time.

    The forward pass writes velocity tasks' realized durations into ``block``
    (ADR-1412); :meth:`_SampledDurations.keep_written` keeps them for the tornado
    when the block is a replayed copy rather than a view of the held matrix.
    """

    def chunk(lo: int, hi: int) -> _ForwardChunk:
        block = durations.rows(lo, hi)
        out = forward(lo, hi, block)
        durations.keep_written(lo, block)
        if pricer is not None:  # after forward: claimed velocity work is written then (#4809)
            pricer.add(lo, block)
        if collector is not None:
            collector.add(lo, block, out[1], out[3])
        return out

    return chunk


# Kept as the per-column reference oracle for _to_reference_columns_inplace; the parity
# test in test_mc_reference_conversion.py compares the two. Not called in production.
def _to_reference_offset(ef: np.ndarray, wd_ord_own: np.ndarray, ref_ord: np.ndarray) -> np.ndarray:
    """Re-express exclusive-EF offsets from one calendar's space in the reference space.

    Working-day offsets are only comparable within the calendar that produced
    them: offset 20 on a Mon-Fri week and offset 20 on a seven-day week are
    different dates. Taking ``max`` across tasks on mixed calendars therefore has
    to happen against a shared ruler, and the finish *date* is the only thing the
    spaces agree on.

    That ruler cannot be the project calendar. A task on a seven-day week can
    finish on a Sunday, which has no offset at all in a Mon-Fri space — mapping
    into it would silently report the previous Friday. The reference is instead the
    **union** of every calendar's working days (see :func:`_build_reference_index`),
    so every reachable finish date has an offset and the conversion is lossless.

    The fractional part of the offset is carried through untouched: sampled PERT
    durations are continuous, and dropping the fraction would quantise the
    distribution the percentiles interpolate over. It is carried relative to the
    day the finish falls in (:func:`_finish_day_key`, #4697), so the converted
    offset falls in the same date's day on the reference ruler.
    """
    k = _finish_day_key(ef)
    ki = k.astype(np.int64)
    # An exclusive EF past the index end is an undersized index; refuse it rather
    # than clamp it onto the last indexed day (#4429).
    if ki.size and int(ki.max()) > len(wd_ord_own):
        _raise_mc_index_overrun()
    ki = np.maximum(ki, 0)
    # Inclusive last working day of the task, mirroring _offset_to_date's key - 1.
    own_ord = wd_ord_own[np.clip(ki - 1, 0, len(wd_ord_own) - 1)]
    # side="right" counts the reference working days at or before that date, which
    # IS the exclusive-EF offset in the reference space.
    ref = np.searchsorted(ref_ord, own_ord, side="right").astype(np.float64) + (ef - k)
    # A zero offset is a degenerate pin (a completed zero-duration milestone at the
    # project start); it has no "previous working day" to map through, and the
    # generic path would round it up to 1. Keep it where it is.
    return np.where(k <= 0, ef, ref)


def _to_reference_columns_inplace(
    mats: tuple[np.ndarray, np.ndarray | None],
    cols: np.ndarray,
    wd_ord_own: np.ndarray,
    ref_ord: np.ndarray,
) -> None:
    """Apply :func:`_to_reference_offset` to ``cols`` of each matrix, in place (#4710).

    The conversion is a fixed function of the calendar, so the reference offset of
    every own-calendar working day is tabulated once (``table``) and each cell is a
    gather from it, rather than a ``searchsorted`` per cell. The arithmetic matches
    :func:`_to_reference_offset` step for step, so the result is bit-identical.
    Rows are processed in blocks so the gather temporaries stay a bounded size
    instead of a second copy of the column group.
    """
    table = np.searchsorted(ref_ord, wd_ord_own, side="right").astype(np.float64)
    last = len(wd_ord_own) - 1
    step = max(1, _MC_REFERENCE_BLOCK_CELLS // max(1, len(cols)))
    for mat in mats:
        if mat is None:
            continue
        for r0 in range(0, mat.shape[0], step):
            rows = slice(r0, r0 + step)
            ef = mat[rows][:, cols]
            k = _finish_day_key(ef)
            ki = k.astype(np.int64)
            if ki.size and int(ki.max()) > len(wd_ord_own):
                _raise_mc_index_overrun()
            ki = np.maximum(ki, 0)
            ref = table[np.clip(ki - 1, 0, last)] + (ef - k)
            mat[rows, cols] = np.where(k <= 0, ef, ref)


def _build_reference_index(
    wd_ord_by_cal: dict[int, np.ndarray],
) -> tuple[np.ndarray, _WorkingDayIndex]:
    """Union every calendar's working days into one ruler for the project maximum.

    A day is a reference working day iff *some* task's calendar treats it as one,
    which is the opposite of :meth:`Calendar.compose` (that unions non-working
    time, for overlaying constraints onto one resource). Here the requirement is
    representability, not constraint: every date any task can finish on must have
    an offset, or converting into the space would move the date.
    """
    # A presence mask over the calendar-day range instead of ``np.unique`` on the
    # concatenation: that sorted a (calendars x index_size) copy, which peaked at
    # ~70 MB for 8 calendars at the maximum span (#4692). The result is the same
    # sorted unique ordinal array.
    arrays = list(wd_ord_by_cal.values())
    lo = min(int(a[0]) for a in arrays)
    hi = max(int(a[-1]) for a in arrays)
    present = np.zeros(hi - lo + 1, dtype=bool)
    for a in arrays:
        present[a - lo] = True
    ref_ord = np.flatnonzero(present).astype(np.int64) + lo
    return ref_ord, _WorkingDayIndex(ref_ord)


def _offset_to_date(
    offset: float, wd_index: Sequence[date], completed_finish_floor: date | None
) -> date:
    """Map a working-day completion offset back to a calendar date.

    An offset past the final index entry raises rather than clamping to it (#4429):
    the index is sized to hold every reachable offset, and a clamp there reported an
    undersized index as a plausible, silently early finish date.

    ``completed_finish_floor`` is the latest verbatim ``early_finish`` across the
    project's completed tasks, which ``schedule()`` keeps unsnapped even on a
    non-working day (ADR-0136 "actuals are truth"). ``schedule().project_finish`` is
    a ``max`` over *every* task's early finish, so the project can never finish
    before that date — flooring here reproduces it exactly, and the working-day
    index (which can only return a working day) cannot (#1929/#1830).

    This replaces the earlier per-offset override map, which keyed the verbatim date
    by its rounded exclusive-EF offset: a *live* task whose completion offset rounded
    to the same key would then be reported on the completed task's weekend date. A
    floor has no such collision — it is a property of the project, not of whichever
    task happened to land on an offset (#2461).
    """
    # EF offsets are exclusive (EF=5 means working days 0..4). Subtract 1 to get the
    # last working day of the task, matching CPM's inclusive EF. A fractional offset
    # is shown on the day it falls in, the ceiling, never the nearest day (#4697):
    # work ending 0.3 into a day has not finished by the day before.
    return _day_to_date(math.ceil(offset - _MC_DAY_EPS) - 1, wd_index, completed_finish_floor)


def _day_to_date(idx: int, wd_index: Sequence[date], completed_finish_floor: date | None) -> date:
    """:func:`_offset_to_date` from the zero-based index of the day the offset falls in."""
    if idx > len(wd_index) - 1:
        _raise_mc_index_overrun()
    if idx < 0 and completed_finish_floor is not None:
        # No column finished inside the index: every task is completed work that
        # ended before its origin (#4430), so the finish is the floor's verbatim date.
        return completed_finish_floor
    idx = max(0, idx)
    resolved = wd_index[idx]
    if completed_finish_floor is not None and completed_finish_floor > resolved:
        return completed_finish_floor
    return resolved


def _mc_distribution(
    offsets: np.ndarray, wd_index: Sequence[date], completed_finish_floor: date | None
) -> list[date]:
    """Every run's shown finish day, sorted: :func:`_offset_to_date` of each offset (#5021).

    A finish distribution spans tens of distinct days however many runs there are,
    so each run's offset is reduced to the day it falls in (:func:`_finish_day_key`,
    the same ceiling :func:`_offset_to_date` takes), the distinct days are counted
    with ``np.unique`` (which returns them sorted) and each is converted to a date
    once. The list then repeats one ``date`` object per run of that day instead of
    boxing a new one and sorting ``runs`` of them in Python, which cost about 1.5
    microseconds and ~145 bytes a run and could not be interrupted by a deadline.
    The mapping from offset to date is non-decreasing, so the result is exactly the
    sorted per-run conversion.
    """
    days, counts = np.unique(_finish_day_key(offsets), return_counts=True)
    out: list[date] = []
    for day, count in zip(days.tolist(), counts.tolist(), strict=True):
        out.extend([_day_to_date(int(day) - 1, wd_index, completed_finish_floor)] * count)
    return out


def _validate_deadline(deadline: object) -> float | None:
    """``deadline`` is ``None`` or a finite :func:`time.monotonic` timestamp (#4496)."""
    if deadline is None:
        return None
    if (
        isinstance(deadline, bool)
        or not isinstance(deadline, (int, float))
        or not math.isfinite(deadline)
    ):
        raise InvalidScheduleInput(
            f"deadline must be a finite time.monotonic() timestamp or None (got {deadline!r:.40})."
        )
    return float(deadline)


def _check_deadline(deadline: float | None) -> None:
    """Raise :class:`SimulationTimeExceeded` once ``time.monotonic()`` passes ``deadline``.

    The simulation is vectorized, so it cannot stop mid-array: it checks at phase
    boundaries (before and after sampling, before each forward-pass chunk, before the
    distribution build and before the tornado). With a deadline the pass runs in
    about ``_MC_DEADLINE_MIN_CHUNKS`` chunks of ``ceil(runs / 8)`` runs each (fewer
    for small run counts), a project with a milestone or zero-base task on a
    non-working ``actual_start`` included (#5269).
    A deadline is therefore a bound to within one phase or chunk, not to the
    millisecond. A call already past its deadline raises before it samples anything.
    """
    if deadline is not None and time.monotonic() >= deadline:
        raise SimulationTimeExceeded(
            "Monte Carlo simulation exceeded its time budget and was stopped. "
            "Reduce the number of runs, or simplify the project's calendars."
        )


def _mc_chunked_finishes(
    forward_chunk: Callable[[int, int], _ForwardChunk],
    runs: int,
    chunk_rows: int,
    task_idx: dict[str, int],
    instants: tuple[list[int], dict[int, float]],
    reference: tuple[np.ndarray | None, list[tuple[int, np.ndarray]], dict[int, np.ndarray]],
    deadline: float | None = None,
    on_chunk: Callable[[int, int, np.ndarray, np.ndarray], None] | None = None,
) -> tuple[np.ndarray, np.ndarray, date | None, dict[int, int]]:
    """Each run's shown finish offset and working-time finish, one row chunk at a time (#3824).

    ``forward_chunk(lo, hi)`` is the forward pass over runs ``[lo, hi)``. Only each
    run's two finishes survive a chunk: its ES/EF matrices are dropped once the
    per-run maxima are taken, so peak memory is O(chunk x tasks) on top of the sampled
    durations rather than O(runs x tasks) six times over. ``instants`` is the live
    milestone columns and the closed start-of-day milestone positions; ``reference``
    the union ruler, each calendar's column group and the calendars' ordinals, with a
    ``None`` ruler for a single-calendar project. ``deadline`` is checked before
    each chunk (#4496), so an overrun stops at the next chunk boundary.

    A milestone or zero-base column on a non-working ``actual_start`` is shown on
    that day only when every run shows it there (:data:`_VerbatimChunk`), which no
    chunk can see alone (#5269). Its contribution to the per-run maximum is deferred
    instead: each chunk keeps, per run, the maximum over every *other* column and
    both readings of each such column -- the next working day (the EF the pass
    wrote) and the working day before the actual (its working-time finish, the same
    value). Once the last chunk has run, each column's flags are combined, one
    reading is chosen and the maximum is completed. ``max`` is exact, so the result
    is the one a single chunk gives, byte for byte. Subtracting a day from the
    finished maximum would not be: lowering one column can change which column
    holds a run's maximum. The extra memory is ``runs x (2k + 1)`` float64 for ``k``
    such columns, and none for a project without them.

    ``on_chunk(lo, hi, ef_ref, wt_ref)`` (#4135), when given, sees each chunk's
    shown-day and working-time matrices on the reference ruler before the chunk is
    dropped, with such a column still at its next-working-day reading; the caller
    corrects it from the returned decision.

    Returns ``(shown_offsets, completion_offsets, milestone_finish_floor, decided)``,
    ``decided`` mapping each column shown on its non-working actual to that day's
    ordinal.
    """
    milestone_cols, closed_positions = instants
    ref_ord, cal_col_groups, wd_ord_by_cal = reference
    shown_offsets = np.empty(runs, dtype=np.float64)  # the day each run is shown on
    completion_offsets = np.empty(runs, dtype=np.float64)  # its working-time position
    # Deferred columns (#5269): the columns, their two readings, the rest's maximum.
    cand: np.ndarray | None = None
    cand_next = cand_before = rest = np.empty(0)
    all_shown: dict[int, bool] = {}  # every instant run so far is shown on the actual
    any_instant: dict[int, bool] = {}  # some run so far is an instant
    ordinal_of: dict[int, int] = {}
    for lo in range(0, runs, chunk_rows):
        _check_deadline(deadline)
        hi = min(runs, lo + chunk_rows)
        es_mat, ef_mat, instant_runs, verbatim = forward_chunk(lo, hi)
        for col, (_mask, ordinal, chunk_ok, chunk_any) in verbatim.items():
            all_shown[col] = all_shown.get(col, True) and chunk_ok
            any_instant[col] = any_instant.get(col, False) or chunk_any
            ordinal_of[col] = ordinal
        # Working-time finish of each column (#4204): a live milestone's is its ES, a
        # closed start-of-day one's its instant, a zero-base column's its instant in
        # the runs that placed it (#4698); work's is its EF.
        wt_mat = ef_mat
        has_instants = bool(milestone_cols or instant_runs or closed_positions)
        if has_instants:
            wt_mat = ef_mat.copy()
            wt_mat[:, milestone_cols] = es_mat[:, milestone_cols]
            for col, position in closed_positions.items():
                wt_mat[:, col] = position
            for tid, is_instant in instant_runs.items():
                col = task_idx[tid]
                wt_mat[is_instant, col] = es_mat[is_instant, col]
        if ref_ord is not None:
            # One lookup table per calendar, then one gather per calendar's column
            # group, written back in place: no second runs x tasks matrix (#4710).
            for cal_key, cal_cols_arr in cal_col_groups:
                _to_reference_columns_inplace(
                    (ef_mat, wt_mat if has_instants else None),
                    cal_cols_arr,
                    wd_ord_by_cal[cal_key],
                    ref_ord,
                )
        completion_offsets[lo:hi] = wt_mat.max(axis=1)
        if verbatim:
            # Every chunk reports the same columns: they are the project's milestone
            # and zero-base tasks on a non-working actual, whatever the runs drew.
            if cand is None:
                cand = np.asarray(sorted(verbatim), dtype=np.intp)
                cand_next = np.empty((runs, len(cand)), dtype=np.float64)
                cand_before = np.empty((runs, len(cand)), dtype=np.float64)
                rest = np.empty(runs, dtype=np.float64)
            # The working day before the actual is the column's working-time finish:
            # its ES as a milestone, its instant (or its work's EF) as a zero-base task.
            cand_next[lo:hi] = ef_mat[:, cand]
            cand_before[lo:hi] = wt_mat[:, cand]
            ef_mat[:, cand] = -np.inf
            rest[lo:hi] = ef_mat.max(axis=1)
            # Restores the columns masked above. SonarPython reads it as a duplicate
            # write (python:S4143) and misses the row max taken in between.
            ef_mat[:, cand] = cand_next[lo:hi]  # NOSONAR
        else:
            shown_offsets[lo:hi] = ef_mat.max(axis=1)
        if on_chunk is not None:
            on_chunk(lo, hi, ef_mat, wt_mat)
        del es_mat, ef_mat, wt_mat
    decided = {col: ordinal_of[col] for col, ok in all_shown.items() if ok and any_instant[col]}
    if cand is not None:
        on_actual = np.asarray([int(col) in decided for col in cand.tolist()], dtype=bool)
        chosen = np.where(on_actual, cand_before, cand_next)
        np.maximum(rest, chosen.max(axis=1), out=shown_offsets)
    milestone_finish_floor = (
        max(date.fromordinal(ordinal) for ordinal in decided.values()) if decided else None
    )
    return shown_offsets, completion_offsets, milestone_finish_floor, decided


def _mc_percentiles(
    completion_offsets: np.ndarray,
    shown_offsets: np.ndarray,
    wd_index: Sequence[date],
    finish_floor: date | None,
    floor_at_day_start: bool,
    completed_end_of_day: date | None = None,
) -> list[tuple[date, bool]]:
    """P50/P80/P95 as ``(shown day, at_day_start)`` from per-run finish offsets (#4204).

    ``completion_offsets`` is each run's **working-time** finish position and
    ``shown_offsets`` the exclusive offset of the day that finish is shown on; they
    differ only where a start-of-day milestone sets the run's shown offset. That is
    either the run's finish, shown one working day past its position, or a milestone
    outranked by work ending later on its shown day, which lifts the offset to the
    whole day without moving the shown day (#4786).

    Percentile convention (documented for the public surface, #826): numpy.percentile
    — linear interpolation between the two nearest ranks — over the FULL run set,
    mapped to a working-day date. When no run sits at ``k`` (the interpolation fell
    between two runs more than a day apart), the reading is ``k`` itself and only the
    runs below it are on or before it: more than ``q x (1 - 1/n)`` percent of them,
    so at 10 runs a P95 can cover only 90% (#4540). An exact midpoint goes to the
    later day through the ceiling in :func:`_finish_day_key`, never half-to-even.

    The position ``k`` is taken over working-time positions, not shown days:
    ordering by shown day ranked the start of a Monday
    after the end of the Friday before it, although neither is later in working time.

    Runs at one position can still be shown on different days — some at the end of a
    Friday, some at the start of the Monday. The percentile is shown on the day its
    rank lands on when runs are ordered by ``(position, shown day)``: the earliest
    shown day of a run at ``k`` on or before which at least that share of ALL runs is
    shown. So when a run sits at ``k`` it is a two-sided quantile of ``distribution``
    — at least PXX% of runs on or before it, and fewer than PXX% (plus one run)
    strictly before it — rather
    than following either the earliest or the latest reading at ``k``. It reads as the
    start of its day when that day lies past ``k``. Every candidate day is the same
    working-time position, so a delta measured in working time does not depend on
    the choice, and with no start-of-day milestone in any run's shown offset it is
    exactly the day the pre-#4204 shown-day ranking reported. An outranked one can
    still differ by a day: the old ranking interpolated over its whole-day offset,
    so a milestone that does not finish the run could pick the day. With no run at
    ``k`` (interpolation between two positions) it is the end of the working day
    before ``k`` — unless a run at an earlier position is shown on a later day, in
    which case it is that run's day.

    That exception exists for mixed calendars (#4691). The reference ruler is the
    union of every calendar's working days, so it can hold a day no run can finish
    on — a Friday when every task works Monday-Thursday — and interpolation can land
    ``k`` on it. A run at a lower position can then be shown *after* ``k``: a
    start-of-day milestone at the end of Thursday is shown at the start of Monday,
    and reporting the end of the Friday in between put the percentile before P50,
    before every date in ``distribution`` and before the CPM finish. Lifting the
    gap reading to the latest day shown by any run below ``k`` keeps it at or after
    every run it ranks above. With one calendar a run is shown at most one working
    day past its position, so that day is never past ``k`` and the reading is
    unchanged. Each percentile is then clamped to at least the one before it, so
    ``p50 <= p80 <= p95`` holds as an invariant of this function rather than of its
    inputs.

    Limit: on mixed calendars the reference ruler can hold days a milestone's own
    calendar skips, so a start-of-day run may be shown more than one reference day
    past its position; the reading is still start-of-day, and the API reads it
    against the project calendar. A gap reading with no such run below it can still
    be a ruler day no task works (the end of that Friday): it lies between the runs
    either side of it, so it stays inside the distribution's range.

    ``completed_end_of_day`` is the completed floor's date when completed work ends
    there, so the project cannot finish before the end of that day. A start-of-day
    reading on that same date is then lifted to its end, whichever source produced
    it: on mixed calendars a closed milestone at the start of a day can outrank work
    on a calendar that does not work that day, although the work recorded its finish
    on it (#4601). The live milestone floor's own same-day tie is not resolved here
    (#4924); this rule only applies the bound completed work sets.
    """
    n = len(completion_offsets)
    # Every position is keyed by the day it falls in (#4697, :func:`_finish_day_key`).
    shown_rounded = _finish_day_key(shown_offsets)
    rounded_positions = _finish_day_key(completion_offsets)
    out: list[tuple[date, bool]] = []
    for q, pct in zip(
        (50, 80, 95), np.percentile(completion_offsets, [50, 80, 95]).tolist(), strict=True
    ):
        k = math.ceil(pct - _MC_DAY_EPS)
        at_k = rounded_positions == k
        if at_k.any():
            candidates = np.unique(shown_rounded[at_k])  # ascending
            shown = float(candidates[-1])
            for d in candidates.tolist():
                # Integer arithmetic: at least q% of ALL runs are shown on or before d.
                if int(np.count_nonzero(shown_rounded <= d)) * 100 >= q * n:
                    shown = float(d)
                    break
        else:
            # No run at k. Every run below k ranks before the percentile, so it must
            # not be shown on a later day than the percentile is (#4691).
            below = shown_rounded[rounded_positions < k]
            shown = max(float(k), float(below.max())) if below.size else float(k)
        at_start = shown > k
        resolved = _offset_to_date(shown, wd_index, None)
        # A shown offset of 0 is no indexed day at all (#4430): only completed work
        # ending before the index origin, so the floor is the reading even though it
        # precedes the index's first day.
        reading = (
            (finish_floor, floor_at_day_start)
            if finish_floor is not None and (finish_floor > resolved or shown <= 0)
            else (resolved, at_start)
        )
        if reading[1] and reading[0] == completed_end_of_day:
            reading = (reading[0], False)
        # The start of a day precedes its end: order by (date, not at_day_start).
        if out and (reading[0], not reading[1]) < (out[-1][0], not out[-1][1]):
            reading = out[-1]
        out.append(reading)
    return out


#: Default simulation count for :func:`monte_carlo`, shared by the ``monte-carlo`` CLI's
#: ``--runs`` so library and command line agree (#4670).
DEFAULT_RUNS = 10_000


def monte_carlo(
    project: Project,
    *,
    runs: int = DEFAULT_RUNS,
    seed: int | None = None,
    max_runs: int | None = None,
    max_tasks: int | None = None,
    sensitivity_cap: int = MC_SENSITIVITY_CAP,
    max_lag_delta_cells: int = MAX_LAG_DELTA_CELLS,
    max_index_cells: int = MAX_INDEX_CELLS,
    deadline: float | None = None,
    return_samples: bool = False,
    targets: Sequence[str] | None = None,
    cost: CostModel | None = None,
) -> MonteCarloResult:
    """Run Monte Carlo probabilistic scheduling on a project.

    Where :func:`schedule` answers "when can this finish?" with one deterministic
    date, this answers "how confident are we in that date?" with a distribution.
    The percentiles are read as: **P50** — half the runs finished by here, close to
    the CPM finish, a midpoint and never a commitment; **P80** — the conventional
    commitment date for internal and stakeholder plans; **P95** — for contractual
    or externally-visible deadlines. A P80 later than the CPM finish is not a
    disagreement between the two passes: it is the risk premium the deterministic
    pass cannot express.

    Each task's per-run duration is sampled by one of three paths, in priority order:

    1. **Agile / velocity** — a task with ``delivery_mode=SCRUM`` and
       ``story_points``, on a project carrying ``velocity_samples`` +
       ``sprint_length_days``, draws one per-sprint velocity vector per run and
       lets every such task claim the team's shared capacity in topological order
       (ADR-1412; see ``capacity.py``). This is how
       sprint-delivered work contributes real velocity-driven risk to a mixed-mode
       schedule rather than being invisible to the simulation.
    2. **Three-point PERT** — a task with all of (optimistic, most_likely,
       pessimistic) set samples from a PERT-Beta distribution: a Beta fitted by
       method of moments to the classic PERT mean ``(o + 4m + p) / 6`` and
       standard deviation ``(p - o) / 6``, **not** the lambda=4 Beta-PERT of
       @RISK / Vose (ADR-1245, #4133). On a symmetric estimate its band is slightly
       narrower than lambda=4's (see :func:`_sample_pert`).
    3. **Deterministic** — any other task uses its fixed ``duration`` every run.

    A mixed project (scrum subtree + waterfall tasks) therefore produces a single
    finish-date distribution combining both sources of uncertainty.

    .. note::
       Concurrency: this function does not mutate ``project`` and keeps no
       module-level mutable state, so concurrent calls are safe. A shared
       :class:`Calendar` is not synchronized; mutating one while another thread
       runs a simulation against it is unsupported.

    .. note::
       Every sampled duration is **floored at the task's own ``duration``** (#3765).
       ``Task.duration`` is the plan; a three-point estimate or a velocity signal is
       the risk band read *upward* from it. Without the floor a task whose estimates
       sat below its planned duration made P50/P80/P95 land before the earliest date
       the deterministic pass considers feasible — the simulation reporting less risk
       than the plan it is meant to stress. The consequence is that the optimistic
       tail below ``duration`` is not expressed: to model finishing ahead of plan,
       lower ``duration``. Ordering the triple does not substitute for this — a
       bracketing but left-skewed triple such as ``(1, 1, 20)`` against
       ``duration=20`` violated the binding just as hard.

    .. note::
       An in-progress task's remaining work is **subtractive** (ADR-0132, #1495):
       its elapsed portion is history — the working days of the *planned*
       duration that :func:`_elapsed_working_days` counts (exact floor, snapped
       and capped at ``duration - 1``), as :func:`schedule` counts it — and each run's sampled total
       less that fixed elapsed is the work still to do. A run therefore equals
       :func:`schedule` of the task holding the same elapsed days and the sampled
       total, not of a task whose percentage is applied to the sampled total.
       Because sampled totals are floored at ``duration`` first, remaining work is
       never below the deterministic remaining work, and a
       nearly complete task keeps its estimate's whole spread on the work left.

    .. note::
       Velocity tasks share one team capacity per run (ADR-1412): each run draws one
       per-sprint velocity vector and every SCRUM task with story points claims its
       remaining points (``story_points * (1 - percent_complete / 100)``, #5012)
       from it in topological order, ties by task id, finishing at the fractional
       point in a sprint where its last point is delivered. Elapsed days read off
       ``duration`` are not subtracted on this path; ``duration`` less its elapsed
       days stays a floor. The drawn capacity is long enough for the remaining
       backlog to burn down in all but about one run in a million — the larger of
       ``ceil(remaining backlog / mean_velocity) * 4 + 10`` sprints and a bound sized
       from the history's spread — plus the sprints before the last story can be
       ready, so a lumpy team's slow runs are sampled, not clamped, and the slow
       percentiles are estimates. Only the hard caps (``MAX_VELOCITY_SPRINTS``, and
       the project span) can still end a run's capacity before a story burns down;
       that story's finish then clamps there, a lower bound. Such runs are
       **counted, not hidden** (#2469): :attr:`MonteCarloResult.velocity_saturated_runs`
       is the number of runs in which some open task's velocity draw hit the
       horizon, and :attr:`MonteCarloResult.velocity_tail_truncated` is true when
       any did — read the slow percentiles (P80/P95) as lower bounds then.

    The CPM network is evaluated `runs` times with sampled durations.
    All 4 dependency types are handled, ``planned_start`` is honored as the
    same start-no-earlier-than floor the deterministic pass applies,
    in-progress work is floored at its recorded ``actual_start`` as
    :func:`schedule` floors it (ADR-0132 §2, #2833), and zero-duration
    milestones are instants exactly as in :func:`schedule` (#4079) — a fully
    deterministic project (no estimates, no velocity signal) simulates to
    precisely the CPM finish date. A zero-duration task with an estimate is that
    instant in the runs whose draw rounds away, and ordinary work otherwise
    (:func:`_mc_zero_base_column`, #4698). **Never before is the invariant on an FS/SS
    network**, and it holds for an uncertain one too: the early-start floors bind
    the start dates (see :func:`_mc_es_floors`) and the duration floor above binds
    the durations, so every percentile is at or after the deterministic finish for
    any input built only from Finish-to-Start and Start-to-Start dependencies. An
    ``actual_start`` recorded on a *non-working* day is equality too, not an
    exception (#4175): the working-day index cannot represent the date, but the two
    readers of it that could move the finish — a live milestone floored at it and an
    SS successor of the work it starts — resolve from the verbatim date, as
    :func:`schedule` does. (Before #4175 the bound stated here was "at most one
    working day after", and it was false: a calendar-day lag measured from the
    snapped Monday instead of Sunday re-landed across a weekend and the gap reached
    2-3 working days.) The one remaining rounding is on an *uncertain* project, where
    a milestone shown on its non-working actual day in only some runs is reported on
    the next working day in all of them — later, never earlier.

    .. note::
       **The invariant above does not hold on a network carrying a
       Finish-to-Finish or Start-to-Finish edge.** Those pin a task's *finish*, so
       the forward pass places its start back from that finish — a **longer**
       duration therefore starts the task **earlier**, and any SS successor keyed
       on that start inherits the earlier start. CPM itself is non-monotone in
       duration on such a network (the five-task shape in #3806: raising every
       duration to its pessimistic value moves the deterministic finish *back*,
       from 2026-07-09 to 2026-06-05), so no duration floor can bind a simulation
       to a finish that is not a lower bound in the first place. A percentile can
       therefore land before :func:`schedule`'s finish on an FF/SF network while
       ``monte_carlo()`` reproduces :func:`schedule` faithfully on every sampled
       scenario — measured at ~0.5% of random projects, all FF-carrying.
       ``test_monte_carlo_never_precedes_cpm`` in ``tests/test_contract_fuzz.py``
       scopes its finish-level assertion to FS/SS-only networks for exactly this
       reason. This is a **decided convention**, not an open defect (#3806): an
       FF/SF-driven task stays contiguous and right-aligned on its pinned finish,
       as MS Project renders it, in both this engine and the Rust/WASM engine.
       The alternative — start the task early and let the link push only its
       finish — would restore monotonicity at the cost of a start-to-finish span
       longer than the task's duration, which every downstream consumer (bar
       rendering, float, Monte Carlo's offset space) reads as the duration.

    Per-task calendars (ADR-0120 D3) are honored, on the same rule
    :func:`schedule` applies: a task's duration expands on its own calendar, and
    lag is consumed on the **successor's**. Each task's offsets live in its own
    calendar's working-day space; every edge carries the conversion between two
    spaces, and the per-run project maximum is taken after off-calendar columns are
    re-expressed against the project calendar — offsets from different working
    weeks are not otherwise comparable. A program-scoped project whose member
    projects each keep their own working week therefore gets a probabilistic band
    that agrees with its deterministic finish, rather than being refused (#1385).
    Computation is vectorised with numpy: 10 000 runs on a 200-task project
    takes about 60-100 ms on a current laptop CPU (measured on Apple Silicon,
    numpy 2.4, 2026-09: 63 ms for a PERT chain, 88 ms for a network mixing all
    four link types with lag) and more on a shared CI runner or an older server
    — ``tests/test_bench.py`` holds it under a 2 s regression tripwire, not the
    laptop figure (#3859). So the library imposes no task cap and no run cap by
    default beyond an absolute ceiling of 100 000 000 runs (``InvalidScheduleInput``
    above it) — ``monte_carlo(project, runs=10_000)`` simulates as written. The velocity
    sampler and the forward pass both run in bounded chunks of runs (#3824), and past
    32,000,000 cells the float64 sampled-duration matrix is replayed a row block at a
    time instead of held, byte-identically, at the price of drawing each sampled column
    three times. Below that it is held whole (8 bytes a cell). The
    ``max_runs`` / ``max_tasks`` knobs exist for an *embedding* layer that needs
    to bound work on a synchronous request path (the TruePPM API passes its own caps and maps
    ``SimulationCapExceeded`` to a client-error response); a standalone caller leaves them ``None``.

    Percentile precision (#4540): P50/P80/P95 are ``numpy.percentile``'s linear
    interpolation over all ``runs``, so with ``n`` runs a P*q* reading has more than
    ``q x (1 - 1/n)`` percent of runs on or before it — within 0.01 points at the
    default 10 000 runs, but as little as 90% for a P95 at 10 runs. An exact midpoint
    between two runs is read on the later day, not rounded half-to-even.

    Args:
        project:   The project to simulate. Must have at least one task and
                   no cyclic dependencies.
        runs:      Number of Monte Carlo iterations. Default 10 000 (the same default
                   as the ``monte-carlo`` CLI's ``--runs``).
        seed:      Optional RNG seed for reproducibility. With a fixed seed the
                   sampled durations — and therefore P50/P80/P95 — are
                   deterministic and independent of task insertion order, **for
                   the same numpy version and the same trueppm-scheduler
                   version**. numpy only guarantees a ``Generator``'s stream
                   (``Generator.beta`` included) within one release (NEP 19), so
                   upgrading numpy can move seeded percentiles (#4099). Each
                   task draws from its own stream, keyed by the seed and its
                   id, so a task's draws depend only on the seed and its own
                   inputs: two seeded runs that differ in one task (a what-if)
                   share every other task's draws run by run.
        max_runs:  Maximum allowed value for ``runs``, or ``None`` for no cap.
                   Default ``None`` — the library does not cap by itself; an
                   embedding layer (e.g. the TruePPM API) passes its own value.
        max_tasks: Maximum number of tasks allowed, or ``None`` for no cap.
                   Default ``None`` (see ``max_runs``).
        sensitivity_cap: Maximum number of tasks returned in the duration
                   sensitivity tornado. Default ``MC_SENSITIVITY_CAP``. This
                   bounds the output only: every non-constant task is still ranked,
                   so lowering it does not make the call faster. The tornado
                   is ranked over the first ``MC_SENSITIVITY_SUBSAMPLE`` runs, so
                   its cost stays flat as ``runs`` grows; P50/P80/P95 always use
                   every run.
        max_lag_delta_cells: Ceiling on the lag-delta precompute, counted as
                   (distinct dependency type/lag/calendar-pair keys) x (working-day
                   index span) cells, each stored as a 4-byte int32. Default
                   ``MAX_LAG_DELTA_CELLS`` (50M cells, ~200 MB), sized for a batch
                   caller that owns the machine. An embedder serving concurrent
                   requests should pass a smaller value; a table above it raises
                   :class:`InvalidScheduleInput` before the offending array is
                   allocated. It does not change any computed value.
                   **Provisional** (#4472): its unit is an implementation
                   structure, so it and ``MAX_LAG_DELTA_CELLS`` may be renamed or
                   replaced by an implementation-neutral budget in any release,
                   including after 1.0; such a change is recorded in the changelog.
        max_index_cells: Ceiling on the per-calendar working-day indices, counted as
                   (distinct calendars, by ``working_days`` and ``exceptions``) x
                   (index length) cells, each an 8-byte int64. Default
                   ``MAX_INDEX_CELLS`` (25M cells, ~200 MB), sized for a batch caller
                   that owns the machine. An embedder serving concurrent requests, or
                   accepting a ``calendars`` registry from untrusted callers, should
                   pass a smaller value; a project above it raises
                   :class:`SimulationCapExceeded` before any index is allocated. It
                   does not change any computed value. **Provisional** (#4472), on
                   the same terms as ``max_lag_delta_cells``.
        deadline:  A :func:`time.monotonic` timestamp after which the run stops
                   with :class:`SimulationTimeExceeded`, or ``None`` (the default)
                   for no time limit. Checked at phase boundaries — before and after
                   sampling, before each forward-pass chunk, before the distribution
                   is built and before the sensitivity tornado — so a run can
                   overshoot it by up to one phase. An
                   embedder on a request path passes ``time.monotonic() + budget``.
                   It does not change any computed value: a run that finishes in
                   time returns exactly what it would have without one.
        return_samples: When ``True``, also return the per-run duration and
                   early-finish matrices on ``result.samples``
                   (:class:`~trueppm_scheduler.MonteCarloSamples`). Off by default.
                   The two matrices cost ``runs x tasks x 4 bytes x 2`` of memory
                   held whole, on top of the run itself (80 MB for 1,000 tasks x
                   10,000 runs), which chunking cannot bound, so ``runs x tasks``
                   above 50,000,000 (400 MB) raises :class:`SimulationCapExceeded`;
                   ``max_runs`` / ``max_tasks`` apply as well. It does not change
                   any other value in the result.
        targets:   Task ids to report a completion distribution for, on
                   :attr:`MonteCarloResult.targets` (#4135), or ``None`` (the
                   default) for none. At most ``MC_TARGET_CAP`` distinct ids;
                   duplicates are read once. Each target costs two ``runs``-long
                   float64 columns while the run lasts, plus its sorted
                   distribution. A target's percentiles are read from the same
                   per-run matrices the project finish is the maximum of, on the
                   same ruler, so at every level a target is never later than the
                   project. A completed target reports its recorded finish at every
                   level. Limit: a live milestone shown on a non-working
                   ``actual_start`` floors the *project* finish at that date, but
                   its own target reading is the working day before it.
        cost:      A :class:`~trueppm_scheduler.CostModel` to price every run with,
                   reported on :attr:`MonteCarloResult.cost` (#4809), or ``None`` (the
                   default) for no cost. Priced from the same runs as the dates, and
                   it never changes them. Not computable when any assignee is unrated.

    Returns:
        MonteCarloResult with P50, P80, P95 completion dates — each an order
        statistic over working-time finish positions, with its edge-of-day reading
        in ``p50_at_day_start`` etc. (#4204) — the full sorted distribution of shown
        finish days, and the duration-sensitivity tornado (``sensitivity``).

    Raises:
        SimulationCapExceeded: If ``runs x tasks`` exceeds the 250,000,000-cell
            ceiling on the simulation (``_MAX_SAMPLE_CELLS``, whatever ``max_runs``
            says), if ``runs`` exceeds
            ``max_runs``, the project has more tasks than ``max_tasks``, or its
            distinct calendars' working-day indices would exceed ``max_index_cells``.
        SimulationTimeExceeded: If ``deadline`` passes before the run finishes. A
            subclass of :class:`SimulationCapExceeded`, so one handler catches both.
        CyclicDependencyError: If the dependency graph contains a cycle.
        InvalidScheduleInput: If a calendar has no working day, a duration
            or lag is negative/out of range, the project has no tasks,
            ``runs`` is less than 1 or above the absolute ceiling, ``seed`` is
            not a non-negative int or ``None``, ``max_runs``/``max_tasks`` is
            not an int or ``None``, ``sensitivity_cap`` / ``max_lag_delta_cells`` /
            ``max_index_cells`` is not a non-negative int, or ``project`` is not a
            :class:`Project` or has a malformed ``tasks``/``dependencies``/``calendar``
            container.
    """
    _require_project(project)
    # Expand the WBS first (#4171) so max_tasks, targets and cost all see the leaf
    # network the simulation actually samples.
    summary_ids = set(project.children_map) if isinstance(project.children_map, dict) else set()
    project = _leaf_project(project)
    _validate_monte_carlo_args(
        project,
        runs,
        seed,
        max_runs,
        max_tasks,
        sensitivity_cap,
        max_lag_delta_cells,
        max_index_cells,
    )
    deadline = _validate_deadline(deadline)
    _validate_project(project)
    target_ids = _validate_targets(project, targets, summary_ids)
    cost = _validate_cost(project, cost, summary_ids)

    g = _build_graph(project)
    # Detect cycles via the topological sort itself (#1526), the same happy-path
    # optimization as schedule(): the cycle reconstruction in _canonical_cycle
    # runs only on the error path, in _raise_cycle_error.
    #
    # The sort is lexicographic on the task id so the matrix's column layout does
    # not depend on task insertion order. The sampled values do not depend on it
    # either way: each task draws from its own stream keyed by its id
    # (:func:`_sample_duration_matrix`).
    try:
        topo_order = _topological_order(g)
    except _GraphHasCycle:
        _raise_cycle_error(g)
    n_tasks = len(topo_order)
    task_idx = {tid: i for i, tid in enumerate(topo_order)}
    if runs * n_tasks > _MAX_SAMPLE_CELLS:
        raise SimulationCapExceeded(
            f"Monte Carlo sampled durations would exceed {_MAX_SAMPLE_CELLS:,} cells: "
            f"{runs:,} runs x {n_tasks:,} tasks. Reduce runs."
        )

    _check_return_samples(return_samples, runs, n_tasks)

    _check_deadline(deadline)
    rng = np.random.default_rng(seed)
    calendar = project.calendar

    # --- Sample durations: shape (runs, n_tasks) ---
    task_map = {t.id: t for t in project.tasks}
    # Runs in which some velocity draw reached the sprint horizon un-burned-down
    # (#2469): their duration is a lower bound, so the result reports the count.
    velocity_saturated = np.zeros(runs, dtype=bool)
    # Held whole up to _MC_SAMPLED_MATRIX_CELLS; past that it is replayed a row block
    # at a time, byte-identically (#3824, :class:`_SampledDurations`).
    durations = _SampledDurations(
        project,
        topo_order,
        task_map,
        runs,
        rng,
        replay=runs * n_tasks > _MC_SAMPLED_MATRIX_CELLS,
        keep_rows=MC_SENSITIVITY_SUBSAMPLE,
        sample_matrix=_sample_duration_matrix,
    )
    velocity_points = _velocity_points(project)
    _check_deadline(deadline)

    # Pre-compute a working-day index covering the whole simulation so a lag can
    # be converted to working-day offsets against the predecessor's *actual* date
    # in each run — matching deterministic CPM, which snaps ``predecessor date +
    # lag`` to the next working day per task rather than against a single
    # reference date (issue #824). The same index is reused for the offset→date
    # conversion below. It is sized further down, once each task's calendar is known.

    # Per-task calendars (ADR-0120 D3, #1385): one working-day index per *distinct*
    # calendar. "Distinct" is by CONTENT (``working_days`` plus the exceptions tuple),
    # not object identity (#4692): a registry of K calendars that are all Mon-Fri
    # needs one index, not K, and an index is the one structure whose size scales with
    # the project span. Calendar holds a mutable-looking exceptions field and is not
    # hashable itself, so the content key is a tuple; its hash is memoized per object
    # so a 100k-exception calendar shared by many tasks is hashed once. The key every
    # downstream lookup uses is the id() of the first calendar object with that
    # content. A project with no registry resolves every task to the pass-level
    # calendar, so exactly one index is built and every lookup is what it was before.
    task_calendars = _resolve_task_calendars(project)
    cal_of: dict[str, Calendar] = {
        tid: (calendar if task_calendars is None else task_calendars.get(tid, calendar))
        for tid in topo_order
    }
    canonical_of_obj: dict[int, int] = {}
    canonical_of_content: dict[tuple[int, tuple[DateRange, ...]], int] = {}
    distinct_cals: dict[int, Calendar] = {}

    def canonical_key(cal: Calendar) -> int:
        key = canonical_of_obj.get(id(cal))
        if key is None:
            content = (cal.working_days, tuple(cal.exceptions))
            key = canonical_of_content.setdefault(content, id(cal))
            canonical_of_obj[id(cal)] = key
            distinct_cals.setdefault(key, cal)
        return key

    canonical_key(calendar)
    cal_key_of = {tid: canonical_key(cal) for tid, cal in cal_of.items()}
    # An SF-linked task can be placed before the project start (#4218); the index then
    # opens early enough to hold it. ``pad_days`` is 0 for a project with no SF-linked
    # task, leaving every index — and so every offset — exactly as before.
    pad_days, sf_linked_ids = _mc_pre_start_pad_days(project, task_map, topo_order, g, cal_of)
    index_origin = _safe_offset(project.start_date, timedelta(days=-pad_days))
    # Every index has the same length: the most working days ANY calendar has between
    # the index origin and a calendar date no run finishes after (#4429). The bound is
    # a date, not a working-day count, because working days are not comparable across
    # calendars — D days on a four-day week span more than D days of a five-day one,
    # so a count summed over task durations undersized every denser calendar's index.
    # Sized by its densest calendar, each index therefore reaches that date.
    # Shared team capacity (ADR-1412). Its horizon covers the remaining backlog at the
    # slow tail plus however long non-velocity work can hold the last story back (the
    # walk with no velocity term), and it is drawn here, after every per-task column,
    # so a project without velocity consumes the stream exactly as before.
    capacity_end: date | None = None
    capacity_seeds: np.ndarray | None = None
    sprints = 0
    sprint_anchor = _next_working_day(
        project.start_date
        if project.status_date is None
        else max(project.start_date, project.status_date),
        calendar,
    )
    if velocity_points:
        assert project.sprint_length_days is not None
        ready_days = _count_working_days(
            sprint_anchor,
            _mc_horizon(project, task_map, g, topo_order, cal_of, capacity_end=date.min),
            calendar,
        )
        sprints = _velocity_capacity_horizon(project, velocity_points, ready_days)
        try:
            capacity_end = _nth_working_day(
                sprint_anchor, sprints * project.sprint_length_days, calendar, forward=True
            )
        except OverflowError:
            raise SimulationCapExceeded(
                "Monte Carlo team capacity runs past the representable date range; "
                "reduce story points or the sprint length."
            ) from None
        capacity_seeds = _draw_velocity_capacity_seeds(runs, rng)
        _check_deadline(deadline)
    index_size = _mc_index_size(
        _mc_horizon(project, task_map, g, topo_order, cal_of, capacity_end=capacity_end),
        index_origin,
        distinct_cals.values(),
        n_tasks,
    )
    # The index is the one structure that scales with (calendar count x span), and
    # neither max_runs, max_tasks nor the span guard reads the calendar count (#4692).
    # Refused here, from sizes alone, before any index is allocated.
    if len(distinct_cals) * index_size > max_index_cells:
        raise SimulationCapExceeded(
            f"Monte Carlo working-day indices would exceed {max_index_cells:,} cells: "
            f"{len(distinct_cals):,} distinct calendars x a {index_size:,}-day index. "
            "Reduce the number of distinct calendars or the project span."
        )
    wd_index_by_cal = {
        key: _build_working_day_index(index_origin, cal, index_size)
        for key, cal in distinct_cals.items()
    }
    # One ordinal array per calendar answers offset->date, date->offset and the
    # vectorised delta-table searchsorted alike; the offset map is the same object.
    offset_of_by_cal: dict[int, _OffsetLookup] = dict(wd_index_by_cal)
    wd_ord_by_cal = {key: idx.ords for key, idx in wd_index_by_cal.items()}
    proj_cal_key = canonical_key(calendar)
    wd_index = wd_index_by_cal[proj_cal_key]

    # The working day *before* a calendar's first indexed day — the SF anchor for a
    # predecessor that starts on it (#4145). Resolved lazily and memoized: it walks
    # the calendar backwards off the index, which a project with no SF edge should
    # neither pay for nor be able to fail on.
    _prev_ord_cache: dict[int, int] = {}

    def prev_ord_of(cal_key: int) -> int:
        if cal_key not in _prev_ord_cache:
            first = wd_index_by_cal[cal_key][0]
            _prev_ord_cache[cal_key] = _prev_working_day(
                _safe_offset(first, -_ONE_DAY), distinct_cals[cal_key]
            ).toordinal()
        return _prev_ord_cache[cal_key]

    # One shared lag-delta array per distinct (dep_type, lag, pred_cal, succ_cal)
    # key, then a per-edge lookup mapping each edge to its (possibly shared,
    # possibly None) array.
    # Live zero-duration tasks whose every run samples zero are milestone instants
    # (#4079); completed ones are pinned like any completed task, and a zero-base
    # task carrying a positive estimate is decided run by run (#4698).
    live_zero_cols = [
        (col, tid)
        for col, tid in enumerate(topo_order)
        if (task_map[tid].duration.days == 0 or task_map[tid].zero_remaining)
        and not _is_complete(task_map[tid])
    ]
    milestone_ids = frozenset(tid for col, tid in live_zero_cols if not durations.column_any(col))
    zero_base_ids = frozenset(tid for _, tid in live_zero_cols) - milestone_ids
    delta_by_key = _build_lag_delta_table(
        g, wd_ord_by_cal, index_size, cal_key_of, prev_ord_of, milestone_ids, max_lag_delta_cells
    )
    edge_lag_delta: dict[tuple[str, str], np.ndarray | None] = {
        (u, v): delta_by_key[(data["dep"].dep_type, data["dep"].lag, cal_key_of[u], cal_key_of[v])]
        for u, v, data in g.edges()
        if u not in milestone_ids
    }

    # Per-run-invariant floors and progress pins (SNET, data date, completed pins,
    # in-progress elapsed) — computed once, since none of them vary across runs.
    (
        es_floor,
        completed_offsets,
        completed_dates,
        completed_instants,
        elapsed_days,
    ) = _mc_progress_state(
        project,
        task_map,
        topo_order,
        g,
        task_calendars,
        cal_of,
        cal_key_of,
        offset_of_by_cal,
        wd_index_by_cal,
        sf_linked_ids,
    )

    # A completed task's dates are run-invariant, so both the constraints it imposes
    # on live successors and its own contribution to the project finish are resolved
    # once, in scalar date space, from the verbatim dates schedule() would give it
    # (#2460/#2461). Scalar dates are also what makes this survive mixed calendars:
    # each constraint is snapped into its own successor's space, and the floor below
    # is a date, so neither depends on the offsets being mutually comparable.
    completed_edge = _completed_edge_constraints(
        g,
        completed_dates,
        completed_instants,
        cal_of,
        cal_key_of,
        offset_of_by_cal,
        wd_index_by_cal,
        task_map,
    )
    completed_finish_floor = (
        max(ef_date for _es_date, ef_date in completed_dates.values()) if completed_dates else None
    )
    # A closed milestone is still an instant on the edge of its day it had live
    # (#4343, #4433, #4525), and schedule() reports that edge. One shown at the start
    # of its day finishes there in working time, not at the end of it (#4601).
    completed_start_ids = frozenset(
        tid for tid, (_day, start_display) in completed_instants.items() if start_display
    )
    # The floor is a start-of-day reading only when every completed task reaching it
    # is such a milestone, shown at the start of that very day: completed work ending
    # that day ends at the end of it. A milestone at the end of a non-working day is
    # recorded as the start of the next day's midnight (#4641) while its shown day
    # stays the recorded one, so its instant's display flag alone does not say it:
    # that instant lies AFTER its shown day. One at the start of a non-working day
    # lies before it and is shown at the start of the next working day, which is the
    # same working-time instant, so it still reads the start of its shown day.
    completed_floor_at_day_start = completed_finish_floor is not None and all(
        tid in completed_start_ids and completed_instants[tid][0] <= ef_date
        for tid, (_es_date, ef_date) in completed_dates.items()
        if ef_date == completed_finish_floor
    )

    verbatim_actuals = _mc_verbatim_actuals(
        project, task_map, cal_of, cal_key_of, offset_of_by_cal, wd_index_by_cal, sf_linked_ids
    )
    mc_index = _McIndex(
        [wd_ord_by_cal[cal_key_of[tid]] for tid in topo_order],
        [cal_of[tid] for tid in topo_order],
    )
    milestone_floors = _mc_milestone_floors(
        project, task_map, milestone_ids | zero_base_ids, cal_of, sf_linked_ids
    )
    # Working-time finish of each column (#4204). Work ends at its EF. A live
    # milestone's EF is the exclusive offset of the day it is *shown* on, one past its
    # instant for a start-of-day reading, so its working-time position is its ES —
    # the end of a Friday and the start of the next Monday are the same position.
    # A zero-base column is that instant in the runs that placed it (#4698).
    milestone_cols = [task_idx[tid] for tid in milestone_ids]
    # A closed start-of-day milestone sits at its instant, the start of its shown day
    # (#4601). Read off the instant itself, the position successors link from, rather
    # than the pinned ES (the two coincide since #4458, when split actuals stopped
    # showing the ES on ``actual_start``). Run-invariant, so one offset each.
    closed_positions = {
        task_idx[tid]: _index_offset(
            completed_instants[tid][0],
            offset_of_by_cal[cal_key_of[tid]],
            wd_index_by_cal[cal_key_of[tid]],
        )
        for tid in completed_start_ids
    }
    # With one calendar every column is already on the same ruler and the maximum
    # is taken exactly as it always was. With several, each column is re-expressed
    # against the union-of-working-days reference index first — raw offsets from
    # different working weeks are not comparable, and the larger offset is often
    # the earlier date.
    ref_ord: np.ndarray | None = None
    cal_col_groups: list[tuple[int, np.ndarray]] = []
    if len(wd_index_by_cal) > 1:
        ref_ord, wd_index = _build_reference_index(wd_ord_by_cal)
        cols_by_cal: dict[int, list[int]] = {}
        for col, tid in enumerate(topo_order):
            cols_by_cal.setdefault(cal_key_of[tid], []).append(col)
        cal_col_groups = [
            (cal_key, np.asarray(cal_cols, dtype=np.intp))
            for cal_key, cal_cols in cols_by_cal.items()
        ]

    velocity: _VelocityCapacity | None = None
    if capacity_seeds is not None:
        assert project.sprint_length_days is not None
        proj_ords = wd_ord_by_cal[proj_cal_key]
        origin = wd_index_by_cal[proj_cal_key].get(sprint_anchor)
        assert origin is not None
        velocity = _VelocityCapacity(
            observations=np.asarray(
                _velocity_observations(project.velocity_samples or []), dtype=float
            ),
            sprints=sprints,
            block_seeds=capacity_seeds,
            saturated=velocity_saturated,
            sprint_days=float(project.sprint_length_days),
            origin=float(origin),
            points=velocity_points,
            floor_days={
                tid: 0.0
                if task_map[tid].zero_remaining
                else max(0.0, task_map[tid].duration.days - elapsed_days.get(tid, 0.0))
                for tid in velocity_points
            },
            proj_ords=proj_ords,
            own_ords={
                tid: wd_ord_by_cal[cal_key_of[tid]]
                for tid in velocity_points
                if cal_key_of[tid] != proj_cal_key
            },
        )

    # --- Forward pass over row chunks (#3824) ---
    # Only each run's finish survives a chunk: the ES/EF matrices are dropped once
    # the chunk's per-run maxima are taken, so peak memory is O(chunk x tasks) on top
    # of the sampled durations rather than O(runs x tasks) six times over.
    chunk_rows = _mc_forward_chunk_rows(runs, n_tasks, interruptible=deadline is not None)
    if velocity is not None:
        # The chunk also holds its runs' capacity and claims, two (rows, sprints)
        # float matrices; keep them near the sampler's old 1M-cell budget (#4694),
        # in whole draw blocks so no block is drawn twice.
        block = _CAPACITY_BLOCK_RUNS
        chunk_rows = max(1, min(chunk_rows, _VELOCITY_CHUNK_CELLS // max(1, sprints)))
        chunk_rows = block * max(1, chunk_rows // block)

    collector = (
        _sample_collector(runs, topo_order, cal_key_of, cal_of, wd_ord_by_cal, completed_dates)
        if return_samples
        else None
    )
    target_collector = None if target_ids is None else _TargetCollector(target_ids, task_idx, runs)
    pricer, velocity = _cost_collector(cost, topo_order, task_map, elapsed_days, runs, velocity)

    shown_offsets, completion_offsets, milestone_finish_floor, verbatim_days = _mc_chunked_finishes(
        _replayed_chunks(
            durations,
            _forward_chunks(
                functools.partial(
                    _mc_forward_pass,
                    topo_order=topo_order,
                    g=g,
                    task_idx=task_idx,
                    edge_lag_delta=edge_lag_delta,
                    es_floor=es_floor,
                    completed_offsets=completed_offsets,
                    completed_edge=completed_edge,
                    elapsed_days=elapsed_days,
                    milestone_ids=milestone_ids,
                    index=mc_index,
                    verbatim_actuals=verbatim_actuals,
                    milestone_floors=milestone_floors,
                    zero_base_ids=zero_base_ids,
                ),
                velocity,
            ),
            collector,
            pricer,
        ),
        runs,
        chunk_rows,
        task_idx,
        (milestone_cols, closed_positions),
        (ref_ord, cal_col_groups, wd_ord_by_cal),
        deadline,
        None if target_collector is None else target_collector.add,
    )
    _apply_verbatim_days(verbatim_days, collector, target_collector)
    # The floor wins over the index only when it is later; it is a start-of-day
    # reading exactly when every source reaching it is a milestone shown at the start
    # of its day: a live one on its non-working actual day, or a closed one (#4601).
    # Completed work finishing that day reads it as the end of the day.
    live_floor_wins = milestone_finish_floor is not None and (
        completed_finish_floor is None or milestone_finish_floor > completed_finish_floor
    )
    floor_at_day_start = live_floor_wins or completed_floor_at_day_start
    # Completed work ending on the completed floor's day bounds the finish below by
    # the END of that day, which a same-day start-of-day index reading must not beat.
    completed_end_of_day = completed_finish_floor if not completed_floor_at_day_start else None
    if milestone_finish_floor is not None:
        # A live milestone shown on its non-working actual day is a finish date the
        # working-day index cannot hold; floor at it as at completed work (#4175).
        completed_finish_floor = (
            milestone_finish_floor
            if completed_finish_floor is None
            else max(completed_finish_floor, milestone_finish_floor)
        )

    # Convert offsets back to dates via the working-day index (reused from above). The
    # pass checks the deadline before each chunk, not after the last one (#5021).
    _check_deadline(deadline)
    all_dates = _mc_distribution(shown_offsets, wd_index, completed_finish_floor)
    percentiles = _mc_percentiles(
        completion_offsets,
        shown_offsets,
        wd_index,
        completed_finish_floor,
        floor_at_day_start,
        completed_end_of_day,
    )
    (p50, p50_start), (p80, p80_start), (p95, p95_start) = percentiles

    # Duration-sensitivity tornado (ADR-0140) — which tasks' sampled durations
    # most move the finish, from the same sampled matrix (no second pass). Computed
    # over a fixed subsample of the runs (#1525): the tornado ranks tasks by
    # |spearman(duration, finish)|, which converges long before the full run count,
    # so ranking every column over all runs is wasted work at scale. The first
    # ``MC_SENSITIVITY_SUBSAMPLE`` rows are a valid subsample — each run is an
    # i.i.d. iteration with no ordering — and a contiguous slice keeps the choice
    # deterministic and task-order-independent (no RNG, no copy). Slicing past the
    # end returns every row, so runs <= the cap needs no special case. Percentiles
    # above use the FULL distribution; only the ranking is subsampled.
    _check_deadline(deadline)
    sensitivity = _duration_sensitivity(
        durations.leading_column(min(runs, MC_SENSITIVITY_SUBSAMPLE)),
        completion_offsets[:MC_SENSITIVITY_SUBSAMPLE],
        topo_order,
        sensitivity_cap,
    )
    target_forecasts = (
        None
        if target_collector is None
        else target_collector.result(
            lambda position, shown, floor: _mc_percentiles(
                position, shown, wd_index, floor, floor is not None
            ),
            lambda offsets, floor: _mc_distribution(offsets, wd_index, floor),
            {
                tid: (ef_date, tid in completed_start_ids)
                for tid, (_es_date, ef_date) in completed_dates.items()
            },
            percentiles,
        )
    )

    return MonteCarloResult(
        project_id=project.id,
        runs=runs,
        p50=p50,
        p80=p80,
        p95=p95,
        distribution=all_dates,
        sensitivity=sensitivity,
        p50_at_day_start=p50_start,
        p80_at_day_start=p80_start,
        p95_at_day_start=p95_start,
        velocity_saturated_runs=int(np.count_nonzero(velocity_saturated)),
        velocity_fallback_reasons=_velocity_fallback_reasons(project),
        samples=None if collector is None else collector.result(),
        targets=target_forecasts,
        cost=_cost_result(cost, pricer),
    )
