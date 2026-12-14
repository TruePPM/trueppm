/**
 * The one dismissible hint the band under the Schedule may show (#5358).
 *
 * Stacked, these strips took 120–150px from the working view. Priority: the
 * outcome of the act just performed, then a row that changed identity, then the
 * how-to bar, then the "Worth a look" suggestions. A hint that loses the slot is
 * only held back — it shows once the one above it is dismissed, and each keeps
 * its own dismissal state.
 */
export type BottomHint = 'groupOutcome' | 'conversion' | 'coach' | 'nextStrip';

export function selectBottomHint(pending: {
  groupOutcome: boolean;
  conversion: boolean;
  /**
   * The how-to bar is enabled and applicable. Deliberately not "currently
   * drawn": it steps aside for the focus hint strip, and the suggestions must
   * not pop into the gap each time a row is focused.
   */
  coach: boolean;
}): BottomHint {
  if (pending.groupOutcome) return 'groupOutcome';
  if (pending.conversion) return 'conversion';
  if (pending.coach) return 'coach';
  return 'nextStrip';
}
