/**
 * Outlier detection for estimation poker (ADR-0179 §3, issue 863).
 *
 * A round is an "outlier" — worth a conversation before committing — when the spread
 * between the highest and lowest numeric vote is at least twice the local deck step at
 * the median (the gap between the median card and its neighbor on the project's scale).
 * "?" / unsure votes (null) are excluded from the calculation.
 */

import type { EstimationScale } from '@/api/types';
import { scalePoints } from '@/lib/storyPoints';

/** The ladder to measure on: the active deck, or Fibonacci when any vote is off it (a
 * round cast before the project switched scales). */
function ladderFor(nums: readonly number[], scale: EstimationScale): number[] {
  const active = scalePoints(scale).map((p) => p.value);
  if (nums.every((n) => active.includes(n))) return active;
  return scalePoints('fibonacci').map((p) => p.value);
}

/** The local step at a value's position on the ladder — the gap to the next card up (or,
 * for the top card, the gap below). Off-ladder inputs snap to the nearest card first
 * (ties resolve to the lower card; an even-count median may fall between cards). */
function stepAt(value: number, ladder: readonly number[]): number {
  let i = 0;
  ladder.forEach((c, j) => {
    if (Math.abs(value - c) < Math.abs(value - ladder[i])) i = j;
  });
  if (i < ladder.length - 1) return ladder[i + 1] - ladder[i];
  return ladder[i] - ladder[i - 1];
}

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function numericVotes(values: readonly (number | null)[]): number[] {
  return values.filter((v): v is number => typeof v === 'number');
}

/** True when the round's spread is at least twice the local deck step at the median. */
export function isPokerOutlier(
  values: readonly (number | null)[],
  scale: EstimationScale,
): boolean {
  const nums = numericVotes(values);
  if (nums.length < 2) return false;
  const sorted = [...nums].sort((a, b) => a - b);
  const spread = sorted[sorted.length - 1] - sorted[0];
  return spread >= 2 * stepAt(median(sorted), ladderFor(sorted, scale));
}

/** The single vote value to surface as the outlier — the one furthest from the median (the
 * max wins ties) — or null when the round is not an outlier. */
export function outlierValue(
  values: readonly (number | null)[],
  scale: EstimationScale,
): number | null {
  if (!isPokerOutlier(values, scale)) return null;
  const nums = numericVotes(values);
  const sorted = [...nums].sort((a, b) => a - b);
  const med = median(sorted);
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  // Furthest from the median; ties favor the high card (the over-estimate to discuss).
  return max - med >= med - min ? max : min;
}
