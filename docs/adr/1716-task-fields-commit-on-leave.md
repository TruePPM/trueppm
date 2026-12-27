# ADR-1716: Task fields commit on leave, and a write's outcome belongs to the field

- **Status:** Accepted
- **Date:** 2026-12-26
- **Issues:** #3261, #5283
- **Supersedes:** ADR-0439 (the drawer's staged draft)
- **Relates to:** ADR-0217 (field-level merge), ADR-0170 (idempotency keys), ADR-0205 (sync
  status), ADR-0784 (schedule preview and refusal), ADR-1477 (change set grouping)

## Context

One task had three write models. The drawer staged name, description and estimates behind a
Save bar, the task page sent a PATCH on blur, and the outline committed per cell. Users asked
for a Save button on the outline because nothing on screen said whether an edit had landed.

Pass 6 (Section 6) settled the model: every field commits when the user leaves it, and there is
no Save button anywhere. That is only trustworthy if the outcome is visible.

## Decision

1. **One hook per text field.** `useTaskField` shows the stored value until the user types and
   commits on blur, on unmount, when its host moves to another task and, for long text, after
   5 s idle. The input is never seeded, so a late value is shown rather than written over.
2. **The outcome is keyed by task and field, not by mutation or component.** `fieldWriteStore`
   holds pending, saved and failed writes. One `useUpdateTask()` serves many tasks and dies with
   its component, so its `error` can say neither which field it belongs to nor survive a closed
   drawer. The drawer, the page, the outline, the Grid and the status slot read the same entry.
3. **A refused write keeps the typed value** and offers Retry and Revert. Only the fields that
   PATCH changed are rolled back in the cache, because several overlap.
4. **Writes to one field are serialized.** A newer value waits for the older one, then goes out
   on the version the server returned. Writes to different fields run in parallel and merge on
   the server (ADR-0217).
5. **A refusal is only a refusal if the server answered.** A connection that drops mid-request
   waits for the network and repeats the same attempt under the same `Idempotency-Key`.
6. **"Synced · 09:41" is the server's clock**, from the response's `Date` header.
7. **An unsent comment still asks before it is thrown away.** It is not a field, and there is no
   write for it to land in.

## Alternatives

- **Standardize on the staged draft everywhere** (`useDirtyDraft`). Rejected: it puts a Save bar
  on the outline, where several people edit live rows.
- **Read the outcome from TanStack's mutation cache.** Rejected: entries are garbage collected,
  a second write to a field leaves the first one's error behind, and there is no place to hold a
  value waiting its turn.

## Consequences

- A pending or refused edit lives in memory. A reload loses it; the browser warns while a write
  is pending.
- Each field is its own PATCH, history row and undo step. A multi-select edit still goes through
  the bulk endpoint as one change set.
- Moving all three estimates up refuses the first until the others follow. A refused estimate is
  sent again when a sibling lands.
