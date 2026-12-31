import { describe, it, expect } from 'vitest';
import { planPageSlices } from './pageSlices';

describe('planPageSlices', () => {
  it('cuts between rows, never through one', () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ top: 50 + i * 30, height: 30 }));
    const slices = planPageSlices(1000, 400, rows);
    for (const { offset } of slices.slice(1)) {
      expect(rows.some((r) => r.top < offset && r.top + r.height > offset)).toBe(false);
    }
    expect(slices.reduce((sum, s) => sum + s.height, 0)).toBe(1000);
    expect(slices[1].offset).toBe(380);
  });

  it('ignores containers and still advances', () => {
    expect(planPageSlices(1000, 400, [{ top: 0, height: 1000 }])).toEqual([
      { offset: 0, height: 400 },
      { offset: 400, height: 400 },
      { offset: 800, height: 200 },
    ]);
  });
});
