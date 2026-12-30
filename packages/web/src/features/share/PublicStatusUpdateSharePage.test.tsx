import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublicStatusUpdateSharePage } from './PublicStatusUpdateSharePage';
import { classifyStatusUpdateShareError, narrativeParagraphs } from './statusUpdateShareApi';
import type { PublicStatusUpdate, PublicStatusUpdatePhase } from './statusUpdateShareApi';

const h = vi.hoisted(() => ({
  get: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  wide: true,
}));

vi.mock('axios', async (orig) => {
  const actual = await orig<typeof import('axios')>();
  return { ...actual, default: { ...actual.default, get: (...a: unknown[]) => h.get(...a) } };
});
vi.mock('@/features/shell2/useMinWidth', () => ({ useMinWidth: () => h.wide }));

const metric = <T,>(value: T) => ({ value, as_of: '2026-11-20T09:00:00Z', definition: 'def' });

const SHARE: PublicStatusUpdate = {
  content_kind: 'status_update',
  project: { name: 'Riverside', short_id: 'RIV' },
  seq: 4,
  rag: 'amber',
  narrative: 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.',
  posted_at: '2026-11-20T09:00:00Z',
  author: null,
  computed_health: 'at_risk',
  as_of: '2026-11-20T09:00:00Z',
  slip_unit: 'working_days',
  forecast: {
    p50: metric('2026-12-01'),
    p80: metric('2026-12-07'),
    cpm_finish: metric('2026-11-28'),
    baseline_finish: '2026-12-01',
    baseline_finish_variance_days: metric(-3),
  },
  counts: { completed_since_previous: metric(2), slipped_since_previous: metric(1) },
  milestones: [
    { name: 'Beta', cpm_finish: '2026-12-01', baseline_finish: '2026-11-26', variance_days: 3 },
  ],
  risks: null,
  decisions: null,
  cost: null,
  show_assignees: false,
  show_milestone_dates: true,
  show_risks: false,
  show_decisions: false,
  show_phases: false,
  phases: null,
};

