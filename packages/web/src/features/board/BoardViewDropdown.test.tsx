import { type ComponentProps, type ReactNode } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BoardViewDropdown } from './BoardViewDropdown';
import * as savedViewsHook from '@/hooks/useBoardSavedViews';
import * as labelsHook from '@/hooks/useLabels';
import type { BoardViewConfig } from '@/hooks/useBoardSavedViews';
import * as roleHook from '@/hooks/useCurrentUserRole';
import { ROLE_MEMBER, ROLE_SCHEDULER, ROLE_VIEWER } from '@/lib/roles';
import { auditDialogsAfterEach } from '@/test/a11y';

/** The wire config behind each fixture; only its home matters to this menu. */
const BOARD_SAVED = { home_view: 'board' } as savedViewsHook.ApiViewConfig;

auditDialogsAfterEach();

const DEFAULT_CONFIG: BoardViewConfig = {
  sort: 'priority',
  showWip: true,
  showColTints: true,
  evmMode: 'off',
  showCost: false,
  riskLinkedOnly: false,
};

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function renderDropdown(overrides: Partial<ComponentProps<typeof BoardViewDropdown>> = {}) {
  const onApply = vi.fn();
  render(
    <BoardViewDropdown
      projectId="proj-1"
      currentConfig={DEFAULT_CONFIG}
      activeViewId={null}
      onApply={onApply}
      {...overrides}
    />,
    { wrapper },
  );
  return { onApply };
}

function mockRole(role: number | null, isError = false) {
  vi.spyOn(roleHook, 'useCurrentUserRole').mockReturnValue({
    role,
    isError,
  } as unknown as ReturnType<typeof roleHook.useCurrentUserRole>);
}

beforeEach(() => {
  mockRole(ROLE_MEMBER);
  // The saved-view meta line resolves label ids against the project catalog
  // (#2394) — never the board's card-derived name map.
  vi.spyOn(labelsHook, 'useLabels').mockReturnValue({
    data: [
      {
        id: 'l-live',
        name: 'Needs review',
        color: 'amber',
        position: 0,
        serverVersion: 1,
        taskCount: 3,
      },
    ],
  } as unknown as ReturnType<typeof labelsHook.useLabels>);
  vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
    views: [],
    isLoaded: true,
    isError: false,
    refetch: vi.fn(),
    isLoading: false,
    create: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
      typeof savedViewsHook.useBoardSavedViews
    >['create'],
    update: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
      typeof savedViewsHook.useBoardSavedViews
    >['update'],
    remove: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
      typeof savedViewsHook.useBoardSavedViews
    >['remove'],
  });
});

