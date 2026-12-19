import { describe, it, expect } from 'vitest';
import { sprintPoints, sumAssignedStoryPoints } from './sprintMath';

// #1781: an epic's points are its stories' points, so no sprint total may add them.
describe('sprintPoints', () => {
  it('counts a story or task at its points', () => {
    expect(sprintPoints({ type: 'story', story_points: 5 })).toBe(5);
    expect(sprintPoints({ story_points: 3 })).toBe(3);
    expect(sprintPoints({ type: 'task', story_points: null })).toBe(0);
  });

  it('counts an epic as zero', () => {
    expect(sprintPoints({ type: 'epic', story_points: 8 })).toBe(0);
  });
});

describe('sumAssignedStoryPoints', () => {
  it('sums assigned rows and skips unassigned ones and epics', () => {
    const a = [{ resource_id: 'r1' }];
    expect(
      sumAssignedStoryPoints([
        { type: 'story', story_points: 3, assignments: a },
        { type: 'story', story_points: 4, assignments: [] },
        { type: 'epic', story_points: 8, assignments: a },
      ]),
    ).toBe(3);
  });
});