function renderAt(token = 'tok') {
  return render(
    <MemoryRouter initialEntries={[`/share/status-update/${token}`]}>
      <Routes>
        <Route path="/share/status-update/:token" element={<PublicStatusUpdateSharePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function axiosStatus(status: number) {
  return new AxiosError('x', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });
}

afterEach(() => {
  vi.clearAllMocks();
  h.wide = true;
});

describe('PublicStatusUpdateSharePage', () => {
  it('renders the frozen update read-only, with no link into the workspace', async () => {
    h.get.mockResolvedValue({ data: SHARE });
    const { container } = renderAt('a+b');
    expect(await screen.findByRole('heading', { name: 'Riverside' })).toBeInTheDocument();
    expect(h.get).toHaveBeenCalledWith('/api/v1/share/status-update/a%2Bb/');
    expect(screen.getByTestId('share-read-only-chip')).toHaveTextContent('Read-only');
    expect(screen.getByTestId('share-call')).toHaveTextContent('At risk');
    expect(screen.getByText('Third paragraph.')).toBeInTheDocument();
    expect(screen.getByTestId('share-frozen-note')).toHaveTextContent('frozen when update 4');
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(document.head.querySelector('meta[name="referrer"]')).toHaveAttribute(
      'content',
      'no-referrer',
    );
  });

  it('labels the milestone and headline slip with the unit the update froze', async () => {
    h.get.mockResolvedValue({ data: { ...SHARE, slip_unit: 'calendar_days' } });
    renderAt();
    expect(await screen.findByTestId('share-milestones')).toHaveTextContent('+3 calendar days');
    expect(screen.getByText('-3 calendar days')).toBeInTheDocument();
  });

  it('truncates the narrative on a phone and reveals all paragraphs on request', async () => {
    h.wide = false;
    h.get.mockResolvedValue({ data: SHARE });
    renderAt();
    expect(await screen.findByText('First paragraph.')).toBeInTheDocument();
    expect(screen.queryByText('Third paragraph.')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Read all 3 paragraphs' }));
    expect(screen.getByText('Third paragraph.')).toBeInTheDocument();
  });

  it('shows one not-available state for every unavailable token', async () => {
    h.get.mockRejectedValue(axiosStatus(404));
    renderAt('nope');
    expect(await screen.findByText('This link isn’t available')).toBeInTheDocument();
  });
});

describe('phases on a shared update (#5610)', () => {
  const phase = {
    name: 'Design',
    cpm_start: '2027-03-03',
    cpm_finish: '2027-04-18',
    baseline_start: '2027-03-03',
    baseline_finish: '2027-04-11',
    variance_days: 5,
    variance_reason: null,
  };
  const uncompared = {
    ...phase,
    baseline_start: null,
    baseline_finish: null,
    variance_days: null,
  };
  const open = async (extra: Partial<PublicStatusUpdate>) => {
    h.get.mockResolvedValue({ data: { ...SHARE, ...extra } });
    renderAt();
    await screen.findByRole('heading', { name: 'Riverside' });
  };
  const shown = (items: PublicStatusUpdatePhase[]) =>
    open({ show_phases: true, phases: { state: 'captured', truncated: false, items } });

  it('prints each phase with both spans and the signed slip as text', async () => {
    await shown([
      phase,
      { ...phase, name: 'Build', variance_days: -2 },
      { ...phase, name: 'Test', variance_days: 0 },
    ]);
    const rows = within(screen.getByTestId('share-phases')).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Design');
    expect(rows[0]).toHaveTextContent('+5d late');
    expect(rows[0]).toHaveTextContent(/Mar 3, 2027 – Apr 18, 2027/);
    expect(rows[0]).toHaveTextContent(/commitment Mar 3, 2027 – Apr 11, 2027/);
    expect(rows[1]).toHaveTextContent('−2d early');
    expect(rows[2]).toHaveTextContent('On commitment');
    expect(screen.getByTestId('share-phases')).toHaveTextContent('Slip is in working days.');
    expect(screen.getAllByTestId('share-phase-plan-bar')).toHaveLength(3);
    expect(screen.getAllByTestId('share-phase-commitment-bar')).toHaveLength(3);
  });

  it.each([
    ['no_baseline', 'No commitment set'],
    ['not_in_baseline', 'Not in the commitment'],
    ['no_cpm_finish', 'No computed finish'],
  ] as const)('says why a phase has no slip (%s)', async (reason, copy) => {
    await shown([{ ...uncompared, variance_reason: reason }]);
    expect(within(screen.getByTestId('share-phases')).getByRole('listitem')).toHaveTextContent(
      copy,
    );
    expect(screen.queryByTestId('share-phase-commitment-bar')).toBeNull();
  });

  it('keeps the row of a phase with no dates and draws no bar', async () => {
    await shown([
      { ...uncompared, cpm_start: null, cpm_finish: null, variance_reason: 'no_cpm_finish' },
    ]);
    expect(within(screen.getByTestId('share-phases')).getByRole('listitem')).toHaveTextContent(
      'No dates',
    );
    expect(screen.queryByTestId('share-phase-plan-bar')).toBeNull();
  });

  it.each([
    ['not_captured', 'This update was posted before phases were recorded.'],
    ['captured', 'The plan had no phases when this update was posted.'],
  ] as const)('explains an empty section (%s)', async (state, copy) => {
    await open({ show_phases: true, phases: { state, truncated: false, items: [] } });
    expect(screen.getByTestId('share-phases')).toHaveTextContent(copy);
  });

  it('says when the list was cut off', async () => {
    await open({
      show_phases: true,
      phases: { state: 'captured', truncated: true, items: [phase] },
    });
    expect(screen.getByTestId('share-phases')).toHaveTextContent(
      'Only the first 1 phases were recorded.',
    );
  });

  it.each([
    ['not opted in', { show_phases: false, phases: null }],
    ['a payload cached before the deploy', { show_phases: undefined, phases: undefined }],
  ])('shows no section for %s', async (_label, extra) => {
    await open(extra);
    expect(screen.queryByTestId('share-phases')).toBeNull();
    expect(screen.queryByText('Phases')).toBeNull();
  });
});

describe('statusUpdateShareApi helpers', () => {
  it('classifies statuses', () => {
    expect(classifyStatusUpdateShareError(axiosStatus(404))).toBe('unavailable');
    expect(classifyStatusUpdateShareError(axiosStatus(410))).toBe('unavailable');
    expect(classifyStatusUpdateShareError(axiosStatus(429))).toBe('rate_limited');
    expect(classifyStatusUpdateShareError(new Error('x'))).toBe('error');
  });

  it('splits paragraphs and drops empties', () => {
    expect(narrativeParagraphs('a\n\n\nb\nc  \n')).toEqual(['a', 'b', 'c']);
    expect(narrativeParagraphs('   ')).toEqual([]);
  });
});

describe('cost on a shared update (#4810)', () => {
  const COST = {
    currency: 'USD',
    as_of: '2026-11-25T09:00:00Z',
    budget: '48500.25',
    actual_cost: '29000.00',
    p80_cost: null,
    p80_as_of: null,
  };
  const open = (cost: PublicStatusUpdate['cost']) => {
    h.get.mockResolvedValue({ data: { ...SHARE, cost } });
    render(
      <MemoryRouter initialEntries={['/share/status-update/tok']}>
        <Routes>
          <Route path="/share/status-update/:token" element={<PublicStatusUpdateSharePage />} />
        </Routes>
      </MemoryRouter>,
    );
  };

  it('shows the totals, says which are rounded and when they were taken', async () => {
    open(COST);
    const section = await screen.findByTestId('share-cost');
    expect(section).toHaveTextContent('$48,500.25');
    // No cents on a rounded total: they would claim precision the figure does not have.
    expect(section).toHaveTextContent('About $29,000');
    expect(section).not.toHaveTextContent('29,000.00');
    // A withheld P80 may well have been computed, so the page does not say it was not,
    // and says nothing about a figure it does not show.
    expect(section).toHaveTextContent('P80 costNot shown');
    expect(section).not.toHaveTextContent('Not computed');
    expect(section).not.toHaveTextContent('80% chance');
    expect(section).toHaveTextContent('when this link was made. Actual cost is rounded.');
    expect(within(section).getByTestId('cost-rates-note').textContent).toBe(
      'Actual cost is priced at the rates set when this link was made.',
    );
    // The totals are not part of what was frozen with the update.
    expect(screen.getByTestId('share-frozen-note')).toHaveTextContent('Apart from cost');
  });

  it('explains the P80 cost only when it shows one', async () => {
    open({ ...COST, p80_cost: '40000.00', p80_as_of: '2026-11-24T09:00:00Z' });
    const section = await screen.findByTestId('share-cost');
    expect(section).toHaveTextContent('P80 costAbout $40,000');
    expect(section).not.toHaveTextContent('Not shown');
    expect(within(section).getByTestId('cost-rates-note')).toHaveTextContent(
      'Forecast cost uses the rates set when the forecast ran.',
    );
    expect(section).toHaveTextContent(
      /Actual and P80 cost are rounded\. The P80 cost has an 80% chance of not being exceeded, from the forecast of .*2026.*\.$/,
    );
  });

  it('shows no section and no explanation when the link carries no cost', async () => {
    open(null);
    expect(await screen.findByTestId('share-frozen-note')).toHaveTextContent(/^These facts were/);
    expect(screen.queryByTestId('share-cost')).toBeNull();
    expect(screen.queryByText(/cost/i)).toBeNull();
    expect(screen.queryByTestId('cost-rates-note')).toBeNull();
  });
});