describe('BoardViewDropdown', () => {
  it('renders "View" button when no view is active', () => {
    renderDropdown();
    expect(screen.getByRole('button', { name: /board view: view/i })).toBeInTheDocument();
  });

  it('shows active view name in button when a built-in is active', () => {
    renderDropdown({ activeViewId: 'at-risk' });
    expect(screen.getByRole('button', { name: /board view: at risk/i })).toBeInTheDocument();
  });

  it('opens menu on button click', () => {
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('clamps the menu to the viewport instead of clipping when the trigger sits near the right edge (#3703)', () => {
    // The old `left-0` CSS anchor never accounted for available room, so a
    // trigger near the right edge of a narrow toolbar rendered the popover
    // with its right edge pushed past the viewport — clipped by the
    // viewport/clipping ancestor.
    vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 1150,
      y: 100,
      top: 100,
      bottom: 128,
      left: 1150,
      right: 1220,
      width: 70,
      height: 28,
      toJSON: () => {},
    });
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    const menu = screen.getByRole('menu');
    const left = Number.parseFloat(menu.style.left);
    // rect.left (1150) + width (220) = 1370, past the default 1024px jsdom
    // viewport — clamped to `vw - width - margin` = 1024 - 220 - 8 = 796.
    expect(left).toBe(796);
    expect(left + 220).toBeLessThanOrEqual(1024);
  });

  it('lists all four built-in views', () => {
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.getByText('At risk')).toBeInTheDocument();
    expect(screen.getByText('🔴 Critical path')).toBeInTheDocument();
    expect(screen.getByText('📅 This week')).toBeInTheDocument();
    expect(screen.getByText('👤 My work')).toBeInTheDocument();
  });

  it('calls onApply with correct config when a built-in view is clicked', () => {
    const { onApply } = renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    fireEvent.click(screen.getByText('At risk'));
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({ riskLinkedOnly: true }),
      'at-risk',
    );
  });

  it('calls onApply with cpOnly for critical path view', () => {
    const { onApply } = renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    fireEvent.click(screen.getByText('🔴 Critical path'));
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({ cpOnly: true }),
      'critical-path',
    );
  });

  it('calls onApply with null to clear active view', () => {
    const { onApply } = renderDropdown({ activeViewId: 'at-risk' });
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    fireEvent.click(screen.getByText('Clear view'));
    expect(onApply).toHaveBeenCalledWith({}, null);
  });

  it('shows saved views when present', () => {
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: [
        {
          id: 'sv-1',
          name: 'Sprint 7',
          config: DEFAULT_CONFIG,
          saved: BOARD_SAVED,
          schemaVersion: 1,
          createdBy: 7,
          serverVersion: 1,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['create'],
      update: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['update'],
      remove: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['remove'],
    });
    renderDropdown({ currentUserId: '7' });
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.getByText('Sprint 7')).toBeInTheDocument();
    // #3508: a flex-1 row button whose child truncates must carry min-w-0, or a long
    // saved-view name widens the menu past its container (measured 1045px in a
    // 200px row in Chromium before the clamp).
    expect(screen.getByText('Sprint 7').closest('button')).toHaveClass('flex-1', 'min-w-0');
  });

  it('lists only views saved on a Board, including ones saved before homes (ADR-1795)', () => {
    const view = (id: string, name: string, saved: object) => ({
      id,
      name,
      config: DEFAULT_CONFIG,
      saved: saved as savedViewsHook.ApiViewConfig,
      schemaVersion: 4,
      createdBy: 7,
      serverVersion: 1,
      createdAt: '',
      updatedAt: '',
    });
    const noop = { mutate: vi.fn(), isPending: false };
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: [
        view('a', 'Old board view', {}),
        view('b', 'Board view', { home_view: 'board' }),
        view('c', 'Grid view', { home_view: 'grid' }),
      ],
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: noop,
      update: noop,
      remove: noop,
    } as unknown as ReturnType<typeof savedViewsHook.useBoardSavedViews>);
    renderDropdown({ currentUserId: '7' });
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.getByText('Old board view')).toBeInTheDocument();
    expect(screen.getByText('Board view')).toBeInTheDocument();
    expect(screen.queryByText('Grid view')).not.toBeInTheDocument();
  });

  it('reveals the saved-view delete button on keyboard focus, not only on hover (rule 417, #3619)', () => {
    // `opacity-0 group-hover:opacity-100` alone leaves the delete "×" button
    // invisible to a keyboard user who Tabs onto it without hovering — a
    // `focus:` (or `focus-within:`/`group-focus-within:`) counterpart is
    // required so the control becomes visible on focus too, not only on
    // :hover.
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: [
        {
          id: 'sv-1',
          name: 'Sprint 7',
          config: DEFAULT_CONFIG,
          saved: BOARD_SAVED,
          schemaVersion: 1,
          createdBy: 7,
          serverVersion: 1,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['create'],
      update: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['update'],
      remove: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['remove'],
    });
    renderDropdown({ currentUserId: '7' });
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    const deleteButton = screen.getByLabelText('Delete view "Sprint 7"');
    expect(deleteButton.className).toContain('opacity-0');
    expect(deleteButton.className).toContain('group-hover:opacity-100');
    expect(deleteButton.className).toContain('focus:opacity-100');
    // Touch has no hover: the × must be revealed below md (#4620).
    expect(deleteButton.className).toContain('max-md:opacity-100');
  });

  it('confirms before deleting a saved view (#4620)', () => {
    const mutate = vi.fn();
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: [
        {
          id: 'sv-1',
          name: 'Sprint 7',
          config: DEFAULT_CONFIG,
          saved: BOARD_SAVED,
          schemaVersion: 1,
          createdBy: 7,
          serverVersion: 1,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['create'],
      update: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['update'],
      remove: { mutate, isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['remove'],
    });
    renderDropdown({ currentUserId: '7' });
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    fireEvent.click(screen.getByLabelText('Delete view "Sprint 7"'));
    expect(mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    fireEvent.click(screen.getByLabelText('Delete view "Sprint 7"'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete view' }));
    expect(mutate).toHaveBeenCalledWith('sv-1', expect.any(Object));
  });

  it('matches the integer createdBy against the string /auth/me id, and hides delete for another user (#4290)', () => {
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: [
        {
          id: 'sv-mine',
          name: 'Mine',
          config: DEFAULT_CONFIG,
          saved: BOARD_SAVED,
          schemaVersion: 1,
          createdBy: 7,
          serverVersion: 1,
          createdAt: '',
          updatedAt: '',
        },
        {
          id: 'sv-theirs',
          name: 'Theirs',
          config: DEFAULT_CONFIG,
          saved: BOARD_SAVED,
          schemaVersion: 1,
          createdBy: 8,
          serverVersion: 1,
          createdAt: '',
          updatedAt: '',
        },
      ],
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: { mutate: vi.fn(), isPending: false },
      update: { mutate: vi.fn(), isPending: false },
      remove: { mutate: vi.fn(), isPending: false },
    } as unknown as ReturnType<typeof savedViewsHook.useBoardSavedViews>);
    renderDropdown({ currentUserId: '7' });
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.getByLabelText('Delete view "Mine"')).toBeInTheDocument();
    expect(screen.queryByLabelText('Delete view "Theirs"')).not.toBeInTheDocument();
  });

  it('applies saved view on click', () => {
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: [
        {
          id: 'sv-1',
          name: 'Sprint 7',
          config: { ...DEFAULT_CONFIG, showCost: true },
          saved: BOARD_SAVED,
          schemaVersion: 1,
          createdBy: 7,
          serverVersion: 1,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['create'],
      update: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['update'],
      remove: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['remove'],
    });
    const { onApply } = renderDropdown({ currentUserId: '7' });
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    fireEvent.click(screen.getByText('Sprint 7'));
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ showCost: true }), 'sv-1');
  });

  it('shows save view input after clicking "Save current view…"', () => {
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    fireEvent.click(screen.getByText('+ Save current view…'));
    expect(screen.getByRole('dialog', { name: /save current view/i })).toBeInTheDocument();
    expect(screen.getByLabelText('View name')).toBeInTheDocument();
  });

  it('saves a new view when name is entered and Save clicked', async () => {
    const mutateMock = vi.fn();
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: [],
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: { mutate: mutateMock, isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['create'],
      update: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['update'],
      remove: { mutate: vi.fn(), isPending: false } as unknown as ReturnType<
        typeof savedViewsHook.useBoardSavedViews
      >['remove'],
    });
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    fireEvent.click(screen.getByText('+ Save current view…'));
    fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'My new view' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => {
      expect(mutateMock).toHaveBeenCalledWith(
        { name: 'My new view', config: DEFAULT_CONFIG },
        expect.any(Object),
      );
    });
  });
});

