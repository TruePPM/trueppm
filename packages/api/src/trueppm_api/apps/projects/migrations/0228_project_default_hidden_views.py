from django.db import migrations, models


class Migration(migrations.Migration):
    """Project default view set (ADR-1801): nullable columns, additive only."""

    dependencies = [("projects", "0227_share_link_show_phases")]

    operations = [
        migrations.AddField(
            model_name=name,
            name="default_hidden_views",
            field=models.JSONField(blank=True, null=True),
        )
        for name in ("historicalproject", "project")
    ]
