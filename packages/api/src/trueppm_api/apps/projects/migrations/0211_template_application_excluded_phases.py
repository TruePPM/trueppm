"""Record which top-level rows an adopter left out of a template apply (ADR-1720)."""

from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("projects", "0208_project_template_retired_at"),
    ]

    operations = [
        migrations.AddField(
            model_name="templateapplication",
            name="excluded_phases",
            field=models.JSONField(blank=True, default=list),
        ),
    ]
