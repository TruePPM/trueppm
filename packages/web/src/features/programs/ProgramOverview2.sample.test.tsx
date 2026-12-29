import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProgramOverview2 } from './ProgramOverview2';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get: mockGet } }));

const membersFetched = () => mockGet.mock.calls.some(([u]) => String(u).includes('/members'));

function mockApi(program: Record<string, unknown>, rollupData?: Record<string, unknown>) {
  mockGet.mockImplementation((url?: string) => {
    if (typeof url !== 'string') return Promise.resolve({ data: {} });
    if (url.includes('/members')) {
      return Promise.resolve({
        data: [
          { id: 'm1', role: 400, user_detail: { id: 7, username: 'olivia.owner', email: '' } },
          { id: 'm2', role: 200, user_detail: { id: 8, username: 'mark.member', email: '' } },
        ],
      });
    }
    if (url.includes('/rollup')) {
      return Promise.resolve({
        data: rollupData ?? {
          project_count: 0,
          program_health: 'on_track',
          kpis: {},
          projects: [],
        },
      });
    }
    return Promise.resolve({
      data: { id: 'p-1', name: 'Program One', code: '', color: null, ...program },
    });
  });
}

function renderV2() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ProgramOverview2 programId="p-1" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ProgramOverview2 sample banner (#5123)', () => {
  beforeEach(() => mockGet.mockReset());

  it('shows the neutral anchor-unknown notice to the owner without fetching members', async () => {
    mockApi({ is_sample: true, my_role: 400, sample_days_stale: null });
    renderV2();
    expect(await screen.findByText(/dates may be out of date/i)).toBeInTheDocument();
    expect(membersFetched()).toBe(false);
  });

  it('shows the same notice to a non-owner, naming the owner only', async () => {
    mockApi({ is_sample: true, my_role: 200, sample_days_stale: null });
    renderV2();
    expect(await screen.findByText(/dates may be out of date/i)).toBeInTheDocument();
    expect(await screen.findByText('olivia.owner')).toBeInTheDocument();
    expect(screen.queryByText('mark.member')).not.toBeInTheDocument();
  });

  it('shows the staleness notice for an anchored stale sample', async () => {
    mockApi({ is_sample: true, my_role: 400, sample_days_stale: 40 });
    renderV2();
    expect(await screen.findByText('40 days ago')).toBeInTheDocument();
  });

  it('renders no banner for a non-sample program', async () => {
    mockApi({ is_sample: false, my_role: 400 });
    renderV2();
    expect(await screen.findByTestId('program-overview2-empty')).toBeInTheDocument();
    expect(screen.queryByText(/dates may be out of date/i)).not.toBeInTheDocument();
  });
});

const rrow = (id: string, name: string) => ({
  id,
  name,
  accessible: false,
  schedule_health: null,
  p50: null,
  p80: null,
  forecast_as_of: null,
  commitment_date: null,
  p80_delta_vs_commitment_days: null,
  p80_delta_vs_commitment_reason: null,
  at_risk_count: 0,
  lead_name: null,
  latest_update: null,
});

function scopedRollup(inScope: number) {
  return {
    project_count: 3,
    program_health: 'on_track',
    kpis: {},
    projects: [rrow('a', 'Alpha'), rrow('b', 'Beta'), rrow('c', 'Gamma')],
    summary: {
      projects_in_scope_count: inScope,
      projects_on_track: 0,
      open_risk_count: 0,
      cross_project_link_count: 0,
    },
  };
}

describe('ProgramOverview2 summary scope (#4799)', () => {
  beforeEach(() => mockGet.mockReset());

  it('shows a not-computable line, never 0 of 0, when no listed project is in scope', async () => {
    mockApi({ is_sample: false, my_role: 400 }, scopedRollup(0));
    renderV2();
    expect(
      await screen.findByText(/not a member of any project in this program/i),
    ).toBeInTheDocument();
    expect(screen.queryByText('Open risks')).not.toBeInTheDocument();
    expect(screen.queryByText(/0 of 0/)).not.toBeInTheDocument();
  });

  it('says how many projects the counts leave out on a partial scope', async () => {
    mockApi({ is_sample: false, my_role: 400 }, scopedRollup(1));
    renderV2();
    expect(
      await screen.findByText('open or mitigating; 2 projects not counted'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/accepted dependencies between projects; 2 projects not counted/),
    ).toBeInTheDocument();
  });

  it('uses the singular when exactly one project is left out', async () => {
    mockApi({ is_sample: false, my_role: 400 }, scopedRollup(2));
    renderV2();
    expect(
      await screen.findByText('open or mitigating; 1 project not counted'),
    ).toBeInTheDocument();
  });
});

describe('ProgramOverview2 program cost (#5595)', () => {
  beforeEach(() => mockGet.mockReset());

  const withKpis = (kpis: Record<string, unknown>) => ({
    ...scopedRollup(3),
    kpis,
    as_of: '2026-11-20T09:12:00Z',
    definitions: {
      program_health: 'Server program health sentence.',
      cost_variance: 'Server cost variance sentence.',
      budget_utilization: 'Server utilization sentence.',
    },
  });

  it('shows both figures with definition, as-of and the rates note', async () => {
    mockApi(
      { is_sample: false, my_role: 400 },
      withKpis({
        cost_variance: { available: true, value: '-1200.00', unit: 'USD' },
        budget_utilization: { available: true, value: 0.42, unit: 'ratio' },
      }),
    );
    renderV2();
    const cost = await screen.findByTestId('program-overview2-cost');
    expect(cost).toHaveTextContent('-$1,200');
    expect(cost).toHaveTextContent('42%');
    expect(cost).toHaveTextContent('Priced at current rates, including past hours.');
    expect(screen.getByRole('button', { name: 'Cost variance' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Budget utilization' })).toBeInTheDocument();
    expect(cost).toHaveTextContent('as of');
  });

  it('shows the access note and no figure to a restricted caller', async () => {
    const restricted = { available: false, reason: 'cost_restricted' };
    mockApi(
      { is_sample: false, my_role: 400 },
      withKpis({ cost_variance: restricted, budget_utilization: restricted }),
    );
    renderV2();
    expect(await screen.findByTestId('program-cost-access')).toBeInTheDocument();
    expect(screen.queryByTestId('program-overview2-cost')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cost-rates-note')).not.toBeInTheDocument();
  });

  it('states why for both figures and no rates note when neither has a value', async () => {
    const entry = { available: false, reason: 'missing_rates', missing_rate_count: 1 };
    mockApi(
      { is_sample: false, my_role: 400 },
      withKpis({ cost_variance: entry, budget_utilization: entry }),
    );
    renderV2();
    const cost = await screen.findByTestId('program-overview2-cost');
    expect(cost).toHaveTextContent('Cost variance can’t be computed: 1 person has no cost rate.');
    expect(cost).toHaveTextContent(
      'Budget utilization can’t be computed: 1 person has no cost rate.',
    );
    expect(cost).not.toHaveTextContent(/\$0|0%/);
    expect(screen.queryByTestId('cost-rates-note')).not.toBeInTheDocument();
  });

  it('shows no cost section when neither KPI is enabled', async () => {
    mockApi({ is_sample: false, my_role: 400 }, withKpis({}));
    renderV2();
    await screen.findByTestId('program-overview2-tiles');
    expect(screen.queryByTestId('program-overview2-cost')).not.toBeInTheDocument();
  });
});
