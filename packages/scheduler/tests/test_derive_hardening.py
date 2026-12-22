"""Contribution-structure hardening for derive.py (#2330 — mutation survivors).

``test_derive.py`` asserts that ``derive_value(...).value`` matches the engine,
but the *explanation* — the ordered ``contributions`` list with each term's
``kind``, driving task, ``dep_type``, ``lag_days``, ``imposed_date``,
``calendar_days_added``, ``slack_days`` and ``is_binding`` flag — was largely
executed-but-unasserted (mutation survivors clustered in ``_derive_forward``,
``_derive_backward``, ``_completed_forward_contribs``, ``_derive_total_float``,
``_derive_free_float`` and ``_flag_binding``).

The ``Derivation`` is a serialized API contract (ADR-0218), so these pin the
*whole* contribution list per scenario as a golden. The expected dicts below are
captured output, not a re-implementation of the derivation arithmetic: a change
to how a value is explained must break a test on purpose.

Scenarios use the default Mon-Fri calendar and a Monday project start
(2026-03-02) so weekend snaps are explicit, and a 2-day lag so lag arithmetic is
distinguishable from the +1 FS inclusive-day offset.
"""

from __future__ import annotations

import dataclasses
from datetime import date, timedelta

import pytest

from trueppm_scheduler import Calendar, Dependency, Project, Task
from trueppm_scheduler.derive import (
    Derivation,
    DerivationContribution,
    Quantity,
    UnknownTaskError,
    _backward_pullback_binding,
    _derive_backward,
    _derive_forward,
    _forward_pullback_binding,
    derive_value,
)
from trueppm_scheduler.models import DependencyType


def _c(kind: str, **over: object) -> dict[str, object]:
    """A DerivationContribution.to_dict() with defaults, overridden per term."""
    base: dict[str, object] = {
        "kind": kind,
        "source_task_id": None,
        "source_task_name": None,
        "dep_type": None,
        "lag_days": None,
        "imposed_date": None,
        "calendar_days_added": None,
        "slack_days": None,
        "is_binding": False,
    }
    base.update(over)
    return base


def _contribs(project: Project, task_id: str, q: Quantity) -> list[dict[str, object]]:
    d = derive_value(project, task_id, q)
    # The flagged binding must be exactly the one contribution with is_binding.
    flagged = [c for c in d.contributions if c.is_binding]
    assert len(flagged) == 1
    assert d.binding is flagged[0]
    return [c.to_dict() for c in d.contributions]


def _fwd(dep_type: DependencyType, lag_days: int = 2) -> Project:
    """P →(dep_type, lag) S — explain S's forward values.

    ``lag_days`` is 2 for FS/SS/FF. SF needs a longer one: its anchor is the day
    *before* P's start (#4145, #4333) — Sun 2026-03-01, before the project even
    opens — so a 2-day lag lands under S's own duration-driven finish and the SF
    term would not bind at all, leaving nothing to assert.
    """
    return Project(
        id="pr",
        name="Pr",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="P", name="Pred", duration=timedelta(days=3)),
            Task(id="S", name="Succ", duration=timedelta(days=2)),
        ],
        dependencies=[
            Dependency(
                predecessor_id="P",
                successor_id="S",
                dep_type=dep_type,
                lag=timedelta(days=lag_days),
            )
        ],
        calendar=Calendar(),
    )


def _bwd(dep_type: DependencyType, lag_days: int = 2) -> Project:
    """T →(dep_type, lag) S — explain T's backward values.

    SF takes a longer lag for the same reason as :func:`_fwd`; with lag 2 its bound
    ties the project-finish anchor's and the term is no longer the strict driver.
    """
    return Project(
        id="pr",
        name="Pr",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="T", name="Targ", duration=timedelta(days=2)),
            Task(id="S", name="Succ", duration=timedelta(days=3)),
        ],
        dependencies=[
            Dependency(
                predecessor_id="T",
                successor_id="S",
                dep_type=dep_type,
                lag=timedelta(days=lag_days),
            )
        ],
        calendar=Calendar(),
    )


