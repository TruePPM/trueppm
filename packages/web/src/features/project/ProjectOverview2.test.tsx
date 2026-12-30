import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFeatureFlag } from '@/lib/featureFlags';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import type { MonteCarloResult } from '@/types';
import {
  ProjectOverview2,
  commitmentChip,
  leadSpokenLabel,
  liveSnapshotRows,
  stalenessCaveat,
  type Overview2Data,
} from './ProjectOverview2';
import { ProjectOverviewPage } from './ProjectOverviewPage';
import { CURRENT_RATES, FORECAST_RATES } from './cost/RatesNote';
import { costGapText, leadCostGap } from './cost/CostGapLine';
import { budgetChip } from './cost/CostLead';
import type { ProjectCost } from './cost/useProjectCost';

const h = vi.hoisted(() => ({
  mc: { data: undefined, isLoading: false, error: null } as {
    data: Partial<MonteCarloResult> | undefined;
    isLoading: boolean;
    error: Error | null;
  },
  overview: undefined as unknown,
  history: undefined as unknown,
  tasks: [{ id: 't9', name: 'Pour foundation' }] as { id: string; name: string }[],
  taskOpts: [] as unknown[],
  bp: 'lg' as 'sm' | 'md' | 'lg',
  changelog: { results: [], next_cursor: null } as unknown,
  chain: undefined as unknown,
  cost: undefined as unknown,
  costError: null as Error | null,
  expenses: [] as unknown[],
  archived: false,
  urls: [] as string[],
  role: 300 as number | null,
  methodology: 'HYBRID' as string,
  demo: false,
  stats: undefined as Record<string, unknown> | undefined,
  project: {} as Record<string, unknown>,
  attention: [] as unknown[],
  imports: [] as unknown[],
  changeset: { open_count: 0, entries: [] } as Record<string, unknown>,
  posts: [] as string[],
  patches: [] as { url: string; body: unknown }[],
  onPost: undefined as undefined | (() => void),
  canRun: true,
  me: { workspace_role: 300 } as Record<string, unknown>,
}));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: h.me, isLoading: false }),
}));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: h.role }),
}));
vi.mock('@/hooks/useDemoMode', () => ({
  useDemoMode: () => ({ isDemoReadOnly: h.demo }),
}));
vi.mock('@/hooks/useShellStats', () => ({ useShellStats: () => ({ data: h.stats }) }));
// The list itself is BlockedRollupPanel's own test; here only its disclosure.
vi.mock('@/features/blocker/BlockedRollupPanel', () => ({
  BlockedRollupPanel: ({ projectId, listOnly }: { projectId: string; listOnly?: boolean }) => (
    <div data-testid="blocked-list">{`${projectId} ${listOnly ? 'list-only' : 'panel'}`}</div>
  ),
}));
vi.mock('@/hooks/useCanRunMonteCarlo', () => ({
  useCanRunMonteCarlo: () => h.canRun,
  MC_RUN_ROLE_NOTE: 'Only Schedulers and above can update the shared forecast.',
}));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({
    data: { effective_methodology: h.methodology, is_archived: h.archived, ...h.project },
  }),
}));
vi.mock('@/features/project/BaselineDriftSummary', () => ({
  BaselineDriftSummary: () => <div data-testid="baseline-drift-summary" />,
}));

vi.mock('@/hooks/useMonteCarloResult', () => ({
  useMonteCarloResult: () => ({ ...h.mc, refetch: vi.fn() }),
}));
vi.mock('@/hooks/useMonteCarloHistory', () => ({
  useMonteCarloHistory: () => ({ data: h.history }),
}));
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: (_id: string, opts: unknown) => {
    h.taskOpts.push(opts);
    return { tasks: h.tasks };
  },
}));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => h.bp }));
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (url: string) => {
      h.urls.push(url);
      if (url.endsWith('/cost/') && h.costError) return Promise.reject(h.costError);
      if (url.endsWith('/attention/')) return Promise.resolve({ data: { items: h.attention } });
      if (url.endsWith('/changeset/')) return Promise.resolve({ data: h.changeset });
      if (url.endsWith('/imports/')) {
        return Promise.resolve({
          data: { count: h.imports.length, next: null, previous: null, results: h.imports },
        });
      }
      return Promise.resolve({
        data: url.includes('/changelog/')
          ? h.changelog
          : url.endsWith('/expenses/')
            ? { count: h.expenses.length, next: null, previous: null, results: h.expenses }
            : url.endsWith('/cost/')
              ? h.cost
              : url.includes('/driving-chain/')
                ? h.chain
                : h.overview,
      });
    },
    patch: (url: string, body: unknown) => {
      h.patches.push({ url, body });
      return Promise.resolve({ data: {} });
    },
    post: (url: string) => {
      h.posts.push(url);
      h.onPost?.();
      return Promise.resolve({
        data: { baseline_name: 'Baseline v1', task_count: 12, assigned_resource_count: 3 },
      });
    },
  },
}));

const OVERVIEW: Overview2Data = {
  critical_task_count: 4,
  total_tasks: 12,
  complete_tasks: 3,
  open_risk_count: 5,
  high_risk_count: 2,
  next_milestone: { id: 'm1', name: 'Beta', date: '2026-12-01', percent_complete: 40 },
  as_of: '2026-11-20T09:12:00Z',
  definitions: { open_risk_count: 'Server risk sentence.' },
};

const MC: Partial<MonteCarloResult> = {
  p50: '2026-12-01',
  p80: '2026-12-07',
  p95: '2026-12-15',
  nSimulations: 5000,
  runs: 5000,
  lastRunAt: '2026-11-20T09:12:00Z',
  commitmentDate: '2026-12-05',
  p80DeltaVsCommitmentDays: 2,
  cpmFinish: '2026-11-28',
  confidenceCurve: [],
  forecastStaleness: 'current',
  definitions: { p80: 'Server P80 sentence.' },
};

