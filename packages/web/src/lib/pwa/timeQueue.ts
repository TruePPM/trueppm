/**
 * How queued time writes combine (ADR-1810 §6). Pure: each function takes the rows of
 * the outbox and returns what to put and remove, and `outbox.ts` applies the answer in
 * the same IndexedDB transaction it read the rows in.
 *
 * Losing time and logging it twice are the failures this guards against. They come down
 * to one question: may the server already hold what this row says? `attempts` is saved
 * before a request leaves, so a row with none was never sent and can be rewritten or
 * dropped. Anything else is left as it was sent (the server refuses a known entry id
 * with a new body) and the change goes behind it as a row of its own.
 */
import { mintIdempotencyKey } from '@/lib/mintIdempotencyKey';
import { isSameUser } from '@/lib/userId';
import type { EditTimePayload, LogTimePayload, OutboxEntry } from '@/lib/pwa/outbox';

/** The row kinds that write a time entry. */
export type TimeRow = Extract<OutboxEntry, { kind: 'log_time' | 'edit_time' | 'delete_time' }>;
type EditRow = Extract<OutboxEntry, { kind: 'edit_time' }>;
type LogRow = Extract<OutboxEntry, { kind: 'log_time' }>;

/** What to change in the outbox; applied in one transaction. */
export interface QueueChange {
  put: OutboxEntry[];
  remove: string[];
}

/** The code of a create refused because its id names some other entry. */
export const ENTRY_ID_CONFLICT = 'entry_id_conflict';
/** Our own code for an edit whose entry no longer exists. */
export const ENTRY_GONE = 'entry_gone';

export function byAge(a: OutboxEntry, b: OutboxEntry): number {
  return a.createdAt - b.createdAt;
}

export function isTimeRow(entry: OutboxEntry): entry is TimeRow {
  return entry.kind !== 'set_status';
}

/** The time entry a row writes, or undefined for a status change or a pre-0.5 row. */
export function entryIdOf(entry: OutboxEntry): string | undefined {
  return isTimeRow(entry) ? entry.payload.entryId : undefined;
}

/** `userId`'s rows for one time entry that have not reached the server, oldest first. */
export function unsettledFor(rows: OutboxEntry[], userId: string, entryId: string): TimeRow[] {
  return rows
    .filter(isTimeRow)
    .filter(
      (e) => e.payload.entryId === entryId && e.state !== 'synced' && isSameUser(e.userId, userId),
    )
    .sort(byAge);
}

function neverSent(row: OutboxEntry): boolean {
  return row.attempts === 0 && row.state !== 'syncing';
}

/** After everything already queued for the entry, whatever the device's clock says. */
function placedAfter(last: OutboxEntry | undefined, now: number): number {
  return last ? Math.max(now, last.createdAt + 1) : now;
}

function withEdit(create: LogTimePayload, edit: EditTimePayload): LogTimePayload {
  return {
    ...create,
    minutes: edit.minutes,
    entryDate: edit.entryDate,
    note: edit.changes.note ?? create.note,
  };
}

function mergeEdits(first: EditTimePayload, next: EditTimePayload): EditTimePayload {
  const changes = { ...first.changes, ...next.changes };
  return {
    // `first` too: a change typed in a cell carries no note, and the move's is still true.
    ...first,
    ...next,
    baseVersion: first.baseVersion,
    changes,
    // The values after both edits. `next` may have been typed over a stopped move from
    // the day it came from, which is not where the merged change leaves the entry.
    minutes: changes.minutes ?? next.minutes,
    entryDate: changes.entry_date ?? next.entryDate,
    fromDate: first.fromDate ?? next.fromDate,
  };
}

/** A row the user has just acted on again: waiting to send, its refusal forgotten. */
function pendingAgain<T extends OutboxEntry>(row: T): T {
  return {
    ...row,
    state: 'pending',
    error: undefined,
    code: undefined,
    current: undefined,
    forceSend: row.state === 'expired' ? true : row.forceSend,
  };
}