_PROJECT_START = _c("project_start", imposed_date="2026-03-02", calendar_days_added=0)


# --------------------------------------------------------------------------- #
# Forward pass: predecessor FS / SS / FF / SF (_derive_forward, _pred_forward). #
# --------------------------------------------------------------------------- #


def test_forward_fs() -> None:
    p = _fwd(DependencyType.FS)
    fs = _c(
        "predecessor_fs",
        source_task_id="P",
        source_task_name="Pred",
        dep_type="FS",
        lag_days=2,
        imposed_date="2026-03-09",
        calendar_days_added=2,
    )
    assert _contribs(p, "S", Quantity.EARLY_START) == [
        _PROJECT_START,
        {**fs, "is_binding": True},
    ]
    assert _contribs(p, "S", Quantity.EARLY_FINISH) == [
        _PROJECT_START,
        fs,
        _c("duration_from_early_start", imposed_date="2026-03-10", slack_days=2, is_binding=True),
    ]


def test_forward_ss() -> None:
    p = _fwd(DependencyType.SS)
    ss = _c(
        "predecessor_ss",
        source_task_id="P",
        source_task_name="Pred",
        dep_type="SS",
        lag_days=2,
        imposed_date="2026-03-04",
        calendar_days_added=0,
    )
    assert _contribs(p, "S", Quantity.EARLY_START) == [
        _PROJECT_START,
        {**ss, "is_binding": True},
    ]
    assert _contribs(p, "S", Quantity.EARLY_FINISH) == [
        _PROJECT_START,
        ss,
        _c("duration_from_early_start", imposed_date="2026-03-05", slack_days=2, is_binding=True),
    ]


def test_forward_ff_imposes_finish_and_pulls_start_back() -> None:
    p = _fwd(DependencyType.FF)
    ff = _c(
        "predecessor_ff",
        source_task_id="P",
        source_task_name="Pred",
        dep_type="FF",
        lag_days=2,
        imposed_date="2026-03-06",
        calendar_days_added=0,
    )
    # EF is bound by the FF term directly.
    assert _contribs(p, "S", Quantity.EARLY_FINISH) == [
        _PROJECT_START,
        {**ff, "is_binding": True},
    ]
    # ES is the EF-pullback: the FF finish drives a start below every ES candidate.
    assert _contribs(p, "S", Quantity.EARLY_START) == [
        _PROJECT_START,
        ff,
        _c(
            "early_finish_pullback",
            source_task_id="P",
            source_task_name="Pred",
            dep_type="FF",
            lag_days=2,
            imposed_date="2026-03-05",
            is_binding=True,
        ),
    ]


def test_forward_sf_imposes_finish_and_pulls_start_back() -> None:
    # P starts Mon 03-02, so a positive SF lag counts from the day that start
    # instant closes, Sun 03-01 (#4145, #4333), and + lag 4 lands on Thu 03-05 with
    # no snap.
    p = _fwd(DependencyType.SF, lag_days=4)
    sf = _c(
        "predecessor_sf",
        source_task_id="P",
        source_task_name="Pred",
        dep_type="SF",
        lag_days=4,
        imposed_date="2026-03-05",
        calendar_days_added=0,
    )
    # S's only link is SF, so the engine does not floor it at the project start
    # (#4218) and the derivation offers no project-start term for it.
    assert _contribs(p, "S", Quantity.EARLY_FINISH) == [
        {**sf, "is_binding": True},
    ]
    assert _contribs(p, "S", Quantity.EARLY_START) == [
        sf,
        _c(
            "early_finish_pullback",
            source_task_id="P",
            source_task_name="Pred",
            dep_type="SF",
            lag_days=4,
            imposed_date="2026-03-04",
            is_binding=True,
        ),
    ]


