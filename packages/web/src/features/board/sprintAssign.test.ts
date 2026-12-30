import { describe, expect, it } from 'vitest';
import type { ApiSprint, Task } from '@/types';
import { promoteSprintTarget, sprintAssignTarget } from './sprintAssign';

const sprint = (state: string) => ({ id: 's1', name: 'Sprint 1', state }) as ApiSprint;
const task = (extra: Partial<Task> = {}) => ({ id: 't1', ...extra }) as Task;

describe('sprintAssignTarget', () => {
  it('assigns a card outside an open sprint', () => {
    expect(sprintAssignTarget(sprint('ACTIVE'), task())).toBe('s1');
    expect(sprintAssignTarget(sprint('PLANNED'), task({ sprintId: 's0' }))).toBe('s1');
  });

  it('assigns nothing without an open sprint, or to a card already in it', () => {
    expect(sprintAssignTarget(null, task())).toBeUndefined();
    expect(sprintAssignTarget(sprint('COMPLETED'), task())).toBeUndefined();
    expect(sprintAssignTarget(sprint('ACTIVE'), task({ sprintId: 's1' }))).toBeUndefined();
  });

  it('leaves a card awaiting acceptance for the team to decide (ADR-0102)', () => {
    const pending = task({ sprintId: 's0', sprintPending: true });
    expect(sprintAssignTarget(sprint('ACTIVE'), pending)).toBeUndefined();
    expect(promoteSprintTarget(sprint('ACTIVE'), pending)).toBeNull();
  });

  it('says an active sprint takes the card as pending scope', () => {
    expect(promoteSprintTarget(sprint('ACTIVE'), task())).toEqual({
      id: 's1',
      name: 'Sprint 1',
      pending: true,
    });
  });
});
