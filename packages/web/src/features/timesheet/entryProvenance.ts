/**
 * What one time entry says about where it came from (ADR-1810 §3): its writer, the clock
 * times of a timer, and what it was before it was edited.
 */
import { fmtUtcParts } from '@/lib/formatUtcDate';
import { formatMinutesAsHm } from '@/lib/parseHours';
import type { WeeklyEntry } from './weekModel';

/**
 * The server's default for `TRUEPPM_TIMETRACKING_TIMER_MAX_MINUTES`. It is not sent to
 * clients, so an operator who lowers it is not seen here.
 */
const TIMER_LIMIT_MINUTES = 600;

const HOUR = 3_600_000;

/** "Tue, Apr 7" for a `YYYY-MM-DD` date, in the person's date style. */
export function entryDayLabel(iso: string): string {
  return fmtUtcParts(new Date(`${iso}T00:00:00Z`), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

/** "edited, was 1:05", from what the entry was first saved with; null if never edited. */
export function editedNote(entry: WeeklyEntry): string | null {
  const first = entry.original;
  if (!first) return entry.edited_at ? 'edited' : null;
  const was: string[] = [];
  if (first.minutes !== entry.minutes) was.push(`was ${formatMinutesAsHm(first.minutes)}`);
  if (first.entry_date !== entry.entry_date) was.push(`was on ${entryDayLabel(first.entry_date)}`);
  if (!first.note_withheld && first.note !== entry.note) {
    was.push(first.note ? `note was “${first.note}”` : 'had no note');
  }
  return ['edited', ...was].join(', ');
}

/**
 * When a timer entry ran, as instants. Worked out from `created_at`, which is when the timer
 * stopped, and the first saved length. Null when it hit its limit: the length was cut, so the
 * start cannot be known.
 */
export function timerClockRange(entry: WeeklyEntry): { start: string; end: string } | null {
  if (entry.source !== 'timer') return null;
  const minutes = entry.original?.minutes ?? entry.minutes;
  if (minutes >= TIMER_LIMIT_MINUTES) return null;
  const end = Date.parse(entry.created_at);
  if (!Number.isFinite(end)) return null;
  const start = end - minutes * 60_000;
  // The entry is dated by the day the timer started, on its project's clock. A start outside
  // that day in every time zone means the length was cut short.
  const day = Date.parse(`${entry.original?.entry_date ?? entry.entry_date}T00:00:00Z`);
  if (start < day - 14 * HOUR || start >= day + 36 * HOUR) return null;
  return { start: new Date(start).toISOString(), end: entry.created_at };
}

/**
 * The line under an entry's note. `source` and `written_by` are open lists: a value not named
 * here says nothing rather than "Logged by hand".
 */
export function provenanceLine(
  entry: WeeklyEntry,
  formatTime: (instant: string) => string,
): string {
  const parts: string[] = [];
  if (entry.source === 'jira') {
    parts.push('In Jira');
  } else if (entry.source === 'timer') {
    parts.push('Timer');
    const range = timerClockRange(entry);
    if (range) parts.push(`${formatTime(range.start)} to ${formatTime(range.end)}`);
  } else if (entry.written_by === 'token') {
    const name = entry.written_by_token_name;
    parts.push(name ? `Logged by the API token “${name}”` : 'Logged by an API token');
  } else if (entry.source === 'manual' && (entry.written_by ?? 'person') === 'person') {
    parts.push('Logged by hand');
  }
  const edited = editedNote(entry);
  if (edited) parts.push(edited);
  return parts.join(' · ');
}
