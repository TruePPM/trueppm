"""Every squashed migration keeps the data operations of the migrations it replaces.

Django's squash optimizer drops ``elidable=True`` RunPython / RunSQL operations, so a
squash generated without ``--no-optimize`` silently loses data steps: the notifications
``_clean_matrix`` cleanup went missing from ``0001_squashed_0006`` this way. The check
covers the whole squash set, not one named squash, so a squash written tomorrow is
held to the same rule.

It walks Django's own ``MigrationLoader`` graph and compares callables by identity, so
it never imports a migration module by name (CLAUDE.md migration rule 3).

Order is checked for one pair only: a data op that a replaced migration runs before
a constraint op must still precede it in the squash (#4667), because the
constraint-safety gate credits any earlier ``RunPython`` and so cannot see a repair
moved below its constraint.

Limitation: no other ordering is checked, including a repair and its constraint that
sit in two different replaced migrations. A squash that restores the right ops in the
wrong order otherwise (the projects 0015/0019 bug) passes here and is only caught by
an actual fresh-DB ``migrate`` run, such as CI's testdb-dump / ``--create-db`` test
runs.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

from django.apps import apps
from django.db.migrations.loader import MigrationLoader
from django.db.migrations.operations import (
    AddConstraint,
    AlterField,
    AlterUniqueTogether,
    CreateModel,
    RunPython,
    RunSQL,
)
from django.db.migrations.operations.base import Operation

# (app, replaced migration, callable name) -> why the squash state cannot supply the
# op's input. Every entry must still be exercised by the sweep (checked below), so a
# stale waiver fails rather than rotting.
EXEMPT: dict[tuple[str, str, str], str] = {
    ("workspace", "0002_remove_workspace_fiscal_year_start_and_more", "_forward"): (
        "reads the free-text fiscal_year_start column, which the squashed history never "
        "creates (the 0001 squash goes straight to the month/day pair), so the op has no "
        "input in the squash state"
    ),
    (
        "projects",
        "0090_historicaltask_proj_histdate_index",
        "repair_invalid_concurrent_index_op.<locals>._forward",
    ): (
        "repairs an INVALID index left by an interrupted CONCURRENTLY build (#4357) — "
        "the squash's copy of this index build (see its own comment) is a plain, fully "
        "atomic CREATE INDEX that only ever runs on a fresh install, where an "
        "interrupted build rolls back entirely rather than leaving an INVALID index, so "
        "the repair has nothing to do there and is correctly absent"
    ),
}


def _data_identity(op: Operation) -> tuple[str, ...] | None:
    """Return a stable identity for a data operation, or None for schema operations.

    RunPython is identified by the function object's module and qualified name, which
    is the same object whether the squash imports it directly or resolves it from the
    retained original. ``RunPython.noop`` is a reverse-only placeholder and is skipped.
    """
    if isinstance(op, RunPython):
        code = op.code
        if code.__qualname__.endswith("noop"):
            return None
        return ("RunPython", code.__module__, code.__qualname__)
    if isinstance(op, RunSQL):
        # A squash runs inside one transaction, so a ``CREATE INDEX CONCURRENTLY`` original
        # (atomic = False) is squashed as a plain CREATE INDEX of the same name and columns
        # (projects 0090, see the squash's comment). Compare with CONCURRENTLY removed.
        return ("RunSQL", " ".join(re.sub(r"\bCONCURRENTLY\s+", "", str(op.sql)).split()))
    return None


def _constraint_identity(op: Operation) -> tuple[object, ...] | None:
    """Return a stable identity for an op that validates existing rows, else None.

    Same three shapes as ``scripts/check-migration-constraint-safety.py``.
    """
    if isinstance(op, AddConstraint):
        return ("AddConstraint", op.model_name_lower, op.constraint.name)
    if isinstance(op, AlterField) and op.field.unique:
        return ("AlterField", op.model_name_lower, op.name_lower)
    if isinstance(op, AlterUniqueTogether) and op.option_value:
        return ("AlterUniqueTogether", op.name_lower, frozenset(op.option_value))
    return None


def _first_positions(
    operations: list[Operation],
) -> tuple[dict[tuple[str, ...], int], dict[tuple[object, ...], int]]:
    """Return the first index of each data op and of each constraint in ``operations``."""
    data_at: dict[tuple[str, ...], int] = {}
    constraint_at: dict[tuple[object, ...], int] = {}
    for index, op in enumerate(operations):
        if (data := _data_identity(op)) is not None:
            data_at.setdefault(data, index)
        if (constraint := _constraint_identity(op)) is not None:
            constraint_at.setdefault(constraint, index)
        # The optimizer can fold an AddConstraint into its CreateModel; the constraint
        # is then installed at the CreateModel's position (projects 0001 squash).
        if isinstance(op, CreateModel):
            for folded in op.options.get("constraints", ()):
                constraint_at.setdefault(("AddConstraint", op.name_lower, folded.name), index)
    return data_at, constraint_at


def test_every_squash_keeps_data_ops_ahead_of_their_constraints() -> None:
    loader = MigrationLoader(None, ignore_no_migrations=True)
    problems: list[str] = []
    checked = 0
    for squash in loader.disk_migrations.values():
        if not squash.replaces:
            continue
        data_at, constraint_at = _first_positions(squash.operations)
        for app, name in squash.replaces:
            earlier: list[tuple[str, ...]] = []
            for op in loader.disk_migrations[(app, name)].operations:
                if (data := _data_identity(op)) is not None:
                    earlier.append(data)
                constraint = _constraint_identity(op)
                if constraint is None:
                    continue
                for data in earlier:
                    # A data op the squash lacks entirely is the previous test's job.
                    if data not in data_at:
                        continue
                    checked += 1
                    where = f"{app}.{squash.name} ({app}.{name}): {constraint[:2]}"
                    if constraint not in constraint_at:
                        problems.append(f"{where} is not in the squash")
                    elif data_at[data] > constraint_at[constraint]:
                        problems.append(f"{where} now precedes {data[0]} {data[-1]}")

    assert checked > 0
    assert not problems, "squash reorders a data op below its constraint:\n" + "\n".join(problems)


def test_every_squash_keeps_the_data_ops_of_the_migrations_it_replaces() -> None:
    loader = MigrationLoader(None, ignore_no_migrations=True)
    squashes = [mig for mig in loader.disk_migrations.values() if mig.replaces]
    # Guard against the sweep silently seeing nothing after a loader change.
    assert len(squashes) >= 20

    problems: list[str] = []
    exempt_hit: set[tuple[str, str, str]] = set()
    checked = 0
    for squash in squashes:
        kept = {ident for op in squash.operations if (ident := _data_identity(op)) is not None}
        for app, name in squash.replaces:
            original = loader.disk_migrations[(app, name)]
            for op in original.operations:
                ident = _data_identity(op)
                if ident is None:
                    continue
                checked += 1
                if ident in kept:
                    continue
                key = (app, name, ident[-1])
                if key in EXEMPT:
                    exempt_hit.add(key)
                    continue
                problems.append(f"{app}.{squash.name} drops {app}.{name}: {ident[0]} {ident[-1]}")

    assert checked > 0
    assert not problems, "squash drops data operations:\n" + "\n".join(problems)
    stale = set(EXEMPT) - exempt_hit
    assert not stale, f"EXEMPT entries no longer match a dropped op: {sorted(stale)}"


def test_every_original_referenced_by_a_squash_is_on_disk() -> None:
    """``_original()`` imports a replaced migration by file name at module import time.

    Deleting that file would break every ``manage.py`` command, not just ``migrate``
    (#4667). Parsed statically, so the failure names the missing file instead of
    surfacing as an ImportError from the migration loader.
    """
    configs = {
        c.label: Path(c.path) for c in apps.get_app_configs() if c.name.startswith("trueppm_api.")
    }
    missing: list[str] = []
    checked = 0
    for label, root in configs.items():
        for squash in sorted((root / "migrations").glob("*.py")):
            for node in ast.walk(ast.parse(squash.read_text(encoding="utf-8"))):
                if not (isinstance(node, ast.Call) and getattr(node.func, "id", "") == "_original"):
                    continue
                app, module, name = (ast.literal_eval(arg) for arg in node.args)
                checked += 1
                if not (configs[app] / "migrations" / f"{module}.py").is_file():
                    missing.append(f"{label}/{squash.name}: {app}.{module}.{name}")

    assert checked > 0
    assert not missing, "replaced originals missing from disk:\n" + "\n".join(missing)
