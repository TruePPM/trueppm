import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiBaselineDecision } from '@/hooks/useChangeset';
import { ROLE_ADMIN, ROLE_MEMBER } from '@/lib/roles';
import { ProjectBaselinesPage } from './ProjectBaselinesPage';

const state = vi.hoisted(() => ({
  role: 300 as number | null,
  lifecycle: 'active',
  trail: { data: undefined as unknown, isError: false, refetch: vi.fn() },
  current: { data: undefined as unknown, isError: false, refetch: vi.fn() },
}));

vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useBaselines', () => ({ useBaselines: () => ({ data: [] }) }));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: { id: 'p1', lifecycle: state.lifecycle, program: 'prog1' } }),
}));
vi.mock('@/hooks/useCurrentUserRole', () => ({ useCurrentUserRole: () => ({ role: state.role }) }));
vi.mock('@/hooks/useUserDateFormat', async () =>
  (await import('@/test/mockUserDateFormat')).userDateFormatModule(),
);
vi.mock('@/hooks/useChangeset', async (importActual) => ({
  ...(await importActual<typeof import('@/hooks/useChangeset')>()),
  useChangeset: () => state.current,
  useBaselineDecisions: () => state.trail,
}));

function row(over: Partial<ApiBaselineDecision>): ApiBaselineDecision {
  return {
    id: 'd1',
    kind: 'taken',
    from_baseline: 'b1',
    from_baseline_name: 'Baseline v1',
    from_baseline_finish: '2026-03-20',
    to_baseline: 'b2',
    to_baseline_name: 'Baseline v2',
    reason_code: 'external_delay',
    reason: 'Vendor slipped a week',
    note: '',
    commitment_moved: true,
    decision: 'pd1',
    decision_title: 'Move the handover',
    entry_ids: ['e1', 'e2'],
    finish_at_decision: '2026-03-27',
    actor_id: 1,
    actor_name: 'ana',
    created_at: '2026-03-22T10:00:00Z',
    ...over,
  };
}

const renderPage = () =>
  render(
    <MemoryRouter>
      <ProjectBaselinesPage />
    </MemoryRouter>,
  );

beforeEach(() => {
  state.role = ROLE_ADMIN;
  state.lifecycle = 'active';
  state.trail = { data: [], isError: false, refetch: vi.fn() };
  state.current = {
    data: {
      open_count: 0,
      active_baseline_name: 'Baseline v2',
      finish_baseline: '2026-03-27',
      finish_current: '2026-03-30',
      net_delta_days: 3,
      active_baseline_working_days: 31,
      active_baseline_hours_per_day: 8,
    },
    isError: false,
    refetch: vi.fn(),
  };
});

describe('ProjectBaselinesPage', () => {
  it('lists taken and kept entries with their reason, dates, changeset and decision link', () => {
    state.trail.data = [
      row({}),
      row({
        id: 'd0',
        kind: 'kept',
        to_baseline: null,
        to_baseline_name: null,
        reason_code: '',
        reason: '',
        note: 'Reporting the slip',
        commitment_moved: false,
        decision: null,
        decision_title: null,
        entry_ids: ['e1'],
      }),
    ];
    renderPage();
    const [taken, kept] = within(
      screen.getByRole('list', { name: 'Baseline change trail' }),
    ).getAllByText(/^ana (took|kept)/);
    expect(taken).toHaveTextContent('ana took Baseline v2');
    expect(kept).toHaveTextContent('ana kept Baseline v1');
    expect(screen.getByText('External or vendor delay')).toBeInTheDocument();
    expect(screen.getByText('Vendor slipped a week')).toBeInTheDocument();
    expect(screen.getAllByText('Finish Mar 20 → Mar 27')).toHaveLength(2);
    expect(screen.getByText('Commitment date moved to Mar 27')).toBeInTheDocument();
    expect(screen.getByText('2 changes in the changeset')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Decision: Move the handover' })).toHaveAttribute(
      'href',
      '/programs/prog1/decisions',
    );
    // The trail offers no edit, delete or approval on an entry.
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Rebaseline…']);
  });

  it('shows the active baseline, its variance in days and the calendar frozen with it', () => {
    renderPage();
    expect(screen.getByText('Baseline v2')).toBeInTheDocument();
    expect(screen.getByText('Mar 30 · +3 days')).toBeInTheDocument();
    expect(screen.getByText('Mon – Fri · 8h/day')).toBeInTheDocument();
  });

  it('is read-only for a Member, and says why an uncommitted plan has no trail', () => {
    state.role = ROLE_MEMBER;
    const { unmount } = renderPage();
    expect(screen.queryByRole('button', { name: 'Rebaseline…' })).not.toBeInTheDocument();
    unmount();
    state.role = ROLE_ADMIN;
    state.lifecycle = 'draft';
    renderPage();
    expect(screen.queryByRole('button', { name: 'Rebaseline…' })).not.toBeInTheDocument();
    expect(screen.getByText(/isn't committed/)).toBeInTheDocument();
  });

  it('discloses a withheld decision without naming it, and a failed load is not an empty trail', () => {
    state.trail.data = [row({ decision_title: null })];
    const { unmount } = renderPage();
    expect(screen.getByText(/Linked to a program decision/)).toBeInTheDocument();
    unmount();
    state.trail = { data: undefined, isError: true, refetch: vi.fn() };
    renderPage();
    expect(screen.getByText("Couldn't load the trail.")).toBeInTheDocument();
    expect(screen.queryByText('No changes recorded yet.')).not.toBeInTheDocument();
  });
});
