"""The project commitment date and the health report's age and note (ADR-1464).

Expand-only: three new columns, each nullable or carrying a database default, so a
pod still running the previous release keeps inserting projects during a rollout. The
``computed_health`` change is help text and issues no SQL.
"""

from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("projects", "0212_template_retired_at_excluded_phases"),
    ]

    operations = [
        migrations.AddField(
            model_name="historicalproject",
            name="commitment_date",
            field=models.DateField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="historicalproject",
            name="health_report_note",
            field=models.TextField(blank=True, db_default="", default="", max_length=500),
        ),
        migrations.AddField(
            model_name="historicalproject",
            name="health_reported_at",
            field=models.DateTimeField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="project",
            name="commitment_date",
            field=models.DateField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="project",
            name="health_report_note",
            field=models.TextField(blank=True, db_default="", default="", max_length=500),
        ),
        migrations.AddField(
            model_name="project",
            name="health_reported_at",
            field=models.DateTimeField(blank=True, null=True),
        ),
        migrations.AlterField(
            model_name="statusupdate",
            name="computed_health",
            field=models.CharField(
                help_text="Derived health band at post time: on_track, at_risk, critical or not_computable.",
                max_length=16,
            ),
        ),
    ]
