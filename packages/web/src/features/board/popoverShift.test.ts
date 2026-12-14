import { describe, expect, it } from 'vitest';
import { popoverShift } from './popoverShift';

describe('popoverShift (#5358)', () => {
  it('leaves a popover that fits where it is', () => {
    expect(popoverShift(200, 300, 1520)).toBe(0);
  });

  it('slides a popover that would overflow the right edge back inside', () => {
    const left = 1440 + popoverShift(1440, 300, 1520);
    expect(left + 300).toBe(1512);
  });

  it('never pushes it past the left margin', () => {
    expect(100 + popoverShift(100, 400, 320)).toBe(8);
  });
});
