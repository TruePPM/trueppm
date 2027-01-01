import { MAX_PX_PER_DAY, MIN_PX_PER_DAY } from './engine';

/** Zoom changes many times a second while pinching; the URL takes the settled value. */
export const ZOOM_URL_DEBOUNCE_MS = 300;

/** `?zoom=` (pixels per day) from a link. Null for anything outside the engine's range. */
export function parseZoomParam(raw: string | null): number | null {
  const px = raw === null ? Number.NaN : Number(raw);
  return px >= MIN_PX_PER_DAY && px <= MAX_PX_PER_DAY ? px : null;
}