/** Everyone rated. The amounts deliberately do not add up, so a client sum would show. */
const PRICED: ProjectCost = {
  currency: 'USD',
  as_of: '2026-11-20T09:12:00Z',
  budget: '394000.00',
  actual: '96100.50',
  actual_cost: '121000.75',
  expenses_to_date: '7300.25',
  cost_computable: true,
  missing_rate_count: 0,
  cost_people_count: 12,
  logged_hours: '1240.00',
  priced_hours: '1240.00',
  cost_variance: { available: true, value: '1500.00' },
  p50_cost: {
    available: true,
    value: '388000.00',
    as_of: '2026-11-20T09:12:00Z',
    n_simulations: 5000,
    stale: false,
  },
  p80_cost: {
    available: true,
    value: '412000.00',
    as_of: '2026-11-20T09:12:00Z',
    n_simulations: 5000,
    stale: false,
  },
  p80_cost_vs_budget: { available: true, value: '18250.00' },
  by_role: [
    {
      job_role: 'Engineer',
      people_count: 7,
      hours: '900.50',
      unpriced_hours: '0.00',
      cost: '81000.00',
    },
    { job_role: '', people_count: 5, hours: '339.50', unpriced_hours: '0.00', cost: '15100.50' },
  ],
  definitions: { cost_variance: 'Server cost sentence.', p80_cost: 'Server P80 cost sentence.' },
};

const NO_FIGURE = { available: false, reason: 'missing_rates' };
const NO_RUN = { as_of: null, n_simulations: null, stale: false };

/** 9 of 12 people have no rate, so the server computes nothing. */
const COST: ProjectCost = {
  ...PRICED,
  cost_computable: false,
  missing_rate_count: 9,
  priced_hours: '310.00',
  cost_variance: NO_FIGURE,
  p50_cost: { ...NO_FIGURE, ...NO_RUN },
  p80_cost: { ...NO_FIGURE, ...NO_RUN },
  p80_cost_vs_budget: NO_FIGURE,
};

beforeEach(() => {
  h.cost = COST;
  h.costError = null;
  h.expenses = [];
  h.archived = false;
  h.urls = [];
  h.role = 300;
  h.methodology = 'HYBRID';
  h.demo = false;
  h.stats = undefined;
  h.project = {};
  h.attention = [];
  h.imports = [];
  h.changeset = { open_count: 0, entries: [] };
  h.posts = [];
  h.patches = [];
  h.onPost = undefined;
  h.canRun = true;
});

