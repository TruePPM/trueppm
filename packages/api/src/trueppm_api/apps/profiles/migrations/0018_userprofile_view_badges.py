from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("profiles", "0017_raise_shell_change_notice")]

    operations = [
        migrations.AddField(
            model_name="userprofile",
            name="view_badges",
            field=models.BooleanField(
                db_default=False, default=False, help_text="Show live-state badges on view tabs."
            ),
        ),
    ]
