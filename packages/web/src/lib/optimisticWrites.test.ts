import { describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import {
  beginRowWrite,
  beginValueWrite,
  holdRefetch,
  refetchAfterRefusal,
  reinsertRows,
  releaseRefetch,
} from './optimisticWrites';

interface Row {
  id: string;
  status: string;
  start: string;
}

const KEY = ['tasks', 'p1'] as const;

function setup() {
  const qc = new QueryClient();
  qc.setQueryData<Row[]>(KEY, [
    { id: 't1', status: 'TODO', start: 'd0' },
    { id: 't2', status: 'TODO', start: 'd0' },
  ]);
  const row = (id = 't1') => qc.getQueryData<Row[]>(KEY)?.find((r) => r.id === id);
  const move = (status: string, id = 't1') => beginRowWrite<Row>(qc, KEY, id, { status });
  const serverSays = (patch: Partial<Row>) =>
    qc.setQueryData<Row[]>(KEY, (old) => old?.map((r) => (r.id === 't1' ? { ...r, ...patch } : r)));
  return { qc, row, move, serverSays };
}

describe('beginRowWrite with overlapping writes', () => {
  it('ends on the confirmed value when A then B are refused', () => {
    const { row, move } = setup();
    const a = move('A');
    const b = move('B');
    a.rollback();
    expect(row()?.status).toBe('B');
    b.rollback();
    expect(row()?.status).toBe('TODO');
  });

  it('ends on the confirmed value when B then A are refused', () => {
    const { row, move } = setup();
    const a = move('A');
    const b = move('B');
    b.rollback();
    expect(row()?.status).toBe('A');
    a.rollback();
    expect(row()?.status).toBe('TODO');
  });

  it('keeps a newer accepted write when the older one is refused', () => {
    const { row, move } = setup();
    const a = move('A');
    const b = move('B');
    b.commit();
    expect(row()?.status).toBe('B');
    a.rollback();
    expect(row()?.status).toBe('B');
  });

  it('keeps showing the newer accepted value when the older one is also accepted late', () => {
    const { row, move } = setup();
    const a = move('A');
    const b = move('B');
    b.commit();
    expect(row()?.status).toBe('B');
    a.commit();
    expect(row()?.status).toBe('B');
  });

  it('falls back to the older accepted value when the newer write is refused', () => {
    const { row, move } = setup();
    const a = move('A');
    const b = move('B');
    a.commit();
    b.rollback();
    expect(row()?.status).toBe('A');
  });

  it('handles two writes of the same value', () => {
    const { row, move } = setup();
    const a = move('X');
    const b = move('X');
    a.rollback();
    expect(row()?.status).toBe('X');
    b.rollback();
    expect(row()?.status).toBe('TODO');
  });

  it('leaves other fields, other rows and added rows alone', () => {
    const { qc, row, move } = setup();
    const a = move('A');
    beginRowWrite<Row>(qc, KEY, 't1', { start: 'd5' }).commit();
    move('B', 't2').commit();
    qc.setQueryData<Row[]>(KEY, (old) => [...(old ?? []), { id: 't3', status: 'N', start: 'd0' }]);
    a.rollback();
    expect(row()).toEqual({ id: 't1', status: 'TODO', start: 'd5' });
    expect(row('t2')?.status).toBe('B');
    expect(row('t3')).toBeDefined();
  });

  it('never overwrites a value the server sent in between', () => {
    const { row, move, serverSays } = setup();
    const a = move('A');
    serverSays({ status: 'REMOTE' });
    a.rollback();
    expect(row()?.status).toBe('REMOTE');
  });

  it('treats a server value seen between two writes as the confirmed one', () => {
    const { row, move, serverSays } = setup();
    const a = move('A');
    serverSays({ status: 'REMOTE' });
    const b = move('B');
    b.rollback();
    expect(row()?.status).toBe('A');
    a.rollback();
    expect(row()?.status).toBe('REMOTE');
  });

  it('does nothing when the row was deleted meanwhile', () => {
    const { qc, move } = setup();
    const a = move('A');
    qc.setQueryData<Row[]>(KEY, (old) => old?.filter((r) => r.id !== 't1'));
    a.rollback();
    expect(qc.getQueryData<Row[]>(KEY)?.map((r) => r.id)).toEqual(['t2']);
  });

  it('refetches when an accepted write settles after a refused one', () => {
    const { qc, move } = setup();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const a = move('A');
    const b = move('B');
    a.rollback();
    expect(spy).not.toHaveBeenCalled();
    b.commit();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ queryKey: KEY });
    // The refusal is spent: a later accepted write owes no refetch.
    move('C').commit();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('refetches only once the last in-flight write has settled', () => {
    const { qc, move } = setup();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const a = move('A');
    const b = move('B');
    a.rollback();
    expect(spy).not.toHaveBeenCalled();
    b.rollback();
    expect(spy).toHaveBeenCalledWith({ queryKey: KEY });
  });
});

describe('a held cache entry', () => {
  it('turns every refetch asked for meanwhile into one, when the hold ends', () => {
    const { qc, move } = setup();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    holdRefetch(qc, KEY);
    move('A').rollback();
    move('B', 't2').rollback();
    refetchAfterRefusal(qc, KEY);
    expect(spy).not.toHaveBeenCalled();
    releaseRefetch(qc, KEY, true);
    expect(spy).toHaveBeenCalledTimes(1);
    move('C').rollback();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('does not refetch when nothing asked for it', () => {
    const { qc, move } = setup();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    holdRefetch(qc, KEY);
    move('A').commit();
    releaseRefetch(qc, KEY, false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not hold back another entry', () => {
    const { qc } = setup();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    holdRefetch(qc, KEY);
    refetchAfterRefusal(qc, ['tasks', 'p2']);
    expect(spy).toHaveBeenCalledWith({ queryKey: ['tasks', 'p2'] });
  });

  it('ends without painting over a write that is still in flight', () => {
    const { qc, move } = setup();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    holdRefetch(qc, KEY);
    const a = move('A');
    releaseRefetch(qc, KEY, true);
    expect(spy).not.toHaveBeenCalled();
    a.commit();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('beginValueWrite', () => {
  it('restores the confirmed list when two reorders are refused', () => {
    const qc = new QueryClient();
    qc.setQueryData(['order'], ['a', 'b', 'c']);
    const first = beginValueWrite(qc, ['order'], ['b', 'a', 'c']);
    const second = beginValueWrite(qc, ['order'], ['c', 'b', 'a']);
    first.rollback();
    second.rollback();
    expect(qc.getQueryData(['order'])).toEqual(['a', 'b', 'c']);
  });
});

describe('reinsertRows', () => {
  const rows = (...ids: string[]) => ids.map((id) => ({ id }));

  it('puts back only the removed rows, in place, beside newer ones', () => {
    const next = reinsertRows(rows('a', 'b', 'c'), new Set(['b']), rows('a', 'c', 'new'));
    expect(next.map((r) => r.id)).toEqual(['a', 'b', 'c', 'new']);
  });

  it('does not bring back a row another delete removed', () => {
    const next = reinsertRows(rows('a', 'b', 'c'), new Set(['c']), rows('a'));
    expect(next.map((r) => r.id)).toEqual(['a', 'c']);
  });
});
