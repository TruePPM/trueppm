/**
 * Index of the finish-date bucket that holds `isoDate`, or -1 when there are no buckets.
 *
 * The server labels each bucket with the LAST day it covers, so the holder is the first
 * bucket labeled on or after the date. The first bucket therefore holds everything up to
 * its own label, and a date past the last label (a run stored under another labeling)
 * falls back to the last bucket. ISO dates compare as strings, so no date math is needed.
 */
export function bucketHolding(
  buckets: ReadonlyArray<{ weekStart: string }>,
  isoDate: string,
): number {
  const i = buckets.findIndex((b) => b.weekStart >= isoDate);
  return i === -1 ? buckets.length - 1 : i;
}
