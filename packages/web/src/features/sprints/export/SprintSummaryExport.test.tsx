import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SprintOutcome } from '@/hooks/useSprints';
import { SprintSummaryExport } from './SprintSummaryExport';
import { SprintSummaryPrintLayout } from './SprintSummaryPrintLayout';
import type { SprintSummaryData } from './sprintSummaryData';

const { burn } = vi.hoisted(() => ({
  burn: { isLoading: false, isError: false, showEmpty: false, points: [] as unknown[] },
}));
vi.mock('@/features/reports/useBurnChartData', () => ({ useBurnChartData: () => burn }));

const data: SprintSummaryData = {
  title: 'Sprint 7',
  window: 'Jun 1, 2026 – Jun 12, 2026',
  goal: '',
  cards: [],
  didntShipNote: 'Everything committed shipped.',
  didntShip: [],
  velocitySuppressed: true,
};

const outcome = {
  sprint_id: 's1',
  name: 'S',
  start_date: '2026-06-01',
  finish_date: '2026-06-12',
  commitment: {},
  didnt_ship: [],
  didnt_ship_summary: {},
  velocity: null,
} as unknown as SprintOutcome;

const button = () => screen.getByRole('button', { name: 'Export summary PDF' });

describe('SprintSummaryExport', () => {
  it('is disabled with a reason when the burndown request failed', () => {
    burn.isError = true;
    render(<SprintSummaryExport outcome={outcome} />);
    expect(button()).toBeDisabled();
    expect(button()).toHaveAttribute('title', "The burndown couldn't be loaded");
    burn.isError = false;
  });
});

describe('SprintSummaryPrintLayout', () => {
  it('draws the burndown, dates it with years and states the privacy verdict', () => {
    render(
      <SprintSummaryPrintLayout
        data={data}
        metric="tasks"
        generatedOn="Jun 13, 2026"
        burndown={[
          { date: '2026-06-01', remaining: 10, ideal: 10, completed: 0, scope: 10 },
          { date: '2026-06-02', remaining: 5, ideal: 5, completed: 5, scope: 10 },
          { date: '2026-06-03', remaining: null, ideal: 0, completed: null, scope: 10 },
        ]}
      />,
    );
    expect(screen.getByTestId('print-burndown-actual')).toHaveAttribute('points', '0,0 500,110');
    expect(screen.getByText(/Jun 1, 2026 to Jun 3, 2026/)).toBeInTheDocument();
    expect(screen.getByText(/Generated Jun 13, 2026/)).toBeInTheDocument();
    expect(screen.getByTestId('print-velocity-private')).toHaveTextContent(
      'Velocity is team-private',
    );
  });
});
