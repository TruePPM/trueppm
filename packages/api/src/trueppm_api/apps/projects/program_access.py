"""The one read of "the program above this scope" for settings inheritance."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Program, Project


def program_of(obj: Program | Project) -> Program | None:
    """The owning program of a project, or None for a program or standalone project.

    A program hard-deleted after ``obj`` was loaded leaves ``program_id`` set while
    the lazy load finds no row. The FK is ``SET_NULL``, so the project is standalone
    by then and must resolve as one rather than raise a 500 (#5093).
    """
    from trueppm_api.apps.projects.models import Program

    if isinstance(obj, Program) or not obj.program_id:
        return None
    try:
        return obj.program
    except Program.DoesNotExist:
        return None
