import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { setFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { areaForPath } from '@/lib/capabilities';
import { registry } from '@/lib/widget-registry';
import { PeoplePage } from './PeoplePage';

const areas = vi.hoisted(() => ({ off: [] as string[] }));
vi.mock('@/features/capabilities/useCapabilities', () => ({
  useCapabilities: () => ({
    off: new Set(areas.off),
    isPathOff: (path: string) => areas.off.includes(areaForPath(path) ?? ''),
  }),
}));

const load = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const home = vi.hoisted(() => ({
  landing: { home: 'pm' } as { home: string },
  mutate: vi.fn(),
  isError: false,
  online: true,
  me: {} as Record<string, unknown>,
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { landing: home.landing, ...home.me }, isLoading: false }),
}));
vi.mock('@/hooks/useHomeOverride', () => ({
  useUpdateHomeOverride: () => ({ mutate: home.mutate, isPending: false, isError: home.isError }),
}));
vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: () => home.online }));
vi.mock('@/hooks/usePeopleLoad', () => ({ usePeopleLoad: () => load.current }));
vi.mock('@/features/timesheet/TimesheetApprovalQueue', () => ({
  TimesheetApprovalQueue: () => <div>queue-surface</div>,
}));
vi.mock('@/features/resources/ResourcesPage', () => ({
  ResourcesPage: () => <div>directory-surface</div>,
}));

vi.mock('./rates/RatesPanel', () => ({
  RatesPanel: ({ isAdmin }: { isAdmin: boolean }) => (
    <div>rates-surface admin={String(isAdmin)}</div>
  ),
}));
vi.mock('./rates/GrantsPanel', () => ({ GrantsPanel: () => <div>grants-surface</div> }));

const GRANT = { scope_all: true, granted_by_name: 'Dana M.', granted_at: '2026-11-03T10:00:00Z' };
const tabNames = () => screen.getAllByRole('tab').map((t) => t.textContent);

const data = {
  as_of: new Date().toISOString(),
  window: { start: '2026-03-02', end: '2026-03-08' },
  weeks: ['2026-03-02'],
  scope: {
    project_count: 1,
    withheld_project_count: 0,
    capacity_withheld_project_count: 0,
    program_id: null,
  },
  people: [
    {
      resource_id: 'r1',
      name: 'Alice Lee',
      initials: 'AL',
      job_role: '',
      overallocated: true,
      peak_load_pct: 130,
      project_count: 1,
      cells: [{ week_start: '2026-03-02', load_pct: 130, overallocated: true, reason: null }],
    },
  ],
  over_allocated_count: 1,
  reason: null,
  definitions: { load_pct: 'Load = days counted ÷ capacity.', over_allocated_count: 'x' },
};

