/**
 * Draws time that is still on this device into a week the server answered (ADR-1810 §6).
 *
 * The queue is the only record of hours typed offline, so a timesheet reads them from
 * there on every render, after a reload included. Entry ids are made on the device, so an
 * entry the server already returned is recognized and never counted twice.
 */
import { needsAttention, type LogTimePayload, type OutboxEntry } from '@/lib/pwa/outbox';
import { byAge, isTimeRow, type TimeRow } from '@/lib/pwa/timeQueue';
import {
  addDaysIso,
  cellKeyOf,
  computeTotals,
  localTodayIso,
  mondayOf,
  type WeeklyEntry,
  type WeeklyResponse,
} from './weekModel';

function inWeek(date: string, mondayIso: string): boolean {
  return date >= mondayIso && date <= addDaysIso(mondayIso, 6);
}

/**
 * The days a queued change is about: where it puts the time and, for a move from another
 * week, where from. A move within one week is drawn on its new day only, so its old day is
 * empty there and has nothing to note.
 */
function datesOf(e: TimeRow): string[] {
  const from = e.kind === 'edit_time' ? e.payload.fromDate : undefined;
  return from === undefined || mondayOf(from) === mondayOf(e.payload.entryDate)
    ? [e.payload.entryDate]
    : [e.payload.entryDate, from];
}

function touchesWeek(e: TimeRow, mondayIso: string): boolean {
  return datesOf(e).some((date) => inWeek(date, mondayIso));
}

/** The week's row for an entry only this device knows about. */
export function entryFromPayload(
  id: string,
  p: LogTimePayload,
  serverVersion = 0,
  createdAt: number = Date.now(),
): WeeklyEntry {
  const onTask = p.taskId !== '';
  return {
    id,
    task: onTask ? p.taskId : null,
    task_short_id: onTask ? (p.labels?.taskShortId ?? '') : null,
    task_name: onTask ? p.taskName : null,
    project: onTask ? (p.labels?.projectId ?? '') : null,
    project_code: onTask ? (p.labels?.projectCode ?? '') : null,
    project_name: onTask ? (p.labels?.projectName ?? '') : null,
    minutes: p.minutes,
    entry_date: p.entryDate,
    note: p.note,
    source: 'manual',
    category: p.category ?? 'task',
    server_version: serverVersion,
    created_at: new Date(createdAt).toISOString(),
  };
}

/**
 * `week` with this device's queued changes applied, oldest first. Returns `week` itself
 * when none touch it.
 *
 * `unsent` also draws changes that stopped and wait for the person, so the cell keeps
 * what they typed; leave it off for a total that says "logged". A delete that stopped is
 * never drawn: the entry is still there. For the same reason a stopped move to another week
 * also stays on the day it came from. A stopped move within the week is drawn once, on its
 * new day, although the server still holds it on the old one.
 */
export function applyQueuedTime(
  week: WeeklyResponse,
  entries: OutboxEntry[],
  mondayIso: string,
  { unsent = true }: { unsent?: boolean } = {},
): WeeklyResponse {
  let results = week.results;
  for (const e of entries.filter(isTimeRow).sort(byAge)) {
    const id = e.payload.entryId;
    // A row from before entry ids cannot be matched with what the server returns.
    if (id === undefined) continue;
    const stopped = needsAttention(e);
    if (stopped && (!unsent || e.kind === 'delete_time')) continue;
    const known = results.find((r) => r.id === id);
    if (e.kind === 'log_time') {
      if (known || !inWeek(e.payload.entryDate, mondayIso)) continue;
      results = [...results, entryFromPayload(id, e.payload, e.serverVersion, e.createdAt)];
    } else if (e.kind === 'delete_time') {
      results = results.filter((r) => r.id !== id);
    } else if (known) {
      // Once sent, a read at least as new as the edit is the truth.
      const answered = e.serverVersion ?? 0;
      if (e.state === 'synced' && known.server_version >= answered) continue;
      const next = {
        ...known,
        ...e.payload.changes,
        server_version: Math.max(known.server_version, answered),
      };
      if (inWeek(next.entry_date, mondayIso)) {
        results = results.map((r) => (r.id === id ? next : r));
      } else if (!stopped) {
        results = results.filter((r) => r.id !== id);
      }
    } else {
      // Moved in from another week, whose read holds the entry: only the queue can draw it
      // here. A move held behind a stopped create is not logged.
      const { fromDate, entryDate, note = '' } = e.payload;
      const movedIn =
        fromDate !== undefined && !inWeek(fromDate, mondayIso) && inWeek(entryDate, mondayIso);
      if (!movedIn || (!unsent && e.held)) continue;
      const moved = { ...e.payload, note, idempotencyKey: '' };
      results = [...results, entryFromPayload(id, moved, e.serverVersion, e.createdAt)];
    }
  }
  if (results === week.results) return week;
  return { ...week, results, totals: computeTotals(results, localTodayIso()) };
}

/** Why a change that waits for the person was not saved. */
export function stoppedReason(e: OutboxEntry): string {
  return e.state === 'conflict'
    ? 'Changed on another device. Choose which time to keep on My Work.'
    : e.state === 'expired'
      ? 'Not sent. Send or discard it on My Work.'
      : `Not saved: ${e.error ?? 'The server refused this change.'}`;
}

/** Why each cell of the week holds time that was not saved, by `cellKeyOf(row, date)`. */
export function unsentCellNotes(entries: OutboxEntry[], mondayIso: string): Record<string, string> {
  const notes: Record<string, string> = {};
  for (const e of entries.filter(isTimeRow)) {
    if (!needsAttention(e)) continue;
    for (const date of datesOf(e)) {
      if (inWeek(date, mondayIso)) notes[cellKeyOf(e.payload, date)] = stoppedReason(e);
    }
  }
  return notes;
}

/** Why a week can't be submitted yet: the server would not hold what the week shows. */
export const SUBMIT_NEEDS_CONNECTION = 'Submitting needs a connection.';
export const SUBMIT_WAITS_FOR_SYNC =
  'Time saved on this device is still syncing. Submit once it has.';
export const SUBMIT_WAITS_FOR_STOPPED =
  'Some time in this week was not saved. Settle it on My Work, then submit.';

/** How many of the week's changes still wait to be sent. */
export function queuedInWeek(entries: OutboxEntry[], mondayIso: string): number {
  return entries.filter(
    (e) => isTimeRow(e) && e.state !== 'synced' && !needsAttention(e) && touchesWeek(e, mondayIso),
  ).length;
}

/**
 * Why the week's queued changes hold its submit, or null. A change still to be sent and one
 * that stopped (refused, expired or in conflict) both leave the server without what the week
 * shows, and only the person can settle a stopped one.
 */
export function unsentSubmitHold(entries: OutboxEntry[], mondayIso: string): string | null {
  if (queuedInWeek(entries, mondayIso) > 0) return SUBMIT_WAITS_FOR_SYNC;
  const stopped = entries.some(
    (e) => isTimeRow(e) && needsAttention(e) && touchesWeek(e, mondayIso),
  );
  return stopped ? SUBMIT_WAITS_FOR_STOPPED : null;
}
