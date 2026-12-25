"""A row lock on another table must not lock a joined ``Task`` row (#5520).

``SELECT ... FOR UPDATE`` without ``OF`` locks every table in its ``FROM`` clause, so
``X.objects.select_for_update().select_related("task")`` locks the task too, and locks it
plain ``FOR UPDATE``: the ``FOR NO KEY UPDATE`` default lives on ``TaskQuerySet``, which a
queryset of ``X`` never consults. A caller that then draws the project's sync cursor closes
the cycle ``test_task_lock_order.py`` describes. A join made by a lookup
(``.filter(task__status=...)``) locks the same way as one made by ``select_related``, and
so does one made by the locked model's own ``Meta.ordering``
(``AcceptanceCriterion`` orders by ``task``, which orders by the task's WBS position).

So this reads every ``select_for_update()`` in the shipped source and requires ``of=`` on
any whose queryset joins, never naming a path that reaches ``Task``. A caller that needs
the task locked takes that lock through ``Task.objects``, or passes ``no_key=True`` when
the joined rows are meant to be locked with its own.

The scan follows a queryset held in a local variable. It cannot see the joins of a
queryset passed in as an argument, returned by a helper, or added by a custom manager.
The default ordering is read only for a model the expression names: not for
``model.objects`` with a variable model, not when the ordering is an expression rather
than a field name, and not when it reaches the task through a second model's ordering.
"""

from __future__ import annotations

import ast
from collections.abc import Iterator
from pathlib import Path

import pytest
from django.apps import apps
from django.core.exceptions import FieldDoesNotExist
from django.db import models, transaction

import trueppm_api
from trueppm_api.apps.projects.models import AcceptanceCriterion, Task, TaskRecurrenceRule

_SRC = Path(trueppm_api.__file__).parent
_FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)


def _models_named(name: str, aliases: dict[str, str]) -> list[type[models.Model]]:
    wanted = aliases.get(name, name)
    return [m for m in apps.get_models() if m.__name__ == wanted]


def _reaches_task(model: type[models.Model], path: str) -> bool:
    """Whether ``path`` joins the task table: it goes through a relation to ``Task``.

    ``task`` alone joins only for ``select_related`` / ``of``; as a lookup (``task=``,
    ``task__in=``) it compares the local column, which :func:`_problems` accounts for.
    """
    current: type[models.Model] | None = model
    for part in path.split("__"):
        if current is None:
            return False
        try:
            field = current._meta.get_field(part)
        except FieldDoesNotExist:
            return False
        related = field.related_model
        current = related if isinstance(related, type) else None
        if current is Task:
            return True
    return False


def _is_local_column(model: type[models.Model], path: str) -> bool:
    """``task``, ``task__pk``, ``task__in``...: a lookup answered without a join."""
    parts = path.split("__")
    if len(parts) == 1:
        return True
    try:
        field = model._meta.get_field(parts[0])
    except FieldDoesNotExist:
        return True
    if not field.concrete:
        return False
    if parts[1] in {"pk", "id"}:
        return True
    related = field.related_model
    if not isinstance(related, type):
        return True
    try:
        related._meta.get_field(parts[1])
    except FieldDoesNotExist:
        return True
    return False


def _default_ordering_joins(model: type[models.Model]) -> list[str]:
    """The entries of ``Meta.ordering`` that make a query on ``model`` join the task.

    Ordering by a relation orders by the related model's own default ordering, so
    ``ordering = ["task"]`` joins the task table while ``Task`` has one (it does, by WBS
    position), and ``task__name`` always joins. ``task_id`` and ``task__pk`` read the
    local column. Only string entries are read.
    """
    joined: list[str] = []
    for entry in model._meta.ordering or ():
        path = entry.lstrip("-") if isinstance(entry, str) else ""
        parts = path.split("__") if path else []
        current = model
        for index, part in enumerate(parts):
            try:
                field = current._meta.get_field(part)
            except FieldDoesNotExist:
                break
            related = field.related_model
            if not isinstance(related, type) or part != field.name:
                break
            if related is Task:
                rest = parts[index + 1 :]
                if rest not in (["pk"], ["id"]) and (rest or Task._meta.ordering):
                    joined.append(path)
                break
            current = related
    return joined


def _whole_chain(call: ast.Call, parents: dict[ast.AST, ast.AST]) -> ast.expr:
    """The full ``X.objects.a().b()`` expression ``call`` is one link of."""
    top: ast.expr = call
    while True:
        up = parents.get(top)
        if isinstance(up, ast.Attribute) or (isinstance(up, ast.Call) and up.func is top):
            top = up
        else:
            return top


