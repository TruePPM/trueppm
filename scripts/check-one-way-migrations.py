#!/usr/bin/env python3
"""Require every migration whose reverse restores nothing to be classified.

Why this exists
---------------
The rollback section of ``administration/deployment.md`` is what an operator reads
before rolling back. It said "two" one-way data migrations, listed three, and ended
"all other migrations reverse cleanly", while 0.5 had already added more (#5671).
Nothing connected a new no-op reverse to that list.

The rule
--------
A migration that is not a ``replaces=`` squash must have one line in
``scripts/one-way-migrations.txt`` when it contains:

* ``RunPython`` with no reverse, ``RunPython.noop``, or a reverse function in the same
  file whose body does nothing;
* ``RunSQL`` with no reverse, an empty one, or ``RunSQL.noop``;
* ``RemoveField`` or ``DeleteModel``: the reverse recreates the column or the table,
  not what it held.

The line says ``harmless`` (and why), or ``listed`` (and what is not restored). A
``listed`` migration must be named as ``<app>.<NNNN>`` in the rollback section. A line
whose migration is gone fails too, so the file cannot outlive the history.

Known limits
------------
* It cannot judge whether ``harmless`` is right. It removes the silence, not the
  mistake.
* A reverse function that does *something* but not enough is not detected. Such a
  migration can still be added to the file as ``listed`` by hand.
* An operation built by a helper in another module is not seen.

Run ``--self-test`` to prove the rule still rejects and accepts what it should.
"""

from __future__ import annotations

import ast
import re
import sys
import tempfile
from pathlib import Path

_API_SRC = "packages/api/src/trueppm_api/apps"
_DOC = "packages/website/src/content/docs/administration/deployment.md"
_HEADING = "## Database migrations & rollback"
_REGISTRY = "scripts/one-way-migrations.txt"
_LINE = re.compile(r"^(?P<name>[a-z_]+\.\d{4}_\w+)\s+(?P<kind>\S+)\s+(?P<reason>\S.*)$")
_KINDS = {"harmless", "listed"}


def _name(node: ast.expr | None) -> str:
    if isinstance(node, ast.Call):
        node = node.func
    if isinstance(node, ast.Attribute):
        return node.attr
    return node.id if isinstance(node, ast.Name) else ""


def _arg(call: ast.Call, keyword: str, position: int) -> ast.expr | None:
    for kw in call.keywords:
        if kw.arg == keyword:
            return kw.value
    return call.args[position] if len(call.args) > position else None


def _flatten(items: ast.List) -> list[ast.Call]:
    """The database operations, in order."""
    out: list[ast.Call] = []
    for item in items.elts:
        if not isinstance(item, ast.Call):
            continue
        if _name(item) == "SeparateDatabaseAndState":
            database = _arg(item, "database_operations", 0)
            if isinstance(database, ast.List):
                out.extend(_flatten(database))
        else:
            out.append(item)
    return out


def _empty_functions(tree: ast.Module) -> set[str]:
    """Module-level functions whose body is only a docstring, ``pass`` or ``return``."""

    def idle(stmt: ast.stmt) -> bool:
        if isinstance(stmt, ast.Pass):
            return True
        if isinstance(stmt, ast.Return):
            return stmt.value is None or (
                isinstance(stmt.value, ast.Constant) and stmt.value.value is None
            )
        return isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant)

    return {
        node.name
        for node in tree.body
        if isinstance(node, ast.FunctionDef) and all(idle(stmt) for stmt in node.body)
    }


def one_way_operations(source: str) -> list[str]:
    """Name each operation in a migration whose reverse restores nothing."""
    tree = ast.parse(source)
    idle = _empty_functions(tree)
    found: list[str] = []
    for cls in tree.body:
        if not (isinstance(cls, ast.ClassDef) and cls.name == "Migration"):
            continue
        assigned = {
            _name(target): stmt.value
            for stmt in cls.body
            if isinstance(stmt, (ast.Assign, ast.AnnAssign)) and stmt.value is not None
            for target in (
                stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]
            )
        }
        if "replaces" in assigned:
            return []
        operations = assigned.get("operations")
        if not isinstance(operations, ast.List):
            continue
        for op in _flatten(operations):
            kind = _name(op)
            if kind in ("RemoveField", "DeleteModel"):
                found.append(kind)
            elif kind in ("RunPython", "RunSQL"):
                reverse = _arg(
                    op, "reverse_code" if kind == "RunPython" else "reverse_sql", 1
                )
                empty_sql = (
                    isinstance(reverse, ast.Constant) and not reverse.value
                ) or (isinstance(reverse, (ast.List, ast.Tuple)) and not reverse.elts)
                if (
                    reverse is None
                    or empty_sql
                    or _name(reverse) == "noop"
                    or _name(reverse) in idle
                ):
                    found.append(f"{kind} with no working reverse")
    return found


def _rollback_section(doc: str) -> str:
    """The rollback section, up to the next heading of the same level."""
    _, heading, rest = doc.partition(_HEADING + "\n")
    return re.split(r"^## ", rest, maxsplit=1, flags=re.M)[0] if heading else ""