describe('saved-view meta line (#2394, frame D1)', () => {
  function withView(labels: string[]) {
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: [
        {
          id: 'v1',
          name: 'Q3 triage',
          config: {
            ...DEFAULT_CONFIG,
            filters: { assignees: ['a', 'b'], priority: ['high'], due: [], labels },
          },
          saved: BOARD_SAVED,
          schemaVersion: 3,
          createdBy: null,
          serverVersion: 1,
          createdAt: '',
          updatedAt: '',
        },
      ],
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: { mutate: vi.fn(), isPending: false },
      update: { mutate: vi.fn(), isPending: false },
      remove: { mutate: vi.fn(), isPending: false },
    } as unknown as ReturnType<typeof savedViewsHook.useBoardSavedViews>);
  }

  it('shows what the view filters BEFORE it is opened', async () => {
    withView(['l-live']);
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /Board view/ }));

    await waitFor(() => expect(screen.getByText('Owner: 2')).toBeInTheDocument());
    expect(screen.getByText('Priority: High')).toBeInTheDocument();
    // The label appears by NAME with its swatch, not as a bare id.
    expect(screen.getByText('Needs review')).toBeInTheDocument();
  });

  it('tombstones a label the catalog no longer has', async () => {
    withView(['l-live', 'l-gone']);
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /Board view/ }));

    await waitFor(() => expect(screen.getByTestId('deleted-label-l-gone')).toBeInTheDocument());
    // Anonymous by construction: the catalog omits deleted rows, and resolving
    // the name any wider would leak across projects.
    expect(screen.getByText('Deleted label')).toBeInTheDocument();
  });

  it('carries the same content in the accessible name of the row', async () => {
    withView(['l-gone']);
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /Board view/ }));

    await waitFor(() =>
      expect(
        screen.getByRole('menuitem', { name: /Q3 triage.*1 deleted label, not applied/ }),
      ).toBeInTheDocument(),
    );
  });
});

