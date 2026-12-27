"""Template retirement and apply-time phase exclusion (ADR-1720)."""

from django.db import migrations, models
from django.db.models import Value


class Migration(migrations.Migration):
    dependencies = [
        ("projects", "0204_task_milestone_link_at_day_end"),
    ]

    operations = [
        migrations.AddField(
            model_name="projecttemplate",
            name="retired_at",
            field=models.DateTimeField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="templateapplication",
            name="excluded_phases",
            field=models.JSONField(
                blank=True,
                db_default=Value([], output_field=models.JSONField()),
                default=list,
            ),
        ),
    ]