def check(root: Path) -> list[str]:
    """Return one line per unclassified, unlisted or stale migration."""
    failures: list[str] = []
    registry: dict[str, str] = {}
    for number, raw in enumerate(
        (root / _REGISTRY).read_text(encoding="utf-8").splitlines(), start=1
    ):
        if not raw.strip() or raw.startswith("#"):
            continue
        match = _LINE.match(raw)
        if match is None or match["kind"] not in _KINDS:
            failures.append(
                f"{_REGISTRY}:{number}: expected '<app>.<NNNN_name> harmless|listed <reason>'"
            )
        elif match["name"] in registry:
            failures.append(f"{_REGISTRY}:{number}: {match['name']} is listed twice")
        else:
            registry[match["name"]] = match["kind"]

    present: set[str] = set()
    for path in sorted((root / _API_SRC).glob("*/migrations/[0-9]*.py")):
        name = f"{path.parent.parent.name}.{path.stem}"
        present.add(name)
        found = one_way_operations(path.read_text(encoding="utf-8"))
        if found and name not in registry:
            failures.append(
                f"{name}: {', '.join(sorted(set(found)))}, not in {_REGISTRY}"
            )

    section = _rollback_section((root / _DOC).read_text(encoding="utf-8"))
    if not section:
        failures.append(f"{_DOC}: no '{_HEADING}' section")
    for name, kind in registry.items():
        if name not in present:
            failures.append(
                f"{name}: in {_REGISTRY}, but there is no such migration file"
            )
        label = re.sub(r"(\.\d{4})_.*$", r"\1", name)
        if (
            kind == "listed"
            and section
            and not re.search(rf"(?<![\w.]){re.escape(label)}(?!\d)", section)
        ):
            failures.append(f"{name}: 'listed', but '{_HEADING}' does not name {label}")
    return failures


def _self_test() -> int:
    head = "class Migration:\n    operations = [\n        {}\n    ]\n"
    noop = head.format("migrations.RunPython(f, migrations.RunPython.noop),")
    name = "workflow_engine.0002_x"
    listed = f"{name} listed the old value"
    cases: list[tuple[str, str, str, str, bool]] = [
        # name, migration source, registry, rollback section, expected to fail
        ("unclassified no-op", noop, "", "", True),
        ("harmless no-op", noop, f"{name} harmless new column", "", False),
        ("listed and named", noop, listed, "`workflow_engine.0002` x", False),
        ("listed, not named", noop, listed, "", True),
        ("longer number is no mention", noop, listed, "workflow_engine.00021", True),
        (
            "named only after the section",
            noop,
            listed,
            "\n## Monitoring\nworkflow_engine.0002",
            True,
        ),
        ("unknown kind", noop, f"{name} fine why", "", True),
        ("no reason", noop, f"{name} harmless", "", True),
        (
            "duplicate line",
            noop,
            f"{name} harmless a\n{name} harmless b",
            "",
            True,
        ),
        (
            "line for a migration that is gone",
            noop,
            f"{name} harmless a\nworkflow_engine.0003_y harmless b",
            "",
            True,
        ),
        ("missing reverse", head.format("migrations.RunPython(f),"), "", "", True),
        (
            "keyword no-op",
            head.format(
                "migrations.RunPython(f, reverse_code=migrations.RunPython.noop),"
            ),
            "",
            "",
            True,
        ),
        (
            "local reverse that does nothing",
            'def back(a, s):\n    """Nothing."""\n    return None\n'
            + head.format("migrations.RunPython(f, back),"),
            "",
            "",
            True,
        ),
        (
            "local reverse that works",
            "def back(a, s):\n    a.get_model('a', 'B').objects.update(c=0)\n"
            + head.format("migrations.RunPython(f, back),"),
            "",
            "",
            False,
        ),
        ("SQL with no reverse", head.format("migrations.RunSQL('X'),"), "", "", True),
        (
            "SQL with an empty reverse",
            head.format("migrations.RunSQL('X', reverse_sql=''),"),
            "",
            "",
            True,
        ),
        (
            "SQL with a reverse",
            head.format("migrations.RunSQL('X', 'Y'),"),
            "",
            "",
            False,
        ),
        (
            "RemoveField",
            head.format("migrations.RemoveField(model_name='a', name='b'),"),
            "",
            "",
            True,
        ),
        (
            "DeleteModel in the database half",
            head.format(
                "migrations.SeparateDatabaseAndState("
                "database_operations=[migrations.DeleteModel(name='a')]),"
            ),
            "",
            "",
            True,
        ),
        (
            "DeleteModel in the state half",
            head.format(
                "migrations.SeparateDatabaseAndState("
                "state_operations=[migrations.DeleteModel(name='a')]),"
            ),
            "",
            "",
            False,
        ),
        (
            "squash",
            noop.replace(
                "    operations", "    replaces = [('a', 'b')]\n    operations"
            ),
            "",
            "",
            False,
        ),
        (
            "plain AddField",
            head.format("migrations.AddField('a', 'b', c),"),
            "",
            "",
            False,
        ),
    ]
    broken = []
    for case, source, registry, section, expected in cases:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {
                f"{_API_SRC}/workflow_engine/migrations/0002_x.py": source,
                _DOC: f"intro\n\n{_HEADING}\n\ntext {section}\n",
                _REGISTRY: registry,
            }
            for rel, body in files.items():
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / rel).write_text(body, encoding="utf-8")
            if bool(check(root)) is not expected:
                broken.append(case)
    for case in broken:
        print(f"✗ self-test case failed: {case}")
    if not broken:
        print(f"✓ {len(cases)} self-test cases passed.")
    return 1 if broken else 0


def main(argv: list[str]) -> int:
    if "--self-test" in argv:
        return _self_test()
    failures = check(Path(__file__).resolve().parent.parent)
    if not failures:
        print("✓ Every migration with a one-way step is classified.")
        return 0
    print("✗ Migrations whose reverse restores nothing must be classified:")
    for failure in failures:
        print(f"  {failure}")
    print(
        f"\nRead the migration and add a line to {_REGISTRY}:\n"
        "  harmless <why>               it changes no value that existed before it ran\n"
        "  listed <what is not restored>  and name it as <app>.<NNNN> under\n"
        f"                               '{_HEADING}' in {_DOC}."
    )
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
