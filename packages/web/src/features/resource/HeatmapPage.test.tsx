/**
 * HeatmapPage unit tests.
 *
 * Two concerns live here:
 *  - the `resources_heatmap.level_loads` extension slot. Adoption-first (issue
 *    1614): when no Enterprise override is registered — the state of every OSS
 *    install — the slot must render nothing. A permanently disabled "Level
 *    loads" teaser button is forbidden. When Enterprise registers an override,
 *    its component renders in place.
 *  - the page's own branching (#2459 coverage backfill): the KPI and heatmap
 *    sections each fan out over loading / success / empty / error, the header
 *    derives the over-allocated pill and week label from whichever data has
 *    landed, and either query returning 409 collapses the whole body into the
 *    "run the scheduler" empty state.
 */
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROLE_SCHEDULER, ROLE_MEMBER } from '@/lib/roles';
import { BOOKINGS_NOT_COUNTED } from './BookingsNotCounted';
import { HeatmapPage } from './HeatmapPage';
import { registry } from '@/lib/widget-registry';
import { currentWeekMonday } from './HeatmapPage';
import { renderWithProvidersAndRouter } from '@/test/utils';
import type { HeatmapResource, UseResourceHeatmapResult } from '@/hooks/useResourceHeatmap';
import type { ResourceSummary, UseResourceSummaryResult } from '@/hooks/useResourceSummary';

const { heatmapMock, summaryMock, triggerMock, projectIdMock, roleMock } = vi.hoisted(() => ({
  heatmapMock:
    vi.fn<
      (
        projectId: string | undefined,
        start: string,
        weeks: number,
        groupBy: string,
      ) => UseResourceHeatmapResult
    >(),
  summaryMock: vi.fn<(projectId: string | undefined) => UseResourceSummaryResult>(),
  triggerMock: vi.fn<() => Promise<void>>(),
  projectIdMock: vi.fn<() => string | undefined>(),
  roleMock: vi.fn(),
}));

vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => projectIdMock() }));
vi.mock('@/hooks/useProjectRef', () => ({ useProjectRef: () => 'APOLLO' }));
vi.mock('@/hooks/useTriggerScheduler', () => ({ useTriggerScheduler: () => triggerMock }));
vi.mock('@/hooks/useCurrentUserRole', () => ({ useCurrentUserRole: roleMock }));
vi.mock('@/hooks/useResourceHeatmap', () => ({
  useResourceHeatmap: (
    projectId: string | undefined,
    start: string,
    weeks: number,
    groupBy: string,
  ) => heatmapMock(projectId, start, weeks, groupBy),
}));
vi.mock('@/hooks/useResourceSummary', () => ({
  useResourceSummary: (projectId: string | undefined) => summaryMock(projectId),
}));

const SLOT = 'resources_heatmap.level_loads';

// --- fixtures ---------------------------------------------------------------

const loadingHeatmap: UseResourceHeatmapResult = {
  data: undefined,
  status: 'loading',
  error: null,
};
const loadingSummary: UseResourceSummaryResult = {
  data: undefined,
  status: 'loading',
  error: null,
};

function person(overrides: Partial<HeatmapResource> = {}): HeatmapResource {
  return {
    id: 'r1',
    name: 'Alice Adams',
    initials: 'AA',
    job_role: 'Engineer',
    color: '#336699',
    calendar_differs_from_project: false,
    util: [80, 120],
    ...overrides,
  };
}

function summary(overrides: Partial<ResourceSummary> = {}): ResourceSummary {
  return {
    avg_utilization_pct: 75,
    over_allocated_count: 0,
    over_allocated_weeks: '',
    under_utilized_count: 0,
    under_utilized_names: [],
    headcount: 4,
    contractor_count: 0,
    ...overrides,
  };
}

function heatmapSuccess(
  resources: HeatmapResource[],
  weeks: string[] = ['2026-W18', '2026-W19'],
): UseResourceHeatmapResult {
  return { data: { weeks, resources }, status: 'success', error: null };
}

