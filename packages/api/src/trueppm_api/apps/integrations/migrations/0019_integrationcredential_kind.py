from typing import Any

from django.db import migrations, models

from trueppm_api.apps.integrations.backfill import frozen_backfill_credential_kind


def backfill_kind(apps: Any, schema_editor: Any) -> None:
    frozen_backfill_credential_kind(apps.get_model("integrations", "IntegrationCredential"))


class Migration(migrations.Migration):
    dependencies = [
        ("integrations", "0018_sync_project"),
    ]

    operations = [
        migrations.AddField(
            model_name="integrationcredential",
            name="kind",
            field=models.CharField(
                choices=[
                    ("task_link", "Task link"),
                    ("external_source", "External task source"),
                ],
                db_default="task_link",
                default="task_link",
                max_length=16,
            ),
        ),
        # Kind must be right before uniqueness is keyed on it (migration rule 7).
        migrations.RunPython(backfill_kind, migrations.RunPython.noop),
        # Add before remove, so the table is never without a uniqueness rule.
        migrations.AddConstraint(
            model_name="integrationcredential",
            constraint=models.UniqueConstraint(
                fields=("user", "kind", "provider"),
                name="integrations_credential_unique_per_user_kind_provider",
            ),
        ),
        migrations.RemoveConstraint(
            model_name="integrationcredential",
            name="integrations_credential_unique_per_user_provider",
        ),
    ]
