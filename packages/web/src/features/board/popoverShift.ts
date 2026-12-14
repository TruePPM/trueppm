/**
 * Horizontal offset (px, relative to the anchor's left edge) that keeps a
 * left-aligned popover inside the viewport (#5358). Zero when it already fits,
 * negative to slide it left. Never pushes the popover past the left margin: a
 * viewport too narrow for both edges keeps the start of each row readable.
 */
export function popoverShift(
  anchorLeft: number,
  popoverWidth: number,
  viewportWidth: number,
  margin = 8,
): number {
  const overflow = anchorLeft + popoverWidth - (viewportWidth - margin);
  if (overflow <= 0) return 0;
  return -Math.min(overflow, Math.max(0, anchorLeft - margin));
}
