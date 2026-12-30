"""Which tasks a Monte Carlo result names as holding the date, one ranking per measure (#4134).

The engine scores every task. What the API stores and serves is bounded: a run's payload is
written to a JSON column with a size cap and sent to every reader of the forecast. So each
measure keeps its own top rows here. Cutting the list by one measure would leave the others
ranking whatever that cut happened to keep.
"""

from __future__ import annotations

from collections.abc import Collection
from typing import Any

#: Tasks kept per measure. The engine's own default for its duration-sensitivity tornado.
RISK_DRIVER_CAP = 20

#: Decimals kept on the measures #4134 added. ``index`` is served as computed.
_PLACES = 4


def _rounded(value: float | None) -> float | None:
    return None if value is None else round(value, _PLACES)


def _top_ids(rows: list[dict[str, Any]], measure: str) -> set[str]:
    scored = [r for r in rows if r.get(measure) is not None]
    scored.sort(key=lambda r: (-r[measure], r["task_id"]))
    return {r["task_id"] for r in scored[:RISK_DRIVER_CAP]}


def risk_driver_fields(result: dict[str, Any], own_task_ids: Collection[str]) -> dict[str, Any]:
    """The ``sensitivity`` and ``criticality`` lists of one ``MonteCarloResult.to_dict()``.

    ``sensitivity`` keeps the engine's order, by ``index`` descending, and so starts with the
    same rows it always had. A task outside that first ``RISK_DRIVER_CAP`` is kept when it is
    that high by ``ssi`` or ``cruciality``.

    ``criticality`` ranks tasks by how often they are on the critical path. It is a list of
    its own because it covers tasks ``sensitivity`` cannot hold: one with a fixed duration
    has no correlation, and can still drive every run. ``own_task_ids`` limits it to the
    project's own tasks. Ties are common (a chain is critical in every run), and the more
    sensitive task goes first. A task never critical is left out.

    An engine released before #4134 reports none of this, and then ``criticality`` is absent
    and each row is as that engine wrote it.
    """
    rows: list[dict[str, Any]] = list(result.get("sensitivity") or [])
    kept = {r["task_id"] for r in rows[:RISK_DRIVER_CAP]}
    kept |= _top_ids(rows, "ssi") | _top_ids(rows, "cruciality")
    measures = ("criticality_index", "ssi", "cruciality")
    out: dict[str, Any] = {
        "sensitivity": [
            {k: _rounded(v) if k in measures else v for k, v in row.items()}
            for row in rows
            if row["task_id"] in kept
        ]
    }
    shares: dict[str, float] | None = result.get("criticality_index")
    if shares is None:
        return out
    index_of = {r["task_id"]: r["index"] for r in rows}
    ranked = sorted(
        (tid for tid, share in shares.items() if share > 0 and tid in own_task_ids),
        key=lambda tid: (-shares[tid], -index_of.get(tid, 0.0), tid),
    )
    out["criticality"] = [
        {"task_id": tid, "criticality_index": _rounded(shares[tid])}
        for tid in ranked[:RISK_DRIVER_CAP]
    ]
    return out
