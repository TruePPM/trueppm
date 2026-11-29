from typing import Any

from django.db import migrations

from trueppm_api.apps.projects.backfill import (
    frozen_clear_all_uncommitted_cpm_output,
    frozen_rollup_phase_statuses,
)


def _rollup_phase_status(apps: Any, schema_editor: Any) -> None:
    """One-time repair: write the rolled-up status on phases that predate the rollup (#3531).

    The recompute now materializes a phase's status, but it only reaches a project
    when it next recalculates. Thin wrapper over a frozen helper in
    ``projects.backfill`` (CLAUDE.md migration rule 3). A phase that settles to
    BACKLOG leaves the committed set, so the frozen CPM-output clear runs after.
    No constraint is added, so ``api:migration-constraint-safety`` does not apply.
    """
    task_model = apps.get_model("projects", "Task")
    project_model = apps.get_model("projects", "Project")
    if frozen_rollup_phase_statuses(task_model, project_model):
        frozen_clear_all_uncommitted_cpm_output(task_model, project_model)


class Migration(migrations.Migration):
    dependencies = [
        ("projects", "0190_sprint_commitment_status"),
    ]

    operations = [
        # Reverse is a noop: the prior stored value was the stale NOT_STARTED the
        # rollup exists to remove, and the next recompute re-derives it anyway.
        migrations.RunPython(_rollup_phase_status, reverse_code=migrations.RunPython.noop),
    ]
