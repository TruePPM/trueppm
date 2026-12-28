"""Data-backfill helpers for the projects app migrations.

These functions are extracted from migration files so tests can import them
without coupling to migration file names, which break on squash (CLAUDE.md rule 3).
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any, NamedTuple

from django.db.models import Count, Exists, F, OuterRef

logger = logging.getLogger(__name__)


def backfill_risk_short_ids(apps: Any, schema_editor: Any) -> None:
    """Renumber existing risks to a contiguous decimal sequence per project (#929).

    Existing risks carry 8-char hex short_ids allocated from the shared
    ``object_sequence`` — the bug behind every register row collapsing to
    ``R-0000``. For each project, order *all* risks (including soft-deleted ones)
    by ``created_at`` and assign ``1, 2, 3 …`` as the new decimal ``short_id``,
    then set ``project.risk_sequence`` to the high-water mark so new risks never
    reuse a number.

    Soft-deleted risks are included in the ordering on purpose: the VoC panel
    required immutability with *no reuse after deletion* (deletion leaves a gap —
    "where is R-8?" is an expected audit finding, not a bug). Numbering only the
    live rows would silently re-pack the sequence and reuse a dead risk's number.

    ``server_version`` is bumped on every renumbered risk so offline/mobile
    clients re-pull the corrected identifier on their next sync delta. The writes
    use bulk ``.update()`` / ``bulk_update()`` — a one-time data correction, not
    an audited user edit, so they intentionally leave no HistoricalRisk rows
    (matching the 0071 backfill precedent).
    """
    Project = apps.get_model("projects", "Project")
    Risk = apps.get_model("projects", "Risk")

    for project_id in Project.objects.values_list("pk", flat=True):
        risks = list(Risk.objects.filter(project_id=project_id).order_by("created_at", "pk"))
        if not risks:
            continue

        # Two-pass renumber. ``unique_risk_short_id_per_project`` is a plain
        # (non-deferrable) UniqueConstraint, so Postgres checks it per-row inside
        # the bulk UPDATE. Writing the final decimals in one pass is only safe
        # because legacy hex short_ids can't equal a bare decimal — but a
        # mixed-version deploy window (new app code minting decimal short_ids
        # before this migration runs) could break that assumption and abort the
        # migration with an IntegrityError. Routing through a sentinel namespace
        # that is disjoint from BOTH legacy hex (uppercase ``[0-9A-F]``) and the
        # final decimals (the lowercase ``x`` prefix guarantees this) makes the
        # renumber collision-proof regardless of the starting values.
        for seq, risk in enumerate(risks, start=1):
            risk.short_id = f"x{seq:07d}"
        Risk.objects.bulk_update(risks, ["short_id"], batch_size=2000)
        for seq, risk in enumerate(risks, start=1):
            risk.short_id = str(seq)
        Risk.objects.bulk_update(risks, ["short_id"], batch_size=2000)

        # Bump server_version so sync clients see the changed short_id. Done as a
        # single bulk UPDATE per project rather than per-row save().
        Risk.objects.filter(project_id=project_id).update(server_version=F("server_version") + 1)
        Project.objects.filter(pk=project_id).update(risk_sequence=len(risks))


def _backfill_wbs_paths(apps: Any, schema_editor: object) -> None:
    """Assign sequential root-level wbs_path values to tasks that have none (#138).

    Tasks with null wbs_path have no hierarchy information (parent_id is derived
    from wbs_path, not stored separately), so they are assigned sequential
    root-level paths within their project, ordered by short_id (project-scoped
    insertion order).
    """
    Task = apps.get_model("projects", "Task")

    # Order by short_id, not pk: Task.id is a UUID (random), so pk ordering is
    # non-deterministic. short_id is allocated from Project.object_sequence on
    # INSERT and zero-padded to 8 hex digits, so its lexicographic order matches
    # creation order within a project. Backfill from migration 0015 ensures
    # every pre-existing Task has a short_id assigned.
    null_tasks = (
        Task.objects.filter(wbs_path__isnull=True, is_deleted=False)
        .order_by("project_id", "short_id")
        .values_list("id", "project_id")
    )

    project_root_counts: dict[Any, int] = {}
    updates = []
    for task_id, project_id in null_tasks:
        # Count existing root-level tasks (wbs_path matches ^\d+$) for this project.
        # Computed once per project and cached; the update list preserves order so
        # each new task sees the correct next position.
        if project_id not in project_root_counts:
            project_root_counts[project_id] = Task.objects.filter(
                project_id=project_id,
                is_deleted=False,
                wbs_path__isnull=False,
                wbs_path__regex=r"^\d+$",
            ).count()
        project_root_counts[project_id] += 1
        updates.append((task_id, str(project_root_counts[project_id])))

    for task_id, new_path in updates:
        Task.objects.filter(id=task_id).update(wbs_path=new_path)


class RepairedWbsPath(NamedTuple):
    """One row moved off a duplicated ``wbs_path`` by :func:`repair_duplicate_wbs_paths`."""

    project_id: str
    task_id: str
    old_path: str
    new_path: str
    kept_task_id: str
    #: Live rows under ``old_path`` that stayed with the kept task. See the
    #: function docstring — they are ambiguous by construction, not merely unmoved.
    stranded_descendants: int


def _free_sibling_path(taken: set[str], prefix: str, start: int) -> tuple[str, int]:
    """The next unused path under ``prefix``, and the ordinal to resume searching from.

    ``taken`` is every live path already claimed in the project, including the ones
    this repair has just handed out — so two duplicates in the same group cannot
    collide with each other.
    """
    ordinal = start
    while True:
        candidate = f"{prefix}{ordinal}" if prefix else str(ordinal)
        if candidate not in taken:
            return candidate, ordinal + 1
        ordinal += 1


def repair_duplicate_wbs_paths(task_model: Any) -> list[RepairedWbsPath]:
    """Re-path duplicate live ``(project, wbs_path)`` rows and report every move (#3068).

    Migration ``0148`` adds ``unique_task_wbs_path_per_project_live`` as an
    ``ExclusionConstraint``. ``AddConstraint`` builds and **validates** the GiST index
    against every existing row, so on a database that already holds two live tasks
    sharing a path, ``migrate`` aborts. Migrations run on container start, which makes
    that an upgrade crash-loop rather than an error an operator can step around — and
    the state is not hypothetical. It is exactly the corruption #3048 was filed to stop,
    which any database running the pre-#3048 code could have accumulated (#3061 and the
    three importer paths in #3069 are the known producers).

    Repairing rather than refusing is deliberate: refusing leaves the operator with a
    crash loop and no tooling to get out of it. But rows are being moved out from under
    them, so **every move is logged at WARNING here**, not by the caller. A silent
    reshuffle of someone's WBS would be worse than failing loudly, and the migration
    output is the only record the operator will have — so the log is part of this
    function's contract and is testable with it, rather than living in the migration
    wrapper where CLAUDE.md rule 3 forbids a test from reaching it.

    **Which row keeps the path.** #3068 proposed "oldest ``created_at``, tie-break on
    ``pk``". ``Task`` has no ``created_at`` — it carries ``blocked_since``,
    ``status_changed_at``, ``deleted_at``, ``seeded_at`` and ``edited_at``, none of
    which is a creation stamp and each of which is null on most rows. The rule used is
    **lowest ``sync_seq``, then lowest ``id``**: ``sync_seq`` is the owning project's
    monotonic write cursor (ADR-0686), so the row that reached the project's sequence
    first keeps the path — the closest thing to "created first" this table records.
    Both terms are stable, so repairing the same database twice, or two replicas of it,
    produces identical output.

    **Descendant count deliberately does not enter the rule, and that is the crux.** The
    instinct is "keep whichever row owns the subtree" — but descendants are addressed BY
    PATH, and every row in a duplicate group shares the path. A row at ``4.2.1`` is a
    child of "the ``4.2`` in this project"; when there are two of those, nothing in the
    data says which. The count is identical for every candidate and cannot rank them.
    Using it would look principled while sorting on a constant.

    So the subtree stays with the kept row, and the moved row becomes childless at its
    new path. That is a real consequence for the operator, which is why the count rides
    back on :attr:`RepairedWbsPath.stranded_descendants` instead of being dropped.

    A moved row is re-pathed among its **own siblings** — ``4.2`` becomes ``4.9``, not a
    new root — so it stays inside the phase a planner put it in. A root-level duplicate
    shifts to a free root ordinal past the project's current max, the same rule
    ``root_ordinal_offset()`` applies to template adoption, so repaired and seeded rows
    agree about what "the next free root" means.

    Takes the model class rather than reaching for ``Task`` directly so the migration can
    pass its historical model and a test can pass the real one (CLAUDE.md rule 3: never
    import a migration module in a test).

    On the overwhelmingly common clean database this is one aggregate query and a return.
    """
    dupes = (
        task_model.objects.filter(is_deleted=False, wbs_path__isnull=False)
        .values("project_id", "wbs_path")
        .annotate(n=Count("id"))
        .filter(n__gt=1)
    )
    affected = {(g["project_id"], str(g["wbs_path"])) for g in dupes}
    if not affected:
        return []

    repaired: list[RepairedWbsPath] = []

    for project_id in sorted({pid for pid, _ in affected}, key=str):
        rows = list(
            task_model.objects.filter(
                project_id=project_id, is_deleted=False, wbs_path__isnull=False
            ).values("id", "wbs_path", "sync_seq")
        )
        taken = {str(r["wbs_path"]) for r in rows}

        by_path: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            by_path.setdefault(str(row["wbs_path"]), []).append(row)

        # Live descendants per path — for the operator-facing report ONLY, never for
        # the keep rule (see the docstring). A path's descendants are the rows whose
        # path starts with it plus a separator; the string test is exact because an
        # ltree label cannot contain a dot.
        descendants = {
            path: sum(len(v) for p, v in by_path.items() if p.startswith(path + "."))
            for path in by_path
        }

        # Resume the ordinal search per prefix so a group of three duplicates does not
        # rescan from 1 for each move.
        next_ordinal: dict[str, int] = {}

        for path in sorted(p for pid, p in affected if pid == project_id):
            group = by_path.get(path, [])
            if len(group) < 2:
                continue
            # Earliest position in the project's write sequence keeps the path; the pk
            # breaks a tie. Both are stable, so this is reproducible.
            group.sort(key=lambda r: (r["sync_seq"], str(r["id"])))
            keeper, movers = group[0], group[1:]

            head, _, _ = path.rpartition(".")
            prefix = f"{head}." if head else ""
            start = next_ordinal.get(prefix, 1)

            for mover in movers:
                new_path, start = _free_sibling_path(taken, prefix, start)
                taken.add(new_path)
                task_model.objects.filter(pk=mover["id"]).update(wbs_path=new_path)
                repaired.append(
                    RepairedWbsPath(
                        project_id=str(project_id),
                        task_id=str(mover["id"]),
                        old_path=path,
                        new_path=new_path,
                        kept_task_id=str(keeper["id"]),
                        stranded_descendants=descendants.get(path, 0),
                    )
                )
            next_ordinal[prefix] = start

    _log_repairs(repaired)
    return repaired


def _log_repairs(repaired: list[RepairedWbsPath]) -> None:
    """Report every moved row at WARNING. See :func:`repair_duplicate_wbs_paths`."""
    if not repaired:
        return
    logger.warning(
        "wbs_path repair (#3068): %d row(s) across %d project(s) shared a live WBS path "
        "with another row and have been moved so the uniqueness constraint can be "
        "applied. Review the moves below.",
        len(repaired),
        len({r.project_id for r in repaired}),
    )
    for row in repaired:
        logger.warning(
            "wbs_path repair (#3068): project=%s task=%s moved %s -> %s (kept task=%s)%s",
            row.project_id,
            row.task_id,
            row.old_path,
            row.new_path,
            row.kept_task_id,
            (
                f"; {row.stranded_descendants} live row(s) under {row.old_path} stayed "
                f"with task {row.kept_task_id} - a duplicated path makes their parent "
                "ambiguous and nothing in the data distinguishes them"
                if row.stranded_descendants
                else ""
            ),
        )


class RewrittenKey(NamedTuple):
    """One code the ADR-1237 repair changed, for the upgrade log and for tests."""

    kind: str
    object_id: Any
    old_code: str
    new_code: str


def _creation_order(model: Any, historical_model: Any | None) -> dict[Any, Any]:
    """Map each row's pk to a sortable "when was it created" value.

    ``Program`` carries ``created_at``. ``Project`` may have none (ADR-1721), so its history
    stands in — the closest thing to a creation timestamp the table has. A row
    with neither sorts last, by pk, which is deterministic if not meaningful.

    Prefers the single ``history_type="+"`` (creation) row per project
    (perf-check Low): that turns the lookup into an equality-indexed filter
    instead of a ``Min(history_date)`` aggregate over every historical revision
    of every project. A project can lack a ``+`` row (data older than
    history-tracking, or a squashed/rebuilt history table) — those fall back to
    ``Min(history_date)`` over that project's own rows only, not the whole table.
    """
    from django.db.models import Min

    if any(f.name == "created_at" and not f.null for f in model._meta.get_fields()):
        return dict(model.objects.values_list("pk", "created_at"))
    if historical_model is None:
        return {}
    order: dict[Any, Any] = dict(
        historical_model.objects.filter(history_type="+").values_list("id", "history_date")
    )
    missing = set(model.objects.values_list("pk", flat=True)) - set(order)
    if missing:
        order.update(
            historical_model.objects.filter(id__in=missing)
            .values("id")
            .annotate(first=Min("history_date"))
            .values_list("id", "first")
        )
    return order


def repair_object_keys(
    project_model: Any,
    program_model: Any,
    object_key_model: Any,
    *,
    historical_project_model: Any | None = None,
) -> list[RewrittenKey]:
    """Give every project and program a unique key and an ``ObjectKey`` row (ADR-1237 §4).

    Runs before ``AddConstraint(Upper("code"))`` so the constraint can validate
    (migration rule 7). For each kind, in creation order:

    * a non-blank code that no older row already holds (case-insensitively) is
      **kept** as-is — including a grandfathered hyphenated project code — and
      recorded with ``source="user"``;
    * a duplicate is **suffixed** (``PLAT`` → ``PLAT2``), so the oldest holder
      keeps the key its links already use;
    * a blank code is **derived** from the name.

    Both rewrites are recorded with ``source="backfill"`` and logged at WARNING,
    and the upgrade notes tell operators to list them with
    ``ObjectKey.objects.filter(source="backfill")``.

    Idempotent: an object that already has a current ``ObjectKey`` row is left
    alone, and every existing ``ObjectKey`` key is treated as taken, so a re-run
    neither duplicates rows nor reissues a retired key.

    Model classes are parameters so the migration can pass historical models and
    a test can pass the real ones (migration rule 3).
    """
    from trueppm_api.apps.projects.keys import (
        KIND_PROGRAM,
        KIND_PROJECT,
        PROJECT_KEY_RE,
        base_key_for,
        next_free_key,
    )

    def taken_in(taken: set[str]) -> Callable[[str], bool]:
        return lambda candidate: candidate.upper() in taken

    rewritten: list[RewrittenKey] = []
    for kind, model, fk, historical in (
        (KIND_PROJECT, project_model, "project", historical_project_model),
        (KIND_PROGRAM, program_model, "program", None),
    ):
        taken = {
            k.upper()
            for k in object_key_model.objects.filter(kind=kind).values_list("key", flat=True)
        }
        keyed = set(
            object_key_model.objects.filter(
                kind=kind, is_current=True, **{f"{fk}__isnull": False}
            ).values_list(f"{fk}_id", flat=True)
        )
        order = _creation_order(model, historical)
        rows = [r for r in model.objects.all().only("pk", "name", "code") if r.pk not in keyed]
        # Rows that already carry a key keep claiming it; they are not re-ordered.
        for code in model.objects.filter(pk__in=keyed).values_list("code", flat=True):
            if code:
                taken.add(code.upper())
        rows.sort(key=lambda r: (order.get(r.pk) is None, order.get(r.pk) or 0, str(r.pk)))

        new_rows: list[Any] = []
        changed: list[Any] = []
        pending: list[Any] = []
        for row in rows:
            code = (row.code or "").strip()
            if code and code.upper() not in taken:
                taken.add(code.upper())
                new_rows.append(
                    object_key_model(
                        kind=kind, key=code, is_current=True, source="user", **{fk: row}
                    )
                )
            else:
                pending.append(row)

        # Rewrites run after every keeper has claimed its code, so a blank or
        # duplicate row can never be handed a code an older, kept row holds.
        for row in pending:
            old = (row.code or "").strip()
            if old and kind == KIND_PROJECT and PROJECT_KEY_RE.fullmatch(old.upper()):
                base = old.upper()
            elif old and kind == KIND_PROGRAM:
                base = base_key_for(old, kind)
            else:
                base = base_key_for(row.name, kind)
            new = next_free_key(base, kind, taken_in(taken))
            taken.add(new.upper())
            row.code = new
            changed.append(row)
            new_rows.append(
                object_key_model(
                    kind=kind, key=new, is_current=True, source="backfill", **{fk: row}
                )
            )
            rewritten.append(RewrittenKey(kind, row.pk, old, new))

        if changed:
            model.objects.bulk_update(changed, ["code"], batch_size=1000)
        if new_rows:
            object_key_model.objects.bulk_create(new_rows, batch_size=1000)

    _log_key_rewrites(rewritten)
    return rewritten


def _log_key_rewrites(rewritten: list[RewrittenKey]) -> None:
    """Report every rewritten code at WARNING. See :func:`repair_object_keys`."""
    if not rewritten:
        return
    logger.warning(
        "key repair (ADR-1237): %d project/program code(s) were blank or duplicated and "
        "have been rewritten so keys can be unique. List them later with "
        "ObjectKey.objects.filter(source='backfill').",
        len(rewritten),
    )
    for row in rewritten:
        logger.warning(
            "key repair (ADR-1237): %s=%s code %r -> %r",
            row.kind,
            row.object_id,
            row.old_code,
            row.new_code,
        )


# ---------------------------------------------------------------------------
# Frozen copies of live service code used by data migrations (#4603)
#
# A migration that imports ``projects.services`` changes behavior on a fresh
# install whenever that function is refactored, and a future squash can never
# delete the originals that load it. These are point-in-time copies: do NOT
# "keep them in sync" with ``services`` — that coupling is what they remove.
# ``api:migration-imports`` rejects a migration importing ``apps.*.services``.
# ---------------------------------------------------------------------------

_FROZEN_WATERFALL_KPIS = [
    "schedule_health",
    "baseline_variance",
    "critical_tasks",
    "milestone_health",
    "budget_utilization",
    "cost_variance",
]
_FROZEN_AGILE_KPIS = [
    "milestone_health",
    "p80_completion",
    "at_risk_tasks",
    "risk_score",
]


def frozen_rollup_config_defaults(methodology: str) -> tuple[list[str], str]:
    """Frozen copy of ``services.rollup_config_defaults`` as of projects.0042.

    Returns ``(enabled_kpis, aggregation_policy)`` with the KPI identifiers and
    methodology values inlined as literals, so the migration needs no live model
    enums. HYBRID (and any unexpected value) is the de-duplicated union.
    """
    if methodology == "WATERFALL":
        return (list(_FROZEN_WATERFALL_KPIS), "worst")
    if methodology == "AGILE":
        return (list(_FROZEN_AGILE_KPIS), "worst")
    union: list[str] = []
    for kpi in _FROZEN_WATERFALL_KPIS + _FROZEN_AGILE_KPIS:
        if kpi not in union:
            union.append(kpi)
    return (union, "worst")


_FROZEN_CPM_OUTPUT_FIELDS: tuple[str, ...] = (
    "early_start",
    "early_finish",
    "late_start",
    "late_finish",
    "scheduled_start",
    "total_float",
    "free_float",
    "is_critical",
)
_FROZEN_PROJECT_CHUNK = 500


def frozen_clear_all_uncommitted_cpm_output(task_model: Any, project_model: Any) -> int:
    """Frozen copy of ``services.clear_all_uncommitted_cpm_output`` as of projects.0150.

    Nulls the eight CPM output columns on every task outside the committed set
    (BACKLOG, EPIC, recurring, soft-deleted), ADR-1152. Chunked by project so each
    UPDATE is served by the ``project`` index instead of sequentially scanning
    ``projects_task`` during a container-start migration. Idempotent. Status and
    type values are inlined literals rather than the live enums.
    """
    from django.db.models import Q

    project_ids = list(project_model.objects.values_list("pk", flat=True))
    outside_committed = (
        Q(status="BACKLOG") | Q(type="epic") | Q(is_recurring=True) | Q(is_deleted=True)
    )
    carries_output = Q()
    for field in _FROZEN_CPM_OUTPUT_FIELDS:
        carries_output |= Q(**{f"{field}__isnull": False})
    cleared: dict[str, Any] = dict.fromkeys(_FROZEN_CPM_OUTPUT_FIELDS, None)
    if any(f.name == "milestone_at_day_end" for f in task_model._meta.get_fields()):
        carries_output |= Q(milestone_at_day_end=True)
        cleared["milestone_at_day_end"] = False

    total = 0
    for start in range(0, len(project_ids), _FROZEN_PROJECT_CHUNK):
        chunk = project_ids[start : start + _FROZEN_PROJECT_CHUNK]
        qs = (
            task_model.objects.filter(outside_committed)
            .filter(carries_output)
            .filter(project_id__in=chunk)
        )
        total += int(qs.update(**cleared))
    if total:
        logger.info("cleared CPM output on %d task(s) outside the committed set", total)
    return total


def _frozen_derive_phase_status(statuses: list[str]) -> str | None:
    """Frozen copy of ``scheduling.services.derive_phase_status`` as of #3531."""
    if not statuses:
        return None
    pool = [s for s in statuses if s != "BACKLOG"]
    if not pool:
        return "BACKLOG"
    if all(s == "COMPLETE" for s in pool):
        return "COMPLETE"
    if all(s in ("COMPLETE", "REVIEW") for s in pool):
        return "REVIEW"
    if any(s in ("IN_PROGRESS", "REVIEW") for s in pool) or any(s == "COMPLETE" for s in pool):
        return "IN_PROGRESS"
    return "NOT_STARTED"


def frozen_rollup_phase_statuses(task_model: Any, project_model: Any) -> int:
    """Frozen copy of ``services.rollup_phase_statuses`` for the one-time repair (#3531).

    Phases written before the rollup existed carry the stored ``NOT_STARTED`` until
    their project next recalculates, and an archived or idle project never will, so
    ``is_blocked`` on a finished phase's successors would stay wrong indefinitely.
    Same set and rule as the live rollup (leaf = non-subtask row with no live
    descendant; writes ``status`` only, never ``own_status``). Bumps ``server_version``
    and draws one ``sync_seq`` per project from ``Project.last_sync_version`` so the
    change reaches offline clients. Idempotent. Per project, so a large install is
    not one unbounded statement.
    """
    total = 0
    for project_id in list(project_model.objects.values_list("pk", flat=True)):
        rows = list(
            task_model.objects.filter(
                project_id=project_id,
                is_deleted=False,
                is_subtask=False,
                wbs_path__isnull=False,
            ).only("id", "wbs_path", "status")
        )
        by_path = {str(r.wbs_path): r for r in rows}
        parents = {".".join(p.split(".")[:i]) for p in by_path for i in range(1, len(p.split(".")))}
        leaf_statuses: dict[str, list[str]] = {}
        for path, row in by_path.items():
            if path in parents:
                continue
            parts = path.split(".")
            for i in range(1, len(parts)):
                anc = ".".join(parts[:i])
                if anc in by_path:
                    leaf_statuses.setdefault(anc, []).append(row.status)
        changed = []
        for path, statuses in leaf_statuses.items():
            derived = _frozen_derive_phase_status(statuses)
            if derived is not None and by_path[path].status != derived:
                by_path[path].status = derived
                changed.append(by_path[path])
        if not changed:
            continue
        project_model.objects.filter(pk=project_id).update(
            last_sync_version=F("last_sync_version") + 1
        )
        seq = project_model.objects.values_list("last_sync_version", flat=True).get(pk=project_id)
        for phase in changed:
            phase.sync_seq = seq
            phase.server_version = F("server_version") + 1
        task_model.objects.bulk_update(
            changed, ["status", "server_version", "sync_seq"], batch_size=500
        )
        total += len(changed)
    if total:
        logger.info("rolled up status on %d phase(s)", total)
    return total


def frozen_clamp_negative_label_positions(label_model: Any, project_model: Any) -> int:
    """Set every negative ``Label.position`` to 0, the default (#5257).

    The label write path accepted a negative position until #5257 bounded it at 0,
    so rows written before then can still hold one. The read paths (label list,
    the nested task-label serializer, the sync pull) serve the stored value against
    a schema that now says ``minimum: 0``, and the web reorder PATCHes a neighbor's
    current position, so a negative one would be refused with a 400.

    Like ``frozen_rollup_phase_statuses``, it bumps ``server_version`` and draws one
    ``sync_seq`` per affected project from ``Project.last_sync_version``: a bulk
    ``update()`` skips ``save()``, and without a fresh cursor the corrected rows
    would never reach an offline client's delta pull. Soft-deleted labels are
    repaired too, so a tombstone never carries the out-of-range value. Label has
    no ``HistoricalRecords``, so no history row is owed. Idempotent: a second run
    finds nothing to change and draws no cursor.
    """
    project_ids = list(
        label_model.objects.filter(position__lt=0)
        .values_list("project_id", flat=True)
        .distinct()
        .order_by()
    )
    total = 0
    for project_id in project_ids:
        project_model.objects.filter(pk=project_id).update(
            last_sync_version=F("last_sync_version") + 1
        )
        seq = project_model.objects.values_list("last_sync_version", flat=True).get(pk=project_id)
        total += label_model.objects.filter(project_id=project_id, position__lt=0).update(
            position=0, server_version=F("server_version") + 1, sync_seq=seq
        )
    if total:
        logger.info("reset %d negative label position(s) to 0", total)
    return total


def frozen_backfill_sync_project(model: Any, task_model: Any, source: str) -> int:
    """Copy each row's owning project onto its new ``sync_project`` column (#4098).

    A frozen copy of ``SyncProjectMixin``'s derivation as of the migration that
    adds the column: the project of the row's ``source`` task (``task`` for
    task-child rows, ``predecessor`` / ``source`` for graph edges). One
    correlated ``UPDATE`` per table; it runs before the column becomes
    ``NOT NULL`` (CLAUDE.md migration rule 7). The ``CASCADE`` FK to the task
    guarantees every row has one, so no row is left NULL. Returns the number of
    rows stamped.
    """
    from django.db.models import OuterRef, Subquery

    owning_project = task_model.objects.filter(pk=OuterRef(f"{source}_id")).values("project_id")[:1]
    count: int = model.objects.filter(sync_project__isnull=True).update(
        sync_project_id=Subquery(owning_project)
    )
    return count


_METHODOLOGY_STAMP_FIELDS = [
    "methodology_set_at",
    "methodology_set_by_label",
    "methodology_origin_unknown",
]


def backfill_methodology_stamps(apps: Any, schema_editor: Any) -> None:
    """Fill the methodology stamp from simple-history where history can prove it (#3297).

    Per project and program, oldest row first:

    - a row whose methodology differs from the one before it is a change; the newest one is
      the stamp, named after its ``history_user`` (blank if that is gone or was never set);
    - no change, and history starts at the creation row: never changed, so nothing to write;
    - anything else is unknown: the start of the history was purged
      (``HISTORY_RETENTION_DAYS``), or the stored value is not the last one history saw.

    Writes with ``bulk_update``: no version bump and no history row, because nobody edited
    these objects. The columns are not synced or serialized with the object. A project's
    ``created_at`` comes from the same creation row, and stays empty without one.
    """
    for model_name in ("Program", "Project"):
        model = apps.get_model("projects", model_name)
        history = apps.get_model("projects", f"Historical{model_name}")
        fields = ["methodology", *_METHODOLOGY_STAMP_FIELDS, "created_at"]
        batch: list[Any] = []
        for obj in model.objects.only(*fields).iterator(chunk_size=500):
            batch.append(obj)
            if len(batch) == 500:
                _stamp_methodology_batch(apps, model, history, batch)
                batch = []
        if batch:
            _stamp_methodology_batch(apps, model, history, batch)


def _stamp_methodology_batch(apps: Any, model: Any, history: Any, batch: list[Any]) -> None:
    """Stamp one batch of :func:`backfill_methodology_stamps`."""
    from django.conf import settings

    first: dict[Any, tuple[str, Any]] = {}
    last_value: dict[Any, str] = {}
    change: dict[Any, tuple[Any, Any]] = {}
    rows = (
        history.objects.filter(id__in=[obj.pk for obj in batch])
        .order_by("history_date", "history_id")
        .values_list("id", "methodology", "history_type", "history_date", "history_user_id")
    )
    for pk, value, history_type, when, user_id in rows.iterator(chunk_size=2000):
        if pk not in first:
            first[pk] = (history_type, when)
        elif value != last_value[pk]:
            change[pk] = (when, user_id)
        last_value[pk] = value

    user_model = apps.get_model(*settings.AUTH_USER_MODEL.split("."))
    names = {
        user.pk: (f"{user.first_name} {user.last_name}".strip() or user.username)[:255]
        for user in user_model.objects.filter(
            pk__in={user_id for _, user_id in change.values() if user_id is not None}
        )
    }
    stamps_created = model.__name__ == "Project"
    for obj in batch:
        if last_value.get(obj.pk) != obj.methodology:
            obj.methodology_origin_unknown = True
        elif obj.pk in change:
            obj.methodology_set_at, user_id = change[obj.pk]
            obj.methodology_set_by_label = names.get(user_id, "")
        elif first[obj.pk][0] != "+":
            obj.methodology_origin_unknown = True
        # A program has always recorded its creation time; a project had only this row.
        if stamps_created and obj.pk in first and first[obj.pk][0] == "+":
            obj.created_at = first[obj.pk][1]
    extra = ["created_at"] if stamps_created else []
    model.objects.bulk_update(batch, [*_METHODOLOGY_STAMP_FIELDS, *extra])


def mark_previously_accepted_dependencies(apps: Any, schema_editor: Any) -> None:
    """Mark pending edges that were once accepted between the same two tasks (#676).

    The program's "block" slip policy does not apply when such an edge is accepted again,
    and from this release the edit that sends it back to pending records that. An edge
    already waiting at upgrade was sent back before the column existed, so its history is
    the only evidence. History older than ``HISTORY_RETENTION_DAYS`` is purged; an edge
    whose acceptance is no longer on record is treated as a proposal.

    Trashed edges are included, because a restore brings them back pending. No version
    bump and no history row: the column is not serialized or synced.
    """
    dependency = apps.get_model("projects", "Dependency")
    history = apps.get_model("projects", "HistoricalDependency")
    accepted = history.objects.filter(
        id=OuterRef("pk"),
        pending_acceptance=False,
        predecessor_id=OuterRef("predecessor_id"),
        successor_id=OuterRef("successor_id"),
    )
    dependency.objects.filter(Exists(accepted), pending_acceptance=True).update(
        previously_accepted=True
    )
