"""Every test that asserts on elapsed time carries the ``wall_clock`` marker.

CI runs ``-m "not wall_clock"`` under pytest-xdist and the marked tests serially
afterwards, because contention and coverage tracing stretch elapsed time. An
unmarked timing assertion would land in the parallel leg and flake.

The scan is an AST heuristic over ``tests/*.py``: inside a ``test*`` function, a
name assigned from ``perf_counter()`` / ``monotonic()`` (or arithmetic on one) is
"elapsed", and an ``assert`` whose condition reads such a value needs the marker.

Blind spots, all accepted: an assertion inside a non-test helper or fixture; a
value that passes through a function call, tuple unpacking, container or
attribute; a failure raised some other way (``if ...: raise``, ``pytest.fail``);
other clocks (``time.time``, ``process_time``, ``*_ns``); a clock imported under
another name.

``SIGALRM`` and ``timeout=`` watchdogs are also a blind spot: a test or module with a
tight one must be marked by hand. The 10 s ``HANG_SECONDS`` hang guard in
``test_contract_fuzz.py`` is deliberately unmarked because its margin is large.
"""

from __future__ import annotations

import ast
import tomllib
from pathlib import Path

import pytest

_CLOCKS = {"perf_counter", "monotonic"}
_TESTS_DIR = Path(__file__).parent


def _reads_clock(node: ast.expr, elapsed: set[str]) -> bool:
    """Whether ``node`` is built from a clock reading, without looking through calls."""
    if isinstance(node, ast.Call):
        func = node.func
        name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", None)
        return name in _CLOCKS
    if isinstance(node, ast.Name):
        return node.id in elapsed
    return any(
        _reads_clock(child, elapsed)
        for child in ast.iter_child_nodes(node)
        if isinstance(child, ast.expr)
    )


def _asserts_on_elapsed(func: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    elapsed: set[str] = set()
    # Repeat until stable: ast.walk is breadth-first, not source order.
    while True:
        before = len(elapsed)
        for node in ast.walk(func):
            if isinstance(node, ast.Assign) and _reads_clock(node.value, elapsed):
                elapsed.update(t.id for t in node.targets if isinstance(t, ast.Name))
        if len(elapsed) == before:
            break
    return any(
        isinstance(node, ast.Assert) and _reads_clock(node.test, elapsed) for node in ast.walk(func)
    )


def _is_marker(node: ast.AST) -> bool:
    return any(isinstance(n, ast.Attribute) and n.attr == "wall_clock" for n in ast.walk(node))


def _unmarked(source: str) -> list[str]:
    """Names of the test functions in ``source`` that need the marker and lack it."""
    tree = ast.parse(source)
    for stmt in tree.body:
        if (
            isinstance(stmt, ast.Assign)
            and any(getattr(t, "id", None) == "pytestmark" for t in stmt.targets)
            and _is_marker(stmt.value)
        ):
            return []
    found: list[str] = []

    def visit(body: list[ast.stmt], marked: bool) -> None:
        for node in body:
            if not isinstance(node, ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef):
                continue
            here = marked or any(_is_marker(d) for d in node.decorator_list)
            if isinstance(node, ast.ClassDef):
                visit(node.body, here)
            elif node.name.startswith("test") and not here and _asserts_on_elapsed(node):
                found.append(node.name)

    visit(tree.body, False)
    return found


def test_timing_assertions_are_marked() -> None:
    offenders = [
        f"{path.name}::{name}"
        for path in sorted(_TESTS_DIR.glob("*.py"))
        for name in _unmarked(path.read_text(encoding="utf-8"))
    ]
    assert not offenders, (
        "these tests assert on elapsed time without @pytest.mark.wall_clock, so CI would "
        f"run them under xdist contention: {offenders}"
    )


_TIMED = """
def test_x():
    t0 = time.perf_counter()
    work()
    elapsed = time.perf_counter() - t0
    assert elapsed < 1.0
"""


@pytest.mark.parametrize(
    ("source", "expected"),
    [
        (_TIMED, ["test_x"]),
        ("def test_x():\n    t = monotonic()\n    assert monotonic() - t < 5\n", ["test_x"]),
        ("@pytest.mark.wall_clock" + _TIMED, []),
        ("pytestmark = pytest.mark.wall_clock\n" + _TIMED, []),
        # A clock value handed to the code under test is not a timing assertion.
        ("def test_x():\n    r = run(deadline=time.monotonic() + 9)\n    assert r\n", []),
    ],
    ids=["elapsed-name", "inline", "decorated", "module-mark", "deadline-argument"],
)
def test_the_scan_itself(source: str, expected: list[str]) -> None:
    assert _unmarked(source) == expected


def test_mutmut_deselects_wall_clock() -> None:
    """mutmut appends ``pytest_add_cli_args`` to every run, clean-test pass included.

    A wall-clock budget measured inside its instrumented sandbox aborts the whole
    measurement with no kill signal (#5420), so the marker must be deselected there.
    """
    pyproject = _TESTS_DIR.parent / "pyproject.toml"
    args = tomllib.loads(pyproject.read_text())["tool"]["mutmut"]["pytest_add_cli_args"]
    assert "-m" in args, "mutmut must pass -m to deselect wall_clock tests"
    assert args[args.index("-m") + 1] == "not wall_clock"
