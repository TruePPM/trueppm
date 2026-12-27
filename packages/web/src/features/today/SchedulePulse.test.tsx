import { act, render as rtlRender, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SchedulePulse } from './SchedulePulse';
import { makeMilestoneForecast, notComputedForecast } from '@/test/milestoneForecast';

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: MemoryRouter });

const useProjectScheduleSummary = vi.fn();
const useActiveSprint = vi.fn();
const useScheduleTasks = vi.fn();
const useProject = vi.fn();
const registryGet = vi.fn(() => [] as unknown[]);

vi.mock('./useProjectScheduleSummary', () => ({
  useProjectScheduleSummary: () => useProjectScheduleSummary() as Record<string, unknown>,
}));
vi.mock('@/hooks/useSprints', () => ({
  useActiveSprint: () => useActiveSprint() as Record<string, unknown>,
}));
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => useScheduleTasks() as Record<string, unknown>,
}));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => useProject() as Record<string, unknown>,
}));
vi.mock('@/lib/widget-registry', () => ({
  registry: { get: () => registryGet() },
}));

const OVERVIEW = {
  schedule_health: 'at_risk',
  spi: 0.92,
  tasks_late_count: 2,
  critical_task_count: 5,
  total_tasks: 20,
  complete_tasks: 5,
  next_milestone: { id: 'm1', name: 'Beta', date: '2026-07-01', percent_complete: 40 },
};

const SPRINT = { id: 'sp-1', name: 'Sprint 14', goal: 'Checkout polish' };

function task(over: Record<string, unknown>) {
  return { id: 'task', sprintId: 'sp-1', status: 'NOT_STARTED', ...over };
}