describe('PeoplePage', () => {
  beforeEach(() => {
    localStorage.clear();
    areas.off = [];
    home.landing = { home: 'pm' };
    home.me = { workspace_role: 100 };
    home.isError = false;
    home.online = true;
    home.mutate.mockClear();
    setFeatureFlag(SHELL_V2_FLAG, true);
    load.current = { data, isLoading: false, isError: false, refetch: vi.fn() };
  });

  it('keeps only the approval queue while Resources is off and Time & cost is on', async () => {
    areas.off = ['resources'];
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people?view=timesheets'] });
    expect(await screen.findByText('queue-surface')).toBeInTheDocument();
    expect(tabNames()).toEqual(['Timesheets']);
    expect(screen.queryByRole('button', { name: 'Make this my home' })).not.toBeInTheDocument();
  });

  it('hides the Timesheets tab while Time & cost is off', () => {
    areas.off = ['time_cost'];
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(tabNames()).toContain('Capacity');
    expect(tabNames()).not.toContain('Timesheets');
  });

  it('lands on Capacity, with the server over-capacity count and the heat map', () => {
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(screen.getByRole('heading', { level: 1, name: 'People' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Capacity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('1 resource over capacity');
    expect(screen.getByRole('grid', { name: 'Load by resource and week' })).toBeInTheDocument();
  });

  it('keeps the roster as its own Directory tab', async () => {
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    fireEvent.click(screen.getByRole('tab', { name: 'Directory' }));
    expect(await screen.findByText('directory-surface')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Directory' })).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps Capacity first and puts Timesheets third (#4812)', async () => {
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Capacity',
      'Directory',
      'Timesheets',
    ]);
    fireEvent.click(screen.getByRole('tab', { name: 'Timesheets' }));
    expect(await screen.findByText('queue-surface')).toBeInTheDocument();
  });

  it('arrow keys cycle through all three tabs', () => {
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Capacity' }), { key: 'ArrowLeft' });
    expect(screen.getByRole('tab', { name: 'Timesheets' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('opens the Directory from ?view=directory', async () => {
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people?view=directory'] });
    expect(await screen.findByText('directory-surface')).toBeInTheDocument();
  });

  it('renders nothing of v2 with the flag off (redirects to the v1 catalog)', () => {
    setFeatureFlag(SHELL_V2_FLAG, false);
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('"Make this my home" sets the same field as the Preferences toggle (home_override = rm)', () => {
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    fireEvent.click(screen.getByRole('button', { name: 'Make this my home' }));
    expect(home.mutate).toHaveBeenCalledWith('rm');
  });

  it('reads as a status once capacity is already the home', () => {
    home.landing = { home: 'rm' };
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(screen.queryByRole('button', { name: 'Make this my home' })).toBeNull();
    expect(screen.getByText('Capacity is your home screen.')).toBeInTheDocument();
  });

  it('says so when the save fails, and is disabled offline', () => {
    home.isError = true;
    home.online = false;
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t save your home screen');
    expect(screen.getByRole('button', { name: 'Make this my home' })).toBeDisabled();
  });

  it('shows a workspace admin every tab, in the one order', async () => {
    home.me = { workspace_role: 300 };
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(tabNames()).toEqual(['Capacity', 'Directory', 'Rates', 'Timesheets', 'Grants']);
    expect(screen.getByRole('tab', { name: 'Capacity' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: 'Rates' }));
    expect(await screen.findByText('rates-surface admin=true')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Grants' }));
    expect(await screen.findByText('grants-surface')).toBeInTheDocument();
  });

  it('shows a Rate editor Rates but not Grants', async () => {
    home.me = { workspace_role: 100, rate_editor_grant: GRANT };
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people?view=rates'] });
    expect(tabNames()).toEqual(['Capacity', 'Directory', 'Rates', 'Timesheets']);
    expect(await screen.findByText('rates-surface admin=false')).toBeInTheDocument();
  });

  it('hides Rates from a member, and a link to it says who can help', () => {
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people?view=rates'] });
    expect(tabNames()).toEqual(['Capacity', 'Directory', 'Timesheets']);
    expect(screen.getByRole('tabpanel', { name: 'Rates' })).toHaveTextContent(
      'Only workspace admins and Rate editors can see rates.',
    );
    expect(screen.queryByText(/rates-surface/)).toBeNull();
    // The tab strip still has one tab stop although no visible tab is selected.
    expect(screen.getByRole('tab', { name: 'Capacity' })).toHaveAttribute('tabindex', '0');
  });

  it('keeps Grants from a Rate editor who opens the link', () => {
    home.me = { workspace_role: 100, rate_editor_grant: GRANT };
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people?view=grants'] });
    expect(screen.queryByText('grants-surface')).toBeNull();
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Only workspace admins');
  });

  it('hosts the nav.portfolio_section slot: nothing until something registers (ADR-1298)', () => {
    const bare = renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(screen.queryByText('ee-portfolio-slot')).toBeNull();
    bare.unmount();

    registry.register('nav.portfolio_section', {
      id: 'test-portfolio-slot',
      priority: 10,
      component: () => <a href="/portfolio">ee-portfolio-slot</a>,
    });
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(screen.getByRole('link', { name: 'ee-portfolio-slot' })).toBeInTheDocument();
  });
});
