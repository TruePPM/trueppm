"""Per-task completion percentiles (#4135).

Reads the forward pass's per-run matrices, which :func:`monte_carlo` otherwise
reduces to one column maximum per run and drops. The collector is handed every chunk
once its columns are on the shared reference ruler; it draws nothing from the RNG,
so a run that asks for targets returns the same project percentiles and the same
tornado ranking as one that does not.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Sequence
from datetime import date

import numpy as np

from trueppm_scheduler.engine.errors import InvalidScheduleInput
from trueppm_scheduler.engine.limits import MC_TARGET_CAP
from trueppm_scheduler.engine.results import Percentile, TargetForecast
from trueppm_scheduler.models import Project, _short_list, _short_repr


def _validate_targets(
    project: Project, targets: object, summary_ids: Collection[str] | None = None
) -> list[str] | None:
    """``targets`` as a de-duplicated id list, or ``None`` when not requested.

    Raises :class:`InvalidScheduleInput` for a bare string, a non-string member, an id
    the project does not have, or more than ``MC_TARGET_CAP`` distinct ids.
    """
    if targets is None:
        return None
    if isinstance(targets, (str, bytes)) or not isinstance(targets, Sequence):
        raise InvalidScheduleInput("targets must be a sequence of task ids or None.")
    ids: list[str] = []
    seen: set[str] = set()
    for tid in targets:
        if not isinstance(tid, str):
            raise InvalidScheduleInput(
                f"targets must contain task id strings (got {_short_repr(tid, 40)})."
            )
        if tid not in seen:
            seen.add(tid)
            ids.append(tid)
    if len(ids) > MC_TARGET_CAP:
        raise InvalidScheduleInput(
            f"targets lists {len(ids):,} tasks; at most MC_TARGET_CAP={MC_TARGET_CAP} "
            "may be requested in one simulation."
        )
    summarized = [tid for tid in ids if summary_ids and tid in summary_ids]
    if summarized:
        raise InvalidScheduleInput(
            f"targets name {_short_repr(summarized[0])}, a summary in children_map; "
            "request its leaf tasks."
        )
    known = {t.id for t in project.tasks}
    missing = [tid for tid in ids if tid not in known]
    if missing:
        raise InvalidScheduleInput(f"targets name unknown task ids: {_short_list(missing[:5])}")
    return ids


class _TargetCollector:
    """Keeps the requested columns' per-run finishes across chunks (#4135).

    Two ``(runs, k)`` float64 matrices — the shown-day offset and the working-time
    position, both already on the reference ruler — so the memory is bounded by
    ``MC_TARGET_CAP`` columns, not by the project.
    """

    def __init__(self, ids: list[str], task_idx: dict[str, int], runs: int) -> None:
        self.ids = ids
        self.cols = np.asarray([task_idx[tid] for tid in ids], dtype=np.intp)
        self.shown = np.empty((runs, len(ids)), dtype=np.float64)
        self.position = np.empty((runs, len(ids)), dtype=np.float64)
        self._verbatim: dict[int, int] = {}  # column -> ordinal of its verbatim day

    def note_verbatim(self, decided: dict[int, int]) -> None:
        """Record the columns shown on their non-working ``actual_start``, once every chunk ran.

        The offset index holds working days only, so such a column carries the working
        day before and the date itself has to floor the reading, as it floors the
        project finish (#4175). Runs not shown on that day finish after it, so one
        floor per column is exact. The chunks recorded the column at its next-working-
        day reading, since no chunk can tell whether every run is shown on the actual
        (#5269); the working day before is the column's working-time position, which
        was recorded alongside it on the same ruler.
        """
        for j, col in enumerate(self.cols.tolist()):
            ordinal = decided.get(col)
            if ordinal is not None:
                self._verbatim[col] = ordinal
                self.shown[:, j] = self.position[:, j]

    def add(self, lo: int, hi: int, ef_ref: np.ndarray, wt_ref: np.ndarray) -> None:
        """Copy this chunk's target columns out before the chunk is dropped."""
        self.shown[lo:hi] = ef_ref[:, self.cols]
        self.position[lo:hi] = wt_ref[:, self.cols]

    def result(
        self,
        percentiles: Callable[[np.ndarray, np.ndarray, date | None], list[tuple[date, bool]]],
        distribution: Callable[[np.ndarray, date | None], list[date]],
        completed: dict[str, tuple[date, bool]],
        project: list[tuple[date, bool]],
        check: Callable[[], None] = lambda: None,
    ) -> dict[str, TargetForecast]:
        """One :class:`TargetForecast` per target, in request order.

        ``percentiles(position, shown, floor)`` is the project-level reader, given the
        target's own finish floor (never the project's); ``distribution(offsets,
        floor)`` maps the shown offsets to their sorted days. ``completed`` maps a
        completed target to its recorded finish and edge-of-day reading, reported
        verbatim at every level: the offset ruler cannot hold a recorded finish on a
        non-working day.

        ``project`` is the project's P50/P80/P95 reading, which caps each open
        target's. In every run the target's working-time position and shown day are at
        or before the project's, but the reader picks a shown day from the runs *at*
        the percentile's position, and that set differs between one column and the
        maximum over all of them. So a target could read the start of a Monday while
        the project reads the end of the Friday before it: one working instant, and a
        later date. The capped reading is still at or after the target's own position,
        but with one calendar it can sit ahead of ``distribution``'s own quantile. With
        several it cannot: the project's reading is held at or after its own quantile by
        shown day, which no target's exceeds. It can still be a gap day no run reports
        (the "Limit" on :func:`_mc_percentiles`); a capped target then shows that day,
        even one its own calendar does not work.
        """
        out: dict[str, TargetForecast] = {}
        runs = self.shown.shape[0]
        for j, tid in enumerate(self.ids):
            check()
            pinned = completed.get(tid)
            if pinned is not None:
                reading = Percentile(date=pinned[0], at_day_start=pinned[1])
                out[tid] = TargetForecast(
                    task_id=tid,
                    percentiles={50: reading, 80: reading, 95: reading},
                    distribution=[pinned[0]] * runs,
                )
                continue
            ordinal = self._verbatim.get(int(self.cols[j]))
            floor = None if ordinal is None else date.fromordinal(ordinal)
            levels = percentiles(self.position[:, j], self.shown[:, j], floor)
            # The start of a day precedes its end: order by (date, not at_day_start).
            levels = [
                min(own, cap, key=lambda r: (r[0], not r[1]))
                for own, cap in zip(levels, project, strict=True)
            ]
            out[tid] = TargetForecast(
                task_id=tid,
                percentiles={
                    q: Percentile(date=d, at_day_start=s)
                    for q, (d, s) in zip((50, 80, 95), levels, strict=True)
                },
                distribution=distribution(self.shown[:, j], floor),
            )
        return out
