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

const health = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock('@/hooks/useProjectsHealthSummary', () => ({
  useProjectsHealthSummary: () => ({ data: health.current }),
}));
vi.mock('@/features/me/ReconfirmHealthNotice', () => ({ ReconfirmHealthNotice: () => null }));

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
  });

  it('redirects to /programs when the flag is off', () => {
    setFeatureFlag(SHELL_V2_FLAG, false);
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    expect(screen.queryByRole('heading', { name: 'Work' })).toBeNull();
  });

  it("shows each project's own band and none for a program", () => {
    health.current = [
      { id: 'a', healthBand: 'critical' },
      { id: 's', healthBand: 'not_computable' },
    ];
    renderWithRouter(<WorkPage />, { initialEntries: ['/work'] });
    const names = screen.getAllByRole('treeitem').map((el) => el.textContent);
    expect(names).toEqual(['Platform ', 'Atlas ▲Critical', 'Solo ●Not computable']);
    health.current = [];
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
