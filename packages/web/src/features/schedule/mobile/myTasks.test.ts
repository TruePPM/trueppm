import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import { keepMyTasks } from './myTasks';

const row = (id: string, parentId: string | null, resourceId?: string) =>
  ({ id, parentId, assignees: resourceId ? [{ resourceId }] : [] }) as unknown as Task;

const ROWS = [
  row('phase-a', null),
  row('mine', 'phase-a', 'me'),
  row('theirs', 'phase-a', 'other'),
  row('phase-b', null),
  row('nobody', 'phase-b'),
];

describe('keepMyTasks', () => {
  it('keeps my rows and the phases above them, and drops everything else', () => {
    expect(keepMyTasks(ROWS, new Set(['me'])).map((t) => t.id)).toEqual(['phase-a', 'mine']);
  });

  it('keeps nothing when the reader has no roster entry', () => {
    expect(keepMyTasks(ROWS, new Set())).toEqual([]);
  });
});