def _links(expr: ast.expr, scope: ast.AST, seen: frozenset[str]) -> Iterator[ast.expr]:
    """Every method call in the chain, and its root, following local variables back."""
    node = expr
    while True:
        if isinstance(node, ast.Call):
            yield node
            node = node.func
        elif isinstance(node, ast.Attribute):
            node = node.value
        else:
            break
    yield node
    if isinstance(node, ast.Name) and node.id not in seen:
        for stmt in ast.walk(scope):
            targets: list[ast.expr] = []
            if isinstance(stmt, ast.Assign):
                targets = stmt.targets
            elif isinstance(stmt, ast.AnnAssign):
                targets = [stmt.target]
            value = getattr(stmt, "value", None)
            if value is not None and any(
                isinstance(t, ast.Name) and t.id == node.id for t in targets
            ):
                yield from _links(value, scope, seen | {node.id})


def _strings(node: ast.AST) -> list[str]:
    return [
        n.value for n in ast.walk(node) if isinstance(n, ast.Constant) and isinstance(n.value, str)
    ]


def _problems(call: ast.Call, chain: ast.expr, scope: ast.AST, aliases: dict[str, str]) -> str:
    """Why this lock is refused, or ``""``."""
    roots: list[type[models.Model]] = []
    related: list[str] = []
    lookups: list[str] = []
    methods: set[str] = set()
    joins_everything = has_select_related = False
    for link in _links(chain, scope, frozenset()):
        if isinstance(link, ast.Name):
            roots += _models_named(link.id, aliases)
        if not (isinstance(link, ast.Call) and isinstance(link.func, ast.Attribute)):
            continue
        method = link.func.attr
        methods.add(method)
        if method == "select_related":
            has_select_related = True
            paths = [s for arg in link.args for s in _strings(arg)]
            related += paths
            joins_everything |= not paths
        elif method != "select_for_update":
            for arg in [*link.args, *(k.value for k in link.keywords)]:
                lookups += [s.lstrip("-") for s in _strings(arg) if "__" in s]
                lookups += [
                    k.arg
                    for n in ast.walk(arg)
                    if isinstance(n, ast.Call)
                    for k in n.keywords
                    if k.arg and "__" in k.arg
                ]
            lookups += [k.arg for k in link.keywords if k.arg and "__" in k.arg]
    if Task in roots or any(
        k.arg == "no_key" and isinstance(k.value, ast.Constant) and k.value.value is True
        for k in call.keywords
    ):
        # The mode covers every table joined; Task's own queryset supplies it by default.
        return ""
    # ``order_by()`` replaces the default ordering; ``get()``, ``exists()`` and ``count()``
    # drop it.
    by_default = (
        []
        if methods & {"order_by", "get", "exists", "count"}
        else [p for m in roots for p in _default_ordering_joins(m)]
    )
    if not roots:
        # The root is a variable model (``model.objects``) or an argument: judge its
        # lookups as if it were any of the models that point at a task.
        roots = [
            m
            for m in apps.get_models()
            if any(f.related_model is Task for f in m._meta.concrete_fields)
        ]
    of = next((k.value for k in call.keywords if k.arg == "of"), None)
    if of is not None:
        named = [p for p in _strings(of) if p != "self"]
        bad = [p for p in named for m in roots if _reaches_task(m, p)]
        return f"of= names {bad}, which locks the joined task" if bad else ""
    if has_select_related:
        what = "every foreign key" if joins_everything else ", ".join(related)
        return f"select_related({what}) without of= locks the joined rows too"
    joined = [
        p for p in lookups for m in roots if _reaches_task(m, p) and not _is_local_column(m, p)
    ]
    if joined:
        return f"the lookup {joined} joins the task, and without of= locks it"
    if by_default:
        return f"the model's Meta.ordering {by_default} joins the task, and without of= locks it"
    return ""


def _scan(source: str) -> tuple[int, dict[int, str]]:
    """``(locks seen, {line: why refused})`` for one module's source."""
    tree = ast.parse(source)
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    aliases = {
        a.asname: a.name
        for node in ast.walk(tree)
        if isinstance(node, ast.ImportFrom)
        for a in node.names
        if a.asname
    }
    seen = 0
    refused: dict[int, str] = {}
    for node in ast.walk(tree):
        if not (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "select_for_update"
        ):
            continue
        seen += 1
        scope: ast.AST = node
        while scope in parents and not isinstance(scope, _FUNCTIONS):
            scope = parents[scope]
        problem = _problems(node, _whole_chain(node, parents), scope, aliases)
        if problem:
            refused[node.lineno] = problem
    return seen, refused


