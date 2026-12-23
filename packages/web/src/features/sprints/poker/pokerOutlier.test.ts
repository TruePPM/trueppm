import { describe, it, expect } from 'vitest';
import { isPokerOutlier, outlierValue } from './pokerOutlier';

describe('isPokerOutlier', () => {
  it('is false with fewer than two numeric votes', () => {
    expect(isPokerOutlier([], 'fibonacci')).toBe(false);
    expect(isPokerOutlier([5], 'fibonacci')).toBe(false);
    expect(isPokerOutlier([8, null], 'fibonacci')).toBe(false); // null excluded → one numeric vote
  });

  it('is false for a tight spread', () => {
    expect(isPokerOutlier([5, 5, 8], 'fibonacci')).toBe(false); // median 5, step 3, 2×=6 > spread 3
    expect(isPokerOutlier([3, 3, 3], 'fibonacci')).toBe(false);
  });

  it('is true when the spread is ≥ 2× the step at the median', () => {
    // median 8, step to next card (13) = 5, 2×5 = 10, spread = 10 → outlier
    expect(isPokerOutlier([3, 13], 'fibonacci')).toBe(true);
    // median ≈ 13, step 8, 2×8 = 16, spread 20 → outlier
    expect(isPokerOutlier([1, 21], 'fibonacci')).toBe(true);
  });

  it('excludes "?" (null) votes from the calculation', () => {
    expect(isPokerOutlier([3, null, 13], 'fibonacci')).toBe(true);
    expect(isPokerOutlier([5, null, 8], 'fibonacci')).toBe(false);
  });
});

describe('outlierValue', () => {
  it('returns null when the round is not an outlier', () => {
    expect(outlierValue([5, 5, 8], 'fibonacci')).toBeNull();
  });

  it('returns the value furthest from the median (high card wins ties)', () => {
    expect(outlierValue([3, 13], 'fibonacci')).toBe(13); // symmetric → high
    expect(outlierValue([5, 5, 5, 21], 'fibonacci')).toBe(21); // 21 is the lone high outlier
    expect(outlierValue([1, 21, 21], 'fibonacci')).toBe(1); // median 21 → 1 is the lone low outlier
  });
});

describe('scale-aware outliers', () => {
  it('matches the pre-scale Fibonacci rule for every two-vote round', () => {
    const cards = [1, 2, 3, 5, 8, 13, 21];
    const legacy = (a: number, b: number) => {
      const med = (a + b) / 2;
      let i = 0;
      cards.forEach((c, j) => {
        if (Math.abs(med - c) < Math.abs(med - cards[i])) i = j;
      });
      const step = i < 6 ? cards[i + 1] - cards[i] : cards[6] - cards[5];
      return Math.abs(a - b) >= 2 * step;
    };
    for (const a of cards) {
      for (const b of cards) expect(isPokerOutlier([a, b], 'fibonacci')).toBe(legacy(a, b));
    }
  });

  it('measures Linear spread in single-point steps', () => {
    expect(isPokerOutlier([5, 7], 'linear')).toBe(true);
    expect(isPokerOutlier([5, 6], 'linear')).toBe(false);
    expect(outlierValue([5, 5, 7], 'linear')).toBe(7);
  });

  it('measures T-shirt spread on the size ladder', () => {
    expect(isPokerOutlier([2, 3], 'tshirt')).toBe(false); // S vs M: one card apart
    expect(outlierValue([2, 2, 8], 'tshirt')).toBe(8);
  });

  it('falls back to Fibonacci for votes cast under another scale', () => {
    expect(isPokerOutlier([13, 21], 'tshirt')).toBe(isPokerOutlier([13, 21], 'fibonacci'));
  });
});
