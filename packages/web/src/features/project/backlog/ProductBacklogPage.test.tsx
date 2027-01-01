import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, act, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useDeleteSession } from '@/features/taskDelete/deleteSession';
import { makeReceipt } from '@/features/taskDelete/testReceipt';
import { MemoryRouter } from 'react-router';
import type { ReactNode } from 'react';
import type { DragStartEvent, DragOverEvent, DragEndEvent } from '@dnd-kit/core';
import type { Task } from '@/types';
import type { ProductBacklog } from './types';
import { ProductBacklogPage } from './ProductBacklogPage';
import { PENDING_OPEN_MS } from './useOpenWhenLoaded';

// ── Controllable mock state ────────────────────────────────────────────────
// Everything the DesktopGroomingView reads is funneled through this hoisted
// object so each test can drive the exact loading / error / empty / populated /
// filtered / permission branch it exercises.
const h = vi.hoisted(() => ({
  loadMoreMutate: vi.fn(),
  /** Loads every remaining page (#2344); resolves the complete backlog. */
  ensureFull: vi.fn(),
  bp: { value: 'lg' as 'sm' | 'md' | 'lg' },
  backlog: { isLoading: true, isError: false, data: undefined as ProductBacklog | undefined },
  canManage: true,
  projectId: 'proj-1' as string | undefined,
  effectiveMethodology: undefined as string | undefined,
  labels: undefined as Array<{ id: string; name: string; color: string }> | undefined,
  /** What the stubbed `useSortable()` hands the drag handle to spread. */
  sortableAttributes: {} as Record<string, string>,
  sortableListeners: {} as Record<string, () => void>,
  /** Drives `useSortable().isDragging` so the lifted-row branch is reachable. */
  rowDragging: false,
  planned: [] as Array<{ id: string; name: string }>,
  /** The /sprint-forecast/ answer the backlog forecast strip renders (#2411). */
  forecast: undefined as Record<string, unknown> | undefined,
  filters: {
    query: '',
    dorStates: [] as string[],
    unestimatedOnly: false,
    labelIds: [] as string[],
  },
  filterActive: false,
  intent: null as { kind: string; projectId: string } | null,
  autoRankPending: false,
  createEpicError: false,
  autoRankMutate: vi.fn(),
  classifyTasks: [] as Task[],
  classifyState: null as { taskId: string; anchor: { x: number; y: number } } | null,
  classifyOpen: vi.fn(),
  scheduleTasksEnabled: undefined as boolean | undefined,
  setDorMutate: vi.fn(),
  reorderMutate: vi.fn(),
  reparentMutate: vi.fn(),
  quickAddMutate: vi.fn(),
  createEpicMutate: vi.fn(),
  createEpicReset: vi.fn(),
  navigate: vi.fn(),
  closeIntent: vi.fn(),
  resetFilters: vi.fn(),
  /** The caller's role ordinal (#3422) — drives the failure banner's retry gate. */
  role: 300 as number | null,
  /** `undefined` = the first poll has not resolved yet. */
  applicationStatus: 'running' as string | undefined,
  excludedPhases: [] as { name: string }[],
  undoMutate: vi.fn(),
  pasteUndo: vi.fn(),
  /** The paste receipt `useBacklogPaste` holds; `null` when nothing was pasted. */
  pasteReceipt: null as { canUndo: boolean; operationId: string; summary: object } | null,
  applyMutate: vi.fn(),
  // Captured DndContext callbacks — the drag machinery (reorder / reparent /
  // conflict) is unreachable via jsdom's pointer pipeline, so we mock the
  // context to capture its handlers and fire synthetic events directly.
  dnd: {} as {
    onDragStart?: (e: DragStartEvent) => void;
    onDragOver?: (e: DragOverEvent) => void;
    onDragEnd?: (e: DragEndEvent) => void;
    onDragCancel?: () => void;
  },
}));

// The methodology action is withheld from a non-admin; these specs assert it, so they run as one.
vi.mock('@/hooks/useAdminSettingsAccess', () => ({
  useAdminSettingsAccess: () => ({ verdict: 'admin', refetch: () => {} }),
}));
vi.mock('@dnd-kit/core', async (orig) => {
  const actual = await orig<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    // Passthrough DndContext that snapshots the page's handlers each render.
    DndContext: ({
      children,
      onDragStart,
      onDragOver,
      onDragEnd,
      onDragCancel,
    }: {
      children: ReactNode;
      onDragStart?: (e: DragStartEvent) => void;
      onDragOver?: (e: DragOverEvent) => void;
      onDragEnd?: (e: DragEndEvent) => void;
      onDragCancel?: () => void;
    }) => {
      h.dnd.onDragStart = onDragStart;
      h.dnd.onDragOver = onDragOver;
      h.dnd.onDragEnd = onDragEnd;
      h.dnd.onDragCancel = onDragCancel;
      return <>{children}</>;
    },
    // Real DragOverlay needs the DndContext provider we just stubbed out; render
    // its payload directly so the drag ghost still appears while a drag is active.
    DragOverlay: ({ children }: { children: ReactNode }) => <>{children}</>,
  };
});

// Passthrough sortable module: only `useSortable` is stubbed so a row can be put
// into the "currently lifted" state (jsdom cannot drive dnd-kit's pointer pipeline).
vi.mock('@dnd-kit/sortable', async (orig) => {
  const actual = await orig<typeof import('@dnd-kit/sortable')>();
  return {
    ...actual,
    useSortable: () => ({
      attributes: h.sortableAttributes,
      listeners: h.sortableListeners,
      setNodeRef: () => undefined,
      transform: null,
      transition: undefined,
      isDragging: h.rowDragging,
    }),
  };
});

vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => h.bp.value }));

vi.mock('@/hooks/useLabels', () => ({ useLabels: () => ({ data: h.labels }) }));

vi.mock('react-router', async (orig) => ({
  ...(await orig<typeof import('react-router')>()),
  useNavigate: () => h.navigate,
}));

vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => h.projectId }));

// Server-resolved methodology (#2619) — drives the explanatory empty state.
// `undefined` (the default) lets the component's own `?? 'HYBRID'` fallback
// apply, matching every pre-#2619 test's implicit expectation.
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({
    data: h.effectiveMethodology ? { effective_methodology: h.effectiveMethodology } : undefined,
    isLoading: false,
    error: null,
  }),
}));

vi.mock('@/hooks/useIterationLabel', () => ({
  useIterationLabel: () => ({
    singular: 'Sprint',
    plural: 'Sprints',
    lower: 'sprint',
    lowerPlural: 'sprints',
    possessive: "Sprint's",
  }),
}));

vi.mock('@/hooks/useMyFacets', () => ({ useCanManageBacklog: () => h.canManage }));

// #3422 — the `?templateApplication=` landing. `useCurrentUserRole` feeds the
// failure banner's retry gate; `useTemplateApplication` is the polled application
// whose REAL status now drives the seeding skeleton (and, on `failed`, the banner).
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: h.role, isLoading: false, isError: false }),
}));
vi.mock('@/hooks/useProjectTemplates', () => ({
  useTemplateApplication: (applicationId: string | null) => ({
    data: applicationId
      ? {
          id: applicationId,
          template: 'tpl-1',
          template_name: 'Agile delivery skeleton',
          template_version: 1,
          project: 'proj-1',
          status: h.applicationStatus,
          ...(h.excludedPhases.length > 0 && { excluded_phases: h.excludedPhases }),
          result_summary: { dependencies_excluded: h.excludedPhases.length },
          error_detail: 'Template structure is no longer valid.',
          created_at: '2026-08-05T00:00:00Z',
          completed_at: null,
          undone_at: null,
        }
      : undefined,
    isPending: applicationId !== null && h.applicationStatus === undefined,
  }),
  useApplyTemplate: () => ({ mutate: h.applyMutate, isPending: false }),
  useUndoTemplateApplication: () => ({ mutate: h.undoMutate, isPending: false }),
  useDeleteUntouchedSeededTasks: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('./useBacklogPaste', () => ({
  useBacklogPaste: () => ({
    handlePaste: () => false,
    receipt: h.pasteReceipt,
    undo: h.pasteUndo,
    keep: vi.fn(),
    isUndoing: false,
    isPasting: false,
  }),
}));
vi.mock('@/hooks/useSprints', () => ({
  useSprintsByState: () => ({ planned: h.planned }),
  useSprintForecast: () => ({ data: h.forecast, isLoading: false }),
}));

vi.mock('@/stores/createIntentStore', () => ({
  useCreateIntentStore: (sel: (s: { intent: unknown; close: () => void }) => unknown) =>
    sel({ intent: h.intent, close: h.closeIntent }),
}));

vi.mock('./hooks/useGroomingFilters', () => ({
  useGroomingFilters: () => ({
    filters: h.filters,
    active: h.filterActive,
    setQuery: vi.fn(),
    toggleDor: vi.fn(),
    setUnestimatedOnly: vi.fn(),
    setLabelIds: vi.fn(),
    reset: h.resetFilters,
  }),
}));

// #3035 — the classification popover reached from the backlog. The popover itself
// has its own 170-test suite; these seams exist so the page's own wiring (who can
// see the entry point, what it targets, when the task tree is fetched) is what the
// assertions below are about.
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: (_id?: string, options?: { enabled?: boolean }) => {
    h.scheduleTasksEnabled = options?.enabled;
    return { tasks: h.classifyTasks };
  },
}));
vi.mock('@/features/schedule/classification/useClassificationPopover', () => ({
  useClassificationPopover: ({ readOnly }: { readOnly: boolean }) => ({
    state: h.classifyState,
    target: h.classifyState ? (h.classifyTasks[0] ?? null) : null,
    isPending: false,
    error: null,
    open: (taskId: string, anchor: { x: number; y: number }) => {
      if (readOnly) return;
      h.classifyOpen(taskId, anchor);
      h.classifyState = { taskId, anchor };
    },
    close: () => {
      h.classifyState = null;
    },
    apply: vi.fn(),
  }),
}));
vi.mock('@/features/schedule/classification/ClassificationPopover', () => ({
  ClassificationPopover: ({ target }: { target: Task }) => (
    <div data-testid="classification-popover">classify-{target.name}</div>
  ),
}));

vi.mock('./hooks/useProductBacklog', () => ({
  // Real key shape, not a stub — `useBacklogSeed`'s success invalidation is
  // asserted against it (#3422).
  productBacklogKeys: {
    root: (projectId: string | undefined) => ['product-backlog', projectId] as const,
  },
  useProductBacklog: () => h.backlog,
  useLoadMoreProductBacklog: () => ({ mutate: h.loadMoreMutate, isPending: false }),
  useEnsureFullProductBacklog: () => h.ensureFull,
  useAutoRank: () => ({ mutate: h.autoRankMutate, isPending: h.autoRankPending }),
  useSetDor: () => ({ mutate: h.setDorMutate }),
  useReorderBacklog: () => ({ mutate: h.reorderMutate }),
  useReparentStory: () => ({ mutate: h.reparentMutate }),
  useQuickAddStory: () => ({ mutate: h.quickAddMutate }),
  useCreateEpic: () => ({
    mutate: h.createEpicMutate,
    reset: h.createEpicReset,
    isError: h.createEpicError,
  }),
}));

