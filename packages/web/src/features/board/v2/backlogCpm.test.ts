import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import { cardChips, isCpmCritical } from './board2Model';

// A row moved back to the backlog keeps the CPM values of its last run.
const card = (status: string, isCritical: boolean, totalFloat: number) =>
  ({ status, isCritical, totalFloat }) as unknown as Task;

describe('CPM flags on backlog ideas', () => {
  it('shows neither critical nor near-critical float on a backlog card', () => {
    expect(isCpmCritical(card('BACKLOG', true, 0))).toBe(false);
    expect(cardChips(card('BACKLOG', true, 2))).toEqual([]);
    expect(cardChips(card('BACKLOG', false, 2))).toEqual([]);
  });

  it('still shows them on committed work', () => {
    expect(cardChips(card('NOT_STARTED', true, 0))).toEqual([{ kind: 'critical' }]);
    expect(cardChips(card('NOT_STARTED', false, 2))).toEqual([{ kind: 'near', floatDays: 2 }]);
  });
});
