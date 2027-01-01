import { act, fireEvent, screen, within, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest';
import { renderWithProvidersAndRouter, renderWithRouter } from '@/test/utils';
import { useNavigate } from 'react-router';
import type { MatchParams } from '@/test/fakeTaskMatch';
import type { TaskMatch } from '@/components/filters/shared/useTaskMatch';
import type { Task } from '@/types';
import { useDeleteSession } from '@/features/taskDelete/deleteSession';
import { Board2Page } from './Board2Page';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// Real ids are UUIDs, and the shared filter refuses anything else.
const { KAY, ANA, LEGAL, GONE } = vi.hoisted(() => ({
  KAY: '11111111-1111-4111-8111-111111111111',
  ANA: '22222222-2222-4222-8222-222222222222',
  LEGAL: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  GONE: '33333333-3333-4333-8333-333333333333',
}));
const h = vi.hoisted(() => ({
  tasks: [] as unknown[],
  error: null as Error | null,
  isLoading: false,
  online: true,
  move: vi.fn(),
  onDemoRefusal: undefined as ((message: string) => void) | undefined,
  create: vi.fn(),
  promote: vi.fn(),
  role: 3 as number | null,
  desktop: true,
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
  toastAction: vi.fn(),
  exportPdf: vi.fn((_node?: unknown, _opts?: { destination?: string }) => Promise.resolve()),
  offline: vi.fn(),
  sprintId: null as string | null,
  sprintClosed: false,
  sprintStateUnknown: false,
  sprintsRead: { isLoading: false, error: null as Error | null, empty: false },
  realScope: false,
  setSprint: vi.fn(),
  match: null as unknown,
  views: undefined as unknown,
  iterationLabel: undefined as string | undefined,
  memberRole: 200 as number,
  demoReadOnly: false,
  projectId: 'p1',
  roleLoading: false,
  patchViews: vi.fn(),
  saveColumns: vi.fn((_columns: { status: string; wipLimit: number | null }[]) =>
    Promise.resolve(),
  ),
  configFailed: false,
  configLoading: false,
  retryColumns: vi.fn(),
  lanes: {} as Record<string, { key: string; label: string; wipLimit: number | null }[]>,
  canConfigure: true,
  customFields: [] as unknown[],
  overalloc: new Map<string, number>(),
  toastError: vi.fn(),
}));

vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({
    tasks: h.isLoading ? undefined : h.tasks,
    links: [],
    isLoading: h.isLoading,
    error: h.error,
  }),
}));
vi.mock('@/hooks/useProjectViews', () => ({
  useProjectViews: () => ({ data: h.views }),
  useUpdateProjectViews: () => ({ mutate: h.patchViews }),
}));
vi.mock('@/hooks/useBoardConfig', () => ({
  useBoardConfig: () => ({
    isLoading: h.configLoading,
    loadFailed: h.configFailed,
    retry: h.retryColumns,
    save: h.saveColumns,
    columns: [
      {
        status: 'BACKLOG',
        label: 'Backlog',
        visible: true,
        wipLimit: null,
        color: null,
        lanes: [],
      },
      {
        status: 'NOT_STARTED',
        label: 'To Do',
        visible: true,
        wipLimit: null,
        color: null,
        lanes: h.lanes['NOT_STARTED'] ?? [],
      },
      {
        status: 'IN_PROGRESS',
        label: 'In Progress',
        visible: true,
        wipLimit: 1,
        color: null,
        lanes: h.lanes['IN_PROGRESS'] ?? [],
      },
      {
        status: 'REVIEW',
        label: 'Review',
        visible: true,
        wipLimit: null,
        color: null,
        lanes: h.lanes['REVIEW'] ?? [],
      },
      { status: 'COMPLETE', label: 'Done', visible: true, wipLimit: null, color: null, lanes: [] },
    ],
  }),
}));
vi.mock('@/hooks/useProjectCustomFields', () => ({
  useProjectCustomFields: () => ({ fields: h.customFields }),
}));
vi.mock('@/hooks/useBoardOverallocation', () => ({
  useBoardOverallocation: () => ({ overallocByPair: h.overalloc }),
}));
vi.mock('@/hooks/useBoardTasks', () => ({
  useUpdateTaskStatus: (options?: { onDemoRefusal?: (message: string) => void }) => {
    h.onDemoRefusal = options?.onDemoRefusal;
    return { mutate: h.move, isPending: false };
  },
}));
vi.mock('@/hooks/useTaskMutations', () => ({
  useCreateTask: () => ({ mutateAsync: h.create }),
  usePromoteTask: () => ({ mutate: h.promote, isPending: false }),
}));
vi.mock('@/features/schedule/TaskDetailDrawer', () => ({
  TaskDetailDrawer: ({ task }: { task: { id: string } | null }) => (
    <div data-testid="drawer">{task?.id}</div>
  ),
}));
vi.mock('../offline/useBoardOffline', () => ({ useBoardOffline: h.offline }));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: { name: 'Proj', effective_iteration_label: h.iterationLabel } }),
}));
vi.mock('@/hooks/useCurrentUser', () => {
  const user = { id: 'u1', display_name: 'Kay' };
  return { useCurrentUser: () => ({ user, isLoading: false }) };
});
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: h.memberRole, isLoading: h.roleLoading }),
}));
vi.mock('@/hooks/useDemoMode', () => ({
  useDemoMode: () => ({ isDemoReadOnly: h.demoReadOnly, isLoading: false }),
}));
vi.mock('@/hooks/useProjectResourcePool', () => {
  const data = [
    { resourceId: KAY, resource: { name: 'Kay', isMe: true } },
    { resourceId: ANA, resource: { name: 'Ana Ruiz', isMe: false } },
  ];
  return { useProjectResourcePool: () => ({ data, isError: false }) };
});
vi.mock('@/hooks/useLabels', () => {
  const data = [{ id: LEGAL, name: 'Legal', color: 'blue', position: 0 }];
  return { useLabels: () => ({ data }) };
});
// The server decides what matches; this answers from the same mocked rows.
vi.mock('@/components/filters/shared/useTaskMatch', async () => {
  const { fakeTaskMatch } = await import('@/test/fakeTaskMatch');
  return {
    useTaskMatch: (_: string, params: MatchParams) =>
      (h.match as TaskMatch | null) ?? fakeTaskMatch(h.tasks as Task[], params, [KAY]),
  };
});
// The print path confirms with a toast; mock it so its store update stays out of act().
vi.mock('@/components/Toast/toast', () => ({
  toast: { success: h.toastSuccess, error: h.toastError, info: h.toastInfo, action: h.toastAction },
}));
vi.mock('../export/exportBoardPdf', () => ({
  exportBoardPdf: h.exportPdf,
  boardPdfFileName: () => 'proj.pdf',
}));
vi.mock('@/hooks/useSprints', async (importOriginal) => {
  // One stable array, as the query cache returns it.
  const sprints = [{ id: 's1', name: 'Sprint 1', state: 'ACTIVE' }];
  const none: typeof sprints = [];
  return {
    ...(await importOriginal<typeof import('@/hooks/useSprints')>()),
    useSprints: () => ({
      sprints: h.sprintsRead.empty ? none : sprints,
      isLoading: h.sprintsRead.isLoading,
      error: h.sprintsRead.error,
    }),
    useSprintScopeChanges: () => ({ data: undefined }),
  };
});
vi.mock('../boardView/useBoardSprintScope', async (importOriginal) => {
  const real = await importOriginal<typeof import('../boardView/useBoardSprintScope')>();
  const stub = () => ({
    sprints: [
      { id: 's1', name: 'Sprint 1', state: 'ACTIVE', start_date: null, end_date: null },
      { id: 's0', name: 'Sprint 0', state: 'COMPLETED', start_date: null, end_date: null },
    ],
    selectedSprintId: h.sprintId,
    selectedSprint: h.sprintId === 's1' ? { id: 's1', name: 'Sprint 1', state: 'ACTIVE' } : null,
    selectedSprintName: undefined,
    setSelectedSprintId: h.setSprint,
    sprintClosed: h.sprintClosed,
    sprintStateUnknown: h.sprintStateUnknown,
  });
  return {
    useBoardSprintScope: (...args: Parameters<typeof real.useBoardSprintScope>) =>
      // A test sets `realScope` before rendering and never flips it mid-render.
      h.realScope ? real.useBoardSprintScope(...args) : stub(),
  };
});
vi.mock('../ClosedSprintBanner', () => ({
  ClosedSprintBanner: () => <div data-testid="closed-banner" />,
}));
vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: () => h.online }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => h.projectId }));
vi.mock('../boardView/useBoardIdentity', () => ({
  useBoardIdentity: () => ({
    projectId: h.projectId,
    projectIdOrNull: h.projectId,
    currentRole: h.role,
    canConfigureBoard: h.canConfigure,
  }),
  boardCanCompose: (readOnly: boolean, isDemoReadOnly: boolean) => !readOnly && !isDemoReadOnly,
  boardReadOnly: (role: number | null, closed: boolean, unknown: boolean) =>
    role == null || role < 2 || closed || unknown,
}));
vi.mock('@/features/shell2/useMinWidth', () => ({ useMinWidth: () => h.desktop }));

function t(over: Partial<Task> & { id: string }): Task {
  return {
    wbs: '1',
    name: over.id,
    start: '2026-03-02',
    finish: '2026-03-06',
    duration: 5,
    parentId: 'ph',
    isCritical: false,
    isSummary: false,
    status: 'NOT_STARTED',
    assignees: [],
    ...over,
  } as Task;
}
const PHASE = t({ id: 'ph', name: 'Discovery', parentId: null, isSummary: true, isPhase: true });

function seed(cards: Task[]) {
  h.tasks = [PHASE, ...cards];
}

