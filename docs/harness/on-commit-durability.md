# `transaction.on_commit` durability (`lint:on-commit-durability`)

**Rule (#2473, from #659).** A `transaction.on_commit` callback may dispatch Celery work
only behind a committed outbox row (a PENDING row a Beat drain replays), and may otherwise
only call best-effort primitives whose loss is recoverable (WebSocket broadcasts). The
rationale and rubric live in `docs/durability/on-commit-audit.md`; this gate enforces them.

## The gate

`scripts/check-on-commit-durability.py` (CI check `lint:on-commit-durability` in the `api:static` job, `make
on-commit-durability-check`, part of `make pre-push`) parses `packages/api/src/trueppm_api`
with `ast`, expands each callback (lambda, `functools.partial`, or a same-file `def`, four
levels deep) into the call names it reaches, and assigns one class: `outbox`,
`best-effort`, `hole` (dispatches Celery with no registered outbox helper reachable from
the callback or called in the enclosing function) or `unclassified` (calls something the
registry does not know). It runs its `--self-test` first, which plants a hole and requires
the gate to fail on it, and proves the docs-drift check trips on a changed registry.

## Registry and baseline

* `packages/api/on-commit-registry.txt`: outbox helpers (with model and drain task),
  best-effort primitives (with why a loss is acceptable) and benign calls. The audit doc's
  table is generated from it; the gate fails if the doc drifts (`--write-docs` fixes it).
* `packages/api/on-commit-baseline.txt`: `path | class | max-count | issue | reason`. A
  ceiling: a count above fails (new callsite), below fails until you lower it, an entry
  matching nothing fails. `hole`/`unclassified` only. The gate also compares the file with
  its merge-base copy (`git show origin/main:...`, or `CI_MERGE_REQUEST_DIFF_BASE_SHA` in
  CI) and fails a raised count or a new entry unless the entry has `# raise-ok: <reason>`
  on the line above, honored only while new relative to the base. That marker is a
  self-grant in the file it guards; the reviewer reading the diff is the control. The
  comparison is skipped with a note when no merge base exists (no `origin/main`, or on
  `main`); a named but unreachable base ref fails closed. Baselined sites are tracked in #5082.
* An outbox helper is one whose row is already committed when the callback runs. A helper
  that *writes* its row when called is not one: called from a callback, it writes the row
  after commit, and a crash in between loses the request with no record (#5187).
  `enqueue_recalculate` is that kind, so it is deliberately absent from the registry and
  the gate flags any callback that calls it. Call it inside the write's transaction; it
  writes the `ScheduleRequest` row there and defers only `dispatch_schedule_request` (which
  is registered) to commit. Because it then holds that project's pending-row lock until
  commit, a transaction that enqueues several projects takes those locks in
  `recalc_lock_order(...)` (sorted, distinct ids): a single call iterates that list, and a
  write whose enqueues come from several places (a task delete enqueues the far side of
  each cascaded cross-project edge inside the cascade helper and its own project
  afterwards) wraps them in `collect_recalculates()`, which holds every enqueue and
  writes the rows once, sorted, when the block ends. That is what the guarantee rests
  on: two writers that both enqueue through one sorted list cannot deadlock on the
  pending-row locks, and a new path that enqueues twice in one transaction without the
  collector reopens the hole. The accepted residual is the scheduler's own write-back,
  which inserts a pending row while holding task row locks (`scheduling/tasks.py`,
  `_schedule_backlog_flip_recompute`): a deadlock there raises
  `OperationalError` in whichever side Postgres picks as the victim. When the worker is
  chosen, the error is in the task's `_RETRIABLE` set, so the run is retried; a request
  chosen as the victim fails (a 500) and is not retried, so the client retries.
  No `lock_timeout` is set and the pending-row locks are held to the end of the request
  (#5240).
* `# on-commit-ok: <reason>` on the line or the comment line above opts one callsite out
  (reason required). A rubber stamp that removes the silence, like `# layering-ok:`.

## What it does NOT see

* Helpers imported from another module are not expanded; a `.delay()` hidden in one is
  invisible, and only its name is looked up in the registry.
* A registered helper is trusted to write its row first; a registered best-effort name is
  trusted to be loss-tolerant. The gate does not verify either.
* "Enclosing function calls an outbox helper" is proximity, not data flow.
* Aliased or dynamic callsites (`cb = on_commit`, `getattr`) are not found. A callback
  that is an expression the gate cannot expand (subscript, call result) is `unclassified`.
* Tests, enterprise code and `migrations/` are not scanned. Same-name nested defs collapse.
* Baselined callsites are *not* proven safe: some are read and row-backed (the reason says
  so), the rest are not yet audited. `--report` lists them.

## When it fails

1. Dispatching Celery? Write an outbox row through a registered helper first, or register a
   new helper (model + drain) in the registry.
2. Calling a new broadcast-like primitive? Register it as `best-effort` with the reason.
3. Genuinely safe? `# on-commit-ok: <reason>`. Last resort: a baseline entry naming an issue.
   Do not raise an existing count to get green.
