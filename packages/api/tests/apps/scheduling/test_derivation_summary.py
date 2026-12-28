"""The one-line cause of a finish states a fact, on any scheduler release (ADR-1485 D10)."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date, timedelta
from itertools import pairwise
from types import SimpleNamespace
from typing import Any

import pytest
from trueppm_scheduler.derive import ContributionKind

from trueppm_api.apps.projects.models import Calendar, Dependency, Project, Task
from trueppm_api.apps.scheduling import views as scheduling_views
from trueppm_api.apps.scheduling.derivation_summary import _constraint_sentence, finish_causes

MON = date(2026, 3, 2)
DAY = timedelta(days=1)


def _contribution(kind: str, when: date | None = MON) -> SimpleNamespace:
    return SimpleNamespace(
        kind=kind,
        imposed_date=when,
        lag_days=None,
        dep_type="FS",
        source_task_name="Design",
        slack_days=None,
    )


def _sched_task(**fields: Any) -> SimpleNamespace:
    return SimpleNamespace(
        **{"actual_start": None, "actual_finish": None, "percent_complete": 0.0, **fields}
    )


# ---------------------------------------------------------------------------
# The sentence alone, with contributions either scheduler release could send
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("kind", [k.value for k in ContributionKind] + ["a_kind_from_the_future"])
def test_every_kind_gets_a_sentence(kind: str) -> None:
    sentence = _constraint_sentence(_contribution(kind), _sched_task())
    assert "2026-03-02" in sentence
    assert sentence.endswith(".")


def test_an_unknown_kind_is_named_not_guessed_at() -> None:
    sentence = _constraint_sentence(_contribution("a_kind_from_the_future"), _sched_task())
    assert sentence == "Set to 2026-03-02 by the scheduling rule 'a_kind_from_the_future'."


@pytest.mark.parametrize("kind", ["actual_start", "actual_finish"])
@pytest.mark.parametrize("recorded", [None, MON + DAY])
def test_an_actual_that_was_not_recorded_is_never_claimed(kind: str, recorded: date | None) -> None:
    """The scheduler 0.5.0a2 cites an actual for a date it computed."""
    task = _sched_task(percent_complete=100.0, **{kind: recorded})
    assert _constraint_sentence(_contribution(kind), task) == (
        "Worked out from its duration: 2026-03-02."
    )


def test_a_recorded_actual_is_cited_as_recorded() -> None:
    task = _sched_task(percent_complete=100.0, actual_start=MON, actual_finish=MON)
    assert "recorded actual start" in _constraint_sentence(_contribution("actual_start"), task)
    assert "recorded actual finish" in _constraint_sentence(_contribution("actual_finish"), task)


@pytest.mark.parametrize(
    ("dep_type", "lag", "link"),
    [
        ("FS", 0, "finish-to-start link"),
        ("SS", 1, "start-to-start link, 1 calendar day of lag"),
        ("FF", 2, "finish-to-finish link, 2 calendar days of lag"),
        ("SF", -1, "start-to-finish link, 1 calendar day of lead"),
        ("FS", -3, "finish-to-start link, 3 calendar days of lead"),
        ("XY", None, "XY link"),
    ],
)
def test_a_predecessor_sentence_names_the_link_and_lag_in_words(
    dep_type: str, lag: int | None, link: str
) -> None:
    contribution = SimpleNamespace(
        kind="predecessor_fs",
        imposed_date=MON,
        source_task_id="p",
        source_task_name="Design",
        dep_type=dep_type,
        lag_days=lag,
    )
    assert _constraint_sentence(contribution, _sched_task()) == (
        f"Driven by 'Design' ({link}): 2026-03-02."
    )


def test_the_data_date_starts_remaining_work_but_caps_finished_work() -> None:
    contribution = _contribution("data_date")
    assert _constraint_sentence(contribution, _sched_task(percent_complete=40.0)) == (
        "Remaining work is scheduled from the data date, 2026-03-02."
    )
    assert _constraint_sentence(contribution, _sched_task(percent_complete=100.0)) == (
        "Complete with no recorded finish, so held to the data date: 2026-03-02."
    )


# ---------------------------------------------------------------------------
# Through the engine
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("fields", "data_date", "finish", "cause"),
    [
        (
            {"actual_finish": date(2026, 3, 13)},
            date(2026, 3, 16),
            date(2026, 3, 13),
            "Finished 2026-03-13 (recorded actual finish).",
        ),
        (
            {"actual_start": date(2026, 3, 4)},
            date(2026, 3, 16),
            date(2026, 3, 10),
            "Started 2026-03-04 (recorded actual start). "
            "Then 5 working day(s) of work from its start.",
        ),
        (
            {},
            date(2026, 3, 16),
            date(2026, 3, 6),
            "Starts at the project start, 2026-03-02. "
            "Then 5 working day(s) of work from its start.",
        ),
        (
            {},
            date(2026, 3, 4),
            date(2026, 3, 4),
            "Complete with no recorded finish, so held to the data date: 2026-03-04.",
        ),
    ],
    ids=["finish-only", "start-only", "no-actuals", "no-actuals-capped"],
)
def test_the_cause_of_a_completed_tasks_finish(
    fields: dict[str, date], data_date: date, finish: date, cause: str
) -> None:
    project = Project.objects.create(
        name="Causes",
        start_date=MON,
        status_date=data_date,
        calendar=Calendar.objects.create(name="Standard"),
    )
    task = Task.objects.create(
        project=project, name="Done", duration=5, percent_complete=100, **fields
    )

    causes = finish_causes(project, {str(task.pk): finish})

    assert causes[str(task.pk)]["cause"] == cause


class _Counted(list[Any]):
    """A list that counts its full iterations."""

    scans = 0

    def __iter__(self) -> Iterator[Any]:
        self.scans += 1
        return super().__iter__()


@pytest.mark.django_db
def test_the_rows_of_one_batch_share_one_read_of_the_project(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Explaining more rows does not read the scheduled tasks or links more often."""
    project = Project.objects.create(
        name="Batch",
        start_date=MON,
        status_date=MON,
        calendar=Calendar.objects.create(name="Standard"),
    )
    tasks = [
        Task.objects.create(project=project, name=f"T{i}", duration=0 if i % 4 == 3 else 1)
        for i in range(12)
    ]
    for before, after in pairwise(tasks):
        Dependency.objects.create(predecessor=before, successor=after, dep_type="FS", lag=0)

    real = scheduling_views._build_cpm_sched_inputs
    built: list[Any] = []

    def counted(*args: Any) -> Any:
        inputs = real(*args)
        inputs[0].tasks = _Counted(inputs[0].tasks)
        inputs[0].dependencies = _Counted(inputs[0].dependencies)
        built.append(inputs[0])
        return inputs

    monkeypatch.setattr(scheduling_views, "_build_cpm_sched_inputs", counted)

    def scans(rows: list[Task]) -> tuple[int, int]:
        causes = finish_causes(project, {str(t.pk): MON for t in rows})
        # Every row was derived: a row the loop skipped would make the count vacuous.
        assert all(c["derivation_ref"] for c in causes.values())
        return built[-1].tasks.scans, built[-1].dependencies.scans

    one = scans(tasks[:1])
    assert min(one) > 0
    assert scans(tasks) == one
