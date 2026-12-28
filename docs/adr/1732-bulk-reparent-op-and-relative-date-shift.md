# ADR-1732: The bulk endpoint moves rows with a `reparent` op and shifts a start by calendar days

- **Status:** Accepted
- **Date:** 2026-12-27
- **Issue:** #2791 (split from #2756)
- **Extends:** ADR-0772 (bulk contract), ADR-0810 (batch undo), ADR-0880 (structural undo)
- **Relates to:** ADR-0743 (`wbs_path` is read-only), ADR-0773 (plan authoring), ADR-1485 D1 (commitment slip)

## Context

P3M layer: Programs and Projects. OSS: one team editing one plan.

`POST /projects/{pk}/tasks/bulk/` can set absolute dates but cannot do two things a planner
does to a selection of rows:

- **Put them under a phase.** `wbs_path` is read-only on the serializer, on purpose
  (ADR-0743). The one way to move a row is `POST /tasks/{id}/reparent/`, one row per
  request, with one ledger row and one recalculation each.
- **Slip them by a week.** A client can only read each date and send a new one, which
  writes a stale value over any change made since it read.

## Decision

### 1. A `reparent` op

```json
{ "op": "reparent", "id": "<task>", "data": { "parent_id": "<task>" } }
```

`parent_id: null` moves the row to the root. The row lands at the end of the new level with
its subtree.

- **The key is `parent_id`.** The issue sketched `parent`. A `create` on this same endpoint
  already names its parent `parent_id`, and one endpoint should not have two names for one
  thing (ADR-0772 §1). Any other key, or a missing one, rejects the row: read as `null`, a
  misspelled key would move the row to the root.
- **One implementation.** `views._reparent_task` holds the permission bar and every guard
  (self, descendant, milestone, ADR-0370 links, summary to descendant links, the engine's
  verdict). The single-row view and the op both call it. The op adds the endpoint's own
  plan-author gate (ADR-0773).