// Leaf components stubbed to deterministic markers so the tests target the page's
// own composition logic (subtitle, health, view toggle, quick-add, epic-add,
// filter branches) rather than the children (which have their own suites).
vi.mock('./components/mobile/MobileGroomingPage', () => ({
  MobileGroomingPage: () => <div data-testid="mobile-grooming">mobile</div>,
}));
vi.mock('./components/GroomingFilterBar', () => ({
  GroomingFilterBar: ({
    matchCount,
    totalCount,
    labels,
    labelCounts,
  }: {
    matchCount: number;
    totalCount: number;
    labels: Array<{ id: string; name: string }>;
    labelCounts: Record<string, number>;
  }) => (
    <div data-testid="filter-bar">
      {matchCount}/{totalCount}
      <ul>
        {labels.map((l) => (
          <li key={l.id}>{`${l.name}=${labelCounts[l.id]}`}</li>
        ))}
      </ul>
    </div>
  ),
}));
vi.mock('./components/EpicHeader', () => ({
  EpicHeader: ({ group, onOpen }: { group: { epic: Task }; onOpen: (e: Task) => void }) => (
    <button type="button" onClick={() => onOpen(group.epic)}>
      epic-open-{group.epic.name}
    </button>
  ),
}));
vi.mock('./components/EpicDetailDrawer', () => ({
  EpicDetailDrawer: ({ epic, onClose }: { epic: Task; onClose: () => void }) => (
    <div data-testid="epic-drawer">
      epic-drawer-{epic.name}
      <button type="button" onClick={onClose}>
        close-epic
      </button>
    </div>
  ),
}));
vi.mock('./components/StoryDetailDrawer', () => ({
  StoryDetailDrawer: ({
    story,
    onClose,
    focusPoints,
  }: {
    story: Task;
    onClose: () => void;
    focusPoints?: boolean;
  }) => (
    <div data-testid="story-drawer" data-focus-points={String(focusPoints)}>
      story-drawer-{story.name}
      <button type="button" onClick={onClose}>
        close-story
      </button>
    </div>
  ),
}));
vi.mock('./SprintCommitButton', () => ({
  SprintCommitButton: ({ story }: { story: Task }) => (
    <span data-testid={`commit-${story.id}`}>commit</span>
  ),
}));
vi.mock('./SprintPlanningRail', () => ({
  SprintPlanningRail: ({
    committedPoints,
    storyCount,
  }: {
    committedPoints: number;
    storyCount: number;
  }) => (
    <div data-testid="planning-rail">
      rail-{committedPoints}pts-{storyCount}stories
    </div>
  ),
}));

// ── Fixtures ───────────────────────────────────────────────────────────────
// A pretty fake shortId (e.g. `id.toUpperCase()`) is exactly the shape of
// fixture that hid the #2671 raw-hex leak: it happens to already look like a
// nice identifier, so a render bug that dumps the raw field never fails a
// test. Real `Task.short_id` is 8-character zero-padded hex, so every fixture
// task here carries a real hex `shortId` plus the server-decoded
// `shortIdDisplay`/`qualifiedId` a real API response would also carry.
let _shortIdSeq = 0;
function makeStory(id: string, over: Partial<Task> = {}): Task {
  _shortIdSeq += 1;
  const hex = _shortIdSeq.toString(16).toUpperCase().padStart(8, '0');
  return {
    id,
    name: id,
    shortId: hex,
    shortIdDisplay: `T-${_shortIdSeq}`,
    qualifiedId: `T-${_shortIdSeq}`,
    taskType: 'story',
    dor: 'refine',
    storyPoints: 2,
    score: null,
    acMet: 0,
    acTotal: 0,
    assignees: [],
    serverVersion: 1,
    sprintId: null,
    sprintPending: false,
    ...over,
  } as unknown as Task;
}

const s1 = makeStory('s1', {
  name: 'Login flow',
  dor: 'ready',
  storyPoints: 3,
  score: 5,
  acMet: 2,
  acTotal: 2,
  sprintId: 'sp1',
  sprintPending: false,
});
const s2 = makeStory('s2', { name: 'Signup form', dor: 'refine', storyPoints: 2, score: 9 });
const s3 = makeStory('s3', {
  name: 'Reset password',
  dor: 'ready',
  storyPoints: null,
  score: 1,
  sprintId: 'sp1',
  sprintPending: true,
});

const epicTask = makeStory('e1', { name: 'Auth epic', taskType: 'epic' });

function makeBacklog(over: Partial<ProductBacklog> = {}): ProductBacklog {
  return {
    epics: [
      {
        epic: epicTask,
        stories: [s1, s2],
        rollup: { storyCount: 2, pointsTotal: 5, pointsDone: 0 },
      },
    ],
    ungrouped: [s3],
    health: {
      dorPct: 90,
      readyCount: 2,
      readyPoints: 5,
      capacityPoints: 10,
      unestimated: 0,
      acMet: 3,
      acTotal: 4,
      storyCount: 3,
    },
    scoring: { model: 'wsjf' },
    truncated: false,
    limit: 500,
    offset: 0,
    ...over,
  };
}

function setData(data: ProductBacklog | undefined) {
  h.backlog = { isLoading: false, isError: false, data };
}

function renderPage(initialEntries: string[] = ['/']) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree = () => (
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={initialEntries}>
        <ProductBacklogPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree());
  return { ...view, rerenderPage: () => view.rerender(tree()) };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.bp.value = 'lg';
  h.backlog = { isLoading: true, isError: false, data: undefined };
  h.canManage = true;
  h.effectiveMethodology = undefined;
  h.planned = [];
  h.filters = { query: '', dorStates: [], unestimatedOnly: false, labelIds: [] };
  h.filterActive = false;
  h.intent = null;
  h.autoRankPending = false;
  h.createEpicError = false;
  h.role = 300;
  h.applicationStatus = 'running';
  h.excludedPhases = [];
  h.pasteReceipt = null;
  h.dnd = {};
  h.projectId = 'proj-1';
  h.labels = undefined;
  h.rowDragging = false;
  h.sortableAttributes = {};
  h.sortableListeners = {};
  h.classifyTasks = [s1];
  h.classifyState = null;
  h.scheduleTasksEnabled = undefined;
  window.localStorage.clear();
});

// ── Drag helpers ────────────────────────────────────────────────────────────
// handleDrag* / resolveBacklogDrop only read `active.id` and `over.id`, so a
// minimal shape is enough to drive every branch.
const dragStart = (id: string) =>
  act(() => h.dnd.onDragStart?.({ active: { id } } as unknown as DragStartEvent));
const dragOver = (activeId: string, overId: string | null) =>
  act(() =>
    h.dnd.onDragOver?.({
      active: { id: activeId },
      over: overId == null ? null : { id: overId },
    } as unknown as DragOverEvent),
  );
const dragEnd = (activeId: string, overId: string | null) =>
  act(() =>
    h.dnd.onDragEnd?.({
      active: { id: activeId },
      over: overId == null ? null : { id: overId },
    } as unknown as DragEndEvent),
  );
const dragCancel = () => act(() => h.dnd.onDragCancel?.());

function announcerText(): string {
  return screen.getByTestId('backlog-drop-announcer').textContent ?? '';
}

// ── Layout swap (issue 1044) ────────────────────────────────────────────────
describe('ProductBacklogPage layout swap (issue 1044)', () => {
  it('renders the mobile grooming shell below sm', () => {
    h.bp.value = 'sm';
    renderPage();
    expect(screen.getByTestId('mobile-grooming')).toBeInTheDocument();
  });

  it('renders the desktop grooming table at md and above', () => {
    h.bp.value = 'lg';
    renderPage();
    expect(screen.queryByTestId('mobile-grooming')).not.toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading backlog…' })).toBeInTheDocument();
  });
});

// ── Story-cap truncation notice (#2344) ─────────────────────────────────────
describe('ProductBacklogPage truncation notice (#2344)', () => {
  it('tells the user the list is capped while health still counts the whole backlog', () => {
    h.bp.value = 'lg';
    setData(
      makeBacklog({
        truncated: true,
        limit: 500,
        offset: 0,
        health: { ...makeBacklog().health, storyCount: 3000 },
      }),
    );
    renderPage();
    const notice = screen.getByRole('complementary', { name: 'Backlog truncated' });
    expect(notice).toHaveTextContent(/Showing the top \d+ of 3,000 stories by rank/);
    fireEvent.click(within(notice).getByRole('button', { name: 'Load next 500' }));
    expect(h.loadMoreMutate).toHaveBeenCalledTimes(1);
  });

  it('does not claim a loaded-empty epic is empty, nor undercount the Waterfall banner (#2344)', () => {
    h.bp.value = 'lg';
    h.effectiveMethodology = 'WATERFALL';
    const b = makeBacklog();
    setData(
      makeBacklog({
        truncated: true,
        limit: 500,
        epics: [
          { epic: epicTask, stories: [], rollup: { storyCount: 7, pointsTotal: 0, pointsDone: 0 } },
        ],
        health: { ...b.health, storyCount: 3000 },
      }),
    );
    renderPage();
    expect(screen.queryByText(/No stories yet — drag a story here/)).not.toBeInTheDocument();
    expect(screen.getByText(/7 stories rank below the loaded set/)).toBeInTheDocument();
    expect(screen.getByText(/but 3000 stories already are groomed here/)).toBeInTheDocument();
  });

  it('qualifies the no-match copy as loaded-only on a truncated backlog (#2344)', () => {
    h.bp.value = 'lg';
    h.filterActive = true;
    h.filters = { query: 'zzz', dorStates: [], unestimatedOnly: false, labelIds: [] };
    setData(makeBacklog({ truncated: true, limit: 500 }));
    renderPage();
    expect(
      screen.getByText('No stories match your filters among the 3 loaded stories.'),
    ).toBeInTheDocument();
  });

  it('shows no notice when the backlog is not truncated', () => {
    h.bp.value = 'lg';
    setData(makeBacklog({ truncated: false }));
    renderPage();
    expect(screen.queryByTestId('backlog-truncated-notice')).not.toBeInTheDocument();
  });
});

// ── Loading / error / empty gates ───────────────────────────────────────────
const READY_FORECAST = {
  status: 'ready',
  remaining_points: 42,
  remaining_count: null,
  sample_count: 4,
  p50_sprints: 3,
  p80_sprints: 4,
  p50_date: '2026-12-01',
  p80_date: '2026-12-15',
  p95_date: '2026-12-29',
  basis: 'monte_carlo',
  forecast_basis: 'velocity',
  velocity_suppressed: false,
  horizon_saturated: false,
};

// #2411: the release forecast the `get_release_forecast` MCP tool returns, shown
// where the Product Owner grooms instead of only on the project overview.
describe('backlog release forecast strip', () => {
  afterEach(() => {
    h.forecast = undefined;
  });

  it('renders the P50/P80 backlog forecast on a populated backlog', () => {
    h.forecast = READY_FORECAST;
    setData(makeBacklog());
    renderPage();
    const strip = screen.getByTestId('backlog-forecast-strip');
    expect(within(strip).getByRole('region', { name: 'Backlog forecast' })).toBeInTheDocument();
    expect(within(strip).getByTestId('forecast-ready')).toHaveTextContent('42');
    expect(within(strip).getByTestId('forecast-ready')).toHaveTextContent('P80');
  });

  it('shows the team-private state, not figures, when velocity is suppressed', () => {
    h.forecast = { ...READY_FORECAST, velocity_suppressed: true, p50_sprints: null };
    setData(makeBacklog());
    renderPage();
    expect(screen.getByTestId('forecast-suppressed')).toHaveTextContent('team-private');
    expect(screen.queryByTestId('forecast-ready')).not.toBeInTheDocument();
  });

  it('is absent on an empty backlog', () => {
    h.forecast = READY_FORECAST;
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage();
    expect(screen.queryByTestId('backlog-forecast-strip')).not.toBeInTheDocument();
  });
});

