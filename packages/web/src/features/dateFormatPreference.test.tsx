/**
 * Per-user date_format / timezone on rendered surfaces (#4394): calendar dates
 * follow the style and never print raw ISO; instants also follow the user's zone.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/api/client';
import { renderWithProviders } from '@/test/utils';
import { formatRelative } from '@/lib/formatRelative';
import { setActiveDateFormat } from '@/lib/formatUtcDate';
import { setActiveTimeZone } from '@/lib/formatUserDateTime';
import { ChartEmpty, SprintTrendCallout } from './reports/BurnChartChrome';
import { AllocationSpan } from './resource/AllocationSpan';
import { finishImpact } from './schedule/ChangesetSheet';
import { describeEntry } from './schedule/ChangesetIndicator';
import { ForecastHistorySection } from './schedule/ForecastHistorySection';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn() } }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    user: { timezone: 'America/Los_Angeles', date_format: 'eu' },
    isLoading: false,
  }),
}));

const RAW_ISO = /\d{4}-\d{2}-\d{2}/;
// 02:00 UTC on the 19th is still the 18th in Los Angeles.
const INSTANT = '2026-03-19T02:00:00Z';

beforeEach(() => setActiveDateFormat('eu'));
afterEach(() => {
  setActiveDateFormat('us');
  setActiveTimeZone(undefined);
});

describe('calendar dates follow date_format', () => {
  it('burn chart forecast close', () => {
    const { container } = render(
      <SprintTrendCallout trendAhead={2} metric="points" forecastDate="2026-04-18" />,
    );
    expect(container.textContent).toContain('18 Apr');
    expect(container.textContent).not.toMatch(RAW_ISO);
  });

  it('burn chart not-yet-started empty state', () => {
    const { container } = render(
      <ChartEmpty
        isSprintCtx
        sprint={{ start_date: '2999-04-18' } as never}
        iterationLabel="Sprint"
      />,
    );
    expect(container.textContent).toContain('18 Apr 2999');
    expect(container.textContent).not.toMatch(RAW_ISO);
  });

  it('allocation span tooltip and accessible name', () => {
    render(
      <AllocationSpan
        task={
          {
            id: 't1',
            name: 'Draft SOW',
            early_start: '2026-04-18',
            scheduled_start: null,
            early_finish: '2026-04-24',
            units: '1.00',
            status: 'IN_PROGRESS',
          } as never
        }
        variant="normal"
        leftFraction={0}
        widthFraction={0.5}
        containerWidth={600}
        onEdit={vi.fn()}
      />,
    );
    const btn = screen.getByRole('button');
    for (const text of [btn.title, btn.getAttribute('aria-label') ?? '']) {
      expect(text).toContain('18 Apr');
      expect(text).not.toMatch(RAW_ISO);
    }
  });

  it('changeset finish wording', () => {
    const entry = {
      kind: 'move',
      task_ids: ['t1'],
      task_names: ['Pour'],
      finish_before: '2026-04-18',
      finish_after: '2026-04-24',
    } as never;
    for (const text of [finishImpact(entry), describeEntry(entry)]) {
      expect(text).toContain('18 Apr → 24 Apr');
      expect(text).not.toMatch(RAW_ISO);
    }
  });
});

describe('instants follow the user zone', () => {
  it('forecast history run time', async () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vi.fn mock
    vi.mocked(apiClient.get).mockResolvedValue({
      data: {
        cap: 100,
        results: [
          {
            id: 'r1',
            taken_at: INSTANT,
            p50: '2026-08-25',
            p80: '2026-09-01',
            p95: '2026-09-15',
            cpm_finish: '2026-08-30',
            n_simulations: 1000,
            task_count: 12,
            delta: null,
            triggered_by_name: null,
          },
        ],
      },
    });
    const { container } = renderWithProviders(<ForecastHistorySection projectId="p1" />);
    await waitFor(() => expect(container.textContent).toContain('18 Mar'));
    expect(container.textContent).not.toContain('19 Mar');
  });

  it('formatRelative older than a week, without explicit prefs', () => {
    setActiveTimeZone('America/Los_Angeles');
    const text = formatRelative(new Date(INSTANT), Date.parse('2026-05-01T00:00:00Z'));
    expect(text).toBe('18 Mar');
  });
});
