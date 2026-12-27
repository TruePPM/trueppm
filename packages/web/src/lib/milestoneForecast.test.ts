import { describe, it, expect } from 'vitest';
import type { MilestoneForecast } from '@/types';
import { milestoneForecastText } from './milestoneForecast';
import { makeMilestoneForecast, notComputedForecast } from '@/test/milestoneForecast';

const computed = (over: Partial<MilestoneForecast> = {}) => {
  const text = milestoneForecastText(makeMilestoneForecast(over));
  if (!text?.computed) throw new Error('expected a computed band');
  return text;
};

describe('milestoneForecastText', () => {
  it('names a velocity band as an estimate and never as percentiles', () => {
    const text = computed();
    expect(text).toMatchObject({
      tier: 'Medium',
      dates: 'est. Jul 1 – Jul 8 (velocity estimate)',
      asOf: 'as of Sprint 13, 3 days ago',
      stale: null,
    });
    expect(text.dates).not.toMatch(/P50|P80/);
  });

  it('names both percentiles for a simulated band', () => {
    expect(computed({ basis: 'monte_carlo' }).dates).toBe('P50 Jul 1 · P80 Jul 8');
  });

  it.each([
    ['finish_moved', 'Out of date: the plan has moved since'],
    ['aged', 'Out of date: more than one sprint old'],
  ])('says why a %s band is out of date', (stale_reason, words) => {
    expect(computed({ is_stale: true, stale_reason }).stale).toBe(words);
  });

  it.each([
    [0, 'as of Sprint 13, today'],
    [1, 'as of Sprint 13, 1 day ago'],
  ])('states an age of %i days', (age_days, words) => {
    expect(computed({ age_days }).asOf).toBe(words);
  });

  it.each([
    ['no_sprint_bound', 'no iteration is bound to it'],
    ['no_forecast_yet', 'no forecast has been made since its iteration was bound'],
    ['no_computed_finish', 'it had no computed finish date'],
    [
      'no_range',
      'too little history, no points left, or recent sprint results too low or too uneven to give a range',
    ],
    ['a_later_reason', 'no reason given'],
  ])('gives the reason %s in words', (reason, words) => {
    expect(milestoneForecastText(notComputedForecast(reason), 'iteration')).toEqual({
      computed: false,
      reason: words,
    });
  });

  it('is null when an older API sends no forecast', () => {
    expect(milestoneForecastText(undefined)).toBeNull();
  });
});
