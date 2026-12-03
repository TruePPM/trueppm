# ADR-1549: The sync upload resolves its checkpoint conflict base through history, not by comparing it to `server_version`

## Status

Accepted (2026-12-03)

## Context

P3M layer: none. This is the OSS sync protocol (ADR-0082) and its field-level merge
guard (ADR-0217, #1718). Nothing here crosses the Enterprise boundary.

The batch upload (`POST /api/v1/projects/{id}/sync/`) guards against lost updates the
same way the REST `PATCH` does: a stale edit that overlaps a concurrent writer's fields
is refused, and a disjoint one merges. REST reads the client's base from
`X-Base-Version`, which is the row's own `server_version` (a per-row save counter). The
batch accepts a per-row `base_version` on the same scale, and otherwise falls back to the
envelope's `last_pulled_at`.

`last_pulled_at` is the `timestamp` the client adopted from its last pull. Since ADR-0686
that is a project `sync_seq` value: a sequence shared by every synced row in the project.
`_row_base_version` handed it to `_evaluate_conflict`, which asked
`instance.server_version <= base`. For a project whose sequence is at 500 and a task saved
twice, `2 <= 500` is always true, so the guard reported "client is current" and the edit
was applied with no field check (#2499). The fallback is the path the protocol documents
as the default and the one a WatermelonDB `synchronize()` client uses, because that helper
sends `lastPulledAt` and has no per-row base. No in-tree client implements the protocol
yet (the offline-sync page says so), so no shipped client depended on the inert behavior.

ADR-0686 deliberately left `server_version` a per-row save counter, because
`_concurrent_changed_fields` slices `current - base` history rows. Swapping the
comparison to `sync_seq` therefore answers *whether* the row moved since the
checkpoint but not *how many* history rows to diff.

## Decision

Resolve the checkpoint to the row's own `server_version` through history, then run the
existing per-row arithmetic unchanged.

1. `HistoricalTask` carries two extra, nullable columns: `history_sync_seq` and
   `history_server_version`, the source row's two counters when the history row was
   written. They come from an abstract `bases=` model and are filled by a
   `pre_create_historical_record` receiver. They are not tracked fields, so
   `diff_against` never reports them, and `X-Merged-Concurrent-Fields` does not start
   naming `sync_seq`.
2. `resolve_checkpoint_base(instance, checkpoint)`:
   - `instance.sync_seq <= checkpoint`: the row has not been written since the
     checkpoint, so the client is current. No query.
   - Otherwise the newest history row with `history_sync_seq <= checkpoint` is the state
     the client last pulled; its `history_server_version` becomes the base for
     `_concurrent_changed_fields`. That keeps the existing fail-closed checks: a gap above
     `MAX_CONFLICT_HISTORY_GAP`, and a history-less bulk write that bumped
     `server_version` without a history row.
   - No anchor (history written before this change, a row created after the checkpoint,
     or a model without the columns): ambiguous, so the row is reported as a conflict
     with `ambiguous: true` and not applied.
3. A row's own `base_version` still takes precedence and is still read on the
   `server_version` scale. The REST `X-Base-Version` path is unchanged.
4. A disjoint merge on the batch path now reports what the other writer changed as
   `concurrent_fields` on that row's `applied.tasks.updated` entry, the batch counterpart
   of the REST `X-Merged-Concurrent-Fields` header.

Only `Task` gets the columns, because `tasks` is the only collection the upload accepts
(ADR-0082 §B). `Project` and `Risk` use the guard only through REST, whose base is already
on the per-row scale.

### Alternatives considered

- **Drop the watermark fallback, so a row with no `base_version` is opted out of the
  merge.** It is honest and needs no migration, but it removes the guard from the only
  client shape the protocol advertises, a WatermelonDB client that sends `lastPulledAt`
  and nothing per row. Every such client would keep silent last-writer-wins, now by
  design. Rejected.
- **Compare `instance.sync_seq > checkpoint` and diff the whole bounded history.** Over-
  reports concurrent fields (every field the row ever changed inside the window), which
  turns many disjoint edits into conflicts. Rejected.
- **Select history rows where `history_sync_seq > checkpoint` and diff only those, with no
  `server_version` column.** It removes the counting arithmetic, but it also loses the
  check that a history-less bulk `QuerySet.update()` advanced the row, which the counter
  catches. Rejected in favor of translating to the counter.

## Consequences

- **Existing clients.** A client that sends `last_pulled_at` with no per-row
  `base_version` now gets per-row conflicts and merges where it previously got silent
  last-writer-wins. A client that sends neither keeps last-writer-wins, as before. A client
  that sends `base_version` sees no change. The response gains an optional
  `concurrent_fields` key on applied rows. `applied` rows were already free-form objects,
  so a client that ignores unknown keys is unaffected.
- **Retry of a create, and two pushes without a pull.** The checkpoint rule anchors a row
  to history at or below the client's `last_pulled_at`, and nothing excludes the caller's
  own history. An idempotent re-create (`upload.py`) of a row this client created after its
  `last_pulled_at` has no anchor and is reported `ambiguous`, although it applied before.
  Two pushes without a pull in between conflict with the client's own earlier edit for the
  same reason. A client pulls before every push, and retries a create only after a pull.
- **Upgrade skew (0.4 to 0.5).** The protocol shape is unchanged, so an old client against
  the new server and a new client against the old server both work. The new server simply
  enforces what the old one advertised. Against an old server, a new client that relies on
  `concurrent_fields` sees none and cannot tell a merge from an uncontended write. It is no
  worse off than before.
- **Transition.** History written before migration `projects.0194` has `NULL` columns. A
  row edited concurrently after the upgrade, whose only history at or below the client's
  checkpoint predates the migration, resolves to "no anchor" and fails closed (409-style
  conflict, `ambiguous: true`) until the client re-pulls. That is a reload prompt where the
  old code silently overwrote. A row nobody else touched is unaffected, because the
  `sync_seq` comparison short-circuits before any history read. There is no backfill: a
  pre-migration history row's counters cannot be reconstructed exactly, and an
  approximation is not needed to fail safe.
- **Bulk-written history is stamped too.** simple-history sends
  `pre_create_historical_record`, which the stamping receiver listens on, only from its
  per-row `post_save` path; `bulk_history_create` (behind `bulk_create_with_history` and
  `bulk_update_with_history`) sends nothing. Left alone, the phase reorder, the sprint-close
  rank clear, the inbound task sync and the seed importer would write `NULL` stamps after
  the migration as well, and a seeded task never saved since would have no anchor at all,
  so every concurrent edit to it would be ambiguous for good, not transitionally. `Task`'s
  history therefore uses `SyncCheckpointHistoryManager`, whose `bulk_history_create` reads
  the counters the caller's write just produced back from the task table (one `SELECT`)
  and stamps the inserted history rows (one bulk `UPDATE`), in the caller's transaction.
  Reading back rather than copying the in-memory instance matters: the rank clear sets
  `server_version` to an `F()` expression. The columns stay untracked, so `diff_against`
  and `X-Merged-Concurrent-Fields` are unchanged. After the upgrade, `NULL` stamps exist
  only on history written before it.
- **Cost.** One indexed history read (the anchor) plus the existing bounded slice, only for
  rows that moved past the checkpoint. Unmoved rows cost no query, as before.
- **Residual.** A write that bumps neither `server_version` nor history but changes a user
  field stays invisible, as it was under ADR-0217. `stamp_rows_with_sync_seq` moves
  `sync_seq` without a history row. That is correct for the outputs it stamps, which are
  CPM columns that history excludes.

### Threat model (STRIDE, on the new rule)

- **Spoofing / Elevation.** No new identity or permission path. Per-row RBAC
  (`can_user_edit_task`) runs before the guard, as before.
- **Tampering: forcing the guard off.** A client can always omit both `last_pulled_at` and
  `base_version` and get last-writer-wins. That opt-out existed before and is the same as
  REST without `X-Base-Version`. The guard protects honest offline clients from losing a
  concurrent edit. It is not an authorization control, and it cannot stop a client that
  is allowed to write the field from overwriting it. A forged *high* `last_pulled_at` (at
  or above the row's `sync_seq`) reads as "current" and applies, which is the same power as
  omitting it. A forged low value fails closed or reports more conflicts. No value turns
  another writer's change into a silent merge that omitting the base would not already
  allow.
- **Information disclosure.** The anchor and the history slice are read through
  `instance.history`, so they are scoped to the row being written, which the caller has
  already been authorized to edit. `concurrent_fields` names fields only, never values, and
  only on a row the caller just wrote. The conflict body's `server_value` still comes from
  the serializer's representation for the requesting user, as under ADR-0217.
- **Denial of service.** A low checkpoint on many contended rows costs one anchor read and
  one slice of at most `MAX_CONFLICT_HISTORY_GAP + 1` rows each, inside the batch's
  existing row cap and per-user concurrency slot.
- **Repudiation.** Unchanged. Applied rows write history as before.

## References

- #2499: the defect.
- ADR-0217, #1718: the field-level merge.
- ADR-0686, #2491: the `sync_seq` cursor.
- ADR-0082: the sync upload protocol.