describe('Board2Page', () => {
  beforeEach(() => {
    h.error = null;
    h.isLoading = false;
    h.online = true;
    h.role = 3;
    h.memberRole = 200;
    h.demoReadOnly = false;
    h.roleLoading = false;
    h.projectId = 'p1';
    h.desktop = true;
    localStorage.clear();
    h.sprintId = null;
    h.sprintClosed = false;
    h.sprintStateUnknown = false;
    h.sprintsRead = { isLoading: false, error: null, empty: false };
    h.realScope = false;
    h.match = null;
    h.views = { views: [], board_prefs: {}, sprint_cards_seen: ['s1'] };
    h.patchViews.mockClear();
    h.setSprint.mockClear();
    h.move.mockClear();
    h.promote.mockClear();
    // Unanswered unless a test answers it, so nothing updates state after the test.
    h.create.mockReset().mockReturnValue(new Promise(() => {}));
    h.saveColumns.mockClear();
    h.toastError.mockClear();
    h.configFailed = false;
    h.configLoading = false;
    h.retryColumns.mockClear();
    h.toastInfo.mockClear();
    h.lanes = {};
    h.canConfigure = true;
    h.customFields = [];
    h.overalloc = new Map();
    seed([
      t({ id: 'Write brief', isCritical: true }),
      t({ id: 'Get legal sign-off', status: 'IN_PROGRESS', blockedReason: 'Waiting on legal' }),
      t({
        id: 'Pick vendor',
        status: 'IN_PROGRESS',
        totalFloat: 2,
        assignees: [{ resourceId: 'r', name: 'Ana Ruiz', units: 100 }],
      }),
      t({ id: 'Done 1', status: 'COMPLETE' }),
      t({ id: 'Done 2', status: 'COMPLETE' }),
      t({ id: 'Done 3', status: 'COMPLETE' }),
    ]);
  });

  const toolbarNames = () =>
    within(screen.getByRole('toolbar', { name: 'Board controls' }))
      .getAllByRole('button')
      .map((b) => b.getAttribute('aria-label') ?? b.textContent);

  it('has one toolbar row, in order: sprint line, Filter, Group, Density, more, Backlog, Add', () => {
    h.sprintId = 's1';
    renderWithRouter(<Board2Page />);
    expect(toolbarNames()).toEqual([
      'Sprint 1',
      'Sprint view: Sprint 1',
      'Filter',
      'Group · Phase',
      'Density',
      'More board options: card fields, WIP limits, sort, collapse, export',
      'Backlog, 0 items',
      'Add card',
    ]);
  });

  it('offers no separate search, lanes toggle or person swimlane control', () => {
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Lanes/ })).toBeNull();
    expect(screen.queryByText(/Swimlane/)).toBeNull();
  });

  it('gives every column header a glyph beside its word', () => {
    renderWithRouter(<Board2Page />);
    const text = ['NOT_STARTED', 'IN_PROGRESS', 'REVIEW', 'COMPLETE'].map(
      (c) => screen.getByTestId(`board2-colhead-${c}`).textContent,
    );
    expect(text.map((x) => x?.slice(0, 3))).toEqual(['○To', '◐In', '◑Re', '✓Do']);
  });

  it('sets a floor under every column', () => {
    renderWithRouter(<Board2Page />);
    const grid = screen.getByRole('group', { name: 'Columns' });
    expect(grid.style.gridTemplateColumns.match(/minmax\(152px, 1fr\)/g)).toHaveLength(4);
  });

  describe('remembered layout', () => {
    const lanes = () =>
      screen.queryAllByTestId('board2-lane').map((l) => l.getAttribute('aria-label'));
    const pick = (menu: RegExp, item: string) => {
      fireEvent.click(screen.getByRole('button', { name: menu }));
      fireEvent.click(screen.getByRole('menuitemradio', { name: item }));
    };

    it('groups by person, saves it, and returns focus to the menu button', () => {
      renderWithRouter(<Board2Page />);
      expect(lanes()).toEqual(['Discovery lane']);
      pick(/^Group/, 'Person');
      expect(lanes()).toEqual(['Ana Ruiz lane', 'Unassigned lane']);
      expect(h.patchViews).toHaveBeenCalledWith({ board_prefs: { group: 'person' } });
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Group · Person' }));
    });

    it('groups by epic, and a drop into another epic lane changes only the status (#3339)', () => {
      seed([
        t({ id: 'e1', name: 'Checkout', taskType: 'epic' }),
        t({ id: 'In epic', parentEpic: 'e1' }),
        t({ id: 'Loose', status: 'REVIEW' }),
      ]);
      renderWithRouter(<Board2Page />);
      pick(/^Group/, 'Epic');
      expect(lanes()).toEqual(['Checkout lane', '(No epic) lane']);
      expect(h.patchViews).toHaveBeenCalledWith({ board_prefs: { group: 'epic' } });
      expect(screen.getAllByText(/^1 card$/)).toHaveLength(2);
      const card = screen.getByRole('button', { name: /Loose/ });
      fireEvent.dragStart(card);
      // The first In progress cell belongs to the Checkout lane.
      fireEvent.drop(screen.getAllByTestId('board2-cell-IN_PROGRESS')[0]);
      expect(h.move).toHaveBeenCalledWith({
        projectId: 'p1',
        taskId: 'Loose',
        status: 'IN_PROGRESS',
      });
    });

    it('Tab closes the menu and carries on from its button', () => {
      renderWithRouter(<Board2Page />);
      const button = screen.getByRole('button', { name: /^Group/ });
      fireEvent.click(button);
      fireEvent.keyDown(button, { key: 'ArrowDown' });
      const first = screen.getByRole('menuitemradio', { name: 'Phase' });
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(first, { key: 'Tab' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(button);
    });

    it('None draws the cards with no lane header', () => {
      renderWithRouter(<Board2Page />);
      pick(/^Group/, 'None');
      expect(screen.queryByRole('button', { name: /^Discovery/ })).toBeNull();
      expect(screen.getByText('Write brief')).toBeTruthy();
    });

    it('opens ungrouped when the project has no phases, and never invents a "No phase" lane', () => {
      h.tasks = [t({ id: 'Loose', parentId: null })];
      renderWithRouter(<Board2Page />);
      expect(screen.getByRole('button', { name: 'Group · None' })).toBeTruthy();
      expect(screen.queryByText('No phase')).toBeNull();
    });

    it('puts work outside every phase in a "No phase" lane', () => {
      seed([t({ id: 'In phase' }), t({ id: 'Loose', parentId: null })]);
      renderWithRouter(<Board2Page />);
      expect(lanes()).toEqual(['Discovery lane', 'No phase lane']);
    });

    it('Compact is one line with the id, and keeps each status as a word', () => {
      seed([t({ id: 'Late', isCritical: true, qualifiedId: 'PLAT-T-7' })]);
      renderWithRouter(<Board2Page />);
      pick(/^Density/, 'Compact');
      expect(h.patchViews).toHaveBeenCalledWith({ board_prefs: { density: 'compact' } });
      const card = document.querySelector('[data-board2-card="Late"]')!;
      expect(card.className).toContain('items-center');
      expect(card.textContent).toContain('PLAT-T-7');
      expect(card.textContent).toContain('Critical');
    });

    it('restores what was saved: grouping, density, folded lanes, open backlog', () => {
      seed([t({ id: 'A' }), t({ id: 'Idea', status: 'BACKLOG' })]);
      h.views = {
        views: [],
        board_prefs: { density: 'compact', collapsed_lanes: ['ph'], backlog_open: true },
      };
      renderWithRouter(<Board2Page />);
      expect(screen.getByRole('button', { name: /^Discovery/ }).getAttribute('aria-expanded')).toBe(
        'false',
      );
      expect(screen.queryByText('A')).toBeNull();
      expect(within(screen.getByTestId('board2-backlog')).getByText('Idea')).toBeTruthy();
    });

    it('folds one lane, then all of them from the menu and with Shift+[', () => {
      seed([
        t({ id: 'A' }),
        t({ id: 'ph2', name: 'Build', parentId: null, isSummary: true, isPhase: true }),
        t({ id: 'B', parentId: 'ph2' }),
      ]);
      renderWithRouter(<Board2Page />);
      const expanded = () =>
        ['Discovery', 'Build'].map((n) =>
          screen.getByRole('button', { name: new RegExp(`^${n}`) }).getAttribute('aria-expanded'),
        );
      fireEvent.click(screen.getByRole('button', { name: /^Discovery/ }));
      expect(expanded()).toEqual(['false', 'true']);
      expect(h.patchViews).toHaveBeenLastCalledWith({ board_prefs: { collapsed_lanes: ['ph'] } });
      fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Collapse all phases' }));
      expect(expanded()).toEqual(['false', 'false']);
      expect(screen.getByRole('menuitem', { name: 'Expand all phases' })).toBeTruthy();
      fireEvent.keyDown(document.body, { code: 'BracketLeft', key: '{', shiftKey: true });
      expect(expanded()).toEqual(['true', 'true']);
    });

    it('Shift+[ stays quiet under a modal dialog, but not under a closed drawer', () => {
      seed([t({ id: 'ph', name: 'Discovery', isSummary: true, isPhase: true }), t({ id: 'A' })]);
      renderWithRouter(<Board2Page />);
      const lane = () =>
        screen.getByRole('button', { name: /^Discovery/ }).getAttribute('aria-expanded');
      const press = () =>
        fireEvent.keyDown(document.body, { code: 'BracketLeft', key: '{', shiftKey: true });
      const overlay = document.body.appendChild(document.createElement('div'));
      onTestFinished(() => overlay.remove());
      overlay.innerHTML = '<div role="dialog" aria-modal="true" aria-label="Other"></div>';
      press();
      expect(lane()).toBe('true');
      overlay.setAttribute('aria-hidden', 'true');
      press();
      expect(lane()).toBe('false');
    });

    it('Collapse Done folds the column to a button that opens it again', () => {
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Collapse Done' }));
      expect(screen.queryByText('Done 1')).toBeNull();
      const grid = screen.getByRole('group', { name: 'Columns' });
      expect(grid.style.gridTemplateColumns).toMatch(/60px$/);
      fireEvent.click(screen.getByRole('button', { name: '3 done (collapsed)' }));
      expect(screen.getByText('Done 1')).toBeTruthy();
    });
  });

  it('renders a phase lane header with count and critical count', () => {
    renderWithRouter(<Board2Page />);
    const lane = screen.getByRole('button', { name: /^Discovery/ });
    expect(lane.textContent).toContain('6 cards');
    expect(lane.textContent).toContain('▲ 1 critical');
  });

  it('wears critical, blocked and near-critical chips', () => {
    renderWithRouter(<Board2Page />);
    expect(screen.getByText('Critical')).toBeTruthy();
    expect(screen.getByText('Blocked: Waiting on legal')).toBeTruthy();
    expect(screen.getByText('Near-critical · 2d float')).toBeTruthy();
    expect(screen.getAllByRole('img', { name: 'Unassigned' }).length).toBeGreaterThan(0);
  });

  it('flags an over-limit column with the glyph and the number', () => {
    renderWithRouter(<Board2Page />);
    const head = screen.getByTestId('board2-colhead-IN_PROGRESS');
    expect(head.getAttribute('data-wip')).toBe('over');
    expect(head.textContent).toContain('▲ WIP 2/1');
  });

  it('shows two done cards then folds the rest behind "N more done"', () => {
    renderWithRouter(<Board2Page />);
    expect(screen.queryByText('Done 3')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '1 more done' }));
    expect(screen.getByText('Done 3')).toBeTruthy();
  });

  it('picks a card up with Space, moves it with arrows and drops it with Space', () => {
    renderWithRouter(<Board2Page />);
    const card = screen.getByText('Write brief').closest('button')!;
    card.focus();
    fireEvent.keyDown(card, { key: ' ' });
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    fireEvent.keyDown(card, { key: ' ' });
    // IN_PROGRESS is over its limit in this fixture: the move waits for the v1 confirm.
    expect(h.move).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Move anyway/ }));
    expect(h.move).toHaveBeenCalledWith({
      projectId: 'p1',
      taskId: 'Write brief',
      status: 'IN_PROGRESS',
    });
  });

  it('WIP confirm: "Keep it here" cancels the move and nothing is written', () => {
    renderWithRouter(<Board2Page />);
    const card = screen.getByText('Write brief').closest('button')!;
    fireEvent.keyDown(card, { key: ' ' });
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    fireEvent.keyDown(card, { key: ' ' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Keep it here/ }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.move).not.toHaveBeenCalled();
  });

  it('a move into a column under its limit writes straight away', () => {
    renderWithRouter(<Board2Page />);
    const card = screen.getByText('Get legal sign-off').closest('button')!;
    fireEvent.keyDown(card, { key: ' ' });
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    fireEvent.keyDown(card, { key: ' ' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.move).toHaveBeenCalledWith({
      projectId: 'p1',
      taskId: 'Get legal sign-off',
      status: 'REVIEW',
    });
  });

  it('sprint scope: cards outside the selected sprint are hidden', () => {
    h.sprintId = 's1';
    seed([
      t({ id: 'In sprint', sprintId: 's1', status: 'IN_PROGRESS' }),
      t({ id: 'Other sprint', sprintId: 's2' }),
      t({ id: 'Not planned', sprintId: 's1' }),
    ]);
    renderWithRouter(<Board2Page />);
    expect(screen.queryByText('Other sprint')).toBeNull();
    const card = screen.getByText('Not planned').closest('button')!;
    fireEvent.keyDown(card, { key: ' ' });
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    fireEvent.keyDown(card, { key: ' ' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });

  it('sprint scope: a backlog card pulled onto the board carries the sprint id', () => {
    h.sprintId = 's1';
    seed([
      t({ id: 'In sprint', sprintId: 's1', status: 'REVIEW' }),
      t({ id: 'Idea', status: 'BACKLOG' }),
    ]);
    h.views = { views: [], board_prefs: { backlog_open: true } };
    renderWithRouter(<Board2Page />);
    fireEvent.dragStart(screen.getByText('Idea').closest('button')!);
    fireEvent.drop(screen.getAllByTestId('board2-cell-NOT_STARTED')[0]);
    expect(h.move).toHaveBeenCalledWith({
      projectId: 'p1',
      taskId: 'Idea',
      status: 'NOT_STARTED',
      sprintId: 's1',
    });
  });

  it('says on the board that the read-only demo saved nothing (ADR-1198)', () => {
    seed([t({ id: 'Card' })]);
    renderWithRouter(<Board2Page />);
    act(() => h.onDemoRefusal!('Nothing was saved.'));
    expect(screen.getByText('Nothing was saved.').closest('[role="status"]')).toBeTruthy();
  });

  it('says a card moved into the active sprint waits for acceptance (#1140)', () => {
    h.sprintId = 's1';
    seed([
      t({ id: 'In sprint', sprintId: 's1', status: 'REVIEW' }),
      t({ id: 'Idea', status: 'BACKLOG' }),
    ]);
    h.views = { views: [], board_prefs: { backlog_open: true } };
    renderWithRouter(<Board2Page />);
    fireEvent.dragStart(screen.getByText('Idea').closest('button')!);
    fireEvent.drop(screen.getAllByTestId('board2-cell-NOT_STARTED')[0]);
    expect(
      screen.getByText(/Added to sprint Sprint 1 as pending scope — awaiting acceptance\./),
    ).toBeTruthy();
  });

  describe('backlog actions (#4758)', () => {
    const openPane = (cards: Task[]) => {
      seed(cards);
      h.views = { views: [], board_prefs: { backlog_open: true } };
      renderWithRouter(<Board2Page />);
    };
    const idea = (over: Partial<Task> = {}) =>
      t({ id: 'Idea', status: 'BACKLOG', parentId: null, ...over });
    const menu = () => fireEvent.click(screen.getByRole('button', { name: 'Actions for Idea' }));
    const item = (name: string) => screen.getByRole('menuitem', { name });
    const capture = () => screen.getByRole('textbox', { name: 'Capture a backlog idea' });

    it('files a backlog card under a phase: the phase move and To Do', () => {
      openPane([idea({ canDelete: true })]);
      menu();
      expect(item('Delete')).toBeTruthy();
      fireEvent.click(item('File under…'));
      fireEvent.click(item('Discovery'));
      expect(h.move).toHaveBeenCalledWith({
        projectId: 'p1',
        taskId: 'Idea',
        status: 'NOT_STARTED',
        parentId: 'ph',
      });
    });

    it('filing a card under the lane it is already in moves only the status', () => {
      openPane([idea({ parentId: 'ph' })]);
      menu();
      fireEvent.click(item('File under…'));
      fireEvent.click(item('Discovery'));
      expect(h.move).toHaveBeenCalledWith({
        projectId: 'p1',
        taskId: 'Idea',
        status: 'NOT_STARTED',
      });
    });

    it('Schedule… promotes into the selected sprint', () => {
      h.sprintId = 's1';
      openPane([idea()]);
      menu();
      fireEvent.click(item('Schedule…'));
      const dialog = screen.getByRole('dialog', { name: 'Add “Idea” to Sprint 1' });
      const submit = within(dialog).getAllByRole('button').at(-1)!;
      fireEvent.click(submit);
      expect(h.promote.mock.calls[0][0]).toMatchObject({
        id: 'Idea',
        status: 'NOT_STARTED',
        sprint: 's1',
      });
    });

    it('captures an idea on Enter and puts the text back when the create fails', async () => {
      h.create.mockReset().mockRejectedValue(new Error('boom'));
      openPane([idea()]);
      fireEvent.change(capture(), { target: { value: '  Spike auth ' } });
      fireEvent.submit(capture().closest('form')!);
      expect(h.create).toHaveBeenCalledWith({
        name: 'Spike auth',
        duration: 0,
        status: 'BACKLOG',
        parent_id: null,
      });
      await waitFor(() => expect((capture() as HTMLInputElement).value).toBe('Spike auth'));
    });

    it('offers the capture field and the menu on a phone too', () => {
      h.desktop = false;
      seed([idea()]);
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('button', { name: /Board options/ }));
      fireEvent.click(screen.getByRole('button', { name: /^Backlog/ }));
      expect(capture()).toBeTruthy();
      menu();
      expect(item('Schedule…')).toBeTruthy();
    });

    it('gives a read-only viewer no capture field and no card actions', () => {
      h.role = 1;
      openPane([idea()]);
      expect(screen.queryByRole('textbox', { name: 'Capture a backlog idea' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Actions for Idea' })).toBeNull();
    });
  });

  it('closed sprint: the board is read-only and says why', () => {
    h.sprintId = 's0';
    h.sprintClosed = true;
    seed([t({ id: 'Write brief', sprintId: 's0' })]);
    renderWithRouter(<Board2Page />);
    expect(screen.getByTestId('closed-banner')).toBeTruthy();
    expect(screen.getByText('Write brief').closest('button')!.getAttribute('draggable')).toBe(
      'false',
    );
  });

  it('Escape cancels a pickup without moving', () => {
    renderWithRouter(<Board2Page />);
    const card = screen.getByText('Write brief').closest('button')!;
    fireEvent.keyDown(card, { key: ' ' });
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    fireEvent.keyDown(card, { key: 'Escape' });
    fireEvent.keyDown(card, { key: ' ' });
    expect(h.move).not.toHaveBeenCalled();
  });

  it.each([100, 200])(
    'hides "Import tasks" from role %i, which the importer would refuse',
    (role) => {
      h.role = role;
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('button', { name: 'Backlog, 0 items' }));
      expect(screen.getByText('Backlog is empty')).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Import tasks' })).toBeNull();
    },
  );

  it('with an empty backlog the toggle says 0, opens no pane, and offers what fills it', () => {
    h.role = 300;
    h.views = { views: [], board_prefs: { backlog_open: true } };
    renderWithRouter(<Board2Page />);
    const toggle = screen.getByRole('button', { name: 'Backlog, 0 items' });
    expect(toggle.textContent).toBe('Backlog0');
    fireEvent.click(toggle);
    expect(screen.queryByTestId('board2-backlog')).toBeNull();
    const notice = screen.getByRole('dialog', { name: 'Backlog' });
    expect(within(notice).getByText('Backlog is empty')).toBeTruthy();
    // The real importer: the schedule's CSV/Excel wizard, not project settings.
    expect(within(notice).getByRole('link', { name: 'Import tasks' }).getAttribute('href')).toBe(
      '/projects/p1/schedule?import=csv',
    );
    fireEvent.keyDown(notice, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Backlog' })).toBeNull();
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Add to backlog' }));
    expect(screen.getByLabelText('New backlog card name')).toBeTruthy();
  });

  it('a backlog with cards stays closed until the person opens it, and saves that', () => {
    seed([t({ id: 'A' }), t({ id: 'Idea', status: 'BACKLOG' })]);
    renderWithRouter(<Board2Page />);
    const toggle = screen.getByRole('button', { name: 'Backlog, 1 item' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('board2-backlog')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByTestId('board2-backlog')).toBeTruthy();
    expect(h.patchViews).toHaveBeenCalledWith({ board_prefs: { backlog_open: true } });
  });

  it.each([
    [
      'the toggle, when there is no pane',
      [],
      () => screen.getByRole('button', { name: /^Backlog/ }),
    ],
    [
      'the open pane',
      [t({ id: 'Idea', status: 'BACKLOG' })],
      () => screen.getByTestId('board2-backlog'),
    ],
  ])('unplans a card by dropping it on %s', (_, extra, target) => {
    seed([t({ id: 'Write brief' }), ...extra]);
    h.views = { views: [], board_prefs: { backlog_open: true } };
    renderWithRouter(<Board2Page />);
    fireEvent.dragStart(screen.getByText('Write brief').closest('button')!);
    fireEvent.drop(target());
    expect(h.move).toHaveBeenCalledWith({
      projectId: 'p1',
      taskId: 'Write brief',
      status: 'BACKLOG',
    });
  });

  it('offers no add-card control in the read-only demo, as the v1 board does', () => {
    h.demoReadOnly = true;
    renderWithRouter(<Board2Page />);
    expect(
      screen.queryByRole('button', { name: /add card|add a card|add task|add to backlog/i }),
    ).not.toBeInTheDocument();
  });

  it('creates a card from Add card', () => {
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Add card' }));
    fireEvent.change(screen.getByLabelText('New card name'), { target: { value: 'Ship it' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Add card' }));
    expect(h.create).toHaveBeenCalledWith({ name: 'Ship it', duration: 1, status: 'NOT_STARTED' });
  });

  describe('adding into a phase', () => {
    const openForm = (name: string) => {
      const opener = screen.getByRole('button', { name });
      act(() => opener.focus());
      fireEvent.click(opener);
      return screen.getByRole('form', { name: 'Add card' });
    };
    const submit = (form: HTMLElement, name: string) => {
      fireEvent.change(screen.getByLabelText('New card name'), { target: { value: name } });
      fireEvent.submit(form);
    };

    it('the lane + files the card under that phase, from inside the lane', () => {
      renderWithRouter(<Board2Page />);
      const form = openForm('Add a card to Discovery');
      expect(screen.getByTestId('board2-lane').contains(form)).toBe(true);
      expect(screen.getByLabelText<HTMLSelectElement>('Phase').value).toBe('ph');
      submit(form, 'Ship it');
      expect(h.create.mock.calls[0][0]).toEqual({
        name: 'Ship it',
        duration: 1,
        status: 'NOT_STARTED',
        parent_id: 'ph',
      });
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Add a card to Discovery' }),
      );
    });

    it('a phase with no cards has no lane but can still be chosen', () => {
      h.tasks = [
        ...(h.tasks as Task[]),
        t({ id: 'ph2', name: 'Cutover', parentId: null, isSummary: true }),
      ];
      renderWithRouter(<Board2Page />);
      expect(screen.queryByRole('button', { name: 'Add a card to Cutover' })).toBeNull();
      const form = openForm('Add card');
      fireEvent.change(screen.getByLabelText('Phase'), { target: { value: 'ph2' } });
      submit(form, 'Runbook');
      expect(h.create.mock.calls[0][0]).toMatchObject({ parent_id: 'ph2' });
    });

    it('opens a folded lane, so the new card is seen to land', () => {
      h.views = { views: [], board_prefs: { collapsed_lanes: ['ph'] } };
      renderWithRouter(<Board2Page />);
      openForm('Add a card to Discovery');
      expect(h.patchViews).toHaveBeenCalledWith({ board_prefs: { collapsed_lanes: [] } });
    });

    /** Submit and hold the answer back, so a test can act before the add fails. */
    const submitThenFail = (form: HTMLElement, name: string) => {
      let fail = () => {};
      h.create.mockReturnValueOnce(
        new Promise((_, reject) => {
          fail = () => reject(new Error('500'));
        }),
      );
      submit(form, name);
      return () =>
        act(async () => {
          fail();
          await Promise.resolve();
        });
    };

    it('gives the typed card back, phase and all, when it could not be added', async () => {
      renderWithRouter(<Board2Page />);
      await submitThenFail(openForm('Add a card to Discovery'), 'Ship it')();
      expect(h.toastError).toHaveBeenCalledWith('Couldn\'t add "Ship it" — try again.');
      expect(screen.getByLabelText('New card name')).toHaveValue('Ship it');
      expect(screen.getByLabelText('Phase')).toHaveValue('ph');
      expect(screen.getByLabelText('New card name')).toHaveFocus();
    });

    it('keeps the phase picked in the form, not the lane it was opened from', async () => {
      renderWithRouter(<Board2Page />);
      const form = openForm('Add a card to Discovery');
      fireEvent.change(screen.getByLabelText('Phase'), { target: { value: '' } });
      await submitThenFail(form, 'Ship it')();
      expect(screen.getByLabelText('Phase')).toHaveValue('');
    });

    it('puts the form back in the lane it was sent from, not the one opened since', async () => {
      renderWithRouter(<Board2Page />);
      const fail = submitThenFail(openForm('Add a card to Discovery'), 'Ship it');
      // Open the header form, which has no lane, and cancel it before the add fails.
      fireEvent.keyDown(openForm('Add card'), { key: 'Escape' });
      await fail();
      expect(
        screen.getByTestId('board2-lane').contains(screen.getByRole('form', { name: 'Add card' })),
      ).toBe(true);
    });

    it('does not take focus from someone who has moved on', async () => {
      renderWithRouter(<Board2Page />);
      const fail = submitThenFail(openForm('Add a card to Discovery'), 'Ship it');
      const elsewhere = screen.getByRole('button', { name: /More board options/ });
      act(() => elsewhere.focus());
      await fail();
      expect(screen.getByLabelText('New card name')).toHaveValue('Ship it');
      expect(elsewhere).toHaveFocus();
    });

    it('leaves a card already being typed alone', async () => {
      renderWithRouter(<Board2Page />);
      const fail = submitThenFail(openForm('Add a card to Discovery'), 'Ship it');
      openForm('Add card');
      await fail();
      expect(screen.getByLabelText('New card name')).toHaveValue('');
    });

    it('starts the next card empty after a cancel', async () => {
      renderWithRouter(<Board2Page />);
      await submitThenFail(openForm('Add a card to Discovery'), 'Ship it')();
      fireEvent.keyDown(screen.getByRole('form', { name: 'Add card' }), { key: 'Escape' });
      openForm('Add a card to Discovery');
      expect(screen.getByLabelText('New card name')).toHaveValue('');
    });

    it('lanes that are not phases, and viewers, get no +', () => {
      h.views = { views: [], board_prefs: { group: 'person' } };
      const { unmount } = renderWithRouter(<Board2Page />);
      expect(screen.queryByRole('button', { name: /^Add a card to/ })).toBeNull();
      unmount();
      h.views = { views: [], board_prefs: {} };
      h.role = 1;
      renderWithRouter(<Board2Page />);
      expect(screen.queryByRole('button', { name: /^Add a card to/ })).toBeNull();
    });
  });

  // The add sends no sprint and a sprint view hides such a card, so the page says so (#4758).
  describe('a card added while a sprint is selected', () => {
    const add = async (opener = 'Add card') => {
      fireEvent.click(screen.getByRole('button', { name: opener }));
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Ship it' } });
      await act(async () => {
        fireEvent.submit(screen.getByRole('form', { name: 'Add card' }));
        await Promise.resolve();
      });
    };
    beforeEach(() => {
      h.sprintId = 's1';
      h.create.mockResolvedValue({ id: 'New' });
    });

    // Any state change re-reads the task list the mock now holds.
    let nudges = 0;
    const rerenderBoard = () => act(() => h.onDemoRefusal!(`nudge ${nudges++}`));

    it('withdraws once the card turns out to be in the sprint after all', async () => {
      renderWithRouter(<Board2Page />);
      await add();
      h.tasks = [...(h.tasks as Task[]), t({ id: 'New', sprintId: 's1' })];
      rerenderBoard();
      expect(screen.queryByTestId('added-outside')).toBeNull();
    });

    it('withdraws when the card is deleted', async () => {
      renderWithRouter(<Board2Page />);
      await add();
      const before = h.tasks as Task[];
      h.tasks = [...before, t({ id: 'New' })];
      rerenderBoard();
      expect(screen.getByTestId('added-outside')).toBeTruthy();
      h.tasks = before;
      rerenderBoard();
      expect(screen.queryByTestId('added-outside')).toBeNull();
    });

    it('does not give a failed card back in another project', async () => {
      let fail!: (e: Error) => void;
      h.create.mockReturnValue(
        new Promise((_, reject) => {
          fail = reject;
        }),
      );
      const was = h.projectId;
      renderWithRouter(<Board2Page />);
      await add();
      h.projectId = 'p2';
      rerenderBoard();
      await act(async () => {
        fail(new Error('no'));
        await Promise.resolve();
      });
      expect(screen.queryByRole('form', { name: 'Add card' })).toBeNull();
      h.projectId = was;
    });

    it('says it went outside the sprint, and Show all tasks lands on it', async () => {
      renderWithRouter(<Board2Page />);
      await add();
      const notice = screen.getByTestId('added-outside');
      expect(notice).toHaveTextContent('“Ship it” was added outside Sprint 1');
      expect(screen.getByText('Ship it added to To Do, outside Sprint 1')).toBeInTheDocument();

      // The refetched card, in no sprint, shows once the scope is widened.
      h.tasks = [...(h.tasks as Task[]), t({ id: 'New' })];
      h.setSprint.mockImplementationOnce((id) => {
        h.sprintId = id as string | null;
      });
      fireEvent.click(
        within(notice.parentElement!).getByRole('button', { name: 'Show all tasks' }),
      );
      expect(h.setSprint).toHaveBeenCalledWith(null);
      expect(screen.queryByTestId('added-outside')).toBeNull();
      await waitFor(() => expect(document.querySelector('[data-board2-card="New"]')).toHaveFocus());
    });

    it('can be dismissed, handing focus back to what added the card', async () => {
      renderWithRouter(<Board2Page />);
      const opener = screen.getByRole('button', { name: 'Add card' });
      act(() => opener.focus());
      await add();
      const dismiss = screen.getByRole('button', { name: 'Dismiss' });
      act(() => dismiss.focus());
      fireEvent.click(dismiss);
      expect(screen.queryByTestId('added-outside')).toBeNull();
      expect(opener).toHaveFocus();
    });

    it('says nothing for a card that goes to the backlog, which every sprint shows', async () => {
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('button', { name: 'Backlog, 0 items' }));
      await add('Add to backlog');
      expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ status: 'BACKLOG' }));
      expect(screen.queryByTestId('added-outside')).toBeNull();
    });

    it('says nothing with no sprint selected', async () => {
      h.sprintId = null;
      renderWithRouter(<Board2Page />);
      await add();
      expect(screen.queryByTestId('added-outside')).toBeNull();
    });
  });

  it('on a phone, shows the status the new card will land in', () => {
    h.desktop = false;
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('tab', { name: /In Progress/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Board options' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add card' }));
    expect(screen.getByRole('tab', { name: /To Do/ })).toHaveAttribute('aria-selected', 'true');
  });

  describe('columns and WIP limits', () => {
    const openMenu = () =>
      fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
    const openPanel = () => {
      openMenu();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Columns & WIP limits…' }));
    };

    it('sets a limit from the board and saves every column', async () => {
      renderWithRouter(<Board2Page />);
      openPanel();
      expect(screen.queryByRole('menu')).toBeNull();
      const panel = screen.getByRole('dialog', { name: 'Board columns' });
      const limits = within(panel).getAllByRole('spinbutton');
      expect(limits).toHaveLength(5);
      fireEvent.change(limits[3], { target: { value: '4' } });
      fireEvent.click(within(panel).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      const saved = h.saveColumns.mock.calls[0][0];
      expect(saved).toHaveLength(5);
      expect(saved.find((c) => c.status === 'REVIEW')?.wipLimit).toBe(4);
    });

    it('is view-only below Scheduler', () => {
      h.canConfigure = false;
      renderWithRouter(<Board2Page />);
      openPanel();
      const panel = screen.getByRole('dialog', { name: 'Board columns' });
      expect(within(panel).queryByRole('button', { name: 'Save' })).toBeNull();
    });

    it('does not open on stand-in columns when the read failed, and reads them again', () => {
      h.configFailed = true;
      renderWithRouter(<Board2Page />);
      openPanel();
      expect(screen.queryByRole('dialog', { name: 'Board columns' })).toBeNull();
      expect(h.retryColumns).toHaveBeenCalledTimes(1);
      expect(h.toastError).toHaveBeenCalledWith("Couldn't load this board's columns — try again.");
    });

    it('says the columns are still loading, without calling that a failure', () => {
      h.configLoading = true;
      renderWithRouter(<Board2Page />);
      openPanel();
      expect(screen.queryByRole('dialog', { name: 'Board columns' })).toBeNull();
      expect(h.toastInfo).toHaveBeenCalledWith(
        "Still loading this board's columns — try again in a moment.",
      );
      expect(h.toastError).not.toHaveBeenCalled();
      expect(h.retryColumns).not.toHaveBeenCalled();
    });

    it('sorts the backlog pane by the same choice', () => {
      h.views = { views: [], board_prefs: { backlog_open: true } };
      seed([
        t({ id: 'Low', status: 'BACKLOG', priorityRank: 9, progress: 80 }),
        t({ id: 'High', status: 'BACKLOG', priorityRank: 1, progress: 5 }),
      ]);
      renderWithRouter(<Board2Page />);
      const order = () =>
        [
          ...screen
            .getByTestId('board2-backlog')
            .querySelectorAll<HTMLElement>('[data-board2-card]'),
        ].map((c) => c.dataset.board2Card);
      expect(order()).toEqual(['High', 'Low']);
      openMenu();
      fireEvent.click(screen.getByRole('menuitemradio', { name: '% complete' }));
      expect(order()).toEqual(['Low', 'High']);
    });

    it('opens a linked sort and card switches, and falls back on an unknown sort', () => {
      seed([
        t({ id: 'Low', priorityRank: 9, progress: 80 }),
        t({ id: 'High', priorityRank: 1, progress: 5 }),
      ]);
      const order = () =>
        [...document.querySelectorAll<HTMLElement>('[data-board2-card]')].map(
          (c) => c.dataset.board2Card,
        );
      const linked = renderWithRouter(<Board2Page />, {
        initialEntries: ['/?sort=percent_complete&wip=0&fields=0'],
      });
      expect(order()).toEqual(['Low', 'High']);
      openMenu();
      expect(screen.getByRole('menuitemcheckbox', { name: 'WIP limits' })).not.toBeChecked();
      expect(screen.getByRole('menuitemcheckbox', { name: 'Card fields' })).not.toBeChecked();
      linked.unmount();

      renderWithRouter(<Board2Page />, { initialEntries: ['/?sort=toString'] });
      expect(order()).toEqual(['High', 'Low']);
    });

    it('sorts the cards in a column', () => {
      seed([
        t({ id: 'Low', priorityRank: 9, progress: 80 }),
        t({ id: 'High', priorityRank: 1, progress: 5 }),
      ]);
      renderWithRouter(<Board2Page />);
      const order = () =>
        [...document.querySelectorAll<HTMLElement>('[data-board2-card]')].map(
          (c) => c.dataset.board2Card,
        );
      expect(order()).toEqual(['High', 'Low']);
      openMenu();
      fireEvent.click(screen.getByRole('menuitemradio', { name: '% complete' }));
      expect(order()).toEqual(['Low', 'High']);
    });
  });

  describe('card details', () => {
    const rich = () =>
      t({
        id: 'Card',
        qualifiedId: 'POL-212',
        storyPoints: 5,
        parentEpic: 'ep',
        labels: [{ id: LEGAL, name: 'Legal', color: 'blue', position: 0 }],
        customFields: { cf: 'Phase gate' },
        spi: 0.8,
        spiBand: 'behind',
        sprintPending: true,
        assignees: [
          { resourceId: 'r1', name: 'Ana Ruiz', units: 1 },
          { resourceId: 'r2', name: 'Bo Li', units: 1 },
        ],
      });
    const cardButton = () => document.querySelector('[data-board2-card="Card"]')!;
    beforeEach(() => {
      seed([rich()]);
      (h.tasks as Task[]).push(t({ id: 'ep', name: 'Checkout', taskType: 'epic' }));
      h.customFields = [
        {
          id: 'cf',
          name: 'Gate',
          fieldType: 'TEXT',
          required: false,
          options: [],
          order: 0,
          showOnCard: true,
          serverVersion: 1,
        },
      ];
      h.overalloc = new Map([['r2:Card', 1.4]]);
    });

    it('a comfortable card shows them and is described by them, not named by them', () => {
      renderWithRouter(<Board2Page />);
      const c = cardButton();
      for (const text of ['POL-212', '5 pts', 'Epic: Checkout', 'Legal', 'Phase gate']) {
        expect(within(c as HTMLElement).getByText(text)).toBeTruthy();
      }
      const details = document.getElementById(c.getAttribute('aria-describedby')!)!;
      expect(details.textContent).toContain('5 pts');
      expect(details.getAttribute('aria-hidden')).toBe('true');
      expect(c.textContent).toContain('Pending acceptance');
      expect(c.textContent).toContain('2 people');
      expect(c.textContent).toContain('Assigned 1.4× capacity');
      expect(c.textContent).toContain('Bookings made on the Team tab are not counted here.');
    });

    it('draws non-humans in the owner stack as named tiles and does not count them as people', () => {
      const bot = { resourceId: 'r3', name: 'Planner Bot', units: 1, kind: 'ai_agent' as const };
      const rig = { resourceId: 'r4', name: 'Test Rig', units: 1, kind: 'machine' as const };
      const [ana, bo] = rich().assignees;
      const draw = (assignees: Task['assignees']) => {
        seed([t({ id: 'Card', assignees })]);
        return renderWithRouter(<Board2Page />);
      };

      const mixed = draw([ana, bot]);
      const c = cardButton() as HTMLElement;
      expect(within(c).getByRole('img', { name: 'Planner Bot (AI agent)' })).toBeTruthy();
      expect(within(c).getByText('AR')).toBeTruthy();
      expect(within(c).queryByText('PB')).toBeNull();
      expect(c.textContent).toContain('2 assignees');
      expect(c.textContent).not.toContain('people');
      mixed.unmount();

      // Past the cap of three, the count covers the hidden machine too.
      const capped = draw([ana, bo, bot, rig]);
      expect(cardButton().textContent).toContain('1 more assignee');
      capped.unmount();

      // One owner: the tile beside the printed name, and no initials.
      draw([bot]);
      const solo = cardButton() as HTMLElement;
      expect(within(solo).getByRole('img', { name: 'AI agent' })).toBeTruthy();
      expect(within(solo).getByText('Planner Bot')).toBeTruthy();
      expect(within(solo).queryByText('PB')).toBeNull();
    });

    it('SPI appears only once turned on', () => {
      renderWithRouter(<Board2Page />);
      expect(cardButton().textContent).not.toContain('SPI');
      fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'SPI on cards' }));
      expect(cardButton().textContent).toContain('SPI 0.80, behind schedule');
    });

    it('grouped by epic, the card does not repeat the lane it is in', () => {
      h.views = { views: [], board_prefs: { group: 'epic' } };
      renderWithRouter(<Board2Page />);
      expect(cardButton().textContent).not.toContain('Epic: Checkout');
    });

    it('compact stays one line, and turning Card fields off hides them', () => {
      h.views = { views: [], board_prefs: { density: 'compact' } };
      const { unmount } = renderWithRouter(<Board2Page />);
      expect(cardButton().textContent).not.toContain('5 pts');
      expect(cardButton().hasAttribute('aria-describedby')).toBe(false);
      unmount();
      h.views = { views: [], board_prefs: {} };
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Card fields' }));
      expect(cardButton().textContent).toBe('Card');
    });
  });

  it('Tech debt only narrows the board and counts as a filter', () => {
    seed([t({ id: 'Refactor', taskType: 'tech_debt' }), t({ id: 'Feature' })]);
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tech debt only' }));
    expect(screen.queryByText('Feature')).toBeNull();
    expect(screen.getByText('Refactor')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Filter, 1 active' })).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tech debt only' }));
    expect(screen.getByText('Feature')).toBeTruthy();
  });

  it('Tech debt only is named when it hides everything, and clears from there', () => {
    seed([t({ id: 'Feature' })]);
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tech debt only' }));
    expect(screen.getByText(/0 of 1 cards match Tech debt/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear 1 filter' }));
    expect(screen.getByText('Feature')).toBeTruthy();
  });

  it('Undo after Clear turns Tech debt only back on', () => {
    h.toastAction.mockClear();
    seed([t({ id: 'Feature' })]);
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tech debt only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear 1 filter' }));
    const undo = h.toastAction.mock.lastCall?.[1] as { onClick: () => void };
    act(() => undo.onClick());
    expect(screen.queryByText('Feature')).toBeNull();
    expect(screen.getByRole('button', { name: 'Filter, 1 active' })).toBeTruthy();
  });

  it('puts the secondary controls in the overflow menu', () => {
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
    for (const name of ['Card fields', 'WIP limits', 'Collapse Done']) {
      expect(screen.getByRole('menuitemcheckbox', { name })).toBeTruthy();
    }
  });

  describe('filter', () => {
    const openPanel = () => fireEvent.click(screen.getByRole('button', { name: /^Filter/ }));
    const toggle = (name: RegExp | string) =>
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('checkbox', { name }));
    // By card, not by text: the panel has a "Mine" preset of its own.
    const shown = () =>
      ['Mine', 'Anas', 'Nobody'].filter((n) =>
        document.querySelector(`[data-board2-card="${n}"], [data-backlog-card="${n}"]`),
      );

    beforeEach(() => {
      seed([
        t({
          id: 'Mine',
          finish: '2099-01-01',
          priorityRank: 1,
          assignees: [{ resourceId: KAY, name: 'Kay', units: 100 }],
        }),
        t({
          id: 'Anas',
          finish: '2099-01-01',
          priorityRank: 9,
          labels: [{ id: LEGAL, name: 'Legal', color: 'blue', position: 0 }],
          assignees: [{ resourceId: ANA, name: 'Ana Ruiz', units: 100 }],
        }),
        t({ id: 'Nobody', plannedStart: '2020-01-01', finish: '2020-01-05' }),
      ]);
    });

    it.each([
      [/^Me/, ['Mine']],
      [/^Ana Ruiz/, ['Anas']],
      ['Overdue only', ['Nobody']],
      ['Unassigned only', ['Nobody']],
      ['Priority: High', ['Mine']],
    ])('narrows the cards by %s', (name, expected) => {
      renderWithRouter(<Board2Page />);
      openPanel();
      toggle(name);
      expect(shown()).toEqual(expected);
      expect(screen.getByRole('button', { name: 'Filter, 1 active' })).toBeTruthy();
    });

    it('counts matches over the cards on the board', () => {
      renderWithRouter(<Board2Page />, { initialEntries: [`/?owner=${ANA}`] });
      expect(screen.getByTestId('filter-result').textContent).toBe('1 of 3 cards');
    });

    it('honors a link made on the older board', () => {
      renderWithRouter(<Board2Page />, { initialEntries: [`/?fa=${ANA}&fl=${LEGAL}`] });
      expect(shown()).toEqual(['Anas']);
      expect(screen.getByRole('button', { name: 'Filter, 2 active' })).toBeTruthy();
    });

    it('marks Status: Backlog as not applied while scoped to a sprint, and hides nothing', () => {
      h.sprintId = 's1';
      seed([t({ id: 'Mine', sprintId: 's1' })]);
      renderWithRouter(<Board2Page />, { initialEntries: ['/?status=BACKLOG'] });
      expect(shown()).toEqual(['Mine']);
      expect(
        screen.getByRole('button', {
          name: 'Remove Status: Backlog, not applied on Board, not in a sprint filter',
        }),
      ).toBeTruthy();
    });

    it('filters the backlog pane too', () => {
      seed([
        t({
          id: 'Mine',
          status: 'BACKLOG',
          assignees: [{ resourceId: KAY, name: 'Kay', units: 1 }],
        }),
        t({ id: 'Nobody', status: 'BACKLOG' }),
      ]);
      h.views = { views: [], board_prefs: { backlog_open: true } };
      renderWithRouter(<Board2Page />, { initialEntries: ['/?owner=me'] });
      expect(shown()).toEqual(['Mine']);
    });

    it('draws the skeleton until an opening filter is answered', () => {
      h.match = { status: 'first-load', ids: null, retry: vi.fn() };
      renderWithRouter(<Board2Page />, { initialEntries: ['/?owner=me'] });
      expect(shown()).toEqual([]);
    });

    it('"/" opens the panel on its search box', () => {
      renderWithRouter(<Board2Page />);
      fireEvent.keyDown(document.body, { key: '/' });
      expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search tasks' }));
    });

    it('"/" stays quiet under a modal dialog, but not under a closed drawer', () => {
      renderWithRouter(<Board2Page />);
      const overlay = document.body.appendChild(document.createElement('div'));
      onTestFinished(() => overlay.remove());
      overlay.innerHTML = '<div role="dialog" aria-modal="true" aria-label="Other"></div>';
      fireEvent.keyDown(document.body, { key: '/' });
      expect(screen.queryByRole('searchbox', { name: 'Search tasks' })).toBeNull();
      // Closed and still mounted: slid away under aria-hidden.
      overlay.setAttribute('aria-hidden', 'true');
      fireEvent.keyDown(document.body, { key: '/' });
      expect(screen.getByRole('searchbox', { name: 'Search tasks' })).toBeTruthy();
    });

    it('names the filter on the exported PDF', async () => {
      let printed = '';
      h.exportPdf.mockImplementationOnce((...args: unknown[]) => {
        printed = (args[0] as HTMLElement).textContent ?? '';
        return Promise.resolve();
      });
      renderWithRouter(<Board2Page />, { initialEntries: [`/?owner=${ANA}&fp=low`] });
      fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Export PDF' }));
      // RTL's waitFor runs inside act, so the unmount after the export is covered.
      await waitFor(() =>
        expect(document.querySelector('[data-print-text="masthead"]')).toBeNull(),
      );
      expect(printed).toContain('Filtered — Owner: Ana Ruiz · Priority: Low');
    });

    it('restores only its own stored filters, never a stored person', () => {
      localStorage.setItem(
        'trueppm.board.p1.facets',
        JSON.stringify({ assignees: [ANA], priority: ['high'], due: [], labels: [] }),
      );
      renderWithRouter(<Board2Page />);
      expect(shown()).toEqual(['Mine']);
      expect(screen.getByRole('button', { name: 'Filter, 1 active' })).toBeTruthy();
    });

    it('phone: a picked lane the filter removes falls back to all lanes', () => {
      h.desktop = false;
      seed([
        t({ id: 'In A' }),
        t({ id: 'ph2', name: 'Build', parentId: null, isSummary: true, isPhase: true }),
        t({ id: 'In B', parentId: 'ph2', isCritical: true }),
      ]);
      renderWithRouter(<Board2Page />);
      const lane = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lane' });
      fireEvent.change(lane, { target: { value: 'ph' } });
      expect(screen.queryByText('In B')).toBeNull();
      openPanel();
      toggle('Critical only');
      expect(screen.getByText('In B')).toBeTruthy();
      expect(lane.value).toBe('all');
    });

    const checked = (name: string | RegExp) =>
      within(screen.getByRole('dialog')).getByRole<HTMLInputElement>('checkbox', { name }).checked;

    it.each([
      [`fa=__unassigned__,${ANA}`, 'Unassigned only', /^Ana Ruiz/, ['Anas']],
      [`owner=${ANA}&fa=__unassigned__`, 'Unassigned only', /^Ana Ruiz/, ['Anas']],
      ['fd=overdue,this_week', 'Due this week', 'Overdue only', ['Nobody']],
    ])('keeps the shared half of the link ?%s and says so', (query, local, shared, expected) => {
      h.toastInfo.mockClear();
      renderWithRouter(<Board2Page />, { initialEntries: [`/?${query}`] });
      expect(shown()).toEqual(expected);
      expect(h.toastInfo).toHaveBeenCalledTimes(1);
      expect(h.toastInfo).toHaveBeenCalledWith("1 filter in the link wasn't understood");
      openPanel();
      expect(checked(local)).toBe(false);
      expect(checked(shared)).toBe(true);
    });

    it.each([
      ['Unassigned only', /^Ana Ruiz/],
      ['Due this week', 'Overdue only'],
    ])('choosing %s or its shared opposite clears the other', async (local, shared) => {
      h.toastInfo.mockClear();
      renderWithRouter(<Board2Page />);
      openPanel();
      toggle(local);
      toggle(shared);
      await waitFor(() => expect(checked(local)).toBe(false));
      expect(checked(shared)).toBe(true);
      toggle(local);
      await waitFor(() => expect(checked(shared)).toBe(false));
      expect(checked(local)).toBe(true);
      expect(h.toastInfo).not.toHaveBeenCalled();
    });

    it('ignores a stored value the link excludes, without a notice or erasing it', () => {
      h.toastInfo.mockClear();
      const stored = JSON.stringify({
        assignees: ['__unassigned__'],
        priority: [],
        due: [],
        labels: [],
      });
      localStorage.setItem('trueppm.board.p1.facets', stored);
      renderWithRouter(<Board2Page />, { initialEntries: [`/?owner=${ANA}`] });
      expect(shown()).toEqual(['Anas']);
      expect(h.toastInfo).not.toHaveBeenCalled();
      expect(localStorage.getItem('trueppm.board.p1.facets')).toBe(stored);
    });

    it.each([
      ['with a shared filter', `/?owner=${ANA}`, '2 filters cleared.'],
      ['on its own', '/', '1 filter cleared.'],
    ])('Undo brings back a restored Board filter %s', (_, entry, message) => {
      h.toastAction.mockClear();
      const key = 'trueppm.board.p1.facets';
      // No card is medium priority, so the board offers Clear filters.
      localStorage.setItem(
        key,
        JSON.stringify({ assignees: [], priority: ['medium'], due: [], labels: [] }),
      );
      renderWithRouter(<Board2Page />, { initialEntries: [entry] });
      fireEvent.click(screen.getByRole('button', { name: /^Clear \d filters?$/ }));
      expect(shown()).toEqual(['Mine', 'Anas', 'Nobody']);
      expect(h.toastAction.mock.calls[0]?.[0]).toBe(message);
      const undo = h.toastAction.mock.calls[0]?.[1] as { onClick: () => void };
      act(() => undo.onClick());
      expect(shown()).toEqual([]);
      expect(localStorage.getItem(key)).toContain('medium');
    });

    it('says nothing matches, and Clear filters drops shared and Board-only filters', () => {
      renderWithRouter(<Board2Page />, { initialEntries: [`/?owner=${ANA}&fp=high`] });
      expect(screen.getByText(/0 of 3 cards match/).textContent).toBe(
        '0 of 3 cards match Owner: Ana Ruiz · Priority: High · Clear 2 filters',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Clear 2 filters' }));
      expect(shown()).toEqual(['Mine', 'Anas', 'Nobody']);
    });
  });

  describe('My tasks memory (#5614)', () => {
    const KEY = 'trueppm.boardFilter.mine.u1.p1';
    const chip = () => screen.queryByRole('button', { name: 'Remove Owner: Me filter' });
    const shown = () =>
      ['Mine', 'Anas'].filter((n) => document.querySelector(`[data-board2-card="${n}"]`));
    const press = (key: string) => fireEvent.keyDown(document.body, { key });

    beforeEach(() => {
      h.memberRole = 100;
      seed([
        t({ id: 'Mine', assignees: [{ resourceId: KAY, name: 'Kay', units: 100 }] }),
        t({ id: 'Anas', assignees: [{ resourceId: ANA, name: 'Ana Ruiz', units: 100 }] }),
      ]);
    });

    it('turns Mine on for a Member on a bare URL, without storing anything', () => {
      renderWithRouter(<Board2Page />);
      expect(chip()).toBeTruthy();
      expect(shown()).toEqual(['Mine']);
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('leaves a Scheduler unfiltered, unless they chose Mine before', () => {
      h.memberRole = 200;
      const first = renderWithRouter(<Board2Page />);
      expect(chip()).toBeNull();
      press('m');
      expect(localStorage.getItem(KEY)).toBe('1');
      first.unmount();
      renderWithRouter(<Board2Page />);
      expect(shown()).toEqual(['Mine']);
    });

    it.each([`/?owner=${ANA}`, '/?status=NOT_STARTED', '/?fp=high'])(
      'leaves the link %s and the stored choice alone',
      (url) => {
        localStorage.setItem(KEY, '1');
        renderWithRouter(<Board2Page />, { initialEntries: [url] });
        expect(chip()).toBeNull();
        expect(localStorage.getItem(KEY)).toBe('1');
      },
    );

    it.each([
      ['the M key', () => press('m')],
      ['the chip', () => fireEvent.click(chip()!)],
      ['Clear all', () => fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))],
      [
        'the panel preset',
        () => {
          fireEvent.click(screen.getByRole('button', { name: /^Filter/ }));
          const dialog = screen.getByRole('dialog');
          fireEvent.click(within(dialog).getByRole('button', { name: /^Mine/ }));
        },
      ],
      [
        'Unassigned only',
        () => {
          fireEvent.click(screen.getByRole('button', { name: /^Filter/ }));
          const dialog = screen.getByRole('dialog');
          fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Unassigned only' }));
        },
      ],
    ])('remembers Mine turned off with %s', (_, act_) => {
      const first = renderWithRouter(<Board2Page />);
      act_();
      expect(chip()).toBeNull();
      expect(localStorage.getItem(KEY)).toBe('0');
      first.unmount();
      renderWithRouter(<Board2Page />);
      expect(chip()).toBeNull();
    });

    it('stores Mine again when Clear all is undone', () => {
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
      const [, action] = h.toastAction.mock.lastCall as [string, { onClick: () => void }];
      act(() => action.onClick());
      expect(chip()).toBeTruthy();
      expect(localStorage.getItem(KEY)).toBe('1');
    });

    it('decides again for another project without a remount', () => {
      localStorage.setItem('trueppm.boardFilter.mine.u1.p2', '0');
      function Harness() {
        const navigate = useNavigate();
        return (
          <>
            <button
              type="button"
              onClick={() => {
                h.projectId = h.projectId === 'p1' ? 'p2' : 'p1';
                void navigate(`/${h.projectId}`);
              }}
            >
              switch
            </button>
            <Board2Page />
          </>
        );
      }
      renderWithProvidersAndRouter(<Harness />);
      expect(chip()).toBeTruthy();
      const swap = () => fireEvent.click(screen.getByRole('button', { name: 'switch' }));
      swap();
      expect(chip()).toBeNull();
      swap();
      expect(chip()).toBeTruthy();
    });

    it('holds the skeleton until the preference is known and the filter answered', () => {
      h.roleLoading = true;
      const first = renderWithRouter(<Board2Page />);
      expect(screen.getByTestId('board2-skeleton')).toBeTruthy();
      first.unmount();
      h.roleLoading = false;
      h.match = { status: 'filtering', ids: null, retry: vi.fn() };
      renderWithRouter(<Board2Page />);
      expect(screen.getByTestId('board2-skeleton')).toBeTruthy();
      expect(shown()).toEqual([]);
    });

    it('neither waits nor seeds offline', () => {
      h.online = false;
      h.roleLoading = true;
      renderWithRouter(<Board2Page />);
      expect(screen.queryByTestId('board2-skeleton')).toBeNull();
      expect(shown()).toEqual(['Mine', 'Anas']);
    });

    it('does not overwrite a stored "Unassigned only" with the Member default', () => {
      localStorage.setItem(
        'trueppm.board.p1.facets',
        JSON.stringify({ assignees: ['__unassigned__'], priority: [], due: [], labels: [] }),
      );
      renderWithRouter(<Board2Page />);
      expect(chip()).toBeNull();
      expect(localStorage.getItem('trueppm.board.p1.facets')).toContain('__unassigned__');
    });

    it('tells a Member with no cards that Mine is on, and offers to clear it', () => {
      seed([t({ id: 'Anas', assignees: [{ resourceId: ANA, name: 'Ana Ruiz', units: 100 }] })]);
      renderWithRouter(<Board2Page />);
      expect(screen.getByText(/0 of 1 cards match/).textContent).toBe(
        '0 of 1 cards match Owner: Me · Clear 1 filter',
      );
      fireEvent.click(screen.getByRole('button', { name: 'Clear 1 filter' }));
      expect(shown()).toEqual(['Anas']);
      expect(localStorage.getItem(KEY)).toBe('0');
    });
  });

  it('keeps a long blocked reason inside the card and readable in full (#5364)', () => {
    seed([t({ id: 'Webinar prep', isBlocked: true })]);
    renderWithRouter(<Board2Page />);
    const chip = screen.getByTitle('Blocked: waiting on a predecessor');
    expect(chip.className).toContain('max-w-full');
    expect(chip.className).not.toContain('shrink-0');
    expect(screen.getByRole('button', { name: /waiting on a predecessor/ })).toBeTruthy();
  });

  it('withholds drag and Add card from a viewer', () => {
    h.role = 0;
    renderWithRouter(<Board2Page />);
    expect(screen.queryByRole('button', { name: 'Add card' })).toBeNull();
    const card = screen.getByText('Write brief').closest('button')!;
    fireEvent.keyDown(card, { key: ' ' });
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    fireEvent.keyDown(card, { key: ' ' });
    expect(h.move).not.toHaveBeenCalled();
  });

  it('says it is showing a saved copy when offline', () => {
    h.online = false;
    renderWithRouter(<Board2Page />);
    expect(screen.getByText(/Board is showing your .* copy/)).toBeTruthy();
  });

  it('renders the skeleton with real column headers while loading', () => {
    h.isLoading = true;
    renderWithRouter(<Board2Page />);
    expect(screen.getByTestId('board2-skeleton')).toBeTruthy();
    expect(screen.getByText('In Progress')).toBeTruthy();
  });

  it('an empty board keeps its columns and offers Add task', () => {
    h.tasks = [];
    renderWithRouter(<Board2Page />);
    expect(screen.getByTestId('board2-colhead-COMPLETE')).toBeTruthy();
    expect(screen.getByText(/No tasks yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '+ Add task' }));
    expect(screen.getByLabelText('New card name')).toBeTruthy();
  });

  // A flat project (no phases, nothing in the backlog) whose cards are all outside the
  // selected iteration must not be told it has no tasks (#5521).
  it('an empty sprint is named as the cause, not a filter, and offers all tasks', () => {
    h.sprintId = 's1';
    h.iterationLabel = 'Cycle';
    onTestFinished(() => {
      h.iterationLabel = undefined;
    });
    seed([t({ id: 'Other sprint', sprintId: 's2' })]);
    renderWithRouter(<Board2Page />);
    expect(screen.getByText(/This cycle \(Sprint 1\) has no cards yet/)).toBeTruthy();
    expect(screen.queryByText(/No tasks yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all tasks' }));
    expect(h.setSprint).toHaveBeenCalledWith(null);
  });

  // The cards are scoped by the id in the link, so the cause is the same whether or not the
  // sprint behind it can be named. Run through the real scope hook, not its stub.
  it.each([
    ['is still loading', { isLoading: true, error: null, empty: true }],
    ['could not be read', { isLoading: false, error: new Error('500'), empty: true }],
    ['no longer has it (deleted)', { isLoading: false, error: null, empty: false }],
  ])('an empty sprint is still the cause when the sprint list %s', (_, read) => {
    h.realScope = true;
    h.sprintsRead = read;
    seed([t({ id: 'Other sprint', sprintId: 's2' })]);
    renderWithRouter(<Board2Page />, { initialEntries: [`/?sprint=${GONE}`] });
    expect(screen.getByText(/The selected sprint has no cards yet/)).toBeTruthy();
    expect(screen.queryByText(/No tasks yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all tasks' }));
    expect(screen.getByText('Other sprint')).toBeTruthy();
  });

  it('a project with no cards is not blamed on the selected sprint', () => {
    h.sprintId = 's1';
    h.tasks = [];
    renderWithRouter(<Board2Page />);
    expect(screen.getByText(/No tasks yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show all tasks' })).toBeNull();
  });

  it('a project whose only cards are in the backlog does not say it has no tasks', () => {
    seed([t({ id: 'Idea', status: 'BACKLOG' })]);
    renderWithRouter(<Board2Page />);
    expect(screen.getByText(/Nothing committed yet: 1 in/)).toBeTruthy();
    expect(screen.queryByText(/No tasks yet/)).toBeNull();
  });

  it.each([
    ['offline', () => (h.online = false), /Board is showing your .* copy/],
    ['closed sprint', () => (h.sprintClosed = true), null],
  ])('%s: the notice sits under the column headers, not above them', (_, set, text) => {
    set();
    renderWithRouter(<Board2Page />);
    const notice = text ? screen.getByText(text) : screen.getByTestId('closed-banner');
    const headers = screen.getByRole('group', { name: 'Columns' });
    expect(headers.compareDocumentPosition(notice)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getAllByRole('toolbar')).toHaveLength(1);
  });

  it('shows the neutral error state when nothing was ever loaded', () => {
    h.isLoading = false;
    h.error = new Error('boom');
    (h as { tasks: unknown }).tasks = undefined;
    renderWithRouter(<Board2Page />);
    expect(screen.getByText(/could not be loaded/i)).toBeTruthy();
  });

  it('opens task detail on click and on Enter, but not on Space (pickup)', () => {
    renderWithRouter(<Board2Page />);
    expect(screen.queryByTestId('drawer')).toBeNull();
    const card = screen.getByText('Write brief').closest('button')!;
    fireEvent.keyDown(card, { key: ' ' });
    fireEvent.keyUp(card, { key: ' ' });
    expect(screen.queryByTestId('drawer')).toBeNull();
    fireEvent.keyDown(card, { key: 'Escape' });
    fireEvent.click(card);
    expect(screen.getByTestId('drawer').textContent).toBe('Write brief');
  });

  it('moves focus between cards in a column with ArrowDown and ArrowUp', () => {
    seed([
      t({ id: 'A', status: 'IN_PROGRESS' }),
      t({ id: 'B', status: 'IN_PROGRESS' }),
      t({ id: 'C', status: 'IN_PROGRESS' }),
    ]);
    renderWithRouter(<Board2Page />);
    const a = screen.getByText('A').closest('button')!;
    const b = screen.getByText('B').closest('button')!;
    const c = screen.getByText('C').closest('button')!;
    a.focus();
    fireEvent.keyDown(a, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(b);
    fireEvent.keyDown(b, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(c);
    fireEvent.keyDown(c, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(c);
    fireEvent.keyDown(c, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(b);
  });
  it('phone: every card carries a 44px "Move to…" that moves it through the same write', () => {
    h.desktop = false;
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Move Write brief to…' }));
    const list = screen.getByRole('list', { name: 'Move Write brief to' });
    // The card's own column is not a destination.
    expect(within(list).queryByRole('button', { name: 'To Do' })).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: 'Review' }));
    expect(h.move).toHaveBeenCalledWith({
      projectId: 'p1',
      taskId: 'Write brief',
      status: 'REVIEW',
    });
    expect(screen.getByText(/Moved Write brief to Review/).getAttribute('role')).toBe('status');
  });

  it('mounts the offline queue driver for the project, so queued moves flush on reconnect', () => {
    h.offline.mockClear();
    renderWithRouter(<Board2Page />);
    expect(h.offline).toHaveBeenCalledWith('p1');
  });

  it('phone: a viewer gets no "Move to…"', () => {
    h.desktop = false;
    h.role = 1;
    renderWithRouter(<Board2Page />);
    expect(screen.queryByRole('button', { name: /^Move .* to…$/ })).toBeNull();
  });

  it('desktop: cards have no "Move to…" (drag and the keyboard pick-up cover it)', () => {
    renderWithRouter(<Board2Page />);
    expect(screen.queryByRole('button', { name: /^Move .* to…$/ })).toBeNull();
  });

  describe('named lanes inside a column', () => {
    const cell = (key: string) => within(screen.getByTestId(`board2-cell-${key}`));
    const press = (el: HTMLElement, ...keys: string[]) =>
      keys.forEach((key) => fireEvent.keyDown(el, { key }));
    beforeEach(() => {
      h.lanes = {
        IN_PROGRESS: [
          { key: 'build', label: 'Build', wipLimit: null },
          { key: 'support', label: 'Support', wipLimit: 1 },
        ],
      };
      seed([
        t({ id: 'Brief' }),
        t({ id: 'Story', status: 'IN_PROGRESS' }),
        t({ id: 'Orphan', status: 'IN_PROGRESS', boardLane: 'deleted' }),
        t({ id: 'Bug 1', status: 'IN_PROGRESS', boardLane: 'support' }),
        t({ id: 'Bug 2', status: 'IN_PROGRESS', boardLane: 'support' }),
      ]);
    });

    it('draws each lane as its own track; an unset or deleted lane falls to the first', () => {
      renderWithRouter(<Board2Page />);
      expect(cell('IN_PROGRESS#build').getByText('Story')).toBeTruthy();
      expect(cell('IN_PROGRESS#build').getByText('Orphan')).toBeTruthy();
      expect(cell('IN_PROGRESS#support').getByText('Bug 1')).toBeTruthy();
      expect(screen.queryByTestId('board2-cell-IN_PROGRESS')).toBeNull();
      expect(screen.getByRole('list', { name: 'In Progress · Support in Discovery' })).toBeTruthy();
    });

    it('a lane has its own count and limit, beside the column total', () => {
      renderWithRouter(<Board2Page />);
      const support = screen.getByTestId('board2-lanehead-IN_PROGRESS#support');
      expect(support.dataset['wip']).toBe('over');
      expect(support.textContent).toContain('▲ WIP 2/1');
      expect(support.textContent).toContain('over limit');
      expect(screen.getByTestId('board2-lanehead-IN_PROGRESS#build').textContent).not.toMatch(
        /WIP/,
      );
      expect(screen.getByTestId('board2-colhead-IN_PROGRESS').textContent).toContain('WIP 4/1');
      fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'WIP limits' }));
      expect(support.textContent).not.toContain('WIP');
    });

    it('a drag to another lane writes the lane, keeps the status and asks nothing', () => {
      renderWithRouter(<Board2Page />);
      fireEvent.dragStart(screen.getByRole('button', { name: /^Story/ }));
      fireEvent.drop(screen.getByTestId('board2-cell-IN_PROGRESS#support'));
      expect(h.move).toHaveBeenCalledWith({
        projectId: 'p1',
        taskId: 'Story',
        status: 'IN_PROGRESS',
        boardLane: 'support',
      });
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });

    it('a drop back on its own lane writes nothing, even when that lane is the fallback', () => {
      renderWithRouter(<Board2Page />);
      fireEvent.dragStart(screen.getByRole('button', { name: /^Orphan/ }));
      fireEvent.drop(screen.getByTestId('board2-cell-IN_PROGRESS#build'));
      expect(h.move).not.toHaveBeenCalled();
    });

    it('the keyboard pick-up steps through lanes and names them', () => {
      renderWithRouter(<Board2Page />);
      const bug = screen.getByRole('button', { name: /^Bug 1/ });
      press(bug, ' ', 'ArrowLeft');
      expect(screen.getByText(/Over In Progress · Build/).getAttribute('role')).toBe('status');
      press(bug, ' ');
      expect(h.move).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'IN_PROGRESS', boardLane: 'build' }),
      );
      expect(screen.getByText(/Moved Bug 1 to In Progress · Build/).getAttribute('role')).toBe(
        'status',
      );
      // Out of the column: the lane is cleared, because it belongs to the column.
      press(bug, ' ', 'ArrowRight', ' ');
      expect(h.move).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'REVIEW', boardLane: '' }),
      );
    });

    it('a new card is filed in the first lane by name', () => {
      h.lanes = { NOT_STARTED: [{ key: 'ready', label: 'Ready', wipLimit: null }] };
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('button', { name: 'Add card' }));
      fireEvent.change(screen.getByLabelText('New card name'), { target: { value: 'New' } });
      fireEvent.submit(screen.getByRole('form', { name: 'Add card' }));
      expect(h.create.mock.calls[0][0]).toMatchObject({ name: 'New', board_lane: 'ready' });
    });

    it('arrows move focus from lane to lane', () => {
      renderWithRouter(<Board2Page />);
      const story = screen.getByRole('button', { name: /^Story/ });
      story.focus();
      press(story, 'ArrowRight');
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Bug 1/ }));
    });

    it('a move into the column from outside still confirms on the column limit', () => {
      renderWithRouter(<Board2Page />);
      fireEvent.dragStart(screen.getByRole('button', { name: /^Brief/ }));
      fireEvent.drop(screen.getByTestId('board2-cell-IN_PROGRESS#build'));
      expect(h.move).not.toHaveBeenCalled();
      expect(screen.getByRole('alertdialog')).toBeTruthy();
    });

    it('phone: the column lists its lanes, a card names its own, and Move to… offers the rest', () => {
      h.desktop = false;
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('tab', { name: /In Progress/ }));
      const lanes = screen.getByRole('list', { name: 'Lanes in this column' });
      expect(within(lanes).getAllByRole('listitem')).toHaveLength(2);
      expect(lanes.textContent).toContain('▲ WIP 2/1');
      expect(screen.getAllByText('Lane: In Progress · Support')).toHaveLength(2);
      fireEvent.click(screen.getByRole('button', { name: 'Move Bug 1 to…' }));
      const list = screen.getByRole('list', { name: 'Move Bug 1 to' });
      expect(
        within(list)
          .getAllByRole('button')
          .map((b) => b.textContent),
      ).toEqual(['To Do', 'In Progress · Build', 'Review', 'Done']);
      fireEvent.click(within(list).getByRole('button', { name: 'In Progress · Build' }));
      expect(h.move).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'IN_PROGRESS', boardLane: 'build' }),
      );
    });
  });

  describe('phone options sheet', () => {
    const openSheet = () => {
      h.desktop = false;
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('button', { name: 'Board options' }));
      return screen.getByRole('dialog', { name: 'Board options' });
    };

    it('lists its rows in order, and an empty backlog row explains itself', () => {
      const sheet = openSheet();
      const rows = within(sheet).getAllByRole('button');
      expect(rows.map((b) => b.textContent)).toEqual([
        'Backlog · empty',
        'GroupPhase ›',
        'DensityComfortable ›',
        'SortPriority ›',
        'Collapse Done',
        'Card fields✓',
        'Schedule Performance Index (SPI)',
        'Columns & WIP limits…',
        'Collapse all phases',
        'Add card',
        'Recently deleted…',
      ]);
      expect(rows[0].getAttribute('aria-disabled')).toBe('true');
      const note = document.getElementById(rows[0].getAttribute('aria-describedby')!);
      expect(note?.textContent).toBe('Nothing in the backlog');
      fireEvent.click(rows[0]);
      expect(screen.getByRole('dialog', { name: 'Board options' })).toBeTruthy();
    });

    it('Recently deleted closes the sheet and opens the project’s deleted tasks', () => {
      useDeleteSession.setState({ trashProjectId: null });
      const sheet = openSheet();
      fireEvent.click(within(sheet).getByRole('button', { name: 'Recently deleted…' }));
      expect(screen.queryByRole('dialog', { name: 'Board options' })).toBeNull();
      expect(useDeleteSession.getState().trashProjectId).toBe('p1');
      useDeleteSession.setState({ trashProjectId: null });
    });

    it('a compact card offers Delete only when the task can be deleted', () => {
      h.views = { views: [], board_prefs: { density: 'compact' } };
      seed([t({ id: 'A', canDelete: true }), t({ id: 'B', canDelete: false })]);
      h.desktop = false;
      renderWithRouter(<Board2Page />);
      fireEvent.click(screen.getByRole('button', { name: 'Actions for A' }));
      expect(screen.getByRole('menuitem', { name: /Delete/ })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Actions for B' })).toBeNull();
    });

    it('Backlog shows the backlog cards, each with "Move to…"', () => {
      seed([t({ id: 'A' }), t({ id: 'Idea', status: 'BACKLOG' })]);
      const sheet = openSheet();
      fireEvent.click(within(sheet).getByRole('button', { name: /^Backlog/ }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(
        within(screen.getByRole('tabpanel', { name: 'Backlog' })).getByText('Idea'),
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Move Idea to…' })).toBeTruthy();
      expect(screen.queryByText('A')).toBeNull();
    });

    it('Group and Density open to choices and save', () => {
      const sheet = openSheet();
      fireEvent.click(within(sheet).getByRole('button', { name: /^Group/ }));
      fireEvent.click(within(sheet).getByRole('button', { name: 'None' }));
      expect(h.patchViews).toHaveBeenCalledWith({ board_prefs: { group: 'none' } });
      expect(screen.queryByRole('combobox', { name: 'Lane' })).toBeNull();
    });

    it('Collapse all phases folds the phone lanes', () => {
      const sheet = openSheet();
      fireEvent.click(within(sheet).getByRole('button', { name: 'Collapse all phases' }));
      expect(screen.queryByText('Write brief')).toBeNull();
      const lane = screen.getByRole('button', { name: /^Discovery/ });
      expect(lane.getAttribute('aria-expanded')).toBe('false');
    });
  });

  it('Export PDF rasterizes the print surface once and then unmounts it', async () => {
    h.exportPdf.mockClear();
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export PDF' }));
    await vi.waitFor(() => expect(h.exportPdf).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-print-text="masthead"]')).toBeNull(),
    );
    expect(h.exportPdf.mock.calls[0]?.[1]?.destination).toBe('download');
  });

  it('the PDF says so when the last refresh failed', async () => {
    let printed = '';
    h.exportPdf.mockImplementationOnce((...args: unknown[]) => {
      printed = (args[0] as HTMLElement).textContent ?? '';
      return Promise.resolve();
    });
    h.error = new Error('offline');
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export PDF' }));
    // RTL's waitFor runs inside act, so the unmount after the export is covered.
    await waitFor(() => expect(document.querySelector('[data-print-text="masthead"]')).toBeNull());
    expect(printed).toContain('could not be refreshed');
    h.error = null;
  });

  it('Print board runs the same export with destination "print" (#1971)', async () => {
    h.exportPdf.mockClear();
    renderWithRouter(<Board2Page />);
    fireEvent.click(screen.getByRole('button', { name: /More board options/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Print board' }));
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(h.exportPdf).toHaveBeenCalledTimes(1));
    expect(h.exportPdf.mock.calls[0]?.[1]?.destination).toBe('print');
    await vi.waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith('Print dialog opened'));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-print-text="masthead"]')).toBeNull(),
    );
  });
});
