import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import { collapseRecurring } from './recurringRows';

const row = (id: string, over: Partial<Task> = {}): Task =>
  ({ id, name: id, wbs: id, parentId: null, isSummary: false, ...over }) as Task;
const occ = (id: string, templateId = 'tpl', over: Partial<Task> = {}) =>
  row(id, { recurrenceTemplateId: templateId, ...over });
const ids = (rows: Task[]) => rows.map((r) => r.id);
const NONE: ReadonlySet<string> = new Set();
const no = () => false;

describe('collapseRecurring', () => {
  it('folds a series onto its recurring task and counts the occurrences only', () => {
    const r = collapseRecurring([row('a'), row('tpl'), occ('o1'), occ('o2')], NONE, no);
    expect(ids(r.rows)).toEqual(['a', 'tpl']);
    expect(r.groupByRowId.get('tpl')).toEqual({
      templateId: 'tpl',
      count: 2,
      isOpen: false,
      jumpToId: null,
    });
    expect([...r.hiddenIds]).toEqual(['o1', 'o2']);
  });

  it('folds onto the first occurrence when the recurring task is not listed', () => {
    const r = collapseRecurring([row('a'), occ('o1'), occ('o2')], NONE, no);
    expect(ids(r.rows)).toEqual(['a', 'o1']);
    expect(r.groupByRowId.get('o1')?.count).toBe(2);
  });

  it('lists an open series in place, untouched and in order', () => {
    const rows = [row('tpl'), row('b'), occ('o1'), occ('o2')];
    const r = collapseRecurring(rows, new Set(['tpl']), no);
    expect(r.rows).toEqual(rows);
    expect(r.groupByRowId.get('tpl')).toMatchObject({ isOpen: true, jumpToId: 'o1' });
  });

  it('keeps two series apart even under one name', () => {
    const r = collapseRecurring(
      [
        row('t1', { name: 'Standup' }),
        row('t2', { name: 'Standup' }),
        occ('x', 't2', { name: 'Standup' }),
        occ('y', 't1', { name: 'Standup' }),
      ],
      new Set(['t1']),
      no,
    );
    expect(ids(r.rows)).toEqual(['t1', 't2', 'y']);
  });

  it('never folds rows that only share a name', () => {
    const rows = [row('a', { name: 'Review' }), row('b', { name: 'Review' })];
    const r = collapseRecurring(rows, NONE, no);
    expect(r.rows).toEqual(rows);
    expect(r.groupByRowId.size).toBe(0);
  });

  it('leaves an occurrence that was filed under a phase where it is', () => {
    const rows = [row('p', { isSummary: true }), occ('o1', 'tpl', { parentId: 'p' }), row('tpl')];
    expect(collapseRecurring(rows, NONE, no).rows).toEqual(rows);
  });

  it('lists the series in full, with no toggle, while one of its rows must show', () => {
    const rows = [row('tpl'), occ('o1'), occ('o2')];
    const r = collapseRecurring(rows, NONE, (id) => id === 'o2');
    expect(r.rows).toEqual(rows);
    expect(r.groupByRowId.size).toBe(0);
  });

  it('gives a lone occurrence no toggle: there is nothing to fold', () => {
    expect(collapseRecurring([occ('o1')], NONE, no).groupByRowId.size).toBe(0);
  });
});
