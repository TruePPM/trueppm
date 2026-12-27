from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("projects", "0206_tasknote_body_fts"),
        ("projects", "0209_methodology_stamp"),
    ]

    operations = [
        migrations.AddField(
            model_name="pokersession",
            name="rationale",
            field=models.CharField(blank=True, db_default="", default="", max_length=1000),
        ),
    ]
