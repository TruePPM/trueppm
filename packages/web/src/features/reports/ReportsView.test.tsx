import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent } from '@testing-library/react';
import { renderWithProvidersAndRouter as render } from '@/test/utils';
import { ReportsView } from './ReportsView';

const useProjectIdMock = vi.hoisted(() => vi.fn());
const useSprintsMock = vi.hoisted(() => vi.fn());

vi.mock('@/hooks/useProjectId', () => ({ useProjectId: useProjectIdMock }));
vi.mock('@/hooks/useSprints', () => ({ useSprints: useSprintsMock }));
const useProjectMock = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useProject', () => ({ useProject: useProjectMock }));
vi.mock('@/features/project/BaselineDriftSummary', () => ({
  BaselineDriftSummary: () => <div data-testid="baseline-drift" />,
}));
vi.mock('@/hooks/useIterationLabel', () => ({
  useIterationLabel: () => ({ singular: 'Sprint', lower: 'sprint', plural: 'Sprints', lowerPlural: 'sprints' }),
}));
// The tab content is out of scope for the tablist keyboard test — stub the two
// heavy panels so the test isolates the tablist behavior (#2158).
vi.mock('./BurnChart', () => ({ BurnChart: () => <div data-testid="burn-chart" /> }));
vi.mock('@/features/decisions/DecisionsPanel', () => ({
  DecisionsPanel: () => <div data-testid="decisions-panel" />,
}));

const SPRINT = {
  id: 's1',
  name: 'Sprint 1',
  state: 'ACTIVE',
  start_date: '2026-04-01',
  finish_date: '2026-04-14',
};

beforeEach(() => {
  vi.clearAllMocks();
  useProjectIdMock.mockReturnValue('p1');
  useSprintsMock.mockReturnValue({ sprints: [SPRINT], isLoading: false, error: null });
  useProjectMock.mockReturnValue({ data: { effective_methodology: 'WATERFALL' } });
});

describe('ReportsView with no sprints (#3611)', () => {
  beforeEach(() => {
    useSprintsMock.mockReturnValue({ sprints: [], isLoading: false, error: null });
  });

  it('replaces the burn chart with the baseline drift summary', () => {
    render(<ReportsView />);
    expect(screen.queryByTestId('burn-chart')).not.toBeInTheDocument();
    expect(screen.getByTestId('baseline-drift')).toBeInTheDocument();
  });

  it('omits the drift summary on an AGILE project, which has no Schedule', () => {
    useProjectMock.mockReturnValue({ data: { effective_methodology: 'AGILE' } });
    render(<ReportsView />);
    expect(screen.getByText('No sprints yet')).toBeInTheDocument();
    expect(screen.queryByTestId('baseline-drift')).not.toBeInTheDocument();
  });
});

describe('ReportsView tablist', () => {
  it('roving tabindex: only the selected tab is tabbable (rule 167, #2158)', () => {
    render(<ReportsView />);
    const metrics = screen.getByRole('tab', { name: 'Metrics' });
    const decisions = screen.getByRole('tab', { name: 'Decisions' });
    expect(metrics).toHaveAttribute('aria-selected', 'true');
    expect(metrics).toHaveAttribute('tabindex', '0');
    expect(decisions).toHaveAttribute('tabindex', '-1');
  });

  it('arrow keys move focus across tabs WITHOUT activating them (rule 167, #2158)', () => {
    render(<ReportsView />);
    const metrics = screen.getByRole('tab', { name: 'Metrics' });
    const decisions = screen.getByRole('tab', { name: 'Decisions' });
    metrics.focus();
    // ArrowRight moves DOM focus to the Decisions tab — previously it was out of
    // the tab order and the Decisions report was keyboard-unreachable (WCAG 2.1.1).
    fireEvent.keyDown(metrics, { key: 'ArrowRight' });
    expect(decisions).toHaveFocus();
    // ...but focus movement alone must NOT switch the panel — Metrics stays selected.
    expect(metrics).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByTestId('burn-chart').length).toBeGreaterThan(0);
    // Activation (click / Enter / Space via the native button) switches the tab.
    fireEvent.click(decisions);
    expect(decisions).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('decisions-panel')).toBeInTheDocument();
  });

  it('Home/End move focus to the first/last tab (rule 167, #2158)', () => {
    render(<ReportsView />);
    const metrics = screen.getByRole('tab', { name: 'Metrics' });
    const decisions = screen.getByRole('tab', { name: 'Decisions' });
    metrics.focus();
    fireEvent.keyDown(metrics, { key: 'End' });
    expect(decisions).toHaveFocus();
    fireEvent.keyDown(decisions, { key: 'Home' });
    expect(metrics).toHaveFocus();
  });
});

describe('ReportsView project burn chart gate', () => {
  it('hides the project burn chart and says why when the project has no sprints', () => {
    useSprintsMock.mockReturnValue({ sprints: [], isLoading: false, error: null });
    render(<ReportsView />);
    expect(screen.queryByTestId('burn-chart')).not.toBeInTheDocument();
    expect(screen.getByText('No sprints yet')).toBeInTheDocument();
  });

  it('does not claim "no sprints" while the sprint list is still loading', () => {
    useSprintsMock.mockReturnValue({ sprints: [], isLoading: true, error: null });
    render(<ReportsView />);
    expect(screen.queryByText('No sprints yet')).not.toBeInTheDocument();
  });

  it('keeps the chart when the sprint list failed to load', () => {
    useSprintsMock.mockReturnValue({ sprints: [], isLoading: false, error: new Error('x') });
    render(<ReportsView />);
    expect(screen.getAllByTestId('burn-chart').length).toBeGreaterThan(0);
  });
});

describe('ReportsView ?tab= deep link (#1783)', () => {
  it('opens the Decisions log from ?tab=decisions', () => {
    render(<ReportsView />, { initialEntries: ['/projects/p1/reports?tab=decisions'] });
    expect(screen.getByTestId('decisions-panel')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Decisions' })).toHaveAttribute('aria-selected', 'true');
  });

  it('switches back to Metrics', () => {
    render(<ReportsView />, { initialEntries: ['/projects/p1/reports?tab=decisions'] });
    fireEvent.click(screen.getByRole('tab', { name: 'Metrics' }));
    expect(screen.queryByTestId('decisions-panel')).not.toBeInTheDocument();
  });
});
