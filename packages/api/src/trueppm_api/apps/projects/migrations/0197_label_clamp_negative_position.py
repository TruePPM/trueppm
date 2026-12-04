from typing import Any

from django.db import migrations

from trueppm_api.apps.projects.backfill import frozen_clamp_negative_label_positions


def _clamp_negative_label_positions(apps: Any, schema_editor: Any) -> None:
    """One-time repair: reset label positions written below 0 before #5257 bounded them.

    Thin wrapper over a frozen helper in ``projects.backfill`` (CLAUDE.md migration
    rule 3). No constraint is added, so ``api:migration-constraint-safety`` does not
    apply; the serializer's ``min_value=0`` is what keeps new rows in range.
    """
    frozen_clamp_negative_label_positions(
        apps.get_model("projects", "Label"), apps.get_model("projects", "Project")
    )


class Migration(migrations.Migration):
    dependencies = [
        ("projects", "0196_task_milestone_link_on"),
    ]

    operations = [
        # Reverse is a noop: the negative value was out of range, and nothing reads
        # it back as meaningful.
        migrations.RunPython(
            _clamp_negative_label_positions, reverse_code=migrations.RunPython.noop
        ),
    ]