describe('BoardViewDropdown delete gate (#4595)', () => {
  function withTwoViews() {
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: ['Mine', 'Theirs'].map((name, i) => ({
        id: `sv-${name}`,
        name,
        config: DEFAULT_CONFIG,
        saved: BOARD_SAVED,
        schemaVersion: 1,
        createdBy: i === 0 ? 7 : 8,
        serverVersion: 1,
        createdAt: '',
        updatedAt: '',
      })),
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: { mutate: vi.fn(), isPending: false },
      update: { mutate: vi.fn(), isPending: false },
      remove: { mutate: vi.fn(), isPending: false },
    } as unknown as ReturnType<typeof savedViewsHook.useBoardSavedViews>);
  }
  function open() {
    renderDropdown({ currentUserId: '7' });
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
  }

  it('hides delete from a creator demoted to Viewer', () => {
    mockRole(ROLE_VIEWER);
    withTwoViews();
    open();
    expect(screen.queryByLabelText('Delete view "Mine"')).not.toBeInTheDocument();
  });

  it('shows delete to a Member on their own view only', () => {
    mockRole(ROLE_MEMBER);
    withTwoViews();
    open();
    expect(screen.getByLabelText('Delete view "Mine"')).toBeInTheDocument();
    expect(screen.queryByLabelText('Delete view "Theirs"')).not.toBeInTheDocument();
  });

  it('shows delete to a Scheduler on a view they did not create', () => {
    mockRole(ROLE_SCHEDULER);
    withTwoViews();
    open();
    expect(screen.getByLabelText('Delete view "Theirs"')).toBeInTheDocument();
  });

  it('hides delete from a Member on a view with no recorded creator, shows it to a Scheduler', () => {
    vi.spyOn(savedViewsHook, 'useBoardSavedViews').mockReturnValue({
      views: [
        {
          id: 'sv-null',
          name: 'Orphan',
          config: DEFAULT_CONFIG,
          saved: BOARD_SAVED,
          schemaVersion: 1,
          createdBy: null,
          serverVersion: 1,
          createdAt: '',
          updatedAt: '',
        },
      ],
      isLoaded: true,
      isError: false,
      refetch: vi.fn(),
      isLoading: false,
      create: { mutate: vi.fn(), isPending: false },
      update: { mutate: vi.fn(), isPending: false },
      remove: { mutate: vi.fn(), isPending: false },
    } as unknown as ReturnType<typeof savedViewsHook.useBoardSavedViews>);
    mockRole(ROLE_MEMBER);
    const { unmount } = render(
      <BoardViewDropdown
        projectId="proj-1"
        currentConfig={DEFAULT_CONFIG}
        activeViewId={null}
        onApply={vi.fn()}
        currentUserId="7"
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.queryByLabelText('Delete view "Orphan"')).not.toBeInTheDocument();
    unmount();
    mockRole(ROLE_SCHEDULER);
    renderDropdown({ currentUserId: '7' });
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.getByLabelText('Delete view "Orphan"')).toBeInTheDocument();
  });

  it('keeps the creator delete when the role read FAILED (unsettled, not denial)', () => {
    mockRole(null, true);
    withTwoViews();
    open();
    expect(screen.getByLabelText('Delete view "Mine"')).toBeInTheDocument();
    expect(screen.queryByLabelText('Delete view "Theirs"')).not.toBeInTheDocument();
  });

  it('hides the delete while the role is still loading', () => {
    mockRole(null, false);
    withTwoViews();
    open();
    expect(screen.queryByLabelText('Delete view "Mine"')).not.toBeInTheDocument();
  });

  it('hides "Save current view" from a Viewer and while loading, shows it to a Member', () => {
    mockRole(ROLE_VIEWER);
    const first = render(
      <BoardViewDropdown
        projectId="proj-1"
        currentConfig={DEFAULT_CONFIG}
        activeViewId={null}
        onApply={vi.fn()}
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.queryByRole('menuitem', { name: /Save current view/ })).toBeNull();
    first.unmount();

    mockRole(null, false);
    const second = render(
      <BoardViewDropdown
        projectId="proj-1"
        currentConfig={DEFAULT_CONFIG}
        activeViewId={null}
        onApply={vi.fn()}
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.queryByRole('menuitem', { name: /Save current view/ })).toBeNull();
    second.unmount();

    mockRole(ROLE_MEMBER);
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.getByRole('menuitem', { name: /Save current view/ })).toBeInTheDocument();
  });

  it('still offers "Save current view" when the role read failed', () => {
    mockRole(null, true);
    renderDropdown();
    fireEvent.click(screen.getByRole('button', { name: /board view/i }));
    expect(screen.getByRole('menuitem', { name: /Save current view/ })).toBeInTheDocument();
  });
});
