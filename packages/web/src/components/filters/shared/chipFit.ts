/**
 * How many leading chips fit in `available` px. When some do not, room for the
 * "+N more" button is reserved first, so the result plus the button never overflows.
 * `available <= 0` means the row has not been laid out yet: show everything.
 */
export function fitChips(
  widths: readonly number[],
  available: number,
  moreWidth: number,
  gap: number,
): number {
  if (available <= 0) return widths.length;
  let used = 0;
  let fitWithMore = 0;
  for (let i = 0; i < widths.length; i++) {
    used += widths[i] + (i > 0 ? gap : 0);
    if (used + gap + moreWidth <= available) fitWithMore = i + 1;
    if (used > available) return fitWithMore;
  }
  return widths.length;
}
