#!/usr/bin/env python3
"""Require the upgrade guide to name every new migration that locks a table or adds an extension.

Why this exists
---------------
Migrations run on container start, so an operator meets a table lock or a missing
``CREATE EXTENSION`` privilege during the upgrade itself. #4083 shipped
``projects.0148`` without the upgrade guide saying that it takes an
``ACCESS EXCLUSIVE`` lock on the task table or needs ``btree_gist`` (#4126).
The other migration gates look at destructive or unsafe operations, not at
whether anybody told the operator.

The rule
--------
A migration that is not in ``scripts/released-migrations.txt``, is not replaced by
a squash that is, and is not itself a ``replaces=`` squash (so an upgrading install
has not run it) must be named in
``getting-started/upgrade.md`` as ``<app>.<NNNN>`` when it contains:

* ``AddConstraint``, ``AlterField`` to ``unique=True`` or a non-empty
  ``AlterUniqueTogether``;
* ``AddIndex`` (``AddIndexConcurrently`` does not count);
* ``AddField`` whose column is indexed: a ``ForeignKey``, ``OneToOneField`` or
  ``SlugField`` without ``db_index=False``, or any field with ``db_index=True``,
  ``unique=True`` or ``primary_key=True`` (``ManyToManyField`` creates a new
  table and does not count);
* ``AddField`` of a ``Positive*IntegerField``, whose inline ``CHECK`` is validated
  under ``ACCESS EXCLUSIVE``;
* ``RunSQL`` with a ``CREATE INDEX`` that is not ``CONCURRENTLY`` or an ``ADD CONSTRAINT``;
* an extension, as ``CreateExtension`` and friends or ``RunSQL CREATE EXTENSION``.

Table operations on a model that an unreleased migration of the same app creates
are exempt: that table is empty for everyone upgrading. Only the database half of
``SeparateDatabaseAndState`` is read.

Known limit: an ``AlterField`` that newly adds ``db_index`` (or turns a column
into a ``ForeignKey``) is not detected. The operation carries only the new field
definition, and telling whether the index is new would mean replaying the whole
migration history. Only ``AlterField`` to ``unique=True`` is flagged. An index
from a custom field class not named above is not seen either.

``# upgrade-note-exempt: <reason>`` on the operation's first line, or in the
comment block above it, opts one operation out.

Run ``--self-test`` to prove the rule still rejects and accepts what it should.
"""

from __future__ import annotations

import ast
import re
import sys
import tempfile
from pathlib import Path

_API_SRC = "packages/api/src/trueppm_api/apps"
_DOC = "packages/website/src/content/docs/getting-started/upgrade.md"
_RELEASED = "scripts/released-migrations.txt"
_MARKER = re.compile(r"#\s*upgrade-note-exempt:\s*\S")

_EXTENSION_OPS = {
    "CreateExtension",
    "BtreeGinExtension",
    "BtreeGistExtension",
    "CITextExtension",
    "CryptoExtension",
    "HStoreExtension",
    "TrigramExtension",
    "UnaccentExtension",
}
_INDEXED_BY_DEFAULT = {"ForeignKey", "SlugField"}
_SQL_RULES = (
    ("CREATE EXTENSION", re.compile(r"\bCREATE\s+EXTENSION\b", re.I)),
    (
        "non-concurrent CREATE INDEX",
        re.compile(r"\bCREATE\s+(?:UNIQUE\s+)?INDEX\b(?!\s+CONCURRENTLY)", re.I),
    ),
    ("ADD CONSTRAINT", re.compile(r"\bADD\s+CONSTRAINT\b", re.I)),
)


def _name(node: ast.expr) -> str:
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


def _text(node: ast.expr | None) -> str:
    return (
        node.value
        if isinstance(node, ast.Constant) and isinstance(node.value, str)
        else ""
    )


def _flag(field: ast.Call, keyword: str) -> bool | None:
    """The literal boolean a field passes for ``keyword``, or None if not passed."""
    for kw in field.keywords:
        if kw.arg == keyword and isinstance(kw.value, ast.Constant):
            return bool(kw.value.value)
    return None


def _indexed(field: ast.expr | None) -> bool:
    """Whether adding this field's column also builds an index."""
    if not isinstance(field, ast.Call) or _name(field) == "ManyToManyField":
        return False
    if _flag(field, "unique") or _flag(field, "primary_key"):
        return True
    db_index = _flag(field, "db_index")
    if _name(field) == "OneToOneField":
        return True
    if _name(field) in _INDEXED_BY_DEFAULT:
        return db_index is not False
    return db_index is True


def _has_inline_check(field: ast.Call) -> bool:
    """Django adds ``CHECK (col >= 0)`` to these, validated under ACCESS EXCLUSIVE."""
    name = _name(field)
    return name.startswith("Positive") and name.endswith("IntegerField")


