"""One merged CPM pass shared by every reader of an unchanged program (#4094).

``GET /programs/{id}/schedule/`` computes on read. Every open program page re-reads
it when a member project changes, so without this the server ran one merged pass per
viewer per edit. Here the pass runs once per *state of the program* and its
viewers share the result.

**What is cached is never what a viewer receives.** The stored value is
:func:`.program_schedule.compute_program_schedule_core`'s output: every member's rows
in full. :func:`.program_schedule.render_program_schedule` applies the caller's own
access on every read, so the entry is shared across viewers and a role change still
takes effect on the next request. Projects withheld from an agent (ADR-0678) are
absent from the graph rather than redacted, so they change the member set, and the
member set is part of the key.

**The fingerprint** covers every input of the pass:

- each member's own scheduling fields, read directly;
- its resolved data date, which moves at the project's midnight with no write;
- its composed calendar's *content*, so an edited holiday, a workspace default, or a
  layer an extension resolver adds is seen without knowing where it came from;
- ``last_sync_version`` (every synced write to a task, a dependency or a sprint in the
  project draws from it, ADR-0686) and ``recalculated_at`` (a write-back can store an
  engine hand-back that draws no cursor);
- the engine and API versions, and the payload format.

The lifetime is a backstop for a write that bypasses the cursor, not the
invalidation mechanism.

**One entry per program and member set.** The fingerprint is stored beside the value
instead of in the key, so a new state overwrites the old one. The cache shares a
``noeviction`` Valkey with the Celery broker, and a key per state would let an
editing burst accumulate multi-hundred-kilobyte entries there.
"""

from __future__ import annotations

import hashlib
import json
import logging
import zlib
from collections.abc import Callable, Collection
from typing import TYPE_CHECKING, Any

from django.core.cache import cache

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Program

logger = logging.getLogger(__name__)

#: Bump when the shape :func:`compute_program_schedule_core` returns changes, so pods of
#: two releases sharing one cache during a rollout never read each other's entries.
_FORMAT = 1

CACHE_TTL_SECONDS = 60


class ProgramScheduleBusy(Exception):
    """No CPM slot freed up in this process within the wait window (#4657)."""


def _calendar_token(calendar: Any) -> tuple[Any, ...]:
    return (
        calendar.working_days,
        sorted({(r.start.isoformat(), r.end.isoformat()) for r in calendar.exceptions}),
    )


def program_schedule_state(
    program: Program, exclude_project_ids: Collection[Any] | None = None
) -> tuple[str, str]:
    """``(cache key, fingerprint)`` for the program's current inputs.

    Must be read *before* the pass it labels: a write landing in between then leaves
    newer data under an older fingerprint, which the next read simply misses. The
    other order would label old data as new.
    """
    from trueppm_scheduler import __version__ as engine_version

    from trueppm_api import __version__ as api_version
    from trueppm_api.apps.projects.program_schedule import member_projects_queryset
    from trueppm_api.apps.scheduling.calendars import compose_project_calendar
    from trueppm_api.apps.scheduling.services import project_zone, resolve_cpm_status_date
    from trueppm_api.apps.workspace.models import Workspace

    workspace = Workspace.load()
    members = []
    for project in member_projects_queryset(program, exclude_project_ids):
        # Both parked on the instance so N members cost one workspace read, not N.
        project._batch_workspace = workspace  # type: ignore[attr-defined]
        project_zone(project, workspace=workspace)
        members.append(
            (
                str(project.pk),
                project.name,
                project.start_date.isoformat(),
                project.estimation_mode,
                project.last_sync_version,
                project.recalculated_at.isoformat() if project.recalculated_at else None,
                resolve_cpm_status_date(project).isoformat(),
                # A malformed exception row is skipped here only: the pass itself still
                # fails on it, and a failure is never stored.
                _calendar_token(compose_project_calendar(project, skip_malformed=True)),
            )
        )
    return (
        _entry_key(program, [m[0] for m in members]),
        _digest([_FORMAT, engine_version, api_version, members]),
    )


def _entry_key(program: Program, member_ids: list[str]) -> str:
    """Where the entry for ``program`` over exactly ``member_ids`` lives."""
    return f"program-schedule:v{_FORMAT}:{program.pk}:{_digest(sorted(member_ids))}"


def _digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value).encode()).hexdigest()


def _read(key: str, fingerprint: str) -> dict[str, Any] | None:
    """The stored core for exactly this state, or ``None``. Never raises."""
    try:
        entry = cache.get(key)
        if entry is None or entry[0] != fingerprint:
            return None
        core: dict[str, Any] = json.loads(zlib.decompress(entry[1]))
        return core
    except Exception:
        logger.warning("program schedule cache read failed; computing", exc_info=True)
        return None


def _write(key: str, fingerprint: str, core: dict[str, Any]) -> None:
    """Store ``core``. A cache outage or a full Valkey must not fail the read."""
    try:
        blob = zlib.compress(json.dumps(core, separators=(",", ":")).encode(), 1)
        cache.set(key, (fingerprint, blob), CACHE_TTL_SECONDS)
    except Exception:
        logger.warning("program schedule cache write failed", exc_info=True)


def program_schedule_core(
    program: Program,
    *,
    can_access_project: Callable[[Any], bool],
    exclude_project_ids: Collection[Any] | None = None,
) -> dict[str, Any]:
    """The program's computed schedule, from the cache when its inputs are unchanged.

    The return value is viewer-independent and holds unredacted rows: pass it to
    :func:`.program_schedule.render_program_schedule` before it leaves the server.

    A hit takes no CPM slot. A miss looks again once it holds one: a change
    reaches every viewer's page at the same moment, so requests that queued behind the
    first compute find its result instead of repeating it. That bound is per process
    and slot, so a change costs at most ``CPM_ON_READ_MAX_CONCURRENT`` passes in each
    API process, however many viewers there are.

    A pass is stored only when it covered the member set its key names. The key and the
    pass each read the members, so a project that joins, leaves or changes its agent
    opt-out in between would otherwise leave its rows under a key that says it is
    absent, to be served to the readers it is withheld from.

    Raises:
        ProgramScheduleBusy: no CPM slot freed up in time.
        ProgramScheduleTooLarge, ProgramScheduleInvalidInput: from the pass; neither is
            cached, because the second one's text depends on the caller's access.
    """
    from trueppm_api.apps.projects.program_schedule import compute_program_schedule_core
    from trueppm_api.apps.scheduling.cpm_admission import cpm_slot

    # The view passes a lazy queryset. Read it once: evaluated again inside the pass, it
    # could withhold a different set of projects than the key was built from.
    exclude = None if exclude_project_ids is None else list(exclude_project_ids)
    key, fingerprint = program_schedule_state(program, exclude)
    core = _read(key, fingerprint)
    if core is not None:
        return core
    with cpm_slot() as admitted:
        if not admitted:
            raise ProgramScheduleBusy
        core = _read(key, fingerprint)
        if core is None:
            core = compute_program_schedule_core(
                program,
                can_access_project=can_access_project,
                exclude_project_ids=exclude,
            )
            if _entry_key(program, [lane["id"] for lane in core["projects"]]) == key:
                _write(key, fingerprint, core)
    return core
