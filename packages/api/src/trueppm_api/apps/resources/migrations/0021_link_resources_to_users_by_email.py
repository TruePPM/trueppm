from django.conf import settings
from django.db import migrations

from trueppm_api.apps.resources.backfill import link_unlinked_resources


class Migration(migrations.Migration):
    """One-time link of user-less resources to the single account sharing their email.

    Pairs with removing the read-time email match from ``is_me`` and the Board "My tasks"
    filter (``?mine=true``): without this, every install relying on that match would see
    an empty "My tasks" after upgrade.
    Not elidable and reversed as a no-op (the original links are indistinguishable).
    """

    dependencies = [
        ("resources", "0020_projectresource_booking_and_overage"),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.RunPython(link_unlinked_resources, migrations.RunPython.noop),
    ]