/** {@link pendingAgain} for a create, whose refused request needs a new key. */
function createAgain(row: LogRow, now: number): LogRow {
  if (row.state !== 'failed') return pendingAgain(row);
  return {
    ...pendingAgain(row),
    keyMintedAt: now,
    payload: { ...row.payload, idempotencyKey: mintIdempotencyKey() },
  };
}

interface PlanOptions {
  now: number;
  /** The request already left once, so the server may hold this change. */
  attempted?: boolean;
}

/** Type a new value over an entry. */
export function planEdit(
  rows: OutboxEntry[],
  userId: string,
  payload: EditTimePayload,
  { now, attempted = false }: PlanOptions,
): QueueChange {
  const queued = unsettledFor(rows, userId, payload.entryId);
  const last = queued.at(-1);
  const append: EditRow = {
    id: mintIdempotencyKey(),
    kind: 'edit_time',
    userId,
    createdAt: placedAfter(last, now),
    state: 'pending',
    attempts: attempted ? 1 : 0,
    payload,
  };
  if (last?.kind === 'log_time') {
    if (last.code === ENTRY_ID_CONFLICT) {
      return { put: [asNewCreate(last, [append], now)], remove: [last.id] };
    }
    if (neverSent(last)) {
      // Typed again just now, so its seven days start again.
      const createdAt = last.state === 'expired' ? now : last.createdAt;
      const fresh = { ...last, state: 'pending' as const, createdAt };
      return { put: [{ ...fresh, payload: withEdit(last.payload, payload) }], remove: [] };
    }
    // The version this edit must match is the one the create returns (`planDone`).
    const behind = { ...append, payload: { ...payload, baseVersion: null } };
    const waiting = last.state === 'failed' || last.state === 'expired';
    return { put: waiting ? [createAgain(last, now), behind] : [behind], remove: [] };
  }
  if (last?.kind === 'edit_time') {
    const merged = mergeEdits(last.payload, payload);
    // A conflict still needs the person to choose; only their side of it changed.
    if (last.state === 'conflict') return { put: [{ ...last, payload: merged }], remove: [] };
    if (neverSent(last) || last.state === 'failed' || last.state === 'expired') {
      const createdAt = last.state === 'pending' ? last.createdAt : placedAfter(queued.at(-2), now);
      return { put: [{ ...pendingAgain(last), createdAt, payload: merged }], remove: [] };
    }
    return { put: [{ ...append, payload: { ...payload, baseVersion: null } }], remove: [] };
  }
  return { put: [append], remove: [] };
}

/** Clear an entry. */
export function planDelete(
  rows: OutboxEntry[],
  userId: string,
  payload: Extract<OutboxEntry, { kind: 'delete_time' }>['payload'],
  { now, attempted = false }: PlanOptions,
): QueueChange {
  const remove: string[] = [];
  const queued = unsettledFor(rows, userId, payload.entryId);
  // Where the server holds an entry whose queued move is dropped here.
  let heldOn: string | undefined;
  // A change that never left, or that the server answered, says nothing once the entry
  // is to go.
  while (queued.length > 0) {
    const last = queued[queued.length - 1];
    if (last.kind === 'delete_time') {
      const put = needsSettling(last) ? [pendingAgain(last)] : [];
      return { put, remove };
    }
    const settled = neverSent(last) || needsSettling(last);
    if (!settled) break;
    remove.push(last.id);
    queued.pop();
    if (last.kind === 'edit_time') {
      heldOn = last.current?.entry_date ?? last.payload.fromDate ?? heldOn;
    }
    // Nothing of this entry is on the server: dropping the row is the whole delete. A
    // create that was sent and refused may have landed on an earlier try, so that one
    // is deleted there as well; a 404 is the same answer.
    if (last.kind === 'log_time' && (neverSent(last) || last.code === ENTRY_ID_CONFLICT)) {
      return { put: [], remove };
    }
  }
  return {
    put: [
      {
        id: mintIdempotencyKey(),
        kind: 'delete_time',
        userId,
        createdAt: placedAfter(queued.at(-1), now),
        state: 'pending',
        attempts: attempted ? 1 : 0,
        payload: { ...payload, entryDate: heldOn ?? payload.entryDate },
      },
    ],
    remove,
  };
}

