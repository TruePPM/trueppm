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
refetch is a backstop, not the correction. A hook invalidates the entry itself
from `onSuccess`, not `onSettled`, and if it must also refetch after a refusal when the
entry was not loaded, it calls `refetchAfterRefusal` just before `rollback()`, so the two
share one refetch. A removal does not
refetch itself; its caller refreshes in `onSettled`, with `refetchAfterRefusal` when refused.

**Accepted dates wait for the recalculation.** After an accepted drag or resize the server
answers with the old dates until CPM has run, so a refetch would snap the bar back.
`useRescheduleTask` therefore holds the task list (`holdRefetch`) before it commits, and
every refetch a refusal asks for meanwhile, on any task, becomes one when the hold ends
(`releaseRefetch`). The hold lasts 3 seconds from the newest accepted drag and, with the
socket live, is extended while a recalculation runs, up to 33 seconds in all. It belongs to
the query client, so it outlives the view, and to one project's list, so another project is
not held. With no hold open a refusal refetches at once. A refused write that touches
`['tasks', projectId]` must call `refetchAfterRefusal`, never `invalidateQueries`. The
refetch that follows an *accepted* write of another kind is not held. The offline queue
flushes (`useBoardOffline.ts`, `useBlockerOffline.ts`) refetch unconditionally on purpose:
they reconcile after a reconnect, whatever each replayed write answered.

**Order.** A write or removal that starts while another is in flight snapshots a list the
first one already changed. Put a row back from the order held across all of them
(`beginRowRemoval`), and a label pill back by the server's order (position, name), never by
an index taken from one snapshot.

**Known remaining sites.** Non-task mutations that still restore an `onMutate` snapshot are
tracked in issue #5689.