/**
 * Replace `window.location` with a clone whose `reload` is a spy. jsdom marks
 * `Location.reload` non-configurable, so the property itself cannot be spied —
 * only the whole `location` binding can be swapped.
 */
function stubReload() {
  const original = window.location;
  const reload = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...original, reload },
  });
  return {
    reload,
    restore: () =>
      Object.defineProperty(window, 'location', { configurable: true, value: original }),
  };
}

/** Last argument tuple the heatmap hook was called with (the page's live state). */
function lastHeatmapArgs() {
  const calls = heatmapMock.mock.calls;
  return calls[calls.length - 1];
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  projectIdMock.mockReturnValue('project-1');
  triggerMock.mockResolvedValue(undefined);
  // Every existing test in this file exercises a Scheduler-or-above view; the
  // permission gate itself is covered in its own describe block below.
  roleMock.mockReturnValue({ role: ROLE_SCHEDULER, roleLabel: null, isLoading: false });
  heatmapMock.mockReturnValue(loadingHeatmap);
  summaryMock.mockReturnValue(loadingSummary);
});

afterEach(() => {
  // The registry is a shared singleton; drop any override registered by a test.
  registry.get(SLOT).length = 0;
});

// ---------------------------------------------------------------------------

describe('HeatmapPage — settings in the URL (#3886)', () => {
  const asked = () => heatmapMock.mock.calls.at(-1)?.slice(1);

  it('opens the week, window and grouping a link names, over the stored window', () => {
    localStorage.setItem('trueppm.heatmap.window.v1', '16');
    heatmapMock.mockReturnValue(heatmapSuccess([person()]));
    renderWithProvidersAndRouter(<HeatmapPage />, {
      // A Wednesday: the heatmap asks for whole weeks, so it opens on that Monday.
      initialEntries: ['/heatmap?week=2026-03-04&weeks=4&group=role'],
    });
    expect(asked()).toEqual(['2026-03-02', 4, 'role']);
    expect(localStorage.getItem('trueppm.heatmap.window.v1')).toBe('16');
    localStorage.clear();
  });

  it('ignores a week, window and grouping it does not know', () => {
    heatmapMock.mockReturnValue(heatmapSuccess([person()]));
    renderWithProvidersAndRouter(<HeatmapPage />, {
      initialEntries: ['/heatmap?week=2026-02-31&weeks=5&group=project'],
    });
    expect(asked()).toEqual([currentWeekMonday(), 8, 'none']);
  });
});

