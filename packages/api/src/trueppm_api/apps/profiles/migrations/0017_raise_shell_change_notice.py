"""Mark existing accounts as returning users for the shell v2 "what moved" notice.

Apart from 0016 so that its ``AddField`` lock on the profile table, which every
authenticated request reads, is released before any row is written.
"""

from django.db import migrations

from trueppm_api.apps.profiles.backfill import raise_shell_change_notice


class Migration(migrations.Migration):
    dependencies = [
        ("profiles", "0016_userprofile_shell_change_notice_pending"),
    ]

    operations = [
        # Not elidable: a squash must keep it for databases that have not run it.
        migrations.RunPython(raise_shell_change_notice, migrations.RunPython.noop),
    ]
