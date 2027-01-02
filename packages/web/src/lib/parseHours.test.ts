import { describe, it, expect } from 'vitest';
import { formatMinutesAsHm, OVER_DAILY_MINUTES } from './parseHours';

describe('formatMinutesAsHm', () => {
  it('formats minutes as h:mm', () => {
    expect(formatMinutesAsHm(150)).toBe('2:30');
    expect(formatMinutesAsHm(65)).toBe('1:05');
    expect(formatMinutesAsHm(0)).toBe('0:00');
    expect(formatMinutesAsHm(600)).toBe('10:00');
  });

  it('clamps non-finite / negative to 0:00', () => {
    expect(formatMinutesAsHm(-5)).toBe('0:00');
    expect(formatMinutesAsHm(Number.NaN)).toBe('0:00');
  });
});

it('flags the 8h daily threshold', () => {
  expect(OVER_DAILY_MINUTES).toBe(480);
});