describe('HeatmapPage — permission gate (rule 94, #3844)', () => {
  it('shows the permission notice for a role below Scheduler, not the grid', () => {
    roleMock.mockReturnValue({ role: ROLE_MEMBER, roleLabel: 'Member', isLoading: false });
    heatmapMock.mockReturnValue(heatmapSuccess([person()]));
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(
      screen.getByText('Resource utilization is only visible to Schedulers, Admins, and Owners.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Team' })).not.toBeInTheDocument();
  });

  it('shows the permission notice when the role resolves to null', () => {
    roleMock.mockReturnValue({ role: null, roleLabel: null, isLoading: false });
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(
      screen.getByText('Resource utilization is only visible to Schedulers, Admins, and Owners.'),
    ).toBeInTheDocument();
  });

  it('never issues the heatmap/summary request for a denied role', () => {
    // The gate must stop the query before it fires, not just hide the result —
    // the API confirms named per-person utilization data on these two actions.
    roleMock.mockReturnValue({ role: ROLE_MEMBER, roleLabel: 'Member', isLoading: false });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(heatmapMock).toHaveBeenCalledWith(
      undefined,
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(summaryMock).toHaveBeenCalledWith(undefined);
  });

  it('defers the decision (does not deny) while the role is still loading', () => {
    roleMock.mockReturnValue({ role: null, roleLabel: null, isLoading: true });
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(
      screen.queryByText('Resource utilization is only visible to Schedulers, Admins, and Owners.'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Team' })).toBeInTheDocument();
  });

  // #2998 — role === null means two different things, and this component renders one
  // of them as a permission wall. A failed read must not tell a Scheduler/Owner they
  // lack access they already hold.
  it('does not claim a permission denial when the role read failed', () => {
    roleMock.mockReturnValue({ role: null, roleLabel: null, isLoading: false, isError: true });
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(
      screen.queryByText('Resource utilization is only visible to Schedulers, Admins, and Owners.'),
    ).not.toBeInTheDocument();
  });

  it('says the read failed, and offers a way out', async () => {
    const refetch = vi.fn();
    roleMock.mockReturnValue({
      role: null,
      roleLabel: null,
      isLoading: false,
      isError: true,
      refetch,
    });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn.t check your role on this project/);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('still allows a Scheduler-or-above role through to the grid', () => {
    roleMock.mockReturnValue({ role: ROLE_SCHEDULER, roleLabel: 'Scheduler', isLoading: false });
    heatmapMock.mockReturnValue(heatmapSuccess([person()]));
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(
      screen.queryByText('Resource utilization is only visible to Schedulers, Admins, and Owners.'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('grid', { name: 'Resource utilization heatmap' })).toBeInTheDocument();
    expect(heatmapMock).toHaveBeenCalledWith(
      'project-1',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(summaryMock).toHaveBeenCalledWith('project-1');
  });
});

describe('HeatmapPage — level_loads extension slot', () => {
  it('renders no "Level loads" control when the slot has no override (OSS)', () => {
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.queryByRole('button', { name: /Level loads/i })).not.toBeInTheDocument();
  });

  it('renders the Enterprise component when an override is registered', () => {
    registry.register(SLOT, {
      id: 'enterprise-level-loads',
      priority: 0,
      component: () => <button type="button">⚡ Level loads</button>,
    });
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.getByRole('button', { name: /Level loads/i })).toBeInTheDocument();
  });
});

describe('HeatmapPage — KPI section', () => {
  it('says beside the figures that bookings are not counted', () => {
    summaryMock.mockReturnValue({ data: summary({}), status: 'success', error: null });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText(BOOKINGS_NOT_COUNTED)).toBeInTheDocument();
  });

  it('shows the KPI skeleton, not KPI values, while the summary is loading', () => {
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.queryByText('Avg utilization')).not.toBeInTheDocument();
    expect(screen.queryByText(/Could not load summary/)).not.toBeInTheDocument();
  });

  it('renders the four KPI cards once the summary resolves', () => {
    summaryMock.mockReturnValue({
      data: summary({ avg_utilization_pct: 82, headcount: 6 }),
      status: 'success',
      error: null,
    });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText('Avg utilization')).toBeInTheDocument();
    expect(screen.getByText('82%')).toBeInTheDocument();
    expect(screen.getByText('6 active')).toBeInTheDocument();
  });

  it('offers a retry line instead of the cards when the summary errors', () => {
    summaryMock.mockReturnValue({
      data: undefined,
      status: 'error',
      error: new Error('500'),
    });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText(/Could not load summary/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('Avg utilization')).not.toBeInTheDocument();
  });

  it('reloads the page when the summary retry link is used', async () => {
    const stub = stubReload();
    summaryMock.mockReturnValue({ data: undefined, status: 'error', error: new Error('500') });
    renderWithProvidersAndRouter(<HeatmapPage />);

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(stub.reload).toHaveBeenCalled();
    stub.restore();
  });

  it('derives headcount from the heatmap resource list, not the summary (#3478)', () => {
    // The summary and heatmap endpoints compute headcount independently and
    // can disagree — the summary here says 3, the heatmap's own roster has 0.
    // The KPI row must show the heatmap's count (0), matching the "No team
    // members yet" empty state below it, never the stale "3 active".
    summaryMock.mockReturnValue({
      data: summary({ headcount: 3 }),
      status: 'success',
      error: null,
    });
    heatmapMock.mockReturnValue(heatmapSuccess([]));
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText('0 active')).toBeInTheDocument();
    expect(screen.queryByText('3 active')).not.toBeInTheDocument();
  });

  it('counts people only in the headcount, not agents or machines', () => {
    summaryMock.mockReturnValue({
      data: summary({ headcount: 1 }),
      status: 'success',
      error: null,
    });
    heatmapMock.mockReturnValue(
      heatmapSuccess([
        person({ id: 'a' }),
        person({ id: 'b', name: 'Planner bot', resource_kind: 'ai_agent' }),
      ]),
    );
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText('1 active')).toBeInTheDocument();
  });

  it('falls back to the summary headcount while the heatmap is still loading', () => {
    summaryMock.mockReturnValue({
      data: summary({ headcount: 5 }),
      status: 'success',
      error: null,
    });
    // heatmapMock stays 'loading' (beforeEach default).
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText('5 active')).toBeInTheDocument();
  });

  it('renders "No assignments yet" instead of a calm 0% when there is no team (#3477)', () => {
    summaryMock.mockReturnValue({
      data: summary({ headcount: 3, avg_utilization_pct: 0 }),
      status: 'success',
      error: null,
    });
    heatmapMock.mockReturnValue(heatmapSuccess([]));
    renderWithProvidersAndRouter(<HeatmapPage />);

    // Avg utilization card is muted with the shared reason, not a bare "0%".
    expect(screen.getByText('No assignments yet')).toBeInTheDocument();
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
  });

  it('renders a real 0% avg utilization normally when the team is staffed', () => {
    summaryMock.mockReturnValue({
      data: summary({ headcount: 4, avg_utilization_pct: 0 }),
      status: 'success',
      error: null,
    });
    heatmapMock.mockReturnValue(heatmapSuccess([person()]));
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText('0%')).toBeInTheDocument();
    expect(screen.queryByText('No assignments yet')).not.toBeInTheDocument();
  });
});

