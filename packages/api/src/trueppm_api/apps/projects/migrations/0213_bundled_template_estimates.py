"""Give the shipped starter templates three-point estimates (#4816).

Existing installs received the starters from 0145 with single durations, so the
first-run preview had no P80. 0145 is applied and frozen, so this refreshes the rows.
A starter the workspace retired, unpublished or replaced is left as it is.

The reverse is a no-op: a refreshed starter may already have seeded projects, and
removing the estimates (or the newer version) would rewrite what they came from.
"""

from __future__ import annotations

from typing import Any

from django.db import migrations


def refresh(apps: Any, schema_editor: Any) -> None:
    from trueppm_api.apps.projects.backfill_bundled_estimates import refresh_bundled_templates

    refresh_bundled_templates(apps.get_model("projects", "ProjectTemplate"))


class Migration(migrations.Migration):
    dependencies = [
        ("projects", "0212_template_retired_at_excluded_phases"),
    ]

    operations = [
        migrations.RunPython(refresh, migrations.RunPython.noop),
    ]
