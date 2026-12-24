import { describe, expect, it } from 'vitest';
import { outOfDateForecastIds } from './outOfDateForecasts';

describe('outOfDateForecastIds', () => {
  it('counts a project on both lists once', () => {
    expect(
      outOfDateForecastIds({
        projects_with_stale_forecast_ids: ['a', 'b'],
        projects_ignoring_external_links_ids: ['b', 'c'],
      }),
    ).toEqual(['a', 'b', 'c']);
  });

  it('is empty without a forecast, or from a server that sends neither list', () => {
    expect(outOfDateForecastIds(undefined)).toEqual([]);
    expect(outOfDateForecastIds({})).toEqual([]);
  });
});
