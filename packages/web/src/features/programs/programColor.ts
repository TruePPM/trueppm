/**
 * Program accent color palette and contrast helpers (#698). The swatch values
 * live in `lib/identityColors` with the other identity palettes (#1783).
 */

import { PROGRAM_ACCENT_SWATCHES } from '@/lib/identityColors';

export { PROGRAM_ACCENT_SWATCHES };

/** Near-black foreground used when a light accent needs dark text. */
const FG_DARK = '#0F172A';
/** White foreground used when a dark accent needs light text. */
const FG_LIGHT = '#FFFFFF';

/**
 * Returns the foreground hex (near-black or white) that clears WCAG contrast
 * against a #RRGGBB accent background. Uses the relative-luminance crossover
 * (~0.179) where the white-vs-black contrast ratios meet, so the picked
 * foreground is always the higher-contrast of the two. Falls back to white for
 * malformed input.
 */
export function contrastText(hex: string): string {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!match) return FG_LIGHT;
  const int = Number.parseInt(match[1], 16);
  const channels = [(int >> 16) & 0xff, (int >> 8) & 0xff, int & 0xff];
  const [r, g, b] = channels.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.179 ? FG_DARK : FG_LIGHT;
}
