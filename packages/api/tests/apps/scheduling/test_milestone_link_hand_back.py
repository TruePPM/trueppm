"""The API hands a milestone's link instant back to the engine (#5089).

The CPM write-back persists the engine's ``milestone_link_on`` and the next recalc
passes it back as ``live_link_on``; that is what keeps a signed-off milestone's
lagged successors from moving when a completed predecessor's lag or recorded
finish is edited (the engine half is pinned in the scheduler's
``test_closed_milestone_link_hand_back.py``).
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest

from trueppm_api.apps.projects.models import (
    Calendar,
    DeliveryMode,
    Dependency,
    Project,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.services import clear_uncommitted_cpm_output
from trueppm_api.apps.scheduling import tasks as sched_tasks
from trueppm_api.apps.scheduling.answer_stamp import stamp_answer
from trueppm_api.apps.scheduling.services import build_sched_tasks
from trueppm_api.apps.scheduling.tasks import _CPM_WRITE_FIELDS
from trueppm_api.apps.scheduling.views import _build_cpm_sched_project

pytestmark = pytest.mark.django_db


@pytest.fixture
def project() -> Project:
    return Project.objects.create(name="Hand-back", start_date=date(2026, 3, 2))


def test_a_milestone_hands_back_its_persisted_link_instant(project: Project) -> None:
    milestone = Task.objects.create(
        project=project,
        name="M",
        duration=0,
        is_milestone=True,
        delivery_mode=DeliveryMode.MILESTONE,
        milestone_link_on=date(2026, 3, 8),
        percent_complete=100,
        actual_start=date(2026, 3, 9),
        actual_finish=date(2026, 3, 9),
    )
    work = Task.objects.create(project=project, name="W", duration=2)
    # A stray value on work is never handed back: the engine reads it only on a
    # milestone, and the converter does not pass it at all.
    Task.objects.filter(pk=work.pk).update(milestone_link_on=date(2026, 3, 8))
    work.refresh_from_db()
    by_name = {t.name: t for t in build_sched_tasks([milestone, work], suggest_approve=False)}
    assert by_name["M"].live_link_on == date(2026, 3, 8)
    assert by_name["W"].live_link_on is None


def test_an_open_milestone_hands_back_nothing(project: Project) -> None:
    """The engine reads the hand-back only on a closed milestone, so it is not passed.

    Passing it on an open one would change the engine document, and with it the
    input_hash and the Monte Carlo seed, of every project with a milestone.
    """
    milestone = Task.objects.create(
        project=project,
        name="M",
        duration=0,
        is_milestone=True,
        delivery_mode=DeliveryMode.MILESTONE,
        milestone_link_on=date(2026, 3, 8),
    )
    [sched] = build_sched_tasks([milestone], suggest_approve=False)
    assert sched.live_link_on is None
    assert "live_link_on" not in sched.to_dict()


def test_an_unscheduled_milestone_hands_back_nothing(project: Project) -> None:
    milestone = Task.objects.create(
        project=project,
        name="M",
        duration=0,
        is_milestone=True,
        delivery_mode=DeliveryMode.MILESTONE,
    )
    [sched] = build_sched_tasks([milestone], suggest_approve=False)
    assert sched.live_link_on is None


def test_the_write_back_persists_the_link_instant() -> None:
    assert {"milestone_link_on", "milestone_link_at_day_end"} <= set(_CPM_WRITE_FIELDS)


@pytest.mark.parametrize("engine_has_the_field", [True, False])
def test_the_link_edge_is_handed_back_only_on_a_closed_milestone(
    project: Project, monkeypatch: pytest.MonkeyPatch, engine_has_the_field: bool
) -> None:
    """The edge rides with the midnight, and never reaches an engine without the field.

    The API's declared floor admits a published engine whose ``Task`` refuses the
    keyword, so there it is left out and the schedule is what that engine gives today.
    """
    import trueppm_scheduler.models as engine_models

    if not engine_has_the_field:
        real = engine_models.Task

        class OlderTask:
            def __new__(cls, **kwargs: Any) -> Any:
                assert "live_link_at_day_end" not in kwargs
                return real(**kwargs)

        monkeypatch.setattr(engine_models, "Task", OlderTask)
    common: dict[str, Any] = {
        "project": project,
        "duration": 0,
        "is_milestone": True,
        "delivery_mode": DeliveryMode.MILESTONE,
        "milestone_link_on": date(2026, 2, 28),
        "milestone_link_at_day_end": True,
    }
    day = date(2026, 3, 2)
    closed = Task.objects.create(
        name="closed", percent_complete=100, actual_start=day, actual_finish=day, **common
    )
    still_open = Task.objects.create(name="open", **common)
    by_name = {t.name: t for t in build_sched_tasks([closed, still_open], suggest_approve=False)}
    assert by_name["closed"].live_link_on == date(2026, 2, 28)
    assert by_name["closed"].live_link_at_day_end is engine_has_the_field
    assert "live_link_at_day_end" not in by_name["open"].to_dict()


# ``A (1d) -FS+lag-> M (0d) -FS+2d-> B (1d)`` on Mon-Fri, project start Mon 03-02,
# data date Mon 03-09 (so "today" does not floor B). Live, lag 0: A ends Fri 03-06,
# M links from Sat 03-07 00:00, B = Sat + 2 calendar days = Mon 03-09. Lag 1: M links
# from Sun 03-08, B Tue 03-10. Worked in the scheduler's
# ``test_closed_milestone_link_hand_back.py``.
MON = date(2026, 3, 9)
TUE = date(2026, 3, 10)


def _network(lag: int) -> tuple[Project, dict[str, Task], Dependency]:
    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(
        name="Repro",
        start_date=date(2026, 3, 2),
        status_date=MON,
        calendar=calendar,
    )
    a = Task.objects.create(
        project=project,
        name="A",
        duration=1,
        wbs_path="1",
        percent_complete=100,
        actual_start=date(2026, 3, 6),
        actual_finish=date(2026, 3, 6),
    )
    m = Task.objects.create(
        project=project,
        name="M",
        duration=0,
        wbs_path="2",
        is_milestone=True,
        delivery_mode=DeliveryMode.MILESTONE,
    )
    b = Task.objects.create(project=project, name="B", duration=1, wbs_path="3")
    edge = Dependency.objects.create(predecessor=a, successor=m, lag=lag)
    Dependency.objects.create(predecessor=m, successor=b, lag=2)
    return project, {"A": a, "M": m, "B": b}, edge


def _reload(tasks: dict[str, Task]) -> dict[str, Task]:
    return {k: Task.objects.get(pk=t.pk) for k, t in tasks.items()}


def _sign_off(m: Task) -> None:
    Task.objects.filter(pk=m.pk).update(percent_complete=100, actual_start=MON, actual_finish=MON)


@pytest.mark.parametrize(
    ("live_lag", "handed", "b_live"), [(0, date(2026, 3, 7), MON), (1, date(2026, 3, 8), TUE)]
)
def test_signed_off_successor_survives_a_completed_predecessor_edit(
    live_lag: int, handed: date, b_live: date
) -> None:
    """The issue's repro through the API: persisted, handed back, and inert to edits.

    (i) the first recalc persists M's link instant; (ii) once M is signed off on its
    shown day, editing the completed predecessor's lag and then its recorded finish
    leaves B where it was on the second and third recalc. Without the hand-back the
    lag edit moved B by a working day (lag 0 -> 1: Mon -> Tue).
    """
    project, tasks, edge = _network(live_lag)
    sched_tasks._run_schedule(str(project.pk))
    got = _reload(tasks)
    assert got["M"].milestone_link_on == handed
    assert got["B"].early_start == b_live

    _sign_off(tasks["M"])
    sched_tasks._run_schedule(str(project.pk))
    assert _reload(tasks)["B"].early_start == b_live

    Dependency.objects.filter(pk=edge.pk).update(lag=1 - live_lag)
    sched_tasks._run_schedule(str(project.pk))
    got = _reload(tasks)
    assert got["B"].early_start == b_live
    assert got["M"].milestone_link_on == handed

    Task.objects.filter(pk=tasks["A"].pk).update(
        actual_start=date(2026, 3, 5), actual_finish=date(2026, 3, 5)
    )
    sched_tasks._run_schedule(str(project.pk))
    assert _reload(tasks)["B"].early_start == b_live


def test_without_the_persisted_hand_back_the_lag_edit_moves_the_successor() -> None:
    """Negative control: null the column before the edit and B moves (#4690 reading)."""
    project, tasks, edge = _network(0)
    sched_tasks._run_schedule(str(project.pk))
    _sign_off(tasks["M"])
    Task.objects.filter(pk=tasks["M"].pk).update(milestone_link_on=None)
    Dependency.objects.filter(pk=edge.pk).update(lag=1)
    sched_tasks._run_schedule(str(project.pk))
    assert _reload(tasks)["B"].early_start == TUE


@pytest.mark.parametrize(
    "stale",
    [{"milestone_link_on": None}, {"milestone_link_at_day_end": True}],
    ids=lambda s: next(iter(s)),
)
def test_a_link_only_change_is_written_but_not_shipped(
    monkeypatch: pytest.MonkeyPatch, stale: dict[str, Any]
) -> None:
    """A row whose only change is the hand-back is written, takes no sync_seq, ships no delta.

    The column is on no serializer and in no sync payload. This is also the shape of
    the first recalc after the upgrade, which fills the column on every milestone.
    """
    project, tasks, _ = _network(0)
    sched_tasks._run_schedule(str(project.pk))
    Task.objects.filter(pk=tasks["M"].pk).update(**stale)
    before = _reload(tasks)

    shipped: list[list[Any]] = []
    real = sched_tasks._member_cpm_delta

    def _spy(moved: list[Any], float_only: set[str] | None = None) -> Any:
        shipped.append(list(moved))
        return real(moved, float_only)

    monkeypatch.setattr(sched_tasks, "_member_cpm_delta", _spy)
    sched_tasks._run_schedule(str(project.pk))

    after = _reload(tasks)
    assert after["M"].milestone_link_on == date(2026, 3, 7)
    # The data date holds M on Monday, so its Saturday link reads as a start of day.
    assert after["M"].milestone_link_at_day_end is False
    assert [t.pk for rows in shipped for t in rows] == []
    assert {k: t.sync_seq for k, t in after.items()} == {k: t.sync_seq for k, t in before.items()}
    assert after["B"].early_start == before["B"].early_start


def test_open_milestones_keep_the_engine_document_across_the_first_recalc() -> None:
    """A project with only open milestones keeps its input_hash (and Monte Carlo seed).

    The first recalc after the upgrade fills ``milestone_link_on``; the engine
    document built afterwards is the one built before, because the hand-back is
    passed only on a closed milestone.
    """
    project, tasks, _ = _network(0)
    Task.objects.filter(pk=tasks["A"].pk).update(
        percent_complete=0, actual_start=None, actual_finish=None
    )

    def _doc() -> str:
        # The production path: the derivation views build the whole engine project with
        # ``_build_cpm_sched_project`` and stamp ``input_hash`` over
        # ``sched_project.to_dict()`` through ``stamp_answer``; the Monte Carlo seed is
        # derived from the same document.
        sched_project = _build_cpm_sched_project(project, str(project.pk))
        stamped = stamp_answer({}, engine_inputs=sched_project.to_dict())
        return str(stamped["_provenance"]["input_hash"])

    # A project scheduled before the upgrade: every output set, the new column null.
    sched_tasks._run_schedule(str(project.pk))
    Task.objects.filter(project=project).update(milestone_link_on=None)
    first = _doc()
    sched_tasks._run_schedule(str(project.pk))
    assert Task.objects.get(pk=tasks["M"].pk).milestone_link_on is not None
    assert _doc() == first
    # Negative control: once M is signed off, the hand-back is in the document.
    _sign_off(tasks["M"])
    signed = _doc()
    Task.objects.filter(pk=tasks["M"].pk).update(milestone_link_on=None)
    assert _doc() != signed


def test_clearing_uncommitted_output_clears_the_hand_back() -> None:
    project, tasks, _ = _network(0)
    sched_tasks._run_schedule(str(project.pk))
    row = Task.objects.get(pk=tasks["M"].pk)
    assert row.milestone_link_on is not None
    Task.objects.filter(pk=row.pk).update(milestone_link_at_day_end=True)
    # Groomed out of the committed set, the row must not hand back a stale midnight.
    Task.objects.filter(pk=tasks["M"].pk).update(status=TaskStatus.BACKLOG)
    clear_uncommitted_cpm_output(Task, project_ids=[project.pk])
    row = Task.objects.get(pk=tasks["M"].pk)
    assert row.milestone_link_on is None
    assert row.milestone_link_at_day_end is False


def test_closing_a_milestone_ahead_of_open_work_moves_nothing() -> None:
    """#4740 through the API: M closed on its shown day while its predecessor A is open.

    ``A (3d, open) -FS+1-> M (0d) -FS+2-> B (1d)``. The live recalc persists M's link
    instant; closing M on the day it was shown, with A still open, hands that instant
    back, so B and the project finish stay where the live run put them. Without the
    hand-back M would link from the start of its recorded day and B would move.
    """
    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(
        name="Open pred",
        start_date=date(2026, 8, 3),
        status_date=date(2026, 8, 3),
        calendar=calendar,
    )
    a = Task.objects.create(project=project, name="A", duration=5, wbs_path="1")
    m = Task.objects.create(
        project=project,
        name="M",
        duration=0,
        wbs_path="2",
        is_milestone=True,
        delivery_mode=DeliveryMode.MILESTONE,
    )
    b = Task.objects.create(project=project, name="B", duration=1, wbs_path="3")
    Dependency.objects.create(predecessor=a, successor=m, lag=1)
    Dependency.objects.create(predecessor=m, successor=b, lag=1)
    tasks = {"A": a, "M": m, "B": b}

    sched_tasks._run_schedule(str(project.pk))
    live = _reload(tasks)
    shown = live["M"].early_start
    assert live["M"].milestone_link_on is not None
    live_finish = max(t.early_finish for t in _reload(tasks).values())

    Task.objects.filter(pk=m.pk).update(
        percent_complete=100, actual_start=shown, actual_finish=shown
    )
    sched_tasks._run_schedule(str(project.pk))
    after = _reload(tasks)
    assert after["B"].early_start == live["B"].early_start
    assert after["B"].early_finish == live["B"].early_finish
    assert after["A"].early_finish == live["A"].early_finish
    assert after["M"].milestone_link_on == live["M"].milestone_link_on
    assert max(t.early_finish for t in _reload(tasks).values()) == live_finish


# ``T1 -FS-2d-> T3``, ``T3 -FS-> T5``, ``T1 -SF-> T5``, all milestones, start Mon
# 2026-01-05. T3 is held by the project start alone: shown at the start of Monday, linked
# from Sat 01-03 00:00 read as the end of Friday. T5 has an SF link, so no project start
# holds it, and it takes that midnight and edge: the end of Fri 01-02.
def _start_day_network() -> tuple[Project, dict[str, Task]]:
    project = Project.objects.create(
        name="Start day",
        start_date=date(2026, 1, 5),
        status_date=date(2026, 1, 5),
        calendar=Calendar.objects.create(name="Standard"),
    )
    tasks = {
        name: Task.objects.create(
            project=project,
            name=name,
            duration=0,
            wbs_path=str(n),
            is_milestone=True,
            delivery_mode=DeliveryMode.MILESTONE,
        )
        for n, name in enumerate(("T1", "T3", "T5"), start=1)
    }
    for pred, succ, dep_type, lag in (
        ("T1", "T3", "FS", -2),
        ("T1", "T5", "SF", 0),
        ("T3", "T5", "FS", 0),
    ):
        Dependency.objects.create(
            predecessor=tasks[pred], successor=tasks[succ], dep_type=dep_type, lag=lag
        )
    return project, tasks


def _position(task: Task) -> tuple[Any, ...]:
    return task.early_start, task.early_finish, task.milestone_at_day_end


@pytest.mark.parametrize("edge_handed_back", [True, False])
def test_closing_a_milestone_on_the_project_start_day_moves_nothing(edge_handed_back: bool) -> None:
    """Closed on the day it is shown, ``T3`` leaves ``T5`` at the end of Friday.

    Dropping the persisted edge is the negative control: ``T5`` moves to the start of
    Monday, which is what a hand-back of the midnight alone did.
    """
    project, tasks = _start_day_network()
    sched_tasks._run_schedule(str(project.pk))
    live = _reload(tasks)
    assert _position(live["T3"]) == (date(2026, 1, 5), date(2026, 1, 5), False)
    assert (live["T3"].milestone_link_on, live["T3"].milestone_link_at_day_end) == (
        date(2026, 1, 3),
        True,
    )
    assert _position(live["T5"]) == (date(2026, 1, 2), date(2026, 1, 2), True)

    Task.objects.filter(pk=tasks["T3"].pk).update(
        percent_complete=100, actual_start=date(2026, 1, 5), actual_finish=date(2026, 1, 5)
    )
    if not edge_handed_back:
        Task.objects.filter(pk=tasks["T3"].pk).update(milestone_link_at_day_end=False)
        sched_tasks._run_schedule(str(project.pk))
        assert _position(_reload(tasks)["T5"]) == (date(2026, 1, 5), date(2026, 1, 5), False)
        return
    # Twice: the closed milestone returns the hand-back unchanged, so it holds.
    for _ in range(2):
        sched_tasks._run_schedule(str(project.pk))
        after = _reload(tasks)
        assert {k: _position(t) for k, t in after.items()} == {
            k: _position(t) for k, t in live.items()
        }
        assert after["T3"].milestone_link_at_day_end is True
