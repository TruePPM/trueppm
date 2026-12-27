import { describe, expect, it } from 'vitest';
import { healthReportAgeText, needsReconfirm } from './healthReport';

const NOW = new Date('2026-06-20T12:00:00Z');

describe('health report age', () => {
  it.each([
    ['2026-06-20T01:00:00Z', 'Reported today', false],
    ['2026-06-19T01:00:00Z', 'Reported 1 day ago', false],
    ['2026-06-06T12:00:01Z', 'Reported 13 days ago', false],
    ['2026-06-06T12:00:00Z', 'Reported 14 days ago', true],
    ['2026-06-21T00:00:00Z', 'Reported today', false], // a fast server clock
    [null, 'Report date not recorded', true],
  ])('%s → %s', (at, text, asks) => {
    expect(healthReportAgeText(at, NOW)).toBe(text);
    expect(needsReconfirm(at, NOW)).toBe(asks);
  });

  it('never asks when the server does not send the date', () => {
    expect(needsReconfirm(undefined, NOW)).toBe(false);
  });
});
