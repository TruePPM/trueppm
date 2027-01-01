"""The governance label is described as a label everywhere an integrator reads it (#5688).

It blocks nothing, so no governance surface may say that it governs, enforces or
requires anything. The check reads only text attached to a governance field, not prose
elsewhere that explains this rule.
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
FORBIDDEN = re.compile(r"\b(governs|governed by|enforces?|requires?)\b", re.IGNORECASE)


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
    for component in ("Task", "TaskRequest", "TaskScheduleRow", "TaskClassificationState"):
        text = schema["components"]["schemas"][component]["properties"]["governance_class"][
            "description"
        ]
        assert "`hybrid` is deprecated: use `flow` or `gated`" in text, component


@pytest.mark.parametrize(
    "path",
    [
        "packages/website/src/content/docs/features/task-classification.md",
        "packages/website/src/content/docs/getting-started/hybrid-setup.md",
    ],
)
def test_docs_lines_about_governance_never_say_it_acts(path: str) -> None:
    lines = (REPO / path).read_text().splitlines()
    about = [line for line in lines if re.search("governance", line, re.IGNORECASE)]
    assert about
    assert [line for line in about if FORBIDDEN.search(line)] == []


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