function LocationProbe() {
  return <output data-testid="search">{useLocation().search}</output>;
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ProjectOverview2 projectId="p1" />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('commitmentChip', () => {
  it('words and signs the server delta, and is absent when the server has none', () => {
    expect(commitmentChip(2)).toEqual({ tone: 'risk', label: '+2d past commitment' });
    expect(commitmentChip(-3)).toEqual({ tone: 'ok', label: '3d ahead of commitment' });
    expect(commitmentChip(0)?.label).toBe('on commitment');
    expect(commitmentChip(null)).toBeNull();
  });
});

describe('ProjectOverview2', () => {
  beforeEach(() => {
    h.mc = { data: MC, isLoading: false, error: null };
    h.overview = OVERVIEW;
    h.history = undefined;
    h.tasks = [{ id: 't9', name: 'Pour foundation' }];
    h.taskOpts = [];
    h.bp = 'lg';
  });

  it('renders one lead figure with the server definition and a spoken label', async () => {
    renderPage();
    const fig = await screen.findByTestId('overview2-lead-figure');
    expect(fig.querySelector('.sr-only')?.textContent).toMatch(
      /^Forecast finish P80, .*December.*7.*, as of /,
    );
    expect(screen.getAllByTestId('overview2-lead-figure')).toHaveLength(1);
    expect(fig.className).toContain('text-[44px]');
    await screen.findByTestId('overview2-tiles');
    for (const t of screen.getAllByTestId('overview2-tile')) {
      expect(t.innerHTML).not.toContain('text-[44px]');
      expect(t.innerHTML).toContain('text-[20px]');
    }
    expect(screen.queryByTestId('overview2-staleness')).not.toBeInTheDocument();
    expect(screen.getByTestId('overview2-commitment-chip')).toHaveTextContent(
      '+2d past commitment',
    );
    expect(screen.getByTestId('overview2-lead-footer')).toHaveTextContent('5,000 runs');
    await userEvent.setup().hover(screen.getByRole('button', { name: 'Forecast finish · P80' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Server P80 sentence.');
  });

  it('states the server overdue and blocked counts on landing (#5512)', async () => {
    h.overview = { ...OVERVIEW, tasks_late_count: 2 };
    h.stats = { blockedCount: 1 };
    renderPage();
    await screen.findByTestId('overview2-tiles');
    const list = screen.getByRole('list', { name: 'Needs attention' });
    expect(within(list).getByText('2 overdue tasks')).toBeInTheDocument();
    expect(within(list).getByText('1 blocked task')).toBeInTheDocument();
    // Overdue links to the Grid rows the count counted. The Grid has no filter that
    // matches the blocked count, so that one opens the list here instead.
    expect(within(list).getByRole('link', { name: 'View overdue tasks' })).toHaveAttribute(
      'href',
      '/projects/p1/grid?due=overdue&leaf=1',
    );
    expect(within(list).getAllByRole('link')).toHaveLength(1);
    const view = within(list).getByRole('button', { name: 'View blocked task' });
    expect(view).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('blocked-list')).not.toBeInTheDocument();
    fireEvent.click(view);
    expect(view).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('blocked-list')).toHaveTextContent('p1 list-only');
    fireEvent.click(view);
    expect(screen.queryByTestId('blocked-list')).not.toBeInTheDocument();
  });

  it('states a zero as a value, and leaves out a count that has not arrived', async () => {
    h.overview = { ...OVERVIEW, tasks_late_count: 0 };
    renderPage();
    await screen.findByTestId('overview2-tiles');
    const list = screen.getByRole('list', { name: 'Needs attention' });
    expect(within(list).getByText('0 overdue tasks')).toBeInTheDocument();
    expect(within(list).queryByRole('link')).not.toBeInTheDocument();
    expect(within(list).queryByRole('button')).not.toBeInTheDocument();
    // No status summary yet: no "0 blocked" claim.
    expect(within(list).queryByText(/blocked/)).not.toBeInTheDocument();
  });

  it('keeps the added-time card on the read-only demo only (#5326)', async () => {
    h.demo = true;
    const { unmount } = renderPage();
    await screen.findByTestId('overview2-lead-figure');
    expect(screen.getByRole('region', { name: /added time/i })).toBeInTheDocument();
    unmount();
    h.demo = false;
    renderPage();
    await screen.findByTestId('overview2-lead-figure');
    expect(screen.queryByRole('region', { name: /added time/i })).not.toBeInTheDocument();
  });

  it('wires the server definition into a tile and leaves unserved ones plain', async () => {
    renderPage();
    await screen.findByTestId('overview2-tiles');
    expect(screen.getByRole('button', { name: 'Open risks' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Critical tasks' })).not.toBeInTheDocument();
    expect(screen.getByText('Critical tasks')).toBeInTheDocument();
  });

  it('states missing cost as one not-computable line in the lead card, not a tile', async () => {
    renderPage();
    const line = await screen.findByTestId('not-computable');
    expect(line).toHaveTextContent('Cost can’t be computed');
    expect(screen.getByTestId('overview2-lead')).toContainElement(line);
    expect(
      screen.getAllByTestId('overview2-tile').every((t) => !t.textContent?.includes('Cost')),
    ).toBe(true);
  });

  it('omits the risks tile when the server did not serve a count', async () => {
    h.overview = { ...OVERVIEW, open_risk_count: undefined };
    renderPage();
    await screen.findByTestId('overview2-tiles');
    expect(screen.queryByText('Open risks')).not.toBeInTheDocument();
  });

  it('shows the empty state when there is no forecast', async () => {
    h.mc = { data: undefined, isLoading: false, error: null };
    renderPage();
    expect(await screen.findByTestId('overview2-empty')).toHaveTextContent('No forecast yet');
  });

  it('shows the forecast error line and keeps the tiles', async () => {
    h.mc = { data: undefined, isLoading: false, error: new Error('x') };
    renderPage();
    expect(await screen.findByText(/Forecast didn’t finish/)).toBeInTheDocument();
    expect(await screen.findByTestId('overview2-tiles')).toBeInTheDocument();
  });

  it('shows a skeleton while loading', () => {
    h.mc = { data: undefined, isLoading: true, error: null };
    renderPage();
    expect(screen.getByTestId('overview2-skeleton')).toBeInTheDocument();
  });

  it.each([
    ['aged', 'Stale — rerun for updated forecast'],
    ['projectChanged', 'Edited since this run'],
  ] as const)('caveats the lead figure with a word and glyph when %s', async (state, text) => {
    h.mc = { data: { ...MC, forecastStaleness: state }, isLoading: false, error: null };
    renderPage();
    expect(await screen.findByTestId('overview2-staleness')).toHaveTextContent(`◆ ${text}`);
  });

  it('makes no staleness claim for unknown, and flags a velocity-clamped lower bound', () => {
    expect(stalenessCaveat({ forecastStaleness: 'unknown' })).toEqual([]);
    expect(
      stalenessCaveat({ forecastStaleness: 'current', velocitySaturatedRuns: 3 }),
    ).toHaveLength(1);
  });

  it('names the top sensitivity driver from the task list in the Why link', async () => {
    h.mc = {
      data: { ...MC, sensitivity: [{ taskId: 't9', index: 0.8 }] },
      isLoading: false,
      error: null,
    };
    renderPage();
    expect(await screen.findByTestId('overview2-driver')).toHaveTextContent('Pour foundation');
  });

  it('says where the P80 moved from only when the prior run differs', async () => {
    h.history = [
      { takenAt: '2026-11-20T09:12:00Z', p80: '2026-12-07' },
      { takenAt: '2026-11-13T09:12:00Z', p80: '2026-12-01' },
    ];
    renderPage();
    expect(await screen.findByTestId('overview2-moved')).toHaveTextContent(
      /moved from .*Dec.* 1.* on .*Nov/,
    );
  });

  it('omits the moved line when the prior P80 is the same', async () => {
    h.history = [
      { takenAt: '2026-11-20T09:12:00Z', p80: '2026-12-07' },
      { takenAt: '2026-11-13T09:12:00Z', p80: '2026-12-07' },
    ];
    renderPage();
    await screen.findByTestId('overview2-lead-footer');
    expect(screen.queryByTestId('overview2-moved')).not.toBeInTheDocument();
  });
});

describe('#5104 / #5103 additions', () => {
  it("the lead figure's spoken label carries the staleness caveat", () => {
    expect(leadSpokenLabel('December 7, 2026', '9:12 AM', [])).toBe(
      'Forecast finish P80, December 7, 2026, as of 9:12 AM',
    );
    expect(leadSpokenLabel('December 7, 2026', null, ['Edited since this run'])).toBe(
      'Forecast finish P80, December 7, 2026. Edited since this run',
    );
  });

  it("the composer's live rows say why a figure is missing rather than inventing one", () => {
    const rows = liveSnapshotRows(undefined);
    expect(rows.map((r) => r.value)).toEqual([null, null, null]);
    expect(rows[0].notComputable).toBe('no forecast has run');
  });
});

describe('#5104 driver lookup and phone layout', () => {
  beforeEach(() => {
    h.mc = { data: MC, isLoading: false, error: null };
    h.overview = OVERVIEW;
    h.history = undefined;
    h.tasks = [{ id: 't9', name: 'Pour foundation' }];
    h.taskOpts = [];
    h.bp = 'lg';
  });

  it('does not enable the task lookup when there is no sensitivity driver', async () => {
    renderPage();
    await screen.findByTestId('overview2-lead');
    expect(h.taskOpts.length).toBeGreaterThan(0);
    expect(h.taskOpts.every((o) => (o as { enabled: boolean }).enabled === false)).toBe(true);
    expect(screen.queryByTestId('overview2-driver')).not.toBeInTheDocument();
  });

  it('enables the task lookup only once a top driver exists', async () => {
    h.mc = {
      data: { ...MC, sensitivity: [{ taskId: 't9', index: 0.8 }] },
      isLoading: false,
      error: null,
    };
    renderPage();
    await screen.findByTestId('overview2-lead');
    expect(h.taskOpts.some((o) => (o as { enabled: boolean }).enabled)).toBe(true);
  });

  it('omits the driver line when the top driver is not in the task list', async () => {
    h.tasks = [{ id: 'other', name: 'Elsewhere' }];
    h.mc = {
      data: { ...MC, sensitivity: [{ taskId: 't9', index: 0.8 }] },
      isLoading: false,
      error: null,
    };
    renderPage();
    const link = await screen.findByRole('link', { name: /Why this date\?/ });
    expect(link).not.toHaveTextContent('Biggest driver');
    expect(screen.queryByTestId('overview2-driver')).not.toBeInTheDocument();
  });

  it('words the velocity-limit caveat as a lower bound, and speaks it', async () => {
    h.mc = {
      data: { ...MC, velocitySaturatedRuns: 4 },
      isLoading: false,
      error: null,
    };
    renderPage();
    expect(await screen.findByTestId('overview2-staleness')).toHaveTextContent(
      '◆ Lower bound — some runs hit the velocity limit',
    );
    expect(
      screen.getByTestId('overview2-lead-figure').querySelector('.sr-only')?.textContent,
    ).toMatch(/Lower bound — some runs hit the velocity limit$/);
  });

  it('lays the lead card out for a phone: three-up peers, 44px Why link, inline cost line', async () => {
    h.bp = 'sm';
    renderPage();
    const lead = await screen.findByTestId('overview2-lead');
    expect(lead).toHaveAttribute('data-layout', 'phone');
    expect(screen.getByTestId('overview2-peers')).toHaveClass('grid-cols-3');
    expect(screen.getByRole('link', { name: /Why this date\?/ })).toHaveClass('min-h-[44px]');
    expect(screen.getByTestId('overview2-tiles')).toHaveClass('grid-cols-2');
    const line = await screen.findByTestId('not-computable');
    // Under the date and above its peers.
    expect(line.compareDocumentPosition(screen.getByTestId('overview2-lead-figure'))).toBe(
      Node.DOCUMENT_POSITION_PRECEDING,
    );
    expect(line.compareDocumentPosition(screen.getByTestId('overview2-peers'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('keeps the driver inside one child of the flex link, and sets the three peer dates alike', async () => {
    h.bp = 'sm';
    h.mc = {
      data: { ...MC, sensitivity: [{ taskId: 't9', index: 0.8 }] },
      isLoading: false,
      error: null,
    };
    renderPage();
    const link = await screen.findByRole('link', { name: /Why this date\?/ });
    // jsdom has no flex layout: the structure is what keeps the space (the screenshot shows it).
    expect(link.childNodes).toHaveLength(1);
    expect(link.firstChild?.textContent).toBe('Why this date? Biggest driver: Pour foundation');
    const dates = screen.getAllByTestId('overview2-peer-date');
    expect(dates).toHaveLength(3);
    for (const date of dates) expect(date).toHaveClass('text-xs', 'font-mono', 'tabular-nums');
  });

  it('keeps the wide layout above the phone breakpoint', async () => {
    renderPage();
    expect(await screen.findByTestId('overview2-lead')).toHaveAttribute('data-layout', 'wide');
    expect(screen.getByTestId('overview2-peers')).not.toHaveClass('grid-cols-3');
  });
});

const SENS = [{ taskId: 't9' }] as unknown as MonteCarloResult['sensitivity'];

const CHAIN = {
  schema_version: 1,
  project_id: 'p1',
  task_id: 't9',
  computable: true,
  reason: null,
  project_finish: '2026-12-07',
  depth: 25,
  node_cap: 200,
  truncated: false,
  truncated_reason: null,
  total_links: 2,
  omitted_non_driving_count: 0,
  near_critical_threshold: { value: 5, unit: 'working_days', source: 'default' },
  calendar_id: null,
  _provenance: { computed_at: '2026-11-20T09:12:00Z' },
  nodes: [
    {
      task_id: 'fin',
      name: 'Handover',
      status: 'not_started',
      direction: 'downstream',
      hops: 1,
      early_start: null,
      early_finish: '2026-12-07',
      total_float: { value: 0, unit: 'working_days' },
      band: 'critical',
      is_critical: true,
      is_project_finish: true,
      sprint: null,
    },
    {
      task_id: 't9',
      name: 'Pour foundation',
      status: 'in_progress',
      direction: 'self',
      hops: 0,
      early_start: null,
      early_finish: '2026-11-30',
      total_float: { value: 0, unit: 'working_days' },
      band: 'critical',
      is_critical: true,
      is_project_finish: false,
      sprint: null,
    },
    {
      task_id: 'up',
      name: 'Permits',
      status: 'complete',
      direction: 'upstream',
      hops: 1,
      early_start: null,
      early_finish: '2026-11-10',
      total_float: { value: 0, unit: 'working_days' },
      band: 'complete',
      is_critical: false,
      is_project_finish: false,
      sprint: null,
    },
  ],
  edges: [],
};

describe('ProjectOverview2 — #5103 facts', () => {
  beforeEach(() => {
    h.overview = { ...OVERVIEW };
    h.mc = { data: { ...MC }, isLoading: false, error: null };
    h.tasks = [{ id: 't9', name: 'Pour foundation' }];
    h.taskOpts = [];
    h.bp = 'lg';
    h.changelog = { results: [], next_cursor: null };
    h.chain = CHAIN;
  });

  it('shows the over-allocated tile with its window, and omits it when withheld', async () => {
    h.overview = {
      ...OVERVIEW,
      over_allocated_count: 2,
      over_allocated_reason: null,
      over_allocated_window: { start: '2026-11-23', end: '2027-01-17' },
    };
    const { unmount } = renderPage();
    expect(await screen.findByText('Over-allocated')).toBeInTheDocument();
    expect(screen.getByText(/resources through Jan 17, 2027/)).toBeInTheDocument();
    expect(screen.getByTestId('overview2-tiles')).toHaveClass('lg:grid-cols-4');
    unmount();
    h.overview = { ...OVERVIEW, over_allocated_count: null, over_allocated_reason: 'withheld' };
    renderPage();
    const tiles = await screen.findByTestId('overview2-tiles');
    expect(screen.queryByText('Over-allocated')).toBeNull();
    // Three tiles, three desktop columns: no empty fourth column.
    expect(tiles).toHaveClass('lg:grid-cols-3');
    expect(tiles).not.toHaveClass('lg:grid-cols-4');
  });

  it('lists changes since Monday from the changelog, and says so when there are none', async () => {
    h.overview = { ...OVERVIEW, changes_since: '2026-11-23T00:00:00Z' };
    h.changelog = {
      results: [
        {
          id: 'c1',
          object_type: 'task',
          object_kind_label: 'Milestone',
          object_id: 'm1',
          object_label: 'Beta',
          change_type: 'updated',
          history_date: '2026-11-24T10:00:00Z',
          user: null,
          changes: [],
        },
        {
          id: 'c2',
          object_type: 'baseline_acknowledgment',
          object_kind_label: 'Author mode',
          object_id: 'a1',
          object_label: 'Baseline v1',
          change_type: 'created',
          history_date: '2026-11-24T11:00:00Z',
          user: null,
          changes: [],
        },
      ],
      next_cursor: null,
    };
    const { unmount } = renderPage();
    const section = await screen.findByTestId('overview2-changes');
    expect(await screen.findByText('Beta', { selector: 'li span' })).toBeInTheDocument();
    expect(section).toHaveTextContent('changed');
    expect(section).toHaveTextContent(/Author mode\s*Baseline v1\s*started/);
    unmount();
    h.changelog = { results: [], next_cursor: null };
    renderPage();
    expect(await screen.findByText('No changes since Monday.')).toBeInTheDocument();
  });

  it('offers no driver chain when the forecast names no driver', async () => {
    renderPage();
    await screen.findByTestId('overview2-lead');
    expect(screen.queryByTestId('overview2-chain-toggle')).toBeNull();
  });

  it('fetches the driver chain only when asked, and reads upstream to the finish', async () => {
    h.mc.data = { ...MC, sensitivity: SENS };
    renderPage();
    const toggle = await screen.findByTestId('overview2-chain-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('overview2-driver-chain')).toBeNull();
    await userEvent.click(toggle);
    const chain = await screen.findByTestId('overview2-driver-chain');
    const items = Array.from(chain.querySelectorAll('li')).map((li) => li.textContent ?? '');
    expect(items[0]).toContain('Permits');
    expect(items[1]).toContain('Pour foundation');
    expect(items[2]).toContain('project finish');
  });

  it('refetches an open driver chain after a recalculation, and a closed one not at all (#5531)', async () => {
    h.mc.data = { ...MC, sensitivity: SENS };
    h.urls = [];
    const chainReads = () => h.urls.filter((u) => u.includes('/driving-chain/')).length;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const recalculate = async () => {
        // The server announces one run on two events.
        act(() => useSchedulerStore.getState().setCpmComplete());
        act(() => useSchedulerStore.getState().setCpmComplete());
        await act(() => vi.advanceTimersByTimeAsync(3100));
      };
      renderPage();
      const toggle = await screen.findByTestId('overview2-chain-toggle');
      await recalculate();
      expect(chainReads()).toBe(0);
      fireEvent.click(toggle);
      await screen.findByTestId('overview2-driver-chain');
      expect(chainReads()).toBe(1);
      await recalculate();
      expect(chainReads()).toBe(2);
      // A viewer gets no live events, so an open chain polls instead.
      act(() => useWsConnectionStore.getState().markRefused());
      await act(() => vi.advanceTimersByTimeAsync(301_000));
      expect(chainReads()).toBe(3);
    } finally {
      act(() => useWsConnectionStore.getState().markConnecting());
      vi.useRealTimers();
    }
  });
});

describe('ProjectOverview2 cost variance and baseline drift', () => {
  afterEach(() => localStorage.clear());

  beforeEach(() => {
    setFeatureFlag('shell_v2', true);
    h.mc = { data: MC, isLoading: false, error: null };
    h.overview = OVERVIEW;
    h.cost = COST;
    h.me = { workspace_role: 300 };
    h.role = 300;
    h.methodology = 'HYBRID';
  });

  it('names the missing input from the server reason', () => {
    expect(costGapText('missing_rates', COST)).toBe('no cost rates are set for 9 of 12 people');
    expect(costGapText('missing_rates', { missing_rate_count: 1, cost_people_count: 1 })).toBe(
      'no cost rates are set for 1 of 1 person',
    );
    expect(costGapText('no_budget', COST)).toBe('no budget is set');
    expect(costGapText('no_planned_duration', COST)).toBe('no task has a planned duration');
  });

  it('prints the not-computable line with the server counts for a project admin', async () => {
    renderPage();
    expect(await screen.findByTestId('not-computable')).toHaveTextContent(
      'no cost rates are set for 9 of 12 people',
    );
    expect(screen.getByRole('link', { name: 'Set rates in People' })).toHaveAttribute(
      'href',
      '/people?view=rates',
    );
    expect(h.urls).toContain('/projects/p1/cost/');
  });

  it('offers the link to a Rate editor, and names who can help everyone else', async () => {
    h.me = {
      workspace_role: 100,
      rate_editor_grant: { scope_all: true, granted_by_name: 'Dana', granted_at: '2026-11-03' },
    };
    const { unmount } = renderPage();
    expect(await screen.findByRole('link', { name: 'Set rates in People' })).toBeInTheDocument();
    unmount();
    h.me = { workspace_role: 100, rate_editor_grant: null };
    renderPage();
    expect(await screen.findByTestId('not-computable')).toHaveTextContent(
      'Ask a workspace admin to set them.',
    );
    expect(screen.queryByRole('link', { name: 'Set rates in People' })).not.toBeInTheDocument();
  });

  it('names where rates are set, with no link, in the v1 shell', async () => {
    setFeatureFlag('shell_v2', false);
    renderPage();
    expect(await screen.findByTestId('not-computable')).toHaveTextContent(
      'Set them in People in the new layout, or through the API.',
    );
    expect(screen.queryByRole('link', { name: 'Set rates in People' })).not.toBeInTheDocument();
  });

  it('says cost did not load, and recovers on Retry', async () => {
    h.costError = new Error('boom');
    renderPage();
    expect(await screen.findByText('Cost didn’t load')).toBeInTheDocument();
    expect(screen.queryByTestId('not-computable')).not.toBeInTheDocument();
    h.costError = null;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('not-computable')).toBeInTheDocument();
    expect(screen.queryByText('Cost didn’t load')).not.toBeInTheDocument();
  });

  it('links to the schedule when no task has a planned duration', async () => {
    h.cost = { ...PRICED, cost_variance: { available: false, reason: 'no_planned_duration' } };
    renderPage();
    expect(await screen.findByTestId('not-computable')).toHaveTextContent(
      'no task has a planned duration',
    );
    expect(screen.getByRole('link', { name: 'Add durations in Schedule' })).toHaveAttribute(
      'href',
      '/projects/p1/schedule',
    );
  });

  it('links to project settings when no budget is set, and shows no budget figure', async () => {
    h.cost = {
      ...PRICED,
      budget: null,
      cost_variance: { available: false, reason: 'no_budget' },
      p80_cost_vs_budget: { available: false, reason: 'no_budget' },
    };
    renderPage();
    const line = await screen.findByTestId('not-computable');
    expect(line).toHaveTextContent('no budget is set');
    expect(within(line).getByRole('link', { name: 'Set a budget' })).toHaveAttribute(
      'href',
      '/projects/p1/settings#budget',
    );
    expect(screen.queryByTestId('overview2-budget-chip')).not.toBeInTheDocument();
    expect(screen.getByTestId('overview2-cost-lead')).toHaveTextContent('BudgetNot set');
  });

  it('prints the figure, signed in words, once it is computable', async () => {
    h.cost = { ...PRICED, cost_variance: { available: true, value: '-1500.00' } };
    renderPage();
    const tile = await screen.findByTestId('overview2-cost-variance');
    expect(tile).toHaveTextContent('1,500.00');
    expect(tile).toHaveTextContent('over budget');
    expect(screen.queryByTestId('not-computable')).not.toBeInTheDocument();
  });

  it('says once per cost block which rates priced it (#5592)', async () => {
    h.cost = { ...PRICED, cost_variance: { available: true, value: '-1500.00' } };
    renderPage();
    const lead = await screen.findByTestId('overview2-cost-lead');
    expect(within(lead).getByTestId('cost-rates-note')).toHaveTextContent(
      `${CURRENT_RATES} ${FORECAST_RATES}`,
    );
    for (const id of ['overview2-cost-variance', 'overview2-cost-to-date']) {
      expect(within(screen.getByTestId(id)).getByTestId('cost-rates-note')).toHaveTextContent(
        CURRENT_RATES,
      );
    }
    expect(screen.getAllByTestId('cost-rates-note')).toHaveLength(3);
  });

  it('claims no current rates when only expenses are in the actual (#5592)', async () => {
    h.cost = {
      ...PRICED,
      logged_hours: '0.00',
      priced_hours: '0.00',
      by_role: [],
      cost_variance: { available: true, value: '-1500.00' },
    };
    renderPage();
    const lead = await screen.findByTestId('overview2-cost-lead');
    // The forecast still prices remaining work, so it says that much and no more.
    expect(within(lead).getByTestId('cost-rates-note').textContent).toBe(FORECAST_RATES);
    expect(screen.getAllByTestId('cost-rates-note')).toHaveLength(1);
  });

  it('says nothing about rates while cost cannot be computed (#5592)', async () => {
    renderPage();
    await screen.findByTestId('not-computable');
    expect(screen.queryByTestId('cost-rates-note')).not.toBeInTheDocument();
  });

  it('claims nothing about cost below project admin', async () => {
    h.role = 200;
    renderPage();
    await screen.findByTestId('overview2-tiles');
    // The line renders nothing while loading, so only the request shows the gate.
    expect(h.urls).not.toContain('/projects/p1/cost/');
    expect(screen.queryByText('Cost variance')).not.toBeInTheDocument();
    expect(screen.queryByTestId('overview2-cost-lead')).not.toBeInTheDocument();
    expect(screen.queryByTestId('overview2-cost-to-date')).not.toBeInTheDocument();
    expect(h.urls).not.toContain('/projects/p1/expenses/');
    expect(screen.queryByTestId('overview2-expenses')).not.toBeInTheDocument();
  });

  it('lists expenses in the currency the cost read names, read-only on an archived project', async () => {
    h.cost = { ...PRICED, currency: 'EUR' };
    h.expenses = [
      {
        id: 'e1',
        task: null,
        category: 'cloud',
        kind: 'one_time',
        amount: '1200.50',
        date: '2027-03-01',
        start: null,
        end: null,
        cadence: '',
        note: '',
      },
    ];
    const { unmount } = renderPage();
    const panel = await screen.findByTestId('overview2-expenses');
    expect(await within(panel).findByText('€1,200.50')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Add expense' })).toBeInTheDocument();
    unmount();
    h.archived = true;
    renderPage();
    expect(await screen.findByText('€1,200.50')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('overview2-expenses')).queryByRole('button'),
    ).not.toBeInTheDocument();
  });

  it('puts P80 cost beside the P80 date at the same size, with the budget chip and peers', async () => {
    h.cost = PRICED;
    renderPage();
    const figure = await screen.findByTestId('overview2-cost-figure');
    const date = screen.getByTestId('overview2-lead-figure');
    expect(figure.className).toBe(date.className);
    expect(figure).toHaveTextContent('$412,000');
    expect(figure.querySelector('.sr-only')?.textContent).toMatch(/^P80 cost, \$412,000, as of /);
    expect(screen.getByTestId('overview2-budget-chip')).toHaveTextContent('+$18,250 past budget');
    const peers = screen.getAllByTestId('overview2-cost-peer').map((p) => p.textContent);
    expect(peers).toEqual(['P50 cost$388,000', 'Budget$394,000', 'Actual$121,001']);
    expect(screen.queryByTestId('overview2-cost-stale')).not.toBeInTheDocument();
    await userEvent.hover(screen.getByRole('button', { name: 'P80 cost' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Server P80 cost sentence.');
  });

  it('words the budget chip from the sign the server sent', () => {
    const chip = (value: string) =>
      budgetChip({ ...PRICED, p80_cost_vs_budget: { available: true, value } });
    expect(chip('-2000.00')).toEqual({ tone: 'ok', label: '$2,000 under budget' });
    expect(chip('0.00')).toEqual({ tone: 'ok', label: 'on budget' });
    expect(chip('0.40')).toEqual({ tone: 'risk', label: '+$0.40 past budget' });
  });

  it('says a stale P80 cost is out of date, to the eye and to a screen reader', async () => {
    h.cost = { ...PRICED, p80_cost: { ...PRICED.p80_cost, stale: true } };
    renderPage();
    expect(await screen.findByTestId('overview2-cost-stale')).toHaveTextContent('Out of date');
    expect(
      screen.getByTestId('overview2-cost-figure').querySelector('.sr-only')?.textContent,
    ).toMatch(/Rerun the forecast to update this cost$/);
  });

  it('lists cost to date by role with the server totals and the priced hours', async () => {
    h.cost = PRICED;
    renderPage();
    const section = await screen.findByTestId('overview2-cost-to-date');
    const rows = within(section).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Engineer7900.5$81,000.00');
    expect(rows[2]).toHaveTextContent('No role set5339.5$15,100.50');
    expect(within(section).getByTestId('overview2-cost-totals')).toHaveTextContent(
      'Labor$96,100.50Expenses to date$7,300.25Actual cost$121,000.75',
    );
    expect(within(section).getByTestId('overview2-priced-hours')).toHaveTextContent(
      '1,240 of 1,240 logged hours have a rate.',
    );
  });

  it('shows no amount at all while a rate is missing, only the hours that have one', async () => {
    renderPage();
    const section = await screen.findByTestId('overview2-cost-to-date');
    expect(section).toHaveTextContent('310 of 1,240 logged hours have a rate.');
    expect(screen.getByTestId('overview2')).not.toHaveTextContent('$');
    expect(screen.queryByTestId('overview2-cost-lead')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('not-computable')).toHaveLength(1);
  });

  it('says so when no hours are logged', async () => {
    h.cost = { ...PRICED, logged_hours: '0.00', priced_hours: '0.00', by_role: [] };
    renderPage();
    const section = await screen.findByTestId('overview2-cost-to-date');
    expect(section).toHaveTextContent('No hours are logged on this project yet.');
    expect(within(section).queryByRole('table')).not.toBeInTheDocument();
  });

  it('points to the forecast when no run has priced everyone', async () => {
    const noRun = { available: false, reason: 'no_simulation', ...NO_RUN };
    h.cost = { ...PRICED, p50_cost: noRun, p80_cost: noRun, p80_cost_vs_budget: noRun };
    renderPage();
    const line = await screen.findByTestId('not-computable');
    expect(line).toHaveTextContent('P80 cost can’t be computed: no forecast has recorded a cost');
    expect(within(line).getByRole('link', { name: 'Run the forecast' })).toHaveAttribute(
      'href',
      '/projects/p1/forecast',
    );
    // Rates were missing at the run, not now: naming people to rate would be wrong.
    expect(leadCostGap({ ...PRICED, p80_cost: { ...noRun, reason: 'missing_rates' } })).toBe(
      'rates_added_since',
    );
  });

  it('keeps the missing-rates line when there is no forecast to put it in', async () => {
    h.mc = { data: undefined, isLoading: false, error: null };
    renderPage();
    expect(await screen.findByTestId('not-computable')).toHaveTextContent(
      'no cost rates are set for 9 of 12 people',
    );
  });

  it('shows the baseline drift panel, except on an Agile project', async () => {
    const view = renderPage();
    expect(await screen.findByTestId('baseline-drift-summary')).toBeInTheDocument();
    expect(await screen.findByText('Critical tasks')).toBeInTheDocument();
    view.unmount();
    h.methodology = 'AGILE';
    renderPage();
    await screen.findByTestId('overview2-tiles');
    expect(screen.queryByTestId('baseline-drift-summary')).not.toBeInTheDocument();
    expect(screen.queryByText('Critical tasks')).not.toBeInTheDocument();
  });
});

describe('ProjectOverview2 plan state and reported health (#4758)', () => {
  const REPORTED = {
    bandBasis: 'commitment',
    healthBand: 'at_risk',
    engineBand: 'on_track',
    healthBandSource: 'reported',
    healthReason: null,
    healthReportNote: 'Steel delivery slipped a week.',
    healthReportedAt: null,
    derivation: {
      p80: '2026-12-07',
      commitment_date: '2026-12-05',
      delta: 2,
      commitment_source: 'project_target',
    },
  };

  beforeEach(() => {
    h.mc = { data: MC, isLoading: false, error: null };
    h.overview = OVERVIEW;
    h.history = undefined;
  });

  it('states a draft, what it is held out of, and commits it', async () => {
    h.project = { lifecycle: 'draft' };
    // The refetch after a commit reports the project as committed.
    h.onPost = () => {
      h.project = { lifecycle: 'active' };
    };
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByTestId('overview2-draft')).toHaveTextContent(
      /A draft is held out of program rollup/,
    );
    await user.click(screen.getByRole('button', { name: 'Commit plan' }));
    const dialog = screen.getByRole('dialog', { name: 'Commit this plan?' });
    await user.click(within(dialog).getByRole('button', { name: 'Commit plan' }));
    expect(h.posts).toContain('/projects/p1/commit/');
    // The trigger unmounts with the draft state, so focus moves to the surviving action.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Update status' })).toHaveFocus(),
    );
    expect(screen.queryByTestId('overview2-draft')).not.toBeInTheDocument();
  });

  it('shows the draft state below Admin without offering Commit', async () => {
    h.project = { lifecycle: 'draft' };
    h.role = 100;
    renderPage();
    expect(await screen.findByTestId('overview2-draft')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Commit plan' })).not.toBeInTheDocument();
  });

  it('offers neither on a committed project', async () => {
    h.project = { lifecycle: 'active' };
    renderPage();
    await screen.findByTestId('overview2-lead-figure');
    expect(screen.queryByTestId('overview2-draft')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Commit plan' })).not.toBeInTheDocument();
  });

  it('shows a committed plan its open changeset, from Scheduler up', async () => {
    h.project = { lifecycle: 'active' };
    h.role = 200;
    h.changeset = { open_count: 3, unreasoned_count: 2, entries_since_kept: 0, last_kept_at: null };
    renderPage();
    expect(await screen.findByTestId('changeset-counts')).toHaveTextContent(
      '3 changes open · 2 need a reason',
    );
    expect(screen.getByRole('button', { name: /Review 3 changes/ })).toBeInTheDocument();
  });

  it.each([
    ['a draft', { lifecycle: 'draft' }, 300],
    ['a Member', { lifecycle: 'active' }, 100],
  ])('never reads the changeset for %s', async (_who, project, role) => {
    h.project = project;
    h.role = role;
    h.changeset = { open_count: 3, unreasoned_count: 0, entries_since_kept: 0, last_kept_at: null };
    renderPage();
    await screen.findByTestId('overview2-lead-figure');
    expect(h.urls.filter((u) => u.endsWith('/changeset/'))).toEqual([]);
    expect(screen.queryByTestId('changeset-review-trigger')).not.toBeInTheDocument();
  });

  it('reads the report beside the engine and opens the commitment editor', async () => {
    h.project = { health: 'AT_RISK', health_report_note: 'Steel delivery slipped a week.' };
    h.stats = REPORTED;
    const user = userEvent.setup();
    renderPage();
    const evidence = await screen.findByTestId('health-evidence');
    expect(evidence).toHaveTextContent('PM reports At risk · engine says On track');
    expect(evidence).toHaveTextContent('Note: Steel delivery slipped a week.');
    await user.click(within(evidence).getByRole('button', { name: 'Change commitment' }));
    expect(screen.getByTestId('search')).toHaveTextContent('?commitment=1');
  });

  it('says why there is no band and offers to set the commitment', async () => {
    h.stats = {
      bandBasis: 'none',
      engineBand: 'not_computable',
      healthReason: 'no_commitment',
    };
    renderPage();
    const evidence = await screen.findByTestId('health-evidence');
    expect(evidence).toHaveTextContent('No commitment date to measure against.');
    expect(within(evidence).getByRole('button', { name: 'Set commitment' })).toBeInTheDocument();
  });

  // ROLE_SCHEDULER (200) is the highest role below Admin.
  it.each([
    ['a set commitment', REPORTED],
    ['no commitment', { bandBasis: 'none', engineBand: 'not_computable', healthReason: 'no_commitment' }],
  ])('below Admin, with %s, reads the report and offers no way to change either', async (_, stats) => {
    h.role = 200;
    h.project = { health: 'AT_RISK', health_report_note: 'Steel delivery slipped a week.' };
    h.stats = stats;
    const user = userEvent.setup();
    renderPage();
    const evidence = await screen.findByTestId('health-evidence');
    expect(within(evidence).queryByRole('button', { name: /commitment/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Update status' }));
    const dialog = screen.getByRole('dialog', { name: 'Update project status' });
    expect(dialog).toHaveTextContent('Only a Project Manager can change the reported status.');
    expect(dialog).toHaveTextContent('Note: Steel delivery slipped a week.');
    expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole('group', { name: 'Reported project health' }),
    ).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Save status' })).not.toBeInTheDocument();
  });

  it('saves the health and note an Admin reports', async () => {
    h.project = { health: 'AUTO', health_report_note: '' };
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Update status' }));
    const dialog = screen.getByRole('dialog', { name: 'Update project status' });
    await user.click(within(dialog).getByRole('button', { name: 'At risk' }));
    await user.type(within(dialog).getByRole('textbox'), 'Permit delayed.');
    await user.click(within(dialog).getByRole('button', { name: 'Save status' }));
    await waitFor(() =>
      expect(h.patches).toEqual([
        { url: '/projects/p1/', body: { health: 'AT_RISK', health_report_note: 'Permit delayed.' } },
      ]),
    );
  });

  it('opens the commitment dialog from the v2 page and saves the date', async () => {
    h.stats = { bandBasis: 'none', engineBand: 'not_computable', healthReason: 'no_commitment' };
    const user = userEvent.setup();
    // The page, not the Overview component: its v2 branch mounts the dialog host.
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ProjectOverviewPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await user.click(await screen.findByRole('button', { name: 'Set commitment' }));
    const dialog = screen.getByRole('dialog', { name: 'Set commitment' });
    fireEvent.change(within(dialog).getByLabelText('Commitment date'), {
      target: { value: '2026-12-31' },
    });
    await user.click(within(dialog).getByRole('button', { name: 'Save commitment' }));
    await waitFor(() =>
      expect(h.patches).toEqual([
        { url: '/projects/p1/', body: { commitment_date: '2026-12-31' } },
      ]),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('writes the report from the status editor', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Update status' }));
    const dialog = screen.getByRole('dialog', { name: 'Update project status' });
    expect(within(dialog).getByRole('button', { name: 'Save status' })).toBeInTheDocument();
  });
});

describe('ProjectOverview2 attention, imports and forecast links (#4758)', () => {
  beforeEach(() => {
    h.mc = { data: MC, isLoading: false, error: null };
    h.overview = OVERVIEW;
    h.history = undefined;
  });

  it('names the items that need attention and links each to its task', async () => {
    h.attention = [
      {
        severity: 'critical',
        type: 'critical_task_late',
        task_id: 't9',
        task_name: 'Pour foundation',
        assignee_name: null,
        date: '2026-11-18',
        detail: '3 days late',
        link_target: null,
      },
    ];
    renderPage();
    const list = await screen.findByRole('list', { name: 'Items needing attention' });
    expect(
      within(list).getByRole('link', { name: 'Pour foundation: 3 days late. View task.' }),
    ).toHaveAttribute('href', '/projects/p1/tasks/t9');
  });

  it('says so when nothing needs attention', async () => {
    renderPage();
    expect(await screen.findByText('No items need attention right now.')).toBeInTheDocument();
  });

  it('keeps the import history, and renders nothing for a project with none', async () => {
    const { unmount } = renderPage();
    await screen.findByText('No items need attention right now.');
    expect(screen.queryByRole('region', { name: 'Project history' })).not.toBeInTheDocument();
    unmount();
    h.imports = [
      {
        id: 'i1',
        filename: 'plan.xml',
        status: 'done',
        creates_project: true,
        requested_at: '2026-11-01T00:00:00Z',
        initiated_by_username: 'dana',
        task_count: 40,
        warnings: [],
      },
    ];
    renderPage();
    const history = await screen.findByRole('region', { name: 'Project history' });
    expect(history).toHaveTextContent('plan.xml');
  });

  it('sends a reader with no forecast to the Forecast page', async () => {
    h.mc = { data: undefined, isLoading: false, error: null };
    renderPage();
    const empty = await screen.findByTestId('overview2-empty');
    expect(within(empty).getByRole('link', { name: 'Forecast page' })).toHaveAttribute(
      'href',
      '/projects/p1/forecast',
    );
  });

  it('tells a reader who cannot run one why, with no link', async () => {
    h.mc = { data: undefined, isLoading: false, error: null };
    h.canRun = false;
    renderPage();
    const empty = await screen.findByTestId('overview2-empty');
    expect(empty).toHaveTextContent('Only Schedulers and above can update the shared forecast.');
    expect(within(empty).queryByRole('link')).not.toBeInTheDocument();
  });
});

describe('ProjectOverview2 in the read-only demo (#4505)', () => {
  beforeEach(() => {
    h.mc = { data: MC, isLoading: false, error: null };
    h.overview = { ...OVERVIEW, changes_since: '2026-11-16T00:00:00Z' };
    h.history = undefined;
    h.changelog = { results: [], next_cursor: null };
  });

  it('keeps the quiet panels for an ordinary reader', async () => {
    renderPage();
    expect(await screen.findByText('No changes since Monday.')).toBeInTheDocument();
    expect(await screen.findByTestId('status-updates-empty')).toBeInTheDocument();
  });

  it('leaves them off the demo landing', async () => {
    h.demo = true;
    renderPage();
    await screen.findByTestId('overview2-lead-figure');
    await waitFor(() =>
      expect(screen.queryByTestId('status-updates-skeleton')).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(screen.queryByTestId('overview2-changes')).not.toBeInTheDocument());
    expect(screen.queryByTestId('status-updates-empty')).not.toBeInTheDocument();
  });
});
