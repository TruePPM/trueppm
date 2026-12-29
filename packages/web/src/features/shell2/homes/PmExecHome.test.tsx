import { areaForPath } from '@/lib/capabilities';
import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { PmHome } from './PmHome';
import { ExecHome } from './ExecHome';

const h = vi.hoisted(() => ({
  programs: { data: undefined, isLoading: false, error: null, refetch: vi.fn() } as Record<
    string,
    unknown
  >,
  forecast: {} as Record<string, unknown>,
  projects: { data: [], isLoading: false, error: null, refetch: vi.fn() } as Record<
    string,
    unknown
  >,
  health: { data: [], error: null, refetch: vi.fn() } as Record<string, unknown>,
  healthArgs: [] as unknown[],
  blocked: { data: undefined, error: null, refetch: vi.fn() } as Record<string, unknown>,
  decisions: { decisions: [], total: 0, isLoading: false, error: null, refetch: vi.fn() } as Record<
    string,
    unknown
  >,
}));
vi.mock('./ProgramShareStatus', () => ({
  ProgramShareStatus: () => <div data-testid="share-status" />,
}));
const areas = vi.hoisted(() => ({ off: [] as string[] }));
vi.mock('@/features/capabilities/useCapabilities', () => ({
  useCapabilities: () => ({
    isPathOff: (path: string) => areas.off.includes(areaForPath(path) ?? ''),
  }),
}));
vi.mock('@/hooks/usePrograms', () => ({ usePrograms: () => h.programs }));
vi.mock('@/hooks/useProgramProjects', () => ({ useProgramProjects: () => h.projects }));
vi.mock('@/hooks/useProjectsHealthSummary', () => ({
  useProjectsHealthSummary: (args: unknown) => {
    h.healthArgs.push(args);
    return h.health;
  },
}));
vi.mock('@/hooks/useBlockedRollup', () => ({ useProjectBlocked: () => h.blocked }));
vi.mock('./useProgramForecast', () => ({ useProgramForecast: () => h.forecast }));
vi.mock('@/features/programs/decisions/useProgramDecisions', () => ({
  useProgramDecisions: () => h.decisions,
}));
vi.mock('@/features/charts', () => ({
  SCurveChart: () => <div data-testid="scurve" />,
  forecastToSCurveProps: () => ({}),
}));

const programs = [
  { id: 'a', name: 'Alpha', code: 'alpha' },
  { id: 'b', name: 'Beta', code: 'beta' },
];
const ready = {
  hero: {
    kind: 'ready',
    p80: '2026-12-07',
    asOf: null,
    definition: 'Server sentence.',
    driverProjectId: 'p1',
    projectsWithoutForecast: 0,
    projectsWithStaleForecast: 0,
    staleLine: null,
  },
  rollup: { refetch: vi.fn() },
  driverId: 'p1',
  mc: { data: { p80: '2026-12-07', p80DeltaVsCommitmentDays: 2 }, isLoading: false, error: null },
};

beforeEach(() => {
  h.programs = { data: programs, isLoading: false, error: null, refetch: vi.fn() };
  h.forecast = ready;
  h.health = { data: [], error: null, refetch: vi.fn() };
  h.healthArgs = [];
  h.projects = {
    data: [{ id: 'p1', name: 'Atlas' }],
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  };
  h.blocked = { data: { count: 0, blocked: [], truncated: false }, error: null, refetch: vi.fn() };
  h.decisions = { decisions: [], total: 0, isLoading: false, error: null, refetch: vi.fn() };
});

