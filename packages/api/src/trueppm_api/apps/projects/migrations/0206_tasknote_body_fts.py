from django.contrib.postgres.indexes import GinIndex
from django.contrib.postgres.search import SearchVector
from django.db import migrations

from trueppm_api.apps.projects.migration_helpers import repair_invalid_concurrent_index_op

_INDEX = "ix_tasknote_body_fts"


class Migration(migrations.Migration):
    # CREATE INDEX CONCURRENTLY cannot run inside a transaction. It keeps note
    # writes flowing while the index builds on a populated table (#751). With
    # atomic = False a deploy can stop after the build and before the migration
    # is recorded, so the rerun must tolerate an existing index, and must drop an
    # INVALID one left by an interrupted build (#4357).
    atomic = False

    dependencies = [
        ("projects", "0204_task_milestone_link_at_day_end"),
    ]

    operations = [
        migrations.SeparateDatabaseAndState(
            database_operations=[
                repair_invalid_concurrent_index_op(_INDEX),
                migrations.RunSQL(
                    # The expression must match what SearchVector("body",
                    # config="english") compiles to, or search cannot use the index.
                    sql=(
                        f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {_INDEX} "
                        "ON projects_tasknote USING gin "
                        "((to_tsvector('english'::regconfig, COALESCE(body, ''))));"
                    ),
                    reverse_sql=f"DROP INDEX CONCURRENTLY IF EXISTS {_INDEX};",
                ),
            ],
            state_operations=[
                migrations.AddIndex(
                    model_name="tasknote",
                    index=GinIndex(
                        SearchVector("body", config="english"),
                        name=_INDEX,
                    ),
                ),
            ],
        ),
    ]
