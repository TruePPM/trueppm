/** Who may book from the Team tab, and what the page says when they may not. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import type { RosterLoad } from '@/api/types';
import { RosterPage } from './RosterPage';

const { getMock, role, project } = vi.hoisted(() => ({
  getMock: vi.fn(),
  role: { current: { role: 200 as number | null, isLoading: false, isError: false } },
  project: { current: { is_archived: false } },
}));
vi.mock('@/api/client', () => ({ apiClient: { get: getMock, post: vi.fn() } }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p1' }));
vi.mock('@/hooks/useCurrentUserRole', () => ({ useCurrentUserRole: () => role.current }));
vi.mock('@/hooks/useProject', () => ({ useProject: () => ({ data: project.current }) }));

const ROSTER_ROW = {
  id: 'pr-1',
  project: 'p1',
  resource: 'res-1',
  resource_detail: {
    id: 'res-1',
    name: 'Alice Smith',
    job_role: 'Engineer',
    max_units: '1.00',
    calendar: null,
    skills: [],
  },
  role_title: '',
  units_override: null,
  effective_max_units: '1.00',
  notes: '',
};

const LOAD: RosterLoad = {
  start: '2026-03-02',
  end: '2026-04-26',
  weeks: 8,
  people: [
    {
      id: 'pr-1',
      resource: 'res-1',
      resource_name: 'Alice Smith',
      role_title: '',
      booking: { share_pct: 40, start: '2026-03-02', end: '2026-03-29' },
      ceiling_pct: 100,
      peak_pct: null,
      peak_week: '2026-03-09',
      over: false,
      reason: 'withheld',
      shares: [],
    },
  ],
  as_of: '2026-03-02T09:00:00Z',
  definitions: { 'allocation.load_pct': 'The served definition.' },
};

let loadFails = false;
const loadReads = () =>
  getMock.mock.calls.filter(([url]) => String(url).endsWith('/roster-load/')).length;

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <RosterPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return client;
}

beforeEach(() => {
  loadFails = false;
  role.current = { role: 200, isLoading: false, isError: false };
  project.current = { is_archived: false };
  getMock.mockReset().mockImplementation((url: string) => {
    if (!url.endsWith('/roster-load/')) return Promise.resolve({ data: { results: [ROSTER_ROW] } });
    return loadFails ? Promise.reject(new Error('down')) : Promise.resolve({ data: LOAD });
  });
});

const stepper = () =>
  screen.queryByRole('button', { name: "Increase Alice Smith's share of this project" });

describe('RosterPage: booking access', () => {
  it('lets a Resource Manager book, and says why a figure is withheld', async () => {
    renderPage();
    expect(await screen.findByText(/Withheld figures include work/)).toBeInTheDocument();
    expect(stepper()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load' })).toBeInTheDocument();
  });

  it('is read-only below Resource Manager', async () => {
    role.current = { role: 100, isLoading: false, isError: false };
    renderPage();
    expect(await screen.findByText(/needs the Resource Manager role/)).toBeInTheDocument();
    expect(stepper()).toBeNull();
  });

  it('is read-only on an archived project', async () => {
    project.current = { is_archived: true };
    renderPage();
    expect(await screen.findByText(/This project is archived/)).toBeInTheDocument();
    expect(stepper()).toBeNull();
  });

  it('does not take a failed role read as a refusal', async () => {
    role.current = { role: null, isLoading: false, isError: true };
    renderPage();
    await screen.findByText('40%');
    expect(stepper()).toBeInTheDocument();
  });

  it('keeps the people when their load cannot be read, and retries just the load', async () => {
    loadFails = true;
    renderPage();
    expect(await screen.findByText(/Couldn't load bookings and load/)).toBeInTheDocument();
    expect(screen.getByText('Alice Smith')).toBeInTheDocument();
    expect(stepper()).toBeNull();
    loadFails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('40%')).toBeInTheDocument();
  });

  it('refetches the load whenever the roster is invalidated', async () => {
    const client = renderPage();
    await screen.findByText('40%');
    const before = loadReads();
    // The key every roster, assignment and availability write already invalidates.
    await act(() => client.invalidateQueries({ queryKey: ['project-resource-pool', 'p1'] }));
    expect(loadReads()).toBe(before + 1);
  });
});