function needsSettling(row: OutboxEntry): boolean {
  return row.state === 'failed' || row.state === 'conflict' || row.state === 'expired';
}

/**
 * Stop a row that will not be sent as it stands. Changes waiting behind an edit are
 * folded into it, so the person settles one value; those behind a create stay as rows,
 * held, because its own body may not change. A delete behind either makes it moot.
 */
export function planRefusal(
  rows: OutboxEntry[],
  row: OutboxEntry,
  outcome: Pick<OutboxEntry, 'state' | 'error' | 'code' | 'current'>,
): QueueChange {
  const refused = { ...row, ...outcome };
  const entryId = entryIdOf(row);
  if (entryId === undefined || row.kind === 'delete_time') return { put: [refused], remove: [] };
  const behind = unsettledFor(rows, row.userId, entryId).filter(
    (e) => e.id !== row.id && byAge(e, row) >= 0,
  );
  const deletion = behind.find((e) => e.kind === 'delete_time');
  if (deletion) {
    const keep = outcome.code === ENTRY_ID_CONFLICT ? undefined : deletion.id;
    return {
      put: [],
      remove: [row.id, ...behind.map((e) => e.id).filter((id) => id !== keep)],
    };
  }
  if (refused.kind !== 'edit_time') return { put: [refused], remove: [] };
  const edits = behind.filter((e): e is EditRow => e.kind === 'edit_time');
  const payload = edits.reduce((acc, e) => mergeEdits(acc, e.payload), refused.payload);
  return { put: [{ ...refused, payload }], remove: edits.map((e) => e.id) };
}

/**
 * Mark a row sent, and point the changes behind it at the version the server now holds:
 * without that, a person's second edit would conflict with their own first one.
 */
export function planDone(
  rows: OutboxEntry[],
  row: OutboxEntry,
  serverVersion: number | undefined,
  now: number,
): QueueChange {
  const put: OutboxEntry[] = [
    { ...row, state: 'synced', syncedAt: now, error: undefined, serverVersion },
  ];
  const entryId = entryIdOf(row);
  if (entryId !== undefined) {
    for (const e of unsettledFor(rows, row.userId, entryId)) {
      if (e.id === row.id || e.kind !== 'edit_time') continue;
      put.push({ ...e, payload: { ...e.payload, baseVersion: serverVersion ?? null } });
    }
  }
  return { put, remove: [] };
}

/** A create under a new id, carrying the latest value typed for it. */
function asNewCreate(row: LogRow | EditRow, behind: TimeRow[], now: number): LogRow {
  const entryId = mintIdempotencyKey();
  const base: LogTimePayload =
    row.kind === 'log_time'
      ? row.payload
      : {
          taskId: row.payload.taskId,
          taskName: row.payload.taskName,
          category: row.payload.category,
          labels: row.payload.labels,
          minutes: row.payload.minutes,
          entryDate: row.payload.entryDate,
          note: row.payload.changes.note ?? row.payload.note ?? '',
          idempotencyKey: '',
        };
  const payload = behind.reduce(
    (acc, e) => (e.kind === 'edit_time' ? withEdit(acc, e.payload) : acc),
    base,
  );
  return {
    id: entryId,
    kind: 'log_time',
    userId: row.userId,
    createdAt: now,
    state: 'pending',
    attempts: 0,
    payload: { ...payload, entryId, idempotencyKey: mintIdempotencyKey() },
  };
}

/** "Log as a new entry": for an id the server will not take, or an entry that is gone. */
export function planLogAsNew(rows: OutboxEntry[], id: string, now: number): QueueChange {
  const row = rows.find((e) => e.id === id);
  if (!row || (row.kind !== 'log_time' && row.kind !== 'edit_time')) return { put: [], remove: [] };
  const entryId = entryIdOf(row);
  const behind = entryId
    ? unsettledFor(rows, row.userId, entryId).filter((e) => e.id !== row.id)
    : [];
  return { put: [asNewCreate(row, behind, now)], remove: [row.id, ...behind.map((e) => e.id)] };
}

