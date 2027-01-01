import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FIRST_FORECAST_POLL_MS,
  FIRST_FORECAST_WAIT_MS,
  SeedForecastLine,
} from './SeedForecastLine';

const forecast = vi.hoisted(() => ({
  data: undefined as { p80: string | null } | undefined,
  refetch: vi.fn(),
}));
vi.mock('@/hooks/useMonteCarloResult', () => ({ useMonteCarloResult: () => forecast }));

const APPLIED = '2027-01-04T10:00:00Z';

describe('SeedForecastLine (#5650)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(APPLIED));
    forecast.data = undefined;
    forecast.refetch.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('says the forecast is being computed, asks for it, and then shows the P80', () => {
    const { rerender } = render(<SeedForecastLine projectId="p1" completedAt={APPLIED} />);
    expect(screen.getByRole('status')).toHaveTextContent('Computing the first forecast…');
    act(() => void vi.advanceTimersByTime(FIRST_FORECAST_POLL_MS * 2));
    expect(forecast.refetch).toHaveBeenCalledTimes(2);

    forecast.data = { p80: '2027-01-25' };
    rerender(<SeedForecastLine projectId="p1" completedAt={APPLIED} />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'First forecast: P80 finish Jan 25, 2027.',
    );
    act(() => void vi.advanceTimersByTime(FIRST_FORECAST_POLL_MS * 2));
    expect(forecast.refetch).toHaveBeenCalledTimes(2);
  });

  it('stops asking and says so when the forecast never arrives', () => {
    render(<SeedForecastLine projectId="p1" completedAt={APPLIED} />);
    act(() => void vi.advanceTimersByTime(FIRST_FORECAST_WAIT_MS));
    expect(screen.getByRole('status')).toHaveTextContent(/has not arrived.*Forecast page/);
    const asked = forecast.refetch.mock.calls.length;
    act(() => void vi.advanceTimersByTime(FIRST_FORECAST_POLL_MS * 3));
    expect(forecast.refetch).toHaveBeenCalledTimes(asked);
  });

  it('does not start the wait again on a page opened long after the apply', () => {
    vi.setSystemTime(new Date('2027-01-05T10:00:00Z'));
    render(<SeedForecastLine projectId="p1" completedAt={APPLIED} />);
    expect(screen.getByRole('status')).toHaveTextContent(/has not arrived/);
  });
});
