# ADR-1719: Every task delete answers with a receipt, and its undo is a signed token

- **Status:** Proposed
- **Date:** 2026-12-27
- **Issues:** #1779, #5282, #5283
- **Relates to:** ADR-0494 (faithful restore), ADR-0689 (Trash), ADR-0102 (sprint scope gate),
  ADR-0083 and ADR-1687 (webhook event cap), ADR-1716 (commit on leave)

## Context

Board, Grid and Schedule each guarded a task delete differently, and only two could undo it.
`DELETE /tasks/{id}/` returned `204`, so each client worked out for itself what had gone with the
task. Whether a restore was an undo or a later re-add, which decides whether a sprint's commitment
is reopened, was guessed from a 15-second clock.

## Decision

1. **A delete happens at once.** No task delete asks first: single, bulk or subtree. Undo and Trash
   are the guard. A project or program delete keeps its typed-name confirmation.
2. **The server describes the delete.** `DELETE /tasks/{id}/` returns `200` with a receipt:
   `deleted[]`, `links_removed[]`, `epic_children[]`, `sprint_impact[]`, `forecast_change`, `actor`,
   `retention_days`, `undo_token` and `expires_at`. `POST /projects/{id}/tasks/bulk/` carries one `delete_receipt` for
   all its delete rows. Clients show it and do not add to it. `forecast_change` is null because the
   engine runs after the commit.
3. **The undo token is signed, not stored.** It names the restore roots with their
   `deleted_version`, every other row and link the delete took, the sprint scope rows and the
   user, and expires after 60 seconds. An Undo restores exactly those: a child or a link deleted
   earlier stays in Trash. There is no table to purge. It grants nothing: each restore runs the permission check the delete ran.
4. **A valid token means Undo.** The recorded `REMOVAL` is reverted. No token, an expired one, or
   one from an earlier delete of the same task means a restore from Trash, which goes through the
   sprint gate as an addition. This replaces the 15-second clock.
5. **`POST /tasks/restore/` undoes a batch whole.** It takes only the token, and if one task cannot
   return it answers `409` and restores none.
6. **A 33rd webhook event, `task.restored`.** `task.deleted` without it leaves a consumer that
   dropped the task with no way to learn it is back. Its `restored_from` says how it came back
   and when it had been deleted, so it is not read as new work. It is a first-party domain event,
   so the cap's purpose is unaffected.
7. **System health shows the Trash purge.** The nightly reaper leaves a `TaskRun`, which a Trash
   purge card reads.

## Consequences

- Clients that required a `204` must accept a `200`. Those that check only for success are unaffected.
- A token for 500 tasks is about 20 KB, and it grows with the subtree and the links, which a request body carries without trouble.
- A cascaded row is counted on its root's `task.deleted` and gets no event of its own.
- A row restored with its parent gets no history record of its own, as before (ADR-0494).
  **Superseded 2027-01-01 (#1779):** every row and link a cascade deletes or restores now gets its
  own history record, written in bulk so the query count does not grow with the subtree. The
  exception is deleting a whole project or program, which still records none per task.
- `task.deleted` and `task.restored` are also sent, once per root, by an undo that deletes or
  brings back rows (paste, import, template, group and ungroup), by Ungroup itself, and by the
  template clean-up (added 2027-01-01, #1779). Their delivery rows are written with the change.

## Alternatives

- **An undo ledger table.** It needs a purge and a migration to store what the client can hold
  for a minute.
- **Restoring by a list of ids.** It cannot tell undo from re-add, and it restored tasks one by one.
