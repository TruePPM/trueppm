"""The sprint-close reforecast's Monte Carlo basis (ADR-0106 §3.2, #953).

``test_milestone_reforecast.py`` covers the velocity band. This file covers the
upgrade: with two or more closed sprints and the remaining bound stories linked
into the milestone, P50/P80 come from the agile-aware simulation, and every case
the simulation could not honestly price stays on the band.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date, timedelta
from typing import Any
from unittest.mock import patch

import pytest
import trueppm_scheduler
from celery.exceptions import SoftTimeLimitExceeded
from django.contrib.auth import get_user_model
from django.utils import timezone
from trueppm_scheduler import SimulationCapExceeded
from trueppm_scheduler.models import DeliveryMode as SchedDeliveryMode

from tests.on_commit import capture_on_commit_callbacks
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import Notification, NotificationEventType
from trueppm_api.apps.projects.models import (
    Calendar,
    DeliveryMode,
    Dependency,
    ForecastBasis,
    ForecastConfidence,
    ForecastSnapshot,
    Project,
    Sprint,
    SprintCloseRequest,
    SprintCloseRequestStatus,
    SprintState,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.services import (
    notify_milestone_forecast_shift,
    reforecast_bound_milestone,
)
from trueppm_api.apps.projects.tasks import close_sprint
from trueppm_api.apps.scheduling.views import _mc_input_seed

pytestmark = pytest.mark.django_db

User = get_user_model()


@pytest.fixture
def project() -> Project:
    return Project.objects.create(
        name="Agile",
        start_date=date(2026, 4, 1),
        # Pinned data date: an unset one reads today, which would move the dates.
        status_date=date(2026, 4, 1),
        calendar=Calendar.objects.create(name="Std"),
    )


def _closed_sprint(project: Project, *, points: int, days_ago: int) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name=f"Past {days_ago}",
        start_date=date(2026, 1, 1),
        finish_date=date(2026, 1, 14),
        state=SprintState.COMPLETED,
        completed_points=points,
        completed_task_count=points,
        closed_at=timezone.now() - timedelta(days=days_ago),
    )


def _history(project: Project) -> None:
    """Two closed sprints, 30 then 20 points (newest is the 20)."""
    _closed_sprint(project, points=30, days_ago=30)
    _closed_sprint(project, points=20, days_ago=15)


def _bound(
    project: Project,
    *,
    stories: int = 3,
    points: int = 20,
    linked: bool = True,
    mode: str = DeliveryMode.SCRUM,
    state: str = SprintState.PLANNED,
    status: str = TaskStatus.IN_PROGRESS,
) -> tuple[Task, Sprint, list[Task]]:
    """A milestone with a bound sprint whose stories are (optionally) linked into it."""
    milestone = Task.objects.create(
        project=project,
        name="Gate",
        duration=0,
        is_milestone=True,
        early_finish=date(2026, 5, 1),
        wbs_path="1",
    )
    sprint = Sprint.objects.create(
        project=project,
        name="Bound",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=state,
        target_milestone=milestone,
    )
    tasks = [
        Task.objects.create(
            project=project,
            name=f"Story {n}",
            sprint=sprint,
            story_points=points,
            delivery_mode=mode,
            status=status,
            wbs_path=str(n + 2),
        )
        for n in range(stories)
    ]
    if linked:
        for story in tasks:
            Dependency.objects.create(predecessor=story, successor=milestone, dep_type="FS")
    return milestone, sprint, tasks


@contextmanager
def _capturing_engine(
    results: list[Any] | None = None,
) -> Iterator[list[tuple[Any, dict[str, Any]]]]:
    """Record each ``monte_carlo()`` call (and its result) and still run it."""
    calls: list[tuple[Any, dict[str, Any]]] = []
    real = trueppm_scheduler.monte_carlo

    def spy(sched_project: Any, **kwargs: Any) -> Any:
        calls.append((sched_project, kwargs))
        result = real(sched_project, **kwargs)
        if results is not None:
            results.append(result)
        return result

    with patch("trueppm_scheduler.monte_carlo", spy):
        yield calls


def _assert_band(snapshot: ForecastSnapshot | None) -> None:
    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.VELOCITY_BAND
    # The band is still a range: avg 25, sd 7, sixty points left.
    assert snapshot.p50 == date(2026, 5, 1)
    assert snapshot.p80 is not None and snapshot.p80 > snapshot.p50


def _digests() -> list[str]:
    """Bodies of the forecast-shift notifications sent so far."""
    return list(
        Notification.objects.filter(
            event_type=NotificationEventType.MILESTONE_FORECAST_SHIFTED
        ).values_list("body", flat=True)
    )


def _reforecast_and_notify(milestone: Task, sprint: Sprint) -> ForecastSnapshot:
    with capture_on_commit_callbacks(execute=True):
        snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)
        assert snapshot is not None
        notify_milestone_forecast_shift(snapshot, sprint)
    return snapshot


def _pm(project: Project) -> None:
    """A member who receives the forecast-shift notification."""
    owner = User.objects.create_user(username="pm", password="pw")
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)


def test_linked_stories_are_simulated_from_the_sprint_history(project: Project) -> None:
    _history(project)
    milestone, _sprint, stories = _bound(project)

    with _capturing_engine() as calls:
        snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    # The engine received the team's real history and the stories as SCRUM work.
    assert len(calls) == 1
    sched_project, kwargs = calls[0]
    assert sched_project.velocity_samples == [20.0, 30.0]  # newest close first
    assert sched_project.sprint_length_days == 10  # 14 calendar days on a 5-day week
    by_id = {t.id: t for t in sched_project.tasks}
    for story in stories:
        assert by_id[str(story.pk)].delivery_mode == SchedDeliveryMode.SCRUM
        assert by_id[str(story.pk)].story_points == 20.0
    assert kwargs["targets"] == [str(milestone.pk)]

    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.MONTE_CARLO
    # The simulated finish, not the stored one with a penalty added: sixty points
    # at 20-30 a sprint from the 1 April data date land well inside May or later,
    # and every run is at least three sprints.
    assert snapshot.p50 is not None and snapshot.p80 is not None
    assert date(2026, 4, 1) < snapshot.p50 <= snapshot.p80
    assert snapshot.cpm_finish == date(2026, 5, 1)
    # The team pace band is still recorded, and graded from the same history.
    assert (snapshot.velocity_low, snapshot.velocity_high) == (18, 32)
    assert snapshot.confidence == ForecastConfidence.MEDIUM


def test_the_snapshot_takes_the_engines_target_dates_not_the_band(project: Project) -> None:
    _history(project)
    milestone, _sprint, _stories = _bound(project)
    # The same inputs held on the band, so "not the band" is a measured difference.
    with patch(
        "trueppm_api.apps.scheduling.milestone_mc.simulate_milestone_forecast",
        return_value=None,
    ):
        band = reforecast_bound_milestone(milestone.pk, broadcast=False)
    results: list[Any] = []

    with _capturing_engine(results) as calls:
        snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    assert band is not None and snapshot is not None
    target = results[0].targets[str(milestone.pk)]
    assert (snapshot.p50, snapshot.p80) == (target.p50, target.p80)
    assert (snapshot.p50, snapshot.p80) != (band.p50, band.p80)
    # The request path's seed: identical inputs must draw identical dates, or a
    # recompute that changed nothing would read as a shifted forecast.
    sched_project, kwargs = calls[0]
    assert kwargs["seed"] == _mc_input_seed(sched_project, kwargs["runs"])


def test_a_saturated_simulation_is_low_confidence(project: Project) -> None:
    """A run out of simulated sprints makes both dates lower bounds, not estimates."""
    _history(project)
    milestone, _sprint, _stories = _bound(project)
    real = trueppm_scheduler.monte_carlo

    def saturating(sched_project: Any, **kwargs: Any) -> Any:
        result = real(sched_project, **kwargs)
        result.velocity_saturated_runs = 1
        return result

    with patch("trueppm_scheduler.monte_carlo", saturating):
        snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.MONTE_CARLO
    # MEDIUM for the same history when no run saturates (first test above).
    assert snapshot.confidence == ForecastConfidence.LOW


def test_a_history_the_engine_cannot_use_stays_on_the_band(project: Project) -> None:
    """Without a pace the engine prices stories at placeholder durations, not sprints."""
    _closed_sprint(project, points=0, days_ago=30)
    _closed_sprint(project, points=0, days_ago=15)
    milestone, _sprint, _stories = _bound(project)

    snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.VELOCITY_BAND
    assert snapshot.p50 == snapshot.p80 == date(2026, 5, 1)


def test_a_milestone_not_yet_dated_still_gets_a_graded_simulation(project: Project) -> None:
    """A promoted milestone has no early_finish, so no band, until the first CPM pass."""
    _history(project)
    milestone, _sprint, _stories = _bound(project)
    Task.objects.filter(pk=milestone.pk).update(early_finish=None)

    snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.MONTE_CARLO
    assert snapshot.cpm_finish is None and snapshot.p50 is not None
    assert snapshot.confidence == ForecastConfidence.MEDIUM


def test_below_two_closed_sprints_stays_on_the_band(project: Project) -> None:
    _closed_sprint(project, points=20, days_ago=15)
    milestone, _sprint, _stories = _bound(project)

    with _capturing_engine() as calls:
        snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    assert calls == []
    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.VELOCITY_BAND
    assert snapshot.p50 == snapshot.p80 == date(2026, 5, 1)
    assert snapshot.confidence == ForecastConfidence.LOW


def test_stories_not_linked_to_the_milestone_stay_on_the_band(project: Project) -> None:
    """A milestone promoted from a sprint has no links: a run would call its date certain."""
    _history(project)
    milestone, _sprint, _stories = _bound(project, linked=False)

    with _capturing_engine() as calls:
        _assert_band(reforecast_bound_milestone(milestone.pk, broadcast=False))
    assert calls == []


def test_one_unlinked_story_is_enough_to_stay_on_the_band(project: Project) -> None:
    _history(project)
    milestone, sprint, _stories = _bound(project)
    Task.objects.create(
        project=project,
        name="Loose",
        sprint=sprint,
        story_points=5,
        delivery_mode=DeliveryMode.SCRUM,
        status=TaskStatus.IN_PROGRESS,
        wbs_path="9",
    )

    with _capturing_engine() as calls:
        _assert_band(reforecast_bound_milestone(milestone.pk, broadcast=False))
    assert calls == []


def test_stories_linked_through_another_task_are_simulated(project: Project) -> None:
    _history(project)
    milestone, _sprint, stories = _bound(project, stories=1, points=60, linked=False)
    sign_off = Task.objects.create(project=project, name="Sign-off", duration=2, wbs_path="8")
    Dependency.objects.create(predecessor=stories[0], successor=sign_off, dep_type="FS")
    Dependency.objects.create(predecessor=sign_off, successor=milestone, dep_type="FS")

    snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.MONTE_CARLO
    # The sign-off has no sprint, so the unmodeled flag still caps confidence.
    assert snapshot.unmodeled_dependency is True
    assert snapshot.confidence == ForecastConfidence.LOW


def test_stories_still_in_backlog_status_are_simulated(project: Project) -> None:
    """Sprint planning sets the sprint and leaves the status at BACKLOG (#953)."""
    _history(project)
    milestone, _sprint, stories = _bound(project, status=TaskStatus.BACKLOG)
    # Backlog work no sprint committed stays out, linked or not.
    parked = Task.objects.create(
        project=project,
        name="Parked",
        story_points=8,
        delivery_mode=DeliveryMode.SCRUM,
        status=TaskStatus.BACKLOG,
        wbs_path="9",
    )
    Dependency.objects.create(predecessor=parked, successor=milestone, dep_type="FS")

    with _capturing_engine() as calls:
        snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.MONTE_CARLO
    simulated = {t.id: t for t in calls[0][0].tasks}
    for story in stories:
        assert simulated[str(story.pk)].story_points == 20.0
    assert str(parked.pk) not in simulated


def test_an_unlinked_backlog_status_story_stays_on_the_band(project: Project) -> None:
    _history(project)
    milestone, _sprint, _stories = _bound(project, status=TaskStatus.BACKLOG, linked=False)

    _assert_band(reforecast_bound_milestone(milestone.pk, broadcast=False))


def test_a_recurring_task_in_the_sprint_does_not_force_the_band(project: Project) -> None:
    """No schedule or simulation holds a recurring row, so it is never upstream."""
    _history(project)
    milestone, sprint, _stories = _bound(project)
    Task.objects.create(
        project=project,
        name="Standup",
        sprint=sprint,
        story_points=1,
        delivery_mode=DeliveryMode.SCRUM,
        is_recurring=True,
        duration=1,
        wbs_path="9",
    )

    snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.MONTE_CARLO


def test_a_story_with_a_subtask_stays_on_the_band(project: Project) -> None:
    """The schedule holds the subtask in the story's place, so its points are not sampled."""
    _history(project)
    milestone, _sprint, stories = _bound(project)
    Task.objects.create(
        project=project,
        name="Sub",
        wbs_path=f"{stories[0].wbs_path}.1",
        is_subtask=True,
        duration=1,
    )

    with _capturing_engine() as calls:
        _assert_band(reforecast_bound_milestone(milestone.pk, broadcast=False))
    assert calls == []


def test_pointed_work_that_is_not_a_scrum_story_stays_on_the_band(project: Project) -> None:
    _history(project)
    milestone, _sprint, _stories = _bound(project, mode=DeliveryMode.KANBAN)

    with _capturing_engine() as calls:
        _assert_band(reforecast_bound_milestone(milestone.pk, broadcast=False))
    assert calls == []


def test_no_pointed_work_left_stays_on_the_band(project: Project) -> None:
    _history(project)
    milestone, _sprint, stories = _bound(project)
    Task.objects.filter(pk__in=[s.pk for s in stories]).update(
        status=TaskStatus.COMPLETE, percent_complete=100
    )

    with _capturing_engine() as calls:
        snapshot = reforecast_bound_milestone(milestone.pk, broadcast=False)

    assert calls == []
    assert snapshot is not None
    assert snapshot.basis == ForecastBasis.VELOCITY_BAND


def test_cell_cap_refusal_stays_on_the_band(project: Project, settings: Any) -> None:
    _history(project)
    milestone, _sprint, _stories = _bound(project)
    settings.MC_CELL_CAP = 1

    with _capturing_engine() as calls:
        _assert_band(reforecast_bound_milestone(milestone.pk, broadcast=False))
    assert calls == []


def test_no_simulation_slot_stays_on_the_band(project: Project) -> None:
    _history(project)
    milestone, _sprint, _stories = _bound(project)

    @contextmanager
    def busy() -> Iterator[bool]:
        yield False

    with (
        patch("trueppm_api.apps.scheduling.mc_admission.simulation_slot", busy),
        _capturing_engine() as calls,
    ):
        _assert_band(reforecast_bound_milestone(milestone.pk, broadcast=False))
    assert calls == []


@pytest.mark.parametrize(
    "raised",
    [SimulationCapExceeded("too big"), ValueError("bad input"), RuntimeError("bug")],
    ids=["cap", "invalid-input", "unexpected"],
)
def test_engine_failure_stays_on_the_band(project: Project, raised: Exception) -> None:
    _history(project)
    milestone, _sprint, _stories = _bound(project)

    with patch("trueppm_scheduler.monte_carlo", side_effect=raised):
        _assert_band(reforecast_bound_milestone(milestone.pk, broadcast=False))


def test_soft_time_limit_keeps_the_band_and_is_not_swallowed(project: Project) -> None:
    """The close has committed, so the computed band is written before the limit raises."""
    _history(project)
    milestone, _sprint, _stories = _bound(project)

    with (
        patch("trueppm_scheduler.monte_carlo", side_effect=SoftTimeLimitExceeded()),
        pytest.raises(SoftTimeLimitExceeded),
    ):
        reforecast_bound_milestone(milestone.pk, broadcast=False)
    _assert_band(ForecastSnapshot.objects.get(milestone=milestone))


def test_soft_time_limit_in_a_close_keeps_the_band(project: Project) -> None:
    owner = User.objects.create_user(username="pm", password="pw")
    _history(project)
    milestone, sprint, _stories = _bound(project, state=SprintState.ACTIVE)
    next_sprint = Sprint.objects.create(
        project=project,
        name="Next",
        start_date=date(2026, 4, 15),
        finish_date=date(2026, 4, 28),
        state=SprintState.PLANNED,
        target_milestone=milestone,
    )
    req = SprintCloseRequest.objects.create(
        sprint=sprint, requested_by=owner, carry_over_to=str(next_sprint.pk)
    )

    with (
        patch("trueppm_scheduler.monte_carlo", side_effect=SoftTimeLimitExceeded()),
        pytest.raises(SoftTimeLimitExceeded),
    ):
        close_sprint.run(str(req.pk))

    req.refresh_from_db()
    assert req.status == SprintCloseRequestStatus.COMPLETED
    snapshot = ForecastSnapshot.objects.get(milestone=milestone)
    assert snapshot.basis == ForecastBasis.VELOCITY_BAND


def test_closing_a_sprint_records_a_simulated_forecast(project: Project) -> None:
    owner = User.objects.create_user(username="pm", password="pw")
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    # One sprint already closed: this close supplies the second history point.
    _closed_sprint(project, points=30, days_ago=30)
    milestone, sprint, _stories = _bound(project, state=SprintState.ACTIVE)
    Task.objects.create(
        project=project,
        name="Shipped",
        sprint=sprint,
        story_points=20,
        delivery_mode=DeliveryMode.SCRUM,
        status=TaskStatus.COMPLETE,
        percent_complete=100,
        wbs_path="9",
    )
    sprint.binding_committed_snapshot = 80
    sprint.save(update_fields=["binding_committed_snapshot"])
    # Unfinished stories carry into the next sprint, which also feeds the gate.
    next_sprint = Sprint.objects.create(
        project=project,
        name="Next",
        start_date=date(2026, 4, 15),
        finish_date=date(2026, 4, 28),
        state=SprintState.PLANNED,
        target_milestone=milestone,
    )
    req = SprintCloseRequest.objects.create(
        sprint=sprint, requested_by=owner, carry_over_to=str(next_sprint.pk)
    )

    close_sprint.run(str(req.pk))

    snapshot = ForecastSnapshot.objects.get(milestone=milestone)
    assert snapshot.basis == ForecastBasis.MONTE_CARLO


def test_identical_simulated_dates_do_not_notify_again(project: Project) -> None:
    _pm(project)
    _history(project)
    milestone, sprint, _stories = _bound(project)

    first = _reforecast_and_notify(milestone, sprint)
    assert first.basis == ForecastBasis.MONTE_CARLO
    assert len(_digests()) == 1
    assert _digests()[0].endswith("Simulated from recent sprints.")

    _reforecast_and_notify(milestone, sprint)
    assert len(_digests()) == 1


def test_a_moved_simulated_date_notifies_again(project: Project) -> None:
    _pm(project)
    _history(project)
    milestone, sprint, stories = _bound(project)
    first = _reforecast_and_notify(milestone, sprint)

    # Twice the work: the simulation needs more sprints while nothing else moves.
    Task.objects.filter(pk__in=[s.pk for s in stories]).update(story_points=40)
    again = _reforecast_and_notify(milestone, sprint)

    assert first.basis == again.basis == ForecastBasis.MONTE_CARLO
    # Only the simulated dates differ, so they are what must be compared.
    assert (first.confidence, first.cpm_finish) == (again.confidence, again.cpm_finish)
    assert (first.p50, first.p80) != (again.p50, again.p80)
    assert len(_digests()) == 2


def test_a_switch_from_the_band_to_simulated_dates_notifies(project: Project) -> None:
    _pm(project)
    _history(project)
    milestone, sprint, stories = _bound(project, linked=False)
    first = _reforecast_and_notify(milestone, sprint)

    for story in stories:
        Dependency.objects.create(predecessor=story, successor=milestone, dep_type="FS")
    again = _reforecast_and_notify(milestone, sprint)

    assert (first.basis, again.basis) == (ForecastBasis.VELOCITY_BAND, ForecastBasis.MONTE_CARLO)
    assert (first.confidence, first.cpm_finish) == (again.confidence, again.cpm_finish)
    assert (first.p50, first.p80) != (again.p50, again.p80)
    # One digest per basis, each saying which produced its dates.
    assert sorted(body.rsplit(". ", 1)[-1] for body in _digests()) == [
        "Simulated from recent sprints.",
        "Velocity-based estimate.",
    ]
