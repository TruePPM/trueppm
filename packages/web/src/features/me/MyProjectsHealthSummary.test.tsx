import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';

import { MyProjectsHealthSummary } from './MyProjectsHealthSummary';
import type { ProjectHealthRow } from '@/hooks/useProjectsHealthSummary';

const state = vi.hoisted(() => ({
  value: {
    data: undefined as ProjectHealthRow[] | undefined,
    isLoading: false,
    error: null as Error | null,
    refetch: vi.fn(),
  },
}));
vi.mock('@/hooks/useProjectsHealthSummary', () => ({
  useProjectsHealthSummary: () => state.value,
}));

function renderCard() {
  return render(
    <MemoryRouter>
      <MyProjectsHealthSummary />
    </MemoryRouter>,
  );
}

function row(
  over: Partial<ProjectHealthRow> & Pick<ProjectHealthRow, 'id' | 'name' | 'healthBand'>,
): ProjectHealthRow {
  // `healthBandSource` defaults to 'derived' — the common path, and the one where
  // the counts really do explain the band. A 'reported' default would make every
  // case below take the provenance branch (#3525).
  return { atRiskCount: 0, criticalCount: 0, healthBandSource: 'derived', ...over };
}

const late = (delta: number) => ({
  derivation: {
    basis: 'p80_vs_commitment' as const,
    p80: '2026-06-15',
    commitment_date: '2026-06-12',
    commitment_source: 'baseline' as const,
    delta,
    mc_run_id: null,
    as_of: null,
  },
});

