"""The governance label is described as a label everywhere an integrator reads it (#5688).

It blocks nothing, so no governance surface may say that it governs, enforces or
requires anything, or call it by its old name. The verb checks read only text about the
label: schema text on a governance field, and paragraphs that say "govern..." on the pages
that describe it (elsewhere "governance" is Enterprise identity or portfolio governance).
MCP tool text is checked beside the tools, in ``packages/mcp/tests``.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from datetime import date
from pathlib import Path
from typing import Any

import pytest

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.projects.seed.exporter import export_project

REPO = Path(__file__).resolve().parents[5]
DOCS = "packages/website/src/content/docs"
FORBIDDEN = re.compile(r"\b(governs|governed|enforces?|enforced|requires?)\b", re.IGNORECASE)
OLD_NAME = re.compile(r"governance[ -](class|model)\b", re.IGNORECASE)
#: Frozen release snapshots and the roadmap's history keep the name those releases used.
HISTORY = re.compile(r"^(\d+\.\d+/|overview/roadmap\.md$)")


def _governance_descriptions(node: Any, name: str = "") -> Iterator[str]:
    """Every description on a schema property or parameter named for governance."""
    if isinstance(node, dict):
        label = node.get("name") if "in" in node else name
        if "governance" in str(label) and isinstance(node.get("description"), str):
            yield node["description"]
        for key, value in node.items():
            yield from _governance_descriptions(value, key)
    elif isinstance(node, list):
        for value in node:
            yield from _governance_descriptions(value, name)


def test_schema_text_never_says_the_label_acts() -> None:
    schema = json.loads((REPO / "docs/api/openapi.json").read_text())
    texts = list(_governance_descriptions(schema))
    assert texts
    assert [t for t in texts if FORBIDDEN.search(t)] == []


def test_the_task_field_marks_hybrid_deprecated() -> None:
    schema = json.loads((REPO / "docs/api/openapi.json").read_text())
    for component in (
        "Task",
        "TaskRequest",
        "TaskScheduleRow",
        "TaskClassificationState",
        "SeedDocumentTask",
    ):
        text = schema["components"]["schemas"][component]["properties"]["governance_class"][
            "description"
        ]
        assert "`hybrid` is deprecated: use `flow` or `gated`" in text, component


@pytest.mark.parametrize(
    "page",
    [
        "api/reference/templates.md",
        "features/mcp-server.md",
        "features/task-classification.md",
        "features/unified-data-model.md",
        "getting-started/hybrid-setup.md",
    ],
)
def test_docs_paragraphs_about_governance_never_say_it_acts(page: str) -> None:
    """By paragraph, so a wrapped sentence is read whole and a bare "governed" counts."""
    paragraphs = re.split(r"\n\s*\n", (REPO / DOCS / page).read_text())
    about = [p for p in paragraphs if re.search(r"\bgovern", p, re.IGNORECASE)]
    assert about
    assert [p for p in about if FORBIDDEN.search(p)] == []


def test_nothing_unreleased_or_live_uses_the_old_name() -> None:
    """Every live docs page, pending release note and the schema, so a new page counts too."""
    docs = REPO / DOCS
    pages = [p for p in docs.rglob("*.md*") if not HISTORY.match(p.relative_to(docs).as_posix())]
    assert pages
    texts = [*pages, *(REPO / "changelog.d").glob("*.md"), REPO / "docs/api/openapi.json"]
    assert [str(p.relative_to(REPO)) for p in texts if OLD_NAME.search(p.read_text())] == []


@pytest.mark.django_db
def test_an_export_keeps_hybrid() -> None:
    """C.2: the seed export writes the stored value, not the project default."""
    from django.contrib.auth import get_user_model

    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.projects.models import Calendar, Project, Task

    user = get_user_model().objects.create_user(username="exp", email="exp@x.test")
    project = Project.objects.create(
        name="P", start_date=date(2026, 1, 5), calendar=Calendar.objects.create(name="C")
    )
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    Task.objects.create(project=project, name="Old", wbs_path="1", governance_class="hybrid")
    assert '"governance_class": "hybrid"' in json.dumps(
        export_project(project, requesting_user=user)
    )
