---
title: "Django Integration"
description: "Use trueppm-scheduler inside a Django + Celery application."
---

`trueppm-scheduler` has no Django dependency and is consumed as a plain Python
library. The integration pattern is: **service layer builds data classes → calls
`schedule()` → writes results back to the database**.

## Install

```bash
pip install trueppm-scheduler
```

## 1. Translate Django models to scheduler data classes

The scheduler never touches the ORM. Write a translation function in your
`scheduling/services.py`:

```python
# scheduling/services.py
from datetime import date

from trueppm_scheduler import (
    Calendar, DateRange, DeliveryMode, Dependency, DependencyType,
    Project as SchedulerProject, Task as SchedulerTask,
    ScheduleResult, schedule,
)
from .models import Project, Task  # your Django models


def _to_scheduler_calendar(cal) -> Calendar:
    return Calendar(
        working_days=cal.working_days,
        # hours_per_day and timezone are reserved-but-inert: the engine schedules
        # in whole-day units only, so these two fields are carried for API/model
        # parity but do not change any computed date. Pass your real values
        # anyway (round-tripping matters if you serialize the Calendar back out).
        hours_per_day=cal.hours_per_day,
        timezone=cal.timezone,
        exceptions=[
            DateRange(start=exc.start_date, end=exc.end_date)
            for exc in cal.exceptions.all()
        ],
    )


def build_scheduler_project(django_project: Project) -> SchedulerProject:
    """Serialize a Django Project to the pure-Python scheduler representation.

    Passes every recorded input the engine reads: progress and actuals, the
    start-no-earlier-than date, the status (data) date, per-task calendars, and
    the agile inputs. Leave one out and the schedule silently ignores it.
    """
    scheduler_cal = _to_scheduler_calendar(django_project.calendar)
    db_tasks = list(django_project.tasks.select_related("calendar"))

    # Per-task calendars: register each distinct calendar under its id. A task's
    # calendar_id must have an entry here, or the engine refuses the project with
    # InvalidScheduleInput rather than scheduling it on the project calendar.
    calendars = {
        str(t.calendar_id): _to_scheduler_calendar(t.calendar)
        for t in db_tasks
        if t.calendar_id is not None
    }

    tasks = [
        SchedulerTask(
            id=str(t.pk),
            name=t.name,
            duration=t.duration,
            optimistic_duration=t.optimistic_duration,
            most_likely_duration=t.most_likely_duration,
            pessimistic_duration=t.pessimistic_duration,
            # Progress (ADR-0132): percent_complete is 0-100. A task with an
            # actual_finish is pinned to its recorded dates, not rescheduled.
            percent_complete=t.percent_complete,
            actual_start=t.actual_start,
            actual_finish=t.actual_finish,
            # Start-no-earlier-than constraint.
            planned_start=t.planned_start,
            calendar_id=str(t.calendar_id) if t.calendar_id is not None else None,
            # Agile-aware Monte Carlo inputs (None means waterfall).
            delivery_mode=DeliveryMode(t.delivery_mode) if t.delivery_mode else None,
            story_points=t.story_points,
            # Hand back the milestone edge the previous run persisted. The engine
            # reads it only on a completed milestone; it is ignored on any other
            # task, and None is always safe.
            live_day_end_on=t.early_finish if t.milestone_at_day_end else None,
            # Hand back the midnight the previous run linked the milestone from
            # (scheduler 0.5). Pass it only on a closed milestone, the only place
            # the engine reads it, so an open one's input_hash does not change.
            live_link_on=(
                t.milestone_link_on
                if not t.duration and t.actual_finish is not None
                else None
            ),
            # The edge of the day that midnight was read on, handed back with it.
            live_link_at_day_end=(
                not t.duration
                and t.actual_finish is not None
                and t.milestone_link_at_day_end
            ),
        )
        for t in db_tasks
    ]

    deps = []
    for d in django_project.dependencies.select_related("predecessor", "successor"):
        deps.append(Dependency(
            predecessor_id=str(d.predecessor_id),
            successor_id=str(d.successor_id),
            dep_type=DependencyType(d.dep_type),
            lag=d.lag,
        ))

    return SchedulerProject(
        id=str(django_project.pk),
        name=django_project.name,
        start_date=django_project.start_date,
        tasks=tasks,
        dependencies=deps,
        calendar=scheduler_cal,
        calendars=calendars or None,
        # The data date: completed work is held fixed and remaining work is
        # scheduled no earlier than this. The engine never reads the clock, so
        # resolve a null status date to today here.
        status_date=django_project.status_date or date.today(),
        velocity_samples=django_project.velocity_samples,
        sprint_length_days=django_project.sprint_length_days,
    )


_RESULT_FIELDS = [
    "early_start", "early_finish", "late_start", "late_finish",
    "total_float", "free_float", "is_critical",
    "scheduled_start", "milestone_at_day_end", "milestone_link_on",
    "milestone_link_at_day_end",
]


def apply_schedule_result(django_project: Project, result: ScheduleResult) -> None:
    """Write CPM results back to the database in bulk."""
    from django.db import transaction

    task_map = {str(t.id): t for t in django_project.tasks.all()}

    updates = []
    for sched_task in result.tasks:
        db_task = task_map.get(sched_task.id)
        if db_task is None:
            continue
        for name in _RESULT_FIELDS:
            setattr(db_task, name, getattr(sched_task, name))
        updates.append(db_task)

    with transaction.atomic():
        Task.objects.bulk_update(updates, _RESULT_FIELDS)
        django_project.project_finish = result.project_finish
        django_project.save(update_fields=["project_finish"])
```