describe('DesktopGroomingView data gates', () => {
  it('shows a skeleton status region while loading', () => {
    h.backlog = { isLoading: true, isError: false, data: undefined };
    renderPage();
    expect(screen.getByRole('status', { name: 'Loading backlog…' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Product backlog' })).toBeInTheDocument();
  });

  it('shows an error message on fetch error', () => {
    h.backlog = { isLoading: false, isError: true, data: undefined };
    renderPage();
    expect(screen.getByText('Could not load the product backlog.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Product backlog' })).toBeInTheDocument();
  });

  it('shows the error message when data is absent even without an error flag', () => {
    h.backlog = { isLoading: false, isError: false, data: undefined };
    renderPage();
    expect(screen.getByText('Could not load the product backlog.')).toBeInTheDocument();
  });

  it('renders the empty state when there are no epics and no ungrouped stories', () => {
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage();
    expect(screen.getByText('No stories yet')).toBeInTheDocument();
    // Empty backlog hides the filter bar.
    expect(screen.queryByTestId('filter-bar')).not.toBeInTheDocument();
  });

  // #2619: WATERFALL hides this route's nav entry, but it stays reachable by
  // direct URL — the bug was the cold-start CTA never saying so.
  it('shows the methodology-mismatch empty state on a WATERFALL project', () => {
    h.effectiveMethodology = 'WATERFALL';
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage();
    expect(screen.getByText("Backlog isn't part of this project's workflow")).toBeInTheDocument();
    expect(screen.queryByText('No stories yet')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to Schedule' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change methodology' })).toBeInTheDocument();
  });

  // #2619 finding A: the empty state above was the ONLY mismatch signal, so a
  // GROOMED backlog on a project flipped to WATERFALL said nothing at all —
  // the worse state, because those stories are real work now reachable by URL
  // alone.
  it('warns on a POPULATED backlog under WATERFALL, and still renders the stories', () => {
    h.effectiveMethodology = 'WATERFALL';
    setData(makeBacklog());
    renderPage();
    expect(
      screen.getByText(
        /This project is configured as Waterfall, but 3 stories already are groomed here/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review methodology' })).toBeInTheDocument();
    // Disjointness: the banner and the empty state never co-occur.
    expect(
      screen.queryByText("Backlog isn't part of this project's workflow"),
    ).not.toBeInTheDocument();
  });

  it('counts a single story with singular agreement under WATERFALL', () => {
    h.effectiveMethodology = 'WATERFALL';
    setData(makeBacklog({ epics: [], ungrouped: [s3] }));
    renderPage();
    expect(
      screen.getByText(
        /This project is configured as Waterfall, but 1 story already is groomed here/,
      ),
    ).toBeInTheDocument();
  });

  it('shows no banner on a populated backlog under HYBRID', () => {
    h.effectiveMethodology = 'HYBRID';
    setData(makeBacklog());
    renderPage();
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it("shows no banner on an EMPTY backlog under WATERFALL — that is the empty state's job", () => {
    h.effectiveMethodology = 'WATERFALL';
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage();
    expect(screen.getByText("Backlog isn't part of this project's workflow")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  // Rule 392 — the page early-returns on both, so this pins that the banner can
  // never be reached with an unresolved `0`.
  it('shows no banner while the backlog query is in flight under WATERFALL', () => {
    h.effectiveMethodology = 'WATERFALL';
    h.backlog = { isLoading: true, isError: false, data: undefined };
    renderPage();
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it('shows no banner after the backlog query failed under WATERFALL', () => {
    h.effectiveMethodology = 'WATERFALL';
    h.backlog = { isLoading: false, isError: true, data: undefined };
    renderPage();
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it('keeps the generic empty state on a non-WATERFALL project', () => {
    h.effectiveMethodology = 'HYBRID';
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage();
    expect(screen.getByText('No stories yet')).toBeInTheDocument();
    expect(
      screen.queryByText("Backlog isn't part of this project's workflow"),
    ).not.toBeInTheDocument();
  });
});

// ── Seeding state (#2734, ADR-0800; amended by #3422) ───────────────────────
// The page used to gate the skeleton on a `?seeding=1` URL flag plus a 10s timer,
// so it could not tell "still writing" from "failed" and pulsed the same skeleton
// for both. It now consumes `?templateApplication=<id>` and reads the polled
// application's real status — the same contract `ScheduleView` has.
const SEED_URL = ['/?templateApplication=app-1'];

// #5579 — an agile project is told what a partial apply left out.
describe('backlog seed banner', () => {
  it('says what was left out once the apply succeeds, and can be dismissed', () => {
    h.applicationStatus = 'success';
    h.excludedPhases = [{ name: 'Hardening' }];
    setData(makeBacklog());
    renderPage(SEED_URL);
    expect(screen.getByTestId('seed-banner-left-out')).toHaveTextContent(
      'Left out: Hardening. 1 link went with it',
    );
    expect(screen.queryByTestId('seed-banner-delete-untouched')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss seed banner' }));
    expect(screen.queryByTestId('seed-banner')).not.toBeInTheDocument();
  });

  it('does not carry the banner over to another project', () => {
    h.applicationStatus = 'success';
    setData(makeBacklog());
    const { rerenderPage } = renderPage(SEED_URL);
    expect(screen.getByTestId('seed-banner')).toBeInTheDocument();
    h.projectId = 'proj-2';
    rerenderPage();
    expect(screen.queryByTestId('seed-banner')).not.toBeInTheDocument();
  });

  // One keypress must reverse one act: the paste receipt and the banner both bind ⌘Z.
  it('gives ⌘Z to the paste receipt alone while the paste can be undone', () => {
    h.applicationStatus = 'success';
    h.pasteReceipt = {
      canUndo: true,
      operationId: 'op-1',
      summary: {
        rowCount: 2,
        levelCount: 1,
        matchedFields: [],
        ignoredColumnCount: 0,
        ignoredColumnNames: [],
        needsDurationCount: 0,
        unmatchedOwnerCount: 0,
        ambiguousOwnerCount: 0,
        droppedEstimateCount: 0,
        estimatesRestricted: false,
      },
    };
    setData(makeBacklog());
    renderPage(SEED_URL);
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(h.pasteUndo).toHaveBeenCalledTimes(1);
    expect(h.undoMutate).not.toHaveBeenCalled();
  });

  it('gives ⌘Z to the banner when there is no paste receipt', () => {
    h.applicationStatus = 'success';
    setData(makeBacklog());
    renderPage(SEED_URL);
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(h.undoMutate).toHaveBeenCalledTimes(1);
  });

  it('gives ⌘Z to the last delete ahead of the template apply', () => {
    h.applicationStatus = 'success';
    setData(makeBacklog());
    const entry = { projectId: h.projectId!, receipt: makeReceipt([{ name: 'Story' }]) };
    useDeleteSession.setState({ deletes: [entry] });
    renderPage(SEED_URL);
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(useDeleteSession.getState().deletes).toEqual([]);
    expect(h.undoMutate).not.toHaveBeenCalled();
  });

  it('offers no undo to a role the server would refuse', () => {
    h.applicationStatus = 'success';
    h.role = 100;
    setData(makeBacklog());
    renderPage(SEED_URL);
    expect(screen.getByTestId('seed-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('seed-banner-undo')).not.toBeInTheDocument();
  });

  it('is absent while the apply is still running and without an application', () => {
    setData(makeBacklog());
    renderPage(SEED_URL);
    expect(screen.queryByTestId('seed-banner')).not.toBeInTheDocument();
  });
});

describe('backlog seeding state', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the seeding skeleton instead of the empty-backlog CTA while the apply is running', () => {
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(SEED_URL);
    expect(screen.getByRole('status', { name: 'Setting up your backlog' })).toBeInTheDocument();
    expect(screen.queryByText('No stories yet')).not.toBeInTheDocument();
  });

  it('shows the skeleton before the first poll resolves, never a one-render empty CTA', () => {
    // `applicationLoading` covers the window between mount and first byte. Without
    // it the "No stories yet" CTA paints once, briefly enough to be unreproducible.
    h.applicationStatus = undefined;
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(SEED_URL);
    expect(screen.getByRole('status', { name: 'Setting up your backlog' })).toBeInTheDocument();
    expect(screen.queryByText('No stories yet')).not.toBeInTheDocument();
  });

  it('never shows the seeding skeleton without the application id', () => {
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(['/']);
    expect(
      screen.queryByRole('status', { name: 'Setting up your backlog' }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('No stories yet')).toBeInTheDocument();
  });

  it('ignores the retired ?seeding=1 flag (#3422)', () => {
    // A stale emitter of the old flag must land on the honest empty state, not on
    // a skeleton with no job behind it.
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(['/?seeding=1']);
    expect(
      screen.queryByRole('status', { name: 'Setting up your backlog' }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('No stories yet')).toBeInTheDocument();
  });

  it('falls back to the ordinary empty state on a WATERFALL project even with an application', () => {
    h.effectiveMethodology = 'WATERFALL';
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(SEED_URL);
    expect(
      screen.queryByRole('status', { name: 'Setting up your backlog' }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Backlog isn't part of this project's workflow")).toBeInTheDocument();
  });

  it('stops seeding once rows arrive, showing the populated backlog', () => {
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    const { rerender } = renderPage(SEED_URL);
    expect(screen.getByRole('status', { name: 'Setting up your backlog' })).toBeInTheDocument();

    setData(makeBacklog());
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={SEED_URL}>
          <ProductBacklogPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(
      screen.queryByRole('status', { name: 'Setting up your backlog' }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Product backlog')).toBeInTheDocument();
  });

  it('falls back to the ordinary empty state after the 60s bounded exit (rule 374(a))', () => {
    // A worker that died without writing a terminal status keeps the query
    // SUCCEEDING with `running`, so only the timer can end the skeleton.
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(SEED_URL);
    expect(screen.getByRole('status', { name: 'Setting up your backlog' })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(
      screen.queryByRole('status', { name: 'Setting up your backlog' }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('No stories yet')).toBeInTheDocument();
  });

  it('re-derives the backlog when the apply reports success', () => {
    // Rule 374's corollary: `success` does NOT mean the rows are on screen. They
    // ride WS invalidations, and a degraded socket would clear the skeleton on the
    // fallback poll and hand the user an empty CTA with the rows still in flight.
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    try {
      h.applicationStatus = 'success';
      setData(makeBacklog({ epics: [], ungrouped: [] }));
      renderPage(SEED_URL);
      const keys = invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
      expect(keys).toContain(JSON.stringify(['product-backlog', 'proj-1']));
    } finally {
      invalidate.mockRestore();
    }
  });

  it('does not re-derive while the apply is still running', () => {
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    try {
      setData(makeBacklog({ epics: [], ungrouped: [] }));
      renderPage(SEED_URL);
      // The skeleton is a real rendered signal that the effects have run.
      expect(screen.getByRole('status', { name: 'Setting up your backlog' })).toBeInTheDocument();
      const keys = invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
      expect(keys).not.toContain(JSON.stringify(['product-backlog', 'proj-1']));
    } finally {
      invalidate.mockRestore();
    }
  });
});

// ── Failed apply (#3422, reusing #3348's banner) ─────────────────────────────
describe('backlog seed failure', () => {
  it('states a failed apply ABOVE the untouched empty state, with no skeleton', () => {
    // The regression itself: a `failed` apply used to pulse the skeleton for 10s
    // and then fall through to "No stories yet" with nothing said. The empty state
    // is still correct (the apply rolled back in one transaction) — what was
    // missing was anything SAYING the apply had failed.
    h.applicationStatus = 'failed';
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(SEED_URL);

    const banner = screen.getByTestId('seed-failure-banner');
    expect(banner).toHaveTextContent('Agile delivery skeleton');
    expect(banner).toHaveTextContent('Nothing was written');
    expect(screen.getByTestId('seed-failure-banner-reason')).toHaveTextContent(
      'Reason: Template structure is no longer valid.',
    );
    // The ladder beneath is untouched (rule 381(b)): "continue with an empty
    // project" IS the ordinary empty state, not something the banner offers.
    expect(screen.getByText('No stories yet')).toBeInTheDocument();
    expect(
      screen.queryByRole('status', { name: 'Setting up your backlog' }),
    ).not.toBeInTheDocument();
  });

  it('offers Admin+ a retry and withholds it below Admin', () => {
    h.applicationStatus = 'failed';
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    const first = renderPage(SEED_URL);
    expect(screen.getByTestId('seed-failure-banner-retry')).toBeInTheDocument();
    first.unmount();

    h.role = 200;
    renderPage(SEED_URL);
    expect(screen.queryByTestId('seed-failure-banner-retry')).not.toBeInTheDocument();
    expect(screen.getByTestId('seed-failure-banner-recovery')).toHaveTextContent(
      'Ask a project admin to apply it again',
    );
  });

  it('a retry swaps to the new application and hands the page back to the seeding state', async () => {
    // Rule 381(d): the retry mints a NEW id, and every latch the first apply
    // tripped must release with it — otherwise the retry looks like it worked and
    // quietly lands back on the empty CTA.
    const user = userEvent.setup();
    h.applicationStatus = 'failed';
    h.applyMutate.mockImplementation(
      (_vars: unknown, opts: { onSuccess: (d: { application: string }) => void }) => {
        h.applicationStatus = 'running';
        h.excludedPhases = [];
        opts.onSuccess({ application: 'app-2' });
      },
    );
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(SEED_URL);

    await user.click(screen.getByTestId('seed-failure-banner-retry'));
    expect(h.applyMutate).toHaveBeenCalledWith(
      { templateId: 'tpl-1', projectId: 'proj-1' },
      expect.anything(),
    );
    expect(screen.queryByTestId('seed-failure-banner')).not.toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Setting up your backlog' })).toBeInTheDocument();
  });

  it('dismissing the banner leaves the empty state and never reopens it', async () => {
    const user = userEvent.setup();
    h.applicationStatus = 'failed';
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(SEED_URL);

    await user.click(screen.getByRole('button', { name: 'Dismiss seed failure banner' }));
    expect(screen.queryByTestId('seed-failure-banner')).not.toBeInTheDocument();
    expect(screen.getByText('No stories yet')).toBeInTheDocument();
  });

  it('shows no banner without an application id, whatever the cached status', () => {
    h.applicationStatus = 'failed';
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(['/']);
    expect(screen.queryByTestId('seed-failure-banner')).not.toBeInTheDocument();
  });

  it('states a failed apply on the mobile surface too', () => {
    // The banner mounts above the breakpoint split, so it annotates the mobile
    // page's "The product backlog is empty" card — which otherwise reads as "the
    // apply failed" without being able to confirm it. No Playwright project covers
    // the mobile arm, so this is the only layer that pins it.
    h.bp.value = 'sm';
    h.applicationStatus = 'failed';
    renderPage(SEED_URL);
    expect(screen.getByTestId('seed-failure-banner')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-grooming')).toBeInTheDocument();
  });
});

// ── Not-in-a-sprint strip (#2734, ADR-0800) ─────────────────────────────────
describe('NotInSprintStrip integration', () => {
  it('counts stories with no sprint and the unestimated subset among them', () => {
    // Default fixture: s1 (sprintId sp1, 3pts), s2 (no sprint, 2pts), s3
    // (sprintId sp1, unestimated) — only s2 is "not in a sprint".
    setData(makeBacklog());
    renderPage();
    expect(screen.getByRole('region', { name: 'Not sprint-assigned' })).toBeInTheDocument();
    expect(screen.getByText('(1)')).toBeInTheDocument();
    expect(screen.getByText('0 unestimated')).toBeInTheDocument();
  });

  it('opens the story detail drawer when a not-in-a-sprint row is clicked', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    const strip = screen.getByRole('region', { name: 'Not sprint-assigned' });
    await user.click(within(strip).getByRole('button', { name: /Signup form/ }));
    expect(screen.getByTestId('story-drawer')).toBeInTheDocument();
  });

  it('is not rendered on the true empty state', () => {
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage();
    expect(screen.queryByRole('region', { name: 'Not sprint-assigned' })).not.toBeInTheDocument();
  });

  it('reads a fully-committed backlog as reassurance, not an empty section', () => {
    setData(
      makeBacklog({
        epics: [
          {
            epic: epicTask,
            stories: [{ ...s1, id: 's1b' }],
            rollup: { storyCount: 1, pointsTotal: 3, pointsDone: 0 },
          },
        ],
        ungrouped: [],
      }),
    );
    renderPage();
    expect(screen.getByText('(0)')).toBeInTheDocument();
  });
});

// ── Waterfall-vocabulary absence (#2734) ────────────────────────────────────
describe('agile landing vocabulary absence', () => {
  it('never renders waterfall creation vocabulary on a populated agile backlog', () => {
    setData(makeBacklog());
    renderPage();
    const body = document.body.textContent ?? '';
    expect(body).not.toMatch(/\bProgram\b/);
    expect(body).not.toMatch(/\bSchedule\b/);
    expect(body).not.toMatch(/Planning model/);
  });

  it('never renders waterfall creation vocabulary while the backlog is seeding', () => {
    setData(makeBacklog({ epics: [], ungrouped: [] }));
    renderPage(SEED_URL);
    const body = document.body.textContent ?? '';
    expect(body).not.toMatch(/\bProgram\b/);
    expect(body).not.toMatch(/\bSchedule\b/);
    expect(body).not.toMatch(/Planning model/);
  });
});

// ── Header / subtitle composition ───────────────────────────────────────────
describe('DesktopGroomingView header', () => {
  it('composes the subtitle from pulled / proposed / pending counts and the score note', () => {
    setData(makeBacklog());
    renderPage();
    // s1 pulled (sprintId, not pending), s2 proposed (no sprint), s3 pending.
    expect(
      screen.getByText(
        'Epics → stories · scored & ordered · 1 pulled into sprint · 1 proposed · 1 pending',
      ),
    ).toBeInTheDocument();
  });

  it('omits the "scored & ordered" note and the pending clause when not applicable', () => {
    setData(
      makeBacklog({
        scoring: { model: 'none' },
        epics: [
          {
            epic: epicTask,
            stories: [makeStory('a', { sprintId: 'sp1' })],
            rollup: { storyCount: 1, pointsTotal: 2, pointsDone: 0 },
          },
        ],
        ungrouped: [makeStory('b')],
      }),
    );
    renderPage();
    expect(
      screen.getByText('Epics → stories · 1 pulled into sprint · 1 proposed'),
    ).toBeInTheDocument();
  });

  it('shows the model badge and score column header only when a model is set', () => {
    setData(makeBacklog());
    const { unmount } = renderPage();
    // Model badge chip in the header and the score column header.
    expect(screen.getAllByText('WSJF').length).toBeGreaterThanOrEqual(1);
    unmount();

    setData(makeBacklog({ scoring: { model: 'none' } }));
    renderPage();
    expect(screen.queryByText('WSJF')).not.toBeInTheDocument();
  });
});

// ── Auto-rank button ────────────────────────────────────────────────────────
describe('Auto-rank control', () => {
  it('is enabled with a model and triggers the mutation on click', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    const btn = screen.getByRole('button', { name: 'Auto-rank' });
    expect(btn).toBeEnabled();
    await user.click(btn);
    expect(h.autoRankMutate).toHaveBeenCalledTimes(1);
  });

  it('is disabled when the project has no prioritization model', () => {
    setData(makeBacklog({ scoring: { model: 'none' } }));
    renderPage();
    expect(screen.getByRole('button', { name: 'Auto-rank' })).toBeDisabled();
  });

  it('shows a pending label and disables while ranking', () => {
    h.autoRankPending = true;
    setData(makeBacklog());
    renderPage();
    const btn = screen.getByRole('button', { name: 'Ranking…' });
    expect(btn).toBeDisabled();
  });
});

// ── Plan sprint navigation ──────────────────────────────────────────────────
describe('Plan sprint navigation', () => {
  it('navigates to the sprints view', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Plan sprint' }));
    expect(h.navigate).toHaveBeenCalledWith('/projects/proj-1/sprints');
  });
});

// ── Health strip ────────────────────────────────────────────────────────────
describe('Health strip', () => {
  it('renders the DoR percentage, ready-points capacity, and estimate summary', () => {
    setData(makeBacklog());
    renderPage();
    expect(screen.getByText('90%')).toBeInTheDocument();
    const ready = screen.getByText('2 of 3 stories ready');
    fireEvent.focus(ready);
    expect(ready).toHaveAccessibleDescription(/^The product backlog: stories in Backlog status/);
    expect(screen.getByText('5 of 10 pts capacity')).toBeInTheDocument();
    expect(screen.getByText('all stories pointed')).toBeInTheDocument();
    expect(screen.getByText('3/4')).toBeInTheDocument();
  });

  it('shows the no-capacity copy and the estimate-needed copy when applicable', () => {
    setData(
      makeBacklog({
        health: {
          dorPct: 40,
          readyCount: 1,
          readyPoints: 2,
          capacityPoints: null,
          unestimated: 3,
          acMet: 0,
          acTotal: 0,
          storyCount: 3,
        },
      }),
    );
    renderPage();
    expect(screen.getByText('no active sprint capacity')).toBeInTheDocument();
    expect(screen.getByText('need an estimate')).toBeInTheDocument();
  });
});

// ── Quick-add story ─────────────────────────────────────────────────────────
describe('Quick-add story', () => {
  it('commits a trimmed title on Enter and clears the input', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    const input = screen.getByRole('textbox', { name: 'Add a story' });
    await user.type(input, '  New story  {Enter}');
    expect(h.quickAddMutate).toHaveBeenCalledTimes(1);
    expect(h.quickAddMutate.mock.calls[0][0]).toEqual({ name: 'New story', type: 'story' });
    expect(input).toHaveValue('');
  });

  it('sends the type picked in the segmented control (#2917)', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('radio', { name: 'Bug' }));
    await user.type(screen.getByRole('textbox', { name: 'Add a bug' }), 'Login loops{Enter}');
    expect(h.quickAddMutate.mock.calls[0][0]).toEqual({ name: 'Login loops', type: 'bug' });
  });

  it('resets the type to story when "+ New" asks for a story (#2917)', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    const view = renderPage();
    await user.click(screen.getByRole('radio', { name: 'Bug' }));

    h.intent = { kind: 'story', projectId: 'proj-1' };
    view.rerenderPage();

    const input = await screen.findByRole('textbox', { name: 'Add a story' });
    expect(input).toHaveFocus();
    await user.type(input, 'Export to CSV{Enter}');
    expect(h.quickAddMutate.mock.calls[0][0]).toEqual({ name: 'Export to CSV', type: 'story' });
  });

  it('opens the new item on story points, and hands focus back on close (#2917)', async () => {
    const user = userEvent.setup();
    const data = makeBacklog();
    const created = data.ungrouped[0];
    h.quickAddMutate.mockImplementationOnce(
      (_vars: unknown, opts?: { onSuccess?: (id: string) => void }) =>
        opts?.onSuccess?.(created.id),
    );
    setData(data);
    renderPage();
    const input = screen.getByRole('textbox', { name: 'Add a story' });
    await user.type(input, 'Sized now{Enter}');
    expect(screen.getByTestId('story-drawer')).toHaveAttribute('data-focus-points', 'true');
    input.blur();
    await user.click(screen.getByRole('button', { name: 'close-story' }));
    await waitFor(() => expect(input).toHaveFocus());
  });

  it('Shift+Enter adds without opening the drawer (#2917)', async () => {
    const user = userEvent.setup();
    const data = makeBacklog();
    h.quickAddMutate.mockImplementationOnce(
      (_vars: unknown, opts?: { onSuccess?: (id: string) => void }) =>
        opts?.onSuccess?.(data.ungrouped[0].id),
    );
    setData(data);
    renderPage();
    const input = screen.getByRole('textbox', { name: 'Add a story' });
    await user.type(input, 'Next one{Shift>}{Enter}{/Shift}');
    expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
    expect(input).toHaveFocus();
  });

  /** A create that answers with an id the loaded backlog does not have yet. */
  function createReturns(id: string) {
    h.quickAddMutate.mockImplementationOnce(
      (_vars: unknown, opts?: { onSuccess?: (id: string) => void }) => opts?.onSuccess?.(id),
    );
  }
  function withRow(id: string): ProductBacklog {
    const base = makeBacklog();
    return { ...base, ungrouped: [...base.ungrouped, makeStory(id)] };
  }

  it('opens the drawer once the refetched row arrives (#2917)', async () => {
    const user = userEvent.setup();
    createReturns('new1');
    setData(makeBacklog());
    const { rerenderPage } = renderPage();
    await user.type(screen.getByRole('textbox', { name: 'Add a story' }), 'First{Enter}');
    expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
    setData(withRow('new1'));
    rerenderPage();
    expect(screen.getByTestId('story-drawer')).toHaveAttribute('data-focus-points', 'true');
  });

  it('keeps focus on a next title typed before the row arrives (#2917)', async () => {
    const user = userEvent.setup();
    createReturns('new1');
    setData(makeBacklog());
    const { rerenderPage } = renderPage();
    const input = screen.getByRole('textbox', { name: 'Add a story' });
    await user.type(input, 'First{Enter}');
    await user.type(input, 'Second');
    setData(withRow('new1'));
    rerenderPage();
    expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
    expect(input).toHaveFocus();
  });

  it('a row that never arrives does not block the next drawer (#2917)', async () => {
    const user = userEvent.setup();
    createReturns('past-the-page');
    setData(makeBacklog());
    renderPage();
    const input = screen.getByRole('textbox', { name: 'Add a story' });
    await user.type(input, 'Lost{Enter}');
    createReturns(makeBacklog().ungrouped[0].id);
    await user.type(input, 'Found{Enter}');
    expect(screen.getByTestId('story-drawer')).toBeInTheDocument();
  });

  it('stops waiting for a row, so a late page load pops nothing (#2917)', () => {
    vi.useFakeTimers();
    try {
      createReturns('late1');
      setData(makeBacklog());
      const { rerenderPage } = renderPage();
      const input = screen.getByRole('textbox', { name: 'Add a story' });
      fireEvent.change(input, { target: { value: 'Late' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      act(() => {
        vi.advanceTimersByTime(PENDING_OPEN_MS);
      });
      setData(withRow('late1'));
      rerenderPage();
      expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not commit an empty/whitespace title', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    const input = screen.getByRole('textbox', { name: 'Add a story' });
    await user.type(input, '   {Enter}');
    expect(h.quickAddMutate).not.toHaveBeenCalled();
  });

  it('clears the draft on Escape without committing', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    const input = screen.getByRole('textbox', { name: 'Add a story' });
    await user.type(input, 'discard me');
    expect(input).toHaveValue('discard me');
    await user.type(input, '{Escape}');
    expect(input).toHaveValue('');
    expect(h.quickAddMutate).not.toHaveBeenCalled();
  });

  it('the header "Add story" button focuses the quick-add input', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    const input = screen.getByRole('textbox', { name: 'Add a story' });
    expect(input).not.toHaveFocus();
    await user.click(screen.getByRole('button', { name: '+ Add story' }));
    expect(input).toHaveFocus();
  });
});

// ── Create-intent effect (ADR-0131) ─────────────────────────────────────────
describe('story create-intent', () => {
  it('focuses the quick-add input and consumes the intent on mount', () => {
    h.intent = { kind: 'story', projectId: 'proj-1' };
    setData(makeBacklog());
    renderPage();
    expect(screen.getByRole('textbox', { name: 'Add a story' })).toHaveFocus();
    expect(h.closeIntent).toHaveBeenCalledTimes(1);
  });

  it('ignores an intent for a different project', () => {
    h.intent = { kind: 'story', projectId: 'other-project' };
    setData(makeBacklog());
    renderPage();
    expect(h.closeIntent).not.toHaveBeenCalled();
  });
});

// ── Inline epic add ─────────────────────────────────────────────────────────
describe('Inline epic add', () => {
  it('reveals the epic input, commits on Enter, and closes on Escape', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: '+ Add epic' }));
    expect(h.createEpicReset).toHaveBeenCalledTimes(1);
    const input = screen.getByRole('textbox', { name: 'New epic name' });
    await user.type(input, 'Billing{Enter}');
    expect(h.createEpicMutate).toHaveBeenCalledTimes(1);
    expect(h.createEpicMutate.mock.calls[0][0]).toEqual({ name: 'Billing' });
    // Input stays open and cleared for rapid multi-add.
    expect(input).toHaveValue('');
    await user.type(input, '{Escape}');
    expect(screen.queryByRole('textbox', { name: 'New epic name' })).not.toBeInTheDocument();
  });

  it('surfaces an inline error alert when the epic create fails', async () => {
    const user = userEvent.setup();
    h.createEpicError = true;
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: '+ Add epic' }));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't add epic — try again.");
  });

  it('hides the "+ Add epic" button for a user who cannot manage the backlog', () => {
    h.canManage = false;
    setData(makeBacklog());
    renderPage();
    expect(screen.queryByRole('button', { name: '+ Add epic' })).not.toBeInTheDocument();
  });
});

// ── Definition-of-Ready toggle ──────────────────────────────────────────────
describe('Definition-of-Ready toggle', () => {
  it('toggles a ready story to refine', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    // Rows render epics first (s1 ready, s2 refine), then ungrouped (s3).
    const dorButtons = screen.getAllByTitle('Toggle Definition of Ready (ready / refine)');
    await user.click(dorButtons[0]); // s1 is 'ready'
    expect(h.setDorMutate).toHaveBeenCalledWith({ taskId: 's1', dor: 'refine' });
  });

  it('toggles a non-ready story to ready', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    const dorButtons = screen.getAllByTitle('Toggle Definition of Ready (ready / refine)');
    await user.click(dorButtons[1]); // s2 is 'refine'
    expect(h.setDorMutate).toHaveBeenCalledWith({ taskId: 's2', dor: 'ready' });
  });
});

// ── Row + epic drawers ──────────────────────────────────────────────────────
describe('Detail drawers', () => {
  it('opens the story drawer on row click and closes it', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Open story Login flow' }));
    expect(screen.getByTestId('story-drawer')).toHaveTextContent('story-drawer-Login flow');
    await user.click(screen.getByRole('button', { name: 'close-story' }));
    expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
  });

  it('opens the epic drawer from the epic header', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: 'epic-open-Auth epic' }));
    expect(screen.getByTestId('epic-drawer')).toHaveTextContent('epic-drawer-Auth epic');
  });
});

describe('Story row reference (#2671)', () => {
  it('renders the server-decoded reference, never the raw hex short_id', () => {
    setData(makeBacklog());
    renderPage();
    // s1's fixture hex short_id is "00000001" — the row must render its
    // decoded qualifiedId/shortIdDisplay ("T-1"), not that raw value.
    expect(screen.getByText('T-1')).toBeInTheDocument();
    expect(screen.queryByText('00000001')).not.toBeInTheDocument();
  });
});

// ── View toggle + persistence ───────────────────────────────────────────────
describe('By epic / Ranked view toggle', () => {
  it('switches to the ranked view, persists the choice, and orders by score desc', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('radio', { name: 'Ranked' }));
    expect(window.localStorage.getItem('trueppm.backlog.view')).toBe('ranked');
    // Ranked view is flat + read-only: no epic headers, "+ Add epic" hidden.
    expect(screen.queryByRole('button', { name: 'epic-open-Auth epic' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Add epic' })).not.toBeInTheDocument();
    // Highest score (s2=9) gets rank 1 in the ranked list.
    const s2Row = screen.getByRole('button', { name: 'Open story Signup form, rank 1' });
    expect(s2Row).toBeInTheDocument();
  });

  it('starts in the ranked view when localStorage has it persisted', () => {
    window.localStorage.setItem('trueppm.backlog.view', 'ranked');
    setData(makeBacklog());
    renderPage();
    expect(
      screen.getByRole('button', { name: 'Open story Signup form, rank 1' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'epic-open-Auth epic' })).not.toBeInTheDocument();
  });

  it('switches back to the epic view and re-persists', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem('trueppm.backlog.view', 'ranked');
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('radio', { name: 'By epic' }));
    expect(window.localStorage.getItem('trueppm.backlog.view')).toBe('epic');
    expect(screen.getByRole('button', { name: 'epic-open-Auth epic' })).toBeInTheDocument();
  });
});