describe('PmHome', () => {
  it('loading and error states, never an empty home', () => {
    h.programs = { data: undefined, isLoading: true, error: null, refetch: vi.fn() };
    const { unmount } = renderWithRouter(<PmHome />);
    expect(screen.queryByText('No programs yet')).toBeNull();
    unmount();
    h.programs = { data: undefined, isLoading: false, error: new Error('x'), refetch: vi.fn() };
    renderWithRouter(<PmHome />);
    expect(screen.getByText("Couldn't load your programs.")).toBeInTheDocument();
  });

  it('empty state when the person has no programs', () => {
    h.programs = { data: [], isLoading: false, error: null, refetch: vi.fn() };
    renderWithRouter(<PmHome />);
    expect(screen.getByText('No programs yet')).toBeInTheDocument();
  });

  it('skips a program the person cannot open', () => {
    const closed = { id: 'z', name: 'Aardvark', code: 'aard', my_role: null };
    h.programs = { data: [closed, ...programs], isLoading: false, error: null, refetch: vi.fn() };
    const { unmount } = renderWithRouter(<PmHome />);
    expect(screen.getByRole('heading', { name: /Forecast · Alpha/ })).toBeInTheDocument();
    expect(screen.queryByText('Aardvark')).toBeNull();
    unmount();
    renderWithRouter(<ExecHome initialProgramId="z" />);
    expect(screen.queryByText('Aardvark')).toBeNull();
  });

  it('renders the forecast hero, focus cards and the project table from server facts', () => {
    h.blocked = {
      data: { count: 2, blocked: [{ title: 'Waiting on vendor' }], truncated: false },
      error: null,
      refetch: vi.fn(),
    };
    renderWithRouter(<PmHome />);
    expect(screen.getByRole('heading', { name: /Forecast · Alpha/ })).toBeInTheDocument();
    expect(screen.getByTestId('scurve')).toBeInTheDocument();
    expect(screen.getAllByText('2d past commitment').length).toBeGreaterThan(0);
    expect(screen.getByText('P80 is 2 working days past commitment.')).toBeInTheDocument();
    expect(screen.getByText('2 blocked in Atlas')).toBeInTheDocument();
    expect(screen.getByText('Longest waiting: Waiting on vendor')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Projects in this program' })).toBeInTheDocument();
    expect(screen.getByText('Nothing is waiting on a decision.')).toBeInTheDocument();
  });

  it('says the program P80 rests on a stale forecast (#2408)', () => {
    h.forecast = {
      ...ready,
      hero: {
        ...ready.hero,
        projectsWithStaleForecast: 1,
        staleLine: '1 forecast is out of date.',
      },
    };
    renderWithRouter(<PmHome />);
    expect(screen.getByText('1 forecast is out of date.')).toBeInTheDocument();
  });

  it('shows the rollup reason instead of a date when the program has no forecast', () => {
    h.forecast = {
      ...ready,
      hero: { kind: 'none', reason: 'No project has a forecast yet' },
      driverId: undefined,
      mc: { data: undefined, isLoading: false, error: null },
    };
    renderWithRouter(<PmHome />);
    expect(screen.getByText('No project has a forecast yet')).toBeInTheDocument();
    expect(screen.queryByTestId('scurve')).toBeNull();
  });

  it('offers no Deliver link while the Agile area is off', () => {
    h.blocked = {
      data: { count: 1, blocked: [{ title: 'Waiting on vendor' }], truncated: false },
      error: null,
      refetch: vi.fn(),
    };
    areas.off = ['agile'];
    renderWithRouter(<PmHome />);
    expect(screen.getByText('1 blocked in Atlas')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open in Deliver' })).not.toBeInTheDocument();
    areas.off = [];
  });

  const sprint = {
    id: 's1',
    name: 'Sprint 7',
    goal: 'Ship checkout',
    finishDate: '2026-06-18',
    daysLeft: null,
    endedNotClosed: true,
    addedAfterStart: 2,
    pendingAdditions: 0,
  };
  const healthRow = (activeSprints: unknown[]) => ({
    data: [
      { id: 'p1', healthBand: 'at_risk', sprintState: { iterationLabel: 'Sprint', activeSprints } },
    ],
    error: null,
    refetch: vi.fn(),
  });

  it('states the running sprint under its project and links it to the Board', () => {
    h.health = healthRow([sprint]);
    renderWithRouter(<PmHome />);
    expect(h.healthArgs).toContainEqual({ sprintState: true });
    const link = screen.getByRole('link', { name: /^Atlas, Sprint 7/ });
    expect(link).toHaveAccessibleName(
      'Atlas, Sprint 7 · ended Jun 18, still open · 2 items added after start',
    );
    expect(link).toHaveAttribute('href', '/projects/p1/board?sprint=s1');
    expect(screen.getByText(/Ship checkout/)).toHaveAttribute('title', 'Ship checkout');
    expect(screen.queryByRole('button', { name: /goal/i })).toBeNull();
  });

  it('opens a goal that does not fit from the keyboard and closes it again', () => {
    h.health = healthRow([sprint]);
    const wide = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(900);
    renderWithRouter(<PmHome />);
    wide.mockRestore();
    const more = screen.getByRole('button', { name: 'Full goal for Atlas' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the facts but drops the Board link while the Agile area is off', () => {
    h.health = healthRow([sprint]);
    areas.off = ['agile'];
    renderWithRouter(<PmHome />);
    expect(screen.getByText('Sprint 7')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Sprint 7/ })).toBeNull();
    areas.off = [];
  });

  it('a failed health read is an error with retry, never "no sprint running"', () => {
    const refetch = vi.fn();
    h.health = { data: undefined, error: new Error('x'), refetch };
    renderWithRouter(<PmHome />);
    expect(screen.getByText("Couldn't load project health and sprints.")).toBeInTheDocument();
    expect(screen.queryByText(/running/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(refetch).toHaveBeenCalled();
  });

  it('switches program in the view only', () => {
    renderWithRouter(<PmHome />);
    fireEvent.change(screen.getByLabelText('Program'), { target: { value: 'b' } });
    expect(screen.getByRole('heading', { name: /Forecast · Beta/ })).toBeInTheDocument();
  });
});

describe('ExecHome', () => {
  it('opens on the server-chosen program and switches it without storing anything', () => {
    renderWithRouter(<ExecHome initialProgramId="a" />);
    expect(screen.getByRole('heading', { name: /Forecast · Alpha/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Program'), { target: { value: 'b' } });
    expect(screen.getByRole('heading', { name: /Forecast · Beta/ })).toBeInTheDocument();
  });

  it('opens on the switcher empty state when the server chose no program', () => {
    renderWithRouter(<ExecHome initialProgramId={null} />);
    expect(screen.getByRole('heading', { name: 'Choose a program' })).toBeInTheDocument();
    expect(screen.queryByTestId('scurve')).toBeNull();
  });

  it('says so when the viewer can see no programs, and errors with retry', () => {
    h.programs = { data: [], isLoading: false, error: null, refetch: vi.fn() };
    const { unmount } = renderWithRouter(<ExecHome initialProgramId={null} />);
    expect(screen.getByRole('heading', { name: 'No programs to show' })).toBeInTheDocument();
    unmount();
    h.programs = { data: undefined, isLoading: false, error: new Error('x'), refetch: vi.fn() };
    renderWithRouter(<ExecHome initialProgramId="a" />);
    expect(screen.getByText("Couldn't load your programs.")).toBeInTheDocument();
  });

  it('neither asks for sprint facts nor shows them', () => {
    h.health = {
      data: [
        {
          id: 'p1',
          healthBand: 'at_risk',
          sprintState: { iterationLabel: 'Sprint', activeSprints: [] },
        },
      ],
      error: null,
      refetch: vi.fn(),
    };
    renderWithRouter(<ExecHome initialProgramId="a" />);
    expect(h.healthArgs).not.toContainEqual({ sprintState: true });
    expect(screen.queryByText(/sprint/i)).toBeNull();
  });

  it('lists awaiting decisions and has no cross-program rollup', () => {
    h.decisions = {
      decisions: [
        { id: 'd1', title: 'Approve sandbox', owner_detail: null, due_date: '2026-12-01' },
      ],
      total: 1,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    };
    renderWithRouter(<ExecHome initialProgramId="a" />);
    expect(screen.getByText('Approve sandbox')).toBeInTheDocument();
    expect(screen.queryByText(/all programs/i)).toBeNull();
  });
});
