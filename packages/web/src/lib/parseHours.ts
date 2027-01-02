/**
 * Typed-time parsing and display for time logging.
 *
 * Time is stored as canonical integer **minutes** (the server's `TimeEntry.minutes`,
 * 1..1440); the contributor types it in whichever shorthand is fastest. These are
 * pure so a field can parse on each keystroke and format on render without a
 * round-trip. `parseTypedTime` is the one parser (ADR-1810 §2).
 */

/** A day-total at or over this many minutes (8h) is flagged (amber) as an over-long day. */
export const OVER_DAILY_MINUTES = 8 * 60;

/** Max minutes a single grid cell may hold — mirrors the server's `TimeEntry` 1..1440 cap. */
const MAX_CELL_MINUTES = 24 * 60;

/**
 * What a typed time means. `question` is a bare whole number over 10: it is `amount`
 * minutes, or `amount` hours when `hoursFit` (that many hours is at most a day), and
 * nothing may be saved until the person says which.
 */
type TypedTime =
  | { kind: 'empty' }
  | { kind: 'minutes'; minutes: number }
  | { kind: 'question'; amount: number; hoursFit: boolean }
  | { kind: 'refused'; reason: 'unreadable' | 'over_a_day' };

/** The largest bare whole number taken as hours without asking. */
const MAX_UNASKED_HOURS = 10;

function withinDay(minutes: number): TypedTime {
  return minutes <= MAX_CELL_MINUTES
    ? { kind: 'minutes', minutes }
    : { kind: 'refused', reason: 'over_a_day' };
}

/**
 * Parse a typed time (ADR-1810 §2).
 *
 * A time with a unit or a colon is never questioned (`90m`, `1h 30m`, `1:30`), and a
 * decimal is hours, with a point or a comma (`1.5` and `1,5` are 1:30). A bare whole
 * number is hours up to 10 and a question above that. Zero parses: a log form refuses it and a timesheet cell takes
 * it as "clear", which is why blank is reported separately as `empty`.
 */
export function parseTypedTime(raw: string): TypedTime {
  const input = raw.trim().toLowerCase();
  if (input === '') return { kind: 'empty' };

  if (/^\d+$/.test(input)) {
    const amount = Number(input);
    if (amount <= MAX_UNASKED_HOURS) return withinDay(amount * 60);
    if (amount > MAX_CELL_MINUTES) return { kind: 'refused', reason: 'over_a_day' };
    return { kind: 'question', amount, hoursFit: amount * 60 <= MAX_CELL_MINUTES };
  }

  const clock = /^(\d+):([0-5]?\d)$/.exec(input);
  if (clock) return withinDay(Number(clock[1]) * 60 + Number(clock[2]));

  const minutesOnly = /^(\d+)\s*m$/.exec(input);
  if (minutesOnly) return withinDay(Number(minutesOnly[1]));

  const hoursAndMinutes = /^(\d+)\s*h\s*([0-5]?\d)\s*m$/.exec(input);
  if (hoursAndMinutes) {
    return withinDay(Number(hoursAndMinutes[1]) * 60 + Number(hoursAndMinutes[2]));
  }

  // Hours: a number with the `h` unit, or a decimal without one. A decimal comma counts.
  const hours =
    /^(\d+(?:[.,]\d+)?|[.,]\d+)\s*h$/.exec(input) ?? /^(\d+[.,]\d*|[.,]\d+)$/.exec(input);
  if (hours) {
    const typed = Number(hours[1].replace(',', '.'));
    const minutes = Math.round(typed * 60);
    // A fraction too small to make a minute is not zero, and must not clear a cell.
    if (typed > 0 && minutes === 0) return { kind: 'refused', reason: 'unreadable' };
    return withinDay(minutes);
  }

  return { kind: 'refused', reason: 'unreadable' };
}

/**
 * Format whole minutes as clock hours `h:mm` (e.g. `150` → `"2:30"`, `65` → `"1:05"`).
 *
 * Used for row / daily / week totals and for a cell's committed value, so the grid reads
 * in one consistent unit (matching the shipped header rollup's `8:45` / `21:30` language,
 * not a decimal-hours mix). Guards non-finite / negative input to `"0:00"`.
 */
export function formatMinutesAsHm(totalMinutes: number): string {
  const safe = Number.isFinite(totalMinutes) ? Math.max(0, Math.round(totalMinutes)) : 0;
  const hours = Math.floor(safe / 60);
  const minutes = safe % 60;
  return `${hours}:${String(minutes).padStart(2, '0')}`;
}
