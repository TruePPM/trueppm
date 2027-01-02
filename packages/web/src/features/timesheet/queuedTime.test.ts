import { describe, expect, it } from 'vitest';
import type { DeleteTimePayload, EditTimePayload, OutboxEntry } from '@/lib/pwa/outbox';
import { planDelete, planEdit } from '@/lib/pwa/timeQueue';
import {
  applyQueuedTime,
  entryFromPayload,
  queuedInWeek,
  SUBMIT_WAITS_FOR_STOPPED,
  SUBMIT_WAITS_FOR_SYNC,
  unsentCellNotes,
  unsentSubmitHold,
} from './queuedTime';
import { cellKeyOf, type WeeklyEntry, type WeeklyResponse } from './weekModel';

// A move from Monday Apr 6 back to Friday Apr 3, which is in the week before.
const OLD = '2026-04-06';
const NEW = '2026-04-03';
const OLD_WEEK = '2026-04-06';
const NEW_WEEK = '2026-03-30';

const target = { entryId: 'e1', taskId: 't1', taskName: 'Pour slab' };
const move: EditTimePayload = {
  ...target,
  minutes: 60,
  entryDate: NEW,
  fromDate: OLD,
  note: 'north bay',
  changes: { entry_date: NEW },
  baseVersion: 3,
};
const serverEntry = entryFromPayload(
  'e1',
  { ...target, minutes: 60, entryDate: OLD, note: 'north bay', idempotencyKey: '' },
  3,
);

function week(results: WeeklyEntry[]): WeeklyResponse {
  return {
    results,
    totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 0 },
    submission: { week_start: OLD_WEEK, submitted: false, submitted_at: null },
  };
}

const drawn = (w: WeeklyResponse) => w.results.map((e) => [e.entry_date, e.minutes]);
const queuedMove = (state: OutboxEntry['state']): OutboxEntry[] =>
  planEdit([], '7', move, { now: 1 }).put.map((row) => ({ ...row, state }));

describe('a queued move to another week (#3358)', () => {
  it('leaves the old week and is drawn in the new one while it waits', () => {
    const rows = queuedMove('pending');
    expect(drawn(applyQueuedTime(week([serverEntry]), rows, OLD_WEEK))).toEqual([]);
    const next = applyQueuedTime(week([]), rows, NEW_WEEK);
    expect(drawn(next)).toEqual([[NEW, 60]]);
    expect(next.totals.week_minutes).toBe(60);
    for (const monday of [OLD_WEEK, NEW_WEEK]) {
      expect(queuedInWeek(rows, monday)).toBe(1);
      expect(unsentSubmitHold(rows, monday)).toBe(SUBMIT_WAITS_FOR_SYNC);
      expect(unsentCellNotes(rows, monday)).toEqual({});
    }
  });

  it.each(['conflict', 'expired', 'failed'] as const)(
    'stays in both weeks, each held and noted, once it stops as %s',
    (state) => {
      const rows = queuedMove(state);
      expect(drawn(applyQueuedTime(week([serverEntry]), rows, OLD_WEEK))).toEqual([[OLD, 60]]);
      expect(drawn(applyQueuedTime(week([]), rows, NEW_WEEK))).toEqual([[NEW, 60]]);
      for (const [monday, date] of [
        [OLD_WEEK, OLD],
        [NEW_WEEK, NEW],
      ]) {
        expect(queuedInWeek(rows, monday)).toBe(0);
        expect(unsentSubmitHold(rows, monday)).toBe(SUBMIT_WAITS_FOR_STOPPED);
        expect(Object.keys(unsentCellNotes(rows, monday))).toEqual([
          cellKeyOf({ taskId: 't1' }, date),
        ]);
      }
      // What says "logged" counts the hour once, where the server holds it.
      const logged = { unsent: false };
      expect(drawn(applyQueuedTime(week([serverEntry]), rows, OLD_WEEK, logged))).toEqual([
        [OLD, 60],
      ]);
      expect(drawn(applyQueuedTime(week([]), rows, NEW_WEEK, logged))).toEqual([]);
    },
  );

  it.each(['conflict', 'expired', 'failed'] as const)(
    'notes only the new day when a move within the week stops as %s',
    (state) => {
      const WED = '2026-04-08';
      const rows = planEdit(
        [],
        '7',
        { ...move, entryDate: WED, changes: { entry_date: WED } },
        { now: 1 },
      ).put.map((row) => ({ ...row, state }));
      expect(rows).toMatchObject([{ payload: { fromDate: OLD, entryDate: WED } }]);
      expect(drawn(applyQueuedTime(week([serverEntry]), rows, OLD_WEEK))).toEqual([[WED, 60]]);
      expect(Object.keys(unsentCellNotes(rows, OLD_WEEK))).toEqual([
        cellKeyOf({ taskId: 't1' }, WED),
      ]);
      expect(unsentSubmitHold(rows, OLD_WEEK)).toBe(SUBMIT_WAITS_FOR_STOPPED);
    },
  );

  it('keeps the first date and the note when a cell edit merges into the move', () => {
    const typed: EditTimePayload = {
      ...target,
      minutes: 90,
      entryDate: NEW,
      changes: { minutes: 90 },
      baseVersion: null,
    };
    const rows = planEdit(queuedMove('pending'), '7', typed, { now: 2 }).put;
    expect(rows).toMatchObject([
      { payload: { fromDate: OLD, entryDate: NEW, note: 'north bay', baseVersion: 3 } },
    ]);
    expect(applyQueuedTime(week([]), rows, NEW_WEEK).results).toMatchObject([
      { minutes: 90, note: 'north bay' },
    ]);
  });

  it('keeps the entry on the new date when the old day is typed over a stopped move', () => {
    const typed: EditTimePayload = {
      ...target,
      minutes: 30,
      entryDate: OLD,
      changes: { minutes: 30 },
      baseVersion: 3,
    };
    const rows = planEdit(queuedMove('failed'), '7', typed, { now: 2 }).put;
    expect(rows).toMatchObject([{ state: 'pending', payload: { entryDate: NEW, fromDate: OLD } }]);
    expect(drawn(applyQueuedTime(week([]), rows, NEW_WEEK))).toEqual([[NEW, 30]]);
  });

  it('is about the old week again once a delete takes the move with it', () => {
    const gone: DeleteTimePayload = { ...target, minutes: 60, entryDate: NEW };
    const change = planDelete(queuedMove('pending'), '7', gone, { now: 2 });
    expect(change.remove).toHaveLength(1);
    expect(change.put).toMatchObject([{ kind: 'delete_time', payload: { entryDate: OLD } }]);
    expect(unsentSubmitHold(change.put, OLD_WEEK)).toBe(SUBMIT_WAITS_FOR_SYNC);
    expect(unsentSubmitHold(change.put, NEW_WEEK)).toBeNull();
    expect(drawn(applyQueuedTime(week([serverEntry]), change.put, OLD_WEEK))).toEqual([]);
  });

  it('is not logged while it waits behind a create that stopped', () => {
    const create: OutboxEntry = {
      id: 'c',
      kind: 'log_time',
      userId: '7',
      createdAt: 1,
      state: 'failed',
      attempts: 1,
      payload: { ...target, minutes: 60, entryDate: OLD, note: '', idempotencyKey: 'k' },
    };
    const rows = [create, ...queuedMove('pending').map((row) => ({ ...row, held: true }))];
    expect(drawn(applyQueuedTime(week([]), rows, NEW_WEEK, { unsent: false }))).toEqual([]);
    expect(drawn(applyQueuedTime(week([]), rows, NEW_WEEK))).toEqual([[NEW, 60]]);
  });
});