def test_forward_anchors_project_start_data_date_and_snet() -> None:
    p = Project(
        id="p4",
        name="Anchors",
        start_date=date(2026, 3, 2),
        status_date=date(2026, 3, 4),
        tasks=[
            Task(id="A", name="Alpha", duration=timedelta(days=2), planned_start=date(2026, 3, 5))
        ],
        dependencies=[],
        calendar=Calendar(),
    )
    # SNET (planned_start) wins over the earlier project-start and data-date anchors.
    assert _contribs(p, "A", Quantity.EARLY_START) == [
        _PROJECT_START,
        _c("data_date", imposed_date="2026-03-04", calendar_days_added=0),
        _c("planned_start_snet", imposed_date="2026-03-05", calendar_days_added=0, is_binding=True),
    ]


def test_forward_flag_binding_prefers_driver_over_anchor_on_tie() -> None:
    # A zero-duration predecessor + SS lag 0 makes the predecessor term impose the
    # very same date as project_start; the link (driver) must be flagged, not the anchor.
    p = Project(
        id="c4",
        name="C4",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="P", name="Pred", duration=timedelta(0)),
            Task(id="S", name="Succ", duration=timedelta(days=2)),
        ],
        dependencies=[
            Dependency(
                predecessor_id="P", successor_id="S", dep_type=DependencyType.SS, lag=timedelta(0)
            )
        ],
        calendar=Calendar(),
    )
    assert _contribs(p, "S", Quantity.EARLY_START) == [
        _c("project_start", imposed_date="2026-03-02", calendar_days_added=0),
        _c(
            "predecessor_ss",
            source_task_id="P",
            source_task_name="Pred",
            dep_type="SS",
            lag_days=0,
            imposed_date="2026-03-02",
            calendar_days_added=0,
            is_binding=True,
        ),
    ]


# --------------------------------------------------------------------------- #
# Backward pass: successor FS / SS / FF / SF (_derive_backward, _flag_binding). #
# --------------------------------------------------------------------------- #


def test_backward_fs() -> None:
    p = _bwd(DependencyType.FS)
    pf = _c("project_finish", imposed_date="2026-03-10")
    fs = _c(
        "successor_fs",
        source_task_id="S",
        source_task_name="Succ",
        dep_type="FS",
        lag_days=2,
        imposed_date="2026-03-03",
        calendar_days_added=0,
    )
    assert _contribs(p, "T", Quantity.LATE_FINISH) == [pf, {**fs, "is_binding": True}]
    assert _contribs(p, "T", Quantity.LATE_START) == [
        pf,
        fs,
        _c("duration_from_late_finish", imposed_date="2026-03-02", slack_days=2, is_binding=True),
    ]


def test_backward_ss_pulls_finish_via_late_start_duration() -> None:
    p = _bwd(DependencyType.SS)
    pf = _c("project_finish", imposed_date="2026-03-06")
    ss = _c(
        "successor_ss",
        source_task_id="S",
        source_task_name="Succ",
        dep_type="SS",
        lag_days=2,
        imposed_date="2026-03-02",
        calendar_days_added=0,
    )
    assert _contribs(p, "T", Quantity.LATE_START) == [pf, {**ss, "is_binding": True}]
    # LF is the LS-pullback branch: the SS successor drove late_start below the
    # LF-derived start, so late_finish matches no LF term and cites the driver.
    assert _contribs(p, "T", Quantity.LATE_FINISH) == [
        pf,
        ss,
        _c(
            "duration_from_late_start",
            source_task_id="S",
            source_task_name="Succ",
            dep_type="SS",
            lag_days=2,
            imposed_date="2026-03-03",
            slack_days=2,
            is_binding=True,
        ),
    ]


