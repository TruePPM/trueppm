import { act, fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { setFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from './ShellGate';
import { WorkPage, visibleTreeRows } from './WorkPage';
import type { WorkRow } from './workModel';

const model = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('./workModel', async (orig) => ({
  ...(await orig<typeof import('./workModel')>()),
  useWorkModel: () => model.current,
}));

const health = vi.hoisted(() => ({
  current: [] as unknown[],
  programs: {} as Record<string, unknown>,
}));
vi.mock('@/hooks/useProjectsHealthSummary', () => ({
  useProjectsHealthSummary: () => ({ data: health.current, error: null }),
}));
vi.mock('@/hooks/useProgramsHealthSummary', () => ({
  useProgramsHealthSummary: () => health.programs,
}));
vi.mock('@/features/me/ReconfirmHealthNotice', () => ({ ReconfirmHealthNotice: () => null }));

const env = vi.hoisted(() => ({ breakpoint: 'lg', off: new Set<string>() }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => env.breakpoint }));
vi.mock('@/features/capabilities/useCapabilities', () => ({
  useCapabilities: () => ({ isPathOff: (path: string) => env.off.has(path) }),
}));
// The dialogs and where each create lands are covered with the v1 rail (Sidebar.test).
vi.mock('@/features/shell/CreateWorkModals', () => ({
  CreateWorkModals: ({ dialog, onClose }: { dialog: string | null; onClose: () => void }) =>
    dialog ? (
      <button type="button" onClick={onClose}>
        close {dialog}
      </button>
    ) : null,
}));

const programs: WorkRow[] = [
  { key: 'program:pm', label: 'Platform', to: '/programs/pm/overview', kind: 'program' },
  {
    key: 'project:a',
    label: 'Atlas',
    to: '/projects/a/overview',
    indent: true,
    kind: 'project',
    parentKey: 'program:pm',
  },
  { key: 'project:s', label: 'Solo', to: '/projects/s/overview', kind: 'project' },
];
const ready = {
  rows: { pinned: [], programs },
  loading: false,
  failed: false,
  isEmpty: false,
  refetch: vi.fn(),
};

describe('visibleTreeRows', () => {
  it('hides children of a collapsed program unless searching', () => {
    const collapsed = new Set(['program:pm']);
    expect(visibleTreeRows(programs, collapsed, false).map((r) => r.label)).toEqual([
      'Platform',
      'Solo',
    ]);
    expect(visibleTreeRows(programs, collapsed, true)).toHaveLength(3);
  });
});

describe('WorkPage', () => {
  beforeEach(() => {
    localStorage.clear();
    setFeatureFlag(SHELL_V2_FLAG, true);
    model.current = ready;
    health.current = [];
    health.programs = { data: [], isLoading: false, error: null };
    env.breakpoint = 'lg';
    env.off = new Set();
  });

  it.each([
    ['New project', 'project'],
    ['New program', 'program'],
    ['Import a project from a file', 'import'],
  ])('opens and closes the %s dialog', (name, dialog) => {
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.queryByRole('button', { name: `close ${dialog}` })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(name) }));
    fireEvent.click(screen.getByRole('button', { name: `close ${dialog}` }));
    expect(screen.queryByRole('button', { name: `close ${dialog}` })).toBeNull();
  });

  it('keeps the create actions with no programs or projects, and with a failed read', () => {
    model.current = { ...ready, rows: { pinned: [], programs: [] }, isEmpty: true };
    const { unmount } = renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.getByRole('button', { name: /New project/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to Programs' })).toBeInTheDocument();
    unmount();
    model.current = { ...ready, failed: true };
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.getByRole('button', { name: /New program/ })).toBeInTheDocument();
  });

  it('links the Programs heading to the programs page', () => {
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.getByRole('link', { name: 'Programs' })).toHaveAttribute('href', '/programs');
    // The heading still names the tree.
    expect(screen.getByRole('tree', { name: 'Programs' })).toBeInTheDocument();
  });

  it('gives a phone a way to People, which the phone bar does not hold', () => {
    env.breakpoint = 'sm';
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.getByRole('link', { name: /^People/ })).toHaveAttribute('href', '/people');
  });

  it.each([
    ['on a wide screen, where the rail holds People', 'lg', []],
    ['when the area is turned off', 'sm', ['/people']],
  ])('shows no People link %s', (_why, breakpoint, off) => {
    env.breakpoint = breakpoint;
    env.off = new Set(off);
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.queryByRole('link', { name: /^People/ })).toBeNull();
  });

  it('redirects to /programs when the flag is off', () => {
    setFeatureFlag(SHELL_V2_FLAG, false);
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.queryByRole('heading', { name: 'Work' })).toBeNull();
  });

  it("shows each program's and project's own band, side by side", () => {
    health.programs = {
      ...health.programs,
      data: [{ id: 'pm', healthBand: 'at_risk', healthReason: null }],
    };
    health.current = [
      { id: 'a', healthBand: 'critical' },
      { id: 's', healthBand: 'not_computable' },
    ];
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    const names = screen.getAllByRole('treeitem').map((el) => el.textContent);
    expect(names).toEqual(['Platform ◆At risk', 'Atlas ▲Critical', 'Solo ●Not computable']);
  });

  it.each([
    ['no_projects', 'No projects yet.'],
    ['no_child_computable', 'No project has both a commitment and a forecast.'],
  ])('says why a program is not computable (%s)', (healthReason, sentence) => {
    health.programs = {
      ...health.programs,
      data: [{ id: 'pm', healthBand: 'not_computable', healthReason }],
    };
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.getAllByRole('treeitem')[0]).toHaveTextContent(
      `Platform ●Not computable${sentence}`,
    );
  });

  it('holds the place of a program badge while it loads, and claims no band', () => {
    health.programs = { data: undefined, isLoading: true, error: null };
    model.current = {
      ...ready,
      rows: {
        pinned: [],
        programs: [...programs, { ...programs[0], key: 'program:x', label: 'Shut', to: null }],
      },
    };
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    // One: the program this person cannot open has no badge to wait for.
    expect(screen.getAllByTestId('program-health-loading')).toHaveLength(1);
    expect(screen.queryByText('On track')).toBeNull();
  });

  it('says a failed health read failed, and retries it', () => {
    const refetch = vi.fn();
    health.programs = { data: undefined, isLoading: false, error: new Error('boom'), refetch };
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.getByText(/Couldn't load the health badges\./)).toBeInTheDocument();
    expect(screen.queryByText('On track')).toBeNull();
    expect(screen.getAllByRole('treeitem')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: /retry|try again/i }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('renders a tree with one tab stop and arrow-key navigation', () => {
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    const items = screen.getAllByRole('treeitem');
    expect(items.map((i) => i.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    items[0].focus();
    fireEvent.keyDown(items[0], { key: 'ArrowLeft' });
    expect(items[0]).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('treeitem', { name: 'Atlas' })).toBeNull();
    fireEvent.keyDown(items[0], { key: 'ArrowRight' });
    fireEvent.keyDown(items[0], { key: 'ArrowRight' });
    expect(screen.getByRole('treeitem', { name: 'Atlas' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('treeitem', { name: 'Atlas' }), { key: 'End' });
    expect(screen.getByRole('treeitem', { name: 'Solo' })).toHaveFocus();
  });

  it('heads a program the person cannot open with a treeitem that is not a link', () => {
    model.current = {
      ...ready,
      rows: { pinned: [], programs: [{ ...programs[0], to: null }, programs[1]] },
    };
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    const heading = screen.getByRole('treeitem', { name: 'Platform' });
    expect(heading.tagName).toBe('DIV');
    act(() => heading.focus());
    fireEvent.keyDown(heading, { key: 'ArrowRight' });
    expect(screen.getByRole('treeitem', { name: 'Atlas' })).toHaveFocus();
  });

  it('swaps the tree for the chosen grouping and remembers it', () => {
    model.current = { ...ready, projects: [{ id: 'a', name: 'Atlas', programId: null }] };
    const { unmount } = renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    const select = screen.getByRole('combobox', { name: 'Group by' });
    expect(select).toHaveValue('program');
    fireEvent.change(select, { target: { value: 'pinned' } });
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Everything else · 1' })).toBeInTheDocument();
    unmount();
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.getByRole('combobox', { name: 'Group by' })).toHaveValue('pinned');
  });

  it("opens in arranging mode from the rail's link", () => {
    model.current = {
      ...ready,
      rows: {
        pinned: [
          { key: 'pin:project:a', id: 'a', label: 'Atlas', to: '/projects/a' },
          { key: 'pin:project:s', id: 's', label: 'Solo', to: '/projects/s' },
        ],
        programs,
      },
    };
    renderWithRouter(<WorkPage />, { initialEntries: ['/work?arrange=pins'] });
    expect(screen.getByRole('button', { name: 'Move Solo up' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Done arranging pins' }));
    expect(screen.queryByRole('button', { name: 'Move Solo up' })).toBeNull();
  });

  it('shows the skeleton, the retryable error, and the empty state', () => {
    model.current = { ...ready, loading: true };
    const { unmount } = renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.queryByRole('tree')).toBeNull();
    unmount();

    model.current = { ...ready, failed: true };
    const view = renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    fireEvent.click(screen.getByRole('button', { name: /retry|try again/i }));
    expect(ready.refetch).toHaveBeenCalled();
    view.unmount();

    model.current = { ...ready, isEmpty: true, rows: { pinned: [], programs: [] } };
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.getByText('No programs or projects yet')).toBeInTheDocument();
  });
});
