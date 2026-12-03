import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { setFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { PeoplePage } from './PeoplePage';

const load = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const home = vi.hoisted(() => ({
  landing: { home: 'pm' } as { home: string },
  mutate: vi.fn(),
  isError: false,
  online: true,
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { landing: home.landing } }),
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
  definitions: { load_pct: 'Load = booked ÷ capacity.', over_allocated_count: 'x' },
};

describe('PeoplePage', () => {
  beforeEach(() => {
    localStorage.clear();
    home.landing = { home: 'pm' };
    home.isError = false;
    home.online = true;
    home.mutate.mockClear();
    setFeatureFlag(SHELL_V2_FLAG, true);
    load.current = { data, isLoading: false, isError: false, refetch: vi.fn() };
  });

  it('lands on Capacity, with the server over-capacity count and the heat map', () => {
    renderWithRouter(<PeoplePage />, { initialEntries: ['/people'] });
    expect(screen.getByRole('heading', { level: 1, name: 'People' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Capacity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('1 person over capacity');
    expect(screen.getByRole('grid', { name: 'Load by person and week' })).toBeInTheDocument();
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
    expect(screen.getByRole('tab', { name: 'Timesheets' })).toHaveAttribute('aria-selected', 'true');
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
});