describe('SchedulePulse', () => {
  beforeEach(() => {
    useProjectScheduleSummary.mockReturnValue({ data: OVERVIEW, isLoading: false, error: null });
    useActiveSprint.mockReturnValue({ sprint: SPRINT, isLoading: false });
    useScheduleTasks.mockReturnValue({ tasks: [], isLoading: false });
    // Default HYBRID — the superset — so the existing assertions (both halves) hold.
    useProject.mockReturnValue({ data: { effective_methodology: 'HYBRID' } });
    registryGet.mockReturnValue([]);
  });

  it('renders the schedule-health band with its label and SPI (color is never the only signal)', () => {
    render(<SchedulePulse projectId="p1" />);
    expect(screen.getByTestId('pulse-health')).toHaveTextContent('At risk');
    expect(screen.getByTestId('pulse-health')).toHaveTextContent('SPI 0.92');
  });

  // #4238 — the band states. The pill prints the SERVER's band (web rule 397); the
  // "On track beside late tasks" contradiction was fixed where the band and the late
  // count are computed, so this pins that the client neither re-derives nor recolors.
  describe('health band states (#4238)', () => {
    function withOverview(over: Record<string, unknown>) {
      useProjectScheduleSummary.mockReturnValue({
        data: { ...OVERVIEW, ...over },
        isLoading: false,
        error: null,
      });
      render(<SchedulePulse projectId="p1" />);
      return screen.getByTestId('pulse-health');
    }

    it('critical: red band with its word and ratio, late count tinted critical', () => {
      const pill = withOverview({ schedule_health: 'critical', spi: 0.75, tasks_late_count: 1 });
      expect(pill).toHaveTextContent('Critical');
      expect(pill).toHaveTextContent('SPI 0.75');
      expect(pill.className).toContain('text-semantic-critical');
      expect(screen.getByText('1').className).toContain('text-semantic-critical');
    });

    it('late tasks never recolor a server on_track band — the client does not re-derive it', () => {
      const pill = withOverview({ schedule_health: 'on_track', spi: 0.97, tasks_late_count: 1 });
      expect(pill).toHaveTextContent('On track');
      expect(pill.className).toContain('text-semantic-on-track');
    });

    it('unknown (nothing due yet, or a baseline with no dates): neutral band, no ratio', () => {
      const pill = withOverview({ schedule_health: 'unknown', spi: null, tasks_late_count: 0 });
      expect(pill).toHaveTextContent('Unknown');
      expect(pill).not.toHaveTextContent('SPI');
      expect(pill.className).toContain('text-neutral-text-secondary');
    });

    it('a numeric SPI prints as a two-decimal ratio beside the band word', () => {
      const pill = withOverview({ schedule_health: 'on_track', spi: 1, tasks_late_count: 0 });
      expect(pill).toHaveTextContent('SPI 1.00');
    });
  });

  it('renders schedule KPIs from the overview endpoint', () => {
    render(<SchedulePulse projectId="p1" />);
    // 5 / 20 complete → 25%
    expect(screen.getByText('25%')).toBeInTheDocument();
    expect(screen.getByText('Beta · 40%')).toBeInTheDocument();
  });

  describe('drill-throughs and milestone confidence (#1298)', () => {
    function withOverview(over: Record<string, unknown>) {
      useProjectScheduleSummary.mockReturnValue({
        data: { ...OVERVIEW, ...over },
        isLoading: false,
        error: null,
      });
      render(<SchedulePulse projectId="p1" />);
    }
    const withForecast = (forecast: unknown) =>
      withOverview({ next_milestone: { ...OVERVIEW.next_milestone, forecast } });

    it.each([
      ['Critical: 5. View critical tasks.', '/projects/p1/grid?critical=1&leaf=1'],
      ['Late: 2. View late tasks.', '/projects/p1/grid?due=overdue&leaf=1'],
      ['Schedule health: At risk, SPI 0.92. View the schedule.', '/projects/p1/schedule'],
      ['Next milestone: Beta · 40%. View the milestone.', '/projects/p1/tasks/m1'],
    ])('links "%s"', (name, href) => {
      render(<SchedulePulse projectId="p1" />);
      expect(screen.getByRole('link', { name })).toHaveAttribute('href', href);
    });

    it('leaves a zero count as plain text', () => {
      withOverview({ critical_task_count: 0, tasks_late_count: 0 });
      expect(screen.getAllByText('0')).toHaveLength(2);
      expect(screen.queryByRole('link', { name: /critical tasks|late tasks/ })).toBeNull();
    });

    it('AGILE renders no link, so none can open a hidden Schedule tab', () => {
      useProject.mockReturnValue({ data: { effective_methodology: 'AGILE' } });
      render(<SchedulePulse projectId="p1" />);
      expect(screen.queryByRole('link')).toBeNull();
    });

    it('shows the tier with both dates, the basis and the age, and defines it', () => {
      withForecast(makeMilestoneForecast());
      const chip = screen.getByTestId('pulse-milestone-confidence');
      expect(chip).toHaveTextContent(
        'Medium est. Jul 1 – Jul 8 (velocity estimate) · as of Sprint 13, 3 days ago',
      );
      expect(chip).not.toHaveTextContent('Out of date');
      const term = screen.getByRole('button', { name: 'Medium' });
      act(() => term.focus());
      expect(screen.getByRole('tooltip')).toHaveTextContent('not the probability');
    });

    it('says when the band is out of date', () => {
      withForecast(makeMilestoneForecast({ is_stale: true, stale_reason: 'finish_moved' }));
      expect(screen.getByTestId('pulse-milestone-confidence')).toHaveTextContent(
        'Out of date: the plan has moved since',
      );
    });

    it('gives the reason when no forecast was computed', () => {
      withForecast(notComputedForecast('no_forecast_yet'));
      expect(screen.getByTestId('pulse-milestone-confidence')).toHaveTextContent(
        'Not computed: no forecast has been made since its sprint was bound',
      );
    });

    it('uses the project’s own word for a sprint in the reason', () => {
      useProject.mockReturnValue({
        data: { effective_methodology: 'HYBRID', effective_iteration_label: 'Iteration' },
      });
      withForecast(notComputedForecast('no_forecast_yet'));
      expect(screen.getByTestId('pulse-milestone-confidence')).toHaveTextContent(
        'Not computed: no forecast has been made since its iteration was bound',
      );
    });

    it('omits the chip for an older API that sends no forecast', () => {
      render(<SchedulePulse projectId="p1" />);
      expect(screen.queryByTestId('pulse-milestone-confidence')).toBeNull();
    });
  });

  it('derives the active sprint percent from board tasks (board → schedule rollup)', () => {
    useScheduleTasks.mockReturnValue({
      tasks: [
        task({ id: 't1', status: 'COMPLETE' }),
        task({ id: 't2', status: 'IN_PROGRESS' }),
        task({ id: 't3', status: 'COMPLETE' }),
        task({ id: 't4', status: 'NOT_STARTED' }),
        task({ id: 'other', sprintId: 'sp-other', status: 'COMPLETE' }), // different sprint — excluded
      ],
      isLoading: false,
    });
    render(<SchedulePulse projectId="p1" />);
    const bar = screen.getByRole('progressbar');
    // 2 of 4 in-sprint tasks complete → 50%
    expect(bar).toHaveAttribute('aria-valuenow', '50');
    expect(screen.getByTestId('pulse-sprint')).toHaveTextContent('Sprint 14');
    expect(screen.getByTestId('pulse-sprint')).toHaveTextContent('2/4 done');
    // One progress slot (#3210): the percentage is in the bar's name, not drawn as a numeral.
    expect(bar).toHaveAttribute('aria-label', expect.stringContaining('50% complete'));
    expect(screen.getByTestId('pulse-sprint')).not.toHaveTextContent('50%');
  });

  it('sprint bar is a tab stop, shows its tooltip on keyboard focus, and does not duplicate its name via aria-describedby (#3210)', () => {
    useScheduleTasks.mockReturnValue({
      tasks: [task({ id: 't1', status: 'COMPLETE' }), task({ id: 't2', status: 'NOT_STARTED' })],
      isLoading: false,
    });
    render(<SchedulePulse projectId="p1" />);
    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAttribute('tabindex', '0');
    act(() => bar.focus());
    expect(screen.getByRole('tooltip', { hidden: true })).toHaveTextContent(
      '50% complete · 1 of 2 tasks',
    );
    expect(bar).not.toHaveAttribute('aria-describedby');
  });

  it('marks a 100% sprint with the completion outline, not color alone (#3210)', () => {
    useScheduleTasks.mockReturnValue({
      tasks: [task({ id: 't1', status: 'COMPLETE' }), task({ id: 't2', status: 'COMPLETE' })],
      isLoading: false,
    });
    render(<SchedulePulse projectId="p1" />);
    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '100');
    expect(bar).toHaveClass('outline');
  });

  it('a sprint with no committed tasks renders no progressbar (#3210)', () => {
    useScheduleTasks.mockReturnValue({ tasks: [], isLoading: false });
    render(<SchedulePulse projectId="p1" />);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByText('No committed tasks yet')).toBeInTheDocument();
  });

  it('shows a "No active sprint" state when none is active', () => {
    useActiveSprint.mockReturnValue({ sprint: null, isLoading: false, error: null });
    render(<SchedulePulse projectId="p1" />);
    expect(screen.getByTestId('pulse-no-sprint')).toHaveTextContent('No active sprint');
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('does not say "No active sprint" when the sprints read failed (#3517)', () => {
    useActiveSprint.mockReturnValue({ sprint: null, isLoading: false, error: new Error('x') });
    render(<SchedulePulse projectId="p1" />);
    expect(screen.getByTestId('pulse-sprint-error')).toBeInTheDocument();
    expect(screen.queryByTestId('pulse-no-sprint')).not.toBeInTheDocument();
  });

  it('does not say "No active sprint" while the sprints read is in flight (#3517)', () => {
    useActiveSprint.mockReturnValue({ sprint: null, isLoading: true, error: null });
    render(<SchedulePulse projectId="p1" />);
    expect(screen.getByTestId('pulse-sprint-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('pulse-no-sprint')).not.toBeInTheDocument();
  });

  it('renders a loading skeleton while the overview is loading', () => {
    useProjectScheduleSummary.mockReturnValue({ data: undefined, isLoading: true, error: null });
    render(<SchedulePulse projectId="p1" />);
    expect(screen.getByLabelText('Loading schedule status')).toBeInTheDocument();
    // getByLabelText passes on a role-less div; the role is what announces it (#4618).
    expect(screen.getByRole('status', { name: /loading/i })).toBeInTheDocument();
  });

  it('shows an inline error if the overview fails, without crashing the strip', () => {
    useProjectScheduleSummary.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('boom'),
    });
    render(<SchedulePulse projectId="p1" />);
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn't load schedule status/i);
    // The health band still renders (unknown) and the sprint chip is unaffected.
    expect(screen.getByTestId('pulse-health')).toHaveTextContent('Unknown');
  });

  it('renders nothing for the Enterprise gate slot in OSS (empty registry)', () => {
    registryGet.mockReturnValue([]);
    const { container } = render(<SchedulePulse projectId="p1" />);
    // No registered gate component — the strip has no enterprise card.
    expect(container.querySelector('[data-enterprise-gate]')).toBeNull();
  });

  // Methodology-aware halves (ADR-0107, issue 1338) — read from effective_methodology.
  describe('methodology-aware halves', () => {
    it('WATERFALL: keeps the schedule cluster, drops the sprint rollup', () => {
      useProject.mockReturnValue({ data: { effective_methodology: 'WATERFALL' } });
      render(<SchedulePulse projectId="p1" />);
      // Schedule signals stay — waterfall is plan-driven.
      expect(screen.getByTestId('pulse-health')).toBeInTheDocument();
      expect(screen.getByText('25%')).toBeInTheDocument();
      // No sprints on waterfall → the rollup half (and its empty state) is gone.
      expect(screen.queryByTestId('pulse-sprint')).not.toBeInTheDocument();
      expect(screen.queryByTestId('pulse-no-sprint')).not.toBeInTheDocument();
    });

    it('AGILE: drops the CPM/SPI cluster, keeps the sprint rollup', () => {
      useProject.mockReturnValue({ data: { effective_methodology: 'AGILE' } });
      useScheduleTasks.mockReturnValue({
        tasks: [task({ id: 't1', status: 'COMPLETE' }), task({ id: 't2', status: 'NOT_STARTED' })],
        isLoading: false,
      });
      render(<SchedulePulse projectId="p1" />);
      // The schedule-pulse cluster is off-vocabulary on agile → not rendered.
      expect(screen.queryByTestId('pulse-health')).not.toBeInTheDocument();
      expect(screen.queryByText('Complete')).not.toBeInTheDocument();
      expect(screen.queryByText('SPI 0.92')).not.toBeInTheDocument();
      // The sprint rollup is foregrounded and still derives its percent from the board.
      expect(screen.getByTestId('pulse-sprint')).toHaveTextContent('Sprint 14');
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    });

    it('AGILE: suppresses the schedule skeleton while the overview is loading', () => {
      useProject.mockReturnValue({ data: { effective_methodology: 'AGILE' } });
      useProjectScheduleSummary.mockReturnValue({ data: undefined, isLoading: true, error: null });
      render(<SchedulePulse projectId="p1" />);
      // The skeleton stands in for the (dropped) schedule cluster — don't flash it.
      expect(screen.queryByLabelText('Loading schedule status')).not.toBeInTheDocument();
      expect(screen.getByTestId('pulse-sprint')).toBeInTheDocument();
    });

    it('defaults to HYBRID (both halves) while the project is still loading', () => {
      useProject.mockReturnValue({ data: undefined });
      render(<SchedulePulse projectId="p1" />);
      expect(screen.getByTestId('pulse-health')).toBeInTheDocument();
      expect(screen.getByTestId('pulse-sprint')).toBeInTheDocument();
    });
  });
});
