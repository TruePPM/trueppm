/**
 * Web-side mirror of the burn endpoint's date-window bounds. The server refuses
 * a span over 366 days or an `until` more than 31 days ahead, and clamps a
 * defaulted `since`; the pickers carry the same limits so an out-of-bounds range
 * is unreachable rather than a dead-end 400.
 */
export const BURN_MAX_SPAN_DAYS = 366; // server: MAX_BURN_WINDOW_DAYS (projects/services.py)
export const BURN_MAX_FUTURE_DAYS = 31; // server: MAX_BURN_HORIZON_DAYS (projects/services.py)

const DAY_MS = 86_400_000;

function parse(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

/** `iso` shifted by `days` (may be negative), as YYYY-MM-DD. */
export function shiftIsoDate(iso: string, days: number): string {
  return new Date(parse(iso) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to`. */
export function daysBetween(from: string, to: string): number {
  return Math.round((parse(to) - parse(from)) / DAY_MS);
}

/**
 * True when the server clamped a defaulted `since` to the maximum window and
 * dropped older history. Reads the server's explicit `clamped` flag (#4965): the
 * echoed window length cannot tell a clamped response from a project that is
 * genuinely exactly the maximum span old.
 */
export function isWindowClamped(echoed: { clamped?: boolean } | undefined): boolean {
  return echoed?.clamped === true;
}

/**
 * Latest selectable `until`: the server horizon (the project's today + 31 days),
 * further capped so the span from `since` never exceeds the server's 366-day window.
 *
 * `projectToday` is the project payload's `server_date`. The server bounds `until` on
 * the project's clock, so a browser or UTC date would offer a day it refuses with a
 * 400, or withhold one it accepts. Until that date is known the horizon is left out
 * rather than guessed; the server still enforces it.
 */
export function burnMaxUntil(projectToday: string | undefined, since?: string): string | undefined {
  const horizon = projectToday ? shiftIsoDate(projectToday, BURN_MAX_FUTURE_DAYS) : undefined;
  if (!since) return horizon;
  const spanCap = shiftIsoDate(since, BURN_MAX_SPAN_DAYS);
  return horizon && horizon < spanCap ? horizon : spanCap;
}
