"""The readable refusal text stored on ``Project.schedule_failure_reason`` (ADR-1533).

The scheduling engine is a separate Apache 2.0 library with no ORM, so its refusals
name tasks by their uuid (``"... from summary task '<uuid>' is not supported ..."``,
``"Cyclic dependency detected: '<uuid>' → '<uuid>' → ..."``). A uuid tells the
person reading the Schedule chip nothing, so the API resolves each one to the task's
name and short id before the text is stored. The same scan of "ids named in the
message" decides disclosure on a refused program pass: the raw text may reach a
project's readers only when every task it names is that project's own.
"""

from __future__ import annotations

import re
import uuid
from typing import Any

from trueppm_scheduler import CyclicDependencyError

_UUID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_UUID_RE = re.compile(_UUID)
# The engine renders an id with ``repr()``, so it usually arrives quoted. The quotes
# are consumed with the uuid so the name comes back quoted exactly once.
_NAMED_UUID_RE = re.compile(rf"(['\"]?)({_UUID})\1")


def _as_uuid(value: object) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(value))
    except ValueError:
        return None


def task_ids_named(exc: BaseException) -> list[uuid.UUID]:
    """Every id a scheduler refusal names, in order and without repeats.

    A cycle carries its full path on ``exc.cycle`` (the message lists at most ten
    ids, so the attribute is the complete set); any other refusal embeds the id in
    its text. Both are read, so a disclosure check sees every id, shown or not.
    """
    raw: list[object] = list(exc.cycle) if isinstance(exc, CyclicDependencyError) else []
    raw += _UUID_RE.findall(str(exc))
    ids = (_as_uuid(r) for r in raw)
    return list(dict.fromkeys(i for i in ids if i is not None))


def failure_reason_for(exc: BaseException, project_id: Any, *, own_tasks_only: bool) -> str | None:
    """The refusal text to store on ``project_id``, with task uuids made readable.

    Each uuid that is a live task of ``project_id`` becomes ``'<name>' (T-<n>)``,
    keeping the engine's wording around it; a uuid that is not one of this
    project's tasks is left as it is. One query covers every id the message names.

    Args:
        exc: The scheduler's refusal.
        project_id: The project whose readers will see the text.
        own_tasks_only: When true (a program pass, ADR-0120 D5), return ``None`` if
            the refusal names any id that is not a task of ``project_id``: a
            cross-project cycle would otherwise show another project's task to
            readers who cannot open that project. The caller stores its generic
            sentence instead.

    Returns:
        The readable text (uncapped; the caller applies the column cap after this so
        the cap counts the stored characters), or ``None`` as described above.
    """
    from trueppm_api.apps.projects.models import Task, format_short_id_display

    ids = task_ids_named(exc)
    fields = ("id", "project_id", "is_deleted", "name", "short_id")
    rows = Task.objects.filter(id__in=ids).values_list(*fields) if ids else []
    own = {row[0]: row for row in rows if str(row[1]) == str(project_id)}
    if own_tasks_only and len(own) != len(ids):
        return None
    labels = {
        task_id: f"'{name}' ({format_short_id_display(short_id, 'T')})" if short_id else f"'{name}'"
        for task_id, _pid, is_deleted, name, short_id in own.values()
        if not is_deleted and name
    }

    def _label(match: re.Match[str]) -> str:
        found = _as_uuid(match.group(2))
        return labels.get(found, match.group(0)) if found is not None else match.group(0)

    return _NAMED_UUID_RE.sub(_label, str(exc))