describe('HeatmapPage — heatmap section', () => {
  it('renders neither the grid nor an error while the heatmap is loading', () => {
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
    expect(screen.queryByText(/Could not load heatmap/)).not.toBeInTheDocument();
  });

  it('renders the utilization grid when resources are returned', () => {
    heatmapMock.mockReturnValue(heatmapSuccess([person()]));
    renderWithProvidersAndRouter(<HeatmapPage />);

    const grid = screen.getByRole('grid', { name: 'Resource utilization heatmap' });
    expect(within(grid).getByText('Alice Adams')).toBeInTheDocument();
    expect(
      within(grid).getByRole('button', { name: 'Alice Adams, W19, 120% utilized, over-allocated' }),
    ).toBeInTheDocument();
  });

  it('prompts the user toward the Roster tab when the team is empty', () => {
    heatmapMock.mockReturnValue(heatmapSuccess([]));
    renderWithProvidersAndRouter(<HeatmapPage />);

    const empty = screen.getByRole('status');
    expect(empty).toHaveTextContent('No team members yet');
    expect(
      within(empty).getByRole('link', { name: 'add resources via the Roster tab' }),
    ).toHaveAttribute('href', '/projects/APOLLO/resources/roster');
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
  });

  it('offers a retry line instead of the grid when the heatmap errors', () => {
    heatmapMock.mockReturnValue({ data: undefined, status: 'error', error: new Error('500') });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText(/Could not load heatmap/)).toBeInTheDocument();
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
  });

  it('reloads the page when the heatmap retry link is used', async () => {
    const stub = stubReload();
    heatmapMock.mockReturnValue({ data: undefined, status: 'error', error: new Error('500') });
    renderWithProvidersAndRouter(<HeatmapPage />);

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(stub.reload).toHaveBeenCalled();
    stub.restore();
  });

  it('renders nothing in the heatmap slot when the query is idle (no project)', () => {
    projectIdMock.mockReturnValue(undefined);
    heatmapMock.mockReturnValue({ data: undefined, status: 'idle', error: null });
    summaryMock.mockReturnValue({ data: undefined, status: 'idle', error: null });
    renderWithProvidersAndRouter(<HeatmapPage />);

    // Header still renders, body is empty of grid / empty-state / error.
    expect(screen.getByRole('heading', { name: 'Team' })).toBeInTheDocument();
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByText(/Could not load heatmap/)).not.toBeInTheDocument();
  });

  it('renders nothing when the query reports success but carries no payload', () => {
    heatmapMock.mockReturnValue({ data: undefined, status: 'success', error: null });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('HeatmapPage — header derived state', () => {
  it('hides the over-allocated pill when nobody is over-allocated', () => {
    summaryMock.mockReturnValue({
      data: summary({ over_allocated_count: 0 }),
      status: 'success',
      error: null,
    });
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.queryByText(/over-allocated$/)).not.toBeInTheDocument();
  });

  it('shows the over-allocated pill with the count from the summary', () => {
    summaryMock.mockReturnValue({
      data: summary({ over_allocated_count: 3 }),
      status: 'success',
      error: null,
    });
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.getByText('3 over-allocated')).toBeInTheDocument();
  });

  it('treats a still-loading summary as zero over-allocated', () => {
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.queryByText(/over-allocated/)).not.toBeInTheDocument();
  });

  it('labels the week nav from the first week the heatmap returned', () => {
    // Empty roster keeps the grid (whose column headers repeat the labels) out
    // of the DOM, so the assertion targets the header nav unambiguously.
    heatmapMock.mockReturnValue(heatmapSuccess([], ['2026-W23', '2026-W24']));
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.getByText('W23')).toBeInTheDocument();
  });

  it('falls back to a placeholder week label before any data has landed', () => {
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.getByText('W01')).toBeInTheDocument();
  });

  it('shows a non-ISO week label verbatim rather than mangling it', () => {
    heatmapMock.mockReturnValue(heatmapSuccess([], ['week-one', 'week-two']));
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(screen.getByText('week-one')).toBeInTheDocument();
  });
});

