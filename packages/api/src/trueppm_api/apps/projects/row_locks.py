"""Row locks for writes that save every column of a project or program."""

from __future__ import annotations

from typing import Any

from django.db.models import Q

from trueppm_api.apps.projects.models import Program, Project, _lock_project_sprints


def lock_and_reload(instance: Any, *, no_key: bool = False) -> None:
    """Lock ``instance``'s row and reload every column onto it.

    ``save()`` writes every column as the instance holds it, so one loaded without a
    lock writes its stale values back over a concurrent edit to a *different* field.
    Reloading rather than narrowing ``update_fields`` also keeps the history row equal
    to the committed row, which the field-level merge (ADR-0217) diffs.

    Set bookkeeping attributes *after* this call, or the reload discards them. Must run
    in a transaction that also holds the save. Raises ``DoesNotExist`` if the row was
    hard-deleted meanwhile.
    """
    model = type(instance)
    instance.refresh_from_db(from_queryset=model.objects.select_for_update(no_key=no_key))


def lock_project_for_write(
    project: Project, *program_ids: Any, sprints_deleted: bool | None = None
) -> None:
    """Lock the project's program row(s), then the project row, and reload the project.

    The one order for a write that judges or saves a project: program before project,
    as ``projects_hold_commitment`` and the program delete take them, so none of them
    can deadlock another. ``program_ids`` names programs the write moves the project
    into. The program it is in now is resolved by the database, not from the loaded
    instance, which may predate a move.

    A write that goes on to touch the project's sprints names them with
    ``sprints_deleted`` (the live ones or the tombstoned ones). They are locked between
    the two: before the project, because a sprint close, activate and a retro carryover
    hold a sprint and then take the project row, and after the program, because a sample
    teardown holds the program and then deletes the sprints.

    Raises ``Project.DoesNotExist`` if the row was hard-deleted meanwhile; same
    transaction duty as :func:`lock_and_reload`.
    """
    current = Project.objects.filter(pk=project.pk).values("program_id")
    list(
        Program.objects.select_for_update(no_key=True)
        .filter(Q(pk__in=[pk for pk in program_ids if pk]) | Q(pk__in=current))
        .order_by("pk")
        .values_list("pk", flat=True)
    )
    if sprints_deleted is not None:
        _lock_project_sprints(project.pk, deleted=sprints_deleted)
    lock_and_reload(project)
