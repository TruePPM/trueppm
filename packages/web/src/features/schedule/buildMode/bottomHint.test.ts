import { describe, expect, it } from 'vitest';
import { selectBottomHint } from './bottomHint';

describe('selectBottomHint (#5358)', () => {
  const none = { groupOutcome: false, conversion: false, coach: false };

  it('hands the band to one hint, in priority order, and the next after each is dismissed', () => {
    const all = { groupOutcome: true, conversion: true, coach: true };
    expect(selectBottomHint(all)).toBe('groupOutcome');
    expect(selectBottomHint({ ...all, groupOutcome: false })).toBe('conversion');
    expect(selectBottomHint({ ...none, coach: true })).toBe('coach');
    expect(selectBottomHint(none)).toBe('nextStrip');
  });
});
