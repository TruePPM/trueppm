"""Every ``stamp_answer`` call site is classified by who may read what it hashes.

``input_hash`` is a function of the whole ``engine_inputs`` document, so a response
serves it only to a caller who may read that document. The call sites are found
from source, so a new one fails here until it states why its caller qualifies.
"""

from __future__ import annotations

import ast
from collections import Counter
from pathlib import Path

import trueppm_api

_PACKAGE = Path(trueppm_api.__file__).parent

#: ``(module, enclosing function or class.method) -> (call count, reason)``.
CLASSIFIED: dict[tuple[str, str], tuple[int, str]] = {
    ("apps/projects/schedule_whatif_views.py", "ScheduleWhatIfView.post"): (
        1,
        "Needs Schedule and Resources to call. A recompute hashes the dependency "
        "list, so `agent_strips` withholds `input_hash` without Dependencies.",
    ),
    ("apps/scheduling/views.py", "_stamp_driving_chain"): (
        1,
        "Needs Dependencies to call. The whole schedule is hashed, so `input_hash` "
        "is dropped for an agent without Schedule. Velocity fields are not hashed.",
    ),
    ("apps/projects/baseline_decision_views.py", "ChangesetView.get"): (
        1,
        "Hashes a subset of the response body. Not readable by agent tokens.",
    ),
    ("apps/projects/baseline_decision_views.py", "BaselineDecisionPreviewView.get"): (
        1,
        "Hashes the response body itself. Not readable by agent tokens.",
    ),
    ("apps/projects/views.py", "TaskClassificationStateView.get"): (
        1,
        "Hashes the response body and the caller's own query.",
    ),
    ("apps/projects/unscheduled_views.py", "DependencyDryRunView.post"): (
        1,
        "Hashes the whole network, which any member may read. An `mcp:read` token is "
        "refused (`test_dry_run_is_not_for_agent_tokens`).",
    ),
    ("apps/projects/views.py", "ProjectVelocityView.get"): (
        1,
        "Hashes the response body after the velocity audience gate.",
    ),
}


def _call_sites() -> Counter[tuple[str, str]]:
    found: Counter[tuple[str, str]] = Counter()

    def visit(node: ast.AST, module: str, scope: tuple[str, ...]) -> None:
        if isinstance(node, ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef):
            scope = (*scope, node.name)
        # Any reference, not only a direct call, so an alias or a partial is seen too.
        name = getattr(node, "id", None) or getattr(node, "attr", None)
        if isinstance(node, ast.Name | ast.Attribute) and name == "stamp_answer":
            found[(module, ".".join(scope))] += 1
        for child in ast.iter_child_nodes(node):
            visit(child, module, scope)

    for path in _PACKAGE.rglob("*.py"):
        module = path.relative_to(_PACKAGE).as_posix()
        visit(ast.parse(path.read_text(encoding="utf-8")), module, ())
    return found


def _bypasses() -> list[str]:
    """References the call-site count cannot see: a renamed import or a direct hash."""
    found: list[str] = []
    for path in _PACKAGE.rglob("*.py"):
        module = path.relative_to(_PACKAGE).as_posix()
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.alias):
                name = node.name
                if name == "stamp_answer" and node.asname:
                    found.append(f"{module}: stamp_answer imported as {node.asname}")
            else:
                name = getattr(node, "id", None) or getattr(node, "attr", None)
            if name == "canonical_input_hash" and not module.endswith("answer_stamp.py"):
                found.append(f"{module}: canonical_input_hash")
    return found


def test_stamp_answer_is_not_renamed_or_bypassed() -> None:
    assert _bypasses() == []


def test_every_stamp_answer_call_site_is_classified() -> None:
    assert dict(_call_sites()) == {site: count for site, (count, _) in CLASSIFIED.items()}