describe('HeatmapPage — controls', () => {
  it('moves the requested window back one week', async () => {
    renderWithProvidersAndRouter(<HeatmapPage />);
    const before = lastHeatmapArgs()[1];

    await userEvent.click(screen.getByRole('button', { name: 'Previous week' }));

    const after = lastHeatmapArgs()[1];
    expect(Date.parse(after)).toBe(Date.parse(before) - 7 * 86400_000);
  });

  it('moves the requested window forward one week', async () => {
    renderWithProvidersAndRouter(<HeatmapPage />);
    const before = lastHeatmapArgs()[1];

    await userEvent.click(screen.getByRole('button', { name: 'Next week' }));

    const after = lastHeatmapArgs()[1];
    expect(Date.parse(after)).toBe(Date.parse(before) + 7 * 86400_000);
  });

  it('cycles the group-by toggle none → role → none', async () => {
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(lastHeatmapArgs()[3]).toBe('none');
    expect(screen.getByRole('button', { name: 'Group by: None' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Group by: None' }));
    expect(lastHeatmapArgs()[3]).toBe('role');
    expect(screen.getByRole('button', { name: 'Group by: Role' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Group by: Role' }));
    expect(lastHeatmapArgs()[3]).toBe('none');
    expect(screen.getByRole('button', { name: 'Group by: None' })).toBeInTheDocument();
  });

  it('requests the selected week window and remembers it', async () => {
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(lastHeatmapArgs()[2]).toBe(8);

    const group = screen.getByRole('group', { name: 'Week window' });
    await userEvent.click(within(group).getByRole('button', { name: '16w' }));

    expect(lastHeatmapArgs()[2]).toBe(16);
    expect(within(group).getByRole('button', { name: '16w' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(localStorage.getItem('trueppm.heatmap.window.v1')).toBe('16');
  });

  it('starts from the persisted week window on a fresh mount', () => {
    localStorage.setItem('trueppm.heatmap.window.v1', '12');
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(lastHeatmapArgs()[2]).toBe(12);
  });
});

describe('HeatmapPage — schedule-not-run empty state', () => {
  it('replaces the whole body when the heatmap reports 409', () => {
    heatmapMock.mockReturnValue({ data: undefined, status: 'schedule-not-run', error: null });
    summaryMock.mockReturnValue({
      data: summary(),
      status: 'success',
      error: null,
    });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText('Schedule not yet computed')).toBeInTheDocument();
    expect(screen.queryByText('Avg utilization')).not.toBeInTheDocument();
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
  });

  it('also triggers on a 409 from the summary alone', () => {
    heatmapMock.mockReturnValue(heatmapSuccess([person()]));
    summaryMock.mockReturnValue({ data: undefined, status: 'schedule-not-run', error: null });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByText('Schedule not yet computed')).toBeInTheDocument();
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
  });

  it('runs the scheduler from the empty-state CTA', async () => {
    heatmapMock.mockReturnValue({ data: undefined, status: 'schedule-not-run', error: null });
    renderWithProvidersAndRouter(<HeatmapPage />);

    await userEvent.click(screen.getByRole('button', { name: 'Run Scheduler' }));

    expect(triggerMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the header controls usable while the empty state is shown', () => {
    heatmapMock.mockReturnValue({ data: undefined, status: 'schedule-not-run', error: null });
    renderWithProvidersAndRouter(<HeatmapPage />);

    expect(screen.getByRole('button', { name: 'Next week' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Week window' })).toBeInTheDocument();
  });
});

describe('currentWeekMonday', () => {
  // Pin the clock and derive LOCAL expectations: a UTC `toISOString()` would
  // shift this late-evening local Sunday into the next UTC day in UTC+ zones.
  it('returns the local-calendar Monday of the current week', () => {
    const late = new Date(2026, 2, 8, 23, 30); // Sun 8 Mar 2026, 23:30 local
    expect(currentWeekMonday(late)).toBe('2026-03-02');
    const early = new Date(2026, 2, 9, 0, 15); // Mon 9 Mar 2026, 00:15 local
    expect(currentWeekMonday(early)).toBe('2026-03-09');
    const mid = new Date(2026, 2, 11, 12, 0);
    expect(currentWeekMonday(mid)).toBe('2026-03-09');
  });
});

describe('currentWeekMonday in a UTC+ zone (#2188)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not drift a day east of UTC: Mon 01:30 in Auckland is still Sunday in UTC', () => {
    vi.stubEnv('TZ', 'Pacific/Auckland'); // NZDT, UTC+13 on this date
    const instant = new Date('2026-03-08T12:30:00Z'); // Mon 9 Mar 01:30 local
    expect(instant.getDate()).toBe(9); // guard: the zone override took effect
    // The old toISOString() serialization returned 2026-03-08, the UTC Sunday, which the
    // heatmap reads as the previous week.
    expect(currentWeekMonday(instant)).toBe('2026-03-09');
  });
});

describe('HeatmapPage — week navigation east of UTC (#2188)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('requests the exact adjacent Mondays in Europe/Berlin', async () => {
    vi.stubEnv('TZ', 'Europe/Berlin');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-11T12:00:00Z')); // Wed of the week of 9 Mar
    expect(new Date().getTimezoneOffset()).toBe(-60); // guard: the zone override took effect
    projectIdMock.mockReturnValue('p1');
    heatmapMock.mockReturnValue(loadingHeatmap);
    summaryMock.mockReturnValue(loadingSummary);
    roleMock.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    renderWithProvidersAndRouter(<HeatmapPage />);
    expect(lastHeatmapArgs()[1]).toBe('2026-03-09');

    await userEvent.click(screen.getByRole('button', { name: 'Next week' }));
    expect(lastHeatmapArgs()[1]).toBe('2026-03-16');

    await userEvent.click(screen.getByRole('button', { name: 'Previous week' }));
    expect(lastHeatmapArgs()[1]).toBe('2026-03-09');
  });
});
