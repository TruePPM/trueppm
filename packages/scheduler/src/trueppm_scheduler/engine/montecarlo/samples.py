"""The ``return_samples`` matrices of :func:`monte_carlo`, filled chunk by chunk (#4166)."""

from __future__ import annotations

from datetime import (
    date,
    timedelta,
)

import numpy as np

from trueppm_scheduler.engine.calendar_math import (
    _prev_working_day,
    _safe_offset,
)
from trueppm_scheduler.engine.montecarlo.forward import _VerbatimChunk
from trueppm_scheduler.engine.montecarlo.index import (
    _MC_DAY_EPS,
    _raise_mc_index_overrun,
)
from trueppm_scheduler.engine.results import MonteCarloSamples
from trueppm_scheduler.models import Calendar


class _SampleCollector:
    """Fills the ``return_samples`` matrices one forward-pass chunk at a time (#4166).

    The forward pass works in each task's own working-day offsets; this maps them to
    dates on the task's calendar before the chunk's matrices are rewritten onto the
    shared reference ruler and dropped. It only reads them.
    """

    def __init__(
        self,
        runs: int,
        topo_order: list[str],
        columns_by_cal: list[tuple[Calendar, np.ndarray, list[int]]],
        completed_dates: dict[str, tuple[date, date]],
    ) -> None:
        shape = (runs, len(topo_order))
        self._task_ids = tuple(topo_order)
        self.durations = np.empty(shape, dtype=np.float32)
        self.early_finish = np.empty(shape, dtype=np.int32)
        self._columns_by_cal = columns_by_cal
        self._completed = {
            col: completed_dates[tid][1].toordinal()
            for col, tid in enumerate(topo_order)
            if tid in completed_dates
        }
        # Each chunk's runs shown on a non-working actual, applied by ``apply_verbatim``
        # once every chunk has run and the column's reading is decided (#5269).
        self._pending: list[tuple[int, int, int, np.ndarray, int]] = []

    def add(
        self,
        lo: int,
        block: np.ndarray,
        ef_mat: np.ndarray,
        verbatim: dict[int, _VerbatimChunk] | None = None,
    ) -> None:
        """Record runs ``[lo, lo + len(block))`` from their durations and EF offsets."""
        hi = lo + block.shape[0]
        self.durations[lo:hi] = block
        out = self.early_finish[lo:hi]
        for cal, wd_ord, cols in self._columns_by_cal:
            # Column by column, so no second runs x tasks matrix is built.
            for col in cols:
                # Same reading as ``_offset_to_date``: the day the offset falls in.
                idx = np.ceil(ef_mat[:, col] - _MC_DAY_EPS).astype(np.int64) - 1
                if idx.max() > len(wd_ord) - 1:
                    _raise_mc_index_overrun()
                out[:, col] = wd_ord[np.maximum(idx, 0)]
                before = idx < 0
                if before.any():
                    # Ends before the index opens (a milestone at the project start).
                    first = date.fromordinal(int(wd_ord[0]))
                    prev = _prev_working_day(_safe_offset(first, -timedelta(days=1)), cal)
                    out[before, col] = prev.toordinal()
        for col, ordinal in self._completed.items():
            out[:, col] = ordinal
        for col, (mask, ordinal, _ok, _any) in (verbatim or {}).items():
            self._pending.append((lo, hi, col, mask, ordinal))

    def apply_verbatim(self, decided: dict[int, int]) -> None:
        """Show each decided column's runs on its non-working actual day (#4175, #5269)."""
        for lo, hi, col, mask, ordinal in self._pending:
            if col in decided:
                self.early_finish[lo:hi, col][mask] = ordinal
        self._pending.clear()

    def result(self) -> MonteCarloSamples:
        """The filled matrices, in the public shape."""
        return MonteCarloSamples(
            task_ids=self._task_ids, durations=self.durations, early_finish=self.early_finish
        )


def _sample_collector(
    runs: int,
    topo_order: list[str],
    cal_key_of: dict[str, int],
    cal_of: dict[str, Calendar],
    wd_ord_by_cal: dict[int, np.ndarray],
    completed_dates: dict[str, tuple[date, date]],
) -> _SampleCollector:
    """A :class:`_SampleCollector` with the columns grouped by task calendar."""
    cols_of: dict[int, list[int]] = {}
    for col, tid in enumerate(topo_order):
        cols_of.setdefault(cal_key_of[tid], []).append(col)
    groups = [
        (cal_of[topo_order[cols[0]]], wd_ord_by_cal[key], cols) for key, cols in cols_of.items()
    ]
    return _SampleCollector(runs, topo_order, groups, completed_dates)
