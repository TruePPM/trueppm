import { describe, expect, it } from 'vitest';
import type { OutboxEntry } from '@/lib/pwa/outbox';
import {
  buildEntries,
  fieldMinutes,
  firstUnreadable,
  lastWorkingDayReached,
  loggableTasks,
  stepMinutes,
  waitingTaskIds,
  whyListed,
} from './dayLogModel';

const TODAY = '2026-04-07';

const task = (
  group: string,
  status = 'NOT_STARTED',
  due: string | null = null,
  isPhase = false,
) => ({ group, status, due, is_phase: isPhase });

describe('loggableTasks', () => {
  it('lists tasks due today, overdue or in progress, in the order they came', () => {
    const tasks = {
      overdue: task('today', 'NOT_STARTED', '2026-04-01'),
      dueToday: task('today', 'NOT_STARTED', TODAY),
      running: task('upcoming', 'IN_PROGRESS', '2026-05-01'),
      later: task('upcoming'),
      sprint: task('this_sprint'),
      done: task('today', 'COMPLETE'),
      phase: task('today', 'IN_PROGRESS', null, true),
    };
    expect(loggableTasks(Object.values(tasks))).toEqual([
      tasks.overdue,
      tasks.dueToday,
      tasks.running,
    ]);
  });
});

describe('whyListed', () => {
  it('says overdue, due today or in progress, with overdue winning', () => {
    expect(whyListed(task('today', 'IN_PROGRESS', '2026-04-06'), TODAY)).toBe('Overdue');
    expect(whyListed(task('today', 'NOT_STARTED', TODAY), TODAY)).toBe('Due today');
    expect(whyListed(task('today'), TODAY)).toBe('Due today');
    expect(whyListed(task('upcoming', 'IN_PROGRESS', '2026-03-01'), TODAY)).toBe('In progress');
  });
});

describe('steps in minutes', () => {
  it('reads what the field holds, and nothing while it cannot be saved', () => {
    expect(fieldMinutes('')).toBe(0);
    expect(fieldMinutes('0')).toBe(0);
    expect(fieldMinutes('1.5')).toBe(90);
    expect(fieldMinutes('15')).toBeNull();
    expect(fieldMinutes('1:')).toBeNull();
    expect(fieldMinutes('25:00')).toBeNull();
  });

  it('adds or takes half an hour from whatever was typed', () => {
    expect(stepMinutes('', 1)).toBe(30);
    expect(stepMinutes('1:10', 1)).toBe(100);
    expect(stepMinutes('1:10', -1)).toBe(40);
    expect(stepMinutes('0:15', -1)).toBe(0);
  });

  it('does nothing at a bound, or over a value it cannot read', () => {
    expect(stepMinutes('', -1)).toBeNull();
    expect(stepMinutes('24:00', 1)).toBeNull();
    expect(stepMinutes('15', 1)).toBeNull();
    expect(stepMinutes('later', -1)).toBeNull();
  });

  it('stops at a day', () => {
    expect(stepMinutes('23:45', 1)).toBe(1440);
  });
});

describe('what Save posts', () => {
  const texts = { a: '1:30', b: '', c: '0:00', d: '15', e: '2', gone: '3' };

  it('posts each listed task with more than 0:00, in list order', () => {
    expect(buildEntries(['e', 'a', 'b', 'c', 'd'], texts)).toEqual([
      { taskId: 'e', minutes: 120 },
      { taskId: 'a', minutes: 90 },
    ]);
  });

  it('names the first listed task that still needs an answer', () => {
    expect(firstUnreadable(['a', 'b', 'd', 'e'], texts)).toBe('d');
    expect(firstUnreadable(['a', 'b'], texts)).toBeUndefined();
  });
});

describe('waitingTaskIds', () => {
  const row = (taskId: string, entryDate: string, state: OutboxEntry['state']) =>
    ({
      id: `${taskId}-${entryDate}-${state}`,
      kind: 'log_time',
      state,
      payload: { taskId, entryDate },
    }) as unknown as OutboxEntry;

  it('names the tasks whose time for that day is still to be sent', () => {
    const rows = [
      row('a', TODAY, 'pending'),
      row('b', TODAY, 'syncing'),
      row('c', TODAY, 'synced'),
      row('d', TODAY, 'failed'),
      row('e', '2026-04-06', 'pending'),
    ];
    expect([...waitingTaskIds(rows, TODAY)]).toEqual(['a', 'b']);
  });
});

describe('lastWorkingDayReached', () => {
  it('is true from the Friday of the week on', () => {
    expect(lastWorkingDayReached('2026-04-06', '2026-04-09')).toBe(false);
    expect(lastWorkingDayReached('2026-04-06', '2026-04-10')).toBe(true);
    expect(lastWorkingDayReached('2026-04-06', '2026-04-13')).toBe(true);
  });
});
