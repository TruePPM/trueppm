import { describe, expect, it } from 'vitest';
import { STATUS_FACET_ORDER, statusDisplayName } from './statusFilter';
import type { TaskStatus } from '@/types';

describe('STATUS_FACET_ORDER', () => {
  it('lists every status in pipeline order, never sorted by count', () => {
    // The sequence is the user's mental model of how work moves; re-sorting it
    // by count would make the panel reshuffle under the cursor.
    expect(STATUS_FACET_ORDER).toEqual([
      'BACKLOG',
      'NOT_STARTED',
      'IN_PROGRESS',
      'REVIEW',
      'ON_HOLD',
      'COMPLETE',
    ]);
  });
});

describe('statusDisplayName', () => {
  it('uses the Grid pill labels so the chip and the row agree', () => {
    expect(statusDisplayName('IN_PROGRESS')).toBe('In progress');
    expect(statusDisplayName('COMPLETE')).toBe('Done');
  });

  it('falls back to the raw value for an unmapped status', () => {
    expect(statusDisplayName('WEIRD' as TaskStatus)).toBe('WEIRD');
  });
});
