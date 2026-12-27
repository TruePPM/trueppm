import { describe, it, expect } from 'vitest';
import type { Task } from '@/types';
import { matchingPreset, resolveSubtree } from './classificationPreview';

function task(id: string, parentId: string | null): Task {
  return {
    id,
    wbs: id,
    name: id,
    parentId,
    isSummary: false,
    isMilestone: false,
    duration: 1,
    progress: 0,
    assignees: [],
    status: 'NOT_STARTED',
  } as unknown as Task;
}

describe('resolveSubtree', () => {
  const tree = [
    task('p', null),
    task('c1', 'p'),
    task('c2', 'p'),
    task('g1', 'c1'),
    task('other', null),
  ];

  it('returns the root alone when not cascading', () => {
    expect(resolveSubtree(tree, 'p', false).map((t) => t.id)).toEqual(['p']);
  });

  it('returns the root and every descendant, and nothing outside the subtree', () => {
    expect(resolveSubtree(tree, 'p', true).map((t) => t.id).sort()).toEqual([
      'c1',
      'c2',
      'g1',
      'p',
    ]);
  });

  it('returns nothing for a root that is not loaded', () => {
    expect(resolveSubtree(tree, 'missing', true)).toEqual([]);
  });
});

describe('matchingPreset', () => {
  it('names the preset when both axes match one', () => {
    expect(matchingPreset('flow', 'scrum')).toBe('scrum');
    expect(matchingPreset('gated', 'waterfall')).toBe('gated');
  });

  it('returns null for a blend no preset names', () => {
    expect(matchingPreset('flow', 'waterfall')).toBeNull();
    expect(matchingPreset('hybrid', null)).toBeNull();
  });
});