def test_backward_ff() -> None:
    p = _bwd(DependencyType.FF)
    pf = _c("project_finish", imposed_date="2026-03-05")
    ff = _c(
        "successor_ff",
        source_task_id="S",
        source_task_name="Succ",
        dep_type="FF",
        lag_days=2,
        imposed_date="2026-03-03",
        calendar_days_added=0,
    )
    assert _contribs(p, "T", Quantity.LATE_FINISH) == [pf, {**ff, "is_binding": True}]
    assert _contribs(p, "T", Quantity.LATE_START) == [
        pf,
        ff,
        _c("duration_from_late_finish", imposed_date="2026-03-02", slack_days=2, is_binding=True),
    ]


def test_backward_sf_pulls_finish_via_late_start_duration() -> None:
    # The inverse of the forward anchor (#4145, #4333): T's positive SF lag counts
    # from the day before its start, so S's late finish Thu 03-05 admits a start no
    # later than 03-05 + 1 - 4 days = Mon 03-02, a working day (no snap).
    p = _bwd(DependencyType.SF, lag_days=4)
    pf = _c("project_finish", imposed_date="2026-03-05")
    sf = _c(
        "successor_sf",
        source_task_id="S",
        source_task_name="Succ",
        dep_type="SF",
        lag_days=4,
        imposed_date="2026-03-02",
        calendar_days_added=0,
    )
    assert _contribs(p, "T", Quantity.LATE_START) == [pf, {**sf, "is_binding": True}]
    assert _contribs(p, "T", Quantity.LATE_FINISH) == [
        pf,
        sf,
        _c(
            "duration_from_late_start",
            source_task_id="S",
            source_task_name="Succ",
            dep_type="SF",
            lag_days=4,
            imposed_date="2026-03-03",
            slack_days=2,
            is_binding=True,
        ),
    ]


def test_backward_skips_completed_successor() -> None:
    # A done successor imposes no live backward constraint (#1819); it must not
    # appear as a term, leaving only the project-finish anchor.
    p = Project(
        id="c3",
        name="C3",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="T", name="Targ", duration=timedelta(days=2)),
            Task(
                id="Sd",
                name="SuccDone",
                duration=timedelta(days=2),
                actual_start=date(2026, 3, 2),
                actual_finish=date(2026, 3, 3),
                percent_complete=100,
            ),
        ],
        dependencies=[Dependency(predecessor_id="T", successor_id="Sd")],
        calendar=Calendar(),
    )
    assert _contribs(p, "T", Quantity.LATE_FINISH) == [
        _c("project_finish", imposed_date="2026-03-03", is_binding=True),
    ]


# --------------------------------------------------------------------------- #
# Completed tasks: _completed_forward_contribs three branches.                 #
# --------------------------------------------------------------------------- #


def _completed(**task_over: object) -> Project:
    return Project(
        id="c",
        name="C",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(
                id="A", name="Done", duration=timedelta(days=3), percent_complete=100, **task_over
            ),
            Task(id="B", name="Next", duration=timedelta(days=2)),
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        calendar=Calendar(),
    )


def test_completed_with_actual_finish_is_finish_first() -> None:
    p = _completed(actual_start=date(2026, 3, 2), actual_finish=date(2026, 3, 4))
    af = _c("actual_finish", imposed_date="2026-03-04")
    as_ = _c("actual_start", imposed_date="2026-03-02")
    # Finish-first ordering; the binding follows the requested quantity.
    assert _contribs(p, "A", Quantity.EARLY_FINISH) == [{**af, "is_binding": True}, as_]
    assert _contribs(p, "A", Quantity.EARLY_START) == [af, {**as_, "is_binding": True}]


