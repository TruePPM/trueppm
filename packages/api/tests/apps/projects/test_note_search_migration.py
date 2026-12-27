"""The note search index migration can be run again after an interrupted deploy (#751).

``0206`` is not atomic, so a deploy can stop with the index built and the migration
unrecorded. The rerun must succeed, or the API container crash-loops on upgrade.
"""

from __future__ import annotations

import pytest
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.db.migrations.recorder import MigrationRecorder

_INDEX = "ix_tasknote_body_fts"
_BEFORE = ("projects", "0204_task_milestone_link_at_day_end")
_TARGET = ("projects", "0206_tasknote_body_fts")


def _index_is_valid() -> bool | None:
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid "
            "WHERE c.relname = %s",
            [_INDEX],
        )
        row = cursor.fetchone()
    return None if row is None else bool(row[0])


def _migrate(*targets: tuple[str, str]) -> None:
    MigrationExecutor(connection).migrate(list(targets))


@pytest.mark.django_db(transaction=True)
def test_rerun_with_the_index_already_built_and_reverse() -> None:
    leaves = MigrationExecutor(connection).loader.graph.leaf_nodes()
    try:
        assert _index_is_valid() is True
        MigrationRecorder(connection).record_unapplied(*_TARGET)

        _migrate(_TARGET)

        assert _index_is_valid() is True
        assert _TARGET in MigrationRecorder(connection).applied_migrations()

        _migrate(_BEFORE)
        assert _index_is_valid() is None
    finally:
        _migrate(*leaves)
    assert _index_is_valid() is True