Three of the persisted outputs are not decoration:

- `scheduled_start` is the task's whole span. For an in-progress task,
  `early_start` is only the remaining-work window, so draw bars from
  `scheduled_start`.
- `free_float` is separate from `total_float`; persist both.
- `milestone_at_day_end` says which edge of the shown day a milestone sits on.
  The end of a Friday and the start of the next Monday are the same point in
  working time, so two shown days must never be diffed as a slip. Persist it with
  `early_finish`, and `build_scheduler_project()` hands it back on the next run
  through `live_day_end_on`.
- `milestone_link_on` (scheduler 0.5) is the midnight a milestone's successors
  measure their lags from. Persist it on every milestone, including open ones, so
  it exists on the run that signs the milestone off, and hand it back through
  `live_link_on` once the milestone is closed. Without it, editing a completed
  predecessor's lag or recorded finish can move the lagged successors of a
  signed-off milestone by up to two working days. The engine returns the
  hand-back unchanged, so the column is stable once the milestone is closed.
- `milestone_link_at_day_end` (scheduler 0.5) says how that midnight is read: `True`
  for the end of the day before it, `False` for the start of its own day. Persist it
  with `milestone_link_on` and hand both back together, this one through
  `live_link_at_day_end`. The midnight does not imply it. It matters for a milestone
  held by the project start alone, which is shown on the project's first working day
  but links from the earlier point its predecessors gave it: without it, closing that
  milestone can move a milestone linked right after it from the end of one working day
  to the start of the next.

:::note[Ships in 0.5]
`live_link_on`, `milestone_link_on`, `live_link_at_day_end` and
`milestone_link_at_day_end` are added in the 0.5 scheduler. The 0.4 scheduler has none
of these fields: leave them out on 0.4.
:::

## 2. Call the scheduler from a Celery task

Always dispatch scheduling work asynchronously. Use the transactional outbox
pattern so that the Celery task is never dispatched before its triggering DB
change is committed:

```python
# scheduling/tasks.py
from celery import shared_task
from django.db import transaction
from .services import apply_schedule_result, build_scheduler_project
from .models import Project
from trueppm_scheduler import schedule


@shared_task(bind=True, max_retries=3, default_retry_delay=5)
def recalculate_schedule(self, project_id: str) -> None:
    """Recompute CPM for the given project."""
    try:
        project = Project.objects.select_related("calendar").get(pk=project_id)
    except Project.DoesNotExist:
        return  # project deleted between dispatch and execution — ignore

    scheduler_project = build_scheduler_project(project)
    result = schedule(scheduler_project)
    apply_schedule_result(project, result)


# In your view or signal handler — dispatch on commit:
def enqueue_recalculate(project_id: str) -> None:
    """Dispatch a schedule recalculation after the current transaction commits."""
    transaction.on_commit(
        lambda: recalculate_schedule.delay(str(project_id))
    )
```

:::caution[Never call `.delay()` directly]
Always use `enqueue_recalculate()` (or equivalent `transaction.on_commit()`
wrapper). Calling `.delay()` inside a transaction means the task may execute
before the database change is visible, resulting in a stale CPM result.
:::

## 3. Trigger on every write that changes a date

