"""Delete a large queryset in short, bounded statements."""

from __future__ import annotations

from typing import Any

#: Rows per DELETE statement. Small enough that no single statement holds a long
#: lock or emits a WAL spike; large enough that a nightly purge of a big table is
#: a few hundred statements, not millions.
PURGE_BATCH_SIZE = 5000


def delete_in_batches(qs: Any, *, batch_size: int | None = None) -> int:
    """Delete ``qs`` ``batch_size`` primary keys at a time; return the rows deleted.

    WHY not ``qs.delete()``: on a table that grew unbounded between purges that is
    one transaction over every expired row (long lock, WAL spike, replica lag).
    Each batch here commits on its own under autocommit, so progress survives an
    interrupted run and the next run resumes where it stopped. Callers must pass an
    unsliced queryset; ordering is dropped because the batch only needs *some* pks.
    """
    batch_size = PURGE_BATCH_SIZE if batch_size is None else batch_size
    model = qs.model
    total: int = 0
    while True:
        pks = list(qs.order_by().values_list("pk", flat=True)[:batch_size])
        if not pks:
            return total
        deleted, _ = model.objects.filter(pk__in=pks).delete()
        total += int(deleted)
        if len(pks) < batch_size:
            return total