@pytest.mark.parametrize(
    "actual_start",
    [date(2026, 1, 5), date(2026, 1, 7), None],
    ids=["split", "same-day", "finish-only"],
)
def test_split_actuals_milestone_cites_actual_finish_as_binding(actual_start: date | None) -> None:
    """Every closed milestone is pinned at actual_finish, so that is what is cited (#4458)."""
    p = Project(
        id="m",
        name="M",
        start_date=date(2026, 1, 5),
        tasks=[
            Task(
                id="M",
                name="Milestone",
                duration=timedelta(days=0),
                percent_complete=100,
                actual_start=actual_start,
                actual_finish=date(2026, 1, 7),
            )
        ],
        dependencies=[],
        calendar=Calendar(),
    )
    for q in (Quantity.EARLY_START, Quantity.EARLY_FINISH):
        d = derive_value(p, "M", q)
        assert d.binding is not None
        assert d.binding.kind == "actual_finish"
        assert d.binding.imposed_date == date(2026, 1, 7)
        starts = [c for c in d.contributions if c.kind == "actual_start"]
        if actual_start is None:
            assert starts == []
        for c in starts:
            assert not c.is_binding
            assert c.imposed_date == actual_start


def test_completed_with_actual_start_only_is_start_first() -> None:
    p = _completed(actual_start=date(2026, 3, 2))
    as_ = _c("actual_start", imposed_date="2026-03-02")
    # No finish was recorded: the finish is the three days laid forward, and says so.
    fwd = _c("duration_from_early_start", imposed_date="2026-03-04", slack_days=3)
    assert _contribs(p, "A", Quantity.EARLY_START) == [{**as_, "is_binding": True}, fwd]
    assert _contribs(p, "A", Quantity.EARLY_FINISH) == [as_, {**fwd, "is_binding": True}]


def test_completed_actual_start_only_capped_at_the_data_date_cites_it() -> None:
    """A recorded start keeps binding the start; the data date, which cut the full
    span short, binds the finish (the span would otherwise end Wed 03-04)."""
    p = dataclasses.replace(_completed(actual_start=date(2026, 3, 2)), status_date=date(2026, 3, 3))
    as_ = _c("actual_start", imposed_date="2026-03-02")
    dd = _c("data_date", imposed_date="2026-03-03", calendar_days_added=0)
    assert _contribs(p, "A", Quantity.EARLY_START) == [{**as_, "is_binding": True}, dd]
    assert _contribs(p, "A", Quantity.EARLY_FINISH) == [as_, {**dd, "is_binding": True}]
    assert derive_value(p, "A", Quantity.EARLY_FINISH).value == "2026-03-03"


def test_completed_bare_100_percent_cites_the_project_start() -> None:
    p = _completed()  # 100% complete, no recorded actuals
    ps = _c("project_start", imposed_date="2026-03-02", calendar_days_added=0)
    ef = _c("duration_from_early_start", imposed_date="2026-03-04", slack_days=3)
    assert _contribs(p, "A", Quantity.EARLY_START) == [{**ps, "is_binding": True}, ef]
    assert _contribs(p, "A", Quantity.EARLY_FINISH) == [ps, {**ef, "is_binding": True}]


def test_completed_bare_100_percent_cites_a_later_snet() -> None:
    """An SNET later than the project start is what pins the task (#4343); a
    Saturday SNET snaps to Monday and says so."""
    p = _completed(planned_start=date(2026, 3, 7))
    ps = _c("project_start", imposed_date="2026-03-02", calendar_days_added=0)
    snet = _c("planned_start_snet", imposed_date="2026-03-09", calendar_days_added=2)
    ef = _c("duration_from_early_start", imposed_date="2026-03-11", slack_days=3)
    assert _contribs(p, "A", Quantity.EARLY_START) == [ps, {**snet, "is_binding": True}, ef]
    assert _contribs(p, "A", Quantity.EARLY_FINISH) == [ps, snet, {**ef, "is_binding": True}]


