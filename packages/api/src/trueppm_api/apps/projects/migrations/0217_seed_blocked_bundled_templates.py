"""Seed the starter templates that 0145 skipped over a name clash (#5580).

0145 has shipped and matched on name alone, so it is left as it ran and the gap is
repaired here. A no-op on a fresh install, where no template can hold a starter's name.
"""

from __future__ import annotations

from typing import Any

from django.db import migrations


def seed(apps: Any, schema_editor: Any) -> None:
    from trueppm_api.apps.projects.backfill_bundled_templates import (
        seed_blocked_bundled_templates,
    )

    seed_blocked_bundled_templates(apps.get_model("projects", "ProjectTemplate"))


def unseed(apps: Any, schema_editor: Any) -> None:
    from trueppm_api.apps.projects.backfill_bundled_templates import (
        BLOCKED_STARTER_SUFFIX,
        BUNDLED_TEMPLATE_NAMES,
    )

    # Only rows nobody has applied, as in 0145's reverse.
    apps.get_model("projects", "ProjectTemplate").objects.filter(
        name__in=[name + BLOCKED_STARTER_SUFFIX for name in BUNDLED_TEMPLATE_NAMES],
        source_kind="community",
        applications__isnull=True,
    ).delete()


class Migration(migrations.Migration):
    dependencies = [
        ("projects", "0213_project_recalculated_version"),
    ]

    operations = [
        migrations.RunPython(seed, unseed),
    ]
