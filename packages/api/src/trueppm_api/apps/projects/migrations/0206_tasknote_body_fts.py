from django.contrib.postgres.indexes import GinIndex
from django.contrib.postgres.operations import AddIndexConcurrently
from django.contrib.postgres.search import SearchVector
from django.db import migrations


class Migration(migrations.Migration):
    # CREATE INDEX CONCURRENTLY cannot run inside a transaction. It keeps note
    # writes flowing while the index builds on a populated table (#751).
    atomic = False

    dependencies = [
        ("projects", "0204_task_milestone_link_at_day_end"),
    ]

    operations = [
        AddIndexConcurrently(
            model_name="tasknote",
            index=GinIndex(
                SearchVector("body", config="english"),
                name="ix_tasknote_body_fts",
            ),
        ),
    ]
