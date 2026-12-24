import { describe, expect, it } from 'vitest';

import { bucketHolding } from './histogramBuckets';

// Three-day buckets, each labeled with its last day: 1-3, 4-6 and 7-9 June.
const BUCKETS = ['2026-06-03', '2026-06-06', '2026-06-09'].map((weekStart) => ({ weekStart }));

describe('bucketHolding', () => {
  it.each([
    ['before the first label', '2026-06-01', 0],
    ['on the first label', '2026-06-03', 0],
    ['the day after a label', '2026-06-04', 1],
    ['inside a bucket', '2026-06-05', 1],
    ['on the last label', '2026-06-09', 2],
    ['past the last label', '2026-06-20', 2],
  ])('%s', (_, date, index) => {
    expect(bucketHolding(BUCKETS, date)).toBe(index);
  });

  it('finds nothing in an empty distribution', () => {
    expect(bucketHolding([], '2026-06-01')).toBe(-1);
  });
});