def test_completed_no_actuals_capped_at_the_data_date_cites_it() -> None:
    """#4539: an SNET span past the data date is laid back to finish on it, and the
    data date (not the SNET) binds the finish; the anchors stay as context. The
    start's binding names the backed-off start the engine placed (#5079), so it
    reproduces the value, and says it came from the duration."""
    p = dataclasses.replace(
        _completed(planned_start=date(2026, 3, 11)), status_date=date(2026, 3, 12)
    )
    dd = _c("data_date", imposed_date="2026-03-12", calendar_days_added=0)
    back = _c("full_duration_backoff", imposed_date="2026-03-10", slack_days=3)
    ps = _c("project_start", imposed_date="2026-03-02", calendar_days_added=0)
    snet = _c("planned_start_snet", imposed_date="2026-03-11", calendar_days_added=0)
    assert _contribs(p, "A", Quantity.EARLY_FINISH) == [
        {**dd, "is_binding": True},
        back,
        ps,
        snet,
    ]
    assert _contribs(p, "A", Quantity.EARLY_START) == [dd, {**back, "is_binding": True}, ps, snet]
    assert derive_value(p, "A", Quantity.EARLY_START).value == "2026-03-10"


def test_completed_bare_100_percent_never_cites_its_predecessor() -> None:
    """#4343's repro, ``A(5) -> B(3, 100%) -> C(2)``: B's early start is the
    project start, and the derivation cites it with the date the project start
    actually imposes — not A's FS constraint (03-09) relabeled as the project
    start, which is what it reported while the forward pass placed B after A."""
    p = Project(
        id="r",
        name="R",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="A", name="A", duration=timedelta(days=5)),
            Task(id="B", name="B", duration=timedelta(days=3), percent_complete=100),
            Task(id="C", name="C", duration=timedelta(days=2)),
        ],
        dependencies=[
            Dependency(predecessor_id="A", successor_id="B"),
            Dependency(predecessor_id="B", successor_id="C"),
        ],
        calendar=Calendar(),
    )
    d = derive_value(p, "B", Quantity.EARLY_START)
    assert d.value == "2026-03-02"
    assert d.binding is not None
    assert d.binding.kind == "project_start"
    assert d.binding.imposed_date == date(2026, 3, 2)
    assert all(c.source_task_id is None for c in d.contributions)


def test_completed_backward_pins_late_to_early() -> None:
    p = _completed(actual_start=date(2026, 3, 2), actual_finish=date(2026, 3, 4))
    assert _contribs(p, "A", Quantity.LATE_START) == [
        _c("early_start", imposed_date="2026-03-02", is_binding=True),
        _c("early_finish", imposed_date="2026-03-04"),
    ]


# --------------------------------------------------------------------------- #
# Floats: _derive_total_float, _derive_free_float (binding + fallback).        #
# --------------------------------------------------------------------------- #


def _parallel() -> Project:
    """A→C and B→C; B floats 4 working days off the critical path."""
    return Project(
        id="p2",
        name="Para",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="A", name="Alpha", duration=timedelta(days=5)),
            Task(id="B", name="Beta", duration=timedelta(days=1)),
            Task(id="C", name="Gamma", duration=timedelta(days=1)),
        ],
        dependencies=[
            Dependency(predecessor_id="A", successor_id="C"),
            Dependency(predecessor_id="B", successor_id="C"),
        ],
        calendar=Calendar(),
    )


def test_total_float_early_and_late_start_terms() -> None:
    p = _parallel()
    d = derive_value(p, "B", Quantity.TOTAL_FLOAT)
    assert d.value == 4
    assert [c.to_dict() for c in d.contributions] == [
        _c("early_start", imposed_date="2026-03-02", slack_days=4, is_binding=True),
        _c("late_start", imposed_date="2026-03-06", is_binding=False),
    ]


def test_free_float_binding_successor_slack() -> None:
    p = _parallel()
    d = derive_value(p, "B", Quantity.FREE_FLOAT)
    assert d.value == 4
    assert [c.to_dict() for c in d.contributions] == [
        _c(
            "successor_free_slack",
            source_task_id="C",
            source_task_name="Gamma",
            dep_type="FS",
            lag_days=0,
            imposed_date="2026-03-06",
            slack_days=4,
            is_binding=True,
        ),
    ]