describe('MyProjectsHealthSummary', () => {
  beforeEach(() => {
    state.value = { data: undefined, isLoading: false, error: null, refetch: vi.fn() };
  });

  it('renders nothing with fewer than 2 projects (nothing to triage)', () => {
    state.value.data = [row({ id: 'p1', name: 'Solo', healthBand: 'critical', criticalCount: 2 })];
    const { container } = renderCard();
    expect(container).toBeEmptyDOMElement();
  });

  it('shows band tallies (project counts) and drills to the worst project', () => {
    state.value.data = [
      row({
        id: 'p1',
        name: 'Apollo',
        healthBand: 'critical',
        criticalCount: 3,
        atRiskCount: 1,
        ...late(9),
      }),
      row({ id: 'p2', name: 'Gemini', healthBand: 'at_risk', atRiskCount: 2 }),
      row({ id: 'p3', name: 'Mercury', healthBand: 'on_track' }),
      row({ id: 'p4', name: 'Vostok', healthBand: 'on_track' }),
    ];
    renderCard();
    // Tallies: 1 critical, 1 at risk, 2 on track (project counts by band).
    expect(screen.getByText('critical')).toBeInTheDocument();
    expect(screen.getByText('at risk')).toBeInTheDocument();
    expect(screen.getByText('on track')).toBeInTheDocument();
    // Worst = the critical project with the most critical tasks.
    const link = screen.getByRole('link', { name: /Apollo/ });
    expect(link).toHaveAttribute('href', '/projects/p1/overview');
    expect(screen.getByText('P80 is 9 days late')).toBeInTheDocument();
  });

  it('singularizes the worst-project reason', () => {
    state.value.data = [
      row({ id: 'p1', name: 'Apollo', healthBand: 'at_risk', atRiskCount: 1, ...late(1) }),
      row({ id: 'p2', name: 'Gemini', healthBand: 'on_track' }),
    ];
    renderCard();
    expect(screen.getByText('P80 is 1 day late')).toBeInTheDocument();
  });

  it('breaks a tie on the delta it prints, not on task counts', () => {
    state.value.data = [
      row({ id: 'p1', name: 'Busy', healthBand: 'critical', criticalCount: 40, ...late(6) }),
      row({ id: 'p2', name: 'Latest', healthBand: 'critical', criticalCount: 1, ...late(30) }),
      row({ id: 'p3', name: 'Quiet', healthBand: 'on_track', ...late(-2) }),
    ];
    renderCard();
    expect(screen.getByRole('link', { name: /Latest/ })).toHaveTextContent('P80 is 30 days late');
    expect(screen.queryByRole('link', { name: /Busy/ })).not.toBeInTheDocument();
  });

  it('breaks an equal delta by name, as the program badge does', () => {
    state.value.data = [
      row({ id: 'p1', name: 'Zeta', healthBand: 'at_risk', atRiskCount: 9, ...late(3) }),
      row({ id: 'p2', name: 'Alpha', healthBand: 'at_risk', ...late(3) }),
    ];
    renderCard();
    expect(screen.getByRole('link', { name: /Alpha/ })).toBeInTheDocument();
  });

  it('shows a calm "All on track" instead of a chip when nothing needs attention', () => {
    state.value.data = [
      row({ id: 'p1', name: 'Apollo', healthBand: 'on_track' }),
      row({ id: 'p2', name: 'Gemini', healthBand: 'on_track' }),
    ];
    renderCard();
    expect(screen.getByText('All on track')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('does not call a project nobody can measure "on track"', () => {
    state.value.data = [
      row({ id: 'p1', name: 'Apollo', healthBand: 'on_track' }),
      row({ id: 'p2', name: 'Gemini', healthBand: 'not_computable' }),
    ];
    renderCard();
    expect(screen.queryByText('All on track')).not.toBeInTheDocument();
    expect(screen.getByText('not computable')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Gemini/ })).toHaveTextContent(
      'no commitment or forecast to measure',
    );
  });

  it('renders an inline error with retry on fetch failure', () => {
    state.value.error = new Error('down');
    renderCard();
    expect(screen.getByText(/Couldn't load project health/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Retry/i })).toBeInTheDocument();
  });
});

describe('MyProjectsHealthSummary — a reported band names the report (#3525)', () => {
  beforeEach(() => {
    state.value = { data: undefined, isLoading: false, error: null, refetch: vi.fn() };
  });

  it('does not print "0 critical tasks" under a PM-reported Critical', () => {
    // The sibling of the shell chip's defect, on the surface that reads the same
    // band from the same rule. The band is the server's and puts the PM's report
    // ahead of the counts, so building the drill-through line from the counts
    // alone rendered a red dot over "0 critical tasks" — a header contradicting
    // its own evidence (rule 403).
    state.value.data = [
      row({
        id: 'p1',
        name: 'Reported Critical',
        healthBand: 'critical',
        healthBandSource: 'reported',
        criticalCount: 0,
      }),
      row({ id: 'p2', name: 'Fine', healthBand: 'on_track' }),
    ];
    renderCard();

    expect(screen.queryByText(/0 critical tasks/)).not.toBeInTheDocument();
    expect(screen.getByText('reported by the project manager')).toBeInTheDocument();
  });

  it('gives the server delta when the band was derived', () => {
    // The control: without it the case above passes on a component that had
    // simply stopped explaining the band.
    state.value.data = [
      row({
        id: 'p1',
        name: 'Genuinely Critical',
        healthBand: 'critical',
        healthBandSource: 'derived',
        criticalCount: 3,
        ...late(9),
      }),
      row({ id: 'p2', name: 'Fine', healthBand: 'on_track' }),
    ];
    renderCard();

    expect(screen.getByText('P80 is 9 days late')).toBeInTheDocument();
  });

  it('names the report even when the band agrees with the counts', () => {
    // A comparison of band against counts concludes "derived" here and never
    // names the person. Only the server knows which branch ran.
    state.value.data = [
      row({
        id: 'p1',
        name: 'Reported And Critical',
        healthBand: 'critical',
        healthBandSource: 'reported',
        criticalCount: 4,
      }),
      row({ id: 'p2', name: 'Fine', healthBand: 'on_track' }),
    ];
    renderCard();

    expect(screen.getByText('reported by the project manager')).toBeInTheDocument();
    expect(screen.queryByText(/4 critical tasks/)).not.toBeInTheDocument();
  });
});
