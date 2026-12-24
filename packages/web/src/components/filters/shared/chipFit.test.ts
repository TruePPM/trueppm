import { describe, expect, it } from 'vitest';
import { fitChips } from './chipFit';

describe('fitChips', () => {
  it('shows everything that fits exactly', () => {
    expect(fitChips([50, 50], 108, 40, 8)).toBe(2);
  });
  it('reserves room for "+N more" once one chip does not fit', () => {
    // 50+8+50 = 108 would fit in 120, but not together with the 40px button.
    expect(fitChips([50, 50, 50], 120, 40, 8)).toBe(1);
  });
  it('can collapse to the button alone', () => {
    expect(fitChips([200], 100, 40, 8)).toBe(0);
  });
  it('shows everything before layout', () => {
    expect(fitChips([50, 50], 0, 40, 8)).toBe(2);
  });
});
