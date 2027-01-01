# 521. An optimistic rollback undoes only its own write

A mutation that paints the cache in `onMutate` and can be in flight beside another write to
the same data settles through `src/lib/optimisticWrites.ts`: `beginRowWrite` for a row of a
list, `beginValueWrite` for a whole entry (a reorder), `beginOptimisticWrite` for any other
cache shape, `reinsertRows` for an optimistic removal. It never restores the snapshot taken
in `onMutate`.

**Why.** The later of two snapshots already holds the earlier optimistic value, so two
refusals leave a refused value on screen; the earlier snapshot predates the later write, so
its refusal hides an accepted one.

**Contract.** Call `commit()` from `onSuccess` and `rollback()` from `onError`, once each.
A field shows the newest write still in flight, otherwise the last confirmed value, and a
value the server put in the cache meanwhile is left alone. The helper refetches once the
last write on the entry has settled; that refetch is a backstop, not the correction.
