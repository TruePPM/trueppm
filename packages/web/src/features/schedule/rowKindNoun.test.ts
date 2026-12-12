import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import { rowKindLabel, rowKindNoun } from './rowKindNoun';

const t = (o: Partial<Task>): Task => ({ id: 'a', ...o }) as Task;

describe('rowKindNoun', () => {
  it('is task for null and plain rows', () => {
    expect(rowKindNoun(null)).toBe('task');
    expect(rowKindNoun(t({}))).toBe('task');
  });

  it('names a milestone by flag or structure role', () => {
    expect(rowKindNoun(t({ isMilestone: true }))).toBe('milestone');
    expect(rowKindNoun(t({ structureRole: 'milestone' }))).toBe('milestone');
  });

  it('names a phase by the server flag', () => {
    expect(rowKindNoun(t({ isPhase: true }))).toBe('phase');
    expect(rowKindNoun(t({ isPhase: false }), [t({ id: 'c', parentId: 'a' })])).toBe('task');
  });

  it('derives a phase from structural children when isPhase is absent', () => {
    const parent = t({ id: 'a' });
    expect(rowKindNoun(parent, [parent, t({ id: 'c', parentId: 'a' })])).toBe('phase');
    // A leaf that only carries drawer-added subtasks is still a task.
    expect(rowKindNoun(parent, [parent, t({ id: 's', parentId: 'a', isSubtask: true })])).toBe('task');
    expect(rowKindLabel(parent, [parent, t({ id: 'c', parentId: 'a' })])).toBe('Phase');
  });
});