- **Refusals** use the published codes: `not_found` when the parent is not a task of this
  project (a task of another project reads the same, #359), `malformed_id`, `forbidden`,
  and `invalid` with the guard's sentence for a refused placement.
- **A row already under that parent** is `applied` with `outcome: "unchanged"`. Replaying a
  batch of moves is therefore harmless without a key.

**A batch that moves rows can also update rows, and nothing else.** A create or a delete in
the same request is a `400`. The moves are one act with one Undo, and the ledger records
the outline before and after it. A create or delete in between would be part of that
difference. "New phase, then these rows in it" already has one request: `tasks/group/`.
One row may be both moved and updated in a batch, because the bulk-edit sheet sets a phase
and an owner in one save; the two ops write different columns and apply in the order sent.

**One ledger row.** The batch writes one `StructuralOperation` of kind `reparent`, with
every moved row as an anchor. The response carries it as `structural_operation_id`.
`operation_id` stays the create ledger's id. The two are undone at different endpoints with
different floors: a Member can undo moves they made, but not a batch of creates, so
`can_undo` describes `operation_id` only.

**Levels are renumbered once, at the end.** Closing the gap after each move would rewrite
every remaining sibling per move. The engine is also asked once about the whole batch. If
it refuses the result, the batch is rolled back to a savepoint and applied again with a
check per row, which finds the row to refuse. Links in a batch already work this way.

### 2. A relative `planned_start`

```json
{ "op": "update", "id": "<task>", "data": { "planned_start": { "shift_days": 7 } } }
```

- **The base is the stored value,** read under the batch's row lock.
- **Days are calendar days,** as a dependency lag is (#2534). "A week" is 7.
- **The sum is stored as it falls.** The engine moves a `planned_start` on a non-working day
  forward to the next working day when it applies it, and that is what it does to a lag. So
  the task starts where a lag of N from the old date would put it. The API does no calendar
  math.
- **`planned_start` only.** It is the one stored date that places a task. Its duration does
  not change, so its finish moves with it. `planned_finish` is not stored: it is an input
  that sets a duration, so there is no committed value to be relative to, and shifting both
  ends could change a duration when the new span holds a holiday. `deadline` is a promise
  to someone else, and a slip should show up against it.
- **No `planned_start`: `skipped` with `nothing_to_shift`.** The task follows its
  predecessors and moves when they do. Writing a date derived from its computed start would
  pin it.
- **On a `create`: `invalid`.** This includes a create whose id exists and is applied as an
  edit.
- **N** is a whole number from -36525 to 36525 (the bound of a lag), not 0.

After that the row is an ordinary absolute write: the sprint date lock, the commitment-slip
guard, the project-start pull and the rule that a start on or before today marks the task
in progress all apply.

**A shift is not safe to repeat.** Resending a move or an ordinary update gives the same
result. Resending a shift, or a `create` without an id, does not: the shift moves the row
again. `Idempotency-Key` is the replay guarantee of this endpoint
(ADR-0772 §5), and the schema and the docs tell a client to send one with a shift. The key
stays optional, as it is for a `create` without an id.

**Undo.** Updates through this endpoint have no ledger, and a shift adds none. Because the
date is stored as it falls, a shift of -N restores the start exactly. It does not take back
a task that the shift started.

## Alternatives considered

| Option | Why not |
|---|---|
| Snap the stored date to a working day | A shift of -1 from a Monday gives Sunday, which snaps to the same Monday: the row never moves. A shift of +N would no longer be undone by -N. |
| Count working days | A lag counts calendar days, and "a week" would mean 5 in one field and 7 in the other. |
| Shift a task with no `planned_start` from `early_start` | It turns a task driven by its links into a pinned one, for every such row in the selection. |
| One ledger row per move | One gesture would need N undos in reverse order. ADR-0810 asks for one. |
| Reject the whole batch when one move is refused | ADR-0772: rows apply independently. |
| Require `Idempotency-Key` on a shift | No endpoint requires it, and a body over the size limit is not protected even with it. |

## Consequences

- The op, a refusal code and a response field are added. Nothing existing changes shape;
  `TaskBulkRefusalCodeEnum` is published as open.
- The web bulk-edit sheet can offer Phase and "move by N days". That is not part of this
  change.
- The batch holds locks on the levels it touches until it commits, like the single-row
  endpoint. Closing the gap in a very wide level is one save per remaining row, which a
  single move already costs.
- Extracting the shared move exposed a defect in the outline endpoints: a row moved under a
  sibling that then changed position stayed on the old label, under the next task. Fixed
  here for reparent, indent and outdent.

### Durable execution

1. Broker down: `enqueue_recalculate` writes its `ScheduleRequest` outbox row in the
   batch's transaction.
2. Drain: the existing schedule-request drain.
3. Orphan window: unchanged.
4. Service layer: `task_bulk.apply_task_operations`, `views._reparent_task`.
5. Response: `207` with the rows as written; computed dates follow the recalculation.
6. Outbox cleanup: `StructuralOperation` rows are purged by the ADR-0880 retention job.
7. Idempotency: `Idempotency-Key` on the request; a repeated move is `unchanged`.
8. Dead letter: none added.

## AI review

| Check | Verdict | Note |
|---|---|---|
| API-first | Pass | Both are server operations. An agent sends the intent and does no date math. |
| Provenance | Pass | The applied row returns the new `planned_start`; the computed dates keep their derivation read. |
| Write safety | Pass | The same guards as the single-row write. A refused row carries a code and a reason; nothing is coerced. Each token write leaves one row in the hash-chained audit, at the middleware. |
| Decision memory | Pass | On a committed plan the moves join the changeset as one `move` entry, where a reason can be given. A shift past a sprint's end goes through the commitment-slip record. |
| AI boundary | Pass | Single project, one team: OSS. There is no Enterprise counterpart to file. |
