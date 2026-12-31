import type { Task } from '@/types';

export type BoardSort = 'priority' | 'start_date' | 'percent_complete';

export const SORT_LABEL: Record<BoardSort, string> = {
  priority: 'Priority',
  start_date: 'Start date',
  percent_complete: '% complete',
};

/** `?sort=` from a link; anything unknown is the default. */
export function parseBoardSort(raw: string | null): BoardSort {
  return raw !== null && Object.hasOwn(SORT_LABEL, raw) ? (raw as BoardSort) : 'priority';
}

/** Orders cards within a column. A card without the value goes last; ties keep plan order. */
export function sortCards(cards: readonly Task[], sort: BoardSort): Task[] {
  const by = (cmp: (a: Task, b: Task) => number) => [...cards].sort(cmp);
  if (sort === 'percent_complete') return by((a, b) => (b.progress ?? 0) - (a.progress ?? 0));
  if (sort === 'start_date') {
    return by((a, b) => {
      if (!a.start || !b.start) return Number(!a.start) - Number(!b.start);
      return a.start.localeCompare(b.start);
    });
  }
  const last = Number.MAX_SAFE_INTEGER;
  return by((a, b) => (a.priorityRank ?? last) - (b.priorityRank ?? last));
}