def _operations(tree: ast.Module) -> tuple[list[ast.Call], list[str]]:
    """Return the database operations and the names a squash replaces."""
    ops: list[ast.Call] = []
    replaced: list[str] = []
    for cls in tree.body:
        if not (isinstance(cls, ast.ClassDef) and cls.name == "Migration"):
            continue
        for stmt in cls.body:
            if not isinstance(stmt, ast.Assign):
                continue
            target = _name(stmt.targets[0])
            if target == "replaces" and isinstance(stmt.value, ast.List):
                replaced.extend(
                    _text(item.elts[1])
                    for item in stmt.value.elts
                    if isinstance(item, ast.Tuple) and len(item.elts) == 2
                )
            if target == "operations" and isinstance(stmt.value, ast.List):
                ops.extend(_flatten(stmt.value))
    return ops, replaced


def _flatten(items: ast.List) -> list[ast.Call]:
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


def _sql(call: ast.Call, constants: dict[str, ast.expr]) -> str:
    """Every string in the forward SQL, following module-level names."""
    root = _arg(call, "sql", 0)
    pending = [root] if root is not None else []
    seen: set[str] = set()
    parts: list[str] = []
    while pending:
        for node in ast.walk(pending.pop()):
            if (
                isinstance(node, ast.Name)
                and node.id in constants
                and node.id not in seen
            ):
                seen.add(node.id)
                pending.append(constants[node.id])
            elif _text(node if isinstance(node, ast.expr) else None):
                parts.append(_text(node))  # type: ignore[arg-type]
    return " ".join(parts)


def _reasons(
    call: ast.Call, new_models: set[str], constants: dict[str, ast.expr]
) -> list[str]:
    kind = _name(call)
    if kind in _EXTENSION_OPS:
        return [kind]
    if kind == "RunSQL":
        sql = _sql(call, constants)
        return [label for label, rule in _SQL_RULES if rule.search(sql)]
    if kind in ("AddConstraint", "AddIndex"):
        model = _text(_arg(call, "model_name", 0))
    elif kind == "AddField":
        field = _arg(call, "field", 2)
        model = _text(_arg(call, "model_name", 0))
        if model.lower() in new_models:
            return []
        reasons = ["indexed AddField"] if _indexed(field) else []
        if isinstance(field, ast.Call) and _has_inline_check(field):
            reasons.append("AddField with an inline CHECK")
        return reasons
    elif kind == "AlterField":
        field = _arg(call, "field", 2)
        if not (isinstance(field, ast.Call) and _flag(field, "unique")):
            return []
        model = _text(_arg(call, "model_name", 0))
    elif kind == "AlterUniqueTogether":
        value = _arg(call, "unique_together", 1)
        if isinstance(value, (ast.Set, ast.List, ast.Tuple)) and not value.elts:
            return []
        if isinstance(value, ast.Call) and not value.args:
            return []
        model = _text(_arg(call, "name", 0))
    else:
        return []
    return [] if model.lower() in new_models else [kind]


def _exempt(lines: list[str], call: ast.Call) -> bool:
    index = call.lineno - 1
    if _MARKER.search(lines[index]):
        return True
    index -= 1
    while index >= 0 and lines[index].lstrip().startswith("#"):
        if _MARKER.search(lines[index]):
            return True
        index -= 1
    return False


def check(root: Path) -> list[str]:
    """Return one line per unreleased migration the upgrade guide does not name."""
    released = {
        line.strip()
        for line in (root / _RELEASED).read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.startswith("#")
    }
    doc = (root / _DOC).read_text(encoding="utf-8")
    failures: list[str] = []
    for app_dir in sorted((root / _API_SRC).glob("*/migrations")):
        app = app_dir.parent.name
        parsed = []
        new_models: set[str] = set()
        modules = []
        shipped: set[str] = set()
        for path in sorted(app_dir.glob("0*.py")):
            source = path.read_text(encoding="utf-8")
            tree = ast.parse(source, filename=str(path))
            ops, replaced = _operations(tree)
            modules.append((path, source, tree, ops, replaced))
            if f"{app}/{path.stem}" in released:
                shipped.update({path.stem, *replaced})
        for path, source, tree, ops, replaced in modules:
            if replaced or path.stem in shipped:
                continue
            new_models.update(
                _text(_arg(op, "name", 0)).lower()
                for op in ops
                if _name(op) == "CreateModel"
            )
            parsed.append((path, source.splitlines(), tree, ops))
        for path, lines, tree, ops in parsed:
            constants = {
                _name(stmt.targets[0]): stmt.value
                for stmt in tree.body
                if isinstance(stmt, ast.Assign)
            }
            found = [
                reason
                for op in ops
                if not _exempt(lines, op)
                for reason in _reasons(op, new_models, constants)
            ]
            label = f"{app}.{path.stem.split('_')[0]}"
            if found and not re.search(rf"(?<![\w.]){re.escape(label)}(?!\d)", doc):
                failures.append(
                    f"{label} ({path.name}): {', '.join(sorted(set(found)))}"
                )
    return failures


