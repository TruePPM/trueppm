import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ProgramResourcesPage } from './ProgramResourcesPage';
import type {
  ProgramContentionResponse,
  UseProgramResourceContentionResult,
} from '@/hooks/useProgramResourceContention';

const mockUseProgramId = vi.fn<() => string | null>(() => 'prog-1');
vi.mock('@/hooks/useProgramId', () => ({
  useProgramId: () => mockUseProgramId(),
}));

let mockResult: UseProgramResourceContentionResult;
vi.mock('@/hooks/useProgramResourceContention', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useProgramResourceContention')>();
  return { ...actual, useProgramResourceContention: () => mockResult };
});

function contended(): ProgramContentionResponse {
  return {
    program_id: 'prog-1',
    window_start: '2026-07-06',
    window_end: '2026-08-02',
    resource_count: 1,
    truncated: false,
    resources: [
      {
        id: 'r-janus',
        name: 'Janus',
        max_units: '1.00',
        tasks: [
          {
            assignment_id: 'a1',
            id: 't1',
            name: 'Remediate criticals',
            project_id: 'p-sec',
            project_name: 'Security',
            early_start: '2026-07-13',
            early_finish: '2026-07-21',
            scheduled_start: '2026-07-13',
            units: '1.00',
            status: 'IN_PROGRESS',
          },
          {
            assignment_id: 'a2',
            id: 't2',
            name: 'Evidence collection',
            project_id: 'p-soc',
            project_name: 'SOC2',
            early_start: '2026-07-13',
            early_finish: '2026-07-20',
            scheduled_start: '2026-07-13',
            units: '0.50',
            status: 'NOT_STARTED',
          },
        ],
      },
    ],
  };
}

beforeEach(() => {
  mockUseProgramId.mockReturnValue('prog-1');
  mockResult = { data: undefined, status: 'loading', error: null };
});

describe('ProgramResourcesPage (#1149)', () => {
  it('draws a non-human as a tile holding tasks, not a percent of a person', () => {
    const data = contended();
    data.resources[0] = { ...data.resources[0], resource_kind: 'machine', max_units: '3.00' };
    mockResult = { data, status: 'success', error: null };
    render(<ProgramResourcesPage />);
    expect(screen.getByText('3 tasks at once')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Machine' })).toBeInTheDocument();
    expect(screen.queryByText('300% capacity')).not.toBeInTheDocument();
  });

  it('renders a per-resource card with the cross-project breakdown and over-allocation flag', () => {
    mockResult = { data: contended(), status: 'success', error: null };
    render(<ProgramResourcesPage />);

    expect(screen.getByText('Janus')).toBeInTheDocument();
    expect(screen.getByText('100% capacity')).toBeInTheDocument();
    // Both source projects appear (the cross-project contention the view exists for).
    expect(screen.getByText('Security')).toBeInTheDocument();
    expect(screen.getByText('SOC2')).toBeInTheDocument();
    // Janus is 1.0 + 0.5 in the same window → over-allocated (real detection math).
    expect(screen.getByLabelText(/Over-allocated in W/)).toBeInTheDocument();
  });

  it('says it reads resource assignments only (#3882)', () => {
    mockResult = { data: contended(), status: 'success', error: null };
    render(<ProgramResourcesPage />);

    expect(
      screen.getByText(
        'Reads resource assignments only; work held only by an assignee is not shown. Bookings made on the Team tab are not counted here.',
      ),
    ).toBeInTheDocument();
  });

  it('shows the schedule-not-run state on 409', () => {
    mockResult = { data: undefined, status: 'schedule-not-run', error: null };
    render(<ProgramResourcesPage />);
    expect(screen.getByText(/has a computed schedule yet/)).toBeInTheDocument();
  });

  it('shows a permission notice when the caller is below Scheduler (403)', () => {
    mockResult = { data: undefined, status: 'forbidden', error: null };
    render(<ProgramResourcesPage />);
    // The success heading is still present, but no resource card renders.
    expect(screen.queryByText('Janus')).not.toBeInTheDocument();
    expect(screen.getByText('Resource contention')).toBeInTheDocument();
  });

  it('shows an empty state when no one is staffed across projects', () => {
    mockResult = {
      data: {
        program_id: 'prog-1',
        window_start: '2026-07-06',
        window_end: '2026-08-02',
        resource_count: 0,
        truncated: false,
        resources: [],
      },
      status: 'success',
      error: null,
    };
    render(<ProgramResourcesPage />);
    expect(screen.getByText(/No resource is assigned across/)).toBeInTheDocument();
  });

  it('renders the SPAN start (scheduled_start), not the narrowed early_start, for an in-progress task (#2677)', () => {
    // Remaining window (early_start) has narrowed to Jul 20 only; the real
    // span (scheduled_start) starts Jul 13 — the same span the "Remediate
    // criticals" task above renders, so the two dates the component would
    // otherwise render (narrowed vs. real) are visibly different.
    const data = contended();
    data.resources[0].tasks[0].early_start = '2026-07-20';
    data.resources[0].tasks[0].scheduled_start = '2026-07-13';
    mockResult = { data, status: 'success', error: null };
    render(<ProgramResourcesPage />);
    expect(screen.getByText(/Jul 13.*Jul 21/)).toBeInTheDocument();
  });
});

describe('ProgramResourcesPage — over-allocation mark (#1235)', () => {
  it('draws the glyph in the card header and on each contributing task', () => {
    mockResult = { data: contended(), status: 'success', error: null };
    render(<ProgramResourcesPage />);

    const header = screen.getByLabelText(/Over-allocated in W/);
    expect(within(header).getByTestId('overalloc-glyph')).toBeInTheDocument();

    const row = screen.getByText('Remediate criticals', { exact: false, selector: 'li > span' });
    expect(within(row).getByTestId('overalloc-glyph')).toBeInTheDocument();
    expect(within(row).getByText('contributes to over-allocation:')).toHaveClass('sr-only');
  });

  it('draws neither when the person is within capacity', () => {
    const data = contended();
    data.resources[0].max_units = '2.00';
    mockResult = { data, status: 'success', error: null };
    render(<ProgramResourcesPage />);

    expect(screen.queryByLabelText(/Over-allocated in W/)).toBeNull();
    const row = screen.getByText('Remediate criticals', { exact: false, selector: 'li > span' });
    expect(within(row).queryByTestId('overalloc-glyph')).toBeNull();
    expect(within(row).queryByText('contributes to over-allocation:')).toBeNull();
  });
});
