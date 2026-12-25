import { describe, expect, it } from 'vitest';
import {
  METHODOLOGY_HINT,
  METHODOLOGY_OPTIONS,
  nextStage,
  previousStage,
  progressPercent,
  stepState,
} from './onboardingStages';

describe('onboarding stage machine', () => {
  it('counts the step you are on as progress: 33 / 67 / 100', () => {
    expect(progressPercent('workspace')).toBe(33);
    expect(progressPercent('first_project')).toBe(67);
    expect(progressPercent('invite')).toBe(100);
  });

  it('marks earlier stages done, the current one active, later ones upcoming', () => {
    expect([0, 1, 2].map((i) => stepState(i, 1))).toEqual(['done', 'active', 'upcoming']);
  });

  it('walks forward and back, with no stage before the first or after the last', () => {
    expect(nextStage('workspace')).toBe('first_project');
    expect(nextStage('first_project')).toBe('invite');
    expect(nextStage('invite')).toBeNull();
    expect(previousStage('workspace')).toBeNull();
    expect(previousStage('invite')).toBe('first_project');
  });

  it('offers the three methodologies the workspace setting accepts, and promises no vocabulary', () => {
    expect(METHODOLOGY_OPTIONS.map((o) => [o.value, o.label, o.caption])).toEqual([
      ['AGILE', 'Agile', 'Sprints'],
      ['WATERFALL', 'Waterfall', 'Phases · CPM'],
      ['HYBRID', 'Hybrid', 'Both'],
    ]);
    expect(METHODOLOGY_HINT).toMatch(/views new projects start with/);
    expect(METHODOLOGY_HINT).not.toMatch(/vocabulary/i);
  });
});