def test_no_row_lock_reaches_a_joined_task() -> None:
    seen = 0
    refused: list[str] = []
    for path in sorted(_SRC.rglob("*.py")):
        count, problems = _scan(path.read_text())
        seen += count
        refused += [f"{path.relative_to(_SRC)}:{line}: {why}" for line, why in problems.items()]
    assert seen > 100, "the scan no longer finds the locks it is meant to read"
    assert not refused, (
        "Add of=('self',), and lock the task through Task.objects if it must be locked:\n"
        + "\n".join(refused)
    )


@pytest.mark.parametrize(
    "queryset",
    [
        'TimeEntry.objects.select_for_update().select_related("task")',
        'TimeEntry.objects.select_related("task").select_for_update().first()',
        'TimeEntry.objects.select_for_update().select_related("user", "task__sprint")',
        "TimeEntry.objects.select_for_update().select_related()",
        "TimeEntry.objects.select_for_update().filter(task__status='x')",
        "TimeEntry.objects.filter(Q(task__sprint__name='x')).select_for_update()",
        "TimeEntry.objects.select_for_update().order_by('-task__name')",
        'TimeEntry.objects.select_for_update(of=("self", "task")).select_related("task")',
        'SprintScopeChange.objects.select_for_update().select_related("sprint__target_milestone")',
        'entry.scope.select_for_update().select_related("entry__task")',
        "entry.links.select_for_update().filter(source__is_deleted=False)",
        "AcceptanceCriterion.objects.select_for_update()",
        "AcceptanceCriterion.objects.select_for_update().filter(pk=1).first()",
    ],
)
def test_the_scan_refuses_a_lock_that_joins_the_task(queryset: str) -> None:
    in_one_expression = f"def f(entry):\n    return {queryset}\n"
    assert _scan(in_one_expression)[1].keys() == {2}
    before, _, after = queryset.partition(".select_for_update")
    through_a_variable = (
        f"def f(entry):\n    qs = {before}\n    return qs.select_for_update{after}\n"
    )
    assert _scan(through_a_variable)[1].keys() == {3}


@pytest.mark.parametrize(
    "queryset",
    [
        'TimeEntry.objects.select_for_update(of=("self",)).select_related("task")',
        "TimeEntry.objects.select_for_update().filter(task=t, task__in=ts, task__pk=1)",
        'Task.objects.select_for_update().select_related("sprint")',
        "TaskRelation.objects.select_for_update(no_key=True).filter(target__is_deleted=False)",
        'TemplateApplication.objects.select_for_update(of=("self", "project"))'
        '.select_related("project")',
        'AcceptanceCriterion.objects.select_for_update(of=("self",))',
        'AcceptanceCriterion.objects.select_for_update().order_by("position")',
        "AcceptanceCriterion.objects.select_for_update().get(pk=1)",
        "TaskRecurrenceRule.objects.select_for_update()",
    ],
)
def test_the_scan_accepts_a_lock_that_does_not(queryset: str) -> None:
    assert _scan(f"def f(t, ts):\n    return {queryset}\n") == (1, {})


@pytest.mark.django_db
def test_a_default_ordering_by_task_really_joins_and_locks_it() -> None:
    """What the scan assumes of ``Meta.ordering``, read from the SQL Django compiles."""
    assert _default_ordering_joins(AcceptanceCriterion) == ["task"]
    assert _default_ordering_joins(TaskRecurrenceRule) == []
    join = f'JOIN "{Task._meta.db_table}"'
    own = f'FOR UPDATE OF "{AcceptanceCriterion._meta.db_table}"'
    with transaction.atomic():
        default = str(AcceptanceCriterion.objects.select_for_update().query)
        own_rows = str(AcceptanceCriterion.objects.select_for_update(of=("self",)).query)
        reordered = str(AcceptanceCriterion.objects.select_for_update().order_by("position").query)
    # Without OF, the lock clause covers every table in FROM, the joined task included.
    assert join in default and default.endswith("FOR UPDATE")
    assert join in own_rows and own_rows.endswith(own)
    assert join not in reordered