def _self_test() -> int:
    migration = "class Migration:\n    operations = [\n{}\n    ]\n"
    index = "        migrations.AddIndex(model_name='task', index=None),"
    cases: list[tuple[str, str, str, str, bool]] = [
        # name, operations, doc text, released list, expected to fail
        ("unnamed AddIndex", index, "", "", True),
        ("named AddIndex", index, "`projects.0002` locks", "", False),
        ("longer number is not a mention", index, "projects.00021", "", True),
        ("released migration", index, "", "projects/0002_x", False),
        ("original of a released squash", index, "", "projects/0001_squashed", False),
        (
            "concurrent index",
            "        AddIndexConcurrently(model_name='task'),",
            "",
            "",
            False,
        ),
        (
            "constraint on a model this release creates",
            "        migrations.CreateModel(name='Task', fields=[]),\n"
            "        migrations.AddConstraint(model_name='task', constraint=None),",
            "",
            "",
            False,
        ),
        ("extension op", "        BtreeGistExtension(),", "", "", True),
        (
            "extension SQL",
            "        migrations.RunSQL('CREATE EXTENSION ltree'),",
            "",
            "",
            True,
        ),
        (
            "index SQL",
            "        migrations.RunSQL(sql=['CREATE INDEX i ON t (a)']),",
            "",
            "",
            True,
        ),
        (
            "concurrent index SQL with a plain reverse",
            "        migrations.RunSQL('CREATE INDEX CONCURRENTLY i ON t (a)', "
            "'CREATE INDEX i ON t (a)'),",
            "",
            "",
            False,
        ),
        (
            "unique AlterField",
            "        migrations.AlterField(model_name='task', name='a', "
            "field=models.CharField(unique=True)),",
            "",
            "",
            True,
        ),
        (
            "constraint on an existing model",
            "        migrations.AddConstraint(model_name='task', constraint=None),",
            "",
            "",
            True,
        ),
        (
            "unique_together",
            "        migrations.AlterUniqueTogether(name='task', "
            "unique_together={('a', 'b')}),",
            "",
            "",
            True,
        ),
        (
            "constraint SQL",
            "        migrations.RunSQL('ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0)'),",
            "",
            "",
            True,
        ),
        (
            "state-only index",
            f"        migrations.SeparateDatabaseAndState(state_operations=[\n{index}\n        ]),",
            "",
            "",
            False,
        ),
        (
            "exempt marker",
            f"        # upgrade-note-exempt: empty table\n{index}",
            "",
            "",
            False,
        ),
        (
            "new ForeignKey",
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.ForeignKey(to='a.b')),",
            "",
            "",
            True,
        ),
        (
            "ForeignKey without index",
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.ForeignKey(to='a.b', db_index=False)),",
            "",
            "",
            False,
        ),
        (
            "new OneToOneField",
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.OneToOneField(to='a.b')),",
            "",
            "",
            True,
        ),
        (
            "new SlugField",
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.SlugField()),",
            "",
            "",
            True,
        ),
        (
            "db_index AddField",
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.CharField(db_index=True)),",
            "",
            "",
            True,
        ),
        (
            "unique AddField",
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.CharField(unique=True)),",
            "",
            "",
            True,
        ),
        (
            "plain AddField",
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.CharField(max_length=1)),",
            "",
            "",
            False,
        ),
        (
            "new ManyToManyField",
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.ManyToManyField(to='a.b')),",
            "",
            "",
            False,
        ),
        (
            "ForeignKey on a model this release creates",
            "        migrations.CreateModel(name='Task', fields=[]),\n        migrations.AddField(model_name='task', name='a', "
            "field=models.ForeignKey(to='a.b')),",
            "",
            "",
            False,
        ),
        (
            "new PositiveIntegerField",
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.PositiveIntegerField(null=True)),",
            "",
            "",
            True,
        ),
        (
            "PositiveSmallIntegerField on a model this release creates",
            "        migrations.CreateModel(name='Task', fields=[]),\n"
            "        migrations.AddField(model_name='task', name='a', "
            "field=models.PositiveSmallIntegerField(default=1)),",
            "",
            "",
            False,
        ),
    ]
    squash = "class Migration:\n    replaces = [('projects', '0002_x')]\n    operations = []\n"
    broken = []
    for name, ops, doc, released, expected in cases:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = {
                f"{_API_SRC}/projects/migrations/0002_x.py": migration.format(ops),
                _DOC: doc,
                _RELEASED: released,
                f"{_API_SRC}/projects/migrations/0001_squashed.py": squash,
            }
            for rel, body in files.items():
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / rel).write_text(body, encoding="utf-8")
            if bool(check(root)) is not expected:
                broken.append(name)
    for name in broken:
        print(f"✗ self-test case failed: {name}")
    if not broken:
        print(f"✓ {len(cases)} self-test cases passed.")
    return 1 if broken else 0


def main(argv: list[str]) -> int:
    if "--self-test" in argv:
        return _self_test()
    failures = check(Path(__file__).resolve().parent.parent)
    if not failures:
        print(
            "✓ Every unreleased locking or extension migration is named in the upgrade guide."
        )
        return 0
    print(
        f"✗ These migrations lock a table or add an extension, and {_DOC} does not name them:"
    )
    for failure in failures:
        print(f"  {failure}")
    print(
        "\nAdd a note under the upcoming version saying what it locks or needs, naming it as "
        "<app>.<NNNN>.\nIf an operator cannot be affected, mark the operation "
        "'# upgrade-note-exempt: <reason>'."
    )
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
