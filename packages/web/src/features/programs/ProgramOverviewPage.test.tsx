import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ProgramOverviewPage,
  kpiDrillTarget,
  percentileRange,
  renderKpi,
  type ProgramForecastPercentiles,
} from './ProgramOverviewPage';
import { pinShellV1 } from '@/test/pinShellV1';

// Hoisted so the vi.mock factory can reference it without a value-level
// reference to apiClient.get (which the unbound-method lint rule rejects).
const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get: mockGet } }));

interface RollupShape {
  aggregation_policy: string;
  policy_available: boolean;
  policy_unavailable_reason?: string | null;
  project_count: number;
  program_health: string;
  program_health_reason?: string | null;
  kpis: Record<string, unknown>;
  summary?: Record<string, number | null>;
  critical_project?: { id: string; name: string; health: string } | null;
  next_milestone?: {
    id: string;
    name: string;
    date: string;
    project_id: string;
    project_name: string;
  } | null;
}

function rollup(overrides: Partial<RollupShape> = {}): RollupShape {
  return {
    aggregation_policy: 'worst',
    policy_available: true,
    project_count: 3,
    program_health: 'at_risk',
    kpis: {},
    ...overrides,
  };
}

// The page now fetches two endpoints: the rollup (GET …/rollup/) and the
// program detail for the identity header (GET …/programs/:id/, #963). Route the
// mocked apiClient.get by URL so both resolve. `rollupData` may be an Error to
// exercise the rollup failure path while the header still renders.
function mockApi(rollupData: RollupShape | Error, program: Record<string, unknown> = {}) {
  mockGet.mockImplementation((url: string) => {
    if (url.includes('/members')) {
      return Promise.resolve({
        data: [
          { id: 'm1', role: 400, user_detail: { id: 7, username: 'olivia.owner', email: '' } },
          { id: 'm2', role: 200, user_detail: { id: 8, username: 'mark.member', email: '' } },
        ],
      });
    }
    if (url.includes('/rollup')) {
      return rollupData instanceof Error
        ? Promise.reject(rollupData)
        : Promise.resolve({ data: rollupData });
    }
    return Promise.resolve({
      data: { id: 'p-1', name: 'Program One', code: '', color: null, ...program },
    });
  });
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/programs/p-1/overview']}>
        <Routes>
          <Route path="/programs/:programId/overview" element={<ProgramOverviewPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

pinShellV1();

describe('ProgramOverviewPage (#713)', () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it('renders the identity header with the program name and code (#963)', async () => {
    mockApi(rollup(), { name: 'Phoenix Rollout', code: 'PHX', color: '#7C3AED' });
    renderPage();
    // The NAME is the heading — the accent square is decorative (aria-hidden).
    expect(await screen.findByRole('heading', { name: 'Phoenix Rollout' })).toBeInTheDocument();
    // Code appears in the chip (and again as the decorative square label).
    expect(screen.getAllByText('PHX').length).toBeGreaterThanOrEqual(1);
  });

  it.each([
    [1, '1 cross-project link waits on a slipping task'],
    [2, '2 cross-project links wait on a slipping task'],
  ])('says how many cross-project links wait on a slipping task: %i (#676)', async (n, text) => {
    mockApi(rollup({ summary: { slipping_cross_project_link_count: n } }));
    renderPage();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it.each([0, null, undefined])(
    'is silent when the slipping-link count is %s (#676)',
    async (n) => {
      mockApi(rollup(n === undefined ? {} : { summary: { slipping_cross_project_link_count: n } }));
      renderPage();
      await screen.findByText('No KPIs are enabled for this rollup.');
      expect(screen.queryByText(/slipping task/)).not.toBeInTheDocument();
    },
  );

  it('offers a pin to a member and not to a reader without a role', async () => {
    mockApi(rollup(), { my_role: 100 });
    const { unmount } = renderPage();
    expect(await screen.findByRole('button', { name: 'Pin Program One' })).toBeInTheDocument();
    unmount();
    mockApi(rollup(), { my_role: null });
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Program One' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pin Program One' })).toBeNull();
  });

  it('admins see the empty state with exactly one configure link (#4506)', async () => {
    mockApi(rollup({ kpis: {}, project_count: 3 }), { my_role: 300 });
    renderPage();
    const status = await screen.findByRole('status');
    expect(within(status).getByText('No KPIs are enabled for this rollup.')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Configure rollup' })).toHaveLength(1);
    expect(screen.queryByText('Program health')).not.toBeInTheDocument();
  });

  it('non-admins see a neutral empty state with no configure link (#4506)', async () => {
    mockApi(rollup({ kpis: {}, project_count: 3 }), { my_role: 200 });
    renderPage();
    const status = await screen.findByRole('status');
    expect(within(status).getByText('No KPIs are enabled for this rollup.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Configure rollup' })).not.toBeInTheDocument();
  });

  it('states the lowest-health project and next milestone above the configure link (#4855)', async () => {
    mockApi(
      rollup({
        kpis: {},
        critical_project: { id: 'pr-2', name: 'Bravo', health: 'critical' },
        next_milestone: {
          id: 't-9',
          name: 'Design freeze',
          date: '2027-01-15',
          project_id: 'pr-1',
          project_name: 'Alpha',
        },
      }),
      { my_role: 300 },
    );
    renderPage();
    const status = await screen.findByRole('status');
    const facts = within(status).getByText('Lowest health').closest('dl') as HTMLElement;
    expect(facts).not.toBeNull();
    expect(within(facts).getByRole('link', { name: 'Bravo' })).toHaveAttribute(
      'href',
      '/projects/pr-2/overview',
    );
    expect(within(facts).getByText(/Critical/)).toBeInTheDocument();
    expect(within(facts).getByText('Design freeze')).toBeInTheDocument();
    expect(within(facts).getByText(/2027/)).toBeInTheDocument();
    expect(within(facts).getByRole('link', { name: 'Alpha' })).toHaveAttribute(
      'href',
      '/projects/pr-1',
    );
    // The facts come before the configure link in reading order.
    const link = within(status).getByRole('link', { name: 'Configure rollup' });
    expect(facts.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('states a null fact rather than hiding it, and drops an absent one (#4855)', async () => {
    mockApi(rollup({ kpis: {}, critical_project: null }), { my_role: 200 });
    renderPage();
    const status = await screen.findByRole('status');
    const facts = within(status).getByText('Lowest health').closest('dl') as HTMLElement;
    expect(within(facts).getByText('No health band yet on your projects')).toBeInTheDocument();
    // next_milestone absent (withheld): no row, no invented value.
    expect(within(facts).queryByText('Next milestone')).not.toBeInTheDocument();
  });

  it('carries no Enterprise upsell on the OSS program page (#4506)', async () => {
    mockApi(rollup({ kpis: { schedule_health: { available: true, value: 'on_track' } } }), {
      my_role: 300,
    });
    renderPage();
    await screen.findByRole('link', { name: 'Configure rollup' });
    expect(screen.queryByText(/Enterprise/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Cross-program/)).not.toBeInTheDocument();
  });

  it('renders the health hero with band and policy subtitle', async () => {
    mockApi(rollup({ program_health: 'critical' }));
    renderPage();
    expect(await screen.findByLabelText('Program health: Critical')).toBeInTheDocument();
    expect(screen.getByText('Worst-case across 3 projects')).toBeInTheDocument();
  });

  it('renders enabled KPI values (count, health band, variance)', async () => {
    mockApi(
      rollup({
        kpis: {
          schedule_health: { available: true, value: 'on_track' },
          critical_tasks: { available: true, value: 12 },
          baseline_variance: { available: true, value: 9, unit: 'calendar_days' },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('On track')).toBeInTheDocument();
    expect(screen.getByText('12')).toBeInTheDocument();
    expect(screen.getByText('+9d')).toBeInTheDocument();
  });

  it('shows a deferred KPI muted with its reason rather than hiding it', async () => {
    mockApi(
      rollup({
        kpis: {
          cost_variance: { available: false, reason: 'missing_rates', missing_rate_count: 3 },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('Cost variance')).toBeInTheDocument();
    // The reason names how much is missing (ADR-1324 §3), not a generic "no data".
    expect(screen.getByText('3 people have no rate')).toBeInTheDocument();
  });

  it('names the unscheduled projects when no project has an earned value (ADR-1447)', async () => {
    mockApi(
      rollup({
        kpis: {
          cost_variance: {
            available: false,
            reason: 'no_planned_duration',
            projects_without_planned_duration: 2,
          },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('Cost variance')).toBeInTheDocument();
    expect(screen.getByText('2 projects not yet scheduled')).toBeInTheDocument();
  });

  it('counts unscheduled projects left out of a computed cost variance (ADR-1447)', async () => {
    mockApi(
      rollup({
        kpis: {
          cost_variance: {
            available: true,
            value: '-1500.00',
            unit: 'USD',
            projects_without_planned_duration: 1,
          },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('Cost variance')).toBeInTheDocument();
    expect(screen.getByText('over budget · 1 project not yet scheduled')).toBeInTheDocument();
  });

  it('names projects without a budget, and hides cost from a non-manager', async () => {
    mockApi(
      rollup({
        kpis: {
          cost_variance: { available: false, reason: 'no_budget', projects_without_budget: 1 },
          budget_utilization: { available: false, reason: 'cost_restricted' },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('1 project has no budget')).toBeInTheDocument();
    expect(screen.getByText('Restricted to managers of every project')).toBeInTheDocument();
    expect(screen.getByTestId('program-cost-access')).toHaveTextContent(
      'ask the Project Admin of each project to make you a Project Manager on it',
    );
    expect(screen.queryByTestId('cost-rates-note')).not.toBeInTheDocument();
  });

  it('shows no access note when cost is merely uncomputable', async () => {
    mockApi(rollup({ kpis: { budget_utilization: { available: false, reason: 'no_budget' } } }));
    renderPage();
    expect(await screen.findByText('Budget utilization')).toBeInTheDocument();
    expect(screen.queryByTestId('program-cost-access')).not.toBeInTheDocument();
  });

  it('renders computed cost KPIs as money and a percentage', async () => {
    mockApi(
      rollup({
        kpis: {
          cost_variance: { available: true, value: '-1500.00', unit: 'USD' },
          budget_utilization: { available: true, value: 0.42, unit: 'ratio' },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('over budget')).toBeInTheDocument();
    expect(screen.getByText('42%')).toBeInTheDocument();
    expect(screen.getByText(/1,500/)).toBeInTheDocument();
    // Once for the block, not once per card (#5592).
    expect(screen.getByTestId('cost-rates-note')).toHaveTextContent(
      'Priced at current rates, including past hours.',
    );
  });

  it('renders the deferred-KPI reason as readable copy, not a sub-AA disabled token (rule 169, #3477)', async () => {
    mockApi(
      rollup({ kpis: { p80_completion: { available: false, reason: 'no_montecarlo_store' } } }),
    );
    renderPage();
    const reason = await screen.findByText('Needs a saved Monte Carlo run');
    expect(reason.className).toMatch(/text-neutral-text-secondary/);
    expect(reason.className).not.toMatch(/text-neutral-text-disabled/);
    // Wraps instead of clipping to "Needs a saved M…" (#3609).
    expect(reason.className).not.toMatch(/(^|\s)truncate(\s|$)/);
  });

  it('wraps KPI titles and uses four columns at lg, six at 2xl (#3609)', async () => {
    mockApi(rollup({ kpis: { critical_tasks: { available: true, value: 12 } } }));
    renderPage();
    await screen.findByText('12');
    const grid = screen.getByRole('region', { name: 'Program KPIs' })
      .firstElementChild as HTMLElement;
    expect(grid.className).toMatch(/lg:grid-cols-4/);
    expect(grid.className).toMatch(/2xl:grid-cols-6/);
    expect(grid.className).not.toMatch(/lg:grid-cols-6/);
    const card = screen.getByText('12').parentElement as HTMLElement;
    const title = card.firstElementChild as HTMLElement;
    expect(title.className).toMatch(/break-words/);
    expect(title.className).not.toMatch(/(^|\s)truncate(\s|$)/);
  });

  it('says why the program health is unknown (rule 119, #4779)', async () => {
    mockApi(rollup({ program_health: 'unknown', program_health_reason: 'no_planned_work' }));
    renderPage();
    expect(await screen.findByLabelText('Program health: Unknown')).toBeInTheDocument();
    expect(screen.getByText('No work planned yet')).toBeInTheDocument();
  });

  it('renders an available p80_completion as a date that says what it excludes (#4779)', async () => {
    mockApi(
      rollup({
        kpis: {
          p80_completion: {
            available: true,
            unit: 'date',
            value: '2027-05-01',
            as_of: '2026-11-04T09:12:00+00:00',
            driver_project_id: 'proj-1',
            projects_without_forecast: 2,
          },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('P80 completion')).toBeInTheDocument();
    // A formatted calendar date, not the raw ISO string.
    expect(screen.queryByText('2027-05-01')).not.toBeInTheDocument();
    expect(screen.getByText(/2027/)).toBeInTheDocument();
    expect(
      screen.getByText(
        'excludes 2 projects without a forecast · latest project P80, not a joint forecast',
      ),
    ).toBeInTheDocument();
  });

  it('says a p80_completion rests on stale forecasts it still counts (#2408)', async () => {
    mockApi(
      rollup({
        kpis: {
          p80_completion: {
            available: true,
            unit: 'date',
            value: '2027-05-01',
            projects_without_forecast: 1,
            projects_with_stale_forecast: 2,
            projects_with_stale_forecast_ids: ['proj-1', 'proj-2'],
          },
        },
      }),
    );
    renderPage();
    expect(
      await screen.findByText(
        'excludes 1 project without a forecast · 2 forecasts out of date · latest project P80, not a joint forecast',
      ),
    ).toBeInTheDocument();
  });

  it('says a complete p80_completion is the latest project P80, not a joint forecast (#2408)', async () => {
    mockApi(
      rollup({
        kpis: {
          p80_completion: {
            available: true,
            unit: 'date',
            value: '2027-05-01',
            projects_without_forecast: 0,
            projects_with_stale_forecast: 0,
          },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('latest project P80, not a joint forecast')).toBeInTheDocument();
  });

  it('says why a p80_completion with no forecast has no date (#4779)', async () => {
    mockApi(
      rollup({
        kpis: {
          p80_completion: {
            available: true,
            unit: 'date',
            value: null,
            reason: 'no_forecast',
            projects_without_forecast: 3,
          },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('No project has a forecast yet')).toBeInTheDocument();
  });

  it('renders the reason for a null count and for an unknown band (#4779)', async () => {
    mockApi(
      rollup({
        kpis: {
          schedule_health: { available: true, value: 'unknown', reason: 'no_planned_work' },
          baseline_variance: {
            available: true,
            value: null,
            unit: 'calendar_days',
            reason: 'no_baseline',
          },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('No work planned yet')).toBeInTheDocument();
    expect(screen.getByText('Needs an active baseline')).toBeInTheDocument();
  });

  it('renders a null variance as an em dash', async () => {
    mockApi(
      rollup({
        kpis: { schedule_variance: { available: true, value: null, unit: 'calendar_days' } },
      }),
    );
    renderPage();
    expect(await screen.findByText('Schedule variance')).toBeInTheDocument();
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('shows the empty state for a program with no projects', async () => {
    mockApi(rollup({ project_count: 0, program_health: 'unknown' }));
    renderPage();
    expect(await screen.findByText('No projects in this program yet.')).toBeInTheDocument();
  });

  it('notes the budget-weighting fallback when policy is unavailable', async () => {
    mockApi(rollup({ aggregation_policy: 'weighted_by_budget', policy_available: false }));
    renderPage();
    expect(
      await screen.findByText('Budget weighting is unavailable — showing the average instead.'),
    ).toBeInTheDocument();
  });

  it('keeps the fallback note generic when budget weighting is restricted (ADR-1324)', async () => {
    mockApi(
      rollup({
        aggregation_policy: 'weighted_by_budget',
        policy_available: false,
        policy_unavailable_reason: 'cost_restricted',
      }),
    );
    renderPage();
    expect(
      await screen.findByText('Budget weighting is unavailable — showing the average instead.'),
    ).toBeInTheDocument();
    // Must not say whether any project has a budget.
    expect(screen.queryByText(/needs a budget on every project/i)).not.toBeInTheDocument();
    // Weighting alone being restricted still says how to get access.
    expect(screen.getByTestId('program-cost-access')).toBeInTheDocument();
  });

  it('renders the shared retryable error state when the rollup request fails (#2176)', async () => {
    mockApi(new Error('boom'));
    renderPage();
    const alert = await screen.findByRole('status');
    expect(alert).toHaveTextContent("Couldn't load the program rollup.");
    expect(within(alert).getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  // --- KPI drill-through (#2155) -------------------------------------------

  it('makes actionable task-count and health KPI cards drill into the projects list', async () => {
    mockApi(
      rollup({
        kpis: {
          critical_tasks: { available: true, value: 5 },
          at_risk_tasks: { available: true, value: 3 },
          schedule_health: { available: true, value: 'at_risk' },
        },
      }),
    );
    renderPage();
    // at_risk_tasks maps 1:1 to the per-project annotation, so it sorts the list.
    expect(
      await screen.findByRole('link', { name: /At-risk tasks: 3\. View at-risk projects\./ }),
    ).toHaveAttribute('href', '/programs/p-1/projects?sort=at-risk');
    // critical_tasks has no per-project annotation, but critical ⊂ at-risk, so it
    // reuses the at-risk sort to surface contributing projects first.
    expect(
      screen.getByRole('link', { name: /Critical tasks: 5\. View contributing projects\./ }),
    ).toHaveAttribute('href', '/programs/p-1/projects?sort=at-risk');
    // A non-benign health band drills to the projects.
    expect(
      screen.getByRole('link', { name: /Schedule health: At risk\. View the projects\./ }),
    ).toHaveAttribute('href', '/programs/p-1/projects');
  });

  it('keeps real-zero and benign-health KPI cards static (rule 172)', async () => {
    mockApi(
      rollup({
        program_health: 'on_track',
        kpis: {
          critical_tasks: { available: true, value: 0 },
          schedule_health: { available: true, value: 'on_track' },
        },
      }),
    );
    renderPage();
    expect(await screen.findByText('Critical tasks')).toBeInTheDocument();
    // No zero-count or on-track card becomes a dead-end link.
    expect(screen.queryByRole('link', { name: /Critical tasks/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Schedule health/ })).not.toBeInTheDocument();
  });
});

describe('kpiDrillTarget (#2155)', () => {
  it('links at-risk tasks to the sorted list only when the count is positive', () => {
    expect(kpiDrillTarget('at_risk_tasks', { available: true, value: 4 }, 'pg')).toEqual({
      to: '/programs/pg/projects?sort=at-risk',
      toLabel: 'at-risk projects',
    });
    expect(kpiDrillTarget('at_risk_tasks', { available: true, value: 0 }, 'pg')).toBeUndefined();
  });

  it('links critical tasks to the at-risk-sorted list (critical ⊂ at-risk)', () => {
    expect(kpiDrillTarget('critical_tasks', { available: true, value: 2 }, 'pg')).toEqual({
      to: '/programs/pg/projects?sort=at-risk',
      toLabel: 'contributing projects',
    });
  });

  it('drills a health band only when it is at-risk or critical', () => {
    expect(kpiDrillTarget('schedule_health', { available: true, value: 'critical' }, 'pg')).toEqual(
      { to: '/programs/pg/projects', toLabel: 'the projects' },
    );
    expect(
      kpiDrillTarget('schedule_health', { available: true, value: 'on_track' }, 'pg'),
    ).toBeUndefined();
  });

  it('never drills a deferred KPI or an unrelated metric', () => {
    expect(
      kpiDrillTarget('critical_tasks', { available: false, reason: 'no_budget' }, 'pg'),
    ).toBeUndefined();
    expect(
      kpiDrillTarget('baseline_variance', { available: true, value: 9 }, 'pg'),
    ).toBeUndefined();
  });
});

describe('ProgramOverviewPage sample banner owner wiring (#3875)', () => {
  const membersFetched = () => mockGet.mock.calls.some(([u]) => String(u).includes('/members'));

  beforeEach(() => {
    mockGet.mockReset();
  });

  it('fetches members and shows the owner name only for a non-owner on a sample', async () => {
    mockApi(rollup(), { is_sample: true, my_role: 200, sample_days_stale: null });
    renderPage();
    expect(await screen.findByText('olivia.owner')).toBeInTheDocument();
    expect(screen.queryByText('mark.member')).not.toBeInTheDocument();
    expect(membersFetched()).toBe(true);
  });

  it('does not fetch members for the owner of a sample', async () => {
    mockApi(rollup(), { is_sample: true, my_role: 400, sample_days_stale: null });
    renderPage();
    expect(await screen.findByText(/dates may be out of date/i)).toBeInTheDocument();
    expect(membersFetched()).toBe(false);
  });

  it('does not fetch members for a non-sample program', async () => {
    mockApi(rollup(), { is_sample: false, my_role: 200 });
    renderPage();
    expect(await screen.findByText('Program One')).toBeInTheDocument();
    expect(membersFetched()).toBe(false);
  });
});

describe('the program P50 · P95 range on the v1 P80 card (#2408)', () => {
  const pct = (
    p50: string | null,
    p95: string | null,
    without: [number, number, number] = [0, 0, 0],
  ): ProgramForecastPercentiles => ({
    p50: {
      value: p50,
      driver_project_id: null,
      projects_without: without[0],
      projects_without_ids: [],
    },
    p80: {
      value: '2027-05-01',
      driver_project_id: null,
      projects_without: without[1],
      projects_without_ids: [],
    },
    p95: {
      value: p95,
      driver_project_id: null,
      projects_without: without[2],
      projects_without_ids: [],
    },
  });

  it('shows the range and says the percentiles are not a joint forecast', () => {
    const k = renderKpi('p80_completion', {
      available: true,
      unit: 'date',
      value: '2027-05-01',
      projects_without_forecast: 0,
      percentiles: pct('2027-03-20', '2027-07-12'),
    });
    expect(k.sub).toMatch(
      /^P50 .*2027 · P95 .*2027 · latest project percentiles, not a joint forecast$/,
    );
  });

  it('names a percentile that leaves out more projects than the P80, and a missing one', () => {
    const r = percentileRange(pct('2027-03-20', null, [1, 1, 2]));
    expect(r?.range).toMatch(/^P50 .*2027 · P95 not computed$/);
    expect(r?.gaps).toEqual(['P95 leaves out 1 more project']);
    const k = renderKpi('p80_completion', {
      available: true,
      unit: 'date',
      value: '2027-05-01',
      projects_without_forecast: 1,
      percentiles: pct('2027-03-20', null, [1, 1, 2]),
    });
    expect(k.sub).toMatch(
      / · excludes 1 project without a forecast · P95 leaves out 1 more project · latest project percentiles, not a joint forecast$/,
    );
  });

  it('is null from a server that does not send the range', () => {
    expect(percentileRange(undefined)).toBeNull();
  });
});

describe('the open risks card (#4246)', () => {
  it('states the unowned and overdue counts beside the total', () => {
    const k = renderKpi('open_risks', {
      available: true,
      value: 12,
      unowned_count: 3,
      overdue_count: 2,
    });
    expect(k).toMatchObject({
      label: 'Open risks',
      value: '12',
      sub: '3 unowned · 2 overdue',
      variant: 'at-risk',
    });
  });

  it('stays neutral when every open risk has an owner and none is overdue', () => {
    const k = renderKpi('open_risks', {
      available: true,
      value: 4,
      unowned_count: 0,
      overdue_count: 0,
    });
    expect(k.sub).toBe('0 unowned · 0 overdue');
    expect(k.variant).toBe('neutral');
  });

  it('reads as a plain zero with an explanation when the registers are empty', () => {
    const k = renderKpi('open_risks', {
      available: true,
      value: 0,
      unowned_count: 0,
      overdue_count: 0,
    });
    expect(k).toMatchObject({ value: '0', sub: 'no open or mitigating risks', variant: 'neutral' });
  });
});
