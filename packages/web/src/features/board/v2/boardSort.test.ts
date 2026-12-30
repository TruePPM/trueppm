import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import { sortCards } from './boardSort';

const t = (id: string, over: Partial<Task>) => ({ id, start: '', progress: 0, ...over }) as Task;
const ids = (list: Task[]) => list.map((x) => x.id).join('');

describe('sortCards', () => {
  const cards = [
    t('a', { start: '2026-03-09', progress: 10 }),
    t('b', { priorityRank: 2, progress: 90 }),
    t('c', { priorityRank: 1, start: '2026-03-02', progress: 10 }),
  ];

  it('puts the highest priority first and unranked cards last', () => {
    expect(ids(sortCards(cards, 'priority'))).toBe('cba');
  });
  it('puts the earliest start first and undated cards last', () => {
    expect(ids(sortCards(cards, 'start_date'))).toBe('cab');
  });
  it('puts the most complete first and keeps plan order on a tie', () => {
    expect(ids(sortCards(cards, 'percent_complete'))).toBe('bac');
  });
  it('leaves the list it was given alone', () => {
    sortCards(cards, 'priority');
    expect(ids(cards)).toBe('abc');
  });
});
