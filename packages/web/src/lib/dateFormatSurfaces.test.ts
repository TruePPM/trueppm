import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatDayCellLabel,
  formatDayLabel,
  formatWeekRangeLabel,
} from '@/features/calendar/calendarUtils';
import { formatTick } from '@/features/charts/scale';
import { formatDueLabel } from '@/features/me/dueLabel';
import { formatAxisDate } from '@/features/reports/burnChartData';
import { formatShortDate } from '@/features/schedule/whyCritical/whyCriticalModel';
import { formatFullDate } from '@/features/settings/project/calendarDisplay';
import { formatWeekRange } from '@/features/timesheet/weekModel';
import { formatPartsWithStyle } from '@/lib/dateFormatStyle';
import { formatRelative } from '@/lib/formatRelative';
import { fmtUtcRange, setActiveDateFormat } from '@/lib/formatUtcDate';

/** Surfaces that hand-rolled en-US output must follow the user's date_format (#4394). */
const day = new Date('2026-03-19T00:00:00Z');

describe('date surfaces honor the active date format', () => {
  // West of UTC: a formatter that forgets timeZone:'UTC' renders the 18th.
  beforeEach(() => vi.stubEnv('TZ', 'America/Los_Angeles'));
  afterEach(() => {
    setActiveDateFormat('us');
    vi.unstubAllEnvs();
  });

  const surfaces: [string, () => string, string, string][] = [
    ['calendar day', () => formatDayLabel(day), 'Mar 19', '19 Mar'],
    ['burn axis', () => formatAxisDate('2026-03-19'), 'Mar 19', '19 Mar'],
    ['chart tick', () => formatTick(day.getTime()), 'Mar 19', '19 Mar'],
    ['why-critical', () => formatShortDate('2026-03-19', day), 'Mar 19', '19 Mar'],
    [
      'my-work due',
      () => formatDueLabel('2026-03-19', 'planned').text,
      'Due Mar 19 (planned)',
      'Due 19 Mar (planned)',
    ],
    [
      'calendar cell',
      () => formatDayCellLabel(day),
      'Thursday, March 19, 2026',
      'Thursday 19 March 2026',
    ],
    [
      'calendar preview',
      () => formatFullDate('2026-03-19'),
      'Thu, Mar 19, 2026',
      'Thu 19 Mar 2026',
    ],
  ];

  it.each(surfaces)('%s', (_name, render, us, eu) => {
    setActiveDateFormat('us');
    expect(render()).toBe(us);
    setActiveDateFormat('eu');
    // en-GB comma placement differs between ICU versions.
    expect(render().replaceAll(',', '')).toBe(eu);
  });

  it('collapses a month-first range and orders a day-first one', () => {
    expect(formatWeekRange('2026-03-16')).toBe('Mar 16 – 22, 2026');
    expect(formatWeekRangeLabel(day, 1)).toBe('Mar 16 – 22, 2026');
    expect(fmtUtcRange('2026-08-31', '2026-09-06')).toBe('Aug 31 – Sep 6, 2026');
    expect(fmtUtcRange('2025-12-29', '2026-01-04')).toBe('Dec 29, 2025 – Jan 4, 2026');
    setActiveDateFormat('eu');
    expect(formatWeekRange('2026-03-16')).toBe('16 Mar – 22 Mar 2026');
    setActiveDateFormat('iso');
    expect(formatWeekRange('2026-03-16')).toBe('2026-03-16 – 2026-03-22');
  });

  it('formats the older-than-a-week relative fallback in the active format', () => {
    setActiveDateFormat('eu');
    const then = new Date(2026, 2, 19, 12);
    expect(formatRelative(then, then.getTime() + 30 * 86_400_000)).toBe('19 Mar');
  });

  it('composes ISO weekday, date, time and zone parts', () => {
    const at = new Date('2026-03-19T14:05:00Z');
    expect(
      formatPartsWithStyle(at, 'iso', 'UTC', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    ).toBe('Thu 2026-03-19, 14:05');
    expect(
      formatPartsWithStyle(at, 'iso', 'UTC', {
        hour: '2-digit',
        minute: '2-digit',
        timeZoneName: 'short',
      }),
    ).toBe('14:05 UTC');
  });
});