/** Put a stopped row back in the queue: "Try again", "Send anyway" and "Use mine". */
export function planRetry(rows: OutboxEntry[], id: string, now: number): QueueChange {
  const row = rows.find((e) => e.id === id);
  if (!row) return { put: [], remove: [] };
  if (row.kind === 'edit_time') {
    // "Use mine": the version the person was shown is the one this now overwrites.
    const baseVersion = row.current ? row.current.server_version : row.payload.baseVersion;
    const mine = { ...row.payload, baseVersion };
    return { put: [{ ...pendingAgain(row), forceSend: true, payload: mine }], remove: [] };
  }
  if (row.kind === 'delete_time') {
    return { put: [{ ...pendingAgain(row), forceSend: true }], remove: [] };
  }
  if (row.kind !== 'log_time') return { put: [pendingAgain(row)], remove: [] };
  const entryId = entryIdOf(row);
  const retried = createAgain(row, now);
  // With an entry id it is safe however late; a row without one keeps its key's window.
  const again = entryId === undefined ? retried : { ...retried, forceSend: true };
  // Sending an old create "anyway" includes the changes typed over it.
  const behind =
    entryId !== undefined
      ? unsettledFor(rows, row.userId, entryId)
          .filter((e) => e.id !== row.id)
          .map((e) => ({ ...e, forceSend: true }))
      : [];
  return { put: [again, ...behind], remove: [] };
}

/** Discard a row. Changes behind a create have nothing left to change, so they go too. */
export function planDiscard(rows: OutboxEntry[], id: string): QueueChange {
  const row = rows.find((e) => e.id === id);
  const entryId = row?.kind === 'log_time' ? entryIdOf(row) : undefined;
  const behind = row && entryId ? unsettledFor(rows, row.userId, entryId) : [];
  return { put: [], remove: [...new Set([id, ...behind.map((e) => e.id)])] };
}

/**
 * Take the next row to send, in one step: another tab or a new keystroke cannot change
 * it between being read and being marked as sent. Saves `attempts + 1` with it, before
 * the request leaves, so a crash mid-send is never mistaken for a row that never left.
 *
 * Skips rows behind one of the same entry that is not settled, expires rows past
 * `ttlOf`, and deletes rows another user queued.
 */
export function planClaim(
  rows: OutboxEntry[],
  userId: string,
  opts: { now: number; handled: ReadonlySet<string>; ttlOf: (e: OutboxEntry) => number | null },
): QueueChange & { result: OutboxEntry | null } {
  const put: OutboxEntry[] = [];
  const remove: string[] = [];
  const held = new Set<string>();
  for (const row of [...rows].sort(byAge)) {
    if (!isSameUser(row.userId, userId)) {
      remove.push(row.id);
      continue;
    }
    if (row.state === 'synced' || remove.includes(row.id)) continue;
    const entryId = entryIdOf(row);
    const hold = () => entryId !== undefined && held.add(entryId);
    if (entryId !== undefined && held.has(entryId)) continue;
    if (needsSettling(row) || opts.handled.has(row.id)) {
      hold();
      continue;
    }
    const ttl = opts.ttlOf(row);
    const age = opts.now - (row.keyMintedAt ?? row.createdAt);
    if (ttl !== null && !row.forceSend && age > ttl) {
      const stopped = planRefusal(rows, row, { state: 'expired' });
      put.push(...stopped.put);
      remove.push(...stopped.remove);
      if (stopped.put.length > 0) hold();
      continue;
    }
    const claimed: OutboxEntry = { ...row, state: 'syncing', attempts: row.attempts + 1 };
    return { put: [...put, claimed], remove, result: claimed };
  }
  return { put, remove, result: null };
}

/** Ids of the rows that wait on an earlier, unsettled row of the same entry. */
export function heldIds(rows: OutboxEntry[]): Set<string> {
  const blocked = new Set<string>();
  const held = new Set<string>();
  for (const row of [...rows].sort(byAge)) {
    const entryId = entryIdOf(row);
    if (entryId === undefined || row.state === 'synced') continue;
    if (blocked.has(entryId)) held.add(row.id);
    else if (needsSettling(row)) blocked.add(entryId);
  }
  return held;
}
