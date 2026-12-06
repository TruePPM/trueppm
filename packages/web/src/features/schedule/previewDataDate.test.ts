/**
 * #5212: the drag preview's data date is the server's project-local value.
 *
 * The browser clock is pinned to the two sides of one UTC midnight. In New York
 * (UTC-4 on 9 March 2026) 23:30 UTC is 19:30 on the 9th; in Auckland (UTC+13) it is
 * 12:30 on the 10th. A browser-UTC "today" is a day off for one of them on each side,
 * so the test asserts the server's value wins regardless of the clock.
 */
import { describe, expect, it } from 'vitest';
import { previewDataDate } from './previewDataDate';

const BEFORE_UTC_MIDNIGHT = new Date('2026-03-09T23:30:00Z');
const AFTER_UTC_MIDNIGHT = new Date('2026-03-10T00:30:00Z');

describe('previewDataDate', () => {
  it('reads the server data_date for a zone behind UTC in the local evening', () => {
    // New York, 20:30 local on the 9th: UTC already says the 10th.
    const detail = { status_date: null, data_date: '2026-03-09' };
    expect(previewDataDate(detail, AFTER_UTC_MIDNIGHT)).toBe('2026-03-09');
  });

  it('reads the server data_date for a zone ahead of UTC', () => {
    // Auckland, 12:30 local on the 10th: UTC still says the 9th.
    const detail = { status_date: null, data_date: '2026-03-10' };
    expect(previewDataDate(detail, BEFORE_UTC_MIDNIGHT)).toBe('2026-03-10');
  });

  it('keeps an explicit status_date when the server omits data_date', () => {
    expect(previewDataDate({ status_date: '2026-02-03' }, AFTER_UTC_MIDNIGHT)).toBe('2026-02-03');
  });

  it('falls back to the UTC date only for a detail that predates the field', () => {
    expect(previewDataDate({ status_date: null }, AFTER_UTC_MIDNIGHT)).toBe('2026-03-10');
    expect(previewDataDate(undefined, BEFORE_UTC_MIDNIGHT)).toBe('2026-03-09');
  });
});