def test_free_float_falls_back_to_total_float_without_successors() -> None:
    p = Project(
        id="p3",
        name="NoSucc",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="A", name="Alpha", duration=timedelta(days=2)),
            Task(id="B", name="Beta", duration=timedelta(days=2)),
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        calendar=Calendar(),
    )
    d = derive_value(p, "B", Quantity.FREE_FLOAT)
    assert d.value == 0
    assert [c.to_dict() for c in d.contributions] == [
        _c("total_float", slack_days=0, is_binding=True),
    ]


# --------------------------------------------------------------------------- #
# mutmut 3.8.0 survivors (#3720): dataclass methods, ternary conditions.       #
# --------------------------------------------------------------------------- #


def _completed_then_open() -> Project:
    """A (3 days, recorded complete 3/2-3/4) → B (2 days)."""
    return Project(
        id="pc",
        name="Progress",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(
                id="A",
                name="Alpha",
                duration=timedelta(days=3),
                actual_start=date(2026, 3, 2),
                actual_finish=date(2026, 3, 4),
                percent_complete=100.0,
            ),
            Task(id="B", name="Beta", duration=timedelta(days=2)),
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        calendar=Calendar(),
    )


def test_derivation_to_dict_emits_every_key_and_a_null_binding() -> None:
    d = Derivation(
        task_id="A",
        task_name="Alpha",
        quantity="total_float",
        value=3,
        pass_="float",
        is_critical=True,
        binding=None,
        contributions=[],
    )
    assert d.to_dict() == {
        "task_id": "A",
        "task_name": "Alpha",
        "quantity": "total_float",
        "value": 3,
        "pass": "float",
        "is_critical": True,
        "binding": None,
        "contributions": [],
    }


def test_derivation_names_the_task_and_its_criticality() -> None:
    d = derive_value(_parallel(), "A", Quantity.EARLY_START)
    assert d.task_id == "A"
    assert d.task_name == "Alpha"
    assert d.is_critical is True
    off_path = derive_value(_parallel(), "B", Quantity.EARLY_START)
    assert off_path.is_critical is False


def test_unknown_task_message_names_the_id() -> None:
    try:
        derive_value(_parallel(), "ZZ", Quantity.EARLY_START)
    except UnknownTaskError as err:
        assert str(err) == "Task 'ZZ' is not in the project."
    else:  # pragma: no cover - the call above must raise
        raise AssertionError("derive_value accepted an unknown task id")


def test_project_start_snaps_on_the_tasks_own_calendar() -> None:
    # ADR-0120 D3: A works Tue-Fri, the project Mon-Fri, and the project starts on
    # a Monday. The project-start floor must snap on A's calendar (→ Tuesday, one
    # calendar day added). Snapping on the pass-level calendar would cite Monday,
    # a date the engine never used.
    p = Project(
        id="ptc",
        name="TaskCal",
        start_date=date(2026, 3, 2),
        tasks=[Task(id="A", name="Alpha", duration=timedelta(days=2), calendar_id="tue")],
        calendar=Calendar(),
        calendars={"tue": Calendar(working_days=0b0011110)},
    )
    d = derive_value(p, "A", Quantity.EARLY_START)
    assert d.value == "2026-03-03"
    assert [c.to_dict() for c in d.contributions] == [
        _c("project_start", imposed_date="2026-03-03", calendar_days_added=1, is_binding=True),
    ]


def test_completed_task_late_start_cites_its_early_start() -> None:
    d = derive_value(_completed_then_open(), "A", Quantity.LATE_START)
    assert d.value == "2026-03-02"
    assert d.binding is not None
    assert d.binding.kind == "early_start"


def test_completed_task_late_finish_cites_its_own_finish() -> None:
    d = derive_value(_completed_then_open(), "A", Quantity.LATE_FINISH)
    assert d.value == "2026-03-04"
    assert d.binding is not None
    assert d.binding.kind == "early_finish"