// ── Ready line ──────────────────────────────────────────────────────────────
describe('Next-sprint ready line', () => {
  it('draws the ready line after the row where cumulative ready points reach capacity', () => {
    // capacity 3; s1 (ready, 3pts) alone reaches it → ready line after s1.
    setData(makeBacklog({ health: { ...makeBacklog().health, capacityPoints: 3 } }));
    renderPage();
    expect(screen.getByText('Next-sprint ready line')).toBeInTheDocument();
  });

  it('omits the ready line when there is no capacity', () => {
    setData(makeBacklog({ health: { ...makeBacklog().health, capacityPoints: null } }));
    renderPage();
    expect(screen.queryByText('Next-sprint ready line')).not.toBeInTheDocument();
  });
});

// ── Filter branches (issue 1044) ────────────────────────────────────────────
describe('Grooming filter states', () => {
  it('shows a no-results block that clears the filters', async () => {
    const user = userEvent.setup();
    h.filterActive = true;
    h.filters = { query: 'zzz-no-match', dorStates: [], unestimatedOnly: false, labelIds: [] };
    setData(makeBacklog());
    renderPage();
    expect(screen.getByText('No stories match your filters.')).toBeInTheDocument();
    expect(screen.getByTestId('filter-bar')).toHaveTextContent('0/3');
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(h.resetFilters).toHaveBeenCalledTimes(1);
  });

  it('renders a read-only filtered epic view with the drag-disabled hint', () => {
    h.filterActive = true;
    h.filters = { query: 'login', dorStates: [], unestimatedOnly: false, labelIds: [] };
    setData(makeBacklog());
    renderPage();
    expect(
      screen.getByText('Filtered — drag to reorder is disabled. Clear filters to reorder.'),
    ).toBeInTheDocument();
    // Only the matching story survives the filter.
    expect(screen.getByRole('button', { name: 'Open story Login flow' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Open story Signup form' }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('filter-bar')).toHaveTextContent('1/3');
  });
});

// ── Sprint planning rail (issue 1291) ───────────────────────────────────────
describe('Sprint planning rail', () => {
  it('shows the rail with committed points and story count when a sprint is planned', () => {
    h.planned = [{ id: 'sp1', name: 'Sprint 1' }];
    setData(makeBacklog());
    renderPage();
    // s1 (3pts) and s3 (null pts) are committed to sp1 → 3 pts across 2 stories.
    expect(screen.getByTestId('planning-rail')).toHaveTextContent('rail-3pts-2stories');
  });

  it('hides the rail while a story detail drawer is open', async () => {
    const user = userEvent.setup();
    h.planned = [{ id: 'sp1', name: 'Sprint 1' }];
    setData(makeBacklog());
    renderPage();
    expect(screen.getByTestId('planning-rail')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open story Login flow' }));
    expect(screen.queryByTestId('planning-rail')).not.toBeInTheDocument();
  });

  it('does not render the rail when no sprint is in planning', () => {
    h.planned = [];
    setData(makeBacklog());
    renderPage();
    expect(screen.queryByTestId('planning-rail')).not.toBeInTheDocument();
  });
});

// ── Table structure sanity ──────────────────────────────────────────────────
describe('Table columns', () => {
  it('renders the fixed column headers including the iteration singular', () => {
    setData(makeBacklog());
    renderPage();
    expect(screen.getByText('Acceptance')).toBeInTheDocument();
    expect(screen.getByText('Readiness')).toBeInTheDocument();
    // The sprint-commitment column header is the iteration singular ("Sprint").
    expect(screen.getAllByText('Sprint').length).toBeGreaterThanOrEqual(1);
  });
});

// ── Story row keyboard + click affordances ──────────────────────────────────
describe('Story row interaction', () => {
  it('opens the story drawer when Enter is pressed on a row', async () => {
    setData(makeBacklog());
    renderPage();
    const row = screen.getByRole('button', { name: 'Open story Login flow' });
    act(() => {
      row.focus();
    });
    await userEvent.keyboard('{Enter}');
    expect(screen.getByTestId('story-drawer')).toHaveTextContent('story-drawer-Login flow');
  });

  it('opens the story drawer when Space is pressed on a row', async () => {
    setData(makeBacklog());
    renderPage();
    const row = screen.getByRole('button', { name: 'Open story Signup form' });
    row.focus();
    await userEvent.keyboard(' ');
    expect(screen.getByTestId('story-drawer')).toHaveTextContent('story-drawer-Signup form');
  });

  it('ignores unrelated keys without opening a drawer', async () => {
    setData(makeBacklog());
    renderPage();
    const row = screen.getByRole('button', { name: 'Open story Login flow' });
    row.focus();
    await userEvent.keyboard('x');
    expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
  });

  it.each(['{Enter}', ' '])('leaves %j on a nested row button to that button', async (key) => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    screen.getByRole('button', { name: 'Reorder Login flow' }).focus();
    await user.keyboard(key);
    expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
  });

  it('does not open the drawer when the drag handle itself is clicked (stopPropagation)', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Reorder Login flow' }));
    expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
  });
});

// ── Drag: reorder within a group (ADR-0110) ─────────────────────────────────
describe('Drag reorder', () => {
  it('persists a rank-only reorder within an epic on drop', () => {
    setData(makeBacklog());
    renderPage();
    // Drag s1 over s2 — both live in epic e1 → reorder that group.
    dragEnd('s1', 's2');
    expect(h.reorderMutate).toHaveBeenCalledTimes(1);
    const payload = h.reorderMutate.mock.calls[0][0] as {
      stories: { id: string; server_version: number }[];
    };
    // arrayMove([s1,s2]) placing s1 after s2 → [s2, s1]; ungrouped s3 trails.
    expect(payload.stories.map((e) => e.id)).toEqual(['s2', 's1', 's3']);
    expect(payload.stories[0].server_version).toBe(1);
  });

  it('persists a reorder within the ungrouped bucket', () => {
    const u1 = makeStory('u1', { name: 'Loose one' });
    const u2 = makeStory('u2', { name: 'Loose two' });
    setData(makeBacklog({ ungrouped: [u1, u2] }));
    renderPage();
    dragEnd('u1', 'u2');
    expect(h.reorderMutate).toHaveBeenCalledTimes(1);
    const payload = h.reorderMutate.mock.calls[0][0] as {
      stories: { id: string }[];
    };
    // epic stories (s1,s2) lead; ungrouped reordered to [u2, u1].
    expect(payload.stories.map((e) => e.id)).toEqual(['s1', 's2', 'u2', 'u1']);
  });

  it('is a no-op when dropped on nothing', () => {
    setData(makeBacklog());
    renderPage();
    dragEnd('s1', null);
    expect(h.reorderMutate).not.toHaveBeenCalled();
    expect(h.reparentMutate).not.toHaveBeenCalled();
  });

  it('surfaces the reload banner when a reorder returns a non-400 error', () => {
    h.reorderMutate.mockImplementation((_p: unknown, opts: { onError: (e: unknown) => void }) => {
      opts.onError({ isAxiosError: true, response: { status: 409 } });
    });
    setData(makeBacklog());
    renderPage();
    dragEnd('s1', 's2');
    expect(
      screen.getByText('Backlog changed — reloaded. Try your move again.'),
    ).toBeInTheDocument();
  });

  it('does not show the banner when the reorder error is a 400 (validation)', () => {
    h.reorderMutate.mockImplementation((_p: unknown, opts: { onError: (e: unknown) => void }) => {
      opts.onError({ isAxiosError: true, response: { status: 400 } });
    });
    setData(makeBacklog());
    renderPage();
    dragEnd('s1', 's2');
    expect(
      screen.queryByText('Backlog changed — reloaded. Try your move again.'),
    ).not.toBeInTheDocument();
  });

  it('loads the rest of a truncated backlog before saving, and sends the complete order (#2344)', async () => {
    const s4 = makeStory('s4', { name: 'Past the cap' });
    const u9 = makeStory('u9', { name: 'Loose past the cap' });
    const full = makeBacklog({
      epics: [
        {
          epic: epicTask,
          stories: [s1, s2, s4],
          rollup: { storyCount: 3, pointsTotal: 5, pointsDone: 0 },
        },
      ],
      ungrouped: [s3, u9],
      truncated: false,
    });
    let resolveFull: (b: ProductBacklog) => void = () => undefined;
    h.ensureFull.mockReturnValue(
      new Promise<ProductBacklog>((r) => {
        resolveFull = r;
      }),
    );
    setData(makeBacklog({ truncated: true, limit: 3 }));
    renderPage();
    dragStart('s1');
    // Drag start prefetches the remaining pages while the row is in flight.
    expect(h.ensureFull).toHaveBeenCalledTimes(1);
    dragEnd('s1', 's2');
    expect(h.ensureFull).toHaveBeenCalledTimes(2);
    // The save waits for the full backlog; the handle shows the loading state meanwhile.
    expect(h.reorderMutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('backlog-reorder-loading')).toHaveTextContent(
      'Loading the rest of the backlog to save your move',
    );
    expect(screen.getByRole('button', { name: 'Reorder Login flow' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    await act(async () => {
      resolveFull(full);
      await Promise.resolve();
    });
    expect(h.reorderMutate).toHaveBeenCalledTimes(1);
    const payload = h.reorderMutate.mock.calls[0][0] as { stories: { id: string }[] };
    // The dragged pair reorders; s4 (page two of the same epic) keeps its place after them.
    expect(payload.stories.map((e) => e.id)).toEqual(['s2', 's1', 's4', 's3', 'u9']);
    expect(screen.queryByTestId('backlog-reorder-loading')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Backlog changed — reloaded. Try your move again.'),
    ).not.toBeInTheDocument();
  });

  it('does not load more pages before a reorder on a complete backlog', () => {
    setData(makeBacklog());
    renderPage();
    dragStart('s1');
    dragEnd('s1', 's2');
    expect(h.ensureFull).not.toHaveBeenCalled();
    expect(h.reorderMutate).toHaveBeenCalledTimes(1);
  });

  it('shows the reload banner and sends nothing when loading the rest fails (#2344)', async () => {
    h.ensureFull.mockRejectedValue(new Error('network down'));
    setData(makeBacklog({ truncated: true, limit: 3 }));
    renderPage();
    await act(async () => {
      dragEnd('s1', 's2');
      await Promise.resolve();
    });
    expect(h.reorderMutate).not.toHaveBeenCalled();
    expect(
      screen.getByText('Backlog changed — reloaded. Try your move again.'),
    ).toBeInTheDocument();
  });

  it('dismisses the reload banner', async () => {
    const user = userEvent.setup();
    h.reorderMutate.mockImplementation((_p: unknown, opts: { onError: (e: unknown) => void }) => {
      opts.onError(new Error('network down'));
    });
    setData(makeBacklog());
    renderPage();
    dragEnd('s1', 's2');
    expect(
      screen.getByText('Backlog changed — reloaded. Try your move again.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(
      screen.queryByText('Backlog changed — reloaded. Try your move again.'),
    ).not.toBeInTheDocument();
  });
});

// ── Drag: reparent across groups (ADR-0183 D3) ──────────────────────────────
describe('Drag reparent', () => {
  it('reparents a story into an epic and announces the move', () => {
    h.reparentMutate.mockImplementation((_p: unknown, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    setData(makeBacklog());
    renderPage();
    // Drag ungrouped s3 onto epic e1's region → reparent into that epic.
    dragEnd('s3', 'epic:e1');
    expect(h.reparentMutate).toHaveBeenCalledTimes(1);
    expect(h.reparentMutate.mock.calls[0][0]).toMatchObject({
      taskId: 's3',
      parentEpicId: 'e1',
    });
    expect(announcerText()).toBe('Moved Reset password to epic Auth epic.');
  });

  it('reparents a story out of all epics (drop on the No-epic bucket)', () => {
    h.reparentMutate.mockImplementation((_p: unknown, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    setData(makeBacklog());
    renderPage();
    dragEnd('s1', 'epic:__ungrouped__');
    expect(h.reparentMutate.mock.calls[0][0]).toMatchObject({
      taskId: 's1',
      parentEpicId: null,
    });
    expect(announcerText()).toBe('Moved Login flow out of all epics.');
  });

  it('shows the reload banner and announces failure when a reparent errors', () => {
    h.reparentMutate.mockImplementation((_p: unknown, opts: { onError: () => void }) =>
      opts.onError(),
    );
    setData(makeBacklog());
    renderPage();
    dragEnd('s3', 'epic:e1');
    expect(
      screen.getByText('Backlog changed — reloaded. Try your move again.'),
    ).toBeInTheDocument();
    expect(announcerText()).toBe(
      "Couldn't move Reset password. The backlog was reloaded — try again.",
    );
  });

  it('refuses a reparent while offline and announces it', () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    try {
      setData(makeBacklog());
      renderPage();
      dragEnd('s3', 'epic:e1');
      expect(h.reparentMutate).not.toHaveBeenCalled();
      expect(announcerText()).toBe("Couldn't move Reset password — you're offline.");
    } finally {
      // `onLine` lives on Navigator.prototype, so there is usually no *own*
      // descriptor to restore — deleting the override is what puts the real
      // getter back. Without this the whole file runs offline from here on.
      if (original) Object.defineProperty(navigator, 'onLine', original);
      else delete (navigator as unknown as Record<string, unknown>).onLine;
    }
  });

  it('does not reparent for a user who cannot manage the backlog', () => {
    h.canManage = false;
    setData(makeBacklog());
    renderPage();
    dragEnd('s3', 'epic:e1');
    expect(h.reparentMutate).not.toHaveBeenCalled();
  });
});

// ── Drag: over-target arming + ghost + cancel ───────────────────────────────
describe('Drag over/start/cancel bookkeeping', () => {
  it('renders the drag ghost payload once a drag starts', () => {
    setData(makeBacklog());
    renderPage();
    // Row only before drag; ghost adds a second occurrence of the name.
    expect(screen.getAllByText('Login flow')).toHaveLength(1);
    dragStart('s1');
    expect(screen.getAllByText('Login flow')).toHaveLength(2);
  });

  it('arms a different epic as a reparent target while dragging over it', () => {
    setData(makeBacklog());
    renderPage();
    // Drag ungrouped s3 over epic e1 → arms the "No epic → epic" reparent target.
    dragStart('s3');
    dragOver('s3', 'epic:e1');
    // The armed epic region exposes the DropZone with data-armed set.
    const armed = document.querySelector('[data-droppable="epic:e1"][data-armed="true"]');
    expect(armed).not.toBeNull();
  });

  it('arms the No-epic bucket and shows the remove hint when dragging an epic story out', () => {
    setData(makeBacklog());
    renderPage();
    dragStart('s1');
    dragOver('s1', 'epic:__ungrouped__');
    expect(screen.getByText('↳ Drop to remove from its epic')).toBeInTheDocument();
  });

  it('does not arm when hovering the source group', () => {
    setData(makeBacklog());
    renderPage();
    dragStart('s1');
    // s1 and s2 share epic e1; hovering s2 (same group) must not arm a target.
    dragOver('s1', 's2');
    expect(document.querySelector('[data-armed="true"]')).toBeNull();
  });

  it('clears the armed target when dragging over nothing', () => {
    setData(makeBacklog());
    renderPage();
    dragStart('s3');
    dragOver('s3', 'epic:e1');
    expect(document.querySelector('[data-armed="true"]')).not.toBeNull();
    dragOver('s3', null);
    expect(document.querySelector('[data-armed="true"]')).toBeNull();
  });

  it('does not arm a reparent target for a non-manager', () => {
    h.canManage = false;
    setData(makeBacklog());
    renderPage();
    dragStart('s3');
    dragOver('s3', 'epic:e1');
    expect(document.querySelector('[data-armed="true"]')).toBeNull();
  });

  it('clears the ghost when the drag is cancelled', () => {
    setData(makeBacklog());
    renderPage();
    dragStart('s1');
    expect(screen.getAllByText('Login flow')).toHaveLength(2);
    dragCancel();
    expect(screen.getAllByText('Login flow')).toHaveLength(1);
  });
});

// ── Empty epic + ungrouped drop-slot messaging ──────────────────────────────
describe('Empty-group drop slots', () => {
  function emptyEpicBacklog(over: Partial<ProductBacklog> = {}): ProductBacklog {
    return makeBacklog({
      epics: [
        {
          epic: makeStory('e9', { name: 'Empty epic', taskType: 'epic' }),
          stories: [],
          rollup: { storyCount: 0, pointsTotal: 0, pointsDone: 0 },
        },
      ],
      ungrouped: [makeStory('lone', { name: 'Lone story' })],
      ...over,
    });
  }

  it('invites a drag into an empty epic when idle and manageable', () => {
    setData(emptyEpicBacklog());
    renderPage();
    expect(
      screen.getByText(/No stories yet — drag a story here or set this epic/),
    ).toBeInTheDocument();
  });

  it('shows the read-only hint for a non-manager on an empty epic', () => {
    h.canManage = false;
    setData(emptyEpicBacklog());
    renderPage();
    expect(
      screen.getByText(/No stories yet — set this epic from a story’s detail drawer\./),
    ).toBeInTheDocument();
  });

  it('shows the active drop prompt on an empty epic while dragging', () => {
    setData(emptyEpicBacklog());
    renderPage();
    dragStart('lone');
    expect(screen.getByText('Drop here to add this story to the epic.')).toBeInTheDocument();
  });

  it('reveals the No-epic bucket drop prompt while a manager drags with nothing ungrouped', () => {
    setData(emptyEpicBacklog({ ungrouped: [], epics: makeBacklog().epics }));
    renderPage();
    // Start dragging an epic story so the transient No-epic bucket appears.
    dragStart('s1');
    expect(screen.getByText('Drop here to remove this story from its epic.')).toBeInTheDocument();
  });
});

// ── Ranked view details ─────────────────────────────────────────────────────
describe('Ranked view rendering', () => {
  it('keeps manual priority order (no score sort) when the project has no model', () => {
    window.localStorage.setItem('trueppm.backlog.view', 'ranked');
    setData(makeBacklog({ scoring: { model: 'none' } }));
    renderPage();
    // Without a model, allStories order is preserved: s1 is rank 1 (not s2 by score).
    expect(
      screen.getByRole('button', { name: 'Open story Login flow, rank 1' }),
    ).toBeInTheDocument();
    // No score column header when there is no model.
    expect(screen.queryByText('WSJF')).not.toBeInTheDocument();
  });

  it('shows the parent-epic breadcrumb for grouped rows and omits it for ungrouped', () => {
    window.localStorage.setItem('trueppm.backlog.view', 'ranked');
    setData(makeBacklog());
    renderPage();
    // s1/s2 belong to "Auth epic" → breadcrumb text renders (epic headers are hidden
    // in ranked view, so this text can only come from the row breadcrumb).
    expect(screen.getAllByText('Auth epic').length).toBeGreaterThanOrEqual(1);
  });

  it('opens the story drawer from a ranked row', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem('trueppm.backlog.view', 'ranked');
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Open story Signup form, rank 1' }));
    expect(screen.getByTestId('story-drawer')).toHaveTextContent('story-drawer-Signup form');
  });

  it('renders an oversized-points row and an em-dash for an unscored story', () => {
    window.localStorage.setItem('trueppm.backlog.view', 'ranked');
    setData(
      makeBacklog({
        epics: [
          {
            epic: epicTask,
            stories: [makeStory('big', { name: 'Chunky', storyPoints: 13, score: 4 })],
            rollup: { storyCount: 1, pointsTotal: 13, pointsDone: 0 },
          },
        ],
        ungrouped: [makeStory('nopts', { name: 'No estimate', storyPoints: null, score: null })],
      }),
    );
    renderPage();
    // Oversized (>=8) points render their value.
    expect(screen.getByText('13')).toBeInTheDocument();
    // The unscored story shows an em-dash in the score column.
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(1);
  });
});

// ── Filtered view epic drawer + epic-add blur ───────────────────────────────
describe('Additional composition branches', () => {
  it('opens the epic drawer from a filtered read-only epic header', async () => {
    const user = userEvent.setup();
    h.filterActive = true;
    h.filters = { query: 'login', dorStates: [], unestimatedOnly: false, labelIds: [] };
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: 'epic-open-Auth epic' }));
    expect(screen.getByTestId('epic-drawer')).toHaveTextContent('epic-drawer-Auth epic');
  });

  it('opens the story drawer from a filtered read-only row', async () => {
    const user = userEvent.setup();
    h.filterActive = true;
    h.filters = { query: 'login', dorStates: [], unestimatedOnly: false, labelIds: [] };
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Open story Login flow' }));
    expect(screen.getByTestId('story-drawer')).toHaveTextContent('story-drawer-Login flow');
  });

  it('renders the No-epic section in a filtered read-only view when ungrouped matches', () => {
    h.filterActive = true;
    // "reset" matches only s3, which is ungrouped → the "No epic" read-only section renders.
    h.filters = { query: 'reset', dorStates: [], unestimatedOnly: false, labelIds: [] };
    setData(makeBacklog());
    renderPage();
    expect(screen.getByText('No epic')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open story Reset password' })).toBeInTheDocument();
  });

  it('closes the epic drawer via its close button', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: 'epic-open-Auth epic' }));
    expect(screen.getByTestId('epic-drawer')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'close-epic' }));
    expect(screen.queryByTestId('epic-drawer')).not.toBeInTheDocument();
  });

  it('closes the inline epic input on blur when left empty', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: '+ Add epic' }));
    const input = screen.getByRole('textbox', { name: 'New epic name' });
    input.focus();
    act(() => {
      input.blur();
    });
    expect(screen.queryByRole('textbox', { name: 'New epic name' })).not.toBeInTheDocument();
  });

  it('does not submit an epic when the name is only whitespace', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: '+ Add epic' }));
    const input = screen.getByRole('textbox', { name: 'New epic name' });
    await user.type(input, '   {Enter}');
    expect(h.createEpicMutate).not.toHaveBeenCalled();
  });

  it('restores the epic draft when the create fails', async () => {
    const user = userEvent.setup();
    h.createEpicMutate.mockImplementation((_p: unknown, opts: { onError: () => void }) =>
      opts.onError(),
    );
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: '+ Add epic' }));
    const input = screen.getByRole('textbox', { name: 'New epic name' });
    await user.type(input, 'Billing{Enter}');
    // Optimistic clear, then restore on error.
    expect(input).toHaveValue('Billing');
  });

  it('restores the quick-add draft when the story create fails', async () => {
    const user = userEvent.setup();
    h.quickAddMutate.mockImplementation((_p: unknown, opts: { onError: () => void }) =>
      opts.onError(),
    );
    setData(makeBacklog());
    renderPage();
    const input = screen.getByRole('textbox', { name: 'Add a story' });
    await user.type(input, 'Flaky story{Enter}');
    expect(input).toHaveValue('Flaky story');
  });
});

