import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MonteCarloResult } from '@/types';
import { ForecastStamp } from './ContextHeader2';

/**
 * The context header's P80 stamp renders the SERVER's definition (ADR-1314, #4760).
 * It used to carry a sentence the web client wrote itself, which could describe the
 * number in words the server never used.
 */

const mc = vi.hoisted(() => ({ data: undefined as Partial<MonteCarloResult> | undefined }));
vi.mock('@/hooks/useMonteCarloResult', () => ({
  useMonteCarloResult: () => ({ data: mc.data, isLoading: false, error: null, refetch: vi.fn() }),
}));

const headline = vi.hoisted(() => ({
  kind: undefined as string | undefined,
  kindLoading: false,
  velocity: undefined as { p80_date: string | null; horizon_saturated: boolean | null } | undefined,
  velocityLoading: false,
  velocityEnabled: undefined as boolean | undefined,
}));
vi.mock('@/hooks/useSprints', () => ({
  useProjectForecast: () => ({
    data: headline.kind ? { headline_forecast_kind: headline.kind } : undefined,
    isLoading: headline.kindLoading,
  }),
  useSprintForecast: (_id: string, opts: { enabled: boolean }) => {
    headline.velocityEnabled = opts.enabled;
    return { data: headline.velocity, isLoading: headline.velocityLoading };
  },
}));

vi.mock('@/hooks/useIterationLabel', () => ({
  useIterationLabel: () => ({ lower: 'sprint', lowerPlural: 'sprints' }),
}));

const stamp = () => screen.getByTestId('shell2-forecast-stamp').textContent;

describe('ForecastStamp', () => {
  beforeEach(() => {
    mc.data = undefined;
    Object.assign(headline, {
      kind: undefined,
      kindLoading: false,
      velocity: undefined,
      velocityLoading: false,
    });
  });

  it('names the schedule forecast, and does not ask for the team one (#5134)', () => {
    mc.data = { p80: '2026-06-05' };
    headline.kind = 'cpm_monte_carlo';
    render(<ForecastStamp projectId="p1" />);
    expect(stamp()).toBe('Schedule:P80Jun 5');
    expect(headline.velocityEnabled).toBe(false);
  });

  it('leads with the team forecast when the server says so, and names it', () => {
    mc.data = { p80: '2026-06-05' };
    headline.kind = 'team_velocity';
    headline.velocity = { p80_date: '2026-07-10', horizon_saturated: false };
    const { rerender } = render(<ForecastStamp projectId="p1" />);
    expect(stamp()).toBe('Team forecast:P80Jul 10');
    headline.velocity = { p80_date: '2026-07-10', horizon_saturated: true };
    rerender(<ForecastStamp projectId="p1" />);
    expect(stamp()).toBe('Team forecast:P80Jul 10or later');
  });

  it('says how far the team date can be trusted, as the server reported it (#5134)', async () => {
    headline.kind = 'team_velocity';
    headline.velocity = { p80_date: '2026-07-10', horizon_saturated: false };
    const user = userEvent.setup();
    render(<ForecastStamp projectId="p1" />);

    await user.click(screen.getByRole('button', { name: /forecast horizon/i }));
    expect(screen.getByRole('dialog')).toHaveTextContent('no run reached the horizon');
  });

  it('keeps the schedule date, labeled as such, when there is no team date or no kind', () => {
    mc.data = { p80: '2026-06-05' };
    headline.kind = 'team_velocity';
    headline.velocity = { p80_date: null, horizon_saturated: null };
    const { rerender } = render(<ForecastStamp projectId="p1" />);
    expect(stamp()).toBe('Schedule:P80Jun 5');
    headline.kind = undefined;
    rerender(<ForecastStamp projectId="p1" />);
    expect(stamp()).toBe('Schedule:P80Jun 5');
  });

  it('states no date until it knows which forecast leads', () => {
    mc.data = { p80: '2026-06-05' };
    headline.kindLoading = true;
    const { container, rerender } = render(<ForecastStamp projectId="p1" />);
    expect(container).toBeEmptyDOMElement();
    Object.assign(headline, { kindLoading: false, kind: 'team_velocity', velocityLoading: true });
    rerender(<ForecastStamp projectId="p1" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the server definition as the P80 tooltip', async () => {
    mc.data = {
      p80: '2026-06-05',
      lastRunAt: '2026-06-01T00:00:00Z',
      definitions: { p80: 'Server-written P80 sentence.' },
    };
    const user = userEvent.setup();
    render(<ForecastStamp projectId="p1" />);

    await user.hover(screen.getByRole('button', { name: 'P80' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Server-written P80 sentence.');
  });

  it('renders a plain label, not an empty tooltip, when the payload has no definitions', () => {
    mc.data = { p80: '2026-06-05' };
    render(<ForecastStamp projectId="p1" />);

    expect(screen.queryByRole('button', { name: 'P80' })).not.toBeInTheDocument();
    expect(screen.getByText('P80')).toBeInTheDocument();
  });

  it('renders nothing when there is no forecast', () => {
    const { container } = render(<ForecastStamp projectId="p1" />);
    expect(container).toBeEmptyDOMElement();
  });
});