def test_completed_task_early_start_is_not_its_early_finish() -> None:
    d = derive_value(_completed_then_open(), "A", Quantity.EARLY_START)
    assert d.value == "2026-03-02"
    assert d.binding is not None
    assert d.binding.kind == "actual_start"


def test_unscheduled_task_derives_a_null_value_rather_than_raising() -> None:
    # ``Derivation.value`` is documented ``| None``. A task with no CPM dates (a
    # prebuilt result that never scheduled it) must yield None on every branch,
    # not an AttributeError from ``None.isoformat()``.
    cal = Calendar()
    done = Task(id="D", name="Done", duration=timedelta(days=1), actual_finish=date(2026, 3, 2))
    open_ = Task(id="O", name="Open", duration=timedelta(days=1))
    assert _derive_forward(done, [], cal, date(2026, 3, 2), None, want_finish=True)[0] is None
    assert _derive_forward(open_, [], cal, date(2026, 3, 2), None, want_finish=False)[0] is None
    assert _derive_backward(done, [], cal, date(2026, 3, 6), want_start=True)[0] is None
    assert _derive_backward(open_, [], cal, date(2026, 3, 6), want_start=False)[0] is None


def _term(sid: str, imposed: date | None, dep_type: str) -> DerivationContribution:
    return DerivationContribution(
        kind="term",
        source_task_id=sid,
        source_task_name=f"Task {sid}",
        dep_type=dep_type,
        lag_days=2,
        imposed_date=imposed,
    )


def _pullback_terms(dep_type: str) -> list[DerivationContribution]:
    # Neither extreme term is first or last, and an undated term sorts as the
    # loosest bound rather than crashing the comparison.
    return [
        _term("M", date(2026, 3, 9), dep_type),
        _term("L", date(2026, 3, 10), dep_type),
        _term("T", date(2026, 3, 6), dep_type),
        _term("N", None, dep_type),
        _term("K", date(2026, 3, 7), dep_type),
    ]


def test_forward_pullback_cites_the_tightest_finish_driver() -> None:
    # An early-finish bound is a LOWER bound, so the tightest one is the latest
    # (L, 03-10): the engine pulls the start back from max(ef_constraints). This
    # cited the earliest until #4218, when an SF-only task with several SF links
    # made the pullback the ordinary case and named the wrong link.
    task = Task(id="X", name="X", duration=timedelta(days=3), early_start=date(2026, 3, 5))
    got = _forward_pullback_binding(task, _pullback_terms("FF"))
    assert got.to_dict() == _c(
        "early_finish_pullback",
        source_task_id="L",
        source_task_name="Task L",
        dep_type="FF",
        lag_days=2,
        imposed_date="2026-03-05",
        is_binding=True,
    )


def test_forward_pullback_without_finish_terms_names_no_driver() -> None:
    task = Task(id="X", name="X", duration=timedelta(days=3), early_start=date(2026, 3, 5))
    got = _forward_pullback_binding(task, [])
    assert got.to_dict() == _c("early_finish_pullback", imposed_date="2026-03-05", is_binding=True)


def test_backward_pullback_cites_the_tightest_start_driver() -> None:
    task = Task(id="X", name="X", duration=timedelta(days=3), late_finish=date(2026, 3, 12))
    got = _backward_pullback_binding(task, _pullback_terms("SS"))
    assert got.to_dict() == _c(
        "duration_from_late_start",
        source_task_id="T",
        source_task_name="Task T",
        dep_type="SS",
        lag_days=2,
        imposed_date="2026-03-12",
        slack_days=3,
        is_binding=True,
    )


def test_backward_pullback_without_start_terms_names_no_driver() -> None:
    task = Task(id="X", name="X", duration=timedelta(days=3), late_finish=date(2026, 3, 12))
    got = _backward_pullback_binding(task, [])
    assert got.to_dict() == _c(
        "duration_from_late_start", imposed_date="2026-03-12", slack_days=3, is_binding=True
    )