// ── Row fallbacks for absent optional story fields ──────────────────────────
describe('Story row field fallbacks', () => {
  it('falls back to "story" in the row label when the task has no type', () => {
    setData(
      makeBacklog({
        epics: [],
        ungrouped: [makeStory('untyped', { name: 'Typeless', taskType: undefined })],
      }),
    );
    renderPage();
    expect(screen.getByRole('button', { name: 'Open story Typeless' })).toBeInTheDocument();
  });

  it('treats missing acceptance counts as 0/0 and a missing DoR as "Idea"', () => {
    setData(
      makeBacklog({
        epics: [],
        ungrouped: [
          makeStory('bare', {
            name: 'Bare story',
            acMet: undefined,
            acTotal: undefined,
            dor: undefined,
          }),
        ],
      }),
    );
    renderPage();
    expect(screen.getByTitle('0/0 acceptance criteria met')).toBeInTheDocument();
    expect(screen.getByText('Idea')).toBeInTheDocument();
  });
});

// ── Lifted-row state (useSortable isDragging) ───────────────────────────────
describe('Lifted row while a drag is in flight', () => {
  it('suppresses the drawer-open click and marks the row as lifted', async () => {
    const user = userEvent.setup();
    h.rowDragging = true;
    setData(makeBacklog());
    renderPage();
    const row = screen.getByRole('button', { name: 'Open story Login flow' });
    expect(row.className).toContain('opacity-60');
    await user.click(row);
    expect(screen.queryByTestId('story-drawer')).not.toBeInTheDocument();
  });

  it('opens the drawer on click once the row is no longer lifted', async () => {
    const user = userEvent.setup();
    h.rowDragging = false;
    setData(makeBacklog());
    renderPage();
    const row = screen.getByRole('button', { name: 'Open story Login flow' });
    expect(row.className).not.toContain('opacity-60');
    await user.click(row);
    expect(screen.getByTestId('story-drawer')).toBeInTheDocument();
  });
});