A schedule is a function of the whole project, so any write that changes an input
makes every stored date stale until a recalculation runs. Wire
`enqueue_recalculate` to **every** such write, not only task updates:

- **task create** (a new task joins the network and can move its successors),
- **task update**, when a field the engine reads changes,
- **task delete** (a deleted predecessor releases its successors),
- **every dependency write** (create, update and delete), through whichever endpoint
  it arrives: a nested `dependencies` list on a task update is one route, but a
  separate dependency endpoint, an import or a bulk edit is another, and none of them
  passes through `perform_update`,
- **project update**, when `status_date`, `start_date` or the project calendar
  change, or `velocity_samples` or `sprint_length_days` (forecast only), and a calendar edit (working days or exceptions).

Calling `enqueue_recalculate` after the transaction commits, from one place, is safer
than copying the call into each view. A Django signal on `post_save` and `post_delete`
for the task, dependency and calendar models catches writes that bypass your views
(an admin edit, a management command). `bulk_create`, `bulk_update` and
queryset `update()` send no signal, so call `enqueue_recalculate` explicitly after one:

```python
# scheduling/signals.py
from django.db.models import Q
from django.db.models.signals import post_delete, post_save
from django.dispatch import receiver

from .models import Calendar, CalendarException, Dependency, Project, Task
from .tasks import enqueue_recalculate

# Fields on Task that the engine reads for dates. Anything else (name, description)
# does not need a recalculation.
CPM_FIELDS = {
    "duration", "percent_complete", "planned_start", "actual_start",
    "actual_finish",
    # save(update_fields=...) reports whichever spelling the caller used.
    "calendar", "calendar_id",
}
# Fields read only by the Monte Carlo forecast. A change here leaves every date
# as it was, but the stored forecast is stale. Recalculate on them only if you
# also persist and show a forecast.
FORECAST_FIELDS = {
    "optimistic_duration", "most_likely_duration", "pessimistic_duration",
    "story_points", "delivery_mode",
}


# A plain save() passes update_fields=None, which says nothing about what changed,
# so it always recalculates. Only save(update_fields=[...]) naming none of the
# fields above is skipped.
@receiver(post_save, sender=Task)
def task_saved(sender, instance, created, update_fields, **kwargs):
    changed = CPM_FIELDS | FORECAST_FIELDS
    if created or update_fields is None or changed & set(update_fields):
        enqueue_recalculate(project_id=instance.project_id)


@receiver(post_delete, sender=Task)
@receiver(post_save, sender=Dependency)
@receiver(post_delete, sender=Dependency)
def graph_changed(sender, instance, **kwargs):
    enqueue_recalculate(project_id=instance.project_id)


@receiver(post_save, sender=Calendar)
@receiver(post_save, sender=CalendarException)
@receiver(post_delete, sender=CalendarException)
def calendar_changed(sender, instance, **kwargs):
    calendar_id = instance.pk if sender is Calendar else instance.calendar_id
    # Every project that schedules on this calendar, directly or through a task.
    projects = Project.objects.filter(
        Q(calendar_id=calendar_id) | Q(tasks__calendar_id=calendar_id)
    )
    for project_id in set(projects.values_list("pk", flat=True)):
        enqueue_recalculate(project_id=project_id)
```

Django connects these receivers only if the module is imported. Import it from your
app's `ready()`:

```python
# scheduling/apps.py
from django.apps import AppConfig


class SchedulingConfig(AppConfig):
    name = "scheduling"

    def ready(self) -> None:
        from . import signals  # noqa: F401  (connects the receivers)
```

These receivers do not cover the project row itself. Call `enqueue_recalculate()`
from the project's own update path whenever `status_date`, `start_date` or the
project calendar change, and after deleting a calendar that rows still point to.

The task's `story_points`, `delivery_mode` and three-point estimate fields, and the
project's `velocity_samples` and `sprint_length_days`, feed Monte Carlo only. A change
to them moves no date, so skip the recalculation if you do not store a
forecast.

## 4. Calendar from the database

See [03-calendar-aware.ipynb](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/scheduler/notebooks/03-calendar-aware.ipynb)
for a runnable example of building a `Calendar` object from database records.

## See also

- [FastAPI Integration](/embedding/fastapi/) — lighter wrapper for microservices
- [Standalone Usage](/embedding/standalone/) — no web framework
- [CPM Scheduler reference](/features/scheduler/) — full API reference
