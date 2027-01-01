# 521. An optimistic rollback undoes only its own write

A mutation that paints the cache in `onMutate` and can be in flight beside another write to
the same data settles through `src/lib/optimisticWrites.ts`: `beginRowWrite` for a row of a
list, `beginValueWrite` for a whole entry (a reorder), `beginOptimisticWrite` for any other
cache shape, `beginRowRemoval` for an optimistic removal from a list. It never restores the
snapshot taken in `onMutate`.

**Why.** The later of two snapshots already holds the earlier optimistic value, so two
refusals leave a refused value on screen; the earlier snapshot predates the later write, so
its refusal hides an accepted one.

**Contract.** Call `commit()` from `onSuccess` and `rollback()` from `onError`, once each.
A field shows the newest write still in flight, otherwise the last confirmed value, and a
value the server put in the cache meanwhile is left alone. If any write on the entry was
refused, the helper refetches it once the last one has settled, whether that last one was
accepted or refused: an accepted write can have been built on the refused value. That
refetch is a backstop, not the correction. A removal does not refetch itself; its caller
refreshes in `onSettled`.

**Order.** A write or removal that starts while another is in flight snapshots a list the
first one already changed. Put a row back from the order held across all of them
(`beginRowRemoval`), and a label pill back by the server's order (position, name), never by
an index taken from one snapshot.

**Known remaining sites.** Non-task mutations that still restore an `onMutate` snapshot are
tracked in issue #5689.