// ── Reorder payload edge cases ──────────────────────────────────────────────
describe('Reorder payload composition', () => {
  it('sends server_version 0 for a story that has none yet', () => {
    const fresh = makeStory('fresh', { name: 'Fresh', serverVersion: undefined });
    setData(makeBacklog({ epics: [], ungrouped: [fresh, makeStory('other')] }));
    renderPage();
    dragEnd('fresh', 'other');
    const payload = h.reorderMutate.mock.calls[0][0] as {
      stories: { id: string; server_version: number }[];
    };
    expect(payload.stories.find((e) => e.id === 'fresh')?.server_version).toBe(0);
  });

  it('leaves sibling epic groups untouched when reordering inside one epic', () => {
    const b1 = makeStory('b1', { name: 'Other epic story' });
    setData(
      makeBacklog({
        epics: [
          {
            epic: epicTask,
            stories: [s1, s2],
            rollup: { storyCount: 2, pointsTotal: 5, pointsDone: 0 },
          },
          {
            epic: makeStory('e2', { name: 'Billing epic', taskType: 'epic' }),
            stories: [b1],
            rollup: { storyCount: 1, pointsTotal: 2, pointsDone: 0 },
          },
        ],
        ungrouped: [],
      }),
    );
    renderPage();
    dragEnd('s1', 's2');
    const payload = h.reorderMutate.mock.calls[0][0] as { stories: { id: string }[] };
    // Only the first group reorders; the untouched second group keeps its story.
    expect(payload.stories.map((e) => e.id)).toEqual(['s2', 's1', 'b1']);
  });

  it('skips the reorder when the epic droppable carries no epic id', () => {
    const nameless = makeStory('n1', { name: 'Nameless epic', taskType: 'epic' });
    // An epic whose id is empty produces the bare "epic:" droppable key.
    nameless.id = '';
    setData(
      makeBacklog({
        epics: [
          {
            epic: nameless,
            stories: [makeStory('x1', { name: 'X one' }), makeStory('x2', { name: 'X two' })],
            rollup: { storyCount: 2, pointsTotal: 4, pointsDone: 0 },
          },
        ],
        ungrouped: [],
      }),
    );
    renderPage();
    dragEnd('x1', 'x2');
    expect(h.reorderMutate).not.toHaveBeenCalled();
  });
});

// ── Reparent fallbacks ──────────────────────────────────────────────────────
describe('Reparent target resolution', () => {
  it('announces a generic epic name when the drop target is not in the snapshot', () => {
    h.reparentMutate.mockImplementation((_p: unknown, opts: { onSuccess: () => void }) =>
      opts.onSuccess(),
    );
    setData(makeBacklog());
    renderPage();
    dragEnd('s3', 'epic:ghost-epic');
    expect(h.reparentMutate.mock.calls[0][0]).toMatchObject({
      taskId: 's3',
      parentEpicId: 'ghost-epic',
    });
    expect(announcerText()).toBe('Moved Reset password to epic epic.');
  });

  it('renders no drag ghost when the active id is not a known story', () => {
    setData(makeBacklog());
    renderPage();
    dragStart('not-a-story');
    // Every story name still appears exactly once (row only, no ghost copy).
    expect(screen.getAllByText('Login flow')).toHaveLength(1);
  });
});

// ── Route guard ─────────────────────────────────────────────────────────────
describe('Plan sprint route guard', () => {
  it('does not navigate when there is no project in the route', async () => {
    const user = userEvent.setup();
    h.projectId = undefined;
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: 'Plan sprint' }));
    expect(h.navigate).not.toHaveBeenCalled();
  });
});

// ── Inline epic input blur ──────────────────────────────────────────────────
describe('Inline epic input blur', () => {
  it('keeps the input open on blur when a name has been typed', async () => {
    const user = userEvent.setup();
    setData(makeBacklog());
    renderPage();
    await user.click(screen.getByRole('button', { name: '+ Add epic' }));
    const input = screen.getByRole('textbox', { name: 'New epic name' });
    await user.type(input, 'Billing');
    act(() => {
      input.blur();
    });
    expect(screen.getByRole('textbox', { name: 'New epic name' })).toHaveValue('Billing');
  });
});

// ── Ranked view under an active filter ──────────────────────────────────────
describe('Ranked view with an active filter', () => {
  it('narrows the ranked list to the matching stories', () => {
    window.localStorage.setItem('trueppm.backlog.view', 'ranked');
    h.filterActive = true;
    h.filters = { query: 'login', dorStates: [], unestimatedOnly: false, labelIds: [] };
    setData(makeBacklog());
    renderPage();
    expect(
      screen.getByRole('button', { name: 'Open story Login flow, rank 1' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Open story Signup form/ }),
    ).not.toBeInTheDocument();
  });

  it('suppresses the ranked list entirely when nothing matches', () => {
    window.localStorage.setItem('trueppm.backlog.view', 'ranked');
    h.filterActive = true;
    h.filters = { query: 'zzz', dorStates: [], unestimatedOnly: false, labelIds: [] };
    setData(makeBacklog());
    renderPage();
    expect(screen.getByText('No stories match your filters.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open story/ })).not.toBeInTheDocument();
  });
});

// ── Label facet counts (#2383) ──────────────────────────────────────────────
describe('Label facet counts', () => {
  it('counts each catalog label over the loaded stories', () => {
    h.labels = [
      { id: 'l1', name: 'backend', color: '#123456' },
      { id: 'l2', name: 'design', color: '#654321' },
    ];
    setData(
      makeBacklog({
        epics: [
          {
            epic: epicTask,
            stories: [
              makeStory('t1', {
                name: 'Tagged',
                labels: [{ id: 'l1', name: 'backend', color: '#123456' }],
              }),
            ],
            rollup: { storyCount: 1, pointsTotal: 2, pointsDone: 0 },
          },
        ],
        ungrouped: [],
      }),
    );
    renderPage();
    const bar = screen.getByTestId('filter-bar');
    expect(bar).toHaveTextContent('backend=1');
    // A catalog label carried by no loaded story truthfully reads 0.
    expect(bar).toHaveTextContent('design=0');
  });
});

// ── ⌘⇧M classification from the backlog (#3035) ─────────────────────────────
//
// ADR-0800 §6 left a marked landing spot in this toolbar for the popover #2736
// shipped, and it stayed empty: an agile project routes here on creation, so the
// PO who most needs to declare a gated compliance subtree was the one person who
// could not reach the popover that declares it.
describe('classification entry point', () => {
  const classifyButton = () => screen.getByRole('button', { name: 'Classify Login flow' });

  it('is absent, not disabled, for a reader (web rule 302)', () => {
    h.canManage = false;
    setData(makeBacklog());
    renderPage();
    expect(screen.queryByRole('button', { name: /^Classify / })).toBeNull();
  });

  it('sits on the row, because selecting one opens the drawer over the toolbar', async () => {
    setData(makeBacklog());
    const user = userEvent.setup();
    renderPage();
    await user.click(classifyButton());
    expect(h.classifyOpen).toHaveBeenCalledWith('s1', expect.any(Object));
    expect(screen.getByTestId('classification-popover')).toHaveTextContent('classify-Login flow');
  });

  it('does not open the detail drawer on its way to the popover', async () => {
    setData(makeBacklog());
    const user = userEvent.setup();
    renderPage();
    await user.click(classifyButton());
    expect(screen.queryByTestId('story-drawer')).toBeNull();
  });

  it('opens on the same chord the Schedule uses', async () => {
    setData(makeBacklog());
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /Open story Login flow/ }));
    await user.keyboard('{Meta>}{Shift>}m{/Shift}{/Meta}');
    expect(h.classifyOpen).toHaveBeenCalledWith('s1', expect.any(Object));
  });

  it('does not fire the chord with nothing selected', async () => {
    setData(makeBacklog());
    const user = userEvent.setup();
    renderPage();
    await user.keyboard('{Meta>}{Shift>}m{/Shift}{/Meta}');
    expect(h.classifyOpen).not.toHaveBeenCalled();
  });

  it('does not steal the chord from the quick-add input', async () => {
    setData(makeBacklog());
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /Open story Login flow/ }));
    await user.click(screen.getByPlaceholderText(/story/i));
    await user.keyboard('{Meta>}{Shift>}m{/Shift}{/Meta}');
    expect(h.classifyOpen).not.toHaveBeenCalled();
  });

  it('ignores the chord entirely for a reader', async () => {
    h.canManage = false;
    setData(makeBacklog());
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /Open story Login flow/ }));
    await user.keyboard('{Meta>}{Shift>}m{/Shift}{/Meta}');
    expect(h.classifyOpen).not.toHaveBeenCalled();
  });

  // The task tree is a multi-page tasks + dependencies round trip. It buys an
  // accurate subtree preview and nothing else on this page, so a backlog visit
  // that never classifies must not pay for it.
  it('does not fetch the task tree until the popover is asked for', async () => {
    setData(makeBacklog());
    const user = userEvent.setup();
    renderPage();
    expect(h.scheduleTasksEnabled).toBe(false);
    await user.click(classifyButton());
    expect(h.scheduleTasksEnabled).toBe(true);
  });

  it('waits for the tree rather than previewing a subtree it cannot resolve', async () => {
    h.classifyTasks = [];
    setData(makeBacklog());
    const user = userEvent.setup();
    renderPage();
    await user.click(classifyButton());
    expect(h.classifyOpen).toHaveBeenCalled();
    expect(screen.queryByTestId('classification-popover')).toBeNull();
  });
});

// ── Row lead cell (#3106 characterization) ──────────
describe('Row lead cell', () => {
  it('spreads the sortable attributes and listeners onto the drag handle', () => {
    const onKeyDown = vi.fn();
    h.sortableAttributes = { 'aria-roledescription': 'sortable' };
    h.sortableListeners = { onKeyDown };
    setData(makeBacklog());
    renderPage();
    const handle = screen.getByRole('button', { name: 'Reorder Login flow' });
    expect(handle).toHaveAttribute('aria-roledescription', 'sortable');
    fireEvent.keyDown(handle, { key: ' ' });
    expect(onKeyDown).toHaveBeenCalled();
  });

  it('shows the rank number instead of a handle in the ranked view', () => {
    window.localStorage.setItem('trueppm.backlog.view', 'ranked');
    setData(makeBacklog());
    renderPage();
    const row = screen.getByRole('button', { name: 'Open story Signup form, rank 1' });
    expect(row.firstElementChild).toHaveTextContent(/^1$/);
    expect(screen.queryByRole('button', { name: /^Reorder / })).not.toBeInTheDocument();
  });
});
